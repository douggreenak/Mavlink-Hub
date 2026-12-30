<?php
// MAVLink Hub cloud: flight plans made in a browser anywhere, for hubs to download. One owner, one password.
// Every request that is not a plain file comes here (.htaccess, or `php -S host:port index.php` when trying it locally).
declare(strict_types=1);
ini_set('display_errors', '0'); header_remove('X-Powered-By');
$private = getenv('MAVLINK_PRIVATE') ?: __DIR__ . '/../mavlink-private';
$config = require $private . '/config.php';           // ['password_hash' => ..., 'hub_key_hash' => ...]
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) ?: '/';
if (PHP_SAPI === 'cli-server' && $path !== '/' && is_file(__DIR__ . $path) && !preg_match('/\.(php|html)$|\/\./', $path)) return false;

const KINDS = ['wp' => [], 'over' => [], 'orbit' => ['time'], 'race' => ['course', 'leg', 'width', 'side', 'laps'],
  'survey' => ['course', 'len', 'across', 'spacing'], 'square' => ['course', 'spacing', 'legs', 'side'],
  'sector' => ['course', 'radius', 'side'], 'approach' => ['course', 'final', 'width', 'side'], 'spiral' => ['side'], 'climbhold' => ['course', 'leg', 'width', 'side']];
const MAX_PLANS = 500, MAX_WPS = 120, KEEP_OLD = 30;

function send(int $status, array $body): never {
  http_response_code($status);
  header('Content-Type: application/json'); header('Cache-Control: no-store');
  echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
  exit;
}
function number($v, float $lo, float $hi): bool { return (is_int($v) || is_float($v)) && is_finite((float) $v) && $v >= $lo && $v <= $hi; }
function point($p): bool { return is_array($p) && number($p['lat'] ?? null, -85, 85) && number($p['lon'] ?? null, -180, 180); }

