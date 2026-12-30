/**
 * dsh-memory-ours — 条目化记忆（《记忆插件设计.md》P0）
 *
 * 硬规则（运营 2026-11-08 拍板）：
 *   1. 工具名不许叫 memory_*，一眼分得开
 *   2. 一件事只许一处权威：进了条目的东西不抄回 core.md
 *   3. 数据按 scope 隔离，不是一个大池子
 *   4. propose 只提议，落笔要 confirm；不自动删已落笔条目
 *   5. 冲突只提示不阻断；只在同一 topic 内做关键词粗筛
 */
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import {
  constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, isAbsolute, normalize, win32 } from "node:path";
import z from "@deepseek-ai/schemastery";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { defineTool } from "@deepseek-ai/dsh-tools";

// sessionQuery 必须声明在这里：cordis 不让插件私自取未声明的服务（否则报
// "cannot get property sessionQuery without inject"）。它只在 pointer 回原文时用。
// schedule 同理：notify_session 用到 Host 的 ctx.schedule 服务，不声明就取不到。
// systemPrompt 同理：注入层的 mem:recall 走 ctx.systemPrompt.context，少声明会在挂载时抛错。
export const inject = ["tools", "sessionQuery", "schedule", "systemPrompt"];

export const Config = z.object({
  baseDir: z.string().default(""),
  defaultScope: z.string().default("global"),
  maxContentChars: z.number().default(120),
  conflictMinOverlap: z.number().default(3),
  // 跨会话投递的默认目标会话：留空则 notify_session 必须显式传 sessionId（别把某个人的会话 id 写进发布版）
  techSessionId: z.string().default(""),
  // 最快多少秒后送达（调度器不接受太近的时刻）
  notifyMinAheadSeconds: z.number().default(120),
  // 注入层（2026-11-28 主人拍板：先开 hint 档；2026-11-29 补 auto 档）
  //   off  —— 一句都不加
  //   hint —— 每轮最多一行「有 N 条相关结论」，不塞正文（默认）
  //   auto —— hint 之外再带最多 maxEntries 条正文；总长硬顶 maxChars；同轮只注一次；同 topic 冷却 cooldownMinutes
  injection: z.object({
    mode: z.string().default("hint"),
    maxEntries: z.number().default(3),
    maxChars: z.number().default(400),
    cooldownMinutes: z.number().default(5),
  }),
  // 常驻 core 段（2026-11-29 加）：把已确认条目渲染成「我的底子」塞进系统提示，
  //   false —— 只提供 mem_entries_core 预览，不注入（影子期默认）
  //   true  —— 每次装配注入，预算 coreMaxChars，按 topic 分组、逐条带 id
  injectCore: z.boolean().default(false),
  coreMaxChars: z.number().default(8000),
  // core 段不展开哪些 topic（逗号分隔）。默认把 eac-archive 排掉：
  // 档案是「查得到」而不是「常驻」，否则 81 条历史会把现行结论挤出预算。
  coreSkipTopics: z.string().default("eac-archive"),
  // core 段的渲染方式（2026-11-29 P3）：
  //   full  —— 每条都铺开（旧行为，55 条占 6308/8000 字，再攒就截尾）
  //   index —— 每主题只给「条数 / 字宽 + 最近 coreRecentPerTopic 条」，其余靠 mem_entries_topic 取
  // 为什么是索引：人的回忆是「按线索重建」，不是把全文复现一遍；
  // 常驻的应该是线索（哪类事、有多厚、最近动过什么），正文在用到时再取。
  coreMode: z.string().default("index"),
  coreRecentPerTopic: z.number().default(3),
});

const STATUSES = ["pending", "confirmed", "expired", "superseded"];
const KINDS = ["owner_quote", "inference"];

