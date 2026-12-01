const point = (x, z) => ({ x, z });

const NORTHBOUND = ['way/278436189', 'way/49182296', 'way/49182297'];
const SOUTHBOUND = ['way/49182361', 'way/49182292', 'way/1527185284'];
const BRIDGE_WAYS = new Set([...NORTHBOUND, ...SOUTHBOUND]);
const SHOULDER = 1.2;
const JOIN_LENGTH = 12;
const profilesByMap = new WeakMap();

// SRTM includes the embankments but loses the roadway where the approaches cross lower streets.
// These lifts keep the profile above the embankments and fade into the outer ground join.
const RAMP_LIFTS = new Map([
  [NORTHBOUND[0], { lift: 3.5, rise: 0.12, fall: 0.39, end: 0.75 }],
  [SOUTHBOUND[2], { lift: 3.3, start: 0.24, rise: 0.70 }],
]);

export const bridge = {
  name: '重庆长江大桥',
  osmWayIds: [SOUTHBOUND[1], NORTHBOUND[1]],
  approachA: point(-1406.6, 825.7),
  approachB: point(-1260.1, 2013.4),
};

export const isStoryBridgeRoad = (road) => BRIDGE_WAYS.has(road.id);

function makeProfile(map, groundAt) {
  const roads = new Map();
  for (const road of map.roads || []) if (BRIDGE_WAYS.has(road.id)) roads.set(road.id, road);
  const southbound = roads.get(SOUTHBOUND[1]);
  const northbound = roads.get(NORTHBOUND[1]);
  if (!southbound || !northbound) return [];

  // Match the surveyed abutment grades on the two parallel carriageways. The imported
  // terrain between them is the river valley and has no reliable deck elevation.
  const northY = groundAt(map, ...southbound.centerline[0]) + 4.7;
  const southY = groundAt(map, ...southbound.centerline.at(-1)) + 2.3;
  const segments = [];
  for (const [ways, entryY, exitY] of [[SOUTHBOUND, northY, southY], [NORTHBOUND, southY, northY]]) {
    for (let i = 0; i < ways.length; i++) {
      const road = roads.get(ways[i]);
      if (!road) continue;
      const points = road.centerline;
      const first = points[0], last = points.at(-1);
      const aY = i === 0 ? groundAt(map, ...first) : i === 1 ? entryY : exitY;
      const bY = i === 2 ? groundAt(map, ...last) : i === 1 ? exitY : entryY;
      const lengths = [];
      let length = 0;
      for (let j = 1; j < points.length; j++) {
        const a = points[j - 1], b = points[j];
        const dx = b[0] - a[0], dz = b[1] - a[1];
        const size = Math.hypot(dx, dz);
        if (size > 0) lengths.push({ a, b, dx, dz, size, start: length });
        length += size;
      }
      const width = (road.widthMeters || 19) / 2;
      for (const { a, b, dx, dz, size, start } of lengths) {
        const margin = width + SHOULDER;
        segments.push({
          id: road.id, x: a[0], z: a[1], dx: dx / size, dz: dz / size, size, start,
          length, width, aY, grade: (bY - aY) / length, blendStart: i === 0, blendEnd: i === 2,
          rampLift: RAMP_LIFTS.get(road.id),
          x0: Math.min(a[0], b[0]) - margin, z0: Math.min(a[1], b[1]) - margin,
          x1: Math.max(a[0], b[0]) + margin, z1: Math.max(a[1], b[1]) + margin,
        });
      }
    }
  }
  return segments;
}

function smoothStep(value) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

/** Height before the standard asphalt lift, within the authored road and its tapered shoulder. */
export function storyBridgeHeightAt(map, x, z, groundAt, roadId) {
  if (x < -1430 || x > -1195 || z < 765 || z > 2150) return undefined;
  let segments = profilesByMap.get(map);
  if (!segments) {
    segments = makeProfile(map, groundAt);
    profilesByMap.set(map, segments);
  }
  let best = null, along = 0, distance2 = Infinity;
  for (const segment of segments) {
    if ((roadId && roadId !== segment.id) || x < segment.x0 || x > segment.x1 || z < segment.z0 || z > segment.z1) continue;
    const xOff = x - segment.x, zOff = z - segment.z;
    const t = Math.max(0, Math.min(segment.size, xOff * segment.dx + zOff * segment.dz));
    const d2 = (xOff - segment.dx * t) ** 2 + (zOff - segment.dz * t) ** 2;
    if (d2 < distance2) { best = segment; along = segment.start + t; distance2 = d2; }
  }
  if (!best || (!roadId && distance2 > (best.width + SHOULDER) ** 2)) return undefined;
  let weight = roadId ? 1 : smoothStep((best.width + SHOULDER - Math.sqrt(distance2)) / SHOULDER);
  if (best.blendStart) weight *= smoothStep(along / JOIN_LENGTH);
  if (best.blendEnd) weight *= smoothStep((best.length - along) / JOIN_LENGTH);
  let deck = best.aY + best.grade * along;
  if (best.rampLift) {
    const { lift, start = 0, rise, fall = 1, end = 1 } = best.rampLift;
    const t = along / best.length;
    const fade = fall === end ? 1 : smoothStep((end - t) / (end - fall));
    deck += lift * smoothStep((t - start) / (rise - start)) * fade;
  }
  if (weight === 1) return deck;
  const ground = groundAt(map, x, z);
  return ground + (deck - ground) * weight;
}
