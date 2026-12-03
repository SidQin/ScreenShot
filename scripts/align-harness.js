#!/usr/bin/env node
'use strict';
/**
 * align-harness.js — 端到端流水线 harness（浏览器侧）
 *
 * 目标：在真实 Chromium / 系统 Chrome 的页面上下文里，按 background.js 的
 * importScripts 顺序加载全部模块（自动包含工程师新增的 src/content-align.js），
 * mock chrome.* / debugger / tabs / storage / scripting / runtime，
 * 然后跑完整 processManualRecordedFrames + stitchCapturedFrames，拿到最终输出图 dataUrl。
 *
 * 为什么用浏览器：设计 6.1 要求复现真实流水线，OffscreenCanvas /
 * createImageBitmap / FileReader / JPEG q60 + q0.92 二次编码全部是浏览器原生实现。
 * Node 侧 canvas/sharp/pngjs/jpeg-js 全部缺失，不能用 Node 重建编解码链。
 *
 * 本文件只被 align-synth.js / align-measure.js require，不修改 src/ 下任何文件。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

/* ───────────────────────── Playwright 解析 ───────────────────────── */

function resolvePlaywright() {
  if (process.env.SS_PLAYWRIGHT_MODULE) return process.env.SS_PLAYWRIGHT_MODULE;
  for (const m of ['playwright', 'playwright-core']) {
    try { return require.resolve(m); } catch (_) { /* next */ }
  }
  let globalRoot = '';
  try { globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(); } catch (_) { /* ignore */ }
  const candidates = [
    globalRoot && path.join(globalRoot, '@playwright/cli/node_modules/playwright'),
    globalRoot && path.join(globalRoot, '@playwright/cli/node_modules/playwright-core'),
    '/Users/sidqin/.workbuddy/binaries/node/versions/22.22.2-6/lib/node_modules/@playwright/cli/node_modules/playwright'
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'package.json'))) return c;
  }
  // 兜底：扫描 workbuddy 自带 node 版本目录
  const base = '/Users/sidqin/.workbuddy/binaries/node/versions';
  if (fs.existsSync(base)) {
    for (const v of fs.readdirSync(base)) {
      const c = path.join(base, v, 'lib/node_modules/@playwright/cli/node_modules/playwright');
      if (fs.existsSync(path.join(c, 'package.json'))) return c;
    }
  }
  throw new Error('找不到 playwright / playwright-core 模块；可设置 SS_PLAYWRIGHT_MODULE 指定绝对路径');
}

let _pw = null;
function playwright() {
  if (!_pw) _pw = require(resolvePlaywright());
  return _pw;
}

async function createBrowser(opts = {}) {
  const pw = playwright();
  const launch = {
    headless: opts.headless !== false,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--allow-file-access-from-files']
  };
  if (opts.channel !== false) launch.channel = opts.channel || 'chrome';
  let browser;
  try {
    browser = await pw.chromium.launch(launch);
  } catch (e) {
    if (opts.channel !== false) {
      // channel:'chrome' 不可用时退回 Playwright 自带 Chromium
      delete launch.channel;
      browser = await pw.chromium.launch(launch);
    } else {
      throw e;
    }
  }
  return browser;
}

async function createPage(browser, opts = {}) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 1024 },
    deviceScaleFactor: 1
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(opts.timeoutMs || 600000);
  page.setDefaultNavigationTimeout(opts.timeoutMs || 600000);
  const logs = [];
  const errors = [];
  page.on('console', msg => {
    const text = msg.text();
    if (logs.length < 20000) logs.push({ type: msg.type(), text });
  });
  page.on('pageerror', err => { errors.push(String(err && err.stack || err)); });
  await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
  await page.evaluate(() => { window.__SS_PAGE_ERRORS__ = []; });
  return { page, ctx, logs, errors };
}

/* ───────────────────────── chrome.* mock 注入源 ───────────────────────── */

