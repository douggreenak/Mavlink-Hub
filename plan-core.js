'use strict';
// The route planner's sums, with nothing about the screen in them: what each planned item turns into (the INAV mission and
// the track over the ground), terrain clearance, wind and time, the pattern generators, and INAV mission files in and out.
// The dashboard loads this before plan.js; the tests require it directly.
//
// A plan: {home:{lat,lon}|null, wps:[item], end:{lat,lon,alt}|null, rth, land, laps, smooth}.
// `end` is somewhere other than home to finish (land there if `land`, else circle); it only counts while `rth` is off. Every `alt` is metres above the launch point.
// An item is {lat,lon,alt} plus, for anything but an ordinary waypoint, `kind` and that kind's settings (see KINDS).
// `laps` is how many times the whole route is flown: 1, more, or 0 for "until I take over".
(function (root) {

const R_M = 111320, RAD = Math.PI / 180, MAX_WPS = 120, ON_LAUNCH = 30, G = 9.81;
const wrap360 = (d) => ((d % 360) + 360) % 360, wrap180 = (d) => wrap360(d + 180) - 180;
const clampN = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const metres = (a, b) => Math.hypot((b.lon - a.lon) * R_M * Math.cos((a.lat + b.lat) / 2 * RAD), (b.lat - a.lat) * R_M);
const bearing = (a, b) => wrap360(Math.atan2((b.lon - a.lon) * Math.cos((a.lat + b.lat) / 2 * RAD), b.lat - a.lat) / RAD);
// The point `d` metres from `p` on a course (degrees true).
const offset = (p, course, d) => ({ lat: p.lat + Math.cos(course * RAD) * d / R_M, lon: p.lon + Math.sin(course * RAD) * d / (R_M * Math.cos(p.lat * RAD)) });
const turnRadius = (speed, bank) => speed * speed / (G * Math.tan(clampN(bank, 5, 60) * RAD));

// ---- The kinds of item: what each is called and which settings it has ----
// type: len (metres), deg, int, sec, side. A setting left out of a plan takes its default.
const KINDS = {
  wp: { name: 'Waypoint', tag: '', fields: {} },
  over: { name: 'Fly-over waypoint', tag: 'Fly over', fields: {} },
  orbit: { name: 'Timed circle', tag: 'Circle', fields: { time: { label: 'Circle for', type: 'sec', def: 120, min: 10, max: 3600 } } },
  race: { name: 'Holding pattern', tag: 'Hold', fields: {
    course: { label: 'Inbound course', type: 'deg', def: 0 },
    leg: { label: 'Leg length', type: 'len', def: 600, min: 100, max: 20000 },
    width: { label: 'Width', type: 'len', def: 200, min: 60, max: 5000 },
    side: { label: 'Turns', type: 'side', def: 1 },
    laps: { label: 'Laps', type: 'int', def: 2, min: 1, max: 100 } } },
  spiral: { name: 'Climb or descent circle', tag: 'Height circle', fields: {
    side: { label: 'Turns', type: 'side', def: 1 } } },
  climbhold: { name: 'Climb or descent holding pattern', tag: 'Height hold', fields: {
    course: { label: 'Inbound course', type: 'deg', def: 0 },
    leg: { label: 'Leg length', type: 'len', def: 400, min: 100, max: 20000 },
    width: { label: 'Width', type: 'len', def: 200, min: 60, max: 5000 },
    side: { label: 'Turns', type: 'side', def: 1 } } },
  survey: { name: 'Survey grid', tag: 'Survey', fields: {
    course: { label: 'Track course', type: 'deg', def: 0 },
    len: { label: 'Track length', type: 'len', def: 800, min: 50, max: 20000 },
    across: { label: 'Area width', type: 'len', def: 500, min: 20, max: 20000 },
    spacing: { label: 'Track spacing', type: 'len', def: 100, min: 10, max: 5000 } } },
  square: { name: 'Expanding square search', tag: 'Square search', fields: {
    course: { label: 'First course', type: 'deg', def: 0 },
    spacing: { label: 'Track spacing', type: 'len', def: 150, min: 20, max: 5000 },
    legs: { label: 'Legs', type: 'int', def: 10, min: 2, max: 60 },
    side: { label: 'Turns', type: 'side', def: 1 } } },
  sector: { name: 'Sector search', tag: 'Sector search', fields: {
    course: { label: 'First course', type: 'deg', def: 0 },
    radius: { label: 'Radius', type: 'len', def: 400, min: 50, max: 10000 },
    side: { label: 'Turns', type: 'side', def: 1 } } },
  approach: { name: 'Landing circuit', tag: 'Landing', fields: {
    course: { label: 'Landing course', type: 'deg', def: 0 },
    final: { label: 'Final length', type: 'len', def: 400, min: 100, max: 5000 },
    width: { label: 'Circuit width', type: 'len', def: 250, min: 80, max: 3000 },
    side: { label: 'Circuit', type: 'side', def: -1 } } },
};
const kindOf = (w) => (Object.hasOwn(KINDS, w.kind) ? w.kind : 'wp');
// an item that changes height while going round: its height is where it finishes
const isHeight = (w) => kindOf(w) === 'spiral' || kindOf(w) === 'climbhold';
function field(w, name) {
  const f = KINDS[kindOf(w)].fields[name], v = w[name];
  if (f.type === 'side') return v === 1 || v === -1 ? v : f.def;
  if (!Number.isFinite(v)) return f.def;
  if (f.type === 'deg') return wrap360(v);
  return clampN(f.type === 'int' ? Math.round(v) : v, f.min, f.max);
}
// An item as it may be stored: position, height, and only the settings its kind really has.
function clean(w) {
  const out = { lat: w.lat, lon: w.lon, alt: w.alt }, k = kindOf(w);
  if (k !== 'wp') out.kind = k;
  for (const n in KINDS[k].fields) out[n] = field(w, n);
  return out;
}
const lapsOf = (plan) => (plan.laps === 0 ? 0 : clampN(Math.round(plan.laps) || 1, 1, 100));

// ---- What one item flies. `pts` are INAV waypoints: {lat,lon,alt} with optional action, p1, jump {to, times} (to = an index
// into this item's own points). `note` says why something about the item had to be changed. ----
function shape(w) {
  const at = { lat: w.lat, lon: w.lon, alt: w.alt }, kind = kindOf(w), f = (n) => field(w, n);
  const P = (p, extra) => ({ lat: p.lat, lon: p.lon, alt: w.alt, ...extra });
  if (kind === 'orbit') return { pts: [P(at, { action: 'POSHOLD_TIME', p1: Math.round(f('time')) })] };
  if (kind === 'race' || kind === 'climbhold') {
    // The fix is where the inbound leg ends. Turn there, fly the outbound leg, turn again, come back.
    const c = f('course'), s = f('side'), leg = f('leg'), r = f('width') / 2, side = c + 90 * s;
    const fix = at, abeam = offset(fix, side, 2 * r), far = offset(abeam, c + 180, leg), start = offset(far, side + 180, 2 * r);
    // each end is a half circle, drawn with enough points that the aircraft flies it as one smooth turn
    const steps = clampN(Math.floor(Math.PI * r / 40), 2, 6);
    const turn = (from, first) => { const centre = offset(from, side, r); return Array.from({ length: steps - 1 }, (_, k) => offset(centre, first + 180 * (k + 1) / steps * s, r)); };
    const pts = [fix, ...turn(fix, side + 180), abeam, far, ...turn(start, side), start].map((p) => P(p));
    if (kind === 'climbhold') return { pts: [...pts, P(fix)] }; // one lap: heightPoints flies as many as the height needs
    const laps = f('laps');
    // INAV repeats a stretch with a jump. After the last lap, carry on to the fix once more and leave from it.
    if (laps > 1) pts.push({ jump: { to: 0, times: laps - 1 } });
    pts.push(P(fix));
    return { pts, laps };
  }
  if (kind === 'survey') {
    const c = f('course'), len = f('len'), across = f('across');
    const n = clampN(Math.floor(across / f('spacing') + 1e-6) + 1, 2, 60), gap = across / (n - 1), pts = [];
    for (let i = 0; i < n; i++) {
      const mid = offset(at, c + 90, i * gap - across / 2), ends = [offset(mid, c + 180, len / 2), offset(mid, c, len / 2)];
      if (i % 2) ends.reverse();
      pts.push(P(ends[0]), P(ends[1]));
    }
    return { pts };
  }
  if (kind === 'square') { // IAMSAR expanding square: legs of 1,1,2,2,3,3... spacings, turning 90 degrees each time
    const pts = [P(at)]; let p = at;
    for (let i = 0; i < f('legs'); i++) { p = offset(p, f('course') + 90 * i * f('side'), (Math.floor(i / 2) + 1) * f('spacing')); pts.push(P(p)); }
    return { pts };
  }
  if (kind === 'sector') { // IAMSAR sector search: three triangles through the datum, 120 degrees at every turn
    const c = f('course'), s = f('side'), r = f('radius'), pts = [P(at)];
    for (let k = 0; k < 3; k++) {
      const out = c + k * 120 * s, a = offset(at, out, r), b = offset(a, out + 120 * s, r);
      pts.push(P(a), P(b), P(at));
    }
    return { pts };
  }
  if (kind === 'approach') { // downwind past the touchdown point, base, then final down to it. `alt` is the circuit height.
    const c = f('course'), s = f('side'), final = f('final'), side = c + 90 * s, width = f('width'), h = w.alt;
    const turnIn = offset(at, c + 180, final);
    return { pts: [
      { ...offset(at, side, width), alt: h },
      { ...offset(turnIn, side, width), alt: h * 0.75 },
      { ...turnIn, alt: h * 0.5 },
      { lat: at.lat, lon: at.lon, alt: 0, action: 'LAND' },
    ] };
  }
  return { pts: [P(at)] };
}

// An item that changes height while going round (circles, or a holding pattern): arrive at the height the route already
// has, then go round, gaining or losing height evenly, until at the item's own. As many turns as that takes at an easy
// rate. `before` is where the flight comes from.
function heightPoints(w, before, home, opt) {
  const speed = opt.speed || 18, r = opt.loiter || 75, at = { lat: w.lat, lon: w.lon }, side = field(w, 'side'), hold = kindOf(w) === 'climbhold';
  const from = before && metres(at, before) > 1 ? bearing(at, before) : before?.from ?? 180;
  const lap = hold ? shape(w).pts : null, along = [0];
  if (lap) for (let j = 1; j < lap.length; j++) along.push(along[j - 1] + metres(lap[j - 1], lap[j]));
  const round = lap ? along[along.length - 1] : 2 * Math.PI * r;
  let alt = before ? before.alt : w.alt;
  // straight from the launch: climb gently on the way there, not round it at ground level
  if (before && home && before.alt === 0 && metres(home, before) < 1) alt = Math.min(w.alt, metres(home, lap ? at : offset(at, from, r)) * 0.14);
  const rise = w.alt - alt, lim = vsLimits({ speed, weight: opt.weight, amps: opt.amps });
  const blow = opt.wind?.at ? opt.wind.at(w.lat, w.lon, w.alt).speed : opt.wind?.speed || 0; // downwind, there is less time for it
  const angle = rise > 0 ? Math.min(12, (opt.climb || 20) * 0.9) : 10;
  const rate = Math.max(0.5, Math.min(rise > 0 ? lim.climbLow * 0.6 : lim.diveLow * 0.7, speed * Math.tan(angle * RAD)) * speed / (speed + blow));
  const turns = clampN(Math.ceil(Math.abs(rise) / (rate * round / speed)), 1, hold ? 6 : 12);
  const height = (f) => Math.round((alt + rise * f) * 10) / 10;
  if (!lap) return Array.from({ length: turns * 8 + 1 }, (_, j) => ({ ...offset(at, from + side * j * 45, r), alt: height(j / (turns * 8)) }));
  const out = [{ lat: lap[0].lat, lon: lap[0].lon, alt: height(0) }];
  for (let t = 0; t < turns; t++) for (let j = 1; j < lap.length; j++) out.push({ lat: lap[j].lat, lon: lap[j].lon, alt: height((t + along[j] / round) / turns) });
  return out;
}

// Replace a sharp corner between `a`, `b` and `c` with points round an arc of radius `r` (a fly-by turn, as an airliner's
// navigator flies it). Returns null where there is no room or no need. Never uses more than 45% of either leg.
function flyBy(a, b, c, r) {
  const inCourse = bearing(a, b), turn = wrap180(bearing(b, c) - inCourse), angle = Math.abs(turn);
  if (angle < 25 || angle > 150) return null;
  const tan = Math.tan(angle / 2 * RAD), d = Math.min(r * tan, 0.45 * metres(a, b), 0.45 * metres(b, c)), radius = d / tan;
  const steps = Math.min(Math.ceil(angle / 30), Math.floor(radius * angle * RAD / 25)); // points closer than 25 m only confuse the aircraft
  if (d < 15 || steps < 1) return null;
  const sign = Math.sign(turn), start = offset(b, inCourse + 180, d), centre = offset(start, inCourse + 90 * sign, radius);
  return Array.from({ length: steps + 1 }, (_, k) => ({ ...offset(centre, inCourse - 90 * sign + sign * angle * k / steps, radius), alt: b.alt }));
}

// The separate end point, if this route finishes at one (a landing circuit ends the flight first).
const endOf = (plan) => (!plan.rth && plan.end && !(plan.wps.length && kindOf(plan.wps[plan.wps.length - 1]) === 'approach') ? plan.end : null);
const cleanEnd = (e) => (e && Number.isFinite(e.lat) && Number.isFinite(e.lon) && Math.abs(e.lat) <= 85 && Math.abs(e.lon) <= 180 && Number.isFinite(e.alt) ? { lat: e.lat, lon: e.lon, alt: clampN(e.alt, -500, 10000) } : null);

// ---- Compile: the whole plan as INAV mission items, and as the track flown over the ground ----
// opt: {speed (m/s), bank (deg), loiter (m, the flight controller's circle radius)}
// items: {action, lat, lon, alt, p1, p2, item}. path: {a, b, to (item index, -1 = the way home), end (b is where the item is reached)}.
function compile(plan, opt = {}) {
  const { home, wps } = plan, speed = opt.speed || 18, bank = opt.bank || 35, loiter = opt.loiter || 75;
  const radius = turnRadius(speed, bank), end = endOf(plan), shapes = wps.map(shape), notes = [];
  // the stretch of points that may be rounded: ordinary waypoints between two other points
  const flat = []; shapes.forEach((s, i) => s.pts.forEach((p) => flat.push({ p, i })));
  const geo = (k) => (flat[k] && !flat[k].p.jump ? flat[k].p : null);
  const arcs = new Map();
  if (plan.smooth) flat.forEach(({ p, i }, k) => {
    if (kindOf(wps[i]) !== 'wp' || p.action) return;
    const before = k ? geo(k - 1) : home && { ...home, alt: 0 }, after = geo(k + 1) || (k === flat.length - 1 ? (plan.rth ? home && { ...home, alt: p.alt } : end) : null);
    const pts = before && after && flyBy(before, p, after, radius);
    if (pts) arcs.set(k, pts);
  });

  const items = [], path = [], counts = wps.map(() => 0);
  let prev = home ? { lat: home.lat, lon: home.lon, alt: 0 } : null, k = 0, extra = 0;
  const fly = (b, to, end) => { if (prev) path.push({ a: prev, b, to, end }); prev = b; };
  const circle = (c, to, turns) => { // the circle flown round a point, for the terrain check and the pictures
    const from = prev && metres(prev, c) > 1 ? bearing(c, prev) : 0, start = offset(c, from, loiter);
    fly({ ...start, alt: c.alt }, to, false);
    for (let j = 1; j <= 24; j++) fly({ ...offset(c, from + j * 15 * turns, loiter), alt: c.alt }, to, false);
  };
  shapes.forEach((s, i) => {
    const firstItem = items.length;
    s.pts.forEach((p, j) => {
      const list = arcs.get(k++);
      if (j && isHeight(wps[i])) return; // heightPoints flies the whole item from its first point
      if (p.jump) { items.push({ action: 'JUMP', lat: 0, lon: 0, alt: 0, p1: firstItem + p.jump.to + 1, p2: p.jump.times, item: i }); extra += p.jump.times; return; }
      const points = isHeight(wps[i]) ? heightPoints(wps[i], prev && { lat: prev.lat, lon: prev.lon, alt: prev.alt, from: path.length ? bearing(prev, path[path.length - 1].a) : null }, home, opt) : list || [p];
      points.forEach((q, n) => {
        items.push({ action: p.action || 'WAYPOINT', lat: q.lat, lon: q.lon, alt: q.alt, p1: p.p1 || 0, p2: 0, item: i }); counts[i]++;
        // "reached" is the middle of a rounded corner, or an item's own point
        const reached = kindOf(wps[i]) === 'wp' || kindOf(wps[i]) === 'over' ? n === Math.floor(points.length / 2) : isHeight(wps[i]) ? n === points.length - 1 : j === 0 && kindOf(wps[i]) !== 'approach';
        fly({ lat: q.lat, lon: q.lon, alt: q.alt }, i, reached || (kindOf(wps[i]) === 'approach' && p.action === 'LAND'));
      });
      if (p.action === 'POSHOLD_TIME') { const hold = prev; circle(hold, i, 1); prev = hold; }
    });
  });

  const last = wps.length ? wps[wps.length - 1] : null, lands = last && kindOf(last) === 'approach';
  const laps = lapsOf(plan);
  let lapItems = 0;
  if (items.length && laps !== 1 && !lands) {
    // INAV cannot jump to the point right before the jump, so there must be at least two waypoints ahead of it
    const firstGeo = items.findIndex((x) => x.action !== 'JUMP');
    if (items.length - firstGeo >= 2) { items.push({ action: 'JUMP', lat: 0, lon: 0, alt: 0, p1: firstGeo + 1, p2: laps ? laps - 1 : -1, item: -1 }); lapItems = 1; }
    else notes.push('Add a second waypoint to fly laps');
  }
  if (wps.some((w, i) => kindOf(w) === 'approach' && i < wps.length - 1)) notes.push('A landing circuit ends the flight: nothing after it is flown');
  if (items.length && lapItems && laps !== 1 && path.length) { // show the leg that starts the next lap
    const first = path[0].b;
    path.push({ a: prev, b: first, to: -2, end: false });
  }
  if (items.length && plan.rth && !lands && !(lapItems && laps === 0)) {
    items.push({ action: 'RTH', lat: 0, lon: 0, alt: 0, p1: plan.land ? 1 : 0, p2: 0, item: -1 });
    if (home && prev) fly({ lat: home.lat, lon: home.lon, alt: prev.alt }, -1, true);
  }
  const endless = lapItems && laps === 0;
  if (end && items.length && endless) notes.push('With endless laps the end point is never reached');
  if (end && items.length && !endless) {
    items.push({ action: plan.land ? 'LAND' : 'POSHOLD_UNLIM', lat: end.lat, lon: end.lon, alt: end.alt, p1: 0, p2: 0, item: -1 });
    fly({ lat: end.lat, lon: end.lon, alt: end.alt }, -1, true);
  }
  // a route that just ends, at its last waypoint or its end point: the aircraft circles there
  const circles = items.length && !lands && !endless && !plan.rth && !(end && plan.land);
  if (circles && home && prev) { // checked against the ground, but not part of the flight's distance or time
    const from = path.length;
    circle(prev, end ? -1 : wps.length - 1, 1);
    for (const l of path.slice(from)) l.after = true;
  }
  return { items, path, counts, notes, radius, laps: lapItems ? laps : 1, lands: !!lands, circles: !!circles };
}

// ---- The route as it will be flown, for the simulator: the mission items run in order, jumps and circles and all ----
// Returns points {lat,lon,alt,item} (item: which planned item, -1 = going home). Endless laps and circles are flown a few times.
function flightTrack(plan, opt = {}) {
  const { items, circles } = compile(plan, opt), { home } = plan, loiter = opt.loiter || 75, speed = opt.speed || 18;
  if (!home || !items.length) return [];
  const out = [{ lat: home.lat, lon: home.lon, alt: 0, item: 0 }], left = new Map();
  const fly = (p, item) => out.push({ lat: p.lat, lon: p.lon, alt: p.alt, item });
  const around = (c, item, turns) => {
    const prev = out[out.length - 1], from = metres(prev, c) > 1 ? bearing(c, prev) : 0;
    for (let j = 0; j <= 24 * turns; j++) fly({ ...offset(c, from + j * 15, loiter), alt: c.alt }, item);
  };
  for (let k = 0, n = 0; k < items.length && n < 4000; k++, n++) {
    const it = items[k];
    if (it.action === 'JUMP') {
      const times = it.p2 < 0 ? 2 : it.p2, done = left.get(k) || 0;
      if (done < times) { left.set(k, done + 1); k = it.p1 - 2; } else left.delete(k);
      continue;
    }
    if (it.action === 'RTH') {
      const last = out[out.length - 1];
      fly({ lat: home.lat, lon: home.lon, alt: last.alt }, -1);
      if (it.p1) fly({ lat: home.lat, lon: home.lon, alt: 0 }, -1);
      continue;
    }
    fly(it, it.item);
    if (it.action === 'LAND' && it.item < 0) fly({ lat: it.lat, lon: it.lon, alt: opt.endGround || 0 }, -1); // down at the end point
    if (it.action === 'POSHOLD_TIME') around(it, it.item, Math.max(1, Math.min(8, Math.round(it.p1 * speed / (2 * Math.PI * loiter)))));
  }
  if (circles) around({ ...out[out.length - 1] }, endOf(plan) ? -1 : plan.wps.length - 1, 2);
  return out;
}

// ---- How well a flight is keeping to its route ----
// `track` is what flightTrack made. `pos` is {lat,lon,alt}; `course` (degrees, or null when not moving) and `last` (the index
// found the time before) settle which leg is meant where the route crosses or doubles back on itself.
// Returns {index, off (metres, + is right of the route), above (metres), item (what this leg leads to), toGo (metres to it)}.
function follow(track, pos, course = null, last = -1) {
  const kx = R_M * Math.cos(pos.lat * RAD), xy = (p) => [(p.lon - pos.lon) * kx, (p.lat - pos.lat) * R_M];
  let best = null;
  for (let i = 1; i < track.length; i++) {
    const [ax, ay] = xy(track[i - 1]), [bx, by] = xy(track[i]), dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    if (len2 < 1) continue;
    const t = clampN(-(ax * dx + ay * dy) / len2, 0, 1), px = ax + dx * t, py = ay + dy * t, d = Math.hypot(px, py);
    const against = course != null && Math.abs(wrap180(course - bearing(track[i - 1], track[i]))) > 100;
    const score = d + (against ? 80 : 0) + (last >= 0 && (i < last - 2 || i > last + 8) ? 50 : 0);
    if (!best || score < best.score) best = { score, i, t, d, side: dx * -ay - dy * -ax > 0 ? -1 : 1 };
  }
  if (!best) return null;
  const a = track[best.i - 1], b = track[best.i];
  let toGo = metres(pos, b), k = best.i;
  while (k + 1 < track.length && track[k + 1].item === b.item) { toGo += metres(track[k], track[k + 1]); k++; }
  return { index: best.i, off: best.d * best.side, above: (pos.alt || 0) - (a.alt + (b.alt - a.alt) * best.t), item: b.item, toGo };
}

// Fewer waypoints for the same shape: ordinary waypoints that are within `tolerance` metres of the line their neighbours
// make are dropped (Ramer-Douglas-Peucker, in three dimensions). Patterns are kept. Returns the new list.
function simplify(wps, tolerance) {
  const lat0 = wps.length ? wps[0].lat : 0;
  const xyz = wps.map((w) => [w.lon * R_M * Math.cos(lat0 * RAD), w.lat * R_M, w.alt]);
  const off = (p, a, b) => {
    const ab = b.map((v, i) => v - a[i]), ap = p.map((v, i) => v - a[i]), len = ab.reduce((s, v) => s + v * v, 0);
    const t = len ? clampN(ab.reduce((s, v, i) => s + v * ap[i], 0) / len, 0, 1) : 0;
    return Math.hypot(...ap.map((v, i) => v - ab[i] * t));
  };
  const keep = new Set(wps.map((w, i) => (kindOf(w) !== 'wp' || i === 0 || i === wps.length - 1 ? i : -1)).filter((i) => i >= 0));
  const split = (a, b) => {
    let far = -1, most = tolerance;
    for (let i = a + 1; i < b; i++) { const d = off(xyz[i], xyz[a], xyz[b]); if (d > most) { most = d; far = i; } }
    if (far >= 0) { keep.add(far); split(a, far); split(far, b); }
  };
  const fixed = [...keep].sort((a, b) => a - b);
  for (let k = 1; k < fixed.length; k++) split(fixed[k - 1], fixed[k]);
  return wps.filter((_, i) => keep.has(i));
}

// ---- Wind: the heading that holds a course, and the speed over the ground (null if the wind is too strong to make any) ----
function windTriangle(course, tas, windFrom, windSpeed) {
  const a = (windFrom - course) * RAD, cross = windSpeed * Math.sin(a), head = windSpeed * Math.cos(a);
  if (!(tas > 0) || Math.abs(cross) >= tas) return { heading: course, gs: null };
  const wca = Math.asin(cross / tas), gs = tas * Math.cos(wca) - head;
  return { heading: wrap360(course + wca / RAD), gs: gs > 0.5 ? gs : null };
}

// ---- Terrain clearance, climb and descent, wind and time along the compiled track ----
// `ground(lat,lon)` gives metres above sea level, or null while it is not known.
// A leg's status is 'hit' (into the ground), 'low' (under minClear), 'unknown' (elevation missing) or 'ok'.
// Being low is expected (`excused`) right at the launch point, on the first climb while the aircraft has not yet reached
// minClear (as long as the ground there is no higher than where it took off), and on the final approach to a landing.
function analyse(plan, ground, minClear = 30, step = 30, opt = {}) {
  const g0 = plan.home ? ground(plan.home.lat, plan.home.lon) : null;
  const route = compile(plan, opt), res = { homeElev: g0, legs: [], per: [], length: 0, time: 0, minClear: null, unknown: false, route, maxFromHome: 0, stalled: false };
  const speed = opt.speed || 18, wind = opt.wind || { from: 0, speed: 0 }, climbMax = opt.climb || 20, diveMax = opt.dive || 15;
  if (!plan.home || !plan.wps.length) return res;
  let along = 0; // distance along the drawn track, for the side view
  route.path.forEach((leg, index) => {
    const len = metres(leg.a, leg.b), n = Math.max(1, Math.min(600, Math.ceil(len / step))), samples = [];
    const item = leg.to >= 0 ? plan.wps[leg.to] : null, landing = item && kindOf(item) === 'approach' && leg.b.alt < minClear;
    let min = null, unknown = g0 == null, hit = false;
    for (let k = 0; k <= n; k++) {
      const f = k / n, lat = leg.a.lat + (leg.b.lat - leg.a.lat) * f, lon = leg.a.lon + (leg.b.lon - leg.a.lon) * f;
      const alt = leg.a.alt + (leg.b.alt - leg.a.alt) * f, g = ground(lat, lon);
      const clear = g == null || g0 == null ? null : g0 + alt - g;
      const excused = metres(plan.home, { lat, lon }) < ON_LAUNCH || (landing && clear != null && clear > -3) ||
        (index === 0 && leg.b.alt >= minClear && alt < minClear && g != null && g0 != null && g - g0 <= 3);
      samples.push({ d: along + len * f, lat, lon, alt, ground: g, clear, excused });
      if (clear == null) { unknown = true; continue; }
      if (excused) continue;
      if (min == null || clear < min) min = clear;
      if (clear <= 0) hit = true;
    }
    const status = hit ? 'hit' : min != null && min < minClear ? 'low' : unknown ? 'unknown' : 'ok';
    const course = bearing(leg.a, leg.b);
    // A forecast's wind changes along the way and with height (wind.at), so the leg is timed piece by piece.
    const pieces = wind.at ? Math.max(1, Math.min(24, Math.ceil(len / 150))) : 1;
    let w = null, spent = 0, stuck = false, blow = 0, gust = 0;
    for (let k = 0; k < pieces; k++) {
      const f = (k + 0.5) / pieces;
      const here = wind.at ? wind.at(leg.a.lat + (leg.b.lat - leg.a.lat) * f, leg.a.lon + (leg.b.lon - leg.a.lon) * f, leg.a.alt + (leg.b.alt - leg.a.alt) * f) : wind;
      const t = windTriangle(course, speed, here.from, here.speed);
      if (k === pieces >> 1) w = t;
      if (t.gs) spent += len / pieces / t.gs; else stuck = true;
      blow = Math.max(blow, here.speed); gust = Math.max(gust, here.gust || here.speed);
    }
    const rise = leg.b.alt - leg.a.alt, slope = len > 1 ? Math.atan2(rise, len) / RAD : 0;
    const steep = slope > climbMax ? 'climb' : -slope > diveMax && !landing ? 'descent' : '';
    const time = len < 0.5 ? 0 : stuck ? null : spent;
    if (time == null) res.stalled = true;
    res.legs.push({ ...leg, len, start: along, min, status, samples, bearing: course, heading: w.heading, gs: time ? len / time : w.gs, time, slope, steep, blow, gust });
    along += len;
    if (!leg.after) { res.length += len; res.time += time || 0; }
    res.maxFromHome = Math.max(res.maxFromHome, metres(plan.home, leg.b));
    if (min != null && (res.minClear == null || min < res.minClear)) res.minClear = min;
    if (unknown) res.unknown = true;
  });
  // Totals for each item, with what the track does not draw: a holding pattern's extra laps and a timed circle's time.
  const sum = (legs, k) => legs.reduce((s, l) => s + (l[k] || 0), 0);
  let clock = 0;
  res.per = plan.wps.map((w, i) => {
    const mine = res.legs.filter((l) => l.to === i), kind = kindOf(w);
    const counted = mine.filter((l) => !l.after);
    let len = sum(counted, 'len'), time = sum(counted, 'time');
    if (kind === 'race') { const laps = field(w, 'laps'), lap = mine.slice(1, shape(w).pts.filter((p) => !p.jump).length); len += (laps - 1) * sum(lap, 'len'); time += (laps - 1) * sum(lap, 'time'); }
    if (kind === 'orbit') time += field(w, 'time') - sum(counted.slice(-25), 'time'); // the drawn circle is one turn; the hold lasts as long as asked
    const reach = mine.findIndex((l) => l.end), eta = clock + sum(mine.slice(0, reach + 1), 'time');
    res.time += time - sum(counted, 'time'); res.length += len - sum(counted, 'len'); clock += time;
    const worst = ['hit', 'low', 'unknown', 'ok'].find((s) => mine.some((l) => l.status === s)) || 'ok';
    const mins = mine.map((l) => l.min).filter((m) => m != null);
    return { len, time, eta, status: worst, min: mins.length ? Math.min(...mins) : null, in: mine[0] || null, steep: mine.find((l) => l.steep)?.steep || '' };
  });
  if (route.laps > 1) {
    const lap = res.legs.filter((l, i) => i > 0 && l.to !== -1 && !l.after);
    res.time += (route.laps - 1) * lap.reduce((s, l) => s + (l.time || 0), 0); res.length += (route.laps - 1) * lap.reduce((s, l) => s + l.len, 0);
  }
  return res;
}

// Raise items until `shortOf` (how far a point on the track is below where it has to be, m) is satisfied everywhere.
// Only raises. Returns how many items changed, or -1 while the ground under the route is not all known.
function raise(plan, ground, agl, opt, prepare, shortOf) {
  const end = endOf(plan), all = end ? [...plan.wps, end] : plan.wps, before = all.map((w) => w.alt);
  for (let pass = 0; pass < 40; pass++) {
    const r = analyse(plan, ground, agl, 30, opt);
    if (r.unknown) { all.forEach((w, i) => (w.alt = before[i])); return -1; }
    const cap = prepare(r), need = all.map(() => 0);
    for (const leg of r.legs) {
      const short = leg.samples.reduce((m, s) => Math.max(m, shortOf(s, leg)), 0);
      if (!(short > 0.5)) continue;
      // the leg is held up by the item it arrives at, and by the one it came from
      const i = leg.to >= 0 ? leg.to : end && leg.to === -1 ? plan.wps.length : plan.wps.length - 1;
      need[i] = Math.max(need[i], short);
      if (i > 0) need[i - 1] = Math.max(need[i - 1], short);
    }
    let moved = false;
    need.forEach((m, i) => {
      if (!m) return;
      const alt = Math.min(cap, Math.ceil((all[i].alt + m) / 5) * 5);
      if (alt > all[i].alt) { all[i].alt = alt; moved = true; }
    });
    if (!moved) break;
  }
  return all.filter((w, i) => w.alt !== before[i]).length;
}
// New heights so that nothing on the route is under `agl` above the ground.
const fixHeights = (plan, ground, agl, opt = {}) => raise(plan, ground, agl, opt, () => 6000, (s) => (s.excused ? 0 : agl - s.clear));
// New heights so that the launch point can see the route over the terrain. A landing circuit's way down is left alone,
// and nothing is raised far past the highest height that would be seen: a climb out close under a ridge cannot be.
function fixSight(plan, ground, agl, opt = {}) {
  return raise(plan, ground, agl, opt, (r) => Math.min(6000, Math.ceil((sightLines(plan, r, ground).top + 30) / 5) * 5),
    (s, leg) => (!s.hidden || (leg.to >= 0 && kindOf(plan.wps[leg.to]) === 'approach' && s.alt < agl) ? 0 : s.seen - s.alt + 2));
}

// The route flown the other way round. Patterns keep their own shape.
function reverse(plan) { plan.wps.reverse(); }

// ---- Airspace: which areas (GeoJSON features, polygons) the track enters ----
function inRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function crosses(features, legs) {
  const out = [];
  for (const f of features) {
    const g = f.geometry || {}, polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    const bb = f.properties?.bb;
    const inside = (s) => (!bb || (s.lon >= bb[0] && s.lat >= bb[1] && s.lon <= bb[2] && s.lat <= bb[3])) &&
      polys.some((p) => inRing(s.lon, s.lat, p[0]) && !p.slice(1).some((hole) => inRing(s.lon, s.lat, hole)));
    let leg = null, highest = null; // highest = the most height above ground the track has while inside
    const near = (l) => !bb || (Math.max(l.a.lon, l.b.lon) >= bb[0] && Math.min(l.a.lon, l.b.lon) <= bb[2] && Math.max(l.a.lat, l.b.lat) >= bb[1] && Math.min(l.a.lat, l.b.lat) <= bb[3]);
    for (const l of legs) if (near(l)) for (const s of l.samples) if (inside(s)) { leg = leg || l; if (s.clear != null) highest = Math.max(highest ?? s.clear, s.clear); }
    if (leg) out.push({ props: f.properties || {}, leg, highest });
  }
  return out;
}

// ---- What the aircraft itself can manage ----
// ZOHD Altus (980 mm, twin 2204 motors, 4S). Published by its sellers: 1200 g most at take-off, 70 km/h on about 5 A,
// at least 30 km/h, 120 km/h flat out. NOT published, and estimated here: the power it can put into a climb, the power
// curve either side of cruise, and the propeller efficiency (which also sets how steeply it can come down).
const ALTUS = { name: 'ZOHD Altus', maxMass: 1.2, refMass: 0.95, minSpeed: 30 / 3.6, maxSpeed: 120 / 3.6, cruise: 70 / 3.6, cruiseAmps: 5,
  cells: 4, maxPower: 220, idle: 5, bestSpeed: 13, eta: 0.55, usable: 0.8 };

// Checks a route that `analyse` has worked out against an airframe. cfg: {speed, bank, loiter, wind:{speed},
// weight (g), packs, mah (each, wired in parallel), amps (current at cruise), extra (watts for video and electronics),
// sigma (air density against standard), derate (share of the battery there is in the cold)}. Item numbers are leg.to (-1 = the last leg).
function perform(plan, res, cfg = {}, air = ALTUS) {
  const speed = cfg.speed || 18, bank = clampN(cfg.bank || 35, 5, 60), loiter = cfg.loiter || 75;
  const blowAt = (p) => (cfg.wind?.at ? cfg.wind.at(p.lat, p.lon, p.alt || 0).speed : cfg.wind?.speed || 0);
  const sigma = cfg.sigma || 1, derate = cfg.derate || 1, extra = cfg.extra || 0; // thin air flies less well, thick air better
  const mass = (cfg.weight || air.refMass * 1000) / 1000, heavy = mass / air.refMass, volts = air.cells * 3.7;
  // level flight power: drag that grows with speed, and lift's drag that grows with weight and load and falls with speed
  const a = ((cfg.amps || air.cruiseAmps) * volts - air.idle) / (air.cruise ** 3 + 3 * air.bestSpeed ** 4 / air.cruise), b = 3 * a * air.bestSpeed ** 4;
  const motor = (n = 1) => air.idle + a * sigma * speed ** 3 + b / sigma * (heavy * n) ** 2 / speed, level = (n = 1) => motor(n) + extra;
  const load = 1 / Math.cos(bank * RAD), slowest = air.minSpeed * Math.sqrt(heavy * load / sigma);
  const climbMax = Math.max(0, air.maxPower - motor()) * air.eta / (mass * G), sink = (motor() - air.idle) * air.eta / (mass * G);
  const out = { name: air.name, mass, maxMass: air.maxMass, slowest, fastest: air.maxSpeed, climbMax, sink,
    speed: speed < slowest || speed > air.maxSpeed ? 'hit' : speed < slowest * 1.25 ? 'low' : 'ok',
    climb: { hit: new Set(), low: new Set() }, dive: { hit: new Set(), low: new Set() }, turns: new Set(), circles: null };

  let energy = 0, timed = 0;
  for (const leg of res.legs) {
    if (!(leg.time > 0)) continue;
    const vz = (leg.b.alt - leg.a.alt) / leg.time, item = leg.to >= 0 ? plan.wps[leg.to] : null, kind = item ? kindOf(item) : 'wp';
    // a metre or two over a very short leg is nothing the aircraft has to work at
    if (Math.abs(leg.b.alt - leg.a.alt) > 5 && kind !== 'approach') {
      if (vz > climbMax) out.climb.hit.add(leg.to); else if (vz > climbMax * 0.7) out.climb.low.add(leg.to);
      else if (-vz > sink * 2) out.dive.hit.add(leg.to); else if (-vz > sink) out.dive.low.add(leg.to);
    }
    if (leg.after) continue;
    const circling = kind === 'orbit' || kind === 'race' || isHeight(item || {});
    energy += (clampN(motor(circling ? load : 1) + mass * G * vz / air.eta, air.idle, air.maxPower) + extra) * leg.time; timed += leg.time;
  }
  const watts = timed ? energy / timed : level();
  out.wh = watts * res.time / 3600;
  out.usableWh = volts * (cfg.packs || 2) * (cfg.mah || 1300) / 1000 * air.usable * derate;
  out.used = out.wh / out.usableWh;
  out.cruiseMin = out.usableWh / level() * 60;
  out.cruiseKm = out.cruiseMin * 60 * speed / 1000;

  // Turns. Downwind the ground goes by fastest, so that is where a turn needs the most room.
  const needs = (radius, blow) => Math.atan((speed + blow) ** 2 / (G * radius)) / RAD;
  const circle = (what, radius, at) => { const blow = blowAt(at), need = needs(radius, blow); if (need > bank + 2 && !(out.circles && out.circles.need >= need)) out.circles = { what, need, radius, fits: (speed + blow) ** 2 / (G * Math.tan(bank * RAD)) }; };
  plan.wps.forEach((w, i) => {
    if (kindOf(w) === 'orbit' || kindOf(w) === 'spiral' || (res.route.circles && i === plan.wps.length - 1 && !endOf(plan))) circle('circle', loiter, w);
    if (kindOf(w) === 'race' || kindOf(w) === 'climbhold') circle('hold', field(w, 'width') / 2, w);
  });
  if (res.route.circles && endOf(plan)) circle('circle', loiter, endOf(plan));
  const pts = plan.home ? [{ lat: plan.home.lat, lon: plan.home.lon, to: -1 }] : [];
  plan.wps.forEach((w, i) => { for (const p of shape(w).pts) if (!p.jump) pts.push({ lat: p.lat, lon: p.lon, alt: p.alt, to: i, hold: kindOf(w) === 'race' || isHeight(w) }); });
  const end = endOf(plan);
  if (end) pts.push({ ...end, to: -1 }); else if (plan.rth && plan.home) pts.push({ ...plan.home, to: -1 });
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i - 1], q = pts[i], r = pts[i + 1], before = metres(p, q), after = metres(q, r);
    if (q.hold || before < 1 || after < 1) continue;
    const turn = Math.abs(wrap180(bearing(q, r) - bearing(p, q)));
    // the turn has to start and finish within half of each leg
    if (turn >= 30 && needs(Math.min(before, after) / 2 / Math.tan(Math.min(turn, 150) / 2 * RAD), blowAt(q)) > bank + 2) out.turns.add(q.to);
  }
  return out;
}

