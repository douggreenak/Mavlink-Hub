'use strict';
// The Plan tab: lay out waypoints on the real terrain, in 3D and on a flat map, and check the route clears the ground.
// Planning only: nothing here is ever sent to the aircraft. A route leaves the dashboard as an INAV mission file.
// Loaded after the dashboard's own script, whose terrain (DEM), matrices, units and map helpers it uses.
(function () {

// The route's own sums are in plan-core.js, loaded before this.
const WHERE = window.CLOUD ? 'to the cloud' : 'on the hub';
const C = window.PlanCore, { MAX_WPS, KINDS, kindOf, isHeight, field, metres, bearing } = C;
const R_M = 111320, RAD = Math.PI / 180;

// ---- State ----
const plan = { home: null, wps: [], end: null, rth: true, land: false, laps: 1, smooth: true };
const opt = { alt: 100, clear: 30, speed: 18, bank: 35, loiter: 75, climb: 20, windFrom: 0, wind: 0, endure: 0, aircraft: 'altus', weight: 900, packs: 2, mah: 1300, amps: 5, extra: 11, img: 'sat', drag: 'move', show: 'both' };
// What the sums need from those settings.
// A forecast picked in the cloud planner (weather.js, which the hub does not have) takes the place of the typed-in wind.
const wx = () => window.planWeather?.active || null;
const windy = () => !!wx() || opt.wind > 0;
const sums = () => ({ speed: opt.speed, bank: opt.bank, loiter: opt.loiter, climb: opt.climb, wind: wx()?.wind || { from: opt.windFrom, speed: opt.wind } });
let adding = 'wp';          // what the next click places
let placingEnd = false;     // the next click says where the flight finishes
// Which saved plan on the hub this route came from: its name, version stamp, and the route as it was saved.
// `want` is the name it should be saved under: it differs from `name` until a new or changed name has been saved.
const doc = { name: '', id: '', base: 0, snap: '', want: '' };
try { const s = JSON.parse(localStorage.getItem('plan') || '{}'); if (s.plan) Object.assign(plan, s.plan); if (s.opt) { if (s.opt.weight === 950 && s.opt.extra == null) delete s.opt.weight; Object.assign(opt, s.opt); } if (s.doc) Object.assign(doc, s.doc); } catch (e) {}
// a damaged saved route must not take the whole tab down with it
if (!Array.isArray(plan.wps) || !plan.wps.every((w) => w && Number.isFinite(w.lat) && Number.isFinite(w.lon) && Number.isFinite(w.alt))) plan.wps = [];
if (plan.home && !(Number.isFinite(plan.home.lat) && Number.isFinite(plan.home.lon))) plan.home = null;
plan.end = C.cleanEnd(plan.end);
for (const [k, lo, hi, def] of [['alt', 5, 6000, 100], ['clear', 0, 1000, 30], ['speed', 1, 150, 18], ['bank', 5, 60, 35], ['loiter', 20, 1000, 75], ['climb', 3, 60, 20], ['windFrom', 0, 360, 0], ['wind', 0, 100, 0], ['endure', 0, 1000, 0], ['weight', 300, 3000, 900], ['packs', 1, 6, 2], ['mah', 300, 10000, 1300], ['amps', 1, 30, 5], ['extra', 0, 60, 11]])
  opt[k] = Number.isFinite(opt[k]) ? Math.min(hi, Math.max(lo, opt[k])) : def;
if (typeof doc.name !== 'string' || typeof doc.id !== 'string' || typeof doc.want !== 'string' || !Number.isFinite(doc.base)) Object.assign(doc, { name: '', id: '', base: 0, snap: '', want: '' });
const undo = [], redo = [];
let redoFor = '';           // the route that the redo steps follow on from
const picked = new Set();   // waypoints selected together (the objects themselves, so they stay selected when reordered)
let saved = [], binned = []; // the hub's list of saved plans, and of deleted or replaced ones
let choosing = true;        // the list of plans is showing, not a plan
let fitNext = false;        // frame the route once the views are on screen
let sel = -1;               // selected waypoint, -2 = the launch point, -3 = the end point
let res = C.analyse(plan, () => null);
let dirty3d = true, dirtyAll = true;

const snapshot = () => JSON.stringify(plan);
const remember = (s = snapshot()) => { if (undo.at(-1) !== s) undo.push(s); if (undo.length > 60) undo.shift(); };
function changed() { dirtyAll = true; autosaveSoon(); if (redo.length && snapshot() !== redoFor) redo.length = 0; try { localStorage.setItem('plan', JSON.stringify({ plan, opt, doc })); } catch (e) {} }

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
// A landing circuit is placed by its touchdown point, so its handle sits on the ground.
const markY = (p) => (kindOf(p) === 'approach' ? yAt(...toW(p.lat, p.lon)) : wpY(p));

function setOrigin(lat, lon) {
  const mid = org && mesh.R ? toLL(mesh.cx, mesh.cz) : null;
  org = { lat, lon }; cam.tx = cam.tz = 0;
  if (mid) [mesh.cx, mesh.cz] = toW(mid.lat, mid.lon); mesh.key = ''; dirtyAll = true;
}
let viewSize = [0, 0];     // measured once a frame: asking the page for it forces a layout, and drawing asks for every point
const wsize = () => viewSize;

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
  if (mesh.Ro) { // and coarse ones for the distance, out to the haze
    const c = toLL(mesh.cx - mesh.Ro, mesh.cz + mesh.Ro), d = toLL(mesh.cx + mesh.Ro, mesh.cz - mesh.Ro);
    const [u0, v0] = demTileOf(9, c.lat, c.lon), [u1, v1] = demTileOf(9, d.lat, d.lon);
    for (let x = u0; x <= u1 && x - u0 < 12; x++) for (let y = v0; y <= v1 && y - v0 < 12; y++) need.set('9/' + x + '/' + y, [9, x, y]);
  }
  // the route itself is checked against the finest tiles, whatever the view is zoomed to
  if (plan.home) add(12, plan.home.lat, plan.home.lon);
  if (plan.end) add(12, plan.end.lat, plan.end.lon);
  for (const leg of res.legs) if (res.length < 200000) for (let k = 0; k < leg.samples.length; k += 10) add(12, leg.samples[k].lat, leg.samples[k].lon);
  for (const w of plan.wps) add(12, w.lat, w.lon);
  for (const [zz, x, y] of need.values()) { if (DEM.busy >= 6) break; demLoad(zz, x, y); }
}

// Three pictures, one over another: coarse out to the haze, finer across the middle, sharpest where the view is aimed.
const TEX = { layers: [0, 1, 2].map(() => ({ key: '', cv: null, cx: null, tex: null, geo: null, next: null, need: [], dirty: false, since: 0 })), imgs: new Map(), busy: 0, last: 0 };
function wantImagery(now) {
  const R = mesh.R; if (!R) return;
  const layer = opt.img === 'sat' ? 'sat' : 'street', maxZ = layer === 'sat' ? 17 : 18;
  const views = [[mesh.cx, mesh.cz, mesh.Ro], [mesh.cx, mesh.cz, R], [cam.tx, cam.tz, clamp(cam.dist * 0.6, 250, R * 0.5)]];
  const want = new Set();
  TEX.layers.forEach((t, n) => {
    const [x, z, half] = views[n];
    const zm = clamp(Math.floor(Math.log2(7 * 40075017 * Math.cos(org.lat * RAD) / (2 * half))), 3, maxZ);
    const c = toLL(x - half, z + half), [tx0, ty0] = demTileOf(zm, c.lat, c.lon), key = layer + '/' + zm + '/' + tx0 + '/' + ty0;
    if (t.key !== key) {
      t.key = key; t.dirty = true; t.since = now; t.tx0 = tx0; t.ty0 = ty0; t.need = [];
      for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) if (tx0 + i >= 0 && ty0 + j >= 0 && tx0 + i < 2 ** zm && ty0 + j < 2 ** zm) t.need.push([tx0 + i, ty0 + j, layer + '/' + zm + '/' + (tx0 + i) + '/' + (ty0 + j)]);
      t.next = [v3dTileLat(zm, ty0), v3dTileLon(zm, tx0), v3dTileLat(zm, ty0 + 8), v3dTileLon(zm, tx0 + 8)]; // north, west, south, east
    }
    for (const [, , k] of t.need) want.add(k);
  });
  for (const k of want) {
    if (TEX.busy >= 12) break;
    const old = TEX.imgs.get(k);
    if (old && !(old.s === 'fail' && now - old.at > 30000)) continue;
    const e = { img: new Image(), s: 'load', at: 0 }; TEX.imgs.set(k, e); TEX.busy++;
    const done = () => { TEX.busy--; for (const t of TEX.layers) if (t.need.some((q) => q[2] === k)) t.dirty = true; };
    e.img.crossOrigin = 'anonymous'; // the cloud site sends tile requests on to their publishers; the 3D view may only use them this way
    e.img.onload = () => { e.s = 'ok'; done(); };
    // not to be had as asked (no internet, not saved at this level): make it from what is saved
    e.img.onerror = () => {
      const [l, z, x, y] = k.split('/');
      savedTile(l, +z, +x, +y).then((r) => {
        if (r) { e.img = r.img; e.s = 'ok'; if (r.other) sayOther(r.other); } else { e.s = 'fail'; e.at = performance.now(); }
        done();
      });
    };
    e.img.src = '/tiles/' + k;
  }
  if (TEX.imgs.size > 900) for (const k of [...TEX.imgs.keys()]) if (!want.has(k) && TEX.imgs.get(k).s !== 'load') TEX.imgs.delete(k);
  if (now - TEX.last < 250 || !TEX.layers.some((t) => t.dirty)) return;
  TEX.last = now;
  for (const t of TEX.layers) {
    if (!t.dirty) continue;
    const got = t.need.map(([x, y, k]) => [x, y, TEX.imgs.get(k)]);
    // swapping in a half-loaded picture shows as blocks popping in, so what is there stays for a moment
    if (t.geo && got.some(([, , e]) => !e || e.s === 'load') && now - t.since < 2500) continue;
    t.dirty = false;
    if (t.geo && !got.some(([, , e]) => e && e.s === 'ok')) continue; // nothing came (no internet): keep the old one
    t.cx.clearRect(0, 0, 2048, 2048);
    for (const [x, y, e] of got) if (e && e.s === 'ok') t.cx.drawImage(e.img, (x - t.tx0) * 256, (y - t.ty0) * 256);
    t.geo = t.next;
    gl.bindTexture(gl.TEXTURE_2D, t.tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, t.cv); gl.generateMipmap(gl.TEXTURE_2D);
    dirty3d = true;
  }
}

// ---- Terrain mesh and drawing ----
const N = 220;
function buildMesh() {
  const want = clamp(cam.dist * 1.6, 1500, 40000);
  const moved = Math.hypot(cam.tx - mesh.cx, cam.tz - mesh.cz) > mesh.R * 0.3 || want > mesh.R * 1.3 || want < mesh.R / 1.6;
  if (!mesh.R || moved) { mesh.cx = cam.tx; mesh.cz = cam.tz; mesh.R = want; mesh.Ro = clamp(want * 6, 14000, 90000); }
  const key = [mesh.cx, mesh.cz, mesh.R, DEM.ver, base()].join('|');
  if (key === mesh.key) return;
  mesh.key = key; dirty3d = true;
  const S = N + 1;
  // most of the grid covers the middle (R); the rest widens quickly to the outer edge (Ro)
  const spread = (i) => { const u = i / N * 2 - 1, a = Math.abs(u), k = 0.72, t = (a - k) / (1 - k); return Math.sign(u) * (a <= k ? a / k * mesh.R : mesh.R + (mesh.Ro - mesh.R) * (0.25 * t + 0.75 * t * t)); };
  const X = Array.from({ length: S }, (_, i) => mesh.cx + spread(i)), Z = Array.from({ length: S }, (_, j) => mesh.cz + spread(j));
  const h = new Float32Array(S * S), col = [], nrm = new Float32Array(S * S * 3);
  const found = []; let sum = 0, known = 0;
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) { const p = toLL(X[i], Z[j]), g = groundAt(p.lat, p.lon); found.push(g); if (g != null) { sum += g; known++; } }
  const level = known ? sum / known : base();
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    const k = j * S + i, a = found[k] ?? level;
    h[k] = a - base();
    col[k] = a < 1 ? V3D_WATER : a < 300 ? v3dLerp(V3D_LOW, V3D_MID, a / 300) : a < 1000 ? v3dLerp(V3D_MID, V3D_HI, (a - 300) / 700) : v3dLerp(V3D_HI, V3D_ROCK, clamp((a - 1000) / 1000, 0, 1));
  }
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    const i0 = Math.max(0, i - 1), i1 = Math.min(N, i + 1), j0 = Math.max(0, j - 1), j1 = Math.min(N, j + 1);
    const dx = (h[j * S + i1] - h[j * S + i0]) / (X[i1] - X[i0]), dz = (h[j1 * S + i] - h[j0 * S + i]) / (Z[j1] - Z[j0]), l = Math.hypot(dx, 1, dz);
    nrm.set([-dx / l, 1 / l, -dz / l], (j * S + i) * 3);
  }
  const tris = new Float32Array(N * N * 6 * 9); let o = 0;
  const put = (i, j) => { const k = j * S + i; tris[o++] = X[i]; tris[o++] = h[k]; tris[o++] = Z[j]; tris.set(col[k], o); o += 3; tris.set(nrm.subarray(k * 3, k * 3 + 3), o); o += 3; };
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
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic'); // keeps the ground sharp seen at a slant
  for (const t of TEX.layers) {
    t.cv = t.cv || document.createElement('canvas'); t.cv.width = t.cv.height = 2048; t.cx = t.cv.getContext('2d'); t.key = ''; t.geo = null;
    t.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    gl.generateMipmap(gl.TEXTURE_2D);
  }
  if (c.dataset.watched) return;   // once: initGL runs again each time the context comes back
  c.dataset.watched = '1';
  c.addEventListener('webglcontextlost', (e) => e.preventDefault());
  c.addEventListener('webglcontextrestored', () => { try { mesh.key = ''; initGL(); dirtyAll = true; } catch (e) {} });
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
  gl.uniform1f(L.uFa, cam.dist + mesh.Ro * 0.25); gl.uniform1f(L.uFb, cam.dist * 0.5 + mesh.Ro * 0.92); // the haze closes before the land ends
  const textured = TEX.layers.some((t) => t.geo);
  TEX.layers.forEach((t, n) => {
    const s = n ? String(n + 1) : '';
    gl.activeTexture(gl.TEXTURE0 + n); gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.uniform1i(L['uTex' + s], n); gl.uniform1f(L['uTexMix' + s], t.geo ? 1 : 0);
    if (t.geo) { const [x0, z0] = toW(t.geo[0], t.geo[1]), [x1, z1] = toW(t.geo[2], t.geo[3]); gl.uniform4fv(L['uTR' + s], [x0, z0, x1 - x0, z0 - z1]); }
  });
  gl.activeTexture(gl.TEXTURE0);
  if (!G.buf.n) return;
  gl.bindBuffer(gl.ARRAY_BUFFER, G.buf.buf);
  for (let i = 0; i < 3; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 36, i * 12); }
  gl.uniformMatrix4fv(L.uM, false, M4.id()); gl.uniform1f(L.uLit, textured ? 0.6 : 1); gl.uniform1f(L.uAlpha, 1); gl.uniform1f(L.uGrain, 1);
  gl.drawArrays(gl.TRIANGLES, 0, G.buf.n);
}

// The route, drawn over the terrain: line, shadow on the ground, stalks and numbered handles.
const COLOUR = { ok: '#35d07f', low: '#ffb020', hit: '#ff4d42', unknown: '#c9d1da', hidden: '#c56bff' };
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
  sight(); // marks the parts the launch point cannot see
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
      const s = pts[k].s, ground = s.clear == null ? 'unknown' : s.excused ? 'ok' : s.clear <= 0 ? 'hit' : s.clear < opt.clear ? 'low' : 'ok';
      const st = ground === 'ok' && s.hidden ? 'hidden' : ground;
      g.lineWidth = 3; g.strokeStyle = COLOUR[st]; line3d(g, pts[k - 1].p, pts[k].p);
    }
    if (leg.to === -1) { const end = pts.at(-1); g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,.8)'; line3d(g, end.ground, end.p); } // down to land
  }
  g.setLineDash([]); g.font = '600 12px Roboto,"Segoe UI",system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  const marker = (i, point, label, fill) => {
    const [x, z] = toW(point.lat, point.lon), gy = yAt(x, z), alt = point.alt, y = i === -2 ? gy : markY(point), s = project([x, y, z]); if (!s) return;
    if (i !== -2) { g.lineWidth = 1.5; g.strokeStyle = 'rgba(255,255,255,.8)'; line3d(g, [x, gy, z], [x, y, z]); }
    const on = sel === i || (i >= 0 && picked.has(plan.wps[i]));
    g.beginPath(); g.arc(s[0], s[1], sel === i ? 14 : plan.wps.length > 40 ? 7 : 11, 0, 7); g.fillStyle = fill; g.fill();
    g.lineWidth = sel === i ? 3 : on ? 2.5 : 1; g.strokeStyle = sel === i ? '#fff' : on ? '#ffd84a' : '#10161f'; g.stroke();
    g.fillStyle = '#fff'; if (sel === i || plan.wps.length <= 40 || i < 0) g.fillText(label, s[0], s[1] + 0.5);
    if (sel === i && i >= 0) { const t = Math.round(CV.len(alt)) + ' ' + UN.len(), tw = g.measureText(t).width + 12; g.fillStyle = 'rgba(10,14,20,.8)'; g.fillRect(s[0] - tw / 2, s[1] - 38, tw, 18); g.fillStyle = '#fff'; g.fillText(t, s[0], s[1] - 29); }
    handles.push({ i, x: s[0], y: s[1] });
  };
  if (plan.home) marker(-2, plan.home, 'H', '#1e8e3e');
  plan.wps.forEach((p, i) => marker(i, p, String(i + 1), kindOf(p) === 'wp' ? '#1a73e8' : kindOf(p) === 'over' ? '#00838f' : '#7b1fa2'));
  if (C.endOf(plan)) marker(-3, plan.end, 'E', '#c2410c');
  // north arrow
  g.save(); g.translate(w - 28, 28); g.beginPath(); g.arc(0, 0, 18, 0, 7); g.fillStyle = 'rgba(10,14,20,.6)'; g.fill(); g.rotate(-cam.yaw);
  g.beginPath(); g.moveTo(0, -14); g.lineTo(5, 0); g.lineTo(-5, 0); g.fillStyle = '#ff4d42'; g.fill(); g.fillStyle = '#fff'; g.fillText('N', 0, 8); g.restore();
}

