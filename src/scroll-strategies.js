// ══════════════════════════════════════════
// 辅助：通过 JS WheelEvent 派发滚动（增强版）
// ══════════════════════════════════════════
// 补全所有主流浏览器 WheelEvent 属性，包括 WebKit 遗留的 wheelDelta，
// 并同时尝试正负两个方向（某些框架对 deltaY 符号要求相反）。
// ══════════════════════════════════════════
async function dispatchJsWheelEvent(tabId, selector, deltaY) {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var target = document.querySelector(${JSON.stringify(selector)});
      if (!target) return { ok: false, error: 'element not found' };
      var canvas = target.tagName.toLowerCase() === 'canvas' ? target : target.querySelector('canvas');
      var rect = canvas ? canvas.getBoundingClientRect() : target.getBoundingClientRect();
      var cx = Math.floor(rect.left + rect.width * 0.5);
      var cy = Math.floor(rect.top + rect.height * 0.5);
      var now = Date.now();
      var delta = ${deltaY};

      function buildOpts(dir) {
        var d = dir * delta;
        return {
          deltaX: 0,
          deltaY: d,
          deltaZ: 0,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          wheelDelta: -d * 3,
          wheelDeltaX: 0,
          wheelDeltaY: -d * 3,
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: cx, clientY: cy,
          screenX: cx, screenY: cy,
          pageX: cx + window.scrollX,
          pageY: cy + window.scrollY,
          offsetX: Math.floor(rect.width * 0.5),
          offsetY: Math.floor(rect.height * 0.5),
          movementX: 0, movementY: 0,
          ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
          button: 0, buttons: 0,
          isPrimary: true,
          pointerType: 'mouse',
          timeStamp: now,
          relatedTarget: null
        };
      }

      function sendTo(el, dir) {
        if (!el) return;
        try { el.dispatchEvent(new WheelEvent('wheel', buildOpts(dir))); } catch(e) {}
      }

      // 同时尝试正负两个方向
      [1, -1].forEach(function(dir) {
        // 1. target 元素
        sendTo(target, dir);
        // 2. Canvas 子元素
        if (canvas && canvas !== target) sendTo(canvas, dir);
        // 3. 所有祖先元素
        var el = target;
        while (el) { sendTo(el, dir); el = el.parentElement; }
        // 4. window / document
        sendTo(window, dir);
        sendTo(document, dir);
        // 5. 已知容器
        var known = ['.excel-container','.canvasContainer','.grid-root','.sheet-view','.spreadsheet-view','.surface_editor-wrapper','.editor-zone_grid','.docx-editor-wrapper'];
        known.forEach(function(sel) {
          document.querySelectorAll(sel).forEach(function(node) { sendTo(node, dir); });
        });
      });

      return { ok: true, vpX: cx, vpY: cy };
    })()`,
    returnByValue: true
  });
  const val = res.result && res.result.value;
  if (val && !val.ok) {
    console.log('[SS-DIAG] JS WheelEvent 派发失败:', val.error);
  }
  return val;
}

// ══════════════════════════════════════════
// 辅助：通过 CDP 派发真实鼠标滚轮事件（isTrusted: true）
// ══════════════════════════════════════════
// CDP Input.dispatchMouseEvent 发送的是浏览器原生事件，
// 在某些检查 isTrusted 的应用（如腾讯文档）上比 JS 合成事件更有效。
// 注意：扩展 debugger 中 Input 域可能不可用，此函数会优雅降级。
// ══════════════════════════════════════════
async function dispatchCdpWheelEvent(tabId, vpX, vpY, deltaY) {
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: vpX,
      y: vpY,
      deltaX: 0,
      deltaY: deltaY
    });
    return true;
  } catch (e) {
    console.log('[SS-DIAG] CDP mouseWheel 失败:', e.message);
    return false;
  }
}

// ══════════════════════════════════════════
// 辅助：通过 JS 程序化滚动（scrollTop/scrollBy）
// ══════════════════════════════════════════
// 某些在线文档虽然不响应 WheelEvent，但允许程序化修改 scrollTop/scrollBy。
// 此函数尝试在目标元素及其祖先上设置 scrollTop。
// ══════════════════════════════════════════
async function tryProgrammaticScroll(tabId, selector, deltaY) {
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return;
      // 1. scrollBy
      try { el.scrollBy(0, ${deltaY}); } catch(e) {}
      // 2. scrollTop
      try { el.scrollTop += ${deltaY}; } catch(e) {}
      // 3. 祖先元素（某些文档的滚动容器在父级）
      var p = el.parentElement;
      var depth = 5;
      while (p && depth-- > 0) {
        try {
          if (p.scrollHeight > p.clientHeight + 5) {
            p.scrollTop += ${deltaY};
          }
        } catch(e) {}
        p = p.parentElement;
      }
    })()`,
    returnByValue: true
  });
}

