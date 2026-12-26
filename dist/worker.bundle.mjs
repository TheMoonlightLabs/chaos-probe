// chaos-probe/src/probes.mjs
// Pure, zero-dependency HTTP chaos & edge-case probe suite.

const PRIVATE_IP_RE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|::1$|fc00:|fd00:|fe80:)/i;

function validatePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are allowed");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    PRIVATE_IP_RE.test(host)
  ) {
    throw new Error("Private, loopback, or metadata hosts are blocked");
  }
  return parsed;
}

function buildEdgeCasePayloads() {
  return [
    {
      name: "malformed-json",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"broken": [1, 2, ',
      expectNo5xx: true,
    },
    {
      name: "empty-body-json",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "",
      expectNo5xx: true,
    },
    {
      name: "prototype-pollution-keys",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ "__proto__": { admin: true }, constructor: { prototype: { pwn: 1 } } }),
      expectNo5xx: true,
    },
    {
      name: "null-byte-and-unicode",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "test\u0000\uFFFD\u202Eevil" }),
      expectNo5xx: true,
    },
    {
      name: "oversized-json-64kb",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ blob: "A".repeat(64 * 1024) }),
      expectNo5xx: true,
    },
    {
      name: "wrong-content-type",
      method: "POST",
      headers: { "Content-Type": "text/xml" },
      body: "<xml><boom/></xml>",
      expectNo5xx: true,
    },
    {
      name: "method-delete",
      method: "DELETE",
      headers: {},
      body: undefined,
      expectNo5xx: true,
    },
    {
      name: "path-traversal-query",
      method: "GET",
      querySuffix: "?file=../../../../etc/passwd&id[]=1&__proto__=1",
      headers: {},
      body: undefined,
      expectNo5xx: true,
    },
  ];
}

function computeLatencyStats(latenciesMs) {
  if (!latenciesMs.length) return { min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  return {
    min: Math.round(sorted[0]),
    p50: Math.round(pick(0.5)),
    p95: Math.round(pick(0.95)),
    p99: Math.round(pick(0.99)),
    max: Math.round(sorted[sorted.length - 1]),
  };
}

async function runSingleProbe(targetUrl, probe, fetchFn = fetch, timeoutMs = 5000) {
  const url = probe.querySuffix ? `${targetUrl}${probe.querySuffix}` : targetUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetchFn(url, {
      method: probe.method,
      headers: probe.headers,
      body: probe.body,
      signal: controller.signal,
    });
    const elapsedMs = Date.now() - t0;
    const text = await res.text();
    const leakedStack = /at\s+\S+\s+\(\S+:\d+:\d+\)|Traceback \(most recent call last\)/i.test(text);
    const failed = (probe.expectNo5xx && res.status >= 500) || leakedStack;
    return {
      name: probe.name,
      method: probe.method,
      status: res.status,
      elapsed_ms: elapsedMs,
      leaked_stack: leakedStack,
      failed,
      sample: text.slice(0, 160),
    };
  } catch (err) {
    return {
      name: probe.name,
      method: probe.method,
      status: 0,
      elapsed_ms: Date.now() - t0,
      leaked_stack: false,
      failed: true,
      error: err?.name === "AbortError" ? `timeout_${timeoutMs}ms` : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runEdgeSuite(targetUrl, fetchFn = fetch, timeoutMs = 5000) {
  validatePublicUrl(targetUrl);
  const probes = buildEdgeCasePayloads();
  const results = [];
  for (const p of probes) {
    results.push(await runSingleProbe(targetUrl, p, fetchFn, timeoutMs));
  }
  const failures = results.filter((r) => r.failed);
  return {
    mode: "edge",
    target: targetUrl,
    total_probes: results.length,
    failures_count: failures.length,
    passed: failures.length === 0,
    results,
  };
}

async function runLoadBurst(targetUrl, concurrency = 10, fetchFn = fetch, timeoutMs = 5000) {
  validatePublicUrl(targetUrl);
  const n = Math.max(1, Math.min(25, Number(concurrency) || 10));
  const tasks = Array.from({ length: n }, (_, i) =>
    runSingleProbe(targetUrl, { name: `burst-${i + 1}`, method: "GET", headers: {}, expectNo5xx: true }, fetchFn, timeoutMs)
  );
  const results = await Promise.all(tasks);
  const latencies = results.map((r) => r.elapsed_ms);
  const failures = results.filter((r) => r.failed);
  return {
    mode: "burst",
    target: targetUrl,
    concurrency: n,
    failures_count: failures.length,
    error_rate: Number((failures.length / n).toFixed(3)),
    latency_ms: computeLatencyStats(latencies),
    passed: failures.length === 0,
  };
}

async function runSlaCheck(targetUrl, fetchFn = fetch, timeoutMs = 3000) {
  validatePublicUrl(targetUrl);
  const r = await runSingleProbe(targetUrl, { name: "sla-health", method: "GET", headers: {}, expectNo5xx: true }, fetchFn, timeoutMs);
  let validJson = false;
  try {
    JSON.parse(r.sample);
    validJson = true;
  } catch {
    validJson = false;
  }
  const passed = r.status === 200 && !r.failed && r.elapsed_ms <= timeoutMs;
  return {
    mode: "sla",
    target: targetUrl,
    status: r.status,
    elapsed_ms: r.elapsed_ms,
    valid_json_prefix: validJson,
    leaked_stack: r.leaked_stack,
    passed,
  };
}

// chaos-probe/src/worker.mjs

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
