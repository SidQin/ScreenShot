# 项目工作情况

> 面向维护者：记录 ScreenShot 的关键实现、真机问题排查与修复、当前限制和回归测试状态。
> 用户使用说明见 [README.md](README.md)，发布历史见 [CHANGELOG.md](CHANGELOG.md)。

## 1. 当前状态（2026-12-03）

- 工作区 `manifest.json` 版本：`1.2.1`。README、CHANGELOG 与 manifest 已统一为 `v1.2.1`（原开发期 1.2.1 / 1.2.2 内容合并）。
区域截图策略：

| 区域类型 | 入口 | 说明 |
|---|---|---|
| 原生滚动容器 | `captureRegionWithControlledSteps` | 半屏可控步进 + 静止等待 + 逐段校验 |
| Canvas / 自绘虚拟滚动 | `captureCanvasVirtualScroll` | CDP 截图 + 滚动轮次控制 |
| 其他 / 回退 | `captureRegionWithScrolling` | 滚轮逐段截图 |

- 手动滚动拼接（`src/manual-capture.js`）：CDP 录屏与内容对齐内核保留为内部能力，popup 已无用户入口。
- 输出：`src/tile-output.js` 分块合成，任意高度；下载优先合成为单张，超出单画布上限才分段为 `_partNofM`。
- 交互：区域采集期间由 popup 显示进度与「完成并拼接 / 取消」，页面不再有悬浮控制窗；采集态自动压缩布局，避免 Chrome 600px 高度裁掉底部按钮。
- 内核 / 版本标记：
  - `ALIGN_KERNEL_VERSION = 'v3.7-hard-prior'`
  - `STITCH_KERNEL_VERSION = 'v1.2.8-overlay-margin'`
  - `CONTROLLED_CAPTURE_VERSION = 'v1.8-overlay-margin'`
  - 日志中的 `v1.2.3` / `v1.2.4` 等是内核迭代标记，不单独对应发布版本。

## 2. 关键实现

### 2.1 三条截图路径

- **整页截图**（`src/capture-full.js`）：CDP `Page.captureScreenshot` + `captureBeyondViewport`；必要时用 `Emulation.setDeviceMetricsOverride` 扩展视口；截前等待 DOM 静止，懒加载 / 无限滚动先预滚动加载。
- **区域截图**（`src/capture-region.js`）：先探测元素类型与滚动方式，再选择可控步进、Canvas 虚拟滚动或逐段滚动。
- **手动录屏**（`src/manual-capture.js`）：`Page.startScreencast` 逐帧录制，用户自由滚动后按内容对齐拼接；当前不暴露入口，保留用于内部调试与内核回归。

### 2.2 原生滚动容器可控步进

`captureRegionWithControlledSteps`：

- 半屏步进（`STEP_RATIO=0.5`，重叠 ≥50%，步长至少 48px），最多 400 段、30 万 CSS 像素高度，防止无限流跑飞。
- 每步调用 `waitForRegionSettled`：等待 `scrollTop` 到位（±2px）、有限动画结束（`getAnimations({subtree:true})`，排除无限 / 超长动画）、图片 decode 完成、DOM 变更静默；设最小 / 静默 / 最大等待，避免慢页面截早了、快页面被拖慢。
- 用 `measureOffset` 校验相邻段内容位移：
  - 偏差 >8px 且小于半步长：重采一次；
  - 偏差超过半步长：视为页面列结构切换（如窄表格 → 宽列表），不重采，按 `scrollTop` 位置继续。