// ══════════════════════════════════════════
// 辅助：通过 CDP 派发键盘滚动事件（PageDown / ArrowDown）
// ══════════════════════════════════════════
// 电子表格编辑器（腾讯文档/金山文档等）通常对键盘事件响应更可靠，
// 即使 isTrusted 检查导致 WheelEvent 失效，键盘事件仍可能触发滚动。
// 先 focus 目标元素再发送 keydown/keyup，确保焦点正确。
// 返回 true = 发送成功（不保证滚动有效）
// ══════════════════════════════════════════
async function dispatchKeyboardScroll(tabId, selector, pageDownCount, arrowDownCount) {
  try {
    // 1. focus 目标元素
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        var el = document.querySelector(${JSON.stringify(selector)});
        if (el) { try { el.focus(); } catch(e) {} }
      })()`,
      returnByValue: true
    });
    await sleep(50);

    // 2. 发送 PageDown
    for (let k = 0; k < pageDownCount; k++) {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34
      });
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34
      });
      await sleep(80);
    }

    // 3. 发送 ArrowDown
    for (let k = 0; k < arrowDownCount; k++) {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40
      });
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40
      });
      await sleep(50);
    }
    return true;
  } catch (e) {
    console.log('[SS-DIAG] CDP 键盘事件失败:', e.message);
    return false;
  }
}

// ══════════════════════════════════════════
// 辅助：获取 Canvas 的视口坐标（用于 CDP 滚轮事件）
// ══════════════════════════════════════════
async function getCanvasViewportCoords(tabId, selector) {
  const vpRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      var canvas = el.tagName.toLowerCase() === 'canvas' ? el : el.querySelector('canvas');
      var rect = canvas ? canvas.getBoundingClientRect() : el.getBoundingClientRect();
      return { x: Math.floor(rect.left + rect.width * 0.5), y: Math.floor(rect.top + rect.height * 0.5) };
    })()`,
    returnByValue: true
  });
  return vpRes.result && vpRes.result.value;
}