// ---- the plans: one file each, the same shape the hub keeps ----
function plan_dir(): string { global $private; $d = $private . '/plans'; if (!is_dir($d)) mkdir($d, 0700, true); return $d; }
function plan_file(string $id): ?string { return preg_match('/^[a-f0-9]{16}$/', $id) ? plan_dir() . "/$id.json" : null; }
function read_file(string $f): ?array {
  $p = is_file($f) ? json_decode((string) file_get_contents($f), true) : null;
  return is_array($p) && isset($p['name'], $p['updated'], $p['wps']) ? $p : null;
}
function read_plan(string $id): ?array { $f = plan_file($id); return $f ? read_file($f) : null; }
// Deleted and replaced plans: the last few are kept so a mistake can be taken back.
function trash_dir(): string { $d = plan_dir() . '/trash'; if (!is_dir($d)) mkdir($d, 0700, true); return $d; }
function binned(): array {
  $out = [];
  foreach (glob(trash_dir() . '/*.json') as $f) {
    $key = basename($f, '.json');
    if (preg_match('/^[a-f0-9]{16}-\d{1,16}$/', $key) && $p = read_file($f))
      $out[] = ['key' => $key, 'name' => $p['name'], 'when' => $p['binned'] ?? $p['updated'], 'waypoints' => count($p['wps']), 'why' => ($p['why'] ?? '') === 'replaced' ? 'replaced' : 'deleted'];
  }
  usort($out, fn($a, $b) => $b['when'] <=> $a['when']);
  return $out;
}
function bin_plan(string $id, string $why): void {
  if (!$p = read_plan($id)) return;
  $f = trash_dir() . "/$id-{$p['updated']}.json";
  if (!write_safely($f, $p + ['binned' => (int) (microtime(true) * 1000), 'why' => $why])) send(500, ['error' => 'The cloud could not keep a copy of the old plan']);
  foreach (array_slice(binned(), KEEP_OLD) as $gone) @unlink(trash_dir() . "/{$gone['key']}.json");
}
function write_safely(string $f, array $o): bool { return file_put_contents("$f.tmp", json_encode($o), LOCK_EX) !== false && rename("$f.tmp", $f); }
function plan_id(string $name): string { return substr(hash('sha256', function_exists('mb_strtolower') ? mb_strtolower($name) : strtolower($name)), 0, 16); }
function list_plans(): array {
  $out = [];
  foreach (glob(plan_dir() . '/*.json') as $f) {
    $id = basename($f, '.json');
    if ($p = read_plan($id)) $out[] = ['id' => $id, 'name' => $p['name'], 'updated' => $p['updated'], 'waypoints' => count($p['wps'])];
  }
  usort($out, fn($a, $b) => $b['updated'] <=> $a['updated']);
  return $out;
}
function save_plan(array $o): never {
  $name = is_string($o['name'] ?? null) ? trim(preg_replace('/[\x00-\x1f\x7f]/', ' ', $o['name'])) : '';
  if ($name === '' || preg_match_all('/./su', $name) > 60) send(400, ['error' => 'Give the plan a name of up to 60 characters']);
  $home = $o['home'] ?? null; $wps = $o['wps'] ?? null;
  $bad = ['error' => 'That plan has a point that cannot be saved'];
  if (($home !== null && !point($home)) || !is_array($wps) || count($wps) > MAX_WPS) send(400, $bad);
  $clean = [];
  foreach ($wps as $w) {
    if (!point($w) || !number($w['alt'] ?? null, -500, 10000)) send(400, $bad);
    $kind = is_string($w['kind'] ?? null) && isset(KINDS[$w['kind']]) ? $w['kind'] : 'wp';
    $item = ['lat' => $w['lat'], 'lon' => $w['lon'], 'alt' => $w['alt']] + ($kind === 'wp' ? [] : ['kind' => $kind]);
    foreach (KINDS[$kind] as $field) if (number($w[$field] ?? null, -1e6, 1e6)) $item[$field] = $w[$field];
    $clean[] = $item;
  }
  $end = $o['end'] ?? null;
  if ($end !== null && (!point($end) || !number($end['alt'] ?? null, -500, 10000))) send(400, $bad);
  if ($home === null && !$clean) send(400, ['error' => 'There is nothing to save yet']);
  $id = plan_id($name);
  $old = read_plan($id);
  if ($old && ($o['overwrite'] ?? false) !== true && ($o['base'] ?? null) !== $old['updated']) send(409, ['error' => 'A plan with that name is already saved', 'updated' => $old['updated'], 'name' => $old['name']]);
  if (!$old && ($o['base'] ?? 0) > 0 && ($o['overwrite'] ?? false) !== true) send(409, ['error' => 'That plan was deleted somewhere else', 'gone' => true, 'name' => $name]);
  if (!$old && count(glob(plan_dir() . '/*.json')) >= MAX_PLANS) send(409, ['error' => 'The cloud already holds ' . MAX_PLANS . ' plans. Delete some first.']);
  $laps = $o['laps'] ?? 1;
  $plan = ['name' => $name, 'updated' => max((int) (microtime(true) * 1000), ($old['updated'] ?? 0) + 1),
    'rth' => !empty($o['rth']) && $end === null, 'end' => $end === null ? null : ['lat' => $end['lat'], 'lon' => $end['lon'], 'alt' => $end['alt']], 'land' => !empty($o['land']), 'laps' => number($laps, 0, 100) ? (int) $laps : 1, 'smooth' => !empty($o['smooth']),
    'home' => $home === null ? null : ['lat' => $home['lat'], 'lon' => $home['lon']], 'wps' => $clean];
  $f = plan_file($id);
  $route = fn(array $p) => json_encode([$p['home'] ?? null, $p['wps'], $p['end'] ?? null, $p['rth'] ?? null, $p['land'] ?? null, $p['laps'] ?? null, $p['smooth'] ?? null]);
  if ($old && ($o['overwrite'] ?? false) === true && $route($old) !== $route($plan)) bin_plan($id, 'replaced');
  elseif (!$old && is_file($f)) rename($f, "$f.damaged");       // unreadable: kept, not written over
  if (!write_safely($f, $plan)) send(500, ['error' => 'The cloud could not write the plan']);
  send(200, ['id' => $id] + $plan);
}

// Written beside, then moved into place, so a half-written download is never served.
function write_bytes(string $file, string $body): void { $tmp = $file . '.' . getmypid(); if (file_put_contents($tmp, $body) === strlen($body)) rename($tmp, $file); else @unlink($tmp); }

