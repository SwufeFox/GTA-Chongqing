/* ============================================================
   _vehdetail.mjs — 载具模型自检（Node，无 WebGL）
   ------------------------------------------------------------
   载具外观现在来自 160 款车型库（js/render/vehicle-catalog.js）：
   玩法类型（kind）决定手感数值，型号（spec）决定外观与尺寸。
   本检查验收「集成后的运行时契约」：
     · 每个车型都能建出网格，部件齐全（车身 / 玻璃 / 灯组 / 车牌 / 车轮）
     · 车身尺寸与型号规格一致（碰撞盒不能跟外形错位）
     · 轮子贴地、嵌在车身里，轮径与车高比例合理
     · 车门能开合（上下车动画是玩法功能）
     · 材质与几何共享（不多占 draw call），三角形在预算内
     · 释放时释放全部 GPU 资源
   用法：node js/_vehdetail.mjs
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

const t0 = Date.now();

const { createVehicleModel, applyVehicleModelLOD, applyVehicleDoorPose, disposeVehicleModel } = await import('./render/vehicle-model.js');
const THREE = await import('../vendor/three.module.js');
const { G } = await import('./state.js');
const veh = await import('./vehicles.js');
const { VEHICLE_SPECS } = await import('./render/vehicle-catalog.js');

G.scene = new THREE.Scene();

const KINDS = ['sedan', 'sports', 'muscle', 'suv', 'van', 'taxi', 'truck', 'police', 'moto', 'ambulance'];
const BODY_BUDGET = 15000;
const WHEEL_BUDGET = 340;

let fails = 0;
const fail = (msg) => { fails++; console.error('FAIL ' + msg); };

const tris = (geo) => (geo.index ? geo.index.count : geo.attributes.position.count) / 3;

function finiteGeo(geo, tag) {
  const pos = geo.attributes.position;
  const arr = pos.array;
  for (let i = 0; i < arr.length; i++) {
    if (!Number.isFinite(arr[i])) { fail(`${tag}: 顶点 ${i} 非有限数`); return false; }
  }
  return true;
}

/* ---------- 未初始化载具系统时也能独立建网格 ---------- */
{
  const spec = VEHICLE_SPECS.find((s) => s.class === 'truck');
  const standalone = createVehicleModel({
    kind: 'truck', length: spec.lengthM, width: spec.widthM,
    color: 0x222222, roof: 0xeeeeee, isPolice: true, spec,
  });
  const parts = standalone.userData.vparts;
  if (standalone.parent || !parts.sirenGroup || parts.decals.length !== 1) {
    fail('未初始化载具系统时应能独立创建重型警车网格');
  }
  applyVehicleModelLOD(standalone, false, 12, 70, 0);
  if (parts.glass.visible || parts.lights.visible || !parts.wheels.visible || !parts.sirenGroup.visible) {
    fail('中距警车的白天 LOD 异常');
  }
  applyVehicleModelLOD(standalone, false, 22, 70, 0);
  if (!parts.lights.visible) fail('夜间 LOD 缺少中距车灯');
  disposeVehicleModel(standalone);
}

