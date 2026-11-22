/* ============================================================
   roadnet.js — 路网图（节点 / 路段 / 寻路 / 信号灯）
   节点 = 双向都有路的十字路口格；路段 = 相邻节点之间的一整段直路。
   交通 AI 与任务寻路都从这里取路，不再各自摸索网格。
   ============================================================ */

import { MAP_W, MAP_H, CELL } from '../mapdata.js';
import { LANE_OFFSET } from './streets.js';

/** 单个路口的红绿灯周期（秒）与绿灯时长 */
const CYCLE_S = 14;
const GREEN_S = 6;
/** 寻路最多返回的路段数 */
const MAX_ROUTE_SEGMENTS = 24;
/** 最近节点空间哈希的格子边长（米） */
const HASH_CELL = 60;

/** 路口格是否「两轴都有路」 */
function isCrossroad(road, cx, cy) {
  if (!road[cy * MAP_W + cx]) return false;
  const ns = (cy > 0 && road[(cy - 1) * MAP_W + cx]) || (cy < MAP_H - 1 && road[(cy + 1) * MAP_W + cx]);
  const ew = (cx > 0 && road[cy * MAP_W + cx - 1]) || (cx < MAP_W - 1 && road[cy * MAP_W + cx + 1]);
  return !!ns && !!ew;
}

/**
 * 构建路网。
 * @param {{road: Uint8Array, cells: Uint8Array}} map buildMap() 的结果
 */
