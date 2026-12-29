const test = require('node:test'), assert = require('node:assert');
const C = require('../plan-core.js');

const home = { lat: 61, lon: -149 };
const at = (course, d, alt = 100, from = home) => ({ ...C.offset(from, course, d), alt });
const plan = { home, wps: [at(0, 1000), at(0, 2000)], end: null, rth: true, land: false, laps: 1, smooth: false };
const track = C.flightTrack(plan);

test('says how far left or right, high or low, and how far to the next waypoint', () => {
  const east = C.follow(track, { ...C.offset(at(0, 400), 90, 50), alt: 70 }, 0);
  assert.ok(Math.abs(east.off - 50) < 2, 'right of a northbound leg is positive: ' + east.off);
  assert.equal(east.item, 0);
  assert.ok(Math.abs(east.toGo - 600) < 30);
  const west = C.follow(track, C.offset(at(0, 1500), 270, 30), 0);
  assert.ok(Math.abs(west.off + 30) < 2);
  assert.equal(west.item, 1);
  assert.ok(Math.abs(C.follow(track, at(0, 1500, 130), 0).above - 30) < 1);
});

test('where the route doubles back, the way the aircraft is going picks the leg', () => {
  const pos = at(0, 1500);      // flown north on the way out, and south on the way home
  assert.equal(C.follow(track, pos, 0).item, 1);
  assert.equal(C.follow(track, pos, 180).item, -1);
  assert.equal(C.follow([], pos), null);
});
