/* ============================================================
   props.js — 街面杂物
   路边要有东西，城市才像城市。
   全部用 InstancedMesh：几百个物件只占几个 draw call。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, terrainHeightAt, surfaceHeightAt } from './state.js';
import { MAP_W, MAP_H, CELL, LANDMARKS, START_CELL, cellToWorld } from './mapdata.js';
import { makeRng } from './core.js';
import { ASPHALT_HALF } from './world/streets.js';
import { CHAPTERS } from './missions.js';
import { registerLampSpots } from './render/lightpools.js';

function mergePropParts(parts) {
  const geos = [];
  for (const p of parts) {
    const raw = p.geo || new THREE.BoxGeometry(p.w, p.h, p.d);
    if (p.x || p.y || p.z || p.rx || p.ry || p.rz) {
      raw.applyMatrix4(new THREE.Matrix4().compose(
        new THREE.Vector3(p.x || 0, p.y || 0, p.z || 0),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(p.rx || 0, p.ry || 0, p.rz || 0)),
        new THREE.Vector3(1, 1, 1)
      ));
    }
    const flat = raw.index ? raw.toNonIndexed() : raw;
    if (flat !== raw) raw.dispose();
    const col = Array.isArray(p.color)
      ? new THREE.Color().setRGB(p.color[0], p.color[1], p.color[2])
      : new THREE.Color(p.color ?? 0xffffff);
    const n = flat.attributes.position.count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      arr[i * 3] = col.r; arr[i * 3 + 1] = col.g; arr[i * 3 + 2] = col.b;
    }
    flat.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    geos.push(flat);
  }
  let total = 0;
  for (const g of geos) total += g.attributes.position.count;
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  let o = 0;
  for (const g of geos) {
    pos.set(g.attributes.position.array, o * 3);
    if (g.attributes.normal) nor.set(g.attributes.normal.array, o * 3);
    col.set(g.attributes.color.array, o * 3);
    o += g.attributes.position.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.computeBoundingSphere();
  return out;
}

/* ---------------- 夜市摊位 / 街面杂物的小几何 ---------------- */

/** 三个顶点的三角面（无索引），用于方伞伞面这种非盒体部件。 */
function triPart(a, b, c, color) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([...a, ...b, ...c]), 3));
  g.computeVertexNormals();
  return { geo: g, color };
}

/** 小吃摊：3.0×1.6 柜台、四柱、双色斜条纹雨棚、摊前两凳、侧边两货箱、棚下暖灯。 */
function foodStallGeometry() {
  const parts = [];
  const wood = 0x7d5f3e, top = 0xb49d78, steel = 0x4e4b44;
  const red = 0xa83c34, cream = 0xd8c9a6;
  parts.push({ w: 3.0, h: 0.88, d: 1.54, x: 0, y: 0.44, z: 0, color: wood });
  parts.push({ w: 3.1, h: 0.07, d: 1.66, x: 0, y: 0.915, z: 0, color: top });
  parts.push({ w: 2.5, h: 0.46, d: 0.04, x: 0, y: 0.46, z: 0.78, color: 0x8f332b });
  for (const sx of [-1.5, 1.5]) {
    for (const sz of [-0.82, 0.82]) {
      parts.push({ w: 0.08, h: 2.45, d: 0.08, x: sx, y: 1.225, z: sz, color: steel });
    }
  }
  // 双色斜条纹雨棚：宽 3.4 m，8 条布幅，前低后高
  const stripe = 3.4 / 8;
  for (let i = 0; i < 8; i++) {
    parts.push({
      w: stripe, h: 0.05, d: 2.16,
      x: -1.7 + (i + 0.5) * stripe, y: 2.44, z: 0.02,
      rx: -0.13, color: i % 2 ? cream : red,
    });
  }
  parts.push({ w: 3.4, h: 0.15, d: 0.04, x: 0, y: 2.3, z: 1.1, color: red });
  // 棚下暖灯泡（并进摊位几何，用高亮顶点色当自发光）
  parts.push({ w: 0.13, h: 0.16, d: 0.13, x: 0, y: 2.2, z: -0.2, color: [2.4, 1.75, 0.95] });
  // 摊前两条长凳
  for (const sx of [-0.8, 0.8]) {
    parts.push({ w: 0.92, h: 0.07, d: 0.32, x: sx, y: 0.42, z: 1.36, color: 0xad4a38 });
    for (const lx of [-0.34, 0.34]) {
      parts.push({ w: 0.07, h: 0.38, d: 0.28, x: sx + lx, y: 0.19, z: 1.36, color: 0x6f3a2e });
    }
  }
  // 摊侧两只货箱
  parts.push({ w: 0.48, h: 0.38, d: 0.42, x: -1.88, y: 0.19, z: -0.22, color: 0x2f6d9c });
  parts.push({ w: 0.44, h: 0.34, d: 0.4, x: -1.88, y: 0.55, z: -0.22, color: 0x3f7f56 });
  return mergePropParts(parts);
}