function chromeMockSource() {
  return `
(function () {
  const M = {
    listeners: {}, messages: [], stateMessages: [], debuggerCommands: [],
    storage: {}, executedScripts: [], badge: []
  };
  window.__SS_MOCKS__ = M;
  const listener = name => ({
    addListener(fn) { (M.listeners[name] || (M.listeners[name] = [])).push(fn); },
    removeListener(fn) {
      const a = M.listeners[name] || [];
      const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1);
    },
    hasListener(fn) { return (M.listeners[name] || []).indexOf(fn) >= 0; }
  });
  globalThis.chrome = {
    runtime: {
      id: 'ss-synth-extension',
      lastError: undefined,
      getManifest: () => ({ version: '1.2.1', name: 'ScreenShot Synth' }),
      getURL: p => 'chrome-extension://ss-synth-extension/' + String(p || '').replace(/^\\//, ''),
      onMessage: listener('runtime.onMessage'),
      sendMessage: (msg, cb) => { M.messages.push(msg); if (typeof cb === 'function') cb(); }
    },
    debugger: {
      onEvent: listener('debugger.onEvent'),
      onDetach: listener('debugger.onDetach'),
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (...args) => {
        M.debuggerCommands.push(args.map(a => (a && a.tabId !== undefined) ? { tabId: a.tabId } : a));
        return { result: { value: null } };
      }
    },
    tabs: {
      onUpdated: listener('tabs.onUpdated'),
      onRemoved: listener('tabs.onRemoved'),
      sendMessage: (tabId, msg, cb) => {
        M.stateMessages.push(msg);
        if (typeof cb === 'function') cb();
      },
      query: async () => [{ id: 1, url: 'https://synth.example.test/page' }]
    },
    commands: { onCommand: listener('commands.onCommand') },
    action: {
      setBadgeText: o => { M.badge.push(['text', o && o.text]); },
      setBadgeBackgroundColor: o => { M.badge.push(['color', o && o.color]); },
      openPopup: async () => {}
    },
    storage: {
      session: {
        set: async o => { Object.assign(M.storage, o || {}); },
        get: async () => ({})
      },
      local: { set: async () => {}, get: async () => ({}) }
    },
    scripting: {
      executeScript: async args => {
        M.executedScripts.push({ target: args && args.target, func: typeof (args && args.func), argCount: (args && args.args || []).length });
        return [];
      }
    }
  };
  // importScripts 是 Service Worker API；模块由 harness 逐个注入，这里只留占位。
  globalThis.importScripts = function () { /* injected individually by align-harness */ };
  window.__SS_LOADED__ = [];
  window.addEventListener('error', e => { window.__SS_PAGE_ERRORS__.push(String(e.message)); });
})();
`;
}

/* ───────────────────────── importScripts 顺序解析 ───────────────────────── */

function parseImportOrder(backgroundSource) {
  const m = backgroundSource.match(/importScripts\s*\(([\s\S]*?)\)\s*;/);
  if (!m) return [];
  const out = [];
  const re = /['"]([^'"]+\.js)['"]/g;
  let x;
  while ((x = re.exec(m[1])) !== null) out.push(x[1]);
  return out;
}

/**
 * 按 background.js 的 importScripts 顺序注入模块 + background.js 本体。
 * 每个脚本尾部追加加载标记，便于检测 SyntaxError / 重复 const 声明等注入失败。
 */
