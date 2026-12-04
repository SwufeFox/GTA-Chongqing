/* ============================================================
   _lookcheck.mjs — 画面侧无头校验（不需要 WebGL）
   ------------------------------------------------------------
   与 _nodetest.mjs 同一套 DOM 桩，检查：
     1. 调色 Pass 的档位开关与 uniform 数值（无 NaN）
     2. 接地阴影实例数与「在范围内的车/人」一致，矩阵无 NaN
     3. 湿路 / 干燥的粗糙度与环境反射确实不同
     4. quality.js 的 fx 档位门控（低档无行人阴影 / 无水洼 / 无色散）
     5. 夜间路灯光池：22:00 实例数 = 范围内灯头（≤64）、颜色符合钠灯/LED 配比、
        白天 lampK 归零时整组隐藏、湿路加反光条且仍是一次 draw call
     6. 烘焙立面 AO 确实压暗了贴地顶点（且没有把整栋楼压黑）
   用法：node js/_lookcheck.mjs
   ============================================================ */

/* ---------- 最小 DOM 桩（与 _perfcheck.mjs 同源） ---------- */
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
const { buildMap, cellToWorld, START_WORLD } = await import('./mapdata.js');
const { G, buildColliderIndex, terrainHeightAt } = await import('./state.js');
const { buildCity, facadeAO } = await import('./city.js');
const { QUALITY_PRESETS, fxPreset, createTierRecovery } = await import('./quality.js');
const { GRADE_PRESETS, GRADE_TINT, GRADE_FRAG, gradeValues } = await import('./render/grade.js');
const { createContactShadows, contactFade, contactCaps, contactDaylight, CONTACT_RANGE, CAST_CAPS, sunModel,
  CAST_OPACITY, CAST_FLOOR, castAlphaAt, castFloorFade } = await import('./render/contact.js');
const { createLightPools, poolColor, POOL_RANGE, POOL_CAP, STREAK_CAP } = await import('./render/lightpools.js');
const { cameraClearFraction } = await import('./render/camera-obstruction.js');
const { createRenderMotion } = await import('./render/motion.js');
const { createCityVegetation } = await import('./world/city-vegetation.js');
const { buildIndexBounds, createChunkCuller } = await import('./render/chunk-culling.js');
const { LAMP, DAY } = await import('./art/palette.js');

let failed = 0;
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed++; return; }
  failed++;
  console.log(`  FAIL ${label}${extra ? '  ' + extra : ''}`);
}
function finite(...vals) {
  return vals.every((v) => typeof v === 'number' && Number.isFinite(v));
}

const t0 = performance.now();

/* ---------------- 1. 调色（纯数据 + 着色器源码） ---------------- */
{
  for (const tier of ['low', 'medium', 'high']) {
    const v = gradeValues(tier);
    ok(v.tier === tier, `调色档位 ${tier}`);
    ok(finite(v.saturation, v.contrast, v.vignette, v.grain, v.aberration), `调色数值无 NaN (${tier})`);
    ok(v.saturation >= 1 && v.contrast >= 1, `调色只增不减饱和/对比 (${tier})`);
    ok(v.grain > 0 && v.grain <= 0.0065, `颗粒振幅 ≤ 2/255 (${tier})`, String(v.grain));
    ok(v.aberrationOn === (tier === 'high'), `色散只在 high 开 (${tier})`, String(v.aberrationOn));
    ok(v.vignette > 0 && v.vignette <= 0.25, `暗角强度合理 (${tier})`, String(v.vignette));
  }
  ok(gradeValues('nope').tier === 'low', '非法档位调色回落 low');
  const [lr, , lb] = GRADE_TINT.lift;
  const [gr, , gb] = GRADE_TINT.gain;
  ok(finite(lr, lb, gr, gb), 'lift/gain 无 NaN');
  ok(lb > lr, '阴影偏青（lift.b > lift.r）');
  ok(gr > gb, '高光偏暖（gain.r > gain.b）');
  ok(/tDiffuse/.test(GRADE_FRAG) && /uVignette/.test(GRADE_FRAG) && /uAberr/.test(GRADE_FRAG),
    '调色着色器包含 tDiffuse / 暗角 / 色散 uniform');
  ok(/GRADE_ABERR/.test(GRADE_FRAG), '调色着色器用 define 关闭色散采样');
}