- 空白 / 暗色帧最多重截两次（等待 150 / 400ms，静默 140ms，最大 550ms）；到底部时不做空白重试。
- 无限加载：每步重新读取 `scrollHeight`，内容增长时继续，直到用户结束或达到上限。
- 截图 clip 收窄到 client 区域（`clientLeft/clientTop/clientWidth/clientHeight`），排除边框和右侧滚动条槽。
- 最后一段用 `trimChunkBottomBlank`：从下往上找最后一行有深色内容的像素，保留该行 +10px，裁掉列表底部留白。
- 采集期间注入不透明遮罩盖住区域，截图瞬间隐藏（两个 rAF 后恢复），避免用户看到步进滚动和异步清屏闪烁；遮罩不承载按钮。
- 用户在 popup 点「完成并拼接」后，后台 `controlledFinishRequested=true`，循环在当前步骤后收尾并立即拼接。
- 自定义滚动处理器拒绝 `scrollTop` 赋值、或无法推进时，抛 `CONTROLLED_SCROLL_FAILED` 回退到 `captureRegionWithScrolling`。
- hover 抑制：所选元素是原生滚动容器且不含 Canvas / iframe / contenteditable 时，临时对后代 `pointer-events:none`，采集结束恢复；采集期间同时关闭 `scroll-behavior:smooth`。
- fixed 元素抑制：采集前扫描 `position:fixed` 且与所选区域 client 矩形相交的元素（排除目标自身、其祖先、采集遮罩，以及 `display:none` / `visibility:hidden` / `opacity:0` / 尺寸 <2px 的元素），打上 `data-ss-fixed-hidden` 并注入 `visibility:hidden!important`（保留布局，不影响滚动几何）。悬浮工具条 / 回到顶部按钮 / 固定操作栏不再在每段重复；采集结束在 `finally` 统一移除属性与样式标签。sticky 元素不整体隐藏（会删除真实内容），仍由冻结表头检测处理。
- 回收型流式拼接（`createStreamingStitch`）：每采到一段就立即按 `scrollTop × scaleY` 的绝对位置落笔进分块表面，绘制后把该帧 `dataUrl` 置空，内存峰值 = 1~2 帧 + 一条输出条带，不再随段数线性增长；已远离绘制前沿的条带在 `releaseExpired` 中编码释放。采集侧只额外暂存「可能是最后一段」的一帧，收尾时先裁底部留白再落笔。首帧位置必须为 0；输出高度按名义上界（`MAX_CSS_H × scaleY` + 锚定余量）预分配，超界显式报错而不是静默丢内容。
- 底部固定覆盖带裁剪：`detectBottomOverlayBand` 用相邻帧重叠区比对，从帧底往上找「被视口固定层污染」的连续带（sticky 底栏渐变 / 滚动静影 / 半透明遮罩 / mask）。判据是「平均色差 > 4 且 ≥45% 采样列同时不一致」，避免只在少数列变化的文字/局部动画被误判；允许底部 16px 干净留白（遮罩与容器底有间距时仍能命中），渐变中偶发的低对比行允许 ≤4 行间隙，整段扫描仍不一致则判定布局变化/未静止并放弃。命中后记 `bottomCrop`，绘制时只画到裁掉后的高度，由下一帧干净区域补齐；裁剪上限取「重叠区 - 8px」，确保不会留缺口。采集侧用 2 帧延迟 + 全段最大覆盖带统一裁剪，个别帧检测失败（空白重截 / 动画）也不会漏裁；最后一帧不额外裁，避免切掉真实正文。
- 安全边距兜底：低 alpha 或紧贴帧边的渐变可能检测不到，但拼接后仍形成可见台阶。`computeBottomSafetyMargin` 让每帧底部至少裁掉 `max(32px, 8% 帧高)`，并严格小于重叠区（`frameH - step - 8`）。每帧实际贡献的是中间条带、不是视口边缘，缺失内容由下一帧中部补齐；这是「无拼接痕迹」的最后一道保险。
- 批量与流式共用 `createPositionedStitcher`（接缝像素校验 / 宽锚定 / 跳过 / 重叠区清晰度重绘 / 缺口提示）；批量 `stitchCapturedFrames` 的 positions 路径改为调用同一状态机，输出像素与重构前一致。

### 2.3 Canvas / 虚拟滚动

`captureCanvasVirtualScroll`：

