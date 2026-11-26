"use strict";
// Deer Map: offline red deer selection maps for NZ public conservation land.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NOTE = { 3: "roar starts late March", 4: "the roar (peaks early April)", 10: "spring", 1: "summer", 7: "winter" };
const DATA_CACHE = "deer-data-v1";
// Tile URLs carry the area's build stamp, and each area and build has its own cache (see sw.js), so a
// rebuilt area fetches fresh tiles. The Topo50 base is not stamped: it only changes if it is downloaded again.
const tileQuery = () => `?v=${state.manifest.build || 0}`;
const tileUrl = (p) => `tiles/${state.area}/${p}` + (p.startsWith("topo50/") ? "" : tileQuery());
const tileCacheName = (p) => `deer-t-${state.area}-${p.startsWith("topo50/") ? "topo" : state.manifest.build || 0}`;
async function dropOldBuilds() {
  if (!("caches" in window)) return;
  const pre = `deer-t-${state.area}-`, keep = [`${pre}topo`, `${pre}${state.manifest.build || 0}`];
  for (const k of await caches.keys()) if (k.startsWith(pre) && !keep.includes(k)) await caches.delete(k);
}
const $ = (id) => document.getElementById(id);

// One map shows every built area. The "active" area is the one under the middle of the map: its ranked spots,
// search list, block pages, walk times and heights are the ones loaded (state.area, state.manifest, ...).
const state = {
  areas: [], all: {},  // every area: [{id, title, bounds}], and {id: {man, ov}} (manifest, overlays)
  area: null, manifest: null, spots: {}, sun: [], overlays: null,
  month: new Date().getMonth() + 1, period: "day", selected: null,
  species: localStorage.getItem("deer-species") || "deer", tahrSex: localStorage.getItem("deer-tahr-sex") || "nanny",
  blocks: null,  // saved DOC hunting block pages for this area
  glass: { targets: [], lookouts: [], sel: null },  // glassing: chosen target spots, lookouts found, the one shown
  top: null,  // the filtered top spots, when a spot filter is on
  pins: [],  // sightings, from IndexedDB
  tracks: [],  // saved and imported tracks, from IndexedDB
  places: [], local: {}, focus: null,  // search list; local peaks by layer; the picked place and radius
  mode: "auto", when: null,  // auto follows the phone clock; manual shows the chosen date and time (state.when)
  me: null, follow: false, watchId: null,
  wpts: JSON.parse(localStorage.getItem("deer-wpts") || "[]"),
};

const map = L.map("map", { zoomControl: false, attributionControl: true, maxZoom: 17 });
map.attributionControl.setPrefix(false);
const layers = { base: null, deer: null, spots: L.layerGroup().addTo(map), legal: null, blocks: null,
  walk: null, tracks: null, wpts: L.layerGroup().addTo(map), me: L.layerGroup().addTo(map), focus: L.layerGroup().addTo(map),
  pins: L.layerGroup().addTo(map), mytracks: L.layerGroup().addTo(map),
  glass: L.layerGroup().addTo(map), route: L.layerGroup().addTo(map) };

// ---------- helpers
const fmt = (n, d = 0) => Number(n).toLocaleString("en-NZ", { maximumFractionDigits: d, minimumFractionDigits: d });
function bearing(a, b) {
  const p1 = a.lat * Math.PI / 180, p2 = b.lat * Math.PI / 180, dl = (b.lng - a.lng) * Math.PI / 180;
  const y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
const compass = (deg) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(deg / 45) % 8];
function nztmText(lat, lng) { const [e, n] = toNZTM(lat, lng); return `E ${Math.round(e)}  N ${Math.round(n)}`; }
async function getJSON(url) { const r = await fetch(url); if (!r.ok) throw new Error(url + " " + r.status); return r.json(); }
function show(panel) { for (const id of ["sheet", "layers", "info", "time", "search", "pin", "track", "share", "glass", "profile", "block"]) $(id).hidden = id !== panel; }
document.querySelectorAll(".panel .close").forEach((b) => b.onclick = () => show(null));

// ---------- areas, month, period
async function init() {
  let areas = await getJSON("data/areas.json");
  await Promise.all(areas.map(async (a) => {  // an area that cannot be read (offline and never saved) is left out
    try {
      const [man, ov] = await Promise.all([getJSON(`data/${a.id}/manifest.json`), getJSON(`data/${a.id}/overlays.geojson`)]);
      state.all[a.id] = { man, ov };
    } catch { /* left out */ }
  }));
  state.overview = await getJSON("data/overview.json").catch(() => null);  // zoomed-out Topo50 of the whole island
  areas = areas.filter((a) => state.all[a.id]);
  if (!areas.length) throw new Error("no map data could be read");
  state.areas = areas;
  $("area").innerHTML = areas.map((a) => `<option value="${a.id}">${a.title}</option>`).join("");
  $("month").innerHTML = MONTHS.map((m, i) => `<option value="${i + 1}">${m}${MONTH_NOTE[i + 1] ? " – " + MONTH_NOTE[i + 1] : ""}</option>`).join("");
  $("month").value = state.month;
  const saved = localStorage.getItem("deer-area");
  $("area").value = areas.some((a) => a.id === saved) ? saved : areas[0].id;
  $("area").onchange = () => loadArea($("area").value, "jump");
  // picking a month or a period by hand is a manual time: the 15th of that month, at midday or at sunrise
  $("month").onchange = () => { const t = new Date(currentTime()); t.setDate(15); t.setMonth(+$("month").value - 1); setManual(t); };
  document.querySelectorAll(".seg button").forEach((b) => b.onclick = () => {
    const t = currentTime(), s = sunOn(t);
    setManual(atMins(t, Math.round(b.dataset.period === "day" ? (s.rise + s.set) / 2 : s.rise)));
  });
  // come back to where the map was last time
  let view = null;
  try { view = JSON.parse(localStorage.getItem("deer-view")); } catch { /* none */ }
  const at = view && areaAt(view.lat, view.lng);
  if (at) { $("area").value = at.id; map.setView([view.lat, view.lng], view.z); }
  await loadArea($("area").value, at ? "auto" : "first");
  map.on("moveend", () => {
    const c = map.getCenter();
    localStorage.setItem("deer-view", JSON.stringify({ lat: +c.lat.toFixed(5), lng: +c.lng.toFixed(5), z: map.getZoom() }));
    const a = areaAt(c.lat, c.lng);
    if (a && a.id !== state.area && !loadArea.busy) loadArea(a.id, "auto");
  });
  registerSW();
}
const inBounds = (b, lat, lng) => lng >= b[0] && lng <= b[2] && lat >= b[1] && lat <= b[3];
const areaAt = (lat, lng) => state.areas.find((a) => inBounds(a.bounds, lat, lng));
const tileQueryOf = (man) => `?v=${man.build || 0}`;
const boundsOf = (man) => [[man.bounds[1], man.bounds[0]], [man.bounds[3], man.bounds[2]]];

// how: "first" (app start), "jump" (picked from the list: the map goes there) or "auto" (the map was moved into it)
async function loadArea(id, how = "jump") {
  loadArea.busy = true;
  try { await loadAreaNow(id, how); } finally { loadArea.busy = false; }
}
async function loadAreaNow(id, how) {
  localStorage.setItem("deer-area", id);
  $("area").value = id;
  const base = `data/${id}/`, { man, ov } = state.all[id];
  const [spots, sun, model] = await Promise.all([getJSON(base + "spots.json"), getJSON(base + "sun.json"), getJSON(base + "model.json")]);
  Object.assign(state, { area: id, manifest: man, spots, sun, overlays: ov, model, selected: null, places: [], local: {}, focus: null,
    glass: { targets: [], lookouts: [], sel: null } });
  demGrid.area = null; drawGlass();
  if (how !== "auto") { route.pts = []; if (route.on) drawRoute(); }
  loadWalk();  // small; needed for walk-out times on pins, waypoints and the GPS box
  state.blocks = null;
  getJSON(base + "blocks.json").then((d) => { if (state.area === id) state.blocks = d; }).catch(() => {});
  getJSON(base + "places.json").then((p) => { if (state.area === id) state.places = p; }).catch(() => {});
  $("q").value = ""; $("q-results").innerHTML = ""; updateFocus();
  const b = man.bounds;
  if (how === "first" || (how === "jump" && !inBounds(b, map.getCenter().lat, map.getCenter().lng))) map.fitBounds(boundsOf(man));
  syncSpecies();
  walkGrid.area = null;
  if (!layers.base) {  // the map layers cover every area, so they are built once
    const o = state.overview, all = L.latLngBounds(state.areas.flatMap((a) => boundsOf(state.all[a.id].man)));
    map.setMaxBounds(o ? L.latLngBounds([o.bounds[1], o.bounds[0]], [o.bounds[3], o.bounds[2]]).pad(0.05) : all.pad(0.25));
    map.setMinZoom(o ? 7 : 8);
    setBase();
    const withWalk = state.areas.map((a) => state.all[a.id].man).filter((m) => m.walk && m.walk.tiles);
    $("lyr-walk").disabled = !withWalk.length;
    if (withWalk.length) {
      layers.walk = L.layerGroup(withWalk.map((m) => L.tileLayer(m.tiles.replace("{layer}", "walk") + tileQueryOf(m), { minZoom: 8, minNativeZoom: m.minzoom,
        maxNativeZoom: m.sel_maxzoom, maxZoom: 17, opacity: 0.55, bounds: boundsOf(m), errorTileUrl: "" })));
      const w = withWalk[0].walk, bands = w.bands_min.map((m) => m / 60), lab = (i) => i === 0 ? `under ${bands[0]} h` : i === bands.length ? `over ${bands[i - 1]} h` : `${bands[i - 1]}–${bands[i]} h`;
      $("walk-legend").innerHTML = w.colours.map((c, i) => `<span><i style="background:${c}"></i>${lab(i)}</span>`).join("");
    }
    buildOverlays();
  }
  applyTime(true);
  if (navigator.onLine) dropOldBuilds();  // the manifest came from the server, so older builds' tiles are stale
  updateOfflineStatus();
}

// Base map: Topo50 (downloaded LINZ tiles) when the area has it, else the LiDAR hillshade.
const anyTopo = () => state.areas.some((a) => state.all[a.id].man.topo50);
function baseKind() {
  const want = localStorage.getItem("deer-base") || "topo50";
  return want === "topo50" && anyTopo() ? "topo50" : "hillshade";
}
function setBase() {
  const kind = baseKind(), common = "Land, tracks, huts: DOC CC BY 4.0 · Model: Rempfler et al. 2025";
  if (layers.base) map.removeLayer(layers.base);
  // one tile layer an area; an area without Topo50 shows its hillshade
  const o = kind === "topo50" && state.overview;
  layers.base = L.layerGroup((o ? [L.tileLayer(o.tiles, { minZoom: 7, minNativeZoom: o.minzoom, maxNativeZoom: o.maxzoom, maxZoom: 17,
    bounds: [[o.bounds[1], o.bounds[0]], [o.bounds[3], o.bounds[2]]], attribution: o.attribution })] : []).concat(state.areas.map((a) => {
    const man = state.all[a.id].man, t = man.topo50;
    return kind === "topo50" && t
      ? L.tileLayer(t.tiles, { minZoom: 8, minNativeZoom: man.minzoom, maxNativeZoom: t.maxzoom, maxZoom: 17, bounds: boundsOf(man), attribution: `${t.attribution} · ${common}` })
      : L.tileLayer(man.tiles.replace("{layer}", "hillshade") + tileQueryOf(man), { minZoom: 8, minNativeZoom: man.minzoom, maxNativeZoom: man.maxzoom, maxZoom: 17,
          bounds: boundsOf(man), attribution: `Terrain: LINZ LiDAR CC BY 4.0 · ${common}` });
  })));
  layers.base.addTo(map);
  layers.base.getLayers().reverse().forEach((l) => l.bringToBack());  // the island overview ends up underneath
  document.body.dataset.base = kind;
  document.querySelectorAll("input[name=base]").forEach((r) => {
    r.checked = r.value === kind; r.disabled = r.value === "topo50" && !anyTopo(); });
  blendDeer();
}
// Over Topo50 the deer layer is multiplied into the map so contours, names and grid stay readable.
function blendDeer() {
  const c = layers.deer && layers.deer.getContainer();
  if (!c) return;
  const topo = baseKind() === "topo50";
  c.style.mixBlendMode = topo ? "multiply" : "normal";
  c.style.filter = topo ? "url(#deer-on-topo)" : "";
}
document.querySelectorAll("input[name=base]").forEach((r) => r.onchange = () => {
  localStorage.setItem("deer-base", r.value); setBase(); buildOverlays(); });

function buildOverlays() {
  for (const k of ["legal", "blocks", "tracks"]) if (layers[k]) map.removeLayer(layers[k]);
  const f = state.areas.flatMap((a) => state.all[a.id].ov.features), topo = baseKind() === "topo50";  // darker lines over the light map
  layers.legal = L.geoJSON({ type: "FeatureCollection", features: f.filter((x) => x.properties.kind === "huntable") },
    { style: { color: topo ? "#0a8f2e" : "#7dff7d", weight: 2, fill: false, opacity: 0.9 }, interactive: false });
  layers.blocks = L.geoJSON({ type: "FeatureCollection", features: f.filter((x) => x.properties.kind === "block") }, {
    style: (x) => ({ color: x.properties.status === "Permitted" ? (topo ? "#1f7a3a" : "#c6ffc6") : (topo ? "#d02020" : "#ff6b6b"),
      weight: 1.5, dashArray: "4 4" }),
    onEachFeature: (x, l) => l.bindPopup(() => {
      const el = document.createElement("div"), b = document.createElement("button");
      el.innerHTML = `<b>${esc(x.properties.name)}</b><br>${esc(x.properties.status)}<br>`;
      b.className = "linklike"; b.textContent = "Block info";
      b.onclick = () => { map.closePopup(); showBlock(x.properties.name, x.properties.status); };
      el.appendChild(b);
      return el;
    }) });
  layers.tracks = L.geoJSON({ type: "FeatureCollection", features: f.filter((x) => ["track", "road", "hut"].includes(x.properties.kind)) }, {
    style: (x) => x.properties.kind === "road" ? { color: "#ff4040", weight: 3 }
      : x.properties.kind === "hut" ? { color: "#222", weight: 2, fillColor: "#ffffff", fillOpacity: 1 }
      : { color: topo ? "#0a6fd0" : "#57c8ff", weight: 2, dashArray: "6 4" },
    pointToLayer: (x, ll) => L.circleMarker(ll, { radius: 6, color: "#222", weight: 2, fillColor: "#ffffff", fillOpacity: 1 }),
    onEachFeature: (x, l) => x.properties.name && l.bindPopup(`${x.properties.name}${x.properties.sub ? "<br>" + x.properties.sub : ""}`) });
  syncToggles();
}