// How fast the aircraft can sensibly go up and come down (m/s), as the flight check judges it: cautious above 'climbLow',
// more than it has above 'climbHit'; faster than it glides above 'diveLow', diving above 'diveHit'. Same cfg as perform.
function vsLimits(cfg = {}, air = ALTUS) {
  const speed = cfg.speed || 18, mass = (cfg.weight || air.refMass * 1000) / 1000, sigma = cfg.sigma || 1;
  const a = ((cfg.amps || air.cruiseAmps) * air.cells * 3.7 - air.idle) / (air.cruise ** 3 + 3 * air.bestSpeed ** 4 / air.cruise), b = 3 * a * air.bestSpeed ** 4;
  const motor = air.idle + a * sigma * speed ** 3 + b / sigma * (mass / air.refMass) ** 2 / speed;
  const climb = Math.max(0, air.maxPower - motor) * air.eta / (mass * G), sink = (motor - air.idle) * air.eta / (mass * G);
  return { climbLow: climb * 0.7, climbHit: climb, diveLow: sink, diveHit: sink * 2 };
}

// ---- A flight with weight to it, for the simulator ----
// Flies `track` (from flightTrack) as an autopilot would a small aircraft: hand launched, it gathers speed, rolls at a
// limited rate, turns only as its bank allows, takes time to start and stop climbing, and is carried by the wind.
// o: {speed, bank (deg), climbDeg, diveDeg, climbMax, sinkMax (m/s), loiter (m), wind(lat,lon,alt)->{from,speed}, endGround (m)}
// Returns {total (s), at(t)}: at gives {lat,lon,alt,hdg,crs (deg, running on past 360),roll,pitch (rad),gs,as,vz,thr,k}.
function flySim(track, o = {}) {
  const speed = o.speed || 18, bank = clampN(o.bank || 35, 5, 60) * RAD, loiter = o.loiter || 75, STEP = 0.05, KEEP = 2;
  const home = track[0], kx = R_M * Math.cos(home.lat * RAD), P = track.map((p) => ({ x: (p.lon - home.lon) * kx, y: (p.lat - home.lat) * R_M, h: p.alt }));
  const cum = [0];
  for (let i = 1; i < P.length; i++) cum.push(cum[i - 1] + Math.hypot(P[i].x - P[i - 1].x, P[i].y - P[i - 1].y));
  const S = cum[cum.length - 1], end = P[P.length - 1], floor = Math.min(0, o.endGround || 0);
  // the point `d` metres along the track
  let hint = 1;
  const along = (d) => {
    d = clampN(d, 0, S);
    while (hint > 1 && cum[hint - 1] > d) hint--;
    while (hint < P.length - 1 && cum[hint] < d) hint++;
    const a = P[hint - 1], b = P[hint], f = cum[hint] > cum[hint - 1] ? (d - cum[hint - 1]) / (cum[hint] - cum[hint - 1]) : 1;
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, h: a.h + (b.h - a.h) * f };
  };
  const first = along(Math.min(S, 30));
  let x = 0, y = 0, h = 0, hdg = Math.atan2(first.x, first.y), crs = hdg, roll = 0, pitch = 0.12, v = Math.min(9, speed), vz = 0, thr = 100;
  let s = 0, k = 1, stuck = 0, finishing = false, wx = 0, wy = 0, gs = v;
  const rows = [], keep = () => rows.push([x, y, h, hdg / RAD, crs / RAD, roll, pitch, gs, v, vz, thr, k]);
  const unwrap = (to, from) => from + Math.atan2(Math.sin(to - from), Math.cos(to - from));
  const most = Math.min(4 * 3600, S / Math.max(2, speed * 0.4) + 600) / STEP;
  keep();
  for (let n = 1; n <= most; n++) {
    if (o.wind && (n - 1) % 20 === 0) { const w = o.wind(home.lat + y / R_M, home.lon + x / kx, h); wx = -w.speed * Math.sin(w.from * RAD); wy = -w.speed * Math.cos(w.from * RAD); }
    const vx = v * Math.sin(hdg) + wx, vy = v * Math.cos(hdg) + wy;
    gs = Math.hypot(vx, vy); crs = unwrap(Math.atan2(vx, vy), crs);
    const L = clampN(gs * 2.2, 30, 120);
    let aim, wantH, slope = 0;
    if (!finishing) {
      // how far along the route: the nearest point of the stretch just ahead, never going back
      let best = null;
      for (let i = Math.max(1, k); i < P.length && cum[i - 1] <= s + L * 0.75; i++) {
        const a = P[i - 1], b = P[i], dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
        const t = len2 ? clampN(((x - a.x) * dx + (y - a.y) * dy) / len2, 0, 1) : 1, d = Math.hypot(a.x + dx * t - x, a.y + dy * t - y), at = cum[i - 1] + Math.sqrt(len2) * t;
        if (at >= s - 0.01 && at <= s + L * 0.75 && (!best || d < best.d)) best = { d, at, i };
      }
      if (best && best.at > s + 0.05) { s = best.at; k = best.i; stuck = 0; } else if ((stuck += STEP) > 8) { s = Math.min(S, s + gs * STEP); k = Math.max(k, hint); }
      aim = along(s + L);
      wantH = along(s + gs * 1.2).h;
      slope = (along(s + gs * 2.2).h - along(s + gs * 0.2).h) / 2;
      if (s >= S - 2 || (s > S - L && Math.hypot(end.x - x, end.y - y) < 20)) { finishing = true; k = P.length - 1; }
    } else {
      // the route is flown; still high above where it ends, so circle down to it
      if (h <= end.h + 1.5) break;
      const around = Math.atan2(x - end.x, y - end.y) + 40 * RAD;
      aim = { x: end.x + loiter * Math.sin(around), y: end.y + loiter * Math.cos(around) };
      wantH = end.h; slope = 0;
    }
    // steer for a point ahead on the route (L1 guidance), banking no faster than an aircraft can roll
    const reach = Math.max(15, Math.hypot(aim.x - x, aim.y - y)), off = Math.atan2(Math.sin(Math.atan2(aim.x - x, aim.y - y) - crs), Math.cos(Math.atan2(aim.x - x, aim.y - y) - crs));
    const pull = 2 * gs * gs / reach * (Math.abs(off) > Math.PI / 2 ? Math.sign(off) || 1 : Math.sin(off));
    roll += clampN((clampN(Math.atan(pull / G), -bank, bank) - roll) / 0.4, -1.05, 1.05) * STEP;
    hdg += G * Math.tan(roll) / Math.max(7, v) * STEP;
    // climb and descent: limited by the aircraft, slower while still gathering speed, and never started at once
    const ready = clampN((v - 8) / Math.max(1, speed - 8), 0.15, 1);
    const up = Math.min(o.climbMax || 6, v * Math.sin((o.climbDeg || 20) * RAD)) * ready, down = Math.min(o.sinkMax || 7, v * Math.sin((o.diveDeg || 15) * RAD));
    const wantVz = clampN((wantH - h) / 2.5 + slope, -down, up);
    vz += clampN((wantVz - vz) / 1.2, -2.5, 2.5) * STEP;
    v = Math.max(7, v + clampN((speed - v) / 2.5 - G * vz / Math.max(8, v) * 0.2, -1.5, 2.5) * STEP);
    pitch += (Math.atan2(vz, Math.max(7, v)) + 0.035 + 0.05 * (1 / Math.cos(roll) - 1) - pitch) * (STEP / 0.4);
    thr += (clampN(45 + vz * 8 + (speed - v) * 5, 0, 100) - thr) * (STEP / 0.8);
    x += vx * STEP; y += vy * STEP; h += vz * STEP;
    if (h < floor) { h = floor; vz = Math.max(0, vz); }
    if (n % KEEP === 0) keep();
  }
  keep();
  const DT = STEP * KEEP, total = (rows.length - 1) * DT;
  const at = (t) => {
    const i = clampN(t / DT, 0, rows.length - 1), a = rows[Math.floor(i)], b = rows[Math.ceil(i)], f = i - Math.floor(i), m = (j) => a[j] + (b[j] - a[j]) * f;
    return { lat: home.lat + m(1) / R_M, lon: home.lon + m(0) / kx, alt: m(2), hdg: m(3), crs: m(4), roll: m(5), pitch: m(6), gs: m(7), as: m(8), vz: m(9), thr: m(10), k: b[11] };
  };
  return { total, at };
}

