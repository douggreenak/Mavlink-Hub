'use strict';
// Weather for the cloud planner: pick a day and an hour, and the route is flown in the forecast for it. The wind comes from
// NOAA's 3 km HRRR-Alaska model where that reaches (through this site, which NOAA does not let pages read directly), and
// otherwise from the best model Open-Meteo has for the place. The sums are in weather-core.js. Loaded by cloud-page.js,
// after the planner; the hub has neither file.
(function () {
const W = window.WeatherCore, P = window.planApi, $ = (id) => document.getElementById(id);
if (!W || !P) return;
const H = 3600000, esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const spd = (ms) => Math.round(CV.spd(ms)), windText = (from, speed, gust) => `${String(Math.round(from) % 360).padStart(3, '0')}° at ${spd(speed)}${gust ? `, gusting ${spd(gust)}` : ''} ${UN.spd()}`;
const temp = (c) => (c == null ? '–' : imp() ? Math.round(c * 9 / 5 + 32) + ' °F' : Math.round(c) + ' °C');
const HOURLY = 'temperature_2m,relative_humidity_2m,precipitation,precipitation_probability,weather_code,visibility,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m,surface_pressure,is_day';
const LEVELS = ['10m', '80m', '120m', '180m', '925hPa', '850hPa'].flatMap((l) => ['wind_speed_' + l, 'wind_direction_' + l])
  .concat('geopotential_height_925hPa', 'geopotential_height_850hPa', 'wind_gusts_10m', 'temperature_2m', 'surface_pressure', 'visibility', 'precipitation').join(',');

let when = null;           // the hour being planned for (ms, UTC); null = no forecast in use
let point = null;          // Open-Meteo's hourly forecast at the launch point, with .at (where) and .got (when)
let field = null;          // the wind field for `when`, with .box, .time, .label
let nws = null;            // the National Weather Service's second opinion for `when`
let busy = '', failed = '', asked = 0, date = '';

const json = async (url) => { const r = await fetch(url, { referrerPolicy: 'no-referrer' }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };

// ---- Fetching ----
const near = (a, b) => a && b && Math.abs(a.lat - b.lat) < 0.03 && Math.abs(a.lon - b.lon) < 0.06;
async function getPoint(home) {
  if (point && near(point.at, home) && Date.now() - point.got < H) return point;
  const o = await json(`https://api.open-meteo.com/v1/forecast?latitude=${home.lat.toFixed(3)}&longitude=${home.lon.toFixed(3)}&hourly=${HOURLY}&wind_speed_unit=ms&timezone=auto&forecast_days=16`);
  const h = o.hourly, offset = o.utc_offset_seconds * 1000;
  const hours = h.time.map((t, i) => ({ local: t, time: Date.parse(t + 'Z') - offset, temp: h.temperature_2m[i], humidity: h.relative_humidity_2m[i],
    rain: h.precipitation[i], rainChance: h.precipitation_probability[i], code: h.weather_code[i], vis: h.visibility[i], cloud: h.cloud_cover[i],
    wind: h.wind_speed_10m[i], from: h.wind_direction_10m[i], gust: h.wind_gusts_10m[i], pressure: h.surface_pressure[i] == null ? null : h.surface_pressure[i] * 100, day: h.is_day[i] === 1 }))
    .filter((x) => x.wind != null && x.temp != null);
  return (point = { at: { lat: home.lat, lon: home.lon }, got: Date.now(), zone: o.timezone_abbreviation, hours });
}

// The area to fetch wind for: the route and launch point, with room round them for the arrows on the map.
function routeBox() {
  const pts = [P.plan.home, ...P.plan.wps, P.plan.end, ...P.result().route.path.map((l) => l.b)].filter(Boolean);
  const lats = pts.map((p) => p.lat), lons = pts.map((p) => p.lon), step = (v, up) => (up ? Math.ceil : Math.floor)(v * 20) / 20;
  return { w: step(Math.min(...lons) - 0.25, false), s: step(Math.min(...lats) - 0.12, false), e: step(Math.max(...lons) + 0.25, true), n: step(Math.max(...lats) + 0.12, true) };
}
const inside = (box) => [P.plan.home, ...P.plan.wps, P.plan.end].filter(Boolean).every((p) => p.lat >= box.s && p.lat <= box.n && p.lon >= box.w && p.lon <= box.e);

async function hrrr(box, time) {
  for (const run of W.hrrrRuns(time)) {
    const r = await fetch(`/wx/hrrr?date=${run.date}&cycle=${run.cycle}&f=${run.f}&box=${box.w},${box.s},${box.e},${box.n}`);
    if (!r.ok) continue;                        // that run is not out yet: try the one before it
    const file = W.readGrib(new Uint8Array(await r.arrayBuffer())), f = W.hrrrField(file, P.groundAt);
    if (!f.covers(P.plan.home.lat, P.plan.home.lon)) return null;
    return Object.assign(f, { label: `NOAA HRRR-Alaska 3 km model, run of ${String(run.cycle).padStart(2, '0')}:00 UTC, ${run.f} h ahead`, fine: true });
  }
  return null;
}
async function lattice(box, time) {
  const nx = 8, ny = 8, lats = [], lons = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { lats.push((box.s + (box.n - box.s) * j / (ny - 1)).toFixed(3)); lons.push((box.w + (box.e - box.w) * i / (nx - 1)).toFixed(3)); }
  const t = new Date(time).toISOString().slice(0, 16);
  const o = await json(`https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}&hourly=${LEVELS}&wind_speed_unit=ms&timezone=GMT&start_hour=${t}&end_hour=${t}`);
  const f = W.latticeField([].concat(o), box, nx, ny, 0, P.groundAt);
  if (!f.at(P.plan.home.lat, P.plan.home.lon, 80)) throw new Error('no wind for that hour');
  return Object.assign(f, { label: 'Open-Meteo best available model for this place (coarser than HRRR)', fine: false });
}

async function secondOpinion(home, time) {
  try {
    const p = (await json(`https://api.weather.gov/points/${home.lat.toFixed(4)},${home.lon.toFixed(4)}`)).properties;
    const [grid, alerts] = await Promise.all([json(p.forecastGridData), json(`https://api.weather.gov/alerts/active?point=${home.lat.toFixed(4)},${home.lon.toFixed(4)}`)]);
    const at = (name) => W.nwsAt(grid.properties[name], time), kmh = (v) => (v == null ? null : v / 3.6);
    return { wind: kmh(at('windSpeed')), gust: kmh(at('windGust')), from: at('windDirection'),
      alerts: (alerts.features || []).map((f) => f.properties).filter((a) => Date.parse(a.ends || a.expires) > time).map((a) => a.event) };
  } catch (e) { return null; } // outside the United States, or the service is down
}

async function load() {
  const home = P.plan.home && { ...P.plan.home }, mine = ++asked;
  if (!home) { draw(); return; }
  busy = 'Getting the forecast…'; failed = ''; draw();
  try {
    await getPoint(home);
    if (mine !== asked) return;
    if (when != null) {
      const box = routeBox();
      let f = null;
      if (W.inAlaska(home.lat, home.lon)) { try { f = await hrrr(box, when); } catch (e) { console.warn('HRRR', e); } }
      f = f || await lattice(box, when);
      if (mine !== asked) return;
      field = Object.assign(f, { box, time: when });
      nws = await secondOpinion(home, when);
      if (mine !== asked) return;
    }
  } catch (e) { if (mine !== asked) return; failed = 'The forecast could not be loaded (' + e.message + ').'; field = null; }
  busy = ''; publish(); draw();
}

// ---- What the planner is told ----
// Height above the ground of a point `alt` above the launch point.
function above(lat, lon, alt) {
  const g0 = P.plan.home && P.groundAt(P.plan.home.lat, P.plan.home.lon), g = P.groundAt(lat, lon);
  return g0 == null || g == null ? alt : g0 + alt - g;
}
const chosen = () => point?.hours.find((h) => h.time === when) || null;
// The hour as it will be judged: the point forecast, made worse by anything the 3 km model or the route shows.
function judged(h, result) {
  const air = field?.air(P.plan.home.lat, P.plan.home.lon), legs = result?.legs || [];
  const least = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));
  return { ...h, wind: Math.max(h.wind, ...legs.map((l) => l.blow || 0)), gust: Math.max(h.gust || 0, ...legs.map((l) => l.gust || 0)),
    vis: least(h.vis, air?.vis), ceiling: air?.ceiling, rain: Math.max(h.rain || 0, air?.rain || 0), code: air?.freezingRain ? 66 : h.code };
}

function publish() {
  const h = chosen(), home = P.plan.home;
  if (when == null || !home) window.planWeather.active = null;
  else {
    const ready = h && field && field.time === when;
    const air = ready ? field.air(home.lat, home.lon) : null;
    window.planWeather.active = {
      wind: ready ? { at: (lat, lon, alt) => field.at(lat, lon, above(lat, lon, alt)) || field.at(home.lat, home.lon, alt) || { from: h.from, speed: h.wind, gust: h.gust } } : null,
      sigma: ready ? W.densityRatio(air.pressure ?? h.pressure, air.temp ?? h.temp) : 1,
      derate: ready ? W.coldFactor(air.temp ?? h.temp) : 1,
      label: ready ? `Forecast for ${stamp(h)}: ${field.label}` : 'No forecast loaded',
      checks: (add, result) => checks(add, result, ready ? h : null),
    };
  }
  P.refresh(); arrows();
}
const stamp = (h) => `${new Date(h.local.slice(0, 10) + 'T12:00Z').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })} ${h.local.slice(11)} ${point.zone}`;

let again = null;
function checks(add, result, h) {
  // the route or launch point has moved out of what was fetched
  if (field && !busy && (!inside(field.box) || !near(point?.at, P.plan.home)) && !again) again = setTimeout(() => { again = null; load(); }, 1500);
  if (!h) return add(failed ? 'hit' : 'low', failed ? failed + ' The wind is NOT included in these figures.' : 'The forecast is still loading: the wind is not in these figures yet.');
  const now = judged(h, result), a = W.assess(now);
  if (a.level !== 'go') add(a.level === 'no' ? 'hit' : 'low', `Weather at ${h.local.slice(11)}: ${a.why.join(', ')} (${windText(h.from, now.wind, now.gust)} at its worst along the route, ${temp(h.temp)})`);
  const after = point.hours.find((x) => x.time === when + H), later = after && W.assess(after);
  if (later && later.level === 'no' && a.level !== 'no') add('low', `It turns bad in the hour after: ${later.why.join(', ')}. Be down before then.`);
  if (nws?.wind != null && Math.abs(nws.wind - h.wind) > 4) add('low', `The forecasts disagree: the National Weather Service says ${windText(nws.from, nws.wind, nws.gust)} at launch, the model ${windText(h.from, h.wind)}. Plan for the stronger.`);
  if (nws?.gust > 12) add('hit', `The National Weather Service expects gusts of ${spd(nws.gust)} ${UN.spd()}`);
  for (const event of nws?.alerts || []) add('low', 'National Weather Service alert: ' + event);
  if (!field.fine) add('note', 'This wind is from a coarse model: hills and inlets can change it a lot.');
  if (when - Date.now() > 48 * H) add('note', 'More than two days ahead, a forecast is only a rough guide. Look again the day before and the morning of the flight.');
  add('note', 'A forecast is not an observation: check the wind where you stand, and current airport reports, before launching.');
}

// ---- The panel ----
const card = document.createElement('div'); card.className = 'card small'; card.id = 'wxcard';
card.innerHTML = '<h2>Weather for the flight</h2><div id="wxbody"></div>';
$('planchecks').closest('.card').before(card);
const style = document.createElement('style');
style.textContent = '#wxhours{display:grid;grid-template-columns:repeat(6,1fr);gap:4px;margin:8px 0}#wxhours button{font:inherit;font-size:12px;line-height:1.3;padding:5px 0;border:2px solid transparent;border-radius:8px;cursor:pointer;color:#111}#wxhours button small{display:block}#wxhours .go{background:#c7ecd0}#wxhours .caution{background:#fde6b0}#wxhours .no{background:#f6c1bc}#wxhours button.on{border-color:#1a73e8;font-weight:700}#wxhours button:disabled{opacity:.35;cursor:default}#wxbody p{margin:6px 0}body.wxon label:has(#planwdir),body.wxon label:has(#planwspd){display:none}#wxwind{position:absolute;pointer-events:none}';
document.head.appendChild(style);

function dates() {
  const all = [...new Set(point.hours.filter((h) => h.time > Date.now() - H).map((h) => h.local.slice(0, 10)))];
  return all.map((d, i) => `<option value="${d}"${d === date ? ' selected' : ''}>${new Date(d + 'T12:00Z').toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' })}${i > 1 ? ' (outlook)' : ''}</option>`).join('');
}
let shown = '';
function draw() {
  document.body.classList.toggle('wxon', when != null);
  let html;
  if (!P.plan.home) html = '<p class="mute">Set the launch point first, then pick the day you will fly.</p>';
  else if (!point) html = `<p>${esc(failed || busy || 'Pick the day you will fly and the route is checked against its weather.')}</p>${busy ? '' : '<button class="chip" id="wxstart">Get the forecast</button>'}`;
  else {
    if (!date) date = (chosen() || point.hours.find((h) => h.time > Date.now() - H))?.local.slice(0, 10) || '';
    const hours = point.hours.filter((h) => h.local.startsWith(date)), h = chosen();
    html = `<label>Day of the flight <select id="wxdate" class="plansel">${dates()}</select></label><div id="wxhours">` +
      hours.map((x) => { const a = W.assess(x), past = x.time < Date.now() - H; return `<button type="button" data-t="${x.time}" class="${a.level}${x.time === when ? ' on' : ''}" aria-pressed="${x.time === when}"${past ? ' disabled' : ''} title="${esc(a.why.join(', ') || 'Good to fly')}">${x.local.slice(11, 13)}h<small>${x.day ? '' : '☾ '}${spd(x.wind)}|${spd(x.gust || x.wind)}</small></button>`; }).join('') +
      `</div><p class="mute">Each hour: wind and gusts in ${UN.spd()} at launch. Green good, amber take care, red do not fly.</p>`;
    if (h) {
      const a = W.assess(judged(h, P.result()));
      html += `<p><b>${esc(stamp(h))}: ${a.level === 'go' ? 'good to fly' : a.level === 'caution' ? 'take care' : 'do not fly'}</b>${a.why.length ? ' (' + esc(a.why.join(', ')) + ')' : ''}</p>` +
        `<p>Wind ${windText(h.from, h.wind, h.gust)} · ${temp(h.temp)} · humidity ${Math.round(h.humidity)}% · cloud ${Math.round(h.cloud)}% · ${h.rainChance != null ? Math.round(h.rainChance) + '% chance of rain or snow' : 'no rain figure'}${h.vis != null ? ' · visibility ' + fmtVis(h.vis) : ''} · ${h.day ? 'daylight' : 'dark'}</p>`;
      if (nws?.wind != null && !busy) html += `<p>National Weather Service: ${windText(nws.from, nws.wind, nws.gust)}</p>`;
      if (field && !busy) {
        const air = field.air(P.plan.home.lat, P.plan.home.lon), at = field.at(P.plan.home.lat, P.plan.home.lon, 120);
        html += `<p>At 120 m: ${windText(at.from, at.speed)}. Battery in this cold: about ${Math.round(W.coldFactor(air.temp ?? h.temp) * 100)}%.</p><p class="mute">Wind: ${esc(field.label)}. Other weather: Open-Meteo (open-meteo.com).</p>`;
      }
    } else html += '<p>Pick an hour to plan the flight in its weather.</p>';
    html += `<p>${esc(busy || failed)}</p>`;
    if (when != null) html += '<button class="chip" id="wxstop">Stop using the forecast</button> <button class="chip" id="wxagain">Update</button> ' +
      `<label>Arrows on the map <select id="wxlevel" class="plansel">${[['10', 'at 10 m'], ['80', 'at 80 m'], ['120', 'at 120 m'], ['400', 'at 400 m'], ['off', 'off']].map(([v, t]) => `<option value="${v}"${v === level ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
  }
  if (html !== shown) { shown = html; $('wxbody').innerHTML = html; }
}
const fmtVis = (m) => (imp() ? (m >= 16000 ? '10+' : (m / 1609).toFixed(1)) + ' mi' : (m >= 16000 ? '16+' : (m / 1000).toFixed(1)) + ' km');
const remember = () => { try { localStorage.setItem('weather', JSON.stringify({ when, level })); } catch (e) {} };

card.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'wxstart') load();
  else if (b.id === 'wxstop') { asked++; when = null; field = nws = null; busy = failed = ''; publish(); draw(); }
  else if (b.id === 'wxagain') { point = null; load(); }
  else if (b.dataset.t) { when = +b.dataset.t; field = nws = null; publish(); load(); }
  remember();
});
card.addEventListener('change', (e) => {
  if (e.target.id === 'wxdate') { date = e.target.value; draw(); }
  if (e.target.id === 'wxlevel') { level = e.target.value; arrows(); draw(); remember(); }
});

