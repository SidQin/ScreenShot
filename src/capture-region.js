// ══════════════════════════════════════════
// 注入页面：检测可滚动区域
// ══════════════════════════════════════════
function detectScrollableRegionsInPage() {
  var results = [];
  var seen = new WeakSet();
  var vpW = window.innerWidth;
  var vpH = window.innerHeight;

  /* ── CSS overflow 简写到独立值的映射 ── */
  function resolveOverflow(cs, axis) {
    // browser 会将 overflow 简写拆分为 overflowX / overflowY
    // 优先读独立值，若返回空字符串则回退到简写
    var val = axis === 'x' ? cs.overflowX : cs.overflowY;
    if (val === '' || !val) val = cs.overflow;
    return val || 'visible';
  }

  /* ── 判断 computed overflow 是否允许滚动 ── */
  function overflowAllowsScroll(ov) {
    return ov === 'auto' || ov === 'scroll' || ov === 'overlay';
  }

  /* ── 判断元素是否在视口内可见 ── */
  function isRectVisible(rect) {
    return rect.bottom > 0 && rect.top < vpH && rect.right > 0 && rect.left < vpW;
  }

  /* ── 获取元素的 client viewport 占比 ── */
  function getViewportRatio(rect) {
    var visibleH = Math.min(rect.bottom, vpH) - Math.max(rect.top, 0);
    var visibleW = Math.min(rect.right, vpW) - Math.max(rect.left, 0);
    return (visibleH * visibleW) / (rect.width * rect.height);
  }

  /* ── 生成选择器 ── */
  function getSelector(el) {
    // 1. ID 优先
    if (el.id) return '#' + CSS.escape(el.id);
    // 2. data-testid
    var testid = el.getAttribute('data-testid');
    if (testid) return el.tagName.toLowerCase() + '[data-testid="' + CSS.escape(testid) + '"]';
    // 3. aria-label
    var arialabel = el.getAttribute('aria-label');
    if (arialabel) return el.tagName.toLowerCase() + '[aria-label="' + CSS.escape(arialabel) + '"]';
    // 4. 唯一 class
    if (el.className && typeof el.className === 'string') {
      var classes = el.className.trim().split(/\s+/).filter(function(c) { return c.length > 2; });
      for (var ci = 0; ci < classes.length; ci++) {
        var sel = el.tagName.toLowerCase() + '.' + CSS.escape(classes[ci]);
        if (document.querySelectorAll(sel).length === 1) return sel;
      }
    }
    // 5. 回退到 nth-of-type 路径
    var path = [];
    var cur = el;
    while (cur && cur !== document.documentElement) {
      var tag = cur.tagName.toLowerCase();
      var idx = 1;
      var sib = cur.previousElementSibling;
      while (sib) { if (sib.tagName.toLowerCase() === tag) idx++; sib = sib.previousElementSibling; }
      path.unshift(tag + ':nth-of-type(' + idx + ')');
      cur = cur.parentElement;
    }
    return path.join(' > ');
  }

  /* ── 提取可读标签 ── */
  function getLabel(el) {
    return el.getAttribute('aria-label') ||
           el.getAttribute('data-testid') ||
           el.getAttribute('role') ||
           el.title ||
           (el.id ? '#' + el.id : '') ||
           (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/)[0] : '') ||
           el.tagName.toLowerCase();
  }

  /* ── 核心：判断一个元素是否是「真正的」可滚动容器 ── */
  function isRealScrollable(el) {
    if (seen.has(el)) return false;
    if (el === document.documentElement || el === document.body) return false;

    var rect = el.getBoundingClientRect();

    // 过小元素忽略
    if (rect.width < 80 || rect.height < 60) return false;
    // 至少部分在视口内可见（允许稍超出）
    if (rect.bottom < -50 || rect.top > vpH + 50 || rect.right < -50 || rect.left > vpW + 50) return false;
    // 占视口面积太小的也忽略（避免检测到页面角落的微型滚动容器）
    if (getViewportRatio(rect) < 0.005 && !isRectVisible(rect)) return false;

    var cs = window.getComputedStyle(el);
    var ovY = resolveOverflow(cs, 'y');
    var ovX = resolveOverflow(cs, 'x');

    // ── 1. 标准 CSS 可滚动容器 ──
    //    overflow: auto / scroll / overlay + 内容确实溢出
    var canScrollY = overflowAllowsScroll(ovY) && (el.scrollHeight - el.clientHeight > 2);
    var canScrollX = overflowAllowsScroll(ovX) && (el.scrollWidth - el.clientWidth > 2);

    if (canScrollY || canScrollX) {
      // 排除「scrollHeight > clientHeight 但仅因子元素 margin/padding 导致」的假阳性
      if (canScrollY && el.scrollHeight - el.clientHeight <= 5) canScrollY = false;
      if (canScrollX && el.scrollWidth - el.clientWidth <= 5) canScrollX = false;
      if (canScrollY || canScrollX) return true;
    }

    // ── 2. overflow:hidden + 实际 JS 可滚动（如钉钉文档、飞书等）
    //    更严格的阈值：内容溢出量必须 > 20% 才认为是有意义的可滚动
    var hiddenScrollY = (ovY === 'hidden') && el.scrollHeight > 0 && el.clientHeight > 0 &&
                        (el.scrollHeight - el.clientHeight) / el.clientHeight > 0.2;
    var hiddenScrollX = (ovX === 'hidden') && el.scrollWidth > 0 && el.clientWidth > 0 &&
                        (el.scrollWidth - el.clientWidth) / el.clientWidth > 0.2;

    if (hiddenScrollY || hiddenScrollX) {
      // 进一步验证：通过检查 scrollTop max 是否 > 0（不实际滚动）
      // scrollTop max ≈ scrollHeight - clientHeight
      var maxScrollY = el.scrollHeight - el.clientHeight;
      var maxScrollX = el.scrollWidth - el.clientWidth;
      if (maxScrollY > 10 || maxScrollX > 10) return true;
    }

    // ── 3. Shadow DOM 内的可滚动容器 ──
    if (el.shadowRoot) {
      try {
        var shadowEls = el.shadowRoot.querySelectorAll('*');
        for (var si = 0; si < shadowEls.length; si++) {
          var se = shadowEls[si];
          var sRect = se.getBoundingClientRect();
          if (sRect.width < 80 || sRect.height < 60) continue;
          if (!isRectVisible(sRect) && getViewportRatio(sRect) < 0.005) continue;
          var sCs = window.getComputedStyle(se);
          var sOvY = resolveOverflow(sCs, 'y');
          if (overflowAllowsScroll(sOvY) && se.scrollHeight - se.clientHeight > 5) {
            return true;
          }
        }
      } catch (_) {}
    }

    // ── 4. Canvas 元素（大型画布，如 Figma、在线文档编辑器）──
    if (el.tagName.toLowerCase() === 'canvas') {
      // 大面积 Canvas 在视口内可见即算可滚动候选
      // （钉钉/腾讯文档的 Canvas 自身不可滚动，滚动在父容器上，
      //   但 Canvas 是用户视觉上看到的区域，应保留在候选列表中，
      //   截图阶段会自动转换到可滚动父容器）
      if (rect.width > 300 && rect.height > 200 && isRectVisible(rect)) return true;
    }

    return false;
  }

  /* ── 去重：如果祖先元素已被标记为可滚动，跳过后代 ── */
  function hasScrollableAncestor(el) {
    var parent = el.parentElement;
    while (parent && parent !== document.documentElement) {
      if (seen.has(parent)) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  /* ── 主循环 ── */
  var containerTags = 'div,section,main,aside,nav,article,ul,ol,table,pre,code,canvas,iframe,details,dialog';
  var all = document.querySelectorAll(containerTags);
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    if (hasScrollableAncestor(el)) continue;
    if (!isRealScrollable(el)) continue;

    seen.add(el);
    var rect = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var ovY = resolveOverflow(cs, 'y');
    var ovX = resolveOverflow(cs, 'x');
    var tag  = el.tagName.toLowerCase();

    // 判断滚动方向
    var scrollDir = 'none';
    if (overflowAllowsScroll(ovY) || el.scrollHeight - el.clientHeight > 5) scrollDir = 'vertical';
    if (overflowAllowsScroll(ovX) || el.scrollWidth - el.clientWidth > 5) {
      scrollDir = scrollDir === 'vertical' ? 'both' : 'horizontal';
    }

    results.push({
      selector: getSelector(el),
      tag: tag,
      label: String(getLabel(el)).slice(0, 40),
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      width:  Math.round(rect.width),
      height: Math.round(rect.height),
      scrollDirection: scrollDir,
      overflowY: ovY,
      overflowX: ovX
    });
    if (results.length >= 20) break;
  }
  return results;
}

// ══════════════════════════════════════════
// 注入页面：高亮元素（支持 Shadow DOM 和 Canvas）
// ══════════════════════════════════════════
function highlightElementInPage(selector) {
  // 内联的 highlightRect 函数
  function createHighlightBox(rect, type) {
    // 确保 rect 有效
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return;
    }

    // 清除旧高亮
    var old = document.getElementById('__ss_hl__');
    if (old) old.remove();
    var oldStyle = document.getElementById('__ss_hl_style__');
    if (oldStyle) oldStyle.remove();

    var box = document.createElement('div');
    box.id = '__ss_hl__';
    Object.assign(box.style, {
      position: 'fixed',
      top:    Math.max(0, rect.top    - 2) + 'px',
      left:   Math.max(0, rect.left   - 2) + 'px',
      width:  (rect.width  + 4) + 'px',
      height: (rect.height + 4) + 'px',
      border: '3px solid rgba(0,122,255,0.95)',
      borderRadius: '6px',
      background: 'rgba(0,122,255,0.08)',
      zIndex: '2147483647',
      pointerEvents: 'none',
      boxShadow: '0 0 0 6px rgba(0,122,255,0.15), inset 0 0 16px rgba(0,122,255,0.06)',
      transition: 'all 0.25s ease',
      animation: '__ss_hl_pulse 1.6s ease-in-out infinite'
    });

    var style = document.createElement('style');
    style.id = '__ss_hl_style__';
    style.textContent = '@keyframes __ss_hl_pulse { 0%,100%{box-shadow:0 0 0 6px rgba(0,122,255,0.15),inset 0 0 16px rgba(0,122,255,0.06)} 50%{box-shadow:0 0 0 10px rgba(0,122,255,0.25),inset 0 0 24px rgba(0,122,255,0.10)} }';

    document.head.appendChild(style);
    document.documentElement.appendChild(box);

    // 高亮框随滚动更新位置（每帧更新）
    var rafId = null;
    function updatePos() {
      var boxEl = document.getElementById('__ss_hl__');
      if (!boxEl) return;
      var el = document.querySelector(selector);
      if (!el) return;
      var curRect = el.getBoundingClientRect();
      boxEl.style.top    = Math.max(0, curRect.top  - 2) + 'px';
      boxEl.style.left   = Math.max(0, curRect.left - 2) + 'px';
      boxEl.style.width  = (curRect.width + 4) + 'px';
      boxEl.style.height = (curRect.height + 4) + 'px';
      if (document.getElementById('__ss_hl__')) {
        rafId = requestAnimationFrame(updatePos);
      }
    }
    rafId = requestAnimationFrame(updatePos);
  }

  var el;
  try { el = document.querySelector(selector); } catch(e) { return; }
  if (!el) { return; }

  // 获取元素位置
  var rect = el.getBoundingClientRect();

  // 如果是 Canvas，直接高亮 Canvas 元素本身
  if (el.tagName.toLowerCase() === 'canvas') {
    createHighlightBox(rect, 'canvas');
    return;
  }

  // 检查 Shadow DOM 内的可滚动容器
  if (el.shadowRoot) {
    try {
      var shadowEls = el.shadowRoot.querySelectorAll('*');
      for (var se of shadowEls) {
        var sCs = window.getComputedStyle(se);
        var sOvY = sCs.overflowY;
        if ((sOvY === 'auto' || sOvY === 'scroll') && se.scrollHeight > se.clientHeight + 10) {
          createHighlightBox(se.getBoundingClientRect(), 'shadow');
          return;
        }
      }
    } catch (_) {}
  }

  // 标准元素高亮 - 优先检测元素内部的可滚动容器
  var canScroll = el.scrollHeight > el.clientHeight + 10;
  if (canScroll) {
    createHighlightBox(rect, 'standard-scroll');
    return;
  }

  // 标准元素高亮
  createHighlightBox(rect, 'standard');
}

