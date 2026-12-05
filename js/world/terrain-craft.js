/* ============================================================
   terrain-craft.js — 重庆山城的立体表达
   ------------------------------------------------------------
   真实高程栅格（SRTM 30 m）渲染出来仍是一张连续斜面：山城该有的
   「层层台地 + 挡墙 + 梯坎 + 江岸崖壁」一样都没有。这个模块把这些
   立体元素做成独立的装饰几何，叠在现有高度场之上：

     · 挡墙   地形出现断坡（坡度二次突变）时，沿等高线补一道实体墙：
              墙面 + 压顶 + 墙脚。墙只画在高差 > 1.8 m 的地方。
     · 台地   建筑脚下补一块水平平台面与侧裙边，让楼站在平台上而不是
              插进斜坡里。
     · 梯坎   断坡处在建成区补踏步（踢面 0.17 m），把上下台地连起来。
     · 岩层   坡面按坡度与高程分色：陡坡露岩（红砂岩 / 灰岩），坡脚有
              过渡带，缓坡仍是土与植被。
     · 岸壁   水陆交界处补垂直岸壁，江岸是「切」出来的不是「摊」出来的。

   约定：
     · 一律不改 terrainHeightAt / surfaceHeightAt / groundHeight 的语义，
       全部几何都只是盖在既有高度场上的装饰。
     · 高度取样一律走 terrain.js 的 terrainHeightAt（它按渲染网格的
       b–c 对角线插值，且 DEM 值落在格中心），不自己重算一套。
     · 挡墙与梯坎挂在 15 m（TERRAIN_SUBDIV=2）的渲染网格上，和地形面同源，
       不会出现错位。
   ============================================================ */

import { clamp, lerp } from '../core.js';
import { CELL, CELL_LAND, MAP_W, MAP_H, WORLD_MIN_X, WORLD_MIN_Z } from '../mapdata.js';
import { TERRAIN_SUBDIV, terrainHeightAt, riverShoreFor } from './terrain.js';
import { RIVER_DISTANCE_SPAN, WATER_SURFACE_LIFT } from './shoreline.js';
import { LAND_COVER } from './land-cover.js';

/** 渲染网格的三角面边长（米）：DEM 30 m 格按 2×2 细分。 */
export const CRAFT_STEP = CELL / TERRAIN_SUBDIV;
/** 陡坎最小高差（米）。低于这个高度差不值得砌一道墙。 */
export const WALL_MIN_DROP = 1.8;
/** 断坡判定：相邻两级台阶的落差之差（米）。坡度二次突变才是「坎」。 */
export const WALL_MIN_BREAK = 0.9;
/** 压顶（墙帽）宽（米）。 */
export const WALL_CAP = 0.25;
/** 墙脚宽（米）。 */
export const WALL_TOE = 0.34;
/** 踏步踢面（米）。与 world/hillside-stairs.js 的 RISER 一致。 */
export const STAIR_RISER = 0.17;
/** 台地相对建筑轮廓的外扩（米）。 */
export const TERRACE_MARGIN = 1.8;
/** 每块（900 m）新增几何的三角面上限。 */
export const TRI_BUDGET = 900;
/* 四类几何的每块预算（三角面）。四者之和正好是 TRI_BUDGET。 */
const BANK_BUDGET = 380;
const WALL_BUDGET = 300;
const STAIR_BUDGET = 130;
const TERRACE_BUDGET = 90;

/** 重庆的红砂岩与灰岩。 */
export const ROCK_SANDSTONE = '#8a6f5c';
export const ROCK_LIMESTONE = '#8d8578';
/** 坡脚的碎石过渡带。 */
export const ROCK_SCREE = '#9a9083';

const COVER_COLORS = ['#7c8165', '#787873', '#8b8a5c', '#72844f', '#4c6647'];
const COVER_VEGETATION = [0.49, 0.04, 0.56, 0.84, 1];
const SILT_COLOR = '#a19376';
const PAVING_SIDEWALK = '#9d9d96';   // 紧邻车行道的人行道铺装
const PAVING_CONCRETE = '#86847c';   // 街区内部的水泥地 / 晒坝
const RIVER_BED_COLOR = '#67695c';
const WALL_COLORS = ['#8d8778', '#847d6f', '#948c7c', '#7d7669'];
const TERRACE_COLORS = ['#8f8d84', '#84837b', '#99968c'];
const BANK_COLORS = ['#7d7466', '#867c6c', '#726a5e'];

const LINEAR = new Map();

function srgbToLinear(v) {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** 与 three 的 Color 一致的 sRGB → 线性变换（顶点色是线性空间）。 */
export function hexToLinear(hex) {
  let color = LINEAR.get(hex);
  if (!color) {
    const n = parseInt(hex.slice(1), 16);
    color = [srgbToLinear((n >> 16) & 255), srgbToLinear((n >> 8) & 255), srgbToLinear(n & 255)];
    LINEAR.set(hex, color);
  }
  return color;
}

function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

function mixColor(a, b, t) {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function hashUnit(x, y) {
  let n = Math.imul((Math.round(x) | 0) ^ Math.imul(Math.round(y) | 0, 0x9e3779b1), 0x27d4eb2d);
  n = Math.imul(n ^ (n >>> 15), 0x85ebca77);
  return ((n ^ (n >>> 13)) >>> 0) / 4294967296;
}

/* ------------------------------------------------------------
   路面走廊：挡墙与梯坎都不能压在行车面上
   ------------------------------------------------------------ */
const MOTOR_ROADS = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street', 'service', 'road',
]);

