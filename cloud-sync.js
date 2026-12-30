'use strict';
// The hub's side of cloud flight plans (the site in cloud/): what is there, and copying a plan onto this hub so it works with
// no internet. The hub only reads from the cloud. "Log in" sends the browser to the site, where the password is typed; the
// site sends it back with a one-time code, which the hub swaps for its own key. That is kept in
// DATA_DIR/cloud.json (not part of backups). CLOUD_URL points elsewhere, or "off".
const crypto = require('crypto'), fs = require('fs'), path = require('path'), http = require('http'), https = require('https');
const { writeSafely } = require('./plan-store.js');

const DEFAULT_URL = 'https://mavlink.webservices.apexengineeringak.com';

// Ask for a small JSON answer (GET, or POST when there is a body). No redirects: the key must only ever go to the address
// it was meant for.
function askJSON(url, key, body, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const send = body === undefined ? null : JSON.stringify(body);
    const headers = { 'User-Agent': 'MAVLinkHub/1.0', ...(key ? { 'X-Hub-Key': key } : {}), ...(send ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(send) } : {}) };
    const req = (url.startsWith('https:') ? https : http).request(url, { method: send ? 'POST' : 'GET', headers, timeout }, (res) => {
      let text = '', size = 0;
      res.setEncoding('utf8');
      res.on('data', (c) => { size += c.length; if (size > 2e6) return req.destroy(new Error('the answer was too large')); text += c; });
      res.on('end', () => {
        let v; try { v = JSON.parse(text); } catch (e) { return reject(new Error('the cloud sent something unexpected (HTTP ' + res.statusCode + ')')); }
        if (res.statusCode !== 200) return reject(new Error(typeof v?.error === 'string' ? v.error.slice(0, 200) : 'HTTP ' + res.statusCode));
        resolve(v);
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('no answer')));
    req.on('error', reject);
    req.end(send || undefined);
  });
}
const getJSON = (url, key) => askJSON(url, key);
const postJSON = (url, body) => askJSON(url, '', body);

function createCloud({ dataDir, plans, url = process.env.CLOUD_URL || DEFAULT_URL, envKey = process.env.CLOUD_KEY || '', get = getJSON, post = postJSON, now = Date.now }) {
  const file = path.join(dataDir, 'cloud.json'), enabled = url.toLowerCase() !== 'off', base = url.replace(/\/+$/, '');
  let saved = {}; try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { /* not connected yet */ }
  // got: for each downloaded plan, the cloud's version stamp and this hub's, so later changes on either side can be told apart
  const state = { key: typeof saved.key === 'string' ? saved.key : '', got: saved.got || {}, list: Array.isArray(saved.list) ? saved.list : [], checked: saved.checked || 0 };
  let error = '', inflight = null;
  const keep = () => { try { fs.mkdirSync(dataDir, { recursive: true }); writeSafely(file, JSON.stringify(state)); fs.chmodSync(file, 0o600); } catch (e) { /* kept while running */ } };
  const key = () => state.key || envKey;

  // new: not on this hub. saved: the same as the cloud. update: the cloud has a newer one.
  // differs: this hub has its own version under that name, which a download would replace.
  function statusOf(p) {
    const id = plans.idOf(p.name.trim()), local = plans.get(id);   // a hub files plans by name
    if (local.status !== 200) return 'new';
    const had = state.got[id];
    if (!had || had.local !== local.body.updated) return 'differs';
    return had.cloud === p.updated ? 'saved' : 'update';
  }
  const view = () => ({ enabled, url: enabled ? base : '', connected: !!key(), checked: state.checked, error,
    plans: key() ? state.list.map((p) => ({ ...p, status: statusOf(p) })) : [] });

  // Ask the cloud again. Without internet the last list stays, with the reason.
  function refresh() {
    if (!enabled || !key()) return Promise.resolve(view());
    return inflight || (inflight = get(base + '/hub/plans', key()).then((r) => {
      if (!Array.isArray(r.plans)) throw new Error('the cloud sent something unexpected');
      state.list = r.plans.filter((p) => p && /^[a-f0-9]{16}$/.test(p.id) && typeof p.name === 'string' && Number.isFinite(p.updated))
        .slice(0, 500).map((p) => ({ id: p.id, name: p.name.slice(0, 60), updated: p.updated, waypoints: +p.waypoints || 0 }));
      state.checked = now(); error = ''; keep();
    }).catch((e) => { error = 'Could not check the cloud: ' + e.message + (/did not accept/.test(e.message) ? '. Log in again.' : ''); }).then(() => { inflight = null; return view(); }));
  }

  // Copy one plan onto the hub. Returns {status, body} like the plan store.
  async function download(id, overwrite) {
    if (!enabled || !key()) return { status: 409, body: { error: 'This hub is not connected to the cloud' } };
    if (!/^[a-f0-9]{16}$/.test(id)) return { status: 404, body: { error: 'No such plan' } };
    let p; try { p = await get(base + '/hub/plan?id=' + id, key()); } catch (e) { return { status: 502, body: { error: 'Could not download it: ' + e.message } }; }
    if (typeof p.name !== 'string') return { status: 502, body: { error: 'Could not download it: the cloud sent something unexpected' } };
    const status = statusOf(p);
    if (status === 'differs' && overwrite !== true) return { status: 409, body: { error: 'This hub has its own version of that plan', differs: true } };
    const r = plans.save({ name: p.name, home: p.home, wps: p.wps, end: p.end, rth: p.rth, land: p.land, laps: p.laps, smooth: p.smooth, overwrite: true }); // checked as strictly as any save
    if (r.status === 200) { state.got[r.body.id] = { cloud: p.updated, local: r.body.updated }; keep(); }
    return r;
  }

  // Logging in. `start` gives the address of the site's password page; the site sends the browser back to `returnTo` with a
  // code, and `finish` swaps it for this hub's key. The secret behind `challenge` never leaves the hub until then.
  const waiting = new Map();
  function start(returnTo) {
    if (!enabled) return null;
    for (const [k, w] of waiting) if (w.until < now() || waiting.size > 20) waiting.delete(k);
    const id = crypto.randomBytes(16).toString('hex'), verifier = crypto.randomBytes(32).toString('hex');
    waiting.set(id, { verifier, until: now() + 15 * 60000 });
    const challenge = crypto.createHash('sha256').update(verifier).digest('hex');
    return base + '/link?' + new URLSearchParams({ return: returnTo, state: id, challenge });
  }
  async function finish(id, code) {
    const w = waiting.get(id); waiting.delete(id);
    if (!w || w.until < now()) return { error: 'That log in has expired. Press Log in again.' };
    let r; try { r = await post(base + '/hub/token', { code: String(code), verifier: w.verifier }); } catch (e) { return { error: 'Could not log in: ' + e.message }; }
    if (typeof r.key !== 'string' || !/^[\x21-\x7e]{16,128}$/.test(r.key)) return { error: 'Could not log in: the cloud sent something unexpected' };
    state.key = r.key; state.list = []; state.checked = 0; error = ''; keep();
    await refresh();
    return { ok: true };
  }
  function logout() { state.key = ''; state.list = []; state.checked = 0; error = ''; keep(); }

  return { view, refresh, download, start, finish, logout };
}

module.exports = { createCloud, getJSON, DEFAULT_URL };
