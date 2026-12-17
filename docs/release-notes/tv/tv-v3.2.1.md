# HGhubX TV tv-v3.2.1

HGhubX TV 3.2.1 维护更新（`com.hghubx.tv`）：新增 TV 端 OLED 防烧屏保护与「使用系统字体」开关，遥控器设置直达控制。

## 新增与优化
1. **OLED 防烧屏保护（#343）**：在 TV「设置 → 播放偏好」新增「OLED 防烧屏」开关（默认关闭），支持静态界面 `±2px` 微像素位移，并仅在无活跃在播视频且无操作 2 分钟后渐入纯黑暗屏遮罩（正常播放期间绝不黑屏），按遥控器任意键即刻唤醒。
2. **使用系统字体开关（#345）**：在 TV「设置 → 画面边距」新增「使用系统字体」开关（默认关闭），开启后首帧切换至系统默认字体栈（`system-ui`），停用内置具名字体回退链。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.2.1_arm64.apk`、`HGhubX-TV_3.2.1_arm.apk`、`HGhubX-TV_3.2.1_x86_64.apk`（`com.hghubx.tv`，`versionCode=3002001`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.0.0`–`tv-v3.2.0` 直接覆盖安装，保留已导入视频源、本机片库、观看记录、启动 PIN 与偏好设置。

## 致谢
- 感谢 @zxsos 对 TV 大屏防烧屏与字体体验的迭代。

## 验证
- 本地通过 `make check`、`make test-tv`（`3.2.1` / `versionCode=3002001`）与 `node scripts/test-tv-remote.mjs`（`14/14`）；GitHub Actions `TV Release` 工作流执行全 ABI 签名构建与发布。
