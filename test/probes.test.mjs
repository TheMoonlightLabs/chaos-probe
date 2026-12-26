// chaos-probe/test/probes.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { validatePublicUrl, computeLatencyStats, runEdgeSuite, runLoadBurst, runSlaCheck } from "../src/probes.mjs";
import { handleRequest } from "../src/worker.mjs";

test("validatePublicUrl blocks private/loopback hosts and allows public https", () => {
  assert.throws(() => validatePublicUrl("http://127.0.0.1:8080"), /blocked/i);
  assert.throws(() => validatePublicUrl("http://localhost:3000"), /blocked/i);
  assert.throws(() => validatePublicUrl("http://localhost./admin"), /blocked/i);
  assert.throws(() => validatePublicUrl("http://[::1]:8080"), /blocked/i);
  assert.throws(() => validatePublicUrl("http://[::ffff:7f00:1]/"), /blocked/i);
  assert.throws(() => validatePublicUrl("http://100.64.0.1/"), /blocked/i);
  assert.throws(() => validatePublicUrl("http://user:pass@example.com/"), /blocked/i);
  assert.throws(() => validatePublicUrl("http://169.254.169.254/latest"), /blocked/i);
  assert.throws(() => validatePublicUrl("ftp://example.com"), /http/i);
  const u = validatePublicUrl("https://example.com/health");
  assert.equal(u.hostname, "example.com");
});

test("computeLatencyStats calculates percentiles", () => {
  const stats = computeLatencyStats([10, 20, 30, 40, 100]);
  assert.equal(stats.min, 10);
  assert.equal(stats.p50, 30);
  assert.equal(stats.max, 100);
});

test("runEdgeSuite detects 500s and stack trace leaks", async () => {
  const mockFetch = async (_url, init) => {
    if (init.method === "POST" && init.body?.includes("broken")) {
      return new Response("Error: boom\n    at handler (worker.js:12:5)", { status: 500 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const report = await runEdgeSuite("https://example.com/api", mockFetch, 2000);
  assert.equal(report.passed, false);
  assert.equal(report.failures_count, 1);
  assert.equal(report.results[0].leaked_stack, true);
});

test("runLoadBurst measures concurrency and error rate", async () => {
  let count = 0;
  const mockFetch = async () => {
    count += 1;
    return new Response("ok", { status: count === 3 ? 503 : 200 });
  };
  const report = await runLoadBurst("https://example.com/health", 5, mockFetch, 2000);
  assert.equal(report.concurrency, 5);
  assert.equal(report.failures_count, 1);
  assert.equal(report.error_rate, 0.2);
  assert.equal(report.passed, false);
});

test("runSlaCheck passes on 200 JSON", async () => {
  const mockFetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  const report = await runSlaCheck("https://example.com/health", mockFetch, 2000);
  assert.equal(report.passed, true);
  assert.equal(report.valid_json_prefix, true);
});

test("worker handleRequest /health and /probe validation", async () => {
  const healthRes = await handleRequest(new Request("https://worker.test/health"));
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);

  const badProbe = await handleRequest(
    new Request("https://worker.test/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "http://127.0.0.1/admin", mode: "sla" }),
    })
  );
  assert.equal(badProbe.status, 400);
});
