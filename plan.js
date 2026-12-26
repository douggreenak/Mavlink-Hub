'use strict';
// The Plan tab: lay out waypoints on the real terrain, in 3D and on a flat map, and check the route clears the ground.
// Planning only: nothing here is ever sent to the aircraft. A route leaves the dashboard as an INAV mission file.
// Loaded after the dashboard's own script, whose terrain (DEM), matrices, units and map helpers it uses.
(function () {

// ---- The route itself (no DOM here, so the tests can call these directly) ----
// A plan: {home:{lat,lon}|null, wps:[{lat,lon,alt}], rth}. Every `alt` is metres above the launch point.
const R_M = 111320, RAD = Math.PI / 180, MAX_WPS = 120, ON_LAUNCH = 30;
const metres = (a, b) => Math.hypot((b.lon - a.lon) * R_M * Math.cos((a.lat + b.lat) / 2 * RAD), (b.lat - a.lat) * R_M);
const bearing = (a, b) => (Math.atan2((b.lon - a.lon) * Math.cos((a.lat + b.lat) / 2 * RAD), b.lat - a.lat) / RAD + 360) % 360;

// The legs in flying order. The climb from the launch point is a straight ramp; the way home holds the last waypoint's height.
function legsOf(plan) {
  const { home, wps } = plan, out = [];
  if (!home || !wps.length) return out;
  let prev = { lat: home.lat, lon: home.lon, alt: 0 };
  wps.forEach((w, i) => { out.push({ a: prev, b: w, to: i }); prev = w; });
  if (plan.rth) out.push({ a: prev, b: { lat: home.lat, lon: home.lon, alt: prev.alt }, to: -1 });
  return out;
}

// Walks every leg over the ground. `ground(lat,lon)` gives metres above sea level, or null while it is not known.
// A leg's status is 'hit' (into the ground), 'low' (under minClear), 'unknown' (elevation missing) or 'ok'.
// Being low is expected (`excused`) right at the launch point, and on the climb to waypoint 1 while the aircraft has not yet
// reached minClear, as long as the ground there is no higher than where it took off.
function analyse(plan, ground, minClear = 30, step = 30) {
  const g0 = plan.home ? ground(plan.home.lat, plan.home.lon) : null;
  const res = { homeElev: g0, legs: [], length: 0, minClear: null, unknown: false };
  for (const leg of legsOf(plan)) {
    const len = metres(leg.a, leg.b), n = Math.max(1, Math.min(600, Math.ceil(len / step))), samples = [];
    let min = null, unknown = g0 == null, hit = false;
    for (let k = 0; k <= n; k++) {
      const f = k / n, lat = leg.a.lat + (leg.b.lat - leg.a.lat) * f, lon = leg.a.lon + (leg.b.lon - leg.a.lon) * f;
      const alt = leg.a.alt + (leg.b.alt - leg.a.alt) * f, g = ground(lat, lon);
      const clear = g == null || g0 == null ? null : g0 + alt - g;
      const excused = metres(plan.home, { lat, lon }) < ON_LAUNCH || (leg.to === 0 && leg.b.alt >= minClear && alt < minClear && g != null && g0 != null && g - g0 <= 3);
      samples.push({ d: res.length + len * f, lat, lon, alt, ground: g, clear, excused });
      if (clear == null) { unknown = true; continue; }
      if (excused) continue;
      if (min == null || clear < min) min = clear;
      if (clear <= 0) hit = true;
    }
    const status = hit ? 'hit' : min != null && min < minClear ? 'low' : unknown ? 'unknown' : 'ok';
    res.legs.push({ ...leg, len, start: res.length, min, status, samples, bearing: bearing(leg.a, leg.b) });
    res.length += len;
    if (min != null && (res.minClear == null || min < res.minClear)) res.minClear = min;
    if (unknown) res.unknown = true;
  }
  return res;
}

// ---- INAV mission files (the XML that INAV Configurator and mwp read and write) ----
function toMission(plan) {
  const items = plan.wps.map((w) => ({ action: 'WAYPOINT', lat: w.lat.toFixed(7), lon: w.lon.toFixed(7), alt: Math.round(w.alt) }));
  if (plan.rth && items.length) items.push({ action: 'RTH', lat: 0, lon: 0, alt: 0 });
  const meta = plan.home ? ` <mwp home-x="${plan.home.lon.toFixed(7)}" home-y="${plan.home.lat.toFixed(7)}"/>\n` : '';
  return '<?xml version="1.0" encoding="utf-8"?>\n<mission>\n <version value="2.3-pre8"/>\n' + meta + items.map((m, i) =>
    ` <missionitem no="${i + 1}" action="${m.action}" lat="${m.lat}" lon="${m.lon}" alt="${m.alt}" parameter1="0" parameter2="0" parameter3="0" flag="${i === items.length - 1 ? 165 : 0}"/>\n`).join('') + '</mission>\n';
}

// Reads a mission file back. Throws with a plain message rather than loading something that would be drawn wrongly.
function fromMission(xml) {
  if (!/<mission[\s>]/i.test(xml)) throw new Error('That is not an INAV mission file.');
  const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([\w-]+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1].toLowerCase(), m[2]]));
  const point = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 85 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0);
  const plan = { home: null, wps: [], rth: false }, skipped = [];
  const meta = xml.match(/<(?:mwp|meta)\b[^>]*>/i);
  if (meta) { const a = attrs(meta[0]), lat = +a['home-y'], lon = +a['home-x']; if (point(lat, lon)) plan.home = { lat, lon }; }
  for (const [tag] of xml.matchAll(/<missionitem\b[^>]*>/gi)) {
    const a = attrs(tag), action = (a.action || '').toUpperCase();
    if (action === 'RTH') { plan.rth = true; continue; }
    if (!['WAYPOINT', 'POSHOLD_UNLIM', 'POSHOLD_TIME', 'LAND'].includes(action)) { skipped.push(action || 'unnamed'); continue; }
    if (+a.parameter3 & 1) throw new Error('This mission uses sea-level altitudes, which the planner cannot read yet.');
    const lat = +a.lat, lon = +a.lon, alt = +a.alt;
    if (!point(lat, lon) || !Number.isFinite(alt)) throw new Error('A waypoint in this file has no usable position.');
    if (action !== 'WAYPOINT') skipped.push(action + ' (kept as a plain waypoint)');
    plan.wps.push({ lat, lon, alt: Math.max(-500, Math.min(10000, alt)) });
  }
  if (!plan.wps.length) throw new Error('No waypoints in that file.');
  if (plan.wps.length > MAX_WPS) throw new Error('That file has more than ' + MAX_WPS + ' waypoints.');
  return { plan, skipped };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { metres, bearing, legsOf, analyse, toMission, fromMission };
if (typeof document === 'undefined') return;

