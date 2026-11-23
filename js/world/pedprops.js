/* ============================================================
   pedprops.js — 行人雨天道具：全场景共享的一把 InstancedMesh 雨伞
   ------------------------------------------------------------
   只有 drizzle / rain 才启用：按 ped.id 的哈希挑约 45% 的步行路人，
   伞面（8 段低模锥）+ 伞杆（4 段细圆柱）合并成一份几何体，
   共 16 个三角形，一次绘制。实例矩阵在 npc.js 的 0.25 s LOD 节拍里
   刷新，颜色走 instanceColor（暗红 / 藏青 / 黑 / 墨绿），不新建材质。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { G } from '../state.js';

/** 实例容量：上限 64，够覆盖玩家周围所有打伞的路人 */
const CAPACITY = 64;
/** 伞面配色：暗红 / 藏青 / 黑 / 墨绿 */
const TINTS = [0x7a2330, 0x1d2b4a, 0x16161a, 0x1f4f4a];
const RAINY = { drizzle: true, rain: true };
/** 打伞比例（按 ped.id 确定性挑选） */
const UMBRELLA_CHANCE = 0.45;

let mesh = null;
let visibleCount = 0;

/* 以下全是复用暂存对象，LOD 刷新时零分配 */
const _m4 = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _scl = new THREE.Vector3(1, 1, 1);
const _euler = new THREE.Euler();
const _col = new THREE.Color();

/** 32 位整数哈希 → [0,1)：雨伞 / 手机姿势都靠它按 ped.id 确定性分配 */
export function hashPed(id) {
  let h = Math.imul((id | 0) + 1, 0x9e3779b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** 把两份几何拼成一份带顶点色的非索引几何（伞面顶点色留白给实例色） */
function buildGeometry() {
  const canopy = new THREE.ConeGeometry(0.62, 0.26, 8, 1, true);
  canopy.translate(0, 2.02, 0);
  const shaft = new THREE.CylinderGeometry(0.016, 0.016, 0.98, 4, 1, true);
  shaft.translate(0, 1.50, 0);

  const parts = [canopy, shaft];
  const flat = [];
  let total = 0;
  for (const g of parts) {
    const f = g.index ? g.toNonIndexed() : g;
    if (f !== g) g.dispose();
    flat.push(f);
    total += f.attributes.position.count;
  }
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  let o = 0;
  for (let p = 0; p < flat.length; p++) {
    const g = flat[p];
    pos.set(g.attributes.position.array, o * 3);
    if (g.attributes.normal) nor.set(g.attributes.normal.array, o * 3);
    // 伞面 = 白色（由 instanceColor 上色）；伞杆压暗，跟着实例色一起变深
    const c = p === 0 ? 1 : 0.12;
    for (let i = 0; i < g.attributes.position.count; i++) {
      col[(o + i) * 3] = c;
      col[(o + i) * 3 + 1] = c;
      col[(o + i) * 3 + 2] = c;
    }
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

/** 懒创建：场景就绪后第一次 LOD 刷新时建一次（Node 里也能建，只占一次绘制） */
function ensureMesh() {
  if (mesh || !G.scene) return;
  const geo = buildGeometry();
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.78, metalness: 0.02,
    side: THREE.DoubleSide, flatShading: true,
  });
  mesh = new THREE.InstancedMesh(geo, mat, CAPACITY);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;      // 实例散布在玩家周围，包围球没有意义
  mesh.castShadow = false;
  mesh.count = 0;
  mesh.visible = false;
  mesh.name = 'pedUmbrellas';
  G.scene.add(mesh);
}

/**
 * 每 0.25 s 由 updatePeds 的 LOD 节拍调用一次：重排所有可见雨伞实例。
 * 只挑「雨天 + 步行 + 未死 + 非守卫 + 距玩家 ≤ 60 m + 哈希中签」的路人。
 */
export function updateUmbrellas(peds, player) {
  if (!peds || !player) return;
  ensureMesh();
  if (!mesh) return;

  const kind = G.weather && G.weather.kind;
  if (!RAINY[kind]) {
    if (visibleCount !== 0) {
      visibleCount = 0;
      mesh.count = 0;
      mesh.visible = false;
    }
    return;
  }

  let n = 0;
  for (let i = 0; i < peds.length && n < CAPACITY; i++) {
    const ped = peds[i];
    if (!ped || ped.dead || ped.isGuard) continue;
    if (ped.state !== 'walk') continue;
    const dx = ped.x - player.x, dz = ped.z - player.z;
    if (dx * dx + dz * dz > 3600) continue;              // 60 m
    if (hashPed(ped.id || 0) >= UMBRELLA_CHANCE) continue;

    _pos.set(ped.x, ped.y ?? 0, ped.z);
    _euler.set(0, ped.angle, 0);
    _quat.setFromEuler(_euler);
    _m4.compose(_pos, _quat, _scl);
    mesh.setMatrixAt(n, _m4);
    _col.setHex(TINTS[((ped.id | 0) >>> 2) & 3]);
    mesh.setColorAt(n, _col);
    n++;
  }

  visibleCount = n;
  mesh.count = n;
  mesh.visible = n > 0;
  if (n > 0) {
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }
}

/** 当前可见雨伞实例数（无头自检用） */
export function umbrellaVisibleCount() {
  return visibleCount;
}
