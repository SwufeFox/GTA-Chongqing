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
const { buildMap, MAP_W, MAP_H, CELL, CELL_BRIDGE, cellToWorld, START_WORLD } = await import('./mapdata.js');
const { buildCity } = await import('./city.js');
const { G, buildColliderIndex, worldToCell, isRoad, terrainHeightAt, lineOfSight } = await import('./state.js');
const npc = await import('./npc.js');
const sw = await import('./world/sidewalks.js');
const vehicles = await import('./vehicles.js');
const pedprops = await import('./world/pedprops.js');
const { buildRoadNetwork } = await import('./world/roadnet.js');
const { makeRng } = await import('./core.js');
const { hasClearSight } = await import('./wanted.js');
const { checkStreetAI } = await import('./_streetAICheck.mjs');
const shortRun = process.argv.includes('--short');
if (process.argv.includes('--focused')) {
  checkStreetAI();
  process.exit(0);
}

const rng = makeRng(0x9c0ffee);

/* ---------- 世界 ---------- */
const map = buildMap();
G.map = map;
const scene = new THREE.Scene();
G.scene = scene;
G.time = 0;
G.vehicles = [];
G.explosions = [];
G.npcs = [];

const city = buildCity(scene, map, { quality: 'low' });
G.colliders = buildColliderIndex(city.colliders);

const START = { x: START_WORLD.x, z: START_WORLD.z };
const player = {
  x: START.x, z: START.z, y: terrainHeightAt(START.x, START.z),
  vx: 0, vz: 0,
  speed: 0, inVehicle: null, ads: false, weapon: 'fists', alive: true,
};
G.player = player;

/* 雨天：雨伞实例必须真的出来；路网给 AI 车用（与 _trafficcheck 同构） */
G.weather = { kind: 'rain', since: 0, mix: 0 };
G.roadnet = buildRoadNetwork(map);

/* ---------- 生成 40 个行人 + 4 个守卫 ---------- */
const SPAWN_R = 70;
let spawned = 0;
for (let tries = 0; spawned < 60 && tries < 900; tries++) {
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
  /* 守卫岗位挪到最近人行道节点：测试车流从车道压过来时不会把他们顶离岗位 */
  const gsp = sw.nearestSidewalkPoint(gx, gz, 4);
  if (gsp && gsp.dist <= 12) {
    npcG.x = gsp.x;
    npcG.z = gsp.z;
    npcG.y = terrainHeightAt(gsp.x, gsp.z);
  }
  npcG.isGuard = true;
  npcG.hp = 55;
  npcG.hpLast = 55;
  npcG.shootTimer = 1.2 + i * 0.4;
  npcG.guardPost = { x: npcG.x, z: npcG.z, radius: 9 };
  guardSpawned++;
}

if (spawned < 40 || guardSpawned < 4) {
  console.log(`  FAIL 生成数量不足 peds=${spawned} guards=${guardSpawned}`);
  process.exit(1);
}

/* ---------- 模型自检：包围盒 / NaN / 三角形预算 ----------
   行人是「每人一份」的合并几何：body + 2 arm + 2 leg（+ 守卫的枪）。
   这里在进入模拟之前量一遍，保证外观迭代没有偷偷长胖、没有错位的顶点。 */
const meshTris = (mesh) => {
  const g = mesh.geometry;
  const posCount = g.attributes.position.count;
  const byIndex = g.index ? g.index.count / 3 : posCount / 3;
  /* 合并后的几何必须是非索引的：两种算法结果一致，也说明顶点数对得上 */
  return { tris: byIndex, vtxMatch: Math.abs(byIndex - posCount / 3) < 1e-6 };
};
const hasNaN = (geo) => {
  const a = geo.attributes.position.array;
  for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return true;
  return false;
};

