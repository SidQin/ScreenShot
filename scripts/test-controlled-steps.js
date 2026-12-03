#!/usr/bin/env node
'use strict';
/**
 * test-controlled-steps.js — P1 原生可控步进采集端到端测试
 *
 * 构造一个原生滚动列表，每行进入视口时播放 450ms 的 scaleY/opacity 入场动画。
 * 旧的手动录屏会把动画过渡态截进长图；可控步进应在每步等待动画结束后再截。
 *
 * 断言：
 *  1. 输出高度 = 列表总高（无缺口/截断）；
 *  2. 80 行颜色序列完整（无重复/错位）；
 *  3. 没有任何被压扁的色块（动画过渡态）；
 *  4. 每行色块高度正常（≥30px）。
 *
 * 用法：node scripts/test-controlled-steps.js
 */
const path = require('path');
const fs = require('fs');
const H = require('./align-harness');

const ROOT = path.resolve(__dirname, '..');

(async () => {
  const browser = await H.createBrowser({ headless: true });
  const { page, logs } = await H.createPage(browser);
  try {
    // Node 侧真实截图：页面内 CDP mock 通过该绑定获取 clip 截图。
    await page.exposeFunction('__ssScreenshot', async (params) => {
      const clip = params.clip || {};
      if (!clip.width || !clip.height) {
        console.log('SS-SHOT invalid clip:', JSON.stringify(params));
      }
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

    // 极简 chrome.debugger mock：Runtime.evaluate 在页面内执行，截图走 Node 绑定。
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

    // 构造 80 行原生滚动列表；进入视口的行播放 450ms 入场动画。
    const meta = await page.evaluate(() => {
      const style = document.createElement('style');
      style.textContent = `
        #list { position: absolute; left: 40px; top: 40px; width: 520px; height: 600px; overflow-y: auto; background:#fff; border:1px solid #ddd; box-sizing:border-box; }
        #list .row { height: 60px; display:flex; align-items:center; padding-left:12px; box-sizing:border-box; border-bottom:1px solid #eee; background:#fff; }
        #list .bar { width:18px; height:36px; margin-right:12px; border-radius:2px; flex:0 0 auto; }
        #list .row.enter { animation: rowin .45s ease-out; }
        @keyframes rowin { from { opacity:.25; transform: scaleY(.5); } to { opacity:1; transform: scaleY(1); } }
      `;
      document.head.appendChild(style);
      const list = document.createElement('div');
      list.id = 'list';
      document.body.appendChild(list);
      const colors = [];
      for (let i = 0; i < 80; i++) {
        const r = 30 + (i * 37) % 200;
        const g = 30 + (i * 91) % 200;
        const b = 30 + (i * 53) % 200;
        colors.push([r, g, b]);
        const row = document.createElement('div');
        row.className = 'row';
        row.dataset.i = String(i);
        const bar = document.createElement('div');
        bar.className = 'bar';
        bar.style.background = `rgb(${r},${g},${b})`;
        const span = document.createElement('span');
        span.textContent = 'Row ' + i;
        row.appendChild(bar);
        row.appendChild(span);
        list.appendChild(row);
      }
      const io = new IntersectionObserver(entries => {
        for (const e of entries) {
          if (e.isIntersecting) {
            e.target.classList.add('enter');
            io.unobserve(e.target);
          }
        }
      }, { root: list, threshold: 0.35 });
      // 底部留白 200px，用于验证最终输出会在最后一行内容处裁剪。
      const spacer = document.createElement('div');
      spacer.style.height = '200px';
      list.appendChild(spacer);
      Array.from(list.children).forEach(r => { if (r.classList.contains('row')) io.observe(r); });
      // fixed 悬浮条：不随容器滚动，若不抑制会在每段重复出现。
      // 用纯品红（行色块 R/B 上限 229，不会撞色）便于按像素统计。
      const overlay = document.createElement('div');
      overlay.id = 'fixedbar';
      overlay.style.cssText = 'position:fixed;left:60px;top:160px;width:140px;height:60px;' +
        'background:rgb(255,0,255);z-index:5;';
      document.body.appendChild(overlay);
      return { colors, totalH: 80 * 60, clientH: 600, width: 520 };
    });

    const result = await page.evaluate(async () => {
      // 走真实入口：captureRegionScreenshot → 原生滚动容器 → 可控步进。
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
      const ov = document.getElementById('fixedbar');
      const ovcs = ov ? getComputedStyle(ov) : null;
      return {
        width: bmp.width, height: bmp.height, data: Array.from(data),
        overlayTagged: !!(ov && ov.hasAttribute('data-ss-fixed-hidden')),
        overlayVisible: ovcs ? ovcs.visibility : null,
        fixedStyleTags: document.querySelectorAll('style[data-ss-fixed-hide]').length
      };
    });

    // 第二次：模拟 popup 点击「完成并拼接」（后台置 controlledFinishRequested），
    // 应提前结束并返回较短的长图。
    const stopResult = await page.evaluate(async () => {
      window.isCapturing = false;
      window.captureSessionId = 0;
      window.cancelledSessionId = null;
      window.ensureDebuggerAttached = async () => {};
      window.safeDetachDebugger = async () => {};
      let triggered = false;
      const timer = setTimeout(() => {
        window.controlledFinishRequested = true;
        triggered = true;
      }, 300);
      try {
        const out = await captureRegionScreenshot('tab', '#list', 0, 'png', 92);
        clearTimeout(timer);
        const dataUrl = typeof out.dataUrl === 'string' ? out.dataUrl : out.dataUrl.tiles[0];
        const bmp = await createImageBitmap(await fetch(dataUrl).then(r => r.blob()));
        return { height: bmp.height, clicked: triggered };
      } catch (e) {
        clearTimeout(timer);
        return { height: -1, clicked: triggered, error: String(e) };
      }
    });

    const W = result.width, H = result.height;
    const data = Uint8ClampedArray.from(result.data);
    const colors = meta.colors;
    const px = (x, y) => {
      const i = (y * W + x) * 4;
      return [data[i], data[i + 1], data[i + 2]];
    };
    const near = (a, b, tol = 6) =>
      Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

    // 1. 颜色序列：每行 y = i*60 + 30，x = 20（色块内部）。
    let matched = 0, squished = 0;
    for (let i = 0; i < colors.length; i++) {
      const y = i * 60 + 30;
      if (y >= H) continue;
      const got = px(20, y);
      if (near(got, colors[i])) matched++;
      // 色块高度：从中心向上/下扫描同色像素
      let up = 0, down = 0;
      while (y - up - 1 >= 0 && up < 40 && near(px(20, y - up - 1), colors[i])) up++;
      while (y + down + 1 < H && down < 40 && near(px(20, y + down + 1), colors[i])) down++;
      if (up + down + 1 < 30) squished++;
    }

    // fixed 悬浮条是纯品红 (255,0,255)；行色块分量上限 229，可按像素唯一识别。
    let magenta = 0;
    for (let i = 0; i < W * H; i++) {
      const j = i * 4;
      if (data[j] > 245 && data[j + 1] < 10 && data[j + 2] > 245) magenta++;
    }

    const checks = [
      // 列表底部还有 200px 留白；输出应裁到最后一行附近，而不是 5000px。
      { name: '输出高度≈列表内容高（底部留白已裁）', ok: Math.abs(H - meta.totalH) <= 20, got: H },
      { name: '80 行颜色序列完整', ok: matched >= 78, got: `${matched}/80` },
      { name: '无压扁色块（动画已被等待）', ok: squished === 0, got: squished },
      { name: '用户点「完成并拼接」可提前结束', ok: stopResult.clicked && stopResult.height > 0 && stopResult.height < 2000, got: stopResult.height },
      // fixed 悬浮条每段都会出现在同一位置，抑制后长图里应一处都没有。
      { name: 'fixed 悬浮条未进入长图', ok: magenta === 0, got: magenta },
      {
        name: '采集结束后 fixed 元素已恢复',
        ok: result.overlayTagged === false && result.overlayVisible === 'visible' && result.fixedStyleTags === 0,
        got: { tagged: result.overlayTagged, visibility: result.overlayVisible, styleTags: result.fixedStyleTags }
      }
    ];
    const diag = logs.filter(l => /可控步进|校验偏差|fixed/.test(l.text)).map(l => l.text).slice(0, 12);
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
