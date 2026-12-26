'use strict';
// Moving a hub: a backup downloaded from one hub restores on another, and a bad upload changes nothing.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { createBackup, entry, kindOf } = require('../backup.js');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-backup-'));
process.env.DATA_DIR = path.join(DIR, 'new'); process.env.AIRSPACE = 'off';
const OLD = path.join(DIR, 'old');
const put = (root, rel, data) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
const plan = (name, updated) => JSON.stringify({ name, updated, rth: true, home: { lat: 64, lon: -147 }, wps: [] });
const longName = 'airspace/' + 'Ärger über den Flugplatz '.repeat(5) + '.geojson';
const FILES = {
  'cache/tiles/sat/12/345/678': Buffer.from([0xff, 0xd8, 1, 2, 3]),
  'cache/tiles/terrain/9/1/2': Buffer.alloc(1500, 7),
  'airspace/cache/controlled/32_154.json': '{"fetched":1,"features":[]}',
  'airspace/mine.geojson': '{"type":"FeatureCollection","features":[]}',
  [longName]: '{}',
  'plans/0123456789abcdef.json': plan('River', 100),
  'settings.json': '{"units":"imperial","hidden":["Pitch"]}',
};

const S = require('../server.js');
let hub, base;
before(async () => {
  for (const [rel, data] of Object.entries(FILES)) put(OLD, rel, data);
  put(OLD, 'hub.env', 'UPDATE_API=http://evil.example'); put(OLD, 'hub.log', 'x'); put(OLD, 'cache/tiles/sat/12/345/678.99.tmp', 'half');
  hub = await S.start({ udpPort: 0, webPort: 0, host: '127.0.0.1', migrate: false }); base = 'http://127.0.0.1:' + hub.web.address().port;
});
after(async () => { await hub.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

const call = (method, p, body, headers = { 'X-Hub': '1' }) => new Promise((resolve, reject) => {
  const r = http.request(base + p, { method, agent: false, headers }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => { const b = Buffer.concat(c); resolve({ status: res.statusCode, headers: res.headers, body: b, json: b[0] === 123 ? JSON.parse(b) : null }); }); });
  r.on('error', reject); r.end(body);
});
const archive = async () => { const c = []; for await (const x of createBackup({ dataDir: OLD, version: '1' }).chunks()) c.push(x); return Buffer.concat(c); };
const newDir = () => process.env.DATA_DIR;
const listNew = () => fs.readdirSync(newDir(), { recursive: true }).map(String).filter((f) => !fs.statSync(path.join(newDir(), f)).isDirectory()).sort();

test('a damaged, cut-off or foreign upload is refused and nothing changes', async () => {
  const good = await archive(), before = listNew();
  const bad = Buffer.from(good); bad[good.length >> 1] ^= 0xff;
  for (const [body, why] of [[good.subarray(0, good.length - 3000), /incomplete/], [Buffer.from('hello'.repeat(500)), /not a MAVLink Hub backup/], [Buffer.concat([entry('settings.json', Buffer.from('{}')), Buffer.alloc(1024)]), /not a MAVLink Hub backup/]]) {
    const r = await call('POST', '/backup/restore', body);
    assert.equal(r.status, 400); assert.match(r.json.error, why);
  }
  assert.deepEqual(listNew(), before);
  assert.equal((await call('POST', '/backup/restore', good, {})).status, 403, 'no header');
  assert.equal((await call('POST', '/backup/restore', good, { 'X-Hub': '1', Origin: 'http://evil.example' })).status, 403, 'another website');
  assert.deepEqual(listNew(), before);
});

test('a backup restores everything on a new hub, and never the program settings or stray files', async () => {
  const r = await call('POST', '/backup/restore', await archive());
  assert.equal(r.status, 200, r.body.toString());
  assert.deepEqual(r.json.added, { maps: 2, airspace: 3, plans: 1, settings: 1 });
  for (const [rel, data] of Object.entries(FILES)) if (rel !== 'settings.json') assert.deepEqual(fs.readFileSync(path.join(newDir(), rel)), Buffer.from(data), rel);
  assert.equal((await call('GET', '/settings')).json.units, 'imperial');
  assert.deepEqual(listNew().filter((f) => /hub\.env|hub\.log|tmp/.test(f)), []);
});

test('the hub offers the same download, and restoring it again changes nothing', async () => {
  const info = (await call('GET', '/backup/info')).json;
  assert.equal(info.parts.maps.files, 2); assert.equal(info.parts.plans.files, 1);
  const dl = await call('GET', '/backup');
  assert.match(dl.headers['content-disposition'], /attachment; filename="mavlink-hub-backup-.*\.tar"/);
  const again = await call('POST', '/backup/restore', dl.body);
  assert.deepEqual(again.json.added, { maps: 0, airspace: 0, plans: 0, settings: 1 });
});

test('the newer flight plan wins', async () => {
  put(newDir(), 'plans/0123456789abcdef.json', plan('River', 500));
  await call('POST', '/backup/restore', await archive());
  assert.equal(JSON.parse(fs.readFileSync(path.join(newDir(), 'plans/0123456789abcdef.json'))).updated, 500);
});

test('paths that would leave the data folder are never written', async () => {
  for (const name of ['../escape', 'plans/../../x.json', '/etc/passwd', 'airspace/../hub.env', 'airspace/..\\x.json', 'hub.env', 'airspace/.hidden.json']) assert.equal(kindOf(name), null, name);
  const manifest = entry('manifest.json', Buffer.from('{"app":"mavlink-hub","format":1}'));
  const r = await call('POST', '/backup/restore', Buffer.concat([manifest, entry('../../escape.json', Buffer.from('x')), entry('hub.env', Buffer.from('x')), entry('end.json', Buffer.from('{}')), Buffer.alloc(1024)]));
  assert.equal(r.json.skipped, 2);
  assert.ok(!fs.existsSync(path.join(DIR, 'escape.json')) && !fs.existsSync(path.join(newDir(), 'hub.env')));
});

test('another website cannot change what the hub has saved', async () => {
  const evil = { Origin: 'http://evil.example' };
  for (const p of ['/cache/clear?layer=sat', '/precache?layer=sat&w=0&e=1&s=0&n=1&z0=1&z1=1', '/precache/cancel', '/settings']) assert.equal((await call('POST', p, '{"units":"metric"}', evil)).status, 403, p);
  assert.equal((await call('GET', '/precache?layer=sat&w=0&e=1&s=0&n=1&z0=1&z1=1')).status, 405, 'an <img> tag cannot start a download');
  assert.ok(fs.existsSync(path.join(newDir(), 'cache/tiles/sat/12/345/678')));
});

test('odd requests get an answer instead of hanging the connection', async () => {
  assert.equal((await call('GET', '/vendor/images/..')).status, 404);
  assert.equal((await call('GET', '/tiles/sat/1/99/0')).status, 404);
  assert.equal((await call('GET', '/cache/summary?layer=constructor')).json.error, 'Bad layer');
  assert.equal((await call('GET', '/precache/plan?layer=toString&w=0&e=1&s=0&n=1&z0=1&z1=1')).json.error, 'Bad request');
});

test('a second hub cannot share the telemetry port', async () => {
  await assert.rejects(S.start({ udpPort: hub.udp.address().port, webPort: 0, host: '127.0.0.1', migrate: false }), /EADDRINUSE/);
});