- 每帧滚动 85% 视口高度（保留约 15% 重叠），自动模式最多 100 帧；`scrollRounds` 参数保留供内部调用，popup 区域截图固定按 0 轮启动（不再弹轮次确认层）。
- 滚动方式级联：`jsWheel` → `cdpWheel` → `programmatic` → `keyboard` → `touch` → `pointer` → `internal`，按应用实际响应自动切换。
- `waitCanvasStable` 轮询 Canvas 采样点像素，等待异步渲染稳定（腾讯文档 / 钉钉等）。
- 空白 / 暗色帧额外等待 2~6s 后重截；连续 3 次异常帧判定到底并退出。
- 自动检测并跳过冻结表头；到底 / 回弹通过采样像素与连续无效滚动判断。

### 2.4 拼接与内容对齐

所有区域 / 录屏路径最终都走 `stitchCapturedFrames`（`src/canvas-stitch.js`）的接缝校验、宽锚定和分块绘制；`src/content-align.js` 的内容对齐内核主要服务于内部手动录屏路径。

- **内容对齐内核**（`src/content-align.js`，纯函数）：
  - 每帧压成 `24 列条带 × 4 通道`描述子（墨迹 / 红绿色差 / 蓝黄色差 / 列间竖边）；
  - 在完整物理位移区间做 ZNCC 粗匹配，再做 1px 精修；
  - `HIGH` / `LOW` / `FAIL` 置信度分级；`scrollTop` 只施加 `λ=0.02` 软先验，不设硬窗口；
  - 不做行距 / 行相位 / 单一 pitch 假设，混合行高、卡片流、聊天气泡、无分隔线页面共用同一路径。
- **scrollTop 先验探针**：连续 ≥4 帧 `HIGH` 且与 `scrollTop` 推算偏差 ≤4px，判定元数据可信，后续搜索收窄到 ±12px 硬窗口；连续 3 帧失败撤销。Canvas 解耦页继续走全范围软先验。
- **宽锚定 / 跳过**：位置来自 `dEst` 的帧在落笔前，用「已绘制输出最后 120 行」在帧内 ±480px 搜索唯一强匹配（粗扫 4px + 1px 精扫 + 唯一性 / MAD 闸门）。可锚定则校正并同步平移后续帧（`posCorrection`）；名义位置明显不连续且无唯一锚点时跳过该帧，由后续帧形成缺口提示，避免整块重复。
- **接缝像素校验**：每帧绘制前取接缝上方 72 行靶带，在被贴帧内 ±56px 逐像素搜索（粗扫 4 + 1px 精扫），要求相对增益 ≤60%、MAD ≤5、绝对增益 ≥3；窄接缝修正也同步推进 `posCorrection`。
- **无峰帧像素复检**：描述子无峰（纯色 / 稀疏 / 周期条纹 / 重叠过短）的帧，用像素 MAD 在 `[MIN_D, dMax]` 全域复检；`priorDelta ≤ 0` 的回弹帧不参与。
- **重叠区清晰度重绘**：对已校验帧的重叠区按 40px 分块比较；后帧对比度 ≥1.7 倍、块平均 NCC ≥0.97、绝对对比度达标时用清晰版本覆盖，清理入场动画留下的淡化 / 压扁行（`overlapRedraws` 可观测）。
- **只补画未覆盖区域**：后一帧只画 `coveredBottom` 以下内容，避免几像素误差覆盖已画内容形成双层字。
- **Canvas 自动路径接缝像素校正**：非 positions（累计偏移）绘制前，用「已绘制输出最后 72 行」与被贴帧 ±56px 逐像素比对；达到相对增益 ≤60%、MAD ≤5、绝对增益 ≥3 时平移 `srcY` 并按 `posCorrection` 同步后续帧，修掉周期内容导致的整行距错位。明显不连续但无唯一可信校正时保留原位置（该帧含独有新内容，跳过会丢真实信息），只累加 `seamRejects` 诊断并在日志提示。输出底边统一按真实 `coveredBottom` 裁剪。
- **全局 DP 对齐的取舍**：Canvas 自动路径相邻帧只有约 15% 重叠，跨两帧已无重叠，纯邻接代价下 DP 与逐帧贪心等价，因此采用上面的「落笔前接缝像素校正 + 异常保留诊断」。手动录屏内核虽有多帧重叠，但当前没有 UI 入口，暂不实现；如后续恢复入口再评估。
- **回弹 / 冻结表头**：`scrollTop` 未前进的帧跳过；冻结表头自动检测，对齐侧恒跳过 `max(headerH, 48)`。
- **时间预算**：单次 finish 对齐 15s，超时整段降级为 `d_est + FAIL` 并提示，避免 Service Worker 卡死。
- **不伪造内容**：`gapFillMode:'hint'`；只有窄纯背景带允许安全填充，含文字 / 细节区域一律橙色提示带；未校验接缝只在完成提示与 `diagnostics` 标记，不在图上画线。

