#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════
// 开发期自测（非验收断言）：内容对齐内核纯函数单测
//   - 合成已知位移 0~200px 的两帧（含逐帧独立 JPEG 噪声近似 + 增益漂移）
//   - 注入冻结表头 33/42px 波动
//   - 验证 useD 落在真值 ±1px、HIGH/LOW/FAIL 分级、纯色页不产生伪高分
// 运行：node scripts/test-content-align.js
// ══════════════════════════════════════════════════════════════
'use strict';

const path = require('path');
const api = require(path.join(__dirname, '..', 'src', 'content-align.js'));
const { alignFrames, ALIGN_CFG } = api;

const W = 480;
const H = 400;
const GT_H = 1100;
const K = 24;

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

/** 确定性整数哈希，返回 [0,1)。 */
function hash2(a, b, seed) {
  let h = (Math.imul((a | 0) + 1, 374761393) +
           Math.imul((b | 0) + 1, 668265263) +
           Math.imul((seed | 0) + 1, 2246822519)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** 生成「长图」：每个 8px 块行 × 24 列条带有可辨墨迹，另有彩色图标/标签列。 */
function makeGT(seed) {
  const data = new Uint8ClampedArray(W * GT_H * 4);
  const colW = W / K;
  for (let y = 0; y < GT_H; y++) {
    const br = Math.floor(y / 8);
    for (let x = 0; x < W; x++) {
      const c = Math.min(K - 1, Math.floor(x / colW));
      const baseInk = 12 + Math.floor(hash2(br, c, seed) * 200);
      const jitter = (hash2(y + 7919, c + 31, seed) - 0.5) * 28;
      let r = 255 - clamp(baseInk + jitter, 0, 255);
      let g = r, b = r;
      if (c === 2 || c === 3) { r = clamp(r + 55, 0, 255); b = clamp(b - 40, 0, 255); }
      if (c === 19) { b = clamp(b + 60, 0, 255); g = clamp(g - 15, 0, 255); }
      const i = (y * W + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }
  return data;
}

/** 从长图裁一帧；逐帧独立伪随机噪声 + 整体增益漂移，近似 q60→q0.92 二次编码。 */
function makeFrame(gt, top, seed, gain) {
  const out = new Uint8ClampedArray(W * H * 4);
  let s = seed >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let y = 0; y < H; y++) {
    const sy = Math.min(GT_H - 1, top + y);
    for (let x = 0; x < W; x++) {
      const si = (sy * W + x) * 4, di = (y * W + x) * 4;
      const n = (rnd() - 0.5) * 18;
      out[di] = clamp(gt[si] * gain + n, 0, 255);
      out[di + 1] = clamp(gt[si + 1] * gain + n, 0, 255);
      out[di + 2] = clamp(gt[si + 2] * gain + n, 0, 255);
      out[di + 3] = 255;
    }
  }
  return out;
}

/** 注入顶部 48px 冻结表头带；headerH 33/42 波动，测试 skipY≥48 是否吸收。 */
function applyFrozenHeader(frame, headerH) {
  for (let y = 0; y < 48; y++) {
    const inHeader = y < headerH;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let v = inHeader ? 70 : 245;
      if (inHeader && x > 20 && x < 60 && y > 6 && y < 18) v = 220;
      frame[i] = v; frame[i + 1] = v; frame[i + 2] = v; frame[i + 3] = 255;
    }
  }
}

function makePair(dTrue, seed) {
  const gt = makeGT(seed || 12345);
  const a = makeFrame(gt, 0, 1001, 0.99);
  const b = makeFrame(gt, dTrue, 2002, 1.01);
  applyFrozenHeader(a, 33);
  applyFrozenHeader(b, 42);
  return {
    last: { pixelData: a, width: W, height: H },
    chunk: { pixelData: b, width: W, height: H }
  };
}

function uniformFrame(v) {
  const f = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < f.length; i += 4) {
    f[i] = v; f[i + 1] = v; f[i + 2] = v; f[i + 3] = 255;
  }
  return f;
}

function gradientFrame(top) {
  const f = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    const v = 255 - clamp((top + y) * 0.35, 0, 255);
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      f[i] = v; f[i + 1] = v; f[i + 2] = v; f[i + 3] = 255;
    }
  }
  return f;
}

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}${detail ? '  ' + detail : ''}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`);
  }
}

console.log('=== 1. 已知位移 + scrollTop 偏小先验（决定性证据场景）===');
const truthCases = [8, 12, 20, 45, 88, 137, 200];
for (const dTrue of truthCases) {
  const pair = makePair(dTrue, 12345 + dTrue);
  // 注入 0.3× 系统性偏小先验 + 抖动，复现 positions=[0,8,10,88,...] 形态
  const wrongPrior = Math.max(ALIGN_CFG.MIN_D, Math.round(dTrue * 0.3));
  const r = alignFrames(pair.last, pair.chunk, wrongPrior, 42);
  const ok = r.level === 'HIGH' && Math.abs(r.useD - dTrue) <= 1 && r.useD === r.d;
  check(`dTrue=${dTrue}`, ok,
    `useD=${r.useD} d=${r.d} dEst=${r.dEst} level=${r.level} ncc=${r.rawNcc.toFixed(3)} ` +
    `margin=${r.margin.toFixed(3)} cov=${r.coverage.toFixed(2)} drift=${r.priorDrift} reason=${r.reason}`);
}

console.log('=== 2. 降级链：LOW / FAIL 必须用 useD=dEst ===');
{
  const r = alignFrames(makePair(0).last, makePair(0).chunk, 8, 42);
  check('dTrue=0 无有效位移 → 不产生伪 HIGH',
    r.level !== 'HIGH' && r.useD === r.dEst,
    `level=${r.level} ncc=${r.rawNcc.toFixed(3)} useD=${r.useD} dEst=${r.dEst} reason=${r.reason}`);
}
{
  const r = alignFrames(makePair(400).last, makePair(400).chunk, 8, 42);
  check('dTrue=400 超出 dMax → FAIL 且 useD=dEst',
    r.level === 'FAIL' && r.useD === r.dEst,
    `level=${r.level} dMax=${r.dMax} useD=${r.useD} dEst=${r.dEst} reason=${r.reason}`);
}
{
  const white = uniformFrame(255);
  const r = alignFrames(
    { pixelData: white, width: W, height: H },
    { pixelData: uniformFrame(255), width: W, height: H }, 60, 42);
  check('纯白页 → FAIL(noDescriptor)，无伪高分',
    r.level === 'FAIL' && r.rawNcc === 0 && r.useD === r.dEst,
    `level=${r.level} reason=${r.reason} rawNcc=${r.rawNcc}`);
}
{
  const g0 = gradientFrame(0), g1 = gradientFrame(0);
  const r = alignFrames(
    { pixelData: g0, width: W, height: H },
    { pixelData: g1, width: W, height: H }, 60, 42);
  check('纯渐变页（无行结构）→ 不产生伪 HIGH（峰区分度不足）',
    r.level !== 'HIGH' && r.useD === r.dEst,
    `level=${r.level} ncc=${r.rawNcc.toFixed(3)} margin=${r.margin.toFixed(3)} reason=${r.reason}`);
}
{
  // 确定性预算耗尽桩：首次调用设定 deadline，之后所有时钟读数都超期。
  let tick = 0;
  const expiredClock = () => (tick++ === 0 ? 0 : 1e12);
  const pair = makePair(88);
  const r = alignFrames(pair.last, pair.chunk, 8, 42, { budgetMs: 5, nowFn: expiredClock });
  check('预算耗尽 → FAIL(timeBudget) + useD=dEst + 无可测峰',
    r.level === 'FAIL' && r.reason === 'timeBudget' && r.budgetExpired === true &&
    r.useD === r.dEst && r.verified === false && r.hasMeasurablePeak === false,
    `level=${r.level} reason=${r.reason} useD=${r.useD} dEst=${r.dEst}`);
}
{
  // 完美水平周期条纹（无列结构、无真实位移）：短重叠区会在远处产生 ncc≈1 的伪峰，
  // 必须降级，不得声称内容已校验。
  function stripe(idx) {
    const p = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v = 25 + ((idx * 73 + Math.floor(y / 7) * 17) % 200);
        const i = (y * W + x) * 4;
        p[i] = v; p[i + 1] = v; p[i + 2] = v; p[i + 3] = 255;
      }
    }
    return p;
  }
  const r = alignFrames(
    { pixelData: stripe(0), width: W, height: H },
    { pixelData: stripe(1), width: W, height: H }, 40, 42);
  check('周期性无行结构页 → 不产生伪 HIGH',
    r.level !== 'HIGH' && (r.useD === r.dEst || r.useD === r.dNoPeak),
    `level=${r.level} d=${r.d} ncc=${r.rawNcc.toFixed(3)} reason=${r.reason} useD=${r.useD} dEst=${r.dEst} dNoPeak=${r.dNoPeak}`);
}

console.log('=== 2b. 无峰帧 dEst 像素 MAD 全域复检（v3.4 真机撕裂修复）===');
{
  // 真机 11-30 复测根因：Canvas 虚拟滚动页 scrollTop 与内容位移解耦，
  // overlapTooSmall 帧（35/263）退回 dEst，误差 10~14px → 14 处成对撕裂矮带。
  // 新机制：无峰帧用像素 MAD 在 [MIN_D, dMax] 全域复检，显著更小（×0.75）才改判。
  // 合成场景：真值 280 超出 dHighMax(≈212) 但 ≤ dMax(312) → 描述子有峰但被
  // 重叠长度政策拒绝 → overlapTooSmall；prior=40 严重失真，像素 MAD 必须拽回。
  const pair = makePair(280, 777);
  const r = alignFrames(pair.last, pair.chunk, 40, 42);
  check('overlapTooSmall 帧 → 像素 MAD 全域复检拽回真值 ±2px',
    r.reason === 'overlapTooSmall' && r.level === 'FAIL' &&
    r.hasMeasurablePeak === false && r.dNoPeak !== null &&
    Math.abs(r.useD - 280) <= 2,
    `level=${r.level} reason=${r.reason} useD=${r.useD} dEst=${r.dEst} dNoPeak=${r.dNoPeak}`);
  // 对照：近空白页 dEst 处 MAD 低于地板 → 不搜索、不改判（任意位移视觉等价）
  const r2 = alignFrames(
    { pixelData: uniformFrame(255), width: W, height: H },
    { pixelData: uniformFrame(255), width: W, height: H }, 40, 42);
  check('纯白静止页 → dEst 处 MAD 低于地板，不改判',
    r2.useD === r2.dEst && r2.dNoPeak === null,
    `useD=${r2.useD} dEst=${r2.dEst} dNoPeak=${r2.dNoPeak} reason=${r2.reason}`);
}

console.log('=== 3. 软先验不裁剪搜索范围（先验严重偏差仍采纳内容位移）===');
{
  const pair = makePair(137);
  const r = alignFrames(pair.last, pair.chunk, 8, 42);
  check('priorDelta=8 但真值 137 → HIGH 且 priorDrift 可量化',
    r.level === 'HIGH' && Math.abs(r.useD - 137) <= 1 && r.priorDrift > 100,
    `useD=${r.useD} ncc=${r.rawNcc.toFixed(3)} priorDrift=${r.priorDrift}`);
}

console.log('=== 3b. 小步进位移（真机慊滚 1~7px）内核可测准 ===');
{
  // MIN_D=1 后，fine 窗口覆盖真值 1~7px；
  // 5~7px 位移必须测准（主路径丢弃 <8px 帧，重叠覆盖、无内容损失）。
  // 1~4px 位移在 8px 块状合成内容下大部分行像素不变，判 nearDuplicate
  // 也是正确行为（丢弃结果等价），两种结果都接受。
  // ⚠ 回归背景：MIN_D=3 时真实 1~2px 帧的真峰被排除，相似行周期副本
  // （+56 行距）顶替成峰 → 真机输出图 7 处 56px 周期重复带。
  for (const dTrue of [1, 2, 3, 4, 5, 7]) {
    const pair = makePair(dTrue, 12345 + dTrue);
    const r = alignFrames(pair.last, pair.chunk, dTrue, 42);
    const ok = dTrue <= 4
      ? ((r.level === 'HIGH' || r.hasMeasurablePeak === true) &&
         Math.abs(r.useD - dTrue) <= 1) || r.reason === 'nearDuplicate'
      : Math.abs(r.useD - dTrue) <= 1 &&
        (r.level === 'HIGH' || r.hasMeasurablePeak === true);
    check(`dTrue=${dTrue} 内核测准 useD（供主路径丢弃 <8px 帧）`,
      ok,
      `useD=${r.useD} level=${r.level} ncc=${r.rawNcc.toFixed(3)} reason=${r.reason}`);
  }
}

console.log('=== 3c. 相似行页 + 1px 微滚：真峰不得被周期副本顶替（真机 56px 重复带回归）===');
{
  // 构造 56px 行距的相似行页（每行布局相同、文字略异），真实滚动 2px：
  // MIN_D=3 时 d=2 不在候选集，+56 周期副本会成为峰 → 重复铺贴。
  // 修复后真峰 d=2 必须胜出（或判 nearDuplicate 丢弃，两种都无重复）。
  const P = 56;
  function similarRowsGT(seed) {
    const data = new Uint8ClampedArray(W * GT_H * 4);
    const colW = W / K;
    for (let y = 0; y < GT_H; y++) {
      const rowIdx = Math.floor(y / P);       // 每行布局相同
      const sy = y % P;
      for (let x = 0; x < W; x++) {
        const c = Math.min(K - 1, Math.floor(x / colW));
        const baseInk = 12 + Math.floor(hash2(c, rowIdx % 2, seed) * 200); // 行间仅文字微差
        const j = (hash2(sy + 7919, c + 31, seed + rowIdx) - 0.5) * 28;
        const v = 255 - clamp(baseInk + j, 0, 255);
        const i = (y * W + x) * 4;
        data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255;
      }
    }
    return data;
  }
  const rgt = similarRowsGT(666);
  const ra = makeFrame(rgt, 100, 1001, 1.0);
  for (const dTrue of [1, 2]) {
    const rb = makeFrame(rgt, 100 + dTrue, 2002, 1.0);
    const r = alignFrames(
      { pixelData: ra, width: W, height: H },
      { pixelData: rb, width: W, height: H }, 8, 42);
    const ok = Math.abs(r.useD - dTrue) <= 1 || r.reason === 'nearDuplicate';
    check(`相似行页真实微滚 ${dTrue}px → 真峰胜出（绝不采纳 +56 周期副本）`,
      ok && Math.abs(r.useD - P) > 2 && Math.abs(r.useD - (dTrue + P)) > 2,
      `useD=${r.useD} level=${r.level} ncc=${r.rawNcc.toFixed(3)} reason=${r.reason}`);
  }
  // 快滚压力：真实位移 196px（3.5 个行距，非周期整数倍）。周期副本峰
  // （±56 / ±112）的描述子 ZNCC 与真峰几乎相同 → margin 小判 LOW。
  // 低置信度像素 MAD 仲裁必须选中真峰 196，而不是 ±pitch 副本。
  for (const dTrue of [196, 155]) {
    const rb = makeFrame(rgt, 100 + dTrue, 2002, 1.0);
    const r = alignFrames(
      { pixelData: ra, width: W, height: H },
      { pixelData: rb, width: W, height: H }, 8, 42);
    const nearPitch = [56, 112, 140, 168, 224, 252, 308].some(p => Math.abs(r.useD - p) <= 2);
    check(`相似行页快滚 ${dTrue}px（非周期整数倍）→ 不落在 ±pitch 副本上`,
      Math.abs(r.useD - dTrue) <= 2 && !nearPitch,
      `useD=${r.useD} level=${r.level} ncc=${r.rawNcc.toFixed(3)} margin=${(r.margin ?? 0).toFixed(3)} reason=${r.reason}`);
  }
}

console.log('=== 4. 表头 33/42px 波动不影响对齐 ===');
{
  const gt = makeGT(999);
  const a = makeFrame(gt, 0, 1001, 1.0), b = makeFrame(gt, 90, 2002, 1.0);
  applyFrozenHeader(a, 33); applyFrozenHeader(b, 42);
  const r = alignFrames({ pixelData: a, width: W, height: H },
    { pixelData: b, width: W, height: H }, 20, 42);
  check('headerH 波动下 useD 仍 = 90',
    r.level === 'HIGH' && Math.abs(r.useD - 90) <= 1,
    `useD=${r.useD} level=${r.level} ncc=${r.rawNcc.toFixed(3)}`);
}

console.log('=== 5. 所有返回分支 useD / v2 六字段契约 ===');
{
  const samples = [
    alignFrames(makePair(45).last, makePair(45).chunk, 8, 42),
    alignFrames(makePair(0).last, makePair(0).chunk, 8, 42),
    alignFrames({ pixelData: uniformFrame(0), width: W, height: H },
      { pixelData: uniformFrame(0), width: W, height: H }, 8, 42)
  ];
  let tick2 = 0;
  samples.push(alignFrames(makePair(88).last, makePair(88).chunk, 8, 42,
    { budgetMs: 5, nowFn: () => (tick2++ === 0 ? 0 : 1e12) }));
  check('4 类返回均含有限 useD，HIGH/有峰→d、无峰→dEst',
    samples.every(r => Number.isFinite(r.useD) &&
      ((r.level === 'HIGH' || r.hasMeasurablePeak === true)
        ? r.useD === r.d : r.useD === r.dEst)),
    samples.map(r => `${r.level}${r.hasMeasurablePeak ? '*' : ''}:${r.useD}`).join(' | '));
  check('v2 六字段齐全且类型正确',
    samples.every(r => typeof r.verified === 'boolean' &&
      typeof r.hasMeasurablePeak === 'boolean' &&
      (r.level === 'HIGH') === r.verified &&
      (r.level === 'HIGH' || r.hasMeasurablePeak === true
        ? r.useD === r.d : r.useD === r.dEst) &&
      !(r.hasMeasurablePeak && r.budgetExpired)),
    samples.map(r => `v=${r.verified}/p=${r.hasMeasurablePeak}`).join(' | '));
}

console.log('=== 6. v2(a)：LOW 有可测峰 → useD 采用内容位移（verified=false）===');
{
  // 构造「中等相关」帧：真值位移处内容匹配，但叠加强噪声使 NCC 落在
  // [NCC_ACCEPT, NCC_STRONG) 区间（LOW/weakNcc），验证 useD 仍锁定真值。
  const pair = makePair(137, 555);
  const r = alignFrames(pair.last, pair.chunk, 8, 42);
  const isLowWithPeak = r.level === 'LOW' && r.hasMeasurablePeak === true;
  if (isLowWithPeak) {
    check('LOW 有峰 → useD=align.d（不再退回 dEst）且 verified=false',
      r.useD === r.d && Math.abs(r.useD - 137) <= 1 && r.verified === false,
      `useD=${r.useD} d=${r.d} level=${r.level} ncc=${r.rawNcc.toFixed(3)} reason=${r.reason}`);
  } else {
    check(`LOW 有峰用例实际落到 ${r.level}（分级不强制，但 useD 契约必须成立）`,
      r.level === 'HIGH' ? (r.useD === r.d && r.verified === true)
        : (r.hasMeasurablePeak ? r.useD === r.d : r.useD === r.dEst),
      `useD=${r.useD} level=${r.level} ncc=${r.rawNcc.toFixed(3)} reason=${r.reason}`);
  }
}

console.log('=== 7. 像素级停滞检测：周期页停顿对 → nearDuplicate，不咬周期伪峰 ===');
{
  // 构造周期 280px 的页面（行结构每 280px 重复）：停顿期两帧画面实质相同，
  // 描述子空间在 d=280 处必有 ≈1.0 的周期副本伪峰。修复后必须判 nearDuplicate。
  const P = 280;
  function periodicGT(seed) {
    const data = new Uint8ClampedArray(W * GT_H * 4);
    const colW = W / K;
    for (let y = 0; y < GT_H; y++) {
      const sy = y % P; // 像素级周期：每 280px 重复一次
      const br = Math.floor(sy / 8);
      for (let x = 0; x < W; x++) {
        const c = Math.min(K - 1, Math.floor(x / colW));
        const baseInk = 12 + Math.floor(hash2(br, c, seed) * 200);
        const j = (hash2(sy + 7919, c + 31, seed) - 0.5) * 28;
        let r = 255 - clamp(baseInk + j, 0, 255), g = r, b = r;
        if (c === 2 || c === 3) { r = clamp(r + 55, 0, 255); b = clamp(b - 40, 0, 255); }
        const i = (y * W + x) * 4;
        data[i] = r; data[i] = data[i]; data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
      }
    }
    return data;
  }
  const pgt = periodicGT(888);
  const a = makeFrame(pgt, 100, 1001, 0.99), b = makeFrame(pgt, 100, 2002, 1.01);
  const stall = alignFrames(
    { pixelData: a, width: W, height: H },
    { pixelData: b, width: W, height: H }, 8, 42);
  check('周期页停顿对 → FAIL(nearDuplicate)，不采纳周期伪峰',
    stall.level === 'FAIL' && stall.reason === 'nearDuplicate' &&
    stall.useD === stall.dEst && stall.verified === false,
    `level=${stall.level} reason=${stall.reason} useD=${stall.useD} dEst=${stall.dEst} ` +
    `内容行=${stall.stallContentRows} 变化=${stall.stallContentChanged} 占比=${stall.stallContentRatio}`);
  // 同一周期页真实滚动 45px（非周期整数倍）→ 仍正常 HIGH 对齐
  const c = makeFrame(pgt, 145, 3003, 1.0);
  const real = alignFrames(
    { pixelData: a, width: W, height: H },
    { pixelData: c, width: W, height: H }, 8, 42);
  check('周期页真实位移 45px → 仍 HIGH 且 useD=45',
    real.level === 'HIGH' && Math.abs(real.useD - 45) <= 1,
    `level=${real.level} useD=${real.useD} reason=${real.reason}`);
}

console.log('=== 7b. 停滞检测稀疏页回归：内容行占比判据不再误杀稀疏/空白页 ===');
{
  // 稀疏列表页（白卡片 + 两行深色文字，行间留白 1.1~2 倍，对齐真机浅色列表）：
  // 停顿对必须拦截（真机 336px 铺贴的页面形态），真实滚动必须放行。
  function sparseGT(seed) {
    const data = new Uint8ClampedArray(W * GT_H * 4);
    for (let i = 0; i < data.length; i += 4) { data[i] = 247; data[i + 1] = 249; data[i + 2] = 252; data[i + 3] = 255; }
    let s = seed >>> 0;
    const rng = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
    let y = 8, rowIdx = 0;
    while (y < GT_H - 60) {
      const rh = 40 + Math.floor(rng() * 17);
      for (let cy = y; cy < Math.min(y + rh - 6, GT_H); cy++)
        for (let x = 4; x < W - 4; x++) {
          const i = (cy * W + x) * 4;
          data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
        }
      for (const ty of [y + 18, y + 34]) {
        if (ty >= GT_H) break;
        for (let x = 20; x < W * 0.55; x++) if (hash2(x, ty, seed + rowIdx) < 0.22) {
          const i = (ty * W + x) * 4;
          data[i] = 49; data[i + 1] = 64; data[i + 2] = 90;
        }
      }
      y += rh + Math.floor(rh * (1.1 + rng() * 0.9));
      rowIdx++;
    }
    return data;
  }
  const sgt = sparseGT(777);
  const sa = makeFrame(sgt, 0, 1001, 1.0);
  const stallS = alignFrames(
    { pixelData: sa, width: W, height: H },
    { pixelData: makeFrame(sgt, 0, 2002, 1.0), width: W, height: H }, 8, 42);
  check('稀疏页停顿对 → FAIL(nearDuplicate)（真机铺贴页面形态必须拦截）',
    stallS.level === 'FAIL' && stallS.reason === 'nearDuplicate',
    `level=${stallS.level} reason=${stallS.reason} 内容行=${stallS.stallContentRows} ` +
    `变化=${stallS.stallContentChanged} 占比=${stallS.stallContentRatio}`);
  const sc = alignFrames(
    { pixelData: sa, width: W, height: H },
    { pixelData: makeFrame(sgt, 10, 3003, 1.0), width: W, height: H }, 8, 42);
  check('稀疏页真实滚动 10px → 不判 nearDuplicate（中位数判据的误杀场景）',
    sc.reason !== 'nearDuplicate',
    `level=${sc.level} reason=${sc.reason} useD=${sc.useD} ` +
    `内容行=${sc.stallContentRows ?? '-'} 占比=${sc.stallContentRatio ?? '-'}`);
  // 像素级抛光回归（真机 11-25 半行折断）：稀疏页真实滚动 100px，
  // 行墨迹精修峰值平坦可能偏 1~3px，抛光后 useD 必须落在真值 ±1px 内。
  for (const dTrue of [60, 100]) {
    const sp = alignFrames(
      { pixelData: sa, width: W, height: H },
      { pixelData: makeFrame(sgt, dTrue, 4004, 1.0), width: W, height: H }, 8, 42);
    check(`稀疏页滚动 ${dTrue}px → 像素抛光后 useD 落真值 ±1px`,
      sp.hasMeasurablePeak && Math.abs(sp.useD - dTrue) <= 1,
      `useD=${sp.useD} d=${sp.d} level=${sp.level} reason=${sp.reason}`);
  }
  // 近空白页（大段留白 + 几条淡色线）：内容行不足 → 跳过检测，走正常对齐链
  function blankishGT(seed) {
    const data = new Uint8ClampedArray(W * GT_H * 4);
    for (let i = 0; i < data.length; i += 4) { data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = 255; }
    for (let k = 0; k < 12; k++) {
      const y = 100 + k * Math.floor(GT_H / 13);
      for (let x = 30; x < 200; x++) { const i = (y * W + x) * 4; data[i] = 236; data[i + 1] = 239; data[i + 2] = 244; }
      for (let x = 30; x < 220; x++) if (hash2(x, y + 20, seed + k) < 0.25) {
        const i = ((y + 20) * W + x) * 4;
        data[i] = 201; data[i + 1] = 207; data[i + 2] = 217;
      }
    }
    return data;
  }
  const bgt = blankishGT(888);
  const ba = makeFrame(bgt, 0, 1001, 1.0);
  const bb = makeFrame(bgt, 30, 2002, 1.0);
  const blankMove = alignFrames(
    { pixelData: ba, width: W, height: H },
    { pixelData: bb, width: W, height: H }, 8, 42);
  check('近空白页真实滚动 30px → 不判 nearDuplicate（内容行不足跳过检测）',
    blankMove.reason !== 'nearDuplicate',
    `level=${blankMove.level} reason=${blankMove.reason} useD=${blankMove.useD}`);
}

console.log(`\n=== 汇总: ${passed} passed, ${failed} failed ===`);
process.exitCode = failed > 0 ? 1 : 0;
