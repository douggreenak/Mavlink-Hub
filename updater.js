'use strict';
// Checks GitHub for a newer MAVLink Hub and, when asked, downloads and installs it.
//
//  - Looks at the project's latest GitHub release and compares its version with this one. Nothing is sent but the request.
//  - Installing downloads this computer's own download from that release (MAVLink-Hub-Setup.exe, MAVLink-Hub.dmg or
//    MAVLink-Hub-Linux.run, the same files people install from), checks it against the release's SHA256SUMS.txt, and refuses to go on if the checksum is wrong.
//    Only github.com release downloads over https are accepted.
//  - Windows: a small PowerShell helper (written to the saved-data folder) waits for the hub and its window to close, runs the
//    installer silently over the app folder (hub.env and saved data are never touched) and starts the hub again.
//  - Mac: the new MAVLink Hub.app is copied out of the disk image beside the old one and swapped in; the app then reopens itself.
//  - Linux: the new installer replaces the app folder, then a small shell command waits for this hub to exit and starts the new one.
//  - Only the downloaded app can update itself. A Git checkout or `node server.js` just gets a link to the release page.
const fs = require('fs'), path = require('path'), os = require('os'), https = require('https'), http = require('http'), crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const API = 'https://api.github.com/repos/douggreenak/Mavlink-Hub/releases/latest';
const PAGE = 'https://github.com/douggreenak/Mavlink-Hub/';
const MAC_APP = 'MAVLink Hub.app';
const ASSET = { win32: 'MAVLink-Hub-Setup.exe', darwin: 'MAVLink-Hub.dmg', linux: 'MAVLink-Hub-Linux.run' };
const RELAUNCH_MARKER = path.join(os.tmpdir(), 'mavlink-hub-relaunch');   // the Mac app reads this on its way out (see mac/HubWindow.swift)

const parts = (v) => String(v).replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
function compareVersions(a, b) {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}
function parseSums(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) { const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/); if (m) out[m[2]] = m[1].toLowerCase(); }
  return out;
}

// Can this copy of the hub replace itself, and if not, why not?
function installKind({ platform = process.platform, serverDir, exists = fs.existsSync, access = fs.accessSync } = {}) {
  const no = (reason) => ({ kind: null, reason });
  const writable = (p) => { try { access(p, fs.constants.W_OK); return true; } catch (e) { return false; } };
  if (platform === 'win32') {
    if (!exists(path.join(serverDir, 'runtime', 'node.exe'))) return no('Updates install themselves only in the downloaded app. This copy runs from a source folder.');
    if (!writable(serverDir)) return no('The MAVLink Hub folder is read-only, so it cannot update itself. Move it somewhere you can write to (for example C:\\MAVLink Hub).');
    return { kind: 'windows', dir: serverDir };
  }
  if (platform === 'darwin') {
    const m = serverDir.match(/^(.*\.app)\/Contents\/Resources\/app$/);
    if (!m) return no('Updates install themselves only in the downloaded app. This copy runs from a source folder.');
    if (/AppTranslocation/.test(m[1])) return no('macOS is running MAVLink Hub from a temporary read-only copy. Drag MAVLink Hub into your Applications folder, open it from there, and it can update itself.');
    if (!writable(m[1]) || !writable(path.dirname(m[1]))) return no('MAVLink Hub is in a folder you cannot change, so it cannot replace itself. Move it to Applications (or your own folder).');
    return { kind: 'mac', app: m[1] };
  }
  if (platform === 'linux') {
    if (!exists(path.join(serverDir, 'runtime', 'node')) || !exists(path.join(serverDir, 'mavlink-hub'))) return no('Updates install themselves only in the downloaded app. This copy runs from a source folder.');
    if (!writable(serverDir) || !writable(path.dirname(serverDir))) return no('MAVLink Hub is in a folder you cannot change, so it cannot replace itself. Install it again for your own user.');
    return { kind: 'linux', dir: serverDir };
  }
  return no('Updates install themselves only in the downloaded Windows, Mac and Linux apps.');
}

