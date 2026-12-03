#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════
// 开发期自测（非验收断言）：manual-capture.js 主路径接入内容对齐的运行时冒烟测试
//   在 Node vm 中加载 content-align.js + manual-capture.js，桩掉浏览器 API，
//   用合成帧走完整 processManualRecordedFrames，校验接口契约 / 降级链 / 诊断字段。
// 运行：node scripts/test-manual-capture-align.js
// ══════════════════════════════════════════════════════════════
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const W = 480, H = 400, GT_H = 1600, K = 24;

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function hash2(a, b, seed) {
  let h = (Math.imul((a | 0) + 1, 374761393) +
           Math.imul((b | 0) + 1, 668265263) +
           Math.imul((seed | 0) + 1, 2246822519)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function makeGT(seed) {
  const data = new Uint8ClampedArray(W * GT_H * 4);
  const colW = W / K;
  for (let y = 0; y < GT_H; y++) {
    const br = Math.floor(y / 8);
    for (let x = 0; x < W; x++) {
      const c = Math.min(K - 1, Math.floor(x / colW));
      const bi = 12 + Math.floor(hash2(br, c, seed) * 200);
      const j = (hash2(y + 7919, c + 31, seed) - 0.5) * 28;
      let r = 255 - clamp(bi + j, 0, 255), g = r, b = r;
      if (c === 2 || c === 3) { r = clamp(r + 55, 0, 255); b = clamp(b - 40, 0, 255); }
      if (c === 19) { b = clamp(b + 60, 0, 255); g = clamp(g - 15, 0, 255); }
      const i = (y * W + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }
  return data;
}
function makeFrame(gt, top, seed, gain) {
  const out = new Uint8ClampedArray(W * H * 4);
  let s = seed >>> 0;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  for (let y = 0; y < H; y++) {
    const sy = Math.min(GT_H - 1, top + y);
    for (let x = 0; x < W; x++) {
      const si = (sy * W + x) * 4, di = (y * W + x) * 4, n = (rnd() - 0.5) * 18;
      out[di] = clamp(gt[si] * gain + n, 0, 255);
      out[di + 1] = clamp(gt[si + 1] * gain + n, 0, 255);
      out[di + 2] = clamp(gt[si + 2] * gain + n, 0, 255);
      out[di + 3] = 255;
    }
  }
  // 冻结表头带（33/42px 波动），验证 skipY≥48 吸收。
  const headerH = 33 + (top % 2) * 9;
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const v = y < headerH ? 70 : 245;
      out[i] = v; out[i + 1] = v; out[i + 2] = v; out[i + 3] = 255;
    }
  }
  return out;
}

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? '  ' + detail : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`); }
}

async function main() {
  // 构造 6 帧，真实位移 [40, 55, 88, 20, 137]；scrollTop 注入 0.3× 系统性偏小。
  const trueOffsets = [0, 40, 95, 183, 203, 340];
  const gt = makeGT(777);
  const pixelsByIndex = trueOffsets.map((top, i) =>
    makeFrame(gt, top, 3000 + i, i % 2 ? 1.01 : 0.99));
  const scrollTopByIndex = trueOffsets.map(v => Math.round(v * 0.3));

  const logs = [];
  const sandbox = {
    console: {
      log: (...a) => logs.push(a.join(' ')),
      warn: () => {}, error: () => {}
    },
    Date, Math, JSON, Number, Object, Array, Error, Map, Set, Promise,
    Float32Array, Float64Array, Uint8Array, Uint8ClampedArray, Int32Array,
    chrome: {
      tabs: { sendMessage: () => {} },
      runtime: { lastError: null },
      debugger: { sendCommand: async () => ({}) },
      scripting: { executeScript: async () => ({}) },
      storage: { session: { set: async () => {} } }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/content-align.js'), 'utf8'),
    sandbox, { filename: 'content-align.js' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/manual-capture.js'), 'utf8'),
    sandbox, { filename: 'manual-capture.js' });

  check('content-align.js 在 vm 中导出 ContentAlign',
    !!sandbox.ContentAlign && typeof sandbox.ContentAlign.alignFrames === 'function');
  check('manual-capture.js 在 vm 中导出 processManualRecordedFrames',
    typeof sandbox.processManualRecordedFrames === 'function');

  // 桩掉浏览器相关函数（函数声明是可变全局绑定，可直接覆盖）。
  sandbox.cropManualScreencastFrame = async (_geometry, b64) => {
    const idx = Number(b64);
    return {
      dataUrl: 'data:image/jpeg;base64,stub',
      width: W, height: H,
      pixelData: pixelsByIndex[idx],
      scaleX: 1, scaleY: 1
    };
  };
  sandbox.detectFrozenHeader = () => 42;
  sandbox.sendManualCaptureState = () => {};
  sandbox.stitchCapturedFrames = async () => 'data:image/png;base64,stub';

  const session = {
    sessionId: 'smoke', tabId: 1, selector: '#x', state: 'finishing',
    frames: trueOffsets.map((_, i) => ({
      ts: i * 16,
      data: String(i),
      scrollY: 0,
      scrollTop: scrollTopByIndex[i]
    })),
    geometry: { left: 0, top: 0, width: W, height: H,
                viewportWidth: W, viewportHeight: H, dpr: 1 },
    driftStats: { frames: 6, degraded: 1, interpolated: 2, lastPx: 3,
                  avgAbsPx: 4, maxAbsPx: 5, maxSampleLagMs: 12 },
    scrollSpeed: { pxPerSec: 1200, maxPxPerSec: 2500, tooFast: false },
    gapStats: { spans: 0, pixels: 0, hint: '' },
    alignStats: { contentSourced: 0, contentUnverifiedSourced: 0,
                  unverifiedSeams: 0, alignFailed: 0, usedDEstCount: 0,
                  alignReasons: {}, avgNcc: 0, maxPriorDrift: 0, avgMargin: 0 },
    cancelRequested: false
  };

  const out = await sandbox.processManualRecordedFrames(session);

  check('返回契约字段齐全',
    !!out && ['chunks', 'headerH', 'offsets', 'positions', 'stats', 'gapSpans',
      'seamIssues', 'alignStats'].every(k => Object.prototype.hasOwnProperty.call(out, k)),
    Object.keys(out || {}).join(','));

  check('6 帧全部采用',
    out.chunks.length === 6 && out.positions.length === 6 && out.offsets.length === 6,
    `chunks=${out.chunks.length} positions=${JSON.stringify(out.positions)}`);

  // positions 应等于真实累计位移（±1px），即便 scrollTop 先验只有 0.3×。
  const truthCumulative = trueOffsets;
  const maxPosErr = Math.max(...out.positions.map((p, i) => Math.abs(p - truthCumulative[i])));
  check('positions 复现真实累计位移（scrollTop 0.3× 偏小不生效）',
    maxPosErr <= 1,
    `maxErr=${maxPosErr} positions=${JSON.stringify(out.positions)} truth=${JSON.stringify(truthCumulative)}`);

  check('HIGH 计数 = 5（相邻帧对）',
    out.stats.contentSourced === 5 && out.alignStats.contentSourced === 5,
    `contentSourced=${out.stats.contentSourced}`);
  check('无未校验接缝 / 无失败',
    out.alignStats.unverifiedSeams === 0 && out.alignStats.alignFailed === 0 &&
    out.seamIssues.length === 0,
    `seamIssues=${out.seamIssues.length}`);
  check('诊断量 avgNcc / avgMargin / maxPriorDrift 有效',
    out.alignStats.avgNcc > 0.8 && out.alignStats.avgMargin > 0.1 &&
    out.alignStats.maxPriorDrift > 50,
    `avgNcc=${out.alignStats.avgNcc.toFixed(3)} avgMargin=${out.alignStats.avgMargin.toFixed(3)} ` +
    `maxPriorDrift=${out.alignStats.maxPriorDrift}`);

  check('所有帧 pixelData 已释放（只保留最后一帧供对齐，结束后全部释放）',
    out.chunks.every(c => c.pixelData === null),
    out.chunks.map(c => c.pixelData === null ? 'null' : 'kept').join(','));

  const diag = sandbox.getManualCapturePublicState({
    driftStats: session.driftStats, scrollSpeed: session.scrollSpeed,
    gapStats: session.gapStats, alignStats: out.alignStats,
    sessionId: 'smoke', state: 'finishing', frames: session.frames
  }).diagnostics;
  check('diagnostics.align 六字段齐全',
    ['contentSourced', 'unverifiedSeams', 'alignFailed', 'avgNcc', 'maxPriorDrift', 'avgMargin']
      .every(k => Object.prototype.hasOwnProperty.call(diag.align, k)),
    JSON.stringify(diag.align));
  check('T01 的 drift/speed/gaps 字段原样保留未回退',
    diag.drift.frames === 6 && diag.drift.maxSampleLagMs === 12 &&
    diag.speed.maxPxPerSec === 2500 && diag.gaps.spans === 0,
    `drift=${JSON.stringify(diag.drift)} speed=${JSON.stringify(diag.speed)} gaps=${JSON.stringify(diag.gaps)}`);

  check('日志含 source/level/ncc/margin/先验偏差',
    logs.some(l => l.includes('来源=content') && l.includes('级别=HIGH') &&
      l.includes('ncc=') && l.includes('margin=') && l.includes('先验偏差=')),
    logs.filter(l => l.includes('采用')).slice(0, 2).join(' | '));

  // ── 降级链：纯白页 → FAIL，必须写 seamIssues + diagnostics + hint ──
  const session2 = Object.assign({}, session, {
    frames: [0, 1, 2].map(i => ({ ts: i * 16, data: String(i), scrollY: 0, scrollTop: i * 40 })),
    gapStats: { spans: 0, pixels: 0, hint: '' }
  });
  // 「无有效内容对齐」帧：整帧水平条纹（无列结构、无真实位移），帧间亮度/相位不同。
  // 帧间差异足够大以绕过 signatureChangedRatio 去重，但内容匹配必然 LOW/FAIL。
  sandbox.cropManualScreencastFrame = async (_geometry, b64) => {
    const idx = Number(b64);
    const px = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v = 25 + ((idx * 73 + Math.floor(y / 7) * 17) % 200);
        const i = (y * W + x) * 4;
        px[i] = v; px[i + 1] = v; px[i + 2] = v; px[i + 3] = 255;
      }
    }
    return { dataUrl: 'data:image/jpeg;base64,stub', width: W, height: H,
             pixelData: px, scaleX: 1, scaleY: 1 };
  };
  const out2 = await sandbox.processManualRecordedFrames(session2);
  check('纯色页：LOW/FAIL 不静默出图（seamIssues + diagnostics + hint）',
    out2.seamIssues.length > 0 &&
    (out2.alignStats.unverifiedSeams + out2.alignStats.alignFailed) > 0 &&
    session2.gapStats.hint.includes('接缝未校验'),
    `chunks=${out2.chunks.length} seamIssues=${out2.seamIssues.length} ` +
    `LOW=${out2.alignStats.unverifiedSeams} FAIL=${out2.alignStats.alignFailed} ` +
    `hint="${session2.gapStats.hint}"`);

  // ── 回弹 / 静止 / 向上滚（priorDelta ≤ 0）可观测性验证 ──
  // 删除 raw priorDelta 硬闸门后，这类帧的最终行为由统一 `d < MIN_D` 检查裁决。
  // 4 帧同一 GT 内容（仅逐帧独立噪声不同，绕过去重）；scrollTop 相邻差 = [0, -40, 0]。
  const reboundTop = [100, 100, 60, 60];
  const reboundGT = makeGT(4242);
  sandbox.cropManualScreencastFrame = async (_geometry, b64) => {
    const idx = Number(b64);
    return {
      dataUrl: 'data:image/jpeg;base64,stub', width: W, height: H,
      pixelData: makeFrame(reboundGT, 0, 5000 + idx, idx % 2 ? 1.01 : 0.99),
      scaleX: 1, scaleY: 1
    };
  };
  const session3 = Object.assign({}, session, {
    frames: reboundTop.map((st, i) => ({
      ts: i * 16, data: String(i), scrollY: 0, scrollTop: st
    })),
    gapStats: { spans: 0, pixels: 0, hint: '' }
  });
  const logsBefore = logs.length;
  const out3 = await sandbox.processManualRecordedFrames(session3);
  const reboundLogs = logs.slice(logsBefore).filter(l => l.includes('采用'));
  // MIN_D=3 + 主路径 <8px 丢弃：回弹/静止帧（prior ≤ 0 → useD=3）不再被强放 8px
  // 复制内容，而是计入 stats.tooSmall 并跳过（后续帧重叠覆盖，零内容损失）。
  check('回弹/向上滚：小步进帧被跳过且可观测（tooSmall=3），不再强放 8px 复制内容',
    out3.chunks.length === 1 &&
    JSON.stringify(out3.positions) === JSON.stringify([0]) &&
    out3.stats.tooSmall === 3,
    `chunks=${out3.chunks.length} positions=${JSON.stringify(out3.positions)} ` +
    `tooSmall=${out3.stats.tooSmall}`);
  check('回弹/向上滚：完成提示可观测（滚动过小已合并）',
    session3.gapStats.hint.includes('3 帧滚动过小已合并'),
    `hint="${session3.gapStats.hint}"`);
  check('回弹/向上滚：无伪接缝（跳过帧不产生未校验接缝）',
    out3.seamIssues.length === 0 &&
    out3.alignStats.alignFailed + out3.alignStats.unverifiedSeams === 0,
    `seamIssues=${out3.seamIssues.length} ` +
    `alignStats=${JSON.stringify(out3.alignStats)}`);
  console.log('  [回弹用例实测] seamIssues=' + JSON.stringify(out3.seamIssues.map(s => ({
    kind: s.kind, reason: s.reason,
    ncc: Number((s.ncc || 0).toFixed(3)), priorDrift: Math.round(s.priorDrift || 0)
  }))));

  console.log(`\n=== 汇总: ${passed} passed, ${failed} failed ===`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch(e => {
  console.error('SMOKE TEST ERROR:', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
