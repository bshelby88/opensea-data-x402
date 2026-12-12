"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

const { OpenseaStream, buildStreamUrl } = require("../stream");

class FakeWebSocket extends EventEmitter {
  constructor(url, opts) {
    super();
    this.url = url;
    this.opts = opts;
    this.sent = [];
    this.readyState = 0;
    FakeWebSocket.instances.push(this);
  }
  static reset() {
    FakeWebSocket.instances = [];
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
FakeWebSocket.instances = [];

const TMP_ROOT = process.env.TMPDIR || os.tmpdir();

function checkpointPath() {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "opensea-stream-test-"));
  return path.join(dir, "checkpoint.json");
}

function eventLine(seq, collection = "apes", event = "item_sold") {
  return (
    JSON.stringify({
      type: "event",
      v: 1,
      event,
      seq,
      ts: 1700000000000,
      data: { collection: { slug: collection }, payload: { seq } },
    }) + "\n"
  );
}

async function waitFor(fn, timeoutMs = 1000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("buildStreamUrl encodes collections, events and since", () => {
  assert.equal(
    buildStreamUrl({
      collections: ["a", "b"],
      events: ["item_sold", "item_listed"],
      since: "42",
    }),
    "wss://stream-api.opensea.io/subscribe/a,b?events=item_sold,item_listed&since=42",
  );
  assert.equal(
    buildStreamUrl({}),
    "wss://stream-api.opensea.io/subscribe",
  );
  assert.equal(
    buildStreamUrl({ collections: ["apes"], since: "abc" }),
    "wss://stream-api.opensea.io/subscribe/apes?since=abc",
  );
});

test("parses multi-line records, advances checkpoint, handles gap", () => {
  FakeWebSocket.reset();
  const stream = new OpenseaStream({
    wsImpl: FakeWebSocket,
    checkpointPath: checkpointPath(),
    keepaliveMs: 100000,
  });
  const events = [];
  const gaps = [];
  stream.on("event", (e) => events.push(e));
  stream.on("gap", (g) => gaps.push(g));

  stream.start();
  const ws = FakeWebSocket.instances[0];
  ws.open();

  ws.message(
    [
      '{"type":"welcome","topic":"apes","cursor":"c1"}',
      '{"cursor":"c2"}',
      '{"type":"event","v":1,"event":"item_sold","seq":"s1","ts":1,"data":{"collection":{"slug":"apes"}}}',
      '{"recovered":false,"reason":"lag","after":"s1","to":"s9"}',
      "",
    ].join("\n"),
  );

  assert.equal(stream.eventCount, 1);
  assert.equal(stream.gapCount, 1);
  assert.equal(stream.checkpoint, "s9");
  assert.equal(events[0].collection, "apes");
  assert.equal(events[0].event, "item_sold");
  assert.equal(gaps.length, 1);

  // Duplicate seq: opaque value repeated, must not be emitted twice.
  ws.message(eventLine("s1"));
  assert.equal(stream.eventCount, 1);

  // A record split across two WS messages is parsed once.
  ws.message('{"type":"event","v":1,"event":"item_listed","seq":"s2",');
  ws.message('"ts":2,"data":{"collection":{"slug":"punks"}}}\n');
  assert.equal(stream.eventCount, 2);
  assert.equal(events[1].collection, "punks");
  assert.equal(stream.checkpoint, "s2");

  stream.stop();
});

test("checkpoint is persisted to the checkpoint file", () => {
  FakeWebSocket.reset();
  const file = checkpointPath();
  const stream = new OpenseaStream({
    wsImpl: FakeWebSocket,
    checkpointPath: file,
    keepaliveMs: 100000,
  });
  stream.start();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message(eventLine("s1"));
  assert.equal(stream.checkpoint, "s1");
  assert.equal(stream.flushCheckpoint(), true);

  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.seq, "s1");
  stream.stop();
});

test("reconnects with since=<checkpoint> and exponential backoff", async () => {
  FakeWebSocket.reset();
  const file = checkpointPath();
  fs.writeFileSync(file, JSON.stringify({ seq: "s5" }));

  const delays = [];
  const stream = new OpenseaStream({
    wsImpl: FakeWebSocket,
    checkpointPath: file,
    keepaliveMs: 100000,
    backoffBaseMs: 1000,
    backoffMaxMs: 60000,
    delay: async (ms) => {
      delays.push(ms);
    },
  });

  stream.start();
  const ws1 = FakeWebSocket.instances[0];
  assert.match(ws1.url, /since=s5/);
  ws1.open();
  ws1.message(eventLine("s6"));
  ws1.close();

  await waitFor(() => FakeWebSocket.instances.length === 2);
  const ws2 = FakeWebSocket.instances[1];
  assert.match(ws2.url, /since=s6/);
  assert.deepEqual(delays, [1000]);

  // Consecutive failed reconnect (no successful open) doubles the backoff.
  ws2.close();
  await waitFor(() => FakeWebSocket.instances.length === 3);
  assert.match(FakeWebSocket.instances[2].url, /since=s6/);
  assert.deepEqual(delays, [1000, 2000]);

  stream.stop();
});

test("backoff is capped at the maximum", async () => {
  FakeWebSocket.reset();
  const delays = [];
  const stream = new OpenseaStream({
    wsImpl: FakeWebSocket,
    checkpointPath: checkpointPath(),
    keepaliveMs: 100000,
    backoffBaseMs: 1000,
    backoffMaxMs: 3000,
    delay: async (ms) => {
      delays.push(ms);
    },
  });
  stream.start();
  for (let i = 0; i < 4; i += 1) {
    FakeWebSocket.instances[i].close();
    await waitFor(() => FakeWebSocket.instances.length === i + 2);
  }
  assert.deepEqual(delays, [1000, 2000, 3000, 3000]);
  stream.stop();
});

test("keepalive sends a text message on the interval", async () => {
  FakeWebSocket.reset();
  const stream = new OpenseaStream({
    wsImpl: FakeWebSocket,
    checkpointPath: checkpointPath(),
    keepaliveMs: 10,
  });
  stream.start();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  await new Promise((r) => setTimeout(r, 35));
  assert.ok(ws.sent.includes('{"type":"keepalive"}'));
  stream.stop();
});

test("api key is sent as X-API-KEY header; DATA_DIR sets checkpoint path", () => {
  FakeWebSocket.reset();
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "opensea-data-"));
  const oldDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  try {
    const stream = new OpenseaStream({
      wsImpl: FakeWebSocket,
      apiKey: "test-key",
      keepaliveMs: 100000,
    });
    assert.equal(stream.checkpointPath, path.join(dir, "checkpoint.json"));
    stream.start();
    const ws = FakeWebSocket.instances[0];
    assert.equal(ws.opts.headers["X-API-KEY"], "test-key");
    stream.stop();
  } finally {
    if (oldDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = oldDataDir;
  }
});
