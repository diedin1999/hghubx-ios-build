# HGhubX TV tv-v3.7.1

本版面向 Android TV 独立版，新增视频源置顶与跨端同步、可选的 VOD HLS 插播广告过滤，正式兼容 Android 7.1（API 25）与系统 WebView 52 老旧盒子设备，并修复同 ID 视频源覆盖更新后首页无法播放及全端 CENC 媒体边界窗口隐患。

## 新增与优化
1. **视频源置顶与跨端局域网同步（#622）**：在「设置 → 视频源」支持为常用视频源设置置顶/取消置顶，置顶源始终排在列表前列，并通过局域网互传与标准版双向同步置顶状态。
2. **可选的 VOD HLS 插播广告过滤（#596）**：在「设置 → 播放」新增「过滤 HLS 插播广告」开关（默认关闭），开启后自动剔除点播 HLS 清单中的短时插播广告段，保留加密 IV 连续性且不影响直播流与主清单。
3. **支持 Android 7.1 与系统 WebView 52 设备（#562）**：TV 打包构建目标下探至 `chrome52` 并在 APK 构建阶段补齐 Android 7.1（API 25）缺失的 `BootstrapMethodError` 兼容类及 Tauri IPC 引导脚本降级，显著拓展老旧电视与盒子兼容性。

## 修复
1. **同 ID 视频源更新或覆盖导入后首页无法播放（#621）**：此前同 ID 覆盖更新视频源后首页残留旧片源缓存，需卸载重装才恢复 -> 将安装修订纳入源作用域，更新/覆盖/回滚后自动清理旧首页与播放缓存。
2. **CENC 加密 MP4 媒体边界窗口隐患（#627）**：放宽 `cbc1`/`cbcs` 2 MiB 分块跨帧边界的样本对齐窗口上限至 6 MiB（避免回退整包下载超时），并修复小范围首探被误判为非 MP4 永久缓存透传的问题。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.7.1_arm64.apk`、`HGhubX-TV_3.7.1_arm.apk`、`HGhubX-TV_3.7.1_x86_64.apk`（`com.hghubx.tv`，`versionCode=3007001`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.7.0`/`tv-v3.6.x` 直接覆盖升级，保留已导入视频源、置顶排序、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos、@zhujinrun、@mclhm8182。

## 验证
- PR #627 11/11 CI 全绿（含 TV 构建与遥控验收及 3 组新增 Rust CENC/流式单测）：[TV CI #48311553495](https://github.com/zxsos/HGhubX/actions/runs/48311553495)、[标准版 CI #48311553489](https://github.com/zxsos/HGhubX/actions/runs/48311553489)。
- 阶段主线校验记录：[TV CI #48278248724](https://github.com/zxsos/HGhubX/actions/runs/48278248724)、[标准版 CI #48278248815](https://github.com/zxsos/HGhubX/actions/runs/48278248815)。
- 发布前本地版本与门禁核验：`node scripts/check-version-sync.mjs --target all`、`node scripts/check-doc-links.mjs`、`node scripts/check-shell-purity.mjs`、`node scripts/check-i18n.mjs`、`node scripts/check-size-budgets.mjs` 全部退出 `0`。
