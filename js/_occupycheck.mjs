/* ============================================================
   _occupycheck.mjs — 车内乘员的无头验收
   ------------------------------------------------------------
   建 13 辆载具（轿车 / 出租 / 警车 / 厢货 / 卡车 / 机车 / 越野 / 救护），
   覆盖有司机、玩家驾驶、路边停放、被炸、路障警车、警员下车六种状态，
   然后断言：
     (i)   occupantCounts() 的司机 / 骑手 / 乘客数与规则一致；
     (ii)  每个实例矩阵不含 NaN，且落在对应车的车厢盒内
           （|x| < len/2、|z| < wid/2、座位高度 ≤ 车顶）；
     (iii) 头顶（实例 y + 皮肤包围盒顶 × 缩放）不穿出该车 roofY；
     (iv)  左舵：驾驶位在 +z（车左侧），副驾在 −z；
     (v)   炸毁 / 停放 / 路障 / crewOut 车没有实例，玩家车只有 1 个；
     (vi)  玩家离开 95 m 后全部隐藏，回来再出现。
   用法：node js/_occupycheck.mjs
   ============================================================ */

/* ---------- 最小 DOM 桩（与 _simcheck.mjs 同源） ---------- */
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
globalThis.performance = globalThis.performance || { now: () => Date.now() };

const assert = await import('node:assert/strict');
const THREE = await import('../vendor/three.module.js');
const { buildMap } = await import('./mapdata.js');
const { G } = await import('./state.js');
const { createVehicle } = await import('./vehicles.js');
const { initOccupants, updateOccupants, occupantCounts } = await import('./world/occupants.js');

