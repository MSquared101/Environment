// Cloudflare Worker: receives readings from the ESP32 and serves recent history.
// Bindings needed: KV namespace "ENV_KV", secret "INGEST_KEY".
// Route: environment.mydomain.org/api/*

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === "/api/ingest" && req.method === "POST") {
      if (req.headers.get("X-Key") !== env.INGEST_KEY) return new Response("unauthorized", { status: 401 });
      let d;
      try { d = await req.json(); } catch { return new Response("bad json", { status: 400 }); }
      const pt = { ts: Math.floor(Date.now() / 1000), t: +d.t, h: +d.h, p: +d.p };
      if (![pt.t, pt.h, pt.p].every(Number.isFinite)) return new Response("bad values", { status: 400 });
      const hist = JSON.parse((await env.ENV_KV.get("hist")) || "[]");
      hist.push(pt);
      while (hist.length > 360) hist.shift();
      await env.ENV_KV.put("hist", JSON.stringify(hist));
      return new Response("ok");
    }

    if (url.pathname === "/api/history") {
      return new Response((await env.ENV_KV.get("hist")) || "[]", {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }

    return new Response("not found", { status: 404 });
  },
};