/** 杂货摊：2.2×1.4 矮桌、分色方伞、桌下纸箱、两个编织筐、斜靠招牌板、暖灯。 */
function groceryStallGeometry() {
  const parts = [];
  const wood = 0x74583a, top = 0xa8875e;
  parts.push({ w: 2.2, h: 0.72, d: 1.36, x: 0, y: 0.36, z: 0, color: wood });
  parts.push({ w: 2.3, h: 0.06, d: 1.5, x: 0, y: 0.75, z: 0, color: top });
  parts.push({ w: 2.1, h: 0.4, d: 0.03, x: 0, y: 0.44, z: 0.7, color: 0x9a3e36 });
  // 伞杆 + 方伞伞面（2.6×1.8，四片布分色）
  parts.push({ w: 0.07, h: 2.4, d: 0.07, x: 0, y: 1.2, z: -0.4, color: 0x55504a });
  const apex = [0, 2.98, 0];
  const a = [-1.3, 2.42, -0.9], b = [1.3, 2.42, -0.9];
  const c = [1.3, 2.42, 0.9], d = [-1.3, 2.42, 0.9];
  parts.push(triPart(a, apex, b, 0xb4443a));
  parts.push(triPart(b, apex, c, 0xd8c9a6));
  parts.push(triPart(c, apex, d, 0xb4443a));
  parts.push(triPart(d, apex, a, 0xd8c9a6));
  parts.push({ w: 0.05, h: 0.16, d: 0.05, x: 0, y: 3.04, z: 0, color: 0x777066 });
  // 桌下纸箱
  parts.push({ w: 0.56, h: 0.36, d: 0.42, x: -0.52, y: 0.18, z: 0.08, color: 0x8f7048 });
  parts.push({ w: 0.5, h: 0.32, d: 0.4, x: 0.5, y: 0.16, z: 0.1, color: 0x7b5e3c });
  // 编织筐
  for (const sx of [-0.66, 0.68]) {
    parts.push({ geo: new THREE.CylinderGeometry(0.19, 0.16, 0.26, 7), x: sx, y: 0.9, z: 0.12, color: 0xc19a5e });
  }
  // 斜靠招牌板
  parts.push({ w: 0.72, h: 1.0, d: 0.05, x: 1.14, y: 0.5, z: -0.36, rz: 0.2, rx: -0.08, color: 0xd9c8a2 });
  // 伞下暖灯泡
  parts.push({ w: 0.12, h: 0.15, d: 0.12, x: 0, y: 2.24, z: -0.16, color: [2.4, 1.75, 0.95] });
  return mergePropParts(parts);
}

/** 街面杂物 A：啤酒箱 / 纸箱 / 塑料凳共用的箱体（顶点色偏白，靠 instanceColor 上色）。 */
function clutterBoxGeometry() {
  const parts = [
    { w: 0.46, h: 0.05, d: 0.36, x: 0, y: 0.025, z: 0, color: 0xf2f2f2 },
    { w: 0.46, h: 0.3, d: 0.03, x: 0, y: 0.17, z: 0.165, color: 0xffffff },
    { w: 0.46, h: 0.3, d: 0.03, x: 0, y: 0.17, z: -0.165, color: 0xffffff },
    { w: 0.03, h: 0.3, d: 0.36, x: 0.215, y: 0.17, z: 0, color: 0xf6f6f6 },
    { w: 0.03, h: 0.3, d: 0.36, x: -0.215, y: 0.17, z: 0, color: 0xf6f6f6 },
    { w: 0.46, h: 0.035, d: 0.014, x: 0, y: 0.11, z: 0.184, color: 0xc8c8c8 },
    { w: 0.46, h: 0.035, d: 0.014, x: 0, y: 0.23, z: 0.184, color: 0xc8c8c8 },
    { w: 0.09, h: 0.035, d: 0.02, x: 0.13, y: 0.3, z: 0.18, color: 0xb0b0b0 },
    { w: 0.09, h: 0.035, d: 0.02, x: -0.13, y: 0.3, z: 0.18, color: 0xb0b0b0 },
  ];
  return mergePropParts(parts);
}