// ---- who is asking ----
$https = !empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off';
header('X-Content-Type-Options: nosniff'); header('X-Frame-Options: DENY'); header('Referrer-Policy: strict-origin-when-cross-origin');
header('Cross-Origin-Opener-Policy: same-origin'); header('Permissions-Policy: camera=(), microphone=(), payment=(), usb=(), geolocation=(self)');
if ($https) header('Strict-Transport-Security: max-age=31536000');
// What a page may load: this site, the public map and terrain publishers, and the FAA. Inline scripts only if listed by hash.
function policy(string $html = ''): void {
  preg_match_all('#<script>(.*?)</script>#s', $html, $inline);
  $hashes = implode('', array_map(fn($s) => " 'sha256-" . base64_encode(hash('sha256', $s, true)) . "'", $inline[1]));
  $tiles = 'https://tile.openstreetmap.org https://server.arcgisonline.com https://s3.amazonaws.com';
  header("Content-Security-Policy: default-src 'self'; script-src 'self'$hashes; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: $tiles; "
    . "connect-src 'self' data: blob: $tiles https://services6.arcgis.com https://api.open-meteo.com https://api.weather.gov; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
}
policy();
// airspace.js is a Node module; wrapped in a function so the page can use it without building code from text
if ($path === '/airspace-lib.js') {
  header('Content-Type: text/javascript; charset=utf-8'); header('Cache-Control: no-cache');
  echo "window.hubAirspace = function (require, module) {\n" . file_get_contents(__DIR__ . '/airspace.js') . "\n};\n";
  exit;
}

// A file of small records, read and changed under a lock.
function records(string $name, callable $change) {
  global $private;
  $h = fopen("$private/$name.json", 'c+'); if (!$h || !flock($h, LOCK_EX)) send(500, ['error' => 'The cloud could not open its records']);
  @chmod("$private/$name.json", 0600);
  $all = json_decode((string) stream_get_contents($h), true) ?: [];
  $result = $change($all);
  ftruncate($h, 0); rewind($h); fwrite($h, json_encode($all)); fclose($h);
  return $result;
}

// A hub that has just been logged in swaps its one-time code for a key of its own. The code is no use without the secret
// that only the hub holds.
if ($path === '/hub/token' && $_SERVER['REQUEST_METHOD'] === 'POST') {
  $o = json_decode((string) file_get_contents('php://input', false, null, 0, 1024), true);
  $code = is_string($o['code'] ?? null) ? $o['code'] : ''; $verifier = is_string($o['verifier'] ?? null) ? $o['verifier'] : '';
  $ok = records('codes', function (array &$all) use ($code, $verifier) {
    $id = hash('sha256', $code); $c = $all[$id] ?? null; unset($all[$id]);        // once only, right or wrong
    return $c !== null && $c['until'] >= time() && hash_equals($c['challenge'], hash('sha256', $verifier));
  });
  if (!$ok) send(401, ['error' => 'That log in has expired']);
  $key = bin2hex(random_bytes(24));
  records('hubs', function (array &$all) use ($key) { $all[hash('sha256', $key)] = time(); $all = array_slice($all, -200, null, true); });
  send(200, ['key' => $key]);
}

// A hub: it may only read, and shows its key in a header of its own.
if (str_starts_with($path, '/hub/')) {
  $key = (string) ($_SERVER['HTTP_X_HUB_KEY'] ?? '');
  $hubs = is_file("$private/hubs.json") ? json_decode((string) file_get_contents("$private/hubs.json"), true) ?: [] : [];
  if (!isset($hubs[hash('sha256', $key)]) && !password_verify($key, $config['hub_key_hash'])) send(401, ['error' => 'The cloud did not accept this hub key']);
  if ($path === '/hub/plans') send(200, ['plans' => list_plans()]);
  if ($path === '/hub/plan') { $id = (string) ($_GET['id'] ?? ''); $p = read_plan($id); $p ? send(200, ['id' => $id] + $p) : send(404, ['error' => 'That plan is no longer in the cloud']); }
  // for cloud/password.sh: only the owner's reveal key can open this
  if ($path === '/hub/sealed') { $c = is_file("$private/password.json") ? json_decode((string) file_get_contents("$private/password.json"), true) : null; send(200, ['changed' => $c !== null, 'sealed' => $c['sealed'] ?? null]); }
  send(404, ['error' => 'No such page']);
}

// Tiles go straight from their publishers to the browser (.htaccess does this on the server; this is for local trials).
if (preg_match('#^/tiles/(street|sat|terrain)/(\d+)/(\d+)/(\d+)$#', $path, $m)) {
  [, $layer, $z, $x, $y] = $m;
  $to = ['street' => "https://tile.openstreetmap.org/$z/$x/$y.png", 'sat' => "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/$z/$y/$x",
    'terrain' => "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/$z/$x/$y.png"][$layer];
  header("Location: $to", true, 302); exit;
}

// A person, in a browser.
ini_set('session.use_strict_mode', '1'); // Staying signed in: 400 days is the longest a browser will keep a cookie, and every visit starts it again.
const KEEP_SIGNED_IN = 34560000;
ini_set('session.gc_maxlifetime', (string) KEEP_SIGNED_IN);
if (!is_dir("$private/sessions")) mkdir("$private/sessions", 0700, true);
session_save_path("$private/sessions");
session_set_cookie_params(['lifetime' => KEEP_SIGNED_IN, 'path' => '/', 'secure' => $https, 'httponly' => true, 'samesite' => 'Strict']);
session_name($https ? '__Host-mavcloud' : 'mavcloud');
if (isset($_COOKIE[session_name()])) session_start();
// The password set in the browser, if it has been changed, else the one from setup. A sign-in is tied to the password it
// was made with, so changing it signs every other browser out.
$changed = is_file("$private/password.json") ? json_decode((string) file_get_contents("$private/password.json"), true) : null;
$hash = is_string($changed['hash'] ?? null) ? $changed['hash'] : $config['password_hash'];
$signedIn = hash_equals(hash('sha256', $hash), (string) ($_SESSION['in'] ?? ''));

// A browser that has signed in before carries a mark tied to the current password.
function mark(string $hash): string { return hash_hmac('sha256', 'this browser has signed in', $hash); }
function remember_browser(string $hash): void {
  global $https;
  setcookie($https ? '__Host-mavknown' : 'mavknown', mark($hash), ['expires' => time() + 31536000, 'path' => '/', 'secure' => $https, 'httponly' => true, 'samesite' => 'Strict']);
}
// Guessing limits, which is what lets a short password be safe enough: ten wrong tries in fifteen minutes from one address,
// and fifty an hour from all the browsers that have never signed in, together. (The second cannot lock the owner out of a
// browser they use.) Counted before the password is looked at, under a lock, so many guesses at once cannot slip through.
function tries(string $do, bool $known = false): bool {
  global $private;
  $h = fopen("$private/tries.json", 'c+'); if (!$h || !flock($h, LOCK_EX)) return false;
  $all = json_decode((string) stream_get_contents($h), true) ?: []; $now = time();
  foreach ($all as $k => $times) { $all[$k] = array_values(array_filter($times, fn($t) => $t > $now - ($k === '*' ? 3600 : 900))); if (!$all[$k]) unset($all[$k]); }
  $who = hash('sha256', (string) ($_SERVER['REMOTE_ADDR'] ?? ''));
  $ok = true;
  if ($do === 'attempt') {
    $ok = count($all[$who] ?? []) < 10 && ($known || count($all['*'] ?? []) < 50);
    if ($ok) { $all[$who][] = $now; if (!$known) $all['*'][] = $now; }
  } else {                                     // it was the right password: that try does not count
    unset($all[$who]); if (!$known && !empty($all['*'])) array_pop($all['*']);
  }
  ftruncate($h, 0); rewind($h); fwrite($h, json_encode($all)); fclose($h);
  return $ok;
}
$known = hash_equals(mark($hash), (string) ($_COOKIE[$https ? '__Host-mavknown' : 'mavknown'] ?? ''));

// "Log in" on a hub. The password is typed here, and the browser goes back to the hub with a one-time code. Only to an
// address on a home or field network: a link from somebody else cannot have the code sent out over the internet.
function hub_address(string $url): ?string {
  if (!preg_match('#^http://(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?/cloud/return$#', $url, $m)) return null;
  $host = strtolower(trim($m[1], '[]'));
  if (filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4))
    return preg_match('/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/', $host) ? $m[1] . ($m[2] ?? '') : null;
  if (str_contains($host, ':')) return preg_match('/^(::1$|fe80:|f[cd][0-9a-f]{2}:)/', $host) ? $m[1] . ($m[2] ?? '') : null;
  // a computer's own name: one word, or a name only a local network answers to (numbers alone are another way to write an address)
  return preg_match('/^([a-z][a-z0-9-]*|[a-z0-9-]+(\.[a-z0-9-]+)*\.(local|lan|home\.arpa))$/', $host) && !str_starts_with($host, '0x') ? $m[1] . ($m[2] ?? '') : null;
}
function page(string $title, string $body): never {
  header('Content-Type: text/html; charset=utf-8'); header('Cache-Control: no-store');
  echo '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' . $title . '</title><link rel="icon" href="/assets/icon.png">'
    . '<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;padding:16px}form{width:100%;max-width:320px;display:grid;gap:10px;text-align:center}'
    . 'img{width:64px;margin:auto;border-radius:14px}input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #8886}button{background:#1a73e8;color:#fff;border:0;cursor:pointer}p{margin:0}p.bad{color:#d93025}</style></head><body>'
    . $body . '</body></html>';
  exit;
}
if ($path === '/link') {
  $ask = $_SERVER['REQUEST_METHOD'] === 'POST' ? $_POST : $_GET;
  $text = fn(string $k) => is_string($ask[$k] ?? null) ? $ask[$k] : '';
  $return = $text('return'); $state = $text('state'); $challenge = $text('challenge'); $host = hub_address($return);
  if ($host === null || !preg_match('/^[a-f0-9]{32}$/', $state) || !preg_match('/^[a-f0-9]{64}$/', $challenge)) { http_response_code(400); page('Log in', '<p>That log in link is not from a hub on your network.</p>'); }
  $wrong = '';
  if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    if (!tries('attempt', $known)) { http_response_code(429); $wrong = 'Too many tries. Wait a while, then try again.'; }
    elseif (password_verify($text('password'), $hash)) {
      tries('right', $known); remember_browser($hash);
      $code = bin2hex(random_bytes(24));
      records('codes', function (array &$all) use ($code, $challenge) { $all = array_filter($all, fn($c) => $c['until'] >= time()); $all[hash('sha256', $code)] = ['challenge' => $challenge, 'until' => time() + 300]; });
      // a page that moves on by itself: a redirect straight from the form would be stopped by the rule on where forms may go
      $to = htmlspecialchars($return . '?' . http_build_query(['state' => $state, 'code' => $code]), ENT_QUOTES);
      header('Referrer-Policy: no-referrer');
      page('Logged in', '<meta http-equiv="refresh" content="0;url=' . $to . '"><form><p>Logged in. Going back to your hub…</p><p><a href="' . $to . '">Back to the hub</a></p></form>');
    }
    else { sleep(1); $wrong = 'That password is not right.'; }
  }
  $hidden = '';
  foreach (['return' => $return, 'state' => $state, 'challenge' => $challenge] as $k => $v) $hidden .= '<input type="hidden" name="' . $k . '" value="' . htmlspecialchars($v, ENT_QUOTES) . '">';
  page('Log in your hub', '<form method="post" action="/link"><img src="/assets/icon.png" alt=""><h1>Log in your hub</h1><p>The hub at <b>' . htmlspecialchars($host) . '</b> will be able to read your flight plans.</p>'
    . $hidden . '<input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus><button>Log in</button><p class="bad">' . htmlspecialchars($wrong) . '</p></form>');
}

