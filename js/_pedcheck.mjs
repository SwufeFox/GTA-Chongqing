/* ============================================================
   _pedcheck.mjs — 人物型号库自检（Node，无 WebGL / 无 DOM）

   覆盖：
     1. 规格表：200 条、id 唯一、原型分布每类 ≥ 12
     2. 逐个构建：三角面 ≤ 3000、顶点无 NaN
     3. 脚底 Y ≈ 0，总高在 heightM ± 0.12 m 内
     4. userData 契约字段齐全，arms[0] === armL、legs[0] === legL
     5. 抽样 30 组：两款不同规格的包围盒或三角面数不同
     6. 确定性：同一 spec 两次构建包围盒一致

   退出码 0 = 全部通过。
   ============================================================ */

import assert from 'node:assert/strict';

const THREE = await import('../vendor/three.module.js');
const {
  PED_ARCHETYPES,
  PED_SPECS,
  buildPed,
  pedTriangles,
  findPed,
} = await import('./render/ped-catalog.js');

const TRI_BUDGET = 3000;
const HEIGHT_TOL = 0.12;
const FOOT_TOL = 0.02;

/* ---------- 工具 ---------- */

/** 递归收集 Group 下的所有 Mesh */
function meshesOf(group) {
  const out = [];
  group.traverse((o) => { if (o.isMesh && o.geometry) out.push(o); });
  return out;
}

/** 世界包围盒（Group 未入场景，updateWorldMatrix 就够） */
function bboxOf(group) {
  const box = new THREE.Box3();
  group.updateMatrixWorld(true);
  for (const mesh of meshesOf(group)) {
    const pos = mesh.geometry.getAttribute('position');
    const v = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      box.expandByPoint(v);
    }
  }
  return box;
}

/** 网格里的三角面数 */
function trisOf(group) {
  let n = 0;
  for (const mesh of meshesOf(group)) {
    const geo = mesh.geometry;
    n += geo.index ? geo.index.count / 3 : geo.getAttribute('position').count / 3;
  }
  return n;
}

/** 顶点里有没有 NaN / Infinity */
function hasNaN(group) {
  for (const mesh of meshesOf(group)) {
    for (const name of ['position', 'normal', 'color']) {
      const attr = mesh.geometry.getAttribute(name);
      if (!attr) continue;
      const arr = attr.array;
      for (let i = 0; i < arr.length; i++) {
        if (!Number.isFinite(arr[i])) return true;
      }
    }
  }
  return false;
}

/* ---------- 1. 规格表 ---------- */

console.log('== pedcheck：人物型号库 ==');

assert.ok(PED_SPECS.length === 200, `规格数应为 200，实际 ${PED_SPECS.length}`);

const ids = new Set();
for (const s of PED_SPECS) {
  assert.ok(!ids.has(s.id), `id 重复：${s.id}`);
  ids.add(s.id);
}
assert.equal(ids.size, 200, 'id 去重后应有 200 条');

const byArch = new Map();
for (const s of PED_SPECS) byArch.set(s.archetype, (byArch.get(s.archetype) || 0) + 1);
assert.ok(byArch.size >= 12, `原型数应 ≥ 12，实际 ${byArch.size}`);
for (const [arch, n] of byArch) {
  assert.ok(n >= 12, `原型 ${arch} 只有 ${n} 人，应 ≥ 12`);
}

/* 规格字段完整性 */
const REQUIRED = ['id', 'archetype', 'heightM', 'build', 'skin', 'hair', 'hairStyle', 'top', 'bottom', 'shoe', 'age'];
for (const s of PED_SPECS) {
  for (const k of REQUIRED) {
    assert.ok(s[k] !== undefined && s[k] !== null, `${s.id} 缺字段 ${k}`);
  }
  assert.ok(Array.isArray(s.accessories), `${s.id} 的 accessories 必须是数组`);
  assert.ok(s.heightM >= 1.55 && s.heightM <= 1.90, `${s.id} 身高 ${s.heightM} 越界`);
  assert.ok(PED_ARCHETYPES[s.archetype], `${s.id} 的原型 ${s.archetype} 未登记`);
}

