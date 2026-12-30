// MAVLink hub: listens on UDP as the ONLY client of the ELRS Backpack, serves the dashboard,
// streams raw bytes to browsers, and caches map tiles so viewers need no internet.
// Receive-only toward the plane. Works on any recent Node. No npm install.
//
// Optional settings, as environment variables or lines in a hub.env file next to this file:
//   UDP_PORT (14550)   WEB_PORT (8080)   MAX_TILES (500 tiles per download; 0 = no limit)
//   DATA_DIR            - where cache/ and settings.json live (default: the per-user app folder,
//                         %APPDATA%\MAVLink Hub on Windows, ~/Library/Application Support/MAVLink Hub on a Mac)
//   TILE_STREET_URL / TILE_SAT_URL / TILE_TERRAIN_URL  - your own tile source, e.g. https://example.com/{z}/{x}/{y}.png
//   AIRSPACE (on)       - "off" stops the hub fetching airspace data (saved data and your own files still work)
//   AIRSPACE_MAX_FLOOR_FT (400) - hide airspace whose floor is above this height, to keep the map readable
const dgram = require('dgram'), http = require('http'), https = require('https'), fs = require('fs');
const os = require('os'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const { pipeline, Readable } = require('stream');
const fsp = fs.promises;

// KEY=VALUE lines from a settings file; real environment variables win over the file.
function applyEnvFile(file, env = process.env) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return env; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    if (!(m[1] in env)) env[m[1]] = m[2].replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2');
  }
  return env;
}
applyEnvFile(path.join(__dirname, 'hub.env'));
applyEnvFile(path.join(process.env.DATA_DIR || defaultDataDir(), 'hub.env'));   // or in the saved-data folder, which is where to put it for the Mac app (do not edit inside an app)

// Where saved maps and settings live when DATA_DIR is not set: the usual per-user app folder,
// so they outlive this checkout and survive reboots and updates.
function defaultDataDir() {
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'MAVLink Hub');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'MAVLink Hub');
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'mavlink-hub');
}
const UDP_PORT = +process.env.UDP_PORT || 14550;
const WEB_PORT = +process.env.WEB_PORT || 8080;
const MAX_TILES = (process.env.MAX_TILES || '').trim() === '' ? 500 : Math.max(0, Math.floor(+process.env.MAX_TILES) || 0); // 0 = unlimited
const DATA_DIR = process.env.DATA_DIR || defaultDataDir();
const CACHE = path.join(DATA_DIR, 'cache');
const { createPlanStore } = require('./plan-store.js');
const { createBackup } = require('./backup.js');
const B = require('./buildings.js');
const { createCloud } = require('./cloud-sync.js');
const plans = createPlanStore(path.join(DATA_DIR, 'plans'));
const cloud = createCloud({ dataDir: DATA_DIR, plans });

// Earlier versions kept cache/ and settings.json next to server.js. Move them once, so nothing is lost.
function migrateOldData(from = __dirname, to = DATA_DIR, log = console.log) {
  if (path.resolve(from) === path.resolve(to)) return false;
  let moved = false;
  for (const name of ['cache', 'settings.json']) {
    const src = path.join(from, name), dst = path.join(to, name);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    fs.mkdirSync(to, { recursive: true });
    try { fs.renameSync(src, dst); }
    catch (e) { fs.cpSync(src, dst, { recursive: true }); fs.rmSync(src, { recursive: true, force: true }); }
    moved = true;
  }
  if (moved) log(`Moved saved maps and settings from ${from} to ${to}`);
  return moved;
}
const PRECACHE_MAX_ZOOM = 17;   // finest level a bulk download may ask for
const TILE_MAX_ZOOM = 19;       // finest level the map views may request one tile at a time
const DOWNLOAD_TIMEOUT = 15000; // ms before an unanswered tile request is abandoned
const viewers = new Set();
const { createAirspace, LAYER_IDS: AIRSPACE_LAYERS } = require('./airspace.js');
const { createLauncherApi } = require('./launcher-api.js');
const { createUpdater } = require('./updater.js');
const VERSION = require('./package.json').version;
const backup = createBackup({ dataDir: DATA_DIR, version: VERSION });
const stats = { packets: 0, bytes: 0, last: 0 };   // what the radio side has sent us, for the launcher window
let launcher = null, startedAt = Date.now();
process.on('exit', () => { if (launcher) launcher.shutdown(); });   // never leave a test flight running behind a stopped hub

