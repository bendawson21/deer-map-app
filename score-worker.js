// Draws the red deer and tahr layers off the main thread: fetches input tiles, scores them (score-core.js)
// and hands back the picture for one map tile, or the score at one point.
importScripts("score-core.js");
const { PX, CH, scoreDeer, scoreTahr, colour } = self.ScoreCore;

let gen = 0;                // the page bumps this when the layer changes; tiles asked for before that are dropped
const KEEP = 48;            // decoded input tiles held in memory (about 0.9 MB each)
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

async function codesFor(m) {
  if (m.tahr) return scoreTahr(await inputTile(urlOf(m.url, m.z, m.x, m.y)), m.tahr.layer, m.tahr.outside);
  const mid = await inputTile(urlOf(m.url, m.z, m.x, m.y));
  if (!mid) return null;
  let any = false;
  for (let i = 0; i < PX && !any; i++) any = (mid[i] & 2) > 0;
  if (!any) return null;  // no huntable land in this tile: nothing to draw, so skip the neighbours
  const jobs = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) jobs.push(dx || dy ? inputTile(urlOf(m.url, m.z, m.x + dx, m.y + dy)) : mid);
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
