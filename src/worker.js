// sonela.app: the pages are static files (public/). This small script only handles the apps' downloads, their update
// checks, the download buttons on /aimdot, the "What's new" lists on the app pages and the daily counts. No cookies,
// nothing about one visitor or one person is stored: only numbers per day (see "counts" below).
//
//   /<aimdot|lasso>/download/<windows|windows-portable|linux|linux-tar>  -> 302 to the file in the app's release "latest"
//   /<aimdot|lasso>/update/<windows|linux>/<arch>/<current version>       -> 204 = nothing to install (x-<app>-why: current,
//                                                                     no-release, internal, unsigned, unknown-os, paused),
//                                                                     else JSON {version, notes, pub_date, url, signature}
//                                                                     ?ch=beta|dev = update channel (see "channels" below)
//   POST /<aimdot|lasso>/channel/check {code}                        -> {ok}: is this the dev channel's tester code?
//   /<aimdot|lasso>/ping?v=<version>&os=<windows|linux>&new=<0|1>&ch=<stable|beta|dev>
//                                                                  -> 204; the app sends it at most once a day: +1 user
//                                                                     that day (and +1 install when new=1, +1 on its channel)
//   /admin                                                        -> echoclip.link/admin's whole page with an app switcher (src/admin.js);
//                                                                     /stats (the old address) redirects there
//   /aimdot                                                       -> the static page; its download buttons switch from
//                                                                     "Coming soon" to real links once the release has the file
//   /aimdot, /lasso                                               -> the static page with the "What's new" list written in
//   /<aimdot|lasso>/changes                                       -> the same list as JSON {app, latest, releases: [{version,
//                                                                     notes, at}]}, newest first
//   /s/<id>, /s/<id>.png ...                                      -> Lasso share links: passed unchanged to Echo's server
//                                                                     (service binding ECHO_WEB -> Worker "echo-cloud")
//
// The release: https://github.com/Resister0/aimdot/releases/tag/latest, titled "Aimdot x.y.z", its text has a line
// "Built from: <publish text>". A publish text starting with "#" = internal build: downloadable, never offered as an update.
// The update answer follows the Aimdot updater's server contract (the Tauri / Echo updater format).
// Update channels (21 Nov 2026, Echo's method): beta / dev builds are their own GitHub pre-releases, tags "beta" / "dev"
// (the public repo's beta / dev branches, built by the same ci/public-build.yml). stable = "latest" only, beta = the
// newest of latest + beta, dev = the newest of latest + beta + dev (nobody gets stuck on an old beta). dev also needs
// the header x-sonela-code = secret DEV_CODE; wrong / no code or no DEV_CODE set = stable.
// Nothing about the asker is stored (no IP, no ID) - the installer's privacy notice promises that.

import { admin } from "./admin.js";
import { runUptime } from "./uptime.js";