// ---- State ----
const plan = { home: null, wps: [], rth: true };
const opt = { alt: 100, clear: 30, speed: 18, img: 'sat', drag: 'move' };
// Which saved plan on the hub this route came from: its name, version stamp, and the route as it was saved.
const doc = { name: '', id: '', base: 0, snap: '' };
try { const s = JSON.parse(localStorage.getItem('plan') || '{}'); if (s.plan) Object.assign(plan, s.plan); if (s.opt) Object.assign(opt, s.opt); if (s.doc) Object.assign(doc, s.doc); } catch (e) {}
// a damaged saved route must not take the whole tab down with it
if (!Array.isArray(plan.wps) || !plan.wps.every((w) => w && Number.isFinite(w.lat) && Number.isFinite(w.lon) && Number.isFinite(w.alt))) plan.wps = [];
if (plan.home && !(Number.isFinite(plan.home.lat) && Number.isFinite(plan.home.lon))) plan.home = null;
const undo = [];
let saved = [];             // the hub's list of saved plans
let sel = -1;               // selected waypoint, -2 = the launch point
let res = analyse(plan, () => null);
let dirty3d = true, dirtyAll = true;

const snapshot = () => JSON.stringify(plan);
const remember = (s = snapshot()) => { if (undo.at(-1) !== s) undo.push(s); if (undo.length > 60) undo.shift(); };
function changed() { dirtyAll = true; try { localStorage.setItem('plan', JSON.stringify({ plan, opt, doc })); } catch (e) {} }

// Height above sea level from the dashboard's elevation tiles (the sea is flat: depths are not ground).
const groundAt = (lat, lon) => { const v = demSample(lat, lon); return v == null ? null : Math.max(v, 0); };

// ---- The 3D scene: x = east, y = up, z = north, in metres from `org` ----
const cam = { tx: 0, ty: 0, tz: 0, dist: 4000, yaw: 0, pit: 0.75 };
const FOV = 0.9;
let org = null, mesh = { key: '', cx: 0, cz: 0, R: 0 }, gl = null, G = null, eye = [0, 0, 0], basis = null;
const toW = (lat, lon) => [(lon - org.lon) * R_M * Math.cos(org.lat * RAD), (lat - org.lat) * R_M];
const toLL = (x, z) => ({ lat: org.lat + z / R_M, lon: org.lon + x / (R_M * Math.cos(org.lat * RAD)) });
const base = () => res.homeElev ?? 0; // y = 0 is sea level minus this, so the launch point sits at y = 0
const yAt = (x, z) => { const p = toLL(x, z), g = groundAt(p.lat, p.lon); return g == null ? 0 : g - base(); };
// Route heights are relative to the launch point, which is y = 0. Without one, stand them on the ground under them.
const wpY = (p) => (plan.home ? p.alt : yAt(...toW(p.lat, p.lon)) + p.alt);

function setOrigin(lat, lon) {
  org = { lat, lon }; cam.tx = cam.tz = 0; mesh.key = ''; dirtyAll = true;
}
function wsize() { const e = $('plan3d'); return [e.clientWidth, e.clientHeight]; }

function updateCamera() {
  const cp = Math.cos(cam.pit), sp = Math.sin(cam.pit);
  const t = [cam.tx, cam.ty, cam.tz];
  eye = [t[0] - Math.sin(cam.yaw) * cp * cam.dist, t[1] + sp * cam.dist, t[2] - Math.cos(cam.yaw) * cp * cam.dist];
  if (mesh.key) eye[1] = Math.max(eye[1], yAt(eye[0], eye[2]) + 20);
  let f = [t[0] - eye[0], t[1] - eye[1], t[2] - eye[2]];
  const fl = Math.hypot(...f) || 1; f = f.map((v) => v / fl);
  let r = [f[2], 0, -f[0]]; const rl = Math.hypot(...r) || 1; r = r.map((v) => v / rl); // east is on the right facing north
  const u = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]];
  basis = { f, r, u };
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const camSpace = (p) => { const d = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]; return [dot(d, basis.r), dot(d, basis.u), dot(d, basis.f)]; };
function screen(c) { const [w, h] = wsize(), k = h / 2 / Math.tan(FOV / 2); return [w / 2 + c[0] / c[2] * k, h / 2 - c[1] / c[2] * k]; }
const project = (p) => { const c = camSpace(p); return c[2] > 1 ? screen(c) : null; };
function ray(sx, sy) {
  const [w, h] = wsize(), th = Math.tan(FOV / 2), x = (sx / w * 2 - 1) * th * w / h, y = (1 - sy / h * 2) * th;
  return [0, 1, 2].map((i) => basis.f[i] + basis.r[i] * x + basis.u[i] * y);
}
// Where a screen point meets the terrain: march along the ray, then halve the last step until it is exact.
function pickGround(sx, sy) {
  const d = ray(sx, sy), l = Math.hypot(...d), at = (s) => [eye[0] + d[0] / l * s, eye[1] + d[1] / l * s, eye[2] + d[2] / l * s];
  const under = (s) => { const p = at(s); return p[1] <= yAt(p[0], p[2]); };
  let lo = 0;
  for (let s = 10; s < cam.dist * 6; s += Math.max(10, s * 0.01)) {
    if (under(s)) { let hi = s; for (let k = 0; k < 20; k++) { const m = (lo + hi) / 2; if (under(m)) hi = m; else lo = m; } const p = at(hi); return [p[0], p[2]]; }
    lo = s;
  }
  return null;
}
function pickPlane(sx, sy, y) {
  const d = ray(sx, sy), s = (y - eye[1]) / d[1];
  return s > 0 && s < cam.dist * 10 ? [eye[0] + d[0] * s, eye[2] + d[2] * s] : null;
}

// ---- Elevation and imagery for the area in view ----
const demZoom = (R) => (R < 6000 ? 12 : R < 22000 ? 10 : 9);
function wantDem() {
  if (!org) return;
  const need = new Map();
  const add = (z, lat, lon) => { const [x, y] = demTileOf(z, lat, lon); need.set(z + '/' + x + '/' + y, [z, x, y]); };
  const R = mesh.R || cam.dist, z = demZoom(R), a = toLL(mesh.cx - R, mesh.cz + R), b = toLL(mesh.cx + R, mesh.cz - R);
  const [x0, y0] = demTileOf(z, a.lat, a.lon), [x1, y1] = demTileOf(z, b.lat, b.lon);
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) need.set(z + '/' + x + '/' + y, [z, x, y]);
  // the route itself is checked against the finest tiles, whatever the view is zoomed to
  if (plan.home) add(12, plan.home.lat, plan.home.lon);
  for (const leg of res.legs) if (res.length < 200000) for (let k = 0; k < leg.samples.length; k += 10) add(12, leg.samples[k].lat, leg.samples[k].lon);
  for (const w of plan.wps) add(12, w.lat, w.lon);
  for (const [zz, x, y] of need.values()) { if (DEM.busy >= 6) break; demLoad(zz, x, y); }
}

