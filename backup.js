'use strict';
// Backup and restore of everything the hub has saved, as one plain .tar file, so a hub can be moved to another computer.
//
// Inside: saved map and terrain tiles, saved airspace and your own GeoJSON files, saved flight plans and the shared
// settings. Left out on purpose: hub.env (it configures the program itself, including where updates come from, so an
// uploaded file must never be able to set it), logs, browser profiles and downloaded updates.
//
// Both directions stream, one file at a time and without blocking, so telemetry keeps flowing while a large backup runs.
// Restoring unpacks into a staging folder first: an upload that is damaged or cut short changes nothing.
const fs = require('fs'), path = require('path');
const fsp = fs.promises;

const BLOCK = 512, MAX_FILE = 64 * 1024 * 1024;
// Every path a backup may hold. Anything else in an uploaded file is ignored, so nothing can be written outside these.
const KINDS = [
  ['maps', /^cache\/tiles\/(street|sat|terrain|buildings)\/\d{1,2}\/\d{1,7}\/\d{1,7}$/],
  ['airspace', /^airspace\/cache\/(controlled|special|tfr|uasfm|sites)\/-?\d+_-?\d+(_\d)?\.json$/],
  ['airspace', /^airspace\/(?!\.)[^/\\:*?"<>|\u0000-\u001f]{1,150}\.(geo)?json$/i],
  ['plans', /^plans\/[a-f0-9]{16}\.json$/],
  ['settings', /^settings\.json$/],
];
const kindOf = (name) => KINDS.find(([, re]) => re.test(name))?.[0] || null;

// ---------- tar ----------
function header(name, size, mtime, type = '0') {
  const h = Buffer.alloc(BLOCK);
  const oct = (v, at, len) => h.write(Math.max(0, Math.floor(v)).toString(8).padStart(len - 1, '0') + '\0', at, len, 'ascii');
  h.write(name, 0, 100, 'utf8'); oct(0o644, 100, 8); oct(0, 108, 8); oct(0, 116, 8); oct(size, 124, 12); oct(mtime / 1000, 136, 12);
  h.write('        ', 148, 8, 'ascii'); h.write(type, 156, 1, 'ascii'); h.write('ustar\x0000', 257, 8, 'ascii');
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}
const pad = (n) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);
function entry(name, data, mtime = Date.now()) {
  const out = [];
  if (Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name)) { // long or non-English names travel in a PAX record
    const body = ' path=' + name + '\n'; let len = Buffer.byteLength(body);
    len += String(len + String(len).length).length;
    const rec = Buffer.from(len + body);
    out.push(header('pax', rec.length, mtime, 'x'), rec, pad(rec.length));
  }
  out.push(header(name.slice(0, 100), data.length, mtime), data, pad(data.length));
  return Buffer.concat(out);
}

// Reads exact byte counts from a stream of chunks.
function reader(stream) {
  const it = stream[Symbol.asyncIterator](), queue = [];
  let have = 0;
  async function take(n, keep) {
    const got = [];
    while (n > 0) {
      if (!queue.length) { const r = await it.next(); if (r.done) throw new Error('The backup file is incomplete'); queue.push(r.value); have += r.value.length; }
      const c = queue[0], k = Math.min(n, c.length);
      if (keep) got.push(c.subarray(0, k));
      if (k === c.length) queue.shift(); else queue[0] = c.subarray(k);
      n -= k; have -= k;
    }
    return keep ? Buffer.concat(got) : null;
  }
  return { read: (n) => take(n, true), skip: (n) => take(n, false), drain: async () => { queue.length = 0; while (!(await it.next()).done) { /* discard */ } } };
}
const field = (h, at, len) => { const s = h.subarray(at, at + len), i = s.indexOf(0); return s.subarray(0, i < 0 ? len : i).toString('utf8'); };

// ---------- what is on disk ----------
async function walk(root, rel, out) {
  let list; try { list = await fsp.readdir(path.join(root, rel), { withFileTypes: true }); } catch (e) { return out; }
  for (const d of list) {
    const r = rel ? rel + '/' + d.name : d.name;
    if (d.isDirectory()) await walk(root, r, out);
    else if (d.isFile() && kindOf(r)) out.push(r);
  }
  return out;
}
async function listFiles(dataDir) {
  const out = [];
  for (const top of ['plans', 'airspace', 'cache/tiles']) await walk(dataDir, top, out);
  if (await fsp.stat(path.join(dataDir, 'settings.json')).then((s) => s.isFile(), () => false)) out.push('settings.json');
  return out;
}

