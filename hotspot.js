'use strict';
// Makes this computer its own Wi-Fi network, for flying where there is no router. The app window (launcher.html) drives it.
//   Linux:   NetworkManager's hotspot (nmcli), with a password prompt (pkexec) only if the account is not allowed to.
//   Windows: hotspot.ps1 - Mobile hotspot, or, where Windows will not share anything (no internet), a Wi-Fi Direct network
//            that lasts as long as its helper process.
//   macOS:   Apple gives programs no way to do this, so the window opens Sharing settings instead.
// Name and password are kept in DATA_DIR/hotspot.json (not part of backups: each hub has its own).
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');

const CON = 'mavlink-hub-hotspot';
const MAC_SETTINGS = 'x-apple.systempreferences:com.apple.Sharing-Settings.extension', WIN_SETTINGS = 'ms-settings:network-mobilehotspot';

// Easy to read aloud and type on a phone: no 0/O, 1/l/I.
const newPassword = () => Array.from({ length: 10 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[crypto.randomInt(31)]).join('');
function problem(ssid, password) {
  if (typeof ssid !== 'string' || !ssid.trim() || Buffer.byteLength(ssid) > 32 || /[\u0000-\u001f\u007f]/.test(ssid)) return 'Give the network a name of up to 32 characters';
  if (typeof password !== 'string' || !/^[\x20-\x7e]{8,63}$/.test(password)) return 'The password needs 8 to 63 ordinary characters';
  return '';
}

function createHotspot({ dataDir, platform = process.platform, execFile = cp.execFile, spawn = cp.spawn, script = path.join(__dirname, 'hotspot.ps1'), onChange = () => {} }) {
  const file = path.join(dataDir, 'hotspot.json');
  let saved = {}; try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* first run */ }
  const state = { supported: platform === 'linux' || platform === 'win32', settings: platform === 'darwin' || platform === 'win32', platform,
    ssid: !problem(saved.ssid, 'password') ? saved.ssid : 'MAVLink-Hub', password: !problem('x', saved.password) ? saved.password : newPassword(),
    on: false, busy: false, address: '', error: '', note: '', leaves: '' };
  let helper = null, mine = false;   // the Wi-Fi Direct helper process; whether this hub switched the network on
  const save = () => { try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ ssid: state.ssid, password: state.password }), { mode: 0o600 }); } catch (e) { /* kept for this run */ } };
  const set = (patch) => { let changed = false; for (const [k, v] of Object.entries(patch)) if (state[k] !== v) { state[k] = v; changed = true; } if (changed) onChange(); };

  // ---- Linux ----
  const run = (cmd, args, timeout = 30000) => new Promise((resolve) => execFile(cmd, args, { timeout, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } },
    (e, out, err) => resolve({ ok: !e, out: String(out || ''), err: String(err || (e && e.message) || ''), missing: !!e && e.code === 'ENOENT' })));
  async function nmcli(args) {
    let r = await run('nmcli', args);
    if (!r.ok && /not authorized|insufficient privileges|permission denied/i.test(r.err)) r = await run('pkexec', ['nmcli', ...args], 120000); // asks for a password on screen
    return r;
  }
  const rows = (out) => out.split('\n').filter(Boolean).map((l) => l.split(/(?<!\\):/).map((v) => v.replace(/\\(.)/g, '$1')));
  async function wifiDevice() {
    const r = await run('nmcli', ['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device']);
    if (r.missing) throw new Error('This needs NetworkManager (nmcli), which is not installed');
    const d = rows(r.out).find((x) => x[1] === 'wifi' && x[2] !== 'unmanaged' && x[2] !== 'unavailable');
    if (!d) throw new Error('No Wi-Fi adapter is ready. Check that this computer has one and that Wi-Fi is switched on.');
    return { name: d[0], connection: d[3] && d[3] !== '--' && d[3] !== CON ? d[3] : '' };
  }
  const linux = {
    async status() {
      const active = await run('nmcli', ['-t', '-f', 'NAME,DEVICE', 'connection', 'show', '--active']);
      const row = rows(active.out).find((x) => x[0] === CON);
      if (!row) { let leaves = ''; try { leaves = (await wifiDevice()).connection; } catch (e) { /* said when asked to start */ } return { on: false, address: '', leaves }; }
      const ip = await run('nmcli', ['-g', 'IP4.ADDRESS', 'device', 'show', row[1]]);
      return { on: true, address: (ip.out.match(/(\d+\.\d+\.\d+\.\d+)/) || [])[1] || '', leaves: '' };
    },
    async start() {
      const dev = await wifiDevice();
      await run('nmcli', ['connection', 'delete', CON]);   // an old one would be kept beside the new one
      // 2.4 GHz: the radio modules on aircraft (ELRS backpack and other ESP chips) cannot join 5 GHz
      const r = await nmcli(['device', 'wifi', 'hotspot', 'ifname', dev.name, 'con-name', CON, 'ssid', state.ssid, 'band', 'bg', 'password', state.password]);
      if (!r.ok) {
        if (/dnsmasq/i.test(r.err)) throw new Error('This needs dnsmasq to hand out addresses: sudo apt install dnsmasq-base');
        throw new Error(r.err.trim().split('\n').pop().slice(0, 300) || 'NetworkManager could not start the network');
      }
    },
    async stop() { const r = await nmcli(['connection', 'down', CON]); await run('nmcli', ['connection', 'delete', CON]); if (!r.ok && !/not an active|unknown connection/i.test(r.err)) throw new Error(r.err.trim().slice(0, 300)); },
    release() { detached('sh', ['-c', `nmcli connection down ${CON}; nmcli connection delete ${CON}`]); },
  };

  // ---- Windows ----
  const psArgs = (action) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action];
  const psEnv = () => ({ ...process.env, HUB_WIFI_SSID: state.ssid, HUB_WIFI_PASS: state.password, HUB_PID: String(process.pid) }); // not on the command line, where any program could read it
  const lastJson = (text) => { for (const line of String(text).trim().split(/\r?\n/).reverse()) { try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch (e) { /* other output */ } } return null; };
  const ps = (action) => new Promise((resolve) => execFile('powershell.exe', psArgs(action), { timeout: 60000, windowsHide: true, env: psEnv() },
    (e, out, err) => resolve(lastJson(out) || { ok: false, error: String(err || (e && e.message) || 'PowerShell gave no answer').trim().split(/\r?\n/)[0].slice(0, 300) })));
  // The Wi-Fi Direct network lives in a process of its own; its first line of output says whether it came up.
  const serve = () => new Promise((resolve) => {
    const child = spawn('powershell.exe', psArgs('serve'), { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: psEnv() });
    let out = '', done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); if (!v.ok) { try { child.kill(); } catch (e) { /* gone */ } } else helper = child; resolve(v); };
    const timer = setTimeout(() => finish({ ok: false, error: 'Windows did not answer' }), 30000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) finish(lastJson(out) || { ok: false }); });
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('exit', () => { finish({ ok: false }); if (helper === child) { helper = null; mine = false; set({ on: false, address: '', note: '' }); } });
  });
  const windows = {
    async status() {
      if (helper) return { on: true };
      const r = await ps('status');
      return r.ok ? { on: !!r.on, address: r.on ? '192.168.137.1' : '' } : { on: false, address: '' };
    },
    async start() {
      const first = await ps('start');
      if (first.ok) return;
      const second = await serve();
      if (!second.ok) throw new Error('Windows could not make a network. ' + (second.error || first.error || 'This Wi-Fi adapter may not support it.') + ' You can try Windows’ own Mobile hotspot settings.');
    },
    async stop() {
      if (helper) { const c = helper; helper = null; c.kill(); return; }
      const r = await ps('stop'); if (!r.ok) throw new Error(r.error || 'Windows did not turn it off');
    },
    release() { if (helper) { helper.kill(); helper = null; } else detached('powershell.exe', psArgs('stop')); },
  };

  function detached(cmd, args) { try { const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.on?.('error', () => {}); c.unref?.(); } catch (e) { /* nothing more to do */ } }
  const os = platform === 'linux' ? linux : platform === 'win32' ? windows : null;

  async function refresh() {
    if (!os || state.busy) return;
    const s = await os.status().catch(() => null);
    if (s && !state.busy) set({ address: '', leaves: '', ...s });
  }
  async function start(ssid, password) {
    if (!os) throw new Error('This computer cannot make a network from the app');
    if (state.busy) throw new Error('Still working on the last request');
    const why = problem(ssid, password); if (why) throw new Error(why);
    set({ ssid, password, busy: true, error: '', note: '' }); save();
    try {
      if (state.on) await os.stop();                        // a new name or password
      await os.start(); mine = true;
      const s = await os.status();
      set({ ...s, on: true, address: s.address || (platform === 'win32' ? '192.168.137.1' : '') });
    } catch (e) { set({ on: false, error: e.message }); throw e; } finally { set({ busy: false }); }
  }
  async function stop() {
    if (!os || state.busy) return;
    set({ busy: true, error: '' });
    try { await os.stop(); mine = false; set({ on: false, address: '' }); }
    catch (e) { set({ error: e.message }); } finally { set({ busy: false }); }
    await refresh();
  }
  // The hub is closing: take down the network it made. Must not wait for anything.
  function release() { if (os && mine) { mine = false; os.release(); } }

  return { state: () => ({ ...state }), refresh, start, stop, release, settingsUrl: platform === 'darwin' ? MAC_SETTINGS : platform === 'win32' ? WIN_SETTINGS : '' };
}

module.exports = { createHotspot, problem, newPassword, CON };
