// Nothing saved is lost by one mistake: deleted and replaced plans can be brought back, on the hub and in the cloud alike.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { createPlanStore } = require('../plan-store.js');

const route = (alt) => ({ home: { lat: 61, lon: -149 }, wps: [{ lat: 61.01, lon: -149, alt }], end: null, rth: true, land: false, laps: 1, smooth: true });
const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'trash-'));

// The same script for both: `api` answers like the planner's /plans requests.
async function behaves(api) {
  let r = await api.save({ name: 'Río 漢字', ...route(100) });
  assert.equal(r.status, 200);
  const first = r.body;
  assert.equal((await api.remove({ id: first.id })).status, 200);
  let list = await api.list();
  assert.deepEqual([list.plans.length, list.trash.length, list.trash[0].why, list.trash[0].name], [0, 1, 'deleted', 'Río 漢字']);

  // a screen that still has it open does not bring it back without being asked
  r = await api.save({ name: 'Río 漢字', ...route(120), base: first.updated });
  assert.deepEqual([r.status, r.body.gone], [409, true]);

  r = await api.restore({ key: list.trash[0].key });
  assert.deepEqual([r.status, r.body.name, r.body.wps[0].alt], [200, 'Río 漢字', 100]);
  assert.equal((await api.list()).trash.length, 0);

  // written over on purpose: the old version is kept, and restoring it does not touch the new one
  assert.equal((await api.save({ name: 'Río 漢字', ...route(200), overwrite: true })).status, 200);
  list = await api.list();
  assert.equal(list.trash[0].why, 'replaced');
  r = await api.restore({ key: list.trash[0].key });
  assert.deepEqual([r.body.name, r.body.wps[0].alt], ['Río 漢字 (restored)', 100]);
  assert.equal((await api.list()).plans.length, 2);

  // the old copy of a renamed plan is not clutter worth keeping
  await api.remove({ id: r.body.id, renamed: true });
  assert.equal((await api.list()).trash.length, 0);

  // only the last thirty are kept
  for (let i = 0; i < 33; i++) { const p = await api.save({ name: 'n' + i, ...route(50) }); await api.remove({ id: p.body.id }); }
  assert.equal((await api.list()).trash.length, 30);
  assert.equal((await api.restore({ key: '../../etc' })).status, 404);
}

test('the hub keeps deleted and replaced plans', async () => {
  const dir = fresh(), s = createPlanStore(dir);
  await behaves({ save: (o) => s.save(o), remove: (o) => s.remove(o.id, o.renamed), restore: (o) => s.restore(o.key), list: () => ({ plans: s.list(), trash: s.binned() }) });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a damaged plan file is set aside, not written over', () => {
  const dir = fresh(), s = createPlanStore(dir), file = path.join(dir, s.idOf('A') + '.json');
  fs.writeFileSync(file, '{"name":"A", half a fi');
  assert.equal(s.save({ name: 'A', ...route(10) }).status, 200);
  assert.match(fs.readFileSync(file + '.damaged', 'utf8'), /half a fi/);
  fs.rmSync(dir, { recursive: true, force: true });
});

const hasPhp = spawnSync('php', ['-v']).status === 0;
test('the cloud keeps them the same way', { skip: !hasPhp && 'PHP is not installed' }, async (t) => {
  const dir = fresh(), web = path.join(__dirname, '..', 'cloud', 'web');
  const hash = execFileSync('php', ['-r', 'echo password_hash("secret1", PASSWORD_DEFAULT);']).toString();
  fs.writeFileSync(path.join(dir, 'config.php'), `<?php return ['password_hash' => '${hash}', 'hub_key_hash' => '${hash}'];`);
  const port = await new Promise((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => done(p)); }); });
  const php = spawn('php', ['-S', '127.0.0.1:' + port, 'index.php'], { cwd: web, env: { ...process.env, MAVLINK_PRIVATE: dir }, stdio: 'ignore' });
  t.after(() => { php.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  let login;
  for (let i = 0; i < 50 && !login; i++) {
    await new Promise((done) => setTimeout(done, 100));
    login = await fetch(base + '/login', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ password: 'secret1' }) }).catch(() => null);
  }
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const call = async (url, body) => {
    const r = await fetch(base + url, { method: body ? 'POST' : 'GET', headers: { Cookie: cookie, 'X-Hub': '1' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  await behaves({ save: (o) => call('/plans', o), remove: (o) => call('/plans/delete', o), restore: (o) => call('/plans/restore', o), list: async () => (await call('/plans')).body });
});
