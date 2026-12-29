'use strict';
// This computer's own Wi-Fi network: what is asked of the system, and that only the hub computer can ask. The system commands are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { EventEmitter } = require('node:events');
const H = require('../hotspot.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wifi-'));
// A pretend NetworkManager.
function nm({ device = 'wlan0:wifi:connected:HomeWiFi', deny = false, fail = '' } = {}) {
  const calls = []; let up = false;
  const execFile = (cmd, args, opts, cb) => {
    calls.push([cmd, ...args]);
    const a = (cmd === 'pkexec' ? args.slice(1) : args).join(' ');
    const no = (msg) => cb(new Error(msg), '', msg);
    if (a.endsWith('device') && a.startsWith('-t')) return cb(null, `eth0:ethernet:connected:Wired\n${device}\n`, '');
    if (a.startsWith('-t -f NAME,DEVICE')) return cb(null, up ? `${H.CON}:wlan0\n` : '', '');
    if (a.startsWith('-g IP4.ADDRESS')) return cb(null, '10.42.0.1/24\n', '');
    if (a.startsWith('device wifi hotspot')) { if (deny && cmd === 'nmcli') return no('Error: Not authorized to control networking.'); if (fail) return no(fail); up = true; return cb(null, '', ''); }
    if (a.startsWith('connection down')) { up = false; return cb(null, '', ''); }
    return cb(null, '', '');
  };
  const spawned = [], spawn = (cmd, args) => { spawned.push([cmd, ...args]); return { unref() {}, on() {} }; };
  return { calls, spawned, execFile, spawn };
}
const make = (fake, dir = tmp(), platform = 'linux') => H.createHotspot({ dataDir: dir, platform, execFile: fake.execFile, spawn: fake.spawn });

test('a name and password are made on first use and remembered', async () => {
  const dir = tmp(), a = make(nm(), dir);
  assert.equal(a.state().ssid, 'MAVLink-Hub'); assert.match(a.state().password, /^[a-z2-9]{10}$/);
  await a.start('Field', 'correct horse');
  const b = make(nm(), dir).state();
  assert.deepEqual([b.ssid, b.password], ['Field', 'correct horse']);
  assert.ok(H.problem('', '12345678') && H.problem('x'.repeat(33), '12345678') && H.problem('ok', 'short') && H.problem('ok', 'pässwörd1'));
  await assert.rejects(a.start('Field', 'short'), /8 to 63/);
});

test('Linux: a 2.4 GHz NetworkManager hotspot, up and down again, with nothing passed through a shell', async () => {
  const fake = nm(), h = make(fake);
  await h.refresh(); assert.equal(h.state().leaves, 'HomeWiFi', 'the screen can warn before it drops the Wi-Fi');
  await h.start('My "Field"; rm -rf', 'pass word $(x)');
  const call = fake.calls.find((c) => c.includes('hotspot'));
  assert.deepEqual(call, ['nmcli', 'device', 'wifi', 'hotspot', 'ifname', 'wlan0', 'con-name', H.CON, 'ssid', 'My "Field"; rm -rf', 'band', 'bg', 'password', 'pass word $(x)']);
  assert.deepEqual([h.state().on, h.state().address, h.state().error], [true, '10.42.0.1', '']);
  await h.stop(); assert.equal(h.state().on, false);
});

test('Linux: asks for permission only when refused, and explains what is missing', async () => {
  const fake = nm({ deny: true }), h = make(fake);
  await h.start('a', 'password1'); assert.ok(fake.calls.some((c) => c[0] === 'pkexec' && c.includes('hotspot'))); assert.equal(h.state().on, true);
  await assert.rejects(make(nm({ device: 'wlan0:wifi:unavailable:--' })).start('a', 'password1'), /No Wi-Fi adapter/);
  await assert.rejects(make(nm({ fail: 'Error: dnsmasq not found' })).start('a', 'password1'), /dnsmasq-base/);
});