/* ---------- 每个车型的集成契约 ---------- */
const rows = [];
for (const kind of KINDS) {
  const v = veh.createVehicle(kind, 0, 0, 0, { driver: 'ai' });
  const g = v.mesh;
  if (!g) { fail(`${kind}: 没有生成网格`); continue; }
  const ud = g.userData.vparts;
  if (!ud) { fail(`${kind}: 缺少 vparts`); continue; }
  const spec = v.modelSpec;
  if (!spec) { fail(`${kind}: 没有选定型号`); continue; }

  /* 部件齐全（摩托没有车窗玻璃，只有挡风板，不算缺件） */
  if (!ud.glass && kind !== 'moto') fail(`${kind}: 缺少玻璃`);
  if (!ud.lights) fail(`${kind}: 缺少灯组`);
  if (!ud.plate) fail(`${kind}: 缺少车牌`);
  if (!ud.wheels || !ud.wheels.isInstancedMesh) fail(`${kind}: 车轮不是 InstancedMesh`);
  if (ud.decals.length > 1) fail(`${kind}: 贴花 ${ud.decals.length} 块（应 ≤ 1）`);

  /* 车身尺寸跟型号一致：碰撞盒不能跟外形错位 */
  if (Math.abs(v.len - spec.lengthM) > 1e-6) fail(`${kind}: 车身长 ${v.len} 与型号 ${spec.lengthM} 不一致`);
  if (Math.abs(v.wid - spec.widthM) > 1e-6) fail(`${kind}: 车身宽 ${v.wid} 与型号 ${spec.widthM} 不一致`);
  if (Math.abs(v.radius - spec.lengthM * 0.42) > 1e-6) fail(`${kind}: 碰撞半径与车长不成比例`);

  /* 车轮：实例数对、贴地、嵌在车身里 */
  const expectWheels = spec.wheelCount;
  if (ud.wheels && ud.wheels.count !== expectWheels) {
    fail(`${kind}: 轮子实例 ${ud.wheels.count}（应为 ${expectWheels}）`);
  }
  const wheelTris = ud.wheels ? tris(ud.wheels.geometry) : -1;
  if (wheelTris < 0 || wheelTris > WHEEL_BUDGET) fail(`${kind}: 单轮 ${wheelTris} 三角形（预算 ${WHEEL_BUDGET}）`);
  const slots = ud.wheelSlots || [];
  for (const slot of slots) {
    if (Math.abs(slot.y - spec.wheelR) > 1e-6) fail(`${kind}: 轮轴高度 ${slot.y} 与轮径 ${spec.wheelR} 不一致`);
    /* 本模块的轮位约定：x = 前后（车长方向）、z = 左右（车宽方向） */
    if (Math.abs(slot.x) > spec.lengthM * 0.5 + 0.05) fail(`${kind}: 轮位纵向 ${slot.x} 超出车长`);
    if (Math.abs(slot.z) > spec.widthM * 0.5 + 0.05) fail(`${kind}: 轮位横向 ${slot.z} 超出车宽`);
  }
  /* 前轮必须比后轮靠前（车头 +X） */
  const frontZ = Math.max(...slots.filter((s) => s.front).map((s) => s.x));
  const rearZ = Math.min(...slots.filter((s) => !s.front).map((s) => s.x));
  if (slots.length && frontZ <= rearZ) fail(`${kind}: 前轮位置 ${frontZ} 未超过后轮 ${rearZ}`);
  /* 轮胎必须触地 */
  if (slots.length) {
    const lowest = Math.min(...slots.map((s) => s.y - spec.wheelR));
    if (Math.abs(lowest) > 0.02) fail(`${kind}: 轮胎离地 ${lowest.toFixed(3)} m`);
  }
  /* 轮距贴合：轮胎不能整个悬在车身外 */
  if (slots.length && ud.axleBodyHalf) {
    const track = Math.max(...slots.map((s) => Math.abs(s.z)));
    const tube = ud.wheelTube || 0;
    if (track + tube > ud.axleBodyHalf + 0.02) {
      fail(`${kind}: 轮距 ${track.toFixed(3)} + 胎壁 ${tube.toFixed(3)} 超出车身半宽 ${ud.axleBodyHalf.toFixed(3)}`);
    }
  }

  /* 三角形预算 + 顶点有限 */
  const meshes = g.children.filter((o) => o.isMesh && !o.isInstancedMesh);
  let bodyTris = 0;
  for (const m of meshes) bodyTris += tris(m.geometry);
  if (bodyTris < 0 || bodyTris > BODY_BUDGET) fail(`${kind}: 车身 ${bodyTris} 三角形（预算 ${BODY_BUDGET}）`);
  for (const [key, m] of [['glass', ud.glass], ['lights', ud.lights], ['plate', ud.plate], ['wheels', ud.wheels]]) {
    if (m) finiteGeo(m.geometry, `${kind}/${key}`);
  }

  /* 车门能开合：上下车是玩法功能，铰链必须存在且会转 */
  if (kind !== 'moto') {
    if (!ud.doors || ud.doors.length !== 2) fail(`${kind}: 前门缺失`);
    else {
      applyVehicleDoorPose(g, 1, 1);
      const opened = ud.doors.some((d) => Math.abs(d.rotation.y) > 0.5);
      applyVehicleDoorPose(g, 1, 0);
      const closed = ud.doors.every((d) => Math.abs(d.rotation.y) < 1e-6);
      if (!opened) fail(`${kind}: 车门开启时铰链没有转动`);
      if (!closed) fail(`${kind}: 车门关闭时铰链没有复位`);
    }
  }

  rows.push({
    kind, spec: spec.id, class: spec.class,
    bodyTris: Math.round(bodyTris),
    wheels: expectWheels,
    len: spec.lengthM.toFixed(2),
  });
}