/* ---------------- 2. 档位门控 ---------------- */
{
  const low = fxPreset('low');
  const med = fxPreset('medium');
  const high = fxPreset('high');
  ok(low.contact === 'vehicles' && low.puddles === false && low.ssao === false && low.aberration === false,
    'low：只有车阴影、无水洼/SSAO/色散');
  ok(med.contact === 'all' && med.puddles === true && med.aberration === false,
    'medium：车+人阴影、有水洼、无色散');
  ok(high.contact === 'all' && high.aberration === true, 'high：车+人阴影 + 色散');
  ok(QUALITY_PRESETS.low.shadow === 0 && QUALITY_PRESETS.medium.shadow === 1024 && QUALITY_PRESETS.high.shadow === 3072,
    '阴影贴图边长 low=0 / medium=1024 / high=3072');
  ok(low.shadowHalf === 60 && high.shadowHalf === 55, '阴影盒 high 更紧（±55 m）');
  ok(fxPreset('nope').contact === low.contact, '非法档位回落 low');
  ok(contactCaps('low').peds === 0 && contactCaps('medium').peds > 0, '接触阴影实例上限按档位');

  const recovery = createTierRecovery();
  const street = { x: 0, z: 0 }, nextDistrict = { x: 910, z: 0 };
  recovery.tryUpgrade('high', 16.67, street);
  recovery.downgraded('high', street);
  ok(!recovery.tryUpgrade('high', 16.6, street) && !recovery.tryUpgrade('high', 16.7, { x: 150, z: 0 }),
    '同一路段自动升档失败后，维持当前档位');
  ok(recovery.tryUpgrade('high', 15.7, street), '帧时改善后可在原处再次升档');
  recovery.downgraded('high', street);
  ok(recovery.tryUpgrade('high', 16.67, nextDistrict), '进入新城区后可重新试升档');
  recovery.settled('high');
  recovery.downgraded('high', nextDistrict);
  ok(recovery.tryUpgrade('high', 16.67, street), '成功稳定后的降档仍允许恢复');
}

/* ---------------- 3. 接地阴影 ---------------- */
const map = buildMap();
G.map = map;
const scene = new THREE.Scene();
G.scene = scene;
const city = buildCity(scene, map, { quality: 'high' });
G.city = city;
G.colliders = buildColliderIndex(city.colliders);

const cs = createContactShadows(scene, { tier: 'high' });
{
  const c = { x: START_WORLD.x, z: START_WORLD.z };
  const vehicles = [];
  const npcs = [];
  for (let i = 0; i < 70; i++) {
    const a = i * 0.9, r = 6 + (i % 6) * 4;
    vehicles.push({ x: c.x + Math.cos(a) * r, z: c.z + Math.sin(a) * r, angle: a, len: 4.4, wid: 1.9 });
  }
  for (let i = 0; i < 150; i++) {
    const a = i * 1.7, r = 3 + (i % 12) * 3;
    npcs.push({ x: c.x + Math.cos(a) * r, z: c.z + Math.sin(a) * r });
  }
  G.vehicles = vehicles;
  G.npcs = npcs;
  G.player = { x: c.x, z: c.z, y: 0 };
  G.timeOfDay = 12.5;
  G.weather = { kind: 'clear', since: 0, mix: 0 };

  const s = cs.update(0.016, G);
  const caps = contactCaps('high');
  ok(s.vehicles === Math.min(vehicles.length, caps.vehicles), '接触阴影：车实例数 = min(范围内车, 上限)', `${s.vehicles}`);
  ok(s.peds === Math.min(npcs.length, caps.peds), '接触阴影：行人实例数 = min(范围内行人, 上限)', `${s.peds}`);
  ok(s.total === s.vehicles + s.peds, '接触阴影：总数 = 车 + 人');

  // 距离外（> 80 m）不产生实例
  const far = { x: c.x + CONTACT_RANGE + 30, z: c.z };
  ok(contactFade(Math.hypot(far.x - c.x, 0)) === 0, '接触阴影：80 m 外淡出为 0');
  ok(contactFade(0) > 0.9 && contactFade(40) > 0 && contactFade(79) < 0.1, '接触阴影：距离曲线单调衰减');

  // 实例矩阵 / alpha 全有限
  const mat = cs.vehicles.instanceMatrix.array;
  let nan = 0;
  for (let i = 0; i < s.vehicles * 16; i++) if (!Number.isFinite(mat[i])) nan++;
  ok(nan === 0, '接触阴影矩阵无 NaN', `${nan}`);
  const alpha = cs.vehicles.geometry.getAttribute('aAlpha').array;
  let aOk = true;
  for (let i = 0; i < s.vehicles; i++) if (!(alpha[i] >= 0 && alpha[i] <= 1)) aOk = false;
  ok(aOk, '接触阴影透明度在 0..1');

  // 低档：只画车，且行人层隐藏
  cs.setTier('low');
  const s2 = cs.update(0.016, G);
  ok(s2.peds === 0 && s2.vehicles === Math.min(vehicles.length, contactCaps('low').vehicles),
    '低档：只有车阴影（无行人）');
  ok(cs.peds.visible === false, '低档：行人阴影层隐藏');
  // 日光：正午最重、深夜最轻
  G.timeOfDay = 12.5;
  cs.setTier('high');
  const noon = cs.update(0.016, G).daylight;
  G.timeOfDay = 2.0;
  const night = cs.update(0.016, G).daylight;
  ok(noon > night + 0.4, '接触阴影：正午强于深夜', `${noon.toFixed(2)} vs ${night.toFixed(2)}`);
  // 雨里减弱
  G.timeOfDay = 12.5;
  G.weather = { kind: 'rain', since: 0, mix: 1 };
  const dryAlpha = cs.update(0.016, { ...G, weather: { kind: 'clear' } });
  const wetAlpha = cs.update(0.016, G);
  ok(dryAlpha.daylight >= wetAlpha.daylight, '接触阴影：雨天不增强');
  G.weather = { kind: 'clear', since: 0, mix: 0 };
}

