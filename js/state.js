/* ============================================================
   state.js — 全局游戏状态与碰撞查询
   所有模块共享同一个 G 单例。形状一经确定不得随意更改。
   ============================================================ */

import {
  MAP_W, MAP_H, CELL_LAND, CELL_BRIDGE,
  buildMap, cellToWorld, worldToCell,
} from './mapdata.js';
import * as terrain from './world/terrain.js';

export const G = {
  /* 渲染 */
  scene: null,
  camera: null,
  renderer: null,
  clock: null,

  /* 地图与几何 */
  map: null,            // buildMap() 结果
  colliders: null,      // 空间哈希碰撞索引
  transit: null,        // 轨道线路、列车时刻和乘车状态

  /* 玩家 */
  player: null,

  /* 实体 */
  vehicles: [],         // 玩家可见的载具（含交通车与警车）
  npcs: [],             // 行人
  bullets: [],
  pickups: [],
  markers: [],          // 任务标记 {x,z,kind}

  /* 渲染 / 世界扩展 */
  gpsTarget: null,      // GPS 指向 {x,z,label}
  waypoint: null,       // 玩家自定义路点
  helis: [],            // 直升机
  assets: {},           // 运行时资源清单
  weather: { kind: 'clear', since: 0, mix: 0 },
  roadWetness: 0,        // 0..1，渲染与载具共用
  decals: [],           // 弹孔 / 胎痕

  /* 数值状态（玩家自身的数值只在 G.player 上，别在这里放镜像） */
  money: 0,
  wanted: 0,            // 0..5 通缉星
  heat: 0,              // 通缉累积强度（浮点）
  ammo: { pistol: 0, smg: 0, shotgun: 0, rifle: 0, sniper: 0 },
  radioIndex: 0,
  time: 0,              // 累计秒
  timeOfDay: 6.6,       // 清晨，能见度最好

  /* 流程 */
  mode: 'title',        // 'title' | 'play' | 'dialog' | 'paused' | 'brief' | 'result'
  chapterIndex: 0,
  mission: null,        // 当前任务运行时状态
  hud: null,
  audio: null,

  /* 回调（由 main.js 注入） */
  onPlayerDamaged: null,
  onMissionEvent: null,
};

/** 格坐标 → 世界坐标 */
export { cellToWorld, worldToCell };

