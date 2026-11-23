/* ============================================================
   sidewalks.js — 行人图（人行道 + 路口过街）
   ------------------------------------------------------------
   由 map.road / map.cells 一次性生成，不改动地图数据：
     · 直线路段：路心两侧各一条人行道带，带距中线
       BAND = ASPHALT_HALF + 1.2 = 7.2 米（与 city.js 的 4.5 米步道一致）。
       每个 30 米格在带上放一个节点。
     · 路口（十字 / T 字）：只放四个转角块节点；过街边只出现在路口，
       连接同一条路的两侧。路口之外没有过街边。
     · 桥面（CELL_BRIDGE）整格是沥青，没有侧带，整格跳过。

   图是懒构建的：第一次调用 nearestSidewalkPoint / walkTarget 时建一次，
   缓存在 G.sidewalks。Node 环境（无 WebGL）同样可用。
   ============================================================ */

import { G, cellToWorld, worldToCell, isRoad } from '../state.js';
import { MAP_W, MAP_H, CELL_BRIDGE } from '../mapdata.js';
import { ASPHALT_HALF } from './streets.js';
import { makeRng } from '../core.js';

/** 人行道带距路心的偏移（米）≈ 7.2 */
export const BAND = ASPHALT_HALF + 1.2;

/** 判定「在人行道带上」的容差（米） */
const BAND_TOL = 1.5;

/** 节点 / 边避开碰撞体的探针半径（米） */
const CLEAR_R = 0.55;

const rng = makeRng(0x51de3a11);

/** 格坐标 → 桶键 */
const cellKey = (cx, cy) => cy * MAP_W + cx;

/** 道路格走向：0 东西带、1 南北带、2 路口、-1 非道路 / 桥面 */
function bandKind(cx, cy) {
  if (!isRoad(cx, cy)) return -1;
  if (G.map.cells[cy * MAP_W + cx] === CELL_BRIDGE) return -1;
  const h = isRoad(cx - 1, cy) || isRoad(cx + 1, cy);
  const v = isRoad(cx, cy - 1) || isRoad(cx, cy + 1);
  if (h && v) return 2;
  if (h) return 0;
  if (v) return 1;
  return -1;
}

/** 圆是否与碰撞体重叠（用于裁掉被楼体压住的人行道节点 / 边） */
function blockedAt(x, z, r = CLEAR_R) {
  if (!G.colliders) return false;
  const list = G.colliders.query(x, z, r);
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const nx = Math.max(b.x - b.hw, Math.min(x, b.x + b.hw));
    const nz = Math.max(b.z - b.hd, Math.min(z, b.z + b.hd));
    const dx = x - nx, dz = z - nz;
    if (dx * dx + dz * dz < r * r) return true;
  }
  return false;
}

/** 边中段是否穿楼（两端点已单独校验，中段按长度取 3~5 个采样） */
function segmentBlocked(a, b) {
  const dx = b.x - a.x, dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  const n = len > 20 ? 5 : 3;
  for (let i = 1; i <= n; i++) {
    const t = i / (n + 1);
    if (blockedAt(a.x + dx * t, a.z + dz * t)) return true;
  }
  return false;
}

/* ============================================================
   构建
   ============================================================ */

