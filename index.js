"use strict";

const express = require("express");
const { paymentMiddleware } = require("@x402/express");
const { x402ResourceServer, HTTPFacilitatorClient } = require("@x402/core/server");
const { ExactEvmScheme } = require("@x402/evm/exact/server");

const { RingBuffer } = require("./buffer");
const { OpenseaStream, buildStreamUrl } = require("./stream");

const NETWORK = "eip155:8453"; // Base mainnet
// Base mainnet USDC (6 decimals) - the asset the exact scheme resolves for
// eip155:8453 when a route only declares a dollar price.
const USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DEFAULT_PAY_TO = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const DEFAULT_FACILITATOR_URL = "https://raen-facilitator.fly.dev/facilitator";
const DEFAULT_PRICE_USD = "0.002";
const DEFAULT_PUBLIC_BASE_URL = "https://opensea-stream-x402.fly.dev";
const SERVICE_NAME = "opensea-stream-x402";

function normalizePrice(value) {
  const raw = String(value ?? DEFAULT_PRICE_USD).trim();
  return raw.startsWith("$") ? raw : `$${raw}`;
}

function firstString(value) {
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : undefined;
  return value === undefined ? undefined : String(value);
}

function parseLimit(value, fallback = 100, max = 500) {
  const n = Number.parseInt(firstString(value) ?? "", 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

/**
 * Build an Express app. All collaborators are injectable for tests:
 *   { stream, buffer, facilitatorClient, payTo, priceUsd, facilitatorUrl,
 *     publicBaseUrl, network }
 */
function createApp(options = {}) {
  const payTo = options.payTo || process.env.PAY_TO || DEFAULT_PAY_TO;
  const priceUsd = normalizePrice(options.priceUsd || process.env.PRICE_USD || DEFAULT_PRICE_USD);
  const facilitatorUrl =
    options.facilitatorUrl || process.env.FACILITATOR_URL || DEFAULT_FACILITATOR_URL;
  const publicBaseUrl = (
    options.publicBaseUrl ||
    process.env.PUBLIC_BASE_URL ||
    DEFAULT_PUBLIC_BASE_URL
  ).replace(/\/+$/, "");
  const network = options.network || NETWORK;

  const buffer = options.buffer || new RingBuffer();
  const stream =
    options.stream ||
    new OpenseaStream({
      collections: process.env.OPENSEA_COLLECTIONS,
      events: process.env.OPENSEA_EVENTS,
      apiKey: process.env.OPENSEA_API_KEY,
    });

  // The stream feeds the buffer exactly once per event.
  stream.on("event", (event) => {
    buffer.push({
      seq: event.seq,
      collection: event.collection,
      event: event.event,
      ts: event.ts,
      data: event.data,
    });
  });

  stream.on("error", (err) => {
    console.error("[stream] error:", err && err.message ? err.message : err);
  });
  stream.on("open", () => console.log("[stream] connected"));
  stream.on("close", ({ code, reason }) => console.log("[stream] closed", code, reason));
  stream.on("reconnect", (info) =>
    console.log("[stream] reconnect in", info.delay_ms, "ms (attempt", info.attempt + ")"),
  );

  const facilitatorClient =
    options.facilitatorClient || new HTTPFacilitatorClient({ url: facilitatorUrl });
  const x402Server = new x402ResourceServer(facilitatorClient);
  x402Server.register(network, new ExactEvmScheme());
  // Eager facilitator sync is opt-in: an injected client (tests) syncs on the
  // payment middleware; the default instance stays lazy so importing this
  // module never performs a network call.
  const syncFacilitatorOnStart = options.syncFacilitatorOnStart ?? Boolean(options.facilitatorClient);
  let facilitatorInitPromise = null;
  const ensureFacilitator = () => {
    if (!facilitatorInitPromise) {
      facilitatorInitPromise = x402Server.initialize().catch((err) => {
        facilitatorInitPromise = null;
        throw err;
      });
    }
    return facilitatorInitPromise;
  };

  const app = express();
  app.disable("x-powered-by");

  // CORS: the 402 challenge rides the PAYMENT-REQUIRED header, so expose it.
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "payment-required, payment-response, x-payment-response");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "content-type, payment-signature, x-payment");
      res.status(204).end();
      return;
    }
    next();
  });

  // ---- free routes -------------------------------------------------------
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", stream: stream.stats() });
  });

  app.get("/", (_req, res) => {
    res.json({
      service: SERVICE_NAME,
      description: "OpenSea Stream API v2 events buffered and served over x402.",
      network,
      asset: USDC_ASSET,
      payTo,
      price: `${priceUsd} USDC`,
      free: ["GET /", "GET /health", "GET /llms.txt"],
      paid: ["GET /api/events", "GET /api/collections"],
      docs: `${publicBaseUrl}/llms.txt`,
    });
  });

  app.get("/llms.txt", (_req, res) => {
    res.type("text/plain").send(
      [
        `# ${SERVICE_NAME}`,
        "",
        "OpenSea Stream API v2 events, buffered in memory and served over x402.",
        "Payment: USDC on Base (eip155:8453), x402 exact scheme.",
        "",
        "## Free",
        "GET /health - stream status {connected, events, last_seq, gaps}",
        "GET / - JSON service index",
        "GET /llms.txt - this file",
        "",
        "## Paid",
        `GET /api/events?collection=&event=&since=&limit= - ${priceUsd} USDC (limit default 100, max 500)`,
        `GET /api/collections - ${priceUsd} USDC - per-collection event counts`,
        "",
        "## Payment flow",
        "1. Send the request without payment -> receive a 402 challenge.",
        "2. Sign a USDC transferWithAuthorization for the advertised amount.",
        "3. Re-send with the x-payment header.",
        "",
        `payTo: ${payTo}`,
        `facilitator: ${facilitatorUrl}`,
      ].join("\n"),
    );
  });

  // ---- x402 --------------------------------------------------------------
  // The middleware emits the challenge in the PAYMENT-REQUIRED header with an
  // empty JSON body. Mirror the decoded challenge into the 402 body so buyers
  // that only read the body can still pay.
  app.use((req, res, next) => {
    const originalEnd = res.end.bind(res);
    res.end = function (chunk, encoding, cb) {
      if (res.statusCode === 402) {
        try {
          const text = chunk == null ? "" : String(chunk).trim();
          const token = res.getHeader("payment-required");
          if ((text === "" || text === "{}") && token) {
            let b64 = String(token).replace(/-/g, "+").replace(/_/g, "/");
            while (b64.length % 4) b64 += "=";
            const body = JSON.stringify(
              JSON.parse(Buffer.from(b64, "base64").toString("utf8")),
            );
            if (!res.headersSent) {
              if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json");
              if (res.getHeader("content-length")) {
                res.setHeader("content-length", Buffer.byteLength(body));
              }
            }
            chunk = body;
            if (typeof encoding === "function") {
              cb = encoding;
              encoding = undefined;
            } else if (typeof chunk === "string" && encoding == null) {
              encoding = "utf8";
            }
          }
        } catch (_) {
          /* keep the original body on any decode failure */
        }
      }
      return originalEnd(chunk, encoding, cb);
    };
    next();
  });

  const eventsRoute = {
    accepts: { scheme: "exact", price: priceUsd, network, payTo },
    resource: `${publicBaseUrl}/api/events`,
    serviceName: SERVICE_NAME,
    description:
      "Buffered OpenSea Stream v2 events. Filter by collection, event type and since (an opaque seq checkpoint).",
    mimeType: "application/json",
  };
  const collectionsRoute = {
    accepts: { scheme: "exact", price: priceUsd, network, payTo },
    resource: `${publicBaseUrl}/api/collections`,
    serviceName: SERVICE_NAME,
    description: "Per-collection counts of buffered OpenSea Stream v2 events.",
    mimeType: "application/json",
  };

  // When the middleware is not allowed to sync the facilitator itself, make
  // sure the resource server is initialized before a paid route is evaluated.
  if (!syncFacilitatorOnStart) {
    app.use((req, res, next) => {
      if (!req.path.startsWith("/api/")) return next();
      ensureFacilitator()
        .then(() => next())
        .catch(() => res.status(503).json({ ok: false, error: "payment rail unavailable" }));
    });
  }

  app.use(
    paymentMiddleware(
      {
        "GET /api/events": eventsRoute,
        "GET /api/collections": collectionsRoute,
      },
      x402Server,
      undefined,
      undefined,
      syncFacilitatorOnStart,
    ),
  );

  // ---- paid routes -------------------------------------------------------
  app.get("/api/events", (req, res) => {
    const collection = firstString(req.query.collection);
    const event = firstString(req.query.event);
    const since = firstString(req.query.since);
    const limit = parseLimit(req.query.limit);
    const events = buffer.query({ collection, event, since, limit });
    res.json({
      ok: true,
      count: events.length,
      events,
      live_seq: stream.lastSeq ?? buffer.lastSeq ?? null,
    });
  });

  app.get("/api/collections", (_req, res) => {
    const collections = [...buffer.counts().entries()]
      .map(([collection, count]) => ({ collection, count }))
      .sort((a, b) => b.count - a.count || a.collection.localeCompare(b.collection));
    res.json({
      ok: true,
      total: buffer.size,
      collections,
      live_seq: stream.lastSeq ?? buffer.lastSeq ?? null,
    });
  });

  return { app, stream, buffer, x402Server, ensureFacilitator, config: { payTo, priceUsd, network, facilitatorUrl, publicBaseUrl } };
}

