# Web build: turns the claude.ai artifact page into a standalone web app (Vercel).
# Data goes through owner-checked Supabase RPCs (dash_*), AI through the 'ai' Edge Function (Gemini key stays on the server).
SB_URL = "https://cjsswohhmxsbfdpaevkp.supabase.co"
SB_KEY = "sb_publishable_mMSsGrlClpQyqdS1_R3L2g_I8DWCN2g"  # publishable key: safe in a web page, all access is checked server-side

HEAD = """<!doctype html>
<html lang="kk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#11161f">
<script>try{var t=localStorage.getItem("expert-theme");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}</script>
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
    sync: () => rpc("dash_sync", {}),
    bank: d => rpc("dash_bank", { d })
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
  // ---------- sign-in: email + password (link sign-in and password reset by email as fallbacks) ----------
  let loginShown = false;
  // a password-reset link brings the person back here with type=recovery: ask for the new password
  const RECOVERY = /type=recovery/.test(location.hash);
  const authErr = m => { m = String(m || ""); return /invalid login credentials/i.test(m) ? "Пошта немесе құпиясөз қате. Құпиясөз әлі қойылмаған болса, «Құпиясөзді ұмыттыңыз ба?» басыңыз." : /not confirmed/i.test(m) ? "Пошта әлі расталмаған: тіркелгенде келген хаттағы сілтемені басыңыз." : /rate|seconds|too many/i.test(m) ? "Хат жақында жіберілді. Бірнеше минуттан кейін қайталаңыз." : /password/i.test(m) && /(weak|short|least|characters)/i.test(m) ? "Құпиясөз тым әлсіз: кемінде 8 таңба, әріп пен сан." : /same/i.test(m) ? "Жаңа құпиясөз ескісінен өзгеше болуы керек." : "Қате: " + m; };
  function showLogin(startMode) {
    if (loginShown) return; loginShown = true;
    setSaveState("local", "Кіру керек");
    const box = el("div", { class: "login", role: "dialog", "aria-modal": "true", "aria-labelledby": "loginT" });
    const form = el("form", { class: "login-card", novalidate: true });
    let mode = startMode || "signin";
    const email = el("input", { type: "email", id: "loginEmail", autocomplete: "email", required: true, placeholder: "you@example.com" });
    const pass = el("input", { type: "password", id: "loginPass", required: true, minlength: "8", placeholder: "••••••••" });
    const pass2 = el("input", { type: "password", id: "loginPass2", required: true, minlength: "8", autocomplete: "new-password", placeholder: "••••••••" });
    const msg = el("p", { class: "msg", id: "loginMsg" });
    const link = (text, m) => el("button", { class: "linkbtn", type: "button", text, onclick: () => { mode = m; msg.textContent = ""; msg.className = "msg"; draw(); } });
    const T = {
      signin: ["Кіру", "Пошта мен құпиясөзді жазыңыз.", "Кіру"],
      signup: ["Тіркелу", "Пошта мен құпиясөз ойлап табыңыз. Поштаны растау үшін бір рет сілтемесі бар хат келеді. Кейін профильді толтырып, Codeforces аккаунтыңызды растайсыз.", "Тіркелу"],
      reset: ["Құпиясөзді қалпына келтіру", "Поштаңызға жаңа құпиясөз қоюға сілтеме жібереміз. Сілтемені Safari немесе негізгі браузерде ашыңыз.", "Сілтеме жіберу"],
      magic: ["Сілтеме арқылы кіру", "Құпиясөзсіз: поштаңызға кіру сілтемесі келеді, соны басыңыз.", "Сілтеме жіберу"],
      newpass: ["Жаңа құпиясөз", "Жаңа құпиясөзді екі рет жазыңыз (кемінде 8 таңба).", "Сақтау"]
    };
    function draw() {
      const [title, sub, btnText] = T[mode];
      pass.autocomplete = mode === "signin" ? "current-password" : "new-password";
      form.textContent = "";
      const btn = el("button", { class: "btn", type: "submit", text: btnText });
      form.append(...[
        el("div", { class: "brand", html: document.querySelector(".brand").innerHTML }),
        el("h2", { id: "loginT", text: title }),
        el("p", { class: "sub", text: sub }),
        mode === "newpass" ? null : el("div", { class: "field" }, el("label", { for: "loginEmail", text: "Электрондық пошта" }), email),
        mode === "signin" || mode === "signup" || mode === "newpass" ? el("div", { class: "field" }, el("label", { for: "loginPass", text: mode === "signin" ? "Құпиясөз" : "Жаңа құпиясөз" }), pass) : null,
        mode === "signup" || mode === "newpass" ? el("div", { class: "field" }, el("label", { for: "loginPass2", text: "Құпиясөзді қайталаңыз" }), pass2) : null,
        btn, msg,
        mode === "newpass" ? null : el("div", { class: "login-links" },
          mode === "signin" ? [link("Тіркелу", "signup"), link("Құпиясөзді ұмыттыңыз ба?", "reset"), link("Сілтеме арқылы кіру", "magic")] : [link("← Кіру", "signin")])].filter(Boolean));
      translateStatic(form);
      setTimeout(() => (mode === "newpass" ? pass : email.value ? pass : email).focus(), 50);
    }
    const fail = t => { msg.className = "msg err"; msg.textContent = tr(t); form.querySelector("button[type=submit]").disabled = false; };
    const okMsg = t => { msg.className = "msg ok"; msg.textContent = tr(t); form.querySelector("button[type=submit]").disabled = false; };
    form.addEventListener("submit", async e => {
      e.preventDefault();
      const em = email.value.trim(), pw = pass.value;
      if (mode !== "newpass" && !/^[^@ ]+@[^@ ]+[.][^@ ]+$/.test(em)) return fail("Поштаны дұрыс жазыңыз.");
      if ((mode === "signup" || mode === "newpass") && pw.length < 8) return fail("Құпиясөз кемінде 8 таңба болсын.");
      if ((mode === "signup" || mode === "newpass") && pw !== pass2.value) return fail("Құпиясөздер сәйкес емес.");
      if (mode === "signin" && !pw) return fail("Құпиясөзді жазыңыз.");
      form.querySelector("button[type=submit]").disabled = true; msg.className = "msg"; msg.textContent = tr("Күте тұрыңыз…");
      const back = location.origin + location.pathname;
      if (mode === "signin") {
        const { error } = await sb.auth.signInWithPassword({ email: em, password: pw });
        if (error) return fail(authErr(error.message));
        location.reload();
      } else if (mode === "signup") {
        const { data, error } = await sb.auth.signUp({ email: em, password: pw, options: { emailRedirectTo: back } });
        if (error) return fail(authErr(error.message));
        if (data && data.session) { location.reload(); return; }
        if (data && data.user && Array.isArray(data.user.identities) && !data.user.identities.length) return fail("Бұл поштамен аккаунт бар. Кіріңіз немесе «Құпиясөзді ұмыттыңыз ба?» басыңыз.");
        okMsg("Хат жіберілді. Поштаны растау үшін хаттағы сілтемені басыңыз, сосын осында құпиясөзбен кіріңіз. Хат келмесе, Спам бумасын тексеріңіз.");
      } else if (mode === "reset") {
        const { error } = await sb.auth.resetPasswordForEmail(em, { redirectTo: back });
        if (error) return fail(authErr(error.message));
        okMsg("Хат жіберілді. Хаттағы сілтемені ашыңыз да, жаңа құпиясөз қойыңыз. Хат келмесе, Спам бумасын тексеріңіз.");
      } else if (mode === "magic") {
        const { error } = await sb.auth.signInWithOtp({ email: em, options: { emailRedirectTo: back } });
        if (error) return fail(authErr(error.message));
        okMsg("Хат жіберілді. Хаттағы сілтемені осы браузерде ашыңыз. Хат келмесе, Спам бумасын тексеріңіз.");
      } else if (mode === "newpass") {
        const { error } = await sb.auth.updateUser({ password: pw });
        if (error) return fail(authErr(error.message));
        history.replaceState(null, "", location.pathname);
        location.reload();
      }
    });
    box.append(form);
    document.body.append(box);
    draw();
  }
  sb.auth.onAuthStateChange(ev => {
    if (ev === "PASSWORD_RECOVERY" || (ev === "SIGNED_IN" && RECOVERY)) { loginShown = false; document.querySelectorAll(".login").forEach(x => x.remove()); showLogin("newpass"); return; }
    if (ev === "SIGNED_IN" && loginShown) location.reload();
  });
  async function signOut() { try { await sb.auth.signOut({ scope: "local" }); } catch (e) {} clearLocal(); location.reload(); }
""" % (SB_URL, SB_KEY)

