# HGhubX TV tv-v3.3.1

本次 Android TV 更新接入独立渠道的新版本检查与应用内下载安装，支持源声明的通用备选封面回退，并同步改进 MacCMS 订阅接口兼容性。

## 新增与优化
1. **自动检查与应用内下载安装（#363、#367）**：TV 端按独立发布渠道检测更新并在「设置 → 关于」提供按设备架构校验下载与安装。
2. **通用多图床备选封面回退（#369、#370）**：TV 卡片、详情页与搜索页主封面加载失败时依次尝试源返回的备选地址，全部失败后显示「暂无封面」占位。

## 修复
1. **媒体空响应与 MacCMS 订阅接口兼容（#370、#371）**：媒体代理拒绝上游 2xx 空 body；MacCMS 适配器显式透传 `code != 1` 错误与网页拦截，并兼容单 `url=` 包装地址的参数编码合并。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_3.3.1_arm64.apk`、`HGhubX-TV_3.3.1_arm.apk`、`HGhubX-TV_3.3.1_x86_64.apk`（`com.hghubx.tv`，`versionCode=3003001`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书，从 `tv-v3.3.0`/`tv-v3.2.1` 直接覆盖安装可保留已导入视频源、本机片库、收藏、观看记录与启动 PIN。

## 致谢
- 感谢 @zxsos，以及建议与问题反馈者 `WENSHAO521`、`makisekurisu-jp`。

## 验证
- 本地 `make test-tv` 与 `node scripts/test-tv-remote.mjs` 通过；正式 TV APK 由 tag `tv-v3.3.1` 触发 TV Release workflow 构建并发布。