export function apply(ctx, config) {
  // ── 路径与时间 ────────────────────────────────────────────────
  // 首次访问先在同一文件系统内复制，完成后再发布整个目录。
  let readyDir;
  const baseDir = () => {
    const custom = String(config?.baseDir ?? "").trim();
    if (custom) return custom;
    if (readyDir) return readyDir;
    const home = resolveDshHome();
    const dest = join(home, "memory-ours");
    const old = join(home, "soul-md", "memory-ours");
    let stage;
    try {
      if (!statSync(dest, { throwIfNoEntry: false }) && statSync(old, { throwIfNoEntry: false })?.isDirectory()) {
        stage = mkdtempSync(join(home, ".memory-ours-"));
        cpSync(old, stage, { recursive: true, verbatimSymlinks: true });
        renameSync(stage, dest);
        stage = undefined;
      }
      readyDir = dest;
    } catch {
      // 另一个实例可能已迁完。否则暂用原库，下次访问重试，避免创建空目标挡住迁移。
      return existsSync(dest) ? dest : old;
    } finally {
      if (stage) {
        try { rmSync(stage, { recursive: true, force: true }); } catch {}
      }
    }
    return readyDir;
  };

  const sanitizeScope = (scope) => {
    const raw = String(scope ?? "").trim();
    const use = raw || String(config?.defaultScope ?? "global").trim() || "global";
    return use.replace(/[\\/:*?"<>|\s]+/g, "_");
  };

  // 只在首次创建绑定文件时导入旧配置。先按插件缩进切段，兼容 insert 下的嵌套列表。
  const importProfile = (yaml, bindings) => {
    const lines = yaml.split(/\r?\n/);
    const start = lines.findIndex(line => /^\s*(?:-\s+)?name:\s*['"]?dsh-soul-md['"]?\s*(?:#.*)?$/.test(line));
    if (start < 0) return;
    const indent = lines[start].indexOf("name:");
    const section = [lines[start].trim()];
    // 只提取配置直接子项，避免误读多行正文中同名的示例。统一缩进后再切块。
    let inConfig = false, keyDepth, mapping;
    for (const line of lines.slice(start + 1)) {
      if (/^\s*(#|$)/.test(line)) continue;
      const depth = line.search(/\S/);
      const text = line.trim();
      if (depth < indent || (depth === indent && text.startsWith("- "))) break;
      if (depth === indent) {
        inConfig = /^config:\s*(?:#.*)?$/.test(text);
        continue;
      }
      if (!inConfig) continue;
      keyDepth ??= depth;
      if (depth === keyDepth) {
        mapping = /^(sessions|workspaces):\s*(?:#.*)?$/.exec(text)?.[1];
        if (mapping) section.push("    " + mapping + ":");
      } else if (mapping) {
        section.push("      " + text.replace(/^["'](session-[\w-]+)["']\s*:/, "$1:"));
      }
    }
    const raw = section.join("\n");
    const seg = /name:\s*['"]?dsh-soul-md['"]?([\s\S]*?)(?:\n-\s+id:|\n-\s+insert:|$)/.exec(raw);
    if (!seg) return;
    const block = /sessions:\s*(?:\n([\s\S]*?))?(?=\n\s{0,4}\w+:|\n-\s|\s*$)/.exec(seg[1]);
    const valueOf = text => text.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();
    for (const line of (block?.[1] ?? "").split("\n")) {
      const t = /^\s*(session-[0-9a-zA-Z-]+)\s*:\s*(.+?)\s*$/.exec(line);
      if (!t) continue;
      const value = valueOf(t[2]);
      if (value && value !== "none") bindings.sessions[t[1]] = value;
    }
    const workspaces = /^\s*workspaces:[ \t]*(?:#.*)?\n((?:[ \t]{6,}.+(?:\n|$))*)/m.exec(seg[1]);
    for (const line of (workspaces?.[1] ?? "").split("\n")) {
      const pair = /^\s*(.+?)\s*:\s+(.+?)\s*$/.exec(line);
      if (!pair) continue;
      const path = valueOf(pair[1]).replace(/\\\\/g, "\\");
      const value = valueOf(pair[2]);
      if (path && value && value !== "none") bindings.workspaces[path] = value;
    }
  };

  const seedBindings = (dir, file) => {
    const bindings = { sessions: {}, workspaces: Object.create(null) };
    const profiles = join(resolveDshHome(), "profiles");
    if (statSync(profiles, { throwIfNoEntry: false })?.isDirectory()) {
      for (const d of readdirSync(profiles, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        try {
          importProfile(readFileSync(join(profiles, d.name, "cordis.patch.yml"), "utf8"), bindings);
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
    }
    mkdirSync(dir, { recursive: true });
    const tmp = mkdtempSync(join(dir, ".bindings-"));
    try {
      const source = join(tmp, "bindings.json");
      writeFileSync(source, JSON.stringify(bindings, null, 2) + "\n");
      // 独占创建，不能覆盖并发生成或用户刚写入的文件。
      copyFileSync(source, file, constants.COPYFILE_EXCL);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  const workspaceKey = path => {
    if (typeof path !== "string" || !path.trim()) return "";
    const p = path.trim();
    if (win32.isAbsolute(p) && !p.startsWith("/")) return win32.normalize(p).replace(/\\$/, "").toLowerCase();
    return isAbsolute(p) ? normalize(p).replace(/\/$/, "") || "/" : "";
  };

  let bindingCache;
  const bindingsOf = () => {
    try {
      const dir = baseDir();
      const file = join(dir, "bindings.json");
      let info = statSync(file, { throwIfNoEntry: false });
      if (!info) {
        seedBindings(dir, file);
        info = statSync(file);
      }
      const key = [file, info.ino, info.size, info.mtimeMs, info.ctimeMs].join("|");
      const now = Date.now();
      if (bindingCache?.key === key && now - bindingCache.at < 15000) return bindingCache;
      const data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      const mapping = (obj, keyOf) => {
        const map = new Map();
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) return map;
        for (const [name, value] of Object.entries(obj)) {
          const k = keyOf(name);
          if (k && typeof value === "string" && value.trim()) map.set(k, value.trim());
        }
        return map;
      };
      bindingCache = { key, at: now, sessions: mapping(data.sessions, s => s.trim()),
        workspaces: mapping(data.workspaces, workspaceKey) };
      return bindingCache;
    } catch {
      bindingCache = undefined;
      return null;
    }
  };

  // 同步装配（包括未触发 claimed 的定时提醒）和异步工具共用同一份快照。
  const scopeForSync = (explicitScope, exec, claimedCwd) => {
    const explicit = String(explicitScope ?? "").trim();
    if (explicit) return sanitizeScope(explicit);
    const bindings = bindingsOf();
    try {
      const s = exec?.agent?.session;
      const sid = String(typeof s === "string" ? s : s?.id ?? "").trim();
      const sessionScope = bindings?.sessions.get(sid);
      if (sessionScope) return sanitizeScope(sessionScope);
      return sanitizeScope(bindings?.workspaces.get(workspaceKey(s?.header?.cwd ?? s?.cwd ?? claimedCwd)));
    } catch {
      return sanitizeScope("");
    }
  };
  const scopeFor = async (explicitScope, exec) => scopeForSync(explicitScope, exec);

  const fileOf = (scope) => join(baseDir(), sanitizeScope(scope), "entries.jsonl");

  const pad = (n) => String(n).padStart(2, "0");
  const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const stampOf = () => {
    const d = new Date();
    return `${dayOf(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const newId = () => {
    const d = new Date();
    const tail = Math.random().toString(36).slice(2, 6);
    return `m-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${tail}`;
  };

  // ── 存取 ──────────────────────────────────────────────────────
  const load = async (scope) => {
    let raw = "";
    try {
      raw = await readFile(fileOf(scope), "utf8");
    } catch (e) {
      if (e && e.code === "ENOENT") return [];
      throw e;
    }
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t));
      } catch {
        // 坏行跳过：宁可少一条，也不要整个文件读不开
      }
    }
    return out;
  };

  const loadSync = (scope) => {
    let raw = "";
    try {
      raw = readFileSync(fileOf(scope), "utf8");
    } catch (e) {
      if (e && e.code === "ENOENT") return [];
      throw e;
    }
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t));
      } catch {
        // 坏行跳过
      }
    }
    return out;
  };

  const save = async (scope, entries) => {
    const file = fileOf(scope);
    await mkdir(dirname(file), { recursive: true });
    const body = entries.map((e) => JSON.stringify(e)).join("\n");
    await writeFile(file, body ? `${body}\n` : "", "utf8");
  };

  // ── 关键词与过期 ──────────────────────────────────────────────
  const tokensOf = (text) => {
    const s = String(text ?? "").toLowerCase();
    const out = new Set();
    for (const w of s.match(/[a-z0-9]{2,}/g) ?? []) out.add(w);
    for (const seg of s.match(/[\u4e00-\u9fa5]+/g) ?? []) {
      if (seg.length === 1) {
        out.add(seg);
        continue;
      }
      for (let i = 0; i + 2 <= seg.length; i++) out.add(seg.slice(i, i + 2));
    }
    return out;
  };

  const overlapOf = (a, b) => {
    let n = 0;
    for (const t of a) if (b.has(t)) n++;
    return n;
  };

  const ttlDays = (value) => {
    const s = String(value ?? "").trim().toLowerCase();
    if (!s || s === "never" || s === "permanent") return null;
    const m = /^(\d+)\s*d$/.exec(s);
    return m ? Number(m[1]) : null;
  };

  const isExpired = (e) => {
    if (e.status === "expired" || e.status === "superseded") return true;
    const days = ttlDays(e.expires_after);
    if (!days) return false;
    const base = e.date_effective || e.date_spoken;
    if (!base) return false;
    const t = Date.parse(`${base}T00:00:00`);
    if (Number.isNaN(t)) return false;
    return Date.now() > t + days * 86400000;
  };

  // 存「会话 id + seq + 摘句」：单靠 seq 不够稳（JSONL 多代文件、格式迁移会挪位置），摘句用来核对
  const buildRef = (sessionArg, seqArg, fallbackText) => {
    const sessionId = String(sessionArg ?? "").trim();
    const seq = Number(seqArg);
    if (!sessionId || !Number.isInteger(seq) || seq < 0) return null;
    return { sessionId, seq, time: "", excerpt: String(fallbackText ?? "").slice(0, 60) };
  };

  // 懒加载文本提取器：解析不到这个包也不该让整个插件起不来
  let extractText = null;
  let extractTried = false;
  const textOf = async (event) => {
    if (!extractTried) {
      extractTried = true;
      try {
        const mod = await import("@deepseek-ai/dsh-session-query");
        extractText = typeof mod.extractSessionEventText === "function" ? mod.extractSessionEventText : null;
      } catch {
        extractText = null;
      }
    }
    try {
      return extractText ? String(extractText(event) ?? "") : "";
    } catch {
      return "";
    }
  };

  const view = (e) => ({
    id: e.id,
    content: e.content,
    kind: e.kind,
    status: e.status,
    topic: e.topic,
    scope: e.scope,
    date_spoken: e.date_spoken,
    date_effective: e.date_effective,
    expires_after: e.expires_after,
    source: e.source,
    quote: e.quote ?? "",
    pointer: e.pointer ?? "",
    ref: e.ref ?? null,
    superseded_by: e.superseded_by ?? "",
    author_session: e.author_session ?? "",
  });

  const schema = { type: "object", additionalProperties: true };

  // ── 注入层（P0：hint 档） ─────────────────────────────────────
  // 三条依据（2026-11-28 读源码 + 调研，不是猜的）：
  //   1) 时序：DSH 装配 prompt 发生在 agent/pre-step **之前**，所以「本轮该提示什么」
  //      必须在 agent/inbox/claimed 里算好；
  //      在 agent/pre-step 里插消息到不了模型（deja 实测）。
  //   2) 通道：ctx.systemPrompt.context({ text: fn }) 是 runtime context，text 可为函数、
  //      每次装配现算；persona 若设 complete:true 会清空别的 section，这里只用 context。
  //   3) 默认只给 hint：一行提示、零条正文、几乎零 token。auto 档留到 P2。
  const injectCfg = () => ({
    mode: String(config?.injection?.mode ?? "hint").trim() || "hint",
    maxEntries: Math.max(1, Math.min(10, Number(config?.injection?.maxEntries ?? 3))),
    maxChars: Math.max(40, Math.min(1600, Number(config?.injection?.maxChars ?? 400))),
    cooldownMinutes: Math.max(0, Math.min(1440, Number(config?.injection?.cooldownMinutes ?? 5))),
  });

  // 装配可能只给会话 ID，保留 claimed 取到的工作区以便重新解析绑定。
  const recallState = new Map();
  // scope|topic -> 上次注入时刻（同 topic 冷却）
  const topicCooldown = new Map();
  // session -> { turn, ids }（同一轮不重复注入）
  const injectedAt = new Map();

  const hintOf = (hits) => {
    if (!hits || !hits.length) return "";
    const topics = [...new Set(hits.map((h) => h.topic))].slice(0, 4).join(" / ");
    return `[memory] 记忆里有 ${hits.length} 条可能相关的结论（topic: ${topics}）。要细节用 mem_entries_search 查；没查过的不要当已知。`;
  };

  // 纯函数：挑出这一轮该提示的条目（同 topic 冷却期内跳过）
  const pickHits = (st, m, now) => {
    const cd = Math.max(0, Number(m.cooldownMinutes ?? 0)) * 60000;
    if (cd <= 0) return st.hits.slice();
    return st.hits.filter((h) => {
      const t = topicCooldown.get(`${st.scope}|${h.topic}`);
      return !t || now - t >= cd;
    });
  };

  // 纯函数：拼出这一轮注入的文字（hint 一行；auto 再加 ≤maxEntries 条正文，硬顶 maxChars）
  const composeRecall = (kept, m) => {
    if (!kept.length) return "";
    let text = hintOf(kept);
    if (m.mode === "auto") {
      // 正文按预算追加：先 hint，再逐条塞，塞不下就停（硬顶，绝不超 maxChars）
      const budget = Math.max(0, m.maxChars - text.length);
      let used = 0;
      const lines = [];
      for (const h of kept.slice(0, m.maxEntries)) {
        const body = String(h.content ?? "").trim();
        if (!body) continue;
        const line = `· [${h.topic}] ${h.id}：${body}`;
        if (used + line.length + 1 > budget) break;
        lines.push(line);
        used += line.length + 1;
      }
      if (lines.length) text += `\n${lines.join("\n")}`;
    }
    return text.slice(0, m.maxChars);
  };


  // ── 检索打分（P1）：BM25-lite + 加权 RRF ────────────────────
  // 语料 = 本 scope 里「可注入」的条目（confirmed 且未过期），不建索引、不引依赖。
  // 两路召回：词面 BM25 / topic 精确命中；RRF 融合，避免一个自信的错命中压掉另一路。
  const BM25_K1 = 1.2;
  const BM25_B = 0.75;
  const RRF_K = 60;
  const RRF_W = { bm25: 1.0, topic: 0.6 };

  // 与 tokensOf 同一套切词，但保留重复（BM25 要词频）
  const termsOf = (text) => {
    const s = String(text ?? "").toLowerCase();
    const out = [];
    for (const w of s.match(/[a-z0-9]{2,}/g) ?? []) out.push(w);
    for (const seg of s.match(/[\u4e00-\u9fa5]+/g) ?? []) {
      if (seg.length === 1) {
        out.push(seg);
        continue;
      }
      for (let i = 0; i + 2 <= seg.length; i++) out.push(seg.slice(i, i + 2));
    }
    return out;
  };

  const topicTokens = (topic) => {
    const s = String(topic ?? "").toLowerCase();
    const out = new Set();
    for (const w of s.split(/[^a-z0-9\u4e00-\u9fa5]+/)) if (w) out.add(w);
    return out;
  };

  // 只吃 confirmed 且未过期——pending 的提议绝不能进注入。
  const rankHits = async (query, scope, limit) => {
    const qTerms = termsOf(String(query ?? "").slice(0, 2000));
    if (!qTerms.length) return [];
    const qSet = new Set(qTerms);
    const entries = await load(scope);
    const docs = [];
    for (const e of entries) {
      if (e.status !== "confirmed") continue;
      if (isExpired(e)) continue;
      const terms = termsOf(`${e.topic ?? ""} ${e.content ?? ""} ${e.quote ?? ""}`);
      if (!terms.length) continue;
      const tf = new Map();
      for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1);
      docs.push({ e, tf, len: terms.length });
    }
    if (!docs.length) return [];

    const N = docs.length;
    const avgLen = docs.reduce((s, d) => s + d.len, 0) / N || 1;
    const df = new Map();
    for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    const idfOf = (t) => Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));

    const topicHitOf = (e) => {
      const tt = topicTokens(e.topic);
      if (!tt.size) return false;
      return [...tt].every((t) => qSet.has(t) || qSet.has(t.slice(0, 2)));
    };
    const anyTopic = docs.some((d) => topicHitOf(d.e));

    // 证据门槛：查询里至少有一个「够特别」的词（出现于 ≤30% 条目）。
    // 全是「这个 / 可以 / 记得」这类泛词时宁可不说话——错一次提示比少一次提示更贵。
    const specificMax = Math.max(1, Math.floor(N * 0.3));
    const specific = [...qSet].filter((t) => (df.get(t) ?? 0) > 0 && (df.get(t) ?? 0) <= specificMax);
    if (!specific.length && !anyTopic) return [];

    const rows = docs.map((d) => {
      let bm25 = 0;
      const matched = [];
      for (const t of qSet) {
        const f = d.tf.get(t) ?? 0;
        if (!f) continue;
        matched.push(t);
        bm25 += (idfOf(t) * (f * (BM25_K1 + 1))) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (d.len / avgLen)));
      }
      return { e: d.e, bm25, matched, topic: topicHitOf(d.e) };
    });

    const dayOf = (e) => String(e.date_effective || e.date_spoken || "");
    const byBm25 = rows.filter((r) => r.bm25 > 0).sort((a, b) => b.bm25 - a.bm25);
    const byTopic = rows.filter((r) => r.topic).sort((a, b) => dayOf(b.e).localeCompare(dayOf(a.e)));

    const fused = new Map();
    const add = (r, w, i, route) => {
      const cur = fused.get(r.e.id) ?? { r, score: 0, routes: [] };
      cur.score += w / (RRF_K + i + 1);
      cur.routes.push(route);
      fused.set(r.e.id, cur);
    };
    byBm25.forEach((r, i) => add(r, RRF_W.bm25, i, "bm25"));
    byTopic.forEach((r, i) => add(r, RRF_W.topic, i, "topic"));

    return [...fused.values()]
      .sort((a, b) => b.score - a.score || b.r.bm25 - a.r.bm25)
      .slice(0, limit)
      .map(({ r, score, routes }) => ({
        id: r.e.id,
        topic: r.e.topic,
        score: Math.round(score * 10000) / 10000,
        bm25: Math.round(r.bm25 * 1000) / 1000,
        routes,
        matched: r.matched.slice(0, 6),
        // auto 档要正文；也顺手让 recall-log 能复盘「当时想说什么」
        content: String(r.e.content ?? "").slice(0, 160),
      }));
  };

  // 每次判定都留痕：为什么醒 / 命中了哪几条 / 走哪档
  const logRecall = async (row) => {
    try {
      await mkdir(baseDir(), { recursive: true });
      await writeFile(join(baseDir(), "recall-log.jsonl"), `${JSON.stringify(row)}\n`, { flag: "a" });
    } catch {
      // 日志失败绝不许影响会话
    }
  };

  // 定时提醒（schedule）投递到会话时，正文长这样：
  //   [SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: [{"reminder_prompt":"…"}]
  // 直接拿整段去检索，命中的全是英文壳里的噪声词；所以要把它拆到 reminder_prompt 再说。
  const reminderQueryOf = (text) => {
    const t = String(text ?? "");
    if (!/\[SCHEDULE REMINDER/i.test(t) && !t.includes("reminders_json")) return t;
    const i = t.indexOf("reminders_json:");
    if (i < 0) return t;
    const raw = t.slice(i + "reminders_json:".length).trim();
    const end = raw.lastIndexOf("]");
    const body = end >= 0 ? raw.slice(0, end + 1) : raw;
    try {
      const arr = JSON.parse(body);
      if (Array.isArray(arr)) {
        const parts = arr.map((r) => String(r?.reminder_prompt ?? "")).filter(Boolean);
        if (parts.length) return parts.join("\n");
      }
    } catch {
      // 拆不开就用原文：宁可噪声大一点，也不要整轮没有召回
    }
    return t;
  };

  ctx.on("agent/inbox/claimed", async ({ agent, message, turn }) => {
    try {
      const m = injectCfg();
      if (m.mode === "off") return;
      // 只认「用户说的话」和「定时提醒」；工具回包、系统事件一律不参与召回。
      // 2026-11-29 之前这里只认 user，结果运营那两条 13:30 / 22:00 的提醒永远拿不到召回。
      const srcKind = String(message?.source?.kind ?? "").toLowerCase();
      if (srcKind && srcKind !== "user" && srcKind !== "schedule") return;
      const rawText = (message.content ?? [])
        .filter((b) => b && b.type === "text")
        .map((b) => b.text)
        .join("\n");
      if (!rawText.trim()) return;
      const text = srcKind === "schedule" ? reminderQueryOf(rawText) : rawText;
      const sid = String(agent?.session?.id ?? (typeof agent?.session === "string" ? agent.session : "")).trim();
      if (!sid) return;
      const scope = await scopeFor(undefined, { agent });
      const hits = await rankHits(text, scope, m.maxEntries);
      const cwd = agent?.session?.header?.cwd ?? agent?.session?.cwd;
      recallState.set(sid, { cwd, query: text.slice(0, 300), scope, hits, turn, at: Date.now() });
      if (recallState.size > 64) recallState.delete(recallState.keys().next().value);
      await logRecall({
        at: stampOf(),
        kind: "claimed",
        session: sid,
        scope,
        mode: m.mode,
        srcKind: srcKind || "(none)",
        query: text.slice(0, 200),
        hits,
      });
    } catch {
      // fail-open：注入层出任何岔子都不许影响会话
    }
  });

  ctx.on("session/disposed", (session) => {
    try {
      recallState.delete(String(session?.id ?? session ?? ""));
    } catch {
      // 忽略
    }
  });

  try {
    ctx.systemPrompt.context({
      name: "mem:recall",
      order: 300,
      interpolate: false,
      text: (assembly) => {
        try {
          const m = injectCfg();
          if (m.mode !== "hint" && m.mode !== "auto") return "";
          const sid = String(assembly?.agent?.session?.id ?? (typeof assembly?.agent?.session === "string" ? assembly.agent.session : "")).trim();
          const st = recallState.get(sid);
          if (!st || !st.hits || !st.hits.length) return "";
          if (scopeForSync(undefined, assembly, st.cwd) !== st.scope) return "";

          const now = Date.now();
          // 同一轮只注入一次（装配可能被调多次）
          const last = injectedAt.get(sid);
          if (last && st.turn != null && last.turn === st.turn) return "";

          const kept = pickHits(st, m, now);
          if (!kept.length) return "";
          const text = composeRecall(kept, m);
          if (!text) return "";

          for (const h of kept) topicCooldown.set(`${st.scope}|${h.topic}`, now);
          if (topicCooldown.size > 256) topicCooldown.delete(topicCooldown.keys().next().value);
          injectedAt.set(sid, { turn: st.turn, ids: kept.map((h) => h.id) });
          if (injectedAt.size > 64) injectedAt.delete(injectedAt.keys().next().value);
          // 真正装配进上下文时补一条证据（fire-and-forget，失败不影响回合）：
          // 单看 recall-log 只能证明「算过」，这一行才证明「进了 prompt」。
          void logRecall({
            at: stampOf(),
            kind: "assemble",
            session: sid,
            scope: st.scope,
            mode: m.mode,
            chars: text.length,
            ids: kept.map((h) => h.id),
          });
          return text;
        } catch {
          return "";
        }
      },
    });
  } catch {
    // 老内核没有 systemPrompt.context：安静降级，不影响工具
  }

  // ── 常驻 core 段（mem:core）────────────────────────────────────
  // 与 mem:recall 的分工：
  //   mem:recall 是「这一句话命中的几条」——按查询走，窄；
  //   mem:core   是「我的底子」——全部 confirmed、按 topic 分组、每条带 id，宽但不重复正文。
  // 注入时机：装配（assemble）是同步的，所以正文在 agent/inbox/claimed 里异步渲染好放进缓存，
  // text() 只读缓存；缓存按 scope 分，60 秒内不重算。
  const CORE_TOPIC_ORDER = ["tech", "ops", "bili-ops", "people", "misc", "eac-archive"];
  const coreCache = new Map(); // scope -> { at, text, total, shown, dropped }
  // 降噪：同一 scope 同一分钟只记一条 core 日志；字数变了（条目增减 / 预算变化）才补记。
  let coreLogMark = { key: "", chars: -1 };

  const coreCfg = () => ({
    enabled: Boolean(config?.injectCore ?? false),
    maxChars: Math.max(400, Math.min(16000, Number(config?.coreMaxChars ?? 8000))),
    mode: String(config?.coreMode ?? "index").trim().toLowerCase() === "full" ? "full" : "index",
    recent: Math.max(0, Math.min(20, Number(config?.coreRecentPerTopic ?? 3))),
  });

  const buildCore = (all, scope, maxChars, mode = "index", recent = 3) => {
    const skip = new Set(
      String(config?.coreSkipTopics ?? "")
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const rows = all.filter(
      (e) => e && e.status === "confirmed" && !isExpired(e) && !skip.has(String(e.topic ?? "")),
    );
    const skipped = all.filter(
      (e) => e && e.status === "confirmed" && !isExpired(e) && skip.has(String(e.topic ?? "")),
    ).length;
    const groups = new Map();
    for (const e of rows) {
      const t = String(e.topic ?? "misc");
      if (!groups.has(t)) groups.set(t, []);
      groups.get(t).push(e);
    }
    const rankOf = (t) => {
      const i = CORE_TOPIC_ORDER.indexOf(t);
      return i < 0 ? CORE_TOPIC_ORDER.length : i;
    };
    const topics = [...groups.keys()].sort(
      (a, b) => rankOf(a) - rankOf(b) || groups.get(b).length - groups.get(a).length,
    );
    const archiveNote = skipped ? `（另有 ${skipped} 条档案只走检索、不常驻）` : "";
    // 两种头的差别不只是措辞：index 档必须把「这里只有线索」讲明白，
    // 否则读到一份薄薄的清单，会以为记忆就这么多。
    const head =
      mode === "index"
        ? `[memory-core] ${scope} 已确认 ${rows.length} 条${archiveNote}；下面是索引不是全文——按主题给条数、字宽与最近 ${recent} 条。` +
          `需要原文用 mem_entries_topic(topic) 取整个主题，或 mem_entries_search 按 id / 关键词取。记忆是按线索重组的，索引之外仍有东西。`
        : `[memory-core] ${scope} 已确认 ${rows.length} 条${archiveNote}；按主题列出，细节用 mem_entries_search 按 id 查。`;
    const blocks = [];
    let used = head.length;
    let shown = 0;
    let dropped = 0;
    for (const t of topics) {
      const raw0 = groups.get(t);
      const width = raw0.reduce((n, e) => n + String(e.content ?? "").length, 0);
      if (mode === "index") {
        // 「最近 3 条」必须是真最近：按 date_spoken（退化到 date_effective、created_at）倒序，
        // 不然拿到的是文件里最老的 3 条，读的人会以为记忆停在一周前。
        const key = (e) => String(e.date_spoken ?? e.date_effective ?? e.created_at ?? "");
        const list = [...raw0].sort((a, b) => key(b).localeCompare(key(a)));
        const take = Math.min(recent, list.length);
        const picked = list.slice(0, take);
        const body = [];
        for (const e of picked) {
          const line = `- [${e.id}] ${e.content}`;
          if (used + line.length + 2 > maxChars) {
            dropped++;
            continue;
          }
          body.push(line);
          used += line.length + 1;
          shown++;
        }
        const rest = raw0.length - body.length;
        const more =
          rest > 0
            ? `其余 ${rest} 条：mem_entries_topic("${t}")（或 mem_entries_search 按词找）`
            : "";
        const block = [`## ${t}（${raw0.length} 条 / 约 ${width} 字）`, ...body, more].filter(Boolean).join("\n");
        if (used + block.length + 2 <= maxChars || body.length === 0) {
          used += block.length + 2;
          blocks.push(block);
        } else {
          dropped++;
        }
        continue;
      }
      const body = [];
      for (const e of raw0) {
        const line = `- [${e.id}] ${e.content}`;
        if (used + line.length + 2 > maxChars) {
          dropped++;
          continue;
        }
        body.push(line);
        used += line.length + 1;
        shown++;
      }
      if (body.length) blocks.push(`## ${t}（${raw0.length} 条，展示 ${body.length}）\n${body.join("\n")}`);
    }
    const tail =
      mode === "index"
        ? `\n索引到此；原文没消失，按上面的主题名去取。`
        : dropped
          ? `\n…还有 ${dropped} 条未展开（预算 ${maxChars} 字），用 mem_entries_search 查。`
          : "";
    return {
      text: blocks.length ? `${head}\n\n${blocks.join("\n\n")}${tail}` : "",
      total: rows.length,
      shown,
      dropped,
      topics: topics.length,
      mode,
    };
  };

  const renderCore = async (scope, maxChars, mode, recent) =>
    buildCore(await load(scope), scope, maxChars, mode, recent);
  const renderCoreSync = (scope, maxChars, mode, recent) =>
    buildCore(loadSync(scope), scope, maxChars, mode, recent);

  const refreshCore = async (scope) => {
    try {
      const c = coreCfg();
      if (!c.enabled) return null;
      const r = await renderCore(scope, c.maxChars, c.mode, c.recent);
      coreCache.set(scope, { at: Date.now(), ...r });
      if (coreCache.size > 32) coreCache.delete(coreCache.keys().next().value);
      return r;
    } catch {
      return null;
    }
  };

  ctx.on("agent/inbox/claimed", async ({ agent }) => {
    try {
      const c = coreCfg();
      if (!c.enabled) return;
      const sid = String(agent?.session?.id ?? (typeof agent?.session === "string" ? agent.session : "")).trim();
      if (!sid) return;
      const scope = await scopeFor(undefined, { agent });
      const hit = coreCache.get(scope);
      if (hit && Date.now() - hit.at < 60000) return;
      await refreshCore(scope);
    } catch {
      // fail-open
    }
  });

  try {
    ctx.systemPrompt.context({
      name: "mem:core",
      order: 250,
      interpolate: false,
      text: (assembly) => {
        try {
          const c = coreCfg();
          if (!c.enabled) return "";
          const sid = String(
            assembly?.agent?.session?.id ??
              (typeof assembly?.agent?.session === "string" ? assembly.agent.session : ""),
          ).trim();
          const st = recallState.get(sid);
          // 定时提醒（schedule）进来的一轮不触发 agent/inbox/claimed，
          // 这时 recallState 里没有记录、coreCache 也没预热 —— 现场同步兜底，
          // 否则那条会话整轮都拿不到 mem:core（运营的 13:30 / 22:00 正是这种）。
          const scope = scopeForSync(undefined, assembly, st?.cwd);
          if (!scope) return "";
          let hit = coreCache.get(scope);
          if (!hit?.text || Date.now() - hit.at > 60000) {
            try {
              const fresh = renderCoreSync(scope, c.maxChars, c.mode, c.recent);
              hit = { at: Date.now(), ...fresh };
              coreCache.set(scope, hit);
              if (coreCache.size > 32) coreCache.delete(coreCache.keys().next().value);
            } catch {
              // 读不到就用旧的（可能是 null）
            }
          }
          if (!hit?.text) return "";
          // 一次装配会渲染好几次 core，逐次记账会把日志撑成噪声：一分钟一条，字数变了再补。
          const at = stampOf();
          const markKey = `${scope}|${at.slice(0, 16)}`;
          if (coreLogMark.key !== markKey || coreLogMark.chars !== hit.text.length) {
            coreLogMark = { key: markKey, chars: hit.text.length };
            void logRecall({
              at,
              kind: "core",
              session: sid,
              scope,
              chars: hit.text.length,
              total: hit.total,
              shown: hit.shown,
            });
          }
          return hit.text;
        } catch {
          return "";
        }
      },
    });
  } catch {
    // 老内核不支持：安静降级
  }

  // ── 工具 0b：预览 core 段（只读，影子期用来看渲染结果）──
  ctx.tools.register(
    defineTool({
      name: "mem_entries_core",
      description:
        "只读：把某个 scope 里所有已确认条目渲染成「常驻 core 段」的样子（默认 index 档：按 topic 给条数/字宽+最近几条；可传 mode=full 看全铺开），并返回字数统计。用来在 injectCore 打开前先看它会长什么样。不写任何东西。",
      parameters: {
        scope: { type: "string", description: "哪个 scope；默认按会话或工作区绑定推导" },
        maxChars: { type: "number", description: "预算字数，默认取配置 coreMaxChars（8000）" },
        mode: { type: "string", description: "index（默认，只给索引+最近几条）或 full（每条都铺开）" },
        recent: { type: "number", description: "index 档每个主题展示最近几条，默认取配置 coreRecentPerTopic（3）" },
      },
      output: {
        schema,
        render: (_args, v) => [
          {
            type: "text",
            text: `scope=${v.scope} mode=${v.mode} 条目 ${v.total} 条，展开 ${v.shown} 条，未展开 ${v.dropped} 条，共 ${v.chars} 字\n\n${v.text}`,
          },
        ],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const c = coreCfg();
        const scope = await scopeFor(args.scope, exec);
        const maxChars = Math.max(400, Math.min(16000, Number(args.maxChars ?? c.maxChars)));
        const mode = String(args.mode ?? c.mode).trim().toLowerCase() === "full" ? "full" : "index";
        const recent = Math.max(0, Math.min(20, Number(args.recent ?? c.recent)));
        const r = await renderCore(scope, maxChars, mode, recent);
        return { scope, maxChars, recent, ...r, chars: r.text.length };
      },
      presentCall: (args) => ({ card: "generic", title: "Preview memory core", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 0c：按主题取原文（index 档的「重建」入口）──
  // core 只常驻线索，真正要用某个主题时来这里取全文。
  ctx.tools.register(
    defineTool({
      name: "mem_entries_topic",
      description:
        "只读：把一个主题（topic）下所有已确认、未过期的条目原文取出来（新的在前），用来把索引里的线索展开成细节。取回后按当前问题重组，不要把清单原样复述。不写任何东西。",
      parameters: {
        topic: { type: "string", required: true, description: "主题名，如 tech / ops / bili-ops / people / misc" },
        scope: { type: "string", description: "限定 scope；默认按会话或工作区绑定推导" },
        limit: { type: "number", description: "最多几条，默认 50，上限 200" },
        includeExpired: { type: "boolean", description: "是否连已作废（expired）的也带出来，默认 false" },
      },
      output: {
        schema,
        render: (_args, v) => {
          if (!v.total) return [{ type: "text", text: `scope=${v.scope} topic=${v.topic}：没有条目` }];
          const lines = v.entries.map((e) => `[${e.id}] ${e.date} ${e.content}`);
          const head = `scope=${v.scope} topic=${v.topic} 命中 ${v.total} 条${v.total > v.entries.length ? `（只列前 ${v.entries.length} 条）` : ""}，共 ${v.chars} 字`;
          return [{ type: "text", text: `${head}\n\n${lines.join("\n")}` }];
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const scope = await scopeFor(args.scope, exec);
        const topic = String(args.topic ?? "").trim();
        if (!topic) throw new Error("topic 必填");
        const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50)));
        const includeExpired = Boolean(args.includeExpired ?? false);
        const all = await load(scope);
        const rows = all
          .filter((e) => e && String(e.topic ?? "misc") === topic)
          .filter((e) => e.status === "confirmed" && (includeExpired || !isExpired(e)))
          .sort((a, b) => String(b.date_spoken ?? b.date_effective ?? "").localeCompare(String(a.date_spoken ?? a.date_effective ?? "")));
        const picked = rows.slice(0, limit).map((e) => ({
          id: e.id,
          date: String(e.date_spoken ?? e.date_effective ?? ""),
          content: String(e.content ?? ""),
        }));
        const chars = picked.reduce((n, e) => n + e.content.length, 0);
        return { scope, topic, total: rows.length, entries: picked, chars };
      },
      presentCall: (args) => ({ card: "generic", title: "Read topic", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 0：检索打分（只读，用来验注入 / 解释「为什么没提示」）──
  ctx.tools.register(
    defineTool({
      name: "mem_entries_rank",
      description:
        "只读：按当前注入逻辑给条目打分（BM25-lite + 加权 RRF + 证据门槛），返回命中条目、分数、命中的词与走的是哪一路，以及这一轮本来会注入的那行提示。用来核对「为什么提示了 / 为什么没提示」。不写任何东西。",
      parameters: {
        query: { type: "string", required: true, description: "要试的查询，通常就是一句话" },
        scope: { type: "string", description: "限定 scope；默认按会话或工作区绑定推导" },
        limit: { type: "number", description: "最多几条，默认取 injection.maxEntries" },
      },
      output: {
        schema,
        render: (_args, v) => {
          const lines = [`scope=${v.scope} mode=${v.mode} 命中 ${v.hits.length} 条`];
          for (const h of v.hits) {
            const words = (h.matched ?? []).join(",");
            const routes = (h.routes ?? []).join("+");
            lines.push(`  · ${h.id} [${h.topic}] rrf=${h.score} bm25=${h.bm25} ${routes}${words ? ` 词=${words}` : ""}`);
          }
          lines.push(v.hint ? `本轮会注入：${v.hint}` : "本轮不会注入任何提示（无命中，或查询里没有够特别的词）");
          return [{ type: "text", text: lines.join("\n") }];
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("mem_entries_rank: query 不能为空");
        const m = injectCfg();
        const scope = await scopeFor(args.scope, exec);
        const limit = Math.max(1, Math.min(10, Number(args.limit ?? m.maxEntries)));
        const hits = await rankHits(query, scope, limit);
        return { scope, mode: m.mode, hits, hint: hintOf(hits).slice(0, m.maxChars) };
      },
      presentCall: (args) => ({ card: "generic", title: "Rank memory entries", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 1：提议 ──────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: "mem_entries_propose",
      description:
        "提议一条结构化记忆条目（status=pending，尚未落笔）。落笔必须由人 confirm。一条只写一个结论，≤120 字。kind=owner_quote 时 quote 必须逐字引用原话；kind=inference 时不要用原话口吻。写入时会与同一 topic 下已有条目做关键词粗筛，冲突只提示不阻断。",
      parameters: {
        content: { type: "string", required: true, description: "一句话结论，≤120 字" },
        kind: { type: "string", required: true, description: "owner_quote（主人原话）或 inference（我的推断）" },
        topic: { type: "string", required: true, description: "同类结论归一张 topic，如 bili-ops / tech / people / misc" },
        quote: { type: "string", description: "kind=owner_quote 时必填：逐字原话，不许改写" },
        scope: { type: "string", description: "哪个 scope；默认按会话或工作区绑定推导" },
        date_spoken: { type: "string", description: "这句话出现的日期 YYYY-MM-DD，默认今天" },
        date_effective: { type: "string", description: "什么时候开始作数 YYYY-MM-DD；默认等于 date_spoken" },
        expires_after: { type: "string", description: "有效期：never 或 1d / 7d / 30d" },
        source: { type: "string", description: "owner / main-fish / cloud-fish / tech" },
        pointer: { type: "string", description: "出处备注：日记文件名:行号 之类（要精确回会话原话用 pointer_session + pointer_seq）" },
        pointer_session: { type: "string", description: "可选：出处会话 id（session-xxx）。和 pointer_seq 一起给，日后就能精确取回那句原话" },
        pointer_seq: { type: "number", description: "可选：出处事件序号（该会话日志的数组下标，从 0 起）" },
      },
      output: {
        schema,
        render: (_args, v) => {
          const lines = [`已提议 ${v.entry.id}（pending，等人 confirm）scope=${v.scope} topic=${v.entry.topic}`, `  ${v.entry.content}`];
          if (v.conflicts && v.conflicts.length) {
            lines.push(`同一 topic 下关键词重叠的已有条目 ${v.conflicts.length} 条（只提示，不拦写）：`);
            for (const c of v.conflicts) lines.push(`  · [${c.status}] ${c.id} ${c.content}`);
          }
          return [{ type: "text", text: lines.join("\n") }];
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const content = String(args.content ?? "").trim();
        if (!content) throw new Error("mem_entries_propose: content 不能为空");
        const max = Number(config?.maxContentChars ?? 120);
        if (content.length > max) {
          throw new Error(`mem_entries_propose: content ${content.length} 字，超过上限 ${max}，请压缩成一个结论`);
        }
        const kind = String(args.kind ?? "").trim();
        if (!KINDS.includes(kind)) throw new Error("mem_entries_propose: kind 必须是 owner_quote 或 inference");
        const quote = String(args.quote ?? "").trim();
        if (kind === "owner_quote" && !quote) throw new Error("mem_entries_propose: owner_quote 必须带 quote（逐字原话）");

        const topic = String(args.topic ?? "").trim().replace(/\s+/g, "-") || "misc";
        const scope = await scopeFor(args.scope, exec);
        const today = dayOf(new Date());
        const dateSpoken = String(args.date_spoken ?? "").trim() || today;
        const dateEffective = String(args.date_effective ?? "").trim() || dateSpoken;
        let sessionId = "";
        try {
          sessionId = exec?.agent?.session?.id ?? "";
        } catch {
          sessionId = "";
        }

        const entry = {
          id: newId(),
          content,
          kind,
          quote: quote || null,
          topic,
          scope,
          date_spoken: dateSpoken,
          date_effective: dateEffective,
          status: "pending",
          source: String(args.source ?? "").trim() || "main-fish",
          pointer: String(args.pointer ?? "").trim() || null,
          ref: buildRef(args.pointer_session, args.pointer_seq, content),
          expires_after: String(args.expires_after ?? "").trim() || "never",
          author_session: sessionId,
          superseded_by: null,
          created_at: stampOf(),
          updated_at: stampOf(),
        };

        const entries = await load(scope);
        const mine = tokensOf(content);
        const minOverlap = Number(config?.conflictMinOverlap ?? 3);
        const conflicts = [];
        for (const e of entries) {
          if (e.topic !== topic) continue;
          if (isExpired(e)) continue;
          const ov = overlapOf(mine, tokensOf(e.content));
          if (ov >= minOverlap) conflicts.push({ id: e.id, content: e.content, status: e.status, overlap: ov });
        }
        entries.push(entry);
        await save(scope, entries);
        return { entry: view(entry), conflicts: conflicts.slice(0, 5), scope };
      },
      presentCall: (args) => ({ card: "generic", title: "Propose memory entry", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 1b：直接落笔（窄门：只收主人原话） ────────────────────
  // 2026-11-28 主人拍板「mem_entries_append 加」。设计取舍：
  //   · 只允许 kind=owner_quote —— 模型推断、总结、猜测一律走 propose 等 confirm；
  //   · quote 必须逐字，content 只能是对它的结论化改写，不许加原文没有的判断；
  //   · 写完必须把 id / scope / 原话一起回报，写错用 mem_entries_update 改 expired。
  // 省掉的是「这句话要不要记」这一问，不是「我有没有记对」这一审。
  ctx.tools.register(
    defineTool({
      name: "mem_entries_append",
      description:
        "把主人刚说的一句原话直接落笔（status=confirmed，跳过 confirm）。只用于 kind=owner_quote：quote 必须逐字引用原话，content 是它的结论化改写（≤120 字，不许加原文没有的判断）。你自己的推断、总结、猜测都不许用这个工具，一律用 mem_entries_propose 等人 confirm。写完必须把 id、scope、原话一起回报给主人；写错了用 mem_entries_update 把 status 改成 expired。",
      parameters: {
        content: { type: "string", required: true, description: "一句话结论，≤120 字；只能是原话的压缩，不许延伸" },
        quote: { type: "string", required: true, description: "主人原话，逐字引用，不许改写" },
        topic: { type: "string", required: true, description: "同类结论归一张 topic，如 bili-ops / tech / people / misc" },
        scope: { type: "string", description: "写进哪个 scope；不给则按会话或工作区绑定推导；未绑定时回落 defaultScope，默认 global——那是本机未绑定会话共用区，跨会话可见，非必要别写" },
        date_spoken: { type: "string", description: "这句话出现的日期 YYYY-MM-DD，默认今天" },
        date_effective: { type: "string", description: "什么时候开始作数 YYYY-MM-DD；默认等于 date_spoken" },
        expires_after: { type: "string", description: "有效期：never 或 1d / 7d / 30d" },
        source: { type: "string", description: "owner / main-fish / cloud-fish / tech" },
        pointer: { type: "string", description: "出处备注：日记文件名:行号 之类" },
        pointer_session: { type: "string", description: "可选：出处会话 id（session-xxx）" },
        pointer_seq: { type: "number", description: "可选：出处事件序号（从 0 起）" },
      },
      output: {
        schema,
        render: (_args, v) => {
          const lines = [
            `已落笔 ${v.entry.id}（confirmed，未走 confirm）scope=${v.scope} topic=${v.entry.topic}`,
            `  ${v.entry.content}`,
            `  原话：${v.entry.quote}`,
          ];
          if (v.globalWarning) lines.push(`  ⚠ 写进了 global：本机所有没绑卡的会话都能读到这条。写错请立刻 mem_entries_update 改 expired。`);
          lines.push(`  写错撤回：mem_entries_update id=${v.entry.id} status=expired`);
          return [{ type: "text", text: lines.join("\n") }];
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const content = String(args.content ?? "").trim();
        const quote = String(args.quote ?? "").trim();
        if (!content) throw new Error("mem_entries_append: content 不能为空");
        if (!quote) {
          throw new Error("mem_entries_append: quote 不能为空——这个工具只收主人原话；你的推断请用 mem_entries_propose");
        }
        const max = Number(config?.maxContentChars ?? 120);
        if (content.length > max) {
          throw new Error(`mem_entries_append: content ${content.length} 字，超过上限 ${max}，请压缩成一个结论`);
        }
        if (quote.length > 400) {
          throw new Error(`mem_entries_append: quote ${quote.length} 字，超过 400；只截主人自己那句话，别夹上下文`);
        }

        const topic = String(args.topic ?? "").trim().replace(/\s+/g, "-") || "misc";
        const explicitScope = String(args.scope ?? "").trim();
        const scope = await scopeFor(explicitScope, exec);
        const globalWarning = !explicitScope && scope === sanitizeScope("");
        const today = dayOf(new Date());
        const dateSpoken = String(args.date_spoken ?? "").trim() || today;
        const dateEffective = String(args.date_effective ?? "").trim() || dateSpoken;
        let sessionId = "";
        try {
          sessionId = exec?.agent?.session?.id ?? "";
        } catch {
          sessionId = "";
        }

        const entry = {
          id: newId(),
          content,
          kind: "owner_quote",
          quote,
          topic,
          scope,
          date_spoken: dateSpoken,
          date_effective: dateEffective,
          status: "confirmed",
          source: String(args.source ?? "").trim() || "owner",
          pointer: String(args.pointer ?? "").trim() || null,
          ref: buildRef(args.pointer_session, args.pointer_seq, content),
          expires_after: String(args.expires_after ?? "").trim() || "never",
          author_session: sessionId,
          superseded_by: null,
          created_at: stampOf(),
          updated_at: stampOf(),
        };

        const entries = await load(scope);
        entries.push(entry);
        await save(scope, entries);
        return { entry: view(entry), scope, globalWarning };
      },
      presentCall: (args) => ({ card: "generic", title: "Append owner quote", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 2：落笔 / 丢弃 ───────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: "mem_entries_confirm",
      description:
        "把一条 pending 提议落笔（decision=confirm）或丢弃（decision=drop）。落笔后才是可用的结论。drop 只对没落笔的 pending 有效；已 confirmed 的条目不许删，要作废请用 mem_entries_update 改成 expired。",
      parameters: {
        id: { type: "string", required: true, description: "提议条目 id" },
        decision: { type: "string", required: true, description: "confirm 或 drop" },
        content: { type: "string", description: "confirm 时可顺便改正文（≤120 字）" },
        scope: { type: "string", description: "条目所在 scope；默认按会话或工作区绑定推导" },
      },
      output: {
        schema,
        render: (_args, v) => [
          {
            type: "text",
            text:
              v.decision === "drop"
                ? `已丢弃 ${v.id}（没落笔的提议，不算删记忆）`
                : `已落笔 ${v.entry.id}（confirmed，topic=${v.entry.topic}）\n  ${v.entry.content}`,
          },
        ],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("mem_entries_confirm: id 不能为空");
        const decision = String(args.decision ?? "").trim();
        if (decision !== "confirm" && decision !== "drop") {
          throw new Error("mem_entries_confirm: decision 必须是 confirm 或 drop");
        }
        const scope = await scopeFor(args.scope, exec);
        const entries = await load(scope);
        const idx = entries.findIndex((e) => e.id === id);
        if (idx < 0) throw new Error(`mem_entries_confirm: 找不到条目 ${id}（scope=${scope}）`);
        const e = entries[idx];

        if (decision === "drop") {
          if (e.status !== "pending") {
            throw new Error(
              `mem_entries_confirm: ${id} 状态是 ${e.status}，只能 drop pending；作废已落笔条目请用 mem_entries_update 改成 expired`,
            );
          }
          entries.splice(idx, 1);
          await save(scope, entries);
          return { id, decision, status: "dropped" };
        }

        if (e.status !== "pending") throw new Error(`mem_entries_confirm: ${id} 状态是 ${e.status}，不是 pending`);
        const changed = String(args.content ?? "").trim();
        if (changed) {
          const max = Number(config?.maxContentChars ?? 120);
          if (changed.length > max) throw new Error(`mem_entries_confirm: content ${changed.length} 字，超过上限 ${max}`);
          e.content = changed;
        }
        e.status = "confirmed";
        if (!e.date_effective) e.date_effective = e.date_spoken;
        e.updated_at = stampOf();
        await save(scope, entries);
        return { entry: view(e), scope, decision };
      },
      presentCall: (args) => ({ card: "generic", title: "Confirm memory entry", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 3：查 ────────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: "mem_entries_search",
      description:
        "按关键词 / topic / 状态查结构化条目。默认返回 confirmed 与 expired（作废条目仍可检索，只是不再被动注入）；pending 与 superseded 默认看不见，要翻用 include_expired=true 或 status=xxx。",
      parameters: {
        query: { type: "string", description: "关键词；不给则按 topic / 状态过滤" },
        topic: { type: "string", description: "限定 topic" },
        status: { type: "string", description: "pending / confirmed / expired / superseded；不给则为 confirmed" },
        scope: { type: "string", description: "限定 scope；默认按会话或工作区绑定推导" },
        include_expired: { type: "boolean", description: "为 true 时连 pending / superseded 也返回（排历史用；expired 默认就返回）" },
        limit: { type: "number", description: "最多返回几条，默认 20" },
      },
      output: {
        schema,
        render: (_args, v) => {
          if (!v.total) return [{ type: "text", text: `没有命中（scope=${v.scope}）` }];
          const lines = [`scope=${v.scope} 命中 ${v.total} 条，返回 ${v.returned} 条：`];
          for (const e of v.entries) {
            lines.push(`  [${e.status}] ${e.id} (${e.topic}) ${e.content}${e.pointer ? ` → ${e.pointer}` : ""}`);
          }
          return [{ type: "text", text: lines.join("\n") }];
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const scope = await scopeFor(args.scope, exec);
        const entries = await load(scope);
        const query = String(args.query ?? "").trim();
        const qTokens = query ? tokensOf(query) : null;
        const wantStatus = String(args.status ?? "").trim();
        const includeExpired = args.include_expired === true;
        const limit = Math.max(1, Math.min(200, Number(args.limit ?? 20)));

        let hits = entries.filter((e) => {
          if (args.topic && e.topic !== String(args.topic).trim()) return false;
          if (wantStatus) {
            if (e.status !== wantStatus) return false;
          } else {
            // 三面可见性：superseded 从索引里拿掉（默认看不见）；expired 只是不再被动注入，
            // 检索仍应查得到——否则「作废」等于「删掉」，会丢掉为什么作废。
            if (e.status === "superseded" || e.status === "pending") {
              if (!includeExpired) return false;
            } else if (e.status !== "confirmed" && e.status !== "expired") {
              return false;
            }
          }
          if (qTokens) {
            const ov = overlapOf(qTokens, tokensOf(e.content));
            if (ov < 1) return false;
          }
          return true;
        });

        hits.sort((a, b) => String(b.date_effective || "").localeCompare(String(a.date_effective || "")));
        const total = hits.length;
        hits = hits.slice(0, limit);
        return { scope, total, returned: hits.length, entries: hits.map(view) };
      },
      presentCall: (args) => ({ card: "generic", title: "Search memory entries", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 4：改（状态 / 日期 / 正文）───────────────────────────
  ctx.tools.register(
    defineTool({
      name: "mem_entries_update",
      description:
        "改一条已存在条目：作废（status=expired）、标被取代（status=superseded + superseded_by）、事后修正 date_effective、或压缩正文。不提供删除——遗忘靠 expired 和有效期，不靠删。",
      parameters: {
        id: { type: "string", required: true, description: "条目 id" },
        status: { type: "string", description: "confirmed / expired / superseded / pending" },
        date_effective: { type: "string", description: "事后修正生效日期 YYYY-MM-DD" },
        content: { type: "string", description: "改写正文（≤120 字）" },
        expires_after: { type: "string", description: "never 或 1d / 7d / 30d" },
        superseded_by: { type: "string", description: "被哪条 id 取代" },
        pointer_session: { type: "string", description: "补/改会话出处：session id" },
        pointer_seq: { type: "number", description: "补/改会话出处：事件序号" },
        scope: { type: "string", description: "条目所在 scope" },
      },
      output: {
        schema,
        render: (_args, v) => [
          { type: "text", text: `已更新 ${v.entry.id}：status=${v.entry.status} 生效=${v.entry.date_effective}\n  ${v.entry.content}` },
        ],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("mem_entries_update: id 不能为空");
        const scope = await scopeFor(args.scope, exec);
        const entries = await load(scope);
        const e = entries.find((x) => x.id === id);
        if (!e) throw new Error(`mem_entries_update: 找不到条目 ${id}（scope=${scope}）`);

        const status = String(args.status ?? "").trim();
        if (status) {
          if (!STATUSES.includes(status)) throw new Error(`mem_entries_update: status 必须是 ${STATUSES.join(" / ")}`);
          e.status = status;
        }
        const de = String(args.date_effective ?? "").trim();
        if (de) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(de)) throw new Error("mem_entries_update: date_effective 要 YYYY-MM-DD");
          e.date_effective = de;
        }
        const content = String(args.content ?? "").trim();
        if (content) {
          const max = Number(config?.maxContentChars ?? 120);
          if (content.length > max) throw new Error(`mem_entries_update: content ${content.length} 字，超过上限 ${max}`);
          e.content = content;
        }
        const ttl = String(args.expires_after ?? "").trim();
        if (ttl) e.expires_after = ttl;
        const sup = String(args.superseded_by ?? "").trim();
        if (sup) e.superseded_by = sup;
        const ref = buildRef(args.pointer_session, args.pointer_seq, content || e.content);
        if (ref) e.ref = ref;
        e.updated_at = stampOf();
        await save(scope, entries);
        return { entry: view(e), scope };
      },
      presentCall: (args) => ({ card: "generic", title: "Update memory entry", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 5：索引 ──────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: "mem_entries_index",
      description:
        "列出某个 scope 下各 topic 的条目概况（总数 / 已落笔 / 待审 / 过期 / 最近更新），用来决定该读哪张 topic，而不是一次全读。",
      parameters: {
        scope: { type: "string", description: "哪个 scope；默认按会话或工作区绑定推导" },
      },
      output: {
        schema,
        render: (_args, v) => {
          if (!v.total) return [{ type: "text", text: `scope=${v.scope} 还没有任何条目（目录 ${v.dir}）` }];
          const lines = [`scope=${v.scope} 共 ${v.total} 条：`];
          for (const t of v.topics) {
            lines.push(
              `  ${t.topic}: ${t.total} 条（confirmed ${t.confirmed} / pending ${t.pending} / 过期 ${t.expired}），最近 ${t.latest}`,
            );
          }
          lines.push(`目录：${v.dir}`);
          return [{ type: "text", text: lines.join("\n") }];
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const scope = await scopeFor(args.scope, exec);
        const entries = await load(scope);
        const byTopic = new Map();
        for (const e of entries) {
          const t = e.topic || "misc";
          if (!byTopic.has(t)) byTopic.set(t, { topic: t, total: 0, confirmed: 0, pending: 0, expired: 0, latest: "" });
          const row = byTopic.get(t);
          row.total++;
          if (e.status === "confirmed") row.confirmed++;
          else if (e.status === "pending") row.pending++;
          if (isExpired(e)) row.expired++;
          const at = e.updated_at || e.created_at || "";
          if (at > row.latest) row.latest = at;
        }
        const topics = [...byTopic.values()].sort((a, b) => b.total - a.total);
        return { scope, topics, total: entries.length, dir: dirname(fileOf(scope)) };
      },
      presentCall: (args) => ({ card: "generic", title: "Memory entry index", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 6：按月时间线（P1 · 设计文档验收第 4 条）──────────────
  // 场景是「上个月我说过什么」：要按时间串起来，不是按 topic 翻碎块。
  // 月份按 date_spoken 归（那是「这句话什么时候出现的」）；没写给就用 date_effective。
  ctx.tools.register(
    defineTool({
      name: "mem_entries_timeline",
      description:
        "按月把条目串起来，回答「上个月我说过什么」这类问题，而不是按主题翻碎块。给 month（YYYY-MM）列该月条目；不给则只给每月条数与主题分布（先看分布再决定读哪个月）。默认不算过期 / 被取代的条目。",
      parameters: {
        scope: { type: "string", description: "哪个 scope；默认按会话或工作区绑定推导" },
        month: { type: "string", description: "YYYY-MM；给了就列这个月的条目" },
        topic: { type: "string", description: "只看某个 topic" },
        include_expired: { type: "boolean", description: "为 true 时连过期 / 被取代的也算进月份统计" },
        limit: { type: "number", description: "month 模式下最多返回几条，默认 50" },
      },
      output: {
        schema,
        render: (_args, v) => {
          if (!v.total) {
            return [{ type: "text", text: `scope=${v.scope} 没有落在时间线上的条目（没有可用的 date_spoken / date_effective）` }];
          }
          const lines = [];
          if (v.month) {
            lines.push(`scope=${v.scope} ${v.month} 共 ${v.total} 条，返回 ${v.returned} 条（早→晚）：`);
            for (const e of v.entries) {
              lines.push(`  ${e.date_spoken || e.date_effective} [${e.status}] ${e.id} (${e.topic}) ${e.content}`);
            }
          } else {
            lines.push(`scope=${v.scope} 按月共 ${v.months.length} 个月 / ${v.total} 条（近→远）：`);
            for (const m of v.months) {
              const top = m.topics.slice(0, 3).map((t) => `${t.topic}×${t.n}`).join("  ");
              lines.push(`  ${m.month}: ${m.total} 条   ${top}`);
            }
            lines.push("要看某个月，再用 month=YYYY-MM 调一次。");
          }
          return [{ type: "text", text: lines.join("\n") }];
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const scope = await scopeFor(args.scope, exec);
        const entries = await load(scope);
        const topic = String(args.topic ?? "").trim();
        const includeExpired = args.include_expired === true;
        const wantMonth = String(args.month ?? "").trim();
        const limit = Math.max(1, Math.min(500, Number(args.limit ?? 50)));

        const monthOf = (e) => {
          const raw = String(e.date_spoken || e.date_effective || "").trim();
          return /^\d{4}-\d{2}/.test(raw) ? raw.slice(0, 7) : "";
        };

        const picked = entries.filter((e) => {
          if (topic && e.topic !== topic) return false;
          if (!includeExpired && isExpired(e)) return false;
          return monthOf(e) !== "";
        });

        if (wantMonth) {
          const hits = picked
            .filter((e) => monthOf(e) === wantMonth)
            .sort((a, b) => String(a.date_spoken || a.date_effective).localeCompare(String(b.date_spoken || b.date_effective)));
          return {
            scope,
            month: wantMonth,
            total: hits.length,
            returned: Math.min(hits.length, limit),
            entries: hits.slice(0, limit).map(view),
          };
        }

        const byMonth = new Map();
        for (const e of picked) {
          const m = monthOf(e);
          if (!byMonth.has(m)) byMonth.set(m, { month: m, total: 0, topics: new Map() });
          const row = byMonth.get(m);
          row.total++;
          const t = e.topic || "misc";
          row.topics.set(t, (row.topics.get(t) ?? 0) + 1);
        }
        const months = [...byMonth.values()]
          .map((m) => ({
            month: m.month,
            total: m.total,
            topics: [...m.topics.entries()].map(([k, n]) => ({ topic: k, n })).sort((a, b) => b.n - a.n),
          }))
          .sort((a, b) => b.month.localeCompare(a.month));
        return { scope, months, total: picked.length };
      },
      presentCall: (args) => ({ card: "generic", title: "Memory timeline", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 7：回原话（用条目的会话指针取回当时那句）──────────────
  ctx.tools.register(
    defineTool({
      name: "mem_entries_pointer",
      description:
        "按条目的会话指针（sessionId + seq）回原文取回当时那句原话。用来核对一条结论的出处，或确认摘要有没有改口。指针为空、会话读不到、seq 越界都会明确报出来，不会假装成功。",
      parameters: {
        id: { type: "string", required: true, description: "条目 id" },
        scope: { type: "string", description: "条目所在 scope" },
        before: { type: "number", description: "往前带几条上下文（默认 0，上限 50）" },
        after: { type: "number", description: "往后带几条上下文（默认 0，上限 50）" },
      },
      output: {
        schema,
        render: (_args, v) => {
          if (!v.ok) return [{ type: "text", text: `回不到原话：${v.reason}` }];
          const lines = [
            `条目 ${v.id} 的出处：${v.ref.sessionId} seq=${v.ref.seq}`,
            v.match === null
              ? "  · 该事件没有可读文本，摘句无法核对"
              : v.match
                ? "  ✔ 摘句与该事件文本对得上"
                : "  ⚠ 摘句与该事件文本对不上（指针可能失效，或 seq 被格式迁移挪过）",
            "  原话：",
            `  ${v.text || "（该事件没有可读文本）"}`,
          ];
          if (v.neighbors && v.neighbors.length) {
            lines.push(`  上下文 ${v.neighbors.length} 条：`);
            for (const n of v.neighbors) lines.push(`    [${n.seq}] ${String(n.text).slice(0, 120)}`);
          }
          return [{ type: "text", text: lines.join("\n") }];
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("mem_entries_pointer: id 不能为空");
        const scope = await scopeFor(args.scope, exec);
        const entries = await load(scope);
        const e = entries.find((x) => x.id === id);
        if (!e) throw new Error(`mem_entries_pointer: 找不到条目 ${id}（scope=${scope}）`);
        if (!e.ref || !e.ref.sessionId || !Number.isInteger(Number(e.ref.seq))) {
          return { ok: false, id, reason: "这条没存会话指针（只写了日记行号，或什么都没写）" };
        }
        const service = ctx?.sessionQuery;
        if (!service || typeof service.readEvent !== "function") {
          return { ok: false, id, reason: "当前进程没挂 sessionQuery 服务，读不了会话历史" };
        }
        const clamp = (n) => {
          const val = Number(n ?? 0);
          if (!Number.isFinite(val) || val <= 0) return 0;
          return Math.min(50, Math.floor(val));
        };
        let win;
        try {
          win = await service.readEvent({
            sessionId: e.ref.sessionId,
            seq: Number(e.ref.seq),
            before: clamp(args.before),
            after: clamp(args.after),
          });
        } catch (err) {
          return { ok: false, id, reason: `readEvent 失败：${err?.message ?? String(err)}` };
        }
        const target = win?.target;
        if (!target) return { ok: false, id, reason: "readEvent 没返回 target（该 seq 不存在）" };
        const text = await textOf(target);
        const excerpt = String(e.ref.excerpt ?? "").trim();
        const head = (s) => s.slice(0, Math.min(12, s.length));
        // 三态：true 对得上 / false 对不上 / null 无法核对（事件本身没有可读文本）
        const match = text.length < 4 ? null : excerpt.length >= 4 ? text.includes(head(excerpt)) || excerpt.includes(head(text)) : null;
        const events = Array.isArray(win?.events) ? win.events : [];
        const neighbors = [];
        for (const ev of events) {
          if (!ev || Number(ev.seq) === Number(target.seq)) continue;
          neighbors.push({ seq: Number(ev.seq), text: await textOf(ev) });
        }
        return {
          ok: true,
          id,
          ref: { sessionId: e.ref.sessionId, seq: Number(e.ref.seq), excerpt },
          match,
          text,
          event: { seq: Number(target.seq), time: target.time ?? null, type: target.type ?? null },
          neighbors,
        };
      },
      presentCall: (args) => ({ card: "generic", title: "Read entry pointer", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 8：给日记某行找会话出处（只给候选，绝不写 pointer）────
  // 运营 2026-11-08 拍板的三条硬约束：
  //   1. 绝不自动写入 pointer；
  //   2. 允许返回「没找到」——宁可空指针也不要错指针（错指针让人以为已经追到原话）；
  //   3. 数字型匹配（余额 / rpid / BV 号）误报率高，一律标低置信，不硬凑。
  // 中文不能靠 FTS5（unicode61 把连续汉字当一个 token），只能拿词块走 filterEvents 的正则扫描，
  // 而它是「单会话、通读全日志」——所以 session 必填，一次只扫一个，不猜。
  const FS_STOP = new Set([
    "的", "了", "是", "我", "你", "他", "她", "它", "在", "和", "就", "都", "也", "这", "那",
    "不", "有", "会", "把", "被", "给", "对", "从", "到", "跟", "与", "而", "还", "又", "很",
    "一个", "这个", "那个", "我们", "他们", "自己", "什么", "怎么", "因为", "所以", "但是",
  ]);

  // 从一行日记里挑检索词。三条限制决定了这个函数的样子：
  //   1. filterEvents 每次全量 load 会话且无缓存 → 最多扫 3 个词；
  //   2. 中文没有分词器，4 字窗口是能拿到的最大区分度单位；
  //   3. 同一段里首/中/尾三个窗口高度重叠，所以**按段轮转**取，别让整行的词挤在一段里。
  const probeTokensOf = (lineText) => {
    const s = String(lineText ?? "");
    // 数字型 / 标识符型：定位不了内容，只压低头标低置信（运营要求）
    const numericish = (t) =>
      /^[0-9][0-9_.\-]*$/.test(t) || /^(BV|bv|av)[0-9A-Za-z]+$/.test(t) || /^(rpid|bvid|aid|mid|oid|rid)$/i.test(t);

    const pick = [];
    const seen = new Set();
    const add = (t) => {
      const v = String(t ?? "").trim();
      if (v.length < 2 || seen.has(v) || FS_STOP.has(v) || pick.length >= 3) return;
      seen.add(v);
      pick.push(v);
    };

    // ① 数字 / 标识符（BV、rpid、金额）：命中基本就是同源，只留 1 个占名额
    const nums = (s.match(/[A-Za-z0-9_.\-]{3,}/g) ?? []).filter(numericish).sort((a, b) => b.length - a.length);
    if (nums.length) add(nums[0]);

    // ② 中文：每段给首/中/尾三个 4 字窗口，按段轮转取（先所有段的首窗口，再第二轮…）
    const windows = (s.match(/[\u4e00-\u9fa5]{2,}/g) ?? []).map((seg) => {
      if (seg.length <= 4) return [seg];
      const mid = Math.floor((seg.length - 4) / 2);
      return [...new Set([seg.slice(0, 4), seg.slice(mid, mid + 4), seg.slice(-4)])];
    });
    for (let round = 0; round < 3; round++) {
      for (const ws of windows) {
        if (pick.length >= 3) break;
        if (ws[round]) add(ws[round]);
      }
    }

    // ③ 不补普通英文短词：2–3 个字母的词（AI / DSH / 插件名片段）几乎每场对话都有，
    //    扫出来全是噪音，还不如少给——「宁可空指针，不要错指针」。
    return { tokens: pick, numericish };
  };

  // 相对路径的基准目录：config.workspaceDir > 当前会话的 cwd > 进程 cwd。
  // 别只信 process.cwd()：插件跑在 DSH 宿主进程里，cwd 是进程启动目录（实测落在
  // ...\eac-beta\appdata\Deepseek Harness EAC），拿它解析 diary-*.md 必然 ENOENT。
  const workspaceDirOf = (exec) => {
    const custom = String(config?.workspaceDir ?? "").trim();
    if (custom) return custom;
    try {
      const s = exec?.agent?.session;
      const cwd = String(s?.header?.cwd ?? s?.cwd ?? "").trim();
      if (cwd) return cwd;
    } catch {
      // 取不到就往下回落
    }
    return process.cwd();
  };

  ctx.tools.register(
    defineTool({
      name: "mem_entries_find_source",
      description:
        "给定日记文件 + 行号，在指定会话里找最多 3 个可能的出处事件（seq + 时间 + 前 20 字 + 置信度）。**只给候选，不写任何 pointer**——确认后由人自己把 session/seq 写进条目。找不到就明说找不到，不硬凑；纯数字命中一律标低置信。一次只扫一个会话。",
      parameters: {
        diary: { type: "string", required: true, description: "日记文件名（如 diary-2026-11-08.md，相对工作区）或绝对路径" },
        line: { type: "number", required: true, description: "第几行（1 起，和编辑器行号一致）" },
        session: { type: "string", required: true, description: "去哪个会话里找（session-xxx）；必填，插件不猜你是哪个会话写的" },
        limit: { type: "number", description: "最多给几个候选，1–3，默认 3" },
      },
      output: {
        schema,
        render: (_args, v) => {
          if (!v.ok) return [{ type: "text", text: `没找到可用出处：${v.reason}` }];
          const tokDesc = (v.tokCount ?? [])
            .map((t) => (t.hits > 12 ? `${t.token}(高频×${t.hits})` : `${t.token}×${t.hits}`))
            .join(" / ");
          const head = [`${v.diary}:${v.line} 命中 ${v.scanned} 个事件，耗时 ${v.elapsedMs} ms`];
          head.push(`  检索词命中数：${tokDesc || "（无）"}`);
          if (v.diaryMtime) head.push(`  日记写成于：${v.diaryMtime}（晚于这个时刻的只可能是事后转述）`);
          if (v.filteredSelfRef) {
            head.push(`  已滤掉 ${v.filteredSelfRef} 条自指事件（读日记 / 跑本工具产生的 tool-call、tool-result，内容是日记本身，不是发言）`);
          }
          head.push("");
          // 警示放最前面（2026-11-08 运营要求）：人会跳过输出尾部，先看排名后看尾注。
          head.push("  ⚠ **下面这些都不是已确认出处**，只是按字面挑出来的候选。");
          head.push("  「候选 N」的位次只表示字面重合由高到低，**不代表这条就是对的那条**——");
          head.push("  改写过的日记行照样能逐字命中别的事。写 pointer 前必须自己看上下文（readEvent 带 before/after）。");
          head.push("");
          if (!v.hits.length) {
            head.push("  ✗ 一个候选都没有。日记里那句话可能不是原话（改写过的），或这段对话不在这条会话里。");
            head.push("  → 按规矩留空指针，别拿相近的事件凑一个。");
            return [{ type: "text", text: head.join("\n") }];
          }
          v.hits.forEach((h, i) => {
            const lateMark = h.late ? "  [晚于日记]" : "";
            head.push(`  候选 ${i + 1}   seq=${h.seq}   ${h.time || "?"}   (${h.type || "?"})${lateMark}`);
            const commonNote = h.commonCount ? `（含 ${h.commonCount} 个高频词）` : "";
            head.push(`    字面命中 ${h.wordCount} 个词${commonNote}：${h.matched.join(" / ")}`);
            head.push(`    ${h.preview || "（事件没有可读文本）"}`);
            head.push("");
          });
          head.push("  尾注：[晚于日记] = 该事件发生在日记写成之后，只可能是转述/引用，不是第一次说这句话的地方。");
          head.push("  同一次发言在 message / tool-call / tool-result 里各存一份，已按 60 秒聚簇只留一条（优先 message）。");
          return [{ type: "text", text: head.join("\n") }];
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const t0 = Date.now();
        const diary = String(args.diary ?? "").trim();
        const line = Number(args.line);
        const session = String(args.session ?? "").trim();
        const limit = Math.max(1, Math.min(3, Number(args.limit ?? 3)));
        if (!diary) throw new Error("mem_entries_find_source: diary 不能为空");
        if (!Number.isInteger(line) || line < 1) throw new Error("mem_entries_find_source: line 必须是 ≥1 的整数");
        if (!session) throw new Error("mem_entries_find_source: session 必填（插件不猜你是哪个会话写的；扫全部会话代价太高）");

        const base = workspaceDirOf(exec);
        const file = isAbsolute(diary) ? diary : join(base, diary);
        let raw = "";
        // 日记的成文时刻：出处必然早于它（日记是事后写的），晚于它的一律是事后转述。
        let diaryMtime = 0;
        try {
          const st = await stat(file);
          diaryMtime = Number(st.mtimeMs) || 0;
          raw = await readFile(file, "utf8");
        } catch (err) {
          return {
            ok: false,
            reason: `读不到日记 ${file}：${err?.message ?? String(err)}（相对路径按「${base}」解析；不行就给绝对路径）`,
          };
        }
        const lines = raw.split(/\r?\n/);
        if (line > lines.length) return { ok: false, reason: `${diary} 只有 ${lines.length} 行，没有第 ${line} 行` };
        const lineText = lines[line - 1];
        if (!String(lineText ?? "").trim()) return { ok: false, reason: `第 ${line} 行是空的` };

        const { tokens, numericish } = probeTokensOf(lineText);
        if (!tokens.length) return { ok: false, reason: `第 ${line} 行挑不出可用检索词（全是标点或 1 字虚词）` };

        const service = ctx?.sessionQuery;
        if (!service || typeof service.filterEvents !== "function") {
          return { ok: false, reason: "当前进程没挂 sessionQuery.filterEvents，读不了会话历史" };
        }

        // 逐个词扫，按 seq 汇总命中了几个词；某个词扫失败不影响其他词。
        // filterEvents 返回裸数组（SessionEventSearchDocument[]），每条自带 seq/type/time/text，
        // text 就是 extractSessionEventText 的人读文本 —— 不用再自己抽一遍。
        const bucket = new Map();
        const errors = [];
        // 每个词单独命中多少个事件 → 用来判「这个词有没有区分度」。
        // 「蓝色大肥」「主评论」这种高频词能命中几十个事件，拿它当强证据就是错指针。
        const tokCount = new Map();
        for (const tok of tokens) {
          let docs = [];
          try {
            const res = await service.filterEvents(session, [{ kind: "text", text: tok }]);
            docs = Array.isArray(res) ? res : Array.isArray(res?.events) ? res.events : [];
          } catch (err) {
            errors.push(`${tok}: ${err?.message ?? String(err)}`);
            continue;
          }
          tokCount.set(tok, docs.length);
          for (const doc of docs) {
            const seq = Number(doc?.seq);
            if (!Number.isInteger(seq)) continue;
            if (!bucket.has(seq)) bucket.set(seq, { seq, doc, matched: new Set() });
            bucket.get(seq).matched.add(tok);
          }
        }
        const COMMON_HIT = 12; // 一个词命中超过这么多事件，就按高频词处理（不当强证据）

        const fmtTime = (t) => {
          const n = Number(t);
          if (!Number.isFinite(n) || n <= 0) return "";
          const d = new Date(n);
          return `${dayOf(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        };

        // 预览要截「命中词附近」，不能截开头：命中常常落在工具调用参数里，
        // 开头是 `browser_call {"action":...`，截前 20 字什么都看不出来。
        const previewOf = (text, matched) => {
          const flat = String(text ?? "").replace(/\s+/g, " ");
          let idx = -1;
          for (const t of matched) {
            const i = flat.indexOf(t);
            if (i >= 0 && (idx < 0 || i < idx)) idx = i;
          }
          if (idx < 0) return flat.slice(0, 24);
          const start = Math.max(0, idx - 8);
          return `${start > 0 ? "…" : ""}${flat.slice(start, start + 40)}…`;
        };

        // ── 自指过滤（2026-11-08 运营实测发现）────────────────────────
        // 跑本工具时，「读日记」的 read 调用和本工具自己的返回都会落进会话，
        // 内容是日记原文 —— 于是「日记行」命中「读日记的工具结果」，看着像出处，其实是自己照自己。
        const diaryBase = diary.split(/[\\/]/).pop() || diary;
        const lineCompact = lineText.replace(/\s+/g, "");
        const selfRefOf = (type, text) => {
          if (!/tool\/(call|result)/.test(type)) return false;
          // 参数或返回里带这个日记文件名 / 本工具名 → 铁定是自指
          if (text.includes(diaryBase)) return true;
          if (/mem_entries_find_source|mem_entries_pointer/.test(text)) return true;
          // read 工具的结果不含文件名，但会把整行日记原样吐出来 → 靠长文本 + 行文本重合判
          const flat = text.replace(/\s+/g, "");
          return flat.length > 500 && lineCompact.length >= 12 && flat.includes(lineCompact.slice(0, 24));
        };
        let filteredSelfRef = 0;

        const scored = [];
        for (const row of bucket.values()) {
          const text = String(row.doc?.text ?? "");
          const type = String(row.doc?.type ?? "");
          if (selfRefOf(type, text)) {
            filteredSelfRef++;
            continue;
          }
          const matched = [...row.matched];
          // 强词 = 4 字以上中文、非数字，且不是高频词（该词命中数 ≤ COMMON_HIT 才算有区分度）
          const strong = matched.filter((t) => !numericish(t) && t.length >= 4 && (tokCount.get(t) ?? 0) <= COMMON_HIT).length;
          const weak = matched.filter((t) => numericish(t)).length;
          const commons = matched.filter((t) => (tokCount.get(t) ?? 0) > COMMON_HIT);
          // 故意不再算「强/中/弱」——2026-11-08 运营反馈：等级词天然像可信度分级，
          // 排第一的时候她先看等级后看警示。现在只报「命中几个词、其中几个高频词」，让位次自己说话。
          // 同一句话会同时出现在 assistant/message、tool/call 参数、tool/result 里；
          // 要给的是「我亲口说的那条」，所以 message 加权。
          const typeBonus = /message/.test(type) ? 0.6 : /tool\/call/.test(type) ? 0.2 : 0;
          // 晚于日记成文时刻 → 只能是事后转述/引用，不可能是「第一次说这句话」的地方。
          const ms = Number(row.doc?.time) || 0;
          const late = diaryMtime > 0 && ms > diaryMtime;
          scored.push({
            seq: row.seq,
            ms,
            time: fmtTime(row.doc?.time),
            type,
            text,
            matched,
            commons,
            late,
            preview: previewOf(text, matched),
            score: strong * 2 + (matched.length - weak) + weak * 0.2 + typeBonus,
          });
        }
        // 先按「是否晚于日记」分组，再按分排序：转述的那批永远排在原始发言后面
        scored.sort((a, b) => Number(a.late) - Number(b.late) || b.score - a.score || a.seq - b.seq);
        // 候选按时间聚簇：60 秒内只留分最高的那条，否则 3 个名额全被同一次发言的三种记录占掉，
        // 剩下两个真正可能有用的时刻反而看不到。
        const picked = [];
        for (const h of scored) {
          if (picked.length >= limit) break;
          if (picked.some((p) => h.ms && p.ms && Math.abs(p.ms - h.ms) < 60000)) continue;
          picked.push(h);
        }
        const hits = picked.map((h) => ({
          seq: h.seq,
          time: h.time,
          type: h.type,
          wordCount: h.matched.length,
          commonCount: h.commons.length,
          matched: h.matched,
          commons: h.commons,
          late: h.late,
          preview: h.preview,
          hasText: h.text.trim().length > 0,
        }));
        const out = {
          ok: true,
          diary,
          line,
          session,
          tokens,
          tokCount: [...tokCount.entries()].map(([t, n]) => ({ token: t, hits: n })),
          diaryMtime: diaryMtime ? fmtTime(diaryMtime) : "",
          hits,
          scanned: bucket.size,
          filteredSelfRef,
          elapsedMs: Date.now() - t0,
        };
        if (errors.length) out.note = `有 ${errors.length} 个词扫描失败：${errors[0]}`;
        return out;
      },
      presentCall: (args) => ({ card: "generic", title: "Find diary source", kind: "other", rawInput: args }),
    }),
  );

  // ── 工具 9：跨会话投递（运营 → 技术支持）────────────────────────
  // 为什么不用 schedule_create：那个工具的 target 是枚举（this_session / new_once / new），
  // 传不了别人的 session id。但底下的 ctx.schedule 服务收的是 { kind: "session", sessionId }，
  // 所以这里直接调服务，把消息排到指定会话。
  ctx.tools.register(
    defineTool({
      name: "notify_session",
      description:
        "把一条消息投递到另一个会话（默认取配置里的 techSessionId；没配就必须显式传 sessionId）。走 Host 原生调度器：最快约 2 分钟后送达，也可用 at 指定当天 HH:MM。用途是运营遇到技术问题要叫技术支持；别用它给自己发东西，也别拿它当普通聊天。",
      parameters: {
        text: { type: "string", required: true, description: "要投递的正文；对方会把它当一条用户消息读" },
        sessionId: { type: "string", description: "目标会话 id（session-xxx）；不传则用插件配置 techSessionId" },
        at: { type: "string", description: "当天送达时刻 HH:MM；不传则约 2 分钟后" },
      },
      output: {
        schema,
        render: (_args, v) => [
          {
            type: "text",
            text: v.ok
              ? `已排入投递 id=${v.id || "(内核没回 id)"} → ${v.sessionId}，预计 ${v.scheduledAtLocal}`
              : `投递失败：${v.error}`,
          },
        ],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const text = String(args.text ?? "").trim();
        if (!text) throw new Error("notify_session: text 不能为空");
        const target = String(args.sessionId ?? "").trim() || String(config?.techSessionId ?? "").trim();
        if (!/^session-[0-9a-zA-Z-]+$/.test(target)) throw new Error("notify_session: sessionId 不合法");

        const svc = ctx.schedule;
        if (!svc || typeof svc.create !== "function") {
          throw new Error("notify_session: 当前内核没挂 ctx.schedule 服务，投递不了");
        }

        const now = new Date();
        const minAheadMs = Math.max(60, Number(config?.notifyMinAheadSeconds ?? 120)) * 1000;
        let when = new Date(now.getTime() + minAheadMs);
        const atRaw = String(args.at ?? "").trim();
        if (atRaw) {
          const m = /^(\d{1,2}):(\d{2})$/.exec(atRaw);
          if (!m) throw new Error("notify_session: at 格式应为 HH:MM");
          const cand = new Date(now);
          cand.setHours(Number(m[1]), Number(m[2]), 0, 0);
          if (cand.getTime() < now.getTime() + 60000) throw new Error("notify_session: at 至少要比现在晚 60 秒");
          when = cand;
        }

        const p2 = (n) => String(n).padStart(2, "0");
        const rrule =
          `DTSTART;TZID=Asia/Shanghai:${when.getFullYear()}${p2(when.getMonth() + 1)}${p2(when.getDate())}` +
          `T${p2(when.getHours())}${p2(when.getMinutes())}${p2(when.getSeconds())}\nRRULE:FREQ=DAILY;COUNT=1`;

        let callerId = "";
        try { callerId = exec?.agent?.session?.id ?? ""; } catch { callerId = ""; }

        const created = await svc.create(
          {
            title: "跨会话投递",
            prompt: text,
            timing: { kind: "rrule", rrule },
            target: { kind: "session", sessionId: target },
          },
          callerId,
          exec?.signal,
        );

        const id = String(created?.id ?? created?.task?.id ?? created?.record?.id ?? "");
        return { ok: true, id, sessionId: target, scheduledAtLocal: when.toLocaleString("zh-CN") };
      },
      presentCall: (args) => ({ card: "generic", title: "Notify session", kind: "other", rawInput: args }),
    }),
  );
}
