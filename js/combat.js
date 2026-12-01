/* ============================================================
   combat.js — 子弹、爆炸、伤害结算、通缉系统
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, lineOfSight, worldToCell, isDrivable, terrainHeightAt, surfaceHeightAt } from './state.js';
import { clamp, randRange } from './core.js';
import { circleVsOBB } from './physics.js';
import { reportCrime } from './wanted.js';

const BULLET_POOL = 64;

/* ---------- 血液粒子 / 血迹贴花 / 命中火花池 / 焦痕弹坑：各一个 InstancedMesh ---------- */
const BLOOD_POOL = 64;
const BLOOD_LIFE = 0.25;
const DECAL_POOL = 40;
const DECAL_SIZE = 1.6;
const IMPACT_POOL = 96;
const CRATER_POOL = 24;

let bloodMesh = null;
let bloodIdx = 0;
let bloodActive = 0;
const bloodParts = new Array(BLOOD_POOL);
for (let i = 0; i < BLOOD_POOL; i++) {
  bloodParts[i] = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, max: BLOOD_LIFE };
}

let impactMesh = null;
let impactIdx = 0;
let impactActive = 0;
let impactDirty = false;
const impactParts = new Array(IMPACT_POOL);
for (let i = 0; i < IMPACT_POOL; i++) {
  impactParts[i] = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, max: 0.24, sz: 1 };
}

let decalMesh = null;
let decalIdx = 0;
let craterMesh = null;
let craterIdx = 0;
let explosionSerial = 0;

const _goreDummy = new THREE.Object3D();
const _impLook = new THREE.Vector3();
const _impCol = new THREE.Color();

/** 建共享实例池（只建一次）。没有场景（Node / 无 WebGL）时留空，逻辑照常。 */
function initGore(scene) {
  if (!scene || bloodMesh) return;

  const bloodGeo = new THREE.BoxGeometry(0.075, 0.075, 0.075);
  const bloodMat = new THREE.MeshBasicMaterial({ color: 0x8e1420, toneMapped: false });
  bloodMesh = new THREE.InstancedMesh(bloodGeo, bloodMat, BLOOD_POOL);
  bloodMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  bloodMesh.frustumCulled = false;
  bloodMesh.castShadow = false;
  bloodMesh.receiveShadow = false;
  scene.add(bloodMesh);

  /* 命中火花 / 溅射碎屑：零分配方向性火花池 */
  const impGeo = new THREE.BoxGeometry(0.042, 0.042, 0.24);
  const impMat = new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0.95,
    blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
  });
  impactMesh = new THREE.InstancedMesh(impGeo, impMat, IMPACT_POOL);
  impactMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  impactMesh.frustumCulled = false;
  impactMesh.castShadow = false;
  impactMesh.receiveShadow = false;
  scene.add(impactMesh);

  /* 血迹贴片用圆面：方片会读成「一张牌」，圆形才像渗开的血渍 */
  const decalGeo = new THREE.CircleGeometry(DECAL_SIZE * 0.5, 14);
  const decalMat = new THREE.MeshBasicMaterial({
    color: 0x3c0a0c, transparent: true, opacity: 0.62, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    side: THREE.DoubleSide, toneMapped: false,
  });
  decalMesh = new THREE.InstancedMesh(decalGeo, decalMat, DECAL_POOL);
  decalMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  decalMesh.frustumCulled = false;
  decalMesh.castShadow = false;
  decalMesh.receiveShadow = false;
  decalMesh.visible = false;
  scene.add(decalMesh);

  /* 爆炸地面焦痕：独立 24 槽 FIFO 池（不污染血迹表 G.decals） */
  const craterGeo = new THREE.CircleGeometry(2.6, 16);
  const craterMat = new THREE.MeshBasicMaterial({
    color: 0x0b0a0d, transparent: true, opacity: 0.68, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
    side: THREE.DoubleSide,
  });
  craterMesh = new THREE.InstancedMesh(craterGeo, craterMat, CRATER_POOL);
  craterMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  craterMesh.frustumCulled = false;
  craterMesh.castShadow = false;
  craterMesh.receiveShadow = false;
  craterMesh.visible = false;
  scene.add(craterMesh);

  _goreDummy.position.set(0, 0, 0);
  _goreDummy.scale.setScalar(0);
  _goreDummy.updateMatrix();
  for (let i = 0; i < BLOOD_POOL; i++) bloodMesh.setMatrixAt(i, _goreDummy.matrix);
  for (let i = 0; i < IMPACT_POOL; i++) {
    impactMesh.setMatrixAt(i, _goreDummy.matrix);
    impactMesh.setColorAt(i, _impCol.setHex(0xffd27a));
  }
  for (let i = 0; i < DECAL_POOL; i++) decalMesh.setMatrixAt(i, _goreDummy.matrix);
  for (let i = 0; i < CRATER_POOL; i++) craterMesh.setMatrixAt(i, _goreDummy.matrix);
  bloodMesh.instanceMatrix.needsUpdate = true;
  impactMesh.instanceMatrix.needsUpdate = true;
  if (impactMesh.instanceColor) impactMesh.instanceColor.needsUpdate = true;
  decalMesh.instanceMatrix.needsUpdate = true;
  craterMesh.instanceMatrix.needsUpdate = true;
}