function syncToggles() {
  const on = (id, layer) => { if (!layer) return; if ($(id).checked) layer.addTo(map); else map.removeLayer(layer); };
  on("lyr-deer", layers.deer); on("lyr-legal", layers.legal); on("lyr-blocks", layers.blocks);
  on("lyr-tracks", layers.tracks); on("lyr-spots", layers.spots); on("lyr-wpts", layers.wpts); on("lyr-pins", layers.pins);
  on("lyr-mytracks", layers.mytracks); on("lyr-walk", layers.walk);
  $("walk-legend").hidden = !$("lyr-walk").checked;
  blendDeer();
}
for (const id of ["lyr-deer", "lyr-legal", "lyr-blocks", "lyr-tracks", "lyr-spots", "lyr-wpts", "lyr-pins", "lyr-mytracks", "lyr-walk"]) $(id).onchange = syncToggles;
$("opacity").oninput = () => layers.deer && layers.deer.setOpacity(+$("opacity").value);

// ---------- time: the phone clock (auto) or a chosen date and time (manual) picks the month and the period
// Sunrise and sunset are computed for the actual date (see sunAlt below). Minutes are counted in fixed NZST
// (UTC+12), so daylight saving does not matter.
const NZST_MS = 12 * 3600e3;
function nzst(date) {
  const t = new Date(date.getTime() + NZST_MS);  // read with getUTC*: the NZST wall clock
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(), mins: t.getUTCHours() * 60 + t.getUTCMinutes() };
}
function atMins(date, mins) {  // the instant `mins` after NZST midnight on date's NZST day
  const { y, m, d } = nzst(date);
  return new Date(Date.UTC(y, m, d) - NZST_MS + mins * 60000);
}
const sunCache = {};
function sunOn(date) {  // sunrise and sunset on that date at the middle of the area, in minutes after NZST midnight
  const day0 = atMins(date, 0).getTime(), b = state.manifest.bounds, k = `${state.area}:${day0}`;
  if (!sunCache[k]) {  // computed (NOAA algorithm, with refraction), so it matches the Light table
    const [rise, set] = crossings((t) => sunAlt((b[1] + b[3]) / 2, (b[0] + b[2]) / 2, t), day0, -0.833);
    sunCache[k] = { rise: (rise - day0) / 60000, set: (set - day0) / 60000 };
  }
  return { ...sunCache[k], mins: nzst(date).mins };
}
// dusk/dawn layer within 2 h of sunrise or sunset, or in the dark; the day layer otherwise
function periodAt(date) { const s = sunOn(date); return (s.mins < s.rise + 120 || s.mins > s.set - 120) ? "night" : "day"; }
function currentTime() { return state.mode === "manual" ? state.when : new Date(); }
const clock = (t) => t.toLocaleTimeString("en-NZ", { hour: "2-digit", minute: "2-digit", hour12: false });
const dayName = (t) => t.toLocaleDateString("en-NZ", { weekday: "short", day: "numeric", month: "short" });

function applyTime(force = false) {
  if (!state.sun.length) return;
  const t = currentTime(), month = t.getMonth() + 1, period = periodAt(t);
  const changed = force || month !== state.month || period !== state.period;
  state.month = month; state.period = period;
  $("month").value = month;
  $("btn-time").hidden = state.mode === "manual";
  $("btn-time").textContent = `Now ${clock(t)}`;
  $("manual").hidden = state.mode !== "manual";
  $("btn-manual").textContent = `Manual: ${dayName(t)} ${clock(t)}`;
  if (changed) refresh(); else legend();
  if (!$("time").hidden) timePanel();
}
function setManual(t) { if (isNaN(t)) return; state.mode = "manual"; state.when = t; applyTime(); }
function setAuto() { state.mode = "auto"; state.when = null; applyTime(); }
setInterval(() => state.mode === "auto" && applyTime(), 60000);
document.addEventListener("visibilitychange", () => !document.hidden && state.mode === "auto" && applyTime());

function legend() {
  const t = currentTime(), s = sunOn(t);
  $("legend-text").textContent = `${t.getDate()} ${MONTHS[state.month - 1]} ${layerLabel()}` +
    ` · sun ${clock(atMins(t, Math.round(s.rise)))}–${clock(atMins(t, Math.round(s.set)))}`;
}

const localInput = (t) => new Date(t.getTime() - t.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
function timePanel() {
  const t = currentTime(), s = sunOn(t);
  $("time-input").value = localInput(t);
  $("time-status").textContent = (state.mode === "auto" ? "Following the phone clock, checked every minute. " : "Manual time. ") +
    `${dayName(t)} ${clock(t)} uses the ${MONTHS[state.month - 1]} ${state.period === "day" ? "day" : "dusk/dawn"} layer ` +
    `(sunrise ${clock(atMins(t, Math.round(s.rise)))}, sunset ${clock(atMins(t, Math.round(s.set)))}).`;
  $("btn-time-now").hidden = state.mode === "auto";
  lightTable(t);
}
$("btn-time").onclick = $("btn-manual").onclick = () => { timePanel(); show("time"); };
$("btn-back-now").onclick = $("btn-time-now").onclick = setAuto;
$("time-input").onchange = () => setManual(new Date($("time-input").value));
document.querySelectorAll("[data-quick]").forEach((b) => b.onclick = () => {
  const now = new Date();
  if (b.dataset.quick === "tomorrow6") { now.setDate(now.getDate() + 1); now.setHours(6, 0, 0, 0); setManual(now); }
  else setManual(atMins(now, Math.round(sunOn(now).set)));  // this evening, at sunset
});

// Layers and spot lists come in two sets: the base model, and one with sun and aspect added (suffix _sa).
function sunAspect() { return $("opt-sa").checked && !!state.manifest && state.manifest.layers.includes("01_day_sa"); }
// Species: red deer (monthly layers and ranked spots) or tahr (habitat types by season and sex; no ranked spots).
const SEASON_OF = [null, "summer", "summer", "autumn", "autumn", "autumn", "winter", "winter", "winter", "spring", "spring", "spring", "summer"];
// tahr facts for the active area, or, where it has none, for the first area that has
const tahrMan = () => (state.manifest && state.manifest.tahr) || state.areas.map((a) => state.all[a.id].man.tahr).find(Boolean) || null;
const hasTahr = () => !!tahrMan();
const species = () => state.species === "tahr" && hasTahr() ? "tahr" : "deer";
function key() {
  if (species() === "tahr") return `tahr_${SEASON_OF[state.month]}_${state.period}_${state.tahrSex}`;
  return `${String(state.month).padStart(2, "0")}_${state.period}${sunAspect() ? "_sa" : ""}`;
}
function layerLabel() {
  if (species() === "tahr") return `tahr ${state.tahrSex === "nanny" ? "nanny groups" : "bulls"}, ${SEASON_OF[state.month]} ${state.period === "day" ? "day" : "dusk/dawn"}` +
    (tahrMan().feral_range === false ? " · outside the feral range" : "");
  return `${state.period === "day" ? "day: lying up" : "dusk/dawn: feeding"}${sunAspect() ? " + sun, aspect" : ""}`;
}
function syncSpecies() {
  const t = species() === "tahr", m = tahrMan();
  document.querySelectorAll("input[name=species]").forEach((r) => { r.checked = r.value === species(); r.disabled = r.value === "tahr" && !hasTahr(); });
  document.querySelectorAll("input[name=tahrsex]").forEach((r) => { r.checked = r.value === state.tahrSex; });
  $("tahr-sex").hidden = !t;
  $("opt-sa").disabled = t;
  $("species-note").textContent = !hasTahr() ? "No tahr layer: DOC maps no tahr range in the built areas."
    : t && !state.manifest.tahr ? "No tahr layer in this part of the map: DOC maps no tahr range here."
    : !t ? "" : (m.feral_range === false ? "This area is outside the tahr feral range. DOC's policy here is zero tahr: shoot any you see and report them. " : "") +
      "Tahr shows habitat types, weighted by how strongly tahr chose them in one Rangitata study. It has no ranked spots. Evidence: medium. See ? for sources.";
}
document.querySelectorAll("input[name=species]").forEach((r) => r.onchange = () => {
  state.species = r.value; localStorage.setItem("deer-species", r.value); state.selected = null; syncSpecies(); refresh(); });
document.querySelectorAll("input[name=tahrsex]").forEach((r) => r.onchange = () => {
  state.tahrSex = r.value; localStorage.setItem("deer-tahr-sex", r.value); refresh(); });
function tahrInfo() {
  const m = tahrMan(), L = m.layers[key()], w = L.weights, sh = m.class_share_of_huntable_range;
  const rows = Object.keys(w).map((k) => `<tr><td>${k}${L.few_sightings.includes(k) ? " *" : ""}</td><td>${w[k]}× · ${Math.round((sh[k] || 0) * 100)}% of the ground</td></tr>`).join("");
  return `<h3>Tahr: what this layer shows</h3>
    <p><b>Evidence: medium.</b> Stronger colour = a habitat type tahr chose more often than its share of the ground, in one study at Carneys Creek
    in the Rangitata (Forsyth 1997: 897 sightings in the three hours after dawn and before dusk, bulls and nannies separately, by season). It shows
    types of ground, not single places, so there are no ranked spots. Nobody has published a GPS study of tahr in New Zealand.</p>
    <h2>${state.tahrSex === "nanny" ? "Nanny groups" : "Bulls"}, ${SEASON_OF[state.month]}, ${state.period === "day" ? "day" : "dusk/dawn"}</h2>
    <table>${rows}</table>
    <p class="note">1× means used in proportion to how much there is; above 1 chosen, below 1 avoided.${L.few_sightings.length ? " * fewer than 20 sightings." : ""}
    Forest, farmland, riverbed and water were not studied and are left blank.</p>
    ${L.day_band_m ? `<p>By day nanny groups climb and bed high in the bluffs (Tustin &amp; Parkes 1988, one herd in the Godley). Here the day layer favours
      ground between ${fmt(L.day_band_m[0])} m and ${fmt(L.day_band_m[1])} m; ground outside that band counts ${m.day_outside} as much.</p>`
      : state.period === "day" ? "<p>No study has followed bulls through the day, so this is the same as their dawn and dusk layer.</p>" : ""}
    <h2>Assumptions</h2>
    <ul><li>Which ground counts as each habitat type: from the national Land Cover Database (2023), Topo50 scree and slope (grass steeper than 30° is "grass bluff").</li>
    <li>Winter: there is no snow layer. In the study most ground was under snow in winter; gentle grassland takes the study's snow figure.</li>
    <li>Day heights are set from this area's upper limit of vegetation (${fmt(m.veg_limit_m)} m) and the Godley herd's heights relative to theirs.</li></ul>
    ${m.feral_range === false ? `<p class="warn">This area is outside the tahr feral range. DOC's policy here is zero tahr: shoot any you see and report them.</p>` : ""}
    <h2>Good to know</h2>
    <p>The rut runs April to July; mature bulls join the nanny groups from late April to August and live apart from them from about September to May.
    Nanny groups feed low at first and last light and bed high over midday. Tahr can be hunted all year; DOC encourages taking nannies as well as bulls.
    Shown only on huntable public land inside DOC's mapped tahr range (${Math.round(m.huntable_in_tahr_range_share * 100)}% of this area).</p>
    <h2>Sources and licences</h2>
    <p class="note">Forsyth D.M. 1997, PhD thesis, Lincoln University (hdl 10182/1774) · Tustin K.G. &amp; Parkes J.P. 1988, NZ J Ecology 11: 51-59 ·
    Tahr range: Department of Conservation, Distribution of Himalayan Tahr 2014, CC BY 3.0 NZ · Land cover: LCDB v6.0, Manaaki Whenua Landcare Research,
    CC BY 4.0 · Rules: Himalayan Thar Control Plan 1993 and DOC's yearly operational plan. Data built ${state.manifest.built}.</p>`;
}
$("opt-sa").checked = localStorage.getItem("deer-sa") !== "off";
$("opt-sa").onchange = () => { localStorage.setItem("deer-sa", $("opt-sa").checked ? "on" : "off"); state.selected = null; refresh(); };

// ---------- the deer and tahr layers are drawn on the phone
// A worker scores each map tile from the input tiles (score-core.js follows deermap/model.py), so one set of
// inputs serves every month, time of day, switch and species.
const scorer = { worker: null, seq: 0, gen: 0, waiting: new Map() };
function scoreAsk(msg) {
  if (!scorer.worker) {
    scorer.worker = new Worker("score-worker.js");
    scorer.worker.onmessage = (e) => { const w = scorer.waiting.get(e.data.id); scorer.waiting.delete(e.data.id); if (w) w(e.data); };
  }
  return new Promise((res) => { const id = ++scorer.seq; scorer.waiting.set(id, res); scorer.worker.postMessage({ ...msg, id }); });
}
// what the worker needs to score the layer on show (or, with when, the red deer layer for that date and time)
function scoreJob(when) {
  const tahr = !when && species() === "tahr";
  // every area's input tiles; the worker joins them where areas meet
  const regions = state.areas.map((a) => state.all[a.id].man).filter((m) => m.inputs && (!tahr || (m.tahr && m.tahr.layers[key()]))).map((m) => ({
    url: m.inputs + tileQueryOf(m), bounds: m.bounds, tahr: tahr ? { layer: m.tahr.layers[key()], outside: m.tahr.day_outside } : null }));
  if (when) return { regions, spec: ScoreCore.deerSpec(state.model, when.getMonth() + 1, periodAt(when), false) };
  if (tahr) return { regions, tahr: true };
  return { regions, spec: ScoreCore.deerSpec(state.model, state.month, state.period, sunAspect()) };
}
const ScoreLayer = L.GridLayer.extend({
  createTile(coords, done) {
    const cv = L.DomUtil.create("canvas", "leaflet-tile");
    cv.width = cv.height = 256;
    scoreAsk({ kind: "tile", gen: this.options.gen, z: coords.z, x: coords.x, y: coords.y, ...this.options.job }).then((r) => {
      if (r.rgba) cv.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(r.rgba), 256, 256), 0, 0);
      done(r.error ? new Error(r.error) : null, cv);
    });
    return cv;
  },
});

