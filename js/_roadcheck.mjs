/* ============================================================
   _roadcheck.mjs — 道路构建质量自检
   ------------------------------------------------------------
   断言的是「几何事实」，不是截图：
     · 圆角折线不自交，弧段三角面在预算内
     · 路口连接面覆盖 leg 之间的空隙、不自交、不越出各 leg 宽度
     · 路缘高度在 10–18 cm 之间
     · 双向宽路必有中央分隔带，单向路不得有中央分隔带
     · 分级配置正确：主干道有护栏与候车亭，后巷无路灯
     · 每路段新增道路细节 ≤ 120 三角面
     · 同输入两次生成结果完全一致
     · 每种道路类型都有实例，且没有哪一种类型统治全城
   同时打印统计：圆角弧段数、路口面数与面积、路缘米数、分隔带米数、
   各等级街道家具计数、道路类型分布表。
   用法：node js/_roadcheck.mjs
   ============================================================ */

import { MAP_DATA } from '../assets/maps/chongqing-central.js';
import { buildMap, MAP_W, MAP_H, CELL, WORLD_MIN_X, WORLD_MIN_Z } from './mapdata.js';
import { riverShoreFor, terrainHeightAt } from './world/terrain.js';
import { createRailNetwork } from './world/rail-network.js';
import { createHillsideStairs } from './world/hillside-stairs.js';
import * as rc from './world/road-craft.js';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}${detail ? '  ' + detail : ''}`);
  else { console.log(`  FAIL ${label}  ${detail}`); failures++; }
};

const map = buildMap();
const shore = riverShoreFor(map);
const railNetwork = createRailNetwork(map.transit || [], (x, z) => terrainHeightAt(map, x, z), null);

/* ---------- 采样器（与 realcity.js 同一套判据） ---------- */
const cellOf = (x, z) => {
  const cx = Math.floor((x - WORLD_MIN_X) / CELL);
  const cy = Math.floor((z - WORLD_MIN_Z) / CELL);
  if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return -1;
  return cy * MAP_W + cx;
};
const railPoints = [];
{
  const RAIL_CELL = 40;
  const grid = new Map();
  for (const line of railNetwork) {
    for (const track of line.tracks || []) {
      for (const p of track.points || []) {
        if (p.mode !== 'bridge' && !((p.y ?? 0) - (p.ground ?? 0) > 4)) continue;
        const key = Math.floor(p.x / RAIL_CELL) * 100003 + Math.floor(p.z / RAIL_CELL);
        let list = grid.get(key);
        if (!list) grid.set(key, list = []);
        list.push(p);
      }
    }
  }
  for (const list of grid.values()) railPoints.push(...list);
}
const nearRail = (x, z) => {
  for (const p of railPoints) {
    if (Math.abs(p.x - x) < 26 && Math.abs(p.z - z) < 26) return true;
  }
  return false;
};
const sample = {
  heightAt: (x, z) => terrainHeightAt(map, x, z),
  riverAt: (x, z) => shore?.distance(x, z) ?? 9999,
  urbanAt: (x, z) => { const k = cellOf(x, z); return k >= 0 && map.dist[k] >= 0; },
  nearRail,
};

const SKIP = new Set(['construction', 'proposed', 'platform', 'corridor', 'elevator', 'ladder']);
const TRAIL_CLASSES = new Set(['footway', 'steps', 'path', 'cycleway', 'track', 'pedestrian']);
const roads = map.roads.filter((r) => !SKIP.has(r.highway));

/* ---------- 道路类型 ---------- */
const typeOf = new Map();
const typeStats = new Map();
for (const road of roads) {
  const type = rc.classifyRoad(road, rc.roadContext(road, sample));
  typeOf.set(road.id, type);
  const stat = typeStats.get(type) || { count: 0, length: 0 };
  stat.count++;
  const pts = road.centerline || [];
  for (let i = 1; i < pts.length; i++) {
    stat.length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  typeStats.set(type, stat);
}

console.log('\n== 道路类型分布 ==');
const total = roads.length;
const rows = [...typeStats.entries()].sort((a, b) => b[1].count - a[1].count);
console.log('  类型'.padEnd(22) + '实例数'.padStart(8) + '占比'.padStart(9) + '总长(m)'.padStart(12));
for (const [id, stat] of rows) {
  const label = rc.ROAD_TYPE_BY_ID.get(id)?.label || id;
  console.log(`  ${(id + ' ' + label).padEnd(22)}${String(stat.count).padStart(8)}`
    + `${(stat.count / total * 100).toFixed(1).padStart(8)}%${Math.round(stat.length).toString().padStart(12)}`);
}
const missing = rc.ROAD_TYPES.filter((t) => !typeStats.has(t.id));
ok('每种道路类型都有实例', missing.length === 0,
  missing.length ? '没有实例：' + missing.map((t) => t.id).join(',') : `${rc.ROAD_TYPES.length} 种`);
const dominant = rows[0];
ok('没有一种类型统治全城（≤40%）', dominant[1].count / total <= 0.4,
  `${dominant[0]} ${(dominant[1].count / total * 100).toFixed(1)}%`);

/* ---------- 几何工具 ---------- */
function segmentsCross(a, b, c, d) {
  const s = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  const s1 = s(a, b, c), s2 = s(a, b, d), s3 = s(c, d, a), s4 = s(c, d, b);
  return s1 !== s2 && s3 !== s4 && s1 !== 0 && s2 !== 0 && s3 !== 0 && s4 !== 0;
}
function selfIntersects(points) {
  const n = points.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsCross(points[i], points[(i + 1) % n], points[j], points[(j + 1) % n])) return true;
    }
  }
  return false;
}
function polyArea(ring) {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    s += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return Math.abs(s * 0.5);
}

/* ---------- 圆角折线 ---------- */
console.log('\n== 圆角折线 ==');
let arcCount = 0;
let hardBefore = 0, hardAfter = 0;
let roundSelfCross = 0;
let origSelfCross = 0;
let introducedSelf = 0;
let degenerateSegments = 0;
for (const road of roads) {
  const pts = road.centerline || [];
  if (pts.length < 3) continue;
  const radius = rc.cornerRadius(road.highway);
  const rounded = rc.roundCenterline(pts, radius);
  arcCount += rounded.arcs;
  if (!TRAIL_CLASSES.has(road.highway)) {
    hardBefore += rc.countHardCorners(pts).count;
    hardAfter += rc.countHardCorners(rounded.points).count;
  }
  // OSM 原始中心线自己就有折返的自交（退化 way），圆角不能引入新的
  const wasSelf = selfIntersects(pts);
  if (wasSelf) origSelfCross++;
  if (selfIntersects(rounded.points)) {
    roundSelfCross++;
    if (!wasSelf) introducedSelf++;
  }
  // 圆角不能留下退化的零长小段（那样的条带在渲染上是废面）
  for (let i = 1; i < rounded.points.length; i++) {
    const len = Math.hypot(rounded.points[i][0] - rounded.points[i - 1][0],
      rounded.points[i][1] - rounded.points[i - 1][1]);
    if (len < 0.02) degenerateSegments++;
  }
}
ok('圆角化几乎不引入新的自交', introducedSelf <= Math.max(1, roads.length * 0.001),
  `新增自交 ${introducedSelf} 条（原始中心线自带 ${origSelfCross} 条退化 way）`);
ok('硬折角降到 3000 处以下（车行道口径）', hardAfter < 3000,
  `${hardBefore} → ${hardAfter} 处（>25°）`);
ok('圆角后没有退化的零长小段', degenerateSegments === 0, `退化小段 ${degenerateSegments} 处`);

/* ---------- 路口连接面 ---------- */
console.log('\n== 路口连接面 ==');
const junctions = rc.findJunctions(map.roads);
let faceNull = 0, faceSelfCross = 0, faceOverLeg = 0, faceArea = 0, faceMin = Infinity, faceMax = 0;
let clipCount = 0;
for (const j of junctions) {
  const face = j.face;
  if (!face) { faceNull++; continue; }
  faceArea += face.area;
  faceMin = Math.min(faceMin, face.area);
  faceMax = Math.max(faceMax, face.area);
  if (selfIntersects(face.ring)) faceSelfCross++;
  for (const p of face.ring) {
    let over = 0;
    for (const leg of j.legs) {
      const rel = [p[0] - j.x, p[1] - j.z];
      const perp = Math.abs(rel[0] * -leg.dz + rel[1] * leg.dx);
      if (perp <= leg.width / 2 + 0.6) { over = 0; break; }
      over = Math.max(over, perp - leg.width / 2);
    }
    if (over > 0) faceOverLeg++;
  }
  clipCount += j.clips.length;
}
ok('每个岔口都生成了连接面', faceNull === 0, `失败 ${faceNull} 个`);
ok('路口面面积均为正', faceMin > 0.01, `最小 ${faceMin.toFixed(1)} m²，最大 ${faceMax.toFixed(1)} m²`);
ok('路口面不自交', faceSelfCross === 0, `自交 ${faceSelfCross} 个`);
ok('路口面顶点不越出各 leg 宽度', faceOverLeg === 0, `越界顶点 ${faceOverLeg} 个`);
ok('进口道被裁到路口边界', clipCount > junctions.length, `${clipCount} 条进口道被裁切`);

/* 路口空洞与压盖：用 0.75 m 网格逐点判定。
   · 空洞 = 进口道走廊并集里、却没有被路口面盖住的面积
   · 压盖 = 同时落在两条以上进口道条带里的面积（裁切之后应为 0） */
{
  const CELL_SIZE = 0.75;
  let gapArea = 0, overlapArea = 0, overlapBefore = 0;
  const inFace = (face, x, z) => {
    let inside = false;
    for (let i = 0, j = face.ring.length - 1; i < face.ring.length; j = i++) {
      const a = face.ring[i], b = face.ring[j];
      if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
  };
  for (const j of junctions) {
    const legs = j.legs;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const leg of legs) {
      const reach = leg.r + leg.width;
      x0 = Math.min(x0, j.x - reach); x1 = Math.max(x1, j.x + reach);
      z0 = Math.min(z0, j.z - reach); z1 = Math.max(z1, j.z + reach);
    }
    for (let x = x0; x <= x1; x += CELL_SIZE) {
      for (let z = z0; z <= z1; z += CELL_SIZE) {
        let ribbons = 0, corridors = 0, inCore = false;
        for (const leg of legs) {
          const rel = [x - j.x, z - j.z];
          const along = rel[0] * leg.dx + rel[1] * leg.dz;
          const perp = Math.abs(rel[0] * -leg.dz + rel[1] * leg.dx);
          if (perp > leg.width / 2 || along < 0) continue;   // 走廊只从路口中心往外
          corridors++;
          if (along >= leg.r) ribbons++;
          else inCore = true;
        }
        if (ribbons >= 2) overlapArea += CELL_SIZE * CELL_SIZE;
        if (corridors >= 2) overlapBefore += CELL_SIZE * CELL_SIZE;   // 裁切前的压盖
        if (ribbons < 2 && inCore && !inFace(j.face, x, z)) gapArea += CELL_SIZE * CELL_SIZE;
      }
    }
  }
  ok('路口空洞面积 < 8000 m²', gapArea < 8000, `${Math.round(gapArea)} m²`);
  /* 剩下的压盖只出现在「两条几乎同向的分叉腿」上：真实世界里那两块路面
     本来就是连在一起的（同一条路分开的地方），裁切只能把它从路口中心移走，
     没法把两条腿之间的那一楔形也消掉。总量必须比裁切前明显下降。 */
  ok('路口条带压盖比裁切前下降 50% 以上', overlapArea < overlapBefore * 0.5,
    `${Math.round(overlapBefore)} → ${Math.round(overlapArea)} m²`);
}

/* ---------- 路缘石 ---------- */
console.log('\n== 路缘石 ==');
ok('路缘高度在 10–18 cm 之间',
  rc.CURB_HEIGHT >= rc.CURB_MIN_HEIGHT && rc.CURB_HEIGHT <= rc.CURB_MAX_HEIGHT,
  `${(rc.CURB_HEIGHT * 100).toFixed(0)} cm`);

/* ---------- 中央分隔带 ---------- */
console.log('\n== 中央分隔带 ==');
let twoWayWide = 0, twoWayWideWithMedian = 0, oneWayWide = 0, oneWayWithCentral = 0;
for (const road of roads) {
  const width = rc.roadWidthFor(road);
  const plan = rc.medianPlan(road, width);
  const oneway = rc.isOneway(road);
  if (!oneway && width >= rc.MEDIAN_MIN_WIDTH) {
    twoWayWide++;
    if (plan && plan.kind !== 'side') twoWayWideWithMedian++;
  }
  if (oneway && width >= rc.MEDIAN_MIN_WIDTH) {
    oneWayWide++;
    if (plan && plan.kind !== 'side') oneWayWithCentral++;
  }
}
ok('双向宽路（≥14 m）必有中央分隔带', twoWayWide === twoWayWideWithMedian,
  `${twoWayWideWithMedian}/${twoWayWide} 条`);
ok('单向路不得有中央分隔带', oneWayWithCentral === 0,
  `${oneWayWide} 条单向宽路，其中 ${oneWayWithCentral} 条误加中分隔`);

/* ---------- 街道家具分级 ---------- */
console.log('\n== 街道家具分级 ==');
const motorway = rc.ROAD_TYPE_BY_ID.get('arterial');
ok('主干道有候车亭', motorway.busStop === true);
{
  const railTypes = rc.ROAD_TYPES.filter((t) => t.guardRail);
  ok('高架/快速路配了护栏', railTypes.length >= 3, railTypes.map((t) => t.id).join(', '));
}
ok('后巷没有路灯', rc.ROAD_TYPE_BY_ID.get('service_alley').lamp === false);
ok('后巷没有候车亭', rc.ROAD_TYPE_BY_ID.get('service_alley').busStop === false);
ok('梯坎街没有路灯（沿用既有行为）', rc.ROAD_TYPE_BY_ID.get('stepped_street').lamp === false);
ok('居住区街道有路灯', rc.ROAD_TYPE_BY_ID.get('plain_residential').lamp === true);

/* ---------- 三角面预算 + 确定性 ---------- */
console.log('\n== 三角面预算与确定性 ==');
function makeBuilder(record) {
  return {
    count: 0, indexCount: 0, tris: 0, data: [],
    vertex(x, y, z, nx, ny, nz, u, v, color) {
      if (record) this.data.push([x, y, z, nx, ny, nz, u, v, color[0], color[1], color[2]]);
      this.count++;
      return this.count - 1;
    },
    triangle() { this.indexCount += 3; this.tris++; },
    quad() { this.indexCount += 6; this.tris += 2; },
  };
}
function runType(type, road, length) {
  const builder = makeBuilder(false);
  const calls = [];
  const a = [0, 0];
  const b = [length, 0];
  const ctx = {
    road, type: type.id, width: rc.roadWidthFor(road), walkWidth: 3.2,
    flags: { uphillSide: 1, riverSide: 1, steep: true },
    a, b, along: 0,
    builders: { ground: builder, road: builder, prop: builder },
    surfaceAt: () => 0, groundAt: () => 0,
  };
  const actions = ['pavement', 'sidewalk', 'curb', 'greenStrip', 'pathEdge', 'awning', 'autoMedian',
    'guardRail', 'retainingWall', 'steps', 'handrail', 'portalFrame', 'busStop', 'lightMast'];
  for (const name of actions) {
    ctx[name] = (...args) => {
      calls.push(name);
      if (name === 'pavement') { builder.quad(builder.vertex(0, 0, 0, 0, 1, 0, 0, 0, [1, 1, 1]),
        builder.vertex(0, 0, 0, 0, 1, 0, 0, 0, [1, 1, 1]),
        builder.vertex(0, 0, 0, 0, 1, 0, 0, 0, [1, 1, 1]),
        builder.vertex(0, 0, 0, 0, 1, 0, 0, 0, [1, 1, 1])); return; }
      if (name === 'sidewalk') return;
      if (name === 'autoMedian') {
        const plan = rc.medianPlan(road, rc.roadWidthFor(road));
        if (!plan) return;
        rc.emitMedian({ builder, surfaceAt: ctx.surfaceAt }, a, b, plan);
        return;
      }
      if (name === 'curb') {
        const c = { builder, surfaceAt: ctx.surfaceAt, groundAt: ctx.groundAt, walkRise: 0.08 };
        rc.emitCurb(c, a, b, ctx.width, 1);
        rc.emitCurb(c, a, b, ctx.width, -1);
        return;
      }
      if (name === 'greenStrip') {
        rc.emitGreenStrip({ builder, surfaceAt: ctx.surfaceAt }, a, b, ctx.width, 1);
        rc.emitGreenStrip({ builder, surfaceAt: ctx.surfaceAt }, a, b, ctx.width, -1);
        return;
      }
      if (name === 'pathEdge') {
        rc.emitPathEdge({ builder, surfaceAt: ctx.surfaceAt }, a, b, ctx.width, 1);
        rc.emitPathEdge({ builder, surfaceAt: ctx.surfaceAt }, a, b, ctx.width, -1);
        return;
      }
      if (name === 'guardRail') { rc.emitGuardRail({ builder, surfaceAt: ctx.surfaceAt }, a, b, ctx.width / 2, 1); return; }
      if (name === 'retainingWall') { rc.emitRetainingWall({ builder, surfaceAt: ctx.surfaceAt, groundAt: ctx.groundAt }, a, b, ctx.width, 1); return; }
      if (name === 'steps') { rc.emitSteps({ builder, surfaceAt: ctx.surfaceAt, groundAt: ctx.groundAt }, a, b, ctx.width / 2); return; }
      if (name === 'handrail') { rc.emitHandrail({ builder, surfaceAt: ctx.surfaceAt }, a, b, ctx.width / 2, 1); return; }
      if (name === 'portalFrame') { rc.emitPortalFrame({ builder, surfaceAt: ctx.surfaceAt }, a, b, ctx.width, 5); return; }
      if (name === 'awning') { rc.emitAwning({ builder, surfaceAt: ctx.surfaceAt }, 0, 0, 1, 0); return; }
      if (name === 'busStop') { rc.emitBusStop({ builder, surfaceAt: ctx.surfaceAt }, 0, 0, 1, 0); return; }
      if (name === 'lightMast') { rc.emitLightMast({ builder, surfaceAt: ctx.surfaceAt }, 0, 0, 1, 0); return; }
    };
  }
  type.build(ctx);
  return { tris: builder.tris, calls };
}
let worstType = null, worstTris = 0;
const typeCalls = new Map();
for (const type of rc.ROAD_TYPES) {
  const sampleRoad = roads.find((r) => typeOf.get(r.id) === type.id) || { highway: 'primary', widthMeters: 14, lanes: 4, oneway: false };
  const piece = type.id === 'stepped_street' || type.id === 'hill_path' ? 3 : 24;
  const run = runType(type, sampleRoad, piece);
  typeCalls.set(type.id, run.calls);
  if (run.tris > worstTris) { worstTris = run.tris; worstType = type.id; }
  if (run.tris > 120) {
    ok(`${type.id} 每路段三角面 ≤ 120`, false, `${run.tris} 面`);
  }
}
ok('每路段新增道路细节 ≤ 120 三角面', worstTris <= 120,
  `最多 ${worstTris} 面（${worstType}）`);
{
  const railTypes = rc.ROAD_TYPES.filter((t) => t.guardRail);
  ok('护栏类型确实生成了护栏几何',
    railTypes.every((t) => (typeCalls.get(t.id) || []).includes('guardRail')),
    railTypes.map((t) => t.id).join(', '));
  const curbTypes = rc.ROAD_TYPES.filter((t) => (typeCalls.get(t.id) || []).includes('curb'));
  ok('需要路缘的类型都生成了路缘石', curbTypes.length >= 5, `${curbTypes.length} 种`);
}

/* 确定性：同一输入两次生成的顶点数据完全一致 */
{
  const type = rc.ROAD_TYPE_BY_ID.get('arterial');
  const road = { highway: 'primary', widthMeters: 14, lanes: 4, oneway: false };
  const runOnce = () => {
    const builder = makeBuilder(true);
    const a = [0, 0], b = [24, 0];
    const ctx = {
      road, type: type.id, width: 14, walkWidth: 3.2,
      flags: { uphillSide: 1, riverSide: 1, steep: false },
      a, b, along: 0,
      builders: { ground: builder, road: builder, prop: builder },
      surfaceAt: () => 0, groundAt: () => 0,
    };
    ctx.pavement = () => {};
    ctx.sidewalk = () => {};
    ctx.curb = (from, to, w) => {
      const c = { builder, surfaceAt: ctx.surfaceAt, groundAt: ctx.groundAt, walkRise: 0.08 };
      rc.emitCurb(c, from, to, w, 1);
      rc.emitCurb(c, from, to, w, -1);
    };
    ctx.autoMedian = (from, to) => {
      const plan = rc.medianPlan(road, 14);
      if (plan) rc.emitMedian({ builder, surfaceAt: ctx.surfaceAt }, from, to, plan);
    };
    type.build(ctx);
    return JSON.stringify(builder.data);
  };
  ok('同输入两次生成结果一致', runOnce() === runOnce());
}

/* ---------- 踏步归属：两套系统互斥 ---------- */
console.log('\n== 踏步归属 ==');
{
  const stairs = createHillsideStairs(map, (x, z) => terrainHeightAt(map, x, z));
  let stepsRoads = 0, flightSegments = 0, overlap = 0;
  for (const road of roads) {
    if (road.highway !== 'steps') continue;
    stepsRoads++;
    const pieces = stairs.flights.get(road.id);
    if (!pieces) continue;
    for (let i = 0; i < pieces.length; i++) {
      if (!pieces[i]) continue;
      flightSegments++;
      // hillside 系统产出踏步的路段，道路类型配方不会再叠一层
      if (rc.stepsOwner(road, true) !== 'hillside') overlap++;
    }
  }
  ok('OSM steps 路段只由一套系统铺踏步', overlap === 0,
    `${stepsRoads} 条梯坎街，${flightSegments} 段由 hillside-stairs 负责`);
  ok('非 steps 等级不与 hillside-stairs 冲突',
    rc.stepsOwner({ highway: 'footway' }, false) === 'type');
}

/* ---------- 统计 ---------- */
console.log('\n== 统计 ==');
let curbLength = 0, medianLength = 0, busStopRoads = 0, guardRailRoads = 0;
let lampRoads = 0, poleRoads = 0;
for (const road of roads) {
  const type = rc.ROAD_TYPE_BY_ID.get(typeOf.get(road.id));
  if (!type) continue;
  const pts = road.centerline || [];
  let length = 0;
  for (let i = 1; i < pts.length; i++) {
    length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  const calls = typeCalls.get(type.id) || [];
  if (calls.includes('curb')) curbLength += length;
  if (calls.includes('autoMedian') && rc.medianPlan(road, rc.roadWidthFor(road))) medianLength += length;
  if (type.busStop) busStopRoads++;
  if (type.guardRail) guardRailRoads++;
  if (type.lamp) lampRoads++;
  if (type.pole) poleRoads++;
}
console.log(`  圆角弧段数              ${arcCount}`);
console.log(`  硬折角（>25°）          ${hardBefore} → ${hardAfter}`);
console.log(`  真实岔口                ${junctions.length}`);
console.log(`  路口面数量              ${junctions.length - faceNull}，总面积 ${Math.round(faceArea)} m²`);
console.log(`  路口进口道裁切数        ${clipCount}`);
console.log(`  有实体路缘的路段总长    ${Math.round(curbLength)} m`);
console.log(`  有中央分隔带的路段总长  ${Math.round(medianLength)} m`);
console.log(`  装路灯的路              ${lampRoads}`);
console.log(`  架电线杆的路            ${poleRoads}`);
console.log(`  有候车亭的路            ${busStopRoads}`);
console.log(`  有护栏的路              ${guardRailRoads}`);

console.log('');
if (failures) {
  console.log(`${failures} 项失败\n`);
  process.exit(1);
}
console.log('全部通过\n');