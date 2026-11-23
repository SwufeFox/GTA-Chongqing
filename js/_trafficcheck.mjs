/* ============================================================
   _trafficcheck.mjs — 交通 AI 无头验收
   在 Node 里建城 + 建路网，用真正的 updateVehicle 跑固定步长循环，
   断言：AI 车数量、离车道中线的最大距离、卡死、驶出路面、与建筑重叠、
   车轮接地残差、平均速度。任一不达标 → 退出码 1。
   用法：node js/_trafficcheck.mjs [seconds]   （默认 20 s，墙钟约 2 s）
         VERBOSE=1 打印逐项明细
   ============================================================ */
const stubCtx = new Proxy({}, {
  get(_, prop) {
    if (prop === 'canvas') return { width: 1, height: 1 };
    if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => ({ addColorStop() {} });
    if (prop === 'getImageData') return (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
    if (prop === 'createImageData') return (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
    if (prop === 'measureText') return () => ({ width: 10 });
    return () => {};
  },
  set() { return true; },
});
globalThis.document = {
  createElement(tag) {
    if (tag === 'canvas') return { width: 1, height: 1, getContext: () => stubCtx, style: {}, toDataURL: () => 'data:image/png;base64,' };
    return { style: {}, appendChild() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } };
  },
  getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
  addEventListener() {}, body: { appendChild() {} },
};
globalThis.window = { addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1, requestAnimationFrame: () => 0 };
globalThis.self = globalThis.window;
try { Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true }); } catch { /* ok */ }
globalThis.localStorage = { _d: {}, getItem(k) { return this._d[k] ?? null; }, setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; } };
globalThis.performance = globalThis.performance || { now: () => Date.now() };

const THREE = await import('../vendor/three.module.js');
const { buildMap } = await import('./mapdata.js');
const { G, buildColliderIndex, worldToCell } = await import('./state.js');
const vehicles = await import('./vehicles.js');
const { buildCity } = await import('./city.js');
const { buildRoadNetwork } = await import('./world/roadnet.js');

const secs = Number(process.argv[2] || 20);

const map = buildMap();
G.map = map;
G.scene = new THREE.Scene();
G.colliders = buildColliderIndex([]);
const city = buildCity(G.scene, map, { quality: 'low' });
G.city = city;
G.roadnet = buildRoadNetwork(map);

console.log(`路网：节点 ${G.roadnet.nodes.length} / 路段 ${G.roadnet.segments.length} / 车道 ${G.roadnet.lanes ? G.roadnet.lanes.length : 'n/a'}`);

/* 玩家放在路网中心附近的一条路上 */
const lane0 = G.roadnet.lanes[200];
G.player = { x: lane0.ax, z: lane0.az, y: 0, inVehicle: null, alive: true };
G.time = 0;

const want = 28;
G.roadnet = G.roadnet;
for (let i = 0; i < 40; i++) vehicles.spawnTraffic(want);
console.log(`车 ${G.vehicles.length} 辆（AI ${G.vehicles.filter((v) => v.driver === 'ai').length}）`);

