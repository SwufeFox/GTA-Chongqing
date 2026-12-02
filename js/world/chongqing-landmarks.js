import { Color, ShapeUtils, Vector2 } from '../../vendor/three.module.js';
import { FACADE, facadeOpening } from '../art/building-material.js';

const HONGYA_DONG = 'way/939578294';
const GREAT_HALL = 'way/302764526';
const LIBERATION_MONUMENT = 'way/589752618';

export const CHONGQING_BUILDINGS = Object.freeze({
  [HONGYA_DONG]: { height: 79, levels: 11 },
  [GREAT_HALL]: { height: 65, levels: 5 },
  [LIBERATION_MONUMENT]: { height: 27.5, levels: 8 },
});

function tint(hex, gain = 1) {
  const c = new Color(hex);
  return [Math.min(1, c.r * gain), Math.min(1, c.g * gain), Math.min(1, c.b * gain)];
}

const STONE = tint('#d5d2c2', 1.8);
const STONE_LIGHT = tint('#eef0e1', 2.5);
const STONE_DARK = tint('#8a8981');
const TIMBER = tint('#9d573a', 1.9);
const TIMBER_DARK = tint('#633a32', 1.6);
const TIMBER_EDGE = tint('#c1904d', 2.1);
const PLASTER = tint('#d6b093', 1.55);
const AMBER = tint('#ff7625', 2.15);
const GRAY_TILE = tint('#848783', 1.5);
const DARK_EAVE = tint('#333b40', 1.9);
const RED = tint('#b23235', 2.45);
const RED_SHADE = tint('#662c36', 1.9);
const JADE = tint('#3cbea6', 3.15);
const TEAL = tint('#2e6c7b', 2.2);
const GOLD = tint('#edbd4e', 2.9);

// Local u and v correspond to the building axes. The same basis rotates positions and normals.
function localMesh(builder, record, ux = 1, uz = 0) {
  const { x, z, rings } = record;
  const contours = rings.map((ring) => ring.map(([px, pz]) => [
    (px - x) * ux + (pz - z) * uz,
    (pz - z) * ux - (px - x) * uz,
  ]));
  return {
    builder, contours,
    vertex(u, y, v, nx, ny, nz, s, t, color) {
      return builder.vertex(x + u * ux - v * uz, y, z + u * uz + v * ux,
        nx * ux - nz * uz, ny, nx * uz + nz * ux, s, t, color);
    },
  };
}

function face(mesh, a, b, c, d, color, style = FACADE.plinth, uv) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
  const x = aby * acz - abz * acy, y = abz * acx - abx * acz, z = abx * acy - aby * acx;
  const length = Math.hypot(x, y, z);
  if (length < 1e-6) return;
  const nx = x / length, ny = y / length, nz = z / length;
  const first = mesh.builder.count;
  const u0 = uv?.[0] ?? 0, v0 = uv?.[1] ?? 0;
  const u1 = uv?.[2] ?? Math.hypot(abx, aby, abz) / 2.4;
  const v1 = uv?.[3] ?? Math.hypot(c[0] - b[0], c[1] - b[1], c[2] - b[2]) / 2.4;
  mesh.vertex(a[0], a[1], a[2], nx, ny, nz, u0, v0, color);
  mesh.vertex(b[0], b[1], b[2], nx, ny, nz, u1, v0, color);
  mesh.vertex(c[0], c[1], c[2], nx, ny, nz, u1, v1, color);
  if (d) {
    mesh.vertex(d[0], d[1], d[2], nx, ny, nz, u0, v1, color);
    mesh.builder.quad(first, first + 1, first + 2, first + 3);
  } else {
    mesh.builder.triangle(first, first + 1, first + 2);
  }
  mesh.builder.styleFaces(first, style);
}

function wall(mesh, a, b, low, high, color, style, uv) {
  face(mesh, [a[0], low, a[1]], [b[0], low, b[1]], [b[0], high, b[1]], [a[0], high, a[1]], color, style, uv);
}

function rectangle(x0, x1, z0, z1) {
  return [[x0, z0], [x0, z1], [x1, z1], [x1, z0]];
}