/* ---------------- 3b. 低画质方向性假投影 ---------------- */
{
  const sun = { elev: 0, azimuth: 0, x: 0, z: 0, low: 0 };
  sunModel(6, sun);
  ok(Math.abs(sun.elev) < 1e-9 && sun.x > 0.99, '假投影太阳模型：06:00 东方地平线');
  sunModel(12, sun);
  ok(Math.abs(sun.elev - 1) < 1e-9 && Math.abs(sun.z - 1) < 1e-9, '假投影太阳模型：12:00 天顶');
  sunModel(18, sun);
  ok(Math.abs(sun.elev) < 1e-9 && sun.x < -0.99, '假投影太阳模型：18:00 西方地平线');
  sunModel(23, sun);
  ok(sun.elev < 0, '假投影太阳模型：夜间太阳落到地平线以下');

  const c = { x: START_WORLD.x, z: START_WORLD.z };
  G.renderer = { shadowMap: { enabled: false } };   // 低画质：真实阴影关闭
  G.weather = { kind: 'clear', since: 0, mix: 0 };
  G.timeOfDay = 9;
  cs.setTier('low');
  const nine = cs.update(0.016, G);
  ok(cs.cast !== undefined && cs.cast.visible === true, '假投影：低画质白天可见（shadowMap 关闭）');
  ok(nine.cast.vehicles === Math.min(G.vehicles.length, CAST_CAPS.vehicles),
    '假投影：车实例数 = min(范围内车, 96)', `${nine.cast.vehicles}`);
  ok(nine.cast.peds === Math.min(G.npcs.length, CAST_CAPS.peds), '假投影：低档也写行人实例', `${nine.cast.peds}`);
  ok(nine.cast.player === 1, '假投影：玩家自己也有方向影');
  ok(nine.cast.total === nine.cast.vehicles + nine.cast.peds + 1, '假投影：单个 mesh 合并车/人/玩家');
  ok(nine.cast.length > 2.4, '假投影：09:00 影子明显拉长', nine.cast.length.toFixed(2));
  ok(nine.cast.alpha > 0.4 && nine.cast.alpha <= CAST_OPACITY, '假投影：基础不透明度 = 0.6×日光', nine.cast.alpha.toFixed(2));
  // 不透明度下限：09:00 前 10 辆车都在 30 m 内 → 至少 8 个实例 ≥ 0.2
  const castA = cs.cast.geometry.getAttribute('aAlpha').array;
  let deep = 0;
  for (let i = 0; i < 10 && i < nine.cast.vehicles; i++) if (castA[i] >= 0.2) deep++;
  ok(deep >= 8, '假投影：30 m 内至少 8 个车实例 alpha ≥ 0.2', `${deep}/10`);
  let pedDeep = 0;
  for (let i = CAST_CAPS.vehicles; i < CAST_CAPS.vehicles + nine.cast.peds; i++) if (castA[i] >= 0.2) pedDeep++;
  ok(pedDeep >= 20, '假投影：近处行人实例也达到下限', `${pedDeep}/${nine.cast.peds}`);
  ok(nine.cast.alpha > 0, '假投影：stats.alpha 有效');
  // 曲线：25 m 内满额下限，80 m 处归零
  ok(Math.abs(castFloorFade(10) - 1) < 1e-9 && castFloorFade(25) === 1, '假投影：下限在 25 m 内满额');
  ok(castFloorFade(80) === 0 && castFloorFade(60) > 0 && castFloorFade(60) < 1, '假投影：下限 80 m 归零');
  ok(castAlphaAt(20, contactDaylight(9), 0.7) >= CAST_FLOOR, '假投影：09:00 20 m 处不低于下限',
    castAlphaAt(20, contactDaylight(9), 0.7).toFixed(2));
  ok(castAlphaAt(79, 1, 0.7) < 0.02, '假投影：79 m 处淡到近零', castAlphaAt(79, 1, 0.7).toFixed(3));
  ok(castAlphaAt(60, 0.3, 0.1) < CAST_FLOOR, '假投影：太阳过低时不下沉下限');
  // 实例中心背离太阳（09:00 太阳在 +x，影子中心应在物体 -x 侧）
  const m0 = cs.cast.instanceMatrix.array;
  ok(m0[12] < G.vehicles[0].x - 0.2, '假投影：09:00 影子朝西（背离太阳）', `${m0[12].toFixed(1)} vs ${G.vehicles[0].x.toFixed(1)}`);
  ok(m0[14] < G.vehicles[0].z - 0.2, '假投影：09:00 影子朝北（背离太阳的 z 分量）');
  let castNan = 0;
  for (let i = 0; i < nine.cast.total * 16; i++) if (!Number.isFinite(m0[i])) castNan++;
  ok(castNan === 0, '假投影矩阵无 NaN', `${castNan}`);
  const nineLen = nine.cast.length;   // stats 是同一对象，后续 update 会原地改写

  G.timeOfDay = 12;
  const noonCast = cs.update(0.016, G);
  ok(noonCast.cast.length < nineLen - 0.9, '假投影：正午明显短于 09:00', `${noonCast.cast.length.toFixed(2)} vs ${nineLen.toFixed(2)}`);
  G.timeOfDay = 22;
  cs.update(0.016, G);
  ok(cs.cast.visible === false, '假投影：22:00 隐藏');

  // 真实阴影打开（medium/high）→ 假投影隐藏，避免双影
  G.timeOfDay = 12;
  G.renderer.shadowMap.enabled = true;
  const hi = cs.update(0.016, G);
  ok(cs.cast.visible === false && hi.cast.total === 0, '假投影：真实阴影开启时隐藏（不叠影）');

  // 中档合并行人：仍是一个 mesh、一次 draw
  G.renderer.shadowMap.enabled = false;
  cs.setTier('medium');
  const medCast = cs.update(0.016, G);
  ok(medCast.cast.peds === Math.min(G.npcs.length, CAST_CAPS.peds), '假投影：合并 mesh 也覆盖行人（中/高）', `${medCast.cast.peds}`);
  ok(medCast.cast.total === medCast.cast.vehicles + medCast.cast.peds + 1, '假投影：车+人+玩家写进同一缓冲');

  // 关整组时立即隐藏
  cs.setEnabled(false);
  ok(cs.cast.visible === false && cs.cast.count === 0, '假投影：setEnabled(false) 立即隐藏');
  cs.setEnabled(true);
  delete G.renderer;
  G.timeOfDay = 12.5;
  cs.setTier('high');
}

