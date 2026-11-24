// AI for the web app: the browser sends Gemini-format `contents` (+ optional tool declarations),
// this function checks the signed-in user, counts a daily limit and calls Gemini with that user's own key (owner: project secret).
// Tool calls are executed by the page (they read the owner's data through dash_* functions) and sent back as functionResponse parts.
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });
const API = "https://generativelanguage.googleapis.com/v1beta";
let modelCache: { at: number; list: string[] } | null = null;

// candidate models, best first: secret GEMINI_MODEL, then the newest stable "flash" models, then "flash-lite".
// A busy model (503/429/500) falls through to the next one.
async function models(key: string, quickFirst: boolean): Promise<string[]> {
  if (!modelCache || Date.now() - modelCache.at > 6 * 3600e3) {
    const r = await fetch(`${API}/models?pageSize=200`, { headers: { "x-goog-api-key": key } });
    // a user's bad key must not poison the shared model list
    if (!r.ok) return ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
    const names: string[] = r.ok ? ((await r.json()).models || [])
      .filter((m: any) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m: any) => String(m.name).replace(/^models\//, "")) : [];
    const ver = (n: string) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || "0");
    const stable = names.filter(n => /^gemini-\d/.test(n) && !/(preview|exp|tts|image|live|audio|embedding|thinking)/.test(n)).sort((a, b) => ver(b) - ver(a));
    const flash = stable.filter(n => /flash/.test(n) && !/lite/.test(n)), lite = stable.filter(n => /flash-lite/.test(n));
    // newest flash first, then lite, then older flash models (often less busy when the newest are overloaded)
    modelCache = { at: Date.now(), list: [...flash.slice(0, 3), ...lite.slice(0, 2), ...flash.slice(3, 5)] };
    if (!modelCache.list.length) modelCache.list = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
  }
  const fixed = Deno.env.get(quickFirst ? "GEMINI_MODEL_QUICK" : "GEMINI_MODEL");
  let list = [...modelCache.list];
  if (quickFirst) list = [...list.filter(n => /lite/.test(n)), ...list.filter(n => !/lite/.test(n))];
  return fixed ? [fixed, ...list.filter(n => n !== fixed)] : list;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await sb.auth.getUser(jwt);
  const uid = u?.user?.id;
  if (!uid) return json({ error: "auth" }, 401);
  const { data: cfg } = await sb.from("config").select("key, value").in("key", ["owner_uid", "ai_daily_limit"]);
  const conf = Object.fromEntries((cfg || []).map((r: any) => [r.key, r.value]));
  // every signed-in user brings their own Gemini key (kept encrypted in Vault); the owner falls back to the project secret
  const { data: own } = await sb.rpc("user_gemini_key", { u: uid });
  const key = (typeof own === "string" && own) || (conf.owner_uid === uid ? Deno.env.get("GEMINI_API_KEY") : "");
  if (!key) return json({ error: "no_key", message: "Add your Gemini API key in Settings" }, 400);

  // daily limit (Almaty date)
  const day = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
  const limit = Number(conf.ai_daily_limit || 200);
  const { data: row } = await sb.from("ai_usage").select("n").eq("uid", uid).eq("day", day).maybeSingle();
  const used = row?.n || 0;
  if (used >= limit) return json({ error: "rate_limited", message: `daily limit ${limit}` }, 429);
  await sb.from("ai_usage").upsert({ uid, day, n: used + 1 });

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const { contents, tools, system, tier, asJson } = body || {};
  if (!Array.isArray(contents) || !contents.length) return json({ error: "no_contents" }, 400);
  if (JSON.stringify(contents).length > 400_000) return json({ error: "prompt_too_large" }, 413);

  const payload: any = { contents, generationConfig: { temperature: 0.4, maxOutputTokens: 8192 } };
  if (system) payload.systemInstruction = { parts: [{ text: String(system) }] };
  if (Array.isArray(tools) && tools.length) payload.tools = [{ functionDeclarations: tools }];
  if (asJson) payload.generationConfig.responseMimeType = "application/json";

  // speed: Gemini 3 models get low "thinking" (if a model rejects it, the call is repeated without); a model that
  // hangs is dropped after 25 s, and the whole answer stops trying after ~100 s
  const call = async (mod: string, light: boolean) => {
    const gc = light && /^gemini-3/.test(mod) ? { ...payload.generationConfig, thinkingConfig: { thinkingLevel: "low" } } : payload.generationConfig;
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 25_000);
    try {
      return await fetch(`${API}/models/${mod}:generateContent`, {
        method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify({ ...payload, generationConfig: gc }), signal: ac.signal,
      });
    } finally { clearTimeout(tm); }
  };
  const t0 = Date.now();
  let r: Response | null = null, out: any = {}, model = "";
  for (const mod of await models(key, tier === "quick")) {
    if (Date.now() - t0 > 100_000) break;
    model = mod;
    try { r = await call(mod, true); } catch (_) { r = null; out = { error: { message: "timeout" } }; continue; }
    out = await r.json().catch(() => ({}));
    if (r.status === 400 && /thinking|invalid argument/i.test(String(out?.error?.message || ""))) {
      try { r = await call(mod, false); out = await r.json().catch(() => ({})); } catch (_) { r = null; continue; }
    }
    if (r.ok || ![404, 429, 500, 503].includes(r.status)) break;
  }
  if (!r || !r.ok) {
    const st = r ? r.status : 0;
    const badKey = /api key/i.test(String(out?.error?.message || "")) || st === 401 || st === 403;
    const busy = st === 503 || st === 500 || st === 0 || /high demand|overloaded|timeout/i.test(String(out?.error?.message || ""));
    const code = badKey ? "bad_key" : busy ? "busy" : st === 429 ? "rate_limited" : st === 400 ? "bad_request" : "upstream_error";
    return json({ error: code, message: out?.error?.message?.slice(0, 300) || String(st) }, st === 429 || st === 503 ? 429 : 502);
  }
  const cand = out.candidates?.[0];
  if (!cand?.content?.parts?.length) return json({ error: cand?.finishReason === "SAFETY" ? "refused" : "empty_completion" }, 502);
  return json({ content: cand.content, model, used: used + 1, limit });
});
