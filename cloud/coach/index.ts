// Expert-ке жол — cloud coach (Supabase Edge Function)
// Routes (all POST unless noted):
//   /coach/cron?kind=morning|midday|evening|weekly|sync   header x-cron-secret
//   /coach/telegram                                   Telegram webhook (header X-Telegram-Bot-Api-Secret-Token)
//   /coach/setup                                      header x-setup-key, body {token, chat_id}
//   GET /coach/health
import { createClient } from "jsr:@supabase/supabase-js@2";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type Ext, type Contest, syncCF, syncAcmp, syncContests, syncProblemSets, pickProblems, parseAcmpId,
  fmtStart, fmtDur, relevantContest,
} from "./ext.ts";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const DAY = 86_400_000;
const GOAL = 1600;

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

const TOPICS: [number, string, string, string][] = [
  [1, "Орта және шаблон", "implementation", "800-800"],
  [2, "Математика негіздері", "math", "800-800"],
  [3, "Жолдар", "strings", "800-900"],
  [4, "Массив және толық перебор", "brute force", "800-1000"],
  [5, "Сұрыптау және STL", "sortings", "900-1000"],
  [6, "map, set және жиілік", "data structures", "900-1100"],
  [7, "Ашкөз алгоритм, бүтін геометрия, қайталау", "greedy", "900-1000"],
  [8, "Префикстік қосындылар", "implementation", "1000-1200"],
  [9, "Екілік іздеу", "binary search", "1000-1300"],
  [10, "Екі көрсеткіш", "two pointers", "1000-1300"],
  [11, "Сандар теориясы 1", "number theory", "1000-1300"],
  [12, "Модуль бойынша арифметика", "math", "1100-1300"],
  [13, "Биттік амалдар", "bitmasks", "1000-1300"],
  [14, "Конструктив және жұптылық", "constructive algorithms", "1000-1300"],
  [15, "Рекурсия және перебор", "brute force", "1100-1300"],
  [16, "Қайталау және Div. 3 виртуалдары", "implementation", "1100-1300"],
  [17, "Графтар: DFS", "dfs and similar", "1200-1400"],
  [18, "BFS және ең қысқа жол", "graphs", "1200-1400"],
  [19, "DP 1", "dp", "1200-1400"],
  [20, "DP 2", "dp", "1300-1500"],
  [21, "Ашкөз алгоритм 2", "greedy", "1300-1500"],
  [22, "Интерактивті есептер", "interactive", "1200-1600"],
  [23, "Ағаштар негіздері", "trees", "1200-1500"],
  [24, "Стек, кезек, жақшалар", "data structures", "1200-1500"],
  [25, "Қайталау және Div. 2 виртуалдары", "greedy", "1300-1500"],
  [26, "DSU", "dsu", "1400-1700"],
  [27, "Дейкстра және топологиялық сұрыптау", "shortest paths", "1400-1700"],
  [28, "Минималды қаңқалы ағаш (MST)", "graphs", "1500-1700"],
  [29, "Комбинаторика", "combinatorics", "1400-1700"],
  [30, "DP 3", "dp", "1500-1700"],
  [31, "Фенвик ағашы", "data structures", "1500-1700"],
  [32, "Сегменттер ағашы", "data structures", "1500-1800"],
  [33, "Қайталау", "math", "1400-1700"],
  [34, "Ағаштағы DP және LCA", "trees", "1600-1800"],
  [35, "Ойындар теориясы", "games", "1500-1800"],
  [36, "Геометрия негіздері", "geometry", "1500-1800"],
  [37, "Жолдар алгоритмдері", "strings", "1600-1800"],
  [38, "Аралас есептер 1600–1800", "constructive algorithms", "1600-1800"],
  [39, "Жарыс симуляциясы", "implementation", "1600-1800"],
  [40, "Әлсіз тақырыптар аптасы", "math", "1500-1800"],
  [41, "Қорытынды", "constructive algorithms", "1600-1800"],
];
const PHASES = [
  { from: 1, to: 7, name: "Негіз", per: 35 },
  { from: 8, to: 16, name: "Pupil-ге жол", per: 30 },
  { from: 17, to: 25, name: "Specialist-ке жол", per: 25 },
  { from: 26, to: 33, name: "Орта деңгей", per: 20 },
  { from: 34, to: 41, name: "Expert", per: 18 },
];
const REVIEW = new Set([16, 25, 33, 40]);
const DEFAULT_LINE: [string, number][] = [
  ["2026-11-15", 358], ["2027-01-03", 900], ["2027-03-07", 1200],
  ["2027-05-09", 1400], ["2027-07-04", 1500], ["2027-08-29", 1600],
];
const CHECKPOINTS = ["2027-01-03", "2027-03-07", "2027-05-09", "2027-07-04"];

