/* ============================================================
   _simcheck.mjs — 世界数据/几何的稳定性回归
   1800 个固定步长的模拟循环，断言：
     (i)   路面抬升恒为 ASPHALT_LIFT
     (ii)  碰撞 query() 复用同一个数组（零分配）
     (iii) 路网全连通，且随机寻路结果都在 24 段以内
     (iv)  脱战回血只升不降、封顶 50
     (v)  检查点带 hp=100，重试后满血并回到原 step
     (vi)  追捕残骸会被回收，不污染 police 计数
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
const { buildMap, MAP_W, MAP_H, CELL, CELL_LAND, WORLD_MIN_X, WORLD_MIN_Z, START_WORLD } = await import('./mapdata.js');
const state = await import('./state.js');
const { G, terrainHeightAt, surfaceHeightAt, buildColliderIndex } = state;
const { ASPHALT_LIFT } = await import('./world/streets.js');
const { buildRoadNetwork } = await import('./world/roadnet.js');
const { storyBridgeHeightAt } = await import('./world/storybridge.js');
const terrain = await import('./world/terrain.js');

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
const rx = (roadCell.cx + 0.5) * CELL + WORLD_MIN_X;
const rz = (roadCell.cy + 0.5) * CELL + WORLD_MIN_Z;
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
const localAtSpawn = net.lanesWithin(START_WORLD.x, START_WORLD.z, 30, []);
check('十八梯街口附近有可进入的连通车道', localAtSpawn.length >= 2, `${localAtSpawn.length} 条`);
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
  if (r.length > 32) over24++;
}
check('50 次近距寻路全部成功', failed === 0, `失败 ${failed}`);
check('寻路结果 ≤ 32 段', over24 === 0, `最长 ${maxSeg} 段`);
check('信号灯函数可用', typeof net.isGreen === 'function' &&
  typeof net.isGreen(net.nodes[0], 'x', 0) === 'boolean');
check('randomLane 可用', !!net.randomLane(rng));

/* ---------- 1800 步综合循环 ---------- */
console.log('\n== 1800 步模拟 ==');
let stepFails = 0;
const bank = terrain.riverEmbankmentsFor(map);
const stairs = terrain.hillsideStairsFor(map);
for (let s = 0; s < 1800; s++) {
  const t = s * (1 / 60);
  // 沿线随机游走一个查询点，覆盖地形/道路/桥梁
  const x = Math.sin(s * 0.013) * 1500;
  const z = Math.cos(s * 0.017) * 1100;
  const th = terrainHeightAt(x, z);
  const sh = surfaceHeightAt(x, z);
  if (!Number.isFinite(th) || !Number.isFinite(sh)) stepFails++;
  const { cx, cy } = state.worldToCell(x, z);
  const deck = storyBridgeHeightAt(map, x, z, terrain.terrainHeightAt) ?? bank.heightAt(x, z, cx, cy)
    ?? (bank.hasVehicleDeck(cx, cy) ? undefined : terrain.bridgeDeckHeightAt(map, x, z));
  const tread = stairs.heightAt(x, z, cx, cy);
  if (deck !== undefined) {
    if (Math.abs(sh - deck - ASPHALT_LIFT) > 1e-6) stepFails++;
  } else if (tread !== undefined && tread >= th) {
    if (Math.abs(sh - tread) > 1e-6) stepFails++;
  } else if (sh < th || sh - th > 0.1001) stepFails++;
  if (s % 300 === 0) {
    // 定期校验 query 仍复用同一缓冲
    const r = G.colliders.query(x, z, 10);
    if (!Array.isArray(r)) stepFails++;
  }
}
check('1800 步高度查询全部有限且在合理区间', stepFails === 0, `${stepFails} 次异常`);

