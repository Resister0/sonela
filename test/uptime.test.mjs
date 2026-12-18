// Uptime watch: a check fails only after a second try, down and back are each posted once, and the checks can't be
// counted as a PC (their user agent is one echo-cloud answers without counting).
import { test } from "node:test";
import assert from "node:assert/strict";
import { probe, downNow, changes, message, runUptime, CHECKS } from "../src/uptime.js";

const res = (status, body) => ({ status, json: async () => body });
const noWait = async () => {};

test("a check: status, the health answer, no answer", async () => {
  const health = CHECKS[0];
  assert.equal(await probe(health, async () => res(200, { ok: true })), "");
  assert.equal(await probe(health, async () => res(200, { ok: false })), "health check didn't say ok");
  assert.equal(await probe(CHECKS[1], async () => res(204)), "");
  assert.equal(await probe(CHECKS[2], async () => res(502)), "HTTP 502");
  assert.equal(await probe(CHECKS[2], async () => { throw new Error("network down"); }), "network down");
});

test("the database check says why it failed", async () => {
  const db = CHECKS.find((c) => c.url.endsWith("/health/db"));
  assert.equal(await probe(db, async () => res(200, { ok: true, ms: 40 })), "");
  assert.equal(await probe(db, async () => res(503, { ok: false, why: "database: no answer in 8 s" })), "database: no answer in 8 s");
  assert.equal(await probe(db, async () => res(503, null)), "HTTP 503");
});

test("the update check never counts: its agent is one echo-cloud answers by hand", async () => {
  let agent = "";
  await probe(CHECKS[1], async (_u, o) => { agent = o.headers["user-agent"]; return res(204); });
  assert.match(agent, /^(curl|wget|python|httpie|powershell|go-http|node)/i);
});

test("one failed try is not down", async () => {
  let n = 0;
  const flaky = async () => (n++ === 0 ? res(500) : res(200, { ok: true }));
  assert.deepEqual(await downNow([CHECKS[0]], flaky, noWait), []);
  assert.deepEqual(await downNow([CHECKS[2]], async () => res(503), noWait), [{ name: CHECKS[2].name, why: "HTTP 503" }]);
});

test("down and back are told once", () => {
  const was = new Map([["A", 1000]]);
  assert.deepEqual(changes([{ name: "A", why: "x" }], was, 2000), { wentDown: [], back: [] });
  assert.deepEqual(changes([], was, 1000 + 600), { wentDown: [], back: [{ name: "A", mins: 10 }] });
  const c = changes([{ name: "B", why: "HTTP 502" }], new Map(), 5);
  assert.match(message(c), /\*\*Down\*\*[\s\S]*- B: HTTP 502/);
});

test("a whole run with the database: posted when it goes down and when it's back", async () => {
  const rows = new Map();
  const STATS = { prepare(q) {
    const st = { args: [], bind(...a) { st.args = a; return st; },
      async run() { if (/INSERT OR REPLACE/.test(q)) rows.set(st.args[0], st.args[1]); if (/DELETE/.test(q)) rows.delete(st.args[0]); return {}; },
      async all() { return { results: [...rows].map(([name, since]) => ({ name, since })) }; } };
    return st;
  } };
  const sent = [];
  const post = async (_u, o) => { sent.push(JSON.parse(o.body).content); return { ok: true }; };
  const env = { STATS, ALERT_WEBHOOK: "https://discord.example/hook" };
  const down = async (u) => (u.endsWith("/clips") ? res(500) : u.endsWith("/health") ? res(200, { ok: true }) : res(200));
  await runUptime(env, 1000, down, post, noWait);
  await runUptime(env, 1300, down, post, noWait);
  const up = async (u) => (u.endsWith("/health") ? res(200, { ok: true }) : res(200));
  await runUptime(env, 1900, up, post, noWait);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /Down[\s\S]*Community page/);
  assert.match(sent[1], /Back.*Community page.*15 min/);
});