const DT = 1 / 60;
const steps = Math.round(secs * 60);
const tracker = new Map();
let t0 = Date.now();
/* 60 s 观察：卡死 >20 s、驶出路面、穿过建筑 */
const obs = new Map();
let offroadHits = 0, inBuilding = 0;
function observe(v, t) {
  let r = obs.get(v);
  if (!r) { r = { stillSince: null, worstStill: 0, offroad: 0, inBldg: 0 }; obs.set(v, r); }
  if (Math.abs(v.speed) < 0.6) {
    if (r.stillSince == null) r.stillSince = t;
    r.worstStill = Math.max(r.worstStill, t - r.stillSince);
  } else r.stillSince = null;
  if (G.map) {
    const c = worldToCell(v.x, v.z);
    const cell = G.map.cells[c.cy * 120 + c.cx];
    if (!G.map.road[c.cy * 120 + c.cx] && cell !== 2) { r.offroad++; offroadHits++; }
  }
  if (G.colliders) {
    for (const b of G.colliders.query(v.x, v.z, v.wid * 0.5 + 0.2)) {
      if (v.y > b.h - 0.3) continue;
      if (v.x > b.x - b.hw && v.x < b.x + b.hw && v.z > b.z - b.hd && v.z < b.z + b.hd) { r.inBldg++; inBuilding++; break; }
    }
  }
}
for (let s = 0; s < steps; s++) {
  G.time += DT;
  for (const v of G.vehicles) {
    if (v.destroyed) continue;
    vehicles.updateVehicle(v, DT, { lod: false });
  }
  vehicles.resolveVehicleCollisions();
  if (s % 30 === 0) {
    for (const v of G.vehicles) { if (v.driver === 'ai' && !v.destroyed) observe(v, s / 60); }
  }
  if (s % 30 === 0) {
    for (const v of G.vehicles) {
      if (v.driver !== 'ai') continue;
      let r = tracker.get(v);
      if (!r) { r = { startX: v.x, startZ: v.z, moving: 0, still: 0, maxDev: 0 }; tracker.set(v, r); }
      if (Math.abs(v.speed) > 1.5) r.moving++; else r.still++;
    }
  }
  if (process.env.TRACE && s % 60 === 0) {
    const v = G.vehicles.find((x) => x.driver === 'ai' && !x.destroyed);
    if (v) console.log(`t=${(s / 60).toFixed(0)}s thr=${v.throttle.toFixed(2)} steer=${v.steer.toFixed(2)} brake=${v.brake.toFixed(2)} sp=${v.speed.toFixed(2)} path=${v.path.length} gap=${vehicles.forwardGap ? vehicles.forwardGap(v).toFixed(1) : '?'}`);
  }
}
/* 60s 观察：每辆车的静止时长 / 是否驶出路面 */
const wall = ((Date.now() - t0) / 1000).toFixed(1);

/* 结论 */
const { surfaceHeightAt } = await import('./state.js');
const surfaceAt = (x, z) => surfaceHeightAt(x, z);
/** 四轮平均路面高度（与 updateVehicle 的四角采样一致） */
function wheelAvgAt(v) {
  const halfL = v.spec.len * 0.42, halfW = v.spec.wid * 0.42;
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  const rx = -s, rz = c;
  const pts = [
    [v.x + c * halfL - rx * halfW, v.z + s * halfL - rz * halfW],
    [v.x + c * halfL + rx * halfW, v.z + s * halfL + rz * halfW],
    [v.x - c * halfL - rx * halfW, v.z - s * halfL - rz * halfW],
    [v.x - c * halfL + rx * halfW, v.z - s * halfL + rz * halfW],
  ];
  let sum = 0;
  for (const [px, pz] of pts) sum += surfaceHeightAt(px, pz);
  // 与 groundRestY() 同一定义：车心不能沉到脚下的路面里
  return Math.max(surfaceHeightAt(v.x, v.z), sum * 0.25);
}
const ai = G.vehicles.filter((v) => v.driver === 'ai' && !v.destroyed);
const dist = (x, z) => {
  if (G.roadnet.laneDistance) return G.roadnet.laneDistance(x, z);
  let best = Infinity;
  for (const l of G.roadnet.lanes) {
    const dx = l.bx - l.ax, dz = l.bz - l.az, l2 = dx * dx + dz * dz || 1;
    let t = ((x - l.ax) * dx + (z - l.az) * dz) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    best = Math.min(best, Math.hypot(x - (l.ax + dx * t), z - (l.az + dz * t)));
  }
  return best;
};
let maxDev = 0, offLane = 0, stuck = 0;
const rows = [];
for (const v of ai) {
  const d = dist(v.x, v.z);
  if (d > maxDev) maxDev = d;
  if (d > 3.5) offLane++;
  const r = tracker.get(v);
  if (r && r.moving / (r.moving + r.still) < 0.15) stuck++;
  rows.push({ t: v.type, d: +d.toFixed(2), sp: +v.speed.toFixed(1), moving: r ? r.moving : 0, still: r ? r.still : 0 });
}
rows.sort((a, b) => a.moving - b.moving);
if (process.env.VERBOSE) {
  console.log(`\n${secs}s 无头模拟（墙钟 ${wall}s）：AI ${ai.length} 辆`);
  console.log(`  最大离车道 ${maxDev.toFixed(2)} m；离车道 >3.5 m 的有 ${offLane} 辆；基本不动(<15% 采样在动) ${stuck} 辆`);
}
if (process.env.VERBOSE) console.log('  最不活跃的 6 辆:', rows.slice(0, 6));
const avgSpeed = ai.reduce((a, v) => a + Math.abs(v.speed), 0) / Math.max(1, ai.length);
if (process.env.VERBOSE) console.log('  平均速度', avgSpeed.toFixed(2), 'm/s');