function refresh() {
  document.querySelectorAll(".seg button").forEach((b) => b.classList.toggle("on", b.dataset.period === state.period));
  const man = state.manifest, sig = `${species()}:${key()}`;
  if (sig !== scorer.sig) {  // the layer covers every area, so moving into another area leaves it alone
    if (layers.deer) map.removeLayer(layers.deer);
    scorer.gen++; scorer.sig = sig;
    if (scorer.worker) scorer.worker.postMessage({ kind: "gen", gen: scorer.gen });
    layers.deer = new ScoreLayer({ minZoom: 8, minNativeZoom: ScoreCore.MINZOOM, maxNativeZoom: ScoreCore.MAXZOOM, maxZoom: 17,
      opacity: +$("opacity").value, updateWhenIdle: true, keepBuffer: 1, gen: scorer.gen, job: scoreJob() });
  }
  syncToggles();
  legend();
  drawSpots();
  updateTop();
  if (state.focus) {  // the radius list belongs to one layer: rebuild it, and drop a spot picked from the old one
    if (state.selected && state.selected.n) { state.selected = null; if (!$("sheet").hidden) show(null); }
    updateFocus();
  } else if (state.selected) showSpot(state.selected.rank);
}

// ---------- spots
// With a search area picked the map shows its spots (numbered within the circle); otherwise the area's top 15.
function drawSpots() {
  layers.spots.clearLayers();
  const f = state.focus, sel = state.selected;
  for (const s of f ? (f.spots || []) : (state.top || (state.spots[key()] || []).slice(0, 15))) {
    const on = sel && sel.lat === s.lat && sel.lon === s.lon;
    const icon = L.divIcon({ className: `spot-icon ${state.period}${f ? " local" : ""}${flagged(s) ? " flag" : ""}${on ? " sel" : ""}`,
      html: `<div>${s.n || s.rank}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] });
    L.marker([s.lat, s.lon], { icon }).on("click", () => showSpot(s)).addTo(layers.spots);
  }
}

function why(s) {
  const out = [];
  if (state.period === "day") {
    out.push(`${s.tree_cover_pct}% tree cover (deer pick dense cover by day)`);
    out.push(`${fmt(s.d_trail_m)} m from the nearest DOC track (they keep away from tracks by day)`);
    out.push(`${s.slope_deg}° slope (steeper ground by day)`);
  } else {
    out.push(`${s.open_pct}% open ground, ${s.tree_cover_pct}% trees (more open ground at night and twilight)`);
    out.push(`${s.slope_deg}° slope (gentler ground at night)`);
    out.push(`${fmt(s.d_trail_m)} m from the nearest DOC track (at night deer are less wary of tracks)`);
  }
  out.push(`${fmt(s.elev_m)} m up: the model compares this with ground a deer could reach in about 3 h`);
  if (sunAspect()) out.push(`faces ${s.aspect}: aspect is counted, from a GPS study of sika hinds in the Kaweka Range` +
    (state.period === "night" ? `; so is direct sun at first and last light (${s.sun_min_2h_after_sunrise} and ${s.sun_min_2h_before_sunset} min here)` : ""));
  return out;
}

function showSpot(spot) {  // a spot object, or a rank in the area's top list
  const s = typeof spot === "object" ? spot : (state.top || state.spots[key()] || []).find((x) => x.rank === spot);
  if (!s) { state.selected = null; show(null); return; }
  const label = s.n ? `${s.n} near ${state.focus.name}` : `${s.rank}`;
  state.selected = s;
  drawSpots();
  const warn = [];
  if (onShingle(s)) warn.push("On riverbed shingle (Topo50). DOC excludes some riverbeds from hunting" +
    (state.area === "arthurs-pass-region" ? " (at Arthur's Pass: the Taramakau, and the Waimakariri below Bealey Bridge)" : "") + "; check the block page.");
  if (s.d_road_m < 500) warn.push(`${fmt(s.d_road_m)} m from a road. DOC excludes road corridors from hunting but publishes no width; check the block page.`);
  if (s.pct_worst_radius < 99) warn.push("Rank depends on the assumed reach; treat it as weaker.");
  if (state.period === "night" && s.forsyth_class !== "forest" && s.elev_m < 700)
    warn.push("Valley floor: an NZ study (Forsyth 2010) saw deer there less than expected in every season.");
  const sunTxt = `${s.sun_min_2h_after_sunrise} min of sun in the 2 h after sunrise, ${s.sun_min_2h_before_sunset} min before sunset${sunAspect() && state.period === "night" ? "" : " (information only)"}`;
  $("sheet-body").innerHTML = `
    <h3>${MONTHS[state.month - 1]} ${state.period === "day" ? "day" : "dusk/dawn"} · spot ${label}</h3>
    <p class="note">${s.pcl_name || ""}${s.hunt_block ? ` · block: <button class="linklike" id="btn-spot-block">${esc(s.hunt_block)}</button>` : ""}</p>
    <table>
      <tr><td>NZTM</td><td>E ${s.nztm_e}  N ${s.nztm_n}</td></tr>
      <tr><td>Lat, lon</td><td>${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}</td></tr>
      <tr><td>Height, slope, faces</td><td>${fmt(s.elev_m)} m, ${s.slope_deg}°, ${s.aspect}</td></tr>
      <tr><td>Selection</td><td>${s.rss_vs_reachable}× the average ground reachable from here</td></tr>
      <tr><td>Water</td><td>${fmt(s.d_water_m)} m</td></tr>
      ${s.walk_in_min != null ? `<tr><td>Walk from a road</td><td>about ${dur(s.walk_in_min)} in, ${dur(s.walk_out_min)} back out (estimate)</td></tr>` : ""}
      ${s.walk_hut_min != null && s.walk_out_min - s.walk_hut_min >= 10 ? `<tr><td>Nearest hut</td><td>about ${dur(s.walk_hut_min)} walk (estimate)</td></tr>` : ""}
      <tr><td>NZ study class</td><td>${s.forsyth_class}${s.forsyth_used_more_than_expected ? " (used more than expected this season)" : ""}</td></tr>
      <tr><td>DOC 2014 deer abundance</td><td>${({ H: "high", M: "medium", L: "low" })[s.doc_2014_abundance] || "–"}</td></tr>
      <tr><td>Sun</td><td>${sunTxt}</td></tr>
      ${state.me ? `<tr><td>From you</td><td id="spot-dist"></td></tr>` : ""}
    </table>
    <h2>Why it ranks</h2><ul>${why(s).map((x) => `<li>${x}</li>`).join("")}</ul>
    ${warn.length ? `<h2>Check</h2><ul class="warn">${warn.map((x) => `<li>${x}</li>`).join("")}</ul>` : ""}
    <button class="wide" id="btn-target">Point me here</button>
    <button class="wide" id="btn-save-spot">Save as waypoint</button>
    <button class="wide" id="btn-glass-add">Add to glassing targets</button>`;
  $("btn-glass-add").onclick = () => { addTarget(s, `${MONTHS[state.month - 1]} ${state.period === "day" ? "day" : "dusk/dawn"} ${label}`); drawGlass(); show("glass"); };
  if ($("btn-spot-block")) $("btn-spot-block").onclick = () => showBlock(s.hunt_block, "Permitted");
  $("btn-target").onclick = () => { state.target = { lat: s.lat, lng: s.lon, name: `${MONTHS[state.month - 1]} ${state.period} ${label}` }; updateGps(); show(null); };
  $("btn-save-spot").onclick = () => addWpt(s.lat, s.lon, `${MONTHS[state.month - 1]} ${state.period} ${label}`);
  updateGps();
  show("sheet");
}

// ---------- search: huts, track ends and named places, then the top spots within a radius of the one picked
const KIND = { hut: "Hut", track: "Track", place: "Place" };
const dist = (m) => m > 2000 ? fmt(m / 1000, 1) + " km" : Math.round(m) + " m";
const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);
$("btn-search").onclick = () => { show($("search").hidden ? "search" : null); };
$("q").oninput = () => {
  const q = $("q").value.trim().toLowerCase(), c = map.getCenter();
  const hits = !q ? [] : state.places.filter((p) => p[0].toLowerCase().includes(q))
    .map((p) => ({ p, starts: p[0].toLowerCase().startsWith(q) ? 0 : 1, d: c.distanceTo([p[3], p[4]]) }))
    .sort((a, b) => a.starts - b.starts || a.d - b.d).slice(0, 30);
  $("q-results").innerHTML = hits.map((h, i) => `<button class="hit" data-i="${i}"><span class="grow">${esc(h.p[0])}<br>
    <small>${esc(h.p[2])}</small></span><small>${KIND[h.p[1]]}</small></button>`).join("") ||
    (q ? `<p class="note">No hut, track or place name in this area matches.</p>` : "");
  $("q-results").querySelectorAll(".hit").forEach((b) => b.onclick = () => {
    const p = hits[+b.dataset.i].p;
    state.focus = { name: p[0], detail: p[2], lat: p[3], lon: p[4], km: +$("radius").value };
    $("q").value = ""; $("q-results").innerHTML = "";
    updateFocus(true);
  });
};
$("radius").oninput = () => { if (state.focus) { state.focus.km = +$("radius").value; updateFocus(true); } };
$("btn-focus-clear").onclick = () => { state.focus = null; if (state.selected && state.selected.n) state.selected = null; updateFocus(); };

async function localSpots(area, k) {
  if (!state.local[k]) {
    const j = await getJSON(`data/${area}/local/${k}.json`);
    if (area !== state.area) return [];
    state.local[k] = j.rows.map((r) => Object.fromEntries(j.fields.map((f, i) => [f, r[i]])));
  }
  return state.local[k];
}

async function updateFocus(fit = false) {
  const f = state.focus;
  layers.focus.clearLayers();
  $("focus").hidden = !f;
  if (!f) { drawSpots(); return; }
  const c = L.latLng(f.lat, f.lon), k = key();
  const ring = L.circle(c, { radius: f.km * 1000, color: "#e8590c", weight: 2.5, fill: false, dashArray: "8 6", interactive: false }).addTo(layers.focus);
  L.circleMarker(c, { radius: 5, color: "#fff", weight: 2, fillColor: "#e8590c", fillOpacity: 1 }).bindPopup(esc(f.name)).addTo(layers.focus);
  if (fit) map.fitBounds(ring.getBounds(), { paddingTopLeft: [10, 110], paddingBottomRight: [10, 10] });
  $("focus-name").textContent = `${f.name} (${f.detail})`;
  $("radius").value = f.km; $("radius-val").textContent = `${f.km} km`;
  const all = await localSpots(state.area, k).catch(() => null);
  if (state.focus !== f || key() !== k) return;  // something newer was picked while this loaded
  const inside = (all || []).filter(passes).map((s) => ({ s, d: c.distanceTo([s.lat, s.lon]) })).filter((x) => x.d <= f.km * 1000);
  f.spots = inside.slice(0, 10).map(({ s, d }, i) => ({ ...s, n: i + 1, d, brg: bearing(c, L.latLng(s.lat, s.lon)) }));
  const when = `${MONTHS[state.month - 1]} ${state.period === "day" ? "day" : "dusk/dawn"}`;
  $("focus-note").textContent = species() === "tahr" ? "Tahr has no ranked spots: the studies give types of ground, not single places. Switch to red deer for spots."
    : !all ? "The spot list for this layer is not on the phone. Go online once, or save the area again."
    : !inside.length ? `No spots on huntable land within ${f.km} km for ${when}. Try a larger radius.`
    : `Best ${f.spots.length} of ${inside.length} spots within ${f.km} km for ${when}${filterOn() ? " (filtered)" : ""}. Distance and bearing (true) are in a straight line from ${f.name}.`;
  $("focus-list").innerHTML = f.spots.map((s, i) => `<button class="hit" data-i="${i}"><span class="num ${state.period}">${s.n}</span>
    <span class="grow">${dist(s.d)} ${compass(s.brg)} (${Math.round(s.brg)}°)<br><small>${fmt(s.elev_m)} m, ${s.slope_deg}° ${s.aspect}, ${s.tree_cover_pct}% trees${s.walk_in_min != null ? `, ${dur(s.walk_in_min)} walk in` : ""}</small></span>
    <small class="right">${flagged(s) ? `<span class="flagtag">check</span><br>` : ""}${s.rss_vs_reachable}×</small></button>`).join("");
  $("focus-list").querySelectorAll(".hit").forEach((b) => b.onclick = () => {
    const s = f.spots[+b.dataset.i]; map.setView([s.lat, s.lon], Math.max(map.getZoom(), 14)); showSpot(s); });
  drawSpots();
}

// ---------- walk time (Tobler estimate from deermap.walktime) and the spot filters
const dur = (m) => m == null ? "–" : m < 60 ? `${Math.round(m / 5) * 5} min` : `${Math.floor(m / 60)} h ${String(Math.round(m % 60 / 5) * 5 % 60).padStart(2, "0")}`;
const flt = { walk: +(localStorage.getItem("deer-flt-walk") || 0), slope: +(localStorage.getItem("deer-flt-slope") || 0),
  flats: localStorage.getItem("deer-flt-flats") === "1", clear: localStorage.getItem("deer-flt-clear") === "1" };
$("flt-walk").value = flt.walk; $("flt-slope").value = flt.slope; $("flt-flats").checked = flt.flats; $("flt-clear").checked = flt.clear;
// riverbed = shingle on the Topo50 map; river flat = that, or ground at least half open within 100 m of water
const ROAD_FLAG_M = 200;
const onShingle = (s) => !!s.topo50 && s.topo50.includes("shingle");
const riverFlat = (s) => onShingle(s) || (s.open_pct >= 50 && s.d_water_m <= 100);
const flagged = (s) => onShingle(s) || s.d_road_m < ROAD_FLAG_M;  // DOC excludes road corridors and some riverbeds: red ring
const filterOn = () => flt.walk > 0 || flt.slope > 0 || flt.flats || flt.clear;
const passes = (s) => (!flt.walk || (s.walk_in_min != null && s.walk_in_min <= flt.walk)) && (!flt.slope || s.slope_deg <= flt.slope)
  && (!flt.flats || riverFlat(s)) && (!flt.clear || !flagged(s));
for (const k of ["flats", "clear"]) $(`flt-${k}`).onchange = () => {
  flt[k] = $(`flt-${k}`).checked; localStorage.setItem(`deer-flt-${k}`, flt[k] ? "1" : "0"); state.selected = null; refresh(); };
for (const k of ["walk", "slope"]) $(`flt-${k}`).onchange = () => {
  flt[k] = +$(`flt-${k}`).value; localStorage.setItem(`deer-flt-${k}`, flt[k]); state.selected = null; refresh(); };
async function updateTop() {  // with a filter on, the top 15 come from the full list of peaks for this layer
  const k = key(), area = state.area, run = ++updateTop.run;
  state.top = null;
  if (filterOn()) {
    const all = await localSpots(area, k).catch(() => []);
    if (run !== updateTop.run) return;  // a newer change of filter, time or area has taken over
    state.top = all.filter(passes).slice(0, 15).map((s, i) => ({ ...s, rank: i + 1 }));
  }
  $("legend-text").textContent = $("legend-text").textContent.replace(" · filtered", "") + (filterOn() ? " · filtered" : "");
  drawSpots();
}
updateTop.run = 0;
const RAW = { colorSpaceConversion: "none", premultiplyAlpha: "none" };  // data images: read the bytes as stored
// walk minutes at any point, read from two small images (16-bit minutes in the red and green channels, 64 m cells)
const walkGrid = { area: null, loading: null, in: null, out: null, hut: null };
async function loadWalk() {
  const w = state.manifest.walk, area = state.area;
  if (!w) return false;
  if (walkGrid.area === area) return true;
  walkGrid.loading ||= (async () => {
    const read = async (name) => {
      const bmp = await createImageBitmap(await (await fetch(`data/${area}/${name}`)).blob(), RAW), cv = document.createElement("canvas");
      cv.width = w.cols; cv.height = w.rows;
      const ctx = cv.getContext("2d");
      ctx.drawImage(bmp, 0, 0);
      const px = ctx.getImageData(0, 0, w.cols, w.rows).data, out = new Uint16Array(w.cols * w.rows);
      for (let i = 0; i < out.length; i++) out[i] = px[i * 4] | (px[i * 4 + 1] << 8);
      return out;
    };
    try {
      const a = await read("walk_in.png"), b = await read("walk_out.png"), c = await read("walk_hut.png").catch(() => null);
      if (area === state.area) Object.assign(walkGrid, { area, in: a, out: b, hut: c });
    }
    catch { /* not saved for offline yet */ }
    walkGrid.loading = null;
  })();
  await walkGrid.loading;
  return walkGrid.area === area;
}
function walkAt(lat, lon) {  // { in, out } minutes, or null off the grid or before the grid has loaded
  const w = state.manifest.walk;
  if (!w || walkGrid.area !== state.area) return null;
  const [e, n] = toNZTM(lat, lon), c = Math.round((e - w.e0) / w.cell), r = Math.round((w.n0 - n) / w.cell);
  if (r < 0 || c < 0 || r >= w.rows || c >= w.cols) return null;
  const a = walkGrid.in[r * w.cols + c], b = walkGrid.out[r * w.cols + c];
  return a === 65535 ? null : { in: a, out: b, hut: walkGrid.hut ? walkGrid.hut[r * w.cols + c] : null };
}
// "about 2 h 10 walk out to a road; 40 min to the nearest hut", for the GPS box, sightings and waypoints
function packOut(lat, lon) {
  const w = walkAt(lat, lon);
  return !w ? "" : `about ${dur(w.out)} walk out to a road` + (w.hut != null && w.out - w.hut >= 10 ? `; ${dur(w.hut)} to the nearest hut` : "");
}

// ---------- glassing: open ground with a line of sight to chosen spots (computed in glass-worker.js)
const GLASS = { eye: 1.7, tgt: 1.0, rmin: 300, rmax: 4000, needOpen: 50, spacing: 300, top: 10, maxTargets: 12 };
const demGrid = { area: null, h: null, open: null };
async function loadDem() {
  const d = state.manifest.dem, area = state.area;
  if (!d) return false;
  if (demGrid.area === area) return true;
  const bmp = await createImageBitmap(await (await fetch(`data/${area}/dem.png`)).blob(), RAW), cv = document.createElement("canvas");
  cv.width = d.cols; cv.height = d.rows;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, d.cols, d.rows).data, h = new Uint16Array(d.cols * d.rows), open = new Uint8Array(d.cols * d.rows);
  for (let i = 0; i < h.length; i++) { h[i] = px[i * 4] | (px[i * 4 + 1] << 8); open[i] = px[i * 4 + 2]; }
  if (area === state.area) Object.assign(demGrid, { area, h, open });
  return demGrid.area === area;
}
function addTarget(s, name) {
  const g = state.glass;
  if (g.targets.some((t) => t.lat === s.lat && t.lon === s.lon)) return;
  if (g.targets.length >= GLASS.maxTargets) { alert(`Up to ${GLASS.maxTargets} targets at a time.`); return; }
  g.targets.push({ lat: s.lat, lon: s.lon, name, trees: s.tree_cover_pct });
  g.lookouts = []; g.sel = null;
}
$("btn-glass-open").onclick = () => { drawGlass(); show("glass"); };
$("btn-glass-focus").onclick = () => {
  const f = state.focus;
  if (!f || !f.spots || !f.spots.length) return;
  state.glass = { targets: [], lookouts: [], sel: null };
  for (const s of f.spots) addTarget(s, `${s.n} near ${f.name}`);
  drawGlass(); show("glass"); findLookouts();
};
$("btn-glass-clear").onclick = () => { state.glass = { targets: [], lookouts: [], sel: null }; $("glass-status").textContent = ""; drawGlass(); };
$("btn-glass-run").onclick = findLookouts;
async function findLookouts() {
  const g = state.glass, d = state.manifest.dem, st = $("glass-status");
  if (!g.targets.length) { st.textContent = "Add at least one target spot first."; return; }
  if (!d) { st.textContent = "This area has no height grid yet; export it again on the PC."; return; }
  st.textContent = "Working out lines of sight…";
  $("btn-glass-run").disabled = true;
  try {
    if (!(await loadDem())) throw new Error("the height grid is not on the phone; go online once or save the area again");
    await loadWalk();
    const w = state.manifest.walk, area = state.area;
    const targets = g.targets.map((t) => { const [e, n] = toNZTM(t.lat, t.lon); return { r: Math.round((d.n0 - n) / d.cell), c: Math.round((e - d.e0) / d.cell) }; })
      .map((t) => ({ r: Math.max(0, Math.min(d.rows - 1, t.r)), c: Math.max(0, Math.min(d.cols - 1, t.c)) }));
    const res = await new Promise((resolve, reject) => {
      const wk = new Worker("glass-worker.js");
      wk.onmessage = (e) => { wk.terminate(); resolve(e.data); };
      wk.onerror = (e) => { wk.terminate(); reject(new Error(e.message || "the calculation failed")); };
      wk.postMessage({ dem: demGrid.h, open: demGrid.open, rows: d.rows, cols: d.cols, cell: d.cell, e0: d.e0, n0: d.n0, targets, ...GLASS,
        walk: w && walkGrid.area === area ? { in: walkGrid.in, e0: w.e0, n0: w.n0, cell: w.cell, rows: w.rows, cols: w.cols } : null });
    });
    if (area !== state.area || g !== state.glass) return;
    g.lookouts = res.lookouts.map((k, i) => { const [lat, lon] = fromNZTM(d.e0 + k.c * d.cell, d.n0 - k.r * d.cell); return { ...k, i: i + 1, lat, lon }; });
    g.sel = g.lookouts[0] || null;
    st.textContent = g.lookouts.length ? `${fmt(res.cells)} open cells can see at least one target. The best ${g.lookouts.length}, at least ${GLASS.spacing} m apart:`
      : "No open ground within 4 km has a clear line to these targets. Try other targets.";
  } catch (e) { st.textContent = "Could not work it out: " + e.message; }
  $("btn-glass-run").disabled = false;
  drawGlass();
}
const bandName = (m) => m <= 1500 ? "binoculars" : m <= 3000 ? "spotting scope" : "long range";
function lookoutText(k) {
  const ds = k.dists.filter((x) => x != null), lo = Math.min(...ds), hi = Math.max(...ds);
  return `sees ${k.n} of ${state.glass.targets.length} · ${lo === hi ? dist(lo) : `${dist(lo)}–${dist(hi)}`} · ${bandName(hi)}`;
}
function drawGlass() {
  const g = state.glass;
  layers.glass.clearLayers();
  g.targets.forEach((t, i) => L.marker([t.lat, t.lon], { icon: L.divIcon({ className: "tgt-icon", html: `<div>T${i + 1}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
    zIndexOffset: 500 }).bindPopup(`Target ${i + 1}: ${esc(t.name)}`).addTo(layers.glass));
  if (g.sel) g.sel.dists.forEach((dd, ti) => { if (dd != null) L.polyline([[g.sel.lat, g.sel.lon], [g.targets[ti].lat, g.targets[ti].lon]],
    { color: "#1971c2", weight: 2.5, opacity: 0.9, dashArray: "2 6", interactive: false }).addTo(layers.glass); });
  for (const k of g.lookouts) L.marker([k.lat, k.lon], { icon: L.divIcon({ className: `look-icon${k === g.sel ? " sel" : ""}`, html: `<div>${k.i}</div>`,
    iconSize: [26, 26], iconAnchor: [13, 13] }), zIndexOffset: 600 })
    .bindPopup(`<b>Lookout ${k.i}</b><br>${esc(lookoutText(k))}<br>${nztmText(k.lat, k.lon)}<br>${fmt(k.h)} m${k.walk != null ? `, about ${dur(k.walk)} walk in` : ""}`)
    .on("click", () => { g.sel = k; drawGlass(); }).addTo(layers.glass);
  $("glass-targets").innerHTML = g.targets.length ? g.targets.map((t, i) => `<div class="wpt"><span>T${i + 1}: ${esc(t.name)}` +
    `${t.trees >= 50 ? `<br><small class="warn">${t.trees}% tree cover here: animals may be hidden</small>` : ""}</span>
    <span><button data-tdel="${i}">✕</button></span></div>`).join("") : "<p class='note'>No targets yet.</p>";
  $("glass-targets").querySelectorAll("[data-tdel]").forEach((b) => b.onclick = () => { g.targets.splice(+b.dataset.tdel, 1); g.lookouts = []; g.sel = null;
    $("glass-status").textContent = ""; drawGlass(); });
  $("glass-list").innerHTML = g.lookouts.map((k, i) => `<button class="hit" data-i="${i}"><span class="num look">${k.i}</span>
    <span class="grow">${esc(lookoutText(k))}<br><small>${fmt(k.h)} m${k.walk != null ? `, about ${dur(k.walk)} walk in` : ""}</small></span></button>`).join("");
  $("glass-list").querySelectorAll(".hit").forEach((b) => b.onclick = () => {
    g.sel = g.lookouts[+b.dataset.i]; drawGlass();
    map.fitBounds(L.latLngBounds([[g.sel.lat, g.sel.lon], ...g.targets.filter((_, ti) => g.sel.dists[ti] != null).map((t) => [t.lat, t.lon])]),
      { paddingTopLeft: [30, 130], paddingBottomRight: [80, 40], maxZoom: 15 });
    show(null);
  });
}

