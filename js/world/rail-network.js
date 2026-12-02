import { clamp, lerp } from '../core.js';

const SAMPLE_SPACING = 15;
const HEADWAY = 82;
const DWELL = 14;
const GRADE = 0.065;

function trackHeight(point, monorail) {
  if (point.mode === 'tunnel') return point.ground - 11 - Math.abs(point.layer) * 2;
  if (point.mode === 'passage') return point.ground + 16;
  if (point.mode === 'bridge') return point.ground + (monorail ? 11.5 : 12.5) + point.layer * 1.2;
  return point.ground + 0.22;
}

function gradeTrack(points, monorail) {
  for (const p of points) p.y = trackHeight(p, monorail);
  // Fit each open-air span from below and each underground span from above. A
  // short easing zone at mode changes brings them together at each portal.
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], rise = (b.s - a.s) * GRADE;
    if (a.mode === 'tunnel' && b.mode === 'tunnel') b.y = Math.min(b.y, a.y + rise);
    else if (a.mode !== 'tunnel' && b.mode !== 'tunnel') b.y = Math.max(b.y, a.y - rise);
  }
  for (let i = points.length - 2; i >= 0; i--) {
    const a = points[i], b = points[i + 1], rise = (b.s - a.s) * GRADE;
    if (a.mode === 'tunnel' && b.mode === 'tunnel') a.y = Math.min(a.y, b.y + rise);
    else if (a.mode !== 'tunnel' && b.mode !== 'tunnel') a.y = Math.max(a.y, b.y - rise);
  }
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if ((a.mode === 'tunnel') === (b.mode === 'tunnel')) continue;
    const anchor = a.mode === 'tunnel' ? b : a;
    const direction = a.mode === 'tunnel' ? -1 : 1;
    for (let j = direction < 0 ? i - 1 : i; points[j]?.mode === 'tunnel'; j += direction) {
      const p = points[j], y = anchor.y - Math.abs(p.s - anchor.s) * GRADE;
      if (p.y >= y) break;
      p.y = y;
    }
  }
}

function makeTrack(source, line, groundAt, direction, liziba) {
  const points = [], distances = new Float64Array(source.points.length);
  let distance = 0;
  for (const span of source.spans) {
    const { from, to, layer } = span;
    let { mode } = span;
    const middle = source.points[(from + to) >>> 1];
    // OSM calls the opposite track a tunnel here. Both approaches enter the same station building.
    if (line.id === '2' && mode === 'tunnel' && liziba && middle[0] >= liziba.x0 && middle[0] <= liziba.x1 &&
        middle[1] >= liziba.z0 && middle[1] <= liziba.z1) mode = 'passage';
    for (let i = from; i < to; i++) {
      const [ax, az] = source.points[i], [bx, bz] = source.points[i + 1];
      const length = Math.hypot(bx - ax, bz - az);
      distances[i] = distance;
      if (length < 0.01) continue;
      const steps = Math.ceil(length / SAMPLE_SPACING);
      for (let j = 0; j < steps; j++) {
        const t = j / steps, x = lerp(ax, bx, t), z = lerp(az, bz, t);
        points.push({ x, z, s: distance + length * t, mode, layer, ground: groundAt(x, z), y: 0 });
      }
      distance += length;
    }
  }
  const [x, z] = source.points.at(-1), last = points.at(-1);
  distances[distances.length - 1] = distance;
  points.push({ x, z, s: distance, mode: last.mode, layer: last.layer, ground: groundAt(x, z), y: 0 });
  gradeTrack(points, line.kind === 'monorail');
  const runSpeed = line.kind === 'monorail' ? 24 : 28;
  const stops = [];
  let atTime = 0;
  for (const stop of source.stops) {
    const s = distances[stop.at], previous = stops.at(-1);
    if (previous) {
      const length = s - previous.s;
      const ease = Math.min(9, Math.sqrt(length / 2.6));
      const speed = Math.min(runSpeed, length / (ease * 1.6));
      const run = length / speed + ease;
      previous.leg = { s0: previous.s, length, ease, speed, run };
      atTime = previous.time + DWELL + run;
    }
    stops.push({ name: stop.name, s, time: atTime, x: source.points[stop.at][0], z: source.points[stop.at][1], entrances: stop.entrances });
  }
  const phase = 17 * Number(line.id) + direction * HEADWAY * 0.5;
  const serviceEnd = stops.at(-1).time + DWELL;
  return { line, points, stops, phase, serviceEnd, slots: Math.ceil(serviceEnd / HEADWAY) + 1 };
}

export function createRailNetwork(lines, groundAt, lizibaRing) {
  let liziba;
  if (lizibaRing) {
    liziba = { x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity };
    for (const [x, z] of lizibaRing) {
      liziba.x0 = Math.min(liziba.x0, x); liziba.x1 = Math.max(liziba.x1, x);
      liziba.z0 = Math.min(liziba.z0, z); liziba.z1 = Math.max(liziba.z1, z);
    }
  }
  return lines.map((data) => {
    const line = { id: data.id, name: data.name, color: data.color, kind: data.kind, tracks: [] };
    line.tracks = data.tracks.map((source, i) => makeTrack(source, line, groundAt, i, liziba));
    return line;
  });
}

export function sampleTrack(track, s, out) {
  const { points } = track;
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (hi + lo) >>> 1;
    if (points[mid].s > s) hi = mid;
    else lo = mid;
  }
  const a = points[lo], b = points[hi];
  const t = clamp((s - a.s) / (b.s - a.s), 0, 1);
  out.x = lerp(a.x, b.x, t);
  out.y = lerp(a.y, b.y, t);
  out.z = lerp(a.z, b.z, t);
  const d = b.s - a.s;
  out.dx = (b.x - a.x) / d;
  out.dz = (b.z - a.z) / d;
  out.grade = (b.y - a.y) / d;
  out.mode = a.mode;
  return out;
}

export function serviceAt(track, clock, slot, state) {
  const latest = Math.floor((clock + track.phase) / HEADWAY);
  // A slot keeps the same service as each following train leaves the terminus.
  const ageInSlots = ((latest - slot) % track.slots + track.slots) % track.slots;
  const service = latest - ageInSlots;
  const age = clock + track.phase - service * HEADWAY;
  state.track = track;
  state.service = service;
  state.stop = null;
  state.next = null;
  if (age >= track.serviceEnd) return false;
  const { stops } = track;
  let i = 0;
  while (i + 1 < stops.length && age >= stops[i + 1].time) i++;
  const stop = stops[i];
  state.next = stops[i + 1] ?? null;
  const t = age - stop.time - DWELL;
  if (!stop.leg || t <= 0) {
    state.s = stop.s;
    state.stop = stop;
  } else {
    const { s0, length, ease, speed, run } = stop.leg;
    if (t < ease) state.s = s0 + speed * t * t / (2 * ease);
    else if (run - t < ease) state.s = s0 + length - speed * (run - t) ** 2 / (2 * ease);
    else state.s = s0 + speed * (t - ease * 0.5);
  }
  return true;
}

export function secondsToTrain(track, stop, clock) {
  const elapsed = ((clock + track.phase - stop.time) % HEADWAY + HEADWAY) % HEADWAY;
  return elapsed < DWELL - 0.5 ? 0 : HEADWAY - elapsed;
}
