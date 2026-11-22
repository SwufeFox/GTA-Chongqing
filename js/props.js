/* ============================================================
   props.js — 街面杂物
   路边要有东西，城市才像城市。
   全部用 InstancedMesh：几百个物件只占几个 draw call。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, terrainHeightAt } from './state.js';
import { MAP_W, MAP_H, CELL } from './mapdata.js';
import { makeRng } from './core.js';

const rng = makeRng(778899);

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
    const col = new THREE.Color(p.color ?? 0xffffff);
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

/**
 * 沿路摆放街面物件（复合石材花坛、双分类垃圾桶、黄桷行道树、重庆站台候车亭）
 */
export function buildStreetProps(scene, map, existingColliders = []) {
  if (!map) return [];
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
  const shelters = [];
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
      if (r < 0.06 && i === 0 && !overlapsBuilding(px, pz, 2.3)) {
        const yaw = d[0] !== 0 ? (d[0] > 0 ? Math.PI / 2 : -Math.PI / 2) : (d[1] > 0 ? 0 : Math.PI);
        shelters.push({ x: px, z: pz, y: py, yaw });
        const hw = Math.abs(Math.cos(yaw)) * 1.35 + Math.abs(Math.sin(yaw)) * 0.55;
        const hd = Math.abs(Math.sin(yaw)) * 1.35 + Math.abs(Math.cos(yaw)) * 0.55;
        propColliders.push({ x: px, z: pz, hw, hd, h: py + 2.6 });
      } else if (overlapsBuilding(px, pz, 1.6)) {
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
    planters.forEach((it, i) => {
      p.set(it.x, it.y, it.z);
      s.set(it.s, it.s, it.s);
      m.compose(p, q, s);
      mesh.setMatrixAt(i, m);
    });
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
    trees.forEach((it, i) => {
      pVec.set(it.x, it.y, it.z);
      sVec.set(it.s, it.s, it.s);
      m.compose(pVec, q, sVec);
      mesh.setMatrixAt(i, m);
    });
    mesh.castShadow = true;
    scene.add(mesh);
  }

  /* ---------------- 重庆公交候车亭（站牌灯箱 + 雨棚 + 等候长椅） ---------------- */
  if (shelters.length) {
    const bodyGeo = mergePropParts([
      { w: 0.12, h: 2.5, d: 0.12, x: -1.15, y: 1.25, z: -0.38, color: 0x252b38 },
      { w: 0.12, h: 2.5, d: 0.12, x: 1.15, y: 1.25, z: -0.38, color: 0x252b38 },
      { w: 2.65, h: 0.12, d: 1.15, x: 0, y: 2.52, z: 0.08, rx: 0.10, color: 0x353e52 },
      { w: 1.75, h: 0.08, d: 0.42, x: -0.25, y: 0.52, z: -0.10, color: 0x566070 },
      { w: 0.55, h: 2.2, d: 0.18, x: 0.92, y: 1.10, z: -0.26, color: 0x19202e },
    ]);
    const glowGeo = mergePropParts([
      { w: 0.42, h: 1.45, d: 0.22, x: 0.92, y: 1.32, z: -0.26, color: 0x3df0ff },
      { w: 2.45, h: 0.06, d: 0.08, x: 0, y: 2.46, z: 0.62, color: 0xffd890 },
    ]);
    const glowMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
    const sMesh = new THREE.InstancedMesh(bodyGeo, matVtx, shelters.length);
    const gMesh = new THREE.InstancedMesh(glowGeo, glowMat, shelters.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const e = new THREE.Euler();
    const pVec = new THREE.Vector3();
    const one = new THREE.Vector3(1, 1, 1);
    shelters.forEach((it, i) => {
      pVec.set(it.x, it.y, it.z);
      e.set(0, it.yaw, 0);
      q.setFromEuler(e);
      m.compose(pVec, q, one);
      sMesh.setMatrixAt(i, m);
      gMesh.setMatrixAt(i, m);
    });
    sMesh.castShadow = true;
    scene.add(sMesh, gMesh);
  }

  G.propCounts = {
    planters: planters.length,
    bins: bins.length,
    lamps: 0,
    trees: trees.length,
    shelters: shelters.length,
  };
  return propColliders;
}
