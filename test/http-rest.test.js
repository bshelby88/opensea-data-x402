"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

const { createApp, constants } = require("../index");
const { RingBuffer } = require("../buffer");
const { OpenseaStream } = require("../stream");

const TMP_ROOT = process.env.TMPDIR || os.tmpdir();

class FakeWebSocket extends EventEmitter {
  constructor(url, opts) {
    super();
    this.url = url;
    this.opts = opts;
    this.sent = [];
    this.readyState = 0;
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.emit("close", 1000, "closed");
  }
}

function fakeFacilitator() {
  return {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453", extra: {} }] };
    },
    async verify() {
      return { isValid: true };
    },
    async settle() {
      return { success: true, transaction: "0x" + "1".repeat(64), network: "eip155:8453" };
    },
  };
}

function paymentHeader(accept) {
  const payload = {
    x402Version: 2,
    accepted: accept,
    payload: {
      signature: "0x" + "ab".repeat(65),
      authorization: {
        from: "0x" + "11".repeat(20),
        to: accept.payTo,
        value: accept.amount,
        validAfter: "0",
        validBefore: "9999999999",
        nonce: "0x" + "22".repeat(32),
      },
    },
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

describe("REST-backed http surface", () => {
  let server;
  let base;
  let instance;
  let rest;
  const savedEnv = {};

  function mockRest() {
    const calls = [];
    const responses = new Map();
    return {
      calls,
      responses,
      async get(path, query) {
        calls.push({ path, query });
        const entry = responses.get(path);
        if (typeof entry === "function") return entry();
        return entry || { ok: true, status: 200, data: { path }, cached: false };
      },
    };
  }

  before(async () => {
    for (const key of [
      "PAY_TO",
      "PRICE_USD",
      "PRICE_COLLECTION_USD",
      "PRICE_NFT_USD",
      "PRICE_REST_EVENTS_USD",
      "PRICE_SEARCH_USD",
      "FACILITATOR_URL",
      "PUBLIC_BASE_URL",
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, "opensea-rest-http-test-"));
    const stream = new OpenseaStream({
      wsImpl: FakeWebSocket,
      checkpointPath: path.join(dir, "checkpoint.json"),
      keepaliveMs: 100000,
    });
    rest = mockRest();
    instance = createApp({
      stream,
      buffer: new RingBuffer({ max: 100, collectionMax: 100 }),
      rest,
      facilitatorClient: fakeFacilitator(),
      publicBaseUrl: "https://example.test",
    });
    server = instance.app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    instance.stream.stop();
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function challenge(pathname) {
    const res = await fetch(`${base}${pathname}`);
    assert.equal(res.status, 402, `${pathname} should require payment`);
    assert.ok(res.headers.get("payment-required"), "PAYMENT-REQUIRED header");
    const body = await res.json();
    return body;
  }

  async function paidGet(pathname) {
    const body = await challenge(pathname);
    const accept = body.accepts[0];
    const res = await fetch(`${base}${pathname}`, {
      headers: { "payment-signature": paymentHeader(accept) },
    });
    return { res, accept, challenge: body };
  }

  it("GET /api/collection/:slug is paid at $0.005 with a concrete resource URL", async () => {
    const body = await challenge("/api/collection/apes");
    const accept = body.accepts[0];
    assert.equal(accept.scheme, "exact");
    assert.equal(accept.network, "eip155:8453");
    assert.equal(accept.amount, "5000");
    assert.equal(accept.payTo, constants.DEFAULT_PAY_TO);
    assert.equal(body.resource.url, `http://127.0.0.1:${server.address().port}/api/collection/apes`);
  });

  it("GET /api/nft/:chain/:address/:identifier is paid at $0.005", async () => {
    const body = await challenge("/api/nft/ethereum/0x0000000000000000000000000000000000000001/7");
    assert.equal(body.accepts[0].amount, "5000");
  });

  it("GET /api/events/collection/:slug is paid at $0.002", async () => {
    const body = await challenge("/api/events/collection/apes");
    assert.equal(body.accepts[0].amount, "2000");
  });

  it("GET /api/search is paid at $0.002", async () => {
    const body = await challenge("/api/search?q=apes");
    assert.equal(body.accepts[0].amount, "2000");
  });

  it("paid collection request composes collection + stats", async () => {
    rest.responses.set("/collections/apes", {
      ok: true,
      status: 200,
      data: { collection: "apes-meta" },
      cached: false,
    });
    rest.responses.set("/collections/apes/stats", {
      ok: true,
      status: 200,
      data: { total_volume: 42 },
      cached: true,
    });
    const { res } = await paidGet("/api/collection/apes");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      ok: true,
      source: "opensea",
      data: { collection: { collection: "apes-meta" }, stats: { total_volume: 42 } },
      cached: false,
    });
  });

  it("paid NFT request returns the REST payload", async () => {
    rest.responses.set("/chain/ethereum/contract/0xabc/nfts/7", {
      ok: true,
      status: 200,
      data: { nft: { identifier: "7" } },
      cached: false,
    });
    const { res } = await paidGet("/api/nft/ethereum/0xabc/7");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.source, "opensea");
    assert.deepEqual(body.data, { nft: { identifier: "7" } });
  });

  it("paid events request forwards event_type filters and clamps limit to 50", async () => {
    rest.responses.set("/events/collection/apes", {
      ok: true,
      status: 200,
      data: { asset_events: [] },
      cached: false,
    });
    const { res } = await paidGet(
      "/api/events/collection/apes?event_type=order&event_type=sale&limit=999",
    );
    assert.equal(res.status, 200);
    const call = rest.calls.find((c) => c.path === "/events/collection/apes");
    assert.deepEqual(call.query, { event_type: ["order", "sale"], limit: 50 });
  });

  it("paid search requires q and forwards the query", async () => {
    const missing = await paidGet("/api/search");
    assert.equal(missing.res.status, 400);
    assert.equal((await missing.res.json()).ok, false);

    rest.responses.set("/search", { ok: true, status: 200, data: { results: [] }, cached: false });
    const { res } = await paidGet("/api/search?q=ape");
    assert.equal(res.status, 200);
    const call = rest.calls.find((c) => c.path === "/search");
    assert.deepEqual(call.query, { query: "ape", limit: 20 });
  });

  it("maps upstream 404 to a 404 body and never 500", async () => {
    rest.responses.set("/collections/nope", {
      ok: false,
      status: 404,
      codes: ["Collection not found"],
      error: "Collection not found",
    });
    const { res } = await paidGet("/api/collection/nope");
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), {
      ok: false,
      status: 404,
      error: "Collection not found",
    });
  });

  it("maps upstream 5xx to 502", async () => {
    rest.responses.set("/search", {
      ok: false,
      status: 503,
      codes: ["upstream down"],
      error: "upstream down",
    });
    const { res } = await paidGet("/api/search?q=ape");
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.status, 502);
  });

  it("GET /openapi.json is a valid OpenAPI 3.1 doc listing every route", async () => {
    const res = await fetch(`${base}/openapi.json`);
    assert.equal(res.status, 200);
    const doc = await res.json();
    assert.equal(doc.openapi, "3.1.0");
    assert.equal(doc.info.title, constants.SERVICE_NAME);
    for (const p of [
      "/health",
      "/llms.txt",
      "/openapi.json",
      "/.well-known/agent-card.json",
      "/api/events",
      "/api/collections",
      "/api/collection/{slug}",
      "/api/nft/{chain}/{address}/{identifier}",
      "/api/events/collection/{slug}",
      "/api/search",
    ]) {
      assert.ok(doc.paths[p], `openapi missing ${p}`);
    }
    assert.equal(doc.paths["/api/collection/{slug}"].get["x-payment"].price, "$0.005");
    assert.equal(doc.paths["/api/search"].get["x-payment"].price, "$0.002");
    assert.equal(doc.paths["/health"].get["x-payment"], undefined);
  });

  it("GET /.well-known/agent-card.json describes capabilities and paid routes", async () => {
    const res = await fetch(`${base}/.well-known/agent-card.json`);
    assert.equal(res.status, 200);
    const card = await res.json();
    assert.equal(card.name, constants.SERVICE_NAME);
    assert.equal(card.url, "https://example.test");
    assert.ok(card.description);
    assert.ok(Array.isArray(card.capabilities) && card.capabilities.includes("search"));
    const paths = card.paidRoutes.map((r) => r.path);
    assert.ok(paths.includes("/api/collection/:slug"));
    assert.ok(paths.includes("/api/nft/:chain/:address/:identifier"));
    assert.ok(paths.includes("/api/events/collection/:slug"));
    assert.ok(paths.includes("/api/search"));
    assert.equal(card.payment.network, "eip155:8453");
    assert.equal(card.payment.payTo, constants.DEFAULT_PAY_TO);
  });

  it("GET /llms.txt lists every free and paid route", async () => {
    const res = await fetch(`${base}/llms.txt`);
    const text = await res.text();
    for (const p of [
      "/health",
      "/openapi.json",
      "/.well-known/agent-card.json",
      "/api/events",
      "/api/collections",
      "/api/collection/:slug",
      "/api/nft/:chain/:address/:identifier",
      "/api/events/collection/:slug",
      "/api/search",
    ]) {
      assert.ok(text.includes(p), `llms.txt missing ${p}`);
    }
    assert.match(text, /\$0\.005 USDC/);
    assert.match(text, /\$0\.002 USDC/);
  });
});