const REPO = "Resister0/aimdot";
// download button -> file name in the release (the first one that exists wins)
const FILES = {
  "windows": ["Aimdot-Setup.exe"],
  "windows-portable": ["Aimdot-Windows.zip"],
  "linux": ["Aimdot-x86_64.AppImage"],
  "linux-tar": ["Aimdot-linux-x86_64.tar.gz"],
};
// the apps without a website of their own: their public repo. A repo that doesn't exist yet (Lasso) = "No versions yet";
// its list shows up by itself once the repo has its first publish.
const APPS = {
  // note + icon = its line in sonela.app/admin's app switcher (each app here shows up there by itself)
  aimdot: { name: "Aimdot", note: "crosshair", icon: "/aimdot.svg", repo: REPO, files: FILES },
  // Lasso's release files (its ci/public-build.yml)
  lasso: { name: "Lasso", note: "screenshots", icon: "/lasso.svg", repo: "Resister0/lasso", files: {
    "windows": ["Lasso-Setup.exe"],
    "windows-portable": ["Lasso-Windows.zip"],
    "linux": ["Lasso-x86_64.AppImage"],
    "linux-tar": ["Lasso-linux-x86_64.tar.gz"],
  } },
};
// update check: which download the app replaces itself with, per OS (needs its .sig next to it)
const UPDATE_FILES = { windows: "windows", linux: "linux" };
const ARCHES = new Set(["x86_64", "x64", "amd64"]);   // aarch64 etc.: no builds yet -> 204 no-release
const fileUrl = (name, repo = REPO, tag = "latest") => `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`;
// ----- update channels -----
const CHANNEL_TAGS = { stable: ["latest"], beta: ["latest", "beta"], dev: ["latest", "beta", "dev"] };
function sameSecret(got, want) {
  got = String(got || ""); want = String(want || "");
  if (want.length < 6 || got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}
/// the channel this update check may use: "beta" for anyone who asks, "dev" only with the right code, else "stable"
function channelOf(req, url, env) {
  const ch = String(url.searchParams.get("ch") || "").toLowerCase();
  if (ch === "beta") return "beta";
  if (ch === "dev" && sameSecret(req.headers.get("x-sonela-code"), env.DEV_CODE)) return "dev";
  return "stable";
}
// the dev code check: 10 tries an hour per network (per Worker copy - enough to stop guessing, no database needed)
const codeTries = new Map();
async function channelCheck(req, env) {
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const ip = req.headers.get("cf-connecting-ip") || "?", t = codeTries.get(ip);
  const hour = Math.floor(nowS() / 3600);
  const n = t && t.hour === hour ? t.n + 1 : 1;
  codeTries.set(ip, { hour, n });
  if (codeTries.size > 5000) codeTries.clear();
  if (n > 10) return json({ error: "Too many tries - wait an hour" }, 429);
  const b = await req.json().catch(() => ({}));
  return json({ ok: sameSecret(String((b && b.code) || "").trim(), env.DEV_CODE) });
}
const UA = { "user-agent": "sonela-hub" };
const unesc = (t) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const ghApi = (env, path) => fetch(`https://api.github.com/repos/${path}`, { headers: { ...UA,
  ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
  accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });

// ----- the release "latest": GitHub's API (cached 5 min per Worker copy), else github.com itself, else the last good one -----
const memo = new Map();   // app -> {at, rel}
const sigMemo = new Map();
const nowS = () => Math.floor(Date.now() / 1000);

// tag "latest" = stable; "beta" / "dev" = that channel's pre-release (rel.tag says which)
async function latestRelease(env, app = "aimdot", tag = "latest") {
  const mk = tag === "latest" ? app : `${app}:${tag}`;
  const m = memo.get(mk);
  if (m && nowS() - m.at < (m.rel ? 300 : 30)) return m.rel;
  const keep = new Request(`https://sonela.app/_cache/${tag === "latest" ? app : `${app}-${tag}`}-release`);
  let rel = null, gone = false;
  try {
    const r = await ghApi(env, `${APPS[app].repo}/releases/tags/${tag}`);
    if (r.ok) {
      const j = await r.json();
      rel = { name: j.name || "", body: j.body || "", published: j.published_at || j.created_at || "", files: (j.assets || []).map((a) => a.name), tag };
    } else if (r.status === 404) {
      gone = true;   // no release yet, or "latest" is being rebuilt right now (its files are gone too)
    } else {
      console.log("github api", r.status);
    }
  } catch (e) { console.log("github api error", e && e.message); }
  if (!rel && !gone) rel = await releaseFromWeb(APPS[app], tag).catch(() => null);   // rate limit etc.: read github.com instead
  if (rel) {
    try { await caches.default.put(keep, new Response(JSON.stringify(rel), { headers: { "cache-control": "max-age=604800" } })); } catch {}
  } else if (!gone) {
    try { const hit = await caches.default.match(keep); if (hit) rel = await hit.json(); } catch {}
  }
  if (rel && !rel.tag) rel.tag = tag;   // a copy kept from before channels
  memo.set(mk, { at: nowS(), rel });
  return rel;
}

// title + text from the releases feed, files checked with HEAD on their download links (a redirect = it's there)
async function releaseFromWeb({ repo, files: wanted }, want = "latest") {
  const names = [];
  for (const list of Object.values(wanted)) for (const n of list) names.push(n, `${n}.sig`);
  if (!names.length) return null;
  const feed = await fetch(`https://github.com/${repo}/releases.atom`, { headers: { ...UA, accept: "application/atom+xml" } });
  if (!feed.ok) return null;
  const xml = await feed.text();
  const tagOf = (e) => (((e.match(/<link[^>]*href="([^"]+)"/) || [])[1] || "").match(/\/releases\/tag\/([^"/?#]+)/) || [])[1];
  // stable: the feed's newest entry must be "latest" (as before); beta / dev: that tag's entry wherever it is
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((x) => x[1]);
  const entry = (want === "latest" ? entries.slice(0, 1) : entries).find((e) => tagOf(e) === want) || "";
  const name = unesc(((entry.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || "").trim());
  if (!/\d+\.\d+\.\d+/.test(name)) return null;
  const html = unesc((entry.match(/<content[^>]*>([\s\S]*?)<\/content>/) || [])[1] || "");
  const body = unesc(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|li|div|h\d)>/gi, "\n").replace(/<[^>]+>/g, ""));
  const published = ((entry.match(/<updated>([^<]+)<\/updated>/) || [])[1] || "").trim();
  const have = await Promise.all(names.map(async (n) => {
    try {
      const h = await fetch(fileUrl(n, repo, want), { method: "HEAD", redirect: "manual", headers: UA });
      return h.status >= 300 && h.status < 400;
    } catch { return false; }
  }));
  const files = names.filter((n, i) => have[i]);
  return files.length ? { name, body, published, files, tag: want } : null;
}

const versionOf = (rel) => rel && (rel.name.match(/\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?/) || [])[0];
const fileFor = (rel, what, app = "aimdot") => rel && (APPS[app].files[what] || []).find((n) => rel.files.includes(n));
const builtFrom = (rel) => ((rel && rel.body.match(/Built from: (.*)/)) || [])[1] || "";
// 24 Nov 2026 (like Echo's): a beta / dev build is named after the Stable it leads up to + one count for both channels
// (1.0.9-beta.1, 1.0.9-dev.2) and is OLDER than that Stable, newer than the one before: testers stay on their channel
// until that Stable comes out, then get it. [major, minor, patch, pre-release count or Infinity for a Stable]
const verNum = (v) => {
  const s = String(v || "").trim().replace(/^v/, "").split("+")[0], i = s.indexOf("-");
  const n = (i < 0 ? s : s.slice(0, i)).split(".").slice(0, 3).map((x) => parseInt(x, 10) || 0);
  while (n.length < 3) n.push(0);
  n.push(i < 0 ? Infinity : parseInt(s.slice(i + 1).split(".").pop(), 10) || 0);
  return n;
};
function newer(a, b) {
  const x = verNum(a), y = verNum(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// ----- what's new: every published version + its "What changed?" text (like echoclip.link/changelog) -----
// Each publish is ONE commit in the app's public repo that changes ci/version.txt. Its first line is the text typed at
// publish.sh's "What changed?"; the version is that commit's ci/version.txt. Shown: only versions that really came out
// (up to the release "latest", which has files), never texts starting with "#" (internal builds). No database: the
// list is kept in Cloudflare's cache - fresh for 5 minutes, plus a copy for 30 days in case GitHub can't be reached
// (that copy also remembers each commit's version, so a commit's version.txt is only read once).
const secs = (d) => Math.floor(Date.parse(d || "") / 1000) || nowS();
const firstLine = (m) => String(m || "").split("\n")[0].trim().slice(0, 600);

// [{sha, notes, at}], newest first. [] = no repo or no publish yet. null = GitHub can't be reached right now.
async function versionCommits(env, repo) {
  try {
    const r = await ghApi(env, `${repo}/commits?path=ci/version.txt&per_page=30`);
    if (r.ok) return (await r.json()).filter((c) => c && c.sha && c.commit).map((c) =>
      ({ sha: c.sha, notes: firstLine(c.commit.message), at: secs(c.commit.committer && c.commit.committer.date) }));
    if (r.status === 404 || r.status === 409) return [];   // 404 no such repo, 409 repo still empty
    console.log("github commits", r.status);
  } catch (e) { console.log("github commits error", e && e.message); }
  // rate limit etc.: the same list from github.com's feed of that file
  try {
    const f = await fetch(`https://github.com/${repo}/commits/main/ci/version.txt.atom`, { headers: { ...UA, accept: "application/atom+xml" } });
    if (f.status === 404) return [];
    if (!f.ok) return null;
    return [...(await f.text()).matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => ({
      sha: (e.match(/Commit\/([0-9a-f]{40})/) || [])[1],
      // the title is cut at ~70 characters; the content has the whole message (as <pre>, escaped twice)
      notes: firstLine(unesc(unesc((e.match(/<content[^>]*>([\s\S]*?)<\/content>/) || [])[1] || "").replace(/<[^>]+>/g, "")).trim()
        || unesc(((e.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || "").trim())),
      at: secs((e.match(/<updated>([^<]+)<\/updated>/) || [])[1]),
    })).filter((c) => c.sha);
  } catch { return null; }
}

const changesMemo = new Map();   // app -> {at, out}
async function changesOf(env, app) {
  const m = changesMemo.get(app);
  if (m && nowS() - m.at < 60) return m.out;
  const fresh = new Request(`https://sonela.app/_cache/${app}-changes`);
  const keep = new Request(`https://sonela.app/_cache/${app}-changes-keep`);
  try { const hit = await caches.default.match(fresh); if (hit) { const out = await hit.json(); changesMemo.set(app, { at: nowS(), out }); return out; } } catch {}
  let old = null;
  try { const hit = await caches.default.match(keep); if (hit) old = await hit.json(); } catch {}
  const { repo } = APPS[app];
  const [commits, rel] = await Promise.all([versionCommits(env, repo), latestRelease(env, app).catch(() => null)]);
  // every publish commit with its version (already known ones from the kept copy)
  let rows = (old && old.rows) || [];
  if (commits) {
    const known = new Map(rows.filter((x) => x.sha).map((x) => [x.sha, x.version]));
    const vers = await Promise.all(commits.map(async (c) => {
      if (known.has(c.sha)) return known.get(c.sha);
      try {
        const r = await fetch(`https://raw.githubusercontent.com/${repo}/${c.sha}/ci/version.txt`, { headers: UA });
        return r.ok ? (await r.text()).trim() : "";
      } catch { return ""; }
    }));
    const seen = new Set();
    rows = commits.map((c, i) => ({ ...c, version: vers[i] }))
      .filter((x) => /^\d+\.\d+\.\d+$/.test(x.version) && !seen.has(x.version) && seen.add(x.version));
  }
  // only versions that really came out: up to the release "latest" (while it's being rebuilt: the last one seen)
  const latest = (rel && rel.files.length && versionOf(rel)) || (old && old.out && old.out.latest) || null;
  let all = rows.slice();
  // the commit list can fail or lag behind; the release's own "Built from:" line keeps the newest version listed
  if (latest && rel && versionOf(rel) === latest && !all.some((x) => x.version === latest) && builtFrom(rel).trim())
    all.push({ sha: null, version: latest, notes: firstLine(builtFrom(rel)), at: secs(rel.published) });
  let list = latest ? all.filter((x) => x.notes && !x.notes.startsWith("#") && !newer(x.version, latest)) : [];
  list.sort((a, b) => (newer(a.version, b.version) ? -1 : newer(b.version, a.version) ? 1 : 0));
  // the newest build is an internal "#" one (published right after a real one, which it replaced as "latest"): that's
  // the version people download, with the real one's changes in it -> show those under its number (as Echo does)
  if (latest && list.length && newer(latest, list[0].version)) {
    const between = all.filter((x) => newer(x.version, list[0].version) && !newer(x.version, latest));
    if (between.length && between.every((x) => String(x.notes || "").startsWith("#"))) list[0] = { ...list[0], version: latest };
  }
  const out = { app, latest, releases: list.slice(0, 100).map(({ version, notes, at }) => ({ version, notes, at })) };
  // GitHub unreachable and nothing kept: try again in a minute rather than in 5
  const ttl = commits ? 300 : 60;
  try {
    await caches.default.put(fresh, new Response(JSON.stringify(out), { headers: { "cache-control": `max-age=${ttl}` } }));
    if (commits) await caches.default.put(keep, new Response(JSON.stringify({ rows, out }), { headers: { "cache-control": "max-age=2592000" } }));
  } catch {}
  changesMemo.set(app, { at: nowS(), out });
  return out;
}

// The list as HTML, written into the page's <div data-changes> on the server (the list needs no page script). Same look and rules as
// echoclip.link/changelog: the newest version as a big card, the older ones grouped by day. Each text is split into
// its parts (commas, sentence ends - not inside quotes or brackets) and every part gets a tag (New / Fix / Linux /
// Windows). The filter buttons are radio buttons + CSS (sonela.css, ".cfilter"); "Show older versions" is a <details>.
const SHOW = 8;   // older versions shown before "Show older versions"
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dateOf = (t, o) => new Date(t * 1000).toLocaleDateString("en-GB", { ...o, timeZone: "UTC" });
// a comma right after "Something: Word" is a list ("Paint tools: line, fill and mirror") and doesn't split
function parts(n) {
  const out = []; let cur = "", q = false, br = 0; const t = String(n);
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '"') q = !q; else if (ch === "(") br++; else if (ch === ")" && br) br--;
    const top = !q && !br;
    if (top && ch === "," && !/:\s*\S+$/.test(cur)) { out.push(cur); cur = ""; }
    else if (top && ch === "." && /^\s+[A-Z0-9]/.test(t.slice(i + 1, i + 3))) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim().replace(/\.$/, "")).filter(Boolean).map((x) => x[0].toUpperCase() + x.slice(1));
}
function tagsOf(t) {
  const g = [/^new:/i.test(t) ? "new" : /\b(fix|fixed|fixes|no longer|crash|bug|broken|stuck|works again|instead of)\b/i.test(t) ? "fix" : "new"];
  if (/linux|appimage|flatpak|kde|wayland|x11|gnome|steam deck|bazzite/i.test(t)) g.push("linux");
  if (/windows|installer|\.exe\b|smartscreen|game bar|msix/i.test(t)) g.push("windows");
  return g;
}
const TAG = { new: "New", fix: "Fix", linux: "Linux", windows: "Windows" };
const items = (n) => `<ul>${parts(n).map((p) => { const g = tagsOf(p);
  const text = p.replace(/^(new|fix|fixed|fixes)\s*:\s*(\S)/i, (m, w, c) => c.toUpperCase());   // "New: x" -> tag New + "X"
  return `<li data-t="${g.join(" ")}">${g.map((x) => `<span class="tg ${x}">${TAG[x]}</span>`).join("")}<span>${esc(text)}</span></li>`; }).join("")}</ul>`;
function changesHtml(app, list) {
  const [first, ...rest] = list;
  const filters = ["all", "new", "fix", "linux", "windows"].map((f, i) =>
    `<input type="radio" name="cf" id="cf-${f}"${i ? "" : " checked"}><label for="cf-${f}">${f === "all" ? "Everything" : f === "fix" ? "Fixes" : TAG[f]}</label>`).join("");
  let html = `<div class="cfilter" role="radiogroup" aria-label="Show">${filters}</div>`
    + `<article class="clatest"><div class="chead"><b>${esc(APPS[app].name)} ${esc(first.version)}</b><span class="new">Latest</span>`
    + `<time>${dateOf(first.at, { day: "numeric", month: "short", year: "numeric" })}</time></div>${items(first.notes)}</article>`;
  const groups = [];   // [[day, [rows]]]
  for (const x of rest) {
    const d = dateOf(x.at, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    if (!groups.length || groups[groups.length - 1][0] !== d) groups.push([d, []]);
    groups[groups.length - 1][1].push(x);
  }
  const days = (gs) => gs.map(([d, rows]) => `<div class="cgroup"><h3 class="cday">${esc(d)}</h3>${rows.map((x) =>
    `<article><div class="chead"><b>${esc(x.version)}</b></div>${items(x.notes)}</article>`).join("")}</div>`).join("");
  // whole days only: show days until SHOW versions are on screen, the rest behind "Show older versions"
  let cut = 0, shown = 0;
  while (cut < groups.length && shown < SHOW) shown += groups[cut++][1].length;
  html += days(groups.slice(0, cut));
  if (cut < groups.length) html += `<details class="colder"><summary class="btn ghost">Show older versions (${rest.length - shown})</summary>${days(groups.slice(cut))}</details>`;
  // a gap in the numbers (1.0.4 -> 1.0.6) = test builds that never went out
  const gap = list.some((x, i) => { const y = list[i + 1]; if (!y) return false;
    const a = verNum(x.version), b = verNum(y.version); return a[0] === b[0] && a[1] === b[1] && a[2] - b[2] > 1; });
  if (gap) html += `<p class="cnote">Missing version numbers were test builds that never went out.</p>`;
  return html;
}

// ----- counts: per day, per app, per kind (download / install / user), system and version - numbers only -----
// D1 database bound as STATS (wrangler.toml; schema.sql). Not set up yet = nothing is counted, everything else works.
// Never stored: IP, ID, user agent, anything about one person. One app copy sends one ping a day at most (the app keeps
// the day it last sent one), so "user" = daily users; "install" = a first start ever (new=1).
const BOT = /bot|crawl|spider|slurp|preview|fetch|curl|wget|python|monitor/i;
function count(env, ctx, app, kind, os, version) {
  if (!env.STATS) return;
  const day = new Date().toISOString().slice(0, 10);
  const run = env.STATS.prepare("INSERT INTO daily (day, app, kind, os, version, n) VALUES (?1, ?2, ?3, ?4, ?5, 1) "
    + "ON CONFLICT (day, app, kind, os, version) DO UPDATE SET n = n + 1").bind(day, app, kind, os, version).run()
    .catch((e) => console.log("stats", e && e.message));
  if (ctx) ctx.waitUntil(run);
}

// the network a request came from (/24 for IPv4, /48 for IPv6) - only used as the rate limiter's key, never stored
export function netOf(req) {
  const ip = req.headers.get("cf-connecting-ip") || "";
  return ip.includes(":") ? ip.split(":").slice(0, 3).join(":") : ip.split(".").slice(0, 3).join(".");
}

async function ping(req, env, ctx, app, url) {
  const ok = new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  // only the app itself (User-Agent "Aimdot/1.2.3" / "Lasso/0.1.0"), never a browser or a crawler
  if (!(req.headers.get("user-agent") || "").toLowerCase().startsWith(`${app}/`)) return ok;
  // 7 Dec 2026: a script could send pings without end and blow up the numbers. Cloudflare's rate limiter
  // (wrangler.toml PING_LIMIT, kept in memory, nothing stored) lets 10 a minute through per network; an app sends one a day.
  if (env.PING_LIMIT) {
    const { success } = await env.PING_LIMIT.limit({ key: `${app}:${netOf(req)}` }).catch(() => ({ success: true }));
    if (!success) return ok;
  }
  const os = ["windows", "linux"].includes(url.searchParams.get("os")) ? url.searchParams.get("os") : "other";
  const v = /^\d{1,4}\.\d{1,4}\.\d{1,6}(-(beta|dev)\.\d{1,6})?$/.test(url.searchParams.get("v") || "") ? url.searchParams.get("v") : "?";
  count(env, ctx, app, "user", os, v);
  if (url.searchParams.get("new") === "1") count(env, ctx, app, "install", os, v);
  // update channel (21 Nov 2026): one more row, version = the channel (older app versions don't send it)
  const ch = String(url.searchParams.get("ch") || "");
  if (["stable", "beta", "dev"].includes(ch)) count(env, ctx, app, "channel", os, ch);
  return ok;
}

// ----- routes -----
async function download(req, env, ctx, what, app = "aimdot") {
  const rel = await latestRelease(env, app);
  const file = fileFor(rel, what, app);
  if (file && req.method === "GET" && !BOT.test(req.headers.get("user-agent") || "")) count(env, ctx, app, "download", what, versionOf(rel) || "?");
  // not released yet (or being rebuilt): back to the page, whose button says "Coming soon"
  return new Response(null, { status: 302, headers: { location: file ? fileUrl(file, APPS[app].repo) : `/${app}#download`, "cache-control": "no-store" } });
}

async function update(env, os, arch, current, app = "aimdot", channel = "stable") {
  const none = (why) => new Response(null, { status: 204, headers: { [`x-${app}-why`]: why, "cache-control": "no-store" } });
  if (!UPDATE_FILES[os]) return none("unknown-os");
  if (!ARCHES.has(arch)) return none("no-release");
  // the brake: `npx wrangler secret put AIMDOT_UPDATES_PAUSED` (or LASSO_UPDATES_PAUSED), value 1, pauses that app's
  // updates on every channel; `wrangler secret delete` resumes
  if (env[`${app.toUpperCase()}_UPDATES_PAUSED`] === "1") return none("paused");
  // the channel's releases (stable first); each is checked as before, the newest good one wins
  const rels = await Promise.all((CHANNEL_TAGS[channel] || CHANNEL_TAGS.stable).map((t) => latestRelease(env, app, t).catch(() => null)));
  const judge = (rel) => {
    const version = versionOf(rel);
    if (!version) return { why: "no-release" };
    const file = fileFor(rel, UPDATE_FILES[os], app);
    if (!file) return { why: "no-release" };
    if (!rel.files.includes(`${file}.sig`)) return { why: "unsigned" };
    if (!newer(version, current)) return { why: "current" };
    const notes = builtFrom(rel).trim();
    // "#" = internal build on stable; a beta / dev build is offered as it is (Echo's rule - the channel is the opt-in)
    if (notes.startsWith("#") && rel.tag === "latest") return { why: "internal" };
    return { rel, version, file, notes: notes.replace(/^#\s*/, "") };
  };
  const all = rels.map(judge);
  const ok = all.filter((x) => !x.why).sort((a, b) => (newer(a.version, b.version) ? -1 : 1));
  // nothing to offer: stable's reason (a channel without its own release yet doesn't hide it)
  if (!ok.length) return none((all.find((x) => x.why !== "no-release") || all[0]).why);
  const { rel, version, file, notes } = ok[0];
  const key = `${app}:${rel.tag}:${version}:${file}`;
  let signature = sigMemo.get(key);
  if (!signature) {
    const r = await fetch(fileUrl(`${file}.sig`, APPS[app].repo, rel.tag), { headers: UA }).catch(() => null);
    if (!r || !r.ok) return none("no-signature");
    signature = (await r.text()).trim();
    sigMemo.set(key, signature);
  }
  const ch = rel.tag === "latest" ? {} : { channel: rel.tag };
  return new Response(JSON.stringify({ version, notes, pub_date: rel.published, url: fileUrl(file, APPS[app].repo, rel.tag), signature, ...ch }), {
    headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

const fresh = (res) => {
  const h = new Headers(res.headers);
  h.delete("etag"); h.delete("last-modified"); h.set("cache-control", "public, max-age=60");
  return new Response(res.body, { status: res.status, headers: h });
};

// /aimdot: each button in the page is <span class="btn off" data-dl="<what>">..<small data-dl-soon="<what>">Coming
// soon</small></span>. Once the release has that file: a real link to /aimdot/download/<what>, without the "Coming soon".
// The empty line <p data-dl-version> under the buttons becomes "Aimdot x.y.z · date · Windows and Linux · What's new".
// /aimdot and /lasso: <div data-changes> gets the "What's new" list (it says "No versions yet" until there's one).
async function appPage(req, env, app) {
  // the page changes without its file changing: no ETag / 304 (a browser would keep showing an old list)
  const res = await env.ASSETS.fetch(new Request(req.url, { method: req.method === "HEAD" ? "HEAD" : "GET" }));
  if (res.status !== 200 || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  const [rel, changes] = await Promise.all([
    latestRelease(env, app).catch(() => null),
    changesOf(env, app).catch((e) => { console.log("changes error", e && e.message); return null; }),
  ]);
  const list = changes && changes.releases.length ? changes : null;
  const out = new HTMLRewriter().on("[data-changes]", { element(el) {
    if (list) el.setInnerContent(changesHtml(app, list.releases), { html: true });
    else if (!changes) el.setInnerContent(`<p class="cnone">Couldn't load the list - try again in a moment.</p>`, { html: true });
  } });
  // Lasso (22 Nov 2026): its page says "coming soon" until a real release - its "#" test builds don't count
  const real = rel && (app === "aimdot" || !builtFrom(rel).trim().startsWith("#"));
  const ready = real ? Object.keys(APPS[app].files).filter((w) => fileFor(rel, w, app)) : [];
  if (!ready.length) return fresh(out.transform(res));
  const v = versionOf(rel);
  const when = Date.parse(rel.published || "");
  const day = when ? ` · ${new Date(when).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}` : "";
  return fresh(out
    .on("[data-dl]", { element(el) {
      const what = el.getAttribute("data-dl");
      if (!ready.includes(what)) return;
      el.tagName = "a";
      el.setAttribute("href", `/${app}/download/${what}`);
      el.setAttribute("class", "btn app dl");
      el.removeAttribute("aria-disabled");
    } })
    .on("[data-dl-soon]", { element(el) { if (ready.includes(el.getAttribute("data-dl-soon"))) el.remove(); } })
    .on("[data-dl-version]", { element(el) {
      if (v) el.setInnerContent(`${APPS[app].name} ${v}${day} · Windows and Linux · <a href="#changes">What's new</a>`, { html: true });
    } })
    // "coming soon" texts that go once it's out (Lasso's kicker, link-preview texts)
    .on("[data-soon-gone]", { element(el) { el.remove(); } })
    .on("meta[data-soon-meta]", { element(el) { el.setAttribute("content", (el.getAttribute("content") || "").replace(/\s*Coming soon\.$/, "")); } })
    .transform(res));
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    // Lasso share links: the page, the picture and the view count live on echo-cloud; the request goes on as it is,
    // so echo-cloud sees the sonela.app address (it sends Echo clip ids back to echoclip.link)
    if (p.startsWith("/s/")) return env.ECHO_WEB ? env.ECHO_WEB.fetch(req) : env.ASSETS.fetch(req);
    let m = p.match(/^\/(aimdot|lasso)\/download\/([a-z-]+)\/?$/);
    if (m) return APPS[m[1]].files[m[2]] ? download(req, env, ctx, m[2], m[1]) : env.ASSETS.fetch(req);   // unknown: the 404 page
    m = p.match(/^\/(aimdot|lasso)\/update\/([a-z]+)\/([a-z0-9_]+)\/v?([0-9][0-9a-z.+-]{0,30})\/?$/);
    if (m) return update(env, m[2], m[3], m[4], m[1], channelOf(req, url, env));
    m = p.match(/^\/(aimdot|lasso)\/channel\/check\/?$/);
    if (m) return channelCheck(req, env);
    m = p.match(/^\/(aimdot|lasso)\/ping\/?$/);
    if (m) return ping(req, env, ctx, m[1], url);
    if (p === "/admin" || p.startsWith("/admin/"))
      return admin(req, env, { apps: APPS, latest: async (a) => versionOf(await latestRelease(env, a)) || null,
        notFound: () => env.ASSETS.fetch(new Request(new URL("/404", req.url))) });
    if (p === "/stats" || p === "/stats/") return new Response(null, { status: 301, headers: { location: "/admin", "cache-control": "no-store" } });
    m = p.match(/^\/([a-z]+)\/changes\/?$/);
    if (m && APPS[m[1]]) {
      const out = await changesOf(env, m[1]).catch((e) => { console.log("changes error", e && e.message); return null; });
      if (!out) return new Response(JSON.stringify({ error: "try again in a moment" }), { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      return new Response(JSON.stringify(out), { headers: { "content-type": "application/json", "cache-control": "public, max-age=60" } });
    }
    if (p === "/aimdot" || p === "/lasso") return appPage(req, env, p.slice(1));
    return env.ASSETS.fetch(req);
  },
  // every 5 minutes: is echoclip.link up (src/uptime.js)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runUptime(env).catch((e) => console.log("uptime error", e && e.stack)));
  },
};
