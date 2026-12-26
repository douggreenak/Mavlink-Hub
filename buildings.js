'use strict';
// Building footprints for the 3D view, from OpenStreetMap through its public Overpass service. The hub asks for one map tile's worth
// at a time, keeps only the outline and height of each building, and saves it with the map tiles so it works offline afterwards.
// The service is shared and free, so requests go one at a time, spaced out. A refused one is tried once more after a pause; after
// several failures in a row (no internet, say) the hub stops asking for a while.
const fs = require('fs'), path = require('path');

const ZOOM = 14;
const tileLat = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / 2 ** ZOOM))) * 180 / Math.PI;
const tileLon = (x) => x / 2 ** ZOOM * 360 - 180;
const tileOf = (lat, lon) => { const n = 2 ** ZOOM, r = lat * Math.PI / 180; return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)]; };
// Tiles covering a box {w,s,e,n}.
function tilesFor(b) {
  const [x0, y0] = tileOf(b.n, b.w), [x1, y1] = tileOf(b.s, b.e), out = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([x, y]);
  return out;
}
const count = (b) => { const [x0, y0] = tileOf(b.n, b.w), [x1, y1] = tileOf(b.s, b.e); return (x1 - x0 + 1) * (y1 - y0 + 1); };

// Height in metres from what the map says, else a sensible guess from the kind of building.
const GUESS = { house: 5.5, detached: 5.5, residential: 6, garage: 3, garages: 3, shed: 2.8, cabin: 4, hut: 3, apartments: 11, hotel: 12, office: 10, commercial: 7, retail: 5, industrial: 8, warehouse: 8, hangar: 9, church: 12, school: 8, university: 11, hospital: 14 };
function heightOf(tags = {}) {
  const h = parseFloat(tags.height), levels = parseFloat(tags['building:levels']);
  if (h > 1 && h < 400) return /'|ft|feet/i.test(String(tags.height)) ? h * 0.3048 : h;
  if (levels > 0 && levels < 120) return levels * 3 + 1;
  return GUESS[tags.building] || 6;
}
// Overpass's answer -> [[height, lon, lat, lon, lat, ...], ...]. A building belongs to the tile its middle is in, so none is drawn twice.
function compact(answer, x, y) {
  if (!answer || !Array.isArray(answer.elements)) throw new Error('unexpected reply');
  if (answer.remark && /runtime error|timed out/i.test(answer.remark)) throw new Error('the query timed out');   // a partial answer must not be saved
  const out = [];
  for (const e of answer.elements) {
    let pts = (e.geometry || []).filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon));
    const first = pts[0], last = pts[pts.length - 1];
    if (first && pts.length > 1 && first.lat === last.lat && first.lon === last.lon) pts = pts.slice(0, -1);
    if (pts.length < 3 || pts.length > 200) continue;
    const mid = tileOf(pts.reduce((a, p) => a + p.lat, 0) / pts.length, pts.reduce((a, p) => a + p.lon, 0) / pts.length);
    if (mid[0] !== x || mid[1] !== y) continue;
    out.push([+heightOf(e.tags).toFixed(1), ...pts.flatMap((p) => [+p.lon.toFixed(6), +p.lat.toFixed(6)])]);
    if (out.length >= 6000) break;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function createBuildings({ dir, url, download, write, gapMs = 2500, backoffMs = 20000 }) {
  const enabled = url.toLowerCase() !== 'off', pending = new Map();
  let chain = Promise.resolve(), waiting = 0, failedAt = 0, fails = 0;
  const file = (x, y) => path.join(dir, String(x), String(y));
  const has = (x, y) => fs.existsSync(file(x, y));
  function get(x, y) {
    const f = file(x, y);
    if (fs.existsSync(f)) return Promise.resolve(f);
    if (!enabled) return Promise.reject(new Error('buildings are switched off'));
    let p = pending.get(f);
    if (p) return p;
    if (waiting >= 200) return Promise.reject(new Error('busy'));
    waiting++;
    p = chain.then(async () => {
      const q = `[out:json][timeout:25];way["building"](${tileLat(y + 1)},${tileLon(x)},${tileLat(y)},${tileLon(x + 1)});out tags geom qt;`;
      for (let attempt = 0; ; attempt++) {
        const wait = failedAt + backoffMs - Date.now();
        if (wait > 0) { if (fails >= 3) throw new Error('waiting after failed requests'); await sleep(wait); }
        try {
          const body = await download(url + (url.includes('?') ? '&' : '?') + 'data=' + encodeURIComponent(q));
          const data = JSON.stringify(compact(JSON.parse(body.toString('utf8')), x, y));
          fs.mkdirSync(path.dirname(f), { recursive: true });
          write(f, data);
          fails = 0; failedAt = 0;
          break;
        } catch (e) { failedAt = Date.now(); if (++fails >= 3 || attempt >= 1) throw e; }
      }
      await sleep(gapMs);
      return f;
    });
    chain = p.then(() => {}, () => {});
    pending.set(f, p);
    const done = () => { waiting--; pending.delete(f); };
    p.then(done, done);
    return p;
  }
  return { enabled, get, has };
}

module.exports = { createBuildings, compact, heightOf, tilesFor, count, tileOf, ZOOM };
