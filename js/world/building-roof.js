import { ShapeUtils, Vector2 } from '../../vendor/three.module.js';
import { clamp, lerp } from '../core.js';
import { FACADE } from '../art/building-material.js';

const shade = [1, 1, 1];
const fascia = [0.37, 0.35, 0.31];

export function roofPitch(building, ring, holes, height, clearance) {
  const { roofShape } = building;
  if (holes.length || ring.length !== 5 || !['hipped', 'gabled', 'pyramidal'].includes(roofShape)) return null;
  const lengths = [];
  for (let i = 0; i < 4; i++) {
    const a = ring[i], b = ring[i + 1], c = ring[(i + 2) & 3];
    const dx = b[0] - a[0], dz = b[1] - a[1];
    if (dx * (c[1] - b[1]) - dz * (c[0] - b[0]) >= -0.01) return null;
    lengths.push(Math.hypot(dx, dz));
  }
  const first = lengths[1] + lengths[3] > lengths[0] + lengths[2] ? 1 : 0;
  const corners = Array.from({ length: 4 }, (_, i) => ring[(i + first) & 3]);
  const [a, b, c, d] = corners;
  const width = (lengths[(first + 1) & 3] + lengths[(first + 3) & 3]) * 0.5;
  const run = (lengths[first] + lengths[(first + 2) & 3]) * 0.5;
  const rise = Math.min(building.roofHeight ?? clamp(width * 0.23, 0.8, 3.2), height * 0.43, clearance - 1.8);
  if (rise < 0.35) return null;
  const hip = roofShape === 'pyramidal' ? 0.5 : roofShape === 'hipped' ? Math.min(0.5, width / (2 * run)) : 0;
  const ax = (a[0] + d[0]) * 0.5, az = (a[1] + d[1]) * 0.5;
  const bx = (b[0] + c[0]) * 0.5, bz = (b[1] + c[1]) * 0.5;
  return { corners, rise, hip, levelRidge: [[lerp(ax, bx, hip), lerp(az, bz, hip)], [lerp(bx, ax, hip), lerp(bz, az, hip)]] };
}

function pitchedFace(builder, points, style) {
  const [a, b, c] = points;
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const ex = c[0] - a[0], ey = c[1] - a[1], ez = c[2] - a[2];
  const nx = dy * ez - dz * ey, ny = dz * ex - dx * ez, nz = dx * ey - dy * ex;
  const length = Math.hypot(nx, ny, nz);
  if (length < 1e-6) return;
  const start = builder.count;
  const eaveLength = Math.hypot(dx, dz), ux = dx / eaveLength, uz = dz / eaveLength;
  for (const [x, y, z] of points) {
    const u = ((x - a[0]) * ux + (z - a[2]) * uz) / 1.8;
    const v = Math.hypot((z - a[2]) * ux - (x - a[0]) * uz, y - a[1]) / 1.7;
    builder.vertex(x, y, z, nx / length, ny / length, nz / length, u, v, shade);
  }
  builder.triangle(start, start + 1, start + 2);
  if (points.length === 4) builder.triangle(start, start + 2, start + 3);
  builder.styleFaces(start, style);
}

export function addBuildingRoof(builder, record, undersideY) {
  const { roofY, eaveY, rings, roof, building, style } = record;
  const underside = undersideY !== undefined;
  if (roof && !underside) {
    const [a, b, c, d] = roof.corners.map(([x, z]) => [x, eaveY, z]);
    const [lowRidge, highRidge] = roof.levelRidge.map(([x, z]) => [x, roofY, z]);
    const roofStyle = building.roofMaterial === 'metal' ? FACADE.metalRoof : FACADE.tileRoof;
    const pointRoof = roof.hip === 0.5;
    pitchedFace(builder, pointRoof ? [a, b, lowRidge] : [a, b, highRidge, lowRidge], roofStyle);
    pitchedFace(builder, [b, c, highRidge], roof.hip ? roofStyle : FACADE.plinth);
    pitchedFace(builder, pointRoof ? [c, d, lowRidge] : [c, d, lowRidge, highRidge], roofStyle);
    pitchedFace(builder, [d, a, lowRidge], roof.hip ? roofStyle : FACADE.plinth);
    return;
  }
  const contours = rings.map((boundary) => boundary.slice(0, -1).map(([x, z]) => new Vector2(x, z)));
  const faces = ShapeUtils.triangulateShape(contours[0], contours.slice(1));
  const first = builder.count;
  for (const contour of contours) {
    for (const { x, y: z } of contour) builder.vertex(x, undersideY ?? roofY, z, 0, underside ? -1 : 1, 0, x / 3, z / 3, shade);
  }
  for (const [a, b, c] of faces) {
    const at = (first + a) * 3, bt = (first + b) * 3, ct = (first + c) * 3;
    const p = builder.pos;
    const cross = (p[bt] - p[at]) * (p[ct + 2] - p[at + 2]) - (p[bt + 2] - p[at + 2]) * (p[ct] - p[at]);
    if (cross === 0) continue;
    if ((cross > 0) !== underside) builder.triangle(first + a, first + c, first + b);
    else builder.triangle(first + a, first + b, first + c);
  }
  const metal = style === FACADE.workshop || building.roofMaterial === 'metal';
  builder.styleFaces(first, metal ? FACADE.metalRoof : FACADE.concreteRoof);

  /* 平顶山城楼顶机械间/电梯间与水箱剪影（合并入同块几何，0 额外 draw call） */
  if (!underside && !metal && contours.length === 1 && contours[0].length >= 4 && contours[0].length <= 8) {
    const outer = contours[0];
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let cx = 0, cz = 0;
    for (let i = 0; i < outer.length; i++) {
      const pt = outer[i];
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minZ) minZ = pt.y;
      if (pt.y > maxZ) maxZ = pt.y;
      cx += pt.x;
      cz += pt.y;
    }
    cx /= outer.length;
    cz /= outer.length;
    const spanX = maxX - minX, spanZ = maxZ - minZ;
    const hash = Math.abs(Math.imul(Math.round(cx * 3) ^ Math.imul(Math.round(cz * 5), 0x45d9f3b), 0x27d4eb2d));
    if (spanX > 9.5 && spanZ > 9.5 && (hash & 3) !== 0) {
      const bw = clamp(spanX * 0.24, 2.4, 5.2);
      const bd = clamp(spanZ * 0.24, 2.2, 4.8);
      const bh = 1.9 + ((hash >>> 4) % 3) * 0.55;
      addRoofBox(builder, cx, roofY, cz, bw, bh, bd, FACADE.plinth);
      if (spanX > 15 && spanZ > 15) {
        const ox = ((hash & 8) ? 1 : -1) * Math.min(spanX * 0.22, bw * 0.85);
        addRoofBox(builder, cx + ox, roofY, cz, 1.5, 1.15, 1.2, FACADE.metalRoof);
      }
    }
  }
}

