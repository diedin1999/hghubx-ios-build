# 安全政策

## 支持的版本

HGhubX 仅针对以下最新正式发布渠道提供安全修复：

| 渠道 | 标签格式 | 安全修复支持 |
| --- | --- | --- |
| 标准版（Windows/macOS/Linux/Android/iOS/HarmonyOS） | `v*`（最新正式版） | 支持 |
| Android TV 独立版 | `tv-v*`（最新正式版） | 支持 |
| 历史旧版本与测试构建产物 | 其余标签 / Actions 产物 | 不单独回溯维护，请升级至最新正式版 |

## 私下报告漏洞

**请勿在公开的 GitHub Issue、Pull Request 或讨论区披露未修复的安全漏洞细节、利用代码（PoC）或敏感凭据。**

1. 优先通过仓库的「Security」→「Advisories」→「Report a vulnerability」提交私密报告：
   `https://github.com/zxsos/HGhubX/security/advisories/new`
2. 若当前仓库尚未开启 GitHub 私有漏洞报告入口，请不要公开贴出漏洞详情；可先提交一条不含利用细节的联系说明（仅注明希望私下反馈安全问题）或联系维护者 `@zxsos` 建立私密沟通渠道。
3. 报告中请尽量提供：
   - 受影响的版本、构建渠道（标准版或 TV 独立版）与运行平台；
   - 漏洞所属模块与最小复现步骤；
   - 潜在安全影响评估，以及（如有）建议的修复方向；
   - 请务必对真实令牌、Cookie、代理账号密码与播放直链做脱敏处理。

维护者收到报告后会尽快确认复现、评估影响范围，并在修复完成后统筹发布更新与公告。

## 安全范围

以下客户端核心信任边界属于本项目重点关注的安全范围：

1. **QuickJS 视频源插件沙箱与导入链路**
   - 沙箱逃逸、越权访问宿主原语、绕过资源配额（内存/栈/超时/响应体积/KV 配额）或绕过 `manifest.network` 请求白名单；
   - Ed25519 自签验签绕过、分享口令/订阅清单解析异常，以及跨平台局域网互联 v2 与旧版 TV 推源/配对同步的鉴权或局域网子网限制（`ACTIVE_LAN_SUBNETS`：RFC1918、`192.0.0.0/24` 及本机直连局域网物理子网）绕过。
   - 相关契约见 [源包与宿主接口 v1](docs/source-plugins/host.md) 与 [视频源插件](docs/subsystems/source-plugins.md)。
2. **本地媒体桥接与 WebView 隔离**
   - `hg://` 自定义协议、iOS AVFoundation 与 HarmonyOS 原生直连媒体共用的 `media_http_origin()` capability loopback、Linux GStreamer `127.0.0.1:17650` loopback 的 `Origin`/`Host`/路由白名单（`/img`、`/hls`、`/seg`）绕过或开放代理风险；
   - CSP、导航守卫或 Tauri capability 权限边界绕过。
   - 相关契约见 [平台壳](docs/subsystems/platform-shells.md) 与 [代码标准](docs/code-standards.md)。
3. **网络策略、代理与 DNS 固定**
   - 严格安全模式下的 SSRF 防护绕过（访问普通内网/回环地址）、HTTPS 降级、逐跳重定向校验绕过或 DNS 重绑定绕过；
   - 令牌、Cookie、代理认证信息、播放直链或密钥意外写入日志、报错文本或诊断输出。
   - 相关契约见 [网络、代理与媒体](docs/subsystems/network-proxy-media.md) 与 [工程入口](AGENTS.md)。
4. **应用内更新与发布产物完整性**
   - 桌面端 Minisign 公钥验签、签名版本绑定或防降级保护绕过；
   - Android/TV 应用内 APK 下载来源限制、SHA-256 校验、签名校验或 `FileProvider` 边界绕过。
   - 相关契约见 [构建与发布](docs/subsystems/build-release.md) 与 [平台壳](docs/subsystems/platform-shells.md)。
