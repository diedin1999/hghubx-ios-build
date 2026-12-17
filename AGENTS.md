# HGhubX 工程入口

这份文件给修改仓库的工程师和 coding agent 用。它不是产品说明，也不重复 README。
当前目录与依赖边界见 [`docs/architecture.md`](docs/architecture.md)；实际文件以工作区为准，不要凭旧路径猜文件。

## 先读什么

1. [`docs/subsystems/README.md`](docs/subsystems/README.md)：找到你要改的子系统。
2. 对应子系统页：责任边界、事实来源、运行时路径、状态转换、失败行为、验证命令。
3. [`docs/code-standards.md`](docs/code-standards.md)：本仓库的评审规则。
4. [`docs/lessons.md`](docs/lessons.md)：已经造成过回归、以后必须检查的教训。
5. [`docs/source-plugins/lessons.md`](docs/source-plugins/lessons.md)：制作、抓取、解析或验收视频源前必查的教训库（排查到新的通用抓取/解析坑须按脱敏格式持续追加）。
6. [`docs/subsystems/ui-components.md`](docs/subsystems/ui-components.md)：修改任何界面前先查公共组件、交互和跨端规则，不在业务页另造同类控件。

只改一个面板、一个缓存或一条播放路径时，仍然先读它所在子系统的整页。不要从
组件文件名推断契约；以页面列出的 Rust 命令、前端 key 和状态检查为准。