/* ---------------- 4. 湿路 / 干燥 ---------------- */
{
  G.timeOfDay = 16;
  G.weather = { kind: 'clear', since: 0, mix: 0 };
  const dry = city.setWetness(0);
  const dryRough = dry.roughness, dryEnv = dry.env;
  const wet = city.setWetness(1);
  const wetRough = wet.roughness, wetEnv = wet.env;
  ok(finite(dryRough, dryEnv, wetRough, wetEnv), '湿路参数无 NaN');
  ok(wetRough < dryRough - 0.2, '湿路粗糙度明显下降', `${dryRough} → ${wetRough}`);
  ok(wetEnv > dryEnv + 0.3, '湿路环境反射明显提高', `${dryEnv} → ${wetEnv}`);
  ok(city.render.wet.roughness === wetRough, 'city.render.wet 与材质同步');
  ok(city.setWetness(0).roughness === dryRough, '回到干态时参数精确复原');
  // 低档不画水洼，中/高画
  city.setQuality('low');
  const lowWet = city.setWetness(1);
  ok(lowWet.puddles === 0, '低档：湿路面有反射、无可见水洼');
  city.setQuality('high');
  const highWet = city.setWetness(1);
  ok(highWet.puddles > 0, '高档：水洼铺在玩家附近路面上', String(highWet.puddles));
  city.setWetness(0);
}