// ══════════════════════════════════════════
// 注入页面：清除高亮
// ══════════════════════════════════════════
function clearHighlightInPage() {
  var el = document.getElementById('__ss_hl__');
  if (el) el.remove();
  var st = document.getElementById('__ss_hl_style__');
  if (st) st.remove();
}

// ══════════════════════════════════════════
// 检测指定区域是否有无限滚动
// ══════════════════════════════════════════
async function detectRegionInfiniteScroll(tabId, selector) {
  try {
    await ensureDebuggerAttached(tabId);
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');

    const getH = `(function(){var el=document.querySelector(${JSON.stringify(selector)});return el?el.scrollHeight:0})()`;
    const before = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: getH, returnByValue: true
    });
    const beforeH = (before.result && before.result.value) || 0;

    // 滚到底
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){var el=document.querySelector(${JSON.stringify(selector)});if(el)el.scrollTop=el.scrollHeight})()`
    });
    await sleep(1000);

    const after = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: getH, returnByValue: true
    });
    const afterH = (after.result && after.result.value) || 0;

    // 滚回顶
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){var el=document.querySelector(${JSON.stringify(selector)});if(el)el.scrollTop=0})()`
    });
    await sleep(200);
    await safeDetachDebugger(tabId);

    const isInfinite = afterH > beforeH + 50;
    return { isInfinite, beforeH, afterH };
  } catch (e) {
    await safeDetachDebugger(tabId);
    console.warn('区域无限滚动检测失败:', e.message);
    return { isInfinite: false };
  }
}

// ══════════════════════════════════════════
// 辅助：区域截图 - 展开策略
// ══════════════════════════════════════════
async function captureRegionWithExpansion(tabId, selector, elX, elY, elW, clientH, scrollH, dpr, pageW, format = 'png', quality = 92) {
  const expandScript = `(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const cs = window.getComputedStyle(el);
    const saved = {
      overflow: el.style.overflow,
      overflowX: el.style.overflowX,
      overflowY: el.style.overflowY,
      height: el.style.height,
      maxHeight: el.style.maxHeight,
      position: el.style.position,
      top: el.style.top,
      bottom: el.style.bottom,
      flexShrink: el.style.flexShrink,
      flexGrow: el.style.flexGrow
    };
    el.style.overflow = 'visible';
    el.style.overflowX = 'visible';
    el.style.overflowY = 'visible';
    el.style.height = 'auto';
    el.style.maxHeight = 'none';
    // 防止 sticky/fixed 定位导致展开后位置异常
    if (cs.position === 'sticky' || cs.position === 'fixed') {
      el.style.position = 'relative';
    }
    // 防止 flex 子元素展开后被压缩或拉伸
    el.style.flexShrink = '0';
    el.style.flexGrow = '0';
    window.__ss_region_saved = { el, saved };
    // 返回展开后的实际高度
    return el.getBoundingClientRect().height;
  })()`;

  const expandRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: expandScript, returnByValue: true
  });
  const expandedHeight = expandRes.result && expandRes.result.value;

  let dataUrl;
  try {
    // 如果展开后高度没有显著增加，说明展开策略对此元素无效
    //（常见于 Canvas 绘制或 JS 虚拟滚动的在线文档，如腾讯文档、飞书等）
    if (!expandedHeight || expandedHeight <= clientH + 20) {
      throw new Error('EXPANSION_INEFFECTIVE');
    }

    await sleep(300);
    // 重新获取位置和尺寸（展开后）
    const freshRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: r.left + window.scrollX,
          y: r.top + window.scrollY,
          w: r.width,
          h: r.height
        };
      })()`,
      returnByValue: true
    });
    const fresh = freshRes.result && freshRes.result.value;
    if (!fresh) throw new Error('无法获取展开后的区域信息');

    // 确保高度有效（保底逻辑）
    const capW = elW;
    const capH = fresh.h || clientH || scrollH;
    if (capH <= 0) {
      console.error(`区域展开后高度无效: fresh.h=${fresh.h}, clientH=${clientH}, scrollH=${scrollH}`);
      throw new Error('区域展开后高度为0，无法截图');
    }

    // 设置视口覆盖整个展开后的区域
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
      width: Math.max(pageW, Math.ceil(capW)),
      height: Math.ceil(fresh.y + capH + 100),
      deviceScaleFactor: dpr,
      mobile: false
    });
    await sleep(300);

    // 确保页面滚动到目标区域可见位置（防止元素在新视口外未渲染）
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        const el = document.querySelector(${JSON.stringify(selector)});
        if (el) el.scrollIntoView({ block: 'start' });
      })()`
    });
    await sleep(200);

    // scrollIntoView 后重新获取绝对坐标（页面可能发生了滚动）
    const recheckRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: r.left + window.scrollX,
          y: r.top + window.scrollY
        };
      })()`,
      returnByValue: true
    });
    const recheck = recheckRes.result && recheckRes.result.value;
    if (recheck) {
      fresh.x = recheck.x;
      fresh.y = recheck.y;
    }

    // 一次截完
    const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
      format: format,
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: fresh.x, y: fresh.y, width: capW, height: capH, scale: 1 }
    });
    const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    dataUrl = 'data:' + mime + ';base64,' + res.data;

  } finally {
    // 恢复原始样式
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        const ctx = window.__ss_region_saved;
        if (!ctx) return;
        const el = ctx.el;
        const s = ctx.saved;
        if (s.overflow) el.style.overflow = s.overflow; else el.style.removeProperty('overflow');
        if (s.overflowX) el.style.overflowX = s.overflowX; else el.style.removeProperty('overflow-x');
        if (s.overflowY) el.style.overflowY = s.overflowY; else el.style.removeProperty('overflow-y');
        if (s.height) el.style.height = s.height; else el.style.removeProperty('height');
        if (s.maxHeight) el.style.maxHeight = s.maxHeight; else el.style.removeProperty('max-height');
        if (s.position) el.style.position = s.position; else el.style.removeProperty('position');
        if (s.top) el.style.top = s.top; else el.style.removeProperty('top');
        if (s.bottom) el.style.bottom = s.bottom; else el.style.removeProperty('bottom');
        if (s.flexShrink) el.style.flexShrink = s.flexShrink; else el.style.removeProperty('flex-shrink');
        if (s.flexGrow) el.style.flexGrow = s.flexGrow; else el.style.removeProperty('flex-grow');
        delete window.__ss_region_saved;
      })()`
    });
  }

  return dataUrl;
}

