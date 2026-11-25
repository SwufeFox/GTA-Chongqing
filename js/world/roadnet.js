/* ============================================================
   roadnet.js — 路网图（节点 / 路段 / 车道 / 寻路 / 信号灯）
   节点 = 路口、拐角或断头（拓扑上的「非直行点」）；
   路段 = 相邻节点之间的整段直路；
   车道 = 路段的一侧，带横向偏移与行进方向，交通车只认车道。
   交通 AI 与任务寻路都从这里取路，不再各自摸索网格。
   ============================================================ */

import { MAP_W, MAP_H, CELL } from '../mapdata.js';
import { LANE_OFFSET, ASPHALT_HALF } from './streets.js';

/** 单个路口的红绿灯周期（秒）与绿灯时长 */
const CYCLE_S = 14;
const GREEN_S = 6;
/** 寻路最多返回的路段数 */
const MAX_ROUTE_SEGMENTS = 24;
/** 最近节点空间哈希的格子边长（米） */
const HASH_CELL = 60;
/** 车道在路口端缩回的米数：正好让出半个路口，转弯弧才有切线空间 */
const JUNCTION_CUT = ASPHALT_HALF;
/** 连接段圆弧一段最多扫过的弧度（30°）：弦长 ≈ 1.8 m，跟车够平滑 */
const ARC_STEP = Math.PI / 6;
const TAU = Math.PI * 2;

/**
 * 生成一条连接段的中线折线：从 link.ax/az（进口车道终点）到 link.bx/bz
 * （出口车道起点），两端分别与 `hIn` / `hOut` 相切。
 *
 * 做法：圆心取「过两端点且垂直端部切向」的两条直线的交点 —— 这样弧在两端
 * 都与车道中线相切，车按切线开进去就是顺的。两条切向近似平行时：
 *   · 同向 → 直行，直接用一条直线；
 *   · 反向 → 掉头，圆心取两端点中点，半径取半个弦长（= 车道间距的一半）。
 *
 * 结果写回 link：pts（折线）/ cum（累计弧长）/ length / radius / angle。
 */
function buildLinkPath(link) {
  const ax = link.ax, az = link.az, bx = link.bx, bz = link.bz;
  const dx = bx - ax, dz = bz - az;
  const gap = Math.hypot(dx, dz) || 1e-6;
  const hIn = link.angle;
  const hOut = link.next.angle;
  const d0x = Math.cos(hIn), d0z = Math.sin(hIn);
  const d1x = Math.cos(hOut), d1z = Math.sin(hOut);
  const cross = d0x * d1z - d0z * d1x;
  const dot = d0x * d1x + d0z * d1z;

  const setStraight = (h) => {
    link.pts = new Float32Array([ax, az, bx, bz]);
    link.cum = new Float32Array([0, gap]);
    link.length = gap;
    link.radius = Infinity;
    link.angle = h;
  };

  // 直行：两端切向一致，一条直线穿过路口
  if (Math.abs(cross) < 1e-3 && dot > 0) { setStraight(hOut); return; }

  let cx, cz, r;
  if (Math.abs(cross) < 1e-3) {
    // 掉头：圆心在两端点中点，半径 = 半个弦长
    cx = (ax + bx) * 0.5; cz = (az + bz) * 0.5;
    r = gap * 0.5;
  } else {
    // 圆心 = 两条端部法线的交点（左转 / 右转取同一侧，符号由叉积定）
    const side = cross > 0 ? 1 : -1;
    const n0x = -d0z * side, n0z = d0x * side;
    const n1x = -d1z * side, n1z = d1x * side;
    const den = n0x * n1z - n0z * n1x;
    if (Math.abs(den) < 1e-6) { setStraight(hOut); return; }
    const s = ((bx - ax) * n1z - (bz - az) * n1x) / den;
    cx = ax + n0x * s; cz = az + n0z * s;
    r = Math.abs(s);
    if (!(r > 0.5) || r > 60) { setStraight(hOut); return; }   // 退化几何：直弦兜底
  }

  const a0 = Math.atan2(az - cz, ax - cx);
  const a1 = Math.atan2(bz - cz, bx - cx);
  /* 扫过方向取「起点切向正好等于 hIn」的那一侧：
     逆时针切向 = (-sin a0, cos a0)，顺时针 = (sin a0, -cos a0)。 */
  const ccw = -Math.sin(a0) * d0x + Math.cos(a0) * d0z >= 0;
  let sweep = a1 - a0;
  if (ccw) { while (sweep < 0) sweep += TAU; }
  else { while (sweep > 0) sweep -= TAU; }

  const n = Math.max(1, Math.ceil(Math.abs(sweep) / ARC_STEP));
  const pts = new Float32Array((n + 1) * 2);
  const cum = new Float32Array(n + 1);
  pts[0] = ax; pts[1] = az;
  let total = 0;
  for (let i = 1; i <= n; i++) {
    const th = a0 + sweep * (i / n);
    // 末点钉在出口车道起点上，避免浮点误差留下几毫米的缝
    const px = i === n ? bx : cx + Math.cos(th) * r;
    const pz = i === n ? bz : cz + Math.sin(th) * r;
    pts[i * 2] = px; pts[i * 2 + 1] = pz;
    total += Math.hypot(px - pts[i * 2 - 2], pz - pts[i * 2 - 1]);
    cum[i] = total;
  }
  link.pts = pts;
  link.cum = cum;
  link.length = total;
  link.radius = r;
  link.angle = hIn;
}

