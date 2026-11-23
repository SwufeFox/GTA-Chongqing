/* ============================================================
   _npccheck.mjs — 行人 / 守卫行为的确定性自检（Node，无 WebGL）
   ------------------------------------------------------------
   构建地图 + 碰撞体，起点附近放 40 个行人和 4 个任务守卫，
   以 60 Hz 模拟 120 秒，统计：
     sidewalkShare      行人样本落在人行道带 1.5 米内的比例（目标 ≥ 90%）
     asphaltShare       非过街时落在沥青上的比例（目标 ≤ 5%）
     crossingViolations 不在路口开始的过街次数（目标 0）
     insideBuilding     行人中心落在碰撞体平面轮廓内的样本数（目标 0）
     stuckPeds          最后 3 秒位移 < 0.5 米的行人数（目标 ≤ 2 / 40）
     resnaps            重吸附总次数（目标 ≤ 20）
     avgSpeed           步行状态的平均速度（目标 1.4–2.1 m/s）
   用法：node js/_npccheck.mjs
   ============================================================ */

/* ---------- 最小 DOM 桩 ---------- */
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

const THREE = await import('../vendor/three.module.js');
const { buildMap, MAP_W, MAP_H, CELL, CELL_BRIDGE, cellToWorld } = await import('./mapdata.js');
const { buildCity } = await import('./city.js');
const { G, buildColliderIndex, worldToCell, isRoad, terrainHeightAt } = await import('./state.js');
const npc = await import('./npc.js');
const sw = await import('./world/sidewalks.js');
const { makeRng } = await import('./core.js');

const rng = makeRng(0x9c0ffee);

/* ---------- 世界 ---------- */
const map = buildMap();
G.map = map;
const scene = new THREE.Scene();
G.scene = scene;
G.renderAlpha = 1;
G.time = 0;
G.vehicles = [];
G.explosions = [];
G.npcs = [];

const city = buildCity(scene, map, { quality: 'low' });
G.colliders = buildColliderIndex(city.colliders);

const START = cellToWorld(58, 58);
const player = {
  x: START.x, z: START.z, y: terrainHeightAt(START.x, START.z),
  speed: 0, inVehicle: null, ads: false, weapon: 'fists', alive: true,
};
G.player = player;

/* ---------- 生成 40 个行人 + 4 个守卫 ---------- */
const SPAWN_R = 46;
let spawned = 0;
for (let tries = 0; spawned < 40 && tries < 400; tries++) {
  const a = rng() * Math.PI * 2;
  const r = 6 + rng() * SPAWN_R;
  const sp = sw.nearestSidewalkPoint(START.x + Math.cos(a) * r, START.z + Math.sin(a) * r, 3);
  if (!sp) continue;
  const ped = npc.spawnPed(sp.x, sp.z);
  if (ped) spawned++;
}

let guardSpawned = 0;
for (let i = 0; i < 4; i++) {
  const a = (i / 4) * Math.PI * 2 + 0.4;
  const r = 29 + i * 1.5;                    // 玩家 > 25 米 → 守卫巡逻
  const gx = START.x + Math.cos(a) * r;
  const gz = START.z + Math.sin(a) * r;
  const npcG = npc.spawnPed(gx, gz, { role: 'guard' });
  if (!npcG) continue;
  npcG.isGuard = true;
  npcG.hp = 55;
  npcG.hpLast = 55;
  npcG.shootTimer = 1.2 + i * 0.4;
  npcG.guardPost = { x: gx, z: gz, radius: 9 };
  guardSpawned++;
}

if (spawned < 40 || guardSpawned < 4) {
  console.log(`  FAIL 生成数量不足 peds=${spawned} guards=${guardSpawned}`);
  process.exit(1);
}

const civilians = () => G.npcs.filter((n) => n && !n.isGuard);
const peds = civilians();                    // 就这 40 个（模拟期间不再刷）
for (const p of peds) { p._cx = p.x; p._cz = p.z; }
const guards = G.npcs.filter((n) => n && n.isGuard && n.guardPost);
for (const gp of guards) { gp._gx = gp.x; gp._gz = gp.z; }
let guardMoved = 0;
let guardLeftPost = 0;

/* ---------- 采样工具 ---------- */
const BAND_TOL = 1.5;           // 人行道带容差（与 sidewalks.js 一致）