// ══════════════════════════════════════════
// 辅助：区域截图 - 逐段滚动策略
// ══════════════════════════════════════════
async function captureRegionWithScrolling(tabId, selector, elX, elY, elW, clientH, scrollH, dpr, pageW, format = 'png', quality = 92, isCancelledFn = null) {

  const MAX_PHYSICAL_H = 16000;
  const maxSegCssH = Math.floor(MAX_PHYSICAL_H / dpr);
  const totalH = scrollH;
  const segH = Math.min(clientH, maxSegCssH - 100);
  const segs = Math.ceil(totalH / segH);

  console.log('[SS-DIAG] 逐段滚动策略参数:', JSON.stringify({
    selector, elX, elY, elW, clientH, scrollH, dpr, pageW,
    totalH, segH, segs, maxSegCssH
  }));

  // 对 sticky/fixed 元素临时改为 relative，避免视口变化时定位异常
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return;
      const cs = window.getComputedStyle(el);
      if (cs.position === 'sticky' || cs.position === 'fixed') {
        window.__ss_scroll_saved_position = el.style.position;
        el.style.position = 'relative';
      }
    })()`
  });

  // Input 域在扩展 debugger 中不可用（-32601），已改用 JS WheelEvent

  // ── 先确保目标元素在页面视口内可见 ──
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el) el.scrollIntoView({ block: 'start', inline: 'start' });
    })()`
  });
  await sleep(300);

  // ── 诊断：查找页面中所有可能响应滚动的元素 ──
  const diagRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var results = [];
      // 1. 检查 selector 元素本身
      var el = document.querySelector(${JSON.stringify(selector)});
      if (el) {
        results.push({
          name: 'selector元素',
          tag: el.tagName.toLowerCase(),
          id: el.id || '',
          cls: (el.className && typeof el.className === 'string') ? el.className.slice(0, 80) : '',
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          overflow: window.getComputedStyle(el).overflow,
          overflowY: window.getComputedStyle(el).overflowY
        });
      }
      // 2. 检查 document.scrollingElement
      var se = document.scrollingElement;
      if (se) {
        results.push({
          name: 'document.scrollingElement',
          tag: se.tagName.toLowerCase(),
          scrollTop: se.scrollTop,
          scrollHeight: se.scrollHeight,
          clientHeight: se.clientHeight
        });
      }
      // 3. 检查 Canvas 子元素（selector 内的 canvas）
      if (el) {
        var canvas = el.querySelector('canvas');
        if (canvas) {
          var cr = canvas.getBoundingClientRect();
          results.push({
            name: 'Canvas子元素',
            tag: 'canvas',
            w: Math.round(cr.width),
            h: Math.round(cr.height),
            scrollH: canvas.scrollHeight,
            clientH: canvas.clientHeight
          });
        }
      }
      // 4. 检查 selector 的直接子元素中有 overflow 的
      if (el) {
        var children = el.children;
        for (var ci = 0; ci < Math.min(children.length, 10); ci++) {
          var child = children[ci];
          var ccs = window.getComputedStyle(child);
          if (ccs.overflowY !== 'visible' || child.scrollHeight > child.clientHeight + 5) {
            results.push({
              name: '子元素[' + ci + ']',
              tag: child.tagName.toLowerCase(),
              cls: (child.className && typeof child.className === 'string') ? child.className.slice(0, 60) : '',
              overflowY: ccs.overflowY,
              scrollH: child.scrollHeight,
              clientH: child.clientHeight,
              scrollTop: child.scrollTop
            });
          }
        }
      }
      return results;
    })()`,
    returnByValue: true
  });
  const diagInfo = diagRes.result && diagRes.result.value;
  console.log('[SS-DIAG] 滚动元素诊断:', JSON.stringify(diagInfo, null, 2));

  // 获取元素在视口中的位置（用于 CDP 鼠标事件坐标）
  const elPosRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`,
    returnByValue: true
  });
  const elPos = elPosRes.result && elPosRes.result.value;
  if (!elPos) throw new Error('无法获取滚动区域位置');

  // CDP 鼠标坐标：元素中心
  const mouseX = Math.round(elPos.left + elPos.width / 2);
  const mouseY = Math.round(elPos.top + elPos.height / 2);

  // 先将元素 scrollTop 归零
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el) el.scrollTop = 0;
    })()`
  });
  await sleep(200);

  // ── 诊断：测试 scrollTop 归零是否生效 ──
  const zeroCheckRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var el = document.querySelector(${JSON.stringify(selector)});
      return el ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null;
    })()`,
    returnByValue: true
  });
  console.log('[SS-DIAG] scrollTop归零检查:', JSON.stringify(zeroCheckRes.result && zeroCheckRes.result.value));

  // ── 诊断：尝试一个小的 scrollTop 写入测试 ──
  const testScrollRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { error: 'element not found' };
      var before = el.scrollTop;
      el.scrollTop = 100;
      var after = el.scrollTop;
      el.scrollTop = 0; // 归零
      return { before: before, after: after, writable: (after > before + 5) };
    })()`,
    returnByValue: true
  });
  console.log('[SS-DIAG] scrollTop写入测试:', JSON.stringify(testScrollRes.result && testScrollRes.result.value));

  const chunks = [];
  try {
    // 不使用 setDeviceMetricsOverride —— 在线文档（钉钉/腾讯文档/飞书等）
    // 会在视口变化时重新布局，导致 Canvas 内容重置或滚动状态丢失。
    // 改为保持原始视口 + captureBeyondViewport: true 截取。
    // 对于纯 DOM 滚动区域（如普通 div），这种方式同样有效。

    for (let i = 0; i < segs; i++) {
      if (isCancelledFn ? isCancelledFn() : cancelledSessionId === captureSessionId) throw new Error('截图已取消');
      if (typeof controlledFinishRequested !== 'undefined' &&
          controlledFinishRequested && chunks.length > 0) {
        console.log('[SS-DIAG] 用户结束逐段滚动采集');
        break;
      }
      try { chrome.runtime.sendMessage({ action: 'screenshotProgress', message: `正在截取区域第 ${i + 1}/${segs} 段...` }); } catch (_) {}
      const scrollTarget = i * segH;
      const remaining = totalH - scrollTarget;
      const curH = Math.min(segH, remaining);

      // ── 滚动到目标位置 ──
      // 双管齐下：先设置 scrollTop（对普通 div 有效），
      // 再用 CDP 鼠标滚轮（对 JS 虚拟滚动的在线文档有效）
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(function(){
          const el = document.querySelector(${JSON.stringify(selector)});
          if (el) el.scrollTop = ${scrollTarget};
        })()`
      });
      await sleep(100);

      // 获取当前实际 scrollTop，计算差额
      const curScrollRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(function(){
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
          return {
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight
          };
        })()`,
        returnByValue: true
      });
      const curScrollInfo = curScrollRes.result && curScrollRes.result.value;
      const curScrollTop = (curScrollInfo && curScrollInfo.scrollTop) || 0;
      const scrollDelta = scrollTarget - curScrollTop;

      console.log(`[SS-DIAG] 段${i+1}/${segs}: scrollTarget=${scrollTarget}, curScrollTop=${curScrollTop}, scrollDelta=${scrollDelta}, scrollH=${(curScrollInfo && curScrollInfo.scrollHeight) || '?'}, clientH=${(curScrollInfo && curScrollInfo.clientHeight) || '?'}`);

      // 如果 scrollTop 没到位，用 CDP 鼠标滚轮补齐
      // 在线文档（钉钉/腾讯文档等）使用 JS 虚拟滚动，不响应直接 scrollTop 赋值，
      // 但会响应通过浏览器输入管道派发的鼠标滚轮事件
      if (Math.abs(scrollDelta) > 2) {
        console.log(`[SS-DIAG] 段${i+1}: scrollTop 未到位(delta=${scrollDelta}), 使用 JS WheelEvent`);

        // ── 累积式多次小步滚轮 ──
        // 一次性发送大的 deltaY 可能被钉钉等应用忽略或过度滚动，
        // 改为多次发送小步 deltaY（每次 120px，模拟真实鼠标滚轮的 3-4 行步进），
        // 每步之间等待一小段时间让应用处理事件
        const STEP_PX = 120;
        const steps = Math.ceil(Math.abs(scrollDelta) / STEP_PX);
        const direction = scrollDelta > 0 ? 1 : -1;
        let accumulatedDelta = 0;
        for (let s = 0; s < steps; s++) {
          const stepDelta = Math.min(STEP_PX, Math.abs(scrollDelta) - accumulatedDelta) * direction;
          await dispatchJsWheelEvent(tabId, selector, stepDelta);
          accumulatedDelta += Math.abs(stepDelta);
          await sleep(30); // 每步间隔 30ms，让事件队列处理
        }
        await sleep(200); // 等待最终滚动动画和 Canvas 重绘

        // 检查鼠标滚轮后的实际 scrollTop
        const afterWheelRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `(function(){
            const el = document.querySelector(${JSON.stringify(selector)});
            return el ? el.scrollTop : 0;
          })()`,
          returnByValue: true
        });
        const afterWheelTop = (afterWheelRes.result && afterWheelRes.result.value) || 0;
        console.log(`[SS-DIAG] 段${i+1}: JS WheelEvent 后 scrollTop=${afterWheelTop}, 变化=${afterWheelTop - curScrollTop}`);

        // 如果 scrollTop 仍然没有变化，尝试在 Canvas 子元素上派发
        if (Math.abs(afterWheelTop - curScrollTop) < 2 && i === 0) {
          console.log('[SS-DIAG] 滚轮无效，尝试查找 Canvas 子元素...');
          const canvasRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: `(function(){
              var el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return null;
              var canvas = el.querySelector('canvas');
              if (canvas) {
                return { selector: 'canvas', found: true };
              }
              return null;
            })()`,
            returnByValue: true
          });
          const canvasInfo = canvasRes.result && canvasRes.result.value;
          if (canvasInfo && canvasInfo.found) {
            console.log('[SS-DIAG] 找到 Canvas 子元素，重新派发滚轮...');
            // 用 Canvas selector 重试
            for (let s = 0; s < steps; s++) {
              const stepDelta = Math.min(STEP_PX, Math.abs(scrollDelta) - s * STEP_PX) * direction;
              if (stepDelta === 0) break;
              await dispatchJsWheelEvent(tabId, selector + ' canvas', stepDelta);
              await sleep(30);
            }
            await sleep(300);
            const retryRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
              expression: `(function(){
                const el = document.querySelector(${JSON.stringify(selector)});
                return el ? el.scrollTop : 0;
              })()`,
              returnByValue: true
            });
            const retryTop = (retryRes.result && retryRes.result.value) || 0;
            console.log(`[SS-DIAG] Canvas 子元素重试后 scrollTop=${retryTop}, 变化=${retryTop - curScrollTop}`);
          }
        }
      }

      // 等待 Canvas 重绘（在线文档需要更长时间）
      await sleep(400);

      // ── 诊断：Canvas 像素采样检测（确认滚动后 Canvas 内容是否变化）──
      if (i <= 1) { // 只在前两段检测，避免拖慢
        const canvasCheckRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `(function(){
            var el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return { hasCanvas: false };
            var canvas = el.querySelector('canvas');
            if (!canvas) return { hasCanvas: false };
            try {
              var ctx = canvas.getContext('2d');
              if (!ctx) return { hasCanvas: true, readable: false };
              // 采样5个点的像素值
              var w = canvas.width, h = canvas.height;
              var samples = [];
              var pts = [
                [Math.floor(w*0.25), Math.floor(h*0.25)],
                [Math.floor(w*0.5), Math.floor(h*0.5)],
                [Math.floor(w*0.75), Math.floor(h*0.25)],
                [Math.floor(w*0.25), Math.floor(h*0.75)],
                [Math.floor(w*0.75), Math.floor(h*0.75)]
              ];
              for (var pi = 0; pi < pts.length; pi++) {
                var d = ctx.getImageData(pts[pi][0], pts[pi][1], 1, 1).data;
                samples.push(d[0]+','+d[1]+','+d[2]);
              }
              return { hasCanvas: true, readable: true, size: w+'x'+h, samples: samples };
            } catch(e) {
              return { hasCanvas: true, readable: false, error: e.message };
            }
          })()`,
          returnByValue: true
        });
        console.log(`[SS-DIAG] 段${i+1} Canvas像素采样:`, JSON.stringify(canvasCheckRes.result && canvasCheckRes.result.value));
      }

      // 获取当前区域位置（滚动后重新定位）
      const posRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(function(){
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            x: r.left + window.scrollX,
            y: r.top + window.scrollY,
            w: r.width,
            h: r.height
          };
        })()`,
        returnByValue: true
      });
      const pos = posRes.result && posRes.result.value;
      if (!pos) {
        console.warn(`第 ${i+1} 段无法获取位置，跳过`);
        continue;
      }

      // 截图
      console.log(`[SS-DIAG] 段${i+1}: 截图 clip: x=${pos.x}, y=${pos.y}, w=${pos.w}, h=${curH}, scale=1`);
      const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
        format: format,
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: pos.x, y: pos.y, width: pos.w, height: curH, scale: 1 }
      });
      const chunkMime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
      chunks.push({ dataUrl: 'data:' + chunkMime + ';base64,' + res.data, h: curH });
    }

    // 拼接
    if (chunks.length === 0) throw new Error('没有截到任何分段');
    if (chunks.length === 1) return chunks[0].dataUrl;

    // P0：分块拼接（DPR 感知）。超过单画布上限时输出多条带，
    // 画完一条立即编码释放，支持任意高度的区域。
    const physW = Math.round(elW * dpr);
    // 用户提前结束时只拼接已采集的段，避免按完整 totalH 输出大片空白。
    const capturedCssH = chunks.reduce((sum, c) => sum + (c.h || 0), 0);
    const physH = Math.round(capturedCssH * dpr);
    const surface = createTiledSurface(physW, physH, {
      format,
      quality,
      background: format === 'jpeg' ? '#ffffff' : null
    });

    let curY = 0;
    for (const chunk of chunks) {
      const img = await createImageBitmap(await fetch(chunk.dataUrl).then(r => r.blob()));
      surface.drawImageSlice(img, 0, Math.round(curY * dpr), img.height);
      if (typeof img.close === 'function') img.close();
      curY += chunk.h;
    }

    const encoded = await surface.finish();
    if (encoded.dataUrls.length > 1) {
      return {
        __ssTiled: true,
        tiles: encoded.dataUrls,
        width: physW,
        height: physH,
        tileHeights: encoded.plan.tileHeights,
        format
      };
    }
    return encoded.dataUrls[0];
  } finally {
    // 恢复 position（如果有修改过）
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        if (window.__ss_scroll_saved_position !== undefined) {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (el) {
            if (window.__ss_scroll_saved_position) el.style.position = window.__ss_scroll_saved_position;
            else el.style.removeProperty('position');
          }
          delete window.__ss_scroll_saved_position;
        }
      })()`
    });
  }
}

// ══════════════════════════════════════════
// P1：原生滚动容器「可控步进」采集
// 半屏步进 + 滚动/动画静止等待 + 逐段内容校验重采 + 无限加载增长。
// 与手动录屏相比：不依赖用户滚动节奏，不会截到行入场动画的过渡态；
// Canvas / 自绘应用不走此路径。
// ══════════════════════════════════════════

async function readRegionScrollState(tabId, selector) {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      var r = el.getBoundingClientRect();
      return {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        clientWidth: el.clientWidth,
        clientLeft: el.clientLeft,
        clientTop: el.clientTop,
        x: r.left + window.scrollX,
        y: r.top + window.scrollY,
        w: r.width,
        h: r.height
      };
    })()`,
    returnByValue: true
  });
  return res.result && res.result.value;
}