/** 受伤血雾：4 颗红色粒子 / 0.25 秒，写进共享实例池 */
export function bloodBurst(x, y, z, count = 4) {
  if (!G.scene || !bloodMesh) return;
  for (let i = 0; i < count; i++) {
    const b = bloodParts[bloodIdx];
    bloodIdx = (bloodIdx + 1) % BLOOD_POOL;
    const a = Math.random() * Math.PI * 2;
    const sp = 0.9 + Math.random() * 2.2;
    b.x = x + (Math.random() - 0.5) * 0.22;
    b.y = y + (Math.random() - 0.5) * 0.26;
    b.z = z + (Math.random() - 0.5) * 0.22;
    b.vx = Math.cos(a) * sp;
    b.vz = Math.sin(a) * sp;
    b.vy = 0.7 + Math.random() * 1.4;
    b.life = BLOOD_LIFE;
    b.max = BLOOD_LIFE;
  }
  bloodActive = BLOOD_POOL;
}

/** 尸体脚下的血迹：1.6×1.6 深红贴地片，40 个 FIFO 覆盖 */
function addBloodDecal(x, z) {
  const y = surfaceHeightAt(x, z) + 0.02;
  const entry = { x, z, y, index: decalIdx };
  if (G.decals.length < DECAL_POOL) G.decals.push(entry);
  else G.decals[decalIdx] = entry;

  if (decalMesh) {
    /* 轻微偏转 + 非等比缩放：叠在一起也不像盖印章（圆面没有角可露，纯为打散） */
    const sx = 0.75 + Math.random() * 0.25;
    const sy = sx * (0.8 + Math.random() * 0.4);
    _goreDummy.position.set(x, y, z);
    _goreDummy.rotation.set(-Math.PI / 2, 0, Math.random() * Math.PI * 2);
    _goreDummy.scale.set(sx, sy, 1);
    _goreDummy.updateMatrix();
    decalMesh.setMatrixAt(decalIdx, _goreDummy.matrix);
    decalMesh.instanceMatrix.needsUpdate = true;
    decalMesh.visible = true;
  }
  decalIdx = (decalIdx + 1) % DECAL_POOL;
}

/** 爆炸地面焦痕：24 槽 FIFO */
function addScorchDecal(x, z, scale = 1) {
  if (!G.scorchDecals) G.scorchDecals = [];
  const y = surfaceHeightAt(x, z) + 0.024;
  const entry = { x, z, y, index: craterIdx };
  if (G.scorchDecals.length < CRATER_POOL) G.scorchDecals.push(entry);
  else G.scorchDecals[craterIdx] = entry;

  if (craterMesh) {
    _goreDummy.position.set(x, y, z);
    _goreDummy.rotation.set(-Math.PI / 2, 0, Math.random() * Math.PI * 2);
    _goreDummy.scale.set(scale * (0.9 + Math.random() * 0.25), scale * (0.9 + Math.random() * 0.25), 1);
    _goreDummy.updateMatrix();
    craterMesh.setMatrixAt(craterIdx, _goreDummy.matrix);
    craterMesh.instanceMatrix.needsUpdate = true;
    craterMesh.visible = true;
  }
  craterIdx = (craterIdx + 1) % CRATER_POOL;
}

