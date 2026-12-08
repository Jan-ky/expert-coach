// Practice on past Codeforces rounds (Div. 4 / 3 / 2):
//   - today's mixed problems: six letters chosen by the student's level, each from a different round;
//   - the upsolve list: problems the student did not solve in rounds they took part in (live or virtual);
//   - a weekly virtual-round suggestion.
// The problems come from the public.cf_problems table (built daily in the database from the Codeforces API).
import { type Ext, cfApi, sleep } from "./ext.ts";

// level by rating: the six letters of the day (average problem ratings: Div 4 C≈870 D≈1070 E≈1300 F≈1550 G≈1630,
// Div 3 B≈920 C≈1140 D≈1400 E≈1650 F≈1930, Div 2 A≈910 B≈1200 C≈1550 D≈1930)
export const STAGES = [
  { n: 1, upTo: 1000, slots: ["4C", "3B", "2A", "4D", "3C", "4E"] },
  { n: 2, upTo: 1200, slots: ["2A", "4D", "3C", "2B", "4E", "3D"] },
  { n: 3, upTo: 1400, slots: ["3C", "2B", "4E", "3D", "2C", "4F"] },
  { n: 4, upTo: 1600, slots: ["2B", "3D", "4F", "3E", "2C", "2C"] },
  { n: 5, upTo: 1e9, slots: ["2C", "3E", "4G", "2C", "3F", "2D"] },
];
// a slot whose rounds are used up (Div. 4 has few rounds) borrows from the closest letter of another division
const FALLBACK: Record<string, string> = {
  "4C": "3B", "4D": "3C", "4E": "3D", "4F": "2C", "4G": "3E",
  "3B": "2A", "3C": "2B", "3D": "2B", "3E": "2C", "3F": "2D",
  "2A": "3B", "2B": "3C", "2C": "3E", "2D": "3F",
};
export const stageOf = (r: number | null | undefined) => STAGES.find((s) => (r ?? 0) < s.upTo) ?? STAGES[STAGES.length - 1];
// "Div 4 C–E · Div 3 B–C · Div 2 A"
export function stageLabel(slots: string[]) {
  const out: string[] = [];
  for (const d of ["4", "3", "2"]) {
    const ls = [...new Set(slots.filter((s) => s[0] === d).map((s) => s.slice(1)))].sort();
    if (!ls.length) continue;
    const run = ls.every((l, i) => !i || l.charCodeAt(0) === ls[i - 1].charCodeAt(0) + 1);
    out.push(`Div ${d} ${ls.length > 2 && run ? ls[0] + "–" + ls[ls.length - 1] : ls.join(ls.length === 2 && run ? "–" : ", ")}`);
  }
  return out.join(" · ");
}

const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
type Row = { id: string; cid: number; idx: string; name: string; rating: number | null; contest: string | null; t: number | null };
export type DailyItem = { id: string; name: string; rating: number | null; div: string; idx: string; contest: string };
export type UpItem = { id: string; cid: number; idx: string; name: string; rating: number | null; contest: string; type: string; tried: boolean; ok: boolean };
// Monday-based week number (2024-01-01 was a Monday)
export const weekKey = (dayMs: number) => Math.floor((dayMs - Date.UTC(2024, 0, 1)) / (7 * 86_400_000));

