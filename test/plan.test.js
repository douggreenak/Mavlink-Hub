'use strict';
// The Plan tab's route logic: terrain clearance along the legs, and INAV mission files in and out.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const P = require('../plan.js');

const home = { lat: 64.8, lon: -147.7 };
const north = (m, alt) => ({ lat: home.lat + m / 111320, lon: home.lon, alt });
const flat = () => 100;
// a 200 m ridge between 900 and 1100 m north of the launch point
const ridge = (lat) => { const d = (lat - home.lat) * 111320; return d > 900 && d < 1100 ? 300 : 100; };

test('the legs run from the launch point through the waypoints and back, holding height on the way home', () => {
  const legs = P.legsOf({ home, wps: [north(500, 80), north(1500, 120)], rth: true });
  assert.deepEqual(legs.map((l) => [l.a.alt, l.b.alt, l.to]), [[0, 80, 0], [80, 120, 1], [120, 120, -1]]);
  assert.equal(P.legsOf({ home: null, wps: [north(500, 80)] }).length, 0);
});

test('the climb from the launch point is not reported as too low, unless the ground rises into it', () => {
  const r = P.analyse({ home, wps: [north(1000, 100)], rth: false }, flat, 30);
  assert.equal(r.legs[0].status, 'ok');
  assert.ok(Math.abs(r.length - 1000) < 1);
  const rise = (lat) => ((lat - home.lat) * 111320 > 100 ? 110 : 100); // 10 m higher than the launch point
  assert.equal(P.analyse({ home, wps: [north(1000, 100)] }, rise, 30).legs[0].status, 'low');
  assert.equal(P.analyse({ home, wps: [north(1000, 10)] }, flat, 30).legs[0].status, 'low', 'a waypoint set too low is still flagged');
});

test('a ridge in the way is found between waypoints, not only at them', () => {
  const plan = { home, wps: [north(500, 150), north(1500, 150)], rth: false };
  assert.deepEqual(P.analyse(plan, ridge, 30).legs.map((l) => l.status), ['ok', 'hit']);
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
  assert.deepEqual(r.skipped, ['JUMP']);
});
