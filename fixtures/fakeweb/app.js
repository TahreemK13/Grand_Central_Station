/*
 * Riziki Prosopis map: the dashboard.
 *
 * Plain JavaScript, no build step. Sections, top to bottom:
 *    1. helpers       small utilities
 *    2. frames        the fixed 0.1 degree grid (same formula as the Python side)
 *    3. saved state   what survives a reload: localStorage + the URL
 *    4. network       fetch with timeout and retry; online / offline
 *    5. data          index.json and scan files, with copies kept on the phone
 *    6. status        what to tell the client, and how fresh the map is
 *    7. map           Leaflet, frame squares, density and change overlays
 *    8. panel         the text side: status, numbers, buttons
 *    9. scans         request -> outbox -> send -> check -> done
 *   10. tree height   estimate on the cloud server or on this device (height.js)
 *   11. extras        GPX download, my location, demo mode
 *   12. start
 *
 * WHY IT COPES WITH BAD INTERNET
 *   - sw.js keeps a copy of the page, so it opens with no connection at all.
 *   - The chosen area, season and comparison live in the URL and on the
 *     phone, so a reload puts you back exactly where you were.
 *   - A scan request is saved BEFORE it is sent. If the connection drops it
 *     waits, retries by itself, and keeps checking for the result after a
 *     reload or the next day.
 *   - Areas you have opened stay on the phone and still open offline.
 *   - A scan is ~12 KB. Frame squares are computed, never downloaded.
 *   - A tree-height estimate is saved too. On the cloud server it keeps going
 *     whatever the phone does; on this device it pauses when the connection
 *     drops and carries on from the last finished strip.
 */
