/* ============================================================
   _combatcheck.mjs — 战斗深度自检（Node，无 WebGL）
   ------------------------------------------------------------
   构建地图 + 城市碰撞体，验证：
     · 狙击枪：85 伤害 / 1.2 秒射速 / 200 米射程 / 买枪 10 发弹匣
     · 翻滚：4 米位移（3.7–4.3）、翻滚无敌、1.1 秒冷却
     · 友军火力：警用子弹会打中路人（50% 伤害），跳过开枪者本人
     · 爆炸连锁：3 辆车 6 米间距，中间炸了 1.5 秒内全毁，爆炸 ≤ 3 次
     · 血迹贴花：50 具尸体后 40 个实例池仍 ≤ 40（FIFO）
   用法：node js/_combatcheck.mjs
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

const THREE = await import('../vendor/three.module.js');
const { buildMap, MAP_W, MAP_H, CELL, CELL_LAND, cellToWorld } = await import('./mapdata.js');
const { buildCity } = await import('./city.js');
const { G, buildColliderIndex, worldToCell, isDrivable, terrainHeightAt, surfaceHeightAt } = await import('./state.js');
const combat = await import('./combat.js');
const playerApi = await import('./player.js');
const npc = await import('./npc.js');
const veh = await import('./vehicles.js');
const { boardVehicle } = await import('./street.js');
const { WEAPON_SPECS } = await import('./render/weapons-catalog.js');

let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) console.log(`  ok   ${name}${extra ? '  ' + extra : ''}`);
  else { console.log(`  FAIL ${name} ${extra}`); fail++; }
};

/* ---------- 世界：地图 + 城市 + 碰撞索引 ---------- */
console.log('\n== 构建城市 ==');
const t0 = Date.now();
const map = buildMap();
G.map = map;
const scene = new THREE.Scene();
G.scene = scene;
G.time = 0;
G.npcs = [];
G.vehicles = [];
G.explosions = [];
G.decals = [];
const city = buildCity(scene, map, { quality: 'low' });
G.colliders = buildColliderIndex(city.colliders);
console.log(`  城市 + 碰撞体 ${Date.now() - t0}ms / ${city.colliders.length} 盒`);
combat.initCombat(scene);

/* ---------- 找一段空地做翻滚 / 子弹测试 ---------- */
function findOpenSpot() {
  for (let cy = 2; cy < MAP_H - 2; cy++) {
    for (let cx = 2; cx < MAP_W - 2; cx++) {
      const i = cy * MAP_W + cx;
      if (map.cells[i] !== CELL_LAND) continue;
      if (map.cells[i + 1] !== CELL_LAND) continue;
      const w = cellToWorld(cx, cy);
      const sx = w.x - 2;
      let open = true;
      for (let s = 0; s <= 8 && open; s += 0.8) {
        const px = sx + s, pz = w.z;
        const c = worldToCell(px, pz);
        if (!isDrivable(c.cx, c.cy)) { open = false; break; }
        const list = G.colliders.query(px, pz, 0.7);
        for (let k = 0; k < list.length; k++) {
          const b = list[k];
          if (px > b.x - b.hw && px < b.x + b.hw && pz > b.z - b.hd && pz < b.z + b.hd) { open = false; break; }
        }
      }
      if (open) return { x: sx + 2, z: w.z };
    }
  }
  return { x: 0, z: 0 };
}
const OPEN = findOpenSpot();

/* ---------- 测试用 Input / Canvas / Camera 桩 ---------- */
function makeInput() {
  return {
    keys: new Set(),
    pressed: new Set(),
    mouse: { x: 400, y: 300, dx: 0, dy: 0, down: false, clicked: false, rightDown: false },
    wheel: 0,
    axis() { return { x: 0, y: 0 }; },
    down(...codes) { return codes.some((c) => this.keys.has(c)); },
    hit(...codes) { return codes.some((c) => this.pressed.has(c)); },
    endFrame() { this.pressed.clear(); this.mouse.clicked = false; this.mouse.dx = 0; this.mouse.dy = 0; },
  };
}
const canvas = { width: 800, height: 600 };
const camera = new THREE.PerspectiveCamera(62, 800 / 600, 0.4, 6000);

