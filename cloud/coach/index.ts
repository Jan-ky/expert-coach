// Expert-ке жол — cloud coach (Supabase Edge Function)
// Routes (all POST unless noted):
//   /coach/cron?kind=morning|midday|evening|weekly|sync   header x-cron-secret
//   /coach/telegram                                   Telegram webhook (header X-Telegram-Bot-Api-Secret-Token)
//   /coach/setup                                      header x-setup-key, body {token, chat_id}
//   GET /coach/health
import { createClient } from "jsr:@supabase/supabase-js@2";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type Ext, type Contest, syncCF, syncAcmp, syncContests, parseAcmpId,
  fmtStart, fmtDur, relevantContest,
} from "./ext.ts";
import { syncPractice, stageOf, stageLabel, STAGES } from "./practice.ts";
import { planFor } from "./plan.ts";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const DAY = 86_400_000;

type Kind = "morning" | "midday" | "evening" | "weekly";
type Log = { h?: number; ha?: number; s?: number; n?: string; r?: boolean[]; cf?: number; acmp?: number };
type State = {
  weeks: Record<string, number>;
  notes: Record<string, string>;
  ratings: { date: string; rating: number; name?: string }[];
  log: Record<string, Log>;
  icpc: Record<string, number>;
  words: Record<string, number>;
  v: number;
};
type Plan = {
  updated?: string;
  reason?: string;
  schedule?: Record<string, number[]>;
  perWeek?: Record<string, number>;
  targetLine?: [string, number][];
};

const DEFAULT_LINE: [string, number][] = [
  ["2026-11-15", 358], ["2027-01-03", 900], ["2027-03-07", 1200],
  ["2027-05-09", 1400], ["2027-07-04", 1500], ["2027-08-29", 1600],
];
const CHECKPOINTS = ["2027-01-03", "2027-03-07", "2027-05-09", "2027-07-04"];

// ---------- whose data: the owner (docs/config, the original setup) or a registered user (user_docs/profiles) ----------
// Every run happens inside als.run(tenant, ...), so storage, config, dates and messages follow that person.
type Tenant = { uid: string | null; start: number; end: number; line: [string, number][]; checkpoints: string[]; goal: number; rank: string; daily: number; perWeek: number; hours: number; profile?: any };
const OWNER_T: Tenant = { uid: null, start: Date.UTC(2026, 10, 16), end: Date.UTC(2027, 7, 29), line: DEFAULT_LINE, checkpoints: CHECKPOINTS, goal: 1600, rank: "Expert", daily: 6, perWeek: 36, hours: 3 };
const als = new AsyncLocalStorage<Tenant>();
const T = () => als.getStore() ?? OWNER_T;
const START_ = () => T().start, END_ = () => T().end;
// the person's goal: the number, "rank (number)" and the rank with the dative ending (Kazakh dative: Pupil-ге, Master-ге, Expert-ке, Specialist-ке)
const G = () => T().goal, GN = () => `${T().rank} (${T().goal})`, H = () => T().hours;
const toG = () => T().rank + (/(Pupil|Master)$/.test(T().rank) ? "-ге" : "-ке");
const totalDays = () => Math.round((END_() - START_()) / DAY) + 1;
const MON_KK = ["қаңтар", "ақпан", "наурыз", "сәуір", "мамыр", "маусым", "шілде", "тамыз", "қыркүйек", "қазан", "қараша", "желтоқсан"];
const dateKk = (ms: number) => { const d = new Date(ms); return `${d.getUTCDate()} ${MON_KK[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const dmy = (ms: number) => { const d = new Date(ms); return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`; };
// a registered user's own plan: their goal, their deadline (or an estimated one) and their hours (plan.ts, shared with the site)
function userTenant(p: any): Tenant {
  const pl = planFor(p);
  return { uid: String(p.uid), start: pl.start, end: pl.end, line: pl.line as [string, number][], checkpoints: pl.checkpoints,
    goal: pl.goal, rank: pl.rank, daily: pl.daily, perWeek: pl.perWeek, hours: pl.hours, profile: p };
}
async function tenantFor(uid: string): Promise<Tenant | null> {
  const { data } = await sb.from("profiles").select("*").eq("uid", uid).maybeSingle();
  return data ? userTenant(data) : null;
}
// run fn for every registered user (sequentially, isolated errors, within the function's time budget)
async function forUsers(fn: () => Promise<any>, filter: (p: any) => boolean, t0: number) {
  const { data } = await sb.from("profiles").select("*").order("created_at");
  const out: Record<string, unknown> = {};
  for (const p of data ?? []) {
    if (!filter(p)) continue;
    if (Date.now() - t0 > 100_000) { out[p.uid] = "skipped: time"; continue; }
    try { out[p.uid] = await als.run(userTenant(p), fn); } catch (e) { out[p.uid] = { error: String(e).slice(0, 200) }; console.error("user", p.uid, e); }
  }
  return out;
}
// the day's three steps: the first two are checked automatically from Codeforces, the third by the student
const STEPS = ["Бүгінгі есептер", "Upsolve", "Талдау және жадынама"];
// the student's own schedule (doc "schedule", edited on the dashboard): week["1".."7"] (Monday = 1) and dates["YYYY-MM-DD"]
type Block = { id: string; s: string; e: string; k: string; n?: string };
const SK: Record<string, string> = { problems: "📋 Есептер", contest: "🏁 Жарыс", virtual: "🎯 Виртуал раунд", upsolve: "🔁 Upsolve", theory: "📘 Теория", team: "👥 ICPC команда", rest: "🧘 Демалыс" };
const blocksToday = (sc: any, now: { ms: number; dow: number }): Block[] =>
  [...(sc?.week?.[String((now.dow + 6) % 7 + 1)] ?? []), ...(sc?.dates?.[ymd(now.ms)] ?? [])]
    .filter((b: any) => b && /^\d\d:\d\d$/.test(String(b.s ?? ""))).sort((a: Block, b: Block) => a.s.localeCompare(b.s));
const schedLine = (L: Block[]) => L.filter((b) => b.k !== "rest").map((b) => `${b.s}–${b.e} ${SK[b.k] ?? SK.problems}`).join(" · ");
const KIND_KK: Record<Kind, string> = { morning: "таңғы", midday: "түскі", evening: "кешкі", weekly: "апталық" };
const MOTIVATION = [
  "Expert — бір күндік ерлік емес, 287 күндік әдет. Бүгінгі 3 сағат — сол әдеттің бір кірпіші.",
  "Рейтинг жарыста емес, жарыстардың арасындағы күндері өседі. Бүгін — сондай күн.",
  "Шыға алмаған есеп — жеңіліс емес, ертеңгі шешімнің дайындығы. Upsolve-ты ұмытпа.",
  "1600-ге жеткендердің бәрі бір кезде төмен рейтингтен бастаған. Айырмашылық — олардың тоқтамағанында.",
  "Бүгін бірнеше есеп, ертең тағы бірнеше. Тамызға дейін мыңнан астам есеп — Expert-тің бағасы осы.",
  "Мотивация келмесе, жүйе жұмыс істейді: таймерді 25 минутқа қой да, бірінші есепті аш.",
  "Әр редакционал — біреудің бірнеше сағаттық ойы. Оны оқып, өзің жазсаң, ол сенікі болады.",
  "Codeforces-тегі көк түс (Expert) — жазға дейінгі мақсат. Бүгінгі есептер — сол түске бір қадам.",
  "Қиын тақырып деген жоқ, әлі үйренілмеген тақырып бар.",
  "Бір күнді өткізіп алу — қате емес. Екі күн қатарынан — әдеттің басы. Бүгін тізбекті сақта.",
  "Жылдам шешу тәжірибеден келеді, тәжірибе есептен келеді. Санау жалғасып жатыр.",
  "ICPC залында отырғаныңды елестет: N, A, D, J есептерін алғашқы сағатта бітіресің. Ол күн бүгінгі жаттығудан басталады.",
  "Шаршасаң — демал, бірақ тоқтама. Жоспарда буфер апта бар, бас тартуға орын жоқ.",
  "Рейтинг түссе де, деңгей түспейді. Деңгейің шығарған әр есеппен бірге өседі.",
  "Бүгінгі мақсат кішкентай: келесі есепті аш. Қалғаны соның артынан келеді.",
  "Upsolve — жарыстың екінші жартысы. Шешпеген есеп ертеңгі жарыста қайта кездеседі.",
  "Expert болу — қабілеттен бұрын тұрақтылық. Тұрақтылық — күн сайынғы 3 сағат.",
  "Шешімді көшірме, түсін. Түсінгенді қайта жаз. Ұмытпау үшін 2 күннен кейін қайтала.",
  "Мақсат өзгермейді: 29 тамыз 2027, рейтинг 1600. Өзгеретін жалғыз нәрсе — оған баратын жолың.",
  "Бүгін өзіңе бір сұрақ қой: қай тақырыпта ең әлсізбін? Сол тақырыптан бір есеп шығар.",
  "Әр Wrong Answer — шекті жағдайларды тексеруді үйрететін мұғалім.",
  "Кешегіден сәл көп жаса. Тамызда сол «сәл көптердің» қосындысы Expert болады.",
  "Жарыс — емтихан емес, жаттығу. Әр раундтан кейін бір жаңа идея алып шық.",
  "Ұзақ жолдың ортасы ең қиын. Сол кезде есіңе ал: бұл жолды өзің таңдадың.",
];

