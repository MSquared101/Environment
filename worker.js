// Cloudflare Worker for environment.mydomain.org
//
// Setup
//  1. D1 database bound as DB:
//       wrangler d1 create environment
//       wrangler d1 execute environment --remote --command "CREATE TABLE readings(ts INTEGER PRIMARY KEY, t REAL, h REAL, p REAL, c REAL)"
//     (table already exists? run: wrangler d1 execute environment --remote --command "ALTER TABLE readings ADD COLUMN c REAL")
//  2. Secrets: INGEST_KEY (password the ESP32 sends), GITHUB_TOKEN (fine-grained token, Contents: read and write, this repo only)
//  3. Vars: GH_REPO = "owner/repo" (the repo this site deploys from), GH_BRANCH = "main"
//  4. Route environment.mydomain.org/api/* and a cron trigger "10 0 * * *" (00:10 UTC, archives the day that just ended)
//
// Endpoints
//  POST /api/ingest   {t,h,p,c} with header X-Key     store a reading (c = CO2 in ppm, optional)
//  GET  /api/latest                                    newest reading
//  GET  /api/history?hours=24                          raw readings, max 48 hours
//  POST /api/archive?date=YYYY-MM-DD with X-Key        write that day to logs/ now (testing or backfill)

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const authed = (req, env) => req.headers.get("X-Key") === env.INGEST_KEY;

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname;

    if (path === "/api/ingest" && req.method === "POST") {
      if (!authed(req, env)) return json({ error: "unauthorized" }, 401);
      let d; try { d = await req.json(); } catch { return json({ error: "bad json" }, 400); }
      const ts = Math.floor(Date.now() / 1000), t = +d.t, h = +d.h, p = +d.p, c = d.c == null ? null : +d.c;
      if (![t, h, p].every(Number.isFinite) || (c !== null && !Number.isFinite(c))) return json({ error: "bad values" }, 400);
      await env.DB.prepare("INSERT OR REPLACE INTO readings(ts,t,h,p,c) VALUES(?,?,?,?,?)").bind(ts, t, h, p, c).run();
      return json({ ok: true });
    }

    if (path === "/api/latest") {
      const r = await env.DB.prepare("SELECT ts,t,h,p,c FROM readings ORDER BY ts DESC LIMIT 1").first();
      return r ? json(r) : json({ error: "no data" }, 404);
    }

    if (path === "/api/history") {
      const hours = Math.min(48, Math.max(1, +url.searchParams.get("hours") || 24));
      const since = Math.floor(Date.now() / 1000) - hours * 3600;
      const { results } = await env.DB.prepare("SELECT ts,t,h,p,c FROM readings WHERE ts>=? ORDER BY ts").bind(since).all();
      return json(results);
    }

    if (path === "/api/archive" && req.method === "POST") {
      if (!authed(req, env)) return json({ error: "unauthorized" }, 401);
      const date = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "use ?date=YYYY-MM-DD" }, 400);
      try { return json({ result: await archive(env, date) }); } catch (e) { return json({ error: String(e) }, 500); }
    }

    return json({ error: "not found" }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(archive(env, new Date(Date.now() - 86400000).toISOString().slice(0, 10)));
  },
};

// Writes logs/DATE.csv and refreshes logs/index.json (one summary per day) in the repo.
// Each commit makes Cloudflare Pages redeploy, so the new files are served by the site.
async function archive(env, date) {
  const start = Date.parse(date + "T00:00:00Z") / 1000;
  const { results } = await env.DB.prepare("SELECT ts,t,h,p,c FROM readings WHERE ts>=? AND ts<? ORDER BY ts").bind(start, start + 86400).all();
  if (!results.length) return "no readings for " + date;

  const csv = "time_utc,temp_c,humidity_pct,pressure_hpa,co2_ppm\n" +
    results.map(r => `${new Date(r.ts * 1000).toISOString().slice(0, 19)}Z,${r.t.toFixed(2)},${r.h.toFixed(1)},${r.p.toFixed(1)},${r.c == null ? "" : Math.round(r.c)}`).join("\n") + "\n";
  await put(env, `logs/${date}.csv`, csv, `Add readings for ${date}`);

  const stat = k => { const v = results.map(r => r[k]).filter(x => x != null); if (!v.length) return null; return [Math.min(...v), v.reduce((a, b) => a + b, 0) / v.length, Math.max(...v)].map(x => +x.toFixed(2)); };
  const entry = { d: date, n: results.length, t: stat("t"), h: stat("h"), p: stat("p"), c: stat("c") };
  const cur = await get(env, "logs/index.json");
  const list = (cur ? JSON.parse(cur.text) : []).filter(e => e.d !== date).concat(entry).sort((a, b) => (a.d < b.d ? -1 : 1));
  await put(env, "logs/index.json", JSON.stringify(list), `Update index for ${date}`);
  return "archived " + date;
}

const gh = env => ({ Authorization: `Bearer ${env.GITHUB_TOKEN}`, "User-Agent": "environment-worker", Accept: "application/vnd.github+json" });

async function get(env, path) {
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/${path}?ref=${env.GH_BRANCH}`, { headers: gh(env) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("GitHub read " + r.status);
  const j = await r.json();
  return { sha: j.sha, text: atob(j.content.replace(/\n/g, "")) };
}

async function put(env, path, text, message) {
  const cur = await get(env, path);
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/${path}`, {
    method: "PUT", headers: gh(env),
    body: JSON.stringify({ message, branch: env.GH_BRANCH, content: btoa(text), sha: cur ? cur.sha : undefined }),
  });
  if (!r.ok) throw new Error("GitHub write " + r.status);
}
