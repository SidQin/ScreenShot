// ══════════════════════════════════════════════════════════════
// 内容对齐内核：相邻录屏帧重叠区的二维平移估计
//
// 背景：腾讯文档/钉钉等 Canvas 虚拟滚动应用不使用真实 CSS 滚动容器，
// readScrollTop() 的 DOM 值与 JS 自绘内容的位移解耦，不存在可信线性映射。
// 因此 scrollTop 只能作为「软先验」，定位必须以画面像素内容为准。
// 本模块不做任何「行距 / 行网格 / 周期性」假设，对混合行高、卡片流、
// 聊天气泡、无分隔线页面同样适用。
//
// 算法：相邻帧 2D 描述子 ZNCC 全范围粗匹配 → 1px 精修 → HIGH/LOW/FAIL
//       置信度分级 → 降级链。位移在裁剪帧物理像素空间直接测得，不乘 scaleY。
//
// 纯函数、无 DOM / Chrome API 依赖，可在 Node vm 中独立单测。
// 由 importScripts 加载进 Service Worker 全局作用域。
//
// ⚠ 像素数据生命周期（与设计文档「只保留描述子」的偏差说明）：
//   1px 精修必须读原始 RGBA，故描述子内 `raw` 只持有引用、不复制。
//   调用方（manual-capture.js）沿用既有内存纪律：只保留「最后一帧」
//   pixelData 供下一次对齐，对齐完成后释放更早帧（约 1620×669×4≈4.3MB，
//   恒定 1 帧常驻）。描述子本身是函数内局部临时对象，返回后即可被 GC 回收。
// ══════════════════════════════════════════════════════════════

const ALIGN_KERNEL_VERSION = 'v3.7-hard-prior';

const ALIGN_CFG = {
  BLOCK_COARSE: 8,      // 粗匹配网格（像素）：压掉逐帧独立 JPEG 量化噪声
  COLS: 24,             // 列条带数：保留整帧横向布局与左侧彩色图标
  CHANNELS: 4,          // ink / rg / by / gx
  SKIP_Y_MIN: 48,       // 恒跳过顶部（冻结表头 33/42px 波动被吸收）
  MIN_OVERLAP: 24,      // 最小重叠（沿用现有口径 max(24, H*0.1)）
  MIN_D: 1,             // 内核可测最小位移。历史：旧值 8 会把真实 3~7px 慢滚步进强放成 8px
                        // （A-clean 累计 +45px 漂移），后改 3。真机第四次复测（2026-11-23）
                        // 证明 3 仍不够：真实 1~2px 微滚帧的真峰被排除在候选集外（粗匹配
                        // `d < MIN_D → continue`），相似行周期副本（+56 行距）成了唯一
                        // 可信峰 → 输出图 7 处 56px 周期重复带（Δ 恰等于行距，全分辨率
                        // 像素扫描证实）。降为 1：真峰被测出后由主路径 MANUAL_MIN_SCROLL_
                        // OFFSET=8 丢弃合并（零内容损失），而不是被周期副本顶替。
  NCC_STRONG: 0.72,     // HIGH 门槛
  NCC_ACCEPT: 0.55,     // 低于此判 FAIL
  PEAK_MARGIN: 0.08,    // HIGH 门槛：最佳峰与次佳峰的最小 NCC 差（防相似行吸附 / 伪高分）
  // 可测峰（hasMeasurablePeak）的 margin 下限：与 HIGH 解耦。
  // 真机/合成数据证明：周期表格里真峰与相似行峰的 margin 天然只有 0.04~0.07
  //（A 用例 16 帧被 0.08 误拒后退回 0.3× 偏小先验，每帧欠放 12~23px），
  // 而 d∈[8,dHighMax] 内的周期伪峰由 dHighMax/overlapTooSmall 排除，不靠 margin。
  // 低于此仍判无可测峰；真机标定项（6.3）。
  PEAK_MARGIN_MIN: 0.03,
  MIN_PEAK_SEP_PX: 6,    // 次佳峰与最佳峰的最小间隔（避开同一峰的肩部）
  MIN_CONTENT_RATIO: 0.12, // 重叠区有效内容行占比下限
  MIN_HIGH_OVERLAP_RATIO: 0.35, // HIGH 还要求重叠行数 ≥ 有效帧高 × 该比例：
                          // 极端大位移只剩很短重叠时 ZNCC 极易被单调/周期内容
                          // 伪命中（如纯水平条纹在 d=280 处 ncc=1），此时必须降级
                          // 到 LOW → d_est + 接缝提示，与设计「跳帧→FAIL+hint」一致。
                          // 慢滚真实 d 远小于该上限，不受影响。
  PRIOR_LAMBDA: 0.02,   // 软先验权重：只施加微小惩罚，不设硬窗口
  // 硬先验窗口（v3.7）：当调用方通过探针确认「scrollTop ≈ 内容位移」时传入
  // 正数，把粗匹配限制在 dEst±PRIOR_WINDOW 内，并跳过无峰帧全域复检。
  // 0 = 保持旧的软先验 / 全范围搜索（Canvas 虚拟滚动等 scrollTop 不可信场景）。
  // 窗口应小于页面最小行距（密集表格约 22px），避免把 ±一个行距的周期副本
  // 重新纳入候选；12px 同时是探针阈值 4px 的 3 倍，足以吸收后续微小漂移。
  PRIOR_WINDOW: 0,
  TIME_BUDGET_MS: 15000,// 单次 finish 对齐总预算，超时整段降级为 d_est + FAIL
  PEAK_COUNT: 3,        // 粗匹配保留的候选峰数
  FINE_HALF: 8,         // 描述子精修在粗峰 ±8px 内逐 1px（充分标定，保持不动）
  POLISH_HALF: 16,      // 像素 MAD 抛光窗口 ±16px。历史：8 → 真机 11-30 复测
                        // （41px 行距周期列表）实测撕裂量 11~13px，±8 够不着真峰，
                        // 4 处成对矮带（同一行文字下方 ~12px 叠着削半副本）确认为
                        // 伪影。扩到 16：41px 行距的一半是 20.5px，±16 既覆盖实测
                        // 最大撕裂 13px（余量 3px），又保证窗口跨不到相邻周期副本。
  // 无峰帧的 dEst 像素 MAD 全域复检（真机 11-30 v3.3 复测的残留撕裂根因）：
  // 本页是 Canvas 虚拟滚动，scrollTop 与内容位移解耦（v1.2.1 原始根因）。
  // 描述子无峰的帧（纯色/稀疏/周期条纹/overlapTooSmall）退回 dEst = scrollTop
  // 估计，本轮 37 帧，真机验证其误差 10~14px —— 14 处成对矮带全部落在
  // dEst 帧的接缝上。像素 MAD 全域搜索 [MIN_D, dMax] 拽回真值：
  // - NOPEAK_MAD_FLOOR：dEst 处 MAD ≤ 地板说明已对齐或近空白，不搜索
  //   （空白页任意位移 MAD 都≈0，改判无意义且浪费预算）；
  // - NOPEAK_MAD_RATIO：改判需 MAD 显著更小（×0.75），噪声级并列不翻转，
  //   保底 dEst（scrollTop 在普通 DOM 页面上仍是强先验）。
  NOPEAK_MAD_FLOOR: 6,
  NOPEAK_MAD_RATIO: 0.75,
  FINE_X_STEP_DIV: 16,  // 精修时列条带内的 x 抽样步长除数
  COARSE_X_STEP_DIV: 24,// 粗匹配时列条带内的 x 抽样步长除数
  // v2 修复（真机 409-FAIL 主犯之二）：z-score 方差门槛改为「相对口径」。
  // 旧绝对下限 0.5 会漏放 JPEG 量化噪声维度（std≈0.5~2 的纯噪声维度进入
  // 相关性统计，把真值帧 NCC 从 0.999 压到 0.7 左右），也会误杀整体低对比度
  // 页面（浅色大留白列表整帧 maxStd≈3，全部维度被判死 → noContentPeaks）。
  // 新口径：eps = max(ABS_FLOOR, REL × maxStdAcrossDims)，粗/精修各自独立计算。
  CHAN_STD_EPS_ABS_FLOOR: 2.0, // 方差下限绝对地板（纯色页仍被丢弃）
  CHAN_STD_EPS_REL: 0.15,      // 相对系数：std < 15%×全帧最大维度 std 的维度视为无信息
  // v2 修复（真机 409-FAIL 主犯之一 · 结构化内容行判定）：
  // 旧判定「行内平均墨迹 > 6」在大留白页把空白行也算内容（平均被少数文字带稀释），
  // 与 coverage 的 AND 语义叠加等价于 p² 过滤，p≈0.3 时 p²≈0.09 < 0.12，
  // 全部候选位移被误杀 → noContentPeaks → FAIL。
  // 新判定：一行内墨迹 ≥ INK_MIN 的条带数 ≥ MIN_COUNT 才算内容行（结构性证据）。
  CONTENT_STRIP_INK_MIN: 8,   // 单条带墨迹下限
  CONTENT_STRIP_MIN_COUNT: 2, // 内容行所需的最低条带数
  // 像素级停滞检测（真机 336px 周期铺贴重复的根因修复）：
  // 滚动停顿期（真实位移 <3px）的近重复帧，在描述子空间（墨迹密度统计）上
  // 与「若干行之外的相似行」无法区分，ZNCC 打出 ≈1.0 的伪峰且无第二峰
  // （margin=1）→ 判 HIGH → 整个周期带被重复铺一遍。
  // 修复：对齐前先算两帧零位移下「内容行相对变化率」——只统计两帧都有墨迹
  // 的内容行（复刻 contentFlag 判定），其中像素差 ≥ STALL_ACTIVE_DIFF 的行
  // 占比低于 STALL_CONTENT_ACTIVE_MIN 即判画面实质未变（真实位移 ≈0），
  // 任何大位移候选都是布局统计伪峰 → nearDuplicate，主路径丢弃。
  // 标定（合成，ACTIVE_DIFF=10）：停顿对 0.00、停顿+悬浮高亮 0.05、
  // 真实滚动 10~45px 0.50~1.00 → 阈值 0.25 位于空隙中央。
  // ⚠ 行中位数判据已废弃：稀疏页大多数采样行是背景，真实滚动下行中位差
  // 仍≈噪声（≈3~6），会把 A-sparse/blank 全部帧误杀（515 帧仅采纳 1）。
  // 内容行占比天然免疫留白稀释；内容行总数 < STALL_MIN_CONTENT_ROWS 时
  // （近空白页）跳过检测——空白页无伪峰风险，且像素证据本身不足。
  STALL_ROW_STEP: 4,          // 行采样步长（像素）
  STALL_COL_STEP: 8,          // 行内列采样步长（像素）
  STALL_ACTIVE_DIFF: 10,      // 单行（每通道均值）像素差 ≥ 此值 → 该行「发生了变化」
  STALL_MIN_CONTENT_ROWS: 6,  // 内容行采样数低于此 → 跳过检测（近空白页）
  STALL_CONTENT_ACTIVE_MIN: 0.25, // 内容行变化占比低于此 → 近重复帧
  BUDGET_CHECK_EVERY: 16// 重循环中的预算检查间隔（行 / 候选数）
};