function get(url, { allowHttp = false, headers = {}, timeout = 30000, hops = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { return reject(new Error('Bad address')); }
    if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return reject(new Error('Refusing an address that is not https'));
    const req = (u.protocol === 'http:' ? http : https).get(u, { headers: { 'User-Agent': 'MAVLinkHub-updater', Accept: '*/*', ...headers }, timeout }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); if (hops >= 5) return reject(new Error('Too many redirects'));
        return resolve(get(new URL(res.headers.location, u).href, { allowHttp, headers, timeout, hops: hops + 1 }));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('timed out'))); req.on('error', reject);
  });
}
async function readText(url, o) {
  const res = await get(url, o);
  return new Promise((resolve, reject) => {
    let b = ''; res.setEncoding('utf8');
    res.on('data', (c) => { b += c; if (b.length > 5e6) res.destroy(new Error('answer too large')); });
    res.on('end', () => resolve(b)); res.on('error', reject);
  });
}
// Stream a download to `file`, hashing as it goes. Resolves with the SHA-256 and size.
async function downloadTo(url, file, { onProgress, ...o } = {}) {
  const res = await get(url, o), total = +res.headers['content-length'] || 0, hash = crypto.createHash('sha256'), part = file + '.part';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(part); let n = 0;
    res.on('data', (c) => { hash.update(c); n += c.length; if (onProgress) onProgress(n, total); });
    res.on('error', (e) => { out.destroy(); reject(e); }); out.on('error', reject); out.on('finish', resolve);
    res.pipe(out);
  }).catch((e) => { try { fs.unlinkSync(part); } catch (x) { /* nothing to remove */ } throw e; });
  fs.renameSync(part, file);
  return { sha256: hash.digest('hex'), bytes: fs.statSync(file).size };
}