function box(mesh, x0, x1, z0, z1, low, high, color) {
  const corners = rectangle(x0, x1, z0, z1);
  for (let i = 0; i < 4; i++) wall(mesh, corners[i], corners[(i + 1) % 4], low, high, color);
  face(mesh, [x0, high, z0], [x0, high, z1], [x1, high, z1], [x1, high, z0], color);
}

function foundation(mesh, bottom, top, color) {
  const contours = mesh.contours.map((ring) => ring.slice(0, -1).map(([x, z]) => new Vector2(x, z)));
  const triangles = ShapeUtils.triangulateShape(contours[0], contours.slice(1));
  const points = [];
  for (const ring of mesh.contours) {
    for (let i = 1; i < ring.length; i++) wall(mesh, ring[i - 1], ring[i], bottom, top, color);
  }
  for (const contour of contours) {
    for (const { x, y: z } of contour) points.push([x, top, z]);
  }
  for (const [ai, bi, ci] of triangles) {
    const a = points[ai], b = points[bi], c = points[ci];
    const cross = (b[0] - a[0]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[0] - a[0]);
    if (cross > 0) face(mesh, a, c, b, null, color);
    else face(mesh, a, b, c, null, color);
  }
}

function longestEdge(ring, accept) {
  let longest = 0, ux = 1, uz = 0;
  for (let i = 1; i < ring.length; i++) {
    const dx = ring[i][0] - ring[i - 1][0], dz = ring[i][1] - ring[i - 1][1];
    const len = Math.hypot(dx, dz);
    if (len <= longest || !accept(dx / len, dz / len)) continue;
    const sign = dx < 0 ? -1 : 1;
    longest = len;
    ux = dx * sign / len;
    uz = dz * sign / len;
  }
  return [ux, uz];
}

function range(ring, axis) {
  let low = Infinity, high = -Infinity;
  for (const point of ring) {
    low = Math.min(low, point[axis]);
    high = Math.max(high, point[axis]);
  }
  return [low, high];
}

// Common available depth along a wing, measured at each break in the footprint boundary.
function sliceDepth(ring, start, end, axis) {
  let front = -Infinity, back = Infinity;
  const cuts = [start, end];
  for (const point of ring) if (point[axis] > start && point[axis] < end) cuts.push(point[axis]);
  for (const cut of cuts) {
    let near = Infinity, far = -Infinity;
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1], b = ring[i];
      if (cut < Math.min(a[axis], b[axis]) || cut > Math.max(a[axis], b[axis])) continue;
      const across = 1 - axis;
      const span = b[axis] - a[axis];
      const t = span ? (cut - a[axis]) / span : 0;
      const depth = a[across] + (b[across] - a[across]) * t;
      near = Math.min(near, depth);
      far = Math.max(far, depth, span ? depth : b[across]);
      if (!span) near = Math.min(near, b[across]);
    }
    front = Math.max(front, near);
    back = Math.min(back, far);
  }
  return [front, back];
}

function hipRoof(mesh, x0, x1, z0, z1, eave, peak, tile, trim) {
  const rise = peak - eave;
  const width = x1 - x0, depth = z1 - z0;
  const hip = Math.min(width, depth) * 0.42;
  const outside = rectangle(x0, x1, z0, z1);
  const mx = (x0 + x1) * 0.5, mz = (z0 + z1) * 0.5;
  const ridge = width >= depth ? rectangle(x0 + hip, x1 - hip, mz - 0.08, mz + 0.08)
    : rectangle(mx - 0.08, mx + 0.08, z0 + hip, z1 - hip);
  const roofPoint = (side, t, inset, height, sweep) => {
    const k = (side + 1) % 4;
    const a = outside[side], b = outside[k], c = ridge[k], d = ridge[side];
    const x = a[0] + (b[0] - a[0]) * t, z = a[1] + (b[1] - a[1]) * t;
    const lift = Math.max(0, Math.abs(t * 2 - 1) - 0.50) * sweep;
    return [x + (d[0] + (c[0] - d[0]) * t - x) * inset, eave + rise * (height + lift),
      z + (d[1] + (c[1] - d[1]) * t - z) * inset];
  };
  for (let side = 0; side < 4; side++) {
    for (let i = 0; i < 4; i++) {
      const t0 = i / 4, t1 = (i + 1) / 4;
      const a = roofPoint(side, t0, 0, 0, 0.30), b = roofPoint(side, t1, 0, 0, 0.30);
      const c = roofPoint(side, t1, 0.44, 0.24, 0.11), d = roofPoint(side, t0, 0.44, 0.24, 0.11);
      const lowerA = [a[0], a[1] - 0.32, a[2]], lowerB = [b[0], b[1] - 0.32, b[2]];
      face(mesh, lowerA, lowerB, b, a, trim);
      face(mesh, a, b, c, d, tile, FACADE.tileRoof);
      face(mesh, d, c, roofPoint(side, t1, 1, 1, 0), roofPoint(side, t0, 1, 1, 0), tile, FACADE.tileRoof);
    }
  }
  box(mesh, ridge[0][0], ridge[2][0], ridge[0][1], ridge[2][1], peak - 0.22, peak, trim);
}

