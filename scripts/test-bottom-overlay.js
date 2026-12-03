#!/usr/bin/env node
'use strict';
/**
 * test-bottom-overlay.js — 帧底「视口固定」覆盖带裁剪回归
 *
 * 现象：滚动容器底部常有一条固定在视口上的渐变遮罩 / 滚动静影（sticky 底栏、
 * 半透明渐变层）。它不随内容滚动，每帧截图都会带上；拼接后会在每个接缝重复
 * 一条灰色过渡带。
 *
 * 用例：在列表底部覆盖一条 80px 的绝对定位渐变层（不被 fixed 抑制隐藏），
 * 走真实可控步进入口采集。修复后拼接时按检测高度裁掉每帧底部覆盖带，
 * 成图中不应再出现任何重复的灰带，且行内容完整。
 *
 * 用法：node scripts/test-bottom-overlay.js
 */
const path = require('path');
const fs = require('fs');
const H = require('./align-harness');

const ROOT = path.resolve(__dirname, '..');

(async () => {
  const browser = await H.createBrowser({ headless: true });
  const { page, logs } = await H.createPage(browser);
  try {
    await page.exposeFunction('__ssScreenshot', async (params) => {
      const clip = params.clip || {};
      const type = params.format === 'jpeg' ? 'jpeg' : 'png';
      const buf = await page.screenshot({
        clip: {
          x: Math.max(0, clip.x), y: Math.max(0, clip.y),
          width: Math.max(1, clip.width), height: Math.max(1, clip.height)
        },
        type,
        animations: 'allow'
      });
      return buf.toString('base64');
    });

    await page.evaluate(() => {
      window.chrome = window.chrome || {};
      window.chrome.runtime = {
        id: 'test', lastError: null,
        sendMessage: (_msg, cb) => { if (cb) cb(); }
      };
      window.chrome.debugger = {
        sendCommand: async (_target, method, params) => {
          if (method === 'Runtime.evaluate') {
            try {
              const fn = new Function('return (' + params.expression + ')');
              const value = await fn();
              return { result: { value } };
            } catch (e) {
              return { result: { value: null }, exceptionDetails: { text: String(e) } };
            }
          }
          if (method === 'Page.captureScreenshot') {
            return { data: await window.__ssScreenshot(params || {}) };
          }
          if (method === 'Page.getLayoutMetrics') {
            return {
              cssContentSize: { x: 0, y: 0, width: 1280, height: 1024 },
              contentSize: { x: 0, y: 0, width: 1280, height: 1024 }
            };
          }
          return {};
        }
      };
    });

    for (const rel of ['src/utils.js', 'src/tile-output.js', 'src/canvas-stitch.js', 'src/content-align.js', 'src/capture-region.js']) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, rel), 'utf8') });
    }

    // 70 行原生列表 + 底部 80px 视口固定渐变覆盖层（绝对定位，模拟底栏静影）。
    // 每行放一条横向色带（位于 measureOffset 的采样列内）保证行内容唯一，
    // 背景保持浅色，便于检测覆盖带造成的整行压暗。
    const meta = await page.evaluate(() => {
      const BASE = 247;
      const style = document.createElement('style');
      style.textContent = `
        #list { position: absolute; left: 40px; top: 40px; width: 520px; height: 600px; overflow-y: auto; background: rgb(${BASE},${BASE},${BASE}); border:1px solid #ddd; box-sizing:border-box; }
        #list .row { position:relative; height: 60px; padding-left:12px; box-sizing:border-box; border-bottom:1px solid #eee; background: rgb(${BASE},${BASE},${BASE}); }
        #list .stripe { position:absolute; left:110px; top:12px; width:300px; height:14px; border-radius:2px; }
        #list .txt { position:absolute; left:12px; top:30px; font:12px sans-serif; color:#333; }
      `;
      document.head.appendChild(style);
      const list = document.createElement('div');
      list.id = 'list';
      document.body.appendChild(list);
      const colors = [];
      for (let i = 0; i < 70; i++) {
        const r = 30 + (i * 37) % 200;
        const g = 30 + (i * 91) % 200;
        const b = 30 + (i * 53) % 200;
        colors.push([r, g, b]);
        const row = document.createElement('div');
        row.className = 'row';
        const stripe = document.createElement('div');
        stripe.className = 'stripe';
        stripe.style.background = `rgb(${r},${g},${b})`;
        const txt = document.createElement('span');
        txt.className = 'txt';
        txt.textContent = 'Row ' + i;
        row.appendChild(stripe);
        row.appendChild(txt);
        list.appendChild(row);
      }
      const spacer = document.createElement('div');
      spacer.style.height = '200px';
      list.appendChild(spacer);

      // 覆盖层：盖住列表底部一段，但不紧贴容器底（底部留 15px 干净留白，
      // 模拟真机「遮罩与容器底有间距」的情况——旧实现会因此漏检）。
      const fade = document.createElement('div');
      fade.id = 'bottomfade';
      fade.style.cssText = 'position:absolute;left:41px;top:552px;width:518px;height:72px;' +
        'background:linear-gradient(to top, rgba(0,0,0,0.14), rgba(0,0,0,0));pointer-events:none;z-index:5;';
      document.body.appendChild(fade);

      return { colors, totalH: 70 * 60, base: BASE };
    });

    const result = await page.evaluate(async () => {
      window.isCapturing = false;
      window.captureSessionId = 0;
      window.cancelledSessionId = null;
      window.ensureDebuggerAttached = async () => {};
      window.safeDetachDebugger = async () => {};
      const out = await captureRegionScreenshot('tab', '#list', 0, 'png', 92);
      const dataUrl = typeof out.dataUrl === 'string' ? out.dataUrl : out.dataUrl.tiles[0];
      const bmp = await createImageBitmap(await fetch(dataUrl).then(r => r.blob()));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.drawImage(bmp, 0, 0);
      const data = cx.getImageData(0, 0, bmp.width, bmp.height).data;
      return { width: bmp.width, height: bmp.height, data: Array.from(data) };
    });

    const W = result.width, Ht = result.height;
    const data = Uint8ClampedArray.from(result.data);
    const px = (x, y) => {
      const i = (y * W + x) * 4;
      return [data[i], data[i + 1], data[i + 2]];
    };
    const near = (a, b, tol = 6) =>
      Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

    // 背景采样：x=430 处无条纹（条纹占 x≈109~409），y 取行内偏下避开文字。
    let minBg = 255, maxBg = 0, darkestRow = -1;
    for (let i = 0; i < meta.colors.length; i++) {
      const y = i * 60 + 45;
      if (y >= Ht) break;
      const v = px(430, y);
      const lum = (v[0] + v[1] + v[2]) / 3;
      if (lum < minBg) { minBg = lum; darkestRow = i; }
      maxBg = Math.max(maxBg, lum);
    }
    let matched = 0;
    const missRows = [];
    for (let i = 0; i < meta.colors.length; i++) {
      const y = i * 60 + 19;
      if (y >= Ht) { missRows.push(i + ':out'); continue; }
      if (near(px(250, y), meta.colors[i], 8)) matched++;
      else missRows.push(i + ':' + px(250, y).join(',') + '/' + meta.colors[i].join(','));
    }

    const checks = [
      // 覆盖层若未裁掉，采样行会被压暗到 ~215；修复后应接近底色 247。
      { name: '底部覆盖带未在接缝重复（背景亮度均匀）', ok: minBg > meta.base - 12, got: { minBg, maxBg, darkestRow, base: meta.base } },
      { name: '70 行颜色序列完整', ok: matched >= 68, got: `${matched}/70 ${missRows.join(' | ')}` },
      { name: '输出高度≈列表内容高', ok: Math.abs(Ht - meta.totalH) <= 120, got: Ht }
    ];
    const diag = logs.filter(l => /覆盖带|可控步进|流式拼接/.test(l.text)).map(l => l.text).slice(0, 10);
    if (diag.length) console.log('采集诊断:\n' + diag.join('\n'));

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