const TEX = { key: '', cv: null, cx: null, tex: null, rect: [0, 1, 1, 1], need: [], imgs: new Map(), busy: 0, dirty: false, last: 0, ok: 0 };
function wantImagery(now) {
  const R = mesh.R; if (!R) return;
  const layer = opt.img === 'sat' ? 'sat' : 'street';
  const z = clamp(Math.floor(Math.log2(7 * 40075017 * Math.cos(org.lat * RAD) / (2 * R))), 3, 17);
  const c = toLL(mesh.cx - R, mesh.cz + R), [tx0, ty0] = demTileOf(z, c.lat, c.lon), key = layer + '/' + z + '/' + tx0 + '/' + ty0 + '/' + org.lat + ',' + org.lon;
  if (TEX.key !== key) {
    TEX.key = key; TEX.layer = layer; TEX.z = z; TEX.tx0 = tx0; TEX.ty0 = ty0; TEX.dirty = true; TEX.ok = 0; TEX.need = [];
    for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) if (tx0 + i >= 0 && ty0 + j >= 0 && tx0 + i < 2 ** z && ty0 + j < 2 ** z) TEX.need.push([tx0 + i, ty0 + j]);
    const [x0, z0] = toW(v3dTileLat(z, ty0), v3dTileLon(z, tx0)), [x1, z1] = toW(v3dTileLat(z, ty0 + 8), v3dTileLon(z, tx0 + 8));
    TEX.rect = [x0, z0, x1 - x0, z0 - z1];
  }
  for (const [x, y] of TEX.need) {
    if (TEX.busy >= 8) break;
    const k = TEX.layer + '/' + TEX.z + '/' + x + '/' + y, old = TEX.imgs.get(k);
    if (old && !(old.s === 'fail' && now - old.at > 30000)) continue;
    const e = { img: new Image(), s: 'load', at: 0 }; TEX.imgs.set(k, e); TEX.busy++;
    e.img.onload = () => { e.s = 'ok'; TEX.busy--; TEX.dirty = true; };
    e.img.onerror = () => { e.s = 'fail'; e.at = performance.now(); TEX.busy--; TEX.dirty = true; };
    e.img.src = '/tiles/' + k;
  }
  if (TEX.imgs.size > 600) for (const k of [...TEX.imgs.keys()].slice(0, 300)) if (TEX.imgs.get(k).s !== 'load') TEX.imgs.delete(k);
  if (!TEX.dirty || now - TEX.last < 250) return;
  TEX.dirty = false; TEX.last = now; TEX.cx.clearRect(0, 0, 2048, 2048); TEX.ok = 0;
  for (const [x, y] of TEX.need) { const e = TEX.imgs.get(TEX.layer + '/' + TEX.z + '/' + x + '/' + y); if (e && e.s === 'ok') { TEX.cx.drawImage(e.img, (x - TEX.tx0) * 256, (y - TEX.ty0) * 256); TEX.ok++; } }
  gl.bindTexture(gl.TEXTURE_2D, TEX.tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, TEX.cv); gl.generateMipmap(gl.TEXTURE_2D);
  dirty3d = true;
}

// ---- Terrain mesh and drawing ----
const N = 200;
function buildMesh() {
  const want = clamp(cam.dist * 1.6, 1500, 40000);
  const moved = Math.hypot(cam.tx - mesh.cx, cam.tz - mesh.cz) > mesh.R * 0.3 || want > mesh.R * 1.3 || want < mesh.R / 1.6;
  if (!mesh.R || moved) { mesh.cx = cam.tx; mesh.cz = cam.tz; mesh.R = want; }
  const key = [mesh.cx, mesh.cz, mesh.R, DEM.ver, base()].join('|');
  if (key === mesh.key) return;
  mesh.key = key; dirty3d = true;
  const S = N + 1, C = 2 * mesh.R / N, h = new Float32Array(S * S), col = [], nrm = new Float32Array(S * S * 3);
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    const x = mesh.cx - mesh.R + i * C, z = mesh.cz - mesh.R + j * C, p = toLL(x, z), g = groundAt(p.lat, p.lon), k = j * S + i, a = g ?? 0;
    h[k] = g == null ? 0 : g - base();
    col[k] = a < 1 ? V3D_WATER : a < 300 ? v3dLerp(V3D_LOW, V3D_MID, a / 300) : a < 1000 ? v3dLerp(V3D_MID, V3D_HI, (a - 300) / 700) : v3dLerp(V3D_HI, V3D_ROCK, clamp((a - 1000) / 1000, 0, 1));
  }
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    const dx = (h[j * S + Math.min(N, i + 1)] - h[j * S + Math.max(0, i - 1)]) / (2 * C), dz = (h[Math.min(N, j + 1) * S + i] - h[Math.max(0, j - 1) * S + i]) / (2 * C), l = Math.hypot(dx, 1, dz);
    nrm.set([-dx / l, 1 / l, -dz / l], (j * S + i) * 3);
  }
  const tris = new Float32Array(N * N * 6 * 9); let o = 0;
  const put = (i, j) => { const k = j * S + i; tris[o++] = mesh.cx - mesh.R + i * C; tris[o++] = h[k]; tris[o++] = mesh.cz - mesh.R + j * C; tris.set(col[k], o); o += 3; tris.set(nrm.subarray(k * 3, k * 3 + 3), o); o += 3; };
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { put(i, j); put(i, j + 1); put(i + 1, j + 1); put(i, j); put(i + 1, j + 1); put(i + 1, j); }
  v3dUpload(gl, G.buf, tris, false);
}

function initGL() {
  const c = $('plangl');
  gl = c.getContext('webgl', { antialias: true, alpha: false }) || c.getContext('experimental-webgl');
  if (!gl) throw new Error('this browser has no WebGL');
  const prog = (vs, fs, attrs) => {
    const mk = (t, s) => { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh)); return sh; };
    const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    attrs.forEach((a, i) => gl.bindAttribLocation(p, i, a)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  };
  const p = prog(v3dVS, v3dFS, ['aP', 'aC', 'aN']), loc = {};
  for (const n of ['uVP', 'uM', 'uEye', 'uFa', 'uFb', 'uFog', 'uLit', 'uAlpha', 'uTR', 'uTR2', 'uTR3', 'uTex', 'uTex2', 'uTex3', 'uTexMix', 'uTexMix2', 'uTexMix3']) loc[n] = gl.getUniformLocation(p, n);
  for (const n of ['uGrain']) loc[n] = gl.getUniformLocation(p, n);
  G = { p, loc, sky: v3dSkyProgram(gl, prog), buf: { buf: gl.createBuffer(), n: 0 } };
  TEX.cv = document.createElement('canvas'); TEX.cv.width = TEX.cv.height = 2048; TEX.cx = TEX.cv.getContext('2d');
  TEX.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, TEX.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.generateMipmap(gl.TEXTURE_2D);
  if (c.dataset.watched) return;   // once: initGL runs again each time the context comes back
  c.dataset.watched = '1';
  c.addEventListener('webglcontextlost', (e) => e.preventDefault());
  c.addEventListener('webglcontextrestored', () => { try { mesh.key = ''; TEX.key = ''; initGL(); dirtyAll = true; } catch (e) {} });
}

