# Beacon Player

An interactive, real-time visualiser for the Ethereum consensus layer.

Most block explorers throw tables and hex at you. Beacon Player turns the beacon chain into a living composition — a dial of slots that ticks every 12 seconds, orbs that settle into a block, and validators you can walk up to and inspect. It's designed to help you _see_ what the consensus layer is doing right now, not just query it.

Every data point is a live call to a single QuickNode endpoint that serves the beacon (consensus) API. The app holds no historical database — if a number is on screen and it isn't the chain tip, it was just fetched from the node.

---

## How to read the site

The UI is a top-down drill. Start at the live tip, follow your curiosity down one level at a time.

### 1 · The top bar (always visible)

```
SLOT 14,170,155
epoch 442,817 · beacon block #14,170,154 · EL #24,935,841 · finalized 442,813   ▂▂▂▂▂▂▂  8.3s
```

- **Slot** — the 12-second heartbeat of the beacon chain. Click it to jump to that slot's detail.
- **Epoch** — 32 slots grouped together (~6 min 24 s). Click to open the epoch dial.
- **Beacon block** — the identity of the latest proposed block. A beacon block lives at a slot; the small `EL #` next to it is the execution-layer block wrapped inside.
- **Finalized** — the last epoch the chain swore it will never revert.
- **Timer bar + seconds** — live count-down to the next slot. Watch it tick.
- **LIVE** pulse and **RPC Inspector** button sit at the right.

### 2 · The landing dial (`/`)

A big circular clock face representing the current epoch. 32 dots around the ring, one per slot. Past slots are filled, the current slot glows mint, future slots are hollow. Every 12 seconds a new slot tooltip pops in and the old one fades out — you can literally watch the chain advance.

Things to try:

- Hover any slot dot — see that slot's number and how long ago (or how soon) it happens.
- Click any slot dot — open the slot detail view.
- Click the **centre hub** — meet the crowd of validators.
- Click any of the three editorial cells at the bottom — current epoch, latest beacon block, the crowd.

### 3 · Epoch view (`/epoch/:id`)

The same dial, zoomed into a single epoch. You can see:

- The proposer for every one of its 32 slots.
- Which slots were proposed, missed, or orphaned.
- Finality envelope (justified + finalized checkpoints).
- Total priority fees / MEV through the epoch.

Click any slot dot to drop into that slot.

### 4 · Slot view (`/slot/:id`)

A single 12-second window. Shows:

- Whether a block was actually proposed.
- The proposer's validator index + pubkey.
- The fee recipient address.
- Attestation aggregations, sync-committee participation, withdrawals.
- Rewards split: the consensus reward (credited to the validator's beacon balance) versus priority fees + MEV (paid instantly to the fee-recipient address).

From here, _"Open the block →"_ takes you to the block wheel.

### 5 · Block wheel (`/block/:slot`)

A physics composition where each orb is one thing that landed in the block:

- **proposer** — who wrote the block (click the orb to open the profile).
- **attesters** — how many signers voted on it.
- **sync / 512** — how many of the 512-member sync committee signed.
- **transactions** — EL transaction count.
- **ETH in tips** — priority fees paid to the fee recipient.
- **withdrawals** — how many validator exits/sweeps landed.
- **other ops** — slashings, deposits, BLS changes, consolidations.

Move your cursor through the wheel. The nearest orb snaps to your pointer and expands a detail card with the numbers behind it; the others gently dodge out of the way so you can reach any of them. At the centre sits the beacon block identity + root — the coordinate of the block itself.

### 6 · Validator crowd (`/validators`)

Roughly a million validators power mainnet. The page shows a scattered sample, each a small orb. Search by index or pubkey to jump to any specific validator.

### 7 · Validator profile (`/validator/:id`)

Everything you can say about a single validator:

- Status (active / pending / exited / slashed) with a tooltip explaining each.
- Current balance and effective stake.
- Duties in the current epoch: proposer slot, attester slot/committee, sync-committee membership.
- Recent attestation inclusion evidence (inclusion delay, target/source/head correctness).

### 8 · RPC Inspector (top-right drawer)

Every upstream call the app has made is recorded in a 200-entry ring buffer. Each entry shows method, URL, HTTP status, latency, the request body (if any), the full response, and a one-line `why` explanation. Copy or download any entry as JSON — useful for verifying behaviour or filing support tickets.

---

## Architecture

The app is intentionally small. One backend process, one frontend bundle (no build step), one upstream endpoint.

```
┌──────────────────────────┐         ┌──────────────────────────┐         ┌────────────────────────┐
│  Browser (Preact + htm)  │  HTTP   │  Node / Express server   │  HTTPS  │  QuickNode endpoint    │
│  - landing dial          │ ──────► │  - /api/* JSON routes    │ ──────► │  - beacon (CL) API     │
│  - epoch / slot / block  │         │  - RPC logger ring       │         │  - eth JSON-RPC (EL)   │
│  - validator profile     │ ◄────── │  - per-call TTL cache    │ ◄────── │                        │
│  - RPC inspector drawer  │         │  - validator snapshot    │         │                        │
└──────────────────────────┘         └──────────────────────────┘         └────────────────────────┘
                                                │
                                                ▼
                                       ./data/validators.json.gz
                                       (one-shot snapshot, gzipped)
```

**Backend (`backend/`).** A thin Express server. It owns the secret RPC URL and exposes a small JSON API to the browser (`/api/tip`, `/api/epoch/:id`, `/api/slot/:id`, `/api/block/:slot`, `/api/validator/:id`, `/api/validators`, `/api/rpc-log`, …). Every upstream call is funnelled through one helper that:

- Tags the call with a one-line `why` explanation.
- Records request, response, latency and HTTP status into a 200-entry ring buffer (this is what the RPC Inspector shows).
- Caches recent reads in a per-call TTL map so re-renders and back-button navigation don't hammer the node.

**Frontend (`public/`).** No build pipeline. `index.html` loads `app.js` as an ES module. The module imports Preact + `htm` from a CDN and renders the entire app as plain function components. Routing is handled with `history.pushState` + `popstate` so every drill-down has its own URL. SVG handles the dials and the block wheel; a small physics loop drives the orbs imperatively via refs (so React isn't re-rendering 60 times a second).

**Storage.** Only one piece of state survives a restart: a gzipped snapshot of the active validator set, written to `./data/validators.json.gz` on first run. Everything else — slot detail, block detail, rewards, attestation aggregations — is streamed live from the node.

**Upstream.** A single QuickNode endpoint that serves both the consensus-layer beacon API and the execution-layer JSON-RPC. Beacon Player is oriented around the consensus layer; EL data appears only as secondary metadata on the block view.

---

## Mental model

- **Slot = heartbeat.** Every 12 s, one slot. One validator is scheduled to propose.
- **Block ≠ slot.** A slot may or may not have a block. A block is uniquely identified by its slot + block root.
- **Epoch = 32 slots.** Finality is an epoch-level concept.
- **Beacon chain ≠ execution layer.** The beacon block wraps an EL block inside it. Beacon Player is oriented around the beacon chain first; EL details appear as secondary metadata.
- **Duties happen at different levels.** Proposer duty is slot-level. Attestation duty is slot-level, but committee membership is epoch-level. Sync-committee duty runs every slot for an entire 256-epoch committee period.

---

## Running it

There are two compose files — pick the one that matches where you're running.

### Local development (your machine)

```bash
cp .env.example .env
# edit .env and set eth_qn_mainnet=https://<your-endpoint>.quiknode.pro/<token>/
docker compose -f docker-compose.dev.yml up -d --build
```

Uses `docker-compose.dev.yml`. Starts only the app, bound to `127.0.0.1:8787`. Open <http://localhost:8787>.

### Production (a public VM, HTTPS via Caddy + Let's Encrypt)

```bash
# .env on the VM also needs:
#   DOMAIN=beacon-player.example.com
#   ACME_EMAIL=you@example.com
docker compose -f docker-compose.prod.yml up -d --build
```

Uses `docker-compose.prod.yml`. Starts the app on the internal docker network (no host port) plus a Caddy container that owns ports 80/443 and terminates TLS. Caddy automatically requests and renews a Let's Encrypt certificate for `${DOMAIN}`.

Same flag pattern for the rest:

| Action          | Local                                  | Production                                                        |
| --------------- | -------------------------------------- | ----------------------------------------------------------------- |
| Start / rebuild | `docker compose up -d --build`         | `docker compose -f docker-compose.prod.yml up -d --build`         |
| Stop            | `docker compose down`                  | `docker compose -f docker-compose.prod.yml down`                  |
| App logs        | `docker compose logs -f beacon_player` | `docker compose -f docker-compose.prod.yml logs -f beacon_player` |
| Caddy logs      | _(n/a)_                                | `docker compose -f docker-compose.prod.yml logs -f caddy`         |

To avoid typing `-f docker-compose.prod.yml` repeatedly on the VM, set it once per shell:

```bash
export COMPOSE_FILE=docker-compose.prod.yml
docker compose up -d --build   # now uses the prod file automatically
```

---

## Tech stack

| Layer       | Choice                                                                                  |
| ----------- | --------------------------------------------------------------------------------------- |
| Runtime     | Node.js 20 (alpine)                                                                     |
| Server      | Express proxying a single QuickNode endpoint                                            |
| Frontend    | Preact + `htm`, loaded as ES modules — no build step                                    |
| Styling     | Plain CSS with CSS variables                                                            |
| Animation   | Canvas 2D (background), SVG (dials, block wheel), imperative physics (block-wheel orbs) |
| Persistence | Only the gzipped validator-set snapshot on disk. Everything else is streamed live.      |

---