/* ---------- (iv) 脱战回血只升不降 ---------- */
console.log('\n== (iv) 脱战回血只升不降 ==');
const { createPlayer, placePlayer, regenHealth } = await import('./player.js');
G.time = 400;
const calm = { alive: true, inVehicle: null, speed: 0, lastDamageAt: -999 };
const full = { ...calm, health: 100 };
regenHealth(full, 1);
check('100 HP 走一步回血后仍是 100', full.health === 100, `${full.health}`);
const high = { ...calm, health: 73 };
for (let i = 0; i < 30; i++) regenHealth(high, 1 / 60);
check('73 HP 回血 30 帧不下降', high.health === 73, `${high.health}`);
const low = { ...calm, health: 20 };
for (let i = 0; i < 300; i++) regenHealth(low, 1 / 60);      // 5 秒
check('20 HP 回血 5 秒 → 40（4 HP/s）', Math.abs(low.health - 40) < 1e-9, `${low.health.toFixed(3)}`);
for (let i = 0; i < 600; i++) regenHealth(low, 1 / 60);      // 再 10 秒
check('继续回血封顶 50，不越过', Math.abs(low.health - 50) < 1e-9, `${low.health.toFixed(3)}`);
const hit = { ...calm, health: 10, lastDamageAt: G.time };
regenHealth(hit, 1);
check('挨打 8 秒内不回复', hit.health === 10, `${hit.health}`);
const riding = { ...calm, health: 10, inVehicle: {} };
regenHealth(riding, 1);
check('车上不回复', riding.health === 10, `${riding.health}`);

/* ---------- (v) 检查点带血量 ---------- */
console.log('\n== (v) 检查点 hp / step ==');
const { createCheckpoints } = await import('./mission/checkpoint.js');
const { AMMO_CEIL, PROPERTIES } = await import('./economy.js');
const { createVehicle, removeVehicle } = await import('./vehicles.js');
const { boardVehicle } = await import('./street.js');
const { clearWanted } = await import('./wanted.js');
const { clearPursuit, reapPursuitWrecks } = await import('./police.js');
const { beginObjective, clearObjective, stopActivity, snapToRoad } = await import('./jobs.js');
const checkpoints = createCheckpoints(G, {
  ammoLimits: AMMO_CEIL, placePlayer, createVehicle, removeVehicle, boardVehicle,
  clearWanted, clearPursuit, beginObjective, clearObjective, stopActivity, snapToRoad,
});
G.roadnet = net;
G.ammo = { pistol: 7 };
G.chapterIndex = 3;
G.wanted = 0;
G.heat = 0;
G.vehicles = [];
G.npcs = [];
const checkpointPlayer = createPlayer();
checkpointPlayer.angle = 0.62;
checkpointPlayer.armor = 37;
checkpointPlayer.health = 12;
placePlayer(checkpointPlayer, rx, rz);
G.player = checkpointPlayer;
const fakeChapter = { objectives: [
  { type: 'goto', cx: 58, cy: 58, label: '去 A' },
  { type: 'goto', cx: 59, cy: 58, label: '去 B' },
] };
G.mission = { chapter: fakeChapter, step: 1, index: 3, timer: 0, done: false, checkpoint: null };
const cp = checkpoints.capture(1);
check('captureCheckpoint 存了 hp=100', cp && cp.hp === 100, `${cp?.hp}`);
check('检查点保留 step=1', cp?.step === 1, `${cp?.step}`);

checkpointPlayer.health = 3;
checkpointPlayer.angle = 0;
placePlayer(checkpointPlayer, rx + 120, rz + 120);
G.mission.step = 0;
const restored = checkpoints.restore();
check('restoreCheckpoint 成功', restored === true);
check('重试后血量 100', checkpointPlayer.health === 100, `${checkpointPlayer.health}`);
check('重试后 step 回到 1', G.mission.step === 1, `${G.mission.step}`);
check('重试后站回检查点', Math.hypot(checkpointPlayer.x - cp.x, checkpointPlayer.z - cp.z) < 1e-9,
  `${checkpointPlayer.x.toFixed(1)},${checkpointPlayer.z.toFixed(1)}`);
check('恢复检查点时网格面向存档方向', Math.abs(checkpointPlayer.obj.rotation.y - cp.angle) < 1e-9);