// deno-lint-ignore no-explicit-any
export async function syncPractice(sb: any, ext: Ext, rating: number | null, today: string, todayMs: number, seed: string, count = 6) {
  const solved = new Set(ext.cf?.solvedIds ?? []);
  const parts = ext.cf?.parts ?? [];
  const partIds = new Set(parts.map((p) => p.cid));
  const st = stageOf(rating);
  const slotRows: Record<string, Row[]> = {};
  const rowsOf = async (slot: string) => {
    if (!slotRows[slot]) {
      const { data, error } = await sb.from("cf_problems").select("id,cid,idx,name,rating,contest,t")
        .eq("div", slot[0]).eq("idx", slot.slice(1)).order("t", { ascending: false }).limit(150);
      if (error) throw error;
      slotRows[slot] = data ?? [];
    }
    return slotRows[slot];
  };

  // 1) today's problems: fixed for the day once chosen
  if (ext.daily?.date !== today || !ext.daily.items?.length) {
    const items: DailyItem[] = [], used = new Set<number>(), taken = new Set<string>();
    // the level's six letters, repeated or cut to the person's daily norm
    const slots = Array.from({ length: count }, (_, i) => st.slots[i % st.slots.length]);
    for (const slot of slots) {
      for (const s of [slot, FALLBACK[slot]].filter(Boolean)) {
        const pool = (await rowsOf(s)).filter((p) => !solved.has(p.id) && !partIds.has(p.cid) && !used.has(p.cid) && !taken.has(p.id));
        if (!pool.length) continue;
        pool.sort((a, b) => hash(seed + today + a.id) - hash(seed + today + b.id));
        const p = pool[0];
        used.add(p.cid); taken.add(p.id);
        items.push({ id: p.id, name: p.name, rating: p.rating ?? null, div: s[0], idx: p.idx, contest: p.contest ?? "" });
        break;
      }
    }
    if (items.length) ext.daily = { date: today, stage: st.n, items };
  }

  // 2) a virtual round for the week: a Div. 4 / 3 round for the first levels, then Div. 3 / 2
  const wk = weekKey(todayMs);
  if (ext.virtual?.week !== wk) {
    const div = st.n <= 2 ? (wk % 2 ? "3" : "4") : st.n === 3 ? (wk % 2 ? "2" : "3") : "2";
    const rows = await rowsOf(div + "A");
    const pool = rows.filter((p) => !partIds.has(p.cid) && !solved.has(p.id)).slice(0, 40);
    pool.sort((a, b) => hash(seed + wk + a.id) - hash(seed + wk + b.id));
    if (pool[0]) ext.virtual = { week: wk, cid: pool[0].cid, name: pool[0].contest ?? "", div };
  }

  // 3) upsolve: in each recent round, every problem up to one past the last letter solved in it, plus the ones
  //    attempted there; problems far above the student's level are left out. Solved ones drop off (kept for the
  //    rest of the day as done).
  const nowSec = Math.floor(Date.now() / 1000);
  const recent = parts.filter((p) => p.at > nowSec - 45 * 86400).slice(0, 12);
  const items: UpItem[] = [];
  if (recent.length) {
    const { data, error } = await sb.from("cf_problems").select("id,cid,idx,name,rating,contest").in("cid", recent.map((p) => p.cid));
    if (error) throw error;
    const by: Record<number, Row[]> = {};
    for (const r of (data ?? []) as Row[]) (by[r.cid] ??= []).push(r);
    // a round not in the table yet (the table is rebuilt at night): read its problems once from the standings
    const extra = (ext.roundCache ??= {});
    let fetched = 0;
    for (const p of recent) {
      if (by[p.cid]) { delete extra[p.cid]; continue; }
      if (!extra[p.cid] && fetched < 2) {
        try {
          if (fetched) await sleep(2100);
          const s = await cfApi("contest.standings", { contestId: p.cid, from: 1, count: 1 });
          extra[p.cid] = { name: s.contest?.name ?? "", probs: (s.problems ?? []).map((q: any) => [q.index, q.name, q.rating ?? null]) };
        } catch (_) { /* tried again on the next sync */ }
        fetched++;
      }
      const e = extra[p.cid];
      if (e) by[p.cid] = e.probs.map(([idx, name, r]) => ({ id: p.cid + idx, cid: p.cid, idx, name, rating: r, contest: e.name, t: null }));
    }
    const today = new Set(ext.cf?.todayIds ?? []);
    const cap = Math.max(800, rating ?? 0) + 500;
    for (const p of recent) {
      const probs = (by[p.cid] ?? []).slice().sort((a, b) => a.idx.localeCompare(b.idx, "en", { numeric: true }));
      let last = -1;
      probs.forEach((q, i) => { if ((p.ok ?? []).includes(q.idx)) last = i; });
      probs.forEach((q, i) => {
        const tried = (p.tried ?? []).includes(q.idx);
        if (i > last + 1 && !tried) return;
        if (q.rating && q.rating > cap && !tried) return;
        const ok = solved.has(q.id);
        if (ok && !today.has(q.id)) return;
        if ((p.ok ?? []).includes(q.idx)) return;
        items.push({ id: q.id, cid: p.cid, idx: q.idx, name: q.name, rating: q.rating ?? null, contest: q.contest ?? "", type: p.type, tried, ok });
      });
    }
  }
  ext.upsolve = { at: nowSec, items: items.slice(0, 15) };
  return { stage: st.n };
}
