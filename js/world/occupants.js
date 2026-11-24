/* ============================================================
   occupants.js — 车内乘员（司机 / 乘客 / 骑手）
   ------------------------------------------------------------
   以前每辆 AI 车都是空壳：车在动，座位上没人。这里用最多 3 个
   InstancedMesh 把全城乘员一次画完（衣服 / 皮肤 / 骑手腿），
   每个实例的矩阵 = 车辆本帧姿态 × 座位局部偏移，所以乘员会
   跟着车身侧倾、俯仰、颠簸一起动。

   约定（左舵，与车辆模型一致）：
     · 车辆局部 +x = 车头，+z = 车的左侧；
     · 驾驶员在左侧（z = +0.33·wid），副驾在右侧（z = −0.33·wid）。
   座位高度表来自验收要求；车顶高度读 vehicles.js 的 roofY，
   乘员整体等比缩放到头顶不穿出车顶（低频车顶会缩得小一些，
   但至少保留 S_MIN 的头肩轮廓，再整体下移贴住车顶）。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { G } from '../state.js';
import { loftY, mergeGeos } from '../shapes.js';

/* 一辆车最多 2 个座位；MAX_VEHICLES 与城市载具上限同量级，留足余量。 */
const MAX_VEHICLES = 48;
const CAPACITY = MAX_VEHICLES * 2;
const LEG_CAPACITY = 24;            // 机车骑手的腿：同时可见的骑手不会超过这个数
const OCCUPANT_LOD = 95;            // 超过该距离（米）不画乘员
const OCCUPANT_LOD_SQ = OCCUPANT_LOD * OCCUPANT_LOD;
const ROOF_MARGIN = 0.02;           // 头顶与车顶之间留 2 cm，避免穿插闪烁

/* 坐姿人体的自然尺寸：脚/髋在 y=0，头顶 y≈0.787。 */
const NAT_TOP = 0.787;
const S_MIN = 0.52;                 // 最低缩放：再低就只剩一个点，看不出是人了

/* 座位表：seat = 座垫基准高度，roof = 车顶高度（vehicles.js 的 roofY），
   x = 座椅前后位置（车身长度的比例，货车的驾驶室在前部，不能用统一值），
   0 表示没有车顶（机车）。 */
const SEATS = {
  sedan:     { seat: 0.92, roof: 1.35, x: 0.02 },
  sports:    { seat: 0.92, roof: 1.08, x: 0.02 },
  muscle:    { seat: 0.92, roof: 1.25, x: 0.02 },
  suv:       { seat: 1.02, roof: 1.61, x: 0.02 },
  van:       { seat: 1.04, roof: 1.90, x: 0.24 },
  taxi:      { seat: 0.92, roof: 1.35, x: 0.02 },
  truck:     { seat: 1.34, roof: 2.12, x: 0.26 },
  police:    { seat: 0.92, roof: 1.35, x: 0.02 },
  moto:      { seat: 0.62, roof: 0,    x: 0.02 },
  ambulance: { seat: 1.04, roof: 1.90, x: 0.24 },
};

/* 每款的缩放 / 基准高度只跟车型有关，初始化时算一次。 */
const SEAT_PLAN = {};
for (const kind in SEATS) {
  const s = SEATS[kind];
  let scale = 1;
  let baseY = s.seat;
  if (s.roof > 0) {
    const room = s.roof - ROOF_MARGIN - s.seat;
    scale = Math.min(1, Math.max(S_MIN, room / NAT_TOP));
    // 低车顶（跑车 / 肌肉车）即使按最低缩放也放不下：整体下移，头顶贴在车顶下
    baseY = Math.min(s.seat, s.roof - ROOF_MARGIN - NAT_TOP * scale);
  }
  SEAT_PLAN[kind] = { x: s.x, baseY, scale, roof: s.roof };
}

/* 衣服 / 皮肤 / 裤子色板：色相取自 npc.js 的 OUTFITS，保证街面人物和车里的人是同一套风格。 */
const SHIRTS = [0x5c5346, 0x243049, 0x22293a, 0x8f2d46, 0x2a3142, 0x3f5e56];
const SKINS = [0xe6bfa0, 0xd8a882, 0xe4ba96, 0xcf9b76];
const PANTS = [0x1e222e, 0x222834, 0x1b1e26, 0x2b2d38];
const HAIRS = [0x1a1614, 0x241914, 0x17151c, 0x2b231e];   // 发色：与 npc.js OUTFITS.hair 同一族
const COP_SHIRT = 0x162642;         // 警服深蓝（与 npc.js 的警员同色）
const COP_CAP = 0x14223c;           // 警帽深蓝（与 npc.js 警员大檐帽同色）

