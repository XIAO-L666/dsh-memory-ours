# Changelog

## 0.3.0 — 2026-12-30

「ours 套件」第一步：角色卡自带，不再依赖 soul-md，记忆与角色卡共用一个数据目录。

- 数据布局：`cards.json` + `cards/<id>.md` + `bindings.json`；scope 目录名即卡 id（`tech` / `ops` / `wechat`）。旧 `entries.jsonl` 里指向 soul-md 卡名的 scope 通过 `bindings.json` 的别名解析，不再依赖 profile 配置正则。
- 配置 `injectPersona`（默认 `false`）：开启后注册 `ours:persona` section，把当前会话/工作区解析到的角色卡正文原文注入系统提示；`none` 与未绑定都不注入。
- 新工具 `card_read`：读当前生效的卡（或按 id/名字/别名读指定卡），失败返回 `reason`。
- 宿主 HTTP API（同源，`/dsh-memory-ours/*`）：`state` / `cards` GET、POST、PUT、DELETE / `bindings` POST；写入串行化、先写临时文件再 rename、路径与别名冲突返回 4xx；依赖 `webServer` 服务（缺失时自动跳过注册）。
- 浏览器端 `client.js`：侧栏「角色卡」管理页（卡列表、新建/改名/别名/正文、删除二次确认、会话与工作区绑定切换）＋ 会话头部与新会话页的「角色卡」下拉。纯 `React.createElement`，零构建。
- `package.json`：`exports["./client"]`、`dsh.client.platform="web"`、`files` 加入 `client.js`。
- `GET /dsh-memory-ours/preview?card=<id|别名|none>`：按已保存内容预览「人设正文 + mem:core」及字数；管理页编辑器底部有「预览注入文本」。
- 自测新增第 11 节（假 `webServer` 捕获 prefix spec，假 req/res 走完全部 API、预览与错误分支）；总计 171 条断言全过。
- 修复（2026-12-31）：`PUT /cards` 遇到与显示名相同的别名不再 400——静默丢弃并落盘自愈（旧迁移脚本写过 `aliases:[name]`）；界面保存时同样先过滤。管理页拿不到当前会话 id 时，顶部状态 chip 仍显示「找不到绑定的会话 / 默认 scope global」降级字样（仅文案不准，不影响注入/保存）。

## 0.2.1 — 2026-12-30

- 默认数据目录改为 `$DSH_HOME/memory-ours`，首次访问自动复制旧库。会话和工作区绑定改由根目录的 `bindings.json` 管理，首次初始化可导入旧配置。

## 0.2.0 — 2026-11-29

结构化记忆的第一版完整形态。

### 写入

- `mem_entries_propose` / `mem_entries_confirm`：`pending → confirmed` 两步走，模型不能自己落笔。
- `mem_entries_append`：窄门，只收 `owner_quote`（主人的原话），跳过 pending。
- `mem_entries_update`：`expired` / `superseded` / 压缩正文；没有物理删除。
- 数据落 `<baseDir>/<scope>/entries.jsonl`，一 scope 一文件。

### 检索

- CJK 二元组切词 + BM25-lite（`k1=1.2`、`b=0.75`）+ topic 路，加权 RRF 融合（`w/(60+rank)`，bm25 1.0 / topic 0.6）。
- 证据门槛：查询里至少一个「出现于 ≤30% 条目」的词，否则整轮不说话。
- `mem_entries_rank` 只读解释：走了哪条路、命中哪些词、本轮会不会真注入。

### 注入

- `mem:recall`：`off` / `hint` / `auto` 三档；同轮去重；同 scope + 同 topic 冷却（默认 5 分钟）；`fail-open`。
- `mem:core`：常驻段，`order: 250`；`index` 档只给索引（每 topic 条数 + 最近 N 条 + 取全文的命令），`full` 档全文；`coreSkipTopics` 让档案只检索不常驻。
- 三面可见性：`pending` / `superseded` 默认不可见，`expired` 仍可检索但不注入。

### 其它

- `notify_session`：跨会话投递，走 Host 原生调度器（`schedule.create`），最快约 2 分钟，支持 `at: HH:MM`。
- 定时消息参与召回：拆掉投递壳后拿 `reminders_json` 正文当查询。
- 离线自检 `_selftest.mjs`：70+ 条断言，既查源码片段是否同源，也跑合成 fixture 的逻辑测试。

## 0.1.0 — 2026-11-08

- 初版：`mem_entries_propose` / `confirm` / `search` / `update` / `index` / `timeline` / `pointer` / `find_source`，按 scope 隔离、按月归集、按 session 指针回原文。
