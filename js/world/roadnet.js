/* ============================================================
   roadnet.js — 路网图（节点 / 路段 / 车道 / 寻路 / 信号灯）
   节点 = 路口、拐角或断头（拓扑上的「非直行点」）；
   路段 = 相邻节点之间的整段直路；
   车道 = 路段的一侧，带横向偏移与行进方向，交通车只认车道。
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

/**
 * 构建路网。
 * 节点取「非直行」的道路格：路口（3/4 度）、拐角、断头（1 度）。
 * 这样每条路段都是一段直路，且覆盖全部道路格 —— 不再有车辆开在图上不存在的路上。
 * @param {{road: Uint8Array, cells: Uint8Array}} map buildMap() 的结果
 */
export function buildRoadNetwork(map) {
  const road = map.road;
  const roadAt = (cx, cy) => (
    cx >= 0 && cy >= 0 && cx < MAP_W && cy < MAP_H && road[cy * MAP_W + cx] === 1
  );

  /* ---------- 节点：非直行的道路格 ---------- */
  const nodeAt = new Int32Array(MAP_W * MAP_H).fill(-1);
  const nodes = [];
  for (let cy = 0; cy < MAP_H; cy++) {
    for (let cx = 0; cx < MAP_W; cx++) {
      if (!roadAt(cx, cy)) continue;
      const w = roadAt(cx - 1, cy), e = roadAt(cx + 1, cy);
      const n = roadAt(cx, cy - 1), s = roadAt(cx, cy + 1);
      const deg = (w ? 1 : 0) + (e ? 1 : 0) + (n ? 1 : 0) + (s ? 1 : 0);
      // 直行格（恰好东西通或南北通）不是节点，路段会穿过它
      const straight = deg === 2 && ((w && e && !n && !s) || (n && s && !w && !e));
      if (straight || deg === 0) continue;
      const i = nodes.length;
      nodeAt[cy * MAP_W + cx] = i;
      nodes.push({
        id: i,
        cx, cy,
        x: (cx + 0.5) * CELL - (MAP_W * CELL) / 2,
        z: (cy + 0.5) * CELL - (MAP_H * CELL) / 2,
        deg,
        signal: { cycle: CYCLE_S, green: GREEN_S, offset: (cx * 3.7 + cy * 1.9) % CYCLE_S },
      });
    }
  }

  /* ---------- 路段：沿四个方向走到下一个节点；正向只生成一次 ---------- */
  const segments = [];
  const adj = nodes.map(() => []);
  const DIRS = [
    { dx: 1, dy: 0, axis: 'x', sign: 1 },
    { dx: 0, dy: 1, axis: 'z', sign: 1 },
    { dx: -1, dy: 0, axis: 'x', sign: -1 },
    { dx: 0, dy: -1, axis: 'z', sign: -1 },
  ];

  // 同一对节点之间只会有一条直路段（正交网格上不可能有第二条平行直线），
  // 所以用「小 id → 大 id」的集合去重：四个方向都要走，才能覆盖断头与 T 口。
  const segSeen = new Set();

  for (let n = 0; n < nodes.length; n++) {
    const node = nodes[n];
    for (const d of DIRS) {
      let cx = node.cx, cy = node.cy;
      let steps = 0;
      while (true) {
        cx += d.dx; cy += d.dy;
        if (!roadAt(cx, cy)) break;
        steps++;
        const to = nodeAt[cy * MAP_W + cx];
        if (to >= 0 && to !== n) {
          const key = n < to ? n * nodes.length + to : to * nodes.length + n;
          if (segSeen.has(key)) break;
          segSeen.add(key);
          const seg = {
            id: segments.length,
            axis: d.axis,
            from: n,
            to,
            length: steps * CELL,
            dirSign: d.sign,
            laneOffset: LANE_OFFSET,
            cx0: node.cx, cz0: node.cy,
            cx1: cx, cz1: cy,
            /* 车道：从 from 开向 to 时靠右（-90°）偏移；反向另一侧 */
            lx: 0, lz: 0,
          };
          const a = nodes[n], b = nodes[to];
          const dx = b.x - a.x, dz = b.z - a.z;
          const len = Math.hypot(dx, dz) || 1;
          seg.lx = -dz / len;            // 行进方向的右向量
          seg.lz = dx / len;
          segments.push(seg);
          adj[n].push({ seg, dir: 1 });
          adj[to].push({ seg, dir: -1 });
          break;
        }
      }
    }
  }

  /* ---------- 车道：每条路段两个方向，各自靠右 ---------- */
  // lane = { seg, dir, ax, az, bx, bz, angle, length }
  // 起点/终点都是「路口内的减速位置」，所以车道两端各回退半个路口。
  const lanes = [];
  for (const seg of segments) {
    for (const dir of [1, -1]) {
      const a = nodes[dir > 0 ? seg.from : seg.to];
      const b = nodes[dir > 0 ? seg.to : seg.from];
      const ox = seg.lx * LANE_OFFSET * dir;
      const oz = seg.lz * LANE_OFFSET * dir;
      lanes.push({
        id: lanes.length,
        seg, dir,
        ax: a.x + ox, az: a.z + oz,
        bx: b.x + ox, bz: b.z + oz,
        angle: Math.atan2(b.z - a.z, b.x - a.x),
        length: seg.length,
        from: dir > 0 ? seg.from : seg.to,
        to: dir > 0 ? seg.to : seg.from,
      });
    }
  }

  /* ---------- 车道邻接：从这条车道开进路口后，能接下哪些车道 ---------- */
  const laneNext = lanes.map(() => []);
  {
    const byFromNode = new Map();          // 节点 id → 从该节点出发的车道
    for (const lane of lanes) {
      let list = byFromNode.get(lane.from);
      if (!list) { list = []; byFromNode.set(lane.from, list); }
      list.push(lane);
    }
    for (const lane of lanes) {
      const outs = byFromNode.get(lane.to) || [];
      for (const out of outs) {
        // 不立刻掉头：同一条路段反方向不算
        if (out.seg === lane.seg) continue;
        laneNext[lane.id].push(out);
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
   * 最近的车道：给「生成 / 卡住自救 / 上车道」用。
   * 返回 { lane, t }，t 是车在车道上的投影参数 —— 由调用方决定从哪一段开始开。
   */
  function nearestLane(x, z) {
    let best = null, bestD = Infinity, bestT = 0;
    for (const lane of lanes) {
      const dx = lane.bx - lane.ax, dz = lane.bz - lane.az;
      const l2 = dx * dx + dz * dz;
      if (l2 < 1e-6) continue;
      let t = ((x - lane.ax) * dx + (z - lane.az) * dz) / l2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = lane.ax + dx * t, pz = lane.az + dz * t;
      const d = (x - px) ** 2 + (z - pz) ** 2;
      if (d < bestD) { bestD = d; best = lane; bestT = t; }
    }
    return best ? { lane: best, t: bestT, dist: Math.sqrt(bestD) } : null;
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

  /**
   * 从某个节点出发、随机走 3–6 段的一条路线（交通车的目的地）。
   * 返回 [{seg, dir}]；找不到就返回 null。
   */
  function randomTrip(fromNode, rngFn, minSeg = 3, maxSeg = 6) {
    const start = fromNode && typeof fromNode === 'object' ? fromNode.id : fromNode;
    if (start == null || start < 0 || start >= nodes.length) return null;
    const want = minSeg + Math.floor(rngFn() * (maxSeg - minSeg + 1));
    const out = [];
    let cur = start;
    for (let k = 0; k < want; k++) {
      const options = adj[cur];
      if (!options || !options.length) break;
      // 不立刻掉头（最后一步除外，否则断头路会卡死）
      const viable = options.length > 1 && out.length
        ? options.filter((o) => (o.dir > 0 ? o.seg.to : o.seg.from) !== (out[out.length - 1].dir > 0
          ? out[out.length - 1].seg.from : out[out.length - 1].seg.to))
        : options;
      const pickFrom = viable.length ? viable : options;
      const edge = pickFrom[Math.floor(rngFn() * pickFrom.length) % pickFrom.length];
      out.push(edge);
      cur = edge.dir > 0 ? edge.seg.to : edge.seg.from;
    }
    return out.length >= 2 ? out : null;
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

  /* ---------- 车道查询：扁平 Float32Array，无逐帧分配 ---------- */
  // 车道中线端点烘进一个 Float32Array（每条车道 5 个数：ax, az, bx, bz, angle）。
  // laneDistance() 只读它，返回距离；laneFor() 额外写回模块级结果对象。
  const LANE_STRIDE = 5;
  const laneData = new Float32Array(lanes.length * LANE_STRIDE);
  for (let i = 0; i < lanes.length; i++) {
    const l = lanes[i];
    const o = i * LANE_STRIDE;
    laneData[o] = l.ax; laneData[o + 1] = l.az;
    laneData[o + 2] = l.bx; laneData[o + 3] = l.bz;
    laneData[o + 4] = l.angle;
  }

  /** 点到最近车道中线的距离（米）。热路径专用：零分配。 */
  function laneDistance(x, z) {
    let best = Infinity;
    for (let o = 0; o < laneData.length; o += LANE_STRIDE) {
      const ax = laneData[o], az = laneData[o + 1];
      const dx = laneData[o + 2] - ax, dz = laneData[o + 3] - az;
      const l2 = dx * dx + dz * dz;
      let t = l2 > 1e-9 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = x - (ax + dx * t), pz = z - (az + dz * t);
      const d = px * px + pz * pz;
      if (d < best) best = d;
    }
    return best === Infinity ? Infinity : Math.sqrt(best);
  }

  // laneFor() 的复用结果（避免每帧为采样分配对象）
  const laneHit = { lane: null, t: 0, dist: Infinity, x: 0, z: 0 };
  /** 最近车道 + 投影参数；结果对象复用，调用方用完即可丢弃。 */
  function laneFor(x, z) {
    let best = Infinity, bi = -1, bt = 0;
    for (let i = 0, o = 0; o < laneData.length; i++, o += LANE_STRIDE) {
      const ax = laneData[o], az = laneData[o + 1];
      const dx = laneData[o + 2] - ax, dz = laneData[o + 3] - az;
      const l2 = dx * dx + dz * dz;
      let t = l2 > 1e-9 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = x - (ax + dx * t), pz = z - (az + dz * t);
      const d = px * px + pz * pz;
      if (d < best) { best = d; bi = i; bt = t; }
    }
    if (bi < 0) { laneHit.lane = null; laneHit.dist = Infinity; return laneHit; }
    const lane = lanes[bi];
    const o = bi * LANE_STRIDE;
    laneHit.lane = lane;
    laneHit.t = bt;
    laneHit.dist = Math.sqrt(best);
    laneHit.x = laneData[o] + (laneData[o + 2] - laneData[o]) * bt;
    laneHit.z = laneData[o + 1] + (laneData[o + 3] - laneData[o + 1]) * bt;
    return laneHit;
  }

  return {
    nodes, segments, lanes, laneNext, adj,
    nearestNode, nearestLane, laneFor, laneDistance,
    route, randomTrip, randomLane, isGreen,
    halfW, halfH,
  };
}
