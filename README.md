> [!CAUTION]
> **中国大陆下载与传播限制**
>
> **禁止在中国大陆地区下载、复制、分享、传播本软件及通过本软件获取的相关资源；不得提供相关下载链接或传播服务。**
>
> 本条亦适用于相关安装包、更新包、镜像与转发。若不符合本条要求，请停止获取、传播本应用并退出。

<div align="center">

<br />

<img src="hghubx.svg" alt="HGhubX 应用图标" width="96" height="96" />

# HGhubX

跨平台纯壳视频客户端，不内置任何视频源，按需接入第三方插件与站点订阅。

`Rust + Tauri 2` · [`PolyForm Noncommercial 1.0.0`](LICENSE)

[**前往 Releases 下载**](https://github.com/zxsos/HGhubX/releases) · [全平台安装包](#下载与安装) · [使用须知](#使用须知与免责声明) · [插件与工程](#插件开发与工程入口)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-overview-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-overview-light.webp" />
  <img src="docs/assets/hero-overview-dark.webp" alt="HGhubX 全平台界面预览：Android TV、桌面端、平板、iPhone Duo 折叠屏、iOS 与 Android/鸿蒙手机" width="100%" />
</picture>

</div>

https://github.com/user-attachments/assets/26d91b0a-4b35-4c0f-bff6-7222ebc0e89e

---

## 核心特点

- **全端形态**：覆盖 Windows/macOS/Linux、Android/iOS（含 iPhone Duo 折叠屏自适应）/HarmonyOS，以及独立的 Android TV 遥控器大屏版。
- **纯壳多源**：不内置任何在线源，支持 HGhubX v1 插件（QuickJS 沙箱 + Ed25519 验签）与 MacCMS/TVBox 订阅，支持局域网推源与跨端扫码同步。
- **播放与多语言**：支持「画面增强」「微光效果」「平衡音量」、跳过片头片尾、自动续播与「OLED 防烧屏」；内置简中/繁中/英文，支持按需下载官方语言包。
- **安全与可验证交付**：默认开启「严格安全模式」（DNS 固定、防内网穿透、逐跳重定向校验），支持代理与脱敏网络诊断；正式发布附带 `SHA256SUMS.txt` 与 SLSA 构建证明。

---

## 下载与安装

官方唯一发布渠道为 [GitHub Releases](https://github.com/zxsos/HGhubX/releases)，分为**标准版**（`v*`）与 **Android TV 独立版**（`tv-v*`）。

| 平台 | 发布渠道 | 安装包与说明 |
| --- | --- | --- |
| **Windows** | 标准版（`v*`） | `x64-setup.exe`（安装版）、`x64_portable.zip`（便携版） |
| **macOS** | 标准版（`v*`） | `universal.dmg`（Apple Silicon/Intel 通用） |
| **Linux** | 标准版（`v*`） | `amd64.deb`、`x86_64.rpm`（WebKitGTK 不含画面增强、微光与平衡音量） |
| **Android（手机/平板）** | 标准版（`v*`） | `arm64.apk`、`arm.apk`、`x86_64.apk`（`com.hghubx.app`） |
| **Android TV（电视/盒子）** | TV 独立版（`tv-v*`） | `HGhubX-TV_*_arm64.apk`、`arm.apk`、`x86_64.apk`（`com.hghubx.tv`，**请勿安装手机版**） |
| **iOS** | 标准版（`v*`） | `ios.ipa`（未签名，需自签；含 iPhone Duo 适配，不含平衡音量） |
| **HarmonyOS** | 标准版（`v*`） | `ohos_arm64_unsigned.hap`（未签名，需自签） |

同签名、同应用标识覆盖安装会保留本地视频源、收藏、观看记录、偏好与语言包。问题反馈请提交 [GitHub Issues](https://github.com/zxsos/HGhubX/issues)，安全漏洞见 [`SECURITY.md`](SECURITY.md)。

---

## 使用须知与免责声明

- **项目定位**：本项目仅供**学习与技术交流**，不内置视频源，也不提供、存储或分发任何音视频内容，与任何内容提供方无关联，作者不参与内容的制作、上传与分发。
- **内容归属**：所有内容均来自使用者自行导入的第三方视频源或上游站点，版权归原作者与上游站点所有。
- **官方渠道与合规责任**：官方唯一发布渠道为 [GitHub Releases](https://github.com/zxsos/HGhubX/releases)，任何第三方修改版均与作者无关，请自行甄别。使用者应自行遵守所在地法律法规，因使用本项目产生的任何后果由使用者自行承担。
- **权益联系与下架配合**：如版权方、上游站点、平台或有关机构认为本仓库或官方发布渠道的内容涉及权益，请通过 [GitHub Issues](https://github.com/zxsos/HGhubX/issues) 联系；维护者会尽快核实并配合处理，包括修改或移除内容、暂停功能、停止维护、归档或调整仓库可见性。

使用本项目时，须遵守**非商业使用、不给上游增压、不二次分发、不公开传播接口与直链、24 小时内删除相关资源及遵守当地法律**等核心边界。

<details>
<summary>完整使用须知（7 项行为边界）</summary>

- **以访客身份正常使用**：像普通访客一样浏览，请勿滥用本项目。
- **不要给上游增加压力**：本项目本身不提供下载功能，请勿改动代码做批量下载/批量抓取，勿高频轮询、并发轰炸接口或挂机刷播放量；勿改小或关闭内置封面与播放列表缓存。
- **尊重上游版权**：不去除水印与站点标识，不将剧集搬运、转码、修改后二次分发到网盘、资源站或其他 App 等，更不得改完出售。
- **不要公开传播接口与直链**：接口地址、播放直链、解密方式请勿公开张贴或打包成「资源站」。
- **不要商业化**：禁止打包出售、接入广告/会员/付费点播，或作为收费服务的一部分分发（详见 [许可证](#许可证)）。
- **合理使用**：仅供个人学习、研究与自用；请在 24 小时内删除相关资源，并支持正版。
- **遵守当地法律**：使用者应自行判断并承担合规责任。

</details>

---

## 插件开发与工程入口

### 视频源插件与多语言贡献

- **HGhubX v1 视频源插件**：从 [视频源插件开发指南](docs/source-plugins/README.md)、[开发流程与自检清单](docs/source-plugins/checklist.md) 与 [制源教训库](docs/source-plugins/lessons.md)（抓取前必查，遇坑持续追加）起步，查阅 [插件方法参考](docs/source-plugins/methods.md)、[包格式与宿主接口](docs/source-plugins/host.md)、[源契约 RFC](docs/rfc/0001-source-contract.md)、[v1 类型声明](sdk/source-plugin/v1/index.d.ts) 与可复制的 [离线示例源](examples/sources/demo-offline/)。
- **社区语言包翻译**：无需安装 Rust，按 [`i18n/README.md`](i18n/README.md)（[English](i18n/README.en.md)）使用本地预览工具或直接提交 PR 即可贡献新语言。

### 工程贡献与 Agent 入口

开源贡献流程见 [`CONTRIBUTING.md`](CONTRIBUTING.md)，安全策略与私密漏洞报告见 [`SECURITY.md`](SECURITY.md)。开发者与 coding agent 请先读 [`AGENTS.md`](AGENTS.md)，再通过 [`docs/subsystems/README.md`](docs/subsystems/README.md) 定位目标子系统，配套查阅 [`docs/architecture.md`](docs/architecture.md)、[`docs/code-standards.md`](docs/code-standards.md) 与 [`docs/lessons.md`](docs/lessons.md)。本地统一检查入口为 `make check`，合并门禁与验证记录以 GitHub Actions 为准。

<details>
<summary>仓库目录结构</summary>

| 目录 | 内容 |
| --- | --- |
| `src/app/` | 应用装配、页面栈、窗口壳与启动门 |
| `src/features/` | 首页与 Feed、播放、账号、分类、发现、图文、搜索、设置 |
| `src/tv/` | 独立 Android TV 版界面、遥控器焦点与本地搜索片库 |
| `src/shared/` | IPC、共享状态、存储、自动选线、诊断与跨功能 UI |
| `src/styles/`、`src/index.css` | 统一样式入口与样式文件 |
| `i18n/` | 多语言基准词条、官方语言包与零 Rust 翻译工具链 |
| `src-tauri/src/` | Rust 的 API、网络、媒体、线路、视频源沙箱与平台实现 |
| `sdk/`、`examples/sources/` | 视频源插件 v1 类型声明与离线示例源 |

</details>

<details>
<summary>升级与环境变量兼容</summary>

- **存储键迁移**：本地收藏、观看记录、偏好、切集迁移标记与主题统一使用 `hghubx_*`。首次启动时自动从同存储空间的旧 `hghub_*`/`hg.autoLine` 迁移，已有新数据优先，写入新键成功后才清理对应旧键；写入失败则保留并继续读取旧数据，下次启动重试（不跨应用标识或跨浏览器配置目录读取其他安装的数据）。
- **环境变量**：统一使用 `HGHUBX_PROXY`、`HGHUBX_STRICT`、`HGHUBX_TEST_COVER_URL`、`HGHUBX_TEST_MEDIA_URL` 与 `HGHUBX_TEST_MEDIA_OUTPUT`。新变量未设置时兼容回退旧 `HGHUB_*`；显式设置的新值（含空值）优先；安全模式命令行参数仍优先于环境变量。
- **网络诊断脱敏**：网络诊断中的显式代理字段统一为 `HGHUBX_PROXY`，展示兼容读取后的有效值并保持脱敏。

</details>

## 许可证

本项目采用 [PolyForm Noncommercial License 1.0.0](LICENSE)（仅限非商业用途），完整条款与必留声明见 [`LICENSE`](LICENSE)。