function build() {
  const nodes = [];
  const grid = new Map();       // 格键 → 该格内的节点数组（供最近邻查询）
  const cells = new Map();      // 格键 → 该格的节点索引（供连边）
  const stats = { nodes: 0, edges: 0, crossings: 0, blocked: 0, cells: 0, resnaps: 0 };

  const newCell = (cx, cy, kind) => {
    const rec = { cx, cy, kind, hN: null, hS: null, vW: null, vE: null, corners: null };
    cells.set(cellKey(cx, cy), rec);
    stats.cells++;
    return rec;
  };

  const addNode = (rec, x, z, attrs) => {
    const blocked = blockedAt(x, z);
    const n = {
      id: nodes.length,
      x, z,
      cx: rec.cx, cy: rec.cy,
      blocked,
      links: [],
      ...attrs,
    };
    nodes.push(n);
    if (!blocked) {
      const k = cellKey(rec.cx, rec.cy);
      let g = grid.get(k);
      if (!g) { g = []; grid.set(k, g); }
      g.push(n);
      stats.nodes++;
    } else {
      stats.blocked++;
    }
    return n;
  };

  /* ---- 第一遍：按格放节点 ---- */
  for (let cy = 0; cy < MAP_H; cy++) {
    for (let cx = 0; cx < MAP_W; cx++) {
      const kind = bandKind(cx, cy);
      if (kind < 0) continue;
      const rec = newCell(cx, cy, kind);
      const ctr = cellToWorld(cx, cy);
      if (kind === 0) {
        // 东西向直线：z = 路心 ± BAND
        rec.hS = addNode(rec, ctr.x, ctr.z + BAND, { dir: 'h', side: 1, ox: 0, oz: 1 });
        rec.hN = addNode(rec, ctr.x, ctr.z - BAND, { dir: 'h', side: -1, ox: 0, oz: -1 });
      } else if (kind === 1) {
        // 南北向直线：x = 路心 ± BAND
        rec.vW = addNode(rec, ctr.x - BAND, ctr.z, { dir: 'v', side: -1, ox: -1, oz: 0 });
        rec.vE = addNode(rec, ctr.x + BAND, ctr.z, { dir: 'v', side: 1, ox: 1, oz: 0 });
      } else {
        // 路口：只放转角块节点（路口中部是十字沥青，不站人）。
        // city.js 在路口无条件铺四块转角铺装；只要该象限至少有一条相邻的路，
        // 这块转角就接得上图，否则建成孤立点没有意义。
        rec.corners = new Map();
        for (const sx of [-1, 1]) {
          for (const sz of [-1, 1]) {
            if (!isRoad(cx + sx, cy) && !isRoad(cx, cy + sz)) continue;
            const n = addNode(rec, ctr.x + sx * BAND, ctr.z + sz * BAND, {
              dir: 'c', sx, sz,
              ox: sx, oz: sz,
            });
            rec.corners.set(`${sx},${sz}`, n);
          }
        }
      }
    }
  }

  /* ---- 第二遍：连边 ---- */
  const addEdge = (a, b, cross) => {
    if (!a || !b || a === b || a.blocked || b.blocked) return false;
    for (let i = 0; i < a.links.length; i++) if (a.links[i].n === b) return false;
    if (segmentBlocked(a, b)) return false;
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    a.links.push({ n: b, cross: !!cross, len });
    b.links.push({ n: a, cross: !!cross, len });
    stats.edges++;
    if (cross) stats.crossings++;
    return true;
  };

  const cellAt = (cx, cy) => cells.get(cellKey(cx, cy)) || null;

  for (const rec of cells.values()) {
    const { cx, cy, kind } = rec;

    if (kind === 0) {
      // 东西向直线：带上节点沿 x 与邻格相连
      for (const [mine, side] of [[rec.hN, -1], [rec.hS, 1]]) {
        if (!mine || mine.blocked) continue;
        for (const dir of [-1, 1]) {
          const nb = cellAt(cx + dir, cy);
          if (!nb) continue;
          if (nb.kind === 0) {
            addEdge(mine, side > 0 ? nb.hS : nb.hN, false);
          } else if (nb.kind === 2) {
            // 进路口：接到同侧转角块（转角 sx 朝向来路）
            addEdge(mine, nb.corners?.get(`${-dir},${side}`), false);
          }
        }
      }
    } else if (kind === 1) {
      for (const [mine, side] of [[rec.vW, -1], [rec.vE, 1]]) {
        if (!mine || mine.blocked) continue;
        for (const dir of [-1, 1]) {
          const nb = cellAt(cx, cy + dir);
          if (!nb) continue;
          if (nb.kind === 1) {
            addEdge(mine, side > 0 ? nb.vE : nb.vW, false);
          } else if (nb.kind === 2) {
            addEdge(mine, nb.corners?.get(`${side},${-dir}`), false);
          }
        }
      }
    } else if (kind === 2 && rec.corners) {
      // 臂：转角块沿两个方向接到邻格
      for (const [key, corner] of rec.corners) {
        if (!corner || corner.blocked) continue;
        const sx = corner.sx, sz = corner.sz;
        const nbH = cellAt(cx + sx, cy);
        if (nbH) {
          if (nbH.kind === 0) addEdge(corner, sz > 0 ? nbH.hS : nbH.hN, false);
          else if (nbH.kind === 2) addEdge(corner, nbH.corners?.get(`${-sx},${sz}`), false);
        }
        const nbV = cellAt(cx, cy + sz);
        if (nbV) {
          if (nbV.kind === 1) addEdge(corner, sx > 0 ? nbV.vE : nbV.vW, false);
          else if (nbV.kind === 2) addEdge(corner, nbV.corners?.get(`${sx},${-sz}`), false);
        }
      }
      // 过街边：只出现在路口，连接同一条路的两侧（沿路方向走 14.4 米）
      const NW = rec.corners.get('-1,-1'), NE = rec.corners.get('1,-1');
      const SW = rec.corners.get('-1,1'), SE = rec.corners.get('1,1');
      addEdge(NW, SW, true);   // 西侧横穿东西向车道
      addEdge(NE, SE, true);   // 东侧
      addEdge(NW, NE, true);   // 北侧横穿南北向车道
      addEdge(SW, SE, true);   // 南侧
    }
  }

  // 清掉没有任何连边的孤立节点：它们只会让最近邻查询把行人丢到死点
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.blocked || n.links.length > 0) continue;
    n.blocked = true;
    stats.nodes--;
    stats.blocked++;
  }
  // 重建最近邻索引（去掉孤立节点）
  grid.clear();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.blocked) continue;
    const k = cellKey(n.cx, n.cy);
    let g = grid.get(k);
    if (!g) { g = []; grid.set(k, g); }
    g.push(n);
  }

  return {
    nodes,
    grid,
    cells,
    band: BAND,
    tol: BAND_TOL,
    stats,
  };
}

