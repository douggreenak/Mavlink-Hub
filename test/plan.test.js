'use strict';
// The planner's sums: what each item flies, terrain clearance, wind and time, and INAV mission files in and out.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const P = require('../plan-core.js');

const home = { lat: 64.8, lon: -147.7 };
const north = (m, alt) => ({ lat: home.lat + m / 111320, lon: home.lon, alt });
const flat = () => 100;
// a 200 m ridge between 900 and 1100 m north of the launch point
const ridge = (lat) => { const d = (lat - home.lat) * 111320; return d > 900 && d < 1100 ? 300 : 100; };

const legs = (plan) => P.compile(plan).path;

test('the track runs from the launch point through the waypoints and back, holding height on the way home', () => {
  assert.deepEqual(legs({ home, wps: [north(500, 80), north(1500, 120)], rth: true }).map((l) => [l.a.alt, l.b.alt, l.to]), [[0, 80, 0], [80, 120, 1], [120, 120, -1]]);
  assert.equal(legs({ home: null, wps: [north(500, 80)] }).length, 0);
});

test('the climb from the launch point is not reported as too low, unless the ground rises into it', () => {
  const r = P.analyse({ home, wps: [north(1000, 100)], rth: false }, flat, 30);
  assert.equal(r.legs[0].status, 'ok');
  assert.ok(Math.abs(r.length - 1000) < 1, 'the closing circle is checked but adds no distance');
  const rise = (lat) => ((lat - home.lat) * 111320 > 100 ? 110 : 100); // 10 m higher than the launch point
  assert.equal(P.analyse({ home, wps: [north(1000, 100)] }, rise, 30).legs[0].status, 'low');
  assert.equal(P.analyse({ home, wps: [north(1000, 10)] }, flat, 30).legs[0].status, 'low', 'a waypoint set too low is still flagged');
});

test('a ridge in the way is found between waypoints, not only at them', () => {
  const plan = { home, wps: [north(500, 150), north(1500, 150)], rth: false };
  assert.deepEqual(P.analyse(plan, ridge, 30).legs.filter((l) => !l.after).map((l) => l.status), ['ok', 'hit']);
  plan.wps.forEach((w) => (w.alt = 220));
  const low = P.analyse(plan, ridge, 30);
  assert.equal(low.legs[1].status, 'low');
  assert.ok(Math.abs(low.minClear - 20) < 1);
  plan.wps.forEach((w) => (w.alt = 260));
  assert.equal(P.analyse(plan, ridge, 30).legs[1].status, 'ok');
});

test('missing elevation is never reported as clear', () => {
  const holes = (lat) => ((lat - home.lat) * 111320 > 700 ? null : 100);
  const r = P.analyse({ home, wps: [north(1000, 100)], rth: false }, holes, 30);
  assert.equal(r.legs[0].status, 'unknown');
  assert.equal(r.unknown, true);
  assert.equal(P.analyse({ home, wps: [north(1000, 100)] }, () => null).legs[0].status, 'unknown');
});

test('a mission file comes back as the route that was saved', () => {
  const plan = { home, wps: [north(500, 80), north(1500, 120)], rth: true };
  const xml = P.toMission(plan);
  assert.match(xml, /action="RTH"[^>]*flag="165"/);
  assert.equal((xml.match(/flag="165"/g) || []).length, 1);
  const { plan: back, skipped } = P.fromMission(xml);
  assert.equal(back.rth, true);
  assert.deepEqual(skipped, []);
  assert.deepEqual(back.wps.map((w) => w.alt), [80, 120]);
  assert.ok(P.metres(back.wps[1], plan.wps[1]) < 0.1 && P.metres(back.home, home) < 0.1);
});

test('files that cannot be shown faithfully are refused or reported', () => {
  const item = (a) => `<mission><missionitem ${a}/></mission>`;
  assert.throws(() => P.fromMission('<gpx/>'), /not an INAV mission/);
  assert.throws(() => P.fromMission(item('action="WAYPOINT" lat="64" lon="-147" alt="50" parameter3="1"')), /sea-level/);
  assert.throws(() => P.fromMission(item('action="WAYPOINT" lat="abc" lon="-147" alt="50"')), /usable position/);
  assert.throws(() => P.fromMission('<mission></mission>'), /No waypoints/);
  const r = P.fromMission('<mission><missionitem action="WAYPOINT" lat="64" lon="-147" alt="50"/><missionitem action="JUMP" parameter1="1"/></mission>');
  assert.match(r.skipped.join(), /^JUMP/);
});

