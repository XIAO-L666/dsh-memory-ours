# Changelog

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
