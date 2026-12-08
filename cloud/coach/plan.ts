// A registered user's own path: their goal rank, their deadline (or an estimated one), their hours.
// The same code runs in the coach (imported) and in the web app (web_build.py copies the part between the markers
// and drops the ": any" annotations), so the site and the bot always show one plan.
// @@PLAN-START
const PLAN_DAY = 86400000;
// the ranks a user can aim for
const GOAL_RANKS = [[1200, "Pupil"], [1400, "Specialist"], [1600, "Expert"], [1900, "Candidate Master"], [2100, "Master"]];
// rating points per 30 days in each band at 18 hours a week (3 h × 6 days); slower higher up
const PLAN_PACE = [[1200, 200], [1400, 100], [1600, 70], [1900, 45], [1e9, 30]];
const goalRankName = (g: any) => { const x = GOAL_RANKS.find((r) => r[0] === +g); return x ? String(x[1]) : String(g); };
const utcYmd = (ms: any) => { const d = new Date(ms); return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0"); };
const ymdUtc = (s: any) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return Date.UTC(y, m - 1, d); };
// p: { start_date, start_rating, goal_rating, goal_date|null, hours_day, days_week }
function planFor(p: any) {
  const start = ymdUtc(p.start_date);
  const r0 = Math.max(0, Math.round(+p.start_rating || 0));
  const goal = +p.goal_rating || 1600;
  const hours = Math.min(12, Math.max(0.5, +p.hours_day || 3));
  const days = Math.min(7, Math.max(1, Math.round(+p.days_week || 6)));
  const f = Math.min(1.6, Math.max(0.35, hours * days / 18));
  // estimated days for each rank band on the way from the start rating to the goal
  const segs = [];
  // a new account's rating climbs fast in the first rated rounds: below 400 is counted as 400
  let r = Math.max(r0, 400), acc = 0;
  for (const [top, pace] of PLAN_PACE) {
    if (r >= goal) break;
    if (r >= top) continue;
    const to = Math.min(top, goal);
    acc += (to - r) / (pace * f) * 30;
    segs.push([to, acc]);
    r = to;
  }
  const est = Math.max(28, Math.ceil(acc));
  const end = p.goal_date ? ymdUtc(p.goal_date) : start + est * PLAN_DAY;
  const span = Math.max(PLAN_DAY, end - start);
  // the rating line: the start rating the day before the start, each rank boundary on the way, the goal on the end date
  const line = [[utcYmd(start - PLAN_DAY), r0]];
  const total = acc || 1;
  segs.forEach(([to, at], i) => { if (i < segs.length - 1) line.push([utcYmd(start + Math.round(span * at / total / PLAN_DAY) * PLAN_DAY), to]); });
  line.push([utcYmd(end), goal]);
  // about two problems an hour, from 2 to 8 a day
  const daily = Math.min(8, Math.max(2, Math.round(hours * 2)));
  const ratio = span / PLAN_DAY / est;
  return {
    start, end, goal, rank: goalRankName(goal), r0, hours, days, daily, perWeek: daily * days, est,
    estEnd: start + est * PLAN_DAY, line, checkpoints: line.slice(1, -1).map((x) => String(x[0])),
    realism: ratio >= 0.85 ? "ok" : ratio >= 0.6 ? "tight" : "unreal",
  };
}
// @@PLAN-END
export { GOAL_RANKS, goalRankName, planFor };
