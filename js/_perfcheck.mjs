/* ============================================================
   _perfcheck.mjs — 无头性能基线（每步 CPU 成本）
   ------------------------------------------------------------
   与 _nodetest.mjs 同一套 DOM 桩，建城 + 路网 + 28 辆 AI 车 +
   40 个行人，跑 N 个固定步长，逐函数计时（avg / p95），
   最后断言单步总成本 < 5.0 ms（真实 OSM 路网 + 3.5 倍地图面积）。
   用法：node js/_perfcheck.mjs [steps]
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
try { Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true }); } catch { /* 已有 navigator，忽略 */ }
globalThis.localStorage = {
  _d: {}, getItem(k) { return this._d[k] ?? null; }, setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; },
};

const THREE = await import('../vendor/three.module.js');
const { buildMap, START_WORLD } = await import('./mapdata.js');
const { G, buildColliderIndex } = await import('./state.js');
const { buildCity } = await import('./city.js');
const { buildStreetProps } = await import('./props.js');
const { buildRoadNetwork } = await import('./world/roadnet.js');
const veh = await import('./vehicles.js');
const npc = await import('./npc.js');
const { updateWanted } = await import('./wanted.js');
const { updatePolice } = await import('./police.js');
const { initPaint, updatePaint } = await import('./paint.js');
const { initAtmosphere, updateAtmosphere } = await import('./atmosphere.js');

const STEPS = Math.max(60, Number(process.argv[2] || 600));
const DT = 1 / 60;

/* ---------- 建世界（与 main.js 的 buildWorld 同构） ---------- */
const map = buildMap();
G.map = map;
const scene = new THREE.Scene();
G.scene = scene;
const playerPosition = { ...START_WORLD };
const city = buildCity(scene, map, { quality: 'high', playerPos: playerPosition });
G.city = city;
G.colliders = buildColliderIndex(city.colliders.concat(buildStreetProps(scene, map, city.colliders) || []));
G.roadnet = buildRoadNetwork(map);
initPaint(scene);
initAtmosphere(scene);

const lane = G.roadnet.lanes && G.roadnet.lanes.length
  ? G.roadnet.lanes[Math.floor((G.roadnet.lanes.length || 1) * 0.4)]
  : { ax: 0, az: 0 };
G.player = Object.assign(playerPosition, {
  x: lane.ax, z: lane.az, y: 0, vx: 0, vz: 0,
  inVehicle: null, alive: true, health: 100, angle: 0, ads: false, weapon: 'fists',
});
G.time = 0;
G.timeOfDay = 21.5;
G.camera = { position: new THREE.Vector3(lane.ax, 3, lane.az) };

/* 28 辆 AI 车 + 40 个行人 */
veh.spawnTraffic(28);
for (let i = 0; i < 40; i++) {
  const a = i * 2.399963;
  const r = 22 + (i % 5) * 13;
  npc.spawnPed(G.player.x + Math.cos(a) * r, G.player.z + Math.sin(a) * r);
}
const aiCount = () => G.vehicles.filter((v) => v.driver === 'ai' && !v.destroyed).length;

/* ---------- 计时 ---------- */
const names = [
  'city.update', 'updateAtmosphere', 'updatePeds', 'maintainPedDensity',
  'spawnTraffic', 'updateVehicle×N', 'resolveVehicleCollisions',
  'despawnFarVehicles', 'despawnFarPeds', 'updatePolice', 'updateWanted', 'updatePaint',
];
const samples = Object.fromEntries(names.map((n) => [n, []]));
const now = () => performance.now();

function timed(name, fn) {
  const t = now();
  fn();
  samples[name].push(now() - t);
}

