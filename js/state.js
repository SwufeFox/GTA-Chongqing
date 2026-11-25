/* ============================================================
   state.js — 全局游戏状态与碰撞查询
   所有模块共享同一个 G 单例。形状一经确定不得随意更改。
   ============================================================ */

import {
  MAP_W, MAP_H, CELL, CELL_WATER, CELL_LAND, CELL_BRIDGE,
  buildMap, cellToWorld, worldToCell,
} from './mapdata.js';
import { ASPHALT_HALF, ASPHALT_LIFT, WALK_LIFT } from './world/streets.js';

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
  renderAlpha: 0,       // 载入淡入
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

/**
 * 查询点所属的格。高度场按西南角存，floor 就是这个格。
 * 水或越界与桥的共享边归桥；桥与陆地的共享边归陆，避免陆格边上用桥的挤出高度。
 */
function owningCell(fx, fz) {
  let cx = Math.floor(fx), cz = Math.floor(fz);
  const k = cellKind(cx, cz);
  // 水或越界：共享边归桥。对角也归桥，但两侧有陆地时不抢（否则陆格三角面会翘 4 m）。
  if (k === CELL_WATER || k < 0) {
    const bx = Math.floor(fx - 1e-6), bz = Math.floor(fz - 1e-6);
    if (cellKind(bx, bz) === CELL_BRIDGE) {
      if (bx === cx || bz === cz) return [bx, bz];
      if (cellKind(bx, cz) !== CELL_LAND && cellKind(cx, bz) !== CELL_LAND) return [bx, bz];
    }
  }
  // 已经落在桥上，但沿一条边回退是陆地：共享边归陆，别用桥的挤出高度。
  if (k === CELL_BRIDGE) {
    const bx = Math.floor(fx - 1e-6), bz = Math.floor(fz - 1e-6);
    if ((bx === cx || bz === cz) && (bx !== cx || bz !== cz) && cellKind(bx, bz) === CELL_LAND) return [bx, bz];
  }
  return [cx, cz];
}

/**
 * 双线性的一个角。查询格不是桥时与 groundHeight 相同（越界 0）。
 * 查询格是桥时，朝水的那一轴是横断面：这一侧的角点抄桥上同一条纵向边
 * （跨向沿 z 抄查询列、沿 x 抄查询行）在同一站的高度，不用 0，也不把整侧
 * 收成查询格自己的高度（那样纵坡会被抹平）。纵坡留在跨向那一轴上。
 */
function cornerH(sx, sz, qx, qz) {
  if (cellKind(qx, qz) !== CELL_BRIDGE) {
    if (!G.map || sx < 0 || sz < 0 || sx >= MAP_W || sz >= MAP_H) return 0;
    return G.map.height[sz * MAP_W + sx] ?? 0;
  }
  const alongX = spanAlongX(qx, qz);
  const waterOnX = cellKind(qx - 1, qz) === CELL_WATER || cellKind(qx - 1, qz) === -1
    || cellKind(qx + 1, qz) === CELL_WATER || cellKind(qx + 1, qz) === -1;
  const waterOnZ = cellKind(qx, qz - 1) === CELL_WATER || cellKind(qx, qz - 1) === -1
    || cellKind(qx, qz + 1) === CELL_WATER || cellKind(qx, qz + 1) === -1;
  const sk = cellKind(sx, sz);
  if (!alongX && waterOnX && sx !== qx) {
    const col = cellKind(qx, sz);
    if (col === CELL_BRIDGE || col === CELL_LAND) return G.map.height[sz * MAP_W + qx] ?? 0;
    if (sk === CELL_WATER || sk === -1) return G.map.height[qz * MAP_W + qx] ?? 0;
  }
  if (alongX && waterOnZ && sz !== qz) {
    const row = cellKind(sx, qz);
    if (row === CELL_BRIDGE || row === CELL_LAND) return G.map.height[qz * MAP_W + sx] ?? 0;
    if (sk === CELL_WATER || sk === -1) return G.map.height[qz * MAP_W + qx] ?? 0;
  }
  if (sk !== CELL_WATER && sk !== -1) {
    // 北侧是水、东北角却落在另一格桥上：抄东侧同一条纵向边的桥/陆高度，不把坡拉进水里。
    if (sx === qx + 1 && sz === qz + 1
      && (cellKind(qx, qz + 1) === CELL_WATER || cellKind(qx, qz + 1) === -1)) {
      const row = cellKind(sx, qz);
      if (row === CELL_BRIDGE || row === CELL_LAND) return G.map.height[qz * MAP_W + sx] ?? 0;
    }
    return G.map.height[sz * MAP_W + sx] ?? 0;
  }
  if (sx !== qx) {
    const ak = cellKind(qx, sz);
    if (ak === CELL_BRIDGE || ak === CELL_LAND) return G.map.height[sz * MAP_W + qx] ?? 0;
  }
  if (sz !== qz) {
    const bk = cellKind(sx, qz);
    if (bk === CELL_BRIDGE || bk === CELL_LAND) return G.map.height[qz * MAP_W + sx] ?? 0;
  }
  return G.map.height[qz * MAP_W + qx] ?? 0;
}