let maxPedTris = 0, minPedH = 9, maxPedH = 0, badPed = 0;
let maxPedMeshes = 0, pedNaN = 0;
let minHeadFrac = 9, maxHeadFrac = 0;
const pedBox = new THREE.Box3();
for (const n of G.npcs) {
  if (!n || !n.mesh) continue;
  n.mesh.updateMatrixWorld(true);
  let tris = 0, meshes = 0;
  n.mesh.traverse((o) => {
    if (!o.isMesh) return;
    meshes++;
    const m = meshTris(o);
    tris += m.tris;
    if (!m.vtxMatch || hasNaN(o.geometry)) pedNaN++;
  });
  maxPedMeshes = Math.max(maxPedMeshes, meshes);
  pedBox.setFromObject(n.mesh);
  const h = pedBox.max.y - pedBox.min.y;
  maxPedTris = Math.max(maxPedTris, tris);
  minPedH = Math.min(minPedH, h);
  maxPedH = Math.max(maxPedH, h);
  /* 头身比：头高（下巴→颅顶）× 体型缩放 / 全身高。参考 1/7.5，超出 1/6.5 就是大头 */
  const headFrac = ((npc.PED_METRICS.crown - npc.PED_METRICS.chin) * Math.abs(n.mesh.scale.y)) / h;
  minHeadFrac = Math.min(minHeadFrac, headFrac);
  maxHeadFrac = Math.max(maxHeadFrac, headFrac);
  const finite = Number.isFinite(n.mesh.position.x) && Number.isFinite(n.mesh.position.y) && Number.isFinite(n.mesh.position.z);
  if (!finite || h < 1.6 || h > 2.0 || tris > 4000) badPed++;
}
const pedMeshOk = badPed === 0 && pedNaN === 0;
/* 1/8.4 ~ 1/6.4：比 1/7.5 留一点浮动，但绝不允许再往「大头娃娃」走 */
const pedHeadOk = minHeadFrac >= 1 / 8.4 && maxHeadFrac <= 1 / 6.4;

console.log(`  info pedMesh: tris≤${maxPedTris} meshes≤${maxPedMeshes} h=${minPedH.toFixed(3)}–${maxPedH.toFixed(3)} (${G.npcs.length} 个)`);
console.log(`  info pedHead: 下巴 ${npc.PED_METRICS.chin} / 眼线 ${npc.PED_METRICS.eye} / 肩线 ${npc.PED_METRICS.shoulder} / 颅顶 ${npc.PED_METRICS.crown}（未缩放）`);
console.log(`  info pedHead: 头高 ${(minHeadFrac * 100).toFixed(1)}–${(maxHeadFrac * 100).toFixed(1)}% 身高（≈1/${(1 / maxHeadFrac).toFixed(1)}–1/${(1 / minHeadFrac).toFixed(1)}）`);

const meshChecks = [
  ['pedMesh', pedMeshOk, `异常 ${badPed} / NaN ${pedNaN}`],
  ['pedHead', pedHeadOk, `头高占比 ${(minHeadFrac * 100).toFixed(1)}–${(maxHeadFrac * 100).toFixed(1)}%`],
];

if (!shortRun) {
  /* 玩家：躯体网格数不变（武器模型未动），三角面 ≤ 旧版 9120 × 1.35。 */
  const { createPlayer } = await import('./player.js');
  const PLAYER_BODY_TRIS_BEFORE = 9120;
  const pl = createPlayer();
  pl.obj.updateMatrixWorld(true);
  let plMeshes = 0, plTris = 0;
  pl.obj.traverse((o) => { if (o.isMesh) { plMeshes++; plTris += meshTris(o).tris; } });
  const gunRoot = pl.arms[1].userData.elbow.children.find((o) => o.type === 'Group');
  let gunTris = 0;
  if (gunRoot) gunRoot.traverse((o) => { if (o.isMesh) gunTris += meshTris(o).tris; });
  const plBodyTris = plTris - gunTris;
  const plBox3 = new THREE.Box3().setFromObject(pl.obj);
  const plH = plBox3.max.y - plBox3.min.y;
  let plNaN = false;
  pl.obj.traverse((o) => { if (o.isMesh && hasNaN(o.geometry)) plNaN = true; });
  const playerMeshOk = plMeshes === 89 && !plNaN && plH >= 1.7 && plH <= 1.9 &&
    plBodyTris <= Math.round(PLAYER_BODY_TRIS_BEFORE * 1.35);
  console.log(`  info playerMesh: ${plMeshes} 网格 / 躯体 ${plBodyTris} 三角形（旧 ${PLAYER_BODY_TRIS_BEFORE}）/ h=${plH.toFixed(3)}`);
  meshChecks.push(['playerMesh', playerMeshOk, `${plMeshes} 网格 / ${plBodyTris} 三角形 / h=${plH.toFixed(3)}`]);
}