/**
 * 取 1px 行的 K×4 原始描述子（未标准化）。
 *
 * 4 通道：ink 墨迹 / rg 红绿色差 / by 蓝黄色差 / gx 列间竖边。
 * gx 由网格邻接算出，提供二维结构，避免退回一维灰度行剖面。
 *
 * @param {{data: Uint8ClampedArray, stride: number, bpp: number}} raw 帧像素引用
 * @param {number} y 物理行号
 * @param {number} W 帧宽（取两帧较小值）
 * @param {number} K 列条带数
 * @param {number} CH 通道数
 * @param {number} colW 单条带宽度（W/K）
 * @param {number} xStep 条带内 x 抽样步长
 * @returns {Float64Array} 长度 K*CH 的行描述子
 */
function alignRowDesc(raw, y, W, K, CH, colW, xStep) {
  const row = new Float64Array(K * CH);
  const base = y * raw.stride;
  for (let c = 0; c < K; c++) {
    const bx0 = Math.floor(c * colW);
    const bx1 = Math.min(W, Math.floor((c + 1) * colW));
    let ink = 0, rg = 0, by = 0, n = 0;
    for (let x = bx0; x < bx1; x += xStep) {
      const i = base + x * raw.bpp;
      const Rv = raw.data[i], Gv = raw.data[i + 1], Bv = raw.data[i + 2];
      ink += 255 - (0.299 * Rv + 0.587 * Gv + 0.114 * Bv);
      rg += Rv - Gv;
      by += Bv - (Rv + Gv) / 2;
      n++;
    }
    const o = c * CH;
    row[o] = n ? ink / n : 0;
    row[o + 1] = n ? rg / n : 0;
    row[o + 2] = n ? by / n : 0;
  }
  for (let c = 0; c < K; c++) {
    const cm = Math.max(0, c - 1), cp = Math.min(K - 1, c + 1);
    row[c * CH + 3] = Math.abs(row[cp * CH] - row[cm * CH]);
  }
  return row;
}

/**
 * 把裁剪帧的 RGBA 像素压成「行描述子序列」（粗匹配用，block 像素一行）。
 *
 * 块均值压掉逐帧独立 JPEG 量化噪声；每通道全帧 z-score 使 ZNCC 抗亮度/增益
 * 漂移；方差过小的通道（纯色页）直接丢弃，避免任意位移都得高分。
 * 顶部 skipY 带（冻结表头）不参与标准化与相关性统计。
 *
 * @param {Uint8ClampedArray} pixelData RGBA 紧密排列像素
 * @param {number} W 帧宽
 * @param {number} H 帧高
 * @param {number} block 网格块边长（物理像素）
 * @param {number} skipY 顶部跳过高度
 * @param {Object} cfgOverride 可选配置覆盖
 * @returns {Object|null} 描述子对象；纯色/空白页或尺寸不足时返回 null
 */