// ---- patterns, turns, wind and tools ----
const at = (m, e, alt = 100, extra = {}) => ({ ...P.offset(P.offset(home, 0, m), 90, e), alt, ...extra });
// INAV's own arming check: not the first item, inside the list, not next to itself, and aimed at a place.
const inavAccepts = (items) => items.every((m, i) => {
  if (m.action !== 'JUMP') return true;
  const t = m.p1 - 1;
  return i > 0 && t >= 0 && t < items.length && !(t > i - 2 && t < i + 2) && m.p2 >= -1 && ['WAYPOINT', 'POSHOLD_TIME', 'LAND'].includes(items[t].action);
});

test('a holding pattern is a racetrack on the right side, repeated with a jump and left from the fix', () => {
  const fix = at(2000, 0, 100, { kind: 'race', course: 0, leg: 600, width: 200, side: 1, laps: 3 });
  const { items } = P.compile({ home, wps: [at(500, 0), fix, at(3000, 0)], rth: true });
  // waypoint 1, then the fix, a half circle, the outbound leg, the other half circle; the jump; the fix again; waypoint 3
  assert.deepEqual(items.map((m) => m.action), [...Array(15).fill('WAYPOINT'), 'JUMP', 'WAYPOINT', 'WAYPOINT', 'RTH']);
  const jump = items[15];
  assert.deepEqual([jump.p1, jump.p2], [2, 2], 'back to the fix, twice more');
  assert.ok(inavAccepts(items));
  const east = (m) => P.metres(home, { lat: home.lat, lon: m.lon });
  assert.ok(east(items[7]) > 199 && items[7].lon > home.lon, 'right turns after a northbound inbound leg put the pattern to the east');
  assert.ok(Math.abs(P.metres(items[7], items[8]) - 600) < 1, 'the outbound leg');
  for (const m of items.slice(1, 8)) assert.ok(Math.abs(P.metres(m, P.offset(fix, 90, 100)) - 100) < 1, 'on the half circle');
  assert.ok(P.metres(items[16], fix) < 0.1);
  const once = P.compile({ home, wps: [at(500, 0), { ...fix, laps: 1 }] }).items;
  assert.ok(!once.some((m) => m.action === 'JUMP'));
});

test('every pattern compiles to points INAV will take', () => {
  for (const kind of Object.keys(P.KINDS)) for (const side of [1, -1]) {
    const plan = { home, wps: [at(500, 0), at(2000, 100, 100, { kind, side, course: 37 })], rth: true, laps: 3, smooth: true };
    const { items, path } = P.compile(plan);
    assert.ok(items.length && items.every((m) => Number.isFinite(m.lat) && Number.isFinite(m.lon) && Number.isFinite(m.alt) && Number.isInteger(m.p1) && Number.isInteger(m.p2)), kind);
    assert.ok(path.every((l) => Number.isFinite(l.b.lat) && Number.isFinite(l.b.alt)), kind);
    assert.ok(inavAccepts(items), kind);
  }
});

test('search and survey patterns have the shape crews fly', () => {
  const square = P.shape(at(0, 0, 100, { kind: 'square', spacing: 100, legs: 6 })).pts;
  assert.deepEqual(square.slice(1).map((p, i) => Math.round(P.metres(square[i], p))), [100, 100, 200, 200, 300, 300]);
  const sector = P.shape(at(0, 0, 100, { kind: 'sector', radius: 300 })).pts;
  assert.equal(sector.length, 10);
  for (const i of [3, 6, 9]) assert.ok(P.metres(sector[i], sector[0]) < 1, 'back through the datum');
  for (let i = 1; i < sector.length; i++) assert.ok(Math.abs(P.metres(sector[i - 1], sector[i]) - 300) < 2);
  const survey = P.shape(at(0, 0, 100, { kind: 'survey', len: 800, across: 500, spacing: 100 })).pts;
  assert.equal(survey.length, 12);
  assert.ok(P.metres(survey[1], survey[2]) < 101, 'tracks join end to end');
});