// Bottom to top profile, with each row selecting the material of the strip above it.
function round(mesh, x, z, segments, profile, rotation = 0) {
  const angles = Array.from({ length: segments }, (_, i) => {
    const a = rotation - i * 2 * Math.PI / segments;
    return [Math.cos(a), Math.sin(a)];
  });
  for (let i = 1; i < profile.length; i++) {
    const [r0, y0, color, style] = profile[i - 1], [r1, y1] = profile[i];
    for (let j = 0; j < segments; j++) {
      const [ax, az] = angles[j], [bx, bz] = angles[(j + 1) % segments];
      const a = [x + ax * r0, y0, z + az * r0], b = [x + bx * r0, y0, z + bz * r0];
      const c = [x + bx * r1, y1, z + bz * r1], d = [x + ax * r1, y1, z + az * r1];
      if (!r0) face(mesh, a, c, d, null, color, style);
      else face(mesh, a, b, c, r1 ? d : null, color, style);
    }
  }
}

// [start, end, depth setback, first floor, top of roof, gallery count], scaled to the site.
const HONGYA_WINGS = [
  [0.023, 0.171, 0.02, 0.12, 0.47, 5], [0.178, 0.327, 0.04, 0.07, 0.40, 4],
  [0.335, 0.481, 0.02, 0.14, 0.53, 5], [0.488, 0.634, 0.06, 0.085, 0.44, 4],
  [0.640, 0.775, 0.02, 0.09, 0.45, 4], [0.782, 0.897, 0.03, 0.08, 0.50, 5],
  [0.903, 0.977, 0.02, 0.17, 0.55, 4],
  [0.047, 0.215, 0.24, 0.35, 0.75, 5], [0.225, 0.375, 0.34, 0.32, 0.84, 6],
  [0.386, 0.547, 0.33, 0.41, 0.88, 6], [0.556, 0.708, 0.29, 0.37, 0.81, 5],
  [0.718, 0.866, 0.30, 0.40, 0.92, 6], [0.874, 0.964, 0.37, 0.47, 1.0, 6],
];