/* ---------------- 5. 路灯光池（夜间） ---------------- */
{
  const c = city.lampSpots[0] || { x: START_WORLD.x, z: START_WORLD.z };
  const px = c.x + 6, pz = c.z + 2;
  // 范围内灯头数（纯几何，不依赖渲染）
  let near = 0;
  for (const L of city.lampSpots) {
    const dx = L.x - px, dz = L.z - pz;
    if (dx * dx + dz * dz < POOL_RANGE * POOL_RANGE) near++;
  }
  ok(near > 0, '城市有 90 m 内的路灯灯头', String(near));

  const pools = createLightPools(scene, city.queryLampSpots);
  G.timeOfDay = 22;
  city.update(0, 22);
  const lampK = city.lampLevel();
  ok(lampK > 0.3, '22:00 路灯亮着（lampK > 0.3）', String(lampK));

  const st = pools.update(px, pz, lampK, 0);
  ok(st.pools === Math.min(near, POOL_CAP), '22:00 光池数 = min(范围内灯头, 64)', `${st.pools}/${near}`);
  ok(st.visible === true && pools.mesh.visible === true, '22:00 光池可见');
  ok(pools.mesh.count === st.pools, '光池实例数 = draw count');

  // 颜色：钠灯 LAMP.mix + LED 其余
  const expectC = new THREE.Color(LAMP.sodium).lerp(new THREE.Color(LAMP.led), 1 - LAMP.mix);
  const got = poolColor(new THREE.Color());
  ok(Math.abs(got.r - expectC.r) < 1e-6 && Math.abs(got.g - expectC.g) < 1e-6 && Math.abs(got.b - expectC.b) < 1e-6,
    '光池颜色 = 钠灯/ LED 配比');
  const ic = pools.mesh.instanceColor && pools.mesh.instanceColor.array;
  ok(!!ic, '光池有 instanceColor');
  let colOk = true;
  for (let i = 0; i < POOL_CAP + STREAK_CAP; i++) {
    if (Math.abs(ic[i * 3] - expectC.r) > 1e-6 || Math.abs(ic[i * 3 + 1] - expectC.g) > 1e-6 ||
        Math.abs(ic[i * 3 + 2] - expectC.b) > 1e-6) { colOk = false; break; }
  }
  ok(colOk, '每个实例的 instanceColor 都是同一暖色');

  // 矩阵 / alpha 无 NaN
  const mArr = pools.mesh.instanceMatrix.array;
  const aArr = pools.mesh.geometry.getAttribute('aAlpha').array;
  let bad = 0;
  for (let i = 0; i < st.pools * 16; i++) if (!Number.isFinite(mArr[i])) bad++;
  for (let i = 0; i < st.pools; i++) if (!(aArr[i] > 0 && aArr[i] <= 1)) bad++;
  ok(bad === 0, '光池矩阵与透明度有限且在范围内', String(bad));

  // 湿路：亮度上升 + 反光条（同一个 draw call）
  const dry = pools.update(px, pz, lampK, 0);
  const aDry = aArr[0];                 // 干路 alpha 快照（缓冲区会被下一次 update 复用）
  const wet = pools.update(px, pz, lampK, 1);
  const aWet = aArr[0];
  ok(wet.streaks > 0 && wet.streaks <= STREAK_CAP, '湿路加反光条（≤ 24 实例）', String(wet.streaks));
  ok(wet.pools + wet.streaks === pools.mesh.count, '光池 + 反光条仍是一次 draw call 的实例数');
  ok(aWet >= aDry, '湿路光池不暗于干路', `${aDry.toFixed(3)} → ${aWet.toFixed(3)}`);
  ok(aArr[0] > 0, '光池透明度为正');
  ok(aArr[POOL_CAP] > 0 && aArr[POOL_CAP] < aArr[0], '反光条比光池暗');

  // 白天：lampK 归零 → 整组隐藏、0 实例
  G.timeOfDay = 12;
  city.update(0, 12);
  const dayK = city.lampLevel();
  const day = pools.update(px, pz, dayK, 0);
  ok(dayK < 0.05, '12:00 路灯熄灭', String(dayK));
  ok(day.pools === 0 && day.streaks === 0 && day.visible === false && pools.mesh.visible === false,
    '12:00 光池隐藏且不产生实例');

  // 关掉开关后同样不画
  pools.setEnabled(false);
  const off = pools.update(px, pz, 1, 1);
  ok(off.pools === 0 && pools.mesh.visible === false, 'setEnabled(false) 后不产生实例');
  pools.setEnabled(true);
  pools.dispose();
}