// ---- Editing ----
// Where a new item goes: at the end, but ahead of a landing circuit, which has to stay last.
const endIndex = () => { const l = plan.wps.at(-1); return l && kindOf(l) === 'approach' ? plan.wps.length - 1 : plan.wps.length; };
function addPoint(lat, lon) {
  if (Math.abs(lat) > 85 || Math.abs(lon) > 180) return;
  if (!plan.home) { remember(); plan.home = { lat, lon }; sel = -2; say('Launch point set. Click again to add waypoints.', 5000); }
  else if (placingEnd) return setEnd(lat, lon);
  else {
    if (plan.wps.length >= MAX_WPS) return say('A plan holds at most ' + MAX_WPS + ' items');
    let at = endIndex();
    if (adding === 'approach' && at < plan.wps.length) return say('This plan already has a landing circuit');
    remember();
    const prev = at ? plan.wps[at - 1] : plan.home, w = { lat, lon, alt: at ? prev.alt : opt.alt };
    if (adding !== 'wp') {
      w.kind = adding;
      for (const n in KINDS[adding].fields) w[n] = KINDS[adding].fields[n].def;
      // point the new pattern the way the aircraft is already going; land into the wind when there is some
      if ('course' in w) w.course = Math.round(adding === 'approach' && opt.wind > 0 ? opt.windFrom : bearing(prev, w)) % 360;
      say(KINDS[adding].name + ' added. Its settings are under the map.', 5000);
      adding = 'wp';
    }
    plan.wps.splice(at, 0, w); sel = at;
  }
  if (!org) setOrigin(lat, lon);
  changed();
}
const pointOf = (i) => (i === -2 ? plan.home : i === -3 ? plan.end : plan.wps[i]);
// Finish somewhere other than the launch point. It starts at the height of the last waypoint.
function setEnd(lat, lon, alt = plan.end?.alt ?? plan.wps.at(-1)?.alt ?? opt.alt, drop = -1) { // drop: a waypoint that becomes the end point
  if (plan.wps.some((w) => kindOf(w) === 'approach')) { placingEnd = false; return say('A landing circuit already ends this flight'); }
  remember(); if (drop >= 0) plan.wps.splice(drop, 1); plan.end = { lat, lon, alt }; plan.rth = false; placingEnd = false; picked.clear(); sel = -3; $('planitem')._h = null;
  if (!org) setOrigin(lat, lon);
  changed();
}
// What happens when the last waypoint is done: 'home', 'land', 'circle', 'point' or 'pointland'.
function setFinish(v) {
  const toPoint = v === 'point' || v === 'pointland';
  remember(); plan.land = v === 'land' || v === 'pointland'; plan.rth = v === 'home' || v === 'land';
  if (!toPoint) { plan.end = null; placingEnd = false; if (sel === -3) sel = -1; }
  else if (!plan.end) { placingEnd = true; adding = 'wp'; say(plan.home ? 'Click where the flight should end' : 'Click to set the launch point, then where the flight should end', 6000); }
  changed();
}
function removePoint(i) {
  remember();
  if (i === -2) plan.home = null;
  else if (i === -3) { plan.end = null; plan.rth = true; plan.land = false; } // back to returning home
  else plan.wps.splice(i, 1);
  if (!plan.wps.length) plan.laps = 1;
  sel = -1; changed();
}
const setAlt = (i, m) => { pointOf(i).alt = Math.round(clamp(m, -100, 6000)); changed(); };

function frameRoute() {
  const pts = [plan.home, ...plan.wps, C.endOf(plan)].filter(Boolean);
  if (!pts.length) return;
  const lats = pts.map((p) => p.lat), lons = pts.map((p) => p.lon);
  const lat = (Math.min(...lats) + Math.max(...lats)) / 2, lon = (Math.min(...lons) + Math.max(...lons)) / 2;
  const span = metres({ lat: Math.min(...lats), lon: Math.min(...lons) }, { lat: Math.max(...lats), lon: Math.max(...lons) });
  setOrigin(lat, lon); cam.dist = clamp(span * 1.5, 1800, 60000); mesh.R = 0;
  if (pm) { quiet = true; pm.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lon])).pad(0.3), { animate: false, maxZoom: 15 }); quiet = false; }
}

