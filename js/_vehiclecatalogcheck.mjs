/* ============================================================
   _vehiclecatalogcheck.mjs — 车型库无头验收

   检查 js/render/vehicle-catalog.js：
     1. 160 款、id 唯一、每类 ≥ 8
     2. 逐款构建：三角面 ≤ 15000、顶点无 NaN
     3. 车头 +Z、车轮触地 Y=0、包围盒长宽与规格一致
     4. wheels 是 InstancedMesh 且实例数 = wheelCount
     5. 抽样 30 组：两款不同规格的包围盒或面数不同
     6. 确定性：同 spec 两次构建结果一致
   ============================================================ */

import assert from 'node:assert/strict';

const THREE = await import('../vendor/three.module.js');
const {
  VEHICLE_CLASSES, VEHICLE_SPECS, buildVehicleBody, vehicleTriangles, findVehicle,
  vehicleSideHalfWidth,
} = await import('./render/vehicle-catalog.js');

const TRI_BUDGET = 15000;
const t0 = Date.now();

let fails = 0;
const fail = (msg) => { fails++; console.error('FAIL ' + msg); };

/** 取包围盒（车头 +Z / Y 向上 / X 居中） */
function bboxOf(group) {
  const box = new THREE.Box3().setFromObject(group);
  return {
    min: box.min.clone(),
    max: box.max.clone(),
    size: box.max.clone().sub(box.min),
  };
}

/** 遍历所有顶点检查 NaN / Infinity */
function assertFinite(group, tag) {
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const pos = o.geometry.attributes.position;
    if (!pos) return;
    const arr = pos.array;
    for (let i = 0; i < arr.length; i++) {
      if (!Number.isFinite(arr[i])) {
        fail(`${tag} 顶点出现非法数值（${o.name || 'mesh'} @${i}）`);
        return;
      }
    }
  });
}

/* ---------- 1. 规格表 ---------- */
assert.ok(Array.isArray(VEHICLE_SPECS), 'VEHICLE_SPECS 必须是数组');
if (VEHICLE_SPECS.length !== 160) fail(`VEHICLE_SPECS 长度 ${VEHICLE_SPECS.length} ≠ 160`);

const ids = new Set();
const names = new Set();
for (const s of VEHICLE_SPECS) {
  if (ids.has(s.id)) fail(`车型 id 重复：${s.id}`);
  ids.add(s.id);
  if (names.has(s.name)) fail(`车型名重复：${s.name}`);
  names.add(s.name);
  for (const key of [
    'id', 'class', 'name', 'lengthM', 'widthM', 'heightM', 'wheelbaseM', 'wheelR',
    'wheelCount', 'clearanceM', 'seats', 'bodyStyle', 'roofStyle', 'hasPickupBed',
    'hasSunroof', 'hasBullBar', 'hasRoofRack', 'hasSiren', 'hasLightBar', 'hasTaxiSign',
    'color', 'roofColor', 'trimColor', 'glassTint',
  ]) {
    if (s[key] === undefined) fail(`${s.id} 缺少字段 ${key}`);
  }
  if (![2, 3, 4, 6].includes(s.wheelCount)) fail(`${s.id} 轮数 ${s.wheelCount} 不在允许集合内`);
  if (s.wheelCount === s.wheelSlotsCount) fail(`${s.id} 轮数异常`);
}

const classCount = {};
for (const s of VEHICLE_SPECS) classCount[s.class] = (classCount[s.class] || 0) + 1;
for (const [cid, n] of Object.entries(classCount)) {
  if (n < 8) fail(`类别 ${cid} 只有 ${n} 款（应 ≥ 8）`);
  if (!VEHICLE_CLASSES[cid]) fail(`类别 ${cid} 没有登记在 VEHICLE_CLASSES 里`);
}
if (Object.keys(VEHICLE_CLASSES).length < 14) {
  fail(`VEHICLE_CLASSES 只有 ${Object.keys(VEHICLE_CLASSES).length} 个类别（应 ≥ 14）`);
}

/* 特色件必须落实在类别上 */
for (const s of VEHICLE_SPECS) {
  if (s.class === 'pickup' && !s.hasPickupBed) fail(`${s.id} 皮卡必须有货斗`);
  if (s.class === 'police' && !(s.hasSiren && s.hasLightBar)) fail(`${s.id} 警车必须有警灯与顶灯组`);
}

/* ---------- 2~4. 逐款构建 ---------- */
const boxes = new Map();
const triById = new Map();
const wheelCountById = new Map();

