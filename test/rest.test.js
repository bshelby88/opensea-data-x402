"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { OpenseaRest, retryAfterMs } = require("../rest");

function jsonResponse(status, body, headers = {}) {
  return {
    status,
    headers: { get: (key) => headers[String(key).toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push({ url, opts });
    return handler(url, opts, calls.length);
  };
  impl.calls = calls;
  return impl;
}

describe("OpenseaRest", () => {
  it("builds URLs, sends X-API-KEY and User-Agent, and skips empty params", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse(200, { ok: 1 }));
    const rest = new OpenseaRest({ fetchImpl, apiKey: "test-key", baseUrl: "https://api.test/v2/" });
    const result = await rest.get("/collections/apes", { limit: 5, empty: "", missing: undefined });
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { ok: 1 });
    assert.equal(fetchImpl.calls.length, 1);
    const { url, opts } = fetchImpl.calls[0];
    assert.equal(url, "https://api.test/v2/collections/apes?limit=5");
    assert.equal(opts.headers["X-API-KEY"], "test-key");
    assert.match(opts.headers["User-Agent"], /opensea-stream-x402/);
    assert.ok(!JSON.stringify(result).includes("test-key"), "key never echoed in results");
  });

  it("caches successful responses and misses on a new URL", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse(200, { n: 1 }));
    const rest = new OpenseaRest({ fetchImpl, apiKey: "k" });

    const first = await rest.get("/collections/apes");
    const second = await rest.get("/collections/apes");
    assert.equal(first.cached, undefined);
    assert.equal(second.cached, true);
    assert.equal(fetchImpl.calls.length, 1);

    await rest.get("/collections/other");
    assert.equal(fetchImpl.calls.length, 2);
  });

  it("expires cache entries after the TTL", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse(200, { n: 1 }));
    const rest = new OpenseaRest({ fetchImpl, apiKey: "k", cacheTtlMs: 5 });
    await rest.get("/collections/apes");
    await new Promise((resolve) => setTimeout(resolve, 15));
    const again = await rest.get("/collections/apes");
    assert.equal(again.cached, undefined);
    assert.equal(fetchImpl.calls.length, 2);
  });

  it("dedupes concurrent in-flight requests for the same URL", async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const fetchImpl = fakeFetch(async () => {
      await gate;
      return jsonResponse(200, { n: 1 });
    });
    const rest = new OpenseaRest({ fetchImpl, apiKey: "k" });
    const a = rest.get("/collections/apes");
    const b = rest.get("/collections/apes");
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.deepEqual(ra.data, rb.data);
    assert.equal(fetchImpl.calls.length, 1);
  });

  it("retries 429 and honors Retry-After", async () => {
    const sleeps = [];
    const fetchImpl = fakeFetch((_url, _opts, n) =>
      n === 1
        ? jsonResponse(429, { errors: ["rate limited"] }, { "retry-after": "0" })
        : jsonResponse(200, { n: 2 }),
    );
    const rest = new OpenseaRest({
      fetchImpl,
      apiKey: "k",
      sleep: async (ms) => sleeps.push(ms),
    });
    const result = await rest.get("/collections/apes");
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, { n: 2 });
    assert.equal(fetchImpl.calls.length, 2);
    assert.deepEqual(sleeps, [0]);
  });

  it("retries 5xx at most twice, then normalizes the error", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse(503, { errors: ["upstream down"] }));
    const rest = new OpenseaRest({
      fetchImpl,
      apiKey: "k",
      sleep: async () => {},
    });
    const result = await rest.get("/collections/apes");
    assert.equal(fetchImpl.calls.length, 3); // initial + 2 retries
    assert.equal(result.ok, false);
    assert.equal(result.status, 503);
    assert.deepEqual(result.codes, ["upstream down"]);
  });

  it("normalizes 4xx errors without throwing", async () => {
    const fetchImpl = fakeFetch(() => jsonResponse(404, { errors: ["Collection not found"] }));
    const rest = new OpenseaRest({ fetchImpl, apiKey: "k" });
    const result = await rest.get("/collections/nope");
    assert.equal(result.ok, false);
    assert.equal(result.status, 404);
    assert.deepEqual(result.codes, ["Collection not found"]);
    assert.equal(typeof result.error, "string");
  });

  it("normalizes network failures to a 502 result", async () => {
    const fetchImpl = async () => {
      throw new Error("ECONNREFUSED");
    };
    const rest = new OpenseaRest({ fetchImpl, apiKey: "k", sleep: async () => {} });
    const result = await rest.get("/collections/apes");
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.deepEqual(result.codes, ["upstream unreachable"]);
  });

  it("aborts slow requests on timeout and never throws", async () => {
    const fetchImpl = (_url, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    const rest = new OpenseaRest({ fetchImpl, apiKey: "k", timeoutMs: 5, maxRetries: 0 });
    const result = await rest.get("/collections/apes");
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.deepEqual(result.codes, ["upstream timeout"]);
  });

  it("reads REST_CACHE_TTL_MS at construction time", () => {
    const previous = process.env.REST_CACHE_TTL_MS;
    process.env.REST_CACHE_TTL_MS = "1234";
    try {
      const rest = new OpenseaRest({ fetchImpl: async () => jsonResponse(200, {}), apiKey: "k" });
      assert.equal(rest.cacheTtlMs, 1234);
    } finally {
      if (previous === undefined) delete process.env.REST_CACHE_TTL_MS;
      else process.env.REST_CACHE_TTL_MS = previous;
    }
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    assert.equal(retryAfterMs("2"), 2000);
    assert.equal(retryAfterMs(undefined), undefined);
    const future = new Date(Date.now() + 5000).toUTCString();
    const parsed = retryAfterMs(future);
    assert.ok(parsed > 0 && parsed <= 5000);
  });
});