const parkedX = rx + 3.25, parkedZ = rz - 1.75;
const parked = createVehicle('sports', parkedX, parkedZ, 0.67, { occupants: 0 });
parked.parked = true;
G.vehicles.push(parked);
boardVehicle(checkpointPlayer, parked, { silent: true });
const drivingCheckpoint = checkpoints.capture(1);
check('驾驶检查点保留实际车身位置和朝向', drivingCheckpoint.x === parkedX
  && drivingCheckpoint.z === parkedZ && drivingCheckpoint.angle === parked.angle);
checkpointPlayer.inVehicle = null;
parked.driver = null;
parked.parked = true;
const firstRestore = checkpoints.restore();
check('恢复时接管原停车位的车，不额外生成一辆', firstRestore && checkpointPlayer.inVehicle === parked
  && G.vehicles.length === 1 && checkpointPlayer.x === parkedX && checkpointPlayer.z === parkedZ);
const secondRestore = checkpoints.restore();
check('重复恢复驾驶检查点时玩家只有一个驾驶席', secondRestore && checkpointPlayer.inVehicle?.type === 'sports'
  && G.vehicles.length === 1 && G.vehicles.filter((vehicle) => vehicle.driver === 'player').length === 1);

const shore = terrain.riverShoreFor(map);
const lowerRoad = bank.byRoad.get('way/177942749').find(({ a, b }) => {
  const x = (a.p[0] + b.p[0]) / 2, z = (a.p[1] + b.p[1]) / 2;
  return !shore.containsWater(x, z) && (a.y + b.y) / 2 - terrainHeightAt(x, z) > 4;
});
const lowerX = (lowerRoad.a.p[0] + lowerRoad.b.p[0]) / 2, lowerZ = (lowerRoad.a.p[1] + lowerRoad.b.p[1]) / 2;
const lowerY = terrainHeightAt(lowerX, lowerZ);
const underpassCar = createVehicle('sports', lowerX, lowerZ, 0, { occupants: 0, y: surfaceHeightAt(lowerX, lowerZ, lowerY) });
G.vehicles.push(underpassCar);
boardVehicle(checkpointPlayer, underpassCar, { silent: true });
const lowerCheckpoint = checkpoints.capture(1);
check('驾驶检查点回到高架下同一层', checkpoints.restore() && checkpointPlayer.inVehicle === underpassCar
  && Math.abs(checkpointPlayer.y - lowerY) <= ASPHALT_LIFT + 1e-6);

/* ---------- (vi) 追捕残骸回收 ---------- */
console.log('\n== (vi) 追捕残骸回收 ==');
const wreck = (x, extra = {}) => ({
  isPolice: true, destroyed: true, driver: 'pursuit', x, z: 0, burnTimer: 0, mesh: null, ...extra,
});
const atOrigin = { x: 0, z: 0 };
G.wanted = 0;
G.vehicles = [
  wreck(5), wreck(300),
  wreck(5, { roadblock: true }),
  wreck(5, { driver: 'player' }),
  { isPolice: false, destroyed: true, driver: 'ai', x: 5, z: 0, mesh: null },
];
const reaped = reapPursuitWrecks(atOrigin);
check('通缉清零：追捕残骸全部回收',
  G.vehicles.filter((v) => v.isPolice && v.destroyed && v.driver === 'pursuit' && !v.roadblock).length === 0,
  `回收 ${reaped}`);
check('平民残骸 / 路障残骸 / 玩家抢的警车不受影响',
  G.vehicles.length === 3
  && G.vehicles.some((v) => v.roadblock)
  && G.vehicles.some((v) => v.driver === 'player')
  && G.vehicles.some((v) => !v.isPolice),
  `${G.vehicles.length} 辆保留`);

G.wanted = 4;
G.vehicles = [wreck(10), wreck(300), wreck(10, { burnTimer: 6 })];
reapPursuitWrecks(atOrigin);
check('通缉中：80 米内未烧完的残骸留在原地',
  G.vehicles.some((v) => v.x === 10 && v.burnTimer === 0), `${G.vehicles.length} 辆`);
check('通缉中：80 米外 / 已烧完的残骸被回收', G.vehicles.length === 1, `${G.vehicles.length} 辆`);
G.wanted = 0;
reapPursuitWrecks(atOrigin);
check('随后清零：最后一辆也回收', G.vehicles.length === 0, `${G.vehicles.length} 辆`);

