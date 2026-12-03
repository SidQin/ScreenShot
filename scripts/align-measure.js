#!/usr/bin/env node
'use strict';
/**
 * align-measure.js — 端到端合成回归 + **只测输出图**的测量器
 *
 * 流程（设计 6.1）：
 *   fixture(GT.png + q60 帧 + 元数据) → 浏览器内按 background.js importScripts
 *   顺序加载模块（含新增 src/content-align.js）→ mock chrome.* →
 *   processManualRecordedFrames → stitchCapturedFrames → 输出图 out.png
 *   → Pillow 只对 out.png 与 GT.png 做像素测量（6.2 指标 1–5）
 *   → 静态检查（指标 7/10）+ 契约核对（指标 6）+ 自动模式 strict:false 回归对照。
 *
 * 铁律：**不以 positions[] / d / ncc / 行距分布等中间量作通过/失败断言**；
 * 本脚本只输出测量数值，不输出「通过/全绿/达到预期」等结论。
 * 合成通过 ≠ 真机通过。
 *
 * 用法：
 *   node scripts/align-measure.js --src /tmp/ss-baseline-20261120 \
 *       --fixtures /tmp/ss-align-fixtures --cases A,B1,B2 --out /tmp/ss-results \
 *       --with-reference --with-auto
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const H = require('./align-harness');
const S = require('./align-synth');

const ROOT = H.ROOT;
const MEASURE_PY = path.join(__dirname, 'align-image-measure.py');
const DEFAULT_CASES = ['A', 'A-clean', 'B1', 'B2', 'B3', 'B4', 'B4-identical',
  'blank', 'bounce', 'bottom-jitter', 'page-scroll', 'size-change', 'gap'];
// load720（720 帧满负载）默认不跑，需 --cases load720 显式指定（体积/耗时较大）。

function parseArgs(argv) {
  const a = {
    src: ROOT,
    fixtures: '/tmp/ss-align-fixtures',
    out: '/tmp/ss-align-results',
    cases: DEFAULT_CASES.slice(),
    withReference: false,
    withAuto: true,
    skipStatic: false,
    measureOnly: false,
    generate: false,
    fullFinish: false,
    alignCfg: null,
    jpegQuality: null,
    label: '',
    timeoutMs: 600000
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--src') { a.src = path.resolve(v); i++; }
    else if (k === '--fixtures') { a.fixtures = path.resolve(v); i++; }
    else if (k === '--out') { a.out = path.resolve(v); i++; }
    else if (k === '--cases') { a.cases = v.split(',').map(s => s.trim()).filter(Boolean); i++; }
    else if (k === '--label') { a.label = v; i++; }
    else if (k === '--with-reference') a.withReference = true;
    else if (k === '--with-auto') a.withAuto = true;
    else if (k === '--no-auto') a.withAuto = false;
    else if (k === '--skip-static') a.skipStatic = true;
    else if (k === '--measure-only') a.measureOnly = true;
    else if (k === '--generate') a.generate = true;
    else if (k === '--full-finish') a.fullFinish = true;
    else if (k === '--cfg') { a.alignCfg = JSON.parse(v); i++; }
    else if (k === '--jpeg-quality') { a.jpegQuality = Number(v); i++; }
    else if (k === '--timeout') { a.timeoutMs = Number(v); i++; }
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function loadFixture(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const fm = JSON.parse(fs.readFileSync(path.join(dir, 'frames.json'), 'utf8'));
  const bin = JSON.parse(fs.readFileSync(path.join(dir, 'frames.bin.json'), 'utf8'));
  if (fm.length !== bin.length) throw new Error('frames.json / frames.bin.json 长度不一致: ' + dir);
  const frames = fm.map((f, i) => ({ ...f, data: bin[i] }));
  return { meta, frames };
}

function dataUrlToBuffer(dataUrl) {
  const i = dataUrl.indexOf(',');
  if (i < 0) throw new Error('非法 dataUrl');
  return Buffer.from(dataUrl.slice(i + 1), 'base64');
}

/* ───────────────────────── 静态检查（指标 7 / 10） ───────────────────────── */

