'use strict';
// Saved flight plans: one JSON file each in DATA_DIR/plans, so every screen on this hub sees the same list
// and they outlive browsers, restarts and updates. The file name comes from a hash of the plan's name, never
// from the text itself, so no name can reach outside the folder.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { clean, lapsOf } = require('./plan-core.js');

const MAX_PLANS = 500, MAX_WPS = 120, ID = /^[a-f0-9]{16}$/;
const idOf = (name) => crypto.createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 16);
const fail = (status, error, extra) => ({ status, body: { error, ...extra } });
const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const point = (p) => p && num(p.lat, -85, 85) && num(p.lon, -180, 180);
const route = (home, wps) => (home === null || point(home)) && Array.isArray(wps) && wps.length <= MAX_WPS && wps.every((w) => point(w) && num(w.alt, -500, 10000));
const finish = (e) => e == null || (point(e) && num(e.alt, -500, 10000));

function createPlanStore(dir) {
  const file = (id) => path.join(dir, id + '.json');
  // A saved plan, or null if there is none or the file is damaged.
  function read(id) {
    try { const p = JSON.parse(fs.readFileSync(file(id), 'utf8')); return typeof p.name === 'string' && num(p.updated, 0, 1e15) && route(p.home, p.wps) && finish(p.end) ? p : null; }   // files can arrive from a backup: check them as strictly as a save
    catch (e) { return null; }
  }
  const ids = () => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((f) => ID.test(f)); } catch (e) { return []; } };

  return {
    dir, idOf,
    list() {
      return ids().map((id) => { const p = read(id); return p && { id, name: p.name, updated: p.updated, waypoints: p.wps.length }; })
        .filter(Boolean).sort((a, b) => b.updated - a.updated);
    },
    get(id) { const p = ID.test(id) && read(id); return p ? { status: 200, body: { id, ...p } } : fail(404, 'That plan is no longer on the hub'); },
    // `base` is the `updated` stamp of the version the screen started from. Writing over any other version of the
    // same name (someone else saved it, or it is a different plan) is refused unless `overwrite` is set.
    save(o) {
      const name = typeof o?.name === 'string' ? o.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
      if (!name || name.length > 60) return fail(400, 'Give the plan a name of up to 60 characters');
      const { home, wps, rth, end } = o;
      if (!route(home, wps) || !finish(end)) return fail(400, 'That plan has a point that cannot be saved');
      if (!home && !wps.length) return fail(400, 'There is nothing to save yet');
      const id = idOf(name), old = read(id);
      if (old && o.overwrite !== true && o.base !== old.updated) return fail(409, 'A plan with that name is already saved', { updated: old.updated, name: old.name });
      if (!old && ids().length >= MAX_PLANS) return fail(409, 'The hub already holds ' + MAX_PLANS + ' plans. Delete some first.');
      const plan = { name, updated: Math.max(Date.now(), (old?.updated || 0) + 1), rth: !!rth && !end, end: end ? { lat: end.lat, lon: end.lon, alt: end.alt } : null,
        land: !!o.land, laps: o.laps === 0 ? 0 : lapsOf(o), smooth: !!o.smooth,
        home: home && { lat: home.lat, lon: home.lon }, wps: wps.map(clean) };   // only the settings each kind of item really has
      try { // written beside, then renamed, so a power cut cannot leave half a plan where a good one was
        fs.mkdirSync(dir, { recursive: true });
        const tmp = file(id) + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(plan, null, 2));
        fs.renameSync(tmp, file(id));
      } catch (e) { return fail(500, 'The hub could not write the plan: ' + e.message); }
      return { status: 200, body: { id, ...plan } };
    },
    remove(id) {
      if (!ID.test(id)) return fail(404, 'No such plan');
      try { fs.rmSync(file(id), { force: true }); } catch (e) { return fail(500, 'The hub could not delete the plan: ' + e.message); }
      return { status: 200, body: { ok: true } };
    },
  };
}
module.exports = { createPlanStore };