// ---- Wind arrows on the flat map ----
let level = '120', canvas = null, hooked = null;
const colour = (ms) => (ms > 10 ? '#d93025' : ms > 7 ? '#e37400' : ms > 4 ? '#f9ab00' : '#188038');
function arrows() {
  const map = P.map();
  if (!map) return;
  if (hooked !== map) {
    hooked = map; canvas = document.createElement('canvas'); canvas.id = 'wxwind';
    const pane = map.createPane('wind'); pane.style.zIndex = 350; pane.appendChild(canvas); // over the imagery, under the route
    map.on('move zoomend viewreset resize', arrows); map.on('zoomstart', () => (canvas.style.visibility = 'hidden')); map.on('zoomend', () => (canvas.style.visibility = ''));
  }
  L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
  const { x: w, y: h } = map.getSize(), dpr = window.devicePixelRatio || 1;
  canvas.width = w * dpr; canvas.height = h * dpr; canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  if (when == null || !field || field.time !== when || level === 'off') return;
  g.font = '600 11px system-ui, sans-serif'; g.textAlign = 'center'; g.lineJoin = 'round';
  for (let y = 40; y < h; y += 70) for (let x = 40; x < w; x += 70) {
    const p = map.containerPointToLatLng([x, y]);
    if (!field.covers(p.lat, p.lng)) continue;
    const wind = field.at(p.lat, p.lng, +level);
    if (!wind) continue;
    g.save(); g.translate(x, y); g.rotate((wind.from + 180) * Math.PI / 180); // the arrow points where the air is going
    g.beginPath(); g.moveTo(0, 13); g.lineTo(0, -13); g.moveTo(-6, -5); g.lineTo(0, -13); g.lineTo(6, -5);
    g.strokeStyle = '#fff'; g.lineWidth = 5; g.stroke(); g.strokeStyle = colour(wind.speed); g.lineWidth = 2.5; g.stroke(); g.restore();
    g.strokeStyle = '#fff'; g.lineWidth = 3; g.strokeText(spd(wind.speed), x, y + 27); g.fillStyle = '#111'; g.fillText(spd(wind.speed), x, y + 27);
  }
}

window.planWeather = { active: null };
try { const s = JSON.parse(localStorage.getItem('weather') || '{}'); if (s.level) level = s.level; if (Number.isFinite(s.when) && s.when > Date.now() - H) when = s.when; } catch (e) {}
// the planner draws its map and sets the launch point in its own time: keep the panel and the arrows in step
let seen = '';
setInterval(() => {
  const home = P.plan.home, key = home ? home.lat.toFixed(2) + home.lon.toFixed(2) : '';
  if (key !== seen) { seen = key; if (point && !near(point.at, home)) { point = null; field = nws = null; date = ''; } if (home && when != null) { publish(); load(); } }
  if (P.map() && hooked !== P.map()) arrows();
  draw();
}, 1000);
draw();
})();