function buildFrameDescriptor(pixelData, W, H, block, skipY, cfgOverride) {
  const cfg = Object.assign({}, ALIGN_CFG, cfgOverride || {});
  const K = cfg.COLS, CH = cfg.CHANNELS, D = K * CH;
  const blk = Math.max(1, Math.floor(block));
  const R = Math.floor(H / blk);
  const skip = Math.max(0, Math.ceil(skipY / blk));
  if (!pixelData || W < 16 || H < 80 || R < 8 || skip >= R) return null;

  const colW = W / K;
  const xStep = Math.max(1, Math.floor(colW / cfg.COARSE_X_STEP_DIV));
  const yStep = Math.max(1, Math.floor(blk / 4));
  const grid = new Float64Array(R * K * CH);
  for (let r = 0; r < R; r++) {
    const y0 = r * blk, y1 = Math.min(H, y0 + blk);
    for (let c = 0; c < K; c++) {
      const bx0 = Math.floor(c * colW), bx1 = Math.min(W, Math.floor((c + 1) * colW));
      let ink = 0, rg = 0, by = 0, n = 0;
      for (let y = y0; y < y1; y += yStep) {
        const base = y * W * 4;
        for (let x = bx0; x < bx1; x += xStep) {
          const i = base + x * 4;
          const Rv = pixelData[i], Gv = pixelData[i + 1], Bv = pixelData[i + 2];
          ink += 255 - (0.299 * Rv + 0.587 * Gv + 0.114 * Bv);
          rg += Rv - Gv;
          by += Bv - (Rv + Gv) / 2;
          n++;
        }
      }
      const o = (r * K + c) * CH;
      if (n > 0) {
        grid[o] = ink / n; grid[o + 1] = rg / n; grid[o + 2] = by / n;
      }
    }
  }
  // gx：列条带间墨迹梯度（网格邻接，O(R·K)）。
  for (let r = 0; r < R; r++) {
    for (let c = 0; c < K; c++) {
      const cm = Math.max(0, c - 1), cp = Math.min(K - 1, c + 1);
      grid[(r * K + c) * CH + 3] =
        Math.abs(grid[(r * K + cp) * CH] - grid[(r * K + cm) * CH]);
    }
  }

  // 逐「特征维度」(c×ch 共 D 个) 在 [skip, R) 行上做 z-score。
  // ⚠ 必须按维度、不能按通道整体池化：不同列条带有常量色偏（图标列、标签列），
  // 池化后每行残留同一个常量向量，使任意无关位移的余弦相似度≈0.5（贴近
  // NCC_ACCEPT），空白/无关内容页会产生伪高分。逐维标准化才等价于真 ZNCC。
  // v2：方差门槛用相对口径，两遍扫描——先求全部维度 std 与全帧最大 std，
  // 再以 eps = max(ABS_FLOOR, REL×maxStd) 统一裁决存活维度。
  const validRows = Math.max(1, R - skip);
  const dimStat = new Array(D);
  let maxStd = 0;
  for (let d = 0; d < D; d++) {
    let sum = 0, sum2 = 0;
    for (let r = skip; r < R; r++) {
      const v = grid[r * D + d];
      sum += v; sum2 += v * v;
    }
    const mean = sum / validRows;
    const std = Math.sqrt(Math.max(0, sum2 / validRows - mean * mean));
    if (std > maxStd) maxStd = std;
    dimStat[d] = { mean, std, live: false };
  }
  const eps = Math.max(cfg.CHAN_STD_EPS_ABS_FLOOR, cfg.CHAN_STD_EPS_REL * maxStd);
  let liveDims = 0;
  for (let d = 0; d < D; d++) {
    dimStat[d].live = dimStat[d].std > eps;
    if (dimStat[d].live) liveDims++;
  }

  const desc = new Float32Array(R * D);
  for (let r = 0; r < R; r++) {
    for (let d = 0; d < D; d++) {
      const st = dimStat[d];
      desc[r * D + d] = st.live ? (grid[r * D + d] - st.mean) / st.std : 0;
    }
  }

  // 行范数² 前缀和（区间 [a,b) 的范数² = prefix[b] - prefix[a]）与内容行标记。
  const rowNorm2Prefix = new Float64Array(R + 1);
  const contentFlag = new Uint8Array(R);
  let energy = 0;
  for (let r = 0; r < R; r++) {
    let n2 = 0, inkSum = 0;
    for (let k = 0; k < D; k++) {
      const v = desc[r * D + k];
      n2 += v * v;
    }
    energy += n2;
    rowNorm2Prefix[r + 1] = rowNorm2Prefix[r] + n2;
    // v2 结构化内容行判定：整行平均墨迹会被「大留白 + 少数文字带」稀释成假空白行
    // （或反过来把空白行算成内容），改为按条带计数——一行内墨迹达到门槛的条带
    // 数量才是结构性证据，与行高/行距/留白比例无关。
    let strips = 0;
    for (let c = 0; c < K; c++) {
      if (grid[(r * K + c) * CH] >= cfg.CONTENT_STRIP_INK_MIN) strips++;
    }
    contentFlag[r] = (r >= skip && strips >= cfg.CONTENT_STRIP_MIN_COUNT) ? 1 : 0;
  }
  // 纯色 / 空白页：所有维度被丢弃或描述子全零 → 禁用内容对齐，杜绝伪高分。
  if (liveDims === 0 || energy < 1) return null;

  return {
    desc, R, K, D, CH, block: blk, skipRow: skip,
    rowNorm2Prefix, contentFlag, energy, liveDims,
    W, H,
    // 1px 精修需要原始像素；只持有引用，不复制。调用方负责保留最后一帧。
    raw: { data: pixelData, stride: W * 4, bpp: 4 }
  };
}

/**
 * 粗网格下某个位移的内容行占比（重叠区中两帧同时有内容的行占比）。
 *
 * 与 Stage1 的 sab 反对角累加区间严格一致：j ∈ [from, R-dg)，
 * A 行 [from+dg, R)，B 行 [from, R-dg)。
 *
 * @param {Object} prev 上一帧描述子
 * @param {Object} curr 当前帧描述子
 * @param {number} dg 网格位移（block 单位）
 * @returns {number} 0~1；重叠不足时返回 0
 */
function alignContentRatio(prev, curr, dg) {
  const R = Math.min(prev.R, curr.R);
  const from = Math.max(prev.skipRow, curr.skipRow);
  const to = R - dg;
  if (to <= from || from + dg > R) return 0;
  // v2 修复（409-FAIL 主犯之一）：覆盖率改「相对口径」both / either。
  // 旧口径 content / 全重叠行数 等价于对「上一帧有内容率 p」做平方惩罚
  //（AND 语义），大留白页 p≈0.3 → 0.09 < MIN_CONTENT_RATIO，全候选被误杀。
  // 相对口径下稀疏页 coverage ≈ 1（文字行必然两帧同时有内容），
  // 无关位移（错位行）则 either 分母增大、分子接近 0，天然区分。
  let both = 0, either = 0;
  for (let j = from; j < to; j++) {
    const pa = prev.contentFlag[j + dg], pb = curr.contentFlag[j];
    if (pa && pb) both++;
    if (pa || pb) either++;
  }
  return both / Math.max(1, either);
}

