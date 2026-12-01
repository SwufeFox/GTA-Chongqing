/* ============================================================
   state.js — 全局游戏状态与碰撞查询
   所有模块共享同一个 G 单例。形状一经确定不得随意更改。
   ============================================================ */

import {
  MAP_W, MAP_H, CELL, CELL_WATER, CELL_LAND, CELL_BRIDGE,
  WORLD_MIN_X, WORLD_MIN_Z,
  buildMap, cellToWorld, worldToCell,
} from './mapdata.js';
import { ASPHALT_LIFT } from './world/streets.js';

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

  /* 渲染 / 世界扩展 */
  gpsTarget: null,      // GPS 指向 {x,z,label}
  waypoint: null,       // 玩家自定义路点
  helis: [],            // 直升机
  assets: {},           // 运行时资源清单
  weather: { kind: 'clear', since: 0, mix: 0 },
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

/**
 * 取某格的地面海拔（米）。
 * 水面返回 0；越界返回 0。
 */
export function groundHeight(cx, cy) {
  if (!G.map || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return 0;
  return G.map.height[cy * MAP_W + cx] ?? 0;
}

/** 地形细分：city.js 的 groundPatch 每格 2×2 子格（TERRAIN_SUBDIV，两边必须一致） */
const TERRAIN_SUBDIV = 2;

function cellKind(cx, cy) {
  if (!G.map || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return -1;
  return G.map.cells[cy * MAP_W + cx];
}

function isGap(kind) {
  return kind === CELL_WATER || kind === -1;
}

function isDeck(kind) {
  return kind === CELL_BRIDGE || kind === CELL_LAND;
}

function terrainHeightInCell(fx, fz, cx, cz) {
  let kind = cellKind(cx, cz);
  const gap = kind === CELL_WATER || kind < 0;
  if (gap || kind === CELL_BRIDGE) {
    const bx = Math.floor(fx - 1e-6), bz = Math.floor(fz - 1e-6);
    if (bx !== cx || bz !== cz) {
      const back = cellKind(bx, bz);
      const onEdge = bx === cx || bz === cz;
      // 水边归桥，陆桥共边归陆；两侧有陆地的对角不抢。
      if ((gap && back === CELL_BRIDGE && (onEdge ||
        (cellKind(bx, cz) !== CELL_LAND && cellKind(cx, bz) !== CELL_LAND))) ||
        (kind === CELL_BRIDGE && onEdge && back === CELL_LAND)) {
        cx = bx;
        cz = bz;
        kind = back;
      }
    }
  }

  const h00 = groundHeight(cx, cz);
  let h10 = groundHeight(cx + 1, cz);
  let h01 = groundHeight(cx, cz + 1);
  let h11 = groundHeight(cx + 1, cz + 1);
  if (kind === CELL_BRIDGE) {
    const west = cellKind(cx - 1, cz), east = cellKind(cx + 1, cz);
    const south = cellKind(cx, cz - 1), north = cellKind(cx, cz + 1);
    const waterX = isGap(west) || isGap(east);
    const waterZ = isGap(south) || isGap(north);
    const eastDeck = isDeck(east), northDeck = isDeck(north);

    // 有水的轴是横断面；仍平手时看桥邻居数，再看哪一轴的高度差更大。
    let alongX = waterZ;
    if (waterX === waterZ) {
      const linksX = Number(west === CELL_BRIDGE) + Number(east === CELL_BRIDGE);
      const linksZ = Number(south === CELL_BRIDGE) + Number(north === CELL_BRIDGE);
      if (linksX !== linksZ) {
        alongX = linksX > linksZ;
      } else {
        const dx = Math.max(eastDeck ? Math.abs(h10 - h00) : 0,
          isDeck(west) ? Math.abs(groundHeight(cx - 1, cz) - h00) : 0);
        const dz = Math.max(northDeck ? Math.abs(h01 - h00) : 0,
          isDeck(south) ? Math.abs(groundHeight(cx, cz - 1) - h00) : 0);
        alongX = dx >= dz;
      }
    }

    // 横断面抄同一站的桥/陆高度，跨向纵坡保留。对角是水时优先抄同列。
    const clipX = !alongX && waterX, clipZ = alongX && waterZ;
    if (clipX && northDeck) h11 = h01;
    else if (clipZ && eastDeck) h11 = h10;
    else if (isGap(cellKind(cx + 1, cz + 1))) {
      h11 = clipX || clipZ ? h00 : northDeck ? h01 : eastDeck ? h10 : h00;
    } else if (isGap(north) && eastDeck) h11 = h10;
    if (clipX || isGap(east)) h10 = h00;
    if (clipZ || isGap(north)) h01 = h00;
  }

  // 共享边归到西/南格时，fx-cx 略大于 1，夹回 1，避免算进水格。
  const u = Math.min(1, Math.max(0, fx - cx));
  const v = Math.min(1, Math.max(0, fz - cz));
  const N = TERRAIN_SUBDIV;
  const gx = u * N, gz = v * N;
  const si = Math.min(N - 1, Math.max(0, Math.floor(gx)));
  const sj = Math.min(N - 1, Math.max(0, Math.floor(gz)));
  const fu = gx - si, fv = gz - sj;
  const u0 = si / N, v0 = sj / N, u1 = (si + 1) / N, v1 = (sj + 1) / N;
  // 同一子格的四个角共享双线性采样，随后按实际三角面插值。
  const a0 = h00 + (h10 - h00) * u0, a1 = h00 + (h10 - h00) * u1;
  const b0 = h01 + (h11 - h01) * u0, b1 = h01 + (h11 - h01) * u1;
  const p10 = a1 + (b1 - a1) * v0, p01 = a0 + (b0 - a0) * v1;
  let h;
  if (fu + fv <= 1) {
    const p00 = a0 + (b0 - a0) * v0;
    h = p00 * (1 - fu - fv) + p10 * fu + p01 * fv;
  } else {
    const p11 = a1 + (b1 - a1) * v1;
    h = p10 * (1 - fv) + p01 * (1 - fu) + p11 * (fu + fv - 1);
  }
  return Number.isFinite(h) ? h : 0;
}

/**
 * 世界坐标处的地面海拔（米）。
 *
 * 与 city.js 的 groundPatch 渲染网格逐三角形一致：每格细分 2×2 子格，
 * 每个子四边形切成 (a,c,b) 与 (b,c,d) 两个三角形，
 * a=(i,j), b=(i+1,j), c=(i,j+1), d=(i+1,j+1)（子格索引）。
 * 因此查询结果与看到的坡面零误差（误差只来自浮点）。
 *
 * 桥面高度已由 mapdata.js 写成连续坡道，不再需要特殊分支。
 */
export function terrainHeightAt(x, z) {
  if (!G.map) return 0;
  const fx = (x - WORLD_MIN_X) / CELL;
  const fz = (z - WORLD_MIN_Z) / CELL;
  return terrainHeightInCell(fx, fz, Math.floor(fx), Math.floor(fz));
}

/**
 * 地表高度（含街道剖面抬升）。
 * 地形之上的沥青/人行道由 city.js 铺设：路面 +0.02 m，人行道 +0.10 m。
 * 车辆与角色踩的是这一层，不是裸地形。
 */
export function surfaceHeightAt(x, z) {
  if (!G.map) return 0;
  const fx = (x - WORLD_MIN_X) / CELL;
  const fz = (z - WORLD_MIN_Z) / CELL;
  const cx = Math.floor(fx), cz = Math.floor(fz);
  const base = terrainHeightInCell(fx, fz, cx, cz);
  if (cx < 0 || cz < 0 || cx >= MAP_W || cz >= MAP_H) return base;
  const i = cz * MAP_W + cx;
  if (G.map.cells[i] === CELL_BRIDGE) return base + ASPHALT_LIFT;
  // 30 m 栅格边缘：任一 3×3 邻格是道路就按沥青抬升，避免车轮四角跨在
  // 沥青/人行道两侧时被 8 cm 高差掀起。
  let nearRoad = false;
  for (let dy = -1; dy <= 1 && !nearRoad; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const nx = cx + dx, ny = cz + dy;
      if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
      if (G.map.road[ny * MAP_W + nx] === 1) { nearRoad = true; break; }
    }
  }
  return nearRoad ? base + ASPHALT_LIFT : base;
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

/* ---------- 碰撞查询的复用缓冲（避免每帧分配数组/Set） ---------- */
const _queryOut = [];
const _querySeen = new Set();
/** 查询重入计数器：dev 环境下重复进入说明调用方没读完结果就再次查询 */
let _queryDepth = 0;
let _queryReentryWarned = false;
const _isDevEnv = typeof location !== 'undefined' &&
  /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

/**
 * 碰撞体空间哈希：按 30 单位网格分桶。
 * colliders: [{x, z, hw, hd, h}]  x/z 为中心，hw/hd 为半宽/半深
 */
export function buildColliderIndex(colliders) {
  const CELL_SIZE = 30;
  const buckets = new Map();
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
   * 结果数组是复用的模块级缓冲：调用方**必须**在用完后才发起下一次查询。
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