test('a landing circuit ends on LAND with nothing after it, turning the way it was asked', () => {
  const plan = { home, wps: [at(500, 0), at(0, 0, 100, { kind: 'approach', course: 0, side: -1, width: 250, final: 400 })], rth: true, laps: 4 };
  const { items, notes } = P.compile(plan);
  assert.equal(items.at(-1).action, 'LAND'); assert.equal(items.at(-1).alt, 0);
  assert.ok(!items.some((m) => m.action === 'RTH' || m.action === 'JUMP'));
  assert.ok(items.at(-4).lon < home.lon, 'left-hand circuit landing northbound is to the west');
  assert.deepEqual(notes, []);
  assert.ok(P.compile({ home, wps: [plan.wps[1], plan.wps[0]] }).notes.length);
  assert.equal(P.analyse(plan, flat, 30).legs.at(-1).status, 'ok', 'coming down to land is not reported as low');
});

test('smooth turns cut the corner by the turn radius and never more than the legs allow', () => {
  const wps = [at(1000, 0), at(1000, 1000), at(0, 1000)];
  const sharp = P.compile({ home, wps, rth: false }), round = P.compile({ home, wps, rth: false, smooth: true }, { speed: 18, bank: 35 });
  assert.equal(sharp.items.length, 3);
  assert.ok(round.items.length > 5);
  assert.ok(Math.abs(round.radius - 18 * 18 / (9.81 * Math.tan(35 * Math.PI / 180))) < 0.01);
  const corner = round.items.filter((m) => m.item === 0);
  for (const m of corner) assert.ok(P.metres(m, wps[0]) <= round.radius + 1);
  assert.ok(P.metres(corner[0], wps[0]) > 20);
  assert.equal(P.compile({ home, wps: [{ ...wps[0], kind: 'over' }, wps[1]], smooth: true }).items[0].lat, wps[0].lat, 'a fly-over point is flown over');
  assert.equal(P.flyBy(at(0, 0), at(30, 0), at(30, 30), 500)?.every((p) => P.metres(p, at(30, 0)) < 20) ?? true, true);
  assert.equal(P.flyBy(at(0, 0), at(500, 0), at(1000, 20), 50), null, 'nearly straight needs no arc');
});

test('wind changes the heading and the time', () => {
  const t = P.windTriangle(0, 20, 90, 10); // wind from the east, flying north
  assert.ok(Math.abs(t.heading - 30) < 0.01 && Math.abs(t.gs - 20 * Math.cos(Math.PI / 6)) < 0.01);
  assert.equal(P.windTriangle(0, 10, 0, 12).gs, null);
  const plan = { home, wps: [north(1000, 100)], rth: true };
  const calm = P.analyse(plan, flat, 30, 30, { speed: 20 }), windy = P.analyse(plan, flat, 30, 30, { speed: 20, wind: { from: 0, speed: 10 } });
  assert.ok(Math.abs(windy.legs[0].time - 100) < 0.5 && windy.time > calm.time * 1.3);
  assert.ok(P.analyse(plan, flat, 30, 30, { speed: 8, wind: { from: 0, speed: 10 } }).stalled);
});

test('time and distance include holds and laps', () => {
  const opt = { speed: 20, loiter: 75 };
  const one = P.analyse({ home, wps: [at(1000, 0, 100, { kind: 'race', laps: 1 })] }, flat, 30, 30, opt), four = P.analyse({ home, wps: [at(1000, 0, 100, { kind: 'race', laps: 4 })] }, flat, 30, 30, opt);
  const lap = 2 * 600 + 12 * 200 * Math.sin(15 * Math.PI / 180); // two straights, and two half circles of six chords
  assert.ok(Math.abs((four.length - one.length) - 3 * lap) < 5);
  const held = P.analyse({ home, wps: [at(1000, 0, 100, { kind: 'orbit', time: 300 })] }, flat, 30, 30, opt);
  assert.ok(Math.abs(held.per[0].time - held.per[0].eta - 300) < 1, 'five minutes after arriving');
  const route = { home, wps: [north(1000, 100), at(1000, 1000)], rth: false };
  assert.ok(P.analyse({ ...route, laps: 3 }, flat, 30, 30, opt).time > P.analyse(route, flat, 30, 30, opt).time * 2);
});