$message = '';
if ($path === '/login' && $_SERVER['REQUEST_METHOD'] === 'POST') {
  if (!tries('attempt', $known)) { http_response_code(429); $message = 'Too many tries. Wait a while, then try again.'; }
  elseif (password_verify((string) ($_POST['password'] ?? ''), $hash)) {
    tries('right', $known);
    if (session_status() !== PHP_SESSION_ACTIVE) session_start();
    session_regenerate_id(true); $_SESSION['in'] = hash('sha256', $hash); remember_browser($hash); header('Location: /', true, 303); exit;
  }
  else { sleep(1); $message = 'That password is not right.'; }
}
if ($path === '/logout' && $_SERVER['REQUEST_METHOD'] === 'POST') { $_SESSION = []; if (session_status() === PHP_SESSION_ACTIVE) session_destroy(); header('Location: /', true, 303); exit; }

// The FAA's flight-restriction service does not let other sites' pages read it, so it is passed through here.
if ($path === '/tfr') {
  if (!$signedIn) send(401, ['error' => 'Sign in again']);
  session_write_close();
  $box = explode(',', (string) ($_GET['bbox'] ?? ''));
  if (count($box) !== 5 || array_filter(array_slice($box, 0, 4), fn($v) => !is_numeric($v) || abs((float) $v) > 180)) send(400, ['error' => 'Bad area']);
  $url = 'https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=TFR:V_TFR_LOC&outputFormat=application/json&bbox=' . implode(',', array_map('floatval', array_slice($box, 0, 4))) . ',EPSG:4326';
  $body = @file_get_contents($url, false, stream_context_create(['http' => ['timeout' => 15, 'user_agent' => 'MAVLinkHub/1.0']]));
  $o = $body === false ? null : json_decode($body, true);
  if (!is_array($o)) send(502, ['error' => 'The FAA could not be reached']);
  send(200, $o);
}