/** 清空血迹与焦痕（重开一局）：逻辑表清空 + 实例缩到 0 */
export function clearDecals() {
  G.decals.length = 0;
  decalIdx = 0;
  if (G.scorchDecals) G.scorchDecals.length = 0;
  craterIdx = 0;
  if (decalMesh || craterMesh) {
    _goreDummy.position.set(0, 0, 0);
    _goreDummy.rotation.set(0, 0, 0);
    _goreDummy.scale.setScalar(0);
    _goreDummy.updateMatrix();
    if (decalMesh) {
      for (let i = 0; i < DECAL_POOL; i++) decalMesh.setMatrixAt(i, _goreDummy.matrix);
      decalMesh.instanceMatrix.needsUpdate = true;
      decalMesh.visible = false;
    }
    if (craterMesh) {
      for (let i = 0; i < CRATER_POOL; i++) craterMesh.setMatrixAt(i, _goreDummy.matrix);
      craterMesh.instanceMatrix.needsUpdate = true;
      craterMesh.visible = false;
    }
  }
}

/** 子弹池 */
function makeBullet() {
  const geo = new THREE.BoxGeometry(0.055, 0.055, 2.6);
  const mat = new THREE.MeshBasicMaterial({ color: 0xffeb88, toneMapped: false });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.visible = false;
  return {
    mesh, alive: false,
    x: 0, y: 0, z: 0,
    dx: 0, dy: 0, dz: 0,
    speed: 145, life: 0, dmg: 0,
    fromPlayer: false,
    owner: null,
    range: 60, travelled: 0,
  };
}

export function initCombat(scene) {
  G.bulletPool = [];
  const group = new THREE.Group();
  for (let i = 0; i < BULLET_POOL; i++) {
    const b = makeBullet();
    group.add(b.mesh);
    G.bulletPool.push(b);
  }
  scene.add(group);
  G.bulletGroup = group;

  // 爆炸特效池、焦痕与全局爆炸入口
  G.explosions = [];
  G.scorchDecals = [];
  G.explosionCount = 0;
  explosionSerial = 0;
  G.explode = explode;
  G.bloodBurst = bloodBurst;
  if (scene) initGore(scene);
}

/** 发射一颗子弹 */
export function spawnBullet(x, y, z, dx, dy, dz, dmg, range, fromPlayer, owner = null) {
  if (!G.bulletPool) return;
  const b = G.bulletPool.find((x2) => !x2.alive);
  if (!b) return;
  const isSniper = fromPlayer && dmg >= 70;
  b.alive = true;
  b.x = x; b.y = y; b.z = z;
  b.dx = dx; b.dy = dy; b.dz = dz;
  b.speed = isSniper ? 240 : 145;
  b.dmg = dmg;
  b.range = range;
  b.travelled = 0;
  b.fromPlayer = fromPlayer;
  b.owner = owner || null;
  b.mesh.material.color.setHex(isSniper ? 0xa6f7ff : (fromPlayer ? 0xffeb88 : 0xff4d6d));
  b.mesh.scale.set(isSniper ? 1.2 : 1, isSniper ? 1.2 : 1, isSniper ? 2.2 : 1);
  b.mesh.visible = true;
  b.mesh.position.set(x, y, z);
  b.mesh.lookAt(x + dx * 10, y + dy * 10, z + dz * 10);
  if (fromPlayer) G.flashMuzzle?.(x, y, z);
}

