# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)
spec (`feat`, `fix`, `perf`, `refactor`, `docs`, `chore`, `ci`, `build`).

## [1.2.1] - 2026-12-03

> 本版本合并原开发期 1.2.1 / 1.2.2 的全部变更。

### Added
- 模块拆分：background.js 按职责拆为 9 个子模块（browser-polyfill / utils / idb / scroll-strategies / canvas-stitch / content-align / capture-full / capture-region / manual-capture）
- CHANGELOG 自动生成脚本 `scripts/gen-changelog.sh`
- Firefox 兼容层（browser-polyfill + manifest 条件）
- **分块输出 `src/tile-output.js`**：超长图按 8192px 条带绘制，画完一条立即编码释放；单边上限 32767px、单块面积约 2.68 亿像素，输出任意高度。单块时仍返回 dataUrl 字符串，兼容旧调用方；多块时返回 `{ __ssTiled, tiles, width, height, tileHeights }`
- **scrollTop 先验探针**：连续 ≥4 帧 HIGH 且偏差 ≤4px 才认定元数据可信，后续 `alignContent` 使用 `PRIOR_WINDOW=12` 硬窗口；连续 3 帧无法校验自动撤销，避免锁死在错误先验
- **预滚动静止信号 `waitForDomQuiescence`**：以「文档高度稳定 + 子树无变更 + 图片 decode 完成」替代固定 120ms sleep
- **未校验帧宽锚定 / 跳过**：位置来自 `dEst` 的帧落笔前，用「已绘制输出最后 120 行」在帧内 `±480px` 搜索唯一强匹配（粗扫步长 4 + 1px 精扫，三重 MAD 闸门 + 唯一性检查）。可锚定则校正并同步平移后续帧（`posCorrection`）；名义位置明显不连续且无唯一锚点时跳过该帧，由下一帧形成缺口提示，**绝不把未校验内容叠成整块重复**
- **hover 抑制**：所选元素自身是原生滚动容器时，临时对后代 `pointer-events:none`，消除行悬停高亮 / 操作图标对成图和对齐的污染；Canvas / iframe / contenteditable 应用自动跳过
- **fixed 元素抑制**：采集前隐藏与所选区域 client 矩形相交的 `position:fixed` 元素（悬浮工具条 / 回到顶部按钮 / 固定操作栏），用 `visibility:hidden!important` 保留布局；排除目标自身、其祖先、采集遮罩及不可见元素，采集结束在 `finally` 移除标记与样式，页面恢复原状。sticky 元素不整体隐藏，仍由冻结表头检测处理
- **回收型流式拼接 `createStreamingStitch`**：可控步进每采到一段就立即按绝对位置落笔进分块表面，绘制后释放该帧 `dataUrl`，已远离绘制前沿的条带即时编码释放；内存峰值 = 1~2 帧 + 一条输出条带，不再随采集段数线性增长。采集侧只额外暂存「可能是最后一段」的一帧，收尾先裁底部留白再落笔；首帧位置必须为 0，输出高度按名义上界预分配，超界显式报错
- **拼接状态机复用**：`stitchCapturedFrames` 的 positions 绘制路径抽为 `createPositionedStitcher`，批量与流式共用接缝像素校验 / 宽锚定 / 跳过 / 重叠区清晰度重绘 / 缺口提示；新增 `scripts/test-streaming-stitch.js` 验证两条路径逐像素一致（含大缺口与跨 32767px 条带）
- **实际高度裁剪 `surface.finish(limitHeight)`**：宽锚定 / 跳过改变最终底边后按真实绘制高度裁剪，避免尾部空白
- **重叠区清晰度重绘（`v1.2.4-overlap-sharpen`）**：列表行入场动画（淡入 / 压扁 / 位移）会让首次带入的过渡态行永久留在输出里。现在对已校验帧的重叠区按 40px 分块比较清晰度：后帧对比度 ≥1.7 倍、块平均 NCC ≥0.97、且绝对对比度达标时，用清晰版本覆盖该块；防止淡化 / 压扁行残留，同时用严格闸门避免错位重影
- **原生滚动容器可控步进（`v1.3-popup-finish` → `v1.8-overlay-margin`）**：新增 `captureRegionWithControlledSteps` —— 半屏步进（重叠 ≥50%）、每步等待「滚动到位 + 有限动画结束 + DOM / 图片静默」、逐段用 `measureOffset` 校验并重采一次、无限加载按 `scrollHeight` 增长继续；截图 clip 收窄到 client 区域（排除边框与右侧滚动条槽），复用统一拼接内核（冻结表头 / 接缝校验 / 宽锚定 / 分块输出）。原生列表不再需要人手慢速滚动，也不会截到行入场动画的过渡态
- **采集遮罩**：步进期间在所选区域覆盖不透明面板（“ScreenShot 正在自动截取”），仅在截图瞬间隐藏，用户不再看到页面反复滚动 / 清屏的闪烁
- **主控制页「完成并拼接」**：区域自动采集期间，popup 显示「完成并拼接 / 取消」；点击完成后后台置 `controlledFinishRequested`，可控步进 / Canvas 虚拟滚动 / 滚轮逐段策略都会尽快收尾，popup 保持打开并显示「正在拼接」直到结果返回。移除页面右下角悬浮控制窗（原方案在截图瞬间隐藏，导致闪烁且难以点击）
- **手动录屏内核**：CDP `Page.startScreencast` 录屏，用户自由滚动，完成后逐帧裁剪并按内容对齐拼接；当前作为内部能力保留，popup 不暴露入口
- **内容对齐内核 `src/content-align.js`**：纯函数、无 DOM / Chrome API 依赖，可在 Node vm 独立单测；24 列条带 × 4 通道描述子、8px 全范围 ZNCC 粗匹配、1px 精修、HIGH / LOW / FAIL 置信度分级、软先验、时间预算保护
- **诊断**：`diagnostics.align`（contentSourced / unverifiedSeams / alignFailed / avgNcc / maxPriorDrift / avgMargin）；`alignContent` 返回值增 `dNoPeak`；接缝明细日志（`y / d / dEst / dNoPeak / level / reason`）
- **分辨率选择**：截图完成后，复制 / 下载前可选 0.5× / 1× / 1.5× / 2×；1× 零重编码，其余走 OffscreenCanvas 重编码，文件名追加 `_Nx`，超 16384px 边长或 1.2 亿像素时拒绝
- **底部留白裁剪**：最后一段从下往上找最后一行深色内容，裁掉其后纯留白（保留 10px），长图在最后一行内容附近结束
- **空白帧检测改为 8×8 网格采样 + 采样亮度标准差**：稀疏但真实的页面不再被误判为空白；空白重截等待从 350 / 700ms 缩短为 150 / 400ms
- **布局变化判定**：校验偏差超过半步长时视为页面列结构切换（如窄表格 → 宽列表），不再做无意义的重采，直接按 `scrollTop` 位置继续
- 测试与工具：`scripts/test-content-align.js`、`scripts/test-manual-capture-align.js`、`scripts/test-tile-output.js`、`scripts/test-anchor-skip.js`、`scripts/test-overlap-sharpen.js`、`scripts/test-controlled-steps.js`、`scripts/test-hover-suppress.js`、`scripts/test-streaming-stitch.js`、`scripts/test-auto-seam.js`、`scripts/test-bottom-overlay.js`、`scripts/test-preview-tiles.js`；以及 `scripts/align-synth.js` / `align-measure.js` / `align-image-measure.py` 合成 GT + 输出图测量框架

