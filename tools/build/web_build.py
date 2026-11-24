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
  async function signOut() { try { await sb.auth.signOut({ scope: "local" }); } catch (e) {} clearLocal(); location.reload(); }
""" % (SB_URL, SB_KEY)

USERS = r"""
  // ---------- registered users: own profile, own plan dates, settings (Gemini key, Telegram) ----------
  api.me = () => rpc("dash_me", {});
  let me = null;
  const ymdS = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  // same 41-week plan as the server: start date + 286 days, checkpoints lifted to the start rating
  function applyProfile(p) {
    if (!p || !p.start_date) return;
    const [y, mo, d] = String(p.start_date).slice(0, 10).split("-").map(Number);
    START = new Date(y, mo - 1, d); END = new Date(y, mo - 1, d + 286);
    const r0 = Math.max(0, +p.start_rating || 0), base = [900, 1200, 1400, 1500], fr = [0.35, 0.6, 0.8, 0.9];
    PLAN_LINE = [[ymdS(new Date(y, mo - 1, d - 1)), r0],
      ...[7, 16, 25, 33].map((w, i) => [ymdS(new Date(y, mo - 1, d + w * 7 - 1)), Math.min(1600, Math.round(Math.max(base[i], r0 + (1600 - r0) * fr[i]) / 10) * 10)]),
      [ymdS(END), 1600]];
  }
  function lsProfile() { try { return JSON.parse(localStorage.getItem("expert-profile") || "null"); } catch (e) { return null; } }
  // another account signed in on this device: drop the previous person's cached data
  function clearLocal() { try { Object.keys(localStorage).filter(k => k.startsWith("expert-") && k !== "expert-lang").forEach(k => localStorage.removeItem(k)); } catch (e) {} }
  const errText = e => { const m = String((e && (e.detail || e.message)) || e || ""); return /bad_start_date/.test(m) ? "Басталу күні бүгіннен 120 күн бұрын немесе 60 күннен кейін болмауы керек." : /cf_handle|check constraint/.test(m) ? "Codeforces никін тексеріңіз (латын әріптері, сандар, _ . -)." : /bad_key/.test(m) ? "Кілт пішіні дұрыс емес: Google AI Studio-дан көшірілген толық кілтті қойыңыз." : "Сақталмады, қайталаңыз."; };
  function showProfileForm(first) {
    const p = (me && me.profile) || {};
    const f = (id, label, input, hint) => el("div", { class: "field" }, el("label", { for: id, text: label }), input, hint ? el("p", { class: "set-st", text: hint }) : null);
    const cfI = el("input", { id: "pfCf", required: true, autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: "tourist", value: p.cf_handle || "" });
    const acI = el("input", { id: "pfAcmp", autocomplete: "off", inputmode: "url", placeholder: "https://acmp.ru/index.asp?main=user&id=123456", value: p.acmp_id || "" });
    const sdI = el("input", { id: "pfStart", type: "date", required: true, value: p.start_date ? String(p.start_date).slice(0, 10) : ymdS(new Date()) });
    const rI = el("input", { id: "pfRating", type: "number", min: "0", max: "4000", inputmode: "numeric", value: String(p.start_rating != null ? p.start_rating : 0) });
    const lI = el("select", { id: "pfLang" }, el("option", { value: "kk", text: "Қазақша" }), el("option", { value: "ru", text: "Русский" }), el("option", { value: "en", text: "English" }));
    lI.value = p.lang || LANG;
    const msg = el("p", { class: "msg" });
    const btn = el("button", { class: "btn", type: "submit", text: first ? "Бастау" : "Сақтау" });
    const form = el("form", { class: "login-card" },
      el("div", { class: "brand", html: document.querySelector(".brand").innerHTML }),
      el("h2", { text: first ? "Профиль" : "Профильді өзгерту" }),
      el("p", { class: "sub", text: "Жоспар осы деректерден құрылады: 41 апта, мақсат — Codeforces Expert (1600). Есептер мен рейтинг Codeforces пен acmp-тан өзі алынады." }),
      f("pfCf", "Codeforces ник", cfI),
      f("pfAcmp", "acmp.ru профилі (міндетті емес)", acI, "Профиль сілтемесі немесе id саны"),
      f("pfStart", "Жоспардың басталу күні", sdI),
      f("pfRating", "Қазіргі Codeforces рейтингі", rI, "Рейтинг жоқ болса, 0 қалдырыңыз"),
      f("pfLang", "Тіл", lI), btn, msg);
    const box = el("div", { class: "login", role: "dialog", "aria-modal": "true" }, form);
    if (!first) form.append(el("button", { class: "btn ghost", type: "button", text: "Жабу", onclick: () => box.remove() }));
    form.addEventListener("submit", async e => {
      e.preventDefault();
      const acRaw = acI.value.trim(), ac = acRaw ? ((acRaw.match(/id=(\d+)/) || acRaw.match(/^\s*(\d{1,9})\s*$/) || [])[1] || "") : "";
      if (acRaw && !ac) { msg.className = "msg err"; msg.textContent = tr("acmp профилінің сілтемесін немесе id санын жазыңыз."); return; }
      btn.disabled = true; msg.className = "msg"; msg.textContent = tr("Сақталуда…");
      try {
        me = await rpc("dash_profile_save", { p: { cf_handle: cfI.value.trim(), acmp_id: ac, start_date: sdI.value, start_rating: Math.max(0, Math.min(4000, parseInt(rI.value, 10) || 0)), lang: lI.value } });
        try { localStorage.setItem("expert-profile", JSON.stringify(me.profile)); localStorage.setItem("expert-lang", lI.value); if (first) localStorage.setItem("expert-open-settings", "1"); } catch (x) {}
        location.reload();
      } catch (x) { btn.disabled = false; msg.className = "msg err"; msg.textContent = tr(errText(x)); }
    });
    document.body.append(box); translateStatic(box);
    setTimeout(() => cfI.focus(), 50);
  }
  async function showSettings() {
    if (!me) { try { me = await api.me(); } catch (e) { toast("Supabase жауап бермеді, қайталаңыз"); return; } }
    document.querySelectorAll(".login.settings").forEach(x => x.remove());
    const card = el("div", { class: "login-card" });
    const box = el("div", { class: "login settings", role: "dialog", "aria-modal": "true", "aria-labelledby": "setT" }, card);
    const close = () => box.remove();
    box.addEventListener("click", e => { if (e.target === box) close(); });
    box.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
    const st = (ok, text) => el("p", { class: "set-st" + (ok ? " ok" : "") }, el("span", { class: "dotc" }), el("span", { text }));
    // Gemini key
    const keyI = el("input", { type: "password", id: "setKey", autocomplete: "off", spellcheck: "false", placeholder: "AIza…", "aria-label": "Gemini API кілті" });
    const kMsg = el("p", { class: "msg" });
    const saveKey = async v => {
      kMsg.className = "msg"; kMsg.textContent = tr("Сақталуда…");
      try { me = await rpc("dash_set_gemini_key", { k: v }); showSettings(); toast(v ? "Кілт сақталды" : "Кілт өшірілді"); }
      catch (e) { kMsg.className = "msg err"; kMsg.textContent = tr(errText(e)); }
    };
    const kForm = el("form", { class: "set-row" }, keyI, el("button", { class: "btn", type: "submit", text: "Сақтау" }));
    kForm.addEventListener("submit", e => { e.preventDefault(); if (keyI.value.trim()) saveKey(keyI.value.trim()); });
    const gem = el("section", { class: "set-sec" },
      el("h3", { text: "Gemini API кілті" }),
      me.own_key ? st(true, "Сіздің кілтіңіз сақталған (шифрланған, қайта көрсетілмейді).") : me.owner && me.has_key ? st(true, "Жобаның ортақ кілті қолданылады.") : st(false, "Кілт қосылмаған: Көмекші мен іздеу жұмыс істемейді."),
      el("p", { class: "set-st set-note" }, el("span", { text: "Тегін кілтті Google AI Studio-да алыңыз:" }), el("a", { href: "https://aistudio.google.com/apikey", target: "_blank", rel: "noopener", text: "aistudio.google.com/apikey" })),
      kForm, kMsg,
      me.own_key ? el("div", { class: "set-row" }, el("button", { class: "btn sm ghost", type: "button", text: "Кілтті өшіру", onclick: () => saveKey(null) })) : null);
    // Telegram
    const tgS = el("section", { class: "set-sec" }, el("h3", { text: "Telegram" }));
    if (me.tg_linked) {
      tgS.append(st(true, "Қосылған: таңғы, күндізгі және кешкі хабарламалар ботқа келеді."));
      if (!me.owner) tgS.append(el("div", { class: "set-row" }, el("button", { class: "btn sm ghost", type: "button", text: "Ажырату", onclick: async () => { try { me = await rpc("dash_tg_unlink", {}); showSettings(); } catch (e) { toast("Сақталмады, қайталаңыз"); } } })));
    } else if (me.profile) {
      tgS.append(st(false, "Қосылмаған."));
      const row = el("div", { class: "set-row" }, el("span", { class: "set-st", text: "Сілтеме дайындалуда…" }));
      tgS.append(row, el("p", { class: "set-st", text: "Батырманы басыңыз, ботта Start басыңыз да, осында «Тексеру» басыңыз." }));
      rpc("dash_tg_code", {}).then(r => {
        row.textContent = "";
        row.append(el("a", { class: "btn", href: "https://t.me/" + encodeURIComponent(r.bot || "CoachExpert_bot") + "?start=" + encodeURIComponent(r.code), target: "_blank", rel: "noopener", text: "Telegram-ды қосу" }),
          el("button", { class: "btn ghost", type: "button", text: "Тексеру", onclick: async () => { try { me = await api.me(); if (me.tg_linked) { toast("Telegram қосылды"); showSettings(); } else toast("Әлі қосылмады: ботта Start басыңыз"); } catch (e) { toast("Supabase жауап бермеді, қайталаңыз"); } } }));
      }).catch(() => { row.textContent = tr("Сілтеме жасалмады, баптауларды қайта ашыңыз."); });
    }
    // profile
    const prof = me.profile ? el("section", { class: "set-sec" }, el("h3", { text: "Профиль" }),
      el("p", { class: "set-st", text: "Codeforces: " + me.profile.cf_handle + (me.profile.acmp_id ? " · acmp " + me.profile.acmp_id : "") + " · " + String(me.profile.start_date).slice(0, 10) }),
      el("div", { class: "set-row" }, el("button", { class: "btn sm ghost", type: "button", text: "Профильді өзгерту", onclick: () => { close(); showProfileForm(false); } }))) : null;
    card.append(el("div", { class: "set-head" }, el("h2", { id: "setT", text: "Баптаулар" }), el("button", { class: "icon-btn", type: "button", title: "Жабу", onclick: close, html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' })),
      gem, tgS, prof);
    document.body.append(box); translateStatic(box);
    setTimeout(() => (me.own_key || (me.owner && me.has_key) ? card.querySelector(".icon-btn") : keyI).focus(), 50);
  }
"""

CSS = """
.login { position: fixed; inset: 0; z-index: 30; display: grid; place-items: center; padding: max(16px, env(safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right, 0px)) max(16px, env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px)); background: var(--bg); }
.login-card { width: min(400px, 100%); display: grid; gap: 14px; padding: 28px; border-radius: var(--r-lg); background: var(--surface); border: 1px solid var(--line); box-shadow: var(--pop); }
.login-card .brand { margin-bottom: 6px; }
.login-card .btn { height: 42px; }
.login-card .msg { margin-top: 0; }
.login { overflow-y: auto; }
.login.settings { background: color-mix(in srgb, var(--bg) 84%, transparent); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); }
.login-card select { width: 100%; }
.set-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.set-sec { display: grid; gap: 9px; padding-top: 16px; border-top: 1px solid var(--line); }
.set-sec h3 { font-size: .9375rem; }
.set-row { display: flex; flex-wrap: wrap; gap: 8px; }
.set-row input { flex: 1 1 180px; min-width: 0; }
.set-st { font-size: .8125rem; color: var(--muted); display: flex; align-items: baseline; gap: 8px; }
.set-st.set-note { display: block; }
.set-st.set-note a { margin-left: 4px; }
.set-st .dotc { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); transform: translateY(-1px); }
.set-st.ok .dotc { background: var(--ok); }
.set-st a { color: var(--accent); }
@media (max-width: 460px) { .top-in .brand > :not(svg) { display: none; } .top-in .tools { gap: 6px; } .top-in .icon-btn { width: 30px; height: 30px; } #langSw button { padding: 0 6px; } }
"""

LOGOUT = """<button class="icon-btn" id="setBtn" type="button" title="Баптаулар"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg><span class="sr">Баптаулар</span></button>
      <button class="icon-btn" id="logoutBtn" type="button" title="Шығу"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/></svg><span class="sr">Шығу</span></button>
      <div class="seg xs" id="langSw\""""


def make(page):
    def rep(old, new, n=1):
        nonlocal page
        assert page.count(old) == n, (old[:80], page.count(old))
        page = page.replace(old, new)
    # data layer + AI + sign-in instead of the claude.ai connector
    a = page.index("  /*@@API-START@@*/"); b = page.index("  /*@@API-END@@*/")
    page = page[:a] + API + page[b:]
    rep("  // ---------- sign-in (email link) ----------", USERS + "  // ---------- sign-in (email link) ----------")
    rep("""    let mcp = null;
    try { mcp = window.claude && typeof window.claude.use === "function" ? await window.claude.use("mcp") : null; } catch (e) { mcp = null; }
    if (!mcp) { cloudProblem("no_mcp"); return false; }
    cloud.mcp = mcp;""", """    const { data: ses } = await sb.auth.getSession();
    if (!ses.session) { showLogin(); return true; }
    const { data: who, error: werr } = await sb.auth.getUser();
    if (werr || !who || !who.user) { showLogin(); return true; }
    if (lsGet("expert-uid") !== who.user.id) { clearLocal(); lsSet("expert-uid", who.user.id); location.reload(); return true; }
    try { me = await api.me(); } catch (e) { cloudProblem((e && e.code) || "upstream_error", e && e.detail); return true; }
    if (!me.owner && !me.profile) { setSaveState("local", "Профильді толтырыңыз"); showProfileForm(true); return true; }
    if (me.profile) { lsSet("expert-profile", JSON.stringify(me.profile)); const was = START.getTime(); applyProfile(me.profile); if (START.getTime() !== was) renderAll(); }
    if (lsGet("expert-open-settings")) { try { localStorage.removeItem("expert-open-settings"); } catch (e) {} setTimeout(showSettings, 300); }
    cloud.mcp = { web: true };""")
    rep("""(async () => { try { if (window.claude && typeof window.claude.use === "function") sampleFn = await window.claude.use("sample"); } catch (e) { sampleFn = null; } })();""",
        "sampleFn = webSample;")
    # connection messages for the web
    rep("""    parse: ["Supabase жауабын оқи алмадым",""", """    not_owner: ["Бұл аккаунтқа рұқсат жоқ", "Дашборд тек иесіне ашылады. Басқа поштамен кірген болсаңыз, шығып, дұрыс поштамен кіріңіз."],
    session_expired: ["Кіру мерзімі өтті", "Шығып, поштаңызға жаңа сілтеме алыңыз."],
    parse: ["Supabase жауабын оқи алмадым",""")
    rep("""    if (code !== "no_mcp") actions.append(el("button", { class: "btn sm ghost", type: "button", onclick: openPermissions, text: "Рұқсаттар" }));""",
        """    if (code === "not_owner" || code === "session_expired") actions.append(el("button", { class: "btn sm ghost", type: "button", onclick: signOut, text: "Шығу" }));""")
    rep('rate_limited: "Claude лимиті: біраз күтіп, қайталаңыз."', 'rate_limited: "ИИ лимиті таусылды: біраз күтіп, қайталаңыз.", no_key: "Gemini кілті қосылмаған: жоғарғы жақтағы ⚙ Баптаулар → Gemini API кілті.", bad_key: "Gemini кілті жарамсыз: ⚙ Баптауларда жаңа кілт қойыңыз.", not_owner: "Бұл аккаунтқа рұқсат жоқ.", upstream_error: "ИИ уақытша жауап бермеді, қайталаңыз.", bad_request: "ИИ сұрауды қабылдамады, қайталаңыз."')
    rep('"Бір жауап ≈ 2–5 мың токен (Claude лимитіңізден)."', '"Gemini арқылы, күніне 200 сұрауға дейін."')
    # header: sign-out button; styles; document skeleton
    rep('<div class="seg xs" id="langSw"', LOGOUT)
    rep('  $("syncBtn").addEventListener("click", async () => {', '  $("logoutBtn").addEventListener("click", signOut); $("setBtn").addEventListener("click", showSettings);\n  $("syncBtn").addEventListener("click", async () => {')
    rep("</style>\n\n<header", CSS + "</style>\n\n<header")
    # boot: the cached profile's dates before the first paint
    rep("""  renderAll();
  show(location.hash.slice(1));
  setSaveState("", "Жүктелуде…");""", """  applyProfile(lsProfile());
  renderAll();
  show(location.hash.slice(1));
  setSaveState("", "Жүктелуде…");""")
    return HEAD + page + "\n</body>\n</html>\n"