/**
 * 1px 精修器：把两帧按 1px 行压成 K×4 描述子，各自 z-score 后缓存，
 * 对任意物理位移 d 直接累加 dot(A[y+d], B[y]) 求 ZNCC。
 * 只处理粗峰邻域，避免全帧逐像素开销。
 *
 * 依赖 prev.raw / curr.raw 原始 RGBA；缺失时 nccAt 一律返回 null，
 * 由 alignContent 走 fineFailed → LOW → d_est，保证安全降级。
 */
function buildFineZNCC(prev, curr, cfg) {
  const W = Math.min(prev.W, curr.W), H = Math.min(prev.H, curr.H);
  const K = cfg.COLS, CH = cfg.CHANNELS, D = K * CH;
  const skip = Math.max(cfg.SKIP_Y_MIN, prev.skipRow * prev.block, curr.skipRow * curr.block);
  const noRaw = !prev.raw || !curr.raw || !prev.raw.data || !curr.raw.data;
  if (noRaw || skip >= H) return { nccAt: () => null };

  const colW = W / K;
  const xStep = Math.max(1, Math.floor(colW / cfg.FINE_X_STEP_DIV));

  /**
   * 为一帧建立 [skip, H) 每 1px 行的 z-score 描述子表。
   * 与粗匹配一致：逐特征维度 (D 个) 在行方向上标准化，方差 < eps 的维度置零。
   * 一次性算好并数组化，nccAt 只做索引读取，避免逐候选重复计算。
   */
  function buildZRows(raw) {
    const n = Math.max(0, H - skip);
    const rawRows = new Array(n);
    const sums = new Float64Array(D), sums2 = new Float64Array(D);
    for (let y = skip; y < H; y++) {
      const row = alignRowDesc(raw, y, W, K, CH, colW, xStep);
      rawRows[y - skip] = row;
      for (let d = 0; d < D; d++) {
        sums[d] += row[d]; sums2[d] += row[d] * row[d];
      }
    }
    // v2：与粗匹配同口径的相对方差门槛，本帧独立计算 maxStd。
    const stat = new Array(D);
    let maxStd = 0;
    for (let d = 0; d < D; d++) {
      const mean = n ? sums[d] / n : 0;
      const std = Math.sqrt(Math.max(0, (n ? sums2[d] / n : 0) - mean * mean));
      if (std > maxStd) maxStd = std;
      stat[d] = { mean, std: 0 };
    }
    const eps = Math.max(cfg.CHAN_STD_EPS_ABS_FLOOR, cfg.CHAN_STD_EPS_REL * maxStd);
    for (let d = 0; d < D; d++) {
      const rawStd = Math.sqrt(Math.max(0, (n ? sums2[d] / n : 0) - stat[d].mean * stat[d].mean));
      stat[d].std = rawStd > eps ? rawStd : 0;
    }
    const zrows = new Array(n);
    const norm2Prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const z = new Float64Array(D);
      let n2 = 0;
      for (let d = 0; d < D; d++) {
        z[d] = stat[d].std > 0 ? (rawRows[i][d] - stat[d].mean) / stat[d].std : 0;
        n2 += z[d] * z[d];
      }
      zrows[i] = z;
      norm2Prefix[i + 1] = norm2Prefix[i] + n2;
    }
    return { zrows, norm2Prefix };
  }
  const zA = buildZRows(prev.raw), zB = buildZRows(curr.raw);
  const nFine = Math.max(0, H - skip);
  /**
   * 计算物理位移 d 的 ZNCC 与内容覆盖率。
   * 对齐方向：页面下滚 d 像素 → prev[y+d] ≈ curr[y]。
   * saa / sbb 由「行范数²前缀和」O(1) 取得，与 sab 累加的 A 行 [d, n)、
   * B 行 [0, n-d) 区间严格对齐；精修器只需算 1 遍点积，约省 2/3 乘加。
   */
  function nccAt(d) {
    if (d < 1 || skip + d >= H) return null;
    const rows = nFine - d;                 // 重叠行数（A/B 同长）
    if (rows <= 0) return null;
    const saa = zA.norm2Prefix[nFine] - zA.norm2Prefix[d];
    const sbb = zB.norm2Prefix[rows] - zB.norm2Prefix[0];
    if (!(saa > 1e-6) || !(sbb > 1e-6)) return null;
    let sab = 0, both = 0, either = 0;
    const aRows = zA.zrows, bRows = zB.zrows;
    for (let i = 0; i < rows; i++) {
      const ra = aRows[d + i], rb = bRows[i];
      let dot = 0;
      for (let k = 0; k < D; k++) dot += ra[k] * rb[k];
      sab += dot;
      const y = skip + i;
      const pa = Math.min(prev.R - 1, Math.floor((y + d) / prev.block));
      const pb = Math.min(curr.R - 1, Math.floor(y / curr.block));
      const ca = prev.contentFlag[pa], cb = curr.contentFlag[pb];
      if (ca && cb) both++;
      if (ca || cb) either++;
    }
    // v2：与粗匹配一致的相对覆盖率（both / either），稀疏页不再被平方惩罚误杀。
    return { ncc: sab / Math.sqrt(saa * sbb), coverage: both / Math.max(1, either) };
  }
  return { nccAt };
}

/**
 * 两帧零位移下的行差异扫描（停滞检测专用）。
 * 对齐方向：d=0，prev[y] vs curr[y]。
 * 每隔 rowStep 行、行内每隔 colStep 列采样 RGB 三通道绝对差，取行均值
 * （每通道口径），同时把行映射回描述子块行（block=8px），借助 contentFlag
 * 区分「内容行 / 背景行」——背景行在稀疏页占绝大多数，统计它们会被留白
 * 稀释（中位数判据在稀疏页失效的根因），只看内容行的相对变化率。
 * O(H/4 × W/8) 采样量，开销可忽略。
 *
 * @returns {{rows: number, changed: number, contentRows: number, contentChanged: number}}
 *   rows/contentRows: 采样行总数 / 其中两帧 contentFlag 均为 1 的行数
 *   changed/contentChanged: 行差 ≥ activeDiff 的行数（全体 / 仅内容行）
 */
function stallDiffStats(prev, curr, H, skipY, cfg) {
  const rawA = prev.raw, rawB = curr.raw;
  const da = rawA.data || rawA, db = rawB.data || rawB;
  const W = prev.W, blk = prev.block;
  const rs = Math.max(1, cfg.STALL_ROW_STEP || 4), cs = Math.max(1, cfg.STALL_COL_STEP || 8);
  const activeDiff = cfg.STALL_ACTIVE_DIFF;
  let rows = 0, changed = 0, contentRows = 0, contentChanged = 0;
  for (let y = skipY; y < H; y += rs) {
    const baseA = y * W * 4, baseB = y * W * 4;
    let s = 0, n = 0;
    for (let x = 0; x < W; x += cs) {
      const ia = baseA + x * 4, ib = baseB + x * 4;
      s += Math.abs(da[ia] - db[ib]) +
           Math.abs(da[ia + 1] - db[ib + 1]) +
           Math.abs(da[ia + 2] - db[ib + 2]);
      n += 3;
    }
    if (n === 0) continue;
    const rowDiff = s / n;
    rows++;
    if (rowDiff >= activeDiff) changed++;
    const b = Math.min(prev.R - 1, Math.floor(y / blk));
    if (b >= 0 && b < prev.R && prev.contentFlag[b] && curr.contentFlag[b]) {
      contentRows++;
      if (rowDiff >= activeDiff) contentChanged++;
    }
  }
  return { rows, changed, contentRows, contentChanged };
}