function gallery(mesh, x0, x1, front, back, bottom, y0, peak, floors, phase) {
  const depth = back - front;
  const porch = Math.min(depth * 0.20, 2.15);
  const roofHeight = Math.min(depth * 0.21, (peak - y0) * 0.18);
  const eave = peak - roofHeight;
  const step = (eave - y0) / floors;
  const bayCount = Math.max(2, Math.round((x1 - x0) / 4.4));
  const bay = (x1 - x0) / bayCount;
  const windowZ = front + porch;
  box(mesh, x0, x1, windowZ + 0.04, back, y0 - 0.35, eave, PLASTER);
  for (let floor = 0; floor < floors; floor++) {
    const y = y0 + step * floor;
    box(mesh, x0 - 0.18, x1 + 0.18, front - 0.20, back + 0.10, y - 0.40, y, TIMBER_DARK);
    box(mesh, x0 - 0.12, x1 + 0.12, front - 0.26, front + 0.19, y - 0.18, y + 0.06, TIMBER_EDGE);
    const rail = y + step * 0.23;
    box(mesh, x0, x1, front, front + 0.17, rail - 0.11, rail + 0.07, TIMBER_EDGE);
    box(mesh, x0, x1, front + 0.03, front + 0.15, y + 0.18, y + 0.31, TIMBER);
    for (let j = 0; j < bayCount; j++) {
      const left = x0 + j * bay, right = left + bay;
      const column = (j + phase) % 4, row = (floor + phase) % 4;
      const opening = facadeOpening(FACADE.shop, column, 3 - row);
      const u = column + opening.center, half = opening.width * 0.34;
      const v = row + opening.sill + opening.height * 0.5;
      const uv = [u + half, v - opening.height * 0.40, u - half, v + opening.height * 0.40];
      wall(mesh, [right - bay * 0.075, windowZ], [left + bay * 0.075, windowZ], y + step * 0.22,
        y + step * 0.87, AMBER, FACADE.shop, uv);
      const spindle = (left + right) * 0.5;
      box(mesh, spindle - 0.065, spindle + 0.065, front + 0.045, front + 0.13, y + 0.28, rail, TIMBER);
    }
    if (floor % 2 === 0 && floor < floors - 1) {
      hipRoof(mesh, x0 - 0.5, x1 + 0.5, front - 0.75, windowZ + 1.5,
        y + step * 0.88, y + step * 1.20, GRAY_TILE, TIMBER_DARK);
    }
  }
  for (let j = 0; j <= bayCount; j++) {
    const x = x0 + j * bay;
    const low = j % 2 === 0 ? bottom : y0 - 0.5;
    box(mesh, x - 0.16, x + 0.16, front - 0.04, front + 0.31, low, eave, TIMBER);
    if (j % 2 !== 0) continue;
    const z = front + 0.13, w = 0.14, brace = Math.min(step * 0.5, porch);
    face(mesh, [x + w, y0 - brace, z], [x - w, y0 - brace, z], [x - w, y0, z + porch],
      [x + w, y0, z + porch], TIMBER_DARK);
    face(mesh, [x - w, y0 - brace, z], [x + w, y0 - brace, z], [x + w, y0 + 0.26, z + porch],
      [x - w, y0 + 0.26, z + porch], TIMBER_EDGE);
  }
  hipRoof(mesh, x0 - 0.65, x1 + 0.65, front - 0.97, back + 0.50, eave, peak, GRAY_TILE, DARK_EAVE);
}

function hongyaDong(builder, record) {
  // The long outward-north edge faces the Jialing. Lay out the terraces inland from it.
  const mesh = localMesh(builder, record, ...longestEdge(record.ring, (x) => x < -0.65));
  const ring = mesh.contours[0];
  const [left, right] = range(ring, 0), width = right - left;
  const riverGrade = record.wallBottom + 2, rise = record.roofY - riverGrade;
  foundation(mesh, record.wallBottom, riverGrade + rise * 0.06, STONE_DARK);
  for (let i = 0; i < HONGYA_WINGS.length; i++) {
    const [start, end, setback, first, top, floors] = HONGYA_WINGS[i];
    const x0 = left + width * start, x1 = left + width * end;
    const [edge, rear] = sliceDepth(ring, x0, x1, 0);
    const depth = rear - edge;
    if (depth < 7) continue;
    const front = edge + 1 + depth * setback;
    const back = front + depth * 0.54;
    const firstFloor = riverGrade + rise * first;
    const support = setback < 0.1 ? record.wallBottom : firstFloor - Math.min(15, rise * 0.19);
    gallery(mesh, x0, x1, front, back, support, firstFloor, riverGrade + rise * top, floors, i);
  }
}

function hallWing(mesh, x0, x1, z0, z1, base, height) {
  const roof = base + height;
  box(mesh, x0, x1, z0, z1, base, base + height * 0.27, STONE);
  box(mesh, x0 + 0.52, x1, z0, z1, base + height * 0.27, roof, RED_SHADE);
  const bays = Math.round((z1 - z0) / 3.0);
  for (let i = 0; i <= bays; i++) {
    const z = z0 + (z1 - z0) * i / bays;
    box(mesh, x0, x0 + 0.70, z - 0.25, z + 0.25, base + height * 0.27, roof, RED);
  }
  box(mesh, x0 - 0.22, x1 + 0.12, z0 - 0.16, z1 + 0.16, base + height * 0.58, base + height * 0.64, STONE_LIGHT);
  hipRoof(mesh, x0 - 0.48, x1 + 0.48, z0 - 0.5, z1 + 0.5, roof, roof + 3.2, JADE, TEAL);
}

