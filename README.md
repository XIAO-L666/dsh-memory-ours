# dsh-memory-ours

[![selftest](https://github.com/XIAO-L666/dsh-memory-ours/actions/workflows/test.yml/badge.svg)](https://github.com/XIAO-L666/dsh-memory-ours/actions/workflows/test.yml)
[![release](https://img.shields.io/github/v/release/XIAO-L666/dsh-memory-ours)](https://github.com/XIAO-L666/dsh-memory-ours/releases)
[![license](https://img.shields.io/github/license/XIAO-L666/dsh-memory-ours)](LICENSE)

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的**结构化长期记忆**插件：记忆不是一段越写越长的 markdown，而是一条条可审、可查、可作废的条目。

> 一句话差别：别人做的是「把记忆写得更全」，这个插件先管「**什么时候不说话**」，再管「说什么」。

## 为什么不是又一个 memory.md

写 markdown 的记忆插件最后都会撞同一堵墙：

1. `core.md` 越写越长，注入预算（常见 8,000 字）早就超了，**尾部记忆从没进过上下文**，但没有任何提示；
2. 模型自己写进去的结论没人审，错的也会一直生效；
3. 全文注入 → 每轮都在付首 token 延迟和误注入的代价。

这个插件的取舍：

- **先落笔要人点头**：模型只能 `propose`（`pending`），`confirm` 由人执行。`append` 是唯一的窄门：只收主人的原话（`kind=owner_quote`）。
- **注入分档**：`off` / `hint`（只给一句「有 3 条可能相关」）/ `auto`（带正文）。默认 `hint`——先让人看见它在不在，再决定要不要开。
- **常驻段只给索引**：`mem:core` 默认是「每个 topic 多少条 + 最近 3 条 + 怎么取全文」，实测把我们自己的 6,308 字压到 1,210 字。
- **检索不是关键词匹配**：CJK 二元组 + BM25-lite + topic 路加权 RRF，外加**证据门槛**（查询里至少要有一个「只在 ≤30% 条目里出现」的词，否则整轮不说话）。
- **三面可见性**：`confirmed` 进索引/可注入/可检索；`expired` 仍可检索（作废≠删除，得留住为什么作废）；`pending` 和 `superseded` 默认不可见。

## 装

```bash
# 1) 放进 profile 的 vendor/ 下（或 npm i dsh-memory-ours）
mkdir -p "$DSH_HOME/profiles/<profile>/vendor"
cp -r dsh-memory-ours "$DSH_HOME/profiles/<profile>/vendor/"

# 2) 依赖里用 link: 指过去（不要直接写版本号，否则 pnpm 剪枝会把它移走）
#    profiles/<profile>/package.json
#    "dsh-memory-ours": "link:./vendor/dsh-memory-ours"

# 3) 在 profiles/<profile>/cordis.patch.yml 里加 insert 块（见同目录 cordis.patch.yml）
```

`dsh.profile.bundles` 里也要出现 `dsh-memory-ours`，否则不会加载。改源码要重启 DSH；**改配置是热加载**的。

## 数据目录与作用域

默认根目录是 `$DSH_HOME/memory-ours`。每个作用域的条目放在 `<scope>/entries.jsonl`，根目录下的 `bindings.json` 保存绑定。设置 `baseDir` 会同时改变条目、日志和绑定文件的位置。

```json
{
  "sessions": { "session-aaaaaaaa-1111-4111-8111-111111111111": "技术支持" },
  "workspaces": { "E:\\wechatdsh": "微信小助手" }
}
```

工具按 **显式 scope → 会话 ID → 工作区路径 → defaultScope** 选择作用域。工作区取会话的 `header.cwd` 或 `cwd`，按完整绝对路径匹配。Windows 盘符路径忽略大小写和分隔符差异。宿主只提供会话 ID 或没有绝对路径时跳过工作区，不使用进程目录。未绑定会话默认共享 `global`。

首次访问默认目录时，若新目录不存在且检测到旧版数据，插件会先复制整个旧库到临时目录，完成后再改名。旧库保留，已有新目录不会被合并或覆盖。复制失败时暂用旧库，后续访问重试。自定义目录不自动搬迁。

首次需要推导作用域且缺少 `bindings.json` 时，插件从各 profile 的 `cordis.patch.yml` 一次性导入旧版会话和工作区绑定（支持常规缩进块，跳过 `none`）。没有旧配置时生成上面的两个空映射。升级后请核对导入结果，之后直接编辑 JSON。要清空绑定请保留两个空映射，删除文件会再次触发导入。

每次解析都会检查文件元数据，缓存最长 15 秒。文件损坏时保留原文件并回落到 `defaultScope`，显式 scope 仍有效。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `baseDir` | `$DSH_HOME/memory-ours` | 数据目录，一 scope 一个 `entries.jsonl` |
| `defaultScope` | `global` | 会话和工作区均未匹配时的兜底作用域 |
| `maxContentChars` | `120` | 单条正文上限（超了直接拒，不截断） |
| `injectCore` | `false` | 是否注入 `mem:core` 常驻段（影子期先关） |
| `coreMaxChars` | `8000` | 常驻段预算 |
| `coreMode` | `index` | `index`（索引）/ `full`（全文） |
| `coreRecentPerTopic` | `3` | index 档每主题展示最近几条 |
| `coreSkipTopics` | `eac-archive` | 只检索、不常驻的 topic（逗号分隔） |
| `injection.mode` | `hint` | `off` / `hint` / `auto` |
| `injection.maxEntries` | `3` | 一轮最多注入几条 |
| `injection.maxChars` | `400` | 注入文字预算 |
| `injection.cooldownMinutes` | `5` | 同 scope + 同 topic 的冷却（避免连续几轮刷同一条） |
| `techSessionId` | `""` | `notify_session` 的默认目标；空则必须显式传 |
| `notifyMinAheadSeconds` | `120` | 投递最少提前多少秒 |
| `injectPersona` | `false` | 是否把会话/工作区绑定的角色卡正文作为 `ours:persona` 注入系统提示（默认关，避免与 soul-md 双注） |

## 工具

| 工具 | 作用 |
|---|---|
| `mem_entries_propose` | 提议一条（`pending`），带出处与 topic |
| `mem_entries_confirm` | 落笔或丢弃（`confirm` / `drop`） |
| `mem_entries_append` | 窄门：直接落一条主人的原话（`owner_quote`） |
| `mem_entries_update` | 作废 / 标被取代 / 压缩正文（不物理删除） |
| `mem_entries_search` | 关键词 / topic / 状态检索 |
| `mem_entries_index` | 各 topic 的概况（总数、待审、过期） |
| `mem_entries_timeline` | 按月归集（「上个月我说过什么」） |
| `mem_entries_topic` | 取整个 topic 的原文（按日期倒序） |
| `mem_entries_pointer` | 按条目里的会话指针回原文 |
| `mem_entries_find_source` | 给定日记行号，在会话日志里找出处候选 |
| `mem_entries_rank` | 只读：这一轮会命中什么、走哪条路、会不会真注入 |
| `mem_entries_core` | 只读：常驻段渲染出来长什么样（开 `injectCore` 前先看） |
| `notify_session` | 跨会话投递（走 Host 原生调度器，最快约 2 分钟） |
| `card_read` | 只读：读当前会话生效的角色卡（或按 `id` 读指定卡） |

## 角色卡（v0.3 起自带，不再依赖 soul-md）

角色卡和记忆条目住在同一个数据目录里：

```
$DSH_HOME/memory-ours/
  cards.json          卡列表：id / name / order / aliases
  cards/<id>.md       每张卡的正文（原样注入，不插值）
  bindings.json       sessions: { sessionId → 卡 id | "none" }；workspaces: { 路径 → 卡 id | "none" }
  <scope>/entries.jsonl
```

- **绑定优先级**：显式 scope > 会话绑定 > 工作区绑定（Windows 路径按大小写/分隔符归一）> `defaultScope`。卡的名字或别名都可以当绑定值，解析成卡 id 后，scope 目录名就是卡 id。
- **`none`**：这个会话/工作区不注入人设；记忆回落 `defaultScope`。
- **人设注入**：`injectPersona: true` 时注册 `ctx.systemPrompt.section({ name: "ours:persona", order: 0, interpolate: false })`，正文取当前解析到的卡的 `cards/<id>.md` 原文；不会把旧名/绑定值当字符串注进去。默认关。
- **管理界面**：侧栏「角色卡」页（增删改卡、别名、正文，「预览注入文本」看已保存的人设 + mem:core 与字数，列已有会话绑定与工作区绑定并可切换、可手输 session id 新增）＋ 聊天头部/新会话页的「角色卡」下拉。纯 React 手写、零构建，宿主侧同源 API：`GET /dsh-memory-ours/state`、`POST /dsh-memory-ours/cards`、`PUT /dsh-memory-ours/cards`、`DELETE /dsh-memory-ours/cards?id=`、`POST /dsh-memory-ours/bindings`、`GET /dsh-memory-ours/preview?card=`（需要 Host 提供 `webServer` 服务；没有则只不注册接口，其余功能不变）。
- **改卡**：改显示名不动 id，旧名留在 `aliases` 里即可让已有绑定继续生效；保存即写盘（先写临时文件再 rename）。删卡会删注册项、`cards/<id>.md` 和指向它的绑定，**条目目录保留不删**。
- **从旧库迁移**：`tools/migrate-cards-to-ours.mjs` 把 soul-md 的卡/绑定/scope 目录拷进 ours（先 `--dry-run`）；条目 scope 目录 `技术支持→tech`、`B站运营→ops`、`微信小助手→wechat`，`global` 与已归档不搬。迁移前会把整个数据目录备份成 `memory-ours-migrate-backup-<stamp>`。
- **部署 UI 改动需要重启 DSH**（客户端 bundle 只在启动时加载）；改 `config.injectPersona` 等配置是热加载的。

## 注入是怎么进 prompt 的

- **常驻**：`ctx.systemPrompt.context({ name: "mem:core" })`，`order: 250`。装配是同步的，所以正文由 `agent/inbox/claimed` 预渲染进缓存（60 秒节流），`text()` 只读缓存、永不读盘。
- **召回**：同一个 API，`name: "mem:recall"`、`order: 300`。命中后在系统提示尾部加一行 `[memory] 记忆里有 N 条可能相关的结论…`（`auto` 档还带正文）。
- 两处都 try/catch **fail-open**：记忆坏了不能把正常对话拖死。
- 定时消息（`source.kind === "schedule"`）也可以召回：插件的 `reminderQueryOf()` 会把投递壳拆掉，只用 `reminders_json` 里的正文当查询。

## 自检

```bash
npm test        # = node _selftest.mjs
```

离线运行、不需要实例：既断言 `src/index.js` 里真的有那几段关键代码（防止「测试过了、装进去的是另一份」），也用合成 fixture 跑一遍 scope 推导、时间线归集、提词与打分规则。目录迁移和绑定解析直接运行源码中的函数，测试数据仅写入临时目录。

## 兼容性

- DSH `0.2.2-rc.x` 起（用到 `systemPrompt.context`、`agent/inbox/claimed`、`schedule.create`、`sessionQuery.filterEvents`）；在 `0.4.0-rc.1` 上验证过 `webServer.register`（prefix 路由）与 `dsh.client` 前端加载。
- 需要 Host 提供 `@deepseek-ai/dsh-tools`；不需要额外依赖，纯 Node 内置模块。

## 许可

MIT