test('closing the hub takes down only a network it made itself', async () => {
  const fake = nm(), h = make(fake);
  h.release(); assert.equal(fake.spawned.length, 0);
  await h.start('a', 'password1'); h.release();
  assert.equal(fake.spawned.length, 1); assert.match(fake.spawned[0].join(' '), new RegExp('connection down ' + H.CON));
});

// A pretend PowerShell: Mobile hotspot answers `start`; the helper for Wi-Fi Direct is a fake process.
function win(start, direct) {
  const calls = [], children = [];
  const execFile = (cmd, args, opts, cb) => { const action = args.at(-1); calls.push({ action, args, env: opts.env }); cb(null, JSON.stringify(action === 'start' ? start : { ok: true, on: false }) + '\r\n', ''); };
  const spawn = (cmd, args) => {
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.killed = false; c.kill = () => { c.killed = true; c.emit('exit'); }; c.unref = () => {};
    children.push(c); setImmediate(() => c.stdout.emit('data', JSON.stringify(direct) + '\n')); return c;
  };
  return { calls, children, execFile, spawn };
}

test('Windows: Mobile hotspot, with the password kept off the command line', async () => {
  const fake = win({ ok: true, on: true }, null), h = make(fake, tmp(), 'win32');
  await h.start('Field', 'password1');
  const c = fake.calls.find((x) => x.action === 'start');
  assert.equal(c.env.HUB_WIFI_PASS, 'password1'); assert.ok(!c.args.join(' ').includes('password1'));
  assert.equal(fake.children.length, 0);
});

test('Windows with no internet falls back to Wi-Fi Direct, which ends when turned off', async () => {
  const fake = win({ ok: false, error: 'nothing to share' }, { ok: true, on: true }), h = make(fake, tmp(), 'win32');
  await h.start('Field', 'password1');
  assert.deepEqual([h.state().on, h.state().address], [true, '192.168.137.1']);
  await h.stop(); assert.ok(fake.children[0].killed); assert.equal(h.state().on, false);
  const no = make(win({ ok: false, error: 'x' }, { ok: false, error: 'Wi-Fi Direct: Aborted' }), tmp(), 'win32');
  await assert.rejects(no.start('Field', 'password1'), /Aborted/); assert.equal(no.state().on, false);
});

test('a Mac is told to use its Sharing settings', async () => {
  const h = make(nm(), tmp(), 'darwin');
  assert.equal(h.state().supported, false); assert.match(h.settingsUrl, /^x-apple\.systempreferences:/);
  await assert.rejects(h.start('a', 'password1'), /cannot make a network/);
});

test('the app window can switch it on; a phone, or another web page, cannot', async () => {
  process.env.DATA_DIR = tmp(); process.env.AIRSPACE = 'off';
  const S = require('../server.js'), fake = nm(), wifi = make(fake, process.env.DATA_DIR);
  const hub = await S.start({ udpPort: 0, webPort: 0, host: '127.0.0.1', migrate: false, launcherDeps: { hotspot: wifi, firewall: null, onQuit() {} } });
  const port = hub.web.address().port;
  const post = (headers) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/launcher/wifi', method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve([res.statusCode, b])); });
    req.end(JSON.stringify({ action: 'start', ssid: 'Field', password: 'password1' }));
  });
  try {
    assert.equal((await post({ Host: `localhost:${port}` }))[0], 403, 'no X-Launcher header');
    assert.equal((await post({ Host: 'evil.example', 'X-Launcher': '1' }))[0], 403);
    assert.equal(fake.calls.filter((c) => c.includes('hotspot')).length, 0);
    assert.equal((await post({ Host: `localhost:${port}`, 'X-Launcher': '1' }))[0], 200);
    assert.equal(wifi.state().on, true);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/backup/info`)).json()).parts.settings?.files || 0, 0, 'the password is not part of a backup');
  } finally { await hub.close(); }
  assert.equal(fake.spawned.length, 1, 'taken down with the hub');
});
