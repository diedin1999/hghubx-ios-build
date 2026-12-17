# HGhubX 语言包贡献指南

> English guide: [README.en.md](README.en.md)

HGhubX 采用**纯语义键引用 + 统一基准模板**架构：所有界面文案均以点分语义键（如 `nav.home`、`settings.language.title`）引用 [`i18n/packs/zh-CN.json`](packs/zh-CN.json) 统一基准词典，编译期由 TypeScript `MessageKey` 严格校验。主程序内置简体中文（`zh-CN`）、繁體中文（`zh-TW`）与 English（`en`），三者均以 [`i18n/packs/`](packs/) 下的 JSON 为单一事实来源随包构建；其余社区界面语言同样作为独立纯 JSON 语言包存放在 [`i18n/packs/`](packs/) 目录，经维护者审查合并 PR 后由官方自动发布，用户在客户端内即可一键下载并校验切换。

**本仓库不提供第三方本地或外链导入功能**：所有可供下载的语言包都必须通过本仓库 PR 审阅合入，以确保术语准确与使用协议完整。

---

## 贡献规则（自动 CI 强门禁）

1. **只改目标语言包文件**：社区翻译 PR 只允许新增或修改 `i18n/packs/<locale>.json`，禁止修改官方基准模板 `i18n/packs/zh-CN.json`，也禁止夹带 `src/`、`src-tauri/`、`.github/`、`scripts/`、文档或任何其他文件。
2. **一语言一文件**：文件名须与 `locale` 字段完全一致，采用标准 BCP-47 标签（如 `th.json`、`ja.json`、`ko.json`、`fr.json`）。
3. **固定 9 字段 Schema（`hghubx-i18n-pack/v2`）**：只填写下述 9 个顶层字段，`messages` 键必须使用 [`i18n/packs/zh-CN.json`](packs/zh-CN.json) 定义的语义键（`<namespace>.<camelCaseSlug>`），不手写 `sha256`、`tier`、`coverage` 或下载地址（发布时由官方 CI 自动计算）：

```json
{
  "schemaVersion": "hghubx-i18n-pack/v2",
  "locale": "th",
  "name": "Thai",
  "nativeName": "ไทย",
  "htmlLang": "th",
  "dir": "ltr",
  "packVersion": "1.0.0",
  "author": "@your-github-handle",
  "messages": {
    "agreement.agreementVersion": "เวอร์ชันข้อตกลง {0}",
    "nav.home": "หน้าแรก",
    "nav.settings": "การตั้งค่า"
  }
}
```

4. **内容安全与护栏**：
   - 单文件 ≤ `512 KB`，无 BOM UTF-8，禁止重复 JSON 键；
   - `messages` 键须全部符合点分语义键格式且存在于 `i18n/packs/zh-CN.json`；
   - 占位符（`{0}`、`{1}`）须与 `i18n/packs/zh-CN.json` 对应基准文案严格一致；
   - 禁止在译文中新增基准文案不存在的 URL、域名、脚本标签或控制/BiDi 混淆字符；
   - 含 `HGhubX` 与 `PolyForm Noncommercial 1.0.0` 的品牌及许可条款须保留原文标识；
   - 新语言包覆盖率须 ≥ `30%`，允许未翻译条目直接省略（非中文语言包运行期自动回退英语，中文变体回退简体中文模板），且禁止编造基准模板中不存在的键；
   - `name` 须为以英文字母开头的英文语言名（如 `Chinese (Traditional)`、`Japanese`、`Thai`），用于客户端跨语言识别与 A–Z 排序；
   - `dir` 当前仅开放 `"ltr"`。

---

## 方式一：本地 CLI（推荐，只需 Node 22 + pnpm，无需安装 Rust）

```sh
pnpm install --frozen-lockfile

# 1. 初始化新语言（自动在 .i18n-todo/<locale>.missing.json 生成带简中基准、英文参考与源码位置的工作表）
pnpm i18n:init th --name "Thai" --native "ไทย" --author "@your-handle"

# 2. 更新已有语言（仅导出新增缺失语义键）
pnpm i18n:sync th

# 3. 填完 .i18n-todo/th.missing.json 中的 translation 字段后合并回语言包
pnpm i18n:apply th --bump patch

# 4. 本地快速校验（与 CI 100% 同源，耗时 < 1 秒）
pnpm i18n:check th

# 5. 可选：在浏览器实时预览桌面/手机/TV 排版（免编译 Rust）
pnpm i18n:preview th
```

> `.i18n-todo/` 已加入 `.gitignore`，提交 PR 时只需提交 `i18n/packs/<locale>.json`。

---

## 方式二：零本地环境（GitHub 网页直接提交）

- **增量修词/补翻**：直接在 GitHub 网页编辑 `i18n/packs/<locale>.json` 发起 PR 即可（键序与缩进仅作非阻断提示，不会因格式卡住提交）。
- **新增整套语言**：从官方 `i18n-packs` Release 下载最新 `template.v2.json`（或参考仓库内 [`i18n/packs/zh-CN.json`](packs/zh-CN.json) 与 [`i18n/packs/en.json`](packs/en.json)），整理为扁平 9 字段 `hghubx-i18n-pack/v2` JSON 后直接在网页新建 `i18n/packs/<locale>.json` 提交 PR。
