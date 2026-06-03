require("dotenv").config();

const path = require("path");
const express = require("express");
const compression = require("compression");

const rpc = require("./rpc");
const beacon = require("./beacon");
const cache = require("./validator_cache");

const app = express();
app.use(compression());
app.use(express.json({ limit: "2mb" }));

const PORT = process.env.PORT || 8787;
const PUBLIC = path.resolve(__dirname, "..", "public");

// ---------------------------------------------------------------------------
// DEBUG: log every incoming HTTP request to stdout so it shows in
// `docker compose logs -f`. Toggle with DEBUG=0 in the env if too noisy.
// ---------------------------------------------------------------------------
const DEBUG = process.env.DEBUG !== "0";
if (DEBUG) {
  app.use((req, res, next) => {
    const started = Date.now();
    const tag = `${req.method} ${req.originalUrl}`;
    res.on("finish", () => {
      const ms = Date.now() - started;
      const ico = res.statusCode >= 500 ? "✗" : res.statusCode >= 400 ? "!" : "✓";
      console.log(`[http] ${ico} ${res.statusCode} ${tag}  (${ms}ms)`);
    });
    next();
  });
  console.log("[debug] HTTP request logging ON (set DEBUG=0 in .env to silence)");
}

// ---------------------------------------------------------------------------
// Small helper to unify error handling and response shape
// ---------------------------------------------------------------------------
function asyncHandler(fn) {
  return async (req, res) => {
    try {
      const data = await fn(req, res);
      if (!res.headersSent) res.json({ ok: true, data });
    } catch (err) {
      console.error("[api]", err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  };
}

// ---------------------------------------------------------------------------
// Core drill-down endpoints (front page + click-through)
// ---------------------------------------------------------------------------

app.get("/api/tip", asyncHandler(async () => beacon.getTip()));

app.get("/api/epoch/:epoch", asyncHandler(async (req) => beacon.getEpoch(req.params.epoch)));
app.get("/api/slot/:slot", asyncHandler(async (req) => beacon.getSlot(req.params.slot)));
app.get("/api/block/:slot", asyncHandler(async (req) => beacon.getUnifiedBlock(req.params.slot)));
app.get("/api/neighbor_proposed/:slot", asyncHandler(async (req) => {
  const dir = String(req.query.dir || "next") === "prev" ? -1 : 1;
  return beacon.getNeighborProposedSlot(req.params.slot, dir);
}));
app.get("/api/parties/:slot", asyncHandler(async (req) => beacon.getPartiesAtSlot(req.params.slot)));
app.get("/api/rewards/:slot", asyncHandler(async (req) => beacon.getRewards(req.params.slot)));

// ---------------------------------------------------------------------------
// 9-requirement endpoints
// ---------------------------------------------------------------------------

// req 1
app.get("/api/validator_snapshot/:id", asyncHandler(async (req) =>
  beacon.getValidatorSnapshot(req.params.id, req.query.state_id || "finalized"),
));

// req 2
app.get("/api/validator_duties/:idx/:epoch", asyncHandler(async (req) =>
  beacon.getValidatorDuties(req.params.idx, req.params.epoch),
));

// req 3
app.get("/api/attestation_inclusion/:idx/:epoch", asyncHandler(async (req) =>
  beacon.getAttestationInclusion(req.params.idx, req.params.epoch),
));

// req 4
app.get("/api/sync_participation/:slot", asyncHandler(async (req) =>
  beacon.getSyncParticipation(req.params.slot),
));

// req 5
app.get("/api/consolidations/:slot", asyncHandler(async (req) =>
  beacon.getConsolidations(req.params.slot),
));

// req 7 (unified block) already mounted at /api/block/:slot above

// req 8
app.get("/api/reorg_report", asyncHandler(async () => beacon.getReorgReport()));

// req 9
app.get("/api/chain_finality_status", asyncHandler(async () => beacon.getChainFinalityStatus()));

// ---------------------------------------------------------------------------
// Validator cache endpoints
// ---------------------------------------------------------------------------

app.get("/api/validator_cache/status", asyncHandler(async () => cache.status()));
app.get("/api/validator_cache/summary", asyncHandler(async () => cache.summarize()));
app.post("/api/validator_cache/refresh", asyncHandler(async (req) => {
  const stateId = (req.body && req.body.state_id) || "finalized";
  return cache.refresh(stateId);
}));
app.get("/api/validator_cache/lookup/:id", asyncHandler(async (req) => {
  const v = cache.lookup(req.params.id);
  if (!v) return { found: false, hint: "cache may not be loaded; POST /api/validator_cache/refresh first" };
  return { found: true, validator: v };
}));

/**
 * Sample N random validators at the finalized state. Used by the UI "crowd"
 * scene to show a symbolic cloud without forcing a full set download.
 *
 *   GET /api/validators/sample?count=80
 *
 * The Beacon API accepts `?id=` up to 30 entries per request, so we batch.
 */
app.get("/api/validators/sample", asyncHandler(async (req) => {
  const count = Math.max(1, Math.min(200, Number(req.query.count) || 80));
  // Oversample random ids across the full registry, then keep only active ones
  // until we reach the requested count. Keeps the crowd visually "alive" (indigo)
  // rather than mostly exited (rose).
  const rangeMax = 2_800_000; // larger than current validator count to cover all live ids
  const out = [];
  const seen = new Set();
  const CHUNK = 30;
  let attempts = 0;
  while (out.length < count && attempts < 20) {
    attempts++;
    const need = Math.min(CHUNK, (count - out.length) * 3); // oversample 3x to survive filtering
    const batch = [];
    while (batch.length < need) {
      const id = Math.floor(Math.random() * rangeMax);
      if (seen.has(id)) continue;
      seen.add(id); batch.push(id);
    }
    const q = batch.map((n) => `id=${n}`).join("&");
    const r = await rpc.clGet(`/v1/beacon/states/finalized/validators?${q}`, {
      why: `sample ${batch.length} random validators for crowd scene (will filter for active)`,
    });
    for (const v of r?.data || []) {
      if (out.length >= count) break;
      const status = v.status || "";
      // Keep mostly active + a sprinkle of pending/exited so color variety is visible.
      if (!status.startsWith("active") && Math.random() > 0.15) continue;
      out.push({
        index: Number(v.index),
        pubkey: v.validator?.pubkey,
        status,
        balance_gwei: v.balance,
        effective_balance_gwei: v.validator?.effective_balance,
        slashed: v.validator?.slashed,
      });
    }
  }
  const totals = cache.summarize(); // null unless user fetched the full set
  return {
    sampled: out.length,
    id_range_scanned: rangeMax,
    total_validators_known: totals?.total_validators ?? null,
    hint: totals?.total_validators
      ? null
      : "exact total unknown unless you press 'Fetch full set' on the crowd page",
    validators: out,
  };
}));

// ---------------------------------------------------------------------------
// RPC Inspector (transparency)
// ---------------------------------------------------------------------------

app.get("/api/rpc_log", (req, res) => {
  res.json({ ok: true, data: rpc.getLog() });
});
app.delete("/api/rpc_log", (req, res) => {
  rpc.clearLog();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Generic passthrough (optional, used for "raw call" experiments from UI)
// ---------------------------------------------------------------------------

app.post("/api/raw_cl", asyncHandler(async (req) => {
  const { method, path, body } = req.body || {};
  if (!method || !path) throw new Error("method and path are required");
  if (String(method).toUpperCase() === "GET") return rpc.clGet(path, { why: "user raw CL call" });
  return rpc.clPost(path, body ?? [], { why: "user raw CL call" });
}));

app.post("/api/raw_el", asyncHandler(async (req) => {
  const { method, params } = req.body || {};
  if (!method) throw new Error("method is required");
  return rpc.elRpc(method, params || [], { why: "user raw EL call" });
}));

// ---------------------------------------------------------------------------
// Head ticker (populates the reorg history)
// ---------------------------------------------------------------------------

let lastSeenHead = null;
async function tick() {
  try {
    const h = await rpc.clGet("/v1/beacon/headers/head", { why: "head ticker (reorg detector)" });
    const entry = {
      slot: Number(h?.data?.header?.message?.slot || 0),
      root: h?.data?.root,
      parent_root: h?.data?.header?.message?.parent_root,
      ts: new Date().toISOString(),
    };
    if (entry.root && entry.root !== lastSeenHead) {
      beacon.recordHead(entry);
      lastSeenHead = entry.root;
    }
  } catch (e) {
    // silent; UI will just show an empty reorg history.
  }
}
setInterval(tick, 12_000);
tick();

// ---------------------------------------------------------------------------
// Static frontend
// ---------------------------------------------------------------------------

app.use(express.static(PUBLIC));
// SPA fallback — only serve index.html for navigation requests so that
// a missing /images/foo.png returns a real 404 instead of HTML (which
// quietly hides typos and missing assets).
app.get("*", (req, res, next) => {
  if (/\.[a-z0-9]+$/i.test(req.path)) return next(); // looks like an asset
  res.sendFile(path.join(PUBLIC, "index.html"));
});

// Attempt to load validator cache from disk on boot (no network).
cache.loadFromDisk().then((r) => {
  if (r.loaded) console.log(`[cache] loaded ${r.count} validators from disk`);
  else console.log("[cache] no on-disk validator cache (fetch on demand from UI)");
}).catch((e) => console.error("[cache] load error", e.message));

app.listen(PORT, () => {
  console.log(`[beacon_player] listening on http://localhost:${PORT}`);
  console.log(`[beacon_player] upstream base = ${rpc.BASE_URL.slice(0, 32)}...`);
});
