// ══════════════════════════════════════════
// 模板匹配与冻结表头检测：通过多行像素采样计算帧间真实滚动偏移（物理像素），
// 并识别在线文档顶部固定表头，供拼接时跳过。
// ══════════════════════════════════════════
// 检测冻结表头（Frozen Header）
// 在线文档（钉钉/腾讯文档等）在 Canvas 顶部固定绘制表头行，
// 每帧截图的顶部都会包含相同的表头内容。
// 通过比较 frame0 和 frame1 的顶部像素来检测表头高度。
// ══════════════════════════════════════════
function detectFrozenHeader(f0Data, f0W, f0H, f1Data, f1W, f1H) {
  const MAX_HEADER = Math.min(Math.floor(f0H * 0.25), 250); // 表头最多 25% 或 250px
  const COL_START = Math.floor(f0W * 0.12);  // 更宽的采样范围
  const COL_END   = Math.floor(f0W * 0.88);
  const SAMPLE_STRIDE = 2;  // 每 2 像素采一个样（更密集）
  const BASE_THRESH = 5;    // 基础阈值更低

  const rowDiffs = [];  // 记录每行差异值，用于诊断

  // ── 逐行计算差异 ──
  for (let y = 0; y < MAX_HEADER; y++) {
    let diff = 0, samples = 0;
    for (let x = COL_START; x < COL_END; x += SAMPLE_STRIDE) {
      const i0 = (y * f0W + x) * 4;
      const i1 = (y * f1W + x) * 4;
      diff += Math.abs(f0Data[i0]     - f1Data[i1])
            + Math.abs(f0Data[i0 + 1] - f1Data[i1 + 1])
            + Math.abs(f0Data[i0 + 2] - f1Data[i1 + 2]);
      samples++;
    }
    const avgDiff = samples > 0 ? diff / samples : 0;
    rowDiffs.push(avgDiff);
  }

  // ── 打印诊断（前 30 行）──
  if (typeof console !== 'undefined') {
    let diagRows = rowDiffs.slice(0, 30).map((d, i) => `行${i}:${d.toFixed(1)}`).join(' ');
    console.log(`[SS-DIAG] 冻结表头检测: ${f0W}x${f0H} / ${f1W}x${f1H}, 前30行差异: ${diagRows}`);
  }

  // ── 策略1: 累积均值跳变检测（最鲁棒）──
  // 原理：表头行差异 ≈ 0，内容行差异 > 0。找第一个 avgDiff 显著超过前几行平均值的行。
  let headerH = 0;
  let runningSum = 0;
  let runningCount = 0;

  for (let y = 0; y < rowDiffs.length; y++) {
    const curr = rowDiffs[y];
    // 前五行噪声容忍——至少5行后才能判断跳变
    if (y >= 5 && runningCount > 0) {
      const runningAvg = runningSum / runningCount;
      // 条件1: 当前行差异 > 运行均值 * 4（相对跳变）
      // 条件2: 当前行差异 > BASE_THRESH（绝对阈值）
      // 条件3: 下一行也高于运行均值（确认非噪声）
      if (curr > runningAvg * 4 && curr > BASE_THRESH) {
        // 确认下一行
        const next = y + 1 < rowDiffs.length ? rowDiffs[y + 1] : curr;
        if (next > runningAvg * 2 || next > BASE_THRESH * 2) {
          headerH = y;
          break;
        }
      }
    }
    // 只将小差异行加入运行均值（表头区域差异应该很小）
    if (curr < BASE_THRESH) {
      runningSum += curr;
      runningCount++;
    }
  }

  // ── 策略2（回退）: 如果跳变检测没找到，用绝对阈值法 ──
  if (headerH === 0) {
    for (let y = 0; y < rowDiffs.length; y++) {
      if (rowDiffs[y] > BASE_THRESH) {
        // 确认后续 2 行中也至少 1 行高于 BASE_THRESH
        let confirmed = false;
        if (y + 1 < rowDiffs.length) {
          for (let cy = y + 1; cy < Math.min(y + 3, rowDiffs.length); cy++) {
            if (rowDiffs[cy] > BASE_THRESH) {
              confirmed = true;
              break;
            }
          }
        }
        if (confirmed || y >= rowDiffs.length - 2) {
          headerH = y;
          console.log(`[SS-DIAG] 冻结表头检测(策略2-绝对阈值法): 表头=${headerH}px, 行${y}差异=${rowDiffs[y].toFixed(1)}`);
          break;
        }
      }
    }
  } else {
    console.log(`[SS-DIAG] 冻结表头检测(策略1-跳变法): 表头=${headerH}px, 跳变行=${headerH}差异=${rowDiffs[headerH].toFixed(1)}`);
  }

  // ── 策略3（最后回退）: 如果前两个策略都失败，尝试从帧对比中发现任何差异 ──
  if (headerH === 0) {
    // 找第一个非零差异行
    for (let y = 0; y < rowDiffs.length; y++) {
      if (rowDiffs[y] > 2) {
        headerH = y;
        console.log(`[SS-DIAG] 冻结表头检测(策略3-首次非零法): 表头=${headerH}px, 行${y}差异=${rowDiffs[y].toFixed(1)}`);
        break;
      }
    }
  }

  // ── 最终判定 ──
  // 至少 6px 才认可（比之前的 8px 更宽松）
  if (headerH < 6) {
    console.log(`[SS-DIAG] 冻结表头检测结果: headerH=${headerH} (过小，视为无冻结表头)`);
    return 0;
  }

  console.log(`[SS-DIAG] 冻结表头检测通过: headerH=${headerH}px`);
  return headerH;
}

// ══════════════════════════════════════════
// 测量两帧之间的实际滚动偏移
// 核心思路：对每个候选偏移，在两帧的重叠区进行多行像素采样。
// 搜索范围覆盖整个可见重叠区，可处理大步长滚动和冻结表头。
// ══════════════════════════════════════════
function measureOffset(prevData, prevW, prevH, currData, currW, currH, skipY = 0, expectedOffset = 0, collectCount = 0) {
  const frameH = Math.min(prevH, currH);
  const headerH = Math.max(0, Math.min(skipY, frameH - 1));
  const MIN_OVERLAP = Math.min(24, Math.max(8, Math.floor(frameH * 0.03)));
  const maxOffset = frameH - headerH - MIN_OVERLAP;
  if (maxOffset < 1 || prevW <= 0 || currW <= 0) {
    return { offset: 0, confidence: Infinity, valid: false, candidates: [] };
  }

  // 在完整重叠区逐行采样。旧实现只搜索当前帧顶部 28%，无法覆盖
  // 85% 视口的实际滚动步长，重复列表行很容易被匹配到错误位置。
  const colStart = Math.floor(prevW * 0.2);
  const colEnd = Math.floor(prevW * 0.8);
  const expected = Math.max(0, expectedOffset);
  let bestOffset = 0;
  let bestDiff = Infinity;
  let bestScore = Infinity;
  const diffsByOffset = new Array(maxOffset + 1).fill(Infinity);
  // 需要多候选时保留得分最好的若干个，供调用方做更精细的稠密校验。
  const candidatePool = [];

  for (let offset = 1; offset <= maxOffset; offset++) {
    const overlapH = frameH - headerH - offset;
    const rows = Math.min(20, Math.max(4, Math.floor(overlapH / 2)));
    let diff = 0;
    let samples = 0;

    for (let row = 0; row < rows; row++) {
      const ratio = rows === 1 ? 0.5 : row / (rows - 1);
      const cRow = headerH + Math.min(overlapH - 1, Math.floor(ratio * overlapH));
      const pRow = cRow + offset;
      if (pRow >= prevH || cRow >= currH) continue;

      for (let pX = colStart; pX < colEnd; pX += 4) {
        const cX = Math.min(Math.floor(pX * currW / prevW), currW - 1);
        const pIdx = (pRow * prevW + pX) * 4;
        const cIdx = (cRow * currW + cX) * 4;
        diff += Math.abs(prevData[pIdx] - currData[cIdx])
              + Math.abs(prevData[pIdx + 1] - currData[cIdx + 1])
              + Math.abs(prevData[pIdx + 2] - currData[cIdx + 2]);
        samples++;
      }
    }

    if (samples === 0) continue;
    const avgDiff = diff / samples;
    diffsByOffset[offset] = avgDiff;
    // 预期偏移只作为弱先验，真实像素匹配仍占主导；可兼容平滑滚动和减半重试。
    const priorPenalty = expected > 0 ? Math.abs(offset - expected) / frameH * 18 : 0;
    const score = avgDiff + priorPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestDiff = avgDiff;
      bestOffset = offset;
    }
    if (collectCount > 0) {
      candidatePool.push({ offset, diff: avgDiff, score });
      if (candidatePool.length > collectCount * 3) {
        candidatePool.sort((a, b) => a.score - b.score);
        candidatePool.length = collectCount;
      }
    }
  }

  let secondDiff = Infinity;
  for (let offset = 1; offset <= maxOffset; offset++) {
    if (Math.abs(offset - bestOffset) <= 2) continue;
    secondDiff = Math.min(secondDiff, diffsByOffset[offset]);
  }

  let candidates = [];
  if (collectCount > 0) {
    candidatePool.sort((a, b) => a.score - b.score);
    for (const item of candidatePool) {
      if (candidates.length >= collectCount) break;
      if (candidates.some(c => Math.abs(c.offset - item.offset) < 4)) continue;
      candidates.push(item);
    }
  }

  const valid = bestDiff < 90 && bestOffset > 0;
  return { offset: bestOffset, confidence: bestDiff, secondDiff, valid, candidates };
}

// 兼容旧调用（函数签名保持一致）
function findBestVerticalOverlap(prevData, prevW, prevH, currData, currW, currH, expectedDelta, skipY = 0) {
  const result = measureOffset(prevData, prevW, prevH, currData, currW, currH, skipY, expectedDelta);
  return { offset: result.valid ? result.offset : expectedDelta, confidence: result.confidence };
}

/**
 * 检测帧底部的「视口固定」覆盖带，例如粘在滚动容器底部的渐变遮罩 / 滚动静影 /
 * 半透明底栏。它们不随内容滚动，每帧都出现在同一视口位置；拼接后会在每个接缝
 * 重复一次，表现为「分段过渡」。
 *
 * 判定：相邻帧在重叠区本应是同一页面内容（已按 expected 对齐）。从帧最后一
 * 行往上逐行比较，若整行横向均匀且差异持续超过阈值，说明该行被固定覆盖层
 * 污染。返回被污染的底部行数（0 表示没有）。
 *
 * @returns {number} 底部需要裁掉的行数（0~maxBand）
 */