/* ---------------- 6. 烘焙立面 AO ---------------- */
{
  ok(facadeAO(0, 0) < 0.74 && facadeAO(0, 0) > 0.70, '立面 AO：贴地为 0.72', String(facadeAO(0, 0)));
  ok(facadeAO(4.5, 0) > 0.79 && facadeAO(4.5, 0) < 0.83, '立面 AO：4~9 m 从 0.80 起抬', String(facadeAO(4.5, 0)));
  ok(facadeAO(30, 0) > 0.99, '立面 AO：高处不压暗', String(facadeAO(30, 0)));
  ok(facadeAO(4, -1) < facadeAO(4, 1), '立面 AO：檐底比立面暗');
  ok(finite(facadeAO(2, 0), facadeAO(NaN, 0)), '立面 AO：NaN 输入安全');

  let walls = 0, bad = 0, maxR = 0, dark = 0;
  city.group.traverse((o) => {
    if (!o.isMesh || !/^Buildings/.test(o.name)) return;
    walls++;
    const pos = o.geometry.getAttribute('position');
    const col = o.geometry.getAttribute('color');
    if (!pos || !col) return;
    const step = Math.max(1, Math.floor(pos.count / 400));
    for (let i = 0; i < pos.count; i += step) {
      const r = col.getX(i), g = col.getY(i), b = col.getZ(i);
      if (!finite(r, g, b)) { bad++; continue; }
      if (r > 1.001 || r < 0) bad++;
      if (r < 0.55) dark++;
      if (r > maxR) maxR = r;
    }
  });
  ok(walls > 0, '城市有建筑网格');
  ok(bad === 0, '立面顶点色全部有限且在 0..1', String(bad));
  ok(dark > 0, '立面 AO：确有被压暗的贴地顶点', `dark=${dark}`);
  ok(maxR > 0.2, '立面 AO：没有把立面整体压黑', String(maxR));

  /* 远景空气透视。
     这条断言原来钉死「比 0.0009 高 5–40%」，那是 3.6×2.7 km 合成地图的调校值。
     换成 22×27 km 的真实重庆后，同样的密度在 600 m 处就开始把山脊糊成白墙，
     所以白天雾必须更薄。断言改为「处在能看见远景的窄带内」，
     真正要守的是这个可读性区间，而不是某个历史常数。 */
  ok(DAY.fogD >= 0.0004 && DAY.fogD <= 0.00095,
    '正午雾密度薄到能看见 1 km 外的山脊', String(DAY.fogD));
}