test('climbs beyond what the aircraft can do are marked', () => {
  assert.equal(P.analyse({ home, wps: [north(100, 100)] }, flat, 30).per[0].steep, 'climb');
  assert.equal(P.analyse({ home, wps: [north(1000, 100)] }, flat, 30).per[0].steep, '');
});

test('raising to clear the terrain lifts only what needs it', () => {
  const plan = { home, wps: [north(500, 50), north(1500, 50), north(3000, 120)], rth: false };
  assert.equal(P.fixHeights(plan, ridge, 30), 2);
  assert.ok(P.analyse(plan, ridge, 30).legs.every((l) => l.status === 'ok'));
  assert.equal(plan.wps[2].alt, 120);
  const before = JSON.stringify(plan);
  assert.equal(P.fixHeights(plan, () => null, 30), -1); assert.equal(JSON.stringify(plan), before);
});

test('airspace the track passes through is found, with the height flown inside it', () => {
  const square = (n0, n1, props) => ({ type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [[at(n0, -100), at(n0, 100), at(n1, 100), at(n1, -100), at(n0, -100)].map((p) => [p.lon, p.lat])] } });
  const r = P.analyse({ home, wps: [north(1000, 100)] }, flat, 30);
  const hits = P.crosses([square(400, 600, { name: 'on the way' }), square(2000, 2100, { name: 'beyond' })], r.legs);
  assert.deepEqual(hits.map((h) => h.props.name), ['on the way']);
  assert.ok(Math.abs(hits[0].highest - 60) < 2, 'still climbing: 60 m at the far edge');
});

test('patterns survive a mission file, and an edited file is read as it stands', () => {
  const plan = { home, wps: [north(500, 80), at(2000, 0, 100, { kind: 'race', course: 90, laps: 3 }), at(0, 0, 90, { kind: 'approach', course: 10 })], rth: true, land: false, laps: 1, smooth: true };
  const xml = P.toMission(plan, { speed: 22 });
  assert.deepEqual(P.fromMission(xml).plan.wps, plan.wps.map(P.clean));
  const edited = xml.replace(/alt="80"/, 'alt="85"');
  const read = P.fromMission(edited);
  assert.ok(read.plan.wps.length > 3 && !read.plan.wps.some((w) => w.kind === 'race'));
  assert.ok(read.skipped.some((s) => s.startsWith('JUMP')));
});

test('a plain file with a timed hold, whole-route laps and a landing return is understood', () => {
  const plan = { home, wps: [north(500, 80), at(1000, 0, 80, { kind: 'orbit', time: 45 }), north(1500, 80)], rth: true, land: true, laps: 3 };
  const bare = P.toMission(plan).replace(/<!--.*-->/, '');
  const back = P.fromMission(bare).plan;
  assert.deepEqual([back.laps, back.land, back.rth, back.wps[1].kind, back.wps[1].time], [3, true, true, 'orbit', 45]);
  assert.equal(P.fromMission(P.toMission({ home, wps: plan.wps, rth: false, laps: 0 }).replace(/<!--.*-->/, '')).plan.laps, 0);
});

test('a height circle takes a climb or descent that is too steep for the leg', () => {
  const C = require('../plan-core.js'), home = { lat: 61.2, lon: -149.9 }, flat = () => 0;
  const north = (d, alt, more) => ({ ...C.offset(home, 0, d), alt, ...more });
  const opt = { speed: 18, bank: 35, loiter: 75, climb: 20 };
  for (const [from, to] of [[60, 260], [200, 60]]) {
    const straight = { home, wps: [north(600, from), north(800, to)], rth: true };
    const r0 = C.analyse(straight, flat, 30, 30, opt);
    assert.ok(r0.per[1].steep);
    const circled = { home, wps: [straight.wps[0], { ...(to > from ? straight.wps[0] : straight.wps[1]), alt: to, kind: 'spiral' }, straight.wps[1]], rth: true };
    const r = C.analyse(circled, flat, 30, 30, opt), p = C.perform(circled, r, { ...opt, weight: 900 });
    assert.deepEqual(r.per.map((x) => x.steep), ['', '', '']);
    assert.deepEqual([p.climb.hit.size, p.climb.low.size, p.dive.hit.size, p.dive.low.size], [0, 0, 0, 0]);
    const ring = r.route.items.filter((x) => x.item === 1);
    assert.ok(ring.length >= 17, 'more than one turn: ' + ring.length);
    assert.equal(ring[0].alt, from); assert.equal(ring[ring.length - 1].alt, to);
  }
  // straight from the launch it does not circle at ground level
  const first = C.compile({ home, wps: [north(225, 150, { kind: 'spiral' })], rth: true }, opt).items;
  assert.ok(first[0].alt > 15 && first[first.length - 2].alt === 150, String(first[0].alt));
  assert.equal(C.clean(north(1, 1, { kind: 'spiral', side: -1 })).side, -1);
});

