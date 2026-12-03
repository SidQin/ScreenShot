// ══════════════════════════════════════════
// 检测页面是否具有无限滚动特征
// ══════════════════════════════════════════
async function detectInfiniteScroll(tabId) {
  try {
    await ensureDebuggerAttached(tabId);
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');

    const before  = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
    const beforeH = Math.ceil((before.cssContentSize || before.contentSize).height);

    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: 'window.scrollTo(0, document.body.scrollHeight)'
    });
    await sleep(900);

    const after  = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
    const afterH = Math.ceil((after.cssContentSize || after.contentSize).height);

    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: 'window.scrollTo(0, 0)'
    });
    await sleep(200);
    await safeDetachDebugger(tabId);

    const isInfinite = afterH > beforeH + 50;
    return { isInfinite, beforeH, afterH };
  } catch (e) {
    await safeDetachDebugger(tabId);
    throw e;
  }
}

// ══════════════════════════════════════════
// 截取完整页面（返回拼接完成的 dataUrl）
// ══════════════════════════════════════════
async function captureFullPageScreenshot(tabId, scrollRounds = 0, format = 'png', quality = 92) {
  if (isCapturing) throw new Error('正在截图，请等待当前截图完成');
  isCapturing = true;
  const sessionId = ++captureSessionId;
  const isCancelled = () => cancelledSessionId === sessionId;

  try {
    await ensureDebuggerAttached(tabId);

    try {
      await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');

      // 获取 DPR
      const dprRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: 'window.devicePixelRatio', returnByValue: true
      });
      const dpr = dprRes.result && dprRes.result.value ? dprRes.result.value : 1;

      // 滚到顶部
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: 'window.scrollTo(0, 0)'
      });
      await sleep(400);

      // ── 步骤0：预滚动，触发懒加载 ──
      const initM   = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
      const initC   = initM.cssContentSize   || initM.contentSize;
      const initVp  = initM.cssLayoutViewport || initM.layoutViewport;
      const initH   = Math.ceil(initC  ? initC.height  : 10000);
      const initVpH = Math.ceil(initVp ? initVp.clientHeight : 900);

      try { chrome.runtime.sendMessage({ action: 'screenshotProgress', message: '正在预滚动加载页面...' }); } catch (_) {}
      const step = Math.floor(initVpH * 0.8);
      let preY = 0;
      while (preY < initH) {
        if (isCancelled()) throw new Error('截图已取消');
        preY = Math.min(preY + step, initH);
        await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `window.scrollTo(0, ${preY})`
        });
        // P0：固定 120ms 改为「DOM 静止信号」——懒加载/骨架屏/异步渲染
        // 慢的站点会等到真正稳定，快的站点不会被无谓拖慢。
        await waitForDomQuiescence(tabId, { minWait: 40, quietMs: 120, maxWait: 450 });
      }
      await waitForDomQuiescence(tabId, { minWait: 200, quietMs: 300, maxWait: 1500 });
      await waitImagesLoad(tabId, 1500);
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: 'window.scrollTo(0, 0)'
      });
      await sleep(300);

      // ── 步骤0b：无限滚动额外加载轮次 ──
      if (scrollRounds > 0) {
        for (let r = 0; r < scrollRounds; r++) {
          if (isCancelled()) throw new Error('截图已取消');
          try { chrome.runtime.sendMessage({ action: 'screenshotProgress', message: `正在加载第 ${r + 1}/${scrollRounds} 轮...` }); } catch (_) {}
          await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: 'window.scrollTo(0, document.body.scrollHeight)'
          });
          await waitForDomQuiescence(tabId, { minWait: 300, quietMs: 400, maxWait: 2500 });
          await waitImagesLoad(tabId, 1500);
        }
        await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: 'window.scrollTo(0, 0)'
        });
        await sleep(300);
      }

      // ── 步骤1：获取页面尺寸 ──
      const lm = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
      const cs = lm.cssContentSize || lm.contentSize;
      if (!cs || cs.width === 0 || cs.height === 0) throw new Error('无法获取页面尺寸');

      const totalWidth  = Math.ceil(cs.width);
      const totalHeight = Math.ceil(cs.height);

      // ── 步骤3：截图（超高页面分段，在 background 用 OffscreenCanvas 拼接）──
      // CDP 截图单次物理像素高度上限约 16384px，超过需分段
      const MAX_PHYSICAL_H = 16000; // 留一点余量
      const maxCssSegH = Math.floor(MAX_PHYSICAL_H / dpr);

      let dataUrl;

      try {
        if (totalHeight <= maxCssSegH) {
          // ── 整页一次截完 ──
          await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
            width: totalWidth, height: totalHeight,
            deviceScaleFactor: dpr, mobile: false
          });
          await sleep(200);

          const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
            format: format, fromSurface: true, captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: totalWidth, height: totalHeight, scale: 1 }
          });
          const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
          dataUrl = 'data:' + mime + ';base64,' + res.data;

        } else {
          // ── 超长页面：分段截图后用 OffscreenCanvas 拼接 ──

          // 先把视口高度设为 maxCssSegH，宽度不变
          await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
            width: totalWidth, height: maxCssSegH,
            deviceScaleFactor: dpr, mobile: false
          });
          await sleep(200);

          const segments = []; // { data: base64, w: physW, h: physH, mime }
          let segY = 0;
          let segIdx = 0;
          const totalSegs = Math.ceil(totalHeight / maxCssSegH);
          const segMime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
          while (segY < totalHeight) {
            if (isCancelled()) throw new Error('截图已取消');
            const segH = Math.min(maxCssSegH, totalHeight - segY);
            segIdx++;
            try { chrome.runtime.sendMessage({ action: 'screenshotProgress', message: `正在截取第 ${segIdx}/${totalSegs} 段...` }); } catch (_) {}
            const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
              format: format, fromSurface: true, captureBeyondViewport: true,
              clip: { x: 0, y: segY, width: totalWidth, height: segH, scale: 1 }
            });
            const physW = Math.round(totalWidth * dpr);
            const physH = Math.round(segH * dpr);
            segments.push({ data: res.data, w: physW, h: physH, mime: segMime });
            segY += segH;
          }

          // P0：分块拼接（Service Worker 支持）。超长页面输出多条带，
          // 不再撞单画布 32767px / ~2.68 亿像素上限。
          const totalPhysW = Math.round(totalWidth  * dpr);
          const totalPhysH = Math.round(totalHeight * dpr);
          const surface = createTiledSurface(totalPhysW, totalPhysH, {
            format,
            quality,
            background: format === 'jpeg' ? '#ffffff' : null
          });

          let drawY = 0;
          for (const seg of segments) {
            const imgBlob = base64ToBlob(seg.data, seg.mime);
            const bitmap  = await createImageBitmap(imgBlob);
            surface.drawImageSlice(bitmap, 0, drawY, seg.h);
            bitmap.close();
            drawY += seg.h;
          }

          const encoded = await surface.finish();
          dataUrl = encoded.dataUrls.length > 1 ? {
            __ssTiled: true,
            tiles: encoded.dataUrls,
            width: totalPhysW,
            height: totalPhysH,
            tileHeights: encoded.plan.tileHeights,
            format
          } : encoded.dataUrls[0];
        }

      } finally {
        try { await chrome.debugger.sendCommand({ tabId }, 'Emulation.clearDeviceMetricsOverride'); } catch (_) {}
        try { await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: 'window.scrollTo(0, 0)' }); } catch (_) {}
      }

      await safeDetachDebugger(tabId);

      return { dataUrl, cssWidth: totalWidth, cssHeight: totalHeight, dpr };

    } catch (e) {
      await safeDetachDebugger(tabId);
      throw e;
    }
  } catch (error) {
    console.error('截图失败:', error);
    throw error;
  } finally {
    if (captureSessionId === sessionId) isCapturing = false;
    if (cancelledSessionId === sessionId) cancelledSessionId = null;
  }
}