### Changed
- background.js 从 3553 行精简为 272 行入口壳，通过 importScripts 加载各模块
- 三条采集路径（整页 / 区域 / 手动录屏）的最终合成统一走分块表面，移除 `MAX_TOTAL_PIXELS=500MP` 检查与单画布 `OffscreenCanvas` 合成
- popup 结果页 / 下载 / 复制 / 页面内预览支持分块长图：下载优先合成为一张（超出单画布上限才分段为 `_partNofM`）；复制在合成尺寸超限时按比例缩小并提示实际比例
- **拼接核心重构**：帧位移由「滚动容器 `scrollTop` × scaleY 绝对定位」改为「相邻帧内容位移累计」。决定性证据：第三次真机重录 `positions=[0,8,10,88,...,1803,1804,...]` 但 `gapPixels=0`，说明 DOM `scrollTop` 回溯值系统性小于真实画面位移；根因是 Canvas 自绘内容位移与 DOM `scrollTop` 解耦
- `scrollTop` / `scrollY` 降级为软先验（λ=0.02，**不设硬窗口**），无元数据时用 `MIN_D`；`priorDrift` 只作诊断量
- `estimateRowPitch` / `refineByPhase` / `detectRowPhase` / `wrapHalfPitch` / 灰度行剖面 `measureOffset` 定位退出主决策路径；算法是纯平移估计，**无任何规则行距 / 单一 pitch / 行网格假设**，对混合行高、卡片流、聊天气泡、无分隔线页面通用
- `processManualRecordedFrames` 返回增 `seamIssues` / `alignStats`；`getManualCapturePublicState` 的 `diagnostics` 增 `align`
- `stitchCapturedFrames` 的 `options.result` 增 `unverifiedSeams` / `seamCorrections` 计数；**绘制逻辑与自动模式 `strict:false` 路径零改动**
- `stitchResult` 新增 `anchorCorrections` / `skippedUnverified`，完成提示与 `diagnostics.gaps` 暴露；跳过帧不再静默
- background.js 的 `importScripts` 在 `canvas-stitch.js` 后插入 `src/content-align.js`
- `ALIGN_KERNEL_VERSION → v3.7-hard-prior`；`STITCH_KERNEL_VERSION → v1.2.8-overlay-margin`
- 录制资源上限由 720 帧 / 96MB / 90s 放宽为 **1200 帧 / 160MB / 180s**（无限滚动表格真机反馈 720 帧不够）
- `ALIGN_CFG`：`MIN_D` 3→1、`FINE_HALF` 保持 8、新增 `POLISH_HALF=16`、`NOPEAK_MAD_FLOOR=6`、`NOPEAK_MAD_RATIO=0.75`
- `canvas-stitch` 绝对定位绘制路径新增**接缝像素校验**（靶带 72 行 / ±56px / 粗扫步长 4 + 1px 精扫 / 相对增益 ≤60%、MAD ≤5、绝对增益 ≥3）
- 接缝窄校验（原 v3.6）同步推进 `posCorrection`，行距级修正不再需要下一帧重复纠错
- 大缺口（>1024px）按 1024 行分段绘制提示 / 留白，避免为超长缺口创建巨大临时画布
- `captureRegionScreenshot` 原生滚动容器优先走可控步进；`CONTROLLED_SCROLL_FAILED` 时回退到原有滚轮逐段策略
- 移除模式选择页的「手动滚动拼接」按钮，以及无限滚动弹层的「改用手动滚动拼接」入口；页面悬浮控制窗合并到 popup
- 区域截图交互：点击「区域截图」后直接开始采集，不再先调用 `detectRegionInfiniteScroll` 并弹出轮次确认层；无限滚动内容由自动步进跟随 `scrollHeight` 增长继续，用户在主控制页点「完成并拼接」随时收尾。整页截图仍保留无限滚动检测弹层