/** 更新所有子弹 + 分段扫掠防穿透命中判定 */
export function updateBullets(dt) {
  if (!G.bulletPool) return;
  for (const b of G.bulletPool) {
    if (!b.alive) continue;
    const totalStep = b.speed * dt;
    const subSteps = Math.max(1, Math.ceil(totalStep / 0.55));
    const segStep = totalStep / subSteps;
    let hit = false;

    for (let s = 0; s < subSteps && !hit; s++) {
      b.travelled += segStep;
      b.x += b.dx * segStep;
      b.y += b.dy * segStep;
      b.z += b.dz * segStep;

      if (b.fromPlayer) {
        // 命中 NPC（传入子弹方向击退）
        for (const npc of G.npcs) {
          if (npc.dead) continue;
          const dx = npc.x - b.x, dz = npc.z - b.z;
          const ny = npc.y ?? 0;
          if (dx * dx + dz * dz < 0.85 && b.y >= ny && b.y <= ny + 1.88) {
            damageNpc(npc, b.dmg, b.dx, b.dz);
            G.hitMarker = 0.14;
            makeSpark(b.x, b.y, b.z);
            hit = true;
            break;
          }
        }
        // 命中车辆：OBB 精确盒判定，且跳过玩家自己乘坐的车
        if (!hit) {
          for (const v of G.vehicles) {
            if (v.destroyed || v === G.player?.inVehicle) continue;
            const vy = v.y ?? 0;
            if (b.y < vy - 0.1 || b.y > vy + 2.2) continue;
            const dx = v.x - b.x, dz = v.z - b.z;
            const reach = v.spec.len * 0.6 + 0.5;
            if (dx * dx + dz * dz > reach * reach) continue;
            if (circleVsOBB(b.x, b.z, 0.22, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle)) {
              damageVehicle(v, b.dmg * 0.65);
              G.hitMarker = 0.12;
              makeSpark(b.x, b.y, b.z, -b.dx, 0.55, -b.dz, 'metal');
              hit = true;
              break;
            }
          }
        }
      } else {
        const owner = b.owner;

        // 1) 敌对子弹同样会打到路人 / 守卫（跳过开枪者本人）
        for (let ni = 0; ni < G.npcs.length; ni++) {
          const npc = G.npcs[ni];
          if (!npc || npc.dead || npc === owner) continue;
          const dx = npc.x - b.x, dz = npc.z - b.z;
          const ny = npc.y ?? 0;
          if (dx * dx + dz * dz < 0.85 && b.y >= ny && b.y <= ny + 1.88) {
            damageNpc(npc, b.dmg * 0.5, b.dx, b.dz, { noCrime: true });
            makeSpark(b.x, b.y, b.z);
            hit = true;
            break;
          }
        }

        // 2) 敌对子弹命中任何载具（跳过开枪者的车），伤害按 25% 结算
        if (!hit) {
          const ownerCar = owner && owner.inVehicle ? owner.inVehicle : null;
          for (let vi = 0; vi < G.vehicles.length; vi++) {
            const v = G.vehicles[vi];
            if (!v || v.destroyed || v === owner || v === ownerCar) continue;
            const vy = v.y ?? terrainHeightAt(v.x, v.z);
            if (b.y < vy - 0.1 || b.y > vy + 2.2) continue;
            const dx = v.x - b.x, dz = v.z - b.z;
            const reach = v.spec.len * 0.6 + 0.5;
            if (dx * dx + dz * dz > reach * reach) continue;
            if (circleVsOBB(b.x, b.z, 0.22, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle)) {
              damageVehicle(v, b.dmg * 0.25, 0, 0, true);
              makeSpark(b.x, b.y, b.z, -b.dx, 0.55, -b.dz, 'metal');
              hit = true;
              break;
            }
          }
        }

        // 3) 最后才是玩家（步行或骑摩托时均可直接命中）
        const p = G.player;
        if (!hit && p && p.alive && (!p.inVehicle || p.inVehicle.type === 'moto')) {
          const dx = p.x - b.x, dz = p.z - b.z;
          const py = p.y ?? terrainHeightAt(p.x, p.z);
          if (dx * dx + dz * dz < 0.72 && b.y >= py && b.y <= py + 1.85) {
            G.onPlayerDamaged?.(b.dmg, 'bullet', b.x, b.z);
            makeSpark(b.x, b.y, b.z);
            hit = true;
          }
        }
        // 敌对子弹命中玩家载具（OBB 精确判定）
        if (!hit && p?.inVehicle) {
          const v = p.inVehicle;
          const vy = v.y ?? terrainHeightAt(v.x, v.z);
          if (b.y >= vy - 0.1 && b.y <= vy + 2.2 &&
              circleVsOBB(b.x, b.z, 0.22, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle)) {
            damageVehicle(v, b.dmg * 0.35);
            makeSpark(b.x, b.y, b.z);
            hit = true;
          }
        }
      }

      // 命中地面 / 超出射程
      if (!hit) {
        const groundY = surfaceHeightAt(b.x, b.z);
        if (b.y <= groundY + 0.05 || b.travelled > b.range) {
          hit = true;
          if (b.y <= groundY + 0.05) makeSpark(b.x, groundY + 0.08, b.z, 0, 1, 0, 'stone');
        }
      }

      // 命中建筑碰撞体
      if (!hit && G.colliders) {
        const list = G.colliders.query(b.x, b.z, 0.3);
        for (const c of list) {
          if (b.x > c.x - c.hw && b.x < c.x + c.hw && b.z > c.z - c.hd && b.z < c.z + c.hd && b.y < c.h) {
            hit = true;
            makeSpark(b.x, b.y, b.z, -b.dx, 0.35, -b.dz, 'stone');
            break;
          }
        }
      }
    }

    b.mesh.position.set(b.x, b.y, b.z);
    if (hit) {
      b.alive = false;
      b.mesh.visible = false;
    }
  }
}