function detectBottomOverlayBand(prevData, prevW, prevH, currData, currW, currH, expected, opts = {}) {
  const step = Math.max(1, Math.round(expected));
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 4;
  // 裁剪量必须小于相邻帧重叠区（否则首帧会留缺口）；同时限制在 45% 帧高内。
  const maxBand = Math.min(
    Math.floor(prevH * 0.45),
    Math.max(0, step - 8),
    Math.max(0, prevH - step - 8)
  );
  if (maxBand < 8 || prevW <= 0 || currW <= 0) return 0;

  const colStart = Math.floor(prevW * 0.08);
  const colEnd = Math.floor(prevW * 0.92);
  const colStep = Math.max(2, Math.floor((colEnd - colStart) / 48));
  if (colEnd - colStart < 16) return 0;

  let band = 0;
  // 逐行统计：mean = 平均通道差；ratio = 明显不一致的采样列占比。
  // 固定覆盖层会整行压暗（几乎所有列都不一致）；文字 / 局部动画只影响少数列，
  // 用 ratio 区分，避免误裁正文。
  function rowStats(y) {
    const cy = y - step;
    if (cy < 0 || cy >= currH) return null;
    let sum = 0, n = 0, hit = 0, cols = 0;
    for (let x = colStart; x < colEnd; x += colStep) {
      const cx = Math.min(currW - 1, Math.floor(x * currW / prevW));
      const i = (y * prevW + x) * 4;
      const j = (cy * currW + cx) * 4;
      const d = Math.abs(prevData[i] - currData[j])
              + Math.abs(prevData[i + 1] - currData[j + 1])
              + Math.abs(prevData[i + 2] - currData[j + 2]);
      sum += d; n += 3; cols++;
      if (d / 3 > threshold) hit++;
    }
    if (!n) return null;
    return { mean: sum / n, ratio: cols ? hit / cols : 0 };
  }
  const overlayLike = st => !!st && st.mean > threshold && st.ratio >= 0.45;

  // 覆盖层不一定紧贴帧底：遮罩与容器底部之间常有几行干净留白。先从底部
  // 跳过至多 tailAllow 行，找到第一处「整行被压暗」的位置。
  const tailAllow = 16;
  const limit = Math.min(maxBand + tailAllow, prevH - 1);
  let first = -1;
  for (let d = 0; d <= limit; d++) {
    if (overlayLike(rowStats(prevH - 1 - d))) { first = d; break; }
  }
  if (first < 0 || first > tailAllow) return 0;

  // 从 first 继续往上收集连续覆盖带（允许 ≤4 行低对比间隙：渐变中的暗行
  // 可能刚好差异低于阈值）。
  let top = first, gap = 0, run = 1, endedClean = false;
  for (let d = first + 1; d <= limit; d++) {
    if (overlayLike(rowStats(prevH - 1 - d))) { top = d; gap = 0; run++; }
    else {
      gap++;
      if (gap > 4) { endedClean = true; break; }
    }
  }
  if (run < 4) return 0;
  // 裁到覆盖带顶部（含底部干净留白，由下一帧补齐）。
  band = top + 1;
  // 扫描到上限仍未找到干净行 ⇒ 整段都不一致（布局变化 / 动画 / 未静止），
  // 无法把问题定位在底部，不能据此裁正文。
  if (!endedClean && band >= maxBand) return 0;
  // 渐变顶部 alpha 很低（差异 < 阈值）但接缝处仍可能有 1~2 级亮度台阶，
  // 多裁一点（默认 12 行），让过渡带完全落在裁掉的区域里。
  const pad = typeof opts.pad === 'number' ? Math.max(0, Math.round(opts.pad)) : 12;
  return Math.min(maxBand, band + pad);
}

/**
 * 帧底「安全边距」：视口边缘渐变 / 静影可能低 alpha 到像素检测不到，
 * 但拼接后仍会形成可见台阶。每帧底部至少裁掉 max(32px, 8% 帧高)，
 * 并严格小于相邻帧重叠区（frameH - step - 8），保证不会留缺口。
 */
function computeBottomSafetyMargin(frameH, step) {
  const h = Math.max(0, Math.round(frameH || 0));
  const s = Math.max(0, Math.round(step || 0));
  const safeCap = Math.max(0, Math.floor(h - s - 8));
  return Math.min(safeCap, Math.max(32, Math.round(h * 0.08)));
}


// ══════════════════════════════════════════
// 共用单帧捕获与拼接：自动滚动和手动滚动均使用此实现。
// ══════════════════════════════════════════
async function captureRegionFrame(tabId, clip, format = 'png') {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
    format,
    fromSurface: true,
    captureBeyondViewport: true,
    clip: {
      x: clip.x,
      y: clip.y,
      width: clip.width,
      height: clip.height,
      scale: typeof clip.scale === 'number' ? clip.scale : 1
    }
  });
  const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const dataUrl = 'data:' + mime + ';base64,' + res.data;
  const img = await createImageBitmap(await fetch(dataUrl).then(r => r.blob()));
  const canvas = new OffscreenCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const imageData = ctx.getImageData(0, 0, img.width, img.height);
  if (typeof img.close === 'function') img.close();
  return {
    dataUrl,
    width: imageData.width,
    height: imageData.height,
    pixelData: imageData.data
  };
}

// 截取当前视口后本地裁剪目标区域。
// 不使用 captureBeyondViewport：Chrome 会临时改变视口尺寸来扩展截图范围，
// 在线文档/Canvas 应用随之重排，画面会闪黑或闪白，抓到的帧也常是空白。
async function captureViewportRegionFrame(tabId, rect, viewport, format = 'png') {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
    format,
    fromSurface: true
  });
  const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const viewportW = Math.max(1, Number(viewport && viewport.width) || 1);
  const viewportH = Math.max(1, Number(viewport && viewport.height) || 1);

  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(viewportW, rect.left + rect.width);
  const bottom = Math.min(viewportH, rect.top + rect.height);
  const cssW = right - left;
  const cssH = bottom - top;
  if (cssW < 2 || cssH < 2) {
    const error = new Error('所选区域不在可视范围内，请滚动页面后重试');
    error.code = 'REGION_OUT_OF_VIEW';
    throw error;
  }

  const shotUrl = 'data:' + mime + ';base64,' + res.data;
  const shot = await createImageBitmap(await fetch(shotUrl).then(r => r.blob()));
  const scaleX = shot.width / viewportW;
  const scaleY = shot.height / viewportH;
  const sx = Math.max(0, Math.min(shot.width - 1, Math.round(left * scaleX)));
  const sy = Math.max(0, Math.min(shot.height - 1, Math.round(top * scaleY)));
  const sw = Math.max(1, Math.min(shot.width - sx, Math.round(cssW * scaleX)));
  const sh = Math.max(1, Math.min(shot.height - sy, Math.round(cssH * scaleY)));

  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(shot, sx, sy, sw, sh, 0, 0, sw, sh);
  const imageData = ctx.getImageData(0, 0, sw, sh);
  if (typeof shot.close === 'function') shot.close();

  const blob = await canvas.convertToBlob({
    type: mime,
    quality: format === 'jpeg' ? 0.92 : undefined
  });
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });

  return {
    dataUrl,
    width: sw,
    height: sh,
    pixelData: imageData.data
  };
}

// 严格模式要求足够的真实重叠、较低的像素差异，以及与次优匹配有明确差距。
// 重复列表行或整块空白可能产生多个同样好的匹配，此时必须拒绝而不是猜测。
function validateFrameMatch(match, prevH, currH, headerH, strict = false) {
  if (!match || !match.valid || match.offset <= 0) {
    return { valid: false, reason: '未找到有效的向下滚动重叠' };
  }
  if (!strict) return { valid: true };

  const frameH = Math.min(prevH, currH);
  const overlapH = frameH - Math.max(0, headerH) - match.offset;
  const minOverlap = Math.max(24, Math.floor(frameH * 0.12));
  if (overlapH < minOverlap) {
    return { valid: false, reason: '相邻画面重叠不足' };
  }
  if (match.confidence > 35) {
    return { valid: false, reason: '相邻画面像素差异过大' };
  }
  if (match.secondDiff - match.confidence < 2) {
    return { valid: false, reason: '重复内容导致匹配位置不明确' };
  }
  return { valid: true };
}

// ══════════════════════════════════════════
// v1.2.1 深化：缺口“尽力无缝”填充
// 产品红线：绝不复制/插值出包含文字的行。只有确认缺口上下邻域是纯色或平缓渐变
// 背景（水平细节与跨带色差都足够小）时，才用邻域色延伸覆盖；否则留白或提示色标注，
// 宁可明示缺失也不伪造内容。
// ══════════════════════════════════════════
const GAP_BAND_ROWS = 6;
const GAP_FILL_DETAIL_MAX = 18;   // 带内像素相对行均值的平均最大通道偏差
const GAP_FILL_PEAK_MAX = 90;     // 带内单像素最大通道偏差（文字笔画/表格线会远超）
const GAP_FILL_VERTICAL_MAX = 16; // 带内行间颜色漂移（只允许平缓渐变）
const GAP_FILL_CROSS_MAX = 36;    // 上下邻域色差，超过则视为不同内容，不填充
const GAP_FILL_MAX_PIXELS = 200;  // 只填窄背景带；宽带内容缺失必须提示重录
// 与 manual-capture.js 的 MANUAL_MIN_GAP_PIXELS 保持一致：小于此值的缝隙多为取整误差。
// 两文件虽经 importScripts 载入同一全局作用域，这里仍本地定义以自包含、便于独立测试。
const STITCH_MIN_GAP_PIXELS = 8;

// 拼接内核版本：真机回报时用于确认新代码已加载（防止改了代码没重载扩展）。
const STITCH_KERNEL_VERSION = 'v1.2.8-overlay-margin';
// 宽锚定校正可能让后续帧整体下移；预分配画布时预留的头部空间，
// 收尾按实际绘制高度裁剪（surface.finish(limit)）。
const STITCH_ANCHOR_HEADROOM = 4096;

// 统计一段水平像素带的“背景纯度”。data 必须是以 (0,0) 为左上角的连续带数据。
function computeGapBandStats(data, width, rows) {
  const rowMeans = [];
  let detailSum = 0;
  let detailRows = 0;
  let alphaSum = 0;
  let alphaCount = 0;

  for (let y = 0; y < rows; y++) {
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    for (let x = 0; x < width; x += 4) {
      const i = (y * width + x) * 4;
      r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3]; n++;
    }
    if (n === 0) continue;
    const mr = r / n, mg = g / n, mb = b / n;
    rowMeans.push([mr, mg, mb]);
    alphaSum += a / n;
    alphaCount++;

    let devSum = 0;
    for (let x = 0; x < width; x += 4) {
      const i = (y * width + x) * 4;
      devSum += Math.max(
        Math.abs(data[i] - mr),
        Math.abs(data[i + 1] - mg),
        Math.abs(data[i + 2] - mb)
      );
    }
    detailSum += devSum / n;
    detailRows++;
  }
  if (rowMeans.length === 0) return null;

  const mean = [0, 0, 0];
  for (const rm of rowMeans) {
    mean[0] += rm[0]; mean[1] += rm[1]; mean[2] += rm[2];
  }
  mean[0] /= rowMeans.length;
  mean[1] /= rowMeans.length;
  mean[2] /= rowMeans.length;

  let verticalDelta = 0;
  let peakDev = 0;
  for (let y = 0; y < rowMeans.length; y++) {
    const rm = rowMeans[y];
    verticalDelta = Math.max(verticalDelta,
      Math.abs(rm[0] - mean[0]),
      Math.abs(rm[1] - mean[1]),
      Math.abs(rm[2] - mean[2])
    );
    for (let x = 0; x < width; x += 4) {
      const i = (y * width + x) * 4;
      peakDev = Math.max(peakDev,
        Math.abs(data[i] - mean[0]),
        Math.abs(data[i + 1] - mean[1]),
        Math.abs(data[i + 2] - mean[2])
      );
    }
  }
  return {
    mean,
    detail: detailRows ? detailSum / detailRows : 0,
    peakDev,
    verticalDelta,
    alpha: alphaCount ? alphaSum / alphaCount : 0
  };
}

// 只有上下邻域都被判定为“纯色/平缓渐变背景”且颜色接近时才允许填充。
// 任一带出现文字/网格线等细节，立即返回 false —— 这是不可越过的产品红线。
function canFillGapWithBackground(above, below) {
  if (!above || !below) return false;
  if (above.alpha < 250 || below.alpha < 250) return false;
  if (above.detail > GAP_FILL_DETAIL_MAX || below.detail > GAP_FILL_DETAIL_MAX) return false;
  if (above.peakDev > GAP_FILL_PEAK_MAX || below.peakDev > GAP_FILL_PEAK_MAX) return false;
  if (above.verticalDelta > GAP_FILL_VERTICAL_MAX || below.verticalDelta > GAP_FILL_VERTICAL_MAX) return false;
  const cross = Math.max(
    Math.abs(above.mean[0] - below.mean[0]),
    Math.abs(above.mean[1] - below.mean[1]),
    Math.abs(above.mean[2] - below.mean[2])
  );
  return cross <= GAP_FILL_CROSS_MAX;
}