/**
 * 构建路网。
 * 节点取「非直行」的道路格：路口（3/4 度）、拐角、断头（1 度）。
 * 这样每条路段都是一段直路，且覆盖全部道路格 —— 不再有车辆开在图上不存在的路上。
 * @param {{road: Uint8Array, cells: Uint8Array}} map buildMap() 的结果
 */
export function buildRoadNetwork(map) {
  const road = (map && map.road) || new Uint8Array(MAP_W * MAP_H);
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
  /* 两端各从节点中心缩回 JUNCTION_CUT（= 沥青半宽），也就是车道停在
     「路口边线」上。缩回之前车道一直顶到节点中心，转弯的连接段只能是一条
     横穿路口的斜线（90° 弯是与两条车道都成 45° 的弦），掉头更是和两条车道
     都垂直的直线 —— 车必须原地转 90° 才上得去，实测被甩到 4~14 m 外。 */
  const lanes = [];
  for (const seg of segments) {
    for (const dir of [1, -1]) {
      const a = nodes[dir > 0 ? seg.from : seg.to];
      const b = nodes[dir > 0 ? seg.to : seg.from];
      const ox = seg.lx * LANE_OFFSET * dir;
      const oz = seg.lz * LANE_OFFSET * dir;
      const ux = (b.x - a.x) / seg.length, uz = (b.z - a.z) / seg.length;
      // 断头路（1 度节点）不缩：掉头弧要用满路端，缩了就没地方转了
      const cutA = a.deg >= 2 ? JUNCTION_CUT : 0;
      const cutB = b.deg >= 2 ? JUNCTION_CUT : 0;
      const toNode = dir > 0 ? seg.to : seg.from;
      lanes.push({
        id: lanes.length,
        seg, dir,
        ax: a.x + ox + ux * cutA, az: a.z + oz + uz * cutA,
        bx: b.x + ox - ux * cutB, bz: b.z + oz - uz * cutB,
        angle: Math.atan2(b.z - a.z, b.x - a.x),
        length: seg.length - cutA - cutB,
        from: dir > 0 ? seg.from : seg.to,
        to: toNode,
        /* 开进死胡同（1 度节点）的车道：尽头只能掉头，交通车不该往里开 */
        spur: nodes[toNode].deg <= 1,
      });
    }
  }

  /* ---------- 路口连接段：把进口车道接到出口车道 ----------
     每条「进口车道 × 可行出口」生成一条连接线，按两条端部切向做成圆弧：
       直行 → 直线（长度 = 2×JUNCTION_CUT，正好穿过路口）；
       90° 弯 → 半径 JUNCTION_CUT − LANE_OFFSET = 3.5 m 的四分之一圆；
       掉头 → 半径 LANE_OFFSET = 2.5 m 的半圆，甩向断头那一侧。
     圆弧按 ≤30° 一段采样成折线，每段都进 laneDistance() 的查询表 ——
     车跟着折线开，「离车道多远」量到的就是它和自己那条线的距离，而不是
     横穿路口的弦。 */
  const laneNext = lanes.map(() => []);
  const links = [];
  {
    const byFromNode = new Map();          // 节点 id → 从该节点出发的车道
    for (const lane of lanes) {
      let list = byFromNode.get(lane.from);
      if (!list) { list = []; byFromNode.set(lane.from, list); }
      list.push(lane);
    }
    for (const lane of lanes) {
      const node = nodes[lane.to];
      const outs = byFromNode.get(lane.to) || [];
      for (const out of outs) {
        /* 同一条路段的反方向 = 掉头：只在断头 / 端点路口才允许。 */
        const uTurn = out.seg === lane.seg;
        if (uTurn && node.deg > 1) continue;
        const link = {
          id: lanes.length + links.length,
          isLink: true,
          seg: out.seg,                    // 信号灯按出口所在路段判
          dir: out.dir,
          ax: lane.bx, az: lane.bz,
          bx: out.ax, bz: out.az,
          angle: lane.angle,
          from: lane.to,
          to: out.to,
          node,
          gap: Math.hypot(out.ax - lane.bx, out.az - lane.bz),
          uTurn,
          /* 掉头连接段只是几何兜底：交通车不该主动往里开（见 planTrip）。 */
          noTraffic: uTurn,
          next: out,
          pts: null,                       // 折线（x0,z0,x1,z1,…）
          cum: null,                       // 折线上每个折点的累计弧长
          length: 0,
          radius: Infinity,
        };
        buildLinkPath(link);
        links.push(link);
        laneNext[lane.id].push(link);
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
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    if (!Number.isFinite(r) || r < 0) r = HASH_CELL * 2;
    // 半径过大时哈希遍历会退化成全图扫描，直接夹到一个桶级上限
    r = Math.min(r, halfW + halfH);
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

  // 车道 + 路口连接段都在里面：车在路口里走的也是「车道」。
  // 连接段是折线，按「小段」进查询表；segOwner 记每小段属于哪条车道，
  // laneFor() 仍然只返回车道对象本身。
  const allLanes = lanes.concat(links);
  const LANE_STRIDE = 5;
  let segCount = lanes.length;
  for (const l of links) segCount += l.pts.length / 2 - 1;
  const laneData = new Float32Array(segCount * LANE_STRIDE);
  const segOwner = new Int32Array(segCount);
  {
    let i = 0;
    for (const l of lanes) {
      const o = i * LANE_STRIDE;
      laneData[o] = l.ax; laneData[o + 1] = l.az;
      laneData[o + 2] = l.bx; laneData[o + 3] = l.bz;
      laneData[o + 4] = l.angle;
      segOwner[i++] = l.id;
    }
    for (const l of links) {
      const pts = l.pts;
      for (let k = 0; k + 3 < pts.length; k += 2) {
        const ax2 = pts[k], az2 = pts[k + 1];
        const bx2 = pts[k + 2], bz2 = pts[k + 3];
        const o = i * LANE_STRIDE;
        laneData[o] = ax2; laneData[o + 1] = az2;
        laneData[o + 2] = bx2; laneData[o + 3] = bz2;
        laneData[o + 4] = Math.atan2(bz2 - az2, bx2 - ax2);
        segOwner[i++] = l.id;
      }
    }
  }

  /** 点到最近车道中线的距离（米）。热路径专用：零分配。 */
  function laneDistance(x, z) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return Infinity;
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

  /* laneProject() 的复用结果：车在车道上的投影（零分配） */
  const projHit = { t: 0, off: 0, x: 0, z: 0, ux: 1, uz: 0 };
  /**
   * 把 (x,z) 投到车道上。t = 沿线归一化弧长（0=入口，1=出口），
   * off = 有符号横向偏移（右正左负），ux/uz = 所在那一小段的行进方向。
   * 连接段是折线，逐段取最近；直车道就一段。
   */
  function laneProject(lane, x, z) {
    // 边界安全：没有车道 / 坐标非有限时不抛异常，也不把 NaN 交给车辆状态
    if (!lane || typeof lane !== 'object') {
      projHit.t = 0; projHit.off = 0; projHit.x = 0; projHit.z = 0;
      projHit.ux = 1; projHit.uz = 0;
      return projHit;
    }
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      projHit.t = 0;
      projHit.off = 0;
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
      projHit.t = raw;                     // 不夹：越界要靠它判断（>1 已冲过出口）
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

  // laneFor() 的复用结果（避免每帧为采样分配对象）
  const laneHit = { lane: null, t: 0, dist: Infinity, x: 0, z: 0 };
  /**
   * 最近车道 + 投影参数；结果对象复用，调用方用完即可丢弃。
   * heading 给出时只考虑「朝向差 < 90°」的车道：否则右侧被挤开的车会认领
   * 反向车道，然后对着自己的路掉头（实测会甩到 6 m 外）。
   * exclude 是车道 id：用于「别把车投回它刚开完的那条车道」。
   */
  function laneFor(x, z, heading, exclude, lanesOnly) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      laneHit.lane = null;
      laneHit.t = 0;
      laneHit.dist = Infinity;
      laneHit.x = 0;
      laneHit.z = 0;
      return laneHit;
    }
    const hasHeading = typeof heading === 'number' && Number.isFinite(heading);
    const hx = hasHeading ? Math.cos(heading) : 0;
    const hz = hasHeading ? Math.sin(heading) : 0;
    let best = Infinity, bi = -1, bt = 0;
    for (let i = 0, o = 0; o < laneData.length; i++, o += LANE_STRIDE) {
      const ax = laneData[o], az = laneData[o + 1];
      const dx = laneData[o + 2] - ax, dz = laneData[o + 3] - az;
      const l2 = dx * dx + dz * dz;
      let t = l2 > 1e-9 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = x - (ax + dx * t), pz = z - (az + dz * t);
      let d = px * px + pz * pz;
      const owner = segOwner[i];
      if (owner === exclude) d = Infinity;
      // lanesOnly：只考虑真正的车道（不含路口连接段）。上车 / 重投用这个，
      // 否则车会认领一条连接段，而连接段在 laneNext 里没有出口，直接卡死。
      if (lanesOnly && owner >= lanes.length) d = Infinity;
      if (hasHeading) {
        const len = Math.sqrt(l2) || 1;
        if ((dx * hx + dz * hz) / len < 0.2) d *= 9;      // 反向车道：重罚而不是直接排除
      }
      if (d < best) { best = d; bi = i; bt = t; }
    }
    if (bi < 0) {
      laneHit.lane = null; laneHit.t = 0; laneHit.dist = Infinity; laneHit.x = 0; laneHit.z = 0;
      return laneHit;
    }
    const lane = allLanes[segOwner[bi]];
    const o = bi * LANE_STRIDE;
    laneHit.lane = lane;
    laneHit.t = bt;
    laneHit.dist = Math.sqrt(best);
    laneHit.x = laneData[o] + (laneData[o + 2] - laneData[o]) * bt;
    laneHit.z = laneData[o + 1] + (laneData[o + 3] - laneData[o + 1]) * bt;
    return laneHit;
  }

  /**
   * 最近的车道：给「生成 / 卡住自救 / 上车道」用。
   * 返回 { lane, t }，t 是车在车道上的投影参数 —— 由调用方决定从哪一段开始开。
   */
  function nearestLane(x, z) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    let best = null, bestD = Infinity, bestT = 0;
    for (const lane of allLanes) {
      if (lane.pts) {
        // 连接段是圆弧折线：按折线逐段投影，用弦会把 90° 弯的转角抹掉 1 m 以上
        const pts = lane.pts, cum = lane.cum, total = lane.length || 1;
        for (let k = 0; k + 3 < pts.length; k += 2) {
          const ax = pts[k], az = pts[k + 1];
          const dx = pts[k + 2] - ax, dz = pts[k + 3] - az;
          const l2 = dx * dx + dz * dz;
          if (l2 < 1e-9) continue;
          let t = ((x - ax) * dx + (z - az) * dz) / l2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = ax + dx * t, pz = az + dz * t;
          const d = (x - px) ** 2 + (z - pz) ** 2;
          if (d < bestD) { bestD = d; best = lane; bestT = (cum[k >> 1] + Math.sqrt(l2) * t) / total; }
        }
        continue;
      }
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
    /* 必须是合法整数下标：NaN / 1.5 以前能绕过 <0 和 >=length 两道检查，
       进到 BFS 里 adj[NaN] 是 undefined，for...of 直接抛异常。 */
    if (!Number.isInteger(fromId) || !Number.isInteger(toId)) return null;
    if (fromId < 0 || toId < 0) return null;
    if (fromId >= nodes.length || toId >= nodes.length) return null;
    if (fromId === toId) return [];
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
    const wantRoll = rngFn();
    if (!Number.isFinite(wantRoll)) return null;
    const want = minSeg + Math.floor(Math.min(1, Math.max(0, wantRoll)) * (maxSeg - minSeg + 1));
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
      const roll = rngFn();
      if (!Number.isFinite(roll)) return null;
      const edge = pickFrom[Math.min(pickFrom.length - 1, Math.max(0, Math.floor(roll * pickFrom.length)))];
      out.push(edge);
      cur = edge.dir > 0 ? edge.seg.to : edge.seg.from;
    }
    return out.length >= 2 ? out : null;
  }

  /** 随机取一条路段的某个方向（交通车生成用） */
  function randomLane(rngFn) {
    if (!segments.length) return null;
    const a = rngFn();
    const b = rngFn();
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    const k = Math.min(segments.length - 1, Math.max(0, Math.floor(a * segments.length)));
    return { seg: segments[k], dir: b < 0.5 ? 1 : -1 };
  }

  /** 该节点在该轴向上此刻是否绿灯 */
  function isGreen(node, axis, t) {
    if (!node || !node.signal) return true;
    /* 没有可信时钟就放行：NaN 会让 local 变成 NaN，比较恒为 false，
       整城车辆会一起「永久红灯」。 */
    if (!Number.isFinite(t)) return true;
    const cycle = node.signal.cycle;
    if (!(cycle > 0)) return true;
    const phase = axis === 'x' ? 0 : cycle / 2;
    const local = (((t + node.signal.offset + phase) % cycle) + cycle) % cycle;
    return local < node.signal.green;
  }

  /* ---------- 车道查询：扁平 Float32Array，无逐帧分配 ---------- */
  // 车道中线（连接段按折线拆成小段）都烘进一个 Float32Array（每段 5 个数：
  // ax, az, bx, bz, angle）。laneDistance() 只读它；laneFor() / laneProject()
  // 额外写回模块级结果对象。
  return {
    nodes, segments, lanes, links, laneNext, adj,
    nearestNode, nearestLane, laneFor, laneDistance, laneProject,
    route, randomTrip, randomLane, isGreen,
    halfW, halfH,
  };
}
