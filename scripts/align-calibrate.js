#!/usr/bin/env node
'use strict';
/**
 * align-calibrate.js — 设计 6.3 阈值标定（真实 q60 → q0.92 二次编码链）
 *
 * 与工程师自测的区别：这里每一对帧都来自 Playwright/Chrome 原生 JPEG 编码，
 * 走完整 processManualRecordedFrames + stitchCapturedFrames，最终**只测输出图**。
 * 阈值通过 H.setAlignCfg 注入 ALIGN_CFG（不改 src/ 一行）。
 *
 * 覆盖设计外的 MIN_HIGH_OVERLAP_RATIO=0.35 与 z-score 逐维标准化后的
 * NCC_STRONG / NCC_ACCEPT / PEAK_MARGIN / PRIOR_LAMBDA 实际分布。
 *
 * 用法：
 *   node scripts/align-calibrate.js --src /tmp/ss-candidate-xxx \
 *       --fixtures /tmp/ss-align-fixtures --out /tmp/ss-calibration
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const H = require('./align-harness');
const { loadFixture } = require('./align-measure');

const MEASURE_PY = path.join(__dirname, 'align-image-measure.py');

const GRID = [
  { id: 'baseline', overrides: {} },
  { id: 'ncc060', overrides: { NCC_STRONG: 0.60 } },
  { id: 'ncc085', overrides: { NCC_STRONG: 0.85 } },
  { id: 'accept045', overrides: { NCC_ACCEPT: 0.45 } },
  { id: 'accept065', overrides: { NCC_ACCEPT: 0.65 } },
  { id: 'margin004', overrides: { PEAK_MARGIN: 0.04 } },
  { id: 'margin014', overrides: { PEAK_MARGIN: 0.14 } },
  { id: 'overlap020', overrides: { MIN_HIGH_OVERLAP_RATIO: 0.20 } },
  { id: 'overlap050', overrides: { MIN_HIGH_OVERLAP_RATIO: 0.50 } },
  { id: 'prior000', overrides: { PRIOR_LAMBDA: 0 } },
  { id: 'prior006', overrides: { PRIOR_LAMBDA: 0.06 } },
  { id: 'loose-all', overrides: { NCC_STRONG: 0.60, NCC_ACCEPT: 0.45, PEAK_MARGIN: 0.04, PRIOR_LAMBDA: 0, MIN_HIGH_OVERLAP_RATIO: 0.20 } },
  { id: 'strict-all', overrides: { NCC_STRONG: 0.85, NCC_ACCEPT: 0.65, PEAK_MARGIN: 0.14, PRIOR_LAMBDA: 0.06, MIN_HIGH_OVERLAP_RATIO: 0.50 } }
];

function parseArgs(argv) {
  const a = {
    src: '', fixtures: '/tmp/ss-align-fixtures', out: '/tmp/ss-calibration',
    cases: ['A', 'B1', 'B3', 'B4', 'A-lowconf'], timeoutMs: 600000
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--src') { a.src = path.resolve(v); i++; }
    else if (k === '--fixtures') { a.fixtures = path.resolve(v); i++; }
    else if (k === '--out') { a.out = path.resolve(v); i++; }
    else if (k === '--cases') { a.cases = v.split(',').map(s => s.trim()).filter(Boolean); i++; }
    else if (k === '--timeout') { a.timeoutMs = Number(v); i++; }
  }
  if (!a.src) throw new Error('必须指定 --src（代码快照目录）');
  return a;
}

function buf(dataUrl) {
  const i = dataUrl.indexOf(',');
  return Buffer.from(dataUrl.slice(i + 1), 'base64');
}

function measure(gtPath, outPath, metaPath, jsonPath) {
  const py = spawnSync('python3', [MEASURE_PY, '--gt', gtPath, '--out', outPath,
    '--meta', metaPath, '--json', jsonPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (py.status !== 0) return { error: String(py.stderr || py.stdout).slice(0, 1000) };
  return JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
}

function compact(m, p) {
  const st = (p && p.processed && p.processed.stats) || {};
  const al = (p && p.processed && p.alignStats) || {};
  const r = (p && p.stitchResult) || {};
  return {
    ghostRate: m.metric1_ghostRate,
    inkGhostRate: m.metric1b_inkWeightedGhostRate,
    seamInkMean: (m.metric1b_seamInkWindowMeanAbsDiff || {}).mean,
    misalignedRatio: m.metric2_misalignedPixelRatio,
    heightDiffPx: m.metric4_heightDiffPx,
    heightFidelity: m.metric4_heightFidelity,
    boundaryMatched: (m.metric3_boundary || {}).matchedBoundaries,
    boundaryGT: (m.metric3_boundary || {}).gtBoundaryCount,
    hintRows: (m.metric5_forgedContent || {}).hintRowCount,
    forgedRows: (m.metric5_forgedContent || {}).forgedRows,
    // 以下为诊断量，非断言
    tooSmall: st.tooSmall, duplicate: st.duplicate,
    HIGH: st.contentSourced, LOW: st.unverifiedSeams, FAIL: st.alignFailed,
    seamIssues: Array.isArray(p.processed.seamIssues) ? p.processed.seamIssues.length : null,
    unverifiedSeamsInResult: r.unverifiedSeams,
    avgNcc: al.avgNcc, avgMargin: al.avgMargin,
    totalMs: p.timings && p.timings.totalMs
  };
}

async function main() {
  const args = parseArgs(process.argv);
  fs.mkdirSync(args.out, { recursive: true });
  const browser = await H.createBrowser();
  const { page, ctx } = await H.createPage(browser, { timeoutMs: args.timeoutMs });
  const report = {
    generatedAt: new Date().toISOString(), srcDir: args.src,
    fixturesDir: args.fixtures, cases: args.cases,
    note: '真实 q60→q0.92 链；只把输出图测量值作为判据，HIGH/LOW/FAIL 等仅作诊断量；不改 src/；合成 ≠ 真机',
    grid: [], rows: []
  };
  try {
    const loaded = await H.loadModules(page, args.src);
    report.harness = { importOrder: loaded.order, warnings: loaded.warnings, api: loaded.api };
    // 取基线 ALIGN_CFG 全量值，用于每个配置前完整复位（避免上一轮残留）
    const base = await H.setAlignCfg(page, {});
    if (!base.available) throw new Error('ALIGN_CFG 不可注入，标定无法进行');
    const baselineCfg = base.effective;
    report.baselineAlignCfg = baselineCfg;

    for (const g of GRID) {
      const applied = await H.setAlignCfg(page, Object.assign({}, baselineCfg, g.overrides));
      report.grid.push({ id: g.id, overrides: g.overrides, applied: applied.available });
      for (const name of args.cases) {
        const dir = path.join(args.out, g.id, name);
        fs.mkdirSync(dir, { recursive: true });
        const fx = loadFixture(path.join(args.fixtures, name));
        await H.installFixture(page, fx);
        const p = await H.runPipeline(page);
        if (p.error) {
          report.rows.push({ config: g.id, case: name, error: p.error });
          continue;
        }
        fs.writeFileSync(path.join(dir, 'out.png'), buf(p.dataUrl));
        const m = measure(path.join(args.fixtures, name, 'gt.png'),
          path.join(dir, 'out.png'),
          path.join(args.fixtures, name, 'meta.json'),
          path.join(dir, 'metrics.json'));
        report.rows.push({ config: g.id, case: name, ...compact(m, p) });
        console.log(`[calib] ${g.id.padEnd(12)} ${name.padEnd(12)} inkGhost=${m.metric1b_inkWeightedGhostRate} ` +
          `mis=${m.metric2_misalignedPixelRatio} hDiff=${m.metric4_heightDiffPx} ` +
          `H/L/F=${(p.processed.stats || {}).contentSourced}/${(p.processed.stats || {}).unverifiedSeams}/${(p.processed.stats || {}).alignFailed}`);
      }
    }
  } finally {
    await ctx.close(); await browser.close();
  }
  fs.writeFileSync(path.join(args.out, 'calibration.json'), JSON.stringify(report, null, 2));
  // 汇总表：每个配置跨用例的墨迹加权 ghostRate 均值 / 高度偏差均值 / 未校验接缝总数
  const agg = {};
  for (const r of report.rows) {
    if (r.error) continue;
    (agg[r.config] || (agg[r.config] = { n: 0, ink: 0, mis: 0, hAbs: 0, unverified: 0, forged: 0 })).n++;
    const a = agg[r.config];
    a.ink += (r.inkGhostRate || 0); a.mis += (r.misalignedRatio || 0);
    a.hAbs += Math.abs(r.heightFidelity || 0); a.unverified += (r.LOW || 0) + (r.FAIL || 0);
    a.forged += (r.forgedRows || 0);
  }
  const lines = ['| 配置 | 用例数 | 墨迹加权ghostRate均值 | 错位占比均值 | 高度偏差均值 | LOW+FAIL合计 | 伪造行合计 |',
    '|---|---|---|---|---|---|---|'];
  for (const [k, a] of Object.entries(agg)) {
    lines.push(`| ${k} | ${a.n} | ${(a.ink / a.n).toFixed(4)} | ${(a.mis / a.n).toFixed(5)} | ${(a.hAbs / a.n).toFixed(5)} | ${a.unverified} | ${a.forged} |`);
  }
  console.log('\n=== 6.3 标定汇总（数值，非通过/失败结论） ===\n' + lines.join('\n'));
  console.log('\n[calibration] ' + path.join(args.out, 'calibration.json'));
}

module.exports = { GRID, parseArgs, compact };

if (require.main === module) {
  main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
}
