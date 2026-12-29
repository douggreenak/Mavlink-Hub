'use strict';
const test = require('node:test'), assert = require('node:assert');
const C = require('../plan-core.js');

const home = { lat: 64.84, lon: -147.72 };
const plan = (wps, more) => ({ home, wps, rth: true, land: false, laps: 1, smooth: false, ...more });
const at = (dn, de, extra) => ({ ...C.offset(C.offset(home, 0, dn), 90, de), alt: 100, ...extra });

test('a holding pattern turns in half circles, not corners', () => {
  const w = at(800, 0, { kind: 'race', course: 0, leg: 600, width: 300, side: 1, laps: 2 });
  const pts = C.shape(w).pts.filter((p) => !p.jump).slice(0, -1); // one lap
  let sharpest = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length], c = pts[(i + 2) % pts.length];
    sharpest = Math.max(sharpest, Math.abs(((C.bearing(b, c) - C.bearing(a, b) + 540) % 360) - 180));
  }
  assert.ok(sharpest <= 50, `sharpest turn ${sharpest.toFixed(0)}°`);
  // a second lap adds one whole lap to the distance
  const one = C.analyse(plan([{ ...w, laps: 1 }]), () => 0).per[0].len, two = C.analyse(plan([w]), () => 0).per[0].len;
  const lap = 2 * 600 + Math.PI * 300;
  assert.ok(Math.abs(two - one - lap) < 60, `lap ${(two - one).toFixed(0)} m, expected about ${lap.toFixed(0)}`);
});

test('the simulated track follows the mission: laps, circles and the way home', () => {
  const wps = [at(500, 0), at(500, 500), at(0, 500)];
  const once = C.flightTrack(plan(wps), { loiter: 75 }), thrice = C.flightTrack(plan(wps, { laps: 3 }), { loiter: 75 });
  assert.deepStrictEqual([once[0].alt, once.at(-1).item], [0, -1]);
  assert.ok(C.metres(once.at(-1), home) < 1);
  assert.strictEqual(thrice.filter((p) => p.item === 1).length, 3);
  const circled = C.flightTrack(plan([at(500, 0, { kind: 'orbit', time: 120 })]), { loiter: 75, speed: 18 });
  assert.ok(circled.filter((p) => p.item === 0).length > 100, 'flies round for the time asked');
  assert.ok(C.flightTrack(plan(wps, { laps: 0 })).length < 200, 'endless laps still end');
  assert.deepStrictEqual(C.flightTrack({ ...plan(wps), home: null }), []);
});

test('removing unneeded waypoints keeps the shape and the patterns', () => {
  const line = [at(100, 0), at(200, 1), at(300, 0), at(400, 0, { kind: 'orbit', time: 60 }), at(500, 0), at(500, 400)];
  const out = C.simplify(line, 15);
  assert.deepStrictEqual(out, [line[0], line[2], line[3], line[4], line[5]].filter((w) => w !== line[2] || out.includes(w)));
  assert.ok(!out.includes(line[1]) && out.includes(line[3]) && out.includes(line[5]));
  assert.ok(C.simplify([at(100, 0), at(200, 200), at(300, 0)], 15).length === 3);
});
