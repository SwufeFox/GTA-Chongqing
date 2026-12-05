/* ============================================================
   tools/road_quality.mjs — 路面构建质量诊断
   ------------------------------------------------------------
   量出「道路看起来粗糙」的具体数字，作为改动的客观依据：
     · 路口重叠面积（各进口道条带在路口中心互相压盖的面积）
     · 路口空洞面积（进口道之间没有铺装的地方）
     · 折角尖刺数（中心线硬折处）
     · 路缘缺失长度（有人行道但没有实体路缘的总长）
     · 双向宽路缺中央分隔的长度
   用法：node tools/road_quality.mjs
   ============================================================ */

import { MAP_DATA } from './../assets/maps/chongqing-central.js';

const QUANT = 2.5;
const SKIP = new Set(['footway', 'steps', 'path', 'cycleway', 'track', 'corridor', 'elevator']);
const roads = MAP_DATA.roads.filter((r) => !r.tunnel && !r.bridge && !SKIP.has(r.highway));

/* 路口索引：与 js/world/realcity.js 的 junctionByChunk 同源逻辑 */
const buckets = new Map();
for (const road of roads) {
  const pts = road.centerline;
  if (!pts || pts.length < 2) continue;
  const width = Math.max(2.2, road.widthMeters || 4);
  for (let i = 0; i < pts.length; i++) {
    const x = pts[i][0], z = pts[i][1];
    const key = Math.round(x / QUANT) * 300007 + Math.round(z / QUANT);
    let b = buckets.get(key);
    if (!b) buckets.set(key, b = { sx: 0, sz: 0, n: 0, ways: new Map() });
    b.sx += x; b.sz += z; b.n++;
    if (!b.ways.has(road.id)) b.ways.set(road.id, { pts, i, width });
  }
}

const junctions = [];
for (const b of buckets.values()) {
  if (b.ways.size < 3 || b.n < 3) continue;
  const jx = b.sx / b.n, jz = b.sz / b.n;
  const legs = [];
  for (const w of b.ways.values()) {
    if (legs.length >= 4) break;
    const pts = w.pts, i = w.i;
    let best = null, bestD = -1;
    for (const k of [i - 1, i + 1]) {
      const q = pts[k];
      if (!q) continue;
      const d = Math.hypot(q[0] - jx, q[1] - jz);
      if (d > bestD) { bestD = d; best = q; }
    }
    if (!best || bestD < 0.5) continue;
    legs.push({ dx: (best[0] - jx) / bestD, dz: (best[1] - jz) / bestD, width: w.width });
  }
  if (legs.length >= 2) junctions.push({ x: jx, z: jz, legs });
}

/* 路口的空隙：把每个 leg 当成一个从路口中心向外、宽 leg.width 的扇形，
   两条 leg 之间的夹角就是没铺装的地面。用「扇形面积 - 扇形交集」估算。 */
function sectorArea(leg, r) {
  return (Math.PI * leg.width * leg.width) / 4;   // 半宽扇形：r = 半宽
}
function angleBetween(a, b) {
  let d = a.dx * b.dx + a.dz * b.dz;
  d = Math.max(-1, Math.min(1, d));
  return Math.acos(d);
}

let gapArea = 0;
let overlapArea = 0;
for (const j of junctions) {
  /* 两两相邻 leg 之间的扇形夹角就是空洞 */
  for (let i = 0; i < j.legs.length; i++) {
    const a = j.legs[i], b = j.legs[(i + 1) % j.legs.length];
    const ang = angleBetween(a, b);
    if (ang > Math.PI - 0.25) continue;      // 近乎共线，不是空洞
    const r = Math.min(a.width, b.width) / 2;
    gapArea += 0.5 * r * r * (Math.PI - ang);
    /* 反向（对穿）leg 之间是条带互相压盖的地方 */
    if (ang < 0.6) overlapArea += 0.5 * r * r * ang;
  }
}

/* 硬折角：相邻段夹角超过 25° 的拐点 */
let hardCorners = 0;
let cornerAngleSum = 0;
for (const road of roads) {
  const pts = road.centerline;
  if (!pts || pts.length < 3) continue;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const d1 = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const d2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
    let diff = Math.abs(d2 - d1);
    if (diff > Math.PI) diff = 2 * Math.PI - diff;
    if (diff > 0.44) { hardCorners++; cornerAngleSum += diff; }
  }
}

/* 圆角化之后的折线还剩多少硬折角 —— 路面实际渲染出来的形状。 */
let roundedCorners = 0;
let arcCount = 0;
try {
  const rc = await import('../js/world/road-craft.js');
  const RADIUS = {
    motorway: 12, trunk: 12, primary: 9, secondary: 7, tertiary: 5,
    residential: 3.5, unclassified: 3.5, living_street: 3, service: 2,
  };
  for (const road of roads) {
    const radius = RADIUS[road.highway];
    if (!(radius > 0) || !road.centerline || road.centerline.length < 3) continue;
    const rr = rc.roundCenterline(road.centerline, radius);
    arcCount += rr.arcs;
    roundedCorners += rc.countHardCorners(rr.points).count;
  }
} catch {
  /* road-craft.js 尚未就位时跳过 */
}

/* 路缘缺失：有人行道的路段总长 */
let walkRoadLength = 0;
const MOTOR_WITH_WALK = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street',
]);
for (const road of roads) {
  if (!MOTOR_WITH_WALK.has(road.highway)) continue;
  const pts = road.centerline;
  if (!pts || pts.length < 2) continue;
  for (let i = 1; i < pts.length; i++) {
    walkRoadLength += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
}

/* 双向宽路缺中央分隔的总长 */
let wideTwoWayLength = 0;
let wideRoadCount = 0;
for (const road of roads) {
  if (road.widthMeters < 14 || road.oneway) continue;
  wideRoadCount++;
  const pts = road.centerline;
  if (!pts || pts.length < 2) continue;
  for (let i = 1; i < pts.length; i++) {
    wideTwoWayLength += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
}

console.log('== 路面构建质量诊断 ==\n');
console.log(`道路条数（排除隧道/桥/步行道）  ${roads.length}`);
console.log(`真实岔口                      ${junctions.length}`);
console.log(`硬折角（>25°）               ${hardCorners}  平均折角 ${(cornerAngleSum / Math.max(1, hardCorners) * 57.3).toFixed(1)}°`);
if (arcCount) {
  console.log(`圆角化后剩余硬折角            ${roundedCorners}  （生成圆弧 ${arcCount} 段，下降 ${(100 * (1 - roundedCorners / Math.max(1, hardCorners))).toFixed(1)}%）`);
}
console.log(`路口空洞面积                  ${Math.round(gapArea)} m²`);
console.log(`路口条带压盖面积              ${Math.round(overlapArea)} m²`);
console.log(`有人行道的路段总长            ${Math.round(walkRoadLength)} m（无实体路缘）`);
console.log(`双向宽路（≥14m）              ${wideRoadCount} 条 / ${Math.round(wideTwoWayLength)} m（无中央分隔）`);
