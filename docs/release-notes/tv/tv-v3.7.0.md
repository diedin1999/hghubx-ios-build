# HGhubX TV tv-v3.7.0

本版面向 Android TV 独立版，新增适配遥控器焦点的 `hghubx://import` 深链导入预览弹窗、统一流级媒体解密管线 `PlayInfo.decrypt` 与 HTTP 源按需静默过检复用，全面优化遥控焦点导航、播放切集复用与后台降温降耗，同步升级本地媒体代理、QuickJS 运行时池与浏览器模式验证稳定性，并修复 Android TV 深链重复弹出与 `wry` 多线程拦截竞争问题。

## 新增与优化
1. **遥控器适配的 `hghubx://import` 深链导入预览弹窗（#613）**：通过深链导入视频源时，先静默拉取并完成静态清单校验与 Ed25519 验签（不执行插件初始化脚本），以适配方向键焦点的预览弹窗展示源信息、安装/更新状态、签名指纹与多源选择清单，确认后直接复用内存暂存包完成安装，避免二次请求远端地址。
2. **统一流级声明式媒体解密管线 `PlayInfo.decrypt`（#615）**：TV 本地媒体代理同步支持 `hls-key`（单条/多条目 `#EXT-X-KEY` 注入覆写）、`mp4-cenc`（`cenc`/`cens`/`cbc1`/`cbcs` 与 HLS-fMP4）及 `bytes`（解壳/解压/`xor`/`rc4`/`aes`）多步组合变换，无解密流维持零锁快路径。
3. **HTTP 源按需静默过检与凭证复用（#617）**：普通 `network.mode: "http"` 源遇到验证拦截时自动复用 TV 后台静默浏览器取页服务完成无感过检，并回写同源 Cookie 与真实 `User-Agent`（严格 TLS 指纹下自动切用浏览器快路径租约）。
4. **TV 端遥控焦点导航与页面合成提速（#600、#607）**：隔离首页焦点高亮状态，遥控移动不再触发整页货架卡片重渲染；合并滚动测量并短路无关 DOM 变更回流，将侧栏展开与高频动效迁移至 GPU 合成层，减少列表浏览与弹窗切换卡顿。
5. **播放器实例复用、降温降耗与退后台节能（#601、#602、#608）**：
   - TV 播放页在切集与切换画质期间持续复用 `<VideoSurface>`、HLS 实例与 WebGL 上下文，隔离 2 Hz 测速重渲染，恢复 `ResizeObserver` 分辨率封顶，并将代理分片与 `206` 范围响应统一 `no-store` 避免重复写盘；收紧播放期轮询频率、暂停即中止在途预读并跳过续播首两片盲拉。
   - 应用退后台时成对暂停 WebView 与 JS 定时器并自动休眠隐藏浏览器取页会话；修复局域网 UDP 发现异常空转，恢复 QuickJS `host.storage.set()` 防抖落盘与按需 GC，显著降低待机与长时间观影发热。
6. **媒体代理与 Rust 运行时热点优化（#603、#604）**：图片代理升级 16 并发 LIFO 调度优先满足当前可视区封面，大体积媒体解壳/解密卸载至阻塞线程池并加速 AES/XOR 批处理；QuickJS 热池扩容至 6 路并采用「先回复后回收」策略，统一代理快照缓存并优化热点依赖编译配置。

## 修复
1. **Android TV `hghubx://import` 深链取消后重复弹出与慢冷启动漏单（#599）**：此前 TV 端 `pendingDeepLink` 未在消费后清空，取消后会被定时器重新弹出 -> 改为原子 `takeDeepLink()` 主动拉取并配合代次确认消费，同时忽略历史任务复放。
2. **Android `wry` 生成的 `RustWebViewClient.kt` 多线程拦截竞争（#597）**：此前并发拦截请求无锁写入非线程安全 `LinkedHashMap` -> 在 Android 构建期加固为 `ConcurrentHashMap` 与 `@Volatile` 字段，提升复杂源页与并发资源拦截稳定性。
3. **浏览器模式验证窗过渡帧误关与高并发排队超时（#612）**：收紧验证窗关闭门控并识别挑战重试导航，避免空白过渡帧误关；交互式验证期间自动顺延 QuickJS 排队等待，减少并发场景提前报 `SRC_TIMEOUT`。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.7.0_arm64.apk`、`HGhubX-TV_3.7.0_arm.apk`、`HGhubX-TV_3.7.0_x86_64.apk`（`com.hghubx.tv`，`versionCode=3007000`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.6.x`/`tv-v3.5.x` 直接覆盖升级，保留已导入视频源、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- `main` 合入全部 PR（含 #615、#617）后全量推送检查：[TV CI #48127255655](https://github.com/zxsos/HGhubX/actions/runs/48127255655) 与 [标准版 CI #48127255749](https://github.com/zxsos/HGhubX/actions/runs/48127255749) 全部通过（含 TV 版本同步校验、前端构建、遥控验收与回归测试）。
- 阶段主线校验记录：[TV CI #48110095451](https://github.com/zxsos/HGhubX/actions/runs/48110095451)、[TV CI #48104471441](https://github.com/zxsos/HGhubX/actions/runs/48104471441) 与 [TV CI #48099671763](https://github.com/zxsos/HGhubX/actions/runs/48099671763) 全部通过。