for (const spec of VEHICLE_SPECS) {
  const { group, parts } = buildVehicleBody(spec, { lod: 0 });

  /* 面数 */
  const tris = vehicleTriangles(spec);
  triById.set(spec.id, tris);
  if (tris > TRI_BUDGET) fail(`${spec.id} 三角面 ${tris} 超预算 ${TRI_BUDGET}`);

  /* 顶点无 NaN */
  assertFinite(group, spec.id);

  /* 契约字段 */
  assert.ok(parts && typeof parts === 'object', `${spec.id} 未返回 parts`);
  assert.ok(parts.wheels && parts.wheels.isInstancedMesh, `${spec.id} wheels 必须是 InstancedMesh`);
  assert.equal(parts.wheels.count, spec.wheelCount, `${spec.id} 轮实例数与规格不符`);
  assert.ok(Array.isArray(parts.wheelSlots) && parts.wheelSlots.length === spec.wheelCount,
    `${spec.id} wheelSlots 数量与轮数不符`);
  assert.ok(Array.isArray(parts.doors), `${spec.id} doors 必须是数组`);
  assert.ok(parts.glass === null || parts.glass.isMesh, `${spec.id} glass 必须是 mesh 或 null`);
  assert.ok(parts.lights === null || parts.lights.isMesh, `${spec.id} lights 必须是 mesh 或 null`);

  /* 车头 +Z：前轴的 z 必须比后轴大 */
  const fronts = parts.wheelSlots.filter((s) => s.front);
  const rears = parts.wheelSlots.filter((s) => !s.front);
  if (fronts.length) {
    const maxFront = Math.max(...fronts.map((s) => s.z));
    const minRear = rears.length ? Math.min(...rears.map((s) => s.z)) : -Infinity;
    if (!(maxFront > minRear)) fail(`${spec.id} 前轮没有比后轮靠前（车头应为 +Z）`);
  }

  /* 车轮触地 Y ≈ 0 */
  const box = bboxOf(group);
  if (Math.abs(box.min.y) > 0.02) fail(`${spec.id} 车轮最低点 Y=${box.min.y.toFixed(3)} 未触地`);
  if (box.min.y < -0.02) fail(`${spec.id} 车身穿地（Y=${box.min.y.toFixed(3)}）`);

  /* 包围盒：长度 / 宽度对得上规格 */
  const len = box.size.z;
  const wid = box.size.x;
  if (Math.abs(len - spec.lengthM) > 0.15) {
    fail(`${spec.id} 包围盒长度 ${len.toFixed(3)} 与 lengthM ${spec.lengthM} 偏差过大`);
  }
  if (Math.abs(wid - spec.widthM) > 0.1) {
    fail(`${spec.id} 包围盒宽度 ${wid.toFixed(3)} 与 widthM ${spec.widthM} 偏差过大`);
  }

  boxes.set(spec.id, box);
  wheelCountById.set(spec.id, parts.wheels.count);

  /* ---------- 车门：四轮车必须有左右各一扇前门 ---------- */
  if (spec.wheelCount === 4) {
    if (!Array.isArray(parts.doors) || parts.doors.length !== 2) {
      fail(`${spec.id} 四轮车的 parts.doors 应为 2（左右各一），实际 ${parts.doors?.length}`);
    } else {
      for (const hinge of parts.doors) {
        assert.ok(hinge.isObject3D, `${spec.id} 车门铰链必须是 Object3D`);
        // 铰链原点要落在车身长度范围内
        if (Math.abs(hinge.position.z) > spec.lengthM / 2) {
          fail(`${spec.id} 车门铰链原点在车身长度之外（z=${hinge.position.z.toFixed(3)}）`);
        }
        if (Math.abs(hinge.position.x) > spec.widthM / 2 + 0.03) {
          fail(`${spec.id} 车门铰链原点在车身宽度之外（x=${hinge.position.x.toFixed(3)}）`);
        }
        // 门板要贴着车身侧面：门板顶点与该处车身半宽的间隙 ≤ 3 cm
        const panel = hinge.getObjectByName('doorPanel');
        if (!panel) {
          fail(`${spec.id} 车门铰链下没有 doorPanel`);
        } else {
          panel.updateWorldMatrix(true, false);
          const pos = panel.geometry.attributes.position;
          let worst = 0;
          for (let i = 0; i < pos.count; i++) {
            const v = new THREE.Vector3().fromBufferAttribute(pos, i);
            panel.localToWorld(v);
            const surf = vehicleSideHalfWidth(spec, v.z, v.y);
            worst = Math.max(worst, Math.abs(Math.abs(v.x) - surf));
          }
          if (worst > 0.03) {
            fail(`${spec.id} 门板与车身侧面间隙 ${worst.toFixed(3)} m 超 3 cm`);
          }
        }
      }
      // 门板范围要能摆门把手
      if (!Array.isArray(parts.doorBounds) || parts.doorBounds.length !== 2) {
        fail(`${spec.id} parts.doorBounds 应为 2 项`);
      } else {
        for (const b of parts.doorBounds) {
          for (const k of ['xMin', 'xMax', 'yMin', 'yMax']) {
            if (!Number.isFinite(b[k])) fail(`${spec.id} doorBounds.${k} 不是有限数`);
          }
          if (b.xMax - b.xMin < 0.005) fail(`${spec.id} doorBounds 的门板厚度异常`);
          if (b.zMax - b.zMin < 0.3) fail(`${spec.id} doorBounds 的门板长度异常`);
          if (b.yMax - b.yMin < 0.3) fail(`${spec.id} doorBounds 的门板高度异常`);
        }
      }
    }
  }

  /* 释放（材质与轮子几何是共享的，不能动） */
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    if (!o.geometry.userData.shared) o.geometry.dispose();
  });
}

