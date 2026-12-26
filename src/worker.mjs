// chaos-probe/src/worker.mjs
import { validatePublicUrl, runEdgeSuite, runLoadBurst, runSlaCheck } from "./probes.mjs";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

export async function handleRequest(request, fetchFn = fetch) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return json({ ok: true, service: "chaos-probe", version: "0.1.0", ts: Date.now() });
  }

  if (request.method === "GET" && url.pathname === "/") {
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>chaos-probe</title></head>
<body style="font-family:monospace;max-width:720px;margin:40px auto;padding:0 16px;background:#0d1117;color:#c9d1d9">
<h1>chaos-probe v0.1.0</h1>
<p>Chaos Engineering &amp; Live Uptime Attacking Worker by <b>@bram</b>.</p>
<ul>
  <li><code>GET /health</code> — SLA health check</li>
  <li><code>POST /probe</code> — Body: <code>{"url":"https://...","mode":"edge"|"burst"|"sla","concurrency":10,"timeout_ms":5000}</code></li>
</ul>
</body></html>`,
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", ...CORS_HEADERS } }
    );
  }

  if (request.method === "POST" && url.pathname === "/probe") {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    if (!body || typeof body.url !== "string") {
      return json({ ok: false, error: "Missing required string field: url" }, 400);
    }
    try {
      validatePublicUrl(body.url);
    } catch (err) {
      return json({ ok: false, error: err.message }, 400);
    }

    const mode = body.mode || "edge";
    const timeoutMs = Math.max(500, Math.min(10000, Number(body.timeout_ms) || 5000));

    if (mode === "edge") {
      return json({ ok: true, ...(await runEdgeSuite(body.url, fetchFn, timeoutMs)) });
    }
    if (mode === "burst") {
      return json({ ok: true, ...(await runLoadBurst(body.url, body.concurrency, fetchFn, timeoutMs)) });
    }
    if (mode === "sla") {
      return json({ ok: true, ...(await runSlaCheck(body.url, fetchFn, timeoutMs)) });
    }
    return json({ ok: false, error: "Invalid mode; use edge | burst | sla" }, 400);
  }

  return json({ ok: false, error: "Not found" }, 404);
}

export default {
  fetch(request) {
    return handleRequest(request);
  },
};
