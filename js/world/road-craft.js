/* ============================================================
   road-craft.js — 道路类型与视觉细节
   ------------------------------------------------------------
   「手工」不是逐条手写 27863 条路，而是按「道路等级 × 地形语境」
   建立有限、可枚举的道路类型，每种类型有自己专门写出来的几何配方。

   道路类型（19 种，见 ROAD_TYPES）：
     · 滨江高速 / 跨江高架 / 陆地高架 / 隧道口引道 / 高架匝道
     · 城市主干道 / 盘山主干道 / 轻轨走廊路
     · 老城爬坡巷道 / 梯坎街 / 平原居住区街道 / 老城市场街 / 城郊野路
     · 后巷 / 码头货运道
     · 滨江步道 / 山地步道 / 城市人行道 / 自行车道

   每种类型自己决定：路面材质与标线、人行道、路缘石、挡墙、护栏、
   中央分隔带、候车亭、路灯与踏步 —— 不是同一套条带换参数。

   另外统一提供三样底层零件：
     · 圆角折线：中心线在拐点处按等级倒圆角，路面不再硬折
     · 路口连接面：进口道裁到路口边界，路口中心补一块整体铺装
     · 路缘石：人行道与车行道之间的实体立面 + 顶面

   约束（务必保持）：
     · 行车面高度语义不变：永远是 terrainHeightAt + ASPHALT_LIFT
     · 新增几何只贴着路面与地形，不侵入建筑足迹
     · 每个路段新增三角面 ≤ 120
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;

const LINEAR_COLORS = new Map();
function hexToLinear(hex) {
  let c = LINEAR_COLORS.get(hex);
  if (!c) {
    const color = new THREE.Color(hex);
    c = [color.r, color.g, color.b];
    LINEAR_COLORS.set(hex, c);
  }
  return c;
}

/* ------------------------------------------------------------
   通用常量
   ------------------------------------------------------------ */

/** 路缘石高出车行面的高度（米）——重庆常见 12–15 cm */
export const CURB_HEIGHT = 0.13;
export const CURB_MIN_HEIGHT = 0.10;
export const CURB_MAX_HEIGHT = 0.18;
/** 路缘石顶面宽度（米） */
export const CURB_WIDTH = 0.24;
/** 双向路出现中央分隔带的最小路宽（米） */
export const MEDIAN_MIN_WIDTH = 14;
/** 单向宽路出现边侧分隔的最小路宽（米） */
export const MEDIAN_SIDE_MIN_WIDTH = 22;
/** 路口连接面相对车行面的抬升（米） */
export const JUNCTION_LIFT = 0.006;
/** 每个路段新增道路细节的三角面预算（路缘、分隔带、护栏、踏步、候车亭…） */
export const TRI_BUDGET = 120;

/* ------------------------------------------------------------
   等级配置
   ------------------------------------------------------------ */

/** 拐点倒角半径（米）：等级越高转角越大，符合真实街道的行车视距 */
const CORNER_RADIUS = {
  motorway: 12, motorway_link: 12, trunk: 12, trunk_link: 12,
  primary: 9, primary_link: 9,
  secondary: 7, secondary_link: 7,
  tertiary: 5, tertiary_link: 5,
  unclassified: 4, residential: 3.5, living_street: 3.5,
  service: 2,
  footway: 0, steps: 0, path: 0, cycleway: 0, track: 0, pedestrian: 0,
};

/** 车行道路面色：主干道浅、次要道中、后巷深而粗糙 */
const ASPHALT_TONE = {
  motorway: '#b0ada8', motorway_link: '#b0ada8',
  trunk: '#aeaba6', trunk_link: '#aeaba6',
  primary: '#a7a49d', primary_link: '#a5a29b',
  secondary: '#9e9b93', secondary_link: '#9c9991',
  tertiary: '#9a9790', tertiary_link: '#98958e',
  unclassified: '#95928b', residential: '#939089', living_street: '#8f8c85',
  service: '#8b8880',
};

/** 步行道类路面色：必须和沥青一眼分开 */
const PATH_TONE = {
  footway: '#a3a096', pedestrian: '#a3a096',
  steps: '#aaa598',
  path: '#8b8777', track: '#867f6c',
  cycleway: '#8f9a91',
};

const DEFAULT_ASPHALT = '#97948d';

/** 有标线的等级：主干道黄中线 + 白边线，次要道只有白车道线 */
const MAJOR_ROADS = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
]);
const MARKED_ROADS = new Set([
  ...MAJOR_ROADS,
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link',
]);

/** OSM 缺 width 标签时按等级回退（米） */
const WIDTH_FALLBACK = {
  motorway: 25, motorway_link: 12, trunk: 22, trunk_link: 12,
  primary: 14, primary_link: 9, secondary: 11, secondary_link: 8,
  tertiary: 8, tertiary_link: 7, residential: 6.5, unclassified: 6.5,
  living_street: 6, service: 4.5, footway: 1.8, pedestrian: 1.8,
  path: 1.8, steps: 1.8, cycleway: 2.5, track: 3.5,
};

/** oneway 为 null 表示 OSM 没标，不代表单向 —— 只有 true 才算单向 */
export function isOneway(road) {
  return road?.oneway === true;
}

/** 道路宽度：优先用 OSM 的 width 标签，缺失时按等级回退 */
export function roadWidthFor(road) {
  const w = Number(road?.widthMeters);
  if (Number.isFinite(w) && w > 0) return Math.max(1.8, w);
  return WIDTH_FALLBACK[road?.highway] ?? 6.5;
}

export function cornerRadius(highway) {
  const r = CORNER_RADIUS[highway];
  return r === undefined ? 3 : r;
}

export function surfaceTone(road) {
  if (!road || !road.highway) return DEFAULT_ASPHALT;
  return ASPHALT_TONE[road.highway] || PATH_TONE[road.highway] || DEFAULT_ASPHALT;
}

/**
 * 标线样式。沿用 road-markings.js 既有的四种样式编号：
 *   1 普通、2 主干道（黄中线 + 白边线 + 车道虚线）、3 单向/次要道（白车道线）、4 剧情桥
 * 返回 null 表示这条路面不画标线。
 */
export function markingStyle(road, width) {
  if (!road || !road.highway || road.tunnel) return null;
  if (!(width >= 6.5)) return null;
  const lanes = clamp(Math.round(Number(road.lanes) || 2), 1, 8);
  if (MAJOR_ROADS.has(road.highway)) return isOneway(road) ? 3 : 2;
  if (!MARKED_ROADS.has(road.highway)) return null;
  if (lanes < 3 && width < 9.5) return null;
  return 3;
}

/** 中央分隔带方案：双向宽路走中央，单向超宽路走边侧 */
export function medianPlan(road, width) {
  if (!road || !road.highway || road.tunnel) return null;
  if (isOneway(road)) {
    if (width < MEDIAN_SIDE_MIN_WIDTH) return null;
    return { kind: 'side', halfWidth: 0.9, offset: width / 2 - 1.6 };
  }
  if (width < MEDIAN_MIN_WIDTH) return null;
  const kind = (road.highway === 'motorway' || road.highway === 'trunk') ? 'rail' : 'plant';
  return { kind, halfWidth: clamp(width * 0.055, 0.7, 1.4), offset: 0 };
}

/* ------------------------------------------------------------
   圆角折线
   ------------------------------------------------------------ */