const TAXI_PAX_PCT = 60;            // 出租车 60% 有副驾乘客（由车辆哈希决定，稳定）

/* ---------- 复用的临时变量：每帧零分配 ---------- */
const dummy = new THREE.Object3D();
const seatM = new THREE.Matrix4();
const outM = new THREE.Matrix4();
const seatPos = new THREE.Vector3();
const seatScale = new THREE.Vector3();
const tint = new THREE.Color();
const IDENTITY_Q = new THREE.Quaternion();
/* 头发层：同一份几何按实例变换区分平民 / 警员（警员放大一点、帽檐放平 = 大檐帽） */
const hairM = new THREE.Matrix4();
const HAIR_CIV = new THREE.Matrix4().compose(
  new THREE.Vector3(0.004, 0.002, 0),
  new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, -0.20)),
  new THREE.Vector3(1, 1, 1)
);
const HAIR_COP = new THREE.Matrix4().compose(
  new THREE.Vector3(0.002, 0.004, 0),
  new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 0.03)),
  new THREE.Vector3(1.05, 1, 1.05)
);
const counts = { drivers: 0, riders: 0, passengers: 0 };

let clothes = null;                 // 上衣 / 肩膀 / 手臂（车顶下的半身像 + 机车骑手上身）
let skin = null;                    // 头 / 脖子 / 双手
let legs = null;                    // 机车骑手的大腿 / 小腿 / 靴子
let hairLayer = null;               // 头发 / 警帽：第 4 个 InstancedMesh（+1 draw call）
let ready = false;

/* ---------- 几何 ---------- */

/** 坐姿半身：0.42 宽 × 0.52 高的收腰躯干 + 两条前伸到方向盘的上臂。 */
function buildClothesGeo() {
  const parts = [];
  parts.push(loftY([
    { y: 0.00, hw: 0.170, hd: 0.120 },
    { y: 0.12, hw: 0.164, hd: 0.114 },
    { y: 0.30, hw: 0.196, hd: 0.140 },
    { y: 0.44, hw: 0.212, hd: 0.150 },
    { y: 0.52, hw: 0.128, hd: 0.100 },
  ], 12));
  // 上臂：长轴从 +Y 转向前下方（局部 +x 是车头），手落在方向盘附近
  for (const sz of [-1, 1]) {
    const arm = new THREE.BoxGeometry(0.105, 0.36, 0.125);
    arm.rotateZ(-2.10);
    arm.translate(0.14, 0.355, sz * 0.165);
    parts.push(arm);
  }
  return mergeGeos(parts);
}

/** 皮肤：脖子 + 略长的头（0.115 半径，y 向 1.06、z 向 0.90）+ 方向盘上的两只手。 */
function buildSkinGeo() {
  const parts = [];
  const neck = new THREE.CylinderGeometry(0.055, 0.062, 0.10, 8);
  neck.translate(0, 0.545, 0);
  parts.push(neck);

  const head = new THREE.SphereGeometry(0.115, 10, 7);
  head.scale(1.0, 1.06, 0.90);
  head.translate(0, 0.665, 0);
  parts.push(head);

  for (const sz of [-1, 1]) {
    const hand = new THREE.SphereGeometry(0.052, 6, 5);
    hand.scale(1.15, 0.90, 1.0);
    hand.translate(0.315, 0.252, sz * 0.160);
    parts.push(hand);
  }
  return mergeGeos(parts);
}

/**
 * 头发 / 警帽：贴着头骨的壳 + 前额帽檐 + 两侧护耳。
 * 最高点 0.795，只比头顶（NAT_TOP 0.787）高 8 mm，
 * 低车顶车型按 NAT_TOP 缩放时仍不会穿出车顶。
 */
