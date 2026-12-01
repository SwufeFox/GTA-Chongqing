/* ============================================================
   roadnet.js — 真实路网图（OSM 节点 / 路段 / 车道 / 寻路 / 信号灯）
   ------------------------------------------------------------
   节点 = OSM 道路交点、断头或环线接点；
   路段 = 两个节点之间沿真实道路中线的折线；
   车道 = 路段的一侧（靠右行驶），带横向偏移与行进方向。
   路网来自 map.roads 的矢量中心线，不再从 30 m 栅格反推。
   ============================================================ */

import { MAP_W, MAP_H, CELL, WORLD_MIN_X, WORLD_MIN_Z } from '../mapdata.js';
import { LANE_OFFSET } from './streets.js';

const CYCLE_S = 14;
const GREEN_S = 6;
const MAX_ROUTE_SEGMENTS = 32;
const HASH_CELL = 60;

const DRIVABLE = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street', 'service', 'road',
]);

function hashKey(i, j) {
  return `${i},${j}`;
}

function tangent(points, index) {
  const a = points[Math.max(0, index - 1)];
  const b = points[Math.min(points.length - 1, index + 1)];
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz) || 1;
  return { x: dx / len, z: dz / len, angle: Math.atan2(dz, dx) };
}

function offsetPolyline(points, offset) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const t = tangent(points, i);
    const nx = -t.z, nz = t.x;
    out.push([points[i][0] + nx * offset, points[i][1] + nz * offset]);
  }
  return out;
}

function cumulative(points) {
  const cum = new Float32Array(points.length);
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    cum[i] = total;
  }
  return { cum, length: total };
}

function flatten(points) {
  const arr = new Float32Array(points.length * 2);
  for (let i = 0; i < points.length; i++) {
    arr[i * 2] = points[i][0];
    arr[i * 2 + 1] = points[i][1];
  }
  return arr;
}

/** 三次贝塞尔连接段：进口车道终点 → 出口车道起点，两端切线连续。 */
function buildLinkPath(link) {
  const gap = Math.hypot(link.bx - link.ax, link.bz - link.az);
  const d = Math.max(4, Math.min(18, gap * 0.55));
  const p0 = [link.ax, link.az];
  const p1 = [link.ax + Math.cos(link.inAngle) * d, link.az + Math.sin(link.inAngle) * d];
  const p3 = [link.bx, link.bz];
  const p2 = [link.bx - Math.cos(link.outAngle) * d, link.bz - Math.sin(link.outAngle) * d];
  const steps = Math.max(2, Math.min(10, Math.ceil(gap / 2.5)));
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, u = 1 - t;
    pts.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  const { cum, length } = cumulative(pts);
  link.pts = flatten(pts);
  link.cum = cum;
  link.length = length;
  link.angle = Math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]);
  let turn = Math.abs(Math.atan2(Math.sin(link.outAngle - link.inAngle), Math.cos(link.outAngle - link.inAngle)));
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const ax = b[0] - a[0], az = b[1] - a[1], bx = c[0] - b[0], bz = c[1] - b[1];
    turn = Math.max(turn, Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz)));
  }
  if (turn > 0.15) link.radius = Math.max(2.5, Math.min(12, length / turn));
  return link;
}

/**
 * 构建路网。
 * @param {{roads: Array}} map mapdata.buildMap() 的结果
 */
