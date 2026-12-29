'use strict';
// Flight plans saved on the hub: written to the data folder, shared by every screen, and safe from bad input.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-plans-'));
process.env.DATA_DIR = DIR; process.env.AIRSPACE = 'off';
const S = require('../server.js');
const { createPlanStore } = require('../plan-store.js');

let hub, base;
before(async () => { hub = await S.start({ udpPort: 0, webPort: 0, host: '127.0.0.1', migrate: false }); base = 'http://127.0.0.1:' + hub.web.address().port; });
after(async () => { await hub.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

const call = (method, p, body, headers = { 'X-Hub': '1' }) => new Promise((resolve, reject) => {
  const r = http.request(base + p, { method, agent: false, headers }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, json: b.startsWith('{') ? JSON.parse(b) : null })); });
  r.on('error', reject); r.end(body && JSON.stringify(body));
});
const route = { name: 'River loop', home: { lat: 64.84, lon: -147.72 }, wps: [{ lat: 64.85, lon: -147.72, alt: 100 }], rth: true };

test('a saved plan is a file in the data folder, and can be listed, opened and deleted', async () => {
  const saved = await call('POST', '/plans', route);
  assert.equal(saved.status, 200);
  const file = path.join(DIR, 'plans', saved.json.id + '.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).wps, route.wps);
  const list = (await call('GET', '/plans')).json;
  assert.equal(list.dir, path.join(DIR, 'plans'));
  assert.deepEqual(list.plans.map((p) => [p.name, p.waypoints]), [['River loop', 1]]);
  assert.deepEqual((await call('GET', '/plans?id=' + saved.json.id)).json.home, route.home);
  assert.deepEqual(createPlanStore(path.join(DIR, 'plans')).list().map((p) => p.name), ['River loop'], 'still there after a restart');
  assert.equal((await call('POST', '/plans/delete', { id: saved.json.id })).status, 200);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await call('GET', '/plans?id=' + saved.json.id)).status, 404);
});

test('one screen cannot silently replace a version it has not seen', async () => {
  const first = (await call('POST', '/plans', { ...route, name: 'Shared' })).json;
  assert.equal((await call('POST', '/plans', { ...route, name: 'shared' })).status, 409, 'same name, different capitals');
  const second = await call('POST', '/plans', { ...route, name: 'Shared', base: first.updated });
  assert.equal(second.status, 200);
  assert.equal((await call('POST', '/plans', { ...route, name: 'Shared', base: first.updated })).status, 409, 'stale copy');
  assert.equal((await call('POST', '/plans', { ...route, name: 'Shared', overwrite: true })).status, 200);
});

test('bad plans and other websites are turned away, and names cannot leave the folder', async () => {
  assert.equal((await call('POST', '/plans', route, {})).status, 403);
  assert.equal((await call('POST', '/plans', route, { 'X-Hub': '1', Origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('POST', '/plans', { ...route, name: '  ' })).status, 400);
  assert.equal((await call('POST', '/plans', { ...route, wps: [{ lat: 'x', lon: 0, alt: 1 }] })).status, 400);
  assert.equal((await call('POST', '/plans', { ...route, home: null, wps: [] })).status, 400);
  assert.equal((await call('GET', '/plans?id=../settings')).status, 404);
  const sneaky = (await call('POST', '/plans', { ...route, name: '../../escape' })).json;
  assert.ok(fs.existsSync(path.join(DIR, 'plans', sneaky.id + '.json')));
  fs.writeFileSync(path.join(DIR, 'plans', '0123456789abcdef.json'), '{half');
  assert.equal((await call('GET', '/plans')).status, 200, 'a damaged file does not break the list');
});

test('a damaged or hand-made file is left out instead of reaching the planner', () => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'plans-bad-'));
  const put = (id, o) => require('node:fs').writeFileSync(require('node:path').join(dir, id + '.json'), JSON.stringify(o));
  const good = { name: 'ok', updated: 1, home: null, wps: [{ lat: 1, lon: 2, alt: 3 }] };
  put('0000000000000001', good);
  put('0000000000000002', { ...good, wps: [{ lat: 'x', lon: 2, alt: 3 }] });
  put('0000000000000003', { ...good, home: { lat: 999, lon: 0 } });
  put('0000000000000004', { ...good, updated: undefined });
  const store = require('../plan-store.js').createPlanStore(dir);
  assert.deepEqual(store.list().map((p) => p.id), ['0000000000000001']);
  assert.equal(store.get('0000000000000002').status, 404);
});

test('patterns and route settings are kept, and nothing else', () => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'plans-kind-'));
  const store = require('../plan-store.js').createPlanStore(dir);
  const r = store.save({ name: 'p', home: null, rth: true, land: true, laps: 3, smooth: true, wps: [{ lat: 1, lon: 2, alt: 3, kind: 'race', leg: 900, junk: 'x' }, { lat: 1, lon: 2, alt: 3, kind: '__proto__' }] });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.land, r.body.laps, r.body.smooth], [true, 3, true]);
  assert.deepEqual(r.body.wps[0], { lat: 1, lon: 2, alt: 3, kind: 'race', course: 0, leg: 900, width: 200, side: 1, laps: 2 });
  assert.deepEqual(r.body.wps[1], { lat: 1, lon: 2, alt: 3 });
});