function buildHairGeo() {
  const parts = [];
  parts.push(loftY([
    { y: 0.690, hw: 0.118, hd: 0.106 },
    { y: 0.744, hw: 0.120, hd: 0.108 },
    { y: 0.795, hw: 0.086, hd: 0.078 },
  ], 10));
  /* 帽檐 / 刘海：平民压低成刘海，警员放平就是大檐帽的帽檐（同一块薄片） */
  const peak = new THREE.BoxGeometry(0.115, 0.018, 0.185);
  peak.translate(0.150, 0.716, 0);
  parts.push(peak);
  for (const sz of [-1, 1]) {
    const flap = new THREE.BoxGeometry(0.110, 0.075, 0.030);
    flap.translate(-0.020, 0.700, sz * 0.104);
    parts.push(flap);
  }
  return mergeGeos(parts);
}

/** 骑手腿：大腿前下、小腿后下，靴子踩在脚踏上（坐标原点 = 髋部）。 */
function buildRiderLegsGeo() {
  const parts = [];
  for (const sz of [-1, 1]) {
    const thigh = new THREE.BoxGeometry(0.155, 0.30, 0.165);
    thigh.rotateZ(-1.90);
    thigh.translate(0.10, -0.09, sz * 0.19);
    parts.push(thigh);

    const shin = new THREE.BoxGeometry(0.135, 0.38, 0.14);
    shin.rotateZ(-0.38);
    shin.translate(0.17, -0.32, sz * 0.235);
    parts.push(shin);

    const boot = new THREE.BoxGeometry(0.17, 0.08, 0.11);
    boot.translate(0.12, -0.515, sz * 0.255);
    parts.push(boot);
  }
  return mergeGeos(parts);
}

/** 建一个动态 InstancedMesh：容量固定，count 由每帧实际乘员数截断。 */
function makeLayer(geo, mat, capacity, name) {
  const mesh = new THREE.InstancedMesh(geo, mat, capacity);
  mesh.count = 0;
  mesh.name = name;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;        // 实例在世界各处，几何包围球不能代表实际范围
  mesh.castShadow = false;           // 车里的人不投影：省掉阴影 pass 的 3 次绘制
  mesh.receiveShadow = false;
  tint.setHex(0xffffff);
  for (let i = 0; i < capacity; i++) mesh.setColorAt(i, tint);
  if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  return mesh;
}

/* ---------- 对外接口 ---------- */

/** 建 4 个 InstancedMesh 并挂进 scene；重复调用无副作用。 */
export function initOccupants(scene) {
  if (ready) return;
  const mat = new THREE.MeshStandardMaterial({
    roughness: 0.86, metalness: 0.04, emissive: 0x0a0a0d,
  });
  clothes = makeLayer(buildClothesGeo(), mat, CAPACITY, 'occupants.clothes');
  skin = makeLayer(buildSkinGeo(), mat, CAPACITY, 'occupants.skin');
  legs = makeLayer(buildRiderLegsGeo(), mat, LEG_CAPACITY, 'occupants.legs');
  /* 头发 / 警帽单独一层：头皮的 instanceColor 要给肤色，
     深色头发没法烘进皮肤层里，只能多一层（+1 draw call）。 */
  hairLayer = makeLayer(buildHairGeo(), mat, CAPACITY, 'occupants.hair');
  scene.add(clothes, skin, legs, hairLayer);
  ready = true;
}

/**
 * 每渲染帧一次：只读 G.vehicles，把该有人的座位写进实例矩阵。
 * 车辆姿态优先取网格的本帧位置 / 四元数（含侧倾、俯仰、颠簸）；
 * 网格还没建（远处 LOD 隐藏 / 无头测试）时按载具状态自己拼一个 YZX 姿态。
 */
