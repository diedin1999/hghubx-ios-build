# HGhubX TV tv-v3.5.2

本版面向 Android TV 独立版，同步合入视频源插件异步执行与子域通配符、媒体层 PNG 自定义 chunk 封装 HLS 解包、千源自动分片短链与深链导入旋转进度、大包导入性能优化、按视频源隔离会话及官方语言包 Ed25519 验签。

## 新增与优化
1. **视频源插件异步执行、子域通配符、安全播放头与自定义排序（#506、#517）**：QuickJS 沙箱支持 `async`/`Promise` 方法与严格 `https://*.<domain>.<tld>` 通配符，支持白名单 `Referer`/`User-Agent` 播放请求头与源声明的片库排序方式。
2. **媒体层支持 PNG 自定义 chunk 封装 HLS 解包与直通流式代理（#492、#530、#536）**：支持声明式 `manifest.media.hlsUnwrap`（`png-chunk`）在本地媒体层直接解包 m3u8 清单与分片播放并记录脱敏诊断魔数；优化动态视频时长同步与直链流式代理。
3. **千源短链自动分片、深链导入进度与大包导入提速（#502、#510、#534）**：支持导入高达 2 MiB 单源、20 MiB 源包与最多 1000 源的 `shz.al` 自动分片嵌套短链；电视端深链导入时展示旋转加载与阶段进度条，底层并行校验与锁外写盘大幅缩短大包导入耗时。
4. **按视频源隔离账号会话与官方语言包验签（#529、#533、#538）**：底层会话按视频源分槽隔离，多源切换或移除互不干扰；内置官方 `i18n-packs` 通道 Ed25519 公钥 `k1`，拉取与更新语言包时强制验签防回滚。

## 修复
1. **外部打开大体积 JSON 源包卡顿（#531）**：外部文件导入改为元数据与 ID 接力读取，避免大体积源包在跨桥轮询中拖慢或卡死界面。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.5.2_arm64.apk`、`HGhubX-TV_3.5.2_arm.apk`、`HGhubX-TV_3.5.2_x86_64.apk`（`com.hghubx.tv`，`versionCode=3005002`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.5.1`/`tv-v3.5.0`/`tv-v3.4.x` 直接覆盖升级，保留已导入视频源、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos、@makisekurisu-jp；感谢问题反馈者 `fengxi555`。

## 验证
- [TV CI #47734038366](https://github.com/zxsos/HGhubX/actions/runs/47734038366)：TV 构建、`test-tv-remote` 与 `test-tv-fixes` 全部通过。
- [标准版 CI #47734038429](https://github.com/zxsos/HGhubX/actions/runs/47734038429)：共享 Rust 核心、前端构建、浏览器 smoke 与播放回归全部通过。
