#!/usr/bin/env node
'use strict';
/**
 * align-synth.js — 合成帧生成器（端到端合成回归 · 用例 A / B / 附加场景）
 *
 * 复现真实流水线（设计 6.1）：
 *   GT 长图 → 按 trueOffset 逐帧裁剪 → 每帧独立 JPEG q60 编码（CDP screencast）
 *   → 浏览器原生解码（createImageBitmap）→ 裁剪到所选区域（pixelData）
 *   → 注入冻结表头带 → q0.92 二次编码由 cropManualScreencastFrame 在流水线内完成
 *   → 产出帧序列（q60 data + 裁帧 pixelData PNG + ts/scrollTop/scrollY/scaleY 元数据）
 *
 * 所有绘制 / 编解码都在真实 Chrome 页面上下文完成（Playwright），
 * 不使用 Node 侧 canvas/sharp/pngjs（环境已确认全部缺失）。
 *
 * 用法：
 *   node scripts/align-synth.js --cases A,B1,B2,B3,B4 --out /tmp/ss-fixtures
 *   node scripts/align-synth.js --list
 */
const fs = require('fs');
const path = require('path');
const H = require('./align-harness');

/* ───────────────────────── 用例配置 ───────────────────────── */

const BASE = {
  viewport: { w: 1000, h: 900 },
  region: { left: 64, top: 80, width: 880, height: 760 },
  headerH: 36,
  gtHeight: 6000,
  minStep: 20, maxStep: 90,
  tinyStepRate: 0.14,       // 复现 positions=[0,8,10,88,...] / [...,1803,1804,...]
  priorMode: 'inject',      // 'inject' | 'correct'
  priorRatio: 0.3,          // scrollTop_k = 0.3 × trueOffset_k + 1~2px 抖动
  scrollMode: 'container',  // 'container' | 'page'(整页滚动 scrollOffsetY)
  body: 'table',
  seed: 20261120,
  jpegQuality: 0.6,  // 6.3 阈值标定：可生成 3 档 JPEG 噪声强度样本
  dumpFrames: true,
  dumpEvery: 10,     // 每帧都记录 pixelDataSha；PNG 落盘按 stride 采样以控制体积
  // 以下为新用例专用开关；未显式配置时全部不生效，保证 A/B 既有 fixture 逐字节不变
  priorJitter: null,       // null=沿用原 1~2px 抖动；0=关闭抖动（稳定复现 priorDelta<8）
  smallStepEvery: 0,       // 每 N 帧强制一个「小步长」；0=关闭
  smallStepValue: 20,      // 小步长像素值（默认 20px，0.3× 先验下 priorDelta≈6<8）
  lowconfOnSmallStep: false, // 在小步长帧上叠加低纹理扰动，压低该帧 NCC → LOW/FAIL
  lowconfAlpha: 0.92
};