// NOAA's HRRR-Alaska wind and weather for one small area and hour. NOAA does not let other sites' pages read it, so it is
// passed through here. Every part of the address is checked, and the list of what is asked for is fixed.
if ($path === '/wx/hrrr') {
  if (!$signedIn) send(401, ['error' => 'Sign in again']);
  session_write_close();
  $date = (string) ($_GET['date'] ?? ''); $cycle = (string) ($_GET['cycle'] ?? ''); $f = (string) ($_GET['f'] ?? '');
  $box = explode(',', (string) ($_GET['box'] ?? ''));
  if (!preg_match('/^20\d{6}$/', $date) || !preg_match('/^\d{1,2}$/', $cycle) || (int) $cycle > 23 || !preg_match('/^\d{1,2}$/', $f) || (int) $f > 48
      || count($box) !== 4 || array_filter($box, fn($v) => !is_numeric($v) || abs((float) $v) > 180)) send(400, ['error' => 'Bad request']);
  [$w, $s, $e, $n] = array_map(fn($v) => round((float) $v, 2), $box);
  if ($e <= $w || $n <= $s || $e - $w > 8 || $n - $s > 4 || $s < 40 || $n > 80) send(400, ['error' => 'That area is too large or outside Alaska']);
  $want = '';
  foreach (['UGRD', 'VGRD', 'GUST', 'TMP', 'HGT', 'PRES', 'VIS', 'PRATE', 'CFRZR'] as $v) $want .= "&var_$v=on";
  foreach (['10_m_above_ground', '80_m_above_ground', '2_m_above_ground', '925_mb', '850_mb', 'surface', 'cloud_ceiling'] as $v) $want .= "&lev_$v=on";
  $url = 'https://nomads.ncep.noaa.gov/cgi-bin/filter_hrrrak_2d.pl?dir=%2Fhrrr.' . $date . '%2Falaska&file=' . sprintf('hrrr.t%02dz.wrfsfcf%02d.ak.grib2', $cycle, $f)
    . $want . "&subregion=&toplat=$n&bottomlat=$s&leftlon=$w&rightlon=$e";
  if (!is_dir("$private/wx")) mkdir("$private/wx", 0700, true);
  $kept = "$private/wx/" . hash('sha256', $url);
  $body = is_file($kept) ? file_get_contents($kept) : @file_get_contents($url, false, stream_context_create(['http' => ['timeout' => 25, 'user_agent' => 'MAVLinkHub/1.0']]));
  if (!is_string($body) || !str_starts_with($body, 'GRIB') || strlen($body) > 3000000) send(502, ['error' => 'NOAA does not have that forecast']);
  if (!is_file($kept)) { write_bytes($kept, $body); foreach (glob("$private/wx/*") ?: [] as $old) if (filemtime($old) < time() - 86400) @unlink($old); }
  header('Content-Type: application/octet-stream'); header('Cache-Control: private, max-age=3600'); echo $body; exit;
}

