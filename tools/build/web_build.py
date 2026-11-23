# Web build: turns the claude.ai artifact page into a standalone web app (Vercel).
# Data goes through owner-checked Supabase RPCs (dash_*), AI through the 'ai' Edge Function (Gemini key stays on the server).
SB_URL = "https://cjsswohhmxsbfdpaevkp.supabase.co"
SB_KEY = "sb_publishable_mMSsGrlClpQyqdS1_R3L2g_I8DWCN2g"  # publishable key: safe in a web page, all access is checked server-side

HEAD = """<!doctype html>
<html lang="kk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0e1631">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Expert-ке жол">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon-192.png" type="image/png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0}</style>
<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js"></script>
</head>
<body>
"""

API = """
  const SB_URL = "%s", SB_KEY = "%s";
  const sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "implicit" } });
  async function rpc(fn, args, again) {
    const { data, error } = await sb.rpc(fn, args);
    if (error) {
      const m = String(error.message || "");
      // right after the email link the token can still be settling: refresh the session once and retry
      if (!again && /permission denied|JWT|token/i.test(m)) { try { await sb.auth.refreshSession(); } catch (e) {} return rpc(fn, args, true); }
      // still refused and no session left: the browser lost the sign-in, ask for it again instead of showing stale data
      if (/permission denied|JWT|token/i.test(m)) { const { data: s2 } = await sb.auth.getSession(); if (!s2.session) { showLogin(); throw { code: "session_expired", detail: m }; } }
      throw /not_owner/.test(m) ? { code: "not_owner", detail: m } : /JWT|token/i.test(m) ? { code: "session_expired", detail: m } : { code: "upstream_error", retryable: true, detail: m };
    }
    return data;
  }
  const api = {
    load: ids => rpc("dash_load", { ids }),
    patch: ops => rpc("dash_patch", { ops }),
    docSet: (doc, key, v) => rpc("dash_doc_set", { doc, k: key, v: v === null ? null : v }),
    fetch: url => rpc("dash_fetch", { u: url }),
    read: (id, mode, lo, hi) => rpc("dash_read", { rid: id, mode, lo: lo || 800, hi: hi || 3500 }),
    sync: () => rpc("dash_sync", {})
  };
  // ---------- AI through the 'ai' Edge Function (Gemini); same interface the artifact gets from claude.ai ----------
  const toContents = input => (typeof input === "string" ? [{ role: "user", content: input }] : input).map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: String(m.content) }] }));
  async function aiCall(body) {
    const { data } = await sb.auth.getSession();
    if (!data.session) { showLogin(); throw { code: "session_expired" }; }
    const r = await fetch(SB_URL + "/functions/v1/ai", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + data.session.access_token, apikey: SB_KEY }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw { code: j.error || "upstream_error", message: j.message || "" };
    return j.content || { parts: [] };
  }
  async function webSample(input, opts) {
    opts = opts || {};
    const contents = toContents(input), tools = opts.tools || [];
    const decl = tools.map(t => ({ name: t.name, description: t.description, parameters: t.inputSchema }));
    for (let step = 0; step < 8; step++) {
      const content = await aiCall({ contents, tools: decl.length ? decl : undefined, tier: opts.modelTier === "quick" ? "quick" : "default" });
      const parts = content.parts || [], calls = parts.filter(p => p.functionCall);
      if (!calls.length) {
        const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join("");
        if (!text.trim()) throw { code: "empty_completion" };
        if (opts.onText) opts.onText({ text });
        return { text };
      }
      contents.push({ role: "model", parts });
      const resp = [];
      for (const c of calls) {
        const t = tools.find(x => x.name === c.functionCall.name);
        let out;
        try { out = t ? await t.execute(c.functionCall.args || {}) : { error: "unknown tool" }; } catch (e) { out = { error: String((e && (e.message || e.code)) || e) }; }
        resp.push({ functionResponse: { name: c.functionCall.name, response: { result: out } } });
      }
      contents.push({ role: "user", parts: resp });
    }
    throw { code: "empty_completion" };
  }
  webSample.json = async (input, opts) => {
    const content = await aiCall({ contents: toContents(input), tier: opts && opts.modelTier === "quick" ? "quick" : "default", asJson: true });
    const text = (content.parts || []).filter(p => !p.thought).map(p => p.text || "").join("").trim().replace(/^```(?:json)?\\s*|```$/g, "");
    return JSON.parse(text);
  };
  // ---------- sign-in (email link) ----------
  let loginShown = false;
  function showLogin() {
    if (loginShown) return; loginShown = true;
    setSaveState("local", "Кіру керек");
    const box = el("div", { class: "login", role: "dialog", "aria-modal": "true", "aria-labelledby": "loginT" });
    const email = el("input", { type: "email", id: "loginEmail", autocomplete: "email", required: true, placeholder: "you@example.com" });
    const code = el("input", { type: "text", id: "loginCode", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "8", placeholder: "123456" });
    const msg = el("p", { class: "msg", id: "loginMsg" });
    const btn = el("button", { class: "btn", type: "submit", text: "Код жіберу" });
    const codeRow = el("div", { class: "field", hidden: true }, el("label", { for: "loginCode", text: "Поштаға келген код" }), code);
    let step = "email";
    const form = el("form", { class: "login-card" },
      el("div", { class: "brand", html: document.querySelector(".brand").innerHTML }),
      el("h2", { id: "loginT", text: "Кіру" }),
      el("p", { class: "sub", text: "Поштаңызды жазыңыз: кіру коды мен сілтемесі бар хат жібереміз. Құпиясөз керек емес." }),
      el("div", { class: "field" }, el("label", { for: "loginEmail", text: "Электрондық пошта" }), email), codeRow, btn, msg);
    form.addEventListener("submit", async e => {
      e.preventDefault();
      btn.disabled = true; msg.className = "msg";
      if (step === "email") {
        msg.textContent = "Жіберілуде…";
        const { error } = await sb.auth.signInWithOtp({ email: email.value.trim(), options: { emailRedirectTo: location.origin + location.pathname } });
        btn.disabled = false;
        if (error) { msg.className = "msg err"; msg.textContent = /rate|seconds/i.test(error.message) ? "Хат жақында жіберілді. Бірнеше минуттан кейін қайталаңыз." : "Жіберілмеді: " + error.message; return; }
        step = "code"; codeRow.hidden = false; email.readOnly = true; btn.textContent = tr("Кіру");
        msg.textContent = "Хат жіберілді. Кодты осында енгізіңіз (немесе хаттағы сілтемені осы браузерде ашыңыз). Спам бумасын да тексеріңіз.";
        setTimeout(() => code.focus(), 50);
        return;
      }
      msg.textContent = "Тексерілуде…";
      const { error } = await sb.auth.verifyOtp({ email: email.value.trim(), token: code.value.trim(), type: "email" });
      btn.disabled = false;
      if (error) { msg.className = "msg err"; msg.textContent = "Код дұрыс емес немесе мерзімі өтті. Қайта тексеріп көріңіз."; return; }
      location.reload();
    });
    box.append(form);
    document.body.append(box);
    translateStatic(box);
    setTimeout(() => email.focus(), 50);
  }
  sb.auth.onAuthStateChange(ev => { if (ev === "SIGNED_IN" && loginShown) location.reload(); });
  async function signOut() { try { await sb.auth.signOut({ scope: "local" }); } catch (e) {} try { localStorage.removeItem("expert-cloud-cache"); } catch (e) {} location.reload(); }
""" % (SB_URL, SB_KEY)

