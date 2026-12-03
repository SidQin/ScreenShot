// ══════════════════════════════════════════
// 手动滚动区域拼接：通过 CDP 录屏记录用户的滚动过程，
// 结束后把录制帧裁剪到所选区域，再自动去重、对齐并拼成一张长图。
// ══════════════════════════════════════════
let manualCaptureSession = null;

// v1.2.1 深化：录屏由 ~30fps（everyNthFrame=2）提升到 ~60fps（everyNthFrame=1）。
// 原 480 帧在 30fps 下约覆盖 16s，帧率翻倍后同样帧数只覆盖约 8s —— 覆盖时长减半。
// 720 帧（约 12s@60fps）在无限滚动表格（腾讯文档等）上不够用：页面边加载
// 边渲染，repaint 帧持续消耗预算。上调到 1200 帧 / 160MB / 180s（约 20s@60fps），
// 内存风险可控（旧上限 96MB，SW 实测可承载数百 MB 堆）。
const MANUAL_RECORD_MAX_FRAMES = 1200;
const MANUAL_RECORD_MAX_BYTES = 160 * 1024 * 1024;
const MANUAL_RECORD_MAX_MS = 180000;
const MANUAL_STATE_THROTTLE_MS = 250;
// 帧间采样签名长度：用于快速跳过画面几乎相同的录制帧。
const MANUAL_SIGNATURE_SIZE = 1024;
// 采样点中明显变化的占比低于此值才视为同一画面（空白较多的页面不会被误判为重复帧）。
// v1.2.1 深化：0.002 → 0.001，避免 60fps 下丢掉恰好关键的过渡帧；
// 不能设为 0，否则完全相同的静止帧会全部入列导致帧数爆炸。
const MANUAL_DUP_CHANGED_RATIO = 0.001;
// 偏移小于该值视为画面未滚动（例如工具条显示/隐藏产生的帧），不参与拼接。
const MANUAL_MIN_SCROLL_OFFSET = 8;
// 缺口统计阈值（物理像素）：小于此值的缝隙多为取整误差，不值得提示用户重录。
const MANUAL_MIN_GAP_PIXELS = 8;
// 滚动速度告警阈值（CSS 像素/秒），超过后工具条即时提示“滚动过快”。
const MANUAL_FAST_SCROLL_PX_PER_SEC = 3000;
const MANUAL_SPEED_WARN_THROTTLE_MS = 1500;
// ─────────────────────────────────────────────────────────────
// v1.2.1「内容对齐」重构：以下三项已退出主决策路径。
// 旧路线（scrollTop 绝对定位 + 行相位校正 / 灰度行剖面 ±窗口精修）在
// 腾讯文档等 Canvas 虚拟滚动页面上被证明不可信：scrollTop 与自绘内容位移
// 解耦，且任何「规则行距 / 单一 pitch / 行网格相位」假设都不是通解。
// 常量仅为下方已退役的历史辅助函数保留（主路径零调用），不得再参与 d 的决定。
// ─────────────────────────────────────────────────────────────
const MANUAL_REFINE_SPAN = 2;        // 退役（旧 ±2px 精修窗口）
const MANUAL_ALIGN_MAX_WINDOW = 22;   // 退役（旧行距半窗上限）
const MANUAL_ALIGN_CONFIDENCE = 4;    // 退役（旧像素评分门槛）
// 粗匹配候选数 / 稠密校验容差：同样仅供退役辅助函数使用，主路径不调用。
const MANUAL_MATCH_CANDIDATES = 6;
const MANUAL_DENSE_BLOCKS = 96;
const MANUAL_DENSE_MAX_SCORE = 12;

// 内容对齐总时间预算（Service Worker 保护）：主路径读取 content-align.js 的
// ALIGN_CFG.TIME_BUDGET_MS 换算成绝对截止时刻传给内核；超时后整段降级为
// d_est + FAIL 并提示，避免长录制把 SW 卡死。这里只作模块缺失时的兜底值。
const MANUAL_ALIGN_FALLBACK_BUDGET_MS = 15000;

// ── scrollTop 先验探针（P0）──
// 普通 DOM 页面上 scrollTop 是精确的，没必要每帧做全范围搜索（既慢又容易
// 被相似行周期副本带走）。连续若干帧内容对齐达到 HIGH 且与 scrollTop 推算
// 值偏差 ≤ MANUAL_PRIOR_TRUST_DRIFT 时，判定该页 scrollTop 可信，后续帧把
// 搜索窗口收窄到 dEst±MANUAL_PRIOR_WINDOW。
// Canvas 虚拟滚动页的偏差实测 10~14px，永远达不到 HIGH+≤4，因此不会被误判；
// 窗口 12px 小于常见最小行距（~22px 的密集表格），不会把 ±一个行距的
// 周期副本重新纳入；同时是探针阈值 4px 的 3 倍，足以吸收后续微小漂移。
const MANUAL_PRIOR_WINDOW = 12;
const MANUAL_PRIOR_TRUST_DRIFT = 4;
const MANUAL_PRIOR_TRUST_MIN_SAMPLES = 4;
const MANUAL_PRIOR_TRUST_RATIO = 0.75;

const MANUAL_TOOLBAR_WIDTH = 320;
const MANUAL_TOOLBAR_HEIGHT = 170;
const MANUAL_TOOLBAR_MARGIN = 20;

function getManualCapturePublicState(session) {
  if (!session) return { active: false };
  const drift = session.driftStats || {};
  const speed = session.scrollSpeed || {};
  const gaps = session.gapStats || {};
  const align = session.alignStats || {};
  return {
    active: !['done', 'cancelled'].includes(session.state),
    sessionId: session.sessionId,
    tabId: session.tabId,
    selector: session.selector,
    state: session.state,
    frameCount: session.frames ? session.frames.length : 0,
    message: session.message || '',
    // v1.2.1 深化：诊断量对上层可见，便于确认时间回溯是否生效、是否有缺口。
    diagnostics: {
      drift: {
        frames: drift.frames || 0,
        degraded: drift.degraded || 0,
        interpolated: drift.interpolated || 0,
        lastPx: drift.lastPx || 0,
        avgAbsPx: drift.avgAbsPx || 0,
        maxAbsPx: drift.maxAbsPx || 0,
        maxSampleLagMs: Math.round(drift.maxSampleLagMs || 0)
      },
      speed: {
        pxPerSec: Math.round(speed.pxPerSec || 0),
        maxPxPerSec: Math.round(speed.maxPxPerSec || 0),
        tooFast: !!speed.tooFast
      },
      gaps: {
        spans: gaps.spans || 0,
        pixels: gaps.pixels || 0,
        hint: gaps.hint || '',
        anchorCorrections: gaps.anchorCorrections || 0,
        skippedUnverified: gaps.skippedUnverified || 0,
        overlapRedraws: gaps.overlapRedraws || 0
      },
      // v1.2.1 内容对齐：接缝校验来源统计与先验偏差，供真机排查。
      // T01 的 drift / speed / gaps 字段原样保留，未改动。
      align: {
        contentSourced: align.contentSourced || 0,
        contentUnverifiedSourced: align.contentUnverifiedSourced || 0,
        unverifiedSeams: align.unverifiedSeams || 0,
        alignFailed: align.alignFailed || 0,
        usedDEstCount: align.usedDEstCount || 0,
        alignReasons: align.alignReasons || {},
        avgNcc: Math.round((align.avgNcc || 0) * 1000) / 1000,
        maxPriorDrift: Math.round(align.maxPriorDrift || 0),
        avgMargin: Math.round((align.avgMargin || 0) * 1000) / 1000,
        hardPrior: !!align.hardPrior,
        hardPriorSamples: align.hardPriorSamples || 0,
        hardPriorGood: align.hardPriorGood || 0
      }
    }
  };
}

function sendManualCaptureState(session, message) {
  if (typeof message === 'string') session.message = message;
  try {
    chrome.tabs.sendMessage(session.tabId, {
      action: 'manualCaptureState',
      sessionId: session.sessionId,
      ...getManualCapturePublicState(session)
    }, () => void chrome.runtime.lastError);
  } catch (_) {}
}

async function readManualRegionGeometry(session) {
  const res = await chrome.debugger.sendCommand({ tabId: session.tabId }, 'Runtime.evaluate', {
    expression: `(function(){
      var el = document.querySelector(${JSON.stringify(session.selector)});
      if (!el) return null;
      var r = el.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        dpr: window.devicePixelRatio || 1
      };
    })()`,
    returnByValue: true
  });
  const geometry = res.result && res.result.value;
  if (!geometry || geometry.width < 2 || geometry.height < 2) {
    throw new Error('找不到所选区域或区域当前不可见，请重新选择');
  }
  return geometry;
}

// 工具条会出现在录制画面里，因此优先放到与所选区域重叠最小的角落。
function chooseManualToolbarLayout(geometry) {
  const vpW = Number(geometry.viewportWidth) || 0;
  const vpH = Number(geometry.viewportHeight) || 0;
  if (!vpW || !vpH) return { corner: 'bottom-right', overlaps: false };

  const w = MANUAL_TOOLBAR_WIDTH;
  const h = MANUAL_TOOLBAR_HEIGHT;
  const m = MANUAL_TOOLBAR_MARGIN;
  const corners = [
    { corner: 'bottom-right', left: vpW - w - m, top: vpH - h - m },
    { corner: 'bottom-left', left: m, top: vpH - h - m },
    { corner: 'top-right', left: vpW - w - m, top: m },
    { corner: 'top-left', left: m, top: m }
  ];

  let best = corners[0];
  let bestOverlap = Infinity;
  for (const item of corners) {
    const overlapW = Math.max(0,
      Math.min(item.left + w, geometry.left + geometry.width) - Math.max(item.left, geometry.left));
    const overlapH = Math.max(0,
      Math.min(item.top + h, geometry.top + geometry.height) - Math.max(item.top, geometry.top));
    const overlap = overlapW * overlapH;
    if (overlap < bestOverlap) {
      bestOverlap = overlap;
      best = item;
    }
  }
  return { corner: best.corner, overlaps: bestOverlap > 0 };
}

async function startManualScreencast(session) {
  const geometry = session.geometry;
  const dpr = Math.min(Math.max(Number(geometry.dpr) || 1, 1), 2);
  const maxWidth = Math.max(320, Math.round(Math.min(1920, geometry.viewportWidth * dpr)));
  const maxHeight = Math.max(240, Math.round(Math.min(1920, geometry.viewportHeight * dpr)));
  await chrome.debugger.sendCommand({ tabId: session.tabId }, 'Page.startScreencast', {
    format: 'jpeg',
    // v1.2.1 深化：quality 75→60，用一档画质换约 60fps 的带宽预算；
    // 裁剪后还会以 0.92 重新编码，最终成图质量不会明显下降。
    quality: 60,
    maxWidth,
    maxHeight,
    // v1.2.1 深化：everyNthFrame 2→1（约 60fps）。帧越密，相邻帧跨度越小，
    // 快速滚动时越不容易出现“中间内容从未被采集到”的真缺口。
    // 代价：同样帧数下覆盖时长减半（见 MANUAL_RECORD_MAX_FRAMES 注释）。
    everyNthFrame: 1
  });
}

async function stopManualScreencast(session) {
  if (!session || session.screencastStopped) return;
  session.screencastStopped = true;
  try {
    await chrome.debugger.sendCommand({ tabId: session.tabId }, 'Page.stopScreencast');
  } catch (_) {}
}

function markManualRecordingFull(session, message) {
  if (session.state !== 'recording') return;
  session.state = 'recordingFull';
  session.message = message;
  sendManualCaptureState(session, message);
  stopManualScreencast(session).catch(() => {});
}

// 更新帧级滞后诊断：drift = “帧到达时才读到的当前 scrollTop” - “按帧时刻回溯的 scrollTop”。
// 它量化旧实现的时间差 δ 会造成多少像素误差；时间回溯生效后应显著小于 ±20px。
function updateManualDriftStats(session, frame, res) {
  const st = session.driftStats;
  st.frames++;
  if (res.degraded) st.degraded++;
  if (res.interpolated) st.interpolated++;
  const drift = Number(frame.drift);
  if (Number.isFinite(drift)) {
    const abs = Math.abs(drift);
    st.lastPx = drift;
    st.sumAbsPx += abs;
    st.maxAbsPx = Math.max(st.maxAbsPx, abs);
    st.avgAbsPx = st.sumAbsPx / st.frames;
  }
  const lag = Number(frame.sampleLagMs);
  if (Number.isFinite(lag)) st.maxSampleLagMs = Math.max(st.maxSampleLagMs, lag);
}

