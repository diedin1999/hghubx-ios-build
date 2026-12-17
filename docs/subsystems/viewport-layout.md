# 视口与多形态布局

## 责任与边界

视口与多形态布局子系统为标准版（桌面端、直板手机、阔折叠、书本大折叠、上下小折叠、三折屏与平板）提供**单一事实来源**的屏幕长宽比分档、视口尺寸分级、跨平台折叠姿态分栏与自适应弹层形态。它把物理视口几何、W3C Viewport Segments / Device Posture 信号与平台原生安全区/折痕快照归一化为 `<html>` 根节点上的声明式 `data-*` 属性与 CSS 变量，供主壳、启动门、播放舞台、侧停面板与全局 `<Sheet>` 统一消费。

不在这里负责：独立 Android TV 版的 10 英尺遥控器焦点网格与过扫布局（TV 入口 `src/tv/bootstrap.tsx` 不导入 `src/index.css` 也不启动视口根属性同步，见 [platform-shells.md](platform-shells.md)）、播放内核与 HLS 恢复状态机（见 [playback.md](playback.md)）、Feed 请求缓存与标签门（见 [feed-and-detail.md](feed-and-detail.md)）。

## 事实来源

- 视口分档、折叠姿态引擎与根属性同步：[`src/shared/lib/viewportLayout.ts`](../../src/shared/lib/viewportLayout.ts)（导出 `AspectTier`、`ViewportSizeClass`、`ViewportSplitMode`、`SheetPresentationMode`、`ViewportLayout`、`isAutoFullscreenSlab`、`resolveViewportLayout`、`useViewportLayout`、`useViewportRootSync`、`installViewportLayoutRootSync`）及 100% 向后兼容重导出门面 [`src/shared/lib/iosDuo.ts`](../../src/shared/lib/iosDuo.ts)（导出 `DuoPose`、`DuoBarEdge`、`DuoSplitMode`、`IosDuoNativeSnapshot`、`IosDuoLayout`、`OFF_DUO_LAYOUT`、`resolveIosDuoLayout`、`useIosDuoLayout`、`useIosDuoRootSync`）。
- 启动期根同步与按需移动端姿态样式注入：[`src/shared/diagnostics/runtimeDiagnostics.ts`](../../src/shared/diagnostics/runtimeDiagnostics.ts) 的 `initRuntimeDiagnostics()`（非 TV 标准版首屏前执行 `installViewportLayoutRootSync()`）与 `ensureIosDuoStyles()`（`isMobile && !isTv` 按需加载 `ios-duo.css`，桌面端与 TV 零字节开销）。
- 自适应弹层容器与无卸载形态升级：[`src/shared/ui/ios/overlays.tsx`](../../src/shared/ui/ios/overlays.tsx) 的 `<Sheet variant="companion" | "dialog">`（在 `.ios-overlay-sheet` 输出 `data-sheet-variant`）、`Modal`、`DialogFrame`。
- 声明式跨端视口、折叠姿态与旧内核回退样式：[`src/styles/viewport-layout.css`](../../src/styles/viewport-layout.css)（由 [`src/index.css`](../../src/index.css) 在 `@layer components` 内紧随 [`src/styles/ios.css`](../../src/styles/ios.css) 导入）、[`src/styles/ios-duo.css`](../../src/styles/ios-duo.css)（跨端 `side-third`/`side-half`/`seated` 分栏与 iOS 27 专属侧栏规则隔离）、[`src/styles/video-details.css`](../../src/styles/video-details.css) 与 [`src/styles/legacy-webview.css`](../../src/styles/legacy-webview.css)（Chromium 66 / Safari 13 `@supports not` 几何回退）。
- 播放舞台自动全屏守卫、侧停面板与坐姿控制台：[`src/features/feed/useFeedViewport.ts`](../../src/features/feed/useFeedViewport.ts)（`isAutoFullscreenSlab` 旋转全屏门控与跨端内/外屏折叠收尾）、[`src/features/feed/Feed.tsx`](../../src/features/feed/Feed.tsx)、[`src/features/feed/FeedPlayerShellChrome.tsx`](../../src/features/feed/FeedPlayerShellChrome.tsx) 与 [`src/features/feed/DuoSeatedDeck.tsx`](../../src/features/feed/DuoSeatedDeck.tsx)。
- 应用壳与核心页面容器阈值：[`src/app/App.tsx`](../../src/app/App.tsx)（`MobileShell` 安全区合成、`wide >= 600`、`shortLandscape`、坐姿底栏门控）、[`src/app/AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx)、[`src/app/startup/SourceOnboarding.tsx`](../../src/app/startup/SourceOnboarding.tsx)、[`src/shared/ui/QuickLanguageBar.tsx`](../../src/shared/ui/QuickLanguageBar.tsx)（[`src/styles/quick-language-bar.css`](../../src/styles/quick-language-bar.css)）、[`src/shared/ui/UsageAgreement.tsx`](../../src/shared/ui/UsageAgreement.tsx)（[`src/styles/usage-agreement.css`](../../src/styles/usage-agreement.css)）、[`src/features/posts/Posts.tsx`](../../src/features/posts/Posts.tsx)、[`src/features/settings/Settings.tsx`](../../src/features/settings/Settings.tsx)（跨平台 `clientWidth >= 760 && clientHeight > 520` 主从双栏）以及 [`src/features/settings/lan/LanSpace.tsx`](../../src/features/settings/lan/LanSpace.tsx) / [`src/features/settings/lan/spaceLayout.ts`](../../src/features/settings/lan/spaceLayout.ts) / [`src/styles/lan-interconnect.css`](../../src/styles/lan-interconnect.css)（`@container lan-root (min-width: 620px)` 双栏与矮横屏限高圆轨）。
- iOS 原生窗口、安全区与 UIKit 折痕采集：[`src-tauri/src/ios_layout.rs`](../../src-tauri/src/ios_layout.rs)（发布 `window.__HG_IOS_DUO__` 并派发 `hg:ios-duo-metrics`）与 [`src-tauri/src/ios_duo_fold.m`](../../src-tauri/src/ios_duo_fold.m)（发布 `window.__HG_IOS_DUO_FOLD__` 并派发 `hg:ios-duo-metrics`）。

## 分档与状态矩阵

设当前视口宽 `w = window.innerWidth`、高 `h = window.innerHeight`、短边 `short = Math.min(w, h)`、长边 `long = Math.max(w, h)`、长宽比 `ratio = long / short`。

### 1. 屏幕长宽比分档（`data-aspect-tier`）

| `data-aspect-tier` | 判定条件（`ratio = long / short`） | 典型形态与代表视口（CSS px） | 主要布局适配行为 |
| --- | --- | --- | --- |
| `tall` | `ratio >= 2.05` | 19.5:9–22:9 现代直板机、上下小折叠内屏、大折叠窄外屏（`390×844` `2.16`、`430×932` `2.17`、`412×915` `2.22`、`344×882` `2.56`） | 标准窄竖屏/长横屏密度；`<= 344px` 超窄外屏收紧底栏 `TabBar` 外边距与字号，并收窄播放左下角元信息右边距与底坞水平留白 |
| `standard` | `1.68 < ratio < 2.05` | 16:9–18:9 传统手机与 16:9 桌面窗口（`320×568` `1.78`、`375×667` `1.78`、`384×768` `2.00`、`1280×720` `1.78`） | 基准间距与行高；`max-height: 680px` 视口压缩使用协议顶底留白以保住中部可滚正文区 |
| `wide` | `1.38 < ratio <= 1.68` | 16:10 阔折叠、约 3:4 折叠外屏/宽内屏、三折屏与 16:10 平板（`460×736` / `460×680`、`470×650`、`890×626` / `924×650`、`1008×700`、`1194×834`、`1280×800`） | 竖屏紧凑视口（`@media (max-height: 700px) and (orientation: portrait)`，`h <= 700`）收紧播放右侧操作列间距与底部避让高度；展开态（`short >= 560`）进入 `medium`/`expanded` 多栏与抽屉布局 |
| `square` | `ratio <= 1.38` | 1:1–4:3 书本大折叠展开内屏、4:3 平板/iPad 与方形小折叠外屏（`760×680` / `680×760` `1.12`、`773×745` `1.04`、`785×696` `1.13`、`1024×768` `1.33`、`360×348` `1.03`） | 禁止随旋转自动切入手机横屏全屏（`isAutoFullscreenSlab === false`）；竖屏 `h <= 700` 同步收紧操作列间距与底部避让，非短横屏保留播放页点赞/收藏/评论计数；伴随弹层走右侧抽屉避免底部弹层遮挡近方屏 70% 以上画面 |

> **IME 软键盘弹出冻结规则**：当焦点位于 `INPUT`、`TEXTAREA` 或 `isContentEditable` 元素，且视口发生宽度不变（`|w - prev.w| <= 1`）、高度收缩（`h < prev.h`）的输入法 `adjustResize`（如 `390×844` 缩至 `390×420`，瞬时 `ratio = 1.07`）时，`viewportLayout.ts` 冻结软键盘弹出前的 `aspectTier`、`sizeClass`、`splitMode`、`sheetMode` 与 `pose`，防止竖屏手机打字时误判为 `square` 或触发弹层/导航跳变。

### 2. 视口尺寸分级（`data-size-class`）与容器阈值

| 层级 / 标识 | 精确判定阈值 | 覆盖设备形态 | 关联界面契约 |
| --- | --- | --- | --- |
| `data-size-class="compact"` | `Math.min(w, h) < 560` | 直板/小折叠竖屏与横屏（`390×844`、`844×390`、`932×430`、`680×460`）、大折叠外屏、平板窄分屏（`450×768`） | 以短边 `< 560` 门控而非仅看 `w`，确保手机横屏 `844×390` 绝不误判为平板；竖屏 `sheetMode="bottom"`，横屏 `sheetMode="side-drawer"` |
| `data-size-class="medium"` | `Math.min(w, h) >= 560 && w < 840` | 大折叠展开方屏/竖屏（`620×720`、`680×760`、`760×680`、`626×890`、`650×924`）、7.9"–11" 竖屏平板（`768×1024`、`834×1194`） | 全局 `sheetMode="side-drawer"`；伴随弹层侧滑抽屉化，独立功能弹层原地升级居中模态框；图文详情媒体限高圆角居中 |
| `data-size-class="expanded"` | `Math.min(w, h) >= 560 && w >= 840` | 宽内屏折叠/三折屏（`890×626`、`924×650`、`1008×700`）、横屏平板（`1024×768`、`1280×800`）、12.9" 竖屏平板（`1024×1366`）、桌面窗口 | 全局 `sheetMode="modal"`；移动端横置展开满足 `w >= 680 && w >= h` 时激活 `side-third` 播放侧停面板 |
| `data-short-landscape="true"` | `w > h && h <= 520 && splitMode === "none"` | 手机/阔折叠横屏（`667×375`、`844×390`、`680×460`；不满足时移除该属性） | 统一驱动 `App.tsx`、`ios.css`、`scroll-edge-buttons.css`、`update-about.css`、`SourceOnboarding` 紧凑横屏头栏/底栏与 `spaceLayout.ts` 限高轨道 |
| `wide`（[`App.tsx`](../../src/app/App.tsx) / [`AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx)） | 页面容器 `clientWidth >= 600` | `medium`/`expanded` 展开折叠屏、平板与桌面窗口 | 开启 `.ios-media-grid.is-wide` 三列及以上自适应海报网格（避免 `620×720` / `680×760` 方屏仅显两列巨卡），并控制 `AboutView` 弹窗/全屏子页切换 |
| 设置主从双栏（[`Settings.tsx`](../../src/features/settings/Settings.tsx)） | 设置页容器 `clientWidth >= 760 && clientHeight > 520`（配合 `@container (min-width: 760px)`，排除 `844×390` 等旋转手机，无 `!isMobile` 限制） | 横屏平板、竖屏 iPad（`768×1024`）、展开横屏折叠屏（`760×680`、`924×650`）与宽桌面窗口 | 激活 `.ios-settings-layout.is-master-detail` 左右主从分栏，并在右侧面板直接内嵌 [`<SourceManager embedded />`](../../src/features/settings/SourceManager.tsx) 与 `<LanInterconnect embedded />`；内嵌移动端源管理保持完整的单源更多操作弹层（`<Sheet variant="dialog">`）、扫码弹层与分组/备注子视图系统返回栈 |
| 互联空间双栏（[`lan-interconnect.css`](../../src/styles/lan-interconnect.css)） | `@container lan-root (min-width: 620px)`（`@supports not` 回退视口 `min-width: 840px`） | 已连接态方屏/中大屏（`680×760`、`720×620`）、平板与桌面 | 并排呈现「互联空间｜动作坞」双栏；`viewportH <= 520` 矮横屏传入 `maxStageHeight = Math.max(0, viewportH - 168)`，按 `Math.floor((maxStageHeight - topPad - bottomPad) / 2)` 收敛圆轨外半径 `outerR`（`outerR < 90` 时返回 `null` 自动退回紧凑列表） |
| 无源引导页（[`AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx) / [`SourceOnboarding.tsx`](../../src/app/startup/SourceOnboarding.tsx)） | 移动端 `@media (max-width: 519px)` 窄屏 2×2 网格；固定顶栏与流内底部语言停靠 | 窄直板机与外屏（`320×568`、`360×797`、`390×844`）、矮横屏（`844×390`）、平板与桌面窗口 | `.hg-onboarding-shell` 为全高纵向弹性容器（移动端统一承接 `--sab`），`.hg-onboarding-topbar` 固定于滚动区之外不侵入状态栏，`.hg-onboarding-body` 独立纵向滚动；移动端 `< 520px` 时 `.hg-onboarding-actions.is-mobile` 以 2×2 等宽网格排布 4 枚快捷导入按钮（≥ 44px 热区，全语言无孤立折行），`>= 520px` 与桌面保持单行右对齐；引导页底部 `<QuickLanguageBar surface="launch" docked />` 走 `.is-docked` 流内停靠，杜绝遮挡卡片且向上弹层不被裁切 |

### 3. 跨平台折叠姿态与分栏模式（`data-split-mode`）

姿态引擎在全移动端（`postureEnabled = isMobile` / `!isDesktop`，覆盖 iOS、Android、非 PC HarmonyOS 及平板/iPad）按以下优先级求值；桌面端固定走 `DesktopShell` 与 `.desktop-dock-panel`。

| `data-split-mode` | 对应 `pose` | 触发条件（按匹配优先级） | 舞台与面板几何 | 平台适用边界（不变量 14） |
| --- | --- | --- | --- | --- |
| `seated` | `inner-seated` | 原生横向折痕 `division.axis === "horizontal"`，或无 `division` 时命中 `vertical-viewport-segments: 2`、`native.foldAxis === "horizontal"`，或 `!hasHorizSegments && devicePosture === "folded" && h > w`（含上下翻盖小折叠与横向半折悬停） | 上半屏纯视频舞台（`--duo-top-h`）+ 折痕避让（`--duo-hinge-gap`）+ 下半屏深色 [`DuoSeatedDeck`](../../src/features/feed/DuoSeatedDeck.tsx)；仅在 `DuoSeatedDeck` 实际挂载时隐藏移动底栏 | iOS、Android、HarmonyOS 全移动端共享；`barEdge` 恒为 `"bottom"` |
| `side-half` | `inner-book` | 原生纵向折痕 `division.axis === "vertical"`，或无 `division` 时命中 `horizontal-viewport-segments: 2`、`native.foldAxis === "vertical"`，或 `devicePosture === "folded" && w >= 560 && w >= h` | 书本半折左右 `1/2 + 1/2`：左半屏视频舞台，右半屏停靠面板或弹层，中间留出 `--duo-hinge-gap` 物理折痕间隙 | iOS、Android、HarmonyOS 全移动端共享 |
| `none`（iOS Duo 分屏子窗） | `outer-port` / `outer-land` | `allowIosSideBar && sideEdge && hasSplitBounds`（先于展开内屏几何判定，确保 `winW < 0.85 * screenW` 分屏子窗不误入内屏分栏） | 单栏常规舞台，嵌入对应侧边悬浮竖栏 | **仅限 iOS Duo**（排除 iPad、Android 与 HarmonyOS） |
| `side-third` | `inner-open` | `sizeClass !== "compact" && w >= 680 && w >= h`（大折叠展开横置、三折屏、横屏平板/iPad） | 左 `~2/3` 视频舞台（`.player-root[data-duo-docked="true"]`）+ 右 `~1/3` 侧停面板 `.duo-dock-panel`（`--duo-panel-w: clamp(280px, 36%, 390px)`），播放不断流 | iOS、Android、HarmonyOS 与 iPad 全移动端共享 |
| `none`（展开竖屏 / 外屏 / 常规） | `inner-port` / `outer-port` / `outer-land` / `off` | `sizeClass !== "compact" && (h > w \|\| w < 680)` 为 `inner-port`；`allowIosSideBar` 命中 Duo 外屏比例为 `outer-*`；其余直板机与桌面为 `off` | 单栏全宽舞台；`inner-port`（如 `680×760`、`768×1024`）不侧停常驻栏，打开详情/选集/评论时走右侧抽屉 | `inner-port` 全移动端共享；`outer-*` 与竖向状态栏仅限 `allowIosSideBar` |

> **全平台共享分栏 vs iOS 27 专属侧边状态栏边界**：`allowIosSideBar = (Boolean(native) || isIos || isIosUa) && !isIpadLike()`。在真实 Android、HarmonyOS 与 iPad 上 `allowIosSideBar === false`，`barEdge` **永远为 `"bottom"`**，绝不在阔折叠（如 `460×736`）、Android/鸿蒙折叠屏或 iPad 分屏上渲染虚拟侧边竖向导航栏或叠加 `74px`/`78px` 右侧状态带留白；所有 iOS 27 竖栏与侧边安全带样式在 [`ios-duo.css`](../../src/styles/ios-duo.css) 中严格限定于 `html[data-ios-duo-bar-edge="right"|"left"]`（及 `outer-land`）。

### 4. 弹层自适应形态矩阵（`<Sheet variant>` + `data-sheet-mode`）

`<Sheet>` 在 `.ios-overlay-sheet` 上渲染 `data-sheet-variant="companion" | "dialog"`（当 `z` 含 `feed-panel-overlay`、`playback-settings-overlay` 或 `content-preference-overlay` 时自动推断为 `"companion"`，其余独立弹层默认为 `"dialog"`），完全由 CSS 按根属性切换几何形态，**旋转或折叠开合全程零 JSX 卸载、不丢焦点与输入草稿**。

| `<Sheet variant>` | 承载业务弹层 | `compact` 竖屏（`sheetMode="bottom"`） | `compact` 横屏 / `.fs-landscape` | `medium`（方屏折叠 / 竖屏平板） | `expanded`（宽折叠 / 横屏平板 / 桌面） | `side-half`（书本半折） |
| --- | --- | --- | --- | --- | --- | --- |
| `companion` | 未停靠于 `.duo-dock-panel` 时的 Feed「详情 / 选集 / 评论 / 图文」、「更多」（`PlaybackSettingsPanel`）、图文页移动评论、标签长按屏蔽菜单、播放接力（`LanHandoffModal`） | 底部上滑弹层（`72–80dvh`，显示顶部抓手，允许顶拉下滑关闭 `allowPullDownClose=true`） | 右侧全高抽屉（`width: min(380px, 56%)`，隐藏抓手，`allowPullDownClose=false`） | 右侧全高抽屉（`width: min(380px, 56%)`，`height: 100%`，圆角 `28px 0 0 28px`，不遮中心画面） | 右侧全高抽屉（已由 `side-third` 停靠入 `.duo-dock-panel` 的详情/选集/评论除外；`LanHandoffModal` 居中模态） | 停靠折痕右侧半屏抽屉，避开 `--duo-hinge-gap` |
| `dialog` | 登录（`LoginModal`）、局域网互联及子表（`LanInterconnect` / `LanFallbackSheet` / `LanPeerMenu`）、线路选择（`LinePicker`）、代理设置（`ProxySettings`）、视频源管理/快切/选择（`SourceManager` / `SourceQuickSwitcher` / `SourceSelect`）、应用更新（`UpdateDialog`）、「我的」收藏筛选 | 底部上滑弹层（输入类弹层启用 `avoidNativeKeyboard` 避让软键盘） | 安全区内紧凑底部弹层 | **原地 CSS 升级居中模态框**（隐藏抓手，`max-width: var(--sheet-modal-w, 520px)`，源管理/互联空间 `760px`，`max-height: min(720px, 100%)` 严格受 `.ios-overlay` 顶部/底部安全区与软键盘内边距约束） | **原地 CSS 升级居中模态框**（与 `Modal` 视觉一致，保持同一 `<Sheet>` 实例不卸载） | 停靠折痕右侧半屏面板，避开 `--duo-hinge-gap` |

### 5. 根节点属性与 CSS 变量速查字典

| 属性 / CSS 变量 | 作用域与挂载条件 | 取值范围 / 计算公式 | 写入方与清理规则 |
| --- | --- | --- | --- |
| `data-aspect-tier` | 标准版 `<html>` 常驻（非 TV） | `"tall" \| "standard" \| "wide" \| "square"` | `installViewportLayoutRootSync` / `useViewportRootSync`；IME 缩高期间冻结 |
| `data-size-class` | 标准版 `<html>` 常驻（非 TV） | `"compact" \| "medium" \| "expanded"` | 同上；按 `Math.min(w, h) < 560` 锁定手机横竖屏为 `compact` |
| `data-split-mode` | 标准版 `<html>` 常驻（非 TV） | `"none" \| "side-third" \| "side-half" \| "seated"` | 同上；驱动跨端 `.duo-dock-panel`、`.duo-seated-deck` 与折痕避让 |
| `data-sheet-mode` | 标准版 `<html>` 常驻（非 TV） | `"bottom" \| "side-drawer" \| "modal"` | 同上；与 `[data-sheet-variant]` 组合驱动弹层形态 |
| `data-short-landscape` | 标准版 `<html>` 条件挂载 | 满足 `w > h && h <= 520 && splitMode === "none"` 时为 `"true"`，否则移除属性 | 同上；统一矮横屏导航、浮钮与互联轨道压缩 |
| `data-page-hidden` | 标准版 `<html>` 条件挂载 | `document.hidden === true` 时为 `"true"`，回到前台时移除属性 | [`src/app/App.tsx`](../../src/app/App.tsx) 统一监听 `visibilitychange`；驱动 CSS 暂停隐藏态、覆盖层与 `.ios-tab-pane-warm` 内的全部无限动画 |
| `data-ios-duo-pose` | `postureEnabled && layout.active` 时挂载于 `<html>` | `"outer-port" \| "outer-land" \| "inner-open" \| "inner-book" \| "inner-port" \| "inner-seated"` | `useViewportRootSync`；未激活（如 `390×844` 直板机或桌面端）时彻底 `delete` |
| `data-ios-duo-bar-edge` | `postureEnabled && layout.active` 时挂载于 `<html>` | `"right" \| "left" \| "bottom"`（`"right" \| "left"` 仅在 `allowIosSideBar` 下产生） | 同上；Android / HarmonyOS / iPad 恒为 `"bottom"`，未激活时 `delete` |
| `data-ios-duo-split` | `postureEnabled && layout.active` 时挂载于 `<html>` | `"none" \| "side-third" \| "side-half" \| "seated"` | 与 `data-split-mode` 同步的兼容别名，供既有测试与选择器读取 |
| `--duo-panel-w` | `postureEnabled && layout.active` 时写入 `<html>` | `side-third` 为 `clamp(280px, 36%, 390px)`，`side-half` 为右半屏像素宽，其余 `0px` | 未激活时 `removeProperty` |
| `--duo-top-h` | `postureEnabled && layout.active` 时写入 `<html>` | `seated` 为上半屏折痕前高度（`${top}px` / `${Math.round(s0.height)}px` / `calc(50% - ${Math.round(hingeGap / 2)}px)`），其余 `layout.active` 姿态为 `100%`（CSS `var(--duo-top-h, 50%)` 兜底默认值为 `50%`） | 未激活时 `removeProperty` |
| `--duo-hinge-gap` | `postureEnabled && layout.active` 时写入 `<html>` | 物理折痕宽度 `${hingeGap}px`（展开无折痕为 `0px`） | 未激活时 `removeProperty` |
| `--duo-bar-clearance` | `postureEnabled && layout.active` 时写入 `<html>` | `barEdge` 为 `"left" \| "right"` 时 `64px`，`"bottom"` 时 `0px` | 未激活时 `removeProperty` |
| `--sat` / `--sab` / `--sal` / `--sar` | `MobileShell`、`AcceptedApp`、`AboutView` 同步至根/壳容器 | `max(var(--native-sa*), env(safe-area-inset-*), minFloor)`（不支持 CSS `max()` 时回退 `var(--native-sa*, minFloor)`） | 组件卸载时移除；右侧面板停靠时 `.feed-left-stage` 局部设 `--feed-sar: 0px` 防止舞台控件双倍扣除 `--sar` |
| `--native-sat` / `--native-sab` / `--native-sal` / `--native-sar` | 原生桥接写入 `:root` | Android `MainActivity` 系统栏像素边距，或 iOS `window.__HG_IOS_DUO__` 原生边距 | `viewportLayout.ts` 严格以 `ownedNativeSafeAreaVars` 仅清理自写项，绝不误删 Android 原生注入的 `--native-sa*`（另有 Android `--native-ime-overlap` 供键盘避让读取） |

## 主运行时路径

1. **启动门前置同步（零闪烁）**：标准版入口 [`src/main.tsx`](../../src/main.tsx) 调用 [`initRuntimeDiagnostics()`](../../src/shared/diagnostics/runtimeDiagnostics.ts) 时（`!isTv`），立即执行 `installViewportLayoutRootSync()` 在 `document.documentElement` 写入首批 `data-aspect-tier`、`data-size-class`、`data-split-mode`、`data-sheet-mode` 与 `data-short-landscape`，并在 `isMobile && !isTv` 设备上通过 `ensureIosDuoStyles()` 注入构建产物 `ios-duo-*.css`。因此协议门 [`UsageAgreement`](../../src/shared/ui/UsageAgreement.tsx)、无源引导页 [`SourceOnboarding`](../../src/app/startup/SourceOnboarding.tsx) 与未配源设置页在挂载首帧即可命中正确的比例与尺寸规则。
2. **单例外部存储与双快照隔离**：[`viewportLayout.ts`](../../src/shared/lib/viewportLayout.ts) 维护纯净无副作用的 `useSyncExternalStore` 快照（`cachedPostureLayout` 与 `cachedPlainLayout` 分离），统一监听 `window.resize`、`orientationchange`、`focusout`（释放 IME 缩高冻结）、`visualViewport.resize`、Viewport Segments 媒体查询、`navigator.devicePosture` 以及 iOS 原生指标事件 `hg:ios-duo-metrics`。局部探测调用 `useIosDuoLayout(false)` 返回静态 `OFF_DUO_LAYOUT`，不污染主壳已激活的姿态快照与 `--native-sa*`。
3. **主壳与页面容器联动**：进入 [`App.tsx`](../../src/app/App.tsx) 后，`AppBody` 调用 `useViewportLayout(isMobile)` 与 `useViewportRootSync(duo, isMobile)` 持续同步根属性；页面容器 `ResizeObserver` 按 `clientWidth >= 600` 计算 `wide`、按 `w > h && h <= 520 && duo.splitMode === "none"` 计算 `shortLandscape`。设置页 [`Settings.tsx`](../../src/features/settings/Settings.tsx) 独立通过 `pageRef` `ResizeObserver` 按 `clientWidth >= 760 && clientHeight > 520` 在全平台切换主从双栏与手风琴模式。
4. **播放舞台、侧停面板与全屏旋转门控**：[`Feed.tsx`](../../src/features/feed/Feed.tsx) 与 [`FeedPlayerShellChrome.tsx`](../../src/features/feed/FeedPlayerShellChrome.tsx) 在非桌面端统一订阅 `useViewportLayout(!isDesktop)`。当 `splitMode` 为 `"side-third"` 或 `"side-half"` 时，点开「详情 / 选集 / 评论 / 图文」直接在右侧滑出 `.duo-dock-panel`，左侧视频舞台收缩至 `calc(100% - var(--duo-panel-w) - var(--duo-hinge-gap))` 保持连续播放；当 `splitMode === "seated"` 时挂载下半屏 [`DuoSeatedDeck`](../../src/features/feed/DuoSeatedDeck.tsx)；其余单栏姿态下由 `useSideDrawer = landscapeStage || duo.sheetMode !== "bottom"` 决定伴随 `<Sheet variant="companion">` 采用底部弹层或右侧抽屉。[`useFeedViewport.ts`](../../src/features/feed/useFeedViewport.ts) 在视口变化时先执行折叠态迁移（内屏合回外屏自动 `setFs(false)` 并收起停靠面板），再以 `isAutoFullscreenSlab(w, h, nextDuo.splitMode)` 门控自动横屏全屏。

## 单点修改指南

后续维护视口阈值、新增弹层或适配新屏幕形态时，严格按以下 4 条单点规则修改，无需跨业务组件搜寻硬编码：

1. **调整比例或尺寸阈值只改一处**：所有长宽比分界（`1.38`、`1.68`、`2.05`）、短边尺寸级（`560`、`840`）、矮横屏高度（`520`）与自动全屏判据统一收敛在 [`src/shared/lib/viewportLayout.ts`](../../src/shared/lib/viewportLayout.ts) 顶部常量与 `resolveViewportLayout` / `isAutoFullscreenSlab` 中。修改该文件后，`<html>` 根属性与 [`iosDuo.ts`](../../src/shared/lib/iosDuo.ts) 兼容门面自动全局生效；禁止在单个页面或 CSS 中硬编码新的视口宽高比阈值。
2. **新增弹层按语义选择 `<Sheet variant>`，禁止条件切换组件树**：在 [`src/shared/ui/ios/overlays.tsx`](../../src/shared/ui/ios/overlays.tsx) 上，凡需要边看视频/正文边操作的伴随面板一律声明 `<Sheet variant="companion">`（窄竖屏底栏弹出，方屏/平板/横屏自动变为右侧抽屉）；凡独立表单、配置或确认流程使用默认的 `<Sheet variant="dialog">`（窄竖屏底栏弹出，`medium`/`expanded` 原地 CSS 升级居中模态框，宽内容弹层可通过 `--sheet-modal-w` 指定最大宽度）。**严禁在 JSX 中写 `isWide ? <Modal> : <Sheet>`**，否则折叠屏开合或平板旋转时会卸载子树，导致输入框失焦、已填草稿丢失与异步请求中断；自带内部滚动容器的弹层根节点必须标记 `data-sheet-body=""`。
3. **新增多形态样式统一用 `html[data-*]`，兼顾旧内核与无模糊护栏**：
   - 跨端比例、尺寸级与弹层样式写入 [`src/styles/viewport-layout.css`](../../src/styles/viewport-layout.css)（`@layer components`）；折叠分栏与侧栏姿态写入 [`src/styles/ios-duo.css`](../../src/styles/ios-duo.css)（iOS 27 竖向系统栏偏移必须锁在 `html[data-ios-duo-bar-edge="right"|"left"]` 下）。
   - **禁止裸写 `@media (aspect-ratio <= ...)` 等 Media Queries Level 4 范围语法**，一律使用 JS 同步的 CSS2 属性选择器（如 `html[data-aspect-tier="square"]`、`html[data-size-class="medium"]`），确保标准版最低基线 Chromium 66 / Safari 13 100% 识别。
   - 新增依赖 `min()`/`max()`/`clamp()` 或 `100dvh` 的关键容器宽高规则时，同步在 [`src/styles/legacy-webview.css`](../../src/styles/legacy-webview.css) 的 `@supports not` 块内补齐纯 CSS2.1 逗号选择器回退（在 `legacy-webview.css` 内不使用 `:is()` 或多参数 `:not()`）。
   - 凡压在硬件 `<video>` 上的播控浮层、提示条与弹层（`.player-root`、`.post-player`、`.desktop-context-header > button`、`.player-speed-menu`、`.desktop-seek-preview`、`.post-player-seek-pill`、`.ios-toast-host` 与桌面/视频上层 `.ios-dialog`），全平台一律关闭 `backdrop-filter` 并改用高对比度半透明实底表面，避免 Windows WebView2 / macOS WKWebView 每帧视频回读并保住硬件叠加层直出；`.player-root.is-idle` 同步在淡出完成后置 `visibility: hidden`（同时为 `.desktop-seek.is-seekable` 保留 `visibility: visible` 命中热区），播控图标不叠加逐个 SVG `filter: drop-shadow`。iOS 同步在回顶按钮、快捷语言浮岛与筛选/排序菜单上停用滚动区 `backdrop-filter`（保留非视频页底栏液态玻璃）；未分层业务 CSS 不得单独覆写 `.ios-dialog` 的 `background`。
   - 覆盖态页面与隐藏态动画护栏：[`Settings.tsx`](../../src/features/settings/Settings.tsx) 与 [`ScrollEdgeButtons.tsx`](../../src/shared/ui/ScrollEdgeButtons.tsx) 统一消费 [`PageCoveredContext`](../../src/shared/model/pageVisibility.ts)，在被上层栈页遮盖时暂停 `useHistory` 订阅、内嵌 `LanInterconnect`/`SourceManager` 活跃态及滚动观察器；Android MD3 `<Loader>`（[`effects.tsx`](../../src/shared/ui/ios/effects.tsx)、[`md3-feedback.css`](../../src/styles/md3-feedback.css)）使用双半圆裁剪纯 `transform: rotate(...)` 合成器动画替代主线程 `stroke-dasharray`/`stroke-dashoffset`；所有无限 CSS 动画在 `html[data-page-hidden="true"]`、`.ios-layer-hidden`、`.ios-tab-pane-hidden`、`.ios-tab-pane-warm`、`[hidden]`、`[inert]` 与 `html.native-pip` 下统一置 `animation-play-state: paused`，骨架屏卡片通过 `observeShimmer` 暂停离屏微光。
4. **为什么近方屏展开与平板旋转不自动进入手机横屏全屏（`isAutoFullscreenSlab`）**：大折叠内屏展开（如 `760×680`，`w > h` 但 `ratio = 1.12 <= 1.38` 且 `short = 680 >= 560`）或平板横置（`1024×768`）虽然满足 `w > h` 与 `(orientation: landscape)`，但并非手持手机横握观影。`useFeedViewport.ts` 通过 `isAutoFullscreenSlab(w, h, splitMode)`（要求 `splitMode === "none" && Math.min(w, h) < 560 && Math.max(w, h) / Math.min(w, h) > 1.38`）统一守卫 `onViewportChange` 与 `coalescedMediaFlip`：仅直板/阔折叠手机横竖翻转才自动进退沉浸全屏；近方屏、大屏与分栏姿态旋转时保留当前浏览/侧停布局且不误退用户手动开启的全屏，而点击画面「全屏」按钮（`enterFs`）在所有形态设备上始终可用。

## 失败与降级行为

- **缺少 Viewport Segments / Device Posture API 的 WebView**：`readViewportSegments()`、`readDevicePosture()` 与 `matchMediaSafe()` 均以 `try/catch` 兜底；不支持分段或姿态接口的系统（如旧版 Android WebView、iOS < 27、桌面浏览器）自动回退到基于物理宽高、`sizeClass` 与 `aspectTier` 的纯几何分级，`side-third` 展开分栏、方屏右侧抽屉与 `dialog` 居中模态升级依然完整生效。
- **输入法弹出与窗口抖动**：焦点在可编辑控件内且宽度未变、高度缩小时冻结分档属性；旋转与折叠开合期间 `useFeedViewport` 短暂挂载 `data-orient-transition` 暂停列表 `scroll-snap` 与面板过渡，并在 `useLayoutEffect` 绘制前重锚 `scrollTop`，防止切到别的视频或面板闪烁。
- **原生安全区隔离**：当 `window.__HG_IOS_DUO__` 未注入（如 Android、HarmonyOS、桌面端）时，`viewportLayout.ts` 的 `ownedNativeSafeAreaVars` 为空集，组件清理或姿态切回 `off` 时绝不触碰 Android `MainActivity` 注入的 `--native-sat/sab/sal/sar` 与 `--native-ime-overlap`。
- **桌面端与 TV 版零回归隔离**：桌面端 `isMobile === false` 不加载 `ios-duo.css`，播放页继续使用 `.desktop-dock-panel`；Android TV 版构建不导入 `src/index.css`、`viewport-layout.css` 或启动根属性同步，遥控器焦点与 `chrome60` IIFE 产物不受影响。

## 验证命令

```sh
pnpm build
pnpm check:i18n
node scripts/check-size-budgets.mjs
node scripts/check-doc-links.mjs
node scripts/check-shell-purity.mjs
node scripts/test-duo-layout.mjs
node scripts/test-mobile-orientation.mjs
node tests/test-home-controls.mjs
node scripts/test-ui-feedback.mjs
node scripts/test-ui-resilience.mjs
node scripts/test-network-settings.mjs
```

`test-duo-layout.mjs` 验证 `390×844` 直板机属性清理、坐姿半折 `DuoSeatedDeck` 底栏门控/图文详情/相关推荐、外屏横竖屏与 `inner-open`/`inner-book`/Split View 几何契约；`test-mobile-orientation.mjs` 验证 `:root` `--native-sa*` 安全区归属保护、内屏合盖回外屏自动退出全屏与清空面板、`1024×768` 内嵌全屏零方向锁以及 `390×844 ↔ 844×390` 直板机自动全屏与传感器回弹抑制；`test-home-controls.mjs` 验证 `390×844` 底部弹层下滑关闭与 `844×390` 右侧抽屉（`width <= 381px`）几何；`test-ui-feedback.mjs`、`test-ui-resilience.mjs` 与 `test-network-settings.mjs` 覆盖多视口 `.ios-page` 对称留白、控件韧性与设置弹层交互。浏览器脚本使用模拟视口与桥接桩，折叠真机物理折痕与系统状态栏仍须以 iOS / Android / HarmonyOS 实机验收为准。