CSS = """
.login { position: fixed; inset: 0; z-index: 30; display: grid; place-items: center; padding: max(16px, env(safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right, 0px)) max(16px, env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px)); background: var(--bg); }
.login-card { width: min(400px, 100%); display: grid; gap: 14px; padding: 28px; border-radius: var(--r-lg); background: var(--surface); border: 1px solid var(--line); box-shadow: var(--pop); }
.login-card .brand { margin-bottom: 6px; }
.login-card .btn { height: 42px; }
.login-card .msg { margin-top: 0; }
"""

LOGOUT = """<button class="icon-btn" id="logoutBtn" type="button" title="Шығу"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/></svg><span class="sr">Шығу</span></button>
      <div class="seg xs" id="langSw\""""


def make(page):
    def rep(old, new, n=1):
        nonlocal page
        assert page.count(old) == n, (old[:80], page.count(old))
        page = page.replace(old, new)
    # data layer + AI + sign-in instead of the claude.ai connector
    a = page.index("  /*@@API-START@@*/"); b = page.index("  /*@@API-END@@*/")
    page = page[:a] + API + page[b:]
    rep("""    let mcp = null;
    try { mcp = window.claude && typeof window.claude.use === "function" ? await window.claude.use("mcp") : null; } catch (e) { mcp = null; }
    if (!mcp) { cloudProblem("no_mcp"); return false; }
    cloud.mcp = mcp;""", """    const { data: ses } = await sb.auth.getSession();
    if (!ses.session) { showLogin(); return true; }
    const { data: who, error: werr } = await sb.auth.getUser();
    if (werr || !who || !who.user) { showLogin(); return true; }
    cloud.mcp = { web: true };""")
    rep("""(async () => { try { if (window.claude && typeof window.claude.use === "function") sampleFn = await window.claude.use("sample"); } catch (e) { sampleFn = null; } })();""",
        "sampleFn = webSample;")
    # connection messages for the web
    rep("""    parse: ["Supabase жауабын оқи алмадым",""", """    not_owner: ["Бұл аккаунтқа рұқсат жоқ", "Дашборд тек иесіне ашылады. Басқа поштамен кірген болсаңыз, шығып, дұрыс поштамен кіріңіз."],
    session_expired: ["Кіру мерзімі өтті", "Шығып, поштаңызға жаңа сілтеме алыңыз."],
    parse: ["Supabase жауабын оқи алмадым",""")
    rep("""    if (code !== "no_mcp") actions.append(el("button", { class: "btn sm ghost", type: "button", onclick: openPermissions, text: "Рұқсаттар" }));""",
        """    if (code === "not_owner" || code === "session_expired") actions.append(el("button", { class: "btn sm ghost", type: "button", onclick: signOut, text: "Шығу" }));""")
    rep('rate_limited: "Claude лимиті: біраз күтіп, қайталаңыз."', 'rate_limited: "ИИ лимиті таусылды: біраз күтіп, қайталаңыз.", no_key: "Gemini кілті Supabase-ке әлі қосылмаған.", not_owner: "Бұл аккаунтқа рұқсат жоқ.", upstream_error: "ИИ уақытша жауап бермеді, қайталаңыз.", bad_request: "ИИ сұрауды қабылдамады, қайталаңыз."')
    rep('"Бір жауап ≈ 2–5 мың токен (Claude лимитіңізден)."', '"Gemini арқылы, күніне 200 сұрауға дейін."')
    # header: sign-out button; styles; document skeleton
    rep('<div class="seg xs" id="langSw"', LOGOUT)
    rep('  $("syncBtn").addEventListener("click", async () => {', '  $("logoutBtn").addEventListener("click", signOut);\n  $("syncBtn").addEventListener("click", async () => {')
    rep("</style>\n\n<header", CSS + "</style>\n\n<header")
    return HEAD + page + "\n</body>\n</html>\n"
