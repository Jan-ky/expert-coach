import json, sys, io
SP, SF = sys.argv[1], sys.argv[2]
old = open(SP + "/expert_jolu_v7_backup.html", encoding="utf-8").read().split("\n")
a = next(i for i, l in enumerate(old) if l.strip() == "// ---------- constants ----------")
b = next(i for i, l in enumerate(old) if l.strip() == "function renderCoach() {")
core = "\n".join(old[a:b]).rstrip()
def rep(x, y):
    global core
    assert core.count(x) == 1, x[:50]
    core = core.replace(x, y)
rep('["Дашбордты жаңарту", "Сағатты, есеп санын, тақырып күйін белгілеу"]', '["2 мин · қорытынды", "Аптаның тақырыбын белгілеу, ертеңгі бірінші есепті таңдау. Есеп пен сағат өзі саналады"]')
rep('"Telegram-дағы ботқа жазыңыз: /log 3 6 (3 сағат, 6 есеп), /done all, /topic 3 2, /status. Codeforces-тегі есептер мен рейтинг өздігінен қосылады, сағатты ғана жазсаңыз жеткілікті."',
    '"Ештеңе жазудың қажеті жоқ: Codeforces есептері, рейтинг, acmp және сағат өзі саналады. Telegram-дағы бот батырмаларымен тек тақырып күйін белгілеп, керек болса сағатты түзетесіз."')

# the core's two database calls go through the page's api layer (SQL in the artifact, RPC in the web app)
rep("""const rows = await sql("select id, data from public.docs where id in ('state','coach','plan','ext');");""", """const rows = await api.load(["state", "coach", "plan", "ext"]);""")
rep(r"""    const query = ops.map(([p, v]) => "select public.patch_state(array[" + p.map(sqlStr).join(",") + "]::text[], " + sqlJson(v) + ");").join("\n");""" + "\n", "")
rep("""      await sql(query);""", """      await api.patch(ops);""")

# the header shows only a dot while everything is synced; the full status text stays available as a tooltip
rep('document.getElementById("saveText").textContent = text;', 'document.getElementById("saveText").textContent = text; document.getElementById("saveState").title = text;')

# --- cloud connection: never silently fall back to the artifact db in an MCP view; keep edits queued until connected
rep("""    ext = by.ext && typeof by.ext === "object" ? by.ext : null;
    if (cloud.queue.length || cloud.writing) { renderPlatforms(); return; } // don't clobber pending edits""",
"""    ext = by.ext && typeof by.ext === "object" ? by.ext : null;
    try { localStorage.setItem("expert-cloud-cache", JSON.stringify({ ext, coach: by.coach || null, plan: by.plan || null, at: Date.now() })); } catch (e) {}
    if (cloud.queue.length || cloud.writing) { renderPlatforms(); return; } // don't clobber pending edits""")
rep("""      setSaveState("err", code === "needs_reauth" ? "Supabase қосылымын claude.ai → Settings → Connectors бөлімінен қайта қосыңыз" : "Supabase-ке сақталмады, осы құрылғыда сақталды");
    }""", """      cloud.queue.unshift(...ops); // keep the edits; they are sent once the connection is back
      cloud.ok = false;
      cloudProblem(code || "upstream_error");
    }""")
start = core.index("  async function initCloud() {")
end = core.index("  function commit(path, value) {")
core = core[:start] + """  async function initCloud() {
    let mcp = null;
    try { mcp = window.claude && typeof window.claude.use === "function" ? await window.claude.use("mcp") : null; } catch (e) { mcp = null; }
    if (!mcp) { cloudProblem("no_mcp"); return false; }
    cloud.mcp = mcp;
    setSaveState("", "Supabase-ке қосылуда…");
    await connectCloud(false);
    const refresh = () => { if (document.visibilityState === "visible" && cloud.mcp && cloud.ok) loadCloud().catch(() => {}); };
    cloud.poll = setInterval(refresh, 60000);
    document.addEventListener("visibilitychange", refresh);
    return true; // in an MCP view Supabase is the only store: never split data into the artifact db
  }
  async function connectCloud(fromClick) {
    try {
      await loadCloud();
      cloud.ok = true; cloudProblem(null);
      if (cloud.queue.length) flushCloud();
      return true;
    } catch (e) {
      cloud.ok = false;
      const code = (e && e.code) || "upstream_error";
      if (!fromClick && e && e.retryable && !cloud.retried) { cloud.retried = true; setTimeout(() => connectCloud(false), (e.retryAfterMs || 3000) + Math.random() * 1500); }
      cloudProblem(code, e && e.detail);
      return false;
    }
  }

""" + core[end:]
rep("""    if (cloud.mcp && path) {
      cloud.queue.push([path, value === undefined ? null : value]);
      clearTimeout(cloud.timer); cloud.timer = setTimeout(flushCloud, 400);
      return;
    }""", """    if (cloud.mcp && path) {
      cloud.queue.push([path, value === undefined ? null : value]);
      if (cloud.ok) { clearTimeout(cloud.timer); cloud.timer = setTimeout(flushCloud, 400); }
      else setSaveState("local", "Supabase-ке қосылғанда жіберіледі");
      return;
    }""")


