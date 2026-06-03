/**
 * Beacon chain business logic.
 *
 * Glues the Beacon API and EL JSON-RPC together to produce the shapes the
 * frontend consumes. Each function below corresponds 1:1 to a UI panel and,
 * where applicable, to one of the 9 "Ask" requirements in the project spec:
 *
 *   req 1  validator_snapshot          -> getValidatorSnapshot
 *   req 2  validator_duties            -> getValidatorDuties
 *   req 3  attestation_inclusion       -> getAttestationInclusion
 *   req 4  sync_participation          -> getSyncParticipation
 *   req 5  validator_consolidation     -> getConsolidations
 *   req 6  fork/finality envelope      -> attached via buildFinalityEnvelope
 *   req 7  unified_block proposer/MEV  -> getUnifiedBlock
 *   req 8  unified_reorg               -> getReorgReport (head-history based)
 *   req 9  chain_finality_status       -> getChainFinalityStatus
 */

const { clGet, clPost, elRpc } = require("./rpc");

const SLOTS_PER_EPOCH = 32;
const SECONDS_PER_SLOT = 12;
const GWEI_PER_ETH = 1_000_000_000n;

function epochOfSlot(slot) {
  return Math.floor(Number(slot) / SLOTS_PER_EPOCH);
}
function firstSlotOfEpoch(epoch) {
  return Number(epoch) * SLOTS_PER_EPOCH;
}

// ---------------------------------------------------------------------------
// Head / tip  (front page)
// ---------------------------------------------------------------------------