/** 街面杂物 B：煤气罐 / 消防栓 / 石墩 / 旧轮胎 / 垃圾袋共用的矮圆柱（靠缩放与 instanceColor 区分）。 */
function clutterRoundGeometry() {
  const parts = [
    { geo: new THREE.CylinderGeometry(0.21, 0.22, 0.05, 8), x: 0, y: 0.025, z: 0, color: 0xd8d8d8 },
    { geo: new THREE.CylinderGeometry(0.18, 0.21, 0.56, 8), x: 0, y: 0.33, z: 0, color: 0xffffff },
    { geo: new THREE.CylinderGeometry(0.14, 0.18, 0.08, 8), x: 0, y: 0.65, z: 0, color: 0xe6e6e6 },
    { w: 0.07, h: 0.1, d: 0.07, x: 0, y: 0.74, z: 0, color: 0x9c9c9c },
    { geo: new THREE.CylinderGeometry(0.05, 0.05, 0.13, 6), x: 0.21, y: 0.46, z: 0, rz: Math.PI / 2, color: 0xdedede },
    { geo: new THREE.CylinderGeometry(0.05, 0.05, 0.13, 6), x: -0.21, y: 0.46, z: 0, rz: Math.PI / 2, color: 0xdedede },
  ];
  return mergePropParts(parts);
}

/** 把实例数组塞进一个 InstancedMesh（每个 mesh 一次 draw call）。 */
function addInstanced(scene, geo, mat, items, castShadow = false) {
  if (!items.length) return null;
  const mesh = new THREE.InstancedMesh(geo, mat, items.length);
  const m = new THREE.Matrix4();
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const e = new THREE.Euler(0, 0, 0, 'YXZ');
  const c = new THREE.Color();
  items.forEach((it, i) => {
    p.set(it.x, it.y, it.z);
    e.set(0, it.yaw || 0, 0);
    q.setFromEuler(e);
    s.set(it.sx ?? 1, it.sy ?? 1, it.sz ?? 1);
    m.compose(p, q, s);
    mesh.setMatrixAt(i, m);
    if (it.color != null) {
      c.setHex(it.color);
      mesh.setColorAt(i, c);
    }
  });
  mesh.castShadow = castShadow;
  mesh.receiveShadow = true;
  scene.add(mesh);
  return mesh;
}

/**
 * 沿路摆放街面物件（复合石材花坛、双分类垃圾桶、黄桷行道树）。
 * 候车亭由 city.js 统一摆放（3 处站台），这里不再重复生成。
 * 随机流每次调用都从固定种子重来：世界重建时布局必须与上一次逐项一致。
 */