function createBackup({ dataDir, version }) {
  let importing = false;
  const staging = path.join(dataDir, 'import-tmp');
  fs.rmSync(staging, { recursive: true, force: true });   // left behind if the hub was stopped mid-restore

  // How much a backup would hold, by kind.
  async function info() {
    const parts = { maps: { files: 0, bytes: 0 }, airspace: { files: 0, bytes: 0 }, plans: { files: 0, bytes: 0 }, settings: { files: 0, bytes: 0 } };
    for (const rel of await listFiles(dataDir)) {
      const st = await fsp.stat(path.join(dataDir, rel)).catch(() => null);
      if (st) { const p = parts[kindOf(rel)]; p.files++; p.bytes += st.size; }
    }
    return { parts, bytes: Object.values(parts).reduce((a, p) => a + p.bytes, 0), files: Object.values(parts).reduce((a, p) => a + p.files, 0) };
  }

  // The backup itself, a chunk at a time.
  async function* chunks() {
    yield entry('manifest.json', Buffer.from(JSON.stringify({ app: 'mavlink-hub', format: 1, version, created: new Date().toISOString() })));
    let files = 0;
    for (const rel of await listFiles(dataDir)) {
      const file = path.join(dataDir, rel);
      let data, st;
      try { st = await fsp.stat(file); if (st.size > MAX_FILE) continue; data = await fsp.readFile(file); } catch (e) { continue; } // deleted since it was listed
      files++; yield entry(rel, data, st.mtimeMs);
    }
    yield entry('end.json', Buffer.from(JSON.stringify({ files })));
    yield Buffer.alloc(BLOCK * 2);
  }

  async function unpack(r) {
    const staged = [];
    let skipped = 0, longName = null, first = true, complete = false;
    const made = new Set();
    for (;;) {
      const h = await r.read(BLOCK);
      if (h.every((b) => b === 0)) break;
      const sum = parseInt(field(h, 148, 8).trim(), 8);
      let real = 256; for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) real += h[i];
      const size = parseInt(field(h, 124, 12).trim() || '0', 8), type = String.fromCharCode(h[156] || 48);
      if (sum !== real || !Number.isInteger(size) || size < 0) throw new Error(first ? 'That is not a MAVLink Hub backup' : 'The backup file is damaged');
      const padded = size + pad(size).length;
      if ((type === 'x' || type === 'L') && size < 65536) { // the real name of the next entry
        const body = (await r.read(padded)).subarray(0, size).toString('utf8');
        longName = type === 'L' ? body.replace(/\0+$/, '') : /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body)?.[1] ?? null;
        continue;
      }
      const name = longName ?? (field(h, 345, 155) ? field(h, 345, 155) + '/' : '') + field(h, 0, 100);
      longName = null;
      if (first) {
        let m; try { m = name === 'manifest.json' && size < 65536 && JSON.parse((await r.read(padded)).subarray(0, size)); } catch (e) { m = null; }
        if (!m || m.app !== 'mavlink-hub') throw new Error('That is not a MAVLink Hub backup');
        if (m.format !== 1) throw new Error('This backup was made by a newer MAVLink Hub. Update this hub first.');
        first = false; continue;
      }
      if (name === 'end.json') { await r.skip(padded); complete = true; continue; }
      if (type !== '0' || !kindOf(name) || size > MAX_FILE) { await r.skip(padded); if (type !== '5') skipped++; continue; }
      const data = (await r.read(padded)).subarray(0, size), file = path.join(staging, name), dir = path.dirname(file);
      if (!made.has(dir)) { await fsp.mkdir(dir, { recursive: true }); made.add(dir); }
      const mtime = parseInt(field(h, 136, 12).trim() || '0', 8) * 1000;
      await fsp.writeFile(file, data);
      staged.push({ name, mtime });
    }
    if (!complete) throw new Error('The backup file is incomplete');
    return { staged, skipped };
  }

  // Move the unpacked files into place. Nothing is deleted: a restore adds to what the hub has. Where both hold the same
  // item, the newer one wins; settings come from the backup.
  async function commit(staged) {
    const added = { maps: 0, airspace: 0, plans: 0, settings: 0 };
    let kept = 0, settings = null;
    const made = new Set();
    for (const { name, mtime } of staged) {
      const from = path.join(staging, name), to = path.join(dataDir, name), kind = kindOf(name);
      if (kind === 'settings') { try { settings = JSON.parse(await fsp.readFile(from, 'utf8')); added.settings = 1; } catch (e) { /* damaged: keep ours */ } continue; }
      const old = await fsp.stat(to).catch(() => null);
      if (kind === 'plans') {
        const read = async (f) => { try { const p = JSON.parse(await fsp.readFile(f, 'utf8')); return typeof p.name === 'string' && Array.isArray(p.wps) ? p : null; } catch (e) { return null; } };
        const mine = await read(from), theirs = old && await read(to);
        if (!mine || (theirs && theirs.updated >= mine.updated)) { kept++; continue; }
        if (theirs) { // the version being replaced can still be brought back from the planner
          const trash = path.join(dataDir, 'plans', 'trash'), id = path.basename(name, '.json');
          await fsp.mkdir(trash, { recursive: true });
          await fsp.writeFile(path.join(trash, `${id}-${Math.floor(theirs.updated) || 0}.json`), JSON.stringify({ ...theirs, binned: Date.now(), why: 'replaced' }));
        }
      } else if (old && Math.floor(old.mtimeMs / 1000) >= mtime / 1000) { kept++; continue; }
      const dir = path.dirname(to);
      if (!made.has(dir)) { await fsp.mkdir(dir, { recursive: true }); made.add(dir); }
      await fsp.rename(from, to);
      if (kind !== 'plans') await fsp.utimes(to, new Date(), new Date(mtime || Date.now())).catch(() => {});
      added[kind]++;
    }
    return { added, kept, settings };
  }

  // `stream` is the uploaded file. Resolves with what was added; rejects with a plain message and nothing changed.
  async function restore(stream) {
    if (importing) throw new Error('A restore is already running');
    importing = true;
    const r = reader(stream);
    try {
      await fsp.rm(staging, { recursive: true, force: true });
      await fsp.mkdir(staging, { recursive: true });
      const { staged, skipped } = await unpack(r);
      await r.drain();
      return { ...(await commit(staged)), skipped };
    } catch (e) {
      await r.drain().catch(() => {});   // read the rest of the upload, so the browser gets the answer instead of a dropped connection
      if (e.code === 'ENOSPC') throw new Error('There is not enough disk space on the hub computer');
      throw e;
    } finally {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
      importing = false;
    }
  }
  return { info, chunks, restore, busy: () => importing };
}

module.exports = { createBackup, kindOf, entry };