## 命令

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test:smoke
cargo test --manifest-path src-tauri/Cargo.toml --lib
make check
```

- `pnpm build` 通过 `scripts/typecheck.mjs` 并行按 `tsconfig.json`、`tsconfig.node.json` 和 `tsconfig.tests.json` 执行三次 TypeScript 检查，再执行 Vite 构建；已前置完成类型检查的构建可用 `pnpm run build:web` 仅执行 Vite 构建。
- `pnpm test:smoke` 运行不需要 ffmpeg、真实 Tauri 宿主或上游网络的稳定浏览器用例。
- `make check` 当前执行 `test-rust`、`test-web`、`i18n`、`docs`、`budget`、`release-check`、`purity`、`workflows`；**不包含** `test:smoke` 与 TV 验收。
- `make test-tv` 检查 TV 独立版本字段（`src-tauri/tauri.tv.conf.json`）并执行 `VITE_APP_EDITION=tv pnpm build`；完整 TV 验收用 `node scripts/test-tv-remote.mjs`。
- `make release-check` 同时检查标准版与 TV 版版本字段及 Android `versionCode`；正式发版由推送 tag（标准版 `v*` / TV 版 `tv-v*`）触发 CI 构建签名与发布。
- 完整播放回归用 `pnpm test:playback`；它需要 FFmpeg 和 Chromium，属于手动诊断而非 PR smoke。

CI 是验证记录。常规全量校验（`make check`、`pnpm test:smoke`、`make test-tv`、`cargo test` 与完整播放回归）
默认直接推送分支并提 PR 交由 GitHub Actions 执行，不在本地耗时执行全量检查；仅在维护者明确要求
或排查本地环境专属故障时本地执行。命令写了不等于已经运行；报告里必须写清实际运行过的命令、
输入、字面结果和退出状态或对应的 Actions 链接。
维护者指定的构建、测试依赖镜像（清单见 [`docs/subsystems/build-release.md`](docs/subsystems/build-release.md)）不得擅自替换，也不得新增自动换源回退。镜像请求失败时，
记录失败步骤、原始错误、退出状态与 Actions 链接；可在同一镜像重跑，换源前须获维护者明确同意。

## 一屏架构

### 前端

- `src/editionEntry.ts`、`src/legacyRuntime.ts`、`src/main.tsx`：加载旧版 WebView 垫片，按构建变体挂载标准版或 `src/tv/`（Android TV 版）；标准版由 `main.tsx` 挂载启动门并按需加载 `src/app/AcceptedApp.tsx`，在协议确认后装配 `AppProvider`、视频源引导门（`SourceGate`）、深链/更新监听与自动选线。
- `src/app/`：`AcceptedApp.tsx` 与 `App.tsx` 负责应用装配、页面栈、桌面/移动布局和全局交互；`DemoSourceBanner.tsx` 展示离线示例源提示条，`SourceImportPrompt.tsx` 负责深链与本地文件导入预览；`shell/` 放窗口控件，`startup/` 放启动门与视频源引导。
- `src/features/`：按 `account/authors/category/discover/feed/playback/posts/search/settings` 归组页面、
  专属组件与 hooks。Feed 的详情/评论/选集面板、设置页的线路/代理/视频源控件都随功能放置。
- `src/tv/`：独立 Android TV 版页面、焦点导航、本地片库与播放界面。
- `src/shared/`：`api`（IPC 与响应类型）、`model`（应用/账号/内容偏好状态）、`network`（自动选线）、
  `storage`（存储键与协议版本）、`i18n`（界面多语言）、`lan`（跨平台局域网互联状态与同步）、`diagnostics`、`lib`、`ui`（跨功能控件与 `VirtualMediaGrid`）。
- `src/shared/model/store.tsx` 仍聚合导航、账号与播放偏好；这次目录迁移没有拆 Provider。
  `shared/ui` 可消费 `shared/model`，不是独立的无状态控件库。
- 依赖以 `app → features/shared`、`features → shared` 为主；现有 `feed/posts → playback`、
  列表页 → `search/InplaceSearch`、`settings → playback`（画面增强/微光/平衡音量控件）、`account → settings/TvQrSyncModal`、`posts → feed/Panels`、`search → authors/SearchAuthors` 是明确的功能复用。`shared` 不反向依赖 `app/features`。
- 页面懒加载直接指向功能内的页面文件；不要新增汇总全部页面的 barrel。`src/index.css` 与
  `src/styles/` 保持固定位置，避免目录整理改变样式加载次序。

### Rust

- `src-tauri/src/api/`：Tauri 业务 command（全部委托给当前激活的视频源插件，不内置上游 HTTP endpoint），按 `account/feed/video/interact/update/platform/lines` 分文件；GitHub Release 更新检查、版本对比与应用内下载安装位于顶层 `src-tauri/src/updater.rs` 与 `src-tauri/src/updater/`。
- `src-tauri/src/net/`：`line`（线路状态）、`proxy_env`、`client`（客户端缓存/DNS/GET）、
  `redact`、`edge`（重试/媒体字节下载，无站点 API 信封）；共享 statics 和测试在 `mod.rs`/`tests.rs`；连接池、网络诊断与草稿代理探测位于顶层 `src-tauri/src/net_pool.rs` 与 `src-tauri/src/net_diag.rs`。
- `src-tauri/src/media/`：图片、HLS、分片、Range、响应整形和本地媒体协议入口；配套 DNS、预取、Range 流式传输、引用/改写、解包、解密（含 CENC）与统计位于顶层 `media_dns.rs`、`media_prefetch.rs`、`media_range.rs`、`media_referer.rs`、`media_unwrap.rs`、`media_decrypt.rs`、`media_cenc.rs`、`media_stats.rs`。
- `src-tauri/src/lines/`：`mirror`、`probe` 负责源声明固定线路/镜像发现委托/自定义线路、探测与自动选线；由源插件 `discoverMirrors` 提供镜像，Rust 不内置发布页解析。
- `src-tauri/src/source/`：QuickJS 视频源插件沙箱、加密原语（`crypto.rs`）、浏览器取页与挑战凭证（`browser_fetch*.rs`、`clearance.rs`）、manifest/capabilities、Ed25519 验签、存储、MacCMS/TVBox 站点订阅解析（`subscription.rs`）、跨平台局域网互联与旧版 TV 双向同步（`lan/`、`peer_store.rs`）；顶层 `src-tauri/src/authors.rs` 与 `src-tauri/src/categories.rs` 分别承载作者目录与分类命令。
- `src-tauri/src/ios_layout.rs`、`ios_media_http.rs`、`ios_duo_fold.m`、`ios_file_open.m`、`ios_media_session.*`、`ios_browser_fetch.*`、`apple_proxy.rs`、`macos_titlebar.rs`、`macos_browser_fetch.m`、`linux_http.rs`、`linux_webview.rs`、`linux_activation.rs`、`ohos_window.rs`、`ohos_media.rs`、`ohos_haptic.rs`：按 `cfg` 编译的平台壳；Windows/Android/HarmonyOS（`target_env = "ohos"`）的壳逻辑部分在 `lib.rs` 与前端。
- `src-tauri/src/session.rs`、`cache.rs`、`env.rs`、`proxy.rs`、`logging.rs`、`playback_log.rs`、`network_policy.rs`、`i18n_err.rs`、`i18n_packs/`：
  当前的 state/安全/代理/多语言包与后端语义键基础设施；逻辑上归 `state`，物理上尚未收进目录。
- `src-tauri/src/lib.rs`：负责插件、状态、窗口、协议、少量宿主命令（`media_http_origin`、`sync_ios_layout`、`set_back_intercept`）、深链分发和 `generate_handler!` wiring。

依赖方向：`api` 可依赖 `net/lines/source`，`media/platform` 可依赖 `net/source`，`net` 与 `lines` 共享线路状态；`net/media/lines/source` 不依赖
`api`，也不依赖 Tauri command 名。平台差异放在 `cfg` 模块，不要扩散到业务函数。

## 不可协商的不变量

1. **未知不是空。** `favoritesKnown=false` 表示收藏状态未知；读取失败不得显示“还没有收藏”。
2. **作用域和代次进 key。** 详情、播放、动作和标签门至少包含 `accountScope`、`lineEpoch`；
   播放器还要有 `permissionKey`/`playKey`。旧账号、旧线路或旧标签代次的结果必须丢弃。
3. **凭据绑定 origin 和会话代次。** `SessionStore` 只把 token 交给同一 `origin` 和同一 revision；
   切线路、退出或重新登录后，旧异步任务不能写回新会话。
4. **播放恢复有上限。** 每个连续故障期最多 4 次 HLS 恢复；只处理 fatal network/media；
   `MANIFEST_LOAD_ERROR`/`MANIFEST_LOAD_TIMEOUT` 用 `loadSource`，其他用 `startLoad(time)`；
   页面被覆盖时不发恢复请求；保留播放时间、倍速和显式暂停意图。
5. **媒体只走本地路由。** 前端只把 `/img`、`/hls`、`/seg` 交给本地协议；iOS AVFoundation 与 HarmonyOS 原生直连媒体只使用 `media_http_origin()` 启动的 capability loopback；Linux GStreamer 只使用 `127.0.0.1:17650`。不得把这些路由扩成通用开放代理或任意路径转发。
6. **安全模式默认开启。** 外部 URL 要经过 scheme/主机/IP 检查、DNS 固定和逐跳重定向检查；
   禁止 HTTPS 降级和普通内网/回环目标（FakeIP 例外）；不得为新功能放宽 CSP、Origin 白名单或
   `trusted_auth_origin`。
7. **存储先写新键，再清旧键。** 运行期只写 `hghubx_*`；`hghub_*`、`hg.autoLine` 只在旧值已成功
   写入新键后删除。写入失败保留旧数据；清缓存不得删除登录、收藏、观看记录或偏好。
8. **Tauri 接口是契约。** command 名、参数名和 JSON 形状不能随纯移动改变；Serde 的
   `camelCase` 字段与前端类型必须同步。移动 handler 后先改 `lib.rs` 的 `generate_handler!`。
9. **一次只做一个目标。** 纯移动和行为修复分开；修复须先有在旧代码上可复现的验证（新增常驻回归测试须先经维护者同意，见不变量 11）；测试不访问
   上游网络，fixture 要接近真实响应；尺寸预算只能在搬走关注点后下调。
10. **日志不含秘密。** 不记录 token、Cookie、代理认证、播放直链、查询参数或密钥内容；
    错误链由 `err_text`/`redact_error_proxy_auth` 脱敏，诊断只输出协议/主机/端口和固定资源编号。
11. **新增测试必须先经维护者同意。** 任何新增测试文件、场景或用例，先向维护者说明
    它验证什么、为什么现有测试覆盖不了，得到明确同意后才能加入。既有测试的断言适配
    （契约变化导致的 fixture/断言更新）不算新增，但不得借适配削弱覆盖。测试体系保持
    最精简：一个契约一个回归，不重复建同义用例。
12. **测试途中 GitHub Actions 的 CI 与 CD 同步并行。** 仅限于 GitHub Actions 的测试打包阶段：
    CI 只是验证项，按需手动触发且 `tag` 留空的测试构建（如 `Release` / `TV Release` 仅输出 Actions 产物）无需串行卡在 CI 通过之后，
    可与 CI 同步并行执行；若构建先过而 CI 未过，再按 CI 结论驳回或修复，以缩短验证周期。
13. **全量 check 交由 PR 的 GitHub Actions 执行。** 常规全量校验（`make check`、`pnpm test:smoke`、
    `make test-tv`、`cargo test` 等）直接推送分支并提 PR 由 GitHub Actions 运行，不在本地耗时
    重跑全量检查；仅在维护者明确要求或排查环境专属故障时本地执行，报告里只写实际已运行的结果与
    Actions 链接。
14. **禁止无底层限制的单端功能割裂。** 用户可见功能、控件与设置项最多按桌面端/手机端
    （及独立 TV 版）区分，不得人为限制在单一系统（如仅 Android、仅 iOS 或仅某一桌面系统）可用；
    仅当存在已核实的系统、WebView 或硬件底层限制时才允许按能力排除特定平台，且必须在对应子系统页
    写明具体限制原因。
15. **严禁在代码中内嵌用户可见文案，一律走语义键 i18n。** 标准版（`src/`）、TV 版（`src/tv/`）与
    Rust 后端（`src-tauri/src/`）中所有面向用户的界面文字、提示、弹窗、无障碍标签、诊断与错误文案，
    均不得硬编码中文/英文自然语言字面量，也不得在业务代码里维护局部翻译表；所有词条统一收口在
    `i18n/packs/`，以点分英文驼峰语义键（`<namespace>.<camelCaseSlug>`，如 `settings.language.title`、
    `error.lanConnectTimeout`）引用：
    - **前端**：渲染与构造文案调用 `src/shared/i18n` 的 `tr("namespace.key", ...params)`（占位符使用
      `{0}`、`{1}`，受 `MessageKey` 编译期校验）；模块级常量、配置数组与底层 `throw new Error(...)`
      须用 `N_("namespace.key")` 仅标记语义键，在展示层再经 `tr()`/`trDynamic()` 翻译以支持切语言即时刷新；
      列表拼接与带名称错误使用 `formatI18nList()`（`common.listSeparator`）与 `formatNamedError()`（`error.namedItem`），
      禁止硬编码中文顿号/分号/括号拼接；IPC/后端返回的动态串在展示前统一经 `trDynamic()` 或
      `src/shared/api/errorFormat.ts` 的 `formatUserError()` 解码翻译。
    - **Rust 后端**：返回给前端展示的错误、诊断与状态文案禁止写裸自然语言句子，统一经
      `crate::i18n_err`（`src-tauri/src/i18n_err.rs`）构造：无参键用 `i18n_err::key("error.xxx")`、
      带参用 `i18n_err::fmt1`/`fmt2`/`fmt3("error.xxx", ...)`（生成 `@@i18n:[key, ...args]` 信封）、
      多项合并用 `i18n_err::join(&items)`（生成 `@@i18n_join:[...]` 信封）；每个后端语义键**必须同步登记到
      `src/shared/i18n/backendKeys.ts` 的 `BACKEND_I18N_KEYS`**（以 `N_("...")` 静态声明），避免被
      `check-i18n.mjs` 判为孤儿键或被 `vite.config.ts` 按构建变体裁剪。
    - **词典维护与门禁**：增删改语义键时同步更新统一基准模板 `i18n/packs/zh-CN.json` 及内置官方包
      `i18n/packs/zh-TW.json`、`i18n/packs/en.json`（不留未引用孤儿键；非中文社区包缺词运行期自动回退内置英语 `en`，
      中文变体回退简体中文），并执行 `pnpm check:i18n` 与 `pnpm check:i18n-packs` 核验 1:1 键对齐、占位符与安全护栏。
16. **除 i18n 外，纯文档修改不跑 CI。** 仅改动文档（`docs/**`、根目录 `*.md`、`.github/pull_request_template.md`）且不涉及 `i18n/**` 或代码/配置的变更，不触发 GitHub Actions CI（`.github/workflows/ci.yml` 与 `.github/workflows/i18n-packs-check.yml` 均经 `paths-ignore` 跳过）；提交前在本地运行轻量的 `node scripts/check-doc-links.mjs` 与 `node scripts/check-shell-purity.mjs` 即可，无需等待或手动触发 CI。涉及 `i18n/**` 的变更仍照常运行 CI 与语言包门禁。

## 变更协议

1. 先定界并确认改动目标：在对应子系统页确认责任边界和事实来源（不确定的写成“待核实”，不要写进不变量）；若问题可由外部视频源插件或配置单独解决，不得未经询问直接顺带修改 HGhubX 客户端或 Rust 壳代码，须先向维护者说明「只改外部源」与「同时改软件本体」的范围和利弊并获得确认后再改动。
2. 先决定这是纯移动还是行为变更。纯移动只改路径/import/注册，Tauri 名称和 JSON 不变。
3. 行为变更先确保能在旧代码上复现验证（新增常驻测试须先经维护者同意，见不变量 11；未获批时记录实测方式并注明「常驻回归待核实」），再做最小修复；同时更新 owning subsystem 页。
4. 客户端与宿主回归补一行 `docs/lessons.md`，并指向实际测试或代码路径；视频源制作、抓取、解析或验收发现的新通用坑，脱敏后补一行 `docs/source-plugins/lessons.md`（不写具体站点名/域名）；均不编造 issue/PR 编号。
5. 全量验证默认交由 PR 的 GitHub Actions CI 承担（不变量 13；除 `i18n/**` 外纯文档修改免跑 CI，见不变量 16）；本地若执行了定向核验，记录字面输出和退出状态，不把“看过代码”或“已提 PR 待跑”写成“测试通过”。
6. 一个 PR 只解决一个目标。维护者明确要求发布时，agent 可直接完成版本准备、提交并推送对应 tag（标准版 `v*` / TV 版 `tv-v*`）触发 CI 签名构建与发布；未获明确指令时不得自行打标或发布。
7. 合并到 `main` 必须每次先获维护者明确授权（未授权只提 PR、跑 CI、汇报，停在待合并状态）；合并到非 `main` 分支前同样先确认目标分支。

## 提交格式

单行英文 Conventional Commits 主题，不写 body。规则自包含：模板内联在本节，不引用历史提交
作为格式来源（历史可能被改写或删除）。

- 形状 `type(scope): subject`；跨类型/子系统用逗号并列：`fix(playback,startup):`、`ci,test,docs:`。
- type 取 `feat` / `fix` / `test` / `docs` / `refactor` / `ci` / `chore`；scope 用子系统或功能名
  （`session`、`account`、`feed`、`playback`、`tv`、`ui`、`lines`、`startup` 等），纯文档/CI 可省 scope。
- subject 用小写英文祈使句，一句话说清改了什么，句尾不加句号；关联 issue/PR 直接写编号（`#155`）。
- 合并提交保留结构前缀：`Merge PR #N into <branch>: <英文 subject>`；其余一律单行主题。
- 回归的维护者批准、红→绿证据与验证命令写进 PR 描述，不写进 commit body。
- 回归与对应修复成对或相邻提交，保证 CI 可按提交二分；提交信息不得声称未运行过的验证。

内联示例（模板，非历史引用）：

```text
feat(playback): highlight the bottom scrub rail during horizontal drag
fix(session,startup): keep the launch overlay until agreement back handling settles (#155)
docs: sync subsystem contracts for the staged release
chore(release): prepare 2.3.0
Merge PR #152 into staging: bottom scrub rail highlight and TV launch PIN
```

## PR 标题与描述格式

- PR 标题使用英文，简洁说明这次变更。例如：`fix(source): avoid duplicate quick-switch work`。
- PR 描述使用中文两段式，骨架内联如下（不引用既有 PR 作为格式来源）：

```markdown
Closes #N            <- 仅关联 issue 时保留

## 变更概览
1. **行为标题**
   - 用户可见的前后变化；涉及文件用反引号路径；docs 同步在本条内说明。
2. **行为标题**
   - ...

## 验证记录
- `命令` -> 字面结果（exit `0`）。
- 先红后绿的回归用表格：| 用例 | 旧代码失败现象 | 修复后 |。
```

- 按行为而非文件罗列；一个 PR 只解决一个目标。
- 不写未运行过的验证；新增常驻测试须先经维护者同意（不变量 11），未获批时写明实测方式与
  「常驻回归待核实」。

## Release 描述格式

中文发布说明，标题 `HGhubX vX.Y.Z`；骨架内联如下：

```markdown
# HGhubX vX.Y.Z

一句话概括本版主题；覆盖范围（标准版桌面/移动/HarmonyOS，或独立 Android TV 版）。

## 新增与优化
1. **行为标题（#N）**：用户可见效果与入口路径。

## 修复
1. **行为标题（#N）**：症状 -> 修复后行为。

## 安装与兼容提示
- 各平台产物与安装方式；升级/覆盖安装的数据保留行为；已知限制。

## 致谢
- 仅代码贡献者用裸 `@username`（勿加反引号，GitHub Release 会据此展示 Contributors 头像栏）；仅提 issue 的反馈者与 i18n 语言包翻译贡献者单独说明并用反引号 `` `username` ``（不带 `@`），避免误入代码 Contributors；无内容时整段删除。

## 验证
- 各平台 CI job 结果与 run id；实机/浏览器回归结论。
```

- 条目按行为编号加粗；issue 编号可引（issue 不随提交删除），不引 commit sha 作为说明来源。
- 无内容的段整段省略，不留空标题；不写未运行过的验证。
- 模板文件为 `docs/release-notes/TEMPLATE.md`（标准版）与 `docs/release-notes/tv/TEMPLATE.md`（TV 版）；正式正文分别写 `docs/release-notes/<tag>.md` 与 `docs/release-notes/tv/<tag>.md`，各自 release job 读它作正文。

## 其他文字（docs / lessons / UI 文案 / issue）

- 简体中文；全角标点 `，。；：（）`；UI 标签与按钮名用「」；代码、命令、路径、存储键用反引号。
- **不加无意义的副标题。** 桌面、手机、TV 的页面、面板和弹窗默认只保留主标题。不加口号、装饰性文案、
  重复标题或复述旁边按钮的说明。仅在能补充必要的状态、限制、操作方式或可见后果时保留辅助文字；
  不因此删掉错误提示、输入说明、无障碍标签或必要的确认文案。
- **副标题不写代码实现细节。** 页面标题下方和设置项说明只写用户能看到的效果、适用条件或下一步，
  不写框架、内部算法、回退链、接口名、启动参数或存储键。技术细节留在开发文档或专门的诊断界面。
  例如，「使用系统字体」下方如需说明，写「开启后使用系统默认界面字体」，不写「停用内置字体回退链」。
- 日期 `YYYY-MM-DD`；不编造 issue/PR/commit 编号；不确定写「待核实」。
- `docs/lessons.md` 行格式：`| 日期 | 主题 | 症状 | 根因 | 规则 | 回归测试或来源 |`，
  来源指向真实测试或代码路径；`docs/source-plugins/lessons.md` 行格式：
  `| 日期 | 主题 | 症状 | 根因 | 规则（抓取/解析必查） | 验证或对应工具 |`，须脱敏且遵守壳净度。
- 英文只出现在：PR 标题、commit subject、代码标识符、命令与字面输出、CI job 名。
- 风格规则一律内联模板自包含；历史提交/PR/Release 可能被改写或删除，不得作为格式定义的唯一来源。