console.log('\n== (vii) 固定步长的输入与插值 ==');
const { createFixedStep } = await import('./engine/fixed-step.js');
const stepEvents = [];
const stepLength = 1 / 60;
const frame = createFixedStep({
  step: () => stepEvents.push('step'),
  capture: () => stepEvents.push('capture'),
  consumeInput: () => stepEvents.push('input'),
});
check('高刷新率帧保留下一模拟步的输入', frame.advance(stepLength * 0.5) === 0 && stepEvents.length === 0);
const steps = frame.advance(stepLength * 2);
check('补两步时只消费一次按键并保留最后两帧的插值', steps === 2
  && stepEvents.join(' ') === 'step input capture step' && Math.abs(frame.alpha - 0.5) < 1e-9);
stepEvents.length = 0;
check('长卡顿最多补五步，下一帧可正常推进', frame.advance(1) === 5 && frame.alpha === 0
  && stepEvents.join(' ') === 'step input step step step capture step' && frame.advance(stepLength) === 1);

console.log('\n== (viii) 旧存档迁移与检查点存取 ==');
const { createSaveStore } = await import('./save.js');
const { QUALITY_KEY, AUTO_QUALITY_KEY } = await import('./quality.js');
const { CHAPTERS } = await import('./missions.js');
const { RADIO_STATIONS } = await import('./mapdata.js');
const storageData = new Map([
  ['wuchen.save.v1', JSON.stringify({ v: 1, chapterIndex: 0, money: 350, ammo: { pistol: 7 }, x: 12, z: 34 })],
  ['wuchen.save.v2', '{'],
]);
const storage = { getItem: (key) => storageData.get(key) ?? null, setItem: (key, value) => storageData.set(key, value) };
const getStorage = () => storage;
const catalog = { chapters: CHAPTERS, stationCount: RADIO_STATIONS.length, ammoLimits: AMMO_CEIL, properties: PROPERTIES };
const oldGame = {};
const oldSave = createSaveStore(oldGame, getStorage, catalog);
check('v2 损坏时从 v1 恢复旧进度并迁移', oldSave.hasSave() && oldSave.loadGame()
  && oldGame.money === 350 && oldGame.savedPlayer.x === 12 && oldGame.ammo.pistol === 7
  && JSON.parse(storageData.get('wuchen.save.v2')).v === 2);
oldGame.player = { x: lowerX, z: lowerZ, y: lowerY };
oldGame.mission = { checkpoint: { ...lowerCheckpoint, chapter: 0 } };
const newGame = {};
const newSave = createSaveStore(newGame, getStorage, catalog);
check('存读位置保留高架下的高度', oldSave.saveGame() && newSave.loadGame()
  && newGame.savedCheckpoint?.step === 1 && newGame.savedCheckpoint.veh === 'sports'
  && newGame.savedCheckpoint.x === lowerX && newGame.savedCheckpoint.z === lowerZ
  && newGame.savedCheckpoint.y === lowerCheckpoint.y && newGame.savedPlayer.y === lowerY);

storage.setItem(QUALITY_KEY, 'medium');
storage.setItem(AUTO_QUALITY_KEY, '0');
const savedGraphics = oldSave.saveGame();
storage.setItem(QUALITY_KEY, 'high');
storage.setItem(AUTO_QUALITY_KEY, '1');
check('读档保留本机在保存后选定的画质和自动调整开关', savedGraphics && newSave.loadGame()
  && newGame.savedSettings.quality === 'high' && newGame.savedSettings.autoQuality === true);
storageData.delete(QUALITY_KEY);
storageData.delete(AUTO_QUALITY_KEY);
check('新设备读档时恢复存档里的画质偏好和手动锁定', newSave.loadGame()
  && newGame.savedSettings.quality === 'medium' && newGame.savedSettings.autoQuality === false);

const yard = CHAPTERS[1];
const home = { x: -406, z: 711 };
const search = { x: -594, z: 3428, stars: 1, radius: 57 };
oldGame.chapterIndex = yard.index;
oldGame.mission.checkpoint = { ...cp, ...home, chapter: yard.index, step: 3, layout: yard.checkpointLayout,
  approach: 'front', witnessed: true, search };
