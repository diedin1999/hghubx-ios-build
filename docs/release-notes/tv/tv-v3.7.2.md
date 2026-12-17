# HGhubX TV tv-v3.7.2

本版面向 Android TV 独立版，大幅回落正式版 APK 安装包体积，并同步底层播放器换址恢复时的暂停意图与状态保持改进（标准版同步发布 `v3.7.2`）。

## 新增与优化
1. **正式版 APK 体积显著回落（#631）**：恢复 `src-tauri/Cargo.toml` 发布配置 `[profile.release]` 为 `opt-level = "z"`，撤回非纯计算网络/异步依赖的 `opt-level = 3` 覆写，仅保留 8 个纯 CPU 计算热点 crate 走 `opt-level = 3`，消除 `tv-v3.7.0` 以来约 1 MB 的包体膨胀。

## 修复
1. **播放器换址恢复时同步还原播放/暂停意图（#629）**：底层共享 `VideoSurface` 与 `useProxyPlaybackRecovery` 改为按 `streamKey` 隔离代理恢复计数，并在换 URL 恢复时同步还原用户暂停意图，避免异常续播或误耗恢复次数。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.7.2_arm64.apk`、`HGhubX-TV_3.7.2_arm.apk`、`HGhubX-TV_3.7.2_x86_64.apk`（`com.hghubx.tv`，`versionCode=3007002`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.7.x`/`tv-v3.6.x` 直接覆盖升级，保留已导入视频源、置顶排序、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- PR #631（11/11 CI 全绿）：[TV CI #48344957435](https://github.com/zxsos/HGhubX/actions/runs/48344957435)、[标准版 CI #48344957442](https://github.com/zxsos/HGhubX/actions/runs/48344957442)。
- 阶段主线校验记录：[TV CI #48342354457](https://github.com/zxsos/HGhubX/actions/runs/48342354457)、[标准版 CI #48342354479](https://github.com/zxsos/HGhubX/actions/runs/48342354479)。
- 发布前本地版本与门禁核验：`node scripts/check-version-sync.mjs --target all`、`node scripts/check-doc-links.mjs`、`node scripts/check-shell-purity.mjs`、`node scripts/check-i18n.mjs`、`node scripts/check-size-budgets.mjs` 全部退出 `0`。