const t0 = performance.now();

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok   ${name}${extra ? '  ' + extra : ''}`);
  else { console.log(`  FAIL ${name} ${extra}`); failures++; }
};

/* ---------- 世界 ---------- */
G.map = buildMap();
const scene = new THREE.Scene();
G.scene = scene;
G.vehicles = [];
G.npcs = [];
G.helis = [];
G.time = 0;
G.player = { x: 0, z: 0, y: 0, inVehicle: null, alive: true };

/* 12 辆测试车：车型 / 司机 / 特殊状态 / 期望席位 */
const DEFS = [
  { type: 'sedan',     driver: 'ai' },
  { type: 'taxi',      driver: 'ai' },
  { type: 'police',    driver: 'ai' },
  { type: 'van',       driver: 'ai' },
  { type: 'truck',     driver: 'ai' },
  { type: 'moto',      driver: 'ai' },
  { type: 'sedan',     driver: 'ai', destroyed: true },
  { type: 'sedan',     driver: null },                       // 路边停放
  { type: 'sedan',     driver: 'player' },                   // 玩家驾驶
  { type: 'police',    driver: null, roadblock: true },      // 路障：警员全部在车外
  { type: 'police',    driver: 'ai', crewOut: true },        // 已下车：cruiser 是空车
  { type: 'suv',       driver: 'ai' },
  { type: 'ambulance', driver: 'ai' },
];

const list = [];
DEFS.forEach((d, i) => {
  const v = createVehicle(d.type, (i - 5.5) * 8, -3, 0, { driver: d.driver });
  if (d.destroyed) v.destroyed = true;
  if (d.roadblock) { v.roadblock = true; v.driver = null; }
  if (d.crewOut) v.crewOut = true;
  G.vehicles.push(v);
  list.push({ v, def: d });
});

/* ---------- 初始化 + 一帧更新 ---------- */
initOccupants(scene);
updateOccupants();

const layers = {};
for (const name of ['occupants.clothes', 'occupants.skin', 'occupants.legs', 'occupants.hair']) {
  layers[name] = scene.getObjectByName(name);
  check(`${name} 已挂到场景`, !!layers[name], `count=${layers[name] ? layers[name].count : 'n/a'}`);
}
const clothes = layers['occupants.clothes'];
const skin = layers['occupants.skin'];
const legs = layers['occupants.legs'];
const hair = layers['occupants.hair'];

check('instanced 绘制层数 ≤ 4', scene.children.filter((o) => o.isInstancedMesh).length === 4,
  `实得 ${scene.children.filter((o) => o.isInstancedMesh).length}`);

/* 三角面统计（头顶判断也用这个包围盒） */
skin.geometry.computeBoundingBox();
const skinTop = skin.geometry.boundingBox.max.y;
hair.geometry.computeBoundingBox();
const hairTop = hair.geometry.boundingBox.max.y;
const headTop = Math.max(skinTop, hairTop);   // 头发 / 警帽也在车顶之下
for (const [name, mesh] of Object.entries(layers)) {
  const tris = mesh.geometry.attributes.position.count / 3;
  console.log(`  info ${name}: 容量 ${mesh.instanceMatrix.count} / 几何 ${tris} 三角形 / 当前 ${mesh.count} 实例`);
}

/* ---------- 期望值 ---------- */
const expected = {
  drivers: 8,        // 轿车 / 出租 / 警车 / 厢货 / 卡车 / 越野 / 救护 + 玩家车
  riders: 1,         // 机车
  passengers: null,  // 1（正常警车副驾）+ 出租车可能 0 或 1
};
const c0 = occupantCounts();
console.log(`  info occupantCounts: ${JSON.stringify(c0)}`);
check('司机数', c0.drivers === expected.drivers, `${c0.drivers} vs ${expected.drivers}`);
check('骑手数', c0.riders === expected.riders, `${c0.riders} vs ${expected.riders}`);
check('乘客数（正常警车 + 出租车最多 1 名）', c0.passengers === 1 || c0.passengers === 2, `${c0.passengers}`);
const total = c0.drivers + c0.riders + c0.passengers;
check('衣服 / 皮肤实例数 == 乘员总数', clothes.count === total && skin.count === total, `${clothes.count} / ${skin.count} vs ${total}`);
check('头发 / 警帽实例数 == 乘员总数', hair.count === total, `${hair.count} vs ${total}`);
check('骑手腿实例数 == 骑手数', legs.count === c0.riders, `${legs.count} vs ${c0.riders}`);

/* ---------- 逐实例：NaN + 车厢盒 + 车顶 ---------- */
scene.updateMatrixWorld(true);
const mats = [];
for (let i = 0; i < clothes.count; i++) {
  const m = new THREE.Matrix4();
  clothes.getMatrixAt(i, m);
  mats.push(m);
  let finite = true;
  for (let k = 0; k < 16; k++) if (!Number.isFinite(m.elements[k])) finite = false;
  if (!finite) { check(`实例 ${i} 矩阵有限`, false); break; }
}
check('全部实例矩阵无 NaN', mats.length === total && mats.every((m) => m.elements.every(Number.isFinite)));

const hit = new Map();                  // v -> [{x,y,z,scale,yaw}]
const tmp = new THREE.Vector3();
const inv = new THREE.Matrix4();
for (const { v } of list) {
  if (!v.mesh) continue;
  inv.copy(v.mesh.matrixWorld).invert();
  const found = [];
  for (const m of mats) {
    tmp.setFromMatrixPosition(m).applyMatrix4(inv);
    if (Math.abs(tmp.x) <= v.len * 0.5 + 0.02 &&
        Math.abs(tmp.z) <= v.wid * 0.5 + 0.02 &&
        tmp.y > 0.4 && tmp.y < 2.4) {
      // 实例列向量长度 = 座位等比缩放
      const s = Math.hypot(m.elements[0], m.elements[1], m.elements[2]);
      found.push({ x: tmp.x, y: tmp.y, z: tmp.z, s });
    }
  }
  hit.set(v, found);
}

let boxFail = 0, roofFail = 0, sideFail = 0, multiCar = 0;
const ROOF = { sedan: 1.35, sports: 1.08, muscle: 1.25, suv: 1.61, van: 1.90, taxi: 1.35, truck: 2.12, police: 1.35, moto: 1.70, ambulance: 1.90 };
for (const [v, found] of hit) {
  const roof = ROOF[v.type] ?? 1.35;
  for (const f of found) {
    if (Math.abs(f.x) > v.len * 0.5 || Math.abs(f.z) > v.wid * 0.5 || f.y < 0.4 || f.y > roof) boxFail++;
    if (f.y + headTop * f.s > roof + 1e-3) roofFail++;
  }
  if (v.type !== 'moto' && found.length) {
    const left = found.filter((f) => f.z > 0).length;
    if (left !== 1) sideFail++;
  }
}
check('所有实例都在车厢盒内', boxFail === 0, `越界 ${boxFail}`);
check('所有实例头顶低于车顶', roofFail === 0, `穿顶 ${roofFail}`);
check('左舵：每辆车恰好一个坐 +z 的驾驶位', sideFail === 0, `异常 ${sideFail}`);

// 每个实例只能属于一辆车的车厢盒
for (const m of mats) {
  let owners = 0;
  for (const { v } of list) {
    if (!v.mesh) continue;
    inv.copy(v.mesh.matrixWorld).invert();
    tmp.setFromMatrixPosition(m).applyMatrix4(inv);
    if (Math.abs(tmp.x) <= v.len * 0.5 + 0.02 &&
        Math.abs(tmp.z) <= v.wid * 0.5 + 0.02 &&
        tmp.y > 0.4 && tmp.y < 2.4) owners++;
  }
  if (owners !== 1) multiCar++;
}
check('每个乘员只归属一辆车', multiCar === 0, `异常 ${multiCar}`);

/* ---------- 逐车席位规则 ---------- */
const taxiPax = c0.passengers - 1;
for (const { v, def } of list) {
  const found = hit.get(v) || [];
  let want;
  if (def.destroyed) want = 0;
  else if (def.crewOut) want = 0;                 // 警员已经下车：空 cruiser
  else if (def.type === 'moto') want = 1;
  else if (def.roadblock) want = 0;               // 路障：警员全部站在车外
  else if (def.driver === 'player') want = 1;
  else if (def.driver == null) want = 0;
  else if (def.type === 'police') want = 2;
  else if (def.type === 'taxi') want = 1 + taxiPax;
  else want = 1;
  check(`${def.type}${def.destroyed ? '(炸毁)' : def.crewOut ? '(警员下车)' : def.roadblock ? '(路障)' : def.driver == null ? '(停放)' : def.driver === 'player' ? '(玩家)' : ''} 席位 ${want}`,
    found.length === want, `实得 ${found.length}`);
}

/* 两条点名断言：正常警车 2 名乘员；警员下车的 cruiser 必须空车 */
const copNormal = list.find((x) => x.def.type === 'police' && x.def.driver === 'ai' && !x.def.crewOut).v;
const copCrewOut = list.find((x) => x.def.crewOut).v;
check('正常警车 2 名乘员（司机 + 副驾）', (hit.get(copNormal) || []).length === 2,
  `实得 ${(hit.get(copNormal) || []).length}`);
check('crewOut 警车 0 名乘员（警员已在车外）', (hit.get(copCrewOut) || []).length === 0,
  `实得 ${(hit.get(copCrewOut) || []).length}`);

/* 出租车乘客：若存在，应坐在副驾（−z），且与司机同车 */
const taxi = list.find((x) => x.def.type === 'taxi').v;
const taxiSeats = (hit.get(taxi) || []).map((f) => f.z).sort((a, b) => a - b);
if (taxiPax === 1) check('出租车乘客在副驾（−z）', taxiSeats.length === 2 && taxiSeats[0] < 0 && taxiSeats[1] > 0);
else check('出租车只有司机（60% 未命中）', taxiSeats.length === 1 && taxiSeats[0] > 0);

/* 驾驶员在左侧、离车头 0.02·len（货车的驾驶室在前部，单独核对 x 合理） */
const sedan = list.find((x) => x.def.type === 'sedan' && x.def.driver === 'ai').v;
const sedanSeat = (hit.get(sedan) || [])[0];
check('轿车驾驶位局部 z == +0.33·wid', Math.abs(sedanSeat.z - sedan.wid * 0.33) < 1e-6, sedanSeat.z.toFixed(3));
check('轿车驾驶位局部 x == +0.02·len', Math.abs(sedanSeat.x - sedan.len * 0.02) < 1e-3, sedanSeat.x.toFixed(4));

/* ---------- LOD：玩家离开 95 m 后全部隐藏 ---------- */
G.player.x = 500;
updateOccupants();
const far = occupantCounts();
check('95 m 外乘员全部隐藏', far.drivers + far.riders + far.passengers === 0 && clothes.count === 0,
  JSON.stringify(far));
G.player.x = 0;
updateOccupants();
const back = occupantCounts();
check('返回后乘员恢复', back.drivers + back.riders + back.passengers === total, JSON.stringify(back));

/* ---------- 无网格回退姿态：不崩、不改数量 ---------- */
const suv = list.find((x) => x.def.type === 'suv').v;
const keepMesh = suv.mesh;
suv.mesh = null;
const before = occupantCounts();
updateOccupants();
const after = occupantCounts();
suv.mesh = keepMesh;
check('车辆网格缺失时仍按载具状态摆位', after.drivers === before.drivers && after.passengers === before.passengers,
  JSON.stringify(after));

/* ---------- 结果 ---------- */
const ms = Math.round(performance.now() - t0);
console.log(`\n乘员检查：${failures === 0 ? 'PASS' : `FAIL (${failures})`}  ·  ${ms} ms`);
assert.ok(failures === 0, `${failures} 项失败`);
process.exit(0);
