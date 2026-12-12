"use strict";

/**
 * OpenseaRest - thin, resilient client for the OpenSea REST API v2.
 *
 * Every collaborator is injectable so tests never touch the network:
 *   { fetchImpl, apiKey, baseUrl, cacheTtlMs, timeoutMs, maxRetries,
 *     userAgent, sleep }
 *
 * Upstream failures are normalized, never thrown:
 *   { ok: true,  status, data, cached }
 *   { ok: false, status, codes, error }
 */

const DEFAULT_BASE_URL = "https://api.opensea.io/api/v2";
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CACHE_TTL_MS = 60000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 10000;
const USER_AGENT = "opensea-stream-x402/1.0.0 (+x402)";

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function retryAfterMs(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(String(value));
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function errorCodes(body, status) {
  if (body && Array.isArray(body.errors)) {
    const codes = body.errors.map((e) =>
      typeof e === "string" ? e : e && typeof e.message === "string" ? e.message : JSON.stringify(e),
    );
    if (codes.length > 0) return codes;
  }
  if (body && typeof body.errors === "object" && body.errors !== null) {
    const codes = Object.values(body.errors).flat().map((e) =>
      typeof e === "string" ? e : JSON.stringify(e),
    );
    if (codes.length > 0) return codes;
  }
  if (body && typeof body.error === "string") return [body.error];
  if (body && typeof body.detail === "string") return [body.detail];
  if (body && typeof body.message === "string") return [body.message];
  return [`HTTP ${status}`];
}

class OpenseaRest {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.apiKey = options.apiKey !== undefined ? options.apiKey : process.env.OPENSEA_API_KEY;
    this.baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.cacheTtlMs =
      options.cacheTtlMs ?? intFromEnv("REST_CACHE_TTL_MS", DEFAULT_CACHE_TTL_MS);
    this.userAgent = options.userAgent || USER_AGENT;
    this.sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this._cache = new Map(); // url -> { expires, value }
    this._inflight = new Map(); // url -> Promise
  }

  /** Build a URL for a REST path plus query params (skips null/undefined/""). */
  buildUrl(path, query = {}) {
    const url = new URL(this.baseUrl + (String(path).startsWith("/") ? path : `/${path}`));
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null && item !== "") url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  headers() {
    const headers = { Accept: "application/json", "User-Agent": this.userAgent };
    if (this.apiKey) headers["X-API-KEY"] = this.apiKey;
    return headers;
  }

  _cacheGet(url) {
    const hit = this._cache.get(url);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) {
      this._cache.delete(url);
      return undefined;
    }
    return hit.value;
  }

  _cacheSet(url, value) {
    if (!(this.cacheTtlMs > 0)) return;
    this._cache.set(url, { expires: Date.now() + this.cacheTtlMs, value });
  }

  clearCache() {
    this._cache.clear();
  }

  /**
   * GET a REST path. Never throws for upstream/network errors.
   * @returns {Promise<{ok:true,status:number,data:any,cached:boolean}|{ok:false,status:number,codes:string[],error:string}>}
   */
  async get(path, query = {}) {
    const url = this.buildUrl(path, query);

    const cached = this._cacheGet(url);
    if (cached !== undefined) return { ...cached, cached: true };

    if (this._inflight.has(url)) return this._inflight.get(url);

    const promise = this._request(url)
      .then((result) => {
        if (result.ok) this._cacheSet(url, result);
        return result;
      })
      .finally(() => this._inflight.delete(url));
    this._inflight.set(url, promise);
    return promise;
  }

  async _request(url) {
    let lastStatus;
    let lastCodes = [];
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let response;
      try {
        response = await this._fetchOnce(url);
      } catch (err) {
        lastStatus = 502;
        lastCodes = [err && err.name === "AbortError" ? "upstream timeout" : "upstream unreachable"];
        // A network failure is worth one retry; a timeout is not cheap to repeat.
        if (err && err.name === "AbortError") break;
        if (attempt < this.maxRetries) {
          await this.sleep(200 * 2 ** attempt);
          continue;
        }
        break;
      }

      const status = response.status;
      if (status === 429 || status >= 500) {
        lastStatus = status;
        if (attempt < this.maxRetries) {
          const body = await this._readBody(response);
          lastCodes = errorCodes(body, status);
          const wait = retryAfterMs(response.headers && response.headers.get
            ? response.headers.get("retry-after")
            : undefined);
          await this.sleep(wait !== undefined ? Math.min(wait, MAX_RETRY_WAIT_MS) : 200 * 2 ** attempt);
          continue;
        }
      }

      const body = await this._readBody(response);
      if (status >= 200 && status < 300) {
        return { ok: true, status, data: body };
      }
      const codes = errorCodes(body, status);
      return { ok: false, status, codes, error: codes.join("; ") };
    }
    return {
      ok: false,
      status: lastStatus || 502,
      codes: lastCodes.length > 0 ? lastCodes : ["HTTP 502"],
      error: (lastCodes.length > 0 ? lastCodes : ["HTTP 502"]).join("; "),
    };
  }

  async _fetchOnce(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { headers: this.headers(), signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async _readBody(response) {
    try {
      const text = await response.text();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch (_) {
        return text;
      }
    } catch (_) {
      return null;
    }
  }
}

module.exports = { OpenseaRest, DEFAULT_BASE_URL, DEFAULT_CACHE_TTL_MS, retryAfterMs, errorCodes };