// ══════════════════════════════════════════
// 辅助：Touch 拖拽模拟滚动
// ══════════════════════════════════════════
// 移动端优先的 WebApp（包括腾讯文档）可能只响应 touch 事件而非 wheel。
// 模拟手指在 Canvas 中心按下 → 向上拖拽 → 松开的完整手势。
// 向上拖拽（decreasing clientY）= 内容向下滚动。
// ══════════════════════════════════════════
async function dispatchTouchScroll(tabId, selector, distance) {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var target = document.querySelector(${JSON.stringify(selector)});
      if (!target) return { ok: false, error: 'element not found' };
      var canvas = target.tagName.toLowerCase() === 'canvas' ? target : target.querySelector('canvas');
      var el = canvas || target;
      var rect = el.getBoundingClientRect();
      var cx = Math.floor(rect.left + rect.width * 0.5);
      var cy = Math.floor(rect.top + rect.height * 0.5);
      var dist = ${distance};
      var now = Date.now();

      function makeTouch(y) {
        return new Touch({
          identifier: 1,
          target: el,
          clientX: cx, clientY: y,
          screenX: cx, screenY: y,
          pageX: cx + window.scrollX,
          pageY: y + window.scrollY,
          radiusX: 1, radiusY: 1, rotationAngle: 0, force: 1
        });
      }

      var touchList = function(t) { return { length: 1, item: function(i){ return i===0?t:null; }, 0: t }; };

      // touchstart
      var ts = makeTouch(cy);
      el.dispatchEvent(new TouchEvent('touchstart', {
        touches: touchList(ts), targetTouches: touchList(ts), changedTouches: touchList(ts),
        bubbles: true, cancelable: true, composed: true
      }));

      // touchmove（分 5 步平滑拖拽）
      var steps = 5;
      for (var i = 1; i <= steps; i++) {
        var y = cy - Math.round(dist * i / steps);
        var tm = makeTouch(y);
        el.dispatchEvent(new TouchEvent('touchmove', {
          touches: touchList(tm), targetTouches: touchList(tm), changedTouches: touchList(tm),
          bubbles: true, cancelable: true, composed: true
        }));
      }

      // touchend
      var te = makeTouch(cy - dist);
      el.dispatchEvent(new TouchEvent('touchend', {
        touches: touchList(null), targetTouches: touchList(null), changedTouches: touchList(te),
        bubbles: true, cancelable: true, composed: true
      }));

      return { ok: true, startY: cy, endY: cy - dist };
    })()`,
    returnByValue: true
  });
  return res.result && res.result.value;
}

// ══════════════════════════════════════════
// 辅助：Pointer 拖拽模拟滚动
// ══════════════════════════════════════════
// 部分现代 WebApp 使用 Pointer Events（统一鼠标/触摸/笔）。
// 模拟 pointerdown → pointermove ×N → pointerup 的拖拽流程。
// ══════════════════════════════════════════
async function dispatchPointerScroll(tabId, selector, distance) {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var target = document.querySelector(${JSON.stringify(selector)});
      if (!target) return { ok: false, error: 'element not found' };
      var canvas = target.tagName.toLowerCase() === 'canvas' ? target : target.querySelector('canvas');
      var el = canvas || target;
      var rect = el.getBoundingClientRect();
      var cx = Math.floor(rect.left + rect.width * 0.5);
      var cy = Math.floor(rect.top + rect.height * 0.5);
      var dist = ${distance};
      var now = Date.now();

      var base = {
        pointerId: 1, pointerType: 'touch',
        isPrimary: true,
        width: 1, height: 1, pressure: 1, tangentialPressure: 0,
        tiltX: 0, tiltY: 0, twist: 0,
        clientX: cx, clientY: cy,
        screenX: cx, screenY: cy,
        pageX: cx + window.scrollX, pageY: cy + window.scrollY,
        bubbles: true, cancelable: true, composed: true
      };

      function makeEvt(type, y) {
        return new PointerEvent(type, Object.assign({}, base, {
          clientY: y, screenY: y, pageY: y + window.scrollY
        }));
      }

      // pointerdown
      el.dispatchEvent(makeEvt('pointerdown', cy));
      // pointermove
      var steps = 5;
      for (var i = 1; i <= steps; i++) {
        el.dispatchEvent(makeEvt('pointermove', cy - Math.round(dist * i / steps)));
      }
      // pointerup
      el.dispatchEvent(makeEvt('pointerup', cy - dist));

      return { ok: true, startY: cy, endY: cy - dist };
    })()`,
    returnByValue: true
  });
  return res.result && res.result.value;
}