/* findPed */
assert.equal(findPed(PED_SPECS[0].id), PED_SPECS[0], 'findPed 应按 id 命中');
assert.equal(findPed('ped_不存在的型号'), null, 'findPed 对未知 id 应返回 null');

/* ---------- 2~4. 逐个构建 ---------- */

let maxTris = 0;
let maxTrisId = '';
let minFoot = Infinity;
let maxFoot = -Infinity;
let minH = Infinity;
let maxH = -Infinity;
let worstH = 0;
let worstHId = '';
let nanCount = 0;
let contractBad = 0;
let bboxCache = new Map();

for (const spec of PED_SPECS) {
  const group = buildPed(spec);
  assert.ok(group && group.isGroup, `${spec.id} 构建失败`);
  assert.ok(group.children.length === 5, `${spec.id} 顶层应有 5 个 mesh`);

  const ud = group.userData;

  /* userData 契约（与 js/npc.js 的 makePedMesh 一致） */
  const contractOk =
    ud.body && ud.body.isMesh
    && Array.isArray(ud.arms) && ud.arms.length === 2
    && ud.arms[0] === ud.armL && ud.arms[1] === ud.armR
    && Array.isArray(ud.legs) && ud.legs.length === 2
    && ud.legs[0] === ud.legL && ud.legs[1] === ud.legR
    && ud.guardGun && ud.guardGun.isMesh && ud.guardGun.visible === false
    && typeof ud.shirt === 'number'
    && typeof ud.outfit === 'string'
    && typeof ud.smoke === 'boolean';
  if (!contractOk) {
    contractBad++;
    console.log(`  FAIL contract        ${spec.id}`);
  }

  /* 肢体枢轴必须在关节上：手臂原点在肩、腿原点在髋 */
  const armL = ud.armL;
  const armR = ud.armR;
  const legL = ud.legL;
  const legR = ud.legR;
  assert.ok(Math.abs(armL.position.y - spec.heightM * 0.818) < 0.02, `${spec.id} 手臂枢轴不在肩`);
  assert.ok(Math.abs(legL.position.y - spec.heightM * 0.505) < 0.02, `${spec.id} 腿枢轴不在髋`);
  /* 枪挂点必须挂在右手臂上，否则 npc.js 抬臂瞄准时枪不会跟着走 */
  assert.equal(ud.guardGun.parent, ud.armR, `${spec.id} 的 guardGun 未挂在 armR 上`);

  /* 三角面预算 */
  const tris = trisOf(group);
  const declared = pedTriangles(spec);
  assert.ok(tris === declared, `${spec.id} 的 pedTriangles(${tris}) 与实际(${declared}) 不一致`);
  assert.ok(tris <= TRI_BUDGET, `${spec.id} 三角面 ${tris} 超预算 ${TRI_BUDGET}`);
  if (tris > maxTris) { maxTris = tris; maxTrisId = spec.id; }

  /* 远景 LOD：去掉配饰细节，三角面不能更多 */
  const lodGroup = buildPed(spec, { lod: 1 });
  const lodTris = trisOf(lodGroup);
  assert.ok(lodTris <= tris, `${spec.id} 的 LOD1(${lodTris}) 比 LOD0(${tris}) 还贵`);
  assert.ok(pedTriangles(spec, { lod: 1 }) === lodTris, `${spec.id} 的 LOD1 三角面统计不一致`);
  lodGroup.traverse((m) => { if (m.isMesh) m.geometry.dispose(); });

  /* NaN */
  if (hasNaN(group)) {
    nanCount++;
    console.log(`  FAIL nan            ${spec.id}`);
  }

  /* 脚底与身高 */
  const box = bboxOf(group);
  bboxCache.set(spec.id, box);
  minFoot = Math.min(minFoot, box.min.y);
  maxFoot = Math.max(maxFoot, box.min.y);
  const h = box.max.y - box.min.y;
  minH = Math.min(minH, h);
  maxH = Math.max(maxH, h);
  const err = Math.abs(h - spec.heightM);
  if (err > worstH) { worstH = err; worstHId = spec.id; }

  /* 几何清理：check 里建出来的网格要释放，别把显存挂在 Node 上 */
  for (const mesh of meshesOf(group)) mesh.geometry.dispose();
}

