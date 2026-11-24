/* ============================================================
   _vehdetail.mjs — 载具外观细节无头验收
   ------------------------------------------------------------
   每种车（含机车）建一辆，断言：
     (i)  车身合并网格恰好 1 块（顶点色车漆材质），玻璃 / 灯组 / 车牌各 1 块；
     (ii) 车轮是 InstancedMesh，实例数 4（机车 2），单轮几何 ≤ 340 三角形；
     (iii) 车身网格 ≤ 2600 三角形、顶点全为有限数；
     (iv) 灯组网格带顶点色属性（刹车换材质仍靠顶点色区分红/琥珀/白）；
     (v)  车牌 ud.plate 存在，玻璃网格带顶点色（窗框 / 除霜线）。
   用法：node js/_vehdetail.mjs    （墙钟 < 10 s）
   ============================================================ */

/* ---------- 最小 DOM 桩（与 _perfcheck.mjs 同源） ---------- */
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

const t0 = Date.now();

const THREE = await import('../vendor/three.module.js');
const { G } = await import('./state.js');
const veh = await import('./vehicles.js');

G.scene = new THREE.Scene();

const KINDS = ['sedan', 'sports', 'muscle', 'suv', 'van', 'taxi', 'truck', 'police', 'moto', 'ambulance'];
const BODY_BUDGET = 2600;
const WHEEL_BUDGET = 340;
/* 车型轮径与车高（车高来自各车型 loft 的 roofY / 货箱顶，与 _occupycheck 的 ROOF 同源）。
   轮胎直径 / 车高：轿车 0.42–0.60（轮胎不要长到齐腰高），
   高车身 0.35–0.50（SUV/卡车/厢货的轮子相对车高更小；0.55–0.75 在几何上不可能）。 */
const WHEEL_R_WANT = {
  sedan: 0.33, taxi: 0.33, police: 0.33, muscle: 0.33, sports: 0.32,
  suv: 0.38, van: 0.36, ambulance: 0.36, truck: 0.50, moto: 0.32,
};
const BODY_H = { sedan: 1.35, sports: 1.08, muscle: 1.25, suv: 1.61, van: 1.86, taxi: 1.35, truck: 2.34, police: 1.35, ambulance: 1.90 };
const CAR_KINDS = new Set(['sedan', 'sports', 'muscle', 'taxi', 'police']);
const TALL_KINDS = new Set(['suv', 'truck', 'van', 'ambulance']);
const ARCH_FLARE_Y = 0.72;          // 轮眉顶（轮拱线）：轮胎顶不得高过它 5 cm 以上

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