// 根据相邻帧的“帧时刻 scrollTop / 帧时刻”估算滚动速度，过快时给出可见告警。
function updateManualScrollSpeed(session, frame) {
  const tsMs = frame.tsSource === 'cdp' ? Number(frame.ts) * 1000 : Number(frame.t);
  const top = Number(frame.scrollTop);
  if (!Number.isFinite(tsMs) || !Number.isFinite(top)) return;
  const speed = session.scrollSpeed;
  const prior = session.lastSpeedSample;
  if (prior && tsMs > prior.tsMs) {
    const dt = tsMs - prior.tsMs;
    const dTop = top - prior.scrollTop;
    if (dt > 0 && dt < 1000 && dTop >= 0) {
      const pxPerSec = dTop / dt * 1000;
      speed.pxPerSec = pxPerSec;
      speed.maxPxPerSec = Math.max(speed.maxPxPerSec, pxPerSec);
      const tooFast = pxPerSec > MANUAL_FAST_SCROLL_PX_PER_SEC;
      if (tooFast && !speed.tooFast) {
        speed.tooFast = true;
        const now = Date.now();
        if (!session.lastSpeedWarnAt || now - session.lastSpeedWarnAt > MANUAL_SPEED_WARN_THROTTLE_MS) {
          session.lastSpeedWarnAt = now;
          sendManualCaptureState(session, '滚动过快，请放慢速度，否则可能漏录内容');
        }
      } else if (!tooFast) {
        speed.tooFast = false;
      }
    }
  }
  session.lastSpeedSample = { tsMs, scrollTop: top };
}

// 向页面索取“该帧捕获时刻”的 scrollTop。
// v1.2.1 深化：页面侧持续采样 (scrollTop, 时刻) 环形缓冲，这里把 CDP 帧时间戳换算成
// epoch 毫秒传过去做回溯；没有时间戳（或页面缓冲为空）时回退到当前值，保持旧语义。
function queryManualScrollTop(session, frame) {
  try {
    const hasCdpTs = frame.tsSource === 'cdp' && Number.isFinite(frame.ts);
    const tsEpochMs = hasCdpTs ? Number(frame.ts) * 1000 : null;
    chrome.tabs.sendMessage(session.tabId, {
      action: 'manualCaptureScrollAt',
      sessionId: session.sessionId,
      tsEpochMs
    }, res => {
      void chrome.runtime.lastError;
      if (!session || session.cleaned || !frame) return;
      const readAt = Date.now();
      if (!res) {
        frame.tsSource = 'fallback';
        frame.scrollTopReadAt = readAt;
        frame.drift = 0;
        updateManualDriftStats(session, frame, { degraded: true, interpolated: false });
        return;
      }

      // scrollTop 优先用帧时刻回溯值；旧格式页面只返回当前值，依然可用。
      const frameTop = Number(res.scrollTop);
      const currentTop = Number(res.currentScrollTop);
      if (Number.isFinite(frameTop)) frame.scrollTop = frameTop;
      else if (Number.isFinite(currentTop)) frame.scrollTop = currentTop;

      frame.scrollTopReadAt = Number.isFinite(res.sampleAt) ? Number(res.sampleAt) : readAt;
      frame.docScrollTop = Number.isFinite(res.docScrollTop) ? Number(res.docScrollTop) : null;
      frame.rectTop = Number.isFinite(res.rectTop) ? Number(res.rectTop) : null;
      frame.rectLeft = Number.isFinite(res.rectLeft) ? Number(res.rectLeft) : null;
      frame.interpolated = res.interpolated === true;
      frame.tsSource = hasCdpTs && !res.degraded
        ? 'cdp'
        : (hasCdpTs ? 'degraded' : 'receive');
      if (Number.isFinite(tsEpochMs) && Number.isFinite(frame.scrollTopReadAt)) {
        frame.sampleLagMs = Math.abs(tsEpochMs - frame.scrollTopReadAt);
      } else {
        frame.sampleLagMs = null;
      }
      // 旧实现会读到的“当前值”与帧时刻值之差，即被消除的 δ（像素量纲）。
      frame.drift = (Number.isFinite(frameTop) && Number.isFinite(currentTop))
        ? currentTop - frameTop
        : 0;

      updateManualDriftStats(session, frame, res);
      updateManualScrollSpeed(session, frame);
    });
  } catch (_) {}
}

// 录屏帧事件：先 ack（否则浏览器会停止推送），再按需保存。
function handleManualDebuggerEvent(tabId, method, params) {
  if (method !== 'Page.screencastFrame') return;
  const session = manualCaptureSession;
  if (!session || session.tabId !== tabId) return;

  const frameId = params && params.sessionId;
  if (typeof frameId === 'number') {
    chrome.debugger.sendCommand({ tabId }, 'Page.screencastFrameAck', { sessionId: frameId })
      .catch(() => {});
  }
  if (session.state !== 'recording' || session.cancelRequested) return;

  const data = params && params.data;
  if (!data) return;

  const now = Date.now();
  if (now - session.recordStartedAt > MANUAL_RECORD_MAX_MS) {
    markManualRecordingFull(session, '录制时长已达上限，请点击“完成并拼接”');
    return;
  }

  // 记录帧时间戳和页面滚动位置：时间戳用于还原顺序，v1.2.1 深化后还要传给
  // 页面侧环形缓冲做帧时刻回溯；scrollOffsetY 用于整页滚动的精确偏移。
  const meta = (params && params.metadata) || {};
  const ts = Number(meta.timestamp);
  const hasCdpTs = Number.isFinite(ts) && ts > 0;
  const scrollY = Number(meta.scrollOffsetY);
  const frame = {
    data,
    t: now,
    // CDP timestamp 是 epoch 秒；缺失时降级用接收时刻（epoch 秒）并在 tsSource 标注。
    ts: hasCdpTs ? ts : now / 1000,
    tsSource: hasCdpTs ? 'cdp' : 'receive',
    scrollY: Number.isFinite(scrollY) ? scrollY : null,
    // 容器内部滚动时页面 scrollOffsetY 不变，改由页面脚本回溯帧时刻的 scrollTop。
    scrollTop: null,
    scrollTopReadAt: null,
    drift: null,
    docScrollTop: null,
    rectTop: null,
    rectLeft: null,
    interpolated: false,
    sampleLagMs: null
  };
  session.frames.push(frame);
  session.recordedBytes += data.length;
  queryManualScrollTop(session, frame);

  if (session.frames.length >= MANUAL_RECORD_MAX_FRAMES) {
    markManualRecordingFull(session, `已录制 ${session.frames.length} 帧（达到上限），请点击“完成并拼接”`);
  } else if (session.recordedBytes >= MANUAL_RECORD_MAX_BYTES) {
    markManualRecordingFull(session, '录制数据已达到上限，请点击“完成并拼接”');
  } else if (now - session.lastStateAt >= MANUAL_STATE_THROTTLE_MS) {
    session.lastStateAt = now;
    sendManualCaptureState(
      session,
      `录制中，已记录 ${session.frames.length} 帧；滚动完成后点击“完成并拼接”`
    );
  }
}

// 把整屏录屏帧裁剪到所选区域，并生成可参与对齐的像素数据。
async function cropManualScreencastFrame(geometry, base64) {
  const shotUrl = 'data:image/jpeg;base64,' + base64;
  const shot = await createImageBitmap(await fetch(shotUrl).then(r => r.blob()));
  const scaleX = shot.width / Math.max(1, Number(geometry.viewportWidth) || 1);
  const scaleY = shot.height / Math.max(1, Number(geometry.viewportHeight) || 1);

  const left = Math.max(0, geometry.left);
  const top = Math.max(0, geometry.top);
  const right = Math.min(Number(geometry.viewportWidth) || 0, geometry.left + geometry.width);
  const bottom = Math.min(Number(geometry.viewportHeight) || 0, geometry.top + geometry.height);
  const cssW = right - left;
  const cssH = bottom - top;
  if (cssW < 2 || cssH < 2) {
    if (typeof shot.close === 'function') shot.close();
    throw new Error('所选区域不在可视范围内');
  }

  const sx = Math.max(0, Math.min(shot.width - 1, Math.round(left * scaleX)));
  const sy = Math.max(0, Math.min(shot.height - 1, Math.round(top * scaleY)));
  const sw = Math.max(1, Math.min(shot.width - sx, Math.round(cssW * scaleX)));
  const sh = Math.max(1, Math.min(shot.height - sy, Math.round(cssH * scaleY)));

  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(shot, sx, sy, sw, sh, 0, 0, sw, sh);
  const imageData = ctx.getImageData(0, 0, sw, sh);
  if (typeof shot.close === 'function') shot.close();

  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });

  // scaleY 是“图片像素 / CSS 像素”，元数据里的 scrollOffsetY 需要按它换算。
  return { dataUrl, width: sw, height: sh, pixelData: imageData.data, scaleX, scaleY };
}

function sampleFrameSignature(pixelData) {
  const pixels = Math.floor(pixelData.length / 4);
  const count = Math.min(MANUAL_SIGNATURE_SIZE, pixels);
  if (count <= 0) return new Uint8Array(0);
  const stride = Math.max(1, Math.floor(pixels / count));
  const sig = new Uint8Array(count * 3);
  for (let i = 0; i < count; i++) {
    const idx = i * stride * 4;
    sig[i * 3] = pixelData[idx];
    sig[i * 3 + 1] = pixelData[idx + 1];
    sig[i * 3 + 2] = pixelData[idx + 2];
  }
  return sig;
}

// 采样点中颜色明显变化的占比（0~1）。用占比而不是平均差，
// 避免内容很空的页面（表格/白底文档）把真实滚动误判成重复帧。
function signatureChangedRatio(a, b) {
  const count = Math.min(a.length, b.length) / 3 | 0;
  if (count <= 0) return 0;
  let changed = 0;
  for (let i = 0; i < count; i++) {
    const j = i * 3;
    if (Math.abs(a[j] - b[j]) > 12 ||
        Math.abs(a[j + 1] - b[j + 1]) > 12 ||
        Math.abs(a[j + 2] - b[j + 2]) > 12) {
      changed++;
    }
  }
  return changed / count;
}