async function loadModules(page, srcDir, opts = {}) {
  const warnings = [];
  const bgPath = path.join(srcDir, 'background.js');
  if (!fs.existsSync(bgPath)) throw new Error('找不到 background.js: ' + bgPath);
  const bg = fs.readFileSync(bgPath, 'utf8');
  const order = parseImportOrder(bg);
  if (!order.length) warnings.push('background.js 中未解析到 importScripts 列表');

  await page.addScriptTag({ content: chromeMockSource() });

  const injected = [];
  for (const rel of order) {
    const file = path.join(srcDir, rel);
    if (!fs.existsSync(file)) {
      warnings.push('importScripts 列出的文件不存在，已跳过: ' + rel);
      continue;
    }
    const src = fs.readFileSync(file, 'utf8');
    const marker = `\n;window.__SS_LOADED__.push(${JSON.stringify(rel)});\n`;
    await page.addScriptTag({ content: src + marker });
    const ok = await page.evaluate(r => (window.__SS_LOADED__ || []).includes(r), rel);
    if (!ok) warnings.push('脚本未成功执行（可能存在语法错误或 const 重名）: ' + rel);
    injected.push(rel);
  }

  // background.js 本体（importScripts 已被 mock 成 no-op）
  if (opts.loadBackground !== false) {
    const marker = '\n;window.__SS_LOADED__.push("background.js");\n';
    await page.addScriptTag({ content: bg + marker });
    const ok = await page.evaluate(() => (window.__SS_LOADED__ || []).includes('background.js'));
    if (!ok) warnings.push('background.js 未成功执行');
    injected.push('background.js');
  }

  const api = await page.evaluate(() => ({
    hasProcess: typeof processManualRecordedFrames === 'function',
    hasStitch: typeof stitchCapturedFrames === 'function',
    hasCrop: typeof cropManualScreencastFrame === 'function',
    hasContentAlign: typeof globalThis.buildFrameDescriptor === 'function' ||
                     typeof globalThis.alignContent === 'function' ||
                     typeof globalThis.ALIGN_CFG !== 'undefined',
    hasDetectHeader: typeof detectFrozenHeader === 'function',
    loaded: (window.__SS_LOADED__ || []).slice()
  }));
  return { order, injected, warnings, api };
}

/* ───────────────────────── 把 fixture 放进页面 ───────────────────────── */

async function installFixture(page, fixture) {
  // 只放流水线真正需要的字段，避免把裁帧 PNG 大对象塞进页面
  const light = {
    meta: fixture.meta,
    frames: fixture.frames.map(f => ({
      i: f.i, data: f.data, ts: f.ts,
      scrollY: f.scrollY, scrollTop: f.scrollTop,
      trueOffset: f.trueOffset
    }))
  };
  await page.evaluate(fx => { window.__SS_FIXTURE__ = fx; }, light);
}

/* ───────────────────────── 主流水线 ───────────────────────── */

/**
 * 跑完整 processManualRecordedFrames + stitchCapturedFrames，返回最终输出图 dataUrl。
 * 不做任何「通过/失败」断言，只回传测量所需的输出图与可选契约字段。
 */
async function runPipeline(page, opts = {}) {
  return await page.evaluate(async o => {
    const fx = window.__SS_FIXTURE__;
    if (!fx) throw new Error('fixture 未安装');
    const meta = fx.meta;
    const session = {
      sessionId: 'ss-synth-' + meta.case,
      tabId: 1,
      selector: '#ss-synth-region',
      state: 'recording',
      frames: fx.frames.map(f => ({
        data: f.data, t: Date.now(), ts: f.ts, tsSource: 'cdp',
        scrollY: f.scrollY, scrollTop: f.scrollTop,
        docScrollTop: null, rectTop: null, rectLeft: null,
        interpolated: false, sampleLagMs: null, drift: null
      })),
      geometry: meta.geometry,
      cancelRequested: false,
      message: '',
      lastStateAt: 0,
      driftStats: {}, scrollSpeed: {},
      gapStats: { spans: 0, pixels: 0, hint: '' },
      format: 'png', quality: 92,
      recordedBytes: 0, recordStartedAt: Date.now()
    };
    window.__SS_SESSION__ = session;

    const t0 = performance.now();
    let processed;
    try {
      processed = await processManualRecordedFrames(session);
    } catch (e) {
      return { error: 'processManualRecordedFrames 抛错: ' + (e && e.stack || e) };
    }
    const t1 = performance.now();
    if (!processed) return { error: 'processManualRecordedFrames 返回 null（被取消）' };

    const stitchResult = {};
    const positions = o.referencePositions
      ? o.referencePositions.slice()
      : processed.positions.slice();
    const offsets = o.referencePositions
      ? o.referencePositions.slice()
      : processed.offsets.slice();
    let dataUrl;
    const unverifiedSeams = Array.isArray(processed.seamIssues)
      ? processed.seamIssues.length
      : (processed.alignStats && Number(processed.alignStats.unverifiedSeams) || 0);
    try {
      dataUrl = await stitchCapturedFrames(processed.chunks, {
        format: 'png', quality: 92, strict: true,
        headerH: processed.headerH,
        offsets: offsets,
        positions: positions,
        gapFillMode: 'hint',
        seamIssues: processed.seamIssues || [],
        unverifiedSeams: unverifiedSeams,
        result: stitchResult
      });
    } catch (e) {
      return { error: 'stitchCapturedFrames 抛错: ' + (e && e.stack || e) };
    }
    const t2 = performance.now();

    let state = null;
    try { state = getManualCapturePublicState(session); } catch (_) { /* 旧代码可能没有 */ }
    return {
      dataUrl,
      timings: {
        processMs: Math.round(t1 - t0),
        stitchMs: Math.round(t2 - t1),
        totalMs: Math.round(t2 - t0)
      },
      processed: {
        keys: Object.keys(processed || {}),
        chunks: (processed.chunks || []).length,
        headerH: processed.headerH,
        offsets: processed.offsets || [],
        positions: processed.positions || [],
        stats: processed.stats || null,
        gapSpans: processed.gapSpans || [],
        seamIssues: processed.seamIssues || null,
        alignStats: processed.alignStats || null
      },
      stitchResult,
      diagnostics: state && state.diagnostics || null,
      gapStats: session.gapStats || null,
      message: session.message || '',
      stateMessages: (window.__SS_MOCKS__.stateMessages || []).slice(-6),
      storedDataUrl: (window.__SS_MOCKS__.executedScripts || []).length,
      pageErrors: (window.__SS_PAGE_ERRORS__ || []).slice(-10)
    };
  }, { referencePositions: opts.referencePositions || null });
}

