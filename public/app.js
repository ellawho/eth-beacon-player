/*
 * Beacon Player — interactive walkthrough of Ethereum's consensus layer.
 *
 * Routing:
 *   /                      landing (big epoch dial)
 *   /validators            validator crowd
 *   /validator/:q          specific validator (index or pubkey)
 *   /epoch/:n              single epoch view
 *   /slot/:n               single slot view
 */

console.log("[beacon_player] app.js starting…");

let html, render, useState, useEffect, useCallback, useMemo, useRef;
try {
  const mod = await import("https://esm.sh/htm@3.1.1/preact/standalone");
  ({ html, render, useState, useEffect, useCallback, useMemo, useRef } = mod);
} catch (e) {
  console.error("[beacon_player] preact import failed", e);
  document.getElementById("app").innerHTML =
    '<div style="padding:40px">Failed to load htm/preact — ' + (e.message || e) + "</div>";
  throw e;
}

import { startBackground } from "./background.js";
const sharedClock = { current: null };
let bgHandle = null;
try {
  bgHandle = startBackground({ getClock: () => sharedClock.current });
} catch (e) { console.warn("bg fail", e); }

// ============================================================================
// Icon assets
// ============================================================================
const ICON = {
  validator: "/images/robot_car.png",
  crowd: "/images/crowd_1.png",
  network: "/images/crowd_2.png",
  proposer: "/images/proposer.png",
  staker: "/images/staker.png",
  attester: "/images/attester.png",
  committee: "/images/committee.png",
  fee: "/images/fee_recipient.png",
};

// ============================================================================
// Routing — parse URL into a scene object and push scene back as URL.
// ============================================================================
function parseRoute(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 0) return { name: "welcome" };
  switch (parts[0]) {
    case "validators": return { name: "validators" };
    case "validator":  return { name: "validator", query: decodeURIComponent(parts[1] || "") };
    case "epoch":      return { name: "epoch", epoch: Number(parts[1]) };
    case "slot":       return { name: "slot", slot: Number(parts[1]) };
    case "block":      return { name: "block", slot: Number(parts[1]) };
    default:           return { name: "welcome" };
  }
}
function sceneToPath(scene) {
  switch (scene.name) {
    case "welcome":    return "/";
    case "validators": return "/validators";
    case "validator":  return `/validator/${encodeURIComponent(scene.query || "")}`;
    case "epoch":      return `/epoch/${scene.epoch}`;
    case "slot":       return `/slot/${scene.slot}`;
    case "block":      return `/block/${scene.slot}`;
    default:           return "/";
  }
}

// ============================================================================
// helpers
// ============================================================================
let toastTimer;
function toast(msg) {
  const old = document.querySelector(".toast");
  if (old) old.remove();
  const el = document.createElement("div");
  el.className = "toast"; el.textContent = msg;
  document.body.appendChild(el);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.remove(), 1800);
}
async function api(path, opts) {
  const r = await fetch(path, opts); const j = await r.json();
  if (!j.ok) throw new Error(j.error || "request failed");
  return j.data;
}
function copyJSON(obj) { navigator.clipboard.writeText(JSON.stringify(obj, null, 2)).then(() => toast("Copied")); }
function downloadJSON(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob); const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 500);
}
function gweiToEth(gwei) {
  const n = Number(gwei || 0); if (!n) return "0";
  return (n / 1e9).toFixed(4).replace(/\.?0+$/, "") || "0";
}
function compactNum(n) {
  const v = Number(n || 0);
  if (v >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return v.toLocaleString();
}

// Tiny info pip with hover/focus tooltip — reuses the .cf-info / .cf-tip
// styles defined for the crowd legend so every tooltip in the app stays
// visually consistent.
function InfoTip({ children, side = "top" }) {
  return html`
    <span class=${"cf-info tip-" + side} tabindex="0" aria-label="explanation">
      <span class="cf-info-i">i</span>
      <span class="cf-tip">${children}</span>
    </span>`;
}
function humanAgo(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 1) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60); if (m < 60) return `${m}m ${s % 60}s ago`;
  const h = Math.floor(m / 60); if (h < 24) return `${h}h ${m % 60}m ago`;
  const d = Math.floor(h / 24); return `${d}d ${h % 24}h ago`;
}
function humanIn(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `in ${s}s`;
  const m = Math.floor(s / 60); return `in ${m}m ${s % 60}s`;
}
function statusKind(status) {
  if (!status) return "pending";
  if (status.startsWith("active")) return "active";
  if (status.startsWith("exited") || status.startsWith("withdrawal")) return "exited";
  return "pending";
}

// ============================================================================
// Live slot heartbeat
// ============================================================================
function useSlotHeartbeat(tip) {
  const [clock, setClock] = useState({ slot: null, progress: 0, remaining: 12 });
  useEffect(() => {
    if (!tip?.genesis_time || !tip?.seconds_per_slot) return;
    let raf;
    const loop = () => {
      const now = Date.now() / 1000;
      const elapsedFromGenesis = now - tip.genesis_time;
      const slot = Math.floor(elapsedFromGenesis / tip.seconds_per_slot);
      const within = elapsedFromGenesis - slot * tip.seconds_per_slot;
      const progress = Math.min(1, within / tip.seconds_per_slot);
      const remaining = Math.max(0, tip.seconds_per_slot - within);
      const next = { slot, progress, remaining };
      sharedClock.current = next;
      setClock(next);
      raf = requestAnimationFrame(loop);
    };
    loop();
    return () => cancelAnimationFrame(raf);
  }, [tip?.genesis_time, tip?.seconds_per_slot]);
  return clock;
}

// ============================================================================
// Narrator strip — one-line contextual subtitle
// ============================================================================
function Narrator({ scene }) {
  const line = {
    // (epoch line is rendered inside EpochView's hero — kept here as a no-op)
  }[scene] || null;
  if (!line) return null;
  return html`<div class="narrator-strip">${line.text}</div>`;
}