// ══════════════════════════════════════════
// 辅助：探查页面内部滚动 API
// ══════════════════════════════════════════
// 腾讯文档等重度封装应用可能在 window 或 DOM 元素上挂载了内部滚动控制器。
// 此函数枚举常见属性名，寻找可调用或可读写的 scroll/viewport/offset 接口。
// 返回找到的所有候选对象路径和类型。
// ══════════════════════════════════════════
async function probeInternalScrollApi(tabId, selector) {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var found = [];
      var el = document.querySelector(${JSON.stringify(selector)});

      // 1. 在 window 上搜索常见滚动相关全局对象
      var winKeys = ['sheets','spreadsheet','docApp','app','editor','grid','sheet','workbook','viewport','scrollManager','scrollController','viewController'];
      winKeys.forEach(function(k) {
        if (window[k]) {
          var obj = window[k];
          var methods = [];
          try {
            for (var mk in obj) {
              if (typeof obj[mk] === 'function' && /scroll|viewport|offset|pan|translate/i.test(mk)) {
                methods.push(mk);
              }
            }
          } catch(e) {}
          found.push({ scope: 'window', key: k, type: typeof obj, methods: methods.slice(0, 8) });
        }
      });

      // 2. 在目标元素上搜索自定义属性
      if (el) {
        var elKeys = ['__reactFiber','__reactInternalInstance','_reactListeners','_listeners','_events','_handler','_scrollHandler','_controller'];
        elKeys.forEach(function(k) {
          for (var prop in el) {
            if (prop.indexOf(k) !== -1) {
              found.push({ scope: 'element', key: prop, tag: el.tagName.toLowerCase() });
            }
          }
        });
      }

      // 3. 搜索 document / body 上的特殊属性
      var docKeys = ['_reactListeners','_events','__v','__vue','__ngContext'];
      [document, document.body].forEach(function(node) {
        docKeys.forEach(function(k) {
          for (var prop in node) {
            if (prop.indexOf(k) !== -1) {
              found.push({ scope: 'document', key: prop });
            }
          }
        });
      });

      // 4. 搜索特定事件监听（腾讯文档可能在特定元素上监听 wheel）
      var knownSelectors = ['.excel-container','.canvasContainer','.grid-root','.sheet-view','.spreadsheet-view'];
      knownSelectors.forEach(function(sel) {
        var nodes = document.querySelectorAll(sel);
        nodes.forEach(function(node) {
          found.push({ scope: 'knownContainer', selector: sel, tag: node.tagName.toLowerCase() });
        });
      });

      return found;
    })()`,
    returnByValue: true
  });
  return res.result && res.result.value;
}

// ══════════════════════════════════════════
// 辅助：调用内部滚动 API（实验性）
// ══════════════════════════════════════════
// 尝试直接调用页面上已知的内部滚动函数或修改内部状态。
// 对腾讯文档等重度封装应用，这是最后的手段。
// ══════════════════════════════════════════
async function tryInternalScrollApi(tabId, selector, deltaY) {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var el = document.querySelector(${JSON.stringify(selector)});
      var delta = ${deltaY};
      var attempts = [];

      // 1. 尝试 window.sheets / window.spreadsheet 等常见对象的 scroll 方法
      var winTargets = ['sheets','spreadsheet','docApp','app','editor','grid','sheet','workbook'];
      for (var i = 0; i < winTargets.length; i++) {
        var obj = window[winTargets[i]];
        if (!obj) continue;
        var methods = ['scrollBy','scrollTo','scrollY','scrollTop','setScrollTop','setViewport','setOffset','panBy','translateBy'];
        for (var j = 0; j < methods.length; j++) {
          var m = methods[j];
          if (typeof obj[m] === 'function') {
            try { obj[m](0, delta); attempts.push('window.' + winTargets[i] + '.' + m + '(0,' + delta + ')'); } catch(e) {}
          }
        }
      }

      // 2. 尝试触发目标元素上已知的自定义事件
      if (el) {
        // React 合成事件系统：尝试读取并触发 _reactListeners
        try {
          var keys = Object.keys(el);
          for (var k = 0; k < keys.length; k++) {
            if (keys[k].indexOf('__reactEventHandlers') !== -1 || keys[k].indexOf('__reactProps') !== -1) {
              var handlers = el[keys[k]];
              if (handlers && handlers.onWheel) {
                var rect = el.getBoundingClientRect();
                var cx = Math.floor(rect.left + rect.width * 0.5);
                var cy = Math.floor(rect.top + rect.height * 0.5);
                handlers.onWheel({
                  deltaX: 0, deltaY: delta,
                  deltaMode: 0,
                  clientX: cx, clientY: cy,
                  preventDefault: function(){}, stopPropagation: function(){},
                  nativeEvent: { deltaY: delta }
                });
                attempts.push('reactOnWheel');
              }
            }
          }
        } catch(e) {}
      }

      // 3. 尝试修改已知容器的 CSS transform（某些 Canvas 应用用 transform 做视口偏移）
      var known = ['.excel-container','.canvasContainer','.grid-root','.sheet-view','.spreadsheet-view'];
      for (var ki = 0; ki < known.length; ki++) {
        var nodes = document.querySelectorAll(known[ki]);
        for (var ni = 0; ni < nodes.length; ni++) {
          var node = nodes[ni];
          var cs = window.getComputedStyle(node);
          var tf = cs.transform;
          if (tf && tf !== 'none') {
            // 如果当前有 translateY，尝试增加 delta
            try {
              var mat = new DOMMatrix(tf);
              mat.f -= delta; // translateY 减小 = 内容向上移动 = 向下滚动
              node.style.transform = mat.toString();
              attempts.push(known[ki] + '.transform');
            } catch(e) {}
          }
          // 尝试直接修改 marginTop / top
          try {
            var curTop = parseInt(cs.top, 10);
            if (!isNaN(curTop)) {
              node.style.top = (curTop - delta) + 'px';
              attempts.push(known[ki] + '.top');
            }
          } catch(e) {}
        }
      }

      return { ok: true, attempts: attempts };
    })()`,
    returnByValue: true
  });
  return res.result && res.result.value;
}

