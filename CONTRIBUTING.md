# 参与

这个插件的核心约束是「模型不能自己落笔」，所以它很小，但也因此改起来要小心：**任何绕过 `pending → confirmed` 的改动都不会被合**。

## 改之前

```bash
node --check src/index.js
node _selftest.mjs      # 70+ 条断言，不需要 DSH_HOME
```

两条都过再开 PR。CI 会在 Node 22 / 24 上跑同样的两条命令。

## 提 PR 时请说明

1. 你改的是哪一层：写入（`propose/confirm/append/update`）、检索（`rank`）、注入（`mem:recall`/`mem:core`）、还是工具描述；
2. 有没有动注入预算（`maxChars`、`maxEntries`、`coreMaxChars`）——动了就附一条「改前 / 改后」的实测字数；
3. 如果新增配置项：默认值必须是最保守的那个，且旧配置不写也能跑。

## 不接受的改动

- 让模型直接 `confirmed` 的路径（`append` 只收 `owner_quote`，这条是底线）；
- 注入层绕过生命周期直接读 `entries.jsonl` 原始行；
- 为了「记得更多」把 `coreMaxChars` 默认值调大——超过 8,000 字以后模型根本读不完，只是自我安慰；
- 引入向量库 / 外部服务作为默认依赖（可选插件可以，默认路径不行）。

## 版本与发布

- `src/index.js` 是唯一实现，`_selftest.mjs` 与它同源同步；
- 发版由维护者执行：改 `package.json` 版本 + `CHANGELOG.md` 增段 + 打 tag `vX.Y.Z` + GitHub Release；
- 破坏性变更（配置项改名、工具签名变化）必须写进 CHANGELOG 的「破坏性变更」小节。

## 报告问题

用 issue 模板，附上：DSH 内核版本（`0.2.x-rc.N`）、`dsh-memory-ours` 版本、`mem_entries_rank` 的输出、以及 `recall-log.jsonl` 里对应那两行（`claimed` / `assemble`）。有这两行，绝大多数「为什么没提示 / 为什么提示了」都能直接定位。