### Fixed
- **分块长图下载只保存第 1 段 / 被拆成多个文件**：目标改为「保存一张合成图」。在 Chrome 单画布硬上限内（边 ≤32767px、面积 ≤2.68 亿像素）按所选比例合成单张后经 `chrome.downloads` 保存；超出时按比例缩小到上限并提示实际比例；合成失败（极端尺寸/内存不足）才回退为 `_partNofM` 分段下载。合成时逐段解码 → 绘制 → `close()`，避免所有条带位图同时常驻内存
- **分块长图复制报「超出画布限制」**：合成尺寸超过 16384px / 1.2 亿像素时不再直接报错，而是按比例缩小到安全尺寸再写入剪贴板；尺寸在安全范围内则保持所选比例、不做任何缩放。状态栏提示实际尺寸与比例（如「已按原图 65% 复制（2100×16380）」），完整分辨率仍可通过下载获得
- **全屏预览里分块长图段间出现可见接缝**：预览把每条带渲染成独立 `<img>`，每段各自 `Math.round` 高度并带 `border-radius / box-shadow`，非 100% 缩放下段间会出现 1px 缝或圆角缺口（下载的整图数据本身是连续的）。现在所有段放进同一个 `__ss_stack` 容器，圆角 / 阴影只在容器上；每段圆角为 0，按「累计高度 × scale」定位，段高 = 下一边界 − 上边界，任意缩放比例下段间严格相接。`test-preview-tiles.js` 覆盖
- **拼接长图每个接缝重复一条灰色过渡带**：滚动容器底部的视口固定覆盖层（sticky 底栏渐变 / 滚动静影 / 半透明遮罩 / mask）不随内容滚动，每帧截图都会带上。新增 `detectBottomOverlayBand`：用相邻帧重叠区逐行比对（平均色差 > 4 且 ≥45% 采样列同时不一致），从帧底往上定位污染带；允许底部 16px 干净留白与 ≤4 行低对比间隙，整段都不一致时判定布局变化/未静止并放弃。命中后记录 `bottomCrop`，绘制时只画到裁掉后的高度，由下一帧干净区域补齐；裁剪上限为「重叠区 - 8px」。采集侧 2 帧延迟 + 全段最大覆盖带统一裁剪，个别帧检测失败也不漏裁；最后一帧不额外裁，避免切掉真实正文
- **低 alpha 边缘渐变检测不到时的兜底**：`computeBottomSafetyMargin` 让每帧底部至少裁掉 `max(32px, 8% 帧高)`（严格小于重叠区）。每帧只贡献中间条带，不取视口边缘，缺失内容由下一帧中部补齐；解决「检测 0px 但拼接后仍有浅灰台阶」的残留。`test-bottom-overlay.js` 覆盖（含遮罩与容器底留 15px 干净间距的用例）
- **Canvas 自动路径整行距重复 / 接缝错位**：非 positions（累计偏移）绘制前，用「已绘制输出最后 72 行」与被贴帧 ±56px 逐像素比对，达到相对增益 ≤60%、MAD ≤5、绝对增益 ≥3 时平移 `srcY` 并按 `posCorrection` 同步后续帧；明显不连续但无唯一可信校正时保留原位置（该帧含独有新内容，跳过会丢真实信息），只累加 `seamRejects` 诊断。输出底边统一按真实 `coveredBottom` 裁剪（`v1.2.5-auto-seam`）
- popup 采集态超出 Chrome 600px 高度上限时，底部「取消截图」按钮被裁切：采集期间收起图标 / 调试提示 / 功能列表 / 格式行，只保留标题、状态与「完成并拼接 / 取消」；`body` 改为允许纵向滚动兜底
- 三轮真机重录均出现的文字重叠 / 半行截断：旧「span=2 零纠错」「行相位校正」都建立在不可信的 `scrollTop` 与规则行距假设上，已整体替换
- 相似行吸附 / 跳到相邻行：列条带 + 色差描述子保留整帧横向布局，峰区分度 `margin < 0.08` 判歧义强制降级
- 纯色 / 空白页 / 周期性条纹伪高分：逐特征维度 z-score、低方差维度丢弃、内容覆盖率门槛、HIGH 最小重叠 35% 门槛
- 冻结表头 33 / 42px 波动：`skipY = max(headerH, 48)` 恒跳过顶部
- LOW / FAIL「静默按未校验位移出图」：强制写 `seamIssues` + `diagnostics` + 完成提示「N 处接缝未校验，建议慢速重录」
- 真机 7 处「+56px 行距」周期重复带：`MIN_D=3` 把真实 1~2px 微滚帧真峰排除出候选集，相似行周期副本顶替成峰 → `MIN_D=1` + 亚块微滚逃生窗口（不参与 margin）+ 像素 MAD 仲裁
- 腾讯文档表格「分隔线大量重复拼接」：快滚时周期副本多、描述子无法区分真峰与 ±N×pitch → 低置信度像素 MAD 仲裁（2 个间隔 ≥6px 的挑战者，MAD < best×0.9 才改判）
- 接缝「半行折断」：稀疏页描述子峰平坦使 `d` 偏 1~6px，后续真机实测撕裂量达 11~13px → 像素 MAD 抛光，窗口 ±8 → ±16（`POLISH_HALF` 与 `FINE_HALF` 拆分；上限约束为小于最小行距的一半）
- 成对撕裂矮带（统计里却 0 个 LOW / FAIL）：无峰帧退回 `d_est`，Canvas 解耦下偏 10~14px，而抛光只覆盖有峰帧 → 无峰帧像素 MAD 全域复检 `dNoPeak` + 方向守卫（仅 `priorDelta > 0` 触发，避免回弹帧被周期巧合骗）
- 整行内容重复一个行距（39~41px，「文字 + 标记」整体出现两次）：行距级错位超出 ±16 抛光窗口 → 拼接时接缝像素校验（v3.6 收紧闸门，修复 v3.5 首版因靶带过短导致 δ 正负交替、反而切出新缺陷的问题）
- 真机长图出现 74 处 10~17px 整段重复带、36 处 10~41px 过渡 / 压扁行：未校验 `dEst` 帧直接叠放，列表行入场动画过渡态被截入 → `dEst` 帧宽锚定，失败则跳过；重叠区按 40px 分块用清晰后帧覆盖
- 长图右侧黑色竖条：截图 clip 包含边框 / 滚动条槽 → clip 收窄到 `clientLeft / clientTop / clientWidth / clientHeight`
- 表格 → 宽列表布局切换处 447px 校验偏差：布局切换被误判为采集异常、反复重采 → 偏差超过半步长判为「内容结构变化」，按 `scrollTop` 继续
- 长列表长图末尾大段留白：区域底部 padding / 「已经到底了」占位 → 最后一段裁剪底部纯留白（保留 10px）
- 手动录屏 / 区域采集早期问题：截图闪黑、点「完成并拼接」无响应、只拼出一帧、整段重复行、大跳帧后整段失效