/* 只带命中/开火回调的最小战斗上下文 */
const ctx = {
  audio: null,
  onShoot: (muzzle, dir, dmg, range) => {
    combat.spawnBullet(muzzle.x, muzzle.y, muzzle.z, dir.x, dir.y, dir.z, dmg, range, true, G.player);
  },
  onShotFired: () => {},
  onPanicPedestrians: npc.panicPedsAround,
  onMelee: () => {},
  onEnterVehicle: () => {},
};

function makePlayer() {
  const p = playerApi.createPlayer();
  p.x = OPEN.x; p.z = OPEN.z;
  p.y = surfaceHeightAt(p.x, p.z);
  p.angle = Math.PI / 2;         // 面朝 +X，翻滚/射击方向固定
  p.grounded = true;
  p.vx = 0; p.vz = 0; p.vy = 0;
  p.weapon = 'fists';
  p.health = 100;
  p.armor = 0;
  p.alive = true;
  p.hurtCooldown = 0;
  G.player = p;
  return p;
}

/* ============================================================
   1) 狙击枪
   ============================================================ */
console.log('\n== 狙击枪 ==');
const sniper = playerApi.WEAPONS.sniper;
ok('sniper.dmg === 85', sniper && sniper.dmg === 85, `${sniper?.dmg}`);
ok('sniper.range === 200', sniper && sniper.range === 200, `${sniper?.range}`);
ok('sniper.rate === 1.2 / auto === false', sniper && sniper.rate === 1.2 && sniper.auto === false);
ok('sniper.spread === 0', sniper && sniper.spread === 0);

const p = makePlayer();
G.npcs = [];
G.vehicles = [];
G.ammo.sniper = 20;
playerApi.setWeapon(p, 'sniper');
/* 枪现在按型号建：槽位决定数值，型号决定手里那把的具体外观 */
ok('装备后挂上具体型号的枪', p.gun.visible === true && !!p.weaponModelId && !!p.weaponModel,
  `${p.weaponModelId}`);
ok('型号来自 120 款枪械库', WEAPON_SPECS.some((s) => s.id === p.weaponModelId));
ok('枪口火光贴着枪口', p.muzzleFlash.position.z > 0.12 && p.muzzleFlash.position.z <= 1.4,
  `${p.muzzleFlash.position.z}`);

/* 150 米外的守卫（抬高到 400 米避免被地形挡住；不跑 updatePeds） */
const guard = npc.spawnPed(OPEN.x + 150, OPEN.z, { role: 'guard' });
guard.isGuard = true;
guard.civilian = false;
guard.x = OPEN.x + 150;
guard.z = OPEN.z;
guard.y = 400;
guard.hp = 1000;
guard.hpLast = 1000;

const input = makeInput();
p.y = 400;
p.grounded = true;
camera.position.set(p.x, 401.6, p.z);
camera.lookAt(guard.x, 401.2, guard.z);
camera.updateMatrixWorld();

function sniperShot() {
  p.y = 400; p.vy = 0; p.grounded = true;
  p.fireCooldown = 0;
  p.hurtCooldown = 0;
  input.pressed.clear();
  input.mouse.clicked = true;
  playerApi.updatePlayer(p, 1 / 60, input, camera, canvas, ctx);
  input.mouse.clicked = false;
}
function runBullets(steps = 80) {
  for (let s = 0; s < steps; s++) combat.updateBullets(1 / 60);
}
function runEffects(steps = 30) {
  for (let s = 0; s < steps; s++) combat.updateEffects(1 / 60);
}

const ammo0 = G.ammo.sniper;
sniperShot();
ok('开一枪消耗 1 发', G.ammo.sniper === ammo0 - 1, `${ammo0} → ${G.ammo.sniper}`);
runBullets();
ok('85 伤害结算（1000 → 915）', Math.abs(guard.hp - 915) < 1e-6, `hp=${guard.hp}`);
ok('150 米命中（射程 200）', guard.hp < 1000);

guard.hp = 55;
guard.hpLast = 55;
sniperShot();
runBullets();
ok('55 HP 守卫一枪毙命', guard.dead === true, `hp=${guard.hp}`);

