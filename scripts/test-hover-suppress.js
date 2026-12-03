#!/usr/bin/env node
'use strict';
/**
 * test-hover-suppress.js — 手动录制期 hover 抑制的浏览器侧自测
 *
 * 验证：
 *  1. 原生滚动容器被判定为可抑制，行元素 pointer-events 变为 none；
 *  2. 鼠标移到行上不再触发 :hover，但真实滚轮仍能滚动容器（命中目标回到容器）；
 *  3. 工具条不受影响（pointer-events:auto 覆盖）；
 *  4. cleanup 后样式移除、pointer-events 恢复。
 *
 * 用法：node scripts/test-hover-suppress.js
 */
const path = require('path');
const H = require('./align-harness');

const ROOT = path.resolve(__dirname, '..');

(async () => {
  const browser = await H.createBrowser({ headless: true });
  const { page } = await H.createPage(browser);
  try {
    const mod = await H.loadModules(page, ROOT, { loadBackground: false });
    if (mod.warnings.length) console.log('加载警告:', mod.warnings.join(' | '));

    await page.evaluate(() => {
      const style = document.createElement('style');
      style.textContent = `
        #scroller { position: absolute; left: 20px; top: 20px; width: 420px; height: 300px; overflow-y: auto; background: #fff; }
        #scroller .row { height: 40px; border-bottom: 1px solid #eee; }
        #scroller .row:hover { background: rgb(255, 0, 0); }
      `;
      document.head.appendChild(style);
      const scroller = document.createElement('div');
      scroller.id = 'scroller';
      for (let i = 0; i < 60; i++) {
        const row = document.createElement('div');
        row.className = 'row';
        row.textContent = 'row ' + i;
        scroller.appendChild(row);
      }
      document.body.appendChild(scroller);
    });

    await page.evaluate(() => {
      manualCapturePageMain('hover-test', { corner: 'bottom-right', overlaps: false }, '#scroller');
    });
    await page.waitForTimeout(150);

    const state = await page.evaluate(() => {
      const row = document.querySelector('#scroller .row');
      const toolbar = document.getElementById('__ss_manual_capture_toolbar__');
      return {
        hoverPointerEvents: getComputedStyle(row).pointerEvents,
        toolbarExists: !!toolbar,
        toolbarPointerEvents: toolbar ? getComputedStyle(toolbar).pointerEvents : null,
        styleCount: document.querySelectorAll('style[data-ss-hover-suppress]').length
      };
    });

    // 真实鼠标悬停 + 滚轮：pointer-events:none 应让 :hover 不命中行，
    // 滚轮命中容器本身，原生滚动仍生效。
    await page.mouse.move(120, 120);
    await page.waitForTimeout(120);
    const hovered = await page.evaluate(() => {
      const el = document.querySelector('#scroller .row:hover');
      return el ? el.textContent : null;
    });
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(250);
    const scrollTop = await page.evaluate(() => document.getElementById('scroller').scrollTop);

    const afterCleanup = await page.evaluate(() => {
      window.__ss_manual_capture_session__.cleanup();
      const row = document.querySelector('#scroller .row');
      return {
        hoverPointerEvents: getComputedStyle(row).pointerEvents,
        styleCount: document.querySelectorAll('style[data-ss-hover-suppress]').length,
        toolbarExists: !!document.getElementById('__ss_manual_capture_toolbar__')
      };
    });

    const checks = [
      { name: '行 pointer-events=none', ok: state.hoverPointerEvents === 'none', got: state.hoverPointerEvents },
      { name: '仅注入一份抑制样式', ok: state.styleCount === 1, got: state.styleCount },
      { name: '工具条存在且可点击', ok: state.toolbarExists && state.toolbarPointerEvents === 'auto', got: state.toolbarPointerEvents },
      { name: '悬停不再命中行', ok: hovered === null, got: hovered },
      { name: '滚轮仍能滚动容器', ok: scrollTop > 0, got: scrollTop },
      { name: 'cleanup 恢复 pointer-events', ok: afterCleanup.hoverPointerEvents !== 'none', got: afterCleanup.hoverPointerEvents },
      { name: 'cleanup 移除样式与工具条', ok: afterCleanup.styleCount === 0 && !afterCleanup.toolbarExists }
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
