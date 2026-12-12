"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RingBuffer } = require("../buffer");

function ev(seq, collection, event = "item_sold") {
  return { seq, collection, event, ts: Date.now(), data: { seq } };
}

test("global cap keeps only the newest events", () => {
  const buf = new RingBuffer({ max: 3, collectionMax: 100 });
  for (const seq of ["a", "b", "c", "d", "e"]) buf.push(ev(seq, "x"));
  assert.equal(buf.size, 3);
  assert.deepEqual(buf.query().map((e) => e.seq), ["c", "d", "e"]);
});

test("per-collection cap evicts only that collection's oldest", () => {
  const buf = new RingBuffer({ max: 100, collectionMax: 2 });
  buf.push(ev("a1", "a"));
  buf.push(ev("a2", "a"));
  buf.push(ev("b1", "b"));
  buf.push(ev("a3", "a"));
  assert.equal(buf.size, 3);
  assert.deepEqual(buf.query({ collection: "a" }).map((e) => e.seq), ["a2", "a3"]);
  assert.deepEqual(buf.query({ collection: "b" }).map((e) => e.seq), ["b1"]);
  assert.equal(buf.counts().get("a"), 2);
  assert.equal(buf.counts().get("b"), 1);
});

test("filters by collection and event type", () => {
  const buf = new RingBuffer({ max: 10, collectionMax: 10 });
  buf.push(ev("1", "apes", "item_sold"));
  buf.push(ev("2", "apes", "item_listed"));
  buf.push(ev("3", "punks", "item_sold"));
  assert.deepEqual(buf.query({ collection: "apes" }).map((e) => e.seq), ["1", "2"]);
  assert.deepEqual(buf.query({ event: "item_sold" }).map((e) => e.seq), ["1", "3"]);
  assert.deepEqual(
    buf.query({ collection: "apes", event: "item_sold" }).map((e) => e.seq),
    ["1"],
  );
});

test("since is an opaque index, not an ordering", () => {
  const buf = new RingBuffer({ max: 10, collectionMax: 10 });
  // Deliberately non-monotonic, non-sortable seq values.
  for (const seq of ["zzz", "aaa", "mmm", "000"]) buf.push(ev(seq, "x"));
  assert.deepEqual(buf.query({ since: "aaa" }).map((e) => e.seq), ["mmm", "000"]);
  assert.deepEqual(buf.query({ since: "000" }), []);
  // Unknown marker: everything still buffered.
  assert.deepEqual(buf.query({ since: "nope" }).map((e) => e.seq), ["zzz", "aaa", "mmm", "000"]);
});

test("duplicate seq values are deduped", () => {
  const buf = new RingBuffer({ max: 10, collectionMax: 10 });
  assert.equal(buf.push(ev("dup", "x")), true);
  assert.equal(buf.push(ev("dup", "x")), false);
  assert.equal(buf.size, 1);
  assert.equal(buf.query().length, 1);
});

test("limit is applied after filtering", () => {
  const buf = new RingBuffer({ max: 10, collectionMax: 10 });
  for (let i = 0; i < 6; i += 1) buf.push(ev(String(i), "x"));
  assert.equal(buf.query({ limit: 2 }).length, 2);
  assert.deepEqual(buf.query({ since: "2", limit: 2 }).map((e) => e.seq), ["3", "4"]);
});

test("env defaults are read at construction time", () => {
  const oldMax = process.env.BUFFER_MAX;
  const oldColl = process.env.COLLECTION_MAX;
  process.env.BUFFER_MAX = "7";
  process.env.COLLECTION_MAX = "3";
  try {
    const buf = new RingBuffer();
    assert.equal(buf.max, 7);
    assert.equal(buf.collectionMax, 3);
  } finally {
    if (oldMax === undefined) delete process.env.BUFFER_MAX;
    else process.env.BUFFER_MAX = oldMax;
    if (oldColl === undefined) delete process.env.COLLECTION_MAX;
    else process.env.COLLECTION_MAX = oldColl;
  }
});
