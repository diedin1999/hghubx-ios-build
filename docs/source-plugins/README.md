# HGhubX 视频源插件开发指南

这里是 HGhubX 视频源插件 v1 的开发入口。插件负责把上游内容转换成统一数据；HGhubX 负责页面、播放器、收藏与历史、授权网络和软件平台适配。站点的解析规则留在插件里，不写进客户端。

| 需要做什么 | 从这里开始 |
| --- | --- |
| 按步骤开发/优化一个源、避坑与交付前自检（推荐 AI 与新手先读） | [开发流程与自检清单](checklist.md) |
| 抓取/写源前必查高频踩坑，排查到新坑持续追加记录 | [制源教训库](lessons.md) |
| 创建、打包、导入和更新一个源 | 本页 |
| 导入 MoonTV/LunaTV 订阅或同步到电视 | [站点订阅兼容](#站点订阅兼容) |
| 查首页、搜索、详情、播放及扩展接口 | [插件方法参考](methods.md) |
| 查网络、存储、签名、包格式和限额 | [包格式与宿主接口](host.md) |
| 给编辑器加类型提示 | [v1 类型声明](../../sdk/source-plugin/v1/index.d.ts) |
| 找可复制的目录与完整示例 | [离线示例源](../../examples/sources/demo-offline/) |

## 1. 从离线示例开始

从项目根目录执行以下命令。只需要项目使用的 Node.js，不用构建或启动 HGhubX。

```sh
cp -R examples/sources/demo-offline my-source
node scripts/pack-source.mjs my-source --check
node scripts/verify-source.mjs my-source --search "示例"
node scripts/pack-source.mjs my-source --out-dir /tmp/hghubx-source-out
```

开发自己的源时，先改 `manifest.json` 里的 `id`、`name`、`author` 和 `version`。源 ID 一经使用应保持不变；已有收藏与历史通过它区分不同源。入口 `source.js` 用 `module.exports` 导出同步或异步函数，目录中路径由 `runtime.entry` 指定。插件无法直接使用 Node.js、浏览器的 `fetch` 或文件系统；访问上游应使用 [`host.fetch`](host.md#宿主接口)。

需要 JavaScript 类型提示时，把 [`index.d.ts`](../../sdk/source-plugin/v1/index.d.ts) 复制成源目录里的 `hghubx-source.d.ts`，编辑 `source.js` 时可写：

```js
/** @satisfies {import("./hghubx-source").SourcePlugin} */
const source = {
  search({ q, page, size }) {
    return { items: [], pagination: { page, pages: 1, size, total: 0 }, keyword: q };
  },
  detail({ id }) {
    throw new Error(`找不到影片（ID：${id}）`);
  },
};
module.exports = source;
```

这段只展示方法类型；复制离线示例才能获得可浏览的目录。发布运行脚本是普通 JavaScript，类型文件不打进包。

## 2. 按需声明能力

- v1 的核心是 `search`、`detail` 和在线源的 `playback`。给 `search`、`detail.episodes` 声明 `true`；在线源至少声明一种实际支持的播放格式。若三类网络地址全为空，允许像示例一样声明不支持播放。
- 只声明已实现的首页、分类、榜单、帖子、账号和线路功能。相应的方法和返回形状见[方法参考](methods.md)。不要用空对象假装方法已实现。
- `capabilities.search` 在 v1 只有布尔值，不能声明“仅按番号”。如果源只支持精确编号，在源说明里明确写出来；不要把客户端的通用搜索提示当成已实现的功能。
- 同一影片在首页、搜索、详情、历史和收藏中使用同一正整数 ID，且必须在 JavaScript 的安全整数范围内。重启、换线路、更新源后，旧 ID 仍应可用；详情与播放不可要求用户先刷到对应列表重新建立映射。

## 3. 预检、打包和导入

| 操作 | 命令 |
| --- | --- |
| 自动实探目标站点（接口、加密、封面与播放流） | `node scripts/probe-site.mjs "https://example.com"` |
| 一键严格沙箱验收并打包成品 JSON + 分享口令 | `node scripts/verify-source.mjs my-source --search "关键词" --pack ./out` |
| 仅预检开发目录（离线结构与语法） | `node scripts/pack-source.mjs my-source --check` |
| 仅打包 JSON 和分享口令文件 | `node scripts/pack-source.mjs my-source --out-dir /tmp/hghubx-source-out` |
| 自签后打包 | `node scripts/pack-source.mjs my-source --key-file /path/to/source-private.pem --key-id my-source --out-dir /tmp/hghubx-source-out` |
| 预检已打包的 JSON 成品 | `node scripts/pack-source.mjs --check-package /tmp/hghubx-source-out/你的源ID-v1.0.0.json` |

预检离线进行，检查 v1 包约束和 JavaScript 语法，**不执行插件、不请求上游、也不拦截 Node 独有全局对象**（如 `URL`、`fetch`、`atob`、`Buffer`、`console`）。成品附有公钥时还会核对当前 v1 签名载荷；签名匹配不等于客户端信任发布者。语法预检用 Node.js，客户端仍以 QuickJS 实际运行结果为准。

客户端在「导入视频源」接收 JSON、分享口令（`hghubx-src://` / `hghubx-bundle://`）或 HTTPS 链接，支持直接选本地 `.json`/`.hgsrc` 文件，也支持跨平台 `hghubx://import?url=<HTTPS链接>` 深链唤起（深链会先弹出预览卡片展示名称、版本、安装/更新状态、作者、签名指纹、能力与域名，预览阶段只做静态校验与 Ed25519 验签、**不执行 `init()`**，用户确认后直接安装内存暂存包而不二次拉取远端）。TV 也可用局域网互联或局域网推源导入。导入后，从源管理激活要核对的源。标准版的「检测」会对默认列表入口（`home`/`posts`/`hotTags`/`rank`）要求返回至少 1 条条目（空数组判为未通过，仅 `search` 允许有效空结果），但它仍不代替搜索、详情、播放和更新的完整验收。

发布或交付前，先对照[制源教训库](lessons.md)规避抓取与解析高频坑，再按[开发流程与验收清单](checklist.md#参考-e交付前自检清单)完成**严格沙箱实测**、**封面魔数/解密核验**与**播放真链探活**，逐项核对（如排查到新的通用抓取/解析坑，同步脱敏追加到[制源教训库](lessons.md)）：

1. 列表、搜索命中、正常无结果、上游失败各一次；多页列表继续加载时没有重复 ID。
2. 从新列表、历史和收藏分别打开同一影片；重启后不先刷新列表，再打开原记录。
3. 从已有源覆盖安装同 ID 的较高版本，检查旧记录依然能打开；有上一版本时核对「回滚」。
4. 对有线路、账号或媒体的源，在要支持的标准版或 TV 端核对相应行为。错误和日志只写脱敏的状态，不写凭据、直链或查询参数。

## 4. 分发、更新与兼容

- 可分发 JSON 文件、分享口令，或将 JSON 放在稳定 HTTPS 路径供导入。私钥只留在签发环境，不随包分发，也不要放进仓库。
- 手动更新可覆盖导入同 ID 的新包；若提供 `updateUrls`，应用可检查并自动应用更新。远端包必须同 ID，且版本必须符合三段数字（如 `1.0.0`）并严格高于已安装版本（比较时忽略 `-prerelease` 后缀）；镜像应同步更新，避免旧响应挡住新版本。
- 二次覆盖不能依赖清源状态；同 ID 安装/更新保留旧状态。移除源会删除它的插件状态，可能导致旧记录打不开，**不要把移除重装当成迁移步骤**。
- v1 现有源继续使用 `schemaVersion: 1` 和 `apiVersion: "1"`。新增能力或变更方法不能只改文档，应同步宿主、类型、示例并明确兼容策略。

### 站点订阅兼容

HGhubX 支持两种接入方式，格式不互换：

| 入口 | 用途 |
| --- | --- |
| **HGhubX v1 脚本插件** | 含 `manifest` 和 `code` 的单源包，支持 JSON、分享口令或 HTTPS 链接。自定义搜索、详情、播放等行为时使用这一格式。 |
| **MacCMS 站点订阅** | 导入 MoonTV/LunaTV 的 `api_site` 清单，或兼容的 TVBox `sites` 清单。内置适配器把选中的站点分别安装为独立源；不会持续同步原订阅，也不会跨站聚合搜索。 |

**支持的编码：**裸 JSON、Base64、Base64URL、Base58。可粘贴清单内容、选择文件，或填写返回清单的 HTTPS 链接。
MoonTV/LunaTV 的 `api_site` 读取站点的 `api`、`name`，缺少名称时使用站点键。TVBox `sites` 仅选取
`type: 1` 或 `api` 地址包含 `/provide/vod` 的条目。两类都只导入符合网络规则的 HTTPS MacCMS v10 JSON 接口，
不运行 TVBox 的 JAR 或扩展爬虫。

**网页详情限制：**HGhubX 的 MacCMS 适配器**不读取 `api_site.*.detail`，也不会用它抓取网页详情**。
详情、选集和播放依赖 MacCMS JSON 接口本身提供的数据；若站点只靠网页补齐这些信息，能导入也不代表能正常播放。

**手机/电脑：**打开「设置」→「视频源与连接」→「视频源」，在「导入视频源」提交清单，在「订阅清单」勾选站点并点「导入所选」。

**电视：**不能直接导入原始订阅清单。先在手机或电脑标准版导入要同步的站点，并让两台设备连到同一局域网；
在电视端打开首次使用的「导入视频源」，或进入「设置」→「局域网互联」查看发现态、二维码或 4 位连接码。
在标准版打开「设置」→「局域网互联」，点击发现到的电视设备（或扫码 / 输入 `IP:端口` 与连接码）完成配对后，即可在「传视频源」中勾选推送单个或多个已安装源（若源站需要站点 Cookie 或人工过检，可按需勾选默认关闭的「附带站点 Cookie」，或在已连设备卡片一键「推送站点 Cookie」通过加密局域网通道定向同步至电视）。
手上已有单个 v1 源包或分享口令时，也可通过旧版浏览器推源页直接推送该包。

具体识别规则见[订阅解析](../../src-tauri/src/source/subscription.rs)。

设计背景见 [RFC 0001](../rfc/0001-source-contract.md)。实施细节以[源插件子系统](../subsystems/source-plugins.md)列出的代码为准。
