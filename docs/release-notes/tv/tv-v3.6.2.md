# HGhubX TV tv-v3.6.2

本版面向 Android TV 独立版，同步引入细分接口/播放报错编号与排查建议、按视频源自适应封面卡片比例与网格列数，并修复 TV 应用内更新缓存包文件名冲突、空列表健康检查误报以及浏览器模式后台静默取页稳定性问题。

## 新增与优化
1. **报错类型细化、专业编号与排查建议（#580）**：共享本地媒体代理与播放器同步透传脱敏结构化错误码，TV 端接口与播放失败时明确展示 `SEC_POLICY_*`、`HTTP_401`–`HTTP_504`、`MEDIA_PLAYLIST_HTML`/`MEDIA_PLAYLIST_INVALID`/`MEDIA_UNWRAP_FAILED`/`MEDIA_KEY_ERROR`/`MEDIA_SEG_NET`/`MEDIA_CODEC`/`MEDIA_DECRYPT`/`MEDIA_TIMEOUT` 与 `NET_*` 等专业编号及对应解决方式。
2. **按视频源自适应封面比例与网格列数（#577）**：浏览页、片库页与详情封面按视频源自动识别并持久化横版 `16:9`、竖版 `3:4` 或方图 `1:1` 比例（支持源清单声明 `manifest.media.coverAspect`），并动态联动横滑卡宽与网格列数（横版 3 列、方图 4 列、竖版 5 列）。
3. **复用统一 Release 加速镜像与直连回退管线（#576）**：TV 一键更新与标准版统一复用共享镜像前缀与官方 CDN 白名单直连回退逻辑，继续保持 SHA-256 完整性强校验。

## 修复
1. **TV 应用内一键更新缓存 APK 固定文件名冲突（#575）**：此前更新包固定写入 `hghubx-tv-update.apk`，跨版本连续升级在部分系统安装器上易命中旧 URI 缓存 -> 改用带版本号与短摘要的唯一文件名并在落盘前清理旧包，TV 原生壳动态定位最新缓存包并补齐文件名 `ClipData` 与显式 URI 授权。
2. **视频源上游 404 返回空数组时「测试」误报正常（#578）**：此前失效源返回 `{ items: [] }` 时测试仍报正常 -> 默认列表探测拒绝空数组并返回本地化失败原因。
3. **浏览器模式后台静默取页稳定性修复（#574）**：同步合入 Cloudflare 无感探测脚本误判修正、单源快路径并发限流与退避冷却，减少后台静默取页误触发挑战。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.6.2_arm64.apk`、`HGhubX-TV_3.6.2_arm.apk`、`HGhubX-TV_3.6.2_x86_64.apk`（`com.hghubx.tv`，`versionCode=3006002`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.6.1`/`tv-v3.6.0`/`tv-v3.5.x` 直接覆盖升级，保留已导入视频源、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- [PR #580 TV CI #47895193623](https://github.com/zxsos/HGhubX/actions/runs/47895193623) 与 [标准版 CI #47895193639](https://github.com/zxsos/HGhubX/actions/runs/47895193639)：TV 构建、`test-tv-remote`、`test-tv-fixes` 及共享 Rust 核心全部通过。
- [PR #579 TV CI #47892869210](https://github.com/zxsos/HGhubX/actions/runs/47892869210)、[PR #578 TV CI #47890682490](https://github.com/zxsos/HGhubX/actions/runs/47890682490) 与 [PR #575 TV 构建预演 #47861691506](https://github.com/zxsos/HGhubX/actions/runs/47861691506) 全部通过。
