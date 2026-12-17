# HGhubX TV tv-vX.Y.Z

一句话概括本版 Android TV 更新主题与适用范围。

## 新增与优化
1. **行为标题（#N）**：用户可见效果与遥控器入口路径。

## 修复
1. **行为标题（#N）**：症状 -> 修复后行为。

## 安装与兼容提示
- Android TV 按 ABI 分包提供 `HGhubX-TV_X.Y.Z_arm64.apk`、`HGhubX-TV_X.Y.Z_arm.apk`、`HGhubX-TV_X.Y.Z_x86_64.apk`（`com.hghubx.tv`）。
- 沿用与既有 `com.hghubx.tv` 相同的签名证书与单调递增 `versionCode`，支持直接覆盖升级，保留已导入视频源、本机片库、本机收藏、观看记录与启动 PIN。

## 致谢
- 仅代码贡献者用裸 `@username`（勿加反引号，GitHub Release 会据此展示 Contributors 头像栏）；仅提 issue 的反馈者与 i18n 语言包翻译贡献者单独说明并用反引号 `` `username` ``（不带 `@`），避免误入代码 Contributors；无内容时整段删除。

## 验证
- TV workflow run id；TV 遥控器验收与实机回归结论。
