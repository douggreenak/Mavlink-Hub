'use strict';
// The 3D aircraft and its shadow: geometry that cannot be checked by looking at one screenshot.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadDashboard } = require('./helpers/dashboard.js');
const { D } = loadDashboard();

const vertices = (a) => Array.from({ length: a.length / 9 }, (_, i) => a.subarray(i * 9, i * 9 + 9));
const apply = (M, p) => [0, 1, 2].map((r) => M[r] * p[0] + M[4 + r] * p[1] + M[8 + r] * p[2] + M[12 + r]);

test('every part of the aircraft has finite points and unit normals', () => {
  const air = D.v3dBuildAircraft();
  const parts = [air.body, air.glass, air.prop, air.disc, air.lamp, ...air.surfaces.map((s) => s.m)];
  for (const part of parts) {
    assert.ok(part.length && part.length % 27 === 0, 'whole triangles');
    for (const v of vertices(part)) {
      assert.ok(v.every(Number.isFinite));
      assert.ok(Math.abs(Math.hypot(v[6], v[7], v[8]) - 1) < 1e-4);
    }
  }
  assert.equal(air.surfaces.length, 5, 'two ailerons, two elevators and the rudder');
});

test('a positive deflection moves a trailing edge down, or to the right for the rudder', () => {
  for (const s of D.v3dBuildAircraft().surfaces) {
    const rearmost = vertices(s.m).reduce((a, v) => (v[2] < a[2] ? v : a));
    const moved = apply(D.v3dAbout(D.M4.id(), s.p, s.d, 0.3 * s.sign), rearmost);
    if (s.kind === 'rud') assert.ok(moved[0] > rearmost[0] + 0.02, 'rudder right'); else assert.ok(moved[1] < rearmost[1] - 0.02, s.kind + ' down');
  }
});

test('the shadow matrix drops points onto the ground along the sunlight', () => {
  const g = [10, 5, -3], n = [0.1, 0.99, 0.05].map((v) => v / Math.hypot(0.1, 0.99, 0.05)), M = D.v3dShadowMatrix(g, n), p = [4, 80, 7];
  const q = apply(M, p);
  assert.ok(Math.abs((q[0] - g[0]) * n[0] + (q[1] - g[1]) * n[1] + (q[2] - g[2]) * n[2]) < 1e-3, 'on the ground');
  const d = p.map((v, i) => v - q[i]), l = Math.hypot(...d);
  d.forEach((v, i) => assert.ok(Math.abs(v / l - D.V3D_SUN[i]) < 1e-4, 'along the sun'));
});

test('ground patchiness is smooth, repeatable and between 0 and 1', () => {
  for (let i = 0; i < 500; i++) {
    const x = i * 0.37 - 90, y = i * 0.11, v = D.v3dNoise(x, y);
    assert.ok(v >= 0 && v <= 1 && v === D.v3dNoise(x, y) && Math.abs(D.v3dNoise(x + 0.001, y) - v) < 0.01);
  }
});
