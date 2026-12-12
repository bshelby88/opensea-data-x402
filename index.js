"use strict";

const express = require("express");
const { paymentMiddleware } = require("@x402/express");
const { x402ResourceServer, HTTPFacilitatorClient } = require("@x402/core/server");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const { declareDiscoveryExtension } = require("@x402/extensions/bazaar");

const { RingBuffer } = require("./buffer");
const { OpenseaStream, buildStreamUrl } = require("./stream");
const { OpenseaRest } = require("./rest");

const NETWORK = "eip155:8453"; // Base mainnet
// Base mainnet USDC (6 decimals) - the asset the exact scheme resolves for
// eip155:8453 when a route only declares a dollar price.
const USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DEFAULT_PAY_TO = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const DEFAULT_FACILITATOR_URL = "https://raen-facilitator.fly.dev/facilitator";
const DEFAULT_PRICE_USD = "0.002";
const DEFAULT_COLLECTION_PRICE_USD = "0.005";
const DEFAULT_NFT_PRICE_USD = "0.005";
const DEFAULT_REST_EVENTS_PRICE_USD = "0.002";
const DEFAULT_SEARCH_PRICE_USD = "0.002";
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

function collectStrings(value) {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map(String).filter(Boolean);
}

function toOpenApiPath(path) {
  return path.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, "{$1}");
}

/**
 * Single source of truth for the public route catalog: used by /,
 * /llms.txt, /openapi.json and /.well-known/agent-card.json.
 */
function buildRouteCatalog(prices) {
  const pathParam = (name) => ({ name, in: "path", required: true, schema: { type: "string" } });
  const queryString = (name, description, extra = {}) => ({
    name,
    in: "query",
    required: false,
    description,
    schema: { type: "string", ...extra },
  });
  const queryInt = (name, description, def, max) => ({
    name,
    in: "query",
    required: false,
    description,
    schema: { type: "integer", default: def, minimum: 1, maximum: max },
  });

  return [
    { method: "GET", path: "/health", free: true, summary: "Stream status" },
    { method: "GET", path: "/", free: true, summary: "JSON service index" },
    { method: "GET", path: "/llms.txt", free: true, summary: "Plain-text route list" },
    { method: "GET", path: "/openapi.json", free: true, summary: "OpenAPI 3.1 description" },
    {
      method: "GET",
      path: "/.well-known/agent-card.json",
      free: true,
      summary: "Agent discovery card",
    },
    {
      method: "GET",
      path: "/api/events",
      price: prices.stream,
      summary: "Buffered OpenSea Stream v2 events",
      params: [
        queryString("collection", "Collection slug filter"),
        queryString("event", "Event type filter (e.g. item_sold)"),
        queryString("since", "Opaque seq checkpoint"),
        queryInt("limit", "Max events", 100, 500),
      ],
    },
    {
      method: "GET",
      path: "/api/collections",
      price: prices.stream,
      summary: "Per-collection counts of buffered stream events",
    },
    {
      method: "GET",
      path: "/api/collection/:slug",
      price: prices.collection,
      summary: "OpenSea collection metadata composed with its stats",
      params: [pathParam("slug")],
    },
    {
      method: "GET",
      path: "/api/nft/:chain/:address/:identifier",
      price: prices.nft,
      summary: "A single NFT by chain, contract address and token id",
      params: [pathParam("chain"), pathParam("address"), pathParam("identifier")],
    },
    {
      method: "GET",
      path: "/api/events/collection/:slug",
      price: prices.restEvents,
      summary: "OpenSea REST events for one collection",
      params: [
        pathParam("slug"),
        {
          name: "event_type",
          in: "query",
          required: false,
          description: "Event type filter (repeatable)",
          schema: { type: "array", items: { type: "string" } },
          style: "form",
          explode: true,
        },
        queryInt("limit", "Max events", 20, 50),
      ],
    },
    {
      method: "GET",
      path: "/api/search",
      price: prices.search,
      summary: "Search collections, NFTs and tokens",
      params: [
        { ...queryString("q", "Search query"), required: true },
        queryInt("limit", "Max results", 20, 50),
      ],
    },
  ];
}

