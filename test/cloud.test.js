'use strict';
// Cloud flight plans: the hub's side (cloud-sync.js), and the cloud site itself when PHP is installed.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { createCloud } = require('../cloud-sync.js');
const { createPlanStore } = require('../plan-store.js');

const ROOT = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cloud-'));
const KEY = 'k'.repeat(40);
const route = (name, alt = 100) => ({ name, home: { lat: 64.8, lon: -147.7 }, wps: [{ lat: 64.81, lon: -147.7, alt }], rth: true });

// a cloud held in memory, answering the way the site does
function fakeCloud() {
  const site = createPlanStore(path.join(tmp(), 'plans')), state = { down: false, asked: [] };
  state.get = async (url, key) => {
    state.asked.push(url);
    if (state.down) throw new Error('getaddrinfo ENOTFOUND');
    if (key !== KEY) throw new Error('The cloud did not accept this hub key');
    const u = new URL(url);
    if (u.pathname === '/hub/plans') return { plans: site.list() };
    const r = site.get(u.searchParams.get('id')); if (r.status !== 200) throw new Error(r.body.error);
    return r.body;
  };
  return { site, state };
}
async function login(c) {   // what the browser does between the two halves
  const to = new URL(c.start('http://hub.local:8080/cloud/return'));
  return c.finish(to.searchParams.get('state'), 'code');
}
function hubWith(cloud, dataDir = tmp(), key = KEY) {
  const plans = createPlanStore(path.join(dataDir, 'plans'));
  return { dataDir, plans, c: createCloud({ dataDir, plans, url: 'https://cloud.test/', envKey: '', get: cloud.state.get, post: async () => ({ key }) }) };
}

test('lists cloud plans and downloads them for offline use', async () => {
  const cloud = fakeCloud(); cloud.site.save(route('Ridge'));
  const { c, plans, dataDir } = hubWith(cloud);
  assert.strictEqual(c.view().connected, false);
  assert.deepStrictEqual(await login(c), { ok: true });
  const [p] = c.view().plans; assert.strictEqual(p.status, 'new');
  assert.strictEqual((await c.download(p.id)).status, 200);
  assert.strictEqual(plans.get(p.id).body.wps[0].alt, 100);
  assert.strictEqual(c.view().plans[0].status, 'saved');

  // without internet the list and the downloaded plan are still there, after a restart too
  cloud.state.down = true;
  const again = hubWith(cloud, dataDir).c, v = await again.refresh();
  assert.match(v.error, /Could not check the cloud/);
  assert.strictEqual(v.plans[0].status, 'saved');
  assert.strictEqual((await again.download(p.id)).status, 502);
});

test('a newer cloud version updates; a change made on the hub is never lost without asking', async () => {
  const cloud = fakeCloud(); cloud.site.save(route('Ridge'));
  const { c, plans } = hubWith(cloud); await login(c);
  const id = c.view().plans[0].id; await c.download(id);

  cloud.site.save({ ...route('Ridge', 150), overwrite: true }); await c.refresh();
  assert.strictEqual(c.view().plans[0].status, 'update');
  assert.strictEqual((await c.download(id)).status, 200);
  assert.strictEqual(plans.get(id).body.wps[0].alt, 150);

  plans.save({ ...route('ridge', 80), overwrite: true });          // edited on the hub (names match without case)
  assert.strictEqual(c.view().plans[0].status, 'differs');
  const r = await c.download(id);
  assert.strictEqual(r.status, 409); assert.strictEqual(r.body.differs, true);
  assert.strictEqual(plans.get(id).body.wps[0].alt, 80);
  assert.strictEqual((await c.download(id, true)).status, 200);
  assert.strictEqual(plans.get(id).body.wps[0].alt, 150);
});

test('logging in and out, odd answers and "off"', async () => {
  const cloud = fakeCloud(); cloud.site.save(route('Ridge'));
  const { c, dataDir, plans } = hubWith(cloud);
  assert.strictEqual((await c.download('a'.repeat(16))).status, 409);
  assert.match((await c.finish('nobody asked', 'code')).error, /expired/);
  assert.match((await login(hubWith(cloud, tmp(), 'short').c)).error, /unexpected/);
  const to = new URL(c.start('http://192.168.1.5:8080/cloud/return'));
  assert.strictEqual(to.origin + to.pathname, 'https://cloud.test/link');
  assert.match(to.searchParams.get('challenge'), /^[a-f0-9]{64}$/);
  await login(c);
  assert.strictEqual((await c.download('../../etc/passwd')).status, 404);
  c.logout();
  assert.deepStrictEqual(c.view().plans, []);
  const off = createCloud({ dataDir, plans, url: 'off', envKey: KEY, get: () => { throw new Error('asked'); } });
  assert.strictEqual((await off.refresh()).enabled, false);
  const junk = createCloud({ dataDir, plans, url: 'https://cloud.test', envKey: KEY, get: async (u) => (u.endsWith('/hub/plans') ? { plans: [null, { id: 'nope' }, { id: 'a'.repeat(16), name: 'X', updated: 5 }] } : { name: 'X', home: { lat: 999, lon: 0 }, wps: [] }) });
  assert.strictEqual((await junk.refresh()).plans.length, 1);
  assert.strictEqual((await junk.download('a'.repeat(16))).status, 400);
});