/** 两条线段的最短距离（用于倒角前检查会不会压到折线的别处）。 */
function segmentDistance(ax, az, bx, bz, cx, cz, dx, dz) {
  const px = bx - ax, pz = bz - az;
  const qx = dx - cx, qz = dz - cz;
  const rx = ax - cx, rz = az - cz;
  const a = px * px + pz * pz, b = px * qx + pz * qz, c = qx * qx + qz * qz;
  const d = px * rx + pz * rz, e = qx * rx + qz * rz;
  const denom = a * c - b * b;
  let s = 0, t = 0;
  if (denom > 1e-9) s = clamp((b * e - c * d) / denom, 0, 1);
  t = (b * s + e) / (c || 1);
  if (t < 0) { t = 0; s = clamp(-d / (a || 1), 0, 1); }
  else if (t > 1) { t = 1; s = clamp((b - d) / (a || 1), 0, 1); }
  const dxp = (rx + px * s) - qx * t;
  const dzp = (rz + pz * s) - qz * t;
  return Math.hypot(dxp, dzp);
}

/**
 * 把折线在拐点处倒成圆弧。
 * 切线长受拐点前后段长度的 1/3 限制：短边不够长时圆角自动收小，
 * 不会切进相邻路段造成自交。
 */
export function roundCenterline(points, radius, skip) {
  const pts = points || [];
  if (pts.length < 3 || !(radius > 0)) {
    return { points: pts.map((p) => [p[0], p[1]]), arcs: 0 };
  }
  const out = [[pts[0][0], pts[0][1]]];
  let arcs = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const c = pts[i], p = pts[i - 1], n = pts[i + 1];
    if (skip && skip(i)) { out.push([c[0], c[1]]); continue; }
    let ux = p[0] - c[0], uz = p[1] - c[1];
    let vx = n[0] - c[0], vz = n[1] - c[1];
    const ul = Math.hypot(ux, uz), vl = Math.hypot(vx, vz);
    if (ul < 0.05 || vl < 0.05) { out.push([c[0], c[1]]); continue; }
    ux /= ul; uz /= ul; vx /= vl; vz /= vl;
    const phi = Math.acos(clamp(ux * vx + uz * vz, -1, 1));   // 内夹角
    const turn = Math.PI - phi;                               // 折角
    if (turn < 0.035) { out.push([c[0], c[1]]); continue; }    // 近乎直线
    const half = phi * 0.5;
    const sinHalf = Math.sin(half);
    if (sinHalf < 1e-4) { out.push([c[0], c[1]]); continue; }
    let t = radius * Math.tan(turn * 0.5);
    const tMax = Math.min(ul, vl) / 3;                        // 前后段长度的 1/3
    if (t > tMax) t = tMax;
    if (t < 0.15) { out.push([c[0], c[1]]); continue; }
    const rEff = t / Math.tan(turn * 0.5);
    // 圆弧如果压到了折线的别处（OSM 里有折返的退化 way），
    // 倒角就会自己咬自己 —— 那种拐点保持硬角。
    const tx = c[0] + ux * t, tz = c[1] + uz * t;
    const bx2 = c[0] + vx * t, bz2 = c[1] + vz * t;
    let blocked = false;
    for (let k = 0; k < pts.length - 1 && !blocked; k++) {
      if (k === i - 1 || k === i) continue;                 // 相邻段不算
      if (segmentDistance(tx, tz, bx2, bz2, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]) < 1.0) {
        blocked = true;
      }
    }
    if (blocked) { out.push([c[0], c[1]]); continue; }
    let bx = ux + vx, bz = uz + vz;
    const bl = Math.hypot(bx, bz);
    if (bl < 1e-6) { out.push([c[0], c[1]]); continue; }
    bx /= bl; bz /= bl;
    const d = rEff / sinHalf;
    const ox = c[0] + bx * d, oz = c[1] + bz * d;
    const t1 = [c[0] + ux * t, c[1] + uz * t];
    const t2 = [c[0] + vx * t, c[1] + vz * t];
    const a1 = Math.atan2(t1[1] - oz, t1[0] - ox);
    const a2 = Math.atan2(t2[1] - oz, t2[0] - ox);
    let delta = a2 - a1;
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta < -Math.PI) delta += Math.PI * 2;
    const segs = Math.max(2, Math.ceil(Math.abs(delta) / 0.35));  // 每段转角 ≤ 20°
    // 弧段太短时倒角没有意义（会留下一堆零长小段），这种拐点保持硬角
    if (2 * rEff * Math.sin(Math.abs(delta) / (2 * segs)) < 0.05) { out.push([c[0], c[1]]); continue; }
    out.push(t1);
    for (let k = 1; k < segs; k++) {
      const a = a1 + delta * (k / segs);
      out.push([ox + Math.cos(a) * rEff, oz + Math.sin(a) * rEff]);
    }
    out.push(t2);
    arcs++;
  }
  out.push([pts[pts.length - 1][0], pts[pts.length - 1][1]]);
  return { points: out, arcs };
}

/** 折线上大于阈值的折角个数（自检用：圆角化后应显著减少） */
export function countHardCorners(points, threshold = 0.44) {
  const pts = points || [];
  let count = 0, sum = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const d1 = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const d2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
    let diff = Math.abs(d2 - d1);
    if (diff > Math.PI) diff = 2 * Math.PI - diff;
    if (diff > threshold) { count++; sum += diff; }
  }
  return { count, average: count ? sum / count : 0 };
}

/* ------------------------------------------------------------
   路口连接面
   ------------------------------------------------------------ */

function polygonArea(ring) {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    s += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return s * 0.5;
}

/**
 * 计算一个路口的连接面。
 *
 * 路口面 = 各条进口道走廊的并集，每条走廊在自己的裁切线处截断。
 * 直接把各条裁切线首尾相连会自交（两条夹角小的腿，切线段会互相穿过），
 * 所以改成「从路口中心按角度射线求并集边界」：
 * 每个方向上取所有走廊中最远的那条边，半径就是边界位置。
 * 这样得到的环一定是星形的（不会自交），而且每个顶点都落在某条腿的
 * 边线或裁切线上 —— 到该腿中心线的横向距离不会超过半宽。
 *
 * legs 描述各进口道：{ dx, dz, width, offset }
 *   dx/dz 是从路口中心指向路口外的单位方向；
 *   offset 是道路中心线相对路口中心的横向偏移（米）。
 * radii[i] 是第 i 条进口道应被裁到的距离：裁完之后条带不再压盖路口中心。
 */
export function junctionFace(junction) {
  const legs = (junction.legs || []).filter((leg) => Number.isFinite(leg.dx) && Number.isFinite(leg.dz));
  if (legs.length < 3) return null;
  const jx = junction.x, jz = junction.z;
  const arms = legs.map((leg) => {
    const l = Math.hypot(leg.dx, leg.dz) || 1;
    const ax = leg.dx / l, az = leg.dz / l;
    const h = Math.max(1.1, leg.width / 2);
    // 横向偏移必须小于半宽，否则路口中心会落在走廊之外，
    // 星形假设就不成立了（这里同时收紧了偏移，裁切线与路面仍然对齐）。
    const offset = clamp(leg.offset || 0, -h * 0.8, h * 0.8);
    return { ax, az, px: -az, pz: ax, h, offset, r: Math.max(h + 1.4, 3.2) };
  });
  const SAMPLES = 48;
  const ring = [];
  for (let s = 0; s < SAMPLES; s++) {
    const angle = (s / SAMPLES) * Math.PI * 2;
    const ux = Math.cos(angle), uz = Math.sin(angle);
    let best = 0;
    for (const arm of arms) {
      const axial = ux * arm.ax + uz * arm.az;
      if (axial <= 1e-6) continue;              // 这条射线不进入这条腿的走廊
      const lateral = ux * arm.px + uz * arm.pz;
      let t = arm.r / axial;                  // 裁切线
      if (lateral > 1e-9) t = Math.min(t, (arm.offset + arm.h) / lateral);
      else if (lateral < -1e-9) t = Math.min(t, (arm.offset - arm.h) / lateral);
      if (t > best) best = t;
    }
    // 所有进口道都在同一个方向时（分叉口），背面没有铺装：
    // 边界在路口中心收成一个尖点，而不是把整个街区填成沥青。
    ring.push(best > 0 ? [jx + ux * best, jz + uz * best] : [jx, jz]);
  }
  const area = Math.abs(polygonArea(ring));
  if (!(area > 0.01)) return null;
  return {
    x: jx, z: jz, ring, area,
    radii: arms.map((arm) => arm.r),
    legs: legs.map((leg, i) => ({ ...leg, offset: arms[i].offset, r: arms[i].r })),
  };
}

