// dsh-memory-ours · 浏览器端（角色卡面板 + 聊天头部下拉）
// 纯 React.createElement 手写，不经构建；数据全靠同源 fetch 到宿主 /dsh-memory-ours/*（见 src/index.js 的 cardsHttpHandler）。
window.__ModuleLoader__.load({
  id: "dsh-memory-ours",
  factory: (require) => {
    var module = { exports: {} };
    var react = require("react");
    var h = react.createElement;
    var useState = react.useState;
    var useEffect = react.useEffect;

    var API = (function () {
      var base = "";
      try {
        var u = new URL(document.baseURI);
        if (u.protocol === "http:" || u.protocol === "https:") base = u.pathname.replace(/\/+$/, "");
      } catch (e) {}
      return base + "/dsh-memory-ours";
    })();

    function api(path, init) {
      var opts = Object.assign({ credentials: "same-origin", headers: { "Content-Type": "application/json" } }, init || {});
      return fetch(API + path, opts).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (json) {
          if (!res.ok || !json || json.ok === false) {
            if (res.status === 401 || res.status === 403) throw new Error("会话已过期，请刷新页面重新登录控制台");
            throw new Error((json && json.message) || ("请求失败（HTTP " + res.status + "）"));
          }
          return json;
        });
      });
    }

    // 绑定里可能存的是旧名字（alias/显示名）或已删卡的 id；能对上就给 id，对不上原样回传
    function resolveValue(cards, raw) {
      var v = String(raw == null ? "" : raw);
      if (!v) return "";
      if (v === "none") return "none";
      for (var i = 0; i < cards.length; i++) {
        var c = cards[i];
        if (c.id === v) return v;
        if (c.name === v || (c.aliases || []).indexOf(v) >= 0) return c.id;
      }
      return v;
    }

    var CSS = [
      ".mo-root{box-sizing:border-box;height:100%;overflow:auto;padding:26px clamp(16px,4vw,52px) 64px;color:var(--dsw-alias-label-primary);font-family:inherit}",
      ".mo-wrap{max-width:1060px;margin:0 auto;display:flex;flex-direction:column;gap:20px}",
      ".mo-head h1{font-size:23px;font-weight:600;margin:0 0 6px;letter-spacing:.02em}",
      ".mo-head p{margin:0;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-tertiary)}",
      ".mo-meta{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}",
      ".mo-chip{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}",
      ".mo-chip b{font-weight:600;color:var(--dsw-alias-label-primary)}",
      ".mo-col{display:grid;grid-template-columns:236px minmax(0,1fr);gap:16px;align-items:start}",
      "@media (max-width:840px){.mo-col{grid-template-columns:1fr}}",
      ".mo-panel{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-layer-3)}",
      ".mo-side{padding:8px;display:flex;flex-direction:column;gap:2px}",
      ".mo-item{display:flex;flex-direction:column;gap:3px;width:100%;text-align:left;padding:9px 11px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit}",
      ".mo-item:hover{border-color:var(--dsw-alias-border-l2)}",
      ".mo-item.on{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}",
      ".mo-item .n{font-size:14px;font-weight:600}",
      ".mo-item .m{font-size:11px;color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,Consolas,monospace}",
      ".mo-new{margin-top:6px;padding-top:8px;border-top:1px dashed var(--dsw-alias-border-l2);display:flex;flex-direction:column;gap:6px}",
      ".mo-pad{padding:16px 18px;display:flex;flex-direction:column;gap:12px}",
      ".mo-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}",
      ".mo-lbl{font-size:12px;color:var(--dsw-alias-label-tertiary);min-width:52px}",
      ".mo-input,.mo-select{font:inherit;font-size:13px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 10px;outline:none;min-width:0}",
      ".mo-input:focus,.mo-select:focus,.mo-area:focus{border-color:var(--dsw-alias-label-tertiary)}",
      ".mo-grow{flex:1}",
      ".mo-area{box-sizing:border-box;width:100%;min-height:260px;resize:vertical;font:inherit;font-size:14px;line-height:1.75;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:9px;padding:12px 14px;outline:none}",
      ".mo-btn{font:inherit;font-size:12.5px;line-height:1.4;padding:6px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}",
      ".mo-btn:hover{border-color:var(--dsw-alias-label-tertiary)}",
      ".mo-btn:disabled{opacity:.45;cursor:default}",
      ".mo-btn.pri{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);border-color:transparent;font-weight:600}",
      ".mo-btn.danger{color:#e5484d;border-color:rgba(229,72,77,.45)}",
      ".mo-btn.sm{padding:4px 10px;font-size:12px}",
      ".mo-msg{font-size:12.5px;color:var(--dsw-alias-label-secondary)}",
      ".mo-err{font-size:12.5px;color:#e5484d;line-height:1.6;word-break:break-word}",
      ".mo-ok{font-size:12.5px;color:#30a46c}",
      ".mo-warn{border:1px solid rgba(245,158,11,.45);border-radius:10px;padding:12px 14px;font-size:13px;line-height:1.7;color:var(--dsw-alias-label-secondary)}",
      ".mo-sec-title{display:flex;align-items:baseline;gap:10px;margin:6px 0 4px;font-size:15px;font-weight:600}",
      ".mo-sec-title span{font-size:12px;font-weight:400;color:var(--dsw-alias-label-tertiary)}",
      ".mo-binds{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start}",
      "@media (max-width:840px){.mo-binds{grid-template-columns:1fr}}",
      ".mo-b-row{display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l2);min-width:0}",
      ".mo-b-row:last-child{border-bottom:0}",
      ".mo-b-key{flex:1;min-width:0;font-size:12px;font-family:ui-monospace,Consolas,monospace;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".mo-b-key small{display:block;font-family:inherit;color:var(--dsw-alias-label-tertiary);font-size:11px}",
      ".mo-b-row .mo-select{max-width:190px}",
      ".mo-empty{font-size:12.5px;color:var(--dsw-alias-label-tertiary);padding:6px 0}",
      ".mo-foot{font-size:11.5px;color:var(--dsw-alias-label-tertiary);line-height:1.6}",
      ".mo-pre{max-height:300px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.65;margin:0;padding:10px 12px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary)}",
      ".mo-hd{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}",
      ".mo-hd-s{font:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:3px 6px;max-width:150px}",
      ".mo-hd-err{color:#e5484d;font-weight:700}",
    ].join("\n");

    function cardSelect(cards, value, disabled, onChange, allowFollow, allowNone) {
      var opts = [];
      if (allowFollow) opts.push(h("option", { key: "_follow", value: "" }, "跟随上级 / 默认"));
      if (allowNone) opts.push(h("option", { key: "_none", value: "none" }, "无（不注入）"));
      var known = false;
      cards.forEach(function (c) {
        if (c.id === value) known = true;
        opts.push(h("option", { key: c.id, value: c.id }, c.name));
      });
      if (value && value !== "none" && !known) opts.push(h("option", { key: "_raw", value: value }, value + "（旧值）"));
      return h("select", { className: "mo-select", value: value, disabled: disabled, onChange: onChange }, opts);
    }

    function CardsPage() {
      var s0 = useState(null), snap = s0[0], setSnap = s0[1];
      var s1 = useState(""), err = s1[0], setErr = s1[1];
      var s2 = useState(false), busy = s2[0], setBusy = s2[1];
      var s3 = useState(null), selId = s3[0], setSelId = s3[1];
      var s4 = useState({ name: "", aliases: "", text: "" }), draft = s4[0], setDraft = s4[1];
      var s5 = useState(false), dirty = s5[0], setDirty = s5[1];
      var s6 = useState(""), notice = s6[0], setNotice = s6[1];
      var s7 = useState(false), confirming = s7[0], setConfirming = s7[1];
      var s8 = useState({ id: "", name: "" }), neu = s8[0], setNeu = s8[1];
      var s9 = useState({ sid: "", card: "" }), addS = s9[0], setAddS = s9[1];
      var s10 = useState(""), newWs = s10[0], setNewWs = s10[1];
      var s11 = useState(null), preview = s11[0], setPreview = s11[1];
      var s12 = useState(false), previewBusy = s12[0], setPreviewBusy = s12[1];

      function pick(s, id) {
        var c = null;
        (s.cards || []).forEach(function (x) { if (x.id === id) c = x; });
        setSelId(c ? c.id : null);
        // 旧迁移产物里可能把显示名自己也写进了别名（aliases:[name]），界面不展示这种冗余项。
        setDraft(c ? { name: c.name, aliases: (c.aliases || []).filter(function (a) { return a && a !== c.name; }).join("，"), text: c.text || "" } : { name: "", aliases: "", text: "" });
        setDirty(false);
        setConfirming(false);
        setPreview(null);
      }

      function load() {
        setErr("");
        api("/state").then(function (s) {
          setSnap(s);
          var want = selId;
          if (!want || !(s.cards || []).some(function (c) { return c.id === want; })) want = (s.cards && s.cards.length) ? s.cards[0].id : null;
          pick(s, want);
        }).catch(function (e) { setErr(String((e && e.message) || e)); });
      }

      useEffect(function () { load(); }, []);

      function select(id) {
        if (id === selId) return;
        if (dirty && !window.confirm("这张卡有未保存的修改，切换会丢掉。继续？")) return;
        pick(snap, id);
        setNotice("");
      }

      function field(k, v) {
        var d = Object.assign({}, draft);
        d[k] = v;
        setDraft(d);
        setDirty(true);
        setNotice("");
      }

      function save() {
        if (busy || !selId) return;
        setBusy(true); setErr(""); setNotice("");
        var sendAliases = String(draft.aliases || "").split(/[,，、\n]/).map(function (x) { return x.trim(); }).filter(function (a) { return a && a !== String(draft.name || "").trim(); });
        api("/cards", { method: "PUT", body: JSON.stringify({ id: selId, name: draft.name, aliases: sendAliases, text: draft.text }) })
          .then(function (s) { setSnap(s); pick(s, selId); setNotice("已保存。下一次请求就会用新文本（同一会话立即生效）。"); })
          .catch(function (e) { setErr(String((e && e.message) || e)); })
          .then(function () { setBusy(false); });
      }

      function create() {
        if (busy) return;
        setBusy(true); setErr(""); setNotice("");
        api("/cards", { method: "POST", body: JSON.stringify({ id: neu.id.trim() || undefined, name: neu.name, aliases: [], text: "" }) })
          .then(function (s) {
            setSnap(s);
            var name = neu.name.trim();
            var made = null;
            (s.cards || []).forEach(function (c) { if (c.name === name) made = c; });
            pick(s, made ? made.id : null);
            setNeu({ id: "", name: "" });
            setNotice("已新建一张空卡，在右边写正文后点保存。");
          })
          .catch(function (e) { setErr(String((e && e.message) || e)); })
          .then(function () { setBusy(false); });
      }

      function remove() {
        if (busy || !selId) return;
        setBusy(true); setErr(""); setNotice("");
        api("/cards?id=" + encodeURIComponent(selId), { method: "DELETE" })
          .then(function (s) {
            setSnap(s);
            var next = (s.cards && s.cards.length) ? s.cards[0].id : null;
            pick(s, next);
            setNotice("已删除。它的条目目录留在磁盘上没动；指向它的绑定已清空。");
          })
          .catch(function (e) { setErr(String((e && e.message) || e)); })
          .then(function () { setBusy(false); });
      }

      function bind(kind, key, card) {
        if (busy) return;
        setBusy(true); setErr(""); setNotice("");
        api("/bindings", { method: "POST", body: JSON.stringify({ kind: kind, key: key, card: card }) })
          .then(function (s) { setSnap(s); setNotice("绑定已更新。"); })
          .catch(function (e) { setErr(String((e && e.message) || e)); })
          .then(function () { setBusy(false); });
      }

      function loadPreview() {
        if (!selId || previewBusy) return;
        setPreviewBusy(true); setErr("");
        api("/preview?card=" + encodeURIComponent(selId))
          .then(function (p) { setPreview(p); })
          .catch(function (e) { setErr(String((e && e.message) || e)); setPreview(null); })
          .then(function () { setPreviewBusy(false); });
      }

      var head = h("div", { className: "mo-head" },
        h("h1", null, "角色卡"),
        h("p", null, "每张卡就是一段人设正文。正文只改当前版本，不写历史；会话说「你刚才用哪张卡」时以绑定为准。"),
        snap ? h("div", { className: "mo-meta" },
          h("span", { className: "mo-chip" }, "人设注入 ", h("b", null, snap.settings.injectPersona ? "已开启" : "未开启")),
          h("span", { className: "mo-chip" }, "默认 scope ", h("b", null, snap.settings.defaultScope)),
          h("span", { className: "mo-chip" }, "找不到绑定的会话 ", h("b", null, snap.settings.defaultScope)),
          h("span", { className: "mo-chip" }, "数据 ", h("b", null, snap.settings.baseDir))
        ) : null
      );

      var banner = null;
      if (err) banner = h("div", { className: "mo-err" }, "出错了：" + err + " ", h("button", { className: "mo-btn sm", onClick: load }, "重试"));

      if (!snap) {
        return h("div", { className: "mo-root" }, h("style", null, CSS), h("div", { className: "mo-wrap" }, head, banner, h("div", { className: "mo-empty" }, "读取中…")));
      }

      if (!snap.registry) {
        return h("div", { className: "mo-root" }, h("style", null, CSS), h("div", { className: "mo-wrap" }, head, banner,
          h("div", { className: "mo-warn" }, "还没有 cards.json：这个 DSH 实例尚未迁移角色卡。先运行 pack 里的迁移脚本（tools/migrate-cards-to-ours.mjs），再回来刷新。")
        ));
      }

      var cards = snap.cards || [];
      var sel = null;
      cards.forEach(function (c) { if (c.id === selId) sel = c; });

      var side = h("div", { className: "mo-panel mo-side" },
        cards.length === 0 ? h("div", { className: "mo-empty" }, "一张卡也没有。") : null,
        cards.map(function (c) {
          return h("button", { key: c.id, className: "mo-item" + (c.id === selId ? " on" : ""), onClick: function () { select(c.id); } },
            h("span", { className: "n" }, c.name),
            h("span", { className: "m" }, c.id + (c.missingText ? " · 正文缺失" : ""))
          );
        }),
        h("div", { className: "mo-new" },
          h("div", { className: "mo-row" },
            h("input", { className: "mo-input mo-grow", placeholder: "新卡显示名", value: neu.name, onChange: function (e) { setNeu({ id: neu.id, name: e.target.value }); } }),
            h("button", { className: "mo-btn sm", disabled: busy || !neu.name.trim(), onClick: create }, "新建")
          ),
          h("input", { className: "mo-input", placeholder: "自定义 ID（可留空，如 ops）", value: neu.id, onChange: function (e) { setNeu({ id: e.target.value, name: neu.name }); } })
        )
      );

      var editor = h("div", { className: "mo-panel mo-pad" },
        sel ? [
          h("div", { className: "mo-row", key: "r1" },
            h("span", { className: "mo-lbl" }, "显示名"),
            h("input", { className: "mo-input mo-grow", value: draft.name, onChange: function (e) { field("name", e.target.value); } }),
            h("span", { className: "mo-lbl", style: { minWidth: 0 } }, "ID"),
            h("code", { style: { fontSize: 12, color: "var(--dsw-alias-label-secondary)" } }, sel.id)
          ),
          h("div", { className: "mo-row", key: "r2" },
            h("span", { className: "mo-lbl" }, "别名"),
            h("input", { className: "mo-input mo-grow", placeholder: "逗号分隔，旧名字填这里，已有绑定不用改", value: draft.aliases, onChange: function (e) { field("aliases", e.target.value); } })
          ),
          h("textarea", { key: "ta", className: "mo-area", spellCheck: false, placeholder: "人设正文（Markdown，原样放进系统提示）", value: draft.text, onChange: function (e) { field("text", e.target.value); } }),
          h("div", { className: "mo-row", key: "r3" },
            h("button", { className: "mo-btn pri", disabled: busy || !dirty, onClick: save }, dirty ? "保存修改" : "已保存"),
            h("button", { className: "mo-btn", disabled: busy || !dirty, onClick: function () { pick(snap, selId); } }, "还原"),
            h("span", { className: "mo-grow" }),
            !confirming
              ? h("button", { className: "mo-btn danger", disabled: busy, onClick: function () { setConfirming(true); } }, "删除这张卡")
              : [h("span", { key: "q", className: "mo-msg" }, "删掉注册项和正文文件（条目目录保留）？"),
                 h("button", { key: "y", className: "mo-btn danger", disabled: busy, onClick: remove }, "确认删除"),
                 h("button", { key: "n", className: "mo-btn", onClick: function () { setConfirming(false); } }, "取消")]
          ),
          h("div", { key: "ln", className: "mo-foot" }, "字数 " + ((draft.text || "").length) + " · 别名 " + ((sel.aliases || []).length ? sel.aliases.join("、") : "无") + (sel.missingText ? " · 缺少 cards/" + sel.id + ".md，保存会重新生成" : ""))
          ,
          h("div", { key: "pv" },
            h("div", { className: "mo-row" },
              h("button", { className: "mo-btn sm", disabled: previewBusy, onClick: loadPreview }, previewBusy ? "预览中…" : "预览注入文本"),
              h("span", { className: "mo-msg" }, "按已保存的正文算：人设正文 + mem:core（若已开启）")
            ),
            preview ? h("div", null,
              h("div", { className: "mo-msg", style: { margin: "6px 0" } },
                "人设 " + (preview.injectPersona ? (preview.persona.chars + " 字") : "未注入（injectPersona 未开启）")
                + " · mem:core " + (preview.core.enabled ? (preview.core.chars + " 字 / scope " + preview.core.scope + " / " + (preview.core.total || 0) + " 条中显示 " + (preview.core.shown || 0) + " 条") : "未开启")
                + " · 合计 " + preview.chars + " 字"
              ),
              h("pre", { className: "mo-pre" }, preview.assembled || "（空：人设注入未开启，且没有 mem:core）")
            ) : null
          )
        ] : [h("div", { key: "none", className: "mo-empty" }, "选择或新建一张卡。")]
      );

      // 会话绑定
      var sEntries = Object.keys(snap.bindings.sessions || {}).map(function (k) { return [k, snap.bindings.sessions[k]]; });
      var sessionsPanel = h("div", { className: "mo-panel mo-pad" },
        h("div", { className: "mo-sec-title" }, "会话绑定", h("span", null, "优先级：会话 > 工作区 > 默认")),
        sEntries.length === 0 ? h("div", { className: "mo-empty" }, "还没有会话绑定。") : null,
        sEntries.map(function (kv) {
          var sid = kv[0];
          var cur = resolveValue(cards, kv[1]);
          return h("div", { className: "mo-b-row", key: "s:" + sid },
            h("span", { className: "mo-b-key", title: sid }, sid),
            cardSelect(cards, cur, busy, function (e) { bind("session", sid, e.target.value); }, true, true)
          );
        }),
        h("div", { className: "mo-row", style: { marginTop: 10 } },
          h("input", { className: "mo-input mo-grow", placeholder: "session-xxxxxxxx-…（新会话 ID）", value: addS.sid, onChange: function (e) { setAddS({ sid: e.target.value, card: addS.card }); } }),
          cardSelect(cards, addS.card, busy, function (e) { setAddS({ sid: addS.sid, card: e.target.value }); }, false, true),
          h("button", { className: "mo-btn sm", disabled: busy || !addS.sid.trim() || !addS.card, onClick: function () { bind("session", addS.sid.trim(), addS.card); setAddS({ sid: "", card: "" }); } }, "绑定")
        )
      );

      // 工作区绑定：注册表里的 + 已绑过但注册表里没有的
      var wsMap = {};
      var wsKeys = [];
      (snap.workspaceList || []).forEach(function (w) { var k = w.path; if (!wsMap[k]) { wsMap[k] = { title: w.title, raw: "" }; wsKeys.push(k); } else { wsMap[k].title = wsMap[k].title || w.title; } });
      Object.keys(snap.bindings.workspaces || {}).forEach(function (k) {
        if (!wsMap[k]) { wsMap[k] = { title: "", raw: snap.bindings.workspaces[k] }; wsKeys.push(k); }
      });
      var workspacesPanel = h("div", { className: "mo-panel mo-pad" },
        h("div", { className: "mo-sec-title" }, "工作区绑定", h("span", null, "会话没单独绑时看这里")),
        wsKeys.length === 0 ? h("div", { className: "mo-empty" }, "工作区注册表还没就绪。") : null,
        wsKeys.map(function (k) {
          var info = wsMap[k];
          var rawVal = Object.prototype.hasOwnProperty.call(snap.bindings.workspaces || {}, k) ? snap.bindings.workspaces[k] : (info.raw || "");
          var cur = resolveValue(cards, rawVal);
          return h("div", { className: "mo-b-row", key: "w:" + k },
            h("span", { className: "mo-b-key", title: k }, info.title || k, info.title ? h("small", null, k) : null),
            cardSelect(cards, cur, busy, function (e) { bind("workspace", k, e.target.value); }, true, true)
          );
        }),
        h("div", { className: "mo-row", style: { marginTop: 10 } },
          h("input", { className: "mo-input mo-grow", placeholder: "工作区路径（注册表里没有的才需要手填）", value: newWs, onChange: function (e) { setNewWs(e.target.value); } }),
          h("button", { className: "mo-btn sm", disabled: busy || !newWs.trim(), onClick: function () { bind("workspace", newWs.trim(), ""); setNewWs(""); } }, "清空该路径绑定")
        )
      );

      return h("div", { className: "mo-root" },
        h("style", null, CSS),
        h("div", { className: "mo-wrap" },
          head,
          banner,
          notice ? h("div", { className: "mo-ok" }, notice) : null,
          h("div", { className: "mo-col" }, side, editor),
          h("div", { className: "mo-binds" }, sessionsPanel, workspacesPanel),
          h("div", { className: "mo-foot" }, "改角色卡不会改动记忆条目；条目按 scope 存在数据目录里，跟着绑定的卡走（卡的 ID 就是 scope 目录名）。删除卡只删人设注册项与正文，条目目录保留。")
        )
      );
    }

    function HeaderCardPicker(props) {
      var sessionId = props && props.sessionId;
      var s = useState(null), snap = s[0], setSnap = s[1];
      var b = useState(false), busy = b[0], setBusy = b[1];
      var e = useState(""), err = e[0], setErr = e[1];
      useEffect(function () {
        var alive = true;
        if (!sessionId) return function () {};
        api("/state").then(function (x) { if (alive) { setSnap(x); setErr(""); } }).catch(function (er) { if (alive) setErr(String((er && er.message) || er)); });
        return function () { alive = false; };
      }, [sessionId]);
      if (!sessionId) return null;
      if (!snap) return err ? h("span", { className: "mo-hd-err", title: err }, "角色卡不可用") : null;
      if (!snap.registry) return h("span", { className: "mo-hd-err", title: "这个实例还没迁移 cards.json" }, "角色卡未迁移");
      var raw = Object.prototype.hasOwnProperty.call(snap.bindings.sessions || {}, sessionId) ? String(snap.bindings.sessions[sessionId] || "") : "";
      var cur = resolveValue(snap.cards || [], raw);
      function onChange(ev) {
        var v = ev.target.value;
        setBusy(true);
        api("/bindings", { method: "POST", body: JSON.stringify({ kind: "session", key: sessionId, card: v }) })
          .then(function (x) { setSnap(x); setErr(""); })
          .catch(function (er) { setErr(String((er && er.message) || er)); })
          .then(function () { setBusy(false); });
      }
      return h("label", { className: "mo-hd", title: snap.settings.injectPersona ? "当前会话用哪张角色卡" : "人设注入未开启（injectPersona=false）：选择只记绑定，不注入" },
        h("span", null, "角色卡"),
        cardSelect(snap.cards || [], cur, busy, onChange, true, true),
        err ? h("span", { className: "mo-hd-err", title: err }, "!") : null
      );
    }

    function BookIcon() {
      return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" },
        h("path", { d: "M4 5h6a2 2 0 0 1 2 2v12a1.5 1.5 0 0 0-1.5-1.5H4z" }),
        h("path", { d: "M20 5h-6a2 2 0 0 0-2 2v12a1.5 1.5 0 0 1 1.5-1.5H20z" })
      );
    }

    var inject = ["slots"];

    function apply(ctx) {
      try {
        ctx.slots.inject("sidebar.panellist", function () {
          return ctx.slots.register({ name: "sidebar.panellist", id: "memory-ours-cards", order: 36, label: function () { return "角色卡"; } }, function () { return h(BookIcon, null); });
        });
        ctx.slots.inject("main", function () {
          return ctx.slots.register({ name: "main", key: "memory-ours-cards" }, function (props) { return h(CardsPage, props || {}); });
        });
        ctx.slots.inject("conversation.session.header.actions", function () {
          return ctx.slots.register({ name: "conversation.session.header.actions", id: "memory-ours-persona", order: 41 }, function (props) { return h(HeaderCardPicker, Object.assign({ key: (props && props.sessionId) || "none" }, props || {})); });
        });
        ctx.slots.inject("conversation.hero.options", function () {
          return ctx.slots.register({ name: "conversation.hero.options", id: "memory-ours-persona-hero", order: 41 }, function (props) { return h(HeaderCardPicker, Object.assign({ key: (props && props.sessionId) || "none" }, props || {})); });
        });
      } catch (e) {
        try { console.error("[memory-ours] client apply failed", e); } catch (_) {}
      }
    }

    module.exports.inject = inject;
    module.exports.apply = apply;
    return module.exports;
  },
});
