// Draws the red deer and tahr layers off the main thread: fetches input tiles, scores them (score-core.js)
// and hands back the picture for one map tile, or the score at one point.
importScripts("score-core.js");
const { PX, CH, scoreDeer, scoreTahr, colour } = self.ScoreCore;

let gen = 0;                // the page bumps this when the layer changes; tiles asked for before that are dropped
const KEEP = 40;            // decoded input tiles held in memory (about 0.9 MB each)
const cache = new Map();    // url -> Promise<Uint8Array | null>, oldest first

function inputTile(url) {
  let p = cache.get(url);
  if (p) { cache.delete(url); cache.set(url, p); return p; }
  p = (async () => {
    try {
      const r = await fetch(url);
      if (!r.ok) return null;
      const buf = await new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
      return buf.byteLength === PX * CH.count ? new Uint8Array(buf) : null;
    } catch { cache.delete(url); return null; }  // offline and not saved: try again next time
  })();
  cache.set(url, p);
  if (cache.size > KEEP) cache.delete(cache.keys().next().value);
  return p;
}
const urlOf = (tpl, z, x, y) => tpl.replace("{z}", z).replace("{x}", x).replace("{y}", y);

// The input tile at z/x/y from every area that reaches it (m.regions: [{url, bounds}]). Where areas meet, a map
// tile is part-filled in each area's set; they are joined here, so the score sees across the join.
const joined = new Map();  // key -> Promise<{tile, region} | null>, oldest first
function tileAt(regions, z, x, y) {
  const n = 2 ** z, lon0 = x / n * 360 - 180, lon1 = (x + 1) / n * 360 - 180;
  const lat = (yy) => Math.atan(Math.sinh(Math.PI * (1 - 2 * yy / n))) * 180 / Math.PI, lat1 = lat(y), lat0 = lat(y + 1);
  const hit = regions.filter((r) => r.bounds[0] <= lon1 && r.bounds[2] >= lon0 && r.bounds[1] <= lat1 && r.bounds[3] >= lat0);
  if (!hit.length) return Promise.resolve(null);
  const key = hit.map((r) => r.url).join("|") + `:${z}/${x}/${y}`;
  let p = joined.get(key);
  if (p) { joined.delete(key); joined.set(key, p); return p; }
  p = Promise.all(hit.map((r) => inputTile(urlOf(r.url, z, x, y)))).then((tiles) => {
    const have = tiles.map((t, i) => [t, hit[i]]).filter(([t]) => t);
    if (!have.length) return null;
    if (have.length === 1) return { tile: have[0][0], region: have[0][1] };
    const out = new Uint8Array(have[0][0]);
    for (const [t] of have.slice(1)) for (let i = 0; i < PX; i++) if (!(out[i] & 1) && (t[i] & 1)) for (let c = 0; c < CH.count; c++) out[c * PX + i] = t[c * PX + i];
    return { tile: out, region: have[0][1] };
  });
  joined.set(key, p);
  if (joined.size > KEEP) joined.delete(joined.keys().next().value);
  return p;
}

async function codesFor(m) {
  const at = await tileAt(m.regions, m.z, m.x, m.y), mid = at && at.tile;
  if (m.tahr) return mid ? scoreTahr(mid, at.region.tahr.layer, at.region.tahr.outside) : null;
  if (!mid) return null;
  let any = false;
  for (let i = 0; i < PX && !any; i++) any = (mid[i] & 2) > 0;
  if (!any) return null;  // no huntable land in this tile: nothing to draw, so skip the neighbours
  const jobs = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) jobs.push(dx || dy ? tileAt(m.regions, m.z, m.x + dx, m.y + dy).then((t) => t && t.tile) : mid);
  const tiles = await Promise.all(jobs);
  await new Promise((r) => setTimeout(r));  // let a waiting "gen" message in before the heavy part
  if (m.kind === "tile" && m.gen < gen) return null;
  return scoreDeer(tiles, m.spec, m.z, m.y);
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.kind === "gen") { gen = m.gen; return; }
  try {
    const codes = await codesFor(m);
    if (m.kind === "point") { self.postMessage({ id: m.id, code: codes ? codes[m.py * 256 + m.px] : 0, data: !!codes }); return; }
    if (!codes) { self.postMessage({ id: m.id, rgba: null }); return; }
    const rgba = colour(codes, !!m.tahr);
    self.postMessage({ id: m.id, rgba: rgba.buffer }, [rgba.buffer]);
  } catch (err) { self.postMessage({ id: m.id, error: String(err) }); }
};