// ---------- helpers ----------
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const parseYmd = (s: string) => { const [y, m, d] = s.split("-").map(Number); return Date.UTC(y, m - 1, d); };
const pUrl = (id: string) => { const m = id.match(/^(\d+)(.+)$/); return m ? `https://codeforces.com/problemset/problem/${m[1]}/${m[2]}` : "https://codeforces.com/problemset"; };
const num = (x: unknown) => (typeof x === "number" && isFinite(x) ? x : Number(x) || 0);
// problems solved on a day: the larger of the manual count and the automatic Codeforces + acmp count
const solvedOf = (L?: Log | null) => (!L ? 0 : Math.max(num(L.s), num(L.cf) + num(L.acmp)));
const autoOf = (L?: Log | null) => (!L ? "" : (num(L.cf) || num(L.acmp)) ? ` (CF ${num(L.cf)}${num(L.acmp) ? `, acmp ${num(L.acmp)}` : ""})` : "");
// hours worked on a day: the student's own value if set, otherwise the estimate from Codeforces submission times
const hoursOf = (L?: Log | null) => (!L ? 0 : typeof L.h === "number" ? num(L.h) : num(L.ha));
const hoursTag = (L?: Log | null) => (L && typeof L.h !== "number" && num(L.ha) > 0 ? " (авто)" : "");

function nowAlmaty() {
  const d = new Date(Date.now() + 5 * 3600_000);
  return {
    ms: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
    hh: d.getUTCHours(), mm: d.getUTCMinutes(), dow: d.getUTCDay(), // 0 = Sunday
  };
}
type Now = ReturnType<typeof nowAlmaty>;

function normalize(o: unknown): State {
  const s: State = { weeks: {}, notes: {}, ratings: [], log: {}, icpc: {}, words: {}, v: 1 };
  if (!o || typeof o !== "object") return s;
  const x = o as Record<string, unknown>;
  for (const k of ["weeks", "notes", "log", "icpc", "words"] as const) {
    if (x[k] && typeof x[k] === "object" && !Array.isArray(x[k])) (s as any)[k] = x[k];
  }
  if (Array.isArray(x.ratings)) s.ratings = (x.ratings as any[]).filter((r) => r && typeof r.rating === "number" && typeof r.date === "string");
  return s;
}