let stuck20 = 0, worstStill = 0;
const offroadCars = [], bldgCars = [];
for (const [v, r] of obs) {
  if (r.worstStill >= 20) stuck20++;
  if (r.worstStill > worstStill) worstStill = r.worstStill;
  if (r.offroad > 0) offroadCars.push(`${v.type}:${r.offroad}`);
  if (r.inBldg > 0) bldgCars.push(`${v.type}:${r.inBldg}`);
}
if (process.env.VERBOSE) {
  console.log(`  卡死 >20 s：${stuck20} 辆（最长静止 ${worstStill.toFixed(1)} s）`);
  console.log(`  驶出路面：${offroadCars.length} 辆 ${offroadCars.slice(0, 6).join(' ')}`);
  console.log(`  与建筑重叠：${bldgCars.length} 辆 ${bldgCars.slice(0, 6).join(' ')}`);
}

/* ---- 车轮接地：车身原点应当就是路面高度（残差 ≤ 3 cm） ---- */
let wheelMax = 0, wheelN = 0;
for (const v of ai) {
  const err = Math.abs(v.y - wheelAvgAt(v));
  if (err > wheelMax) wheelMax = err;
  wheelN++;
}
if (process.env.VERBOSE) console.log(`  车轮接地残差最大 ${wheelMax.toFixed(3)} m（${wheelN} 辆）`);

/* ---- 判定 ---- */
const fails = [];
if (ai.length < 20) fails.push(`AI 车只有 ${ai.length} 辆（期望 ≥20）`);
if (maxDev >= 1.2) fails.push(`最大离车道 ${maxDev.toFixed(2)} m ≥ 1.2`);
if (offLane > 0) fails.push(`${offLane} 辆车离车道 >3.5 m`);
if (stuck > 0) fails.push(`${stuck} 辆车基本不动`);
if (stuck20 > 0) fails.push(`${stuck20} 辆卡死 >20 s`);
if (offroadCars.length > 0) fails.push(`${offroadCars.length} 辆车驶出路面`);
if (bldgCars.length > 0) fails.push(`${bldgCars.length} 辆车与建筑重叠`);
if (avgSpeed < 5) fails.push(`平均速度只有 ${avgSpeed.toFixed(2)} m/s`);
if (wheelMax > 0.031) fails.push(`车轮接地残差 ${wheelMax.toFixed(3)} m > 3 cm`);

const summary = `trafficcheck ${secs}s: ${ai.length} AI · dev ${maxDev.toFixed(2)}m · stuck20 ${stuck20} · offroad ${offroadCars.length} · bldg ${bldgCars.length} · wheel ${wheelMax.toFixed(3)}m · ${avgSpeed.toFixed(1)} m/s`;
if (fails.length) {
  console.log(`\nFAIL ${summary}`);
  for (const f of fails) console.log(`  - ${f}`);
  process.exit(1);
}
console.log(`\nPASS ${summary}`);


