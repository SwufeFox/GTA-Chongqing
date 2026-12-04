/* ============================================================
   _weaponcheck.mjs — 枪械型号库无头验收

   断言：
     (i)   WEAPON_SPECS 恰好 120 条，id 唯一，10 个类别各 ≥ 10 款，
           每条规格都带齐 caliber / lengthM / barrelM / weightKg 与造型参数；
     (ii)  120 款逐个 buildWeapon：三角面数 ≤ 1200、顶点无 NaN、
           材质分桶后 draw call ≤ 6、材质为模块级共享（userData.shared）；
     (iii) 包围盒合理：长度 0.15–1.6 m、宽度 < 0.30 m、高度 < 0.35 m，
           且与规格里的 lengthM 对得上（±1 cm）；
     (iv)  抽样 30 组两两比对：包围盒尺寸或三角面数必须不同
           （证明型号之间有真实差异，不是复制粘贴）；
     (v)   同一 spec 连续两次构建的包围盒完全一致（确定性）；
     (vi)  远景 LOD(lod=1) 三角面数明显少于近景，且仍保留轮廓。
   用法：node js/_weaponcheck.mjs    （墙钟 < 30 s）
   ============================================================ */

import assert from 'node:assert/strict';

/* ---------- 最小 DOM 桩（与 _vehdetail.mjs 同源） ---------- */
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
  addEventListener() {},
  removeEventListener() {},
  devicePixelRatio: 1,
  innerWidth: 1280,
  innerHeight: 720,
  location: { href: 'http://localhost/' },
};
globalThis.self = globalThis.window;
try {
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true });
} catch { /* 已有 navigator */ }
globalThis.localStorage = {
  _d: {},
  getItem(k) { return this._d[k] ?? null; },
  setItem(k, v) { this._d[k] = String(v); },
  removeItem(k) { delete this._d[k]; },
};

const t0 = Date.now();

const {
  WEAPON_KINDS, WEAPON_SPECS, buildWeapon, weaponTriangles, findWeapon, disposeWeapon,
} = await import('./render/weapons-catalog.js');

/* ---------------- 工具 ---------------- */

function triCount(group) {
  let tris = 0;
  group.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry;
    tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
  });
  return tris;
}

/** 包围盒 + NaN 检查。 */
function measure(group) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let bad = 0;
  group.traverse((o) => {
    if (!o.isMesh) return;
    const p = o.geometry.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) { bad++; continue; }
      if (x < min[0]) min[0] = x; if (x > max[0]) max[0] = x;
      if (y < min[1]) min[1] = y; if (y > max[1]) max[1] = y;
      if (z < min[2]) min[2] = z; if (z > max[2]) max[2] = z;
    }
  });
  return {
    bad,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    min, max,
  };
}

/* ---------------- (i) 规格表 ---------------- */

assert.equal(WEAPON_SPECS.length, 120, `型号数应为 120，实际 ${WEAPON_SPECS.length}`);

const ids = new Set();
const byKind = new Map();
for (const s of WEAPON_SPECS) {
  assert.ok(!ids.has(s.id), `型号 id 重复：${s.id}`);
  ids.add(s.id);
  byKind.set(s.kind, (byKind.get(s.kind) || 0) + 1);

  assert.equal(typeof s.name, 'string');
  assert.ok(s.name.length > 0, `${s.id} 缺中文名`);
  assert.equal(typeof s.caliber, 'string');
  assert.ok(s.caliber.length > 0, `${s.id} 缺口径`);
  assert.ok(Number.isFinite(s.lengthM) && s.lengthM >= 0.2 && s.lengthM <= 1.5,
    `${s.id} lengthM=${s.lengthM} 超出 0.2–1.5 m`);
  assert.ok(Number.isFinite(s.barrelM) && s.barrelM >= 0, `${s.id} barrelM 非法`);
  assert.ok(Number.isFinite(s.weightKg) && s.weightKg > 0, `${s.id} weightKg 非法`);

  // 造型参数：机匣形状 / 枪托 / 弹匣 / 握把 / 瞄具 / 颜色
  assert.ok(['rect', 'rounded', 'tubular', 'polymer'].includes(s.receiver), `${s.id} 机匣形状非法`);
  assert.ok(['fixed', 'folding', 'telescoping', 'skeleton', 'wood', 'none'].includes(s.stock.type), `${s.id} 枪托类型非法`);
  assert.ok(['box', 'stick', 'curve', 'drum', 'tube', 'none'].includes(s.mag.type), `${s.id} 弹匣类型非法`);
  assert.ok(['iron', 'reddot', 'holo', 'optic', 'scope', 'suppressor', 'none'].includes(s.sight.type), `${s.id} 瞄具类型非法`);
  assert.ok(Number.isFinite(s.grip.angle), `${s.id} 握把角度非法`);
  assert.ok(Number.isInteger(s.color) && Number.isInteger(s.metalColor), `${s.id} 颜色参数非法`);
  assert.ok(Number.isFinite(s.metalness) && s.metalness >= 0 && s.metalness <= 1, `${s.id} 金属度非法`);
  assert.ok(Number.isInteger(s.serrations) && s.serrations >= 0, `${s.id} 套筒纹路参数非法`);
  assert.equal(typeof s.ejectPort, 'boolean', `${s.id} 抛壳窗参数非法`);
  assert.equal(typeof s.guard, 'boolean', `${s.id} 扳机护圈参数非法`);
  assert.ok(['none', 'checkering', 'grooves', 'stipple', 'panel', 'ridges'].includes(s.grip.tex), `${s.id} 握把防滑纹非法`);
}

