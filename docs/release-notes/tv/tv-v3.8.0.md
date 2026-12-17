# HGhubX TV tv-v3.8.0

本版面向 Android TV 独立版，新增局域网加密接收/推送站点 Cookie 与接收后自动重试播放、统一持久化 Cookie 仓库以及 `8K` 自适应清晰度识别，并修复独立音轨 HLS 流播放无声问题（标准版同步发布 `v3.8.0`）。

## 新增与优化
1. **局域网跨端同步站点 Cookie 与 TV 端自动重试（#650）**：
   - 「设置 → 视频源」展示各源已保存 Cookie 数量角标，提供「通过局域网接收 Cookie」与「清除站点 Cookie」遥控器快捷入口。
   - 播放或浏览遇到需要 Cookie/站点验证的报错（含 `SRC_COOKIE_REQUIRED` / `SRC_SITE_VERIFY` 或 TV 不可交互验证提示）时，高亮遥控器友好的「通过局域网从手机/电脑同步 Cookie」主按钮；经已配对局域网加密通道收到手机/电脑推送的站点 Cookie 后自动持久化落盘、弹出提示并立即重试当前播放或加载。
   - 局域网推源同步支持可选开关「附带站点 Cookie（默认关闭）」及单源 Cookie 推送；后台过盾与局域网接收的 Cookie 统一持久落盘，切代理仅自动剔除 `cf_clearance`，重启、切源与清缓存均保留。
2. **自适应画质新增 `8K` 档位识别（#648）**：多码率 HLS 主清单现可正确识别 `4320p` / `8K` 档位标签。

## 修复
1. **独立音轨 HLS 视频播放无声（#648）**：此前 TV 端打包使用的 `hls.light.min.js` 裁掉了独立音轨控制器，导致含 `#EXT-X-MEDIA:TYPE=AUDIO` 分离音轨的 HLS 视频静音播放 -> 切换为完整版 `hls.min.js`（仍经 `chrome52` 降级兼容 Android 7.1+ WebView），分离音轨流恢复正常出声。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.8.0_arm64.apk`、`HGhubX-TV_3.8.0_arm.apk`、`HGhubX-TV_3.8.0_x86_64.apk`（`com.hghubx.tv`，`versionCode=3008000`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持从 `tv-v3.7.x`/`tv-v3.6.x` 直接覆盖升级，保留已导入视频源、站点 Cookie、备注名与置顶排序、本机片库、本机收藏、观看记录、语言包与启动 PIN。

## 致谢
- 感谢代码贡献者 @zxsos。

## 验证
- 主线合入全部 PR（#648、#649、#650、#651、#652）后 CI 全绿：[TV CI #48572826302](https://github.com/zxsos/HGhubX/actions/runs/48572826302)、[标准版 CI #48572826148](https://github.com/zxsos/HGhubX/actions/runs/48572826148)、[Publish i18n Packs #48572826194](https://github.com/zxsos/HGhubX/actions/runs/48572826194)。
- 发布前本地版本与门禁核验：`node scripts/check-version-sync.mjs --target all`、`node scripts/check-doc-links.mjs`、`node scripts/check-shell-purity.mjs`、`node scripts/check-i18n.mjs`、`node scripts/check-size-budgets.mjs`、`node scripts/check-apple-workflows.mjs` 全部退出 `0`。
