// ambient-field.js — Junior's v7 orb, from Manvir's latest ambient-field.jsx (light/dark render system),
// with ADDED app-integration bridges (marked ★ BRIDGE): a live state setter, a run (pause/resume)
// toggle, and a real-mic-level breath. Motion tuned per Manvir (faster attraction, breathe-OUT on
// sound). Everything else is his design verbatim. Runs under the tiny React shim in orb.html.

function _rgb(h){h=h.replace('#','');if(h.length===3)h=h.split('').map(x=>x+x).join('');const n=parseInt(h,16);return [(n>>16)&255,(n>>8)&255,n&255];}
function _mixArr(a,b,t){return [Math.round(a[0]+(b[0]-a[0])*t),Math.round(a[1]+(b[1]-a[1])*t),Math.round(a[2]+(b[2]-a[2])*t)];}
function _s(c,al){return `rgba(${c[0]},${c[1]},${c[2]},${al})`;}

// startField binds the render loop to a specific <canvas> and returns stop(). Deliberately independent
// of React lifecycle — the module-level guardian below can (re)bind it at any time, even when the
// component's effects never ran or were cleaned up by a host race.
function startField(cv, o) {
  const { w = 390, h = 844, state = 'thinking', mode = 'full', dark = true, a = '#a36bf5', b = '#6bd6f2', c = '#f587cf', gr = 0 } = o || {};
  if (cv.__afStop) cv.__afStop();
  {
    const MINI = mode === 'orb';               // mini: just the orb, fills the canvas (tab bar / menu bar)
    let dpr = Math.min(window.devicePixelRatio || 1, 3);
    const ctx = cv.getContext('2d');
    const applyDpr = () => {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    applyDpr();

    // cx/cy GLIDE to a per-page override (window.__orbCX/CY, in canvas px) so ONE full-screen orb can serve
    // Home/Voice/Car at each page's own reported position — position is a per-frame offset (not baked like
    // size), and those pages share the same orb size, so no rebuild/reparent is ever needed (Manvir: "1 root
    // orb used everywhere, no matter the position"). Unset → the design default (0.37h).
    let cx = w / 2, cy = MINI ? h / 2 : h * 0.37;
    const _cx0 = cx, _cy0 = cy;
    const R = Math.min(w, h) * 0.24;           // thinking orbit radius
    const F = 380;                             // perspective focal length
    const M = 16;                              // off-screen margin (spawn/wrap just outside)
    const POOL = MINI ? 0 : 110;
    const ACT = { idle: 24, listening: 34, thinking: 26, error: 50 };

    const LIGHT = !dark;
    let colA = _rgb(a), colB = _rgb(b);   // light mode is fed pre-saturated jewel tones from the host
    // Gold is a LIGHT colour — on cream it has almost no value contrast and the star looks empty.
    // On a bright wall the palette drops to amber/bronze (the project's light-mode gold, #a16207-ish)
    // so the same star has real weight. Hue is unchanged; only value moves.
    if (LIGHT) { colA = _mixArr(colA, [84, 48, 4], 0.55); colB = _mixArr(colB, [84, 48, 4], 0.55); }
    // core highlight: on dark this used to be a warm white-hot (#fff6da) which read as WHITE particles.
    // Junior's star is gold — the hottest point is now a light gold, never white.
    // a vivid saturated jewel on light (never black/muddy)
    const HL = dark ? [255, 219, 122] : _mixArr(colA, [0, 0, 0], 0.14);
    const errRed = _rgb('#f7554e');
    const deadRed = _rgb('#8a3630');

    const rndEdge = () => {
      const side = Math.floor(Math.random() * 4);
      if (side === 0) return [-M, Math.random() * h];
      if (side === 1) return [w + M, Math.random() * h];
      if (side === 2) return [Math.random() * w, -M];
      return [Math.random() * w, h + M];
    };

    const P = Array.from({ length: POOL }, (_, i) => ({
      x: Math.random() * w, y: Math.random() * h,
      vx: 0, vy: 0, al: i < ACT.idle ? 1 : 0,
      seed: (i + 0.5) / POOL, r: 0.8 + (i % 3) * 0.35,
      band: 0.55 + ((i * 37) % 100) / 100 * 0.85,          // error orbit band
      th: Math.random() * Math.PI * 2,                      // 3D orbit angle
      inc: (((i * 71) % 100) / 100 * 2 - 1) * 1.0,          // orbital-plane tilt (±57°)
      rot: ((i * 61) % 100) / 100 * Math.PI * 2,            // plane rotation on screen
      hist: [],                                             // recent positions → trail
      _ang: 0, _want: 0.18, dive: 0,
    }));

    const wt = { idle: 0, listening: 0, thinking: 1, error: 0 };

    const SPR = new Map();
    const getSpr = (col) => {
      const key = (col[0] & 0xF0) | ((col[1] & 0xF0) << 4) | ((col[2] & 0xF0) << 8);
      let s = SPR.get(key);
      if (!s) {
        s = document.createElement('canvas'); s.width = s.height = 64;
        const sc2 = s.getContext('2d');
        const g = sc2.createRadialGradient(32, 32, 0, 32, 32, 32);
        g.addColorStop(0, _s(col, 0.40));
        g.addColorStop(0.45, _s(col, 0.16));
        g.addColorStop(1, _s(col, 0));
        sc2.fillStyle = g; sc2.fillRect(0, 0, 64, 64);
        SPR.set(key, s);
      }
      return s;
    };

    const GR = MINI ? (Number(gr) || Math.min(w, h) * 0.35) : 98, CR = GR * 0.62, ON = MINI ? 200 : 360;   // MINI 0.60→0.35 so the mark's glow fades WITHIN its canvas (no square clip / box); full stays 98
    const ORB = [];
    for (let i = 0; i < ON; i++) {
      let px, py, pz, kind, rad;
      if (i < (MINI ? ON : 300)) {
        kind = 0;
        let x, y, z, m;
        do { x = Math.random() * 2 - 1; y = Math.random() * 2 - 1; z = Math.random() * 2 - 1; m = x * x + y * y + z * z; } while (m > 1 || m < 0.02);
        const n = Math.sqrt(m);
        const shellR = i < (MINI ? 86 : 108) ? (0.90 + 0.10 * Math.random()) : (0.10 + 0.80 * Math.pow(Math.random(), 1.25));
        px = (x / n) * CR * shellR; py = (y / n) * CR * shellR; pz = (z / n) * CR * shellR;
        rad = Math.hypot(px, py, pz);
      } else {
        kind = 2;
        let x, y, z, m;
        do { x = Math.random() * 2 - 1; y = Math.random() * 2 - 1; z = Math.random() * 2 - 1; m = x * x + y * y + z * z; } while (m > 1 || m < 0.5);
        px = x * GR * 1.55; py = y * GR * 1.55; pz = z * GR * 1.2;
        rad = Math.hypot(px, py, pz);
      }
      ORB.push({ px, py, pz, kind, rad,
                 seed: Math.random(), r: (MINI ? 0.78 : 1) * (kind === 2 ? 0.7 : 0.8 + (i % 3) * 0.35),
                 tw: 1 + Math.random() * 3, ph: Math.random() * 6.283, sc: Math.random(), fall: 0,
                 w1: 0.5 + Math.random() * 0.7, w2: 0.4 + Math.random() * 0.6, w3: 0.3 + Math.random() * 0.5 });
    }
    const TX = 0.92;
    let prev = state;
    let burst = 0;
    let impact = 0;
    let waveT = 10;
    let deadT = 0;
    let matT = 10;
    let venv = 0, vTgt = 0, vTim = 0;
    let pgx = 0, pgy = 0, ptX = 0, ptY = 0;
    const onOri = (e) => { if (e.gamma == null) return; ptX = Math.max(-1, Math.min(1, e.gamma / 25)); ptY = Math.max(-1, Math.min(1, ((e.beta || 0) - 40) / 25)); };
    const onMove = (e) => { const W = window.innerWidth || 1, H = window.innerHeight || 1; ptX = (e.clientX / W - 0.5) * 2; ptY = (e.clientY / H - 0.5) * 2; };
    window.addEventListener('deviceorientation', onOri);
    window.addEventListener('pointermove', onMove);

    let raf, t0 = performance.now();
    let gph = 0, lastNow = t0;
    let slowN = 0, fastN = 0;
    let running = true, inView = true, lastTick = performance.now();
    const setRun = (r) => {
      if (r === running) return;
      running = r;
      if (running) { lastNow = performance.now(); raf = requestAnimationFrame(loop); }
      else cancelAnimationFrame(raf);
    };
    const onVis = () => setRun(!document.hidden && inView);
    if (typeof window !== 'undefined') window.__orbSetRun = setRun;   // ★ BRIDGE: native pause/resume off-page
    const io = ('IntersectionObserver' in window) ? new IntersectionObserver((es) => { inView = es[es.length - 1].isIntersecting; onVis(); }) : null;   // last entry — es[0] can be a stale mount-time transition
    if (io) io.observe(cv);
    document.addEventListener('visibilitychange', onVis);
    const loop = (now) => {
      const t = (now - t0) / 1000;
      const dtRaw = now - lastNow;
      const dt = Math.min(0.05, Math.max(0, dtRaw / 1000));
      lastNow = now; lastTick = performance.now(); cv.__afTick = lastTick;
      // ★ BRIDGE: glide the orb to the page's reported centre (Swift sets window.__orbCX/CY each nav). Only
      // position moves — one orb, many pages. `snap` jumps instantly (first show / same page) to avoid a fly-in.
      { const _tx = (window.__orbCX != null) ? window.__orbCX : _cx0,
            _ty = (window.__orbCY != null) ? window.__orbCY : _cy0;
        const _k = window.__orbSnap ? 1 : 0.18; window.__orbSnap = false;
        cx += (_tx - cx) * _k; cy += (_ty - cy) * _k; }
      if (dtRaw > 20 && dpr > 1) { if (++slowN > 90) { dpr = Math.max(1, dpr - 0.5); applyDpr(); slowN = 0; } }
      else slowN = 0;
      if (dtRaw < 12 && dpr < Math.min(window.devicePixelRatio || 1, 3)) { if (++fastN > 600) { dpr += 0.5; applyDpr(); fastN = 0; } }
      else fastN = 0;
      const st = cv.getAttribute('data-af-state') || state;
      if (st !== prev) {
        if (prev === 'idle' && (st === 'listening' || st === 'thinking')) { burst = 1; matT = 0; }
        prev = st;
      }
      burst *= 0.93;
      impact *= 0.94;
      deadT = st === 'error' ? Math.min(8, deadT + dt) : deadT * 0.94;
      matT += dt;
      const matE = 1 - Math.pow(1 - Math.min(1, matT * 1.5), 3);
      const matScale = 0.12 + 0.88 * matE;
      // ★ BRIDGE: breathe to the REAL mic level when supplied ("breathe when it hears something, not
      // in silence"); else the design's random speech-cadence.
      if (typeof window !== 'undefined' && window.__orbUseLevel) {
        vTgt = Math.min(1, (window.__orbLevel || 0) * 2.4);
      } else {
        vTim -= dt;
        if (vTim <= 0) { vTim = 0.08 + Math.random() * 0.18; vTgt = Math.random() < 0.3 ? 0.05 : Math.pow(Math.random(), 0.6); }
      }
      venv += (vTgt - venv) * Math.min(1, dt * 10);
      pgx += (ptX * 6 - pgx) * 0.04;
      pgy += (ptY * 6 - pgy) * 0.04;
      for (const k in wt) wt[k] += ((st === k ? 1 : 0) - wt[k]) * 0.075;   // snappier state engage (was 0.04)

      const act = ACT.idle * wt.idle + ACT.listening * wt.listening + ACT.thinking * wt.thinking + ACT.error * wt.error;

      ctx.clearRect(0, 0, w, h);
      ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
      // The per-particle dark rim exists to separate the star from a dark tile. On a bright page it
      // paints a muddy ring around every dot — that was the "bubbles" look. Dark surfaces only.
      const RIM = (MINI && dark) ? 1 : 0;

      const dead = wt.error;
      const alive = 1 - dead;
      const orbCol = _mixArr(_mixArr(colA, colB, 0.5), deadRed, dead);
      const baseR = GR;
      const stut = 1 - dead * 0.92;
      const Omega = 0.22 * (1 + wt.thinking * 1.6 + burst * 3) * (1 - wt.listening * 0.3) * stut;
      gph += Omega * dt;
      // Manvir: breathe OUT (expand) with the mic level while listening — was `1 - …` (inhale on sound).
      const contract = 1 + wt.listening * (0.04 + venv * 0.14) + burst * 0.10;
      const bright = (0.4 + alive * 0.6) * (1 + wt.listening * (0.20 + venv * 0.30) + burst * 0.8) * (MINI ? 1.2 : 1);
      const tx = TX + 0.10 * Math.sin(t * 0.09);
      const cosTX = Math.cos(tx), sinTX = Math.sin(tx);
      const cg1 = Math.cos(gph), sg1 = Math.sin(gph);
      const proj = (px, py, pz) => {
        const x1 = px * cg1 - py * sg1;
        const y1 = px * sg1 + py * cg1;
        const y2 = y1 * cosTX - pz * sinTX;
        const z2 = y1 * sinTX + pz * cosTX;
        const persp = F / (F - z2);
        return [cx + x1 * persp, cy + y2 * persp, z2, persp];
      };

      waveT += dt;
      if (wt.thinking > 0.8 && waveT > 1.9) {
        waveT = 0;
        impact = Math.min(1, impact + 0.45);
      }
      const wavePh = Math.min(1, waveT * 0.8);
      const waveR = wavePh * GR * 1.35;
      const waveA = wt.thinking * (1 - wavePh);

      const behind = [], front = [];
      const trailBase = 0.15 * wt.thinking + 0.28 * wt.error + (LIGHT ? 0.24 : 0);

      P.forEach((p, i) => {
        p.al += ((i < act ? 1 : 0) - p.al) * 0.03;

        const dx = p.x - cx, dy = p.y - cy;
        const dist = Math.hypot(dx, dy) || 0.001;
        const ux = dx / dist, uy = dy / dist;
        const txv = -uy, tyv = ux;

        let tvx = 0, tvy = 0;

        const wDrift = wt.idle + wt.thinking * 0.75;
        if (wDrift > 0.01) {
          const ang = p.seed * 6.283 + 0.7 * Math.sin(t * 0.13 + p.seed * 31) + 0.5 * Math.sin(t * 0.06 + p.seed * 57);
          const sp = 0.20 + p.seed * 0.10;
          p._ang = ang; p._want = sp;
          tvx += Math.cos(ang) * sp * wDrift;
          tvy += Math.sin(ang) * sp * wDrift;
        }
        if (wt.listening > 0.01) {
          const sp = 0.9;                                // faster inward attraction while listening (was 0.34)
          tvx += (-ux * sp + txv * 0.12) * wt.listening;
          tvy += (-uy * sp + tyv * 0.12) * wt.listening;
        }
        if (wt.error > 0.01) {
          const band = R * p.band * 0.9;
          const radial = (band - dist) * 0.010;
          const wob = 0.06 * Math.sin(t * 0.5 + p.seed * 40);
          tvx += (txv * (0.17 + wob) + ux * radial) * wt.error;
          tvy += (tyv * (0.17 + wob) + uy * radial) * wt.error;
        }

        p.vx += (tvx - p.vx) * 0.11;   // reach target velocity faster → particles converge quickly (was 0.05)
        p.vy += (tvy - p.vy) * 0.11;

        if (wt.idle > 0.6) {
          p.vx = Math.cos(p._ang) * p._want;
          p.vy = Math.sin(p._ang) * p._want;
        }

        if (burst > 0.01) { p.vx += ux * burst * 0.9; p.vy += uy * burst * 0.9; }

        p.x += p.vx; p.y += p.vy;

        let z3 = 0, sc = 1;
        p.dive = 0;

        const dist2 = Math.hypot(p.x - cx, p.y - cy);
        if (wt.listening > 0.5 && dist2 < 26) {
          const [nx, ny] = rndEdge();
          p.x = nx; p.y = ny;
          p.vx = (cx - nx) * 0.004; p.vy = (cy - ny) * 0.004;
          p.al = 0; p.hist.length = 0;
        } else if (wt.error > 0.5 && dist2 < 14) {
          p.vx = (p.x - cx) / (dist2 || 1) * 0.32;
          p.vy = (p.y - cy) / (dist2 || 1) * 0.32;
        } else {
          let wrapped = false;
          if (p.x < -M) { p.x = w + M; wrapped = true; } else if (p.x > w + M) { p.x = -M; wrapped = true; }
          if (p.y < -M) { p.y = h + M; wrapped = true; } else if (p.y > h + M) { p.y = -M; wrapped = true; }
          if (wrapped) p.hist.length = 0;
        }

        p.hist.push(p.x, p.y);
        if (p.hist.length > 12) p.hist.splice(0, 2);

        if (p.al < 0.02) return;
        const twkF = 0.72 + 0.28 * Math.sin(t * (1 + p.seed * 2.5) + p.seed * 40);
        let col = _mixArr(_mixArr(colA, colB, Math.min(1, 0.7 + p.seed * 0.3)), errRed, wt.error * 0.8);
        if (LIGHT) col = _mixArr(col, [0, 0, 0], 0.20);   // deepen so they read on white
        let inten = p.al * (LIGHT ? 0.95 : 0.62) * twkF * (1 - wt.listening * 0.35);
        if (wt.thinking > 0.05) {
          const fdist = Math.hypot(p.x - cx, p.y - cy);
          inten = Math.min(1, inten * (1 + waveA * Math.exp(-Math.pow(fdist - waveR, 2) / 220) * 1.3));
        }
        const dn = Math.max(0, Math.min(1, (z3 / (R * 1.2) + 1) / 2));
        inten *= 1 - wt.thinking * (1 - (0.45 + 0.55 * dn));
        inten *= 1 + burst * 0.7;
        const pr = p.r * (1 + (sc - 1) * wt.thinking * 1.6) * (LIGHT ? 1.25 : 1);
        const d = { x: p.x + pgx * 1.3, y: p.y + pgy * 1.3, pr, col, inten, hist: p.hist, tb: p.dive > 0 ? 0.85 : trailBase };
        (wt.thinking > 0.2 && z3 > 6 ? front : behind).push(d);
      });

      const paint = (d) => {
        if (d.tb > 0.02 && d.hist.length >= 4) {
          const n = d.hist.length / 2;
          for (let s = 1; s < n; s++) {
            const f = s / n;
            ctx.strokeStyle = _s(d.col, d.inten * d.tb * f * 0.5);
            ctx.lineWidth = d.pr * 1.1 * f;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(d.hist[(s - 1) * 2], d.hist[(s - 1) * 2 + 1]);
            ctx.lineTo(d.hist[s * 2], d.hist[s * 2 + 1]);
            ctx.stroke();
          }
        }
        if (RIM > 0) {
          const rr = d.pr * 1.9;
          ctx.globalCompositeOperation = 'source-over';
          const g = ctx.createRadialGradient(d.x, d.y, 0, d.x, d.y, rr);
          g.addColorStop(0, _s([5, 4, 10], 0.92 * RIM * Math.min(1, d.inten * 1.5)));
          g.addColorStop(0.55, _s([5, 4, 10], 0.55 * RIM * Math.min(1, d.inten * 1.5)));
          g.addColorStop(1, _s([5, 4, 10], 0));
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(d.x, d.y, rr, 0, Math.PI * 2); ctx.fill();
          ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
        }
        const spr = getSpr(d.col);
        const R2 = d.pr * 2.2;
        ctx.globalAlpha = Math.min(1, d.inten);
        ctx.drawImage(spr, d.x - R2, d.y - R2, R2 * 2, R2 * 2);
        ctx.globalAlpha = 1;
        // Pigment dot. On a bright page this IS the particle (the soft sprite only tints), so it runs
        // near-opaque; additively on dark it is the hot centre of the glow.
        ctx.fillStyle = _s(d.col, Math.min(1, d.inten * (LIGHT ? 1.75 : 1.15)));
        ctx.beginPath(); ctx.arc(d.x, d.y, d.pr * (LIGHT ? 1.3 : 1.15), 0, Math.PI * 2); ctx.fill();
      };

      behind.forEach(paint);

      // Core heart swells with the voice while listening (reinforces the breathe-OUT on sound).
      // Amplitudes trimmed (Manvir: "junior becomes too big when its breathing") — with the larger
      // orb (GR 98) the same fractions read as a bigger absolute swell, so ease the idle sine and the
      // mic-driven listening swell back a bit.
      const breath = 1 + (0.038 * Math.sin(t * 0.9) + impact * 0.075 + venv * 0.07 * wt.listening) * alive;
      const hb = t % 3.4;
      const thump = Math.exp(-Math.pow(hb * 7, 2)) * 0.8 + Math.exp(-Math.pow((hb - 0.5) * 7, 2)) * 0.5;
      const flick = 1 - dead * (0.62 - thump * 0.45);
      const decay = Math.min(1, deadT / 6);

      const heart = _mixArr(orbCol, HL, 0.75);
      const ox3 = pgx * 0.3, oy3 = pgy * 0.3;
      if (LIGHT) {
        // No shadow, no ambient wash — that gold cloud was the "golden light" we dropped. On a bright page
        // the star is exactly what the dark path is: core + particles, nothing behind them.
        // The heart is drawn here too (in pigment): without it the centre reads hollow on white.
        // It uses an explicit clean amber rather than the derived `heart` — deepening the palette had
        // desaturated that toward grey-brown, which painted a muddy smudge instead of a dense heart.
        const heartL = [152, 97, 10];
        const cR = CR * 0.30 * breath;
        const cA = Math.min(1, 0.98 * bright * flick * (1 + waveA * 0.3 + impact * 0.4 + venv * 0.4 * wt.listening));
        const cg2 = ctx.createRadialGradient(cx + ox3, cy + oy3, 0, cx + ox3, cy + oy3, cR);
        cg2.addColorStop(0, _s(heartL, cA));
        cg2.addColorStop(0.5, _s(heartL, cA * 0.8));
        cg2.addColorStop(0.82, _s(heartL, cA * 0.26));
        cg2.addColorStop(1, _s(heartL, 0));
        ctx.fillStyle = cg2;
        ctx.beginPath(); ctx.arc(cx + ox3, cy + oy3, cR, 0, Math.PI * 2); ctx.fill();
        if (waveA > 0.02) {
          ctx.strokeStyle = _s(_mixArr(colA, colB, 0.5), waveA * 0.5);
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(cx + ox3, cy + oy3, GR * 0.5 + waveR, 0, Math.PI * 2); ctx.stroke();
        }
      } else {
        // Core only — no wide halo. (The GR-radius gold wash used to fill the whole tile on dark; the
        // user wants dark ground + core + particles, nothing else.)
        const cgl = ctx.createRadialGradient(cx + ox3, cy + oy3, 0, cx + ox3, cy + oy3, CR * 0.34 * breath);
        cgl.addColorStop(0, _s(heart, Math.min(1, 0.95 * bright * flick * (1 + waveA * 0.4 + impact * 0.5 + venv * 0.55 * wt.listening))));
        cgl.addColorStop(0.35, _s(heart, Math.min(1, 0.34 * bright * flick)));
        cgl.addColorStop(1, _s(heart, 0));
        ctx.fillStyle = cgl;
        ctx.beginPath(); ctx.arc(cx + ox3, cy + oy3, CR * 0.6 * breath, 0, Math.PI * 2); ctx.fill();
      }



      const opts = [];
      for (const s of ORB) {
        const loosen = (1 + dead * decay * (0.4 + 0.5 * s.sc)) * contract * matScale * (s.kind === 0 ? breath : 1);
        const swim = (MINI ? 0.4 : 1) * (s.kind === 0 ? 1.0 * alive : 1.2);
        const ox = Math.sin(t * s.w1 + s.ph) * swim;
        const oy = Math.sin(t * s.w2 + s.ph * 1.7) * swim;
        const oz = Math.sin(t * s.w3 + s.ph * 2.3) * swim;
        const [sx, sy, z2, persp] = proj(s.px * loosen + ox, s.py * loosen + oy, s.pz * loosen + oz);
        if (dead > 0.5 && s.sc > 0.8 && deadT > 1.2) s.fall += dt * (2 + s.sc * 3) * decay;
        else s.fall *= 0.96;
        if (s.fall > 70) s.fall = dead > 0.5 ? 0.01 : 0;
        const droop = (dead * decay * (6 + 14 * s.sc) + dead * 2 * Math.sin(t * 0.3 + s.ph)) * (GR / 72);
        const sway = Math.sin(t * 0.7 + s.ph * 3) * Math.min(7, s.fall * 0.12);
        const dn = Math.max(0, Math.min(1, (z2 / GR + 1) / 2));
        const twk = LIGHT ? (0.88 + 0.12 * Math.sin(t * s.tw * (1 - dead * 0.8) + s.ph)) : (0.72 + 0.28 * Math.sin(t * s.tw * (1 - dead * 0.8) + s.ph));
        const rn = Math.min(1, s.rad / CR);
        let col = _mixArr(colA, colB, Math.min(1, rn * 0.85 + s.seed * 0.2));
        if (rn < 0.4) col = _mixArr(col, LIGHT ? [104, 60, 4] : [255, 206, 84], (1 - rn / 0.4) * (LIGHT ? 0.55 : 0.55));
        col = _mixArr(col, errRed, dead * 0.72);
        if (LIGHT) {
          const lit = ((cx - sx) + (cy - sy)) / (GR * 2);
          const sh = Math.max(-0.35, Math.min(0.4, lit + (dn - 0.5) * 0.3));
          col = sh >= 0 ? _mixArr(col, [228, 180, 90], sh) : _mixArr(col, [62, 34, 2], -sh);
        }
        const base = s.kind === 0 ? (LIGHT ? 0.99 : 0.97) : (LIGHT ? 0.68 : 0.55);
        let inten = Math.min(1, base * twk * bright * (LIGHT ? (0.82 + 0.18 * dn) : (0.35 + 0.65 * dn)));
        const flare = waveA * Math.exp(-Math.pow(s.rad * loosen - waveR, 2) / 160);
        inten = Math.min(1, inten * (1 + flare * 1.6));
        inten *= Math.max(0, 1 - s.fall / 65);
        inten *= 0.55 + 0.45 * flick;
        const lpx = pgx * (s.kind === 2 ? 0.8 : 0.3), lpy = pgy * (s.kind === 2 ? 0.8 : 0.3);
        opts.push({ x: sx + sway + lpx, y: sy + droop + s.fall * (GR / 72) + lpy, pr: s.r * persp * (0.8 + 0.4 * dn) * (1 + flare * 0.5) * (LIGHT ? 1.35 : 1),
                    col, inten: inten * (0.25 + 0.75 * matE), hist: [], tb: 0, z: z2 });
      }
      opts.sort((p, q) => p.z - q.z);
      opts.forEach(paint);

      if (burst > 0.02) {
        const rr = baseR + (1 - burst) * R * 2.4;
        ctx.strokeStyle = _s(_mixArr(orbCol, [255, 255, 255], 0.4), burst * 0.55);
        ctx.lineWidth = 2 + burst * 2;
        ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI * 2); ctx.stroke();
      }

      front.forEach(paint);

      ctx.globalCompositeOperation = 'source-over';
      if (running) raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    // rAF is starved in occluded/background iframes (previews, verifiers, screenshots) — often with
    // document.visibilityState 'hidden' the whole time — so this fallback ticks a coarse ~1.5fps frame
    // REGARDLESS of visibility. Production would gate this on power state; the preview must never be blank.
    const idleT = setInterval(() => {
      if (performance.now() - lastTick > 600) { lastNow = performance.now() - 16; loop(performance.now()); }
    }, 650);
    cv.__afTick = performance.now();
    const stop = () => { if (cv.__afStop === stop) cv.__afStop = null; clearInterval(idleT); cancelAnimationFrame(raf); running = false; if (io) io.disconnect(); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('deviceorientation', onOri); window.removeEventListener('pointermove', onMove); };
    cv.__afStop = stop;
    return stop;
  }
}

// React face: renders a TAGGED canvas — args serialized onto attributes so a loop can be bound even if
// this component's effects never get to run — and starts the field on mount.
function AmbientField(props) {
  // Hooks are read HERE, not at module scope: this file is loaded as a plain <script src> from <helmet>,
  // which can evaluate before the React CDN tag has run. Touching React at top level threw and aborted
  // the whole module (the orb then only survived by the runtime re-resolving the global on retry).
  const { useRef, useEffect } = React;
  const { w = 390, h = 844, state = 'thinking' } = props;
  const ref = useRef(null);
  useEffect(() => {
    const cv = ref.current; if (!cv) return;
    return startField(cv, props);
  }, [props.w, props.h, props.a, props.b, props.c, props.mode, props.dark, props.gr]);
  return React.createElement('canvas', {
    ref, 'data-af': '1', 'data-af-state': state,
    'data-af-args': JSON.stringify({ w: props.w, h: props.h, mode: props.mode, dark: props.dark, a: props.a, b: props.b, c: props.c, gr: props.gr }),
    style: { width: w + 'px', height: h + 'px', display: 'block' },
  });
}

// GUARDIAN — module-level, immune to component lifecycle. Any tagged canvas that is connected, on
// screen, and hasn't ticked in 1.7s gets its loop (re)bound from its serialized args; detached
// canvases get their loops stopped. This is what guarantees the star always burns.
if (typeof window !== 'undefined' && !window.__afGuardian) {
  window.__afGuardian = setInterval(() => {
    document.querySelectorAll('canvas[data-af]').forEach((cv) => {
      if (!cv.isConnected) { if (cv.__afStop) cv.__afStop(); return; }
      if (performance.now() - (cv.__afTick || 0) < 1700) return;
      const r = cv.getBoundingClientRect();
      if (!(r.width > 0 && r.bottom > 0 && r.right > 0 && r.top < (window.innerHeight || 1e9) && r.left < (window.innerWidth || 1e9))) return;
      let args = null; try { args = JSON.parse(cv.getAttribute('data-af-args') || 'null'); } catch (e) {}
      startField(cv, args || {});
    });
  }, 1200);
}

window.AmbientField = AmbientField;
