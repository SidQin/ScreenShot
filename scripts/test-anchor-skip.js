#!/usr/bin/env node
'use strict';
/**
 * test-anchor-skip.js — 未校验帧「输出宽锚定 / 跳过」的浏览器侧回归
 *
 * 构造唯一纹理 GT 与一组真实帧，人为把某帧及后续帧的名义位置整体下移
 * 80px（模拟 scrollTop 偏大 → 会叠出重复内容），标记该帧 usedDEst：
 *  1. 可锚定场景：宽锚定应在帧内找到 δ=+80，校正并同步平移后续帧，
 *     输出逐像素等于 GT；
 *  2. 不可锚定场景：把该帧内容替换为无关噪声，应跳过该帧并留下缺口标记，
 *     而不是把无法定位的内容叠进输出。
 *
 * 用法：node scripts/test-anchor-skip.js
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
      const W = 300, FH = 600, GTH = 3000;
      const trueOffsets = [0, 500, 1000, 1500, 2000, 2400];

      // 唯一纹理 GT：逐像素伪随机灰度（PNG 无损，锚定无周期歧义）。
      let seed = 123456789 >>> 0;
      const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 24; };
      const gt = new OffscreenCanvas(W, GTH);
      const gtx = gt.getContext('2d');
      const gtData = gtx.createImageData(W, GTH);
      for (let i = 0; i < W * GTH; i++) {
        const v = rnd();
        gtData.data[i * 4] = v;
        gtData.data[i * 4 + 1] = (v * 3) & 255;
        gtData.data[i * 4 + 2] = (v * 7) & 255;
        gtData.data[i * 4 + 3] = 255;
      }
      gtx.putImageData(gtData, 0, 0);

      async function makeChunk(top) {
        const c = new OffscreenCanvas(W, FH);
        c.getContext('2d').drawImage(gt, 0, top, W, FH, 0, 0, W, FH);
        const blob = await c.convertToBlob({ type: 'image/png' });
        const dataUrl = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(r.result);
          r.onerror = reject;
          r.readAsDataURL(blob);
        });
        return { dataUrl, width: W, height: FH };
      }

      const chunks = [];
      for (const top of trueOffsets) chunks.push(await makeChunk(top));

      // 不可锚定场景：把第 2 帧替换为无关噪声，输出靶带无法在帧内找到接续行。
      const noiseChunk = await (async () => {
        const c = new OffscreenCanvas(W, FH);
        const cx = c.getContext('2d');
        const d = cx.createImageData(W, FH);
        let s2 = 987654321 >>> 0;
        for (let i = 0; i < W * FH; i++) {
          s2 = (Math.imul(s2, 1664525) + 1013904223) >>> 0;
          const v = s2 >>> 24;
          d.data[i * 4] = v; d.data[i * 4 + 1] = (v * 5) & 255; d.data[i * 4 + 2] = (v * 9) & 255; d.data[i * 4 + 3] = 255;
        }
        cx.putImageData(d, 0, 0);
        const blob = await c.convertToBlob({ type: 'image/png' });
        const dataUrl = await new Promise((resolve, reject) => {
          const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(blob);
        });
        return { dataUrl, width: W, height: FH };
      })();

      async function runScenario(errorPx, corruptFrame) {
        // 第 2 帧及之后的名义位置整体偏大（模拟继承的 dEst 偏大 → 会叠重复内容）。
        const positions = trueOffsets.map((v, i) => (i >= 2 ? v + errorPx : v));
        const cs = chunks.map((c, i) => Object.assign({}, c, {
          usedDEst: i === 2,
          alignSource: i === 2 ? 'align-failed' : (i === 0 ? 'content' : 'content'),
          alignLevel: i === 2 ? 'FAIL' : (i === 0 ? 'HIGH' : 'HIGH')
        }));
        if (corruptFrame) cs[2] = Object.assign({}, noiseChunk, {
          usedDEst: true, alignSource: 'align-failed', alignLevel: 'FAIL'
        });
        const res = {};
        const out = await stitchCapturedFrames(cs, {
          format: 'png', strict: true, headerH: 0,
          positions, offsets: positions,
          gapFillMode: 'blank', result: res
        });
        const dataUrl = typeof out === 'string' ? out : out.tiles[0];
        const bmp = await createImageBitmap(await fetch(dataUrl).then(r => r.blob()));
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const cx = c.getContext('2d', { willReadFrequently: true });
        cx.drawImage(bmp, 0, 0);
        const outData = cx.getImageData(0, 0, bmp.width, bmp.height).data;
        let mismatch = 0, samples = 0;
        const compareH = Math.min(bmp.height, GTH);
        for (let y = 0; y < compareH; y += 7) {
          for (let x = 0; x < W; x += 11) {
            const i = (y * W + x) * 4;
            samples++;
            if (Math.abs(outData[i] - gtData.data[i]) > 1 ||
                Math.abs(outData[i + 1] - gtData.data[i + 1]) > 1 ||
                Math.abs(outData[i + 2] - gtData.data[i + 2]) > 1) mismatch++;
          }
        }
        return { height: bmp.height, mismatch, samples, result: res, tiled: typeof out !== 'string' };
      }

      const anchored = await runScenario(80, false);
      const unanchored = await runScenario(80, true);
      return { anchored, unanchored, GTH };
    });

    const diag = logs.filter(l => /锚定|跳过/.test(l.text)).map(l => l.text);
    if (diag.length) console.log('页面诊断:\n' + diag.join('\n'));

    const a = result.anchored;
    const u = result.unanchored;
    const checks = [
      { name: '可锚定：触发宽锚定校正', ok: a.result.anchorCorrections >= 1, got: a.result.anchorCorrections },
      { name: '可锚定：未跳过帧', ok: a.result.skippedUnverified === 0, got: a.result.skippedUnverified },
      { name: '可锚定：输出高度=GT', ok: Math.abs(a.height - result.GTH) <= 2, got: a.height },
      { name: '可锚定：输出逐像素≈GT', ok: a.mismatch === 0, got: `${a.mismatch}/${a.samples}` },
      { name: '不可锚定：跳过未校验帧', ok: u.result.skippedUnverified >= 1, got: u.result.skippedUnverified },
      // 跳过之后由后续帧的真实位置差形成缺口，必须以缺口/提示带显式呈现，
      // 而不是把无法定位的内容静默叠进输出。
      { name: '不可锚定：留下缺口标记', ok: (u.result.gapCount || 0) >= 1, got: u.result.gapCount }
    ];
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