// ============================================================================
// TopBar
// ============================================================================
// ============================================================================
// TOP BAR
//
// Three clean zones:
//   ┌ brand ──────────┬─── chain coordinate (hero) ───┬── actions ──┐
//   │ Beacon Player   │  SLOT 14,169,899              │  ● LIVE     │
//   │ Ethereum…       │  epoch 442,809 · EL #24,935,627  RPC Insp. │
//   └─────────────────┴────────────────────────────────┴─────────────┘
//
// The slot is the *one* number that matters most (it's the block's
// coordinate too, and the epoch is just floor(slot/32)). Everything else
// becomes secondary metadata on a single line beneath it. The slot-progress
// bar sits inline at the end of that line so it's ambient, not competing.
// ============================================================================
function TopBar({ tip, onHome, onOpenInspector, onOpenSlot, onOpenBlock, onOpenEpoch }) {
  const clock = useSlotHeartbeat(tip);
  // The slot ticker (`clock.slot`) runs ahead by 1–2 slots to keep the UI
  // alive between API polls. That's fine for the visual heartbeat, but it
  // means clicking "block" on the ticker can land on a slot that hasn't been
  // proposed yet (looks "missed"). For navigation that needs a real,
  // confirmed beacon block, always use `tip.head_slot` — the most recent
  // slot the upstream node has actually seen produced.
  const headSlot = tip?.head_slot != null ? Number(tip.head_slot) : null;
  const headEL = tip?.cl_block_number_at_head;
  const epoch = clock.slot != null ? Math.floor(clock.slot / 32) : null;
  return html`
    <div class="topbar">
      <div class="brand" onClick=${onHome}>
        <div class="brand-text">
          <h1>Beacon Player</h1>
          <small>Ethereum consensus, live</small>
        </div>
      </div>

      <div class="tb-coord">
        <button class="tb-coord-hero" onClick=${() => clock.slot != null && onOpenSlot(clock.slot)}
                title="Open this slot (slot = beacon block coordinate)">
          <span class="tb-coord-k">slot</span>
          <span class="tb-coord-v">${clock.slot?.toLocaleString?.() || "…"}</span>
        </button>
        <div class="tb-coord-meta">
          <button class="tb-meta-link" onClick=${() => epoch != null && onOpenEpoch(epoch)}
                  title="Open this epoch">
            epoch <strong>${epoch != null ? epoch.toLocaleString() : "…"}</strong>
          </button>
          <span class="tb-meta-dot">·</span>
          <button class="tb-meta-link" onClick=${() => headSlot != null && onOpenBlock(headSlot)}
                  title="Open the latest confirmed beacon block. The small EL # is the execution block wrapped inside.">
            beacon block <strong>#${headSlot != null ? headSlot.toLocaleString() : "…"}</strong>
            ${headEL != null && html`<span class="tb-meta-fine">EL #${Number(headEL).toLocaleString()}</span>`}
          </button>
          <span class="tb-meta-dot">·</span>
          <span class="tb-meta-fin" title="Latest finalized epoch">
            finalized <strong>${tip?.finalized_epoch?.toLocaleString?.() ?? "…"}</strong>
          </span>
          <div class="tb-coord-progress" title=${`next slot in ${clock.remaining.toFixed(1)}s`}>
            <div class="tb-coord-progress-fill" style=${`width:${(clock.progress || 0) * 100}%`}></div>
          </div>
          <span class="tb-coord-countdown"
                title="Seconds until the next slot">
            ${clock.remaining != null ? clock.remaining.toFixed(1) : "—"}s
          </span>
        </div>
      </div>

      <div class="tb-actions">
        <div class="tb-live"><span class="pulse-dot"></span> LIVE</div>
        <button class="ghostbtn" onClick=${onOpenInspector}>RPC Inspector</button>
      </div>
    </div>`;
}

// ============================================================================
// LANDING — Big circular epoch dial
//   - Outer ring of 32 slot dots; past are solid (purple), current is green
//     with a glow, future are hollow.
//   - When the live slot advances, a tooltip auto-pops at the current slot and
//     fades after ~2.5s. Hovering any dot brings its tooltip back.
//   - Center hub: minimal "~1M validators" disk, click to enter /validators.
//   - Quadrant labels (+8 / +24 / start / mid) sit on the ring itself so they
//     can't get lost outside the canvas.
//   - Modern inline footer — a single row of 4 action links (no white boxes).
// ============================================================================
function LandingDial({ tip, onOpenSlot, onOpenBlock, onOpenEpoch, onOpenValidators }) {
  const clock = useSlotHeartbeat(tip);
  const [hoverHub, setHoverHub] = useState(false);
  const [hoverSlot, setHoverSlot] = useState(null);
  // Last 2 auto-popped slots: [newest, previous]. Previous is in the fade-out
  // state so the eye tracks slot N-1 → N on each tick.
  const [autoStack, setAutoStack] = useState([]);

  const epoch = clock.slot != null ? Math.floor(clock.slot / 32) : null;
  const firstSlot = epoch != null ? epoch * 32 : null;
  const currentPos = clock.slot != null && firstSlot != null ? (clock.slot - firstSlot) : 0;

  const progressPct = Math.min(1, Math.max(0, (currentPos + (clock.progress || 0)) / 32));

  const R = 36, CX = 50, CY = 50;
  const slotAngles = Array.from({ length: 32 }, (_, i) => -Math.PI / 2 + (i / 32) * Math.PI * 2);
  const C = 2 * Math.PI * R;
  const dash = `${C * progressPct} ${C}`;

  // Whenever the live slot advances, push the new position onto the stack and
  // drop the oldest. Both are rendered; CSS animations handle fade-in / fade-out.
  useEffect(() => {
    if (currentPos == null || firstSlot == null) return;
    const now = Date.now();
    setAutoStack((prev) => {
      if (prev[0]?.pos === currentPos) return prev;
      const next = [{ pos: currentPos, slot: firstSlot + currentPos, at: now }, ...prev].slice(0, 2);
      return next;
    });
  }, [currentPos, firstSlot]);

  // Build the list of tooltips to render: hover wins (exclusive), otherwise
  // show the last two live ticks — newest is "live", previous is fading out.
  const tooltipData = (() => {
    if (hoverSlot != null && firstSlot != null) {
      return [{ idx: hoverSlot, kind: "hover", key: `h-${hoverSlot}` }];
    }
    return autoStack.map((entry, i) => ({
      idx: entry.pos,
      kind: i === 0 ? "live" : "fade",
      key: `a-${entry.slot}`,
    }));
  })();

  const buildTooltip = (idx, kind) => {
    const a = slotAngles[idx];
    // Tooltip anchor sits well outside the ring so it never kisses the dots.
    // Near the bottom of the dial we flip inward to avoid clipping.
    const nearBottom = Math.sin(a) > 0.65;
    const offset = nearBottom ? -16 : 16;
    const tx = CX + (R + offset) * Math.cos(a);
    const ty = CY + (R + offset) * Math.sin(a);
    const relativePos = idx - currentPos;
    const ago = relativePos < 0
      ? humanAgo(-relativePos * 12)
      : relativePos === 0
        ? "LIVE"
        : humanIn(relativePos * 12);
    return { tx, ty, ago, kind };
  };

  return html`
    <div class="dial-wrap">
      <div class="dial-eyebrow">
        <span class="live-dot"></span>
        Live from mainnet · slot <strong>${clock.slot?.toLocaleString?.() ?? "…"}</strong> · ${clock.remaining?.toFixed?.(1) ?? "—"}s
      </div>

      <h2 class="dial-title">
        The beacon chain, <span class="accent">one slot at a time.</span>
      </h2>
      <div class="dial-lead">
        Every 12 seconds one validator proposes a block; thousands vote. The ring below is the
        current epoch — click any slot to inspect the block, or click the center to meet the crowd.
      </div>

      <div class="dial-stage">
        <svg viewBox="0 0 100 100" class="dial-svg">
          <defs>
            <linearGradient id="dialArc" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#924fe7"/>
              <stop offset="55%" stop-color="#a160f1"/>
              <stop offset="100%" stop-color="#0bde9b"/>
            </linearGradient>
            <radialGradient id="dialFace" cx="50%" cy="46%" r="62%">
              <stop offset="0%" stop-color="#ffffff" stop-opacity="0.95"/>
              <stop offset="65%" stop-color="#f5f4fa" stop-opacity="0.55"/>
              <stop offset="100%" stop-color="#ecddff" stop-opacity="0"/>
            </radialGradient>
            <filter id="dialShadow" x="-25%" y="-25%" width="150%" height="150%">
              <feDropShadow dx="0" dy="0.6" stdDeviation="1.8"
                            flood-color="#10151b" flood-opacity="0.10"/>
            </filter>
            <filter id="arcGlow" x="-25%" y="-25%" width="150%" height="150%">
              <feGaussianBlur stdDeviation="0.9" result="b"/>
              <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
            </filter>
            <filter id="softGlow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="1.2" result="b"/>
              <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
            </filter>
            <!-- Soft outgrow shadow for the center hub. Uses a warm grey
                 (not pure black) and a generous spread so the disc feels
                 elevated above the page rather than punched into it. -->
            <filter id="hubShadow" x="-50%" y="-50%" width="200%" height="200%">
              <feDropShadow dx="0" dy="0.9" stdDeviation="2.4"
                            flood-color="#3a4350" flood-opacity="0.18"/>
              <feDropShadow dx="0" dy="0.3" stdDeviation="0.6"
                            flood-color="#3a4350" flood-opacity="0.10"/>
            </filter>
          </defs>

          <!-- soft elevated face — gives the dial depth + subtle shadow -->
          <circle cx=${CX} cy=${CY} r=${R + 5} fill="url(#dialFace)"
                  filter="url(#dialShadow)"/>

          <!-- outer hairline + inner hairline form a thin "bezel" -->
          <circle cx=${CX} cy=${CY} r=${R + 2.2} fill="none"
                  stroke="#e9ebee" stroke-width="0.35"/>
          <circle cx=${CX} cy=${CY} r=${R - 2.2} fill="none"
                  stroke="#e9ebee" stroke-width="0.35"/>

          <!-- watch-style beaded chapter ring: 192 tiny beads (6 per slot interval).
               Math-locked to the slot count so the slot dots always land on a bead. -->
          ${(() => {
            const beadsPerSlot = 6;                  // 32 × 6 = 192 beads total
            const seg = C / (32 * beadsPerSlot);
            const dot = 0.32, gap = seg - dot;
            return html`
              <circle cx=${CX} cy=${CY} r=${R} fill="none"
                      stroke="#a2abb4" stroke-width="0.45" stroke-linecap="round"
                      stroke-dasharray=${`${dot} ${gap}`}
                      transform=${`rotate(-90 ${CX} ${CY})`}
                      opacity="0.75"/>`;
          })()}

          <!-- glowing progress arc -->
          <circle cx=${CX} cy=${CY} r=${R} fill="none"
                  stroke="url(#dialArc)" stroke-width="2.0" stroke-linecap="round"
                  stroke-dasharray=${dash}
                  transform=${`rotate(-90 ${CX} ${CY})`}
                  filter="url(#arcGlow)"
                  opacity="0.55"/>
          <circle cx=${CX} cy=${CY} r=${R} fill="none"
                  stroke="url(#dialArc)" stroke-width="1.5" stroke-linecap="round"
                  stroke-dasharray=${dash}
                  transform=${`rotate(-90 ${CX} ${CY})`}/>

          <!-- quadrant labels ON the ring — pushed outward so they don't kiss
               the bezel. START sits well above the rim, MID EPOCH well below
               it; the +8/+24 captions sit just outside the rim on each side. -->
          ${[
            { i: 0,  label: "START",      anchor: "middle", dx: 0,  dy: -4.5 },
            { i: 8,  label: "+ 8 SLOTS",  anchor: "start",  dx: 4,  dy: 0.8 },
            { i: 16, label: "MID EPOCH",  anchor: "middle", dx: 0,  dy: 7.5 },
            { i: 24, label: "+ 24 SLOTS", anchor: "end",    dx: -4, dy: 0.8 },
          ].map(({ i, label, anchor, dx, dy }) => {
            const a = slotAngles[i];
            const lx = CX + R * Math.cos(a) + dx;
            const ly = CY + R * Math.sin(a) + dy;
            return html`
              <text x=${lx} y=${ly} text-anchor=${anchor}
                    font-family="Geist Mono, JetBrains Mono, monospace"
                    font-size="2.1" font-weight="600" fill="#8c96a0"
                    letter-spacing="0.16em">${label}</text>`;
          })}

          <!-- 32 slot dots — past = filled purple, live = teal w/ halo, future = ring -->
          ${slotAngles.map((a, i) => {
            const slot = firstSlot != null ? firstSlot + i : null;
            const isCurrent = i === currentPos;
            const isPast = i < currentPos;
            const x = CX + R * Math.cos(a);
            const y = CY + R * Math.sin(a);
            const hovered = hoverSlot === i;
            const baseR = isCurrent ? 2.0 : 1.25;
            const r = hovered ? 2.6 : baseR;
            return html`
              <g class="slot-g" key=${i}
                 onMouseEnter=${() => setHoverSlot(i)}
                 onMouseLeave=${() => setHoverSlot(null)}
                 onClick=${() => slot != null && onOpenSlot(slot)}>
                <!-- larger invisible hit area -->
                <circle cx=${x} cy=${y} r="3.4" fill="transparent"/>
                ${isCurrent && html`
                  <circle cx=${x} cy=${y} r="4.4" fill="#0ad193" opacity="0.16"/>
                  <circle cx=${x} cy=${y} r="3.0" fill="#0ad193" opacity="0.28"/>
                `}
                ${isPast && html`
                  <circle cx=${x} cy=${y} r="2.0" fill="#924fe7" opacity="0.14"/>
                `}
                <circle cx=${x} cy=${y} r=${r}
                        fill=${isCurrent ? "#0ad193" : isPast ? "#924fe7" : "#ffffff"}
                        stroke=${isCurrent ? "#0ad193" : "#c2c9d0"}
                        stroke-width=${isCurrent ? "0.4" : "0.5"}
                        filter=${isCurrent ? "url(#softGlow)" : undefined}/>
              </g>`;
          })}

          <!-- center hub: bigger disc, soft outgrow shadow, more breathing room -->
          <g onMouseEnter=${() => setHoverHub(true)}
             onMouseLeave=${() => setHoverHub(false)}
             onClick=${onOpenValidators}
             style="cursor:pointer">
            <!-- elevated face (dropshadow lives on this circle so the inner
                 strokes stay crisp) -->
            <circle cx=${CX} cy=${CY} r="20" fill="#ffffff"
                    filter="url(#hubShadow)"/>
            <!-- subtle bezel ring -->
            <circle cx=${CX} cy=${CY} r="20" fill="none"
                    stroke="#e1e4ea" stroke-width="0.3"/>
            <circle cx=${CX} cy=${CY} r="18.6" fill="none"
                    stroke="#eef0f4" stroke-width="0.25"/>
            <!-- highlight ring on hover -->
            ${hoverHub && html`
              <circle cx=${CX} cy=${CY} r="20" fill="none"
                      stroke="#924fe7" stroke-width="0.35" opacity="0.55"/>`}

            <text x=${CX} y=${CY - 4.0} text-anchor="middle"
                  font-family="Denim, Inter, -apple-system, sans-serif"
                  font-size="6.2" font-weight="700" fill="#1f2730"
                  letter-spacing="-0.03em">~1M</text>
            <text x=${CX} y=${CY + 1.3} text-anchor="middle"
                  font-family="Geist Mono, JetBrains Mono, monospace"
                  font-size="1.9" font-weight="500" fill="#7a838f"
                  letter-spacing="0.18em">VALIDATORS</text>
            <text x=${CX} y=${CY + 6.0} text-anchor="middle"
                  font-family="Denim, Inter, -apple-system, sans-serif"
                  font-size="2.0" font-weight="600" fill=${hoverHub ? "#0ad193" : "#924fe7"}>
              ${hoverHub ? "meet them →" : "click to explore"}
            </text>
          </g>

          <!-- epoch label tucked under the hub on top of the ring.
               Dark warm grey instead of pure black so it sits in the same
               family as the hub strokes and the chart palette. -->
          <g>
            <rect x="36" y="63.0" width="28" height="5.4" rx="2.7"
                  fill="#3a4350"/>
            <text x=${CX} y="66.7" text-anchor="middle"
                  font-family="Geist Mono, JetBrains Mono, monospace"
                  font-size="2.4" font-weight="600" fill="#ffffff"
                  letter-spacing="0.14em">
              EPOCH ${epoch?.toLocaleString?.() ?? "…"}
            </text>
          </g>

          <!-- slot tooltips: one for hover, or two (live + fading previous).
               Width is sized to the slot number so big numbers don't kiss
               the edges and small numbers don't float in dead space. -->
          ${tooltipData.map(({ idx, kind, key }) => {
            const tt = buildTooltip(idx, kind);
            const dotX = CX + R * Math.cos(slotAngles[idx]);
            const dotY = CY + R * Math.sin(slotAngles[idx]);
            const slotStr = (firstSlot + idx).toLocaleString();
            // Big number is at font-size 2.4 in monospace ≈ 1.5 units/char.
            // Pad 3 units on each side (≈ 2 char widths). Clamp to a sane range.
            const W = Math.max(20, Math.min(34, slotStr.length * 1.5 + 6));
            const H = 9;
            return html`
              <g class=${"slot-tt tt-" + kind} key=${key} style="pointer-events:none">
                <line x1=${dotX} y1=${dotY} x2=${tt.tx} y2=${tt.ty}
                      stroke=${kind === "live" ? "#0ad193" : kind === "hover" ? "#10151b" : "#c2c9d0"}
                      stroke-width="0.3" stroke-dasharray="0.6 0.6"/>
                <rect x=${tt.tx - W/2} y=${tt.ty - H/2} width=${W} height=${H} rx="1.4"
                      fill="#ffffff" stroke="#d3d6dc" stroke-width="0.25"
                      style="filter: drop-shadow(0 1px 2px rgba(16,21,27,0.08))"/>
                <text x=${tt.tx} y=${tt.ty - 1.6} text-anchor="middle"
                      font-family="Geist Mono, JetBrains Mono, monospace" font-size="1.5"
                      fill="#8c96a0" font-weight="500" letter-spacing="0.18em">SLOT</text>
                <text x=${tt.tx} y=${tt.ty + 1.0} text-anchor="middle"
                      font-family="Geist Mono, JetBrains Mono, monospace" font-size="2.4"
                      fill="#10151b" font-weight="700" letter-spacing="-0.01em">
                  ${(firstSlot + idx).toLocaleString()}
                </text>
                <text x=${tt.tx} y=${tt.ty + 3.4} text-anchor="middle"
                      font-family="Geist Mono, JetBrains Mono, monospace" font-size="1.5"
                      fill=${kind === "live" ? "#0ad193" : "#8c96a0"}
                      font-weight=${kind === "live" ? "700" : "500"}
                      letter-spacing="0.12em">${tt.ago}</text>
              </g>`;
          })}
        </svg>
      </div>

      <!--
        Landing footer — three balanced editorial cells, not four duplicate
        stat boxes. Each cell has a tiny eyebrow, a big clickable number,
        and a one-word action hint that rhymes visually across all three.
        No rigid separators; the hairline borders above and below carry the
        "strip" feeling without the crowding.
      -->
      <div class="dial-footer">
        <a class="dial-cell" onClick=${() => onOpenEpoch(epoch)}>
          <span class="dc-k">Current epoch</span>
          <span class="dc-v">#${epoch?.toLocaleString?.() ?? "—"}</span>
          <span class="dc-hint">open dial →</span>
        </a>
        <a class="dial-cell" onClick=${() => tip?.head_slot != null && onOpenBlock(Number(tip.head_slot))}>
          <span class="dc-k">Latest beacon block</span>
          <span class="dc-v">#${tip?.head_slot != null ? Number(tip.head_slot).toLocaleString() : "—"}</span>
          <span class="dc-hint">
            ${tip?.cl_block_number_at_head != null
              ? html`wraps EL block #${Number(tip.cl_block_number_at_head).toLocaleString()} →`
              : "opening…"}
          </span>
        </a>
        <a class="dial-cell" onClick=${onOpenValidators}>
          <span class="dc-k">The crowd</span>
          <span class="dc-v">~1M</span>
          <span class="dc-hint">meet the validators →</span>
        </a>
      </div>
    </div>`;
}

// ============================================================================
// VALIDATOR CROWD — editorial layout
//
//   ┌─ eyebrow + headline + lead ─┬─ search ──────────────┐
//   │                             │                       │
//   ├─ stat rail (3 cells) ───────┴───────────────────────┤
//   ├─ canvas: 60 validators scattered organically, each a
//   │  small dot + optional robot. Hover pops a detail card.
//   └─ hairline footnote
// ============================================================================
function ValidatorCrowd({ onOpenValidator }) {
  const [sample, setSample] = useState(null);
  const [query, setQuery] = useState("");
  const [tooltip, setTooltip] = useState(null);
  const [hoverId, setHoverId] = useState(null);
  const containerRef = useRef();
  const canvasRef = useRef();

  useEffect(() => {
    api("/api/validators/sample?count=56").then(setSample).catch((e) => toast("sample: " + e.message));
  }, []);

  const goSearch = () => { const q = query.trim(); if (q) onOpenValidator(q); };

  // Organic Poisson-ish scatter using a hashed grid — spreads icons apart more
  // than the old phyllotactic spiral, fills the canvas evenly.
  const positions = useMemo(() => {
    if (!sample) return [];
    const vs = sample.validators;
    const n = vs.length;
    // 7-column grid with big jitter — reads as an organic scatter while still
    // guaranteeing no clumping. Validators decorate the canvas; the search box
    // is how you actually find one.
    const COLS = 7, ROWS = Math.ceil(n / 7);
    return vs.map((v, i) => {
      const col = i % COLS;
      const row = Math.floor(i / COLS);
      const seed = (v.index * 9301 + 49297) % 233280 / 233280;
      const seed2 = (v.index * 1103515245 + 12345) % 233280 / 233280;
      // bigger jitter (±0.4 of cell width) so the grid disappears visually.
      const jitterX = (seed - 0.5) * 0.8;
      const jitterY = (seed2 - 0.5) * 0.8;
      // keep dots off the outer 4% so labels/tooltips stay inside.
      const x = 4 + ((col + 0.5 + jitterX) / COLS) * 92;
      const y = 5 + ((row + 0.5 + jitterY) / ROWS) * 90;
      return {
        ...v,
        x,
        y,
        size: 0.7 + seed * 0.6,
        delay: seed * 6,
        dur: 6 + seed * 5,
      };
    });
  }, [sample]);

  const totalKnown = sample?.total_validators_known;
  const activeCount = sample ? sample.validators.filter((v) => v.status?.startsWith("active")).length : 0;

  return html`
    <div class="crowd-page" ref=${containerRef}>

      <div class="crowd-head">
        <div class="crowd-head-left">
          <h2 class="crowd-title">Every validator,<br/><span class="crowd-accent">one tiny dot.</span></h2>
          <p class="crowd-lead">
            A validator is a piece of software running somewhere in the world, backed by
            <strong>32 ETH</strong> locked on chain. Its job is simple on paper — witness
            every block, vote on what's canonical, and occasionally propose a block of
            its own. Do it well, earn rewards. Misbehave, lose stake.
          </p>
        </div>

        <div class="crowd-search-box">
          <label class="crowd-search-label">Find a validator</label>
          <div class="crowd-search-row">
            <input class="crowd-search-input"
                   placeholder="Index (e.g. 1234) or pubkey (0x…)"
                   value=${query} onInput=${(e) => setQuery(e.target.value)}
                   onKeyDown=${(e) => e.key === "Enter" && goSearch()}/>
            <button class="crowd-search-btn" onClick=${goSearch}>→</button>
          </div>
          <div class="crowd-search-hint">
            Enter an index number or the validator's BLS pubkey.
          </div>
        </div>
      </div>

      <div class="crowd-stat-rail">
        <div class="crowd-stat">
          <div class="cs-k">Active on network</div>
          <div class="cs-v">~1,000,000</div>
          <div class="cs-note">live, proposing & attesting</div>
        </div>
        <div class="crowd-stat">
          <div class="cs-k">Stake per validator</div>
          <div class="cs-v">32 ETH</div>
          <div class="cs-note">locked — rewards accrue on top</div>
        </div>
        <div class="crowd-stat">
          <div class="cs-k">In this sample</div>
          <div class="cs-v">${sample ? activeCount : "—"}<span class="cs-total">/${sample ? sample.sampled : "…"}</span></div>
          <div class="cs-note">random draw from finalized state</div>
        </div>
      </div>

      <div class="crowd-canvas" ref=${canvasRef}>
        ${!sample && html`<div class="crowd-loading"><span class="spinner"></span> sampling…</div>`}

        ${positions.map((v) => {
          const active = v.status?.startsWith("active");
          const slashed = v.slashed;
          const dim = hoverId != null && hoverId !== v.index;
          const kind = slashed ? "slashed" : active ? "active" : "inactive";
          return html`
            <button class=${"crowd-node " + kind + (dim ? " dim" : "") + (hoverId === v.index ? " focused" : "")}
                 key=${v.index}
                 type="button"
                 style=${`left:${v.x}%; top:${v.y}%; --d:${v.dur}s; --delay:${v.delay}s; --size:${v.size}`}
                 onMouseEnter=${(e) => {
                   setHoverId(v.index);
                   const rect = canvasRef.current.getBoundingClientRect();
                   const nodeRect = e.currentTarget.getBoundingClientRect();
                   setTooltip({
                     left: nodeRect.left - rect.left + nodeRect.width / 2,
                     top: nodeRect.top - rect.top,
                     v,
                   });
                 }}
                 onMouseLeave=${() => { setHoverId(null); setTooltip(null); }}
                 onClick=${() => onOpenValidator(String(v.index))}>
              <span class="cn-ring"></span>
              <img class="cn-icon" src=${ICON.validator} alt=""/>
              <span class="cn-label">${v.index}</span>
            </button>`;
        })}

        ${tooltip && html`
          <div class="crowd-card" style=${`left:${tooltip.left}px;top:${tooltip.top}px`}>
            <div class="cc-index">#${tooltip.v.index}</div>
            <div class="cc-key">
              <span class="cc-k-l">pubkey</span>
              <code>${tooltip.v.pubkey.slice(0, 12)}…${tooltip.v.pubkey.slice(-8)}</code>
            </div>
            <div class="cc-grid">
              <div><span class="cc-k-l">status</span><span class=${"cc-pill " + (tooltip.v.status?.startsWith("active") ? "ok" : tooltip.v.slashed ? "bad" : "mute")}>${tooltip.v.status}</span></div>
              <div><span class="cc-k-l">balance</span><span class="cc-val">${gweiToEth(tooltip.v.balance_gwei)} ETH</span></div>
              <div><span class="cc-k-l">effective</span><span class="cc-val">${gweiToEth(tooltip.v.effective_balance_gwei)} ETH</span></div>
              <div><span class="cc-k-l">slashed</span><span class="cc-val">${tooltip.v.slashed ? "⚠ yes" : "no"}</span></div>
            </div>
            <div class="cc-cta">click to open profile →</div>
          </div>`}
      </div>

      <div class="crowd-foot">
        <span class="cf-item">
          <span class="cf-dot ok"></span>
          <span class="cf-label">active</span>
          <span class="cf-info" tabindex="0" aria-label="what active means">
            <span class="cf-info-i">i</span>
            <span class="cf-tip">
              <strong>Active.</strong> Validator has 32 ETH effective stake and is
              currently attesting — it's doing its job on every slot and earning
              rewards.
            </span>
          </span>
        </span>
        <span class="cf-sp"></span>
        <span class="cf-item">
          <span class="cf-dot mute"></span>
          <span class="cf-label">pending / exited</span>
          <span class="cf-info" tabindex="0" aria-label="what pending or exited means">
            <span class="cf-info-i">i</span>
            <span class="cf-tip">
              <strong>Pending</strong> means it's deposited 32 ETH but still in the
              activation queue. <strong>Exited</strong> means it voluntarily stopped
              and is either withdrawing or already withdrawn. Either way, not
              participating right now.
            </span>
          </span>
        </span>
        <span class="cf-sp"></span>
        <span class="cf-item">
          <span class="cf-dot bad"></span>
          <span class="cf-label">slashed</span>
          <span class="cf-info" tabindex="0" aria-label="what slashed means">
            <span class="cf-info-i">i</span>
            <span class="cf-tip">
              <strong>Slashed.</strong> Caught breaking the rules — double-signing a
              block or publishing conflicting attestations. The network burns a chunk
              of its stake and force-exits it. Permanent.
            </span>
          </span>
        </span>
      </div>

    </div>`;
}

// ============================================================================
// VALIDATOR CARD
// ============================================================================
function ValidatorCard({ query, tip, onClose, onOpenEpoch, onOpenSlot }) {
  const [v, setV] = useState(null);
  const [err, setErr] = useState(null);
  const [duties, setDuties] = useState(null);

  useEffect(() => {
    setV(null); setErr(null); setDuties(null);
    api(`/api/validator_snapshot/${encodeURIComponent(query)}`).then(setV).catch((e) => setErr(e.message));
  }, [query]);
  useEffect(() => {
    if (!v || !tip) return;
    api(`/api/validator_duties/${v.validator_index}/${tip.head_epoch}`)
      .then((d) => setDuties({ ...d, tipEpoch: tip.head_epoch }))
      .catch(() => {});
  }, [v, tip?.head_epoch]);

  if (err) return html`
    <div class="vp-page">
      <div class="vp-error">
        <h2 class="vp-title">Couldn't find that one.</h2>
        <p class="crowd-lead">${err}</p>
        <button class="vp-back" onClick=${onClose}>← back to the crowd</button>
      </div>
    </div>`;
  if (!v) return html`
    <div class="vp-page">
      <div class="vp-loading"><span class="spinner"></span> looking up validator…</div>
    </div>`;

  const status = statusKind(v.raw_status);
  const statusLabel = v.raw_status;
  const balanceEth = gweiToEth(v.balance_gwei);
  const effectiveEth = gweiToEth(v.effective_balance_gwei);
  const balanceDelta = (Number(v.balance_gwei) - Number(v.effective_balance_gwei)) / 1e9;
  const exitEpoch = v.exit_epoch === "18446744073709551615" ? null : v.exit_epoch;

  return html`
    <div class="vp-page">

      <div class="vp-back-row">
        <button class="vp-back" onClick=${onClose}>← back to the crowd</button>
      </div>

      <div class="vp-head">
        <div class="vp-head-left">
          <h2 class="vp-title">
            Validator <span class="vp-num">#${v.validator_index}</span>
          </h2>
          <p class="crowd-lead">
            Every validator has a public key, a balance, and zero or more <em>duties</em>
            in the current epoch.
          </p>
        </div>
        <div class="vp-status-block">
          <div class="vp-sb-k">CURRENT STATUS</div>
          <div class=${"vp-sb-pill " + status}>${statusLabel}</div>
          ${v.slashed && html`<div class="vp-sb-warn">⚠ slashed</div>`}
        </div>
      </div>

      <div class="vp-stat-rail">
        <div class="vp-stat ink">
          <div class="cs-k">
            Current balance
            <${InfoTip}>
              <strong>Current balance.</strong> The validator's actual ETH on the
              beacon chain right now — its 32 ETH deposit plus every reward earned
              and every penalty paid since it activated. Updates every epoch.
            <//>
          </div>
          <div class="cs-v">${balanceEth}<span class="cs-unit"> ETH</span></div>
          <div class="cs-note">${balanceDelta >= 0 ? "+" : ""}${balanceDelta.toFixed(4)} ETH vs effective</div>
        </div>
        <div class="vp-stat highlight">
          <div class="cs-k">
            Effective stake
            <${InfoTip}>
              <strong>Effective stake.</strong> The rounded-down balance the
              protocol uses to weight this validator's votes — capped at 32 ETH and
              moved in 1 ETH steps. Drops below 32 only if the actual balance falls
              under the threshold; that's when this validator stops earning
              full rewards.
            <//>
          </div>
          <div class="cs-v">${effectiveEth}<span class="cs-unit"> ETH</span></div>
          <div class="cs-note">what the network counts for voting weight</div>
        </div>
        <div class="vp-stat accent">
          <div class="cs-k">
            Activated
            <${InfoTip}>
              <strong>Activated.</strong> The epoch at which this validator joined
              the active set and started attesting. Before this, it was sitting in
              the activation queue waiting its turn.
            <//>
          </div>
          <div class="cs-v">epoch ${v.activation_epoch}</div>
          <div class="cs-note">${exitEpoch ? `exits @ epoch ${exitEpoch}` : "no exit scheduled"}</div>
        </div>
      </div>

      <div class="vp-body">

        <section class="vp-card">
          <header class="vp-card-h">
            <span class="eyebrow">IDENTITY</span>
          </header>
          <dl class="vp-dl">
            <dt>Public key</dt>
            <dd class="mono break">${v.validator_pubkey}</dd>
            <dt>Withdrawal credential</dt>
            <dd class="mono break">${v.withdrawal_credentials}</dd>
            <dt>Activation epoch</dt>
            <dd class="mono">${v.activation_epoch}</dd>
            <dt>Exit epoch</dt>
            <dd class="mono">${exitEpoch ?? "—"}</dd>
            <dt>Slashed</dt>
            <dd>${v.slashed ? html`<span class="cc-pill bad">yes</span>` : html`<span class="cc-pill ok">no</span>`}</dd>
          </dl>
        </section>

        <section class="vp-card">
          <header class="vp-card-h">
            <span class="eyebrow">DUTIES THIS EPOCH ${duties ? `(${duties.tipEpoch})` : ""}</span>
          </header>
          ${!duties && html`<div class="vp-loading inline"><span class="spinner"></span> fetching duties…</div>`}
          ${duties && html`
            <div class="vp-duties">

              <article class="vp-duty">
                <div class="vp-duty-head">
                  <img class="vp-duty-icon" src=${ICON.attester} alt=""/>
                  <div>
                    <div class="vp-duty-role">
                      Attester
                      <${InfoTip}>
                        <strong>Attester duty.</strong> Once per epoch, this
                        validator is assigned to a committee for a specific slot.
                        It must publish an attestation — a signed vote saying
                        "this is the head of the chain, this is the latest
                        finalized checkpoint" — within that slot. Show up and vote
                        correctly and you earn rewards every epoch; miss it and
                        you lose a tiny amount.
                      <//>
                    </div>
                    <div class="vp-duty-sub">votes once per epoch</div>
                  </div>
                </div>
                ${duties.attestation_duty
                  ? html`
                    <p class="vp-duty-body">
                      Must vote in slot <strong>#${duties.attestation_duty.slot}</strong>
                      as position ${duties.attestation_duty.validator_committee_index}
                      of committee ${duties.attestation_duty.committee_index}.
                    </p>
                    <button class="vp-duty-cta" onClick=${() => onOpenSlot(duties.attestation_duty.slot)}>
                      Go to that slot →
                    </button>`
                  : html`<p class="vp-duty-body muted">No attestation duty this epoch.</p>`}
              </article>

              <article class="vp-duty">
                <div class="vp-duty-head">
                  <img class="vp-duty-icon" src=${ICON.proposer} alt=""/>
                  <div>
                    <div class="vp-duty-role">
                      Proposer
                      <${InfoTip}>
                        <strong>Proposer duty.</strong> Each slot has exactly one
                        validator chosen to build and publish that block. With
                        ~1M validators competing for 32 slots an epoch, your turn
                        comes around roughly once a month. The reward is much
                        bigger than an attestation — block subsidy, all the
                        attestation tips inside the block, plus any MEV the
                        proposer captures.
                      <//>
                    </div>
                    <div class="vp-duty-sub">32 chosen per epoch</div>
                  </div>
                </div>
                ${duties.proposer_duties?.length
                  ? html`<p class="vp-duty-body">
                      Will propose at slot
                      <strong>#${duties.proposer_duties.map((d) => d.slot).join(", #")}</strong> —
                      a rare moment of glory.
                    </p>`
                  : html`<p class="vp-duty-body muted">
                      Not proposing this epoch — only 32 proposers among ~1M validators.
                    </p>`}
              </article>

              <article class="vp-duty">
                <div class="vp-duty-head">
                  <img class="vp-duty-icon" src=${ICON.committee} alt=""/>
                  <div>
                    <div class="vp-duty-role">
                      Sync Committee
                      <${InfoTip}>
                        <strong>Sync committee.</strong> A rotating group of 512
                        validators that signs <em>every</em> slot for ~27 hours
                        (256 epochs). The aggregate signature is what light
                        clients use to follow the chain without running a full
                        node. Steady, frequent rewards while you're in it; you
                        only get picked roughly once every several years.
                      <//>
                    </div>
                    <div class="vp-duty-sub">rotates every 256 epochs</div>
                  </div>
                </div>
                ${duties.sync_committee?.length
                  ? html`<p class="vp-duty-body">
                      Signing every slot for the next ~27 hours. Steady paycheck.
                    </p>`
                  : html`<p class="vp-duty-body muted">
                      Not in the current sync committee.
                    </p>`}
              </article>

            </div>`}
        </section>

      </div>

      <details class="vp-raw">
        <summary>
          <span class="vp-raw-label">RAW JSON</span>
          <span class="vp-raw-hint">snapshot + duties</span>
        </summary>
        <div class="vp-raw-tools">
          <button class="vp-tool-btn" onClick=${() => copyJSON({ v, duties })}>Copy</button>
          <button class="vp-tool-btn" onClick=${() => downloadJSON({ v, duties }, `validator_${v.validator_index}.json`)}>Download</button>
        </div>
        <pre class="vp-raw-json">${JSON.stringify({ snapshot: v, duties }, null, 2)}</pre>
      </details>

    </div>`;
}

// ============================================================================
// EPOCH VIEW
// ============================================================================
function EpochView({ epoch, tip, onOpenSlot, onOpenEpoch }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const clock = useSlotHeartbeat(tip);

  useEffect(() => {
    setData(null); setErr(null);
    api(`/api/epoch/${epoch}`).then(setData).catch((e) => setErr(e.message));
  }, [epoch]);

  if (err) return html`<div class="scene">Error: ${err}</div>`;
  if (!data || !tip) return html`<div class="scene"><span class="spinner"></span> opening epoch ${epoch}…</div>`;

  const now = Date.now() / 1000;
  const slotTs = (slot) => tip.genesis_time + slot * tip.seconds_per_slot;

  // Geometry for the dial
  const R = 40, CX = 50, CY = 50;
  const slotMeta = data.slots.map((s, i) => {
    const a = -Math.PI / 2 + (i / 32) * Math.PI * 2;
    const x = CX + R * Math.cos(a);
    const y = CY + R * Math.sin(a);
    const ts = slotTs(s.slot);
    const isPast = ts + tip.seconds_per_slot <= now;
    const isCurrent = s.slot === clock.slot;
    return { ...s, x, y, ts, isPast, isCurrent };
  });

  // Live progress arc
  const inThisEpoch = data.first_slot <= (clock.slot || 0) && (clock.slot || 0) <= data.last_slot;
  const elapsed = inThisEpoch
    ? (clock.slot - data.first_slot) + clock.progress
    : (clock.slot > data.last_slot ? 32 : 0);
  const pct = Math.min(1, Math.max(0, elapsed / 32));
  const C = 2 * Math.PI * R;
  const dash = `${C * pct} ${C}`;

  // Status / metadata
  const headEpoch = tip.head_epoch ?? Math.floor((clock.slot || 0) / 32);
  const finalizedEpoch = tip.finalized_epoch ?? data.finality_envelope?.finalized_checkpoint_epoch;
  let status, statusKindCls;
  if (epoch > headEpoch)            { status = "upcoming";  statusKindCls = "pending"; }
  else if (epoch === headEpoch)     { status = "live";      statusKindCls = "active"; }
  else if (finalizedEpoch != null && epoch <= finalizedEpoch) { status = "finalized"; statusKindCls = "active"; }
  else                              { status = "justified"; statusKindCls = "exited"; }

  const startTs = slotTs(data.first_slot);
  const endTs = slotTs(data.last_slot) + tip.seconds_per_slot;
  const startWhen = new Date(startTs * 1000);
  const endWhen = new Date(endTs * 1000);
  const sameDay = startWhen.toDateString() === endWhen.toDateString();
  const fmtDateShort = (d) => d.toLocaleString(undefined, { month: "short", day: "numeric" });
  const fmtTime = (d) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  let statusSubtitle;
  if (status === "live") {
    statusSubtitle = `${Math.floor(elapsed)} of 32 slots in`;
  } else if (status === "upcoming") {
    statusSubtitle = humanIn(startTs - now);
  } else {
    statusSubtitle = humanAgo(now - endTs);
  }

  // Aggregates for the stat rail
  const uniqueProposers = new Set(
    data.slots.map((s) => s.proposer_index).filter((x) => x != null),
  ).size;
  const env = data.finality_envelope || {};

  return html`
    <div class="vp-page">
      <div class="vp-back-row">
        <button class="vp-back" onClick=${() => onOpenEpoch(headEpoch)}>← back to live</button>
        <div class="ev-nav">
          <button class="vp-back" onClick=${() => onOpenEpoch(epoch - 1)}>← epoch ${(epoch - 1).toLocaleString()}</button>
          <button class="vp-back" onClick=${() => onOpenEpoch(epoch + 1)}>epoch ${(epoch + 1).toLocaleString()} →</button>
        </div>
      </div>

      <div class="vp-head">
        <div class="vp-head-left">
          <h2 class="vp-title">Epoch <span class="vp-num">#${epoch.toLocaleString()}</span></h2>
          <p class="crowd-lead">
            An epoch is <strong>32 slots</strong> ≈ 6 min 24 s. One validator
            proposes per slot; everyone else votes in committees.
          </p>
        </div>
        <div class="vp-status-block">
          <div class="vp-sb-k">EPOCH STATUS</div>
          <div class=${"vp-sb-pill " + statusKindCls}>${status}</div>
          <div class="vp-sb-warn" style="color: var(--ink-dim); font-weight: 500;">
            ${statusSubtitle}
          </div>
        </div>
      </div>

      <div class="vp-stat-rail">
        <div class="vp-stat ink">
          <div class="cs-k">
            Slot range
            <${InfoTip}>
              <strong>Slot range.</strong> Every epoch contains exactly 32 slots
              (slot N to slot N+31). One block per slot if the proposer shows up.
            <//>
          </div>
          <div class="cs-v">${data.first_slot.toLocaleString()}<span class="cs-unit"> – ${data.last_slot.toLocaleString()}</span></div>
          <div class="cs-note">
            ${sameDay
              ? `${fmtDateShort(startWhen)} · ${fmtTime(startWhen)} → ${fmtTime(endWhen)}`
              : `${fmtDateShort(startWhen)} ${fmtTime(startWhen)} → ${fmtDateShort(endWhen)} ${fmtTime(endWhen)}`}
          </div>
        </div>
        <div class="vp-stat highlight">
          <div class="cs-k">
            Proposers
            <${InfoTip}>
              <strong>Scheduled proposers.</strong> Pseudo-randomly drawn from
              the active validator set at the start of the previous epoch. A
              single validator can be picked for more than one slot — that's why
              this number can be less than 32.
            <//>
          </div>
          <div class="cs-v">${uniqueProposers}<span class="cs-unit"> / 32</span></div>
          <div class="cs-note">
            ${uniqueProposers === 32
              ? "32 distinct validators"
              : `${32 - uniqueProposers} repeat assignment${32 - uniqueProposers === 1 ? "" : "s"}`}
          </div>
        </div>
        <div class="vp-stat accent">
          <div class="cs-k">
            Finality
            <${InfoTip}>
              <strong>Finality.</strong> Once an epoch is <em>finalized</em>, the
              entire network agrees its history is permanent — reverting it
              would cost ⅓ of all staked ETH. Justified is one step before
              finalized.
            <//>
          </div>
          <div class="cs-v">
            ${env.finalized_checkpoint_epoch != null
              ? html`#${env.finalized_checkpoint_epoch.toLocaleString()}`
              : "—"}
          </div>
          <div class="cs-note">
            ${env.current_justified_epoch != null
              ? `current finalized · justified #${env.current_justified_epoch.toLocaleString()}`
              : "finalized checkpoint"}
          </div>
        </div>
      </div>

      <div class="vp-body">

        <section class="vp-card ev-dial-card">
          <header class="vp-card-h">
            <span class="eyebrow">EPOCH DIAL</span>
          </header>
          <div class="ev-dial-wrap">
            <svg viewBox="0 0 100 100" class="ev-dial-svg">
              <defs>
                <linearGradient id="evArcGrad" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stop-color="#924fe7"/>
                  <stop offset="55%" stop-color="#a160f1"/>
                  <stop offset="100%" stop-color="#0bde9b"/>
                </linearGradient>
                <radialGradient id="evDialFace" cx="50%" cy="46%" r="62%">
                  <stop offset="0%" stop-color="#ffffff" stop-opacity="0.95"/>
                  <stop offset="65%" stop-color="#f5f4fa" stop-opacity="0.55"/>
                  <stop offset="100%" stop-color="#ecddff" stop-opacity="0"/>
                </radialGradient>
                <filter id="evDialShadow" x="-25%" y="-25%" width="150%" height="150%">
                  <feDropShadow dx="0" dy="0.6" stdDeviation="1.8"
                                flood-color="#10151b" flood-opacity="0.10"/>
                </filter>
                <filter id="evArcGlow" x="-25%" y="-25%" width="150%" height="150%">
                  <feGaussianBlur stdDeviation="0.9" result="b"/>
                  <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
                </filter>
                <filter id="evSoftGlow" x="-50%" y="-50%" width="200%" height="200%">
                  <feGaussianBlur stdDeviation="1.2" result="b"/>
                  <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
                </filter>
              </defs>

              <!-- elevated face -->
              <circle cx=${CX} cy=${CY} r=${R + 5} fill="url(#evDialFace)"
                      filter="url(#evDialShadow)"/>

              <!-- bezel hairlines -->
              <circle cx=${CX} cy=${CY} r=${R + 2.2} fill="none"
                      stroke="#e9ebee" stroke-width="0.35"/>
              <circle cx=${CX} cy=${CY} r=${R - 2.2} fill="none"
                      stroke="#e9ebee" stroke-width="0.35"/>

              <!-- watch-style beaded chapter ring: 192 tiny beads, slot dots land on every 6th -->
              ${(() => {
                const C2 = 2 * Math.PI * R;
                const beadsPerSlot = 6;
                const seg = C2 / (32 * beadsPerSlot);
                const dot = 0.32, gap = seg - dot;
                return html`
                  <circle cx=${CX} cy=${CY} r=${R} fill="none"
                          stroke="#a2abb4" stroke-width="0.45" stroke-linecap="round"
                          stroke-dasharray=${`${dot} ${gap}`}
                          transform=${`rotate(-90 ${CX} ${CY})`}
                          opacity="0.75"/>`;
              })()}

              <!-- glowing progress arc (only when this is the live epoch) -->
              ${pct > 0 && html`
                <circle cx=${CX} cy=${CY} r=${R} fill="none"
                        stroke="url(#evArcGrad)" stroke-width="2.0" stroke-linecap="round"
                        stroke-dasharray=${dash}
                        transform=${`rotate(-90 ${CX} ${CY})`}
                        filter="url(#evArcGlow)" opacity="0.55"/>
                <circle cx=${CX} cy=${CY} r=${R} fill="none"
                        stroke="url(#evArcGrad)" stroke-width="1.5" stroke-linecap="round"
                        stroke-dasharray=${dash}
                        transform=${`rotate(-90 ${CX} ${CY})`}/>
              `}

              <!-- 32 slot dots -->
              ${slotMeta.map((d) => {
                const baseR = d.isCurrent ? 2.0 : d.isPast ? 1.4 : 1.0;
                return html`
                  <g class="ev-slot-g" onClick=${() => onOpenSlot(d.slot)}>
                    <circle cx=${d.x} cy=${d.y} r="3.4" fill="transparent"/>
                    ${d.isCurrent && html`
                      <circle cx=${d.x} cy=${d.y} r="4.4" fill="#0ad193" opacity="0.16"/>
                      <circle cx=${d.x} cy=${d.y} r="3.0" fill="#0ad193" opacity="0.28"/>
                    `}
                    ${d.isPast && html`
                      <circle cx=${d.x} cy=${d.y} r="2.0" fill="#924fe7" opacity="0.14"/>
                    `}
                    <circle cx=${d.x} cy=${d.y} r=${baseR}
                            fill=${d.isCurrent ? "#0ad193" : d.isPast ? "#924fe7" : "#ffffff"}
                            stroke=${d.isCurrent ? "#0ad193" : "#c2c9d0"}
                            stroke-width=${d.isCurrent ? "0.4" : "0.5"}
                            filter=${d.isCurrent ? "url(#evSoftGlow)" : undefined}
                            class="ev-slot-dot"/>
                    <title>slot ${d.slot} · proposer #${d.proposer_index ?? "?"}</title>
                  </g>`;
              })}
            </svg>
            <div class="ev-dial-center">
              <div class="ev-dial-num">${Math.floor(elapsed)}<span class="ev-dial-of"> / 32</span></div>
              <div class="ev-dial-lbl">${status === "upcoming" ? "queued" : status === "live" ? "slot in flight" : "slots completed"}</div>
            </div>
          </div>
          <div class="ev-legend">
            <span class="ev-lg"><span class="ev-lg-dot live"></span> live</span>
            <span class="ev-lg"><span class="ev-lg-dot past"></span> past</span>
            <span class="ev-lg"><span class="ev-lg-dot future"></span> upcoming</span>
          </div>
        </section>

        <section class="vp-card">
          <header class="vp-card-h">
            <span class="eyebrow">SLOTS &amp; PROPOSERS</span>
          </header>
          <div class="ev-slot-list">
            ${slotMeta.map((d, i) => {
              const ago = now - d.ts;
              const future = !d.isPast && !d.isCurrent;
              const cls = "ev-slot-row " + (d.isCurrent ? "current " : "") + (future ? "future " : "past ");
              return html`
                <div class=${cls}
                     onClick=${() => !future && onOpenSlot(d.slot)}>
                  <div class="ev-slot-idx">${i.toString().padStart(2, "0")}</div>
                  <div class="ev-slot-meta">
                    <div class="ev-slot-n">slot ${d.slot.toLocaleString()}</div>
                    <div class="ev-slot-prop">
                      proposer <span class="mono">#${d.proposer_index?.toLocaleString?.() ?? "?"}</span>
                    </div>
                  </div>
                  <div class="ev-slot-when">
                    ${d.isCurrent
                      ? html`<span class="ev-pill live">LIVE</span>`
                      : future
                        ? html`<span class="ev-pill future">${humanIn(-ago)}</span>`
                        : html`<span class="ev-pill past">${humanAgo(ago)}</span>`}
                  </div>
                </div>`;
            })}
          </div>
        </section>

      </div>

      <details class="vp-raw">
        <summary>
          <span class="vp-raw-label">RAW JSON</span>
          <span class="vp-raw-hint">epoch + slots + finality envelope</span>
        </summary>
        <div class="vp-raw-tools">
          <button class="vp-tool-btn" onClick=${() => copyJSON(data)}>Copy</button>
          <button class="vp-tool-btn" onClick=${() => downloadJSON(data, `epoch_${epoch}.json`)}>Download</button>
        </div>
        <pre class="vp-raw-json">${JSON.stringify(data, null, 2)}</pre>
      </details>
    </div>`;
}

// ============================================================================
// SLOT VIEW
// ============================================================================
function SlotView({ slot, tip, onOpenValidator, onOpenEpoch, onOpenBlock }) {
  const [block, setBlock] = useState(null);
  const [rewards, setRewards] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    setBlock(null); setRewards(null); setErr(null);
    api(`/api/block/${slot}`).then(setBlock).catch((e) => setErr(e.message));
    api(`/api/rewards/${slot}`).then(setRewards).catch(() => {});
  }, [slot]);

  if (err) return html`<div class="scene">Error: ${err}</div>`;
  if (!block) return html`<div class="scene"><span class="spinner"></span> opening slot ${slot.toLocaleString()}…</div>`;

  const epoch = Math.floor(slot / 32);
  const ts = tip?.genesis_time ? tip.genesis_time + slot * (tip.seconds_per_slot || 12) : null;
  const when = ts ? new Date(ts * 1000) : null;

  // ----- MISSED SLOT (proposer no-show) -----
  if (block.missed) return html`
    <div class="vp-page">
      <div class="vp-back-row">
        <button class="vp-back" onClick=${() => onOpenEpoch(epoch)}>← back to epoch ${epoch.toLocaleString()}</button>
      </div>
      <div class="vp-head">
        <div class="vp-head-left">
          <h2 class="vp-title">Slot <span class="vp-num">#${slot.toLocaleString()}</span></h2>
          <p class="crowd-lead">
            A slot is <strong>12 seconds</strong>. One block, one proposer,
            thousands of attesters, one fee recipient.
          </p>
        </div>
        <div class="vp-status-block">
          <div class="vp-sb-k">SLOT STATUS</div>
          <div class="vp-sb-pill exited">missed</div>
          <div class="vp-sb-warn" style="color: var(--ink-dim); font-weight: 500;">no block produced</div>
        </div>
      </div>
      <div class="vp-card" style="border-color: var(--line); padding: 28px 32px;">
        <div class="vp-duty-role" style="margin-bottom: 8px;">The proposer didn't show up.</div>
        <p class="vp-duty-body">
          They had 12 seconds to produce a block and didn't. Maybe their node was
          offline, maybe they missed their slot for another reason. Attestation
          votes still happen — they'll just be included in the next block.
        </p>
        <p class="vp-duty-body muted" style="margin-top: 10px;">${when && when.toLocaleString()}</p>
      </div>
    </div>`;

  // ----- NORMAL SLOT -----
  const proposer = block.proposer || {};
  const exec = block.execution || {};
  const consensusEth = rewards?.proposer_consensus_reward
    ? gweiToEth(rewards.proposer_consensus_reward.total_gwei) : null;
  const tipsEth = rewards?.execution_layer_rewards?.priority_fees_eth || null;
  const mev = rewards?.execution_layer_rewards?.mev_builder_payment || null;
  const proposerTotalEth = (() => {
    let n = 0;
    if (consensusEth) n += Number(consensusEth);
    if (tipsEth) n += Number(tipsEth);
    if (mev?.value_eth) n += Number(mev.value_eth);
    return n > 0 ? n.toFixed(6) : null;
  })();

  return html`
    <div class="vp-page">

      <div class="vp-back-row">
        <button class="vp-back" onClick=${() => onOpenEpoch(epoch)}>← back to epoch ${epoch.toLocaleString()}</button>
      </div>

      <div class="vp-head">
        <div class="vp-head-left">
          <h2 class="vp-title">Slot <span class="vp-num">#${slot.toLocaleString()}</span></h2>
          <p class="crowd-lead">
            A slot is <strong>12 seconds</strong>. One block, one proposer,
            thousands of attesters, one fee recipient.
          </p>
        </div>
        <div class="vp-status-block">
          <div class="vp-sb-k">PROPOSED</div>
          <div class="vp-sb-pill active">${ts ? humanAgo(Date.now() / 1000 - ts) : "now"}</div>
          <div class="vp-sb-warn" style="color: var(--ink-dim); font-weight: 500;">
            ${when && when.toLocaleString()}
          </div>
          ${onOpenBlock && html`
            <button class="vp-open-block" onClick=${() => onOpenBlock(slot)}>
              <span>Open the block</span>
              <span class="vp-open-arrow">→</span>
            </button>`}
        </div>
      </div>

      <div class="vp-stat-rail">
        <div class="vp-stat ink">
          <div class="cs-k">
            EL block
            <${InfoTip}>
              <strong>Execution-layer block.</strong> Each consensus slot wraps
              one execution block — this is the EL block number this proposer
              published, with all the user transactions inside.
            <//>
          </div>
          <div class="cs-v">#${exec.block_number?.toLocaleString?.() || "—"}</div>
          <div class="cs-note">${exec.transactions_count?.toLocaleString?.() || 0} transactions</div>
        </div>
        <div class="vp-stat highlight">
          <div class="cs-k">
            Proposer reward
            <${InfoTip}>
              <strong>Proposer reward.</strong> Sum of the consensus-layer block
              reward (paid for including attestations and the sync aggregate)
              plus the execution-layer priority fees and any MEV builder payout
              this proposer captured.
            <//>
          </div>
          <div class="cs-v">${proposerTotalEth ?? (rewards ? "0" : "…")}<span class="cs-unit"> ETH</span></div>
          <div class="cs-note">${
            consensusEth || tipsEth || mev
              ? [
                  consensusEth ? `${consensusEth} consensus` : null,
                  tipsEth ? `${tipsEth} tips` : null,
                  mev ? `${mev.value_eth} MEV` : null,
                ].filter(Boolean).join(" · ")
              : (rewards ? "no payout breakdown" : "computing…")
          }</div>
        </div>
        <div class="vp-stat accent">
          <div class="cs-k">
            Operations
            <${InfoTip}>
              <strong>Operations.</strong> Beacon-chain operations included in
              this block — attestation aggregations, slashings, voluntary exits,
              and BLS-to-execution withdrawal credential changes. Each one
              earns the proposer a small reward.
            <//>
          </div>
          <div class="cs-v">${block.operations?.attestations ?? 0}</div>
          <div class="cs-note">attestation aggregations</div>
        </div>
      </div>

      <div class="vp-body">

        <section class="vp-card">
          <header class="vp-card-h">
            <span class="eyebrow">WHO'S INVOLVED</span>
          </header>
          <div class="vp-duties">

            <article class="vp-duty"
                     onClick=${() => proposer.validator_index != null && onOpenValidator(String(proposer.validator_index))}
                     style=${proposer.validator_index != null ? "cursor: pointer;" : ""}>
              <div class="vp-duty-head">
                <img class="vp-duty-icon" src=${ICON.proposer} alt=""/>
                <div>
                  <div class="vp-duty-role">
                    Proposer
                    <${InfoTip}>
                      <strong>The proposer</strong> is the one validator chosen
                      for this slot. It builds the block (or accepts one from a
                      MEV-Boost relay), signs it, and broadcasts it to the
                      network.
                    <//>
                  </div>
                  <div class="vp-duty-sub">
                    #${proposer.validator_index ?? "—"}
                    ${proposer.validator_index != null ? html` · click to open profile →` : ""}
                  </div>
                </div>
              </div>
              <p class="vp-duty-body">
                Built and signed this block.
                <${InfoTip}>
                  <strong>Two streams of pay.</strong>
                  <br/>The <strong>consensus reward</strong> is credited to the
                  validator's beacon balance and paid out later to its
                  withdrawal address.
                  <br/><br/>The <strong>priority fees + MEV</strong> land
                  instantly in the EL fee-recipient address the proposer
                  configured.
                <//>
              </p>
              ${consensusEth && html`
                <div class="vp-reward-row">
                  <span class="vp-reward-k">
                    CL reward
                    <${InfoTip}>
                      <strong>Goes to the validator's beacon balance.</strong>
                      Released to the validator's <em>withdrawal address</em>
                      via the automated withdrawal queue (every few days).
                      This wallet is fixed at deposit time.
                    <//>
                  </span>
                  <span class="vp-reward-v">+ ${consensusEth} ETH → validator</span>
                </div>`}
              ${tipsEth && html`
                <div class="vp-reward-row">
                  <span class="vp-reward-k">
                    priority fees
                    <${InfoTip}>
                      <strong>Goes to the fee-recipient address</strong>
                      (see the right-hand card), <em>not</em> to the validator's
                      beacon balance. Set by the node operator's config and
                      can be any wallet — often a pool's smart contract.
                    <//>
                  </span>
                  <span class="vp-reward-v">+ ${tipsEth} ETH → fee recipient</span>
                </div>`}
              ${mev && html`
                <div class="vp-reward-row mev">
                  <span class="vp-reward-k">
                    MEV builder payout
                    <${InfoTip}>
                      <strong>Also goes to the fee-recipient address.</strong>
                      A builder paid the proposer this much (via MEV-Boost) for
                      the right to build the block. Lands in the same EL wallet
                      as the priority fees.
                    <//>
                  </span>
                  <span class="vp-reward-v">+ ${mev.value_eth} ETH → fee recipient</span>
                </div>`}
            </article>

            <article class="vp-duty">
              <div class="vp-duty-head">
                <img class="vp-duty-icon" src=${ICON.attester} alt=""/>
                <div>
                  <div class="vp-duty-role">
                    Attesters
                    <${InfoTip}>
                      <strong>Attesters.</strong> The thousands of validators
                      assigned to vote during this slot. Each signs an
                      attestation pointing to what they consider the head of the
                      chain. The proposer aggregates them into the block.
                    <//>
                  </div>
                  <div class="vp-duty-sub">${block.operations?.attestations ?? 0} aggregations included</div>
                </div>
              </div>
              <p class="vp-duty-body">
                Committees of validators who voted on head/source/target.
                They get paid at the end of the epoch if their votes are correct
                and timely.
              </p>
            </article>

            <article class="vp-duty">
              <div class="vp-duty-head">
                <img class="vp-duty-icon" src=${ICON.committee} alt=""/>
                <div>
                  <div class="vp-duty-role">
                    Sync committee
                    <${InfoTip}>
                      <strong>Sync committee.</strong> A rotating group of 512
                      validators that signs every slot for ~27 hours. Their
                      aggregate signature is what light clients use to follow
                      the chain.
                    <//>
                  </div>
                  <div class="vp-duty-sub">~512 signers, rotates every 256 epochs</div>
                </div>
              </div>
              <p class="vp-duty-body">
                Steady per-slot reward while in the committee.
              </p>
              ${rewards?.sync_committee?.total_eth && html`
                <div class="vp-reward-row">
                  <span class="vp-reward-k">total this slot</span>
                  <span class="vp-reward-v">+ ${rewards.sync_committee.total_eth} ETH</span>
                </div>`}
            </article>

            <article class="vp-duty">
              <div class="vp-duty-head">
                <img class="vp-duty-icon" src=${ICON.staker} alt=""/>
                <div>
                  <div class="vp-duty-role">
                    Stakers
                    <${InfoTip}>
                      <strong>Stakers.</strong> The owners of the 32 ETH backing
                      each validator. Could be a solo staker running their own
                      hardware, or a pool like Lido, Rocket Pool, or Coinbase.
                      Rewards flow back to them through validator balance growth.
                    <//>
                  </div>
                  <div class="vp-duty-sub">fund the show</div>
                </div>
              </div>
              <p class="vp-duty-body">
                Every validator = 32 ETH from a staker — solo or pooled. Rewards
                flow back through the validator's balance.
              </p>
            </article>

          </div>
        </section>

        <section class="vp-card">
          <header class="vp-card-h">
            <span class="eyebrow">WHERE THE MONEY GOES</span>
          </header>

          <p class="vp-duty-body" style="margin: 0 0 14px;">
            Two wallets, two ledgers.
            <${InfoTip}>
              <strong>Consensus reward</strong>
              ${consensusEth ? html` (${consensusEth} ETH)` : ""} is credited
              to the validator's beacon balance and trickles out to its
              <strong>withdrawal address</strong> on the EL.
              <br/><br/>
              <strong>Priority fees + MEV</strong> are paid instantly into the
              <strong>fee-recipient address</strong> the proposer configured.
            <//>
          </p>

          <article class="vp-duty" style="margin-bottom: 14px;">
            <div class="vp-duty-head">
              <img class="vp-duty-icon" src=${ICON.fee} alt=""/>
              <div>
                <div class="vp-duty-role">
                  Fee recipient (EL wallet)
                  <${InfoTip}>
                    <strong>Fee recipient.</strong> Execution-layer address
                    set by the proposer's block-building software. Receives
                    priority fees and any MEV builder payout, instantly,
                    inside this block. <em>Does not</em> receive the
                    consensus-layer proposer reward — that goes to the
                    validator's withdrawal address via the beacon withdrawal
                    queue.
                  <//>
                </div>
                <div class="vp-duty-sub mono">${exec.fee_recipient || "—"}</div>
              </div>
            </div>
            ${tipsEth && html`
              <div class="vp-reward-row">
                <span class="vp-reward-k">priority fees</span>
                <span class="vp-reward-v">+ ${tipsEth} ETH</span>
              </div>`}
            ${mev && html`
              <div class="vp-reward-row mev">
                <span class="vp-reward-k">MEV builder payout</span>
                <span class="vp-reward-v">+ ${mev.value_eth} ETH</span>
              </div>`}
            ${!tipsEth && !mev && html`
              <div class="vp-reward-row">
                <span class="vp-reward-k">no EL rewards this block</span>
                <span class="vp-reward-v">—</span>
              </div>`}
          </article>

          <article class="vp-duty" style="margin-bottom: 14px;">
            <div class="vp-duty-head">
              <img class="vp-duty-icon" src=${ICON.staker} alt=""/>
              <div>
                <div class="vp-duty-role">
                  Validator withdrawal address (CL → EL)
                  <${InfoTip}>
                    <strong>Withdrawal address.</strong> Hard-coded into the
                    validator at deposit time. Receives the consensus-layer
                    proposer reward, attestation rewards, sync-committee
                    rewards, and the original 32 ETH stake at exit — all
                    automatically, on a few-day cadence via the withdrawal
                    queue. Cannot be changed without exiting the validator.
                  <//>
                </div>
                <div class="vp-duty-sub">
                  not exposed in this block — see the validator's profile
                </div>
              </div>
            </div>
            ${consensusEth && html`
              <div class="vp-reward-row">
                <span class="vp-reward-k">CL reward (queued)</span>
                <span class="vp-reward-v">+ ${consensusEth} ETH</span>
              </div>`}
          </article>

          <dl class="vp-dl">
            <dt>Beacon root</dt>
            <dd class="mono break">${block.beacon.block_root || "—"}</dd>
            <dt>Parent root</dt>
            <dd class="mono break">${block.beacon.parent_root || "—"}</dd>
            <dt>State root</dt>
            <dd class="mono break">${block.beacon.state_root || "—"}</dd>
            <dt>Gas used</dt>
            <dd class="mono">${exec.gas_used ? Number(exec.gas_used).toLocaleString() : "—"} / ${exec.gas_limit ? Number(exec.gas_limit).toLocaleString() : "—"}</dd>
            <dt>Base fee</dt>
            <dd class="mono">${exec.base_fee_per_gas ? (Number(exec.base_fee_per_gas) / 1e9).toFixed(3) + " gwei" : "—"}</dd>
          </dl>
        </section>

      </div>

      <details class="vp-raw">
        <summary>
          <span class="vp-raw-label">RAW JSON</span>
          <span class="vp-raw-hint">block + rewards</span>
        </summary>
        <div class="vp-raw-tools">
          <button class="vp-tool-btn" onClick=${() => copyJSON({ block, rewards })}>Copy</button>
          <button class="vp-tool-btn" onClick=${() => downloadJSON({ block, rewards }, `slot_${slot}.json`)}>Download</button>
        </div>
        <pre class="vp-raw-json">${JSON.stringify({ block, rewards }, null, 2)}</pre>
      </details>

    </div>`;
}

// ============================================================================
// BLOCK VIEW — "The Block Wheel"
//
// A round, radial composition (deliberately distinct from the epoch dial,
// which is a *clock*). The wheel here is a *core* — the beacon block root
// at the center, with four orbits radiating outward by concern:
//
//                  CONSENSUS                IDENTITY
//                attestations              proposer
//             sync committee bits          graffiti
//                  ↓                          ↓
//                       ┌─────────────┐
//                       │  block_root │
//                       └─────────────┘
//                  ↑                          ↑
//                EXECUTION                 SETTLEMENT
//              gas / tx count            withdrawals
//             priority fees + MEV    deposits / exits / slashings
//
// Every orbit node is sized by magnitude (e.g., big sync-committee disc when
// participation is high, small when not), and connected to the core by a
// dotted thread. Hover any node for a detail card; click jumps to the
// relevant page (proposer profile, slot view, etc.).
//
// Below the wheel: editorial sections that settle each duty into prose with
// numbers — "Attestations settled", "Sync committee", "Withdrawals",
// "Other operations" — same hairline-card style as the rest of the app.
// ============================================================================
function BlockWheel({ block, rewards, onOpenValidator, onOpenSlot }) {
  // -------------------------------------------------------------------------
  // Layout philosophy (v3 — uniform discs + mouse-tracking focus card)
  //
  // Design goals from user feedback:
  //   1. All balls are the SAME SIZE — no magnitude-to-radius scaling.
  //      Magnitude is communicated by the number inside the disc, nothing
  //      else. Consistent visual weight makes the wheel feel standardised.
  //   2. Text inside the disc auto-fits — we compute a font size from the
  //      number's character count so "#494712" never overflows its circle.
  //   3. A single FOCUS CARD follows the mouse cursor, inside the wheel.
  //      Instead of hover-scale + detached tooltip (which felt chaotic),
  //      the card floats next to the cursor, populated with the info of
  //      whichever disc the cursor is nearest to. A thin leader line
  //      connects cursor → disc → card, so the "round ball to follow
  //      mouse movement" intent is always readable.
  // -------------------------------------------------------------------------
  // Composition is laid out in a 120×120 viewBox instead of 100×100 so the
  // balls can be bigger and the composition has air to breathe without
  // being cropped. The core + balls + glow halos stay well within 120.
  const CX = 60, CY = 60;
  const ORBIT = 42;                // pushes the balls outward for editorial spacing
  const DISC_R = 10.5;             // uniform radius — big, confident orbs
  const INNER_FIT = DISC_R * 1.6;  // horizontal budget for the number inside

  const svgRef = useRef(null);
  const [pointer, setPointer] = useState(null); // {x, y} in SVG coords, or null
  const [activeKey, setActiveKey] = useState(null);

  // --- PHYSICS SIMULATION ----------------------------------------------------
  // Each ball has a home anchor (the clock position) plus a live offset
  // {dx,dy} and velocity {vx,vy}. Forces each frame:
  //
  //   - Non-active balls spring back to home, with gentle mouse REPULSION
  //     so they scoot aside as the cursor approaches (making room for the
  //     user to hover any ball they want).
  //   - The ACTIVE ball (nearest to the cursor, within a threshold) gets
  //     its spring target replaced by the POINTER POSITION, so it follows
  //     the cursor smoothly. When the cursor moves close enough to another
  //     ball, activeKey changes, the old ball releases and springs home,
  //     the new ball picks up the pointer — so sweeping the mouse lets
  //     you fluidly hand off between balls.
  //   - Tiny time-based wobble keeps everything alive even at rest.
  //
  // All this runs imperatively via refs — React doesn't re-render per
  // frame. React does re-render when activeKey/pointer changes (for the
  // tooltip card), which is fine.
  const simRef = useRef(null);
  if (!simRef.current) {
    simRef.current = Array.from({ length: 7 }, () => ({ dx: 0, dy: 0, vx: 0, vy: 0 }));
  }
  const pointerRef = useRef(null);         // live pointer, updated every mouse move
  const discRefs = useRef([]);             // <g> per disc (the ball group)
  const captionRefs = useRef([]);          // <text> per caption
  const activeIdxRef = useRef(-1);
  // repopulate ref arrays each render
  discRefs.current = [];
  captionRefs.current = [];

  const exec = block.execution || {};
  const sync = block.sync_aggregate;
  const att  = block.attestations_summary || {};
  const ops  = block.operations || {};
  const tipsEth = rewards?.execution_layer_rewards?.priority_fees_eth || null;
  const mev = rewards?.execution_layer_rewards?.mev_builder_payment || null;

  const totalOpsCount =
    (ops.proposer_slashings_count || 0) +
    (ops.attester_slashings_count || 0) +
    (ops.voluntary_exits_count || 0) +
    (ops.bls_to_execution_changes_count || 0) +
    (ops.deposits_count || 0);

  // Seven concepts, each at its own clock position. Uniform radius. The
  // number inside will be auto-fit below.
  const nodes = [
    {
      key: "proposer", clockDeg: 0, tone: "highlight",
      big: `#${block.proposer?.validator_index ?? "—"}`,
      label: "proposer",
      title: `Proposer #${block.proposer?.validator_index ?? "—"}`,
      lines: [
        "The validator chosen to build this block.",
        block.proposer?.status ? `status: ${block.proposer.status}` : null,
        block.beacon?.graffiti_text ? `graffiti: "${block.beacon.graffiti_text}"` : null,
        "click to open profile →",
      ].filter(Boolean),
      onClick: () => block.proposer?.validator_index != null &&
        onOpenValidator(String(block.proposer.validator_index)),
    },
    {
      key: "execution", clockDeg: 52, tone: "ink",
      big: compactNum(exec.transactions_count ?? 0),
      label: "transactions",
      title: `EL block #${exec.block_number?.toLocaleString?.() || "—"}`,
      lines: [
        `${(exec.transactions_count ?? 0).toLocaleString()} user transactions`,
        `${exec.gas_used ? Number(exec.gas_used).toLocaleString() : "—"} gas used`,
        exec.base_fee_per_gas ? `base fee ${(Number(exec.base_fee_per_gas)/1e9).toFixed(2)} gwei` : null,
      ].filter(Boolean),
    },
    {
      key: "fees", clockDeg: 128, tone: "accent",
      big: tipsEth ? Number(tipsEth).toFixed(3) : "…",
      label: "ETH in tips",
      title: "Priority fees + MEV",
      lines: [
        tipsEth ? `${tipsEth} ETH priority fees (to fee recipient)` : "tips computing…",
        mev ? `${mev.value_eth} ETH builder payout` : "no builder payment detected",
        exec.fee_recipient ? `→ ${exec.fee_recipient.slice(0, 10)}…` : null,
      ].filter(Boolean),
    },
    {
      key: "withdrawals", clockDeg: 180, tone: "ink",
      big: `${block.withdrawals_count ?? 0}`,
      label: "withdrawals",
      title: "Withdrawals",
      lines: [
        `${(block.withdrawals_count ?? 0).toLocaleString()} validator withdrawals`,
        "auto-paid to withdrawal addresses on the EL",
      ],
    },
    {
      key: "ops", clockDeg: 232, tone: "muted",
      big: `${totalOpsCount}`,
      label: "other ops",
      title: "Other operations",
      lines: [
        `${ops.proposer_slashings_count || 0} proposer slashings`,
        `${ops.attester_slashings_count || 0} attester slashings`,
        `${ops.voluntary_exits_count || 0} exits · ${ops.bls_to_execution_changes_count || 0} BLS changes`,
        `${ops.deposits_count || 0} deposits`,
      ],
    },
    {
      key: "sync", clockDeg: 308, tone: "accent",
      big: sync ? `${sync.signers}` : "—",
      label: "sync / 512",
      title: "Sync committee",
      lines: sync ? [
        `${sync.signers}/512 signed (${sync.participation_pct}%)`,
        "voted on the head of the chain",
      ] : ["no sync aggregate"],
    },
    {
      key: "consensus", clockDeg: 332, tone: "ink",
      big: compactNum(att.total_signers ?? 0),
      label: "attesters",
      title: "Attestation aggregations",
      lines: [
        `${(att.aggregation_count ?? 0).toLocaleString()} aggregations`,
        `${(att.total_signers ?? 0).toLocaleString()} signers across ${att.distinct_target_slots ?? 0} target slots`,
      ],
    },
  ];

  // Auto-fit text inside the uniform disc.
  // Monospace at 1.0 font-size renders ≈ 0.6 svg-units wide per char.
  // Font size for a number = min(3.6, INNER_FIT / (chars * 0.6)).
  // This keeps "#494712" (7 chars) shrunk, but "512" (3 chars) bold.
  const fitFont = (text) => {
    const chars = String(text ?? "").length || 1;
    return Math.min(4.6, (INNER_FIT - 0.6) / (chars * 0.6));
  };

  // Convert clock -> svg coords. These are HOME positions; the live
  // on-screen position = (home + simRef offset).
  for (const n of nodes) {
    const rad = (n.clockDeg - 90) * Math.PI / 180;
    n.x = CX + ORBIT * Math.cos(rad);
    n.y = CY + ORBIT * Math.sin(rad);
    n.outX = Math.cos(rad);
    n.outY = Math.sin(rad);
    n.captionX = n.x + n.outX * (DISC_R + 4.0);
    n.captionY = n.y + n.outY * (DISC_R + 4.0) + 0.8;
    n.captionAnchor = n.outX > 0.3 ? "start" : n.outX < -0.3 ? "end" : "middle";
    n.fontSize = fitFont(n.big);
  }

  // Physics tick. Runs imperatively via requestAnimationFrame; reads the
  // latest pointer from `pointerRef`, mutates `simRef` offsets in place,
  // writes transforms to DOM. Re-renders React only when the active
  // ball changes (which is rare, once per "handoff").
  useEffect(() => {
    const K_HOME   = 55;   // spring strength toward home
    const K_FOLLOW = 90;   // spring strength toward pointer (active ball)
    const DAMP     = 13;   // near-critical damping → smooth, no wobble
    const PUSH_R   = DISC_R * 2.6;  // cursor repulsion radius
    const PUSH_F   = 180;  // cursor repulsion force
    const WOBBLE   = 0.8;  // ambient wobble force magnitude
    const HANDOFF_R = DISC_R * 1.6; // distance at which cursor grabs a ball

    let raf;
    let last = performance.now();
    const tick = (now) => {
      const dt = Math.min(0.033, (now - last) / 1000);
      last = now;
      const pt = pointerRef.current;
      const t = now * 0.001;

      // 1) Determine which ball should be active (nearest to pointer in
      //    its CURRENT on-screen position, within HANDOFF_R).
      let newActive = -1;
      if (pt) {
        let bestD = Infinity;
        for (let i = 0; i < nodes.length; i++) {
          const s = simRef.current[i];
          const px = nodes[i].x + s.dx;
          const py = nodes[i].y + s.dy;
          const d = Math.hypot(pt.x - px, pt.y - py);
          if (d < bestD) { bestD = d; newActive = i; }
        }
        if (bestD > HANDOFF_R) newActive = -1;
      }
      if (newActive !== activeIdxRef.current) {
        activeIdxRef.current = newActive;
        setActiveKey(newActive >= 0 ? nodes[newActive].key : null);
      }

      // 2) Integrate forces for every ball.
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const s = simRef.current[i];
        const px = n.x + s.dx;
        const py = n.y + s.dy;

        let fx, fy;
        if (i === newActive && pt) {
          // Active ball: follow the pointer via strong spring.
          fx = K_FOLLOW * (pt.x - px);
          fy = K_FOLLOW * (pt.y - py);
        } else {
          // Others: spring back to home + gentle wobble.
          fx = K_HOME * (n.x - px);
          fy = K_HOME * (n.y - py);
          fx += Math.sin(t * 0.7 + i * 1.3) * WOBBLE;
          fy += Math.cos(t * 0.55 + i * 2.1) * WOBBLE;

          // Non-active balls repel from the cursor so they scoot out of
          // the way as the mouse sweeps past, letting the user reach any
          // ball without one blocking another.
          if (pt) {
            const dx = px - pt.x, dy = py - pt.y;
            const d = Math.hypot(dx, dy) || 0.0001;
            if (d < PUSH_R) {
              const strength = (PUSH_R - d) / PUSH_R; // 0..1
              fx += (dx / d) * PUSH_F * strength;
              fy += (dy / d) * PUSH_F * strength;
            }
          }
        }

        // damping
        fx -= DAMP * s.vx;
        fy -= DAMP * s.vy;

        // integrate
        s.vx += fx * dt;
        s.vy += fy * dt;
        s.dx += s.vx * dt;
        s.dy += s.vy * dt;

        // clamp — never let a ball wander too far from home, keeps the
        // composition readable even with extreme pointer motion.
        const maxOff = DISC_R * 2.2;
        const off = Math.hypot(s.dx, s.dy);
        if (off > maxOff) {
          s.dx *= maxOff / off;
          s.dy *= maxOff / off;
        }

        // apply to DOM
        const tf = `translate(${s.dx} ${s.dy})`;
        if (discRefs.current[i]) discRefs.current[i].setAttribute("transform", tf);
        if (captionRefs.current[i]) captionRefs.current[i].setAttribute("transform", tf);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The currently active node (from physics). Used for focus card + UI.
  const active = activeKey ? nodes.find((n) => n.key === activeKey) : null;
  const activeSim = active ? simRef.current[nodes.indexOf(active)] : null;
  // On-screen position of the active ball (home + sim offset).
  const activeVisual = active && activeSim ? {
    x: active.x + activeSim.dx,
    y: active.y + activeSim.dy,
    outX: active.outX,
    outY: active.outY,
  } : null;

  // Translate page mouse coords into the SVG's 120×120 space. The sim
  // reads pointerRef directly; setPointer triggers a React re-render so
  // the focus card can reposition smoothly with the cursor.
  const handleMove = (e) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 120;
    const y = ((e.clientY - rect.top) / rect.height) * 120;
    pointerRef.current = { x, y };
    setPointer({ x, y });
  };
  const handleLeave = () => {
    pointerRef.current = null;
    setPointer(null);
    // activeKey will clear on next sim tick (no pointer → no nearest ball)
  };

  // Focus card sizing. The card sizes to its content with consistent
  // padding so every tooltip — short or long — has the same breathing
  // room. Heights/widths are measured in the 120-unit svg space.
  //
  // Vertical rhythm:
  //   PAD_TOP    -> top of card ↓
  //   accent bar
  //   TITLE_BASE -> title baseline (below accent bar)
  //   TITLE_GAP  -> gap from title baseline → first line baseline
  //   LINE_GAP   -> gap between subsequent line baselines
  //   PAD_BOT    -> descender + bottom padding
  //
  // Horizontal: content width is computed from the widest of {title, lines}
  // using the monospace per-char ratio (≈ 0.62 × font-size). The card
  // gets PAD_X padding on each side, with a min/max clamp to keep the
  // composition balanced.
  const CARD = {
    PAD_X:      3.2,
    PAD_TOP:    1.4,   // gap from card top to accent bar
    ACCENT_H:   0.5,
    TITLE_BASE: 4.4,   // title baseline measured from card top
    TITLE_FONT: 2.2,
    TITLE_GAP:  3.4,   // title baseline → first body line baseline
    LINE_FONT:  1.85,
    LINE_GAP:   3.0,
    PAD_BOT:    2.6,
    MIN_W:      32,
    MAX_W:      72,
    MIN_H:      11,
    CHAR_RATIO: 0.62,
  };
  const card = (() => {
    if (!active || !activeVisual || !pointer) return null;
    const charT = CARD.TITLE_FONT * CARD.CHAR_RATIO;
    const charL = CARD.LINE_FONT * CARD.CHAR_RATIO;
    const titleW = (active.title?.length || 0) * charT;
    const linesW = active.lines.reduce(
      (m, l) => Math.max(m, (l?.length || 0) * charL), 0);
    const contentW = Math.max(titleW, linesW);
    const w = Math.max(CARD.MIN_W, Math.min(CARD.MAX_W, contentW + CARD.PAD_X * 2));
    const lineCount = active.lines.length;
    const h = Math.max(
      CARD.MIN_H,
      CARD.TITLE_BASE
        + (lineCount > 0 ? CARD.TITLE_GAP + (lineCount - 1) * CARD.LINE_GAP : 0)
        + CARD.PAD_BOT
    );
    // Lean toward pointer so the card follows the mouse
    let px = (activeVisual.x + pointer.x * 1.4) / 2.4;
    let py = (activeVisual.y + pointer.y * 1.4) / 2.4;
    const ox = activeVisual.outX * (w * 0.45);
    const oy = activeVisual.outY * (h * 0.55);
    let cx = px + ox;
    let cy = py + oy - h / 2;
    cx = Math.min(119 - w / 2 - 1, Math.max(w / 2 + 1, cx));
    cy = Math.min(119 - h - 1, Math.max(1, cy));
    return { w, h, cx, cy };
  })();

  return html`
    <div class="bw-wrap">
      <svg viewBox="0 0 120 120" class="bw-svg"
           ref=${svgRef}
           onMouseMove=${handleMove}
           onMouseLeave=${handleLeave}>
        <defs>
          <!-- Core gradient: lit from above, deepens into lavender -->
          <radialGradient id="bw-core" cx="45%" cy="35%" r="75%">
            <stop offset="0%"   stop-color="#ffffff"/>
            <stop offset="40%"  stop-color="#f7f4ff"/>
            <stop offset="100%" stop-color="#e3d8ff"/>
          </radialGradient>

          <!-- Per-tone ball gradients. Each has a highlight at top-left
               and a deeper saturation at bottom-right, simulating a lit
               sphere rather than a flat disc. -->
          <radialGradient id="bw-ball-ink" cx="32%" cy="28%" r="80%">
            <stop offset="0%"  stop-color="#ffffff"/>
            <stop offset="55%" stop-color="#f6f7fb"/>
            <stop offset="100%" stop-color="#e3e7f0"/>
          </radialGradient>
          <radialGradient id="bw-ball-highlight" cx="32%" cy="28%" r="80%">
            <stop offset="0%"  stop-color="#ffffff"/>
            <stop offset="55%" stop-color="#f3ecff"/>
            <stop offset="100%" stop-color="#cdb7ff"/>
          </radialGradient>
          <radialGradient id="bw-ball-accent" cx="32%" cy="28%" r="80%">
            <stop offset="0%"  stop-color="#ffffff"/>
            <stop offset="55%" stop-color="#e8faf1"/>
            <stop offset="100%" stop-color="#9fe8ca"/>
          </radialGradient>
          <radialGradient id="bw-ball-muted" cx="32%" cy="28%" r="80%">
            <stop offset="0%"  stop-color="#ffffff"/>
            <stop offset="60%" stop-color="#f3f4f7"/>
            <stop offset="100%" stop-color="#d6dae3"/>
          </radialGradient>

          <!-- Ambient light wash for the background of the composition -->
          <radialGradient id="bw-ambient" cx="50%" cy="50%" r="65%">
            <stop offset="0%"   stop-color="rgba(184,164,255,0.10)"/>
            <stop offset="70%"  stop-color="rgba(184,164,255,0.02)"/>
            <stop offset="100%" stop-color="rgba(184,164,255,0)"/>
          </radialGradient>

          <!-- Soft deep shadow beneath each ball, giving the sense that
               they're floating a few millimetres above the page. -->
          <filter id="bw-ballshadow" x="-60%" y="-60%" width="220%" height="220%">
            <feDropShadow dx="0" dy="1.6" stdDeviation="2.4"
                          flood-color="#4b3a85" flood-opacity="0.20"/>
            <feDropShadow dx="0" dy="0.4" stdDeviation="0.8"
                          flood-color="#1a1430" flood-opacity="0.12"/>
          </filter>
          <filter id="bw-coreshadow" x="-60%" y="-60%" width="220%" height="220%">
            <feDropShadow dx="0" dy="2.2" stdDeviation="3.6"
                          flood-color="#4b3a85" flood-opacity="0.26"/>
            <feDropShadow dx="0" dy="0.6" stdDeviation="1.0"
                          flood-color="#1a1430" flood-opacity="0.14"/>
          </filter>
          <filter id="bw-coreglow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="0.6" result="b"/>
            <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
          </filter>
          <!-- Soft shadow for the focus card + pill surfaces -->
          <filter id="bw-softshadow" x="-50%" y="-50%" width="200%" height="200%">
            <feDropShadow dx="0" dy="1.0" stdDeviation="2.0"
                          flood-color="#3a4350" flood-opacity="0.18"/>
          </filter>
        </defs>

        <!-- Ambient wash at the center, fades to transparent. Replaces
             the old hard orbit ring and tick marks. -->
        <circle cx=${CX} cy=${CY} r="58" fill="url(#bw-ambient)"/>

        <!-- Core: beacon block identity. Bigger, with premium shadow. -->
        <circle cx=${CX} cy=${CY} r="17" fill="url(#bw-core)"
                filter="url(#bw-coreshadow)"/>
        <circle cx=${CX} cy=${CY} r="17" fill="none"
                stroke="rgba(184,164,255,0.5)" stroke-width="0.25"/>
        <!-- inner ring for a hint of glass -->
        <circle cx=${CX} cy=${CY} r="15.4" fill="none"
                stroke="rgba(255,255,255,0.9)" stroke-width="0.35"/>

        <text x=${CX} y=${CY - 5.0} text-anchor="middle"
              font-family="Geist Mono, JetBrains Mono, monospace"
              font-size="1.9" fill="#7a6bc2" letter-spacing="0.28em" font-weight="600">
          BEACON BLOCK
        </text>
        <text x=${CX} y=${CY + 0.4} text-anchor="middle"
              font-family="Geist Mono, JetBrains Mono, monospace"
              font-size="3.6" fill="#10151b" font-weight="700"
              letter-spacing="-0.01em">
          #${block.slot?.toLocaleString?.() || "—"}
        </text>
        <text x=${CX} y=${CY + 4.8} text-anchor="middle"
              font-family="Geist Mono, JetBrains Mono, monospace"
              font-size="1.6" fill="#8c96a0" letter-spacing="0.05em">
          ${block.beacon?.block_root ? block.beacon.block_root.slice(0, 6) + "…" + block.beacon.block_root.slice(-4) : "no root"}
        </text>

        <!-- captions: translate with their ball; refs set each frame. -->
        ${nodes.map((n, i) => html`
          <text
            ref=${(el) => { captionRefs.current[i] = el; }}
            x=${n.captionX} y=${n.captionY}
            text-anchor=${n.captionAnchor}
            class=${"bw-caption" + (active?.key === n.key ? " bw-caption-active" : "")}
            font-family="Geist Mono, JetBrains Mono, monospace"
            font-size="2.2" fill=${active?.key === n.key ? "#10151b" : "#6a7280"}
            letter-spacing="0.14em" style="pointer-events:none">${n.label}</text>`)}

        <!-- balls: big, gradient-lit orbs with soft drop shadow -->
        ${nodes.map((n, i) => {
          const r = DISC_R;
          const fSize = n.fontSize;
          const isActive = active?.key === n.key;
          const fillId = `url(#bw-ball-${n.tone === "ink" ? "ink"
            : n.tone === "highlight" ? "highlight"
            : n.tone === "accent" ? "accent" : "muted"})`;
          return html`
            <g
              ref=${(el) => { discRefs.current[i] = el; }}
              class=${"bw-node bw-tone-" + n.tone + (n.onClick ? " bw-clickable" : "") + (isActive ? " bw-active" : "")}
              onClick=${n.onClick}>
              ${isActive && html`
                <circle cx=${n.x} cy=${n.y} r=${r + 5.5} class="bw-glow"/>
                <circle cx=${n.x} cy=${n.y} r=${r + 3.4} class="bw-glow" opacity="0.5"/>
              `}
              <circle cx=${n.x} cy=${n.y} r=${r + 1.2} class="bw-halo"/>
              <circle cx=${n.x} cy=${n.y} r=${r} fill=${fillId}
                      filter="url(#bw-ballshadow)"/>
              <circle cx=${n.x} cy=${n.y} r=${r} class="bw-stroke"/>
              <!-- inner gloss ring: a subtle white arc on the upper-left
                   that makes the ball feel like a polished sphere. -->
              <circle cx=${n.x} cy=${n.y} r=${r - 0.9}
                      fill="none" stroke="rgba(255,255,255,0.85)"
                      stroke-width="0.35"
                      stroke-dasharray=${`${r * 1.2} ${r * 12}`}
                      transform=${`rotate(-40 ${n.x} ${n.y})`}
                      style="pointer-events:none"/>
              <text x=${n.x} y=${n.y + fSize * 0.35}
                    text-anchor="middle"
                    font-family="Geist Mono, JetBrains Mono, monospace"
                    font-size=${fSize} font-weight="700"
                    fill="#10151b" style="pointer-events:none"
                    textLength=${fSize * String(n.big).length * 0.62}
                    lengthAdjust="spacingAndGlyphs">${n.big}</text>
            </g>`;
        })}

        <!-- leader line from cursor to active disc (screen space, not rotated) -->
        ${pointer && activeVisual && html`
          <line x1=${pointer.x} y1=${pointer.y}
                x2=${activeVisual.x} y2=${activeVisual.y}
                stroke="#b8a4ff" stroke-width="0.25"
                stroke-dasharray="0.6 0.8" opacity="0.6"
                style="pointer-events:none"/>
          <circle cx=${pointer.x} cy=${pointer.y} r="0.7"
                  fill="#8672e0" opacity="0.6"
                  style="pointer-events:none"/>`}

        <!-- focus card (screen space, pinned near the cursor/active disc).
             Sized to its content with consistent padding from CARD. -->
        ${active && card && activeVisual && html`
          <g style="pointer-events:none" class="bw-focus-card">
            <line x1=${activeVisual.x} y1=${activeVisual.y}
                  x2=${card.cx} y2=${card.cy + card.h / 2}
                  stroke="rgba(184,164,255,0.55)" stroke-width="0.28"
                  stroke-dasharray="0.6 1.0"/>
            <rect x=${card.cx - card.w/2} y=${card.cy}
                  width=${card.w} height=${card.h}
                  rx="2.2" ry="2.2"
                  fill="rgba(255,255,255,0.97)"
                  stroke="rgba(184,164,255,0.35)" stroke-width="0.3"
                  filter="url(#bw-softshadow)"/>
            <!-- top accent bar tinted to the active ball's tone -->
            <rect x=${card.cx - card.w/2 + CARD.PAD_X * 0.55}
                  y=${card.cy + CARD.PAD_TOP}
                  width=${card.w - CARD.PAD_X * 1.1}
                  height=${CARD.ACCENT_H}
                  rx="0.2" ry="0.2"
                  fill=${active.tone === "highlight" ? "#b8a4ff"
                       : active.tone === "accent" ? "#0ad193"
                       : active.tone === "muted" ? "#c5cdd6" : "#2a3340"}
                  opacity="0.85"/>
            <text x=${card.cx} y=${card.cy + CARD.TITLE_BASE} text-anchor="middle"
                  font-family="Geist Mono, JetBrains Mono, monospace"
                  font-size=${CARD.TITLE_FONT} fill="#10151b" font-weight="700"
                  letter-spacing="0.02em">${active.title}</text>
            ${active.lines.map((line, i) => html`
              <text x=${card.cx}
                    y=${card.cy + CARD.TITLE_BASE + CARD.TITLE_GAP + i * CARD.LINE_GAP}
                    text-anchor="middle"
                    font-family="Geist Mono, JetBrains Mono, monospace"
                    font-size=${CARD.LINE_FONT} fill="#3a4350"
                    letter-spacing="0.02em">${line}</text>`)}
          </g>`}
      </svg>
    </div>`;
}

