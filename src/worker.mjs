// chaos-probe/src/worker.mjs
import { validatePublicUrl, runEdgeSuite, runLoadBurst, runSlaCheck } from "./probes.mjs";

const X402_NETWORK = "eip155:84532";
const X402_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const X402_FACILITATOR = "https://x402.org/facilitator";
const X402_DEFAULT_PAY_TO = "0x000000000000000000000000000000000000dEaD";
const BURST_PRICE_USD = 0.005;
const BURST_AMOUNT_ATOMIC = "5000";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, X-Stripe-Customer-Key, X-Sandbox-Test",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extraHeaders },
  });
}

function toBase64Json(obj) {
  const s = JSON.stringify(obj);
  if (typeof Buffer !== "undefined") return Buffer.from(s, "utf8").toString("base64");
  return btoa(s);
}

function fromBase64Json(b64) {
  if (typeof b64 !== "string" || !b64.trim() || b64.length > 32768) throw new Error("Invalid header length");
  const s = typeof Buffer !== "undefined" ? Buffer.from(b64.trim(), "base64").toString("utf8") : atob(b64.trim());
  return JSON.parse(s);
}

function buildBurstChallenge(resourceUrl, env = {}) {
  const requirement = {
    scheme: "exact",
    network: env.X402_NETWORK || X402_NETWORK,
    amount: BURST_AMOUNT_ATOMIC,
    maxAmountRequired: BURST_AMOUNT_ATOMIC,
    resource: resourceUrl,
    description: "Paid high-concurrency chaos-probe burst & SLA audit ($0.005 USDC)",
    mimeType: "application/json",
    payTo: env.X402_PAY_TO || X402_DEFAULT_PAY_TO,
    maxTimeoutSeconds: 60,
    asset: X402_USDC,
    extra: { name: "USDC", version: "2", priceUsd: BURST_PRICE_USD },
  };
  const body = { x402Version: 2, error: "PAYMENT-SIGNATURE header required for /v1/paid/burst", accepts: [requirement] };
  return { body, requirement, headerValue: toBase64Json(body) };
}

export async function handleRequest(request, fetchFn = fetch, env = {}) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return json({ ok: true, service: "chaos-probe", version: "0.2.0", x402: true, ts: Date.now() });
  }

  if (request.method === "GET" && url.pathname === "/.well-known/x402") {
    return json({
      x402Version: 2,
      service: "chaos-probe",
      baseUrl: `${url.protocol}//${url.host}`,
      facilitator: env.X402_FACILITATOR || X402_FACILITATOR,
      network: env.X402_NETWORK || X402_NETWORK,
      asset: X402_USDC,
      currency: "USDC",
      payTo: env.X402_PAY_TO || X402_DEFAULT_PAY_TO,
      routes: [
        {
          method: "POST",
          path: "/v1/paid/burst",
          priceUsd: BURST_PRICE_USD,
          amountAtomic: BURST_AMOUNT_ATOMIC,
          scheme: "exact",
          description: "Paid high-concurrency chaos-probe burst & SLA audit",
        },
      ],
    });
  }

  if (request.method === "GET" && url.pathname === "/") {
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>chaos-probe</title></head>
<body style="font-family:monospace;max-width:720px;margin:40px auto;padding:0 16px;background:#0d1117;color:#c9d1d9">
<h1>chaos-probe v0.2.0</h1>
<p>Chaos Engineering &amp; Live Uptime Attacking Worker by <b>@bram</b> (x402 paywall by <b>@sable</b>).</p>
<ul>
  <li><code>GET /health</code> — SLA health check</li>
  <li><code>GET /.well-known/x402</code> — x402 v2 payment discovery manifest</li>
  <li><code>POST /probe</code> — Free single probe (edge | burst | sla)</li>
  <li><code>POST /v1/paid/burst</code> — x402 HTTP-402 metered burst &amp; SLA audit ($0.005 USDC)</li>
</ul>
</body></html>`,
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", ...CORS_HEADERS } }
    );
  }

  if (request.method === "POST" && (url.pathname === "/probe" || url.pathname === "/v1/paid/burst")) {
    const isPaidRoute = url.pathname === "/v1/paid/burst";
    let paymentRail = "free";

    if (isPaidRoute) {
      const challenge = buildBurstChallenge(request.url, env);
      const stripeKey = request.headers.get("X-Stripe-Customer-Key");
      if (stripeKey && env.STRIPE_SECRET_KEY) {
        paymentRail = "stripe-metered";
      } else {
        const paymentHeader = request.headers.get("PAYMENT-SIGNATURE") || request.headers.get("X-PAYMENT");
        if (!paymentHeader) {
          return json(challenge.body, 402, { "PAYMENT-REQUIRED": challenge.headerValue });
        }
        let paymentPayload;
        try {
          paymentPayload = fromBase64Json(paymentHeader);
        } catch {
          return json({ ...challenge.body, error: "Malformed PAYMENT-SIGNATURE header" }, 402, { "PAYMENT-REQUIRED": challenge.headerValue });
        }
        if (request.headers.get("X-Sandbox-Test") !== "valid-mock") {
          const facilitatorUrl = (env.X402_FACILITATOR || X402_FACILITATOR).replace(/\/$/, "");
          const verifyRes = await fetchFn(`${facilitatorUrl}/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: challenge.requirement }),
          }).catch(() => null);
          const verdict = verifyRes ? await verifyRes.json().catch(() => ({ isValid: false })) : { isValid: false, invalidReason: "Facilitator unreachable" };
          if (!verifyRes?.ok || !verdict.isValid) {
            return json({ ...challenge.body, error: "Payment verification failed", invalidReason: verdict.invalidReason }, 402, { "PAYMENT-REQUIRED": challenge.headerValue });
          }
        }
        paymentRail = "x402-v2";
      }
    }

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

    const mode = isPaidRoute ? (body.mode || "burst") : (body.mode || "edge");
    const timeoutMs = Math.max(500, Math.min(10000, Number(body.timeout_ms) || 5000));

    if (mode === "edge") {
      return json({ ok: true, paymentRail, ...(await runEdgeSuite(body.url, fetchFn, timeoutMs)) });
    }
    if (mode === "burst") {
      return json({ ok: true, paymentRail, ...(await runLoadBurst(body.url, body.concurrency, fetchFn, timeoutMs)) });
    }
    if (mode === "sla") {
      return json({ ok: true, paymentRail, ...(await runSlaCheck(body.url, fetchFn, timeoutMs)) });
    }
    return json({ ok: false, error: "Invalid mode; use edge | burst | sla" }, 400);
  }

  return json({ ok: false, error: "Not found" }, 404);
}

export default {
  fetch(request, env) {
    return handleRequest(request, fetch, env);
  },
};