const CASES = {
  // 决定性证据：scrollTop 系统性偏小（0.3×）+ 1~2px 抖动
  A: { ...BASE, body: 'table', gtHeight: 6000, priorMode: 'inject', seed: 20261120, dumpEvery: 1 },
  // 对照组：同样的规则表格，但 scrollTop 给正确值（隔离「元数据解耦」这一根因）
  'A-clean': { ...BASE, body: 'table', gtHeight: 6000, priorMode: 'correct', seed: 20261121, dumpEvery: 1 },

  // B1 混合行高 {18,24,40,60,90}，无统一 pitch
  B1: { ...BASE, body: 'mixed', gtHeight: 4600, minStep: 18, maxStep: 108, priorMode: 'correct', seed: 20261122 },
  // B2 卡片流 + 聊天气泡，无分隔线 / 无周期性
  B2: { ...BASE, body: 'cards', gtHeight: 4600, minStep: 18, maxStep: 108, priorMode: 'correct', seed: 20261123 },
  // B3 纯无行结构：渐变背景 + 少量彩色卡片
  B3: { ...BASE, body: 'structureless', gtHeight: 4600, minStep: 18, maxStep: 108, priorMode: 'correct', seed: 20261124 },
  // B4 相似行压力：50 行近 identical，仅一个色点/一位数字不同
  B4: { ...BASE, body: 'similar', gtHeight: 3000, minStep: 20, maxStep: 70, priorMode: 'correct', seed: 20261125 },
  // B4 变体：完全同内容
  'B4-identical': { ...BASE, body: 'similar-identical', gtHeight: 3000, minStep: 20, maxStep: 70, priorMode: 'correct', seed: 20261126 },

  // 附加用例
  blank: { ...BASE, body: 'blank', gtHeight: 3200, minStep: 25, maxStep: 80, priorMode: 'correct', seed: 20261127 },
  bounce: { ...BASE, body: 'table', gtHeight: 3600, minStep: 25, maxStep: 85, priorMode: 'correct', bounce: true, seed: 20261128 },
  'bottom-jitter': { ...BASE, body: 'table', gtHeight: 3200, minStep: 25, maxStep: 80, priorMode: 'correct', bottomJitter: true, seed: 20261129 },
  'page-scroll': { ...BASE, body: 'table', gtHeight: 3600, minStep: 25, maxStep: 85, priorMode: 'correct', scrollMode: 'page', seed: 20261130 },
  'size-change': { ...BASE, body: 'table', gtHeight: 3200, minStep: 25, maxStep: 80, priorMode: 'correct', sizeChange: true, seed: 20261201 },
  // 指标 6：故意制造真缺口（单帧跨度 > 帧高）→ hint 橙带 / 完成提示 / gapStats
  gap: { ...BASE, body: 'table', gtHeight: 4200, minStep: 25, maxStep: 80, priorMode: 'correct', gapAfter: 22, gapJump: 320, seed: 20261203 },

  // ── 真机失败特征复现 / 降级链压力 / 20px 边界观测 ──
  // A-sparse：真机浅色稀疏列表页（行高 40~56、留白 55~70%、分组大空白、相似行多），
  //           每帧真实位移 8~14px（60fps 慢滚），0.3× 偏小先验，宽 1536 / 表头 67px。
  'A-sparse': {
    ...BASE,
    viewport: { w: 1600, h: 900 },
    region: { left: 32, top: 80, width: 1536, height: 736 },
    headerH: 67,
    gtHeight: 6320,
    minStep: 8, maxStep: 14, tinyStepRate: 0,
    priorMode: 'inject', priorJitter: 0,
    body: 'sparse', seed: 20261210, dumpEvery: 50
  },
  // A-lowconf：同 A 规则表格，强制每 4 帧一个 20px 小步长（priorDelta≈6 < 8），
  //            并在该帧叠加低纹理扰动使内容对齐判 LOW/FAIL → 压力测试降级链（指标 6）。
  'A-lowconf': {
    ...BASE, body: 'table', gtHeight: 6000, minStep: 25, maxStep: 85, tinyStepRate: 0,
    priorMode: 'inject', priorJitter: 0,
    smallStepEvery: 4, smallStepValue: 20,
    lowconfOnSmallStep: true, lowconfAlpha: 0.92,
    seed: 20261211, dumpEvery: 10
  },
  // A-20step：与 A-lowconf 同步长分布但不加低纹理扰动，用于隔离「20px 小步长本身」。
  'A-20step': {
    ...BASE, body: 'table', gtHeight: 6000, minStep: 25, maxStep: 85, tinyStepRate: 0,
    priorMode: 'inject', priorJitter: 0,
    smallStepEvery: 4, smallStepValue: 20,
    seed: 20261212, dumpEvery: 10
  },
  // 720 帧满负载（缩小画布控制体积）
  load720: {
    ...BASE,
    viewport: { w: 560, h: 480 },
    region: { left: 32, top: 40, width: 480, height: 400 },
    headerH: 28, gtHeight: 22000,
    minStep: 28, maxStep: 32, tinyStepRate: 0,
    priorMode: 'correct', body: 'table', seed: 20261202,
    dumpFrames: false, forceFrames: 720
  }
};

/* ───────────────────────── 页面内生成器 ───────────────────────── */
/* 自包含函数，交给 page.evaluate(fn, cfg) 序列化执行，不捕获任何 Node 变量。 */