/* ------------------------------------------------------------
   几何原语
   ------------------------------------------------------------ */

function faceNormal(p0, p1, p2) {
  const ax = p1[0] - p0[0], ay = p1[1] - p0[1], az = p1[2] - p0[2];
  const bx = p2[0] - p0[0], by = p2[1] - p0[1], bz = p2[2] - p0[2];
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/** 发一个四边形并自动校正绕向，使法线朝向 normal */
function quadFacing(builder, pts, normal, color, uvScale = 0.25) {
  const n = faceNormal(pts[0], pts[1], pts[2]);
  const order = (n[0] * normal[0] + n[1] * normal[1] + n[2] * normal[2]) >= 0
    ? pts : [pts[3], pts[2], pts[1], pts[0]];
  const base = builder.count;
  for (const p of order) {
    builder.vertex(p[0], p[1], p[2], normal[0], normal[1], normal[2], p[0] * uvScale, p[2] * uvScale, color);
  }
  builder.quad(base, base + 1, base + 2, base + 3);
  return 2;
}

/** 发一个水平面片（法线朝上） */
function quadUp(builder, pts, color, uvScale = 0.25) {
  return quadFacing(builder, pts, [0, 1, 0], color, uvScale);
}

/**
 * 路缘石：车行道与人行道之间的实体边界。
 * 立面朝向车行道，顶面水平，外沿落到人行道面。
 */
export function emitCurb(ctx, a, b, roadWidth, side) {
  const { builder, surfaceAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.4) return 0;
  const nx = -dz / len * side, nz = dx / len * side;
  const inner = roadWidth / 2;
  const outer = inner + CURB_WIDTH;
  const ax = a[0] + nx * inner, az = a[1] + nz * inner;
  const bx = b[0] + nx * inner, bz = b[1] + nz * inner;
  const ox = a[0] + nx * outer, oz = a[1] + nz * outer;
  const px = b[0] + nx * outer, pz = b[1] + nz * outer;
  const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
  const ayTop = ay + CURB_HEIGHT, byTop = by + CURB_HEIGHT;
  const walk = ctx.walkRise ?? 0;
  const oy = ay + walk, py = by + walk;
  const color = hexToLinear('#b7b4ac');
  let tris = 0;
  tris += quadFacing(builder,
    [[ax, ay, az], [bx, by, bz], [bx, byTop, bz], [ax, ayTop, az]],
    [-nx, 0, -nz], color);
  tris += quadUp(builder,
    [[ax, ayTop, az], [bx, byTop, bz], [px, byTop, pz], [ox, ayTop, oz]], color);
  if (walk > 0.02) {
    tris += quadFacing(builder,
      [[ox, ayTop, oz], [px, byTop, pz], [px, py, pz], [ox, oy, oz]],
      [nx, 0, nz], color);
  }
  return tris;
}

/** 中央分隔带 / 边侧分隔带：不改变行车面高度，只在路面上起一条低矮构筑物 */
export function emitMedian(ctx, a, b, plan) {
  const { builder, surfaceAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.5 || !plan) return 0;
  const ux = dx / len, uz = dz / len;
  const nx = -uz, nz = ux;
  const mid = plan.offset || 0;
  const hw = plan.halfWidth;
  const kerb = 0.16;
  const kerbH = 0.19;
  const kerbColor = hexToLinear('#b0ada4');
  let tris = 0;
  for (const side of [1, -1]) {
    const ix = nx * (hw + kerb * 0.5) * side, iz = nz * (hw + kerb * 0.5) * side;
    const ax = a[0] + ix, az = a[1] + iz;
    const bx = b[0] + ix, bz = b[1] + iz;
    const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
    const sx = nx * (hw - kerb * 0.5) * side, sz = nz * (hw - kerb * 0.5) * side;
    const sax = a[0] + sx, saz = a[1] + sz;
    const sbx = b[0] + sx, sbz = b[1] + sz;
    const say = surfaceAt(sax, saz), sby = surfaceAt(sbx, sbz);
    tris += quadFacing(builder,
      [[ax, ay, az], [bx, by, bz], [bx, by + kerbH, bz], [ax, ay + kerbH, az]],
      [nx * side, 0, nz * side], kerbColor);
    tris += quadUp(builder,
      [[ax, ay + kerbH, az], [bx, by + kerbH, bz], [sbx, sby + kerbH, sbz], [sax, say + kerbH, saz]], kerbColor);
  }
  if (plan.kind === 'plant') {
    const green = hexToLinear('#5f7a4c');
    const ax = a[0] + nx * mid, az = a[1] + nz * mid;
    const bx = b[0] + nx * mid, bz = b[1] + nz * mid;
    const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
    const sx = nx * (hw - kerb) * 0.5, sz = nz * (hw - kerb) * 0.5;
    tris += quadUp(builder, [
      [ax + sx, ay + kerbH - 0.02, az + sz], [bx + sx, by + kerbH - 0.02, bz + sz],
      [bx - sx, by + kerbH - 0.02, bz - sz], [ax - sx, ay + kerbH - 0.02, az - sz],
    ], green);
  } else if (plan.kind === 'rail') {
    const steel = hexToLinear('#9aa0a4');
    const ax = a[0] + nx * mid, az = a[1] + nz * mid;
    const bx = b[0] + nx * mid, bz = b[1] + nz * mid;
    const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
    tris += quadFacing(builder,
      [[ax, ay + 0.7, az], [bx, by + 0.7, bz], [bx, by + 0.9, bz], [ax, ay + 0.9, az]],
      [nx, 0, nz], steel);
    const count = Math.max(1, Math.floor(len / 6));
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      const px = lerp(ax, bx, t), pz = lerp(az, bz, t);
      const py = lerp(ay, by, t);
      const w = 0.07;
      const p0 = [px - ux * w, py, pz - uz * w];
      const p1 = [px + ux * w, py, pz + uz * w];
      tris += quadFacing(builder,
        [[p0[0], p0[1], p0[2]], [p1[0], p1[1], p1[2]], [p1[0], py + 0.9, p1[2]], [p0[0], p0[1] + 0.9, p0[2]]],
        [nx, 0, nz], steel);
    }
  }
  return tris;
}