for (let shot = 2; shot < 8; shot++) { sniperShot(); }
ok('8 发共扣 8 发弹药', G.ammo.sniper === 20 - 8, `${G.ammo.sniper}`);
runEffects(20);
for (const b of G.bulletPool) { b.alive = false; b.mesh.visible = false; }

/* ============================================================
   2) 翻滚
   ============================================================ */
console.log('\n== 翻滚 ==');
G.npcs = [];
G.vehicles = [];
G.colliders = null;                  // 空旷地：主要验证位移/无敌/冷却
const rp = makePlayer();
rp.x = OPEN.x; rp.z = OPEN.z;
rp.y = surfaceHeightAt(rp.x, rp.z);
rp.angle = Math.PI / 2;
rp.health = 100;
rp.lastDamageAt = G.time;      // 关掉脱战回血（它会把 100 压到 50）
const rollInput = makeInput();
rollInput.pressed.add('ControlLeft');
camera.position.set(rp.x - 3, rp.y + 2, rp.z);
camera.lookAt(rp.x, rp.y + 1.2, rp.z);

const rx0 = rp.x, rz0 = rp.z;
let blockedDamage = null;
for (let f = 0; f < 30; f++) {
  if (f === 1) {
    rp.hurtCooldown = 0;
    playerApi.damagePlayer(rp, 40, { audio: null }, 'bullet');
    blockedDamage = rp.health;
  }
  playerApi.updatePlayer(rp, 1 / 60, rollInput, camera, canvas, { ...ctx, onShoot: () => {} });
  rollInput.pressed.clear();
}
const dist = Math.hypot(rp.x - rx0, rp.z - rz0);
ok('翻滚位移 3.7–4.3 米', dist >= 3.7 && dist <= 4.3, `${dist.toFixed(3)}m`);
ok('damagePlayer 在翻滚中零伤害', blockedDamage === 100, `hp=${blockedDamage}`);
ok('翻滚结束清空 roll', rp.roll === null);
ok('1.1 秒内第二次翻滚被忽略', playerApi.startRoll(rp, 1, 0) === false, `cd=${rp.rollCd.toFixed(2)}`);

/* 翻滚中的子弹：0 伤害 */
const bulletInput = makeInput();
const bp = makePlayer();
bp.angle = Math.PI / 2;
G.colliders = null;
G.npcs = [];
const healthBefore = bp.health;
G.onPlayerDamaged = (dmg, src, hx, hz) => playerApi.damagePlayer(bp, dmg, { hitX: hx, hitZ: hz }, src);
playerApi.startRoll(bp, 1, 0);
combat.spawnBullet(bp.x - 4, bp.y + 1.2, bp.z, 1, 0, 0, 20, 50, false, null);
for (let s = 0; s < 4; s++) combat.updateBullets(1 / 60);
ok('翻滚中子弹命中 0 伤害', bp.health === healthBefore, `hp=${bp.health}`);
G.onPlayerDamaged = (dmg, src, hx, hz) => playerApi.damagePlayer(bp, dmg, { hitX: hx, hitZ: hz }, src);

/* ============================================================
   3) 友军火力
   ============================================================ */
console.log('\n== 友军火力 ==');
G.colliders = null;
G.vehicles = [];
const victim = {
  x: 0, z: 0, y: 400, hp: 100, dead: false, state: 'walk', civilian: false,
  isGuard: false, isCop: false, radius: 0.34, knockVx: 0, knockVz: 0, hitStun: 0,
};
const owner = {
  x: 0, z: -3, y: 400, hp: 100, dead: false, state: 'walk', civilian: false,
  isGuard: false, isCop: false, radius: 0.34, knockVx: 0, knockVz: 0, hitStun: 0,
};
G.npcs = [owner, victim];
/* 第一颗：从 owner 身体里射出，第一命中点就是 owner → 跳过，继续打中后面的 victim */
combat.spawnBullet(0, 401.2, -3, 0, 0, 1, 20, 60, false, owner);
for (let s = 0; s < 12; s++) combat.updateBullets(1 / 60);
ok('跳过开枪者（owner 不掉血）', owner.hp === 100, `hp=${owner.hp}`);
ok('路人吃 50% 伤害（100 → 90）', Math.abs(victim.hp - 90) < 1e-6, `hp=${victim.hp}`);

