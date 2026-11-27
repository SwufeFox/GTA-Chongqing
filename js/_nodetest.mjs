/* ============================================================
   _nodetest.mjs — 在 Node 里跑通 city.js 的构建流程
   用最小 DOM/Canvas 桩替代浏览器，验证：
     · buildCity 不抛异常
     · 地标 / 路网 / 碰撞盒数量合理
     · 昼夜循环、画质切换、dispose 正常
   用法：node js/_nodetest.mjs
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
    if (prop === 'putImageData' || prop === 'setTransform' || prop === 'save' ||
        prop === 'restore' || prop === 'translate' || prop === 'rotate' ||
        prop === 'scale' || prop === 'beginPath' || prop === 'closePath' ||
        prop === 'fill' || prop === 'stroke' || prop === 'fillRect' ||
        prop === 'strokeRect' || prop === 'clearRect' || prop === 'fillText' ||
        prop === 'strokeText' || prop === 'arc' || prop === 'lineTo' ||
        prop === 'moveTo' || prop === 'rect' || prop === 'clip' ||
        prop === 'setLineDash' || prop === 'drawImage') {
      return () => {};
    }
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

/* ---------- 跑测试 ---------- */
const THREE = await import('../vendor/three.module.js');
const { buildMap } = await import('./mapdata.js');
const { buildCity } = await import('./city.js');
const { buildRoadNetwork } = await import('./world/roadnet.js');

let fail = 0;
const ok = (n, c, e = '') => { if (c) console.log(`  ok   ${n}${e ? '  ' + e : ''}`); else { console.log(`  FAIL ${n} ${e}`); fail++; } };

console.log('\n== 构建城市 ==');
const map = buildMap();
const scene = new THREE.Scene();
const t0 = Date.now();
let city;
try {
  city = buildCity(scene, map, { quality: 'high' });
} catch (e) {
  console.log('  FAIL buildCity 抛异常:', e.message);
  process.exit(1);
}
const ms = Date.now() - t0;
console.log(`  构建耗时 ${ms}ms`);
// 预算放宽到 3500ms：路网改为单连通后道路格变多（2866 格），
// 沥青/人行道面片相应增加，实测 1.7–2.2s，2.5s 在 CI 上会偶发超时。
ok('构建耗时 < 3500ms', ms < 3500, `${ms}ms`);
ok('有 group', !!city.group);
ok('地标 18 个', Object.keys(city.landmarks).length === 18, `${Object.keys(city.landmarks).length}`);
const net = buildRoadNetwork(map);
ok('路网节点 > 200', net.nodes.length > 200, `${net.nodes.length}`);
ok('路网路段 > 200', net.segments.length > 200, `${net.segments.length}`);
ok('车道 > 100', net.lanes.length > 100, `${net.lanes.length}`);
ok('碰撞盒 > 2000', city.colliders.length > 2000, `${city.colliders.length}`);
ok('分块流式加载', city.stats.chunks > 0 && city.stats.chunks < 120, `${city.stats.chunks}`);
ok('建筑高度表', Array.isArray(city.buildingHeights) && city.buildingHeights.length > 1000, `${city.buildingHeights.length}`);

console.log('\n== 地标位置 ==');
for (const [id, lm] of Object.entries(city.landmarks)) {
  ok(`${id} 有坐标`, Number.isFinite(lm.x) && Number.isFinite(lm.z));
}

console.log('\n== 随机路点 ==');
const rp = city.randomRoadPoint();
ok('randomRoadPoint 有坐标', rp && Number.isFinite(rp.x) && Number.isFinite(rp.z));

console.log('\n== 昼夜 ==');
for (const t of [0, 5, 9, 17, 19, 21.5, 24]) {
  let e = null;
  try { city.update(0.016, t); } catch (ex) { e = ex; }
  ok(`timeOfDay=${t} 不抛异常`, !e, e ? e.message : '');
}

console.log('\n== 画质切换 ==');
for (const q of ['low', 'medium', 'high']) {
  let e = null;
  try { city.setQuality(q); } catch (ex) { e = ex; }
  ok(`setQuality(${q}) 不抛异常`, !e, e ? e.message : '');
}

console.log('\n== 场景统计 ==');
let meshes = 0, tris = 0;
scene.traverse((o) => {
  if (o.isMesh) {
    meshes++;
    const g = o.geometry;
    if (g && g.index) tris += g.index.count / 3 * (o.count || 1);
    else if (g && g.attributes.position) tris += g.attributes.position.count / 3 * (o.count || 1);
  }
});
console.log(`  网格数 ${meshes}，三角形约 ${Math.round(tris / 1000)}k`);
ok('网格数 < 308（draw call 预算）', meshes < 308, `${meshes}`);

console.log('\n== dispose ==');
let e2 = null;
try { city.dispose(); } catch (ex) { e2 = ex; }
ok('dispose 不抛异常', !e2, e2 ? e2.message : '');

console.log(fail === 0 ? '\n全部通过\n' : `\n${fail} 项失败\n`);
process.exit(fail ? 1 : 0);