/**
 * 建立道路走廊索引：给定世界坐标，返回到最近车行道路缘的净距。
 *
 * 结构说明：18k 条机动车道、十几万条线段，如果每段都塞进 30 m 格的
 * 数组，光建索引就要好几秒。这里改成扁平的 TypedArray + 每格一条链表：
 * 写入是两次定长数组赋值，查询是顺着链表走一次。
 */
export function buildRoadCorridor(map) {
  const head = new Int32Array(MAP_W * MAP_H).fill(-1);
  const segData = [];
  const nodeSeg = [];
  const nodeNext = [];
  const cellKey = (cx, cz) => cz * MAP_W + cx;
  for (const road of map.roads) {
    if (road.bridge || road.tunnel || road.layer) continue;
    if (!MOTOR_ROADS.has(road.highway)) continue;
    const half = Math.max(1.8, (road.widthMeters || 4) * 0.5 + 0.6);
    const pts = road.centerline || [];
    if (pts.length < 2) continue;
    let ax = pts[0][0], az = pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      const bx = pts[i][0], bz = pts[i][1];
      const dx = bx - ax, dz = bz - az;
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-6) continue;
      const cx0 = clamp(Math.floor((Math.min(ax, bx) - half - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
      const cx1 = clamp(Math.floor((Math.max(ax, bx) + half - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
      const cz0 = clamp(Math.floor((Math.min(az, bz) - half - WORLD_MIN_Z) / CELL), 0, MAP_H - 1);
      const cz1 = clamp(Math.floor((Math.max(az, bz) + half - WORLD_MIN_Z) / CELL), 0, MAP_H - 1);
      const seg = segData.length / 6;
      segData.push(ax, az, dx, dz, 1 / len2, half);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const cell = cellKey(cx, cz);
          const node = nodeSeg.length;
          nodeSeg.push(seg);
          nodeNext.push(head[cell]);
          head[cell] = node;
        }
      }
      ax = bx; az = bz;
    }
  }
  const SEG = new Float32Array(segData);
  const NODE_SEG = new Int32Array(nodeSeg);
  const NODE_NEXT = new Int32Array(nodeNext);

  /** 到最近车行道路缘的净距（米）；负值表示已经压在路面上。 */
  function clearance(x, z) {
    const cx = clamp(Math.floor((x - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
    const cz = clamp(Math.floor((z - WORLD_MIN_Z) / CELL), 0, MAP_H - 1);
    let best = Infinity;
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const gx = cx + i, gz = cz + j;
        if (gx < 0 || gz < 0 || gx >= MAP_W || gz >= MAP_H) continue;
        for (let node = head[cellKey(gx, gz)]; node !== -1; node = NODE_NEXT[node]) {
          const o = NODE_SEG[node] * 6;
          const ox = x - SEG[o], oz = z - SEG[o + 1];
          const t = clamp((ox * SEG[o + 2] + oz * SEG[o + 3]) * SEG[o + 4], 0, 1);
          const d = Math.hypot(ox - SEG[o + 2] * t, oz - SEG[o + 3] * t) - SEG[o + 5];
          if (d < best) best = d;
        }
      }
    }
    return best;
  }
  return { clearance, segments: SEG.length / 6, nodes: NODE_SEG.length };
}

/* ------------------------------------------------------------
   建成区判定
   ------------------------------------------------------------
   OSM 的 landuse 多边形在重庆是粗粒度的：一片 forest 就能盖住整个
   老城，楼与楼之间的空地既没有 landuse 标签也不是路，结果整片老城
   被涂成草地。真实的城市地面要看「这里是哪儿」，所以：

     1. 路网覆盖的格 → 建成区
     2. 建筑足迹外扩若干格 → 建成区（老城楼群之间的空地）
     3. 其余才按 land cover（林地 / 农田 / 草地）

   cover = 0（unknown）在 OSM 里表示「没有 landuse 标签」，不是「未知
   类型」，所以它必须走第 1、2 条判定，不能直接当成草地。
   ------------------------------------------------------------ */

/** 判断点是否落在环内（奇偶规则）。 */
function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 1; i < ring.length; i++) {
    const ax = ring[i - 1][0], az = ring[i - 1][1];
    const bx = ring[i][0], bz = ring[i][1];
    if ((az > z) !== (bz > z) && x < ax + (bx - ax) * (z - az) / (bz - az)) inside = !inside;
  }
  return inside;
}

/** 把建筑足迹栅格化到 30 m 格。 */
function rasterBuildings(map) {
  const mask = new Uint8Array(MAP_W * MAP_H);
  for (const building of map.buildings) {
    const polygons = building.polygons || [{ outer: building.outline }];
    for (const polygon of polygons) {
      const ring = polygon.outer;
      if (!ring || ring.length < 3) continue;
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const [x, z] of ring) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        z0 = Math.min(z0, z); z1 = Math.max(z1, z);
      }
      const cx0 = clamp(Math.floor((x0 - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
      const cx1 = clamp(Math.floor((x1 - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
      const cz0 = clamp(Math.floor((z0 - WORLD_MIN_Z) / CELL), 0, MAP_H - 1);
      const cz1 = clamp(Math.floor((z1 - WORLD_MIN_Z) / CELL), 0, MAP_H - 1);
      for (let cz = cz0; cz <= cz1; cz++) {
        const z = WORLD_MIN_Z + (cz + 0.5) * CELL;
        for (let cx = cx0; cx <= cx1; cx++) {
          const x = WORLD_MIN_X + (cx + 0.5) * CELL;
          if (x < x0 || x > x1 || z < z0 || z > z1) continue;
          if (mask[cz * MAP_W + cx]) continue;
          if (pointInRing(x, z, ring)) mask[cz * MAP_W + cx] = 1;
        }
      }
    }
  }
  return mask;
}

/** 把掩码按格膨胀 radius 格。 */
function dilate(mask, radius) {
  const out = new Uint8Array(mask.length);
  for (let cz = 0; cz < MAP_H; cz++) {
    for (let cx = 0; cx < MAP_W; cx++) {
      if (!mask[cz * MAP_W + cx]) continue;
      for (let dz = -radius; dz <= radius; dz++) {
        const nz = cz + dz;
        if (nz < 0 || nz >= MAP_H) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= MAP_W) continue;
          out[nz * MAP_W + nx] = 1;
        }
      }
    }
  }
  return out;
}

/**
 * 建成区掩码。
 * developed：路网 + 建筑外扩，是「城市地面」的判定。
 * sidewalk：紧贴车行道的一圈，是人行道铺装的判定。
 */
export function buildDevelopedMasks(map, buildingRadius = 1) {
  const roads = new Uint8Array(MAP_W * MAP_H);
  for (let i = 0; i < roads.length; i++) roads[i] = map.road?.[i] ? 1 : 0;
  // 建筑外扩一格（30 m）：老城楼与楼之间的空地才不会被当成草地。
  const buildings = rasterBuildings(map);
  const near = dilate(buildings, buildingRadius);
  const developed = new Uint8Array(MAP_W * MAP_H);
  for (let i = 0; i < developed.length; i++) {
    developed[i] = roads[i] || near[i] ? 1 : 0;
    // 水面不铺装。
    if (developed[i] && map.cells?.[i] !== CELL_LAND) developed[i] = 0;
  }
  return { developed, sidewalk: dilate(roads, 1), roads, buildings };
}

/* 建成区掩码按地图缓存：栅格化一次即可，全城共用。 */
const maskCache = new WeakMap();

/** 取（并首次构建）某张地图的建成区掩码。 */
export function developedMasksFor(map) {
  let masks = maskCache.get(map);
  if (!masks) {
    masks = buildDevelopedMasks(map);
    maskCache.set(map, masks);
  }
  return masks;
}

/* ------------------------------------------------------------
   坡面着色：按坡度与高程分层
   ------------------------------------------------------------ */
/** 单格的地面底色与植被量：建成区优先于 land cover。 */
function groundCell(map, index, masks) {
  if (masks?.developed?.[index]) {
    // 紧贴车行道的是人行道铺装，街区内部是水泥地（晒坝），略深。
    const color = hexToLinear(masks.sidewalk[index] ? PAVING_SIDEWALK : PAVING_CONCRETE);
    return { color, veg: 0 };
  }
  const cover = coverAt(map, index);
  return { color: hexToLinear(COVER_COLORS[cover]), veg: COVER_VEGETATION[cover] };
}

function coverAt(map, index) {
  const cover = map.cover?.[index];
  // cover = 0 是 OSM 里「没有 landuse 标签」，不是「未知类型」：
  // 它落回路网判据（路网覆盖的格算建成区），其余按 unknown 的素土色。
  if (cover) return cover;
  return map.road?.[index] ? LAND_COVER.developed : LAND_COVER.unknown;
}

/**
 * 地表顶点着色。
 * 陡坡露岩：坡度（切线）越大岩石占比越高，坡脚保留土色过渡带；
 * 岩色按高程在红砂岩与灰岩之间过渡。
 */
export function surfaceShade(map, x, z, nx, nz, h, shore = null, masks = null) {
  const fx = clamp((x - WORLD_MIN_X) / CELL - 0.5, 0, MAP_W - 1);
  const fz = clamp((z - WORLD_MIN_Z) / CELL - 0.5, 0, MAP_H - 1);
  const cx = Math.min(MAP_W - 2, Math.floor(fx));
  const cz = Math.min(MAP_H - 2, Math.floor(fz));
  const u = fx - cx, v = fz - cz;
  const i = cz * MAP_W + cx;
  const ca = groundCell(map, i, masks);
  const cb = groundCell(map, i + 1, masks);
  const cc = groundCell(map, i + MAP_W, masks);
  const cd = groundCell(map, i + MAP_W + 1, masks);
  const vegetation = lerp(lerp(ca.veg, cb.veg, u), lerp(cc.veg, cd.veg, u), v);
  const bank = shore ? shore.distance(x, z) : RIVER_DISTANCE_SPAN;
  const silt = clamp(1 - bank / 24, 0, 1) * clamp(1 - (h - WATER_SURFACE_LIFT) / 12, 0, 1);
  // 坡度用切线表示：0.30 = 30% 的坡。岩层从 20% 起露头，50% 满岩。
  const slope = Math.hypot(nx, nz);
  const rock = smoothstep(0.20, 0.50, slope) * (1 - silt * 0.55);
  const scree = smoothstep(0.12, 0.24, slope) * (1 - rock) * 0.45 * (1 - silt);
  const rockColor = mixColor(hexToLinear(ROCK_SANDSTONE), hexToLinear(ROCK_LIMESTONE), smoothstep(150, 330, h));
  const screeColor = hexToLinear(ROCK_SCREE);
  const siltColor = hexToLinear(SILT_COLOR);
  const bedColor = hexToLinear(RIVER_BED_COLOR);
  const cell = clamp(Math.floor((z - WORLD_MIN_Z) / CELL), 0, MAP_H - 1) * MAP_W
    + clamp(Math.floor((x - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
  const submerged = map.cells[cell] !== CELL_LAND && bank > 10 && h <= map.height[cell] + 0.15;
  const color = [0, 0, 0];
  for (let channel = 0; channel < 3; channel++) {
    const base = lerp(
      lerp(ca.color[channel], cb.color[channel], u),
      lerp(cc.color[channel], cd.color[channel], u), v);
    let c = lerp(base, rockColor[channel], rock * 0.86);
    c = lerp(c, screeColor[channel], scree * 0.5);
    c = lerp(c, siltColor[channel], silt * 0.82);
    color[channel] = submerged ? bedColor[channel] : c;
  }
  return {
    color,
    vegetation: vegetation * (1 - rock * 0.82) * (1 - silt),
    rock: rock * (1 - silt),
    silt,
  };
}

/* ------------------------------------------------------------
   几何小工具
   ------------------------------------------------------------ */
function faceNormal(p0, p1, p2) {
  const ax = p1[0] - p0[0], ay = p1[1] - p0[1], az = p1[2] - p0[2];
  const bx = p2[0] - p0[0], by = p2[1] - p0[1], bz = p2[2] - p0[2];
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  const len = Math.hypot(nx, ny, nz);
  return len > 1e-9 ? [nx / len, ny / len, nz / len] : [0, 1, 0];
}

/** 生成一个四边形；绕序按给定法线自动纠正，避免背面剔除把墙吃掉。 */
function quad(points, normal, color, uv) {
  const order = [0, 1, 2, 3];
  const cross = faceNormal(points[0], points[1], points[2]);
  if (cross[0] * normal[0] + cross[1] * normal[1] + cross[2] * normal[2] < 0) order.reverse();
  const p = order.map((i) => points[i]);
  const t = uv ? order.map((i) => uv[i]) : null;
  return { p, n: normal, color, uv: t };
}

/* ------------------------------------------------------------
   主体
   ------------------------------------------------------------ */
export function createTerrainCraft(map, options = {}) {
  const heightAt = options.heightAt ?? ((x, z) => terrainHeightAt(map, x, z));
  const shore = options.shore ?? riverShoreFor(map);
  const corridor = options.corridor ?? buildRoadCorridor(map);
  const masks = options.masks ?? developedMasksFor(map);
  // 采样一律夹在地图范围内：越界处 terrainHeightAt 返回 0，会造出假高差。
  const maxX = WORLD_MIN_X + MAP_W * CELL, maxZ = WORLD_MIN_Z + MAP_H * CELL;
  const sample = (x, z) => heightAt(clamp(x, WORLD_MIN_X, maxX), clamp(z, WORLD_MIN_Z, maxZ));
  const stats = {
    wallSegments: 0, wallLength: 0, wallHeight: 0,
    terraces: 0, terraceArea: 0,
    stairs: 0, stairSteps: 0,
    bankWalls: 0, bankLength: 0,
    triangles: 0,
  };
  const timings = {};

  function cellAt(x, z) {
    const cx = clamp(Math.floor((x - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
    const cz = clamp(Math.floor((z - WORLD_MIN_Z) / CELL), 0, MAP_H - 1);
    return cz * MAP_W + cx;
  }
  const isLand = (x, z) => map.cells[cellAt(x, z)] === CELL_LAND;

  /* ---------------- 15 m 网格高度缓存 ---------------- */
  /** 一块（30 格 = 900 m）的高度场，外扩 2 行供断坡判定取邻点。 */
  function heightGrid(cx0, cy0, cx1, cy1) {
    const i0 = 2 * cx0 - 2, i1 = 2 * (cx1 + 1) + 2;
    const j0 = 2 * cy0 - 2, j1 = 2 * (cy1 + 1) + 2;
    const nx = i1 - i0 + 1, nz = j1 - j0 + 1;
    const heights = new Float32Array(nx * nz);
    // 采样点必须落在地图范围内：越界处 terrainHeightAt 返回 0，
    // 会在地图边缘造出一条假的高崖。
    for (let j = 0; j < nz; j++) {
      const z = WORLD_MIN_Z + (j0 + j) * CRAFT_STEP;
      for (let i = 0; i < nx; i++) {
        const x = WORLD_MIN_X + (i0 + i) * CRAFT_STEP;
        heights[j * nx + i] = sample(x, z);
      }
    }
    return { i0, j0, nx, nz, heights, at: (i, j) => heights[clamp(j - j0, 0, nz - 1) * nx + clamp(i - i0, 0, nx - 1)] };
  }

  /* ---------------- 断坡检测 ---------------- */
  /**
   * 找出断坡链。
   * 判据是坡度的二次突变：上下两级台阶的落差之差 —— 均匀斜坡为 0，
   * 平台边缘 / 梯坎边界才会有突变，这样才不会把整面山坡砌成墙。
   *
   * dir = 0：墙线沿 x 排布，高差发生在 z 方向。
   * dir = 1：墙线沿 z 排布，高差发生在 x 方向。
   *
   * 一次扫描直接吐出「连续的断坡链」：链上每个顶点都自己成立，
   * 链与链之间不必再回溯，省掉每条候选重走一遍墙线的开销。
   */
  function collectChains(grid, cx0, cy0, cx1, cy1) {
    const chains = [];
    const { heights, i0, j0, nx } = grid;
    const iStart = 2 * cx0, iEnd = 2 * cx1 + 1;
    const jStart = 2 * cy0, jEnd = 2 * cy1 + 1;
    for (const dir of [0, 1]) {
      const lineStart = dir === 0 ? jStart : iStart;
      const lineEnd = dir === 0 ? jEnd : iEnd;
      const alongStart = dir === 0 ? iStart : jStart;
      const alongEnd = dir === 0 ? iEnd : jEnd;
      for (let line = lineStart; line <= lineEnd; line++) {
        let runStart = -1, runUphill = 1, runBrk = 0;
        for (let along = alongStart; along <= alongEnd + 1; along++) {
          const i = dir === 0 ? along : line;
          const j = dir === 0 ? line : along;
          const col = i - i0;
          const row = (j - j0) * nx;
          const here = heights[row + col];
          const minus = dir === 0 ? heights[row - nx + col] : heights[row + col - 1];
          const plus = dir === 0 ? heights[row + nx + col] : heights[row + col + 1];
          const brk = Math.abs((here - minus) + (plus - here));
          const drop = Math.abs(minus - plus);
          const ok = brk >= WALL_MIN_BREAK && drop >= WALL_MIN_DROP;
          const uphill = minus >= plus ? -1 : 1;
          if (ok && (runStart < 0 || uphill === runUphill)) {
            if (runStart < 0) { runStart = along; runUphill = uphill; runBrk = 0; }
            if (brk > runBrk) runBrk = brk;
            continue;
          }
          if (runStart >= 0) {
            // 成立的顶点是 runStart..along-1，最后这个不成立的顶点不算。
            const vertices = along - runStart;
            if (vertices >= 2) {
              chains.push({ dir, uphill, vertices, brk: runBrk, alongStart: runStart, row: line });
            }
            runStart = -1;
          }
          if (ok) { runStart = along; runUphill = uphill; runBrk = brk; }
        }
      }
    }
    // 强的先砌；同强度按位置排序，保证两次生成完全一致。
    chains.sort((a, b) => (b.brk - a.brk) || (a.row - b.row) || (a.alongStart - b.alongStart) || (a.dir - b.dir));
    return chains;
  }

  /* ---------------- 挡墙 ---------------- */
  /**
   * 挡墙几何：墙面 + 压顶 + 墙脚。
   * 墙顶取断坡上缘的地形高程，墙脚取下缘，墙高就是这段实测高差。
   */
  function wallGeometry(chain) {
    const dir = chain.dir;
    const uphill = chain.uphill;
    const lineIndex = chain.row;
    const alongStart = chain.alongStart;
    // 墙线：dir 0 时是一条 z = 常数的线（沿 x 延伸），dir 1 时 x = 常数。
    const line = (dir === 0 ? WORLD_MIN_Z : WORLD_MIN_X) + lineIndex * CRAFT_STEP;
    const points = [];
    // count 段边对应 count + 1 个顶点。
    for (let k = 0; k < chain.vertices; k++) {
      const along = (dir === 0 ? WORLD_MIN_X : WORLD_MIN_Z) + (alongStart + k) * CRAFT_STEP;
      const x = dir === 0 ? along : line;
      const z = dir === 0 ? line : along;
      const ux = dir === 1 ? uphill : 0;
      const uz = dir === 0 ? uphill : 0;
      const topPoint = [x + ux * CRAFT_STEP, z + uz * CRAFT_STEP];
      const basePoint = [x - ux * CRAFT_STEP, z - uz * CRAFT_STEP];
      points.push({
        x, z, ux, uz,
        top: sample(topPoint[0], topPoint[1]),
        base: sample(basePoint[0], basePoint[1]),
        topPoint, basePoint,
      });
    }
    // 链尾那个顶点的落差可能已经不够砌墙了，砍掉。
    while (points.length > 2 && points[points.length - 1].top - points[points.length - 1].base < WALL_MIN_DROP) {
      points.pop();
    }
    return points;
  }

  function wallQuads(points, color) {
    const out = [];
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i], b = points[i + 1];
      if (a.top - a.base < WALL_MIN_DROP) continue;
      const dx = b.x - a.x, dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 1e-3) continue;
      // 墙面法线指向下坡一侧。
      const n = [-a.ux, 0, -a.uz];
      // 墙面稍往坡下侧挪一点，避免和地形边线共面闪烁。
      const fx = a.x + n[0] * 0.25, fz = a.z + n[2] * 0.25;
      const gx = b.x + n[0] * 0.25, gz = b.z + n[2] * 0.25;
      out.push(quad([
        [fx, a.base, fz], [gx, b.base, gz], [gx, b.top, gz], [fx, a.top, fz],
      ], n, color, [[0, a.base], [len, b.base], [len, b.top], [0, a.top]]));
      // 压顶：墙顶向坡下侧挑出的一道水平墙帽。
      out.push(quad([
        [fx, a.top, fz], [gx, b.top, gz],
        [gx + n[0] * WALL_CAP, b.top, gz + n[2] * WALL_CAP],
        [fx + n[0] * WALL_CAP, a.top, fz + n[2] * WALL_CAP],
      ], [0, 1, 0], color, [[0, 0], [len, 0], [len, WALL_CAP], [0, WALL_CAP]]));
      // 墙脚：墙底外扩的基座。
      out.push(quad([
        [fx + n[0] * WALL_TOE, a.base, fz + n[2] * WALL_TOE],
        [gx + n[0] * WALL_TOE, b.base, gz + n[2] * WALL_TOE],
        [gx, b.base, gz], [fx, a.base, fz],
      ], [0, 1, 0], color, [[0, 0], [len, 0], [len, WALL_TOE], [0, WALL_TOE]]));
    }
    return out;
  }

  /* ---------------- 梯坎 ---------------- */
  /**
   * 踏步几何：与 world/hillside-stairs.js 同一套约定（踢面 0.17 m，
   * 踏步顶面比地面高 0.10 m），渲染端可以直接复用 addHillsideFlight。
   */
  function stairFlight(dir, chain) {
    const uphill = chain.uphill;
    const lineIndex = dir === 0 ? chain.row : chain.row;
    const alongIndex = dir === 0 ? chain.alongStart : chain.alongStart;
    const line = (dir === 0 ? WORLD_MIN_Z : WORLD_MIN_X) + lineIndex * CRAFT_STEP;
    const along = (dir === 0 ? WORLD_MIN_X : WORLD_MIN_Z) + (alongIndex + 0.5) * CRAFT_STEP;
    const midX = dir === 0 ? along : line;
    const midZ = dir === 0 ? line : along;
    const ux = dir === 1 ? uphill : 0;
    const uz = dir === 0 ? uphill : 0;
    const start = [midX - ux * CRAFT_STEP, midZ - uz * CRAFT_STEP];
    const end = [midX + ux * CRAFT_STEP, midZ + uz * CRAFT_STEP];
    const yA = sample(start[0], start[1]);
    const yB = sample(end[0], end[1]);
    const rise = yB - yA;
    if (Math.abs(rise) < 1.2 || Math.abs(rise) > 6.5) return null;
    const count = Math.max(1, Math.round(Math.abs(rise) / STAIR_RISER));
    const length = CRAFT_STEP * 2;
    const run = length / count;
    const steps = [];
    for (let k = 0; k < count; k++) {
      const from = k * run, to = (k + 1) * run;
      const mid = (from + to) * 0.5;
      const linear = lerp(yA, yB, mid / length);
      const ground = sample(start[0] + ux * mid, start[1] + uz * mid);
      const top = Math.max(linear, ground - 0.05) + 0.10;
      steps.push({ from, end: to, top });
    }
    steps[0].top = yA + 0.10;
    steps[steps.length - 1].top = yB + 0.10;
    return { a: start, ux, uz, length, halfWidth: 1.15, steps, rise, count, startPoint: start, endPoint: end };
  }

  /* ---------------- 台地 ---------------- */
  function polygonArea(ring) {
    let doubled = 0;
    for (let i = 1; i < ring.length; i++) doubled += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1];
    return doubled * 0.5;
  }

  /** 建筑基座平台：把楼周围的地面削平到建筑底面，边缘用裙边收口。 */
  function terraceFor(record) {
    const ring = record.ring;
    if (!ring || ring.length < 3) return null;
    const platform = sample(record.x, record.z);
    const area = Math.abs(polygonArea(ring));
    const ccw = polygonArea(ring) > 0;
    const quads = [];
    let edges = 0;
    for (let i = 1; i < ring.length && edges < 4; i++) {
      const a = ring[i - 1], b = ring[i];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < 1.2) continue;
      const nx = ccw ? dz / len : -dz / len;
      const nz = ccw ? -dx / len : dx / len;
      const ax = a[0] + nx * TERRACE_MARGIN, az = a[1] + nz * TERRACE_MARGIN;
      const bx = b[0] + nx * TERRACE_MARGIN, bz = b[1] + nz * TERRACE_MARGIN;
      const outerA = sample(ax, az);
      const outerB = sample(bx, bz);
      const outerMid = sample((ax + bx) * 0.5, (az + bz) * 0.5);
      // 只在确实低于平台的一侧补台面；高的一侧由山坡本身覆盖。
      if (outerA > platform - 0.08 || outerB > platform - 0.08 || outerMid > platform - 0.08) continue;
      const color = hexToLinear(TERRACE_COLORS[Math.floor(hashUnit(a[0], a[1]) * TERRACE_COLORS.length) % TERRACE_COLORS.length]);
      // 平台面：水平四边形，盖住斜坡。
      quads.push(quad([
        [a[0], platform, a[1]], [b[0], platform, b[1]], [bx, platform, bz], [ax, platform, az],
      ], [0, 1, 0], color, [[0, 0], [len, 0], [len, TERRACE_MARGIN], [0, TERRACE_MARGIN]]));
      // 裙边：平台面落到原地形的外立面。
      quads.push(quad([
        [ax, platform, az], [bx, platform, bz], [bx, outerB, bz], [ax, outerA, az],
      ], [-nx, 0, -nz], color, [[0, platform], [len, platform], [len, outerB], [0, outerA]]));
      edges++;
    }
    if (!quads.length) return null;
    return { quads, platform, center: [record.x, record.z], area };
  }

  /* ---------------- 岸壁 ---------------- */
  /**
   * 沿水陆交界生成垂直岸壁：江岸是切出来的岩壁，不是平缓的沙滩。
   * 岸线由 shoreline 的细分高度场给出，湿/干交界即水边。
   */
  function bankWalls(cx0, cy0, cx1, cy1, limit) {
    const out = [];
    if (!shore) return out;
    for (let cz = cy0; cz <= cy1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = cz * MAP_W + cx;
        if (!shore.fineCells.has(cell)) continue;
        const tile = shore.heightTiles.get(cell);
        if (!tile || tile.length !== 49) continue;
        const x0 = WORLD_MIN_X + cx * CELL, z0 = WORLD_MIN_Z + cz * CELL;
        for (let j = 0; j < 6; j++) {
          for (let i = 0; i < 6; i++) {
            const corners = [
              [x0 + i * 5, z0 + j * 5, tile[j * 7 + i]],
              [x0 + (i + 1) * 5, z0 + j * 5, tile[j * 7 + i + 1]],
              [x0 + (i + 1) * 5, z0 + (j + 1) * 5, tile[(j + 1) * 7 + i + 1]],
              [x0 + i * 5, z0 + (j + 1) * 5, tile[(j + 1) * 7 + i]],
            ];
            for (const [p, q] of [[0, 1], [1, 2], [2, 3], [3, 0]]) {
              const a = corners[p], b = corners[q];
              const wetA = a[2] < WATER_SURFACE_LIFT;
              const wetB = b[2] < WATER_SURFACE_LIFT;
              if (wetA === wetB) continue;
              // 岸壁法线由水侧指向陆侧。
              const sx = wetA ? b[0] - a[0] : a[0] - b[0];
              const sz = wetA ? b[1] - a[1] : a[1] - b[1];
              const len = Math.hypot(sx, sz) || 1;
              const ux = sx / len, uz = sz / len;
              // 向陆侧找坡肩：岸壁要顶到岸坡的台肩，才像「切」出来的。
              const mx = (a[0] + b[0]) * 0.5, mz = (a[1] + b[1]) * 0.5;
              let topY = Math.max(a[2], b[2]);
              for (let s = 1; s <= 5; s++) {
                const h = sample(mx + ux * s * 5, mz + uz * s * 5);
                if (h > topY) topY = h;
                if (s >= 2 && h - topY < 0.4) break;
              }
              const bottom = Math.min(a[2], b[2]);
              if (topY - bottom < 0.6) continue;
              const color = hexToLinear(BANK_COLORS[(cell + i + j) % BANK_COLORS.length]);
              const quads = [];
              quads.push(quad([
                [a[0], bottom, a[1]], [b[0], bottom, b[1]], [b[0], topY, b[1]], [a[0], topY, a[1]],
              ], [ux, 0, uz], color, [[0, bottom], [5, bottom], [5, topY], [0, topY]]));
              // 岸顶的水平压边。
              quads.push(quad([
                [a[0], topY, a[1]], [b[0], topY, b[1]],
                [b[0] + ux * 0.3, topY, b[1] + uz * 0.3], [a[0] + ux * 0.3, topY, a[1] + uz * 0.3],
              ], [0, 1, 0], color, [[0, 0], [5, 0], [5, 0.3], [0, 0.3]]));
              out.push({ quads, topY, bottom, length: 5 });
              if (out.length >= limit) return out;
            }
          }
        }
      }
    }
    return out;
  }

  /* ---------------- 逐块生成 ---------------- */
  /**
   * 为一块（30 格 = 900 m）生成全部立体几何。
   * 三角面预算按类别分配，超预算就停，保证每块新增面数可控。
   */
  function chunkCraft(cx0, cy0, cx1, cy1, buildings = []) {
    const walls = [];
    const stairs = [];
    const terraces = [];
    const banks = [];
    const mark = options.timing ? () => performance.now() : null;
    let t0 = mark ? mark() : 0;
    const grid = heightGrid(cx0, cy0, cx1, cy1);
    if (mark) { timings.grid = (timings.grid || 0) + (mark() - t0); t0 = mark(); }
    let triangles = 0;

    /* 岸壁：江边的崖壁最显眼，先做。 */
    for (const bank of bankWalls(cx0, cy0, cx1, cy1, Math.floor(BANK_BUDGET / 6))) {
      if (triangles + bank.quads.length * 2 > BANK_BUDGET) break;
      banks.push(bank);
      triangles += bank.quads.length * 2;
      stats.bankWalls++;
      stats.bankLength += bank.length;
    }
    if (mark) { timings.banks = (timings.banks || 0) + (mark() - t0); t0 = mark(); }

    /* 挡墙与梯坎 */
    const wallBudget = WALL_BUDGET;
    const stairBudget = STAIR_BUDGET;
    let wallTris = 0, stairTris = 0, stairCount = 0;
    const claimed = new Set();
    // 边的整数键：dir * 2e6 + i * 2000 + j，比字符串键快得多。
    const edgeKey = (dir, i, j) => dir * 2e6 + i * 2000 + j;
    const chains = collectChains(grid, cx0, cy0, cx1, cy1);
    if (mark) { timings.scarps = (timings.scarps || 0) + (mark() - t0); t0 = mark(); }
    for (const chain of chains) {
      // 墙的预算满了、梯坎也放不下更多踏步，就没必要继续扫断坡了。
      if (wallTris + 12 > wallBudget && stairTris + 16 > stairBudget) break;
      const dir = chain.dir;
      // 垂直方向紧邻的断坡多半是同一条坎，只留最强的一道。
      let blocked = false;
      for (let k = 0; k < chain.vertices - 1 && !blocked; k++) {
        if (dir === 0) {
          if (claimed.has(edgeKey(0, chain.alongStart + k, chain.row - 1))
            || claimed.has(edgeKey(0, chain.alongStart + k, chain.row + 1))) blocked = true;
        } else if (claimed.has(edgeKey(1, chain.row - 1, chain.alongStart + k))
          || claimed.has(edgeKey(1, chain.row + 1, chain.alongStart + k))) blocked = true;
      }
      if (blocked) continue;
      for (let k = 0; k < chain.vertices - 1; k++) {
        if (dir === 0) claimed.add(edgeKey(0, chain.alongStart + k, chain.row));
        else claimed.add(edgeKey(1, chain.row, chain.alongStart + k));
      }
      const points = wallGeometry(chain);
      if (points.length < 2) continue;
      // 一条墙链可能横穿街道：把压在行车面上的几段切掉，剩下的照砌。
      const runs = [];
      let run = [];
      for (const p of points) {
        const clear = corridor.clearance(p.x, p.z) >= 0.35;
        if (clear) run.push(p);
        else {
          if (run.length > 1) runs.push(run);
          run = [];
        }
      }
      if (run.length > 1) runs.push(run);
      if (!runs.length) continue;
      const mid = points[points.length >> 1];
      // 建成区里给梯坎让位：人走得上去，山城才连得起来。
      const developed = coverAt(map, cellAt(mid.x, mid.z)) === LAND_COVER.developed;
      const wantsStair = developed && stairCount < 12
        && corridor.clearance(mid.x, mid.z) > 6;
      if (wantsStair) {
        const flight = stairFlight(dir, chain);
        if (flight && stairTris + flight.steps.length * 4 <= stairBudget) {
          stairs.push(flight);
          stairTris += flight.steps.length * 4;
          stairCount++;
          stats.stairs++;
          stats.stairSteps += flight.steps.length;
          continue;
        }
      }
      const color = hexToLinear(WALL_COLORS[Math.floor(hashUnit(points[0].x, points[0].z) * WALL_COLORS.length) % WALL_COLORS.length]);
      const quads = [];
      let segments = 0;
      for (const piece of runs) {
        const pieceQuads = wallQuads(piece, color);
        if (!pieceQuads.length) continue;
        quads.push(...pieceQuads);
        segments += piece.length - 1;
      }
      if (!quads.length) continue;
      if (wallTris + quads.length * 2 > wallBudget) continue;
      if (!isLand(mid.x, mid.z)) continue;
      walls.push({
        points, runs, quads, chain,
        length: segments * CRAFT_STEP,
        drop: points[0].top - points[0].base,
      });
      wallTris += quads.length * 2;
      stats.wallSegments += segments;
      stats.wallLength += segments * CRAFT_STEP;
      stats.wallHeight += points.reduce((sum, p) => sum + (p.top - p.base), 0);
    }

    /* 台地 */
    if (mark) { timings.walls = (timings.walls || 0) + (mark() - t0); t0 = mark(); }
    const terraceBudget = TERRACE_BUDGET;
    let terraceTris = 0;
    for (const record of buildings) {
      if (terraceTris >= terraceBudget) break;
      const terrace = terraceFor(record);
      if (!terrace) continue;
      const cost = terrace.quads.length * 2;
      if (terraceTris + cost > terraceBudget) continue;
      terraces.push(terrace);
      terraceTris += cost;
      stats.terraces++;
      stats.terraceArea += terrace.area;
    }

    triangles += wallTris + stairTris + terraceTris;
    stats.triangles += triangles;
    return { walls, stairs, terraces, banks, triangles };
  }

  return {
    chunkCraft,
    surfaceShade: (x, z, nx, nz, h) => surfaceShade(map, x, z, nx, nz, h, shore, masks),
    masks,
    corridor,
    stats,
    timings,
    heightAt,
  };
}