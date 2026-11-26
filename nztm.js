// WGS84/NZGD2000 latitude and longitude to NZTM2000 (EPSG:2193): transverse Mercator on GRS80,
// central meridian 173 E, scale 0.9996, false easting 1,600,000 m, false northing 10,000,000 m.
// Series formulas (Snyder 1987); well under a metre across New Zealand.
function toNZTM(lat, lon) {
  const a = 6378137, f = 1 / 298.257222101, k0 = 0.9996;
  const e2 = 2 * f - f * f, ep2 = e2 / (1 - e2);
  const phi = lat * Math.PI / 180, lam = (lon - 173) * Math.PI / 180;
  const s = Math.sin(phi), c = Math.cos(phi), t = Math.tan(phi);
  const N = a / Math.sqrt(1 - e2 * s * s);
  const T = t * t, C = ep2 * c * c, A = lam * c;
  const e4 = e2 * e2, e6 = e4 * e2;
  const M = a * ((1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * phi
    - (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * phi)
    + (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * phi)
    - (35 * e6 / 3072) * Math.sin(6 * phi));
  const E = 1600000 + k0 * N * (A + (1 - T + C) * A ** 3 / 6
    + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5 / 120);
  const Nn = 10000000 + k0 * (M + N * t * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24
    + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6 / 720));
  return [E, Nn];
}
// The inverse, by correcting a first guess with toNZTM a few times (converges to well under a millimetre).
function fromNZTM(E, N) {
  let lat = (N - 10000000) / 111092, lon = 173;
  for (let i = 0; i < 6; i++) {
    const [e, n] = toNZTM(lat, lon);
    lat += (N - n) / 111092;
    lon += (E - e) / (111278 * Math.cos(lat * Math.PI / 180));
  }
  return [lat, lon];
}
if (typeof module !== "undefined") module.exports = { toNZTM, fromNZTM };