async function getDoc(id: string): Promise<any> {
  const t = T();
  const { data, error } = t.uid
    ? await sb.from("user_docs").select("data").eq("uid", t.uid).eq("id", id).maybeSingle()
    : await sb.from("docs").select("data").eq("id", id).maybeSingle();
  if (error) throw error;
  return data?.data ?? null;
}
async function putDoc(id: string, data: unknown) {
  const t = T(), at = new Date().toISOString();
  const { error } = t.uid
    ? await sb.from("user_docs").upsert({ uid: t.uid, id, data, updated_at: at })
    : await sb.from("docs").upsert({ id, data, updated_at: at });
  if (error) throw error;
}
async function patchState(path: string[], value: unknown): Promise<State> {
  const t = T(), v = value === undefined ? null : value;
  const { data, error } = t.uid ? await sb.rpc("patch_user_state", { u: t.uid, p: path, v }) : await sb.rpc("patch_state", { p: path, v });
  if (error) throw error;
  return normalize(data);
}
// acmp for a user: their own profile id, the request id kept in their ext (the owner's path reads config)
const acmpRpc = (ext: any) => async (name: string) => {
  if (!T().uid) return rpc(name);
  if (name === "acmp_request") { const { data } = await sb.rpc("acmp_request_id", { aid: T().profile?.acmp_id ?? null }); ext.acmpRid = data; return data; }
  if (name === "acmp_parse") { if (!ext.acmpRid) return null; const { data } = await sb.rpc("acmp_parse_rid", { rid: ext.acmpRid }); return data; }
  return null;
};
async function rpc(name: string): Promise<any> {
  const { data, error } = await sb.rpc(name);
  if (error) throw error;
  return data;
}
async function getConfig(): Promise<Record<string, string>> {
  const { data, error } = await sb.from("config").select("key,value");
  if (error) throw error;
  const cfg: Record<string, string> = Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value]));
  const t = T();
  if (t.uid) {
    const p = t.profile ?? {};
    cfg.chat_id = p.tg_chat_id ? String(p.tg_chat_id) : "";
    cfg.cf_handle = p.cf_handle ?? ""; cfg.acmp_id = p.acmp_id ?? "";
    cfg.dashboard_url = cfg.web_url ?? cfg.dashboard_url ?? "";
  }
  return cfg;
}
async function setConfig(key: string, value: string) {
  const t = T();
  if (t.uid) {
    if (key !== "acmp_id" && key !== "chat_id") return; // registered users never touch global settings
    const col: Record<string, unknown> = key === "acmp_id" ? { acmp_id: value } : { tg_chat_id: Number(value) };
    const { error } = await sb.from("profiles").update({ ...col, updated_at: new Date().toISOString() }).eq("uid", t.uid);
    if (error) throw error;
    Object.assign(t.profile ?? {}, col);
    return;
  }
  const { error } = await sb.from("config").upsert({ key, value });
  if (error) throw error;
}
async function tg(cfg: Record<string, string>, method: string, body: Record<string, unknown>) {
  if (!cfg.telegram_token) return { ok: false, description: "no token" };
  const r = await fetch(`https://api.telegram.org/bot${cfg.telegram_token}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return await r.json().catch(() => ({ ok: false }));
}
async function send(cfg: Record<string, string>, text: string, markup?: unknown) {
  const chat = cfg.chat_id;
  if (!chat) return { ok: false };
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += 3900) parts.push(text.slice(i, i + 3900));
  let last: any = { ok: true };
  for (let i = 0; i < parts.length; i++) {
    const body: Record<string, unknown> = { chat_id: chat, text: parts[i], disable_web_page_preview: true };
    if (markup && i === parts.length - 1) body.reply_markup = markup;
    last = await tg(cfg, "sendMessage", body);
  }
  return last;
}

// ---------- keyboards ----------
// The commands live in Telegram's Menu button (setMyCommands); replies remove the old keyboard under the input.
const MAIN_KB = { remove_keyboard: true };
const BUTTONS: Record<string, string> = {
  "⏱ Сағат": "/hours", "➕ Есеп": "/plus", "☑️ Чек-тізім": "/check",
  "📋 Бүгін": "/today", "📊 Статус": "/status", "🔁 Upsolve": "/upsolve",
  "🏁 Жарыстар": "/contests", "🪜 Деңгей": "/plan", "👤 CF / acmp": "/cf",
  // buttons of the old keyboard, still on some phones until it is removed
  "📘 Тақырып": "/today", "🗓 Жоспар": "/plan",
};
const rows = <T,>(a: T[], n: number) => { const out: T[][] = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };
const hoursKb = () => ({
  inline_keyboard: [
    ...rows([0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5].map((h) => ({ text: `${h} сағ`, callback_data: `h:${h}` })), 3),
    [{ text: "🤖 Авто-бағалауға қайтару", callback_data: "h:auto" }],
  ],
});
const plusKb = () => ({ inline_keyboard: [[1, 2, 3, 5].map((n) => ({ text: `+${n}`, callback_data: `s:${n}` })), [{ text: "↩️ Бүгінгі қолмен жазылғанды нөлдеу", callback_data: "s:0" }]] });
const checkKb = (st: boolean[]) => ({
  inline_keyboard: [
    [{ text: `${st[0] ? "✅" : "⬜"} 1. ${STEPS[0]} · өзі белгіленеді`, callback_data: "noop" }],
    [{ text: `${st[1] ? "✅" : "⬜"} 2. ${STEPS[1]} · өзі белгіленеді`, callback_data: "noop" }],
    [{ text: `${st[2] ? "✅" : "⬜"} 3. ${STEPS[2]}`, callback_data: "r:2" }],
  ],
});
const quickKb = () => ({
  inline_keyboard: [
    [{ text: "🔁 Upsolve", callback_data: "x:upsolve" }, { text: "☑️ Чек-тізім", callback_data: "r:menu" }],
    [{ text: "⏱ Сағатты түзету", callback_data: "h:menu" }, { text: "➕ Есеп қосу", callback_data: "s:menu" }],
  ],
});
type Reply = { text: string; kb?: unknown };
const hoursPrompt = (L?: Log | null) =>
  "⏱ Бүгін неше сағат жұмыс істедіңіз?\n" +
  (num(L?.ha) > 0
    ? `🤖 Codeforces бойынша авто-баға: ${num(L?.ha)} сағ${typeof L?.h === "number" ? ` (қазір қолмен: ${L?.h} сағ)` : ""}. Дұрыс болса, ештеңе баспаңыз.`
    : "Codeforces-те бүгін шешім жоқ, сондықтан авто-баға жоқ — теория/upsolve уақытын осы жерде белгілеңіз.");
const validLine = (l: unknown): l is [string, number][] =>
  Array.isArray(l) && l.length > 1 && l.every((p) => Array.isArray(p) && typeof p[0] === "string" && typeof p[1] === "number");
function interp(line: [string, number][], ms: number) {
  const pts = line.map(([d, v]) => [parseYmd(d), v] as [number, number]);
  if (ms <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (ms <= pts[i][0]) {
      const [a, va] = pts[i - 1], [b, vb] = pts[i];
      return Math.round(va + (vb - va) * (ms - a) / (b - a));
    }
  }
  return pts[pts.length - 1][1];
}

// ---------- metrics ----------
function metrics(state: State, plan: Plan | null, now: Now, ext?: Ext | null) {
  const dayNo = Math.floor((now.ms - START_()) / DAY) + 1;
  const cal = dayNo < 1 ? 0 : Math.min(41, Math.floor((dayNo - 1) / 7) + 1);
  const c = Math.max(1, cal);
  const weekStart = START_() + (c - 1) * 7 * DAY;
  let weekS = 0, weekH = 0, weekDays = 0;
  for (let i = 0; i < 7; i++) {
    const L = state.log[ymd(weekStart + i * DAY)];
    if (L) { weekS += solvedOf(L); weekH += hoursOf(L); if (hoursOf(L) > 0 || solvedOf(L) > 0) weekDays++; }
  }
  const ratings = [...state.ratings].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const cfRating = ext?.cf?.lastSync && num(ext.cf.rating) > 0 ? num(ext.cf.rating) : null;
  const rating = cfRating ?? (ratings.length ? ratings[ratings.length - 1].rating : null);
  const line = validLine(plan?.targetLine) ? plan!.targetLine! : T().line;
  const target = interp(line, now.ms);
  // on track = the rating against today's checkpoint on the line to 1600
  const delta = rating === null ? 0 : rating - target;
  const status = rating === null || cal <= 1 ? "on" : delta < -75 ? "behind" : delta > 75 ? "ahead" : "on";
  const today: Log = state.log[ymd(now.ms)] ?? {};
  const yesterday: Log | null = state.log[ymd(now.ms - DAY)] ?? null;
  const has = (x: number) => { const L = state.log[ymd(x)]; return !!L && (hoursOf(L) > 0 || solvedOf(L) > 0); };
  let streak = 0; let d = now.ms; if (!has(d)) d -= DAY; while (has(d)) { streak++; d -= DAY; }
  let missed = 0; d = now.ms - DAY; while (d >= START_() && !has(d) && missed < 60) { missed++; d -= DAY; }
  const daysLeft = Math.max(0, Math.round((END_() - now.ms) / DAY));
  const solved = new Set(ext?.cf?.solvedIds ?? []);
  const day = ext?.daily?.date === ymd(now.ms) ? ext.daily.items ?? [] : [];
  const ups = ext?.upsolve?.items ?? [];
  return {
    dayNo, cal, c, perWeek: T().perWeek, weekStart, weekS, weekH, weekDays, delta, status,
    rating, ratings, target, today, yesterday, streak, missed, daysLeft, dailyTarget: T().daily,
    s: solvedOf(today), stage: stageOf(rating), solved, day, dayOk: day.filter((p) => solved.has(p.id)).length,
    ups, upLeft: ups.filter((p) => !p.ok), upToday: ups.filter((p) => p.ok).length,
  };
}
type M = ReturnType<typeof metrics>;

const motivation = (m: M, k: number) => {
  // the owner's lines name his dates; for other users drop the date-specific ones and fix the day count
  const pool = T().uid ? MOTIVATION.filter((x) => !/тамыз|Тамыз|жазға/.test(x) && (G() === 1600 || !/Expert|көк түс|1600/.test(x))) : MOTIVATION;
  const line = pool[((Math.max(0, m.dayNo) * 7) + k) % pool.length].replace("287 күндік", `${totalDays()} күндік`);
  return T().uid ? line.replace(/3 сағат/g, `${H()} сағат`) : line;
};
const statusLine = (m: M) =>
  m.status === "behind" ? `⚠️ Рейтинг бүгінгі межеден ${Math.abs(m.delta)} ұпай төмен. Жарыстарға қатысып, әрқайсысынан кейін upsolve жасаңыз.`
  : m.status === "ahead" ? `🚀 Рейтинг бүгінгі межеден ${m.delta} ұпай жоғары — қарқынды сақтаңыз.`
  : "✅ Жоспар бойынша келе жатырсыз.";
const levelLine = (m: M) => `🪜 ${m.stage.n}-деңгей: ${stageLabel(m.stage.slots)}`;
// the day's steps: [today's problems, upsolve, review + notes]
const steps = (m: M) => [m.s >= m.dailyTarget || (m.day.length > 0 && m.dayOk >= m.day.length), m.upToday > 0 || !m.upLeft.length, !!m.today.r?.[2]];
const ratingLine = (m: M) => m.rating === null ? "Рейтинг: әлі енгізілмеген (/rating 900)" : `Рейтинг: ${m.rating} · қазіргі межесі ≈ ${m.target} · мақсат ${G()}`;

const probLine = (p: { id: string; name: string; rating: number | null }) => `${p.id} «${p.name}»${p.rating ? ` (${p.rating})` : ""} ${pUrl(p.id)}`;
function todayTasks(m: M): string[] {
  const tasks = [
    m.day.length
      ? `Бүгінгі ${m.day.length} есеп (${m.stage.n}-деңгей), әрқайсысы бөлек раундтан:\n` +
        m.day.map((p) => `   ${m.solved.has(p.id) ? "✅" : "•"} Div ${p.div} · ${p.idx} — ${probLine(p)}`).join("\n")
      : "Бүгінгі есептер тізімі дайындалып жатыр — дашбордтан не 📋 Бүгін батырмасынан қараңыз.",
    m.upLeft.length
      ? `Upsolve: ${m.upLeft.length} есеп күтіп тұр. Алдымен: ${probLine(m.upLeft[0])} (${m.upLeft[0].contest})`
      : "Upsolve: бос. Жарысқа не виртуалға қатысқан соң, шешпеген есептер осында өзі түседі.",
    "Кешке: шешпеген есептің идеясын жадынамаға не разборға жазыңыз (дашборд → Көмекші / Жарыстар).",
  ];
  return tasks;
}

// ---------- messages ----------
function contestsDigest(ext: Ext | null, hours: number): string[] {
  const nowSec = Date.now() / 1000;
  return (ext?.contests?.list ?? [])
    .filter((c) => relevantContest(c.name) && c.start > nowSec && c.start - nowSec <= hours * 3600)
    .map((c) => `• ${c.name} — ${fmtStart(c.start)} (${fmtDur(c.dur)}) https://codeforces.com/contests/${c.id}`);
}

function morningMsg(m: M, now: Now, dash: string, ext: Ext | null = null, sched = ""): [string, string[]] {
  if (m.dayNo < 1) {
    const msg = `☀️ Қайырлы таң! Жоспар ${dateKk(START_())} күні басталады. Мақсат: ${dmy(END_())} дейін Codeforces ${GN()}.\nБүгін дайындал: компилятор, Codeforces (RU), ICPC N есебінің коды.\nДашборд: ${dash}`;
    return [msg, ["C++ ортасын тексеру", "Codeforces тілін RU ету", "ICPC N есебінің кодын табу"]];
  }
  const y = m.yesterday;
  const yh = hoursOf(y);
  const yLine = !y || (yh === 0 && solvedOf(y) === 0)
    ? `кеше ештеңе жазылмаған. Жоспар күн сайынғы ${H()} сағатпен ғана жұмыс істейді — бүгін соның орнын толтырыңыз.`
    : `кеше ${yh} сағат${hoursTag(y)}, ${solvedOf(y)} есеп${autoOf(y)}${yh >= H() ? " 👍" : ` (мақсат — ${H()} сағат)`}.`;
  const tasks = todayTasks(m);
  const digest = contestsDigest(ext, 36);
  const extra = now.dow === 6 ? "\n🏁 Бүгін 17:00-де AtCoder Beginner Contest — қатысыңыз." : now.dow === 0 ? "\n🧘 Бүгін жеңіл күн: upsolve және апта қорытындысы." : "";
  const virt = now.dow === 1 && ext?.virtual ? [`🎯 Осы аптаның виртуал раунды (2 сағат, нақты жарыстағыдай): ${ext.virtual.name}\nhttps://codeforces.com/contest/${ext.virtual.cid}/virtual`] : [];
  const msg = [
    `☀️ Қайырлы таң! ${m.dayNo}-күн / ${totalDays()} · ${toG()} ${m.daysLeft} күн қалды.`,
    `Нәтиже: ${yLine}`,
    `${levelLine(m)} · аптада ${m.weekS}/${m.perWeek} есеп.`,
    ...(sched ? [`🗓 Бүгінгі кесте: ${sched}`] : []),
    "",
    "Бүгінгі тапсырмалар:",
    ...tasks.map((t, i) => `${i + 1}) ${t}`),
    ...(virt.length ? ["", ...virt] : []),
    ...(digest.length ? ["", "🏁 Жақын жарыстар:", ...digest] : []),
    "",
    statusLine(m),
    ratingLine(m) + extra,
    "",
    `💬 ${motivation(m, 0)}`,
    `Дашборд: ${dash}`,
  ].join("\n");
  return [msg, tasks];
}

function middayMsg(m: M, dash: string): string {
  if (m.dayNo < 1) return `⏰ Жоспар ертең басталады. Бүгін ортаны дайындап алыңыз. Дашборд: ${dash}`;
  const t = m.today;
  const s = solvedOf(t), h = hoursOf(t), st = steps(m), k = st.filter(Boolean).length;
  const next1 = m.day.find((p) => !m.solved.has(p.id));
  if (h === 0 && s === 0) {
    return `⏰ 15:00. Бүгін әлі ештеңе жоқ: Codeforces-те бүгін шешім жіберілмеген.\nЕң кіші қадам: қазір 25 минут — ${next1 ? probLine(next1) : "бүгінгі тізімнің бірінші есебі (📋 Бүгін)"}\n${toG()} ${m.daysLeft} күн қалды. ${motivation(m, 1)}`;
  }
  const next = !st[0] ? `тағы ${m.dailyTarget - s > 0 ? m.dailyTarget - s : 1} есеп${next1 ? ` (келесісі: ${probLine(next1)})` : ""}`
    : !st[1] && m.upLeft.length ? `upsolve: ${probLine(m.upLeft[0])}`
    : !st[2] ? "шешпеген есептің идеясын жадынамаға жазу"
    : "бүгінгі қадамдар орындалды — демалуға болады 🙂";
  return `👌 Жақсы бастама! Бүгін: ${h} сағат${hoursTag(t)}, ${s} есеп${autoOf(t)}, қадамдар ${k}/3.\nКелесі қадам: ${next}.\n${motivation(m, 1)}`;
}

function eveningMsg(m: M, now: Now, state: State): string {
  if (m.dayNo < 1) return "🌙 Ертең таңертең жоспар басталады. Ерте жатып, 07:00-дегі тапсырмаларды күтіңіз.";
  const t = m.today;
  const h = hoursOf(t), s = solvedOf(t);
  const done = h >= H() && s >= m.dailyTarget;
  const lines: string[] = [];
  if (!done) {
    const miss: string[] = [];
    if (h < H()) miss.push(`${Math.round((H() - h) * 10) / 10} сағат`);
    if (s < m.dailyTarget) miss.push(`${m.dailyTarget - s} есеп`);
    const st = steps(m), notDone = STEPS.filter((_, i) => !st[i]);
    lines.push(`🔔 19:00 тексеру. Бүгін: ${h}/${H()} сағат${hoursTag(t)}, ${s}/${m.dailyTarget} есеп${autoOf(t)}.`);
    if (hoursTag(t)) lines.push("Сағат Codeforces бойынша бағаланды. Теорияға/upsolve-қа көп уақыт кетсе, «⏱ Сағатты түзету» батырмасын басыңыз.");
    lines.push(`Жетпей тұрғаны: ${miss.join(", ")}${notDone.length ? ` · қадамдардан: ${notDone.join(", ")}` : ""}.`);
    lines.push("Әлі бірнеше сағат бар — қазір бастасаңыз үлгересіз.");
    if (h === 0 && s === 0 && m.missed >= 1) lines.push(`⚠️ Бұл ${m.missed + 1}-ші күн қатарынан бос. Осылай жалғасса, ${G()} межесіне уақытында жетпейсіз — жоспар артқа ысырылады.`);
    else lines.push(`${totalDays()} күннің әрқайсысы есепте. Бүгінгіні жоғалтпаңыз.`);
  } else {
    lines.push(`🏆 Бүгінгі норма орындалды: ${h} сағат${hoursTag(t)}, ${s} есеп. Керемет!`);
    lines.push(`Қатарынан ${m.streak} күн. Ертеңгі тапсырмалар 07:00-де келеді.`);
  }
  if (now.dow === 6 || now.dow === 0) {
    lines.push("");
    lines.push(`📅 Апта: ${m.weekS}/${m.perWeek} есеп${m.weekS >= m.perWeek ? " ✅" : ` — тағы ${m.perWeek - m.weekS} керек`}.`);
    if (m.upLeft.length) lines.push(`🔁 Upsolve-та ${m.upLeft.length} есеп тұр — демалыс күні соларды жабыңыз.`);
  }
  return lines.join("\n");
}

// ---------- weekly: the rating checkpoints from today's rating to the fixed goal ----------
function retarget(m: M, now: Now): Plan {
  const r0 = m.rating ?? T().line[0][1];
  const line: [string, number][] = [[ymd(now.ms), r0]];
  for (const cp of T().checkpoints) {
    const t = parseYmd(cp);
    if (t > now.ms) line.push([cp, Math.round((r0 + (G() - r0) * (t - now.ms) / (END_() - now.ms)) / 10) * 10]);
  }
  line.push([ymd(END_()), G()]);
  return { updated: ymd(now.ms), reason: `межелер қазіргі рейтингтен (${r0}) ${dmy(END_())} дейінгі ${G()}-ге қайта есептелді.`, targetLine: line };
}

function weeklyMsg(m: M, state: State, pl: Plan, dash: string, ext: Ext | null = null): string {
  let cfWeek = 0, acmpWeek = 0;
  for (let i = 0; i < 7; i++) { const L = state.log[ymd(m.weekStart + i * DAY)]; cfWeek += num(L?.cf); acmpWeek += num(L?.acmp); }
  const platform = [
    ext?.cf?.lastSync ? `Codeforces: аптада ${cfWeek} есеп AC · барлығы ${num(ext.cf.solvedTotal)} · рейтинг ${num(ext.cf.rating)} (max ${num(ext.cf.maxRating)})` : "",
    ext?.acmp?.lastSync && typeof ext.acmp.solved === "number" ? `acmp: аптада ${acmpWeek} есеп · барлығы ${ext.acmp.solved}${ext.acmp.place ? ` · орны ${ext.acmp.place}` : ""}` : "",
  ].filter(Boolean);
  const ws = m.weekStart; let r0: number | null = null;
  for (const r of m.ratings) if (parseYmd(r.date) < ws) r0 = r.rating;
  const rLine = m.rating === null ? "енгізілмеген" : r0 !== null && r0 !== m.rating ? `${r0} → ${m.rating}` : String(m.rating);
  const parts = (ext?.cf?.parts ?? []).filter((p) => p.at * 1000 >= ws - 5 * 3600_000);
  return [
    `📊 ${m.cal}-апта қорытындысы`,
    `Есеп: ${m.weekS}/${m.perWeek} · Сағат: ${Math.round(m.weekH * 10) / 10} · Жұмыс күндері: ${m.weekDays}/7`,
    `Рейтинг: ${rLine}`,
    `Жарыс/виртуал: ${parts.length} · Upsolve-та қалғаны: ${m.upLeft.length} есеп`,
    ...platform,
    "",
    `${levelLine(m)} — келесі аптада да күніне ${m.dailyTarget} есеп.`,
    `Жоспар: ${pl.reason}`,
    "",
    `🎯 Мақсат өзгермейді: ${dmy(END_())} дейін ${GN()}. Қалды: ${m.daysLeft} күн.`,
    `Дашборд: ${dash}`,
  ].filter((x) => x !== "").join("\n");
}

// ---------- coach doc ----------
async function writeCoach(kind: Kind, m: M, now: Now, message: string, tasks?: string[], picks?: string[]) {
  const coach = (await getDoc("coach")) ?? {};
  const hist = Array.isArray(coach.history) ? coach.history.slice(-29) : [];
  hist.push({ date: ymd(now.ms), kind: KIND_KK[kind], text: message.slice(0, 160) });
  await putDoc("coach", {
    updated: `${ymd(now.ms)} ${pad(now.hh)}:${pad(now.mm)}`,
    kind: KIND_KK[kind], status: m.status, deltaWeeks: m.delta, message,
    tasks: tasks ?? (Array.isArray(coach.tasks) ? coach.tasks : []),
    picks: picks ? { date: ymd(now.ms), ids: picks } : coach.picks ?? null,
    history: hist,
  });
}

async function runCron(kind: Kind, force: boolean) {
  const cfg = await getConfig();
  const now = nowAlmaty();
  const coach = (await getDoc("coach")) ?? {};
  if (!force && Array.isArray(coach.history) && coach.history.some((h: any) => h.date === ymd(now.ms) && h.kind === KIND_KK[kind])) {
    return { skipped: "already sent today" };
  }
  try { await runSync(false); } catch (e) { console.error("sync before cron", e); }
  const state = normalize(await getDoc("state"));
  const ext: Ext = (await getDoc("ext")) ?? {};
  let plan: Plan | null = await getDoc("plan");
  if (plan && !plan.schedule) plan = plan.targetLine ? plan : null;
  const m = metrics(state, plan, now, ext);
  const dash = cfg.dashboard_url ?? "";
  let message = "", tasks: string[] | undefined, picksToday: string[] = [];
  if (kind === "morning") {
    let sl = "";
    try { sl = schedLine(blocksToday(await getDoc("schedule"), now)); } catch (_) { /* no schedule */ }
    [message, tasks] = morningMsg(m, now, dash, ext, sl);
    picksToday = m.day.map((p) => p.id);
  }
  else if (kind === "midday") message = middayMsg(m, dash);
  else if (kind === "evening") message = eveningMsg(m, now, state);
  else {
    if (m.dayNo < 1) message = `📊 Жоспар жақында басталады. Бірінші апталық қорытынды ${dateKk(START_() + 6 * DAY)} күні келеді.`;
    else {
      const pl = retarget(m, now);
      await putDoc("plan", pl);
      message = weeklyMsg(m, state, pl, dash, ext);
    }
  }
  const kb = kind === "weekly"
    ? { inline_keyboard: [[{ text: "🔁 Upsolve", callback_data: "x:upsolve" }, { text: "🪜 Деңгей", callback_data: "x:plan" }]] }
    : m.dayNo >= 1 ? quickKb() : undefined;
  const res = await send(cfg, message, kb);
  await writeCoach(kind, m, now, message, tasks, kind === "morning" && picksToday.length ? picksToday : undefined);
  return { sent: !!res?.ok, kind };
}

// ---------- platform sync + contest notices (every 10 min) ----------
// everything the old reply keyboard had, now in the Menu button
const COMMANDS = [
  { command: "today", description: "📋 Бүгінгі есептер мен тапсырмалар" },
  { command: "upsolve", description: "🔁 Жарыстардан шешпеген есептер" },
  { command: "check", description: "☑️ Бүгінгі 3 қадам (чек-тізім)" },
  { command: "hours", description: "⏱ Бүгінгі сағатты түзету" },
  { command: "plus", description: "➕ Codeforces/acmp-тан тыс шешкен есеп" },
  { command: "status", description: "📊 Қазіргі жағдай" },
  { command: "contests", description: "🏁 Жақын жарыстар" },
  { command: "plan", description: "🪜 Деңгейлер" },
  { command: "cf", description: "👤 Codeforces және acmp" },
  { command: "help", description: "❓ Қалай қолдану керек" },
];
const COMMANDS_VERSION = 5;
const WEBHOOK_VERSION = 2;
const webhookUrl = () => `${(Deno.env.get("SUPABASE_URL") ?? "").replace(/^http:/, "https:")}/functions/v1/coach/telegram`;

function contestHourMsg(c: Contest, rating: number | null) {
  const div = /Div\. 4/.test(c.name) ? "Div. 4 — сізге ең қолайлы деңгей, барлық A–D есептерге тырысыңыз."
    : /Div\. 3/.test(c.name) ? "Div. 3 — A, B, C есептеріне назар аударыңыз."
    : /Educational/.test(c.name) ? "Educational — A, B есептері сіздің деңгейіңізге сай."
    : "A және B есептеріне назар аударыңыз, қалғанын жарыстан кейін upsolve жасаңыз.";
  return [
    `⏰ 1 сағаттан кейін жарыс: ${c.name}`,
    `Басталуы: ${fmtStart(c.start)} · ұзақтығы ${fmtDur(c.dur)}`,
    `Тіркелу: https://codeforces.com/contestRegistration/${c.id}`,
    `Жарыс беті: https://codeforces.com/contests/${c.id}`,
    div,
    rating !== null ? `Қазіргі рейтинг: ${rating} · ${toG()} ${Math.max(0, G() - rating)} қалды. Жарыс күні — бүгінгі негізгі жаттығу.` : "",
  ].filter(Boolean).join("\n");
}
function contestAnnounceMsg(c: Contest) {
  return `📢 Жаңа жарыс: ${c.name}\n${fmtStart(c.start)} · ${fmtDur(c.dur)}\nАлдын ала тіркеліп қойыңыз: https://codeforces.com/contestRegistration/${c.id}\nБасталарға 1 сағат қалғанда тағы ескертемін.`;
}
function ratingChangeMsg(ch: any, m: M | null) {
  const d = ch.rating - (ch.old ?? 0);
  return `📈 Рейтинг жаңарды: ${ch.old ?? "?"} → ${ch.rating} (${d >= 0 ? "+" : ""}${d})\n${ch.name}\n${toG()} ${Math.max(0, G() - ch.rating)} қалды.${m ? ` Қазіргі межесі ≈ ${m.target}.` : ""}\nЖарыстағы шешпеген есептерді ертең upsolve жасаңыз — рейтингтің келесі өсуі сол жерде.`;
}

function schedMsg(b: Block, ext: Ext, inMin: number) {
  const solved = new Set(ext.cf?.solvedIds ?? []);
  const next = (ext.daily?.items ?? []).find((p) => !solved.has(p.id));
  const up = (ext.upsolve?.items ?? []).find((p) => !p.ok);
  const hint = b.k === "problems" ? (next ? `Келесі есеп: ${probLine(next)}` : "Бүгінгі тізім: /today")
    : b.k === "upsolve" ? (up ? `Алдымен: ${probLine(up)}` : "Upsolve бос — бүгінгі есептерді жалғастырыңыз: /today")
    : b.k === "virtual" ? (ext.virtual ? `${ext.virtual.name}\nhttps://codeforces.com/contest/${ext.virtual.cid}/virtual` : "Өткен Div 3 / Div 4 раундын виртуал түрде бастаңыз.")
    : b.k === "team" ? "ICPC форматы: 5 сағат, бір компьютер, есептерді бөлісіп, нәтижені бірге талдаңыз."
    : b.k === "theory" ? "Тақырыпты оқып, жадынамаға қысқа конспект жазыңыз."
    : b.k === "contest" ? "Жарыс беті: /contests" : "";
  return [`⏰ ${inMin} минуттан кейін: ${b.s}–${b.e} · ${SK[b.k] ?? SK.problems}`, b.n ? `📝 ${b.n}` : "", hint].filter(Boolean).join("\n");
}

// one message a day at the time the student picked (schedule.daily = "HH:MM"): today's progress and the next problem
function dailyRemindMsg(ext: Ext, today: string) {
  const solved = new Set(ext.cf?.solvedIds ?? []);
  const items = ext.daily?.date === today ? ext.daily.items ?? [] : [];
  const ok = items.filter((p) => solved.has(p.id)).length;
  const next = items.find((p) => !solved.has(p.id));
  const up = (ext.upsolve?.items ?? []).find((p) => !p.ok);
  const head = items.length ? `🔔 Бүгін: ${ok}/${items.length} есеп шешілді` : "🔔 Күнделікті еске салу";
  const body = next ? `Келесі есеп: ${probLine(next)}`
    : up ? `Бүгінгі тізім бітті 👏 Енді upsolve: ${probLine(up)}`
    : items.length ? "Бүгінгі тізім бітті 👏 Қаласаңыз, дашбордта спринт жасаңыз." : "Бүгінгі тізім: /today";
  return `${head}\n${body}`;
}

async function runSync(force: boolean) {
  const cfg = await getConfig();
  const now = nowAlmaty();
  const ext: Ext = (await getDoc("ext")) ?? {};
  let state = normalize(await getDoc("state"));
  // a registered user without a verified account sees no platform data (no stale or someone else's numbers)
  if (T().uid && !cfg.cf_handle) { delete ext.cf; delete ext.upsolve; }
  const oldSystem = !!(ext as any).problems; // still on the old topic lists: tell this person once about the new system
  delete (ext as any).problems;
  if (T().uid && !cfg.acmp_id) delete ext.acmp;
  const msgs: string[] = [];
  const firstCf = !ext.cf?.lastSync;
  const errors: string[] = [];
  try {
    const r = await syncCF(cfg.cf_handle, ext, state, now.ms, force, patchState);
    state = normalize(r.state);
    if (!firstCf) {
      let plan: Plan | null = await getDoc("plan");
      if (plan && !plan.schedule && !plan.targetLine) plan = null;
      const m = metrics(state, plan, now, ext);
      for (const ch of r.changes) if (parseYmd(ch.date) >= now.ms - 3 * DAY) msgs.push(ratingChangeMsg(ch, m));
    }
  } catch (e) { errors.push(String(e)); console.error(e); }
  try {
    const lastR = [...state.ratings].sort((a, b) => (a.date < b.date ? -1 : 1)).at(-1)?.rating ?? null;
    const rating = ext.cf?.lastSync && num(ext.cf.rating) > 0 ? num(ext.cf.rating) : lastR;
    await syncPractice(sb, ext, rating, ymd(now.ms), now.ms, String(cfg.cf_handle || T().uid || "owner"), T().daily);
  } catch (e) { errors.push(String(e)); console.error(e); }
  try { state = normalize((await syncAcmp(cfg.acmp_id, ext, state, now.ms, force, patchState, acmpRpc(ext))).state); } catch (e) { errors.push(String(e)); console.error(e); }
  try {
    const c = await syncContests(ext, force);
    const nowSec = Date.now() / 1000;
    const daytime = now.hh >= 8 && now.hh < 22;
    const rating = ext.cf?.lastSync ? num(ext.cf.rating) : null;
    for (const x of c.list ?? []) {
      if (!relevantContest(x.name) || x.dur > 6 * 3600) continue; // not multi-day marathons
      const dt = x.start - nowSec;
      const n = c.notified![String(x.id)] ?? {};
      if (dt > 0 && dt <= 75 * 60 && !n.hour) { msgs.push(contestHourMsg(x, rating)); n.hour = 1; n.announce = 1; }
      else if (dt > 75 * 60 && dt <= 48 * 3600 && !n.announce && daytime) { msgs.push(contestAnnounceMsg(x)); n.announce = 1; }
      c.notified![String(x.id)] = n;
    }
  } catch (e) { errors.push(String(e)); console.error(e); }
  // reminders from the student's schedule: one message 1–15 minutes before each block (this sync runs every 10 minutes)
  try {
    const sc = await getDoc("schedule");
    const xs = ext as any, today = ymd(now.ms);
    if (sc && sc.remind !== false && cfg.chat_id) {
      const sent: string[] = xs.schedSent?.date === today ? xs.schedSent.ids ?? [] : [];
      const nowMin = now.hh * 60 + now.mm;
      for (const b of blocksToday(sc, now)) {
        if (b.k === "rest" || sent.includes(b.id)) continue;
        const [h, mi] = b.s.split(":").map(Number), dt = h * 60 + mi - nowMin;
        if (dt > 0 && dt <= 15) { msgs.push(schedMsg(b, ext, dt)); sent.push(b.id); }
      }
      xs.schedSent = { date: today, ids: sent };
    }
    const dt = sc && typeof sc.daily === "string" && /^\d\d:\d\d$/.test(sc.daily) ? sc.daily : null;
    if (dt && cfg.chat_id && xs.dailySent !== today) {
      const [h, mi] = dt.split(":").map(Number), at = h * 60 + mi, nowMin = now.hh * 60 + now.mm;
      if (nowMin >= at && nowMin < at + 15) { msgs.push(dailyRemindMsg(ext, today)); xs.dailySent = today; }
    }
  } catch (e) { errors.push(String(e)); console.error(e); }
  if (!T().uid && (ext.commandsVersion ?? 0) < COMMANDS_VERSION && cfg.telegram_token) {
    const res = await tg(cfg, "setMyCommands", { commands: COMMANDS });
    if (res?.ok) ext.commandsVersion = COMMANDS_VERSION;
  }
  const xa = ext as any;
  if (!T().uid && (xa.webhookVersion ?? 0) < WEBHOOK_VERSION && cfg.telegram_token && cfg.webhook_secret) {
    const hook = await tg(cfg, "setWebhook", { url: webhookUrl(), secret_token: cfg.webhook_secret, allowed_updates: ["message", "callback_query"] });
    if (hook?.ok) {
      xa.webhookVersion = WEBHOOK_VERSION;
      await send(cfg, "🆕 Бот жаңартылды.\n\n" + HELP_SHORT, MAIN_KB);
    }
  }
  // once per person: the new system (if they used the old one) and the keyboard moved into the Menu button
  const kv = xa.kbVersion ?? 0;
  if (kv < 3) {
    if (kv < 2 && !oldSystem) xa.kbVersion = 3; // new accounts: nothing to announce
    else if (cfg.chat_id && cfg.telegram_token) {
      const res = await send(cfg, kv < 2 ? NEW_SYSTEM + "\n\n" + MENU_MOVED : MENU_MOVED, MAIN_KB);
      if (res?.ok) xa.kbVersion = 3;
    }
  }
  await putDoc("ext", ext);
  for (const t of msgs) await send(cfg, t);
  return { notices: msgs.length, errors };
}

// ---------- telegram commands ----------
const HELP_SHORT = [
  "Барлық команда — жазу жолының сол жағындағы ☰ Menu батырмасында:",
  "/today 📋 — бүгінгі есептер: деңгейіңізге сай өткен Div 4 / Div 3 / Div 2 раундтарынан",
  "/upsolve 🔁 — қатысқан жарыстарыңыздан шешпеген есептер; шешсеңіз, өзі жабылады",
  "/check ☑️ — бүгінгі 3 қадам",
  "/hours ⏱ — сағат Codeforces бойынша өзі бағаланады; керек болса түзетіңіз",
  "/plus ➕ — Codeforces/acmp-тан тыс шешкен есептер",
  "/status 📊 · /plan 🪜 деңгей · /contests 🏁 · /cf 👤",
].join("\n");
const MENU_MOVED = [
  "☰ Батырмалар енді Menu ішінде: жазу жолының сол жағындағы «Menu» батырмасын басыңыз.",
  "/today — бүгінгі есептер · /upsolve — upsolve · /check — чек-тізім · /status — статус",
  "Сағат пен есепті бұрынғыдай жазуға болады: 3 6",
].join("\n");
const NEW_SYSTEM = [
  "🆕 Жаңа жүйе: дайындық енді тек өткен Div 4 / Div 3 / Div 2 раундтарының есептерімен.",
  "• Күн сайын 07:00-де рейтингіңізге сай есептер келеді, әрқайсысы бөлек раундтан.",
  "• 🔁 Upsolve — қатысқан жарыстарыңыздан (нақты не виртуал) шешпеген есептер. Шешсеңіз, тізімнен өзі түседі.",
  "• Дүйсенбі сайын бір виртуал раунд ұсынылады.",
  "Тақырыптар жоспары мен сөздік алынып тасталды.",
].join("\n");
const HELP = [
  "🤖 Expert-ке жол жаттықтырушысы",
  "",
  HELP_SHORT,
  "",
  "Жылдам жазу (қаласаңыз):",
  "• 3 — бүгін 3 сағат (авто-бағаның орнына)",
  "• 3 6 — 3 сағат, 6 есеп",
  "• +2 — тағы 2 есеп",
  "• /rating 950 — рейтингті қолмен жазу (әдетте Codeforces-тен өзі келеді)",
  "• /acmp сілтеме — acmp аккаунтын ауыстыру",
  "• /icpc N 2 — ICPC есебі шешілді",
].join("\n");

function checkText(m: M): string {
  const st = steps(m);
  return [
    `☑️ Бүгінгі қадамдар: ${st.filter(Boolean).length}/3${st.every(Boolean) ? " — бәрі орындалды 🎉" : ""}`,
    `1) ${STEPS[0]}: ${m.s}/${m.dailyTarget} есеп${m.day.length ? ` (тізімнен ${m.dayOk}/${m.day.length})` : ""}`,
    `2) ${STEPS[1]}: ${m.upToday ? `бүгін ${m.upToday} есеп жабылды` : m.upLeft.length ? `${m.upLeft.length} есеп күтіп тұр` : "бос"}`,
    `3) ${STEPS[2]}: шешпеген есептің идеясын жадынамаға не разборға жазу`,
  ].join("\n");
}

function daySummary(m: M): string {
  const t = m.today; const h = hoursOf(t), s = solvedOf(t);
  const done = h >= H() && s >= m.dailyTarget;
  return `📅 Бүгін: ${h} сағат${hoursTag(t)}, ${s} есеп${autoOf(t)}\nАпта: ${m.weekS}/${m.perWeek} есеп\n` +
    (done ? "🏆 Бүгінгі норма орындалды!" : `Нормаға дейін: ${h < H() ? `${Math.round((H() - h) * 10) / 10} сағат` : ""}${h < H() && s < m.dailyTarget ? ", " : ""}${s < m.dailyTarget ? `${m.dailyTarget - s} есеп` : ""}`);
}

async function handleCallback(cq: any, cfg: Record<string, string>) {
  const data = String(cq.data ?? "");
  const chatId = cq.message?.chat?.id;
  const msgId = cq.message?.message_id;
  const now = nowAlmaty();
  const today = ymd(now.ms);
  const state = normalize(await getDoc("state"));
  let plan: Plan | null = await getDoc("plan");
  if (plan && !plan.schedule && !plan.targetLine) plan = null;
  const ext: Ext = (await getDoc("ext")) ?? {};
  const cur = { ...(state.log[today] ?? {}) } as Log;
  const [kind, a, b] = data.split(":");
  let toast = "", text: string | null = null, kb: unknown = undefined, fresh = false;

  if (kind === "h") {
    if (a === "menu") { fresh = true; text = hoursPrompt(cur); kb = hoursKb(); }
    else if (a === "auto") {
      delete cur.h;
      const st = await patchState(["log", today], cur);
      toast = "🤖 Авто-бағалау"; text = daySummary(metrics(st, plan, now, ext)); kb = hoursKb();
    } else {
      const h = Number(a);
      if (h >= 0 && h <= 16) { cur.h = h; const st = await patchState(["log", today], cur); toast = `✅ ${h} сағат жазылды`; text = daySummary(metrics(st, plan, now, ext)); kb = hoursKb(); }
    }
  } else if (kind === "s") {
    if (a === "menu") { fresh = true; text = `➕ Codeforces/acmp-тан тыс неше есеп шештіңіз?\n(Codeforces пен acmp өзі саналады: бүгін ${num(cur.cf) + num(cur.acmp)} есеп)`; kb = plusKb(); }
    else {
      const n = Number(a);
      if (n === 0) delete cur.s; else cur.s = solvedOf(cur) + n;
      const st = await patchState(["log", today], cur);
      toast = n === 0 ? "↩️ Нөлденді" : `✅ +${n} есеп`; text = daySummary(metrics(st, plan, now, ext)); kb = plusKb();
    }
  } else if (kind === "r") {
    // only the third step is ticked by hand; the first two follow Codeforces
    if (a !== "menu") {
      const r = Array.isArray(cur.r) ? [...cur.r] : [false, false, false, false];
      r[2] = a === "all" ? true : !r[2];
      cur.r = r; await patchState(["log", today], cur);
      state.log[today] = cur;
      toast = r[2] ? "✅ Талдау белгіленді" : "↩️ Алынды";
    } else fresh = true;
    const m = metrics(state, plan, now, ext);
    text = checkText(m); kb = checkKb(steps(m));
  } else if (kind === "t" || kind === "x") {
    fresh = true;
    const out = await handleCommand(a === "plan" ? "/plan" : a === "upsolve" ? "/upsolve" : "/today");
    text = out.text; kb = out.kb;
  }

  await tg(cfg, "answerCallbackQuery", { callback_query_id: cq.id, ...(toast ? { text: toast } : {}) });
  if (!text || !chatId) return;
  const body: Record<string, unknown> = { chat_id: chatId, text, disable_web_page_preview: true };
  if (kb) body.reply_markup = kb;
  if (fresh || !msgId) await tg(cfg, "sendMessage", body);
  else {
    const r = await tg(cfg, "editMessageText", { ...body, message_id: msgId });
    if (!r?.ok && !String(r?.description ?? "").includes("not modified")) await tg(cfg, "sendMessage", body);
  }
}

function parseNum(s: string | undefined) { if (!s) return NaN; return Number(s.replace(",", ".")); }

async function handleCommand(text: string): Promise<Reply> {
  const r = await handleCommandRaw(text);
  return typeof r === "string" ? { text: r } : r;
}

async function handleCommandRaw(text: string): Promise<string | Reply> {
  const now = nowAlmaty();
  const today = ymd(now.ms);
  let t = text.trim();
  if (BUTTONS[t]) t = BUTTONS[t];
  else if (/^\d+([.,]\d+)?\s+\d+/.test(t)) t = "/log " + t;
  else if (/^\d+([.,]\d+)?\s*(с|сағ|сағат|h|ч)?$/i.test(t)) t = "/hours " + t.replace(/[^\d.,]/g, "");
  else if (/^\+\s*\d+$/.test(t)) t = "/plus " + t.replace(/\D/g, "");
  const parts = t.split(/\s+/);
  const cmd = parts[0].toLowerCase().replace(/@.*$/, "");
  const args = parts.slice(1);
  let stateNow = normalize(await getDoc("state"));
  const plan: Plan | null = await getDoc("plan");
  let ext: Ext = (await getDoc("ext")) ?? {};
  const metricsX = (st: State, pl: Plan | null, nw: Now) => metrics(st, pl, nw, ext);

  switch (cmd) {
    case "/cf": case "/sync": {
      const r = await runSync(true);
      ext = (await getDoc("ext")) ?? {};
      stateNow = normalize(await getDoc("state"));
      const cf = ext.cf;
      if (!cf?.lastSync) return `Codeforces деректері алынбады${r.errors.length ? `: ${r.errors[0]}` : ""}.`;
      const m = metricsX(stateNow, plan, now);
      const top = Object.entries(cf.tags ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${v}`).join(", ");
      const lines = [
        `👤 Codeforces: ${cf.handle} · ${cf.rank}`,
        `Рейтинг: ${cf.rating} (max ${cf.maxRating}) · ${toG()} ${Math.max(0, G() - num(cf.rating))} қалды`,
        `Шешілген есептер: ${cf.solvedTotal} · бүгін ${num(stateNow.log[today]?.cf)} · осы апта ${m.weekS}`,
        top ? `Жиі тақырыптар: ${top}` : "",
      ];
      if (ext.acmp?.lastSync) lines.push(`📚 acmp: ${ext.acmp.solved ?? "?"} есеп${ext.acmp.place ? ` · орны ${ext.acmp.place}` : ""} · бүгін ${num(stateNow.log[today]?.acmp)}`);
      if (r.errors.length) lines.push(`⚠️ ${r.errors.length} қате: ${r.errors[0].slice(0, 120)}`);
      return lines.filter(Boolean).join("\n");
    }
    case "/acmp": {
      // registered users prove an acmp account on the site (a compilation-error submission); the bot can't change it
      if (T().uid) return "acmp аккаунты сайтта расталады: ⚙ Баптаулар → Codeforces / acmp → «Растау».";
      if (args.length) {
        const id = parseAcmpId(args.join(" "));
        if (!id) return "acmp профилінің сілтемесін жіберіңіз, мысалы: /acmp https://acmp.ru/index.asp?main=user&id=123456";
        await setConfig("acmp_id", id);
      }
      const cfg = await getConfig();
      if (!cfg.acmp_id) return "acmp әлі қосылмаған. Профиль сілтемесін жіберіңіз: /acmp https://acmp.ru/index.asp?main=user&id=...";
      try { await syncAcmp(cfg.acmp_id, ext, stateNow, now.ms, true, patchState, acmpRpc(ext)); await putDoc("ext", ext); } catch (e) { return `acmp-тан дерек алынбады: ${String(e).slice(0, 120)}`; }
      const a = ext.acmp!;
      if (a.error) return `acmp: ${a.error}. Сілтемені тексеріңіз (id=${cfg.acmp_id}).`;
      if (typeof a.solved !== "number") return "acmp сұрауы жіберілді, нәтиже 10 минут ішінде дашбордта көрінеді.";
      return [
        `✅ acmp қосылды (id ${a.id})`,
        `Шешілген: ${a.solved} · шешілмеген: ${a.unsolved}`,
        a.place ? `Орны: ${a.place}` : "",
        a.rating ? `Рейтинг: ${a.rating}` : "",
        "Енді күн сайын жаңа шешілген есептер бүгінгі есепке автоматты қосылады.",
      ].filter(Boolean).join("\n");
    }
    case "/contests": {
      try { await syncContests(ext, true); await putDoc("ext", ext); } catch (e) { console.error(e); }
      const list = (ext.contests?.list ?? []).filter((c) => relevantContest(c.name)).slice(0, 8);
      if (!list.length) return "Жақын арада Codeforces жарысы жоқ.";
      return "🏁 Жақын жарыстар (Астана уақыты):\n" + list.map((c) => `• ${c.name}\n  ${fmtStart(c.start)} · ${fmtDur(c.dur)} · https://codeforces.com/contestRegistration/${c.id}`).join("\n");
    }
    case "/start": case "/help": case "/көмек":
      return { text: HELP, kb: MAIN_KB };
    case "/hours": {
      const h = parseNum(args[0]);
      if (!(h >= 0 && h <= 16)) return { text: hoursPrompt(stateNow.log[today]), kb: hoursKb() };
      const cur = { ...(stateNow.log[today] ?? {}) } as Log;
      cur.h = h;
      const st = await patchState(["log", today], cur);
      return { text: `✅ ${h} сағат жазылды.\n` + daySummary(metricsX(st, plan, now)), kb: hoursKb() };
    }
    case "/plus": {
      const n = parseNum(args[0]);
      const cur = { ...(stateNow.log[today] ?? {}) } as Log;
      if (!(Number.isInteger(n) && n > 0 && n <= 50)) return { text: `➕ Codeforces/acmp-тан тыс неше есеп шештіңіз?\n(Codeforces пен acmp өзі саналады: бүгін ${num(cur.cf) + num(cur.acmp)} есеп)`, kb: plusKb() };
      cur.s = solvedOf(cur) + n;
      const st = await patchState(["log", today], cur);
      return { text: `✅ +${n} есеп.\n` + daySummary(metricsX(st, plan, now)), kb: plusKb() };
    }
    case "/check": {
      const m = metricsX(stateNow, plan, now);
      return { text: checkText(m), kb: checkKb(steps(m)) };
    }
    case "/upsolve": {
      const items = ext.upsolve?.items ?? [];
      const v = ext.virtual ? `\n\n🎯 Осы аптаның виртуал раунды: ${ext.virtual.name}\nhttps://codeforces.com/contest/${ext.virtual.cid}/virtual` : "";
      if (!items.length) return { text: "🔁 Upsolve бос.\nЖарысқа немесе виртуалға қатысқан соң, сол раундтан шешпеген есептер осында өзі түседі." + v, kb: quickKb() };
      const lines = items.map((p) => `${p.ok ? "✅" : p.tried ? "❗" : "•"} ${probLine(p)}\n   ${p.contest}${p.type === "V" ? " · виртуал" : ""}`);
      return { text: `🔁 Upsolve: ${items.filter((p) => !p.ok).length} есеп\n(❗ — жарыста жіберілген, бірақ өтпеген)\n\n` + lines.join("\n") + "\n\nТалдау мен разбор: дашборд → Жарыстар." + v, kb: quickKb() };
    }
    case "/log": {
      const h = parseNum(args[0]), s = parseNum(args[1]);
      if (!(h >= 0 && h <= 16) || !(Number.isInteger(s) && s >= 0 && s <= 100)) return "Формат: 3 6 (сағат, есеп) немесе ⏱ Сағат батырмасы";
      const note = args.slice(2).join(" ").trim();
      const cur = { ...(stateNow.log[today] ?? {}) } as Log;
      cur.h = h; cur.s = s; if (note) cur.n = note;
      const st = await patchState(["log", today], cur);
      return `✅ Жазылды.\n` + daySummary(metricsX(st, plan, now));
    }
    case "/add": {
      const n = parseNum(args[0]);
      if (!(Number.isInteger(n) && n > 0 && n <= 50)) return { text: "➕ Неше есеп қосамыз?", kb: plusKb() };
      const cur = { ...(stateNow.log[today] ?? {}) } as Log;
      cur.s = solvedOf(cur) + n;
      const st = await patchState(["log", today], cur);
      return `✅ +${n} есеп.\n` + daySummary(metricsX(st, plan, now));
    }
    case "/done": {
      const cur = { ...(stateNow.log[today] ?? {}) } as Log;
      const r = Array.isArray(cur.r) ? [...cur.r] : [false, false, false, false];
      r[2] = true; cur.r = r;
      const st = await patchState(["log", today], cur);
      const m = metricsX(st, plan, now);
      return { text: checkText(m), kb: checkKb(steps(m)) };
    }
    case "/topicmenu": case "/topic": {
      const out = await handleCommand("/today");
      return { text: "📘 Тақырыптар жоспары алынып тасталды: енді дайындық өткен Div 4 / 3 / 2 раундтарының есептерімен.\n\n" + out.text, kb: out.kb };
    }
    case "/rating": {
      const v = parseNum(args[0]);
      if (!(Number.isInteger(v) && v >= 0 && v <= 4000)) return "Формат: /rating 950 [жарыс аты]. Әдетте рейтинг Codeforces-тен өзі келеді.";
      const ratings = [...stateNow.ratings, { date: today, rating: v, name: args.slice(1).join(" ").trim() }];
      await patchState(["ratings"], ratings);
      const prev = stateNow.ratings.length ? [...stateNow.ratings].sort((a, b) => (a.date < b.date ? -1 : 1)).at(-1)!.rating : null;
      const diff = prev === null ? "" : ` (${v - prev >= 0 ? "+" : ""}${v - prev})`;
      return `📈 Рейтинг сақталды: ${v}${diff}. ${toG()} ${Math.max(0, G() - v)} қалды.`;
    }
    case "/icpc": {
      const id = (args[0] ?? "").toUpperCase();
      const v = args[1] === undefined ? 2 : Number(args[1]);
      if (!/^[A-N]$/.test(id) || ![0, 1, 2].includes(v)) return "Формат: /icpc N 2 (2 шештім, 1 талпындым, 0 әлі емес)";
      await patchState(["icpc", id], v === 0 ? null : v);
      return `🏅 ICPC ${id}: ${v === 2 ? "шешілді" : v === 1 ? "талпыныс" : "әлі емес"}.`;
    }
    case "/status": {
      const m = metricsX(stateNow, plan, now);
      return [
        `📍 ${m.dayNo >= 1 ? `${m.dayNo}-күн, ${m.cal}-апта` : `Жоспар ${dateKk(START_())} күні басталады`} · ${toG()} ${m.daysLeft} күн`,
        ratingLine(m),
        levelLine(m),
        statusLine(m),
        daySummary(m),
        `Қатарынан: ${m.streak} күн`,
      ].join("\n");
    }
    case "/today": {
      const m = metricsX(stateNow, plan, now);
      const tasks: string[] = todayTasks(m);
      return { text: "📋 Бүгінгі тапсырмалар:\n" + tasks.map((x, i) => `${i + 1}) ${x}`).join("\n") + "\n\n" + daySummary(m), kb: quickKb() };
    }
    case "/plan": case "/level": {
      const m = metricsX(stateNow, plan, now);
      const lines = [`🪜 Деңгейлер (рейтинг бойынша; күн сайын ${T().daily} есеп, әрқайсысы бөлек раундтан):`];
      STAGES.forEach((s, i) => {
        const lo = i ? STAGES[i - 1].upTo : 0;
        const range = i === 0 ? `< ${s.upTo}` : s.upTo >= 1e9 ? `≥ ${lo}` : `${lo}–${s.upTo - 1}`;
        lines.push(`${s.n === m.stage.n ? "👉" : "•"} ${s.n}-деңгей (${range}): ${stageLabel(s.slots)}`);
      });
      lines.push("", m.rating === null ? "Рейтинг әлі жоқ: 1-деңгейден басталады." : `Сіздің рейтинг: ${m.rating} → ${m.stage.n}-деңгей.`);
      lines.push(`🎯 Мақсат өзгермейді: ${dmy(END_())} дейін ${GN()}.`);
      return lines.join("\n");
    }
    default:
      return { text: "☰ Menu батырмасын басыңыз (жазу жолының сол жағында) немесе сағат пен есепті жазыңыз: 3 6", kb: MAIN_KB };
  }
}

// ---------- server ----------
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.split("/").filter(Boolean).pop() ?? "";
  try {
    if (route === "health") return json({ ok: true });
    const cfg = await getConfig();

    if (route === "cron" && req.method === "POST") {
      if (!cfg.cron_secret || req.headers.get("x-cron-secret") !== cfg.cron_secret) return json({ error: "forbidden" }, 403);
      const kindRaw = url.searchParams.get("kind") ?? "";
      const force = url.searchParams.get("force") === "1", only = url.searchParams.get("uid"), t0 = Date.now();
      if (only) {
        // one registered user (sign-up, "check now" button): sync only
        const t = await tenantFor(only);
        if (!t) return json({ error: "no profile" }, 404);
        return json(await als.run(t, () => runSync(force)));
      }
      if (kindRaw === "sync") {
        const owner = await runSync(force);
        const users = await forUsers(() => runSync(false), (p) => !!p.cf_handle || !!p.tg_chat_id, t0);
        return json({ owner, users });
      }
      const kind = kindRaw as Kind;
      if (!["morning", "midday", "evening", "weekly"].includes(kind)) return json({ error: "bad kind" }, 400);
      const owner = await runCron(kind, force);
      const users = await forUsers(() => runCron(kind, force), (p) => !!p.tg_chat_id, t0);
      return json({ owner, users });
    }

    if (route === "telegram" && req.method === "POST") {
      if (!cfg.webhook_secret || req.headers.get("x-telegram-bot-api-secret-token") !== cfg.webhook_secret) return json({ error: "forbidden" }, 403);
      const upd = await req.json().catch(() => null);
      const cq = upd?.callback_query, msg = upd?.message;
      const chat = String(cq?.message?.chat?.id ?? msg?.chat?.id ?? "");
      if (!chat) return json({ ok: true });
      // whose chat: the owner's (config) or a registered user's (profiles.tg_chat_id)
      let tenant: Tenant | null = chat === String(cfg.chat_id) ? OWNER_T : null;
      if (!tenant) {
        const { data: pr } = await sb.from("profiles").select("*").eq("tg_chat_id", chat).maybeSingle();
        if (pr) tenant = userTenant(pr);
      }
      if (!tenant) {
        // not linked yet: "/start CODE" from the dashboard's "Connect Telegram" link
        const code = typeof msg?.text === "string" ? (msg.text.trim().match(/^\/start\s+([A-Za-z0-9]{6,20})$/) ?? [])[1] : undefined;
        if (code) {
          const { data: pr } = await sb.from("profiles").select("*").eq("tg_code", code.toUpperCase()).maybeSingle();
          if (pr) {
            await sb.from("profiles").update({ tg_chat_id: Number(chat), tg_code: null, updated_at: new Date().toISOString() }).eq("uid", pr.uid);
            pr.tg_chat_id = Number(chat);
            await als.run(userTenant(pr), async () => {
              const tcfg = await getConfig();
              await send(tcfg, "✅ Telegram қосылды! Енді таңғы жоспар (07:00), күндізгі (15:00) және кешкі (19:00) хабарламалар осында келеді.\n\n" + HELP_SHORT, MAIN_KB);
            });
            return json({ ok: true });
          }
        }
        if (msg) await tg(cfg, "sendMessage", { chat_id: chat, text: `Сәлем! Бұл бот «Expert-ке жол» дашбордымен бірге жұмыс істейді.\nТіркеліп, «Баптаулар → Telegram қосу» батырмасын басыңыз: ${cfg.web_url ?? ""}`, disable_web_page_preview: true });
        return json({ ok: true });
      }
      return await als.run(tenant, async () => {
        const tcfg = await getConfig();
        if (cq) {
          if (cq.data === "noop") { await tg(tcfg, "answerCallbackQuery", { callback_query_id: cq.id }); return json({ ok: true }); }
          try { await handleCallback(cq, tcfg); } catch (e) { console.error(e); await tg(tcfg, "answerCallbackQuery", { callback_query_id: cq.id, text: "⚠️ Қате шықты, қайталаңыз" }); }
          return json({ ok: true });
        }
        if (!msg || typeof msg.text !== "string") return json({ ok: true });
        let reply: Reply;
        try { reply = await handleCommand(msg.text); } catch (e) { reply = { text: "⚠️ Сақтау кезінде қате шықты, кейінірек қайталаңыз." }; console.error(e); }
        await send(tcfg, reply.text, reply.kb ?? MAIN_KB);
        return json({ ok: true });
      });
    }

    if (route === "setup" && req.method === "POST") {
      if (!cfg.setup_key || req.headers.get("x-setup-key") !== cfg.setup_key) return json({ error: "forbidden" }, 403);
      const body = await req.json().catch(() => ({}));
      const token = String(body.token ?? "").trim();
      const chatId = String(body.chat_id ?? "").trim();
      if (!/^\d+:[\w-]{20,}$/.test(token) || !/^-?\d+$/.test(chatId)) return json({ error: "bad token or chat_id" }, 400);
      await setConfig("telegram_token", token);
      await setConfig("chat_id", chatId);
      const cfg2 = await getConfig();
      const hook = await tg(cfg2, "setWebhook", {
        url: webhookUrl(), secret_token: cfg2.webhook_secret, allowed_updates: ["message", "callback_query"], drop_pending_updates: true,
      });
      await tg(cfg2, "setMyCommands", { commands: COMMANDS });
      if (hook?.ok && body.quiet !== true) await send(cfg2, "☁️ Жаттықтырушы бұлтқа көшті! Хабарламалар компьютер мен Claude өшік болса да келеді.\n" + HELP_SHORT, MAIN_KB);
      return json({ ok: true, webhook: hook?.ok === true, webhook_error: hook?.ok ? undefined : hook?.description });
    }

    return json({ error: "not found" }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: "internal" }, 500);
  }
});