5. **官方可下载语言包五层供应链防护**
   - **层 1 · PR 路径硬隔离**：`.github/workflows/i18n-packs-check.yml`（只读权限 `contents: read`）先以纯 `git diff --name-only` 拦截任何夹带 `i18n/packs/<locale>.json` 之外文件或触碰统一基准模板 `i18n/packs/zh-CN.json` 的外部翻译 PR（不运行 `pnpm install`）；
   - **层 2 · 受信任基准分支执行隔离**：通过路径检查后仅检出受信任 `github.base_ref` 安装依赖并运行校验脚本，通过 `git show` 导出 PR 语言包至临时目录送检，绝不执行 PR 分支代码或锁文件；
   - **层 3 · 静态防投毒/换皮扫描**：校验 9 字段 Schema（`hghubx-i18n-pack/v2`）、无 BOM UTF-8、≤ `512 KB`、点分语义键格式与统一基准模板 `zh-CN.json` 对齐、无重复键与原型污染键、未知键拦截、NFKC 规范化防全角 URL/裸域/协议绕过、`HGhubX` 品牌与 `PolyForm Noncommercial 1.0.0` 许可条款保护、脚本注入与控制/BiDi 欺骗字符拦截、占位符严格匹配及纯壳黑名单扫描；
   - **层 4 · 维护者审阅合并与受控发布**：经 `.github/CODEOWNERS`（`/i18n/ @zxsos`）审阅合并 `main` 后，由受保护环境 `i18n-packs-publish` 内的 `Publish i18n Packs` 工作流按源字节 1:1 发布 v2 内容寻址包 `<locale>.v2.<sha8>.json`、`registry.v2.json`（不放任意 URL）、可选 Ed25519 签名 `registry.v2.json.sig`、`template.v2.json` 与 `SHA256SUMS.v2.txt`（不触碰共存的历史 v1 资产）；
   - **层 5 · 客户端单一官方信任根与零第三方导入**：[`src-tauri/src/i18n_packs/`](src-tauri/src/i18n_packs/mod.rs) 仅从 `zxsos/HGhubX` Release `i18n-packs` 拼装下载地址，**刻意不提供第三方本地文件或任意 URL 语言包导入接口**；配置 `TRUSTED_KEYS` 后强制验证 `registry.v2.json.sig`（`ring::signature::ED25519`）与单调递增 `revision` 防回滚；在 `TRUSTED_KEYS` 为空的引导期强制双轨策略——`registry.v2.json` 仅直连官方 `github.com`（仅放行 `release-assets.githubusercontent.com`/`objects.githubusercontent.com` HTTPS 重定向，禁用镜像），加速镜像仅用于下载已由 `fileSha256` 锁定的 v2 包文件；落盘与读取隔离于 `<app_data_dir>/i18n/v2/`，均强校验体积、`hghubx-i18n-pack/v2` 语义键 Schema 与 `installed.json` 索引中的 `fileSha256`。
   - 相关契约见 [存储与偏好](docs/subsystems/storage-and-preferences.md) 与 [构建与发布](docs/subsystems/build-release.md)。

## 不在范围内

- 第三方视频源插件自身的业务脚本缺陷、上游站点可用性或第三方内容问题（HGhubX 为纯壳客户端，不内置任何在线视频源）；
- 用户显式开启 `--no-strict` 启动参数或在设置中手动关闭严格安全模式后的预期放宽行为；
- 未签名构建产物（iOS 未签名 `.ipa`、HarmonyOS 未签名 `.hap`）在系统安装时的常规签名提示；
- 来自非官方渠道的第三方修改版或二次打包产物。

## 发布产物校验

官方唯一发布渠道为 [GitHub Releases](https://github.com/zxsos/HGhubX/releases)。正式发布同时提供 `SHA256SUMS.txt` 校验清单，并由发布工作流生成 GitHub 构建溯源证明（SLSA Provenance）：

```sh
# Linux 校验下载产物
sha256sum -c SHA256SUMS.txt

# macOS 校验下载产物
shasum -a 256 -c SHA256SUMS.txt

# 通过 GitHub CLI 校验构建溯源证明
gh attestation verify <产物文件名> --owner zxsos
```
