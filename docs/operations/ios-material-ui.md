# HGhubX iOS 材质界面

这套界面使用现有 React、Tailwind 和系统字体，通过 CSS 实现接近 iOS 的圆角、半透明材质、边缘高光和浮动导航。没有增加 UI 库、着色器或字体下载；它是跨平台 WebView 实现，不调用 UIKit 的原生 Liquid Glass API。

## 样式与组件

- `src/styles/ios.css`：浅色珍珠底、深色炭灰底及语义色；玻璃材质用于非视频覆盖区的导航、工具栏和弹层，内容与视频上方浮层保持实色（Android 标准版另按需独立加载 `src/styles/md3.css` / `md3-*.css` 提供原生 Material Design 3 界面风格与动态配色）。
- `src/shared/ui/ios/controls.tsx`：原生按钮、输入框、表单、分段选择和表面容器。保留标准 HTML 属性、ref 和事件行为。
- `src/shared/ui/ios/overlays.tsx`：统一 Sheet、Modal、GuideFrame，处理嵌套顺序、焦点循环/恢复、背景 inert 和返回键。
- `src/shared/ui/cards.tsx`：统一封面比例、标题、副标题、状态和观看进度。

桌面标题栏保持 44px，与 macOS 原生标题栏约束一致。移动端导航使用安全区间距；触摸控件至少 44px。已保存的主题继续优先，首次启动按系统明暗外观选择。原有本地数据迁移和环境变量兼容保持生效。

## 降级与检查

减少动态效果时关闭过渡；减少透明度、提高对比度或不支持 backdrop-filter 时，核心玻璃面板使用实色背景。界面材质与导航控件本身不依赖持续渲染的 canvas 动效（播放表面的「微光效果」与「画面增强」画布属于播放子系统，见 [playback.md](../subsystems/playback.md)）。

运行 `pnpm build`，并执行现有播放、加载、诊断复制和存储迁移回归。浏览器安装使用 `pnpm exec playwright-core install chromium`；可通过 `BROWSER_EXECUTABLE` 指定本机浏览器。报告和截图写入忽略目录 `test-results/`。

浏览器回归使用真实 App 与模拟 Tauri IPC，不能替代原生 iOS WKWebView、Android 系统返回键及 Windows/macOS 窗口的设备验收。发布前需核对这些设备上的视频合成、模糊材质和安全区。

设计参考：[Apple Human Interface Guidelines — Materials](https://developer.apple.com/design/human-interface-guidelines/materials)。

## 交互延迟与弹性动效

移动播放器的首击现在立即切换净屏；230ms 只保留为第二击识别窗口，第二击恢复首击前的界面并切换播放。页面失活、锁定和切集时清理手势计时器。

隐藏标签页与被覆盖栈页通过 `.ios-tab-pane-hidden` / `.ios-layer-hidden`（现代轨 `visibility: hidden; content-visibility: hidden; contain: strict`，旧引擎 CSS 轨 `< Chrome 111 / Safari 16.2` 自动剥离 `content-visibility: hidden/auto` 规避旧版 Blink `DisplayLock` 崩溃，详见 [build-release.md](../subsystems/build-release.md)）保留组件状态并跳过绘制与布局；全平台停用视频上方浮层与封面徽章的 `backdrop-filter` 回读。底栏选中层通过 transform 移动，避免逐帧更新 left；首页片单 ID 在内容未变化时复用，重复点击当前标签不再创建空导航栈。

按钮按下反馈 55ms；分段选择滑块（260ms）、标签页切换（160ms）和页面进入（180ms）统一采用无过冲的 `--motion-glide` 缓动，弹层保留约 150–180ms 的快速退出，减少动态效果设置关闭过渡。开关遵循墨水主题强调色 `--p-primary`（深色 `#f4f1eb`/浅色 `#191919`），保留 `role="switch"` 与 44px 触摸区域。

历史本地 IPC fixture（Chromium 开发构建、4倍 CPU 降速）记录点击到两个动画帧时间中位数 130.9→119.6ms、P95 167.4→153.2ms（原基准脚本已随测试精简移除）；另有真实 Feed 手势回归（`pnpm test:playback --scenarios gesture`）记录首击22ms，去掉了原先固定230ms的等待。实际设备、数据量和网络不同，仍需设备复核。

动效节奏参考：[yui540 motions](https://yui540.com/motions)，使用本项目自写的 CSS 与交互逻辑。