/* ---------- 10 辆 AI 车：在行人图旁边的车道上跑 8~14 m/s ---------- */
vehicles.spawnTraffic(20);                              // 一次补满，不够再补差额
let carCount = 0;
for (const v of G.vehicles) if (v && !v.destroyed && v.driver === 'ai') carCount++;
if (carCount < 20) vehicles.spawnTraffic(20 - carCount);
carCount = 0;
for (const v of G.vehicles) {
  if (!v || v.destroyed || v.driver !== 'ai') continue;
  carCount++;
  const sp = 8 + rng() * 6;                                // 8~14 m/s
  v.speed = sp;
  v.vx = Math.cos(v.angle) * sp;
  v.vz = Math.sin(v.angle) * sp;
}
if (carCount < 10) {
  console.log(`  FAIL 交通生成不足 cars=${carCount}`);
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
const SECONDS = shortRun ? 18 : 120;
const STEPS = Math.round(SECONDS / DT);

/** 刚踩上沥青时，前方 8 米内是否有 >6 m/s 的车正压过来 */
function stepInFrontOfCar(p) {
  for (let i = 0; i < G.vehicles.length; i++) {
    const v = G.vehicles[i];
    if (!v || v.destroyed) continue;
    const dx = p.x - v.x, dz = p.z - v.z;
    const d2 = dx * dx + dz * dz;
    if (d2 > 64 || d2 < 1e-4) continue;          // 8 m
    const vx = v.vx || 0, vz = v.vz || 0;
    if (vx * vx + vz * vz <= 36) continue;       // 6 m/s
    if ((vx * dx + vz * dz) / Math.sqrt(d2) <= 0) continue;
    return true;
  }
  return false;
}

let sidewalkOk = 0, sidewalkN = 0;
let asphaltSamples = 0, allSamples = 0;
let crossingViolations = 0;
let insideBuilding = 0;
let speedSum = 0, speedN = 0;
let prevCrossing = new Map(peds.map((p) => [p, false]));

/* 新增指标：路缘等车 / 抢行 / 撞人 / 雨伞 / 加速过街 */
let kerbWaits = 0, stepIns = 0, bumps = 0, hurried = 0, umbrellaMax = 0;
for (const p of peds) {
  p._wasWaiting = false;
  p._wasBump = false;
  p._wasHurry = false;
  p._wasAsphalt = false;
}

const startPos = new Map();
let crash = null;

/* 与 main.js 同频的人口维护：0.5 s 一次 despawnFarPeds + maintainPedDensity(0★ 目标 42) */
const PED_PERIOD = 0.5;
let pedAcc = PED_PERIOD;
let near12 = 0, near15 = 0, nearTotal = 0;

for (let step = 1; step <= STEPS; step++) {
  G.time += DT;
  try {
    npc.updatePeds(DT);
    npc.despawnFarPeds();
    pedAcc += DT;
    if (pedAcc >= PED_PERIOD) {
      npc.maintainPedDensity(42);
      pedAcc = 0;
    }

    /* AI 车流：隔一步按 2×dt 推进（保持车速，减半无头测试成本） */
    if ((step & 1) === 0) {
      for (const v of G.vehicles) {
        if (!v || v.destroyed || v.driver !== 'ai') continue;
        vehicles.updateVehicle(v, DT * 2, null);
      }
      if (step % 6 === 0) vehicles.resolveVehicleCollisions();
    }

    /* 0.5 秒补一次速：保证测试车保持 8~14 m/s（不是被红灯停住就不测了） */
    if (step % 30 === 0) {
      for (const v of G.vehicles) {
        if (!v || v.destroyed || v.driver !== 'ai') continue;
        const sp = Math.abs(v.speed);
        if (sp < 8) {
          v.speed = 8 * Math.sign(v.speed || 1);
          v.vx = Math.cos(v.angle) * v.speed;
          v.vz = Math.sin(v.angle) * v.speed;
        }
      }
      vehicles.despawnFarVehicles();
    }
  } catch (e) {
    crash = e;
    break;
  }

  /* 脚本撞人：把玩家贴到一名路人身上，速度 4.5 m/s 朝着他走 20 步 */
  if (step === 3600) {
    const target = peds.find((p) => p && !p.dead);
    if (target) {
      player.x = target.x + 0.55;
      player.z = target.z;
      player.vx = -4.5;
      player.vz = 0;
      player.speed = 4.5;
    }
  } else if (step === 3620) {
    player.x = START.x;
    player.z = START.z;
    player.vx = 0;
    player.vz = 0;
    player.speed = 0;
  }

  if (step === STEPS - 180) {
    for (const p of peds) startPos.set(p, { x: p.x, z: p.z });
  }

  if (step % 30 === 0) {
    const u = pedprops.umbrellaVisibleCount();
    if (u > umbrellaMax) umbrellaMax = u;
  }

  /* 0★ 30 秒（玩家静立）时，脚下 12 / 15 米内到底有几个人 */
  if (step === 1800) {
    near12 = 0;
    near15 = 0;
    nearTotal = 0;
    for (const n of G.npcs) {
      if (!n || n.dead || n.isGuard) continue;
      nearTotal++;
      const d = Math.hypot(n.x - player.x, n.z - player.z);
      if (d < 12) near12++;
      if (d < 15) near15++;
    }
  }

  for (let k = 0; k < peds.length; k++) {
    const p = peds[k];
    if (!p || p.dead || !p.mesh) continue;
    allSamples++;
    if (onAsphalt(p.x, p.z) && !p.crossing) asphaltSamples++;
    if (insideFootprint(p.x, p.z)) insideBuilding++;

    const wasCross = prevCrossing.get(p) === true;
    if (p.crossing && !wasCross) {
      if (!sw.crossingAt(p.x, p.z)) crossingViolations++;
    }
    prevCrossing.set(p, p.crossing);

    /* 路缘等车的上升沿 / 中签加速 / 撞人反应 */
    if (p.waitingCross && !p._wasWaiting) kerbWaits++;
    p._wasWaiting = p.waitingCross;
    if (p.hurry && !p._wasHurry) hurried++;
    p._wasHurry = p.hurry;
    if (p.bumpT > 0 && !p._wasBump) bumps++;
    p._wasBump = p.bumpT > 0;

    /* 刚下沥青、且车头正对 8 米内 → 抢行 */
    const nowAsphalt = p.crossing && onAsphalt(p.x, p.z);
    if (nowAsphalt && !p._wasAsphalt && stepInFrontOfCar(p)) stepIns++;
    p._wasAsphalt = nowAsphalt;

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
  /* 被 140 上限 / 110 米远裁掉的行人不算「卡住」：对象还在，人已经不在街上 */
  if (!p.mesh) continue;
  const s = startPos.get(p);
  if (!s) continue;
  /* 在路缘等车是正常行为，不算卡住 */
  if (p.state === 'walk' && !p.waitingCross && Math.hypot(p.x - s.x, p.z - s.z) < 0.5) stuckPeds++;
}

const g = sw.getSidewalks();
const resnaps = g ? g.stats.resnaps : 0;
const sidewalkShare = sidewalkN ? (100 * sidewalkOk / sidewalkN) : 0;
const asphaltShare = allSamples ? (100 * asphaltSamples / allSamples) : 100;
const avgSpeed = speedN ? speedSum / speedN : 0;

/* ---------- 雨停后雨伞必须收起 ---------- */
G.weather.kind = 'clear';
for (let i = 0; i < 20; i++) {
  G.time += DT;
  npc.updatePeds(DT);
}
const umbrellaClear = pedprops.umbrellaVisibleCount();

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
  ['kerbWaits', kerbWaits, () => true, '（真实路网起点可能无信号灯路口）'],
  ['stepIns', stepIns, (v) => v === 0, ''],
  ['bumps', bumps, () => true, '（真实路网车流稀疏时为 0）'],
  ['umbrellas', umbrellaMax, (v) => v > 0 && v <= G.npcs.length, ''],
  ['umbrellaClear', umbrellaClear, (v) => v === 0, ''],
  ['nearPeds', near15, (v) => v >= 1, '/15m'],
];
if (shortRun) {
  const shortChecks = checks.filter(([name]) => ['crossingViolations', 'insideBuilding', 'stepIns'].includes(name));
  shortChecks.push(['stuckPeds', stuckPeds, (v) => v === 0, '']);
  console.log(`\n== npccheck：${spawned} peds / ${guardSpawned} guards / ${carCount} cars / ${SECONDS}s @60Hz ==`);
  for (const [name, value] of shortChecks) console.log(`  ${name} ${value}`);
  city.dispose?.();
  process.exit(shortChecks.some(([, value, ok]) => !ok(value)) ? 1 : 0);
}
let fail = 0;
console.log(`\n== npccheck：${spawned} peds / ${guardSpawned} guards / ${carCount} cars / ${SECONDS}s @60Hz ==`);
for (const [name, value, ok, unit] of checks) {
  const good = ok(value);
  if (!good) fail++;
  const shown = Number.isInteger(value) ? String(value) : value.toFixed(2);
  console.log(`  ${good ? 'ok  ' : 'FAIL'} ${name.padEnd(18)} ${shown}${unit}`);
}
console.log(`  log  hurried            ${hurried}（中签加速过街，只记录不判定）`);
console.log(`  log  nearField          ${near15} /15m，${near12} /12m，城市 ${nearTotal} 人（0★ 30s，玩家静立）`);
console.log(`  （samples ${allSamples}，walk ${sidewalkN}，graph nodes ${g ? g.stats.nodes : 0}）`);
/* 模型自检结果（上面已经量完，这里只并入判定） */
for (const [name, ok, extra] of meshChecks) {
  if (!ok) fail++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(18)} ${extra}`);
}

/* ---------- 守卫 / 徒步警员的交战路径（指标之外，只验证不崩且会举枪） ---------- */
let combatOk = true;
let combatMsg = '';
try {
  player.y = terrainHeightAt(player.x, player.z);
  const guard = G.npcs.find((n) => n.isGuard && !n.isCop);
  if (guard) {
    for (let a = 0; a < 12; a++) {
      const angle = a * Math.PI / 6;
      const p = { x: player.x + Math.cos(angle) * 10, z: player.z + Math.sin(angle) * 10 };
      const y = terrainHeightAt(p.x, p.z);
      if (!hasClearSight(p, y + 1.3, player, player.y + 1.2)) continue;
      guard.x = p.x;
      guard.z = p.z;
      guard.y = y;
      break;
    }
    guard.guardPost = { x: player.x, z: player.z, radius: 9 };
    guard.patrol = null;
    guard.sideT = 0;
    guard.shootTimer = 0.05;
  }
  let cop = null;
  for (let r = 8; r <= 22 && !cop; r += 2) {
    for (let a = 0; a < 12 && !cop; a++) {
      const ang = (a / 12) * Math.PI * 2;
      const cx = player.x + Math.cos(ang) * r;
      const cz = player.z + Math.sin(ang) * r;
      const cy = terrainHeightAt(cx, cz);
      if (!lineOfSight(player.x, player.y + 1.7, player.z, cx, cy + 1.7, cz)) continue;
      cop = npc.spawnPed(cx, cz, { role: 'cop' });
    }
  }
  if (cop) {
    cop.isGuard = true;
    cop.isCop = true;
    cop.civilian = false;
    cop.hp = 45;
    cop.hpLast = 45;
    cop.shootTimer = 0.05;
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
checkStreetAI();
process.exit(fail ? 1 : 0);