// ---- Cloud flight plans: what the cloud site holds, and copying them onto the hub to fly without internet ----
let cloudBusy = false, cloudView = null;
const CLOUD_TAG = { new: 'Not downloaded', saved: 'On this hub', update: 'Newer in the cloud', differs: 'This hub has its own version' };
function drawCloud(v) {
  cloudView = v;
  $('cloudcard').style.display = v && v.enabled ? '' : 'none';
  if (!v || !v.enabled) return;
  const site = v.url.replace(/^https?:\/\//, '');
  $('cloudmsg').textContent = !v.connected ? `Make plans anywhere at ${site} and fly them from here.`
    : v.error || (v.plans.length ? '' : `No plans in the cloud yet. Make one at ${site}.`);
  $('cloudmsg').style.display = $('cloudmsg').textContent ? '' : 'none';
  $('cloudbar').style.display = v.connected ? '' : 'none';
  $('cloudlogin').style.display = v.connected && !/Log in again/.test(v.error) ? 'none' : '';
  $('cloudwhen').textContent = v.connected && v.checked ? 'Checked ' + new Date(v.checked).toLocaleString() : '';
  setHTML($('cloudlist'), v.plans.map((p) => `<li><b>${esc(p.name)}</b><span class="mute">${p.waypoints} wp · ${CLOUD_TAG[p.status]}</span>` +
    (p.status === 'saved' ? '' : `<button class="chip" data-id="${p.id}"${cloudBusy ? ' disabled' : ''}>${p.status === 'update' ? 'Update' : p.status === 'differs' ? 'Replace' : 'Download'}</button>`) + '</li>').join(''));
  $('cloudall').disabled = cloudBusy || !v.plans.some((p) => p.status === 'new' || p.status === 'update');
}
async function logoutCloud() {
  if (!confirm('Log this hub out of the cloud? Plans already downloaded stay.')) return;
  const v = await hub('/cloud/logout', {}); if (v.enabled !== undefined) drawCloud(v);
}
async function refreshCloud(ask) {
  if (window.CLOUD) return;
  const seen = await hub('/cloud'); if (seen.enabled !== undefined) drawCloud(seen);
  if (!ask || !seen.connected) return;
  const v = await hub('/cloud?refresh'); if (v.enabled !== undefined) drawCloud(v);
}
// Save the map tiles, terrain, buildings and airspace around a route, using the hub's ordinary offline download.
const routePoints = (p) => [p.home, ...p.wps, C.endOf(p)].filter(Boolean);
function areaQuery(p, layer) {
  const pts = routePoints(p);
  if (!pts.length) return '';
  const lats = pts.map((q) => q.lat), lons = pts.map((q) => q.lon), pad = 0.015, wide = pad / Math.max(0.2, Math.cos(lats[0] * RAD));
  const f = (v) => v.toFixed(3);
  return `layer=${layer}&w=${f(Math.min(...lons) - wide)}&s=${f(Math.min(...lats) - pad)}&e=${f(Math.max(...lons) + wide)}&n=${f(Math.max(...lats) + pad)}&z0=8&extras=terrain,airspace,buildings`;
}
async function saveMaps(p, say_, layer = 'sat') {
  const area = areaQuery(p, layer);
  if (!area) return '';
  let r; // less close-up detail for a route too big for one download
  for (let z1 = 16; z1 >= 12; z1--) { r = await hub('/precache?' + area + '&z1=' + z1, {}); if (!/limit is/.test(r.error || '')) break; }
  if (r.error) return 'Maps not saved: ' + r.error.replace(/\.$/, '') + '. Use the Offline tab for this area';
  for (let lost = 0; ;) {
    await new Promise((done) => setTimeout(done, 1500));
    const st = await hub('/precache/status');
    if (st.running === undefined) { if (++lost > 5) return 'Lost the connection to the hub while saving maps'; continue; }
    lost = 0;
    if (!st.running) return st.cancel ? 'Saving the maps was stopped' : st.failed ? `${st.failed} map files could not be saved. Is the hub computer online?` : '';
    say_(st.done, st.total);
  }
}
const imagery = () => (opt.img === 'sat' ? 'sat' : 'street');
// Whether what the route on screen needs is already on the hub, said on the button that saves it.
let offKey = '', offTimer = 0, offSaving = false;
function checkOffline(again) {
  const b = $('planoffline');
  if (window.CLOUD || offSaving) return;
  const area = areaQuery(plan, imagery());
  b.style.display = area ? '' : 'none';
  if (again) offKey = '';
  if (!area || area === offKey) return;
  offKey = area; b.textContent = 'Save maps for offline'; b.disabled = false; b.classList.remove('done');
  clearTimeout(offTimer);
  offTimer = setTimeout(async () => {
    let r;
    for (let z1 = 16; z1 >= 12; z1--) { r = await hub('/precache/plan?' + area + '&z1=' + z1); if (!(r.limit > 0 && r.total > r.limit)) break; }
    if (area !== offKey || offSaving) return;
    const saved = r.missing === 0 && (!r.terrain || r.terrain.missing === 0);
    b.textContent = saved ? '✓ Maps saved for offline' : 'Save maps for offline';
    b.classList.toggle('done', saved); b.disabled = saved;
  }, 800);
}
async function saveOffline() {
  if (offSaving) return;
  const b = $('planoffline'); offSaving = true; b.disabled = true; b.textContent = 'Saving maps…';
  const why = await saveMaps(plan, (n, of) => { b.textContent = `Saving maps: ${n} of ${of}`; }, imagery());
  offSaving = false; checkOffline(true);
  say(why || 'Maps, terrain and airspace for this route are saved on the hub. It works without internet now.', 8000);
}
async function fetchCloud(ids) {
  if (cloudBusy) return;
  cloudBusy = true; drawCloud(cloudView);
  let got = 0; const notes = [];
  for (const id of ids) {
    let r = await hub('/cloud/get', { id });
    if (r.status === 409 && r.differs && confirm('This hub has its own version of that plan. Replace it with the one from the cloud?')) r = await hub('/cloud/get', { id, overwrite: true });
    if (r.status !== 200) { if (!r.differs) notes.push(r.error || 'A plan could not be downloaded'); continue; }
    got++;
    if (doc.id === r.id && !unsaved() && !choosing) await openPlan(r.id); // the one on screen: show the new version
    if ($('cloudmaps').checked) { const why = await saveMaps(r, (n, of) => { $('cloudmsg').textContent = `Saving maps for “${r.name}”: ${n} of ${of}`; $('cloudmsg').style.display = ''; }); if (why) notes.push(why); }
  }
  cloudBusy = false;
  await refreshSaved(); await refreshCloud(false);
  if (got || notes.length) say([got ? `${got} plan${got === 1 ? '' : 's'} on this hub, ready to fly offline` : '', ...new Set(notes)].filter(Boolean).map((t) => t.replace(/\.$/, '')).join('. '), 9000);
}

// ---- Saved plans, kept in files on the hub computer ----
const unsaved = () => (plan.home || plan.wps.length ? snapshot() !== doc.snap : false);
const hasRoute = () => !!(plan.home || plan.wps.length);
const planName = () => doc.want || doc.name;
const lower = (s) => s.toLowerCase();
let saving = null, saveTimer = 0, saveError = '';
async function hub(url, body) {
  try {
    const r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub': '1' }, body: JSON.stringify(body) } : undefined);
    return { status: r.status, ...(await r.json()) };
  } catch (e) { return { error: 'Could not reach the hub' }; }
}
async function refreshSaved() {
  const r = await hub('/plans');
  if (!r.plans) { if (!saved.length) $('pickcount').textContent = r.error || ''; return; }
  saved = r.plans; binned = r.trash || []; if ($('plandir')) $('plandir').textContent = 'Saved plans are files on the hub computer, in ' + r.dir + '.';
  drawPicker();
  followElsewhere();
}
// The plan on screen was changed on another screen and there is nothing here to lose: show the new version.
const handsOn = () => pmDragging || profDrag != null || !!dialDrag || sliding || !!sim;
async function followElsewhere() {
  const stale = () => !choosing && !handsOn() && !saving && !unsaved() && !!doc.id && saved.some((p) => p.id === doc.id && p.updated > doc.base);
  if (!stale()) return;
  const r = await hub('/plans?id=' + doc.id);
  if (r.status !== 200 || r.id !== doc.id || !stale()) return;
  load(routeOf(r), { name: r.name, id: r.id, base: r.updated });
  say('Updated with changes made on another screen', 5000);
}
const routeOf = (r) => ({ home: r.home, wps: r.wps, end: C.cleanEnd(r.end), rth: r.rth, land: !!r.land, laps: r.laps ?? 1, smooth: !!r.smooth });
async function restorePlan(key) {
  const r = await hub('/plans/restore', { key });
  say(r.status === 200 ? `Restored as “${r.name}”` : r.error || 'Could not restore it', 6000);
  refreshSaved();
}
function drawState() {
  $('planstate').textContent = !planName() ? (hasRoute() ? 'Not saved: give it a name' : '') : saving ? 'Saving…' : saveError ? saveError
    : !hasRoute() ? 'Saves by itself once there is a route' : unsaved() || lower(planName()) !== lower(doc.name) ? 'Unsaved changes' : 'Saved ' + WHERE;
}
// A plan with a name saves itself a moment after the last change.
function autosaveSoon(wait = 1200) {
  clearTimeout(saveTimer);
  if (planName()) saveTimer = setTimeout(autosave, wait);
}
// `ask`: the pilot pressed Save, so a plan in the way may be replaced if they say so. Returns true once all is saved.
async function save(ask) {
  while (saving) await saving;
  const name = planName();
  if (!name || !hasRoute()) return false;
  const renamed = lower(name) !== lower(doc.name);
  if (!renamed && !unsaved() && name === doc.name) return true;
  const old = { id: doc.id, base: doc.base, name: doc.name }, snap = snapshot();
  const body = { name, ...JSON.parse(snap), base: renamed ? 0 : doc.base };
  let done; saving = new Promise((f) => (done = f)); drawState();
  try {
    let r = await hub('/plans', body);
    if (r.status === 409 && r.updated && ask && confirm(`"${r.name}" is already saved ${WHERE} (${new Date(r.updated).toLocaleString()}). Replace it?`)) r = await hub('/plans', { ...body, overwrite: true });
    if (r.status === 409 && r.gone && ask) r = await hub('/plans', { ...body, overwrite: true });   // pressing Save brings it back
    if (r.status !== 200) {
      saveError = r.status === 409 && r.gone ? 'Not saved: deleted somewhere else. Press Save to keep it' : r.status === 409 && r.updated ? (renamed ? 'Not saved: another plan has that name' : 'Not saved: changed somewhere else. Press Save to choose') : 'Not saved. ' + (r.error || 'It was not accepted');
      if (!r.status || r.status >= 500) autosaveSoon(10000); // no connection: try again
      return false;
    }
    saveError = '';
    Object.assign(doc, { name: r.name, id: r.id, base: r.updated, snap, want: doc.want === name ? '' : doc.want });
    if (document.activeElement !== $('planname')) $('planname').value = planName();
    // renamed: the copy under the old name goes, unless someone else has changed it since
    if (old.id && old.id !== r.id) {
      const list = await hub('/plans');
      if (list.plans?.some((p) => p.id === old.id && p.updated === old.base)) await hub('/plans/delete', { id: old.id, renamed: true });
    }
    try { localStorage.setItem('plan', JSON.stringify({ plan, opt, doc })); } catch (e) {}
    refreshSaved();
    return true;
  } finally {
    saving = null; done(); dirtyAll = true; drawState();
    if (snapshot() !== snap) autosaveSoon();
  }
}
const autosave = () => save(false);
function savePlan() {
  commitName();
  if (!planName()) { $('planname').focus(); return say('Give the plan a name first'); }
  if (!hasRoute()) return say('There is nothing to save yet');
  return save(true);
}
// The name box was finished with (not on every letter typed, which would save a plan for each).
function commitName() {
  const name = $('planname').value.trim();
  if (!name) { $('planname').value = planName(); return; }
  if (name === planName()) return;
  doc.want = name; saveError = ''; changed(); autosaveSoon(0);
}
// Before another plan takes the screen: save this one, or ask before losing it.
async function mayLeave() {
  if (!unsaved() && lower(planName()) === lower(doc.name)) return true;
  if (!hasRoute()) return true;
  if (planName() && await save(false)) return true;
  return confirm('The route on screen has changes that are not saved. Discard them?');
}
function load(route, about) {
  Object.assign(plan, { home: null, wps: [], end: null, rth: true, land: false, laps: 1, smooth: true }, route);
  Object.assign(doc, { name: '', id: '', base: 0, want: '' }, about); doc.snap = doc.id ? snapshot() : '';
  clearTimeout(saveTimer); saveError = ''; placingEnd = false; adding = 'wp'; undo.length = redo.length = 0; picked.clear(); sel = -1; $('planitem')._h = null;
  $('planname').value = planName(); res = C.analyse(plan, groundAt, opt.clear, 30, sums()); changed();
}
async function openPlan(id) {
  if (id === doc.id && unsaved()) return showPicker(false); // already on screen, with newer work than the saved copy
  if (id !== doc.id && !(await mayLeave())) return;
  const r = await hub('/plans?id=' + id);
  if (r.status !== 200) { say(r.error || 'Could not open it', 8000); return refreshSaved(); }
  load(routeOf(r), { name: r.name, id: r.id, base: r.updated });
  showPicker(false); fitNext = true;
}
async function newPlan(name) {
  if (name && saved.some((p) => lower(p.name) === lower(name))) return say('You already have a plan with that name. Open it below, or use another name.', 6000);
  if (!(await mayLeave())) return;
  load({}, { want: name }); $('pickname').value = ''; showPicker(false);
}
async function copyPlan(id) {
  const r = await hub('/plans?id=' + id);
  if (r.status !== 200) return say(r.error || 'Could not copy it', 8000);
  let name, n = 1;
  do name = `${r.name.slice(0, 50)} copy${n++ > 1 ? ' ' + (n - 1) : ''}`; while (saved.some((p) => lower(p.name) === lower(name)));
  const done = await hub('/plans', { ...r, name, base: 0 });
  if (done.status !== 200) return say(done.error || 'Could not copy it', 8000);
  refreshSaved();
}
async function deletePlan(id) {
  const p = saved.find((x) => x.id === id);
  if (!p || !confirm((window.CLOUD ? `Delete "${p.name}" from the cloud?` : `Delete "${p.name}" from the hub, for every screen?`) + ' You can restore it from the bottom of the list.')) return;
  if (doc.id === p.id) clearTimeout(saveTimer);
  while (saving) await saving;
  const r = await hub('/plans/delete', { id: p.id });
  if (r.status !== 200) return say(r.error || 'Could not delete it', 8000);
  if (doc.id === p.id) load({}); // or it would save itself back again
  refreshSaved();
}

// ---- The list of plans: where the Plan tab starts ----
function drawPicker() {
  const draft = hasRoute() && !doc.id; // work that has never been saved is not lost: it is offered here
  $('pickcount').textContent = saved.length ? String(saved.length) : '';
  const row = (id, name, about, more) => `<li data-id="${id}"><button class="open" data-a="open"><b>${esc(name)}</b><span>${about}</span></button>${more}</li>`;
  setHTML($('picklist'), (draft ? row('', planName() || 'Route without a name', `${plan.wps.length} waypoints · not saved yet. Open it to carry on`, '') : '') +
    saved.map((p) => row(p.id, p.name, `${p.waypoints} waypoint${p.waypoints === 1 ? '' : 's'} · changed ${new Date(p.updated).toLocaleString()}${p.id === doc.id && unsaved() ? ' · has changes not saved yet' : ''}`,
      `<button class="chip" data-a="copy">Copy</button><button class="chip" data-a="del">Delete</button>`)).join('') || '<li class="mute small">No saved plans yet. Make your first one above.</li>');
  $('picktrash').style.display = binned.length ? '' : 'none';
  setHTML($('trashlist'), binned.map((p) => `<li data-key="${p.key}"><span class="open"><b>${esc(p.name)}</b><span>${p.why} ${new Date(p.when).toLocaleString()} · ${p.waypoints} waypoint${p.waypoints === 1 ? '' : 's'}</span></span><button class="chip">Restore</button></li>`).join(''));
}
function showPicker(on) {
  choosing = on; $('plan').classList.toggle('choosing', on); closeMenu(); help(false);
  if (on) { drawPicker(); refreshSaved(); refreshCloud(true); window.scrollTo(0, 0); }
  else { shown = ''; dirtyAll = true; }
}
function initPicker() {
  $('picknew').onsubmit = (e) => { e.preventDefault(); newPlan($('pickname').value.trim()); };
  $('picklist').onclick = (e) => {
    const b = e.target.closest('button[data-a]'); if (!b) return;
    const id = b.closest('li').dataset.id, a = b.dataset.a;
    if (a === 'del') deletePlan(id); else if (a === 'copy') copyPlan(id); else if (id) openPlan(id); else showPicker(false);
  };
  $('planback').onclick = async () => { commitName(); if (planName() && hasRoute()) await save(false); showPicker(true); };
  $('planname').addEventListener('change', commitName);
  $('planname').addEventListener('keydown', (e) => { if (e.key === 'Enter') { commitName(); e.target.blur(); } });
  $('plansave').onclick = savePlan;
  $('planname').value = planName();
  $('trashlist').onclick = (e) => { const b = e.target.closest('button'); if (b) restorePlan(b.closest('li').dataset.key); };
  $('planoffline').onclick = saveOffline;
  // leaving the tab saves at once; coming back looks for changes made elsewhere
  document.addEventListener('visibilitychange', () => { if (document.hidden) autosaveSoon(0); else { refreshSaved(); checkOffline(true); } });
  autosaveSoon(); // changes from before a reload
  drawPicker(); refreshSaved(); refreshCloud(true);
}

// Where the map was last looked at, so an empty plan opens there again.
function rememberPlace() { try { localStorage.setItem('planplace', JSON.stringify([+org.lat.toFixed(5), +org.lon.toFixed(5)])); } catch (e) {} }
function lastPlace() { try { const p = JSON.parse(localStorage.getItem('planplace')); return Array.isArray(p) && p.every(Number.isFinite) ? p : null; } catch (e) { return null; } }

// ---- The flat map ----
let pm = null, pmLine = null, pmTiles = null, pmUnder = null, pmMarks = [], quiet = false, pmLayer = '';
function initMap(start) {
  if (pm || !window.L) return;
  pm = L.map('planmap', { doubleClickZoom: false }).setView(start, 14);
  pmLine = L.layerGroup().addTo(pm);
  pm.on('zoomstart', () => { pmZooming = true; });
  pm.on('zoomend', () => { pmZooming = false; dirtyAll = true; });
  pm.on('click', (e) => { if (!e.originalEvent.shiftKey) addPoint(e.latlng.lat, e.latlng.wrap().lng); });
  pm.on('contextmenu', (e) => { const q = e.latlng.wrap(); groundMenu(q.lat, q.lng, e.originalEvent.clientX, e.originalEvent.clientY); });
  // shift-drag draws a box round waypoints to select them
  pm.boxZoom.disable();
  let boxFrom = null, boxShape = null;
  pm.on('mousedown', (e) => { if (!e.originalEvent.shiftKey || e.originalEvent.button !== 0) return; boxFrom = e.latlng; pm.dragging.disable(); boxShape = L.rectangle([boxFrom, boxFrom], { color: '#ffd84a', weight: 2, fillOpacity: .12, interactive: false }).addTo(pm); });
  pm.on('mousemove', (e) => { if (boxFrom) boxShape.setBounds([boxFrom, e.latlng]); });
  const boxEnd = () => {
    if (!boxFrom) return;
    const b = boxShape.getBounds(); pm.removeLayer(boxShape); boxFrom = null; pm.dragging.enable();
    const inside = plan.wps.filter((w) => b.contains([w.lat, w.lon]));
    if (inside.length) { picked.clear(); for (const w of inside) picked.add(w); sel = plan.wps.indexOf(inside[0]); dirtyAll = true; }
  };
  window.addEventListener('mouseup', boxEnd);
  pm.on('moveend', () => { // moving the map by hand takes the 3D view with it
    if (quiet || !pm.getSize().y) return;
    const c = pm.getCenter().wrap(), b = pm.getBounds();
    setOrigin(c.lat, c.lng); cam.dist = clamp((b.getNorth() - b.getSouth()) * R_M * 1.1, 900, 60000); rememberPlace();
  });
}
let pmZooming = false, pmDrawn = '', pmDragging = false;
function mapRefresh() {
  if (!pm || pmZooming) return;
  if (pmLayer !== opt.img) {
    pmLayer = opt.img;
    if (pmTiles) { pm.removeLayer(pmTiles); pm.removeLayer(pmUnder); }
    // shows through, blurred, while the sharp tiles for a new zoom are still on their way
    pmUnder = softTiles(L.tileLayer('/tiles/' + (opt.img === 'sat' ? 'sat' : 'street') + '/{z}/{x}/{y}', { maxZoom: 19, maxNativeZoom: 8, keepBuffer: 4, zIndex: 0 })).addTo(pm);
    pmTiles = L.tileLayer('/tiles/' + (opt.img === 'sat' ? 'sat' : 'street') + '/{z}/{x}/{y}', { maxZoom: 19, zIndex: 1, keepBuffer: 4, attribution: opt.img === 'sat' ? 'Tiles © Esri' : '© OpenStreetMap' });
    softTiles(pmTiles).addTo(pm);
    $('planmap').classList.toggle('street', opt.img !== 'sat');
  }
  const look = JSON.stringify([plan, sel, selection(), res.legs.map((l) => l.status), sight().hidden, airHits.map((h) => h.text)]);
  if (look === pmDrawn) return;
  pmDrawn = look;
  pmLine.clearLayers();
  for (const leg of res.legs) L.polyline([[leg.a.lat, leg.a.lon], [leg.b.lat, leg.b.lon]], { color: leg.status === 'ok' ? '#2F80ED' : COLOUR[leg.status], weight: 4, dashArray: leg.to < 0 ? '8 7' : '', interactive: false }).addTo(pmLine);
  sight(); // then, over it, the stretches the launch point cannot see
  for (const leg of res.legs) for (let k = 1; k < leg.samples.length; k++) {
    const a = leg.samples[k - 1], b = leg.samples[k];
    if (a.hidden && b.hidden) L.polyline([[a.lat, a.lon], [b.lat, b.lon]], { color: COLOUR.hidden, weight: 4, interactive: false }).addTo(pmLine);
  }
  for (const f of airHits) if (f.feature) L.geoJSON(f.feature, { interactive: false, style: { color: '#c026d3', weight: 2, fillOpacity: .08 } }).addTo(pmLine);
  if (pmDragging) return; // the marker under the pointer must not be replaced while it is held
  for (const m of pmMarks) pm.removeLayer(m); pmMarks = [];
  $('planmap').classList.toggle('many', plan.wps.length > 40);
  const put = (p, icon, size, title) => { const m = L.marker([p.lat, p.lon], { draggable: true, icon: L.divIcon({ className: '', iconSize: [size, size], iconAnchor: [size / 2, size / 2], html: icon }), title }).addTo(pm); pmMarks.push(m); return m; };
  const held = (m, begin, move, done) => {
    m.on('dragstart', () => { pmDragging = true; remember(); begin?.(); });
    m.on('drag', () => { const q = m.getLatLng().wrap(); move({ lat: clamp(q.lat, -85, 85), lon: q.lng }); changed(); });
    m.on('dragend', () => { pmDragging = false; pmDrawn = ''; done?.(); $('planitem')._h = null; changed(); });
  };
  // dots half way along each leg: drag one out to bend the route through a new point
  if (plan.home && plan.wps.length <= 60) plan.wps.forEach((b, i) => {
    const a = i ? plan.wps[i - 1] : plan.home;
    if (metres(a, b) < 1) return;
    const mid = { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 }, m = put(mid, '<div class="pathadd">+</div>', 14, 'Drag to add a waypoint here');
    const w = { ...mid, alt: i ? Math.round((a.alt + b.alt) / 2) : b.alt };
    const add = () => { if (plan.wps.length < MAX_WPS && !plan.wps.includes(w)) { plan.wps.splice(i, 0, w); picked.clear(); sel = i; } };
    held(m, add, (q) => { if (plan.wps.includes(w)) Object.assign(w, q); });
    m.on('click', () => { if (!plan.wps.includes(w)) insertAt(i, w); }); // a drag ends with a click too: one point, not two
  });
  const s = new Set(selection());
  const mark = (i, p, label, cls) => {
    const m = put(p, `<div class="wpm ${cls}${sel === i ? ' sel' : s.has(i) ? ' grp' : ''}">${label}</div>`, 24, i >= 0 ? `${i + 1} ${KINDS[kindOf(p)].name}: right-click for more` : i === -3 ? 'End point' : 'Launch point');
    m.on('click', (e) => select(i, e.originalEvent));
    m.on('contextmenu', (e) => pointMenu(i, e.originalEvent.clientX, e.originalEvent.clientY));
    let from = null, others = [];
    held(m, () => { from = { lat: p.lat, lon: p.lon }; if (!s.has(i)) { picked.clear(); sel = i; } others = i >= 0 && s.has(i) && s.size > 1 ? [...s].filter((k) => k !== i).map((k) => [plan.wps[k], plan.wps[k].lat, plan.wps[k].lon]) : []; },
      (q) => { p.lat = q.lat; p.lon = q.lon; for (const [o, lat, lon] of others) { o.lat = clamp(lat + q.lat - from.lat, -85, 85); o.lon = lon + q.lon - from.lon; } });
  };
  if (plan.home) mark(-2, plan.home, 'H', 'home');
  plan.wps.forEach((p, i) => mark(i, p, i + 1, kindOf(p) === 'wp' ? '' : kindOf(p) === 'over' ? 'over' : 'pat'));
  if (C.endOf(plan)) mark(-3, plan.end, 'E', 'end');
  if (sel >= 0 && s.size <= 1) shapeHandles(plan.wps[sel], put, held);
}
// Yellow squares that set a pattern's direction and size by dragging, instead of typing them.
function shapeHandles(w, put, held) {
  const kind = w && kindOf(w);
  if (!w || !('course' in KINDS[kind].fields)) return;
  const F = (n) => field(w, n), set = (n, v) => { w[n] = v; w[n] = field(w, n); };
  // the end handle: how far along which course (`back`: it lies behind the point), and the side handle: how far off it
  const end = { race: ['leg', true, 1], climbhold: ['leg', true, 1], survey: ['len', false, 0.5], square: ['spacing', false, 1], sector: ['radius', false, 1], approach: ['final', true, 1] }[kind];
  const side = { race: ['width', 1, true], climbhold: ['width', 1, true], survey: ['across', 0.5, false], approach: ['width', 1, true] }[kind];
  const course = F('course'), [name, back, k] = end;
  const m = put(C.offset(w, course + (back ? 180 : 0), F(name) * k), '<div class="grab"></div>', 18, 'Drag to turn and stretch the pattern');
  held(m, null, (q) => { set('course', Math.round(bearing(w, q) + (back ? 180 : 0)) % 360); set(name, Math.round(metres(w, q) / k)); });
  if (!side) return;
  const [width, half, handed] = side, to = course + 90 * (handed ? F('side') : 1);
  const n = put(C.offset(w, to, F(width) * half), '<div class="grab"></div>', 18, 'Drag to widen the pattern or swap its side');
  held(n, null, (q) => {
    const off = metres(w, q) * Math.sin((bearing(w, q) - F('course')) * RAD);
    set(width, Math.round(Math.abs(off) / half)); if (handed && Math.abs(off) > 30) set('side', off > 0 ? 1 : -1);
  });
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
  sight();
  const total = res.legs.at(-1).start + res.legs.at(-1).len; // the drawn track, without repeats (a closing circle adds no distance)
  for (const s of all) { const gy = s.ground == null ? 0 : s.ground - g0; lo = Math.min(lo, gy, s.alt); hi = Math.max(hi, gy + opt.clear, s.alt, s.hidden ? s.seen : 0); }
  // while a dot is being dragged the scale holds still, or it would slide away under the pointer
  if (profDrag != null && profHold) [lo, hi] = profHold; else { hi += (hi - lo) * 0.15; profHold = [lo, hi]; }
  const x0 = 54, x1 = w - 12, y0 = 10, y1 = h - 22, X = (d) => x0 + (x1 - x0) * d / (total || 1), Y = (m) => y1 - (y1 - y0) * (m - lo) / (hi - lo);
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
  let column = null;
  for (const s of all) {
    if (s.ground == null) { flush(); column = null; continue; }
    const at = Math.round(X(s.d));
    if (at !== column) { run.push(s); column = at; } else if (s.ground > run.at(-1).ground) run[run.length - 1] = s;
  }
  flush();
  g.lineWidth = 3; g.lineCap = 'round';
  for (const leg of res.legs) { g.strokeStyle = leg.status === 'ok' ? '#2F80ED' : COLOUR[leg.status]; g.beginPath(); g.moveTo(X(leg.start), Y(leg.a.alt)); g.lineTo(X(leg.start + leg.len), Y(leg.b.alt)); g.stroke(); }
  // where the launch point loses sight of it: the route in purple, and dashed above it the height that would be seen
  g.strokeStyle = COLOUR.hidden;
  for (let k = 1; k < all.length; k++) {
    const a = all[k - 1], b = all[k];
    if (!a.hidden || !b.hidden) continue;
    g.lineWidth = 3; g.beginPath(); g.moveTo(X(a.d), Y(a.alt)); g.lineTo(X(b.d), Y(b.alt)); g.stroke();
    g.lineWidth = 1.5; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(X(a.d), Y(a.seen)); g.lineTo(X(b.d), Y(b.seen)); g.stroke(); g.setLineDash([]);
  }
  const dots = [];
  g.textAlign = 'center';
  const many = plan.wps.length > 30, group = new Set(selection()), r = (i) => (sel === i ? 9 : many ? 4 : 7);
  let labelled = -99; // numbers only where there is room for them
  for (const leg of res.legs) if (leg.to >= 0 && leg.end) {
    const x = X(leg.start + leg.len), y = Y(leg.b.alt); if (kindOf(plan.wps[leg.to]) !== 'approach') dots.push({ i: leg.to, x, y });
    g.beginPath(); g.arc(x, y, r(leg.to), 0, 7); g.fillStyle = group.has(leg.to) && group.size > 1 ? '#e8a100' : '#1a73e8'; g.fill(); g.lineWidth = many && sel !== leg.to ? 1 : 2; g.strokeStyle = sel === leg.to ? ink : '#fff'; g.stroke();
    g.fillStyle = mute; if (x - labelled >= 22) { labelled = x; g.fillText(String(leg.to + 1), x, y1 + 12); }
    g.beginPath();
  }
  g.fillText('H', x0, y1 + 12);
  const last = C.endOf(plan) && res.legs.find((l) => l.to === -1);
  if (last) {
    const x = X(last.start + last.len), y = Y(last.b.alt); dots.push({ i: -3, x, y });
    g.beginPath(); g.arc(x, y, sel === -3 ? 9 : 7, 0, 7); g.fillStyle = '#c2410c'; g.fill(); g.lineWidth = 2; g.strokeStyle = sel === -3 ? ink : '#fff'; g.stroke();
    g.fillStyle = mute; g.fillText('E', x, y1 + 12);
  }
  prof = { dots, toAlt: (py) => lo + (hi - lo) * (y1 - py) / (y1 - y0) };
}
let profDrag = null, profHold = null;

// ---- Numbers, the list, the selected item and the flight check ----
const LABEL = { ok: 'Clear', low: 'Low', hit: 'Hits ground', unknown: 'No terrain data' };
const fmtD = (m) => dist(m).join(' '), fmtH = (m) => (m == null ? '–' : Math.round(CV.len(m)) + ' ' + UN.len());
const fmtT = (s) => { s = Math.round(s); return s >= 3600 ? Math.floor(s / 3600) + ' h ' + Math.round(s % 3600 / 60) + ' min' : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const deg = (d) => String(Math.round(d) % 360).padStart(3, '0') + '°';
const unlen = (v) => (imp() ? v / 3.28084 : v);
const unspd = (v) => (imp() ? v / 2.23694 : v / 3.6);

// The aircraft as set up here, for the climb and descent bands on the flight display and for the simulator.
const airNow = () => ({ speed: opt.speed, weight: opt.weight, amps: opt.amps, sigma: wx()?.sigma });
window.planAir = () => (opt.aircraft === 'altus' ? C.vsLimits(airNow()) : null);
const perf = () => (opt.aircraft === 'altus' && res.legs.length ? C.perform(plan, res, { ...sums(), weight: opt.weight, packs: opt.packs, mah: opt.mah, amps: opt.amps, extra: opt.extra, sigma: wx()?.sigma, derate: wx()?.derate }) : null);
// The terrain between the pilot and the aircraft: worked out once for each set of sums.
const sights = new WeakMap();
const sight = () => { if (!sights.has(res)) sights.set(res, C.sightLines(plan, res, groundAt)); return sights.get(res); };
// RadioMaster Pocket with ExpressLRS on 2.4 GHz (250 mW) and DJI O4 Air Unit Pro with Goggles N3. The ranges are cautious
// working figures, well inside what their makers claim for a clear line of sight.
const RANGE = { control: 4000, video: 8000 };
function radioChecks(add) {
  const s = sight();
  if (s.blocked.size) add('low', `Out of sight of the launch point${s.hidden >= 1 ? ' for ' + fmtD(s.hidden) : ''}: the ground is in the way, so expect to lose video and control, on the way to: ${legNames(s.blocked)}. Visible everywhere there from ${fmtH(s.top)} above launch.`);
  else if (res.homeElev != null && !res.unknown) add('note', 'The launch point can see the whole route over the terrain. Trees and buildings are not counted.');
  if (s.far > RANGE.video) add('hit', `${fmtD(s.far)} from launch is more than to count on for the DJI O4 video`);
  if (s.far > RANGE.control) add(s.far > RANGE.video ? 'hit' : 'low', `${fmtD(s.far)} from launch: range-check the ELRS 2.4 GHz link, and set what the aircraft does if it is lost`);
  if (s.far > 800) add('note', `The route goes ${fmtD(s.far)} out. Goggles are not line of sight: have someone who can see the aircraft beside you.`);
}
// Where the route is too steep, either way of measuring it, and circles could take up the height instead.
function steepLegs(p) {
  const found = new Map(), end = C.endOf(plan), n = plan.wps.length;
  const note = (to, up) => {
    const i = to >= 0 ? to : end ? n : -1;
    if (i < 0 || (plan.wps[i] && isHeight(plan.wps[i]))) return; // the way home keeps its height
    const target = plan.wps[i] || end, last = plan.wps[i - 1];
    if (last && isHeight(last) && Math.abs(last.alt - target.alt) < 1) return; // already goes round there
    found.set(i, { i, up, name: i < n ? i + 1 : 'the end point' });
  };
  res.per.forEach((q, i) => q.steep && note(i, q.steep === 'climb'));
  if (p) for (const [set, up] of [[p.climb.hit, true], [p.climb.low, true], [p.dive.hit, false], [p.dive.low, false]]) for (const to of set) note(to, up);
  return [...found.values()].sort((a, b) => a.i - b.i);
}
// Put a height circle or holding pattern before item `i`: climbing is done where the leg starts, coming down where it ends.
function addCircle({ i, up, hold }) {
  const target = plan.wps[i] || C.endOf(plan), last = plan.wps[i - 1];
  if (!target || !plan.home) return;
  remember();
  if (last && isHeight(last)) last.alt = target.alt; // its height was changed since: follow it
  else {
    const first = plan.wps[i] ? C.shape(target).pts[0] : target;
    const at = !up ? first : last || C.offset(plan.home, bearing(plan.home, first), opt.loiter + 150);
    const w = { lat: at.lat, lon: at.lon, alt: target.alt, kind: hold ? 'climbhold' : 'spiral', side: 1 };
    if (hold) { // flown into along the way the route is already going
      const from = (up ? plan.wps[i - 2] : last) || plan.home;
      w.course = Math.round(metres(from, at) > 1 ? bearing(from, at) : bearing(plan.home, first)) % 360;
      for (const n of ['leg', 'width']) w[n] = KINDS.climbhold.fields[n].def;
    }
    plan.wps.splice(i, 0, w);
    sel = i;
  }
  $('planitem')._h = null;
  changed();
  say(`The height is now ${up ? 'gained' : 'lost'} going round. Drag the ${hold ? 'pattern' : 'circle'} to move it.`, 6000);
}
function raiseIntoSight() {
  remember();
  const n = C.fixSight(plan, groundAt, opt.clear, sums());
  if (n < 0) return say('The ground under the route is not all loaded yet. Try again in a moment.', 6000);
  $('planitem')._h = null;
  changed();
  const left = sight().blocked.size;
  say(`${n ? `Raised ${n} item${n === 1 ? '' : 's'}` : 'Nothing could be raised'}${left ? '. Some of the route is still hidden: move it, or climb going round first.' : ': the launch point can see the whole route over the terrain.'}`, 8000);
}
const legNames = (set) => [...set].sort((a, b) => a - b).map((i) => (i >= 0 ? i + 1 : C.endOf(plan) ? 'the end point' : 'the way home')).join(', ');
// Share of the battery the flight takes (1 = all there is to use), or null when there is nothing to go on.
const battery = (p) => (p ? p.used : opt.endure > 0 ? res.time / (opt.endure * 60) : null);
const pct = (used) => Math.round(used * 100);
const fmtV = (ms) => Math.round(CV.spd(ms)) + ' ' + UN.spd();
// Whether the aircraft itself can fly what has been drawn.
function airChecks(p, add) {
  const list = legNames;
  if (p.mass > p.maxMass) add('hit', `${Math.round(p.mass * 1000)} g is over the ${p.name}'s ${p.maxMass * 1000} g take-off limit`);
  if (p.speed !== 'ok') add(p.speed, opt.speed > p.fastest ? `${fmtV(opt.speed)} is faster than the ${p.name} can fly (${fmtV(p.fastest)})`
    : `${fmtV(opt.speed)} is ${p.speed === 'hit' ? 'too slow' : 'close to stalling'}: in a ${opt.bank}° turn the ${p.name} needs at least ${fmtV(p.slowest)}`);
  if (p.climb.hit.size) add('hit', `The ${p.name} cannot climb that fast (about ${fmtH(p.climbMax)} a second at most) on the way to: ${list(p.climb.hit)}`);
  if (p.climb.low.size) add('low', `A hard climb, near the ${p.name}'s limit, on the way to: ${list(p.climb.low)}`);
  if (p.dive.hit.size) add('hit', `Far too steep to come down without diving, on the way to: ${list(p.dive.hit)}`);
  if (p.dive.low.size) add('low', `Steeper than it glides with the motors off, so it will speed up, on the way to: ${list(p.dive.low)}`);
  if (p.turns.size) add('low', `Too tight to turn${windy() ? ' in this wind' : ''} at ${opt.bank}° of bank: it will swing wide at ${list(p.turns)}`);
  if (p.circles) add('low', `The ${p.circles.what === 'hold' ? 'holding pattern' : 'circle'} needs ${Math.round(p.circles.need)}° of bank${windy() ? ' downwind' : ''}, more than ${opt.bank}°. ${p.circles.what === 'hold' ? 'Make it at least ' + fmtH(p.circles.fits * 2) + ' wide.' : 'Use a radius of at least ' + fmtH(p.circles.fits) + '.'}`);
  if (p.used > 1) add('hit', `The flight needs about ${p.wh.toFixed(0)} Wh and the batteries have ${p.usableWh.toFixed(0)} Wh to use`);
  else if (p.used > 0.75) add('low', `The flight uses ${pct(p.used)}% of the usable battery: less than a quarter in reserve`);
  add('note', `${p.name} at ${Math.round(p.mass * 1000)} g on ${opt.packs} × ${opt.mah} mAh 4S: about ${Math.round(p.cruiseMin)} min or ${fmtD(p.cruiseKm * 1000)} of still-air cruise, keeping a fifth of the charge. Estimates: compare with a real flight${wx() ? '. Cold and air density from the forecast are included.' : ', and expect less in the cold.'}`);
}

// What a crew would want pointed out before flying: worst first. [level, text], level = hit | low | note
function checks() {
  const out = [], add = (level, text) => out.push([level, text]);
  if (!plan.home || !plan.wps.length) return out;
  const names = (status) => [...new Set(res.legs.filter((l) => l.status === status).map((l) => (l.to >= 0 ? l.to + 1 : C.endOf(plan) ? 'the end point' : 'the way home')))].join(', ');
  if (names('hit')) add('hit', 'Into the ground on the way to: ' + names('hit') + '. Try Tools › Raise to clear terrain.');
  if (names('low')) add('low', 'Closer than ' + fmtH(opt.clear) + ' to the ground on the way to: ' + names('low'));
  if (res.unknown) add('low', 'Some of the ground under the route is not known yet, so it has not been checked');
  const n = res.route.items.length;
  if (n > MAX_WPS) add('hit', `This needs ${n} INAV waypoints and INAV holds ${MAX_WPS}. Turn off Smooth turns or make the patterns smaller.`);
  for (const t of res.route.notes) add('low', t);
  if (res.stalled) add('hit', 'The wind is too strong to make headway on part of the route');
  const steep = (kind) => res.per.map((p, i) => (p.steep === kind ? i + 1 : 0)).filter(Boolean).join(', ');
  if (steep('climb')) add('low', `Climb steeper than ${opt.climb}° on the way to: ${steep('climb')}`);
  if (steep('descent')) add('low', 'Steep descent on the way to: ' + steep('descent'));
  const p = perf();
  if (p) airChecks(p, add);
  else if (opt.endure > 0) {
    const used = res.time / (opt.endure * 60);
    if (used > 1) add('hit', `The flight takes ${fmtT(res.time)}, longer than the battery's ${opt.endure} min`);
    else if (used > 0.75) add('low', `The flight uses ${Math.round(used * 100)}% of the battery: less than a quarter in reserve`);
  }
  for (const f of steepLegs(p)) {
    out.push(['fix', f.up ? `Climb in circles to ${f.name}` : `Come down in circles at ${f.name}`, f]);
    out.push(['fix', f.up ? `Climb in a holding pattern to ${f.name}` : `Come down in a holding pattern at ${f.name}`, { ...f, hold: true }]);
  }
  if (sight().blocked.size) out.push(['fix', 'Raise the route into sight of the launch point', { sight: true }]);
  plan.wps.forEach((w, i) => {
    if (kindOf(w) !== 'approach') return;
    const g = groundAt(w.lat, w.lon);
    if (g != null && res.homeElev != null && Math.abs(g - res.homeElev) > 3) add('hit', `The landing point of ${i + 1} is ${fmtH(Math.abs(g - res.homeElev))} ${g > res.homeElev ? 'above' : 'below'} the launch point; the circuit expects them level`);
  });
  if (C.endOf(plan) && plan.land) {
    const g = groundAt(plan.end.lat, plan.end.lon);
    if (g != null && res.homeElev != null && Math.abs(g - res.homeElev) > 3) add('low', `The end point is ${fmtH(Math.abs(g - res.homeElev))} ${g > res.homeElev ? 'above' : 'below'} the launch point. Set its landing elevation in INAV Configurator before flying.`);
    add('note', 'What LAND does depends on the flight controller setup. Test it high up and be ready to take over.');
  }
  wx()?.checks(add, res);
  radioChecks(add);
  for (const a of airHits) add(a.level, a.text);
  const first = res.route.items.find((m) => m.action !== 'JUMP' && m.action !== 'RTH');
  if (first && metres(plan.home, first) > 100) add('note', `The first waypoint is ${fmtD(metres(plan.home, first))} from launch. INAV only arms if nav_wp_max_safe_distance allows that (default 100 m).`);
  if (plan.wps.some((w) => kindOf(w) === 'orbit') || res.route.circles) add('note', `Circles are drawn at ${fmtH(opt.loiter)} radius. Match it to nav_fw_loiter_radius on the aircraft.`);
  if (plan.smooth && res.route.items.length) add('note', 'Turns are rounded with extra waypoints, so leave nav_fw_wp_turn_smoothing OFF.');
  if (plan.wps.some((w) => kindOf(w) === 'approach')) add('note', 'What LAND does depends on the flight controller setup. Test it high up and be ready to take over.');
  return out.sort((a, b) => ['fix', 'hit', 'low', 'note'].indexOf(a[0]) - ['fix', 'hit', 'low', 'note'].indexOf(b[0]));
}

let offers = [];
function drawList() {
  const list = checks(), bad = list.filter((c) => c[0] === 'hit' || c[0] === 'low');
  offers = list.filter((c) => c[0] === 'fix').map((c) => c[2]);
  let verdict = 'Add a launch point and waypoints', cls = '';
  if (res.legs.length) {
    if (bad.some((c) => c[0] === 'hit')) { verdict = 'Do not fly: see the flight check'; cls = 'hit'; }
    else if (res.unknown) { verdict = DEM.busy ? 'Checking terrain…' : 'Terrain not fully checked'; cls = 'unknown'; }
    else if (bad.length) { verdict = bad.length + (bad.length === 1 ? ' thing to check' : ' things to check'); cls = 'low'; }
    else { verdict = 'Route checks out'; cls = 'ok'; }
  }
  $('planverdict').textContent = verdict; $('planverdict').className = 'chip ' + cls;
  const n = res.route.items.length, used = battery(perf()), batt = used != null ? ` · ${pct(used)}% battery` : '';
  $('plansum').textContent = res.legs.length ? `${fmtD(res.length)} · ${fmtT(res.time)}${res.route.laps === 0 ? ' per lap' : ''}${batt} · lowest ${fmtH(res.minClear)} · ${n}/${MAX_WPS} INAV waypoints` : '';
  setHTML($('planchecks'), list.length ? list.map(([l, t, f]) => (l === 'fix' ? `<li class="fix"><button data-fix="${offers.indexOf(f)}">${esc(t)}</button></li>` : `<li class="${l}">${esc(t)}</li>`)).join('') : `<li class="note">${res.legs.length ? 'Nothing to report.' : 'Appears once there is a route.'}</li>`);
  drawItem(); drawWaypoints();
  if (document.activeElement?.tagName === 'INPUT' && $('planrows').contains(document.activeElement)) return; // do not rebuild a box the pilot is typing in
  setHTML($('planrows'), rows(true) || '<tr><td colspan="9" class="mute">Click the map or the 3D view. The first click sets the launch point; each one after that adds a waypoint. Pick a pattern under “Click adds” to place one.</td></tr>');
}
const pill = (status, to) => (status === 'ok' && sight().blocked.has(to) ? '<span class="pill low">Out of sight</span>' : `<span class="pill ${status}">${LABEL[status]}</span>`);
// The flight log, on screen (with boxes and buttons) and on paper (without).
function rows(edit) {
  let h = '';
  const cell = (leg) => (leg ? deg(leg.bearing) + (windy() ? ' / ' + deg(leg.heading) : '') : '–');
  if (plan.home) h += `<tr data-i="-2" class="${sel === -2 ? 'sel' : ''}"><td><b>H</b></td><td>Launch</td><td>–</td><td>–</td><td>–</td><td>–</td><td>0:00</td><td></td><td>${edit ? '<button data-a="del" title="Remove the launch point">✕</button>' : ''}</td></tr>`;
  plan.wps.forEach((w, i) => {
    const p = res.per[i], kind = kindOf(w), g = groundAt(w.lat, w.lon);
    const clear = kind === 'wp' || kind === 'over' ? (g == null || res.homeElev == null ? null : res.homeElev + w.alt - g) : p?.min;
    const height = edit ? `<input type="number" step="10" value="${Math.round(CV.len(w.alt))}" aria-label="Height of item ${i + 1}">` : fmtH(w.alt);
    h += `<tr data-i="${i}" class="${sel === i ? 'sel' : ''}"><td><b>${i + 1}</b></td><td>${KINDS[kind].tag || 'Waypoint'}</td><td>${height}</td><td>${fmtH(clear)}</td><td>${p ? fmtD(p.len) : '–'}</td><td>${cell(p?.in)}</td><td>${p ? fmtT(p.eta) : '–'}</td>` +
      `<td>${p?.in ? pill(p.status, i) : ''}</td>` +
      `<td>${edit ? `<button data-a="ins" title="Insert a waypoint before this one">+</button><button data-a="up" title="Fly earlier"${i ? '' : ' disabled'}>↑</button><button data-a="down" title="Fly later"${i < plan.wps.length - 1 ? '' : ' disabled'}>↓</button><button data-a="del" title="Delete">✕</button>` : ''}</td></tr>`;
  });
  const home = res.legs.find((l) => l.to === -1);
  if (home && C.endOf(plan)) {
    const height = edit ? `<input type="number" step="10" value="${Math.round(CV.len(plan.end.alt))}" aria-label="Height at the end point">` : fmtH(plan.end.alt);
    h += `<tr data-i="-3" class="${sel === -3 ? 'sel' : ''}"><td><b>E</b></td><td>${plan.land ? 'End and land' : 'End and circle'}</td><td>${height}</td><td>–</td><td>${fmtD(home.len)}</td><td>${cell(home)}</td><td>${fmtT(res.time)}</td><td>${pill(home.status, -1)}</td><td>${edit ? '<button data-a="del" title="Remove the end point">✕</button>' : ''}</td></tr>`;
  } else if (home) h += `<tr><td>↩</td><td>${plan.land ? 'Return and land' : 'Return'}</td><td>–</td><td>–</td><td>${fmtD(home.len)}</td><td>${cell(home)}</td><td>${fmtT(res.time)}</td><td>${pill(home.status, -1)}</td><td></td></tr>`;
  return h;
}

// The settings of whatever is selected: sliders and dials, with the number beside them for anyone who wants it exact.
const dialSVG = (name, v, label) => `<svg class="dial" data-dial="${name}" viewBox="0 0 84 84" tabindex="0" role="slider" aria-label="${label}" aria-valuemin="0" aria-valuemax="359" aria-valuenow="${Math.round(v)}"><circle cx="42" cy="42" r="40"/><text x="42" y="11">N</text><text x="73" y="43">E</text><text x="42" y="75">S</text><text x="11" y="43">W</text><path transform="rotate(${Math.round(v)} 42 42)" d="M42 14 L49 34 L44 32 L44 66 L40 66 L40 32 L35 34 Z"/></svg>`;
const ctl = (n, label, v, min, max, step, unit) => `<div class="ctl"><span>${label}</span><input type="number" data-f="${n}" step="${step}" value="${Math.round(v)}" aria-label="${label}"><span>${unit}</span><input type="range" data-f="${n}" min="${Math.min(min, v)}" max="${Math.max(max, v)}" step="${step}" value="${Math.round(v)}" aria-label="${label}"></div>`;
let dialDrag = null, sliding = false;
function drawItem() {
  const box = $('planitem'), w = sel >= 0 ? plan.wps[sel] : null;
  if (dialDrag || sliding || (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT')) return;
  if (selection().length > 1) return setHTML(box, '');
  if (sel === -3 && C.endOf(plan)) return setHTML(box, `<b>E · End point</b>${ctl('alt', 'Height', CV.len(plan.end.alt), 0, Math.round(CV.len(400)), 5, UN.len())}<div class="ctl"><span>On arrival</span><span class="two"><button data-f="land" data-v="0" class="${plan.land ? '' : 'on'}">Circle</button><button data-f="land" data-v="1" class="${plan.land ? 'on' : ''}">Land</button></span></div><span class="mute">Drag E on the map to move it.</span>`);
  if (!w) return setHTML(box, '<span class="mute">Select a waypoint or pattern to change it. Right-click one for more.</span>');
  const kind = kindOf(w), alt = CV.len(w.alt);
  let h = `<div class="ctl wide"><span><b>${sel + 1}</b> Type</span><select data-f="kind" class="plansel">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}"${k === kind ? ' selected' : ''}>${v.name}</option>`).join('')}</select></div>` +
    ctl('alt', kind === 'approach' ? 'Circuit height' : 'Height', alt, 0, Math.round(CV.len(400)), 5, UN.len());
  for (const [n, f] of Object.entries(KINDS[kind].fields)) {
    const v = field(w, n);
    if (f.type === 'side') h += `<div class="ctl"><span>${f.label}</span><span class="two"><button data-f="${n}" data-v="-1" class="${v === -1 ? 'on' : ''}">⟲ Left</button><button data-f="${n}" data-v="1" class="${v === 1 ? 'on' : ''}">Right ⟳</button></span></div>`;
    else if (f.type === 'deg') h += `<div class="ctl"><span>${f.label}</span><input type="number" data-f="${n}" value="${Math.round(v)}" aria-label="${f.label}"><span>°</span>${dialSVG(n, v, f.label)}</div>`;
    else if (f.type === 'len') h += ctl(n, f.label, CV.len(v), Math.round(CV.len(f.min)), Math.round(CV.len(Math.min(f.max, f.def * 5))), 10, UN.len());
    else h += ctl(n, f.label, v, f.min, f.type === 'sec' ? 900 : Math.min(f.max, f.def * 5), f.type === 'sec' ? 10 : 1, f.type === 'sec' ? 's' : '');
  }
  if ('course' in w) h += '<span class="mute">You can also drag the yellow squares on the map.</span>';
  setHTML(box, h);
}
function setField(w, n, v) {
  if (n === 'alt') w.alt = Math.round(clamp(unlen(v), -100, 6000));
  else { const f = KINDS[kindOf(w)].fields[n]; w[n] = f.type === 'len' ? Math.round(unlen(v)) : v; w[n] = field(w, n); } // kept inside its limits
}
function editItem(e) {
  const w = sel === -3 ? plan.end : plan.wps[sel], t = e.target, n = t.dataset.f;
  if (!w || !n) return;
  const value = t.value, v = +value, live = e.type === 'input';
  if (t.type === 'range') { // moves the route while it is dragged; one undo step for the whole drag
    if (!sliding) { remember(); sliding = true; }
    setField(w, n, v);
    const box = t.parentElement.querySelector('input[type=number]'); if (box) box.value = value;
    if (!live) { sliding = false; t.blur(); $('planitem')._h = null; }
    return changed();
  }
  if (live) return;
  t.blur();
  $('planitem')._h = null; // redraw even if the limits bring the box back to what it showed before
  if (value === '' || (n !== 'kind' && !Number.isFinite(v))) return changed();
  remember();
  if (n === 'kind') setKind(sel, value);
  else setField(w, n, v);
  changed();
}
function setKind(i, value) {
  const w = plan.wps[i];
  if (value === 'approach' && i !== plan.wps.length - 1) return say('A landing circuit has to be the last item');
  const next = C.clean({ lat: w.lat, lon: w.lon, alt: w.alt, kind: value });
  if ('course' in next) next.course = Math.round(bearing(i ? plan.wps[i - 1] : plan.home || w, w)) % 360;
  if (picked.delete(w)) picked.add(next);
  plan.wps[i] = next;
}
// Turning a compass dial (a pattern's course, or where the wind comes from).
function turnDial(dial, deg) {
  const n = dial.dataset.dial, v = Math.round((deg + 360) % 360) % 360;
  dial.querySelector('path').setAttribute('transform', `rotate(${v} 42 42)`); dial.setAttribute('aria-valuenow', v);
  if (n === 'wind') { opt.windFrom = v; $('planwdir').value = v; }
  else { const w = plan.wps[sel]; if (!w) return; w[n] = v; const box = dial.parentElement.querySelector('input'); if (box) box.value = v; }
  changed();
}
function initDials() {
  const angle = (e, dial) => { const r = dial.getBoundingClientRect(); return Math.atan2(e.clientX - r.left - r.width / 2, -(e.clientY - r.top - r.height / 2)) / RAD; };
  const near = (e, a) => (e.shiftKey ? a : Math.round(a / 5) * 5);
  document.addEventListener('pointerdown', (e) => {
    const dial = e.target.closest?.('[data-dial]'); if (!dial) return;
    e.preventDefault(); if (dial.dataset.dial !== 'wind') remember();
    dialDrag = dial; turnDial(dial, near(e, angle(e, dial)));
  });
  window.addEventListener('pointermove', (e) => { if (dialDrag) turnDial(dialDrag, near(e, angle(e, dialDrag))); });
  const stop = () => { if (dialDrag) { dialDrag = null; $('planitem')._h = null; dirtyAll = true; } };
  window.addEventListener('pointerup', stop); window.addEventListener('pointercancel', stop);
  document.addEventListener('keydown', (e) => {
    const dial = e.target.closest?.('[data-dial]'), step = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5 }[e.key];
    if (!dial || !step) return;
    e.preventDefault(); e.stopPropagation(); if (dial.dataset.dial !== 'wind') remember();
    turnDial(dial, +dial.getAttribute('aria-valuenow') + (e.shiftKey ? step / 5 : step));
  }, true);
}

// ---- Selecting, and doing things to what is selected ----
// The selected items, in flying order. `sel` is the one the settings show; `picked` holds a group.
function selection() {
  if (sel >= 0 && picked.has(plan.wps[sel])) return plan.wps.map((w, i) => (picked.has(w) ? i : -1)).filter((i) => i >= 0);
  return sel >= 0 && plan.wps[sel] ? [sel] : [];
}
function select(i, e) {
  if (i >= 0 && (e?.ctrlKey || e?.metaKey)) { // add to or take from the group
    if (!picked.has(plan.wps[sel])) { picked.clear(); if (sel >= 0) picked.add(plan.wps[sel]); }
    if (picked.has(plan.wps[i]) && picked.size > 1) { picked.delete(plan.wps[i]); sel = plan.wps.findIndex((w) => picked.has(w)); }
    else { picked.add(plan.wps[i]); sel = i; }
  } else if (i >= 0 && e?.shiftKey && sel >= 0) { // everything between
    picked.clear();
    for (let k = Math.min(i, sel); k <= Math.max(i, sel); k++) picked.add(plan.wps[k]);
    sel = i; picked.add(plan.wps[i]);
  } else { picked.clear(); sel = i; }
  document.activeElement?.blur?.(); $('planitem')._h = null; dirtyAll = true;
}
function selectAll() { picked.clear(); for (const w of plan.wps) picked.add(w); sel = plan.wps.length ? 0 : -1; dirtyAll = true; }
// A landing circuit ends the flight, so it stays at the end however the others are moved about.
function landingLast() { const i = plan.wps.findIndex((w) => kindOf(w) === 'approach'); if (i >= 0 && i < plan.wps.length - 1) plan.wps.push(...plan.wps.splice(i, 1)); }
function reorder(items, before) { // move these objects so that they sit just ahead of position `before`
  remember();
  const moving = new Set(items), at = plan.wps.slice(0, before).filter((w) => !moving.has(w)).length, current = plan.wps[sel];
  const rest = plan.wps.filter((w) => !moving.has(w));
  rest.splice(at, 0, ...plan.wps.filter((w) => moving.has(w)));
  plan.wps = rest; landingLast(); sel = plan.wps.indexOf(current); changed();
}
function shift(dir) { // one place earlier or later
  const s = selection();
  if (!s.length || (dir < 0 ? s[0] === 0 : s.at(-1) === plan.wps.length - 1)) return;
  reorder(s.map((i) => plan.wps[i]), dir < 0 ? s[0] - 1 : s.at(-1) + 2);
}
function removeSelected() {
  if (sel === -2 || sel === -3) return removePoint(sel);
  const s = new Set(selection().map((i) => plan.wps[i]));
  if (!s.size) return;
  remember();
  const at = sel; plan.wps = plan.wps.filter((w) => !s.has(w)); if (!plan.wps.length) plan.laps = 1;
  picked.clear(); sel = Math.min(at, plan.wps.length - 1); changed();
}
function raiseSelected(metresUp) {
  if (sel === -3 && plan.end) { remember(); $('planitem')._h = null; return setAlt(-3, plan.end.alt + metresUp); }
  const s = selection(); if (!s.length) return;
  remember(); for (const i of s) plan.wps[i].alt = Math.round(clamp(plan.wps[i].alt + metresUp, -100, 6000)); $('planitem')._h = null; changed();
}
function nudge(east, north) { // metres
  const s = sel === -2 || sel === -3 ? [pointOf(sel)] : selection().map((i) => plan.wps[i]);
  if (!s.length || !s[0]) return;
  remember(); for (const p of s) { p.lat = clamp(p.lat + north / R_M, -85, 85); p.lon += east / (R_M * Math.cos(p.lat * RAD)); } changed();
}
function insertAt(i, w) {
  if (plan.wps.length >= MAX_WPS) return say('A plan holds at most ' + MAX_WPS + ' items');
  remember(); plan.wps.splice(i, 0, w); landingLast(); picked.clear(); sel = plan.wps.indexOf(w); changed();
}
function insertBeside(i, after) {
  const w = plan.wps[i], other = after ? plan.wps[i + 1] : i ? plan.wps[i - 1] : plan.home;
  const to = other || C.offset(w, after ? 90 : 270, 200);
  insertAt(after ? i + 1 : i, { lat: (w.lat + to.lat) / 2, lon: (w.lon + to.lon) / 2, alt: other?.alt ?? w.alt });
}
function duplicate() {
  const s = selection(); if (!s.length) return;
  if (plan.wps.length + s.length > MAX_WPS) return say('A plan holds at most ' + MAX_WPS + ' items');
  if (s.some((i) => kindOf(plan.wps[i]) === 'approach')) return say('A plan has only one landing circuit');
  remember();
  const copies = s.map((i) => ({ ...plan.wps[i], ...C.offset(plan.wps[i], 135, 80) }));
  plan.wps.splice(s.at(-1) + 1, 0, ...copies); picked.clear(); for (const c of copies) picked.add(c); sel = plan.wps.indexOf(copies[0]); changed();
}
// Where a new point on the route best belongs: in the leg it would lengthen least.
function legFor(p) {
  let best = endIndex(), cost = Infinity;
  for (let i = 0; i < plan.wps.length; i++) {
    const a = i ? plan.wps[i - 1] : plan.home, b = plan.wps[i];
    if (!a) continue;
    const c = metres(a, p) + metres(p, b) - metres(a, b);
    if (c < cost) { cost = c; best = i; }
  }
  return best;
}
function undoStep(from, to) {
  let s = from.pop();
  while (s === snapshot() && from.length) s = from.pop();
  if (!s || s === snapshot()) return;
  to.push(snapshot()); Object.assign(plan, JSON.parse(s)); picked.clear(); sel = -1; redoFor = snapshot(); $('planitem')._h = null; changed();
}

// ---- The right-click (or long-press) menu ----
function showMenu(x, y, title, entries) {
  const m = $('planmenu'), acts = [];
  m.innerHTML = (title ? `<h4>${esc(title)}</h4>` : '') + entries.filter(Boolean).map((en) => (en === '-' ? '<hr>' :
    `<button role="menuitem" data-k="${acts.push(en[1]) - 1}"${en[3] ? ' disabled' : ''}><span>${esc(en[0])}</span>${en[2] ? `<kbd>${en[2]}</kbd>` : ''}</button>`)).join('');
  m.onclick = (e) => { const b = e.target.closest('[data-k]'); if (b) { closeMenu(); acts[+b.dataset.k](); } };
  m.style.display = 'block';
  m.style.left = Math.max(8, Math.min(x, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.top = Math.max(8, Math.min(y, innerHeight - m.offsetHeight - 8)) + 'px';
}
function closeMenu() { $('planmenu').style.display = 'none'; }
function pointMenu(i, x, y) {
  if (i === -2) { select(-2); return showMenu(x, y, 'Launch point', [['Remove the launch point', () => removePoint(-2), '⌫'], ['Centre the views here', () => centreOn(plan.home)]]); }
  if (i === -3 && plan.end) {
    select(-3);
    return showMenu(x, y, 'End point', [[plan.land ? 'Circle here instead of landing' : 'Land here instead of circling', () => setFinish(plan.land ? 'point' : 'pointland')],
      ['Return to the launch point instead', () => setFinish('home')], ['Centre the views here', () => centreOn(plan.end)], '-', ['Remove the end point', () => removePoint(-3), '⌫']]);
  }
  if (i < 0 || !plan.wps[i]) return;
  if (!selection().includes(i)) select(i); else { sel = i; dirtyAll = true; }
  const n = selection().length, w = plan.wps[i], up = unlen(cfg.units === 'imperial' ? 50 : 10);
  const heights = [['Higher', () => raiseSelected(up), '+'], ['Lower', () => raiseSelected(-up), '−']];
  if (n > 1) return showMenu(x, y, n + ' waypoints', [...heights, '-', ['Fly earlier', () => shift(-1)], ['Fly later', () => shift(1)],
    ['Reverse their order', reversePicked], ['Duplicate', duplicate, '⌘D'], '-', ['Delete them', removeSelected, '⌫']]);
  showMenu(x, y, `${i + 1} · ${KINDS[kindOf(w)].name}`, [
    ['Insert a waypoint before', () => insertBeside(i, false)], ['Insert a waypoint after', () => insertBeside(i, true), '', kindOf(w) === 'approach'],
    ['Duplicate', duplicate, '⌘D'], '-', ...heights, '-',
    ['Fly earlier', () => shift(-1), '', i === 0], ['Fly later', () => shift(1), '', i === plan.wps.length - 1],
    ['Fly this first', () => reorder([w], 0), '', i === 0], '-',
    ...['wp', 'over', 'orbit', 'race', 'spiral', 'climbhold'].filter((k) => k !== kindOf(w)).map((k) => ['Make it a ' + KINDS[k].name.toLowerCase(), () => { remember(); setKind(i, k); sel = i; $('planitem')._h = null; changed(); }]),
    ['Make this the end point', () => setEnd(w.lat, w.lon, w.alt, i), '', kindOf(w) === 'approach' || plan.wps.length < 2],
    ['Select from here to the end', () => { picked.clear(); for (const q of plan.wps.slice(i)) picked.add(q); dirtyAll = true; }, '', i === plan.wps.length - 1],
    '-', ['Delete', removeSelected, '⌫']]);
}
function groundMenu(lat, lon, x, y) {
  showMenu(x, y, '', [
    ['Add a waypoint here', () => addPoint(lat, lon)],
    plan.wps.length && ['Insert into the nearest leg', () => insertAt(legFor({ lat, lon }), { lat, lon, alt: plan.wps[Math.max(0, legFor({ lat, lon }) - 1)].alt })],
    ['Put the launch point here', () => { remember(); plan.home = { lat, lon }; select(-2); if (!org) setOrigin(lat, lon); changed(); }],
    plan.home && ['End the flight here', () => setEnd(lat, lon)],
    '-', ['Undo', () => undoStep(undo, redo), '⌘Z', !undo.length], ['Select all waypoints', selectAll, '⌘A', !plan.wps.length], ['Fit the route', frameRoute, 'F']]);
}
function reversePicked() {
  const s = selection(); remember();
  const flipped = s.map((i) => plan.wps[i]).reverse(); s.forEach((i, k) => { plan.wps[i] = flipped[k]; });
  landingLast(); sel = s[0]; changed();
}
function centreOn(p) {
  if (!p) return;
  setOrigin(p.lat, p.lon);
  if (pm) { quiet = true; pm.panTo([p.lat, p.lon], { animate: false }); quiet = false; }
}
// A long press does what a right click does, for touch screens. Returns how to call it off.
function longPress(e, fn) {
  if (e.pointerType !== 'touch') return () => {};
  const t = setTimeout(fn, 550);
  return () => clearTimeout(t);
}

// ---- The waypoint list: the order they are flown, drag to change it ----
let shownSel = -1;
function drawWaypoints() {
  const s = new Set(selection()), list = $('planwps');
  $('plancount').textContent = plan.wps.length ? `${plan.wps.length} · drag ≡ to reorder` : 'None yet';
  setHTML(list, plan.wps.map((w, i) => `<li data-i="${i}" class="${s.has(i) ? 'sel' : ''}"><span class="grip" title="Drag to reorder">≡</span><b>${i + 1}</b><span class="what">${KINDS[kindOf(w)].tag || 'Waypoint'}</span><span>${fmtH(w.alt)}</span><button data-a="menu" aria-label="More for item ${i + 1}">⋯</button></li>`).join(''));
  if (sel !== shownSel) { // keep the selected one in sight
    shownSel = sel;
    const li = list.children[sel];
    if (li) { if (li.offsetTop < list.scrollTop + list.offsetTop) li.scrollIntoView({ block: 'nearest' }); else if (li.offsetTop + li.offsetHeight > list.offsetTop + list.scrollTop + list.clientHeight) li.scrollIntoView({ block: 'nearest' }); }
  }
  const n = s.size;
  setHTML($('planbulk'), n > 1 ? `<b>${n} selected</b><button class="chip" data-a="higher">Higher</button><button class="chip" data-a="lower">Lower</button><button class="chip" data-a="earlier">Earlier</button><button class="chip" data-a="later">Later</button><button class="chip" data-a="level">Same height</button><button class="chip" data-a="delete">Delete</button>`
    : plan.wps.length > 8 ? '<span class="mute">Shift-click or ⌘/Ctrl-click to select several. Shift-drag a box on the map.</span>' : '');
}
function initList() {
  const list = $('planwps');
  let drag = null, calloff = () => {};
  const target = (y) => { // the position a row would be dropped at
    const rows = [...list.children];
    let at = rows.findIndex((li) => { const r = li.getBoundingClientRect(); return y < r.top + r.height / 2; });
    return at < 0 ? rows.length : at;
  };
  const mark = (at) => { for (const li of list.children) li.classList.remove('dropat', 'dropafter'); if (at != null) { if (list.children[at]) list.children[at].classList.add('dropat'); else list.lastElementChild?.classList.add('dropafter'); } };
  list.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('li'); if (!li || e.button !== 0 || e.target.dataset.a) return;
    const i = +li.dataset.i, grip = e.target.classList.contains('grip');
    calloff = longPress(e, () => { drag = null; pointMenu(i, e.clientX, e.clientY); });
    drag = { i, y: e.clientY, moving: false, can: grip || e.pointerType === 'mouse', e };
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.moving) {
      if (Math.abs(e.clientY - drag.y) < 6) return;
      calloff(); if (!drag.can) { drag = null; return; }
      drag.moving = true; if (!selection().includes(drag.i)) select(drag.i);
    }
    const r = list.getBoundingClientRect();
    if (e.clientY < r.top + 20) list.scrollTop -= 12; else if (e.clientY > r.bottom - 20) list.scrollTop += 12;
    drag.at = target(e.clientY); mark(drag.at);
  });
  window.addEventListener('pointerup', (e) => {
    calloff();
    if (!drag) return;
    const d = drag; drag = null; mark(null);
    if (d.moving) reorder(selection().map((i) => plan.wps[i]), d.at);
    else if (list.contains(e.target)) { select(d.i, d.e); if (!d.e.shiftKey && !d.e.ctrlKey && !d.e.metaKey) centreIfOff(plan.wps[d.i]); }
  });
  window.addEventListener('pointercancel', () => { calloff(); drag = null; mark(null); });
  list.addEventListener('click', (e) => { if (e.target.dataset.a === 'menu') { e.stopPropagation(); const r = e.target.getBoundingClientRect(); pointMenu(+e.target.closest('li').dataset.i, r.left, r.bottom); } });
  list.addEventListener('contextmenu', (e) => { const li = e.target.closest('li'); if (li) { e.preventDefault(); pointMenu(+li.dataset.i, e.clientX, e.clientY); } });
  $('planbulk').addEventListener('click', (e) => {
    const a = e.target.dataset.a, up = unlen(cfg.units === 'imperial' ? 50 : 10);
    if (a === 'higher') raiseSelected(up); else if (a === 'lower') raiseSelected(-up); else if (a === 'earlier') shift(-1); else if (a === 'later') shift(1);
    else if (a === 'delete') removeSelected();
    else if (a === 'level') { const s = selection(); remember(); const h = plan.wps[sel].alt; for (const i of s) plan.wps[i].alt = h; changed(); }
  });
}
function centreIfOff(p) { if (pm && p && pm.getSize().y && !pm.getBounds().contains([p.lat, p.lon])) centreOn(p); }

// ---- Keyboard ----
const KEYS = [['Space', 'Simulate the route; play or pause'], ['⌘/Ctrl Z', 'Undo'], ['⌘/Ctrl Shift Z, Ctrl Y', 'Redo'], ['⌘/Ctrl S', 'Save'], ['⌘/Ctrl A', 'Select all waypoints'],
  ['⌘/Ctrl D', 'Duplicate'], ['Delete, ⌫', 'Delete the selection'], ['[  ]', 'Previous, next waypoint'], ['Alt ↑ ↓', 'Fly it earlier, later'], ['Arrows', 'Move 10 m (with Shift, 100 m)'],
  ['+  −', 'Higher, lower'], ['F', 'Fit the route'], ['T', 'Top view'], ['1  2  3', 'Map, both, 3D'], ['Esc', 'Deselect, or leave the simulation'], ['?', 'This list']];
function help(on) { $('planhelp').style.display = on ? 'flex' : 'none'; }
function onKey(e) {
  const t = e.target, typing = /INPUT|SELECT|TEXTAREA/.test(t.tagName) && t.type !== 'range' && t.type !== 'checkbox', k = e.key.length === 1 ? e.key.toLowerCase() : e.key, mod = e.ctrlKey || e.metaKey;
  if (sim) return simKey(e, k);
  if (view !== 'plan' || choosing) return;
  if (mod && k === 's') { e.preventDefault(); t.blur?.(); return savePlan(); }
  if (k === 'Escape') { closeMenu(); help(false); if (typing) return t.blur(); picked.clear(); sel = -1; adding = 'wp'; placingEnd = false; dirtyAll = true; return; }
  if (typing || (t.type === 'range' && /^Arrow/.test(k))) return;
  const step = e.shiftKey ? 100 : 10, up = unlen(cfg.units === 'imperial' ? (e.shiftKey ? 100 : 25) : (e.shiftKey ? 50 : 10));
  const act = mod ? { z: () => (e.shiftKey ? undoStep(redo, undo) : undoStep(undo, redo)), y: () => undoStep(redo, undo), a: selectAll, d: duplicate }[k]
    : e.altKey ? { ArrowUp: () => shift(-1), ArrowDown: () => shift(1) }[k]
    : { Delete: removeSelected, Backspace: removeSelected, ' ': startSim, f: frameRoute, t: () => $('plantop').click(), '?': () => help(true),
      1: () => show('map'), 2: () => show('both'), 3: () => show('3d'),
      '[': () => plan.wps.length && select((sel <= 0 ? plan.wps.length : sel) - 1), ']': () => plan.wps.length && select((sel + 1) % plan.wps.length),
      '+': () => raiseSelected(up), '=': () => raiseSelected(up), '-': () => raiseSelected(-up), _: () => raiseSelected(-up),
      ArrowUp: () => nudge(0, step), ArrowDown: () => nudge(0, -step), ArrowLeft: () => nudge(-step, 0), ArrowRight: () => nudge(step, 0) }[k];
  if (!act || (/^Arrow/.test(k) && sel === -1)) return; // with nothing selected the arrows scroll the page as usual
  e.preventDefault(); closeMenu(); act();
}
function show(v) { opt.show = v; shown = ''; changed(); }

// ---- Simulation: the route flown in the hub's own 3D Vision, fed the way telemetry would be ----
let sim = null;
function startSim() {
  if (sim) return;
  if (!plan.home || !plan.wps.length) return say('Add a launch point and a waypoint first');
  if (!window.CLOUD && (demo || Date.now() - lastRx < 3000)) return say(demo ? 'Stop demo mode first' : 'The aircraft is sending telemetry. Simulate when it is switched off.', 6000);
  const eg = C.endOf(plan) && groundAt(plan.end.lat, plan.end.lon), hg = groundAt(plan.home.lat, plan.home.lon);
  const pts = C.flightTrack(plan, { ...sums(), endGround: eg != null && hg != null ? eg - hg : 0 });
  if (pts.length < 2) return say('There is nothing to fly yet');
  const lim = C.vsLimits(airNow()), w = wx()?.wind;
  const flight = C.flySim(pts, { speed: opt.speed, bank: opt.bank, loiter: opt.loiter, climbDeg: opt.climb, climbMax: lim.climbHit, sinkMax: lim.diveHit,
    endGround: eg != null && hg != null ? eg - hg : 0, wind: w ? w.at : () => ({ from: opt.windFrom, speed: opt.wind }) });
  if (!(flight.total > 1)) return say('There is nothing to fly yet');
  resetData(); closeMenu();
  sim = { pts, flight, total: flight.total, t: 0, playing: true, rate: +$('simrate').value, last: performance.now(), home: { ...plan.home }, trail: -1, jumped: true };
  document.querySelector('[data-v=synth3d]').click();
  document.body.classList.add('simming'); document.activeElement?.blur?.();
  $('simplay').textContent = 'Pause';
  requestAnimationFrame(simWatch);
}
function stopSim(why) {
  if (!sim) return;
  sim = null; document.body.classList.remove('simming');
  resetData(); lastRx = 0; ok = 0;
  if (view === 'synth3d') document.querySelector('[data-v=plan]').click();
  if (why) say(why, 6000);
}
function seek(t) { sim.t = clamp(t, 0, sim.total); sim.jumped = true; }
// The 3D view moves the flight on as it draws each frame, so the picture and the aircraft never disagree. This only
// watches for the view being left, and keeps time if the view cannot draw.
function simWatch(now) {
  if (!sim) return;
  if (view !== 'synth3d') return stopSim();
  requestAnimationFrame(simWatch);
  if (now - sim.last > 400) simTick();
}
function simTick() {
  if (!sim) return;
  const now = performance.now(), real = Math.min(0.5, Math.max(0, (now - sim.last) / 1000)); sim.last = now;
  const loading = $('v3dLoad').style.display !== 'none';
  sim.t = Math.min(sim.total, sim.t + (sim.playing && !loading ? real * sim.rate : 0));
  const f = sim.flight.at(sim.t), before = sim.flight.at(sim.t - 0.5), wrap = (d) => ((d % 360) + 360) % 360;
  const rate = sim.t > 0.5 ? (f.hdg - before.hdg) / 0.5 : 0, crs = wrap(f.crs);
  const ms = Date.now();
  Object.assign(Z, { lat: f.lat, lon: f.lon, alt: f.alt, hdg: wrap(f.hdg), crs, roll: f.roll, pitch: f.pitch, gs: f.gs, as: f.as, climb: f.vz, thr: f.thr, vn: f.gs * Math.cos(crs * RAD), ve: f.gs * Math.sin(crs * RAD), trate: rate, crm: rate });
  Home = sim.home; lastRx = ms;
  const msg = (f2) => ({ f: f2, t: ms, t0: ms - 1000, n: 2 });
  V.HEARTBEAT = msg({ base_mode: 128 | 1, type: 1, autopilot: 3, custom_mode: 10, system_status: 4 });
  V.GPS_RAW_INT = msg({ fix_type: 3, satellites_visible: 16, eph: 70, lat: f.lat * 1e7, lon: f.lon * 1e7 });
  St.armed = true; St.t0 = ms - sim.t * 1000; St.t1 = null;
  if (sim.jumped) { P.length = 0; trackVer++; sim.trail = -1; sim.jumped = false; }
  if (sim.t - sim.trail > 0.6) { sim.trail = sim.t; addP(f.lat, f.lon, f.alt); }
  const item = sim.pts[f.k]?.item ?? -1, finish = C.endOf(plan), to = item >= 0 ? plan.wps[item] : finish || sim.home;
  $('simnext').textContent = sim.t >= sim.total ? 'Arrived' : to ? `Next: ${item >= 0 ? item + 1 + ' ' + (KINDS[kindOf(to)].tag || '').toLowerCase() : finish ? 'end point' : 'launch'} · ${fmtD(metres(f, to))}` : '';
  $('simtime').textContent = fmtT(sim.t) + ' / ' + fmtT(sim.total);
  if (document.activeElement !== $('simpos')) $('simpos').value = Math.round(sim.t / sim.total * 1000);
  if (sim.t >= sim.total && sim.playing) { sim.playing = false; $('simplay').textContent = 'Replay'; }
}
// The planned route and its numbered points, drawn over the 3D view with the same camera.
function drawSimRoute() {
  const c = $('simov'), m = window.v3dVP, w = c.clientWidth, h = c.clientHeight, dpr = v3dDpr();
  if (!m || !w) return;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const home = sim.home, kx = R_M * Math.cos(home.lat * RAD);
  const clip = (p) => { const x = (p.lon - home.lon) * kx, y = p.alt, z = (p.lat - home.lat) * R_M; return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[3] * x + m[7] * y + m[11] * z + m[15]]; };
  const scr = (q) => [(q[0] / q[2] + 1) / 2 * w, (1 - q[1] / q[2]) / 2 * h];
  g.lineCap = g.lineJoin = 'round';
  const planned = sim.pts.map(clip);
  g.setLineDash([6, 8]); strokeClipped(g, planned, scr, 'rgba(255,255,255,.45)', 1.5); g.setLineDash([]);
  // the way the aircraft really goes, a smooth curve: finely near it, more coarsely far off
  const ahead = [], behind = [];
  for (let t = sim.t + 0.8; t < sim.total && ahead.length < 1500; t += t - sim.t < 45 ? 0.25 : 1.5) ahead.push(clip(sim.flight.at(t)));
  for (let t = Math.max(0, sim.t - 25); t < sim.t - 0.8; t += 0.25) behind.push(clip(sim.flight.at(t)));
  strokeClipped(g, behind, scr, 'rgba(255,255,255,.35)', 2.5);
  strokeClipped(g, ahead, scr, 'rgba(20,10,30,.45)', 6);
  strokeClipped(g, ahead, scr, 'rgba(255,134,226,.95)', 3);
  g.font = '600 12px system-ui,"Segoe UI",sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  [...plan.wps, ...(C.endOf(plan) ? [plan.end] : [])].forEach((p, i) => {
    const q = clip(p); if (q[2] < 30 || i > 120) return;
    const [x, y] = scr(q);
    g.beginPath(); g.arc(x, y, 10, 0, 7); g.fillStyle = 'rgba(123,31,162,.9)'; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.stroke();
    g.fillStyle = '#fff'; g.fillText(p === plan.end ? 'E' : i + 1, x, y + 0.5);
  });
}
// One unbroken line through points in clip space, cut cleanly where it passes behind the camera.
function strokeClipped(g, pts, scr, colour, width) {
  const NEAR = 2, cut = (a, b) => { const f = (NEAR - a[2]) / (b[2] - a[2]); return a.map((v, i) => v + (b[i] - v) * f); };
  g.beginPath(); g.strokeStyle = colour; g.lineWidth = width;
  let drawing = false;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[i - 1];
    if (p[2] >= NEAR) {
      if (!drawing) { if (q) { g.moveTo(...scr(cut(q, p))); g.lineTo(...scr(p)); } else g.moveTo(...scr(p)); drawing = true; }
      else g.lineTo(...scr(p));
    } else if (drawing) { g.lineTo(...scr(cut(q, p))); drawing = false; }
  }
  g.stroke();
}
// ---- Following a plan in flight: the chosen route and the path flown, drawn over 3D Vision ----
// Only a picture: nothing is sent to the aircraft, and it works in any flight mode. What is shown is chosen on each device
// for itself (kept in this browser), so two screens on one hub can show different things.
const fly = { id: '', trail: false };
try { const s = JSON.parse(localStorage.getItem('follow3d')); if (s) Object.assign(fly, { id: typeof s.id === 'string' ? s.id : '', trail: s.trail === true }); } catch (e) {}
let flyRoute = null, flyLast = -1;    // {plan, track} of the chosen plan
const keepFly = () => { try { localStorage.setItem('follow3d', JSON.stringify(fly)); } catch (e) {} };
async function loadFollow() {
  const pick = $('v3dRoute'), list = await hub('/plans');
  if (!list.plans) return;           // the hub is away: keep showing what is here
  if (fly.id && !list.plans.some((p) => p.id === fly.id)) { fly.id = ''; keepFly(); }
  setHTML(pick, '<option value="">Flight plan: none</option>' + list.plans.map((p) => `<option value="${p.id}">Plan: ${esc(p.name)}</option>`).join(''));
  pick.value = fly.id;
  const r = fly.id ? await hub('/plans?id=' + fly.id) : null;
  if (r && r.status !== 200) return;
  const next = r && { plan: routeOf(r), track: null };
  if (next) next.track = C.flightTrack(next.plan, sums());
  if (JSON.stringify(next) !== JSON.stringify(flyRoute)) { flyRoute = next; flyLast = -1; }
  followShown();
}
function followShown() {
  $('v3dTrail').textContent = 'Flown trail: ' + (fly.trail ? 'On' : 'Off'); $('v3dTrail').classList.toggle('on', fly.trail);
  $('synth3d').classList.toggle('following', !!(flyRoute || fly.trail));
}
function followText(f, p) {
  const off = Math.abs(f.off), up = Math.abs(f.above), n = f.item;
  const next = n >= 0 && n < p.wps.length ? 'waypoint ' + (n + 1) : C.endOf(p) ? 'the end point' : 'home';
  return [off < 5 ? 'On the route' : `${fmtD(off)} ${f.off > 0 ? 'right' : 'left'} of route`, up < 5 ? 'on height' : `${fmtH(up)} ${f.above > 0 ? 'high' : 'low'}`, `${next} in ${fmtD(f.toGo)}`].join(' · ');
}
// Called by 3D Vision each frame, after it has drawn the world.
function drawFollow() {
  const note = $('v3dFollow');
  if (sim) { note.style.display = 'none'; drawSimRoute(); return; }
  if (!(flyRoute || fly.trail)) { note.style.display = 'none'; clearCanvas($('simov')); return; }
  const c = $('simov'), m = window.v3dVP, w = c.clientWidth, h = c.clientHeight, dpr = window.devicePixelRatio || 1;
  const org = Home || (P.length ? { lat: P[0][0], lon: P[0][1] } : null);
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const here = org && Z.lat != null ? { lat: Z.lat, lon: Z.lon, alt: Z.alt || 0 } : null;
  let found = null;
  if (flyRoute && here) { found = C.follow(flyRoute.track, here, Z.gs > 3 ? Z.crs ?? Z.hdg : null, flyLast); if (found) flyLast = found.index; }
  note.style.display = flyRoute ? '' : 'none';
  const words = !flyRoute ? '' : !flyRoute.track.length ? 'That plan has no route yet' : !found ? 'Waiting for a GPS position…' : followText(found, flyRoute.plan);
  if (note.textContent !== words) note.textContent = words;
  if (!m || !w || !org) return;
  const kx = R_M * Math.cos(org.lat * RAD);
  const clip = (lat, lon, y) => { const x = (lon - org.lon) * kx, z = (lat - org.lat) * R_M; return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[3] * x + m[7] * y + m[11] * z + m[15]]; };
  const scr = (q) => [(q[0] / q[2] + 1) / 2 * w, (1 - q[1] / q[2]) / 2 * h];
  const line = (a, b) => {
    if (a[2] < 1 && b[2] < 1) return;
    if (a[2] < 1 || b[2] < 1) { const f = (1 - a[2]) / (b[2] - a[2]), mid = a.map((v, i) => v + (b[i] - v) * f); if (a[2] < 1) a = mid; else b = mid; }
    g.moveTo(...scr(a)); g.lineTo(...scr(b));
  };
  const path = (pts, colour, width, dash) => {
    g.beginPath(); g.setLineDash(dash || []); g.strokeStyle = colour; g.lineWidth = width;
    for (let i = 1, a = pts.length && clip(...pts[0]); i < pts.length; i++) { const b = clip(...pts[i]); line(a, b); a = b; }
    g.stroke(); g.setLineDash([]);
  };
  g.lineCap = 'round';
  const trail = fly.trail ? P.map((p) => [p[0], p[1], p[2] || 0]) : [];
  if (flyRoute) path(flyRoute.track.map((p) => [p.lat, p.lon, p.alt]), 'rgba(255,134,226,.92)', 3);
  if (trail.length) { if (here) trail.push([here.lat, here.lon, here.alt]); path(trail, 'rgba(255,216,74,.95)', 2.5); }
  if (flyRoute) {
    const p = flyRoute.plan;
    g.font = '600 12px system-ui,"Segoe UI",sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    [...p.wps, ...(C.endOf(p) ? [p.end] : [])].forEach((q, i) => {
      const top = clip(q.lat, q.lon, q.alt); if (top[2] < 15) return;
      const ground = clip(q.lat, q.lon, v3dElev((q.lon - org.lon) * kx, (q.lat - org.lat) * R_M));
      g.beginPath(); g.strokeStyle = 'rgba(255,255,255,.55)'; g.lineWidth = 1; line(top, ground); g.stroke();   // how high it stands
      const [x, y] = scr(top);
      g.beginPath(); g.arc(x, y, 10, 0, 7); g.fillStyle = found && found.item === i ? '#c2188f' : 'rgba(123,31,162,.9)'; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.stroke();
      g.fillStyle = '#fff'; g.fillText(q === p.end ? 'E' : i + 1, x, y + 0.5);
    });
  }
  if (here) drawInset(g, w, h, here, trail);
}
// A small map from straight above, heading up: the clearest picture of being left or right of the line.
function drawInset(g, w, h, here, trail) {
  const size = Math.round(Math.max(110, Math.min(190, w * 0.22))), x = 10, y = 48, half = size / 2;   // under the flight-mode badge
  const reach = 250 + (Z.gs || 0) * 12, k = half / reach, kx = R_M * Math.cos(here.lat * RAD), a = (Z.hdg ?? Z.crs ?? 0) * RAD;
  const at = (lat, lon) => { const e = (lon - here.lon) * kx * k, n = (lat - here.lat) * R_M * k; return [x + half + e * Math.cos(a) - n * Math.sin(a), y + half - (e * Math.sin(a) + n * Math.cos(a))]; };
  g.save(); g.beginPath(); g.rect(x, y, size, size); g.fillStyle = 'rgba(10,14,20,.62)'; g.fill(); g.clip();
  const path = (pts, colour, width) => { g.beginPath(); g.strokeStyle = colour; g.lineWidth = width; pts.forEach((p, i) => g[i ? 'lineTo' : 'moveTo'](...at(p[0], p[1]))); g.stroke(); };
  if (flyRoute) path(flyRoute.track.map((p) => [p.lat, p.lon]), '#ff86e2', 3);
  if (trail.length) path(trail, '#ffd84a', 2);
  g.translate(x + half, y + half); g.beginPath(); g.moveTo(0, -8); g.lineTo(6, 7); g.lineTo(0, 4); g.lineTo(-6, 7); g.closePath(); g.fillStyle = '#fff'; g.fill(); g.strokeStyle = '#10161f'; g.lineWidth = 1; g.stroke();
  g.restore();
  g.fillStyle = 'rgba(255,255,255,.85)'; g.font = '11px system-ui,"Segoe UI",sans-serif'; g.textAlign = 'right'; g.textBaseline = 'bottom'; g.fillText(fmtD(reach), x + size - 5, y + size - 3);
}
const clearCanvas = (c) => c.getContext('2d').clearRect(0, 0, c.width, c.height);
function initFollow() {
  window.planFollow = { tick: simTick, draw: drawFollow };
  if (window.CLOUD) return;
  $('v3dRoute').onchange = () => { fly.id = $('v3dRoute').value; $('v3dRoute').blur(); keepFly(); flyRoute = null; followShown(); loadFollow(); };
  $('v3dTrail').onclick = () => { fly.trail = !fly.trail; keepFly(); followShown(); };
  $('nav').addEventListener('click', (e) => { if (e.target.dataset.v === 'synth3d') loadFollow(); });
  window.addEventListener('hubplans', loadFollow);
  followShown(); loadFollow();
}

function simKey(e, k) {
  if (/SELECT/.test(e.target.tagName) && k !== 'Escape') return;
  const play = () => $('simplay').click();
  const act = { ' ': play, Escape: () => stopSim(), ArrowLeft: () => seek(sim.t - (e.shiftKey ? 30 : 5)), ArrowRight: () => seek(sim.t + (e.shiftKey ? 30 : 5)),
    ArrowUp: () => simSpeed(1), ArrowDown: () => simSpeed(-1) }[k];
  if (!act) return;
  e.preventDefault(); act();
}
function simSpeed(d) { const s = $('simrate'); s.selectedIndex = clamp(s.selectedIndex + d, 0, s.options.length - 1); if (sim) sim.rate = +s.value; }
function initSim() {
  window.planSim = { stop: stopSim };
  $('plansim').onclick = startSim;
  $('simplay').onclick = () => { if (!sim) return; if (sim.t >= sim.total) { seek(0); sim.playing = true; } else sim.playing = !sim.playing; $('simplay').textContent = sim.playing ? 'Pause' : 'Play'; };
  $('simback').onclick = () => { if (sim) seek(0); };
  $('simexit').onclick = () => stopSim();
  $('simpos').oninput = () => { if (sim) seek(+$('simpos').value / 1000 * sim.total); };
  $('simpos').onchange = () => $('simpos').blur();
  $('simrate').onchange = () => { if (sim) sim.rate = +$('simrate').value; $('simrate').blur(); };
}

// ---- Airspace along the route, from the hub (the same data as the Map tab) ----
let airKey = '', airFeatures = [], airHits = [], airTimer = null, airError = '';
function wantAirspace() {
  const pts = res.legs.flatMap((l) => [l.a, l.b]);
  if (!pts.length) { airKey = ''; airFeatures = []; airError = ''; return; }
  const lats = pts.map((p) => p.lat), lons = pts.map((p) => p.lon), round = (v, f) => (f(v * 50) / 50).toFixed(2);
  const q = `layers=controlled,special,tfr,uasfm,local&w=${round(Math.min(...lons), Math.floor)}&s=${round(Math.min(...lats), Math.floor)}&e=${round(Math.max(...lons), Math.ceil)}&n=${round(Math.max(...lats), Math.ceil)}`;
  if (q === airKey) return;
  airKey = q; airFeatures = []; airError = 'Checking airspace…';
  clearTimeout(airTimer);
  airTimer = setTimeout(async () => {
    const r = await hub('/airspace?' + q);
    if (q !== airKey) return;
    if (!r.layers) airError = 'Airspace could not be checked';
    else {
      airFeatures = Object.values(r.layers).flatMap((l) => l.features || []);
      const layers = Object.values(r.layers);
      airError = layers.some((l) => l.skipped) ? 'The route is too long for the airspace check' : layers.some((l) => l.error && !l.features?.length) ? 'Some airspace data could not be loaded' : '';
    }
    dirtyAll = true;
  }, 1200);
}
function checkAirspace() {
  wantAirspace();
  airHits = [];
  if (!res.legs.length) return;
  const ceilings = [];
  for (const hit of C.crosses(airFeatures, res.legs)) {
    const p = hit.props, feature = airFeatures.find((f) => f.properties === p);
    if (p.kind === 'uasfm') { if (hit.highest != null && hit.highest * 3.28084 > p.ceilingFt + 1) ceilings.push({ ft: p.ceilingFt, feature }); continue; }
    airHits.push({ level: ['prohibited', 'restricted', 'tfr', 'nsuas', 'nda'].includes(p.kind) ? 'hit' : 'low', text: `Route passes through ${p.name} (${asRange(p)})`, feature });
  }
  if (ceilings.length) { const low = Math.min(...ceilings.map((c) => c.ft)); airHits.push({ level: 'low', text: `Above the FAA drone ceiling (as low as ${low} ft) in ${ceilings.length} grid square${ceilings.length === 1 ? '' : 's'}`, feature: ceilings[0].feature }); }
  airHits = airHits.slice(0, 12);
  if (airError) airHits.push({ level: 'note', text: airError });
  else airHits.push({ level: 'note', text: 'Airspace is advisory: check official sources and NOTAMs before flying.' });
}

// ---- Tools ----
function tool(name) {
  if (!plan.wps.length) return say('Add a waypoint first');
  const before = snapshot();
  if (name === 'reverse') { C.reverse(plan); const i = plan.wps.findIndex((w) => kindOf(w) === 'approach'); if (i >= 0) plan.wps.push(...plan.wps.splice(i, 1)); say('Route reversed'); }
  else if (name === 'raise') {
    const n = C.fixHeights(plan, groundAt, opt.clear, sums());
    if (n < 0) return say('The ground under the route is not all loaded yet. Try again in a moment.', 6000);
    say(n ? `Raised ${n} item${n === 1 ? '' : 's'} to stay ${fmtH(opt.clear)} above the ground` : 'Nothing needed raising');
  } else if (name === 'follow') {
    const g0 = plan.home && groundAt(plan.home.lat, plan.home.lon);
    if (g0 == null || plan.wps.some((w) => groundAt(w.lat, w.lon) == null)) return say('The ground under the route is not all loaded yet. Try again in a moment.', 6000);
    for (const w of plan.wps) if (kindOf(w) !== 'approach') w.alt = Math.round(clamp(groundAt(w.lat, w.lon) - g0 + opt.alt, -100, 6000));
    if (C.endOf(plan) && groundAt(plan.end.lat, plan.end.lon) != null) plan.end.alt = Math.round(clamp(groundAt(plan.end.lat, plan.end.lon) - g0 + opt.alt, -100, 6000));
    C.fixHeights(plan, groundAt, opt.clear, sums());
    say(`Heights set ${fmtH(opt.alt)} above the ground, and raised where a leg needed it`, 6000);
  } else if (name === 'simplify') {
    const next = C.simplify(plan.wps, 15), n = plan.wps.length - next.length;
    if (!n) return say('No waypoint can go without changing the shape of the route');
    plan.wps = next; picked.clear(); say(`Removed ${n} waypoint${n === 1 ? '' : 's'} that added less than ${fmtH(15)} of shape. Undo brings them back.`, 6000);
  } else if (name === 'level') { for (const w of plan.wps) w.alt = Math.round(opt.alt); if (plan.end) plan.end.alt = Math.round(opt.alt); say(`Every height set to ${fmtH(opt.alt)}`); }
  else if (name === 'print') return printLog();
  remember(before); sel = -1; changed();
}
function printLog() {
  const wind = wx() ? `${wx().label}. Course / heading to steer.` : opt.wind > 0 ? `Wind ${deg(opt.windFrom)} at ${Math.round(CV.spd(opt.wind))} ${UN.spd()}. Course / heading to steer.` : 'No wind entered.';
  $('navlog').innerHTML = `<h1>${esc($('planname').value.trim() || 'Flight plan')}</h1><p>${esc($('plansum').textContent)}<br>${new Date().toLocaleString()} · Cruise ${Math.round(CV.spd(opt.speed))} ${UN.spd()} · ${wind}` +
    `${plan.home ? '<br>Launch ' + plan.home.lat.toFixed(6) + ', ' + plan.home.lon.toFixed(6) : ''}${res.route.laps !== 1 ? '<br>Laps: ' + (res.route.laps || 'until taken over') : ''}</p>` +
    `<table><thead><tr><th>#</th><th>Item</th><th>Height</th><th>Above ground</th><th>Distance</th><th>Course${windy() ? ' / heading' : ''}</th><th>Time</th><th>Check</th><th></th></tr></thead><tbody>${rows(false)}</tbody></table>` +
    `<h2>Flight check</h2><ul>${checks().map(([, t]) => `<li>${esc(t)}</li>`).join('')}</ul>`;
  document.body.classList.add('printlog'); window.print();
}

// ---- Buttons, pointer handling and the frame loop ----
// metric range of each flight setting's slider, and how it is shown
const SLIDERS = { planalt: ['len', 10, 400, 'alt'], planmin: ['len', 0, 150, 'clear'], planspd: ['spd', 5, 45, 'speed'], planbank: ['', 10, 55, 'bank'], planloiter: ['len', 30, 300, 'loiter'], planclimb: ['', 5, 45, 'climb'], planwspd: ['spd', 0, 25, 'wind'], planendure: ['', 0, 120, 'endure'] };
function initSliders() {
  for (const id in SLIDERS) {
    const box = $(id), label = box.parentElement, r = document.createElement('input');
    r.type = 'range'; r.id = id + 'r'; r.setAttribute('aria-label', label.textContent.trim());
    // the words and their unit stay together; only the box and the slider are laid out beside them
    const words = document.createElement('span'); while (label.firstChild !== box) words.append(label.firstChild); label.prepend(words);
    label.classList.add('slide'); box.after(r);
    r.oninput = () => { box.value = r.value; box.onchange(); };
  }
  const wrap = document.createElement('div'); wrap.id = 'winddial'; wrap.innerHTML = dialSVG('wind', opt.windFrom, 'Wind from');
  $('planwdir').after(wrap);
  for (const [id, by] of [['planlaps', 0]]) {
    const box = $(id), minus = document.createElement('button'), plus = document.createElement('button'), row = document.createElement('span');
    row.className = 'stepper'; minus.type = plus.type = 'button'; minus.className = plus.className = 'chip'; minus.textContent = '−'; plus.textContent = '+';
    box.before(row); row.append(minus, box, plus);
    const step = (d) => (e) => { e.preventDefault(); box.value = Math.max(by, Math.min(100, (plan.laps || by) + d)) || ''; box.onchange(); };
    minus.onclick = step(-1); plus.onclick = step(1);
  }
}
function syncSliders() {
  const show = { len: (m) => CV.len(m), spd: (m) => CV.spd(m), '': (m) => m };
  for (const id in SLIDERS) {
    const [unit, min, max, key] = SLIDERS[id], r = $(id + 'r'); if (!r) continue;
    const v = Math.round(show[unit](opt[key]));
    r.min = Math.min(v, Math.round(show[unit](min))); r.max = Math.max(v, Math.round(show[unit](max)));
    if (document.activeElement !== r) r.value = v;
  }
  if (!dialDrag) document.querySelector('#winddial path')?.setAttribute('transform', `rotate(${Math.round(opt.windFrom)} 42 42)`);
}
function syncControls() {
  syncSliders();
  const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  set('planalt', Math.round(CV.len(opt.alt))); set('planmin', Math.round(CV.len(opt.clear))); set('planspd', Math.round(CV.spd(opt.speed)));
  set('planbank', opt.bank); set('planloiter', Math.round(CV.len(opt.loiter))); set('planclimb', opt.climb); set('planwdir', Math.round(opt.windFrom)); set('planwspd', Math.round(CV.spd(opt.wind))); set('planendure', opt.endure || '');
  set('planextra', opt.extra);
  set('planaircraft', opt.aircraft); set('planweight', opt.weight); set('planpacks', opt.packs); set('planmah', opt.mah); set('planamps', opt.amps);
  for (const e of document.querySelectorAll('.planair')) e.style.display = opt.aircraft === 'altus' ? '' : 'none';
  $('planendure').parentElement.style.display = opt.aircraft === 'altus' ? 'none' : '';
  set('planadd', adding); set('planend', plan.rth ? (plan.land ? 'land' : 'home') : plan.end || placingEnd ? (plan.land ? 'pointland' : 'point') : 'circle'); set('planlaps', plan.laps === 0 ? '' : plan.laps);
  $('planend').disabled = plan.wps.some((w) => kindOf(w) === 'approach');
  $('plansmooth').textContent = 'Smooth turns: ' + (plan.smooth ? 'On' : 'Off'); $('plansmooth').classList.toggle('on', plan.smooth);
  for (const e of document.querySelectorAll('.planlen')) e.textContent = UN.len();
  for (const e of document.querySelectorAll('.planspdu')) e.textContent = UN.spd();
  $('planimg').textContent = opt.img === 'sat' ? 'Imagery: Satellite' : 'Imagery: Map';
  $('plandrag').textContent = opt.drag === 'move' ? 'Drag moves: Position' : 'Drag moves: Height';
  $('planundo').disabled = !undo.length; $('planredo').disabled = !redo.length;
  for (const b of $('planshow').children) b.classList.toggle('on', b.dataset.show === opt.show);
  $('plangrid').dataset.show = opt.show;
  $('planhint').textContent = !plan.home ? 'Click where you will take off' : placingEnd ? 'Click where the flight should end' : !plan.wps.length ? 'Now click to add waypoints' : adding !== 'wp' ? `Click where the ${KINDS[adding].name.toLowerCase()} goes` : '';
  $('planhere').style.display = typeof Home !== 'undefined' && Home ? '' : 'none';
}

function initControls() {
  const num = (id, f) => { $(id).onchange = () => { const v = +$(id).value; if ($(id).value !== '' && Number.isFinite(v)) f(v); $(id).blur(); changed(); }; };
  $('cloudlist').addEventListener('click', (e) => { const id = e.target.dataset.id; if (id) fetchCloud([id]); });
  $('cloudall').onclick = () => fetchCloud((cloudView?.plans || []).filter((p) => p.status === 'new' || p.status === 'update').map((p) => p.id));
  $('cloudlogout').onclick = logoutCloud;
  $('cloudcheck').onclick = () => refreshCloud(true);
  initPicker();
  window.addEventListener('hubplans', () => { refreshSaved(); refreshCloud(false); });
  num('planalt', (v) => { opt.alt = clamp(unlen(v), 5, 6000); });
  num('planmin', (v) => { opt.clear = clamp(unlen(v), 0, 1000); });
  num('planspd', (v) => { opt.speed = clamp(unspd(v), 1, 150); });
  $('planaircraft').onchange = () => { opt.aircraft = $('planaircraft').value; $('planaircraft').blur(); changed(); };
  num('planweight', (v) => { opt.weight = clamp(Math.round(v), 300, 3000); });
  num('planpacks', (v) => { opt.packs = clamp(Math.round(v), 1, 6); });
  num('planmah', (v) => { opt.mah = clamp(Math.round(v), 300, 10000); });
  num('planamps', (v) => { opt.amps = clamp(v, 1, 30); });
  num('planextra', (v) => { opt.extra = clamp(v, 0, 60); });
  num('planbank', (v) => { opt.bank = clamp(v, 5, 60); });
  num('planloiter', (v) => { opt.loiter = clamp(unlen(v), 20, 1000); });
  num('planclimb', (v) => { opt.climb = clamp(v, 3, 60); });
  num('planwdir', (v) => { opt.windFrom = ((v % 360) + 360) % 360; });
  num('planwspd', (v) => { opt.wind = clamp(unspd(v), 0, 100); });
  $('planendure').onchange = () => { opt.endure = clamp(Math.round(+$('planendure').value) || 0, 0, 1000); $('planendure').blur(); changed(); };
  $('planadd').innerHTML = Object.entries(KINDS).map(([k, v]) => `<option value="${k}">${v.name}</option>`).join('');
  $('planadd').onchange = () => { adding = $('planadd').value; $('planadd').blur(); if (adding !== 'wp') say(plan.home ? `Click where the ${KINDS[adding].name.toLowerCase()} goes` : 'Click to set the launch point first', 5000); changed(); };
  $('planend').onchange = () => { const v = $('planend').value; $('planend').blur(); setFinish(v); };
  $('planlaps').onchange = () => { remember(); const v = $('planlaps').value; plan.laps = v === '' || +v <= 0 ? 0 : clamp(Math.round(+v), 1, 100); $('planlaps').blur(); changed(); };
  $('plansmooth').onclick = () => { remember(); plan.smooth = !plan.smooth; changed(); };
  $('plantool').onchange = () => { const v = $('plantool').value; $('plantool').value = ''; $('plantool').blur(); tool(v); };
  $('planchecks').addEventListener('click', (e) => { const b = e.target.closest('button[data-fix]'), f = b && offers[+b.dataset.fix]; if (f) f.sight ? raiseIntoSight() : addCircle(f); });
  $('planitem').addEventListener('change', editItem);
  $('planitem').addEventListener('input', editItem);
  $('planitem').addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (!b) return; if (b.dataset.f === 'land') { $('planitem')._h = null; return setFinish(+b.dataset.v ? 'pointland' : 'point'); } if (!plan.wps[sel]) return; remember(); setField(plan.wps[sel], b.dataset.f, +b.dataset.v); $('planitem')._h = null; changed(); });
  initSliders(); initDials(); initList(); initSim();
  $('planredo').onclick = () => undoStep(redo, undo);
  $('plankeys').onclick = () => help(true);
  $('planhelpbody').innerHTML = KEYS.map(([k, v]) => `<kbd>${k}</kbd><span>${v}</span>`).join('');
  $('planhelpx').onclick = () => help(false);
  $('planhelp').addEventListener('click', (e) => { if (e.target === $('planhelp')) help(false); });
  document.addEventListener('pointerdown', (e) => { if (!$('planmenu').contains(e.target)) closeMenu(); }, true);
  window.addEventListener('scroll', closeMenu, { passive: true });
  window.addEventListener('keydown', onKey);
  $('planrows').addEventListener('contextmenu', (e) => { const tr = e.target.closest('tr[data-i]'); if (tr && e.target.tagName !== 'INPUT') { e.preventDefault(); pointMenu(+tr.dataset.i, e.clientX, e.clientY); } });
  $('planitem').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
  window.addEventListener('afterprint', () => document.body.classList.remove('printlog'));
  $('planshow').onclick = (e) => { const v = e.target.dataset.show; if (v) show(v); };
  if (window.isSecureContext && navigator.geolocation) $('planloc').style.display = ''; // browsers only offer it over https or on this computer
  $('planloc').onclick = () => navigator.geolocation.getCurrentPosition(({ coords }) => {
    setOrigin(coords.latitude, coords.longitude); cam.dist = 3000; mesh.R = 0; rememberPlace();
    if (pm) { quiet = true; pm.setView([coords.latitude, coords.longitude], 15, { animate: false }); quiet = false; }
  }, () => say('Your location is not available', 5000), { timeout: 10000 });
  $('planimg').onclick = () => { opt.img = opt.img === 'sat' ? 'map' : 'sat'; changed(); };
  $('plandrag').onclick = () => { opt.drag = opt.drag === 'move' ? 'alt' : 'move'; changed(); };
  $('planfit').onclick = frameRoute;
  $('plantop').onclick = () => { cam.yaw = 0; cam.pit = cam.pit > 1.4 ? 0.75 : 1.5; dirty3d = true; };
  $('planundo').onclick = () => undoStep(undo, redo);
  $('planclear').onclick = () => { if (!(plan.home || plan.wps.length) || !confirm('Delete the whole route?')) return; remember(); plan.home = null; plan.wps = []; plan.end = null; plan.rth = true; placingEnd = false; plan.laps = 1; sel = -1; changed(); };
  $('planhere').onclick = () => { if (!Home) return; remember(); plan.home = { lat: Home.lat, lon: Home.lon }; sel = -2; frameRoute(); changed(); };
  $('planexp').onclick = () => {
    if (!plan.wps.length) return say('Add a waypoint first');
    res = C.analyse(plan, groundAt, opt.clear, 30, sums());
    const n = res.route.items.length;
    if (n > MAX_WPS) return say(`Not exported: this needs ${n} waypoints and INAV holds ${MAX_WPS}. Turn off Smooth turns or make the patterns smaller.`, 9000);
    const bad = checks().filter((c) => c[0] === 'hit');
    if (bad.length && !confirm('This route has serious problems:\n\n' + bad.map((c) => '• ' + c[1]).join('\n') + '\n\nExport it anyway?')) return;
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([C.toMission(plan, sums())], { type: 'application/xml' }));
    a.download = ($('planname').value.trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').slice(0, 40) || 'route') + '.mission';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    say(`INAV mission exported (${n} waypoints). Load it in INAV Configurator or mwp.`, 6000);
  };
  $('planimp').onclick = () => $('planfile').click();
  $('planfile').onchange = async () => {
    const file = $('planfile').files[0]; $('planfile').value = '';
    if (!file) return;
    try {
      if (file.size > 1e6) throw new Error('That file is too large to be a mission.');
      const { plan: p, skipped } = C.fromMission(await file.text());
      remember();
      const home = p.home || plan.home;
      Object.assign(plan, p, { home: home || { lat: p.wps[0].lat, lon: p.wps[0].lon } });
      sel = -1; res = C.analyse(plan, groundAt, opt.clear, 30, sums()); frameRoute(); changed();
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
      if (plan.wps.length >= MAX_WPS) return say('A plan holds at most ' + MAX_WPS + ' items');
      const w = plan.wps[i], p = i ? plan.wps[i - 1] : plan.home || w;
      remember(); plan.wps.splice(i, 0, { lat: (p.lat + w.lat) / 2, lon: (p.lon + w.lon) / 2, alt: i ? Math.round((p.alt + w.alt) / 2) : w.alt }); sel = i; changed();
    } else if (e.target.tagName !== 'INPUT') select(i, e);
  });
  $('planrows').addEventListener('change', (e) => {
    const i = +e.target.closest('tr').dataset.i, v = +e.target.value;
    if (e.target.value !== '' && Number.isFinite(v)) { remember(); setAlt(i, unlen(v)); sel = i; }
    e.target.blur(); changed();
  });
  $('planrows').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

  // the 3D view: drag to turn, right-drag to slide, wheel or pinch to zoom, click the ground to add, drag a number to move it
  const box = $('plan3d'), pts = new Map();
  let drag = null, pinch = 0, calloff = () => {};
  const handleAt = (x, y, touch) => { let hit = null; for (const m of handles) { const d = Math.hypot(m.x - x, m.y - y); if (d < (touch ? 26 : 16) && (!hit || d < hit.d)) hit = { ...m, d }; } return hit; };
  const menu3d = (x, y, cx, cy, touch) => {
    const hit = handleAt(x, y, touch);
    if (hit) return pointMenu(hit.i, cx, cy);
    const g = pickGround(x, y); if (g) { const q = toLL(...g); groundMenu(q.lat, q.lon, cx, cy); }
  };
  const at = (e) => { const r = box.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const zoom = (f) => { cam.dist = clamp(cam.dist * f, 150, 60000); dirty3d = true; };
  box.addEventListener('contextmenu', (e) => e.preventDefault());
  box.addEventListener('wheel', (e) => { e.preventDefault(); zoom(Math.exp(e.deltaY * 0.0012)); }, { passive: false });
  box.addEventListener('pointerdown', (e) => {
    if (!org || !basis) return;
    box.setPointerCapture(e.pointerId); box.focus({ preventScroll: true });
    const [x, y] = at(e); pts.set(e.pointerId, [x, y]);
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); drag = { kind: 'two', x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 }; return; }
    const hit = handleAt(x, y, e.pointerType === 'touch');
    closeMenu(); calloff = longPress(e, () => { drag = null; menu3d(x, y, e.clientX, e.clientY, true); });
    if (hit && e.button === 0) { select(hit.i, e); drag = { kind: 'point', i: hit.i, x, y, sx: x, sy: y, moved: false, before: snapshot(), dx: hit.x - x, dy: hit.y - y }; dirtyAll = true; }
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
    calloff();
    const dx = x - drag.x, dy = y - drag.y; drag.x = x; drag.y = y; drag.moved = true; dirty3d = true;
    if (drag.kind === 'turn') { cam.yaw += dx * 0.006; cam.pit = clamp(cam.pit + dy * 0.006, 0.06, 1.55); }
    else if (drag.kind === 'pan') pan(dx, dy);
    else {
      const p = pointOf(drag.i);
      if (drag.i !== -2 && (opt.drag === 'alt') !== e.shiftKey) { const [wx, wz] = toW(p.lat, p.lon), c = camSpace([wx, markY(p), wz]); if (c[2] > 1) setAlt(drag.i, p.alt - dy * 2 * c[2] * Math.tan(FOV / 2) / wsize()[1] / Math.max(0.3, Math.cos(cam.pit))); }
      else {
        const hit = drag.i === -2 ? pickGround(x + drag.dx, y + drag.dy) : pickPlane(x + drag.dx, y + drag.dy, markY(p));
        if (hit) { const q = toLL(...hit); if (Math.abs(q.lat) <= 85) { p.lat = q.lat; p.lon = q.lon; changed(); } }
      }
    }
  });
  const end = (e) => {
    calloff();
    if (!pts.delete(e.pointerId) || !drag) return;
    if (e.type === 'pointerup' && !drag.moved && (drag.button === 2 || (drag.kind === 'point' && e.button === 2))) { const [x, y] = at(e); drag = null; return menu3d(x, y, e.clientX, e.clientY); }
    if (drag.kind === 'point' && drag.moved) remember(drag.before);
    else if (drag.kind === 'turn' && !drag.moved && e.type === 'pointerup' && drag.button === 0 && !e.shiftKey) { const hit = pickGround(drag.sx, drag.sy); if (hit) { const q = toLL(...hit); addPoint(q.lat, q.lon); } }
    drag = null; dirtyAll = true;
  };
  box.addEventListener('pointerup', end); box.addEventListener('pointercancel', end);

  const c = $('planprof'), py = (e) => e.clientY - c.getBoundingClientRect().top;
  c.addEventListener('pointerdown', (e) => {
    if (!prof) return;
    if (e.button !== 0) return;
    const x = e.clientX - c.getBoundingClientRect().left, y = py(e), hit = prof.dots.find((d) => Math.hypot(d.x - x, d.y - y) < 18);
    if (!hit) return;
    c.setPointerCapture(e.pointerId); remember(); profDrag = sel = hit.i; dirtyAll = true;
  });
  c.addEventListener('pointermove', (e) => { if (profDrag != null && prof) setAlt(profDrag, prof.toAlt(py(e))); });
  c.addEventListener('contextmenu', (e) => {
    if (!prof) return;
    const r = c.getBoundingClientRect(), hit = prof.dots.find((d) => Math.hypot(d.x - e.clientX + r.left, d.y - e.clientY + r.top) < 18);
    if (hit) { e.preventDefault(); pointMenu(hit.i, e.clientX, e.clientY); }
  });
  const stop = () => { if (profDrag != null) { profDrag = null; dirtyAll = true; } };
  c.addEventListener('pointerup', stop); c.addEventListener('pointercancel', stop);
}