/**
 * 位移 d 下的原始像素平均绝对差（每通道，采样）。
 * 对齐方向：页面下滚 d → prev[y+d] ≈ curr[y]。
 * 与行墨迹描述子不同，像素级 MAD 对「文本行是否真的对齐」判别力极强：
 * 位移错了的候选，文字行像素差巨大；位移对了的候选接近 JPEG 噪声地板。
 * 用于微滚候选 vs 常规候选的胜负仲裁（fineMicroArb）。
 */
function pixelMadAt(rawA, rawB, W, H, skipY, d, cfg) {
  const da = rawA.data || rawA, db = rawB.data || rawB;
  const rs = Math.max(1, cfg.STALL_ROW_STEP || 4), cs = Math.max(1, cfg.STALL_COL_STEP || 8);
  let s = 0, n = 0;
  for (let y = skipY; y + d < H; y += rs) {
    const baseA = (y + d) * W * 4, baseB = y * W * 4;
    for (let x = 0; x < W; x += cs) {
      const ia = baseA + x * 4, ib = baseB + x * 4;
      s += Math.abs(da[ia] - db[ib]) +
           Math.abs(da[ia + 1] - db[ib + 1]) +
           Math.abs(da[ia + 2] - db[ib + 2]);
      n += 3;
    }
  }
  return n > 0 ? s / n : Infinity;
}

/**
 * 两级内容对齐（纯函数；未传 budgetMs/nowFn 时完全确定性，
 * 不读取时钟，可在 Node vm 中独立单测）。
 *
 * 返回对象字段（v2 六字段状态机，主路径只读、不重算谓词）：
 *   useD      主路径**唯一**应采用的帧位移：HIGH 或「有可测峰」→ d（内容位移）；
 *             无峰 → 像素 MAD 全域复检结果 dNoPeak（v3.4，仅 priorDelta>0 时
 *             触发），复检未触发或未找到显著更优解 → dEst。由内核算一次，
 *             调用方不得覆写。
 *   verified  HIGH（内容已校验）为 true，其余 false
 *   hasMeasurablePeak  可测峰谓词：ncc≥NCC_ACCEPT 且 margin≥PEAK_MARGIN 且
 *             MIN_D≤d≤dMax 且非 overlapTooSmall 且未预算耗尽。
 *             纯色/纯渐变/周期条纹/无关帧/预算耗尽页恒为 false，
 *             防止「peaks 非空」被误当作可测峰（不伪造内容红线）。
 *   d         内容匹配测得的位移（仅诊断）
 *   dEst      软先验位移（已 clamp 到 [MIN_D, dMax]，仅诊断 / 无峰时使用）
 *   dMax      物理可行位移上限
 *   rawNcc / margin / coverage / priorDrift / peaks / reason / level / budgetExpired
 *   level     HIGH（内容已校验）/ LOW（未校验，接缝标记）/ FAIL（接缝 + 提示）
 *   reason    含 nearDuplicate：两帧像素级停滞（真实位移 ≈0），候选均不可信
 *
 * 预算口径（v2 修正）：调用方每帧只传 `budgetMs`（剩余预算，恒 >0），
 * 绝不传 deadlineMs / enforceBudget / budgetMs:0；时间只累计对齐计算耗时。
 */