// 填一条缺口带：
// - blank：留白（不透明白），不做任何标注；
// - 安全背景带：用上下邻域色做线性渐变填充（只填颜色，不含任何文字/行）；
// - 不安全 / 宽带：醒目提示色 + 上下边线，明确告诉用户此处内容未被录到。
function paintGapBand(outCtx, x, y, w, h, mode, above, below) {
  if (mode === 'blank') {
    outCtx.fillStyle = '#ffffff';
    outCtx.fillRect(x, y, w, h);
    return { filled: false, hinted: false, blank: true };
  }
  if (h > GAP_FILL_MAX_PIXELS || !canFillGapWithBackground(above, below)) {
    outCtx.fillStyle = 'rgba(255,138,0,0.32)';
    outCtx.fillRect(x, y, w, h);
    const border = Math.min(2, h);
    outCtx.fillStyle = 'rgba(224,88,0,0.95)';
    outCtx.fillRect(x, y, w, border);
    outCtx.fillRect(x, y + h - border, w, border);
    return { filled: false, hinted: true, blank: false };
  }
  const rgb = c => `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;
  const grad = outCtx.createLinearGradient(0, y, 0, y + h);
  grad.addColorStop(0, rgb(above.mean));
  grad.addColorStop(1, rgb(below.mean));
  outCtx.fillStyle = grad;
  outCtx.fillRect(x, y, w, h);
  return { filled: true, hinted: false, blank: false };
}

// 帧空白 / 暗色检测（Canvas 异步渲染与受控步进共用）。
function checkFrameBlank(pixelData, width, height, quiet) {
  // 8×8 网格采样：比 24 个伪随机点更能覆盖稀疏列表的文本行。
  // 用采样亮度标准差判定空白：稀疏但真实的页面（少量文字）std 很高，
  // 纯色/未渲染页 std 接近 0；再叠加暗像素计数双保险。
  const COLS = 8, ROWS = 8;
  const samples = [];
  for (let r = 0; r < ROWS; r++) {
    const y = Math.min(height - 1, Math.floor(height * (r + 0.5) / ROWS));
    for (let c = 0; c < COLS; c++) {
      const x = Math.min(width - 1, Math.floor(width * (c + 0.5) / COLS));
      const idx = (y * width + x) * 4;
      const R = pixelData[idx], G = pixelData[idx + 1], B = pixelData[idx + 2];
      samples.push({ r: R, g: G, b: B, lum: 0.299 * R + 0.587 * G + 0.114 * B });
    }
  }
  let totalDiff = 0;
  let pairCount = 0;
  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) {
      const a = samples[i], b = samples[j];
      totalDiff += Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
      pairCount++;
    }
  }
  const avgDiff = pairCount > 0 ? totalDiff / pairCount : 0;
  let mean = 0, mean2 = 0, dark = 0;
  for (const s of samples) {
    mean += s.lum; mean2 += s.lum * s.lum;
    if (s.lum < 180) dark++;
  }
  mean /= samples.length;
  const std = Math.sqrt(Math.max(0, mean2 / samples.length - mean * mean));
  const isBlank = std < 8 && dark < 2;
  if (!quiet) {
    console.log(`[SS-DIAG] 空白帧检测: std=${std.toFixed(1)}, dark=${dark}, ` +
      `avgDiff=${avgDiff.toFixed(1)}, isBlank=${isBlank}`);
  }
  return { isBlank, avgDiff, std, dark };
}

function checkFrameDark(pixelData, width, height, quiet) {
  const SAMPLE_COUNT = 16;
  let totalBrightness = 0;
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const x = Math.floor(width * (0.05 + 0.9 * ((i * 5 + 7) % SAMPLE_COUNT) / SAMPLE_COUNT));
    const y = Math.floor(height * (0.05 + 0.9 * ((i * 11 + 3) % SAMPLE_COUNT) / SAMPLE_COUNT));
    const idx = (y * width + x) * 4;
    totalBrightness += (pixelData[idx] + pixelData[idx + 1] + pixelData[idx + 2]) / 3;
  }
  const avgBrightness = totalBrightness / SAMPLE_COUNT;
  const isDark = avgBrightness < 30;
  if (isDark && !quiet) {
    console.log(`[SS-DIAG] 暗帧检测: avgBrightness=${avgBrightness.toFixed(1)}, isDark=${isDark}`);
  }
  return { isDark, avgBrightness };
}

async function stitchCapturedFrames(chunks, options = {}) {
  if (!chunks || chunks.length === 0) throw new Error('没有截到任何帧');
  if (chunks.length === 1) return chunks[0].dataUrl;

  const format = options.format || 'png';
  const quality = typeof options.quality === 'number' ? options.quality : 92;
  const strict = !!options.strict;
  // 默认 hint：无法安全填充的缺口用醒目提示色标注；blank 则纯留白。
  const gapFillMode = options.gapFillMode === 'blank' ? 'blank' : 'hint';
  const gapInfo = { gapCount: 0, gapPixels: 0, filledGaps: 0, hintedGaps: 0, blankGaps: 0 };
  const hasHeaderOverride = typeof options.headerH === 'number';
  let headerH = hasHeaderOverride ? Math.max(0, options.headerH) : 0;

  console.log(`[SS-DIAG] ${strict ? '手动' : '自动'}模式共 ${chunks.length} 帧，开始像素级对齐拼接...`);

  if (!hasHeaderOverride) {
    headerH = detectFrozenHeader(
      chunks[0].pixelData, chunks[0].width, chunks[0].height,
      chunks[1].pixelData, chunks[1].width, chunks[1].height
    );
  }
  console.log(`[SS-DIAG] 冻结表头高度: ${headerH}px`);

  let offsets;
  // 手动录屏模式在解析帧时已经算好每帧的绝对位置（基于滚动容器的 scrollTop），
  // 这里直接复用，不需要再做相对偏移累加。
  const hasPositions = Array.isArray(options.positions) &&
    options.positions.length === chunks.length;
  if (hasPositions) {
    offsets = options.positions.slice();
    console.log(`[SS-DIAG] 复用录制阶段计算的 ${offsets.length} 个绝对位置`);
  } else if (Array.isArray(options.offsets) && options.offsets.length === chunks.length) {
    offsets = options.offsets.slice();
    console.log(`[SS-DIAG] 复用录制阶段计算的 ${offsets.length} 个累计偏移`);
  } else {
    offsets = [0];
    let lastValidOffset = Math.max(0, options.initialOffset || 0);
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1];
      const curr = chunks[i];
      if (prev.width !== curr.width || prev.height !== curr.height) {
        const error = new Error(`第 ${i + 1} 帧尺寸发生变化，无法可靠拼接`);
        error.code = 'FRAME_SIZE_CHANGED';
        error.frameIndex = i;
        throw error;
      }

      const match = measureOffset(
        prev.pixelData, prev.width, prev.height,
        curr.pixelData, curr.width, curr.height,
        headerH,
        lastValidOffset
      );
      const validation = validateFrameMatch(match, prev.height, curr.height, headerH, strict);
      if (!validation.valid && strict) {
        const error = new Error(`第 ${i + 1} 帧无法可靠对齐：${validation.reason}`);
        error.code = 'FRAME_ALIGN_FAILED';
        error.frameIndex = i;
        error.confidence = match.confidence;
        throw error;
      }

      const offset = validation.valid ? match.offset : lastValidOffset;
      if (!validation.valid) {
        console.log(`[SS-DIAG] 帧${i} 测量失败(置信度=${Math.round(match.confidence)})，回退到 ${offset}px`);
      } else {
        lastValidOffset = offset;
      }
      offsets.push(offsets[i - 1] + offset);
      console.log(`[SS-DIAG] 帧${i} 实测=${match.offset}px(有效=${validation.valid}), 采用=${offset}px, 累计=${offsets[i]}px`);
    }
  }

  const physW = chunks[0].width;
  // 绝对定位模式下位置可能有重叠或空隙，画布高度取“最底部”。
  const totalPhysH = hasPositions
    ? Math.max(...offsets.map((p, i) => p + chunks[i].height))
    : offsets[offsets.length - 1] + chunks[chunks.length - 1].height;

  // P0 分块输出：高度超过单画布上限时切成多条带，画完一条立即编码释放，
  // 内存不随输出高度增长；单块场景与旧单画布行为一致。
  // P1：宽锚定/跳过可能改变最终底边，预分配 totalPhysH + headroom，
  // 收尾按实际 coveredBottom 裁剪。
  const surface = createTiledSurface(physW, totalPhysH + STITCH_ANCHOR_HEADROOM, {
    format,
    quality,
    background: format === 'jpeg' ? '#ffffff' : null
  });
  if (surface.tiled) {
    console.log(`[SS-DIAG] 超长输出：${physW}x${totalPhysH}px 分为 ` +
      `${surface.plan.tiles.length} 段（每段约 ${surface.plan.tileHeight}px）`);
  }

  // positions 模式使用 drawAt 状态机；非 positions（Canvas 自动 / 累计偏移）
  // 只需借用同一个接缝校验探针。
  const stitcher = createPositionedStitcher({ surface, physW, headerH, gapFillMode, gapInfo });
  const drawer = hasPositions ? stitcher : null;
  // 绝对定位模式下已绘制到的最底部；只补画未覆盖的部分，
  // 避免后一帧用略微偏移的位置覆盖已画内容，形成“双层字”重影。
  // （非 positions 路径沿用累计偏移绘制，这里单独记录。）
  let coveredBottom = 0;
  // 非 positions 路径的接缝校正：offsets 来自逐对 measureOffset 累计，
  // 周期内容可能让某一对偏出一个行距，落笔前用已绘制像素复核并平移后续帧。
  let autoPosCorrection = 0;
  let autoSeamCorrections = 0;
  let autoSeamRejects = 0;

  for (let i = 0; i < chunks.length; i++) {
    const img = await createImageBitmap(await fetch(chunks[i].dataUrl).then(r => r.blob()));
    if (i === 0) {
      const crop0 = Math.max(0, Math.round((chunks[0] && chunks[0].bottomCrop) || 0));
      const visible0 = Math.max(1, img.height - crop0);
      surface.drawImageSlice(img, 0, 0, visible0);
      coveredBottom = visible0;
      if (drawer) drawer.drawFirst(img, visible0);
    } else if (drawer) {
      // positions 模式：接缝校验 / 宽锚定 / 重叠区重绘都在 drawer 内，
      // 由它负责关闭位图并释放已经编码的输出条带。
      await drawer.drawAt(img, offsets[i], {
        index: i,
        usedDEst: !!(chunks[i] && chunks[i].usedDEst === true),
        verified: !chunks[i] || !chunks[i].alignSource || chunks[i].alignSource === 'content',
        bottomCrop: (chunks[i] && chunks[i].bottomCrop) || 0
      }, i === chunks.length - 1);
      coveredBottom = drawer.coveredBottom;
      continue;
    } else {
      const frameTop = offsets[i] + autoPosCorrection;
      const bodyDstY = frameTop + headerH;
      const overlapH = Math.max(0, coveredBottom - bodyDstY);
      let srcY = Math.min(img.height, headerH + overlapH);
      const dstY = bodyDstY + overlapH;
      // 只在紧接上一帧底部续画时校验（有真缺口时上方没有可比对的内容）。
      if (dstY === coveredBottom && dstY > 0 && srcY < img.height) {
        const seam = await stitcher.verifySeam(frameTop, dstY, img, headerH);
        if (seam && seam.strong) {
          const cand = Math.max(headerH, Math.min(img.height - 1, srcY + seam.fix.delta));
          const applied = cand - srcY;
          if (applied !== 0 && Math.abs(autoPosCorrection - applied) <= STITCH_ANCHOR_HEADROOM) {
            console.log(`[SS-DIAG] 自动接缝校正 帧${i}: δ=${applied}px ` +
              `MAD ${seam.fix.zeroMad.toFixed(2)}→${seam.fix.mad.toFixed(2)}`);
            srcY = cand;
            autoPosCorrection -= applied;
            autoSeamCorrections++;
          }
        } else if (seam && seam.suspicious) {
          // 明显不连续但无唯一可信校正：不改内容（该帧含独有的新内容，
          // 跳过会丢真实信息），仅记录供排查。
          autoSeamRejects++;
          console.log(`[SS-DIAG] 自动接缝异常 帧${i}: 零位移MAD=${seam.fix.zeroMad.toFixed(2)}，保留原位置`);
        }
      }
      const drawH = img.height - srcY;
      if (drawH > 0) {
        surface.drawImageSlice(img, srcY, dstY, drawH);
        coveredBottom = Math.max(coveredBottom, dstY + drawH);
      }
    }
    if (typeof img.close === 'function') img.close();
    // 绘制前沿推进后释放已经远离前沿的条带；保留 carry 行供下一帧接缝读取。
    await surface.releaseExpired(coveredBottom);
  }

  const drawerStats = drawer ? drawer.stats : null;
  const seamCorrections = drawerStats ? drawerStats.seamCorrections : autoSeamCorrections;
  const anchorCorrections = drawerStats ? drawerStats.anchorCorrections : 0;
  const skippedUnverified = drawerStats ? drawerStats.skippedUnverified : 0;
  const overlapRedraws = drawerStats ? drawerStats.overlapRedraws : 0;

  // 接缝校正会改变实际底边，统一按真实绘制高度裁剪。
  const finalHeight = Math.max(1, Math.min(surface.plan.height,
    Math.round(coveredBottom > 0 ? coveredBottom : totalPhysH)));

  // 分块表面统一收尾：单块返回 dataUrl 字符串（兼容旧调用方），
  // 超长输出返回 { __ssTiled, tiles, width, height, tileHeights }。
  const encoded = await surface.finish(finalHeight);
  const dataUrls = encoded.dataUrls;
  const outHeight = encoded.plan.height;
  const tiledResult = dataUrls.length > 1 ? {
    __ssTiled: true,
    tiles: dataUrls,
    width: physW,
    height: outHeight,
    tileHeights: encoded.plan.tileHeights,
    format
  } : dataUrls[0];
  // 单块仍是 dataUrl 字符串（不破坏旧调用方）；超长输出走分块对象。
  // 缺口统计通过 options.result 回传。
  if (options.result && typeof options.result === 'object') {
    options.result.tiled = dataUrls.length > 1;
    options.result.tileCount = dataUrls.length;
    options.result.outputWidth = physW;
    options.result.outputHeight = outHeight;
    options.result.gapCount = gapInfo.gapCount;
    options.result.gapPixels = Math.round(gapInfo.gapPixels);
    options.result.filledGaps = gapInfo.filledGaps;
    options.result.hintedGaps = gapInfo.hintedGaps;
    options.result.blankGaps = gapInfo.blankGaps;
    options.result.gapFillMode = gapFillMode;
    // v1.2.1 内容对齐：LOW/FAIL 接缝未校验计数（由 manual-capture 透传）。
    // 仅计数回传，绘制逻辑与自动模式 strict:false 路径零改动。
    options.result.unverifiedSeams = Math.max(0, Number(options.unverifiedSeams) || 0);
    // v3.5 接缝像素校验：实际改判的接缝数（真机质量回归用）。
    options.result.seamCorrections = seamCorrections;
    // P1：宽锚定校正 / 无法锚定被跳过的未校验帧。
    options.result.anchorCorrections = anchorCorrections;
    options.result.skippedUnverified = skippedUnverified;
    // v1.2.4：重叠区清晰度重绘次数（入场动画/淡化行的修复量）。
    options.result.overlapRedraws = overlapRedraws;
    // 非 positions（Canvas 自动）路径：接缝异常但无唯一可信校正的次数。
    options.result.seamRejects = autoSeamRejects;
  }
  console.log(`[SS-DIAG] 拼接完成: ${physW}x${outHeight} 像素, ` +
    `输出=${dataUrls.length}段, 缺口=${gapInfo.gapCount}处 ` +
    `${gapInfo.gapPixels}px (安全填充=${gapInfo.filledGaps}, 提示=${gapInfo.hintedGaps}), ` +
    `未校验接缝=${Math.max(0, Number(options.unverifiedSeams) || 0)}, ` +
    `接缝像素校正=${seamCorrections}处, 接缝异常保留=${autoSeamRejects}处, ` +
    `宽锚定校正=${anchorCorrections}处, ` +
    `跳过未锚定帧=${skippedUnverified}, 重叠区重绘=${overlapRedraws}处, ` +
    `stitch=${STITCH_KERNEL_VERSION}`);
  return tiledResult;
}

/**
 * 流式（回收型）拼接会话。
 *
 * 与 stitchCapturedFrames 的区别：调用方每截到一帧就 push 一次，内部立即按
 * positions 绘制进分块表面、编码已远离前沿的条带，并释放该帧的 dataUrl。
 * 只保留最近一帧等待「是否最后一帧」的判定，内存峰值 = 1~2 帧 + 一条输出
 * 条带，不再随采集段数线性增长，可支撑更长的无限滚动列表。
 *
 * 拼接语义与批量路径一致（共用 createPositionedStitcher）：接缝像素校验、
 * 宽锚定 / 跳过、重叠区清晰度重绘、缺口提示都不变。
 *
 * @param {{width:number, maxHeight:number, headerH?:number, format?:string,
 *          quality?:number, gapFillMode?:string, result?:object}} options
 *   maxHeight 为名义输出高度的上界（内部额外预留锚定余量）。
 */
function createStreamingStitch(options = {}) {
  const format = options.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = typeof options.quality === 'number' ? options.quality : 92;
  const gapFillMode = options.gapFillMode === 'blank' ? 'blank' : 'hint';
  const gapInfo = { gapCount: 0, gapPixels: 0, filledGaps: 0, hintedGaps: 0, blankGaps: 0 };
  const result = options.result && typeof options.result === 'object' ? options.result : null;
  const physW = Math.round(options.width);
  const maxHeight = Math.max(1, Math.round(options.maxHeight));

  const surface = createTiledSurface(physW, maxHeight + STITCH_ANCHOR_HEADROOM, {
    format,
    quality,
    background: format === 'jpeg' ? '#ffffff' : null
  });
  const drawer = createPositionedStitcher({
    surface, physW,
    headerH: options.headerH || 0,
    gapFillMode,
    gapInfo
  });

  let pending = null;      // { chunk, position }：等待确认是否最后一帧
  let frameIndex = 0;
  let finished = false;

  async function drawFrame(chunk, position, isLast) {
    const img = await createImageBitmap(await fetch(chunk.dataUrl).then(r => r.blob()));
    const idx = frameIndex++;
    const crop = Math.max(0, Math.min(Math.round(chunk.bottomCrop || 0), img.height - 1));
    if (idx === 0) {
      const visible = Math.max(1, img.height - crop);
      surface.drawImageSlice(img, 0, 0, visible);
      drawer.drawFirst(img, visible);
      if (typeof img.close === 'function') img.close();
    } else {
      await drawer.drawAt(img, position, {
        index: idx,
        usedDEst: chunk.usedDEst === true,
        verified: !chunk.alignSource || chunk.alignSource === 'content',
        bottomCrop: crop
      }, isLast);
    }
    // 已绘制进输出条带，立刻释放原始帧，避免历史帧常驻内存。
    chunk.dataUrl = null;
  }

  return {
    get width() { return physW; },
    get frameCount() { return frameIndex + (pending ? 1 : 0); },
    get drawnBottom() { return drawer.coveredBottom; },
    setHeaderH(h) { drawer.setHeaderH(h); },

    // chunk: { dataUrl, width, height, usedDEst?, alignSource? }
    // position: 该帧顶部的物理像素位置（首帧必须为 0）
    async push(chunk, position) {
      if (finished) throw new Error('流式拼接已结束');
      if (!chunk || !chunk.dataUrl) throw new Error('流式拼接收到空帧');
      const pos = Math.max(0, Math.round(position || 0));
      if (frameIndex === 0 && pending === null && pos !== 0) {
        throw new Error('流式拼接要求首帧位置为 0');
      }
      if (pos + Math.round(chunk.height) > surface.plan.height) {
        throw new Error(`流式拼接输出高度超出预估上限（${pos + chunk.height} > ${surface.plan.height}）`);
      }
      if (pending) {
        // 新帧到达 ⇒ 上一帧确定不是最后一帧，可以立即绘制并释放。
        await drawFrame(pending.chunk, pending.position, false);
        pending = null;
      }
      pending = { chunk, position: pos };
    },

    async finish() {
      if (finished) throw new Error('流式拼接已结束');
      finished = true;
      if (!pending) throw new Error('流式拼接没有可用的帧');
      await drawFrame(pending.chunk, pending.position, true);
      pending = null;

      // 宽锚定 / 跳过可能改变实际底边，按真实绘制高度裁剪。
      const finalHeight = Math.max(1, Math.min(surface.plan.height, Math.round(drawer.coveredBottom)));
      const encoded = await surface.finish(finalHeight);
      const dataUrls = encoded.dataUrls;
      const outHeight = encoded.plan.height;
      const tiledResult = dataUrls.length > 1 ? {
        __ssTiled: true,
        tiles: dataUrls,
        width: physW,
        height: outHeight,
        tileHeights: encoded.plan.tileHeights,
        format
      } : dataUrls[0];

      const stats = drawer.stats;
      if (result) {
        result.tiled = dataUrls.length > 1;
        result.tileCount = dataUrls.length;
        result.outputWidth = physW;
        result.outputHeight = outHeight;
        result.gapCount = gapInfo.gapCount;
        result.gapPixels = Math.round(gapInfo.gapPixels);
        result.filledGaps = gapInfo.filledGaps;
        result.hintedGaps = gapInfo.hintedGaps;
        result.blankGaps = gapInfo.blankGaps;
        result.gapFillMode = gapFillMode;
        result.seamCorrections = stats.seamCorrections;
        result.anchorCorrections = stats.anchorCorrections;
        result.skippedUnverified = stats.skippedUnverified;
        result.overlapRedraws = stats.overlapRedraws;
      }
      console.log(`[SS-DIAG] 流式拼接完成: ${physW}x${outHeight} 像素, ` +
        `输出=${dataUrls.length}段, 缺口=${gapInfo.gapCount}处 ${Math.round(gapInfo.gapPixels)}px, ` +
        `接缝像素校正=${stats.seamCorrections}处, 宽锚定校正=${stats.anchorCorrections}处, ` +
        `跳过未锚定帧=${stats.skippedUnverified}, 重叠区重绘=${stats.overlapRedraws}处, ` +
        `stream=1, stitch=${STITCH_KERNEL_VERSION}`);
      return tiledResult;
    }
  };
}

// ══════════════════════════════════════════
// 辅助：区域截图 - 虚拟滚动 Canvas 策略
// ══════════════════════════════════════════
// 钉钉/腾讯文档等在线文档使用固定尺寸 Canvas + JS 虚拟滚动，
// 没有标准 CSS 滚动容器（scrollH == clientH）。
// 此策略通过 JS WheelEvent 逐帧滚动，逐帧截图，最后像素级对齐拼接。
// ══════════════════════════════════════════
async function captureCanvasVirtualScroll(tabId, selector, elX, elY, elW, clientH, dpr, format = 'png', quality = 92, isCancelledFn = null, maxScrollRounds = 0) {
  const STEP_RATIO = 0.85;            // 每帧滚动 85% 视口高度（保留 15% 重叠用于对齐）
  const MAX_SEGS = 100;               // 自动模式最多 100 帧
  const hasRoundLimit = maxScrollRounds > 0;
  const maxFrames = hasRoundLimit ? Math.min(MAX_SEGS, maxScrollRounds + 1) : MAX_SEGS;
  const MIN_SEGS = hasRoundLimit ? Math.min(3, maxFrames) : 10; // 防止过早触发底部检测
  const STUCK_THRESHOLD = 3;          // 连续 3 次滚动无效才判定到底
  const WHEEL_DELTA = Math.round(clientH * STEP_RATIO); // 每次滚动的 CSS 像素

  console.log('[SS-DIAG] 虚拟滚动策略参数:', JSON.stringify({
    selector, elX, elY, elW, clientH, dpr, format, WHEEL_DELTA, maxFrames, maxScrollRounds, MIN_SEGS, STUCK_THRESHOLD
  }));

  // ── 辅助：采样 Canvas 多个位置像素（用于检测滚动是否有效）──
  async function sampleCanvasPixels() {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(function(){
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        var canvas = el.tagName.toLowerCase() === 'canvas' ? el : el.querySelector('canvas');
        if (!canvas) return null;
        try {
          var ctx2d = canvas.getContext('2d');
          if (!ctx2d) return null;
          var w = canvas.width, h = canvas.height;
          // 4 个采样点：中心、中心偏下、右下、左下（增加采样点提高可靠性）
          var p1 = ctx2d.getImageData(Math.floor(w*0.5), Math.floor(h*0.5), 1, 1).data;
          var p2 = ctx2d.getImageData(Math.floor(w*0.5), Math.floor(h*0.75), 1, 1).data;
          var p3 = ctx2d.getImageData(Math.floor(w*0.75), Math.floor(h*0.75), 1, 1).data;
          var p4 = ctx2d.getImageData(Math.floor(w*0.25), Math.floor(h*0.75), 1, 1).data;
          return {
            p1: { r: p1[0], g: p1[1], b: p1[2] },
            p2: { r: p2[0], g: p2[1], b: p2[2] },
            p3: { r: p3[0], g: p3[1], b: p3[2] },
            p4: { r: p4[0], g: p4[1], b: p4[2] }
          };
        } catch(e) { return null; }
      })()`,
      returnByValue: true
    });
    return res.result ? res.result.value : null;
  }

  // ── 辅助：比较两组采样点的总变化量 ──
  function calcPixelDelta(before, after) {
    let total = 0;
    for (const key of ['p1', 'p2', 'p3', 'p4']) {
      const b = before[key], a = after[key];
      if (!b || !a) continue;
      total += Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
    }
    return total;
  }

  // ── 辅助：等待 Canvas 像素稳定（用于异步渲染的 Canvas 应用如腾讯文档）──
  // 滚动后 Canvas 可能需要异步加载数据并重绘，此函数轮询采样直到像素不再变化。
  // minWait: 最少等待时间（ms）
  // maxWait: 最大等待时间（ms）
  // stabilityThreshold: 连续两次采样变化小于此值认为已稳定
  // ══════════════════════════════════════════
  async function waitCanvasStable(minWait = 1200, maxWait = 6000, stabilityThreshold = 10) {
    // 1. 先等待最小时间
    await sleep(minWait);

    // 2. 轮询检测 Canvas 是否稳定
    let prev = await sampleCanvasPixels();
    if (!prev) {
      console.log('[SS-DIAG] Canvas 稳定检测：无法采样，跳过');
      return;
    }

    const startTime = Date.now();
    const pollInterval = 300; // 每 300ms 采样一次
    let stableRounds = 0; // 连续稳定的次数

    while (Date.now() - startTime < maxWait - minWait) {
      await sleep(pollInterval);
      const curr = await sampleCanvasPixels();
      if (!curr) return;

      const delta = calcPixelDelta(prev, curr);
      console.log(`[SS-DIAG] Canvas 稳定检测: delta=${delta}, threshold=${stabilityThreshold}`);

      if (delta < stabilityThreshold) {
        stableRounds++;
        if (stableRounds >= 2) { // 连续 2 次稳定才确认
          console.log(`[SS-DIAG] Canvas 已稳定，共等待 ${Date.now() - startTime + minWait}ms`);
          return;
        }
      } else {
        stableRounds = 0; // 不稳定，重置计数
      }
      prev = curr;
    }

    console.log(`[SS-DIAG] Canvas 稳定检测超时 (${maxWait}ms)，强制继续`);
  }

  const chunks = [];  // { dataUrl, width, height, pixelData }
  let stuckCount = 0;  // 连续滚动无效计数
  let useSmallerDelta = false; // 当滚不动时尝试减小滚动量
  let consecutiveBlankFrames = 0; // 连续空白帧计数（用于加速底部退出）

  // ── 滚动方法自动检测 ──
  // 'jsWheel'     = JS WheelEvent（默认，钉钉文档有效）
  // 'cdpWheel'    = CDP Input.dispatchMouseEvent（真实事件，isTrusted: true）
  // 'programmatic'= scrollTop/scrollBy 程序化滚动
  // 'keyboard'    = CDP Input.dispatchKeyEvent（PageDown/ArrowDown，电子表格编辑器常用）
  // 'touch'       = Touch 拖拽模拟（移动端优先应用）
  // 'pointer'     = Pointer 拖拽模拟（统一事件模型应用）
  // 'internal'    = 直接调用页面内部 API（最后手段）
  let scrollMethod = 'jsWheel';
  let cdpViewportCoords = null;  // CDP 滚轮所需的视口坐标
  let cdpWheelAvailable = null;  // null = 未测试, true/false
  let keyboardAvailable = null;  // null = 未测试, true/false
  let touchAvailable = null;     // null = 未测试, true/false
  let pointerAvailable = null;   // null = 未测试, true/false
  let internalApiAvailable = null; // null = 未测试, true/false

  try {
    for (let i = 0; i < maxFrames; i++) {
      if (isCancelledFn ? isCancelledFn() : false) throw new Error('截图已取消');
      if (typeof controlledFinishRequested !== 'undefined' &&
          controlledFinishRequested && chunks.length > 0) {
        console.log('[SS-DIAG] 用户结束虚拟滚动采集');
        break;
      }
      const progressText = hasRoundLimit
        ? `正在截取虚拟滚动第 ${i + 1}/${maxFrames} 帧...`
        : `正在截取虚拟滚动第 ${i + 1} 帧...`;
      try { chrome.runtime.sendMessage({ action: 'screenshotProgress', message: progressText }); } catch (_) {}

      // ── 截图并保存当前帧 ──
      const chunk = await captureRegionFrame(tabId, {
        x: elX, y: elY, width: elW, height: clientH
      }, format);
      chunks.push(chunk);
      console.log(`[SS-DIAG] 虚拟滚动 帧${i+1} 已截取 (${chunk.width}×${chunk.height})`);

      // ── 检测异常帧（空白/暗色/渲染未完成）──
      // 腾讯文档等异步渲染 Canvas 可能截到空白或暗色（渲染中途清空状态）
      const blankCheck = checkFrameBlank(chunk.pixelData, chunk.width, chunk.height);
      const darkCheck = checkFrameDark(chunk.pixelData, chunk.width, chunk.height);
      const isBadFrame = (blankCheck.isBlank || darkCheck.isDark) && i > 0;

      if (isBadFrame) {
        const reason = blankCheck.isBlank ? '空白' : '暗色';
        console.log(`[SS-DIAG] 帧${i+1} 检测到${reason}帧，重试中...`);
        // 额外等待并重截一次（给异步渲染更多时间）
        await waitCanvasStable(2000, 6000);
        const retryRes = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
          format, fromSurface: true, captureBeyondViewport: true,
          clip: { x: elX, y: elY, width: elW, height: clientH, scale: 1 }
        });
        const retryMime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
        const retryDataUrl = 'data:' + retryMime + ';base64,' + retryRes.data;
        const retryImg = await createImageBitmap(await fetch(retryDataUrl).then(r => r.blob()));
        const retryC = new OffscreenCanvas(retryImg.width, retryImg.height);
        const retryCtx = retryC.getContext('2d');
        retryCtx.drawImage(retryImg, 0, 0);
        const retryImageData = retryCtx.getImageData(0, 0, retryImg.width, retryImg.height);

        const retryBlankCheck = checkFrameBlank(retryImageData.data, retryImageData.width, retryImageData.height);
        const retryDarkCheck = checkFrameDark(retryImageData.data, retryImageData.width, retryImageData.height);

        if (!retryBlankCheck.isBlank && !retryDarkCheck.isDark) {
          console.log(`[SS-DIAG] 帧${i+1} 重截成功，替换异常帧`);
          consecutiveBlankFrames = 0; // 恢复成功，重置计数
          chunks[chunks.length - 1] = {
            dataUrl: retryDataUrl,
            width: retryImageData.width,
            height: retryImageData.height,
            pixelData: retryImageData.data
          };
        } else {
          consecutiveBlankFrames++;
          console.log(`[SS-DIAG] 帧${i+1} 重截仍为${reason}帧 (连续${consecutiveBlankFrames}次)`);
          // 连续 3 次异常帧 = 必定到达底部，无条件退出
          if (consecutiveBlankFrames >= 3) {
            console.log('[SS-DIAG] 连续3次异常帧，确认到达底部，终止');
            break;
          }
        }
      } else {
        consecutiveBlankFrames = 0; // 正常帧，重置计数
      }

      // 已达到帧数上限：最后一帧截完后直接结束，避免额外多滚一次。
      if (i + 1 >= maxFrames) {
        console.log(`[SS-DIAG] 已达到帧数上限 (${maxFrames})，停止截取`);
        break;
      }

      // ── 滚动前采样 ──
      const beforePixels = await sampleCanvasPixels();
      if (!beforePixels) {
        console.log('[SS-DIAG] 无法采样 Canvas 像素，停止滚动');
        break;
      }

      // ── 发送滚动事件 ──
      const actualDelta = useSmallerDelta ? Math.round(WHEEL_DELTA / 2) : WHEEL_DELTA;
      console.log(`[SS-DIAG] 虚拟滚动 帧${i+1}: 滚动方法=${scrollMethod}, deltaY=${actualDelta}${useSmallerDelta ? ' (减半重试)' : ''}`);

      if (scrollMethod === 'cdpWheel') {
        // CDP 真实滚轮事件
        if (cdpViewportCoords) {
          await dispatchCdpWheelEvent(tabId, cdpViewportCoords.x, cdpViewportCoords.y, actualDelta);
        }
      } else if (scrollMethod === 'programmatic') {
        // 程序化滚动
        await tryProgrammaticScroll(tabId, selector, actualDelta);
      } else if (scrollMethod === 'keyboard') {
        // 键盘滚动：PageDown 2次 + ArrowDown 8次，约等于一屏高度
        const pageDownCount = Math.max(1, Math.round(actualDelta / clientH * 2));
        const arrowDownCount = Math.max(2, Math.round(actualDelta / 20));
        await dispatchKeyboardScroll(tabId, selector, pageDownCount, arrowDownCount);
      } else if (scrollMethod === 'touch') {
        // Touch 拖拽模拟滚动（移动端优先应用）
        await dispatchTouchScroll(tabId, selector, Math.min(actualDelta, clientH * 0.6));
      } else if (scrollMethod === 'pointer') {
        // Pointer 拖拽模拟滚动（统一事件模型应用）
        await dispatchPointerScroll(tabId, selector, Math.min(actualDelta, clientH * 0.6));
      } else if (scrollMethod === 'internal') {
        // 直接调用页面内部 API（最后手段）
        await tryInternalScrollApi(tabId, selector, actualDelta);
      } else {
        // JS WheelEvent（默认）
        await dispatchJsWheelEvent(tabId, selector, actualDelta);
      }
      await waitCanvasStable(1200, 6000); // 等待 Canvas 稳定（腾讯文档等异步渲染应用需要）

      // ── 滚动后采样 ──
      const afterPixels = await sampleCanvasPixels();
      if (!afterPixels) {
        console.log('[SS-DIAG] 滚动后无法采样 Canvas 像素，停止滚动');
        break;
      }

      // ── 比较像素变化 ──
      const pixelDelta = calcPixelDelta(beforePixels, afterPixels);
      console.log(`[SS-DIAG] 帧${i+1} 像素变化: delta=${pixelDelta} (方法=${scrollMethod})`);

      // 底部检测：需要连续 STUCK_THRESHOLD 次 delta < 15 才判定到底（前 MIN_SEGS 帧不检测）
      if (pixelDelta < 15) {
        stuckCount++;
        console.log(`[SS-DIAG] 像素变化小，累计无效滚动: ${stuckCount}/${STUCK_THRESHOLD}`);

        // ── 自动切换滚动方法（前5帧内才尝试，避免浪费时间）──
        if (stuckCount <= 3 && i < 6 && scrollMethod === 'jsWheel') {
          // 1. 尝试 CDP 真实滚轮事件
          if (cdpWheelAvailable === null) {
            cdpViewportCoords = await getCanvasViewportCoords(tabId, selector);
            if (cdpViewportCoords) {
              cdpWheelAvailable = await dispatchCdpWheelEvent(tabId, cdpViewportCoords.x, cdpViewportCoords.y, actualDelta);
              if (cdpWheelAvailable) {
                await waitCanvasStable(800, 4000);
                const cdpAfter = await sampleCanvasPixels();
                if (cdpAfter && calcPixelDelta(beforePixels, cdpAfter) >= 15) {
                  scrollMethod = 'cdpWheel';
                  stuckCount = 0;
                  useSmallerDelta = false;
                  console.log('[SS-DIAG] 自动切换到 CDP mouseWheel（isTrusted: true）');
                  continue;
                }
              }
            } else {
              cdpWheelAvailable = false;
            }
          }

          // 2. CDP 滚轮不行，尝试程序化滚动
          console.log('[SS-DIAG] CDP mouseWheel 无效，尝试程序化滚动...');
          await tryProgrammaticScroll(tabId, selector, actualDelta);
          await waitCanvasStable(800, 4000);
          const progAfter = await sampleCanvasPixels();
          if (progAfter && calcPixelDelta(beforePixels, progAfter) >= 15) {
            scrollMethod = 'programmatic';
            stuckCount = 0;
            useSmallerDelta = false;
            console.log('[SS-DIAG] 自动切换到程序化滚动（scrollBy/scrollTop）');
            continue;
          }

          // 3. 程序化也不行，尝试键盘事件（PageDown/ArrowDown）
          if (keyboardAvailable === null) {
            console.log('[SS-DIAG] 程序化滚动无效，尝试键盘滚动...');
            keyboardAvailable = await dispatchKeyboardScroll(tabId, selector, 2, 8);
            if (keyboardAvailable) {
              await waitCanvasStable(1200, 5000); // 键盘事件触发后需要更长时间重绘
              const kbAfter = await sampleCanvasPixels();
              if (kbAfter && calcPixelDelta(beforePixels, kbAfter) >= 15) {
                scrollMethod = 'keyboard';
                stuckCount = 0;
                useSmallerDelta = false;
                console.log('[SS-DIAG] 自动切换到键盘滚动（PageDown/ArrowDown）');
                continue;
              }
            }
          }

          // 4. 键盘也不行，尝试 Touch 拖拽
          if (touchAvailable === null) {
            console.log('[SS-DIAG] 键盘滚动无效，尝试 Touch 拖拽...');
            touchAvailable = await dispatchTouchScroll(tabId, selector, Math.min(actualDelta, clientH * 0.6));
            if (touchAvailable && touchAvailable.ok) {
              await waitCanvasStable(1000, 5000);
              const touchAfter = await sampleCanvasPixels();
              if (touchAfter && calcPixelDelta(beforePixels, touchAfter) >= 15) {
                scrollMethod = 'touch';
                stuckCount = 0;
                useSmallerDelta = false;
                console.log('[SS-DIAG] 自动切换到 Touch 拖拽滚动');
                continue;
              }
            }
          }

          // 5. Touch 也不行，尝试 Pointer 拖拽
          if (pointerAvailable === null) {
            console.log('[SS-DIAG] Touch 拖拽无效，尝试 Pointer 拖拽...');
            pointerAvailable = await dispatchPointerScroll(tabId, selector, Math.min(actualDelta, clientH * 0.6));
            if (pointerAvailable && pointerAvailable.ok) {
              await waitCanvasStable(1000, 5000);
              const ptrAfter = await sampleCanvasPixels();
              if (ptrAfter && calcPixelDelta(beforePixels, ptrAfter) >= 15) {
                scrollMethod = 'pointer';
                stuckCount = 0;
                useSmallerDelta = false;
                console.log('[SS-DIAG] 自动切换到 Pointer 拖拽滚动');
                continue;
              }
            }
          }

          // 6. Pointer 也不行，探查并尝试内部 API
          if (internalApiAvailable === null) {
            console.log('[SS-DIAG] Pointer 拖拽无效，探查页面内部 API...');
            const probeResult = await probeInternalScrollApi(tabId, selector);
            console.log('[SS-DIAG] 内部 API 探查结果:', JSON.stringify(probeResult));
            const intResult = await tryInternalScrollApi(tabId, selector, actualDelta);
            if (intResult && intResult.ok && intResult.attempts && intResult.attempts.length > 0) {
              internalApiAvailable = true;
              await waitCanvasStable(1000, 5000);
              const intAfter = await sampleCanvasPixels();
              if (intAfter && calcPixelDelta(beforePixels, intAfter) >= 15) {
                scrollMethod = 'internal';
                stuckCount = 0;
                useSmallerDelta = false;
                console.log('[SS-DIAG] 自动切换到内部 API 滚动，方法:', intResult.attempts);
                continue;
              }
            }
          }

          // 7. 所有方法都无效，尝试减半滚动量
          if (!useSmallerDelta) {
            console.log('[SS-DIAG] 所有滚动方法无效，尝试减半滚动量');
            useSmallerDelta = true;
            continue;
          }
        }

        // 已锁定非 JS Wheel 方法后，第一次 stuck 尝试减半滚动量
        if (stuckCount === 1 && scrollMethod !== 'jsWheel' && !useSmallerDelta) {
          console.log('[SS-DIAG] 尝试减半滚动量重试');
          useSmallerDelta = true;
          continue;
        }

        // JS Wheel 模式下前3次 stuck 内，再次尝试其他方法（CDP Input 域可能刚准备好）
        if (stuckCount === 2 && scrollMethod === 'jsWheel') {
          console.log('[SS-DIAG] 再次尝试键盘/Touch/Pointer/Internal 滚动...');
          // 键盘
          if (keyboardAvailable === null) {
            keyboardAvailable = await dispatchKeyboardScroll(tabId, selector, 2, 8);
            if (keyboardAvailable) {
              await waitCanvasStable(1200, 5000);
              const kbAfter = await sampleCanvasPixels();
              if (kbAfter && calcPixelDelta(beforePixels, kbAfter) >= 15) {
                scrollMethod = 'keyboard';
                stuckCount = 0;
                useSmallerDelta = false;
                console.log('[SS-DIAG] 自动切换到键盘滚动（PageDown/ArrowDown）');
                continue;
              }
            }
          }
          // Touch
          if (touchAvailable === null) {
            touchAvailable = await dispatchTouchScroll(tabId, selector, Math.min(actualDelta, clientH * 0.6));
            if (touchAvailable && touchAvailable.ok) {
              await waitCanvasStable(1000, 5000);
              const touchAfter = await sampleCanvasPixels();
              if (touchAfter && calcPixelDelta(beforePixels, touchAfter) >= 15) {
                scrollMethod = 'touch';
                stuckCount = 0;
                useSmallerDelta = false;
                console.log('[SS-DIAG] 自动切换到 Touch 拖拽滚动');
                continue;
              }
            }
          }
          // Pointer
          if (pointerAvailable === null) {
            pointerAvailable = await dispatchPointerScroll(tabId, selector, Math.min(actualDelta, clientH * 0.6));
            if (pointerAvailable && pointerAvailable.ok) {
              await waitCanvasStable(1000, 5000);
              const ptrAfter = await sampleCanvasPixels();
              if (ptrAfter && calcPixelDelta(beforePixels, ptrAfter) >= 15) {
                scrollMethod = 'pointer';
                stuckCount = 0;
                useSmallerDelta = false;
                console.log('[SS-DIAG] 自动切换到 Pointer 拖拽滚动');
                continue;
              }
            }
          }
          // 内部 API
          if (internalApiAvailable === null) {
            const probeResult = await probeInternalScrollApi(tabId, selector);
            console.log('[SS-DIAG] 内部 API 探查结果:', JSON.stringify(probeResult));
            const intResult = await tryInternalScrollApi(tabId, selector, actualDelta);
            if (intResult && intResult.ok && intResult.attempts && intResult.attempts.length > 0) {
              internalApiAvailable = true;
              await waitCanvasStable(1000, 5000);
              const intAfter = await sampleCanvasPixels();
              if (intAfter && calcPixelDelta(beforePixels, intAfter) >= 15) {
                scrollMethod = 'internal';
                stuckCount = 0;
                useSmallerDelta = false;
                console.log('[SS-DIAG] 自动切换到内部 API 滚动');
                continue;
              }
            }
          }
        }

        if (i >= MIN_SEGS && stuckCount >= STUCK_THRESHOLD) {
          console.log('[SS-DIAG] 连续 ' + STUCK_THRESHOLD + ' 次滚动无变化，确认到达底部');
          break;
        }
      } else {
        stuckCount = 0;
        useSmallerDelta = false; // 滚动有效，恢复正常滚动量
      }
    }

    try {
      chrome.runtime.sendMessage({ action: 'screenshotProgress', message: '正在拼接长图，请稍候…' });
    } catch (_) {}
    return await stitchCapturedFrames(chunks, {
      format,
      quality,
      strict: false,
      initialOffset: Math.round(WHEEL_DELTA * dpr)
    });

  } finally {
    // 无需清理 Input 域（未使用）
  }
}