/* ---------------- 7. 墙边镜头与连续渲染姿态 ---------------- */
{
  const stopWall = buildColliderIndex([{ x: 1.90, z: 0, hw: 0.04, hd: 1, baseY: 2000, h: 2006 }]);
  const from = { x: 0, y: 2002, z: 0 }, to = { x: 6, y: 2002, z: 0 };
  const wall = cameraClearFraction(from, to, stopWall);
  ok(wall > 0.20 && wall < 0.28, '镜头被薄墙拦住并留出近裁剪面间距', String(wall));
  ok(cameraClearFraction({ ...from, x: 1.7 }, to, stopWall) === 0, '贴墙起步时镜头不会钻进墙');
  ok(cameraClearFraction({ ...from, x: 1.7 }, from, stopWall) === 1, '镜头能离开墙边');
  ok(cameraClearFraction({ ...from, y: 2007 }, { ...to, y: 2007 }, stopWall) === 1, '屋顶上方可经过');
  const ground = terrainHeightAt(START_WORLD.x, START_WORLD.z);
  const up = { ...START_WORLD, y: ground + 1 };
  const down = { ...START_WORLD, y: ground - 1 };
  const hillside = cameraClearFraction(up, down, null);
  ok(hillside > 0.20 && hillside < 0.24, '地形阻止镜头落到地面以下', String(hillside));

  const motion = createRenderMotion();
  const mesh = new THREE.Group();
  mesh.rotation.y = Math.PI - 0.05;
  motion.capture(mesh);
  mesh.position.x = 0.2;
  mesh.rotation.y = -Math.PI + 0.05;
  const current = mesh.rotation.clone();
  motion.blend(mesh, 0.25);
  const first = mesh.position.x;
  motion.restore();
  motion.blend(mesh, 0.75);
  const second = mesh.position.x;
  const heading = new THREE.Vector3(0, 0, 1).applyQuaternion(mesh.quaternion);
  motion.restore();
  ok(first < second && second < 0.2 && heading.z < -0.99, '无新模拟步的渲染继续前进，转向跨过 ±π 不反转');
  ok(mesh.position.x === 0.2 && mesh.rotation.equals(current), '渲染之后恢复模拟姿态与局部转轴');
  mesh.rotation.y = -0.4;
  const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(mesh.quaternion);
  ok(Math.abs(forward.x - Math.sin(-0.4)) < 1e-9, '下一模拟步只更新偏航仍按预期转向');
}

/* ---------------- 8. 树冠视锥与阴影 ---------------- */
{
  const trees = createCityVegetation();
  trees.setChunk(0, [
    { x: 0, y: 0, z: -260, hash: 0, kind: 0 },
    { x: 0, y: 0, z: 260, hash: 1, kind: 0 },
    { x: 0, y: 0, z: 30, hash: 2, kind: 0 },
  ]);
  const eye = new THREE.PerspectiveCamera(60, 1.5, 0.24, 6000);
  const plantedZ = (mesh) => mesh.instanceMatrix.array[14];
  trees.sync(0, 0, 'high', eye);
  const mid = trees.group.getObjectByName('Canopy#0-mid');
  const near = trees.group.getObjectByName('Canopy#0-near');
  ok(mid?.count === 1 && plantedZ(mid) === -260, '只提交相机正前方的中景树冠');
  ok(near?.count === 1 && near.castShadow && plantedZ(near) === 30, '相机背后的近景树仍保留投影');
  eye.rotateY(Math.PI);
  trees.sync(0, 0, 'high', eye);
  ok(mid?.count === 1 && plantedZ(mid) === 260, '原地转身也会刷新中景树冠');
  trees.sync(0, 0, 'high');
  ok(mid?.count === 2, '未传相机时保留全部中景树冠');
  trees.sync(0, 0, 'high', eye);
  ok(mid?.count === 1 && plantedZ(mid) === 260, '恢复相机后重新剔除镜头外树冠');

  // Let each frame advance only one slice, then turn before that refresh completes.
  const clock = globalThis.performance;
  let tick = 0;
  try {
    globalThis.performance = { now: () => tick++ };
    trees.setChunk(1, [{ x: 3, y: 0, z: -270, hash: 4, kind: 0 }]);
    trees.sync(0, 0, 'high', eye, tick + 2);
    eye.rotateY(Math.PI);
    for (let i = 0; i < 24; i++) trees.sync(0, 0, 'high', eye, tick + 2);
  } finally {
    globalThis.performance = clock;
  }
  ok(mid?.count === 2 && plantedZ(mid) === -260 && mid.instanceMatrix.array[30] === -270,
    '跨帧更新期间转身后仍显示最新视角和新加载的树冠');

  trees.setChunk(2, [
    { x: 0, y: 0, z: -40, hash: 0, kind: 1 },
    { x: 0, y: 0, z: -45, hash: 0, kind: 2 },
  ]);
  trees.sync(0, 0, 'high', eye, Infinity);
  const canopy1 = trees.group.getObjectByName('Canopy#1-near');
  const canopy2 = trees.group.getObjectByName('Canopy#2-near');
  trees.removeChunk(2);
  // With a generous budget the two changed batches still publish on separate frames.
  const firstBatch = trees.sync(0, 0, 'high', eye, performance.now() + 1000);
  ok(canopy1.visible !== canopy2.visible, '流式更新每帧只提交一批树冠');
  const secondBatch = trees.sync(0, 0, 'high', eye, performance.now() + 1000);
  ok(!canopy1.visible && !canopy2.visible, '树冠下一帧完成剩余批次');
  const refreshComplete = trees.sync(0, 0, 'high', eye, performance.now() + 1000);
  ok(firstBatch === false && secondBatch === false && refreshComplete === true, '树冠全部更新后只请求一次阴影重绘');
  trees.dispose();
}