/**
 * NPC 受伤。
 * @param {object} npc
 * @param {number} dmg
 * @param {number} [kx] 击退方向 X
 * @param {number} [kz] 击退方向 Z
 * @param {{noCrime?:boolean}} [opts] noCrime：友军误杀不计玩家通缉
 */
export function damageNpc(npc, dmg, kx = 0, kz = 0, opts = {}) {
  if (npc.dead) return;
  npc.hp -= dmg;
  npc.state = 'flee';
  npc.panicTimer = 6;
  bloodBurst(npc.x, (npc.y ?? 0) + 1.1, npc.z, 4);
  // 命中硬直与击退（优先用传入冲击向量，否则从玩家位置向外推）
  let ix = kx, iz = kz;
  if (ix === 0 && iz === 0 && G.player) {
    const dx = npc.x - G.player.x;
    const dz = npc.z - G.player.z;
    const d = Math.hypot(dx, dz) || 1;
    ix = dx / d;
    iz = dz / d;
  }
  const force = Math.min(7.5, 2.8 + dmg * 0.06);
  npc.knockVx = (npc.knockVx || 0) + ix * force;
  npc.knockVz = (npc.knockVz || 0) + iz * force;
  npc.hitStun = 0.16;

  if (npc.hp <= 0) {
    npc.dead = true;
    npc.state = 'dead';
    npc.deathFall = 0;
    addBloodDecal(npc.x, npc.z);
    G.onNpcKilled?.(npc);
    // 杀人引来通缉：要有目击者（警察/路人）才算；友军误杀不记玩家账
    if (!opts.noCrime) {
      if (npc.isCop) reportCrime('copKill', npc.x, npc.z);
      else if (npc.isGuard) reportCrime('guardKill', npc.x, npc.z);
      else if (npc.civilian) reportCrime('pedKill', npc.x, npc.z);
    }
  }
}

/**
 * 车辆受伤。
 * @param {object} v
 * @param {number} dmg
 * @param {number} [fuseDelay] 爆炸连锁用：>0 时先点 0.12 秒引信，不立刻炸
 * @param {number} [chainDepth] 这辆车属于第几层连锁
 * @param {boolean} [noCrime] true = 非玩家来源（警员误伤），不记玩家通缉
 */