function drawScene() {
  const [w, h] = wsize(), dpr = window.devicePixelRatio || 1;
  gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
  gl.clearColor(V3D_HOR[0], V3D_HOR[1], V3D_HOR[2], 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  v3dDrawSky(gl, G.sky, basis.f, basis.r, basis.u, Math.tan(FOV / 2), w / h);
  const t = [cam.tx, cam.ty, cam.tz];
  const VW = M4.lookAt(new Float32Array(16), eye, t, [0, 1, 0]), PR = M4.persp(new Float32Array(16), FOV, w / h, Math.max(5, cam.dist / 200), 300000), VP = M4.mul(new Float32Array(16), PR, VW);
  const L = G.loc; gl.useProgram(G.p);
  gl.uniformMatrix4fv(L.uVP, false, VP); gl.uniform3fv(L.uEye, eye); gl.uniform3fv(L.uFog, V3D_HOR);
  gl.uniform1f(L.uFa, cam.dist * 2); gl.uniform1f(L.uFb, cam.dist * 7 + 10000);
  gl.uniform1i(L.uTex, 0); gl.uniform1i(L.uTex2, 0); gl.uniform1i(L.uTex3, 0);
  gl.uniform1f(L.uTexMix, TEX.ok ? 1 : 0); gl.uniform1f(L.uTexMix2, 0); gl.uniform1f(L.uTexMix3, 0);
  for (const n of ['uTR', 'uTR2', 'uTR3']) gl.uniform4fv(L[n], TEX.rect);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, TEX.tex);
  if (!G.buf.n) return;
  gl.bindBuffer(gl.ARRAY_BUFFER, G.buf.buf);
  for (let i = 0; i < 3; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 36, i * 12); }
  gl.uniformMatrix4fv(L.uM, false, M4.id()); gl.uniform1f(L.uLit, TEX.ok ? 0.75 : 1); gl.uniform1f(L.uAlpha, 1); gl.uniform1f(L.uGrain, 1);
  gl.drawArrays(gl.TRIANGLES, 0, G.buf.n);
}

// The route, drawn over the terrain: line, shadow on the ground, stalks and numbered handles.
const COLOUR = { ok: '#35d07f', low: '#ffb020', hit: '#ff4d42', unknown: '#c9d1da' };
function line3d(g, a, b) { // clipped against the near plane, so a segment passing the camera is not drawn across the screen
  let p = camSpace(a), q = camSpace(b);
  if (p[2] < 1 && q[2] < 1) return;
  if (p[2] < 1 || q[2] < 1) { const k = (1 - p[2]) / (q[2] - p[2]), m = p.map((v, i) => v + (q[i] - v) * k); if (p[2] < 1) p = m; else q = m; }
  g.beginPath(); g.moveTo(...screen(p)); g.lineTo(...screen(q)); g.stroke();
}
let handles = [];
function drawOverlay() {
  const c = $('planov'), g = c.getContext('2d'), dpr = window.devicePixelRatio || 1, [w, h] = wsize();
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h); g.lineCap = 'round'; handles = [];
  const W = (lat, lon, y) => { const [x, z] = toW(lat, lon); return [x, y, z]; };
  // all the shadows first, so none of them is painted over the route itself
  const tracks = res.legs.map((leg) => {
    const step = Math.max(1, Math.floor(leg.samples.length / 80)), pts = [];
    for (let k = 0; ; k = Math.min(leg.samples.length - 1, k + step)) {
      const s = leg.samples[k];
      pts.push({ s, p: W(s.lat, s.lon, s.alt), ground: W(s.lat, s.lon, s.ground == null ? 0 : s.ground - base()) });
      if (k === leg.samples.length - 1) return { leg, pts };
    }
  });
  g.setLineDash([5, 5]); g.lineWidth = 2; g.strokeStyle = 'rgba(20,27,38,.55)';
  for (const { pts } of tracks) for (let k = 1; k < pts.length; k++) line3d(g, pts[k - 1].ground, pts[k].ground);
  for (const { leg, pts } of tracks) {
    g.setLineDash(leg.to < 0 ? [10, 7] : []);
    g.lineWidth = 6; g.strokeStyle = 'rgba(10,14,20,.65)'; // the whole outline first, then the colour on top of it
    for (let k = 1; k < pts.length; k++) line3d(g, pts[k - 1].p, pts[k].p);
    for (let k = 1; k < pts.length; k++) {
      const s = pts[k].s, st = s.clear == null ? 'unknown' : s.excused ? 'ok' : s.clear <= 0 ? 'hit' : s.clear < opt.clear ? 'low' : 'ok';
      g.lineWidth = 3; g.strokeStyle = COLOUR[st]; line3d(g, pts[k - 1].p, pts[k].p);
    }
    if (leg.to < 0) { const end = pts.at(-1); g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,.8)'; line3d(g, end.ground, end.p); } // down to land
  }
  g.setLineDash([]); g.font = '600 12px Roboto,"Segoe UI",system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  const marker = (i, point, label, fill) => {
    const [x, z] = toW(point.lat, point.lon), gy = yAt(x, z), alt = point.alt, y = i === -2 ? gy : wpY(point), s = project([x, y, z]); if (!s) return;
    if (i !== -2) { g.lineWidth = 1.5; g.strokeStyle = 'rgba(255,255,255,.8)'; line3d(g, [x, gy, z], [x, y, z]); }
    g.beginPath(); g.arc(s[0], s[1], sel === i ? 14 : 11, 0, 7); g.fillStyle = fill; g.fill();
    g.lineWidth = sel === i ? 3 : 1.5; g.strokeStyle = sel === i ? '#fff' : '#10161f'; g.stroke();
    g.fillStyle = '#fff'; g.fillText(label, s[0], s[1] + 0.5);
    if (sel === i && i >= 0) { const t = Math.round(CV.len(alt)) + ' ' + UN.len(), tw = g.measureText(t).width + 12; g.fillStyle = 'rgba(10,14,20,.8)'; g.fillRect(s[0] - tw / 2, s[1] - 38, tw, 18); g.fillStyle = '#fff'; g.fillText(t, s[0], s[1] - 29); }
    handles.push({ i, x: s[0], y: s[1] });
  };
  if (plan.home) marker(-2, plan.home, 'H', '#1e8e3e');
  plan.wps.forEach((p, i) => marker(i, p, String(i + 1), '#1a73e8'));
  // north arrow
  g.save(); g.translate(w - 28, 28); g.beginPath(); g.arc(0, 0, 18, 0, 7); g.fillStyle = 'rgba(10,14,20,.6)'; g.fill(); g.rotate(-cam.yaw);
  g.beginPath(); g.moveTo(0, -14); g.lineTo(5, 0); g.lineTo(-5, 0); g.fillStyle = '#ff4d42'; g.fill(); g.fillStyle = '#fff'; g.fillText('N', 0, 8); g.restore();
}

// ---- Editing ----
function addPoint(lat, lon) {
  if (Math.abs(lat) > 85 || Math.abs(lon) > 180) return;
  if (plan.wps.length >= MAX_WPS) return say('INAV missions hold at most ' + MAX_WPS + ' waypoints');
  remember();
  if (!plan.home) { plan.home = { lat, lon }; sel = -2; say('Launch point set. Click again to add waypoints.', 5000); }
  else { const last = plan.wps.at(-1); plan.wps.push({ lat, lon, alt: last ? last.alt : opt.alt }); sel = plan.wps.length - 1; }
  if (!org) setOrigin(lat, lon);
  changed();
}
const pointOf = (i) => (i === -2 ? plan.home : plan.wps[i]);
function removePoint(i) {
  remember();
  if (i === -2) plan.home = null; else plan.wps.splice(i, 1);
  sel = -1; changed();
}
const setAlt = (i, m) => { plan.wps[i].alt = Math.round(clamp(m, -100, 6000)); changed(); };