// Whether the launch point can see the aircraft over the terrain, everywhere along the route, final circle and all, as
// `analyse` worked out. Trees and buildings are not known. Marks each sample of each leg with `seen` (the lowest height
// above the launch point that could be seen there) and `hidden`. Returns {far (m), blocked (Set of leg.to),
// hidden (m of track out of sight), top (the highest `seen` among the hidden parts)}.
function sightLines(plan, res, ground) {
  const out = { far: res.maxFromHome, blocked: new Set(), hidden: 0, top: 0 }, g0 = res.homeElev;
  if (!plan.home || g0 == null) return out;
  const eye = g0 + 1.6;
  const lowest = (p) => {
    const d = metres(plan.home, p);
    if (d < 100) return -Infinity;
    const n = Math.min(150, Math.ceil(d / 40));
    let slope = -Infinity; // the steepest line from the pilot's eye that the ground calls for
    for (let i = 1; i < n; i++) {
      const f = i / n, g = ground(plan.home.lat + (p.lat - plan.home.lat) * f, plan.home.lon + (p.lon - plan.home.lon) * f);
      // the earth's curve hides a little too (with the usual bending of radio waves)
      if (g != null) slope = Math.max(slope, (g + (d * f) * (d * (1 - f)) / (2 * 6371000 * 4 / 3) - 1 - eye) / f);
    }
    return eye + slope - g0;
  };
  for (const leg of res.legs) {
    let seen = -Infinity;
    leg.samples.forEach((s, k) => {
      if (k % 2 === 0 || k === leg.samples.length - 1) seen = lowest(s); // every 60 m or so is enough
      s.seen = seen; s.hidden = s.alt < seen;
      if (!s.hidden) return;
      out.blocked.add(leg.to); out.top = Math.max(out.top, seen);
      if (!leg.after) out.hidden += leg.len / (leg.samples.length - 1);
    });
  }
  return out;
}

