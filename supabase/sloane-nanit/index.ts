// Sloane-it: Nanit motion/sound poller + sleep inference.
// Uses Nanit's unofficial cloud API (same endpoints as the aionanit library).
import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const NANIT = "https://api.nanit.com";
const NH = { "nanit-api-version": "1", "User-Agent": "Nanit/767 CFNetwork/1498.700.2 Darwin/23.6.0", "Content-Type": "application/json" };
const TZ = "America/Denver";
const MIN = 60_000;
// Tunables
const QUIET = 20 * MIN;          // quiet this long after activity => asleep
const SETTLE = 45 * MIN;         // look-back window for settling activity
const SETTLE_MIN = 2;            // events needed in that window
const COOLDOWN = 60 * MIN;       // no auto "down" this soon after a wake
const MIN_SLEEP = 15 * MIN;      // ignore activity this soon after going down
const RESETTLE = 45 * MIN;       // night: sounds this soon after "down" push bedtime later
const DOWN_WINDOWS = [[11 * 60, 16 * 60], [18 * 60, 23 * 60]]; // local minutes

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, x-family-code", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function cfg(key: string) { const { data } = await db.from("sloane_sleep_config").select("value").eq("key", key).maybeSingle(); return data?.value ?? null; }
async function setCfg(key: string, value: string) { await db.from("sloane_sleep_config").upsert({ key, value, updated_at: new Date().toISOString() }); }
const localMin = (d: Date) => { const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(d); const g = (t: string) => Number(p.find((x) => x.type === t)?.value); return g("hour") * 60 + g("minute"); };
const inDownWindow = (d: Date) => { const m = localMin(d); return DOWN_WINDOWS.some(([a, b]) => m >= a && m <= b); };
const isNightStart = (d: Date) => { const m = localMin(d); return m >= 17 * 60 || m < 5 * 60; };
const inMorning = (d: Date) => { const m = localMin(d); return m >= 5 * 60 + 45 && m < 12 * 60; };