assert.equal(nanCount, 0, `${nanCount} 个型号有 NaN 顶点`);
assert.equal(contractBad, 0, `${contractBad} 个型号的 userData 契约不完整`);

assert.ok(Math.abs(minFoot) <= FOOT_TOL, `脚底最低点 ${minFoot.toFixed(3)} 偏离地面`);
assert.ok(Math.abs(maxFoot) <= FOOT_TOL, `脚底最高点 ${maxFoot.toFixed(3)} 偏离地面`);
assert.ok(worstH <= HEIGHT_TOL, `${worstHId} 总高误差 ${worstH.toFixed(3)} > ${HEIGHT_TOL}`);

/* ---------- 5. 抽样 30 组：不同型号确实长得不一样 ---------- */

const rng = (() => {
  let a = 0x9e3779b9;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
})();

let distinct = 0;
for (let k = 0; k < 30; k++) {
  const i = Math.floor(rng() * PED_SPECS.length);
  let j = Math.floor(rng() * (PED_SPECS.length - 1));
  if (j >= i) j++;
  const a = PED_SPECS[i];
  const b = PED_SPECS[j];
  assert.notEqual(a.id, b.id, '抽样拿到同一型号');

  const ba = bboxCache.get(a.id);
  const bb = bboxCache.get(b.id);
  const sizeA = ba.getSize(new THREE.Vector3());
  const sizeB = bb.getSize(new THREE.Vector3());
  const boxDiff = Math.abs(sizeA.x - sizeB.x) > 1e-6
    || Math.abs(sizeA.y - sizeB.y) > 1e-6
    || Math.abs(sizeA.z - sizeB.z) > 1e-6;
  const triDiff = pedTriangles(a) !== pedTriangles(b);
  assert.ok(boxDiff || triDiff, `${a.id} 与 ${b.id} 的包围盒和三角面数完全相同（复制粘贴）`);
  if (boxDiff || triDiff) distinct++;
}

/* ---------- 6. 确定性 ---------- */

for (const spec of [PED_SPECS[0], PED_SPECS[37], PED_SPECS[123], PED_SPECS[199]]) {
  const g1 = buildPed(spec);
  const g2 = buildPed(spec);
  const b1 = bboxOf(g1);
  const b2 = bboxOf(g2);
  assert.ok(b1.equals(b2), `${spec.id} 两次构建包围盒不一致`);
  assert.equal(trisOf(g1), trisOf(g2), `${spec.id} 两次构建三角面数不一致`);
  for (const mesh of meshesOf(g1)) mesh.geometry.dispose();
  for (const mesh of meshesOf(g2)) mesh.geometry.dispose();
}

/* ---------- 统计 ---------- */

const archList = [...byArch.entries()].map(([k, v]) => `${k}:${v}`).join(' ');
console.log(`  info specs           ${PED_SPECS.length} 条 / ${byArch.size} 原型`);
console.log(`  info distribution    ${archList}`);
console.log(`  info triangles       最大 ${maxTris}（${maxTrisId}）/ 预算 ${TRI_BUDGET}`);
console.log(`  info footY           ${minFoot.toFixed(4)} ~ ${maxFoot.toFixed(4)} m`);
console.log(`  info height          实测 ${minH.toFixed(3)} ~ ${maxH.toFixed(3)} m，最大误差 ${worstH.toFixed(4)}（${worstHId}）`);
console.log(`  info sampledPairs    ${distinct}/30 组可区分`);

console.log('PASS pedcheck');
process.exit(0);