// 等待「滚动到位 + 有限动画结束 + DOM/高度静默」。无限动画（转圈、闪烁）
// 不阻塞；getAnimations 只取子树内有限时长的 running 动画。
async function waitForRegionSettled(tabId, selector, targetTop, options = {}) {
  const minWait = Math.max(0, Number(options.minWait) || 120);
  const quietMs = Math.max(50, Number(options.quietMs) || 160);
  const maxWait = Math.max(minWait + 100, Number(options.maxWait) || 900);
  const expression = `new Promise(function(resolve) {
    var el = document.querySelector(${JSON.stringify(selector)});
    if (!el) { resolve(null); return; }
    var target = ${Number(targetTop)};
    var start = performance.now();
    var lastChange = start;
    var lastTop = el.scrollTop;
    var lastH = el.scrollHeight;
    var obs = null;
    try {
      obs = new MutationObserver(function(){ lastChange = performance.now(); });
      obs.observe(el, { childList: true, subtree: true });
    } catch (e) { obs = null; }
    function pendingImages() {
      var imgs = el.querySelectorAll ? el.querySelectorAll('img') : [];
      for (var i = 0; i < imgs.length; i++) { if (!imgs[i].complete) return true; }
      return false;
    }
    function runningAnimations() {
      if (!el.getAnimations) return 0;
      try {
        return el.getAnimations({ subtree: true }).filter(function(a) {
          if (!a || a.playState !== 'running') return false;
          try {
            var t = a.effect && a.effect.getTiming ? a.effect.getTiming() : null;
            if (t) {
              if (t.iterations === Infinity) return false;
              if (t.duration > 5000) return false;
            }
          } catch (e) {}
          return true;
        }).length;
      } catch (e) { return 0; }
    }
    function tick() {
      var now = performance.now();
      var top = el.scrollTop, h = el.scrollHeight;
      if (top !== lastTop || h !== lastH) { lastTop = top; lastH = h; lastChange = now; }
      var arrived = Math.abs(top - target) <= 2;
      var anims = runningAnimations();
      var quiet = (now - lastChange >= ${quietMs}) && !pendingImages() && anims === 0;
      if (now - start >= ${maxWait} || (now - start >= ${minWait} && arrived && quiet)) {
        if (obs) { try { obs.disconnect(); } catch (e) {} }
        resolve({ scrollTop: top, scrollHeight: h, clientHeight: el.clientHeight, animations: anims, elapsed: Math.round(now - start) });
        return;
      }
      setTimeout(tick, 40);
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

async function setRegionScrollTop(tabId, selector, top) {
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){var el=document.querySelector(${JSON.stringify(selector)});if(el)el.scrollTop=${Math.max(0, Math.round(top))};})()`
  });
}

const CONTROLLED_CAPTURE_VERSION = 'v1.8-overlay-margin';

// 裁掉最后一段底部的纯留白：从下往上找最后一行有深色内容的像素，
// 保留该行 + MARGIN。用于列表底部 padding / “已经到底了”之后的空白。
async function trimChunkBottomBlank(chunk, format, quality) {
  const width = chunk.width, height = chunk.height, data = chunk.pixelData;
  if (!data || width <= 0 || height <= 0) return chunk;
  const MARGIN = 10;
  const maxScan = Math.min(height, 600);
  let lastContent = -1;
  for (let y = height - 1; y >= height - maxScan; y--) {
    const base = y * width * 4;
    let dark = 0;
    for (let x = 0; x < width; x += 4) {
      const i = base + x * 4;
      if (data[i] < 200 && data[i + 1] < 200 && data[i + 2] < 200) {
        dark++;
        if (dark >= 3) break;
      }
    }
    if (dark >= 3) { lastContent = y; break; }
  }
  if (lastContent < 0) return chunk;
  const keep = Math.min(height, lastContent + 1 + MARGIN);
  if (height - keep < 24) return chunk;
  try {
    const img = await createImageBitmap(await fetch(chunk.dataUrl).then(r => r.blob()));
    const canvas = new OffscreenCanvas(width, keep);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, width, keep, 0, 0, width, keep);
    if (typeof img.close === 'function') img.close();
    const blob = await canvas.convertToBlob({
      type: format === 'jpeg' ? 'image/jpeg' : 'image/png',
      quality: format === 'jpeg' ? quality / 100 : undefined
    });
    const dataUrl = await blobToDataUrl(blob);
    const pixelData = ctx.getImageData(0, 0, width, keep).data;
    canvas.width = 0; canvas.height = 0;
    console.log(`[SS-DIAG] 底部留白裁剪: ${height} → ${keep}px（裁掉 ${height - keep}px）`);
    return Object.assign({}, chunk, { dataUrl, height: keep, pixelData });
  } catch (_) {
    return chunk;
  }
}