function addRoofBox(builder, cx, baseY, cz, w, h, d, style) {
  const hx = w * 0.5, hz = d * 0.5, topY = baseY + h;
  const x0 = cx - hx, x1 = cx + hx, z0 = cz - hz, z1 = cz + hz;
  const start = builder.count;
  const cTop = [0.78, 0.77, 0.74];
  const cSide = [0.64, 0.63, 0.60];
  // 顶面
  builder.vertex(x0, topY, z0, 0, 1, 0, 0, 0, cTop);
  builder.vertex(x0, topY, z1, 0, 1, 0, 0, d / 3, cTop);
  builder.vertex(x1, topY, z1, 0, 1, 0, w / 3, d / 3, cTop);
  builder.vertex(x1, topY, z0, 0, 1, 0, w / 3, 0, cTop);
  builder.quad(start, start + 1, start + 2, start + 3);
  // 四个侧面
  const sides = [
    [x0, z1, x1, z1, 0, 1, w],
    [x1, z0, x0, z0, 0, -1, w],
    [x1, z1, x1, z0, 1, 0, d],
    [x0, z0, x0, z1, -1, 0, d],
  ];
  for (const [ax, az, bx, bz, nx, nz, len] of sides) {
    const s = builder.count;
    builder.vertex(ax, baseY, az, nx, 0, nz, 0, 0, cSide);
    builder.vertex(bx, baseY, bz, nx, 0, nz, len / 3, 0, cSide);
    builder.vertex(bx, topY, bz, nx, 0, nz, len / 3, h / 3, cSide);
    builder.vertex(ax, topY, az, nx, 0, nz, 0, h / 3, cSide);
    builder.quad(s, s + 1, s + 2, s + 3);
  }
  builder.styleFaces(start, style);
}

export function addRoofFascia(builder, edge, y, pitched) {
  const lip = pitched ? 0.19 : 0.024;
  const bottom = pitched ? y - 0.19 : y - 0.03, topY = pitched ? y : y + 0.56;
  const { x, z, bx, bz, nx, nz, len } = edge;
  const inner = pitched ? 0 : 0.18;
  const ax = x + nx * lip, az = z + nz * lip, ex = bx + nx * lip, ez = bz + nz * lip;
  const start = builder.count;
  builder.vertex(ax, bottom, az, nx, 0, nz, 0, 0, fascia);
  builder.vertex(ex, bottom, ez, nx, 0, nz, len / 3, 0, fascia);
  builder.vertex(ex, topY, ez, nx, 0, nz, len / 3, 0.36, fascia);
  builder.vertex(ax, topY, az, nx, 0, nz, 0, 0.36, fascia);
  builder.quad(start, start + 1, start + 2, start + 3);
  const top = builder.count;
  const ix = x - nx * inner, iz = z - nz * inner, jx = bx - nx * inner, jz = bz - nz * inner;
  builder.vertex(ax, topY, az, 0, 1, 0, 0, 0, fascia);
  builder.vertex(ex, topY, ez, 0, 1, 0, len / 3, 0, fascia);
  builder.vertex(jx, topY, jz, 0, 1, 0, len / 3, 0.36, fascia);
  builder.vertex(ix, topY, iz, 0, 1, 0, 0, 0.36, fascia);
  builder.quad(top, top + 1, top + 2, top + 3);
  if (!pitched) {
    const inside = builder.count;
    builder.vertex(jx, bottom, jz, -nx, 0, -nz, 0, 0, fascia);
    builder.vertex(ix, bottom, iz, -nx, 0, -nz, len / 3, 0, fascia);
    builder.vertex(ix, topY, iz, -nx, 0, -nz, len / 3, 0.36, fascia);
    builder.vertex(jx, topY, jz, -nx, 0, -nz, 0, 0.36, fascia);
    builder.quad(inside, inside + 1, inside + 2, inside + 3);
  }
}
