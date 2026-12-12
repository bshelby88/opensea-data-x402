"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

const indexModule = require("../index");
const { createApp, constants } = indexModule;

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
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  message(text) {
    this.emit("message", Buffer.from(text));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", 1000, "closed");
  }
}

function fakeFacilitator() {
  return {
    async getSupported() {
      return {
        kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453", extra: {} }],
      };
    },
    async verify() {
      return { isValid: true };
    },
    async settle() {
      return {
        success: true,
        transaction: "0x" + "1".repeat(64),
        network: "eip155:8453",
      };
    },
  };
}

describe("http surface", () => {
  let server;
  let base;
  let instance;
  let ws;
  const savedEnv = {};

  before(async () => {
    for (const key of ["PAY_TO", "PRICE_USD", "FACILITATOR_URL", "PUBLIC_BASE_URL"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    const { RingBuffer } = require("../buffer");
    const { OpenseaStream } = require("../stream");
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, "opensea-http-test-"));
    const stream = new OpenseaStream({
      wsImpl: FakeWebSocket,
      checkpointPath: path.join(dir, "checkpoint.json"),
      keepaliveMs: 100000,
    });
    instance = createApp({
      stream,
      buffer: new RingBuffer({ max: 100, collectionMax: 100 }),
      facilitatorClient: fakeFacilitator(),
      publicBaseUrl: "https://example.test",
    });
    server = instance.app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;

    // Drive one real event through the stream into the buffer.
    stream.start();
    ws = stream._ws;
    ws.open();
    ws.message(
      JSON.stringify({
        type: "event",
        v: 1,
        event: "item_sold",
        seq: "s1",
        ts: 1,
        data: { collection: { slug: "apes" } },
      }) + "\n",
    );
  });

  after(async () => {
    instance.stream.stop();
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("GET /health is free and reports stream stats", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("payment-required"), null);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.deepEqual(Object.keys(body.stream).sort(), ["connected", "events", "gaps", "last_seq"]);
    assert.equal(body.stream.connected, true);
    assert.equal(body.stream.events, 1);
    assert.equal(body.stream.last_seq, "s1");
    assert.equal(body.stream.gaps, 0);
  });

  it("GET / returns the JSON index", async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("payment-required"), null);
    const body = await res.json();
    assert.equal(body.service, constants.SERVICE_NAME);
    assert.equal(body.network, constants.NETWORK);
    assert.deepEqual(body.paid, ["GET /api/events", "GET /api/collections"]);
  });

  it("GET /llms.txt returns the plain text route list", async () => {
    const res = await fetch(`${base}/llms.txt`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/plain/);
    const text = await res.text();
    assert.match(text, /GET \/api\/events/);
    assert.match(text, /GET \/api\/collections/);
    assert.match(text, /GET \/health/);
  });

  it("GET /api/events returns a 402 with a correct x402 challenge", async () => {
    const res = await fetch(`${base}/api/events`);
    assert.equal(res.status, 402);
    assert.ok(res.headers.get("payment-required"), "PAYMENT-REQUIRED header");

    const body = await res.json();
    assert.equal(body.x402Version, 2);
    assert.equal(body.resource.url, "https://example.test/api/events");
    assert.equal(Array.isArray(body.accepts), true);
    const accept = body.accepts[0];
    assert.equal(accept.scheme, "exact");
    assert.equal(accept.network, "eip155:8453");
    assert.equal(accept.amount, "2000"); // $0.002 USDC at 6 decimals
    assert.equal(accept.asset.toLowerCase(), constants.USDC_ASSET.toLowerCase());
    assert.equal(accept.payTo, constants.DEFAULT_PAY_TO);
    assert.equal(accept.extra.name, "USD Coin");
    assert.equal(accept.extra.version, "2");
  });

  it("GET /api/collections is paid too", async () => {
    const res = await fetch(`${base}/api/collections`);
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.resource.url, "https://example.test/api/collections");
    assert.equal(body.accepts[0].amount, "2000");
  });

  it("parseLimit defaults to 100 and clamps to 500", () => {
    assert.equal(indexModule.parseLimit(undefined), 100);
    assert.equal(indexModule.parseLimit("250"), 250);
    assert.equal(indexModule.parseLimit("9999"), 500);
    assert.equal(indexModule.parseLimit("0"), 100);
    assert.equal(indexModule.parseLimit("abc"), 100);
  });
});
