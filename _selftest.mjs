// 离线自检：node _selftest.mjs。只用合成配置与临时目录，无需启动宿主。
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SRC = new URL("./src/index.js", import.meta.url);
const src = await readFile(SRC, "utf8");
let fails = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "  PASS" : "  FAIL"}  ${msg}`);
  if (!cond) fails++;
};

// ── 1. 同源断言：index.js 里必须真的有这几段 ──────────────────
const mustHave = [
  `const seg = /name:\\s*['"]?dsh-soul-md['"]?([\\s\\S]*?)(?:\\n-\\s+id:|\\n-\\s+insert:|$)/.exec(raw);`,
  `const block = /sessions:\\s*(?:\\n([\\s\\S]*?))?(?=\\n\\s{0,4}\\w+:|\\n-\\s|\\s*$)/.exec(seg[1]);`,
  `const t = /^\\s*(session-[0-9a-zA-Z-]+)\\s*:\\s*(.+?)\\s*$/.exec(line);`,
  `const scope = await scopeFor(args.scope, exec);`,
  `name: "mem_entries_timeline",`,
];
console.log("1) index.js 同源断言");
for (const s of mustHave) ok(src.includes(s), `含片段: ${s.slice(0, 46)}…`);
ok((src.match(/const scope = await scopeFor\(args\.scope, exec\);/g) ?? []).length === 10, "10 个工具走 scopeFor（7 旧 + rank + core 预览 + topic 取原文）");
ok(src.includes(`const scope = await scopeFor(explicitScope, exec);`), "append 也走 scopeFor（显式 scope 变量，不直读 args）");
ok(/ctx\.on\("agent\/inbox\/claimed"/.test(src), "注入层挂在 agent/inbox/claimed（装配之前）");
ok(/name: "mem:recall"/.test(src), "注入通道是 systemPrompt.context 的 mem:recall");
ok(/e\.status !== "confirmed"/.test(src), "注入只吃 confirmed，pending 进不去");
ok(/name: "mem:core"/.test(src), "常驻 core 段通道是 systemPrompt.context 的 mem:core");
ok(/config\?\.injectCore \?\? false/.test(src), "injectCore 默认 false（影子期、不注入）");
ok(/CORE_TOPIC_ORDER/.test(src), "core 段按 topic 固定顺序渲染（eac-archive 排最后）");
ok(/e\.status === "confirmed" && !isExpired\(e\)/.test(src), "core 段只吃 confirmed 且未过期");
// P3（2026-11-29）：core 默认只给索引，正文靠 mem_entries_topic 取
ok(/coreMode: z\.string\(\)\.default\("index"\)/.test(src), "coreMode 默认 index（不是把全文铺开）");
ok(/coreRecentPerTopic: z\.number\(\)\.default\(3\)/.test(src), "index 档每主题默认展示最近 3 条");
ok(/name: "mem_entries_topic",/.test(src), "有按主题取原文的工具 mem_entries_topic");
ok(/下面(index|是)索引不是全文/.test(src), "索引档的头必须写明「这是索引不是全文」");
ok(/记忆是按线索重组的/.test(src), "索引档的头点明「记忆按线索重组」这一前提");
ok(!/sanitizeScope\(args\.scope\)/.test(src), "没有残留直接读 args.scope 的旧写法");

// ── 2. 用合成配置验证 scope 推导（不读本机 profile：发布版必须能独立跑）────
console.log("2) 从合成 cordis.patch.yml 推导 scope");
const FIXTURE = [
  "- id: soul-md",
  "  name: dsh-soul-md",
  "  config:",
  "    cards:",
  "      ops: |",
  "        你是运营。",
  "      tech: |",
  "        你是技术支持。",
  "    sessions:",
  "      session-aaaaaaaa-1111-4111-8111-111111111111: ops",
  "      session-bbbbbbbb-2222-4222-8222-222222222222: tech",
  "      session-cccccccc-3333-4333-8333-333333333333: none",
  '      session-dddddddd-4444-4444-8444-444444444444: "ops"',
  "    disabledCards:",
  "      - ops",
  "- id: some-other-plugin",
  "  name: something-else",
].join("\n");

const map = new Map();
{
  const seg = /name:\s*['"]?dsh-soul-md['"]?([\s\S]*?)(?:\n-\s+id:|\n-\s+insert:|$)/.exec(FIXTURE);
  ok(!!seg, "能从 patch 里切出 dsh-soul-md 段");
  const block = seg && /sessions:\s*(?:\n([\s\S]*?))?(?=\n\s{0,4}\w+:|(?:\n-\s)|\s*$)/.exec(seg[1]);
  ok(!!(block && block[1]), "能切出 sessions 块");
  for (const line of (block?.[1] ?? "").split(/\r?\n/)) {
    const t = /^\s*(session-[0-9a-zA-Z-]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (!t) continue;
    const card = t[2].replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();
    if (!card || card === "none") continue;
    map.set(t[1], card);
  }
}
console.log("   映射:", [...map.entries()].map(([k, v]) => `${k.slice(0, 16)}…→${v}`).join(", ") || "(空)");
ok(map.size === 3, `3 条有效绑定（none 被过滤，实际 ${map.size}）`);
ok(map.get("session-aaaaaaaa-1111-4111-8111-111111111111") === "ops", "未加引号的卡名解析正确");
ok(map.get("session-bbbbbbbb-2222-4222-8222-222222222222") === "tech", "第二张卡解析正确");
ok(map.get('session-dddddddd-4444-4444-8444-444444444444') === "ops", "带引号的卡名会去掉引号");
ok(!map.has("session-cccccccc-3333-4333-8333-333333333333"), "绑 none 的会话不进映射");
ok(![...map.values()].includes("none"), "none 绑定已被过滤掉");

// 回落规则
const scopeFor = async (explicit, sid) => {
  const e = String(explicit ?? "").trim();
  if (e) return e;
  if (sid && map.get(sid)) return map.get(sid);
  return "global"; // = config.defaultScope
};
ok((await scopeFor("", "session-bbbbbbbb-2222-4222-8222-222222222222")) === "tech", "绑卡会话不传 scope → 用卡名（不落 global）");
ok((await scopeFor("", "session-eeeeeeee-5555-4555-8555-555555555555")) === "global", "未绑卡的会话 → 回落 global（行为不变）");
ok((await scopeFor("", "")) === "global", "拿不到会话 id → 回落 global");
ok((await scopeFor("misc-lane", "session-bbbbbbbb-2222-4222-8222-222222222222")) === "misc-lane", "显式 scope 优先");

// ── 3. 按月归集（timeline 的核心）──────────────────────────────
console.log("3) 按月时间线归集");
const today = new Date();
const isExpired = (e) => {
  if (e.status === "expired" || e.status === "superseded") return true;
  const s = String(e.expires_after ?? "").trim().toLowerCase();
  const m = /^(\d+)\s*d$/.exec(s);
  if (!m) return false;
  const base = e.date_effective || e.date_spoken;
  const t = Date.parse(`${base}T00:00:00`);
  return Number.isNaN(t) ? false : Date.now() > t + Number(m[1]) * 86400000;
};
const monthOf = (e) => {
  const raw = String(e.date_spoken || e.date_effective || "").trim();
  return /^\d{4}-\d{2}/.test(raw) ? raw.slice(0, 7) : "";
};
const fixture = [
  { id: "a", topic: "tech", status: "confirmed", date_spoken: "2026-10-03", date_effective: "2026-10-03" },
  { id: "b", topic: "bili", status: "confirmed", date_spoken: "2026-10-21", date_effective: "2026-10-21" },
  { id: "c", topic: "tech", status: "pending", date_spoken: "2026-11-01", date_effective: "2026-11-01" },
  { id: "d", topic: "tech", status: "expired", date_spoken: "2026-11-02", date_effective: "2026-11-02" },
  { id: "e", topic: "misc", status: "confirmed", date_spoken: "", date_effective: "2026-09-15" },
  { id: "f", topic: "misc", status: "confirmed", date_spoken: "", date_effective: "" },
];
const pick = (inc) => fixture.filter((e) => (inc || !isExpired(e)) && monthOf(e) !== "");
const kept = pick(false).map((e) => e.id);
ok(!kept.includes("d"), "过期条目默认不计入");
ok(!kept.includes("f"), "两个日期都空的条目不进时间线");
ok(kept.includes("e"), "只有 date_effective 的按它归月（2026-09）");
const byMonth = new Map();
for (const e of pick(false)) {
  const m = monthOf(e);
  byMonth.set(m, (byMonth.get(m) ?? 0) + 1);
}
const months = [...byMonth.entries()].sort((a, b) => b[0].localeCompare(a[0]));
ok(months[0][0] === "2026-11" && months[0][1] === 1, "最近月在最前（11 月 1 条，pending 也算）");
ok(months.some(([m, n]) => m === "2026-10" && n === 2), "10 月 2 条");
ok(pick(true).length === kept.length + 1, "include_expired=true 时过期条目回来");

// ── 4. find_source：提词与置信度规则 ───────────────────────────
console.log("4) find_source 提词 / 置信度");
const fsMust = [
  `name: "mem_entries_find_source",`,
  `const probeTokensOf = (lineText) => {`,
  `service.filterEvents(session, [{ kind: "text", text: tok }])`,
  `const numericish = (t) =>\n      /^[0-9][0-9_.\\-]*$/.test(t) || /^(BV|bv|av)[0-9A-Za-z]+$/.test(t) || /^(rpid|bvid|aid|mid|oid|rid)$/i.test(t);`,
];
for (const s of fsMust) ok(src.includes(s), `含片段: ${s.slice(0, 40)}…`);
ok(src.includes("const start = Math.max(0, idx - 8);"), "预览截命中词附近（不截开头，否则工具调用一眼看不出内容）");
ok(src.includes("elapsedMs: Date.now() - t0"), "返回里带耗时（filterEvents 无缓存，慢要能看见）");
ok(src.includes("s?.header?.cwd ?? s?.cwd"), "相对路径按会话 cwd 解析（process.cwd() 实测指向 appdata，不可信）");
ok(src.includes("(tokCount.get(t) ?? 0) <= COMMON_HIT"), "高频词降权（「蓝色大肥」这种命中几十个事件的词不算强证据）");
ok(src.includes("/message/.test(type) ? 0.6"), "message 类事件加权（同一句话在 message / tool/call / tool/result 里都有）");
ok(src.includes("Math.abs(p.ms - h.ms) < 60000"), "候选按 60 秒聚簇（别让同一次发言占满 3 个名额）");
ok(!/find_source[\s\S]{0,4000}?\.ref\s*=/.test(src.split('name: "mem_entries_find_source"')[1] ?? ""), "find_source 段里不写 ref（不自动存 pointer）");

const FS_STOP = new Set(["的", "了", "是", "我", "你", "他", "她", "它", "在", "和", "就", "都", "也", "这", "那", "不", "有", "会", "把", "被", "给", "对", "从", "到", "跟", "与", "而", "还", "又", "很", "一个", "这个", "那个", "我们", "他们", "自己", "什么", "怎么", "因为", "所以", "但是"]);
const numericish = (t) => /^[0-9][0-9_.\-]*$/.test(t) || /^(BV|bv|av)[0-9A-Za-z]+$/.test(t) || /^(rpid|bvid|aid|mid|oid|rid)$/i.test(t);
const probeTokensOf = (lineText) => {
  const s = String(lineText ?? "");
  const pick = [];
  const seen = new Set();
  const add = (t) => {
    const v = String(t ?? "").trim();
    if (v.length < 2 || seen.has(v) || FS_STOP.has(v) || pick.length >= 3) return;
    seen.add(v);
    pick.push(v);
  };
  const nums = (s.match(/[A-Za-z0-9_.-]{3,}/g) ?? []).filter(numericish).sort((a, b) => b.length - a.length);
  if (nums.length) add(nums[0]);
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
  if (pick.length < 3) {
    // 测试里也保持同一取舍：不补普通英文短词（噪音大）
  }
  return { tokens: pick, numericish };
};
const line20 = "省流那句最准：怕的不是 AI 想毁灭人类，是它被派了不可能完成的任务、顺手毁灭人类。";
const { tokens } = probeTokensOf(line20);
console.log(`   提词结果: ${tokens.join(" / ")}`);
ok(src.includes("return { tokens: pick, numericish };"), "源码同样只留 3 个词（filterEvents 无缓存，词多就是多等几秒）");
ok(tokens.length > 0 && tokens.length <= 3, `提词数量 1–3（实际 ${tokens.length}）`);
ok(tokens.some((t) => /^[\u4e00-\u9fa5]{4}$/.test(t)), "含 4 字中文块（区分度靠它）");
ok(new Set(tokens.map((t) => t.slice(0, 2))).size >= 2, "三个词不是全挤在同一段（按段轮转生效）");
ok(!tokens.includes("的") && !tokens.includes("不是"), "停用词 / 2 字虚词没进候选");
ok(probeTokensOf("rpid 323320333584 和 BV1WqpS66E7w").tokens.every((t) => numericish(t)), "纯数字/BV 行只出数字型词");
ok(numericish("BV1WqpS66E7w") && numericish("323320333584") && !numericish("毁灭人类"), "数字型判定：BV/rpid=真，中文=假");
// 展示措辞（2026-11-08 运营第二轮反馈）：等级词天然像可信度分级，全砍掉，只报计数
console.log("4b) 展示措辞：不摆等级、警示前置");
ok(!src.includes("wordMatch") && !src.includes('? "强"') && !src.includes('? "弱"'), "源码里没有 强/中/弱 等级词");
ok(src.includes("字面命中 ${h.wordCount} 个词"), "改成「字面命中 N 个词（含 M 个高频词）」");
ok(src.includes("候选 ${i + 1}"), "位次就叫「候选 N」，不叫置信度");
ok(src.indexOf("都不是已确认出处") > 0 && src.indexOf("都不是已确认出处") < src.indexOf("候选 ${i + 1}"), "警示排在候选列表前面（人会跳过输出尾部）");

// 自指过滤：read 日记产生的 tool-result / 本工具自己的返回，不能当出处
console.log("5) 自指过滤");
ok(src.includes("const selfRefOf = (type, text) => {"), "有自指判定函数");
ok(src.includes("if (text.includes(diaryBase)) return true;"), "带日记文件名 → 判自指");
ok(src.includes("/mem_entries_find_source|mem_entries_pointer/.test(text)"), "带本工具名 → 判自指（跑一次工具就污染一次）");
ok(src.includes("filteredSelfRef,"), "自指条数会回报给调用方（不悄悄吞掉）");
const selfRefOf = (type, text, diaryBase) => {
  if (!/tool\/(call|result)/.test(type)) return false;
  if (text.includes(diaryBase)) return true;
  if (/mem_entries_find_source|mem_entries_pointer/.test(text)) return true;
  const flat = text.replace(/\s+/g, "");
  const lineCompact = "省流那句最准：怕的不是 AI 想毁灭人类，是它被派了不可能完成任务、顺手毁灭人类。".replace(/\s+/g, "");
  return flat.length > 500 && lineCompact.length >= 12 && flat.includes(lineCompact.slice(0, 24));
};
ok(selfRefOf("tool/result", '{"diary":"diary-2026-11-06.md","line":20}', "diary-2026-11-06.md") === true, "工具参数里带日记名 → 过滤");
ok(selfRefOf("tool/result", "已提议 m-xxx … mem_entries_find_source 返回", "diary-2026-11-06.md") === true, "本工具返回被会话记下 → 过滤");
ok(selfRefOf("assistant/message", "diary-2026-11-06.md 第 20 行写的是…", "diary-2026-11-06.md") === false, "assistant/message 不受影响（她说的话照常可当出处）");
ok(selfRefOf("tool/result", "短工具结果，不含日记名", "diary-2026-11-06.md") === false, "无关的短 tool-result 不误杀");

// 时间序：出处必然早于日记成文时刻（日记是事后写的）
console.log("6) 时间序过滤（晚于日记 = 事后转述）");
ok(src.includes("const late = diaryMtime > 0 && ms > diaryMtime;"), "有「晚于日记成文」判定");
ok(src.includes("Number(a.late) - Number(b.late) || b.score - a.score"), "排序时转述批次永远排在原始发言后面");
ok(src.includes('const lateMark = h.late ? "  [晚于日记]" : "";'), "输出里给转述候选打标记");
ok(src.includes("const st = await stat(file);"), "读日记时同时取 mtime");
const lateOf = (mtime, eventMs) => mtime > 0 && eventMs > mtime;
const M = Date.parse("2026-11-06T22:01:00");
ok(lateOf(M, Date.parse("2026-11-06T13:33:00")) === false, "13:33 的发评论事件 → 早于日记，不是转述");
ok(lateOf(M, Date.parse("2026-11-08T16:40:00")) === true, "11-08 的转述 → 晚于日记，标转述");
ok(lateOf(0, Date.parse("2026-11-08T16:40:00")) === false, "拿不到 mtime 时不乱判");

ok(probeTokensOf("   ").tokens.length === 0, "空行/纯标点 → 没有候选词");

// ── 7. P1 打分：BM25-lite + 加权 RRF + 证据门槛 ────────────────
console.log("7) P1 打分：BM25-lite + 加权 RRF + 证据门槛");
ok(src.includes("const BM25_K1 = 1.2;") && src.includes("const BM25_B = 0.75;"), "BM25 参数在位（k1=1.2 / b=0.75）");
ok(src.includes("const RRF_K = 60;") && src.includes("const RRF_W = { bm25: 1.0, topic: 0.6 };"), "RRF 常量在位（k=60；bm25 1.0 / topic 0.6）");
ok(src.includes("const specificMax = Math.max(1, Math.floor(N * 0.3));"), "证据门槛：够特别的词 = 出现于 ≤30% 条目");
ok(src.includes("if (!specific.length && !anyTopic) return [];"), "全是泛词时直接不说话（宁缺勿错）");
ok(src.includes("const termsOf = (text) => {") && src.includes("out.push(seg.slice(i, i + 2));"), "termsOf 与 tokensOf 同一套切词，但保留词频");
ok(src.includes("bm25 += (idfOf(t) * (f * (BM25_K1 + 1))) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (d.len / avgLen)));"), "BM25 公式（含长度归一）原样在源里");
ok(src.includes("cur.score += w / (RRF_K + i + 1);"), "RRF 融合：w/(k+rank)");
ok(src.includes("routes,") && src.includes("matched: r.matched.slice(0, 6),"), "命中带解释字段（走哪一路 / 命中哪些词）");
ok(src.includes("rrf=${h.score} bm25=${h.bm25}"), "rank 工具把两路分数都印出来");
ok(!src.includes("probe: {"), "一次性 probe 诊断已删除");
ok(!src.includes("先用最朴素的词面重合排序"), "旧的重合计数排序已替换");

// ── 8. P2：auto 档 + 同轮去重 + 同 topic 冷却 + 三面可见性 ─────
console.log("8) P2：auto 档与三面可见性");
ok(src.includes("if (used + line.length + 1 > budget) break;"), "auto 档按预算逐条塞，塞不下就停");
ok(src.includes("return text.slice(0, m.maxChars);"), "总长硬顶 maxChars（再多也只到这儿）");
  ok(src.includes("if (last && st.turn != null && last.turn === st.turn) return \"\";"), "同一轮只注入一次");
ok(src.includes("const t = topicCooldown.get(`${st.scope}|${h.topic}`);"), "同 scope+同 topic 冷却查表");
ok(src.includes("for (const h of kept) topicCooldown.set(`${st.scope}|${h.topic}`, now);"), "注入后记账冷却时间");
ok(src.includes("content: String(r.e.content ?? \"\").slice(0, 160),"), "命中带正文（auto 档要用）");
ok(src.includes("if (e.status === \"superseded\" || e.status === \"pending\") {"), "superseded/pending 默认从检索里拿掉");
ok(src.includes("} else if (e.status !== \"confirmed\" && e.status !== \"expired\") {"), "expired 仍可检索（只是不被动注入）");
ok(src.includes("const pickHits = (st, m, now) => {") && src.includes("const composeRecall = (kept, m) => {"), "挑条目 / 拼文字拆成两个纯函数（可单测）");
ok(src.includes("mode: m.mode,") && src.includes("kind: \"assemble\","), "assemble 记录里带 mode，能区分 hint / auto");



// ── 9. 直接加载生产路径与绑定函数，替换宿主提供的 home，不访问本机配置 ──
console.log("9) 独立数据目录与绑定");
const imports = src.slice(0, src.indexOf("import z from"));
const helpers = src.slice(src.indexOf("export function apply"), src.indexOf("  const pad ="));
const code = imports + helpers + `
  const resolveDshHome = () => ctx.home;
  return { baseDir, fileOf, scopeFor, scopeForSync };
} `;
const { apply } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
const tmp = await mkdtemp(join(tmpdir(), "memory-ours-test-"));
try {
  const home = join(tmp, "upgrade");
  const old = join(home, "soul-md", "memory-ours");
  const root = join(home, "memory-ours");
  const file = join(root, "bindings.json");
  const profile = join(home, "profiles", "desktop");
  const patch = join(profile, "cordis.patch.yml");
  const session = "session-bbbbbbbb-2222-4222-8222-222222222222";
  const cwd = "E:\\wechatdsh";
  const exec = { agent: { session: { id: session, header: { cwd } } } };
  const workspaceOnly = { agent: { session: { cwd: "e:/WechatDSH/" } } };
  const data = join("tech", "entries.jsonl");
  await mkdir(join(old, "tech"), { recursive: true });
  await writeFile(join(old, data), "original\n");
  await writeFile(join(old, "recall-log.jsonl"), "log\n");
  await mkdir(profile, { recursive: true });
  await writeFile(patch, "- insert:\n" + FIXTURE.replace("    sessions:", [
    "    workspaces:", "      E:\\wechatdsh: 微信小助手", "    sessions:",
  ].join("\n")).replace(/^/gm, "    ") + "\n      config:\n        sessions:\n          session-other: wrong");
  const api = apply({ home }, { defaultScope: "fallback" });
  ok(!existsSync(root), "首次使用前不创建新目录");
  ok(api.scopeForSync("", exec) === "tech", "同步冷启动导入绑定，会话优先于工作区");
  ok(api.baseDir() === root && api.fileOf("tech") === join(root, data), "新默认路径与 scope 子目录");
  ok(await readFile(join(root, data), "utf8") === "original\n" &&
     await readFile(join(old, data), "utf8") === "original\n", "条目复制成功且原件保留");
  ok(await readFile(join(root, "recall-log.jsonl"), "utf8") === "log\n", "完整迁移根目录日志");
  await writeFile(join(root, data), "new\n");
  ok(apply({ home }, {}).baseDir() === root && await readFile(join(root, data), "utf8") === "new\n", "重启不覆盖已迁移数据");
  const seeded = JSON.parse(await readFile(file, "utf8"));
  ok(Object.keys(seeded.sessions).length === 4 && seeded.sessions[session] === "tech"
     && seeded.sessions["session-cccccccc-3333-4333-8333-333333333333"] === "none", "导入四条会话绑定（含显式 none）");
  ok(seeded.workspaces[cwd] === "微信小助手" && await api.scopeFor("", workspaceOnly) === "微信小助手", "导入工作区，兼容 Windows 大小写与分隔符");
  ok(await api.scopeFor("manual", exec) === "manual" && api.scopeForSync("manual", exec) === "manual", "显式 scope 覆盖两种绑定");
  await writeFile(patch, FIXTURE.replace(": tech", ": changed"));
  ok(await apply({ home }, {}).scopeFor("", exec) === "tech", "已有绑定不再跟随旧配置");
  await rm(patch);
  await writeFile(file, JSON.stringify({ sessions: { [session]: "技术支持" }, workspaces: { [cwd]: "备用" } }));
  ok(await api.scopeFor("", exec) === "技术支持", "无 profile 配置，15 秒内发现 bindings 变更");
  ok(apply({ home }, {}).scopeForSync("", { agent: { session } }) === "技术支持", "同步装配支持字符串会话 ID");
  await writeFile(file, "{");
  ok(api.scopeForSync("", exec) === "fallback" && await api.scopeFor("", exec) === "fallback", "文件损坏后同步和异步都回落");
  ok(await readFile(file, "utf8") === "{", "损坏的文件留给用户修复");
  await writeFile(file, JSON.stringify({ workspaces: { [cwd]: "修复" } }));
  ok(api.scopeForSync("", exec) === "修复", "修复后立即按 header.cwd 匹配");
  // 用 Host 替身注册真实工具和注入回调，禁用异步日志以免它与临时目录清理竞争。
  const runtime = imports + "const defineTool = t => t;\n" +
    src.slice(src.indexOf("const STATUSES")).replace("const logRecall = async (row) => {", "const logRecall = async (row) => { return;");
  const plugin = await import("data:text/javascript;base64," + Buffer.from(runtime).toString("base64"));
  const registered = {}, prompts = {}, claims = [];
  plugin.apply({
    tools: { register(t) { registered[t.name] = t; } },
    systemPrompt: { context(p) { prompts[p.name] = p; }, section(p) { prompts[p.name] = p; } },
    on(event, handler) { if (event === "agent/inbox/claimed") claims.push(handler); },
  }, { baseDir: root, injectCore: true });
  for (const scope of ["修复", "重绑"]) {
    await mkdir(join(root, scope), { recursive: true });
    await writeFile(join(root, scope, "entries.jsonl"), JSON.stringify({ id: "m-test", status: "confirmed", topic: "tech", content: "测试条目" }) + "\n");
  }
  const result = await registered.mem_entries_index.execute({}, exec);
  ok(result.scope === "修复" && result.total === 1 && result.dir === join(root, "修复"), "真实 index 工具按工作区读取条目");
  for (const claim of claims) await claim({ ...exec, message: { content: [{ type: "text", text: "测试条目" }] }, turn: 1 });
  const assembly = { agent: { session } };
  ok(prompts["mem:core"].text(assembly).startsWith("[memory-core] 修复 已确认 1 条"), "装配只有 ID 时保留 claimed 的工作区");
  await writeFile(file, JSON.stringify({ sessions: { [session]: "重绑" } }));
  ok(prompts["mem:core"].text(assembly).startsWith("[memory-core] 重绑 已确认 1 条"), "重新绑定后装配不复用旧 scope");

  // ── 10. ours v0.3：角色卡（cards.json + cards/<id>.md）、绑定解析与人设注入 ──
  console.log("10) ours v0.3 角色卡");
  {
    const croot = join(tmp, "cards-root");
    await mkdir(join(croot, "cards"), { recursive: true });
    const registry = (nameOverride = {}) => ({
      version: 1,
      cards: [
        { id: "tech", name: nameOverride.tech ?? "技术支持", order: 0, aliases: ["技术支持"] },
        { id: "ops", name: nameOverride.ops ?? "B站运营", order: 1, aliases: ["B站运营"] },
        { id: "wechat", name: "微信小助手", order: 2, aliases: ["微信小助手"] },
      ],
    });
    await writeFile(join(croot, "cards.json"), JSON.stringify(registry(), null, 2));
    await writeFile(join(croot, "cards", "tech.md"), "你是技术支持。\n");
    await writeFile(join(croot, "cards", "ops.md"), "你是运营。\n");
    await writeFile(join(croot, "cards", "wechat.md"), "你是微信小助手。\n");
    for (const [dir, line] of [["tech", "m-1"], ["ops", "m-2"], ["global", null]]) {
      await mkdir(join(croot, dir), { recursive: true });
      await writeFile(join(croot, dir, "entries.jsonl"),
        line ? JSON.stringify({ id: line, status: "confirmed", topic: "tech", content: line }) + "\n" : "");
    }
    const S_TECH = "session-11111111-1111-4111-8111-111111111111";
    const S_OPS = "session-22222222-2222-4222-8222-222222222222";
    const S_NONE = "session-33333333-3333-4333-8333-333333333333";
    const W = "E:\\wechatdsh";
    await writeFile(join(croot, "bindings.json"), JSON.stringify({
      sessions: { [S_TECH]: "tech", [S_OPS]: "B站运营", [S_NONE]: "none" },
      workspaces: { [W]: "wechat" },
    }));
    const registered2 = {}, prompts2 = {};
    const p2 = await import("data:text/javascript;base64," + Buffer.from(runtime).toString("base64"));
    p2.apply({
      tools: { register(t) { registered2[t.name] = t; } },
      systemPrompt: { context(p) { prompts2[p.name] = p; }, section(p) { prompts2[p.name] = p; } },
      on() {},
    }, { baseDir: croot, injectCore: true, injectPersona: true });
    const execOf = (sid, cwd) => ({ agent: { session: { id: sid, header: { cwd } } } });
    const persona = prompts2["ours:persona"];
    ok(!!persona && persona.order === 0 && persona.interpolate === false, "注册 ours:persona section（order 0，不插值）");
    ok(persona.text(execOf(S_TECH)) === "你是技术支持。\n", "会话绑 tech → 注入 cards/tech.md 原文（含换行）");
    ok(persona.text(execOf("session-unknown")) === "", "无绑定会话不注入人设（fail-open）");
    ok(persona.text(execOf(S_NONE)) === "", "显式 none 不注入人设");
    ok(persona.text(execOf("session-new", W.toLowerCase() + "\\")) === "你是微信小助手。\n", "工作区绑定按大小写/路径归一命中");
    const idx = await registered2.mem_entries_index.execute({}, execOf(S_OPS));
    ok(idx.scope === "ops" && idx.total === 1, "旧中文绑定名 B站运营 解析成 id ops（记忆目录 ops）");
    const byAlias = await registered2.mem_entries_index.execute({ scope: "B站运营" }, execOf(S_TECH));
    ok(byAlias.scope === "ops" && byAlias.total === 1, "显式 scope 传旧名同样映射到 ops");
    const noneMem = await registered2.mem_entries_index.execute({}, execOf(S_NONE));
    ok(noneMem.scope === "global" && noneMem.total === 0, "none：不注入人设，记忆回落 defaultScope(global)");
    const wsMem = await registered2.mem_entries_index.execute({}, execOf("session-new", W));
    ok(wsMem.scope === "wechat", "工作区默认卡同时决定记忆 scope");
    const card = await registered2.card_read.execute({}, execOf(S_TECH));
    ok(card.found === true && card.id === "tech" && card.name === "技术支持" && card.text === "你是技术支持。\n" && card.source === "binding", "card_read 读本会话生效的卡");
    const card2 = await registered2.card_read.execute({ id: "B站运营" }, execOf(S_TECH));
    ok(card2.found === true && card2.id === "ops" && card2.source === "lookup", "card_read 可按显示名读指定卡");
    const card3 = await registered2.card_read.execute({ id: "nope" }, execOf(S_TECH));
    ok(card3.found === false, "card_read 不存在的卡 found=false");
    // injectPersona=false（默认）：同一份数据也不注入，避免与 soul-md 双注
    const prompts3 = {};
    const p3 = await import("data:text/javascript;base64," + Buffer.from(runtime).toString("base64"));
    p3.apply({
      tools: { register() {} },
      systemPrompt: { context(p) { prompts3[p.name] = p; }, section(p) { prompts3[p.name] = p; } },
      on() {},
    }, { baseDir: croot });
    ok(prompts3["ours:persona"].text(execOf(S_TECH)) === "", "injectPersona 默认 false（影子期不注入）");
    // 显示名可改：改 name 不动 id，绑定（旧名 alias）仍落到 tech
    await writeFile(join(croot, "cards.json"), JSON.stringify(registry({ tech: "技术支持·新" }), null, 2));
    ok((await registered2.card_read.execute({}, execOf(S_TECH))).id === "tech"
       && (await registered2.mem_entries_index.execute({}, execOf(S_TECH))).scope === "tech", "改显示名不影响 id 与绑定");
    // 卡片正文缺失：人设注入为空、card_read 报 card-text-missing，其余照旧
    await rm(join(croot, "cards", "ops.md"));
    ok(persona.text(execOf(S_OPS)) === "", "卡正文缺失时人设注入为空");
    const missing = await registered2.card_read.execute({}, execOf(S_OPS));
    ok(missing.found === false && missing.reason === "card-text-missing", "card_read 报 card-text-missing");
    // cards.json 坏掉：不崩，退回旧世界（scope 名就是绑定值字面量）
    await writeFile(join(croot, "cards.json"), "{");
    ok(persona.text(execOf(S_TECH)) === "", "cards.json 损坏时人设注入为空不崩");
    const broken = await registered2.mem_entries_index.execute({}, execOf(S_TECH));
    ok(broken.scope === "tech", "cards.json 损坏时工具不崩（退回字面量 scope）");
    const brokenCard = await registered2.card_read.execute({}, execOf(S_TECH));
    ok(brokenCard.found === false && brokenCard.reason === "no-cards-registry", "cards.json 损坏时 card_read 返回 no-cards-registry");
  }

  const clean = join(tmp, "clean");
  const custom = join(tmp, "custom");
  const fresh = apply({ home: clean }, { baseDir: custom });
  ok(await fresh.scopeFor("", exec) === "global" && fresh.baseDir() === custom && !existsSync(clean), "自定义目录不触碰默认路径");
  ok(JSON.stringify(JSON.parse(await readFile(join(custom, "bindings.json"), "utf8"))) === '{"sessions":{},"workspaces":{}}', "全新安装生成空映射");

  // 在临时副本里模拟复制中断，不依赖管理员权限或平台特有文件权限。
  const retryHome = join(tmp, "retry");
  const retryOld = join(retryHome, "soul-md", "memory-ours");
  await mkdir(retryOld, { recursive: true });
  await writeFile(join(retryOld, "log"), "ok");
  const fault = code.replace("cpSync(old, stage,", 'if (ctx.fail) { writeFileSync(join(stage, "partial"), "x"); throw Error("copy"); } cpSync(old, stage,');
  const ctx = { home: retryHome, fail: true };
  const retry = (await import("data:text/javascript;base64," + Buffer.from(fault).toString("base64"))).apply(ctx, {});
  ok(retry.baseDir() === retryOld && (await readdir(retryHome)).length === 1, "复制失败仍可用旧库，无半成品");
  ctx.fail = false;
  ok(await readFile(join(retry.baseDir(), "log"), "utf8") === "ok" && retry.baseDir() === join(retryHome, "memory-ours"), "同一实例可重试迁移");

  // ── 11. ours v0.3 角色卡管理 HTTP API（假 webServer 捕获 prefix spec，假 req/res 走全流程）──
  console.log("11) 角色卡 HTTP API");
  {
    const { EventEmitter } = await import("node:events");
    const eroot = join(tmp, "cards-http");
    await mkdir(join(eroot, "cards"), { recursive: true });
    await mkdir(join(eroot, "ops"), { recursive: true });
    await writeFile(join(eroot, "cards.json"), JSON.stringify({
      version: 1,
      cards: [
        { id: "tech", name: "技术支持", order: 0, aliases: [] },
        { id: "ops", name: "B站运营", order: 1, aliases: ["B站运营"] },
      ],
    }, null, 2));
    await writeFile(join(eroot, "cards", "tech.md"), "你是技术支持。\n");
    await writeFile(join(eroot, "cards", "ops.md"), "你是运营。\n");
    await writeFile(join(eroot, "ops", "entries.jsonl"), JSON.stringify({ id: "m-x", status: "confirmed", topic: "ops", content: "运营条目" }) + "\n");
    await writeFile(join(eroot, "bindings.json"), JSON.stringify({ sessions: { "session-aaaa": "ops" }, workspaces: { "E:\\proj": "ops" } }));
    let spec = null;
    const reg3 = {}, prompts4 = {};
    const p4 = await import("data:text/javascript;base64," + Buffer.from(runtime).toString("base64"));
    const api4 = p4.apply({
      tools: { register(t) { reg3[t.name] = t; } },
      systemPrompt: { context(p) { prompts4[p.name] = p; }, section(p) { prompts4[p.name] = p; } },
      on() {},
      webServer: { register(s) { spec = s; return () => {}; } },
    }, { baseDir: eroot, injectPersona: true });
    ok(!!spec && spec.kind === "prefix" && spec.path === "/dsh-memory-ours", "注册 webServer prefix 路由 /dsh-memory-ours");
    const call = async (method, url, body, raw) => {
      const req = new EventEmitter();
      req.method = method; req.url = url; req.destroy = () => {};
      let done; const fin = new Promise((r) => { done = r; });
      const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(s) { this.body = s; done(); } };
      const running = Promise.resolve(spec.handler(req, res));
      if (raw !== undefined) req.emit("data", Buffer.from(raw));
      else if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
      req.emit("end");
      await running;
      await fin;
      let json = null; try { json = JSON.parse(res.body); } catch {}
      return { status: res.statusCode, json, headers: res.headers };
    };
    let r = await call("GET", "/dsh-memory-ours/state");
    ok(r.status === 200 && r.json.ok === true && r.json.registry === true && r.json.cards.length === 2
       && r.json.cards[1].text === "你是运营。\n" && r.json.settings.injectPersona === true
       && r.headers["cache-control"] === "no-store", "GET /state 返回卡列表、正文、绑定与开关");
    r = await call("POST", "/dsh-memory-ours/cards", { name: "译文助手", aliases: "翻译，译文、译者, 翻译", text: "你是译者。\n" });
    const made = r.json.cards.find((c) => c.name === "译文助手");
    ok(r.status === 200 && !!made && /^card-[a-z0-9]{4}$/.test(made.id) && made.aliases.join("|") === "翻译|译文|译者"
       && made.order === 2 && await readFile(join(eroot, "cards", made.id + ".md"), "utf8") === "你是译者。\n", "POST /cards 新建：自动 ID、别名去重拆分、order 递增、正文落盘");
    r = await call("POST", "/dsh-memory-ours/cards", { name: "技术支持", text: "x" });
    ok(r.status === 409 && /同名/.test(r.json.message), "POST /cards 显示名与已有卡冲突 → 409");
    r = await call("POST", "/dsh-memory-ours/cards", { name: "译员", id: "translator", aliases: ["翻译员"], text: "v1" });
    ok(r.status === 200 && r.json.cards.some((c) => c.id === "translator" && c.name === "译员") && r.json.cards.length === 4, "POST /cards 支持自定义 ID");
    r = await call("POST", "/dsh-memory-ours/cards", { name: "x", id: "Bad_ID", text: "" });
    ok(r.status === 400, "POST /cards ID 不合规 → 400");
    r = await call("POST", "/dsh-memory-ours/cards", { name: "x", id: "translator", text: "" });
    ok(r.status === 409 && /已存在/.test(r.json.message), "POST /cards ID 重复 → 409");
    r = await call("POST", "/dsh-memory-ours/cards", { name: "  ", text: "" });
    ok(r.status === 400, "POST /cards 空名字 → 400");
    r = await call("POST", "/dsh-memory-ours/cards", { name: "别名撞车", aliases: ["翻译"], text: "" });
    ok(r.status === 409 && /别名/.test(r.json.message), "POST /cards 别名被占 → 409");
    r = await call("PUT", "/dsh-memory-ours/cards", { id: "ops", name: "运营", text: "你是运营。v2\n" });
    ok(r.status === 200 && r.json.cards.find((c) => c.id === "ops").name === "运营"
       && r.json.cards.find((c) => c.id === "ops").text === "你是运营。v2\n"
       && await readFile(join(eroot, "cards", "ops.md"), "utf8") === "你是运营。v2\n", "PUT /cards 改显示名+正文");
    ok((await reg3.mem_entries_index.execute({}, { agent: { session: { id: "session-aaaa", header: { cwd: "E:\\x" } } } })).scope === "ops"
       && prompts4["ours:persona"].text({ agent: { session: { id: "session-aaaa", header: { cwd: "E:\\x" } } } }) === "你是运营。v2\n", "改显示名后旧绑定（别名 B站运营）仍解析到 ops，人设用新正文");
    r = await call("GET", "/dsh-memory-ours/preview?card=ops");
    ok(r.status === 200 && r.json.ok === true && r.json.cardId === "ops" && r.json.injectPersona === true
       && r.json.persona.text === "你是运营。v2\n" && r.json.persona.chars === r.json.persona.text.length
       && r.json.core.enabled === false && r.json.core.scope === "ops"
       && r.json.assembled === "你是运营。v2\n" && r.json.chars === r.json.assembled.length, "GET /preview 返回已保存的人设正文与字数（core 未开时不带 core）");
    r = await call("GET", "/dsh-memory-ours/preview?card=none");
    ok(r.status === 200 && r.json.cardId === null && r.json.persona.chars === 0 && r.json.core.scope === "global" && r.json.chars === 0, "GET /preview card=none → 无人设，core scope 回落 defaultScope");
    r = await call("GET", "/dsh-memory-ours/preview?card=B站运营");
    ok(r.status === 200 && r.json.cardId === "ops", "GET /preview 接受别名");
    r = await call("GET", "/dsh-memory-ours/preview?card=nope");
    ok(r.status === 400, "GET /preview 不存在的卡 → 400");
    r = await call("PUT", "/dsh-memory-ours/cards", { id: "ops", name: "技术支持" });
    ok(r.status === 409, "PUT /cards 改名撞别的卡 → 409");
    r = await call("PUT", "/dsh-memory-ours/cards", { id: "ops", aliases: "技术支持" });
    ok(r.status === 409, "PUT /cards 别名撞别的卡 → 409");
    r = await call("PUT", "/dsh-memory-ours/cards", { id: "ops", aliases: "运营" });
    ok(r.status === 200 && !r.json.cards.find((c) => c.id === "ops").aliases.includes("运营")
       && !JSON.parse(await readFile(join(eroot, "cards.json"), "utf8")).cards.find((c) => c.id === "ops").aliases.includes("运营"),
       "PUT /cards 别名等于显示名 → 忽略该别名并落盘去掉（旧迁移数据自愈）");
    r = await call("PUT", "/dsh-memory-ours/cards", { id: "nope", name: "x" });
    ok(r.status === 404, "PUT /cards 不存在的卡 → 404");
    r = await call("POST", "/dsh-memory-ours/bindings", { kind: "session", key: "session-bbbb", card: "翻译员" });
    ok(r.status === 200 && r.json.bindings.sessions["session-bbbb"] === "translator", "POST /bindings 会话绑定别名 → 存成 card id");
    r = await call("POST", "/dsh-memory-ours/bindings", { kind: "session", key: "session-bbbb", card: "" });
    ok(r.status === 200 && !("session-bbbb" in r.json.bindings.sessions), "POST /bindings card 为空 → 解除绑定");
    r = await call("POST", "/dsh-memory-ours/bindings", { kind: "session", key: "session-cccc", card: "none" });
    ok(r.status === 200 && r.json.bindings.sessions["session-cccc"] === "none", "POST /bindings 支持显式 none");
    r = await call("POST", "/dsh-memory-ours/bindings", { kind: "workspace", key: "e:\\proj\\", card: "tech" });
    ok(r.status === 200 && Object.keys(r.json.bindings.workspaces).length === 1 && r.json.bindings.workspaces["E:\\proj"] === "tech", "POST /bindings 工作区路径归一后改已有键，不另起一条");
    r = await call("POST", "/dsh-memory-ours/bindings", { kind: "workspace", key: "E:\\proj", card: "" });
    ok(r.status === 200 && Object.keys(r.json.bindings.workspaces).length === 0, "POST /bindings 工作区 card 为空 → 删键");
    r = await call("POST", "/dsh-memory-ours/bindings", { kind: "session", key: "session-dddd", card: "nope" });
    ok(r.status === 400, "POST /bindings 不存在的卡 → 400");
    r = await call("POST", "/dsh-memory-ours/bindings", { kind: "bogus", key: "k", card: "" });
    ok(r.status === 400, "POST /bindings kind 不合法 → 400");
    r = await call("DELETE", "/dsh-memory-ours/cards?id=translator");
    ok(r.status === 200 && !r.json.cards.some((c) => c.id === "translator")
       && !existsSync(join(eroot, "cards", "translator.md"))
       && !("session-bbbb" in r.json.bindings.sessions), "DELETE /cards 删卡+正文+指向它的绑定");
    r = await call("DELETE", "/dsh-memory-ours/cards?id=translator");
    ok(r.status === 404, "DELETE /cards 已删 → 404");
    r = await call("DELETE", "/dsh-memory-ours/cards?id=ops");
    ok(r.status === 200 && !("session-aaaa" in r.json.bindings.sessions) && existsSync(join(eroot, "ops", "entries.jsonl"))
       && reg3.mem_entries_index !== undefined, "删卡保留条目目录（记忆不丢），别名匹配的会话绑定也被清掉");
    r = await call("GET", "/dsh-memory-ours/nope");
    ok(r.status === 404 && r.json.ok === false, "未知路径 → 404 JSON");
    r = await call("POST", "/dsh-memory-ours/cards", undefined, "{bad");
    ok(r.status === 400, "坏 JSON 请求体 → 400");
    r = await call("POST", "/dsh-memory-ours/cards", undefined, "x".repeat(2_000_100));
    ok(r.status === 413, "超大请求体 → 413");
    // 没有 cards.json 的实例：/state 报 registry:false；写操作 409
    const froot = join(tmp, "cards-http-fresh");
    await mkdir(froot, { recursive: true });
    let spec5 = null;
    const p5 = await import("data:text/javascript;base64," + Buffer.from(runtime).toString("base64"));
    p5.apply({ tools: { register() {} }, systemPrompt: { context() {}, section() {} }, on() {}, webServer: { register(s) { spec5 = s; return () => {}; } } }, { baseDir: froot });
    let done5; const fin5 = new Promise((rr) => { done5 = rr; });
    const req5 = new EventEmitter(); req5.method = "POST"; req5.url = "/dsh-memory-ours/cards"; req5.destroy = () => {};
    const res5 = { statusCode: 200, setHeader() {}, end(s) { this.body = s; done5(); } };
    const run5 = Promise.resolve(spec5.handler(req5, res5));
    req5.emit("data", Buffer.from(JSON.stringify({ name: "x" }))); req5.emit("end");
    await run5; await fin5;
    ok(res5.statusCode === 409, "未迁移实例 POST /cards → 409");
  }
} finally {
  await rm(tmp, { recursive: true, force: true });
}

console.log(`\n${fails ? `✗ ${fails} 项失败` : "✓ 全部通过"}`);
process.exit(fails ? 1 : 0);
