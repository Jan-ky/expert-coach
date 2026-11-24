// Account ownership check for the web app. A signed-in user proves a Codeforces or acmp account is theirs by
// submitting anything (any verdict) to a randomly picked problem after the check starts; only then is the account used.
//   POST /verify {kind: "cf"|"acmp", action: "start"|"check"}   Authorization: Bearer <user JWT>
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// easy, well-known problems; any new submission to the given one counts
const CF = ["4A", "71A", "158A", "231A", "282A", "112A", "263A", "339A", "281A", "236A", "266A", "50A", "118A", "546A", "977A", "791A", "617A", "59A", "677A", "467A"];
const ACMP = Array.from({ length: 20 }, (_, i) => i + 1);
const WINDOW = 1800; // seconds to make the submission
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];

async function cf(method: string, qs: string) {
  const r = await fetch(`https://codeforces.com/api/${method}?${qs}`, { headers: { "user-agent": "expert-coach/1.0" } });
  return await r.json().catch(() => null);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await sb.auth.getUser(jwt);
  const uid = u?.user?.id;
  if (!uid) return json({ error: "auth" }, 401);
  const body = await req.json().catch(() => ({}));
  const kind = body?.kind, action = body?.action;
  if (!["cf", "acmp"].includes(kind) || !["start", "check"].includes(action)) return json({ error: "bad_request" }, 400);

  const { data: pr } = await sb.from("profiles").select("*").eq("uid", uid).maybeSingle();
  if (!pr) return json({ error: "no_profile" }, 400);
  const claim: string | null = kind === "cf" ? pr.cf_claim : pr.acmp_claim;
  if (!claim) return json({ error: "no_claim" }, 400);
  const same = (a?: string | null) => !!a && (kind === "cf" ? a.toLowerCase() === claim.toLowerCase() : a === claim);
  if (same(kind === "cf" ? pr.cf_handle : pr.acmp_id)) return json({ ok: true, verified: true });

  // one account, one person: the owner's accounts and accounts verified by others are taken
  const { data: cfgRows } = await sb.from("config").select("key,value").in("key", ["cf_handle", "acmp_id", "cron_secret"]);
  const conf: Record<string, string> = Object.fromEntries((cfgRows ?? []).map((r: any) => [r.key, r.value]));
  if (same(kind === "cf" ? conf.cf_handle : conf.acmp_id)) return json({ error: "taken" }, 409);
  const others = kind === "cf"
    ? await sb.from("profiles").select("uid").ilike("cf_handle", claim.replace(/[\\%_]/g, (m) => "\\" + m)).neq("uid", uid)
    : await sb.from("profiles").select("uid").eq("acmp_id", claim).neq("uid", uid);
  if ((others.data ?? []).length) return json({ error: "taken" }, 409);

  const now = Math.floor(Date.now() / 1000);
  const ver: Record<string, any> = { ...(pr.verify ?? {}) };

  if (action === "start") {
    if (kind === "cf") {
      const j = await cf("user.info", "handles=" + encodeURIComponent(claim));
      if (j?.status !== "OK") return json({ error: "cf_not_found" }, 400);
    }
    // a restart while the window is still open keeps the same problem, so a submission already made still counts
    const prev = ver[kind];
    if (prev && prev.target === claim && now - prev.at < WINDOW) return json({ ok: true, problem: prev.problem, at: prev.at, expires: prev.at + WINDOW });
    const ch: Record<string, unknown> = { target: claim, problem: kind === "cf" ? pick(CF) : pick(ACMP), at: now };
    if (kind === "acmp") {
      // remember the newest submission before the check: only submissions after it count
      const { data: rid } = await sb.rpc("acmp_status_request", { aid: claim }); ch.rid = rid;
      for (let i = 0; i < 10; i++) {
        await sleep(1200);
        const p = (await sb.rpc("acmp_status_parse", { rid })).data;
        if (p && !p.pending) { if (Array.isArray(p.rows)) ch.base = p.rows.length ? Math.max(...p.rows.map((x: any) => Number(x.id))) : 0; break; }
      }
    }
    ver[kind] = ch;
    await sb.from("profiles").update({ verify: ver, updated_at: new Date().toISOString() }).eq("uid", uid);
    return json({ ok: true, problem: ch.problem, at: now, expires: now + WINDOW });
  }

  const ch = ver[kind];
  if (!ch || ch.target !== claim) return json({ error: "no_challenge" }, 400);
  if (now - ch.at > WINDOW) return json({ error: "expired" }, 400);
  let found = false;
  if (kind === "cf") {
    const j = await cf("user.status", `handle=${encodeURIComponent(claim)}&from=1&count=30`);
    if (j?.status !== "OK") return json({ error: "cf_unavailable" }, 502);
    found = (j.result as any[]).some((s) =>
      `${s.problem?.contestId ?? ""}${s.problem?.index ?? ""}` === ch.problem && s.creationTimeSeconds >= ch.at - 60);
  } else {
    let baseMax = typeof ch.base === "number" ? ch.base : 0;
    if (typeof ch.base !== "number" && ch.rid) {
      const base = (await sb.rpc("acmp_status_parse", { rid: ch.rid })).data;
      if (Array.isArray(base?.rows) && base.rows.length) baseMax = Math.max(...base.rows.map((x: any) => Number(x.id)));
    }
    const { data: rid2 } = await sb.rpc("acmp_status_request", { aid: claim });
    let p: any = null;
    for (let i = 0; i < 12; i++) { await sleep(1500); p = (await sb.rpc("acmp_status_parse", { rid: rid2 })).data; if (p && !p.pending) break; }
    if (!p || p.pending || p.status !== 200) return json({ error: "acmp_unavailable" }, 502);
    found = (p.rows as any[]).some((x) => Number(x.id) > baseMax && Number(x.task) === Number(ch.problem));
  }
  if (!found) return json({ error: "not_found" }, 404);

  delete ver[kind];
  const { error } = await sb.rpc("profile_set_verified", { u: uid, kind, val: claim, ver });
  if (error) return json({ error: /duplicate|unique/i.test(error.message) ? "taken" : "save_failed" }, 409);
  // first data for the newly verified account
  if (conf.cron_secret) {
    const run = fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/coach/cron?kind=sync&force=1&uid=${uid}`, {
      method: "POST", headers: { "content-type": "application/json", "x-cron-secret": conf.cron_secret }, body: "{}",
    }).catch(() => null);
    try { (globalThis as any).EdgeRuntime?.waitUntil(run); } catch (_) { /* best effort */ }
  }
  return json({ ok: true, verified: true });
});