# --- robust reply parser: the connector may wrap the SQL rows as JSON text inside JSON (escaped), content blocks, etc.
start = core.index("  function parseSql(res) {")
end = core.index("  async function sql(query) {")
core = core[:start] + """  let lastSqlShape = "";
  function parseSql(res) {
    const isBlock = r => r && typeof r === "object" && typeof r.type === "string" && "text" in r;
    function fromText(t, d) {
      t = String(t).trim();
      if (t[0] === "[" || t[0] === "{" || t[0] === '"') { try { const r = fromAny(JSON.parse(t), d + 1); if (r) return r; } catch (e) {} }
      // the data sits between the LAST opening tag and its closing tag (the preamble also mentions the tag)
      const close = t.search(/<\/untrusted-data-[\w-]+>/);
      if (close > 0) {
        const id = t.slice(close).match(/<\/untrusted-data-([\w-]+)>/)[1];
        const open = t.lastIndexOf("<untrusted-data-" + id + ">", close);
        if (open >= 0) {
          const body = t.slice(open + id.length + 17, close).trim();
          try { return JSON.parse(body); } catch (e) {}
          try { return JSON.parse(JSON.parse('"' + body + '"')); } catch (e) {}
        }
      }
      return null;
    }
    function fromAny(x, d) {
      if (d > 6 || x === null || x === undefined) return null;
      if (typeof x === "string") return fromText(x, d);
      if (Array.isArray(x)) {
        if (!x.some(isBlock)) return x;
        for (const c of x) if (isBlock(c) && typeof c.text === "string") { const r = fromText(c.text, d + 1); if (r) return r; }
        return null;
      }
      if (typeof x === "object") for (const k of ["payload", "result", "structuredContent", "content", "json", "data", "rows"]) if (k in x) { const r = fromAny(x[k], d + 1); if (r) return r; }
      return null;
    }
    const out = fromAny(res, 0);
    if (!out) { try { lastSqlShape = JSON.stringify(res).slice(0, 220); } catch (e) { lastSqlShape = String(res).slice(0, 220); } }
    return out;
  }
""" + core[end:]
rep('if (!Array.isArray(rows)) throw { code: "parse" };', 'if (!Array.isArray(rows)) throw { code: "parse", detail: lastSqlShape };')

# plan dates are variables: the web app sets a registered user's own start/end from their profile
rep("  const START = new Date(2026, 10, 16);", "  let START = new Date(2026, 10, 16);")
rep("  const END = new Date(2027, 7, 29);", "  let END = new Date(2027, 7, 29);")
rep("  const GOAL = 1600;", "  let GOAL = 1600;")
rep('const rankOf = r => r >= 1600 ? ["Expert", "expert"]', 'const rankOf = r => r >= 2100 ? ["Master", "master"] : r >= 1900 ? ["Candidate Master", "cm"] : r >= 1600 ? ["Expert", "expert"]')
tpl = open(SP + "/dash_tpl.html", encoding="utf-8").read()
assert tpl.count("/*@@CORE@@*/") == 1
out = tpl.replace("/*@@CORE@@*/", core)
try:
    rt = json.load(open(SP + "/cfstats/table.json", encoding="utf-8"))
    rt = {k: {"contests": v["contests"], "table": v["table"]} for k, v in rt.items()}
    out = out.replace("/*@@RT@@*/null", json.dumps(rt, ensure_ascii=False, separators=(",", ":")))
except FileNotFoundError:
    print("NO TABLE YET")
sys.path.insert(0, SP)
import i18n, web_build, os
web = web_build.make(out)
web, wstrings, wmissing = i18n.process(web, SP + "/i18n_dict.json")
os.makedirs(SF + "/web", exist_ok=True)
open(SF + "/web/index.html", "w", encoding="utf-8", newline="\n").write(web)
out, strings, missing = i18n.process(out, SP + "/i18n_dict.json")
strings = set(strings) | set(wstrings); missing = sorted(set(missing) | set(wmissing))
json.dump(sorted(strings), open(SP + "/i18n_strings.json", "w", encoding="utf-8"), ensure_ascii=False, indent=0)
json.dump(missing, open(SP + "/i18n_missing.json", "w", encoding="utf-8"), ensure_ascii=False, indent=0)
print("i18n strings", len(strings), "missing", len(missing))
open(SF + "/expert_jolu.html", "w", encoding="utf-8", newline="\n").write(out)
js = out[out.rindex("<script>") + 8: out.rindex("</script>")]
open(SP + "/dash_new.js", "w", encoding="utf-8").write(js)
mock = json.load(open(SP + "/mock.json", encoding="utf-8"))
open(SP + "/mock.html", "w", encoding="utf-8").write("<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><style>body{margin:0}</style><script>window.__EXPERT_MOCK=" + json.dumps(mock, ensure_ascii=False) + ";</script>\n" + out)
print("ok", len(out))