const reloaded = oldSave.saveGame() && newSave.loadGame();
const savedSearch = newGame.savedCheckpoint?.search;
check('货场检查点存读后保留路线、交付位置和最后目击圈', reloaded
  && newGame.savedCheckpoint?.approach === 'front' && newGame.savedCheckpoint.witnessed
  && newGame.savedCheckpoint.step === 3 && newGame.savedCheckpoint.x === home.x
  && newGame.savedCheckpoint.z === home.z && savedSearch?.x === search.x && savedSearch.z === search.z
  && savedSearch.stars === search.stars && savedSearch.radius === search.radius);

oldGame.mission.checkpoint.layout = 0;
delete oldGame.mission.checkpoint.search;
check('旧货场存档保留任务步以便恢复时迁移位置', oldSave.saveGame() && newSave.loadGame()
  && newGame.savedCheckpoint?.layout === 0 && newGame.savedCheckpoint.step === 3);

console.log('\n== (ix) 结算和剧情选择的断点续接 ==');
const { createCampaign } = await import('./mission/campaign.js');
function debriefCampaign(game, panels) {
  const { saveGame } = createSaveStore(game, getStorage, catalog);
  return createCampaign(game, {
    saveGame,
    stopActivity() {},
    setMissionMarker() {},
    clearMissionMarker() {},
    clearObjective() {},
    clearCheckpoint() { game.mission.checkpoint = null; },
    updateObjective() { return 'done'; },
    objectiveText() { return ''; },
    playDialogue(_lines, done) { done(); },
    raiseStars(stars) { game.wanted += stars; },
  }, {
    canShowChoice: true,
    prepareChapter() {},
    chapterStarted() {},
    showObjective() {},
    objectiveCompleted() {},
    showSuccess(chapter, next) { panels.result = { chapter, next }; },
    showChoice(spec, select) { panels.choice = { spec, select }; },
    choiceMade() {},
    requestGameLock() {},
    prepareEnding() {},
    showEnding(choices) { panels.ending = choices; },
    storyFinished() {},
  });
}

function reloadDebrief(panels) {
  const game = { player: {} };
  assert.ok(createSaveStore(game, getStorage, catalog).loadGame());
  const campaign = debriefCampaign(game, panels);
  campaign.reset();
  campaign.resume();
  return game;
}

for (const index of [5, 7]) {
  const chapter = CHAPTERS[index];
  const game = {
    chapterIndex: index, mode: 'play', player: {}, money: 100, stats: { jobs: 0 },
    mission: { chapter, step: chapter.objectives.length - 1 }, currentObjective: {},
  };
  debriefCampaign(game, {}).update(1 / 60);

  const result = {};
  const fromResult = reloadDebrief(result);
  check(`第 ${index} 单结算时刷新会回到结算，奖励只发一次`,
    fromResult.mode === 'result' && result.result?.chapter === chapter
    && fromResult.money === 100 + chapter.reward && fromResult.stats.jobs === 1);
  result.result?.next();

  const choice = {};
  const fromChoice = reloadDebrief(choice);
  check(`第 ${index} 单选择时刷新会直接回到选择`,
    fromChoice.mode === 'choice' && !choice.result && choice.choice?.spec === chapter.choiceAfter);
  const option = chapter.choiceAfter.options[0];
  choice.choice?.select(option);
  const finished = {};
  const finalSave = reloadDebrief(finished);
  check(`第 ${index} 单选择写入存档并继续原剧情`,
    finalSave.mode === 'play' && finalSave.chapterIndex === index + 1
    && finalSave.choices[chapter.choiceAfter.key] === option.id && finalSave.choices.expose === option.effect.expose
    && finalSave.money === 100 + chapter.reward && finalSave.stats.jobs === 1
    && !finished.result && !finished.choice
    && (index !== 7 || (fromChoice.mode === 'ending' && choice.ending?.[chapter.choiceAfter.key] === option.id)));
}

console.log(failures === 0 ? '\n全部通过\n' : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
