# RFC 0001：视频源插件解耦设计

- 状态：历史设计记录。当前 v1 契约以[视频源插件开发指南](../source-plugins/README.md)为准。
- 关联讨论：[zxsos/HGhubX #237](https://github.com/zxsos/HGhubX/discussions/237)。
- 初始设计更新日期：2026-11-26。

## 1. 设计目标与收窄原则

1. **先解耦、再扩展。** 让客户端负责播放器、媒体路由、本地片库、授权和平台交互，源插件负责上游请求及数据归一化。页面随声明的能力显隐，客户端不内置站点域名与 HTML 选择器。
2. **一个包兼容多种分发入口。** 用同一个单文件包支撑 JSON、分享口令和链接导入；同 ID 更新保留片库与源状态。
3. **安全边界在宿主。** 源脚本只接触受限的宿主接口；不直接获得网络、文件、环境变量或客户端 IPC 权限。

## 2. 包格式与分享口令

现行字段、能力、URL 和体积约束见[包与清单](../source-plugins/host.md#包与清单)。

## 3. Ed25519 签名与信任策略

现行签名范围与自签说明见[签名及信任](../source-plugins/host.md#签名及信任)。

## 4. Rust Host 原语（v1）

现行接口、数据形状与运行限额见[宿主接口](../source-plugins/host.md#宿主接口)。

## 5. 当前实现与配套工具

见[插件开发指南](../source-plugins/README.md)、[插件方法参考](../source-plugins/methods.md)和
[源插件子系统](../subsystems/source-plugins.md)。