### 2.5 输出与资源

- `src/tile-output.js` 按 8192px 条带绘制，画完一条立即编码释放；carry 带 160 行承接跨条带的接缝靶带 / 缺口邻域读取。
- 单边上限 32767px、单块面积约 2.68 亿像素；超长结果返回 `{ __ssTiled, tiles, width, height, tileHeights }`。
- 下载：分块长图优先合成为**一张**（Chrome 单画布硬上限：边 ≤32767px、面积 ≤2.68 亿像素），在所选比例内直接合成，超出才按比例缩小并提示；合成失败才回退 `_partNofM` 分段。保存统一走 `chrome.downloads`（popup 内创建 blob URL，避免超大 `data:` 锚点与「多个自动下载」拦截）。复制仍使用保守上限（边 ≤16384px、面积 ≤1.2 亿像素），尺寸在安全范围内保持所选比例不缩放，超限才按比例缩小，并在状态栏提示实际比例与尺寸。
- 手动录屏资源上限：1200 帧 / 160MB / 180 秒；对齐期间只保留最后一帧 `pixelData` 供 1px 精修。

### 2.6 页面交互与兼容

- 懒加载静止信号 `waitForDomQuiescence`：以「文档高度稳定 + 子树无变更 + 图片 decode 完成」替代固定 sleep。
- 采集遮罩与 popup 控制解耦：遮罩只负责遮挡闪烁，按钮全部在 popup；popup 在采集期间显示进度、完成、取消。
- 区域截图交互：点击「区域截图」后直接开始采集，不再先检测区域是否无限滚动并弹出轮次确认层；无限滚动内容由自动步进按 `scrollHeight` 增长继续，用户在主控制页点「完成并拼接」随时收尾。整页截图仍保留无限滚动检测弹层。
- popup 采集态收起图标 / 调试提示 / 功能列表 / 格式行，`body` 允许纵向滚动兜底，确保「完成并拼接 / 取消」完整可见。
- 分辨率选择：0.5× / 1× / 1.5× / 2×；1× 零重编码，其余走 OffscreenCanvas，超 16384px 单边或 1.2 亿像素时拒绝。
- 全屏预览分块拼接：多条带放进同一个 `__ss_stack`，圆角 / 阴影只在容器上；每段圆角为 0，按「累计高度 × scale」定位（段高 = 下一边界 − 上边界），任意缩放比例下段间严格相接，不再出现 1px 缝或圆角缺口。

## 3. 排查与修复记录

> 下表包含已移除的手动录屏入口时代的历史问题，以及当前区域采集路径的修复。手动录屏工具条已不存在，相关现象仅作为内核排查背景保留。