// Settings shared by every connected laptop (units + hidden tiles), saved in DATA_DIR.
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
let settings = { units: 'metric', hidden: [] };
// Written beside, then renamed, so a power cut cannot leave half a file where a good one was.
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    if (file !== SETTINGS_FILE) fs.writeFileSync(tmp, data);
    else { const h = fs.openSync(tmp, 'w'); try { fs.writeFileSync(h, data); fs.fsyncSync(h); } finally { fs.closeSync(h); } }   // tiles can be fetched again; settings cannot
    fs.renameSync(tmp, file);
  }
  catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* never made */ } throw e; }
}
const saveSettings = () => writeAtomic(SETTINGS_FILE, JSON.stringify(settings, null, 2));
function applySettings(o) {
  if (['metric', 'imperial'].includes(o?.units)) settings.units = o.units;
  if (Array.isArray(o?.hidden)) settings.hidden = o.hidden.filter((x) => typeof x === 'string' && x.length < 60).slice(0, 100);
}
function loadSettings() { try { settings = { units: 'metric', hidden: [], ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch (e) {} }
loadSettings();
// ---- Demo flight, run by the hub: every screen connected to this hub sees the same simulated flight ----
// It is the test-flight simulator (sim/inav-sim.js) feeding the same stream a real aircraft would. Real telemetry always wins:
// the demo refuses to start while an aircraft is sending, and stops the moment real data arrives.
let demo = null, realLast = 0;   // realLast: when an actual aircraft last sent something (the demo's own packets do not count)
const DEMO_PROFILE = ['full', 'fast'];
// The places the demo can fly over. `alt` is the height above home in metres (chosen from the real terrain so it clears the peaks).
const DEMO_PLACES = [
  { id: 'fairbanks', name: 'Fairbanks city', home: [64.8378, -147.7164], alt: 150, swing: 25, routeScale: 2 },
  { id: 'anchorage', name: 'Anchorage city', home: [61.2181, -149.9003], alt: 180, swing: 25, routeScale: 2 },
  { id: 'mountains', name: 'Over the Chugach mountains', home: [61.0900, -149.6450], alt: 900, swing: 40, routeScale: 3 },
  { id: 'seward', name: 'Seward and Resurrection Bay', home: [60.1042, -149.4422], alt: 1150, swing: 40, routeScale: 3 },
  { id: 'denali', name: 'Denali (Alaska Range)', home: [63.0695, -151.0074], alt: 700, swing: 40, routeScale: 3 },
];
const demoPlace = (id) => DEMO_PLACES.find((p) => p.id === id) || null;
const demoInfo = () => ({ running: !!demo, place: demo ? { id: demo.place.id, name: demo.place.name } : null });
const demoEvent = () => `event: demo\ndata: ${JSON.stringify(demoInfo())}\n\n`;
function startDemo(placeId) {
  const place = demoPlace(placeId || DEMO_PLACES[0].id);
  if (!place) return { error: 'Unknown demo place' };
  if (demo && demo.place.id === place.id) return { ok: true, running: true };
  if (demo) { clearInterval(demo.timer); demo = null; }   // a different place: restart there
  if (realLast && Date.now() - realLast < 5000) return { error: 'An aircraft is sending telemetry right now, so the demo was not started.' };
  const { createSim } = require('./sim/inav-sim.js'), sim = createSim(DEMO_PROFILE, { seed: 1, home: place.home, alt: place.alt, swing: place.swing, routeScale: place.routeScale, airborne: true }), t0 = Date.now();
  const timer = setInterval(() => {
    for (const d of sim.advance((Date.now() - t0) / 1000)) { stats.packets++; stats.bytes += d.buf.length; stats.last = Date.now(); demo.fed = true; broadcastData('data: ' + d.buf.toString('base64') + '\n\n'); }
  }, 50);
  demo = { sim, timer, fed: false, place };
  broadcast(demoEvent());
  return { ok: true, running: true };
}
function stopDemo() { if (!demo) return; clearInterval(demo.timer); demo = null; broadcast(demoEvent()); }
process.on('exit', () => { if (demo) clearInterval(demo.timer); });
// The units every screen on this hub shows. Set from the launcher window (or by any screen's Units button); saved and sent to all screens.
function setUnits(u) {
  if (!['metric', 'imperial'].includes(u)) return false;
  settings.units = u;
  try { saveSettings(); } catch (e) { /* kept for this session */ }
  broadcast(settingsEvent());
  return true;
}
const settingsEvent = () => `event: settings\ndata: ${JSON.stringify(settings)}\n\n`;

// Send one SSE chunk to every dashboard. A viewer that has stopped reading (sleeping laptop,
// dead Wi-Fi) is dropped once a megabyte piles up; its browser reconnects on its own.
// Settings, demo and keep-alive events: always delivered (a viewer that has fallen a megabyte behind is dropped, and reconnects).
function broadcast(line) {
  for (const v of viewers) {
    if (v.writableLength > 1e6) { viewers.delete(v); v.destroy(); continue; }
    v.write(line);
  }
}
// Telemetry: what matters is the newest reading, so a viewer on a slow link (weak Wi-Fi) that has 64 KB still waiting is skipped for this
// packet instead of queueing it. Without that its screen falls further and further behind; with it, it just updates less often.
function broadcastData(line) {
  for (const v of viewers) {
    if (v.writableLength > 65536) continue;
    v.write(line);
  }
}
// Static files: compressed once and kept in memory, with an ETag so a reload costs a 304. (Phones on weak Wi-Fi feel this most.)
const staticCache = new Map();
function sendStatic(req, res, file, type, cache) {
  let st; try { st = fs.statSync(file); if (!st.isFile()) throw new Error('not a file'); } catch (e) { res.writeHead(404).end('Not found'); return; }
  let e = staticCache.get(file);
  if (!e || e.mtime !== st.mtimeMs) {
    const raw = fs.readFileSync(file);
    e = { mtime: st.mtimeMs, raw, gz: /^text\/|javascript|svg/.test(type) && raw.length > 1024 ? zlib.gzipSync(raw, { level: 9 }) : null, etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"' };
    staticCache.set(file, e);
  }
  const h = { 'Content-Type': type, 'Cache-Control': cache, ETag: e.etag, Vary: 'Accept-Encoding' };
  if (req.headers['if-none-match'] === e.etag) { res.writeHead(304, h).end(); return; }
  const gz = e.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || ''), body = gz ? e.gz : e.raw;
  if (gz) h['Content-Encoding'] = 'gzip';
  h['Content-Length'] = body.length;
  res.writeHead(200, h); res.end(body);
}

const fill = (tpl, z, x, y) => tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y);
const TILES = {
  street: { tpl: process.env.TILE_STREET_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', type: 'image/png' },
  sat: { tpl: process.env.TILE_SAT_URL || 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', type: 'image/jpeg' },
  // Elevation for the 3D view: free AWS Open Data "Terrain Tiles" (Terrarium PNG, height = R*256 + G + B/256 - 32768 m).
  // Built from USGS 3DEP (about 10 m in the US, including Alaska), SRTM and other public datasets. No key needed.
  terrain: { tpl: process.env.TILE_TERRAIN_URL || 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png', type: 'image/png' },
};
const isLayer = (l) => Object.prototype.hasOwnProperty.call(TILES, l);
const tileUrl = (l, z, x, y) => fill(TILES[l].tpl, z, x, y);
const tileFile = (l, z, x, y) => path.join(CACHE, 'tiles', l, String(z), String(x), String(y));

// Download once from the internet and save to disk (no-op if already cached).
function download(url, hops = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('http:') ? http : https;
    const req = lib.get(url, { headers: { 'User-Agent': 'MAVLinkHub/1.0 (personal telemetry dashboard)' }, timeout: DOWNLOAD_TIMEOUT }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hops < 3) {
        r.resume(); return resolve(download(new URL(r.headers.location, url).href, hops + 1));
      }
      if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
      const chunks = []; r.on('data', (c) => chunks.push(c));
      r.on('end', () => (r.complete ? resolve(Buffer.concat(chunks)) : reject(new Error('connection lost'))));
      r.on('error', reject); r.on('aborted', () => reject(new Error('connection lost')));
    });
    req.on('timeout', () => req.destroy(new Error('timed out after ' + DOWNLOAD_TIMEOUT / 1000 + ' s')));
    req.on('error', reject);
  });
}
let warned = 0, offlineAt = 0; // when the internet last failed to answer at all
const fetching = new Map();   // one download per tile, however many screens ask for it at once
async function ensure(file, url) {
  if (fs.existsSync(file)) return;
  let p = fetching.get(file);
  if (!p) {
    p = (async () => {
      let buf;
      try { buf = await download(url); if (!buf.length) throw new Error('empty reply'); }
      catch (e) { if (!/^HTTP /.test(e.message)) offlineAt = Date.now(); if (warned++ < 3) console.log('Map tile download failed (is this computer online?):', e.message); throw e; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeAtomic(file, buf);
    })();
    fetching.set(file, p);
    p.then(() => fetching.delete(file), () => fetching.delete(file));
  }
  return p;
}
// Send a file, closing it again if the browser goes away part-way.
function sendFile(res, file, headers) {
  const stream = fs.createReadStream(file);
  stream.once('open', () => { res.writeHead(200, headers); pipeline(stream, res, () => {}); });
  stream.once('error', () => { if (!res.headersSent) res.writeHead(404); res.end(); });
}
async function serveTile(l, z, x, y, res, savedOnly) {
  try {
    const n = 2 ** +z;
    if (+x >= n || +y >= n) throw new Error('no such tile');
    const f = tileFile(l, z, x, y);
    // Only what is on disk, when that is all that was asked for, or while there is no internet: waiting on each missing
    // tile in turn would hold up the saved ones behind it.
    if ((savedOnly || Date.now() - offlineAt < 15000) && !fs.existsSync(f)) return res.writeHead(404).end();
    await ensure(f, tileUrl(l, z, x, y));
    sendFile(res, f, { 'Content-Type': TILES[l].type, 'Cache-Control': 'public, max-age=86400' });
  } catch (e) { res.writeHead(404).end(); }
}

// ---- Tile math, download planning, and what is already on disk ----
function ranges(b, z0, z1) {
  const out = [];
  for (let z = z0; z <= z1; z++) {
    const n = 2 ** z, X = (lo) => Math.floor((lo + 180) / 360 * n);
    const Y = (la) => { const r = la * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n); };
    out.push({ z, x0: Math.max(0, X(b.w)), x1: Math.min(n - 1, X(b.e)), y0: Math.max(0, Y(b.n)), y1: Math.min(n - 1, Y(b.s)) });
  }
  return out;
}
const countOf = (rs) => rs.reduce((a, r) => a + Math.max(0, r.x1 - r.x0 + 1) * Math.max(0, r.y1 - r.y0 + 1), 0);
function* tilesOf(rs) { for (const r of rs) for (let x = r.x0; x <= r.x1; x++) for (let y = r.y0; y <= r.y1; y++) yield [r.z, x, y]; }
const listOf = (rs) => [...tilesOf(rs)];
async function missingOf(layer, rs) {
  const list = listOf(rs); let missing = 0;
  for (let i = 0; i < list.length; i += 64) {
    const found = await Promise.all(list.slice(i, i + 64).map(([z, x, y]) => fsp.access(tileFile(layer, z, x, y)).then(() => true, () => false)));
    missing += found.filter((x) => !x).length;
  }
  return missing;
}
function parsePlan(qs) {
  const q = new URLSearchParams(qs), l = q.get('layer');
  const num = (k) => (q.get(k) || '').trim() === '' ? NaN : +q.get(k);   // a missing field is an error, not 0
  const a = { w: num('w'), e: num('e'), s: num('s'), n: num('n') };
  const z0 = Math.max(0, Math.floor(num('z0'))), z1 = Math.min(PRECACHE_MAX_ZOOM, Math.floor(num('z1')));
  if (!isLayer(l) || Object.values(a).some(isNaN) || isNaN(z0) || isNaN(z1) || z0 > z1) return { error: 'Bad request' };
  const b = { w: Math.min(a.w, a.e), e: Math.max(a.w, a.e), s: Math.max(-85, Math.min(a.s, a.n)), n: Math.min(85, Math.max(a.s, a.n)) };
  return { l, rs: ranges(b, z0, z1), b };
}
// These walk the saved tiles without blocking: with a big offline area that takes seconds, and telemetry must keep flowing.
const ls = (d) => { try { return fs.readdirSync(d); } catch (e) { return []; } };
const lsa = (d) => fsp.readdir(d).catch(() => []);
const isTile = (name) => /^\d+$/.test(name);
async function summary(l) {
  const zooms = {}; let tiles = 0, bytes = 0; const base = path.join(CACHE, 'tiles', l);
  for (const z of await lsa(base)) {
    let n = 0, b = 0;
    for (const x of await lsa(path.join(base, z))) {
      const names = (await lsa(path.join(base, z, x))).filter(isTile);
      for (let i = 0; i < names.length; i += 64) {
        const sizes = await Promise.all(names.slice(i, i + 64).map((y) => fsp.stat(path.join(base, z, x, y)).then((s) => s.size, () => null)));
        for (const s of sizes) if (s != null) { n++; b += s; }
      }
    }
    if (n) { zooms[z] = { tiles: n, bytes: b }; tiles += n; bytes += b; }
  }
  return { layer: l, zooms, avg: tiles ? Math.round(bytes / tiles) : 0, dir: CACHE };
}
// Which squares of a block are saved for every zoom from z0 to z1. The block is n by n squares of zoom level cz, its
// corner at (x0, y0). Returns n*n characters, row by row: '1' only where no tile is missing.
async function savedSquares(l, z0, z1, cz, x0, y0, n) {
  const ok = new Uint8Array(n * n).fill(1);
  for (let z = z0; z <= z1; z++) {
    const zdir = path.join(CACHE, 'tiles', l, String(z));
    if (z <= cz) { // one tile covers the whole of a square, and maybe its neighbours
      const s = cz - z, columns = new Map();
      for (let i = 0; i < n; i++) {
        const x = (x0 + i) >> s;
        if (!columns.has(x)) columns.set(x, new Set(await lsa(path.join(zdir, String(x)))));
        for (let j = 0; j < n; j++) if (!columns.get(x).has(String((y0 + j) >> s))) ok[j * n + i] = 0;
      }
    } else { // many tiles to a square: count them, looking only at the folders that are there
      const s = z - cz, have = new Int32Array(n * n);
      for (const name of await lsa(zdir)) {
        const i = (+name >> s) - x0;
        if (!isTile(name) || i < 0 || i >= n) continue;
        for (const y of await lsa(path.join(zdir, name))) { const j = (+y >> s) - y0; if (isTile(y) && j >= 0 && j < n) have[j * n + i]++; }
      }
      for (let k = 0; k < n * n; k++) if (have[k] < 4 ** s) ok[k] = 0;
    }
  }
  return ok.join('');
}

