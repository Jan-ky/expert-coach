// External platforms: Codeforces (API), acmp.ru (profile page), upcoming contests.
export const DAY = 86_400_000;
export const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const parseYmd = (s: string) => { const [y, m, d] = s.split("-").map(Number); return Date.UTC(y, m - 1, d); };
export const almatyDate = (sec: number) => ymd(Math.floor((sec * 1000 + 5 * 3600_000) / DAY) * DAY);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const n0 = (x: unknown) => (typeof x === "number" && isFinite(x) ? x : Number(x) || 0);

export type Contest = { id: number; name: string; start: number; dur: number };
export type ProbRow = { id: string; name: string; rating: number; tags: string[]; cnt: number };
export type ProblemSet = { topic: number; title: string; tag: string; lo: number; hi: number; list: ProbRow[] };
export type Ext = {
  cf?: {
    handle?: string; rating?: number; maxRating?: number; rank?: string; solvedTotal?: number;
    solvedIds?: string[]; triedIds?: string[]; byDate?: Record<string, number>; tags?: Record<string, number>; lastSync?: number;
  };
  problems?: { key?: string; fetched?: number; sets?: ProblemSet[] };
  acmp?: {
    id?: string; solved?: number; unsolved?: number; place?: string | null; rating?: string | null;
    byDate?: Record<string, number>; baseline?: number; lastSync?: number; error?: string;
  };
  contests?: { list?: Contest[]; fetched?: number; notified?: Record<string, Record<string, number>> };
  commandsVersion?: number;
};

const WEEKDAYS = ["жексенбі", "дүйсенбі", "сейсенбі", "сәрсенбі", "бейсенбі", "жұма", "сенбі"];
const MONTHS = ["қаңтар", "ақпан", "наурыз", "сәуір", "мамыр", "маусым", "шілде", "тамыз", "қыркүйек", "қазан", "қараша", "желтоқсан"];
export function fmtStart(sec: number) {
  const d = new Date(sec * 1000 + 5 * 3600_000);
  const hh = String(d.getUTCHours()).padStart(2, "0"), mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${WEEKDAYS[d.getUTCDay()]} ${hh}:${mm}`;
}
export const fmtDur = (sec: number) => { const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return m ? `${h} сағ ${m} мин` : `${h} сағ`; };
export const relevantContest = (name: string) => !/Kotlin/i.test(name) && !/\(Div\. 1\)/.test(name);

export async function cfApi(method: string, params: Record<string, string | number>): Promise<any> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(`https://codeforces.com/api/${method}?${qs}`, { headers: { "user-agent": "expert-coach/1.0" } });
    const j = await r.json().catch(() => null);
    if (j?.status === "OK") return j.result;
    last = j?.comment ?? `HTTP ${r.status}`;
    if (/limit/i.test(last) || r.status >= 500) { await sleep(2200); continue; }
    break;
  }
  throw new Error(`cf ${method}: ${last}`);
}

type Patch = (path: string[], value: unknown) => Promise<any>;

// Estimated hours of work from submission times on one day: submissions less than 45 min apart form one
// session; a session lasts from its first to its last submission plus 25 min of reading/thinking before
// the first one. Rounded to 0.5 h, capped at 8 h.
export function estimateHours(times: number[]): number {
  const t = [...times].sort((a, b) => a - b);
  if (!t.length) return 0;
  let total = 0, start = t[0], prev = t[0];
  for (let i = 1; i < t.length; i++) {
    if (t[i] - prev > 45 * 60) { total += prev - start + 25 * 60; start = t[i]; }
    prev = t[i];
  }
  total += prev - start + 25 * 60;
  return Math.min(8, Math.round(total / 1800) / 2);
}