(function () {
  "use strict";

  const C = window.RIZIKI_CONFIG;
  const VIEW = !!C.VIEW_ONLY;                 // stored maps only: no scan or height buttons
  const DEMO = !C.API_URL && !VIEW;
  const KEY = "riziki.";
  // A locked copy with no key on this device: drop any maps saved here earlier.
  if (C.LOCKED && window.RizikiLock && !RizikiLock.hasKey()) RizikiLock.wipe();

  // ---------------------------------------------------------------- 1. helpers
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => (n == null || isNaN(n) ? "–" : Math.round(n).toLocaleString("en"));
  const day = (iso) => !iso ? "–" : new Date(iso.length === 10 ? iso + "T00:00:00Z" : iso)
    .toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const when = (iso) => new Date(iso).toLocaleString("en-GB",
    { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const monthName = (ym) => new Date(ym + "-01T00:00:00Z")
    .toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uuid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2));

  // A Sentinel-2 season is a year (2026). A Landsat history year is "L1995": its file is 1995_landsat.json.
  const isLandsat = (s) => typeof s === "string" && /^L\d{4}$/.test(s);
  const yearOf = (s) => (isLandsat(s) ? Number(s.slice(1)) : s);
  const parseSeason = (v) => (isLandsat(v) ? v : Number(v) || null);
  const seasonLabel = (s) => (isLandsat(s) ? `${yearOf(s)} Landsat` : `${s}`);
  const keyOf = (sc) => (/^Landsat/.test(sc.images?.sensor || "") ? `L${sc.season}` : sc.season);

  function toast(msg, ms = 3500) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), ms);
  }

  // ----------------------------------------------------------------- 2. frames
  // A frame is named by its south-west corner in hundredths of a degree:
  // N0040_E03600 covers 0.40-0.50 N, 36.00-36.10 E.
  const PER = Math.round(1 / C.FRAME_DEG);          // frames per degree
  const r9 = (x) => Math.round(x * 1e9) / 1e9;      // 0.3 * 10 is 2.9999..., so round first
  const pad = (n, w) => String(n).padStart(w, "0");

  function frameId(lat, lon) {
    const s = Math.floor(r9(lat * PER)) / PER;
    const w = Math.floor(r9(lon * PER)) / PER;
    return (s >= 0 ? "N" : "S") + pad(Math.abs(Math.round(s * 100)), 4) + "_" +
           (w >= 0 ? "E" : "W") + pad(Math.abs(Math.round(w * 100)), 5);
  }

  function frameBounds(id) {
    const m = /^([NS])(\d{4})_([EW])(\d{5})$/.exec(id || "");
    if (!m) return null;
    const s = (m[1] === "N" ? 1 : -1) * Number(m[2]) / 100;
    const w = (m[3] === "E" ? 1 : -1) * Number(m[4]) / 100;
    return { s, w, n: r9(s + C.FRAME_DEG), e: r9(w + C.FRAME_DEG) };
  }

  // A drawn area: "A" + 9 letters/digits. Its outline is in index.areas once scanned, and on this
  // phone from the moment it is drawn (a name typed here wins until the next scan sends it).
  const isArea = (id) => /^A[0-9a-z]{9}$/.test(id || "");
  function areaInfo(id) {
    const i = state.index?.areas?.[id], l = store.get(`area:${id}`, null);
    return i ? { ...i, ...(l && l.name !== undefined ? { name: l.name } : {}) } : l;
  }
  function placeBounds(id) {
    if (!isArea(id)) return frameBounds(id);
    const b = areaInfo(id)?.bounds;
    return b ? { s: b[0], w: b[1], n: b[2], e: b[3] } : null;
  }
  function allAreas() {
    const ids = new Set(Object.keys(state.index?.areas || {}));
    for (const k of store.keys("area:")) ids.add(k.slice(5));
    return [...ids].map(areaInfo).filter((a) => a?.polygon);
  }

  function frameName(id) {
    if (isArea(id)) {
      const a = areaInfo(id);
      return a?.name || `Drawn area, ${fmt(a?.area_ha)} ha`;
    }
    const b = frameBounds(id);
    const lat = (b.s + b.n) / 2, lon = (b.w + b.e) / 2;
    return `${Math.abs(lat).toFixed(2)}° ${lat >= 0 ? "N" : "S"}, ` +
           `${Math.abs(lon).toFixed(2)}° ${lon >= 0 ? "E" : "W"}`;
  }

  function inRegion(id) {
    const b = frameBounds(id), R = C.REGION, e = 1e-9;
    return !!b && b.s >= R.south - e && b.n <= R.north + e && b.w >= R.west - e && b.e <= R.east + e;
  }

  const box = (b) => [[b.s, b.w], [b.n, b.e]];

  // ------------------------------------------------------------ 3. saved state
  const store = {
    get(k, fallback) {
      try { const v = localStorage.getItem(KEY + k); return v ? JSON.parse(v) : fallback; }
      catch (e) { return fallback; }
    },
    set(k, v) {
      try { localStorage.setItem(KEY + k, JSON.stringify(v)); }
      catch (e) { /* storage full or blocked: carry on without saving */ }
    },
    del(k) { try { localStorage.removeItem(KEY + k); } catch (e) { /* ignore */ } },
    keys(prefix) {
      const out = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(KEY + prefix)) out.push(k.slice(KEY.length));
        }
      } catch (e) { /* ignore */ }
      return out;
    },
  };

  const state = {
    index: store.get("index", null),   // last good index.json
    sel: null,                         // { frame, season, compare }
    scan: null,                        // scan shown on the map
    compare: null,                     // older or newer scan to compare with
    change: null,                      // computed difference between the two
    loading: false,
    outbox: VIEW ? [] : store.get("outbox", []),   // scan requests, sent or waiting
    recent: store.get("recent", []),   // areas opened, newest first
    collapsed: false,
    signedOut: false,
    height: null,                      // tree-height estimate for the area shown
    history: null,                     // Landsat history summary for the area shown
    hjob: VIEW ? null : store.get("hjob", null),   // the height estimate running, if any
    vjob: VIEW ? null : store.get("vjob", null),   // the harvest being scanned, if any
    hform: null,                                   // the harvest form while it's being filled in
    hmode: store.get("hmode", "cloud"),
  };

  // The URL holds the selection so a reload, or a link sent to a colleague,
  // opens the same thing:  #N0040_E03600/2026/2016  (frame / season / compare)
  function readHash() {
    const p = decodeURIComponent(location.hash.replace(/^#/, "")).split("/");
    if (!frameBounds(p[0]) && !isArea(p[0])) return null;
    return { frame: p[0], season: parseSeason(p[1]), compare: parseSeason(p[2]) };
  }

  function saveSelection() {
    const s = state.sel;
    const hash = s ? `#${s.frame}/${s.season}${s.compare ? "/" + s.compare : ""}` : "";
    try { history.replaceState(null, "", location.pathname + location.search + hash); } catch (e) { /* sandboxed page */ }
    store.set("sel", s);
  }

  // ----------------------------------------------------------------- 4. network
  class SignedOut extends Error {}

  function setNet(mode) {
    const el = $("net");
    el.textContent = { online: "Online", weak: "Weak connection", offline: "Offline" }[mode];
    el.classList.toggle("off", mode !== "online");
  }

  // GET or POST JSON. Times out, retries (1 s, then 3 s), and tells a dropped
  // connection apart from an expired sign-in. Returns null for "not found".
  async function fetchJSON(url, { timeout = 12000, tries = 3, method = "GET", body } = {}) {
    let lastError;
    for (let i = 0; i < tries; i++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeout);
      try {
        const r = await fetch(url, {
          method, body, signal: ctl.signal, cache: "no-store",
          redirect: "manual", credentials: "same-origin",
          headers: body ? { "Content-Type": "application/json" } : undefined,
        });
        clearTimeout(timer);
        // A login service answers an expired session with a redirect or 401/403.
        if (r.type === "opaqueredirect" || r.status === 401 || r.status === 403) throw new SignedOut();
        if (r.status === 404) { setNet("online"); return null; }
        if (!r.ok) throw new Error("HTTP " + r.status);
        // sw.js marks answers it gave from the phone's saved copy.
        setNet(r.headers.get("X-Riziki-Saved") ? (navigator.onLine ? "weak" : "offline") : "online");
        const text = await r.text();
        let data;
        try { data = text ? JSON.parse(text) : {}; }
        catch (e) { throw new SignedOut(); }   // a web page instead of data: usually a login page
        return data?.riziki_locked ? await RizikiLock.open(data) : data;   // an encrypted data file
      } catch (e) {
        clearTimeout(timer);
        if (e instanceof SignedOut) { onSignedOut(); throw e; }
        lastError = e;
        if (i < tries - 1) await sleep(1000 * 3 ** i);
      }
    }
    setNet(navigator.onLine ? "weak" : "offline");
    throw lastError;
  }

  function onSignedOut() {
    if (state.signedOut) return;
    state.signedOut = true;
    setBanner();
  }

  // -------------------------------------------------------------------- 5. data
  async function loadIndex() {
    try {
      const idx = await fetchJSON(C.DATA_URL + "index.json", { tries: 2 });
      if (idx) { state.index = idx; store.set("index", idx); }
    } catch (e) { /* offline: keep the saved copy */ }
    if (DEMO) mergeDemoScans();
    drawFrames();
    if (pendingWant && placeBounds(pendingWant.frame)) {
      const w = pendingWant;
      pendingWant = null;
      return selectFrame(w.frame, w.season, w.compare);
    }
    if (state.sel && !state.scan) loadSelection();
    else render();
  }

  const scanKey = (f, s) => `scan:${f}:${s}`;

  // One scan. Tries the network; falls back to the copy saved on the phone.
  // fresh = true when checking for a result we're waiting on.
  async function loadScan(frame, season, { fresh = false } = {}) {
    if (DEMO) {
      const d = store.get(`demo:${frame}:${season}`, null);
      if (d) return d;
    }
    const fr = isArea(frame) ? state.index?.areas?.[frame] : state.index?.frames?.[frame];
    const listed = isLandsat(season) ? fr?.landsat?.includes(yearOf(season)) : fr?.scans?.includes(season);
    const saved = store.get(scanKey(frame, season), null);
    if (!listed && !fresh) return saved;
    const file = isLandsat(season) ? `${yearOf(season)}_landsat` : season;
    const dir = isArea(frame) ? "areas" : "scans";
    try {
      const sc = await fetchJSON(`${C.DATA_URL}${dir}/${frame}/${file}.json?t=${Date.now()}`,
                                 { tries: fresh ? 1 : 3 });
      if (sc) keep(sc);
      return sc || saved;
    } catch (e) {
      if (saved) return saved;
      throw e;
    }
  }

  // Keep the last 12 scans opened on the phone, for offline use.
  function keep(sc) {
    const k = keyOf(sc);
    store.set(scanKey(sc.frame, k), sc);
    state.recent = [{ frame: sc.frame, season: k, status: sc.status },
      ...state.recent.filter((r) => !(r.frame === sc.frame && r.season === k))];
    for (const old of state.recent.slice(12)) store.del(scanKey(old.frame, old.season));
    state.recent = state.recent.slice(0, 12);
    store.set("recent", state.recent);
  }

  function addToIndex(sc) {
    const idx = state.index || (state.index = { frames: {} });
    idx.frames = idx.frames || {};
    if (isArea(sc.frame)) {
      idx.areas = idx.areas || {};
      const a = idx.areas[sc.frame] || (idx.areas[sc.frame] = { ...(sc.area || areaInfo(sc.frame) || {}), scans: [] });
      if (!a.scans.includes(sc.season)) a.scans.push(sc.season);
      a.scans.sort((x, y) => y - x);
      if (sc.season === a.scans[0]) { a.status = sc.status; a.images_to = sc.images?.to; }
      return;
    }
    const fr = idx.frames[sc.frame] || (idx.frames[sc.frame] = { scans: [] });
    if (isLandsat(keyOf(sc))) {                  // history years are listed apart from the Sentinel-2 seasons
      fr.landsat = [...new Set([...(fr.landsat || []), sc.season])].sort((a, b) => b - a);
      return;
    }
    if (!fr.scans.includes(sc.season)) fr.scans.push(sc.season);
    fr.scans.sort((a, b) => b - a);
    if (sc.season === fr.scans[0]) {
      fr.status = sc.status;
      fr.images_to = sc.images?.dry?.[1];
      fr.newest_image = fr.newest_image && fr.newest_image > fr.images_to ? fr.newest_image : fr.images_to;
    }
  }

  // The Landsat history summary of a frame (scans/<frame>/history_landsat.json), kept on the phone.
  async function loadHistory(frame, { fresh = false } = {}) {
    if (DEMO) {
      const d = store.get(`demohistory:${frame}`, null);
      if (d) return d;
    }
    const saved = store.get(`history:${frame}`, null);
    if (!fresh && !state.index?.frames?.[frame]?.landsat_history) return saved;
    try {
      const h = await fetchJSON(`${C.DATA_URL}scans/${frame}/history_landsat.json?t=${Date.now()}`,
                                { tries: fresh ? 1 : 2 });
      if (h) store.set(`history:${frame}`, h);
      return h || saved;
    } catch (e) {
      return saved;
    }
  }

  // ------------------------------------------------------------------ 6. status
  const STATUS = {
    plan:   { label: "Plan crews",       say: "Good enough to plan a full team. Take the plot list." },
    scout:  { label: "Scout first",      say: "Send 2–3 people to check the points before sending a team." },
    cannot: { label: "Can't judge here", say: "Don't send anyone based on this map." },
    history: { label: "History map", say: "Landsat record of how the infestation spread. For comparing years, not for sending anyone." },
    none:   { label: "Not scanned",      say: VIEW ? "There's no map of this area yet." : "Scan this area to see where Prosopis is." },
  };

  // The status the scanner gave, made stricter if the map has gone stale.
  function statusOf(sc) {
    if (!sc) return { code: "none", reasons: [] };
    if (isLandsat(keyOf(sc))) {                  // the scanner's own check still decides "can't judge"
      const reasons = sc.status === "cannot" ? [...(sc.status_reasons || [])] : [];
      if (sc.demo) reasons.unshift("Demo data, not a real scan.");
      return { code: sc.status === "cannot" ? "cannot" : "history", reasons };
    }
    let code = STATUS[sc.status] ? sc.status : "cannot";
    const reasons = [...(sc.status_reasons || [])];
    const latest = state.index?.latest_season;
    if (latest && sc.season < latest && code === "plan") {
      code = "scout";
      reasons.unshift(`This map is from ${sc.season}. Scan the ${latest} season before sending a team.`);
    }
    if (sc.refresh_failed) reasons.unshift(`The last re-scan failed (${sc.refresh_failed.message}) Showing the previous scan.`);
    if (sc.demo) reasons.unshift("Demo data, not a real scan.");
    return { code, reasons };
  }

  function freshness(frame, sc) {
    const idx = state.index || {};
    const fr = idx.frames?.[frame];
    const checked = idx.checked ? ` Checked ${when(idx.checked)}.` : "";
    if (!sc) {
      if (VIEW) return "";
      return "Not scanned for this season yet." +
        (idx.latest_season ? ` Newest season available: ${idx.latest_season} (Jan–Aug).` : "");
    }
    if (sc.failed) return "";
    const to = sc.images?.to || sc.images?.wet?.[1] || sc.images?.dry?.[1];
    if (isLandsat(keyOf(sc))) {
      return `Landsat map of the ${sc.season} season (dry Jan–Mar + wet Apr–Aug), images up to ${day(to)}. ` +
        "Landsat pixels are about 30 m, so small stands show less sharply than on Sentinel-2.";
    }
    const said = `Map from the ${sc.season} season (dry Jan–Mar + wet Apr–Aug), images up to ${day(to)}.`;
    if (idx.latest_season && sc.season < idx.latest_season) {
      return said + ` A newer season (${idx.latest_season}) is available.`;
    }
    if (fr?.newest_image && to && fr.newest_image > to) {
      return said + ` Newer images were published (${day(fr.newest_image)}).` +
        (VIEW ? " A new scan would include them." : " Scan again for the latest.") + checked;
    }
    return said + " No newer images have been published." + checked +
      (idx.next_update ? ` Next update possible from ${monthName(idx.next_update)}.` : "");
  }

  // --------------------------------------------------------------------- 7. map
  // Colours for the map layers, as [r, g, b, alpha 0-255].
  const DENSITY = { "1": [216, 207, 138, 175], "2": [168, 147, 0, 205], "3": [72, 69, 0, 230], "9": [140, 141, 137, 150] };
  const CHANGE = { c: [38, 66, 39, 230], n: [180, 69, 31, 230], s: [72, 69, 0, 110], u: [140, 141, 137, 140] };
  const STATUS_COLOUR = { plan: "#264227", scout: "#a89300", cannot: "#b4451f" };
  const KENYA_COLOUR = "#b8952a";            // Riziki's accent on nbs-ea.com
  const KENYA_BOX = [[-4.68, 33.89], [5.03, 41.89]];
  const css = (rgba) => `rgba(${rgba[0]},${rgba[1]},${rgba[2]},${(rgba[3] / 255).toFixed(2)})`;

  let map, frameLayer, overviewLayer, plotLayer, gridImage, outline, meDot, hintEl, drawBtn, lidarLayer, lidarBtn;
  let pendingWant = null;                    // a link to a drawn area, opened once the index arrives
  const bases = {};                          // background maps: local names (OpenStreetMap), English (CARTO, with a key)
  let names = "local", namesBtn, kenyaZoom = 6, kenyaLine, worldLines, worldAsked = false, baseTimer = 0;
  let sheetH = 0, shiftLat = null, firstFit = false, calm = false;

  function initMap() {
    calm = !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    map = L.map("map", {
      preferCanvas: true, minZoom: 2, maxZoom: C.BASEMAP.maxZoom,
      zoomSnap: 0.5,                         // whole and half levels: map pictures are never stretched, only shrunk
      scrollWheelZoom: false,                // smoothWheel() does wheel and trackpad zoom
      zoomAnimation: !calm, fadeAnimation: false,   // a map picture shows the moment it arrives
      doubleClickZoom: false,                // a tap steps to the next benchmark (jump); see onMapClick
    });
    map.zoomIn = function () { jump(1); return this; };      // the + and − buttons step between benchmarks
    map.zoomOut = function () { jump(-1); return this; };
    // On a phone, a pinch waits until the fingers stop before fetching map pictures (less data).
    const tiles = { maxZoom: C.BASEMAP.maxZoom, crossOrigin: "anonymous", updateWhenZooming: !L.Browser.mobile };
    bases.local = L.tileLayer(C.BASEMAP.url, { ...tiles, attribution: C.BASEMAP.attribution,
      ...(C.BASEMAP.maxNativeZoom ? { maxNativeZoom: C.BASEMAP.maxNativeZoom } : {}) });
    if (C.CARTO_KEY) {
      bases.en = L.tileLayer(`https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${encodeURIComponent(C.CARTO_KEY)}`,
        { ...tiles, attribution: `${C.BASEMAP.attribution}, &copy; <a href="https://carto.com/attribution">CARTO</a>` });
      names = store.get("names", "en") === "local" ? "local" : "en";
    }
    // Kenya and country outlines sit under everything else.
    map.createPane("outline").style.zIndex = 340;
    // The density picture sits under the frame lines.
    map.createPane("grid").style.zIndex = 350;
    // Lidar outlines sit above the frames and drawn areas, as SVG so clicks elsewhere pass through.
    map.createPane("lidar").style.zIndex = 450;

    const R = C.REGION;
    map.setMaxBounds([[R.south - 4, R.west - 4], [R.north + 4, R.east + 4]]);
    frameLayer = L.layerGroup().addTo(map);
    overviewLayer = L.layerGroup().addTo(map);
    plotLayer = L.layerGroup().addTo(map);

    const Locate = L.Control.extend({
      options: { position: "topleft" },
      onAdd() {
        const b = L.DomUtil.create("button", "map-btn leaflet-bar");
        b.type = "button";
        b.textContent = "My location";
        L.DomEvent.disableClickPropagation(b);
        b.addEventListener("click", locate);
        return b;
      },
    });
    map.addControl(new Locate());
    const Pin = L.Control.extend({
      options: { position: "topleft" },
      onAdd() {
        pinBtn = L.DomUtil.create("button", "map-btn leaflet-bar");
        pinBtn.type = "button";
        L.DomEvent.disableClickPropagation(pinBtn);
        pinBtn.addEventListener("click", pinAction);
        return pinBtn;
      },
    });
    map.addControl(new Pin());
    map.on("contextmenu", (e) => { if (!drawing) dropPin(e.latlng); });   // press and hold, or right-click: pin that spot
    map.on("popupopen", (e) => {
      e.popup.getElement()?.querySelector("[data-pin]")?.addEventListener("click", () => {
        pin = null;
        store.del("pin");
        map.closePopup();
        drawPin();
        toast("Pin removed.");
      });
    });
    const Lidar = L.Control.extend({
      options: { position: "topleft" },
      onAdd() {
        lidarBtn = L.DomUtil.create("button", "map-btn leaflet-bar");
        lidarBtn.type = "button";
        lidarBtn.textContent = "Lidar sites";
        L.DomEvent.disableClickPropagation(lidarBtn);
        lidarBtn.addEventListener("click", () => showLidar(!lidarLayer));
        return lidarBtn;
      },
    });
    map.addControl(new Lidar());
    if (bases.en) {
      const Names = L.Control.extend({
        options: { position: "topleft" },
        onAdd() {
          namesBtn = L.DomUtil.create("button", "map-btn leaflet-bar");
          namesBtn.type = "button";
          L.DomEvent.disableClickPropagation(namesBtn);
          namesBtn.addEventListener("click", () => {
            names = names === "en" ? "local" : "en";
            store.set("names", names);
            updateBase();
          });
          return namesBtn;
        },
      });
      map.addControl(new Names());
    }
    L.control.scale({ imperial: false, maxWidth: 120, updateWhenIdle: true }).addTo(map);
    const See = L.Control.extend({
      options: { position: "topright" },
      onAdd() {
        seeBox = L.DomUtil.create("label", "map-btn leaflet-bar see");
        seeBox.innerHTML = `Prosopis layer <input type="range" min="10" max="100" step="5" aria-label="How solid the Prosopis layer is">`;
        seeBox.hidden = true;
        L.DomEvent.disableClickPropagation(seeBox);
        L.DomEvent.disableScrollPropagation(seeBox);
        seeBox.querySelector("input").addEventListener("input", (e) => {
          seeK = Math.max(0.1, Number(e.target.value) / 100 / seeBase(map.getZoom()));
          store.set("seeK", seeK);
          if (gridImage) gridImage.setOpacity(Math.min(1, seeBase(map.getZoom()) * seeK));
        });
        return seeBox;
      },
    });
    map.addControl(new See());
    smoothWheel();
    map.on("popupopen", (e) => {
      const b = e.popup.getElement()?.querySelector("[data-lidar]");
      if (b) b.addEventListener("click", () => lidarPicture(b.dataset.lidar, b));
    });
    if (!VIEW) {
      const Draw = L.Control.extend({
        options: { position: "topleft" },
        onAdd() {
          drawBtn = L.DomUtil.create("button", "map-btn leaflet-bar");
          drawBtn.type = "button";
          drawBtn.textContent = "Draw an area";
          L.DomEvent.disableClickPropagation(drawBtn);
          drawBtn.addEventListener("click", startDrawing);
          return drawBtn;
        },
      });
      map.addControl(new Draw());
      const el = map.getContainer();
      el.addEventListener("pointerdown", onDrawDown, true);
      el.addEventListener("pointermove", onDrawMove, true);
      el.addEventListener("pointerup", onDrawUp, true);
      el.addEventListener("pointercancel", onDrawUp, true);
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && drawing) stopDrawing();
        if (e.key === "Enter" && drawing && corners.length >= 3) { e.preventDefault(); closeDrawing(corners.slice()); }
      });
    }
    hintEl = L.DomUtil.create("div", "hint", map.getContainer());

    const v = store.get("view", null);
    if (v) map.setView([v.lat, v.lon], v.z);
    else { map.fitBounds([[R.south, R.west], [R.north, R.east]]); firstFit = true; }
    fitLook();
    drawPin();
    getGeo("kenya").then((d) => {
      if (!d) return;
      kenyaLine = L.polygon(decode(d.polygons), { ...BENCH, fill: true, fillColor: KENYA_COLOUR, fillOpacity: 0 });
      zoomLook(map.getZoom());
      setTimeout(() => getGeo("counties"), 2500);      // the next benchmark, ready before it's needed
    });

    map.on("moveend", () => {
      const c = map.getCenter();
      store.set("view", { lat: c.lat, lon: c.lng, z: map.getZoom() });
      showBenchmark();
      drawFrames();
    });
    map.on("dblclick", (e) => {                           // close in, a double-click still zooms one level
      if (!drawing && map.getZoom() >= C.MIN_FRAME_ZOOM) map.setZoomAround(e.containerPoint, map.getZoom() + 1);
    });
    map.on("zoomanim", (e) => zoomLook(e.zoom));     // start fading as the zoom starts
    map.on("zoomend", () => { keepKenyaInView(); zoomLook(map.getZoom()); seeThrough(); });
    map.on("resize", () => { sheetH = -1000; syncSheet(); });
    map.on("click", onMapClick);
  }

  function hint(text, note = false) {
    hintEl.textContent = text;
    hintEl.hidden = !text;
    hintEl.classList.toggle("note", note);
  }

  // ---- zooming out past Kenya
  // At the zoom that shows all of Kenya, Kenya gets an outline in Riziki's colour. Each step further out
  // the map pictures fade; from the third step they stop loading, and thin country lines keep you oriented.
  // The notes come from config.js (ZOOM_OUT_NOTES).
  function fitLook() {
    kenyaZoom = fitZoom(KENYA_BOX.flat());               // all of Kenya, above the sheet on a phone
    map.setMinZoom(Math.max(2, Math.ceil(Math.log2(map.getSize().x / 256))));   // never wider than one world
    keepKenyaInView();
    zoomLook(map.getZoom());
  }

  // Leaflet keeps the view inside maxBounds and centres them when zoomed far out. On a phone the sheet
  // covers the bottom of the map, so the bounds move south by half its height: Kenya then sits in the
  // middle of the part of the map you can see.
  function keepKenyaInView() {
    const R = C.REGION, z = map.getZoom(), mid = L.latLngBounds(KENYA_BOX).getCenter();
    const d = sheetH > 0 ? mid.lat - map.unproject(map.project(mid, z).add([0, sheetH / 2]), z).lat : 0;
    if (shiftLat !== null && Math.abs(d - shiftLat) < 0.01) return;
    shiftLat = d;
    map.setMaxBounds([[R.south - 4 - d, R.west - 4], [R.north + 4 - d, R.east + 4]]);
  }

  // Whole steps out from the zoom that shows all of Kenya (0 there, negative when closer).
  const stepsOut = (z = map.getZoom()) => Math.floor(kenyaZoom - z + 0.01);

  function zoomLook(z) {
    const out = stepsOut(z);
    map.getPane("tilePane").style.opacity = out <= 0 ? 1 : out === 1 ? 0.6 : out === 2 ? 0.3 : 0;
    clearTimeout(baseTimer);
    if (out >= 3) baseTimer = setTimeout(updateBase, 450);   // after the fade: stop fetching tiles
    else updateBase();
    if (kenyaLine) {
      if (out < 0) kenyaLine.remove();
      else kenyaLine.setStyle({ weight: out >= 2 ? 2 : 2.5, fillOpacity: out >= 3 ? 0.45 : out === 2 ? 0.2 : 0 }).addTo(map);
    }
    if (out >= 2 && !worldAsked) {
      worldAsked = true;
      getGeo("world").then((d) => {
        if (d) worldLines = L.polygon(decode(d.polygons), { ...BENCH, color: "#8c8d89", weight: 0.8, opacity: 0.8 });
        zoomLook(map.getZoom());
      });
    }
    if (worldLines) out >= 2 ? worldLines.addTo(map) : worldLines.remove();
  }

  // The background map for the names chosen, or none when zoomed far out.
  function updateBase() {
    const want = stepsOut() >= 3 ? null : bases[names];
    for (const l of Object.values(bases)) if (l !== want) l.remove();
    if (want) want.addTo(map);
    if (namesBtn) namesBtn.textContent = names === "en" ? "Names: English" : "Names: local";
  }

  function zoomNote() {
    const notes = C.ZOOM_OUT_NOTES || [];
    let note = "";
    for (let i = 0; i < Math.min(stepsOut(), notes.length); i++) note = notes[i] || note;
    return note;
  }

  // Outlines and boundaries (dashboard/geo/), fetched once each. Rings are stored flat,
  // [lat, lon, lat, lon, ...], to keep the files small.
  const BENCH = { pane: "outline", interactive: false, color: KENYA_COLOUR, weight: 2.5, fill: false };
  const geo = {};
  function getGeo(name) {
    return geo[name] || (geo[name] = fetch(`geo/${name}.json`).then((r) => r.json())
      .catch(() => { delete geo[name]; return null; }));    // offline the first time: no outline, nothing breaks
  }
  const decode = (polygons) => polygons.map((p) => p.map((ring) => {
    const out = [];
    for (let i = 0; i < ring.length; i += 2) out.push([ring[i], ring[i + 1]]);
    return out;
  }));

  // ---- benchmarks going in: the county, then the sub-county, under the middle of the map
  // Each gets the Kenya colour and its name at the top of the map. Counties are geoBoundaries ADM1;
  // sub-counties ADM2 (the 290 constituencies), one small file per county, fetched for the county you're in.
  const units = {};                                      // "counties" or a county's slug -> [{name, bounds, rings}]
  let benchShown = "", benchLayers = [];
  async function unitsOf(name, file) {
    if (!units[name]) {
      const d = await getGeo(file);
      if (d && !units[name]) units[name] = (d.counties || d.subcounties).map((u) => ({ ...u, rings: decode(u.polygons) }));
    }
    return units[name];
  }
  const unitAt = (list, ll) => (list || []).find(({ bounds: [s, w, n, e], rings }) =>
    ll.lat >= s && ll.lat <= n && ll.lng >= w && ll.lng <= e &&
    rings.some(([outer, ...holes]) => insidePolygon(ll.lat, ll.lng, outer) && !holes.some((h) => insidePolygon(ll.lat, ll.lng, h))));
  const boundsOf = ([s, w, n, e]) => [[s, w], [n, e]];
  const fitPad = () => ({ paddingTopLeft: [20, 20], paddingBottomRight: [20, 20 + Math.max(0, sheetH)] });
  const fitZoom = (b) => map.getBoundsZoom(boundsOf(b), false, L.point(40, 40 + Math.max(0, sheetH)));
  // The middle of the part of the map you can see (on a phone, above the sheet), and the map centre
  // that puts a place there at zoom z.
  const viewCentre = () => map.containerPointToLatLng(L.point(map.getSize().x / 2, (map.getSize().y - Math.max(0, sheetH)) / 2));
  const centreFor = (ll, z) => map.unproject(map.project(ll, z).add([0, Math.max(0, sheetH) / 2]), z);

  // Which benchmark this zoom and place show: Kenya, the county (up to the zoom that fits it), then the
  // sub-county (up to a level past the zoom that fits it); null closer in, where the squares take over.
  function benchmark(z = map.getZoom(), at = viewCentre()) {
    if (stepsOut(z) >= 0) return { level: "kenya" };
    const county = unitAt(units.counties, at);
    if (!county) return null;
    const subs = units[county.slug], sub = unitAt(subs, at);
    if (z <= fitZoom(county.bounds) + 0.25 || (!subs && z < C.MIN_FRAME_ZOOM)) return { level: "county", county };
    if (sub && z <= fitZoom(sub.bounds) + 1) return { level: "sub", county, sub };
    return null;
  }

  function benchLabel() {
    const b = benchmark();
    return !b || b.level === "kenya" ? "" : b.sub ? `${b.sub.name} · ${b.county.name} County` : `${b.county.name} County`;
  }

  function showBenchmark() {
    const redraw = (u) => u && (showBenchmark(), drawFrames());
    if (stepsOut() < 0) {                                       // fetch what the next steps in will need
      if (!units.counties) unitsOf("counties", "counties").then(redraw);
      const c = unitAt(units.counties, viewCentre());
      if (c && !units[c.slug]) unitsOf(c.slug, `sub/${c.slug}`).then(redraw);
    }
    const b = benchmark();
    const key = b && b.level !== "kenya" ? `${b.county.slug}/${b.sub?.name || ""}` : "";
    if (key === benchShown) return;
    benchShown = key;
    benchLayers.forEach((l) => l.remove());
    benchLayers = [];
    if (!key) return;
    const line = (u, style) => u.line || (u.line = L.polygon(u.rings, { ...BENCH, ...style }));
    const credit = { attribution: 'Sub-counties &copy; IEBC, OCHA ROSEA (<a href="https://www.geoboundaries.org">geoBoundaries</a>, CC BY 3.0 IGO)' };
    benchLayers = b.sub ? [line(b.county, {}), line(b.sub, credit)] : [line(b.county, {})];
    if (b.sub) b.county.line.setStyle({ weight: 1.2, opacity: 0.6 });
    else b.county.line.setStyle({ weight: 2.5, opacity: 1 });
    benchLayers.forEach((l) => l.addTo(map));
  }

  // + / − and a tap on the map step between the benchmarks: all of Kenya, the county, the sub-county,
  // then the squares. Each step is one move, so the map pictures load once, at the stop.
  let jumping = false;                                         // a step is on its way: the next one waits for it
  async function jump(dir, at = viewCentre(), tried = false) {
    if (map._animatingZoom || jumping) return map.once("moveend", () => jump(dir, at, tried));
    const z = map.getZoom(), county = unitAt(units.counties, at);
    if (!tried && stepsOut(z) <= 0 && (!units.counties || (county && !units[county.slug]))) {
      await unitsOf("counties", "counties");                     // the stops need the boundaries
      const c = unitAt(units.counties, at);
      if (c) await unitsOf(c.slug, `sub/${c.slug}`);
      return jump(dir, at, true);
    }
    const sub = county && unitAt(units[county.slug], at);
    const stops = [{ z: kenyaZoom, b: KENYA_BOX.flat() }];
    if (county) stops.push({ z: fitZoom(county.bounds), b: county.bounds });
    if (sub) stops.push({ z: fitZoom(sub.bounds), b: sub.bounds });
    const squares = C.MIN_FRAME_ZOOM + 1;                       // where the squares are big enough to tap
    if (stops.every((t) => Math.abs(t.z - squares) >= 0.75)) stops.push({ z: squares });
    stops.sort((a, b) => a.z - b.z);
    const next = dir > 0 ? stops.find((t) => t.z > z + 0.25) : stops.reverse().find((t) => t.z < z - 0.25);
    jumping = true;
    map.once("moveend", () => { jumping = false; });
    setTimeout(() => { jumping = false; }, 1500);               // in case the step didn't move the map
    if (!next || (dir < 0 && stepsOut(z) >= 0)) map.setZoom(z + dir);    // past the last stop: one level
    else if (next.b) map.fitBounds(boundsOf(next.b), fitPad());
    else map.setView(centreFor(at, next.z), next.z);
  }

  // ---- the Prosopis picture: solid when zoomed out, more see-through closer in (where the ground matters),
  // and the slider on the map scales that for the viewer (kept on this device).
  let seeBox = null, seeK = Number(store.get("seeK", 1)) || 1;
  const seeBase = (z) => Math.max(0.45, Math.min(1, 1 - (z - 12) * 0.14));
  function seeThrough() {
    const z = map.getZoom(), o = Math.min(1, seeBase(z) * seeK);
    if (gridImage) gridImage.setOpacity(o);
    if (seeBox) {
      seeBox.hidden = !gridImage || z < 12;
      seeBox.querySelector("input").value = Math.round(o * 100);
    }
  }

  // ---- wheel and trackpad zoom
  // Leaflet's own wheel zoom jumps a level at a time and ignores input while each jump animates, which
  // feels clunky on a trackpad. Here the map follows the fingers frame by frame, the way pinching on a
  // phone does (Leaflet's pinch path: pictures are only stretched until the end). A wheel click glides.
  // When the input stops, the map glides to the nearest half level and loads the pictures for it.
  // Input is never dropped: touching the trackpad again just carries on from where the map is.
  function smoothWheel() {
    let goal = null, from = 0, at = null, frame = 0, idle = 0, settling = false;
    const around = (z) => {                            // the centre that keeps the point under the pointer still
      const half = map.getSize().divideBy(2);
      return map.containerPointToLatLng(half.add(at.subtract(half).multiplyBy(1 - 1 / map.getZoomScale(z))));
    };
    const finish = () => {                             // as Leaflet ends a zoom: pictures for this level, then zoomend
      const z = goal, c = around(z);
      goal = null;
      settling = false;
      map._move(c, z, undefined, true);
      map.fire("zoom").fire("move")._moveEnd(true);
    };
    const step = () => {
      const z0 = map.getZoom(), gap = goal - z0;
      if (Math.abs(gap) < 0.004) { if (settling) finish(); return; }
      const z = calm || (!settling && Math.abs(gap) < 0.3) ? goal : z0 + gap * 0.35;
      map._move(around(z), z, { pinch: true, round: false });
      frame = requestAnimationFrame(step);
    };
    const settle = () => {
      let z = map._limitZoom(goal);                    // nearest half level
      if (z === from && Math.abs(goal - from) > 0.1) z = map._limitZoom(from + Math.sign(goal - from) * 0.5);   // a nudge still moves
      goal = z;
      settling = true;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(step);
    };
    map.getContainer().addEventListener("wheel", (e) => {
      e.preventDefault();
      if (map._animatingZoom) return;                  // a button or double-click zoom is animating
      if (goal === null) {
        map._stop();
        from = goal = map.getZoom();
        map._moveStart(true, false);
      }
      settling = false;
      at = map.mouseEventToContainerPoint(e);
      goal = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), goal + wheelZoom(e)));
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(step);
      clearTimeout(idle);
      idle = setTimeout(settle, 90);
    }, { passive: false });
  }

  // Zoom levels for one wheel event. A trackpad pinch (sent with ctrlKey) follows the fingers;
  // one click of a mouse wheel is about one level.
  function wheelZoom(e) {
    let d = e.deltaY;
    if (e.deltaMode === 1) d *= 40;                    // lines: Firefox mouse wheels
    else if (e.deltaMode === 2) d *= 800;              // pages
    else if (d && d % 4.000244140625 === 0) d *= 30;   // Chrome on a Mac sends a wheel click as 4.000244…
    return Math.max(-1, Math.min(1, -d * (e.ctrlKey ? 0.0144 : 0.0083)));
  }

  // On a phone the sheet covers the bottom of the map: keep the scale and the map credits just above it,
  // and fit Kenya into the part above it.
  function syncSheet() {
    if (!map) return;
    const h = window.innerWidth < 900 ? $("panel").offsetHeight : 0;
    map.getContainer().style.setProperty("--sheet", `${h}px`);
    if (Math.abs(h - sheetH) < 24) return;
    sheetH = h;
    if (firstFit && h && $("panel-body").firstChild) {     // first visit on a phone: all of Kenya above the sheet
      map.fitBounds(KENYA_BOX, { ...fitPad(), animate: false });
      firstFit = false;
    }
    fitLook();
  }

  // Zoomed in: draw every frame square in view (scanned ones tinted).
  // Zoomed out: a dot for each scanned frame.
  function drawFrames() {
    if (!map) return;
    frameLayer.clearLayers();
    overviewLayer.clearLayers();
    const frames = state.index?.frames || {};
    if (map.getZoom() >= C.MIN_FRAME_ZOOM) {
      const b = map.getBounds(), R = C.REGION;
      const s0 = Math.max(b.getSouth(), R.south), n0 = Math.min(b.getNorth(), R.north);
      const w0 = Math.max(b.getWest(), R.west), e0 = Math.min(b.getEast(), R.east);
      let count = 0;
      for (let lat = Math.floor(r9(s0 * PER)) / PER; lat < n0 && count < 800; lat = r9(lat + C.FRAME_DEG)) {
        for (let lon = Math.floor(r9(w0 * PER)) / PER; lon < e0 && count < 800; lon = r9(lon + C.FRAME_DEG)) {
          const id = frameId(lat + C.FRAME_DEG / 2, lon + C.FRAME_DEG / 2);
          const f = frames[id];
          L.rectangle(box(frameBounds(id)), {
            interactive: false, weight: 0.8, color: "#484500", opacity: 0.45,
            fill: !!f, fillColor: f ? STATUS_COLOUR[f.status] || "#8c8d89" : undefined, fillOpacity: 0.16,
          }).addTo(frameLayer);
          count++;
        }
      }
      const label = benchLabel();
      hint(label || (state.sel ? "" : "Tap a square to choose it"), !!label);
    } else {
      for (const [id, f] of Object.entries(frames)) {
        const fb = frameBounds(id);
        if (!fb) continue;
        L.circleMarker([(fb.s + fb.n) / 2, (fb.w + fb.e) / 2], {
          radius: 7, weight: 2, color: "#fafbf1", fillColor: STATUS_COLOUR[f.status] || "#8c8d89", fillOpacity: 1,
          bubblingMouseEvents: false,
        }).on("click", () => selectFrame(id)).addTo(overviewLayer);
      }
      const note = zoomNote() || benchLabel();
      hint(note || (state.sel ? "" : "Zoom in to choose an area"), !!note);
    }
    // Drawn areas: their own outline, tinted by status; dashed until scanned.
    for (const a of allAreas()) {
      L.polygon(a.polygon, {                     // cleared ground recorded inside: outlined in the cleared colour
        weight: 2, color: a.harvest ? CLEARED_COLOUR : "#264227", dashArray: a.scans?.length ? null : "5 5", bubblingMouseEvents: false,
        fillColor: STATUS_COLOUR[a.status] || "#8c8d89", fillOpacity: a.scans?.length ? 0.16 : 0.05,
      }).on("click", () => { if (!drawing) selectFrame(a.id); }).addTo(frameLayer);
    }
    if (drawing) hint(corners.length ? (corners.length < 3 ? "Click the next corner" : "Click the first corner to finish") : DRAW_HINT);
  }

  function onMapClick(e) {
    if (drawing || Date.now() - drewAt < 600) return;        // the click that ends a drawing
    const id = frameId(e.latlng.lat, e.latlng.lng);
    if (!inRegion(id)) return toast("That's outside the area this map covers.");
    if (map.getZoom() < C.MIN_FRAME_ZOOM) {
      jump(1, e.latlng);                                   // county, then sub-county, then the squares
      return;
    }
    selectFrame(id);
  }

  // A rows x cols grid of one-character codes, painted as a tiny picture ("x" = outside a drawn area: clear).
  function gridPicture(codes, rows, cols, colours) {
    const cv = document.createElement("canvas");
    cv.width = cols;
    cv.height = rows;
    const ctx = cv.getContext("2d");
    const img = ctx.createImageData(cols, rows);
    for (let k = 0; k < rows * cols; k++) {
      const c = colours[codes[k]];
      if (c) img.data.set(c, k * 4);
    }
    ctx.putImageData(img, 0, 0);
    return cv.toDataURL();
  }

  // Cell by cell, older scan vs newer scan of the same frame.
  //   c cleared (was Prosopis, now not)   n new spread   s still Prosopis   u can't compare
  function compareScans(a, b) {
    const [older, newer] = a.season <= b.season ? [a, b] : [b, a];
    const A = older.grid.codes, B = newer.grid.codes;
    if (A.length !== B.length) return null;
    const isP = (ch) => ch === "1" || ch === "2" || ch === "3";
    const tally = { c: 0, n: 0, s: 0, u: 0 };
    let codes = "";
    for (let i = 0; i < A.length; i++) {
      const x = A[i], y = B[i];
      let k = "-";
      if (x === "9" || y === "9") k = "u";
      else if (isP(x) && !isP(y)) k = "c";
      else if (!isP(x) && isP(y)) k = "n";
      else if (isP(x)) k = "s";
      if (k !== "-") tally[k]++;
      codes += k;
    }
    const ha = newer.cell_ha || older.cell_ha || 0;
    return {
      codes, older: seasonLabel(keyOf(older)), newer: seasonLabel(keyOf(newer)),
      mixed: isLandsat(keyOf(older)) !== isLandsat(keyOf(newer)),   // Landsat vs Sentinel-2
      ha: { cleared: tally.c * ha, spread: tally.n * ha, still: tally.s * ha, unknown: tally.u * ha },
    };
  }

  function drawSelection() {
    if (gridImage) map.removeLayer(gridImage);
    if (outline) map.removeLayer(outline);
    gridImage = outline = null;
    seeThrough();
    plotLayer.clearLayers();
    state.change = null;
    const s = state.sel;
    if (!s) return;
    const pb = placeBounds(s.frame);
    if (!pb) return;
    const b = box(pb);
    const sc = state.scan;
    if (sc?.grid?.codes) {
      if (state.compare?.grid) state.change = compareScans(state.compare, sc);
      const g = sc.grid, rows = g.rows || g.n, cols = g.cols || g.n;
      const gb = g.bounds ? box({ s: g.bounds[0], w: g.bounds[1], n: g.bounds[2], e: g.bounds[3] }) : b;
      const pic = state.change
        ? gridPicture(state.change.codes, rows, cols, CHANGE)
        : gridPicture(g.codes, rows, cols, DENSITY);
      gridImage = L.imageOverlay(pic, gb, { pane: "grid", className: "pixelated", interactive: false }).addTo(map);
      seeThrough();
      if (!state.change && !isLandsat(s.season)) {     // history maps are not for sending crews
        for (const p of sc.plots || []) {
          L.circleMarker([p.lat, p.lon], {
            radius: 6, weight: 2, color: "#fafbf1",
            fillColor: p.kind === "check" ? "#a89300" : "#264227", fillOpacity: 1,
          }).bindTooltip(`${esc(p.id)} · ${esc(p.class)}`).addTo(plotLayer);
        }
      }
    }
    const hvs = state.harvest?.entries || [];
    for (const c of hvs.flatMap((e) => e.clearings)) {            // cleared ground the crews walked
      L.polygon(c.boundary, { interactive: false, color: CLEARED_COLOUR, weight: 2.5, dashArray: "6 4", fill: false }).addTo(plotLayer);
    }
    for (const c of hvs.flatMap((e) => e.waiting_for_review || [])) {
      if (c.boundary?.length > 2) L.polygon(c.boundary, { interactive: false, color: "#8c8d89", weight: 2, dashArray: "2 5", fill: false }).addTo(plotLayer);
    }
    const a = isArea(s.frame) ? areaInfo(s.frame) : null;
    outline = (a?.polygon ? L.polygon(a.polygon, { interactive: false, color: "#264227", weight: 3, fill: false })
      : L.rectangle(b, { interactive: false, color: "#264227", weight: 3, fill: false })).addTo(map);
  }

  // ------------------------------------------------------------------- 8. panel
  function render() {
    $("panel").classList.toggle("collapsed", state.collapsed);
    $("panel-body").innerHTML = state.sel ? areaView(state.sel) : homeView();
    syncSheet();
  }

  // A part of the panel that folds open like "Scan details". The open ones are kept on this device,
  // so the panel refreshing (it does, while a scan runs) never folds them shut.
  const touchScreen = !!window.matchMedia?.("(pointer: coarse)").matches;
  const openSecs = new Set(store.get("open", touchScreen ? ["inprogress", "recent"] : ["inprogress", "recent", "howto"]));
  const sec = (key, title, body, note = "") => `<details class="sec" data-sec="${esc(key)}"${openSecs.has(key) ? " open" : ""}>
    <summary>${title}${note ? ` <span class="sec-note">${esc(note)}</span>` : ""}</summary>${body}</details>`;

  // ---- a pin: Drop pin marks the middle of the map, Go to pin comes back to it at once (kept on this device)
  let pin = store.get("pin", null), pinMark = null, pinBtn = null;
  function drawPin() {
    if (pinMark) pinMark.remove();
    pinMark = null;
    if (pin) {
      pinMark = L.marker([pin.lat, pin.lon], { keyboard: false, title: "Your pin",
        icon: L.divIcon({ className: "pin", iconSize: [26, 36], iconAnchor: [13, 35], popupAnchor: [0, -32],
          html: '<svg viewBox="0 0 26 36" width="26" height="36" aria-hidden="true"><path d="M13 1C6.4 1 1 6.3 1 12.8 1 21.6 13 35 13 35s12-13.4 12-22.2C25 6.3 19.6 1 13 1z" fill="#b4451f" stroke="#fafbf1" stroke-width="2"/><circle cx="13" cy="13" r="4.5" fill="#fafbf1"/></svg>' }) })
        .bindPopup(`<strong>Your pin</strong><br>${Math.abs(pin.lat).toFixed(4)}° ${pin.lat >= 0 ? "N" : "S"}, ${pin.lon.toFixed(4)}° E
          <br><button class="link" data-pin="remove">Remove pin</button>`).addTo(map);
    }
    if (pinBtn) pinBtn.textContent = pin ? "Go to pin" : "Drop pin";
  }
  function dropPin(ll) {
    pin = { lat: +ll.lat.toFixed(5), lon: +ll.lng.toFixed(5), z: map.getZoom() };
    store.set("pin", pin);
    drawPin();
    toast("Pinned. Go to pin brings you back here from anywhere.");
  }
  function pinAction() {
    if (!pin) return dropPin(viewCentre());
    map.setView(centreFor(L.latLng(pin.lat, pin.lon), pin.z), pin.z);
  }

  function homeView() {
    const recent = state.recent.slice(0, 6);
    let h = `<p class="eyebrow">Prosopis map</p><h1>Where is the Prosopis?</h1><div class="more">
      <p>Zoom in until squares appear, then tap one. Each square is about 11 × 11 km.${VIEW ? "" :
        " Or draw around exactly the place you want."}</p>
      <button class="btn" data-act="locate">Use my location</button>
      ${VIEW ? "" : `<button class="btn ghost" data-act="draw">Draw an area</button>`}`;
    if (state.outbox.length) {
      h += sec("inprogress", "Scans in progress", `<ul class="recent">${state.outbox.map((j) =>
        `<li><button data-act="open" data-f="${esc(j.frame)}" data-s="${j.season ?? ""}">
          <span>${esc(frameName(j.frame))} · ${j.kind === "landsat" ? "Landsat history" : j.season}</span><span>${j.sent ? "scanning" : "waiting to send"}</span></button></li>`).join("")}</ul>`,
        `${state.outbox.length}`);
    }
    const hj = state.hjob;
    if (hj) {
      h += sec("hjob", "Tree height in progress", `<ul class="recent"><li><button data-act="open" data-f="${esc(hj.frame)}">
        <span>${esc(frameName(hj.frame))}</span><span>${hj.phase === "paused" ? "paused" : `${heightPct(hj)}%`}</span></button></li></ul>`);
    }
    const vj = state.vjob;
    if (vj) {
      h += sec("vjob", "Harvest in progress", `<ul class="recent"><li><button data-act="open" data-f="${esc(vj.frame)}">
        <span>${esc(frameName(vj.frame))}</span><span>${vj.phase === "failed" ? "stopped" : "scanning"}</span></button></li></ul>`);
    }
    const harvested = Object.entries(state.index?.areas || {}).filter(([, a]) => a.harvest);
    if (harvested.length) {
      h += sec("harvested", "Harvested areas", `<ul class="recent">${harvested.map(([id, a]) =>
        `<li><button data-act="open" data-f="${esc(id)}"><span>${esc(frameName(id))}</span>
          <span>${a.harvest.cleared ? esc(monthName(a.harvest.cleared.slice(0, 7))) : ""}</span></button></li>`).join("")}</ul>`,
        `${harvested.length}`);
    }
    if (recent.length) {
      h += sec("recent", "Opened recently · work offline", `<ul class="recent">${recent.map((r) =>
        `<li><button data-act="open" data-f="${esc(r.frame)}" data-s="${r.season}">
          <span>${esc(frameName(r.frame))} · ${esc(seasonLabel(r.season))}</span><span>${esc(isLandsat(r.season) ? STATUS.history.label : STATUS[r.status]?.label || "")}</span></button></li>`).join("")}</ul>`,
        `${recent.length}`);
    }
    return h + howTo() + `</div>`;
  }

  // How to move the map, for a finger or for a mouse and keyboard.
  function howTo() {
    const touch = !!window.matchMedia?.("(pointer: coarse)").matches;
    const tips = touch
      ? ["Tap the map to step closer: the county, the sub-county, then the squares.",
         "Pinch with two fingers to zoom freely. Drag with one finger to move.", "Tap a dot or a square to open it."]
      : ["Click the map, or use + and −, to step between Kenya, the county and the sub-county.",
         "Scroll, or pinch on a trackpad, to zoom freely. Drag to move.",
         "Hold Shift and drag a box to zoom straight to it. Keys: + and − zoom, the arrows move.",
         "Click a dot or a square to open it."];
    return sec("howto", "Moving the map", `<ul class="tips">${tips.map((t) => `<li>${t}</li>`).join("")}
      <li>Drop pin marks the middle of the map; Go to pin brings you back to it at once. Press and hold the map
      (right-click on a computer) to pin that spot instead.</li>
      <li>The scale at the bottom left shows the distance at this zoom.</li></ul>`);
  }

  function areaView(s) {
    const sc = state.scan;
    const st = statusOf(sc);
    const job = findJob(s.frame, s.season), ljob = findLandsatJob(s.frame);
    const drawn = isArea(s.frame), info = drawn ? areaInfo(s.frame) : null;
    const fr = (drawn ? state.index?.areas?.[s.frame] : state.index?.frames?.[s.frame]) || {};
    const scanned = fr.scans || [];
    const landsat = (fr.landsat || []).map((y) => `L${y}`);
    const tooBig = drawn && info?.box_ha > C.AREA_MAX_HA;

    let h = `<p class="eyebrow">${drawn ? "Drawn area" : `Area ${esc(s.frame)}`}</p><h1>${esc(frameName(s.frame))}</h1>`;
    if (state.loading && !sc) h += `<p class="small"><span class="spin"></span>Loading…</p>`;
    h += `<div class="status status-${st.code}">
      <strong>${STATUS[st.code].label}${sc?.demo ? '<span class="demo-tag">DEMO</span>' : ""}</strong>
      <span>${STATUS[st.code].say}</span>
      ${st.reasons.length ? `<ul>${st.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
    </div><div class="more">`;

    if (drawn) h += areaFacts(info, tooBig);
    if (job) h += pendingBox(job);
    if (ljob) h += pendingBox(ljob);
    const fresh = freshness(s.frame, sc);
    if (fresh) h += `<p class="small">${esc(fresh)}</p>`;
    if (sc?.grid) h += state.change ? changeFigures(state.change) : densityFigures(sc);
    if (sc?.grid?.codes) h += `<button class="btn ghost" data-act="model">See it as a model</button>`;

    if (!VIEW || scanned.length || landsat.length) {
      h += `<label for="season">Season</label>
        <select id="season" data-act="season">${seasonOptions(s.season, scanned, landsat)}</select>`;
    }
    if (!VIEW && !isLandsat(s.season)) {
      h += `<button class="btn" data-act="scan" ${job || tooBig ? "disabled" : ""}>${sc ? "Scan again"
        : drawn ? "Scan this area" : "Scan this season"}</button>`;
    }

    const others = [...scanned, ...landsat].filter((y) => y !== s.season);
    if (sc && others.length) {
      h += `<label for="compare">Compare with</label><select id="compare" data-act="compare">
        <option value="">No comparison</option>
        ${others.map((y) => `<option value="${y}" ${y === s.compare ? "selected" : ""}>${esc(seasonLabel(y))} season</option>`).join("")}
      </select>`;
    }
    if (sc?.plots?.length && !state.change && !isLandsat(s.season)) {
      const what = sc.plots[0].kind === "check" ? "check points" : "crew plots";
      h += `<button class="btn ghost" data-act="gpx">Download ${what} for GPS (${sc.plots.length})</button>`;
    }
    if (!drawn) h += landsatBlock(s, ljob);      // the Landsat history works on frames for now
    h += harvestBlock(s);
    h += heightBlock(s);
    if (sc) h += scanDetails(sc);
    if (drawn && !VIEW && !scanned.length && !job) h += `<button class="link" data-act="delarea">Delete this drawing</button>`;
    return h + `<button class="link" data-act="close">← Choose another area</button></div>`;
  }

  // A drawn area: its size, how it is scanned, and a name to find it by.
  function areaFacts(a, tooBig) {
    if (!a) return "";
    return `<p class="small">${fmt(a.area_ha)} ha drawn. Scanned as Mbaabu et al. (2019) did: every satellite image
      over the whole area is stitched into one picture per season, then the model runs once over it.</p>${tooBig
      ? `<p class="small warn">Too big for one scan: the box around it is ${fmt(a.box_ha)} ha, and one scan covers up to
        ${fmt(C.AREA_MAX_HA)} ha. Draw a smaller area, or two.</p>` : ""}${VIEW ? "" :
      `<label for="aname">Name (optional)</label>
      <input id="aname" data-act="aname" maxlength="60" value="${esc(a.name || "")}" placeholder="e.g. Loboi east">`}`;
  }

  function densityFigures(sc) {
    const a = sc.area_ha || {}, d = sc.density_ha || {};
    const codes = sc.grid?.codes || "";
    const unsure = codes ? (codes.split("9").length - 1) / codes.length : 0;
    return `<dl class="figures">
      <dt class="big">Prosopis</dt><dd class="big">${a.low != null ? `${fmt(a.low)}–${fmt(a.high)}` : fmt(a.prosopis)} ha</dd>
      <dt class="sub">Ground classed as</dt><dd></dd>
      <dt><span class="sw" style="background:${css(DENSITY[3])}"></span>Thick</dt><dd>${fmt(d.thick)} ha</dd>
      <dt><span class="sw" style="background:${css(DENSITY[2])}"></span>Medium</dt><dd>${fmt(d.medium)} ha</dd>
      <dt><span class="sw" style="background:${css(DENSITY[1])}"></span>Thin</dt><dd>${fmt(d.thin)} ha</dd>
      <dt><span class="sw" style="background:${css(DENSITY[9])}"></span>Can't judge</dt><dd>${Math.round(unsure * 100)}% of area</dd>
    </dl>${a.low != null && !sc.demo ? `<p class="small">The real area fell in a range like this 8 times in 10 when tested in Baringo.</p>` : ""}`;
  }

  function changeFigures(ch) {
    return `<p class="small">Change from the ${ch.older} season to the ${ch.newer} season, cell by cell.${ch.mixed
      ? " These come from different satellites, so part of the difference is the sensor. For the spread, compare Landsat years with each other." : ""}</p>
    <dl class="figures">
      <dt><span class="sw" style="background:${css(CHANGE.c)}"></span>Cleared</dt><dd>${fmt(ch.ha.cleared)} ha</dd>
      <dt><span class="sw" style="background:${css(CHANGE.n)}"></span>New spread</dt><dd>${fmt(ch.ha.spread)} ha</dd>
      <dt><span class="sw" style="background:${css(CHANGE.s)}"></span>Still Prosopis</dt><dd>${fmt(ch.ha.still)} ha</dd>
      <dt><span class="sw" style="background:${css(CHANGE.u)}"></span>Can't compare</dt><dd>${fmt(ch.ha.unknown)} ha</dd>
    </dl>`;
  }

  function seasonOptions(selected, scanned, landsat = []) {
    const top = state.index?.latest_season || new Date().getFullYear();
    let o = "";
    for (let y = top; y >= C.OLDEST_SEASON; y--) {
      if (VIEW && !scanned.includes(y)) continue;   // only the seasons there is a map for
      o +=`<option value="${y}" ${y === selected ? "selected" : ""}>${y} season${scanned.includes(y) && !VIEW ? " · scanned" : ""}</option>`;
    }
    if (!landsat.length) return o;
    return `<optgroup label="Sentinel-2">${o}</optgroup><optgroup label="Landsat history">${landsat.map((y) =>
      `<option value="${y}" ${y === selected ? "selected" : ""}>${yearOf(y)} season · Landsat</option>`).join("")}</optgroup>`;
  }

  // The Landsat history: every year since 1984 with clear images, mapped in one long run.
  // It shows how the infestation spread, which is evidence for buyers and funders.
  function landsatBlock(s, ljob) {
    const hist = state.history?.frame === s.frame ? state.history : null;
    const years = (hist?.years || []).slice().sort((a, b) => b.season - a.season);
    if (VIEW && !years.length) return "";
    let h = "";
    if (years.length) {
      const skipped = Object.keys(hist.skipped || {}).length;
      h += `<p class="small">Mapped from Landsat for ${years.length} years (${years[years.length - 1].season}–${years[0].season})${
        hist.created ? `, ${when(hist.created)}` : ""}. Pick a year under Season, or compare one with today's map.</p>
        ${sec("years", "Prosopis by year", `<dl class="figures">${years.map((y) =>
          `<dt>${y.season}${y.status === "cannot" ? " · can't judge" : y.few_images ? " · few images" : ""}</dt><dd>${
            y.status === "cannot" ? "–" : `${fmt(y.area_ha?.low)}–${fmt(y.area_ha?.high)} ha`}</dd>`).join("")}</dl>${
          skipped ? `<p class="small">${skipped} years had no clear dry- and wet-season images and were skipped.</p>` : ""}
          <p class="small">"Can't judge": too little clear ground, or land unlike what the model learned from.
          "Few images": one clear scene in the dry or the wet season. Before 2000 Baringo has only a handful of Landsat 5
          images and the model learned from 2002–2016, so read the 1980s and 1990s as rough. Single years also swing
          with the rains: trust the trend over several years more than any one year.</p>`)}`;
    } else if (hist?.failed) {
      h += `<p class="small">The last Landsat history run failed: ${esc(hist.message)}</p>`;
    } else {
      h += `<p class="small">Maps this area from Landsat for every year since 1984 that has clear images,
        so the spread can be shown year by year.</p>`;
    }
    if (!VIEW) {
      h += `<button class="btn ghost" data-act="landsat" ${ljob ? "disabled" : ""}>${years.length ? "Run Landsat history again" : "Scan Landsat history"}</button>
        <p class="small">Takes about an hour (a Sentinel-2 scan takes 5–15 minutes). You can close this page meanwhile.</p>`;
    }
    return sec("history", "History since 1984", h, years.length ? `${years.length} years` : ljob ? "running" : "");
  }

  function scanDetails(sc) {
    const im = sc.images || {};
    return sec("details", "Scan details", `<dl>
      <dt>Images</dt><dd>${esc(im.sensor)}, ${esc(im.n_scenes ?? "?")} ${im.n_tiles ? `dates (${esc(im.n_tiles)} scenes stitched)` : "scenes"}</dd>
      <dt>Dry season</dt><dd>${day(im.dry?.[0])} – ${day(im.dry?.[1])}</dd>
      <dt>Wet season</dt><dd>${day(im.wet?.[0])} – ${day(im.wet?.[1])}</dd>
      <dt>Model</dt><dd>${esc(sc.model?.id)}</dd>
      <dt>Trained on</dt><dd>${esc(sc.model?.trained_on)}</dd>
      <dt>Familiar land</dt><dd>${Math.round((sc.applicability ?? 0) * 100)}% of the area looks like land the model learned from</dd>
      ${sc.model?.spatial_cv_accuracy ? `<dt>Tested accuracy</dt><dd>${Math.round(sc.model.spatial_cv_accuracy * 100)}% of held-out Baringo pixels right</dd>` : ""}
      <dt>Made</dt><dd>${sc.created ? when(sc.created) : "–"}</dd>
    </dl>`);
  }

  function pendingBox(j) {
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(j.at)) / 60000));
    if (!j.sent) {
      return `<div class="pending"><span class="spin"></span><strong>Scan saved, waiting to send.</strong>
        ${navigator.onLine ? esc(j.error || "Sending…") : "You're offline. It sends by itself when the connection is back."}
        <button class="link" data-act="cancel" data-id="${esc(j.id)}">Cancel</button></div>`;
    }
    if (j.kind === "landsat") {
      return `<div class="pending"><span class="spin"></span><strong>Mapping every Landsat year…</strong>
        Asked ${when(j.at)} (${mins} min ago). Usually about an hour. You can close this page;
        the years will be here when you come back.${mins > 150 ? " This is taking longer than usual." : ""}</div>`;
    }
    if (j.kind === "area") {
      return `<div class="pending"><span class="spin"></span><strong>Stitching and scanning…</strong>
        Asked ${when(j.at)} (${mins} min ago). Usually 5–30 minutes; big areas take longer. You can close this page;
        the result will be here when you come back.${mins > 90 ? " This is taking longer than usual." : ""}</div>`;
    }
    return `<div class="pending"><span class="spin"></span><strong>Scanning…</strong>
      Asked ${when(j.at)} (${mins} min ago). Usually 5–15 minutes. You can close this page;
      the result will be here when you come back.${mins > 45 ? " This is taking longer than usual." : ""}</div>`;
  }

  function setBanner() {
    const b = $("banner");
    let msg = "";
    if (state.signedOut) msg = `Your sign-in has expired. Anything you asked for is saved. <button data-b="signin">Sign in again</button>`;
    else if (state.updated) msg = `This map has been updated. <button data-b="signin">Load the new version</button>`;
    else if (DEMO) msg = "DEMO: scans and tree-height runs you ask for here are simulated. Don't send anyone based on them.";
    b.innerHTML = msg;
    b.hidden = !msg;
    document.body.classList.toggle("has-banner", !!msg);
    if (map) map.invalidateSize();
  }

  // Selecting an area.
  async function selectFrame(id, season, compare) {
    if (drawing) stopDrawing();
    if (!placeBounds(id)) return toast("That drawn area isn't on this phone yet.");
    const fr = isArea(id) ? state.index?.areas?.[id] : state.index?.frames?.[id];
    season = season || fr?.scans?.[0] || state.index?.latest_season || new Date().getFullYear();
    const have = isLandsat(season) ? fr?.landsat?.includes(yearOf(season)) : fr?.scans?.includes(season);
    if (VIEW && fr?.scans?.length && !have) season = fr.scans[0];
    state.sel = { frame: id, season, compare: compare || null };
    state.scan = state.compare = state.height = state.history = null;
    state.collapsed = false;
    saveSelection();
    drawSelection();
    render();
    drawFrames();
    const b = box(placeBounds(id));
    if (map.getZoom() < C.MIN_FRAME_ZOOM || !map.getBounds().contains(b)) {
      const below = window.innerWidth < 900 ? $("panel").offsetHeight : 0;
      map.fitBounds(b, { paddingTopLeft: [20, 20], paddingBottomRight: [20, below + 20] });
    }
    await loadSelection();
  }

  async function loadSelection() {
    const s = state.sel;
    if (!s) return;
    state.loading = true;
    render();
    let scan = null, compare = null, height = null, history = null, harvest = null;
    try {
      scan = await loadScan(s.frame, s.season);
      compare = s.compare && scan ? await loadScan(s.frame, s.compare) : null;
    } catch (e) {
      if (!(e instanceof SignedOut)) toast("Couldn't load this area. Showing what's saved on this phone.");
    }
    height = await loadHeight(s.frame);
    history = await loadHistory(s.frame);
    harvest = await loadHarvest(s.frame);
    if (state.sel !== s) return;              // they picked something else meanwhile
    state.scan = scan;
    state.compare = compare;
    state.height = height;
    state.history = history;
    state.harvest = harvest;
    state.loading = false;
    if (scan) keep(scan);
    drawSelection();
    render();
  }

  function closeArea() {
    state.sel = state.scan = state.compare = state.height = state.history = state.harvest = null;
    saveSelection();
    drawSelection();
    render();
    drawFrames();
  }

  function wirePanel() {
    const body = $("panel-body");
    body.addEventListener("click", (e) => {
      const el = e.target.closest("[data-act]");
      if (!el || el.tagName === "SELECT") return;
      const act = el.dataset.act;
      if (act === "locate") locate();
      else if (act === "open") selectFrame(el.dataset.f, parseSeason(el.dataset.s) || undefined);
      else if (act === "scan") requestScan(state.sel.frame, state.sel.season);
      else if (act === "landsat") requestLandsat(state.sel.frame);
      else if (act === "draw") startDrawing();
      else if (act === "delarea") deleteArea(state.sel.frame);
      else if (act === "gpx") downloadGPX(state.scan);
      else if (act === "close") closeArea();
      else if (act === "cancel") cancelJob(el.dataset.id);
      else if (act === "height") startHeight(state.sel.frame);
      else if (act === "hpause") pauseHeight();
      else if (act === "hresume") resumeHeight();
      else if (act === "hcancel") cancelHeight();
      else if (act === "lidar") showLidar(true, el.dataset.id);
      else if (act === "hcompare") selectFrame(state.sel.frame, Number(el.dataset.after), Number(el.dataset.before));
      else if (act === "model") openModel(el);
      else if (act === "harvest") startHarvest();
      else if (act === "unharvest") startHarvest(0);
      else if (act === "hretry" && state.vjob) {
        Object.assign(state.vjob, { id: uuid(), phase: "sending", error: null, sentAt: null });
        saveVjob(); render(); driveHarvest();
      } else if (act === "hdismiss") { state.vjob = null; saveVjob(); render(); }
    });
    body.addEventListener("change", (e) => {
      const act = e.target.dataset.act, v = parseSeason(e.target.value);
      if (act === "season") selectFrame(state.sel.frame, v);
      if (act === "hmode") { state.hmode = e.target.value; store.set("hmode", state.hmode); }
      if (act === "aname") renameArea(state.sel.frame, e.target.value);
      if (act === "compare") {
        state.sel.compare = v;
        saveSelection();
        loadSelection();
      }
    });
    body.addEventListener("input", (e) => {                  // the harvest form survives the panel refreshing
      const act = e.target.dataset.act;
      if ((act === "hdate" || act === "hfollow") && state.sel) {
        state.hform = { ...(state.hform?.frame === state.sel.frame ? state.hform : { frame: state.sel.frame }), [act]: e.target.value };
      }
    });
    body.addEventListener("toggle", (e) => {                 // "toggle" doesn't bubble: caught on the way down
      const k = e.target.dataset?.sec;
      if (!k) return;
      if (e.target.open) openSecs.add(k); else openSecs.delete(k);
      store.set("open", [...openSecs]);
    }, true);
    $("sheet").addEventListener("click", () => { state.collapsed = !state.collapsed; render(); });
    $("banner").addEventListener("click", (e) => {
      if (e.target.dataset.b === "signin") location.reload();
    });
  }

  // ------------------------------------------------------------ 8b. the API
  // Scan, tree-height, harvest and progress requests go to the Cloudflare functions (functions/api/), which
  // hold the GitHub token. A website copy built with a scan token (tools/build_site.py) has
  // API_URL "github": the page asks GitHub itself, with the token from data/api.json, which is
  // encrypted with the map password like every data file. Same requests, same answers.
  const DIRECT = C.API_URL === "github";
  const JOBS = { scan: "scan.yml", height: "height.yml", landsat: "landsat.yml", area: "area.yml", harvest: "harvest.yml" };
  let ghKey = null;

  function api(path, opts = {}) {
    return DIRECT ? github(path, opts) : fetchJSON(API + path, opts);
  }

  async function github(path, { method = "GET", body } = {}) {
    const fail = (say) => Object.assign(new Error(say), { say });
    if (!ghKey) ghKey = (await fetchJSON(C.DATA_URL + "api.json", { tries: 2 }))?.github || null;
    if (!ghKey?.token) throw fail("This copy of the map can't start scans.");
    const call = async (p, init = {}) => {
      const r = await fetch(`https://api.github.com/repos/${ghKey.repo}${p}`, { ...init, cache: "no-store", headers: {
        Authorization: `Bearer ${ghKey.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
      if (r.status === 401 || r.status === 403) throw fail("GitHub refused the scan key. It may have expired: make a new one.");
      if (!r.ok) throw new Error("GitHub answered " + r.status);
      return r.status === 204 ? {} : r.json();
    };
    const [route, query] = path.split("?");
    if (method === "POST") {                              // as functions/api/scan.js, height.js and harvest.js
      const b = JSON.parse(body), id = b.request_id;
      const area = b.area && { area_id: b.area.id, polygon: b.area.polygon.map(([la, lo]) => `${la.toFixed(5)},${lo.toFixed(5)}`).join(";"),
        area_name: String(b.area.name || "").replace(/[^\p{L}\p{N} .,'()-]/gu, "").trim().slice(0, 60) };
      const [job, inputs] = route === "/harvest"
        ? ["harvest", { ...area, cleared: String(b.cleared), followups: String(b.followups), request_id: id }]
        : route === "/height"
        ? (area ? ["area", { task: "height", ...area, season: "", request_id: id }] : ["height", { frame: b.frame, request_id: id }])
        : area ? ["area", { task: "scan", ...area, season: String(b.season), request_id: id }]
        : b.sensor === "landsat" ? ["landsat", { frame: b.frame, request_id: id }]
        : ["scan", { frame: b.frame, season: String(b.season), request_id: id }];
      await call(`/actions/workflows/${JOBS[job]}/dispatches`, { method: "POST", body: JSON.stringify({ ref: ghKey.ref || "main", inputs }) });
      return { ok: true, job, ...inputs };
    }
    const q = new URLSearchParams(query), job = q.get("job"), id = q.get("request_id");   // as lib/github.js progress()
    const runs = await call(`/actions/workflows/${JOBS[job]}/runs?event=workflow_dispatch&per_page=30`);
    const run = runs.workflow_runs.find((r) => (r.display_title || "").includes(id));
    if (!run) return { state: "waiting", done: 0, total: 1, step: "Waiting for a server" };
    const steps = (await call(`/actions/runs/${run.id}/jobs`)).jobs?.[0]?.steps || [];
    const now = steps.find((x) => x.status === "in_progress");
    const state = run.status !== "completed" ? (run.status === "queued" ? "waiting" : "running")
      : run.conclusion === "success" ? "done" : "failed";
    return { state, done: steps.filter((x) => x.status === "completed").length, total: Math.max(steps.length, 1),
             step: now?.name || (state === "waiting" ? "Waiting for a server" : "") };
  }

  // ------------------------------------------------------------------- 9. scans
  // Every request goes into the outbox first and is saved on the phone, so
  // nothing is lost to a dropped connection or a reload.
  const findJob = (f, s) => state.outbox.find((j) => j.kind !== "landsat" && j.frame === f && j.season === s);
  const findLandsatJob = (f) => state.outbox.find((j) => j.kind === "landsat" && j.frame === f);
  const saveOutbox = () => store.set("outbox", state.outbox);

  function requestScan(frame, season) {
    if (findJob(frame, season)) return;
    state.outbox.push({ id: uuid(), ...(isArea(frame) ? { kind: "area" } : {}), frame, season,
                        at: new Date().toISOString(), sent: false, tries: 0 });
    saveOutbox();
    render();
    flushOutbox();
  }

  function requestLandsat(frame) {
    if (findLandsatJob(frame)) return;
    state.outbox.push({ id: uuid(), kind: "landsat", frame, season: null, at: new Date().toISOString(), sent: false, tries: 0 });
    saveOutbox();
    render();
    flushOutbox();
  }

  function cancelJob(id) {
    state.outbox = state.outbox.filter((j) => !(j.id === id && !j.sent));
    saveOutbox();
    render();
  }

  let flushing = false;
  async function flushOutbox() {
    if (flushing) return;
    flushing = true;
    try {
      for (const j of state.outbox.filter((x) => !x.sent)) {
        if (!navigator.onLine) break;
        try {
          if (DEMO) await sleep(600);
          else {
            await api("/scan", {
              method: "POST", tries: 2, timeout: 15000,
              body: JSON.stringify(j.kind === "landsat" ? { frame: j.frame, sensor: "landsat", request_id: j.id }
                : j.kind === "area" ? { area: areaPayload(j.frame), season: j.season, request_id: j.id }
                : { frame: j.frame, season: j.season, request_id: j.id }),
            });
          }
          j.sent = true;
          j.sentAt = new Date().toISOString();
          j.error = null;
        } catch (e) {
          j.tries++;
          j.error = e instanceof SignedOut ? "Sign in again to send it." : e.say || "Couldn't reach the server yet. Retrying by itself.";
          if (e instanceof SignedOut) break;
        } finally {
          saveOutbox();
          render();
        }
      }
    } finally {
      flushing = false;
    }
    schedulePoll(DEMO ? 4000 : 20000);
  }

  let pollTimer = null;
  function schedulePoll(ms = 20000) {
    clearTimeout(pollTimer);
    if (state.outbox.length) pollTimer = setTimeout(pollOnce, ms);
  }

  // Check whether any scan we're waiting on has arrived.
  async function pollOnce() {
    if (document.hidden) return schedulePoll();
    if (state.outbox.some((j) => !j.sent)) flushOutbox();
    let changed = false;
    for (const j of state.outbox.filter((x) => x.sent)) {
      if (j.kind === "landsat") {
        if (DEMO && Date.now() - Date.parse(j.sentAt) > 8000) demoHistory(j);
        const hist = await loadHistory(j.frame, { fresh: true });
        if (hist && hist.request_id === j.id) { finishLandsat(j, hist); changed = true; }
        else if (Date.now() - Date.parse(j.at) > 48 * 3600e3) {
          state.outbox = state.outbox.filter((x) => x !== j);
          toast(`No Landsat history for ${frameName(j.frame)} after 2 days. Please ask again.`, 6000);
          changed = true;
        }
        continue;
      }
      if (DEMO && Date.now() - Date.parse(j.sentAt) > 8000) {
        store.set(`demo:${j.frame}:${j.season}`, demoScan(j));
      }
      let sc = null;
      try { sc = await loadScan(j.frame, j.season, { fresh: true }); } catch (e) { /* try again later */ }
      // The scanner copies request_id into the result, so this is the answer
      // to THIS request, whatever the phone's clock says.
      const isAnswer = sc && (sc.request_id ? sc.request_id === j.id
        : Date.parse(sc.created) > Date.parse(j.at) - 10 * 60000);
      if (isAnswer) { finishJob(j, sc); changed = true; }
      else if (Date.now() - Date.parse(j.at) > 48 * 3600e3) {
        state.outbox = state.outbox.filter((x) => x !== j);
        toast(`No result for ${frameName(j.frame)} after 2 days. Please ask again.`, 6000);
        changed = true;
      }
    }
    saveOutbox();
    if (changed) render();
    schedulePoll();
  }

  function finishJob(j, sc) {
    state.outbox = state.outbox.filter((x) => x !== j);
    saveOutbox();
    keep(sc);
    addToIndex(sc);
    store.set("index", state.index);
    drawFrames();
    toast(`Scan ready: ${frameName(j.frame)}, ${j.season}`);
    if (state.sel?.frame === j.frame && state.sel?.season === j.season) {
      state.scan = sc;
      drawSelection();
    }
  }

  function finishLandsat(j, hist) {
    state.outbox = state.outbox.filter((x) => x !== j);
    saveOutbox();
    const idx = state.index || (state.index = { frames: {} });
    idx.frames = idx.frames || {};
    const fr = idx.frames[j.frame] || (idx.frames[j.frame] = { scans: [] });
    fr.landsat = (hist.years || []).map((y) => y.season).sort((a, b) => b - a);
    fr.landsat_history = hist.created;
    store.set("index", state.index);
    toast(hist.failed ? `Landsat history failed for ${frameName(j.frame)}. Details in the area panel.`
      : `Landsat history ready: ${frameName(j.frame)}, ${fr.landsat.length} years`, 6000);
    if (state.sel?.frame === j.frame) { state.history = hist; render(); }
  }

  // ------------------------------------------------------------ 10. tree height
  // "Estimate tree height" reads the free Meta/WRI canopy height map (an AI
  // estimate from 2018-2020 satellite photos) and sums it up per cell.
  //   cloud server  POST /api/height starts .github/workflows/height.yml; the bar
  //                 follows GET /api/progress; the result is data/scans/<f>/height.json
  //   this device   height.js does the same work here, through /api/chm; Pause,
  //                 and a lost connection, stop after the current strip
  const API = (C.API_URL || "").replace(/\/$/, "");
  const HEIGHT_SOURCE = { name: "Meta/WRI Canopy Height Maps v2 (CHMv2)", licence: "CC BY 4.0",
    url: "https://registry.opendata.aws/dataforgood-fb-forestsv2/", paper: "Brandt et al. 2026, arXiv:2603.06382" };
  const HEIGHT_MAE = 3;                         // m, published error against airborne lidar
  const canDevice = () => !DIRECT && "DecompressionStream" in window && "indexedDB" in window && !!window.RizikiHeight;
  const saveHjob = () => store.set("hjob", state.hjob);
  let deviceCtl = null, hTimer = null;

  const heightURL = (id) => `${C.DATA_URL}${isArea(id) ? "areas" : "scans"}/${id}/height.json`;

  async function loadHeight(frame) {
    const saved = store.get(`height:${frame}`, null);
    const fr = isArea(frame) ? state.index?.areas?.[frame] : state.index?.frames?.[frame];
    if (!fr?.height) return saved;
    try {
      const h = await fetchJSON(heightURL(frame), { tries: 2 });
      if (h) { keepHeight(h); return h; }
    } catch (e) { /* offline: use the saved copy */ }
    return saved;
  }

  // Keep the last 8 height estimates on the phone (~100 KB each).
  function keepHeight(h) {
    store.set(`height:${h.frame}`, h);
    const list = [h.frame, ...store.get("hrecent", []).filter((f) => f !== h.frame)];
    for (const old of list.slice(8)) store.del(`height:${old}`);
    store.set("hrecent", list.slice(0, 8));
  }

  // The numbers shown: over the cells mapped as Prosopis if there are enough, else the whole area.
  function heightSummary(h, sc) {
    const g = h.grid, n = (g.rows || g.n) * (g.cols || g.n), codes = sc?.grid?.codes;
    let cells = [];
    if (codes && codes.length === n) for (let i = 0; i < n; i++) if (codes[i] >= "1" && codes[i] <= "3") cells.push(i);
    const inProsopis = cells.length >= 20;
    if (!inProsopis) cells = Array.from({ length: n }, (_, i) => i);
    const ok = cells.filter((i) => g.cover[i] != null);
    const treed = ok.filter((i) => g.cover[i] >= 5).map((i) => g.tree_m[i]).sort((a, b) => a - b);
    const q = (p) => treed.length ? treed[Math.min(treed.length - 1, Math.floor(p * treed.length))] : null;
    return { inProsopis, typical: q(0.5), lo: q(0.25), hi: q(0.75),
             cover: ok.length ? ok.reduce((a, i) => a + g.cover[i], 0) / ok.length : null };
  }

  function photoDates(h) {
    const d = Object.keys(h.image_dates || {}).filter((x) => /^\d{4}-\d{2}/.test(x)).sort();
    if (!d.length) return "2017–2020";
    const a = monthName(d[0].slice(0, 7)), b = monthName(d.at(-1).slice(0, 7));
    return a === b ? a : `${a} – ${b}`;
  }

  function heightBlock(s) {
    const h = state.height, j = state.hjob?.frame === s.frame ? state.hjob : null;
    const typical = h ? heightSummary(h, state.scan).typical : null;
    const inner = heightInner(s, h, j);
    return inner ? sec("height", "Tree height", inner, typical != null ? `about ${typical} m` : j ? "running" : "") : "";
  }

  function heightInner(s, h, j) {
    let out = "";
    if (h) {
      const m = heightSummary(h, state.scan);
      out += `<dl class="figures">
        <dt class="big">Typical tree</dt><dd class="big">${m.typical != null ? `about ${m.typical} m` : "–"}</dd>
        <dt>Middle half of cells</dt><dd>${m.lo != null ? `${m.lo}–${m.hi} m` : "–"}</dd>
        <dt>Ground under trees</dt><dd>${m.cover != null ? Math.round(m.cover) + "%" : "–"}</dd>
      </dl><p class="small">${m.inProsopis ? "In the cells mapped as Prosopis." : "Whole area."}
        An AI estimate (Meta/WRI) from satellite photos of ${esc(photoDates(h))}. It counts every tree, not only Prosopis.
        ${lidarCheck() ? "" : `Typically about ${h.accuracy?.mae_m || HEIGHT_MAE} m off, not yet checked in Kenya.`}${h.demo ? " Demo numbers." : ""}</p>`
        + lidarLine(s);
    }
    if (j) return out + heightProgress(j);
    if (h) return out;
    if (VIEW) return "";                          // nothing to show, and no button to run it
    if (isArea(s.frame)) {                        // drawn areas run on the cloud server only: big ones are big downloads
      return out + `<p class="small">How tall the trees are, from a free 1 m satellite height map, for the drawn area.
        Runs on the cloud server, about a minute plus a few seconds per 10,000 ha.</p>
        <button class="btn ghost" data-act="height">Estimate tree height</button>`;
    }
    const device = canDevice();
    if (!device && state.hmode === "device") state.hmode = "cloud";
    return out + `<p class="small">How tall the trees are, from a free 1 m satellite height map. About a minute.</p>
      ${device ? `<label for="hmode">Run it on</label><select id="hmode" data-act="hmode">
        <option value="cloud" ${state.hmode === "cloud" ? "selected" : ""}>The cloud server (nothing big to download)</option>
        <option value="device" ${state.hmode === "device" ? "selected" : ""}>This device (about 11 MB, can pause)</option>
      </select>` : ""}
      <button class="btn ghost" data-act="height">Estimate tree height</button>`;
  }


  // "See it as a model": the scan as a small low-poly diorama, with the numbers in plain words (model.js, loaded
  // the first time it's asked for). Heights come from the tree-height estimate when there is one.
  let modelJs = null;
  async function openModel(btn) {
    const s = state.sel, sc = state.scan, g = sc?.grid;
    if (!g?.codes) return;
    modelJs ||= new Promise((ok, no) => {
      const el = Object.assign(document.createElement("script"), { src: "model.js", onload: ok });
      el.onerror = () => { modelJs = null; no(new Error("model.js")); };
      document.head.appendChild(el);
    });
    try { await modelJs; } catch (e) { return toast("Couldn't load the model. Check the connection and try again."); }
    const ch = state.change, cmp = ch && state.compare?.grid?.codes?.length === g.codes.length ? state.compare : null;
    const [older, newer] = !cmp ? [null, sc] : cmp.season <= sc.season ? [cmp, sc] : [sc, cmp];   // compared: before, after
    const past = isLandsat(keyOf(newer)) || (older && isLandsat(keyOf(older)));
    const h = past ? null : state.height;                  // today's heights don't belong on a 1990s map
    const rows = g.rows || g.n, cols = g.cols || g.n, hg = h?.grid, st = statusOf(newer);
    window.RizikiModel.open({
      id: s.frame, title: frameName(s.frame), season: seasonLabel(keyOf(newer)), cellHa: newer.cell_ha,
      grid: { rows, cols, codes: newer.grid.codes, bounds: g.bounds ? { s: g.bounds[0], w: g.bounds[1], n: g.bounds[2], e: g.bounds[3] }
        : placeBounds(s.frame) },
      height: hg && (hg.rows || hg.n) === rows && (hg.cols || hg.n) === cols ? { tree_m: hg.tree_m, cover: hg.cover } : null,
      heightDates: h ? photoDates(h) : null, heightTypical: h ? heightSummary(h, newer).typical : null,
      lidar: lidarCheck(), mae: h?.accuracy?.mae_m || HEIGHT_MAE,
      stats: { area_ha: newer.area_ha, density_ha: newer.density_ha },
      status: { label: STATUS[st.code]?.label, say: STATUS[st.code]?.say, reasons: st.reasons }, opener: btn,
      history: !!past,
      before: older && { codes: older.grid.codes, season: seasonLabel(keyOf(older)),
                         stats: { area_ha: older.area_ha, density_ha: older.density_ha } },
      change: older && { codes: ch.codes, ha: ch.ha, older: ch.older, newer: ch.newer, mixed: ch.mixed },
    });
  }


  // --------------------------------------------------------- 10b. cleared ground
  // Clearings the crews recorded (Kobo records, mapping/kobo.py), checked against the scans before and after:
  // data/areas/<id>/harvest.json, made by mapping/harvest.py.
  const CLEARED_COLOUR = "#b4451f";
  const VERDICT = { "seen": "Cleared on the map", "not seen": "Not seen yet", "little before": "Little Prosopis before",
    "can't tell": "Can't tell", "too small": "Too small to see", "waiting": "Waiting for the next season" };
  const pct = (x) => (x == null ? "–" : `${Math.round(100 * x)}%`);

  async function loadHarvest(id) {
    if (!isArea(id) || !state.index?.areas?.[id]?.harvest) return null;
    const saved = store.get(`harvest:${id}`, null);
    try {
      const h = await fetchJSON(`${C.DATA_URL}areas/${id}/harvest.json?t=${Date.now()}`, { tries: 2 });
      if (h) { store.set(`harvest:${id}`, h); return h; }
    } catch (e) { /* offline: the saved copy */ }
    return saved;
  }

  // The harvest option (.github/workflows/harvest.yml). Marked on a drawn area, the drawing is the cleared ground:
  // the season before the clearing and the follow-ups set here are scanned, each as it comes out (checked monthly),
  // so the before and after keeps updating by itself. The crews' records, when they come, show under Cleared ground.
  const HARVEST_FOLLOWUPS = 3;                         // as harvest.followups in config/prosopis.yaml
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  const lastDay = () => isoDay(Date.now() + 730 * 864e5);   // a planned clearing: up to two years ahead
  const saveVjob = () => store.set("vjob", state.vjob);
  let vTimer = null;

  function harvestBlock(s) {
    const entries = state.harvest?.area === s.frame ? state.harvest.entries : [];
    const mine = entries.find((e) => e.source === "dashboard");
    const field = entries.filter((e) => e !== mine).map(harvestEntry).join("");
    if (!isArea(s.frame)) return VIEW ? "" : `<p class="small">Harvesting here? Draw around the ground to be cleared, then mark it harvested.</p>`;
    const j = state.vjob?.frame === s.frame ? state.vjob : null, c = mine?.clearings[0];
    if (VIEW && !c) return field;
    return sec("harvest", "Harvest", markedHarvest(s, mine, j), j ? "scanning" : c ? VERDICT[c.verdict] || c.verdict : "") + field;
  }

  function markedHarvest(s, hv, j) {
    const c = hv?.clearings[0];
    let out = "";
    if (c) {
      const b = c.sentinel2[c.before], last = [...c.after].reverse().find((y) => c.sentinel2[y]?.cells);
      const a = last ? c.sentinel2[last] : null;
      out += `<p class="small">${c.date_cleared > isoDay(Date.now()) ? "Clearing planned for" : "Cleared"} ${esc(day(c.date_cleared))}.
        Prosopis on the drawn ground, as a share of its ${fmt(c.ha)} ha:</p>
        <dl class="figures"><dt>Before, ${c.before} season</dt><dd>${pct(b?.cells ? b.prosopis : null)}</dd>
        <dt>After, ${last ? `${last} season` : "none yet"}</dt><dd>${pct(a?.prosopis)}</dd></dl>
        <p class="verdict v-${c.verdict.replace(/\W/g, "")}">${esc(VERDICT[c.verdict] || c.verdict)}${c.landsat_verdict && c.verdict !== "waiting"
          ? `<span class="small"> · ${c.landsat_verdict === c.verdict ? "Landsat agrees" : `Landsat: ${esc(VERDICT[c.landsat_verdict] || c.landsat_verdict)}`}</span>` : ""}</p>
        <p class="small">${followLine(c, hv)}</p>`;
      if (last && hv.seasons_scanned.includes(c.before)) {
        out += `<button class="link" data-act="hcompare" data-before="${c.before}" data-after="${last}">Show ${c.before} against ${last} on the map</button>`;
      }
    }
    if (j) return out + harvestProgress(j);
    if (VIEW) return out;
    if (DEMO) return out + `<p class="small">Harvests run on the server, so this demo can't run one.</p>`;
    const f = state.hform?.frame === s.frame ? state.hform : {};
    out += `${c ? "" : `<p class="small">Only assessing? Nothing more to do: the scan stays. Harvesting this ground? Mark it,
        and the map scans it again every season after the clearing, by itself, until the follow-ups you set are in.</p>`}
      <label for="hdate">Clearing finished</label>
      <input id="hdate" type="date" data-act="hdate" min="2017-01-01" max="${lastDay()}" value="${esc(f.hdate || c?.date_cleared || isoDay(Date.now()))}">
      <p class="small">Not done yet? Put the day it should finish, and change it later.</p>
      <label for="hfollow">Follow-up scans (one a year)</label>
      <input id="hfollow" type="number" data-act="hfollow" min="1" max="10" value="${esc(f.hfollow || hv?.followups || HARVEST_FOLLOWUPS)}">
      <button class="btn ghost" data-act="harvest" ${areaInfo(s.frame)?.box_ha > C.AREA_MAX_HA ? "disabled" : ""}>${c ? "Save changes" : "Mark as harvested"}</button>
      ${c ? `<button class="link" data-act="unharvest">Remove the harvest mark</button>` : ""}`;
    return out;
  }

  // How far the follow-ups have got and when the next comes: a season can be scanned from the month in next_update.
  function followLine(c, hv) {
    const n = hv.followups, done = c.after.length, next = Number(c.date_cleared.slice(0, 4)) + 1 + done;
    const idx = state.index || {}, from = (y) => (idx.next_update ? ` (from ${monthName(`${y}${idx.next_update.slice(4)}`)})` : "");
    if (idx.latest_season && c.before > idx.latest_season) {
      return `The ${c.before} season, before the clearing, comes in by itself once it's out${from(c.before)}; then ${n} follow-up${n === 1 ? "" : "s"}.`;
    }
    if (done >= n) return `All ${n} follow-up scan${n === 1 ? " is" : "s are"} in.${VIEW ? "" : " Raise the number to keep watching."}`;
    return `Follow-up scans: ${done} of ${n}. The ${next} season comes in by itself once it's out${from(next)}.`;
  }

  function harvestProgress(j) {
    const pctDone = j.phase === "publishing" ? 95 : Math.round(100 * (j.done || 0) / (j.total || 1));
    const say = { sending: "Saved. Sending it to the server…", waiting: "Waiting for a server…",
      running: `On the server: ${j.step || "working"}`, publishing: "Publishing the result…",
      failed: `Stopped: ${j.error || "the server run didn't finish"}` }[j.phase] || "Working…";
    return `<div class="progress" role="progressbar" aria-label="Harvest scans" aria-valuemin="0" aria-valuemax="100"
        aria-valuenow="${pctDone}"><span style="width:${pctDone}%"></span></div>
      <p class="small">${esc(say)}${j.phase === "failed" ? "" : j.followups
        ? " Each season takes a few minutes. You can close this page; the result will be here when you come back." : ""}
        ${j.error && j.phase !== "failed" ? esc(j.error) : ""}</p>
      ${j.phase === "failed" ? `<p class="actions"><button class="link" data-act="hretry">Try again</button>
        <button class="link" data-act="hdismiss">Dismiss</button></p>` : ""}`;
  }

  // followups 0 takes the mark away (the scans stay).
  function startHarvest(n) {
    const id = state.sel.frame, c = state.harvest?.area === id
      ? state.harvest.entries.find((e) => e.source === "dashboard")?.clearings[0] : null;
    const cleared = n === 0 ? c?.date_cleared : $("hdate")?.value, followups = n ?? Number($("hfollow")?.value);
    if (state.vjob) return toast("A harvest is already being scanned. It will be here when it's done.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleared || "") || cleared < "2017-01-01" || cleared > lastDay()) {
      return toast("Pick the day the clearing finished, from 2017 on.");
    }
    if (!Number.isInteger(followups) || followups < (n === 0 ? 0 : 1) || followups > 10) return toast("Follow-up scans: 1 to 10.");
    state.vjob = { id: uuid(), frame: id, cleared, followups, at: new Date().toISOString(), phase: "sending" };
    state.hform = null;
    saveVjob();
    render();
    driveHarvest();
  }

  async function driveHarvest() {
    clearTimeout(vTimer);
    const j = state.vjob;
    if (!j || j.phase === "failed") return;
    try {
      if (j.phase === "sending") {
        await api("/harvest", { method: "POST", tries: 2, timeout: 15000, body: JSON.stringify(
          { area: areaPayload(j.frame), cleared: j.cleared, followups: j.followups, request_id: j.id }) });
        j.sentAt = new Date().toISOString();
        j.phase = "waiting";
      }
      const p = await api(`/progress?job=harvest&request_id=${encodeURIComponent(j.id)}`, { tries: 1 });
      Object.assign(j, { done: p.done, total: p.total, step: p.step, error: null });
      j.phase = { waiting: "waiting", running: "running", done: "publishing", failed: "failed" }[p.state] || j.phase;
      if (j.phase === "publishing") {                // pushed; the site shows the new file a minute or two later
        const h = await fetchJSON(`${C.DATA_URL}areas/${j.frame}/harvest.json?t=${Date.now()}`, { tries: 1 }).catch(() => null);
        const mine = h?.entries?.find((e) => e.source === "dashboard");
        if (h && (j.followups ? mine?.request_id === j.id : !mine)) return finishHarvest(j, h);
      }
    } catch (e) {
      j.error = e instanceof SignedOut ? "Sign in again to carry on." : e.say || "Can't reach the server right now; trying again.";
    }
    if (state.vjob !== j) return;
    saveVjob();
    if (state.sel?.frame === j.frame || !state.sel) render();
    if (j.phase !== "failed") vTimer = setTimeout(driveHarvest, 15000);
  }

  function finishHarvest(j, h) {
    state.vjob = null;
    saveVjob();
    store.set(`harvest:${j.frame}`, h);
    if (state.sel?.frame === j.frame) { state.harvest = h; drawSelection(); }
    toast(j.followups ? `Harvest scanned: ${frameName(j.frame)}` : `Harvest mark removed: ${frameName(j.frame)}`);
    loadIndex();                                     // the new seasons, and the area marked harvested
  }

  function harvestEntry(hv) {
    const test = hv.source === "dummy";
    const seen = hv.clearings.filter((c) => c.verdict === "seen").length;
    let out = `<p class="small">${hv.clearings.length} clearing${hv.clearings.length === 1 ? "" : "s"} recorded at ${esc(hv.site)}
      ${test ? "(made-up records for testing, not field data)" : "by the field team"}. Prosopis on the cleared ground,
      as a share of its cells (dashed on the map):</p><table class="harvest"><tr><th>Finished</th><th>Size</th><th>Before</th><th>After</th><th></th></tr>`;
    for (const c of hv.clearings) {
      const b = c.sentinel2[c.before], last = [...c.after].reverse().find((y) => c.sentinel2[y]?.cells);
      const a = last ? c.sentinel2[last] : null;
      out += `<tr><td>${esc(monthName(c.date_cleared.slice(0, 7)))}</td><td>${c.ha} ha</td>
        <td>${pct(b?.prosopis)} <span class="small">${c.before}</span></td>
        <td>${pct(a?.prosopis)} <span class="small">${last || "–"}</span></td>
        <td class="verdict v-${c.verdict.replace(/\W/g, "")}">${esc(VERDICT[c.verdict] || c.verdict)}
        ${c.landsat_verdict ? `<br><span class="small">${c.landsat_verdict === c.verdict ? "Landsat agrees"
          : `Landsat: ${esc(VERDICT[c.landsat_verdict] || c.landsat_verdict)}`}</span>` : ""}</td></tr>`;
    }
    out += `</table>`;
    const c0 = hv.clearings.find((c) => c.verdict === "seen") || hv.clearings[0];          // the change worth showing
    const last0 = c0 && [...c0.after].reverse().find((y) => hv.seasons_scanned.includes(y));
    if (c0 && last0 && hv.seasons_scanned.includes(c0.before)) {
      out += `<button class="link" data-act="hcompare" data-before="${c0.before}" data-after="${last0}">Show ${c0.before} against ${last0} on the map</button>`;
    }
    if (hv.waiting_for_review?.length) {
      const nw = hv.waiting_for_review.length;
      out += `<p class="small">${nw} more record${nw === 1 ? " waits" : "s wait"} for review
        (${esc([...new Set(hv.waiting_for_review.flatMap((c) => c.flags || []))].join(", ").replace(/_/g, " ") || "held")}).</p>`;
    }
    return sec(`cleared-${hv.source}-${hv.site}`, `Cleared ground${test ? ' <span class="badge warn">TEST DATA</span>' : ""}`, out + `<p class="small">Cleared on the map: its Prosopis share fell to half or less. Too small: under
      ${hv.rules?.min_cells || 2} of the map's 1.2 ha cells. Can't tell: over half the cells unjudged. The scan is the one
      tested on Baringo's 2016 map; it hasn't been checked on the ground here.</p>`,
      `${hv.clearings.length} clearings · ${seen} seen`);
  }

  // ------------------------------------------------------------- 11b. lidar
  // Airborne lidar scans from the Global Canopy Atlas (data/lidar_sites.json, made by
  // tools/lidar_check.py): where they are, the atlas's own height figures, the height map's
  // figures over the same outline, and links. Nothing here is computed on our side: the
  // picture is ESA's preview image, fetched only when someone asks for it.
  const ESA_ITEMS = "https://catalog.maap.eo.esa.int/catalogue/collections/GCA/items";
  const LIDAR_COLOUR = "#5b3f8c";
  let lidarSvg = null;
  const m1 = (x) => (x == null ? "–" : `${Number(x).toFixed(1)} m`);

  async function loadLidar() {
    state.lidar = store.get("lidar", null);
    try {
      const d = await fetchJSON(C.DATA_URL + "lidar_sites.json", { tries: 2 });
      if (d) { state.lidar = d; store.set("lidar", d); }
    } catch (e) { /* offline: keep the saved copy */ }
    if (state.lidar && store.get("lidar_on", false)) showLidar(true);
    if (state.sel && state.height) render();
  }

  // The short-woodland result, when the check has been run.
  const lidarCheck = () => state.lidar?.compared?.short_woodland || null;

  function lidarCentre(s) {
    const pts = s.outline?.flat() || [[s.lat, s.lon]];
    return [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length];
  }

  function nearestLidar(sel) {
    const pb = placeBounds(sel.frame);
    if (!pb || !state.lidar) return null;
    const lat = (pb.s + pb.n) / 2, lon = (pb.w + pb.e) / 2;
    let best = null;
    for (const s of state.lidar.sites) {
      const km = map.distance([lat, lon], [s.lat, s.lon]) / 1000;
      if (!best || km < best.km) best = { site: s, km };
    }
    return best;
  }

  function lidarLine(sel) {
    const c = lidarCheck(), near = nearestLidar(sel);
    if (!c && !near) return "";
    const low = (x) => `${Math.abs(x).toFixed(1)} m ${x < 0 ? "too low" : "too high"}`;
    return `<p class="small">${c ? `<b>Checked against airborne lidar</b> in ${c.scans} scans of short, open woodland nearby
        (${esc(c.places.join(", "))}; flown ${c.lidar_years.join(" and ")}): over each whole scan the map read the average
        height ${low(c.mean_bias_m)} and the tallest 1% ${low(c.p99_bias_m)}. It misses most small trees there, so read
        these heights and the ground under trees as low. Not yet checked in Prosopis thickets.` : ""}
        ${near ? ` Nearest lidar scan: ${esc(near.site.place)}, ${Math.round(near.km)} km away.` : ""}</p>
      ${near ? `<button class="link" data-act="lidar" data-id="${esc(near.site.id)}">Show lidar sites</button>` : ""}`;
  }

  function lidarPopup(s) {
    const c = s.chmv2;
    return `<div class="lidar-pop"><b>Lidar scan · ${esc(s.place)}${s.country ? `, ${esc(s.country)}` : ""}</b><br>
      Flown ${esc(s.flown)} · ${s.area_km2.toFixed(1)} km² · ${s.access === "open" ? "open data" : "closed data, summary only"}
      <table><tr><th></th><th>Lidar</th><th>Height map</th></tr>
        <tr><td>Average height</td><td>${m1(s.lidar.mean_m)}</td><td>${m1(c?.mean_m)}</td></tr>
        <tr><td>Tallest 1%</td><td>${m1(s.lidar.p99_m)}</td><td>${m1(c?.p99_m)}</td></tr></table>
      ${s.report ? `<a href="${esc(s.report)}" target="_blank" rel="noopener">Report (PDF)</a> · ` : ""}
      <a href="${esc(state.lidar.source.url)}" target="_blank" rel="noopener">Global Canopy Atlas</a>
      ${s.esa ? ` · <a href="${esc(s.esa)}" target="_blank" rel="noopener">Files at ESA</a>` : ""}<br>
      <button class="link" data-lidar="${esc(s.id)}">Show the lidar picture</button>
      <div class="small">${esc(s.dataset)}, via the Global Canopy Atlas (CC BY 4.0).</div></div>`;
  }

  // On: draw every scan's outline (and a dot, to find them zoomed out). focus = a scan id to zoom to.
  function showLidar(on, focus) {
    if (lidarLayer) { map.removeLayer(lidarLayer); lidarLayer = null; }
    store.set("lidar_on", !!on);
    lidarBtn?.classList.toggle("on", !!on);
    if (!on) return;
    if (!state.lidar) return toast("The lidar site list hasn't loaded yet. Try again in a moment.");
    lidarLayer = L.layerGroup().addTo(map);
    const opt = { pane: "lidar", renderer: lidarSvg || (lidarSvg = L.svg({ pane: "lidar" })), bubblingMouseEvents: false };
    for (const s of state.lidar.sites) {
      const pop = () => lidarPopup(s);
      if (s.outline) L.polygon(s.outline, { ...opt, color: LIDAR_COLOUR, weight: 2, fillOpacity: 0.08 }).bindPopup(pop).addTo(lidarLayer);
      L.circleMarker(lidarCentre(s), { ...opt, radius: 5, weight: 2, color: "#fafbf1", fillColor: LIDAR_COLOUR, fillOpacity: 1 })
        .bindPopup(pop).addTo(lidarLayer);
    }
    const f = focus && state.lidar.sites.find((s) => s.id === focus);
    if (f) map.fitBounds(f.outline ? L.latLngBounds(f.outline.flat()) : L.latLng(f.lat, f.lon).toBounds(4000), { maxZoom: 13 });
  }

  // ESA's preview image of the scan (public, about 40 KB), laid on the map over the scan's box.
  async function lidarPicture(id, btn) {
    const s = state.lidar?.sites.find((x) => x.id === id);
    if (!s || !lidarLayer) return;
    btn.disabled = true;
    btn.textContent = "Looking at ESA…";
    const get = async (u) => { const r = await fetch(u); return r.ok ? r.json() : null; };
    try {
      let item = s.esa ? await get(`${ESA_ITEMS}/${encodeURIComponent(s.esa.split("/").pop())}?httpAccept=application/geo%2Bjson`) : null;
      if (!item && s.outline) {                    // not linked yet: look for it by place
        const b = L.latLngBounds(s.outline.flat());
        const found = await get(`${ESA_ITEMS}?bbox=${b.getWest()},${b.getSouth()},${b.getEast()},${b.getNorth()}&limit=10&httpAccept=application/geo%2Bjson`);
        const overlap = (f) => { const [w, so, e, n] = f.bbox;
          return Math.max(0, Math.min(e, b.getEast()) - Math.max(w, b.getWest())) * Math.max(0, Math.min(n, b.getNorth()) - Math.max(so, b.getSouth())); };
        item = (found?.features || []).sort((x, y) => overlap(y) - overlap(x)).find((f) => overlap(f) > 0) || null;
      }
      const pic = item?.assets?.quicklook_png?.href;
      if (!pic) {
        btn.textContent = s.report ? "ESA hasn't published this scan's files yet; the report has a picture" : "No picture published yet";
        return;
      }
      const [w, so, e, n] = item.bbox;
      L.imageOverlay(pic, [[so, w], [n, e]], { pane: "lidar", opacity: 0.9, interactive: false }).addTo(lidarLayer);
      btn.textContent = "Shown: white is bare ground, darker green is taller";
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "Couldn't reach ESA. Try again";
    }
  }

  const heightPct = (j) => j.phase === "publishing" ? 95 : Math.round(100 * (j.done || 0) / (j.total || 1));

  function heightProgress(j) {
    const parts = j.mode === "device" && j.total ? ` · ${j.done} of ${j.total} parts` : "";
    const say = {
      sending: "Saved. Sending it to the server…",
      waiting: "Waiting for a server…",
      running: j.mode === "device" ? "Reading the height map" : `On the server: ${j.step || "working"}`,
      publishing: "Publishing the result…",
      paused: "Paused",
      offline: j.mode === "device" ? "No connection, so it paused. It carries on by itself when the connection is back"
        : "No connection right now. The server keeps working; this catches up when you're back",
      failed: `Stopped: ${j.error || "something went wrong"}`,
    }[j.phase] || "Working…";
    const btn = (act, label) => `<button class="link" data-act="${act}">${label}</button>`;
    const pct = heightPct(j);
    return `<div class="progress" role="progressbar" aria-label="Tree height estimate"
        aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div>
      <p class="small">${esc(say)}${parts}${/[.…]$/.test(say + parts) ? "" : "."}</p><p class="actions">
      ${j.mode === "device" && j.phase === "running" ? btn("hpause", "Pause") : ""}
      ${["paused", "failed", "offline"].includes(j.phase) && (j.mode === "device" || j.phase === "failed") ? btn("hresume", j.phase === "failed" ? "Try again" : "Resume") : ""}
      ${btn("hcancel", "Cancel")}</p>`;
  }

  function startHeight(frame) {
    if (state.hjob) return toast("A tree-height estimate is already running.");
    const mode = state.hmode === "device" && canDevice() && !isArea(frame) ? "device" : "cloud";
    state.hjob = { id: uuid(), frame, mode, at: new Date().toISOString(),
                   phase: mode === "cloud" ? "sending" : "running", done: 0, total: 0 };
    saveHjob();
    render();
    driveHeight();
  }

  function driveHeight() {
    const j = state.hjob;
    if (!j || j.phase === "paused") return;
    if (j.mode === "device") runDevice(j);
    else runCloud(j);
  }

  function pauseHeight() {
    if (state.hjob) { state.hjob.phase = "paused"; saveHjob(); }
    if (deviceCtl) deviceCtl.abort();
    render();
  }

  function resumeHeight() {
    const j = state.hjob;
    if (!j) return;
    j.error = null;
    j.phase = j.mode === "cloud" ? (j.sentAt && j.phase !== "failed" ? "waiting" : "sending") : "running";
    if (j.mode === "cloud" && j.phase === "sending") { j.id = uuid(); j.sentAt = null; }   // a failed run: ask again
    saveHjob();
    render();
    driveHeight();
  }

  function cancelHeight() {
    const j = state.hjob;
    state.hjob = null;
    saveHjob();
    clearTimeout(hTimer);
    if (deviceCtl) deviceCtl.abort();
    if (j?.mode === "device" && window.RizikiHeight) RizikiHeight.clear(j.frame);
    render();
  }

  // After a reload: carry on, unless it was paused by hand.
  function resumeHeightOnStart() {
    const j = state.hjob;
    if (!j) return;
    if (j.mode === "device" && j.phase === "running") j.phase = navigator.onLine ? "running" : "offline";
    driveHeight();
  }

  function heightResult(j, grid, dates) {
    return { frame: j.frame, request_id: j.id, created: new Date().toISOString(), method: j.mode,
      source: HEIGHT_SOURCE, accuracy: { mae_m: HEIGHT_MAE, checked_in_kenya: false },
      image_dates: dates || {}, tree_threshold_m: 1, grid };
  }

  async function runDevice(j) {
    if (deviceCtl) return;                                   // already running
    if (!navigator.onLine) { j.phase = "offline"; saveHjob(); return render(); }
    j.phase = "running";
    saveHjob();
    render();
    const ctl = deviceCtl = new AbortController();
    const onProgress = (d, t) => { j.done = d; j.total = t; saveHjob(); if (state.sel?.frame === j.frame) render(); };
    try {
      let h;
      if (DEMO) h = await demoDevice(j, ctl.signal, onProgress);
      else {
        const b = frameBounds(j.frame);
        const grid = await RizikiHeight.run({ frame: j.frame, bounds: b, cells: 100,
          tileURL: (q) => `${API}/chm?q=${q}`, signal: ctl.signal, onProgress });
        const dates = await RizikiHeight.imageDates(b, (q) => `${API}/chm?meta=${q}`, ctl.signal).catch(() => ({}));
        h = heightResult(j, grid, dates);
      }
      finishHeight(j, h);
    } catch (e) {
      if (state.hjob !== j) return;                          // cancelled
      if (j.phase !== "paused") {
        // A dropped or weak connection shows up as a TypeError from fetch.
        const net = !navigator.onLine || e instanceof TypeError;
        j.phase = net ? "offline" : "failed";
        j.error = net ? null : (e.message || String(e));
        saveHjob();
      }
      render();
    } finally {
      if (deviceCtl === ctl) deviceCtl = null;
    }
  }

  async function runCloud(j) {
    clearTimeout(hTimer);
    if (state.hjob !== j || j.phase === "failed" || j.phase === "paused") return;
    try {
      if (!navigator.onLine) throw new TypeError("offline");
      if (j.phase === "sending") {
        if (DEMO) await sleep(500);
        else {
          await api("/height", { method: "POST", tries: 2, timeout: 15000,
            body: JSON.stringify(isArea(j.frame) ? { area: areaPayload(j.frame), request_id: j.id }
              : { frame: j.frame, request_id: j.id }) });
        }
        j.sentAt = new Date().toISOString();
        j.phase = "waiting";
      }
      j.offline = false;
      const p = DEMO ? demoProgress(j)
        : await api(`/progress?job=${isArea(j.frame) ? "area" : "height"}&request_id=${encodeURIComponent(j.id)}`, { tries: 1 });
      if (p) {
        j.done = p.done; j.total = p.total; j.step = p.step;
        j.phase = { waiting: "waiting", running: "running", done: "publishing", failed: "failed" }[p.state] || j.phase;
        if (j.phase === "failed") j.error = "the server run didn't finish";
      }
      if (j.phase === "publishing") {
        // The workflow has pushed; the site takes a minute to show the new file.
        const h = DEMO ? await demoHeight(j)
          : await fetchJSON(`${heightURL(j.frame)}?t=${Date.now()}`, { tries: 1 });
        if (h && (DEMO || h.request_id === j.id)) return finishHeight(j, h);
      }
    } catch (e) {
      if (state.hjob !== j) return;
      j.offline = true;
      if (e instanceof SignedOut) j.error = "sign in again to carry on";
    }
    if (state.hjob !== j) return;
    if (j.offline && j.phase !== "sending") j.phase = "offline";
    else if (j.phase === "offline") j.phase = "running";
    saveHjob();
    if (state.sel?.frame === j.frame || !state.sel) render();
    if (j.phase !== "failed") hTimer = setTimeout(() => runCloud(j), DEMO ? 1200 : 10000);
  }

  function finishHeight(j, h) {
    state.hjob = null;
    saveHjob();
    keepHeight(h);
    const fr = isArea(j.frame) ? state.index?.areas?.[j.frame] || store.get(`area:${j.frame}`, null)
      : state.index?.frames?.[j.frame];
    if (fr) fr.height = Object.keys(h.image_dates || {}).sort().at(-1) || true;
    if (state.sel?.frame === j.frame) state.height = h;
    render();
    toast(`Tree height ready: ${frameName(j.frame)}`);
  }

  // DEMO: the server's steps, played out in about ten seconds.
  function demoProgress(j) {
    const steps = ["Set up job", "Get the code", "Set up Python", "Install", "Estimate tree height", "Publish the result"];
    const k = Math.floor((Date.now() - Date.parse(j.sentAt)) / 1500) - 1;
    if (k < 0) return { state: "waiting", done: 0, total: steps.length, step: "Waiting for a server" };
    if (k >= steps.length) return { state: "done", done: steps.length, total: steps.length, step: "" };
    return { state: "running", done: k, total: steps.length, step: steps[k] };
  }

  // DEMO: the device run, part by part, with Pause and a lost connection behaving as for real.
  async function demoDevice(j, signal, onProgress) {
    const total = 20;
    for (let d = j.done || 0; d < total; d++) {
      onProgress(d, total);
      await sleep(400);
      if (signal.aborted) throw new DOMException("paused", "AbortError");
      if (!navigator.onLine) throw new TypeError("Failed to fetch");
    }
    onProgress(total, total);
    return demoHeight(j);
  }

  // DEMO: a real precomputed estimate if this site has one, else made-up numbers.
  async function demoHeight(j) {
    let h = null;
    try { h = await fetchJSON(heightURL(j.frame), { tries: 1 }); } catch (e) { /* none */ }
    if (h) return { ...h, request_id: j.id, method: j.mode };
    const area = isArea(j.frame) ? areaInfo(j.frame) : null, b = placeBounds(j.frame), step = C.FRAME_DEG / 100;
    const rows = Math.round((b.n - b.s) / step), cols = Math.round((b.e - b.w) / step);
    const codes = state.scan?.frame === j.frame ? state.scan.grid?.codes : null;
    let seed = [...j.frame].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 11);
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const g = area ? { rows, cols, bounds: area.bounds, cover: [], tree_m: [], top_m: [] } : { n: cols, cover: [], tree_m: [], top_m: [] };
    for (let i = 0; i < rows * cols; i++) {
      if (area && !insidePolygon(b.n - (Math.floor(i / cols) + 0.5) * step, b.w + ((i % cols) + 0.5) * step, area.polygon)) {
        g.cover.push(null); g.tree_m.push(null); g.top_m.push(null);
        continue;
      }
      const d = codes ? Number(codes[i]) % 9 : Math.floor(rnd() * 4);
      g.cover.push(Math.round(5 + d * 9 + rnd() * 8));
      g.tree_m.push(2 + Math.round(d * 0.7 + rnd() * 2));
      g.top_m.push(3 + Math.round(d * 1.2 + rnd() * 3));
    }
    return { ...heightResult(j, g, { "2018-05-14": 1 }), demo: true };
  }

  // ------------------------------------------------------------------ 11. extras
  function downloadGPX(sc) {
    if (!sc?.plots?.length) return;
    const kind = sc.plots[0].kind === "check" ? "check-points" : "plots";
    const pts = sc.plots.map((p) =>
      `  <wpt lat="${Number(p.lat)}" lon="${Number(p.lon)}"><name>${esc(p.id)} ${esc(p.class)}</name>` +
      `<desc>${p.kind === "check" ? "Check point" : "Plot"} · ${esc(sc.frame)} · ${sc.season} season${sc.demo ? " · DEMO" : ""}</desc></wpt>`).join("\n");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<gpx version="1.1" creator="Riziki Prosopis map" xmlns="http://www.topografix.com/GPX/1/1">\n${pts}\n</gpx>\n`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([xml], { type: "application/gpx+xml" }));
    a.download = `${sc.frame}_${sc.season}_${kind}${sc.demo ? "_DEMO" : ""}.gpx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // ---------------------------------------------------------- drawing an area
  // "Draw an area", two ways: press and drag round a place and let go (a finger on a phone), or click
  // its corners one by one and click the first one again (or the last one twice, or press Enter) to
  // close it: easier on a laptop's trackpad. The outline is simplified on screen, kept on the phone,
  // and opened like a frame.
  let drawing = false, drawPts = [], drawLine = null, drawPointer = null, drewAt = 0, corners = [], downAt = null, moved = 0;
  const DRAW_HINT = "Drag around the area, or click its corners";

  function startDrawing() {
    if (VIEW) return;
    if (drawing) return stopDrawing();
    drawing = true;
    map.dragging.disable();
    map.boxZoom.disable();
    map.getContainer().classList.add("drawing");
    if (drawBtn) { drawBtn.textContent = "Cancel drawing"; drawBtn.classList.add("on"); }
    hint(DRAW_HINT);
    if (map.getZoom() < C.MIN_FRAME_ZOOM - 1) toast("Zoom in closer first, so the outline follows the ground you mean.", 5000);
  }

  function stopDrawing() {
    drawing = false;
    drawPts = [];
    corners = [];
    drawPointer = null;
    if (drawLine) { map.removeLayer(drawLine); drawLine = null; }
    map.dragging.enable();
    map.boxZoom.enable();
    map.getContainer().classList.remove("drawing");
    if (drawBtn) { drawBtn.textContent = "Draw an area"; drawBtn.classList.remove("on"); }
    drawFrames();
  }

  function closeDrawing(pts) {
    drewAt = Date.now();                                 // so the click that ends it doesn't also open a square
    stopDrawing();
    finishDrawing(pts);
  }

  function onDrawDown(e) {
    if (!drawing || drawPointer !== null || e.button > 0 || e.target.closest?.(".leaflet-control")) return;
    e.preventDefault();
    drawPointer = e.pointerId;
    try { map.getContainer().setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }
    downAt = map.mouseEventToContainerPoint(e);
    moved = 0;
    drawPts = [map.mouseEventToLatLng(e)];
    if (!drawLine) drawLine = L.polyline(corners.length ? corners : drawPts, { color: "#b4451f", weight: 3, interactive: false }).addTo(map);
  }

  function onDrawMove(e) {
    if (!drawing || !drawLine) return;
    const ll = map.mouseEventToLatLng(e);
    if (e.pointerId !== drawPointer) {                   // not pressed: the next side follows the pointer
      if (corners.length) drawLine.setLatLngs([...corners, ll]);
      return;
    }
    e.preventDefault();
    moved = Math.max(moved, map.mouseEventToContainerPoint(e).distanceTo(downAt));
    if (corners.length) return;                          // clicking corners: a wobble while pressed isn't a stroke
    if (map.latLngToContainerPoint(drawPts[drawPts.length - 1]).distanceTo(map.latLngToContainerPoint(ll)) < 3) return;
    drawPts.push(ll);
    drawLine.addLatLng(ll);
  }

  function onDrawUp(e) {
    if (!drawing || e.pointerId !== drawPointer) return;
    e.preventDefault();
    drawPointer = null;
    const up = map.mouseEventToContainerPoint(e), ll = map.mouseEventToLatLng(e);
    if (!corners.length && moved > 8 && drawPts.length >= 4) return closeDrawing(drawPts.slice());   // a loop
    const near = (c) => map.latLngToContainerPoint(c).distanceTo(up) < 14;
    if (corners.length >= 3 && (near(corners[0]) || near(corners[corners.length - 1]))) return closeDrawing(corners.slice());
    corners.push(ll);                                    // a click: one more corner
    drawLine.setLatLngs(corners);
    drewAt = Date.now();
    hint(corners.length < 3 ? "Click the next corner" : "Click the first corner to finish");
  }

  function finishDrawing(latlngs) {
    if (latlngs.length < 3) return toast("Drag all the way round the area, or click at least three of its corners.", 5000);
    const px = latlngs.map((ll) => map.latLngToLayerPoint(ll));
    let simple = px;
    for (let tol = 2; ; tol *= 1.6) {                  // simplify on screen, to at most 150 corners
      simple = L.LineUtil.simplify(px, tol);
      if (simple.length <= 150) break;
    }
    const poly = simple.map((p) => map.layerPointToLatLng(p)).map((ll) => [+ll.lat.toFixed(5), +ll.lng.toFixed(5)]);
    const R = C.REGION;
    if (poly.length < 3) return toast("Draw a loop around the area, not a line.", 5000);
    if (poly.some(([la, lo]) => la < R.south || la > R.north || lo < R.west || lo > R.east)) {
      return toast("Part of that is outside the area this map covers.", 5000);
    }
    const ha = polygonHa(poly);
    if (ha < 5) return toast("That loop is very small. Draw around at least a few hectares.", 5000);
    const step = C.FRAME_DEG / 100, lats = poly.map((p) => p[0]), lons = poly.map((p) => p[1]);
    const snap = (v, f) => +(f(+(v / step).toFixed(6)) * step).toFixed(6);    // the 0.001 degree cell grid
    const bounds = [snap(Math.min(...lats), Math.floor), snap(Math.min(...lons), Math.floor),
                    snap(Math.max(...lats), Math.ceil), snap(Math.max(...lons), Math.ceil)];
    const a = { id: newAreaId(), name: "", polygon: poly, bounds, area_ha: Math.round(ha),
                box_ha: Math.round(boxHa(bounds)), created: new Date().toISOString() };
    store.set(`area:${a.id}`, a);
    selectFrame(a.id);
  }

  function newAreaId() {
    const abc = "0123456789abcdefghijklmnopqrstuvwxyz";
    const r = window.crypto?.getRandomValues ? crypto.getRandomValues(new Uint8Array(9))
      : Array.from({ length: 9 }, () => Math.floor(Math.random() * 256));
    return "A" + Array.from(r, (b) => abc[b % 36]).join("");
  }

  // Hectares inside a [lat, lon] loop (flat-earth sum around its middle latitude; within a few % here).
  function polygonHa(poly) {
    const k = Math.cos((poly.reduce((t, p) => t + p[0], 0) / poly.length) * Math.PI / 180) * 111.32;
    let twice = 0;
    for (let i = 0; i < poly.length; i++) {
      const [y1, x1] = poly[i], [y2, x2] = poly[(i + 1) % poly.length];
      twice += (x1 * k) * (y2 * 110.57) - (x2 * k) * (y1 * 110.57);
    }
    return Math.abs(twice / 2) * 100;
  }
  const boxHa = ([s, w, n, e]) => (n - s) * 110.57 * (e - w) * 111.32 * Math.cos(((s + n) / 2) * Math.PI / 180) * 100;

  function insidePolygon(lat, lon, poly) {             // ray casting
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [yi, xi] = poly[i], [yj, xj] = poly[j];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // What a scan request sends: the outline and name the phone has now.
  function areaPayload(id) {
    const a = areaInfo(id) || {};
    return { id, name: a.name || "", polygon: a.polygon || [] };
  }

  function renameArea(id, name) {
    const a = areaInfo(id);
    if (!a) return;
    store.set(`area:${id}`, { ...(store.get(`area:${id}`, null) || a), name: name.trim().slice(0, 60) });
    render();
    drawFrames();
  }

  function deleteArea(id) {
    store.del(`area:${id}`);
    closeArea();
    toast("Drawing deleted.");
  }

  function locate() {
    if (!navigator.geolocation) return toast("This device can't share its location.");
    toast("Finding your location…", 8000);
    navigator.geolocation.getCurrentPosition((p) => {
      const ll = [p.coords.latitude, p.coords.longitude];
      if (meDot) map.removeLayer(meDot);
      meDot = L.circleMarker(ll, { radius: 8, color: "#fff", weight: 3, fillColor: "#2b6cb0", fillOpacity: 1 }).addTo(map);
      const id = frameId(ll[0], ll[1]);
      if (inRegion(id)) { map.setView(ll, 12); selectFrame(id); toast("You are in the outlined square."); }
      else { map.setView(ll, 11); toast("You're outside the area this map covers."); }
    }, () => toast("Couldn't get your location. Check that location is allowed for this site."),
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  // DEMO mode: scans finished in the browser are added to the index.
  function mergeDemoScans() {
    for (const k of store.keys("demo:")) {
      const sc = store.get(k, null);
      if (sc) addToIndex(sc);
    }
  }

  // DEMO mode: a made-up scan, so the whole flow can be tried without a server.
  function demoScan(j) {
    const area = isArea(j.frame) ? areaInfo(j.frame) : null;
    const b = placeBounds(j.frame), step = C.FRAME_DEG / 100;
    const rows = Math.round((b.n - b.s) / step), n = Math.round((b.e - b.w) / step);   // n = columns
    let seed = [...(j.frame + j.season)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const centre = n * (0.25 + rnd() * 0.5), width = 7 + rnd() * 8, cells = { 0: [], 1: [], 2: [], 3: [] };
    let codes = "";
    for (let r = 0; r < rows; r++) {
      const river = centre + 16 * Math.sin(r / 12);
      for (let c = 0; c < n; c++) {
        const v = Math.exp(-Math.abs(c - river) / width) + (rnd() - 0.5) * 0.25;
        let ch = v > 0.9 ? "3" : v > 0.6 ? "2" : v > 0.33 ? "1" : "0";
        if (area && !insidePolygon(b.n - (r + 0.5) * step, b.w + (c + 0.5) * step, area.polygon)) ch = "x";
        codes += ch;
        if (ch !== "x") cells[ch].push(r * n + c);
      }
    }
    const ha = 111.32 * Math.cos(((b.s + b.n) / 2) * Math.PI / 180) * 110.57 * step ** 2 * 100;
    const total = (cells[1].length + cells[2].length + cells[3].length) * ha;
    const plots = [];
    for (const [ch, name] of [["3", "thick"], ["2", "medium"], ["1", "thin"], ["0", "none"]]) {
      for (let k = 0; k < 7 && cells[ch].length; k++) {
        const i = cells[ch][Math.floor(rnd() * cells[ch].length)];
        plots.push({ id: `C${pad(plots.length + 1, 2)}`, class: name, kind: "check",
          lat: +(b.n - (Math.floor(i / n) + 0.5) * step).toFixed(5),
          lon: +(b.w + ((i % n) + 0.5) * step).toFixed(5) });
      }
    }
    return {
      demo: true, request_id: j.id, frame: j.frame, season: j.season, created: new Date().toISOString(),
      images: { sensor: "Sentinel-2 L2A", dry: [`${j.season}-01-08`, `${j.season}-03-26`],
        wet: [`${j.season}-04-10`, `${j.season}-08-28`], to: `${j.season}-08-28`, n_scenes: 12 },
      model: { id: "prosopis_s2_v1", trained_on: "Baringo, Eschen et al. 2021 labels (2016)" },
      applicability: 0.9, status: "scout", status_reasons: ["This region has not been checked on the ground yet."],
      cell_ha: ha, area_ha: { prosopis: total, low: total * 0.86, high: total * 1.14 },
      density_ha: { thick: cells[3].length * ha, medium: cells[2].length * ha, thin: cells[1].length * ha },
      grid: area ? { rows, cols: n, bounds: area.bounds, codes } : { n, codes }, plots,
      ...(area ? { area: { id: area.id, name: area.name, polygon: area.polygon, bounds: area.bounds,
                           area_ha: area.area_ha, box_ha: area.box_ha } } : {}),
    };
  }

  // DEMO mode: a made-up Landsat history (the years Baringo has images for), stored like real scans.
  function demoHistory(j) {
    const latest = state.index?.latest_season || new Date().getFullYear() - 1;
    const want = [1985, 1986, 1987, 1995];
    for (let y = 2000; y <= latest; y++) want.push(y);
    const years = [];
    for (const y of want) {
      const sc = demoScan({ id: j.id, frame: j.frame, season: y });
      sc.images.sensor = "Landsat C2 L2";
      sc.model = { id: "prosopis_ls_v1", trained_on: "Baringo, Eschen et al. 2021 labels (2002, 2009, 2016)" };
      sc.plots = [];
      store.set(`demo:${j.frame}:L${y}`, sc);
      addToIndex(sc);
      years.push({ season: y, status: sc.status, area_ha: sc.area_ha });
    }
    store.set(`demohistory:${j.frame}`, { demo: true, request_id: j.id, frame: j.frame, sensor: "Landsat C2 L2",
      created: new Date().toISOString(), years, skipped: { 1988: "No usable images", 1990: "No usable images" } });
  }

  // ------------------------------------------------------------------- 12. start
  async function start() {
    if (C.LOCKED) {
      await RizikiLock.ready(C.DATA_URL);       // asks for the password unless this device has the key
      const b = $("lockbtn");
      b.hidden = false;
      b.addEventListener("click", () => RizikiLock.forget());
    }
    initMap();
    wirePanel();
    setBanner();
    setNet(navigator.onLine ? "online" : "offline");
    if (C.LOGOUT_URL) { const a = $("logout"); a.href = C.LOGOUT_URL; a.hidden = false; }
    if (DEMO) mergeDemoScans();
    drawFrames();

    const want = readHash() || store.get("sel", null);
    if (want && placeBounds(want.frame)) selectFrame(want.frame, want.season, want.compare);
    else {
      if (want && isArea(want.frame)) pendingWant = want;
      render();
    }

    loadIndex();
    loadLidar();
    if (!VIEW) {
      flushOutbox();
      schedulePoll(3000);
      setInterval(() => { if (state.outbox.some((j) => !j.sent)) flushOutbox(); }, 30000);
      resumeHeightOnStart();
      if (state.vjob) driveHarvest();
      setInterval(() => { if (state.hjob?.phase === "offline" && navigator.onLine) driveHeight(); }, 30000);
    }

    window.addEventListener("online", () => { setNet("online"); flushOutbox(); loadIndex(); if (state.hjob?.phase === "offline") driveHeight(); if (state.vjob) driveHarvest(); });
    window.addEventListener("offline", () => { setNet("offline"); render(); });
    document.addEventListener("visibilitychange", () => { if (!document.hidden && state.outbox.length) pollOnce(); });
    window.addEventListener("hashchange", () => {
      const h = readHash();
      if (h) selectFrame(h.frame, h.season, h.compare);
    });

    try {
      // A new version of the page takes over in the background; say so, so nobody keeps using the old one.
      const had = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener("controllerchange", () => { if (had) { state.updated = true; setBanner(); } });
      navigator.serviceWorker.register("sw.js").catch(() => { /* still works online */ });
    } catch (e) { /* no service worker here */ }
  }

  // Exposed for testing in the browser console only.
  window.__riziki = { frameId, frameBounds, compareScans, heightSummary, state, get map() { return map; } };
  start();
})();
