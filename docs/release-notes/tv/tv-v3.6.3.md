# HGhubX TV tv-v3.6.3

本版面向 Android TV 独立版，重点修复「局域网互联 / 扫码互传」在 Android 11+ 电视盒子与非典型路由器网段下无法识别本机局域网 IP 的问题，同步收紧播放诊断读取与亚秒级近片尾防误连播保护，并补充脱敏诊断摘要。

## 新增与优化
1. **脱敏局域网检测诊断摘要（#584）**：开启诊断日志后记录不含 IP、MAC 或 Wi-Fi 名称的 `lan.detect` 过滤计数摘要，便于定位复杂家庭网络下的设备发现异常。

## 修复
1. **Android TV 无法枚举本机 Wi-Fi / 以太网局域网 IP（#584）**：此前在 Android 11+ 电视与盒子上受 SELinux 限制导致底层网卡枚举为空 -> 接入 Android 官方 `ConnectivityManager` 桥接，从 `LinkProperties` 提取 `Wi-Fi`/`以太网` 私网 IPv4 并跳过 `VPN`/`蜂窝`，经 Rust 侧严格复验 RFC1918 边界后供局域网发现与互传使用。
2. **非典型路由器网段（如 `192.168.8.0/24`）与虚拟网卡共存兜底失败（#584）**：此前路由兜底仅探测少量固定网关且易受已排除网卡干扰 -> 结合 `/proc/net/route` 与常用网关列表，未命中同网段时执行零发包全私网段路由表扫描，并按物理/软虚拟/硬排除分级筛选。
3. **播放器元数据就绪前读取 `seekable` 与亚秒级伪时长误连播（#583）**：共享播放器与诊断快照改为仅在 `readyState >= 1` 后读取 `seekable`，并将近片尾兜底自动切集门槛收紧至 `duration > 1s`，避免首帧误触发连续跳集。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.6.3_arm64.apk`、`HGhubX-TV_3.6.3_arm.apk`、`HGhubX-TV_3.6.3_x86_64.apk`（`com.hghubx.tv`，`versionCode=3006003`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.6.2`/`tv-v3.6.1`/`tv-v3.6.0`/`tv-v3.5.x` 直接覆盖升级，保留已导入视频源、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- [PR #584 TV CI #47978233148](https://github.com/zxsos/HGhubX/actions/runs/47978233148)、[标准版 CI #47978233277](https://github.com/zxsos/HGhubX/actions/runs/47978233277) 与 [七平台原生编译预览 #47978248391](https://github.com/zxsos/HGhubX/actions/runs/47978248391)（含 Android TV `aarch64`/`armv7`/`x86_64` 三 ABI 实编与签名）全部通过。
- [PR #583 TV CI #47975910248](https://github.com/zxsos/HGhubX/actions/runs/47975910248) 与 [PR #582 TV CI #47981051145](https://github.com/zxsos/HGhubX/actions/runs/47981051145) 全部通过。