// ---------- whose data: the owner (docs/config, the original setup) or a registered user (user_docs/profiles) ----------
// Every run happens inside als.run(tenant, ...), so storage, config, dates and messages follow that person.
type Tenant = { uid: string | null; start: number; end: number; line: [string, number][]; checkpoints: string[]; profile?: any };
const OWNER_T: Tenant = { uid: null, start: Date.UTC(2026, 10, 16), end: Date.UTC(2027, 7, 29), line: DEFAULT_LINE, checkpoints: CHECKPOINTS };
const als = new AsyncLocalStorage<Tenant>();
const T = () => als.getStore() ?? OWNER_T;
const START_ = () => T().start, END_ = () => T().end;
const totalDays = () => Math.round((END_() - START_()) / DAY) + 1;
const MON_KK = ["қаңтар", "ақпан", "наурыз", "сәуір", "мамыр", "маусым", "шілде", "тамыз", "қыркүйек", "қазан", "қараша", "желтоқсан"];
const dateKk = (ms: number) => { const d = new Date(ms); return `${d.getUTCDate()} ${MON_KK[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const dmy = (ms: number) => { const d = new Date(ms); return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`; };
// a registered user's plan: the same 41-week curriculum from their start date to 1600; checkpoints lifted to their start rating
function userTenant(p: any): Tenant {
  const start = parseYmd(String(p.start_date).slice(0, 10));
  const end = start + 286 * DAY;
  const r0 = Math.max(0, Number(p.start_rating) || 0);
  const ends = [7, 16, 25, 33].map((w) => start + (w * 7 - 1) * DAY);
  const base = [900, 1200, 1400, 1500], fr = [0.35, 0.6, 0.8, 0.9];
  const line: [string, number][] = [[ymd(start - DAY), r0],
    ...ends.map((t, i) => [ymd(t), Math.min(GOAL, Math.round(Math.max(base[i], r0 + (GOAL - r0) * fr[i]) / 10) * 10)] as [string, number]),
    [ymd(end), GOAL]];
  return { uid: String(p.uid), start, end, line, checkpoints: ends.map(ymd), profile: p };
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
const ROUTINE = ["сөздік + теория", "есептер", "upsolve + жазба", "дашбордты жаңарту"];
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
  "Ағылшынша бір жаңа сөз — ертеңгі шарттағы бір түсінікті сөйлем.",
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
const title = (n: number) => TOPICS[n - 1]?.[1] ?? "";
const cfLink = (n: number) => {
  const t = TOPICS[Math.min(41, Math.max(1, n)) - 1];
  return `https://codeforces.com/problemset?tags=${encodeURIComponent(t[2])},${t[3]}`;
};
const phaseOf = (cal: number) => PHASES.find((p) => cal >= p.from && cal <= p.to) ?? PHASES[0];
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
// Persistent buttons under the chat input: tap instead of typing commands.
const MAIN_KB = {
  keyboard: [
    [{ text: "⏱ Сағат" }, { text: "➕ Есеп" }, { text: "☑️ Чек-тізім" }],
    [{ text: "📋 Бүгін" }, { text: "📊 Статус" }, { text: "📘 Тақырып" }],
    [{ text: "🏁 Жарыстар" }, { text: "🗓 Жоспар" }, { text: "👤 CF / acmp" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: "Батырманы басыңыз немесе: 3 6 (сағат, есеп)",
};
const BUTTONS: Record<string, string> = {
  "⏱ Сағат": "/hours", "➕ Есеп": "/plus", "☑️ Чек-тізім": "/check",
  "📋 Бүгін": "/today", "📊 Статус": "/status", "📘 Тақырып": "/topicmenu",
  "🏁 Жарыстар": "/contests", "🗓 Жоспар": "/plan", "👤 CF / acmp": "/cf",
};
const rows = <T,>(a: T[], n: number) => { const out: T[][] = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };
const hoursKb = () => ({
  inline_keyboard: [
    ...rows([0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5].map((h) => ({ text: `${h} сағ`, callback_data: `h:${h}` })), 3),
    [{ text: "🤖 Авто-бағалауға қайтару", callback_data: "h:auto" }],
  ],
});
const plusKb = () => ({ inline_keyboard: [[1, 2, 3, 5].map((n) => ({ text: `+${n}`, callback_data: `s:${n}` })), [{ text: "↩️ Бүгінгі қолмен жазылғанды нөлдеу", callback_data: "s:0" }]] });
const checkKb = (r: boolean[]) => ({
  inline_keyboard: [
    ...ROUTINE.map((x, i) => [{ text: `${r[i] ? "✅" : "⬜"} ${x}`, callback_data: `r:${i}` }]),
    [{ text: "Бәрін белгілеу ✅", callback_data: "r:all" }],
  ],
});
const topicKb = (topics: number[], weeks: Record<string, number>) => ({
  inline_keyboard: topics.flatMap((n) => [
    [{ text: `${weeks[String(n)] === 2 ? "✅" : weeks[String(n)] === 1 ? "📖" : "⬜"} ${n}. ${TOPICS[n - 1]?.[1] ?? ""}`, callback_data: "noop" }],
    [{ text: "📖 Оқып жатырмын", callback_data: `t:${n}:1` }, { text: "✅ Меңгердім", callback_data: `t:${n}:2` }, { text: "↩️", callback_data: `t:${n}:0` }],
  ]),
});
const quickKb = () => ({
  inline_keyboard: [
    [{ text: "⏱ Сағатты түзету", callback_data: "h:menu" }, { text: "☑️ Чек-тізім", callback_data: "r:menu" }],
    [{ text: "📘 Тақырып", callback_data: "t:menu" }, { text: "➕ Есеп қосу", callback_data: "s:menu" }],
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
  const sched = plan?.schedule?.[String(c)];
  const topics = Array.isArray(sched) && sched.length ? sched.map(Number).filter((n) => n >= 1 && n <= 41) : [c];
  const perWeek = typeof plan?.perWeek?.[String(c)] === "number" ? plan!.perWeek![String(c)] : phaseOf(c).per;
  const weekStart = START_() + (c - 1) * 7 * DAY;
  let weekS = 0, weekH = 0, weekDays = 0;
  for (let i = 0; i < 7; i++) {
    const L = state.log[ymd(weekStart + i * DAY)];
    if (L) { weekS += solvedOf(L); weekH += hoursOf(L); if (hoursOf(L) > 0 || solvedOf(L) > 0) weekDays++; }
  }
  const mastered = Object.values(state.weeks).filter((v) => v === 2).length;
  const expected = Math.max(0, cal - 1);
  const delta = mastered - expected;
  const status = cal <= 1 ? "on" : delta <= -1 ? "behind" : delta >= 1 ? "ahead" : "on";
  const ratings = [...state.ratings].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const cfRating = ext?.cf?.lastSync && num(ext.cf.rating) > 0 ? num(ext.cf.rating) : null;
  const rating = cfRating ?? (ratings.length ? ratings[ratings.length - 1].rating : null);
  const line = validLine(plan?.targetLine) ? plan!.targetLine! : T().line;
  const target = interp(line, now.ms);
  const today: Log = state.log[ymd(now.ms)] ?? {};
  const yesterday: Log | null = state.log[ymd(now.ms - DAY)] ?? null;
  const has = (x: number) => { const L = state.log[ymd(x)]; return !!L && (hoursOf(L) > 0 || solvedOf(L) > 0); };
  let streak = 0; let d = now.ms; if (!has(d)) d -= DAY; while (has(d)) { streak++; d -= DAY; }
  let missed = 0; d = now.ms - DAY; while (d >= START_() && !has(d) && missed < 60) { missed++; d -= DAY; }
  const daysLeft = Math.max(0, Math.round((END_() - now.ms) / DAY));
  const dailyTarget = Math.max(1, Math.ceil(perWeek / 6));
  return {
    dayNo, cal, c, topics, perWeek, weekStart, weekS, weekH, weekDays, mastered, expected, delta, status,
    rating, ratings, target, today, yesterday, streak, missed, daysLeft, dailyTarget,
    words: Object.keys(state.words).length,
  };
}
type M = ReturnType<typeof metrics>;

const motivation = (m: M, k: number) => {
  // the owner's lines name his dates; for other users drop the date-specific ones and fix the day count
  const pool = T().uid ? MOTIVATION.filter((x) => !/тамыз|Тамыз|жазға/.test(x)) : MOTIVATION;
  return pool[((Math.max(0, m.dayNo) * 7) + k) % pool.length].replace("287 күндік", `${totalDays()} күндік`);
};
const statusLine = (m: M) =>
  m.status === "behind" ? `⚠️ Жоспардан ${Math.abs(m.delta)} апта артта қалып барасыз. Осы аптаның тақырыбын аяқтауға басымдық беріңіз.`
  : m.status === "ahead" ? `🚀 Жоспардан ${m.delta} апта алдасыз — қарқынды сақтаңыз.`
  : "✅ Жоспар бойынша келе жатырсыз.";
const ratingLine = (m: M) => m.rating === null ? "Рейтинг: әлі енгізілмеген (/rating 900)" : `Рейтинг: ${m.rating} · қазіргі межесі ≈ ${m.target} · мақсат 1600`;

// problem rating range for today: the topic's range, lifted to the student's real level
function levelRange(m: M, topic: number): [number, number] {
  const [lo0, hi0] = TOPICS[topic - 1][3].split("-").map(Number);
  const r = m.rating ?? 0;
  const base = Math.max(800, Math.round(r / 100) * 100);
  if (base <= lo0) return [lo0, hi0];
  return [base, Math.max(hi0, base + 200)];
}
const cfRangeLink = (topic: number, lo: number, hi: number) =>
  `https://codeforces.com/problemset?tags=${encodeURIComponent(TOPICS[topic - 1][2])},${lo}-${hi}`;

type Prob = { id: string; name: string; rating: number; url: string };
function todayTasks(m: M, probs: Prob[] = []): string[] {
  const main = m.topics[0];
  const [lo, hi] = levelRange(m, main);
  const tasks = [
    probs.length
      ? `Codeforces: «${title(main)}» (${lo}–${hi}) — бүгінгі ${probs.length} есеп:\n` + probs.map((p) => `   • ${p.id} ${p.name} (${p.rating}) ${p.url}`).join("\n")
      : `Codeforces: ${title(main)} — ${m.dailyTarget} есеп (${lo}–${hi}): ${cfRangeLink(main, lo, hi)}`,
    `Теория (20 мин): «${title(main)}» тақырыбы бойынша қысқа оқу`,
    `Сөздік: 5 жаңа сөз (${m.words}/60 жатталды)`,
    "Кешке: upsolve (сағат Codeforces бойынша өзі бағаланады)",
  ];
  if (m.topics.length > 1) tasks.splice(1, 0, `Қосымша тақырып: ${title(m.topics[1])} — 2 есеп: ${cfLink(m.topics[1])}`);
  return tasks;
}

// ---------- messages ----------
function contestsDigest(ext: Ext | null, hours: number): string[] {
  const nowSec = Date.now() / 1000;
  return (ext?.contests?.list ?? [])
    .filter((c) => relevantContest(c.name) && c.start > nowSec && c.start - nowSec <= hours * 3600)
    .map((c) => `• ${c.name} — ${fmtStart(c.start)} (${fmtDur(c.dur)}) https://codeforces.com/contests/${c.id}`);
}

function morningMsg(m: M, now: Now, dash: string, probs: Prob[] = [], ext: Ext | null = null): [string, string[]] {
  if (m.dayNo < 1) {
    const msg = `☀️ Қайырлы таң! Жоспар ${dateKk(START_())} күні басталады. Мақсат: ${dmy(END_())} дейін Codeforces Expert (1600).\nБүгін дайындал: компилятор, Codeforces (RU), ICPC N есебінің коды.\nДашборд: ${dash}`;
    return [msg, ["C++ ортасын тексеру", "Codeforces тілін RU ету", "ICPC N есебінің кодын табу"]];
  }
  const y = m.yesterday;
  const yh = hoursOf(y);
  const yLine = !y || (yh === 0 && solvedOf(y) === 0)
    ? "кеше ештеңе жазылмаған. Жоспар күн сайынғы 3 сағатпен ғана жұмыс істейді — бүгін соның орнын толтырыңыз."
    : `кеше ${yh} сағат${hoursTag(y)}, ${solvedOf(y)} есеп${autoOf(y)}${yh >= 3 ? " 👍" : " (мақсат — 3 сағат)"}.`;
  const tasks = todayTasks(m, probs);
  const digest = contestsDigest(ext, 36);
  const extra = now.dow === 6 ? "\n🏁 Бүгін 17:00-де AtCoder Beginner Contest — қатысыңыз." : now.dow === 0 ? "\n🧘 Бүгін жеңіл күн: upsolve және апта қорытындысы." : "";
  const msg = [
    `☀️ Қайырлы таң! ${m.dayNo}-күн / ${totalDays()} · Expert-ке ${m.daysLeft} күн қалды.`,
    `Нәтиже: ${yLine}`,
    `${m.cal}-апта: ${m.topics.map(title).join(" + ")}. Аптада ${m.weekS}/${m.perWeek} есеп, тағы ${Math.max(0, m.perWeek - m.weekS)} қалды.`,
    "",
    "Бүгінгі тапсырмалар:",
    ...tasks.map((t, i) => `${i + 1}) ${t}`),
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
  const t = m.today; const r = Array.isArray(t.r) ? t.r : [];
  const k = r.filter(Boolean).length;
  const s = solvedOf(t), h = hoursOf(t);
  if (h === 0 && s === 0 && k === 0) {
    const [lo, hi] = levelRange(m, m.topics[0]);
    return `⏰ 15:00. Бүгін әлі ештеңе жоқ: Codeforces-те бүгін шешім жіберілмеген.\nЕң кіші қадам: қазір 25 минут — 2 есеп: ${cfRangeLink(m.topics[0], lo, hi)}\nExpert-ке ${m.daysLeft} күн қалды. ${motivation(m, 1)}`;
  }
  const next = s < m.dailyTarget ? `тағы ${m.dailyTarget - s} есеп` : !r[2] ? "upsolve және жазба" : !r[0] ? "сөздік пен теория" : "дашбордты жаңарту";
  return `👌 Жақсы бастама! Бүгін: ${h} сағат${hoursTag(t)}, ${s} есеп${autoOf(t)}, чек-тізім ${k}/4.\nКелесі қадам: ${next}.\n${motivation(m, 1)}`;
}

function eveningMsg(m: M, now: Now, state: State): string {
  if (m.dayNo < 1) return "🌙 Ертең таңертең жоспар басталады. Ерте жатып, 07:00-дегі тапсырмаларды күтіңіз.";
  const t = m.today; const r = Array.isArray(t.r) ? t.r : [];
  const h = hoursOf(t), s = solvedOf(t);
  const done = h >= 3 && s >= m.dailyTarget;
  const lines: string[] = [];
  if (!done) {
    const miss: string[] = [];
    if (h < 3) miss.push(`${Math.round((3 - h) * 10) / 10} сағат`);
    if (s < m.dailyTarget) miss.push(`${m.dailyTarget - s} есеп`);
    const notDone = ROUTINE.filter((_, i) => !r[i]);
    lines.push(`🔔 19:00 тексеру. Бүгін: ${h}/3 сағат${hoursTag(t)}, ${s}/${m.dailyTarget} есеп${autoOf(t)}.`);
    if (hoursTag(t)) lines.push("Сағат Codeforces бойынша бағаланды. Теорияға/upsolve-қа көп уақыт кетсе, «⏱ Сағатты түзету» батырмасын басыңыз.");
    lines.push(`Жетпей тұрғаны: ${miss.join(", ")}${notDone.length ? ` · чек-тізімде: ${notDone.join(", ")}` : ""}.`);
    lines.push("Әлі бірнеше сағат бар — қазір бастасаңыз үлгересіз.");
    if (h === 0 && s === 0 && m.missed >= 1) lines.push(`⚠️ Бұл ${m.missed + 1}-ші күн қатарынан бос. Осылай жалғасса, 1600 межесіне уақытында жетпейсіз — жоспар артқа ысырылады.`);
    else lines.push("287 күннің әрқайсысы есепте. Бүгінгіні жоғалтпаңыз.");
  } else {
    lines.push(`🏆 Бүгінгі норма орындалды: ${h} сағат${hoursTag(t)}, ${s} есеп. Керемет!`);
    lines.push(`Қатарынан ${m.streak} күн. Ертеңгі тапсырмалар 07:00-де келеді.`);
  }
  if (now.dow === 6 || now.dow === 0) {
    lines.push("");
    lines.push(`📅 Апта: ${m.weekS}/${m.perWeek} есеп${m.weekS >= m.perWeek ? " ✅" : ` — тағы ${m.perWeek - m.weekS} керек`}.`);
    const unfinished = m.topics.filter((n) => state.weeks[String(n)] !== 2);
    if (unfinished.length) lines.push(`Аптаның тақырыбы әлі «Меңгердім» емес: ${unfinished.map((n) => `${n}. ${title(n)}`).join(", ")}. Аяқтаған соң 📘 Тақырып батырмасын басыңыз.`);
  }
  return lines.join("\n");
}

// ---------- weekly re-plan ----------
function replan(state: State, m: M, now: Now, plan: Plan | null): { plan: Plan; reason: string; nextTopics: number[]; nextGoal: number } {
  const firstWeek = Math.max(1, m.cal + 1);
  const weeks: number[] = [];
  for (let w = firstWeek; w <= 41; w++) weeks.push(w);
  const unm = TOPICS.map((t) => t[0]).filter((n) => state.weeks[String(n)] !== 2);
  unm.sort((a, b) => {
    const la = state.weeks[String(a)] === 1 ? 0 : 1, lb = state.weeks[String(b)] === 1 ? 0 : 1;
    return la - lb || a - b;
  });
  let groups: number[][] = unm.map((n) => [n]);
  const R = weeks.length;
  let merged = 0;
  if (R > 0) {
    let cap = 2;
    while (groups.length > R) {
      let best = -1, bestScore = Infinity;
      for (let i = 0; i + 1 < groups.length; i++) {
        const size = groups[i].length + groups[i + 1].length;
        if (size > cap) continue;
        const score = [...groups[i], ...groups[i + 1]].reduce((acc, n) => acc + (REVIEW.has(n) ? 0.4 : 1), 0);
        if (score < bestScore) { bestScore = score; best = i; }
      }
      if (best < 0) { cap++; continue; }
      groups.splice(best, 2, [...groups[best], ...groups[best + 1]]);
      merged++;
    }
  }
  const schedule: Record<string, number[]> = {};
  weeks.forEach((w, i) => { schedule[String(w)] = groups[i] ?? (state.weeks["40"] !== 2 ? [40] : [41]); });

  // problem goals
  const avgOf = (wk: number) => {
    if (wk < 1) return null;
    const ws = START_() + (wk - 1) * 7 * DAY; let s = 0;
    for (let i = 0; i < 7; i++) s += solvedOf(state.log[ymd(ws + i * DAY)]);
    return s;
  };
  const a1 = avgOf(m.cal), a2 = avgOf(m.cal - 1);
  const vals = [a1, a2].filter((x): x is number => x !== null);
  const avg = vals.length ? vals.reduce((p, q) => p + q, 0) / vals.length : null;
  const curGoal = m.perWeek;
  const perWeek: Record<string, number> = {};
  let goalNote = "";
  const low = avg !== null && m.cal >= 1 && avg < 0.7 * curGoal;
  weeks.forEach((w, i) => {
    const def = phaseOf(w).per;
    if (low) {
      const start = Math.max(12, Math.round(avg! * 1.2));
      const v = i >= 3 ? def : Math.round(start + (def - start) * (i / 3));
      perWeek[String(w)] = Math.min(def, Math.max(12, v));
    } else perWeek[String(w)] = def;
  });
  if (low) goalNote = ` Апталық есеп мақсаты уақытша ${perWeek[String(firstWeek)]}-ке түсірілді, 3 аптада қалыпты деңгейге қайта көтеріледі.`;

  // target line: today → fixed end
  const r0 = m.rating ?? 358;
  const line: [string, number][] = [[ymd(now.ms), r0]];
  for (const cp of T().checkpoints) {
    const t = parseYmd(cp);
    if (t > now.ms) line.push([cp, Math.round((r0 + (GOAL - r0) * (t - now.ms) / (END_() - now.ms)) / 10) * 10]);
  }
  line.push([ymd(END_()), GOAL]);

  const behindBy = unm.filter((n) => n < firstWeek).length;
  let reason: string;
  if (merged > 0) reason = `${behindBy} тақырып артта қалды, сондықтан қайталау апталары жаңа тақырыптарға берілді және ${merged} аптада екі тақырып қатар өтеді.`;
  else if (behindBy > 0) reason = `${behindBy} тақырып артта қалды: олар келесі апталарға жылжытылды, буфер апталар есебінен мерзім өзгермейді.`;
  else if (unm.length < R) reason = "Жоспардан алдасыз: келесі тақырыптар ертерек басталады, қалған апталар әлсіз тақырыптарға беріледі.";
  else reason = "Жоспар өзгеріссіз: келесі тақырып уақытында басталады.";
  reason += goalNote;
  const nextTopics = schedule[String(firstWeek)] ?? [];
  return {
    plan: { updated: ymd(now.ms), reason, schedule, perWeek, targetLine: line },
    reason, nextTopics, nextGoal: perWeek[String(firstWeek)] ?? phaseOf(firstWeek).per,
  };
}

function weeklyMsg(m: M, state: State, rp: ReturnType<typeof replan>, dash: string, ext: Ext | null = null): string {
  let cfWeek = 0, acmpWeek = 0;
  for (let i = 0; i < 7; i++) { const L = state.log[ymd(m.weekStart + i * DAY)]; cfWeek += num(L?.cf); acmpWeek += num(L?.acmp); }
  const platform = [
    ext?.cf?.lastSync ? `Codeforces: аптада ${cfWeek} есеп AC · барлығы ${num(ext.cf.solvedTotal)} · рейтинг ${num(ext.cf.rating)} (max ${num(ext.cf.maxRating)})` : "",
    ext?.acmp?.lastSync && typeof ext.acmp.solved === "number" ? `acmp: аптада ${acmpWeek} есеп · барлығы ${ext.acmp.solved}${ext.acmp.place ? ` · орны ${ext.acmp.place}` : ""}` : "",
  ].filter(Boolean);
  const ws = m.weekStart; let r0: number | null = null;
  for (const r of m.ratings) if (parseYmd(r.date) < ws) r0 = r.rating;
  const rLine = m.rating === null ? "енгізілмеген" : r0 !== null && r0 !== m.rating ? `${r0} → ${m.rating}` : String(m.rating);
  const tStatus = m.topics.map((n) => `${title(n)} — ${state.weeks[String(n)] === 2 ? "меңгерілді ✅" : state.weeks[String(n)] === 1 ? "оқылып жатыр" : "басталмаған"}`).join("; ");
  return [
    `📊 ${m.cal}-апта қорытындысы`,
    `Есеп: ${m.weekS}/${m.perWeek} · Сағат: ${Math.round(m.weekH * 10) / 10} · Жұмыс күндері: ${m.weekDays}/7`,
    `Тақырып: ${tStatus}`,
    `Рейтинг: ${rLine}`,
    ...platform,
    "",
    `Жоспар: ${rp.reason}`,
    rp.nextTopics.length ? `Келесі апта (${m.cal + 1}-апта): ${rp.nextTopics.map(title).join(" + ")} · мақсат ${rp.nextGoal} есеп.` : "",
    "",
    `🎯 Мақсат өзгермейді: ${dmy(END_())} дейін Expert (1600). Қалды: ${m.daysLeft} күн.`,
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
    let probs: Prob[] = [];
    if (m.dayNo >= 1) {
      try {
        const main = m.topics[0];
        const [lo, hi] = levelRange(m, main);
        const solved = new Set(ext.cf?.solvedIds ?? []);
        const set = ext.problems?.sets?.find((x) => x.topic === main && x.lo === lo && x.hi === hi);
        const fromSet = (set?.list ?? []).filter((p) => !solved.has(p.id)).slice(0, Math.min(6, m.dailyTarget)).map((p) => ({
          id: p.id, name: p.name, rating: p.rating,
          url: `https://codeforces.com/problemset/problem/${p.id.replace(/[A-Z]\d*$/, "")}/${p.id.match(/[A-Z]\d*$/)?.[0] ?? ""}`,
        }));
        probs = fromSet.length ? fromSet : await pickProblems(TOPICS[main - 1][2], lo, hi, Math.min(6, m.dailyTarget), solved, ymd(now.ms));
      } catch (e) { console.error("pickProblems", e); }
    }
    [message, tasks] = morningMsg(m, now, dash, probs, ext);
    picksToday = probs.map((p) => p.id);
  }
  else if (kind === "midday") message = middayMsg(m, dash);
  else if (kind === "evening") message = eveningMsg(m, now, state);
  else {
    if (m.dayNo < 1) message = `📊 Жоспар жақында басталады. Бірінші апталық қорытынды ${dateKk(START_() + 6 * DAY)} күні келеді.`;
    else {
      const rp = replan(state, m, now, plan);
      await putDoc("plan", rp.plan);
      message = weeklyMsg(m, state, rp, dash, ext);
    }
  }
  const kb = kind === "weekly"
    ? { inline_keyboard: [[{ text: "📘 Тақырыпты белгілеу", callback_data: "t:menu" }, { text: "🗓 Жаңа жоспар", callback_data: "x:plan" }]] }
    : m.dayNo >= 1 ? quickKb() : undefined;
  const res = await send(cfg, message, kb);
  await writeCoach(kind, m, now, message, tasks, kind === "morning" && picksToday.length ? picksToday : undefined);
  return { sent: !!res?.ok, kind };
}

// ---------- platform sync + contest notices (every 10 min) ----------
const COMMANDS = [
  { command: "start", description: "Батырмаларды көрсету" },
  { command: "today", description: "Бүгінгі тапсырмалар" },
  { command: "status", description: "Қазіргі жағдай" },
  { command: "plan", description: "Алдағы апталар" },
  { command: "contests", description: "Жақын жарыстар" },
  { command: "cf", description: "Codeforces және acmp" },
  { command: "help", description: "Қалай қолдану керек" },
];
const COMMANDS_VERSION = 3;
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
    rating !== null ? `Қазіргі рейтинг: ${rating} · Expert-ке ${Math.max(0, GOAL - rating)} қалды. Жарыс күні — бүгінгі негізгі жаттығу.` : "",
  ].filter(Boolean).join("\n");
}
function contestAnnounceMsg(c: Contest) {
  return `📢 Жаңа жарыс: ${c.name}\n${fmtStart(c.start)} · ${fmtDur(c.dur)}\nАлдын ала тіркеліп қойыңыз: https://codeforces.com/contestRegistration/${c.id}\nБасталарға 1 сағат қалғанда тағы ескертемін.`;
}
function ratingChangeMsg(ch: any, m: M | null) {
  const d = ch.rating - (ch.old ?? 0);
  return `📈 Рейтинг жаңарды: ${ch.old ?? "?"} → ${ch.rating} (${d >= 0 ? "+" : ""}${d})\n${ch.name}\nExpert-ке ${Math.max(0, GOAL - ch.rating)} қалды.${m ? ` Қазіргі межесі ≈ ${m.target}.` : ""}\nЖарыстағы шешпеген есептерді ертең upsolve жасаңыз — рейтингтің келесі өсуі сол жерде.`;
}

async function runSync(force: boolean) {
  const cfg = await getConfig();
  const now = nowAlmaty();
  const ext: Ext = (await getDoc("ext")) ?? {};
  let state = normalize(await getDoc("state"));
  // a registered user without a verified account sees no platform data (no stale or someone else's numbers)
  if (T().uid && !cfg.cf_handle) { delete ext.cf; delete ext.problems; }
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
    let plan: Plan | null = await getDoc("plan");
    if (plan && !plan.schedule && !plan.targetLine) plan = null;
    const m = metrics(state, plan, now, ext);
    const wanted = (m.topics.length ? m.topics : [1]).slice(0, 2).map((t) => {
      const [lo, hi] = levelRange(m, Math.min(41, Math.max(1, t)));
      const T = TOPICS[Math.min(41, Math.max(1, t)) - 1];
      return { topic: T[0], title: T[1], tag: T[2], lo, hi };
    });
    await syncProblemSets(ext, wanted, force);
  } catch (e) { errors.push(String(e)); console.error(e); }
  try { state = normalize((await syncAcmp(cfg.acmp_id, ext, state, now.ms, force, patchState, acmpRpc(ext))).state); } catch (e) { errors.push(String(e)); console.error(e); }
  try {
    const c = await syncContests(ext, force);
    const nowSec = Date.now() / 1000;
    const daytime = now.hh >= 8 && now.hh < 22;
    const rating = ext.cf?.lastSync ? num(ext.cf.rating) : null;
    for (const x of c.list ?? []) {
      if (!relevantContest(x.name)) continue;
      const dt = x.start - nowSec;
      const n = c.notified![String(x.id)] ?? {};
      if (dt > 0 && dt <= 75 * 60 && !n.hour) { msgs.push(contestHourMsg(x, rating)); n.hour = 1; n.announce = 1; }
      else if (dt > 75 * 60 && dt <= 48 * 3600 && !n.announce && daytime) { msgs.push(contestAnnounceMsg(x)); n.announce = 1; }
      c.notified![String(x.id)] = n;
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
      await send(cfg, "🆕 Бот жаңартылды: енді командаларды жазудың қажеті жоқ — төмендегі батырмаларды басыңыз 👇\n\n" + HELP_SHORT, MAIN_KB);
    }
  }
  await putDoc("ext", ext);
  for (const t of msgs) await send(cfg, t);
  return { notices: msgs.length, errors };
}

// ---------- telegram commands ----------
const HELP_SHORT = [
  "⏱ Сағат — Codeforces-тегі шешімдеріңіздің уақытына қарап өзі бағаланады; теория/upsolve-қа көп уақыт кетсе, бір басумен түзетіңіз",
  "➕ Есеп — Codeforces/acmp-тан тыс шешкен есептерді қосу (CF мен acmp өзі саналады)",
  "☑️ Чек-тізім — бүгінгі 4 қадамды белгілеу",
  "📘 Тақырып — аптаның тақырыбын «меңгердім» деп белгілеу",
  "📋 Бүгін · 📊 Статус · 🗓 Жоспар · 🏁 Жарыстар · 👤 CF / acmp",
].join("\n");
const HELP = [
  "🤖 Expert-ке жол жаттықтырушысы",
  "",
  "Төмендегі батырмаларды басыңыз:",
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

function daySummary(m: M): string {
  const t = m.today; const h = hoursOf(t), s = solvedOf(t);
  const done = h >= 3 && s >= m.dailyTarget;
  return `📅 Бүгін: ${h} сағат${hoursTag(t)}, ${s} есеп${autoOf(t)}\nАпта: ${m.weekS}/${m.perWeek} есеп\n` +
    (done ? "🏆 Бүгінгі норма орындалды!" : `Нормаға дейін: ${h < 3 ? `${Math.round((3 - h) * 10) / 10} сағат` : ""}${h < 3 && s < m.dailyTarget ? ", " : ""}${s < m.dailyTarget ? `${m.dailyTarget - s} есеп` : ""}`);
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
    const r = Array.isArray(cur.r) ? [...cur.r] : [false, false, false, false];
    if (a !== "menu") {
      if (a === "all") r.splice(0, 4, true, true, true, true); else { const i = Number(a); if (i >= 0 && i < 4) r[i] = !r[i]; }
      cur.r = r; await patchState(["log", today], cur);
      toast = `☑️ ${r.filter(Boolean).length}/4`;
    } else fresh = true;
    text = `☑️ Бүгінгі чек-тізім: ${r.filter(Boolean).length}/4${r.every(Boolean) ? " — бәрі орындалды 🎉" : ""}`; kb = checkKb(r);
  } else if (kind === "t") {
    const m = metrics(state, plan, now, ext);
    let weeks = state.weeks;
    if (a !== "menu") {
      const n = Number(a), v = Number(b);
      if (n >= 1 && n <= 41 && [0, 1, 2].includes(v)) {
        const st = await patchState(["weeks", String(n)], v === 0 ? null : v);
        weeks = st.weeks;
        toast = v === 2 ? "✅ Меңгерілді!" : v === 1 ? "📖 Оқылып жатыр" : "↩️ Тазаланды";
      }
    } else fresh = true;
    const mastered = Object.values(weeks).filter((v) => v === 2).length;
    text = `📘 ${m.cal >= 1 ? `${m.cal}-аптаның тақырыбы` : "1-аптаның тақырыбы"} · меңгерілгені ${mastered}/41`;
    kb = topicKb(m.topics, weeks);
  } else if (kind === "x") {
    fresh = true;
    const out = await handleCommand(a === "plan" ? "/plan" : "/today");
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
        `Рейтинг: ${cf.rating} (max ${cf.maxRating}) · Expert-ке ${Math.max(0, GOAL - num(cf.rating))} қалды`,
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
      const r = Array.isArray(stateNow.log[today]?.r) ? stateNow.log[today].r! : [false, false, false, false];
      return { text: `☑️ Бүгінгі чек-тізім: ${r.filter(Boolean).length}/4`, kb: checkKb(r) };
    }
    case "/topicmenu": {
      const m = metricsX(stateNow, plan, now);
      const mastered = Object.values(stateNow.weeks).filter((v) => v === 2).length;
      return { text: `📘 ${Math.max(1, m.cal)}-аптаның тақырыбы · меңгерілгені ${mastered}/41`, kb: topicKb(m.topics, stateNow.weeks) };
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
      const idx = args[0]?.toLowerCase() === "all" ? [1, 2, 3, 4] : args.map(Number).filter((x) => x >= 1 && x <= 4);
      if (!idx.length) return { text: `☑️ Бүгінгі чек-тізім: ${r.filter(Boolean).length}/4`, kb: checkKb(r) };
      idx.forEach((i) => (r[i - 1] = true));
      cur.r = r;
      await patchState(["log", today], cur);
      return { text: `☑️ Бүгінгі чек-тізім: ${r.filter(Boolean).length}/4`, kb: checkKb(r) };
    }
    case "/topic": {
      const n = parseNum(args[0]);
      const map: Record<string, number> = { "2": 2, done: 2, "1": 1, learning: 1, "0": 0, reset: 0 };
      const v = args[1] === undefined ? 2 : map[args[1].toLowerCase()];
      if (!(Number.isInteger(n) && n >= 1 && n <= 41) || v === undefined) {
        const m = metricsX(stateNow, plan, now);
        return { text: "📘 Аптаның тақырыбы:", kb: topicKb(m.topics, stateNow.weeks) };
      }
      await patchState(["weeks", String(n)], v === 0 ? null : v);
      return `📘 ${n}. ${title(n)} — ${v === 2 ? "меңгердім ✅" : v === 1 ? "оқып жатырмын" : "басталмады"}.`;
    }
    case "/rating": {
      const v = parseNum(args[0]);
      if (!(Number.isInteger(v) && v >= 0 && v <= 4000)) return "Формат: /rating 950 [жарыс аты]. Әдетте рейтинг Codeforces-тен өзі келеді.";
      const ratings = [...stateNow.ratings, { date: today, rating: v, name: args.slice(1).join(" ").trim() }];
      await patchState(["ratings"], ratings);
      const prev = stateNow.ratings.length ? [...stateNow.ratings].sort((a, b) => (a.date < b.date ? -1 : 1)).at(-1)!.rating : null;
      const diff = prev === null ? "" : ` (${v - prev >= 0 ? "+" : ""}${v - prev})`;
      return `📈 Рейтинг сақталды: ${v}${diff}. Expert-ке ${Math.max(0, GOAL - v)} қалды.`;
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
        `📍 ${m.dayNo >= 1 ? `${m.dayNo}-күн, ${m.cal}-апта` : `Жоспар ${dateKk(START_())} күні басталады`} · Expert-ке ${m.daysLeft} күн`,
        ratingLine(m),
        `Тақырыптар: ${m.mastered}/41 меңгерілді · ${statusLine(m)}`,
        daySummary(m),
        `Қатарынан: ${m.streak} күн`,
      ].join("\n");
    }
    case "/today": {
      const m = metricsX(stateNow, plan, now);
      const coach = (await getDoc("coach")) ?? {};
      const fromMorning = coach.history?.some((h: any) => h.date === today && h.kind === "таңғы") && Array.isArray(coach.tasks) && coach.tasks.length;
      const tasks: string[] = fromMorning ? coach.tasks : todayTasks(m);
      return { text: "📋 Бүгінгі тапсырмалар:\n" + tasks.map((x, i) => `${i + 1}) ${x}`).join("\n") + "\n\n" + daySummary(m), kb: quickKb() };
    }
    case "/plan": {
      const m = metricsX(stateNow, plan, now);
      const lines: string[] = ["🗓 Алдағы апталар:"];
      for (let w = Math.max(1, m.cal); w <= Math.min(41, Math.max(1, m.cal) + 3); w++) {
        const s = plan?.schedule?.[String(w)];
        const tp = Array.isArray(s) && s.length ? s : [w];
        lines.push(`${w}-апта: ${tp.map((n) => `${n}. ${title(n)}${stateNow.weeks[String(n)] === 2 ? " ✅" : ""}`).join(" + ")}`);
      }
      if (plan?.reason) lines.push("", `Соңғы өзгеріс: ${plan.reason}`);
      lines.push("", `🎯 Мақсат өзгермейді: ${dmy(END_())} дейін Expert (1600).`);
      return lines.join("\n");
    }
    default:
      return { text: "Төмендегі батырмаларды басыңыз 👇 немесе сағат пен есепті жазыңыз: 3 6", kb: MAIN_KB };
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
        const users = await forUsers(() => runSync(false), (p) => !!p.cf_handle, t0);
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