test('a holding pattern can take up a climb or descent', () => {
  const C = require('../plan-core.js'), home = { lat: 61.2, lon: -149.9 }, flat = () => 0;
  const north = (d, alt, more) => ({ ...C.offset(home, 0, d), alt, ...more });
  const opt = { speed: 18, bank: 35, loiter: 75, climb: 20 };
  for (const [from, to] of [[60, 260], [200, 60]]) {
    const at = to > from ? 600 : 800;
    const plan = { home, wps: [north(600, from), north(at, to, { kind: 'climbhold', course: 0 }), north(800, to)], rth: true };
    const r = C.analyse(plan, flat, 30, 30, opt), p = C.perform(plan, r, { ...opt, weight: 900 });
    assert.deepEqual(r.per.map((x) => x.steep), ['', '', '']);
    assert.deepEqual([p.climb.hit.size, p.climb.low.size, p.dive.hit.size, p.dive.low.size], [0, 0, 0, 0]);
    const ring = r.route.items.filter((x) => x.item === 1);
    assert.equal(ring[0].alt, from); assert.equal(ring[ring.length - 1].alt, to);
    assert.ok(ring.every((x, k) => !k || (to > from ? x.alt >= ring[k - 1].alt : x.alt <= ring[k - 1].alt)));
    assert.ok(!r.route.items.some((x) => x.action === 'JUMP'));
    // whole laps, and no more of them than the height needs: well inside what INAV holds
    const lap = C.shape(plan.wps[1]).pts.length - 1;
    assert.equal((ring.length - 1) % lap, 0, String(ring.length));
    assert.ok(ring.length > lap && ring.length <= 3 * lap + 1, String(ring.length));
    assert.ok(r.per[1].len < 6000, String(r.per[1].len));
  }
  assert.equal(C.clean(north(1, 1, { kind: 'climbhold' })).leg, 400);
});

test('line of sight to the launch point, over terrain, and raising a route into it', () => {
  const C = require('../plan-core.js'), home = { lat: 61.2, lon: -149.9 };
  // a ridge 80 m high between 500 and 600 m north of the launch point
  const ridge = (lat, lon) => { const d = C.metres(home, { lat, lon: home.lon }); return lat > home.lat && d > 500 && d < 600 ? 80 : 0; };
  const north = (d, alt) => ({ ...C.offset(home, 0, d), alt });
  const opt = { speed: 18, bank: 35, loiter: 75, climb: 20 };
  const plan = { home, wps: [north(300, 100), north(1500, 100)], rth: true };
  const r = C.analyse(plan, ridge, 30, 30, opt), s = C.sightLines(plan, r, ridge);
  assert.ok(s.blocked.has(1) && s.hidden > 300, JSON.stringify([...s.blocked]) + s.hidden);
  assert.ok(!s.blocked.has(0) && s.top > 150, String(s.top));
  assert.ok(C.fixSight(plan, ridge, 30, opt) > 0);
  const after = C.sightLines(plan, C.analyse(plan, ridge, 30, 30, opt), ridge);
  assert.equal(after.blocked.size, 0);
  assert.ok(plan.wps[1].alt < 350, String(plan.wps[1].alt));
  // the circle flown at the end of a route that just stops is looked at too
  const end = { home, wps: [north(1500, 100)], rth: false };
  assert.ok(C.sightLines(end, C.analyse(end, ridge, 30, 30, opt), ridge).blocked.size > 0);
});
