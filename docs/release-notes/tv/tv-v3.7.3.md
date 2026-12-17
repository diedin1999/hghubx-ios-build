# HGhubX TV tv-v3.7.3

本版面向 Android TV 独立版，新增本地视频源备注名、动态多档画质与多轨内联 HLS 子清单、按视频源独立记忆线路及 `host.fetch` 二进制请求体支持，同时补齐旧版系统 WebView 点击切页闪退修复、渲染进程崩溃/OOM 自动恢复与流式媒体代理缓冲优化（标准版同步发布 `v3.7.3`）。

## 新增与优化
1. **本地视频源备注名且升级与局域网同步自动保留（#646）**：在「设置 → 视频源」中新增「备注名」遥控器键盘编辑弹窗（上限 40 字，可恢复原名），TV 顶栏、源列表与切源弹层统一按备注名展示并保留原名辅助显示，同 ID 更新升级自动保留且兼容局域网互联同步。
2. **支持源声明动态多档画质与多轨内联 HLS 子清单（#644）**：TV 播放器同步接入 `PlayInfo.qualities[]` 动态画质与多码率 HLS 平滑切换，不可播档位自动按代次安全回退，完整向后兼容旧源。
3. **按视频源独立记忆线路与 `host.fetch` 二进制请求体（#642、#634）**：底层 `line.json` 升级至 v3 按视频源分别持久化所选线路与自定义镜像；源插件运行时新增 `bodyB64` 支持二进制加密 POST 源。

## 修复
1. **Android 旧版 WebView 点击切页闪退与渲染进程恢复防线（#614、#647）**：TV 旧版 CSS 轨剔除可能触发 Chromium 85–110 Blink `DisplayLock` `SIGTRAP` 崩溃的 `content-visibility: hidden/auto` 与 `contain-intrinsic-*`，并在 Android 构建期为 `RustWebViewClient.kt` 覆写 `onRenderProcessGone()` 配合 `WryActivity` 自动安全重建 `RustWebView`（附防死循环熔断）。
2. **流式媒体代理防 `403` 与近期范围窗口缓存（#644、#645）**：同步底层 `media_range` 在禁 `HEAD` / 受限 `Range` CDN 下的 2 MiB 有界分块流式回退与有界滑动窗口缓存优化，并按容差去重 `<video>.playbackRate` 写入。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.7.3_arm64.apk`、`HGhubX-TV_3.7.3_arm.apk`、`HGhubX-TV_3.7.3_x86_64.apk`（`com.hghubx.tv`，`versionCode=3007003`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.7.x`/`tv-v3.6.x` 直接覆盖升级，保留已导入视频源、备注名与置顶排序、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos、@makisekurisu-jp。
- 感谢问题反馈者 `blmulang`（#614）。

## 验证
- 主线合入全部 PR（#634、#642、#644、#645、#646、#647）后 CI 全绿：[TV CI #48526037420](https://github.com/zxsos/HGhubX/actions/runs/48526037420)、[标准版 CI #48526037437](https://github.com/zxsos/HGhubX/actions/runs/48526037437)、[Publish i18n Packs #48525875518](https://github.com/zxsos/HGhubX/actions/runs/48525875518)。
- 发布前本地版本与门禁核验：`node scripts/check-version-sync.mjs --target all`、`node scripts/check-doc-links.mjs`、`node scripts/check-shell-purity.mjs`、`node scripts/check-i18n.mjs`、`node scripts/check-size-budgets.mjs` 全部退出 `0`。