/* 暖机：JIT + 路网/纹理缓存就位（不计入统计） */
function tick(record) {
  G.time += DT;
  G.timeOfDay = (G.timeOfDay + DT / 1440) % 24;
  if (record) {
    timed('city.update', () => city.update(DT, G.timeOfDay));
    timed('updateAtmosphere', () => updateAtmosphere(DT, G.timeOfDay));
    timed('updatePeds', () => npc.updatePeds(DT));
    timed('despawnFarPeds', () => npc.despawnFarPeds());
    timed('maintainPedDensity', () => npc.maintainPedDensity(40));
  } else {
    city.update(DT, G.timeOfDay);
    updateAtmosphere(DT, G.timeOfDay);
    npc.updatePeds(DT);
    npc.despawnFarPeds();
    npc.maintainPedDensity(40);
  }

  if (record) {
    timed('spawnTraffic', () => veh.spawnTraffic(28));
    timed('updateVehicle×N', () => {
      for (const v of G.vehicles) {
        if (v === G.player.inVehicle) continue;
        if (v.destroyed) continue;
        veh.updateVehicle(v, DT, null);
      }
    });
    timed('resolveVehicleCollisions', () => veh.resolveVehicleCollisions());
    timed('despawnFarVehicles', () => veh.despawnFarVehicles());
    timed('updatePolice', () => updatePolice(DT));
    timed('updateWanted', () => updateWanted(DT));
    timed('updatePaint', () => updatePaint(DT));
  } else {
    veh.spawnTraffic(28);
    for (const v of G.vehicles) {
      if (v === G.player.inVehicle) continue;
      if (v.destroyed) continue;
      veh.updateVehicle(v, DT, null);
    }
    veh.resolveVehicleCollisions();
    veh.despawnFarVehicles();
    updatePolice(DT);
    updateWanted(DT);
    updatePaint(DT);
  }
}

const WARM = 120;
for (let i = 0; i < WARM; i++) tick(false);
for (let i = 0; i < STEPS; i++) tick(true);

/* ---------- 统计 ---------- */
const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const p95 = (a) => {
  const b = a.slice().sort((x, y) => x - y);
  return b[Math.min(b.length - 1, Math.floor(b.length * 0.95))];
};
const total = [];
for (let i = 0; i < STEPS; i++) {
  let s = 0;
  for (const n of names) s += samples[n][i];
  total.push(s);
}

/* 与 main.js 的低频维护周期对齐（60 Hz 下的调用间隔步数）：
   氛围 0.1 s、行人密度 0.5 s、交通 0.25 s、喷漆 0.1 s；
   其余函数每步都跑。*/
const EVERY = { updateAtmosphere: 6, maintainPedDensity: 30, spawnTraffic: 15, updatePaint: 6 };
const amortized = names.map((n) => avg(samples[n]) / (EVERY[n] || 1));
const amortizedTotal = amortized.reduce((s, v) => s + v, 0);

const pad = (s, n) => String(s).padEnd(n);
const padl = (s, n) => String(s).padStart(n);
console.log(`\n== 每步 CPU（${STEPS} 步，AI 车 ${aiCount()}，行人 ${G.npcs.length}）==`);
console.log(`${pad('函数', 26)}${padl('avg ms', 10)}${padl('p95 ms', 10)}${padl('ms/step', 10)}`);
for (let i = 0; i < names.length; i++) {
  const n = names[i];
  console.log(`${pad(n, 26)}${padl(avg(samples[n]).toFixed(4), 10)}${padl(p95(samples[n]).toFixed(4), 10)}${padl(amortized[i].toFixed(4), 10)}`);
}
console.log(`${pad('合计（每步都跑）', 26)}${padl(avg(total).toFixed(4), 10)}${padl(p95(total).toFixed(4), 10)}${padl(amortizedTotal.toFixed(4), 10)}`);

const LIMIT = 5.0;
const pass = amortizedTotal < LIMIT;
console.log(`\n${pass ? 'PASS' : 'FAIL'} 单步摊薄合计 ${amortizedTotal.toFixed(4)} ms/step < ${LIMIT.toFixed(2)}`);
process.exit(pass ? 0 : 1);