/** 路边护栏（主干道 / 匝道 / 高架）：横梁 + 立柱 */
export function emitGuardRail(ctx, a, b, offset, side) {
  const { builder, surfaceAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 1) return 0;
  const ux = dx / len, uz = dz / len;
  const nx = -uz * side, nz = ux * side;
  const ax = a[0] + nx * offset, az = a[1] + nz * offset;
  const bx = b[0] + nx * offset, bz = b[1] + nz * offset;
  const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
  const steel = hexToLinear('#979ca0');
  let tris = 0;
  tris += quadFacing(builder,
    [[ax, ay + 0.52, az], [bx, by + 0.52, bz], [bx, by + 0.86, bz], [ax, ay + 0.86, az]],
    [-nx, 0, -nz], steel);
  const count = Math.max(1, Math.floor(len / 4.5));
  for (let i = 0; i <= count; i++) {
    const t = i / count;
    const px = lerp(ax, bx, t), pz = lerp(az, bz, t);
    const py = lerp(ay, by, t);
    const w = 0.06;
    const p0 = [px - ux * w, py, pz - uz * w];
    const p1 = [px + ux * w, py, pz + uz * w];
    tris += quadFacing(builder,
      [[p0[0], p0[1], p0[2]], [p1[0], p1[1], p1[2]], [p1[0], py + 0.88, p1[2]], [p0[0], p0[1] + 0.88, p0[2]]],
      [-nx, 0, -nz], steel);
  }
  return tris;
}

/**
 * 挡墙：上坡一侧的土壁必须有实体挡墙，否则坡面会直接压到路面上。
 * 只在墙后地形明显高于路面时才生成。
 */
export function emitRetainingWall(ctx, a, b, roadWidth, side, probe = 6.5) {
  const { builder, surfaceAt, groundAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 1.5) return 0;
  const nx = -dz / len * side, nz = dx / len * side;
  const edge = roadWidth / 2 + 0.3;
  const ax = a[0] + nx * edge, az = a[1] + nz * edge;
  const bx = b[0] + nx * edge, bz = b[1] + nz * edge;
  const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
  const outA = groundAt(a[0] + nx * (edge + probe), a[1] + nz * (edge + probe));
  const outB = groundAt(b[0] + nx * (edge + probe), b[1] + nz * (edge + probe));
  const topA = Math.max(outA, ay + 0.2);
  const topB = Math.max(outB, by + 0.2);
  if (topA - ay < 0.55 && topB - by < 0.55) return 0;
  const stone = hexToLinear('#a39c8d');
  const coping = hexToLinear('#b3ac9c');
  let tris = 0;
  tris += quadFacing(builder,
    [[ax, ay, az], [bx, by, bz], [bx, topB, bz], [ax, topA, az]],
    [-nx, 0, -nz], stone);
  tris += quadUp(builder,
    [[ax, topA, az], [bx, topB, bz],
      [bx + nx * 0.32, topB, bz + nz * 0.32], [ax + nx * 0.32, topA, az + nz * 0.32]], coping);
  return tris;
}

