// chaos-probe/src/probes.mjs
// Pure, zero-dependency HTTP chaos & edge-case probe suite.

const PRIVATE_IP_RE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.|::1?$|::ffff:|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;

export function validatePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are allowed");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are blocked");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    PRIVATE_IP_RE.test(host)
  ) {
    throw new Error("Private, loopback, or metadata hosts are blocked");
  }
  return parsed;
}

const OVERSIZED_JSON_64KB = JSON.stringify({ blob: "A".repeat(64 * 1024) });
const STACK_LEAK_RE = /at\s+\S+\s+\(\S+:\d+:\d+\)|Traceback \(most recent call last\)/i;

export function buildEdgeCasePayloads() {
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
      body: OVERSIZED_JSON_64KB,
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

export function computeLatencyStats(latenciesMs) {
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

export async function runSingleProbe(targetUrl, probe, fetchFn = fetch, timeoutMs = 5000) {
  const url = probe.querySuffix ? `${targetUrl}${probe.querySuffix}` : targetUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const res = await fetchFn(url, {
      method: probe.method,
      headers: probe.headers,
      body: probe.body,
      redirect: "manual",
      signal: controller.signal,
    });
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    const text = await res.text();
    const leakedStack = STACK_LEAK_RE.test(text);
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
      elapsed_ms: Math.round((performance.now() - t0) * 100) / 100,
      leaked_stack: false,
      failed: true,
      error: err?.name === "AbortError" ? `timeout_${timeoutMs}ms` : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runEdgeSuite(targetUrl, fetchFn = fetch, timeoutMs = 5000) {
  validatePublicUrl(targetUrl);
  const probes = buildEdgeCasePayloads();
  const results = await Promise.all(
    probes.map((p) => runSingleProbe(targetUrl, p, fetchFn, timeoutMs))
  );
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

export async function runLoadBurst(targetUrl, concurrency = 10, fetchFn = fetch, timeoutMs = 5000) {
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

export async function runSlaCheck(targetUrl, fetchFn = fetch, timeoutMs = 3000) {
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
