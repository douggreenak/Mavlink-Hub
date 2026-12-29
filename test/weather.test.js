const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
const W = require('../cloud/web/weather-core.js'), C = require('../plan-core.js');

// a small piece of a real HRRR-Alaska run over Anchorage, as NOAA's subset service gave it
const file = () => W.readGrib(new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'hrrrak.grib2'))));

test('the NOAA file is read: grid, run time and believable values', () => {
  const f = file();
  assert.deepStrictEqual([f.grid.nx, f.grid.ny, f.grid.rotated, f.hour], [17, 17, true, 6]);
  assert.strictEqual(new Date(f.run).toISOString(), '2026-12-29T12:00:00.000Z');
  for (const name of ['u@10m', 'v@10m', 'u@80m', 'v@80m', 'u@925mb', 'gust@sfc', 'temp@2m']) assert.ok(f.fields[name], name);
  assert.ok(f.fields['temp@2m'].every((k) => k > 230 && k < 290));
});

test('wind turned to true directions, stronger higher up, and nothing outside the area', () => {
  const F = W.hrrrField(file(), () => 30), low = F.at(61.2, -149.9, 10), high = F.at(61.2, -149.9, 400);
  assert.ok(Math.abs(low.from - 19) < 2 && Math.abs(low.speed - 2.4) < 0.2, JSON.stringify(low));
  assert.ok(high.speed > low.speed && low.gust >= low.speed);
  assert.strictEqual(F.at(64.8, -147.7, 100), null);
  assert.ok(F.air(61.2, -149.9).temp < 0);
});

test('wind between the heights of a model, and from a lattice of places', () => {
  const levels = [{ z: 10, u: 2, v: 0 }, { z: 80, u: 6, v: 0 }, { z: 800, u: 10, v: 0 }];
  assert.strictEqual(W.atHeight(levels, 2000).u, 10);
  assert.strictEqual(W.atHeight(levels, 440).u, 8);
  assert.ok(W.atHeight(levels, 2).u < 2);
  const place = (speed) => ({ hourly: { wind_speed_10m: [speed], wind_direction_10m: [270], wind_speed_80m: [speed], wind_direction_80m: [270], wind_gusts_10m: [speed + 2] } });
  const F = W.latticeField([place(2), place(6), place(2), place(6)], { w: 0, e: 1, s: 0, n: 1 }, 2, 2, 0, () => 0), mid = F.at(0.5, 0.5, 80);
  assert.ok(Math.abs(mid.speed - 4) < 1e-9 && Math.abs(mid.from - 270) < 1e-9);
});

test('which model runs could hold an hour', () => {
  const now = Date.parse('2026-12-29T16:00Z');
  assert.deepStrictEqual(W.hrrrRuns(Date.parse('2026-12-29T20:00Z'), now)[0], { date: '20261229', cycle: 12, f: 8 });
  // only the six-hourly runs go out two days
  assert.ok(W.hrrrRuns(Date.parse('2026-12-31T06:00Z'), now).every((r) => r.cycle % 6 === 0 && r.f <= 48));
  assert.strictEqual(W.hrrrRuns(Date.parse('2027-01-05T00:00Z'), now).length, 0);
});

test('judging an hour', () => {
  const fine = { wind: 3, gust: 5, temp: 5, rain: 0, rainChance: 10, code: 1, vis: 30000, humidity: 60, day: true };
  assert.strictEqual(W.assess(fine).level, 'go');
  assert.strictEqual(W.assess({ ...fine, gust: 9 }).level, 'caution');
  assert.strictEqual(W.assess({ ...fine, gust: 14 }).level, 'no');
  assert.strictEqual(W.assess({ ...fine, temp: -3, code: 48, vis: 1500 }).level, 'no');
  assert.strictEqual(W.assess({ ...fine, rain: 1 }).level, 'no');
  assert.strictEqual(W.assess({ ...fine, day: false }).level, 'caution');
  assert.ok(W.coldFactor(-20) < W.coldFactor(0) && W.coldFactor(20) === 1);
  assert.strictEqual(W.nwsAt({ values: [{ validTime: '2026-12-29T09:00:00+00:00/P1DT2H', value: 7 }] }, Date.parse('2026-12-30T10:00Z')), 7);
});

test('a route is timed in wind that changes along it, and cold shortens the battery', () => {
  const home = { lat: 61.2, lon: -149.9 }, plan = { home, wps: [{ ...C.offset(home, 0, 2000), alt: 100 }], end: null, rth: true, land: false, laps: 1, smooth: false };
  const run = (wind) => C.analyse(plan, () => 0, 30, 30, { wind });
  const fixed = run({ from: 0, speed: 8 }), same = run({ at: () => ({ from: 0, speed: 8 }) });
  assert.ok(Math.abs(fixed.time - same.time) < 0.5);
  const half = run({ at: (lat) => ({ from: 0, speed: lat > C.offset(home, 0, 1000).lat ? 8 : 0 }) });
  assert.ok(half.time > run({ from: 0, speed: 0 }).time && half.time < fixed.time);
  assert.ok(run({ at: () => ({ from: 0, speed: 25 }) }).stalled);
  const warm = C.perform(plan, fixed), cold = C.perform(plan, fixed, { derate: 0.8, sigma: 1.1 });
  assert.ok(cold.usableWh < warm.usableWh && cold.slowest < warm.slowest);
});

test('a hill between the pilot and the aircraft is found', () => {
  const home = { lat: 61.2, lon: -149.9 }, far = C.offset(home, 0, 2000);
  const plan = { home, wps: [{ ...far, alt: 80 }], end: null, rth: true, land: false, laps: 1, smooth: false };
  const hill = (lat) => (lat > C.offset(home, 0, 800).lat && lat < C.offset(home, 0, 1000).lat ? 120 : 0);
  const look = (ground) => C.sightLines(plan, C.analyse(plan, ground), ground);
  assert.strictEqual(look(() => 0).blocked.size, 0);
  assert.ok(look(hill).blocked.size > 0);
  assert.ok(Math.abs(look(() => 0).far - 2000) < 5);
});
