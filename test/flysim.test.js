const test = require('node:test'), assert = require('node:assert');
const C = require('../plan-core.js');

const home = { lat: 61.2, lon: -149.9 };
const at = (course, d, alt = 100) => ({ ...C.offset(home, course, d), alt });
const plan = { home, wps: [at(0, 800, 120), at(45, 1100, 120), at(90, 800, 60)], end: null, rth: true, land: false, laps: 1, smooth: true };
const track = C.flightTrack(plan, { speed: 18 });
const fly = (o = {}) => C.flySim(track, { speed: 18, bank: 35, climbDeg: 20, climbMax: 9, sinkMax: 7, ...o });
const every = (f, step, fn) => { for (let t = 0; t <= f.total; t += step) fn(f.at(t), t); };

test('it takes off gently and takes time to climb and to reach speed', () => {
  const f = fly();
  assert.strictEqual(f.at(0).alt, 0);
  assert.ok(f.at(0).as < 10 && f.at(1).vz < 2 && f.at(1).as < 13, JSON.stringify(f.at(1)));
  assert.ok(f.at(12).vz > 2 && f.at(12).as > 14);
});

test('nothing jumps, and it stays within what the aircraft can do', () => {
  const f = fly();
  let last = null;
  every(f, 0.1, (s) => {
    assert.ok(Math.abs(s.roll) <= 35.1 * Math.PI / 180 && s.vz <= 9 && s.vz >= -7, JSON.stringify(s));
    if (last) assert.ok(Math.abs(s.roll - last.roll) < 0.12 && Math.abs(s.vz - last.vz) < 0.3 && Math.abs(s.hdg - last.hdg) < 4 && C.metres(s, last) < 2.5, JSON.stringify([last, s]));
    last = s;
  });
});

test('it follows the route round and comes home', () => {
  const f = fly();
  let worst = 0;
  every(f, 1, (s, t) => { if (t > 15) worst = Math.max(worst, Math.abs(C.follow(track, s).off)); });
  assert.ok(worst < 90, 'off by ' + worst);
  assert.ok(C.metres(f.at(f.total), home) < 100, String(C.metres(f.at(f.total), home)));
  assert.ok(f.total > 150 && f.total < 600, String(f.total));
});

test('wind carries it: the nose points off the way it goes', () => {
  const f = fly({ wind: () => ({ from: 270, speed: 8 }) }), s = f.at(25);
  assert.ok(s.hdg < s.crs - 10 || Math.abs(s.hdg - s.crs) > 10, JSON.stringify(s));
  assert.ok(C.metres(f.at(f.total), home) < 130);
});

test('climb and descent bands follow the aircraft and its weight', () => {
  const a = C.vsLimits({ speed: 18, weight: 900 }), heavy = C.vsLimits({ speed: 18, weight: 1200 });
  assert.ok(a.climbLow < a.climbHit && a.diveLow < a.diveHit);
  assert.ok(heavy.climbHit < a.climbHit);
});