// 逐帧解码 → 裁剪 → 跳过重复帧 → 相邻帧内容对齐（含置信度分级与降级链）
// → 产出可拼接的帧序列。采用帧只保留裁剪后的 JPEG 数据（像素数组用完即释放），
// 并同步记录「相邻帧内容位移的累计」，避免长录制把整段画面都留在内存里。
async function processManualRecordedFrames(session) {
  // 按录屏时间戳还原顺序，避免事件乱序把“更早的画面”追加到末尾。
  const frames = session.frames.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
  const accepted = [];
  const offsets = [0];
  // 每帧帧顶位置 = 相邻帧内容位移的累计。每帧只对「紧邻的上一采用帧」独立对齐，
  // 单帧 LOW/FAIL 不会把误差传播给后续帧（与旧绝对定位「失败不连锁」语义一致）。
  const positions = [];
  const baseScrollTop = (() => {
    const first = frames.find(f => typeof f.scrollTop === 'number' && Number.isFinite(f.scrollTop));
    return first ? first.scrollTop : null;
  })();
  const stats = {
    total: frames.length,
    decodeFailed: 0,
    duplicate: 0,
    sizeChanged: 0,
    tooSmall: 0,
    noOverlap: 0,
    weakMatch: 0,
    scrollSourced: 0,
    pageScrolled: false,
    // v1.2.1 深化：真缺口统计（这段内容从未被任何帧采集到）。
    gapPixels: 0,
    gapSpans: 0,
    accepted: 0,
    // v1.2.1 内容对齐：置信度分级计数与诊断量。
    contentSourced: 0,   // HIGH：采用内容测得位移（已校验）
    contentUnverifiedSourced: 0, // v2：LOW/FAIL 但有可测峰，仍采用内容位移（未校验）
    unverifiedSeams: 0,  // LOW/有峰：接缝未校验（含内容位移未校验与 dEst 回退两类）
    alignFailed: 0,     // FAIL：采用 d_est，接缝计入 seamIssues 并提示
    usedDEstCount: 0,   // v2：本帧最终位移来自 d_est（无可测峰回退）的帧数
    alignReasons: {},   // v2：逐 reason 计数，用于分离 noContentPeaks / timeBudget 等
    avgNcc: 0,
    maxPriorDrift: 0,
    avgMargin: 0
  };
  let headerH = 0;
  let lastSig = null;
  let frameWidth = 0;
  let frameHeight = 0;
  // 仅供下方已退役的 tryMatch 辅助函数读取（主决策路径零调用），保持其自洽。
  let lastOffset = 0;
  // v1.2.1 内容对齐状态：不再有 rowPitch / basePhase 等行网格状态。
  const seamIssues = [];
  const alignSamples = { nccSum: 0, marginSum: 0, count: 0, maxPriorDrift: 0 };
  const alignApi = (typeof globalThis !== 'undefined' && globalThis.ContentAlign)
    ? globalThis.ContentAlign : null;
  const alignFn = alignApi ? alignApi.alignFrames
    : (typeof alignFrames === 'function' ? alignFrames : null);
  if (!alignFn) {
    throw new Error('内容对齐模块未加载，请检查 background.js 的 importScripts');
  }
  const alignBudgetMs = (alignApi && Number(alignApi.ALIGN_CFG.TIME_BUDGET_MS) > 0)
    ? Number(alignApi.ALIGN_CFG.TIME_BUDGET_MS)
    : MANUAL_ALIGN_FALLBACK_BUDGET_MS;
  // v2 预算修正：不再用绝对 wall-clock 截止时刻（旧写法把 671 帧的解码耗时也
  // 计入 15s，导致尾部整段误判 timeBudget）。改为只累计「对齐计算耗时」，
  // 每帧向内核传 budgetMs = 剩余预算（恒 >0），解码等其余耗时全部排除。
  let alignSpentMs = 0;
  let alignBudgetWarned = false;

  // 整页滚动时浏览器会给出精确的 scrollOffsetY；内层容器滚动时它保持为 0。
  const scrollValues = frames
    .map(f => f.scrollY)
    .filter(v => typeof v === 'number' && Number.isFinite(v));
  const pageScrolled = scrollValues.length > 1 &&
    (Math.max(...scrollValues) - Math.min(...scrollValues)) > 8;
  stats.pageScrolled = pageScrolled;

  // 滚动容器自身的 scrollTop：仅用于选择软先验来源与诊断，不再是定位真理。
  const scrollTopValues = frames
    .map(f => f.scrollTop)
    .filter(v => typeof v === 'number' && Number.isFinite(v));
  const scrollTopMoved = scrollTopValues.length > 1 &&
    (Math.max(...scrollTopValues) - Math.min(...scrollTopValues)) > 8;
  const hasScrollTop = scrollTopMoved &&
    scrollTopValues.length >= Math.max(3, Math.ceil(frames.length * 0.6));
  stats.scrollTopFrames = scrollTopValues.length;

  // 先验探针：滚动位置元数据存在时，逐帧累积「scrollTop 与内容位移一致」的证据。
  // 只有达到 HIGH 且偏差 ≤4px 才计入；连续 4 帧、75% 一致后启用硬先验窗口。
  const priorMetaAvailable = hasScrollTop || pageScrolled;
  const priorTrust = {
    samples: 0, good: 0, trusted: false,
    window: 0, driftSum: 0, failStreak: 0
  };

  // ══════════════════════════════════════════════════════════════
  // 【已退役 · 主路径零调用】以下 denseOverlapScore / denseScore /
  // quickDenseScore / estimateRowPitch / refineByPhase / detectRowPhase /
  // wrapHalfPitch / refineDelta / tryContainerMatch / tryScrollMatch /
  // tryMatch 属于旧「scrollTop + 行相位 / 灰度行剖面」路线，不参与帧位移 d
  // 的决定。保留仅为避免大范围删除引入风险；任何「规则行距 / 单一 pitch /
  // 行网格相位」假设都不得回到主决策路径。
  // 新路线唯一入口：computePriorDelta（只产出软先验 d_est）+
  //                 alignFrames / alignContent（内容 ZNCC 定位置信度分级）。
  // ══════════════════════════════════════════════════════════════
  // 分块行剖面稠密校验：列表/表格里相似行很多，粗采样可能把偏移匹配到
  // 错误位置（多滚或少滚若干行），这里用全重叠区的分块均值再确认一次。
  function denseOverlapScore(last, chunk, candidateHeaderH, offset) {
    const frameH = Math.min(last.height, chunk.height);
    const overlapH = frameH - candidateHeaderH - offset;
    if (overlapH < 8) return Infinity;

    const blocks = MANUAL_DENSE_BLOCKS;
    const blockW = Math.max(1, Math.floor(last.width / blocks));
    const rowStep = Math.max(1, Math.floor(overlapH / 120));
    let total = 0;
    let samples = 0;

    for (let cRow = candidateHeaderH; cRow < candidateHeaderH + overlapH; cRow += rowStep) {
      const pRow = cRow + offset;
      if (pRow >= last.height || cRow >= chunk.height) continue;
      for (let b = 0; b < blocks; b++) {
        const x0 = b * blockW;
        const x1 = Math.min(x0 + blockW, last.width);
        let pSum = 0;
        let cSum = 0;
        let n = 0;
        let pMin = 255;
        let pMax = 0;
        let cMin = 255;
        let cMax = 0;
        for (let x = x0; x < x1; x += 6) {
          const cX = Math.min(x, chunk.width - 1);
          const pIdx = (pRow * last.width + x) * 4;
          const cIdx = (cRow * chunk.width + cX) * 4;
          const pV = last.pixelData[pIdx] + last.pixelData[pIdx + 1] + last.pixelData[pIdx + 2];
          const cV = chunk.pixelData[cIdx] + chunk.pixelData[cIdx + 1] + chunk.pixelData[cIdx + 2];
          pSum += pV;
          cSum += cV;
          if (pV < pMin) pMin = pV;
          if (pV > pMax) pMax = pV;
          if (cV < cMin) cMin = cV;
          if (cV > cMax) cMax = cV;
          n++;
        }
        if (n === 0) continue;
        // 空白块不参与评分：否则大段留白会把错误偏移的差异“平均掉”，
        // 导致列表底部这类大面积空白区域被误判为匹配成功。
        const hasContent = (pMax - pMin) > 15 || (cMax - cMin) > 15;
        if (!hasContent) continue;
        total += Math.abs(pSum - cSum) / (n * 3);
        samples++;
      }
    }
    // 重叠区全是空白时无法证明两帧内容连续，宁可跳过：
    // 否则列表到底后会把底部提示整段重复追加。
    return samples > 0 ? total / samples : Infinity;
  }

  // 卷动可能是小数像素，允许上下各 1px 的取整误差，取最优值。
  function denseScore(last, chunk, candidateHeaderH, offset) {
    let score = denseOverlapScore(last, chunk, candidateHeaderH, offset);
    if (offset > 1) {
      score = Math.min(score, denseOverlapScore(last, chunk, candidateHeaderH, offset - 1));
    }
    score = Math.min(score, denseOverlapScore(last, chunk, candidateHeaderH, offset + 1));
    return score;
  }

  // 轻量评分：用于在 scrollTop 推算值附近做小范围逐像素搜索。
  function quickDenseScore(last, chunk, candidateHeaderH, offset) {
    const frameH = Math.min(last.height, chunk.height);
    const overlapH = frameH - candidateHeaderH - offset;
    if (overlapH < 8) return Infinity;

    const blocks = 24;
    const blockW = Math.max(1, Math.floor(last.width / blocks));
    const rowStep = Math.max(2, Math.floor(overlapH / 40));
    let total = 0;
    let samples = 0;

    for (let cRow = candidateHeaderH; cRow < candidateHeaderH + overlapH; cRow += rowStep) {
      const pRow = cRow + offset;
      if (pRow >= last.height || cRow >= chunk.height) continue;
      for (let b = 0; b < blocks; b++) {
        const x0 = b * blockW;
        const x1 = Math.min(x0 + blockW, last.width);
        let pSum = 0;
        let cSum = 0;
        let n = 0;
        let pMin = 255;
        let pMax = 0;
        let cMin = 255;
        let cMax = 0;
        for (let x = x0; x < x1; x += 8) {
          const cX = Math.min(x, chunk.width - 1);
          const pIdx = (pRow * last.width + x) * 4;
          const cIdx = (cRow * chunk.width + cX) * 4;
          const pV = last.pixelData[pIdx] + last.pixelData[pIdx + 1] + last.pixelData[pIdx + 2];
          const cV = chunk.pixelData[cIdx] + chunk.pixelData[cIdx + 1] + chunk.pixelData[cIdx + 2];
          pSum += pV;
          cSum += cV;
          if (pV < pMin) pMin = pV;
          if (pV > pMax) pMax = pV;
          if (cV < cMin) cMin = cV;
          if (cV > cMax) cMax = cV;
          n++;
        }
        if (n === 0) continue;
        if ((pMax - pMin) <= 15 && (cMax - cMin) <= 15) continue;
        total += Math.abs(pSum - cSum) / (n * 3);
        samples++;
      }
    }
    return samples > 0 ? total / samples : Infinity;
  }

  // 用行墨迹剖面的自相关估计物理行距：表格文字只占行高一部分，
  // 剖面在整行距 lag 处最相似。估计失败返回 0，调用方回退到保守固定窗口。
  function estimateRowPitch(pixelData, width, height, candidateHeaderH) {
    if (!pixelData || width < 16 || height < 80) return 0;
    const startY = Math.max(0, Math.min(candidateHeaderH, height - 80));
    const step = Math.max(1, Math.floor(width / 64));
    const profile = new Float64Array(height);
    let minInk = Infinity, maxInk = -Infinity;
    for (let y = startY; y < height; y++) {
      let ink = 0, n = 0;
      for (let x = 0; x < width; x += step) {
        const i = (y * width + x) * 4;
        ink += 255 - (pixelData[i] + pixelData[i + 1] + pixelData[i + 2]) / 3;
        n++;
      }
      profile[y] = n ? ink / n : 0;
      if (profile[y] < minInk) minInk = profile[y];
      if (profile[y] > maxInk) maxInk = profile[y];
    }
    // 纯色/空白页没有行结构，禁止相位校正（否则会把相位的任意取值当成真值）。
    if (maxInk - minInk < 6) return 0;
    const maxLag = Math.min(96, Math.floor((height - startY) / 3));
    let bestLag = 0, bestScore = Infinity;
    const scoreAt = lag => {
      let diff = 0, n = 0;
      for (let y = startY; y + lag < height; y++) { diff += Math.abs(profile[y] - profile[y + lag]); n++; }
      return n ? diff / n : Infinity;
    };
    for (let lag = 14; lag <= maxLag; lag++) {
      const score = scoreAt(lag);
      if (score < bestScore) { bestScore = score; bestLag = lag; }
    }
    // 若半程 lag 同样接近最优，说明取到的是 2 倍行距，折半回去。
    while (bestLag >= 28 && scoreAt(bestLag / 2 | 0) < bestScore * 1.3) {
      bestLag = bestLag / 2 | 0;
    }
    return bestLag >= 14 ? bestLag : 0;
  }

  // 有置信度门槛的像素纠错：只在 scrollTop 估计明显对不上内容时才纠正，  // 且搜索窗口受物理行距约束（≤行距/3），既不会被相似行吸附，也不会零纠错。
  function refineByPhase(last, chunk, candidateHeaderH, rawDelta, pitch) {
    if (Math.min(last.height, chunk.height) - candidateHeaderH - rawDelta < 24) return null;
    const rawScore = denseScore(last, chunk, candidateHeaderH, rawDelta);
    const window = Math.max(MANUAL_REFINE_SPAN,
      Math.min(MANUAL_ALIGN_MAX_WINDOW, pitch > 0 ? Math.floor(pitch / 2) - 2 : 6));
    let best = null;
    for (let o = Math.max(1, rawDelta - window); o <= rawDelta + window; o++) {
      const quick = quickDenseScore(last, chunk, candidateHeaderH, o);
      if (!best || quick < best.quick) best = { offset: o, quick };
    }
    if (!best) return null;
    const bestScore = denseScore(last, chunk, candidateHeaderH, best.offset);
    if (bestScore > MANUAL_DENSE_MAX_SCORE) return null;
    if (rawScore - bestScore < MANUAL_ALIGN_CONFIDENCE) return null;
    return best.offset;
  }

  // 用单帧自身的行墨迹剖面求“行相位”：表格每行文字只占行高的一部分，
  // 因此行首在帧内的 y 位置满足 (y - startY + S) % pitch == 0。
  // 相位法不依赖相邻帧文字是否相似，也不受逐帧 JPEG 噪声影响，
  // 能直接把回溯 scrollTop 的数 px 误差拉回到真实行网格上。
  // 返回 S mod pitch（物理像素）。
  function detectRowPhase(pixelData, width, height, pitch) {
    if (!pixelData || pitch < 14) return null;
    // 固定跳过顶部 12%（含冻结表头），保证所有帧用同一坐标系，表头高度波动不影响相位差。
    const startY = Math.min(Math.floor(height * 0.12), 80);
    const step = Math.max(1, Math.floor(width / 64));
    const count = height - startY;
    if (count < pitch * 2) return null;
    const profile = new Float64Array(count);
    let mean = 0;
    for (let i = 0; i < count; i++) {
      let ink = 0, n = 0;
      const y = startY + i;
      for (let x = 0; x < width; x += step) {
        const idx = (y * width + x) * 4;
        ink += 255 - (pixelData[idx] + pixelData[idx + 1] + pixelData[idx + 2]) / 3;
        n++;
      }
      profile[i] = n ? ink / n : 0;
      mean += profile[i];
    }
    mean /= count;
    // 文字带高度从剖面实测：取连续高墨迹行的中位数长度，避免固定 pitch/2
    // 与实际行内文字高度差 1px 时给相位带来系统性偏移。
    const runs = [];
    let run = 0;
    for (let i = 0; i < count; i++) {
      if (profile[i] > mean * 1.15) run++;
      else if (run > 0) { runs.push(run); run = 0; }
    }
    if (run > 0) runs.push(run);
    runs.sort((a, b) => a - b);
    let band = Math.max(4, Math.floor(pitch / 2));
    if (runs.length >= 3) band = Math.max(4, Math.min(pitch - 4, runs[Math.floor(runs.length / 2)]));
    let bestPhi = 0, bestScore = -Infinity;
    for (let phi = 0; phi < pitch; phi++) {
      let score = 0;
      for (let i = 0; i < count; i++) {
        // 行首之后 band 行是文字带，期望墨迹高；其余为留白，期望墨迹低。
        const inBand = (i + phi) % pitch < band;
        score += (profile[i] - mean) * (inBand ? 1 : -1);
      }
      if (score > bestScore) { bestScore = score; bestPhi = phi; }
    }
    return bestPhi;
  }

  // 把任意差值折到 [-pitch/2, pitch/2)，避免相位环绕时选到相邻行。
  function wrapHalfPitch(value, pitch) {
    let d = value % pitch;
    if (d < 0) d += pitch;
    if (d > pitch / 2) d -= pitch;
    return d;
  }

  // 在 scrollTop 推出的位移附近做极小范围精修，只吸收取整/降级误差。
  // 失败时返回 null，调用方继续用 scrollTop 位移，避免连锁失效。
  function refineDelta(last, chunk, candidateHeaderH, rawDelta) {
    if (!(rawDelta >= MANUAL_MIN_SCROLL_OFFSET)) return null;
    const minOverlap = Math.max(24, Math.floor(chunk.height * 0.1));
    const span = MANUAL_REFINE_SPAN;
    const priorWeight = 0.2;
    let best = null;

    for (let o = Math.max(1, rawDelta - span); o <= rawDelta + span; o++) {
      if (Math.min(last.height, chunk.height) - candidateHeaderH - o < minOverlap) continue;
      const raw = quickDenseScore(last, chunk, candidateHeaderH, o);
      const score = raw + priorWeight * Math.abs(o - rawDelta);
      if (!best || score < best.score) best = { offset: o, score };
    }

    if (!best) return null;
    const dense = denseScore(last, chunk, candidateHeaderH, best.offset);
    return dense <= MANUAL_DENSE_MAX_SCORE ? best.offset : null;
  }

  // 用滚动容器的 scrollTop 推算偏移，并在估计值附近精修。
  // 读取 scrollTop 的时刻比帧略晚，快速滚动时会差几十像素，所以不直接用估计值。
  function tryContainerMatch(last, chunk, candidateHeaderH) {
    if (!hasScrollTop) return null;
    if (typeof last.scrollTop !== 'number' || typeof chunk.scrollTop !== 'number') return null;

    const delta = chunk.scrollTop - last.scrollTop;
    // 到达列表底部后的回弹/抖动不会改变 scrollTop，直接跳过，
    // 避免把同一段内容反复追加。
    if (!(delta > 0.5)) return { ok: false, reason: 'tooSmall' };

    const scaleY = Number(chunk.scaleY) > 0 ? Number(chunk.scaleY) : 1;
    const estimate = Math.round(delta * scaleY);
    const minOverlap = Math.max(24, Math.floor(chunk.height * 0.1));
    // scrollTop 是滚动容器的真实位置，基本就是偏移本身；精修只用来吸收
    // 取整误差。密集行表格行高可低至约 22px，±20px 会被相似行带偏，
    // 因此收窄到 ±2px；匹配失败时下方仍回退到 scrollTop 估计值。
    const span = MANUAL_REFINE_SPAN;
    const priorWeight = 0.2;
    let best = null;

    for (let o = Math.max(1, estimate - span); o <= estimate + span; o++) {
      if (o < MANUAL_MIN_SCROLL_OFFSET) continue;
      if (Math.min(last.height, chunk.height) - candidateHeaderH - o < minOverlap) continue;
      const raw = quickDenseScore(last, chunk, candidateHeaderH, o);
      const score = raw + priorWeight * Math.abs(o - estimate);
      if (!best || score < best.score) best = { offset: o, score, raw };
    }

    if (!best) return { ok: false, reason: 'noOverlap' };

    const dense = denseScore(last, chunk, candidateHeaderH, best.offset);
    if (dense <= MANUAL_DENSE_MAX_SCORE) {
      return { ok: true, offset: best.offset, dense, source: 'scroll', drift: best.offset - estimate };
    }
    // 精修位置对不上时，以 scrollTop 推算值为准；只有连推算值都对不上
    // （通常意味着读到了错误的滚动容器）才放弃这一帧。
    if (best.offset !== estimate) {
      const denseEstimate = denseScore(last, chunk, candidateHeaderH, estimate);
      if (denseEstimate <= MANUAL_DENSE_MAX_SCORE * 2) {
        return { ok: true, offset: estimate, dense: denseEstimate, source: 'scroll', drift: 0 };
      }
    }
    return { ok: false, reason: 'weakMatch', offset: best.offset, dense };
  }

  // 整页滚动时直接用浏览器给出的真实滚动距离，彻底避开相似行的歧义。
  function tryScrollMatch(last, chunk, candidateHeaderH) {
    if (!pageScrolled) return null;
    if (typeof last.scrollY !== 'number' || typeof chunk.scrollY !== 'number') return null;

    const delta = chunk.scrollY - last.scrollY;
    // 位置没有前进说明是重复帧或更早的画面，直接跳过。
    if (!(delta > 0)) return { ok: false, reason: 'tooSmall' };

    // 必须是“整帧图片 / 视口”的缩放比，不能拿裁剪后的区域高度来算。
    const scaleY = Number(chunk.scaleY) > 0
      ? Number(chunk.scaleY)
      : chunk.height / Math.max(1, Number(session.geometry.viewportHeight) || chunk.height);
    const offset = Math.round(delta * scaleY);
    if (offset < MANUAL_MIN_SCROLL_OFFSET) return { ok: false, reason: 'tooSmall' };

    // 重叠不足一成时匹配只剩一两行，容易对齐到错误位置，直接放弃该帧。
    const minOverlap = Math.max(24, Math.floor(chunk.height * 0.1));
    const overlapH = Math.min(last.height, chunk.height) - candidateHeaderH - offset;
    if (overlapH < minOverlap) return { ok: false, reason: 'noOverlap' };

    const dense = denseScore(last, chunk, candidateHeaderH, offset);
    if (dense > MANUAL_DENSE_MAX_SCORE) {
      // 页面滚动距离与所选区域实际位移不一致（区域可能是内层滚动），退回像素匹配。
      return null;
    }
    return { ok: true, offset, dense, source: 'scroll' };
  }

  function tryMatch(last, chunk, candidateHeaderH) {
    const match = measureOffset(
      last.pixelData, last.width, last.height,
      chunk.pixelData, chunk.width, chunk.height,
      candidateHeaderH,
      lastOffset,
      MANUAL_MATCH_CANDIDATES
    );
    const candidates = (match.candidates && match.candidates.length)
      ? match.candidates
      : [{ offset: match.offset }];
    // 重叠不足一成时匹配只剩一两行，容易对齐到错误位置，直接放弃该帧。
    const minOverlap = Math.max(24, Math.floor(chunk.height * 0.1));
    let best = null;
    let sawOffset = false;

    for (const item of candidates) {
      const offset = item.offset;
      if (!(offset >= MANUAL_MIN_SCROLL_OFFSET)) continue;
      sawOffset = true;
      const overlapH = Math.min(last.height, chunk.height) - candidateHeaderH - offset;
      if (overlapH < minOverlap) continue;

      const dense = denseScore(last, chunk, candidateHeaderH, offset);
      if (!best || dense < best.dense) best = { offset, dense };
    }

    if (!best) return { ok: false, reason: sawOffset ? 'noOverlap' : 'tooSmall' };
    if (best.dense > MANUAL_DENSE_MAX_SCORE) {
      return { ok: false, reason: 'weakMatch', offset: best.offset, dense: best.dense };
    }
    return { ok: true, offset: best.offset, dense: best.dense, source: 'pixel' };
  }

  /**
   * 计算软先验 d_est：容器 scrollTop 差或整页 scrollY 差 × scaleY。
   * 只作 alignContent 的软先验（λ=0.02），不做像素裁决、不设硬窗口；
   * 无可用元数据时返回 MANUAL_MIN_SCROLL_OFFSET。返回原始值（可 ≤0 / 可很大），
   * 由内核 clamp 到 [MIN_D, dMax]；主路径另用原始值识别回弹/静止帧。
   */
  function computePriorDelta(last, chunk) {
    const scaleY = Number(chunk.scaleY) > 0 ? Number(chunk.scaleY) : 1;
    let delta = null;
    if (hasScrollTop &&
        typeof last.scrollTop === 'number' && Number.isFinite(last.scrollTop) &&
        typeof chunk.scrollTop === 'number' && Number.isFinite(chunk.scrollTop)) {
      delta = (chunk.scrollTop - last.scrollTop) * scaleY;
    } else if (pageScrolled &&
        typeof last.scrollY === 'number' && Number.isFinite(last.scrollY) &&
        typeof chunk.scrollY === 'number' && Number.isFinite(chunk.scrollY)) {
      delta = (chunk.scrollY - last.scrollY) * scaleY;
    }
    if (delta === null || !Number.isFinite(delta)) return MANUAL_MIN_SCROLL_OFFSET;
    return Math.round(delta);
  }

  for (let i = 0; i < frames.length; i++) {
    if (session.cancelRequested) return null;
    if (i % 10 === 0) {
      sendManualCaptureState(session, `正在解析录制帧 ${i + 1}/${frames.length}`);
    }

    let chunk;
    try {
      chunk = await cropManualScreencastFrame(session.geometry, frames[i].data);
    } catch (_) {
      stats.decodeFailed++;
      continue;
    }
    chunk.ts = frames[i].ts;
    chunk.scrollY = frames[i].scrollY;
    chunk.scrollTop = frames[i].scrollTop;
    frames[i].data = null;

    // 窗口尺寸变化会让帧尺寸不一致，直接跳过而不是让整次拼接失败。
    if (accepted.length > 0 &&
        (chunk.width !== frameWidth || chunk.height !== frameHeight)) {
      stats.sizeChanged++;
      continue;
    }

    const sig = sampleFrameSignature(chunk.pixelData);
    if (lastSig && signatureChangedRatio(lastSig, sig) < MANUAL_DUP_CHANGED_RATIO) {
      stats.duplicate++;
      continue;
    }

    // ── 首帧：只确定基准尺寸与位置，不再计算行距 / 行相位 ──
    if (accepted.length === 0) {
      frameWidth = chunk.width;
      frameHeight = chunk.height;
      // 保留首帧 pixelData：既供第 2 帧 detectFrozenHeader，也供第 2 帧内容对齐
      // 的 1px 精修（只保留最后一帧，常数 1 帧常驻，与既有内存纪律一致）。
      accepted.push(chunk);
      positions.push(0);
      lastSig = sig;
      continue;
    }

    const last = accepted[accepted.length - 1];

    // 第 2 帧检测冻结表头（口径保持；对齐侧以 skipY=max(headerH,48) 吸收 33/42 波动）。
    if (accepted.length === 1) {
      headerH = detectFrozenHeader(
        last.pixelData, last.width, last.height,
        chunk.pixelData, chunk.width, chunk.height
      );
    }

    // 软先验 d_est：仅来自 scrollTop / scrollY 元数据，绝不参与像素裁决、不设硬窗口。
    const priorDelta = computePriorDelta(last, chunk);
    // v2 时间预算保护：只累计对齐耗时；剩余预算 ≤ 0 时跳过对齐（绝不传 budgetMs:0），
    // 本帧及之后所有帧统一降级为 d_est + FAIL + 提示。
    const remainingMs = alignBudgetMs - alignSpentMs;
    let align = null;
    if (remainingMs <= 0) {
      if (!alignBudgetWarned) {
        alignBudgetWarned = true;
        sendManualCaptureState(session, '对齐耗时超出预算，剩余帧已按滚动估计放置，建议慢速重录');
      }
    } else {
      // 探针确认 scrollTop 可信时收窄搜索范围；否则保持全范围软先验。
      const alignCfg = { budgetMs: remainingMs };
      if (priorTrust.trusted) alignCfg.PRIOR_WINDOW = priorTrust.window;
      const t0 = Date.now();
      align = alignFn(last, chunk, priorDelta, headerH, alignCfg);
      alignSpentMs += Date.now() - t0;
    }

    // ── 先验探针更新：只有 HIGH（内容已验证）才作为「scrollTop 可信」证据 ──
    // Canvas 虚拟滚动页的 scrollTop 偏差 10~14px，达不到 HIGH+≤4，不会被误判。
    if (priorMetaAvailable && align && align.level === 'HIGH' &&
        Number.isFinite(align.priorDrift)) {
      priorTrust.samples++;
      priorTrust.driftSum += Math.abs(align.priorDrift);
      if (Math.abs(align.priorDrift) <= MANUAL_PRIOR_TRUST_DRIFT) priorTrust.good++;
      if (!priorTrust.trusted &&
          priorTrust.samples >= MANUAL_PRIOR_TRUST_MIN_SAMPLES &&
          priorTrust.good / priorTrust.samples >= MANUAL_PRIOR_TRUST_RATIO) {
        priorTrust.trusted = true;
        priorTrust.window = MANUAL_PRIOR_WINDOW;
        console.log(
          `[SS] 手动录屏: scrollTop 探针通过（${priorTrust.samples} 帧 HIGH，` +
          `${priorTrust.good} 帧偏差≤${MANUAL_PRIOR_TRUST_DRIFT}px），` +
          `启用硬先验窗口 ±${MANUAL_PRIOR_WINDOW}px`
        );
      }
    }
    // 硬先验不是永久承诺：连续 3 帧在窗口内完全无法校验（非停顿/预算原因）时
    // 撤销窗口，回到全范围搜索，避免页面行为中途变化后被锁死在错误先验上。
    if (priorTrust.trusted) {
      const unreliable = align && align.level === 'FAIL' &&
        align.reason !== 'nearDuplicate' && align.reason !== 'timeBudget';
      priorTrust.failStreak = unreliable ? priorTrust.failStreak + 1 : 0;
      if (priorTrust.failStreak >= 3) {
        priorTrust.trusted = false;
        priorTrust.window = 0;
        priorTrust.failStreak = 0;
        console.log('[SS] 手动录屏: 硬先验窗口连续 3 帧无法校验，回退到全范围内容对齐');
      }
    }

    const level = align ? align.level : 'FAIL';
    // v2：可测峰谓词由内核 alignContent 算一次并随返回值给出，主路径只读。
    const hasPeak = !!(align && align.hasMeasurablePeak === true);
    // v2：逐 reason 计数，真机上用于分离 noContentPeaks 与 timeBudget 两类 FAIL。
    if (align && align.reason) {
      stats.alignReasons[align.reason] = (stats.alignReasons[align.reason] || 0) + 1;
    }
    let d, source, seamClass = null, seamRecord = null;
    if (level === 'HIGH') {
      // 内容位移已校验：直接采用；scrollTop 的偏差由 priorDrift 记录供真机排查。
      d = align.useD;
      source = 'content';
      seamClass = 'content';
    } else if (hasPeak) {
      // v2(a)：有可测峰但置信度未达 HIGH（弱相关 / 峰区分度不足等）。
      // 仍采用内容位移（比被判定不可信的 scrollTop 更可靠），但接缝必须标记
      // 「未校验」——不静默、不丢帧、不伪造内容、不在图上画线。
      d = align.useD;
      source = 'content-unverified';
      seamClass = 'contentUnverified';
      seamRecord = {
        kind: 'unverified', at: i,
        ncc: align.rawNcc, margin: align.margin,
        priorDrift: align.priorDrift,
        reason: align.reason, usedDEst: false,
        d: align.useD, dEst: align.dEst, bestD: align.d, level
      };
    } else {
      // 完全无可测峰（纯色页 / 周期条纹 / 无关帧 / 预算耗尽）：退回 d_est 放帧，
      // 但绝不「静默出图」——写 seamIssues + diagnostics + 完成提示。
      // 回弹 / 静止 / 向上滚不再由 raw priorDelta 硬丢弃（scrollTop 已被判定不可信），
      // 统一由下方 `d < MANUAL_MIN_SCROLL_OFFSET` 检查裁决。
      const fallbackMaxD = Math.max(MANUAL_MIN_SCROLL_OFFSET,
        Math.floor(Math.min(last.height, chunk.height) * 0.8));
      d = align ? align.useD
        : Math.max(MANUAL_MIN_SCROLL_OFFSET, Math.min(fallbackMaxD, priorDelta));
      if (level === 'LOW') {
        source = 'scroll-unverified';
        seamClass = 'scrollUnverified';
        seamRecord = {
          kind: 'unverified', at: i,
          ncc: align ? align.rawNcc : 0,
          margin: align ? align.margin : 0,
          priorDrift: align ? align.priorDrift : 0,
          reason: align ? align.reason : 'timeBudget', usedDEst: true,
          d, dEst: align ? align.dEst : null,
          bestD: align ? align.d : null, dNoPeak: align ? align.dNoPeak : null,
          level
        };
      } else {
        source = 'align-failed';
        seamClass = 'failed';
        const gapKind = !align || align.reason === 'overlapTooSmall' ||
          align.reason === 'noContentPeaks' || align.reason === 'timeBudget';
        seamRecord = {
          kind: gapKind ? 'gap' : 'unverified', at: i,
          ncc: align ? align.rawNcc : 0,
          margin: align ? align.margin : 0,
          priorDrift: align ? align.priorDrift : 0,
          reason: align ? align.reason : 'timeBudget', usedDEst: true,
          d, dEst: align ? align.dEst : null,
          bestD: align ? align.d : null, dNoPeak: align ? align.dNoPeak : null,
          level
        };
      }
    }

    // 近重复帧（画面像素级停滞，真实位移 ≈0）：描述子空间的大位移候选全部是
    // 布局统计伪峰（周期页/相似行的「+N 行」副本，真机上表现为整段内容按周期
    // 重复铺贴），不可信，直接跳过（后续帧重叠覆盖，零内容损失、可观测）。
    if (align && align.reason === 'nearDuplicate') {
      stats.tooSmall++;
      continue;
    }

    // 小步进帧裁决必须先于接缝记录：跳过的帧不产生接缝，不写 seamIssues /
    // 未校验计数（否则完成提示会误报「接缝未校验」）。真实位移 3~7px 的帧
    // 由内核测准后在此统一跳过，其新增内容由后续帧的重叠区覆盖，零内容损失。
    if (!Number.isFinite(d) || d < MANUAL_MIN_SCROLL_OFFSET) {
      stats.tooSmall++;
      continue;
    }

    // ── 接缝与计数记录（仅被采用的帧）──
    if (seamClass === 'content') {
      stats.contentSourced++;
    } else if (seamClass === 'contentUnverified') {
      stats.contentUnverifiedSourced++;
      stats.unverifiedSeams++;
    } else if (seamClass === 'scrollUnverified') {
      stats.unverifiedSeams++;
      stats.scrollSourced++;
      stats.usedDEstCount++;
    } else {
      stats.alignFailed++;
      stats.scrollSourced++;
      stats.usedDEstCount++;
      if (seamRecord.kind === 'gap') stats.noOverlap++; else stats.weakMatch++;
    }
    if (seamRecord) seamIssues.push(seamRecord);

    // 累计诊断量（HIGH/LOW/FAIL 都纳入；ncc=0 的早退分支不计入平均）。
    if (align && Number.isFinite(align.rawNcc) && align.rawNcc > 0) {
      alignSamples.nccSum += align.rawNcc;
      alignSamples.marginSum += Math.max(0, align.margin || 0);
      alignSamples.count++;
    }
    if (align) {
      alignSamples.maxPriorDrift = Math.max(
        alignSamples.maxPriorDrift, Math.abs(align.priorDrift || 0));
    }

    // positions 改为「相邻帧内容位移的累计」；每帧只对紧邻上一采用帧独立对齐，
    // 单帧 LOW/FAIL 不会把误差传播给后续帧。offsets 与 positions 保持同步。
    const nextPos = positions[positions.length - 1] + d;
    if (seamRecord) {
      // 接缝的输出 y = 该帧起始绘制位置：真机验证时用撕裂 y 坐标直接反查接缝。
      seamRecord.y = nextPos;
    }
    // 落笔阶段需要的逐帧校验元信息（P1）：
    // - usedDEst=true 的帧位置来自 scrollTop 推算，拼接时须先做「输出宽锚定」，
    //   找不到唯一强匹配就跳过，避免把未校验内容叠成整块重复；
    // - HIGH 内容帧（content）视为已校验，只做原有窄接缝校验。
    chunk.alignSource = source;
    chunk.alignLevel = level;
    chunk.usedDEst = (source === 'scroll-unverified' || source === 'align-failed');
    accepted.push(chunk);
    positions.push(nextPos);
    offsets.push(nextPos);
    lastSig = sig;
    // 内存纪律：释放更早帧 pixelData，只保留最后一帧供下一次 1px 精修对齐。
    if (accepted.length >= 2) accepted[accepted.length - 2].pixelData = null;

    const fmt1 = v => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(3) : '-');
    const fmt0 = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : '-');
    console.log(
      `[SS] 手动录屏: 帧${i + 1} 采用 来源=${source} 级别=${level} 位移=${fmt0(d)} ` +
      `ncc=${fmt1(align ? align.rawNcc : 0)} margin=${fmt1(align ? align.margin : 0)} ` +
      `先验偏差=${fmt0(align ? align.priorDrift : 0)} ` +
      `dEst=${fmt0(align ? align.dEst : priorDelta)} 累计=${fmt0(nextPos)}`
    );
  }

  // v1.2.1 深化：缺口检测。gap = 本帧帧顶 - 上一帧覆盖底部。
  // 几何口径保持不变：内容对齐下 positions 是「相邻帧内容位移的累计」，
  // 若相邻帧跨度超过一帧高度，中间那段内容从未被采集，任何算法都无法补出。
  const gapSpans = [];
  for (let i = 1; i < accepted.length; i++) {
    const prevBottom = positions[i - 1] + accepted[i - 1].height;
    const gap = positions[i] - prevBottom;
    if (gap >= MANUAL_MIN_GAP_PIXELS) {
      stats.gapSpans++;
      stats.gapPixels += gap;
      gapSpans.push({
        start: prevBottom,
        end: positions[i],
        pixels: gap,
        afterIndex: i - 1
      });
    }
  }

  if (accepted.length > 0) accepted[accepted.length - 1].pixelData = null;
  stats.accepted = accepted.length;

  // 对齐诊断：平均值只在有实测相关分数的帧上统计，先验偏差取最大值。
  stats.avgNcc = alignSamples.count ? alignSamples.nccSum / alignSamples.count : 0;
  stats.avgMargin = alignSamples.count ? alignSamples.marginSum / alignSamples.count : 0;
  stats.maxPriorDrift = alignSamples.maxPriorDrift;
  const alignStats = {
    contentSourced: stats.contentSourced,
    contentUnverifiedSourced: stats.contentUnverifiedSourced,
    unverifiedSeams: stats.unverifiedSeams,
    alignFailed: stats.alignFailed,
    usedDEstCount: stats.usedDEstCount,
    alignReasons: stats.alignReasons,
    avgNcc: stats.avgNcc,
    maxPriorDrift: stats.maxPriorDrift,
    avgMargin: stats.avgMargin,
    // P0：scrollTop 先验探针结果（true = 本段后续帧使用 ±24px 硬窗口）。
    hardPrior: priorTrust.trusted,
    hardPriorSamples: priorTrust.samples,
    hardPriorGood: priorTrust.good
  };

  // LOW/FAIL 一律标记「接缝未校验」，绝不静默按未校验位移出图。
  // 产品红线：不在输出图上画线，只在完成提示 + diagnostics 中体现。
  const hintParts = [];
  if (stats.gapSpans > 0) {
    hintParts.push(`滚动过快导致 ${stats.gapSpans} 处内容未录到，请慢速重录`);
  }
  if (seamIssues.length > 0) {
    hintParts.push(`${seamIssues.length} 处接缝未校验，建议慢速重录`);
  }
  // 小步进帧（<8px）被跳过是正常合并行为（内容由后续帧重叠覆盖），但需可观测。
  if (stats.tooSmall > 0) {
    hintParts.push(`${stats.tooSmall} 帧滚动过小已合并，无内容损失`);
  }
  if (session) {
    session.gapStats = {
      spans: stats.gapSpans,
      pixels: stats.gapPixels,
      unverifiedSeams: seamIssues.length,
      hint: hintParts.join('；')
    };
    session.alignStats = alignStats;
  }
  // baseScrollTop 仅留作诊断对照：量化和新内容位移累计口径的差异，不参与定位。
  // alignKernelVersion 用于真机回报时确认加载的对齐内核版本（防止改了代码没重载扩展）。
  const alignKernelVersion = (typeof ContentAlign !== 'undefined' && ContentAlign.ALIGN_KERNEL_VERSION) ||
    (typeof ALIGN_KERNEL_VERSION !== 'undefined' ? ALIGN_KERNEL_VERSION : 'unknown');
  console.log('[SS] 手动录屏统计:', JSON.stringify(stats),
    'align=' + JSON.stringify(alignStats),
    'kernel=' + alignKernelVersion,
    'seamIssues=' + seamIssues.length,
    'baseScrollTop=' + (baseScrollTop === null ? '-' : Math.round(baseScrollTop)),
    'positions=' + JSON.stringify(positions));
  // 接缝明细（仅未校验/失败类）：真机撕裂定位用 —— 撕裂 y 坐标 ↔ seamRecord.y
  // 直接匹配，即可知道该接缝用的 d/dEst/dNoPeak 与 reason，反推修复方向。
  const seamDetail = seamIssues.filter(s => s.y !== undefined);
  if (seamDetail.length) {
    console.log('[SS] 接缝明细:', JSON.stringify(seamDetail));
  }
  return {
    chunks: accepted, headerH, offsets, positions, stats, gapSpans,
    seamIssues, alignStats
  };
}

