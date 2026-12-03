#!/usr/bin/env node
'use strict';
/**
 * test-overlap-sharpen.js — 重叠区清晰度重绘（v1.2.4）浏览器侧回归
 *
 * 场景：第 1 帧模糊、第 2 帧清晰且与第 1 帧重叠。旧逻辑只画新内容，
 * 重叠区的模糊行会被永久保留；新逻辑应检测到后帧在重叠区对比度更高、
 * 内容一致（NCC≥0.9），用清晰版本覆盖。
 *
 * 断言：
 *  1. overlapRedraws ≥ 1；
 *  2. 输出重叠区（300~600）与 GT 的像素误差显著小于模糊帧；
 *  3. 非重叠的新内容（600~900）正常绘制。
 *
 * 用法：node scripts/test-overlap-sharpen.js
 */
const path = require('path');
const H = require('./align-harness');

const ROOT = path.resolve(__dirname, '..');

(async () => {
  const browser = await H.createBrowser({ headless: true });
  const { page, logs } = await H.createPage(browser);
  try {
    const mod = await H.loadModules(page, ROOT, { loadBackground: false });
    if (mod.warnings.length) console.log('加载警告:', mod.warnings.join(' | '));

    const result = await page.evaluate(async () => {
      const W = 300, FH = 600, GTH = 1400;

      // 结构化块状纹理（12×12 块 + 横向文字条）：模拟真实文本行，
      // 模糊后低频频结构仍在，NCC 才有意义（逐像素噪声模糊后 NCC 会趋近 0）。
      let seed = 20261201 >>> 0;
      const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 24; };
      const B = 12, BW = Math.ceil(W / B), BH = Math.ceil(GTH / B);
      const blockV = new Uint8Array(BW * BH);
      for (let i = 0; i < blockV.length; i++) blockV[i] = rnd();
      const gt = new OffscreenCanvas(W, GTH);
      const gtx = gt.getContext('2d');
      const gtData = gtx.createImageData(W, GTH);
      for (let y = 0; y < GTH; y++) {
        for (let x = 0; x < W; x++) {
          const v = blockV[Math.floor(y / B) * BW + Math.floor(x / B)];
          // 三分之一的块内再叠一条深色横条，形成文本笔画般的强边缘
          const bar = (Math.floor(y / B) % 3 === 0) && (x % B < B - 3) ? 120 : 0;
          const i = (y * W + x) * 4;
          const g = Math.max(0, 40 + (v % 180) - bar);
          gtData.data[i] = g;
          gtData.data[i + 1] = g;
          gtData.data[i + 2] = g;
          gtData.data[i + 3] = 255;
        }
      }
      gtx.putImageData(gtData, 0, 0);

      async function frameAt(top, faded) {
        const c = new OffscreenCanvas(W, FH);
        const cx = c.getContext('2d');
        if (faded) {
          // 模拟行入场动画的「半透明 + 轻微模糊」过渡态
          cx.fillStyle = '#ffffff';
          cx.fillRect(0, 0, W, FH);
          cx.globalAlpha = 0.45;
          cx.filter = 'blur(2px)';
        }
        cx.drawImage(gt, 0, top, W, FH, 0, 0, W, FH);
        const blob = await c.convertToBlob({ type: 'image/png' });
        const dataUrl = await new Promise((resolve, reject) => {
          const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(blob);
        });
        return { dataUrl, width: W, height: FH };
      }

      const chunks = [await frameAt(0, true), await frameAt(300, false)];
      for (const c of chunks) { c.alignSource = 'content'; c.alignLevel = 'HIGH'; c.usedDEst = false; }
      const positions = [0, 300];
      const res = {};
      const out = await stitchCapturedFrames(chunks, {
        format: 'png', strict: true, headerH: 0,
        positions, offsets: positions, gapFillMode: 'blank', result: res
      });
      const dataUrl = typeof out === 'string' ? out : out.tiles[0];
      const bmp = await createImageBitmap(await fetch(dataUrl).then(r => r.blob()));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.drawImage(bmp, 0, 0);
      const outData = cx.getImageData(0, 0, bmp.width, bmp.height).data;

      function madBand(data, y0, y1, ref) {
        let s = 0, n = 0;
        for (let y = y0; y < y1; y += 3) {
          for (let x = 0; x < W; x += 5) {
            const i = (y * W + x) * 4;
            s += Math.abs(data[i] - ref[i]) +
                 Math.abs(data[i + 1] - ref[i + 1]) +
                 Math.abs(data[i + 2] - ref[i + 2]);
            n += 3;
          }
        }
        return n ? s / n : Infinity;
      }

      return {
        height: bmp.height,
        overlapRedraws: res.overlapRedraws,
        overlapMad: madBand(outData, 300, 600, gtData.data),
        newMad: madBand(outData, 600, 900, gtData.data),
        fullMad: madBand(outData, 0, 900, gtData.data)
      };
    });

    const dbg = logs.filter(l => /SS-DBG|重叠区重绘/.test(l.text)).map(l => l.text);
    if (dbg.length) console.log(dbg.join('\n'));

    const checks = [
      { name: '触发重叠区清晰度重绘', ok: result.overlapRedraws >= 1, got: result.overlapRedraws },
      { name: '重叠区接近 GT（已替换模糊）', ok: result.overlapMad < 12, got: result.overlapMad.toFixed(2) },
      { name: '新增内容正常绘制', ok: result.newMad < 12, got: result.newMad.toFixed(2) },
      { name: '输出高度正确', ok: result.height === 900, got: result.height }
    ];
    let failed = 0;
    for (const c of checks) {
      if (!c.ok) failed++;
      console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.got !== undefined ? '  got=' + c.got : ''}`);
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