function alignContent(prev, curr, priorDelta, cfgOverride) {
  const cfg = Object.assign({}, ALIGN_CFG, cfgOverride || {});
  const nowFn = typeof cfg.nowFn === 'function' ? cfg.nowFn : Date.now;
  // 单次调用的剩余预算；主路径恒传 >0 的 budgetMs，绝不传 0。
  const deadlineMs = (Number.isFinite(cfg.budgetMs) && cfg.budgetMs > 0)
    ? nowFn() + cfg.budgetMs : null;
  const overBudget = () => deadlineMs !== null && nowFn() >= deadlineMs;
  const budgetFail = (base) => Object.assign({}, base, {
    reason: 'timeBudget', budgetExpired: true
  });

  const haveDesc = !!(prev && curr && prev.desc && curr.desc);
  const H = haveDesc ? Math.min(prev.H, curr.H) : 0;
  const minOverlap = Math.max(cfg.MIN_OVERLAP, Math.floor(H * 0.1));
  const skipY = Math.max(cfg.SKIP_Y_MIN,
    prev ? prev.skipRow * prev.block : 0, curr ? curr.skipRow * curr.block : 0);
  const dMax = Math.min(H - skipY - minOverlap, Math.floor(H * 0.8));
  // HIGH 专属上限：重叠区过短的候选不允许声称「内容已校验」。
  const highOverlap = Math.max(cfg.MIN_OVERLAP,
    Math.floor((H - skipY) * cfg.MIN_HIGH_OVERLAP_RATIO));
  const dHighMax = Math.max(cfg.MIN_D, H - skipY - highOverlap);
  const priorNum = Number(priorDelta);
  const priorSafe = Number.isFinite(priorNum) ? priorNum : cfg.MIN_D;
  const dEst = Math.max(cfg.MIN_D, Math.min(Math.max(dMax, cfg.MIN_D), priorSafe));
  // 硬先验窗口：仅在调用方探针确认 scrollTop 可信时启用（PRIOR_WINDOW>0）。
  // 搜索范围收窄到 dEst±window，排除 ±行距的周期副本；0 表示不设窗口。
  const priorWindow = Number.isFinite(Number(cfg.PRIOR_WINDOW)) && Number(cfg.PRIOR_WINDOW) > 0
    ? Number(cfg.PRIOR_WINDOW) : 0;
  const searchLo = priorWindow > 0 ? Math.max(cfg.MIN_D, Math.floor(dEst - priorWindow)) : cfg.MIN_D;
  const searchHi = priorWindow > 0 ? Math.min(dMax, Math.ceil(dEst + priorWindow)) : dMax;
  const base = {
    d: dEst, useD: dEst, dEst, dMax, priorWindow, rawNcc: 0, margin: 0, coverage: 0,
    level: 'FAIL', priorDrift: 0, peaks: [], reason: '', budgetExpired: false,
    // v2 六字段：早退分支一律「无可测峰、未校验、退回 dEst」。
    // dNoPeak：无峰帧像素 MAD 全域复检的结果（null = 未触发）。
    verified: false, hasMeasurablePeak: false, dNoPeak: null
  };

  if (overBudget()) return budgetFail(base);
  if (!haveDesc) return Object.assign({}, base, { reason: 'noDescriptor' });
  if (prev.R !== curr.R || prev.K !== curr.K ||
      prev.block !== curr.block || prev.D !== curr.D || prev.W !== curr.W) {
    return Object.assign({}, base, { reason: 'descriptorMismatch' });
  }
  if (dMax <= cfg.MIN_D) return Object.assign({}, base, { reason: 'overlapTooSmall' });

  // ── 像素级停滞检测（近重复帧）──
  // 两帧零位移下「内容行相对变化率」低于阈值 → 画面实质未变，真实位移 ≈ 0。
  // 此时描述子空间里的任何候选（包括周期页/相似行的「+一个周期」伪峰）
  // 都不可信，直接判 FAIL(nearDuplicate)，主路径丢弃（不写接缝、不出图）。
  // 仅在两帧尺寸一致且原始像素可用时执行；内容行太少（近空白页）跳过——
  // 空白页描述子本就无伪峰风险，且少量内容行的像素证据不足以裁决。
  // 标定（合成，ACTIVE_DIFF=10 / MIN=0.25）：停顿对 0.00、停顿+悬浮 0.05、
  // 真实滚动 10~45px 0.50~1.00。
  if (prev.raw && curr.raw && prev.raw.data && curr.raw.data &&
      prev.W === curr.W && prev.H === curr.H) {
    const st = stallDiffStats(prev, curr, H, skipY, cfg);
    const contentRatio = st.contentRows >= cfg.STALL_MIN_CONTENT_ROWS
      ? st.contentChanged / st.contentRows : 1;
    if (st.contentRows >= cfg.STALL_MIN_CONTENT_ROWS &&
        contentRatio < cfg.STALL_CONTENT_ACTIVE_MIN) {
      return Object.assign({}, base, {
        reason: 'nearDuplicate',
        stallContentRows: st.contentRows,
        stallContentChanged: st.contentChanged,
        stallContentRatio: Math.round(contentRatio * 1000) / 1000
      });
    }
  }

  // ── Stage 1：行互相关矩阵一次求全部候选 dg 的 ZNCC ──
  // M[i][j] = dot(A[i], B[j])，i,j ∈ [from, R)。预算检查穿插，避免长循环卡死 SW。
  const R = prev.R, D = prev.D;
  const A = prev.desc, B = curr.desc;
  const from = Math.max(prev.skipRow, curr.skipRow);
  const M = new Float64Array(R * R);
  for (let i = from; i < R; i++) {
    if ((i - from) % cfg.BUDGET_CHECK_EVERY === 0 && overBudget()) return budgetFail(base);
    const ai = i * D;
    // 只需 i > j 的反对角项（dg = i - j ≥ 1），省去一半乘加。
    for (let j = from; j < i; j++) {
      let dot = 0;
      const bj = j * D;
      for (let k = 0; k < D; k++) dot += A[ai + k] * B[bj + k];
      M[i * R + j] = dot;
    }
  }

  // 对位移 dg：sab = Σ_{j∈[from,to)} M[j+dg][j]（反对角累加），to = R - dg。
  // saa 用 A 行 [from+dg, to+dg) = [from+dg, R) 的范数²前缀和；
  // sbb 用 B 行 [from, to) = [from, R-dg) 的范数²前缀和。三者区间严格对齐。
  const coarse = [];
  for (let dg = 1; dg * prev.block <= dMax; dg++) {
    if (dg % cfg.BUDGET_CHECK_EVERY === 0 && overBudget()) return budgetFail(base);
    const d = dg * prev.block;
    if (d < cfg.MIN_D) continue;
    // 硬先验窗口：窗口外的候选直接跳过（含相似行 ±pitch 周期副本）。
    if (d < searchLo || d > searchHi) continue;
    const to = R - dg;
    if (to <= from || from + dg > R || to + dg > R) continue; // 前缀和索引越界防护
    let sab = 0;
    for (let j = from; j < to; j++) sab += M[(j + dg) * R + j];
    const saa = prev.rowNorm2Prefix[to + dg] - prev.rowNorm2Prefix[from + dg];
    const sbb = curr.rowNorm2Prefix[to] - curr.rowNorm2Prefix[from];
    if (!(saa > 1e-6) || !(sbb > 1e-6)) continue;
    const ncc = sab / Math.sqrt(saa * sbb);
    const cov = alignContentRatio(prev, curr, dg);
    if (cov < cfg.MIN_CONTENT_RATIO) continue;
    // 软先验：只施加 λ·|d−dEst|/dMax 的微小惩罚，绝不裁剪搜索范围。
    coarse.push({ d, dg, ncc, score: ncc - cfg.PRIOR_LAMBDA * Math.abs(d - dEst) / dMax });
  }
  if (!coarse.length) return Object.assign({}, base, { reason: 'noContentPeaks' });
  coarse.sort((a, b) => b.score - a.score);
  const peaks = [];
  for (const c of coarse) {
    if (peaks.length >= cfg.PEAK_COUNT) break;
    if (peaks.every(p => Math.abs(p.dg - c.dg) >= 2)) peaks.push(c);
  }

  // ── Stage 2：1px 精修（1~2px 偏差正是重影来源，必须精确到像素）──
  const fine = buildFineZNCC(prev, curr, cfg);
  const candidates = [];
  const seen = new Set();
  for (const p of peaks) {
    const lo = Math.max(cfg.MIN_D, searchLo, p.d - cfg.FINE_HALF);
    const hi = Math.min(dMax, searchHi, p.d + cfg.FINE_HALF);
    for (let d = lo; d <= hi; d++) {
      if (overBudget()) return budgetFail(base);
      if (seen.has(d)) continue;
      seen.add(d);
      const r = fine.nccAt(d);
      if (r === null) continue;
      candidates.push({
        d, ncc: r.ncc, coverage: r.coverage,
        // 亚块候选（d < block）不参与 margin，见下方 second 过滤说明
        micro: d < prev.block,
        score: r.ncc - cfg.PRIOR_LAMBDA * Math.abs(d - dEst) / dMax
      });
    }
  }
  // ⚠ 微滚逃生窗口：真实 1~block px 的微滚步进在 8px 块级粗匹配里没有对应
  // 候选（块间隙），若 top-3 粗峰都不邻近真值，精修永远探索不到真峰 →
  // 相似行周期副本（+行距）顶替成峰，输出整段重复（真机 56px 重复带的根因）。
  // 恒定探索 d∈[MIN_D, block]；这些候选只参与最优解竞争，不参与 margin
  // 计算（见下方 second 过滤），避免稀释正常帧的峰区分度。
  // 硬先验窗口生效且不覆盖亚块区间时，微滚逃生窗口没有意义（直接跳过）。
  for (let d = Math.max(1, cfg.MIN_D, searchLo); d <= Math.min(prev.block, dMax, searchHi); d++) {
    if (seen.has(d)) continue;
    seen.add(d);
    const r = fine.nccAt(d);
    if (r === null) continue;
    candidates.push({
      d, ncc: r.ncc, coverage: r.coverage, micro: true,
      score: r.ncc - cfg.PRIOR_LAMBDA * Math.abs(d - dEst) / dMax
    });
  }
  if (!candidates.length) {
    // 精修不可用（无原始像素 / 重叠过小）→ LOW，无可测峰，useD 保持 dEst。
    const p = peaks[0];
    return Object.assign({}, base, {
      d: p.d, rawNcc: p.ncc, level: 'LOW',
      peaks: peaks.map(x => x.d), reason: 'fineFailed'
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  let best = candidates[0];
  // ⚠ 微滚仲裁：best 是亚块微滚候选（d < block）时，用原始像素 MAD 与最强
  // 常规候选直接对比。行墨迹描述子在稀疏页无法区分微滚与常规位移（空白行
  // 任意小位移都高分），会把 8~14px 真实步进的帧错判成 1~2px（A-sparse
  // tooSmall 暴涨的根因），也会在相似行页把 1~2px 微滚错判成 +行距副本
  // （真机 56px 重复带的根因）。像素 MAD 对「文本行是否真的对齐」判别力
  // 极强：错位候选的文字行差值巨大，对齐候选接近噪声地板。
  // 阈值 0.95：常规候选的 MAD 明显更小才改判，真微滚帧（MAD 接近噪声）
  // 不会被翻转。
  if (best.micro) {
    const bestNM = candidates.find(c => !c.micro);
    if (bestNM && prev.raw && curr.raw && prev.raw.data && curr.raw.data) {
      const madMicro = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, best.d, cfg);
      const madNM = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, bestNM.d, cfg);
      if (Number.isFinite(madMicro) && Number.isFinite(madNM) &&
          madNM < madMicro * 0.95) {
        best = bestNM;
      }
    }
  }
  // second（次佳峰）：与 best 相距 ≥ MIN_PEAK_SEP_PX 的最高分候选。
  // 亚块候选（d < block）不参与 margin —— 它们是「给真值留门」的通道，不是
  // 独立峰；若参与会把稀疏页的峰区分度稀释到阈值以下（大量帧误判 ambiguous）。
  // best 本身是亚块候选时，second 仍取真实峰，margin 反映真峰 vs 周期副本
  // 的真实区分度。
  const second = candidates.find(c => !c.micro && Math.abs(c.d - best.d) >= cfg.MIN_PEAK_SEP_PX);
  let margin = second ? best.ncc - second.ncc : 1;

  // ── 低置信度像素 MAD 仲裁（快滚周期表格的分隔线重复拼接修复）──
  // 描述子拿不准（未达 HIGH）且 best 不是微滚候选时，行墨迹描述子在强周期
  // 页面（表格行距 pitch）上无法区分「真峰」与「±N×pitch 副本峰」——快滚时
  // 相邻帧位移大、周期副本多，选错一个 pitch 就重复/缺失一截行（真机腾讯
  // 文档表格「分隔线大量重复拼接」）。用原始像素 MAD 在 top 候选里直接裁决：
  // 对齐候选的文字行差接近噪声地板，错 pitch 候选差值巨大。
  // 仅在描述子判 HIGH 无望时介入（HIGH 的 margin≥0.08 已是强证据，不扰动）；
  // 仅挑战与 best 相距 ≥ MIN_PEAK_SEP_PX 的前 2 个非微滚候选；挑战者 MAD 需
  // 显著更小（< best×0.9）才改判，噪声级并列不翻转，保持确定性。
  const descHigh = best.ncc >= cfg.NCC_STRONG && margin >= cfg.PEAK_MARGIN &&
    best.coverage >= cfg.MIN_CONTENT_RATIO;
  if (!descHigh && !best.micro && best.d <= dHighMax &&
      prev.raw && curr.raw && prev.raw.data && curr.raw.data) {
    const challengers = [];
    for (const c of candidates) {
      if (c === best || c.micro) continue;
      if (Math.abs(c.d - best.d) < cfg.MIN_PEAK_SEP_PX) continue;
      if (challengers.some(x => Math.abs(x.d - c.d) < cfg.MIN_PEAK_SEP_PX)) continue;
      challengers.push(c);
      if (challengers.length >= 2) break;
    }
    if (challengers.length) {
      let bestC = null;
      let bestMad = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, best.d, cfg);
      for (const c of challengers) {
        const m = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, c.d, cfg);
        if (Number.isFinite(m) && m < bestMad * 0.9) { bestMad = m; bestC = c; }
      }
      if (bestC) {
        best = bestC;
        const second2 = candidates.find(c => c !== best && !c.micro &&
          Math.abs(c.d - best.d) >= cfg.MIN_PEAK_SEP_PX);
        margin = second2 ? best.ncc - second2.ncc : 1;
      }
    }
  }

  let level, reason;
  if (best.d > dHighMax) {
    // 重叠过短：即便 ncc 很高也不采纳内容位移（防周期性/单调渐变伪高分）。
    // 判 FAIL（而非 LOW），与设计「跳帧 → FAIL + gapSpans 提示」口径一致；
    // reason 复用 overlapTooSmall，主路径会归入 gap 类接缝提示。
    level = 'FAIL'; reason = 'overlapTooSmall';
  } else if (best.ncc >= cfg.NCC_STRONG && margin >= cfg.PEAK_MARGIN &&
      best.coverage >= cfg.MIN_CONTENT_RATIO && best.d >= cfg.MIN_D) {
    level = 'HIGH'; reason = 'verified';
  } else if (best.ncc >= cfg.NCC_ACCEPT && best.d >= cfg.MIN_D) {
    // 中分 / 峰区分度不足 / 内容覆盖率不足 → 一律不采纳内容位移，防跳到相似行。
    level = 'LOW';
    reason = margin < cfg.PEAK_MARGIN ? 'ambiguous'
      : (best.coverage < cfg.MIN_CONTENT_RATIO ? 'lowCoverage' : 'weakNcc');
  } else {
    level = 'FAIL'; reason = best.ncc < cfg.NCC_ACCEPT ? 'nccTooLow' : 'dTooSmall';
  }
  // v2 可测峰谓词（内核算一次，主路径只读）：
  // ncc / margin / 范围三道硬门 + 排除 overlapTooSmall。margin 用宽松下限
  // PEAK_MARGIN_MIN（0.03），HIGH 的严格 PEAK_MARGIN（0.08）不参与本谓词；
  // 周期条纹页在此前已由 dHighMax 判 FAIL(overlapTooSmall) 排除；
  // 纯色/渐变页 NCC 低走 FAIL 分支排除。
  const hasMeasurablePeak = Number.isFinite(best.d) &&
    best.ncc >= cfg.NCC_ACCEPT &&
    margin >= cfg.PEAK_MARGIN_MIN &&
    best.d >= cfg.MIN_D &&
    best.d <= dMax &&
    reason !== 'overlapTooSmall';
  // v2 useD：HIGH 恒用内容位移（HIGH 条件蕴含 hasMeasurablePeak）；
  // LOW/FAIL 有可测峰时也用内容位移（verified=false，接缝未校验由主路径标记）；
  // 完全无峰 / 预算耗尽 / overlapTooSmall 退回 dEst。
  // ── 像素级 ±POLISH_HALF 抛光（真机 11-25 半行折断修复）──
  // 行墨迹描述子把 8px 块压成均值，稀疏页（大留白 + 少量文字）上峰值平坦，
  // 精修选出的 d 常偏 1~6px → 接缝处半行文字被拦腰切断（真机实测撕裂量
  // 达 6px，±2px 窗口不够）。像素 MAD 对「文字行是否真的对齐」判别力极强：
  // 对齐候选的文字行差接近 JPEG 噪声地板，偏 1px 的候选整行字形像素全错。
  // 抛光窗口独立于精修半径（POLISH_HALF=16 > FINE_HALF=8）：稀疏/周期页上
  // 描述子峰的不确定范围可达 11~13px（真机 11-30 实测），±8 不够。窗口上限
  // 约束：必须小于页面最小行距的一半，否则可能跨到相邻周期副本
  //（41px 行距 → 上限 20，取 16）。
  // 仅抛光已采纳的内容位移（hasMeasurablePeak）；并列时保持原 d（确定性）。
  let polishedD = best.d;
  if (hasMeasurablePeak && prev.raw && curr.raw &&
      prev.raw.data && curr.raw.data) {
    const half = Math.max(2, cfg.POLISH_HALF || cfg.FINE_HALF);
    let bmad = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, best.d, cfg);
    for (let dd = -half; dd <= half; dd++) {
      if (dd === 0) continue;
      const d2 = best.d + dd;
      if (d2 < Math.max(cfg.MIN_D, searchLo) || d2 > Math.min(dMax, searchHi)) continue;
      const m = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, d2, cfg);
      if (Number.isFinite(m) && m < bmad) { bmad = m; polishedD = d2; }
    }
  }
  // ── 无峰帧的 dEst 像素 MAD 全域复检（v3.4）──
  // 无峰帧（近空白/纯色/周期条纹/overlapTooSmall/预算耗尽）的 useD=dEst。
  // scrollTop 在 Canvas 虚拟滚动页与内容位移解耦，dEst 系统性偏差 10~14px
  // （真机 11-30 v3.3 实测：14 处撕裂全部落在 dEst 接缝）。描述子已无峰，
  // 像素 MAD 是剩余的唯一独立证据：在 [MIN_D, dMax] 全域粗扫（大步长采样
  // 控制成本）+ 最优邻域逐 1px 精扫，MAD 显著更小（×0.75）才改判。
  // 空白/已对齐页由 NOPEAK_MAD_FLOOR 短路，不改判、不耗预算。
  // ⚠ 方向守卫（E2E bounce 回归教训）：内容向上移动的回弹帧不存在任何
  // 正向真对齐，正向 MAD 只会被周期/相似内容的巧合对上——复检必须只在
  // scrollTop 声称「确实向下滚了」时触发（priorDelta > 0）。回弹帧的
  // priorDelta ≤ 0，与 Canvas 解耦页「prior 为正但偏差 10~14px」的撕裂帧
  // 天然可分：守卫只信任方向，不信任幅度。
  let dNoPeak = null;
  // 硬先验生效时不跑全域复检：scrollTop 已被探针确认可信，全范围搜索反而
  // 可能被周期副本带走，且白白消耗时间预算。
  if (!hasMeasurablePeak && priorWindow <= 0 && Number(priorDelta) > 0 &&
      prev.raw && curr.raw &&
      prev.raw.data && curr.raw.data && Number.isFinite(dEst) && dEst <= dMax) {
    const coarseCfg = Object.assign({}, cfg, {
      STALL_ROW_STEP: Math.max(cfg.STALL_ROW_STEP || 4, 12),
      STALL_COL_STEP: Math.max(cfg.STALL_COL_STEP || 8, 24)
    });
    const madEst = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, dEst, coarseCfg);
    if (Number.isFinite(madEst) && madEst > cfg.NOPEAK_MAD_FLOOR) {
      const ratio = cfg.NOPEAK_MAD_RATIO || 0.75;
      let bd = -1, bm = madEst * ratio;
      for (let d2 = cfg.MIN_D; d2 <= dMax; d2 += 4) {
        const m = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, d2, coarseCfg);
        if (Number.isFinite(m) && m < bm) { bm = m; bd = d2; }
      }
      if (bd > 0) {
        // 最优邻域 ±3 逐 1px 精扫（原密度采样）
        let bdFine = bd, bmFine = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, bd, cfg);
        for (let d2 = Math.max(cfg.MIN_D, bd - 3); d2 <= Math.min(dMax, bd + 3); d2++) {
          if (d2 === bd) continue;
          const m = pixelMadAt(prev.raw, curr.raw, prev.W, H, skipY, d2, cfg);
          if (Number.isFinite(m) && m < bmFine) { bmFine = m; bdFine = d2; }
        }
        dNoPeak = bdFine;
      }
    }
  }
  const useD = hasMeasurablePeak ? polishedD
    : (dNoPeak !== null ? dNoPeak : dEst);
  return {
    d: polishedD, useD, dEst, dMax, dNoPeak, priorWindow,
    rawNcc: best.ncc, margin, coverage: best.coverage, level,
    priorDrift: Math.abs(best.d - dEst),
    peaks: peaks.map(x => x.d), reason, budgetExpired: false,
    verified: level === 'HIGH', hasMeasurablePeak
  };
}

