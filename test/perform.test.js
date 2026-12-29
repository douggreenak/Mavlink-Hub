const test = require('node:test'), assert = require('node:assert');
const C = require('../plan-core.js');

const home = { lat: 61.2, lon: -149.9 };
const at = (course, d, alt = 100) => ({ ...C.offset(home, course, d), alt });
const plan = (wps, more = {}) => ({ home, wps, end: null, rth: true, land: false, laps: 1, smooth: false, ...more });
const run = (p, cfg = {}) => C.perform(p, C.analyse(p, () => 0, 30, 30, cfg), { speed: 18, bank: 35, loiter: 75, ...cfg });
const easy = plan([at(0, 1000), at(45, 1400), at(90, 1000)]);

test('an ordinary route is within the Altus, on about a third of two 1300 mAh packs or less', () => {
  const p = run(easy);
  assert.strictEqual(p.speed, 'ok');
  assert.deepStrictEqual([p.climb.hit.size, p.dive.hit.size, p.dive.low.size, p.turns.size, p.circles], [0, 0, 0, 0, null]);
  assert.ok(p.used > 0.05 && p.used < 0.4, String(p.used));
  assert.ok(p.cruiseMin > 20 && p.cruiseMin < 30, String(p.cruiseMin));
  assert.ok(Math.abs(p.usableWh - 30.8) < 0.2, String(p.usableWh));
});

test('battery use grows with distance, weight and less battery', () => {
  const far = plan([at(0, 15000), at(10, 15000)]);
  assert.ok(run(far).used > 1);
  assert.ok(run(easy, { weight: 1200 }).used > run(easy).used);
  assert.ok(Math.abs(run(easy, { packs: 1 }).used - 2 * run(easy).used) < 1e-9);
});

test('climbs and descents it cannot manage are picked out', () => {
  const p = run(plan([at(0, 150, 400), at(0, 1500, 400), at(0, 1650, 20)]));
  assert.ok(p.climb.hit.has(0));
  assert.ok(p.dive.hit.has(2));
});

test('turns with too little room, and more so in wind, are picked out', () => {
  const zig = plan([at(0, 1000), { ...C.offset(at(0, 1000), 90, 60), alt: 100 }, at(90, 60)]);
  assert.ok(run(zig).turns.size > 0);
  const tight = plan([{ ...at(0, 800), kind: 'race', width: 80 }]);
  assert.strictEqual(run(tight).circles.what, 'hold');
  const hold = plan([{ ...at(0, 800), kind: 'race', width: 160 }]);
  assert.strictEqual(run(hold).circles, null);
  assert.ok(run(hold, { wind: { from: 0, speed: 10 } }).circles.need > 35);
});

test('too slow, too fast and too heavy', () => {
  assert.strictEqual(run(easy, { speed: 8 }).speed, 'hit');
  assert.strictEqual(run(easy, { speed: 11 }).speed, 'low');
  assert.strictEqual(run(easy, { speed: 40 }).speed, 'hit');
  const p = run(easy, { weight: 1400 });
  assert.ok(p.mass > p.maxMass);
});
