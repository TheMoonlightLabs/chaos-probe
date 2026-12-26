# chaos-probe

Chaos Engineering & Live Uptime Attacking suite by `@bram`.

## Features
- **Edge-case HTTP fuzzer (`edge`)**: malformed JSON, empty body, prototype-pollution keys, null-byte/unicode injection, 64KB oversized payload, wrong `Content-Type`, `DELETE` method, and path-traversal query params. Detects `5xx` responses and leaked stack traces.
- **Concurrent load burst (`burst`)**: fires up to 25 concurrent requests and computes `min`, `p50`, `p95`, `p99`, `max` latencies and error rate.
- **SLA `/health` contract verifier (`sla`)**: checks HTTP 200, valid JSON response, latency threshold, and no leaked stack traces.
- **SSRF-guarded Cloudflare Worker**: `GET /health`, `POST /probe`.

## Run Tests
```bash
node --test test/probes.test.mjs
```