export function updateOccupants() {
  if (!ready) return;
  const vehicles = G.vehicles;
  const p = G.player;
  const px = p ? p.x : 0, pz = p ? p.z : 0;
  let ci = 0, li = 0;
  let drivers = 0, riders = 0, passengers = 0;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    const hash = vehicleHash(v);
    const seats = seatCount(v, hash);
    if (seats === 0) continue;
    if (v.mesh && v.mesh.visible === false) continue;

    const dx = v.x - px, dz = v.z - pz;
    if (dx * dx + dz * dz > OCCUPANT_LOD_SQ) continue;

    if (v.mesh) {
      dummy.position.copy(v.mesh.position);
      dummy.quaternion.copy(v.mesh.quaternion);
      dummy.scale.copy(v.mesh.scale);
    } else {
      dummy.position.set(v.x, v.y, v.z);
      dummy.rotation.set(
        v.bodyRoll || 0, -v.angle, (v.pitch || 0) + (v.loadPitch || 0), 'YZX'
      );
      dummy.scale.set(1, 1, 1);
    }
    dummy.updateMatrix();

    const isMoto = v.type === 'moto';
    const plan = SEAT_PLAN[v.type] || SEAT_PLAN.sedan;
    const seatX = plan.x * (v.len || 4.4);
    const halfW = (v.wid || 2) * 0.33;

    for (let slot = 0; slot < seats && ci < CAPACITY; slot++) {
      // 左舵：0 号驾驶位在 +z（车左侧），1 号副驾在 -z；机车骑手坐在正中间
      seatPos.set(seatX, plan.baseY, isMoto ? 0 : (slot === 0 ? halfW : -halfW));
      seatScale.set(plan.scale, plan.scale, plan.scale);
      seatM.compose(seatPos, IDENTITY_Q, seatScale);
      outM.multiplyMatrices(dummy.matrix, seatM);

      clothes.setMatrixAt(ci, outM);
      skin.setMatrixAt(ci, outM);

      const oh = (hash ^ (slot * 0x9e3779b9)) >>> 0;
      const copCap = !isMoto && !!v.isPolice;
      tint.setHex(copCap ? COP_SHIRT : SHIRTS[oh % SHIRTS.length]);
      clothes.setColorAt(ci, tint);
      tint.setHex(SKINS[(oh >>> 9) % SKINS.length]);
      skin.setColorAt(ci, tint);
      /* 头发 / 警帽：幂等复用 hairM，平民压低帽檐成刘海，警员放平成大檐帽 */
      hairM.multiplyMatrices(outM, copCap ? HAIR_COP : HAIR_CIV);
      hairLayer.setMatrixAt(ci, hairM);
      tint.setHex(copCap ? COP_CAP : HAIRS[(oh >>> 21) % HAIRS.length]);
      hairLayer.setColorAt(ci, tint);

      if (isMoto) {
        if (li < LEG_CAPACITY) {
          legs.setMatrixAt(li, outM);
          tint.setHex(PANTS[(oh >>> 17) % PANTS.length]);
          legs.setColorAt(li, tint);
          li++;
        }
        riders++;
      } else if (slot === 0) {
        drivers++;
      } else {
        passengers++;
      }
      ci++;
    }
  }

  clothes.count = ci;
  skin.count = ci;
  legs.count = li;
  hairLayer.count = ci;

  clothes.instanceMatrix.needsUpdate = true;
  skin.instanceMatrix.needsUpdate = true;
  hairLayer.instanceMatrix.needsUpdate = true;
  if (clothes.instanceColor) clothes.instanceColor.needsUpdate = true;
  if (skin.instanceColor) skin.instanceColor.needsUpdate = true;
  if (hairLayer.instanceColor) hairLayer.instanceColor.needsUpdate = true;
  if (li > 0) {
    legs.instanceMatrix.needsUpdate = true;
    if (legs.instanceColor) legs.instanceColor.needsUpdate = true;
  }

  counts.drivers = drivers;
  counts.riders = riders;
  counts.passengers = passengers;
}

/** 调试：当前实际画出来的乘员数。 */
export function occupantCounts() {
  return { drivers: counts.drivers, riders: counts.riders, passengers: counts.passengers };
}

/* ---------- 规则 ---------- */

/**
 * 这辆车该坐几个人（0–2）。
 * 注意：追捕警车的 driver 是 'pursuit'；警员下车后车辆仍保留 driver
 * （追捕计数 / 残骸回收要用），由 police.js 打 crewOut 标记——此时车里是空的。
 * 路障车同样把警员全部放在车外。
 */
function seatCount(v, hash) {
  if (v.destroyed) return 0;
  if (v.driver === 'player') return 1;              // 玩家自己在开：只画玩家
  if (v.isPolice && (v.crewOut || v.roadblock)) return 0;  // 警员已在车外，cruiser 空车
  if (v.type === 'moto') return v.driver != null ? 1 : 0;
  if (v.isPolice) return v.driver != null ? 2 : 0;
  if (v.driver == null) return 0;                   // 路边停放 / 熄火的车没人
  if (v.type === 'taxi' && ((hash >>> 4) % 100) < TAXI_PAX_PCT) return 2;
  return 1;
}

/** 由车型 + 车漆色做稳定哈希：同一辆车每帧选到同一套衣服 / 肤色 / 乘客。 */
function vehicleHash(v) {
  let h = 0x811c9dc5 ^ (v.color | 0);
  const t = v.type;
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