// ---- INAV mission files (the XML that INAV Configurator and mwp read and write) ----
const b64 = (s) => (typeof Buffer !== 'undefined' ? Buffer.from(s, 'utf8').toString('base64') : btoa(unescape(encodeURIComponent(s))));
const unb64 = (s) => (typeof Buffer !== 'undefined' ? Buffer.from(s, 'base64').toString('utf8') : decodeURIComponent(escape(atob(s))));
const itemXml = (m, i, last) => `<missionitem no="${i + 1}" action="${m.action}" lat="${m.lat ? m.lat.toFixed(7) : 0}" lon="${m.lon ? m.lon.toFixed(7) : 0}" alt="${Math.round(m.alt)}" parameter1="${m.p1}" parameter2="${m.p2}" parameter3="0" flag="${last ? 165 : 0}"/>`;
const itemsXml = (items) => items.map((m, i) => ' ' + itemXml(m, i, i === items.length - 1) + '\n').join('');

// The planner's own items ride along in a comment, so that a pattern comes back as a pattern. It is used only while the
// waypoints in the file are still exactly the ones it produces.
function toMission(plan, opt = {}) {
  const { items } = compile(plan, opt);
  const meta = plan.home ? ` <mwp home-x="${plan.home.lon.toFixed(7)}" home-y="${plan.home.lat.toFixed(7)}"/>\n` : '';
  const own = { wps: plan.wps.map(clean), end: cleanEnd(plan.end), rth: !!plan.rth, land: !!plan.land, laps: lapsOf(plan), smooth: !!plan.smooth, opt: { speed: opt.speed || 18, bank: opt.bank || 35, loiter: opt.loiter || 75 } };
  return '<?xml version="1.0" encoding="utf-8"?>\n<mission>\n <!-- hubplan:' + b64(JSON.stringify(own)) + ' -->\n <version value="2.3-pre8"/>\n' + meta + itemsXml(items) + '</mission>\n';
}