function frameRoute() {
  const pts = [plan.home, ...plan.wps].filter(Boolean);
  if (!pts.length) return;
  const lats = pts.map((p) => p.lat), lons = pts.map((p) => p.lon);
  const lat = (Math.min(...lats) + Math.max(...lats)) / 2, lon = (Math.min(...lons) + Math.max(...lons)) / 2;
  const span = metres({ lat: Math.min(...lats), lon: Math.min(...lons) }, { lat: Math.max(...lats), lon: Math.max(...lons) });
  setOrigin(lat, lon); cam.dist = clamp(span * 1.5, 1800, 60000); mesh.R = 0;
  if (pm) { quiet = true; pm.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lon])).pad(0.3), { animate: false, maxZoom: 15 }); quiet = false; }
}

// ---- Saved plans, kept in files on the hub computer ----
const unsaved = () => (plan.home || plan.wps.length ? snapshot() !== doc.snap : false);
function drawSaved() {
  const list = $('planlist'), pick = list.value || doc.id;
  list.innerHTML = saved.length
    ? saved.map((p) => `<option value="${p.id}">${esc(p.name)} · ${p.waypoints} wp · ${new Date(p.updated).toLocaleDateString()}</option>`).join('')
    : '<option value="">No saved plans yet</option>';
  if (saved.some((p) => p.id === pick)) list.value = pick;
  $('planopen').disabled = $('plandel').disabled = !saved.length;
}
function drawState() {
  $('planstate').textContent = unsaved() ? (doc.name ? 'Unsaved changes' : 'Not saved') : doc.snap && (plan.home || plan.wps.length) ? 'Saved on the hub' : '';
}
async function hub(url, body) {
  try {
    const r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub': '1' }, body: JSON.stringify(body) } : undefined);
    return { status: r.status, ...(await r.json()) };
  } catch (e) { return { error: 'Could not reach the hub' }; }
}
async function refreshSaved() {
  const r = await hub('/plans');
  if (!r.plans) return;
  saved = r.plans; $('plandir').textContent = 'Saved plans are files on the hub computer, in ' + r.dir + '.';
  drawSaved();
}
async function savePlan() {
  const name = $('planname').value.trim();
  if (!name) { $('planname').focus(); return say('Give the plan a name first'); }
  if (!plan.home && !plan.wps.length) return say('There is nothing to save yet');
  const snap = snapshot(), body = { name, ...JSON.parse(snap), base: name.toLowerCase() === doc.name.toLowerCase() ? doc.base : 0 };
  $('plansave').disabled = true;
  let r = await hub('/plans', body);
  if (r.status === 409 && r.updated && confirm(`"${r.name}" is already saved on the hub (${new Date(r.updated).toLocaleString()}). Replace it?`)) r = await hub('/plans', { ...body, overwrite: true });
  $('plansave').disabled = false;
  if (r.status !== 200) return r.status === 409 && r.updated ? undefined : say('Not saved. ' + (r.error || 'The hub did not accept it'), 8000);
  Object.assign(doc, { name: r.name, id: r.id, base: r.updated, snap });
  $('planname').value = r.name; say('Saved "' + r.name + '" on the hub');
  changed(); await refreshSaved(); $('planlist').value = r.id;
}
const mayDiscard = () => !unsaved() || confirm('The route on screen has changes that are not saved. Discard them?');
async function openPlan() {
  const id = $('planlist').value;
  if (!id || !mayDiscard()) return;
  const r = await hub('/plans?id=' + id);
  if (r.status !== 200) { say(r.error || 'Could not open it', 8000); return refreshSaved(); }
  remember();
  Object.assign(plan, { home: r.home, wps: r.wps, rth: r.rth });
  Object.assign(doc, { name: r.name, id: r.id, base: r.updated, snap: snapshot() });
  $('planname').value = r.name; sel = -1; res = analyse(plan, groundAt, opt.clear); frameRoute(); changed();
}
async function deletePlan() {
  const p = saved.find((x) => x.id === $('planlist').value);
  if (!p || !confirm(`Delete "${p.name}" from the hub? Every screen loses it.`)) return;
  const r = await hub('/plans/delete', { id: p.id });
  if (r.status !== 200) return say(r.error || 'Could not delete it', 8000);
  if (doc.id === p.id) Object.assign(doc, { id: '', base: 0, snap: '' }); // what is on screen is no longer saved anywhere
  changed(); refreshSaved();
}
function newPlan() {
  if (!mayDiscard()) return;
  remember(); Object.assign(plan, { home: null, wps: [], rth: true }); Object.assign(doc, { name: '', id: '', base: 0, snap: '' });
  $('planname').value = ''; sel = -1; changed();
}

// ---- The flat map ----
let pm = null, pmLine = null, pmTiles = null, pmMarks = [], quiet = false, pmLayer = '';
function initMap(start) {
  if (pm || !window.L) return;
  pm = L.map('planmap', { doubleClickZoom: false }).setView(start, 14);
  pmLine = L.layerGroup().addTo(pm);
  pm.on('click', (e) => addPoint(e.latlng.lat, e.latlng.wrap().lng));
  pm.on('moveend', () => { // moving the map by hand takes the 3D view with it
    if (quiet || !pm.getSize().y) return;
    const c = pm.getCenter().wrap(), b = pm.getBounds();
    setOrigin(c.lat, c.lng); cam.dist = clamp((b.getNorth() - b.getSouth()) * R_M * 1.1, 900, 60000);
  });
}
function mapRefresh() {
  if (!pm) return;
  if (pmLayer !== opt.img) {
    pmLayer = opt.img;
    if (pmTiles) pm.removeLayer(pmTiles);
    pmTiles = L.tileLayer('/tiles/' + (opt.img === 'sat' ? 'sat' : 'street') + '/{z}/{x}/{y}', { maxZoom: 19, attribution: opt.img === 'sat' ? 'Tiles © Esri' : '© OpenStreetMap' }).addTo(pm);
    $('planmap').classList.toggle('street', opt.img !== 'sat');
  }
  pmLine.clearLayers(); for (const m of pmMarks) pm.removeLayer(m); pmMarks = [];
  for (const leg of res.legs) L.polyline([[leg.a.lat, leg.a.lon], [leg.b.lat, leg.b.lon]], { color: leg.status === 'ok' ? '#2F80ED' : COLOUR[leg.status], weight: 4, dashArray: leg.to < 0 ? '8 7' : '', interactive: false }).addTo(pmLine);
  const mark = (i, p, label, cls) => {
    const m = L.marker([p.lat, p.lon], { draggable: true, icon: L.divIcon({ className: '', iconSize: [24, 24], iconAnchor: [12, 12], html: `<div class="wpm ${cls}${sel === i ? ' sel' : ''}">${label}</div>` }) }).addTo(pm);
    m.on('click', () => { sel = i; dirtyAll = true; });
    m.on('dragend', () => { const q = m.getLatLng().wrap(); remember(); const o = pointOf(i); o.lat = clamp(q.lat, -85, 85); o.lon = q.lng; sel = i; changed(); });
    pmMarks.push(m);
  };
  if (plan.home) mark(-2, plan.home, 'H', 'home');
  plan.wps.forEach((p, i) => mark(i, p, i + 1, ''));
}