import os as _os, re as _re
_pt = open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "..", "..", "cloud", "coach", "plan.ts"), encoding="utf-8").read()
PLAN_JS = _pt[_pt.index("// @@PLAN-START"):_pt.index("// @@PLAN-END")].replace(": any", "")
PLAN_JS = "\n".join("  " + l for l in PLAN_JS.splitlines())

USERS = r"""
  // ---------- registered users: own profile, own plan dates, settings (Gemini key, Telegram) ----------
  api.me = () => rpc("dash_me", {});
  let me = null;
  const ymdS = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  // the person's own plan: the same formula as the bot (cloud/coach/plan.ts)
/*@@PLAN@@*/
  const dmyS = ms => { const d = new Date(ms); return String(d.getUTCDate()).padStart(2, "0") + "." + String(d.getUTCMonth() + 1).padStart(2, "0") + "." + d.getUTCFullYear(); };
  function applyProfile(p) {
    if (!p || !p.start_date) return;
    const pl = planFor(p), a = new Date(pl.start), z = new Date(pl.end);
    START = new Date(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate()); END = new Date(z.getUTCFullYear(), z.getUTCMonth(), z.getUTCDate());
    PLAN_LINE = pl.line; GOAL = pl.goal; GOAL_NAME = pl.rank; DAILY = pl.daily; PER_WEEK = pl.perWeek; HOURS = pl.hours;
  }
  function lsProfile() { try { return JSON.parse(localStorage.getItem("expert-profile") || "null"); } catch (e) { return null; } }
  // another account signed in on this device: drop the previous person's cached data
  function clearLocal() { try { Object.keys(localStorage).filter(k => k.startsWith("expert-") && k !== "expert-lang" && k !== "expert-code").forEach(k => localStorage.removeItem(k)); } catch (e) {} }
  const errText = e => { const m = String((e && (e.detail || e.message)) || e || ""); return /goal_reached/.test(m) ? "Мақсат қазіргі рейтингтен жоғары болуы керек." : /bad_goal_date/.test(m) ? "Мерзім басталу күнінен кемінде 4 апта кейін және 3 жылдан аспауы керек." : /bad_hours|bad_days|bad_goal/.test(m) ? "Мақсатты, сағат пен күн санын тексеріңіз." : /bad_start_date/.test(m) ? "Басталу күні бүгіннен 120 күн бұрын немесе 60 күннен кейін болмауы керек." : /cf_handle|check constraint/.test(m) ? "Codeforces никін тексеріңіз (латын әріптері, сандар, _ . -)." : /bad_key/.test(m) ? "Кілт пішіні дұрыс емес: Google AI Studio-дан көшірілген толық кілтті қойыңыз." : /bad_acmp/.test(m) ? "acmp профилінің сілтемесін немесе id санын жазыңыз." : /no_profile/.test(m) ? "Алдымен профильді толтырыңыз." : "Сақталмады, қайталаңыз."; };
  function showProfileForm(first) {
    const p = (me && me.profile) || {};
    const f = (id, label, input, hint) => el("div", { class: "field" }, el("label", { for: id, text: label }), input, hint ? el("p", { class: "set-st", text: hint }) : null);
    const cfI = el("input", { type: "text", id: "pfCf", required: true, autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: "tourist", value: p.cf_claim || p.cf_handle || "" });
    const cfSt = el("p", { class: "set-st cf-st", "aria-live": "polite" });
    const rI = el("input", { id: "pfRating", type: "number", min: "0", max: "4000", inputmode: "numeric", value: String(p.start_rating != null ? p.start_rating : 0) });
    // the plan starts today; an edit keeps its start date unless the handle changes
    const oldCf = String(p.cf_claim || p.cf_handle || "").toLowerCase();
    let sd = p.start_date ? String(p.start_date).slice(0, 10) : ymdS(new Date());
    // the goal: a rank above the current rating; the deadline: estimated by the plan, or the person's own date
    const gI = el("select", { id: "pfGoal" }, ...GOAL_RANKS.map(([v, n]) => el("option", { value: String(v), text: n + " · " + v })));
    gI.value = String(p.goal_rating || 1600);
    const dlI = el("select", { id: "pfDl" }, el("option", { value: "auto", text: "Өзі есептесін (ұсынылады)" }), el("option", { value: "date", text: "Өз күнімді таңдаймын" }));
    dlI.value = p.goal_date ? "date" : "auto";
    const gdI = el("input", { id: "pfGoalDate", type: "date", value: p.goal_date ? String(p.goal_date).slice(0, 10) : "" });
    const hI = el("input", { id: "pfHours", type: "number", min: "0.5", max: "12", step: "0.5", inputmode: "decimal", value: String(p.hours_day != null ? +p.hours_day : 3) });
    const dwI = el("select", { id: "pfDays" }, ...[1, 2, 3, 4, 5, 6, 7].map(n => el("option", { value: String(n), text: String(n) })));
    dwI.value = String(p.days_week || 6);
    const prev = el("div", { class: "pf-plan", "aria-live": "polite" });
    const cur = () => ({ start_date: sd, start_rating: Math.max(0, Math.min(4000, parseInt(rI.value, 10) || 0)), goal_rating: +gI.value,
      goal_date: dlI.value === "date" && gdI.value ? gdI.value : null, hours_day: Math.max(0.5, Math.min(12, +hI.value || 3)), days_week: +dwI.value });
    function refresh() {
      const r = Math.max(0, parseInt(rI.value, 10) || 0);
      [...gI.options].forEach(o => { o.disabled = +o.value <= r; });
      if (+gI.value <= r) { const o = [...gI.options].find(x => !x.disabled); if (o) gI.value = o.value; }
      const top = r >= GOAL_RANKS[GOAL_RANKS.length - 1][0];
      if (typeof btn !== "undefined") btn.disabled = top;
      if (top) { prev.className = "pf-plan unreal"; prev.textContent = ""; prev.append(el("b", { text: fillT(tr("Рейтингіңіз {r}: бұл қосымшадағы ең жоғары мақсаттан (Master 2100) асып кеткен."), { r }) })); return; }
      gdI.hidden = dlI.value !== "date";
      if (dlI.value === "date" && !gdI.value) gdI.value = ymdS(new Date(planFor({ ...cur(), goal_date: null }).end));
      const pl = planFor(cur()), months = Math.max(1, Math.round((pl.end - pl.start) / 86400000 / 30.4));
      prev.className = "pf-plan" + (pl.realism === "ok" ? "" : " " + pl.realism); prev.textContent = "";
      prev.append(el("b", { text: fillT(tr("Сіздің жолыңыз: {r} → {rank} {g}, {d} дейін (≈ {m} ай)"), { r: pl.r0, rank: pl.rank, g: pl.goal, d: dmyS(pl.end), m: months }) }),
        el("span", { text: fillT(tr("Күніне {n} есеп, аптасына {w} · {h} сағ × {k} күн"), { n: pl.daily, w: pl.perWeek, h: pl.hours, k: pl.days }) }));
      if (pl.realism !== "ok") prev.append(el("span", { text: fillT(tr(pl.realism === "unreal" ? "Мерзім тым қысқа: бағалауымыз бойынша шамамен {d} дейін керек." : "Мерзім тығыз: бағалауымыз бойынша шамамен {d} дейін керек. Мүмкін, бірақ көп күш керек."), { d: dmyS(pl.estEnd) }) }),
        el("button", { class: "linkbtn", type: "button", text: tr("Ұсынылған мерзімді алу"), onclick: () => { dlI.value = "auto"; refresh(); } }));
    }
    [rI, gI, dlI, gdI, hI, dwI].forEach(x => { x.addEventListener("input", refresh); x.addEventListener("change", refresh); });
    // Codeforces: the handle (or a profile link) → its rating, straight from the Codeforces API
    const rF = f("pfRating", "Қазіргі Codeforces рейтингі", rI, "Рейтинг жоқ болса, 0 қалдырыңыз");
    rF.hidden = true;
    const handleOf = v => { v = String(v || "").trim(); const m = v.match(/codeforces\.com\/profile\/([^\/?#\s]+)/i); return (m ? m[1] : v).replace(/^@/, ""); };
    const cap = x => String(x || "").replace(/(^|\s)\S/g, c => c.toUpperCase());
    const cfState = (cls, text) => { cfSt.className = "set-st cf-st" + (cls ? " " + cls : ""); cfSt.textContent = text; };
    let cfOk = !first && !!oldCf, seq = 0, tmr = 0, busy = null;
    const more = el("div", { class: "pf-more" });
    async function lookup(again) {
      const h = handleOf(cfI.value), my = ++seq;
      if (!h) { cfOk = false; cfState("", ""); more.hidden = true; return; }
      if (!/^[A-Za-z0-9_.\-]{2,24}$/.test(h)) { cfOk = false; cfState("err", tr("Codeforces никін тексеріңіз (латын әріптері, сандар, _ . -).")); more.hidden = true; return; }
      if (!first && h.toLowerCase() === oldCf) { cfOk = true; cfI.value = h; rI.value = String(p.start_rating != null ? p.start_rating : 0); sd = String(p.start_date).slice(0, 10); rF.hidden = true; cfState("", ""); more.hidden = false; refresh(); return; }
      cfState("", tr("Codeforces-тен іздеудемін…"));
      let j = null;
      try {
        const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 9000);
        const r = await fetch("https://codeforces.com/api/user.info?lang=en&handles=" + encodeURIComponent(h), { signal: ctl.signal });
        clearTimeout(t); j = await r.json().catch(() => null);
      } catch (e) {}
      if (my !== seq) return;
      if (j && j.status === "FAILED" && /limit/i.test(j.comment || "") && !again) { await new Promise(r => setTimeout(r, 2100)); if (my === seq) return lookup(true); return; }
      if (j && j.status === "OK" && j.result && j.result[0]) {
        const u = j.result[0]; cfOk = true; cfI.value = u.handle; rI.value = String(u.rating || 0); rF.hidden = true;
        if (!first) sd = ymdS(new Date());
        cfState("ok", u.rating ? fillT(tr("Табылды: {h} · {rank} · рейтинг {r}"), { h: u.handle, rank: cap(u.rank), r: u.rating }) : fillT(tr("Табылды: {h} · рейтинг әлі жоқ, 0-ден бастаймыз"), { h: u.handle }));
      } else if (j && j.status === "FAILED" && /not found/i.test(j.comment || "")) {
        cfOk = false; cfState("err", tr("Codeforces-те мұндай ник жоқ. Профильдегі никті тексеріңіз.")); more.hidden = true; return;
      } else {
        // Codeforces is down or blocked: let the person type the rating
        cfOk = true; rF.hidden = false; if (!first) sd = ymdS(new Date());
        cfState("warn", tr("Codeforces жауап бермеді: рейтингті өзіңіз жазыңыз."));
      }
      more.hidden = false; refresh();
    }
    const run = () => { clearTimeout(tmr); busy = lookup(); return busy; };
    cfI.addEventListener("input", () => { clearTimeout(tmr); cfOk = false; tmr = setTimeout(run, 700); });
    cfI.addEventListener("change", run);
    const msg = el("p", { class: "msg" });
    const btn = el("button", { class: "btn", type: "submit", text: first ? "Бастау" : "Сақтау" });
    const form = el("form", { class: "login-card" },
      el("div", { class: "brand", html: document.querySelector(".brand").innerHTML }),
      el("h2", { text: first ? "Профиль" : "Профильді өзгерту" }),
      el("p", { class: "sub", text: first ? "Codeforces никіңізді жазыңыз: рейтингіңізді өзіміз табамыз. Содан кейін мақсат пен уақытты таңдайсыз." : "Мақсатыңызды, мерзіміңізді және уақытыңызды өзгертіңіз: рейтинг межелері мен күнделікті есептер саны соған қарай құрылады." }),
      first ? el("div", { class: "guide" },
        el("b", { text: "Тіркелгеннен кейін (2–3 минут):" }),
        el("ol", { class: "steps" },
          el("li", { text: "⚙ Баптаулар өзі ашылады: Codeforces тұсындағы «Растау» батырмасын басыңыз." }),
          el("li", { text: "Сайт бір оңай есеп береді. Сол есепке өз аккаунтыңыздан кез келген шешім жіберіңіз: дұрыс болсын, қате болсын — бәрібір." }),
          el("li", { text: "«Тексеру» басыңыз. Аккаунт расталған соң есептер мен рейтинг өзі жүктеледі." }),
          el("li", { text: "Қаласаңыз, сол жерде acmp.ru профилін, Gemini кілтін (Көмекші үшін) және Telegram-ды қосыңыз." }))) : null,
      el("div", { class: "field" }, el("label", { for: "pfCf", text: "Codeforces ник" }), cfI, cfSt),
      rF, more, btn, msg);
    more.append(f("pfGoal", "Мақсат", gI),
      el("div", { class: "field" }, el("label", { for: "pfDl", text: "Мерзім" }), dlI, gdI),
      el("div", { class: "pf-row" }, f("pfHours", "Күніне неше сағат", hI), f("pfDays", "Аптасына неше күн", dwI)),
      prev);
    more.hidden = !cfOk;
    const box = el("div", { class: "login", role: "dialog", "aria-modal": "true" }, form);
    if (!first) form.append(el("button", { class: "btn ghost", type: "button", text: "Жабу", onclick: () => box.remove() }));
    form.addEventListener("submit", async e => {
      e.preventDefault();
      if (!cfOk) { btn.disabled = true; await run(); btn.disabled = false; }
      if (!cfOk) { msg.className = "msg err"; msg.textContent = cfSt.textContent || tr("Codeforces никін тексеріңіз (латын әріптері, сандар, _ . -)."); cfI.focus(); return; }
      btn.disabled = true; msg.className = "msg"; msg.textContent = tr("Сақталуда…");
      try {
        const c = cur();
        me = await rpc("dash_profile_save", { p: { cf_handle: handleOf(cfI.value), acmp_id: p.acmp_claim || p.acmp_id || "", start_date: sd, start_rating: c.start_rating, goal_rating: c.goal_rating, goal_date: c.goal_date, hours_day: c.hours_day, days_week: c.days_week, lang: LANG } });
        try { localStorage.setItem("expert-profile", JSON.stringify(me.profile)); if (first) localStorage.setItem("expert-open-settings", "1"); } catch (x) {}
        location.reload();
      } catch (x) { btn.disabled = false; msg.className = "msg err"; msg.textContent = tr(errText(x)); }
    });
    document.body.append(box); translateStatic(box); refresh();
    if (cfI.value && first) run();
    setTimeout(() => cfI.focus(), 50);
  }
  // ---------- the owner's "Users" screen: every account, its own path and progress (dash_admin_users, owner only) ----------
  async function showAdmin() {
    const card = el("div", { class: "login-card admin-card", role: "document" });
    const box = el("div", { class: "login settings", role: "dialog", "aria-modal": "true", "aria-labelledby": "admT" }, card);
    const close = () => { box.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = e => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    box.addEventListener("click", e => { if (e.target === box) close(); });
    const list = el("div", { class: "au-list" }, el("p", { class: "set-st", text: "Жүктелуде…" }));
    card.append(el("div", { class: "set-head" }, el("h2", { id: "admT", text: "Пайдаланушылар" }),
      el("button", { class: "icon-btn", type: "button", title: "Жабу", "aria-label": "Жабу", onclick: close, html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' })), list);
    document.body.append(box); translateStatic(box);
    let rows;
    try { rows = await rpc("dash_admin_users", {}); } catch (e) { list.textContent = ""; list.append(el("p", { class: "msg err", text: tr(/not_owner/.test(String((e && (e.detail || e.message)) || e)) ? "Бұл бөлім тек иесіне ашық." : "Жүктелмеді, қайталаңыз.") })); return; }
    rows = Array.isArray(rows) ? rows : [];
    const d = v => v ? dmyS(Date.parse(String(v).length <= 10 ? v + "T00:00:00Z" : v)) : "—";
    const n = (v, f) => (v === null || v === undefined || v === "") ? (f || "—") : String(v);
    list.textContent = "";
    list.append(el("p", { class: "set-st", text: fillT(tr("Барлығы {n} · анкета толтырған {p} · Codeforces расталған {c} · Telegram {t}"), { n: rows.length, p: rows.filter(r => r.profile).length, c: rows.filter(r => r.cf_ok).length, t: rows.filter(r => r.tg).length }) }));
    if (!rows.length) list.append(el("p", { class: "empty", text: tr("Әзірге сізден басқа ешкім тіркелмеген.") }));
    rows.forEach(r => {
      const chip = (ok, text) => el("span", { class: "au-chip" + (ok ? " ok" : ""), text });
      const c = el("article", { class: "au" },
        el("div", { class: "au-h" }, el("b", { text: r.email || "—" }),
          el("small", { text: fillT(tr("тіркелді {a} · соңғы кіру {b}"), { a: d(r.registered), b: d(r.last_sign_in) }) })));
      if (!r.profile) c.append(el("p", { class: "au-goal muted", text: tr(r.confirmed ? "Анкета әлі толтырылмаған" : "Пошта әлі расталмаған") }));
      else {
        const pl = planFor(r);
        c.append(el("p", { class: "au-goal" },
          el("b", { class: "r-" + (GOAL_CLS[pl.goal] || "expert"), text: pl.rank + " " + pl.goal }),
          document.createTextNode(" · " + fillT(tr("{d} дейін · {h} сағ × {k} күн · күніне {n} есеп"), { d: dmyS(pl.end), h: pl.hours, k: pl.days, n: pl.daily })),
          pl.realism !== "ok" ? el("span", { class: "au-warn", text: " · " + tr(pl.realism === "unreal" ? "мерзім тым қысқа" : "мерзім тығыз") }) : null));
        c.append(el("div", { class: "au-stats" },
          chip(false, fillT(tr("Рейтинг {a} → {b}"), { a: n(r.start_rating, "0"), b: n(r.rating) })),
          chip(false, fillT(tr("Осы апта {n} есеп"), { n: n(r.week, "0") })),
          chip(false, fillT(tr("Барлығы {n}"), { n: n(r.solved_total) })),
          chip(false, fillT(tr("Соңғы белсенділік {d}"), { d: d(r.last_active) })),
          chip(r.cf_ok, "Codeforces " + n(r.cf) + (r.cf_ok ? " ✓" : " · " + tr("расталмаған"))),
          r.acmp ? chip(r.acmp_ok, "acmp " + r.acmp + (r.acmp_ok ? " ✓" : "")) : null,
          chip(r.tg, "Telegram " + (r.tg ? "✓" : "—")),
          chip(r.key, "Gemini " + (r.key ? "✓" : "—"))));
      }
      list.append(c);
    });
    setTimeout(() => card.querySelector(".icon-btn").focus(), 50);
  }
  // ---------- account ownership (Codeforces / acmp): a compilation-error submission to a given problem ----------
  async function verifyCall(kind, action) {
    const { data } = await sb.auth.getSession();
    if (!data.session) { showLogin(); throw { code: "session_expired" }; }
    const r = await fetch(SB_URL + "/functions/v1/verify", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + data.session.access_token, apikey: SB_KEY }, body: JSON.stringify({ kind, action }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw { code: j.error || "upstream_error" };
    return j;
  }
  const VERIFY_ERR = {
    not_found: "Бұл есепке жаңа жіберілім әлі табылмады. Жіберіп болған соң бірнеше секунд күтіп, қайта «Тексеру» басыңыз.",
    expired: "Уақыт өтіп кетті (30 минут). «Қайта бастау» басыңыз.",
    taken: "Бұл аккаунт басқа қолданушыға расталған. Өз аккаунтыңызды жазыңыз.",
    cf_not_found: "Codeforces-те мұндай ник жоқ. Профильдегі никті тексеріңіз.",
    cf_unavailable: "Codeforces уақытша жауап бермей тұр, бір минуттан кейін қайталаңыз.",
    acmp_unavailable: "acmp.ru уақытша жауап бермей тұр, бір минуттан кейін қайталаңыз.",
    no_claim: "Алдымен профильге аккаунтты жазыңыз.",
    no_challenge: "«Растау» батырмасын басып, тексеруді бастаңыз."
  };
  function accountsSection() {
    const p = me.profile, sec = el("section", { class: "set-sec" }, el("h3", { text: "Codeforces / acmp" }));
    const row = (kind) => {
      const claim = kind === "cf" ? p.cf_claim : p.acmp_claim, done = kind === "cf" ? p.cf_handle : p.acmp_id;
      if (!claim) return null;
      const name = kind === "cf" ? "Codeforces" : "acmp", same = done && (kind === "cf" ? String(done).toLowerCase() === String(claim).toLowerCase() : String(done) === String(claim));
      const box = el("div", { class: "acc" });
      if (same) { box.append(el("p", { class: "set-st ok" }, el("span", { class: "dotc" }), el("span", { text: name + ": " + claim + " · " + tr("расталған") }))); return box; }
      box.append(el("p", { class: "set-st" }, el("span", { class: "dotc" }), el("span", { text: name + ": " + claim + " · " + tr("расталмаған, деректер алынбайды") })));
      if (done) box.append(el("p", { class: "set-st set-note", text: tr("Қазір қолданылып тұрғаны:") + " " + done }));
      const msg = el("p", { class: "msg" });
      const ch = p.verify && p.verify[kind];
      const live = ch && Date.now() / 1000 - ch.at < 1800;
      const startBtn = el("button", { class: live ? "btn sm ghost" : "btn sm", type: "button", text: live ? "Қайта бастау" : "Растау" });
      startBtn.addEventListener("click", async () => {
        startBtn.disabled = true; msg.className = "msg"; msg.textContent = tr("Күте тұрыңыз…");
        try { const r = await verifyCall(kind, "start"); p.verify = Object.assign({}, p.verify, { [kind]: { problem: r.problem, at: r.at } }); showSettings(); }
        catch (e) { startBtn.disabled = false; msg.className = "msg err"; msg.textContent = tr(VERIFY_ERR[e.code] || "Қате шықты, қайталаңыз."); }
      });
      if (live) {
        const url = kind === "cf" ? "https://codeforces.com/problemset/problem/" + String(ch.problem).replace(/[A-Z]+[0-9]*$/, "") + "/" + (String(ch.problem).match(/[A-Z]+[0-9]*$/) || [""])[0] : "https://acmp.ru/index.asp?main=task&id_task=" + ch.problem;
        const left = Math.max(0, Math.round((ch.at + 1800 - Date.now() / 1000) / 60));
        const checkBtn = el("button", { class: "btn sm", type: "button", text: "Тексеру" });
        checkBtn.addEventListener("click", async () => {
          checkBtn.disabled = true; msg.className = "msg"; msg.textContent = tr("Тексерілуде… (acmp-та 20 секундқа дейін)");
          try { await verifyCall(kind, "check"); me = await api.me(); toast(tr("Аккаунт расталды")); showSettings(); setTimeout(() => location.reload(), 20000); }
          catch (e) {
            checkBtn.disabled = false; msg.className = "msg err";
            // say exactly what counts: this account, this problem, after this time
            const t = new Date((ch.at - 60) * 1000), hm = String(t.getHours()).padStart(2, "0") + ":" + String(t.getMinutes()).padStart(2, "0");
            msg.textContent = e.code === "not_found"
              ? fillT(tr("Табылмады: {acc} аккаунтынан {task} есебіне {t}-ден кейінгі жіберілім керек. Басқа аккаунттан не басқа есепке жіберілгені есептелмейді."), { acc: name + " " + claim, task: (kind === "cf" ? "Codeforces " : "acmp №") + ch.problem, t: hm })
              : tr(VERIFY_ERR[e.code] || "Қате шықты, қайталаңыз.");
          }
        });
        box.append(el("ol", { class: "steps" },
          el("li", null, el("span", { text: tr("Есепті ашыңыз:") + " " }), el("a", { href: url, target: "_blank", rel: "noopener", text: (kind === "cf" ? "Codeforces " : "acmp №") + ch.problem })),
          el("li", { text: tr("Осы аккаунттан осы есепке кез келген шешім жіберіңіз: дұрыс болсын, қате болсын — бәрібір.") }),
          el("li", { text: tr("Мұнда «Тексеру» басыңыз. Қалған уақыт:") + " " + left + " " + tr("мин") })),
          el("div", { class: "set-row" }, checkBtn, startBtn));
      } else {
        box.append(el("p", { class: "set-st set-note", text: tr("Аккаунт сіздікі екенін растаңыз: берілген есепке осы аккаунттан кез келген шешім жібересіз. Бұл рейтингке әсер етпейді.") }), el("div", { class: "set-row" }, startBtn));
      }
      box.append(msg);
      return box;
    };
    const acmpMsg = el("p", { class: "msg" });
    const acmpSave = async v => {
      acmpMsg.className = "msg"; acmpMsg.textContent = tr("Сақталуда…");
      try { me = await rpc("dash_acmp_set", { a: v }); showSettings(); }
      catch (e) { acmpMsg.className = "msg err"; acmpMsg.textContent = tr(errText(e)); }
    };
    let acmpBox;
    if (!p.acmp_claim) {
      const acI = el("input", { type: "text", id: "setAcmp", autocomplete: "off", inputmode: "url", placeholder: "https://acmp.ru/index.asp?main=user&id=123456", "aria-label": "acmp.ru профилі" });
      const fm = el("form", { class: "set-row" }, acI, el("button", { class: "btn", type: "submit", text: "Қосу" }));
      fm.addEventListener("submit", e => {
        e.preventDefault();
        const raw = acI.value.trim(), ac = (raw.match(/id=(\d+)/) || raw.match(/^\s*(\d{1,9})\s*$/) || [])[1];
        if (!ac) { acmpMsg.className = "msg err"; acmpMsg.textContent = tr("acmp профилінің сілтемесін немесе id санын жазыңыз."); return; }
        acmpSave(ac);
      });
      acmpBox = el("div", { class: "acc" }, el("p", { class: "set-st set-note", text: tr("acmp.ru (міндетті емес): қоссаңыз, acmp-та шешкен есептеріңіз де күнделікті нормаға кіреді.") }), fm, acmpMsg);
    } else {
      acmpBox = el("div", { class: "set-row" }, el("button", { class: "btn sm ghost", type: "button", text: "acmp-ты өшіру", onclick: () => acmpSave(null) }), acmpMsg);
    }
    sec.append(...[row("cf"), row("acmp"), acmpBox].filter(Boolean));
    return sec;
  }
  function themeSection() {
    let cur = "auto"; try { cur = localStorage.getItem("expert-theme") || "auto"; } catch (e) {}
    const seg = el("div", { class: "seg", role: "group", "aria-label": "Көрініс" });
    [["auto", "Авто"], ["light", "Жарық"], ["dark", "Қараңғы"]].forEach(([v, label]) => {
      const b = el("button", { type: "button", "aria-pressed": String(v === cur), text: label });
      b.addEventListener("click", () => {
        try { if (v === "auto") localStorage.removeItem("expert-theme"); else localStorage.setItem("expert-theme", v); } catch (e) {}
        if (v === "auto") document.documentElement.removeAttribute("data-theme"); else document.documentElement.setAttribute("data-theme", v);
        seg.querySelectorAll("button").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
      });
      seg.append(b);
    });
    return el("section", { class: "set-sec" }, el("h3", { text: "Көрініс" }), seg, el("p", { class: "set-st set-note", text: "Авто — құрылғының баптауы бойынша." }));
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
    // password
    const p1 = el("input", { type: "password", autocomplete: "new-password", minlength: "8", placeholder: "Жаңа құпиясөз", "aria-label": "Жаңа құпиясөз" });
    const pMsg = el("p", { class: "msg" });
    const pForm = el("form", { class: "set-row" }, p1, el("button", { class: "btn", type: "submit", text: "Сақтау" }));
    pForm.addEventListener("submit", async e => {
      e.preventDefault();
      if (p1.value.length < 8) { pMsg.className = "msg err"; pMsg.textContent = tr("Құпиясөз кемінде 8 таңба болсын."); return; }
      pMsg.className = "msg"; pMsg.textContent = tr("Сақталуда…");
      const { error } = await sb.auth.updateUser({ password: p1.value });
      if (error) { pMsg.className = "msg err"; pMsg.textContent = tr(authErr(error.message)); return; }
      p1.value = ""; pMsg.className = "msg ok"; pMsg.textContent = tr("Құпиясөз сақталды: енді пошта мен құпиясөз арқылы кіре аласыз.");
    });
    const pwS = el("section", { class: "set-sec" }, el("h3", { text: "Құпиясөз" }),
      el("p", { class: "set-st set-note", text: "Құпиясөз қойсаңыз, кез келген құрылғыда, телефондағы қосымшада да пошта мен құпиясөз арқылы кіресіз." }), pForm, pMsg);
    // profile
    const prof = me.profile ? el("section", { class: "set-sec" }, el("h3", { text: "Профиль" }),
      el("p", { class: "set-st", text: "Codeforces: " + (me.profile.cf_claim || "") + (me.profile.acmp_claim ? " · acmp " + me.profile.acmp_claim : "") }),
      (() => { const pl = planFor(me.profile); return el("p", { class: "set-st", text: fillT(tr("Мақсат: {rank} {g}, {d} дейін · күніне {n} есеп, {h} сағ"), { rank: pl.rank, g: pl.goal, d: dmyS(pl.end), n: pl.daily, h: pl.hours }) }); })(),
      el("div", { class: "set-row" }, el("button", { class: "btn sm ghost", type: "button", text: "Профильді өзгерту", onclick: () => { close(); showProfileForm(false); } }))) : null;
    card.append(...[el("div", { class: "set-head" }, el("h2", { id: "setT", text: "Баптаулар" }), el("button", { class: "icon-btn", type: "button", title: "Жабу", onclick: close, html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' })),
      themeSection(), me.profile && !me.owner ? accountsSection() : null, gem, tgS, pwS, prof].filter(Boolean));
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
.acc { display: grid; gap: 8px; }
.guide { display: grid; gap: 8px; padding: 12px 14px; border-radius: 12px; background: var(--accent-soft); font-size: .8125rem; }
.guide b { font-weight: 600; }
.steps { margin: 0; padding-left: 20px; display: grid; gap: 4px; font-size: .8125rem; color: var(--ink); }
.steps a { color: var(--accent); font-weight: 600; }
.login-links { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px 16px; }
.linkbtn { border: 0; background: none; padding: 4px 0; color: var(--accent); font: inherit; font-size: .8125rem; font-weight: 600; cursor: pointer; }
.linkbtn:hover { text-decoration: underline; }
.msg.ok { color: var(--ok); }
.pf-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.pf-more { display: grid; gap: 14px; }
.pf-more[hidden] { display: none; }
.cf-st { margin-top: 6px; }
.cf-st:empty { display: none; }
.cf-st.ok { color: var(--ok); font-weight: 600; }
.cf-st.err { color: var(--bad); }
.cf-st.warn { color: var(--warn); }
.admin-card { width: min(760px, 100%); }
.au-list { display: grid; gap: 10px; }
.au { display: grid; gap: 8px; padding: 14px 16px; border-radius: 12px; background: var(--surface-2); box-shadow: inset 0 0 0 1px var(--line); }
.au-h { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; }
.au-h b { font-weight: 600; overflow-wrap: anywhere; }
.au-h small { font-size: .75rem; color: var(--muted); }
.au-goal { font-size: .875rem; }
.au-goal b { font-weight: 600; }
.au-warn { color: var(--warn); font-weight: 600; }
.au-stats { display: flex; flex-wrap: wrap; gap: 6px; }
.au-chip { display: inline-flex; align-items: center; height: 26px; padding: 0 9px; border-radius: 99px; font-size: .75rem; color: var(--muted); background: var(--surface); box-shadow: inset 0 0 0 1px var(--line); white-space: nowrap; }
.au-chip.ok { color: var(--ok); background: var(--ok-bg); box-shadow: none; }
.pf-plan { display: grid; gap: 4px; padding: 12px 14px; border-radius: 12px; background: var(--accent-soft); font-size: .8125rem; color: var(--ink); }
.pf-plan b { font-weight: 600; font-size: .875rem; }
.pf-plan.tight { background: var(--warn-bg); }
.pf-plan.unreal { background: var(--warn-bg); box-shadow: inset 0 0 0 1.5px var(--warn); }
.pf-plan .linkbtn { justify-self: start; }
#pfGoalDate { margin-top: 8px; }
@media (max-width: 460px) { .top-in .brand > :not(svg) { display: none; } #saveText { display: none; } .top-in .tools { gap: 6px; } .top-in .icon-btn { width: 30px; height: 30px; } #langSw button { padding: 0 6px; } }
"""