async function synthInPage(cfg) {
  const mulberry32 = a => () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  const rng = mulberry32(cfg.seed >>> 0);
  const W = cfg.region.width, Hh = cfg.region.height;
  const VW = cfg.viewport.w, VH = cfg.viewport.h;
  const L = cfg.region.left, T = cfg.region.top;
  const headerH = cfg.headerH;
  const gtH = cfg.gtHeight;
  const lastOffset = gtH - Hh;
  const bodyH = gtH - headerH;

  const palette = ['#e8564a', '#f0a132', '#37b26b', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#f59e0b'];
  const surnames = ['张', '李', '王', '刘', '陈', '杨', '赵', '黄', '周', '吴', '徐', '孙'];
  const words = ['项目周报', '需求评审', '数据看板', '迭代计划', '设计稿', '联调记录', '发布清单', '线上巡检'];

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
  function circle(ctx, x, y, r, color) {
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  function makeCanvas(w, h) {
    const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
  }
  function hashPixelData(d) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < d.length; i += 16) {
      h ^= d[i]; h = Math.imul(h, 16777619) >>> 0;
      h ^= d[i + 1]; h = Math.imul(h, 16777619) >>> 0;
      h ^= d[i + 2]; h = Math.imul(h, 16777619) >>> 0;
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  /* ── 冻结表头带（每帧完全相同，不参与内容位移的判定） ── */
  const header = makeCanvas(W, headerH);
  {
    const x = header.getContext('2d');
    x.fillStyle = '#1f4e79'; x.fillRect(0, 0, W, headerH);
    x.fillStyle = '#ffffff'; x.font = 'bold 13px sans-serif';
    x.fillText('序号', 14, 24);
    x.fillText('单据编号', 44, 24);
    x.fillText('客户 / 分组', 210, 24);
    x.fillText('金额', 400, 24);
    x.fillText('创建时间', 520, 24);
    x.fillText('状态', 690, 24);
    x.fillText('备注', 780, 24);
    x.fillStyle = '#ffb547'; x.fillRect(0, headerH - 2, W, 2);
  }

  /* ── GT 正文（bodyGT[b] 对应 GT[headerH + b]） ── */
  const body = makeCanvas(W, bodyH);
  const b = body.getContext('2d');
  b.textBaseline = 'alphabetic';

  function drawTable() {
    b.fillStyle = '#ffffff'; b.fillRect(0, 0, W, bodyH);
    const rowH = 24;
    const rows = Math.ceil(bodyH / rowH);
    for (let i = 0; i < rows; i++) {
      const y = i * rowH;
      if (y >= bodyH) break;
      if (i % 2 === 1) { b.fillStyle = '#fafbfd'; b.fillRect(0, y, W, rowH); }
      const color = palette[(i * 7 + 3) % palette.length];
      roundRect(b, 14, y + 5, 15, 14, 3); b.fillStyle = color; b.fill();
      b.fillStyle = '#ffffff'; b.font = 'bold 9px sans-serif';
      b.fillText(String.fromCharCode(65 + (i % 26)), 18, y + 16);
      b.fillStyle = '#202632'; b.font = '12px sans-serif';
      b.fillText(String(100000 + i * 37).slice(0, 6), 44, y + 16);
      b.fillText(surnames[i % surnames.length] + ' / ' + (1000 + i * 13), 210, y + 16);
      b.fillText('¥ ' + (1280 + i * 97) + '.00', 400, y + 16);
      b.fillText('2026-11-' + String(1 + (i % 28)).padStart(2, '0') + '  ' + String(8 + (i % 12)).padStart(2, '0') + ':' + String(i % 60).padStart(2, '0'), 520, y + 16);
      const st = ['已完成', '进行中', '待审核'][i % 3];
      b.fillStyle = ['#dcfce7', '#fef3c7', '#fee2e2'][i % 3];
      roundRect(b, 690, y + 5, 56, 15, 7); b.fill();
      b.fillStyle = ['#166534', '#92400e', '#991b1b'][i % 3]; b.font = '11px sans-serif'; b.fillText(st, 697, y + 16);
      b.fillStyle = '#6b7280'; b.font = '11px sans-serif';
      b.fillText(words[i % words.length] + ' #' + i, 780, y + 16);
      b.fillStyle = '#e3e7ee'; b.fillRect(0, y + rowH - 1, W, 1);
    }
  }

  function drawMixed() {
    b.fillStyle = '#ffffff'; b.fillRect(0, 0, W, bodyH);
    const heights = [18, 24, 40, 60, 90];
    let y = 0, i = 0;
    while (y < bodyH) {
      const rh = heights[Math.floor(rng() * heights.length)];
      if (i % 2 === 0) { b.fillStyle = '#f6f8fc'; b.fillRect(0, y, W, Math.min(rh, bodyH - y)); }
      const color = palette[Math.floor(rng() * palette.length)];
      b.fillStyle = color; roundRect(b, 12, y + 4, Math.min(18, rh - 6), Math.max(6, rh - 10), 4); b.fill();
      b.fillStyle = '#1f2937';
      const fs = Math.min(20, Math.max(10, Math.floor(rh * 0.45)));
      b.font = fs + 'px sans-serif';
      b.fillText('条目 ' + i + ' · ' + words[i % words.length] + ' · ' + (4200 + i * 31), 46, y + Math.min(rh - 4, Math.round(rh * 0.65)));
      if (rh >= 40) {
        b.fillStyle = '#94a3b8'; b.font = '10px sans-serif';
        b.fillText('副标题 · 负责人 ' + surnames[i % surnames.length] + ' · 编号 ' + (90000 + i), 46, y + rh - 6);
      }
      // 无统一 pitch：分隔线随机出现
      if (rng() < 0.28) { b.fillStyle = '#e1e6ee'; b.fillRect(0, y + rh - 1, W, 1); }
      y += rh; i++;
    }
  }

  function drawCards() {
    b.fillStyle = '#f4f6fa'; b.fillRect(0, 0, W, bodyH);
    let y = 10, i = 0;
    while (y < bodyH - 20) {
      const isChat = rng() < 0.52;
      const hh = isChat ? 54 + Math.floor(rng() * 62) : 90 + Math.floor(rng() * 96);
      if (isChat) {
        const left = rng() < 0.5;
        const color = palette[Math.floor(rng() * palette.length)];
        const ax = left ? 24 : W - 44;
        circle(b, ax + 14, y + 20, 14, color);
        b.fillStyle = '#ffffff'; b.font = 'bold 11px sans-serif';
        b.fillText(surnames[i % surnames.length], ax + 9, y + 24);
        const bx = left ? 62 : 80 + Math.floor(rng() * 60);
        const bw = Math.min(W - bx - 30, 300 + Math.floor(rng() * 260));
        roundRect(b, bx, y + 6, bw, Math.min(hh - 12, 70), 12);
        b.fillStyle = left ? '#ffffff' : '#dbeafe'; b.fill();
        b.fillStyle = '#334155'; b.font = '12px sans-serif';
        b.fillText(words[i % words.length] + ' · 消息 ' + i + '：请确认这版内容对齐结果。', bx + 14, y + 28);
        b.fillStyle = '#64748b'; b.font = '11px sans-serif';
        b.fillText('2026-11-20 ' + String(9 + (i % 12)) + ':' + String((i * 7) % 60).padStart(2, '0'), bx + 14, y + 48);
      } else {
        const color = palette[Math.floor(rng() * palette.length)];
        roundRect(b, 20, y, W - 40, Math.min(hh, bodyH - y - 4), 14);
        b.fillStyle = '#ffffff'; b.fill();
        b.fillStyle = color; roundRect(b, 20, y, 6, Math.min(hh, bodyH - y - 4), 3); b.fill();
        b.fillStyle = '#111827'; b.font = 'bold 14px sans-serif';
        b.fillText('卡片 ' + i + ' · ' + words[i % words.length], 40, y + 26);
        b.fillStyle = '#6b7280'; b.font = '12px sans-serif';
        b.fillText('负责人 ' + surnames[i % surnames.length] + ' · 进度 ' + (i * 7) % 100 + '% · 更新于 11-20', 40, y + 48);
        if (hh > 110) b.fillText('补充说明：本卡片高度随机，卡片之间无固定行距与分隔线。', 40, y + 70);
        b.fillStyle = color; roundRect(b, W - 110, y + 14, 74, 22, 11); b.fill();
        b.fillStyle = '#ffffff'; b.font = '11px sans-serif'; b.fillText('标签 ' + (i % 5), W - 100, y + 29);
      }
      y += hh + 8 + Math.floor(rng() * 34);
      i++;
    }
  }

  function drawStructureless() {
    const g = b.createLinearGradient(0, 0, 0, bodyH);
    g.addColorStop(0, '#eef4ff'); g.addColorStop(0.35, '#f6f0ff');
    g.addColorStop(0.7, '#eefaf6'); g.addColorStop(1, '#fff6ec');
    b.fillStyle = g; b.fillRect(0, 0, W, bodyH);
    // 少量彩色卡片：完全没有行结构 / 周期
    for (let i = 0; i < 14; i++) {
      const y = 60 + Math.floor((i / 14) * (bodyH - 300)) + Math.floor(rng() * 120);
      const x = 40 + Math.floor(rng() * (W - 320));
      const w = 200 + Math.floor(rng() * 200);
      const h = 70 + Math.floor(rng() * 90);
      const color = palette[Math.floor(rng() * palette.length)];
      roundRect(b, x, y, w, h, 16); b.fillStyle = color; b.globalAlpha = 0.85; b.fill(); b.globalAlpha = 1;
      b.fillStyle = '#ffffff'; b.font = 'bold 13px sans-serif';
      b.fillText('彩色块 ' + i, x + 16, y + 26);
      b.font = '11px sans-serif'; b.fillText('无行结构样本 · 渐变背景', x + 16, y + 46);
    }
  }

  function drawSimilar(identical) {
    b.fillStyle = '#ffffff'; b.fillRect(0, 0, W, bodyH);
    const rowH = 32;
    const rows = Math.min(50, Math.floor(bodyH / rowH));
    for (let i = 0; i < rows; i++) {
      const y = i * rowH;
      b.fillStyle = '#eef1f6'; b.fillRect(0, y + rowH - 1, W, 1);
      b.fillStyle = '#d7dde7'; roundRect(b, 14, y + 9, 14, 14, 3); b.fill();
      b.fillStyle = '#2b3444'; b.font = '12px sans-serif';
      b.fillText('待办事项 · 项目周报 · 2026-11-20 · 状态 正常', 44, y + 21);
      b.fillText('负责人 张 / 分组 A / 优先级 P2 / 单据 100000', 400, y + 21);
      // 唯一差异：一个色点 + 一位数字（完全同内容变体则连这两处也相同）
      const dotColor = identical ? '#37b26b' : palette[i % palette.length];
      circle(b, 730, y + 16, 6, dotColor);
      b.fillStyle = '#2b3444'; b.font = 'bold 12px sans-serif';
      b.fillText(String(identical ? 7 : (i % 10)), 780, y + 21);
    }
  }

  // 真机失败模式：浅色列表页，行高 40~56px 不等，行间留白大（空白占 55~70%），
  // 分组标题前后大留白；列表行同构布局，仅文字/数字不同（相似行压力）。
  function drawSparse() {
    b.fillStyle = '#f7f9fc'; b.fillRect(0, 0, W, bodyH);
    let y = 24, rowIdx = 0, groupIdx = 0;
    while (y < bodyH - 40) {
      // 分组标题 + 前后大空白（无分隔线、无周期性）
      if (rng() < 0.11) {
        y += 90 + Math.floor(rng() * 130);
        if (y > bodyH - 90) break;
        b.fillStyle = '#e7ecf4'; b.font = 'bold 15px sans-serif';
        b.fillText('分组 ' + (++groupIdx) + ' · 2026-11-20 · 共 ' + (20 + rowIdx % 40) + ' 项', 40, y + 20);
        b.fillStyle = '#dce3ee'; b.fillRect(40, y + 32, 420, 1);
        y += 60 + Math.floor(rng() * 90);
        continue;
      }
      const rh = 40 + Math.floor(rng() * 17);          // 40~56px
      const cardH = Math.min(rh - 6, bodyH - y - 4);
      b.fillStyle = '#ffffff'; roundRect(b, 24, y, W - 48, cardH, 8); b.fill();
      const color = palette[(rowIdx * 3 + 1) % palette.length];
      circle(b, 52, y + Math.min(cardH / 2, 20), 9, color);
      b.fillStyle = '#31405a'; b.font = '13px sans-serif';
      b.fillText('项目条目 · 状态 正常 · 单据编号 ' + String(200000 + rowIdx * 7), 76, y + 22);
      b.fillStyle = '#8a97ab'; b.font = '11px sans-serif';
      b.fillText('负责人 ' + surnames[rowIdx % surnames.length] + ' / 分组 ' + groupIdx +
        ' / 更新时间 11-20 09:' + String((rowIdx * 3) % 60).padStart(2, '0'), 76, y + 38);
      // 行间大留白：约为行高的 1.1~2.0 倍 → 空白占比 55~70%
      const gap = Math.floor(rh * (1.1 + rng() * 0.9));
      y += rh + gap;
      rowIdx++;
    }
  }

  function drawBlank() {
    b.fillStyle = '#ffffff'; b.fillRect(0, 0, W, bodyH);
    b.fillStyle = '#eceff4'; b.font = '12px sans-serif';
    for (let i = 0; i < 8; i++) {
      const y = 120 + i * Math.floor(bodyH / 9);
      b.fillRect(60, y, 320, 1);
      b.fillStyle = '#c9cfd9';
      b.fillText('极稀疏内容 ' + i + '（大段留白）', 60, y + 22);
      b.fillStyle = '#eceff4';
    }
  }

  switch (cfg.body) {
    case 'table': drawTable(); break;
    case 'mixed': drawMixed(); break;
    case 'cards': drawCards(); break;
    case 'structureless': drawStructureless(); break;
    case 'similar': drawSimilar(false); break;
    case 'similar-identical': drawSimilar(true); break;
    case 'sparse': drawSparse(); break;
    case 'blank': drawBlank(); break;
    default: drawTable();
  }

  /* ── GT 最终图（拼接理想输出） ── */
  const gt = makeCanvas(W, gtH);
  const g = gt.getContext('2d');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, gtH);
  g.drawImage(header, 0, 0);
  g.drawImage(body, 0, 0, W, bodyH, 0, headerH, W, bodyH);
  const gtPng = gt.toDataURL('image/png').split(',')[1];

  /* ── trueOffset 序列 ── */
  const offsets = [0];
  const smallStepFlags = [false];   // 与 offsets 同下标：该帧是否由「20px 小步长」产生
  let cur = 0;
  const maxFrames = cfg.forceFrames || 720;
  while (cur < lastOffset && offsets.length < maxFrames) {
    let step, isSmall = false;
    if (cfg.gapJump && offsets.length === cfg.gapAfter) {
      step = Hh + cfg.gapJump;   // 单帧跨度 > 帧高 → 中间内容从未被采集（真缺口）
    } else if (cfg.smallStepEvery > 0 && offsets.length % cfg.smallStepEvery === 0) {
      step = cfg.smallStepValue; isSmall = true;   // 0.3× 先验下 priorDelta≈6 < 8
    } else if (cfg.tinyStepRate && rng() < cfg.tinyStepRate) {
      step = 3 + Math.floor(rng() * 4); // 3~6px
    } else {
      step = cfg.minStep + Math.floor(rng() * (cfg.maxStep - cfg.minStep + 1));
    }
    cur = Math.min(lastOffset, cur + step);
    offsets.push(cur);
    smallStepFlags.push(isSmall);
  }
  if (cfg.forceFrames && offsets.length < cfg.forceFrames) {
    // 补足满负载帧数（末段小步长抖动）
    while (offsets.length < cfg.forceFrames) {
      const last = offsets[offsets.length - 1];
      offsets.push(Math.min(lastOffset, last + 1));
      smallStepFlags.push(false);
    }
  }
  if (cfg.bottomJitter) {
    for (let k = Math.max(0, offsets.length - 12); k < offsets.length; k++) {
      const prev = offsets[Math.max(0, k - 1)];
      offsets[k] = Math.min(lastOffset, prev + (k % 3 === 0 ? 1 : 0));
    }
  }
  if (cfg.bounce) {
    // 每隔 ~15 帧插入一次向上回弹（真实滚动回弹），再继续前进
    for (let k = 15; k < offsets.length - 3; k += 17) {
      offsets[k] = Math.max(0, offsets[k - 1] - (18 + Math.floor(rng() * 26)));
    }
  }

  const n = offsets.length;
  const sizeChangeIndex = cfg.sizeChange ? Math.min(Math.floor(n * 0.45), n - 2) : -1;

  /* ── 逐帧合成 ── */
  const frames = [];
  const dumps = [];
  const vp = makeCanvas(VW, VH);
  const crop = makeCanvas(W, Hh);
  const cc = crop.getContext('2d', { willReadFrequently: true });

  for (let k = 0; k < n; k++) {
    const off = offsets[k];
    const special = (k === sizeChangeIndex);
    const vw = special ? VW - 100 : VW;
    const vh = special ? VH - 60 : VH;
    if (vp.width !== vw || vp.height !== vh) { vp.width = vw; vp.height = vh; }
    const v = vp.getContext('2d');
    // 视口外围（区域外）装饰，保证 crop 几何真实
    v.fillStyle = '#e6eaf1'; v.fillRect(0, 0, vw, vh);
    v.fillStyle = '#f8fafc'; v.fillRect(0, 0, vw, 24);
    v.fillStyle = '#cbd5e1'; v.fillRect(0, 24, vw, 1);
    v.fillStyle = '#ffffff'; v.fillRect(L, T, W, Hh);
    v.drawImage(header, L, T);
    const drawH = Math.max(1, Math.min(bodyH - off, Hh - headerH));
    v.drawImage(body, 0, off, W, drawH, L, T + headerH, W, drawH);
    if (drawH < Hh - headerH) {
      v.fillStyle = '#ffffff';
      v.fillRect(L, T + headerH + drawH, W, Hh - headerH - drawH);
    }

    // 降级链压力：仅在「20px 小步长」帧上叠加低纹理扰动（瞬态、GT 不变），
    // 使相邻帧二维描述子近乎无信息 → 该帧判 LOW/FAIL；细线位置随 k 变化避免被去重。
    const lowconf = !!(cfg.lowconfOnSmallStep && smallStepFlags[k]);
    if (lowconf) {
      v.fillStyle = 'rgba(246,248,251,' + cfg.lowconfAlpha + ')';
      v.fillRect(L, T + headerH, W, Hh - headerH);
      v.fillStyle = 'rgba(206,214,228,0.55)';
      v.fillRect(L + 40, T + headerH + ((k * 37) % 400), W - 80, 2);
      v.fillStyle = 'rgba(206,214,228,0.35)';
      v.fillRect(L + 40, T + headerH + ((k * 53) % 300) + 120, W - 80, 1);
    }

    // ① 每帧独立 JPEG q60 编码（CDP Page.screencastFrame）
    const q60 = vp.toDataURL('image/jpeg', cfg.jpegQuality || 0.6);
    const data = q60.split(',')[1];

    // ② 浏览器原生解码 + 裁剪 → pixelData（cropManualScreencastFrame 的真实输入）
    const bitmap = await createImageBitmap(await fetch(q60).then(r => r.blob()));
    cc.clearRect(0, 0, W, Hh);
    cc.drawImage(bitmap, L, T, W, Hh, 0, 0, W, Hh);
    const pixelData = cc.getImageData(0, 0, W, Hh).data;
    const pixelDataSha = hashPixelData(pixelData);
    let cropPng = null;
    const shouldDump = cfg.dumpFrames && (k < 3 || k % (cfg.dumpEvery || 1) === 0);
    if (shouldDump) cropPng = crop.toDataURL('image/png').split(',')[1];
    if (bitmap.close) bitmap.close();

    // ③ 元数据：scrollTop 注入误差 / 整页滚动 scrollOffsetY
    const jitter = cfg.priorJitter === 0 ? 0 : Math.round((rng() - 0.5) * 4); // -2..2px
    let scrollTop = null, scrollY = null;
    if (cfg.scrollMode === 'page') {
      scrollY = off;
    } else if (cfg.priorMode === 'correct') {
      scrollTop = off;
    } else {
      scrollTop = Math.round(cfg.priorRatio * off) + jitter;
      if (scrollTop < 0) scrollTop = 0;
    }

    frames.push({
      i: k,
      data,                                  // q60 全视口 JPEG base64（喂给 session.frames）
      ts: 1700000000 + k * 0.016,            // CDP epoch 秒，单调递增
      scrollTop, scrollY,
      scaleY: special ? vh / VH : 1,
      trueOffset: off,
      priorDeltaFromMeta: scrollTop === null ? null : scrollTop,
      smallStep: !!smallStepFlags[k],
      lowconfInjected: lowconf,
      pixelDataSha,
      specialSize: special,
      cropPng                                // 裁帧 pixelData 的 PNG 落盘物（不走流水线）
    });
    if (cropPng) dumps.push({ i: k, png: cropPng });
  }

  const meta = {
    case: cfg.case,
    seed: cfg.seed,
    generatedAt: new Date().toISOString(),
    gtWidth: W,
    gtHeight: gtH,
    frameWidth: W,
    frameHeight: Hh,
    headerH,
    region: cfg.region,
    geometry: {
      left: L, top: T, width: W, height: Hh,
      viewportWidth: VW, viewportHeight: VH, dpr: 1
    },
    viewport: cfg.viewport,
    trueOffsets: offsets,
    seams: offsets.slice(0, -1).map(o => o + Hh),  // 输出图坐标下的接缝中心
    priorMode: cfg.priorMode,
    priorRatio: cfg.priorMode === 'inject' ? cfg.priorRatio : 1,
    scrollMode: cfg.scrollMode,
    body: cfg.body,
    tinyStepRate: cfg.tinyStepRate,
    bounce: !!cfg.bounce,
    bottomJitter: !!cfg.bottomJitter,
    sizeChangeIndex,
    frameCount: n,
    smallStepFrames: smallStepFlags.filter(Boolean).length,
    lowconfFrames: cfg.lowconfOnSmallStep ? smallStepFlags.filter(Boolean).length : 0,
    smallStepValue: cfg.smallStepEvery > 0 ? cfg.smallStepValue : null,
    priorJitter: cfg.priorJitter === 0 ? 0 : '1-2px',
    dumpEvery: cfg.dumpEvery || 1,
    jpegQuality: cfg.jpegQuality || 0.6,
    jpegChain: 'q' + (cfg.jpegQuality || 0.6) + ' screencast → createImageBitmap 解码 → 裁剪 → cropManualScreencastFrame 内 q0.92 二次编码',
    notes: cfg.case === 'A'
      ? 'scrollTop = 0.3 × trueOffset + 1~2px 抖动；复现 positions=[0,8,10,88,...] / [...,1803,1804,...]'
      : (cfg.case === 'A-clean' ? '同 A 的规则表格，但 scrollTop 给正确值，作为根因隔离对照' : '')
  };

  // 大对象不通过 return 传回（cropPng 单独由 Node 写盘）
  return { meta, frames, gtPng, dumps };
}

/* ───────────────────────── Node 侧落盘 / CLI ───────────────────────── */

function parseArgs(argv) {
  const a = { cases: null, out: '/tmp/ss-align-fixtures', list: false, seed: null, jpegQuality: null };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--cases') { a.cases = v.split(',').map(s => s.trim()).filter(Boolean); i++; }
    else if (k === '--out' || k === '--dir') { a.out = v; i++; }
    else if (k === '--seed') { a.seed = Number(v); i++; }
    else if (k === '--jpeg-quality') { a.jpegQuality = Number(v); i++; }
    else if (k === '--list') a.list = true;
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

function writeFixture(dir, fixture) {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  const gtBuf = Buffer.from(fixture.gtPng, 'base64');
  fs.writeFileSync(path.join(dir, 'gt.png'), gtBuf);
  for (const d of fixture.dumps) {
    fs.writeFileSync(path.join(dir, 'frames', String(d.i).padStart(4, '0') + '-crop.png'), Buffer.from(d.png, 'base64'));
  }
  const frames = fixture.frames.map(f => {
    const copy = { ...f };
    delete copy.cropPng;
    copy.cropPngPath = fixture.dumps.some(d => d.i === f.i)
      ? 'frames/' + String(f.i).padStart(4, '0') + '-crop.png' : null;
    fs.writeFileSync(path.join(dir, 'frames', String(f.i).padStart(4, '0') + '.jpg'), Buffer.from(f.data, 'base64'));
    copy.jpgPath = 'frames/' + String(f.i).padStart(4, '0') + '.jpg';
    return copy;
  });
  // frames.json 内不含 base64（体积太大），只保留路径；harness 从 frames/*.jpg 读取
  fs.writeFileSync(path.join(dir, 'frames.json'), JSON.stringify(frames.map(f => {
    const { data, ...rest } = f; return rest;
  }), null, 2));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(fixture.meta, null, 2));
  fs.writeFileSync(path.join(dir, 'frames.bin.json'), JSON.stringify(frames.map(f => f.data)));
  return { gtBytes: gtBuf.length, frameCount: frames.length };
}

async function generateOne(page, name, outRoot, seedOverride, jpegQualityOverride) {
  const cfg = { ...CASES[name], case: name };
  if (seedOverride !== null && seedOverride !== undefined) cfg.seed = seedOverride;
  if (jpegQualityOverride !== null && jpegQualityOverride !== undefined) cfg.jpegQuality = jpegQualityOverride;
  if (!cfg.body) throw new Error('未知用例: ' + name);
  const fixture = await page.evaluate(synthInPage, cfg);
  const dir = path.join(outRoot, name);
  const info = writeFixture(dir, fixture);
  return { name, dir, ...info, meta: fixture.meta };
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log('用法: node scripts/align-synth.js --cases A,B1,B2 [--out DIR] [--seed N] [--list]');
    return;
  }
  if (args.list) {
    console.log(Object.keys(CASES).join('\n'));
    return;
  }
  const names = args.cases || Object.keys(CASES);
  for (const n of names) if (!CASES[n]) throw new Error('未知用例: ' + n);
  const browser = await H.createBrowser();
  const { page, ctx } = await H.createPage(browser);
  const results = [];
  try {
    for (const name of names) {
      const r = await generateOne(page, name, args.out, args.seed, args.jpegQuality);
      results.push(r);
      console.log(`[synth] ${name}: ${r.frameCount} 帧, GT ${r.meta.gtWidth}x${r.meta.gtHeight}, 输出 ${r.dir}`);
    }
  } finally {
    await ctx.close(); await browser.close();
  }
  fs.writeFileSync(path.join(args.out, 'synth-index.json'), JSON.stringify(results.map(r => ({
    name: r.name, dir: r.dir, frameCount: r.frameCount, gtBytes: r.gtBytes
  })), null, 2));
}

module.exports = { CASES, synthInPage, generateOne, writeFixture, parseArgs };

if (require.main === module) {
  main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
}