/**
 * 噪声地板 / 标定对照：绕过对齐决策，用真实 trueOffsets 作为 positions，
 * 但仍走完整 cropManualScreencastFrame（q60 解码 + q0.92 二次编码）与
 * stitchCapturedFrames 的同一绘制路径。产物同样是「最终输出图」。
 */
async function runReference(page, opts = {}) {
  return await page.evaluate(async () => {
    const fx = window.__SS_FIXTURE__;
    const meta = fx.meta;
    const chunks = [];
    for (const f of fx.frames) {
      try {
        const c = await cropManualScreencastFrame(meta.geometry, f.data);
        chunks.push({ dataUrl: c.dataUrl, width: c.width, height: c.height, pixelData: c.pixelData });
      } catch (e) {
        return { error: 'reference crop 失败: ' + e };
      }
    }
    const result = {};
    const t0 = performance.now();
    const dataUrl = await stitchCapturedFrames(chunks, {
      format: 'png', quality: 92, strict: true,
      headerH: meta.headerH,
      offsets: fx.frames.map(f => f.trueOffset),
      positions: fx.frames.map(f => f.trueOffset),
      gapFillMode: 'hint',
      result
    });
    return { dataUrl, stitchResult: result, timings: { totalMs: Math.round(performance.now() - t0) }, chunks: chunks.length };
  });
}

/**
 * 自动模式（strict:false）回归对照：不使用 positions/offsets，
 * 走 canvas-stitch 内部 measureOffset + validateFrameMatch 路径。
 * 输出图的 SHA256 供跨版本比对（行为不回退）。
 */
async function runAutoMode(page, opts = {}) {
  return await page.evaluate(async o => {
    const fx = window.__SS_FIXTURE__;
    const meta = fx.meta;
    const frames = fx.frames.slice(0, o.frameCount || 4);
    const chunks = [];
    for (const f of frames) {
      const c = await cropManualScreencastFrame(meta.geometry, f.data);
      chunks.push({ dataUrl: c.dataUrl, width: c.width, height: c.height, pixelData: c.pixelData });
    }
    const result = {};
    const dataUrl = await stitchCapturedFrames(chunks, {
      format: 'png', quality: 92, strict: false,
      gapFillMode: 'hint', result
    });
    return { dataUrl, stitchResult: result, chunks: chunks.length };
  }, { frameCount: opts.frameCount || 4 });
}