// ---------- route help: tap out a line, get distance, bearing, climb, a height profile and time estimates
// No routing: the line is whatever the user taps. Heights come from the 32 m grid used for glassing.
const route = { on: false, pts: [], stats: null };
function groundAt(lat, lon) {  // metres, bilinear, or null off the grid
  const d = state.manifest.dem;
  if (!d || demGrid.area !== state.area) return null;
  const [e, n] = toNZTM(lat, lon), x = (e - d.e0) / d.cell, y = (d.n0 - n) / d.cell;
  if (x < 0 || y < 0 || x > d.cols - 1 || y > d.rows - 1) return null;
  const c = Math.min(d.cols - 2, Math.floor(x)), r = Math.min(d.rows - 2, Math.floor(y)), fx = x - c, fy = y - r, H = (rr, cc) => demGrid.h[rr * d.cols + cc] * 0.1;
  return (H(r, c) * (1 - fx) + H(r, c + 1) * fx) * (1 - fy) + (H(r + 1, c) * (1 - fx) + H(r + 1, c + 1) * fx) * fy;
}
function routeStats(pts) {
  const s = { dist: 0, up: 0, down: 0, onTrack: 0, offTrack: 0, naismith: null, prof: [], heights: true, legs: [], steep: 0 };
  let ref = null, prev = null;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], len = a.distanceTo(b), n = Math.max(1, Math.ceil(len / 30));
    s.legs.push({ d: len, brg: bearing(a, b) });
    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
      const t = k / n, h = groundAt(a.lat + (b.lat - a.lat) * t, a.lng + (b.lng - a.lng) * t), d = s.dist + len * t;
      if (h == null) { s.heights = false; continue; }
      s.prof.push({ d, h });
      if (prev) {  // Tobler: 6 exp(-3.5 |slope + 0.05|) km/h, slope signed in the direction of travel
        const run = d - prev.d, rise = h - prev.h;
        if (run > 0) s.onTrack += Math.hypot(run, rise) / (6 / 3.6 * Math.exp(-3.5 * Math.abs(rise / run + 0.05))) / 60;
        if (run > 0 && Math.abs(rise / run) > Math.tan(30 * RAD)) s.steep += run;  // metres of the line steeper than 30 degrees
      }
      if (ref == null) ref = h;
      else if (h - ref >= 5) { s.up += h - ref; ref = h; } else if (ref - h >= 5) { s.down += ref - h; ref = h; }
      prev = { d, h };
    }
    s.dist += len;
  }
  if (s.heights && s.prof.length > 1) { s.offTrack = s.onTrack / 0.6; s.naismith = s.dist / 5000 * 60 + s.up / 600 * 60; }
  else s.onTrack = s.offTrack = null;
  return s;
}
function drawRoute() {
  layers.route.clearLayers();
  $("routebar").hidden = !route.on;
  if (!route.on) return;
  const p = route.pts, s = route.stats = routeStats(p);
  if (p.length > 1) L.polyline(p, { color: "#0b7285", weight: 4, opacity: 0.95, interactive: false }).addTo(layers.route);
  p.forEach((ll) => L.marker(ll, { icon: L.divIcon({ className: "route-pt", html: "<div></div>", iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false }).addTo(layers.route));
  const last = s.legs[s.legs.length - 1];
  $("route-text").innerHTML = p.length < 2 ? "Tap the map to add points along your route." :
    `<b>${dist(s.dist)}</b>${s.heights ? ` · ↑${fmt(s.up)} m ↓${fmt(s.down)} m` : " · no heights outside the mapped area"}` +
    (s.onTrack != null ? (s.steep / s.dist > 0.1 ? `<br><span class="warn">${Math.round(s.steep / s.dist * 100)}% steeper than 30°: see Profile</span>`
      : `<br>About ${dur(s.onTrack)} on a track, ${dur(s.offTrack)} off-track`) : "") +
    `<br><small>Last leg ${dist(last.d)} at ${Math.round(last.brg)}° ${compass(last.brg)} (true)</small>`;
  $("btn-route-undo").disabled = !p.length;
  $("btn-route-prof").disabled = $("btn-route-save").disabled = p.length < 2;
}
map.on("click", (e) => { if (route.on) { route.pts.push(e.latlng); drawRoute(); } });
$("btn-route-open").onclick = async () => { route.on = true; show(null); drawRoute(); if (await loadDem().catch(() => false)) drawRoute(); };
$("btn-route-undo").onclick = () => { route.pts.pop(); drawRoute(); };
$("btn-route-end").onclick = () => { route.on = false; route.pts = []; drawRoute(); if (!$("profile").hidden) show(null); };
$("btn-route-prof").onclick = () => {
  const s = route.stats, P = s.prof, W = 340, Hh = 150, m = { l: 38, r: 8, t: 10, b: 20 };
  if (P.length > 1) {
    const lo = Math.min(...P.map((q) => q.h)), hi = Math.max(...P.map((q) => q.h)), span = Math.max(hi - lo, 20), dmax = P[P.length - 1].d;
    const x = (d) => m.l + d / dmax * (W - m.l - m.r), y = (h) => m.t + (1 - (h - lo) / span) * (Hh - m.t - m.b);
    const path = P.map((q, i) => `${i ? "L" : "M"}${x(q.d).toFixed(1)},${y(q.h).toFixed(1)}`).join("");
    $("profile-chart").innerHTML = `<svg viewBox="0 0 ${W} ${Hh}" role="img" aria-label="Height along the route">
      <path d="${path}L${x(dmax)},${Hh - m.b}L${m.l},${Hh - m.b}Z" fill="#0b7285" opacity="0.35"/><path d="${path}" fill="none" stroke="#66d9e8" stroke-width="2"/>
      <g fill="#c8d2cb" font-size="10"><text x="${m.l - 4}" y="${y(hi) + 4}" text-anchor="end">${Math.round(hi)} m</text>
      <text x="${m.l - 4}" y="${y(lo) + 4}" text-anchor="end">${Math.round(lo)} m</text><text x="${m.l}" y="${Hh - 6}">0</text>
      <text x="${W - m.r}" y="${Hh - 6}" text-anchor="end">${dist(dmax)}</text></g></svg>`;
  } else $("profile-chart").innerHTML = "<p class='note'>No heights: the route is outside the mapped area.</p>";
  const rows = [["Distance", dist(s.dist)], ["Climb and descent", s.heights ? `↑${fmt(s.up)} m ↓${fmt(s.down)} m` : "–"],
    ["Tobler, on a track", s.onTrack != null ? `about ${dur(s.onTrack)}` : "–"], ["Tobler, off-track", s.offTrack != null ? `about ${dur(s.offTrack)}` : "–"],
    ["Naismith's rule", s.naismith != null ? `about ${dur(s.naismith)}` : "–"],
    ...(s.steep / s.dist > 0.1 ? [["Steeper than 30°", `<span class="warn">${Math.round(s.steep / s.dist * 100)}% of the line. Tobler's times assume you walk
      straight up and down it, which nobody does: they are far too long here. Draw the line the way you would sidle or zigzag.</span>`]] : []),
    ...s.legs.map((l, i) => [`Leg ${i + 1}`, `${dist(l.d)} at ${Math.round(l.brg)}° ${compass(l.brg)}`])];
  $("profile-table").innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("");
  show("profile");
};
$("btn-route-save").onclick = async () => {
  const now = new Date(), pts = route.pts.map((ll) => { const h = groundAt(ll.lat, ll.lng); return [+ll.lat.toFixed(6), +ll.lng.toFixed(6), h == null ? null : Math.round(h), null, 0]; });
  await trackStore("readwrite", (st) => st.put({ name: `Route ${dayName(now)} ${clock(now)}`, kind: "route", t0: now.toISOString(), open: false, show: true,
    pts, stats: { dist: route.stats.dist, moving: null, up: route.stats.heights ? route.stats.up : null, down: route.stats.heights ? route.stats.down : null } }));
  await loadTracks();
  route.on = false; route.pts = []; drawRoute();
  toast("Route saved under My tracks (the ⏺ button), where it can be exported as GPX.", true);
};

// ---------- DOC hunting block info, saved from the block's web page at export time so it reads offline
function showBlock(name, status) {
  const d = state.blocks, all = d ? d.blocks.filter((b) => b.name === name) : [];
  const b = all.find((x) => x.status === status) || all[0], page = all.find((x) => x.sections.length);  // a closed part shares its block's page
  const url = (page && (page.page_url || page.url)) || "https://www.doc.govt.nz/parks-and-recreation/things-to-do/hunting/where-to-hunt/";
  const st = b ? b.status : status;
  $("block-body").innerHTML = `<h3>${esc(name)}</h3>
    <p class="${st === "Permitted" ? "" : "status-no"}">${st === "Permitted" ? "Recreational hunting permitted, with a DOC permit." : `Hunting ${esc(String(st).toLowerCase())} here.`}</p>
    <p class="warn">${page ? `Saved from the DOC website on ${esc(d.fetched)}. Rules, dates and closures change: check online before you go.`
      : "No DOC page is saved for this block. Check online before you go."}</p>
    <p><a href="${esc(url)}" target="_blank" rel="noopener">${page ? "Open the DOC block page" : "DOC hunting pages"}</a> (needs signal)</p>` +
    (page ? page.sections.map((s) => `<h4>${esc(s.h)}</h4>` + s.lines.map((l) => `<p>${esc(l)}</p>`).join("")).join("") +
      `<p class="note">${esc(d.attribution)}</p>` : "");
  show("block");
}
$("gps-land").onclick = () => {
  const s = land.last;
  if (s && (s.closed || s.block)) showBlock(s.closed || s.block, s.closed ? "Prohibited" : "Permitted");
};

// ---------- GPS
function startGps() {
  if (state.watchId) return true;
  if (!navigator.geolocation) { alert("This browser has no GPS access."); return false; }
  state.watchId = navigator.geolocation.watchPosition(onPos, (e) => {
    alert("GPS: " + e.message + (location.protocol !== "https:" && location.hostname !== "localhost" ? " (GPS needs https or localhost)" : ""));
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  state.follow = true;
  $("btn-gps").classList.add("on", "follow");
  return true;
}
$("btn-gps").onclick = () => {
  if (!state.watchId) {
    if (!startGps()) return;
  } else if (state.follow) {
    state.follow = false;
  } else if (rec.on) {
    state.follow = true;  // GPS stays on while a track is recording
  } else {
    navigator.geolocation.clearWatch(state.watchId); state.watchId = null; state.me = null;
    layers.me.clearLayers(); $("gpsbox").hidden = true; $("btn-mark").disabled = true;
  }
  $("btn-gps").classList.toggle("on", !!state.watchId);
  $("btn-gps").classList.toggle("follow", !!state.watchId && state.follow);
};
map.on("dragstart", () => { if (state.follow) { state.follow = false; $("btn-gps").classList.remove("follow"); } });

function onPos(p) {
  const ll = L.latLng(p.coords.latitude, p.coords.longitude);
  state.me = { ll, acc: p.coords.accuracy, alt: p.coords.altitude, heading: p.coords.heading, t: p.timestamp || Date.now() };
  layers.me.clearLayers();
  L.circle(ll, { radius: p.coords.accuracy, color: "#2f8bff", weight: 1, fillOpacity: 0.12, interactive: false }).addTo(layers.me);
  L.marker(ll, { icon: L.divIcon({ className: "me-icon", html: "<div></div>", iconSize: [18, 18], iconAnchor: [9, 9] }), interactive: false }).addTo(layers.me);
  $("btn-mark").disabled = false;
  if (state.follow) map.setView(ll, Math.max(map.getZoom(), 14));
  recPoint(p);
  checkBoundaries();
  updateGps();
}

function updateGps() {
  if (!state.me) return;
  const { ll, acc, alt } = state.me;
  $("gpsbox").hidden = false;
  $("gpsbox").style.top = ($("bar").getBoundingClientRect().bottom + 6) + "px";
  $("gps-coords").textContent = `${nztmText(ll.lat, ll.lng)}  ±${Math.round(acc)} m${alt != null ? "  " + Math.round(alt) + " m" : ""}`;
  const t = state.target;
  if (t) {
    const d = ll.distanceTo([t.lat, t.lng]), brg = bearing(ll, L.latLng(t.lat, t.lng));
    $("gps-target").textContent = `→ ${t.name}: ${d > 2000 ? fmt(d / 1000, 1) + " km" : Math.round(d) + " m"}  ${Math.round(brg)}° ${compass(brg)} (true)`;
  } else $("gps-target").textContent = "";
  const wk = walkAt(ll.lat, ll.lng);
  $("gps-walk").textContent = wk ? packOut(ll.lat, ll.lng).replace("about", "About") : "";
  if (!wk && state.manifest.walk && walkGrid.area !== state.area) loadWalk().then((ok) => ok && state.me && updateGps());
  const sd = $("spot-dist");
  if (sd && state.selected) {
    const d = ll.distanceTo([state.selected.lat, state.selected.lon]), brg = bearing(ll, L.latLng(state.selected.lat, state.selected.lon));
    sd.textContent = `${d > 2000 ? fmt(d / 1000, 1) + " km" : Math.round(d) + " m"}, ${Math.round(brg)}° ${compass(brg)} true`;
  }
}

// ---------- waypoints
function saveWpts() { localStorage.setItem("deer-wpts", JSON.stringify(state.wpts)); drawWpts(); }
function addWpt(lat, lng, name) {
  name = prompt("Waypoint name", name || `Mark ${state.wpts.length + 1}`);
  if (name === null) return;
  state.wpts.push({ lat, lng, name, t: new Date().toISOString() });
  saveWpts();
}
$("btn-mark").onclick = () => state.me && addWpt(state.me.ll.lat, state.me.ll.lng);
function drawWpts() {
  layers.wpts.clearLayers();
  state.wpts.forEach((w, i) => L.marker([w.lat, w.lng], { icon: L.divIcon({ className: "wpt-icon", html: "<div></div>", iconSize: [14, 14] }) })
    .bindPopup(() => `<b>${esc(w.name)}</b><br>${nztmText(w.lat, w.lng)}<br>${w.t.slice(0, 16).replace("T", " ")}` +
      (packOut(w.lat, w.lng) ? `<br><small>${packOut(w.lat, w.lng)}</small>` : "")).addTo(layers.wpts));
  $("wpt-list").innerHTML = state.wpts.length ? state.wpts.map((w, i) =>
    `<div class="wpt"><span>${w.name}<br><small>${nztmText(w.lat, w.lng)}</small></span>
     <span><button data-go="${i}">Go</button> <button data-del="${i}">✕</button></span></div>`).join("") : "<p class='note'>None yet. Tap ⚑ with GPS on.</p>";
  $("wpt-list").querySelectorAll("[data-go]").forEach((b) => b.onclick = () => { const w = state.wpts[+b.dataset.go];
    state.target = { lat: w.lat, lng: w.lng, name: w.name }; map.setView([w.lat, w.lng], 15); updateGps(); show(null); });
  $("wpt-list").querySelectorAll("[data-del]").forEach((b) => b.onclick = () => { if (confirm("Delete this waypoint?")) { state.wpts.splice(+b.dataset.del, 1); saveWpts(); } });
}
$("btn-gpx").onclick = () => {
  const esc = (s) => s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="deer-map" xmlns="http://www.topografix.com/GPX/1/1">\n` +
    state.wpts.map((w) => `<wpt lat="${w.lat}" lon="${w.lng}"><time>${w.t}</time><name>${esc(w.name)}</name></wpt>`).join("\n") + "\n</gpx>\n";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([gpx], { type: "application/gpx+xml" }));
  a.download = `deer-map-waypoints-${new Date().toISOString().slice(0, 10)}.gpx`;
  a.click();
};

// ---------- sightings: pins with species, count, sex/age, behaviour, photo and notes, kept in IndexedDB
const SPECIES = ["Red deer", "Fallow deer", "Sika deer", "Whitetail deer", "Tahr", "Chamois", "Pig", "Goat", "Other"];
const WHO = ["Unknown", "Stag / male", "Hind / female", "Spiker", "Yearling", "Fawn / kid", "Mixed group"];
const DOING = ["Feeding", "Bedded", "Moving", "Other / unknown"];
const options = (list) => list.map((v) => `<option>${v}</option>`).join("");
$("pin-species").innerHTML = options(SPECIES); $("pin-who").innerHTML = options(WHO); $("pin-doing").innerHTML = options(DOING);

let dbOpen;
function pinDb() {
  return dbOpen ||= new Promise((res, rej) => {
    const r = indexedDB.open("deer-map", 2);
    r.onupgradeneeded = () => {
      for (const name of ["pins", "tracks"])
        if (!r.result.objectStoreNames.contains(name)) r.result.createObjectStore(name, { keyPath: "id", autoIncrement: true });
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
const pinStore = (mode, fn) => dbStore("pins", mode, fn);
async function dbStore(name, mode, fn) {
  const d = await pinDb();
  return new Promise((res, rej) => {
    const tx = d.transaction(name, mode), rq = fn(tx.objectStore(name));
    tx.oncomplete = () => res(rq.result); tx.onerror = tx.onabort = () => rej(tx.error);
  });
}
async function loadPins() { state.pins = await pinStore("readonly", (s) => s.getAll()); drawPins(); }

// The model's percentile under a pin, for the pin's month and time of day: scored on the phone from the input
// tiles, the same sums as the layer on the map (base layer, without sun and aspect).
async function modelScore(lat, lon, when) {
  const at = areaAt(lat, lon);
  const out = { area: at ? at.id : state.area, layer: `${String(when.getMonth() + 1).padStart(2, "0")}_${periodAt(when)}`, pct: null, note: "" };
  if (!at) return { ...out, note: "outside the built areas" };
  const z = ScoreCore.MAXZOOM, n = 2 ** z;
  const fx = (lon + 180) / 360 * n, fy = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n;
  const r = await scoreAsk({ kind: "point", z, x: Math.floor(fx), y: Math.floor(fy), px: Math.floor((fx % 1) * 256), py: Math.floor((fy % 1) * 256), ...scoreJob(when) });
  if (r.error || !r.data) return { ...out, note: "not huntable land, or this part of the map is not saved" };
  return r.code ? { ...out, pct: Math.round((r.code - 1) / 254 * 1000) / 10 } : { ...out, note: "not huntable land" };
}
function scoreText(p) {
  const [mm, per] = (p.layer || "").split("_"), lay = mm ? `${MONTHS[+mm - 1]} ${per === "day" ? "day" : "dusk/dawn"} layer` : "model";
  if (p.pct == null) return `${lay}: ${p.note || "no score"}`;
  return p.pct >= 75 ? `${lay}: about the top ${fmt(Math.max(100 - p.pct, 0.5), 1)}% of huntable land`
    : `${lay}: about percentile ${Math.round(p.pct)} of 100 on huntable land`;
}

let draft = null;  // the sighting being entered or edited
function openPin(d) {
  draft = d;
  const edit = d.id != null;
  $("pin-title").textContent = edit ? "Edit sighting" : "Record a sighting";
  $("pin-where").textContent = `${nztmText(d.lat, d.lon)} · ` + (d.src === "gps" ? `GPS ±${Math.round(d.acc)} m` : "picked on the map");
  $("pin-time").value = localInput(d.t ? new Date(d.t) : new Date());
  $("pin-species").value = d.species || localStorage.getItem("deer-pin-species") || SPECIES[0];
  $("pin-count-in").value = d.count || 1;
  $("pin-who").value = d.who || WHO[0];
  $("pin-doing").value = d.doing || DOING[0];
  $("pin-notes").value = d.notes || "";
  $("pin-photo").value = "";
  setPreview(d.photo);
  $("btn-pin-delete").hidden = !edit;
  show("pin");
}
function setPreview(blob) {
  const img = $("pin-preview");
  if (img.src) URL.revokeObjectURL(img.src);
  img.hidden = !blob;
  if (blob) img.src = URL.createObjectURL(blob); else img.removeAttribute("src");
}
async function shrink(file) {  // photos are stored at most 1600 px on the long side
  const bmp = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const cv = document.createElement("canvas");
  cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
  cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height);
  return new Promise((res) => cv.toBlob(res, "image/jpeg", 0.8));
}
$("pin-photo").onchange = async () => {
  const f = $("pin-photo").files[0];
  if (!f || !draft) return;
  try { draft.photo = await shrink(f); setPreview(draft.photo); } catch { alert("That photo could not be read."); }
};
$("pin-form").onsubmit = async (e) => {
  e.preventDefault();
  const d = draft, when = new Date($("pin-time").value);
  if (!d || isNaN(when)) return;
  $("btn-pin-save").disabled = true;
  try {
    const [e_, n_] = toNZTM(d.lat, d.lon);
    const rec = { lat: d.lat, lon: d.lon, nztm_e: Math.round(e_), nztm_n: Math.round(n_), src: d.src, acc: d.acc ?? null,
      t: when.toISOString(), species: $("pin-species").value, count: Math.max(1, +$("pin-count-in").value || 1),
      who: $("pin-who").value, doing: $("pin-doing").value, notes: $("pin-notes").value.trim(), photo: d.photo || null,
      ...(await modelScore(d.lat, d.lon, when)) };
    if (d.id != null) rec.id = d.id;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    await pinStore("readwrite", (s) => s.put(rec));
    localStorage.setItem("deer-pin-species", rec.species);
    await loadPins();
    show(null);
  } catch (err) { alert("Could not save the sighting: " + err.message); }
  $("btn-pin-save").disabled = false;
};
$("btn-pin-delete").onclick = () => draft && deletePin(draft.id);
async function deletePin(id) {
  if (!confirm("Delete this sighting?")) return;
  await pinStore("readwrite", (s) => s.delete(id));
  map.closePopup(); await loadPins(); show(null);
}
// long-press (or right-click) on the map, or the eye button at the GPS position
map.on("contextmenu", (e) => openPin({ lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6), src: "map" }));
$("btn-pin").onclick = () => {
  if (!state.me) { alert("Turn on GPS (◎) to record a sighting where you are, or long-press the map at the place."); return; }
  openPin({ lat: +state.me.ll.lat.toFixed(6), lon: +state.me.ll.lng.toFixed(6), src: "gps", acc: state.me.acc });
};

const pinWhen = (p) => { const t = new Date(p.t); return `${dayName(t)} ${t.getFullYear()} ${clock(t)}`; };
function drawPins() {
  layers.pins.clearLayers();
  for (const p of state.pins) {
    const m = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "pin-icon", html: `<div>${p.count}</div>`, iconSize: [28, 24], iconAnchor: [3, 23] }) });
    m.bindPopup(() => {
      const el = document.createElement("div");
      el.className = "pin-pop";
      el.innerHTML = `<b>${esc(p.species)} × ${p.count}</b><br>${esc(p.who)}, ${esc(p.doing.toLowerCase())}<br>${pinWhen(p)}<br>
        ${nztmText(p.lat, p.lon)}<br><small>${esc(scoreText(p))}</small>${packOut(p.lat, p.lon) ? `<br><small>${packOut(p.lat, p.lon)}</small>` : ""}${p.notes ? `<br>${esc(p.notes)}` : ""}`;
      if (p.photo) { const img = new Image(); img.src = URL.createObjectURL(p.photo); el.appendChild(img); }
      const ed = document.createElement("button"), del = document.createElement("button");
      ed.textContent = "Edit"; del.textContent = "Delete";
      ed.onclick = () => { map.closePopup(); openPin({ ...p }); };
      del.onclick = () => deletePin(p.id);
      el.append(ed, del);
      return el;
    }, { autoPanPaddingTopLeft: [10, 170], autoPanPaddingBottomRight: [70, 20] });
    m.addTo(layers.pins);
  }
  $("pin-count").textContent = state.pins.length ? `${state.pins.length} sighting${state.pins.length > 1 ? "s" : ""} recorded.` : "None yet.";
}
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
}
$("btn-pins-gpx").onclick = () => {
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="deer-map" xmlns="http://www.topografix.com/GPX/1/1">\n` +
    state.pins.map((p) => `<wpt lat="${p.lat}" lon="${p.lon}"><time>${p.t}</time><name>${esc(`${p.species} x${p.count}`)}</name>` +
      `<desc>${esc(`${p.who}, ${p.doing.toLowerCase()}. ${scoreText(p)}.${p.notes ? " " + p.notes : ""}`)}</desc><sym>Flag, Red</sym></wpt>`).join("\n") + "\n</gpx>\n";
  download(`deer-map-sightings-${new Date().toISOString().slice(0, 10)}.gpx`, gpx, "application/gpx+xml");
};
$("btn-pins-csv").onclick = () => {
  const cols = ["id", "t", "lat", "lon", "nztm_e", "nztm_n", "area", "species", "count", "who", "doing", "notes", "layer", "pct", "note", "src", "acc"];
  const head = ["id", "time_utc", "lat", "lon", "nztm_e", "nztm_n", "area", "species", "count", "sex_age", "behaviour", "notes",
    "model_layer", "model_percentile_approx", "model_note", "position_source", "gps_accuracy_m", "has_photo"];
  const cell = (v) => v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  const rows = state.pins.map((p) => [...cols.map((c) => cell(p[c])), p.photo ? "yes" : "no"].join(","));
  download(`deer-map-sightings-${new Date().toISOString().slice(0, 10)}.csv`, [head.join(","), ...rows].join("\r\n") + "\r\n", "text/csv");
};
loadPins().catch((e) => console.warn("sightings", e));

// ---------- tracks: record with start, pause and stop; saved in IndexedDB; GPX export; GPX and KML import
// A point is [lat, lon, height or null, time in ms or null, segment number]; a pause starts a new segment.
const REC = { maxAcc: 30, minStep: 8, movingSpeed: 0.3, climbStep: 5 };  // m, m, m/s, m
const rec = { on: false, paused: false, track: null, seg: 0, saved: 0, line: null, wake: null };
const trackStore = (mode, fn) => dbStore("tracks", mode, fn);
const hms = (s) => `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, "0")}`;

function trackStats(pts) {
  let dist = 0, moving = 0, up = 0, down = 0, ref = null;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[i - 1];
    if (q && q[4] === p[4]) {
      const d = map.distance([q[0], q[1]], [p[0], p[1]]), dt = p[3] && q[3] ? (p[3] - q[3]) / 1000 : 0;
      dist += d;
      if (dt > 0 && dt < 300 && d / dt >= REC.movingSpeed) moving += dt;  // stops and long gaps do not count as moving
    }
    if (p[2] != null) {  // count a climb or drop only once it passes 5 m, so GPS height jitter is not added up
      if (ref == null) ref = p[2];
      else if (p[2] - ref >= REC.climbStep) { up += p[2] - ref; ref = p[2]; }
      else if (ref - p[2] >= REC.climbStep) { down += ref - p[2]; ref = p[2]; }
    }
  }
  const hasEle = pts.some((p) => p[2] != null), hasTime = pts.some((p) => p[3]);
  return { dist, moving: hasTime ? moving : null, up: hasEle ? up : null, down: hasEle ? down : null };
}
const statsText = (s) => `${fmt(s.dist / 1000, 2)} km` + (s.moving != null ? ` · ${hms(s.moving)} moving` : "") +
  (s.up != null ? ` · ↑${fmt(s.up)} m ↓${fmt(s.down)} m` : "");
function segments(pts) {
  const segs = [];
  for (const p of pts) { if (!segs.length || segs[segs.length - 1].seg !== p[4]) segs.push({ seg: p[4], ll: [] }); segs[segs.length - 1].ll.push([p[0], p[1]]); }
  return segs.map((s) => s.ll);
}

function recPoint(p) {
  if (!rec.on || rec.paused) return;
  const c = p.coords, pts = rec.track.pts, last = pts[pts.length - 1];
  if (c.accuracy > REC.maxAcc) return;
  if (last && last[4] === rec.seg && map.distance([last[0], last[1]], [c.latitude, c.longitude]) < Math.max(REC.minStep, c.accuracy / 2)) return;
  pts.push([+c.latitude.toFixed(6), +c.longitude.toFixed(6), c.altitude == null ? null : Math.round(c.altitude * 10) / 10,
    p.timestamp || Date.now(), rec.seg]);
  if (pts.length - rec.saved >= 20) saveRec();
  drawRec();
}
function drawRec() {
  if (rec.line) layers.mytracks.removeLayer(rec.line);
  rec.line = rec.track ? L.polyline(segments(rec.track.pts), { color: "#e03131", weight: 4, opacity: 0.9, interactive: false }).addTo(layers.mytracks) : null;
  const s = rec.track ? statsText(trackStats(rec.track.pts)) : "";
  $("gps-rec").textContent = rec.on ? `${rec.paused ? "‖ paused" : "● rec"}  ${s}` : "";
  $("rec-stats").textContent = rec.on ? `${rec.paused ? "Paused" : "Recording"}: ${s}, ${rec.track.pts.length} points`
    : "Not recording. Start turns GPS on if it is off.";
  $("btn-rec-start").hidden = rec.on; $("btn-rec-pause").hidden = $("btn-rec-stop").hidden = !rec.on;
  $("btn-rec-pause").textContent = rec.paused ? "Resume" : "Pause";
  $("btn-track").classList.toggle("rec", rec.on && !rec.paused);
}
async function saveRec() {
  const t = rec.track;
  if (!t) return;
  rec.saved = t.pts.length;
  const id = await trackStore("readwrite", (s) => s.put(t));
  if (t.id == null) t.id = id;
}
// Phone app: a background GPS watcher (with a notification) keeps points coming while the screen is off
// or another app is in front. The web page cannot do this, so it holds the screen on instead (wakeLock).
const BG = window.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform() ? Capacitor.registerPlugin("BackgroundGeolocation") : null;
if (BG) $("rec-note").textContent = "Recording carries on with the screen off or another app in front; a notification shows while it runs. " +
  "If tracks come out with gaps, set this app's battery use to Unrestricted in the phone's settings.";
async function bgGps(on) {
  try {
    if (on && !rec.bg) {
      rec.bg = "starting";
      rec.bg = await BG.addWatcher({ backgroundTitle: "Deer Map is recording a track", backgroundMessage: "Open the app to pause or stop.",
        requestPermissions: true, stale: false, distanceFilter: REC.minStep }, (loc, err) => {
        if (err || !loc) return;
        onPos({ coords: { latitude: loc.latitude, longitude: loc.longitude, accuracy: loc.accuracy, altitude: loc.altitude, heading: loc.bearing },
          timestamp: loc.time || Date.now() });
      });
    }
    if (!on && rec.bg) { const id = rec.bg; rec.bg = null; if (id !== "starting") await BG.removeWatcher({ id }); }
  } catch (e) { rec.bg = null; console.warn("background GPS", e); }
}
async function wakeLock(on) {
  if (BG) return bgGps(on);
  try {
    if (on && navigator.wakeLock && !rec.wake) { rec.wake = await navigator.wakeLock.request("screen"); rec.wake.onrelease = () => { rec.wake = null; }; }
    if (!on && rec.wake) { await rec.wake.release(); rec.wake = null; }
  } catch { /* no wake lock: the note in the panel tells the user to keep the screen on */ }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && rec.on && !rec.paused) wakeLock(true); });

$("btn-track").onclick = () => { drawRec(); drawTracks(); show($("track").hidden ? "track" : null); };
$("btn-rec-start").onclick = async () => {
  if (!startGps()) return;
  const now = new Date();
  Object.assign(rec, { on: true, paused: false, seg: 0, saved: 0,
    track: { name: `Track ${dayName(now)} ${clock(now)}`, kind: "track", t0: now.toISOString(), open: true, show: true, pts: [] } });
  await saveRec(); wakeLock(true); drawRec();
};
$("btn-rec-pause").onclick = () => {
  rec.paused = !rec.paused;
  if (!rec.paused) rec.seg++;  // resuming starts a new segment, so the gap is not drawn or measured
  wakeLock(!rec.paused); saveRec(); drawRec();
};
$("btn-rec-stop").onclick = async () => {
  const t = rec.track;
  Object.assign(t, { open: false, t1: new Date().toISOString(), stats: trackStats(t.pts) });
  if (t.pts.length < 2) { if (t.id != null) await trackStore("readwrite", (s) => s.delete(t.id)); }
  else await saveRec();
  Object.assign(rec, { on: false, paused: false, track: null });
  wakeLock(false); drawRec(); await loadTracks();
};

async function loadTracks() {
  const all = await trackStore("readonly", (s) => s.getAll());
  for (const t of all) if (t.open && !(rec.track && rec.track.id === t.id)) {  // left open by a closed app: keep what was recorded
    Object.assign(t, { open: false, stats: trackStats(t.pts), name: t.name + " (recovered)" });
    if (t.pts.length > 1) await trackStore("readwrite", (s) => s.put(t)); else await trackStore("readwrite", (s) => s.delete(t.id));
  }
  state.tracks = all.filter((t) => !t.open && t.pts.length > 1).sort((a, b) => (b.t0 || "").localeCompare(a.t0 || ""));
  drawTracks();
}
function drawTracks() {
  layers.mytracks.eachLayer((l) => { if (l !== rec.line) layers.mytracks.removeLayer(l); });
  for (const t of state.tracks) if (t.show)
    L.polyline(segments(t.pts), { color: "#7048e8", weight: 3.5, opacity: 0.9, dashArray: t.kind === "route" ? "8 6" : null })
      .bindPopup(`<b>${esc(t.name)}</b><br>${esc(statsText(t.stats))}`).addTo(layers.mytracks);
  $("track-list").innerHTML = state.tracks.length ? state.tracks.map((t, i) => `<div class="trk"><b>${esc(t.name)}</b>
    <small>${esc(statsText(t.stats))}${t.imported ? ` · imported ${t.kind}` : ""}</small>
    <div class="row"><button data-show="${i}" class="${t.show ? "on" : ""}">${t.show ? "On map" : "Show"}</button>
    <button data-fit="${i}">Go to</button><button data-gpx="${i}">GPX</button><button data-del="${i}">✕</button></div></div>`).join("")
    : "<p class='note'>None yet.</p>";
  const each = (attr, fn) => $("track-list").querySelectorAll(`[data-${attr}]`).forEach((b) => b.onclick = () => fn(state.tracks[+b.dataset[attr]]));
  each("show", async (t) => { t.show = !t.show; await trackStore("readwrite", (s) => s.put(t)); drawTracks(); });
  each("fit", async (t) => { if (!t.show) { t.show = true; await trackStore("readwrite", (s) => s.put(t)); drawTracks(); }
    map.fitBounds(L.latLngBounds(t.pts.map((p) => [p[0], p[1]])), { paddingTopLeft: [10, 110], paddingBottomRight: [70, 20] }); show(null); });
  each("gpx", (t) => download(`${t.name.replace(/[^\w-]+/g, "-")}.gpx`, trackGpx(t), "application/gpx+xml"));
  each("del", async (t) => { if (confirm(`Delete "${t.name}"?`)) { await trackStore("readwrite", (s) => s.delete(t.id)); loadTracks(); } });
}
function trackGpx(t) {
  const pt = (p, tag) => `<${tag} lat="${p[0]}" lon="${p[1]}">${p[2] != null ? `<ele>${p[2]}</ele>` : ""}` +
    `${p[3] ? `<time>${new Date(p[3]).toISOString()}</time>` : ""}</${tag}>`;
  const segs = [];
  for (const p of t.pts) { if (!segs.length || segs[segs.length - 1].seg !== p[4]) segs.push({ seg: p[4], pts: [] }); segs[segs.length - 1].pts.push(p); }
  const body = t.kind === "route" ? `<rte><name>${esc(t.name)}</name>${t.pts.map((p) => pt(p, "rtept")).join("")}</rte>`
    : `<trk><name>${esc(t.name)}</name>${segs.map((s) => `<trkseg>${s.pts.map((p) => pt(p, "trkpt")).join("")}</trkseg>`).join("")}</trk>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="deer-map" xmlns="http://www.topografix.com/GPX/1/1">\n${body}\n</gpx>\n`;
}

// Import: GPX tracks and routes, KML lines and gx:Track (what NZ Topo50 and most GPS apps export)
function parseTrackFile(text, fname) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("not a GPX or KML file");
  const num = (v) => v == null || v.trim() === "" || isNaN(+v) ? null : +v;
  const txt = (el, tag) => { const c = el && el.querySelector(tag); return c ? c.textContent : null; };
  const base = fname.replace(/\.(gpx|kml)$/i, ""), out = [];
  const add = (name, kind, pts) => { pts = pts.filter((p) => isFinite(p[0]) && isFinite(p[1])); if (pts.length > 1) out.push({ name: (name || base).trim(), kind, pts }); };
  const gpxPt = (p, seg) => [+p.getAttribute("lat"), +p.getAttribute("lon"), num(txt(p, "ele")), Date.parse(txt(p, "time") || "") || null, seg];
  doc.querySelectorAll("trk").forEach((trk) => {
    const pts = [];
    trk.querySelectorAll("trkseg").forEach((s, si) => s.querySelectorAll("trkpt").forEach((p) => pts.push(gpxPt(p, si))));
    add(txt(trk, "name"), "track", pts);
  });
  doc.querySelectorAll("rte").forEach((r) => add(txt(r, "name"), "route", [...r.querySelectorAll("rtept")].map((p) => gpxPt(p, 0))));
  doc.querySelectorAll("Placemark").forEach((pm) => {
    pm.querySelectorAll("LineString coordinates").forEach((c) => add(txt(pm, "name"), "route",
      c.textContent.trim().split(/\s+/).map((s) => { const v = s.split(","); return [+v[1], +v[0], num(v[2]), null, 0]; })));
    const coords = [...pm.getElementsByTagName("gx:coord")], whens = [...pm.getElementsByTagName("when")];
    if (coords.length) add(txt(pm, "name"), "track", coords.map((c, i) => { const v = c.textContent.trim().split(/\s+/);
      return [+v[1], +v[0], num(v[2]), whens[i] ? Date.parse(whens[i].textContent) || null : null, 0]; }));
  });
  return out;
}
$("track-import").onchange = async () => {
  let n = 0;
  const bad = [];
  for (const f of $("track-import").files) {
    try {
      for (const t of parseTrackFile(await f.text(), f.name)) {
        const t0 = t.pts.find((p) => p[3]);
        await trackStore("readwrite", (s) => s.put({ ...t, imported: true, show: true, open: false, stats: trackStats(t.pts),
          t0: new Date(t0 ? t0[3] : Date.now()).toISOString() }));
        n++;
      }
    } catch (e) { bad.push(`${f.name}: ${e.message}`); }
  }
  $("track-import").value = "";
  await loadTracks();
  if (bad.length || !n) alert(bad.length ? "Could not read " + bad.join("; ") : "No tracks or routes found in that file.");
};
loadTracks().catch((e) => console.warn("tracks", e));

