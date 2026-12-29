// The weather maths behind the cloud planner: reading NOAA's HRRR-Alaska model, turning it (or Open-Meteo's answer) into a
// wind that can be asked for at any place and height, and judging whether an hour is fit to fly. Nothing here touches the
// page or the network, so it is tested in Node. The hub does not get this file: weather needs the internet.
(function (root) {

const RAD = Math.PI / 180, clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fromUV = (u, v) => ({ from: (Math.atan2(-u, -v) / RAD + 360) % 360, speed: Math.hypot(u, v) });
const toUV = (from, speed) => ({ u: -speed * Math.sin(from * RAD), v: -speed * Math.cos(from * RAD) });

// ---- GRIB2, as far as NOAA's subset service uses it: a polar stereographic grid and simple packing ----
const NAMES = { '2.2': 'u', '2.3': 'v', '2.22': 'gust', '0.0': 'temp', '19.0': 'vis', '3.5': 'hgt', '3.0': 'pres', '6.1': 'cloud', '1.7': 'rain', '1.34': 'freezingRain' };
function levelName(type, value) {
  if (type === 103) return value + 'm';            // metres above ground
  if (type === 100) return value / 100 + 'mb';     // pressure level
  return type === 215 ? 'ceiling' : 'sfc';
}

// bytes (Uint8Array) -> { grid, fields: {'u@10m': Float64Array, ...}, run (ms), hour (forecast hour) }
function readGrib(bytes) {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (p) => d.getUint16(p), u32 = (p) => d.getUint32(p);
  const signed = (v, bits) => (v >>> (bits - 1) ? -(v - 2 ** (bits - 1)) : v); // GRIB writes negatives as sign and size
  const out = { grid: null, fields: {}, run: null, hour: 0 };
  let p = 0;
  while (p + 16 <= bytes.length && String.fromCharCode(...bytes.subarray(p, p + 4)) === 'GRIB') {
    const end = p + u32(p + 8) * 4294967296 + u32(p + 12);
    if (end > bytes.length) throw new Error('The weather file was cut short');
    let q = p + 16, name = null, pack = null, bitmap = null;
    while (q < end - 4) {
      const n = u32(q), s = bytes[q + 4];
      if (n < 5) throw new Error('The weather file is damaged');
      if (s === 1) out.run = Date.UTC(u16(q + 12), bytes[q + 14] - 1, bytes[q + 15], bytes[q + 16]);
      if (s === 3) {
        if (u16(q + 12) !== 20 || (bytes[q + 64] & 0xf0) !== 0x40) throw new Error('The weather grid is not the expected kind');
        const deg = (at) => signed(u32(q + at), 32) / 1e6;
        out.grid = grid({ nx: u32(q + 30), ny: u32(q + 34), lat1: deg(38), lon1: deg(42), rotated: !!(bytes[q + 46] & 8), latD: deg(47), lonV: deg(51), dx: u32(q + 55) / 1000, dy: u32(q + 59) / 1000 });
      }
      if (s === 4) {
        const key = NAMES[bytes[q + 9] + '.' + bytes[q + 10]];
        const value = u32(q + 24) / 10 ** signed(bytes[q + 23], 8);
        name = key ? key + '@' + levelName(bytes[q + 22], value) : null;
        out.hour = u32(q + 18);
      }
      if (s === 5) {
        if (u16(q + 9) !== 0) throw new Error('The weather file is packed in a way this page cannot read');
        pack = { count: u32(q + 5), ref: d.getFloat32(q + 11), e: signed(u16(q + 15), 16), dec: signed(u16(q + 17), 16), bits: bytes[q + 19] };
      }
      if (s === 6 && bytes[q + 5] === 0) bitmap = q + 6;
      if (s === 7 && name && pack && out.grid) {
        const total = out.grid.nx * out.grid.ny, values = new Float64Array(total), scale = 2 ** pack.e, div = 10 ** pack.dec;
        let bit = (q + 5) * 8, used = 0;
        for (let i = 0; i < total; i++) {
          if (bitmap != null && !(bytes[bitmap + (i >> 3)] & (128 >> (i & 7)))) { values[i] = NaN; continue; }
          if (used++ >= pack.count) { values[i] = NaN; continue; }
          let x = 0;
          for (let b = 0; b < pack.bits; b++, bit++) x = x * 2 + ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1);
          values[i] = (pack.ref + x * scale) / div;
        }
        out.fields[name] = values;
      }
      q += n;
    }
    p = end;
  }
  if (!out.grid || !Object.keys(out.fields).length) throw new Error('No weather in that file');
  return out;
}

// North polar stereographic on a sphere, as NCEP uses it.
function grid(g) {
  const R = 6371229 * (1 + Math.sin(g.latD * RAD)), turn = (lon) => ((lon - g.lonV + 540) % 360) - 180;
  const project = (lat, lon) => { const rho = R * Math.tan(Math.PI / 4 - lat * RAD / 2), a = turn(lon) * RAD; return [rho * Math.sin(a), -rho * Math.cos(a)]; };
  const [x0, y0] = project(g.lat1, g.lon1);
  return { ...g, project,
    // fractional column and row of a place
    index(lat, lon) { const [x, y] = project(lat, lon); return [(x - x0) / g.dx, (y - y0) / g.dy]; },
    // winds are given along the grid's own axes: turn them to true east and north
    earth(u, v, lon) { if (!g.rotated) return { u, v }; const a = turn(lon) * RAD; return { u: u * Math.cos(a) + v * Math.sin(a), v: -u * Math.sin(a) + v * Math.cos(a) }; },
  };
}

// Between the four nearest grid points; a little outside the edge takes the edge. null further out.
function bilinear(values, nx, ny, x, y) {
  if (!values || !(x > -1.5 && y > -1.5 && x < nx + 0.5 && y < ny + 0.5)) return null;
  x = clamp(x, 0, nx - 1); y = clamp(y, 0, ny - 1);
  const i = Math.min(nx - 2, Math.floor(x)), j = Math.min(ny - 2, Math.floor(y)), fx = x - i, fy = y - j;
  let sum = 0, weight = 0;
  for (const [a, b, w] of [[i, j, (1 - fx) * (1 - fy)], [i + 1, j, fx * (1 - fy)], [i, j + 1, (1 - fx) * fy], [i + 1, j + 1, fx * fy]]) {
    const v = values[b * nx + a];
    if (!Number.isNaN(v) && w > 0) { sum += v * w; weight += w; }
  }
  return weight ? sum / weight : null;
}

// ---- Wind at a height, from the heights the model gives ----
// levels: [{z (m above ground), u, v}] lowest first. Below 10 m the wind falls away; above the top it is held.
function atHeight(levels, agl) {
  const z = Math.max(2, agl), first = levels[0], last = levels[levels.length - 1];
  if (z <= first.z) { const k = (z / first.z) ** 0.14; return { u: first.u * k, v: first.v * k }; }
  if (z >= last.z) return { u: last.u, v: last.v };
  const i = levels.findIndex((l) => l.z >= z), a = levels[i - 1], b = levels[i];
  const f = b.z <= 100 ? Math.log(z / a.z) / Math.log(b.z / a.z) : (z - a.z) / (b.z - a.z); // logarithmic near the ground
  return { u: a.u + (b.u - a.u) * f, v: a.v + (b.v - a.v) * f };
}
const windFrom = (levels, gust, agl) => { const w = atHeight(levels, agl), r = fromUV(w.u, w.v); return { ...r, gust: Math.max(gust || 0, r.speed) }; };

// The HRRR file as a wind field. `elevation(lat,lon)` gives metres above sea level, to place the pressure levels.
function hrrrField(file, elevation) {
  const { grid: g, fields: f } = file;
  const at = (name, i, j) => bilinear(f[name], g.nx, g.ny, i, j);
  return {
    covers: (lat, lon) => at('u@10m', ...g.index(lat, lon)) != null,
    levels(lat, lon) {
      const [i, j] = g.index(lat, lon), out = [];
      const add = (z, level) => {
        const u = at('u@' + level, i, j), v = at('v@' + level, i, j);
        if (u != null && v != null && (!out.length || z > out[out.length - 1].z + 30)) out.push({ z, ...g.earth(u, v, lon) });
      };
      add(10, '10m'); add(80, '80m');
      // the 850 mb height is given; 925 mb sits below it by about the thickness of the air between them
      const h850 = at('hgt@850mb', i, j), t = at('temp@850mb', i, j), ground = elevation(lat, lon) ?? 0;
      if (h850 != null) { add(h850 - 29.27 * (t ?? 268) * Math.log(925 / 850) - ground, '925mb'); add(h850 - ground, '850mb'); }
      return out.length ? out : null;
    },
    at(lat, lon, agl) {
      const levels = this.levels(lat, lon);
      if (!levels) return null;
      return windFrom(levels, at('gust@sfc', ...g.index(lat, lon)), agl);
    },
    air(lat, lon) {
      const [i, j] = g.index(lat, lon), c = at('temp@2m', i, j);
      return { temp: c == null ? null : c - 273.15, pressure: at('pres@sfc', i, j), vis: at('vis@sfc', i, j),
        ceiling: at('hgt@ceiling', i, j), freezingRain: at('freezingRain@sfc', i, j) > 0.5, rain: (at('rain@sfc', i, j) || 0) * 3600 };
    },
  };
}

// Open-Meteo's answer for a lattice of places (row by row from the south-west), at one hour, as the same kind of field.
// places: [{hourly:{wind_speed_10m:[..], wind_direction_10m:[..], ...}}], speeds in m/s.
function latticeField(places, box, nx, ny, hour, elevation) {
  const pick = (name) => Float64Array.from(places, (p) => p.hourly?.[name]?.[hour] ?? NaN);
  const uv = (level) => {
    const s = pick('wind_speed_' + level), d = pick('wind_direction_' + level), w = Array.from(s, (v, i) => toUV(d[i], v));
    return { u: Float64Array.from(w, (x) => x.u), v: Float64Array.from(w, (x) => x.v) };
  };
  const heights = ['10m', '80m', '120m', '180m'].map((l) => ({ z: +l.slice(0, -1), ...uv(l) }));
  const pressure = ['925hPa', '850hPa'].map((l) => ({ height: pick('geopotential_height_' + l), ...uv(l) }));
  const gust = pick('wind_gusts_10m'), temp = pick('temperature_2m'), pres = pick('surface_pressure'), vis = pick('visibility'), rain = pick('precipitation');
  const index = (lat, lon) => [(lon - box.w) / (box.e - box.w) * (nx - 1), (lat - box.s) / (box.n - box.s) * (ny - 1)];
  const at = (values, [i, j]) => bilinear(values, nx, ny, i, j);
  return {
    covers: (lat, lon) => lat >= box.s && lat <= box.n && lon >= box.w && lon <= box.e,
    levels(lat, lon) {
      const ij = index(lat, lon), out = [];
      const add = (z, set) => { const u = at(set.u, ij), v = at(set.v, ij); if (u != null && v != null && (!out.length || z > out[out.length - 1].z + 30)) out.push({ z, u, v }); };
      for (const h of heights) add(h.z, h);
      const ground = elevation(lat, lon) ?? 0;
      for (const l of pressure) { const h = at(l.height, ij); if (h != null) add(h - ground, l); }
      return out.length ? out : null;
    },
    at(lat, lon, agl) { const levels = this.levels(lat, lon); return levels ? windFrom(levels, at(gust, index(lat, lon)), agl) : null; },
    air(lat, lon) {
      const ij = index(lat, lon), p = at(pres, ij);
      return { temp: at(temp, ij), pressure: p == null ? null : p * 100, vis: at(vis, ij), ceiling: null, freezingRain: false, rain: at(rain, ij) || 0 };
    },
  };
}

// ---- Which HRRR-Alaska run to ask for ----
const inAlaska = (lat, lon) => lat >= 52 && lat <= 72 && (lon <= -129 || lon >= 172);
// Runs start every three hours; those at 00, 06, 12 and 18 go out 48 hours, the others 18. A run takes a while to appear.
// Returns the runs that could hold the wanted hour, newest first: [{date:'YYYYMMDD', cycle, f}].
function hrrrRuns(valid, now = Date.now()) {
  const H = 3600000, out = [];
  for (let run = Math.floor((now - 1.5 * H) / (3 * H)) * 3 * H; out.length < 4 && run > now - 30 * H; run -= 3 * H) {
    const f = Math.round((valid - run) / H), t = new Date(run), cycle = t.getUTCHours();
    if (f >= 0 && f <= (cycle % 6 === 0 ? 48 : 18)) out.push({ date: t.toISOString().slice(0, 10).replace(/-/g, ''), cycle, f });
  }
  return out;
}

// ---- Is this hour fit to fly a small foam aircraft carrying electronics that are not waterproof? ----
// h: {wind, gust (m/s), temp (°C), rain (mm/h), rainChance (%), code (WMO), vis (m), humidity (%), day (bool), ceiling (m)}
function assess(h) {
  const why = [];
  let level = 0;
  const flag = (n, text) => { level = Math.max(level, n); why.push(text); };
  if (h.gust > 12) flag(2, 'gusts too strong'); else if (h.gust > 8) flag(1, 'gusty');
  if (h.wind > 10) flag(2, 'wind too strong'); else if (h.wind > 7) flag(1, 'windy');
  const freezing = [56, 57, 66, 67].includes(h.code);
  if (freezing) flag(2, 'freezing rain or drizzle');
  else if (h.rain > 0.2 || h.code >= 95) flag(2, h.temp <= 1 ? 'snow or ice falling' : 'rain or storms');
  else if (h.rain > 0 || h.rainChance >= 50) flag(1, 'may rain or snow');
  if (h.temp <= 2 && (h.code === 48 || h.code === 45 || (h.humidity >= 95 && h.vis < 8000))) flag(2, 'icing: freezing fog or saturated air');
  if (h.vis != null && h.vis < 4828) flag(2, 'visibility under 3 miles'); else if (h.vis != null && h.vis < 8000) flag(1, 'haze or mist');
  if (h.ceiling != null && h.ceiling < 270) flag(2, 'cloud below 900 ft');
  if (h.temp < -20) flag(2, 'too cold for the batteries'); else if (h.temp < -5) flag(1, 'cold batteries');
  if (h.day === false) flag(1, 'dark');
  return { level: ['go', 'caution', 'no'][level], why };
}

// How much of a LiPo's charge is there to be had when cold (a rule of thumb: 0.8% less per degree under 15 °C).
const coldFactor = (temp) => (temp == null ? 1 : clamp(1 - Math.max(0, 15 - temp) * 0.008, 0.65, 1));
// Air density against sea level on a standard day, from pressure (Pa) and temperature (°C).
const densityRatio = (pressure, temp) => (pressure == null || temp == null ? 1 : clamp((pressure / 101325) * (288.15 / (273.15 + temp)), 0.6, 1.3));

// A National Weather Service grid value ("2026-01-01T09:00:00+00:00/PT6H") at a moment, or null.
function nwsAt(series, when) {
  for (const { validTime, value } of series?.values || []) {
    const [start, span] = validTime.split('/'), m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?)?/.exec(span);
    const from = Date.parse(start), to = from + ((+m?.[1] || 0) * 24 + (+m?.[2] || 0)) * 3600000;
    if (when >= from && when < to) return value;
  }
  return null;
}

const api = { fromUV, toUV, readGrib, grid, bilinear, atHeight, hrrrField, latticeField, inAlaska, hrrrRuns, assess, coldFactor, densityRatio, nwsAt };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.WeatherCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