/** 隧道口 / 轻轨下穿门框：两道侧墙 + 一道过梁 */
export function emitPortalFrame(ctx, a, b, roadWidth, height) {
  const { builder, surfaceAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.5) return 0;
  const ux = dx / len, uz = dz / len;
  const nx = -uz, nz = ux;
  const y = surfaceAt((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5);
  const edge = roadWidth / 2 + 0.25;
  const concrete = hexToLinear('#9c9a92');
  let tris = 0;
  for (const side of [1, -1]) {
    const ax = a[0] + nx * edge * side, az = a[1] + nz * edge * side;
    const bx = b[0] + nx * edge * side, bz = b[1] + nz * edge * side;
    const w = 0.35;
    tris += quadFacing(builder,
      [[ax - ux * w, y, az - uz * w], [bx - ux * w, y, bz - uz * w],
        [bx - ux * w, y + height, bz - uz * w], [ax - ux * w, y + height, az - uz * w]],
      [nx * side, 0, nz * side], concrete);
    tris += quadFacing(builder,
      [[ax + ux * w, y, az + uz * w], [bx + ux * w, y, bz + uz * w],
        [bx + ux * w, y + height, bz + uz * w], [ax + ux * w, y + height, az + uz * w]],
      [-nx * side, 0, -nz * side], concrete);
  }
  // 过梁
  const lx = a[0] - nx * (edge + 0.35), lz = a[1] - nz * (edge + 0.35);
  const rx = a[0] + nx * (edge + 0.35), rz = a[1] + nz * (edge + 0.35);
  const lx2 = b[0] - nx * (edge + 0.35), lz2 = b[1] - nz * (edge + 0.35);
  const rx2 = b[0] + nx * (edge + 0.35), rz2 = b[1] + nz * (edge + 0.35);
  tris += quadFacing(builder,
    [[lx, y + height, lz], [lx2, y + height, lz2], [lx2, y + height + 0.8, lz2], [lx, y + height + 0.8, lz]],
    [0, 0, 1], concrete);
  tris += quadFacing(builder,
    [[rx, y + height, rz], [rx2, y + height, rz2], [rx2, y + height + 0.8, rz2], [rx, y + height + 0.8, rz]],
    [0, 0, -1], concrete);
  tris += quadUp(builder,
    [[lx, y + height + 0.8, lz], [rx, y + height + 0.8, rz], [rx2, y + height + 0.8, rz2], [lx2, y + height + 0.8, lz2]],
    concrete);
  return tris;
}

/** 高杆灯（码头 / 货运道）：一根高杆 + 两盏投光灯 */
export function emitLightMast(ctx, x, z, dirX, dirZ, height = 11) {
  const { builder, surfaceAt } = ctx;
  const l = Math.hypot(dirX, dirZ) || 1;
  const ux = dirX / l, uz = dirZ / l;
  const nx = -uz, nz = ux;
  const y = surfaceAt(x, z);
  const pole = hexToLinear('#7d838a');
  const lamp = hexToLinear('#ffe0ad');
  let tris = 0;
  const w = 0.13;
  tris += quadFacing(builder,
    [[x - ux * w, y, z - uz * w], [x + ux * w, y, z + uz * w],
      [x + ux * w, y + height, z + uz * w], [x - ux * w, y + height, z - uz * w]],
    [nx, 0, nz], pole);
  for (const side of [1, -1]) {
    const lx = x + ux * 0.9 * side, lz = z + uz * 0.9 * side;
    tris += quadFacing(builder,
      [[lx - nx * 0.3, y + height - 0.12, lz - nz * 0.3], [lx + nx * 0.3, y + height - 0.12, lz + nz * 0.3],
        [lx + nx * 0.3, y + height + 0.12, lz + nz * 0.3], [lx - nx * 0.3, y + height + 0.12, lz - nz * 0.3]],
      [0, -1, 0], lamp);
  }
  return tris;
}

/** 扶手 / 临江栏杆：立柱 + 扶手 */
export function emitHandrail(ctx, a, b, offset, height = 1.05) {
  const { builder, surfaceAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 1) return 0;
  const ux = dx / len, uz = dz / len;
  const nx = -uz, nz = ux;
  const ax = a[0] + nx * offset, az = a[1] + nz * offset;
  const bx = b[0] + nx * offset, bz = b[1] + nz * offset;
  const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
  const steel = hexToLinear('#8b9095');
  let tris = 0;
  tris += quadFacing(builder,
    [[ax, ay + height, az], [bx, by + height, bz], [bx, by + height + 0.06, bz], [ax, ay + height + 0.06, az]],
    [-nx, 0, -nz], steel);
  const count = Math.max(1, Math.floor(len / 3));
  for (let i = 0; i <= count; i++) {
    const t = i / count;
    const px = lerp(ax, bx, t), pz = lerp(az, bz, t);
    const py = lerp(ay, by, t);
    const w = 0.045;
    const p0 = [px - ux * w, py, pz - uz * w];
    const p1 = [px + ux * w, py, pz + uz * w];
    tris += quadFacing(builder,
      [[p0[0], p0[1], p0[2]], [p1[0], p1[1], p1[2]], [p1[0], py + height + 0.06, p1[2]], [p0[0], p0[1] + 0.0 + height + 0.06, p0[2]]],
      [-nx, 0, -nz], steel);
  }
  return tris;
}

/**
 * 铺装收边：步道两侧的一条石质边带。
 * 步道没有路缘石，但必须有一条明确的边，否则就是「一条颜色略浅的带子」。
 */
export function emitPathEdge(ctx, a, b, width, side) {
  const { builder, surfaceAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.4) return 0;
  const nx = -dz / len * side, nz = dx / len * side;
  const inner = width / 2;
  const outer = inner + 0.2;
  const ax = a[0] + nx * inner, az = a[1] + nz * inner;
  const bx = b[0] + nx * inner, bz = b[1] + nz * inner;
  const ox = a[0] + nx * outer, oz = a[1] + nz * outer;
  const px = b[0] + nx * outer, pz = b[1] + nz * outer;
  const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
  const stone = hexToLinear('#b0aca2');
  let tris = 0;
  tris += quadFacing(builder,
    [[ax, ay, az], [bx, by, bz], [bx, by + 0.05, bz], [ax, ay + 0.05, az]],
    [-nx, 0, -nz], stone);
  tris += quadUp(builder,
    [[ax, ay + 0.05, az], [bx, by + 0.05, bz], [px, by + 0.05, pz], [ox, ay + 0.05, oz]], stone);
  return tris;
}

/**
 * 绿化带：居住区街道在路缘与步道之间留一条种植带，
 * 是平原居住区街道与老城市场街最直观的区别。
 */
export function emitGreenStrip(ctx, a, b, roadWidth, side) {
  const { builder, surfaceAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.4) return 0;
  const nx = -dz / len * side, nz = dx / len * side;
  const inner = roadWidth / 2;
  const outer = inner + 0.9;
  const ax = a[0] + nx * inner, az = a[1] + nz * inner;
  const bx = b[0] + nx * inner, bz = b[1] + nz * inner;
  const ox = a[0] + nx * outer, oz = a[1] + nz * outer;
  const px = b[0] + nx * outer, pz = b[1] + nz * outer;
  const ay = surfaceAt(ax, az), by = surfaceAt(bx, bz);
  const grass = hexToLinear('#6a7f4f');
  const soil = hexToLinear('#7a6a55');
  let tris = 0;
  tris += quadUp(builder,
    [[ax, ay + 0.02, az], [bx, by + 0.02, bz], [px, by + 0.02, pz], [ox, ay + 0.02, oz]], soil);
  tris += quadUp(builder,
    [[ax + nx * 0.12, ay + 0.06, az + nz * 0.12], [bx + nx * 0.12, by + 0.06, bz + nz * 0.12],
      [px - nx * 0.12, by + 0.06, pz - nz * 0.12], [ox - nx * 0.12, ay + 0.06, oz - nz * 0.12]], grass);
  return tris;
}

/**
 * 街市雨棚：老城市场街沿街搭的遮阳棚 + 摊位基座。
 * 这是市场街与普通居住区街道最直观的区别。
 */
export function emitAwning(ctx, x, z, dirX, dirZ) {
  const { builder, surfaceAt } = ctx;
  const l = Math.hypot(dirX, dirZ) || 1;
  const ux = dirX / l, uz = dirZ / l;
  const nx = -uz, nz = ux;
  const y = surfaceAt(x, z);
  const len = 2.6, depth = 1.5;
  const canvas = hexToLinear('#9c6f52');
  const pole = hexToLinear('#6d6a63');
  const stall = hexToLinear('#8a6b4e');
  let tris = 0;
  const corner = (s, d, dy) => [x + ux * s * len * 0.5 + nx * d * depth * 0.5, y + dy, z + uz * s * len * 0.5 + nz * d * depth * 0.5];
  // 棚顶：从墙面向街面下倾
  const a0 = corner(-1, -1, 2.7), a1 = corner(1, -1, 2.7);
  const b0 = corner(-1, 1, 2.25), b1 = corner(1, 1, 2.25);
  tris += quadFacing(builder, [a0, a1, b1, b0], [0, 1, 0], canvas);
  tris += quadFacing(builder, [b0, b1, a1, a0], [0, -1, 0], canvas);
  // 两根撑杆
  for (const s of [-1, 1]) {
    const p = corner(s, 1, 0);
    const w = 0.06;
    const p0 = [p[0] - ux * w, p[1], p[2] - uz * w];
    const p1 = [p[0] + ux * w, p[1], p[2] + uz * w];
    tris += quadFacing(builder,
      [[p0[0], p0[1], p0[2]], [p1[0], p1[1], p1[2]], [p1[0], p1[1] + 2.3, p1[2]], [p0[0], p0[1] + 2.3, p0[2]]],
      [nx, 0, nz], pole);
  }
  // 摊位基座
  const s0 = corner(-1, 1, 0), s1 = corner(1, 1, 0);
  tris += quadFacing(builder,
    [[s0[0], s0[1], s0[2]], [s1[0], s1[1], s1[2]], [s1[0], s1[1] + 0.85, s1[2]], [s0[0], s0[1] + 0.85, s0[2]]],
    [-nx, 0, -nz], stall);
  return tris;
}

/** 公交候车亭：顶棚 + 两根立柱 + 背板 + 站牌 */
export function emitBusStop(ctx, x, z, dirX, dirZ) {
  const { builder, surfaceAt } = ctx;
  const l = Math.hypot(dirX, dirZ) || 1;
  const ux = dirX / l, uz = dirZ / l;
  const nx = -uz, nz = ux;
  const y = surfaceAt(x, z);
  const len = 3.4, depth = 1.25, h = 2.45;
  const frame = hexToLinear('#7d838a');
  const panel = hexToLinear('#9fb0bd');
  let tris = 0;
  const corner = (s, d, dy) => [x + ux * s * len * 0.5 + nx * d * depth * 0.5, y + dy, z + uz * s * len * 0.5 + nz * d * depth * 0.5];
  tris += quadUp(builder, [corner(-1, -1, h), corner(1, -1, h), corner(1, 1, h), corner(-1, 1, h)], frame, 0.3);
  const backA = corner(-1, 1, 0.5), backB = corner(1, 1, 0.5);
  tris += quadFacing(builder,
    [[backA[0], backA[1], backA[2]], [backB[0], backB[1], backB[2]], [backB[0], backB[1] + 1.3, backB[2]], [backA[0], backA[1] + 1.3, backA[2]]],
    [nx, 0, nz], panel, 0.3);
  for (const s of [-1, 1]) {
    const p = corner(s, -1, 0);
    const w = 0.07;
    const p0 = [p[0] - ux * w, p[1], p[2] - uz * w];
    const p1 = [p[0] + ux * w, p[1], p[2] + uz * w];
    tris += quadFacing(builder,
      [[p0[0], p0[1], p0[2]], [p1[0], p1[1], p1[2]], [p1[0], p1[1] + h, p1[2]], [p0[0], p0[1] + h, p0[2]]],
      [nx, 0, nz], frame);
  }
  const sx = x + ux * (len * 0.5 + 0.5), sz = z + uz * (len * 0.5 + 0.5);
  const sy = surfaceAt(sx, sz);
  const post = hexToLinear('#6f757b');
  tris += quadFacing(builder,
    [[sx - ux * 0.05, sy, sz - uz * 0.05], [sx + ux * 0.05, sy, sz + uz * 0.05],
      [sx + ux * 0.05, sy + 2.2, sz + uz * 0.05], [sx - ux * 0.05, sy + 2.2, sz - uz * 0.05]],
    [nx, 0, nz], post);
  const sign = hexToLinear('#3f6f9c');
  tris += quadFacing(builder,
    [[sx - ux * 0.02, sy + 1.9, sz - uz * 0.02], [sx + ux * 0.02, sy + 1.9, sz + uz * 0.02],
      [sx + ux * 0.02, sy + 2.35, sz + uz * 0.02], [sx - ux * 0.02, sy + 2.35, sz - uz * 0.02]],
    [nx, 0, nz], sign);
  return tris;
}

/**
 * 台阶：沿路段起真实踏步。每级踏面水平、踢面竖直，两侧补裙边盖住接缝。
 * 只做视觉，不改变台阶路段的可行走高度语义。
 */
export function emitSteps(ctx, a, b, halfWidth) {
  const { builder, surfaceAt, groundAt } = ctx;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.5) return 0;
  const ux = dx / len, uz = dz / len;
  const nx = -uz, nz = ux;
  const ya = surfaceAt(a[0], a[1]);
  const yb = surfaceAt(b[0], b[1]);
  const rise = yb - ya;
  let count = Math.round(Math.abs(rise) / 0.15);
  const maxCount = Math.floor(len / 0.3);
  if (count > maxCount) count = maxCount;
  if (count < 1) return 0;
  const depth = len / count;
  const step = rise / count;
  const tread = hexToLinear('#a9a496');
  const riserColor = hexToLinear('#8f8b7d');
  let tris = 0;
  for (let k = 0; k < count; k++) {
    const s0 = k * depth, s1 = (k + 1) * depth;
    const x0 = a[0] + ux * s0, z0 = a[1] + uz * s0;
    const x1 = a[0] + ux * s1, z1 = a[1] + uz * s1;
    const y0 = ya + step * k;
    const y1 = ya + step * (k + 1);
    const top0 = y0 + 0.035, top1 = y1 + 0.035;
    const l0 = [x0 + nx * halfWidth, z0 + nz * halfWidth];
    const r0 = [x0 - nx * halfWidth, z0 - nz * halfWidth];
    const l1 = [x1 + nx * halfWidth, z1 + nz * halfWidth];
    const r1 = [x1 - nx * halfWidth, z1 - nz * halfWidth];
    tris += quadUp(builder, [
      [l0[0], top0, l0[1]], [r0[0], top0, r0[1]], [r1[0], top1, r1[1]], [l1[0], top1, l1[1]],
    ], tread);
    tris += quadFacing(builder, [
      [l1[0], top1, l1[1]], [r1[0], top1, r1[1]], [r1[0], y1, r1[1]], [l1[0], y1, l1[1]],
    ], [ux, 0, uz], riserColor);
    for (const side of [1, -1]) {
      const e0 = side > 0 ? l0 : r0;
      const e1 = side > 0 ? l1 : r1;
      const g0 = groundAt(e0[0], e0[1]);
      const g1 = groundAt(e1[0], e1[1]);
      tris += quadFacing(builder, [
        [e0[0], top0, e0[1]], [e1[0], top1, e1[1]], [e1[0], g1, e1[1]], [e0[0], g0, e0[1]],
      ], [nx * side, 0, nz * side], riserColor);
    }
  }
  return tris;
}

