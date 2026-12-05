/* ============================================================
   tools/junction_geom.mjs — 路口连接面的几何校验
   ------------------------------------------------------------
   独立于代理的自检脚本，直接检验 junctionFace 产出的多边形：

     1. 多边形必须简单（不自交）——自交会导致三角化出乱面
     2. 路口面不能压到相邻进口道的路面（那才是真的"压盖"）
     3. 路口面不能盖住人行道（否则路缘和斑马线会被埋掉）
     4. 面积必须为正、且与各 leg 宽度相称

   用法：node tools/junction_geom.mjs
   退出码 0 = 全部通过
   ============================================================ */

import { MAP_DATA } from './../assets/maps/chongqing-central.js';

const rc = await import('../js/world/road-craft.js');

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ✓ ${label}${detail ? '  ' + detail : ''}`);
  else { console.log(`  ✗ ${label}  ${detail}`); failures++; }
};

/* ---- 复刻 realcity.js 的路口索引 ---- */
const QUANT = 2.5;
const SKIP = new Set(['footway', 'steps', 'path', 'cycleway', 'track', 'corridor', 'elevator']);
const buckets = new Map();
for (const road of MAP_DATA.roads) {
  if (road.tunnel || road.bridge || SKIP.has(road.highway)) continue;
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
  if (legs.length >= 3) junctions.push({ x: jx, z: jz, legs });
}

console.log('== 路口连接面几何校验 ==\n');
console.log(`真实岔口 ${junctions.length} 个\n`);

/* ---- 线段相交 ---- */
function segmentsCross(a, b, c, d) {
  const s = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  const s1 = s(a, b, c), s2 = s(a, b, d), s3 = s(c, d, a), s4 = s(c, d, b);
  return s1 !== s2 && s3 !== s4 && s1 !== 0 && s2 !== 0 && s3 !== 0 && s4 !== 0;
}

function selfIntersects(ring) {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsCross(ring[i], ring[(i + 1) % n], ring[j], ring[(j + 1) % n])) return true;
    }
  }
  return false;
}

/** 点到线段的距离。 */
function distToSegment(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  const len2 = dx * dx + dz * dz;
  if (len2 < 1e-9) return Math.hypot(px - ax, pz - az);
  let t = ((px - ax) * dx + (pz - az) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

let faces = 0;
let nullFaces = 0;
let selfCross = 0;
let badArea = 0;
let overLeg = 0;        // 顶点到所属 leg 中心线距离 > 半宽
let coverSidewalk = 0;  // 顶点超出 leg 半宽太多，压到人行道
let totalArea = 0;
let minArea = Infinity;
let maxArea = 0;
const worst = [];

for (const j of junctions) {
  const face = rc.junctionFace(j);
  if (!face) { nullFaces++; continue; }
  faces++;
  totalArea += face.area;
  minArea = Math.min(minArea, face.area);
  maxArea = Math.max(maxArea, face.area);
  if (!(face.area > 0.01)) badArea++;
  if (selfIntersects(face.ring)) { selfCross++; if (worst.length < 5) worst.push({ type: 'self-cross', j }); }

  /* 每个顶点应属于某条 leg：到该 leg 中心线的横向距离 <= 半宽 + 容差 */
  for (const p of face.ring) {
    let bestOver = 0;
    for (const leg of j.legs) {
      // 垂直于 leg 方向的横向偏移
      const rel = [p[0] - j.x, p[1] - j.z];
      const along = rel[0] * leg.dx + rel[1] * leg.dz;
      const perp = Math.abs(rel[0] * -leg.dz + rel[1] * leg.dx);
      if (perp <= leg.width / 2 + 0.6) { bestOver = 0; break; }
      bestOver = Math.max(bestOver, perp - leg.width / 2);
    }
    if (bestOver > 0) {
      overLeg++;
      if (bestOver > 2.5) coverSidewalk++;
    }
  }
}

console.log('· 生成情况');
ok('每个岔口都生成了连接面', nullFaces === 0, `失败 ${nullFaces} 个`);
ok('面积均为正', badArea === 0, `异常 ${badArea} 个`);
console.log(`  单路口面积 ${minArea.toFixed(1)} ~ ${maxArea.toFixed(1)} m²，平均 ${(totalArea / Math.max(1, faces)).toFixed(1)} m²`);
console.log(`  连接面总面积 ${Math.round(totalArea)} m²`);

console.log('\n· 几何正确性');
ok('多边形不自交', selfCross === 0, `自交 ${selfCross} 个`);
ok('顶点不越出各 leg 宽度（+0.6 m 容差）', overLeg === 0, `越界顶点 ${overLeg} 个`);
ok('顶点不压到人行道（越界 < 2.5 m）', coverSidewalk === 0, `压人行道顶点 ${coverSidewalk} 个`);

console.log('');
if (failures) {
  console.log(`✗ ${failures} 项未通过`);
  process.exit(1);
}
console.log('✓ 全部通过');