// Returns new rating changes found (for notifications) and the updated state.
export async function syncCF(handle: string | undefined, ext: Ext, state: any, nowMs: number, force: boolean, patch: Patch) {
  const out = { state, changes: [] as any[], ran: false };
  if (!handle) return out;
  const cf = ext.cf ?? {};
  const nowSec = Math.floor(Date.now() / 1000);
  if (!force && cf.lastSync && cf.handle === handle && nowSec - cf.lastSync < 9 * 60) return out;
  const info = (await cfApi("user.info", { handles: handle }))[0];
  await sleep(2100);
  const subs = await cfApi("user.status", { handle, from: 1, count: 3000 });
  await sleep(2100);
  const rch = await cfApi("user.rating", { handle });
  const first: Record<string, { t: number; tags: string[] }> = {};
  for (const s of subs) {
    if (s.verdict !== "OK" || !s.problem) continue;
    const k = `${s.problem.contestId ?? ""}${s.problem.index}`;
    if (!first[k] || s.creationTimeSeconds < first[k].t) first[k] = { t: s.creationTimeSeconds, tags: s.problem.tags ?? [] };
  }
  const tried = new Set<string>();
  for (const s of subs) {
    if (!s.problem || s.verdict === "OK" || s.verdict === "TESTING" || s.verdict === "COMPILATION_ERROR") continue;
    const k = `${s.problem.contestId ?? ""}${s.problem.index}`;
    if (!first[k]) tried.add(k);
  }
  const byDate: Record<string, number> = {}, tags: Record<string, number> = {};
  for (const v of Object.values(first)) {
    const d = almatyDate(v.t);
    byDate[d] = (byDate[d] ?? 0) + 1;
    for (const tg of v.tags) tags[tg] = (tags[tg] ?? 0) + 1;
  }
  const times: Record<string, number[]> = {};
  for (const s of subs) { const d = almatyDate(s.creationTimeSeconds); (times[d] ??= []).push(s.creationTimeSeconds); }
  let st = state;
  for (const d of new Set([...Object.keys(byDate), ...Object.keys(times)])) {
    if (parseYmd(d) < nowMs - 21 * DAY) continue;
    const n = byDate[d] ?? 0, ha = estimateHours(times[d] ?? []);
    const L = st.log?.[d] ?? {};
    if (n0(L.cf) !== n || n0(L.ha) !== ha) st = await patch(["log", d], { ...L, cf: n, ha });
  }
  const known = new Set((st.ratings ?? []).map((r: any) => r.contestId).filter(Boolean));
  const add = (rch as any[]).filter((c) => !known.has(c.contestId)).map((c) => ({
    date: almatyDate(c.ratingUpdateTimeSeconds), rating: c.newRating, name: c.contestName,
    contestId: c.contestId, old: c.oldRating, src: "cf",
  }));
  if (add.length) st = await patch(["ratings"], [...(st.ratings ?? []), ...add]);
  ext.cf = {
    handle, rating: info.rating ?? 0, maxRating: info.maxRating ?? 0, rank: info.rank ?? "unrated",
    solvedTotal: Object.keys(first).length, solvedIds: Object.keys(first), triedIds: [...tried], byDate, tags, lastSync: nowSec,
  };
  out.state = st; out.changes = add; out.ran = true;
  return out;
}

export function parseAcmpId(s: string) {
  const m = s.match(/id=(\d+)/) ?? s.match(/^\s*(\d{1,9})\s*$/);
  return m ? m[1] : null;
}

// acmp.ru refuses connections from Edge Functions, so the page is fetched by the database
// (pg_net, rpc "acmp_request") and parsed there (rpc "acmp_parse"); results arrive on a later run.
type Rpc = (name: string) => Promise<any>;
export async function syncAcmp(id: string | undefined, ext: Ext, state: any, todayMs: number, force: boolean, patch: Patch, rpc: Rpc) {
  const out = { state, ran: false };
  if (!id) return out;
  const a: any = ext.acmp ?? {};
  const nowSec = Math.floor(Date.now() / 1000);
  if (force || a.reqFor !== id || !a.lastReqAt || nowSec - a.lastReqAt > 110 * 60) {
    await rpc("acmp_request");
    a.lastReqAt = nowSec; a.reqFor = id;
    if (force) {
      for (let i = 0; i < 8; i++) { await sleep(1500); const p = await rpc("acmp_parse"); if (p && !p.pending) break; }
    }
  }
  const p = await rpc("acmp_parse");
  if (!p || p.pending || a.reqFor !== id) { ext.acmp = a; return out; }
  if (p.status !== 200 || typeof p.solved !== "number") { ext.acmp = { ...a, error: p.status ? `acmp жауабы ${p.status}` : "профиль табылмады" }; return out; }
  if (p.req === a.req && typeof a.solved === "number") { ext.acmp = a; return out; }
  const solved = Number(p.solved);
  const unsolved = Number(p.unsolved ?? 0);
  const firstTime = a.id !== id || typeof a.solved !== "number";
  const byDate = firstTime ? {} : { ...(a.byDate ?? {}) };
  let st = state;
  if (!firstTime && solved > (a.solved ?? 0)) {
    const today = ymd(todayMs);
    byDate[today] = (byDate[today] ?? 0) + (solved - (a.solved ?? 0));
    st = await patch(["log", today], { ...(st.log?.[today] ?? {}), acmp: byDate[today] });
  }
  const clean = (x: unknown) => (typeof x === "string" && x.trim() ? x.replace(/\s+/g, " ").trim() : null);
  ext.acmp = {
    id, solved, unsolved, place: clean(p.place), rating: clean(p.rating), byDate,
    baseline: firstTime ? solved : a.baseline, lastSync: nowSec,
    ...({ req: p.req, reqFor: id, lastReqAt: a.lastReqAt } as any),
  };
  out.state = st; out.ran = true;
  return out;
}