/* 第二颗：owner 与 victim 交换伤害源，验证第一命中就停 */
victim.hp = 100;
owner.hp = 100;
combat.spawnBullet(0, 401.2, 2, 0, 0, -1, 20, 60, false, victim);
for (let s = 0; s < 12; s++) combat.updateBullets(1 / 60);
ok('开枪者本人永远不挨自己的子弹', victim.hp === 100, `hp=${victim.hp}`);

/* 友军误杀不记玩家通缉：警员自己的子弹打死路人 → wanted/heat 不变 */
G.wanted = 0;
G.heat = 0;
const cop = {
  x: 0, z: -2, y: 400, hp: 100, dead: false, state: 'walk', civilian: false,
  isGuard: false, isCop: true, angle: 0, radius: 0.34, knockVx: 0, knockVz: 0, hitStun: 0,
};
const civ = {
  x: 0, z: 0, y: 400, hp: 20, dead: false, state: 'walk', civilian: true,
  isGuard: false, isCop: false, angle: 0, radius: 0.34, knockVx: 0, knockVz: 0, hitStun: 0,
};
G.npcs = [cop, civ];
combat.spawnBullet(0, 401.2, -2, 0, 0, 1, 100, 60, false, cop);
for (let s = 0; s < 12; s++) combat.updateBullets(1 / 60);
ok('警员误杀路人：路人死亡', civ.dead === true, `hp=${civ.hp}`);
ok('警员误杀不记通缉（wanted/heat 不变）', G.wanted === 0 && G.heat === 0, `wanted=${G.wanted} heat=${G.heat}`);

/* 玩家自己打死路人（有警员目击）→ 通缉照常上升 */
G.wanted = 0;
G.heat = 0;
const witnessedX = OPEN.x + 3, witnessedZ = OPEN.z;
const witnessedY = surfaceHeightAt(witnessedX, witnessedZ);
const cop2 = {
  x: witnessedX - 1.5, z: witnessedZ + 2, y: surfaceHeightAt(witnessedX - 1.5, witnessedZ + 2),
  hp: 100, dead: false, state: 'walk', civilian: false,
  isGuard: false, isCop: true, angle: Math.atan2(1.5, -2), radius: 0.34,
  knockVx: 0, knockVz: 0, hitStun: 0,
};
const civ2 = {
  x: witnessedX, z: witnessedZ, y: witnessedY, hp: 20, dead: false, state: 'walk', civilian: true,
  isGuard: false, isCop: false, angle: 0, radius: 0.34, knockVx: 0, knockVz: 0, hitStun: 0,
};
G.npcs = [cop2, civ2];
combat.spawnBullet(witnessedX - 2, witnessedY + 1.2, witnessedZ, 1, 0, 0, 30, 60, true, G.player);
for (let s = 0; s < 12; s++) combat.updateBullets(1 / 60);
ok('玩家误杀：路人死亡', civ2.dead === true, `hp=${civ2.hp}`);
ok('玩家开枪仍会升星', G.wanted >= 1 && G.heat > 0, `wanted=${G.wanted} heat=${G.heat}`);
G.wanted = 0;
G.heat = 0;

/* (a) 警员子弹打爆民车 + 连锁炸死路人 → 玩家不通缉 */
G.wanted = 0;
G.heat = 0;
const carA = veh.createVehicle('sedan', 0, 0, 0, { hp: 10 });
carA.x = 0; carA.z = 0; carA.y = 400;
const copA = {
  x: 4, z: 0, y: 400, hp: 1000, dead: false, state: 'walk', civilian: false,
  isGuard: false, isCop: true, angle: Math.atan2(-1, 0), radius: 0.34,
  knockVx: 0, knockVz: 0, hitStun: 0,
};
const civA = {
  x: 2, z: 0, y: 400, hp: 20, dead: false, state: 'walk', civilian: true,
  isGuard: false, isCop: false, angle: 0, radius: 0.34, knockVx: 0, knockVz: 0, hitStun: 0,
};
G.vehicles = [carA];
G.npcs = [copA, civA];
combat.spawnBullet(0, 401, -10, 0, 0, 1, 100, 60, false, copA);
for (let s = 0; s < 20; s++) combat.updateBullets(1 / 60);
ok('警员子弹打爆民车', carA.destroyed === true, `hp=${carA.hp}`);
ok('连锁爆炸炸死路人', civA.dead === true, `hp=${civA.hp}`);
ok('非玩家打爆车辆不记通缉', G.wanted === 0 && G.heat === 0, `wanted=${G.wanted} heat=${G.heat}`);

