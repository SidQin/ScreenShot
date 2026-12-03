#!/usr/bin/env node
'use strict';
/**
 * test-auto-seam.js — 非 positions（Canvas 自动 / 累计偏移）路径的接缝校正回归
 *
 * 背景：Canvas 虚拟滚动没有可信 scrollTop，位置来自相邻帧 measureOffset 的累计，
 * 周期内容会让某一次测量偏出一整个行距。这里在落笔前用「已绘制输出」复核接缝，
 * 找到可信校正就平移后续帧，否则保留原位置（该帧含独有新内容，跳过会丢信息）。
 *
 * 用例构造：真实位置 [0, 400, 800]，但传入 offsets [0, 396, 792]（每段少 4px）。
 *  - 批量 positions 路径用真实位置产出基准图；
 *  - 自动路径应从接缝像素纠正 -4px，并让后续帧同步平移，输出与基准逐像素一致。
 *
 * 用法：node scripts/test-auto-seam.js
 */
const path = require('path');
const fs = require('fs');
const H = require('./align-harness');

const ROOT = path.resolve(__dirname, '..');
const W = 500;
const FRAME_H = 600;
const TRUE_POS = [0, 400, 800];
const WRONG_OFFSETS = [0, 396, 792];

(async () => {
  const browser = await H.createBrowser({ headless: true });
  const { page, logs } = await H.createPage(browser);
  try {
    for (const rel of ['src/utils.js', 'src/tile-output.js', 'src/canvas-stitch.js']) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, rel), 'utf8') });
    }

    const frames = await page.evaluate(async ({ W, FRAME_H, TRUE_POS }) => {
      // 按绝对 y 生成内容：非周期（避免测量本身产生歧义），带细横线纹理。
      function colorAt(absY) {
        const band = Math.floor(absY / 33) % 11;
        return [40 + band * 17, 80 + (band * 41) % 140, 120 + (band * 29) % 120];
      }
      async function makeFrame(offsetY) {
        const c = new OffscreenCanvas(W, FRAME_H);
        const ctx = c.getContext('2d');
        for (let y = 0; y < FRAME_H; y++) {
          const abs = offsetY + y;
          const [r, g, b] = colorAt(abs);
          ctx.fillStyle = `rgb(${r},${g},${b})`;
          ctx.fillRect(0, y, W, 1);
          if (abs % 37 < 2) {
            ctx.fillStyle = '#1b1b1b';
            ctx.fillRect(0, y, W, 1);
          }
        }
        return c.convertToBlob({ type: 'image/png' }).then(blobToDataUrl);
      }
      const out = [];
      for (const p of TRUE_POS) out.push({ dataUrl: await makeFrame(p), position: p });
      return out;
    }, { W, FRAME_H, TRUE_POS });

    const result = await page.evaluate(async ({ frames, W, FRAME_H, TRUE_POS, WRONG_OFFSETS }) => {
      async function decode(out) {
        if (out && out.__ssTiled) {
          const c = new OffscreenCanvas(out.width, out.height);
          const cx = c.getContext('2d', { willReadFrequently: true });
          let y = 0;
          for (const t of out.tiles) {
            const bmp = await createImageBitmap(await fetch(t).then(r => r.blob()));
            cx.drawImage(bmp, 0, y);
            y += bmp.height;
          }
          return { w: out.width, h: out.height, data: cx.getImageData(0, 0, out.width, out.height).data };
        }
        const bmp = await createImageBitmap(await fetch(out).then(r => r.blob()));
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const cx = c.getContext('2d', { willReadFrequently: true });
        cx.drawImage(bmp, 0, 0);
        return { w: bmp.width, h: bmp.height, data: cx.getImageData(0, 0, bmp.width, bmp.height).data };
      }

      function toChunks() {
        return frames.map(f => ({ dataUrl: f.dataUrl, width: W, height: FRAME_H }));
      }

      const gold = await stitchCapturedFrames(toChunks(), {
        format: 'png', quality: 92, strict: false, headerH: 0,
        positions: TRUE_POS.slice(), offsets: TRUE_POS.slice(), gapFillMode: 'hint'
      });

      const autoResult = {};
      const auto = await stitchCapturedFrames(toChunks(), {
        format: 'png', quality: 92, strict: false, headerH: 0,
        offsets: WRONG_OFFSETS.slice(), gapFillMode: 'hint', result: autoResult
      });

      const a = await decode(gold);
      const b = await decode(auto);
      const compareH = Math.min(a.h, b.h);
      let diff = 0;
      for (let y = 0; y < compareH; y++) {
        for (let x = 0; x < a.w; x++) {
          const i = (y * a.w + x) * 4;
          if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] ||
              a.data[i + 2] !== b.data[i + 2]) { diff++; }
        }
      }
      return {
        goldH: a.h, autoH: b.h, diff,
        seamCorrections: autoResult.seamCorrections,
        seamRejects: autoResult.seamRejects
      };
    }, { frames, W, FRAME_H, TRUE_POS, WRONG_OFFSETS });

    const checks = [
      { name: '自动路径触发接缝校正', ok: result.seamCorrections >= 1, got: result.seamCorrections },
      { name: '无异常保留（内容可校验）', ok: result.seamRejects === 0, got: result.seamRejects },
      { name: '输出高度按真实底边收尾', ok: Math.abs(result.autoH - result.goldH) <= 1, got: { auto: result.autoH, gold: result.goldH } },
      { name: '校正后与基准图逐像素一致', ok: result.diff === 0, got: result.diff }
    ];
    const diag = logs.filter(l => /自动接缝|拼接完成/.test(l.text)).map(l => l.text).slice(0, 8);
    if (diag.length) console.log('拼接诊断:\n' + diag.join('\n'));

    let failed = 0;
    for (const c of checks) {
      if (!c.ok) failed++;
      console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.got !== undefined ? '  got=' + JSON.stringify(c.got) : ''}`);
    }
    console.log(`\n=== 汇总: ${checks.length - failed} passed, ${failed} failed ===`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    await browser.close();
  }
})().catch(err => {
  console.error('测试异常:', err);
  process.exit(1);
});