const defaultInstance = createApp();

module.exports = defaultInstance.app;
// Test hooks
module.exports.createApp = createApp;
module.exports.instance = defaultInstance;
module.exports.stream = defaultInstance.stream;
module.exports.buffer = defaultInstance.buffer;
module.exports.RingBuffer = RingBuffer;
module.exports.OpenseaStream = OpenseaStream;
module.exports.buildStreamUrl = buildStreamUrl;
module.exports.parseLimit = parseLimit;
module.exports.constants = {
  NETWORK,
  USDC_ASSET,
  DEFAULT_PAY_TO,
  DEFAULT_FACILITATOR_URL,
  DEFAULT_PRICE_USD,
  DEFAULT_PUBLIC_BASE_URL,
  SERVICE_NAME,
};

// Only listen when run directly; tests import the app without binding a port.
if (require.main === module) {
  const PORT = Number(process.env.PORT || 3000);
  const { stream, ensureFacilitator } = defaultInstance;

  ensureFacilitator()
    .then(() => console.log("x402 resource server initialized"))
    .catch((err) => console.error(`x402 init failed (paid routes will retry lazily): ${err.message}`));

  if (process.env.OPENSEA_API_KEY) {
    stream.start();
    console.log("OpenSea stream started");
  } else {
    console.warn("OPENSEA_API_KEY not set - stream not started (buffer will stay empty)");
  }

  defaultInstance.app.listen(PORT, () => {
    console.log(`${SERVICE_NAME} listening on :${PORT} (network=${NETWORK})`);
  });
}
