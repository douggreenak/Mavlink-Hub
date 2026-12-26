'use strict';
// Buildings for the 3D view: what the hub keeps from OpenStreetMap, how politely it asks, and the shapes drawn from it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const B = require('../buildings.js');
const { loadDashboard } = require('./helpers/dashboard.js');

const [X, Y] = B.tileOf(64.8437, -147.723);
const square = (lat, lon, tags) => ({ type: 'way', tags, geometry: [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]].map(([a, b]) => ({ lat: lat + a * 1e-4, lon: lon + b * 2e-4 })) });
const answer = { elements: [square(64.8437, -147.723, { building: 'house' }), square(64.8437, -147.725, { building: 'yes', 'building:levels': '4' }), square(10, 10, { building: 'yes' }), { type: 'way', geometry: [] }] };

test('only the buildings of the tile are kept, as a height and an outline', () => {
  const out = B.compact(answer, X, Y);
  assert.equal(out.length, 2);
  assert.equal(out[0][0], 5.5); assert.equal(out[1][0], 13); assert.equal(out[0].length, 9, 'four corners, the closing point dropped');
  assert.equal(B.heightOf({ height: '30 ft' }), 30 * 0.3048); assert.equal(B.heightOf({ height: '12.5' }), 12.5); assert.equal(B.heightOf({}), 6);
  assert.throws(() => B.compact({ elements: [], remark: 'runtime error: Query timed out' }, X, Y), /timed out/);
  assert.throws(() => B.compact({}, X, Y));
});

test('one request at a time, saved for next time, one retry, and a pause after repeated failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-b-'));
  let calls = 0, active = 0, most = 0, fail = 0;
  const b = B.createBuildings({ dir, url: 'http://x/api', gapMs: 0, backoffMs: 40, write: fs.writeFileSync,
    download: async () => { calls++; most = Math.max(most, ++active); await new Promise((r) => setTimeout(r, 15)); active--; if (fail-- > 0) throw new Error('HTTP 429'); return Buffer.from(JSON.stringify(answer)); } });
  await Promise.all([b.get(X, Y), b.get(X, Y), b.get(X + 1, Y)]);
  assert.deepEqual([calls, most], [2, 1]);
  await b.get(X, Y); assert.equal(calls, 2, 'saved');
  fail = 1; await b.get(X, Y + 1); assert.equal(calls, 4, 'refused once, then answered');
  fail = 100;
  await assert.rejects(b.get(X, Y + 2), /429/);
  await assert.rejects(b.get(X, Y + 3), /429/);
  const before = calls;
  await assert.rejects(b.get(X, Y + 4), /waiting/);
  assert.equal(calls, before, 'no more asking for a while'); assert.ok(!b.has(X, Y + 2));
  await assert.rejects(B.createBuildings({ dir, url: 'off', write() {}, download() {} }).get(1, 1), /off/);
});

let osm, hub, base, S;
before(async () => {
  osm = http.createServer((req, res) => res.end(JSON.stringify(answer)));
  await new Promise((r) => osm.listen(0, '127.0.0.1', r));
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-bs-')); process.env.AIRSPACE = 'off';
  process.env.BUILDINGS_URL = `http://127.0.0.1:${osm.address().port}/api`;
  S = require('../server.js');
  hub = await S.start({ udpPort: 0, webPort: 0, host: '127.0.0.1', migrate: false }); base = 'http://127.0.0.1:' + hub.web.address().port;
});
after(async () => { await hub.close(); osm.close(); });

test('the hub serves a building tile and keeps it with the maps, so it is backed up', async () => {
  const r = await fetch(`${base}/tiles/buildings/14/${X}/${Y}`);
  assert.equal(r.status, 200); assert.equal((await r.json()).length, 2);
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'cache/tiles/buildings/14', String(X), String(Y))));
  assert.equal((await (await fetch(base + '/backup/info')).json()).parts.maps.files, 1);
  assert.equal((await fetch(`${base}/tiles/buildings/14/99999/1`)).status, 404);
  const plan = await (await fetch(base + '/precache/plan?layer=sat&w=-147.73&e=-147.72&s=64.84&n=64.845&z0=12&z1=12&extras=buildings')).json();
  assert.ok(plan.buildings.total >= 1 && plan.buildings.missing <= plan.buildings.total);
});

const { D } = loadDashboard();
const triArea = (p, [a, b, c]) => Math.abs((p[b][0] - p[a][0]) * (p[c][1] - p[a][1]) - (p[b][1] - p[a][1]) * (p[c][0] - p[a][0])) / 2;

test('roofs cover an L-shaped building exactly, whichever way round it was drawn', () => {
  const L = [[0, 0], [20, 0], [20, 10], [10, 10], [10, 20], [0, 20]];
  for (const ring of [L, L.slice().reverse()]) {
    const tris = D.v3sEars(ring);
    assert.equal(tris.length, 4);
    assert.equal(tris.reduce((s, t) => s + triArea(ring, t), 0), 300);
  }
  assert.ok(D.v3sEars([[0, 0], [10, 10], [10, 0], [0, 10]]).length <= 2, 'a crossed outline ends');
  assert.equal(D.v3sHull([[0, 0], [1, 1], [2, 0], [2, 2], [0, 2]]).length, 4);
});

test('buildings and trees are whole triangles with unit normals', () => {
  const walls = [], roofs = [], shade = [], trees = [], ground = () => 3;
  D.v3sBuilding(walls, roofs, shade, [[0, 0], [12, 0], [12, 8], [0, 8]], 3, 6, null, 0.5, ground);
  D.v3sBuilding(walls, roofs, shade, [[30, 0], [70, 0], [70, 40], [30, 40]], 3, 14, [0.2, 0.2, 0.2], 0.1, ground);
  D.v3sTree(trees, shade, 5, 3, 5, 9, [0.2, 0.3, 0.2], ground);
  for (const a of [walls, roofs, shade, trees]) {
    assert.ok(a.length && a.length % 27 === 0);
    for (let i = 0; i < a.length; i += 9) { assert.ok(a.slice(i, i + 9).every(Number.isFinite)); assert.ok(Math.abs(Math.hypot(a[i + 6], a[i + 7], a[i + 8]) - 1) < 0.02); }
  }
  assert.equal(Math.max(...roofs.filter((_, i) => i % 9 === 1)), 17, 'the tall one has a flat roof at its height');
});

test('dark rough green reads as trees; a lawn, a road and a roof do not', () => {
  const look = (mid, side) => { const d = new Uint8ClampedArray(36); for (let i = 0; i < 9; i++) d.set([...mid, 255], i * 4); d.set([...side, 255], 3 * 4); return D.v3sCanopy(d, 3, 4 * 4); };
  assert.equal(look([45, 70, 45], [20, 35, 22]), true);
  assert.equal(look([45, 70, 45], [45, 70, 45]), false, 'smooth: water or shadow');
  assert.equal(look([120, 160, 90], [90, 130, 70]), false, 'bright lawn');
  assert.equal(look([80, 70, 70], [40, 35, 35]), false, 'not green');
});

test('the remembered ground is the same ground the terrain mesh shows', () => {
  const ground = D.v3sGround();
  for (const [x, z] of [[0, 0], [31, 77], [-145, 12], [600.5, -59.9]]) assert.ok(Math.abs(ground(x, z) - D.v3dMeshGround(x, z).y) < 1e-9);
});
