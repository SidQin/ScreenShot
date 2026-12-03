#!/usr/bin/env node
'use strict';
/**
 * test-tile-output.js — 分块输出表面（P0）浏览器侧正确性自测
 *
 * 验证：
 *  1. 超过单画布上限的高度被划分为多条带；
 *  2. 跨条带边界绘制 / 读取像素与整张参考图逐点一致；
 *  3. releaseExpired 提前编码释放条带后，carry 带仍可读取接缝靶带；
 *  4. finish 返回的每段都能解码，且内容与参考图对应区域一致。
 *
 * 用法：node scripts/test-tile-output.js
 */
const path = require('path');
const fs = require('fs');
const H = require('./align-harness');

const ROOT = path.resolve(__dirname, '..');

(async () => {
  const browser = await H.createBrowser({ headless: true });
  const { page } = await H.createPage(browser);
  try {
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/utils.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/tile-output.js'), 'utf8') });

    const result = await page.evaluate(async () => {
      const checks = [];
      const W = 256;
      const Hgt = OUTPUT_TILE_HEIGHT * 4 + 1000; // 超过单边上限 32767，必定分 5 段
      const px = (x, y) => [x % 256, y % 256, (x + y) % 256, 255];

      const plan = planOutputTiles(W, Hgt);
      checks.push({ name: '分块数量', ok: plan.tiles.length === 5, got: plan.tiles.length });
      checks.push({
        name: '条带高度',
        ok: plan.tileHeights[0] === OUTPUT_TILE_HEIGHT &&
            plan.tileHeights[4] === 1000,
        got: plan.tileHeights
      });

      // 参考图：整张 + 逐行模式，尺寸 4.4MP，在单画布安全范围内。
      const ref = new OffscreenCanvas(W, Hgt);
      const refCtx = ref.getContext('2d', { willReadFrequently: true });
      const refData = refCtx.createImageData(W, Hgt);
      for (let y = 0; y < Hgt; y++) {
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          const p = px(x, y);
          refData.data[i] = p[0];
          refData.data[i + 1] = p[1];
          refData.data[i + 2] = p[2];
          refData.data[i + 3] = p[3];
        }
      }
      refCtx.putImageData(refData, 0, 0);

      const surface = createTiledSurface(W, Hgt, { format: 'png' });
      // 分三段绘制，模拟逐帧推进；中途释放已远离前沿的条带。
      // 先画到越过第一条带（12000 > 8192+carry），触发 tile0 编码释放；
      // 此时立即读接缝靶带（真实流程中读取就发生在前沿附近）。
      let front = 0;
      while (front < 12000) {
        const h = Math.min(4000, 12000 - front);
        surface.drawImageSlice(ref, front, front, h);
        front += h;
        await surface.releaseExpired(front);
      }

      // 跨第一条带边界的读取（接缝靶带场景）。
      const bandTop = OUTPUT_TILE_HEIGHT - 72;
      const band = surface.readRows(bandTop, 72);
      let bandOk = !!band && band.rows === 72;
      if (bandOk) {
        const expect = refCtx.getImageData(0, bandTop, W, 72).data;
        for (let i = 0; i < expect.length; i += 97) {
          if (Math.abs(band.data[i] - expect[i]) > 2) { bandOk = false; break; }
        }
      }
      checks.push({ name: '跨条带 readRows 一致', ok: bandOk });

      // 继续画完剩余内容。
      while (front < Hgt) {
        const h = Math.min(4000, Hgt - front);
        surface.drawImageSlice(ref, front, front, h);
        front += h;
        await surface.releaseExpired(front);
      }

      const encoded = await surface.finish();
      checks.push({ name: 'finish 段数', ok: encoded.dataUrls.length === 5, got: encoded.dataUrls.length });

      // 每段解码后抽查像素（含段首、段尾）。
      let tileOk = true;
      let top = 0;
      const tileHeights = encoded.plan.tileHeights;
      for (let t = 0; t < encoded.dataUrls.length; t++) {
        const bmp = await createImageBitmap(
          await fetch(encoded.dataUrls[t]).then(r => r.blob())
        );
        const ys = [0, Math.floor(bmp.height / 2), bmp.height - 1];
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const cx = c.getContext('2d', { willReadFrequently: true });
        cx.drawImage(bmp, 0, 0);
        const data = cx.getImageData(0, 0, bmp.width, bmp.height).data;
        for (const ly of ys) {
          const gy = top + ly;
          const p = px(10, gy);
          const i = (ly * bmp.width + 10) * 4;
          if (Math.abs(data[i] - p[0]) > 2 ||
              Math.abs(data[i + 1] - p[1]) > 2 ||
              Math.abs(data[i + 2] - p[2]) > 2) {
            tileOk = false;
          }
        }
        if (bmp.height !== tileHeights[t]) tileOk = false;
        bmp.close();
        top += tileHeights[t];
      }
      checks.push({ name: '分段像素与参考图一致', ok: tileOk });

      // 收尾裁剪：只编码前 10000 行（应得 8192 + 1808 两段）。
      const cropped = createTiledSurface(W, Hgt, { format: 'png' });
      cropped.drawImageSlice(ref, 0, 0, Hgt);
      const croppedOut = await cropped.finish(10000);
      const croppedOk = croppedOut.dataUrls.length === 2 &&
        croppedOut.plan.tileHeights[0] === OUTPUT_TILE_HEIGHT &&
        croppedOut.plan.tileHeights[1] === 10000 - OUTPUT_TILE_HEIGHT &&
        croppedOut.plan.height === 10000;
      checks.push({
        name: 'finish(limit) 按实际高度裁剪',
        ok: croppedOk,
        got: { heights: croppedOut.plan.tileHeights, height: croppedOut.plan.height }
      });

      return { checks, tileHeights: tileHeights };
    });

    let failed = 0;
    for (const c of result.checks) {
      if (!c.ok) failed++;
      console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.got !== undefined ? '  got=' + JSON.stringify(c.got) : ''}`);
    }
    console.log(`\n=== 汇总: ${result.checks.length - failed} passed, ${failed} failed ===`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    await browser.close();
  }
})().catch(err => {
  console.error('测试异常:', err);
  process.exit(1);
});