// 计算两帧的 RGB 平均差异，返回相似度（0~1，1 表示完全相同）
function calculateFrameSimilarity(prevData, currData, width, height) {
  let diff = 0;
  const len = Math.min(prevData.length, currData.length);
  const pixels = len / 4;
  for (let i = 0; i < len; i += 4) {
    diff += Math.abs(prevData[i] - currData[i]);         // R
    diff += Math.abs(prevData[i + 1] - currData[i + 1]); // G
    diff += Math.abs(prevData[i + 2] - currData[i + 2]); // B
  }
  const avgDiff = diff / (pixels * 3);
  return Math.max(0, 1 - (avgDiff / 255));
}

// ══════════════════════════════════════════
// 绝对定位（positions）拼接状态机
//
// 批量拼接（stitchCapturedFrames）与流式拼接（createStreamingStitch）共用：
// 接缝像素校验、宽锚定 / 跳过、重叠区清晰度重绘、缺口提示都在这里完成。
// 状态（coveredBottom / posCorrection / anchorPending / 计数）封装在闭包内，
// 调用方只负责按顺序喂帧。
// ══════════════════════════════════════════
function createPositionedStitcher(params) {
  const surface = params.surface;
  const physW = params.physW;
  const gapInfo = params.gapInfo;
  const gapFillMode = params.gapFillMode;
  let headerH = Math.max(0, Number(params.headerH) || 0);

  // 缺口带采样用的小画布：上方邻域从已绘制的输出读取，下方邻域从当前帧读取。
  // 像素数据已在 processManualRecordedFrames 中释放，这样无需额外常驻内存。
  let bandCanvas = null;
  let bandCtx = null;
  function handleGapBand(gapStart, gapEnd, img, belowSrcY) {
    const h = gapEnd - gapStart;
    if (!(h > 0)) return;
    gapInfo.gapCount++;
    gapInfo.gapPixels += h;

    const topRows = Math.min(GAP_BAND_ROWS, Math.max(1, gapStart));
    const aboveData = gapStart > 0 ? surface.readRows(gapStart - topRows, topRows) : null;
    const above = aboveData
      ? computeGapBandStats(aboveData.data, physW, topRows)
      : null;

    const srcY = Math.max(0, Math.min(belowSrcY, img.height - 1));
    const belowRows = Math.min(GAP_BAND_ROWS, Math.max(1, img.height - srcY));
    if (!bandCanvas) {
      bandCanvas = new OffscreenCanvas(physW, GAP_BAND_ROWS);
      bandCtx = bandCanvas.getContext('2d', { willReadFrequently: true });
    }
    bandCtx.clearRect(0, 0, physW, belowRows);
    bandCtx.drawImage(img, 0, srcY, img.width, belowRows, 0, 0, physW, belowRows);
    const below = computeGapBandStats(
      bandCtx.getImageData(0, 0, physW, belowRows).data, physW, belowRows
    );

    // 缺口绘制按高度分两种：
    //  - 窄带（≤1024px）：一条临时带即可，安全背景渐变仍走 paintGapBand；
    //  - 宽带：只可能是橙色提示或留白（安全填充上限 200px），按 1024 行
    //    分段绘制，避免为一个几万像素高的缺口创建超大临时画布。
    let result;
    if (h <= 1024) {
      const gapCanvas = new OffscreenCanvas(physW, h);
      const gapCtx = gapCanvas.getContext('2d', { willReadFrequently: true });
      result = paintGapBand(gapCtx, 0, 0, physW, h, gapFillMode, above, below);
      surface.drawImageSlice(gapCanvas, 0, gapStart, h);
      gapCanvas.width = 0;
      gapCanvas.height = 0;
    } else {
      const blank = gapFillMode === 'blank';
      result = { filled: false, hinted: !blank, blank };
      const chunkH = 1024;
      const chunkCanvas = new OffscreenCanvas(physW, chunkH);
      const chunkCtx = chunkCanvas.getContext('2d');
      let y = 0;
      while (y < h) {
        const seg = Math.min(chunkH, h - y);
        chunkCtx.clearRect(0, 0, physW, chunkH);
        if (blank) {
          chunkCtx.fillStyle = '#ffffff';
          chunkCtx.fillRect(0, 0, physW, seg);
        } else {
          chunkCtx.fillStyle = 'rgba(255,138,0,0.32)';
          chunkCtx.fillRect(0, 0, physW, seg);
          chunkCtx.fillStyle = 'rgba(224,88,0,0.95)';
          if (y === 0) chunkCtx.fillRect(0, 0, physW, Math.min(2, seg));
          if (y + seg >= h) chunkCtx.fillRect(0, Math.max(0, seg - 2), physW, Math.min(2, seg));
        }
        surface.drawImageSlice(chunkCanvas, 0, gapStart + y, seg);
        y += seg;
      }
      chunkCanvas.width = 0;
      chunkCanvas.height = 0;
    }
    if (result.filled) gapInfo.filledGaps++;
    if (result.hinted) gapInfo.hintedGaps++;
    if (result.blank) gapInfo.blankGaps++;
    console.log(`[SS-DIAG] 缺口 [${gapStart},${gapEnd}) 高=${h}px ` +
      `填充=${result.filled} 提示=${result.hinted} 留白=${result.blank}`);
  }

  // ── 接缝像素级校验（v3.6，真机 12-01 实测残留整行重复 ~39px）──
  // 现象：描述子对齐 + 像素 MAD 抛光全链路跑完后，输出图仍存在整行重复
  // （同一行文字 + 其下方标记整体重复一次，位移 = 一个行距 39~41px）。
  // 原因：行距级错位（d 差一个 pitch）超出抛光窗口 ±16，而描述子在相似行
  // 页面上天然存在 ±pitch 的等强峰，任何「基于描述子 + 假设窗口」的修正都
  // 可能再次选错。
  // 对策：把校验搬到真正落笔的位置。每一帧开始绘制前，取接缝上方已绘制的
  // SEAM_BAND 行作为靶带（这已经是最终像素），在被贴帧内 ±SEAM_SEARCH 范围
  // 逐像素比对，找真正连续的那一行再落笔。与对齐内核完全解耦、不依赖行距、
  // 不依赖 d 的来源（HIGH/LOW/dEst 一视同仁）。
  // v3.6 标定教训（真机 09:24 轮 64 处校正、δ 正负交替 = 靶带太短证据不足）：
  // 靶带 32→72 行（≈2 行列表内容），粗扫步长 4 + 邻域精扫，且要求证据更强——
  // 相对增益 ≤60%、绝对 MAD ≤5、绝对增益 ≥3。歧义场景（重复行/空白带）宁可不改。
  const SEAM_BAND = 72;        // 靶带行数
  const SEAM_SEARCH = 56;      // 单侧搜索范围
  const SEAM_COARSE_STEP = 4;  // 粗扫步长（其后邻域逐 1px 精扫）
  const SEAM_GAIN = 0.6;       // 相对增益：MAD 至少降到 60%
  const SEAM_MAD_FLOOR = 6;    // 零位移 MAD 低于此值（已对齐/近空白）不搜索
  const SEAM_MAD_MAX = 5.0;    // 校正后 MAD 绝对上限（真正对齐才采纳）
  const SEAM_GAIN_ABS = 3.0;   // 绝对增益下限
  const SEAM_ROW_STEP = 2;     // 行采样步长
  const SEAM_COL_STEP = 6;     // 列采样步长
  // ── 宽锚定（P1）：位置来自 dEst 的未校验帧 ──
  // 落笔前用「输出最后 120 行」与整帧做 ±约 0.6 屏匹配。能唯一锚定就校正
  // （并同步平移后续帧位置）；找不到可信接续行则跳过该帧，避免整块重复。
  const ANCHOR_BAND = 120;         // 靶带行数（约 2~3 行表格内容）
  // 单侧搜索范围：真机日志出现过 maxPriorDrift=455，取 480 覆盖并留余量；
  // 仍小于一屏（~669px），避免把整帧之外的周期内容当成锚点。
  const ANCHOR_SEARCH = 480;
  // 粗扫步长必须 ≤4：步长 8 会整格跳过 ±4px 内的真实峰（合成噪声用例实测
  // δ=+80 落在 76/84 之间被漏掉），后续 1px 精扫也救不回来。
  const ANCHOR_COARSE_STEP = 4;    // 宽搜索粗扫步长
  const SEAM_BAND_WIDE = 160;      // seamOffsetSearch 允许的最大靶带
  let seamCorrections = 0;
  let anchorCorrections = 0;
  let skippedUnverified = 0;
  // ── 重叠区清晰度重绘（v1.2.4）──
  // 列表类页面在滚动时常有行入场动画（淡入/压扁/位移动画）。某一帧首次带入
  // 的新行可能是过渡态；按「只画新内容」原则它会永久留在输出里。后续帧的
  // 重叠区里通常已有该行的稳定版本：若后一帧在重叠区的对比度明显更高、
  // 且内容一致（NCC 高），就用它覆盖重叠区，把淡化/压扁行换回清晰版本。
  const OVERLAP_REDRAW_MIN_H = 40;
  // 闸门必须足够严：低对比度/稀疏页面（合成 B3/B4/blank）里 JPEG 噪声也会
  // 让后帧 std 略高，放宽会引入新的重影。真机淡化行的实测对比度约为正常行
  // 的一半（std ~18 vs ~36），因此要求 1.7 倍增益 + 极低误配。
  const OVERLAP_SHARP_GAIN = 1.7;
  const OVERLAP_NCC_MIN = 0.97;     // 块平均后的低频结构必须几乎完全一致
  const OVERLAP_MIN_OLD_SHARP = 10; // 近空白/纯色带不参与（std 噪声无意义）
  const OVERLAP_MIN_NEW_SHARP = 18;
  let overlapRedraws = 0;
  let overlapBandCanvas = null;
  let overlapBandCtx = null;

  // 采样灰度标准差作为「清晰度」：淡化/压扁行的对比度显著低于正常行。
  function bandSharpness(data, width, rows) {
    const rs = Math.max(1, Math.floor(rows / 40));
    const cs = Math.max(2, Math.floor(width / 200));
    let n = 0, sum = 0, sum2 = 0;
    for (let y = 0; y < rows; y += rs) {
      const base = y * width * 4;
      for (let x = 0; x < width; x += cs) {
        const i = base + x * 4;
        const g = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        sum += g; sum2 += g * g; n++;
      }
    }
    if (!n) return 0;
    const mean = sum / n;
    return Math.sqrt(Math.max(0, sum2 / n - mean * mean));
  }

  // 块平均后的归一化互相关：确认重叠区是「同一内容的不同清晰度版本」。
  // 必须做块平均（低通）而不是点采样：模糊 vs 清晰的同一内容，高频差异
  // 会让点采样 NCC 掉到 0.8 左右；块平均后比较的是低频结构，才稳定反映
  // 「是不是同一段内容」。
  function bandNcc(a, b, width, rows) {
    const cols = 32;
    const rrows = Math.max(6, Math.min(16, Math.floor(rows / 8)));
    const n = cols * rrows;
    const va = new Float64Array(n), vb = new Float64Array(n);
    let k = 0;
    for (let ry = 0; ry < rrows; ry++) {
      const y0 = Math.floor(ry * rows / rrows);
      const y1 = Math.max(y0 + 1, Math.floor((ry + 1) * rows / rrows));
      for (let cx = 0; cx < cols; cx++) {
        const x0 = Math.floor(cx * width / cols);
        const x1 = Math.max(x0 + 1, Math.floor((cx + 1) * width / cols));
        const ys = Math.max(1, Math.floor((y1 - y0) / 4));
        const xs = Math.max(1, Math.floor((x1 - x0) / 6));
        let sa = 0, sb = 0, cnt = 0;
        for (let y = y0; y < y1; y += ys) {
          for (let x = x0; x < x1; x += xs) {
            const i = (y * width + x) * 4;
            sa += 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
            sb += 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
            cnt++;
          }
        }
        va[k] = cnt ? sa / cnt : 0;
        vb[k] = cnt ? sb / cnt : 0;
        k++;
      }
    }
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += va[i]; mb += vb[i]; }
    ma /= n; mb /= n;
    let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < n; i++) {
      const da = va[i] - ma, db = vb[i] - mb;
      sab += da * db; saa += da * da; sbb += db * db;
    }
    if (saa < 1e-6 || sbb < 1e-6) return 0;
    return sab / Math.sqrt(saa * sbb);
  }

  function readFrameBand(img, srcTop, rows) {
    if (!overlapBandCanvas || overlapBandCanvas.height < rows) {
      overlapBandCanvas = new OffscreenCanvas(physW, rows);
      overlapBandCtx = overlapBandCanvas.getContext('2d', { willReadFrequently: true });
    }
    const w = Math.min(img.width, physW);
    overlapBandCtx.clearRect(0, 0, physW, rows);
    overlapBandCtx.drawImage(img, 0, srcTop, w, rows, 0, 0, w, rows);
    return overlapBandCtx.getImageData(0, 0, physW, rows).data;
  }
  let seamImgCanvas = null, seamImgCtx = null;

  /**
   * 在「已绘制输出」上为当前帧找真正的接续行。
   *
   * opts.bandRows/searchHalf 允许把同一个函数用于两种场景：
   *   - 窄校验：±56px，只修一个行距（HIGH 帧 / 常规接缝）；
   *   - 宽锚定：±约 0.6 屏，用于位置来自 dEst 的未校验帧，修正块级错位。
   * opts.requireUnique=true 时还要求最优位移与第二候选有区分度，
   * 周期行/重复块等歧义场景宁可不改（返回 ambiguous）。
   *
   * 返回 { delta, mad, zeroMad, searched, ambiguous, secondMad }。
   * 返回 null 表示靶带/帧带不足，无法判断。
   */
  async function seamOffsetSearch(frameTop, startY, img, minSrcY, opts = {}) {
    const bandRows = Math.max(8, Math.min(
      Number(opts.bandRows) || SEAM_BAND, Math.floor(startY), SEAM_BAND_WIDE));
    if (startY < bandRows) return null;
    const searchHalf = Math.max(4, Math.min(
      Number(opts.searchHalf) || SEAM_SEARCH,
      Math.max(8, img.height - bandRows - 1)));
    const coarseStep = Math.max(1, Number(opts.coarseStep) || SEAM_COARSE_STEP);
    const forceSearch = !!opts.forceSearch;
    const requireUnique = !!opts.requireUnique;

    const bandTop = startY - bandRows;
    const srcY = startY - frameTop;
    const imgBandTop = Math.max(minSrcY, srcY - searchHalf - bandRows);
    const imgBandBot = Math.min(img.height, srcY + searchHalf);
    const imgBandH = imgBandBot - imgBandTop;
    if (imgBandH < bandRows + 2) return null;

    const canvasH = bandRows + 2 * searchHalf + 4;
    if (!seamImgCanvas || seamImgCanvas.height < canvasH) {
      seamImgCanvas = new OffscreenCanvas(physW, canvasH);
      seamImgCtx = seamImgCanvas.getContext('2d', { willReadFrequently: true });
    }

    // 靶带直接读自分块表面（跨条带自动拼接）；分块表面会保留尾部 carry 行。
    const outBand = surface.readRows(bandTop, bandRows);
    if (!outBand) return null;
    const outData = outBand.data;

    seamImgCtx.clearRect(0, 0, physW, imgBandH);
    seamImgCtx.drawImage(img, 0, imgBandTop, img.width, imgBandH, 0, 0, physW, imgBandH);
    const imgData = seamImgCtx.getImageData(0, 0, physW, imgBandH).data;

    let bestMad = Infinity, bestDelta = 0, zeroMad = Infinity;
    // 先算零位移 MAD：接缝本身已对齐（低于地板）或内容近空白时不搜索——
    // 此时任何「改进」都是噪声翻转（E2E blank 用例误校正的教训）。
    const madAtDelta = (delta) => {
      const base = (srcY - bandRows + delta) - imgBandTop;
      let s = 0, n = 0;
      for (let k = 0; k < bandRows; k += SEAM_ROW_STEP) {
        const imgRow = base + k;
        if (imgRow < 0 || imgRow >= imgBandH) continue;
        if (imgBandTop + imgRow < minSrcY) continue;   // 冻结表头带不参与
        const oBase = k * physW * 4, iBase = imgRow * physW * 4;
        for (let x = 0; x < physW; x += SEAM_COL_STEP) {
          const oi = oBase + x * 4, ii = iBase + x * 4;
          s += Math.abs(outData[oi] - imgData[ii]) +
               Math.abs(outData[oi + 1] - imgData[ii + 1]) +
               Math.abs(outData[oi + 2] - imgData[ii + 2]);
          n += 3;
        }
      }
      return n >= 30 ? s / n : Infinity;
    };
    zeroMad = madAtDelta(0);
    if (!Number.isFinite(zeroMad)) return null;
    if (zeroMad <= SEAM_MAD_FLOOR && !forceSearch) {
      return { delta: 0, mad: zeroMad, zeroMad, searched: false, ambiguous: false, secondMad: Infinity };
    }

    bestMad = zeroMad;
    const sampled = [];              // 粗扫样本，用于第二候选（唯一性）判定
    // 粗扫网格必须以 0 为锚点（步长整数倍）。若直接从 -searchHalf 起步，
    // searchHalf 被帧高钳制成奇数（如 479）时整格平移，会跳过真实峰
    // （合成用例 δ=+80 在 ±479 网格里落到 77/81，精扫也救不回来）。
    const gridStart = -Math.floor(searchHalf / coarseStep) * coarseStep;
    for (let delta = gridStart; delta <= searchHalf; delta += coarseStep) {
      if (delta === 0) continue;
      const mad = madAtDelta(delta);
      if (Number.isFinite(mad)) {
        sampled.push({ delta, mad });
        if (mad < bestMad) { bestMad = mad; bestDelta = delta; }
      }
    }
    // 最优邻域逐 1px 精扫
    if (bestDelta !== 0) {
      const half = coarseStep - 1;
      for (let d2 = bestDelta - half; d2 <= bestDelta + half; d2++) {
        if (d2 === bestDelta || Math.abs(d2) > searchHalf) continue;
        const mad = madAtDelta(d2);
        if (Number.isFinite(mad) && mad < bestMad) { bestMad = mad; bestDelta = d2; }
      }
    }
    if (!Number.isFinite(bestMad) || !Number.isFinite(zeroMad)) return null;

    // 唯一性：与最优位移相距 ≥12px 的最佳样本。周期行/重复块会给出几乎
    // 等强的副本，此时不得改判（宁可跳过，也不叠错内容）。
    let secondMad = Infinity;
    for (const s of sampled) {
      if (Math.abs(s.delta - bestDelta) < 12) continue;
      if (s.mad < secondMad) secondMad = s.mad;
    }
    const ambiguous = requireUnique && Number.isFinite(secondMad) &&
      secondMad < bestMad * 1.15 + 0.5;
    return { delta: bestDelta, mad: bestMad, zeroMad, searched: true, ambiguous, secondMad };
  }

  // 绝对定位模式下已绘制到的最底部；只补画未覆盖的部分，
  // 避免后一帧用略微偏移的位置覆盖已画内容，形成“双层字”重影。
  let coveredBottom = 0;
  // 宽锚定校正会改变后续帧的真实位置：posCorrection 为「真实帧顶 - 名义帧顶」。
  // 例如锚定发现当前帧实际比名义位置高 300px，则后续帧也整体上移 300px。
  let posCorrection = 0;
  // 某帧无法锚定被跳过后，后续帧需要继续尝试宽锚定，直到重新锁定输出。
  let anchorPending = false;

  // visibleH：首帧实际可绘高度（扣除底部覆盖带）。默认整帧。
  function drawFirst(img, visibleH) {
    const h = Number.isFinite(visibleH) ? Math.max(1, Math.min(img.height, visibleH)) : img.height;
    coveredBottom = Math.max(coveredBottom, h);
  }

  // img：已解码的当前帧；nominalFrameTop：名义帧顶（物理像素，未加 posCorrection）；
  // meta：{ index, usedDEst, verified, bottomCrop }；isLast：最后一帧不参与「无锚点则跳过」。
  // bottomCrop：帧底部被视口固定覆盖层（底栏渐变 / 静影）污染的行数，绘制时裁掉。
  async function drawAt(img, nominalFrameTop, meta, isLast) {
  const bottomCrop = Math.max(0, Math.min(
    Math.round((meta && meta.bottomCrop) || 0), Math.max(0, img.height - 1)));
  const visibleH = img.height - bottomCrop;
  const frameTop = nominalFrameTop + posCorrection; // 帧顶：缺口终点用这个，不含冻结表头
  const bodyTop = frameTop + headerH;   // 正文绘制起点：跳过冻结表头防重影
  const startY = Math.max(bodyTop, coveredBottom);
  const endY = frameTop + visibleH;
  // 真缺口 = [上一帧覆盖底部, 本帧帧顶)，不含被刻意跳过的冻结表头带
  // [frameTop, bodyTop)。口径与 manual-capture.js 的 stats.gapSpans 一致，
  // 避免“表头高度被重复计入缺口”造成假橙条与统计自相矛盾。
  const gapStart = coveredBottom;
  const gapEnd = Math.min(Math.max(frameTop, 0), surface.plan.height);
  if (gapEnd - gapStart >= STITCH_MIN_GAP_PIXELS) {
    // 下方邻域仍从表头下方第一行正文采样；handleGapBand 内部已做 img.height 越界钳制。
    handleGapBand(gapStart, gapEnd, img, headerH);
  }
  if (endY > startY) {
    let srcY = startY - frameTop;
    let skipFrame = false;
    const usedDEst = !!(meta && meta.usedDEst === true);
    const needAnchor = usedDEst || anchorPending;

    // ── 宽锚定（P1）：未校验帧落笔前先问「已绘制的输出」──
    // 与 dEst 帧只在紧接上一帧底部续画时执行（有真缺口时靶带被提示色污染）。
    if (needAnchor && startY === coveredBottom && startY >= ANCHOR_BAND) {
      const fix = await seamOffsetSearch(frameTop, startY, img, headerH, {
        bandRows: ANCHOR_BAND,
        searchHalf: ANCHOR_SEARCH,
        coarseStep: ANCHOR_COARSE_STEP,
        forceSearch: true,
        requireUnique: true
      });
      if (fix && fix.zeroMad <= SEAM_MAD_FLOOR) {
        // 名义位置本身已经连续（MAD 接近噪声地板），不做任何校正，
        // 也不把它当成歧义去跳过。
        anchorPending = false;
      } else if (fix) {
        const nominalOk = fix.zeroMad <= SEAM_MAD_FLOOR + 2;
        const strong = fix.delta !== 0 && !fix.ambiguous &&
          fix.mad <= fix.zeroMad * SEAM_GAIN &&
          fix.mad <= SEAM_MAD_MAX &&
          (fix.zeroMad - fix.mad) >= SEAM_GAIN_ABS;
        if (strong) {
          const cand = Math.max(headerH, Math.min(visibleH - 1, srcY + fix.delta));
          const applied = cand - srcY;
          const nextCorrection = posCorrection - applied;
          if (Math.abs(nextCorrection) <= STITCH_ANCHOR_HEADROOM) {
            console.log(`[SS-DIAG] 宽锚定校正 帧${meta.index}: δ=${applied}px ` +
              `MAD ${fix.zeroMad.toFixed(2)}→${fix.mad.toFixed(2)}`);
            srcY = cand;
            posCorrection = nextCorrection;
            anchorCorrections++;
            anchorPending = false;
          } else {
            skipFrame = true;
          }
        } else if (nominalOk) {
          // 名义位置已经连续（MAD 接近噪声地板），无需校正。
          anchorPending = false;
        } else if (!isLast) {
          // 名义位置明显不连续，且没有唯一可信锚点：绝不叠重复内容。
          // 跳过本帧，下一帧从当前 coveredBottom 继续；真缺口会由下一帧
          // 的 handleGapBand 画橙色提示带（不伪造、不静默）。
          skipFrame = true;
        }
        if (skipFrame) {
          skippedUnverified++;
          anchorPending = true;
          console.log(`[SS-DIAG] 跳过未校验帧${meta.index}: 名义MAD=${fix.zeroMad.toFixed(2)} ` +
            `最佳δ=${fix.delta} MAD=${fix.mad.toFixed(2)} ` +
            `ambiguous=${fix.ambiguous}（留缺口提示）`);
        }
      }
    } else if (!needAnchor && startY === coveredBottom && startY >= SEAM_BAND) {
      // 已验证帧的窄接缝校验（原 v3.6 路径）。
      const fix = await seamOffsetSearch(frameTop, startY, img, headerH);
      if (fix && fix.delta !== 0 && !fix.ambiguous &&
          fix.mad <= fix.zeroMad * SEAM_GAIN &&
          fix.mad <= SEAM_MAD_MAX &&
          (fix.zeroMad - fix.mad) >= SEAM_GAIN_ABS) {
        const cand = Math.max(headerH, Math.min(visibleH - 1, srcY + fix.delta));
        if (cand !== srcY) {
          const applied = cand - srcY;
          const nextCorrection = posCorrection - applied;
          if (Math.abs(nextCorrection) <= STITCH_ANCHOR_HEADROOM) {
            console.log(`[SS-DIAG] 接缝校正 帧${meta.index}: δ=${applied}px ` +
              `MAD ${fix.zeroMad.toFixed(2)}→${fix.mad.toFixed(2)}`);
            srcY = cand;
            posCorrection = nextCorrection;
            seamCorrections++;
          }
        }
      }
    }

    // ── 重叠区清晰度重绘（v1.2.4）──
    // 只对已校验帧执行；新帧在重叠区必须「内容一致且对比度明显更高」，
    // 才覆盖旧内容，避免把错位帧重新画成双层字。
    const verified = !meta || meta.verified !== false;
    if (!skipFrame && verified) {
      const frameSkew = srcY - (startY - frameTop);
      const overlapBottom = Math.min(coveredBottom, frameTop + img.height);
      // 按 40px 分块逐段判断：入场动画通常只影响新进入的一两行，
      // 整段平均会被旁边的清晰行稀释，必须局部比较才能命中。
      for (let oy = bodyTop; oy + OVERLAP_REDRAW_MIN_H <= overlapBottom; oy += OVERLAP_REDRAW_MIN_H) {
        const h = OVERLAP_REDRAW_MIN_H;
        const srcTop = oy - frameTop + frameSkew;
        if (srcTop < headerH || srcTop + h > img.height) continue;
        const oldBand = surface.readRows(oy, h);
        const newBand = readFrameBand(img, srcTop, h);
        if (!oldBand || !newBand) continue;
        const oldSharp = bandSharpness(oldBand.data, physW, h);
        const newSharp = bandSharpness(newBand, physW, h);
        const overlapNcc = bandNcc(oldBand.data, newBand, physW, h);
        if (oldSharp >= OVERLAP_MIN_OLD_SHARP &&
            newSharp >= OVERLAP_MIN_NEW_SHARP &&
            newSharp > oldSharp * OVERLAP_SHARP_GAIN &&
            overlapNcc >= OVERLAP_NCC_MIN) {
          surface.drawImageSlice(img, srcTop, oy, h);
          overlapRedraws++;
          if (overlapRedraws <= 8) {
            console.log(`[SS-DIAG] 重叠区重绘 帧${meta.index}: y=${oy} h=${h} ` +
              `对比度 ${oldSharp.toFixed(1)}→${newSharp.toFixed(1)} ` +
              `ncc=${overlapNcc.toFixed(3)}`);
          }
        }
      }
    }

    if (skipFrame) {
      if (typeof img.close === 'function') img.close();
      await surface.releaseExpired(coveredBottom);
      return;
    }
    // 底部覆盖带（bottomCrop）不参与绘制：下一帧会在其干净区域补齐。
    const drawH = visibleH - srcY;
    if (drawH > 0) {
      surface.drawImageSlice(img, srcY, startY, drawH);
      // 实际绘到的最底部（校正后可能上移/下移 δ），供下一帧判断续画起点。
      coveredBottom = startY + drawH;
    }
  }
  }

  // 供「非 positions（累计偏移）」绘制路径使用的窄接缝校验：
  // 只返回可信校正，调用方无需关心阈值常量。suspicious 表示接缝明显不连续
  // 但没有唯一可信校正（周期内容 / 布局切换），供诊断计数使用，不改动内容。
  async function verifySeam(frameTop, startY, img, minSrcY) {
    const fix = await seamOffsetSearch(frameTop, startY, img, minSrcY);
    if (!fix) return null;
    const strong = fix.delta !== 0 && !fix.ambiguous &&
      fix.mad <= fix.zeroMad * SEAM_GAIN &&
      fix.mad <= SEAM_MAD_MAX &&
      (fix.zeroMad - fix.mad) >= SEAM_GAIN_ABS;
    return { fix, strong, suspicious: fix.zeroMad > SEAM_MAD_FLOOR * 3 };
  }

  return {
    drawFirst,
    drawAt,
    verifySeam,
    setHeaderH(h) { headerH = Math.max(0, Number(h) || 0); },
    get coveredBottom() { return coveredBottom; },
    get stats() {
      return { seamCorrections, anchorCorrections, skippedUnverified, overlapRedraws };
    }
  };
}

