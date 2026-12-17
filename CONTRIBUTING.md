# 贡献指南

感谢关注并参与 HGhubX。提交 Issue 或 Pull Request 前，请先阅读本指南并了解仓库的基本约束。

## 贡献前先读

- **工程入口与完整约束**：[`AGENTS.md`](AGENTS.md)（包含不可协商的不变量、变更协议与提交/PR 格式规范，本文仅作外部贡献者速览，不重复其全文）。
- **目录与依赖边界**：[`docs/architecture.md`](docs/architecture.md)。
- **子系统运行时契约**：[`docs/subsystems/README.md`](docs/subsystems/README.md)（修改任一功能前，先读对应子系统页确认事实来源与失败语义）。
- **代码评审标准与历史教训**：[`docs/code-standards.md`](docs/code-standards.md)、[`docs/lessons.md`](docs/lessons.md)。
- **仅开发或修复第三方视频源插件**：请直接查阅 [HGhubX 视频源插件开发指南](docs/source-plugins/README.md)，不要将具体站点域名、解密密钥或抓取逻辑写入客户端壳代码。

## 问题反馈与安全报告

- **缺陷反馈与建议**：请在 [GitHub Issues](https://github.com/zxsos/HGhubX/issues) 选择对应模板填写版本、平台与复现步骤。
- **安全漏洞**：请勿公开披露细节，务必遵循 [`SECURITY.md`](SECURITY.md) 私下报告。

## 开发环境与常用命令

本地开发需准备 Node.js 22、`pnpm` 10 与 Rust 工具链（`rust-version = "1.90"`，见 `src-tauri/Cargo.toml`；Linux 编译原生壳还需 WebKitGTK 4.1 与 GTK 3 开发包）。

```sh
# 安装前端依赖（遵循锁文件）
pnpm install --frozen-lockfile

# 前端类型检查与 Vite 构建（标准版）
pnpm build

# Android TV 独立版版本检查与构建
make test-tv

# 离线浏览器冒烟回归
pnpm test:smoke

# Rust 格式化（当前为告警模式，避免触碰无关历史文件或突破尺寸预算）、静态检查与单元测试
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check -l
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --lib

# 统一门禁检查（与 CI 对齐；不含 test:smoke 与 TV 验收）
make check
```

常用单项校验脚本：

- `node scripts/check-version-sync.mjs`：标准版与 TV 版版本号及 Android `versionCode` 同步校验；
- `node scripts/check-i18n.mjs`：界面多语言源键提取与官方包占位符校验（官方包缺词仅作非阻断告警）；
- `node scripts/check-i18n-packs.mjs --no-summary`：`i18n/packs/*.json` 语言包 Schema、安全与覆盖率门禁校验；
- `node scripts/check-doc-links.mjs`：仓库文档相对链接有效性校验；
- `node scripts/check-shell-purity.mjs`：纯壳边界守卫（禁止具体站点域名/密钥/抓取规则进入客户端）；
- `node scripts/check-size-budgets.mjs`：热点文件与模块尺寸预算校验；
- `node scripts/check-apple-workflows.mjs`：macOS/iOS 工作流与 Xcode 选择器校验。

GitHub Actions 是合并门禁与正式验证记录；日常贡献无需在本地重复执行所有重型回归，提交 PR 后以 Actions 结果为准，并在 PR 描述中如实列出实际运行过的命令与输出。

## 参与界面翻译（语言包贡献）

HGhubX 采用**纯语义键引用 + 统一基准模板**架构：所有界面文案均以点分语义键引用 [`i18n/packs/zh-CN.json`](i18n/packs/zh-CN.json) 统一模板，主程序内置简体中文（`zh-CN`）、繁體中文（`zh-TW`）与 English（`en`），其余社区界面语言均作为独立纯 JSON 语言包存放于 `i18n/packs/<locale>.json`，经维护者审阅合并 PR 后由官方工作流自动发布，客户端**不提供第三方本地文件或外链导入**。完整步骤请查阅 [`i18n/README.md`](i18n/README.md)（简体中文）或 [`i18n/README.en.md`](i18n/README.en.md)（English）：

- **零 Rust 环境要求**：本地仅需 Node.js 22 与 `pnpm`，即可使用 `pnpm i18n:init`/`sync`/`apply`/`format`/`check`/`preview` 生成工作表、静态校验并在浏览器实时预览排版；也支持直接在 GitHub 网页编辑提交。
- **严格路径隔离**：社区翻译 PR 仅允许新增或修改 `i18n/packs/<locale>.json`（一语言一文件，禁止修改官方基准模板 `zh-CN.json` 或顺带触碰代码、工作流与文档），否则 `i18n Packs Check` 会在路径门禁阶段立即阻断。
- **覆盖率与安全护栏**：新语言包须达到至少 `30%` 覆盖率，未翻译词条直接省略即可（非中文语言包运行期自动回退内置英语 `en`，中文变体回退简体中文模板）；CI 会自动校验 9 字段 Schema（`hghubx-i18n-pack/v2`）、语义键格式与模板匹配、无重复键、占位符一致、无新增 URL/注入/BiDi 字符、品牌与许可条款完整及纯壳黑名单。

## 提交与 Pull Request 流程

1. **一次变更只服务一个目标**：不要把纯文件移动与行为修复混在同一 PR 中，也不顺手格式化无关文件或升级无关依赖。
2. **契约与文档同步**：若改动涉及运行时行为、Tauri 命令、存储键、状态转换或构建流程，须在同一 PR 中更新对应的 `docs/subsystems/` 页面；若修复了真实回归，请在 `docs/lessons.md` 补充一行记录。
3. **测试约束**：行为修复须先确认在旧代码上可复现失败、修复后通过；**新增常驻测试文件、场景或用例前请先在 Issue 或 PR 中与维护者确认**（详见 [`AGENTS.md`](AGENTS.md) 不变量 11）。测试不得访问上游网络。
4. **提交主题格式**：使用单行英文 Conventional Commits（不写 commit body），形如 `type(scope): subject`，例如 `fix(playback): preserve paused state after scrub`。
5. **PR 描述**：按 [`.github/pull_request_template.md`](.github/pull_request_template.md) 填写中文「变更概览」与「验证记录」。

## 核心不可协商红线

以下边界在评审与 CI 中严格执行，详情以 [`AGENTS.md`](AGENTS.md) 为准：

- **保持纯壳边界**：客户端不内置任何在线视频源、站点域名、解密密钥或站点专用协议。
- **未知不是空**：网络或同步失败须显式保留未知状态，不得降级渲染为空收藏/空列表。
- **作用域与代次隔离**：详情、播放、动作与凭据须绑定账号/线路代次与 origin，丢弃过期异步结果。
- **安全默认不放宽**：所有外部目标与重定向须经严格地址策略与 DNS 固定，本地媒体路由仅服务 `/img`、`/hls`、`/seg`，不得放宽 CSP 或扩大为开放代理。
- **日志不含秘密**：不得在日志或报错中输出令牌、Cookie、代理认证、播放直链或查询参数。
- **跨语言契约同步**：Tauri command 名、参数与 Serde `camelCase` 字段须与前端 `src/shared/api/` 保持一致。
- **尺寸预算只降不升**：不得在功能或修复 PR 中提高 `tools/size-budgets.json` 阈值，也不能通过删除注释凑数。

## 许可证

向本仓库提交贡献即表示您同意您的代码按根目录 [`LICENSE`](LICENSE)（PolyForm Noncommercial License 1.0.0，仅限非商业用途）对外发布。