function greatHall(builder, record) {
  const mesh = localMesh(builder, record, ...longestEdge(record.ring, (x) => Math.abs(x) > 0.85));
  const ring = mesh.contours[0];
  const [, east] = range(ring, 0), [north, south] = range(ring, 1);
  let eastNorth = south, eastSouth = north;
  for (const [x, z] of ring) {
    if (east - x > 2) continue;
    eastNorth = Math.min(eastNorth, z);
    eastSouth = Math.max(eastSouth, z);
  }
  const z = (eastNorth + eastSouth) * 0.5;
  // The heritage listing gives a 46.33 m structural dome, under the outer tiled eaves.
  const radius = Math.min(24.6, (eastSouth - eastNorth) * 0.42);
  const x = east - radius + 0.65;
  const rise = record.roofY - record.base;
  const y = (fraction) => record.base + rise * fraction;
  foundation(mesh, record.wallBottom, y(0.035), STONE);
  for (const [start, end] of [[north + 1, z - radius - 3.5], [z + radius + 3.5, south - 1]]) {
    const [west, rear] = sliceDepth(ring, start, end, 1);
    if (end - start < 6 || rear - west < 4) continue;
    hallWing(mesh, west + 0.50, rear - 0.52, start, end, y(0.035), rise * 0.27);
  }
  round(mesh, x, z, 64, [[radius, y(0.03), STONE], [radius, y(0.16), STONE_LIGHT],
    [radius + 0.25, y(0.16), STONE_LIGHT], [radius + 0.25, y(0.18), STONE_LIGHT],
    [radius * 0.92, y(0.18), STONE], [radius * 0.92, y(0.27), STONE_LIGHT],
    [radius * 0.82, y(0.27), STONE_LIGHT], [radius * 0.82, y(0.29), STONE_LIGHT], [0, y(0.29)]]);
  const roofs = [
    [1, 0.29, 0.55, 0.66, 0.73], [0.86, 0.65, 0.69, 0.78, 0.70], [0.76, 0.77, 0.82, 0.97, 0.07],
  ];
  for (const [scale, floor, eave, top, crown] of roofs) {
    const r = radius * scale;
    round(mesh, x, z, 64, [[r * 0.75, y(floor), RED_SHADE], [r * 0.75, y(eave + 0.047)]]);
    const columns = scale === 1 ? 40 : 36;
    for (let i = 0; i < columns; i++) {
      const angle = i * 2 * Math.PI / columns;
      const cx = x + r * 0.82 * Math.cos(angle), cz = z + r * 0.82 * Math.sin(angle);
      const shaft = scale === 1 ? 0.49 : 0.34;
      round(mesh, cx, cz, 8, [[shaft * 1.28, y(floor), STONE_LIGHT], [shaft * 1.28, y(floor + 0.010), RED],
        [shaft, y(floor + 0.014), RED], [shaft * 0.88, y(eave + 0.016), TEAL],
        [shaft * 1.38, y(eave + 0.024), GOLD], [shaft * 1.38, y(eave + 0.032)]]);
    }
    const slope = top - eave;
    const inner = r * crown, span = r - inner;
    round(mesh, x, z, 64, [[r * 0.73, y(eave + slope * 0.11), TEAL], [r, y(eave), TEAL],
      [r, y(eave + 0.010), JADE, FACADE.tileRoof], [r - span * 0.24, y(eave + slope * 0.19), JADE, FACADE.tileRoof],
      [r - span * 0.60, y(eave + slope * 0.43), JADE, FACADE.tileRoof],
      [inner, y(top), TEAL], [inner * 0.95, y(top + 0.004)]]);
  }
  const [front] = sliceDepth(ring, z - 12, z + 12, 1);
  for (let step = 0; step < 7; step++) {
    box(mesh, front + step * 0.95, x - radius * 0.58, z - 9.5, z + 9.5,
      y(0.035 + step * 0.016), y(0.051 + step * 0.016), STONE_DARK);
  }
  hallWing(mesh, front + 6, x - radius * 0.36, z - 11.5, z + 11.5, y(0.147), rise * 0.30);
  round(mesh, x, z, 24, [[1.55, y(0.963), GOLD], [1.65, y(0.971), GOLD], [1.02, y(0.977), GOLD],
    [1.32, y(0.987), GOLD], [1.42, y(0.997), GOLD], [0.89, record.roofY + 0.7, GOLD],
    [0.29, record.roofY + 1.13, GOLD], [0, record.roofY + 1.62]]);
}