export function damageVehicle(v, dmg, fuseDelay = 0, chainDepth = 0, noCrime = false) {
  v.hp -= dmg;
  if (v.hp <= 0 && !v.destroyed) {
    v.destroyed = true;
    v.onFire = true;
    v.hp = 0;
    v.speed = 0;
    if (fuseDelay > 0) {
      v.fireFuse = fuseDelay;
      v.chainDepth = chainDepth;
      v.chainNoCrime = !!noCrime;
    } else {
      v.boomCount = (v.boomCount || 0) + 1;
      G.ejectBurningPlayer?.(v);
      explode(v.x, (v.y ?? 0) + 0.8, v.z, 7.5, 95, 0, noCrime);
    }
    if (v.isPolice && !noCrime) reportCrime('carDestroy', v.x, v.z);
  }
}

/**
 * 爆炸：范围内伤害 + 多层冲击波特效。
 * 连锁：被爆炸摧毁的车先点 0.12 秒引信，由 updateVehicle 引爆；
 * depth 每传一层 +1，超过 3 层不再伤害车辆（防无限连锁）。
 */
export function explode(x, y, z, radius, dmg, depth = 0, noCrime = false) {
  G.explosionCount = ++explosionSerial;
  addScorchDecal(x, z, clamp(radius / 7.5, 0.65, 1.45));
  if (G.scene) {
    // 1. 内层白热闪光核心
    const coreGeo = new THREE.SphereGeometry(radius * 0.34, 12, 10);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0xfff8dc, transparent: true, opacity: 0.96, depthWrite: false, toneMapped: false,
    });
    const coreMesh = new THREE.Mesh(coreGeo, coreMat);
    coreMesh.position.set(x, y + 0.25, z);
    G.scene.add(coreMesh);
    G.explosions.push({ mesh: coreMesh, life: 0.24, max: 0.24, grow: 1.9, vy: 0, baseOp: 0.96, geo: coreGeo, mat: coreMat });

    // 2. 中层橙红火球
    const geo = new THREE.SphereGeometry(radius * 0.60, 14, 10);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xff5a1f, transparent: true, opacity: 0.88, depthWrite: false, toneMapped: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    G.scene.add(mesh);
    G.explosions.push({ mesh, life: 0.54, max: 0.54, grow: 1.7, vy: 0.6, baseOp: 0.88, geo, mat });

    // 3. 贴地扩散冲击波圆环
    const ringGeo = new THREE.RingGeometry(radius * 0.16, radius * 0.30, 24);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffb84d, transparent: true, opacity: 0.84, depthWrite: false,
      side: THREE.DoubleSide, blending: THREE.AdditiveBlending, toneMapped: false,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.position.set(x, surfaceHeightAt(x, z) + 0.10, z);
    G.scene.add(ringMesh);
    G.explosions.push({ mesh: ringMesh, life: 0.36, max: 0.36, grow: 3.4, vy: 0, baseOp: 0.84, geo: ringGeo, mat: ringMat });

    // 4. 升腾黑烟云团
    const smokeGeo = new THREE.SphereGeometry(radius * 0.42, 10, 8);
    const smokeMat = new THREE.MeshBasicMaterial({
      color: 0x241d1a, transparent: true, opacity: 0.58, depthWrite: false,
    });
    const smokeMesh = new THREE.Mesh(smokeGeo, smokeMat);
    smokeMesh.position.set(x, y + 0.6, z);
    G.scene.add(smokeMesh);
    G.explosions.push({ mesh: smokeMesh, life: 0.95, max: 0.95, grow: 1.85, vy: 3.6, baseOp: 0.58, geo: smokeGeo, mat: smokeMat });

    makeSpark(x, y + 0.4, z, 0, 1, 0, 'blast');
  }

  G.flashExplosion?.(x, y + 1.2, z);
  if (G.audio) G.audio.sfx('explosion');
  G.camShake = Math.max(G.camShake || 0, 0.72);

  // 伤害与冲击波推力
  const p = G.player;
  if (p && !p.inVehicle && Math.hypot(p.x - x, p.z - z) < radius &&
      Math.abs((p.y ?? 0) - y) < radius * 0.9) {
    G.onPlayerDamaged?.(dmg * 0.6, 'blast', x, z);
  }
  for (const npc of G.npcs) {
    if (npc.dead) continue;
    const dx = npc.x - x, dz = npc.z - z;
    const dist = Math.hypot(dx, dz);
    /* 垂直距离也要算：桥面 / 高架上的行人不会吃到桥下的爆炸 */
    if (dist >= radius || Math.abs((npc.y ?? 0) - y) > radius * 0.9) continue;
    const inv = 1 / (dist || 1);
    damageNpc(npc, dmg, dx * inv, dz * inv, { noCrime });
  }

  const blastR = radius * 1.45;
  const hurtR = radius * 1.9;
  for (const v of G.vehicles) {
    const dx = v.x - x, dz = v.z - z;
    const dist = Math.hypot(dx, dz);
    const dy = Math.abs((v.y ?? 0) - y);
    if (dist < blastR && dist > 0.25 && dy < radius) {
      const falloff = 1 - dist / blastR;
      const nx = dx / dist, nz = dz / dist;
      const push = 9.5 * falloff;
      /* 冲量必须写进 vx/vz：updateVehicle 每帧都会由 vx/vz 重新分解出 v.speed，
         只加 v.speed 会在下一帧被物理完全丢掉（爆炸推不动车）。
         方向是径向的（从爆心向外），不是车头投影。 */
      v.vx = (v.vx || 0) + nx * push;
      v.vz = (v.vz || 0) + nz * push;
      v.speed = v.vx * Math.cos(v.angle) + v.vz * Math.sin(v.angle);
      v.bodyRoll = clamp((v.bodyRoll || 0) + (rngBlastSign(dx, dz) * 0.14 * falloff), -0.18, 0.18);
      v.loadPitch = clamp((v.loadPitch || 0) - 0.08 * falloff, -0.14, 0.14);
      v.x += nx * falloff * 0.45;
      v.z += nz * falloff * 0.45;
    }
    if (depth <= 3 && !v.destroyed && dist < hurtR && dy < radius * 1.1) {
      damageVehicle(v, dmg * 0.7, 0.12, depth + 1, noCrime);
    }
  }
}