/** 取共享图；第一次使用时构建并缓存到 G.sidewalks */
export function getSidewalks() {
  if (!G.map) return null;
  const s = G.sidewalks;
  if (s && s.map === G.map) return s;
  const g = build();
  g.map = G.map;
  G.sidewalks = g;
  return g;
}

/* ============================================================
   查询
   ============================================================ */

/**
 * 离 (x,z) 最近的可站立人行道节点。
 * @returns {{x:number,z:number,node:object,side:string,dist:number}|null}
 */
export function nearestSidewalkPoint(x, z, maxCells = 3) {
  const g = getSidewalks();
  if (!g) return null;
  const c = worldToCell(x, z);
  let best = null;
  let bestD2 = Infinity;
  for (let r = 0; r <= maxCells; r++) {
    const i0 = c.cx - r, i1 = c.cx + r;
    const j0 = c.cy - r, j1 = c.cy + r;
    for (let cy = j0; cy <= j1; cy++) {
      for (let cx = i0; cx <= i1; cx++) {
        // 只扫这一圈的外壳
        if (r > 0 && cx > i0 && cx < i1 && cy > j0 && cy < j1) continue;
        const arr = g.grid.get(cellKey(cx, cy));
        if (!arr) continue;
        for (let k = 0; k < arr.length; k++) {
          const n = arr[k];
          const d2 = (n.x - x) * (n.x - x) + (n.z - z) * (n.z - z);
          if (d2 < bestD2) { bestD2 = d2; best = n; }
        }
      }
    }
    // 邻格的节点可能比本格更近（格边界），所以至少扫完 3 圈再收敛
    if (best && r >= 2) break;
  }
  if (!best) return null;
  return {
    x: best.x,
    z: best.z,
    node: best,
    side: sideName(best),
    dist: Math.sqrt(bestD2),
  };
}

function sideName(n) {
  if (n.dir === 'h') return n.side < 0 ? 'n' : 's';
  if (n.dir === 'v') return n.side < 0 ? 'w' : 'e';
  return `${n.sz < 0 ? 'n' : 's'}${n.sx < 0 ? 'w' : 'e'}`;
}

/** 点到所在格人行道带的横向距离（米）；非道路 / 桥面返回 Infinity */
export function bandDistance(x, z) {
  const g = getSidewalks();
  if (!g) return Infinity;
  const c = worldToCell(x, z);
  const rec = g.cells.get(cellKey(c.cx, c.cy));
  if (!rec) return Infinity;
  const ctr = cellToWorld(c.cx, c.cy);
  const dx = Math.abs(x - ctr.x), dz = Math.abs(z - ctr.z);
  let d = Infinity;
  if (rec.kind === 0 || rec.kind === 2) d = Math.min(d, Math.abs(dz - BAND));
  if (rec.kind === 1 || rec.kind === 2) d = Math.min(d, Math.abs(dx - BAND));
  return d;
}