// ---- Windows: the helper that does the swap once nothing is using the files ----
const WINDOWS_HELPER = `# Applies a MAVLink Hub update. Started (hidden) by the hub itself; it waits for the hub and its window to close first,
# then runs the same installer people install from, silently, over this copy. Everything it does is logged to update.log next to the installer.
param([string]$Setup, [string]$Dest, [int]$HubPid, [int]$OwnerPid)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$script:step = 0; $script:base = 'Installing the update'; $script:form = $null; $script:t0 = Get-Date
$Log = Join-Path (Split-Path -Parent $Setup) 'update.log'
function Log([string]$m) { try { Add-Content -Path $Log -Value ((Get-Date -Format 'HH:mm:ss.fff') + '  ' + $m) } catch { } }
Log ('helper started; setup=' + $Setup + ' dest=' + $Dest + ' hub=' + $HubPid + ' window=' + $OwnerPid)
# The same turning ring of dots as the app's start-up screen, so there is something to look at while the installer runs.
function Show-Spinner {
  $f = New-Object System.Windows.Forms.Form
  $f.Text = 'MAVLink Hub'; $f.ClientSize = New-Object System.Drawing.Size(520, 840); $f.StartPosition = 'CenterScreen'
  $f.BackColor = [System.Drawing.Color]::FromArgb(242, 244, 248); $f.ControlBox = $false
  $ico = Join-Path $Dest 'assets\\hub.ico'; if (Test-Path $ico) { $f.Icon = New-Object System.Drawing.Icon($ico) }
  $f.GetType().GetProperty('DoubleBuffered', [Reflection.BindingFlags]'NonPublic,Instance').SetValue($f, $true, $null)
  $f.Add_Paint({
    param($s, $e)
    $g = $e.Graphics; $g.SmoothingMode = 'AntiAlias'; $cx = $s.ClientSize.Width / 2; $cy = $s.ClientSize.Height / 2 - 24
    for ($i = 0; $i -lt 12; $i++) {
      $a = [Math]::Max(30, 255 - (($script:step - $i + 12) % 12) * 20); $r = $i * [Math]::PI / 6
      $b = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb($a, 47, 128, 237))
      $g.FillEllipse($b, $cx + [Math]::Sin($r) * 29 - 5, $cy - [Math]::Cos($r) * 29 - 5, 10, 10); $b.Dispose()
    }
    $text = $script:base + '... ' + [int]((Get-Date) - $script:t0).TotalSeconds + ' s'
    $font = New-Object System.Drawing.Font('Segoe UI', 11); $br = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(85, 96, 112))
    $w = $g.MeasureString($text, $font).Width; $g.DrawString($text, $font, $br, $cx - $w / 2, $cy + 52); $font.Dispose(); $br.Dispose()
  })
  $script:form = $f; $f.Show(); $f.Refresh()
}
function Tick { $script:step = ($script:step + 1) % 12; if ($script:form) { $script:form.Invalidate(); [System.Windows.Forms.Application]::DoEvents() } }
function Fail([string]$m) { Log ('FAILED: ' + $m); if ($script:form) { $script:form.Close() }; [System.Windows.Forms.MessageBox]::Show($m + [Environment]::NewLine + [Environment]::NewLine + 'Details: ' + $Log, 'MAVLink Hub update', 'OK', 'Warning') | Out-Null; exit 1 }
# True once the process is gone; waits at most $sec seconds.
function Wait-Gone([int]$p, [int]$sec) {
  if ($p -le 0) { return $true }
  try { Wait-Process -Id $p -Timeout $sec -ErrorAction Stop; return $true } catch { return -not (Get-Process -Id $p -ErrorAction SilentlyContinue) }
}
if (-not (Wait-Gone $HubPid 8)) { Log 'the hub did not exit by itself; stopping it'; Stop-Process -Id $HubPid -Force -ErrorAction SilentlyContinue }
Log 'hub stopped'
if ($OwnerPid -gt 0) { Start-Sleep -Milliseconds 500; Stop-Process -Id $OwnerPid -Force -ErrorAction SilentlyContinue; [void](Wait-Gone $OwnerPid 8) }
Log 'app window closed'
Show-Spinner
# /S = silent, /D= = install into this very folder (it must be the last argument and is not quoted)
$p = Start-Process -FilePath $Setup -ArgumentList "/S /D=$Dest" -PassThru
$null = $p.Handle     # so the exit code is filled in
Log 'installer started'
$limit = (Get-Date).AddMinutes(4)
while (-not $p.HasExited) {
  Tick
  if ((Get-Date) -gt $limit) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; Fail 'The update took too long and was stopped. You can install it by hand from the MAVLink Hub download page.' }
  Start-Sleep -Milliseconds 70
}
Log ('installer finished, exit code ' + $p.ExitCode)
if ($null -ne $p.ExitCode -and $p.ExitCode -ne 0) { Fail 'The update could not be installed (is another program using the MAVLink Hub folder?). Close it and try again from the MAVLink Hub window.' }
Remove-Item -Force $Setup -ErrorAction SilentlyContinue
$script:base = 'Starting MAVLink Hub'; Tick
$app = Join-Path $Dest 'MAVLink Hub.exe'
if (Test-Path $app) { Start-Process -FilePath $app -WorkingDirectory $Dest }
else { Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe') -WorkingDirectory $Dest -WindowStyle Hidden -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $Dest 'launcher.ps1') + '"') }
Log 'app started; done'
Start-Sleep -Milliseconds 1500
if ($script:form) { $script:form.Close() }
`;