/**
 * 路口连接面：把进口道之间的那块空地补成整体铺装。
 */
export function emitJunctionFace(ctx, face) {
  const { builder, surfaceAt } = ctx;
  if (!face || !face.ring || face.ring.length < 3) return 0;
  const color = hexToLinear(ctx.tone || DEFAULT_ASPHALT);
  const lift = JUNCTION_LIFT;
  const jx = face.x, jz = face.z;
  const ring = face.ring;
  /* 路口面是星形的（每条进口道走廊都含路口中心），
     所以从中心扇形三角化即可；分叉口的尖点会产生零面积三角形，跳过。 */
  const base = builder.count;
  for (const p of ring) {
    builder.vertex(p[0], surfaceAt(p[0], p[1]) + lift, p[1], 0, 1, 0, p[0] * 0.25, p[1] * 0.25, color);
  }
  builder.vertex(jx, surfaceAt(jx, jz) + lift, jz, 0, 1, 0, jx * 0.25, jz * 0.25, color);
  const center = base + ring.length;
  let tris = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = base + i;
    const b = base + ((i + 1) % ring.length);
    if (Math.abs(ring[i][0] - jx) < 1e-6 && Math.abs(ring[i][1] - jz) < 1e-6) continue;
    if (Math.abs(ring[(i + 1) % ring.length][0] - jx) < 1e-6
      && Math.abs(ring[(i + 1) % ring.length][1] - jz) < 1e-6) continue;
    builder.triangle(center, b, a);
    tris++;
  }
  return tris;
}

/* ------------------------------------------------------------
   道路语境与岔口检测
   ------------------------------------------------------------ */

/**
 * 踏步归属：同一条路段只能由一套系统铺踏步。
 *   · OSM 标为 steps 的真实梯坎由 hillside-stairs 系统负责
 *     （它按地形高差反推踏步，只覆盖 12%~65% 坡度的路段）；
 *   · hillside 系统没有产出梯坎的路段（坡度太平缓、或被保留区跳过），
 *     才由道路类型配方补一级台阶；
 *   · 其余等级（老城爬坡巷道、山地步道）的踏步只属于道路类型配方。
 */
export function stepsOwner(road, hasFlight) {
  if (hasFlight) return 'hillside';
  if (road?.highway === 'steps') return 'type';
  return 'type';
}


/**
 * 一条路的语境：坡度、离江距离、是否在城区、是否从高架轻轨下穿过。
 * 采样函数由调用方提供（地形高程 / 岸线距离 / 城区判定 / 轻轨邻近），
 * 这样 realcity 与自检脚本用的是同一套判据。
 */
export function roadContext(road, sample) {
  const pts = road.centerline || [];
  let steepLen = 0, total = 0;
  let urbanCells = 0, cells = 0;
  let river = 9999;
  let nearRail = false;
  const step = Math.max(1, Math.floor(pts.length / 12));
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (i > 0) {
      const run = Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]);
      if (run > 0.5) {
        total += run;
        const dy = Math.abs(sample.heightAt(p[0], p[1]) - sample.heightAt(pts[i - 1][0], pts[i - 1][1]));
        if (dy / run > 0.09) steepLen += run;
      }
    }
    if (i % step === 0) {
      const d = sample.riverAt(p[0], p[1]);
      if (d < river) river = d;
      cells++;
      if (sample.urbanAt(p[0], p[1])) urbanCells++;
      if (!nearRail && sample.nearRail(p[0], p[1])) nearRail = true;
    }
  }
  return {
    steepFrac: total ? steepLen / total : 0,
    riverDistance: river,
    urban: cells ? urbanCells / cells > 0.5 : false,
    nearRail,
    named: !!road.name,
    width: roadWidthFor(road),
  };
}

/**
 * 找出真实岔口。
 * OSM 把路口拆成多条 way：一个 2.5 m 量化格里出现 ≥3 条不同 way，
 * 且这些 way 共享同一个节点，说明这里确实是岔口。
 * 返回每个岔口的位置、进口道（含裁切距离）与路口连接面，
 * 以及每条进口道应当被裁到的端点坐标。
 */