/* ---------------- 9. 街区绘制范围与阴影镜头 ---------------- */
{
  const geometry = new THREE.BufferGeometry();
  const positions = [-40, 0, 40].flatMap((x) => [x - 1, -1, 0, x + 1, -1, 0, x, 1, 0]);
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(Array.from({ length: 3 * 128 * 3 }, (_, i) => Math.floor(i / (128 * 3)) * 3 + i % 3));
  const mesh = new THREE.Mesh(geometry);
  const steps = buildIndexBounds(geometry);
  let bounds = steps.next();
  while (!bounds.done) bounds = steps.next();
  createChunkCuller()(mesh, bounds.value);

  const view = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 100);
  view.position.z = 6;
  view.updateMatrixWorld();
  mesh.onBeforeRender(null, null, view);
  ok(geometry.drawRange.start === 384 && geometry.drawRange.count === 384, '街区只绘制主镜头能看到的几何段');
  mesh.onAfterRender();

  const light = view.clone();
  light.position.x = 40;
  light.updateMatrixWorld();
  mesh.onBeforeShadow(null, mesh, view, light);
  ok(geometry.drawRange.start === 768 && geometry.drawRange.count === 384, '镜头外的街区仍可为阴影镜头投影');
  mesh.onAfterShadow();

  const ray = new THREE.Raycaster(new THREE.Vector3(-40, 0, 6), new THREE.Vector3(0, 0, -1));
  ok(ray.intersectObject(mesh).length > 0, '绘制结束后街区仍可在主镜头外被射线命中');
  mesh.position.x = -40;
  mesh.updateMatrixWorld();
  mesh.onBeforeRender(null, null, view);
  ok(geometry.drawRange.start === 768 && geometry.drawRange.count === 384, '街区移动后按实际世界位置剔除');
  mesh.onAfterRender();

  mesh.position.x = 0;
  mesh.updateMatrixWorld();
  view.left = -50;
  view.right = 50;
  view.updateProjectionMatrix();
  createChunkCuller()(mesh, bounds.value, 20);
  mesh.onBeforeRender(null, null, view);
  ok(geometry.drawRange.start === 384 && geometry.drawRange.count === 384, '近景装饰只在镜头附近绘制');
  mesh.onAfterRender();
  mesh.onBeforeShadow(null, mesh, view, view);
  ok(geometry.drawRange.start === 0 && geometry.drawRange.count === geometry.index.count, '装饰的距离限制不截断阴影');
  mesh.onAfterShadow();
  mesh.material.dispose();
  geometry.dispose();
}

/* ---------------- 结果 ---------------- */
const ms = performance.now() - t0;
console.log(`\n== 画面校验 ==`);
console.log(`  ${passed} 项通过，${failed} 项失败，用时 ${(ms / 1000).toFixed(2)} s`);
if (failed) {
  console.log(`\nFAIL ${failed} 项`);
  process.exit(1);
}
console.log(`PASS 画面侧检查（调色 / 接地阴影 / 湿路 / 路灯光池 / 档位门控 / 立面 AO）`);
process.exit(0);
