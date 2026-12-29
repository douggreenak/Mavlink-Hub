'use strict';
// Turns the hub's dashboard into the cloud planner: only the Plan tab, no aircraft link, and the airspace check done here in
// the browser (the hub's own airspace.js, without its disk cache). Loaded before anything else on the page.
(function () {
  window.CLOUD = true;
  window.EventSource = class { close() {} addEventListener() {} };          // there is no live telemetry to listen to

  const real = window.fetch.bind(window);
  let airspace = null;
  const service = () => airspace || (airspace = real('/airspace.js').then((r) => r.text()).then((code) => {
    const module = { exports: {} }, noDisk = () => { throw new Error('no disk here'); };
    const need = (name) => (name === 'path' ? { join: (...p) => p.join('/'), dirname: (p) => p } : { readFileSync: noDisk, readdirSync: noDisk, mkdirSync: noDisk, writeFileSync: noDisk, renameSync: noDisk });
    new Function('require', 'module', code)(need, module);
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
    const $ = (id) => document.getElementById(id), style = document.createElement('style');
    style.textContent = '#nav,#chips,#bars,#conn,#fileWarn,#planhere,#cloudcard{display:none!important}header form{margin-left:auto}';
    document.head.appendChild(style);
    document.title = 'Flight plans · MAVLink Hub';
    document.querySelector('h1').lastChild.textContent = 'Flight plans';
    $('plansave').textContent = 'Save';
    $('plannedfor').textContent = 'Saved plans are kept in the cloud. On a hub, download them from the Plan tab, then export the mission for INAV.';
    const out = document.createElement('form');
    out.method = 'post'; out.action = '/logout'; out.innerHTML = '<button class="chip" style="cursor:pointer">Sign out</button>';
    document.querySelector('header').appendChild(out);
    document.querySelector('[data-v=plan]').click();
  });
})();