if ($path === '/password' && $_SERVER['REQUEST_METHOD'] === 'POST') {
  if (!$signedIn) send(401, ['error' => 'Sign in again']);
  if (($_SERVER['HTTP_X_HUB'] ?? '') !== '1') send(403, ['error' => 'Refused']);
  if (!tries('attempt', true)) send(429, ['error' => 'Too many tries. Wait a while, then try again.']);
  $o = json_decode((string) file_get_contents('php://input', false, null, 0, 4096), true);
  $current = is_string($o['current'] ?? null) ? $o['current'] : ''; $new = is_string($o['new'] ?? null) ? $o['new'] : '';
  if (!password_verify($current, $hash)) { sleep(1); send(400, ['error' => 'The current password is not right']); }
  tries('right', true);
  // short is allowed, but not the ones every guesser tries first
  if (in_array(strtolower($new), ['123456', '1234567', '12345678', '123456789', '1234567890', 'password', 'password1', 'qwerty', 'qwerty123', '111111', '000000', 'abc123', 'letmein', 'iloveyou', 'mavlink'], true)) send(400, ['error' => 'That one is too easy to guess']);
  if (strlen($new) < 6 || strlen($new) > 72 || preg_match('/[\x00-\x1f\x7f]/', $new)) send(400, ['error' => 'Use 6 to 72 characters']);
  $next = ['hash' => password_hash($new, PASSWORD_DEFAULT), 'changed' => time()];
  // A copy only the owner can open: locked with a public key whose other half never leaves their computer (cloud/password.sh).
  if (is_file("$private/reveal.pub") && function_exists('openssl_public_encrypt')
      && openssl_public_encrypt($new, $sealed, (string) file_get_contents("$private/reveal.pub"), OPENSSL_PKCS1_OAEP_PADDING)) $next['sealed'] = base64_encode($sealed);
  $f = "$private/password.json";
  if (file_put_contents("$f.tmp", json_encode($next), LOCK_EX) === false || !chmod("$f.tmp", 0600) || !rename("$f.tmp", $f)) send(500, ['error' => 'The new password could not be saved']);
  @unlink("$private/hubs.json");   // hubs logged in with the old password have to log in again
  remember_browser($next['hash']); $_SESSION['in'] = hash('sha256', $next['hash']);   // same session: a new id would be lost to requests already on their way
  send(200, ['ok' => true]);
}