// ---------- sun and moon for a date and place (first and last light, moon phase, moonrise and moonset)
// Sun: the NOAA algorithm, as in deermap/common.py. Moon: the usual low-precision series (about 0.3 degrees,
// a minute or two on rise and set). Times are found by stepping through the local day minute by minute.
const RAD = Math.PI / 180;
function sunAlt(lat, lon, date) {
  const jd = date.getTime() / 86400000 + 2440587.5, t = (jd - 2451545) / 36525;
  const l0 = (280.46646 + t * (36000.76983 + 0.0003032 * t)) % 360, m = (357.52911 + t * (35999.05029 - 0.0001537 * t)) * RAD;
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const c = Math.sin(m) * (1.914602 - t * (0.004817 + 0.000014 * t)) + Math.sin(2 * m) * (0.019993 - 0.000101 * t) + Math.sin(3 * m) * 0.000289;
  const om = (125.04 - 1934.136 * t) * RAD, lam = (l0 + c - 0.00569 - 0.00478 * Math.sin(om)) * RAD;
  const eps = (23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60 + 0.00256 * Math.cos(om)) * RAD;
  const decl = Math.asin(Math.sin(eps) * Math.sin(lam)), y = Math.tan(eps / 2) ** 2, l0r = l0 * RAD;
  const eqt = 4 / RAD * (y * Math.sin(2 * l0r) - 2 * e * Math.sin(m) + 4 * e * y * Math.sin(m) * Math.cos(2 * l0r)
    - 0.5 * y * y * Math.sin(4 * l0r) - 1.25 * e * e * Math.sin(2 * m));
  const mins = date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
  const ha = ((((mins + eqt + 4 * lon) % 1440) + 1440) % 1440 / 4 - 180) * RAD;
  return Math.asin(Math.sin(lat * RAD) * Math.sin(decl) + Math.cos(lat * RAD) * Math.cos(decl) * Math.cos(ha)) / RAD;
}
function moonState(lat, lon, date) {
  const d = date.getTime() / 86400000 + 2440587.5 - 2451545, e = 23.4397 * RAD;
  const eq = (l, b) => ({ ra: Math.atan2(Math.sin(l) * Math.cos(e) - Math.tan(b) * Math.sin(e), Math.cos(l)),
    dec: Math.asin(Math.sin(b) * Math.cos(e) + Math.cos(b) * Math.sin(e) * Math.sin(l)) });
  const M = (134.963 + 13.064993 * d) * RAD, F = (93.272 + 13.22935 * d) * RAD;
  const moon = eq((218.316 + 13.176396 * d) * RAD + 6.289 * RAD * Math.sin(M), 5.128 * RAD * Math.sin(F)), mdist = 385001 - 20905 * Math.cos(M);
  const ms = (357.5291 + 0.98560028 * d) * RAD;
  const sun = eq(ms + (1.9148 * Math.sin(ms) + 0.02 * Math.sin(2 * ms) + 0.0003 * Math.sin(3 * ms)) * RAD + 102.9372 * RAD + Math.PI, 0);
  const H = (280.16 + 360.9856235 * d) * RAD + lon * RAD - moon.ra;
  const alt = Math.asin(Math.sin(lat * RAD) * Math.sin(moon.dec) + Math.cos(lat * RAD) * Math.cos(moon.dec) * Math.cos(H)) / RAD;
  const phi = Math.acos(Math.sin(sun.dec) * Math.sin(moon.dec) + Math.cos(sun.dec) * Math.cos(moon.dec) * Math.cos(sun.ra - moon.ra));
  const inc = Math.atan2(149598000 * Math.sin(phi), mdist - 149598000 * Math.cos(phi));
  const waxing = Math.atan2(Math.cos(sun.dec) * Math.sin(sun.ra - moon.ra),
    Math.sin(sun.dec) * Math.cos(moon.dec) - Math.cos(sun.dec) * Math.sin(moon.dec) * Math.cos(sun.ra - moon.ra)) < 0;
  return { alt, lit: (1 + Math.cos(inc)) / 2, waxing };
}
function crossings(fn, day0, level) {  // [first time going up through level, first time going down], or null each
  let up = null, down = null, prev = fn(new Date(day0));
  for (let i = 1; i <= 1440; i++) {
    const t = new Date(day0 + i * 60000), v = fn(t);
    if (prev < level && v >= level && !up) up = t;
    if (prev >= level && v < level && !down) down = t;
    prev = v;
  }
  return [up, down];
}
function lightFor(lat, lon, when) {
  const day0 = new Date(when.getFullYear(), when.getMonth(), when.getDate()).getTime();  // local midnight
  const sun = (t) => sunAlt(lat, lon, t), moon = (t) => moonState(lat, lon, t).alt;
  const [rise, set] = crossings(sun, day0, -0.833), [dawn, dusk] = crossings(sun, day0, -6), [mrise, mset] = crossings(moon, day0, 0.133);
  const m = moonState(lat, lon, new Date(day0 + 12 * 3600e3));
  const name = m.lit < 0.03 ? "New moon" : m.lit > 0.97 ? "Full moon" : Math.abs(m.lit - 0.5) < 0.06 ? (m.waxing ? "First quarter" : "Last quarter")
    : `${m.waxing ? "Waxing" : "Waning"} ${m.lit < 0.5 ? "crescent" : "gibbous"}`;
  return { dawn, rise, set, dusk, mrise, mset, moon: `${name}, ${Math.round(m.lit * 100)}% lit` };
}
function lightTable(when) {
  const here = state.me ? state.me.ll : map.getCenter(), L_ = lightFor(here.lat, here.lng, when), c = (t) => t ? clock(t) : "–";
  $("light-title").textContent = `Light on ${dayName(when)}`;
  $("light").innerHTML = [["First light (civil dawn)", c(L_.dawn)], ["Sunrise", c(L_.rise)], ["Sunset", c(L_.set)], ["Last light (civil dusk)", c(L_.dusk)],
    ["Moon", L_.moon], ["Moonrise", c(L_.mrise)], ["Moonset", c(L_.mset)]].map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("");
  $("light-note").textContent = `For ${state.me ? "your GPS position" : "the centre of the map"}, on a flat horizon: hills delay sunrise and bring sunset ` +
    "forward. Civil dawn and dusk are when the sun is 6° below the horizon. Check the legal hunting hours for your permit.";
}