/** 该世界点是否落在人行道带 1.5 米内 */
export function isSidewalkPoint(x, z) {
  return bandDistance(x, z) <= BAND_TOL;
}

/**
 * 该点是否在路口的过街走廊里（路口格内、十字横带范围内）。
 * @returns {{x:number,z:number,cx:number,cy:number}|null}
 */
export function crossingAt(x, z) {
  const g = getSidewalks();
  if (!g) return null;
  const c = worldToCell(x, z);
  const rec = g.cells.get(cellKey(c.cx, c.cy));
  if (!rec || rec.kind !== 2) return null;
  const ctr = cellToWorld(c.cx, c.cy);
  // 转角节点在 ±7.2 米；行人会在距转角 0.9 米处就进入过街状态
  const reach = BAND + 1.6;
  if (Math.abs(x - ctr.x) > reach) return null;
  if (Math.abs(z - ctr.z) > reach) return null;
  return { x, z, cx: c.cx, cy: c.cy };
}

/**
 * 从 fromNode 出发随机规划 2~5 条边（优先直行、尽量不过街）。
 * @param {object} fromNode 图节点（ped.node）
 * @param {{allowCross?:boolean,steps?:number,away?:{x:number,z:number}}} opts
 *   away：给恐慌逃跑用，方向越远离威胁点权重越高
 * @returns {object[]} 途经节点（不含 fromNode）
 */
export function walkTarget(fromNode, opts = {}) {
  const g = getSidewalks();
  if (!g || !fromNode || fromNode.blocked) return [];
  const allowCross = opts.allowCross !== false;
  const steps = opts.steps ?? (2 + Math.floor(rng() * 4));   // 2..5
  const away = opts.away || null;
  let awayX = 0, awayZ = 0;
  if (away) {
    const dx = fromNode.x - away.x, dz = fromNode.z - away.z;
    const d = Math.hypot(dx, dz);
    if (d > 0.01) { awayX = dx / d; awayZ = dz / d; }
  }

  const path = [];
  const seen = new Set([fromNode]);
  let cur = fromNode;
  let prev = null;
  let pdx = 0, pdz = 0;

  for (let s = 0; s < steps; s++) {
    const links = cur.links;
    if (!links.length) break;
    let total = 0;
    const weights = [];
    for (let i = 0; i < links.length; i++) {
      const l = links[i];
      const n = l.n;
      if (n === prev || seen.has(n)) { weights.push(0); continue; }
      if (l.cross && !allowCross) { weights.push(0); continue; }
      const dx = n.x - cur.x, dz = n.z - cur.z;
      const d = l.len || Math.hypot(dx, dz) || 1;
      const ux = dx / d, uz = dz / d;
      let w = 0.30 + rng() * 0.9;
      if (pdx || pdz) {
        const dot = ux * pdx + uz * pdz;
        if (dot > 0.9) w += 2.0;         // 直行优先
        else if (dot < -0.9) w *= 0.35;
      }
      if (l.cross) w *= 0.45;            // 过街是少数派
      if (awayX || awayZ) w += 1.8 * Math.max(0, ux * awayX + uz * awayZ);
      weights.push(w);
      total += w;
    }
    if (total <= 0) break;
    let r = rng() * total;
    let pickIdx = -1;
    for (let i = 0; i < links.length; i++) {
      if (weights[i] <= 0) continue;
      r -= weights[i];
      if (r <= 0) { pickIdx = i; break; }
    }
    if (pickIdx < 0) {
      for (let i = links.length - 1; i >= 0; i--) if (weights[i] > 0) { pickIdx = i; break; }
    }
    if (pickIdx < 0) break;
    const link = links[pickIdx];
    const n = link.n;
    const dx = n.x - cur.x, dz = n.z - cur.z;
    const d = link.len || Math.hypot(dx, dz) || 1;
    pdx = dx / d; pdz = dz / d;
    path.push({ n, cross: !!link.cross });
    seen.add(n);
    prev = cur;
    cur = n;
  }
  return path;
}

/** 调试 / 自检用：图规模 */
export function sidewalkStats() {
  const g = getSidewalks();
  return g ? { ...g.stats } : null;
}