function rngBlastSign(dx, dz) {
  return (dx + dz) >= 0 ? 1 : -1;
}

/** 火花与碎屑粒子（子弹击中 / 爆炸飞溅，复用共享 InstancedMesh，零堆分配） */
export function makeSpark(x, y, z, nx = 0, ny = 1, nz = 0, surface = 'metal') {
  if (!G.scene || !impactMesh) return;
  const count = surface === 'blast' ? 14 : (surface === 'metal' ? 7 : 6);
  const speedMin = surface === 'blast' ? 7 : 3.2;
  const speedVar = surface === 'blast' ? 11 : 5.5;
  const lifeMax = surface === 'blast' ? 0.42 : 0.22;

  for (let i = 0; i < count; i++) {
    const idx = impactIdx;
    impactIdx = (impactIdx + 1) % IMPACT_POOL;
    const sp = impactParts[idx];
    const ang = Math.random() * Math.PI * 2;
    const spread = surface === 'blast' ? 1.15 : 0.72;
    const v = speedMin + Math.random() * speedVar;
    let dx = nx * 0.65 + Math.cos(ang) * spread;
    let dy = Math.abs(ny) * 0.45 + 0.2 + Math.random() * 0.85;
    let dz = nz * 0.65 + Math.sin(ang) * spread;
    const len = Math.hypot(dx, dy, dz) || 1;
    dx /= len; dy /= len; dz /= len;

    sp.x = x; sp.y = y; sp.z = z;
    sp.vx = dx * v;
    sp.vy = dy * v;
    sp.vz = dz * v;
    sp.max = lifeMax * (0.7 + Math.random() * 0.5);
    sp.life = sp.max;
    sp.sz = surface === 'blast' ? 1.55 : (surface === 'stone' && i < 3 ? 0.65 : 1.0);

    const col = surface === 'stone' && i < 3
      ? 0xb8bcc8
      : (Math.random() < 0.4 ? 0xfff0b0 : 0xff9a2e);
    impactMesh.setColorAt(idx, _impCol.setHex(col));
  }
  if (impactMesh.instanceColor) impactMesh.instanceColor.needsUpdate = true;
  impactActive = IMPACT_POOL;
  impactDirty = true;
}