// ---------- share my position (search and rescue format); works with no signal, the message sends when there is some
function dms(v, pos, neg) {
  const a = Math.abs(v), d = Math.floor(a), m = Math.floor((a - d) * 60), s = ((a - d) * 60 - m) * 60;
  return `${d}°${String(m).padStart(2, "0")}'${s.toFixed(1).padStart(4, "0")}"${v >= 0 ? pos : neg}`;
}
function positionText() {
  const m = state.me, [e, n] = toNZTM(m.ll.lat, m.ll.lng), t = new Date(m.t), age = Math.round((Date.now() - m.t) / 60000);
  return [`MY POSITION${age >= 2 ? ` (${age} min old)` : ""}`,
    `NZTM2000: E ${Math.round(e)} N ${Math.round(n)}`,
    `Lat/Lon WGS84: ${m.ll.lat.toFixed(5)}, ${m.ll.lng.toFixed(5)}`,
    `DMS: ${dms(m.ll.lat, "N", "S")} ${dms(m.ll.lng, "E", "W")}`,
    `Accuracy: +/-${Math.round(m.acc)} m${m.alt != null ? `  Altitude: ${Math.round(m.alt)} m` : ""}`,
    `Time: ${t.toLocaleString("en-NZ", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" })}`,
  ].join("\n");
}
$("btn-share").onclick = () => {
  if (!state.me) return;
  const text = positionText();
  $("share-text").textContent = text;
  $("btn-share-sms").href = "sms:?&body=" + encodeURIComponent(text);
  $("btn-share-send").hidden = !navigator.share;
  show("share");
};
$("btn-share-copy").onclick = async () => {
  try { await navigator.clipboard.writeText($("share-text").textContent); $("btn-share-copy").textContent = "Copied"; }
  catch { $("btn-share-copy").textContent = "Select the text to copy"; }
  setTimeout(() => { $("btn-share-copy").textContent = "Copy"; }, 2500);
};
$("btn-share-send").onclick = () => navigator.share({ text: $("share-text").textContent }).catch(() => {});