function buildOpenApi({ catalog, config }) {
  const paths = {};
  for (const route of catalog) {
    const entry = {
      summary: route.summary,
      operationId: `${route.method.toLowerCase()}${route.path.replace(/[^a-zA-Z0-9]+/g, "_")}`,
      parameters: route.params || [],
      responses: {
        200: { description: "Success", content: { "application/json": { schema: { type: "object" } } } },
      },
    };
    if (!route.free) {
      entry.responses[402] = {
        description: "Payment Required (x402)",
        headers: {
          "PAYMENT-REQUIRED": { description: "Base64 JSON payment challenge", schema: { type: "string" } },
        },
        content: { "application/json": { schema: { type: "object" } } },
      };
      entry["x-payment"] = {
        protocol: "x402",
        scheme: "exact",
        network: config.network,
        asset: USDC_ASSET,
        payTo: config.payTo,
        price: route.price,
        facilitator: config.facilitatorUrl,
      };
    }
    paths[toOpenApiPath(route.path)] = paths[toOpenApiPath(route.path)] || {};
    paths[toOpenApiPath(route.path)][route.method.toLowerCase()] = entry;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: SERVICE_NAME,
      version: "1.0.0",
      description:
        "OpenSea Stream v2 events buffered in memory plus OpenSea REST v2 data, served over x402 on Base.",
    },
    servers: [{ url: config.publicBaseUrl }],
    paths,
  };
}

function buildAgentCard({ catalog, config }) {
  return {
    name: SERVICE_NAME,
    description:
      "OpenSea Stream v2 event buffer and OpenSea REST v2 data (collections, NFTs, events, search) served over x402.",
    url: config.publicBaseUrl,
    version: "1.0.0",
    capabilities: [
      "stream-events",
      "collection-metadata",
      "collection-stats",
      "nft-lookup",
      "collection-events",
      "search",
    ],
    payment: {
      protocol: "x402",
      scheme: "exact",
      network: config.network,
      asset: USDC_ASSET,
      payTo: config.payTo,
      facilitator: config.facilitatorUrl,
    },
    freeRoutes: catalog.filter((r) => r.free).map((r) => ({ method: r.method, path: r.path })),
    paidRoutes: catalog
      .filter((r) => !r.free)
      .map((r) => ({ method: r.method, path: r.path, price: r.price, summary: r.summary })),
    docs: `${config.publicBaseUrl}/llms.txt`,
  };
}

/**
 * Build an Express app. All collaborators are injectable for tests:
 *   { stream, buffer, facilitatorClient, payTo, priceUsd, facilitatorUrl,
 *     publicBaseUrl, network }
 */