function extractFunctionBody(src, name) {
  const start = src.indexOf('function ' + name);
  if (start < 0) return null;
  let brace = src.indexOf('{', start);
  if (brace < 0) return null;
  let depth = 0;
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(brace + 1, i);
    }
  }
  return null;
}

/* 指标 7 精确口径：按函数名/常量名定位主决策路径，逐行扫描调用表达式，
   排除函数定义行与注释行；不硬编码行号（行号随注释增删漂移）。 */
const RETIRED_FNS = [
  'estimateRowPitch', 'refineByPhase', 'detectRowPhase', 'wrapHalfPitch', 'refineDelta',
  'tryContainerMatch', 'tryScrollMatch', 'tryMatch',
  'denseOverlapScore', 'denseScore', 'quickDenseScore', 'measureOffset'
];

function _codeOnlyLine(line) {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('*/')) return '';
  const idx = line.indexOf('//');
  const code = idx >= 0 ? line.slice(0, idx) : line;
  // 排除函数定义行（退役函数体可保留，不算调用）
  if (/^\s*(async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/.test(code)) return '';
  return code;
}

function staticCheckMetric7(srcDir) {
  const mcPath = path.join(srcDir, 'src', 'manual-capture.js');
  if (!fs.existsSync(mcPath)) return { available: false };
  const mc = fs.readFileSync(mcPath, 'utf8');
  const body = extractFunctionBody(mc, 'processManualRecordedFrames') || '';
  const loopRe = /for\s*\(\s*let\s+i\s*=\s*0\s*;\s*i\s*<\s*frames\.length\s*;\s*i\+\+\s*\)/;
  const loopM = loopRe.exec(body);
  const loopStart = loopM ? loopM.index : 0;
  let pushIdx = body.lastIndexOf('positions.push(nextPos)');
  if (pushIdx < 0) pushIdx = body.lastIndexOf('positions.push(');
  const segEnd = pushIdx > loopStart ? Math.min(body.length, pushIdx + 240) : body.length;
  const segment = body.slice(loopStart, segEnd);
  const codeLines = segment.split('\n').map(_codeOnlyLine);

  const retiredCalls = {};
  for (const fn of RETIRED_FNS) {
    const re = new RegExp('\\b' + fn + '\\s*\\(', 'g');
    retiredCalls[fn] = codeLines.reduce((n, l) => n + ((l.match(re) || []).length), 0);
  }
  const totalRetiredCalls = Object.values(retiredCalls).reduce((a, b) => a + b, 0);

  const forbiddenPatterns = {
    'pos + wrapHalfPitch(...)': /pos\s*\+\s*wrapHalfPitch\s*\(/,
    'delta = refined': /delta\s*=\s*refined/,
    correctedPos: /\bcorrectedPos\b/,
    basePhase: /\bbasePhase\b/,
    rowPitch: /\browPitch\b/,
    'positions.push(finalPos)': /positions\.push\(\s*finalPos\s*\)/,
    'phase-corrected absolute pos': /correctedPos|basePhase|rowPitch/
  };
  const forbiddenHits = {};
  for (const [k, re] of Object.entries(forbiddenPatterns)) {
    const g = new RegExp(re.source, 'g');
    forbiddenHits[k] = codeLines.reduce((n, l) => n + ((l.match(g) || []).length), 0);
  }

  // d 的赋值来源（逐行收集 RHS，供人工核对「唯一来源」）
  const dRhs = [];
  for (const l of codeLines) {
    const m = l.match(/\bd\s*=\s*([^;]+)/);
    if (m) dRhs.push(m[1].trim().slice(0, 120));
  }
  const dSource = {
    dAssignmentCount: dRhs.length,
    dAssignmentRhs: dRhs,
    usesAlignUseD: /d\s*=\s*align\.useD/.test(segment),
    computePriorDeltaCalls: (codeLines.join('\n').match(/\bcomputePriorDelta\s*\(/g) || []).length,
    alignFnCalls: (codeLines.join('\n').match(/\balignFn\s*\(/g) || []).length,
    detectFrozenHeaderCalls: (codeLines.join('\n').match(/\bdetectFrozenHeader\s*\(/g) || []).length,
    noRetiredCallInDPath: totalRetiredCalls === 0
  };

  // 可选加速开关：全文件扫布尔默认值
  const switchHits = [];
  const swRe = /\b(ALIGN_USE_[A-Z_]+|USE_PHASE[A-Z_]*|PHASE_HINT[A-Z_]*)\b\s*[:=]\s*(true|false)/g;
  let sm;
  while ((sm = swRe.exec(mc)) !== null) switchHits.push({ name: sm[1], value: sm[2] });
  const accelerationSwitches = {
    found: switchHits,
    allDefaultFalse: switchHits.length > 0 ? switchHits.every(s => s.value === 'false') : null
  };

  // 退役函数体仍保留（允许），但不得在主决策路径被调用
  const defCounts = {};
  for (const fn of RETIRED_FNS) {
    const re = new RegExp('^\\s*function\\s+' + fn + '\\s*\\(', 'gm');
    defCounts[fn] = (mc.match(re) || []).length;
  }

  // 用例分叉检查：src 中不得出现任何合成用例名 / 内容类型名
  const caseTokens = ['A-sparse', 'A-lowconf', 'A-20step', 'B1', 'B2', 'B3', 'B4',
    'structureless', 'mixed-row', 'cards-flow', 'similar-identical'];
  const allSrc = fs.readdirSync(path.join(srcDir, 'src'))
    .filter(f => f.endsWith('.js'))
    .map(f => fs.readFileSync(path.join(srcDir, 'src', f), 'utf8')).join('\n');
  const caseTokenHits = caseTokens.filter(t => allSrc.includes(t));

  return {
    available: true,
    locatedBy: '函数名 + 常量名（for(let i=0;i<frames.length;i++) → positions.push(nextPos)），未硬编码行号',
    loopFound: !!loopM,
    pushFound: pushIdx > loopStart,
    segmentLength: segment.length,
    retiredFnDefinitionsLeftInFile: defCounts,
    retiredCallCountsInMainDecisionPath: retiredCalls,
    totalRetiredCallsInMainDecisionPath: totalRetiredCalls,
    forbiddenPatternHits: forbiddenHits,
    dSource,
    accelerationSwitches,
    caseSpecificBranchTokensFound: caseTokenHits,
    note: '退役函数体可保留；断言口径为「主决策路径内调用表达式数=0」，而非「文件中不存在标识符」'
  };
}

function staticChecks(srcDir, importOrder) {
  const out = { nodeCheck: [], mainDecisionPath: {}, contractStatic: {}, importOrder, metric7: null };
  const files = [];
  const bg = path.join(srcDir, 'background.js');
  if (fs.existsSync(bg)) files.push(bg);
  const srcPath = path.join(srcDir, 'src');
  if (fs.existsSync(srcPath)) {
    for (const f of fs.readdirSync(srcPath).filter(x => x.endsWith('.js')).sort()) {
      files.push(path.join(srcPath, f));
    }
  }
  const scriptDir = path.join(ROOT, 'scripts');
  for (const f of fs.readdirSync(scriptDir).filter(x => x.endsWith('.js')).sort()) {
    files.push(path.join(scriptDir, f));
  }
  for (const f of files) {
    try {
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
      out.nodeCheck.push({ file: path.relative(ROOT, f), ok: true });
    } catch (e) {
      out.nodeCheck.push({ file: path.relative(ROOT, f), ok: false, error: String(e.stderr || e).slice(0, 500) });
    }
  }
  out.nodeCheckFailed = out.nodeCheck.filter(x => !x.ok).length;

  const mcPath = path.join(srcDir, 'src', 'manual-capture.js');
  const mc = fs.existsSync(mcPath) ? fs.readFileSync(mcPath, 'utf8') : '';
  const body = extractFunctionBody(mc, 'processManualRecordedFrames');
  const banned = ['estimateRowPitch', 'detectRowPhase', 'wrapHalfPitch', 'refineByPhase'];
  out.mainDecisionPath = {
    extracted: !!body,
    bodyLength: body ? body.length : 0,
    bannedCallCounts: Object.fromEntries(banned.map(n => [n, body ? (body.match(new RegExp('\\b' + n + '\\s*\\(', 'g')) || []).length : -1])),
    bannedOccurrences: body ? (body.match(new RegExp('\\b(' + banned.join('|') + ')\\b', 'g')) || []).length : -1
  };
  const caPath = path.join(srcDir, 'src', 'content-align.js');
  out.contractStatic = {
    contentAlignFileExists: fs.existsSync(caPath),
    contentAlignInImportOrder: importOrder.some(x => x.includes('content-align')),
    processReturnsAlignStats: /\balignStats\b/.test(mc),
    processReturnsSeamIssues: /\bseamIssues\b/.test(mc),
    diagnosticsAlign: /align\s*:\s*\{/.test(mc),
    gapFillModeHint: /gapFillMode\s*:\s*'hint'/.test(mc),
    unverifiedSeams: (() => {
      const f = path.join(srcDir, 'src', 'canvas-stitch.js');
      return fs.existsSync(f) ? /unverifiedSeams/.test(fs.readFileSync(f, 'utf8')) : false;
    })()
  };
  out.metric7 = staticCheckMetric7(srcDir);
  // 所有用例共用同一份代码 / 同一常量集合的可核验指纹
  const srcFiles = [path.join(srcDir, 'background.js')]
    .concat(fs.readdirSync(path.join(srcDir, 'src')).filter(f => f.endsWith('.js'))
      .sort().map(f => path.join(srcDir, 'src', f)))
    .filter(f => fs.existsSync(f));
  const digest = srcFiles.map(f => path.basename(f) + ':' + sha256(fs.readFileSync(f))).join('|');
  out.srcDirSha256 = sha256(Buffer.from(digest));
  out.srcFileCount = srcFiles.length;
  return out;
}

/* ───────────────────────── 契约核对（指标 6，只报字段有无） ───────────────────────── */

function contractCheck(pipeline) {
  if (!pipeline || pipeline.error) return { available: false, error: pipeline && pipeline.error };
  const p = pipeline.processed || {};
  const r = pipeline.stitchResult || {};
  const d = pipeline.diagnostics || {};
  const texts = [pipeline.message || '', ...(pipeline.stateMessages || []).map(m => JSON.stringify(m))].join(' | ');
  return {
    available: true,
    processReturnKeys: p.keys || [],
    processHasSeamIssues: p.seamIssues !== null && p.seamIssues !== undefined,
    processHasAlignStats: p.alignStats !== null && p.alignStats !== undefined,
    stitchResultKeys: Object.keys(r),
    stitchHasUnverifiedSeams: Object.prototype.hasOwnProperty.call(r, 'unverifiedSeams'),
    stitchUnverifiedSeamsCount: r.unverifiedSeams === undefined ? null : r.unverifiedSeams,
    seamIssuesCount: Array.isArray(p.seamIssues) ? p.seamIssues.length : null,
    alignStats: p.alignStats || null,
    stitchGapFillMode: r.gapFillMode === undefined ? null : r.gapFillMode,
    stitchGapCounters: {
      gapCount: r.gapCount === undefined ? null : r.gapCount,
      gapPixels: r.gapPixels === undefined ? null : r.gapPixels,
      filledGaps: r.filledGaps === undefined ? null : r.filledGaps,
      hintedGaps: r.hintedGaps === undefined ? null : r.hintedGaps,
      blankGaps: r.blankGaps === undefined ? null : r.blankGaps
    },
    diagnosticsAlignPresent: !!d.align,
    diagnosticsAlign: d.align || null,
    diagnosticsDriftSpeedGapsPreserved: !!(d.drift && d.speed && d.gaps),
    hintTextPresentInMessages: /未校验|未录到|请慢速重录|接缝/.test(texts),
    hintMessageSamples: (pipeline.stateMessages || []).slice(-3).map(m => m && m.message).filter(Boolean)
  };
}

/* ───────────────────────── 单用例执行 ───────────────────────── */

async function runCase(page, name, args, dirs, shared) {
  const fixtureDir = path.join(args.fixtures, name);
  const caseOut = path.join(args.out, name);
  fs.mkdirSync(caseOut, { recursive: true });
  const fixture = loadFixture(fixtureDir);
  await H.installFixture(page, fixture);

  const pipeline = await H.runPipeline(page);
  const rec = {
    case: name,
    meta: {
      gtWidth: fixture.meta.gtWidth, gtHeight: fixture.meta.gtHeight,
      frameHeight: fixture.meta.frameHeight, headerH: fixture.meta.headerH,
      frameCount: fixture.meta.frameCount, priorMode: fixture.meta.priorMode,
      priorRatio: fixture.meta.priorRatio, scrollMode: fixture.meta.scrollMode,
      body: fixture.meta.body, notes: fixture.meta.notes
    },
    fixtureDir, caseOut
  };

  if (pipeline.error) {
    rec.error = pipeline.error;
    return rec;
  }
  const outBuf = dataUrlToBuffer(pipeline.dataUrl);
  fs.writeFileSync(path.join(caseOut, 'out.png'), outBuf);
  rec.output = { bytes: outBuf.length, sha256: sha256(outBuf) };
  rec.pipeline = {
    timings: pipeline.timings,
    processedChunks: pipeline.processed.chunks,
    headerHDetected: pipeline.processed.headerH,
    stats: pipeline.processed.stats,
    gapSpans: pipeline.processed.gapSpans,
    seamIssues: pipeline.processed.seamIssues,
    alignStats: pipeline.processed.alignStats,
    stitchResult: pipeline.stitchResult,
    diagnostics: pipeline.diagnostics,
    gapStats: pipeline.gapStats,
    message: pipeline.message,
    pageErrors: pipeline.pageErrors
  };
  rec.contract = contractCheck(pipeline);

  // 诊断观测（明确标注：中间量只作诊断输出，不作通过/失败断言）
  const st = pipeline.processed.stats || {};
  const al = pipeline.processed.alignStats || {};
  const dg = (pipeline.diagnostics && pipeline.diagnostics.align) || {};
  rec.diagnosticsObservation = {
    note: '以下为诊断量，非断言；验收判据只取输出图与 GT 的像素测量',
    totalFrames: st.total ?? null,
    acceptedChunks: pipeline.processed.chunks,
    duplicate: st.duplicate ?? null,
    tooSmall: st.tooSmall ?? null,
    noOverlap: st.noOverlap ?? null,
    weakMatch: st.weakMatch ?? null,
    contentSourced_HIGH: st.contentSourced ?? al.contentSourced ?? dg.contentSourced ?? null,
    unverifiedSeams_LOW: st.unverifiedSeams ?? al.unverifiedSeams ?? dg.unverifiedSeams ?? null,
    alignFailed_FAIL: st.alignFailed ?? al.alignFailed ?? dg.alignFailed ?? null,
    seamIssuesCount: rec.contract.seamIssuesCount,
    resultUnverifiedSeams: pipeline.stitchResult.unverifiedSeams ?? null,
    diagnosticsAlign: dg,
    gapStatsHint: (pipeline.gapStats && pipeline.gapStats.hint) || ''
  };

  // 指标 6：完整 finishManualRegionCapture 路径下的「完成提示 / diagnostics」核对
  if (args.fullFinish) {
    try {
      const ff = await H.runFullFinish(page);
      if (ff.error) {
        rec.fullFinish = { error: ff.error };
      } else {
        const ffBuf = ff.dataUrl ? dataUrlToBuffer(ff.dataUrl) : null;
        if (ffBuf) fs.writeFileSync(path.join(caseOut, 'out-finish.png'), ffBuf);
        const texts = [ff.message || '', ...(ff.stateMessages || []).map(m => m && m.message || '')].join(' | ');
        rec.fullFinish = {
          result: ff.result,
          timings: ff.timings,
          outputSha256: ffBuf ? sha256(ffBuf) : null,
          outputBytes: ffBuf ? ffBuf.length : null,
          message: ff.message,
          gapStats: ff.gapStats,
          diagnostics: ff.diagnostics,
          hintTextPresentInCompletion: /未校验|未录到|请慢速重录|接缝/.test(texts),
          stateMessages: ff.stateMessages,
          pageErrors: ff.pageErrors
        };
        rec.contract.fullFinishDiagnosticsAlign = !!(ff.diagnostics && ff.diagnostics.align);
        rec.contract.fullFinishHintPresent = rec.fullFinish.hintTextPresentInCompletion;
      }
    } catch (e) { rec.fullFinish = { error: String(e) }; }
  }

  // 噪声地板：真值 positions 的对照输出图（同样是输出图测量，非中间量断言）
  if (args.withReference) {
    try {
      const ref = await H.runReference(page);
      if (!ref.error) {
        const refBuf = dataUrlToBuffer(ref.dataUrl);
        fs.writeFileSync(path.join(caseOut, 'out-reference.png'), refBuf);
        rec.reference = { bytes: refBuf.length, sha256: sha256(refBuf), stitchResult: ref.stitchResult, timings: ref.timings };
      } else rec.reference = { error: ref.error };
    } catch (e) { rec.reference = { error: String(e) }; }
  }

  // 自动模式 strict:false 回归对照（跨版本比对输出图 sha256）
  if (args.withAuto) {
    try {
      const auto = await H.runAutoMode(page, { frameCount: 4 });
      if (!auto.error) {
        const autoBuf = dataUrlToBuffer(auto.dataUrl);
        fs.writeFileSync(path.join(caseOut, 'auto-strict-false.png'), autoBuf);
        rec.auto = { bytes: autoBuf.length, sha256: sha256(autoBuf), stitchResult: auto.stitchResult };
      } else rec.auto = { error: auto.error };
    } catch (e) { rec.auto = { error: String(e) }; }
  }

  // 只测输出图：Pillow 像素测量
  const pyArgs = [MEASURE_PY,
    '--gt', path.join(fixtureDir, 'gt.png'),
    '--out', path.join(caseOut, 'out.png'),
    '--meta', path.join(fixtureDir, 'meta.json'),
    '--json', path.join(caseOut, 'metrics.json'),
    '--diff-png', path.join(caseOut, 'diff.png')];
  if (args.withReference && rec.reference && !rec.reference.error) {
    pyArgs.push('--out-ref', path.join(caseOut, 'out-reference.png'));
  }
  const py = spawnSync('python3', pyArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (py.status !== 0) {
    rec.measureError = String(py.stderr || py.stdout || '').slice(0, 2000);
  } else {
    rec.metrics = JSON.parse(fs.readFileSync(path.join(caseOut, 'metrics.json'), 'utf8'));
  }
  return rec;
}

/* ───────────────────────── 仅重测已有输出图 ───────────────────────── */

function measureExisting(name, args) {
  const fixtureDir = path.join(args.fixtures, name);
  const caseOut = path.join(args.out, name);
  const outPath = path.join(caseOut, 'out.png');
  if (!fs.existsSync(outPath)) return { case: name, error: '缺少 out.png，无法重测', caseOut };
  const pyArgs = [MEASURE_PY,
    '--gt', path.join(fixtureDir, 'gt.png'), '--out', outPath,
    '--meta', path.join(fixtureDir, 'meta.json'),
    '--json', path.join(caseOut, 'metrics.json'),
    '--diff-png', path.join(caseOut, 'diff.png')];
  const refPath = path.join(caseOut, 'out-reference.png');
  if (fs.existsSync(refPath)) pyArgs.push('--out-ref', refPath);
  const py = spawnSync('python3', pyArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (py.status !== 0) return { case: name, measureError: String(py.stderr || py.stdout).slice(0, 2000), caseOut };
  const meta = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'meta.json'), 'utf8'));
  return {
    case: name,
    meta: { gtWidth: meta.gtWidth, gtHeight: meta.gtHeight, frameCount: meta.frameCount, notes: meta.notes },
    metrics: JSON.parse(fs.readFileSync(path.join(caseOut, 'metrics.json'), 'utf8')),
    caseOut
  };
}

/* ───────────────────────── 报告输出 ───────────────────────── */

function fmt(v, digits = 4) {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  return typeof v === 'number' ? v.toFixed(digits) : String(v);
}

function printTable(report) {
  const rows = [];
  rows.push('| 用例 | ghostRate | 墨迹加权 ghostRate | 重影接缝/总 | 错位像素占比 | 高度差(px) | 高度偏差 | 边界匹配/GT | hint行 | 伪造行 | 总耗时(ms) | 备注 |');
  rows.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [name, r] of Object.entries(report.cases)) {
    const m = r.metrics || {};
    const b = m.metric3_boundary || {};
    const f = m.metric5_forgedContent || {};
    rows.push('| ' + [
      name,
      fmt(m.metric1_ghostRate, 4),
      fmt(m.metric1b_inkWeightedGhostRate, 4),
      `${m.metric1_ghostSeams === undefined ? '-' : m.metric1_ghostSeams}/${m.metric1_totalSeams === undefined ? '-' : m.metric1_totalSeams}`,
      fmt(m.metric2_misalignedPixelRatio, 5),
      m.metric4_heightDiffPx === undefined ? '-' : m.metric4_heightDiffPx,
      fmt(m.metric4_heightFidelity, 5),
      `${b.matchedBoundaries === undefined ? '-' : b.matchedBoundaries}/${b.gtBoundaryCount === undefined ? '-' : b.gtBoundaryCount}`,
      f.hintRowCount === undefined ? '-' : f.hintRowCount,
      f.forgedRows === undefined ? '-' : f.forgedRows,
      r.pipeline && r.pipeline.timings ? r.pipeline.timings.totalMs : '-',
      r.error ? ('ERR ' + r.error.slice(0, 60)) : (r.measureError ? ('MEASURE-ERR ' + r.measureError.slice(0, 60)) : (r.meta && r.meta.notes ? r.meta.notes.slice(0, 40) : ''))
    ].join(' | ') + ' |');
  }
  console.log('\n=== 输出图测量数值（仅数值，不作通过/失败结论） ===\n');
  console.log(rows.join('\n'));
  console.log('\n说明：合成通过 ≠ 真机通过；上表全部来自最终输出图与 GT 的像素比对，未使用 positions[]/d/ncc 等中间量。');
}

function printDiagnostics(report) {
  const rows = [];
  rows.push('| 用例 | 帧数/采用 | tooSmall | duplicate | HIGH(contentSourced) | LOW(unverified) | FAIL(alignFailed) | seamIssues | result.unverifiedSeams | 完成提示 |');
  rows.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const [name, r] of Object.entries(report.cases)) {
    const d = r.diagnosticsObservation || {};
    const ff = r.fullFinish || {};
    rows.push('| ' + [
      name,
      `${d.totalFrames ?? '-'}/${d.acceptedChunks ?? '-'}`,
      d.tooSmall ?? '-', d.duplicate ?? '-',
      d.contentSourced_HIGH ?? '-', d.unverifiedSeams_LOW ?? '-', d.alignFailed_FAIL ?? '-',
      d.seamIssuesCount ?? '-', d.resultUnverifiedSeams ?? '-',
      ff.hintTextPresentInCompletion === undefined ? '-' : (ff.hintTextPresentInCompletion ? '有' : '无')
    ].join(' | ') + ' |');
  }
  console.log('\n=== 诊断观测（中间量，明确不作通过/失败断言） ===\n');
  console.log(rows.join('\n'));
}

/* ───────────────────────── main ───────────────────────── */

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log('用法: node scripts/align-measure.js --src DIR --fixtures DIR --cases A,B1 --out DIR\n' +
      '  可选: --with-reference --with-auto/--no-auto --full-finish --skip-static\n' +
      '        --generate [--jpeg-quality 0.6] --cfg \'{"NCC_STRONG":0.8}\' --measure-only\n' +
      '        --label STRING --timeout MS\n' +
      '  --src 指向代码目录（快照或工作区）；--measure-only 复用已有 out.png 重测。');
    return;
  }
  fs.mkdirSync(args.out, { recursive: true });
  for (const n of args.cases) {
    if (!S.CASES[n]) throw new Error('未知用例: ' + n);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    srcDir: args.src,
    label: args.label || path.basename(args.src),
    fixturesDir: args.fixtures,
    cases: {},
    notes: '只测最终输出图；不对任何代码下通过/失败结论；合成通过 ≠ 真机通过。'
  };

  // 可选：现场生成 fixtures
  if (args.generate) {
    const browser = await H.createBrowser();
    const { page, ctx } = await H.createPage(browser, { timeoutMs: args.timeoutMs });
    try {
      for (const name of args.cases) {
        await S.generateOne(page, name, args.fixtures, null, args.jpegQuality);
        console.log('[synth] 生成 ' + name);
      }
    } finally { await ctx.close(); await browser.close(); }
  }

  if (args.measureOnly) {
    for (const name of args.cases) {
      report.cases[name] = measureExisting(name, args);
      const m = report.cases[name].metrics || {};
      console.log(`[measure-only] ${name}: ghostRate=${fmt(m.metric1_ghostRate)} 墨迹加权=${fmt(m.metric1b_inkWeightedGhostRate)}`);
    }
    fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify(report, null, 2));
    printTable(report);
    printDiagnostics(report);
    console.log('\n[report] ' + path.join(args.out, 'report.json'));
    return;
  }

  const browser = await H.createBrowser();
  const { page, ctx, logs, errors } = await H.createPage(browser, { timeoutMs: args.timeoutMs });
  try {
    const loaded = await H.loadModules(page, args.src);
    report.harness = {
      playwrightModule: H.resolvePlaywright(),
      chromeChannel: 'chrome (系统 Chrome，channel:\'chrome\'，免下载)',
      userAgent: await page.evaluate(() => navigator.userAgent),
      importOrder: loaded.order,
      injected: loaded.injected,
      warnings: loaded.warnings,
      api: loaded.api
    };
    console.log('[harness] importScripts 顺序: ' + loaded.order.join(' → '));
    if (loaded.warnings.length) console.log('[harness] 警告: ' + JSON.stringify(loaded.warnings));
    if (args.alignCfg) {
      report.alignCfgOverride = { requested: args.alignCfg, applied: await H.setAlignCfg(page, args.alignCfg) };
      console.log('[harness] ALIGN_CFG 覆盖: ' + JSON.stringify(report.alignCfgOverride.applied));
    }
    if (!loaded.api.hasProcess || !loaded.api.hasStitch) {
      throw new Error('processManualRecordedFrames / stitchCapturedFrames 未加载成功');
    }

    for (const name of args.cases) {
      const t0 = Date.now();
      const rec = await runCase(page, name, args, {}, loaded);
      rec.wallMs = Date.now() - t0;
      report.cases[name] = rec;
      const m = rec.metrics || {};
      console.log(`[measure] ${name}: ghostRate=${fmt(m.metric1_ghostRate)} ` +
        `错位=${fmt(m.metric2_misalignedPixelRatio, 5)} 高度差=${m.metric4_heightDiffPx}px ` +
        `耗时=${rec.wallMs}ms${rec.error ? ' ERROR=' + rec.error : ''}`);
      fs.writeFileSync(path.join(args.out, 'logs-' + name + '.txt'),
        logs.map(l => `[${l.type}] ${l.text}`).join('\n') + '\n\nPAGE ERRORS:\n' + errors.join('\n'));
      logs.length = 0; errors.length = 0;
    }
  } finally {
    await ctx.close(); await browser.close();
  }

  if (!args.skipStatic) {
    report.staticCheck = staticChecks(args.src, report.harness.importOrder);
  }
  report.contractSummary = Object.fromEntries(Object.entries(report.cases).map(([k, v]) => [k, v.contract || { available: false }]));

  fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify(report, null, 2));
  printTable(report);
  printDiagnostics(report);
  console.log('\n[report] ' + path.join(args.out, 'report.json'));
  console.log('[static] node --check 失败数: ' + (report.staticCheck ? report.staticCheck.nodeCheckFailed : 'skipped') +
    '；主决策路径相位法调用次数: ' + (report.staticCheck ? report.staticCheck.mainDecisionPath.bannedOccurrences : 'skipped') +
    '；指标7 退役调用总数: ' + (report.staticCheck && report.staticCheck.metric7 ? report.staticCheck.metric7.totalRetiredCallsInMainDecisionPath : 'skipped'));
}

module.exports = { loadFixture, staticChecks, contractCheck, runCase, parseArgs };

if (require.main === module) {
  main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
}
