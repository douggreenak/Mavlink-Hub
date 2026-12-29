'use strict';
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path');
const C = require('../plan-core.js'), { createPlanStore } = require('../plan-store.js');

const home = { lat: 64.84, lon: -147.72 };
const at = (dn, de, extra) => ({ ...C.offset(C.offset(home, 0, dn), 90, de), alt: 100, ...extra });
const plan = (more) => ({ home, wps: [at(800, 0), at(800, 800)], end: { ...C.offset(home, 90, 1500), alt: 80 }, rth: false, land: false, laps: 1, smooth: false, ...more });

test('a flight can finish somewhere other than the launch point, circling or landing', () => {
  const circle = C.compile(plan()), land = C.compile(plan({ land: true }));
  assert.deepStrictEqual(circle.items.map((m) => m.action), ['WAYPOINT', 'WAYPOINT', 'POSHOLD_UNLIM']);
  assert.deepStrictEqual(land.items.map((m) => m.action), ['WAYPOINT', 'WAYPOINT', 'LAND']);
  assert.ok(circle.circles && !land.circles);
  assert.ok(C.metres(land.items[2], plan().end) < 1);
  const track = C.flightTrack(plan({ land: true }), { endGround: 5 });
  assert.ok(C.metres(track.at(-1), plan().end) < 1 && track.at(-1).alt === 5);
  const res = C.analyse(plan(), () => 0);
  assert.ok(res.legs.some((l) => l.to === -1 && C.metres(l.b, plan().end) < 1));
  assert.ok(res.length > C.analyse(plan({ end: null }), () => 0).length + 500, 'the leg to the end point counts');
  // returning home wins, and laps come before the end point
  assert.strictEqual(C.compile(plan({ rth: true })).items.at(-1).action, 'RTH');
  assert.deepStrictEqual(C.compile(plan({ laps: 3 })).items.map((m) => m.action), ['WAYPOINT', 'WAYPOINT', 'JUMP', 'POSHOLD_UNLIM']);
  assert.ok(C.compile(plan({ laps: 0 })).notes.some((n) => /never reached/.test(n)));
});

test('raising to clear terrain lifts the end point too', () => {
  const p = plan();
  C.fixHeights(p, (lat, lon) => (C.metres({ lat, lon }, p.end) < 300 ? 200 : 0), 30);
  assert.ok(p.end.alt >= 230);
});

test('the end point survives mission files and saving', () => {
  for (const land of [true, false]) {
    for (const laps of [1, 3]) {
      const p = plan({ land, laps }), xml = C.toMission(p);
      for (const file of [xml, xml.replace(/<!--[\s\S]*?-->/, '')]) {
        const got = C.fromMission(file).plan;
        assert.deepStrictEqual([got.wps.length, got.rth, got.land, got.laps], [2, false, land, laps]);
        assert.ok(C.metres(got.end, p.end) < 1 && got.end.alt === 80);
      }
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'end-'));
  try {
    const store = createPlanStore(dir), r = store.save({ ...plan(), name: 'away', rth: true });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([store.get(r.body.id).body.end, store.get(r.body.id).body.rth], [plan().end, false]);
    assert.strictEqual(store.save({ ...plan(), name: 'bad', end: { lat: 999, lon: 0, alt: 1 } }).status, 400);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
