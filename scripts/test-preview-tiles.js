#!/usr/bin/env node
'use strict';
/**
 * test-preview-tiles.js — 全屏预览里分块长图必须「无缝」堆叠
 *
 * 背景：预览页把多条带各渲染成一个 <img>。旧实现每段独立 Math.round 高度，
 * 且每段都带 border-radius / 独立阴影，缩放（非 100%）时段间会出现 1px 缝
 * 或圆角缺口，看起来像拼接痕迹；下载的整图数据本身是连续的。
 *
 * 断言：
 *  1. 分块用同一个 __ss_stack 容器，圆角/阴影只在容器上；
 *  2. 每段圆角为 0，段与段上下边界严格相接（含适应缩放与放大/缩小后）；
 *  3. 各段左右边界与容器一致。
 *
 * 用法：node scripts/test-preview-tiles.js
 */
const path = require('path');
const fs = require('fs');
const H = require('./align-harness');

const ROOT = path.resolve(__dirname, '..');

(async () => {
  const browser = await H.createBrowser({ headless: true });
  const { page } = await H.createPage(browser);
  try {
    for (const rel of ['src/utils.js', 'src/tile-output.js', 'src/canvas-stitch.js', 'src/content-align.js', 'src/capture-region.js']) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, rel), 'utf8') });
    }

    const tiles = await page.evaluate(async () => {
      async function mk(w, h, color) {
        const c = new OffscreenCanvas(w, h);
        const x = c.getContext('2d');
        x.fillStyle = color;
        x.fillRect(0, 0, w, h);
        return c.convertToBlob({ type: 'image/png' }).then(blobToDataUrl);
      }
      return [await mk(300, 400, '#c0392b'), await mk(300, 600, '#2c3e90')];
    });

    await page.evaluate(({ tiles }) => {
      injectPreviewOverlay(null, tiles, {
        width: 300, height: 1000, tileHeights: [400, 600], format: 'png'
      });
    }, { tiles });

    // 等两段都解码完成、初始 fit scale 已应用
    await page.waitForFunction(() => {
      const stack = document.querySelector('#__ss_preview_overlay__ .__ss_stack');
      if (!stack) return false;
      const imgs = Array.from(stack.querySelectorAll('img'));
      return imgs.length === 2 && imgs.every(im => im.complete && im.naturalWidth > 0) &&
        stack.getBoundingClientRect().width > 0;
    }, null, { timeout: 10000 });

    async function measure() {
      return await page.evaluate(() => {
        const stack = document.querySelector('#__ss_preview_overlay__ .__ss_stack');
        const imgs = Array.from(stack.querySelectorAll('img'));
        const sr = stack.getBoundingClientRect();
        return {
          stackRadius: getComputedStyle(stack).borderTopLeftRadius,
          stackW: Math.round(sr.width * 100) / 100,
          items: imgs.map(im => {
            const r = im.getBoundingClientRect();
            const cs = getComputedStyle(im);
            return {
              top: Math.round((r.top - sr.top) * 100) / 100,
              bottom: Math.round((r.bottom - sr.top) * 100) / 100,
              left: Math.round((r.left - sr.left) * 100) / 100,
              width: Math.round(r.width * 100) / 100,
              radius: cs.borderTopLeftRadius
            };
          })
        };
      });
    }

    function seamFree(g) {
      let maxGap = 0, maxEdge = 0;
      for (let i = 1; i < g.items.length; i++) {
        maxGap = Math.max(maxGap, Math.abs(g.items[i].top - g.items[i - 1].bottom));
      }
      for (const it of g.items) {
        maxEdge = Math.max(maxEdge, Math.abs(it.left), Math.abs(it.width - g.stackW));
      }
      const radiusOk = g.items.every(it => it.radius === '0px');
      return { maxGap, maxEdge, radiusOk };
    }

    const fit = await measure();
    const fitSeam = seamFree(fit);

    // 放大两次 + 缩小一次，验证非 100% 比例下仍无缝
    await page.click('#__ss_zoom_in');
    await page.waitForTimeout(350);
    await page.click('#__ss_zoom_in');
    await page.waitForTimeout(350);
    const zoomed = await measure();
    const zoomedSeam = seamFree(zoomed);
    await page.click('#__ss_zoom_out');
    await page.waitForTimeout(350);
    const shrunk = await measure();
    const shrunkSeam = seamFree(shrunk);

    const checks = [
      { name: '分块用统一容器且只在容器上留圆角', ok: fit.stackRadius === '6px' && fit.items.length === 2, got: fit.stackRadius },
      { name: '适应比例下段间无缝隙', ok: fitSeam.maxGap <= 0.01 && fitSeam.radiusOk && fitSeam.maxEdge <= 0.01, got: fitSeam },
      { name: '放大后段间无缝隙', ok: zoomedSeam.maxGap <= 0.01 && zoomedSeam.radiusOk && zoomedSeam.maxEdge <= 0.01, got: zoomedSeam },
      { name: '缩小后段间无缝隙', ok: shrunkSeam.maxGap <= 0.01 && shrunkSeam.radiusOk && shrunkSeam.maxEdge <= 0.01, got: shrunkSeam }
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