function createApp(options = {}) {
  const payTo = options.payTo || process.env.PAY_TO || DEFAULT_PAY_TO;
  const priceUsd = normalizePrice(options.priceUsd || process.env.PRICE_USD || DEFAULT_PRICE_USD);
  const collectionPrice = normalizePrice(
    options.collectionPriceUsd || process.env.PRICE_COLLECTION_USD || DEFAULT_COLLECTION_PRICE_USD,
  );
  const nftPrice = normalizePrice(
    options.nftPriceUsd || process.env.PRICE_NFT_USD || DEFAULT_NFT_PRICE_USD,
  );
  const restEventsPrice = normalizePrice(
    options.restEventsPriceUsd ||
      process.env.PRICE_REST_EVENTS_USD ||
      DEFAULT_REST_EVENTS_PRICE_USD,
  );
  const searchPrice = normalizePrice(
    options.searchPriceUsd || process.env.PRICE_SEARCH_USD || DEFAULT_SEARCH_PRICE_USD,
  );
  const facilitatorUrl =
    options.facilitatorUrl || process.env.FACILITATOR_URL || DEFAULT_FACILITATOR_URL;
  const publicBaseUrl = (
    options.publicBaseUrl ||
    process.env.PUBLIC_BASE_URL ||
    DEFAULT_PUBLIC_BASE_URL
  ).replace(/\/+$/, "");
  const network = options.network || NETWORK;
  const catalog = buildRouteCatalog({
    stream: priceUsd,
    collection: collectionPrice,
    nft: nftPrice,
    restEvents: restEventsPrice,
    search: searchPrice,
  });

  const buffer = options.buffer || new RingBuffer();
  const stream =
    options.stream ||
    new OpenseaStream({
      collections: process.env.OPENSEA_COLLECTIONS,
      events: process.env.OPENSEA_EVENTS,
      apiKey: process.env.OPENSEA_API_KEY,
    });
  const rest = options.rest || new OpenseaRest({ apiKey: process.env.OPENSEA_API_KEY });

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
      description:
        "OpenSea Stream API v2 events buffered in memory plus OpenSea REST v2 data, served over x402.",
      network,
      asset: USDC_ASSET,
      payTo,
      price: `${priceUsd} USDC`,
      free: ["GET /", "GET /health", "GET /llms.txt", "GET /openapi.json", "GET /.well-known/agent-card.json"],
      paid: ["GET /api/events", "GET /api/collections"],
      paid_rest: [
        "GET /api/collection/:slug",
        "GET /api/nft/:chain/:address/:identifier",
        "GET /api/events/collection/:slug",
        "GET /api/search",
      ],
      docs: `${publicBaseUrl}/llms.txt`,
    });
  });

  app.get("/openapi.json", (_req, res) => {
    res.json(
      buildOpenApi({
        catalog,
        config: { network, payTo, facilitatorUrl, publicBaseUrl },
      }),
    );
  });

  app.get("/.well-known/x402.json", (_req, res) => {
    res.json({
      version: "2.0.0",
      service: {
        name: SERVICE_NAME,
        description:
          "OpenSea Stream API v2 events buffered in memory plus OpenSea REST v2 data, served over x402.",
        operator: "Royal Agentic Enterprises",
      },
      network,
      payTo,
      facilitator: facilitatorUrl,
      resources: catalog
        .filter((r) => !r.free)
        .map((r) => ({
          method: r.method,
          path: r.path,
          url: `${publicBaseUrl}${r.path}`,
          price: `${r.price} USDC`,
          mimeType: "application/json",
          description: r.summary,
        })),
      free: catalog.filter((r) => r.free).map((r) => `${r.method} ${r.path}`),
      docs: `${publicBaseUrl}/llms.txt`,
    });
  });

  app.get("/.well-known/agent-card.json", (_req, res) => {
    res.json(
      buildAgentCard({
        catalog,
        config: { network, payTo, facilitatorUrl, publicBaseUrl },
      }),
    );
  });

  app.get("/llms.txt", (_req, res) => {
    const free = catalog.filter((r) => r.free);
    const paid = catalog.filter((r) => !r.free);
    res.type("text/plain").send(
      [
        `# ${SERVICE_NAME}`,
        "",
        "OpenSea Stream API v2 events, buffered in memory, plus OpenSea REST API v2 data, served over x402.",
        "Payment: USDC on Base (eip155:8453), x402 exact scheme.",
        "",
        "## Free",
        ...free.map((r) => `${r.method} ${r.path} - ${r.summary}`),
        "",
        "## Paid",
        ...paid.map((r) => `${r.method} ${r.path} - ${r.price} USDC - ${r.summary}`),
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

  // [402-INSTRUCTIONS 2026-12-12] every 402 tells the buyer settle -> retry -> claim.
  const PAYMENT_INSTRUCTIONS_402 = {
    step_1: "Settle on-chain: send the exact USDC amount to payTo on eip155:8453 (EIP-3009 transferWithAuthorization, x402 'exact' scheme).",
    step_2: "REPEAT your original request with header 'x-payment' set to the base64 settlement payload from your x402 client. You will then receive the paid response.",
    already_settled: "If you already settled on-chain but never got your result, claim it at https://settlement-collector.fly.dev/storefront/claims with your tx hash.",
    docs: "https://bshelby88.github.io/x402-cookbook/",
  };
  app.use((req, res, next) => {
    const originalEnd = res.end.bind(res);
    res.end = function (chunk, encoding, cb) {
      if (res.statusCode === 402) {
        try {
          let text = chunk == null ? "" : String(chunk).trim();
          const token = res.getHeader("payment-required");
          if ((text === "" || text === "{}") && token) {
            let b64 = String(token).replace(/-/g, "+").replace(/_/g, "/");
            while (b64.length % 4) b64 += "=";
            text = JSON.stringify(JSON.parse(Buffer.from(b64, "base64").toString("utf8")));
          }
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !parsed.payment_instructions) {
            parsed.payment_instructions = PAYMENT_INSTRUCTIONS_402;
            const body = JSON.stringify(parsed);
            if (!res.headersSent) {
              if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json");
              if (res.getHeader("content-length")) res.setHeader("content-length", Buffer.byteLength(body));
            }
            chunk = body;
            if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
            else if (typeof chunk === "string" && encoding == null) encoding = "utf8";
          }
        } catch (_) { /* keep the original body */ }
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
    extensions: {
      ...declareDiscoveryExtension({
        method: "GET",
        input: { collection: "pudgypenguins", event: "sale", limit: "10" },
        output: { example: { ok: true, count: 1, events: [], live_seq: 12345 } },
      }),
    },
  };
  const collectionsRoute = {
    accepts: { scheme: "exact", price: priceUsd, network, payTo },
    resource: `${publicBaseUrl}/api/collections`,
    serviceName: SERVICE_NAME,
    description: "Per-collection counts of buffered OpenSea Stream v2 events.",
    mimeType: "application/json",
    extensions: {
      ...declareDiscoveryExtension({
        method: "GET",
        output: { example: { ok: true, total: 1, collections: [{ collection: "pudgypenguins", count: 1 }], live_seq: 12345 } },
      }),
    },
  };

  // REST-backed routes are parameterized, so the resource URL is taken from
  // the actual request instead of a fixed template.
  const restRoute = (price, description, inputExample = {}) => ({
    accepts: { scheme: "exact", price, network, payTo },
    serviceName: SERVICE_NAME,
    description,
    mimeType: "application/json",
    extensions: {
      ...declareDiscoveryExtension({ method: "GET", input: inputExample }),
    },
  });
  const collectionRoute = restRoute(
    collectionPrice,
    "OpenSea collection metadata composed with collection stats.",
    { slug: "pudgypenguins" },
  );
  const nftRoute = restRoute(nftPrice, "A single NFT by chain, contract address and token id.", {
    chain: "base",
    address: "0xdd7f74d00c6b7351cc1fd98e7150cf88987c880d",
    identifier: "1",
  });
  const restEventsRoute = restRoute(
    restEventsPrice,
    "OpenSea REST events for one collection. Filter by event_type (repeatable), limit <= 50.",
    { slug: "pudgypenguins", event_type: "sale", limit: "10" },
  );
  const searchRoute = restRoute(searchPrice, "Search OpenSea collections, NFTs and tokens.", {
    query: "pudgy",
  });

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
        "GET /api": eventsRoute,
        "GET /api/collections": collectionsRoute,
        "GET /api/collection/:slug": collectionRoute,
        "GET /api/nft/:chain/:address/:identifier": nftRoute,
        "GET /api/events/collection/:slug": restEventsRoute,
        "GET /api/search": searchRoute,
      },
      x402Server,
      undefined,
      undefined,
      syncFacilitatorOnStart,
    ),
  );

  // ---- paid routes -------------------------------------------------------
  // /api is the alias the 402index row points at; keep it identical to /api/events.
  const streamEventsHandler = (req, res) => {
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
  };
  app.get("/api/events", streamEventsHandler);
  app.get("/api", streamEventsHandler);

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

  // ---- REST-backed paid routes -------------------------------------------
  // Upstream failures are surfaced with the upstream status (5xx -> 502);
  // these handlers never answer 500 because of an OpenSea error.
  const sendRestError = (res, result) => {
    const status = result.status >= 500 ? 502 : result.status || 502;
    const error = result.error || (result.codes || []).join("; ") || "upstream error";
    res.status(status).json({ ok: false, status, error });
  };
  const sendRestOk = (res, data, cached) => {
    res.json({ ok: true, source: "opensea", data, cached: Boolean(cached) });
  };

  app.get("/api/collection/:slug", async (req, res) => {
    const slug = encodeURIComponent(req.params.slug);
    const [collection, stats] = await Promise.all([
      rest.get(`/collections/${slug}`),
      rest.get(`/collections/${slug}/stats`),
    ]);
    if (!collection.ok) return sendRestError(res, collection);
    if (!stats.ok) return sendRestError(res, stats);
    sendRestOk(
      res,
      { collection: collection.data, stats: stats.data },
      collection.cached && stats.cached,
    );
  });

  app.get("/api/nft/:chain/:address/:identifier", async (req, res) => {
    const { chain, address, identifier } = req.params;
    const result = await rest.get(
      `/chain/${encodeURIComponent(chain)}/contract/${encodeURIComponent(address)}/nfts/${encodeURIComponent(identifier)}`,
    );
    if (!result.ok) return sendRestError(res, result);
    sendRestOk(res, result.data, result.cached);
  });

  app.get("/api/events/collection/:slug", async (req, res) => {
    const slug = encodeURIComponent(req.params.slug);
    const eventType = collectStrings(req.query.event_type);
    const limit = parseLimit(req.query.limit, 20, 50);
    const result = await rest.get(`/events/collection/${slug}`, {
      event_type: eventType,
      limit,
    });
    if (!result.ok) return sendRestError(res, result);
    sendRestOk(res, result.data, result.cached);
  });

  app.get("/api/search", async (req, res) => {
    const q = firstString(req.query.q);
    if (!q) return res.status(400).json({ ok: false, status: 400, error: "q is required" });
    const limit = parseLimit(req.query.limit, 20, 50);
    const result = await rest.get("/search", { query: q, limit });
    if (!result.ok) return sendRestError(res, result);
    sendRestOk(res, result.data, result.cached);
  });

  return {
    app,
    stream,
    buffer,
    rest,
    x402Server,
    ensureFacilitator,
    config: {
      payTo,
      priceUsd,
      collectionPrice,
      nftPrice,
      restEventsPrice,
      searchPrice,
      network,
      facilitatorUrl,
      publicBaseUrl,
    },
  };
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
module.exports.OpenseaRest = OpenseaRest;
module.exports.buildStreamUrl = buildStreamUrl;
module.exports.parseLimit = parseLimit;
module.exports.constants = {
  NETWORK,
  USDC_ASSET,
  DEFAULT_PAY_TO,
  DEFAULT_FACILITATOR_URL,
  DEFAULT_PRICE_USD,
  DEFAULT_COLLECTION_PRICE_USD,
  DEFAULT_NFT_PRICE_USD,
  DEFAULT_REST_EVENTS_PRICE_USD,
  DEFAULT_SEARCH_PRICE_USD,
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