let fitted = '', lastWant = 0;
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
  document.body.classList.add('planning');
  if (choosing) return;
  $('plangrid').dataset.show = opt.show;
  // on a wide screen the map, height profile and side panel together fill the window exactly
  const work = $('planwork'), tall = window.innerWidth > 1000 ? Math.max(560, Math.round(window.innerHeight - work.getBoundingClientRect().top - window.scrollY - 12)) + 'px' : '';
  if (work.style.height !== tall) work.style.height = tall;
  // somewhere to look: the route, else the aircraft, else the same default as the Offline map
  if (!shown) {
    const p = plan.home || plan.wps[0], here = typeof Home !== 'undefined' && Home ? [Home.lat, Home.lon] : P.length ? P.at(-1) : lastPlace() || [64.8378, -147.7164];
    initMap(p ? [p.lat, p.lon] : here);
    if (pm) { quiet = true; pm.invalidateSize(); quiet = false; }
    if (!org) { if (p) frameRoute(); else setOrigin(here[0], here[1]); }
    dirtyAll = true; refreshSaved(); refreshCloud(true);
  }
  if (fitNext) { fitNext = false; frameRoute(); }
  viewSize = [$('plan3d').clientWidth, $('plan3d').clientHeight];
  const [w, h] = wsize(), dpr = window.devicePixelRatio || 1, mapbox = $('planmap').clientWidth + 'x' + $('planmap').clientHeight;
  if (mapbox !== fitted && pm) { fitted = mapbox; quiet = true; pm.invalidateSize(); quiet = false; }
  const look = [cfg.units, document.documentElement.dataset.mode, opt.show, w, h, !!(typeof Home !== 'undefined' && Home)].join();
  if (look !== shown) { shown = look; dirtyAll = true; for (const id of ['plangl', 'planov']) { $(id).width = Math.round(w * dpr); $(id).height = Math.round(h * dpr); } if (pm) { quiet = true; pm.invalidateSize(); quiet = false; } }
  if (DEM.ver !== demSeen && now - lastDem > 200) { demSeen = DEM.ver; lastDem = now; dirtyAll = true; }
  if (dirtyAll) {
    dirtyAll = false; dirty3d = true;
    res = C.analyse(plan, groundAt, opt.clear, 30, sums()); checkAirspace();
    syncControls(); drawState(); drawList(); drawProfile(); if (profDrag == null) mapRefresh(); if (!handsOn()) checkOffline();
  }
  if (dirtyAll || now - lastWant > 200) { lastWant = now; wantDem(); }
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
initFollow();
// What the cloud planner's weather panel may use.
window.planApi = { plan, result: () => res, map: () => pm, groundAt, refresh: () => { dirtyAll = true; } };
requestAnimationFrame(frame);
})();
