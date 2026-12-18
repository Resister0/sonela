// Uptime watch (7 Dec 2026): every 5 minutes (cron in wrangler.toml) this Worker asks echoclip.link's health check,
// its update route and two pages. A check that fails is tried again 30 s later in the same run; still failing = down.
// The first run that finds something down posts once to the private alert channel (secret ALERT_WEBHOOK), and once
// more when it's back ("back after N min"). What's down is kept in the STATS database (table uptime).
// Never counted as a visit or a PC: the update check's user agent starts with "node" (echo-cloud answers checks by
// hand without counting them), the pages are plain GETs (visits are counted by the page's own script).

export const CHECKS = [
  { name: "echoclip.link health", url: "https://echoclip.link/health", json: true },
  { name: "Echo update check", url: "https://echoclip.link/update/windows/x86_64/2.0.0", ok: [200, 204] },
  { name: "echoclip.link home page", url: "https://echoclip.link/" },
  { name: "Community page (database)", url: "https://echoclip.link/clips" },
  // 18 Dec 2026: /health answers without the database now, so a slow database shows as its own line
  { name: "echoclip.link database", url: "https://echoclip.link/health/db", json: true },
];
const AGENT = "node-sonela-uptime";
const TABLE = "CREATE TABLE IF NOT EXISTS uptime (name TEXT PRIMARY KEY, since INTEGER NOT NULL)";

/// one check: "" = fine, else what went wrong
export async function probe(c, get = fetch, ms = 10000) {
  try {
    const r = await get(c.url, { headers: { "user-agent": AGENT }, signal: AbortSignal.timeout(ms), redirect: "manual" });
    if (!(c.ok || [200]).includes(r.status)) {
      // the database check says why it failed ("database: no answer in 8 s")
      const j = c.json ? await r.json().catch(() => null) : null;
      return (j && typeof j.why === "string" && j.why.slice(0, 120)) || `HTTP ${r.status}`;
    }
    if (c.json) {
      const j = await r.json().catch(() => null);
      if (!j || j.ok !== true) return "health check didn't say ok";
    }
    return "";
  } catch (e) {
    return (e && e.name === "TimeoutError") ? "no answer in 10 s" : String((e && e.message) || e).slice(0, 80);
  }
}

/// down now: [{name, why}] after a second try for the ones that failed
export async function downNow(checks = CHECKS, get = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const first = await Promise.all(checks.map(async (c) => ({ c, why: await probe(c, get) })));
  const bad = first.filter((x) => x.why);
  if (!bad.length) return [];
  await wait(30000);
  const again = await Promise.all(bad.map(async (x) => ({ name: x.c.name, why: await probe(x.c, get) })));
  return again.filter((x) => x.why);
}

/// what to post: what went down since the last run, what came back (with how long it was down)
export function changes(down, was, nowS) {
  const isDown = new Set(down.map((d) => d.name));
  const wentDown = down.filter((d) => !was.has(d.name));
  const back = [...was].filter(([n]) => !isDown.has(n)).map(([name, since]) => ({ name, mins: Math.max(1, Math.round((nowS - since) / 60)) }));
  return { wentDown, back };
}

export function message({ wentDown, back }) {
  const lines = [];
  if (wentDown.length) lines.push("**Down** (checked twice, 30 s apart):", ...wentDown.map((d) => `- ${d.name}: ${d.why}`),
    "What to do: see the runbook");
  if (back.length) lines.push(...back.map((b) => `**Back**: ${b.name} (down about ${b.mins} min)`));
  return lines.join("\n");
}

export async function runUptime(env, nowS = Math.floor(Date.now() / 1000), get = fetch, post = fetch, wait) {
  if (!env.STATS) return null;
  await env.STATS.prepare(TABLE).run();
  const was = new Map(((await env.STATS.prepare("SELECT name, since FROM uptime").all()).results || []).map((r) => [r.name, r.since]));
  const down = await downNow(CHECKS, get, wait);
  const ch = changes(down, was, nowS);
  for (const d of ch.wentDown) await env.STATS.prepare("INSERT OR REPLACE INTO uptime (name, since) VALUES (?, ?)").bind(d.name, nowS).run();
  for (const b of ch.back) await env.STATS.prepare("DELETE FROM uptime WHERE name = ?").bind(b.name).run();
  const text = message(ch);
  if (text && env.ALERT_WEBHOOK) {
    const r = await post(env.ALERT_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "Sonela uptime", content: text, allowed_mentions: { parse: [] } }) }).catch(() => null);
    if (!r || !r.ok) console.log("uptime: post failed", r && r.status);
  }
  return { down, ...ch, text };
}