assert.ok(byKind.size >= 10, `类别数应 ≥ 10，实际 ${byKind.size}`);
for (const [kind, n] of byKind) {
  assert.ok(n >= 10, `类别 ${kind} 只有 ${n} 款，应 ≥ 10`);
}
for (const kind of Object.keys(WEAPON_KINDS)) {
  assert.ok(byKind.has(kind), `WEAPON_KINDS 里的 ${kind} 在规格表中没有对应型号`);
}
for (const kind of byKind.keys()) {
  assert.ok(WEAPON_KINDS[kind], `规格表里的类别 ${kind} 缺少元数据`);
}

// findWeapon
assert.equal(findWeapon('pistol_m1911').id, 'pistol_m1911');
assert.equal(findWeapon('__nope__'), null);

/* ---------------- (ii)(iii) 逐款构建 ---------------- */

const TRI_BUDGET = 1200;
const stats = [];
const boxes = new Map();
const triById = new Map();

for (const spec of WEAPON_SPECS) {
  const group = buildWeapon(spec, { lod: 0 });
  let meshes = 0;
  const mats = new Set();
  group.traverse((o) => {
    if (!o.isMesh) return;
    meshes++;
    mats.add(o.material);
    assert.ok(o.material.userData.shared === true, `${spec.id} 的材质不是模块级共享`);
  });
  assert.ok(meshes > 0, `${spec.id} 没有生成任何网格`);
  assert.ok(mats.size <= 6, `${spec.id} 材质分桶后仍有 ${mats.size} 个 draw call，超出预算`);

  const tris = triCount(group);
  assert.ok(tris <= TRI_BUDGET, `${spec.id} 三角面数 ${tris} 超出预算 ${TRI_BUDGET}`);
  assert.ok(tris > 40, `${spec.id} 只有 ${tris} 个三角形，模型过于简陋`);

  const m = measure(group);
  assert.equal(m.bad, 0, `${spec.id} 顶点出现 NaN / Infinity`);
  const [w, h, len] = m.size;
  assert.ok(len >= 0.15 && len <= 1.6, `${spec.id} 长度 ${len.toFixed(3)} m 超出 0.15–1.6 m`);
  assert.ok(w < 0.30, `${spec.id} 宽度 ${w.toFixed(3)} m 超出 0.30 m`);
  assert.ok(h < 0.35, `${spec.id} 高度 ${h.toFixed(3)} m 超出 0.35 m`);
  assert.ok(Math.abs(len - spec.lengthM) < 0.01,
    `${spec.id} 实际长度 ${len.toFixed(4)} 与规格 lengthM ${spec.lengthM} 对不上`);

  // 枪口朝 +Z：最前端必须在后端正 Z 侧
  assert.ok(m.max[2] > 0 && m.min[2] < 0, `${spec.id} 枪身没有以枪口 +Z / 枪托 -Z 摆放`);

  boxes.set(spec.id, m.size);
  triById.set(spec.id, tris);
  stats.push({ id: spec.id, kind: spec.kind, tris, size: m.size, meshes: mats.size });
  disposeWeapon(group);

  // weaponTriangles 的实测值必须与构建结果一致
  assert.equal(weaponTriangles(spec, { lod: 0 }), tris, `${spec.id} weaponTriangles 与实测不一致`);
}

/* ---------------- (iv) 抽样 30 组比对：必须真的有差异 ---------------- */

/* 确定性取样：同类别优先，再跨类别各取一半 */
const sameKindPairs = [];
for (const [kind, list] of (() => {
  const m = new Map();
  for (const s of WEAPON_SPECS) {
    if (!m.has(s.kind)) m.set(s.kind, []);
    m.get(s.kind).push(s.id);
  }
  return m;
})()) {
  for (let i = 0; i + 1 < list.length; i += 3) sameKindPairs.push([list[i], list[i + 1]]);
}
const allIds = WEAPON_SPECS.map((s) => s.id);
let seed = 0x9e3779b9;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const crossKindPairs = [];
while (crossKindPairs.length < 30 - sameKindPairs.length) {
  const a = allIds[Math.floor(rnd() * allIds.length)];
  const b = allIds[Math.floor(rnd() * allIds.length)];
  if (a !== b) crossKindPairs.push([a, b]);
}
const pairs = sameKindPairs.slice(0, 30).concat(crossKindPairs).slice(0, 30);

assert.ok(pairs.length >= 30, '抽样对数不足 30');
let sameBox = 0;
for (const [a, b] of pairs) {
  const sa = boxes.get(a);
  const sb = boxes.get(b);
  const diffBox = sa.some((v, i) => Math.abs(v - sb[i]) > 1e-5);
  const diffTri = triById.get(a) !== triById.get(b);
  if (!diffBox && !diffTri) {
    sameBox++;
    assert.fail(`${a} 与 ${b} 的包围盒与三角面数完全相同 —— 两款枪没有区别`);
  }
}
assert.equal(sameBox, 0);

/* ---------------- (v) 确定性：同 spec 构建两次必须一致 ---------------- */

for (const spec of WEAPON_SPECS) {
  const g1 = buildWeapon(spec, { lod: 0 });
  const m1 = measure(g1);
  disposeWeapon(g1);
  const g2 = buildWeapon(spec, { lod: 0 });
  const m2 = measure(g2);
  disposeWeapon(g2);
  assert.deepEqual(m1.size, m2.size, `${spec.id} 两次构建的包围盒不一致`);
}

/* ---------------- (vi) LOD：远景更省，但轮廓仍在 ---------------- */

/* 抽 40 款验证 LOD 足够（120 款全跑会让验收脚本慢一倍） */
for (let i = 0; i < WEAPON_SPECS.length; i += 3) {
  const spec = WEAPON_SPECS[i];
  const near = buildWeapon(spec, { lod: 0 });
  const nearTris = triCount(near);
  const nearBox = measure(near).size;
  disposeWeapon(near);
  const far = buildWeapon(spec, { lod: 1 });
  const farTris = triCount(far);
  const farBox = measure(far).size;
  disposeWeapon(far);
  assert.ok(farTris <= nearTris, `${spec.id} 远景 LOD 反而更费面数`);
  assert.ok(farTris < nearTris * 0.92, `${spec.id} 远景 LOD 简化不足（${farTris}/${nearTris}）`);
  assert.ok(farBox[2] > nearBox[2] * 0.7, `${spec.id} 远景 LOD 丢了枪身长度`);
}

/* ---------------- (vii) 源码级契约：不联网、不随机、不引外部库 ---------------- */

const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('./render/weapons-catalog.js', import.meta.url), 'utf8'));
/* 去掉注释再扫，否则文件头那句「不用 Math.random()」会把自己判为违规 */
const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
assert.ok(!/Math\.random/.test(code), '模型库不得使用 Math.random');
assert.ok(!/Date\.now|new Date\(/.test(code), '模型库不得使用 Date.now / new Date');
assert.ok(!/fetch\(|XMLHttpRequest|import\(/.test(code), '模型库不得发起网络请求');
assert.ok(!/from ['"]three['"]/.test(code), '模型库必须走 vendor/three.module.js');
assert.ok(code.includes("'../../vendor/three.module.js'"), '模型库必须引用 vendor/three.module.js');
assert.ok(!/require\(/.test(code), '模型库必须是纯 ES 模块');

/* ---------------- 统计 ---------------- */

const kindRows = [];
for (const kind of Object.keys(WEAPON_KINDS)) {
  const rows = stats.filter((r) => r.kind === kind);
  kindRows.push({
    kind,
    label: WEAPON_KINDS[kind].label,
    n: rows.length,
    min: Math.min(...rows.map((r) => r.tris)),
    max: Math.max(...rows.map((r) => r.tris)),
    lenMin: Math.min(...rows.map((r) => r.size[2])),
    lenMax: Math.max(...rows.map((r) => r.size[2])),
  });
}

const triAll = stats.map((r) => r.tris);
const lenAll = stats.map((r) => r.size[2]);
const matAll = stats.map((r) => r.meshes);

console.log('类别            型号数   三角面区间      长度区间(m)');
for (const r of kindRows) {
  console.log(
    `${r.kind.padEnd(14)} ${String(r.n).padStart(4)}   ` +
    `${String(r.min).padStart(5)} – ${String(r.max).padEnd(5)}   ` +
    `${r.lenMin.toFixed(3)} – ${r.lenMax.toFixed(3)}`,
  );
}
console.log(
  `\n型号总数 ${stats.length}　三角面 ${Math.min(...triAll)} – ${Math.max(...triAll)}（均值 ${(triAll.reduce((a, b) => a + b, 0) / triAll.length).toFixed(0)}）` +
  `　整枪长度 ${Math.min(...lenAll).toFixed(3)} – ${Math.max(...lenAll).toFixed(3)} m` +
  `　draw call ${Math.min(...matAll)} – ${Math.max(...matAll)}`,
);
console.log(`抽样比对 ${pairs.length} 组（同类别 ${Math.min(sameKindPairs.length, 30)} 组），无一款完全相同`);

const ms = Date.now() - t0;
console.log(`用时 ${ms} ms`);
if (ms >= 30000) assert.fail(`用时 ${ms} ms ≥ 30 s`);

console.log('PASS _weaponcheck');