// ---- Mac: unpack beside the app, then swap the bundles. Running programs keep the files they already opened. ----
const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, (e, out) => (e ? reject(e) : resolve(out))));
// Copy MAVLink Hub.app out of the disk image into `dest` (the image is opened read-only, without a Finder window, and closed again).
async function dmgExtract(dmg, dest) {
  const mnt = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-dmg-'));
  await run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noverify', '-noautoopen', '-mountpoint', mnt, dmg]);
  try { await run('/usr/bin/ditto', [path.join(mnt, MAC_APP), path.join(dest, MAC_APP)]); }
  finally { await run('/usr/bin/hdiutil', ['detach', '-force', mnt]).catch(() => {}); try { fs.rmdirSync(mnt); } catch (e) { /* still mounted: leave it */ } }
}
async function swapMacApp({ dmg, app, extract = dmgExtract, now = Date.now }) {
  const parent = path.dirname(app), stage = path.join(parent, '.MAVLink Hub update ' + now());
  try {
    fs.mkdirSync(stage, { recursive: true });
    await extract(dmg, stage);
    const fresh = path.join(stage, MAC_APP);
    if (!fs.existsSync(path.join(fresh, 'Contents', 'Resources', 'app', 'server.js'))) throw new Error('The downloaded update does not look like MAVLink Hub, so it was not installed.');
    const old = app + '.old-' + now();
    fs.renameSync(app, old);
    try { fs.renameSync(fresh, app); } catch (e) { fs.renameSync(old, app); throw e; }
    return old;
  } finally { try { fs.rmSync(stage, { recursive: true, force: true }); } catch (e) { /* leftover temp folder */ } }
}
// The new app removes the previous copy on its first start (the old one is still running from it until then).
function removeOldCopies(app) {
  try { const base = path.basename(app) + '.old-'; for (const f of fs.readdirSync(path.dirname(app))) if (f.startsWith(base)) fs.rmSync(path.join(path.dirname(app), f), { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

function createUpdater(o) {
  const { version, dataDir, serverDir, quit, onChange = () => {}, platform = process.platform, apiUrl = API, allowHttp = false,
    extract, spawnFn = spawn, pid = process.pid, ownerPid = +process.env.HUB_OWNER_PID || 0, now = Date.now, marker = RELAUNCH_MARKER } = o;
  const how = installKind({ platform, serverDir });
  if (how.kind === 'mac') removeOldCopies(how.app);
  const disabled = String(process.env.UPDATE_CHECK || '').toLowerCase() === 'off';
  const state = { status: disabled ? 'disabled' : 'idle', current: version, latest: null, url: PAGE + 'releases/latest', notes: '', pct: 0, error: null, canInstall: !!how.kind, reason: how.reason || null, checkedAt: 0 };
  let assets = null, last = 0;
  const change = (patch) => { Object.assign(state, patch); onChange(); };
  const ok = (url) => allowHttp || String(url).startsWith(PAGE + 'releases/download/');

  async function check() {
    if (disabled || ['checking', 'downloading', 'installing'].includes(state.status)) return { ...state };
    change({ status: 'checking', error: null });
    try {
      const rel = JSON.parse(await readText(apiUrl, { allowHttp, headers: { Accept: 'application/vnd.github+json' } }));
      const tag = String(rel.tag_name || '');
      if (!/^v?\d+\.\d+(\.\d+)?/.test(tag)) throw new Error('GitHub sent an answer I could not read');
      const latest = tag.replace(/^v/i, ''), list = Array.isArray(rel.assets) ? rel.assets : [];
      const find = (n) => list.find((a) => a && a.name === n && typeof a.browser_download_url === 'string');
      assets = { pkg: find(ASSET[platform]), sums: find('SHA256SUMS.txt') };
      const newer = compareVersions(latest, version) > 0, html = String(rel.html_url || '');
      const missing = newer && how.kind && !(assets.pkg && assets.sums);
      last = now();
      change({ status: newer ? 'available' : 'uptodate', latest, url: html.startsWith(PAGE) || allowHttp ? html : PAGE + 'releases/latest', notes: String(rel.body || '').slice(0, 800),
        checkedAt: last, pct: 0, canInstall: !!how.kind && !missing, reason: missing ? 'This release has no download for your computer yet. Try again later.' : how.reason || null });
    } catch (e) { change({ status: 'error', error: 'Could not check for updates (' + e.message + '). Is this computer online?', checkedAt: now() }); }
    return { ...state };
  }
  const checkIfStale = () => { if (!disabled && (!last || now() - last > 6 * 3600e3) && state.status !== 'checking') return check(); };

  async function install() {
    if (state.status !== 'available' || !state.canInstall || !assets || !assets.pkg || !assets.sums) throw new Error('There is no update ready to install.');
    if (!ok(assets.pkg.browser_download_url) || !ok(assets.sums.browser_download_url)) throw new Error('The download address is not one this app trusts.');
    const file = path.join(dataDir, 'updates', assets.pkg.name);
    try {
      const T0 = Date.now(), lap = (m) => console.log('[update] ' + m + ' (' + ((Date.now() - T0) / 1000).toFixed(1) + ' s)');
      lap('downloading ' + assets.pkg.name + ' for ' + state.latest);
      change({ status: 'downloading', pct: 0, error: null });
      const want = parseSums(await readText(assets.sums.browser_download_url, { allowHttp }))[assets.pkg.name];
      if (!want) throw new Error('The release has no checksum for ' + assets.pkg.name);
      let tick = 0;
      const got = await downloadTo(assets.pkg.browser_download_url, file, { allowHttp, onProgress: (n, t) => { if (t && now() - tick > 250) { tick = now(); change({ pct: Math.min(99, Math.round(n / t * 100)) }); } } });
      if (got.sha256 !== want) { try { fs.unlinkSync(file); } catch (e) { /* gone */ } throw new Error('The download is damaged (its checksum does not match), so it was not installed.'); }
      lap('downloaded ' + (got.bytes / 1048576).toFixed(1) + ' MB and checked its checksum');
      change({ status: 'installing', pct: 100 });
      if (how.kind === 'windows') {
        const script = path.join(dataDir, 'updates', 'apply-update.ps1');
        fs.writeFileSync(script, WINDOWS_HELPER);
        const c = spawnFn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script, '-Setup', file, '-Dest', how.dir, '-HubPid', String(pid), '-OwnerPid', String(ownerPid)],
          { detached: true, stdio: 'ignore', windowsHide: true });
        if (c.on) c.on('error', () => {}); if (c.unref) c.unref();
      } else if (how.kind === 'linux') {
        await new Promise((resolve, reject) => {
          const c = spawnFn('/bin/sh', [file, '--update', '--dir', how.dir], { cwd: os.homedir(), stdio: ['ignore', 'inherit', 'inherit'] });
          c.on('error', reject); c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('The installer stopped with an error; see the log.'))));
        });
        try { fs.unlinkSync(file); } catch (e) { /* kept for the next try */ }
        // Wait for this hub to be gone, so the new one can have its ports. The open window reconnects to it by itself.
        const c = spawnFn('/bin/sh', ['-c', 'while kill -0 "$1" 2>/dev/null; do sleep 0.3; done; LAUNCHER_NO_WINDOW=1 exec "$2"', 'sh', String(pid), path.join(how.dir, 'mavlink-hub')],
          { cwd: os.homedir(), detached: true, stdio: 'ignore' });
        if (c.on) c.on('error', () => {}); if (c.unref) c.unref();
      } else {
        await swapMacApp({ dmg: file, app: how.app, extract, now });
        try { fs.unlinkSync(file); } catch (e) { /* kept for the next try */ }
        fs.writeFileSync(marker, how.app);
      }
      lap('handing over to the installer; the hub stops now');
      change({ status: 'restarting' });
      setTimeout(quit, 800);                       // the hub stops; the helper (Windows) or the Mac app brings the new version up
    } catch (e) { change({ status: 'available', pct: 0, error: e.message }); throw e; }
  }
  return { state: () => ({ ...state }), check, checkIfStale, install, how };
}

module.exports = { createUpdater, installKind, compareVersions, parseSums, downloadTo, readText, swapMacApp, dmgExtract, removeOldCopies, WINDOWS_HELPER, RELAUNCH_MARKER, API, PAGE, ASSET };