const rows = [];
for (const kind of KINDS) {
  const v = veh.createVehicle(kind, 0, 0, 0, { driver: 'ai' });
  const g = v.mesh;
  if (!g) { fail(`${kind}: 没有生成网格`); continue; }
  const ud = g.userData.vparts;
  if (!ud) { fail(`${kind}: 缺少 vparts`); continue; }

  /* (i) 合并网格数量 */
  const meshes = g.children.filter((o) => o.isMesh && !o.isInstancedMesh);
  const bodyMeshes = meshes.filter((o) => o.material && o.material.clearcoat !== undefined);
  const glassMeshes = meshes.filter((o) => o.material === ud.glass?.material);
  const lampMeshes = meshes.filter((o) => o.material === ud.lights?.material);
  if (bodyMeshes.length !== 1) fail(`${kind}: 车身网格 ${bodyMeshes.length} 块（应为 1）`);
  if (glassMeshes.length !== 1) fail(`${kind}: 玻璃网格 ${glassMeshes.length} 块（应为 1）`);
  if (lampMeshes.length !== 1) fail(`${kind}: 灯组网格 ${lampMeshes.length} 块（应为 1）`);
  if (!ud.plate) fail(`${kind}: ud.plate 不存在`);
  if (ud.decals.length > 1) fail(`${kind}: 贴花 ${ud.decals.length} 块（应 ≤ 1）`);

  /* (ii) 车轮实例 */
  if (!ud.wheels || !ud.wheels.isInstancedMesh) fail(`${kind}: 车轮不是 InstancedMesh`);
  const expectWheels = kind === 'moto' ? 2 : 4;
  if (ud.wheels && ud.wheels.count !== expectWheels) fail(`${kind}: 轮子实例 ${ud.wheels.count}（应为 ${expectWheels}）`);
  const wheelTris = ud.wheels ? tris(ud.wheels.geometry) : -1;
  if (wheelTris < 0 || wheelTris > WHEEL_BUDGET) fail(`${kind}: 单轮 ${wheelTris} 三角形（预算 ${WHEEL_BUDGET}）`);

  /* (ii.a) 轮径按车型：半径用上车轮实例的 y（轮轴高度），
     并检查轮胎直径 / 车高比例、轮胎顶与轮拱线的关系。 */
  const wR = ud.wheelR ?? (ud.wheelSlots && ud.wheelSlots.length ? ud.wheelSlots[0].y : 0);
  if (Math.abs(wR - WHEEL_R_WANT[kind]) > 1e-6) {
    fail(`${kind}: 轮半径 ${wR}（应为 ${WHEEL_R_WANT[kind]}）`);
  }
  const bodyH = BODY_H[kind];
  const wheelRatio = bodyH ? (2 * wR) / bodyH : 0;
  if (CAR_KINDS.has(kind)) {
    if (wheelRatio < 0.42 || wheelRatio > 0.60) fail(`${kind}: 轮径/车高 ${wheelRatio.toFixed(3)} 不在 0.42–0.60`);
    if (2 * wR > ARCH_FLARE_Y + 0.05) fail(`${kind}: 轮胎顶 ${(2 * wR).toFixed(3)} 高过轮拱线 ${ARCH_FLARE_Y} 超过 5 cm`);
  } else if (TALL_KINDS.has(kind)) {
    if (wheelRatio < 0.35 || wheelRatio > 0.50) fail(`${kind}: 轮径/车高 ${wheelRatio.toFixed(3)} 不在 0.35–0.50`);
  }

  /* (ii.b) 轮距贴合：|zTrack| + 胎壁 ≤ 车身半宽（TRACK_BODY_Y 高度采样）+ 5 mm。
     卡车 / 厢货 / 救护车保留原来的宽轮距（货箱与轮眉本来就宽），机车不参与。 */
  const wideStance = kind === 'truck' || kind === 'van' || kind === 'ambulance' || kind === 'moto';
  const trackZ = ud.wheelSlots && ud.wheelSlots.length ? Math.abs(ud.wheelSlots[0].z) : 0;
  const wheelTube = ud.wheelTube || 0;
  if (!wideStance) {
    const limit = ud.axleBodyHalf + 0.005;
    if (trackZ + wheelTube > limit) {
      fail(`${kind}: 轮距 ${trackZ.toFixed(3)} + 胎壁 ${wheelTube.toFixed(3)} > 车身半宽 ${ud.axleBodyHalf.toFixed(3)} + 0.005`);
    }
  }

  /* (iii) 车身三角形预算 + 顶点有限 */
  const bodyTris = bodyMeshes.length ? tris(bodyMeshes[0].geometry) : -1;
  if (bodyTris < 0 || bodyTris > BODY_BUDGET) fail(`${kind}: 车身 ${bodyTris} 三角形（预算 ${BODY_BUDGET}）`);
  for (const m of [bodyMeshes[0], ud.glass, ud.lights, ud.plate, ud.wheels].filter(Boolean)) {
    finiteGeo(m.geometry, `${kind}/${m === ud.glass ? 'glass' : m === ud.lights ? 'lights' : m === ud.plate ? 'plate' : m === ud.wheels ? 'wheel' : 'body'}`);
  }

  /* (iv) 灯组顶点色 */
  if (!ud.lights.geometry.attributes.color) {
    fail(`${kind}: 灯组缺顶点色`);
  } else if (ud.lights.geometry.attributes.color.count !== ud.lights.geometry.attributes.position.count) {
    fail(`${kind}: 灯组顶点色数量与顶点数不一致`);
  }

  /* (v) 玻璃顶点色（窗框 / 除霜线） */
  if (!ud.glass.geometry.attributes.color) fail(`${kind}: 玻璃缺顶点色（窗框/除霜线）`);

  rows.push({
    kind,
    body: bodyTris,
    lights: ud.lights ? tris(ud.lights.geometry) : 0,
    wheel: wheelTris,
    wheels: ud.wheels ? ud.wheels.count : 0,
    decals: ud.decals.length,
    track: trackZ,
    bodyHalf: ud.axleBodyHalf || 0,
    wR,
    ratio: wheelRatio,
  });
}

const ms = Date.now() - t0;
console.log('kind        body  lights  wheel  wheel#  track  bodyHalf  decals   wR   ratio');
for (const r of rows) {
  console.log(
    r.kind.padEnd(11),
    String(r.body).padStart(4),
    String(r.lights).padStart(7),
    String(r.wheel).padStart(6),
    String(r.wheels).padStart(6),
    r.track.toFixed(3).padStart(6),
    r.bodyHalf.toFixed(3).padStart(9),
    String(r.decals).padStart(7),
    r.wR.toFixed(2).padStart(6),
    r.ratio.toFixed(3).padStart(6),
  );
}
console.log(`\n预算：body ≤ ${BODY_BUDGET} / wheel ≤ ${WHEEL_BUDGET}；用时 ${ms} ms`);
if (ms >= 10000) fail(`用时 ${ms} ms ≥ 10 s`);

if (fails) {
  console.error(`\n失败 ${fails} 项`);
  process.exit(1);
}
console.log('PASS _vehdetail');