const hasPhp = spawnSync('php', ['-v']).status === 0 && spawnSync('bash', ['-c', 'true']).status === 0;
const sessionOf = (res) => res.headers.getSetCookie().filter((c) => c.startsWith('mavcloud=')).pop().split(';')[0];
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

test('the cloud site: sign in, save a plan, and a hub downloads it', { skip: !hasPhp && 'PHP is not installed' }, async (t) => {
  const dir = tmp(), web = path.join(dir, 'web'), priv = path.join(dir, 'private');
  const made = execFileSync('bash', [path.join(ROOT, 'cloud', 'setup.sh'), priv], { encoding: 'utf8' });
  const password = /password: (\S+)/.exec(made)[1], key = /hub_key: (\S+)/.exec(made)[1];
  fs.mkdirSync(web);
  fs.copyFileSync(path.join(ROOT, 'cloud', 'web', 'index.php'), path.join(web, 'index.php'));
  fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(web, 'app.html'));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const php = spawn('php', ['-S', `127.0.0.1:${port}`, 'index.php'], { cwd: web, env: { ...process.env, MAVLINK_PRIVATE: priv }, stdio: 'ignore' });
  t.after(() => php.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/'); break; } catch (e) { await new Promise((r) => setTimeout(r, 100)); } }

  assert.strictEqual((await fetch(base + '/plans')).status, 401);
  assert.strictEqual((await fetch(base + '/app.html')).status, 404);
  assert.strictEqual((await fetch(base + '/hub/plans', { headers: { 'X-Hub-Key': password } })).status, 401);
  assert.doesNotMatch(await (await fetch(base + '/')).text(), /cloud-page\.js/);

  const login = await fetch(base + '/login', { method: 'POST', body: new URLSearchParams({ password }), redirect: 'manual' });
  assert.strictEqual(login.status, 303);
  const cookie = sessionOf(login);
  const first = await fetch(base + '/', { headers: { Cookie: cookie } });
  assert.match(await first.text(), /<head><script src="\/cloud-page\.js">/);
  const renewed = first.headers.getSetCookie().find((c) => c.startsWith('mavcloud='));
  assert.ok(renewed.startsWith(cookie + ';') && /Max-Age=345[56]\d{4}/.test(renewed), 'each visit keeps the browser signed in: ' + renewed);

  const post = (url, body, headers = { 'X-Hub': '1' }) => fetch(base + url, { method: 'POST', headers: { Cookie: cookie, ...headers }, body: JSON.stringify(body) });
  assert.strictEqual((await post('/plans', route('Ridge'), {})).status, 403);
  assert.strictEqual((await post('/plans', { ...route('Bad'), home: { lat: 999, lon: 0 } })).status, 400);
  const full = { ...route('Ridge'), wps: [{ lat: 64.81, lon: -147.7, alt: 100, kind: 'orbit', time: 30, junk: 1 }], laps: 2, smooth: true };
  const saved = await (await post('/plans', full)).json();
  assert.strictEqual((await post('/plans', full)).status, 409);

  const dataDir = tmp(), plans = createPlanStore(path.join(dataDir, 'plans'));
  const hub = createCloud({ dataDir, plans, url: base, envKey: '' });
  // "Log in": to the site's password page and back with a code
  const back = `http://192.168.1.20:8080/cloud/return`;
  const ask = new URL(hub.start(back));
  assert.match(await (await fetch(ask)).text(), /192\.168\.1\.20:8080/);
  for (const away of ['http://example.com/cloud/return', 'http://8.8.8.8/cloud/return', 'http://134744072/cloud/return', 'https://192.168.1.2/cloud/return', 'http://10.0.0.1.example.com/cloud/return']) {
    const u = new URL(ask); u.searchParams.set('return', away);
    assert.strictEqual((await fetch(u)).status, 400, away);
  }
  const form = (pw) => fetch(base + '/link', { method: 'POST', body: new URLSearchParams({ ...Object.fromEntries(ask.searchParams), password: pw }) });
  assert.match(await (await form('wrong one')).text(), /not right/);
  const went = /url=([^"]+)"/.exec(await (await form(password)).text())[1].replace(/&amp;/g, '&');
  assert.ok(went.startsWith(back + '?'), went);
  const q = new URL(went).searchParams;
  assert.deepStrictEqual(await hub.finish(q.get('state'), q.get('code')), { ok: true });
  assert.strictEqual((await fetch(base + '/hub/token', { method: 'POST', body: JSON.stringify({ code: q.get('code'), verifier: 'x' }) })).status, 401, 'a code works once');
  assert.strictEqual(hub.view().plans[0].status, 'new');
  assert.strictEqual((await hub.download(saved.id)).status, 200);
  const got = plans.get(saved.id).body;
  assert.deepStrictEqual(got.wps, [{ lat: 64.81, lon: -147.7, alt: 100, kind: 'orbit', time: 30 }]);
  assert.strictEqual(got.laps, 2);

  assert.strictEqual((await post('/plans/delete', { id: saved.id })).status, 200);
  await hub.refresh();
  assert.deepStrictEqual(hub.view().plans, []);
  assert.strictEqual(plans.get(saved.id).status, 200, 'the hub keeps what it downloaded');

  // changing the password: needs the old one, signs other browsers out, and only the owner's key can read the copy
  const pair = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  fs.writeFileSync(path.join(priv, 'reveal.pub'), pair.publicKey);
  const signIn = (pw) => fetch(base + '/login', { method: 'POST', body: new URLSearchParams({ password: pw }), redirect: 'manual' });
  const other = sessionOf(await signIn(password));
  assert.strictEqual((await post('/password', { current: 'wrong', new: 'a brand new password' })).status, 400);
  assert.strictEqual((await post('/password', { current: password, new: 'short' })).status, 400);
  assert.strictEqual((await post('/password', { current: password, new: '123456' })).status, 400);
  const change = await post('/password', { current: password, new: 'a brand new password' });
  assert.strictEqual(change.status, 200);
  assert.strictEqual((await fetch(base + '/plans', { headers: { Cookie: other } })).status, 401);
  assert.strictEqual((await fetch(base + '/plans', { headers: { Cookie: cookie } })).status, 200, 'this browser stays signed in');
  assert.strictEqual((await signIn(password)).status, 200, 'the old password no longer signs in');
  assert.strictEqual((await signIn('a brand new password')).status, 303);
  const { sealed, hash } = JSON.parse(fs.readFileSync(path.join(priv, 'password.json'), 'utf8'));
  assert.doesNotMatch(hash, /brand new/);
  const crypto = require('crypto');
  assert.strictEqual(crypto.privateDecrypt({ key: pair.privateKey, oaepHash: 'sha1' }, Buffer.from(sealed, 'base64')).toString(), 'a brand new password');

  assert.deepStrictEqual(await (await fetch(base + '/hub/sealed', { headers: { 'X-Hub-Key': key } })).json(), { changed: true, sealed });
  assert.strictEqual((await fetch(base + '/hub/sealed')).status, 401);

  // the reveal command, against this site
  const creds = path.join(dir, 'credentials.md'), keyFile = path.join(dir, 'reveal.pem');
  fs.writeFileSync(creds, `## MAVLink Hub cloud\nurl: ${base}\npassword: ${password}\nhub_key: ${key}\n`);
  fs.writeFileSync(keyFile, pair.privateKey);
  const shown = await new Promise((r, no) => require('child_process').execFile('bash', [path.join(ROOT, 'cloud', 'password.sh')], { env: { ...process.env, CREDS: creds, REVEAL_KEY: keyFile } }, (e, out) => (e ? no(e) : r(out))));
  assert.strictEqual(shown.trim(), 'a brand new password');
  assert.match(fs.readFileSync(creds, 'utf8'), /^password: a brand new password$/m);

  for (let i = 0; i < 10; i++) await fetch(base + '/login', { method: 'POST', body: new URLSearchParams({ password: 'no' }) });
  assert.match(await (await signIn('a brand new password')).text(), /Too many tries/);

  // many addresses guessing together are stopped too, without locking out a browser that has signed in before
  const tries = path.join(priv, 'tries.json'), now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(tries, JSON.stringify({ '*': Array(50).fill(now) }));
  assert.strictEqual((await signIn('a brand new password')).status, 429);
  const mark = require('crypto').createHmac('sha256', JSON.parse(fs.readFileSync(path.join(priv, 'password.json'), 'utf8')).hash).update('this browser has signed in').digest('hex');
  const again = await fetch(base + '/login', { method: 'POST', headers: { Cookie: 'mavknown=' + mark }, body: new URLSearchParams({ password: 'a brand new password' }), redirect: 'manual' });
  assert.strictEqual(again.status, 303);

  // a passing visitor leaves no session behind, and the page's policy allows its own inline script only
  const visit = await fetch(base + '/');
  assert.deepStrictEqual(visit.headers.getSetCookie(), []);
  const home = await fetch(base + '/', { headers: { Cookie: sessionOf(again) } });
  assert.match(home.headers.get('content-security-policy'), /script-src 'self' 'sha256-[^;]+';/);
  assert.doesNotMatch(home.headers.get('content-security-policy'), /unsafe-eval|script-src[^;]*unsafe-inline/);
});
