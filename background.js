// Service Worker 启动日志
console.log('[SS] ScreenShot Service Worker 启动, version:', chrome.runtime.getManifest().version);

// ── 截图会话管理（替代全局 screenshotCancelled）──
let isCapturing = false;          // 互斥锁：同一时间只允许一个截图操作
let captureSessionId = 0;         // 递增会话 ID，用于取消特定会话
let cancelledSessionId = null;    // 被取消的会话 ID
// 用户在 popup 点击「完成并拼接」：可控步进/虚拟滚动采集循环读到后尽快收尾。
let controlledFinishRequested = false;

// ── OffscreenCanvas 像素上限 ──
// 超长输出改由 src/tile-output.js 分块处理（单边 32767 / 单块约 2.68 亿像素），
// 不再对整个输出高度设统一上限。

// ── IndexedDB 常量 ──
const IDB_NAME    = 'ss_store';
const IDB_VERSION = 1;
const IDB_STORE   = 'screenshots';
const IDB_KEY     = 'current';

// ── Firefox 兼容：不支持 chrome.debugger，优雅降级检测 ──
function _throwNoDebugger() {
  const msg = '当前浏览器不支持 Chrome DevTools Protocol（debugger API）。' +
              '\n该功能需要 Chrome 或 Edge 浏览器，请切换后再试。' +
              '\n(Firefox 暂不支持扩展级别的 CDP 调用)';
  const err = new Error(msg);
  err.code = 'NO_DEBUGGER';
  throw err;
}

// ── Debugger 辅助：安全附加（已附加则忽略）──
async function ensureDebuggerAttached(tabId) {
  // Firefox / Safari 等不支持 debugger API 的浏览器，直接抛出明确错误
  if (typeof chrome === 'undefined' || !chrome.debugger || typeof chrome.debugger.attach !== 'function') {
    _throwNoDebugger();
  }
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (e.message && e.message.includes('Already attached')) {
      // 已经附加，直接继续
    } else {
      throw e;
    }
  }
}

// ── Debugger 辅助：安全分离（未附加则静默忽略）──
async function safeDetachDebugger(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch (_) {
    // 静默忽略（如 "Not attached" 错误）
  }
}

// ── 接收录屏帧（手动滚动拼接）──
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof handleManualDebuggerEvent !== 'function') return;
  handleManualDebuggerEvent(source.tabId, method, params);
});

// ── 用户手动关闭调试条时清理状态 ──
chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof manualCaptureSession !== 'undefined' && manualCaptureSession &&
      manualCaptureSession.tabId === source.tabId) {
    handleManualDebuggerDetach(source.tabId);
    return;
  }
  // 清理截图会话状态，防止后续操作认为 debugger 仍附加
  if (isCapturing) {
    if (captureSessionId > 0) cancelledSessionId = captureSessionId;
    isCapturing = false;
  }
});

// ══════════════════════════════════════════
// 加载各模块（importScripts 顺序保证依赖关系）
// ══════════════════════════════════════════
// 依赖链：browser-polyfill (能力检测) → utils → idb → tile-output
//        → scroll-strategies → canvas-stitch (依赖 scroll-strategies + tile-output)
//        → content-align (纯函数对齐内核，manual-capture 依赖；必须在它之前)
//        → capture-full (依赖 utils + idb + 入口壳 debugger 辅助)
//        → capture-region (依赖 utils + scroll-strategies + canvas-stitch + 入口壳 debugger 辅助)
importScripts(
  'src/browser-polyfill.js',
  'src/utils.js',
  'src/idb.js',
  'src/tile-output.js',
  'src/scroll-strategies.js',
  'src/canvas-stitch.js',
  'src/content-align.js',
  'src/capture-full.js',
  'src/capture-region.js',
  'src/manual-capture.js'
);

// 手动会话期间标签页导航或关闭时，统一失效异步任务并释放资源。
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    handleManualTabUnavailable(tabId, '标签页开始导航，手动拼接会话已清理');
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  handleManualTabUnavailable(tabId, '标签页已关闭，手动拼接会话已清理');
});

// ── 键盘快捷键：触发整页截图 ──
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'capture-full-page') return;
  if (isCapturing) return; // 已有截图进行中，忽略
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) return;
    const url = tab.url || '';
    if (url.startsWith('chrome://') || url.startsWith('chrome-extension://') || url.startsWith('edge://')) return;

    // 开始：显示 badge
    chrome.action.setBadgeText({ text: '\u{1F4F8}' });
    chrome.action.setBadgeBackgroundColor({ color: '#4A90D9' });

    await captureFullPageScreenshot(tab.id, 0).then(async ({ dataUrl }) => {
      await storeDataUrl(dataUrl);
      // 通过 storage 通知 popup 恢复结果页（如果 popup 已打开）
      await chrome.storage.session.set({ ss_shortcut_done: true });

      // 成功：显示 ✓
      chrome.action.setBadgeText({ text: '\u2713' });
      chrome.action.setBadgeBackgroundColor({ color: '#34C759' });
      setTimeout(() => chrome.action.setBadgeText({ text: '' }), 3000);
    });
  } catch (e) {
    console.error('[Shortcut] 截图失败:', e.message);
    // 失败：显示 ✗
    chrome.action.setBadgeText({ text: '\u2717' });
    chrome.action.setBadgeBackgroundColor({ color: '#FF3B30' });
    setTimeout(() => chrome.action.setBadgeText({ text: '' }), 3000);
  }
});