| # | 现象 | 根因 | 处理 |
|---|------|------|------|
| 1 | 截图过程中页面不停闪黑 | `captureBeyondViewport` 使视口临时改变、应用重排 | 手动录屏改为截当前视口后在 OffscreenCanvas 本地裁剪；区域按需使用 clip |
| 2 | 点「完成并拼接」无反应、关不掉工具条 | `pointerdown` 被当成滚动活动，面板先隐藏导致 `click` 丢失 | 历史问题；手动录屏工具条已移除，控制入口合并到 popup |
| 3 | 只拼出一帧 | 重复帧 / 严格校验阈值过严且静默丢弃 | 按采样点变化比例判重；不足 2 帧时明确报错并给出分类统计 |
| 4 | 长图出现整段重复行 | 列表存在大量相同行，粗匹配偏到「整数行」位置 | 稠密分块校验 + 使用浏览器 / 容器给出的真实滚动距离 |
| 5 | 底部「已经到底了」重复三次 | 到底后弹性回弹让画面位移，被当成继续滚动 | `scrollTop` 未前进即跳过该帧 |
| 6 | 77 帧只采用 13 帧，长图很短 | 偏移相对「上一张已采用帧」累加，一帧跨度过大后连锁失效 | 改为绝对定位，位置来自 `scrollTop`，失败不回退整段 |
| 7 | 拼接处出现双层字重影 | 绝对位置有几像素误差，后一帧整段覆盖已画内容 | 只补画未覆盖区域 + ±20px 像素精修 |
| 8 | 腾讯文档 / 钉钉重录出现文字重叠、半行截断（三轮修复未根治） | `scrollTop` 回溯值系统性小于真实画面位移（日志 `positions=[0,8,10,88,...]` 但 `gapPixels=0`）；「span=2 零纠错」「行相位校正」建立在不可信假设上 | 换内容对齐核心：相邻帧 2D ZNCC 全范围粗匹配 → 1px 精修 → 置信度分级 → 降级链，`scrollTop` 降为软先验 |
| 9 | 相似行吸附 / 跳到相邻行 | 灰度行剖面把一行压成少数标量，布局相同文字不同的表格行几乎同分 | 24 列条带 × 4 通道描述子保留整帧横向布局；峰区分度 `margin < 0.08` 判歧义强制降级 |
| 10 | 纯色 / 空白页、周期性条纹产生伪高分 | 短重叠区或零方差描述子使任意位移都得高分 | 逐特征维度 z-score、低方差维度丢弃、内容覆盖率门槛、`HIGH` 最小重叠 35% 门槛 |
| 11 | 真机输出图 7 处「+56px 行距」周期重复带 | `MIN_D=3` 把真实 1~2px 微滚帧的真峰排除，相似行周期副本顶替成峰 | `MIN_D=1` + 亚块微滚逃生窗口 + 像素 MAD 仲裁 |
| 12 | 腾讯文档表格「分隔线大量重复拼接」；无限表格 720 帧不够 | 快滚时周期副本多，描述子无法区分真峰与 ±N×pitch 副本 | 低置信度像素 MAD 仲裁；录屏上限放宽到 1200 帧 / 160MB / 180s |
| 13 | 接缝处文字「半行折断」 | 稀疏页描述子峰平坦，精修出的 `d` 偏 1~6px，撕裂量达 11~13px，±8px 抛光不够 | 像素 MAD 抛光；`POLISH_HALF` 与 `FINE_HALF` 拆分，窗口 ±16px |
| 14 | 成对撕裂矮带，统计里 0 个 LOW/FAIL 帧 | 无峰帧退回 `d_est`，Canvas 下偏 10~14px，而抛光只对有峰帧生效 | 无峰帧像素 MAD 全域复检 `dNoPeak` + 方向守卫；接缝明细日志输出 `y / d / dEst / dNoPeak / level` |
| 15 | 整行内容重复一个行距（39~41px） | 行距级错位超出 ±16 抛光窗口；相似行页面存在 ±pitch 强峰 | 拼接时接缝像素校验：72 行靶带 / ±56px / 三重闸门 |
| 16 | 真机长图出现 74 处 10~17px 整段重复带、36 处 10~41px 过渡 / 压扁行 | 未校验 `dEst` 帧直接叠放；列表行入场动画过渡态被截入 | `dEst` 帧宽锚定，失败则跳过；重叠区按 40px 分块用清晰后帧覆盖 |
| 17 | 长图右侧出现黑色竖条 | 截图 clip 包含边框 / 滚动条槽 | clip 收窄到 `clientLeft/clientTop/clientWidth/clientHeight` |
| 18 | 表格 → 宽列表布局切换处出现 447px 校验偏差 | 布局切换被误判为采集异常，反复重采 | 偏差超过半步长判为「内容结构变化」，按 `scrollTop` 继续 |
| 19 | 长列表长图末尾大段留白 | 区域底部 padding / 「已经到底了」占位 | 最后一段裁剪底部纯留白（保留 10px） |
| 20 | 页面悬浮控制窗闪烁、无法点击；点完成后窗口全消失、像假死 | 控制窗在每次截图瞬间被隐藏；完成流程切走页面预览 | 移除页面悬浮窗，控制合并到 popup；后台 `controlledFinishRequested` 收尾；popup 保持打开，关闭后可用 `ss_restore_preview` 恢复结果 |
| 21 | popup 采集态「取消截图」按钮被截断 | 采集态内容超过 Chrome popup 600px 高度且 `body` 为 `overflow:hidden` | 采集态收起图标 / 提示 / 功能列表 / 格式行；`body` 允许纵向滚动兜底 |
| 22 | 稀疏真实页面被误判空白、空白重试过慢 | 旧空白检测采样过少、等待固定 350/700ms | 8×8 网格 + 亮度标准差检测；重试等待缩短为 150/400ms |
| 23 | 长图里悬浮工具条 / 回到顶部按钮在同一位置重复多次 | `position:fixed` 元素不随容器滚动，每段截图都会带上 | 采集前隐藏与区域相交的 fixed 元素（`visibility:hidden` 保留布局），采集结束统一恢复 |