export function buildRoadNetwork(map) {
  const road = map.road;

  /* ---------- 节点 ---------- */
  const nodeAt = new Int32Array(MAP_W * MAP_H).fill(-1);
  const nodes = [];
  for (let cy = 0; cy < MAP_H; cy++) {
    for (let cx = 0; cx < MAP_W; cx++) {
      if (!isCrossroad(road, cx, cy)) continue;
      const i = nodes.length;
      nodeAt[cy * MAP_W + cx] = i;
      nodes.push({
        id: i,
        cx, cy,
        x: (cx + 0.5) * CELL - (MAP_W * CELL) / 2,
        z: (cy + 0.5) * CELL - (MAP_H * CELL) / 2,
        signal: { cycle: CYCLE_S, green: GREEN_S, offset: (cx * 3.7) % CYCLE_S },
      });
    }
  }

  /* ---------- 路段 ---------- */
  // 沿每个节点向四个方向走，遇到下一个节点就成段；每段只生成一次（正向）
  const segments = [];
  const adj = nodes.map(() => []);
  const DIRS = [
    { dx: 1, dy: 0, axis: 'x', sign: 1 },
    { dx: -1, dy: 0, axis: 'x', sign: -1 },
    { dx: 0, dy: 1, axis: 'z', sign: 1 },
    { dx: 0, dy: -1, axis: 'z', sign: -1 },
  ];

  for (let n = 0; n < nodes.length; n++) {
    const node = nodes[n];
    for (const d of DIRS) {
      // 只朝正方向生成，避免重复
      if (d.dx < 0 || d.dy < 0) continue;
      let cx = node.cx, cy = node.cy;
      let steps = 0;
      while (true) {
        cx += d.dx; cy += d.dy;
        if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) break;
        if (!road[cy * MAP_W + cx]) break;
        steps++;
        const to = nodeAt[cy * MAP_W + cx];
        if (to >= 0 && to !== n) {
          const length = steps * CELL;
          const seg = {
            id: segments.length,
            axis: d.axis,
            from: n,
            to,
            length,
            dirSign: d.sign,
            laneOffset: LANE_OFFSET,
            cx0: node.cx, cz0: node.cy,
            cx1: cx, cz1: cy,
          };
          segments.push(seg);
          adj[n].push({ seg, dir: 1 });
          adj[to].push({ seg, dir: -1 });
          break;
        }
      }
    }
  }

  /* ---------- 最近节点：60 m 空间哈希 ---------- */
  const hash = new Map();
  const hkey = (i, j) => (i + 4096) * 8192 + (j + 4096);
  for (const node of nodes) {
    const i = Math.floor(node.x / HASH_CELL);
    const j = Math.floor(node.z / HASH_CELL);
    const k = hkey(i, j);
    let bucket = hash.get(k);
    if (!bucket) { bucket = []; hash.set(k, bucket); }
    bucket.push(node);
  }

  const halfW = (MAP_W * CELL) / 2;
  const halfH = (MAP_H * CELL) / 2;

  /** 找到离 (x,z) 最近的节点；r 为搜索半径（米） */
  function nearestNode(x, z, r = HASH_CELL * 2) {
    if (!nodes.length) return null;
    const i0 = Math.floor((x - r) / HASH_CELL);
    const i1 = Math.floor((x + r) / HASH_CELL);
    const j0 = Math.floor((z - r) / HASH_CELL);
    const j1 = Math.floor((z + r) / HASH_CELL);
    let best = null, bestD = Infinity;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const bucket = hash.get(hkey(i, j));
        if (!bucket) continue;
        for (const node of bucket) {
          const d = (node.x - x) ** 2 + (node.z - z) ** 2;
          if (d < bestD) { bestD = d; best = node; }
        }
      }
    }
    if (!best) {
      // 半径内没有：退化为全量扫描（很少发生）
      for (const node of nodes) {
        const d = (node.x - x) ** 2 + (node.z - z) ** 2;
        if (d < bestD) { bestD = d; best = node; }
      }
    }
    return best;
  }

  /**
   * BFS 寻路：返回 [{seg, dir}]。
   * 最多 MAX_ROUTE_SEGMENTS 段；更长的路返回 null（调用方直接沿方向开）。
   */
  function route(fromNode, toNode) {
    const fromId = fromNode && typeof fromNode === 'object' ? fromNode.id : fromNode;
    const toId = toNode && typeof toNode === 'object' ? toNode.id : toNode;
    if (fromId == null || toId == null || fromId < 0 || toId < 0) return null;
    if (fromId === toId) return [];
    if (fromId >= nodes.length || toId >= nodes.length) return null;
    const prev = new Int32Array(nodes.length).fill(-1);
    const prevSeg = new Array(nodes.length).fill(null);
    const depth = new Int32Array(nodes.length).fill(-1);
    const queue = [fromId];
    prev[fromId] = fromId;
    depth[fromId] = 0;

    for (let qi = 0; qi < queue.length; qi++) {
      const n = queue[qi];
      if (depth[n] >= MAX_ROUTE_SEGMENTS) continue;
      for (const { seg, dir } of adj[n]) {
        const next = dir > 0 ? seg.to : seg.from;
        if (prev[next] !== -1) continue;
        prev[next] = n;
        prevSeg[next] = { seg, dir };
        depth[next] = depth[n] + 1;
        if (next === toId) {
          const out = [];
          for (let c = toId; c !== fromId; c = prev[c]) out.push(prevSeg[c]);
          out.reverse();
          return out;
        }
        queue.push(next);
      }
    }
    return null;
  }

  /** 随机取一条路段的某个方向（交通车生成用） */
  function randomLane(rngFn) {
    if (!segments.length) return null;
    const seg = segments[Math.floor(rngFn() * segments.length) % segments.length];
    return { seg, dir: rngFn() < 0.5 ? 1 : -1 };
  }

  /** 该节点在该轴向上此刻是否绿灯 */
  function isGreen(node, axis, t) {
    if (!node) return true;
    const phase = axis === 'x' ? 0 : node.signal.cycle / 2;
    const local = (t + node.signal.offset + phase) % node.signal.cycle;
    return local < node.signal.green;
  }

  return { nodes, segments, adj, nearestNode, route, randomLane, isGreen, halfW, halfH };
}
