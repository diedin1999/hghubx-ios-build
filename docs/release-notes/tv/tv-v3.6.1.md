# HGhubX TV tv-v3.6.1

本版面向 Android TV 独立版，重点修复 Android 11+ 电视盒子局域网互联误显 `127.0.0.1:17656` 与失效二维码的问题，补齐「设置 → 关于」完整发布说明滚动阅读，并同步合入多源切源防卡顿与视频源后台静默浏览器模式取页能力。

## 新增与优化
1. **视频源后台静默浏览器模式取页（#568）**：Android TV 端同步支持插件的 `manifest.network.mode: "browser"` 与 `host.browserFetch` 后台独立进程静默取页及同源 `window.fetch()` 快路径（因遥控器方向键无法可靠操作第三方网页人机验证框，按硬件限制不弹出交互窗口并给出明确提示）。
2. **多源切源防卡顿提速（#569）**：切源时即时取消旧活动源排队与在途请求、按源去重冷编译字节码并复用事件快照，减少安装多个视频源时的切源等待。

## 修复
1. **Android TV 局域网互联显示 `127.0.0.1:17656` 与失效回环二维码（#571）**：此前在 Android 11+ 电视盒子上，旧逻辑因系统隐藏网卡标志位而误删物理 `wlan0`/`eth0` 并回退显示 `127.0.0.1:17656` 及失效二维码，且点击「刷新」不会重测本机 IP -> 新增 `SIOCGIFFLAGS`/`SIOCGIFCONF`/`RTM_GETADDR` 多层物理网卡枚举并屏蔽 `/30`–`/32` VPN TUN 与虚拟接口，彻底取消非测试态 `127.0.0.1` 回退；未检测到局域网 IP 时隐藏失效二维码、保留 4 位连接码与端口、提示检查 Wi-Fi / 有线网络或暂时关闭 VPN 并提供遥控器可聚焦「刷新」按钮，网络恢复或切回前台时自动重探。
2. **TV 关于页更新日志截断且残留 Markdown 语法（#570）**：此前后端硬截断 800 字符且 TV 端仅保留前 5 条并残留链接语法 -> 放宽说明上限并在 TV 端完整清洗保留全部章节，提供遥控器上下滚动阅读区。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.6.1_arm64.apk`、`HGhubX-TV_3.6.1_arm.apk`、`HGhubX-TV_3.6.1_x86_64.apk`（`com.hghubx.tv`，`versionCode=3006001`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.6.0`/`tv-v3.5.x` 直接覆盖升级，保留已导入视频源、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- [PR #572 TV CI #47822238488](https://github.com/zxsos/HGhubX/actions/runs/47822238488) 与 [标准版 CI #47822238643](https://github.com/zxsos/HGhubX/actions/runs/47822238643)：TV 构建、`test-tv-remote`、`test-tv-fixes` 及共享 Rust 核心全部通过。
- [PR #571 TV CI #47814380032](https://github.com/zxsos/HGhubX/actions/runs/47814380032) 与 [标准版 CI #47814380035](https://github.com/zxsos/HGhubX/actions/runs/47814380035) 全量通过。