LOGOUT = """<button class="li" id="adminBtn" type="button" hidden><span class="li-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.4 3.2-5.5 6.5-5.5s5.9 2.1 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8"/><path d="M18.5 14.8c1.7.8 2.8 2.6 3 5.2"/></svg></span><span class="li-t"><b>Пайдаланушылар</b><small>Тіркелгендер: мақсаты, мерзімі, рейтингі, прогресі</small></span><span class="li-ar" aria-hidden="true">›</span></button>
        <button class="li" id="setBtn" type="button"><span class="li-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg></span><span class="li-t"><b>Аккаунт және баптаулар</b><small>Codeforces, acmp, Telegram, Gemini</small></span><span class="li-ar" aria-hidden="true">›</span></button>
        <button class="li danger" id="logoutBtn" type="button"><span class="li-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/></svg></span><span class="li-t"><b>Шығу</b></span></button>"""


def make(page):
    def rep(old, new, n=1):
        nonlocal page
        assert page.count(old) == n, (old[:80], page.count(old))
        page = page.replace(old, new)
    # data layer + AI + sign-in instead of the claude.ai connector
    a = page.index("  /*@@API-START@@*/"); b = page.index("  /*@@API-END@@*/")
    page = page[:a] + API + page[b:]
    rep("  // ---------- sign-in: email + password", USERS.replace("/*@@PLAN@@*/", PLAN_JS) + "  // ---------- sign-in: email + password")
    rep("""    let mcp = null;
    try { mcp = window.claude && typeof window.claude.use === "function" ? await window.claude.use("mcp") : null; } catch (e) { mcp = null; }
    if (!mcp) { cloudProblem("no_mcp"); return false; }
    cloud.mcp = mcp;""", """    const { data: ses } = await sb.auth.getSession();
    if (!ses.session) { showLogin(); return true; }
    const { data: who, error: werr } = await sb.auth.getUser();
    if (werr || !who || !who.user) { showLogin(); return true; }
    if (lsGet("expert-uid") !== who.user.id) { clearLocal(); lsSet("expert-uid", who.user.id); location.reload(); return true; }
    try { me = await api.me(); } catch (e) { cloudProblem((e && e.code) || "upstream_error", e && e.detail); return true; }
    $("adminBtn").hidden = !me.owner;
    if (!me.owner && !me.profile) { setSaveState("local", "Профильді толтырыңыз"); showProfileForm(true); return true; }
    if (me.profile) { lsSet("expert-profile", JSON.stringify(me.profile)); const was = START.getTime(); applyProfile(me.profile); if (START.getTime() !== was) renderAll(); }
    if (!me.owner && me.profile && !me.profile.cf_handle) lsSet("expert-open-settings", "1");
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
    rep('rate_limited: "Claude лимиті: біраз күтіп, қайталаңыз."', 'rate_limited: "ИИ лимиті таусылды: біраз күтіп, қайталаңыз.", no_key: "Gemini кілті қосылмаған: жоғарғы жақтағы ⚙ Баптаулар → Gemini API кілті.", bad_key: "Gemini кілті жарамсыз: ⚙ Баптауларда жаңа кілт қойыңыз.", busy: "Gemini қазір бос емес: Google серверлері жүктелген. Бір минуттан кейін қайталаңыз.", not_owner: "Бұл аккаунтқа рұқсат жоқ.", upstream_error: "ИИ уақытша жауап бермеді, қайталаңыз.", bad_request: "ИИ сұрауды қабылдамады, қайталаңыз."')
    rep('"Бір жауап ≈ 2–5 мың токен (Claude лимитіңізден)."', '"Gemini арқылы, күніне 200 сұрауға дейін."')
    # header: sign-out button; styles; document skeleton
    rep('<!--@@ACCOUNT@@-->', LOGOUT)
    rep('  $("syncBtn").addEventListener("click", async () => {', '  $("logoutBtn").addEventListener("click", signOut); $("setBtn").addEventListener("click", showSettings); $("adminBtn").addEventListener("click", showAdmin);\n  $("syncBtn").addEventListener("click", async () => {')
    rep("</style>\n\n<header", CSS + "</style>\n\n<header")
    # boot: the cached profile's dates before the first paint
    rep("""  renderAll();
  show(location.hash.slice(1));
  setSaveState("", "Жүктелуде…");""", """  applyProfile(lsProfile());
  renderAll();
  show(location.hash.slice(1));
  setSaveState("", "Жүктелуде…");""")
    return HEAD + page + "\n</body>\n</html>\n"
