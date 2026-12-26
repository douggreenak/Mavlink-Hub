'use strict';
// The Linux download: the installer is built, run for a throwaway user, updated over itself and removed again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http'), crypto = require('node:crypto');
const U = require('../updater.js');
const B = require('../tools/build-packages.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-linux-'));
const skip = process.platform !== 'linux';

test('the Linux package holds the app and its launcher, and nothing for other systems', () => {
  const out = path.join(tmp(), 'l'), list = B.assemble({ platform: 'linux', outDir: out });
  assert.match(fs.readFileSync(path.join(out, 'Read me first.txt'), 'utf8'), /for Linux/);
  for (const f of ['server.js', 'backup.js', 'plan.js', 'index.html', 'mavlink-hub', 'vendor/leaflet.js', 'sim/inav-sim.js', 'Read me first.txt']) assert.ok(list.includes(f), 'missing ' + f);
  assert.ok(!list.some((f) => /\.(bat|ps1|command|test\.js)$/.test(f) || f.startsWith('MAVLink Hub.app') || f.startsWith('linux/')));
  for (const p of ['windows', 'mac', 'linux']) assert.ok(B.RUNTIME[p].every((f) => f.startsWith(B.runtimeDir(p) + '/')), p + ': Node.js goes where the launchers look');
});

test('the installer installs for one user, updates in place, keeps hub.env, and uninstalls without touching saved data', { skip }, () => {
  const dir = tmp(), home = path.join(dir, 'home'), folder = path.join(dir, 'pkg'), run = path.join(dir, 'MAVLink-Hub-Linux.run');
  B.assemble({ platform: 'linux', outDir: folder });
  B.buildLinuxInstaller(folder, run);
  fs.mkdirSync(path.join(home, '.local/share/mavlink-hub/plans'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, MAVLINK_HUB_NO_DIALOG: '1' };
  const sh = (args) => spawnSync('/bin/sh', args, { env, encoding: 'utf8' });
  const app = path.join(home, '.local/share/mavlink-hub-app'), desktop = path.join(home, '.local/share/applications/mavlink-hub.desktop');

  const first = sh([run, '--no-start']);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.existsSync(path.join(app, 'server.js')));
  assert.ok(fs.statSync(path.join(app, 'mavlink-hub')).mode & 0o100, 'the launcher is executable');
  assert.match(fs.readFileSync(desktop, 'utf8'), new RegExp('Exec="' + app + '/mavlink-hub"'));

  fs.writeFileSync(path.join(app, 'hub.env'), 'WEB_PORT=9000\n');
  fs.writeFileSync(path.join(app, 'stale.js'), '');
  assert.equal(sh([run, '--update', '--dir', app]).status, 0);
  assert.equal(fs.readFileSync(path.join(app, 'hub.env'), 'utf8'), 'WEB_PORT=9000\n');
  assert.ok(!fs.existsSync(path.join(app, 'stale.js')) && !fs.existsSync(app + '.old') && !fs.existsSync(app + '.new'));

  const other = path.join(dir, 'documents'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'keep.txt'), 'x');
  const refused = sh([run, '--no-start', '--dir', other]);
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /other files/);
  assert.ok(fs.existsSync(path.join(other, 'keep.txt')), 'a folder with other things in it is never replaced');

  const cut = path.join(dir, 'cut.run'); fs.writeFileSync(cut, fs.readFileSync(run).subarray(0, fs.statSync(run).size - 2000));
  assert.notEqual(sh([cut, '--update', '--dir', app]).status, 0, 'a damaged download is refused');
  assert.ok(fs.existsSync(path.join(app, 'server.js')), 'and the working copy is left as it was');

  fs.mkdirSync(path.join(app, 'runtime'), { recursive: true }); fs.writeFileSync(path.join(app, 'runtime/node'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(sh([path.join(app, 'mavlink-hub'), '--uninstall']).status, 0);
  assert.ok(!fs.existsSync(app) && !fs.existsSync(desktop));
  assert.ok(fs.existsSync(path.join(home, '.local/share/mavlink-hub/plans')), 'saved data stays');
});

test('the in-app updater replaces an installed copy and starts the new one once the old hub has gone', { skip }, async () => {
  const dir = tmp(), home = path.join(dir, 'home'), folder = path.join(dir, 'pkg'), app = path.join(home, 'app'), data = path.join(home, 'data');
  fs.mkdirSync(home);
  const env = { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', HOME: home, MAVLINK_HUB_NO_DIALOG: '1' };
  const build = (version) => {
    B.assemble({ platform: 'linux', outDir: folder });
    fs.mkdirSync(path.join(folder, 'runtime')); fs.symlinkSync(process.execPath, path.join(folder, 'runtime', 'node'));
    fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name: 'mavlink-hub', version }));
    const out = path.join(dir, version + '.run'); B.buildLinuxInstaller(folder, out); return fs.readFileSync(out);
  };
  const old = build('1.0.0'), next = build('9.9.9');
  fs.writeFileSync(path.join(dir, 'old.run'), old);
  assert.equal(spawnSync('/bin/sh', [path.join(dir, 'old.run'), '--update', '--dir', app], { env }).status, 0);

  let url;
  const gh = http.createServer((req, res) => {
    if (req.url === '/api') return res.end(JSON.stringify({ tag_name: 'v9.9.9', assets: [{ name: 'MAVLink-Hub-Linux.run', browser_download_url: url + '/run' }, { name: 'SHA256SUMS.txt', browser_download_url: url + '/sums' }] }));
    if (req.url === '/run') return res.end(next);
    res.end(crypto.createHash('sha256').update(next).digest('hex') + '  MAVLink-Hub-Linux.run\n');
  });
  await new Promise((r) => gh.listen(0, '127.0.0.1', r)); url = 'http://127.0.0.1:' + gh.address().port;

  const port = 30000 + Math.floor(Math.random() * 500);
  const running = spawn('sleep', ['60']);   // stands in for the hub being replaced
  let quit = false;
  const u = U.createUpdater({ version: '1.0.0', dataDir: data, serverDir: app, platform: 'linux', apiUrl: url + '/api', allowHttp: true, pid: running.pid, quit: () => { quit = true; running.kill(); },
    spawnFn: (c, a, o) => spawn(c, a, { ...o, env: { ...env, DATA_DIR: data, WEB_PORT: String(port), UDP_PORT: String(port + 2000), AIRSPACE: 'off', UPDATE_CHECK: 'off' } }) });
  const info = () => new Promise((resolve) => {   // the first thing the control window's live feed says includes the version
    const req = http.get(`http://localhost:${port}/launcher/stream`, { agent: false }, (res) => res.once('data', (c) => { req.destroy(); resolve(String(c)); }));
    req.on('error', () => resolve(null));
  });
  try {
    assert.equal((await u.check()).canInstall, true);
    await u.install();
    assert.equal(JSON.parse(fs.readFileSync(path.join(app, 'package.json'))).version, '9.9.9');
    let status = null;
    for (let i = 0; i < 100 && !status; i++) { await new Promise((r) => setTimeout(r, 200)); status = await info(); }
    assert.ok(quit && status, 'the new hub is running');
    assert.match(status, /"version":"9\.9\.9"/);
  } finally {
    running.kill(); gh.close();
    await fetch(`http://localhost:${port}/launcher/stop`, { method: 'POST', headers: { 'X-Launcher': '1', Origin: `http://localhost:${port}` } }).catch(() => {});
  }
});