/** 该格是否可行驶（陆地或桥面） */
export function isDrivable(cx, cy) {
  if (!G.map || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
  const v = G.map.cells[cy * MAP_W + cx];
  return v === CELL_LAND || v === CELL_BRIDGE;
}

/** 世界坐标处的通行面，包括矢量桥面。车辆不能借窄浮桥进入水域。 */
export function isDrivableAt(x, z, vehicle = false) {
  const { cx, cy } = worldToCell(x, z);
  const map = G.map;
  if (!map || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
  const i = cy * MAP_W + cx;
  const bank = terrain.riverEmbankmentsFor(map);
  const hasDeck = bank?.hasVehicleDeck(cx, cy);
  if (map.cells[i] === CELL_BRIDGE && !hasDeck) return true;
  const water = terrain.riverShoreFor(map)?.waterAt(x, z, cx, cy);
  if (water === false || (water === undefined && map.cells[i] === CELL_LAND)) return true;
  if (bank?.heightAt(x, z, cx, cy, undefined, undefined, vehicle) !== undefined) return true;
  return terrain.isStoryBridgeSurface(map, x, z);
}

/** 该格是否为道路 */
export function isRoad(cx, cy) {
  if (!G.map || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
  return G.map.road[cy * MAP_W + cx] === 1;
}

/** 该格是否临水（用于海岸判定 / 禁止驶入深水） */
export function isWater(cx, cy) {
  if (!G.map || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return true;
  return G.map.cells[cy * MAP_W + cx] === 0;
}

/** 取当前游戏地图某格的海拔（米）。 */
export function groundHeight(cx, cy) {
  return terrain.groundHeight(G.map, cx, cy);
}

/** 取当前游戏地图的地形海拔（米）。 */
export function terrainHeightAt(x, z) {
  return terrain.terrainHeightAt(G.map, x, z);
}

/** 取角色和载具踩踏的地表高度（含道路抬升）。 */
export function surfaceHeightAt(x, z, nearY, roadId) {
  return terrain.surfaceHeightAt(G.map, x, z, nearY, roadId);
}

/** 当前格与其四邻的最大高度差（米）。 */
export function slopeAt(cx, cy) {
  return terrain.slopeAt(G.map, cx, cy);
}

const _isDevEnv = typeof location !== 'undefined' &&
  /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

/**
 * 碰撞体空间哈希：按 30 单位网格分桶。
 * colliders: [{x, z, hw, hd, h}]  x/z 为中心，hw/hd 为半宽/半深
 */
export function buildColliderIndex(colliders) {
  const CELL_SIZE = 30;
  const buckets = new Map();
  const _queryOut = [];
  const _querySeen = new Set();
  let _queryDepth = 0;
  let _queryReentryWarned = false;
  // 桶键：(i + 4096) * 8192 + (j + 4096)，无冲突且可逆
  const key = (i, j) => (i + 4096) * 8192 + (j + 4096);

  const insert = (i, j, c) => {
    const k = key(i, j);
    let b = buckets.get(k);
    if (!b) { b = []; buckets.set(k, b); }
    b.push(c);
  };

  for (const c of colliders) {
    const i0 = Math.floor((c.x - c.hw) / CELL_SIZE);
    const i1 = Math.floor((c.x + c.hw) / CELL_SIZE);
    const j0 = Math.floor((c.z - c.hd) / CELL_SIZE);
    const j1 = Math.floor((c.z + c.hd) / CELL_SIZE);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) insert(i, j, c);
  }

  /**
   * 返回与圆 (x,z,r) 相交的候选碰撞体。
   * 每个索引复用自己的结果数组，调用方须在同一索引再次查询前用完结果。
   */
  function query(x, z, r) {
    if (_isDevEnv && _queryDepth > 0 && !_queryReentryWarned) {
      _queryReentryWarned = true;
      console.error('collider.query re-entered: 上一次查询结果还没用完就再次查询（结果缓冲被复用）');
    }
    _queryDepth++;
    _queryOut.length = 0;
    _querySeen.clear();
    const i0 = Math.floor((x - r) / CELL_SIZE);
    const i1 = Math.floor((x + r) / CELL_SIZE);
    const j0 = Math.floor((z - r) / CELL_SIZE);
    const j1 = Math.floor((z + r) / CELL_SIZE);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const b = buckets.get(key(i, j));
        if (!b) continue;
        for (const c of b) {
          if (_querySeen.has(c)) continue;
          _querySeen.add(c);
          _queryOut.push(c);
        }
      }
    }
    _queryDepth--;
    return _queryOut;
  }

  return { query, size: colliders.length };
}

/**
 * 圆 vs AABB 推出：返回 {nx, nz, depth} 或 null。
 * 碰撞体字段 x,z 中心 + hw,hd 半宽半深。
 */
export function circleVsBox(cx, cz, cr, b) {
  const nx = Math.max(b.x - b.hw, Math.min(cx, b.x + b.hw));
  const nz = Math.max(b.z - b.hd, Math.min(cz, b.z + b.hd));
  const dx = cx - nx, dz = cz - nz;
  const d2 = dx * dx + dz * dz;
  if (d2 > cr * cr) return null;
  const d = Math.sqrt(d2);
  if (d < 1e-6) {
    // 圆心在盒内：沿最近面推出
    const l = cx - (b.x - b.hw), r = (b.x + b.hw) - cx;
    const t = cz - (b.z - b.hd), bo = (b.z + b.hd) - cz;
    const m = Math.min(l, r, t, bo);
    if (m === l) return { nx: -1, nz: 0, depth: l + cr };
    if (m === r) return { nx: 1, nz: 0, depth: r + cr };
    if (m === t) return { nx: 0, nz: -1, depth: t + cr };
    return { nx: 0, nz: 1, depth: bo + cr };
  }
  return { nx: dx / d, nz: dz / d, depth: cr - d };
}

/** 把圆推出所有碰撞体，原地修改 pos {x,z}；返回是否发生碰撞 */
export function resolveCollisions(pos, radius) {
  if (!G.colliders) return false;
  const list = G.colliders.query(pos.x, pos.z, radius);
  let hit = false;
  for (let iter = 0; iter < 2; iter++) {
    let moved = false;
    for (const b of list) {
      if (b.rail && (pos.y >= b.h || pos.y + 1.65 <= b.baseY)) continue;
      const h = circleVsBox(pos.x, pos.z, radius, b);
      if (!h) continue;
      pos.x += h.nx * h.depth;
      pos.z += h.nz * h.depth;
      hit = true; moved = true;
    }
    if (!moved) break;
  }
  return hit;
}

/**
 * 视线检测：两点之间是否被建筑遮挡（3D，带高度）。
 *
 * 建筑是竖直的盒子（从 baseY 到 h），所以必须比较射线在采样点的高度：
 * 站在楼顶开枪、从桥上俯射都得判断正确，纯 2D 判定会把人「关」在楼里。
 *
 * @param {number} x0 起点 X
 * @param {number} y0 起点眼高 Y
 * @param {number} z0 起点 Z
 * @param {number} x1 终点 X
 * @param {number} y1 终点眼高 Y
 * @param {number} z1 终点 Z
 * @returns {boolean} true = 看得见
 */
export function lineOfSight(x0, y0, z0, x1, y1, z1) {
  if (!G.colliders) return true;
  const dx = x1 - x0, dz = z1 - z0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return true;
  const steps = Math.min(96, Math.ceil(len / 2));
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    const px = x0 + dx * t;
    const pz = z0 + dz * t;
    const py = y0 + dy * t;
    const list = G.colliders.query(px, pz, 0.6);
    for (let k = 0; k < list.length; k++) {
      const b = list[k];
      if (px <= b.x - b.hw || px >= b.x + b.hw || pz <= b.z - b.hd || pz >= b.z + b.hd) continue;
      if (py < (b.h ?? Infinity) && py > (b.baseY ?? -Infinity)) return false;
    }
  }
  return true;
}

/**
 * 点是否在视锥内（简化：朝向点积 + 远裁剪面）。
 * 用于剔除远处特效/行人更新：背对镜头的东西不值得算。
 */
export function isInViewFrustum(x, z) {
  const cam = G.camera;
  if (!cam) return false;
  const dx = x - cam.position.x, dy = 0 - cam.position.y, dz = z - cam.position.z;
  const len = Math.hypot(dx, dy, dz);
  if (!(len > 1e-6)) return true;
  if (len > (cam.far ?? 2000)) return false;
  // 相机朝向：-Z 轴
  const m = cam.matrixWorld ? cam.matrixWorld.elements : null;
  let fx = 0, fz = -1;
  if (m) { fx = -m[8]; fz = -m[10]; }
  const dot = (dx * fx + dz * fz) / (Math.hypot(dx, dz) || 1);
  return dot > 0.55;
}

/** 初始化地图数据（main.js 启动时调用一次） */
export function initMap() {
  G.map = buildMap();
  return G.map;
}