// ---- The side view: ground under the route, the route above it, and dots to drag up and down ----
let prof = null;
function drawProfile() {
  const c = $('planprof'), dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  if (!w) return;
  c.width = w * dpr; c.height = h * dpr;
  const g = c.getContext('2d'); g.scale(dpr, dpr);
  const css = getComputedStyle(document.documentElement), mute = css.getPropertyValue('--mute'), ink = css.getPropertyValue('--ink');
  g.font = '12px Roboto,"Segoe UI",system-ui,sans-serif'; g.fillStyle = mute; prof = null;
  if (!res.legs.length) { g.textAlign = 'center'; g.fillText('The side view of your route appears here once there is a launch point and a waypoint.', w / 2, h / 2, w - 20); return; }
  const g0 = res.homeElev ?? 0, all = res.legs.flatMap((l) => l.samples);
  let lo = 0, hi = 50;
  for (const s of all) { const gy = s.ground == null ? 0 : s.ground - g0; lo = Math.min(lo, gy, s.alt); hi = Math.max(hi, gy + opt.clear, s.alt); }
  // while a dot is being dragged the scale holds still, or it would slide away under the pointer
  if (profDrag != null && profHold) [lo, hi] = profHold; else { hi += (hi - lo) * 0.15; profHold = [lo, hi]; }
  const x0 = 54, x1 = w - 12, y0 = 10, y1 = h - 22, X = (d) => x0 + (x1 - x0) * d / (res.length || 1), Y = (m) => y1 - (y1 - y0) * (m - lo) / (hi - lo);
  g.textAlign = 'right'; g.textBaseline = 'middle'; g.strokeStyle = css.getPropertyValue('--out'); g.lineWidth = 1;
  for (let k = 0; k <= 3; k++) { const m = lo + (hi - lo) * k / 3; g.beginPath(); g.moveTo(x0, Y(m)); g.lineTo(x1, Y(m)); g.stroke(); g.fillText(Math.round(CV.len(m)) + ' ' + UN.len(), x0 - 5, Y(m)); }
  // ground, in runs: a gap means the elevation there is not loaded
  let run = [];
  const flush = () => {
    if (run.length > 1) {
      g.beginPath(); g.moveTo(X(run[0].d), y1); for (const s of run) g.lineTo(X(s.d), Y(s.ground - g0)); g.lineTo(X(run.at(-1).d), y1); g.fillStyle = 'rgba(138,90,43,.45)'; g.fill();
      g.beginPath(); run.forEach((s, i) => g[i ? 'lineTo' : 'moveTo'](X(s.d), Y(s.ground - g0 + opt.clear))); g.setLineDash([4, 4]); g.strokeStyle = '#d98a00'; g.lineWidth = 1; g.stroke(); g.setLineDash([]);
    }
    run = [];
  };
  for (const s of all) if (s.ground == null) flush(); else run.push(s);
  flush();
  g.lineWidth = 3; g.lineCap = 'round';
  for (const leg of res.legs) { g.strokeStyle = leg.status === 'ok' ? '#2F80ED' : COLOUR[leg.status]; g.beginPath(); g.moveTo(X(leg.start), Y(leg.a.alt)); g.lineTo(X(leg.start + leg.len), Y(leg.b.alt)); g.stroke(); }
  const dots = [];
  g.textAlign = 'center';
  for (const leg of res.legs) if (leg.to >= 0) {
    const x = X(leg.start + leg.len), y = Y(leg.b.alt); dots.push({ i: leg.to, x, y });
    g.beginPath(); g.arc(x, y, sel === leg.to ? 9 : 7, 0, 7); g.fillStyle = '#1a73e8'; g.fill(); g.lineWidth = 2; g.strokeStyle = sel === leg.to ? ink : '#fff'; g.stroke();
    g.fillStyle = mute; g.fillText(String(leg.to + 1), x, y1 + 12);
  }
  g.fillText('H', x0, y1 + 12);
  prof = { dots, toAlt: (py) => lo + (hi - lo) * (y1 - py) / (y1 - y0) };
}
let profDrag = null, profHold = null;

// ---- Numbers and the waypoint list ----
const LABEL = { ok: 'Clear', low: 'Low', hit: 'Hits ground', unknown: 'No terrain data' };
function drawList() {
  const d = (m) => dist(m).join(' '), len = (m) => (m == null ? '–' : Math.round(CV.len(m)) + ' ' + UN.len());
  const count = (s) => res.legs.filter((l) => l.status === s).length;
  let verdict = 'Add a launch point and waypoints', cls = '';
  if (res.legs.length) {
    if (count('hit')) { verdict = 'Route hits the ground'; cls = 'hit'; }
    else if (count('low')) { verdict = 'Route passes closer than ' + len(opt.clear) + ' to the ground'; cls = 'low'; }
    else if (res.unknown) { verdict = DEM.busy ? 'Checking terrain…' : 'Terrain not fully checked'; cls = 'unknown'; }
    else { verdict = 'Route clears the ground'; cls = 'ok'; }
  }
  $('planverdict').textContent = verdict; $('planverdict').className = 'chip ' + cls;
  const secs = opt.speed > 0 ? res.length / opt.speed : 0;
  $('plansum').textContent = res.legs.length ? `${d(res.length)} · about ${Math.floor(secs / 60)} min ${Math.round(secs % 60)} s · lowest clearance ${len(res.minClear)}` : '';
  if (document.activeElement?.tagName === 'INPUT' && $('planrows').contains(document.activeElement)) return; // do not rebuild a box the pilot is typing in
  let h = '';
  if (plan.home) h += `<tr data-i="-2" class="${sel === -2 ? 'sel' : ''}"><td><b>H</b></td><td>Launch</td><td>–</td><td>–</td><td>–</td><td></td><td><button data-a="del" title="Remove the launch point">✕</button></td></tr>`;
  plan.wps.forEach((w, i) => {
    const leg = res.legs[i], g = groundAt(w.lat, w.lon), c = g == null || res.homeElev == null ? null : res.homeElev + w.alt - g;
    h += `<tr data-i="${i}" class="${sel === i ? 'sel' : ''}"><td><b>${i + 1}</b></td><td><input type="number" step="10" value="${Math.round(CV.len(w.alt))}" aria-label="Height of waypoint ${i + 1}"></td>` +
      `<td>${len(c)}</td><td>${leg ? d(leg.len) : '–'}</td><td>${leg ? Math.round(leg.bearing) % 360 + '°' : '–'}</td><td>${leg ? `<span class="pill ${leg.status}">${LABEL[leg.status]}</span>` : ''}</td>` +
      `<td><button data-a="ins" title="Insert a waypoint before this one">+</button><button data-a="up" title="Fly earlier"${i ? '' : ' disabled'}>↑</button><button data-a="down" title="Fly later"${i < plan.wps.length - 1 ? '' : ' disabled'}>↓</button><button data-a="del" title="Delete">✕</button></td></tr>`;
  });
  if (res.legs.length && plan.rth) { const l = res.legs.at(-1); h += `<tr><td>↩</td><td>Return</td><td>–</td><td>${d(l.len)}</td><td>${Math.round(l.bearing) % 360}°</td><td><span class="pill ${l.status}">${LABEL[l.status]}</span></td><td></td></tr>`; }
  setHTML($('planrows'), h || '<tr><td colspan="7" class="mute">Click the map or the 3D view. The first click sets the launch point; each one after that adds a waypoint.</td></tr>');
}