/** 世界点是否在沥青上（与 state.js surfaceHeightAt 的路面判定同源） */
function onAsphalt(x, z) {
  const c = worldToCell(x, z);
  if (c.cx < 0 || c.cy < 0 || c.cx >= MAP_W || c.cy >= MAP_H) return false;
  const i = c.cy * MAP_W + c.cx;
  if (!isRoad(c.cx, c.cy)) return false;
  if (map.cells[i] === CELL_BRIDGE) return false;   // 桥面整格沥青，不计
  const ctr = cellToWorld(c.cx, c.cy);
  const dx = Math.abs(x - ctr.x), dz = Math.abs(z - ctr.z);
  const ns = isRoad(c.cx, c.cy - 1) || isRoad(c.cx, c.cy + 1);
  const ew = isRoad(c.cx - 1, c.cy) || isRoad(c.cx + 1, c.cy);
  if (ns && ew) return dx <= 6 || dz <= 6;
  if (ew) return dz <= 6;
  if (ns) return dx <= 6;
  return dx <= 6 || dz <= 6;
}

/** 行人中心是否落在任一碰撞体的平面轮廓内 */
function insideFootprint(x, z) {
  if (!G.colliders) return false;
  const list = G.colliders.query(x, z, 0.05);
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (x > b.x - b.hw && x < b.x + b.hw && z > b.z - b.hd && z < b.z + b.hd) return true;
  }
  return false;
}

/* ---------- 模拟 ---------- */
const DT = 1 / 60;
const SECONDS = 120;
const STEPS = Math.round(SECONDS / DT);

let sidewalkOk = 0, sidewalkN = 0;
let asphaltSamples = 0, allSamples = 0;
let crossingViolations = 0;
let insideBuilding = 0;
let speedSum = 0, speedN = 0;
let prevCrossing = new Map(peds.map((p) => [p, false]));

const startPos = new Map();
let crash = null;

for (let step = 1; step <= STEPS; step++) {
  G.time += DT;
  try {
    npc.updatePeds(DT);
  } catch (e) {
    crash = e;
    break;
  }

  if (step === STEPS - 180) {
    for (const p of peds) startPos.set(p, { x: p.x, z: p.z });
  }

  for (let k = 0; k < peds.length; k++) {
    const p = peds[k];
    if (!p || p.dead) continue;
    allSamples++;
    if (onAsphalt(p.x, p.z) && !p.crossing) asphaltSamples++;
    if (insideFootprint(p.x, p.z)) insideBuilding++;

    const wasCross = prevCrossing.get(p) === true;
    if (p.crossing && !wasCross) {
      if (!sw.crossingAt(p.x, p.z)) crossingViolations++;
    }
    prevCrossing.set(p, p.crossing);

    if (p.state === 'walk' && p.speed > 0.25 && !p.crossing) {
      sidewalkN++;
      if (sw.bandDistance(p.x, p.z) <= BAND_TOL) sidewalkOk++;
      const dx = p.x - p._cx, dz = p.z - p._cz;
      const d = Math.hypot(dx, dz);
      if (d > 1e-5) { speedSum += d / DT; speedN++; }
    }
    p._cx = p.x;
    p._cz = p.z;
  }

  for (let k = 0; k < guards.length; k++) {
    const gp = guards[k];
    if (!gp || gp.dead) continue;
    guardMoved += Math.hypot(gp.x - gp._gx, gp.z - gp._gz);
    gp._gx = gp.x;
    gp._gz = gp.z;
    const gp0 = gp.guardPost;
    if (gp0 && Math.hypot(gp.x - gp0.x, gp.z - gp0.z) > gp0.radius + 1.0) guardLeftPost++;
  }
}

if (crash) {
  console.log(`  FAIL npccheck 抛异常: ${crash.stack || crash.message}`);
  process.exit(1);
}

/* ---------- 卡住 ---------- */
let stuckPeds = 0;
for (const p of peds) {
  if (!p || p.dead) continue;
  const s = startPos.get(p);
  if (!s) continue;
  if (p.state === 'walk' && Math.hypot(p.x - s.x, p.z - s.z) < 0.5) stuckPeds++;
}