export function buildStreetProps(scene, map, existingColliders = []) {
  if (!map) return [];
  // 真实地图的街道家具已由 world/realcity.js 按 OSM 道路 / 绿地 / POI 生成，
  // 这里不再遍历 72 万格栅格（旧实现会把启动拖到几十秒）。
  if (map.realMap) return [];
  const rng = makeRng(778899);
  const halfW = (MAP_W * CELL) / 2;
  const halfH = (MAP_H * CELL) / 2;

  const isRoad = (cx, cy) => {
    if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
    return map.road[cy * MAP_W + cx] === 1;
  };
  const isLand = (cx, cy) => {
    if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
    return map.cells[cy * MAP_W + cx] === 1;
  };

  const overlapsBuilding = (x, z, pad = 1.6) => {
    for (let i = 0; i < existingColliders.length; i++) {
      const b = existingColliders[i];
      if (Math.abs(x - b.x) < b.hw + pad && Math.abs(z - b.z) < b.hd + pad) return true;
    }
    return false;
  };

  const curb = [];
  for (let cy = 1; cy < MAP_H - 1; cy++) {
    for (let cx = 1; cx < MAP_W - 1; cx++) {
      if (!isLand(cx, cy) || isRoad(cx, cy)) continue;
      const dirs = [];
      if (isRoad(cx - 1, cy)) dirs.push([-1, 0]);
      if (isRoad(cx + 1, cy)) dirs.push([1, 0]);
      if (isRoad(cx, cy - 1)) dirs.push([0, -1]);
      if (isRoad(cx, cy + 1)) dirs.push([0, 1]);
      if (dirs.length) curb.push({ cx, cy, dirs });
    }
  }
  if (!curb.length) return [];

  const planters = [];
  const bins = [];
  const trees = [];
  const propColliders = [];

  for (const item of curb) {
    const wx = (item.cx + 0.5) * CELL - halfW;
    const wz = (item.cy + 0.5) * CELL - halfH;
    const n = 1 + Math.floor(rng() * 2);
    for (let i = 0; i < n; i++) {
      const d = item.dirs[Math.floor(rng() * item.dirs.length)];
      const edgeDist = CELL * 0.5 - (2.0 + rng() * 1.4);
      const along = (rng() - 0.5) * (CELL * 0.65);
      const px = wx + d[0] * edgeDist + d[1] * along;
      const pz = wz + d[1] * edgeDist + d[0] * along;

      const py = terrainHeightAt(px, pz);
      const r = rng();
      if (overlapsBuilding(px, pz, 1.6)) {
        continue;
      } else if (r < 0.36) {
        planters.push({ x: px, z: pz, y: py, s: 0.85 + rng() * 0.35 });
        propColliders.push({ x: px, z: pz, hw: 0.82, hd: 0.82, h: py + 1.25 });
      } else if (r < 0.64) {
        bins.push({ x: px, z: pz, y: py, s: 0.9 + rng() * 0.25 });
      } else {
        const s = 0.85 + rng() * 0.45;
        trees.push({ x: px, z: pz, y: py, s });
        propColliders.push({ x: px, z: pz, hw: 0.38 * s, hd: 0.38 * s, h: py + 3.6 * s });
      }
    }
  }

  const matVtx = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0.06 });

  /* ---------------- 复合石材花坛 ---------------- */
  if (planters.length) {
    const geo = mergePropParts([
      { w: 1.56, h: 0.22, d: 1.56, x: 0, y: 0.11, z: 0, color: 0x3a3e48 },
      { w: 1.44, h: 0.46, d: 1.44, x: 0, y: 0.42, z: 0, color: 0x5c5750 },
      { w: 1.56, h: 0.10, d: 1.56, x: 0, y: 0.68, z: 0, color: 0x767068 },
      { w: 1.28, h: 0.08, d: 1.28, x: 0, y: 0.70, z: 0, color: 0x261d17 },
      { geo: new THREE.DodecahedronGeometry(0.46, 0), x: 0, y: 1.05, z: 0, color: 0x2f6a3c },
      { geo: new THREE.DodecahedronGeometry(0.32, 0), x: -0.26, y: 0.95, z: 0.20, color: 0x3a7d46 },
      { geo: new THREE.DodecahedronGeometry(0.30, 0), x: 0.24, y: 0.96, z: -0.18, color: 0x275833 },
    ]);
    const mesh = new THREE.InstancedMesh(geo, matVtx, planters.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    const p = new THREE.Vector3();
    const pCol = new THREE.Color();
    planters.forEach((it, i) => {
      p.set(it.x, it.y, it.z);
      s.set(it.s, it.s, it.s);
      m.compose(p, q, s);
      mesh.setMatrixAt(i, m);
      const tone = 0.90 + ((i * 73) % 21) * 0.01;
      pCol.setRGB(tone, tone * (0.98 + ((i * 19) % 5) * 0.01), tone * 0.97);
      mesh.setColorAt(i, pCol);
    });
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
  }

  /* ---------------- 城市双分类环保箱 ---------------- */
  if (bins.length) {
    const geo = mergePropParts([
      { w: 0.86, h: 0.10, d: 0.48, x: 0, y: 0.05, z: 0, color: 0x1b1e26 },
      { w: 0.36, h: 0.72, d: 0.42, x: -0.21, y: 0.44, z: 0, color: 0x245c44 },
      { w: 0.36, h: 0.72, d: 0.42, x: 0.21, y: 0.44, z: 0, color: 0x2d3340 },
      { w: 0.88, h: 0.08, d: 0.48, x: 0, y: 0.84, z: 0, color: 0x454c5a },
      { w: 0.04, h: 0.22, d: 0.42, x: -0.42, y: 0.94, z: 0, color: 0x2a2f3a },
      { w: 0.04, h: 0.22, d: 0.42, x: 0.42, y: 0.94, z: 0, color: 0x2a2f3a },
      { w: 0.90, h: 0.06, d: 0.50, x: 0, y: 1.04, z: 0, color: 0x353c48 },
    ]);
    const mesh = new THREE.InstancedMesh(geo, matVtx, bins.length);
    const m = new THREE.Matrix4();
    bins.forEach((it, i) => {
      m.makeTranslation(it.x, it.y, it.z);
      mesh.setMatrixAt(i, m);
    });
    mesh.castShadow = true;
    scene.add(mesh);
  }

  /* ---------------- 街道黄桷行道树（分叉枝干 + 三簇蓬松绿冠） ---------------- */
  if (trees.length) {
    const geo = mergePropParts([
      { geo: new THREE.CylinderGeometry(0.18, 0.32, 2.5, 7), x: 0, y: 1.25, z: 0, color: 0x523c2c },
      { geo: new THREE.CylinderGeometry(0.10, 0.16, 1.3, 6), x: -0.32, y: 2.75, z: 0.18, rz: 0.42, color: 0x4b3628 },
      { geo: new THREE.CylinderGeometry(0.10, 0.16, 1.3, 6), x: 0.34, y: 2.75, z: -0.15, rz: -0.40, color: 0x4b3628 },
      { geo: new THREE.DodecahedronGeometry(1.32, 0), x: 0, y: 3.85, z: 0, color: 0x2d663a },
      { geo: new THREE.DodecahedronGeometry(0.95, 0), x: -0.78, y: 3.35, z: 0.45, color: 0x377644 },
      { geo: new THREE.DodecahedronGeometry(0.92, 0), x: 0.72, y: 3.45, z: -0.42, color: 0x245531 },
    ]);
    const mesh = new THREE.InstancedMesh(geo, matVtx, trees.length);
    const m = new THREE.Matrix4();
    const sVec = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const pVec = new THREE.Vector3();
    const tCol = new THREE.Color();
    trees.forEach((it, i) => {
      pVec.set(it.x, it.y, it.z);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), ((i * 137) % 360) * Math.PI / 180);
      sVec.set(it.s, it.s * (0.92 + ((i * 29) % 17) * 0.01), it.s);
      m.compose(pVec, q, sVec);
      mesh.setMatrixAt(i, m);
      const gShift = 0.88 + ((i * 53) % 25) * 0.01;
      tCol.setRGB(gShift * 0.95, gShift * 1.03, gShift * 0.92);
      mesh.setColorAt(i, tCol);
    });
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = true;
    scene.add(mesh);
  }

  /* 公交候车亭不在这里生成：city.js 的街面家具已经按「只有一面临街的干净地块」
     挑了 3 处站台（带灯箱 / 雨棚 / 长椅 / 碰撞）。旧版这里每 6% 的临街格就塞一个，
     实测 128 座候车亭 —— 既重复又挡住人行道。 */

  /* ---------------- 十八梯夜市：摊位 / 摊位灯泡 / 街面杂物 ---------------- */

  const marketLm = LANDMARKS.find((l) => l.id === 'market');
  const market = marketLm ? cellToWorld(marketLm.cx, marketLm.cy) : cellToWorld(58, 60);
  const spawn = cellToWorld(START_CELL.cx, START_CELL.cy);

  // 任务标记（起点 + 目标格）：摊位不摆在这些点 4.5 m 内。
  const markerPts = [];
  for (const ch of CHAPTERS) {
    if (ch.start) markerPts.push(cellToWorld(ch.start.cx, ch.start.cy));
    for (const o of ch.objectives || []) {
      if (Number.isFinite(o.cx) && Number.isFinite(o.cy)) markerPts.push(cellToWorld(o.cx, o.cy));
    }
  }

  // 可摆摊 / 摆杂物的人行地面：陆地，或道路格沥青带以外的人行道；
  // 桥面、水面、车道、路口一律不要。
  const pedestrianGround = (x, z) => {
    const cx = Math.floor(x / CELL + MAP_W / 2);
    const cy = Math.floor(z / CELL + MAP_H / 2);
    if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
    const i = cy * MAP_W + cx;
    if (map.cells[i] !== 1) return false;
    if (map.road[i] !== 1) return true;
    const ns = isRoad(cx, cy - 1) || isRoad(cx, cy + 1);
    const ew = isRoad(cx - 1, cy) || isRoad(cx + 1, cy);
    if (ns && ew) return false;                 // 路口：让开斑马线与转弯半径
    const w = cellToWorld(cx, cy);
    const across = ew ? Math.abs(z - w.z) : Math.abs(x - w.x);
    return across > ASPHALT_HALF + 1.0;         // 沥青外 1 m，确实站在人行道上
  };

  const hitsCollider = (x, z, hw, hd, pad, list) => {
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (Math.abs(x - b.x) < b.hw + hw + pad && Math.abs(z - b.z) < b.hd + hd + pad) return true;
    }
    return false;
  };

  const nearMarket = (b) => Math.abs(b.x - market.x) < 34 && Math.abs(b.z - market.z) < 34;
  const stallBlockers = existingColliders.filter(nearMarket).concat(propColliders);

  // 14~24 m 环带里随机找位；用固定种子，世界重建布局逐项一致。
  const stallRng = makeRng(0x51ee7);
  const stallCands = [];
  const STALL_TARGET = 16;
  for (let attempt = 0; attempt < 12000 && stallCands.length < STALL_TARGET; attempt++) {
    const ang = stallRng() * Math.PI * 2;
    const rad = 14.2 + stallRng() * 9.8;
    const x = market.x + Math.cos(ang) * rad;
    const z = market.z + Math.sin(ang) * rad;
    if (!pedestrianGround(x, z)) continue;
    if (Math.hypot(x - spawn.x, z - spawn.z) < 8) continue;
    let blocked = false;
    for (let i = 0; i < markerPts.length; i++) {
      if (Math.hypot(x - markerPts[i].x, z - markerPts[i].z) < 4.5) { blocked = true; break; }
    }
    if (blocked) continue;
    const yaw = Math.atan2(market.x - x, market.z - z);
    const c = Math.abs(Math.cos(yaw)), s = Math.abs(Math.sin(yaw));
    const hw = c * 1.5 + s * 0.8;
    const hd = s * 1.5 + c * 0.8;
    // 离夜市大棚（27×27 地坪 + 0.3 m 屋檐）留出摊位实际占地，别钻进棚子/柜台里。
    if (Math.abs(x - market.x) < 14.1 + hw && Math.abs(z - market.z) < 14.1 + hd) continue;
    if (hitsCollider(x, z, hw, hd, 0.6, stallBlockers)) continue;
    // 台面四角也必须落在人行地面上，避免半截伸进车道。
    let cornersOk = true;
    for (const [sx, sz] of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) {
      if (!pedestrianGround(x + sx * hw, z + sz * hd)) { cornersOk = false; break; }
    }
    if (!cornersOk) continue;
    let tooClose = false;
    for (let i = 0; i < stallCands.length; i++) {
      if (Math.hypot(stallCands[i].x - x, stallCands[i].z - z) < 4.4) { tooClose = true; break; }
    }
    if (tooClose) continue;
    const y = surfaceHeightAt(x, z);
    if (!Number.isFinite(y)) continue;
    stallCands.push({ x, z, y, yaw, hw, hd });
  }

  // 9 个小吃摊 + 7 个杂货摊（候选不足时按比例分，仍保持小吃摊为主）。
  const foodCount = Math.max(1, Math.min(9, Math.round(stallCands.length * (9 / STALL_TARGET))));
  const foodStalls = stallCands.slice(0, foodCount);
  const groceryStalls = stallCands.slice(foodCount);

  const matStall = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.86, metalness: 0.04, side: THREE.DoubleSide,
  });
  const foodGeo = foodStallGeometry();
  const groceryGeo = groceryStallGeometry();
  const stallTints = [0xffffff, 0xf2e4d2, 0xe8f0e8, 0xf6e8cc, 0xeee6f2];
  addInstanced(scene, foodGeo, matStall, foodStalls.map((s, i) => ({
    ...s, color: stallTints[i % stallTints.length],
  })));
  addInstanced(scene, groceryGeo, matStall, groceryStalls.map((s, i) => ({
    ...s, color: stallTints[(i + 2) % stallTints.length],
  })));

  // 摊位的碰撞盒只覆盖台面（3.0×1.6，高 1.1 m），伞和雨棚不挡人。
  for (const s of stallCands) {
    propColliders.push({ x: s.x, z: s.z, hw: s.hw, hd: s.hd, h: (Number.isFinite(s.y) ? s.y : 0) + 1.1 });
  }

  const warmSpots = [];
  // 夜市中庭地坪：5 个暖色贴片光斑，y 直接写到地坪上方（比地形高 0.93 m + 0.09）。
  const courtyardY = surfaceHeightAt(market.x, market.z) + 1.02;
  for (const [ox, oz] of [[0, 0], [5.5, 0], [-5.5, 0], [0, 5.5], [0, -5.5]]) {
    warmSpots.push({
      x: market.x + ox, z: market.z + oz, y: courtyardY,
      alongX: true, color: 0xffc07a, size: 11,
    });
  }
  for (const s of stallCands) {
    warmSpots.push({ x: s.x, z: s.z, alongX: true, color: 0xffb45e, size: 7 });
  }
  // 夜市地标四周补 4 盏暖灯：放在东西两侧道路的人行道上（灯下无墙）。
  if (marketLm) {
    const west = cellToWorld(marketLm.cx - 1, marketLm.cy);
    const east = cellToWorld(marketLm.cx + 1, marketLm.cy);
    const walkSide = 11.8;                      // 沥青外 5.8 m，人行道里侧
    if (isRoad(marketLm.cx - 1, marketLm.cy)) {
      warmSpots.push({ x: west.x + walkSide, z: west.z - 6, alongX: true, color: 0xffb45e, size: 7 });
      warmSpots.push({ x: west.x + walkSide, z: west.z + 6, alongX: true, color: 0xffb45e, size: 7 });
    }
    if (isRoad(marketLm.cx + 1, marketLm.cy)) {
      warmSpots.push({ x: east.x - walkSide, z: east.z - 6, alongX: true, color: 0xffb45e, size: 7 });
      warmSpots.push({ x: east.x - walkSide, z: east.z + 6, alongX: true, color: 0xffb45e, size: 7 });
    }
  }
  registerLampSpots(warmSpots);

  /* 街面杂物：沿临街道路格的人行道外缘（沥青带以外）随机撒 118 件。
     只用两个 InstancedMesh：一个箱体族（啤酒箱/纸箱/塑料凳），一个矮圆柱族
     （煤气罐/消防栓/石墩/旧轮胎/垃圾袋），靠 instanceColor 与缩放区分。 */
  const clutterRng = makeRng(0x9a71c3);
  const clutterCands = [];
  for (let cy = 1; cy < MAP_H - 1; cy++) {
    for (let cx = 1; cx < MAP_W - 1; cx++) {
      const i = cy * MAP_W + cx;
      if (map.cells[i] !== 1 || map.road[i] !== 1) continue;
      const ns = isRoad(cx, cy - 1) || isRoad(cx, cy + 1);
      const ew = isRoad(cx - 1, cy) || isRoad(cx + 1, cy);
      if (ns && ew) continue;                   // 路口不摆，避开斑马线
      const w = cellToWorld(cx, cy);
      const sides = ew ? [[0, -1], [0, 1]] : [[-1, 0], [1, 0]];
      for (const [dx, dz] of sides) {
        if (!isLand(cx + dx, cy + dz) || isRoad(cx + dx, cy + dz)) continue;
        if (clutterRng() > 0.55) continue;
        const off = 11.2 + clutterRng() * 2.9;  // 人行道外缘，离沥青 ≥ 5.2 m
        const along = (clutterRng() - 0.5) * 10;
        const x = w.x + dx * off + (ew ? along : 0);
        const z = w.z + dz * off + (ew ? 0 : along);
        if (!pedestrianGround(x, z)) continue;
        if (hitsCollider(x, z, 0.3, 0.3, 0.2, stallBlockers)) continue;
        if (hitsCollider(x, z, 0.3, 0.3, 0.2, propColliders)) continue;
        clutterCands.push({ x, z });
      }
    }
  }
  // 打散后取固定件数，避免只挤在地图北边。
  for (let i = clutterCands.length - 1; i > 0; i--) {
    const j = Math.floor(clutterRng() * (i + 1));
    const t = clutterCands[i]; clutterCands[i] = clutterCands[j]; clutterCands[j] = t;
  }
  const CLUTTER_TARGET = 118;
  const clutter = clutterCands.slice(0, CLUTTER_TARGET);
  const clutterBoxes = [];
  const clutterRounds = [];
  let clutterCrates = 0;
  for (let i = 0; i < clutter.length; i++) {
    const c = clutter[i];
    const y = surfaceHeightAt(c.x, c.z);
    if (!Number.isFinite(y)) continue;
    const yaw = clutterRng() * Math.PI * 2;
    if (i % 2 === 0) {
      const r = clutterRng();
      let sx, sy, sz, color;
      if (r < 0.42) {
        sx = 0.9 + clutterRng() * 0.16; sy = 0.95 + clutterRng() * 0.18; sz = 0.9 + clutterRng() * 0.16;
        color = [0x2e7d4f, 0x2f5f9e, 0xb03a34][Math.floor(clutterRng() * 3)];
        clutterCrates++;
      } else if (r < 0.74) {
        sx = 1.0 + clutterRng() * 0.2; sy = 1.12 + clutterRng() * 0.38; sz = 1.0 + clutterRng() * 0.15;
        color = [0x9a7a4e, 0x7d6038, 0xa98a5c][Math.floor(clutterRng() * 3)];
        clutterCrates++;
      } else {
        sx = 0.68 + clutterRng() * 0.12; sy = 0.86 + clutterRng() * 0.14; sz = 0.68 + clutterRng() * 0.12;
        color = [0xd8543f, 0x3f8f7a, 0xd8b23f][Math.floor(clutterRng() * 3)];
      }
      clutterBoxes.push({ x: c.x, z: c.z, y, yaw, sx, sy, sz, color });
    } else {
      const r = clutterRng();
      let sx, sy, sz, color;
      if (r < 0.16) {
        sx = 0.78 + clutterRng() * 0.14; sy = 1.0 + clutterRng() * 0.15; sz = 0.78 + clutterRng() * 0.14;
        color = 0xc0342b;                       // 消防栓
      } else if (r < 0.4) {
        sx = 0.84 + clutterRng() * 0.16; sy = 0.84 + clutterRng() * 0.18; sz = 0.84 + clutterRng() * 0.16;
        color = [0x5a7d8c, 0x8a8f96, 0x6f6a4e][Math.floor(clutterRng() * 3)];
      } else if (r < 0.64) {
        sx = 0.9 + clutterRng() * 0.2; sy = 0.55 + clutterRng() * 0.15; sz = 0.9 + clutterRng() * 0.2;
        color = 0x8d887c;                       // 小石墩
      } else if (r < 0.83) {
        sx = 1.45 + clutterRng() * 0.25; sy = 0.3 + clutterRng() * 0.1; sz = 1.45 + clutterRng() * 0.25;
        color = 0x2b2b30;                       // 旧轮胎
      } else {
        sx = 0.85 + clutterRng() * 0.2; sy = 0.6 + clutterRng() * 0.18; sz = 0.85 + clutterRng() * 0.2;
        color = 0x30343a;                       // 垃圾袋
      }
      clutterRounds.push({ x: c.x, z: c.z, y, yaw, sx, sy, sz, color });
    }
  }
  addInstanced(scene, clutterBoxGeometry(), matVtx, clutterBoxes);
  addInstanced(scene, clutterRoundGeometry(), matVtx, clutterRounds);

  G.propCounts = {
    planters: planters.length,
    bins: bins.length,
    lamps: 0,
    trees: trees.length,
    shelters: 0,
    stalls: foodStalls.length + groceryStalls.length,
    crates: clutterCrates + foodStalls.length * 2 + groceryStalls.length * 2,
  };
  return propColliders;
}