/* (c) 玩家子弹打爆同一类车 → 通缉照常上升 */
G.wanted = 0;
G.heat = 0;
const carB = veh.createVehicle('police', witnessedX, witnessedZ, 0, { hp: 10, y: witnessedY });
const copB = {
  x: witnessedX + 4, z: witnessedZ, y: surfaceHeightAt(witnessedX + 4, witnessedZ),
  hp: 1000, dead: false, state: 'walk', civilian: false,
  isGuard: false, isCop: true, angle: Math.atan2(-1, 0), radius: 0.34,
  knockVx: 0, knockVz: 0, hitStun: 0,
};
G.vehicles = [carB];
G.npcs = [copB];
combat.spawnBullet(witnessedX, witnessedY + 1, witnessedZ - 1.35, 0, 0, 1, 100, 60, true, G.player);
for (let s = 0; s < 20; s++) combat.updateBullets(1 / 60);
ok('玩家打爆警车', carB.destroyed === true, `hp=${carB.hp}`);
ok('玩家打爆车辆会升星', G.wanted >= 1 && G.heat > 0, `wanted=${G.wanted} heat=${G.heat}`);
G.wanted = 0;
G.heat = 0;
console.log('\n== 爆炸连锁 ==');
G.npcs = [];
G.vehicles = [];
G.explosions.length = 0;
G.colliders = null;
const cars = [];
for (let i = 0; i < 3; i++) {
  const v = veh.createVehicle('sedan', OPEN.x + (i - 1) * 6, OPEN.z + 30, 0, { hp: 30 });
  G.vehicles.push(v);
  cars.push(v);
}
const mid = cars[1];
const boom0 = G.explosionCount || 0;
combat.damageVehicle(mid, 999);
ok('中间车立刻爆炸', mid.destroyed === true);
ok('外侧车进入 0.12 秒引信', cars[0].destroyed === true && cars[2].destroyed === true &&
  cars[0].fireFuse > 0 && cars[2].fireFuse > 0, `fuse=${cars[0].fireFuse?.toFixed(2)}`);

let tSim = 0;
let allDeadAt = -1;
const DT = 1 / 60;
while (tSim < 5) {
  tSim += DT;
  G.time += DT;
  for (const v of G.vehicles) veh.updateVehicle(v, DT, null);
  combat.updateEffects(DT);
  if (allDeadAt < 0 && cars.every((v) => v.destroyed && v.burnTimer > 0)) allDeadAt = tSim;
}
const booms = (G.explosionCount || 0) - boom0;
ok('三辆车全部焚毁', cars.every((v) => v.destroyed && v.burnTimer > 0));
ok('1.5 秒内全部焚毁', allDeadAt > 0 && allDeadAt <= 1.5, `${allDeadAt.toFixed(2)}s`);
ok('爆炸次数 ≤ 3', booms <= 3, `${booms} 次`);
ok('5 秒后无失控连锁', booms === 3, `${booms} 次`);
ok('每辆残骸只炸一次（boomCount 1）', cars.every((v) => v.boomCount === 1),
  cars.map((v) => v.boomCount).join(','));
ok('残骸引信已清零且不会重燃', cars.every((v) => !(v.fireFuse > 0)), cars.map((v) => v.fireFuse).join(','));

/* ============================================================
   5) 血迹贴花
   ============================================================ */
console.log('\n== 血迹贴花 ==');
G.vehicles = [];
G.npcs = [];
G.colliders = null;
combat.clearDecals();
let spawned = 0;
for (let i = 0; i < 50; i++) {
  const a = i * 2.399963;
  const r = 4 + (i % 9) * 2.5;
  const ped = npc.spawnPed(OPEN.x + Math.cos(a) * r, OPEN.z + Math.sin(a) * r);
  if (!ped) continue;
  ped.civilian = false;       // 不触发目击报案，只测尸体血迹
  ped.isGuard = false;
  spawned++;
  combat.damageNpc(ped, 999);
}
console.log(`  生成并击毙 ${spawned} 名行人`);
ok('50 名行人全部生成', spawned === 50, `${spawned}`);
ok('血迹池 ≤ 40', G.decals.length <= 40, `${G.decals.length}`);
ok('FIFO 后正好 40 个', G.decals.length === 40, `${G.decals.length}`);
ok('实例索引都在 0..39', G.decals.every((d) => d.index >= 0 && d.index < 40));
combat.clearDecals();
ok('clearDecals 清空逻辑表', G.decals.length === 0);