function BlockView({ slot, tip, onOpenSlot, onOpenEpoch, onOpenBlock, onOpenValidator }) {
  const [block, setBlock] = useState(null);
  const [rewards, setRewards] = useState(null);
  const [neighborNext, setNeighborNext] = useState(null);
  const [neighborPrev, setNeighborPrev] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    setBlock(null); setRewards(null); setErr(null);
    setNeighborNext(null); setNeighborPrev(null);
    api(`/api/block/${slot}`).then(setBlock).catch((e) => setErr(e.message));
    api(`/api/rewards/${slot}`).then(setRewards).catch(() => {});
  }, [slot]);

  // For missed blocks, surface explicit CTAs to nearby proposed blocks.
  useEffect(() => {
    if (!block?.missed) return;
    api(`/api/neighbor_proposed/${slot}?dir=next`).then(setNeighborNext).catch(() => {});
    api(`/api/neighbor_proposed/${slot}?dir=prev`).then(setNeighborPrev).catch(() => {});
  }, [block, slot]);

  if (err) return html`<div class="scene">Error: ${err}</div>`;
  if (!block) return html`<div class="scene"><span class="spinner"></span> opening block at slot ${slot.toLocaleString()}…</div>`;

  const epoch = Math.floor(slot / 32);
  const ts = tip?.genesis_time ? tip.genesis_time + slot * (tip.seconds_per_slot || 12) : null;
  const when = ts ? new Date(ts * 1000) : null;

  // ----- MISSED SLOT (no block to show) -----
  // Be transparent. Don't auto-redirect — explain what happened and offer
  // explicit doors out: back to the slot calendar entry, forward/backward to
  // the nearest proposed block.
  if (block.missed) return html`
    <div class="vp-page">
      <div class="vp-back-row">
        <button class="vp-back" onClick=${() => onOpenEpoch(epoch)}>← back to epoch ${epoch.toLocaleString()}</button>
      </div>
      <div class="vp-head">
        <div class="vp-head-left">
          <div class="bv-eyebrow">BEACON BLOCK · SLOT</div>
          <h2 class="vp-title">Block <span class="vp-num">#${slot.toLocaleString()}</span></h2>
          <p class="crowd-lead">
            There's no block here. The proposer didn't show up in the 12-second
            window — the slot exists in the schedule, but no block was ever
            produced or attested to.
          </p>
        </div>
        <div class="vp-status-block">
          <div class="vp-sb-k">BLOCK STATUS</div>
          <div class="vp-sb-pill exited">missed</div>
          <div class="vp-sb-warn" style="color: var(--ink-dim); font-weight: 500;">
            ${when && when.toLocaleString()}
          </div>
        </div>
      </div>

      <div class="bv-missed-card">
        <div class="bv-missed-cta-grid">
          <button class="bv-missed-cta" onClick=${() => onOpenSlot(slot)}>
            <span class="bv-missed-cta-arrow">←</span>
            <div>
              <div class="bv-missed-cta-k">view slot calendar entry</div>
              <div class="bv-missed-cta-v">slot #${slot.toLocaleString()}</div>
            </div>
          </button>
          ${neighborPrev?.slot != null && html`
            <button class="bv-missed-cta" onClick=${() => onOpenBlock(neighborPrev.slot)}>
              <span class="bv-missed-cta-arrow">←</span>
              <div>
                <div class="bv-missed-cta-k">previous proposed block</div>
                <div class="bv-missed-cta-v">slot #${neighborPrev.slot.toLocaleString()} · ${neighborPrev.scanned} slot${neighborPrev.scanned === 1 ? "" : "s"} back</div>
              </div>
            </button>`}
          ${neighborNext?.slot != null && html`
            <button class="bv-missed-cta" onClick=${() => onOpenBlock(neighborNext.slot)}>
              <div>
                <div class="bv-missed-cta-k">next proposed block</div>
                <div class="bv-missed-cta-v">slot #${neighborNext.slot.toLocaleString()} · ${neighborNext.scanned} slot${neighborNext.scanned === 1 ? "" : "s"} ahead</div>
              </div>
              <span class="bv-missed-cta-arrow">→</span>
            </button>`}
        </div>
      </div>
    </div>`;

  // ----- NORMAL BLOCK -----
  // All block-body details (attestations, sync, withdrawals, ops, identity)
  // are rendered inside the BlockWheel below. Only the EL block number is
  // needed here for the "wraps EL block #…" subtitle.
  const exec = block.execution || {};

  return html`
    <div class="vp-page bv-page">

      <div class="vp-back-row">
        <button class="vp-back" onClick=${() => onOpenEpoch(epoch)}>← back to epoch ${epoch.toLocaleString()}</button>
      </div>

      <div class="vp-head">
        <div class="vp-head-left">
          <div class="bv-eyebrow">BEACON BLOCK</div>
          <h2 class="vp-title">
            Beacon block <span class="vp-num">#${slot.toLocaleString()}</span>
            <${InfoTip}>
              On the beacon chain a block <em>is</em> a slot — the slot
              number <strong>is</strong> the block's identity. Wrapped
              inside is an execution-layer block that carries all the
              user transactions.
            <//>
          </h2>
          <p class="bv-sub">
            wraps EL block
            <a class="bv-link" onClick=${() => {
              const url = `https://etherscan.io/block/${exec.block_number}`;
              window.open(url, "_blank");
            }} title="Open on Etherscan">#${exec.block_number?.toLocaleString?.() || "—"}</a>
          </p>
        </div>
        <div class="vp-status-block">
          <div class="vp-sb-k">PROPOSED</div>
          <div class="vp-sb-pill active">${ts ? humanAgo(Date.now() / 1000 - ts) : "now"}</div>
          <div class="vp-sb-warn" style="color: var(--ink-dim); font-weight: 500;">${when && when.toLocaleString()}</div>
        </div>
      </div>

      <!-- The Block Wheel — every duty is a ball; hover any for details -->
      <${BlockWheel} block=${block} rewards=${rewards}
        onOpenValidator=${onOpenValidator} onOpenSlot=${onOpenSlot}/>

      <details class="vp-raw">
        <summary>
          <span class="vp-raw-label">RAW JSON</span>
          <span class="vp-raw-hint">block + rewards</span>
        </summary>
        <div class="vp-raw-tools">
          <button class="vp-tool-btn" onClick=${() => copyJSON({ block, rewards })}>Copy</button>
          <button class="vp-tool-btn" onClick=${() => downloadJSON({ block, rewards }, `block_${slot}.json`)}>Download</button>
        </div>
        <pre class="vp-raw-json">${JSON.stringify({ block, rewards }, null, 2)}</pre>
      </details>

    </div>`;
}

// ============================================================================
// RPC Inspector drawer
// ============================================================================
function RpcDrawer({ open, onClose }) {
  const [log, setLog] = useState([]);
  const [auto, setAuto] = useState(true);
  const refresh = useCallback(() => { api("/api/rpc_log").then(setLog).catch(() => {}); }, []);
  useEffect(() => {
    if (!open) return;
    refresh();
    if (!auto) return;
    const t = setInterval(refresh, 2500);
    return () => clearInterval(t);
  }, [open, auto, refresh]);
  const clearAll = async () => { await fetch("/api/rpc_log", { method: "DELETE" }); refresh(); };
  return html`
    <div class=${"drawer " + (open ? "open" : "")}>
      <div class="head">
        <div>
          <strong>RPC Inspector</strong>
          <div class="tiny">Exact calls to QuickNode. Copy / download each.</div>
        </div>
        <div class="row">
          <button class="ghostbtn" onClick=${refresh}>↻</button>
          <button class="ghostbtn" onClick=${() => setAuto(!auto)}>${auto ? "⏸" : "▶"}</button>
          <button class="ghostbtn" onClick=${clearAll}>clear</button>
          <button class="ghostbtn" onClick=${onClose}>✕</button>
        </div>
      </div>
      <div class="body">
        <div class="tiny" style="margin-bottom:8px">last ${log.length} calls (newest first)</div>
        ${log.map((e) => html`
          <div class=${"rpc-entry " + (e.error ? "err" : "")}>
            <div class="title">
              <div class="row">
                <span class=${"chip " + (e.layer === "EL" ? "el" : "")}>${e.layer}</span>
                <span class=${"chip " + (e.error ? "err" : "ok")}>${e.status || "—"}</span>
                <code>${e.method} ${e.display_url}</code>
              </div>
              <div class="row">
                <span class="tiny">${e.duration_ms}ms</span>
                <button class="ghostbtn sm" onClick=${() => copyJSON(e)}>copy</button>
                <button class="ghostbtn sm" onClick=${() => downloadJSON(e, `rpc_${e.id}.json`)}>⬇</button>
              </div>
            </div>
            ${e.meta?.why && html`<div class="meta-why">↳ ${e.meta.why}</div>`}
            ${e.request_body && html`<details><summary class="tiny">request body</summary><pre>${JSON.stringify(e.request_body, null, 2)}</pre></details>`}
            <details><summary class="tiny">response</summary><pre>${JSON.stringify(e.response, null, 2).slice(0, 5000)}${JSON.stringify(e.response || {}).length > 5000 ? "\n…truncated — download for full" : ""}</pre></details>
          </div>`)}
      </div>
    </div>`;
}

// ============================================================================
// App shell — handles routing
// ============================================================================
function App() {
  const [tip, setTip] = useState(null);
  const [scene, setScene] = useState(() => parseRoute(location.pathname));
  const [drawer, setDrawer] = useState(false);

  // keep tip fresh
  useEffect(() => {
    const pull = () => api("/api/tip").then(setTip).catch(() => {});
    pull();
    const t = setInterval(pull, 12000);
    return () => clearInterval(t);
  }, []);

  // browser back/forward support
  useEffect(() => {
    const onPop = () => setScene(parseRoute(location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // expose inspector opener for in-content links
  useEffect(() => { window.__openInspector = () => setDrawer(true); }, []);

  // Navigation primitive: every route change pushes a new history entry.
  const navigate = useCallback((next) => {
    if (bgHandle) try { bgHandle.firePulse(); } catch {}
    const path = sceneToPath(next);
    if (path !== location.pathname) history.pushState({}, "", path);
    setScene(next);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const onHome = () => navigate({ name: "welcome" });
  const onOpenValidators = () => navigate({ name: "validators" });
  const onOpenValidator = (q) => navigate({ name: "validator", query: q });
  const onOpenEpoch = (e) => navigate({ name: "epoch", epoch: Number(e) });
  const onOpenSlot = (s) => navigate({ name: "slot", slot: Number(s) });
  const onOpenBlock = (s) => navigate({ name: "block", slot: Number(s) });

  return html`
    <${TopBar} tip=${tip} onHome=${onHome}
      onOpenInspector=${() => setDrawer(true)}
      onOpenSlot=${onOpenSlot}
      onOpenBlock=${onOpenBlock}
      onOpenEpoch=${onOpenEpoch}/>
    ${scene.name !== "welcome" && html`<${Narrator} scene=${scene.name}/>`}

    <div class="stage">
      ${scene.name === "welcome" && html`<${LandingDial}
        tip=${tip}
        onOpenSlot=${onOpenSlot}
        onOpenBlock=${onOpenBlock}
        onOpenEpoch=${onOpenEpoch}
        onOpenValidators=${onOpenValidators}/>`}

      ${scene.name === "validators" && html`<${ValidatorCrowd} onOpenValidator=${onOpenValidator}/>`}

      ${scene.name === "validator" && scene.query && html`<${ValidatorCard}
        query=${scene.query} tip=${tip}
        onClose=${onOpenValidators}
        onOpenEpoch=${onOpenEpoch}
        onOpenSlot=${onOpenSlot}/>`}

      ${scene.name === "epoch" && Number.isFinite(scene.epoch) && html`<${EpochView}
        epoch=${scene.epoch} tip=${tip}
        onOpenSlot=${onOpenSlot}
        onOpenEpoch=${onOpenEpoch}/>`}

      ${scene.name === "slot" && Number.isFinite(scene.slot) && html`<${SlotView}
        slot=${scene.slot} tip=${tip}
        onOpenValidator=${onOpenValidator}
        onOpenEpoch=${onOpenEpoch}
        onOpenBlock=${onOpenBlock}/>`}

      ${scene.name === "block" && Number.isFinite(scene.slot) && html`<${BlockView}
        slot=${scene.slot} tip=${tip}
        onOpenSlot=${onOpenSlot}
        onOpenEpoch=${onOpenEpoch}
        onOpenBlock=${onOpenBlock}
        onOpenValidator=${onOpenValidator}/>`}
    </div>

    <${RpcDrawer} open=${drawer} onClose=${() => setDrawer(false)}/>

    <footer class="page-footer">
      <span>Consensus-layer data powered by</span>
      <a href="https://www.quicknode.com" target="_blank" rel="noopener">QuickNode</a>
      <span class="page-footer-sep">·</span>
      <span>archival data supported</span>
    </footer>
  `;
}

try {
  render(html`<${App}/>`, document.getElementById("app"));
  console.log("[beacon_player] App rendered ✓");
} catch (e) {
  console.error("[beacon_player] render failed:", e);
  throw e;
}