/* ---------- 型号多样性：不同 kind 不该总是同一款 ---------- */
{
  const ids = new Set(rows.map((r) => r.spec));
  if (ids.size < KINDS.length - 2) fail(`车型只映射出 ${ids.size} 种型号，多样性不足`);
}

/* ---------- 释放：实例缓冲与几何都要还 ---------- */
{
  const v = veh.createVehicle('sedan', 0, 0, 0, { driver: 'ai' });
  const ud = v.mesh.userData.vparts;
  let released = 0;
  ud.wheels?.addEventListener('dispose', () => { released++; });
  disposeVehicleModel(v.mesh);
  if (released !== 1) fail(`释放车身时车轮实例缓冲未释放（${released}）`);
  veh.removeVehicle(v);
}

/* ---------- 喷漆换模：旧车释放、新车继承门与灯状态 ---------- */
{
  const { SPRAY_SHOPS, updatePaint } = await import('./paint.js');
  const shop = SPRAY_SHOPS[0];
  const repainted = veh.createVehicle('sedan', shop.x, shop.z, 0, { driver: 'player', hp: 40, headlights: true });
  repainted.doorSide = -1;
  repainted.doorOpen = 0.75;
  repainted.headlightFault = true;
  repainted._dmgTilt = 0.024;
  G.player = { x: shop.x, z: shop.z, inVehicle: repainted };
  G.vehicles = [repainted];
  G.money = 200;
  G.time = 0.06;
  const idleControls = { controls: {} };
  veh.updateVehicle(repainted, 1 / 60, idleControls);
  const old = repainted.mesh, oldColor = repainted.color;
  if (old.userData.vparts.lampState !== 0 || Math.abs(old.rotation.x) < 0.02) fail('碰撞后应能重现闪灯和车身倾斜');
  const oldWheels = old.userData.vparts.wheels;
  let wheelReleases = 0, sharedGeometryReleases = 0;
  oldWheels.addEventListener('dispose', () => { wheelReleases++; });
  oldWheels.geometry.addEventListener('dispose', () => { sharedGeometryReleases++; });
  updatePaint(2.1);
  const fresh = repainted.mesh;
  if (fresh === old || G.money !== 100 || repainted.hp !== repainted.maxHp || repainted.color === oldColor) {
    fail('车辆停进喷漆店后应收费、换色并修满耐久');
  }
  if (wheelReleases !== 1 || sharedGeometryReleases !== 0) fail('喷漆换模应释放旧车轮实例缓冲并保留共用轮毂几何');
  /* 重建网格后灯状态要等下一次视觉更新才落定（重建时状态被清零），
     所以先跑一步再看灯与姿态。 */
  veh.updateVehicle(repainted, 1 / 60, idleControls);
  if (fresh.userData.vparts.lampState !== 1 || Math.abs(fresh.rotation.x) > 0.001) {
    fail('喷漆修理后车灯应稳定点亮，车身应恢复正常姿态');
  }
  veh.removeVehicle(repainted);
}

const ms = Date.now() - t0;
console.log('kind        型号              类别        车身三角  轮数  车长');
for (const r of rows) {
  console.log(
    r.kind.padEnd(11),
    String(r.spec).padEnd(17),
    String(r.class).padEnd(11),
    String(r.bodyTris).padStart(6),
    String(r.wheels).padStart(4),
    String(r.len).padStart(6),
  );
}
console.log(`\n预算：车身 ≤ ${BODY_BUDGET} / 单轮 ≤ ${WHEEL_BUDGET}；用时 ${ms} ms`);
console.log(fails === 0 ? 'PASS _vehdetail' : `FAIL ${fails} 项`);
process.exit(fails === 0 ? 0 : 1);