async function nanitLogin(body: Record<string, unknown>) {
  const r = await fetch(`${NANIT}/login`, { method: "POST", headers: NH, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
async function refresh() {
  const access = await cfg("nanit_access"), rt = await cfg("nanit_refresh");
  if (!rt) throw new Error("not connected");
  const r = await fetch(`${NANIT}/tokens/refresh`, { method: "POST", headers: { ...NH, Authorization: access ?? "" }, body: JSON.stringify({ refresh_token: rt }) });
  if (r.status === 404 || r.status === 401) { await setCfg("nanit_error", "Nanit sign-in expired. Reconnect."); throw new Error("refresh expired"); }
  const j = await r.json();
  if (!j.access_token) throw new Error(`refresh failed ${r.status}`);
  await setCfg("nanit_access", j.access_token); await setCfg("nanit_refresh", j.refresh_token);
  return j.access_token as string;
}
async function nanitGet(path: string) {
  let token = await cfg("nanit_access");
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${NANIT}${path}`, { headers: { ...NH, Authorization: token ?? "" } });
    if (r.status === 401 && i === 0) { token = await refresh(); continue; }
    if (!r.ok) throw new Error(`Nanit ${path} HTTP ${r.status}`);
    return await r.json();
  }
}

async function infer(now: Date) {
  const log: string[] = [];
  const since = new Date(now.getTime() - 24 * 60 * MIN).toISOString();
  const { data: evs } = await db.from("sloane_nanit_events").select("type,at").gte("at", since).order("at");
  const E = (evs ?? []).map((e) => ({ type: e.type as string, t: new Date(e.at) }));
  const { data: open } = await db.from("sloane_sleep_sessions").select("*").is("ended_at", null).maybeSingle();
  if (open) {
    let start = new Date(open.started_at).getTime();
    const night = isNightStart(new Date(start));
    const upAfter = Number(await cfg("auto_up_after") ?? 0);
    for (const e of E) {
      const t = e.t.getTime();
      if (t <= start || t <= upAfter) continue;
      // Night: sounds within the first 45 min mean she was still settling, so move bedtime later.
      if (night && open.source === "auto" && t - start <= RESETTLE) {
        start = t;
        await db.from("sloane_sleep_sessions").update({ started_at: e.t.toISOString(), updated_at: now.toISOString() }).eq("id", open.id);
        await setCfg("auto_down_after", String(t));
        log.push(`bedtime moved to ${e.t.toISOString()}`);
        continue;
      }
      if (t <= start + MIN_SLEEP) continue;
      // Night: ignore overnight stirring; first sound after 5:45 AM ends the night.
      if (night && !inMorning(e.t)) continue;
      await db.from("sloane_sleep_sessions").update({ ended_at: e.t.toISOString(), updated_at: now.toISOString(), note: "auto wake" }).eq("id", open.id);
      await setCfg("auto_up_after", String(t));
      log.push(`auto up at ${e.t.toISOString()}`);
      break;
    }
    return log;
  }
  if (!E.length) return log;
  const L = E[E.length - 1].t;
  if (now.getTime() - L.getTime() < QUIET) return log;
  const { data: last } = await db.from("sloane_sleep_sessions").select("ended_at").not("ended_at", "is", null).order("ended_at", { ascending: false }).limit(1).maybeSingle();
  const lastEnd = last ? new Date(last.ended_at).getTime() : 0;
  const downAfter = Number(await cfg("auto_down_after") ?? 0);
  if (L.getTime() <= lastEnd + COOLDOWN || L.getTime() <= downAfter) return log;
  if (!inDownWindow(L)) { log.push("quiet, but outside sleep windows"); return log; }
  const settle = E.filter((e) => e.t.getTime() >= L.getTime() - SETTLE).length;
  if (settle < SETTLE_MIN) { log.push("quiet, but not enough settling activity"); return log; }
  await db.from("sloane_sleep_sessions").insert({ started_at: L.toISOString(), source: "auto" });
  await setCfg("auto_down_after", String(L.getTime()));
  log.push(`auto down at ${L.toISOString()}`);
  return log;
}

async function poll() {
  const baby = await cfg("nanit_baby_uid");
  if (!baby) throw new Error("not connected");
  const j = await nanitGet(`/babies/${baby}/messages?limit=50`);
  const msgs = (j?.messages ?? []) as Array<Record<string, unknown>>;
  const rows = msgs.filter((m) => m.time && m.type).map((m) => {
    const t = Number(m.time); const at = new Date(t > 1e12 ? t : t * 1000);
    return { id: `${m.type}-${m.time}`, type: String(m.type), at: at.toISOString(), raw: m };
  });
  if (rows.length) await db.from("sloane_nanit_events").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
  await setCfg("nanit_last_poll", new Date().toISOString());
  await setCfg("nanit_error", "");
  const auto = (await cfg("auto_enabled")) === "true";
  const log = auto ? await infer(new Date()) : ["auto-logging off (collecting events only)"];
  return { fetched: rows.length, types: [...new Set(rows.map((r) => r.type))], log };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const code = await cfg("family_code");
  if (!code || req.headers.get("x-family-code") !== code) return json({ error: "unauthorized" }, 401);
  try {
    const b = req.method === "POST" ? await req.json().catch(() => ({})) : { action: "status" };
    if (b.action === "login") {
      const body: Record<string, unknown> = { email: b.email, password: b.password };
      if (b.mfa_token) { body.mfa_token = b.mfa_token; body.mfa_code = b.mfa_code; }
      const { status, j } = await nanitLogin(body);
      if (j.mfa_token) return json({ mfa: true, mfa_token: j.mfa_token });
      if (!j.access_token) return json({ error: j.message || j.error || `Nanit login failed (HTTP ${status})` }, 400);
      await setCfg("nanit_access", j.access_token); await setCfg("nanit_refresh", j.refresh_token);
      const bj = await nanitGet("/babies");
      const babies = (bj?.babies ?? []) as Array<{ uid: string; name?: string }>;
      if (!babies.length) return json({ error: "Signed in, but no camera found on this Nanit account." }, 400);
      await setCfg("nanit_baby_uid", babies[0].uid);
      await setCfg("nanit_baby_name", babies[0].name ?? "");
      const p = await poll().catch((e) => ({ error: String(e.message ?? e) }));
      return json({ ok: true, baby: babies[0].name ?? "", poll: p });
    }
    if (b.action === "poll") return json(await poll());
    if (b.action === "disconnect") { for (const k of ["nanit_access", "nanit_refresh", "nanit_baby_uid"]) await db.from("sloane_sleep_config").delete().eq("key", k); return json({ ok: true }); }
    // status
    const since = new Date(Date.now() - 24 * 60 * MIN).toISOString();
    const { data: ev } = await db.from("sloane_nanit_events").select("type,at").gte("at", since).order("at", { ascending: false });
    const counts: Record<string, number> = {};
    for (const e of ev ?? []) counts[e.type] = (counts[e.type] ?? 0) + 1;
    return json({ connected: !!(await cfg("nanit_refresh")), baby: await cfg("nanit_baby_name"), last_poll: await cfg("nanit_last_poll"), error: await cfg("nanit_error"), auto: (await cfg("auto_enabled")) === "true", events_24h: counts, last_event: ev?.[0]?.at ?? null });
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    await setCfg("nanit_error", msg).catch(() => {});
    return json({ error: msg }, 500);
  }
});
