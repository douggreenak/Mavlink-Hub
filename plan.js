'use strict';
// The Plan tab: lay out waypoints on the real terrain, in 3D and on a flat map, and check the route clears the ground.
// Planning only: nothing here is ever sent to the aircraft. A route leaves the dashboard as an INAV mission file.
// Loaded after the dashboard's own script, whose terrain (DEM), matrices, units and map helpers it uses.
(function () {

// The route's own sums are in plan-core.js, loaded before this.
const WHERE = window.CLOUD ? 'to the cloud' : 'on the hub';
const C = window.PlanCore, { MAX_WPS, KINDS, kindOf, field, metres, bearing } = C;
const R_M = 111320, RAD = Math.PI / 180;

// ---- State ----
const plan = { home: null, wps: [], rth: true, land: false, laps: 1, smooth: true };
const opt = { alt: 100, clear: 30, speed: 18, bank: 35, loiter: 75, climb: 20, windFrom: 0, wind: 0, endure: 0, img: 'sat', drag: 'move', show: 'both' };
// What the sums need from those settings.
const sums = () => ({ speed: opt.speed, bank: opt.bank, loiter: opt.loiter, climb: opt.climb, wind: { from: opt.windFrom, speed: opt.wind } });
let adding = 'wp';          // what the next click places
// Which saved plan on the hub this route came from: its name, version stamp, and the route as it was saved.
const doc = { name: '', id: '', base: 0, snap: '' };
try { const s = JSON.parse(localStorage.getItem('plan') || '{}'); if (s.plan) Object.assign(plan, s.plan); if (s.opt) Object.assign(opt, s.opt); if (s.doc) Object.assign(doc, s.doc); } catch (e) {}
// a damaged saved route must not take the whole tab down with it
if (!Array.isArray(plan.wps) || !plan.wps.every((w) => w && Number.isFinite(w.lat) && Number.isFinite(w.lon) && Number.isFinite(w.alt))) plan.wps = [];
if (plan.home && !(Number.isFinite(plan.home.lat) && Number.isFinite(plan.home.lon))) plan.home = null;
const undo = [];
let saved = [];             // the hub's list of saved plans
let sel = -1;               // selected waypoint, -2 = the launch point
let res = C.analyse(plan, () => null);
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
// A landing circuit is placed by its touchdown point, so its handle sits on the ground.
const markY = (p) => (kindOf(p) === 'approach' ? yAt(...toW(p.lat, p.lon)) : wpY(p));

function setOrigin(lat, lon) {
  const mid = org && mesh.R ? toLL(mesh.cx, mesh.cz) : null;
  org = { lat, lon }; cam.tx = cam.tz = 0;
  if (mid) [mesh.cx, mesh.cz] = toW(mid.lat, mid.lon); mesh.key = ''; dirtyAll = true;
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
  if (mesh.Ro) { // and coarse ones for the distance, out to the haze
    const c = toLL(mesh.cx - mesh.Ro, mesh.cz + mesh.Ro), d = toLL(mesh.cx + mesh.Ro, mesh.cz - mesh.Ro);
    const [u0, v0] = demTileOf(9, c.lat, c.lon), [u1, v1] = demTileOf(9, d.lat, d.lon);
    for (let x = u0; x <= u1 && x - u0 < 12; x++) for (let y = v0; y <= v1 && y - v0 < 12; y++) need.set('9/' + x + '/' + y, [9, x, y]);
  }
  // the route itself is checked against the finest tiles, whatever the view is zoomed to
  if (plan.home) add(12, plan.home.lat, plan.home.lon);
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
    e.img.onerror = () => { e.s = 'fail'; e.at = performance.now(); done(); };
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
    if (leg.to === -1) { const end = pts.at(-1); g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,.8)'; line3d(g, end.ground, end.p); } // down to land
  }
  g.setLineDash([]); g.font = '600 12px Roboto,"Segoe UI",system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  const marker = (i, point, label, fill) => {
    const [x, z] = toW(point.lat, point.lon), gy = yAt(x, z), alt = point.alt, y = i === -2 ? gy : markY(point), s = project([x, y, z]); if (!s) return;
    if (i !== -2) { g.lineWidth = 1.5; g.strokeStyle = 'rgba(255,255,255,.8)'; line3d(g, [x, gy, z], [x, y, z]); }
    g.beginPath(); g.arc(s[0], s[1], sel === i ? 14 : 11, 0, 7); g.fillStyle = fill; g.fill();
    g.lineWidth = sel === i ? 3 : 1.5; g.strokeStyle = sel === i ? '#fff' : '#10161f'; g.stroke();
    g.fillStyle = '#fff'; g.fillText(label, s[0], s[1] + 0.5);
    if (sel === i && i >= 0) { const t = Math.round(CV.len(alt)) + ' ' + UN.len(), tw = g.measureText(t).width + 12; g.fillStyle = 'rgba(10,14,20,.8)'; g.fillRect(s[0] - tw / 2, s[1] - 38, tw, 18); g.fillStyle = '#fff'; g.fillText(t, s[0], s[1] - 29); }
    handles.push({ i, x: s[0], y: s[1] });
  };
  if (plan.home) marker(-2, plan.home, 'H', '#1e8e3e');
  plan.wps.forEach((p, i) => marker(i, p, String(i + 1), kindOf(p) === 'wp' ? '#1a73e8' : kindOf(p) === 'over' ? '#00838f' : '#7b1fa2'));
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
const pointOf = (i) => (i === -2 ? plan.home : plan.wps[i]);
function removePoint(i) {
  remember();
  if (i === -2) plan.home = null; else plan.wps.splice(i, 1);
  if (!plan.wps.length) plan.laps = 1;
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

// ---- Cloud flight plans: what the cloud site holds, and copying them onto the hub to fly without internet ----
let cloudBusy = false, cloudView = null;
const CLOUD_TAG = { new: 'Not downloaded', saved: 'On this hub', update: 'Newer in the cloud', differs: 'This hub has its own version' };
function drawCloud(v) {
  cloudView = v;
  $('cloudcard').style.display = v && v.enabled ? '' : 'none';
  if (!v || !v.enabled) return;
  const site = v.url.replace(/^https?:\/\//, '');
  $('cloudmsg').textContent = !v.connected ? `Make plans anywhere at ${site} and fly them from here. To connect, open the MAVLink Hub window on the hub computer and enter your hub key.`
    : v.error || (v.plans.length ? '' : `No plans in the cloud yet. Make one at ${site}.`);
  $('cloudmsg').style.display = $('cloudmsg').textContent ? '' : 'none';
  $('cloudbar').style.display = v.connected ? '' : 'none';
  $('cloudwhen').textContent = v.connected && v.checked ? 'Checked ' + new Date(v.checked).toLocaleString() : '';
  setHTML($('cloudlist'), v.plans.map((p) => `<li><b>${esc(p.name)}</b><span class="mute">${p.waypoints} wp · ${CLOUD_TAG[p.status]}</span>` +
    (p.status === 'saved' ? '' : `<button class="chip" data-id="${p.id}"${cloudBusy ? ' disabled' : ''}>${p.status === 'update' ? 'Update' : p.status === 'differs' ? 'Replace' : 'Download'}</button>`) + '</li>').join(''));
  $('cloudall').disabled = cloudBusy || !v.plans.some((p) => p.status === 'new' || p.status === 'update');
}
async function refreshCloud(ask) {
  if (window.CLOUD) return;
  const seen = await hub('/cloud'); if (seen.enabled !== undefined) drawCloud(seen);
  if (!ask || !seen.connected) return;
  const v = await hub('/cloud?refresh'); if (v.enabled !== undefined) drawCloud(v);
}
// Save the map tiles, terrain, buildings and airspace around a route, using the hub's ordinary offline download.
async function saveMaps(p) {
  const pts = [p.home, ...p.wps].filter(Boolean);
  if (!pts.length) return '';
  const lats = pts.map((q) => q.lat), lons = pts.map((q) => q.lon), pad = 0.015, wide = pad / Math.max(0.2, Math.cos(lats[0] * RAD));
  const area = `layer=sat&w=${Math.min(...lons) - wide}&s=${Math.min(...lats) - pad}&e=${Math.max(...lons) + wide}&n=${Math.max(...lats) + pad}&z0=10&extras=terrain,airspace,buildings`;
  let r; // less close-up detail for a route too big for one download
  for (let z1 = 16; z1 >= 12; z1--) { r = await hub('/precache?' + area + '&z1=' + z1, {}); if (!/limit is/.test(r.error || '')) break; }
  if (r.error) return 'Maps not saved: ' + r.error + '. Use the Offline tab for this area.';
  for (;;) {
    await new Promise((done) => setTimeout(done, 1500));
    const st = await hub('/precache/status');
    if (!st.running) return st.failed ? `${st.failed} map files could not be saved` : '';
    $('cloudmsg').textContent = `Saving maps for “${p.name}”: ${st.done} of ${st.total}`; $('cloudmsg').style.display = '';
  }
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
    if (doc.id === r.id && !unsaved()) { $('planlist').value = r.id; await openPlan(); } // the one on screen: show the new version
    if ($('cloudmaps').checked) { const why = await saveMaps(r); if (why) notes.push(why); }
  }
  cloudBusy = false;
  await refreshSaved(); await refreshCloud(false);
  if (got || notes.length) say([got ? `${got} plan${got === 1 ? '' : 's'} on this hub, ready to fly offline` : '', ...new Set(notes)].filter(Boolean).map((t) => t.replace(/\.$/, '')).join('. '), 9000);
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
  $('planstate').textContent = unsaved() ? (doc.name ? 'Unsaved changes' : 'Not saved') : doc.snap && (plan.home || plan.wps.length) ? 'Saved ' + WHERE : '';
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
  saved = r.plans; if ($('plandir')) $('plandir').textContent = 'Saved plans are files on the hub computer, in ' + r.dir + '.';
  drawSaved();
}
async function savePlan() {
  const name = $('planname').value.trim();
  if (!name) { $('planname').focus(); return say('Give the plan a name first'); }
  if (!plan.home && !plan.wps.length) return say('There is nothing to save yet');
  const snap = snapshot(), body = { name, ...JSON.parse(snap), base: name.toLowerCase() === doc.name.toLowerCase() ? doc.base : 0 };
  $('plansave').disabled = true;
  let r = await hub('/plans', body);
  if (r.status === 409 && r.updated && confirm(`"${r.name}" is already saved ${WHERE} (${new Date(r.updated).toLocaleString()}). Replace it?`)) r = await hub('/plans', { ...body, overwrite: true });
  $('plansave').disabled = false;
  if (r.status !== 200) return r.status === 409 && r.updated ? undefined : say('Not saved. ' + (r.error || 'The hub did not accept it'), 8000);
  Object.assign(doc, { name: r.name, id: r.id, base: r.updated, snap });
  $('planname').value = r.name; say('Saved "' + r.name + '" ' + WHERE);
  changed(); await refreshSaved(); $('planlist').value = r.id;
}
const mayDiscard = () => !unsaved() || confirm('The route on screen has changes that are not saved. Discard them?');
async function openPlan() {
  const id = $('planlist').value;
  if (!id || !mayDiscard()) return;
  const r = await hub('/plans?id=' + id);
  if (r.status !== 200) { say(r.error || 'Could not open it', 8000); return refreshSaved(); }
  remember();
  Object.assign(plan, { home: r.home, wps: r.wps, rth: r.rth, land: !!r.land, laps: r.laps ?? 1, smooth: !!r.smooth });
  Object.assign(doc, { name: r.name, id: r.id, base: r.updated, snap: snapshot() });
  $('planname').value = r.name; sel = -1; res = C.analyse(plan, groundAt, opt.clear, 30, sums()); frameRoute(); changed();
}
async function deletePlan() {
  const p = saved.find((x) => x.id === $('planlist').value);
  if (!p || !confirm(window.CLOUD ? `Delete "${p.name}" from the cloud?` : `Delete "${p.name}" from the hub? Every screen loses it.`)) return;
  const r = await hub('/plans/delete', { id: p.id });
  if (r.status !== 200) return say(r.error || 'Could not delete it', 8000);
  if (doc.id === p.id) Object.assign(doc, { id: '', base: 0, snap: '' }); // what is on screen is no longer saved anywhere
  changed(); refreshSaved();
}
function newPlan() {
  if (!mayDiscard()) return;
  remember(); Object.assign(plan, { home: null, wps: [], rth: true, land: false, laps: 1, smooth: true }); Object.assign(doc, { name: '', id: '', base: 0, snap: '' });
  $('planname').value = ''; sel = -1; changed();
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
  pm.on('click', (e) => addPoint(e.latlng.lat, e.latlng.wrap().lng));
  pm.on('moveend', () => { // moving the map by hand takes the 3D view with it
    if (quiet || !pm.getSize().y) return;
    const c = pm.getCenter().wrap(), b = pm.getBounds();
    setOrigin(c.lat, c.lng); cam.dist = clamp((b.getNorth() - b.getSouth()) * R_M * 1.1, 900, 60000); rememberPlace();
  });
}
let pmZooming = false, pmDrawn = '';
function mapRefresh() {
  if (!pm || pmZooming) return;
  if (pmLayer !== opt.img) {
    pmLayer = opt.img;
    if (pmTiles) { pm.removeLayer(pmTiles); pm.removeLayer(pmUnder); }
    // shows through, blurred, while the sharp tiles for a new zoom are still on their way
    pmUnder = L.tileLayer('/tiles/' + (opt.img === 'sat' ? 'sat' : 'street') + '/{z}/{x}/{y}', { maxZoom: 19, maxNativeZoom: 8, keepBuffer: 4, zIndex: 0 }).addTo(pm);
    pmTiles = L.tileLayer('/tiles/' + (opt.img === 'sat' ? 'sat' : 'street') + '/{z}/{x}/{y}', { maxZoom: 19, zIndex: 1, keepBuffer: 4, attribution: opt.img === 'sat' ? 'Tiles © Esri' : '© OpenStreetMap' }).addTo(pm);
    $('planmap').classList.toggle('street', opt.img !== 'sat');
  }
  const look = JSON.stringify([plan, sel, res.legs.map((l) => l.status), airHits.map((h) => h.text)]);
  if (look === pmDrawn) return;
  pmDrawn = look;
  pmLine.clearLayers(); for (const m of pmMarks) pm.removeLayer(m); pmMarks = [];
  for (const leg of res.legs) L.polyline([[leg.a.lat, leg.a.lon], [leg.b.lat, leg.b.lon]], { color: leg.status === 'ok' ? '#2F80ED' : COLOUR[leg.status], weight: 4, dashArray: leg.to < 0 ? '8 7' : '', interactive: false }).addTo(pmLine);
  for (const f of airHits) if (f.feature) L.geoJSON(f.feature, { interactive: false, style: { color: '#c026d3', weight: 2, fillOpacity: .08 } }).addTo(pmLine);
  const mark = (i, p, label, cls) => {
    const m = L.marker([p.lat, p.lon], { draggable: true, icon: L.divIcon({ className: '', iconSize: [24, 24], iconAnchor: [12, 12], html: `<div class="wpm ${cls}${sel === i ? ' sel' : ''}">${label}</div>` }), title: i >= 0 ? KINDS[kindOf(p)].name : 'Launch point' }).addTo(pm);
    m.on('click', () => { sel = i; dirtyAll = true; });
    m.on('dragend', () => { const q = m.getLatLng().wrap(); remember(); const o = pointOf(i); o.lat = clamp(q.lat, -85, 85); o.lon = q.lng; sel = i; changed(); });
    pmMarks.push(m);
  };
  if (plan.home) mark(-2, plan.home, 'H', 'home');
  plan.wps.forEach((p, i) => mark(i, p, i + 1, kindOf(p) === 'wp' ? '' : kindOf(p) === 'over' ? 'over' : 'pat'));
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
  const total = res.legs.at(-1).start + res.legs.at(-1).len; // the drawn track, without repeats (a closing circle adds no distance)
  for (const s of all) { const gy = s.ground == null ? 0 : s.ground - g0; lo = Math.min(lo, gy, s.alt); hi = Math.max(hi, gy + opt.clear, s.alt); }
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
  for (const s of all) if (s.ground == null) flush(); else run.push(s);
  flush();
  g.lineWidth = 3; g.lineCap = 'round';
  for (const leg of res.legs) { g.strokeStyle = leg.status === 'ok' ? '#2F80ED' : COLOUR[leg.status]; g.beginPath(); g.moveTo(X(leg.start), Y(leg.a.alt)); g.lineTo(X(leg.start + leg.len), Y(leg.b.alt)); g.stroke(); }
  const dots = [];
  g.textAlign = 'center';
  for (const leg of res.legs) if (leg.to >= 0 && leg.end) {
    const x = X(leg.start + leg.len), y = Y(leg.b.alt); if (kindOf(plan.wps[leg.to]) !== 'approach') dots.push({ i: leg.to, x, y });
    g.beginPath(); g.arc(x, y, sel === leg.to ? 9 : 7, 0, 7); g.fillStyle = '#1a73e8'; g.fill(); g.lineWidth = 2; g.strokeStyle = sel === leg.to ? ink : '#fff'; g.stroke();
    g.fillStyle = mute; g.fillText(String(leg.to + 1), x, y1 + 12);
    g.beginPath();
  }
  g.fillText('H', x0, y1 + 12);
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

// What a crew would want pointed out before flying: worst first. [level, text], level = hit | low | note
function checks() {
  const out = [], add = (level, text) => out.push([level, text]);
  if (!plan.home || !plan.wps.length) return out;
  const names = (status) => [...new Set(res.legs.filter((l) => l.status === status).map((l) => (l.to >= 0 ? l.to + 1 : 'the way home')))].join(', ');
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
  if (opt.endure > 0) {
    const used = res.time / (opt.endure * 60);
    if (used > 1) add('hit', `The flight takes ${fmtT(res.time)}, longer than the battery's ${opt.endure} min`);
    else if (used > 0.75) add('low', `The flight uses ${Math.round(used * 100)}% of the battery: less than a quarter in reserve`);
  }
  plan.wps.forEach((w, i) => {
    if (kindOf(w) !== 'approach') return;
    const g = groundAt(w.lat, w.lon);
    if (g != null && res.homeElev != null && Math.abs(g - res.homeElev) > 3) add('hit', `The landing point of ${i + 1} is ${fmtH(Math.abs(g - res.homeElev))} ${g > res.homeElev ? 'above' : 'below'} the launch point; the circuit expects them level`);
  });
  for (const a of airHits) add(a.level, a.text);
  const first = res.route.items.find((m) => m.action !== 'JUMP' && m.action !== 'RTH');
  if (first && metres(plan.home, first) > 100) add('note', `The first waypoint is ${fmtD(metres(plan.home, first))} from launch. INAV only arms if nav_wp_max_safe_distance allows that (default 100 m).`);
  if (plan.wps.some((w) => kindOf(w) === 'orbit') || res.route.circles) add('note', `Circles are drawn at ${fmtH(opt.loiter)} radius. Match it to nav_fw_loiter_radius on the aircraft.`);
  if (plan.smooth && res.route.items.length) add('note', 'Turns are rounded with extra waypoints, so leave nav_fw_wp_turn_smoothing OFF.');
  if (plan.wps.some((w) => kindOf(w) === 'approach')) add('note', 'What LAND does depends on the flight controller setup. Test it high up and be ready to take over.');
  return out.sort((a, b) => ['hit', 'low', 'note'].indexOf(a[0]) - ['hit', 'low', 'note'].indexOf(b[0]));
}

function drawList() {
  const list = checks(), bad = list.filter((c) => c[0] !== 'note');
  let verdict = 'Add a launch point and waypoints', cls = '';
  if (res.legs.length) {
    if (bad.some((c) => c[0] === 'hit')) { verdict = 'Do not fly: see the flight check'; cls = 'hit'; }
    else if (res.unknown) { verdict = DEM.busy ? 'Checking terrain…' : 'Terrain not fully checked'; cls = 'unknown'; }
    else if (bad.length) { verdict = bad.length + (bad.length === 1 ? ' thing to check' : ' things to check'); cls = 'low'; }
    else { verdict = 'Route checks out'; cls = 'ok'; }
  }
  $('planverdict').textContent = verdict; $('planverdict').className = 'chip ' + cls;
  const n = res.route.items.length, batt = opt.endure > 0 ? ` · ${Math.round(res.time / (opt.endure * 60) * 100)}% battery` : '';
  $('plansum').textContent = res.legs.length ? `${fmtD(res.length)} · ${fmtT(res.time)}${res.route.laps === 0 ? ' per lap' : ''}${batt} · lowest ${fmtH(res.minClear)} · ${n}/${MAX_WPS} INAV waypoints` : '';
  setHTML($('planchecks'), list.length ? list.map(([l, t]) => `<li class="${l}">${esc(t)}</li>`).join('') : `<li class="note">${res.legs.length ? 'Nothing to report.' : 'Appears once there is a route.'}</li>`);
  drawItem();
  if (document.activeElement?.tagName === 'INPUT' && $('planrows').contains(document.activeElement)) return; // do not rebuild a box the pilot is typing in
  setHTML($('planrows'), rows(true) || '<tr><td colspan="9" class="mute">Click the map or the 3D view. The first click sets the launch point; each one after that adds a waypoint. Pick a pattern under “Click adds” to place one.</td></tr>');
}
// The flight log, on screen (with boxes and buttons) and on paper (without).
function rows(edit) {
  let h = '';
  const cell = (leg) => (leg ? deg(leg.bearing) + (opt.wind > 0 ? ' / ' + deg(leg.heading) : '') : '–');
  if (plan.home) h += `<tr data-i="-2" class="${sel === -2 ? 'sel' : ''}"><td><b>H</b></td><td>Launch</td><td>–</td><td>–</td><td>–</td><td>–</td><td>0:00</td><td></td><td>${edit ? '<button data-a="del" title="Remove the launch point">✕</button>' : ''}</td></tr>`;
  plan.wps.forEach((w, i) => {
    const p = res.per[i], kind = kindOf(w), g = groundAt(w.lat, w.lon);
    const clear = kind === 'wp' || kind === 'over' ? (g == null || res.homeElev == null ? null : res.homeElev + w.alt - g) : p?.min;
    const height = edit ? `<input type="number" step="10" value="${Math.round(CV.len(w.alt))}" aria-label="Height of item ${i + 1}">` : fmtH(w.alt);
    h += `<tr data-i="${i}" class="${sel === i ? 'sel' : ''}"><td><b>${i + 1}</b></td><td>${KINDS[kind].tag || 'Waypoint'}</td><td>${height}</td><td>${fmtH(clear)}</td><td>${p ? fmtD(p.len) : '–'}</td><td>${cell(p?.in)}</td><td>${p ? fmtT(p.eta) : '–'}</td>` +
      `<td>${p?.in ? `<span class="pill ${p.status}">${LABEL[p.status]}</span>` : ''}</td>` +
      `<td>${edit ? `<button data-a="ins" title="Insert a waypoint before this one">+</button><button data-a="up" title="Fly earlier"${i ? '' : ' disabled'}>↑</button><button data-a="down" title="Fly later"${i < plan.wps.length - 1 ? '' : ' disabled'}>↓</button><button data-a="del" title="Delete">✕</button>` : ''}</td></tr>`;
  });
  const home = res.legs.find((l) => l.to === -1);
  if (home) h += `<tr><td>↩</td><td>${plan.land ? 'Return and land' : 'Return'}</td><td>–</td><td>–</td><td>${fmtD(home.len)}</td><td>${cell(home)}</td><td>${fmtT(res.time)}</td><td><span class="pill ${home.status}">${LABEL[home.status]}</span></td><td></td></tr>`;
  return h;
}

// The settings of whatever is selected.
function drawItem() {
  const box = $('planitem'), w = sel >= 0 ? plan.wps[sel] : null;
  if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  if (!w) return setHTML(box, '<span class="mute">Select a waypoint or pattern to change it.</span>');
  const kind = kindOf(w);
  let h = `<b>${sel + 1}</b> <label>Type <select data-f="kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}"${k === kind ? ' selected' : ''}>${v.name}</option>`).join('')}</select></label>` +
    `<label>${kind === 'approach' ? 'Circuit height' : 'Height'} <input type="number" data-f="alt" step="10" value="${Math.round(CV.len(w.alt))}"> ${UN.len()}</label>`;
  for (const [n, f] of Object.entries(KINDS[kind].fields)) {
    const v = field(w, n);
    if (f.type === 'side') h += `<label>${f.label} <select data-f="${n}"><option value="1"${v === 1 ? ' selected' : ''}>Right</option><option value="-1"${v === -1 ? ' selected' : ''}>Left</option></select></label>`;
    else h += `<label>${f.label} <input type="number" data-f="${n}" step="${f.type === 'len' ? 10 : 1}" value="${Math.round(f.type === 'len' ? CV.len(v) : v)}"> ${f.type === 'len' ? UN.len() : f.type === 'deg' ? '° true' : f.type === 'sec' ? 's' : ''}</label>`;
  }
  setHTML(box, h);
}
function editItem(e) {
  const w = plan.wps[sel], n = e.target.dataset.f;
  if (!w || !n) return;
  const value = e.target.value, v = +value;
  e.target.blur();
  $('planitem')._h = null; // redraw even if the limits bring the box back to what it showed before
  if (value === '' || (n !== 'kind' && !Number.isFinite(v))) return changed();
  remember();
  if (n === 'kind') {
    if (value === 'approach' && sel !== plan.wps.length - 1) return say('A landing circuit has to be the last item');
    const next = C.clean({ lat: w.lat, lon: w.lon, alt: w.alt, kind: value });
    if ('course' in next) next.course = Math.round(bearing(sel ? plan.wps[sel - 1] : plan.home || w, w)) % 360;
    plan.wps[sel] = next;
  } else if (n === 'alt') setAlt(sel, unlen(v));
  else {
    const f = KINDS[kindOf(w)].fields[n];
    w[n] = f.type === 'len' ? Math.round(unlen(v)) : v; w[n] = field(w, n); // kept inside its limits
  }
  changed();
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
    C.fixHeights(plan, groundAt, opt.clear, sums());
    say(`Heights set ${fmtH(opt.alt)} above the ground, and raised where a leg needed it`, 6000);
  } else if (name === 'level') { for (const w of plan.wps) w.alt = Math.round(opt.alt); say(`Every height set to ${fmtH(opt.alt)}`); }
  else if (name === 'print') return printLog();
  remember(before); sel = -1; changed();
}
function printLog() {
  const wind = opt.wind > 0 ? `Wind ${deg(opt.windFrom)} at ${Math.round(CV.spd(opt.wind))} ${UN.spd()}. Course / heading to steer.` : 'No wind entered.';
  $('navlog').innerHTML = `<h1>${esc($('planname').value.trim() || 'Flight plan')}</h1><p>${esc($('plansum').textContent)}<br>${new Date().toLocaleString()} · Cruise ${Math.round(CV.spd(opt.speed))} ${UN.spd()} · ${wind}` +
    `${plan.home ? '<br>Launch ' + plan.home.lat.toFixed(6) + ', ' + plan.home.lon.toFixed(6) : ''}${res.route.laps !== 1 ? '<br>Laps: ' + (res.route.laps || 'until taken over') : ''}</p>` +
    `<table><thead><tr><th>#</th><th>Item</th><th>Height</th><th>Above ground</th><th>Distance</th><th>Course${opt.wind > 0 ? ' / heading' : ''}</th><th>Time</th><th>Check</th><th></th></tr></thead><tbody>${rows(false)}</tbody></table>` +
    `<h2>Flight check</h2><ul>${checks().map(([, t]) => `<li>${esc(t)}</li>`).join('')}</ul>`;
  document.body.classList.add('printlog'); window.print();
}

// ---- Buttons, pointer handling and the frame loop ----
function syncControls() {
  const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  set('planalt', Math.round(CV.len(opt.alt))); set('planmin', Math.round(CV.len(opt.clear))); set('planspd', Math.round(CV.spd(opt.speed)));
  set('planbank', opt.bank); set('planloiter', Math.round(CV.len(opt.loiter))); set('planclimb', opt.climb); set('planwdir', Math.round(opt.windFrom)); set('planwspd', Math.round(CV.spd(opt.wind))); set('planendure', opt.endure || '');
  set('planadd', adding); set('planend', !plan.rth ? 'circle' : plan.land ? 'land' : 'home'); set('planlaps', plan.laps === 0 ? '' : plan.laps);
  $('planend').disabled = plan.wps.some((w) => kindOf(w) === 'approach');
  $('plansmooth').textContent = 'Smooth turns: ' + (plan.smooth ? 'On' : 'Off'); $('plansmooth').classList.toggle('on', plan.smooth);
  for (const e of document.querySelectorAll('.planlen')) e.textContent = UN.len();
  for (const e of document.querySelectorAll('.planspdu')) e.textContent = UN.spd();
  $('planimg').textContent = opt.img === 'sat' ? 'Imagery: Satellite' : 'Imagery: Map';
  $('plandrag').textContent = opt.drag === 'move' ? 'Drag moves: Position' : 'Drag moves: Height';
  $('planundo').disabled = !undo.length;
  for (const b of $('planshow').children) b.classList.toggle('on', b.dataset.show === opt.show);
  $('plangrid').dataset.show = opt.show;
  $('planhint').textContent = !plan.home ? 'Click where you will take off' : !plan.wps.length ? 'Now click to add waypoints' : adding !== 'wp' ? `Click where the ${KINDS[adding].name.toLowerCase()} goes` : '';
  $('planhere').style.display = typeof Home !== 'undefined' && Home ? '' : 'none';
}

function initControls() {
  const num = (id, f) => { $(id).onchange = () => { const v = +$(id).value; if ($(id).value !== '' && Number.isFinite(v)) f(v); $(id).blur(); changed(); }; };
  $('planname').value = doc.name;
  $('planname').addEventListener('keydown', (e) => { if (e.key === 'Enter') savePlan(); });
  $('cloudlist').addEventListener('click', (e) => { const id = e.target.dataset.id; if (id) fetchCloud([id]); });
  $('cloudall').onclick = () => fetchCloud((cloudView?.plans || []).filter((p) => p.status === 'new' || p.status === 'update').map((p) => p.id));
  $('cloudcheck').onclick = () => refreshCloud(true);
  $('plansave').onclick = savePlan; $('planopen').onclick = openPlan; $('plandel').onclick = deletePlan; $('plannew').onclick = newPlan;
  window.addEventListener('hubplans', () => { refreshSaved(); refreshCloud(false); });
  num('planalt', (v) => { opt.alt = clamp(unlen(v), 5, 6000); });
  num('planmin', (v) => { opt.clear = clamp(unlen(v), 0, 1000); });
  num('planspd', (v) => { opt.speed = clamp(unspd(v), 1, 150); });
  num('planbank', (v) => { opt.bank = clamp(v, 5, 60); });
  num('planloiter', (v) => { opt.loiter = clamp(unlen(v), 20, 1000); });
  num('planclimb', (v) => { opt.climb = clamp(v, 3, 60); });
  num('planwdir', (v) => { opt.windFrom = ((v % 360) + 360) % 360; });
  num('planwspd', (v) => { opt.wind = clamp(unspd(v), 0, 100); });
  $('planendure').onchange = () => { opt.endure = clamp(Math.round(+$('planendure').value) || 0, 0, 1000); $('planendure').blur(); changed(); };
  $('planadd').innerHTML = Object.entries(KINDS).map(([k, v]) => `<option value="${k}">${v.name}</option>`).join('');
  $('planadd').onchange = () => { adding = $('planadd').value; $('planadd').blur(); if (adding !== 'wp') say(plan.home ? `Click where the ${KINDS[adding].name.toLowerCase()} goes` : 'Click to set the launch point first', 5000); changed(); };
  $('planend').onchange = () => { remember(); const v = $('planend').value; plan.rth = v !== 'circle'; plan.land = v === 'land'; $('planend').blur(); changed(); };
  $('planlaps').onchange = () => { remember(); const v = $('planlaps').value; plan.laps = v === '' || +v <= 0 ? 0 : clamp(Math.round(+v), 1, 100); $('planlaps').blur(); changed(); };
  $('plansmooth').onclick = () => { remember(); plan.smooth = !plan.smooth; changed(); };
  $('plantool').onchange = () => { const v = $('plantool').value; $('plantool').value = ''; $('plantool').blur(); tool(v); };
  $('planitem').addEventListener('change', editItem);
  $('planitem').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
  window.addEventListener('afterprint', () => document.body.classList.remove('printlog'));
  window.addEventListener('keydown', (e) => { if (view === 'plan' && (e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName)) { e.preventDefault(); $('planundo').click(); } });
  $('planshow').onclick = (e) => {
    const v = e.target.dataset.show; if (!v) return;
    opt.show = v; shown = ''; changed();
  };
  if (window.isSecureContext && navigator.geolocation) $('planloc').style.display = ''; // browsers only offer it over https or on this computer
  $('planloc').onclick = () => navigator.geolocation.getCurrentPosition(({ coords }) => {
    setOrigin(coords.latitude, coords.longitude); cam.dist = 3000; mesh.R = 0; rememberPlace();
    if (pm) { quiet = true; pm.setView([coords.latitude, coords.longitude], 15, { animate: false }); quiet = false; }
  }, () => say('Your location is not available', 5000), { timeout: 10000 });
  $('planimg').onclick = () => { opt.img = opt.img === 'sat' ? 'map' : 'sat'; changed(); };
  $('plandrag').onclick = () => { opt.drag = opt.drag === 'move' ? 'alt' : 'move'; changed(); };
  $('planfit').onclick = frameRoute;
  $('plantop').onclick = () => { cam.yaw = 0; cam.pit = cam.pit > 1.4 ? 0.75 : 1.5; dirty3d = true; };
  $('planundo').onclick = () => { const s = undo.pop(); if (!s) return; Object.assign(plan, JSON.parse(s)); sel = -1; changed(); };
  $('planclear').onclick = () => { if (!(plan.home || plan.wps.length) || !confirm('Delete the whole route?')) return; remember(); plan.home = null; plan.wps = []; plan.laps = 1; sel = -1; changed(); };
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
    } else if (e.target.tagName !== 'INPUT') { sel = i; document.activeElement?.blur?.(); dirtyAll = true; }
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
      if (drag.i !== -2 && (opt.drag === 'alt') !== e.shiftKey) { const [wx, wz] = toW(p.lat, p.lon), c = camSpace([wx, markY(p), wz]); if (c[2] > 1) setAlt(drag.i, p.alt - dy * 2 * c[2] * Math.tan(FOV / 2) / wsize()[1] / Math.max(0.3, Math.cos(cam.pit))); }
      else {
        const hit = drag.i === -2 ? pickGround(x + drag.dx, y + drag.dy) : pickPlane(x + drag.dx, y + drag.dy, markY(p));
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

let fitted = '';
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
  const [w, h] = wsize(), dpr = window.devicePixelRatio || 1, mapbox = $('planmap').clientWidth + 'x' + $('planmap').clientHeight;
  if (mapbox !== fitted && pm) { fitted = mapbox; quiet = true; pm.invalidateSize(); quiet = false; }
  const look = [cfg.units, document.documentElement.dataset.mode, opt.show, w, h, !!(typeof Home !== 'undefined' && Home)].join();
  if (look !== shown) { shown = look; dirtyAll = true; for (const id of ['plangl', 'planov']) { $(id).width = Math.round(w * dpr); $(id).height = Math.round(h * dpr); } if (pm) { quiet = true; pm.invalidateSize(); quiet = false; } }
  if (DEM.ver !== demSeen && now - lastDem > 200) { demSeen = DEM.ver; lastDem = now; dirtyAll = true; }
  if (dirtyAll) {
    dirtyAll = false; dirty3d = true;
    res = C.analyse(plan, groundAt, opt.clear, 30, sums()); checkAirspace();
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