export function buildRoadNetwork(map) {
  const roads = (map && Array.isArray(map.roads) ? map.roads : [])
    .filter((road) => DRIVABLE.has(road.highway) && !road.tunnel)
    .filter((road) => Array.isArray(road.centerline) && road.centerline.length >= 2);

  const pointKey = (p) => `c${Math.round(p[0] * 10)},${Math.round(p[1] * 10)}`;
  const endpointLayers = new Map();
  // A bridge and its approach can change layer where both OSM ways end.
  // Interior crossings still keep their own layers.
  for (const road of roads) {
    const level = Number(road.layer) || 0;
    const points = road.centerline;
    for (const end of [points[0], points[points.length - 1]]) {
      const key = pointKey(end);
      const levels = endpointLayers.get(key);
      if (levels === undefined) endpointLayers.set(key, level);
      else if (levels instanceof Set) levels.add(level);
      else if (levels !== level) endpointLayers.set(key, new Set([levels, level]));
    }
  }

  /* ---------- 1. 统计每个 OSM 节点的使用次数 ---------- */
  const keyOf = (road, i) => {
    const key = pointKey(road.centerline[i]);
    const layer = Number(road.layer) || 0;
    const ends = endpointLayers.get(key);
    return ends instanceof Set && ends.has(layer) ? key : `${key}@${layer}`;
  };
  const usage = new Map();
  for (const road of roads) {
    for (let i = 0; i < road.centerline.length; i++) {
      const key = keyOf(road, i);
      usage.set(key, (usage.get(key) || 0) + 1);
    }
  }

  /* ---------- 2. 节点：交点 / 端点 / 环线接点 ---------- */
  const nodes = [];
  const nodeByKey = new Map();
  function nodeFor(road, i) {
    const key = keyOf(road, i);
    let node = nodeByKey.get(key);
    if (node) return node;
    const p = road.centerline[i];
    node = {
      id: nodes.length,
      key,
      x: p[0],
      z: p[1],
      cx: Math.floor((p[0] - WORLD_MIN_X) / CELL),
      cy: Math.floor((p[1] - WORLD_MIN_Z) / CELL),
      deg: 0,
      signal: { cycle: CYCLE_S, green: GREEN_S, offset: (nodes.length * 3.7) % CYCLE_S },
    };
    nodes.push(node);
    nodeByKey.set(key, node);
    return node;
  }

  /* ---------- 3. 路段：相邻节点之间的折线 ---------- */
  const segments = [];
  const adj = [];
  const edgeSeen = new Set();
  function addSegment(road, fromIndex, toIndex) {
    const points = road.centerline.slice(fromIndex, toIndex + 1);
    if (points.length < 2) return;
    const from = nodeFor(road, fromIndex);
    const to = nodeFor(road, toIndex);
    if (from === to && points.length < 3) return;
    const key = `${from.key}>${to.key}:${road.id}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    from.deg++;
    to.deg++;
    const { cum, length } = cumulative(points);
    if (length < 0.5) return;
    const seg = {
      id: segments.length,
      road,
      from: from.id,
      to: to.id,
      oneway: road.oneway === true,
      layer: road.layer || 0,
      pts: flatten(points),
      cum,
      length,
      axis: Math.abs(points[points.length - 1][0] - points[0][0])
        >= Math.abs(points[points.length - 1][1] - points[0][1]) ? 'x' : 'z',
      dirSign: 1,
    };
    segments.push(seg);
    adj[from.id] = adj[from.id] || [];
    adj[to.id] = adj[to.id] || [];
    adj[from.id].push({ seg, dir: 1 });
    adj[to.id].push({ seg, dir: -1 });
  }

  for (const road of roads) {
    let start = 0;
    for (let i = 1; i < road.centerline.length; i++) {
      const key = keyOf(road, i);
      const junction = i === road.centerline.length - 1 || (usage.get(key) || 0) > 1;
      if (!junction) continue;
      addSegment(road, start, i);
      start = i;
    }
  }

  /* ---------- 3b. 只保留最大连通路网：孤立服务路 / 封闭小区不参与寻路 ---------- */
  {
    const comp = new Int32Array(nodes.length).fill(-1);
    const sizes = [];
    const adjacency = nodes.map(() => []);
    for (const seg of segments) {
      adjacency[seg.from].push(seg);
      adjacency[seg.to].push(seg);
    }
    const queue = [];
    for (let n = 0; n < nodes.length; n++) {
      if (comp[n] >= 0) continue;
      const id = sizes.length;
      let count = 0;
      queue.length = 0;
      queue.push(n);
      comp[n] = id;
      for (let qi = 0; qi < queue.length; qi++) {
        const cur = queue[qi];
        count++;
        for (const seg of adjacency[cur]) {
          const next = seg.from === cur ? seg.to : seg.from;
          if (comp[next] < 0) { comp[next] = id; queue.push(next); }
        }
      }
      sizes.push(count);
    }
    if (sizes.length > 1) {
      let largest = 0;
      for (let i = 1; i < sizes.length; i++) if (sizes[i] > sizes[largest]) largest = i;
      const remap = new Int32Array(nodes.length).fill(-1);
      const kept = [];
      for (let n = 0; n < nodes.length; n++) {
        if (comp[n] !== largest) continue;
        remap[n] = kept.length;
        nodes[n].id = kept.length;
        kept.push(nodes[n]);
      }
      const keptSegments = segments.filter((seg) => comp[seg.from] === largest && comp[seg.to] === largest);
      for (let i = 0; i < keptSegments.length; i++) {
        const seg = keptSegments[i];
        seg.id = i;
        seg.from = remap[seg.from];
        seg.to = remap[seg.to];
      }
      nodes.length = 0;
      nodes.push(...kept);
      segments.length = 0;
      segments.push(...keptSegments);
      for (const node of nodes) node.deg = 0;
      for (const seg of segments) { nodes[seg.from].deg++; nodes[seg.to].deg++; }
    }
  }

  for (let i = 0; i < nodes.length; i++) adj[i] = [];
  for (const seg of segments) {
    adj[seg.from].push({ seg, dir: 1 });
    adj[seg.to].push({ seg, dir: -1 });
  }

  /* ---------- 4. 车道：每条路段按方向生成靠右偏移的折线 ---------- */
  const lanes = [];
  for (const seg of segments) {
    const base = [];
    for (let i = 0; i < seg.pts.length; i += 2) base.push([seg.pts[i], seg.pts[i + 1]]);
    const directions = seg.oneway ? [1] : [1, -1];
    let forward = null;
    for (const dir of directions) {
      const ordered = dir > 0 ? base : base.slice().reverse();
      const shifted = offsetPolyline(ordered, LANE_OFFSET);
      const { cum, length } = cumulative(shifted);
      const start = shifted[0], end = shifted[shifted.length - 1];
      const angle = tangent(shifted, 0).angle;
      const lane = {
        id: lanes.length,
        seg,
        dir,
        ax: start[0], az: start[1],
        bx: end[0], bz: end[1],
        angle,
        endAngle: tangent(shifted, shifted.length - 1).angle,
        length,
        pts: flatten(shifted),
        cum,
        from: dir > 0 ? seg.from : seg.to,
        to: dir > 0 ? seg.to : seg.from,
        spur: false,
        noTraffic: false,
        reverseId: forward?.id ?? null,
      };
      if (forward) forward.reverseId = lane.id;
      else forward = lane;
      lanes.push(lane);
    }
  }
  for (const lane of lanes) lane.spur = nodes[lane.to]?.deg <= 1;

  /* ---------- 5. 路口连接段 ---------- */
  const laneNext = lanes.map(() => []);
  const links = [];
  const incoming = new Map();
  const outgoing = new Map();
  for (const lane of lanes) {
    if (!incoming.has(lane.to)) incoming.set(lane.to, []);
    incoming.get(lane.to).push(lane);
    if (!outgoing.has(lane.from)) outgoing.set(lane.from, []);
    outgoing.get(lane.from).push(lane);
  }
  for (const [nodeId, ins] of incoming) {
    const outs = outgoing.get(nodeId) || [];
    const node = nodes[nodeId];
    for (const lane of ins) {
      for (const out of outs) {
        const uTurn = out.seg === lane.seg;
        if (uTurn && node.deg > 1) continue;
        const link = {
          id: lanes.length + links.length,
          isLink: true,
          seg: out.seg,
          dir: out.dir,
          ax: lane.bx, az: lane.bz,
          bx: out.ax, bz: out.az,
          inAngle: lane.endAngle,
          outAngle: out.angle,
          angle: lane.angle,
          from: lane.to,
          to: out.to,
          node,
          gap: Math.hypot(out.ax - lane.bx, out.az - lane.bz),
          uTurn,
          noTraffic: uTurn,
          next: out,
          reverseId: null,
          pts: null,
          cum: null,
          length: 0,
          radius: Infinity,
          road: out.seg.road,
        };
        buildLinkPath(link);
        links.push(link);
        laneNext[lane.id].push(link);
      }
    }
  }
  const allLanes = lanes.concat(links);

  /* ---------- 6. 车道空间哈希（60 m 桶，查询只扫邻近桶） ---------- */
  const laneHash = new Map();
  function addLaneSegment(lane, ax, az, bx, bz, t0, t1) {
    const cx0 = Math.floor(Math.min(ax, bx) / HASH_CELL);
    const cx1 = Math.floor(Math.max(ax, bx) / HASH_CELL);
    const cz0 = Math.floor(Math.min(az, bz) / HASH_CELL);
    const cz1 = Math.floor(Math.max(az, bz) / HASH_CELL);
    const dx = bx - ax, dz = bz - az;
    const item = { lane, ax, az, dx, dz, t0, t1, cx0, cz0,
      length: Math.hypot(dx, dz) || 1, lengthSquared: dx * dx + dz * dz };
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = hashKey(cx, cz);
        let bucket = laneHash.get(key);
        if (!bucket) laneHash.set(key, bucket = []);
        bucket.push(item);
      }
    }
  }
  for (const lane of allLanes) {
    const pts = lane.pts;
    const cum = lane.cum;
    for (let k = 0; k + 3 < pts.length; k += 2) {
      const t0 = lane.length > 1e-6 ? cum[k >> 1] / lane.length : 0;
      const t1 = lane.length > 1e-6 ? cum[(k >> 1) + 1] / lane.length : 1;
      addLaneSegment(lane, pts[k], pts[k + 1], pts[k + 2], pts[k + 3], t0, t1);
    }
  }

  /* ---------- 7. 查询 ---------- */
  function queryLaneSegments(x, z, radius, visit) {
    const r = Math.max(1, Math.ceil(radius / HASH_CELL));
    const cx = Math.floor(x / HASH_CELL), cz = Math.floor(z / HASH_CELL);
    const minX = cx - r, minZ = cz - r;
    for (let i = -r; i <= r; i++) {
      const bx = cx + i;
      for (let j = -r; j <= r; j++) {
        const bz = cz + j;
        const bucket = laneHash.get(hashKey(bx, bz));
        if (!bucket) continue;
        for (const item of bucket) {
          // 只处理线段与查询区域相交的第一个桶，保持查询顺序且无需 Set。
          if (bx !== Math.max(minX, item.cx0) || bz !== Math.max(minZ, item.cz0)) continue;
          visit(item);
        }
      }
    }
  }

  const segmentHit = { d2: 0, t: 0, px: 0, pz: 0 };
  function projectToSegment(item, x, z) {
    const { dx, dz, lengthSquared } = item;
    let t = lengthSquared > 1e-9 ? ((x - item.ax) * dx + (z - item.az) * dz) / lengthSquared : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = item.ax + dx * t, pz = item.az + dz * t;
    segmentHit.d2 = (x - px) ** 2 + (z - pz) ** 2;
    segmentHit.t = t;
    segmentHit.px = px;
    segmentHit.pz = pz;
    return segmentHit;
  }

  /** 点到最近车道中线的距离（米）。热路径专用：只扫邻近桶。 */
  function laneDistance(x, z) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return Infinity;
    let best = Infinity;
    let radius = 90;
    for (let pass = 0; pass < 2 && best === Infinity; pass++) {
      queryLaneSegments(x, z, radius, (item) => {
        const hit = projectToSegment(item, x, z);
        if (hit.d2 < best) best = hit.d2;
      });
      radius *= 4;
    }
    return best === Infinity ? Infinity : Math.sqrt(best);
  }

  const lanesSeen = new Set();
  function lanesWithin(x, z, radius, result) {
    result.length = 0;
    lanesSeen.clear();
    if (!Number.isFinite(x) || !Number.isFinite(z)) return result;
    const limit = radius * radius;
    queryLaneSegments(x, z, radius, (item) => {
      const { lane } = item;
      if (lane.isLink || lanesSeen.has(lane.id) || projectToSegment(item, x, z).d2 > limit) return;
      lanesSeen.add(lane.id);
      result.push(lane);
    });
    return result;
  }

  const projHit = { t: 0, off: 0, x: 0, z: 0, ux: 1, uz: 0 };
  function laneProject(lane, x, z) {
    if (!lane || typeof lane !== 'object') {
      projHit.t = 0; projHit.off = 0; projHit.x = 0; projHit.z = 0; projHit.ux = 1; projHit.uz = 0;
      return projHit;
    }
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      projHit.t = 0; projHit.off = 0;
      projHit.x = Number.isFinite(lane.ax) ? lane.ax : 0;
      projHit.z = Number.isFinite(lane.az) ? lane.az : 0;
      projHit.ux = 1; projHit.uz = 0;
      return projHit;
    }
    const pts = lane.pts;
    if (!pts) {
      const dx = lane.bx - lane.ax, dz = lane.bz - lane.az;
      const l2 = dx * dx + dz * dz;
      const raw = l2 > 1e-9 ? ((x - lane.ax) * dx + (z - lane.az) * dz) / l2 : 0;
      const t = raw < 0 ? 0 : raw > 1 ? 1 : raw;
      const len = Math.sqrt(l2) || 1;
      projHit.ux = dx / len; projHit.uz = dz / len;
      projHit.t = raw;
      projHit.x = lane.ax + dx * t;
      projHit.z = lane.az + dz * t;
      projHit.off = -(x - lane.ax) * projHit.uz + (z - lane.az) * projHit.ux;
      return projHit;
    }
    let best = Infinity;
    const cum = lane.cum;
    for (let k = 0; k + 3 < pts.length; k += 2) {
      const ax = pts[k], az = pts[k + 1];
      const dx = pts[k + 2] - ax, dz = pts[k + 3] - az;
      const l2 = dx * dx + dz * dz;
      const raw = l2 > 1e-9 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
      const t = raw < 0 ? 0 : raw > 1 ? 1 : raw;
      const px = x - (ax + dx * t), pz = z - (az + dz * t);
      const d = px * px + pz * pz;
      if (d < best) {
        best = d;
        const len = Math.sqrt(l2) || 1;
        projHit.ux = dx / len; projHit.uz = dz / len;
        projHit.t = lane.length > 1e-6 ? (cum[k >> 1] + len * raw) / lane.length : 0;
        projHit.x = ax + dx * t;
        projHit.z = az + dz * t;
        projHit.off = -(x - ax) * (dz / len) + (z - az) * (dx / len);
      }
    }
    return projHit;
  }

  const laneHit = { lane: null, t: 0, dist: Infinity, x: 0, z: 0 };
  function laneFor(x, z, heading, exclude, lanesOnly) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      laneHit.lane = null; laneHit.t = 0; laneHit.dist = Infinity; laneHit.x = 0; laneHit.z = 0;
      return laneHit;
    }
    const hasHeading = typeof heading === 'number' && Number.isFinite(heading);
    const hx = hasHeading ? Math.cos(heading) : 0;
    const hz = hasHeading ? Math.sin(heading) : 0;
    let best = Infinity, bestItem = null, bestT = 0, bestPx = 0, bestPz = 0;
    const visit = (item) => {
      const lane = item.lane;
      if (exclude != null && lane.id === exclude) return;
      if (lanesOnly && lane.isLink) return;
      const hit = projectToSegment(item, x, z);
      let d = hit.d2;
      if (d >= best) return;
      if (hasHeading && (item.dx * hx + item.dz * hz) / item.length < 0.2) {
        d *= 9;
      }
      if (d < best) {
        best = d; bestItem = item; bestT = hit.t; bestPx = hit.px; bestPz = hit.pz;
      }
    };
    queryLaneSegments(x, z, 120, visit);
    if (!bestItem) {
      laneHit.lane = null; laneHit.t = 0; laneHit.dist = Infinity; laneHit.x = 0; laneHit.z = 0;
      return laneHit;
    }
    const lane = bestItem.lane;
    laneHit.lane = lane;
    laneHit.t = bestItem.t0 + (bestItem.t1 - bestItem.t0) * bestT;
    laneHit.dist = Math.sqrt(best);
    laneHit.x = bestPx;
    laneHit.z = bestPz;
    return laneHit;
  }

  function nearestLane(x, z) {
    const hit = laneFor(x, z, null, null, true);
    return hit.lane ? { lane: hit.lane, t: hit.t, dist: hit.dist } : null;
  }

  /* ---------- 8. 最近节点 ---------- */
  const nodeHash = new Map();
  for (const node of nodes) {
    const key = hashKey(Math.floor(node.x / HASH_CELL), Math.floor(node.z / HASH_CELL));
    let bucket = nodeHash.get(key);
    if (!bucket) nodeHash.set(key, bucket = []);
    bucket.push(node);
  }
  function nearestNode(x, z, r = HASH_CELL * 2) {
    if (!nodes.length) return null;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    if (!Number.isFinite(r) || r < 0) r = HASH_CELL * 2;
    const i0 = Math.floor((x - r) / HASH_CELL), i1 = Math.floor((x + r) / HASH_CELL);
    const j0 = Math.floor((z - r) / HASH_CELL), j1 = Math.floor((z + r) / HASH_CELL);
    let best = null, bestD = Infinity;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const bucket = nodeHash.get(hashKey(i, j));
        if (!bucket) continue;
        for (const node of bucket) {
          const d = (node.x - x) ** 2 + (node.z - z) ** 2;
          if (d < bestD) { bestD = d; best = node; }
        }
      }
    }
    if (!best) {
      for (const node of nodes) {
        const d = (node.x - x) ** 2 + (node.z - z) ** 2;
        if (d < bestD) { bestD = d; best = node; }
      }
    }
    return best;
  }

  /* ---------- 9. 寻路 ---------- */
  function route(fromNode, toNode, options) {
    const limit = options?.maxSegments ?? MAX_ROUTE_SEGMENTS;
    const respectOneWay = options?.oneWay === true;
    const fromId = fromNode && typeof fromNode === 'object' ? fromNode.id : fromNode;
    const toId = toNode && typeof toNode === 'object' ? toNode.id : toNode;
    if (!Number.isInteger(fromId) || !Number.isInteger(toId)) return null;
    if (fromId < 0 || toId < 0 || fromId >= nodes.length || toId >= nodes.length) return null;
    if (fromId === toId) return [];
    const prev = new Int32Array(nodes.length).fill(-1);
    const prevSeg = new Array(nodes.length).fill(null);
    const depth = new Int32Array(nodes.length).fill(-1);
    const queue = [fromId];
    prev[fromId] = fromId;
    depth[fromId] = 0;
    for (let qi = 0; qi < queue.length; qi++) {
      const n = queue[qi];
      if (depth[n] >= limit) continue;
      for (const { seg, dir } of adj[n]) {
        if (respectOneWay && seg.oneway && dir < 0) continue;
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

  function randomTrip(fromNode, rngFn, minSeg = 3, maxSeg = 6) {
    const start = fromNode && typeof fromNode === 'object' ? fromNode.id : fromNode;
    if (start == null || start < 0 || start >= nodes.length) return null;
    const roll = rngFn();
    if (!Number.isFinite(roll)) return null;
    const want = minSeg + Math.floor(Math.min(1, Math.max(0, roll)) * (maxSeg - minSeg + 1));
    const out = [];
    let cur = start;
    for (let k = 0; k < want; k++) {
      const options = adj[cur];
      if (!options || !options.length) break;
      const viable = options.length > 1 && out.length
        ? options.filter((o) => (o.dir > 0 ? o.seg.to : o.seg.from) !== (out[out.length - 1].dir > 0
          ? out[out.length - 1].seg.from : out[out.length - 1].seg.to))
        : options;
      const pickFrom = viable.length ? viable : options;
      const r = rngFn();
      if (!Number.isFinite(r)) return null;
      const edge = pickFrom[Math.min(pickFrom.length - 1, Math.max(0, Math.floor(r * pickFrom.length)))];
      out.push(edge);
      cur = edge.dir > 0 ? edge.seg.to : edge.seg.from;
    }
    return out.length >= 2 ? out : null;
  }

  function randomLane(rngFn) {
    if (!lanes.length) return null;
    const a = rngFn(), b = rngFn();
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    const k = Math.min(lanes.length - 1, Math.max(0, Math.floor(a * lanes.length)));
    return { seg: lanes[k].seg, dir: lanes[k].dir, lane: lanes[k] };
  }

  function isGreen(node, axis, t) {
    if (!node || !node.signal) return true;
    if (!Number.isFinite(t)) return true;
    const cycle = node.signal.cycle;
    if (!(cycle > 0)) return true;
    const phase = axis === 'x' ? 0 : cycle / 2;
    const local = (((t + node.signal.offset + phase) % cycle) + cycle) % cycle;
    return local < node.signal.green;
  }

  return {
    nodes, segments, lanes, links, laneNext, adj,
    nearestNode, nearestLane, laneFor, laneDistance, laneProject, lanesWithin,
    route, randomTrip, randomLane, isGreen,
    halfW: MAP_W * CELL / 2,
    halfH: MAP_H * CELL / 2,
    source: 'osm',
  };
}