## 4. 已知限制（尚未完全解决）

- **Canvas 虚拟滚动依赖应用渲染节奏**：异步 Canvas 应用可能截到空白 / 暗色帧；当前最多额外等待 2~6s 重截一次，连续 3 次异常帧判定到底。复杂应用仍以真机验证为准。
- **手动录屏内核快甩仍可能缺失内容**：相邻帧跨度超过约一屏时没有重叠可用于对齐；`dEst` 帧宽锚定失败会跳过并留缺口提示。该路径当前无 UI 入口，原生列表已由可控步进接管。
- **可控步进的静止等待有上限**：单步最长约 900ms（重采约 1100ms）。入场动画超过该时长、或页面持续 DOM 变更时，仍可能截到过渡态；可重录或调大 `waitForRegionSettled` 的 `maxWait`。
- **真缺口帧不做宽锚定**：`frameTop > coveredBottom` 时靶带被提示色污染，宽锚定不参与，仍按名义位置绘制并保留提示带。
- **大跳帧无法保证重叠**：相邻有效帧跨度接近一屏时，没有重叠区可用于内容对齐；锚定失败则跳过并用缺口提示带标出，不伪造文字。
- **LOW / FAIL 接缝仍需人工确认**：空白页、整屏同色、相邻帧几乎无差异时内容对齐无法校验；完成提示与 `diagnostics` 会给出 `anchorCorrections` / `skippedUnverified` 计数，不会静默出图。
- **冻结表头高度检测偶有波动**：同一会话可能检测出 33 / 42px 等不同值；对齐侧恒跳过 `max(headerH, 48)`，绘制侧按检测值跳过。
- **fixed 仅抑制与区域相交的可见元素**：采集开始后新出现的 fixed 元素（例如滚动才浮出的工具条）不会补扫；sticky 元素不整体隐藏（会删除真实内容），仍依赖冻结表头检测与接缝校验。
- **阈值需要跨页面标定**：`NCC_STRONG` / `PEAK_MARGIN` / `PRIOR_LAMBDA` / `POLISH_HALF` / `NOPEAK_MAD_*` / `SEAM_*` 来自合成样本 + 真机复测，跨页面类型仍可能需要微调。
- **分块输出只解决输出上限**：不解决采集完整性。快速甩动或应用未渲染时仍可能出现缺口（橙色提示带）。
- **可控步进有硬上限**：最多 400 段 / 30 万 CSS 像素；超长无限流需要用户中途点「完成并拼接」。流式拼接已把原始帧的常驻内存压到 1~2 帧，但最终输出仍以编码后的 dataUrl 驻留内存。
- **单张交付受浏览器画布上限约束**：下载合成上限为单边 32767px / 面积约 2.68 亿像素，复制为更保守的 16384px / 1.2 亿像素；超限时自动降采样并在状态栏提示。采集、拼接、预览本身不受该限制（走条带），但「一张不损失的完整分辨率的单图」在超限时拿不到，详见 §6 的流式编码方向。
- **整页截图与区域截图的浏览器限制**：`chrome://` 等内置页无法截图；截图期间切标签 / 最小化窗口可能影响 CDP 截图。