### 内核版本演进（真机驱动标定）

| 内核 | 触发场景 | 关键机制 |
|---|---|---|
| `v3.0` 内容对齐重构 | Canvas 虚拟滚动页 scrollTop 与内容脱钩 | 24 列条带 × 4 通道描述子 + 全范围 ZNCC + 1px 精修 + 置信度分级 |
| `v3.1` 停滞检测 | 停顿帧被相似行伪峰顶替，整段周期铺贴 | 内容行相对变化率 < 0.25 判 `nearDuplicate`，跳过该帧 |
| `v3.2-pixel-polish8` | 1~2px 微滚真峰被 `MIN_D` 排除 | `MIN_D=1` + 微滚逃生窗口 + 像素 MAD 三重仲裁 + ±8px 抛光 |
| `v3.3-pixel-polish16` | 撕裂量涨到 11~13px，±8 不够 | 抛光窗口 ±16（`POLISH_HALF` 独立于 `FINE_HALF`） |
| `v3.4-nopeak-mad` | 无峰帧退 `d_est`，Canvas 下偏 10~14px | 像素 MAD 全域复检 `dNoPeak` + 方向守卫 |
| `v3.5-seam-pixel` | 行距级（39~41px）整行重复，超出抛光可达范围 | 拼接时接缝像素校验（靶带 32 行 / ±48px） |
| `v3.6-seam-pixel` | v3.5 靶带过短 → δ 正负交替、切出新缺陷 | 靶带 72 行 / ±56px / 三重闸门收紧 |
| `v3.7-hard-prior` | 普通 DOM 页每帧全范围搜索慢、易被相似行副本带走 | scrollTop 先验探针：连续 ≥4 帧 HIGH 且偏差 ≤4px 后收窄 ±12px 硬窗口，连续 3 帧失败撤销 |