// ── 等待页面进入「静止」状态（P0：替代固定 sleep）──
// 信号：文档高度稳定 + 子树无新增/删除节点 + 图片全部 decode 完成。
// 只观察 childList（不观察 attributes/characterData），避免页面上的动画、
// 计时器、光标闪烁把每一步都拖到 maxWait。
async function waitForDomQuiescence(tabId, options = {}) {
  const minWait = Math.max(0, Number(options.minWait) || 0);
  const quietMs = Math.max(50, Number(options.quietMs) || 200);
  const maxWait = Math.max(minWait + 100, Number(options.maxWait) || 1000);
  const expression = `new Promise(function(resolve) {
    var start = performance.now();
    var lastChange = start;
    var root = document.scrollingElement || document.documentElement;
    var lastH = root ? root.scrollHeight : 0;
    var obs = null;
    try {
      obs = new MutationObserver(function() { lastChange = performance.now(); });
      if (document.documentElement) {
        obs.observe(document.documentElement, { childList: true, subtree: true });
      }
    } catch (e) { obs = null; }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function() { lastChange = performance.now(); });
    }
    function pendingImages() {
      var imgs = document.images || [];
      for (var i = 0; i < imgs.length; i++) { if (!imgs[i].complete) return true; }
      return false;
    }
    function tick() {
      var now = performance.now();
      var h = root ? root.scrollHeight : 0;
      if (h !== lastH) { lastH = h; lastChange = now; }
      var quiet = (now - lastChange >= ${quietMs}) && !pendingImages();
      if (now - start >= ${maxWait} || (now - start >= ${minWait} && quiet)) {
        if (obs) { try { obs.disconnect(); } catch (e) {} }
        resolve({ height: h, elapsed: Math.round(now - start) });
        return;
      }
      setTimeout(tick, 50);
    }
    tick();
  })`;
  try {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true
    });
    return (res && res.result && res.result.value) || null;
  } catch (_) {
    return null;
  }
}

// ── 等待页面图片加载完成 ──
async function waitImagesLoad(tabId, timeout = 1500) {
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `new Promise(function(resolve) {
      var imgs = Array.from(document.images).filter(function(img) { return !img.complete; });
      if (imgs.length === 0) { resolve(); return; }
      var count = imgs.length;
      function done() { count--; if (count <= 0) resolve(); }
      imgs.forEach(function(img) {
        img.addEventListener('load', done);
        img.addEventListener('error', done);
      });
      setTimeout(resolve, ${timeout});
    })`,
    awaitPromise: true
  });
}