// 监听截图和下载请求
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {

  // ── 安全：校验消息来源 ──
  const isOwnPage = sender.url && sender.url.startsWith(chrome.runtime.getURL(''));
  // popupClosed / cancelScreenshot 只接受来自扩展自身页面的消息
  if ((request.action === 'popupClosed' || request.action === 'cancelScreenshot') && !isOwnPage) {
    sendResponse({ success: false, error: 'Unauthorized' });
    return false;
  }

  const manualPopupActions = ['startManualRegionCapture', 'getManualCaptureState', 'cancelManualRegionCapture'];
  if (manualPopupActions.includes(request.action) && !isOwnPage) {
    sendResponse({ success: false, error: 'Unauthorized' });
    return false;
  }

  // ── 用户结束区域自动采集（popup 主控制页）──
  if (request.action === 'finishControlledCapture') {
    if (!isOwnPage) {
      sendResponse({ success: false, error: 'Unauthorized' });
      return false;
    }
    controlledFinishRequested = true;
    sendResponse({ success: true });
    return false;
  }

  const manualPageActions = ['manualCaptureHeartbeat', 'manualCaptureFinish', 'manualCaptureCancel'];
  if (manualPageActions.includes(request.action)) {
    const valid = sender.id === chrome.runtime.id && sender.tab && manualCaptureSession &&
      sender.tab.id === manualCaptureSession.tabId &&
      request.sessionId === manualCaptureSession.sessionId;
    if (!valid) {
      sendResponse({ success: false, sessionLost: true, error: '手动拼接会话已结束' });
      return false;
    }
  }

  // ── 启动并查询手动滚动拼接（popup）──
  if (request.action === 'startManualRegionCapture') {
    const { tabId, selector, format, quality } = request;
    if (!tabId || !selector) { sendResponse({ success: false, error: '缺少参数' }); return false; }
    startManualRegionCapture(tabId, selector, format || 'png', quality || 92)
      .then(result => {
        // P1：原生滚动列表不创建录屏会话，直接让 popup 走区域可控步进。
        if (result && result.__autoControlled) {
          sendResponse({ success: true, mode: 'auto', selector: result.selector });
        } else {
          sendResponse({ success: true, state: result });
        }
      })
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'getManualCaptureState') {
    sendResponse({ success: true, state: getManualCapturePublicState(manualCaptureSession) });
    return false;
  }

  if (request.action === 'cancelManualRegionCapture') {
    cancelManualRegionCapture(request.sessionId)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // ── 页面心跳与工具条操作 ──
  if (request.action === 'manualCaptureHeartbeat') {
    sendResponse({ success: true, state: getManualCapturePublicState(manualCaptureSession) });
    return false;
  }

  if (request.action === 'manualCaptureFinish') {
    finishManualRegionCapture(request.sessionId)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'manualCaptureCancel') {
    cancelManualRegionCapture(request.sessionId)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // ── 在被截图的标签页注入全屏预览弹窗 ──
  if (request.action === 'openPreview') {
    const { tabId, dataUrl, tiles, meta } = request;
    const hasTiles = Array.isArray(tiles) && tiles.length > 0;
    if (!tabId || (!dataUrl && !hasTiles)) {
      sendResponse({ success: false, error: '缺少参数' });
      return false;
    }

    // 保存到 IndexedDB（无配额限制，恢复时优先读取）+ session storage tabId
    const image = hasTiles ? {
      __ssTiled: true,
      tiles,
      width: (meta && meta.width) || 0,
      height: (meta && meta.height) || 0,
      tileHeights: (meta && meta.tileHeights) || [],
      format: (meta && meta.format) || 'png'
    } : dataUrl;
    storeDataUrl(image).catch(() => {});
    try {
      chrome.storage.session.set({ ss_preview_tab_id: tabId });
    } catch (_) {}

    chrome.scripting.executeScript({
      target: { tabId },
      func: injectPreviewOverlay,
      args: [dataUrl || null, hasTiles ? tiles : null, meta || null]
    }).then(() => sendResponse({ success: true }))
      .catch(err => {
        console.error('[Background] 预览脚本注入失败:', err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  // ── 预览关闭后恢复 popup ──
  if (request.action === 'restorePopup') {
    // 设置恢复标记，popup 打开后会检测并自动显示结果页
    // 同时将截图数据写入 IndexedDB（比 chrome.storage.session 无配额限制）
    chrome.storage.session.set({ ss_restore_preview: true }, () => {
      // 重新打开 popup（仅在用户当前窗口有效）
      chrome.action.openPopup().catch(() => {
        // openPopup 在某些情况下可能失败（如没有活跃窗口），静默忽略
      });
    });
    sendResponse({ success: true });
    return false;
  }

  // ── 检测页面是否为无限滚动 ──
  if (request.action === 'detectInfiniteScroll') {
    const tabId = request.tabId;
    if (!tabId) { sendResponse({ success: false, error: '未提供标签页 ID' }); return false; }
    detectInfiniteScroll(tabId)
      .then(result => sendResponse({ success: true, ...result }))
      .catch(err   => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ── 截取完整页面 ──
  if (request.action === 'captureFullPage') {
    const tabId = request.tabId;
    if (!tabId) { sendResponse({ success: false, error: '未提供标签页 ID' }); return false; }
    const scrollRounds = typeof request.scrollRounds === 'number' ? request.scrollRounds : 0;
    const format  = request.format  || 'png';
    const quality = request.quality || 92;

    captureFullPageScreenshot(tabId, scrollRounds, format, quality)
      .then(async ({ dataUrl, cssWidth, cssHeight, dpr }) => {
        // 把 dataUrl 切块存入 storage，消息只返回元信息
        await storeDataUrl(dataUrl);
        sendResponse({ success: true, cssWidth, cssHeight, dpr });
      })
      .catch(error => {
        console.error('截图失败:', error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  // ── 下载图片（dataUrl 由 popup 从 storage 读取后直接传入） ──
  if (request.action === 'downloadImage') {
    downloadImage(request.dataUrl, request.filename)
      .then(downloadId => sendResponse({ success: true, downloadId }))
      .catch(error     => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // ── 下载 blob URL（分块长图用；popup 内创建，避免多次 data: 锚点下载被浏览器拦截） ──
  if (request.action === 'downloadBlob') {
    const { url, filename } = request;
    if (!url) { sendResponse({ success: false, error: '缺少下载地址' }); return false; }
    chrome.downloads.download({
      url, filename, saveAs: false, conflictAction: 'uniquify'
    }).then(downloadId => sendResponse({ success: true, downloadId }))
      .catch(error    => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // ── 检测页面可滚动区域列表 ──
  if (request.action === 'detectScrollableRegions') {
    const tabId = request.tabId;
    if (!tabId) { sendResponse({ success: false, error: '未提供 tabId' }); return false; }
    chrome.scripting.executeScript({
      target: { tabId },
      func: detectScrollableRegionsInPage
    }).then(results => {
      const regions = (results && results[0] && results[0].result) || [];
      sendResponse({ success: true, regions });
    }).catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ── 高亮页面中的某个可滚动区域 ──
  if (request.action === 'highlightElement') {
    const { tabId, selector } = request;
    if (!tabId || !selector) { sendResponse({ success: false, error: '缺少参数' }); return false; }
    chrome.scripting.executeScript({
      target: { tabId },
      func: highlightElementInPage,
      args: [selector]
    }).then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ── 清除高亮 ──
  if (request.action === 'clearHighlight') {
    const tabId = request.tabId;
    if (!tabId) { sendResponse({ success: false }); return false; }
    chrome.scripting.executeScript({
      target: { tabId },
      func: clearHighlightInPage
    }).then(() => sendResponse({ success: true }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  // ── 检测指定区域是否有无限滚动 ──
  if (request.action === 'detectRegionInfiniteScroll') {
    const { tabId, selector } = request;
    if (!tabId || !selector) { sendResponse({ success: false, isInfinite: false }); return false; }
    detectRegionInfiniteScroll(tabId, selector)
      .then(result => sendResponse({ success: true, ...result }))
      .catch(err   => sendResponse({ success: false, isInfinite: false, error: err.message }));
    return true;
  }

  // ── 截取页面指定可滚动区域 ──
  if (request.action === 'captureRegionScreenshot') {
    const { tabId, selector, scrollRounds, format, quality } = request;
    if (!tabId || !selector) { sendResponse({ success: false, error: '缺少参数' }); return false; }
    captureRegionScreenshot(tabId, selector, scrollRounds || 0, format || 'png', quality || 92)
      .then(async ({ dataUrl }) => {
        await storeDataUrl(dataUrl);
        // popup 若在采集/拼接期间被关闭，重新打开时也能恢复结果页。
        try {
          await chrome.storage.session.set({
            ss_preview_tab_id: tabId,
            ss_restore_preview: true
          });
        } catch (_) {}
        sendResponse({ success: true });
      })
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ── 取消截图 ──
  if (request.action === 'cancelScreenshot') {
    if (isCapturing && captureSessionId > 0) {
      cancelledSessionId = captureSessionId;
    }
    sendResponse({ success: true });
    return false;
  }

  // ── Popup 关闭清理 ──
  if (request.action === 'popupClosed') {
    const tabId = request.tabId;
    if (tabId) {
      const hasManualSession = manualCaptureSession && manualCaptureSession.tabId === tabId;
      if (!hasManualSession) safeDetachDebugger(tabId);
    } else {
      // fallback：没有 tabId 时尝试查询
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0] && tabs[0].id) {
          const hasManualSession = manualCaptureSession && manualCaptureSession.tabId === tabs[0].id;
          if (!hasManualSession) safeDetachDebugger(tabs[0].id);
        }
      });
    }
    sendResponse({ success: true });
    return false;
  }

  return false;
});