// ---------- boundary alerts: on each GPS fix, is this huntable public land, which hunt block, how far is a road
// Roads: DOC excludes road corridors but does not publish a width, so the app only reports the distance.
const ROAD_SHOW_M = 500, ROAD_ALERT_M = 200;  // show the road distance under 500 m; alert once on coming within 200 m
const land = { area: null, huntable: null, blocks: [], roads: [], last: null, lastT: 0 };
const ringsOf = (g) => g.type === "Polygon" ? g.coordinates : g.type === "MultiPolygon" ? g.coordinates.flat()
  : g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
function inside(rings, x, y) {  // even-odd rule over every ring, so holes and multi-part shapes work
  let c = false;
  for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
function roadDistance(lat, lon) {
  const k = Math.cos(lat * RAD), M = 111320;
  let best = Infinity;
  for (const line of land.roads) for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][0] - lon) * k * M, ay = (line[i - 1][1] - lat) * M, bx = (line[i][0] - lon) * k * M, by = (line[i][1] - lat) * M;
    const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}
function landAt(lat, lon) {
  if (land.area !== state.area) {  // index this area's overlays once
    const f = state.overlays.features;
    Object.assign(land, { area: state.area, last: null,
      huntable: f.filter((x) => x.properties.kind === "huntable").flatMap((x) => ringsOf(x.geometry)),
      blocks: f.filter((x) => x.properties.kind === "block").map((x) => ({ ...x.properties, rings: ringsOf(x.geometry) })),
      roads: f.filter((x) => x.properties.kind === "road").flatMap((x) => ringsOf(x.geometry)) });
  }
  const b = state.manifest.bounds;
  if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) return { off: true };
  const blocks = land.blocks.filter((k) => inside(k.rings, lon, lat));
  const closed = blocks.find((k) => k.status !== "Permitted");
  return { huntable: inside(land.huntable, lon, lat), closed: closed ? closed.name : null,
    block: (blocks.find((k) => k.status === "Permitted") || {}).name || null, road: roadDistance(lat, lon) };
}
function toast(msg, ok = false) {
  const el = $("toast");
  el.textContent = msg; el.className = ok ? "ok" : ""; el.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { el.hidden = true; }, 10000);
  if (navigator.vibrate) navigator.vibrate(ok ? [200] : [400, 150, 400, 150, 400]);
}
$("toast").onclick = () => { $("toast").hidden = true; };
function checkBoundaries() {
  const m = state.me;
  if (!m || !state.overlays) return;
  const s = landAt(m.ll.lat, m.ll.lng), el = $("gps-land");
  if (s.off) { el.textContent = "Outside the mapped area"; el.className = ""; land.last = null; return; }
  const near = s.road < ROAD_SHOW_M ? ` · road ${Math.round(s.road / 10) * 10} m` : "";
  el.textContent = (s.closed ? `NO HUNTING: ${s.closed} (DOC prohibited block)` : s.huntable ? `Huntable land${s.block ? " · " + s.block : ""}`
    : "NOT huntable public land") + near;
  el.className = s.huntable ? "" : "bad";
  const p = land.last;
  land.last = s;
  if (!p || !$("opt-alerts").checked || m.acc > 50) return;  // no alert on the first fix, or from a poor fix
  if (s.closed && !p.closed) toast(`You have entered ${s.closed}, where DOC prohibits hunting.`);
  else if (p.huntable && !s.huntable) toast("You have left huntable public land.");
  else if (!p.huntable && s.huntable) toast(`Back on huntable land${s.block ? ": " + s.block : ""}.`, true);
  else if (s.road < ROAD_ALERT_M && p.road >= ROAD_ALERT_M)
    toast(`About ${Math.round(s.road / 10) * 10} m from a road. DOC excludes road corridors from hunting but publishes no width: check the block page.`);
}