// Delete the saved tiles inside a set of ranges (the same shape parsePlan produces), walking only
// what is on disk so a huge area costs no more than its saved tiles. Returns how many were removed.
function clearArea(l, rs) {
  let n = 0;
  for (const r of rs) {
    const zdir = path.join(CACHE, 'tiles', l, String(r.z));
    for (const x of ls(zdir)) {
      if (+x < r.x0 || +x > r.x1 || isNaN(+x)) continue;
      const xdir = path.join(zdir, x);
      for (const y of ls(xdir)) {
        if (+y < r.y0 || +y > r.y1 || isNaN(+y)) continue;
        try { fs.unlinkSync(path.join(xdir, y)); n++; } catch (e) {}
      }
      try { fs.rmdirSync(xdir); } catch (e) {}
    }
    try { fs.rmdirSync(zdir); } catch (e) {}
  }
  return n;
}

const EXTRA_MAX = MAX_TILES ? 1000 : 0;   // the most terrain tiles a download may add (0 = no limit)
// What else a download should save for the same area: elevation (zoom 9-12, for the 3D view) and airspace. `extras=terrain,airspace`.
function extrasOf(p, qs) {
  const want = new Set((new URLSearchParams(qs).get('extras') || '').split(',').map((x) => x.trim()));
  const blds = want.has('buildings') && buildings.enabled && B.count(p.b) <= BUILDINGS_MAX ? B.tilesFor(p.b) : null;   // too big an area: the rest is still saved
  return { buildings: blds, terrain: want.has('terrain') && p.l !== 'terrain' ? ranges(p.b, 9, 12) : null, airspace: want.has('airspace') && (process.env.AIRSPACE || 'on').toLowerCase() !== 'off' };
}
let job = { done: 0, total: 0, running: false, failed: 0, cancel: false, phase: '' };
const json = (res, o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BUILDINGS_MAX = 150;   // the most building tiles (about 1 km square each) an offline download adds
const buildings = B.createBuildings({ dir: path.join(CACHE, 'tiles', 'buildings', String(B.ZOOM)), url: process.env.BUILDINGS_URL || 'https://overpass-api.de/api/interpreter',
  download: (u) => download(u), write: (f, d) => writeAtomic(f, d) });
const AIRSPACE_DIR = path.join(DATA_DIR, 'airspace');
const airspace = createAirspace({
  dir: AIRSPACE_DIR,
  fetchJSON: (u) => download(u).then((b) => JSON.parse(b.toString('utf8'))),
  remote: (process.env.AIRSPACE || 'on').toLowerCase() !== 'off',
  maxFloorFt: process.env.AIRSPACE_MAX_FLOOR_FT === undefined ? 400 : Math.max(0, +process.env.AIRSPACE_MAX_FLOOR_FT || 0),
  ...(process.env.AIRSPACE_FAA_URL ? { faaBase: process.env.AIRSPACE_FAA_URL } : {}),
  ...(process.env.AIRSPACE_TFR_URL ? { tfrBase: process.env.AIRSPACE_TFR_URL } : {}),
});

// Anything that changes what the hub has saved must not be reachable from some other website open in the same browser.
function crossSite(req) {
  const origin = req.headers.origin, site = req.headers['sec-fetch-site'];
  return (!!origin && origin !== 'http://' + req.headers.host) || site === 'cross-site';
}
const CHANGES = new Set(['/precache', '/precache/cancel', '/cache/clear']);

function handle(req, res) {
  try { route(req, res); }
  catch (e) {
    console.error('Request failed:', req.url, (e && e.stack) || e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}

function route(req, res) {
  let m;
  const [url, qs = ''] = req.url.split('?');
  if (url.startsWith('/launcher') && launcher && launcher.handle(req, res, url, qs)) return;
  if (req.method === 'POST' && (CHANGES.has(url) || url === '/settings') && crossSite(req)) { res.writeHead(403).end('Forbidden'); return; }
  if ((url === '/precache' || url === '/precache/cancel') && req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end('Use POST'); return; }
  if (url === '/backup/info' && req.method === 'GET') {
    backup.info().then((r) => json(res, r), (e) => json(res, { error: e.message }));
    return;
  }
  if (url === '/backup' && req.method === 'GET') {
    const day = new Date().toISOString().slice(0, 10);
    res.writeHead(200, { 'Content-Type': 'application/x-tar', 'Content-Disposition': `attachment; filename="mavlink-hub-backup-${day}.tar"`, 'Cache-Control': 'no-store' });
    pipeline(Readable.from(backup.chunks()), res, (e) => { if (e && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('Backup failed:', e.message); });
    return;
  }
  if (url === '/backup/restore' && req.method === 'POST') {
    const reply = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers['x-hub'] !== '1' || crossSite(req)) return reply(403, { error: 'Forbidden' });
    if (job.running) { req.resume(); return reply(409, { error: 'Wait for the running map download to finish, then restore' }); }
    if (backup.busy()) { req.resume(); return reply(409, { error: 'A restore is already running' }); }
    req.setTimeout(120000, () => req.destroy());   // an upload that stops dead must not hold the restore forever
    backup.restore(req).then((r) => {
      if (r.settings) { applySettings(r.settings); saveSettings(); broadcast(settingsEvent()); }
      broadcast('event: plans\ndata: {}\n\n');
      reply(200, { ok: true, added: r.added, kept: r.kept, skipped: r.skipped });
    }).catch((e) => { if (!res.destroyed) reply(400, { error: e.message }); });
    return;
  }
  if ((m = url.match(/^\/(?:assets\/)?(icon\.png|hub\.ico)$/)) || url === '/favicon.ico') {
    const name = m ? m[1] : 'icon.png', f = path.join(__dirname, 'assets', name);
    if (!fs.existsSync(f)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': name.endsWith('.ico') ? 'image/x-icon' : 'image/png', 'Cache-Control': 'public, max-age=86400' });
    pipeline(fs.createReadStream(f), res, () => {}); return;
  }
  if (url === '/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    res.write(settingsEvent());
    res.write(demoEvent());
    viewers.add(res);
    res.on('close', () => viewers.delete(res));
  } else if ((m = url.match(/^\/tiles\/buildings\/14\/(\d{1,5})\/(\d{1,5})$/))) {
    if (+m[1] >= 2 ** B.ZOOM || +m[2] >= 2 ** B.ZOOM) return res.writeHead(404).end();
    buildings.get(+m[1], +m[2]).then((f) => sendFile(res, f, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' }),
      () => res.writeHead(buildings.enabled ? 503 : 404).end());
  } else if ((m = url.match(/^\/tiles\/(street|sat|terrain)\/(\d+)\/(\d+)\/(\d+)$/))) {
    if (+m[2] > TILE_MAX_ZOOM) return res.writeHead(404).end();
    serveTile(m[1], m[2], m[3], m[4], res, new URLSearchParams(qs).has('saved'));
  } else if ((m = url.match(/^\/vendor\/(leaflet\.js|leaflet\.css|qrcode\.js|images\/[\w.-]+)$/))) {
    const f = path.join(__dirname, 'vendor', m[1]);
    const types = { js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml' };
    sendStatic(req, res, f, types[f.split('.').pop()] || 'application/octet-stream', 'public, max-age=86400');
  } else if (url === '/demo' || url === '/demo/start' || url === '/demo/stop') {
    // Open to every screen on this hub, but a page on some other website must not be able to start it: a custom header and a
    // same-origin check (a cross-origin page cannot send that header without a pre-flight the hub never approves).
    if (url !== '/demo') {
      const host = req.headers.host, origin = req.headers.origin;
      if (req.method !== 'POST' || req.headers['x-hub'] !== '1' || (origin && origin !== 'http://' + host)) { res.writeHead(403).end('Forbidden'); return; }
      if (url === '/demo/start') {
        const r = startDemo(new URLSearchParams(qs).get('place'));
        if (r.error) { res.writeHead(r.error === 'Unknown demo place' ? 400 : 409, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(r)); }
      } else stopDemo();
    }
    json(res, { ...demoInfo(), places: DEMO_PLACES.map((p) => ({ id: p.id, name: p.name })) });
  } else if (url === '/precache/plan') {
    const p = parsePlan(qs);
    if (p.error) return json(res, { error: p.error });
    const total = countOf(p.rs), ex = extrasOf(p, qs);
    (async () => {
      const out = { total, missing: total <= 5000 ? await missingOf(p.l, p.rs) : null, limit: MAX_TILES };
      if (ex.terrain) out.terrain = { total: countOf(ex.terrain), missing: countOf(ex.terrain) <= 5000 ? await missingOf('terrain', ex.terrain) : null, limit: EXTRA_MAX };
      if (ex.airspace) out.airspace = airspace.plan(p.b);
      if (ex.buildings) out.buildings = { total: ex.buildings.length, missing: ex.buildings.filter(([x, y]) => !buildings.has(x, y)).length };
      json(res, out);
    })().catch(() => json(res, { error: 'Could not read the saved tiles' }));
  } else if (url === '/precache') {
    const p = parsePlan(qs);
    if (p.error) return json(res, { error: p.error });
    if (job.running) return json(res, { error: 'A map download is already running' });
    if (backup.busy()) return json(res, { error: 'Wait for the restore to finish first' });
    const total = countOf(p.rs);
    if (MAX_TILES && total > MAX_TILES) return json(res, { error: `That is ${total} tiles; the limit is ${MAX_TILES} per download (set MAX_TILES to change it). Shrink the area or lower the detail.` });
    const ex = extrasOf(p, qs), tcount = ex.terrain ? countOf(ex.terrain) : 0, apl = ex.airspace ? airspace.plan(p.b) : null;
    if (EXTRA_MAX && tcount > EXTRA_MAX) return json(res, { error: `The terrain for that area is ${tcount} tiles; the limit is ${EXTRA_MAX}. Shrink the area.` });
    if (apl && apl.tooBig) return json(res, { error: 'That area is too big to save its airspace too. Shrink the area.' });
    job = { done: 0, total: total + tcount + (apl ? apl.missing : 0) + (ex.buildings ? ex.buildings.length : 0), running: true, failed: 0, cancel: false, phase: 'Map tiles' };
    (async () => {
      const run = async (layer, items, phase) => {
        job.phase = phase;
        for (const [z, x, y] of items) {
          if (job.cancel) return;
          const f = tileFile(layer, z, x, y), had = fs.existsSync(f);
          try { await ensure(f, tileUrl(layer, z, x, y)); } catch (e) { job.failed++; }
          job.done++;
          if (!had) await sleep(layer === 'terrain' ? 30 : 120);   // be polite to the tile server
        }
      };
      try {
        await run(p.l, tilesOf(p.rs), p.l === 'terrain' ? 'Terrain' : 'Map tiles');
        if (tcount) await run('terrain', tilesOf(ex.terrain), 'Terrain');
        if (ex.buildings && !job.cancel) {
          job.phase = 'Buildings';
          for (const [x, y] of ex.buildings) {
            if (job.cancel) break;
            try { await buildings.get(x, y); } catch (e) { job.failed++; }
            job.done++;
          }
        }
        if (apl && !job.cancel) {
          job.phase = 'Airspace';
          const r = await airspace.prefetch(p.b, { step: (ok) => { job.done++; if (!ok) job.failed++; }, cancelled: () => job.cancel });
          if (r.skipped) job.total = Math.max(job.done, job.total - apl.missing);
        }
      } catch (e) { console.error('Download failed:', e.message); }
      job.running = false;
    })();
    json(res, { total: job.total });
  } else if (url === '/precache/cancel') {
    job.cancel = true; json(res, { ok: true });
  } else if (url === '/precache/status') {
    json(res, job);
  } else if (url === '/cache/summary') {
    const l = new URLSearchParams(qs).get('layer');
    if (!isLayer(l)) return json(res, { error: 'Bad layer' });
    summary(l).then((s) => json(res, s), () => json(res, { error: 'Could not read the saved tiles' }));
  } else if (url === '/cache/zooms') { // which levels of each map have anything saved, without counting it all
    Promise.all(['street', 'sat'].map((l) => lsa(path.join(CACHE, 'tiles', l)).then((names) => names.filter(isTile).map(Number)))).then(([street, sat]) => json(res, { street, sat }));
  } else if (url === '/cache/coverage') {
    const q = new URLSearchParams(qs), l = q.get('layer'), [z0, z1, cz, x, y, n] = ['z0', 'z1', 'cz', 'x', 'y', 'n'].map((k) => Number(q.get(k) ?? NaN));
    if (!isLayer(l) || ![z0, z1, cz, x, y, n].every((v) => Number.isInteger(v) && v >= 0) || z0 > z1 || z1 > TILE_MAX_ZOOM || cz > TILE_MAX_ZOOM
      || n < 1 || n > 16 || x + n > 2 ** cz || y + n > 2 ** cz) return json(res, { error: 'Bad request' });
    savedSquares(l, z0, z1, cz, x, y, n).then((saved) => json(res, { saved }), () => json(res, { error: 'Could not read the saved tiles' }));
  } else if (url === '/cache/clear' && req.method === 'POST') {
    // With only ?layer= this removes the whole layer; with the same w/s/e/n/z0/z1 as a download
    // plan it removes just that area at those zooms.
    const q = new URLSearchParams(qs), l = q.get('layer');
    if (!isLayer(l)) return json(res, { error: 'Bad layer' });
    if (backup.busy()) return json(res, { error: 'Wait for the restore to finish first' });
    if (job.running) return json(res, { error: 'Wait for the running download to finish first' });
    if (!q.has('w')) { fsp.rm(path.join(CACHE, 'tiles', l), { recursive: true, force: true }).then(() => json(res, { ok: true }), (e) => json(res, { error: e.message })); return; }
    const p = parsePlan(qs);
    if (p.error) return json(res, { error: p.error });
    json(res, { ok: true, deleted: clearArea(p.l, p.rs) });
  } else if (url === '/airspace') {
    const q = new URLSearchParams(qs), g = (k) => { const v = q.get(k); return v == null || v.trim() === '' ? NaN : +v; };
    const box = { w: g('w'), s: g('s'), e: g('e'), n: g('n') }, ids = (q.get('layers') || '').split(',').filter((x) => AIRSPACE_LAYERS.includes(x));
    if (!ids.length || Object.values(box).some((v) => !isFinite(v)) || box.e < box.w || box.n < box.s || box.w < -180 || box.e > 180 || box.s < -90 || box.n > 90) return json(res, { error: 'Bad request' });
    airspace.query(ids, box).then((r) => json(res, r)).catch((e) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
  } else if (url === '/info') {
    json(res, { urls: addresses(req.socket.localPort), airspaceDir: AIRSPACE_DIR });
  } else if (url === '/settings' && req.method === 'GET') {
    json(res, settings);
  } else if (url === '/settings' && req.method === 'POST') {
    let body = '', over = false;
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
      if (body.length > 20000 && !over) { over = true; res.writeHead(413, { Connection: 'close' }).end('Too large'); req.destroy(); }
    });
    req.on('end', () => {
      if (over) return;
      try {
        const o = JSON.parse(body);
        if (!o || typeof o !== 'object') throw new Error('not an object');
        applySettings(o);
        saveSettings();
        broadcast(settingsEvent());
        json(res, settings);
      } catch (e) { res.writeHead(400).end('Bad JSON'); }
    });
  } else if (url === '/cloud' && req.method === 'GET') {
    // ?refresh asks the cloud again; without it this answers at once from what was last seen
    if (new URLSearchParams(qs).has('refresh')) cloud.refresh().then((v) => json(res, v)); else json(res, cloud.view());
  } else if (url === '/cloud/login' && req.method === 'GET') {
    // the site sends the browser back to the address it used to reach this hub
    const host = String(req.headers.host || ''), to = /^[\w.\-\[\]:]{1,200}$/.test(host) && cloud.start('http://' + host + '/cloud/return');
    if (!to) return res.writeHead(404).end('Not found');
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }).end();
  } else if (url === '/cloud/return' && req.method === 'GET') {
    const q = new URLSearchParams(qs);
    cloud.finish(String(q.get('state')), String(q.get('code'))).then((r) => {
      if (r.ok) { broadcast('event: plans\ndata: {}\n\n'); res.writeHead(303, { Location: '/#plan', 'Cache-Control': 'no-store' }); return res.end(); }
      const text = r.error.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Log in</title><p style="font:16px system-ui">${text}</p><p style="font:16px system-ui"><a href="/#plan">Back to the hub</a></p>`);
    }).catch((e) => { res.writeHead(500).end(e.message); });
  } else if (url === '/cloud/logout' && req.method === 'POST') {
    const origin = req.headers.origin;
    if (req.headers['x-hub'] !== '1' || (origin && origin !== 'http://' + req.headers.host)) return res.writeHead(403).end('Refused');
    cloud.logout(); broadcast('event: plans\ndata: {}\n\n'); json(res, cloud.view());
  } else if (url === '/cloud/get' && req.method === 'POST') {
    if (req.headers['x-hub'] !== '1') return res.writeHead(403).end('Refused');
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1000) req.destroy(); });
    req.on('end', () => {
      let o; try { o = JSON.parse(body); } catch (e) { return res.writeHead(400).end('Bad request'); }
      cloud.download(String(o?.id), o?.overwrite === true).then((r) => {
        if (r.status === 200) broadcast('event: plans\ndata: {}\n\n');
        res.writeHead(r.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(r.body));
      }).catch((e) => { res.writeHead(500).end(e.message); });
    });
  } else if (url === '/plans' && req.method === 'GET') {
    const id = new URLSearchParams(qs).get('id');
    if (id === null) return json(res, { dir: plans.dir, plans: plans.list(), trash: plans.binned() });
    const r = plans.get(id);
    res.writeHead(r.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(r.body));
  } else if ((url === '/plans' || url === '/plans/delete' || url === '/plans/restore') && req.method === 'POST') {
    // Same guard as the demo: a page on some other website must not be able to write or delete plans.
    const origin = req.headers.origin;
    if (req.headers['x-hub'] !== '1' || (origin && origin !== 'http://' + req.headers.host)) { res.writeHead(403).end('Forbidden'); return; }
    let body = '', over = false;
    req.setEncoding('utf8');   // or a letter split between two packets arrives as nonsense
    req.on('data', (c) => {
      body += c;
      if (body.length > 50000 && !over) { over = true; res.writeHead(413, { Connection: 'close' }).end('Too large'); req.destroy(); }
    });
    req.on('end', () => {
      if (over) return;
      let o; try { o = JSON.parse(body); } catch (e) { res.writeHead(400).end('Bad JSON'); return; }
      const r = url === '/plans' ? plans.save(o) : url === '/plans/restore' ? plans.restore(String(o?.key)) : plans.remove(String(o?.id), o?.renamed === true);
      if (r.status === 200) broadcast('event: plans\ndata: {}\n\n');
      res.writeHead(r.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r.body));
    });
  } else if (url === '/plan-core.js') {
    sendStatic(req, res, path.join(__dirname, 'plan-core.js'), 'text/javascript; charset=utf-8', 'no-cache');
  } else if (url === '/plan.js') {
    sendStatic(req, res, path.join(__dirname, 'plan.js'), 'text/javascript; charset=utf-8', 'no-cache');
  } else if (url === '/' || url === '/index.html') {
    sendStatic(req, res, path.join(__dirname, 'index.html'), 'text/html; charset=utf-8', 'no-cache');
  } else {
    res.writeHead(404).end('Not found');
  }
}

// Addresses a phone on the same network can use; private ranges first.
// The addresses other devices can try, best first. A PC often has virtual adapters (Hyper-V, WSL, VirtualBox, Docker, VPNs) whose
// addresses no phone can reach, so those go last: the first one is what the QR code and "Open on phone" use.
const VIRTUAL_ADAPTER = /vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|veth|^br-|virbr|bridge|tailscale|zerotier|hamachi|bluetooth|teredo|isatap|npcap|loopback|vpn|tap-|tun|utun|awdl|llw/i;
function addresses(port) {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces()))
    for (const a of list || []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) {
      const lan = /^(192\.168\.|10\.)/.test(a.address), p172 = /^172\.(1[6-9]|2\d|3[01])\./.test(a.address), linkLocal = /^169\.254\./.test(a.address);
      found.push({ url: `http://${a.address}:${port}`, score: (linkLocal ? 8 : 0) + (VIRTUAL_ADAPTER.test(name) ? 4 : 0) + (lan || p172 ? 0 : 2) + (p172 ? 1 : 0) });
    }
  return found.sort((a, b) => a.score - b.score).map((f) => f.url);   // a stable sort: equals keep the system's order
}

// Bind the UDP listener and the web server. Resolves with both plus a close() for tests.
// migrate: move cache/ and settings.json from beside server.js into DATA_DIR. Only when DATA_DIR is
// the default, i.e. the upgrade case; a DATA_DIR someone set on purpose is left exactly as it is.
function start({ udpPort = UDP_PORT, webPort = WEB_PORT, host = '0.0.0.0', migrate = !process.env.DATA_DIR, launcherDeps = {} } = {}) {
  if (migrate) { try { if (migrateOldData()) loadSettings(); } catch (e) { console.error('Could not move old saved maps:', e.message); } }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  return new Promise((resolve, reject) => {
    const udp = dgram.createSocket('udp4');   // not shared: a second hub on the same port must fail loudly, not steal the telemetry
    const web = http.createServer(handle);
    web.requestTimeout = 0;   // restoring a large backup over Wi-Fi takes longer than Node's five-minute default (headers are still timed)
    web.on('connection', (s) => s.setNoDelay(true));   // send each telemetry line at once instead of waiting to batch it (Nagle)
    udp.on('message', (msg) => { realLast = Date.now(); if (demo) stopDemo(); stats.packets++; stats.bytes += msg.length; stats.last = Date.now(); broadcastData(`data: ${msg.toString('base64')}\n\n`); });
    udp.once('error', reject);
    web.once('error', reject);
    udp.bind(udpPort, () => web.listen(webPort, host, () => {
      udp.on('error', (e) => console.error('UDP error:', e.message));
      web.on('error', (e) => console.error('Web error:', e.message));
      startedAt = Date.now(); stats.packets = 0; stats.bytes = 0; stats.last = 0;
      const { PROFILES, DESCRIBE } = require('./sim/inav-sim.js');
      launcher = createLauncherApi({
        dir: DATA_DIR, page: path.join(__dirname, 'launcher.html'),
        profiles: Object.keys(PROFILES).map((name) => ({ name, description: DESCRIBE[name] || '' })),
        updater: (h) => createUpdater({ ...h, version: VERSION, dataDir: DATA_DIR, serverDir: __dirname, ...(process.env.UPDATE_API ? { apiUrl: process.env.UPDATE_API, allowHttp: true } : {}), ...(launcherDeps.updater || {}) }),
        info: (port) => ({ version: VERSION, startedAt, webPort: port, udpPort: udp.address().port, urls: addresses(port), viewers: viewers.size, stats,
          dataDir: DATA_DIR, airspaceDir: AIRSPACE_DIR, logFile: process.env.HUB_LOG || null, units: settings.units }),
        setUnits, cloud,
        ...(launcherDeps.hotspot ? { hotspot: launcherDeps.hotspot } : {}),
        ...(launcherDeps.firewall !== undefined ? { firewall: launcherDeps.firewall } : {}),
        quit: () => { if (launcherDeps.onQuit) launcherDeps.onQuit(); else { launcher.shutdown(); process.exit(0); } },
        ...(launcherDeps.open ? { open: launcherDeps.open } : {}), ...(launcherDeps.spawnSim ? { spawnSim: launcherDeps.spawnSim } : {}),
        ...(launcherDeps.graceMs != null ? { graceMs: launcherDeps.graceMs } : {}),
      });
      // The app window (Windows app, Mac app) sets HUB_EXIT_WITH to its own process id: if that program ends for any reason (closed,
      // crashed, killed) the hub stops too, so it is never left running in the background.
      const owner = +process.env.HUB_EXIT_WITH || 0;
      if (owner > 0) {
        const watch = setInterval(() => {
          try { process.kill(owner, 0); } catch (e) { if (e.code === 'ESRCH') { launcher.shutdown(); process.exit(0); } }
        }, 2000);
        watch.unref();
      }
      // A keep-alive every 10 s: connections over Wi-Fi/NAT stay open, and a dashboard that stops hearing it knows to reconnect.
      const ping = setInterval(() => broadcast('event: ping\ndata: 1\n\n'), +process.env.HUB_PING_MS || 10000); ping.unref();
      resolve({
        udp, web, launcher,
        close: () => new Promise((done) => {
          clearInterval(ping);
          if (launcher) launcher.shutdown();
          for (const v of viewers) v.destroy();
          viewers.clear();
          udp.close(() => { web.closeAllConnections(); web.close(() => done()); });
        }),
      });
    }));
  });
}

if (require.main === module) {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));   // lets the exit hook above stop any test flight
  // A telemetry relay should not die in flight over one unexpected error: log it (to hub.log) and carry on.
  process.on('uncaughtException', (e) => console.error('Unexpected error (the hub keeps running):', (e && e.stack) || e));
  process.on('unhandledRejection', (e) => console.error('Unexpected rejection (the hub keeps running):', (e && e.stack) || e));
  start().then(({ udp, web }) => {
    console.log(`Node ${process.version} - listening for MAVLink on UDP ${udp.address().port}`);
    console.log(`Saved maps and settings: ${DATA_DIR}`);
    console.log('Open the dashboard from any laptop on the same network:');
    for (const u of addresses(web.address().port)) console.log('  ' + u);
  }).catch((e) => {
    if (e.code === 'EADDRINUSE') console.error(`Port ${e.port} is already in use. Is another copy of the hub (or a ground station) running?`);
    else console.error('Could not start:', e.message);
    process.exit(1);
  });
}

module.exports = { broadcastData, viewers, VIRTUAL_ADAPTER, start, handle, parsePlan, ranges, countOf, listOf, fill, tileUrl, tileFile, download, addresses, applyEnvFile, defaultDataDir, migrateOldData, clearArea, TILES, MAX_TILES, DATA_DIR, CACHE, SETTINGS_FILE, AIRSPACE_DIR, PRECACHE_MAX_ZOOM, TILE_MAX_ZOOM };
