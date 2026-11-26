// The red deer and tahr scores, worked out on the phone from the input tiles (deermap/inputs.py).
// It follows deermap/model.py and deermap/tahr.py; tools/check_score.mjs compares the two.
// Loaded by score-worker.js (importScripts) and by Node for the check (require).
(function (root) {
"use strict";
const N = 256, PX = N * N;
// planes of an input tile
const CH = { flags: 0, tree: 1, dtrHi: 2, dtrLo: 3, slope: 4, hHi: 5, hLo: 6, aspect: 7, sun: 8, count: 14 };
const MAXZOOM = 13, MINZOOM = 10;
const metresPerPixel = (z, y) => {
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 0.5) / 2 ** z)));
  return 40075016.686 * Math.cos(lat) / (N * 2 ** z);
};

// What one layer needs. model = data/<area>/model.json; month 1..12; period "day" | "night"; sa = sun and aspect.
function deerSpec(model, month, period, sa) {
  const mm = String(month).padStart(2, "0"), key = `${mm}_${period}${sa ? "_sa" : ""}`, s = model.stats;
  const beta = model.beta[`${mm}_${period}`], names = model.covariates;
  return { key, beta, mean: names.map((n) => s[n].mean), sd: names.map((n) => s[n].sd), radii: model.radii_m, quant: model.quant[key],
    aspect: sa ? model.aspect[mm] : null, sunW: sa && period === "night" ? model.sun_weight[mm] : 0, month };
}

// tiles: nine input tiles (Uint8Array or null), row by row, the middle one being the tile wanted.
// Returns 65,536 codes: 0 = not huntable or no data, 1..255 = percentile on huntable land (as selection.npz).
function scoreDeer(tiles, spec, z, y) {
  const out = new Uint8Array(PX), mid = tiles[4];
  if (!mid) return out;
  const px = metresPerPixel(z, y), rc = spec.radii.map((r) => r / px);
  const M = Math.min(N, Math.floor(Math.max(...rc)) + 1), W = N + 2 * M;
  const b = spec.beta, k = b.map((v, i) => v / spec.sd[i]);
  const c0 = -(k[0] * spec.mean[0] + k[1] * spec.mean[1] + k[2] * spec.mean[2] + k[3] * spec.mean[3]);
  const kSlope = k[2] / 2, kH = k[3] / 8;
  let aspTab = null;
  if (spec.aspect) {  // log-odds by aspect code (1.5 degree steps), smooth between the eight class centres; 255 = flat
    aspTab = new Float32Array(256);
    const a = spec.aspect;
    for (let i = 0; i < 240; i++) { const t = i * 1.5 / 45, j = Math.floor(t), f = t - j; aspTab[i] = a[j % 8] * (1 - f) + a[(j + 1) % 8] * f; }
    aspTab[255] = a.reduce((p, v) => p + v, 0) / 8;
  }
  const sunPlane = CH.sun + ((spec.month - 1) >> 1), sunShift = (spec.month - 1) % 2 ? 0 : 4, sunK = spec.sunW / 15;
  // prefix sums along each row of exp(eta) and of "has data", over the tile and a margin M around it
  const P = new Float64Array(W * (W + 1)), Pc = new Int32Array(W * (W + 1)), eta = new Float32Array(PX);
  for (let gy = 0; gy < W; gy++) {
    const ty = gy - M, tr = ty < 0 ? 0 : ty >= N ? 2 : 1, ly = ty - (tr - 1) * N, rowP = gy * (W + 1);
    let acc = 0, cnt = 0;
    for (let gx = 0; gx < W; gx++) {
      const tx = gx - M, tc = tx < 0 ? 0 : tx >= N ? 2 : 1, t = tiles[tr * 3 + tc];
      if (t) {
        const i = ly * N + tx - (tc - 1) * N;
        if (t[i] & 1) {
          let e = c0 + k[0] * t[PX + i] + k[1] * (t[2 * PX + i] * 256 + t[3 * PX + i]) + kSlope * t[4 * PX + i] + kH * (t[5 * PX + i] * 256 + t[6 * PX + i]);
          if (aspTab) e += aspTab[t[7 * PX + i]];
          if (sunK) e += sunK * ((t[sunPlane * PX + i] >> sunShift) & 15);
          acc += Math.exp(e); cnt++;
          if (tr === 1 && tc === 1) eta[i] = e;
        }
      }
      P[rowP + gx + 1] = acc; Pc[rowP + gx + 1] = cnt;
    }
  }
  const acc = new Float32Array(PX);
  for (let ri = 0; ri < rc.length; ri++) {
    const r = rc[ri], R = Math.floor(r), w = new Int32Array(2 * R + 1), q = spec.quant[ri], nq = q.length - 1;
    for (let dy = -R; dy <= R; dy++) w[dy + R] = Math.floor(Math.sqrt(r * r - dy * dy));
    for (let i = 0; i < PX; i++) {
      if (!(mid[i] & 2)) continue;
      const gy = (i >> 8) + M, gx = (i & 255) + M;
      let sum = 0, cnt = 0;
      for (let dy = -R; dy <= R; dy++) {
        const row = (gy + dy) * (W + 1), hw = w[dy + R], a = row + gx - hw, e2 = row + gx + hw + 1;
        sum += P[e2] - P[a]; cnt += Pc[e2] - Pc[a];
      }
      const v = eta[i] - Math.log(sum / cnt);  // log selection against the ground within reach
      let lo = 0, hi = nq;                      // percentile from the pooled break points
      if (v <= q[0]) { continue; }
      if (v >= q[nq]) { acc[i] += 1; continue; }
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (q[m] <= v) lo = m; else hi = m; }
      acc[i] += (lo + (v - q[lo]) / (q[hi] - q[lo] || 1)) / nq;
    }
  }
  for (let i = 0; i < PX; i++) if (mid[i] & 2) out[i] = Math.round(acc[i] / rc.length * 254) + 1;
  return out;
}