function releaseManualCaptureLock(session) {
  if (captureSessionId === session.lockId) isCapturing = false;
  if (cancelledSessionId === session.lockId) cancelledSessionId = null;
}

async function cleanupManualCaptureSession(session, options = {}) {
  if (!session || session.cleaned) return;
  session.cleaned = true;
  await stopManualScreencast(session);

  try {
    await chrome.scripting.executeScript({
      target: { tabId: session.tabId },
      world: 'ISOLATED',
      func: manualCapturePageCleanup,
      args: [session.sessionId]
    });
  } catch (_) {}

  if (options.detach !== false) await safeDetachDebugger(session.tabId);
  releaseManualCaptureLock(session);
  session.frames = [];
  if (manualCaptureSession === session) manualCaptureSession = null;
}

// 手动入口的原生列表探测：普通 DOM 滚动容器交给 P1 可控步进，Canvas 才录屏。
async function probeManualRegionAutoEligible(tabId, selector) {
  try {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { auto: false, reason: 'notFound' };
        if (el.tagName === 'CANVAS') return { auto: false, reason: 'canvas' };
        if (el.querySelector && el.querySelector('canvas, iframe, [contenteditable="true"]')) {
          return { auto: false, reason: 'canvasOrEditable' };
        }
        var cs = getComputedStyle(el);
        var native = /(auto|scroll|overlay)/.test(cs.overflowY || '') &&
          el.scrollHeight > el.clientHeight + 8;
        return { auto: native, reason: native ? 'native' : 'notScrollable' };
      })()`,
      returnByValue: true
    });
    return !!(res && res.result && res.result.value && res.result.value.auto);
  } catch (_) {
    return false;
  }
}

async function startManualRegionCapture(tabId, selector, format = 'png', quality = 92) {
  if (manualCaptureSession) throw new Error('已有手动滚动拼接任务进行中');
  if (isCapturing) throw new Error('正在截图，请等待当前截图完成');

  // ── P1：原生滚动列表自动切换为可控步进 ──
  // 手动录屏用于 Canvas / 自绘应用；普通 DOM 列表由扩展驱动滚动并等待动画静止，
  // 不会把行入场动画的过渡态截进长图，也不会因快甩丢内容。
  await ensureDebuggerAttached(tabId);
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
  if (await probeManualRegionAutoEligible(tabId, selector)) {
    await safeDetachDebugger(tabId);
    console.log('[SS] 手动入口检测到原生滚动列表，切换为可控步进采集');
    return { __autoControlled: true, selector };
  }

  const lockId = ++captureSessionId;
  isCapturing = true;
  const session = {
    sessionId: `manual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    lockId,
    tabId,
    selector,
    format: format === 'jpeg' ? 'jpeg' : 'png',
    quality,
    frames: [],
    recordedBytes: 0,
    // v1.2.1 深化诊断量：时间回溯滞后、滚动速度、缺口统计。
    driftStats: {
      frames: 0, degraded: 0, interpolated: 0,
      lastPx: 0, sumAbsPx: 0, avgAbsPx: 0, maxAbsPx: 0, maxSampleLagMs: 0
    },
    scrollSpeed: { pxPerSec: 0, maxPxPerSec: 0, tooFast: false },
    lastSpeedSample: null,
    lastSpeedWarnAt: 0,
    gapStats: { spans: 0, pixels: 0, unverifiedSeams: 0, hint: '' },
    // v1.2.1 内容对齐诊断初值（getManualCapturePublicState 映射到 diagnostics.align）。
    alignStats: {
      contentSourced: 0, contentUnverifiedSourced: 0, unverifiedSeams: 0,
      alignFailed: 0, usedDEstCount: 0, alignReasons: {},
      avgNcc: 0, maxPriorDrift: 0, avgMargin: 0,
      hardPrior: false, hardPriorSamples: 0, hardPriorGood: 0
    },
    recordStartedAt: 0,
    lastStateAt: 0,
    geometry: null,
    state: 'initializing',
    message: '',
    finishPromise: null,
    cancelRequested: false,
    screencastStopped: false,
    cleaned: false
  };
  manualCaptureSession = session;

  try {
    await ensureDebuggerAttached(tabId);
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');

    const geometry = await readManualRegionGeometry(session);
    if (session.cancelRequested || manualCaptureSession !== session) {
      throw new Error('手动拼接已取消');
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: manualCapturePageMain,
      args: [session.sessionId, chooseManualToolbarLayout(geometry), session.selector]
    });
    if (session.cancelRequested || manualCaptureSession !== session) {
      throw new Error('手动拼接已取消');
    }

    // 调试提示条与工具条注入会改变视口尺寸，等重排完成后再取录制基准。
    await sleep(200);
    session.geometry = await readManualRegionGeometry(session);
    if (session.cancelRequested || manualCaptureSession !== session) {
      throw new Error('手动拼接已取消');
    }

    // 先进入录制状态再开启录屏，避免首帧到达时被当成未开始而丢掉。
    session.recordStartedAt = Date.now();
    session.lastStateAt = session.recordStartedAt;
    session.state = 'recording';
    await startManualScreencast(session);
    if (session.cancelRequested || manualCaptureSession !== session) {
      throw new Error('手动拼接已取消');
    }

    sendManualCaptureState(
      session,
      '已开始录制，请在所选区域内滚动；完成后点击“完成并拼接”'
    );
    return getManualCapturePublicState(session);
  } catch (error) {
    if (session.state !== 'cancelled') session.state = 'error';
    await cleanupManualCaptureSession(session);
    throw error;
  }
}