export function findJunctions(roads) {
  const QUANT = 2.5;
  const SKIP = new Set(['footway', 'steps', 'path', 'cycleway', 'track', 'corridor', 'elevator']);
  const buckets = new Map();
  for (const road of roads) {
    if (road.tunnel || road.bridge || SKIP.has(road.highway)) continue;
    const pts = road.centerline;
    if (!pts || pts.length < 2) continue;
    const width = roadWidthFor(road);
    for (let i = 0; i < pts.length; i++) {
      const x = pts[i][0], z = pts[i][1];
      const key = Math.round(x / QUANT) * 300007 + Math.round(z / QUANT);
      let b = buckets.get(key);
      if (!b) buckets.set(key, b = { sx: 0, sz: 0, n: 0, ways: new Map() });
      b.sx += x; b.sz += z; b.n++;
      let w = b.ways.get(road.id);
      if (!w) { w = { road, pts, width, hits: [] }; b.ways.set(road.id, w); }
      w.hits.push(i);
    }
  }
  const out = [];
  for (const b of buckets.values()) {
    if (b.ways.size < 3 || b.n < 3) continue;
    const jx = b.sx / b.n, jz = b.sz / b.n;
    const legs = [];
    for (const w of b.ways.values()) {
      if (legs.length >= 6) break;
      const pts = w.pts;
      // 只认「与别的 way 共用节点」的端点：同格但没共节点的 way 只是路过
      let anchor = null, anchorIndex = -1;
      for (const i of w.hits) {
        const p = pts[i];
        let shared = false;
        for (const other of b.ways.values()) {
          if (other === w) continue;
          for (const j of other.hits) {
            const q = other.pts[j];
            if (Math.abs(q[0] - p[0]) < 0.7 && Math.abs(q[1] - p[1]) < 0.7) { shared = true; break; }
          }
          if (shared) break;
        }
        if (!shared) continue;
        anchor = p; anchorIndex = i;
        break;
      }
      if (!anchor) continue;
      let dirIndex;
      if (anchorIndex === 0) dirIndex = 1;
      else if (anchorIndex === pts.length - 1) dirIndex = pts.length - 2;
      else {
        const d0 = Math.hypot(pts[anchorIndex - 1][0] - jx, pts[anchorIndex - 1][1] - jz);
        const d1 = Math.hypot(pts[anchorIndex + 1][0] - jx, pts[anchorIndex + 1][1] - jz);
        dirIndex = d0 >= d1 ? anchorIndex - 1 : anchorIndex + 1;
      }
      const q = pts[dirIndex];
      const dx = q[0] - jx, dz = q[1] - jz;
      const len = Math.hypot(dx, dz);
      if (len < 0.5) continue;
      const ax = dx / len, az = dz / len;
      const offset = (anchor[0] - jx) * -az + (anchor[1] - jz) * ax;
      legs.push({ dx: ax, dz: az, width: w.width, offset, road: w.road, nodeIndex: anchorIndex });
    }
    if (legs.length < 3) continue;
    const face = junctionFace({ x: jx, z: jz, legs });
    if (!face) continue;
    // 进口道裁到路口边界：端点沿进口道方向外推到 face 给出的距离
    const clips = [];
    for (const leg of face.legs) {
      const end = leg.road.centerline.length - 1;
      if (leg.nodeIndex !== 0 && leg.nodeIndex !== end) continue;
      const p = leg.road.centerline[leg.nodeIndex];
      const along = (p[0] - jx) * leg.dx + (p[1] - jz) * leg.dz;
      const move = leg.r - along;
      if (!(move > 0.05)) continue;
      clips.push({ roadId: leg.road.id, index: leg.nodeIndex, x: p[0] + leg.dx * move, z: p[1] + leg.dz * move });
    }
    out.push({ x: jx, z: jz, legs: face.legs, face, clips });
  }
  return out;
}

/* ------------------------------------------------------------
   道路类型
   ------------------------------------------------------------ */

const T = ASPHALT_TONE;
const P = PATH_TONE;

/**
 * 每种道路类型一份专门写出来的配方。
 * ctx 提供的动作（由 realcity.js 组装）：
 *   pavement(a,b,{width,tone})  路面条带
 *   sidewalk(a,b,{width,walk})  人行道条带
 *   curb(a,b,width)             路缘石
 *   median(a,b,plan)            分隔带
 *   guardRail(a,b,offset,side)  护栏
 *   retainingWall(a,b,width,side) 挡墙
 *   steps(a,b,halfWidth)        踏步
 *   handrail(a,b,offset,height) 栏杆
 *   portalFrame(a,b,width,h)    门框
 *   busStop(x,z,dirX,dirZ)      候车亭
 *   lightMast(x,z,dirX,dirZ,h)  高杆灯
 */