/* ---------- 山路步态：坡面上一只脚承重时保持世界坐标 ---------- */
{
  const heights = new Float32Array(map.height.length);
  for (let row = 0; row < MAP_H; row++) heights.fill(row * 3, row * MAP_W, (row + 1) * MAP_W);
  G.map = { height: heights, cells: new Uint8Array(heights.length).fill(CELL_LAND), road: new Uint8Array(heights.length) };
  G.npcs = [];
  const walker = makePlayer();
  walker.angle = 0;
  playerApi.placePlayer(walker, 0, 0);
  const walking = makeInput();
  walking.axis = () => ({ x: 0, y: -1 });
  camera.position.set(0, walker.y + 2, -4);
  camera.lookAt(0, walker.y + 1, 0);
  const oldSoles = [new THREE.Vector3(), new THREE.Vector3()];
  const sole = new THREE.Vector3();
  let groundedPairs = 0;
  for (let frame = 0; frame < 100; frame++) {
    playerApi.updatePlayer(walker, 1 / 60, walking, camera, canvas, ctx);
    for (let i = 0; i < 2; i++) {
      walker.legs[i].userData.ankle.localToWorld(sole.set(0, -0.142, 0));
      const residual = Math.abs(sole.y - surfaceHeightAt(sole.x, sole.z));
      if (frame > 12 && residual < 0.025 && sole.distanceTo(oldSoles[i]) < 0.018) groundedPairs++;
      oldSoles[i].copy(sole);
    }
  }
  ok('坡上移动时交替脚掌贴地承重', walker.z > 5 && groundedPairs > 38, `${walker.z.toFixed(2)} m / ${groundedPairs} 次贴地`);
  const punching = makeInput();
  punching.mouse.clicked = true;
  let swings = 0;
  playerApi.updatePlayer(walker, 1 / 60, punching, camera, canvas, { ...ctx, onMelee: () => swings++ });
  ok('空手点击仍触发挥拳', swings === 1 && walker.punchTimer > 0);

  walking.keys.add('ShiftLeft');
  for (let frame = 0; frame < 34; frame++) playerApi.updatePlayer(walker, DT, walking, camera, canvas, ctx);
  walking.axis = () => ({ x: 0, y: 1 });
  const turnStart = walker.z;
  let brake = 0;
  for (let frame = 0; frame < 8; frame++) {
    playerApi.updatePlayer(walker, DT, walking, camera, canvas, ctx);
    brake = Math.max(brake, walker.motion.brake);
  }
  const carriedForward = walker.z > turnStart + 0.3;
  for (let frame = 0; frame < 55; frame++) playerApi.updatePlayer(walker, DT, walking, camera, canvas, ctx);
  ok('冲刺反向先刹步，再转身加速', carriedForward && brake > 0.5 && walker.vz < -6 && Math.cos(walker.angle) < -0.9);

  G.colliders = buildColliderIndex([{ x: walker.x, z: walker.z - 1.3, hw: 2, hd: 0.1 }]);
  let impact = 0;
  for (let frame = 0; frame < 12; frame++) {
    playerApi.updatePlayer(walker, DT, walking, camera, canvas, ctx);
    impact = Math.max(impact, walker.motion.impact);
  }
  const stoppedAtWall = Math.abs(walker.vz) < 0.01;
  const idleAfterImpact = makeInput();
  for (let frame = 0; frame < 35; frame++) playerApi.updatePlayer(walker, DT, idleAfterImpact, camera, canvas, ctx);
  ok('撞墙吸收法向速度并恢复落脚', impact > 0.5 && stoppedAtWall && walker.motion.impact < 0.02 &&
    walker.footGait.feet.every((foot) => foot.planted));
  G.colliders = null;
  G.map = map;

  /* ---------- 车辆交接：可见进出、门状态、取消及高速跳车 ---------- */
  const actor = walker;
  const idle = makeInput();
  const doorSounds = [];
  let entered = 0, exited = 0;
  const transferCtx = {
    ...ctx,
    audio: { sfx(name) { if (name === 'doorOpen' || name === 'doorClose') doorSounds.push(name); } },
    onEnterVehicle(v) { if (boardVehicle(actor, v, { silent: true })) entered++; },
    onExitVehicle() { exited++; },
  };
  const step = () => playerApi.updatePlayer(actor, DT, idle, camera, canvas, transferCtx);
  const car = veh.createVehicle('sedan', OPEN.x, OPEN.z, 0, { y: surfaceHeightAt(OPEN.x, OPEN.z) });
  G.vehicles = [car];
  const stage = () => playerApi.placePlayer(actor, car.x, car.z - 3.2);
  stage();
  G.colliders = buildColliderIndex([
    { x: car.x, z: car.z - 1.55, hw: 3, hd: 0.16 },
    { x: car.x, z: car.z + 1.55, hw: 3, hd: 0.16 },
  ]);
  ok('两侧车门被堵时拒绝上车', !playerApi.beginVehicleEntry(actor, car) && !actor.entering);
  G.colliders = null;
  const acceptedEntry = playerApi.beginVehicleEntry(actor, car);
  let opened = 0, seatedMotion = false;
  for (let frame = 0; frame < 160 && actor.entering; frame++) {
    step();
    opened = Math.max(opened, car.doorOpen || 0);
    seatedMotion ||= actor.obj.visible && actor.obj.position.z > car.z - car.wid * 0.5;
  }
  ok('车门打开且角色移动到座位后接管车辆', acceptedEntry && opened > 0.95 && seatedMotion &&
    actor.inVehicle === car && entered === 1 && car.doorOpen === 0 && car.doorSide === 0);

  const acceptedExit = playerApi.beginVehicleExit(actor);
  const duplicateExit = playerApi.beginVehicleExit(actor);
  let visibleExit = false;
  for (let frame = 0; frame < 100 && actor.exiting; frame++) {
    step();
    visibleExit ||= actor.inVehicle === car && actor.obj.visible && car.doorOpen > 0.5;
  }
  ok('普通下车先演出再交还驾驶权并关门', acceptedExit && !duplicateExit && visibleExit && exited === 1 &&
    !actor.inVehicle && !car.driver && actor.grounded && car.doorOpen === 0 && car.doorSide === 0 &&
    doorSounds.join() === 'doorOpen,doorClose,doorOpen,doorClose');

  stage();
  playerApi.beginVehicleEntry(actor, car);
  for (let frame = 0; frame < 100 && car.doorOpen < 0.45; frame++) step();
  const openedBeforeCancel = car.doorOpen >= 0.45;
  playerApi.placePlayer(actor, car.x, car.z - 3.2);
  ok('传送取消交接并将门复位', openedBeforeCancel && !actor.entering && car.doorOpen === 0 && car.doorSide === 0);

  boardVehicle(actor, car, { silent: true });
  car.speed = 12;
  const health = actor.health;
  const acceptedJump = playerApi.beginVehicleExit(actor);
  step();
  ok('高速跳车保留惯性及伤害', acceptedJump && !actor.inVehicle && actor.obj.visible &&
    actor.vx > 6 && actor.vy > 0 && actor.health === health - 8 && exited === 2);

  const bridgeX = -1394.61, bridgeZ = 956.17, bridgeAngle = Math.atan2(1081.4, 138.8);
  const bridgeCell = worldToCell(bridgeX, bridgeZ);
  const bridgeY = surfaceHeightAt(bridgeX, bridgeZ);
  const forwardX = Math.cos(bridgeAngle), forwardZ = Math.sin(bridgeAngle);
  const bridgeWalk = makeInput();
  bridgeWalk.axis = () => ({ x: 0, y: -1 });
  G.vehicles = [];
  actor.angle = Math.PI * 0.5 - bridgeAngle;
  playerApi.placePlayer(actor, bridgeX, bridgeZ);
  camera.position.set(bridgeX - forwardX * 4, bridgeY + 2, bridgeZ - forwardZ * 4);
  camera.lookAt(bridgeX, bridgeY + 1, bridgeZ);
  for (let frame = 0; frame < 18; frame++) playerApi.updatePlayer(actor, DT, bridgeWalk, camera, canvas, ctx);
  const walked = Math.hypot(actor.x - bridgeX, actor.z - bridgeZ);
  bridgeWalk.pressed.add('ControlLeft');
  for (let frame = 0; frame < 30; frame++) {
    playerApi.updatePlayer(actor, DT, bridgeWalk, camera, canvas, ctx);
    bridgeWalk.endFrame();
  }
  ok('栅格水面上的桥面可步行和翻滚', !isDrivable(bridgeCell.cx, bridgeCell.cy) && walked > 0.65 &&
    Math.hypot(actor.x - bridgeX, actor.z - bridgeZ) > walked + 3.6 && actor.grounded);

  const bike = veh.createVehicle('moto', bridgeX, bridgeZ, bridgeAngle, { y: bridgeY });
  G.vehicles = [bike];
  playerApi.placePlayer(actor, bridgeX + forwardZ * 1.55, bridgeZ - forwardX * 1.55);
  const acceptedMount = playerApi.beginVehicleEntry(actor, bike);
  for (let frame = 0; frame < 160 && actor.entering; frame++) step();
  const visibleRider = actor.inVehicle === bike && actor.obj.visible;
  const acceptedDismount = playerApi.beginVehicleExit(actor);
  for (let frame = 0; frame < 100 && actor.exiting; frame++) step();
  ok('机车跨骑保持骑手模型可见并正常下车', acceptedMount && visibleRider && acceptedDismount &&
    actor.grounded && actor.obj.visible && !actor.inVehicle && exited === 3 && doorSounds.length === 5);
  veh.removeVehicle(car);
  veh.removeVehicle(bike);
  G.vehicles = [];
}