function clockFace(mesh, nx, nz, y, distance, radius) {
  const point = (u, v, inset = 0) => [nx * (distance + inset) - nz * u, y + v, nz * (distance + inset) + nx * u];
  const center = point(0, 0);
  for (let i = 0; i < 24; i++) {
    const a = i * Math.PI / 12, b = (i + 1) * Math.PI / 12;
    const ax = Math.cos(a), ay = Math.sin(a), bx = Math.cos(b), by = Math.sin(b);
    face(mesh, center, point(bx * radius, by * radius), point(ax * radius, ay * radius), null, STONE_LIGHT);
    face(mesh, point(bx * (radius + 0.15), by * (radius + 0.15)), point(ax * (radius + 0.15), ay * (radius + 0.15)),
      point(ax * radius, ay * radius), point(bx * radius, by * radius), GOLD);
    if (i % 2 !== 0) continue;
    const tx = ax * radius * 0.77, ty = ay * radius * 0.77;
    face(mesh, point(tx - 0.045, ty - 0.045, 0.012), point(tx - 0.045, ty + 0.045, 0.012),
      point(tx + 0.045, ty + 0.045, 0.012), point(tx + 0.045, ty - 0.045, 0.012), DARK_EAVE);
  }
  face(mesh, point(-0.032, -0.12, 0.02), point(-0.032, radius * 0.66, 0.02),
    point(0.032, radius * 0.66, 0.02), point(0.032, -0.12, 0.02), DARK_EAVE);
  face(mesh, point(0.06, -0.08, 0.02), point(-radius * 0.48, radius * 0.22, 0.02),
    point(-radius * 0.41, radius * 0.29, 0.02), point(0.09, 0.01, 0.02), DARK_EAVE);
}

function liberationMonument(builder, record) {
  const mesh = localMesh(builder, record);
  const { x0, x1, z0, z1 } = record.bounds;
  const radius = Math.min(x1 - x0, z1 - z0) * 0.5;
  const y = (fraction) => record.base + (record.roofY - record.base) * fraction;
  foundation(mesh, record.wallBottom, y(0.014), STONE_DARK);
  round(mesh, 0, 0, 40, [[radius * 0.89, y(0.014), STONE], [radius * 0.89, y(0.036), STONE],
    [radius * 0.82, y(0.036), STONE], [radius * 0.82, y(0.058), STONE_LIGHT], [0, y(0.058)]]);
  const angle = Math.PI / 8 + 0.15;
  round(mesh, 0, 0, 8, [[3.42, y(0.058), STONE], [3.42, y(0.16), STONE_LIGHT], [3.16, y(0.177), STONE_LIGHT],
    [2.86, y(0.18), STONE], [2.50, y(0.64), STONE_LIGHT], [2.75, y(0.665), STONE_LIGHT],
    [2.68, y(0.705), STONE_DARK], [2.49, y(0.705), STONE], [2.49, y(0.85), STONE_LIGHT],
    [2.76, y(0.85), STONE_LIGHT], [2.75, y(0.873), STONE_DARK], [2.92, y(0.885), STONE_DARK],
    [2.65, y(0.907), STONE], [1.72, y(0.942), STONE], [0.83, y(0.951), STONE_LIGHT],
    [0.18, y(0.957), STONE_LIGHT], [0.12, y(0.996), STONE_LIGHT], [0, record.roofY]], angle);
  for (let i = 0; i < 4; i++) {
    const facing = 0.15 + i * Math.PI / 2;
    clockFace(mesh, Math.cos(facing), Math.sin(facing), y(0.779), 2.49 * Math.cos(Math.PI / 8) + 0.019, 0.96);
  }
}

export function addChongqingLandmark(builder, record) {
  switch (record.building.id) {
    case HONGYA_DONG: hongyaDong(builder, record); break;
    case GREAT_HALL: greatHall(builder, record); break;
    case LIBERATION_MONUMENT: liberationMonument(builder, record); break;
  }
}
