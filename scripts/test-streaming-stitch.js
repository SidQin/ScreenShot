#!/usr/bin/env node
'use strict';
/**
 * test-streaming-stitch.js — 流式（回收型）拼接与批量拼接的等价性回归
 *
 * 目的：createStreamingStitch 把「每帧立即落笔并释放」与批量 stitchCapturedFrames
 * 共用同一个 positions 状态机，必须产出完全一致的像素结果。否则说明拆分过程中
 * 接缝校验 / 宽锚定 / 缺口处理被改坏。
 *
 * 覆盖：
 *  1. 连续重叠帧（无缺口）；
 *  2. 大缺口帧（橙色提示带）+ 跨输出条带边界（验证已编码条带的 carry 读取）；
 *  3. push 后旧帧 dataUrl 被释放（回收语义）。
 *
 * 用法：node scripts/test-streaming-stitch.js
 */
const path = require('path');
const fs = require('fs');
const H = require('./align-harness');

const ROOT = path.resolve(__dirname, '..');
const W = 500;
const FRAME_H = 600;

(async () => {
  const browser = await H.createBrowser({ headless: true });
  const { page, logs } = await H.createPage(browser);
  try {
    for (const rel of ['src/utils.js', 'src/tile-output.js', 'src/canvas-stitch.js']) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, rel), 'utf8') });
    }

    // 构造「按绝对 y 着色」的帧：同一绝对位置在不同帧颜色一致，
    // 任何对齐错误都会在像素比较中放大。
    const setup = await page.evaluate(({ W, FRAME_H }) => {
      function makeFrame(offsetY) {
        const c = new OffscreenCanvas(W, FRAME_H);
        const ctx = c.getContext('2d');
        for (let y = 0; y < FRAME_H; y++) {
          const abs = offsetY + y;
          const band = Math.floor(abs / 40) % 7;
          const r = 40 + band * 28;
          const g = 60 + (band * 53) % 180;
          const b = 90 + (band * 37) % 160;
          ctx.fillStyle = `rgb(${r},${g},${b})`;
          ctx.fillRect(0, y, W, 1);
          ctx.fillStyle = abs % 120 < 3 ? '#111' : 'rgba(0,0,0,0)';
          ctx.fillRect(0, y, W, 1);
        }
        return c.convertToBlob({ type: 'image/png' }).then(blobToDataUrl);
      }
      return (async () => {
        const frames = [];
        for (let i = 0; i < 5; i++) {
          frames.push({ dataUrl: await makeFrame(i * 240), position: i * 240 });
        }
        const gapFrames = [];
        // 输出高度超过 32767px 会切成多条带，验证已编码条带的 carry 读取。
        for (let i = 0; i < 4; i++) {
          gapFrames.push({ dataUrl: await makeFrame(i * 11600), position: i * 11600 });
        }
        return { frames, gapFrames, W, FRAME_H };
      })();
    }, { W, FRAME_H });

    const result = await page.evaluate(async (fx) => {
      async function decode(out) {
        if (out && out.__ssTiled) {
          // 多条带结果按顺序合成一张画布，便于逐像素比较。
          const c = new OffscreenCanvas(out.width, out.height);
          const cx = c.getContext('2d', { willReadFrequently: true });
          let y = 0;
          for (const t of out.tiles) {
            const bmp = await createImageBitmap(await fetch(t).then(r => r.blob()));
            cx.drawImage(bmp, 0, y);
            y += bmp.height;
          }
          return {
            w: out.width, h: out.height,
            data: cx.getImageData(0, 0, out.width, out.height).data
          };
        }
        const bmp = await createImageBitmap(await fetch(out).then(r => r.blob()));
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const cx = c.getContext('2d', { willReadFrequently: true });
        cx.drawImage(bmp, 0, 0);
        return { w: bmp.width, h: bmp.height, data: cx.getImageData(0, 0, bmp.width, bmp.height).data };
      }
      async function compare(a, b) {
        if (a.w !== b.w || a.h !== b.h) return { ok: false, reason: `尺寸不同 ${a.w}x${a.h} vs ${b.w}x${b.h}` };
        let diff = 0;
        for (let i = 0; i < a.data.length; i++) {
          if (a.data[i] !== b.data[i]) { diff++; if (diff > 5000) break; }
        }
        return { ok: diff === 0, diff, w: a.w, h: a.h };
      }

      async function runCase(frames) {
        const positions = frames.map(f => f.position);
        const chunks = frames.map(f => ({
          dataUrl: f.dataUrl, width: fx.W, height: fx.FRAME_H
        }));
        const batch = await stitchCapturedFrames(chunks, {
          format: 'png', quality: 92, strict: true, headerH: 0,
          positions, offsets: positions, gapFillMode: 'hint'
        });

        const streamChunks = frames.map(f => ({
          dataUrl: f.dataUrl, width: fx.W, height: fx.FRAME_H
        }));
        const st = createStreamingStitch({
          width: fx.W, maxHeight: positions[positions.length - 1] + fx.FRAME_H + 16,
          headerH: 0, format: 'png', quality: 92, gapFillMode: 'hint'
        });
        let releasedAfterPush = null;
        for (let i = 0; i < streamChunks.length; i++) {
          await st.push(streamChunks[i], positions[i]);
          // 推入下一帧后，再上一帧应已绘制并释放
          if (i === 1) releasedAfterPush = streamChunks[0].dataUrl === null;
        }
        const streamOut = await st.finish();

        return {
          cmp: await compare(await decode(batch), await decode(streamOut)),
          releasedAfterPush,
          streamFrames: st.frameCount
        };
      }

      return {
        continuous: await runCase(fx.frames),
        gaps: await runCase(fx.gapFrames)
      };
    }, setup);

    const checks = [
      { name: '连续重叠帧：流式与批量像素一致', ok: result.continuous.cmp.ok, got: result.continuous.cmp },
      { name: '连续重叠帧：旧帧 dataUrl 已释放', ok: result.continuous.releasedAfterPush === true, got: result.continuous.releasedAfterPush },
      { name: '大缺口 + 跨条带：流式与批量像素一致', ok: result.gaps.cmp.ok, got: result.gaps.cmp },
      { name: '大缺口 + 跨条带：旧帧 dataUrl 已释放', ok: result.gaps.releasedAfterPush === true, got: result.gaps.releasedAfterPush }
    ];
    const diag = logs.filter(l => /流式拼接|拼接完成|缺口/.test(l.text)).map(l => l.text).slice(0, 10);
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
