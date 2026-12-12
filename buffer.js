"use strict";

/**
 * RingBuffer - bounded, insertion-ordered event store with a global cap and a
 * per-collection cap.
 *
 * `seq` values from the OpenSea stream are OPAQUE: they are never ordered or
 * compared arithmetically. `since` filtering works by looking the seq up in the
 * stored insertion index and returning everything inserted after it.
 */

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

class RingBuffer {
  constructor(options = {}) {
    this.max = options.max ?? options.globalMax ?? intFromEnv("BUFFER_MAX", 100000);
    this.collectionMax =
      options.collectionMax ?? intFromEnv("COLLECTION_MAX", 5000);

    this._order = []; // insertion-ordered items (may contain evicted tombstones)
    this._byCollection = new Map(); // collection -> insertion-ordered items
    this._positions = new Map(); // seq -> insertion position (dedupe + since index)
    this._nextPos = 0;
    this._live = 0;
    this._counts = new Map(); // collection -> live count
    this._lastSeq = null;
  }

  get size() {
    return this._live;
  }

  get lastSeq() {
    return this._lastSeq;
  }

  /**
   * Insert an event. Duplicate seq values are ignored.
   * @param {{seq: string|number, collection?: string, event?: string, [key: string]: any}} item
   * @returns {boolean} true when the item was stored
   */
  push(item) {
    if (!item || item.seq === undefined || item.seq === null) return false;
    const seqKey = String(item.seq);
    if (this._positions.has(seqKey)) return false;

    const collection = item.collection == null ? "unknown" : String(item.collection);
    const entry = { ...item, seq: seqKey, collection, pos: this._nextPos++ };
    this._positions.set(seqKey, entry.pos);
    this._lastSeq = seqKey;

    this._order.push(entry);
    let bucket = this._byCollection.get(collection);
    if (!bucket) {
      bucket = [];
      this._byCollection.set(collection, bucket);
    }
    bucket.push(entry);
    this._live += 1;
    this._counts.set(collection, (this._counts.get(collection) || 0) + 1);

    // Per-collection cap: evict the oldest item of this collection.
    while (bucket.length > this.collectionMax) {
      const evicted = bucket.shift();
      this._evict(evicted);
    }

    // Global cap: evict the oldest item overall.
    while (this._live > this.max && this._order.length > 0) {
      const evicted = this._order.shift();
      if (evicted.evicted) continue;
      this._evict(evicted);
    }

    // Periodic compaction of tombstones so memory stays bounded.
    if (this._order.length > this.max * 2) {
      this._order = this._order.filter((e) => !e.evicted);
    }
    for (const [name, bucketArr] of this._byCollection) {
      if (bucketArr.length === 0) this._byCollection.delete(name);
    }
    return true;
  }

  _evict(entry) {
    if (!entry || entry.evicted) return;
    entry.evicted = true;
    this._live -= 1;
    // The seq index only tracks items still in the buffer; a since marker for
    // an evicted seq simply falls back to "everything we hold".
    this._positions.delete(String(entry.seq));
    const remaining = (this._counts.get(entry.collection) || 0) - 1;
    if (remaining > 0) this._counts.set(entry.collection, remaining);
    else this._counts.delete(entry.collection);
  }

  /**
   * Query stored events in insertion order.
   * @param {{collection?: string, event?: string, since?: string|number, limit?: number}} [query]
   * @returns {Array<object>} matching live events
   */
  query(query = {}) {
    const { collection, event, since, limit } = query;
    let startPos = -1;
    if (since !== undefined && since !== null && since !== "") {
      const pos = this._positions.get(String(since));
      // Unknown/evicted since marker: return everything we still hold.
      startPos = pos === undefined ? -1 : pos;
    }
    const out = [];
    const max = limit === undefined || limit === null ? Infinity : Number(limit);
    if (!(max > 0)) return out;
    for (const entry of this._order) {
      if (entry.evicted) continue;
      if (entry.pos <= startPos) continue;
      if (collection !== undefined && entry.collection !== String(collection)) continue;
      if (event !== undefined && entry.event !== String(event)) continue;
      const { pos, evicted, ...pub } = entry;
      out.push(pub);
      if (out.length >= max) break;
    }
    return out;
  }

  /**
   * Live counts per collection.
   * @returns {Map<string, number>}
   */
  counts() {
    return new Map(this._counts);
  }

  clear() {
    this._order = [];
    this._byCollection.clear();
    this._positions.clear();
    this._counts.clear();
    this._live = 0;
  }
}

module.exports = { RingBuffer, intFromEnv };
