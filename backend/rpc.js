/**
 * Unified upstream caller for:
 *   - Consensus Layer (Beacon API)  -> GET/POST <BASE>/eth/...
 *   - Execution Layer (JSON-RPC)    -> POST <BASE>/ with { jsonrpc, method, params }
 *
 * Every request/response is appended to an in-memory ring buffer so the
 * frontend "RPC Inspector" can replay exactly what was sent and received.
 */

const fetch = require("node-fetch");

const BASE_URL = (process.env.eth_qn_mainnet || "").replace(/\/+$/, "");
if (!BASE_URL) {
  console.error("[rpc] FATAL: eth_qn_mainnet is not set in .env");
  process.exit(1);
}

const MAX_LOG = 200;
const rpcLog = [];
let nextLogId = 1;

// Mirror every upstream call to stdout for terminal-side debugging.
// Disable with DEBUG=0 in .env.
const DEBUG = process.env.DEBUG !== "0";
function debugPrint(entry) {
  if (!DEBUG) return;
  const ico = entry.error ? "✗" : "✓";
  const why = entry.meta?.why ? `  // ${entry.meta.why}` : "";
  console.log(
    `[rpc] ${ico} ${entry.layer} ${entry.method} ${entry.display_url}` +
    `  ${entry.status || "—"}  ${entry.duration_ms}ms${why}` +
    (entry.error ? `\n      ! ${entry.error}` : ""),
  );
}

function redactUrl(url) {
  // Hide the QuickNode auth token. For QuickNode endpoints the token is the
  // FIRST path segment after the host, e.g.
  //   https://<subdomain>.quiknode.pro/<TOKEN>/eth/v1/beacon/headers/head
  // so we mask segment[0] and leave the rest intact for debugging.
  try {
    const u = new URL(url);
    const trailing = u.pathname.endsWith("/") ? "/" : "";
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length > 0) parts[0] = "***";
    u.pathname = "/" + parts.join("/") + trailing;
    return u.toString();
  } catch {
    return url;
  }
}

function pushLog(entry) {
  entry.id = nextLogId++;
  entry.ts = new Date().toISOString();
  rpcLog.push(entry);
  if (rpcLog.length > MAX_LOG) rpcLog.shift();
  debugPrint(entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Tiny TTL cache so we stop hammering upstream for near-static data
// (genesis, spec, head, finality, recently-fetched block bodies, etc.).
//
// Opt-in per call via meta.ttl_ms. Cached hits are still pushed to the
// inspector log, marked with `cached: true` and a 0ms duration, so the user
// can see exactly what's served from cache versus fresh upstream.
// ---------------------------------------------------------------------------
const cacheStore = new Map(); // key -> { value, expiresAt }

function cacheGet(key) {
  if (!key) return undefined;
  const hit = cacheStore.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt < Date.now()) { cacheStore.delete(key); return undefined; }
  return hit.value;
}
function cacheSet(key, value, ttlMs) {
  if (!key || !ttlMs) return;
  cacheStore.set(key, { value, expiresAt: Date.now() + ttlMs });
}
// periodic compaction so the map doesn't grow unbounded
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cacheStore.entries()) if (v.expiresAt < now) cacheStore.delete(k);
}, 60_000).unref();

function getLog() {
  // Defense in depth: never ship `full_url` to the browser. `display_url`
  // already identifies the call (e.g. "/eth/v1/beacon/headers/head" or
  // "/ (JSON-RPC)") and the frontend RPC Inspector only renders that.
  return rpcLog.map(({ full_url, ...rest }) => rest).reverse();
}

function clearLog() {
  rpcLog.length = 0;
}

