// AI for the web app: the browser sends Gemini-format `contents` (+ optional tool declarations),
// this function checks the signed-in owner, counts a daily limit and calls Gemini with the key from secrets.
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
    const names: string[] = r.ok ? ((await r.json()).models || [])
      .filter((m: any) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m: any) => String(m.name).replace(/^models\//, "")) : [];
    const ver = (n: string) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || "0");
    const stable = names.filter(n => /^gemini-\d/.test(n) && !/(preview|exp|tts|image|live|audio|embedding|thinking)/.test(n)).sort((a, b) => ver(b) - ver(a));
    const flash = stable.filter(n => /flash/.test(n) && !/lite/.test(n)), lite = stable.filter(n => /flash-lite/.test(n));
    modelCache = { at: Date.now(), list: [...flash.slice(0, 3), ...lite.slice(0, 2)] };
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
  if (conf.owner_uid !== uid) return json({ error: "not_owner" }, 403);
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) return json({ error: "no_key", message: "GEMINI_API_KEY is not set in Supabase secrets" }, 500);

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

  const call = (mod: string) => fetch(`${API}/models/${mod}:generateContent`, {
    method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(payload),
  });
  let r: Response | null = null, out: any = {}, model = "";
  for (const mod of await models(key, tier === "quick")) {
    model = mod;
    r = await call(mod);
    out = await r.json().catch(() => ({}));
    if (r.ok || ![404, 429, 500, 503].includes(r.status)) break;
  }
  if (!r || !r.ok) {
    const st = r ? r.status : 0;
    const code = st === 429 || st === 503 ? "rate_limited" : st === 400 ? "bad_request" : "upstream_error";
    return json({ error: code, message: out?.error?.message?.slice(0, 300) || String(st) }, st === 429 || st === 503 ? 429 : 502);
  }
  const cand = out.candidates?.[0];
  if (!cand?.content?.parts?.length) return json({ error: cand?.finishReason === "SAFETY" ? "refused" : "empty_completion" }, 502);
  return json({ content: cand.content, model, used: used + 1, limit });
});