// Reads a mission file back. Throws with a plain message rather than loading something that would be drawn wrongly.
function fromMission(xml) {
  if (!/<mission[\s>]/i.test(xml)) throw new Error('That is not an INAV mission file.');
  const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([\w-]+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1].toLowerCase(), m[2]]));
  const point = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 85 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0);
  const plan = { home: null, wps: [], end: null, rth: false, land: false, laps: 1, smooth: false }, skipped = [];
  const comment = xml.match(/<!--\s*hubplan:([A-Za-z0-9+/=]+)\s*-->/), bare = xml.replace(/<!--[\s\S]*?-->/g, '');
  const meta = bare.match(/<(?:mwp|meta)\b[^>]*>/i);
  if (meta) { const a = attrs(meta[0]), lat = +a['home-y'], lon = +a['home-x']; if (point(lat, lon)) plan.home = { lat, lon }; }
  const tags = [...bare.matchAll(/<missionitem\b[^>]*>/gi)].map(([t]) => attrs(t));

  if (comment) {
    try {
      const own = JSON.parse(unb64(comment[1]));
      if (own.wps.length && own.wps.length <= MAX_WPS && own.wps.every((w) => point(w.lat, w.lon) && Number.isFinite(w.alt))) {
        const full = { home: plan.home, wps: own.wps.map(clean), end: cleanEnd(own.end), rth: !!own.rth, land: !!own.land, laps: own.laps === 0 ? 0 : lapsOf(own), smooth: !!own.smooth };
        const made = compile(full, own.opt).items;
        const same = made.length === tags.length && made.every((m, i) => {
          const a = tags[i];
          return String(a.action).toUpperCase() === m.action && Math.abs(+a.lat - m.lat) < 2e-6 && Math.abs(+a.lon - m.lon) < 2e-6 &&
            +a.alt === Math.round(m.alt) && +a.parameter1 === m.p1 && +a.parameter2 === m.p2;
        });
        if (same) return { plan: full, skipped };
      }
    } catch (e) { /* a damaged note: read the waypoints themselves */ }
  }

  const note = (s) => skipped.push(s);
  tags.forEach((a, n) => {
    const action = (a.action || '').toUpperCase();
    if (action === 'RTH') { plan.rth = true; plan.land = +a.parameter1 > 0; return; }
    if (action === 'JUMP') { // only "fly the whole route again" can be shown
      if (+a.parameter1 === 1 && n >= 2 && tags.slice(n + 1).every((t, k, rest) => String(t.action).toUpperCase() === 'RTH' || (k === rest.length - 1 && /^(LAND|POSHOLD_UNLIM)$/i.test(t.action)))) plan.laps = +a.parameter2 < 0 ? 0 : clampN(+a.parameter2 + 1 || 1, 1, 100);
      else note('JUMP (only a repeat of the whole route is kept)');
      return;
    }
    if (!['WAYPOINT', 'POSHOLD_UNLIM', 'POSHOLD_TIME', 'LAND'].includes(action)) return note(action || 'unnamed');
    if (+a.parameter3 & 1) throw new Error('This mission uses sea-level altitudes, which the planner cannot read yet.');
    const lat = +a.lat, lon = +a.lon, alt = +a.alt;
    if (!point(lat, lon) || !Number.isFinite(alt)) throw new Error('A waypoint in this file has no usable position.');
    const w = { lat, lon, alt: clampN(alt, -500, 10000) };
    // a mission that finishes by landing or circling somewhere: that is the end point
    if (n === tags.length - 1 && plan.wps.length && (action === 'LAND' || action === 'POSHOLD_UNLIM')) { plan.end = w; plan.land = action === 'LAND'; return; }
    if (action === 'POSHOLD_TIME') Object.assign(w, { kind: 'orbit', time: +a.parameter1 || 120 });
    else if (action !== 'WAYPOINT') note(action + ' (kept as a plain waypoint)');
    plan.wps.push(w);
  });
  if (!plan.wps.length) throw new Error('No waypoints in that file.');
  if (plan.wps.length > MAX_WPS) throw new Error('That file has more than ' + MAX_WPS + ' waypoints.');
  return { plan, skipped };
}

const api = { MAX_WPS, KINDS, kindOf, field, clean, lapsOf, metres, bearing, offset, turnRadius, shape, flyBy, compile, endOf, cleanEnd, windTriangle, analyse, fixHeights, reverse, crosses, flightTrack, follow, simplify, toMission, fromMission, itemsXml, ALTUS, perform, sightLines, fixSight, isHeight, vsLimits, flySim };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PlanCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