export async function syncContests(ext: Ext, force: boolean) {
  const c = ext.contests ?? {};
  const nowSec = Math.floor(Date.now() / 1000);
  if (force || !c.fetched || nowSec - c.fetched > 50 * 60) {
    const list = await cfApi("contest.list", { gym: "false" });
    c.list = (list as any[]).filter((x) => x.phase === "BEFORE")
      .map((x) => ({ id: x.id, name: x.name, start: x.startTimeSeconds, dur: x.durationSeconds }))
      .sort((a, b) => a.start - b.start).slice(0, 20);
    c.fetched = nowSec;
  }
  c.notified = c.notified ?? {};
  const ids = new Set((c.list ?? []).map((x) => String(x.id)));
  for (const k of Object.keys(c.notified)) if (!ids.has(k)) delete c.notified[k];
  ext.contests = c;
  return c;
}

// Problem tables for the dashboard: the most-solved Codeforces problems of each current topic in the
// student's rating range (Russian names). Refreshed when the topic/range changes or every 12 hours.
export async function syncProblemSets(ext: Ext, wanted: { topic: number; title: string; tag: string; lo: number; hi: number }[], force: boolean) {
  const key = wanted.map((w) => `${w.topic}:${w.tag}:${w.lo}-${w.hi}`).join("|");
  const cur = ext.problems ?? {};
  const nowSec = Math.floor(Date.now() / 1000);
  if (!force && cur.key === key && cur.fetched && nowSec - cur.fetched < 12 * 3600) return false;
  const sets: ProblemSet[] = [];
  for (const w of wanted) {
    if (sets.length) await sleep(2100);
    const res = await cfApi("problemset.problems", { tags: w.tag, lang: "ru" });
    const cnt: Record<string, number> = {};
    for (const st of res.problemStatistics as any[]) cnt[`${st.contestId}${st.index}`] = st.solvedCount;
    const list = (res.problems as any[])
      .filter((p) => typeof p.rating === "number" && p.rating >= w.lo && p.rating <= w.hi && p.contestId && !(p.tags ?? []).includes("*special"))
      .map((p) => ({ id: `${p.contestId}${p.index}`, name: p.name, rating: p.rating, tags: p.tags ?? [], cnt: cnt[`${p.contestId}${p.index}`] ?? 0 }))
      .sort((a, b) => b.cnt - a.cnt).slice(0, 60);
    sets.push({ ...w, list });
  }
  ext.problems = { key, fetched: nowSec, sets };
  return true;
}

const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

// Pick concrete unsolved Codeforces problems for today's topic and level.
export async function pickProblems(tag: string, lo: number, hi: number, count: number, solved: Set<string>, seed: string) {
  const res = await cfApi("problemset.problems", { tags: tag });
  const pool = (res.problems as any[]).filter((p) =>
    typeof p.rating === "number" && p.rating >= lo && p.rating <= hi && p.contestId &&
    !solved.has(`${p.contestId}${p.index}`) && !(p.tags ?? []).includes("*special"));
  pool.sort((a, b) => hash(seed + a.contestId + a.index) - hash(seed + b.contestId + b.index));
  return pool.slice(0, count).map((p) => ({
    id: `${p.contestId}${p.index}`, name: p.name, rating: p.rating,
    url: `https://codeforces.com/problemset/problem/${p.contestId}/${p.index}`,
  }));
}