// ---- Buttons, pointer handling and the frame loop ----
function syncControls() {
  const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  set('planalt', Math.round(CV.len(opt.alt))); set('planmin', Math.round(CV.len(opt.clear))); set('planspd', Math.round(CV.spd(opt.speed)));
  for (const e of document.querySelectorAll('.planlen')) e.textContent = UN.len();
  $('planspdu').textContent = UN.spd();
  $('planrth').checked = plan.rth;
  $('planimg').textContent = opt.img === 'sat' ? 'Imagery: Satellite' : 'Imagery: Map';
  $('plandrag').textContent = opt.drag === 'move' ? 'Drag moves: Position' : 'Drag moves: Height';
  $('planundo').disabled = !undo.length;
  $('planhere').style.display = typeof Home !== 'undefined' && Home ? '' : 'none';
}

function initControls() {
  const num = (id, f) => { $(id).onchange = () => { const v = +$(id).value; if ($(id).value !== '' && Number.isFinite(v)) f(v); $(id).blur(); changed(); }; };
  const unlen = (v) => (imp() ? v / 3.28084 : v);
  $('planname').value = doc.name;
  $('planname').addEventListener('keydown', (e) => { if (e.key === 'Enter') savePlan(); });
  $('plansave').onclick = savePlan; $('planopen').onclick = openPlan; $('plandel').onclick = deletePlan; $('plannew').onclick = newPlan;
  window.addEventListener('hubplans', refreshSaved);
  num('planalt', (v) => { opt.alt = clamp(unlen(v), 5, 6000); });
  num('planmin', (v) => { opt.clear = clamp(unlen(v), 0, 1000); });
  num('planspd', (v) => { opt.speed = clamp(imp() ? v / 2.23694 : v / 3.6, 1, 150); });
  $('planrth').onchange = () => { remember(); plan.rth = $('planrth').checked; changed(); };
  $('planimg').onclick = () => { opt.img = opt.img === 'sat' ? 'map' : 'sat'; changed(); };
  $('plandrag').onclick = () => { opt.drag = opt.drag === 'move' ? 'alt' : 'move'; changed(); };
  $('planfit').onclick = frameRoute;
  $('plantop').onclick = () => { cam.yaw = 0; cam.pit = cam.pit > 1.4 ? 0.75 : 1.5; dirty3d = true; };
  $('planundo').onclick = () => { const s = undo.pop(); if (!s) return; Object.assign(plan, JSON.parse(s)); sel = -1; changed(); };
  $('planclear').onclick = () => { if (!(plan.home || plan.wps.length) || !confirm('Delete the whole route?')) return; remember(); plan.home = null; plan.wps = []; sel = -1; changed(); };
  $('planhere').onclick = () => { if (!Home) return; remember(); plan.home = { lat: Home.lat, lon: Home.lon }; sel = -2; frameRoute(); changed(); };
  $('planexp').onclick = () => {
    if (!plan.wps.length) return say('Add a waypoint first');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([toMission(plan)], { type: 'application/xml' }));
    a.download = 'route.mission'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $('planimp').onclick = () => $('planfile').click();
  $('planfile').onchange = async () => {
    const file = $('planfile').files[0]; $('planfile').value = '';
    if (!file) return;
    try {
      if (file.size > 1e6) throw new Error('That file is too large to be a mission.');
      const { plan: p, skipped } = fromMission(await file.text());
      remember();
      const home = p.home || plan.home;
      Object.assign(plan, p, { home: home || { lat: p.wps[0].lat, lon: p.wps[0].lon } });
      sel = -1; res = analyse(plan, groundAt, opt.clear); frameRoute(); changed();
      const notes = [];
      if (!p.home) notes.push(home ? 'The file has no launch point, so yours was kept' : 'The file has no launch point, so it was put at waypoint 1: drag H to where you will take off');
      if (skipped.length) notes.push('Not supported: ' + [...new Set(skipped)].join(', '));
      say('Loaded ' + p.wps.length + (p.wps.length === 1 ? ' waypoint' : ' waypoints') + (notes.length ? '. ' + notes.join('. ') : ''), 9000);
    } catch (e) { say(e.message, 8000); }
  };

  $('planrows').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-i]'); if (!tr) return;
    const i = +tr.dataset.i, a = e.target.dataset.a;
    if (a === 'del') removePoint(i);
    else if (a === 'up' || a === 'down') { const j = i + (a === 'up' ? -1 : 1); remember(); [plan.wps[i], plan.wps[j]] = [plan.wps[j], plan.wps[i]]; sel = j; changed(); }
    else if (a === 'ins') {
      if (plan.wps.length >= MAX_WPS) return say('INAV missions hold at most ' + MAX_WPS + ' waypoints');
      const w = plan.wps[i], p = i ? plan.wps[i - 1] : plan.home || w;
      remember(); plan.wps.splice(i, 0, { lat: (p.lat + w.lat) / 2, lon: (p.lon + w.lon) / 2, alt: i ? Math.round((p.alt + w.alt) / 2) : w.alt }); sel = i; changed();
    } else if (e.target.tagName !== 'INPUT') { sel = i; dirtyAll = true; }
  });
  $('planrows').addEventListener('change', (e) => {
    const i = +e.target.closest('tr').dataset.i, v = +e.target.value;
    if (e.target.value !== '' && Number.isFinite(v)) { remember(); setAlt(i, unlen(v)); sel = i; }
    e.target.blur(); changed();
  });
  $('planrows').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

  // the 3D view: drag to turn, right-drag to slide, wheel or pinch to zoom, click the ground to add, drag a number to move it
  const box = $('plan3d'), pts = new Map();
  let drag = null, pinch = 0;
  const at = (e) => { const r = box.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const zoom = (f) => { cam.dist = clamp(cam.dist * f, 150, 60000); dirty3d = true; };
  box.addEventListener('contextmenu', (e) => e.preventDefault());
  box.addEventListener('wheel', (e) => { e.preventDefault(); zoom(Math.exp(e.deltaY * 0.0012)); }, { passive: false });
  box.addEventListener('pointerdown', (e) => {
    if (!org || !basis) return;
    box.setPointerCapture(e.pointerId); box.focus({ preventScroll: true });
    const [x, y] = at(e); pts.set(e.pointerId, [x, y]);
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); drag = { kind: 'two', x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 }; return; }
    let hit = null;
    for (const m of handles) { const d = Math.hypot(m.x - x, m.y - y); if (d < (e.pointerType === 'touch' ? 26 : 16) && (!hit || d < hit.d)) hit = { ...m, d }; }
    if (hit && e.button === 0) { sel = hit.i; drag = { kind: 'point', i: hit.i, x, y, sx: x, sy: y, moved: false, before: snapshot(), dx: hit.x - x, dy: hit.y - y }; dirtyAll = true; }
    else drag = { kind: e.button === 2 || e.button === 1 || e.ctrlKey ? 'pan' : 'turn', x, y, sx: x, sy: y, moved: false, button: e.button };
  });
  const pan = (dx, dy) => {
    const k = 2 * cam.dist * Math.tan(FOV / 2) / wsize()[1], s = Math.sin(cam.yaw), c = Math.cos(cam.yaw), up = dy / Math.max(0.35, Math.sin(cam.pit));
    cam.tx += (-dx * c + up * s) * k; cam.tz += (dx * s + up * c) * k;
  };
  box.addEventListener('pointermove', (e) => {
    if (!drag || !pts.has(e.pointerId)) return;
    const [x, y] = at(e); pts.set(e.pointerId, [x, y]);
    if (drag.kind === 'two') {
      if (pts.size < 2) return;
      const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]), mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      if (d > 0) zoom(pinch / d); pan(mx - drag.x, my - drag.y); pinch = d; drag.x = mx; drag.y = my; return;
    }
    if (!drag.moved && Math.hypot(x - drag.sx, y - drag.sy) < 5) return;
    const dx = x - drag.x, dy = y - drag.y; drag.x = x; drag.y = y; drag.moved = true; dirty3d = true;
    if (drag.kind === 'turn') { cam.yaw += dx * 0.006; cam.pit = clamp(cam.pit + dy * 0.006, 0.06, 1.55); }
    else if (drag.kind === 'pan') pan(dx, dy);
    else {
      const p = pointOf(drag.i);
      if (drag.i !== -2 && (opt.drag === 'alt') !== e.shiftKey) { const [wx, wz] = toW(p.lat, p.lon), c = camSpace([wx, wpY(p), wz]); if (c[2] > 1) setAlt(drag.i, p.alt - dy * 2 * c[2] * Math.tan(FOV / 2) / wsize()[1] / Math.max(0.3, Math.cos(cam.pit))); }
      else {
        const hit = drag.i === -2 ? pickGround(x + drag.dx, y + drag.dy) : pickPlane(x + drag.dx, y + drag.dy, wpY(p));
        if (hit) { const q = toLL(...hit); if (Math.abs(q.lat) <= 85) { p.lat = q.lat; p.lon = q.lon; changed(); } }
      }
    }
  });
  const end = (e) => {
    if (!pts.delete(e.pointerId) || !drag) return;
    if (drag.kind === 'point' && drag.moved) remember(drag.before);
    else if (drag.kind === 'turn' && !drag.moved && e.type === 'pointerup' && drag.button === 0) { const hit = pickGround(drag.sx, drag.sy); if (hit) { const q = toLL(...hit); addPoint(q.lat, q.lon); } }
    drag = null; dirtyAll = true;
  };
  box.addEventListener('pointerup', end); box.addEventListener('pointercancel', end);
  box.addEventListener('keydown', (e) => { if ((e.key === 'Delete' || e.key === 'Backspace') && sel !== -1) { e.preventDefault(); removePoint(sel); } });

  const c = $('planprof'), py = (e) => e.clientY - c.getBoundingClientRect().top;
  c.addEventListener('pointerdown', (e) => {
    if (!prof) return;
    const x = e.clientX - c.getBoundingClientRect().left, y = py(e), hit = prof.dots.find((d) => Math.hypot(d.x - x, d.y - y) < 18);
    if (!hit) return;
    c.setPointerCapture(e.pointerId); remember(); profDrag = sel = hit.i; dirtyAll = true;
  });
  c.addEventListener('pointermove', (e) => { if (profDrag != null && prof) setAlt(profDrag, prof.toAlt(py(e))); });
  const stop = () => { if (profDrag != null) { profDrag = null; dirtyAll = true; } };
  c.addEventListener('pointerup', stop); c.addEventListener('pointercancel', stop);
}