// layer = manifest.tahr.layers[key] (weights by habitat type, top_weight, day_band_m), outside = manifest.tahr.day_outside.
// Returns codes: 0 = not shown, 1..255 = weight as a share of the layer's top weight (as tahr.npz).
function scoreTahr(tile, layer, outside) {
  const out = new Uint8Array(PX);
  if (!tile) return out;
  const w = [0].concat(Object.values(layer.weights)), band = layer.day_band_m, top = layer.top_weight || 1;
  for (let i = 0; i < PX; i++) {
    const f = tile[i];
    if (!(f & 32)) continue;
    let v = w[(f >> 2) & 7];
    if (band) { const h = (tile[5 * PX + i] * 256 + tile[6 * PX + i]) / 8; if (h < band[0] || h > band[1]) v *= outside; }
    if (v > 0) out[i] = Math.round(v / top * 254) + 1;
  }
  return out;
}

// Colours: dark purple through orange to pale yellow, 24 steps; faint low down (as deermap/export.py drew them).
const LEVELS = 24, STOPS = [[0, 40, 10, 70], [0.35, 150, 20, 110], [0.65, 240, 110, 30], [1, 255, 245, 150]];
const PAL = new Uint8Array((LEVELS + 1) * 4);
for (let l = 0; l < LEVELS; l++) {
  const v = l / (LEVELS - 1);
  let s = 0;
  while (s < STOPS.length - 2 && v > STOPS[s + 1][0]) s++;
  const a = STOPS[s], c = STOPS[s + 1], f = (v - a[0]) / (c[0] - a[0]);
  for (let ch = 0; ch < 3; ch++) PAL[(l + 1) * 4 + ch] = Math.round(a[ch + 1] + (c[ch + 1] - a[ch + 1]) * f);
  PAL[(l + 1) * 4 + 3] = Math.round(230 * v);
}
// codes -> RGBA. Red deer: brightness follows percentile^4. Tahr: in proportion to the weight.
function colour(codes, tahr) {
  const rgba = new Uint8ClampedArray(PX * 4);
  for (let i = 0; i < PX; i++) {
    if (!codes[i]) continue;
    const p = (codes[i] - 1) / 254, l = 1 + Math.round((tahr ? p : p * p * p * p) * (LEVELS - 1));
    rgba[i * 4] = PAL[l * 4]; rgba[i * 4 + 1] = PAL[l * 4 + 1]; rgba[i * 4 + 2] = PAL[l * 4 + 2]; rgba[i * 4 + 3] = PAL[l * 4 + 3];
  }
  return rgba;
}

const api = { N, PX, CH, MAXZOOM, MINZOOM, metresPerPixel, deerSpec, scoreDeer, scoreTahr, colour };
if (typeof module !== "undefined" && module.exports) module.exports = api; else root.ScoreCore = api;
})(typeof self !== "undefined" ? self : this);
