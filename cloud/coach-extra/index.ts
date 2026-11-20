// Expert-ке жол — extra coach jobs (Supabase Edge Function "coach-extra")
//   POST /coach-extra?kind=virtual   header x-cron-secret   Tue/Fri: suggest a past Div. 3/4 round as a virtual contest
//   POST /coach-extra?kind=weekly    header x-cron-secret   Sun: weekly mistakes + contest speed summary
//   POST /coach-extra?kind=review    header x-cron-secret   daily 07:05: note repetition, redo problems, yesterday's upsolve
//   add &force=1 to run again the same day
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const almatyMs = () => Date.now() + 5 * 3600_000; // use getUTC* on this
const num = (x: unknown) => (typeof x === "number" && isFinite(x) ? x : Number(x) || 0);
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

async function getConfig(): Promise<Record<string, string>> {
  const { data, error } = await sb.from("config").select("key,value");
  if (error) throw error;
  return Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value]));
}
async function getDoc(id: string): Promise<any> {
  const { data, error } = await sb.from("docs").select("data").eq("id", id).maybeSingle();
  if (error) throw error;
  return data?.data ?? null;
}
async function putDoc(id: string, data: unknown) {
  const { error } = await sb.from("docs").upsert({ id, data, updated_at: new Date().toISOString() });
  if (error) throw error;
}
async function cf(method: string, params: Record<string, string | number>): Promise<any> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  let last = "";
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://codeforces.com/api/${method}?${qs}`, { headers: { "user-agent": "expert-coach/1.0" } });
    const j = await r.json().catch(() => null);
    if (j?.status === "OK") return j.result;
    last = j?.comment ?? `HTTP ${r.status}`;
    if (/limit/i.test(last) || r.status >= 500) { await sleep(2200); continue; }
    break;
  }
  throw new Error(`cf ${method}: ${last}`);
}
async function send(cfg: Record<string, string>, text: string, markup?: unknown) {
  if (!cfg.telegram_token || !cfg.chat_id) return { ok: false };
  const body: Record<string, unknown> = { chat_id: cfg.chat_id, text: text.slice(0, 3900), disable_web_page_preview: true };
  if (markup) body.reply_markup = markup;
  const r = await fetch(`https://api.telegram.org/bot${cfg.telegram_token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return await r.json().catch(() => ({ ok: false }));
}
const relevant = (name: string) => !/Kotlin/i.test(name) && !/\(Div\. 1\)/.test(name);
const fmtDur = (sec: number) => { const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return m ? `${h} сағ ${m} мин` : `${h} сағ`; };

// ---------- virtual contest suggestion ----------
async function runVirtual(force: boolean) {
  const cfg = await getConfig();
  const today = ymd(almatyMs());
  const vdoc = (await getDoc("virtual")) ?? { history: [] };
  if (!force && vdoc.pick?.date === today) return { skipped: "already suggested today" };
  const ext = (await getDoc("ext")) ?? {};
  const nowSec = Date.now() / 1000;
  const soon = (ext.contests?.list ?? []).find((c: any) => relevant(c.name) && c.start > nowSec && c.start - nowSec < 30 * 3600);
  if (soon && !force) return { skipped: `rated contest soon: ${soon.name}` };
  const handle = cfg.cf_handle;
  const rating = num(ext.cf?.rating);
  const list: any[] = await cf("contest.list", { gym: "false" });
  await sleep(2100);
  const subs: any[] = handle ? await cf("user.status", { handle, from: 1, count: 2000 }) : [];
  const done = new Set(subs.map((s) => s.problem?.contestId).filter(Boolean));
  const seen = new Set((vdoc.history ?? []).map(Number));
  const kinds = rating < 1400 ? /Div\. (3|4)\)/ : /Div\. 3\)|Educational/;
  const cand = list
    .filter((c) => c.phase === "FINISHED" && kinds.test(c.name) && !/Div\. 1/.test(c.name) && c.durationSeconds <= 9000 &&
      c.startTimeSeconds > nowSec - 2 * 365 * 86400 && !done.has(c.id) && !seen.has(c.id))
    .sort((a, b) => b.startTimeSeconds - a.startTimeSeconds);
  const c = cand[0];
  if (!c) return { skipped: "no candidate" };
  const text = [
    "🧪 Бүгін rated жарыс жоқ — виртуал жарыс күні!",
    `${c.name} · ${fmtDur(c.durationSeconds)}`,
    "",
    "Кешке 19:00-де нақты жарыстағыдай отырыңыз: таймер, телефонсыз, разборсыз. Виртуал рейтингке әсер етпейді, бірақ жылдамдықты шыңдайды — ал рейтингті жылдамдық шешеді.",
    "Межесі: A ≤ 10 мин, B ≤ 25 мин.",
    "Біткен соң дашбордтың «Жарыстар» бөлімінде осы жарысты таңдап, шешпеген есептерді тренерге талдатыңыз.",
    cfg.dashboard_url ? `Дашборд: ${cfg.dashboard_url}` : "",
  ].filter((x) => x !== undefined).join("\n");
  const kb = { inline_keyboard: [[{ text: "Виртуалды бастау ↗", url: `https://codeforces.com/contest/${c.id}/virtual` }], [{ text: "Жарыс беті ↗", url: `https://codeforces.com/contest/${c.id}` }]] };
  const res = await send(cfg, text, kb);
  await putDoc("virtual", { pick: { id: c.id, name: c.name, dur: c.durationSeconds, date: today }, history: [...(vdoc.history ?? []), c.id].slice(-80) });
  return { sent: !!res?.ok, contest: c.id };
}

// ---------- weekly mistakes + speed ----------
const FOCUS: [RegExp, string, string][] = [
  [/шекті/i, "implementation", "Шекті жағдайлар: код жазып болған соң n = 1, бәрі бірдей, ең үлкен мәндер тесттерін қолмен тексеріңіз."],
  [/шарт/i, "implementation", "Шартты екі рет оқыңыз, мысалдарды қағазда қолмен шығарыңыз, тек сосын код жазыңыз."],
  [/overflow/i, "math", "Көбейту немесе қосынды 2·10^9-дан асуы мүмкін болса — long long. Әр есепте шектеуге қарап тексеріңіз."],
  [/күрделі/i, "sortings", "Код жазбас бұрын шектеуге қараңыз: n ≤ 2·10^5 болса O(n log n) керек. Алдын ала есептеу (prefix, sort) ойлаңыз."],
  [/идея/i, "greedy", "Кіші мысалдарды қолмен шешіп, заңдылық іздеңіз. 25 минут ілгерілеу болмаса — бір кеңес оқып, қайта ойланыңыз."],
  [/іске асыру/i, "implementation", "Код жазбас бұрын алгоритмді 3–5 қадаммен қағазға жазыңыз; қайталанатын бөлікті функцияға шығарыңыз."],
];
function speedOf(subs: any[], fromSec: number) {
  const by: Record<string, { name?: string; probs: Record<string, { ac?: number; wa: number }> }> = {};
  for (const s of subs) {
    const t = s.author?.participantType;
    if ((t !== "CONTESTANT" && t !== "VIRTUAL" && t !== "OUT_OF_COMPETITION") || s.creationTimeSeconds < fromSec || !s.problem) continue;
    const c = String(s.problem.contestId), i = s.problem.index;
    const p = ((by[c] ??= { probs: {} }).probs[i] ??= { wa: 0 });
    const rel = num(s.relativeTimeSeconds);
    if (s.verdict === "OK") { if (p.ac === undefined || rel < p.ac) p.ac = rel; }
    else if (s.verdict && s.verdict !== "COMPILATION_ERROR" && s.verdict !== "TESTING") p.wa++;
  }
  return by;
}
async function runWeekly(force: boolean) {
  const cfg = await getConfig();
  const nowA = almatyMs(), today = ymd(nowA), from = ymd(nowA - 7 * DAY);
  const wdoc = (await getDoc("weekly_extra")) ?? {};
  if (!force && wdoc.last === today) return { skipped: "already sent today" };
  const reviews = (await getDoc("reviews")) ?? {};
  const ext = (await getDoc("ext")) ?? {};
  const solved = new Set(ext.cf?.solvedIds ?? []);
  const counts: Record<string, number> = {};
  let nAttempts = 0; const problems = new Set<string>();
  for (const [pid, r] of Object.entries<any>(reviews)) {
    for (const a of r?.attempts ?? []) {
      if (String(a.at ?? "").slice(0, 10) < from) continue;
      nAttempts++; problems.add(pid);
      const t = String(a.type ?? "басқа").toLowerCase().trim() || "басқа";
      counts[t] = (counts[t] ?? 0) + 1;
    }
  }
  const due = Object.entries<any>(reviews).filter(([pid, r]) => r?.redoAt && r.redoAt <= today && !solved.has(pid)).map(([pid]) => pid);
  // contest speed over the last 7 days (rated + virtual)
  let speedLines: string[] = [], avgA = 0, avgB = 0, nA = 0, nB = 0;
  if (cfg.cf_handle) {
    try {
      const subs: any[] = await cf("user.status", { handle: cfg.cf_handle, from: 1, count: 1000 });
      const by = speedOf(subs, Date.now() / 1000 - 7 * 86400);
      for (const [c, v] of Object.entries(by)) {
        const idx = Object.keys(v.probs).sort();
        const parts = idx.map((i) => { const p = v.probs[i]; return `${i} ${p.ac !== undefined ? Math.round(p.ac / 60) + "'" : "—"}${p.wa ? ` (${p.wa}✗)` : ""}`; });
        speedLines.push(`• ${c}: ${parts.join(" · ")}`);
        if (v.probs.A?.ac !== undefined) { avgA += v.probs.A.ac / 60; nA++; }
        if (v.probs.B?.ac !== undefined) { avgB += v.probs.B.ac / 60; nB++; }
      }
    } catch (e) { console.error(e); }
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const focus = top.length ? (FOCUS.find(([re]) => re.test(top[0][0])) ?? null) : null;
  const r = num(ext.cf?.rating), base = Math.max(800, Math.round(r / 100) * 100);
  const lines: string[] = ["🧠 Апталық қателер мен жылдамдық қорытындысы", ""];
  if (nAttempts) {
    lines.push(`Тренермен талдау: ${nAttempts} рет, ${problems.size} есеп.`);
    lines.push("Жиі қате: " + top.map(([t, n]) => `${t} ×${n}`).join(", "));
    if (focus) lines.push("", `🎯 Келесі аптаның фокусы: ${focus[2]}`, `Жаттығу: https://codeforces.com/problemset?tags=${encodeURIComponent(focus[1])},${base}-${base + 200}`);
  } else {
    lines.push("Бұл аптада тренермен талдау болмады. Әр жарыс пен виртуалдан кейін шешпеген 1–2 есепті «Жарыстар» бөлімінде тренерге жіберіңіз — қате тек талданғанда жөнделеді.");
  }
  lines.push("");
  if (speedLines.length) {
    lines.push("⏱ Жарыстағы жылдамдық (7 күн, минут · қате жіберіліс):", ...speedLines.slice(0, 6));
    const verdict: string[] = [];
    if (nA) verdict.push(`A орташа ${Math.round(avgA / nA)}' (межесі ≤ 10')`);
    if (nB) verdict.push(`B орташа ${Math.round(avgB / nB)}' (межесі ≤ 25')`);
    if (verdict.length) lines.push(verdict.join(" · "));
    if (nA && avgA / nA > 10) lines.push("A баяу: күн сайын 800 рейтингті 2 есепті таймермен 10 минутқа шешіп жаттығыңыз.");
  } else {
    lines.push("⏱ Бұл аптада жарыс та, виртуал да болмады. Рейтинг тек жарыста өседі: сейсенбі мен жұмадағы виртуал ұсыныстарын өткізіп алмаңыз.");
  }
  if (due.length) lines.push("", `↻ Қайта шығару керек (разборға қарамай): ${due.slice(0, 6).join(", ")}`);
  if (cfg.dashboard_url) lines.push("", `Дашборд: ${cfg.dashboard_url}`);
  const res = await send(cfg, lines.join("\n"));
  await putDoc("weekly_extra", { last: today, counts, nAttempts, due });
  return { sent: !!res?.ok };
}

// ---------- morning 5-minute review: spaced repetition of notes + redo problems + yesterday's upsolve ----------
const INTERVALS = [1, 3, 7, 14, 30, 60, 120]; // days until the next showing, by how many times a note was shown
const parseYmd = (s: string) => { const [y, m, d] = s.split("-").map(Number); return Date.UTC(y, m - 1, d); };
const addDaysYmd = (s: string, n: number) => ymd(parseYmd(s) + n * DAY);
const almatyDate = (sec: number) => ymd(sec * 1000 + 5 * 3600_000);
const shorten = (t: string, n: number) => { const s = String(t ?? "").replace(/```[a-z+]*\n?/gi, "").replace(/\n{3,}/g, "\n\n").trim(); return s.length > n ? s.slice(0, n).replace(/\s+\S*$/, "") + " …" : s; };
async function runReview(force: boolean) {
  const cfg = await getConfig();
  const nowA = almatyMs(), today = ymd(nowA), yday = ymd(nowA - DAY);
  const rs = (await getDoc("review_state")) ?? { notes: {} };
  rs.notes = rs.notes ?? {};
  if (!force && rs.last === today) return { skipped: "already sent today" };
  const notes = (await getDoc("notes")) ?? {};
  const reviews = (await getDoc("reviews")) ?? {};
  const ext = (await getDoc("ext")) ?? {};
  const state = (await getDoc("state")) ?? {};
  const solved = new Set(ext.cf?.solvedIds ?? []);

  // 1) the most overdue note
  let pick: [string, any, any] | null = null, best = -1;
  for (const [id, n] of Object.entries<any>(notes)) {
    if (!n?.title) continue;
    const st = rs.notes[id] ?? { c: 0, last: n.at || today };
    const due = addDaysYmd(st.last || today, INTERVALS[Math.min(st.c, INTERVALS.length - 1)]);
    const over = Math.round((parseYmd(today) - parseYmd(due)) / DAY);
    if (over >= 0 && over > best) { best = over; pick = [id, n, st]; }
  }
  // 2) redo problems that are due
  const redo = Object.entries<any>(reviews).filter(([pid, r]) => r?.redoAt && r.redoAt <= today && !solved.has(pid)).slice(0, 4);
  // 3) yesterday's contests / virtuals: what is left to upsolve
  const upsolve: string[] = [];
  if (cfg.cf_handle) {
    try {
      const subs: any[] = await cf("user.status", { handle: cfg.cf_handle, from: 1, count: 300 });
      const by: Record<string, { ok: Set<string>; bad: Record<string, string> }> = {};
      for (const s of subs) {
        const t = s.author?.participantType;
        if ((t !== "CONTESTANT" && t !== "VIRTUAL" && t !== "OUT_OF_COMPETITION") || !s.problem || almatyDate(s.creationTimeSeconds) !== yday) continue;
        const c = String(s.problem.contestId), i = s.problem.index;
        const C = (by[c] ??= { ok: new Set(), bad: {} });
        if (s.verdict === "OK") C.ok.add(i);
        else if (s.verdict && s.verdict !== "COMPILATION_ERROR" && s.verdict !== "TESTING") C.bad[i] = s.verdict === "WRONG_ANSWER" ? `WA ${(s.passedTestCount ?? 0) + 1}` : s.verdict === "TIME_LIMIT_EXCEEDED" ? "TL" : s.verdict === "RUNTIME_ERROR" ? "RE" : "✗";
      }
      const names: Record<string, string> = {};
      for (const r of state.ratings ?? []) if (r.contestId) names[String(r.contestId)] = r.name;
      for (const [c, C] of Object.entries(by)) {
        const left = Object.keys(C.bad).filter((i) => !C.ok.has(i) && !solved.has(c + i)).sort();
        const maxOk = [...C.ok].sort().pop();
        if (maxOk) { const nxt = String.fromCharCode(maxOk.charCodeAt(0) + 1); if (!C.ok.has(nxt) && !left.includes(nxt) && !solved.has(c + nxt)) left.push(nxt); }
        if (!left.length) continue;
        upsolve.push(`🏁 ${names[c] ?? "Жарыс " + c}: шешілген ${[...C.ok].sort().join(", ") || "—"}. Upsolve: ` +
          left.map((i) => `${i}${C.bad[i] ? ` (${C.bad[i]})` : ""} https://codeforces.com/contest/${c}/problem/${i}`).join(" · "));
      }
    } catch (e) { console.error(e); }
  }
  if (!pick && !redo.length && !upsolve.length) { rs.last = today; await putDoc("review_state", rs); return { skipped: "nothing to review" }; }

  const lines: string[] = ["🔁 Таңғы 5 минут: қайталау", ""];
  if (upsolve.length) {
    lines.push(...upsolve, "Кешегі жарыстың шешілмеген есептері — бүгінгі ең пайдалы жұмыс. Дашбордтағы «Жарыстар» бөлімінде жарысты таңдап, «Талдау» батырмасын басыңыз.", "");
  }
  if (pick) {
    const [id, n, st] = pick;
    lines.push(`📒 Жадынамадан: «${n.title}»${n.topic ? ` · ${n.topic}` : ""}`, shorten(n.body, 700), `(${st.c + 1}-рет қайталау. Есіңізде ме? Есте болмаса, дашбордтағы «Жадынама» бөлімін ашыңыз.)`, "");
    rs.notes[id] = { c: st.c + 1, last: today };
  }
  if (redo.length) {
    lines.push("↻ Бүгін разборға қарамай қайта шығаратын есептер:", ...redo.map(([pid, r]) => `• ${pid}${r.name ? " " + r.name : ""} — https://codeforces.com/contest/${pid.replace(/[A-Z]\d*$/, "")}/problem/${pid.match(/[A-Z]\d*$/)?.[0] ?? ""}`), "");
  }
  if (cfg.dashboard_url) lines.push(`Дашборд: ${cfg.dashboard_url}`);
  const res = await send(cfg, lines.join("\n").replace(/\n{3,}/g, "\n\n"));
  rs.last = today;
  await putDoc("review_state", rs);
  return { sent: !!res?.ok, note: pick?.[0] ?? null, redo: redo.length, upsolve: upsolve.length };
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  try {
    if (req.method !== "POST") return json({ ok: true });
    const cfg = await getConfig();
    if (!cfg.cron_secret || req.headers.get("x-cron-secret") !== cfg.cron_secret) return json({ error: "forbidden" }, 403);
    const kind = url.searchParams.get("kind"), force = url.searchParams.get("force") === "1";
    if (kind === "virtual") return json(await runVirtual(force));
    if (kind === "weekly") return json(await runWeekly(force));
    if (kind === "review") return json(await runReview(force));
    return json({ error: "bad kind" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String(e).slice(0, 300) }, 500);
  }
});