/* ---------- 枪声使附近行人惊慌：只通知一次，使用第一颗弹丸的枪口位置 ---------- */
{
  const shooter = makePlayer();
  const events = [];
  const firingCtx = {
    onShotFired: () => events.push('shot'),
    onPanicPedestrians: (...args) => events.push(args),
    onShoot: (muzzle) => events.push(muzzle),
  };
  const ray = new THREE.Raycaster(new THREE.Vector3(shooter.x, shooter.y + 1.48, shooter.z), new THREE.Vector3(1, 0, 0));
  G.ammo.shotgun = 1;
  playerApi.setWeapon(shooter, 'shotgun');
  playerApi.fire(shooter, ray, playerApi.WEAPONS.shotgun, firingCtx);
  const [shot, panic, firstMuzzle] = events;
  ok('霰弹 7 颗只触发一次惊慌，半径 25 米、持续 4.5 秒', events.length === 9 && shot === 'shot' &&
    panic?.[0] === firstMuzzle?.x && panic?.[1] === firstMuzzle?.z && panic?.[2] === 25 && panic?.[3] === 4.5);

  events.length = 0;
  shooter.inVehicle = { x: shooter.x, y: shooter.y, z: shooter.z };
  G.ammo.pistol = 1;
  playerApi.setWeapon(shooter, 'pistol');
  const driveBy = makeInput();
  driveBy.mouse.clicked = true;
  playerApi.updateDriveBy(shooter, driveBy, camera, canvas, firingCtx);
  const [drivePanic, driveShot, driveMuzzle] = events;
  ok('车内射击触发惊慌，半径 28 米、持续 4.5 秒', events.length === 3 && driveShot === 'shot' &&
    drivePanic?.[0] === driveMuzzle?.x && drivePanic?.[1] === driveMuzzle?.z && drivePanic?.[2] === 28 && drivePanic?.[3] === 4.5);
}

/* ---------- 结果 ---------- */
const secs = (Date.now() - t0) / 1000;
console.log(`\n耗时 ${secs.toFixed(2)}s`);
ok('运行时间 < 15 秒', secs < 15, `${secs.toFixed(2)}s`);
console.log(fail === 0 ? '\n全部通过\n' : `\n${fail} 项失败\n`);
process.exit(fail ? 1 : 0);