### 不伪造内容（产品红线）
- `gapFillMode:'hint'`、`canFillGapWithBackground` / `paintGapBand` 原样保留；含文字 / 细节区域一律橙色提示带，绝不合成内容
- 接缝「未校验」**不在输出图上画线**，只在完成提示 + `diagnostics` 标记
- `dEst` 帧先尝试宽锚定，失败则跳过并留缺口提示，不再静默按未校验位移出图

## [1.2.0] - 2026-06-06

### Added
- 区域截图：自动检测滚动区域，支持钉钉文档/腾讯文档等 Canvas 虚拟滚动截图
- 在线文档支持：7 层智能滚动触发级联
- 格式选择：PNG / JPEG 切换 + 图片质量滑块
- 快捷键：Alt+Shift+S 一键整页截图
- 取消按钮：截图过程中可随时中断
- 冻结表头跳过：自动检测在线文档的冻结表头高度
- 异步渲染等待：解决腾讯文档空白帧问题
- Chrome DevTools Protocol + IndexedDB 存储升级

### Fixed
- 尾部空白优化、偏移匹配阈值放宽、暗色帧检测、表头重复、黑块叠加

## [1.1.0] - 2026-03-31

### Added
- 基于 CDP 的完整网页截图
- 全屏预览（缩放/拖拽/键盘快捷键）
- 液态玻璃 / 经典渐变双主题 UI
- PNG 下载（时间戳文件名）和复制到剪切板
- 懒加载预滚动 + 无限滚动多轮加载

## [1.0.0]

### Added
- 项目初始化