/** 更新特效 */
export function updateEffects(dt) {
  /* 血雾：64 个实例共用一次 draw call，未使用的缩到 0 */
  if (bloodMesh && bloodActive > 0) {
    let active = 0;
    for (let i = 0; i < BLOOD_POOL; i++) {
      const b = bloodParts[i];
      if (b.life > 0) {
        b.life -= dt;
        if (b.life < 0) b.life = 0;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        b.z += b.vz * dt;
        b.vy -= 9.8 * dt;
        const drag = Math.exp(-6 * dt);
        b.vx *= drag; b.vz *= drag;
        if (b.life > 0) active++;
      }
      _goreDummy.position.set(b.x, b.y, b.z);
      _goreDummy.rotation.set(0, 0, 0);
      _goreDummy.scale.setScalar(b.life > 0 ? 0.55 + 0.45 * (b.life / b.max) : 0);
      _goreDummy.updateMatrix();
      bloodMesh.setMatrixAt(i, _goreDummy.matrix);
    }
    bloodMesh.instanceMatrix.needsUpdate = true;
    bloodActive = active;
  }

  /* 命中火花 / 爆炸碎片池 */
  if (impactMesh && (impactActive > 0 || impactDirty)) {
    let active = 0;
    for (let i = 0; i < IMPACT_POOL; i++) {
      const sp = impactParts[i];
      if (sp.life > 0) {
        sp.life -= dt;
        if (sp.life <= 0) {
          sp.life = 0;
          _goreDummy.scale.setScalar(0);
        } else {
          sp.vy -= 14.5 * dt;
          const drag = Math.exp(-3.2 * dt);
          sp.vx *= drag; sp.vz *= drag;
          sp.x += sp.vx * dt;
          sp.y += sp.vy * dt;
          sp.z += sp.vz * dt;
          const t = sp.life / sp.max;
          _goreDummy.position.set(sp.x, sp.y, sp.z);
          _impLook.set(sp.x + sp.vx, sp.y + sp.vy, sp.z + sp.vz);
          _goreDummy.lookAt(_impLook);
          _goreDummy.scale.set(sp.sz * (0.45 + 0.55 * t), sp.sz * (0.45 + 0.55 * t), sp.sz * (0.4 + 1.4 * t));
          active++;
        }
      } else {
        _goreDummy.position.set(0, 0, 0);
        _goreDummy.rotation.set(0, 0, 0);
        _goreDummy.scale.setScalar(0);
      }
      _goreDummy.updateMatrix();
      impactMesh.setMatrixAt(i, _goreDummy.matrix);
    }
    impactMesh.instanceMatrix.needsUpdate = true;
    impactActive = active;
    impactDirty = active > 0;
  }

  if (G.explosions) {
    for (let i = G.explosions.length - 1; i >= 0; i--) {
      const e = G.explosions[i];
      e.life -= dt;
      const t = Math.max(0, e.life / e.max);
      const grow = e.grow ?? 1.6;
      e.mesh.scale.setScalar(1 + (1 - t) * grow);
      if (e.vy) e.mesh.position.y += e.vy * dt;
      e.mat.opacity = t * (e.baseOp ?? 1);
      if (e.life <= 0) {
        G.scene.remove(e.mesh);
        e.geo.dispose(); e.mat.dispose();
        G.explosions.splice(i, 1);
      }
    }
  }
}