async function cancelManualRegionCapture(sessionId, reason = '手动滚动拼接已取消', options = {}) {
  const session = manualCaptureSession;
  if (!session || (sessionId && session.sessionId !== sessionId)) {
    return { success: false, sessionLost: true, error: '手动拼接会话已结束' };
  }
  if (session.state === 'cancelled' && session.cleaned) return { success: true };

  session.state = 'cancelled';
  session.cancelRequested = true;
  await stopManualScreencast(session);

  // 拼接是异步操作；先让它观察到取消状态，避免取消后仍保存或展示结果。
  // 最多等 3 秒，防止长图处理卡住时“取消”一直无响应。
  if (session.finishPromise) {
    try { await Promise.race([session.finishPromise, sleep(3000)]); } catch (_) {}
  }
  await cleanupManualCaptureSession(session, options);
  console.log('[SS] ' + reason);
  return { success: true };
}

async function finishManualRegionCapture(sessionId) {
  const session = manualCaptureSession;
  if (!session || session.sessionId !== sessionId) {
    return { success: false, sessionLost: true, error: '手动拼接会话已结束' };
  }
  if (session.finishPromise) return session.finishPromise;
  if (session.state === 'initializing') {
    return { success: false, error: '正在准备录制，请稍候' };
  }
  if (!session.frames || session.frames.length === 0) {
    return { success: false, error: '尚未录制到画面，请先在所选区域内滚动' };
  }

  session.state = 'finishing';
  sendManualCaptureState(session, `正在解析 ${session.frames.length} 帧录制画面，请稍候`);
  await stopManualScreencast(session);
  // 等最后几帧的 scrollTop 回报到达，再开始逐帧解析。
  await sleep(120);

  const finishPromise = (async () => {
    const wasCancelled = () => session.cancelRequested || session.state === 'cancelled' ||
      manualCaptureSession !== session;

    try {
      const processed = await processManualRecordedFrames(session);
      // 解析完成后不再需要原始录制帧，及时释放内存。
      session.frames = [];
      if (wasCancelled()) return { success: false, error: '手动拼接已取消' };
      if (!processed) return { success: false, error: '手动拼接已取消' };
      if (processed.chunks.length < 2) {
        const s = processed.stats || {};
        throw new Error(
          `只识别到 ${processed.chunks.length} 帧可拼接画面（共 ${s.total || 0} 帧：` +
          `重复 ${s.duplicate || 0}、偏移过小 ${s.tooSmall || 0}、重叠不足 ${s.noOverlap || 0}、` +
          `匹配失败 ${s.weakMatch || 0}、尺寸变化 ${s.sizeChanged || 0}` +
          `${s.decodeFailed ? `、解码失败 ${s.decodeFailed}` : ''}）；` +
          '请确认滚动的是所选区域，并重新录制'
        );
      }

      const unverifiedSeams = (processed.seamIssues && processed.seamIssues.length) || 0;
      sendManualCaptureState(session, `正在拼接 ${processed.chunks.length} 帧，请稍候`);
      const stitchResult = {};
      const stitched = await stitchCapturedFrames(processed.chunks, {
        format: session.format,
        quality: session.quality,
        strict: true,
        headerH: processed.headerH,
        offsets: processed.offsets,
        positions: processed.positions,
        // v1.2.1 深化：尽力无缝；不安全区域只做提示，绝不伪造文字行。
        gapFillMode: 'hint',
        // LOW/FAIL 接缝计数透传给 stitch 的 options.result，供完成提示与诊断。
        unverifiedSeams,
        seamIssues: processed.seamIssues || [],
        result: stitchResult
      });
      if (session.gapStats) {
        session.gapStats.stitchedGaps = stitchResult.gapCount || 0;
        session.gapStats.filledGaps = stitchResult.filledGaps || 0;
        session.gapStats.hintedGaps = stitchResult.hintedGaps || 0;
        session.gapStats.unverifiedSeams = stitchResult.unverifiedSeams || unverifiedSeams;
        // P1：宽锚定校正数与无法锚定被跳过的帧数（真机质量诊断）。
        session.gapStats.anchorCorrections = stitchResult.anchorCorrections || 0;
        session.gapStats.skippedUnverified = stitchResult.skippedUnverified || 0;
        // v1.2.4：重叠区清晰度重绘次数（行入场动画/淡化行的修复量）。
        session.gapStats.overlapRedraws = stitchResult.overlapRedraws || 0;
      }
      if (wasCancelled()) return { success: false, error: '手动拼接已取消' };

      // P0：超长输出可能是分块对象（多张图），存储与预览都按统一结构处理。
      const tiled = (typeof isTiledResult === 'function') && isTiledResult(stitched);
      await storeDataUrl(stitched);
      if (wasCancelled()) return { success: false, error: '手动拼接已取消' };

      // 完成提示按「最终是否仍有未校验内容」重算：已宽锚定修正的接缝
      // 不再用旧计数重复警告，避免出现「3 处未校验」却又「2 处已重新锚定」。
      const skipped = Number(stitchResult.skippedUnverified) || 0;
      const anchorCorr = Number(stitchResult.anchorCorrections) || 0;
      const hintedGaps = Number(stitchResult.hintedGaps) || 0;
      const totalUnverified = Math.max(
        Number(stitchResult.unverifiedSeams) || 0,
        Number(unverifiedSeams) || 0
      );
      const remainingUnverified = Math.max(0, totalUnverified - anchorCorr);
      const s = processed.stats || {};
      const gapCount = Math.max(Number(s.gapSpans) || 0, hintedGaps);
      const hintParts = [];
      if (gapCount > 0) {
        hintParts.push(`滚动过快导致 ${gapCount} 处内容未录到，请慢速重录` +
          (hintedGaps > 0 ? '（橙色提示带）' : ''));
      }
      if (remainingUnverified > 0) {
        hintParts.push(`${remainingUnverified} 处接缝未校验，建议慢速重录`);
      }
      if (anchorCorr > 0) {
        hintParts.push(`${anchorCorr} 处未校验帧已按已绘制内容重新锚定`);
      }
      if (skipped > 0) {
        hintParts.push(`${skipped} 帧无法锚定已跳过（未重复伪造内容），缺口处为橙色提示带`);
      }
      if (s.tooSmall > 0) {
        hintParts.push(`${s.tooSmall} 帧滚动过小已合并，无内容损失`);
      }
      const finalHint = hintParts.join('；');
      if (finalHint) {
        sendManualCaptureState(session, finalHint);
      }

      await chrome.storage.session.set({
        ss_preview_tab_id: session.tabId,
        ss_restore_preview: true
      });
      if (wasCancelled()) return { success: false, error: '手动拼接已取消' };

      session.state = 'done';
      await cleanupManualCaptureSession(session);

      try {
        const previewArgs = tiled
          ? [null, stitched.tiles, {
              width: stitched.width,
              height: stitched.height,
              tileHeights: stitched.tileHeights
            }]
          : [stitched];
        await chrome.scripting.executeScript({
          target: { tabId: session.tabId },
          func: injectPreviewOverlay,
          args: previewArgs
        });
      } catch (error) {
        console.error('[SS] 手动拼接预览注入失败:', error.message);
      }

      try {
        chrome.runtime.sendMessage({
          action: 'manualCaptureCompleted',
          tabId: session.tabId
        }, () => void chrome.runtime.lastError);
      } catch (_) {}
      return { success: true };
    } catch (error) {
      if (wasCancelled()) return { success: false, error: '手动拼接已取消' };
      if (manualCaptureSession === session) {
        session.state = 'error';
        sendManualCaptureState(session, `拼接失败：${error.message}；请取消后重新录制`);
      }
      return { success: false, error: error.message, code: error.code || '' };
    } finally {
      session.finishPromise = null;
    }
  })();

  session.finishPromise = finishPromise;
  return finishPromise;
}

