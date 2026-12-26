import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/worker.mjs";

describe("chaos-probe x402 pay-per-probe", () => {
  it("serves /.well-known/x402 discovery manifest", async () => {
    const res = await handleRequest(new Request("https://chaos-probe.example/.well-known/x402"));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.x402Version, 2);
    assert.equal(data.routes[0].path, "/v1/paid/burst");
    assert.equal(data.routes[0].priceUsd, 0.005);
  });

  it("gates POST /v1/paid/burst with HTTP 402 + PAYMENT-REQUIRED", async () => {
    const res = await handleRequest(
      new Request("https://chaos-probe.example/v1/paid/burst", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/health", concurrency: 5 }),
      })
    );
    assert.equal(res.status, 402);
    const hdr = res.headers.get("PAYMENT-REQUIRED");
    assert.ok(hdr);
    const decoded = JSON.parse(Buffer.from(hdr, "base64").toString("utf8"));
    assert.equal(decoded.accepts[0].amount, "5000");
  });
});