/* ---------- 5. 抽样比对：不同型号必须真的不一样 ---------- */
const sampleRng = (() => {
  let a = 0x9e3779b9;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
})();
let diffChecked = 0;
for (let i = 0; i < 30; i++) {
  const a = VEHICLE_SPECS[Math.floor(sampleRng() * VEHICLE_SPECS.length)];
  const b = VEHICLE_SPECS[Math.floor(sampleRng() * VEHICLE_SPECS.length)];
  if (a.id === b.id) continue;
  const ba = boxes.get(a.id);
  const bb = boxes.get(b.id);
  const sameBox = ba.size.distanceTo(bb.size) < 1e-6;
  const sameTri = triById.get(a.id) === triById.get(b.id);
  if (sameBox && sameTri) {
    fail(`${a.id} 与 ${b.id} 的包围盒和面数完全相同（疑似复制粘贴）`);
  }
  diffChecked++;
}
if (diffChecked < 20) fail(`抽样比对只完成 ${diffChecked} 组`);

/* ---------- 6. 确定性：同一 spec 构建两次结果一致 ---------- */
for (const spec of VEHICLE_SPECS) {
  const one = buildVehicleBody(spec, { lod: 0 });
  const two = buildVehicleBody(spec, { lod: 0 });
  const b1 = bboxOf(one.group);
  const b2 = bboxOf(two.group);
  if (b1.min.distanceTo(b2.min) > 1e-9 || b1.max.distanceTo(b2.max) > 1e-9) {
    fail(`${spec.id} 两次构建的包围盒不一致`);
  }
  for (const g of [one.group, two.group]) {
    g.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      if (!o.geometry.userData.shared) o.geometry.dispose();
    });
  }
}

/* 远景 LOD 也要能构建，且更省面；车门接口在两种 LOD 下一致 */
for (const spec of VEHICLE_SPECS) {
  const near = vehicleTriangles(spec, { lod: 0 });
  const far = vehicleTriangles(spec, { lod: 1 });
  if (far > near) fail(`${spec.id} 远景 LOD 面数反而更多（${far} > ${near}）`);
  if (spec.wheelCount === 4) {
    const farParts = buildVehicleBody(spec, { lod: 1 }).parts;
    if (!farParts.doors || farParts.doors.length !== 2) {
      fail(`${spec.id} 远景 LOD 缺车门（${farParts.doors?.length}）`);
    }
  }
}

/* findVehicle */
assert.equal(findVehicle(VEHICLE_SPECS[0].id).id, VEHICLE_SPECS[0].id);
if (findVehicle('car_not_exist') !== null) fail('findVehicle 对不存在的 id 应返回 null');

/* ---------- 汇总 ---------- */
const triVals = [...triById.values()];
const minTri = Math.min(...triVals);
const maxTri = Math.max(...triVals);
const avgTri = Math.round(triVals.reduce((a, b) => a + b, 0) / triVals.length);
const classRows = Object.entries(classCount)
  .map(([c, n]) => `${c}:${n}`).join(' ');

console.log(`车型 ${VEHICLE_SPECS.length} 款 / 类别 ${Object.keys(VEHICLE_CLASSES).length} 个 —— ${classRows}`);
console.log(`三角面 最小 ${minTri} / 平均 ${avgTri} / 最大 ${maxTri}（预算 ${TRI_BUDGET}）`);
console.log(`轮数分布 ${[...new Set(VEHICLE_SPECS.map((s) => s.wheelCount))].sort().join(',')}`);
console.log(`用时 ${Date.now() - t0} ms`);

if (fails) {
  console.error(`\n${fails} 项未通过`);
  process.exit(1);
}
console.log('PASS _vehiclecatalogcheck');