async function getTip() {
  const [head, finality, genesis, elBlockNumHex, spec] = await Promise.all([
    clGet("/v1/beacon/headers/head", { why: "latest head block (CL)", ttl_ms: 8_000 }),
    clGet("/v1/beacon/states/finalized/finality_checkpoints", { why: "finality checkpoints", ttl_ms: 8_000 }),
    clGet("/v1/beacon/genesis", { why: "genesis time for slot->wall-clock", ttl_ms: 86_400_000 }),
    elRpc("eth_blockNumber", [], { why: "latest EL block number", ttl_ms: 8_000 }),
    clGet("/v1/config/spec", { why: "fork + seconds_per_slot", ttl_ms: 300_000 }).catch(() => null),
  ]);

  const headSlot = Number(head?.data?.header?.message?.slot ?? 0);
  const headEpoch = epochOfSlot(headSlot);
  const headRoot = head?.data?.root ?? null;
  const proposerIndex = head?.data?.header?.message?.proposer_index ?? null;

  // CL beacon block at head slot – carries execution_payload.block_number (the EL block).
  let clBlockNumber = null;
  try {
    const b = await clGet(`/v2/beacon/blocks/${headSlot}`, { why: "head block execution_payload", ttl_ms: 8_000 });
    clBlockNumber = b?.data?.message?.body?.execution_payload?.block_number ?? null;
  } catch { /* skipped missed slot */ }

  const genesisTime = Number(genesis?.data?.genesis_time ?? 0);
  const secondsPerSlot = Number(spec?.data?.SECONDS_PER_SLOT ?? SECONDS_PER_SLOT);

  return {
    head_slot: headSlot,
    head_epoch: headEpoch,
    head_root: headRoot,
    head_proposer_index: proposerIndex,
    cl_block_number_at_head: clBlockNumber, // the EL block embedded in the beacon block
    el_block_number: elBlockNumHex ? parseInt(elBlockNumHex, 16) : null,
    finalized_epoch: Number(finality?.data?.finalized?.epoch ?? 0),
    finalized_root: finality?.data?.finalized?.root ?? null,
    justified_epoch: Number(finality?.data?.current_justified?.epoch ?? 0),
    previous_justified_epoch: Number(finality?.data?.previous_justified?.epoch ?? 0),
    genesis_time: genesisTime,
    seconds_per_slot: secondsPerSlot,
    slots_per_epoch: SLOTS_PER_EPOCH,
    fork_version: spec?.data?.ELECTRA_FORK_VERSION || spec?.data?.DENEB_FORK_VERSION || null,
    spec_fork_names: spec?.data
      ? Object.keys(spec.data).filter((k) => /_FORK_VERSION$/.test(k))
      : [],
    wall_clock: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Epoch overview  (user clicked "epoch")
// ---------------------------------------------------------------------------

async function getEpoch(epoch) {
  const e = Number(epoch);
  const startSlot = firstSlotOfEpoch(e);
  const endSlot = startSlot + SLOTS_PER_EPOCH - 1;

  const [proposerDuties, finality, committees] = await Promise.all([
    clGet(`/v1/validator/duties/proposer/${e}`, { why: `proposer schedule for epoch ${e}` }),
    clGet(`/v1/beacon/states/finalized/finality_checkpoints`, { why: "finality envelope" }),
    clGet(`/v1/beacon/states/${startSlot}/committees?epoch=${e}`, { why: `attester committees for epoch ${e}` })
      .catch(() => null),
  ]);

  const proposers = Array.isArray(proposerDuties?.data) ? proposerDuties.data : [];
  const slots = [];
  for (let s = startSlot; s <= endSlot; s++) {
    const p = proposers.find((x) => Number(x.slot) === s);
    slots.push({
      slot: s,
      proposer_index: p ? Number(p.validator_index) : null,
      proposer_pubkey: p ? p.pubkey : null,
    });
  }

  return {
    epoch: e,
    first_slot: startSlot,
    last_slot: endSlot,
    dependent_root: proposerDuties?.dependent_root ?? null,
    slots,
    committees_count: Array.isArray(committees?.data) ? committees.data.length : null,
    finality_envelope: buildFinalityEnvelope(finality),
  };
}

// ---------------------------------------------------------------------------
// Slot -> block  (user clicked "slot")
// ---------------------------------------------------------------------------

async function getSlot(slot) {
  const s = Number(slot);
  const e = epochOfSlot(s);

  const [block, attestations] = await Promise.all([
    clGet(`/v2/beacon/blocks/${s}`, { why: `beacon block at slot ${s}` }).catch(() => null),
    // attestation inclusions at this slot (for req 3)
    clGet(`/v1/beacon/blocks/${s}/attestations`, { why: `attestations in slot ${s}` }).catch(() => null),
  ]);

  if (!block) {
    return { slot: s, epoch: e, missed: true };
  }

  const msg = block.data.message;
  const body = msg.body || {};
  const payload = body.execution_payload || {};

  return {
    slot: s,
    epoch: e,
    missed: false,
    beacon_block_root: block.data?.root || null,
    parent_root: msg.parent_root,
    state_root: msg.state_root,
    proposer_index: Number(msg.proposer_index),
    graffiti: body.graffiti,
    randao_reveal: body.randao_reveal?.slice(0, 20) + "...",
    execution: {
      block_number: payload.block_number ? Number(payload.block_number) : null,
      block_hash: payload.block_hash || null,
      fee_recipient: payload.fee_recipient || null,
      gas_used: payload.gas_used || null,
      gas_limit: payload.gas_limit || null,
      base_fee_per_gas: payload.base_fee_per_gas || null,
      transactions_count: Array.isArray(payload.transactions) ? payload.transactions.length : 0,
      withdrawals_count: Array.isArray(payload.withdrawals) ? payload.withdrawals.length : 0,
      withdrawals: Array.isArray(payload.withdrawals) ? payload.withdrawals : [],
    },
    ops_counts: {
      attestations: (body.attestations || []).length,
      deposits: (body.deposits || []).length,
      proposer_slashings: (body.proposer_slashings || []).length,
      attester_slashings: (body.attester_slashings || []).length,
      voluntary_exits: (body.voluntary_exits || []).length,
      bls_to_execution_changes: (body.bls_to_execution_changes || []).length,
      // Electra/Pectra:
      execution_requests: body.execution_requests || null,
      consolidation_requests_count: body.execution_requests?.consolidations?.length ?? null,
      withdrawal_requests_count: body.execution_requests?.withdrawals?.length ?? null,
      deposit_requests_count: body.execution_requests?.deposits?.length ?? null,
    },
    attestations_included_count: Array.isArray(attestations?.data) ? attestations.data.length : 0,
  };
}

// ---------------------------------------------------------------------------
// Unified block  (req 7 + req 3 combined view for the "block" drill-down)
// ---------------------------------------------------------------------------

async function getUnifiedBlock(slot) {
  const s = Number(slot);
  const e = epochOfSlot(s);

  // Cache block bodies for 5 min — once produced, slot blocks are effectively
  // immutable (only an extremely rare deep reorg would invalidate them).
  // Fetch the block body AND the block root in parallel. /v2/beacon/blocks
  // only returns the signed body; the hash-tree-root is served separately at
  // /v1/beacon/blocks/{slot}/root.
  const [block, rootResp] = await Promise.all([
    clGet(`/v2/beacon/blocks/${s}`, { why: `unified_block source slot ${s}`, ttl_ms: 300_000 }).catch(() => null),
    clGet(`/v1/beacon/blocks/${s}/root`, { why: `block hash-tree-root for slot ${s}`, ttl_ms: 300_000 }).catch(() => null),
  ]);
  if (!block) return { slot: s, epoch: e, missed: true };

  const msg = block.data.message;
  const body = msg.body || {};
  const payload = body.execution_payload || {};
  const proposerIndex = Number(msg.proposer_index);
  const blockRoot = rootResp?.data?.root || block.data?.root || null;

  // Enrich proposer identity. Query against the `finalized` state root —
  // it's a hot, indexed state on the upstream node (sub-second), whereas
  // arbitrary-state queries by raw state_root can take 10+ seconds.
  // Validator pubkey/balance for any past proposer is stable enough at
  // finalized for display purposes.
  let proposer = null;
  try {
    const v = await clGet(
      `/v1/beacon/states/finalized/validators/${proposerIndex}`,
      { why: "resolve proposer validator identity (@finalized)", ttl_ms: 300_000 },
    );
    proposer = {
      validator_index: proposerIndex,
      pubkey: v?.data?.validator?.pubkey ?? null,
      status: v?.data?.status ?? null,
      effective_balance_gwei: v?.data?.validator?.effective_balance ?? null,
      balance_gwei: v?.data?.balance ?? null,
      withdrawal_credentials: v?.data?.validator?.withdrawal_credentials ?? null,
    };
  } catch { /* ignored */ }

  // Enrich EL block for tx fees / MEV heuristic.
  let elBlock = null;
  let elReceipts = null;
  let priorityFeesWei = null;
  let mevPayment = null;
  if (payload.block_number) {
    const hexBlockNum = "0x" + Number(payload.block_number).toString(16);
    try {
      // Pull full tx objects in a single RPC so the MEV heuristic doesn't
      // need N follow-up `eth_getTransactionByHash` calls (which used to make
      // this endpoint take 30–60s on busy blocks).
      elBlock = await elRpc("eth_getBlockByNumber", [hexBlockNum, true], {
        why: "EL block metadata + full txs for MEV/priority-fee analysis",
        ttl_ms: 300_000,
      });
    } catch { /* ignored */ }

    // MEV heuristic: last tx in block is often the builder's fee_recipient payout.
    // We compute priority fees from receipts (one RPC) and scan the LAST FEW
    // transactions for a value transfer to the fee_recipient. Builder payouts
    // are essentially always the final tx, so 16 is plenty.
    if (elBlock && Array.isArray(elBlock.transactions) && elBlock.transactions.length <= 400) {
      try {
        const receiptsResp = await elRpc(
          "eth_getBlockReceipts",
          [hexBlockNum],
          { why: "receipts for priority-fee sum + MEV builder payout detection", ttl_ms: 300_000 },
        );
        elReceipts = receiptsResp;
        const baseFee = BigInt(elBlock.baseFeePerGas || "0x0");
        let totalPriority = 0n;
        if (Array.isArray(receiptsResp)) {
          for (const r of receiptsResp) {
            const gasUsed = BigInt(r.gasUsed || "0x0");
            const effPrice = BigInt(r.effectiveGasPrice || "0x0");
            const priority = effPrice > baseFee ? effPrice - baseFee : 0n;
            totalPriority += priority * gasUsed;
          }
        }
        priorityFeesWei = "0x" + totalPriority.toString(16);

        // Builder-payout detection: scan the last 16 txs only — builder payouts
        // are virtually always the final tx. Tx data is already inlined from
        // eth_getBlockByNumber(true), so this is purely local.
        const txs = elBlock.transactions; // full tx objects
        const feeRecip = (payload.fee_recipient || "").toLowerCase();
        const SCAN_TAIL = Math.min(16, txs.length);
        for (let i = txs.length - 1; i >= txs.length - SCAN_TAIL; i--) {
          const tx = txs[i];
          if (!tx || typeof tx !== "object") continue;
          const to = (tx.to || "").toLowerCase();
          const val = BigInt(tx.value || "0x0");
          if (to === feeRecip && val > 0n) {
            mevPayment = {
              builder_sender: tx.from,
              proposer_recipient: tx.to,
              value_wei: tx.value,
              value_eth: (Number(val) / 1e18).toFixed(6),
              tx_hash: tx.hash,
              tx_index: Number(tx.transactionIndex || "0x0"),
              heuristic: "last-tx-to-fee-recipient (scanned last 16)",
            };
            break;
          }
        }
      } catch { /* receipts unavailable */ }
    }
  }

  // ---- Attestations: group by attested slot, compute inclusion delays ----
  // Each item in body.attestations represents an aggregated attestation:
  //   { aggregation_bits, data: { slot, index, beacon_block_root, source, target }, signature }
  // We bucket by data.slot, count signers per bucket (popcount of bits), and
  // record the inclusion delay = block.slot - data.slot (>= 1).
  const atts = Array.isArray(body.attestations) ? body.attestations : [];
  const attBuckets = new Map(); // attSlot -> { aggregations, signers, head_root, delay }
  let totalSigners = 0;
  for (const a of atts) {
    const attSlot = Number(a.data?.slot ?? 0);
    const headRoot = a.data?.beacon_block_root || null;
    const signers = popcountBitsHex(a.aggregation_bits);
    totalSigners += signers;
    const key = `${attSlot}|${headRoot}`;
    const bucket = attBuckets.get(key) || {
      attestation_slot: attSlot,
      head_root: headRoot,
      aggregations: 0,
      signers: 0,
      inclusion_delay: s - attSlot,
    };
    bucket.aggregations += 1;
    bucket.signers += signers;
    attBuckets.set(key, bucket);
  }
  // Inclusion-delay histogram (delay -> aggregation count)
  const delayHist = {};
  for (const b of attBuckets.values()) {
    const d = Math.max(1, b.inclusion_delay);
    delayHist[d] = (delayHist[d] || 0) + b.aggregations;
  }
  const attSummary = {
    aggregation_count: atts.length,
    distinct_target_slots: attBuckets.size,
    total_signers: totalSigners,
    inclusion_delay_histogram: delayHist,
    by_slot: Array.from(attBuckets.values())
      .sort((a, b) => b.attestation_slot - a.attestation_slot)
      .slice(0, 50),
  };

  // ---- Sync committee: parse the sync_aggregate bitfield ----
  const syncBits = body.sync_aggregate?.sync_committee_bits || null;
  const syncSigners = syncBits ? popcountBitsHex(syncBits) : null;

  return {
    slot: s,
    epoch: e,
    missed: false,
    beacon: {
      block_root: blockRoot,
      parent_root: msg.parent_root,
      state_root: msg.state_root,
      graffiti: body.graffiti,
      graffiti_text: hexToText(body.graffiti),
      randao_reveal: body.randao_reveal || null,
      proposer_signature: block.data?.signature || null,
    },
    proposer,
    execution: {
      block_number: payload.block_number ? Number(payload.block_number) : null,
      block_hash: payload.block_hash || null,
      parent_hash: payload.parent_hash || null,
      fee_recipient: payload.fee_recipient || null,
      gas_used: payload.gas_used || null,
      gas_limit: payload.gas_limit || null,
      base_fee_per_gas: payload.base_fee_per_gas || null,
      transactions_count: Array.isArray(payload.transactions) ? payload.transactions.length : 0,
      withdrawals: payload.withdrawals || [],
    },
    mev: {
      priority_fees_wei: priorityFeesWei,
      priority_fees_eth: priorityFeesWei
        ? (Number(BigInt(priorityFeesWei)) / 1e18).toFixed(6)
        : null,
      builder_payment: mevPayment,
      note: elReceipts
        ? "priority_fees computed from receipts; builder_payment is heuristic"
        : "receipts skipped (block too large or unavailable); expand to compute",
    },
    attestations_summary: attSummary,
    sync_aggregate: syncBits ? {
      bits_hex: syncBits,
      signers: syncSigners,
      committee_size: 512,
      participation_pct: syncSigners != null ? +(syncSigners / 512 * 100).toFixed(2) : null,
    } : null,
    operations: {
      attestations: atts.length,
      proposer_slashings: (body.proposer_slashings || []).slice(0, 10),
      proposer_slashings_count: (body.proposer_slashings || []).length,
      attester_slashings: (body.attester_slashings || []).slice(0, 10),
      attester_slashings_count: (body.attester_slashings || []).length,
      voluntary_exits: body.voluntary_exits || [],
      voluntary_exits_count: (body.voluntary_exits || []).length,
      bls_to_execution_changes: body.bls_to_execution_changes || [],
      bls_to_execution_changes_count: (body.bls_to_execution_changes || []).length,
      deposits: body.deposits || [],
      deposits_count: (body.deposits || []).length,
      execution_requests: body.execution_requests || null,
      consolidation_requests_count: body.execution_requests?.consolidations?.length ?? 0,
      withdrawal_requests_count: body.execution_requests?.withdrawals?.length ?? 0,
      deposit_requests_count: body.execution_requests?.deposits?.length ?? 0,
    },
    withdrawals_count: (payload.withdrawals || []).length,
  };
}

// Helper: count set bits in a 0x-prefixed little-endian bitlist hex string.
function popcountBitsHex(hex) {
  if (!hex || typeof hex !== "string") return 0;
  let s = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (s.length % 2 === 1) s = "0" + s;
  let count = 0;
  for (let i = 0; i < s.length; i += 2) {
    let byte = parseInt(s.slice(i, i + 2), 16);
    while (byte) { byte &= byte - 1; count++; }
  }
  return count;
}

// Helper: decode 0x-prefixed bytes32 graffiti to printable utf8 text (or null).
function hexToText(hex) {
  if (!hex || typeof hex !== "string") return null;
  const s = hex.startsWith("0x") ? hex.slice(2) : hex;
  let out = "";
  for (let i = 0; i < s.length; i += 2) {
    const code = parseInt(s.slice(i, i + 2), 16);
    if (code === 0) continue;
    if (code < 32 || code > 126) return null; // give up on non-ascii / control bytes
    out += String.fromCharCode(code);
  }
  return out.trim() || null;
}

// Search forward (or backward) from `from` until we find a proposed slot, or
// hit `maxScan` (returns null). Used for the missed-block CTAs.
async function getNeighborProposedSlot(from, dir = 1, maxScan = 64) {
  const f = Number(from);
  const step = dir >= 0 ? 1 : -1;
  for (let i = 1; i <= maxScan; i++) {
    const s = f + i * step;
    if (s < 0) return null;
    try {
      const b = await clGet(`/v2/beacon/blocks/${s}`, { why: `neighbor proposed slot scan @ ${s}`, ttl_ms: 60_000 });
      if (b?.data) return { slot: s, scanned: i };
    } catch { /* missed slot — keep scanning */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Rewards estimator (proposer, attesters, sync committee)
// ---------------------------------------------------------------------------

async function getRewards(slot) {
  const s = Number(slot);
  const e = epochOfSlot(s);

  // Run everything in parallel. Unified block is cached (300s) so a recent
  // hit on /api/block/:slot makes this near-free.
  //
  // Sync-committee rewards have a quirk: the upstream `/rewards/sync_committee/{slot}`
  // is POST-only and returns rewards ONLY for the validator indices you ask
  // about (an empty body = empty result, NOT "all members"). So we first
  // resolve the 512 committee members for this slot, then POST those indices.
  const unifiedPromise = getUnifiedBlock(s);
  const syncCommitteePromise = clGet(
    `/v1/beacon/states/${s}/sync_committees`,
    { why: "resolve 512 sync-committee members for this slot", ttl_ms: 600_000 },
  ).catch(() => null);
  const blockRewardsPromise = clGet(
    `/v1/beacon/rewards/blocks/${s}`,
    { why: "canonical proposer block reward", ttl_ms: 300_000 },
  ).catch(() => null);

  const [blockRewards, syncCommittee] = await Promise.all([
    blockRewardsPromise,
    syncCommitteePromise,
  ]);

  // Now POST the committee indices to get per-validator sync rewards.
  const syncMemberIndices = Array.isArray(syncCommittee?.data?.validators)
    ? syncCommittee.data.validators
    : [];
  let syncRewards = null;
  if (syncMemberIndices.length > 0) {
    try {
      syncRewards = await clPost(
        `/v1/beacon/rewards/sync_committee/${s}`,
        syncMemberIndices,
        {
          why: `per-validator sync-committee rewards (${syncMemberIndices.length} members)`,
          ttl_ms: 300_000,
        },
      );
    } catch { /* ignored */ }
  }

  const unified = await unifiedPromise;
  const proposerIdx = unified?.proposer?.validator_index;

  // Attestation rewards are epoch-scoped; we compute for the previous epoch
  // (attestations are scored one epoch later). Originally we POSTed `[]`
  // which makes the upstream return rewards for ALL ~1M validators (200KB,
  // multi-second). We only show a few rows in the UI, so request rewards
  // just for the proposer's index — that's the slot's "main character".
  let attRewards = null;
  if (proposerIdx != null) {
    try {
      attRewards = await clPost(
        `/v1/beacon/rewards/attestations/${e - 1}`,
        [String(proposerIdx)],
        { why: `attestation rewards for proposer #${proposerIdx} (epoch ${e - 1}; scored one epoch later)`, ttl_ms: 300_000 },
      );
    } catch { /* ignored */ }
  }

  const proposerReward = blockRewards?.data
    ? {
        total_gwei: blockRewards.data.total,
        attestations_gwei: blockRewards.data.attestations,
        sync_aggregate_gwei: blockRewards.data.sync_aggregate,
        proposer_slashings_gwei: blockRewards.data.proposer_slashings,
        attester_slashings_gwei: blockRewards.data.attester_slashings,
      }
    : null;

  const syncPerValidator = Array.isArray(syncRewards?.data) ? syncRewards.data : [];
  const syncTotalGwei = syncPerValidator.reduce(
    (acc, r) => acc + BigInt(r.reward || "0"),
    0n,
  );

  return {
    slot: s,
    epoch: e,
    proposer: unified.proposer,
    proposer_consensus_reward: proposerReward,
    execution_layer_rewards: {
      priority_fees_wei: unified.mev?.priority_fees_wei || null,
      priority_fees_eth: unified.mev?.priority_fees_eth || null,
      mev_builder_payment: unified.mev?.builder_payment || null,
    },
    sync_committee: {
      participants: syncPerValidator.length,
      total_gwei: syncTotalGwei.toString(),
      total_eth: (Number(syncTotalGwei) / 1e9).toFixed(9),
      sample_entries: syncPerValidator.slice(0, 10),
    },
    attester_rewards_epoch: attRewards?.data
      ? {
          epoch: e - 1,
          ideal: attRewards.data.ideal_rewards,
          total_validators_scored: Array.isArray(attRewards.data.total_rewards)
            ? attRewards.data.total_rewards.length
            : 0,
          sample_per_validator: (attRewards.data.total_rewards || []).slice(0, 10),
        }
      : null,
    parties: {
      proposer: "Proposes this block; paid the CL block reward + EL priority fees + MEV tip.",
      attesters: "Committee that voted on chain head/source/target; paid CL attestation rewards at epoch boundary.",
      sync_committee: "~512 validators signing every slot to assist light clients; paid per-slot.",
      stakers: "Own the 32 ETH capital; receive rewards via validator balance growth (+/- slashing/leak).",
      operators: "Run the validator software; may differ from stakers in pooled staking (Lido, RocketPool, etc.).",
      builders_relays: "Supply the execution payload via MEV-Boost; detected by builder->fee_recipient tx heuristic.",
    },
  };
}

// ---------------------------------------------------------------------------
// Req 1: validator snapshot  (finalized, per epoch, includes fork/finality envelope)
// ---------------------------------------------------------------------------

async function getValidatorSnapshot(validatorId, stateId = "finalized") {
  const [vResp, finality, headerAtState] = await Promise.all([
    clGet(`/v1/beacon/states/${stateId}/validators/${encodeURIComponent(validatorId)}`,
      { why: `validator ${validatorId} snapshot @ state ${stateId}` }),
    clGet(`/v1/beacon/states/${stateId}/finality_checkpoints`,
      { why: `finality checkpoints @ state ${stateId}` }),
    clGet(`/v1/beacon/headers?slot=${stateId === "finalized" || stateId === "head" || stateId === "justified" || stateId === "genesis" ? "" : stateId}`, { why: "header lookup for state_root" }).catch(() => null),
  ]);

  const data = vResp?.data;
  if (!data) throw new Error(`validator not found: ${validatorId}`);
  const v = data.validator || {};

  // epoch derived from state: if stateId is a slot use floor/32, else ask the state.
  let epoch = null;
  if (/^\d+$/.test(String(stateId))) epoch = Math.floor(Number(stateId) / SLOTS_PER_EPOCH);

  return {
    validator_pubkey: v.pubkey,
    validator_index: Number(data.index),
    raw_status: data.status,
    effective_balance_gwei: v.effective_balance,
    balance_gwei: data.balance,
    activation_epoch: v.activation_epoch,
    activation_eligibility_epoch: v.activation_eligibility_epoch,
    exit_epoch: v.exit_epoch,
    withdrawable_epoch: v.withdrawable_epoch,
    slashed: v.slashed,
    withdrawal_credentials: v.withdrawal_credentials,
    state_id_queried: stateId,
    state_root_at_query: headerAtState?.data?.[0]?.header?.message?.state_root ?? null,
    epoch,
    finalized_checkpoint_root: finality?.data?.finalized?.root ?? null,
    finalized_checkpoint_epoch: Number(finality?.data?.finalized?.epoch ?? 0),
    justified_checkpoint_root: finality?.data?.current_justified?.root ?? null,
    fork_version: await getForkAt(stateId),
  };
}

async function getForkAt(stateId) {
  try {
    const f = await clGet(`/v1/beacon/states/${stateId}/fork`, { why: `fork version @ ${stateId}` });
    return f?.data?.current_version ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Req 2: validator duties
// ---------------------------------------------------------------------------

async function getValidatorDuties(validatorIndex, epoch) {
  const e = Number(epoch);
  const idx = String(validatorIndex);

  const [attester, proposers, sync] = await Promise.all([
    clPost(`/v1/validator/duties/attester/${e}`, [idx], { why: "attester duties (committee/slot/position)" }),
    clGet(`/v1/validator/duties/proposer/${e}`, { why: "proposer duties (filter for this validator)" }),
    clPost(`/v1/validator/duties/sync/${e}`, [idx], { why: "sync committee membership for this epoch" }),
  ]);

  const att = Array.isArray(attester?.data) ? attester.data[0] : null;
  const propMine = (proposers?.data || []).filter(
    (d) => String(d.validator_index) === idx,
  );
  const syncMine = Array.isArray(sync?.data) ? sync.data : [];

  return {
    validator_pubkey: att?.pubkey || propMine[0]?.pubkey || syncMine[0]?.pubkey || null,
    validator_index: Number(idx),
    epoch: e,
    attestation_duty: att
      ? {
          slot: Number(att.slot),
          committee_index: Number(att.committee_index),
          validator_committee_index: Number(att.validator_committee_index),
          committee_length: Number(att.committee_length),
          committees_at_slot: Number(att.committees_at_slot),
        }
      : null,
    proposer_duties: propMine.map((d) => ({
      slot: Number(d.slot),
      pubkey: d.pubkey,
    })),
    sync_committee: syncMine.map((d) => ({
      validator_sync_committee_indices: d.validator_sync_committee_indices,
      pubkey: d.pubkey,
    })),
  };
}

// ---------------------------------------------------------------------------
// Req 3: attestation inclusion  (per validator, across epoch's slots)
// ---------------------------------------------------------------------------

async function getAttestationInclusion(validatorIndex, epoch) {
  const e = Number(epoch);
  const idx = String(validatorIndex);

  // 1. Learn the duty slot + committee position.
  const attResp = await clPost(`/v1/validator/duties/attester/${e}`, [idx], {
    why: "locate the exact slot/committee where this validator voted",
  });
  const duty = attResp?.data?.[0];
  if (!duty) {
    return { validator_index: Number(idx), epoch: e, duty: null, included: false, note: "no attester duty this epoch" };
  }
  const dutySlot = Number(duty.slot);

  // 2. Attestations can be included in duty_slot+1 .. duty_slot+32 (up to 1 epoch later).
  // Walk the window and look for an attestation where bit `validator_committee_index` is set in
  // the matching `committee_index`.
  const committeeIdx = Number(duty.committee_index);
  const validatorCommitteePos = Number(duty.validator_committee_index);
  const window = [];
  for (let look = dutySlot + 1; look <= dutySlot + SLOTS_PER_EPOCH; look++) {
    const attIncluded = await clGet(`/v1/beacon/blocks/${look}/attestations`, {
      why: `check slot ${look} for inclusion of validator ${idx}'s vote from slot ${dutySlot}`,
    }).catch(() => null);
    if (!attIncluded?.data) { window.push({ slot: look, missed: true }); continue; }
    for (const att of attIncluded.data) {
      if (Number(att.data.slot) !== dutySlot) continue;
      if (Number(att.data.index) !== committeeIdx) continue;
      // aggregation_bits is 0x-hex bit string, big-endian bytes little-endian bits.
      if (_bitSet(att.aggregation_bits, validatorCommitteePos)) {
        return {
          validator_index: Number(idx),
          epoch: e,
          duty: {
            attestation_slot: dutySlot,
            committee_index: committeeIdx,
            position: validatorCommitteePos,
          },
          included: true,
          inclusion_slot: look,
          inclusion_delay: look - dutySlot,
          target_root: att.data.target?.root,
          source_root: att.data.source?.root,
          head_root: att.data.beacon_block_root,
          block_root_where_included: attIncluded?.dependent_root || null,
          note: "correctness (head/target/source) = match vs canonical checkpoint roots",
        };
      }
    }
    window.push({ slot: look, scanned: true, found: false });
  }
  return {
    validator_index: Number(idx),
    epoch: e,
    duty: { attestation_slot: dutySlot, committee_index: committeeIdx, position: validatorCommitteePos },
    included: false,
    note: "not found within 32-slot inclusion window",
    scanned: window,
  };
}

function _bitSet(hex, bitIndex) {
  if (!hex || !hex.startsWith("0x")) return false;
  const bytes = hex.slice(2);
  const byteIdx = Math.floor(bitIndex / 8);
  const bitInByte = bitIndex % 8;
  const byteHex = bytes.slice(byteIdx * 2, byteIdx * 2 + 2);
  if (!byteHex) return false;
  const byteVal = parseInt(byteHex, 16);
  return (byteVal & (1 << bitInByte)) !== 0;
}

// ---------------------------------------------------------------------------
// Req 4: sync committee participation for a slot
// ---------------------------------------------------------------------------

async function getSyncParticipation(slot) {
  const s = Number(slot);
  const block = await clGet(`/v2/beacon/blocks/${s}`, { why: `read sync_aggregate in slot ${s}` }).catch(() => null);
  if (!block) return { slot: s, missed: true };
  const agg = block.data.message.body.sync_aggregate;
  if (!agg) return { slot: s, no_sync_aggregate: true };

  // Look up the sync committee at this slot to map bit positions -> validator indices.
  const committee = await clGet(`/v1/beacon/states/${s}/sync_committees`, {
    why: "resolve sync-committee validator indices at this slot",
  }).catch(() => null);

  const validators = committee?.data?.validators || [];
  const bits = agg.sync_committee_bits || "0x";
  const participation = validators.map((vi, i) => ({
    validator_index: Number(vi),
    position: i,
    participated: _bitSet(bits, i),
  }));
  const participated = participation.filter((p) => p.participated).length;

  return {
    slot: s,
    sync_aggregate: agg,
    committee_size: validators.length,
    participated,
    participation_rate: validators.length ? participated / validators.length : null,
    participation_sample: participation.slice(0, 30),
    note: "full participation array includes all ~512 sync committee members",
    full_participation: participation,
  };
}

// ---------------------------------------------------------------------------
// Req 5: Pectra validator consolidations (Electra+)
// ---------------------------------------------------------------------------

async function getConsolidations(slotOrRange) {
  const s = Number(slotOrRange);
  const block = await clGet(`/v2/beacon/blocks/${s}`, { why: "scan execution_requests.consolidations" }).catch(() => null);
  if (!block) return { slot: s, missed: true };
  const cons = block.data.message.body.execution_requests?.consolidations || [];

  // Enrich: for each consolidation, fetch source+target validator post-state balances.
  const enriched = [];
  for (const c of cons) {
    const srcIdx = c.source_index ?? c.sourceIndex ?? null;
    const tgtIdx = c.target_index ?? c.targetIndex ?? null;
    let srcInfo = null;
    let tgtInfo = null;
    try {
      if (srcIdx != null) {
        const r = await clGet(`/v1/beacon/states/${s}/validators/${srcIdx}`, { why: "source validator post-consolidation" });
        srcInfo = r?.data;
      }
      if (tgtIdx != null) {
        const r = await clGet(`/v1/beacon/states/${s}/validators/${tgtIdx}`, { why: "target validator post-consolidation" });
        tgtInfo = r?.data;
      }
    } catch { /* ignored */ }
    enriched.push({
      source_index: srcIdx,
      target_index: tgtIdx,
      source_pubkey: c.source_pubkey ?? srcInfo?.validator?.pubkey ?? null,
      target_pubkey: c.target_pubkey ?? tgtInfo?.validator?.pubkey ?? null,
      amount_gwei: c.amount ?? null,
      reason: "EIP-7251 validator consolidation request (Pectra)",
      post_consolidation_target_effective_balance: tgtInfo?.validator?.effective_balance ?? null,
      post_consolidation_target_balance: tgtInfo?.balance ?? null,
      post_consolidation_source_status: srcInfo?.status ?? null,
      raw: c,
    });
  }

  return {
    slot: s,
    consolidations: enriched,
    count: enriched.length,
    note: "Electra execution_requests.consolidations (EIP-7251). Empty on pre-Electra slots.",
  };
}

// ---------------------------------------------------------------------------
// Req 6: fork/finality envelope  — attached to every beacon response
// ---------------------------------------------------------------------------

function buildFinalityEnvelope(finality) {
  if (!finality?.data) return null;
  return {
    finalized_checkpoint_root: finality.data.finalized?.root,
    finalized_checkpoint_epoch: Number(finality.data.finalized?.epoch ?? 0),
    current_justified_epoch: Number(finality.data.current_justified?.epoch ?? 0),
    previous_justified_epoch: Number(finality.data.previous_justified?.epoch ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Req 8: reorg report  (based on head-history comparison)
// ---------------------------------------------------------------------------

const headHistory = []; // { slot, root, parent_root, ts } – populated by ticker
function recordHead(entry) {
  headHistory.push(entry);
  if (headHistory.length > 512) headHistory.shift();
}

async function getReorgReport() {
  // Walk the parent-root chain over recent heads to detect any break.
  const reorgs = [];
  for (let i = 1; i < headHistory.length; i++) {
    const prev = headHistory[i - 1];
    const cur = headHistory[i];
    if (cur.parent_root && prev.root && cur.parent_root !== prev.root && cur.slot > prev.slot) {
      // Confirmed reorg.
      reorgs.push({
        old_head_slot: prev.slot,
        old_head_root: prev.root,
        new_head_slot: cur.slot,
        new_head_root: cur.root,
        parent_root_of_new: cur.parent_root,
        depth: cur.slot - prev.slot,
        removed_blocks: [{ slot: prev.slot, root: prev.root }],
        added_blocks: [{ slot: cur.slot, root: cur.root }],
        reversed_events: "(subscribe to event-stream /eth/v1/events for the authoritative list)",
        detected_at: cur.ts,
      });
    }
  }
  return {
    tracked_heads: headHistory.length,
    recent_heads: headHistory.slice(-20).reverse(),
    reorg_events: reorgs,
    note: "client-side detector based on parent_root chain; pair with /eth/v1/events?topics=chain_reorg for official notifications",
  };
}

// ---------------------------------------------------------------------------
// Req 9: chain finality status (inactivity leak flag, slashing windows)
// ---------------------------------------------------------------------------

async function getChainFinalityStatus() {
  const [finality, headerHead, spec] = await Promise.all([
    clGet("/v1/beacon/states/finalized/finality_checkpoints", { why: "finality for leak calc" }),
    clGet("/v1/beacon/headers/head", { why: "head slot for gap calc" }),
    clGet("/v1/config/spec", { why: "MIN_EPOCHS_TO_INACTIVITY_PENALTY + slashing windows" }).catch(() => null),
  ]);

  const headSlot = Number(headerHead?.data?.header?.message?.slot ?? 0);
  const headEpoch = epochOfSlot(headSlot);
  const finalizedEpoch = Number(finality?.data?.finalized?.epoch ?? 0);
  const justifiedEpoch = Number(finality?.data?.current_justified?.epoch ?? 0);

  const minLeak = Number(spec?.data?.MIN_EPOCHS_TO_INACTIVITY_PENALTY ?? 4);
  const finalizationGap = headEpoch - finalizedEpoch;
  const inactivity_leak_active = finalizationGap > minLeak;

  const epSlashVec = Number(spec?.data?.EPOCHS_PER_SLASHINGS_VECTOR ?? 8192);
  const slashing_penalty_window_start = headEpoch;
  const slashing_penalty_window_end = headEpoch + epSlashVec;

  return {
    head_epoch: headEpoch,
    finalized_epoch: finalizedEpoch,
    justified_epoch: justifiedEpoch,
    finalization_gap_epochs: finalizationGap,
    min_epochs_to_inactivity_penalty: minLeak,
    inactivity_leak_active,
    slashing_epoch_current: headEpoch,
    slashing_penalty_window_start,
    slashing_penalty_window_end,
    epochs_per_slashings_vector: epSlashVec,
    finalized_checkpoint_root: finality?.data?.finalized?.root ?? null,
  };
}

// ---------------------------------------------------------------------------
// Involved parties at a slot (front-end "who is there")
// ---------------------------------------------------------------------------

async function getPartiesAtSlot(slot) {
  const s = Number(slot);
  const e = epochOfSlot(s);
  const unified = await getUnifiedBlock(s);
  if (unified.missed) return { slot: s, missed: true };

  // Attesters for this slot: gather all committees at this slot and their member indices.
  const committees = await clGet(`/v1/beacon/states/${s}/committees?slot=${s}`, {
    why: "all attester committees assigned to this slot",
  }).catch(() => null);
  const attesterIndices = (committees?.data || []).flatMap((c) =>
    (c.validators || []).map((v) => Number(v)),
  );

  // Sync committee at this slot.
  const syncCommittee = await clGet(`/v1/beacon/states/${s}/sync_committees`, {
    why: "sync committee validator indices assigned to this slot",
  }).catch(() => null);

  return {
    slot: s,
    epoch: e,
    execution_block_number: unified.execution?.block_number,
    execution_block_hash: unified.execution?.block_hash,
    parties: {
      proposer: {
        role: "Proposer",
        validator_index: unified.proposer?.validator_index,
        validator_pubkey: unified.proposer?.pubkey,
        status: unified.proposer?.status,
        duty: "Proposed this beacon block; bundles attestations, slashings, withdrawals, execution payload.",
      },
      fee_recipient: {
        role: "Fee Recipient (EL)",
        address: unified.execution?.fee_recipient,
        duty: "Receives priority fees and any MEV builder payout for this block.",
      },
      mev_builder: unified.mev?.builder_payment
        ? {
            role: "MEV Builder/Relay",
            builder_address: unified.mev.builder_payment.builder_sender,
            payment_eth: unified.mev.builder_payment.value_eth,
            duty: "Assembled the execution payload; paid proposer via last-tx-to-fee-recipient.",
          }
        : null,
      attesters: {
        role: "Attesters",
        count: attesterIndices.length,
        sample: attesterIndices.slice(0, 20),
        duty: "Vote on head/target/source; inclusion reward paid up to 32 slots later.",
      },
      sync_committee: {
        role: "Sync Committee",
        count: (syncCommittee?.data?.validators || []).length,
        sample: (syncCommittee?.data?.validators || []).slice(0, 20),
        duty: "Sign sync-aggregate every slot for light clients (~512 validators, rotates every 256 epochs).",
      },
      stakers_note:
        "Each validator represents 32 ETH of staked capital. Pooled-staking protocols (Lido, Rocket Pool, Coinbase, etc.) split rewards among many stakers.",
      withdrawals: unified.execution?.withdrawals || [],
    },
  };
}

module.exports = {
  SLOTS_PER_EPOCH,
  SECONDS_PER_SLOT,
  epochOfSlot,
  firstSlotOfEpoch,
  getTip,
  getEpoch,
  getSlot,
  getUnifiedBlock,
  getNeighborProposedSlot,
  getRewards,
  getValidatorSnapshot,
  getValidatorDuties,
  getAttestationInclusion,
  getSyncParticipation,
  getConsolidations,
  getReorgReport,
  recordHead,
  getChainFinalityStatus,
  getPartiesAtSlot,
};
