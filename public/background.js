/**
 * Generative background — beacon-chain-as-constellation.
 *
 *   - Light lavender canvas with a drifting mesh of ~240 validator points.
 *   - Very faint edges connect close neighbors.
 *   - Every 12 seconds (aligned with chain genesis_time when available) a
 *     random "proposer" emits an expanding pulse; the ring front lights up
 *     nearby points as it passes.
 *   - The cursor adds parallax + a small local halo (points near the cursor
 *     brighten). Clicking fires a manual pulse from that spot.
 *
 * The palette is intentionally soft so the mesh reads as texture, not noise.
 */

export function startBackground(opts = {}) {
  const getClock = opts.getClock || (() => null);

  const c = document.getElementById("bg");
  const ctx = c.getContext("2d", { alpha: true });

  let w = 0, h = 0, dpr = 1;
  const points = [];
  const pulses = [];

  const LINK = 140;
  const LINK2 = LINK * LINK;
  const CURSOR_R = 180;
  const CURSOR_R2 = CURSOR_R * CURSOR_R;

  const mouse = { x: -9999, y: -9999, has: false };
  const smooth = { x: 0, y: 0 };

  function seedPoints() {
    points.length = 0;
    const n = Math.min(280, Math.max(110, Math.floor((w * h) / 8500)));
    for (let i = 0; i < n; i++) {
      points.push({
        x: Math.random() * w,
        y: Math.random() * h,
        vx: (Math.random() - 0.5) * 0.07,
        vy: (Math.random() - 0.5) * 0.07,
        r: 0.9 + Math.random() * 0.9,
        phase: Math.random() * Math.PI * 2,
        lit: 0,
      });
    }
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth;
    h = window.innerHeight;
    c.style.width = w + "px";
    c.style.height = h + "px";
    c.width = Math.floor(w * dpr);
    c.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    seedPoints();
  }

  window.addEventListener("resize", () => { clearTimeout(resize._t); resize._t = setTimeout(resize, 120); });
  resize();

  window.addEventListener("mousemove", (e) => {
    mouse.x = e.clientX; mouse.y = e.clientY; mouse.has = true;
  }, { passive: true });
  window.addEventListener("mouseleave", () => { mouse.has = false; });
  window.addEventListener("click", (e) => { firePulse(null, e.clientX, e.clientY); }, { passive: true });

  function firePulse(sourceIdx, ox, oy) {
    let x, y, idx = -1;
    if (ox != null && oy != null) { x = ox; y = oy; }
    else {
      idx = sourceIdx != null ? sourceIdx : Math.floor(Math.random() * points.length);
      const p = points[idx]; if (!p) return;
      x = p.x; y = p.y; p.lit = 1;
    }
    pulses.push({ x, y, t: 0, lifetime: 2.6, maxR: Math.max(w, h) * 0.55, hit: new Set() });
  }

  let lastSlot = null;
  let localT = 0;
  function checkSlotTick(dt) {
    const clock = getClock();
    if (clock && clock.slot != null) {
      if (lastSlot == null) { lastSlot = clock.slot; return; }
      if (clock.slot !== lastSlot) { lastSlot = clock.slot; firePulse(); }
    } else {
      localT += dt;
      if (localT >= 12) { localT = 0; firePulse(); }
    }
  }

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.066, (now - last) / 1000);
    last = now;
    checkSlotTick(dt);

    if (mouse.has) {
      smooth.x += (mouse.x - smooth.x) * 0.06;
      smooth.y += (mouse.y - smooth.y) * 0.06;
    }
    const paraX = mouse.has ? (smooth.x - w / 2) * 0.006 : 0;
    const paraY = mouse.has ? (smooth.y - h / 2) * 0.006 : 0;

    // Base paper: near-white (Devex gray-50).
    ctx.fillStyle = "#f8f8fa";
    ctx.fillRect(0, 0, w, h);

    // Two barely-there tinted washes — pastel lavender / mint, very faint.
    let g = ctx.createRadialGradient(w * 0.15, h * 0.10, 0, w * 0.15, h * 0.10, Math.max(w, h) * 0.9);
    g.addColorStop(0, "rgba(189, 156, 232, 0.035)");
    g.addColorStop(1, "rgba(189, 156, 232, 0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);

    g = ctx.createRadialGradient(w * 0.88, h * 0.95, 0, w * 0.88, h * 0.95, Math.max(w, h) * 0.9);
    g.addColorStop(0, "rgba(108, 198, 165, 0.03)");
    g.addColorStop(1, "rgba(108, 198, 165, 0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);

    // Update points.
    for (const p of points) {
      p.x += p.vx; p.y += p.vy;
      p.phase += 0.01;

      if (p.x < -20) p.x = w + 20; else if (p.x > w + 20) p.x = -20;
      if (p.y < -20) p.y = h + 20; else if (p.y > h + 20) p.y = -20;

      if (mouse.has) {
        const dx = mouse.x - p.x, dy = mouse.y - p.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < CURSOR_R2) {
          const d = Math.sqrt(d2);
          const falloff = 1 - d / CURSOR_R;
          p.x += (dx / d) * falloff * 0.4;
          p.y += (dy / d) * falloff * 0.4;
          p.lit = Math.max(p.lit, falloff * 0.55);
        }
      }
      p.lit *= 0.94;
    }

    // Pulses.
    for (let i = pulses.length - 1; i >= 0; i--) {
      const pu = pulses[i];
      pu.t += dt;
      const ratio = pu.t / pu.lifetime;
      if (ratio >= 1) { pulses.splice(i, 1); continue; }
      const R = pu.maxR * easeOutCubic(ratio);
      const R2 = R * R;
      const prevR = pu.maxR * easeOutCubic(Math.max(0, ratio - dt / pu.lifetime));
      const prevR2 = prevR * prevR;

      for (let j = 0; j < points.length; j++) {
        if (pu.hit.has(j)) continue;
        const p = points[j];
        const dx = p.x - pu.x, dy = p.y - pu.y;
        const d2 = dx * dx + dy * dy;
        if (d2 <= R2 && d2 >= prevR2) {
          pu.hit.add(j);
          p.lit = Math.min(1, p.lit + 1 - ratio * 0.5);
        }
      }
    }

    // Edges first — whisper-thin neutral grey.
    ctx.lineWidth = 1;
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const ax = a.x + paraX, ay = a.y + paraY;
      for (let j = i + 1; j < points.length; j++) {
        const b = points[j];
        const dx = b.x - a.x, dy = b.y - a.y;
        const d2 = dx * dx + dy * dy;
        if (d2 > LINK2) continue;
        const d = Math.sqrt(d2);
        const prox = 1 - d / LINK;
        const litness = (a.lit + b.lit) * 0.5;
        const alpha = prox * 0.025 + litness * prox * 0.22;
        if (alpha < 0.006) continue;
        ctx.strokeStyle = litness > 0.15
          ? `rgba(189, 156, 232, ${alpha.toFixed(3)})`
          : `rgba(180, 188, 200, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(b.x + paraX, b.y + paraY);
        ctx.stroke();
      }
    }

    // Pulse rings — soft teal + lavender, intentionally faint.
    for (const pu of pulses) {
      const ratio = pu.t / pu.lifetime;
      const R = pu.maxR * easeOutCubic(ratio);
      const alpha = (1 - ratio) * 0.22;
      ctx.lineWidth = 1.0;
      ctx.strokeStyle = `rgba(108, 198, 165, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(pu.x + paraX, pu.y + paraY, R, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = `rgba(189, 156, 232, ${(alpha * 0.45).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(pu.x + paraX, pu.y + paraY, R * 0.92, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Points on top — soft grey, pastel lavender when lit.
    for (const p of points) {
      const breathe = 0.85 + 0.15 * Math.sin(p.phase);
      const lit = p.lit;
      const rx = p.x + paraX, ry = p.y + paraY;

      if (lit > 0.05) {
        const halo = ctx.createRadialGradient(rx, ry, 0, rx, ry, 14 + lit * 22);
        halo.addColorStop(0, `rgba(189, 156, 232, ${(lit * 0.22).toFixed(3)})`);
        halo.addColorStop(1, "rgba(189, 156, 232, 0)");
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(rx, ry, 14 + lit * 22, 0, Math.PI * 2);
        ctx.fill();
      }

      const brightness = 0.18 * breathe + lit * 0.45;
      ctx.fillStyle = lit > 0.2
        ? `rgba(170, 130, 220, ${Math.min(1, brightness + 0.25).toFixed(3)})`
        : `rgba(190, 196, 206, ${brightness.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(rx, ry, p.r + lit * 1, 0, Math.PI * 2);
      ctx.fill();
    }

    requestAnimationFrame(frame);
  }

  firePulse();
  requestAnimationFrame((t) => { last = t; frame(t); });

  return { firePulse };
}

function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }
