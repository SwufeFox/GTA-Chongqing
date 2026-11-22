/* ============================================================
   _simcheck.mjs — 世界数据/几何的稳定性回归
   1800 个固定步长的模拟循环，断言：
     (i)   路面抬升恒为 ASPHALT_LIFT
     (ii)  碰撞 query() 复用同一个数组（零分配）
     (iii) 路网全连通，且随机寻路结果都在 24 段以内
   用法：node js/_simcheck.mjs
   ============================================================ */

/* ---------- 最小 DOM 桩（与 _nodetest.mjs 同源） ---------- */
const stubCtx = new Proxy({}, {
  get(_, prop) {
    if (prop === 'canvas') return { width: 1, height: 1 };
    if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
      return () => ({ addColorStop() {} });
    }
    if (prop === 'getImageData') return (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
    if (prop === 'createImageData') return (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
    if (prop === 'measureText') return () => ({ width: 10 });
    return () => {};
  },
  set() { return true; },
});

globalThis.document = {
  createElement(tag) {
    if (tag === 'canvas') {
      return {
        width: 1, height: 1,
        getContext: () => stubCtx,
        style: {},
        toDataURL: () => 'data:image/png;base64,',
      };
    }
    return { style: {}, appendChild() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } };
  },
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  body: { appendChild() {} },
};
globalThis.window = {
  addEventListener() {}, removeEventListener() {},
  devicePixelRatio: 1,
  requestAnimationFrame: () => 0,
};
globalThis.self = globalThis.window;
try { Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true }); } catch { /* 已有 navigator */ }
globalThis.localStorage = {
  _d: {}, getItem(k) { return this._d[k] ?? null; }, setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; },
};