const g = sw.getSidewalks();
const resnaps = g ? g.stats.resnaps : 0;
const sidewalkShare = sidewalkN ? (100 * sidewalkOk / sidewalkN) : 0;
const asphaltShare = allSamples ? (100 * asphaltSamples / allSamples) : 100;
const avgSpeed = speedN ? speedSum / speedN : 0;

/* ---------- 判定 ---------- */
const checks = [
  ['sidewalkShare', sidewalkShare, (v) => v >= 90, '%'],
  ['asphaltShare', asphaltShare, (v) => v <= 5, '%'],
  ['crossingViolations', crossingViolations, (v) => v === 0, ''],
  ['insideBuilding', insideBuilding, (v) => v === 0, ''],
  ['stuckPeds', stuckPeds, (v) => v <= 2, `/40`],
  ['resnaps', resnaps, (v) => v <= 20, ''],
  ['avgSpeed', avgSpeed, (v) => v >= 1.4 && v <= 2.1, 'm/s'],
  ['guardsLeftPost', guardLeftPost, (v) => v === 0, ''],
  ['guardPatrol', guardMoved, (v) => v > 8, 'm'],
];
let fail = 0;
console.log(`\n== npccheck：${spawned} peds / ${guardSpawned} guards / ${SECONDS}s @60Hz ==`);
for (const [name, value, ok, unit] of checks) {
  const good = ok(value);
  if (!good) fail++;
  const shown = Number.isInteger(value) ? String(value) : value.toFixed(2);
  console.log(`  ${good ? 'ok  ' : 'FAIL'} ${name.padEnd(18)} ${shown}${unit}`);
}
console.log(`  （samples ${allSamples}，walk ${sidewalkN}，graph nodes ${g ? g.stats.nodes : 0}）`);

/* ---------- 守卫 / 徒步警员的交战路径（指标之外，只验证不崩且会举枪） ---------- */
let combatOk = true;
let combatMsg = '';
try {
  player.y = terrainHeightAt(player.x, player.z);
  const guard = G.npcs.find((n) => n.isGuard && !n.isCop);
  if (guard) {
    guard.x = player.x + 10;
    guard.z = player.z + 2;
    guard.y = terrainHeightAt(guard.x, guard.z);
    guard.guardPost = { x: player.x, z: player.z, radius: 9 };
    guard.patrol = null;
    guard.sideT = 0;
    guard.shootTimer = 0.05;
  }
  const cop = npc.spawnPed(player.x + 5, player.z + 3, { role: 'cop' });
  if (cop) {
    cop.isGuard = true;
    cop.isCop = true;
    cop.civilian = false;
    cop.hp = 45;
    cop.hpLast = 45;
    cop.guardPost = { x: player.x, z: player.z, radius: 30 };
  }
  let copAimed = false;
  let sawSuppress = false;
  for (let i = 0; i < 300; i++) {
    G.time += DT;
    npc.updatePeds(DT);
    if (cop && cop.aiming) copAimed = true;
    if (guard && guard.sideT > 0) sawSuppress = true;
    // 中途打一枪：验证压制 / 借墙分支不崩
    if (i === 120 && guard) { guard.hp -= 10; }
    if (i === 121 && cop) { cop.hp -= 10; }
  }
  if (guard && !guard.aiming) { combatOk = false; combatMsg = 'guard 未进入举枪'; }
  if (guard && !sawSuppress) { combatOk = false; combatMsg += ' guard 中弹未压制'; }
  if (cop && !copAimed) { combatOk = false; combatMsg = (combatMsg || '') + ' cop 未瞄准'; }
} catch (e) {
  combatOk = false;
  combatMsg = e.stack || e.message;
}
if (!combatOk) fail++;
console.log(`  ${combatOk ? 'ok  ' : 'FAIL'} guardCombat        ${combatOk ? '守卫举枪 + 警员点射' : combatMsg}`);

console.log(fail === 0
  ? `PASS npccheck  sidewalk=${sidewalkShare.toFixed(1)}% asphalt=${asphaltShare.toFixed(1)}% crossViol=${crossingViolations} stuck=${stuckPeds} resnaps=${resnaps} speed=${avgSpeed.toFixed(2)}`
  : `FAIL npccheck  ${fail} 项未达标`);

city.dispose?.();
process.exit(fail ? 1 : 0);
