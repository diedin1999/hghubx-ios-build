# HGhubX TV tv-v3.5.1

本版面向 Android TV 独立版，重点修复遥控器选中各类圆角/胶囊按键与海报卡时外框边角露出或不贴合的问题，并同步合入检查更新限流回退与视频源通用 Cookie 鉴权支持。

## 新增与优化
1. **视频源沙箱通用 Cookie、手动重定向与业务错误直通（#481）**：为视频源插件的 `host.fetch` 提供受同源业务域隔离约束的 Cookie 收发与 `redirect: "manual"`，并支持将上游业务提示原样展示，适配依赖 Cookie 会话的视频源插件。
2. **检查更新 GitHub API 限流回退（#480）**：在「设置 → 关于」检查更新遇到 GitHub API 403/429 限流时，自动回退官方 `github.com` Release 资产页读取最新 TV 版本与校验信息。

## 修复
1. **遥控器选中态按键与海报卡圆角贴合（#487）**：将常规圆角按键、胶囊/圆形按键、设置项与弹窗列表、使用协议按钮、底部快捷语言浮岛以及播放器进度条/控制栏的选中外框统一改为严格跟随圆角的同心阴影方案（兼顾老旧 Android TV WebView Chrome 60～93 与高对比度模式），并将海报卡高亮框紧贴海报圆角，消除直角外框露出、双层割裂与滚动容器裁边。
2. **旧版 WebView 样式回退与网络诊断提示（#477、#479）**：完善旧版 WebView 的 CSS 兼容回退，并将网络诊断汇总中的结构化错误码翻译为可读提示。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.5.1_arm64.apk`、`HGhubX-TV_3.5.1_arm.apk`、`HGhubX-TV_3.5.1_x86_64.apk`（`com.hghubx.tv`，`versionCode=3005001`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.5.0`/`tv-v3.4.x` 直接覆盖升级，保留已导入视频源、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- [TV CI #47626572344](https://github.com/zxsos/HGhubX/actions/runs/47626572344)：TV 构建、`test-tv-remote` 与 `test-tv-fixes` 全部通过。
- [标准版 CI #47626572369](https://github.com/zxsos/HGhubX/actions/runs/47626572369)：共享 Rust 核心、前端构建、浏览器 smoke 与播放回归全部通过。
