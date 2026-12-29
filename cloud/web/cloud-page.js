'use strict';
// Turns the hub's dashboard into the cloud planner: only the Plan tab, no aircraft link, and the airspace check done here in
// the browser (the hub's own airspace.js, without its disk cache). Loaded before anything else on the page.
(function () {
  window.CLOUD = true;
  window.EventSource = class { close() {} addEventListener() {} };          // there is no live telemetry to listen to

  const real = window.fetch.bind(window);
  let airspace = null;
  const service = () => airspace || (airspace = new Promise((ready, failed) => {
    const s = document.createElement('script'); s.src = '/airspace-lib.js';
    s.onload = ready; s.onerror = () => { airspace = null; failed(new Error('could not load the airspace check')); };
    document.head.appendChild(s);
  }).then(() => {
    const module = { exports: {} }, noDisk = () => { throw new Error('no disk here'); };
    const need = (name) => (name === 'path' ? { join: (...p) => p.join('/'), dirname: (p) => p } : { readFileSync: noDisk, readdirSync: noDisk, mkdirSync: noDisk, writeFileSync: noDisk, renameSync: noDisk });
    window.hubAirspace(need, module);
    return module.exports.createAirspace({ dir: '', tfrBase: '/tfr', fetchJSON: (u) => real(u, { referrerPolicy: 'no-referrer' }).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }) });
  }));
  const reply = (body) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  window.fetch = async (url, options) => {
    if (typeof url === 'string' && url.startsWith('/airspace?')) {
      const q = new URLSearchParams(url.split('?')[1]), box = { w: +q.get('w'), s: +q.get('s'), e: +q.get('e'), n: +q.get('n') };
      return reply(await (await service()).query(q.get('layers').split(',').filter((l) => l !== 'local'), box));
    }
    const r = await real(url, options);
    if (r.status === 401) location.reload();                                   // signed out: back to the password
    return r;
  };

  addEventListener('DOMContentLoaded', () => {
    // weather needs the internet, so only the cloud planner has it
    for (const src of ['/weather-core.js', '/weather.js']) { const s = document.createElement('script'); s.src = src; s.async = false; document.body.appendChild(s); }
    const $ = (id) => document.getElementById(id), style = document.createElement('style');
    style.textContent = '#nav,#chips,#bars,#conn,#fileWarn,#planhere,#cloudcard,#planoffline{display:none!important}header form{margin-left:8px}#pwopen{cursor:pointer}#pwbox{border:1px solid var(--out);border-radius:12px;background:Canvas;color:CanvasText;width:min(320px,90vw)}#pwbox form{margin:0;display:grid;gap:10px}#pwbox input{display:block;width:100%;box-sizing:border-box;font:inherit;padding:8px}#pwbox p{margin:0;color:#d93025}';
    document.head.appendChild(style);
    document.title = 'Flight plans · MAVLink Hub';
    // the units switch sits with the dashboard's own chips, which the planner hides; this one stands in for it
    const units = document.createElement('button'), say = () => (units.textContent = $('units').textContent);
    units.className = 'chip'; units.style.cursor = 'pointer'; units.style.marginLeft = 'auto';
    units.onclick = () => { $('units').click(); say(); };
    let chosen = null; try { chosen = localStorage.getItem('cfg'); } catch (e) {}
    if (!chosen) $('units').click(); // this planner starts in feet and miles per hour
    say(); document.querySelector('header').append(units);
    document.querySelector('h1').lastChild.textContent = 'Flight plans';
    $('plansave').textContent = 'Save';
    $('plannedfor').textContent = 'Saved plans are kept in the cloud. On a hub, download them from the Plan tab, then export the mission for INAV.';
    const out = document.createElement('form');
    out.method = 'post'; out.action = '/logout'; out.innerHTML = '<button class="chip" style="cursor:pointer">Sign out</button>';
    const open = document.createElement('button'), box = document.createElement('dialog');
    open.id = 'pwopen'; open.className = 'chip'; open.textContent = 'Change password';
    box.id = 'pwbox';
    box.innerHTML = '<form><h2>Change password</h2>' +
      '<label>Current password<input type="password" name="current" autocomplete="current-password" required></label>' +
      '<label>New password (6 or more characters)<input type="password" name="next" autocomplete="new-password" minlength="6" maxlength="72" required></label>' +
      '<label>New password again<input type="password" name="again" autocomplete="new-password" required></label>' +
      '<p role="alert"></p><div><button class="chip on">Save</button> <button type="button" class="chip">Cancel</button></div></form>';
    document.querySelector('header').append(open, out);
    document.body.appendChild(box);
    const form = box.querySelector('form'), message = box.querySelector('p');
    open.onclick = () => { form.reset(); message.textContent = ''; box.showModal(); };
    box.querySelector('[type=button]').onclick = () => box.close();
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (form.next.value !== form.again.value) { message.textContent = 'The new passwords do not match'; return; }
      const r = await window.fetch('/password', { method: 'POST', headers: { 'X-Hub': '1' }, body: JSON.stringify({ current: form.current.value, new: form.next.value }) })
        .then((x) => x.json()).catch(() => ({ error: 'Could not reach the cloud' }));
      if (r.error) { message.textContent = r.error; return; }
      box.close(); alert('Password changed. Other browsers have been signed out.');
    };
    document.querySelector('[data-v=plan]').click();
  });
})();