/**
 * 便捷入口：从两个裁剪帧对象（含 pixelData / width / height）直接求对齐。
 * manual-capture.js 调用；单测也可直接构造帧对象。描述子为局部临时对象，
 * 函数返回后即可回收；调用方需保证对齐期间 last / chunk 的 pixelData 有效。
 *
 * @param {Object} last 上一采用帧（需保留 pixelData）
 * @param {Object} chunk 当前裁剪帧
 * @param {number} priorDelta 软先验位移（scrollTop / scrollY 差 × scaleY）
 * @param {number} headerH 冻结表头高度（skipY = max(headerH, 48)）
 * @param {Object} cfgOverride 可选配置（含 budgetMs / nowFn）
 * @returns {Object} alignContent 的返回对象，含明确的 useD
 */
function alignFrames(last, chunk, priorDelta, headerH, cfgOverride) {
  const cfg = Object.assign({}, ALIGN_CFG, cfgOverride || {});
  const skipY = Math.max(cfg.SKIP_Y_MIN, Number(headerH) || 0);
  const prev = last
    ? buildFrameDescriptor(last.pixelData, last.width, last.height, cfg.BLOCK_COARSE, skipY, cfg)
    : null;
  const curr = chunk
    ? buildFrameDescriptor(chunk.pixelData, chunk.width, chunk.height, cfg.BLOCK_COARSE, skipY, cfg)
    : null;
  return alignContent(prev, curr, priorDelta, cfg);
}

// ── 单测 / 复用导出 ──────────────────────────────────────────────
// Service Worker 中不存在 module，此分支是 no-op；全局函数声明本身已可作为
// importScripts 后其它模块的全局符号使用。globalThis.ContentAlign 让主路径
// 与 QA 测量脚本在 vm / require 两种方式下都能稳定取到同一套接口。
const CONTENT_ALIGN_API = {
  ALIGN_CFG,
  ALIGN_KERNEL_VERSION,
  alignRowDesc,
  buildFrameDescriptor,
  alignContentRatio,
  buildFineZNCC,
  alignContent,
  alignFrames
};
if (typeof module !== 'undefined' && module.exports) {
  module.exports = CONTENT_ALIGN_API;
}
if (typeof globalThis !== 'undefined') {
  globalThis.ContentAlign = CONTENT_ALIGN_API;
}
