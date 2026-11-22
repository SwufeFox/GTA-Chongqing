/* ============================================================
   state.js — 全局游戏状态与碰撞查询
   所有模块共享同一个 G 单例。形状一经确定不得随意更改。
   ============================================================ */

import {
  MAP_W, MAP_H, CELL, CELL_LAND, CELL_BRIDGE,
  buildMap, cellToWorld, worldToCell,
} from './mapdata.js';

export const G = {
  /* 渲染 */
  scene: null,
  camera: null,
  renderer: null,
  clock: null,

  /* 地图与几何 */
  map: null,            // buildMap() 结果
  world3d: null,        // buildCity() 结果
  colliders: null,      // 空间哈希碰撞索引

  /* 玩家 */
  player: null,
  inVehicle: null,      // 当前驾驶的载具对象（null 表示步行）

  /* 实体 */
  vehicles: [],         // 玩家可见的载具（含交通车与警车）
  npcs: [],             // 行人
  bullets: [],
  pickups: [],
  markers: [],          // 任务标记 {x,z,kind}

  /* 数值状态 */
  money: 0,
  wanted: 0,            // 0..5 通缉星
  heat: 0,              // 通缉累积强度（浮点）
  weapon: 'fists',      // 'fists' | 'pistol' | 'smg' | 'shotgun'
  ammo: { pistol: 0, smg: 0, shotgun: 0 },
  health: 100,
  armor: 0,
  radioIndex: 0,
  time: 0,              // 累计秒
  timeOfDay: 20.6, // 默认霓虹雨夜氛围      // 起始黄金黄昏（逐步转入霓虹夜幕）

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
  if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
  const v = G.map.cells[cy * MAP_W + cx];
  return v === CELL_LAND || v === CELL_BRIDGE;
}

/** 该格是否为道路 */
export function isRoad(cx, cy) {
  if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
  return G.map.road[cy * MAP_W + cx] === 1;
}

/** 该格是否临水（用于海岸判定 / 禁止驶入深水） */
export function isWater(cx, cy) {
  if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return true;
  return G.map.cells[cy * MAP_W + cx] === 0;
}

/**
 * 取某格的地面海拔（米）。
 * 水面返回 0；越界返回 0。
 */
export function groundHeight(cx, cy) {
  if (!G.map || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return 0;
  return G.map.height[cy * MAP_W + cx] ?? 0;
}

/**
 * 取世界坐标处的地面海拔（米）。
 * 与 city.js 的地面网格完全一致：网格顶点就是用这个函数采样的，
 * 所以引擎查询与几何表面不会出现错位（角色不会浮空或陷地）。
 */
export function heightAtWorld(x, z) {
  if (!G.map) return 0;
  const fx = x / CELL + MAP_W / 2;
  const fz = z / CELL + MAP_H / 2;
  const cx = Math.floor(fx), cz = Math.floor(fz);
  const tx = fx - cx, tz = fz - cz;
  // 桥面采用平铺高度 deckY：不得与两侧 0m 江水做双线性插值，否则人车会沉进桥墩；
  // 仅在与陆地格共享的精确格线边界上回落双线性，以与地形网格顶点严格一致。
  if (cx >= 0 && cz >= 0 && cx < MAP_W && cz < MAP_H &&
      G.map.cells[cz * MAP_W + cx] === CELL_BRIDGE) {
    const onLandEdge =
      (tx < 1e-6 && cx > 0 && G.map.cells[cz * MAP_W + (cx - 1)] === CELL_LAND) ||
      (tz < 1e-6 && cz > 0 && G.map.cells[(cz - 1) * MAP_W + cx] === CELL_LAND) ||
      (tx < 1e-6 && tz < 1e-6 && cx > 0 && cz > 0 && G.map.cells[(cz - 1) * MAP_W + (cx - 1)] === CELL_LAND);
    if (!onLandEdge) return groundHeight(cx, cz);
  }
  const h00 = groundHeight(cx, cz), h10 = groundHeight(cx + 1, cz);
  const h01 = groundHeight(cx, cz + 1), h11 = groundHeight(cx + 1, cz + 1);
  const a = h00 + (h10 - h00) * tx;
  const b = h01 + (h11 - h01) * tx;
  return a + (b - a) * tz;
}

/**
 * 该格与其四邻的高度差（米）。用于判断「太陡走不上去」。
 */
export function slopeAt(cx, cy) {
  const h = groundHeight(cx, cy);
  let max = 0;
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const nh = groundHeight(cx + dx, cy + dy);
    max = Math.max(max, Math.abs(nh - h));
  }
  return max;
}

/**
 * 碰撞体空间哈希：按 30 单位网格分桶。
 * colliders: [{x, z, hw, hd, h}]  x/z 为中心，hw/hd 为半宽/半深
 */
export function buildColliderIndex(colliders) {
  const CELL_SIZE = 30;
  const buckets = new Map();
  const key = (i, j) => i * 10007 + j;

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

  /** 返回与圆 (x,z,r) 相交的碰撞体数组（同一碰撞体可能重复出现，需去重） */
  function query(x, z, r) {
    const i0 = Math.floor((x - r) / CELL_SIZE);
    const i1 = Math.floor((x + r) / CELL_SIZE);
    const j0 = Math.floor((z - r) / CELL_SIZE);
    const j1 = Math.floor((z + r) / CELL_SIZE);
    const out = [];
    const seen = new Set();
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const b = buckets.get(key(i, j));
        if (!b) continue;
        for (const c of b) {
          if (seen.has(c)) continue;
          seen.add(c);
          out.push(c);
        }
      }
    }
    return out;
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

/** 视线检测：两点之间是否被建筑遮挡 */
export function hasLineOfSight(x0, z0, x1, z1) {
  if (!G.colliders) return true;
  const dx = x1 - x0, dz = z1 - z0;
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return true;
  const steps = Math.min(64, Math.ceil(len / 4));
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    const px = x0 + dx * t, pz = z0 + dz * t;
    const list = G.colliders.query(px, pz, 0.6);
    for (const b of list) {
      if (px > b.x - b.hw && px < b.x + b.hw && pz > b.z - b.hd && pz < b.z + b.hd) return false;
    }
  }
  return true;
}

/** 初始化地图数据（main.js 启动时调用一次） */
export function initMap() {
  G.map = buildMap();
  return G.map;
}