async function captureRegionWithControlledSteps(tabId, selector, format = 'png', quality = 92, isCancelledFn = null) {
  const MAX_SEGS = 400;
  const MAX_CSS_H = 300000;       // 30 万 CSS 像素上限，防止无限流跑飞
  const MIN_ADVANCE = 8;          // 小于此值视为没有前进
  const STEP_RATIO = 0.5;         // 半屏步进，重叠 ≥50%

  let originalBehavior = null;
  let hoverStyleInjected = false;

  // 关闭平滑滚动 + 抑制行 hover，避免动画/高亮进入画面。
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return;
      window.__ss_controlled_saved = {
        behavior: el.style.scrollBehavior,
        rootBehavior: document.documentElement.style.scrollBehavior
      };
      el.style.scrollBehavior = 'auto';
      document.documentElement.style.scrollBehavior = 'auto';
      try {
        var cs = getComputedStyle(el);
        var native = /(auto|scroll|overlay)/.test(cs.overflowY || '');
        var hasCanvas = el.tagName === 'CANVAS' || (el.querySelector && el.querySelector('canvas, iframe, [contenteditable="true"]'));
        if (native && !hasCanvas) {
          var s = document.createElement('style');
          s.setAttribute('data-ss-hover-suppress-cs', '1');
          s.textContent = ${JSON.stringify(selector)} + ' * { pointer-events: none !important; }';
          (document.head || document.documentElement).appendChild(s);
        }
      } catch (e) {}

      // ── fixed 元素抑制 ──
      // position:fixed 的元素不会随容器滚动，步进拼接后会在每段重复出现
      // （悬浮工具条 / 回到顶部按钮 / 固定操作栏等）。用 visibility:hidden
      // 保留布局，并在采集结束后统一恢复；sticky 不整体隐藏（会删除真实内容）。
      try {
        var hid = 0;
        var r0 = el.getBoundingClientRect();
        var x0 = r0.left + (el.clientLeft || 0);
        var y0 = r0.top + (el.clientTop || 0);
        var x1 = x0 + (el.clientWidth || r0.width);
        var y1 = y0 + (el.clientHeight || r0.height);
        var fhStyle = document.createElement('style');
        fhStyle.setAttribute('data-ss-fixed-hide', '1');
        fhStyle.textContent = '[data-ss-fixed-hidden]{visibility:hidden !important}';
        (document.head || document.documentElement).appendChild(fhStyle);
        var nodes = document.body ? document.body.getElementsByTagName('*') : [];
        for (var fi = 0; fi < nodes.length; fi++) {
          var fe = nodes[fi];
          if (fe === el || fe.contains(el)) continue;
          if (fe.hasAttribute('data-ss-controlled-cover')) continue;
          // fixed 元素的 offsetParent 恒为 null，先用它做低成本预筛。
          if (fe.offsetParent !== null) continue;
          var fcs;
          try { fcs = getComputedStyle(fe); } catch (err) { continue; }
          if (fcs.position !== 'fixed') continue;
          if (fcs.display === 'none' || fcs.visibility === 'hidden') continue;
          if (parseFloat(fcs.opacity) === 0) continue;
          var fr = fe.getBoundingClientRect();
          if (fr.width < 2 || fr.height < 2) continue;
          if (fr.right <= x0 + 4 || fr.left >= x1 - 4 ||
              fr.bottom <= y0 + 4 || fr.top >= y1 - 4) continue;
          fe.setAttribute('data-ss-fixed-hidden', '1');
          hid++;
        }
        if (hid) console.log('[SS-DIAG] 可控步进: 抑制 ' + hid + ' 个 fixed 元素');
      } catch (e) {}
    })()`
  });

  // ── 采集遮罩：盖住所选区域，避免用户看到步进滚动/异步清屏造成的闪烁 ──
  // 截图瞬间隐藏遮罩，截图后立刻恢复；用户看到的是稳定的“正在截取”。
  let coverInjected = false;
  try {
    const coverRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        var old = document.querySelector('[data-ss-controlled-cover]');
        if (old) old.remove();
        var r = el.getBoundingClientRect();
        var left = r.left + (el.clientLeft || 0);
        var top = r.top + (el.clientTop || 0);
        var cw = el.clientWidth || r.width;
        var ch = el.clientHeight || r.height;
        var c = document.createElement('div');
        c.setAttribute('data-ss-controlled-cover', '1');
        c.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;' +
          'display:flex;align-items:center;justify-content:center;background:#fafafa;' +
          'color:#666;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
          'left:' + left + 'px;top:' + top + 'px;width:' + cw + 'px;height:' + ch + 'px;';
        c.textContent = 'ScreenShot 正在自动截取，请稍候…';
        document.documentElement.appendChild(c);
        window.__ss_controlled_cover = c;
        return true;
      })()`,
      returnByValue: true
    });
    coverInjected = !!(coverRes && coverRes.result && coverRes.result.value);
  } catch (_) {
    coverInjected = false;
  }

  async function positionCover(state) {
    if (!coverInjected || !state) return;
    const left = state.x + (state.clientLeft || 0);
    const top = state.y + (state.clientTop || 0);
    const w = state.clientWidth || state.w;
    const h = state.clientHeight;
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        var c = document.querySelector('[data-ss-controlled-cover]');
        if (!c) return;
        c.style.left = ${Math.round(left)} + 'px';
        c.style.top = ${Math.round(top)} + 'px';
        c.style.width = ${Math.max(1, Math.round(w))} + 'px';
        c.style.height = ${Math.max(1, Math.round(h))} + 'px';
      })()`
    });
  }

  async function setCoverVisible(visible) {
    if (!coverInjected) return;
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        var c = document.querySelector('[data-ss-controlled-cover]');
        if (c) c.style.visibility = ${visible ? "'visible'" : "'hidden'"};
      })()`
    });
    if (!visible) {
      // 等两帧，确保截图拿到的是隐藏遮罩后的真实画面。
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: 'new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true)})})})',
        awaitPromise: true,
        returnByValue: true
      });
    }
  }

  async function captureWithCoverHidden(clip) {
    await setCoverVisible(false);
    try {
      return await captureRegionFrame(tabId, clip, format);
    } finally {
      await setCoverVisible(true);
    }
  }

  const chunks = [];
  let userStopped = false;
  let headerH = 0;
  let scaleY = 1;
  let stepCss = 0;
  let nextTarget = null;
  let lastHeight = 0;
  let stagnant = 0;
  let scrollFailed = false;

  // ── 回收型流式拼接 ──
  // 每采到一段就立即绘制进输出条带并释放该帧 dataUrl，内存峰值 = 2~3 帧 +
  // 一条输出条带，不再随采集段数线性增长。frameQueue 最多暂存 2 帧：
  // 覆盖带检测需要两对相邻帧才稳定，且最后一帧要先裁底部纯留白再落笔。
  let streamStitcher = null;
  const frameQueue = [];
  let overlayBandMax = 0;
  let overlayBandLogged = false;
  let overlayPairs = 0;

  function ensureStream(width) {
    if (streamStitcher) return streamStitcher;
    // 名义高度上界：scrollHeight 超过 MAX_CSS_H 即停止，物理高度再乘缩放比。
    const maxHeight = Math.ceil((MAX_CSS_H + 8192) * Math.max(1, scaleY)) + 8192;
    streamStitcher = createStreamingStitch({
      width, maxHeight, headerH, format, quality, gapFillMode: 'hint'
    });
    return streamStitcher;
  }

  // 落笔队列：除最后 keepLast 帧外全部推送。覆盖带高度对整段采集是常量，
  // 用已检测到的最大值统一裁剪，避免个别帧检测失败（空白重截/动画）漏裁。
  async function flushFrames(keepLast) {
    while (frameQueue.length > (keepLast ? 1 : 0)) {
      const f = frameQueue.shift();
      if (f.chunk.bottomCrop == null) f.chunk.bottomCrop = overlayBandMax;
      else f.chunk.bottomCrop = Math.max(f.chunk.bottomCrop, overlayBandMax);
      await streamStitcher.push(f.chunk, f.position);
    }
  }

  async function stageFrame(chunk, position) {
    ensureStream(chunk.width);
    frameQueue.push({ chunk, position });
    // 第 3 帧到达时，前两对（0→1、1→2）的覆盖带检测都已可用，再开始落笔，
    // 避免首帧因单次检测失败而漏裁。
    if (frameQueue.length > 2) await flushFrames(true);
  }

  try {
    // 从顶部开始，确保覆盖区域完整内容。
    await setRegionScrollTop(tabId, selector, 0);
    await waitForRegionSettled(tabId, selector, 0, { minWait: 160, quietMs: 180, maxWait: 1000 });

    for (let i = 0; i < MAX_SEGS; i++) {
      if (isCancelledFn ? isCancelledFn() : cancelledSessionId === captureSessionId) {
        throw new Error('截图已取消');
      }

      // 用户在 popup 主控制页点了「完成并拼接」
      if (typeof controlledFinishRequested !== 'undefined' &&
          controlledFinishRequested && chunks.length > 0) {
        userStopped = true;
        console.log(`[SS-DIAG] 用户结束自动步进: 已采集 ${chunks.length} 段`);
        break;
      }

      let state = await readRegionScrollState(tabId, selector);
      if (!state) throw new Error('目标滚动区域已消失');
      await positionCover(state);

      if (i === 0) {
        // 保持调用方已设置的初始位置（通常为 0）；步长保证至少 24px 重叠。
        stepCss = Math.max(48, Math.min(
          Math.floor(state.clientHeight * STEP_RATIO),
          Math.max(48, state.clientHeight - 24)
        ));
        nextTarget = state.scrollTop;
      } else {
        const maxScroll = Math.max(0, state.scrollHeight - state.clientHeight);
        const target = Math.min(
          Math.max(0, nextTarget === null ? state.scrollTop + stepCss : nextTarget),
          Math.max(0, maxScroll)
        );
        await setRegionScrollTop(tabId, selector, target);
        const settled = await waitForRegionSettled(tabId, selector, target, {
          minWait: 120, quietMs: 160, maxWait: 900
        });
        // 静止返回值只有滚动量；几何字段（x/y/w）必须重新读取。
        state = (await readRegionScrollState(tabId, selector)) || settled;
        if (!state) throw new Error('目标滚动区域已消失');
        await positionCover(state);
      }

      const prev = chunks.length ? chunks[chunks.length - 1] : null;
      if (prev && state.scrollTop - prev.scrollTop < MIN_ADVANCE) {
        const bottom = state.scrollTop >= Math.max(0, state.scrollHeight - state.clientHeight) - 2;
        if (bottom) {
          // 已在底部且无法继续前进：正常结束，不触发滚轮回退。
          break;
        }
        // 原生容器 scrollTop 却无法前进：交给上层回退到滚轮策略。
        scrollFailed = true;
        console.warn(`[SS-DIAG] 可控步进: 第${i + 1}段 scrollTop 未前进 ` +
          `(${prev.scrollTop}→${state.scrollTop})，停止自动步进`);
        break;
      }

      try {
        chrome.runtime.sendMessage({
          action: 'screenshotProgress',
          message: `正在自动步进截取第 ${i + 1} 段（已覆盖约 ${Math.round(state.scrollTop)}px）...`
        });
      } catch (_) {}

      // 只截 client 区域：排除边框与右侧滚动条槽。真机日志中滚动条槽是
      // x=clientWidth 之外的纯黑条（15 CSS px），包含进来会污染右侧并影响观感。
      const clip = {
        x: state.x + (state.clientLeft || 0),
        y: state.y + (state.clientTop || 0),
        width: state.clientWidth || state.w,
        height: state.clientHeight
      };
      let chunk = await captureWithCoverHidden(clip);
      // 异步渲染可能截到空白/暗色帧：最多重截两次（底部空白帧除外）。
      const atBottom = state.scrollTop >= Math.max(0, state.scrollHeight - state.clientHeight) - 2;
      if (i > 0 && !atBottom) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const blank = checkFrameBlank(chunk.pixelData, chunk.width, chunk.height, true);
          const dark = checkFrameDark(chunk.pixelData, chunk.width, chunk.height, true);
          if (!(blank.isBlank || dark.isDark)) break;
          // 缩短等待：空白帧多为滚动后的异步清屏，一般 150~400ms 内重绘完成。
          if (attempt === 0) {
            console.log(`[SS-DIAG] 可控步进: 第${i + 1}段空白/暗色帧，重截...`);
          }
          await sleep(150 + attempt * 250);
          const settled = await waitForRegionSettled(tabId, selector, state.scrollTop, {
            minWait: 120, quietMs: 140, maxWait: 550
          });
          if (settled) state = (await readRegionScrollState(tabId, selector)) || settled;
          chunk = await captureWithCoverHidden(clip);
        }
      }

      if (i === 0) {
        scaleY = chunk.height / Math.max(1, state.clientHeight || 1);
        lastHeight = state.scrollHeight;
        const entry = Object.assign(chunk, { scrollTop: state.scrollTop });
        chunks.push(entry);
        await stageFrame(entry, 0);
        nextTarget = state.scrollTop + stepCss;
        continue;
      }

      // ── 逐段校验：内容位移应与 scrollTop 差一致；偏差过大重采一次 ──
      const expected = Math.round((state.scrollTop - prev.scrollTop) * scaleY);
      if (expected >= 8) {
        const match = measureOffset(
          prev.pixelData, prev.width, prev.height,
          chunk.pixelData, chunk.width, chunk.height,
          headerH, expected
        );
        const off = match.valid ? Math.abs(match.offset - expected) : Infinity;
        if (off > 8) {
          // 差异超过半步长：更像是页面布局/列结构在滚动中切换（如表格→宽列表），
          // 不是滚动没到位。重采无意义，按 scrollTop 位置继续。
          if (off > expected * 0.5) {
            console.log(`[SS-DIAG] 可控步进: 第${i + 1}段内容结构变化 ` +
              `(expected=${expected}, measured=${match.offset})，按 scrollTop 位置继续`);
          } else {
            console.warn(`[SS-DIAG] 可控步进: 第${i + 1}段校验偏差 ${off}px ` +
              `(expected=${expected}, measured=${match.offset})，重采一次`);
            await setRegionScrollTop(tabId, selector, state.scrollTop);
            const settled = await waitForRegionSettled(tabId, selector, state.scrollTop, {
              minWait: 220, quietMs: 200, maxWait: 1100
            });
            if (settled) state = (await readRegionScrollState(tabId, selector)) || settled;
            chunk = await captureWithCoverHidden(clip);
            const again = measureOffset(
              prev.pixelData, prev.width, prev.height,
              chunk.pixelData, chunk.width, chunk.height,
              headerH, expected
            );
            const off2 = again.valid ? Math.abs(again.offset - expected) : Infinity;
            if (off2 > 8) {
              console.warn(`[SS-DIAG] 可控步进: 第${i + 1}段重采仍有 ${off2}px 偏差，继续由接缝校验兜底`);
            }
          }
        }
        // 第二段开始可检测冻结表头（物理像素）
        if (chunks.length === 1) {
          headerH = detectFrozenHeader(
            chunks[0].pixelData, chunks[0].width, chunks[0].height,
            chunk.pixelData, chunk.width, chunk.height
          );
          // 第一帧在第三帧到达时才会真正落笔，这里同步表头高度即可。
          if (streamStitcher) streamStitcher.setHeaderH(headerH);
        }

        // 底部「视口固定」覆盖带（sticky 渐变 / 滚动阴影 / 半透明底栏）：
        // 相邻帧在同一页面内容上本应完全一致，若帧底部一段持续不一致，说明被
        // 固定覆盖层污染。记录高度，拼接时从该帧底部裁掉，避免每个接缝重复。
        // 不依赖 measureOffset 的结果：周期内容下它可能测不准，但「底部局部
        // 不一致 + 其上方完全一致」本身就是覆盖带的判据。
        {
          const overlayBand = detectBottomOverlayBand(
            prev.pixelData, prev.width, prev.height,
            chunk.pixelData, chunk.width, chunk.height,
            expected
          );
          // 安全边距：低 alpha / 贴边极近的渐变可能检测不到，但拼接后仍会形成
          // 可见台阶。无论检测结果如何，每帧底部至少裁掉一段安全边距，严格小于
          // 重叠区，缺失内容由下一帧中部补齐——这是「无拼接痕迹」的兜底。
          const floorBand = computeBottomSafetyMargin(prev.height, expected);
          overlayBandMax = Math.max(overlayBandMax, overlayBand, floorBand);
          overlayPairs++;
          if (overlayPairs <= 6 || (overlayBand > 0 && !overlayBandLogged)) {
            if (overlayBand > 0) overlayBandLogged = true;
            console.log(`[SS-DIAG] 覆盖带检测 帧${i}: ${overlayBand}px ` +
              `(安全边距 ${floorBand}px, 累计 ${overlayBandMax}px)`);
          }
        }
      }

      const entry = Object.assign(chunk, { scrollTop: state.scrollTop });
      chunks.push(entry);
      await stageFrame(entry, Math.max(0, Math.round((state.scrollTop - chunks[0].scrollTop) * scaleY)));
      // 内存纪律：只保留最后一帧 pixelData 供下一段校验；更早帧用完即释放。
      if (chunks.length >= 2) chunks[chunks.length - 2].pixelData = null;

      // ── 底部 / 无限加载判断 ──
      const maxScroll = Math.max(0, state.scrollHeight - state.clientHeight);
      const reachedBottom = state.scrollTop >= maxScroll - 2;
      const grew = state.scrollHeight > lastHeight + 4;
      lastHeight = state.scrollHeight;
      if (state.scrollHeight > MAX_CSS_H) {
        console.warn(`[SS-DIAG] 可控步进: 内容高度超过 ${MAX_CSS_H}px，停止采集`);
        break;
      }
      if (reachedBottom) {
        stagnant = grew ? 0 : stagnant + 1;
        if (stagnant >= 2) break;
        // 内容还在增长：继续向新的底部推进
        nextTarget = state.scrollTop + stepCss;
      } else {
        nextTarget = state.scrollTop + stepCss;
      }
    }

    // 收尾前再读一次用户操作，避免恰好在最后一步点击被循环边界吞掉。
    if (!userStopped && typeof controlledFinishRequested !== 'undefined' && controlledFinishRequested) {
      userStopped = true;
      console.log(`[SS-DIAG] 用户结束自动步进: 已采集 ${chunks.length} 段`);
    }
  } finally {
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(function(){
          var s = window.__ss_controlled_saved;
          var el = document.querySelector(${JSON.stringify(selector)});
          if (el && s) {
            if (s.behavior) el.style.scrollBehavior = s.behavior;
            else el.style.removeProperty('scroll-behavior');
            if (s.rootBehavior) document.documentElement.style.scrollBehavior = s.rootBehavior;
            else document.documentElement.style.removeProperty('scroll-behavior');
          }
          delete window.__ss_controlled_saved;
          document.querySelectorAll('style[data-ss-hover-suppress-cs]').forEach(function(n){ n.remove(); });
          document.querySelectorAll('[data-ss-fixed-hidden]').forEach(function(n){ n.removeAttribute('data-ss-fixed-hidden'); });
          document.querySelectorAll('style[data-ss-fixed-hide]').forEach(function(n){ n.remove(); });
          document.querySelectorAll('[data-ss-controlled-cover]').forEach(function(n){ n.remove(); });
          window.__ss_controlled_cover = null;
        })()`
      });
    } catch (_) {}
  }

  if (chunks.length === 0) throw new Error('可控步进未截到任何画面');
  if (scrollFailed) {
    const err = new Error('可控步进无法推进 scrollTop，回退滚轮策略');
    err.code = 'CONTROLLED_SCROLL_FAILED';
    throw err;
  }

  // 最后一段通常在列表底部：先裁掉纯留白再落笔（只影响输出尾部）。
  if (frameQueue.length) {
    const last = frameQueue[frameQueue.length - 1];
    const trimmed = await trimChunkBottomBlank(last.chunk, format, quality);
    Object.assign(last.chunk, {
      height: trimmed.height, dataUrl: trimmed.dataUrl, pixelData: trimmed.pixelData
    });
  }

  console.log(`[SS-DIAG] 可控步进采集完成: ${chunks.length} 段, ` +
    `step=${stepCss}px, scaleY=${scaleY.toFixed(3)}, headerH=${headerH}px, ` +
    `controlled=${CONTROLLED_CAPTURE_VERSION}`);

  if (chunks.length === 1) {
    // 单段无需拼接，直接返回（避免二次编码损失）。
    const single = frameQueue.length ? frameQueue[0].chunk.dataUrl : chunks[0].dataUrl;
    for (const c of chunks) c.pixelData = null;
    return single;
  }

  for (const c of chunks) c.pixelData = null;
  try {
    chrome.runtime.sendMessage({ action: 'screenshotProgress', message: '正在拼接长图，请稍候…' });
  } catch (_) {}
  // 除最后一帧外全部落笔（统一按覆盖带裁剪）；最后一帧不再额外裁——
  // 底部留白裁剪已经会吃掉列表末尾空白区，若正文延伸到视口底部，
  // 强行再裁会切掉真实内容。此时覆盖带只会在成图最底部出现一次。
  await flushFrames(true);
  const lastFrame = frameQueue.shift();
  if (lastFrame) {
    lastFrame.chunk.bottomCrop = 0;
    await streamStitcher.push(lastFrame.chunk, lastFrame.position);
  }
  return await streamStitcher.finish();
}

// ══════════════════════════════════════════
// 截取指定可滚动区域（逐段拼接）
// ══════════════════════════════════════════
async function captureRegionScreenshot(tabId, selector, scrollRounds = 0, format = 'png', quality = 92) {
  if (isCapturing) throw new Error('正在截图，请等待当前截图完成');
  isCapturing = true;
  const sessionId = ++captureSessionId;
  if (typeof controlledFinishRequested !== 'undefined') controlledFinishRequested = false;
  const isCancelled = () => cancelledSessionId === sessionId;

  try {
    await ensureDebuggerAttached(tabId);
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');

      const dprRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: 'window.devicePixelRatio', returnByValue: true
      });
      const dpr = (dprRes.result && dprRes.result.value) || 1;

      // ── Canvas 自动转换到可滚动父容器 ──
      // 在线文档（钉钉/腾讯文档/飞书等）的 Canvas 自身不可滚动（scrollH ≈ clientH），
      // 真正的滚动在父容器 div 上。此处自动向上查找可滚动父容器，
      // 用父容器的 selector 替代 Canvas 本身，后续所有操作都使用 effectiveSelector。
      let effectiveSelector = selector;
      {
        const tagRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `(function(){
            var el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return { tag: 'unknown', scrollH: 0, clientH: 0 };
            return {
              tag: el.tagName.toLowerCase(),
              scrollH: el.scrollHeight,
              clientH: el.clientHeight,
              offsetW: el.offsetWidth,
              offsetH: el.offsetHeight,
              rectW: el.getBoundingClientRect().width,
              rectH: el.getBoundingClientRect().height
            };
          })()`,
          returnByValue: true
        });
        const tagInfo = tagRes.result && tagRes.result.value;
        console.log('[SS-DIAG] Canvas 检测:', JSON.stringify(tagInfo), '原始selector:', selector);

        if (tagInfo && tagInfo.tag === 'canvas' && tagInfo.scrollH <= tagInfo.clientH + 5) {
          // Canvas 不可滚动，向上查找可滚动父容器
          const parentRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: `(function(){
              var el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return { found: false };
              var parent = el.parentElement;
              var candidates = [];
              while (parent && parent !== document.documentElement) {
                var pCS = window.getComputedStyle(parent);
                var pOvY = pCS.overflowY || pCS.overflow;
                var pOvX = pCS.overflowX || pCS.overflow;
                var canScrollY = (pOvY === 'auto' || pOvY === 'scroll' || pOvY === 'overlay') &&
                                 (parent.scrollHeight - parent.clientHeight > 5);
                var canScrollX = (pOvX === 'auto' || pOvX === 'scroll' || pOvX === 'overlay') &&
                                 (parent.scrollWidth - parent.clientWidth > 5);
                // overflow:hidden 但 JS 可滚动（钉钉文档场景）
                var hiddenScrollY = pOvY === 'hidden' && parent.scrollHeight > 0 && parent.clientHeight > 0 &&
                                    (parent.scrollHeight - parent.clientHeight) > 10;
                var hiddenScrollX = pOvX === 'hidden' && parent.scrollWidth > 0 && parent.clientWidth > 0 &&
                                    (parent.scrollWidth - parent.clientWidth) > 10;
                candidates.push({
                  tag: parent.tagName.toLowerCase(),
                  id: parent.id || '',
                  cls: (parent.className && typeof parent.className === 'string') ? parent.className.slice(0, 60) : '',
                  overflowY: pOvY,
                  overflowX: pOvX,
                  scrollH: parent.scrollHeight,
                  clientH: parent.clientHeight,
                  canScrollY: canScrollY,
                  canScrollX: canScrollX,
                  hiddenScrollY: hiddenScrollY,
                  hiddenScrollX: hiddenScrollX
                });
                if (canScrollY || canScrollX || hiddenScrollY || hiddenScrollX) {
                  var sel = (function() {
                    if (parent.id) return '#' + CSS.escape(parent.id);
                    if (parent.className && typeof parent.className === 'string') {
                      var classes = parent.className.trim().split(/\\s+/).filter(function(c) { return c.length > 2; });
                      for (var ci = 0; ci < classes.length; ci++) {
                        var s = parent.tagName.toLowerCase() + '.' + CSS.escape(classes[ci]);
                        if (document.querySelectorAll(s).length === 1) return s;
                      }
                    }
                    var path = [];
                    var cur = parent;
                    while (cur && cur !== document.documentElement) {
                      var tag = cur.tagName.toLowerCase();
                      var idx = 1;
                      var sib = cur.previousElementSibling;
                      while (sib) { if (sib.tagName.toLowerCase() === tag) idx++; sib = sib.previousElementSibling; }
                      path.unshift(tag + ':nth-of-type(' + idx + ')');
                      cur = cur.parentElement;
                    }
                    return path.join(' > ');
                  })();
                  return { found: true, selector: sel, info: candidates[candidates.length - 1], allCandidates: candidates };
                }
                parent = parent.parentElement;
              }
              return { found: false, allCandidates: candidates };
            })()`,
            returnByValue: true
          });
          const parentResult = parentRes.result && parentRes.result.value;
          console.log('[SS-DIAG] 父容器查找结果:', JSON.stringify(parentResult, null, 2));
          const parentSelector = parentResult && parentResult.found && parentResult.selector;
          if (parentSelector && typeof parentSelector === 'string') {
            effectiveSelector = parentSelector;
            console.log('[SS-DIAG] effectiveSelector 已切换为:', effectiveSelector);
          } else {
            console.log('[SS-DIAG] 未找到可滚动父容器，继续使用原始 Canvas selector');
          }
        }
      }

      // ── 虚拟滚动 Canvas 检测 ──
      // 必须在预加载前检测：虚拟列表不响应 scrollTop，额外预加载既无效，
      // 又会让用户看到“选择 N 轮却滚动远超 N 次”的现象。
      let isVirtualScrollCanvas = false;
      {
        const vcRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `(function(){
            var el = document.querySelector(${JSON.stringify(effectiveSelector)});
            if (!el) return { isVirtual: false };
            var tag = el.tagName.toLowerCase();
            function hasCanvasRecursive(node) {
              if (node.tagName.toLowerCase() === 'canvas' || node.querySelector('canvas')) return true;
              var all = node.querySelectorAll('*');
              for (var i = 0; i < all.length; i++) {
                if (all[i].shadowRoot && all[i].shadowRoot.querySelector('canvas')) return true;
              }
              return false;
            }
            var hasCanvas = hasCanvasRecursive(el);
            var cs = window.getComputedStyle(el);
            var overflowY = cs.overflowY || cs.overflow;
            var isVirtual = hasCanvas && (overflowY === 'clip' || overflowY === 'hidden' || overflowY === 'visible');
            return { isVirtual: isVirtual, tag: tag, hasCanvas: hasCanvas, overflowY: overflowY, scrollH: el.scrollHeight, clientH: el.clientHeight };
          })()`,
          returnByValue: true
        });
        const vc = vcRes.result && vcRes.result.value;
        isVirtualScrollCanvas = vc && vc.isVirtual;
        if (isVirtualScrollCanvas) {
          console.log('[SS-DIAG] 检测到虚拟滚动 Canvas:', JSON.stringify(vc));
        }
      }

      // ── 原生无限滚动区域：额外预加载 ──
      // 虚拟 Canvas 区域跳过此阶段，由 captureCanvasVirtualScroll 直接按轮次截图。
      if (scrollRounds > 0 && !isVirtualScrollCanvas) {
        for (let r = 0; r < scrollRounds; r++) {
          if (isCancelled()) throw new Error('截图已取消');
          try { chrome.runtime.sendMessage({ action: 'screenshotProgress', message: `正在加载区域第 ${r + 1}/${scrollRounds} 轮...` }); } catch (_) {}
          await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: `(function(){var el=document.querySelector(${JSON.stringify(effectiveSelector)});if(el)el.scrollTop=el.scrollHeight})()`
          });
          await sleep(1000);
          await waitImagesLoad(tabId, 1500);
        }
        await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `(function(){var el=document.querySelector(${JSON.stringify(effectiveSelector)});if(el)el.scrollTop=0})()`
        });
        await sleep(300);
      }

      // ── 获取区域尺寸和位置 ──
      const rectRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(function(){
          var el=document.querySelector(${JSON.stringify(effectiveSelector)});
          if(!el) return null;
          var r=el.getBoundingClientRect();
          // 绝对坐标 = 视口坐标 + 页面滚动
          return {
            x: r.left + window.scrollX,
            y: r.top  + window.scrollY,
            w: r.width,
            h: r.height,
            scrollH: el.scrollHeight,
            clientH: el.clientHeight,
            clientW: el.clientWidth,
            overflowY: window.getComputedStyle(el).overflowY,
            overflowX: window.getComputedStyle(el).overflowX,
            scrollTop: el.scrollTop,
            scrollLeft: el.scrollLeft
          };
        })()`,
        returnByValue: true
      });
      const elInfo = rectRes.result && rectRes.result.value;
      if (!elInfo) throw new Error('无法找到目标区域: ' + effectiveSelector);
      console.log('[SS-DIAG] 区域信息:', JSON.stringify({
        selector: effectiveSelector,
        x: elInfo.x, y: elInfo.y, w: elInfo.w, h: elInfo.h,
        scrollH: elInfo.scrollH, clientH: elInfo.clientH, clientW: elInfo.clientW,
        overflowY: elInfo.overflowY, overflowX: elInfo.overflowX,
        scrollTop: elInfo.scrollTop, scrollLeft: elInfo.scrollLeft
      }));

      let { x: elX, y: elY, w: elW, h: elH, scrollH, clientH, clientW } = elInfo;
      // 保底：确保高度有效
      if (!clientH || clientH <= 0) clientH = elH || 100;
      if (!scrollH || scrollH <= 0) scrollH = clientH;

      // 保存原始滚动位置
      const origScrollRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(function(){var el=document.querySelector(${JSON.stringify(effectiveSelector)});if(!el)return null;return{top:el.scrollTop,left:el.scrollLeft}})()`,
        returnByValue: true
      });
      const origScroll = (origScrollRes.result && origScrollRes.result.value) || { top: 0, left: 0 };

      // ── 获取页面总宽，以设置 override ──
      const lm = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
      const cs = lm.cssContentSize || lm.contentSize;
      const pageW = Math.ceil(cs.width);

      const MAX_PHYSICAL_H = 16000;
      const maxSegCssH = Math.floor(MAX_PHYSICAL_H / dpr);

      let dataUrl;

      try {
        if (scrollH <= clientH + 2 && !isVirtualScrollCanvas) {
          // ── 区域不需要滚动，直接一次截完 ──
          console.log('[SS-DIAG] scrollH <= clientH，走直接截图路径');
          await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
            width: pageW, height: Math.ceil(elY + clientH + 50),
            deviceScaleFactor: dpr, mobile: false
          });
          await sleep(200);
          // 确保目标区域在视口内可见（视口大小变化后元素可能未渲染）
          await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: `(function(){
              const el = document.querySelector(${JSON.stringify(effectiveSelector)});
              if (el) el.scrollIntoView({ block: 'start' });
            })()`
          });
          await sleep(200);
          // 重新获取坐标（scrollIntoView 可能改变了 window.scrollX/Y）
          const reRect = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: `(function(){
              const el = document.querySelector(${JSON.stringify(effectiveSelector)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height };
            })()`,
            returnByValue: true
          });
          const reInfo = reRect.result && reRect.result.value;
          if (reInfo) { elX = reInfo.x; elY = reInfo.y; elW = reInfo.w; clientH = reInfo.h || clientH; }
          const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
            format: format, fromSurface: true, captureBeyondViewport: true,
            clip: { x: elX, y: elY, width: elW, height: clientH, scale: 1 }
          });
          const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
          dataUrl = 'data:' + mime + ';base64,' + res.data;

        } else {
          // ── 区域需要滚动，根据元素类型选择策略 ──
          // 检测元素类型：Canvas 或复杂表格类元素（如钉钉）使用逐段滚动策略
          const typeRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: `(function(){
              const el = document.querySelector(${JSON.stringify(effectiveSelector)});
              if (!el) return { type: 'unknown' };
              // 检测是否是 Canvas 或包含 Canvas（递归检查 shadow DOM）
              function hasCanvasRecursive(node) {
                if (node.tagName.toLowerCase() === 'canvas') return true;
                if (node.querySelector('canvas')) return true;
                const allEls = node.querySelectorAll('*');
                for (var cei = 0; cei < allEls.length; cei++) {
                  if (allEls[cei].shadowRoot && allEls[cei].shadowRoot.querySelector('canvas')) return true;
                }
                return false;
              }
              const hasCanvas = hasCanvasRecursive(el);
              // 检测是否是钉钉类复杂应用（使用 Shadow DOM 或特殊结构）
              const isDingTalk = el.shadowRoot || el.className.includes('ding') || el.id.includes('ding');
              // 检测是否是原生可滚动 div
              const cs = window.getComputedStyle(el);
              const isNativeScroll = cs.overflow === 'auto' || cs.overflow === 'scroll' ||
                                    cs.overflowY === 'auto' || cs.overflowY === 'scroll';
              // 检测元素或其祖先是否有 position:sticky/fixed（展开策略会导致布局崩溃）
              const isStickyOrFixed = cs.position === 'sticky' || cs.position === 'fixed';
              // 检测是否有 CSS height 约束（如 flex 子元素的固定高度）——展开可能破坏布局
              const hasCSSHeight = cs.height && cs.height !== 'auto' && el.style.height === '';
              return {
                type: hasCanvas ? 'canvas' : (isDingTalk ? 'dingtalk' : (isNativeScroll ? 'native' : 'other')),
                hasCanvas: hasCanvas,
                isNativeScroll: isNativeScroll,
                isStickyOrFixed: isStickyOrFixed,
                hasCSSHeight: hasCSSHeight,
                scrollH: el.scrollHeight,
                clientH: el.clientHeight
              };
            })()`,
            returnByValue: true
          });
          const elType = typeRes.result && typeRes.result.value || { type: 'other' };
          console.log('[SS-DIAG] 元素类型检测:', JSON.stringify(elType));

          // 策略选择（P1）：
          // 1. 原生滚动容器（无 Canvas）：可控步进 —— 半屏步进 + 动画静止等待
          //    + 逐段校验重采 + 无限加载增长；不会截到行入场动画的过渡态。
          // 2. Canvas / 钉钉类：沿用原有逐段滚动或虚拟滚动策略。
          // 3. 其他：展开策略（含回退）。
          const useControlledNative = elType.isNativeScroll === true &&
            elType.hasCanvas !== true && !isVirtualScrollCanvas;
          const useScrollStrategy = elType.type === 'canvas' || elType.type === 'dingtalk' ||
                                    (scrollRounds > 0);
          console.log('[SS-DIAG] 策略选择:',
            useControlledNative ? '原生可控步进' : (useScrollStrategy ? '逐段滚动' : '展开(含回退)'),
            'scrollRounds=', scrollRounds);

          if (useControlledNative) {
            try {
              dataUrl = await captureRegionWithControlledSteps(
                tabId, effectiveSelector, format, quality, isCancelled
              );
            } catch (e) {
              if (e && e.code === 'CONTROLLED_SCROLL_FAILED') {
                console.warn('[SS-DIAG] 原生可控步进失败，回退到滚轮逐段策略');
                dataUrl = await captureRegionWithScrolling(tabId, effectiveSelector, elX, elY, elW, clientH, scrollH, dpr, pageW, format, quality, isCancelled);
              } else {
                throw e;
              }
            }
          } else if (useScrollStrategy) {
            // ── 逐段滚动拼接策略 ──
            if (isVirtualScrollCanvas || (elType.type === 'canvas' && scrollH <= clientH + 5)) {
              // 虚拟滚动 Canvas（如钉钉文档）：scrollH == clientH，没有标准滚动容器
              console.log('[SS-DIAG] 使用虚拟滚动 Canvas 逐帧截图策略');
              dataUrl = await captureCanvasVirtualScroll(tabId, effectiveSelector, elX, elY, elW, clientH, dpr, format, quality, isCancelled, scrollRounds);
            } else {
              dataUrl = await captureRegionWithScrolling(tabId, effectiveSelector, elX, elY, elW, clientH, scrollH, dpr, pageW, format, quality, isCancelled);
            }
          } else {
            // ── 展开策略 ──
            try {
              dataUrl = await captureRegionWithExpansion(tabId, effectiveSelector, elX, elY, elW, clientH, scrollH, dpr, pageW, format, quality);
            } catch (e) {
              // 展开策略无效（如 Canvas/JS 虚拟滚动的在线文档），自动回退到逐段滚动
              if (e.message === 'EXPANSION_INEFFECTIVE') {
                dataUrl = await captureRegionWithScrolling(tabId, effectiveSelector, elX, elY, elW, clientH, scrollH, dpr, pageW, format, quality, isCancelled);
              } else {
                throw e;
              }
            }
          }
        }
      } finally {
        try { await chrome.debugger.sendCommand({ tabId }, 'Emulation.clearDeviceMetricsOverride'); } catch (_) {}
        // 区域滚回原始位置
        try { await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `(function(){var el=document.querySelector(${JSON.stringify(effectiveSelector)});if(el){el.scrollTop=${origScroll.top};el.scrollLeft=${origScroll.left}}})()`
        }); } catch (_) {}
      }

      await safeDetachDebugger(tabId);
      return { dataUrl };

    } catch (e) {
      await safeDetachDebugger(tabId);
      throw e;
    }
  } catch (error) {
    console.error('区域截图失败:', error);
    throw error;
  } finally {
    if (typeof controlledFinishRequested !== 'undefined') controlledFinishRequested = false;
    if (captureSessionId === sessionId) isCapturing = false;
    if (cancelledSessionId === sessionId) cancelledSessionId = null;
  }
}


// dataUrl：单张图片；tiles/meta：P0 超长输出的分块图片与整体尺寸。
// 两种调用方式兼容，旧调用只传 dataUrl 即可。
function injectPreviewOverlay(dataUrl, tiles, meta) {
  const OVERLAY_ID = '__ss_preview_overlay__';

  // 防止重复注入
  if (document.getElementById(OVERLAY_ID)) {
    document.getElementById(OVERLAY_ID).remove();
  }

  /* ── 创建样式 ── */
  const style = document.createElement('style');
  style.id = OVERLAY_ID + '_style';
  style.textContent = `
    #${OVERLAY_ID} {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      background: rgba(0, 0, 0, 0.92);
      display: block;  /* 改为 block，imgWrap 用 absolute 定位 */
      overflow: hidden;
      animation: __ss_fadein 0.22s cubic-bezier(0.16,1,0.3,1);
    }
    @keyframes __ss_fadein {
      from { opacity: 0; transform: scale(0.97); }
      to   { opacity: 1; transform: scale(1); }
    }

    /* ── 工具栏 ── */
    #${OVERLAY_ID} .__ss_toolbar {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 52px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      background: linear-gradient(to bottom, rgba(0,0,0,0.75) 0%, transparent 100%);
      z-index: 10;
      transition: opacity 0.3s ease;
      gap: 10px;
    }
    #${OVERLAY_ID} .__ss_toolbar.__ss_hidden {
      opacity: 0;
      pointer-events: none;
    }

    #${OVERLAY_ID} .__ss_title {
      color: rgba(255,255,255,0.85);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 13px;
      font-weight: 500;
      letter-spacing: 0.02em;
      flex: 1;
    }

    #${OVERLAY_ID} .__ss_zoom_info {
      color: rgba(255,255,255,0.6);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 12px;
      min-width: 48px;
      text-align: center;
    }

    #${OVERLAY_ID} .__ss_btn {
      background: rgba(255,255,255,0.12);
      border: 1px solid rgba(255,255,255,0.18);
      border-radius: 8px;
      color: white;
      cursor: pointer;
      font-size: 13px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-weight: 500;
      padding: 6px 13px;
      transition: background 0.15s, transform 0.15s;
      white-space: nowrap;
      line-height: 1.4;
    }
    #${OVERLAY_ID} .__ss_btn:hover {
      background: rgba(255,255,255,0.22);
      transform: translateY(-1px);
    }
    #${OVERLAY_ID} .__ss_btn.__ss_close_btn {
      background: rgba(255,59,48,0.75);
      border-color: rgba(255,59,48,0.5);
      padding: 6px 12px;
      font-size: 16px;
      line-height: 1;
    }
    #${OVERLAY_ID} .__ss_btn.__ss_close_btn:hover {
      background: rgba(255,59,48,0.95);
    }

    /* ── 图片容器 ── */
    #${OVERLAY_ID} .__ss_img_wrap {
      position: absolute;
      inset: 52px 0 0 0;  /* 顶部留工具栏高度，其余铺满 */
      overflow: auto;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: 16px;
      box-sizing: border-box;
      cursor: grab;
      scrollbar-width: thin;
      scrollbar-color: rgba(255,255,255,0.2) transparent;
    }
    #${OVERLAY_ID} .__ss_img_wrap:active {
      cursor: grabbing;
    }
    #${OVERLAY_ID} .__ss_img_wrap::-webkit-scrollbar { width: 6px; height: 6px; }
    #${OVERLAY_ID} .__ss_img_wrap::-webkit-scrollbar-track { background: transparent; }
    #${OVERLAY_ID} .__ss_img_wrap::-webkit-scrollbar-thumb {
      background: rgba(255,255,255,0.2);
      border-radius: 3px;
    }

    #${OVERLAY_ID} .__ss_img {
      display: block;
      /* width/height 由 JS 直接设置，不用 transform scale */
      flex-shrink: 0;
      border-radius: 6px;
      box-shadow: 0 8px 40px rgba(0,0,0,0.6);
      transition: width 0.25s cubic-bezier(0.16,1,0.3,1), height 0.25s cubic-bezier(0.16,1,0.3,1);
      user-select: none;
      -webkit-user-drag: none;
    }

    /* 分块长图：整张图只有一个圆角/阴影，段与段无缝拼接 */
    #${OVERLAY_ID} .__ss_stack {
      position: relative;
      flex-shrink: 0;
      border-radius: 6px;
      overflow: hidden;
      background: #fff;
      box-shadow: 0 8px 40px rgba(0,0,0,0.6);
      transition: width 0.25s cubic-bezier(0.16,1,0.3,1), height 0.25s cubic-bezier(0.16,1,0.3,1);
    }
    #${OVERLAY_ID} .__ss_stack .__ss_img {
      position: absolute;
      left: 0;
      border-radius: 0;
      box-shadow: none;
      transition: width 0.25s cubic-bezier(0.16,1,0.3,1), height 0.25s cubic-bezier(0.16,1,0.3,1), top 0.25s cubic-bezier(0.16,1,0.3,1);
    }

    /* ── 提示 toast ── */
    #${OVERLAY_ID} .__ss_toast {
      position: absolute;
      bottom: 28px;
      left: 50%;
      transform: translateX(-50%) translateY(10px);
      background: rgba(30,30,30,0.88);
      border: 1px solid rgba(255,255,255,0.12);
      backdrop-filter: blur(12px);
      color: white;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 12px;
      padding: 8px 16px;
      border-radius: 20px;
      white-space: nowrap;
      opacity: 0;
      transition: opacity 0.2s, transform 0.2s;
      pointer-events: none;
    }
    #${OVERLAY_ID} .__ss_toast.__ss_toast_show {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
  `;
  document.head.appendChild(style);

  /* ── 创建弹窗 DOM（使用 DOM API，避免 innerHTML） ── */
  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;

  // 工具栏
  const toolbar = document.createElement('div');
  toolbar.className = '__ss_toolbar';
  toolbar.id = '__ss_toolbar';

  const title = document.createElement('span');
  title.className = '__ss_title';
  title.textContent = '📸 截图预览';

  const zoomInfo = document.createElement('span');
  zoomInfo.className = '__ss_zoom_info';
  zoomInfo.id = '__ss_zoom_info';
  zoomInfo.textContent = '100%';

  const btnZoomOut = document.createElement('button');
  btnZoomOut.className = '__ss_btn';
  btnZoomOut.id = '__ss_zoom_out';
  btnZoomOut.textContent = '－ 缩小';

  const btnReset = document.createElement('button');
  btnReset.className = '__ss_btn';
  btnReset.id = '__ss_zoom_reset';
  btnReset.textContent = '适应';

  const btnZoomIn = document.createElement('button');
  btnZoomIn.className = '__ss_btn';
  btnZoomIn.id = '__ss_zoom_in';
  btnZoomIn.textContent = '＋ 放大';

  const btnClose = document.createElement('button');
  btnClose.className = '__ss_btn __ss_close_btn';
  btnClose.id = '__ss_close';
  btnClose.textContent = '✕';

  toolbar.appendChild(title);
  toolbar.appendChild(zoomInfo);
  toolbar.appendChild(btnZoomOut);
  toolbar.appendChild(btnReset);
  toolbar.appendChild(btnZoomIn);
  toolbar.appendChild(btnClose);

  // 图片容器
  const imgWrap = document.createElement('div');
  imgWrap.className = '__ss_img_wrap';
  imgWrap.id = '__ss_img_wrap';

  const tileList = Array.isArray(tiles) && tiles.length > 0 ? tiles : null;
  const imgEls = [];
  let stackEl = null;
  if (tileList) {
    imgWrap.style.flexDirection = 'column';
    imgWrap.style.alignItems = 'center';
    // 列方向下 justify-content:center 会让超长内容顶部无法滚动到，改为顶部对齐。
    imgWrap.style.justifyContent = 'flex-start';
    title.textContent = `📸 长图预览（${tileList.length} 段）`;
    // 用相对定位容器承载所有段：段间按累计高度定位，避免逐段 Math.round 产生
    // 1px 缝隙或圆角缺口（下载的整图本身是连续的）。
    stackEl = document.createElement('div');
    stackEl.className = '__ss_stack';
    tileList.forEach((src, i) => {
      const im = document.createElement('img');
      im.className = '__ss_img';
      im.dataset.tileIndex = String(i);
      im.src = src;
      im.alt = `截图预览 第 ${i + 1} 段`;
      im.draggable = false;
      stackEl.appendChild(im);
      imgEls.push(im);
    });
    imgWrap.appendChild(stackEl);
  } else {
    const im = document.createElement('img');
    im.className = '__ss_img';
    im.id = '__ss_img';
    im.src = dataUrl;
    im.alt = '截图预览';
    im.draggable = false;
    imgWrap.appendChild(im);
    imgEls.push(im);
  }
  const img = imgEls[0];

  // Toast
  const toast = document.createElement('div');
  toast.className = '__ss_toast';
  toast.id = '__ss_toast';

  overlay.appendChild(toolbar);
  overlay.appendChild(imgWrap);
  overlay.appendChild(toast);

  document.documentElement.appendChild(overlay);

  /* ── 状态 ── */
  let scale = 1;
  let toolbarTimer = null;

  // toolbar, imgWrap, img, zoomInfo, toast 已在上方 DOM 构建时创建，直接使用

  /* ── 整体尺寸：单图取 naturalWidth；分块图优先用 meta，否则累加各段 ── */
  const metaW = meta && Number(meta.width) > 0 ? Number(meta.width) : 0;
  const metaH = meta && Number(meta.height) > 0 ? Number(meta.height) : 0;
  function totalDims() {
    if (!tileList) {
      return {
        w: img.naturalWidth || img.width || 1280,
        h: img.naturalHeight || img.height || 900
      };
    }
    const w = metaW || imgEls[0].naturalWidth || 1280;
    let h = metaH;
    if (!h) h = imgEls.reduce((sum, im) => sum + (im.naturalHeight || 0), 0);
    return { w, h: h || imgEls[0].naturalHeight || 900 };
  }

  /* ── 计算适应缩放：让图片宽/高铺满 imgWrap 容器（留 padding），不限上限 ── */
  function fitScale() {
    const vw = window.innerWidth  - 32;   // 左右各 16px padding
    const vh = window.innerHeight - 52 - 32;  // 工具栏 52px + 上下各 16px padding
    const dims = totalDims();
    // 宽高都适配，取较小比例确保完整显示
    return Math.min(vw / dims.w, vh / dims.h);
  }

  /* ── 应用缩放：直接设置 width/height，滚动区域正确响应 ── */
  function applyScale(s, animate) {
    scale = Math.max(0.05, Math.min(5, s));
    const transition = animate
      ? 'width 0.25s cubic-bezier(0.16,1,0.3,1), height 0.25s cubic-bezier(0.16,1,0.3,1), top 0.25s cubic-bezier(0.16,1,0.3,1)'
      : 'none';
    if (tileList && stackEl) {
      // 分块图：容器尺寸按整体取整，每段用「累计高度 × scale」定位，
      // 段高 = 下一边界 - 上边界，段间不会出现 0.5px 缝隙或重叠。
      const dims = totalDims();
      const wpx = Math.max(1, Math.round(dims.w * scale));
      const hpx = Math.max(1, Math.round(dims.h * scale));
      stackEl.style.transition = transition;
      stackEl.style.width = wpx + 'px';
      stackEl.style.height = hpx + 'px';
      let natAcc = 0;
      let prevTop = 0;
      imgEls.forEach((im, i) => {
        const nh = im.naturalHeight ||
          (meta && meta.tileHeights && meta.tileHeights[i]) ||
          Math.round(dims.h / imgEls.length);
        natAcc += nh;
        const isLast = i === imgEls.length - 1;
        const top = isLast ? hpx : Math.round(natAcc * scale);
        const h = Math.max(1, top - prevTop);
        im.style.transition = transition;
        im.style.top = prevTop + 'px';
        im.style.width = wpx + 'px';
        im.style.height = h + 'px';
        prevTop = top;
      });
    } else {
      imgEls.forEach((im, i) => {
        const nw = im.naturalWidth || metaW || 1280;
        const nh = im.naturalHeight ||
          (meta && meta.tileHeights && meta.tileHeights[i]) || 900;
        im.style.transition = transition;
        im.style.width  = Math.round(nw * scale) + 'px';
        im.style.height = Math.round(nh * scale) + 'px';
        im.style.transform = '';
      });
    }
    zoomInfo.textContent = Math.round(scale * 100) + '%';
  }

  /* ── 图片加载后设初始缩放 ── */
  function initScale() {
    const s = fitScale();
    applyScale(s, false);
    // 滚动到顶部
    imgWrap.scrollTop = 0;
  }

  if (tileList) {
    // 分块图：等所有段都解码完成再计算整体适应比例。
    Promise.all(imgEls.map(im => {
      if (im.complete && im.naturalWidth > 0) return Promise.resolve();
      return new Promise(resolve => {
        im.addEventListener('load', resolve, { once: true });
        im.addEventListener('error', resolve, { once: true });
      });
    })).then(initScale);
  } else if (img.complete && img.naturalWidth > 0) {
    initScale();
  } else {
    img.addEventListener('load', initScale, { once: true });
  }

  /* ── 工具栏自动隐藏 ── */
  function showToolbar() {
    toolbar.classList.remove('__ss_hidden');
    clearTimeout(toolbarTimer);
    toolbarTimer = setTimeout(() => toolbar.classList.add('__ss_hidden'), 2500);
  }
  overlay.addEventListener('mousemove', showToolbar);
  overlay.addEventListener('touchstart', showToolbar, { passive: true });
  showToolbar();

  /* ── Toast ── */
  let toastTimer = null;
  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.add('__ss_toast_show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('__ss_toast_show'), 2000);
  }

  /* ── 缩放按钮 ── */
  btnZoomIn.addEventListener('click', (e) => {
    e.stopPropagation();
    applyScale(scale * 1.25, true);
  });
  btnZoomOut.addEventListener('click', (e) => {
    e.stopPropagation();
    applyScale(scale / 1.25, true);
  });
  btnReset.addEventListener('click', (e) => {
    e.stopPropagation();
    applyScale(fitScale(), true);
    showToast('已适应屏幕');
  });

  /* ── 双击切换：适应 / 100% ── */
  imgWrap.addEventListener('dblclick', () => {
    const fit = fitScale();
    if (Math.abs(scale - fit) < 0.02) {
      applyScale(1, true);
      showToast('100%');
    } else {
      applyScale(fit, true);
      showToast('适应屏幕');
    }
  });

  /* ── 滚轮缩放 ── */
  imgWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? 0.9 : 1.1;
    applyScale(scale * delta, false);
  }, { passive: false });

  /* ── 拖拽滚动（鼠标） ── */
  let isDragging = false, startX = 0, startY = 0, scrollLeft = 0, scrollTop = 0;
  imgWrap.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    isDragging = true;
    startX = e.clientX;
    startY = e.clientY;
    scrollLeft = imgWrap.scrollLeft;
    scrollTop  = imgWrap.scrollTop;
  });
  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    imgWrap.scrollLeft = scrollLeft - (e.clientX - startX);
    imgWrap.scrollTop  = scrollTop  - (e.clientY - startY);
  });
  document.addEventListener('mouseup', () => { isDragging = false; });

  /* ── 关闭 ── */
  function closeOverlay() {
    overlay.style.animation = 'none';
    overlay.style.opacity = '0';
    overlay.style.transform = 'scale(0.97)';
    overlay.style.transition = 'opacity 0.18s ease, transform 0.18s ease';
    setTimeout(() => {
      overlay.remove();
      style.remove();
      document.removeEventListener('keydown', onKeyDown);
    }, 180);
    // 通知 background 重新打开 popup（恢复截图完成状态）
    chrome.runtime.sendMessage({ action: 'restorePopup' });
  }

  btnClose.addEventListener('click', (e) => {
    e.stopPropagation();
    closeOverlay();
  });

  /* 点击背景（非图片、非工具栏）也关闭 */
  imgWrap.addEventListener('click', (e) => {
    if (e.target === imgWrap) closeOverlay();
  });

  /* ── 键盘快捷键 ── */
  function onKeyDown(e) {
    if (!document.getElementById(OVERLAY_ID)) return;
    if (e.key === 'Escape') { closeOverlay(); return; }
    if (e.key === '=' || e.key === '+') { applyScale(scale * 1.25, true); e.preventDefault(); }
    if (e.key === '-')                  { applyScale(scale / 1.25, true); e.preventDefault(); }
    if (e.key === '0')                  { applyScale(fitScale(), true);   e.preventDefault(); }
    if (e.key === '1')                  { applyScale(1, true);            e.preventDefault(); }
  }
  document.addEventListener('keydown', onKeyDown);

  /* ── 阻止弹窗内滚动冒泡到页面 ── */
  overlay.addEventListener('wheel', (e) => e.stopPropagation(), { passive: false });
}
