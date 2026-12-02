/* Riziki · area model ("See it as a model").
 * The selected scan drawn as a small low-poly diorama on a canvas, in the browser: no 3D library, no server.
 *   ground   the area's own outline and hills (free elevation tiles: Tilezen terrarium, AWS open data);
 *            grey where the model can't judge
 *   trees    our own low-poly Prosopis where the scan maps it, more where it's thicker, in growth stages
 *            (seedling, young bush, thicket shrub, tree) that follow the height; flat-topped "other trees"
 *            where the height map sees canopy the scan doesn't call Prosopis; a 1.7 m person for scale
 *   heights  from the tree-height estimate if there is one. Until heights are pinned down (lidar or crews'
 *            measurements: o.pinned), they show as a range: a slider and faint outlines at the tallest
 *   seasons  with two seasons compared (o.before, o.change): Before / After, stumps where cleared, young
 *            plants where new
 * app.js calls RizikiModel.open(o) with the scan, heights and words it already has (openModel there). */
(() => {
  "use strict";
  const MAX_TILES = 52, MAX_TREES = 6500, PERSON_M = 1.7, M_PER_UNIT = 11;   // trees: 11 m = one square tall
  const DEM = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";
  const USUAL = [3, 6];   // Prosopis in Kenya: usually 3-5 m, to 6 m or more (ICRAF, Useful trees and shrubs for
                          // Kenya); up to 15 m (EAFRINET)
  const SAND = [240, 234, 218], SOIL = [214, 196, 162];
  const mix = (a, b, k) => a.map((x, i) => x + (b[i] - x) * k);
  const GROUND = { 0: SAND, 1: mix(SAND, [216, 207, 138], 0.35), 2: mix(SAND, [168, 147, 0], 0.22),
                   3: mix(SAND, [72, 69, 0], 0.2), 9: [206, 207, 202] };        // the map's density colours, faint
  const CLEARED = mix(SAND, [140, 100, 66], 0.45), SPREAD = mix(SAND, [180, 69, 31], 0.2), STUMP_M = 0.9;  // bare earth;
                                                         // new spread in the change map's rust, faint
  const L = unit([-1, -1, 1.25]), FLAT = L[2];          // towards the sun: north-west, high
  const ROT = [(x, y) => [x, y], (x, y, S) => [S.R - y, x], (x, y, S) => [S.C - x, S.R - y], (x, y, S) => [y, S.C - x]];
  const FRONT = [[[0, 1], [1, 0]], [[-1, 0], [0, 1]], [[0, -1], [-1, 0]], [[1, 0], [0, -1]]];   // [dr, dc] facing us
  const fmt = (x) => Math.round(x).toLocaleString("en-GB");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function unit(v) { const n = Math.hypot(...v); return v.map((x) => x / n); }
  const rgb = (c, k = 1) => `rgb(${c.map((x) => Math.max(0, Math.min(255, Math.round(x * k)))).join(",")})`;
  const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : null);
  function rng(seed) {                                    // mulberry32: the same trees every time
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ------------------------------------------------------------------ what stands on each square
  // Cells are grouped f x f into squares, so a whole frame (100 x 100 cells) draws as 50 x 50.
  function prepare(o, mode) {
    const { rows: R0, cols: C0 } = o.grid, H = o.height, before = mode === "before";
    const codes = before ? o.before.codes : o.grid.codes, change = mode === "after" ? o.change?.codes : null;
    const f = Math.max(1, Math.ceil(Math.max(R0, C0) / MAX_TILES)), R = Math.ceil(R0 / f), C = Math.ceil(C0 / f);
    const S = { R, C, f, R0, C0, tileM: Math.sqrt((o.cellHa || 1.2308) * 1e4) * f, tiles: new Array(R * C).fill(null) };
    const allP = [], sum = { cells: 0, unsure: 0, thick: [0, 0, 0], all: [0, 0, 0] };
    for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
      const n = [0, 0, 0, 0, 0], pH = [], oH = [];
      let cells = 0, oCov = 0, gone = 0, fresh = 0;
      for (let i = r * f; i < Math.min(R0, r * f + f); i++) for (let j = c * f; j < Math.min(C0, c * f + f); j++) {
        const k = i * C0 + j, cls = codes[k] === "9" ? 4 : "0123".indexOf(codes[k]);
        if (cls < 0) continue;                             // outside a drawn area, or no picture
        cells++;
        n[cls]++;
        if (change) { gone += change[k] === "c"; fresh += change[k] === "n"; }
        sum.all[0] += j; sum.all[1] += i; sum.all[2]++;
        if (cls === 3) { sum.thick[0] += j; sum.thick[1] += i; sum.thick[2]++; }
        if (!H || H.cover[k] == null) continue;
        if (cls >= 1 && cls <= 3 && H.cover[k] >= 5 && H.tree_m[k] >= 1) pH.push(H.tree_m[k]);
        else if (cls === 0 && H.cover[k] >= 10 && H.tree_m[k] >= 2) { oH.push(H.tree_m[k]); oCov += H.cover[k]; }
      }
      if (!cells) continue;
      sum.cells += cells;
      sum.unsure += n[4];
      allP.push(...pH);
      const p = n[1] + n[2] + n[3];
      const kind = n[4] * 2 > cells ? 9 : p * 2 >= cells ? (n[3] >= Math.max(n[2], n[1]) ? 3 : n[2] >= n[1] ? 2 : 1) : 0;
      S.tiles[r * C + c] = { r, c, kind, dens: (n[1] + 2 * n[2] + 3 * n[3]) / cells, ph: median(pH),
                             oh: median(oH), ocov: oCov / cells, cleared: gone / cells, fresh: fresh / cells,
                             young: p ? fresh / p : 0 };
    }
    S.sum = sum;
    S.mode = mode;
    S.older = o.change?.older;
    S.typRead = median(allP);
    S.read = o.heightTypical ?? S.typRead;
    plant(S, o);
    S.Z = new Float32Array((R + 1) * (C + 1));
    const jit = rng(R * 131 + C);                          // a little unevenness: the low-poly look
    for (let i = 0; i < S.Z.length; i++) S.Z[i] = (jit() - 0.5) * 0.1;
    S.base = -Math.max(0.45, 0.035 * Math.max(R, C));     // the slab's foot
    S.hill = 0;
    landmarks(S);
    return S;
  }

  // Trees on each square: where, which kind, and the range of heights each could be (m).
  function plant(S, o) {
    const H = o.height, lid = o.lidar, up = lid ? Math.abs(lid.p99_bias_m) : o.mae || 3;
    // How many plants a square holds: a thick stand closes its canopy, a thin one leaves ground between, and bigger
    // plants (wider crowns: about 1.2, 1.6 and 1.85 times their height, young to tree) mean fewer of them.
    const fit = (h, wide, most) => Math.min(most, 1.1 / (0.785 * (wide(h) * h / M_PER_UNIT) ** 2));
    const pw = (h) => (h < 2.6 ? 1.17 : h < 5 ? 1.6 : 1.85), ow = () => 1.5;
    let total = 0;
    for (const t of S.tiles) {
      if (!t) continue;
      t.fitP = fit(H ? t.ph ?? S.typRead ?? 4 : 4, pw, 8);
      t.fitO = H && t.oh ? fit(t.oh, ow, 6) : 0;
      total += t.dens / 3 * t.fitP + t.ocov / 100 * t.fitO;
    }
    const keep = Math.min(1, MAX_TREES / Math.max(1, total));
    S.trees = 0;
    S.maxM = 0;
    for (const t of S.tiles) {
      if (!t) continue;
      const rnd = rng(t.r * 92821 + t.c * 689287 + 7);
      const nP = Math.max(0, Math.round(t.dens / 3 * t.fitP * keep + rnd() * 0.6 - 0.3));
      const nO = Math.round(t.ocov / 100 * t.fitO * keep), nNew = Math.round(nP * t.young);
      t.trees = [];
      for (let i = 0; i < nP + nO; i++) {
        const other = i >= nP, v = 0.78 + 0.44 * rnd(), read = other ? t.oh : t.ph ?? S.typRead;
        let lo, hi;
        if (!H || read == null) { lo = USUAL[0] * v; hi = USUAL[1] * v; }   // no estimate: the usual size
        else if (o.pinned) lo = hi = read * v;
        else if (lid) { lo = read * v; hi = lo + up; }    // the height map reads low: up to the lidar gap taller
        else { lo = Math.max(1, read * v - up); hi = read * v + up; }
        lo = Math.max(1.2, lo); hi = Math.max(lo, hi);
        S.maxM = Math.max(S.maxM, hi);
        t.trees.push({ x: t.c + 0.14 + 0.72 * rnd(), y: t.r + 0.14 + 0.72 * rnd(), other, lo, hi,
                       v: Math.floor(rnd() * 4), fresh: i < nNew });
      }
      t.stumps = t.cleared < 0.3 ? [] : Array.from({ length: Math.round(t.cleared * 6) },
        () => ({ x: t.c + 0.14 + 0.72 * rnd(), y: t.r + 0.14 + 0.72 * rnd(), v: Math.floor(rnd() * 4) }));
      S.trees += t.trees.length;
    }
    S.ranged = !o.pinned;
    S.t0 = !H ? 1 / 3 : o.pinned ? 0 : lid ? Math.abs(lid.mean_bias_m) / up : 0.5;   // start at the likely height
    S.band = { up, H: !!H, lid };
  }

  // One square to pin each label on: the middle of the biggest patch of its kind. And where the person stands.
  function landmarks(S) {
    const kinds = { thick: (t) => t.kind === 3 && t.fresh < 0.5, thinner: (t) => t.kind === 1 || t.kind === 2,
                    open: (t) => t.kind === 0 && !t.trees.length && t.cleared < 0.3, unsure: (t) => t.kind === 9,
                    other: (t) => t.trees.filter((x) => x.other).length >= 2,
                    cleared: (t) => t.cleared >= 0.5, fresh: (t) => t.fresh >= 0.5 };
    const live = S.tiles.filter(Boolean), mid = [S.C / 2, S.R / 2];
    S.reps = {};
    for (const [k, is] of Object.entries(kinds)) {
      const mine = live.filter(is);
      if (mine.length < Math.max(3, (k === "cleared" || k === "fresh" ? 0.01 : 0.04) * live.length)) continue;
      const at = new Set(mine.map((t) => t.r * S.C + t.c));
      let best = null, score = -1;
      for (const t of mine) {
        let n = 0;
        for (let dr = -3; dr <= 3; dr++) for (let dc = -3; dc <= 3; dc++) n += at.has((t.r + dr) * S.C + t.c + dc) ? 1 : 0;
        const s = n - Math.hypot(t.c - mid[0], t.r - mid[1]) * 0.01;
        if (s > score) { score = s; best = t; }
      }
      S.reps[k] = best;
    }
  }

  // ------------------------------------------------------------------ hills
  // Ground height at each square's corners from terrarium tiles (RGB-coded metres), fetched once. Offline: flat.
  async function relief(o, S) {
    const { s, w, n, e } = o.grid.bounds, z = Math.max(8, Math.min(14, Math.floor(Math.log2(360 / Math.max(e - w, 1e-4)))));
    const N = 2 ** z, tx = (lon) => (lon + 180) / 360 * N;
    const ty = (lat) => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * N; };
    const x0 = Math.floor(tx(w)), x1 = Math.floor(tx(e)), y0 = Math.floor(ty(n)), y1 = Math.floor(ty(s));
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 9) return false;
    const cv = document.createElement("canvas");
    cv.width = (x1 - x0 + 1) * 256;
    cv.height = (y1 - y0 + 1) * 256;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    const one = (x, y) => new Promise((ok, no) => {
      const im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = () => { ctx.drawImage(im, (x - x0) * 256, (y - y0) * 256); ok(); };
      im.onerror = no;
      im.src = `${DEM}/${z}/${x}/${y}.png`;
    });
    const all = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) all.push(one(x, y));
    try {
      await Promise.race([Promise.all(all), new Promise((_, no) => setTimeout(() => no(new Error("slow")), 6000))]);
    } catch (err) { return false; }
    const px = ctx.getImageData(0, 0, cv.width, cv.height).data, E = new Float32Array(S.Z.length);
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i <= S.R; i++) for (let j = 0; j <= S.C; j++) {
      const lat = n - (n - s) * Math.min(i * S.f, S.R0) / S.R0, lon = w + (e - w) * Math.min(j * S.f, S.C0) / S.C0;
      const X = Math.min(cv.width - 1, Math.max(0, Math.floor((tx(lon) - x0) * 256)));
      const Y = Math.min(cv.height - 1, Math.max(0, Math.floor((ty(lat) - y0) * 256)));
      const k = (Y * cv.width + X) * 4, m = px[k] * 256 + px[k + 1] + px[k + 2] / 256 - 32768;
      E[i * (S.C + 1) + j] = m;
      lo = Math.min(lo, m);
      hi = Math.max(hi, m);
    }
    const span = (hi - lo) / S.tileM;                     // hills 2x steeper, but never a wall
    S.hill = span > 0 ? Math.min(2, 0.16 * Math.max(S.R, S.C) / span) : 0;
    S.reliefM = hi - lo;
    S.E = E;                                               // metres: for the slope where a kiln would stand
    for (let i = 0; i < E.length; i++) S.Z[i] += (E[i] - lo) / S.tileM * S.hill;
    return true;
  }

  // ------------------------------------------------------------------ drawing
  function camera(S, view, W, H) {
    const rot = ROT[view];
    const raw = (x, y, z) => { const [u, v] = rot(x, y, S); return [(u - v) * 0.866, (u + v) * 0.5 - z * 0.82]; };
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    const top = S.maxM / M_PER_UNIT;
    for (const t of S.tiles) {
      if (!t) continue;
      for (const [dr, dc] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
        const z = S.Z[(t.r + dr) * (S.C + 1) + t.c + dc];
        for (const zz of [z + top, S.base]) {
          const [X, Y] = raw(t.c + dc, t.r + dr, zz);
          x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y);
        }
      }
    }
    const s = Math.min((W - 48) / (x1 - x0), (H - 64) / (y1 - y0));
    const ox = (W - (x1 - x0) * s) / 2 - x0 * s, oy = (H - (y1 - y0) * s) / 2 - y0 * s + 10;
    return { s, P: (x, y, z) => { const [X, Y] = raw(x, y, z); return [ox + X * s, oy + Y * s]; },
             depth: (x, y) => { const [u, v] = rot(x, y, S); return u + v; } };
  }

  function poly(ctx, pts, fill, stroke) {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); }
  }

  // Draws the model with trees at t (0 = the lowest each could be, 1 = the tallest). full = shadows and outlines.
  function draw(cv, S, view, t, full, steep) {
    const dpr = cv._dpr, W = cv.width / dpr, H = cv.height / dpr, ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const cam = camera(S, view, W, H), { P, s } = cam, C1 = S.C + 1, V = 0.82 * s;
    const px = Math.min(256, Math.max(32, 2 ** Math.ceil(Math.log2(Math.max(1, S.maxM / M_PER_UNIT * V * dpr)))));
    const spr = (kind, v) => sprite(kind, v, view, px);
    const z = (r, c) => S.Z[r * C1 + c];
    const groundAt = (x, y) => {
      const r = Math.min(S.R - 1, Math.floor(y)), c = Math.min(S.C - 1, Math.floor(x)), fy = y - r, fx = x - c;
      return (z(r, c) * (1 - fx) + z(r, c + 1) * fx) * (1 - fy) + (z(r + 1, c) * (1 - fx) + z(r + 1, c + 1) * fx) * fy;
    };
    const at = (r, c) => (r >= 0 && c >= 0 && r < S.R && c < S.C ? S.tiles[r * S.C + c] : null);
    const order = S.tiles.filter(Boolean).sort((a, b) => cam.depth(a.c + 0.5, a.r + 0.5) - cam.depth(b.c + 0.5, b.r + 0.5));
    const [cx, cy] = P(...(S.mid || [S.C / 2, S.R / 2]), S.base);   // a soft shadow under the slab
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(W, H) * 0.45);
    g.addColorStop(0, "rgba(60,55,30,.18)");
    g.addColorStop(1, "rgba(60,55,30,0)");
    ctx.save(); ctx.translate(cx, cy); ctx.scale(1, 0.42); ctx.translate(-cx, -cy);
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, Math.max(W, H) * 0.45, 0, 7); ctx.fill(); ctx.restore();
    ctx.lineWidth = 0.6;
    ctx.lineJoin = "round";
    const person = S.person?.[view];
    for (const T of order) {
      const { r, c } = T;
      for (const [dr, dc] of FRONT[view]) {               // the slab's sides, where the model ends
        if (at(r + dr, c + dc)) continue;
        const e = dc === 1 ? [[r, c + 1], [r + 1, c + 1]] : dc === -1 ? [[r, c], [r + 1, c]]
          : dr === 1 ? [[r + 1, c], [r + 1, c + 1]] : [[r, c], [r, c + 1]];
        const k = 0.74 + 0.36 * Math.max(0, dc * L[0] + dr * L[1]) + 0.06 * (dc ? 1 : 0);
        const col = rgb(SOIL, k);
        poly(ctx, [P(e[0][1], e[0][0], z(...e[0])), P(e[1][1], e[1][0], z(...e[1])),
                   P(e[1][1], e[1][0], S.base), P(e[0][1], e[0][0], S.base)], col, col);
      }
      const a = [c, r, z(r, c)], b = [c + 1, r, z(r, c + 1)], d = [c + 1, r + 1, z(r + 1, c + 1)], q = [c, r + 1, z(r + 1, c)];
      let ground = T.cleared >= 0.5 ? CLEARED : T.fresh >= 0.5 ? SPREAD : GROUND[T.kind];
      if (steep && slopeOf(S, T) > KILN_SLOPE) ground = mix(ground, [214, 74, 52], 0.5);   // too steep for a kiln
      for (const [p1, p2, p3] of [[a, b, d], [a, d, q]]) {  // two flat-shaded triangles: the faceted ground
        const u = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]], v = [p3[0] - p1[0], p3[1] - p1[1], p3[2] - p1[2]];
        const nn = unit([u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]);
        const col = rgb(ground, Math.max(0.66, Math.min(1.12, 1 + 0.9 * (nn[0] * L[0] + nn[1] * L[1] + nn[2] * L[2] - FLAT))));
        poly(ctx, [P(...p1), P(...p2), P(...p3)], col, col);
      }
      if (!T.trees.length && !T.stumps.length && T !== person && T !== S.kiln) continue;
      for (const st of T.stumps) {
        const [X, Y] = P(st.x, st.y, groundAt(st.x, st.y));
        stamp(ctx, spr("stump", st.v), X, Y, STUMP_M / M_PER_UNIT * V, 1);
      }
      const spots = T.trees.map((tr) => {
        const [X, Y] = P(tr.x, tr.y, groundAt(tr.x, tr.y)), h = tr.lo + t * (tr.hi - tr.lo);
        return { tr, d: cam.depth(tr.x, tr.y), X, Y, h, Hp: h / M_PER_UNIT * V, ghost: tr.hi / M_PER_UNIT * V };
      });
      if (T === S.kiln) {                                  // the kiln, in among its square's trees
        const [X, Y] = P(c + 0.5, r + 0.5, groundAt(c + 0.5, r + 0.5));
        spots.push({ kiln: true, d: cam.depth(c + 0.5, r + 0.5), X, Y, Hp: mesh("kiln", 0).top / M_PER_UNIT * V });
      }
      spots.sort((p, q2) => p.d - q2.d);
      if (full) {
        ctx.fillStyle = "rgba(70,60,30,.13)";
        for (const p of spots) {
          const w = p.Hp * (p.kiln ? 0.75 : p.tr.other ? 0.55 : 0.42);
          ctx.beginPath(); ctx.ellipse(p.X + w * 0.3, p.Y + w * 0.06, w, w * 0.4, 0, 0, 7); ctx.fill();
        }
      }
      for (const p of spots) {
        if (p.kiln) { stamp(ctx, spr("kiln", 0), p.X, p.Y, p.Hp, 1); continue; }
        if (full && S.ranged && !p.tr.other && p.ghost - p.Hp > 1.5) {
          stamp(ctx, spr(stage(p.tr.hi, T, p.tr.fresh), p.tr.v), p.X, p.Y, p.ghost, 0.13);  // as tall as it may be
        }
        stamp(ctx, spr(p.tr.other ? "acacia" : stage(p.h, T, p.tr.fresh), p.tr.v), p.X, p.Y, p.Hp, 1);
      }
      if (T === person) {
        const [X, Y] = P(c + 0.5, r + 0.5, groundAt(c + 0.5, r + 0.5));
        human(ctx, X, Y, PERSON_M / M_PER_UNIT * V);
      }
    }
    compass(ctx, cam, S);
    return cam;
  }

  // Up close: the same model cut down to NEAR x NEAR squares around (r0, c0), a small block of its own.
  const NEAR = 6;
  function closeUp(S, r0, c0) {
    const ra = Math.max(0, Math.min(S.R - NEAR, r0 - NEAR / 2)), ca = Math.max(0, Math.min(S.C - NEAR, c0 - NEAR / 2));
    const sub = Object.create(S), C1 = S.C + 1;
    sub.tiles = S.tiles.map((t) => (t && t.r >= ra && t.r < ra + NEAR && t.c >= ca && t.c < ca + NEAR ? t : null));
    let lo = Infinity;
    for (let r = ra; r <= Math.min(S.R, ra + NEAR); r++) for (let c = ca; c <= Math.min(S.C, ca + NEAR); c++) lo = Math.min(lo, S.Z[r * C1 + c]);
    sub.base = lo - 0.5;
    sub.mid = [ca + NEAR / 2, ra + NEAR / 2];
    sub.near = [r0, c0];
    landmarks(sub);
    personSpot(sub);
    return sub;
  }

  // The square under a point on the canvas: the front-most whose top contains it.
  function pick(cam, S, x, y) {
    const C1 = S.C + 1;
    let best = null, d = -Infinity;
    for (const t of S.tiles) {
      if (!t) continue;
      const q = [[t.c, t.r], [t.c + 1, t.r], [t.c + 1, t.r + 1], [t.c, t.r + 1]].map(([c, r]) => cam.P(c, r, S.Z[r * C1 + c]));
      let inside = false;
      for (let i = 0, j = 3; i < 4; j = i++) {
        if ((q[i][1] > y) !== (q[j][1] > y) && x < (q[j][0] - q[i][0]) * (y - q[i][1]) / (q[j][1] - q[i][1]) + q[i][0]) inside = !inside;
      }
      if (inside && cam.depth(t.c + 0.5, t.r + 0.5) > d) { d = cam.depth(t.c + 0.5, t.r + 0.5); best = t; }
    }
    return best;
  }

  // ------------------------------------------------------------------ low-poly plants
  // Our own plants, built from botanical descriptions, not copied from any model. Prosopis juliflora: many-stemmed,
  // sinuous and twisted, a spreading crown with long drooping branches, mostly shrubby (FAO; IUCN GISD); grown, a
  // short trunk and a large open crown (ICRAF Agroforestree), straw-yellow pods. Seeded: a variant always looks the
  // same. A plant is 1 tall; faces are flat polygons with a colour, wound to face outwards.
  const LEAF = [108, 150, 52], YOUNG = [134, 172, 74], BARK = [122, 98, 74], POD = [226, 198, 112], CUT = [226, 196, 146];
  const DULL = [164, 168, 132], DBARK = [114, 104, 88];
  // A kiln wants gentle ground: under 10% slope, as for the Big Box biochar kiln (Wilson et al., JoVE 2023).
  const KILN_SLOPE = 0.1;
  const STEEL = [78, 78, 76], STEEL_D = [54, 54, 52], GALV = [170, 172, 166], TYRE = [50, 48, 46], FIRE = [236, 122, 42],
        CHAR = [42, 42, 40];
  const MESH = new Map(), SPRITE = new Map();
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

  // Which plant stands for a tree h m tall: seedling, young bush, a many-stemmed shrub, then a tree. Thick stands
  // stay shrubby longer; Prosopis new since the older season is young.
  const stage = (h, T, fresh) => (h < 1.1 ? "seedling" : fresh || h < 2.6 ? "young" : h < (T.kind === 3 ? 7 : 5) ? "shrub" : "tree");

  function mesh(kind, v) {
    const key = kind + v;
    if (MESH.has(key)) return MESH.get(key);
    const r = rng(9973 * (v + 1) + kind.length * 131 + kind.charCodeAt(0)), F = [];
    const jit = (a, b) => a + (b - a) * r();
    const face = (pts, col, ctr) => {
      let n = unit(cross(pts[1].map((x, i) => x - pts[0][i]), pts[2].map((x, i) => x - pts[0][i])));
      const m = [0, 1, 2].map((i) => pts.reduce((a, p) => a + p[i], 0) / pts.length);
      if (n[0] * (m[0] - ctr[0]) + n[1] * (m[1] - ctr[1]) + n[2] * (m[2] - ctr[2]) < 0) {
        pts = [...pts].reverse();
        n = n.map((x) => -x);
      }
      F.push({ pts, col, n });
    };
    const stem = (a, b, ra, rb, col = BARK, cap = null) => {          // a tapered four-sided prism
      const t = unit(b.map((x, i) => x - a[i])), e1 = unit(cross(t, Math.abs(t[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
      const e2 = cross(t, e1), tw = r() * Math.PI, ctr = a.map((x, i) => (x + b[i]) / 2);
      const ring = (p, rr) => [0, 1, 2, 3].map((i) => {
        const q = tw + i * Math.PI / 2;
        return p.map((x, k) => x + (e1[k] * Math.cos(q) + e2[k] * Math.sin(q)) * rr);
      });
      const A = ring(a, ra), B = ring(b, rb);
      for (let i = 0; i < 4; i++) face([A[i], A[(i + 1) % 4], B[(i + 1) % 4], B[i]], col, ctr);
      if (cap) face(B, cap, ctr);
    };
    const clump = (c, rx, rz, col = LEAF) => {                         // leaves: a jittered double cone
      const n = 6, k = jit(0.9, 1.08), cc = col.map((x) => x * k);
      const top = [c[0] + jit(-0.2, 0.2) * rx, c[1] + jit(-0.2, 0.2) * rx, c[2] + rz * jit(0.8, 1.1)];
      const bot = [c[0], c[1], c[2] - rz * jit(0.6, 0.9)];
      const ring = Array.from({ length: n }, (_, i) => {
        const q = (i + jit(-0.25, 0.25)) / n * 2 * Math.PI, rr = rx * jit(0.75, 1.15);
        return [c[0] + Math.cos(q) * rr, c[1] + Math.sin(q) * rr, c[2] + rz * jit(-0.2, 0.2)];
      });
      for (let i = 0; i < n; i++) {
        face([top, ring[i], ring[(i + 1) % n]], cc, c);
        face([bot, ring[(i + 1) % n], ring[i]], cc, c);
      }
    };
    const prism = (a, b, rad, n, col, capCol = col) => {             // an n-sided cylinder, both ends closed
      const t = unit(b.map((x, i) => x - a[i])), e1 = unit(cross(t, Math.abs(t[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
      const e2 = cross(t, e1), ctr = a.map((x, i) => (x + b[i]) / 2);
      const ring = (p) => Array.from({ length: n }, (_, i) => {
        const q = (i + 0.5) / n * 2 * Math.PI;
        return p.map((x, k) => x + (e1[k] * Math.cos(q) + e2[k] * Math.sin(q)) * rad);
      });
      const A = ring(a), B = ring(b);
      for (let i = 0; i < n; i++) face([A[i], A[(i + 1) % n], B[(i + 1) % n], B[i]], col, ctr);
      face(A, capCol, ctr);
      face(B, capCol, ctr);
    };
    const box = (x0, x1, y0, y1, z0, z1, col) => {
      const v = (i) => [i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0], ctr = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
      for (const q of [[0, 1, 3, 2], [4, 5, 7, 6], [0, 1, 5, 4], [2, 3, 7, 6], [0, 2, 6, 4], [1, 3, 7, 5]]) face(q.map(v), col, ctr);
    };
    const around = (k, n, lean, z) => { const q = (k + jit(-0.3, 0.3)) / n * 2 * Math.PI; return [Math.cos(q) * lean, Math.sin(q) * lean, z]; };
    if (kind === "seedling") {
      for (let i = 0, n = r() < 0.5 ? 1 : 2; i < n; i++) {
        const top = [jit(-0.08, 0.08), jit(-0.08, 0.08), jit(0.55, 0.75)];
        stem([0, 0, 0], top, 0.025, 0.012);
        clump([top[0], top[1], top[2] + 0.06], jit(0.14, 0.2), 0.1, YOUNG);
      }
      clump([jit(-0.1, 0.1), jit(-0.1, 0.1), 0.32], 0.12, 0.08, YOUNG);
    } else if (kind === "young") {                         // a few stems from the ground, a rounded crown
      const n = r() < 0.5 ? 3 : 4;
      for (let i = 0; i < n; i++) {
        const top = around(i, n, jit(0.18, 0.3), jit(0.55, 0.7));
        stem([0, 0, 0], top, 0.03, 0.015);
        clump([top[0] * 1.15, top[1] * 1.15, top[2] + 0.04], jit(0.2, 0.26), jit(0.13, 0.17), YOUNG);
      }
      clump([0, 0, jit(0.78, 0.86)], 0.22, 0.14, YOUNG);
      clump(around(r() * 4, 4, 0.36, 0.3), 0.18, 0.1, YOUNG);
    } else if (kind === "shrub") {                         // many zigzag stems, the crown drooping to the ground
      const n = 4 + Math.floor(r() * 3);
      for (let i = 0; i < n; i++) {
        const mid = around(i, n, jit(0.12, 0.18), jit(0.3, 0.4)), top = around(i + 0.2, n, jit(0.32, 0.42), jit(0.62, 0.78));
        stem([0, 0, 0], mid, 0.035, 0.026);
        stem(mid, top, 0.026, 0.014);
        clump([top[0], top[1], top[2] + 0.04], jit(0.2, 0.27), jit(0.13, 0.17));
        clump(around(i + 0.5, n, jit(0.5, 0.62), jit(0.22, 0.36)), jit(0.18, 0.24), jit(0.1, 0.13), LEAF.map((x) => x * 0.92));
      }
      clump([0, 0, jit(0.86, 0.95)], 0.24, 0.14);
    } else if (kind === "tree") {                          // a short twisted trunk, a big open crown, drooping edges
      const p1 = [jit(-0.04, 0.04), jit(-0.04, 0.04), 0.18], p2 = [jit(-0.06, 0.06), jit(-0.06, 0.06), jit(0.32, 0.38)];
      stem([0, 0, 0], p1, 0.06, 0.05);
      stem(p1, p2, 0.05, 0.042);
      const m = r() < 0.5 ? 3 : 4;
      for (let i = 0; i < m; i++) {
        const end = around(i, m, jit(0.38, 0.5), jit(0.6, 0.7));
        stem(p2, end, 0.035, 0.02);
        clump([end[0], end[1], end[2] + 0.05], jit(0.24, 0.3), jit(0.11, 0.14));
        clump(around(i + 0.5, m, jit(0.62, 0.72), jit(0.46, 0.56)), jit(0.2, 0.26), jit(0.09, 0.12), LEAF.map((x) => x * 0.9));
        for (let k = 0; k < 2; k++) {                      // pods, hanging under the crown
          const p = around(i + jit(0, 1), m, jit(0.3, 0.6), jit(0.44, 0.52));
          stem(p, [p[0] + 0.02, p[1], p[2] - 0.08], 0.012, 0.008, POD);
        }
      }
      for (let k = 0; k < 2; k++) clump([jit(-0.12, 0.12), jit(-0.12, 0.12), jit(0.82, 0.9)], 0.26, 0.12);
    } else if (kind === "acacia") {                        // other trees: one trunk, a flat umbrella crown
      const top = [jit(-0.03, 0.03), jit(-0.03, 0.03), 0.45];
      stem([0, 0, 0], top, 0.045, 0.035, DBARK);
      for (let i = 0; i < 3; i++) stem(top, around(i, 3, jit(0.25, 0.35), jit(0.72, 0.8)), 0.03, 0.018, DBARK);
      for (let i = 0; i < 6; i++) clump(around(i, 6, i ? jit(0.3, 0.5) : 0, jit(0.86, 0.94)), jit(0.24, 0.3), 0.06, DULL);
    } else if (kind === "kiln") {                          // in metres: a mobile biochar retort on a twin-axle trailer
      box(-2, 2, -0.9, 0.9, 0.55, 0.68, GALV);                                       // the trailer's 4 m deck
      for (const x of [-0.42, 0.42]) for (const y of [-1.05, 1.05]) prism([x, y - 0.11, 0.32], [x, y + 0.11, 0.32], 0.32, 8, TYRE, GALV);
      for (const y of [-1, 1]) box(-0.85, 0.85, y < 0 ? -1.18 : 0.92, y < 0 ? -0.92 : 1.18, 0.66, 0.7, GALV);
      for (const y of [-0.5, 0.5]) stem([2, y, 0.6], [3.1, 0, 0.45], 0.05, 0.04, GALV);  // drawbar
      for (const y of [-0.55, 0.42]) box(-1.4, 0.9, y, y + 0.13, 0.68, 0.84, STEEL_D);    // skids
      prism([-1.35, 0, 1.5], [0.85, 0, 1.5], 0.68, 8, STEEL, STEEL_D);              // the 3 m³ steel barrel
      prism([0.85, 0, 1.5], [0.93, 0, 1.5], 0.58, 8, STEEL_D, [92, 88, 82]);         // its loading door
      stem([0.95, -0.3, 1.5], [0.95, 0.3, 1.5], 0.025, 0.025, GALV);
      box(-2, -1.35, -0.55, 0.55, 0.68, 1.45, STEEL_D);                              // the firebox, burning
      box(-2.06, -2, -0.22, 0.22, 0.86, 1.27, FIRE);
      prism([-1.68, 0, 1.45], [-1.68, 0, 3.7], 0.13, 6, STEEL_D);                    // the stack, a rain cap
      prism([-1.68, 0, 3.76], [-1.68, 0, 3.84], 0.24, 6, STEEL_D);
      for (const [x, z] of [[0, 0.09], [0.2, 0.09], [0.4, 0.09], [0.1, 0.26], [0.3, 0.26], [0.2, 0.43]]) {   // cut Prosopis
        prism([x + jit(-0.05, 0.05), 1.6, z], [x + jit(-0.12, 0.12), 3, z], jit(0.07, 0.09), 6, BARK, CUT);
      }
      const top = [-0.9, 2.3, 0.55], ring = Array.from({ length: 7 }, (_, i) => {            // a heap of biochar
        const q = i / 7 * 2 * Math.PI;
        return [-0.9 + Math.cos(q) * jit(0.65, 0.8), 2.3 + Math.sin(q) * jit(0.65, 0.8), 0];
      });
      for (let i = 0; i < 7; i++) face([top, ring[i], ring[(i + 1) % 7]], CHAR, [-0.9, 2.3, 0.1]);
    } else {                                               // a stump: the stems cut near the ground
      const n = 3 + Math.floor(r() * 3);
      for (let i = 0; i < n; i++) stem(around(i, n, 0.08, 0), around(i, n, 0.12, jit(0.6, 1)), 0.07, 0.06, BARK, CUT);
    }
    let top = 0;
    for (const f of F) for (const p of f.pts) top = Math.max(top, p[2]);
    for (const f of F) f.pts = f.pts.map((p) => p.map((x) => x / top));
    F.top = top;                                           // the kiln's height in metres
    MESH.set(key, F);
    return F;
  }

  // A plant drawn once for each way the model faces, then stamped: thousands of plants, thousands of drawImage calls.
  // px: the plant's height on the sprite, in device pixels.
  function sprite(kind, v, view, px) {
    if (SPRITE.px !== px) { SPRITE.clear(); SPRITE.px = px; }
    const key = `${kind}${v}|${view}`;
    if (SPRITE.has(key)) return SPRITE.get(key);
    const turn = [(x, y) => [x, y], (x, y) => [-y, x], (x, y) => [-x, -y], (x, y) => [y, -x]][view];
    const s = px / 0.82, faces = [];
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const f of mesh(kind, v)) {
      const [nu, nv] = turn(f.n[0], f.n[1]);
      if (nu + nv + f.n[2] < -0.05) continue;              // facing away from us
      const P = f.pts.map((p) => {
        const [u, w] = turn(p[0], p[1]);
        return [(u - w) * 0.866 * s, (u + w) * 0.5 * s - p[2] * 0.82 * s, u + w + p[2]];
      });
      const k = Math.max(0.68, Math.min(1.16, 0.7 + 0.5 * (f.n[0] * L[0] + f.n[1] * L[1] + f.n[2] * L[2])));
      faces.push({ P, d: P.reduce((a, p) => a + p[2], 0) / P.length, fill: rgb(f.col, k) });
      for (const [x, y] of P) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    }
    faces.sort((a, b) => a.d - b.d);
    const cv = document.createElement("canvas"), pad = 2;
    cv.width = Math.ceil(x1 - x0) + 2 * pad;
    cv.height = Math.ceil(y1 - y0) + 2 * pad;
    const ctx = cv.getContext("2d");
    ctx.translate(pad - x0, pad - y0);
    ctx.lineWidth = 0.6;
    ctx.lineJoin = "round";
    for (const f of faces) poly(ctx, f.P, f.fill, f.fill);
    const sp = { cv, ax: pad - x0, ay: pad - y0, h: px };   // ax, ay: where the plant's foot is
    SPRITE.set(key, sp);
    return sp;
  }

  function stamp(ctx, sp, X, Y, Hp, alpha) {
    const k = Hp / sp.h;
    ctx.globalAlpha = alpha;
    ctx.drawImage(sp.cv, X - sp.ax * k, Y - sp.ay * k, sp.cv.width * k, sp.cv.height * k);
    ctx.globalAlpha = 1;
  }

  function human(ctx, X, Y, Hp) {
    const u = Hp / 10;
    ctx.fillStyle = "rgba(70,60,30,.2)";
    ctx.beginPath(); ctx.ellipse(X + u, Y, 2.4 * u, 0.9 * u, 0, 0, 7); ctx.fill();
    ctx.strokeStyle = "#3a332c";
    ctx.lineWidth = Math.max(1, 1.1 * u);
    ctx.beginPath(); ctx.moveTo(X - 0.7 * u, Y); ctx.lineTo(X - 0.5 * u, Y - 4.6 * u);
    ctx.moveTo(X + 0.7 * u, Y); ctx.lineTo(X + 0.5 * u, Y - 4.6 * u); ctx.stroke();
    poly(ctx, [[X - 1.5 * u, Y - 4.4 * u], [X + 1.5 * u, Y - 4.4 * u], [X + 1.2 * u, Y - 7.9 * u], [X - 1.2 * u, Y - 7.9 * u]], "#b4451f");
    ctx.fillStyle = "#5a4636";
    ctx.beginPath(); ctx.arc(X, Y - 9 * u, 1.1 * u, 0, 7); ctx.fill();
    ctx.lineWidth = 0.6;
  }

  // Which way is north, as the model is turned.
  function compass(ctx, cam, S) {
    const [ax, ay] = cam.P(S.C / 2, S.R / 2, 0), [bx, by] = cam.P(S.C / 2, S.R / 2 - 1, 0);
    const k = Math.hypot(bx - ax, by - ay), dx = (bx - ax) / k, dy = (by - ay) / k, x = 34, y = 40;
    ctx.strokeStyle = ctx.fillStyle = "#484500";
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(x - dx * 12, y - dy * 12); ctx.lineTo(x + dx * 12, y + dy * 12); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x + dx * 15, y + dy * 15);
    ctx.lineTo(x + dx * 7 - dy * 5, y + dy * 7 + dx * 5); ctx.lineTo(x + dx * 7 + dy * 5, y + dy * 7 - dx * 5); ctx.fill();
    ctx.font = "600 12px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("N", x + dx * 26, y + dy * 26 + 4);
    ctx.textAlign = "left";
    ctx.lineWidth = 0.6;
  }

  // Labels pinned to the model, like little tags with a green dot.
  function labels(ctx, cam, S, t, W, typical, view) {
    const C1 = S.C + 1, z = (r, c) => S.Z[r * C1 + c], tops = [];
    const name = { thick: typical != null ? `Thick Prosopis · about ${typical} m` : "Thick Prosopis", thinner: "Thinner Prosopis",
                   open: "Open ground", unsure: "Can't judge here", other: "Other trees", cleared: `Cleared since ${S.older}`,
                   fresh: `New since ${S.older}` };
    const pick = S.mode === "after" && (S.reps.cleared || S.reps.fresh) ? ["cleared", "fresh"]
      : [S.reps.thick ? "thick" : "thinner", "open"];
    const reps = Object.entries(S.reps).filter(([k]) => (W >= 520 && !S.near) || pick.includes(k));
    for (const [k, T] of reps) {                           // a narrow screen or up close: the main two, and the person
      const tall = T.trees.length ? Math.max(...T.trees.map((x) => x.lo + t * (x.hi - x.lo))) / M_PER_UNIT : 0;
      const [X, Y] = cam.P(T.c + 0.5, T.r + 0.5, (z(T.r, T.c) + z(T.r + 1, T.c + 1)) / 2 + tall);
      tops.push({ X, Y, text: name[k] });
    }
    const T = S.person?.[view], K = S.kiln;
    if (T) {
      const [X, Y] = cam.P(T.c + 0.5, T.r + 0.5, (z(T.r, T.c) + z(T.r + 1, T.c + 1)) / 2 + PERSON_M / M_PER_UNIT * 1.05);
      tops.push({ X, Y, text: "A person, 1.7 m" });
    }
    if (K && S.tiles[K.r * S.C + K.c] === K && (W >= 520 || S.near)) {
      const [X, Y] = cam.P(K.c + 0.5, K.r + 0.5, (z(K.r, K.c) + z(K.r + 1, K.c + 1)) / 2 + mesh("kiln", 0).top / M_PER_UNIT * 0.7);
      const sl = slopeOf(S, K);
      tops.push({ X, Y, text: `A mobile kiln${sl == null ? "" : ` · ${Math.max(1, Math.round(sl * 100))}% slope`}` });
    }
    ctx.font = "500 12px system-ui, sans-serif";
    const boxes = [], hit = (x, y, w, h) => boxes.some((b) => x < b[0] + b[2] + 4 && x + w + 4 > b[0] && y < b[1] + b[3] + 4 && y + h + 4 > b[1]);
    for (const a of tops.sort((m, n) => m.Y - n.Y)) {
      const w = ctx.measureText(a.text).width + 30, h = 24;
      const place = (left, dy) => [Math.max(8, Math.min(W - w - 8, left ? a.X - 16 - w : a.X + 16)), Math.max(8, a.Y - 30 + dy)];
      let [bx, by] = place(a.X < W / 2, 0);
      for (const [left, dy] of [[a.X >= W / 2, 0], [a.X < W / 2, -30], [a.X < W / 2, 26], [a.X >= W / 2, -30], [a.X < W / 2, -60]]) {
        if (!hit(bx, by, w, h)) break;
        [bx, by] = place(left, dy);
      }
      boxes.push([bx, by, w, h]);
      ctx.strokeStyle = "rgba(38,66,39,.55)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(a.X, a.Y); ctx.lineTo(bx < a.X ? bx + w : bx, by + h / 2); ctx.stroke();
      ctx.fillStyle = "#fff";
      ctx.beginPath(); ctx.arc(a.X, a.Y, 3.5, 0, 7); ctx.fill(); ctx.stroke();
      ctx.save();
      ctx.shadowColor = "rgba(0,0,0,.12)"; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx, by, w, h, 12); else ctx.rect(bx, by, w, h);
      ctx.fill();
      ctx.restore();
      ctx.fillStyle = "#3ba55c";
      ctx.beginPath(); ctx.arc(bx + 12, by + h / 2, 4, 0, 7); ctx.fill();
      ctx.fillStyle = "#3a3a37";
      ctx.fillText(a.text, bx + 21, by + 16);
    }
  }

  // ------------------------------------------------------------------ words
  const SHARE = [[0.85, "nearly all"], [0.6, "most"], [0.4, "about half"], [0.28, "about a third"],
                 [0.18, "about a quarter"], [0.06, "some"], [0, "very little"]];
  const WIND = ["east", "south-east", "south", "south-west", "west", "north-west", "north", "north-east"];

  function people(m) {
    const n = Math.round(m / PERSON_M * 2) / 2;
    if (n < 1) return "under a person's height";
    const half = n % 1 ? "½" : "";
    return n === 1 ? "about one person tall" : `about ${Math.floor(n)}${half} people tall`;
  }

  // The typical Prosopis height shown at t, from the same typical height the panel gives (or the usual size).
  function typicalAt(S, t) {
    const r = S.read, up = S.band.up;
    if (!S.band.H) return Math.round((USUAL[0] + t * (USUAL[1] - USUAL[0])) * 2) / 2;
    if (r == null) return null;
    const [lo, hi] = !S.ranged ? [r, r] : S.band.lid ? [r, r + up] : [Math.max(1, r - up), r + up];
    return Math.round((lo + t * (hi - lo)) * 2) / 2;
  }

  function heightWords(o, S, t) {
    const now = typicalAt(S, t);
    if (now == null) return "No Prosopis to size here.";
    if (!S.band.H) {
      return `<b>${o.history ? "Heights aren't known for past years." : "No height estimate here yet."}</b> Trees are drawn
        at the usual size for Prosopis in Kenya, 3–5 m (${people(4)}); it can reach 15 m.${o.history ? ""
        : " Run Tree height to size them from satellite."} Shown: about ${now} m.`;
    }
    if (o.pinned) return `<b>Trees about ${now} m tall</b>, ${people(now)}: measured on the ground or by lidar.`;
    const read = typicalAt(S, 0), top = typicalAt(S, 1);
    return `<b>Trees about ${now} m tall</b> as shown, ${people(now)}. The height map reads them as about ${read} m,
      from photos of ${esc(o.heightDates || "2017–2020")}. ${S.band.lid
        ? `It read Kenyan woodland ${Math.abs(o.lidar.mean_bias_m).toFixed(1)}–${S.band.up.toFixed(1)} m low against lidar`
        : `It is typically ${S.band.up} m off`}, so they may be up to about ${top} m. Drag to see the range.`;
  }

  function words(o, S) {
    const before = S.mode === "before", ch = o.change, stats = before ? o.before.stats : o.stats;
    const a = stats.area_ha || {}, d = stats.density_ha || {}, cellHa = o.cellHa || 1.2308;
    const total = S.sum.cells * cellHa, pros = a.prosopis ?? (d.thick || 0) + (d.medium || 0) + (d.thin || 0);
    const share = SHARE.find(([k]) => pros / Math.max(total, 1) >= k)[1];
    const range = a.low != null ? `${fmt(a.low)}–${fmt(a.high)} ha` : `about ${fmt(pros)} ha`;
    const dsum = (d.thick || 0) + (d.medium || 0) + (d.thin || 0);
    let mix = dsum ? (d.thick / dsum >= 0.55 ? "Mostly thick stands" : d.thin / dsum >= 0.5 ? "Mostly thin, scattered Prosopis"
      : "A mix of thick and thinner stands") : "";
    const th = S.sum.thick, al = S.sum.all;
    if (mix && th[2] >= 20) {
      const dx = th[0] / th[2] - al[0] / al[2], dy = th[1] / th[2] - al[1] / al[2];
      mix += Math.hypot(dx, dy) > 0.08 * Math.max(S.R0, S.C0)
        ? `, thickest in the ${WIND[(Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) + 8) % 8]}` : ", spread across the area";
    }
    const unsure = S.sum.unsure / Math.max(1, S.sum.cells), st = before ? {} : o.status || {};
    const tileHa = S.tileM * S.tileM / 1e4;
    const since = ch ? `<li><b>${esc(ch.older)} to ${esc(ch.newer)}: about ${fmt(ch.ha.cleared)} ha cleared, ${fmt(ch.ha.spread)} ha
      of new spread.</b> ${before ? `This is ${esc(ch.older)}; After shows where it changed.`
      : "Cleared ground shows bare, with stumps; new spread as young, lighter plants on rust-tinted ground."}${ch.mixed
      ? " The two come from different satellites, so part of the difference is the sensor." : ""}</li>` : "";
    return `<ul class="mdl-say">
      ${since}
      <li><b>Prosopis covers ${share} of this ground</b>${ch ? ` in ${esc(before ? ch.older : ch.newer)}` : ""}: ${range} of ${fmt(total)} ha.</li>
      ${mix ? `<li>${esc(mix)}.</li>` : ""}
      <li class="mdl-h">${heightWords(o, S, S.t)}</li>
      ${S.ranged && S.band.H || !S.band.H ? `<li class="mdl-range"><input type="range" min="0" max="100" value="${Math.round(S.t * 100)}"
        aria-label="Tree height, from the lowest to the tallest they may be"><span><span>${S.band.H ? "As the height map reads" : "3 m"}</span>
        <span>${S.band.H ? "As tall as they may be" : "6 m"}</span></span></li>` : ""}
      ${st.label ? `<li><b>${esc(st.label)}.</b> ${esc(st.say || "")} ${st.reasons?.[0] ? esc(st.reasons[0]) : ""}</li>` : ""}
      ${unsure >= 0.01 ? `<li>Grey ground, ${Math.round(unsure * 100)}%: the model can't judge it (unlike any ground it learned from).</li>` : ""}
    </ul>
    <p class="mdl-key"><span class="k-p"></span>Prosopis <span class="k-o"></span>Other trees <span class="k-u"></span>Can't judge${ch && !before
      ? ` <span class="k-c"></span>Cleared <span class="k-n"></span>New spread` : ""}</p>
    <p class="small">Drawn from the ${esc(before ? o.before.season : o.season)} scan. Each square is about ${fmt(tileHa)} ha (${fmt(S.tileM)} m across). Trees and
      the person are drawn about ${fmt(S.tileM / M_PER_UNIT)} times taller than life${S.hill ? `, hills ${S.hill >= 1.95 ? "2 times steeper"
      : S.hill >= 1 ? "a little steeper" : "flattened to fit"}` : ""},
      so they show.${S.kiln ? " The kiln is a mobile biochar retort on its trailer (a 3 m³ steel drum, about 4 m long), drawn the same way." : ""} A picture of what the numbers mean, not a photo.${S.hill ? " Hills: Tilezen terrain tiles, AWS open data." : ""}</p>
    <p class="small">${Math.max(S.R, S.C) > NEAR + 2 ? "Click the model to see that spot up close. " : ""}Place kiln puts it where you click,
      if the ground there slopes less than ${Math.round(KILN_SLOPE * 100)}% (estimated from the terrain tiles, across the square).</p>`;
  }

  // ------------------------------------------------------------------ the window
  const CSS = `
  .mdl{position:fixed;inset:0;z-index:5000;background:rgba(40,38,25,.45);display:flex;align-items:center;justify-content:center}
  .mdl-box{background:var(--paper,#fafbf1);width:min(1200px,96vw);height:min(840px,92vh);border-radius:14px;
    box-shadow:0 20px 60px rgba(0,0,0,.28);display:flex;flex-direction:column;overflow:hidden}
  .mdl-head{display:flex;align-items:baseline;gap:12px;padding:12px 16px;border-bottom:1px solid var(--line,#e6e8de)}
  .mdl-head h2{margin:0;font:600 22px/1.2 var(--serif,Georgia,serif);color:var(--olive,#484500)}
  .mdl-head .small{color:var(--muted,#67652c);font-size:13px}
  .mdl-x{margin-left:auto;border:0;background:none;font-size:26px;line-height:1;color:var(--olive,#484500);cursor:pointer;padding:0 4px}
  .mdl-body{flex:1;display:flex;min-height:0}
  .mdl-stage{position:relative;flex:1;min-width:0;background:linear-gradient(#f8f7ee,#e4e8dc)}
  .mdl-stage canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:pan-y}
  .mdl-tools{position:absolute;right:12px;top:12px;display:flex;gap:6px}
  .mdl-wait{position:absolute;inset:0;display:grid;place-items:center;color:var(--muted,#67652c);font-size:14px}
  .mdl-card{width:350px;overflow:auto;padding:14px 18px 18px;border-left:1px solid var(--line,#e6e8de);font-size:14px;line-height:1.45}
  .mdl-card h3{margin:2px 0 8px;font:600 18px var(--serif,Georgia,serif);color:var(--olive,#484500)}
  .mdl-say{padding-left:18px;margin:0 0 10px}.mdl-say li{margin:0 0 9px}
  .mdl-range{list-style:none;margin-left:-18px}.mdl-range input{width:100%;accent-color:#5b7a2a}
  .mdl-range>span{display:flex;justify-content:space-between;font-size:12px;color:var(--muted,#67652c)}
  .mdl-key{font-size:13px;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  .mdl-key span{display:inline-block;width:12px;height:12px;margin-left:6px}.mdl-key span:first-child{margin-left:0}
  .k-p{background:#80a340;clip-path:polygon(50% 0,100% 70%,50% 100%,0 70%)}
  .k-o{background:#b0b292;clip-path:polygon(0 30%,25% 0,75% 0,100% 30%,60% 45%,55% 100%,45% 100%,40% 45%)}
  .k-u{background:#cecfca;border-radius:2px}.k-c{background:${rgb(CLEARED)};border-radius:2px}.k-n{background:${rgb(SPREAD)};border-radius:2px}
  .mdl-seg{display:flex;border-radius:18px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.08)}
  .mdl-tools .mdl-seg button{border-radius:0;box-shadow:none}.mdl-seg button+button{border-left:0}
  .mdl-tools .mdl-seg button:first-child{border-radius:18px 0 0 18px}.mdl-tools .mdl-seg button:last-child{border-radius:0 18px 18px 0}
  .mdl-tools .mdl-seg button[aria-pressed=true]{background:var(--olive,#484500);border-color:var(--olive,#484500);color:#fff}
  .mdl-tools i{font-style:normal}@media (max-width:520px){.mdl-tools i{display:none}}
  .mdl-low{position:absolute;left:12px;bottom:12px;display:flex;gap:6px}
  .mdl-tools button,.mdl-low button{background:#fff;border:1px solid var(--line,#e6e8de);border-radius:18px;padding:6px 12px;
    font:13px var(--sans,sans-serif);color:var(--text,#3a3a37);cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.08)}
  .mdl-low button[aria-pressed=true]{background:var(--olive,#484500);border-color:var(--olive,#484500);color:#fff}
  .mdl-note{position:absolute;left:50%;top:52px;transform:translateX(-50%);width:max-content;max-width:min(440px,calc(100% - 24px));
    margin:0;padding:7px 12px;background:rgba(255,255,255,.95);border-radius:10px;font-size:13px;line-height:1.35;
    box-shadow:0 2px 10px rgba(0,0,0,.12);text-align:center}
  .mdl-stage canvas.zoomable{cursor:zoom-in}.mdl-stage canvas.placing{cursor:crosshair}
  @media (max-width:760px){.mdl-box{width:100vw;height:100dvh;border-radius:0}.mdl-body{flex-direction:column}
    .mdl-stage{flex:none;height:52vh}.mdl-card{width:auto;border-left:0;border-top:1px solid var(--line,#e6e8de);flex:1}}
  @media print{.mdl-tools,.mdl-low,.mdl-note,.mdl-x{display:none}}`;

  function open(o) {
    if (!document.getElementById("mdl-css")) {
      const st = document.createElement("style");
      st.id = "mdl-css";
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    document.querySelector(".mdl")?.remove();
    const ch = o.before && o.change ? o.change : null;
    const models = ch ? { after: prepare(o, "after"), before: prepare(o, "before") } : { now: prepare(o) };
    const all = Object.values(models), top = Math.max(...all.map((x) => x.maxM));
    for (const x of all) Object.assign(x, { Z: all[0].Z, maxM: top, t: x.t0 });   // one ground and scale: only trees change
    let S = all[0], view = 0, hills = false, near = null, cam = null, placed = null, placing = false;
    const settle = () => {                                 // the kiln (placed, or where it could go), then the person
      for (const x of all) x.kiln = placed ? x.tiles[placed[0] * x.C + placed[1]] : kilnSpot(x);
      personSpot(all[0]);
      for (const x of all) x.person = all[0].person?.map((T) => x.tiles[T.r * x.C + T.c]);
      if (near) personSpot(near);
    };
    settle();
    const big = Math.max(S.R, S.C) > NEAR + 2;            // small areas are close enough already
    const box = document.createElement("div");
    box.className = "mdl";
    box.innerHTML = `<div class="mdl-box" role="dialog" aria-modal="true" aria-labelledby="mdl-title">
      <div class="mdl-head"><h2 id="mdl-title">${esc(o.title)}</h2><span class="small">${ch ? `${esc(ch.older)} → ${esc(ch.newer)}` : `${esc(o.season)} season`} · model</span>
        <button class="mdl-x" aria-label="Close the model">×</button></div>
      <div class="mdl-body"><div class="mdl-stage"><canvas role="img"></canvas><div class="mdl-wait">Drawing the ground…</div>
        <div class="mdl-tools">${ch ? `<span class="mdl-seg"><button data-m="before" aria-pressed="false">Before<i> · ${esc(ch.older)}</i></button>
          <button data-m="after" aria-pressed="true">After<i> · ${esc(ch.newer)}</i></button></span>` : ""}<button data-m="left" aria-label="Turn the model left">↺</button>
        <button data-m="right" aria-label="Turn the model right">↻</button><button data-m="save">Save<i> picture</i></button></div>
        <div class="mdl-low">${big ? `<button data-m="near">Up close</button>` : ""}<button data-m="kiln" aria-pressed="false">Place kiln</button></div>
        <p class="mdl-note" role="status" aria-live="polite" hidden></p></div>
        <div class="mdl-card"><h3>What the map says</h3><div class="mdl-words"></div></div></div></div>`;
    document.body.appendChild(box);
    const cv = box.querySelector("canvas"), pane = box.querySelector(".mdl-stage"), wait = box.querySelector(".mdl-wait");
    const wordsEl = box.querySelector(".mdl-words"), note = box.querySelector(".mdl-note");
    const tell = (text) => {                               // a short line over the model, gone after a while
      note.textContent = text;
      note.hidden = !text;
      clearTimeout(tell.timer);
      if (text && !placing) tell.timer = setTimeout(() => { note.hidden = true; }, 6000);
    };
    const say = () => {
      wordsEl.innerHTML = words(o, S);
      cv.setAttribute("aria-label", wordsEl.textContent.replace(/\s+/g, " ").trim().slice(0, 400));
    };
    const paint = (full = true) => {
      const r = pane.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
      if (!r.width) return;
      if (cv.width !== Math.round(r.width * dpr) || cv.height !== Math.round(r.height * dpr)) {
        cv.width = Math.round(r.width * dpr);
        cv.height = Math.round(r.height * dpr);
      }
      cv._dpr = dpr;
      cam = draw(cv, near || S, view, S.t, full, placing);
      if (full) labels(cv.getContext("2d"), cam, near || S, S.t, r.width, typicalAt(S, S.t), view);
    };
    let frame = 0;
    const soon = (full) => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => paint(full)); };
    const close = () => {
      ro.disconnect();
      document.removeEventListener("keydown", key);
      box.remove();
      o.opener?.focus?.();
    };
    const key = (e) => { if (e.key === "Escape") { if (placing) arm(false); else close(); } };
    document.addEventListener("keydown", key);
    box.addEventListener("click", (e) => {
      const m = e.target.closest("[data-m]")?.dataset.m;
      if (e.target === box || e.target.closest(".mdl-x")) close();
      else if (m === "left" || m === "right") { view = (view + (m === "right" ? 3 : 1)) % 4; paint(); }
      else if (m === "save") { if (placing) arm(false); save(cv, o, S, view, !!near).catch(() => {}); }
      else if (m === "kiln") arm(!placing);
      else if (m === "near") {                           // up close: the kiln they placed, what changed, the thickest patch
        const T = (placed && S.kiln) || S.reps.cleared || S.reps.fresh || S.reps.thick || S.reps.thinner || S.reps.other
          || S.tiles.find(Boolean);
        look(near ? null : [T.r, T.c]);
      }
      else if (models[m] && models[m] !== S) {           // Before / After: the same ground, the slider where it was
        models[m].t = S.t;
        S = models[m];
        if (near) near = closeUp(S, ...near.near);
        box.querySelectorAll(".mdl-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.m === m)));
        say();
        paint();
      }
    });
    box.addEventListener("input", (e) => {                 // the height slider: quick drawing while it moves
      if (e.target.type !== "range") return;
      S.t = e.target.value / 100;
      box.querySelector(".mdl-h").innerHTML = heightWords(o, S, S.t);
      soon(false);
    });
    box.addEventListener("change", (e) => { if (e.target.type === "range") soon(true); });
    const nearBtn = box.querySelector('[data-m="near"]'), kilnBtn = box.querySelector('[data-m="kiln"]');
    const arm = (on) => {                                  // Place kiln: the next click puts it there, if the ground allows
      placing = on;
      kilnBtn.setAttribute("aria-pressed", String(on));
      cv.classList.toggle("placing", on);
      tell(on ? `Click a square for the kiln. It needs ground sloping less than ${Math.round(KILN_SLOPE * 100)}%${S.E
        ? "; red squares are steeper" : "; the slope isn't known offline"}.` : "");
      paint();
    };
    const place = (T) => {
      const sl = slopeOf(S, T), pc = sl == null ? null : Math.max(1, Math.round(sl * 100));
      if (sl != null && sl > KILN_SLOPE) {
        return tell(`Too steep for the kiln here: about ${pc}% across this square. It needs less than ${Math.round(KILN_SLOPE * 100)}%.`);
      }
      placed = [T.r, T.c];
      settle();
      arm(false);
      tell(sl == null ? "Kiln placed. The slope isn't known here (no terrain data offline)."
        : `Kiln placed: the ground slopes about ${pc}% across this square.`);
      say();
    };
    const look = (rc) => {                                 // up close at [r, c], or back to the whole area (null)
      near = rc ? closeUp(S, ...rc) : null;
      if (nearBtn) nearBtn.textContent = near ? "Whole area" : "Up close";
      cv.classList.toggle("zoomable", big && !near);
      paint();
    };
    cv.classList.toggle("zoomable", big);
    cv.addEventListener("click", (e) => {                  // click a spot: see it up close (up close, move there), or
      if (!cam || (!big && !placing)) return;              // place the kiln there
      const r = cv.getBoundingClientRect(), T = pick(cam, near || S, e.clientX - r.left, e.clientY - r.top);
      if (T) placing ? place(T) : look([T.r, T.c]);
    });
    const ro = new ResizeObserver(() => soon(true));
    ro.observe(pane);
    say();
    box.querySelector(".mdl-x").focus();
    relief(o, all[0]).then((ok) => {
      hills = ok;
      for (const x of all) Object.assign(x, { hill: all[0].hill, reliefM: all[0].reliefM, E: all[0].E });
      if (ok) settle();                                    // with slopes known, the kiln's first spot may move
      wait.remove();
      say();
      paint();
    });
    return { close, get hills() { return hills; }, get S() { return S; } };
  }

  // The ground's slope across a square (rise over run, the steepest way), from the terrain tiles; null without them.
  function slopeOf(S, t) {
    if (!S.E) return null;
    const C1 = S.C + 1, e = (r, c) => S.E[r * C1 + c];
    const gx = (e(t.r, t.c + 1) - e(t.r, t.c) + e(t.r + 1, t.c + 1) - e(t.r + 1, t.c)) / 2;
    const gy = (e(t.r + 1, t.c) - e(t.r, t.c) + e(t.r + 1, t.c + 1) - e(t.r, t.c + 1)) / 2;
    return Math.hypot(gx, gy) / S.tileM;
  }

  // Where a mobile kiln could stand to start with: open, gentle ground the model can judge, nearest the main stand (so
  // the wood is carried a short way) and not hidden behind trees; after a clearing, by the cleared patch. Not before one.
  function kilnSpot(S) {
    const goal = S.mode === "before" ? null : (S.mode === "after" && S.reps.cleared) || S.reps.thick || S.reps.thinner;
    if (!goal) return null;
    const at = (r, c) => (r < S.R && c < S.C ? S.tiles[r * S.C + c] : null);
    let best = null, d = Infinity;
    for (const t of S.tiles) {
      if (!t || t.trees.length || t.kind === 9 || slopeOf(S, t) > KILN_SLOPE) continue;
      const front = [at(t.r + 1, t.c), at(t.r, t.c + 1), at(t.r + 1, t.c + 1)].reduce((n, x) => n + (x?.trees.length || 0), 0);
      const dd = Math.hypot(t.r - goal.r, t.c - goal.c) + 0.15 * front;
      if (dd < d) { d = dd; best = t; }
    }
    return best;
  }

  // The person stands on open ground near the front corner (in a thicket, where it's thinnest), for each way the
  // model can face.
  function personSpot(S) {
    S.person = [0, 1, 2, 3].map((view) => {
      let best = null, d = -Infinity;
      for (const t of S.tiles) {
        if (!t || t === S.kiln) continue;
        const [u, v] = ROT[view](t.c + 0.5, t.r + 0.5, S), dd = u + v - Math.abs(u - v) * 0.6 - 1e3 * Math.max(0, t.trees.length - 1);
        if (dd > d) { d = dd; best = t; }
      }
      return best;
    });
    if (!S.person.every(Boolean)) S.person = null;
  }

  // A picture to keep or send: the model, then a footer with the key lines.
  async function save(cv, o, S, view, close) {
    const dpr = cv._dpr, W = cv.width / dpr, H = cv.height / dpr, foot = 86;
    const out = document.createElement("canvas");
    out.width = cv.width;
    out.height = cv.height + foot * dpr;
    const ctx = out.getContext("2d");
    const g = ctx.createLinearGradient(0, 0, 0, out.height);
    g.addColorStop(0, "#f8f7ee"); g.addColorStop(1, "#e4e8dc");
    ctx.fillStyle = g; ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(cv, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#fafbf1"; ctx.fillRect(0, H, W, foot);
    ctx.fillStyle = "#484500"; ctx.font = "600 18px Georgia, serif";
    const before = S.mode === "before", ch = o.change, season = before ? o.before.season : o.season;
    ctx.fillText(`${o.title} · ${season} season${ch ? (before ? " (before)" : ` (after ${ch.older})`) : ""}${close ? " · up close" : ""}`, 16, H + 26);
    const a = (before ? o.before.stats : o.stats).area_ha || {}, now = typicalAt(S, S.t);
    ctx.fillStyle = "#3a3a37"; ctx.font = "13px system-ui, sans-serif";
    ctx.fillText(`Prosopis ${a.low != null ? `${fmt(a.low)}–${fmt(a.high)}` : fmt(a.prosopis || 0)} ha` +
      (now != null ? ` · trees shown about ${now} m${S.ranged && S.band.H ? ` (may be ${typicalAt(S, 0)}–${typicalAt(S, 1)} m)` : ""}` : "") +
      (ch ? ` · since ${ch.older}: ${fmt(ch.ha.cleared)} ha cleared, ${fmt(ch.ha.spread)} ha new`
        : o.status?.label ? ` · ${o.status.label}` : ""), 16, H + 48);
    ctx.fillStyle = "#67652c"; ctx.font = "11px system-ui, sans-serif";
    ctx.fillText(`Riziki · drawn from the satellite scan; trees drawn about ${fmt(S.tileM / M_PER_UNIT)}× taller than life. Not a photo.`, 16, H + 70);
    const blob = await new Promise((ok) => out.toBlob(ok, "image/png"));
    const name = `riziki-model-${o.id}-${String(season).replace(/\W+/g, "")}${ch ? `-${S.mode}` : ""}.png`, file = new File([blob], name, { type: "image/png" });
    if (navigator.canShare?.({ files: [file] }) && matchMedia("(pointer: coarse)").matches) {
      return navigator.share({ files: [file], title: `${o.title} · model` });
    }
    const url = URL.createObjectURL(blob), link = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  window.RizikiModel = { open };
})();
