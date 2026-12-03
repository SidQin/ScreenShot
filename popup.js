document.addEventListener('DOMContentLoaded', function () {

  function showCancelBtn() {
    cancelBtn.style.display = 'block';
  }

  function hideCancelBtn() {
    cancelBtn.style.display = 'none';
  }

  function showFinishBtn() {
    if (!finishCaptureBtn) return;
    finishCaptureBtn.style.display = 'block';
    finishCaptureBtn.disabled = false;
    finishCaptureBtn.textContent = '✅ 完成并拼接';
  }

  function hideFinishBtn() {
    if (!finishCaptureBtn) return;
    finishCaptureBtn.style.display = 'none';
    finishCaptureBtn.disabled = false;
    finishCaptureBtn.textContent = '✅ 完成并拼接';
  }

  /* ══════════════════════════════════════════
   * 主题管理
   * ══════════════════════════════════════════ */
  const THEME_KEY = 'ss_theme';

  function isMacOS() {
    return /mac/i.test(navigator.platform) || /Mac OS X/i.test(navigator.userAgent);
  }

  function resolveTheme(pref) {
    if (pref === 'glass')   return 'glass';
    if (pref === 'default') return 'default';
    return isMacOS() ? 'glass' : 'default';
  }

  function applyTheme(theme) {
    document.body.classList.toggle('theme-glass', theme === 'glass');
  }

  function syncThemeOptions(pref) {
    document.querySelectorAll('.theme-option').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.theme === pref);
    });
  }

  const savedPref = localStorage.getItem(THEME_KEY) || 'auto';
  applyTheme(resolveTheme(savedPref));
  syncThemeOptions(savedPref);

  /* ── 提前检测当前 tab 是否受限 ── */
  (async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) return;
      const url = tab.url || '';
      const isRestricted =
        url.startsWith('chrome://') ||
        url.startsWith('chrome-extension://') ||
        url.startsWith('edge://') ||
        url === '' ||
        url === 'about:blank' ||
        url === 'about:newtab';
      if (isRestricted) {
        captureBtn.disabled = true;
        captureBtn.textContent = '🚫 无法在此页面使用';
        showStatus('此页面为浏览器内置页面，无法截图\n请切换到普通网页后使用', 'error');
      }
    } catch (_) {}
  })();

  const settingsBtn      = document.getElementById('settings-btn');
  const settingsPanel    = document.getElementById('settings-panel');
  const settingsCloseBtn = document.getElementById('settings-close-btn');

  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    settingsPanel.classList.toggle('show');
  });
  settingsCloseBtn.addEventListener('click', () => settingsPanel.classList.remove('show'));
  document.addEventListener('click', (e) => {
    if (!settingsPanel.contains(e.target) && e.target !== settingsBtn) {
      settingsPanel.classList.remove('show');
    }
  });
  document.querySelectorAll('.theme-option').forEach(btn => {
    btn.addEventListener('click', () => {
      const pref = btn.dataset.theme;
      localStorage.setItem(THEME_KEY, pref);
      applyTheme(resolveTheme(pref));
      syncThemeOptions(pref);
      settingsPanel.classList.remove('show');
    });
  });

  /* ── 监听截图进度消息 ── */
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'screenshotProgress' && request.message) {
      showStatus(request.message, 'info');
    }
  });

  /* ══════════════════════════════════════════
   * 文件名
   * ══════════════════════════════════════════ */
  function getScreenshotFilename(suffix = '') {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}`;
    const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const ext = imageFormat === 'jpeg' ? 'jpg' : 'png';
    return `ScreenShot_${date}_${time}${suffix}.${ext}`;
  }

  /* ── DOM ── */
  const viewCapture  = document.getElementById('view-capture');
  const viewResult   = document.getElementById('view-result');
  const viewInfinite = document.getElementById('view-infinite');
  const viewSelect   = document.getElementById('view-select');
  const captureBtn   = document.getElementById('capture-btn');
  const statusDiv    = document.getElementById('status');
  const previewImg   = document.getElementById('preview-img');
  const downloadBtn  = document.getElementById('download-btn');
  const copyBtn      = document.getElementById('copy-btn');
  const retakeBtn    = document.getElementById('retake-btn');
  const resultStatus = document.getElementById('result-status');
  const previewWrap  = document.getElementById('preview-wrap');
  const cancelBtn    = document.getElementById('cancel-btn');
  const finishCaptureBtn = document.getElementById('finish-capture-btn');
  /* 分辨率选择（下载/复制共用） */
  const scaleRow     = document.getElementById('scale-row');
  const scaleDimsEl  = document.getElementById('scale-dims');

  /* ── 取消截图按钮事件 ── */
  cancelBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'cancelScreenshot' });
    cancelBtn.style.display = 'none';
    hideFinishBtn();
    showStatus('正在取消截图...', 'info');
  });

  finishCaptureBtn.addEventListener('click', async () => {
    if (finishCaptureBtn.disabled) return;
    finishCaptureBtn.disabled = true;
    finishCaptureBtn.textContent = '⏳ 正在收尾...';
    showStatus('已请求结束采集，正在拼接长图，请稍候…', 'info');
    try {
      await sendMsg({ action: 'finishControlledCapture' });
    } catch (_) {}
  });

  /* ── 图片格式选择 ── */
  const fmtPng   = document.getElementById('fmt-png');
  const fmtJpeg  = document.getElementById('fmt-jpeg');
  const qualityWrap  = document.getElementById('quality-wrap');
  const qualityRange = document.getElementById('quality-range');
  const qualityVal   = document.getElementById('quality-val');

  if (fmtPng && fmtJpeg) {
    fmtPng.addEventListener('click', () => {
      imageFormat = 'png';
      fmtPng.classList.add('selected');
      fmtJpeg.classList.remove('selected');
      if (qualityWrap) qualityWrap.style.display = 'none';
    });
    fmtJpeg.addEventListener('click', () => {
      imageFormat = 'jpeg';
      fmtJpeg.classList.add('selected');
      fmtPng.classList.remove('selected');
      if (qualityWrap) qualityWrap.style.display = 'flex';
    });
  }
  if (qualityRange) {
    qualityRange.addEventListener('input', () => {
      jpegQuality = parseInt(qualityRange.value, 10);
      if (qualityVal) qualityVal.textContent = jpegQuality + '%';
    });
  }

  /* ── 分辨率选择（结果页，下载/复制共用） ── */
  const CANVAS_MAX_SIDE = 16384;   // 剪贴板合成：保守上限（防大图编码爆内存）
  const CANVAS_MAX_AREA = 120e6;   // 剪贴板合成：画布总像素安全上限
  const DOWNLOAD_CANVAS_MAX_SIDE = 32767; // 下载单张合成：Chrome 画布单边硬上限
  const DOWNLOAD_CANVAS_MAX_AREA = 268e6; // 下载单张合成：画布总面积上限（约 16384²）

  function updateScaleDims() {
    if (!scaleDimsEl) return;
    if (!originalDims.w || !originalDims.h) { scaleDimsEl.textContent = ''; return; }
    if (outputScale === 1) {
      scaleDimsEl.textContent = `原始 ${originalDims.w}\u00d7${originalDims.h}`;
    } else {
      const w = Math.max(1, Math.round(originalDims.w * outputScale));
      const h = Math.max(1, Math.round(originalDims.h * outputScale));
      scaleDimsEl.textContent = `${originalDims.w}\u00d7${originalDims.h} \u2192 ${w}\u00d7${h}`;
    }
  }

  function selectScale(scale, btn) {
    outputScale = scale;
    document.querySelectorAll('.scale-btn').forEach(b => b.classList.remove('selected'));
    if (btn) btn.classList.add('selected');
    updateScaleDims();
  }

  document.querySelectorAll('.scale-btn').forEach(btn => {
    btn.addEventListener('click', () => selectScale(parseFloat(btn.dataset.scale) || 1, btn));
  });

  /* view-select DOM */
  const regionsList       = document.getElementById('regions-list');
  const modeBtnFull       = document.getElementById('mode-btn-full');
  const modeBtnRegion     = document.getElementById('mode-btn-region');
  const selectCancelBtn   = document.getElementById('select-cancel-btn');
  const selectConfirmBtn  = document.getElementById('select-confirm-btn');

  /* ── 状态 ── */
  let currentImageData = null;
  let currentTab       = null;

  /* ── 截图结果归一化：单张 dataUrl 或 P0 分块对象 ── */
  function isTiledImage(value) {
    return !!(value && typeof value === 'object' &&
      value.__ssTiled === true && Array.isArray(value.tiles) &&
      value.tiles.length > 0);
  }

  function imageThumb(value) {
    return isTiledImage(value) ? value.tiles[0] : value;
  }

  function imageMeta(value) {
    if (!isTiledImage(value)) return null;
    return {
      width: Number(value.width) || 0,
      height: Number(value.height) || 0,
      tileHeights: Array.isArray(value.tileHeights) ? value.tileHeights : [],
      format: value.format || imageFormat
    };
  }
  let selectedRounds   = 0;
  let detectedRegions  = [];   // background 返回的区域列表
  let selectedRegion   = null; // 当前选中的区域对象 { selector, label, ... }
  let currentMode      = 'full'; // 'full' | 'region'
  /* 图片格式与质量 */
  let imageFormat  = 'png';   // 'png' | 'jpeg'
  let jpegQuality  = 92;      // 50–100，仅 jpeg 时有效
  /* 分辨率输出缩放：下载/复制时应用到最终图片，1 = 原始像素不重编码 */
  let outputScale  = 1;
  /* 原始捕获图尺寸（像素），由 showResultView 异步测量 */
  let originalDims = { w: 0, h: 0 };
  /* 记录进入截图前的视图，用于重新截图返回 */
  let previousViewBeforeCapture = 'capture'; // 'capture' | 'select'

  /* ──────────────────────────────────────────
   * 从预览返回时恢复结果页
   * 数据源：优先 IndexedDB（无配额限制），回退 chrome.storage.session
   * ────────────────────────────────────────── */
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const activeTab = tabs && tabs[0];
    chrome.storage.session.get(['ss_restore_preview', 'ss_preview_tab_id'], (result) => {
      const shouldRestore = !!result.ss_restore_preview;
      if (!shouldRestore) {
        // 非恢复模式，清除残留数据
        const sameTab = activeTab && result.ss_preview_tab_id === activeTab.id;
        if (!sameTab) {
          chrome.storage.session.remove(['ss_preview_tab_id', 'ss_restore_preview']);
        }
        return;
      }

      // 恢复模式：从 IndexedDB 读取截图数据（比 session storage 更可靠，无配额限制）
      (async () => {
        try {
          const imageData = await readDataUrlFromStorageKeep(); // 读取但不清除
          if (imageData) {
            currentImageData = imageData;
            currentTab = activeTab || { id: result.ss_preview_tab_id };
            showResultView(imageData);
          } else {
            // IndexedDB 无数据，尝试 chrome.storage.session 兜底
            const sessionData = await new Promise(resolve => {
              chrome.storage.session.get(['ss_preview_data'], r => resolve(r.ss_preview_data));
            });
            if (sessionData) {
              currentImageData = sessionData;
              currentTab = activeTab || { id: result.ss_preview_tab_id };
              showResultView(sessionData);
            }
          }
        } catch (e) {
          console.error('恢复预览数据失败:', e);
        }
        // 清除恢复标记
        chrome.storage.session.remove('ss_restore_preview');
      })();
    });
  });

  async function openFullPreview() {
    if (!currentImageData || !currentTab) return;
    const payload = { action: 'openPreview', tabId: currentTab.id };
    if (isTiledImage(currentImageData)) {
      payload.tiles = currentImageData.tiles;
      payload.meta = imageMeta(currentImageData);
    } else {
      payload.dataUrl = currentImageData;
    }
    chrome.runtime.sendMessage(payload);
    setTimeout(() => window.close(), 80);
  }
  previewWrap.addEventListener('click', openFullPreview);

  /* ── 无限滚动弹层（整页用）── */
  const infiniteCancelBtn  = document.getElementById('infinite-cancel-btn');
  const infiniteConfirmBtn = document.getElementById('infinite-confirm-btn');
  const roundCards         = document.querySelectorAll('.round-card');

  roundCards.forEach(card => {
    card.addEventListener('click', () => {
      roundCards.forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
      selectedRounds = parseInt(card.dataset.rounds, 10);
    });
  });

  /* ──────────────────────────────────────────
   * 开始截图主入口：检测可滚动区域
   * ────────────────────────────────────────── */
  captureBtn.addEventListener('click', async function () {
    try {
      captureBtn.disabled = true;
      captureBtn.textContent = '⏳ 检测中...';
      showStatus('正在分析页面...', 'info');

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) { showStatus('无法获取当前标签页', 'error'); resetCaptureBtn(); return; }
      if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://')) {
        showStatus('无法在此页面使用截图功能', 'error'); resetCaptureBtn(); return;
      }
      currentTab = tab;

      /* 检测可滚动区域 */
      let regions = [];
      try {
        const resp = await sendMsg({ action: 'detectScrollableRegions', tabId: tab.id });
        if (resp && resp.success) regions = resp.regions || [];
      } catch (_) {}

      resetCaptureBtn();
      hideStatus();

      if (regions.length === 0) {
        /* 无可滚动区域：走原来的整页截图（含整页无限滚动检测） */
        previousViewBeforeCapture = 'capture';
        await doFullPageFlow(tab);
      } else {
        /* 有可滚动区域：展示选择弹窗 */
        detectedRegions = regions;
        selectedRegion  = null;
        currentMode     = 'full';
        showSelectView(regions);
      }

    } catch (error) {
      console.error('截图入口错误:', error);
      showStatus('操作失败：' + error.message, 'error');
      resetCaptureBtn();
    }
  });

  /* ──────────────────────────────────────────
   * 渲染区域列表
   * ────────────────────────────────────────── */
  function showSelectView(regions) {
    regionsList.innerHTML = '';

    regions.forEach((r, i) => {
      const item = document.createElement('div');
      item.className = 'region-item';
      item.dataset.idx = i;

      // 图标：按标签类型选
      const iconMap = { ul:'📄', ol:'📄', table:'📊', div:'📦', section:'📦', main:'📦', aside:'📦', nav:'🗂️', article:'📄', canvas:'🖼️' };
      const icon = iconMap[r.tag] || '📋';
      // 滚动方向标签
      const dirMap = { vertical: '↕️ 纵向', horizontal: '↔️ 横向', both: '⬜ 双向', none: '—' };
      const dirLabel = dirMap[r.scrollDirection] || '';
      const meta = `${r.tag}  ${r.width}×${r.clientHeight}px  可滚 ${r.scrollHeight}px  ${dirLabel}`;

      // 构建 DOM（避免 innerHTML 注入风险）
      const iconSpan  = document.createElement('span');
      iconSpan.className = 'region-item-icon';
      iconSpan.textContent = icon;

      const infoSpan  = document.createElement('span');
      infoSpan.className = 'region-item-info';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'region-item-title';
      titleSpan.textContent = r.label || r.tag;

      const metaSpan  = document.createElement('span');
      metaSpan.className = 'region-item-meta';
      metaSpan.textContent = meta;

      infoSpan.appendChild(titleSpan);
      infoSpan.appendChild(metaSpan);

      const checkSpan = document.createElement('span');
      checkSpan.className = 'region-item-check';
      checkSpan.textContent = '✓';

      item.appendChild(iconSpan);
      item.appendChild(infoSpan);
      item.appendChild(checkSpan);

      item.addEventListener('click', () => selectRegionItem(item, r));
      regionsList.appendChild(item);
    });

    /* 更新模式按钮状态 */
    setMode('full');
    showView('select');
  }

  function selectRegionItem(item, region) {
    /* 视觉选中 */
    document.querySelectorAll('.region-item').forEach(el => el.classList.remove('selected'));
    item.classList.add('selected');
    selectedRegion = region;

    /* 自动切换模式为区域截图 */
    setMode('region');

    /* 高亮网页区域 */
    if (currentTab) {
      chrome.runtime.sendMessage({ action: 'highlightElement', tabId: currentTab.id, selector: region.selector });
    }
  }

  /* ── 模式按钮切换 ── */
  modeBtnFull.addEventListener('click', () => {
    setMode('full');
    /* 清除区域选中 */
    document.querySelectorAll('.region-item').forEach(el => el.classList.remove('selected'));
    selectedRegion = null;
    /* 取消高亮 */
    if (currentTab) chrome.runtime.sendMessage({ action: 'clearHighlight', tabId: currentTab.id });
  });

  modeBtnRegion.addEventListener('click', () => {
    if (!selectedRegion) {
      /* 没有选中区域时提示 */
      modeBtnRegion.style.animation = 'none';
      modeBtnRegion.style.borderColor = 'rgba(255,59,48,0.7)';
      setTimeout(() => { modeBtnRegion.style.borderColor = ''; }, 800);
      return;
    }
    setMode('region');
  });

  function setMode(mode) {
    currentMode = mode;
    modeBtnFull.classList.toggle('selected',    mode === 'full');
    modeBtnRegion.classList.toggle('selected',  mode === 'region');
    /* 确认按钮：区域截图时需已选中区域 */
    updateConfirmBtn();
  }

  function updateConfirmBtn() {
    if (currentMode === 'full') {
      selectConfirmBtn.disabled = false;
      selectConfirmBtn.textContent = '🖥️ 整页截图';
    } else {
      selectConfirmBtn.disabled = !selectedRegion;
      selectConfirmBtn.textContent = '🎯 区域截图';
    }
  }

  /* ── 取消 ── */
  selectCancelBtn.addEventListener('click', () => {
    if (currentTab) chrome.runtime.sendMessage({ action: 'clearHighlight', tabId: currentTab.id });
    showView('capture');
  });

  /* ── 确认截图 ── */
  selectConfirmBtn.addEventListener('click', async () => {
    if (currentTab) chrome.runtime.sendMessage({ action: 'clearHighlight', tabId: currentTab.id });

    // 记录是从选择视图进入截图的
    previousViewBeforeCapture = 'select';
    // 标记当前是从 select 视图发起的，用于无限滚动确认时判断
    window.__ss_fromSelectView = true;

    if (currentMode === 'full') {
      showView('capture');
      await doFullPageFlow(currentTab);
    } else {
      if (!selectedRegion) return;
      showView('capture');
      await doRegionFlow(selectedRegion.selector);
    }
  });

  /* ──────────────────────────────────────────
   * 整页截图流程（含无限滚动检测）
   * ────────────────────────────────────────── */
  async function doFullPageFlow(tab) {
    captureBtn.disabled = true;
    captureBtn.textContent = '⏳ 检测中...';
    showStatus('正在检测页面类型...', 'info');

    let isInfinite = false;
    try {
      const detectResp = await sendMsg({ action: 'detectInfiniteScroll', tabId: tab.id });
      isInfinite = detectResp && detectResp.success && detectResp.isInfinite;
    } catch (_) {}

    if (isInfinite) {
      showInfiniteView();
      resetCaptureBtn();
    } else {
      await doCapture(tab.id, 0);
    }
  }

  /* ──────────────────────────────────────────
   * 区域截图流程：直接开始采集
   * 无限滚动区域由自动步进边滚动边跟随内容增长，需要收尾时在主控制页
   * 点「完成并拼接」；不再先插入「检测是否无限滚动」的确认页。
   * ────────────────────────────────────────── */
  async function doRegionFlow(selector) {
    await doCaptureRegion(selector, 0);
  }

  /* ── 无限滚动弹层：取消 ── */
  infiniteCancelBtn.addEventListener('click', () => {
    viewInfinite.style.display = 'none';

    // 检查是否从 select 视图进入
    const fromSelect = window.__ss_fromSelectView;
    window.__ss_fromSelectView = false;

    if (fromSelect && detectedRegions.length > 0) {
      // 返回选择视图
      showSelectView(detectedRegions);
      // 恢复之前的选中状态
      if (selectedRegion) {
        const items = document.querySelectorAll('.region-item');
        items.forEach((item, idx) => {
          if (detectedRegions[idx] && detectedRegions[idx].selector === selectedRegion.selector) {
            item.classList.add('selected');
          }
        });
        // 恢复高亮
        if (currentTab) {
          chrome.runtime.sendMessage({ action: 'highlightElement', tabId: currentTab.id, selector: selectedRegion.selector });
        }
      }
    } else {
      viewCapture.style.display = 'block';
      resetCaptureBtn();
      hideStatus();
    }
  });

  /* ── 无限滚动弹层：确认 ── */
  infiniteConfirmBtn.addEventListener('click', async () => {
    viewInfinite.style.display = 'none';
    viewCapture.style.display  = 'block';

    // 检查是否从 select 视图进入无限滚动弹层
    const fromSelect = window.__ss_fromSelectView;
    window.__ss_fromSelectView = false; // 清除标记

    // 如果从 select 视图进入，保持 previousViewBeforeCapture = 'select'
    // 如果直接从首页进入（无可滚动区域但页面是无限滚动），保持为 'capture'

    if (!currentTab) return;
    await doCapture(currentTab.id, selectedRounds);
  });

  /* ──────────────────────────────────────────
   * 实际整页截图
   * ────────────────────────────────────────── */
  async function doCapture(tabId, scrollRounds) {
    try {
      document.body.classList.add('capturing');
      captureBtn.disabled = true;
      captureBtn.textContent = '⏳ 正在截图...';
      showCancelBtn();
      const hint = scrollRounds > 0 ? `（含 ${scrollRounds} 轮无限加载）` : '';
      showStatus(`正在截取完整页面...${hint}`, 'info');

      const response = await sendMsg({ action: 'captureFullPage', tabId, scrollRounds, format: imageFormat, quality: jpegQuality });
      if (!response) throw new Error('未收到响应，请检查扩展是否正确加载');
      if (!response.success) throw new Error(response.error || '截图失败');

      showStatus('正在读取截图数据...', 'info');
      const imageData = await readDataUrlFromStorage();

      currentImageData = imageData;
      try { chrome.storage.session.set({ ss_preview_data: imageData, ss_preview_tab_id: currentTab ? currentTab.id : null }); } catch (_) {}
      hideCancelBtn();
      showResultView(imageData);

    } catch (error) {
      console.error('整页截图错误:', error);
      document.body.classList.remove('capturing');
      hideCancelBtn();
      showStatus('截图失败：' + error.message, 'error');
      resetCaptureBtn();
    }
  }

  /* ──────────────────────────────────────────
   * 实际区域截图
   * ────────────────────────────────────────── */
  async function doCaptureRegion(selector, scrollRounds) {
    try {
      document.body.classList.add('capturing');
      captureBtn.disabled = true;
      captureBtn.textContent = '⏳ 正在截图...';
      showCancelBtn();
      showFinishBtn();
      const hint = scrollRounds > 0 ? `（含 ${scrollRounds} 轮加载）` : '';
      showStatus(`正在截取区域...${hint}`, 'info');

      const response = await sendMsg({ action: 'captureRegionScreenshot', tabId: currentTab.id, selector, scrollRounds, format: imageFormat, quality: jpegQuality });
      if (!response) throw new Error('未收到响应');
      if (!response.success) throw new Error(response.error || '区域截图失败');

      showStatus('正在读取截图数据...', 'info');
      const imageData = await readDataUrlFromStorage();

      currentImageData = imageData;
      try { chrome.storage.session.set({ ss_preview_data: imageData, ss_preview_tab_id: currentTab ? currentTab.id : null }); } catch (_) {}
      hideCancelBtn();
      hideFinishBtn();
      showResultView(imageData);

    } catch (error) {
      console.error('区域截图错误:', error);
      document.body.classList.remove('capturing');
      hideCancelBtn();
      hideFinishBtn();
      showStatus('截图失败：' + error.message, 'error');
      resetCaptureBtn();
    }
  }

  /* ──────────────────────────────────────────
   * 下载
   * ────────────────────────────────────────── */
  /* 下载：优先走 chrome.downloads（扩展权限，不受浏览器「多个自动下载」拦截）；
     blob URL 避免超长 data: URL。失败时退回锚点下载同一份 blob。 */
  async function downloadBlobObject(blob, filename) {
    const url = URL.createObjectURL(blob);
    try {
      const res = await sendMsg({ action: 'downloadBlob', url, filename });
      if (!res || !res.success) throw new Error((res && res.error) || '下载失败');
    } catch (err) {
      console.warn('downloads API 下载失败，退回锚点下载:', err);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  async function downloadByUrl(dataUrl, filename) {
    const blob = await (await fetch(dataUrl)).blob();
    await downloadBlobObject(blob, filename);
  }

  downloadBtn.addEventListener('click', async function () {
    if (!currentImageData) return;
    downloadBtn.disabled = true;
    downloadBtn.textContent = '⏳ 下载中...';
    try {
      if (isTiledImage(currentImageData)) {
        // 目标：保存「合成后的一张图」。在 Chrome 单画布硬上限内按所选比例合成；
        // 超出才按比例缩小（明确提示）；合成失败才回退分段下载。
        let composed = null;
        try {
          composed = await composeTiledImage(outputScale, {
            maxSide: DOWNLOAD_CANVAS_MAX_SIDE, maxArea: DOWNLOAD_CANVAS_MAX_AREA
          });
        } catch (composeErr) {
          console.warn('单张合成为失败，回退分段下载:', composeErr);
        }
        if (composed) {
          await downloadBlobObject(composed.blob, getScreenshotFilename(scaleFileSuffix()));
          if (composed.scale < outputScale) {
            showResultStatus(
              `⚠️ 长图 ${composed.fullWidth}×${composed.fullHeight} 超过单张画布上限，已按原图 ${Math.round(composed.scale * 100)}% 合成下载（${composed.width}×${composed.height}）`,
              'ok'
            );
          } else {
            showResultStatus(
              `✅ 图片已保存（${composed.width}×${composed.height}${outputScale !== 1 ? `，${outputScale}×` : ''}）`,
              'ok'
            );
          }
          return;
        }
        // 兜底：分段下载（每段独立文件）
        const { dataUrls, scaled } = await buildScaledImages();
        const base = getScreenshotFilename(scaleFileSuffix()).replace(/\.[^.]+$/, '');
        const ext = imageFormat === 'jpeg' ? 'jpg' : 'png';
        for (let i = 0; i < dataUrls.length; i++) {
          await downloadByUrl(dataUrls[i], `${base}_part${i + 1}of${dataUrls.length}.${ext}`);
        }
        showResultStatus(`✅ 已保存 ${dataUrls.length} 段长图` + (scaled ? `（${outputScale}×）` : ''), 'ok');
      } else {
        const one = await buildScaledDataUrl();
        await downloadByUrl(one.dataUrl, getScreenshotFilename(scaleFileSuffix()));
        showResultStatus(
          `✅ 图片已保存（${Math.round(originalDims.w * outputScale)}×${Math.round(originalDims.h * outputScale)}` +
          `${outputScale !== 1 ? `，${outputScale}×` : ''}）`,
          'ok'
        );
      }
    } catch (err) {
      showResultStatus('❌ 下载失败：' + err.message, 'err');
    } finally {
      downloadBtn.disabled = false;
      downloadBtn.textContent = '📥 下载图片';
    }
  });

  /* ──────────────────────────────────────────
   * 复制
   * ────────────────────────────────────────── */
  copyBtn.addEventListener('click', async function () {
    if (!currentImageData) return;
    copyBtn.disabled = true;
    copyBtn.textContent = '⏳ 复制中...';
    try {
      // 分块长图先合成为一张：画布安全尺寸内保持所选比例不变，超限才按比例缩小。
      let blob;
      let copyScale = outputScale;
      let outW = Math.round(originalDims.w * outputScale);
      let outH = Math.round(originalDims.h * outputScale);
      let fullW = outW;
      let fullH = outH;
      if (isTiledImage(currentImageData)) {
        const composed = await composeTiledImage(outputScale, {
          maxSide: CANVAS_MAX_SIDE, maxArea: CANVAS_MAX_AREA
        });
        blob = composed.blob;
        copyScale = composed.scale;
        outW = composed.width;
        outH = composed.height;
        fullW = composed.fullWidth;
        fullH = composed.fullHeight;
      } else {
        const one = await buildScaledDataUrl();
        blob = await (await fetch(one.dataUrl)).blob();
      }
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      if (copyScale < outputScale) {
        showResultStatus(
          `⚠️ 长图 ${fullW}×${fullH} 超过画布上限，已按原图 ${Math.round(copyScale * 100)}% 复制（${outW}×${outH}）；完整分辨率请用「下载图片」`,
          'ok'
        );
      } else {
        showResultStatus(
          `✅ 已复制到剪切板（${outW}×${outH}${outputScale !== 1 ? `，${outputScale}×` : ''}）`,
          'ok'
        );
      }
    } catch (err) {
      console.error('复制失败:', err);
      showResultStatus('❌ 复制失败：' + err.message, 'err');
    } finally {
      copyBtn.disabled = false;
      copyBtn.textContent = '📋 复制到剪切板';
    }
  });

  /* ──────────────────────────────────────────
   * 重新截图：返回上一页（capture 或 select）
   * ────────────────────────────────────────── */
  retakeBtn.addEventListener('click', function () {
    currentImageData = null;
    previewImg.src = '';
    // 根据进入截图前的视图决定返回哪里
    if (previousViewBeforeCapture === 'select' && detectedRegions.length > 0) {
      // 重新显示区域选择视图，保持之前的选择状态
      showSelectView(detectedRegions);
      // 恢复之前的选中状态
      if (selectedRegion) {
        const items = document.querySelectorAll('.region-item');
        items.forEach((item, idx) => {
          if (detectedRegions[idx] && detectedRegions[idx].selector === selectedRegion.selector) {
            item.classList.add('selected');
          }
        });
        // 恢复高亮
        if (currentTab) {
          chrome.runtime.sendMessage({ action: 'highlightElement', tabId: currentTab.id, selector: selectedRegion.selector });
        }
      }
    } else {
      showView('capture');
      resetCaptureBtn();
      hideStatus();
    }
  });

  /* ──────────────────────────────────────────
   * IndexedDB 读取截图
   * ────────────────────────────────────────── */
  async function readDataUrlFromStorage() {
    const dataUrl = await readDataUrlFromStorageKeep();
    // 读取后删除（正常截图流程：读取一次即消费）
    const IDB_NAME = 'ss_store', IDB_STORE = 'screenshots', IDB_KEY = 'current';
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains(IDB_STORE)) d.createObjectStore(IDB_STORE);
      };
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror   = (e) => reject(e.target.error);
    });
    await new Promise(resolve => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
    return dataUrl;
  }

  /* 读取但不删除（预览恢复用，用户可能还需要下载/复制） */
  async function readDataUrlFromStorageKeep() {
    const IDB_NAME = 'ss_store', IDB_STORE = 'screenshots', IDB_KEY = 'current';
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains(IDB_STORE)) d.createObjectStore(IDB_STORE);
      };
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror   = (e) => reject(e.target.error);
    });
    const dataUrl = await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const getReq = store.get(IDB_KEY);
      getReq.onsuccess = (e) => resolve(e.target.result || null);
      getReq.onerror   = (e) => reject(e.target.error);
    });
    db.close();
    return dataUrl;
  }

  /* ──────────────────────────────────────────
   * 视图切换
   * ────────────────────────────────────────── */
  function showView(name) {
    viewCapture.style.display  = name === 'capture'  ? 'block' : 'none';
    viewResult.style.display   = name === 'result'   ? 'block' : 'none';
    viewInfinite.style.display = name === 'infinite' ? 'block' : 'none';
    viewSelect.style.display   = name === 'select'   ? 'flex'  : 'none';
  }

  function showResultView(imageData) {
    document.body.classList.remove('capturing');
    const tiled = isTiledImage(imageData);
    const meta = tiled ? imageMeta(imageData) : null;
    previewImg.src = imageThumb(imageData);
    showView('result');
    resultStatus.className = 'result-status';
    /* 测量原始尺寸并刷新分辨率提示（dataUrl 解码后才有 naturalWidth） */
    originalDims = { w: 0, h: 0 };
    updateScaleDims();
    if (tiled) {
      // 分块长图：整体尺寸来自 stitch 元信息，缩略图只展示第一段。
      previewImg.onload = null;
      originalDims = { w: meta.width || 0, h: meta.height || 0 };
      updateScaleDims();
      if (imageData.tiles.length > 1) {
        showResultStatus(
          `长图已分为 ${imageData.tiles.length} 段（预览仅显示第 1 段，下载将保存全部）`,
          'ok'
        );
      }
    } else if (previewImg.naturalWidth > 0) {
      originalDims = { w: previewImg.naturalWidth, h: previewImg.naturalHeight };
      updateScaleDims();
    } else {
      previewImg.onload = () => {
        originalDims = { w: previewImg.naturalWidth, h: previewImg.naturalHeight };
        updateScaleDims();
      };
    }
  }

  /**
   * 按当前 outputScale 重编码截图。
   * scale === 1 时直接返回原始 dataUrl（不重编码，零画质损失）；
   * 其他倍率解码后经 canvas 缩放，按 imageFormat/jpegQuality 重编码。
   * @returns {{dataUrl: string, scaled: boolean}}
   */
  async function buildScaledDataUrl() {
    if (outputScale === 1) return { dataUrl: currentImageData, scaled: false };
    const w = Math.max(1, Math.round(originalDims.w * outputScale));
    const h = Math.max(1, Math.round(originalDims.h * outputScale));
    if (w > CANVAS_MAX_SIDE || h > CANVAS_MAX_SIDE || w * h > CANVAS_MAX_AREA) {
      throw new Error(`分辨率过高（${w}\u00d7${h}），超出画布限制，请选择更小的倍率`);
    }
    const img = new Image();
    img.src = currentImageData;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    const mime = imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
    return { dataUrl: canvas.toDataURL(mime, jpegQuality / 100), scaled: true };
  }

  /** 分辨率倍率 \u2260 1 时在文件名中标注，便于区分多版本 */
  /**
   * 下载用：返回一组图片。
   * 单图 → 1 个 dataUrl；分块长图 → 逐段缩放（不把整图塞进一张画布）。
   */
  async function buildScaledImages() {
    if (!isTiledImage(currentImageData)) {
      const one = await buildScaledDataUrl();
      return { dataUrls: [one.dataUrl], scaled: one.scaled };
    }
    const meta = imageMeta(currentImageData);
    if (outputScale === 1) {
      return { dataUrls: currentImageData.tiles.slice(), scaled: false };
    }
    const w = Math.max(1, Math.round((meta.width || originalDims.w) * outputScale));
    const dataUrls = [];
    for (let i = 0; i < currentImageData.tiles.length; i++) {
      const img = new Image();
      img.src = currentImageData.tiles[i];
      await img.decode();
      const tileH = meta.tileHeights[i] || img.naturalHeight ||
        Math.round(originalDims.h / currentImageData.tiles.length);
      const h = Math.max(1, Math.round(tileH * outputScale));
      if (w > CANVAS_MAX_SIDE || h > CANVAS_MAX_SIDE || w * h > CANVAS_MAX_AREA) {
        throw new Error(`分辨率过高（${w}×${h}），超出画布限制，请选择更小的倍率`);
      }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      const mime = imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
      dataUrls.push(canvas.toDataURL(mime, jpegQuality / 100));
    }
    return { dataUrls, scaled: true };
  }

  /**
   * 分块长图合成一张（下载 / 复制共用）。
   * 在 limits 画布上限内保持所选比例；超限则按比例缩小，并返回实际比例与尺寸。
   * 返回 Blob（大图避免再生成一份超长 base64 字符串）。
   */
  async function composeTiledImage(scale, limits) {
    const maxSide = (limits && limits.maxSide) || CANVAS_MAX_SIDE;
    const maxArea = (limits && limits.maxArea) || CANVAS_MAX_AREA;
    const meta = imageMeta(currentImageData);
    const tiles = currentImageData.tiles;

    // 尺寸：优先用拼接元信息；缺失时逐段解码补全（不保留位图，随后重新解码绘制）。
    let baseW = Math.max(0, meta.width || 0);
    let natHeights = meta.tileHeights.length === tiles.length
      ? meta.tileHeights.map(h => Math.max(1, h))
      : [];
    let baseH = Math.max(0, meta.height || 0);
    if (!baseW || natHeights.length !== tiles.length || !baseH) {
      natHeights = [];
      for (const src of tiles) {
        const bmp = await createImageBitmap(await (await fetch(src)).blob());
        if (!baseW) baseW = bmp.width;
        natHeights.push(bmp.height);
        bmp.close();
      }
      if (!baseH) baseH = natHeights.reduce((sum, v) => sum + v, 0);
    }
    baseW = Math.max(1, baseW);
    baseH = Math.max(1, baseH);

    const fitScale = Math.max(0.05, Math.min(
      scale,
      maxSide / baseW,
      maxSide / baseH,
      Math.sqrt(maxArea / (baseW * baseH))
    ));
    const w = Math.max(1, Math.round(baseW * fitScale));
    const tileHeights = natHeights.map(h => Math.max(1, Math.round(h * fitScale)));
    const h = tileHeights.reduce((sum, v) => sum + v, 0);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // 逐段解码 → 绘制 → 立即 close，避免所有段的位图同时常驻内存。
    let y = 0;
    for (let i = 0; i < tiles.length; i++) {
      const bmp = await createImageBitmap(await (await fetch(tiles[i])).blob());
      ctx.drawImage(bmp, 0, 0, bmp.width, bmp.height, 0, y, w, tileHeights[i]);
      y += tileHeights[i];
      bmp.close();
    }
    const mime = imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(b => {
        if (b) resolve(b);
        else reject(new Error('图片编码失败（尺寸过大），请降低分辨率后重试'));
      }, mime, imageFormat === 'jpeg' ? jpegQuality / 100 : undefined);
    });
    // 尽早释放画布像素内存
    canvas.width = 0; canvas.height = 0;
    return {
      blob,
      scale: fitScale,
      width: w, height: h,
      fullWidth: Math.max(1, Math.round(baseW * scale)),
      fullHeight: Math.max(1, Math.round(baseH * scale))
    };
  }

  function scaleFileSuffix() {
    return outputScale === 1 ? '' : `_${outputScale}x`;
  }

  function showInfiniteView() {
    /* 仅整页截图会进入该弹层；区域截图直接开始自动步进 */
    const h2 = viewInfinite.querySelector('h2');
    const p  = viewInfinite.querySelector('.infinite-header p');
    const roundsLabel = viewInfinite.querySelector('.scroll-rounds-label');
    const roundsHint = viewInfinite.querySelector('.infinite-hint');
    h2.textContent = '检测到无限滚动页面';
    roundsLabel.textContent = '选择额外滚动加载轮次：';
    roundsHint.textContent = '每轮滚到底部等待约 1-2 秒，轮次越多截图时间越长。';
    // 安全构建含 <br> 的文本
    p.textContent = '';
    p.appendChild(document.createTextNode('该页面会随滚动持续加载更多内容，'));
    p.appendChild(document.createElement('br'));
    p.appendChild(document.createTextNode('截图前可选择额外加载轮次。'));
    /* 重置轮次选择为 0 */
    selectedRounds = 0;
    roundCards.forEach(c => c.classList.toggle('selected', c.dataset.rounds === '0'));
    showView('infinite');
    hideStatus();
  }

  function resetCaptureBtn() {
    captureBtn.disabled = false;
    captureBtn.textContent = '🎯 开始截图';
  }

  function showStatus(message, type = 'info') {
    statusDiv.textContent = message;
    statusDiv.className = 'status show ' + type;
  }

  function hideStatus() { statusDiv.className = 'status'; }

  function showResultStatus(message, type) {
    resultStatus.textContent = message;
    resultStatus.className = 'result-status show ' + type;
    setTimeout(() => { resultStatus.className = 'result-status'; }, 3000);
  }

  /* ── Promise 包装 sendMessage ── */
  function sendMsg(msg) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(resp);
      });
    });
  }

  /* ── HTML 转义 ── */
  function escHtml(str) {
    return String(str).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  /* ── Popup 关闭时通知 background 清理 ── */
  window.addEventListener('unload', () => {
    try {
      const msg = { action: 'popupClosed' };
      if (currentTab && currentTab.id) msg.tabId = currentTab.id;
      chrome.runtime.sendMessage(msg);
    } catch (_) {}
  });

  /* 兼容保留（拼接分段，目前不直接使用） */
  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片加载失败'));
      img.src = src;
    });
  }
});