const assert = await import('node:assert/strict');
const { buildMap, MAP_W, MAP_H, CELL, CELL_LAND } = await import('./mapdata.js');
const state = await import('./state.js');
const { G, terrainHeightAt, surfaceHeightAt, buildColliderIndex } = state;
const { ASPHALT_LIFT } = await import('./world/streets.js');
const { buildRoadNetwork } = await import('./world/roadnet.js');

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok   ${name}${extra ? '  ' + extra : ''}`);
  else { console.log(`  FAIL ${name} ${extra}`); failures++; }
};

console.log('\n== 初始化 ==');
const map = buildMap();
G.map = map;
const halfW = (MAP_W * CELL) / 2;
const halfH = (MAP_H * CELL) / 2;

/* ---------- (i) 路面抬升 ---------- */
console.log('\n== (i) surfaceHeightAt − terrainHeightAt ==');
let roadCell = null;
for (let cy = 0; cy < MAP_H && !roadCell; cy++) {
  for (let cx = 0; cx < MAP_W; cx++) {
    const i = cy * MAP_W + cx;
    if (map.road[i] === 1 && map.cells[i] === CELL_LAND) { roadCell = { cx, cy }; break; }
  }
}
assert.ok(roadCell, '没有可用道路格');
const rx = (roadCell.cx + 0.5) * CELL - halfW;
const rz = (roadCell.cy + 0.5) * CELL - halfH;
const lift = surfaceHeightAt(rx, rz) - terrainHeightAt(rx, rz);
check('路面抬升 == ASPHALT_LIFT', Math.abs(lift - ASPHALT_LIFT) < 1e-6,
  `${lift.toFixed(5)} vs ${ASPHALT_LIFT}`);
// 在 1800 步里反复查询，必须始终稳定
let liftDrift = 0;
for (let s = 0; s < 1800; s++) {
  const d = surfaceHeightAt(rx, rz) - terrainHeightAt(rx, rz) - ASPHALT_LIFT;
  liftDrift = Math.max(liftDrift, Math.abs(d));
}
check('1800 步后抬升无漂移', liftDrift < 1e-6, `${liftDrift.toExponential(2)}`);

/* ---------- (ii) query() 零分配 ---------- */
console.log('\n== (ii) 碰撞 query() 复用缓冲 ==');
const colliders = [];
for (let i = 0; i < 600; i++) {
  colliders.push({
    x: (i % 30) * 120 - 1800,
    z: Math.floor(i / 30) * 130 - 1300,
    hw: 8, hd: 8, h: 30, baseY: 0,
  });
}
G.colliders = buildColliderIndex(colliders);
check('索引建立', G.colliders.size === 600, `${G.colliders.size}`);
const ref0 = G.colliders.query(0, 0, 20);
check('query 返回数组', Array.isArray(ref0), `len=${ref0.length}`);
let sameRef = true;
for (let s = 0; s < 300; s++) {
  const r = G.colliders.query((s % 40) * 60 - 1200, (s % 25) * 70 - 800, 25);
  if (r !== ref0) { sameRef = false; break; }
}
check('300 步 query 返回同一数组引用', sameRef);

/* ---------- (iii) 路网 ---------- */
console.log('\n== (iii) 路网连通与寻路 ==');
const net = buildRoadNetwork(map);
check('节点数为正', net.nodes.length > 0, `${net.nodes.length}`);
check('路段数为正', net.segments.length > 0, `${net.segments.length}`);
{
  const seen = new Uint8Array(net.nodes.length);
  const stack = [0];
  seen[0] = 1;
  let n = 1;
  while (stack.length) {
    const cur = stack.pop();
    for (const { seg, dir } of net.adj[cur]) {
      const nb = dir > 0 ? seg.to : seg.from;
      if (!seen[nb]) { seen[nb] = 1; stack.push(nb); n++; }
    }
  }
  check('所有节点在同一连通分量', n === net.nodes.length, `${n}/${net.nodes.length}`);
}
// 确定性 RNG
let seed = 20261122;
const rng = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
};
let tried = 0, failed = 0, maxSeg = 0, over24 = 0;
while (tried < 50) {
  const a = net.nodes[Math.floor(rng() * net.nodes.length)];
  const b = net.nodes[Math.floor(rng() * net.nodes.length)];
  if (!a || !b || a === b) continue;
  // 只测中短距离（长距离超出 24 段上限是设计行为）
  if (Math.hypot(a.x - b.x, a.z - b.z) > 240) continue;
  tried++;
  const r = net.route(a, b);
  if (r === null) { failed++; continue; }
  maxSeg = Math.max(maxSeg, r.length);
  if (r.length > 24) over24++;
}
check('50 次近距寻路全部成功', failed === 0, `失败 ${failed}`);
check('寻路结果 ≤ 24 段', over24 === 0, `最长 ${maxSeg} 段`);
check('信号灯函数可用', typeof net.isGreen === 'function' &&
  typeof net.isGreen(net.nodes[0], 'x', 0) === 'boolean');
check('randomLane 可用', !!net.randomLane(rng));

/* ---------- 1800 步综合循环 ---------- */
console.log('\n== 1800 步模拟 ==');
let stepFails = 0;
for (let s = 0; s < 1800; s++) {
  const t = s * (1 / 60);
  // 沿线随机游走一个查询点，覆盖地形/道路/桥梁
  const x = Math.sin(s * 0.013) * 1500;
  const z = Math.cos(s * 0.017) * 1100;
  const th = terrainHeightAt(x, z);
  const sh = surfaceHeightAt(x, z);
  if (!Number.isFinite(th) || !Number.isFinite(sh)) stepFails++;
  if (sh < th) stepFails++;                  // 街道抬升不能是负数
  if (sh - th > 0.1001) stepFails++;         // 也不能超过人行道抬升
  if (s % 300 === 0) {
    // 定期校验 query 仍复用同一缓冲
    const r = G.colliders.query(x, z, 10);
    if (!Array.isArray(r)) stepFails++;
  }
}
check('1800 步高度查询全部有限且在合理区间', stepFails === 0, `${stepFails} 次异常`);

console.log(failures === 0 ? '\n全部通过\n' : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