// ---------- panels
$("btn-layers").onclick = () => { show($("layers").hidden ? "layers" : null); updateOfflineStatus(); };
$("btn-info").onclick = () => {
  if (species() === "tahr") { $("info-body").innerHTML = tahrInfo(); show("info"); return; }
  const s = state.sun[state.month - 1];
  $("info-body").innerHTML = `
    <h3>What this map shows</h3>
    <p>The strongest colour (pink on Topo50, bright yellow on the hillshade) = where red deer are most likely to choose to be, among the places they could reach, on land where DOC
    permits recreational hunting. <b>Day</b> is where they lie up (stalk or glass these). <b>Dusk/dawn</b> is where
    they come out to feed (sit on these at first and last light).</p>
    <p>The numbers come from one GPS study of 243 red deer in the Alps (Rempfler et al. 2025; the monthly figures are
    for hinds, and the paper found little difference between the sexes): by day deer pick
    dense tree cover, ground away from tracks, and steeper slopes; at night and twilight they move to open, gentler,
    lower ground nearer tracks. Elevation shifts with the season: higher by day in winter, lower by day in summer.
    Months are shifted six months to line up the Alpine rut with the NZ roar.</p>
    <p class="warn">It is a model of likely habitat, not a deer count. It has not been checked against NZ deer
    sightings.</p>
    <p><b>Sun and aspect</b> (switch it in Layers) adds two things to that model. Aspect comes from a GPS study of
    sika hinds in the Kaweka Range (Latham et al. 2015): in winter they chose north-facing, sunny ground over every
    other aspect, and in spring and summer east-facing ground. No study gives aspect figures for red deer. Direct
    sun in the two hours after sunrise and before sunset is added to the dusk/dawn layer; no study gives a number
    for that, so its weight is an assumption, set no larger than the sunny-versus-shaded effect in the sika study.</p>
    ${s ? `<h2>${MONTHS[state.month - 1]} sun</h2><p>Sunrise ${s.sunrise} (bearing ${s.sunrise_azimuth}°), sunset ${s.sunset}
    (${s.sunset_azimuth}°), midday height ${s.noon_elevation}°, ${s.daylight_h} h of daylight (15th of the month).</p>` : ""}
    <h2>Before you hunt</h2>
    <p>Get the DOC hunting permit for the block and read its page for dates, exclusions (road corridors, villages,
    some riverbeds) and dog rules. Carry a firearms licence, a PLB, and a paper map. This app is not a navigation
    device and does not show private land.</p>
    <h2>Sources and licences</h2>
    <p class="note">Rempfler T. et al. 2025, Ecology and Evolution 15(8): e71407 (coefficients, Table S3) ·
    Forsyth D.M. et al. 2010, NZ J Ecology 34(3) · Latham A.D.M. et al. 2015, NZ J Ecology 39(2): 291-302 (aspect) · Base map: Topo50 © Toitū Te Whenua LINZ, CC BY 4.0
    (LINZ Basemaps) · Terrain: LINZ LiDAR 1 m DEM/DSM and Topo50, CC BY 4.0 ·
    Public conservation land, hunting areas, tracks, huts, deer distribution: Department of Conservation, CC BY 4.0 ·
    Place names: New Zealand Gazetteer, Toitū Te Whenua LINZ, CC BY 4.0 · State highways: NZTA · Map library: Leaflet (BSD-2). Data built ${state.manifest.built}.</p>`;
  show("info");
};

// ---------- offline
async function updateOfflineStatus() {
  if (!("caches" in window)) { $("offline-status").textContent = "This browser cannot store maps offline."; $("btn-offline").disabled = true; return; }
  const list = await getJSON(`data/${state.area}/tiles.json`).catch(() => null);
  if (!list) { $("offline-status").textContent = "No tile list for this area."; return; }
  // Listing a cache of 10,000+ tiles fails in Chrome ("Operation too large"), so look up a sample instead.
  const area = state.area, step = Math.max(1, Math.floor(list.length / 300)), stamp = `${state.manifest.build || 0}:${list.length}`;
  const sample = list.filter((_, i) => i % step === 0);
  const hits = (await Promise.all(sample.map((p) => caches.match(tileUrl(p))))).filter(Boolean).length;
  if (area !== state.area) return;
  const all = hits === sample.length && localStorage.getItem(`deer-saved-${area}`) === stamp;
  let est = "";
  if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); est = ` · ${fmt(e.usage / 1e6)} MB used`; }
  $("offline-status").textContent = (all ? `All ${fmt(list.length)} map tiles are saved for this area`
    : `About ${Math.round(hits / sample.length * 100)}% of ${fmt(list.length)} map tiles saved for this area`) + est + ".";
  $("btn-offline").textContent = all ? "Saved. Check again" : "Save this area for offline use";
}
$("btn-offline").onclick = async () => {
  const btn = $("btn-offline"); btn.disabled = true;
  try {
    if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
    const list = await getJSON(`data/${state.area}/tiles.json`);
    const base = `data/${state.area}/`;
    const man = await getJSON(base + "manifest.json");
    const cacheOf = {};
    for (const name of new Set(list.map(tileCacheName))) cacheOf[name] = await caches.open(name);
    await (await caches.open(DATA_CACHE)).addAll((man.data_files || ["manifest.json", "spots.json", "sun.json", "overlays.geojson", "tiles.json"]).map((f) => base + f));
    let done = 0, failed = 0;
    const todo = list.slice();
    const worker = async () => {
      while (todo.length) {
        const p = todo.pop(), u = tileUrl(p), cache = cacheOf[tileCacheName(p)];
        if (!(await cache.match(u))) {
          let ok = false;
          for (let go = 0; go < 3 && !ok; go++) {  // a busy server drops the odd request: try again before counting it missing
            try { const r = await fetch(u); if (r.ok) { await cache.put(u, r); ok = true; } } catch { /* retry */ }
          }
          if (!ok) failed++;
        }
        if (++done % 50 === 0) btn.textContent = `Saving… ${Math.round(done / list.length * 100)}%`;
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (failed) localStorage.removeItem(`deer-saved-${state.area}`);
    else localStorage.setItem(`deer-saved-${state.area}`, `${man.build || 0}:${list.length}`);
    btn.disabled = false;
    await updateOfflineStatus();
    if (failed) { btn.textContent = "Save again to fetch the rest"; $("offline-status").textContent += ` ${fmt(failed)} tiles could not be fetched.`; }
  } catch (e) { btn.textContent = "Failed: " + e.message; }
  btn.disabled = false;
};

function registerSW() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW", e));
}
// Phone app: tiles and data reach the page through the service worker (see sw.js), so it must be in
// charge before anything loads.
async function swInCharge() {
  if (!self.DEER_REMOTE || !("serviceWorker" in navigator) || navigator.serviceWorker.controller) return;
  await navigator.serviceWorker.register("sw.js");
  await new Promise((res) => {
    navigator.serviceWorker.addEventListener("controllerchange", res, { once: true });
    if (navigator.serviceWorker.controller) res();
  });
}

drawWpts();
swInCharge().then(init).catch((e) => { document.body.insertAdjacentHTML("beforeend", `<p style="position:absolute;top:80px;left:10px;z-index:2000;background:#a00;padding:8px">Load failed: ${e.message}</p>`); });
