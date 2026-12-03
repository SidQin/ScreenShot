/*
 * browser-polyfill.js — 最小化 browser.* ↔ chrome.* 兼容层
 * 仅覆盖本扩展用到的 API，用于在 Firefox/Chrome/Safari 上统一调用。
 *
 * 使用方式：在每个扩展页面（popup/background）的脚本最开头引入。
 * background.js 已通过 importScripts 加载本文件；
 * popup.html 用 <script src="src/browser-polyfill.js"> 放在 popup.js 之前。
 *
 * 注意：Service Worker 里 importScripts 加载顺序保证 polyfill 先运行。
 */

(function () {
  'use strict';

  // 如果已有全局 browser 对象（Firefox 原生），不覆盖
  if (typeof globalThis.browser !== 'undefined') return;

  // Chrome 扩展 API 全部在 chrome.* 命名空间
  if (typeof globalThis.chrome !== 'undefined') {
    globalThis.browser = globalThis.chrome;
  }
})();

// ── 运行时能力检测（各模块按需使用） ──

// Firefox 不支持 chrome.debugger（CDP）。Firefox 对应的是 devtools.debugger，
// 但能力差距很大，且需要用户打开 devtools 面板才能用。
// 所以在 Firefox 上，所有依赖 debugger 的截图方式（captureFullPage、
// captureCanvasVirtualScroll 等）会自动降级或提示用户。
const SS_CAPABILITIES = {
  hasDebugger: typeof chrome !== 'undefined' && !!chrome.debugger,
  hasOffscreenCanvas: typeof OffscreenCanvas !== 'undefined',
  isServiceWorker: typeof importScripts === 'function',
  // Firefox 下 MV3 service worker 不支持 chrome.action.setBadgeText，
  // 但 popup 里可以通过 browserAction 实现。
  hasBrowserAction: typeof chrome !== 'undefined' && (!!chrome.browserAction || !!chrome.action)
};

// 全局暴露（各模块通过 importScripts 共享作用域）
self.SS_CAPABILITIES = SS_CAPABILITIES;