/**
 * 完整 finishManualRegionCapture 路径（指标 6：hint 是否出现在完成提示 / diagnostics）。
 * 与 runPipeline 的区别：走完整会话状态机、完成提示文案、storeDataUrl / scripting 注入。
 * storeDataUrl（IndexedDB）在 about:blank 的 opaque origin 下不可用，故 mock 成捕获函数；
 * 这属于「mock storage」范畴，不改变对齐/拼接逻辑。
 */
async function runFullFinish(page) {
  return await page.evaluate(async () => {
    const fx = window.__SS_FIXTURE__;
    if (!fx) throw new Error('fixture 未安装');
    const meta = fx.meta;
    const session = {
      sessionId: 'ss-synth-finish-' + meta.case,
      tabId: 1, selector: '#ss-synth-region', state: 'recording',
      frames: fx.frames.map(f => ({
        data: f.data, t: Date.now(), ts: f.ts, tsSource: 'cdp',
        scrollY: f.scrollY, scrollTop: f.scrollTop,
        docScrollTop: null, rectTop: null, rectLeft: null,
        interpolated: false, sampleLagMs: null, drift: null
      })),
      geometry: meta.geometry,
      cancelRequested: false, message: '', lastStateAt: 0,
      driftStats: {}, scrollSpeed: {},
      gapStats: { spans: 0, pixels: 0, hint: '' },
      format: 'png', quality: 92,
      recordedBytes: 0, recordStartedAt: Date.now()
    };
    const captured = { dataUrl: null };
    const origStore = globalThis.storeDataUrl;
    globalThis.storeDataUrl = async u => { captured.dataUrl = u; };
    // manualCaptureSession 是 classic script 顶层的 let（全局 declarative 绑定），
    // 必须用裸标识符赋值；globalThis.xxx 只会写 object record，不会更新该绑定。
    manualCaptureSession = session;
    window.__SS_SESSION__ = session;
    const t0 = performance.now();
    let result;
    try {
      result = await finishManualRegionCapture(session.sessionId);
    } catch (e) {
      globalThis.storeDataUrl = origStore;
      return { error: 'finishManualRegionCapture 抛错: ' + (e && e.stack || e) };
    }
    globalThis.storeDataUrl = origStore;
    const stateMessages = (window.__SS_MOCKS__.stateMessages || []).slice();
    return {
      result,
      dataUrl: captured.dataUrl,
      timings: { totalMs: Math.round(performance.now() - t0) },
      message: session.message || '',
      gapStats: session.gapStats || null,
      stateMessages: stateMessages.slice(-8),
      diagnostics: (function () { try { return getManualCapturePublicState(session).diagnostics; } catch (_) { return null; } })(),
      executedScripts: (window.__SS_MOCKS__.executedScripts || []).length,
      pageErrors: (window.__SS_PAGE_ERRORS__ || []).slice(-10)
    };
  });
}

/**
 * 6.3 阈值标定：在不改 src/ 的前提下覆盖对齐常量（NCC_STRONG / PEAK_MARGIN /
 * PRIOR_LAMBDA 等）。ALIGN_CFG 是 content-align.js 顶层的 const 对象，属性可写。
 */
async function setAlignCfg(page, overrides) {
  return await page.evaluate(o => {
    const api = (typeof globalThis !== 'undefined' && globalThis.ContentAlign) || null;
    const cfg = (typeof ALIGN_CFG !== 'undefined') ? ALIGN_CFG :
                (api && api.ALIGN_CFG) || (globalThis.ALIGN_CFG || null);
    if (!cfg || typeof cfg !== 'object') return { available: false };
    Object.assign(cfg, o);
    return {
      available: true,
      via: api && api.ALIGN_CFG === cfg ? 'ContentAlign.ALIGN_CFG / ALIGN_CFG(同一对象)' : 'global ALIGN_CFG',
      effective: JSON.parse(JSON.stringify(cfg))
    };
  }, overrides || {});
}

module.exports = {
  ROOT, resolvePlaywright, playwright, createBrowser, createPage,
  chromeMockSource, parseImportOrder, loadModules, installFixture,
  runPipeline, runReference, runAutoMode, runFullFinish, setAlignCfg
};