/** Beacon (consensus) GET — path like "/v1/beacon/headers/head" */
async function clGet(path, meta = {}) {
  const url = `${BASE_URL}/eth${path}`;
  const cacheKey = meta.ttl_ms ? `CL:GET:${path}` : null;
  if (cacheKey) {
    const cached = cacheGet(cacheKey);
    if (cached !== undefined) {
      pushLog({
        layer: "CL", method: "GET", display_url: `/eth${path}`,
        full_url: redactUrl(url), request_body: null,
        status: 200, duration_ms: 0, error: null, response: cached,
        meta: { ...meta, cached: true },
      });
      return cached;
    }
  }
  const started = Date.now();
  let status = 0;
  let body = null;
  let error = null;
  try {
    const res = await fetch(url);
    status = res.status;
    if (status === 404) {
      body = null;
    } else {
      const txt = await res.text();
      try { body = JSON.parse(txt); } catch { body = txt; }
      if (!res.ok) error = `${res.status} ${res.statusText}`;
    }
  } catch (e) {
    error = e.message;
  }
  pushLog({
    layer: "CL",
    method: "GET",
    display_url: `/eth${path}`,
    full_url: redactUrl(url),
    request_body: null,
    status,
    duration_ms: Date.now() - started,
    error,
    response: body,
    meta,
  });
  if (error) throw new Error(`GET ${path} -> ${error}`);
  if (cacheKey && !error) cacheSet(cacheKey, body, meta.ttl_ms);
  return body;
}

/** Beacon (consensus) POST — path + JSON body. Body is typically an array of validator indices. */
async function clPost(path, body, meta = {}) {
  const url = `${BASE_URL}/eth${path}`;
  const cacheKey = meta.ttl_ms ? `CL:POST:${path}:${JSON.stringify(body)}` : null;
  if (cacheKey) {
    const cached = cacheGet(cacheKey);
    if (cached !== undefined) {
      pushLog({
        layer: "CL", method: "POST", display_url: `/eth${path}`,
        full_url: redactUrl(url), request_body: body,
        status: 200, duration_ms: 0, error: null, response: cached,
        meta: { ...meta, cached: true },
      });
      return cached;
    }
  }
  const started = Date.now();
  let status = 0;
  let resp = null;
  let error = null;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    status = res.status;
    const txt = await res.text();
    try { resp = JSON.parse(txt); } catch { resp = txt; }
    if (!res.ok) error = `${res.status} ${res.statusText}`;
  } catch (e) {
    error = e.message;
  }
  pushLog({
    layer: "CL",
    method: "POST",
    display_url: `/eth${path}`,
    full_url: redactUrl(url),
    request_body: body,
    status,
    duration_ms: Date.now() - started,
    error,
    response: resp,
    meta,
  });
  if (error) throw new Error(`POST ${path} -> ${error}`);
  if (cacheKey && !error) cacheSet(cacheKey, resp, meta.ttl_ms);
  return resp;
}

/** Execution Layer JSON-RPC POST — e.g. elRpc("eth_blockNumber", []) */
async function elRpc(method, params = [], meta = {}) {
  const url = `${BASE_URL}/`;
  const reqBody = { jsonrpc: "2.0", id: 1, method, params };
  const cacheKey = meta.ttl_ms ? `EL:${method}:${JSON.stringify(params)}` : null;
  if (cacheKey) {
    const cached = cacheGet(cacheKey);
    if (cached !== undefined) {
      pushLog({
        layer: "EL", method: "POST", display_url: "/ (JSON-RPC)",
        full_url: redactUrl(url), request_body: reqBody,
        status: 200, duration_ms: 0, error: null,
        response: { jsonrpc: "2.0", id: 1, result: cached },
        meta: { ...meta, cached: true },
      });
      return cached;
    }
  }
  const started = Date.now();
  let status = 0;
  let resp = null;
  let error = null;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
    });
    status = res.status;
    const txt = await res.text();
    try { resp = JSON.parse(txt); } catch { resp = txt; }
    if (!res.ok) error = `${res.status} ${res.statusText}`;
    else if (resp && resp.error) error = JSON.stringify(resp.error);
  } catch (e) {
    error = e.message;
  }
  pushLog({
    layer: "EL",
    method: "POST",
    display_url: "/ (JSON-RPC)",
    full_url: redactUrl(url),
    request_body: reqBody,
    status,
    duration_ms: Date.now() - started,
    error,
    response: resp,
    meta,
  });
  if (error) throw new Error(`EL ${method} -> ${error}`);
  const result = resp && resp.result !== undefined ? resp.result : resp;
  if (cacheKey && !error) cacheSet(cacheKey, result, meta.ttl_ms);
  return result;
}

module.exports = { clGet, clPost, elRpc, getLog, clearLog, BASE_URL };
