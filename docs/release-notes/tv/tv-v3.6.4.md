# HGhubX TV tv-v3.6.4

本版面向 Android TV 独立版，重点优化视频起播流畅度并消除起播二次转圈与续播重拉首片，修复自定义路由器非 RFC1918 内网段的局域网互联识别，并同步扩充视频源插件加密、并发请求与媒体解包通用能力。

## 新增与优化
1. **视频源插件 `host.crypto` 扩充与并发 `host.fetchAsync`（#592）**：扩展 AES-128/192/256（CBC/ECB/CTR/GCM）、MD5/SHA-1/SHA-384/SHA-512 及 HMAC、PBKDF2/HKDF、有界 gzip/zlib/raw deflate 编解码与二进制安全工具，并新增单调用最多 8 路并发的 `host.fetchAsync`。
2. **媒体层封面解密、伪装分片解包与内联 HLS 支持（#593）**：封面解密 `imageDecrypt` 扩展支持 AES-128/256 CBC/ECB、`xor`、去头与魔数扫描及受控 `/img` 防盗链头；`hlsUnwrap` 支持固定去头与 MPEG-TS `0x47` 同步扫描；支持安全 `Origin` 头与纯内存内联 HLS 清单及密钥，保持旧版插件签名完全兼容。
3. **底层网络依赖统一至 `reqwest 0.13`（#590）**：移除双版本冗余依赖，保持预配置 `rustls(ring)` + `webpki-roots` 证书校验，规避 Android 平台校验器初始化风险。

## 修复
1. **播放起播二次转圈、续播/跳过片头中断首片与多码率预热脱靶（#594）**：此前起播与 TV 续播恢复提前清除加载态并二次触发 `hls.startLoad` 中断首片重拉，多码率切集错过预热档位 -> 保持 `onPlay`/`onPlaying` 语义分离、保护在途首片不被重复中断、修复视口分辨率首帧封顶与会话带宽延续，并补全 Rust `PL_CACHE` 命中与单子表主清单预热。
2. **非 RFC1918 自定义路由器内网段被「局域网互联」丢弃（#588）**：此前仅放行 RFC1918 三段导致 `192.0.0.0/24` 等家庭路由器内网段无法识别 -> 改按网卡拓扑、网关与真实子网掩码动态识别并按活跃直连子网校验对端，继续拦截无关公网地址。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.6.4_arm64.apk`、`HGhubX-TV_3.6.4_arm.apk`、`HGhubX-TV_3.6.4_x86_64.apk`（`com.hghubx.tv`，`versionCode=3006004`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.6.3`/`tv-v3.6.2`/`tv-v3.6.1`/`tv-v3.6.0`/`tv-v3.5.x` 直接覆盖升级，保留已导入视频源、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- `main` 合入后全量推送检查：[TV CI #48035365665](https://github.com/zxsos/HGhubX/actions/runs/48035365665) 与 [标准版 CI #48035365692](https://github.com/zxsos/HGhubX/actions/runs/48035365692) 全部通过。
- 各单目标 PR TV CI 记录：[PR #594 TV CI #48034774248](https://github.com/zxsos/HGhubX/actions/runs/48034774248)、[PR #593 TV CI #48033835222](https://github.com/zxsos/HGhubX/actions/runs/48033835222)、[PR #592 TV CI #48033060821](https://github.com/zxsos/HGhubX/actions/runs/48033060821)、[PR #590 TV CI #48025607467](https://github.com/zxsos/HGhubX/actions/runs/48025607467)、[PR #588 TV CI #48021073015](https://github.com/zxsos/HGhubX/actions/runs/48021073015)。
