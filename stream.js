"use strict";

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { intFromEnv } = require("./buffer");

const DEFAULT_ENDPOINT = "wss://stream-api.opensea.io/subscribe";

/**
 * Build a Stream API v2 subscribe URL.
 * @param {{endpoint?: string, collections?: string[], events?: string[], since?: string|number|null}} opts
 * @returns {string}
 */
function buildStreamUrl(opts = {}) {
  let url = (opts.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const collections = (opts.collections || []).filter(Boolean);
  if (collections.length > 0) {
    url += "/" + collections.map((c) => encodeURIComponent(String(c))).join(",");
  }
  const params = [];
  const events = (opts.events || []).filter(Boolean);
  if (events.length > 0) params.push("events=" + events.map(encodeURIComponent).join(","));
  if (opts.since !== undefined && opts.since !== null && opts.since !== "") {
    params.push("since=" + encodeURIComponent(String(opts.since)));
  }
  return params.length > 0 ? `${url}?${params.join("&")}` : url;
}

function defaultCheckpointPath() {
  const dataDir = process.env.DATA_DIR || path.join(".", "data");
  return path.join(dataDir, "checkpoint.json");
}

function parseList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
  return String(value).split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * OpenseaStream - resilient OpenSea Stream API v2 client.
 *
 * Emits: "open", "event", "gap", "cursor", "reconnect", "close", "error".
 * The WebSocket implementation, URL builder, delay function and checkpoint
 * path are all injectable so tests can drive it with a fake.
 */
class OpenseaStream extends EventEmitter {
  constructor(options = {}) {
    super();
    this.wsImpl = options.wsImpl || require("ws");
    this.urlBuilder = options.urlBuilder || buildStreamUrl;
    this.endpoint = options.endpoint || DEFAULT_ENDPOINT;
    this.collections = parseList(options.collections ?? process.env.OPENSEA_COLLECTIONS);
    this.eventsFilter = parseList(options.events ?? process.env.OPENSEA_EVENTS);
    this.apiKey = options.apiKey !== undefined ? options.apiKey : process.env.OPENSEA_API_KEY;
    this.checkpointPath = options.checkpointPath || defaultCheckpointPath();
    this.keepaliveMs = options.keepaliveMs ?? intFromEnv("KEEPALIVE_MS", 20000);
    this.backoffBaseMs = options.backoffBaseMs ?? intFromEnv("BACKOFF_BASE_MS", 1000);
    this.backoffMaxMs = options.backoffMaxMs ?? intFromEnv("BACKOFF_MAX_MS", 60000);
    this._delay = options.delay || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    this.connected = false;
    this.eventCount = 0;
    this.gapCount = 0;
    this.checkpoint = options.since !== undefined ? options.since : null;
    this.attempts = 0;
    this.lastError = null;

    this._running = false;
    this._ws = null;
    this._partial = "";
    this._keepaliveTimer = null;
    this._persistTimer = null;
    this._reconnectToken = 0;
    this._seen = new Set();
    this._seenOrder = [];
    this._seenMax = options.seenMax ?? 20000;

    if (!this.checkpoint) this.checkpoint = this._loadCheckpoint();
  }

  get lastSeq() {
    return this.checkpoint;
  }

  stats() {
    return {
      connected: this.connected,
      events: this.eventCount,
      last_seq: this.checkpoint,
      gaps: this.gapCount,
    };
  }

  start() {
    if (this._running) return this;
    this._running = true;
    this._connect();
    this._keepaliveTimer = setInterval(() => {
      if (this._ws && this._ws.readyState === 1) {
        this._ws.send('{"type":"keepalive"}');
      }
    }, this.keepaliveMs);
    if (typeof this._keepaliveTimer.unref === "function") this._keepaliveTimer.unref();
    return this;
  }

  stop() {
    this._running = false;
    this._reconnectToken += 1;
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    this.flushCheckpoint();
    this.connected = false;
    if (this._ws) {
      try {
        this._ws.close();
      } catch (_) {
        /* ignore */
      }
      this._ws = null;
    }
    return this;
  }

  _connect() {
    if (!this._running) return;
    const url = this.urlBuilder({
      endpoint: this.endpoint,
      collections: this.collections,
      events: this.eventsFilter,
      since: this.checkpoint,
    });
    const wsOptions = this.apiKey ? { headers: { "X-API-KEY": this.apiKey } } : undefined;
    let ws;
    try {
      ws = new this.wsImpl(url, wsOptions);
    } catch (err) {
      this._ws = null;
      this.lastError = err;
      this.emit("error", err);
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;
    this._partial = "";

    ws.on("open", () => {
      this.connected = true;
      this.attempts = 0;
      this.emit("open", { url });
    });
    ws.on("message", (data) => this._handleMessage(data));
    ws.on("error", (err) => {
      this.lastError = err;
      // Never crash the process: EventEmitter throws on an unhandled 'error'.
      if (this.listenerCount("error") > 0) this.emit("error", err);
      else console.error("[stream] ws error:", err && err.message ? err.message : err);
    });
    ws.on("close", (code, reason) => {
      this.connected = false;
      this._ws = null;
      this.emit("close", { code, reason: reason ? String(reason) : "" });
      if (this._running) this._scheduleReconnect();
    });
  }

  _scheduleReconnect() {
    if (!this._running) return;
    this.attempts += 1;
    const delayMs = Math.min(
      this.backoffBaseMs * Math.pow(2, this.attempts - 1),
      this.backoffMaxMs,
    );
    const token = ++this._reconnectToken;
    this.emit("reconnect", { attempt: this.attempts, delay_ms: delayMs, since: this.checkpoint });
    this._delay(delayMs).then(() => {
      if (!this._running || token !== this._reconnectToken) return;
      this._connect();
    });
  }

  _handleMessage(raw) {
    let text;
    if (typeof raw === "string") text = raw;
    else if (Buffer.isBuffer(raw)) text = raw.toString("utf8");
    else if (Array.isArray(raw)) text = Buffer.concat(raw).toString("utf8");
    else if (raw && raw.data !== undefined) text = String(raw.data);
    else text = String(raw);

    this._partial += text;
    const lines = this._partial.split("\n");
    this._partial = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let record;
      try {
        record = JSON.parse(trimmed);
      } catch (_) {
        continue; // malformed line: skip, keep the stream alive
      }
      this._handleRecord(record);
    }
  }

  _handleRecord(record) {
    if (!record || typeof record !== "object") return;

    if (record.type === "event") {
      const seq = record.seq;
      if (seq === undefined || seq === null) return;
      const seqKey = String(seq);
      if (this._seen.has(seqKey)) return; // seq is opaque; dedupe exact repeats
      this._seen.add(seqKey);
      this._seenOrder.push(seqKey);
      if (this._seenOrder.length > this._seenMax) {
        this._seen.delete(this._seenOrder.shift());
      }
      this.eventCount += 1;
      this._setCheckpoint(seqKey);
      this.emit("event", {
        seq: seqKey,
        event: record.event,
        ts: record.ts,
        collection: collectionOf(record),
        data: record.data,
        v: record.v,
      });
      return;
    }

    if (record.recovered !== undefined || record.reason !== undefined) {
      this.gapCount += 1;
      const to = record.to !== undefined ? record.to : this.checkpoint;
      this._setCheckpoint(to);
      this.emit("gap", record);
      return;
    }

    if (record.cursor !== undefined) {
      // welcome {topic,cursor} or ping {cursor}
      this._setCheckpoint(record.cursor);
      this.emit("cursor", record);
    }
  }

  _setCheckpoint(value) {
    if (value === undefined || value === null) return;
    this.checkpoint = String(value);
    this._persistCheckpoint();
  }

  _persistCheckpoint() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.flushCheckpoint();
    }, 250);
    if (typeof this._persistTimer.unref === "function") this._persistTimer.unref();
  }

  /** Best-effort checkpoint write; never throws. */
  flushCheckpoint() {
    try {
      const dir = path.dirname(this.checkpointPath);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        this.checkpointPath,
        JSON.stringify({ seq: this.checkpoint, updated_at: new Date().toISOString() }) + "\n",
      );
      return true;
    } catch (_) {
      return false;
    }
  }

  _loadCheckpoint() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.checkpointPath, "utf8"));
      const value = parsed && (parsed.seq ?? parsed.cursor);
      return value === undefined || value === null ? null : String(value);
    } catch (_) {
      return null;
    }
  }
}

/**
 * Best-effort collection slug for an event record. The v2 payload nests it
 * under data.collection.slug or data.payload.collection.slug depending on event.
 */
function collectionOf(record) {
  const data = record.data || {};
  const candidates = [
    data.collection && data.collection.slug,
    typeof data.collection === "string" ? data.collection : undefined,
    data.payload && data.payload.collection && data.payload.collection.slug,
    data.collection_slug,
    record.collection,
    record.topic,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c) return c;
  }
  return "unknown";
}

module.exports = { OpenseaStream, buildStreamUrl, defaultCheckpointPath, collectionOf };