export const ROAD_TYPES = [
  {
    id: 'riverside_highway', label: '滨江高速',
    note: '沿江快速路：江侧连续挡墙挡住高差，双侧护栏，中央护栏式分隔带',
    guardRail: true, tone: T.motorway, lamp: true, pole: false, busStop: true, lampSpacing: 60,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.motorway });
      ctx.retainingWall(ctx.a, ctx.b, ctx.width, ctx.flags.riverSide);
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 0.3, 1);
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 0.3, -1);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'river_bridge', label: '跨江高架',
    note: '跨江段：箱梁 + 桥墩 + 两侧护栏，桥面不铺人行道',
    guardRail: true, tone: T.trunk, lamp: false, pole: false, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.trunk });
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 0.25, 1);
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 0.25, -1);
    },
  },
  {
    id: 'viaduct', label: '陆地高架',
    note: '跨街区高架：箱梁 + 桥墩落到地面，两侧护栏',
    guardRail: true, tone: T.trunk, lamp: false, pole: false, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.trunk });
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 0.25, 1);
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 0.25, -1);
    },
  },
  {
    id: 'tunnel_approach', label: '隧道口引道',
    note: '隧道口：两侧挡墙夹住路面，门框收口',
    tone: T.primary, lamp: true, pole: false, busStop: false, lampSpacing: 50,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.primary });
      ctx.retainingWall(ctx.a, ctx.b, ctx.width, 1);
      ctx.retainingWall(ctx.a, ctx.b, ctx.width, -1);
      ctx.portalFrame(ctx.a, ctx.b, ctx.width, 5.2);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'ramp_link', label: '高架匝道',
    note: '连接匝道：单幅路，两侧连续护栏，不设人行道',
    guardRail: true, tone: T.motorway_link, lamp: false, pole: false, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.motorway_link });
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 0.25, 1);
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 0.25, -1);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'arterial', label: '城市主干道',
    note: '城内主干道：人行道 + 路缘石 + 车道线 + 路灯 + 候车亭',
    tone: T.primary, lamp: true, pole: false, busStop: true, lampSpacing: 55,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.primary });
      ctx.sidewalk(ctx.a, ctx.b, { width: ctx.width, walk: ctx.walkWidth });
      ctx.curb(ctx.a, ctx.b, ctx.width);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'mountain_arterial', label: '盘山主干道',
    note: '盘山大道：上坡侧挡墙、下坡侧护栏，路缘石照常',
    tone: T.primary, lamp: true, pole: false, busStop: true, lampSpacing: 60,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.primary });
      ctx.sidewalk(ctx.a, ctx.b, { width: ctx.width, walk: ctx.walkWidth });
      ctx.curb(ctx.a, ctx.b, ctx.width);
      ctx.retainingWall(ctx.a, ctx.b, ctx.width, ctx.flags.uphillSide);
      ctx.guardRail(ctx.a, ctx.b, ctx.width / 2 + 1.2, -ctx.flags.uphillSide);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'light_rail_corridor', label: '轻轨走廊路',
    note: '轻轨下穿段：低净空门框，路灯换矮杆',
    tone: T.secondary, lamp: true, pole: false, busStop: false, lampSpacing: 45,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.secondary });
      ctx.sidewalk(ctx.a, ctx.b, { width: ctx.width, walk: Math.min(ctx.walkWidth, 2.2) });
      ctx.curb(ctx.a, ctx.b, ctx.width);
      ctx.portalFrame(ctx.a, ctx.b, ctx.width, 4.6);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'old_town_ramp', label: '老城爬坡巷道',
    note: '山城老巷：路面窄、陡处起踏步，上坡侧挡墙，墙根贴脸',
    tone: T.residential, lamp: true, pole: true, busStop: false, lampSpacing: 32,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.residential });
      ctx.sidewalk(ctx.a, ctx.b, { width: ctx.width, walk: Math.min(ctx.walkWidth, 2.0) });
      ctx.curb(ctx.a, ctx.b, ctx.width);
      ctx.retainingWall(ctx.a, ctx.b, ctx.width, ctx.flags.uphillSide);
      if (ctx.flags.steep) ctx.steps(ctx.a, ctx.b, ctx.width / 2);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'stepped_street', label: '梯坎街',
    note: '梯坎街：OSM 标为 steps 的街。没有 hillside 踏步的路段按地形起阶，两侧加石栏杆',
    tone: P.steps, lamp: false, pole: true, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: P.steps });
      if (ctx.flags.steep) ctx.steps(ctx.a, ctx.b, ctx.width / 2);
      ctx.handrail(ctx.a, ctx.b, ctx.width / 2 + 0.45, 0.95);
    },
  },
  {
    id: 'plain_residential', label: '平原居住区街道',
    note: '居住区街道：路缘后留一条绿化带，人行道 + 路灯 + 电线杆 + 行道树',
    tone: T.residential, lamp: true, pole: true, busStop: false, lampSpacing: 45,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.residential });
      ctx.greenStrip(ctx.a, ctx.b, ctx.width);
      ctx.sidewalk(ctx.a, ctx.b, { width: ctx.width, walk: Math.min(ctx.walkWidth, 2.6), offset: 0.9 });
      ctx.curb(ctx.a, ctx.b, ctx.width);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'market_street', label: '老城市场街',
    note: '市场街：窄路面、雨棚与摊位基座沿街排开，店面贴脸',
    tone: T.living_street, lamp: true, pole: true, busStop: false, lampSpacing: 35,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.living_street });
      ctx.sidewalk(ctx.a, ctx.b, { width: ctx.width, walk: Math.min(ctx.walkWidth, 2.4) });
      ctx.curb(ctx.a, ctx.b, ctx.width);
      ctx.awning(ctx.a, ctx.b);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'outskirts_lane', label: '城郊野路',
    note: '城郊小路：无路缘石、无标线，路面粗糙，只留电线杆',
    tone: T.unclassified, lamp: false, pole: true, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.unclassified });
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'service_alley', label: '后巷',
    note: '后巷：最窄最粗糙，无标线、无路灯、无路缘石',
    tone: T.service, lamp: false, pole: true, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.service });
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'cargo_quay', label: '码头货运道',
    note: '码头道：宽而空旷，高杆灯照明，无人行道',
    tone: T.service, lamp: true, pole: false, busStop: false, lampSpacing: 45,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: T.service });
      ctx.lightMast(ctx.a, ctx.b);
      ctx.autoMedian(ctx.a, ctx.b);
    },
  },
  {
    id: 'riverside_path', label: '滨江步道',
    note: '滨江步道：铺装板路面 + 临江栏杆，两侧收边',
    tone: P.footway, lamp: true, pole: false, busStop: false, lampSpacing: 40,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: P.footway });
      ctx.pathEdge(ctx.a, ctx.b, ctx.width);
      ctx.handrail(ctx.a, ctx.b, ctx.width / 2 + 0.3, 1.05);
    },
  },
  {
    id: 'hill_path', label: '山地步道',
    note: '山地步道：石板路面，陡处直接起踏步，两侧收边',
    tone: P.path, lamp: false, pole: false, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: P.path });
      ctx.pathEdge(ctx.a, ctx.b, ctx.width);
      if (ctx.flags.steep) ctx.steps(ctx.a, ctx.b, ctx.width / 2);
    },
  },
  {
    id: 'urban_sidewalk', label: '城市人行道',
    note: '城内步道：铺装板路面 + 石质收边 + 行道树 + 矮灯，与车行道一眼分开',
    tone: P.footway, lamp: true, pole: false, busStop: false, lampSpacing: 38, tree: true,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: P.footway });
      ctx.pathEdge(ctx.a, ctx.b, ctx.width);
    },
  },
  {
    id: 'suburban_path', label: '郊野步道',
    note: '郊野步道：素铺装 + 收边，没有树也没有灯',
    tone: P.footway, lamp: false, pole: false, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: P.footway });
      ctx.pathEdge(ctx.a, ctx.b, ctx.width);
    },
  },
  {
    id: 'cycleway', label: '自行车道',
    note: '自行车道：独立铺装色，比车行道窄一档，两侧收边',
    tone: P.cycleway, lamp: false, pole: false, busStop: false, lampSpacing: 0,
    build(ctx) {
      ctx.pavement(ctx.a, ctx.b, { width: ctx.width, tone: P.cycleway });
      ctx.pathEdge(ctx.a, ctx.b, ctx.width);
    },
  },
];

export const ROAD_TYPE_BY_ID = new Map(ROAD_TYPES.map((t) => [t.id, t]));

/**
 * 道路类型判定：等级 × 地形语境。
 * env: { width, steepFrac, riverDistance, urban, nearRail, named }
 */
export function classifyRoad(road, env) {
  const hw = road.highway;
  const steepFrac = env.steepFrac ?? 0;
  const steep = steepFrac > 0.35;
  const river = env.riverDistance ?? 9999;
  const urban = !!env.urban;
  if (hw === 'steps') return 'stepped_street';
  if (hw === 'cycleway') return 'cycleway';
  if (hw === 'footway' || hw === 'pedestrian' || hw === 'path' || hw === 'track') {
    if (river < 60) return 'riverside_path';
    /* 15% 的路段够陡就算山地步道：重庆老城大量 footway 其实是爬坡梯坎，
       只按 35% 判会漏掉一大半（OSM 标 footway 但实际是梯坎的路）。 */
    if (steepFrac > 0.18) return 'hill_path';
    return urban ? 'urban_sidewalk' : 'suburban_path';
  }
  if (road.bridge) return river < 70 ? 'river_bridge' : 'viaduct';
  if (road.tunnel) return 'tunnel_approach';
  if (hw.endsWith('_link')) return 'ramp_link';
  if (hw === 'motorway' || hw === 'trunk') {
    if (river < 60) return 'riverside_highway';
    return 'arterial';
  }
  if (hw === 'primary' || hw === 'secondary') {
    if (river < 60) return 'riverside_highway';
    if (steep) return 'mountain_arterial';
    if (env.nearRail) return 'light_rail_corridor';
    return 'arterial';
  }
  if (hw === 'service') {
    if (river < 60 && !urban) return 'cargo_quay';
    return 'service_alley';
  }
  if (hw === 'residential' || hw === 'unclassified' || hw === 'living_street' || hw === 'tertiary') {
    if (steep) return 'old_town_ramp';
    if (hw === 'living_street' || (env.named && urban)) return 'market_street';
    if (urban) return 'plain_residential';
    return 'outskirts_lane';
  }
  return 'service_alley';
}