let started = false, failed = '', demSeen = -1, shown = '', lastDem = 0, note = '';
function start() {
  started = true;
  initControls();
  try { initGL(); } catch (e) { failed = '3D view unavailable: ' + e.message; }
}
function frame(now) {
  requestAnimationFrame(frame);
  if (view !== 'plan') { shown = ''; return; }
  if (!started) start();
  // somewhere to look: the route, else the aircraft, else the same default as the Offline map
  if (!shown) {
    const p = plan.home || plan.wps[0], here = typeof Home !== 'undefined' && Home ? [Home.lat, Home.lon] : P.length ? P.at(-1) : [64.8378, -147.7164];
    initMap(p ? [p.lat, p.lon] : here);
    if (pm) { quiet = true; pm.invalidateSize(); quiet = false; }
    if (!org) { if (p) frameRoute(); else setOrigin(here[0], here[1]); }
    dirtyAll = true; refreshSaved();
  }
  const [w, h] = wsize(), dpr = window.devicePixelRatio || 1;
  const look = [cfg.units, document.documentElement.dataset.mode, w, h, !!(typeof Home !== 'undefined' && Home)].join();
  if (look !== shown) { shown = look; dirtyAll = true; for (const id of ['plangl', 'planov']) { $(id).width = Math.round(w * dpr); $(id).height = Math.round(h * dpr); } if (pm) { quiet = true; pm.invalidateSize(); quiet = false; } }
  if (DEM.ver !== demSeen && now - lastDem > 200) { demSeen = DEM.ver; lastDem = now; dirtyAll = true; }
  if (dirtyAll) {
    dirtyAll = false; dirty3d = true;
    res = analyse(plan, groundAt, opt.clear);
    syncControls(); drawState(); drawList(); drawProfile(); if (profDrag == null) mapRefresh();
  }
  wantDem();
  if (w < 2 || h < 2) return;
  if (gl && !gl.isContextLost()) {
    updateCamera(); buildMesh(); wantImagery(now);
    if (dirty3d) {
      dirty3d = false;
      cam.ty = yAt(cam.tx, cam.tz); updateCamera(); // the view turns around the ground in the middle of it
      drawScene(); drawOverlay();
    }
  }
  const g = org && groundAt(toLL(cam.tx, cam.tz).lat, toLL(cam.tx, cam.tz).lon);
  const msg = failed || (g == null ? (DEM.busy ? 'Loading terrain…' : 'No terrain data here yet. The hub needs internet once, or save the area in Offline › Terrain.') : TEX.busy ? 'Loading imagery…' : '');
  if (msg !== note) { note = msg; $('plannote').textContent = msg; $('plannote').style.display = msg ? '' : 'none'; }
}
requestAnimationFrame(frame);
})();
