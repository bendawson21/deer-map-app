// Glassing lookouts: which open ground can see the chosen target spots.
// Runs off the main thread. Input: the area's 32 m grid (ground height in 0.1 m, open-ground share in %),
// the walk-in grid, and the targets as grid rows and columns. For each target it tests every open cell
// within range for a clear line from an eye 1.7 m above the ground to a point 1 m above the target's
// ground, with the earth's curvature and standard refraction included. Trees along the line are NOT
// considered; only the lookout itself has to be open ground.
"use strict";
self.onmessage = (ev) => {
  const { dem, open, rows, cols, cell, walk, targets, eye, tgt, rmin, rmax, needOpen, spacing, top } = ev.data;
  const CURV = (1 - 0.13) / (2 * 6371000);  // drop of the line of sight relative to the ground, per m^2
  const H = (r, c) => dem[r * cols + c] * 0.1;
  const hAt = (x, y) => {  // bilinear ground height at fractional column x, row y
    const c0 = Math.min(cols - 2, Math.max(0, Math.floor(x))), r0 = Math.min(rows - 2, Math.max(0, Math.floor(y)));
    const fx = x - c0, fy = y - r0;
    return (H(r0, c0) * (1 - fx) + H(r0, c0 + 1) * fx) * (1 - fy) + (H(r0 + 1, c0) * (1 - fx) + H(r0 + 1, c0 + 1) * fx) * fy;
  };
  const sees = (r, c, tr, tc, zt, d) => {
    const zl = H(r, c) + eye, n = Math.ceil(d / cell);
    for (let s = 1; s < n; s++) {
      const t = s / n, d1 = d * t;
      if (hAt(c + (tc - c) * t, r + (tr - r) * t) + CURV * d1 * (d - d1) > zl + (zt - zl) * t) return false;
    }
    return true;
  };
  const mask = new Uint16Array(rows * cols), far = new Float32Array(rows * cols), rad = Math.ceil(rmax / cell);
  targets.forEach((t, ti) => {
    const zt = H(t.r, t.c) + tgt;
    for (let r = Math.max(0, t.r - rad); r <= Math.min(rows - 1, t.r + rad); r++) {
      for (let c = Math.max(0, t.c - rad); c <= Math.min(cols - 1, t.c + rad); c++) {
        const i = r * cols + c;
        if (open[i] < needOpen) continue;
        const d = cell * Math.hypot(r - t.r, c - t.c);
        if (d < rmin || d > rmax || !sees(r, c, t.r, t.c, zt, d)) continue;
        mask[i] |= 1 << ti;
        if (d > far[i]) far[i] = d;
      }
    }
  });
  const bits = (m) => { let n = 0; for (; m; m &= m - 1) n++; return n; };
  const walkAt = (r, c) => {
    if (!walk) return null;
    const e = ev.data.e0 + c * cell, n = ev.data.n0 - r * cell;
    const wc = Math.round((e - walk.e0) / walk.cell), wr = Math.round((walk.n0 - n) / walk.cell);
    if (wr < 0 || wc < 0 || wr >= walk.rows || wc >= walk.cols) return null;
    const v = walk.in[wr * walk.cols + wc];
    return v === 65535 ? null : v;
  };
  // rank: most targets in view, then the nearer distance band, then the shorter walk in
  const cand = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) {
    const r = Math.floor(i / cols), c = i % cols, w = walkAt(r, c);
    cand.push({ r, c, mask: mask[i], n: bits(mask[i]), far: far[i], band: far[i] <= 1500 ? 0 : far[i] <= 3000 ? 1 : 2, walk: w });
  }
  cand.sort((a, b) => b.n - a.n || a.band - b.band || (a.walk ?? 1e9) - (b.walk ?? 1e9) || a.far - b.far);
  const out = [], gap = spacing / cell;
  for (const k of cand) {
    if (out.every((o) => Math.hypot(o.r - k.r, o.c - k.c) >= gap)) {
      k.h = H(k.r, k.c);
      k.dists = targets.map((t, ti) => k.mask & (1 << ti) ? cell * Math.hypot(k.r - t.r, k.c - t.c) : null);
      out.push(k);
      if (out.length >= top) break;
    }
  }
  self.postMessage({ lookouts: out, cells: cand.length });
};