/** 跨向沿 x 为真。有水的轴是横断面；两轴都有水或都没有时，桥邻居多的一侧是跨向，再平手取高度差更大的一侧。 */
function spanAlongX(qx, qz) {
  const w = (x, z) => {
    const k = cellKind(x, z);
    return k === CELL_WATER || k === -1;
  };
  const wX = w(qx - 1, qz) || w(qx + 1, qz);
  const wZ = w(qx, qz - 1) || w(qx, qz + 1);
  if (wZ && !wX) return true;
  if (wX && !wZ) return false;
  const link = (x, z) => cellKind(x, z) === CELL_BRIDGE ? 1 : 0;
  const xL = link(qx - 1, qz) + link(qx + 1, qz);
  const zL = link(qx, qz - 1) + link(qx, qz + 1);
  if (xL !== zL) return xL > zL;
  const step = (x, z) => {
    const k = cellKind(x, z);
    if (k !== CELL_BRIDGE && k !== CELL_LAND) return 0;
    return Math.abs((G.map.height[z * MAP_W + x] ?? 0) - (G.map.height[qz * MAP_W + qx] ?? 0));
  };
  const dx = Math.max(step(qx + 1, qz), step(qx - 1, qz));
  const dz = Math.max(step(qx, qz + 1), step(qx, qz - 1));
  return dx >= dz;
}

/** 双线性采样。高度场存的是格的西南角，u/v 为该格内的归一化坐标。 */
function bilinearCell(cx, cz, u, v) {
  const h00 = cornerH(cx, cz, cx, cz);
  const h10 = cornerH(cx + 1, cz, cx, cz);
  const h01 = cornerH(cx, cz + 1, cx, cz);
  const h11 = cornerH(cx + 1, cz + 1, cx, cz);
  const a = h00 + (h10 - h00) * u;
  const b = h01 + (h11 - h01) * u;
  return a + (b - a) * v;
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
  const fx = x / CELL + MAP_W / 2;
  const fz = z / CELL + MAP_H / 2;
  const [cx, cz] = owningCell(fx, fz);
  // 共享边被归到西/南侧的桥格时，fx-cx 略大于 1，夹回 1，避免 u=0 算进水格。
  const u = Math.min(1, Math.max(0, fx - cx));
  const v = Math.min(1, Math.max(0, fz - cz));
  const N = TERRAIN_SUBDIV;
  const gx = u * N, gz = v * N;
  const si = Math.min(N - 1, Math.max(0, Math.floor(gx)));
  const sj = Math.min(N - 1, Math.max(0, Math.floor(gz)));
  const fu = gx - si, fv = gz - sj;
  const u0 = si / N, v0 = sj / N, u1 = (si + 1) / N, v1 = (sj + 1) / N;
  // 四个子格角点：p00 (u0,v0) p10 (u1,v0) p01 (u0,v1) p11 (u1,v1)
  const p00 = bilinearCell(cx, cz, u0, v0);
  const p10 = bilinearCell(cx, cz, u1, v0);
  const p01 = bilinearCell(cx, cz, u0, v1);
  const p11 = bilinearCell(cx, cz, u1, v1);
  let h;
  if (fu + fv <= 1) {
    // 三角形 (p00, p10, p01)
    h = p00 * (1 - fu - fv) + p10 * fu + p01 * fv;
  } else {
    // 三角形 (p10, p01, p11)
    h = p10 * (1 - fv) + p01 * (1 - fu) + p11 * (fu + fv - 1);
  }
  return Number.isFinite(h) ? h : 0;
}

/**
 * 地表高度（含街道剖面抬升）。
 * 地形之上的沥青/人行道由 city.js 铺设：路面 +0.02 m，人行道 +0.10 m。
 * 车辆与角色踩的是这一层，不是裸地形。
 */
export function surfaceHeightAt(x, z) {
  const base = terrainHeightAt(x, z);
  if (!G.map) return base;
  const fx = x / CELL + MAP_W / 2;
  const fz = z / CELL + MAP_H / 2;
  const cx = Math.floor(fx), cz = Math.floor(fz);
  if (cx < 0 || cz < 0 || cx >= MAP_W || cz >= MAP_H) return base;
  const i = cz * MAP_W + cx;
  if (G.map.cells[i] === CELL_BRIDGE) return base + ASPHALT_LIFT;
  if (G.map.road[i] !== 1) return base;

  const xc = (cx + 0.5) * CELL - (MAP_W * CELL) / 2;
  const zc = (cz + 0.5) * CELL - (MAP_H * CELL) / 2;
  const dx = Math.abs(x - xc), dz = Math.abs(z - zc);
  const onAsphaltX = dx <= ASPHALT_HALF;
  const onAsphaltZ = dz <= ASPHALT_HALF;

  // 路网朝向：是否有南北向 / 东西向的相邻道路格
  const ns = isRoad(cx, cz - 1) || isRoad(cx, cz + 1);
  const ew = isRoad(cx - 1, cz) || isRoad(cx + 1, cz);

  let onAsphalt;
  if (ns && ew) {
    // 路口：两个方向都铺满沥青
    onAsphalt = onAsphaltX || onAsphaltZ;
  } else if (ew) {
    onAsphalt = onAsphaltZ;      // 东西向路：沥青沿 z 方向的窄带
  } else if (ns) {
    onAsphalt = onAsphaltX;      // 南北向路：沥青沿 x 方向的窄带
  } else {
    onAsphalt = onAsphaltX || onAsphaltZ;
  }
  return base + (onAsphalt ? ASPHALT_LIFT : WALK_LIFT);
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