if ($path === '/plans' || $path === '/plans/delete' || $path === '/plans/restore') {
  if (!$signedIn) send(401, ['error' => 'Sign in again']);
  if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    if (!isset($_GET['id'])) send(200, ['dir' => 'the cloud', 'plans' => list_plans(), 'trash' => binned()]);
    $p = read_plan((string) $_GET['id']); $p ? send(200, ['id' => $_GET['id']] + $p) : send(404, ['error' => 'That plan is no longer saved']);
  }
  if (($_SERVER['HTTP_X_HUB'] ?? '') !== '1') send(403, ['error' => 'Refused']);   // another site cannot add this header
  $raw = (string) file_get_contents('php://input', false, null, 0, 65537);
  $o = strlen($raw) <= 65536 ? json_decode($raw, true) : null;
  if (!is_array($o)) send(400, ['error' => 'That plan could not be read']);
  if ($path === '/plans') save_plan($o);
  if ($path === '/plans/restore') {
    $key = (string) ($o['key'] ?? '');
    $p = preg_match('/^[a-f0-9]{16}-\d{1,16}$/', $key) ? read_file(trash_dir() . "/$key.json") : null;
    if (!$p) send(404, ['error' => 'That copy is no longer kept']);
    $name = $p['name'];
    for ($n = 1; is_file(plan_dir() . '/' . plan_id($name) . '.json') && $n < 100; $n++) $name = preg_replace('/^(.{0,45}).*$/su', '$1', $p['name']) . ' (restored' . ($n > 1 ? " $n" : '') . ')';
    register_shutdown_function(fn() => http_response_code() === 200 && @unlink(trash_dir() . "/$key.json"));
    save_plan(['name' => $name, 'base' => 0] + $p);
  }
  $f = plan_file((string) ($o['id'] ?? ''));
  if (!$f) send(404, ['error' => 'No such plan']);
  if (($o['renamed'] ?? false) !== true) bin_plan((string) $o['id'], 'deleted');
  if (is_file($f)) unlink($f);
  send(200, ['ok' => true]);
}

if ($path !== '/' && $path !== '/login') { http_response_code(404); exit('Not found'); }
header('Cache-Control: no-store');
if ($signedIn) {   // the hub's own dashboard, showing only the planner
  setcookie(session_name(), session_id(), ['expires' => time() + KEEP_SIGNED_IN, 'path' => '/', 'secure' => $https, 'httponly' => true, 'samesite' => 'Strict']);
  $page = str_replace('<head>', '<head><script src="/cloud-page.js"></script>', (string) file_get_contents(__DIR__ . '/app.html'));
  policy($page); echo $page;
  exit;
}
?><!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MAVLink Hub cloud</title><link rel="icon" href="/assets/icon.png">
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;padding:16px}form{width:100%;max-width:320px;display:grid;gap:10px;text-align:center}
img{width:64px;margin:auto;border-radius:14px}input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #8886}button{background:#1a73e8;color:#fff;border:0;cursor:pointer}p{color:#d93025;margin:0}</style></head>
<body><form method="post" action="/login"><img src="/assets/icon.png" alt=""><h1>Flight plans</h1>
<input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus><button>Sign in</button><p><?= htmlspecialchars($message) ?></p></form></body></html>