## 5. 回归测试

| 脚本 | 覆盖 | 最近结果 |
|---|---|---|
| `scripts/test-controlled-steps.js` | 80 行原生列表 + 450ms 入场动画 + fixed 悬浮条；输出高度、行序列、无压扁行、fixed 未进图、采集后恢复、用户提前结束 | 6/6 |
| `scripts/test-streaming-stitch.js` | 流式拼接 vs 批量拼接逐像素等价（连续重叠帧、大缺口 + 跨 32767px 条带）、push 后旧帧 dataUrl 释放 | 4/4 |
| `scripts/test-auto-seam.js` | 非 positions 路径接缝校正：故意偏差 4px 的累计偏移被纠正，输出与真实位置基准逐像素一致 | 4/4 |
| `scripts/test-bottom-overlay.js` | 帧底 80px 视口固定渐变层：接缝不再重复灰带、背景亮度均匀、70 行内容完整 | 3/3 |
| `scripts/test-preview-tiles.js` | 全屏预览分块堆叠：统一容器圆角、段间 0 缝隙、放大/缩小后仍无缝 | 4/4 |
| `scripts/test-manual-capture-align.js` | 手动录屏帧解析、内容对齐、接缝校验、诊断字段 | 16/16 |
| `scripts/test-tile-output.js` | 分块规划、跨条带读取、分段像素、按高度裁剪 | 6/6 |
| `scripts/test-anchor-skip.js` | 宽锚定校正、不可锚定跳过 + 缺口 | 6/6 |
| `scripts/test-hover-suppress.js` | 悬停失效、滚轮仍可滚动、工具条可点、cleanup 恢复 | 7/7 |
| `scripts/test-overlap-sharpen.js` | 模糊重叠区被后帧清晰版本替换 | 4/4 |
| `scripts/test-content-align.js` | 内容对齐内核纯函数单测 | 通过 |
| `scripts/align-synth.js` / `align-measure.js` / `align-image-measure.py` | 合成 GT + 完整管线 + 输出图像素测量（重影率 / 错位占比 / 高度保真） | 工具链保留 |

最近一次运行（2026-12-03）：`test-preview-tiles.js` 4/4、`test-bottom-overlay.js` 3/3、`test-auto-seam.js` 4/4、`test-controlled-steps.js` 6/6、`test-streaming-stitch.js` 4/4、`test-manual-capture-align.js` 16/16、`test-anchor-skip.js` 6/6、`test-overlap-sharpen.js` 4/4、`test-tile-output.js` 6/6、`test-content-align.js` 37/37、`test-hover-suppress.js` 7/7。

## 6. 待办 / 后续方向

- 流式 PNG 编码（绕开画布上限）：用 `CompressionStream('deflate')` + 手写 PNG chunk 按行编码，无需整张画布，可把「单图可交付尺寸」从 32767px 提高到 6~10 万像素级别，保持原分辨率；需配套进度 / 取消、offscreen document 长任务、以及大图查看器兼容性验证。画布上限本身无法提高（OffscreenCanvas / WebGL 同样受限）。
- Canvas 虚拟滚动在更多在线文档 / 白板类应用上的真机标定。
