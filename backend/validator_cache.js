/**
 * One-shot validator set cache.
 *
 * The full validator list on Ethereum mainnet is ~1M+ entries and the response
 * is large (hundreds of MB JSON). We fetch it ONCE per session on explicit
 * user request, persist it gzipped to /data, and serve subsequent lookups
 * from memory in O(1) by index and O(1) by pubkey.
 *
 * Cache key: the `state_id` used (e.g. "finalized").  We store the epoch
 * snapshot along with it so the UI can show "cached @ epoch N".
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { clGet } = require("./rpc");

const DATA_DIR = path.resolve(__dirname, "..", "data");
const CACHE_FILE = path.join(DATA_DIR, "validators.json.gz");
const META_FILE = path.join(DATA_DIR, "validators.meta.json");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let inMemory = null; // array of validator entries
let byIndex = null;  // Map<number, entry>
let byPubkey = null; // Map<string, entry>
let meta = null;
let loading = false;
let loadingProgress = { status: "idle", message: "no cache loaded", started: null };

function _buildIndices(arr) {
  byIndex = new Map();
  byPubkey = new Map();
  for (const v of arr) {
    byIndex.set(Number(v.index), v);
    if (v.validator?.pubkey) byPubkey.set(v.validator.pubkey.toLowerCase(), v);
  }
}

function status() {
  return {
    loaded: !!inMemory,
    count: inMemory ? inMemory.length : 0,
    meta,
    progress: loadingProgress,
    cache_file_exists: fs.existsSync(CACHE_FILE),
    cache_file_size_bytes: fs.existsSync(CACHE_FILE)
      ? fs.statSync(CACHE_FILE).size
      : 0,
  };
}

/** Load from disk if available; no network. */
async function loadFromDisk() {
  if (!fs.existsSync(CACHE_FILE) || !fs.existsSync(META_FILE)) {
    return { loaded: false, reason: "no cache on disk" };
  }
  loadingProgress = { status: "reading_disk", message: "decompressing cache", started: new Date().toISOString() };
  const gz = fs.readFileSync(CACHE_FILE);
  const buf = zlib.gunzipSync(gz);
  inMemory = JSON.parse(buf.toString("utf8"));
  meta = JSON.parse(fs.readFileSync(META_FILE, "utf8"));
  _buildIndices(inMemory);
  loadingProgress = { status: "ready", message: `${inMemory.length} validators in memory`, started: loadingProgress.started };
  return { loaded: true, count: inMemory.length, meta };
}

/** Fetch from beacon API once, persist, build indices. */
async function refresh(stateId = "finalized") {
  if (loading) throw new Error("already fetching validator set");
  loading = true;
  loadingProgress = { status: "fetching", message: `GET /eth/v1/beacon/states/${stateId}/validators (this is large, ~hundreds of MB)`, started: new Date().toISOString() };
  try {
    const resp = await clGet(`/v1/beacon/states/${stateId}/validators`, {
      why: "one-shot full validator set cache",
      big_payload: true,
    });
    const arr = resp?.data || [];
    inMemory = arr;
    meta = {
      state_id: stateId,
      fetched_at: new Date().toISOString(),
      count: arr.length,
      source: "/eth/v1/beacon/states/{state_id}/validators",
    };
    loadingProgress = { status: "persisting", message: "gzipping + writing to /data", started: loadingProgress.started };
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(arr)));
    fs.writeFileSync(CACHE_FILE, gz);
    fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2));
    _buildIndices(arr);
    loadingProgress = { status: "ready", message: `${arr.length} validators cached`, started: loadingProgress.started };
    return { loaded: true, count: arr.length, meta };
  } finally {
    loading = false;
  }
}

function lookup(idOrPubkey) {
  if (!inMemory) return null;
  const s = String(idOrPubkey);
  if (/^\d+$/.test(s)) return byIndex.get(Number(s)) || null;
  return byPubkey.get(s.toLowerCase()) || null;
}

/** Lightweight summary for UI ("stats" card). */
function summarize() {
  if (!inMemory) return null;
  const counts = {};
  let totalEffective = 0n;
  let totalBalance = 0n;
  let slashed = 0;
  for (const v of inMemory) {
    counts[v.status] = (counts[v.status] || 0) + 1;
    totalEffective += BigInt(v.validator?.effective_balance || "0");
    totalBalance += BigInt(v.balance || "0");
    if (v.validator?.slashed) slashed++;
  }
  return {
    total_validators: inMemory.length,
    status_counts: counts,
    total_effective_balance_gwei: totalEffective.toString(),
    total_effective_balance_eth: (Number(totalEffective) / 1e9).toFixed(0),
    total_balance_eth: (Number(totalBalance) / 1e9).toFixed(0),
    slashed_count: slashed,
    meta,
  };
}

module.exports = { loadFromDisk, refresh, status, lookup, summarize };