function handleManualDebuggerDetach(tabId) {
  const session = manualCaptureSession;
  if (!session || session.tabId !== tabId) return;
  // 完成流程本身会断开 debugger，不要把这次断连当成用户取消。
  if (session.cleaned || ['finishing', 'done', 'cancelled'].includes(session.state)) return;
  session.state = 'cancelled';
  cancelManualRegionCapture(session.sessionId, 'debugger 已断开，手动拼接会话已清理', { detach: false })
    .catch(() => {});
}

function handleManualTabUnavailable(tabId, reason) {
  const session = manualCaptureSession;
  if (!session || session.tabId !== tabId) return;
  session.state = 'cancelled';
  cancelManualRegionCapture(session.sessionId, reason).catch(() => {});
}

// ══════════════════════════════════════════
// 注入 ISOLATED world 的页面工具条。此函数必须保持自包含。
// 工具条会出现在录制画面里：与所选区域重叠时，滚动期间自动隐藏。
// ══════════════════════════════════════════
function manualCapturePageMain(sessionId, layout, selector) {
  const GLOBAL_KEY = '__ss_manual_capture_session__';
  const TOOLBAR_ID = '__ss_manual_capture_toolbar__';
  const existing = window[GLOBAL_KEY];
  if (existing) {
    if (existing.sessionId === sessionId) return;
    existing.cleanup();
  }

  const info = layout && typeof layout === 'object' ? layout : {};
  const corner = info.corner || 'bottom-right';
  const overlaps = info.overlaps === true;
  const margin = 20;
  let pos = 'right:20px;bottom:20px;';
  if (corner === 'bottom-left') pos = `left:${margin}px;bottom:${margin}px;`;
  else if (corner === 'top-right') pos = `right:${margin}px;top:${margin}px;`;
  else if (corner === 'top-left') pos = `left:${margin}px;top:${margin}px;`;

  const host = document.createElement('div');
  host.id = TOOLBAR_ID;
  host.style.cssText = `position:fixed;${pos}z-index:2147483647;display:block;`;
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .panel { width: 320px; padding: 13px 14px 12px; border: 1px solid rgba(255,255,255,.18); border-radius: 12px; background: rgba(24,28,36,.94); color: #fff; box-shadow: 0 8px 30px rgba(0,0,0,.3); font: 13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; backdrop-filter: blur(16px); }
      .title { display:flex; align-items:center; justify-content:space-between; margin-bottom:6px; font-size:14px; font-weight:600; }
      .count { color:#8ecbff; font-size:12px; font-weight:500; }
      .status { min-height:38px; color:rgba(255,255,255,.82); word-break:break-word; }
      .actions { display:flex; gap:8px; margin-top:10px; }
      button { flex:1; padding:8px 12px; border-radius:8px; border:1px solid rgba(255,255,255,.24); cursor:pointer; font:12px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
      button:disabled { opacity:.5; cursor:default; }
      .finish { background:#1677ff; color:#fff; border-color:#1677ff; }
      .cancel { background:transparent; color:#fff; }
    </style>
    <div class="panel">
      <div class="title"><span>手动滚动拼接</span><span class="count">0 帧</span></div>
      <div class="status">已开始录制，请在所选区域内滚动</div>
      <div class="actions"><button class="cancel" type="button">取消</button><button class="finish" type="button" disabled>完成并拼接</button></div>
    </div>`;
  (document.documentElement || document.body).appendChild(host);

  const statusEl = shadow.querySelector('.status');
  const countEl = shadow.querySelector('.count');
  const finishBtn = shadow.querySelector('.finish');
  const cancelBtn = shadow.querySelector('.cancel');
  let cleaned = false;
  let hideTimer = null;
  let showTimer = null;
  let finishRequested = false;
  let lastServerStatus = '已开始录制，请在所选区域内滚动';
  let speedWarn = false;
  let recordingActive = true;

  // 速度告警与后台状态共用一行状态栏；告警只在录制期间覆盖后台文案。
  function renderStatus() {
    if (cleaned) return;
    const warn = speedWarn && recordingActive;
    statusEl.textContent = warn
      ? '滚动过快，请放慢速度，否则可能漏录内容'
      : lastServerStatus;
    statusEl.style.color = warn ? '#ff9a5a' : '';
  }
  function setServerStatus(text) {
    lastServerStatus = text || '请在所选区域内滚动';
    renderStatus();
  }

  function setPanelVisible(visible) {
    host.style.display = visible ? 'block' : 'none';
  }

  function markSessionLost() {
    if (cleaned) return;
    setServerStatus('扩展会话已丢失，请取消后重新启动手动拼接');
    finishBtn.disabled = true;
  }

  function send(action) {
    try {
      chrome.runtime.sendMessage({ action, sessionId }, response => {
        const error = chrome.runtime.lastError;
        if (error) {
          if (action === 'manualCaptureCancel') cleanup();
          else if (action === 'manualCaptureHeartbeat' || action === 'manualCaptureFinish') markSessionLost();
          return;
        }
        if (response && response.sessionLost) {
          if (action === 'manualCaptureCancel') cleanup();
          else markSessionLost();
          return;
        }
        // 完成/取消失败时给出可见反馈，避免看起来“点了没反应”。
        if (action === 'manualCaptureFinish' && response && response.success === false) {
          finishRequested = false;
          setServerStatus(response.error || '拼接失败，请重试或取消');
          finishBtn.disabled = false;
        } else if (action === 'manualCaptureCancel' && !response) {
          cancelBtn.disabled = false;
          setServerStatus('取消失败，请重试');
        }
      });
    } catch (_) {
      if (action === 'manualCaptureCancel') cleanup();
      else if (action === 'manualCaptureHeartbeat' || action === 'manualCaptureFinish') markSessionLost();
    }
  }

  // 面板内的点击不能被当成滚动：否则 mousedown 时面板被隐藏，
  // mouseup 后浏览器不会派发 click，按钮就彻底点不动了。
  function isToolbarEvent(event) {
    return !!(event && event.composedPath && event.composedPath().includes(host));
  }

  // 工具条与录制区域重叠时会在画面里留下面板，滚动期间临时隐藏。
  function onScrollActivity(event) {
    if (!overlaps || cleaned) return;
    if (isToolbarEvent(event)) return;
    setPanelVisible(false);
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (!cleaned) setPanelVisible(true);
    }, 700);
  }

  function onKeyDown(event) {
    if (isToolbarEvent(event)) return;
    const keys = ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' ', 'Spacebar'];
    if (!keys.includes(event.key)) return;
    const target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    onScrollActivity(event);
  }

  const eventOptions = { capture: true, passive: true };
  // 只监听真正的滚动信号；pointerdown/pointerup 会把面板按钮的点击也误判成滚动。
  const scrollEvents = ['wheel', 'touchstart', 'touchmove', 'scroll'];
  scrollEvents.forEach(type => window.addEventListener(type, onScrollActivity, eventOptions));
  window.addEventListener('keydown', onKeyDown, true);

  // 先隐藏一小段时间，保证录制的首帧里没有工具条面板。
  if (overlaps) {
    setPanelVisible(false);
    showTimer = setTimeout(() => {
      showTimer = null;
      if (!cleaned) setPanelVisible(true);
    }, 900);
  }

  function readScrollTop() {
    // 找到实际承载滚动的容器（可能是所选元素自身或某个祖先），
    // 它的 scrollTop 才是精确的滚动距离；页面本身滚动时为 null 容器。
    let target = null;
    try {
      target = selector ? document.querySelector(selector) : null;
    } catch (_) {
      target = null;
    }
    let node = target;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node);
      if (/(auto|scroll|overlay)/.test(style.overflowY || '') &&
          node.scrollHeight > node.clientHeight + 1) {
        return node.scrollTop;
      }
      node = node.parentElement;
    }
    const root = document.scrollingElement || document.documentElement;
    return root ? root.scrollTop : 0;
  }

  // ── v1.2.1 深化：页面侧位置-时间采样环形缓冲（T01 地基）──
  // 帧是“过去的画面”，帧到达后再 readScrollTop() 读到的是“现在的画面”。
  // 这里用 requestAnimationFrame 持续把 (时刻, 容器 scrollTop, 文档 scrollTop, 区域 rect)
  // 写入 120 点环形缓冲（约 2 秒），帧到达时按 CDP 帧时间戳回溯，从源头消除时间差 δ。
  const SAMPLE_CAPACITY = 120;
  const sampleRing = new Array(SAMPLE_CAPACITY);
  let sampleCount = 0;
  let sampleWrite = 0;
  let samplingStopped = false;
  let samplingRafId = 0;
  let samplingTimer = 0;
  let sampleTarget = null;
  let speedAnchor = null;
  // 与后台 MANUAL_FAST_SCROLL_PX_PER_SEC 保持一致（两段脚本互相独立）。
  const FAST_SCROLL_PX_PER_SEC = 3000;

  function resolveSampleTarget() {
    if (sampleTarget && sampleTarget.isConnected) return sampleTarget;
    try {
      sampleTarget = selector ? document.querySelector(selector) : null;
    } catch (_) {
      sampleTarget = null;
    }
    return sampleTarget;
  }

  // ── P1：录制期间抑制区域内的 :hover 高亮 ──
  // 鼠标停在列表行上会触发高亮/操作图标：既污染成图，也让同一内容在不同帧
  // 里不一致，破坏内容对齐。对原生滚动区域的后代临时 pointer-events:none，
  // 命中目标回到滚动容器本身，滚轮仍可原生命中容器并滚动。
  // Canvas / iframe / contenteditable 应用不抑制（滚轮与编辑逻辑依赖子元素）。
  // 工具条与自身后代显式恢复 pointer-events，保证「完成并拼接」始终可点。
  let hoverStyleEl = null;
  function enableHoverSuppression() {
    if (hoverStyleEl) return true;
    try {
      const el = resolveSampleTarget();
      if (!el || el.tagName === 'CANVAS') return false;
      if (el.isContentEditable) return false;
      if (el.querySelector &&
          el.querySelector('canvas, iframe, [contenteditable="true"]')) return false;
      // 只在「所选元素自身就是原生滚动容器」时抑制：此时滚轮命中目标
      // 退回到该容器本身，原生滚动不受影响。若滚动发生在后代/祖先，
      // 抑制可能改变事件目标，宁可不做。
      const cs = getComputedStyle(el);
      const nativeScroller = /(auto|scroll|overlay)/.test(cs.overflowY || '') &&
        el.scrollHeight > el.clientHeight + 1;
      if (!nativeScroller) return false;
      const style = document.createElement('style');
      style.setAttribute('data-ss-hover-suppress', '1');
      style.textContent =
        `${selector} * { pointer-events: none !important; }\n` +
        `#${TOOLBAR_ID}, #${TOOLBAR_ID} * { pointer-events: auto !important; }`;
      (document.head || document.documentElement).appendChild(style);
      hoverStyleEl = style;
      return true;
    } catch (_) {
      return false;
    }
  }
  function disableHoverSuppression() {
    if (!hoverStyleEl) return;
    try { hoverStyleEl.remove(); } catch (_) {}
    hoverStyleEl = null;
  }

  function sampleAt(index) {
    const start = (sampleWrite - sampleCount + SAMPLE_CAPACITY) % SAMPLE_CAPACITY;
    return sampleRing[(start + index) % SAMPLE_CAPACITY];
  }

  function pushScrollSample(sample) {
    sampleRing[sampleWrite] = sample;
    sampleWrite = (sampleWrite + 1) % SAMPLE_CAPACITY;
    if (sampleCount < SAMPLE_CAPACITY) sampleCount++;
  }

  function sampleScrollNow() {
    if (samplingStopped || cleaned) return;
    const el = resolveSampleTarget();
    const rect = el && typeof el.getBoundingClientRect === 'function'
      ? el.getBoundingClientRect() : null;
    const root = document.scrollingElement || document.documentElement;
    const sample = {
      tEpochMs: Date.now(),
      containerScrollTop: readScrollTop(),
      docScrollTop: root ? root.scrollTop : 0,
      rectTop: rect ? rect.top : 0,
      rectLeft: rect ? rect.left : 0
    };
    pushScrollSample(sample);

    // 速度引导：每约 200ms 用锚点估一次，避免单个 wheel 尖峰造成误报。
    if (speedAnchor && sample.tEpochMs - speedAnchor.tEpochMs >= 200) {
      const dt = sample.tEpochMs - speedAnchor.tEpochMs;
      if (dt > 0) {
        const speed = Math.abs(sample.containerScrollTop - speedAnchor.containerScrollTop) / dt * 1000;
        const nextWarn = recordingActive && speed > FAST_SCROLL_PX_PER_SEC;
        if (nextWarn !== speedWarn) {
          speedWarn = nextWarn;
          renderStatus();
        }
      }
      speedAnchor = sample;
    } else if (!speedAnchor) {
      speedAnchor = sample;
    }
  }

  function samplingLoop() {
    if (samplingStopped || cleaned) return;
    sampleScrollNow();
    samplingRafId = requestAnimationFrame(samplingLoop);
  }

  function startScrollSampling() {
    // 立刻采一点，保证首帧到达时环形缓冲非空。
    sampleScrollNow();
    if (typeof requestAnimationFrame === 'function') {
      samplingRafId = requestAnimationFrame(samplingLoop);
    } else {
      // 极少数环境 rAF 被禁用时退化为 50ms 定时器。
      samplingTimer = setInterval(sampleScrollNow, 50);
    }
  }

  function stopScrollSampling() {
    samplingStopped = true;
    if (samplingRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(samplingRafId);
    if (samplingTimer) clearInterval(samplingTimer);
    samplingRafId = 0;
    samplingTimer = 0;
    sampleRing.fill(null);
    sampleCount = 0;
    sampleWrite = 0;
    speedAnchor = null;
  }

  // 在环形缓冲中找离 tsEpochMs 最近的采样点；落在两点之间时线性插值。
  // 返回 null 表示缓冲为空（页面刚注入、rAF 被暂停等），调用方回退到当前值。
  function lookupScrollAt(tsEpochMs) {
    if (sampleCount <= 0) return null;
    const oldest = sampleAt(0);
    const newest = sampleAt(sampleCount - 1);
    if (!oldest || !newest) return null;
    if (!Number.isFinite(tsEpochMs)) {
      return { ...newest, sampleAt: newest.tEpochMs, interpolated: false, degraded: true };
    }
    if (tsEpochMs <= oldest.tEpochMs) {
      return { ...oldest, sampleAt: oldest.tEpochMs, interpolated: false, degraded: false };
    }
    if (tsEpochMs >= newest.tEpochMs) {
      return { ...newest, sampleAt: newest.tEpochMs, interpolated: false, degraded: false };
    }
    for (let i = 1; i < sampleCount; i++) {
      const a = sampleAt(i - 1);
      const b = sampleAt(i);
      if (!a || !b || !(b.tEpochMs > a.tEpochMs)) continue;
      if (tsEpochMs < a.tEpochMs || tsEpochMs > b.tEpochMs) continue;
      const ratio = (tsEpochMs - a.tEpochMs) / (b.tEpochMs - a.tEpochMs);
      const mix = key => a[key] + (b[key] - a[key]) * ratio;
      const nearer = (tsEpochMs - a.tEpochMs) <= (b.tEpochMs - tsEpochMs) ? a : b;
      return {
        tEpochMs: tsEpochMs,
        containerScrollTop: mix('containerScrollTop'),
        docScrollTop: mix('docScrollTop'),
        rectTop: mix('rectTop'),
        rectLeft: mix('rectLeft'),
        sampleAt: nearer.tEpochMs,
        interpolated: ratio > 0 && ratio < 1,
        degraded: false
      };
    }
    return { ...newest, sampleAt: newest.tEpochMs, interpolated: false, degraded: true };
  }

  startScrollSampling();

  function onRuntimeMessage(message, sender, sendResponse) {
    if (!message || message.sessionId !== sessionId) return;
    // 新协议：manualCaptureScrollAt(tsEpochMs) 回溯帧时刻的 scrollTop。
    // 保留 manualCaptureScrollPosition 作为旧格式兼容：无 ts 时回退到当前值。
    if (message.action === 'manualCaptureScrollAt' ||
        message.action === 'manualCaptureScrollPosition') {
      const rawTs = message.tsEpochMs;
      const tsEpochMs = Number(rawTs);
      // 注意 Number(null) === 0，必须显式排除 null/undefined，否则“无时间戳”
      // 会被当成 epoch 0 命中环形缓冲最早的一点。
      const hasTs = message.action === 'manualCaptureScrollAt' &&
        rawTs !== null && rawTs !== undefined && Number.isFinite(tsEpochMs);
      const found = hasTs ? lookupScrollAt(tsEpochMs) : null;
      const currentTop = readScrollTop();
      const root = document.scrollingElement || document.documentElement;
      const apiAt = Date.now();
      sendResponse({
        // 无 ts 或缓冲为空时退回当前值（旧实现语义）。
        scrollTop: found && Number.isFinite(found.containerScrollTop)
          ? found.containerScrollTop : currentTop,
        currentScrollTop: currentTop,
        docScrollTop: found && Number.isFinite(found.docScrollTop)
          ? found.docScrollTop : (root ? root.scrollTop : 0),
        rectTop: found && Number.isFinite(found.rectTop) ? found.rectTop : null,
        rectLeft: found && Number.isFinite(found.rectLeft) ? found.rectLeft : null,
        sampleAt: found && Number.isFinite(found.sampleAt) ? found.sampleAt : apiAt,
        interpolated: !!(found && found.interpolated),
        degraded: !found || !!(found.degraded)
      });
      return true;
    }
    if (message.action === 'manualCaptureState') {
      countEl.textContent = `${message.frameCount || 0} 帧`;
      recordingActive = !['finishing', 'done', 'cancelled', 'error'].includes(message.state);
      if (!recordingActive) speedWarn = false;
      setServerStatus(message.message || '请在所选区域内滚动');
      finishBtn.disabled = finishRequested ||
        message.state === 'finishing' || message.state === 'initializing';
    } else if (message.action === 'manualCaptureCleanup') {
      cleanup();
    }
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  const heartbeat = setInterval(() => send('manualCaptureHeartbeat'), 20000);
  finishBtn.addEventListener('click', () => {
    // 立刻禁用并提示，防止重复点击触发多次完成请求。
    finishRequested = true;
    finishBtn.disabled = true;
    setServerStatus('正在停止录制并拼接…');
    send('manualCaptureFinish');
  });
  cancelBtn.addEventListener('click', () => {
    cancelBtn.disabled = true;
    setServerStatus('正在取消…');
    send('manualCaptureCancel');
  });

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    disableHoverSuppression();
    stopScrollSampling();
    clearInterval(heartbeat);
    if (hideTimer) clearTimeout(hideTimer);
    if (showTimer) clearTimeout(showTimer);
    scrollEvents.forEach(type => window.removeEventListener(type, onScrollActivity, eventOptions));
    window.removeEventListener('keydown', onKeyDown, true);
    chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    host.remove();
    if (window[GLOBAL_KEY] && window[GLOBAL_KEY].sessionId === sessionId) {
      delete window[GLOBAL_KEY];
    }
  }

  // 录制开始前抑制 hover；失败也不影响录制主流程。
  if (enableHoverSuppression()) {
    try { console.log('[SS] 录制期已临时抑制区域内 hover 高亮'); } catch (_) {}
  }

  window[GLOBAL_KEY] = { sessionId, cleanup };
}

function manualCapturePageCleanup(sessionId) {
  const key = '__ss_manual_capture_session__';
  const session = window[key];
  if (session && session.sessionId === sessionId) {
    session.cleanup();
  } else if (!session) {
    const toolbar = document.getElementById('__ss_manual_capture_toolbar__');
    if (toolbar) toolbar.remove();
    // 兜底清理：会话对象丢失时也要移除 hover 抑制样式，避免影响页面交互。
    document.querySelectorAll('style[data-ss-hover-suppress]').forEach(el => el.remove());
  }
}
