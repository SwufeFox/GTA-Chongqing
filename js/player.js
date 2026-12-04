/* ============================================================
   player.js — 玩家角色：第三人称移动、瞄准、射击、上下车
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, resolveCollisions, isDrivableAt, terrainHeightAt, surfaceHeightAt } from './state.js';
import { angleDiff, clamp, damp, dampAngle } from './core.js';
import { circleVsOBB } from './physics.js';
import { createFootGait } from './world/locomotion.js';
import { cancelVehicleTransfer, releaseDriver } from './world/driver.js';
import { canStepOnSurface, updateVehicleTransfer } from './world/vehicle-transfer.js';
import { createPlayerModel } from './render/player-model.js';
import { weaponsOfKind, pickByHash, findWeapon } from './asset-registry.js';
import {
  posePlayerInVehicle, posePlayerOnFoot, resetPlayerPose,
  setPlayerWeaponModel, setPlayerWeaponSpec, updatePlayerMuzzleFlash,
} from './render/player-pose.js';

export { cancelVehicleTransfer };
export { beginVehicleEntry, beginVehicleExit } from './world/vehicle-transfer.js';

const PLAYER_RADIUS = 0.38;
const WALK_SPEED = 4.2;
const RUN_SPEED = 8.0;
const AIM_SPEED_MUL = 0.62;
const _camFwd = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _aimNdc = new THREE.Vector2();
const _aimRay = new THREE.Raycaster();

/** 武器定义
 *
 *  slot 是玩法分类（数值、弹药、射速都按它算）；model 是具体型号，
 *  决定手里那把枪长什么样。两者分开，玩法平衡不动，街上拿到的
 *  却是 120 款库里的具体一把（M1911、AK-47、M24…）。
 */
export const WEAPONS = {
  fists:   { name: '拳头',     dmg: 8,  rate: 0.35, range: 2.6, spread: 0,   auto: false, ammo: null, sfx: 'shot_smg' },
  pistol:  { name: '手枪',     dmg: 26, rate: 0.22, range: 60,  spread: 0.035, auto: false, ammo: 'pistol', sfx: 'shot', models: 'pistol' },
  smg:     { name: '冲锋枪',   dmg: 16, rate: 0.075, range: 48, spread: 0.075, auto: true,  ammo: 'smg', sfx: 'shot_smg', models: 'smg' },
  shotgun: { name: '霰弹枪',   dmg: 12, rate: 0.85, range: 26,  spread: 0.16,  auto: false, ammo: 'shotgun', sfx: 'shot_shotgun', models: 'shotgun' },
  rifle:   { name: '步枪',     dmg: 22, rate: 0.11, range: 70,  spread: 0.045, auto: true, ammo: 'rifle', sfx: 'shot_rifle', models: 'rifle' },
  sniper:  { name: '狙击枪',   dmg: 85, rate: 1.2,  range: 200, spread: 0,     auto: false, ammo: 'sniper', sfx: 'shot_sniper', models: 'sniper' },
};

/* ---------- 翻滚（Ctrl）：4 米闪避，前 0.25 秒走 80% ---------- */
export const ROLL_DURATION = 0.42;
export const ROLL_COOLDOWN = 1.1;
const ROLL_DISTANCE = 4.0;
const ROLL_FAST_T = 0.25;
const ROLL_FAST_SHARE = 0.8;

/** 翻滚累计位移（米）：0.25 秒走完 3.2 米，剩下的 0.8 米二次减速 */
export function rollDistanceAt(t) {
  if (!(t > 0)) return 0;
  if (t <= ROLL_FAST_T) return (t / ROLL_FAST_T) * (ROLL_DISTANCE * ROLL_FAST_SHARE);
  const k = Math.min(1, (t - ROLL_FAST_T) / (ROLL_DURATION - ROLL_FAST_T));
  return ROLL_DISTANCE * ROLL_FAST_SHARE + ROLL_DISTANCE * (1 - ROLL_FAST_SHARE) * (1 - (1 - k) * (1 - k));
}

/**
 * 开始翻滚。已在车上 / 正在翻滚 / 冷却中 → 忽略（返回 false）。
 * @param {object} p  玩家
 * @param {number} dx 方向 X（未归一化）
 * @param {number} dz 方向 Z（未归一化）
 */
export function startRoll(p, dx, dz) {
  if (!p || p.inVehicle || p.entering || p.roll || (p.rollCd || 0) > 0) return false;
  const len = Math.hypot(dx, dz);
  const nx = len > 1e-6 ? dx / len : Math.sin(p.angle || 0);
  const nz = len > 1e-6 ? dz / len : Math.cos(p.angle || 0);
  p.roll = { t: 0, dur: ROLL_DURATION, dirX: nx, dirZ: nz };
  p.rollCd = ROLL_COOLDOWN;
  p.angle = p.aimAngle = Math.atan2(nx, nz);
  return true;
}

/**
 * 推进翻滚计时，返回这一步应该位移的距离（米）。翻滚结束时清空 p.roll。
 * 位移本身由调用方（updatePlayer / 测试）带碰撞地应用。
 */
export function stepRoll(p, dt) {
  if (!p || !p.roll) return 0;
  const r = p.roll;
  const t0 = r.t;
  const t1 = Math.min(r.dur, t0 + dt);
  const d = rollDistanceAt(t1) - rollDistanceAt(t0);
  r.t = t1;
  p.rollVisual = t1 / r.dur;
  if (t1 >= r.dur) p.roll = null;
  return d;
}

export function createPlayer() {
  const p = {
    ...createPlayerModel(),
    footGait: createFootGait(),
    motion: { brake: 0, impact: 0, impactSide: 0 },
    x: 0, z: 0, y: 0,
    vx: 0, vz: 0, vy: 0,
    grounded: true,
    coyoteTimer: 0,
    landSquash: 0,
    ads: false,
    angle: 0,
    aimAngle: 0,
    aimHoldTimer: 0,
    muzzleFlashTimer: 0,
    radius: PLAYER_RADIUS,
    speed: 0,
    inVehicle: null,
    entering: null,
    exiting: null,
    weapon: 'fists',
    fireCooldown: 0,
    hurtCooldown: 0,
    health: 100,
    armor: 0,
    alive: true,
    recoil: 0,
    punchTimer: 0,
    lastDamageAt: -99,
    roll: null,         // { t, dur, dirX, dirZ }：翻滚进行中
    rollCd: 0,
    rollVisual: 0,
  };

  p.obj.userData.player = p;
  return p;
}

/** 让玩家出现在世界某点 */
export function placePlayer(p, x, z, nearY) {
  cancelVehicleTransfer(p);
  p.motion.brake = 0;
  p.motion.impact = 0;
  p.motion.impactSide = 0;
  p.x = x; p.z = z; p.vx = 0; p.vz = 0; p.vy = 0;
  p.y = surfaceHeightAt(x, z, nearY);
  p.grounded = true;
  p.aimAngle = p.angle;
  p.speed = 0;
  resetPlayerPose(p);
  p.landSquash = 0;
  p.jumpBuffer = 0;
  p.coyoteTimer = 0;
}

/** 瞄准射线：从相机屏幕中心出发 */
function computeAimRay(camera, input, canvas) {
  // 指针锁定时鼠标没有位置概念，准心就是屏幕中心（略偏上对应 #crosshair top:47%）
  const locked = typeof document !== 'undefined' && document.pointerLockElement === canvas;
  if (locked) _aimNdc.set(0, 0.06);
  else _aimNdc.set(
    (input.mouse.x / Math.max(1, canvas.width)) * 2 - 1,
    -(input.mouse.y / Math.max(1, canvas.height)) * 2 + 1,
  );
  _aimRay.setFromCamera(_aimNdc, camera);
  return _aimRay;
}

/** 沿瞄准射线步进求准星落点 3D 坐标（依次检测 NPC / 载具 / 建筑 / 地形） */
function computeCrosshairTarget(ray, maxRange, occupiedVehicle) {
  const o = ray.ray.origin;
  const d = ray.ray.direction;
  const step = 1.5;
  const npcs = G.npcs || [];
  const vehicles = G.vehicles || [];
  const colliders = G.colliders;
  for (let dist = 2.5; dist <= maxRange; dist += step) {
    const px = o.x + d.x * dist;
    const py = o.y + d.y * dist;
    const pz = o.z + d.z * dist;

    for (let i = 0; i < npcs.length; i++) {
      const n = npcs[i];
      if (!n || n.dead) continue;
      const dx = n.x - px, dz = n.z - pz;
      const ny = n.y ?? 0;
      if (dx * dx + dz * dz < 0.7 && py >= ny && py <= ny + 1.9) {
        return new THREE.Vector3(px, py, pz);
      }
    }
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (!v || v.destroyed || v === occupiedVehicle) continue;
      const dx = v.x - px, dz = v.z - pz;
      const vy = v.y ?? 0;
      if (dx * dx + dz * dz < (v.radius || 2.2) ** 2 && py >= vy && py <= vy + 2.0) {
        return new THREE.Vector3(px, py, pz);
      }
    }
    if (colliders) {
      const list = colliders.query(px, pz, 0.4);
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (px > b.x - b.hw && px < b.x + b.hw && pz > b.z - b.hd && pz < b.z + b.hd && py < b.h) {
          return new THREE.Vector3(px, py, pz);
        }
      }
    }
    const gy = surfaceHeightAt(px, pz);
    if (py <= gy + 0.05) {
      return new THREE.Vector3(px, gy + 0.05, pz);
    }
  }
  return o.clone().addScaledVector(d, maxRange);
}

/**
 * 脱战回复：8 秒没挨打、站着不动、不在车上 → 慢慢回到 50 HP。
 * 只补不削：血量高于 50（例如复活满血、检查点满血）时这里一个字节都不写。
 */
export function regenHealth(p, dt) {
  if (p.health >= 50) return;
  if (!p.alive || p.inVehicle || !(p.speed < 2)) return;
  if (G.time - (p.lastDamageAt ?? -99) <= 8) return;
  p.health = Math.min(50, p.health + 4 * dt);
}

function blockVelocity(p, nx, nz) {
  const approachSpeed = p.vx * nx + p.vz * nz;
  if (approachSpeed >= 0) return;
  if (p.grounded && !p.roll) {
    const impact = clamp((-approachSpeed - 1.7) / 5.1, 0, 1);
    if (impact > p.motion.impact) {
      p.motion.impact = impact;
      p.motion.impactSide = nx * Math.cos(p.angle) - nz * Math.sin(p.angle);
    }
  }
  p.vx -= approachSpeed * nx;
  p.vz -= approachSpeed * nz;
}


/**
 * 玩家每帧更新
 * @param p    玩家对象
 * @param dt   秒
 * @param input Input 单例
 * @param camera 相机
 * @param canvas 画布
 * @param ctx { audio, onShoot, onShotFired, onPanicPedestrians? }
 */
export function updatePlayer(p, dt, input, camera, canvas, ctx) {
  p.fireCooldown = Math.max(0, p.fireCooldown - dt);
  p.hurtCooldown = Math.max(0, p.hurtCooldown - dt);
  p.rollCd = Math.max(0, (p.rollCd || 0) - dt);
  p.punchTimer = Math.max(0, (p.punchTimer || 0) - dt);
  p.aimHoldTimer = Math.max(0, (p.aimHoldTimer || 0) - dt);
  p.muzzleFlashTimer = Math.max(0, (p.muzzleFlashTimer || 0) - dt);
  p.landSquash = Math.max(0, (p.landSquash || 0) - dt);
  p.recoil = damp(p.recoil, 0, 12, dt);

  regenHealth(p, dt);

  updatePlayerMuzzleFlash(p, dt);

  if (p.entering && input.hit('Space', 'ControlLeft', 'ControlRight', 'AltLeft')) cancelVehicleTransfer(p);
  const transfer = updateVehicleTransfer(p, dt, ctx);
  if (transfer === 'jump') {
    damagePlayer(p, 8, ctx, 'crash');
    return;
  }
  if (transfer) return;
  if (p.inVehicle) {
    posePlayerInVehicle(p, surfaceHeightAt);
    return;
  }
  p.obj.visible = true;
  const oldX = p.x, oldZ = p.z;

  const ads = input.mouse.rightDown && p.weapon !== 'fists';
  p.ads = ads;
  const aiming = ads || (p.weapon !== 'fists' && (input.mouse.down || p.aimHoldTimer > 0));
  const axis = input.axis();
  const sprint = input.down('ShiftLeft', 'ShiftRight') && !ads;
  const moving = (axis.x !== 0 || axis.y !== 0);

  /* Ctrl / LeftAlt 翻滚：按当前移动方向起身；站定时朝面朝方向。
     冷却 1.1 秒，翻滚期间不再是普通移动。 */
  let rolling = !!p.roll;
  if (!rolling && input.hit('ControlLeft', 'ControlRight', 'AltLeft')) {
    let rdx, rdz;
    if (moving) {
      camera.getWorldDirection(_camFwd);
      _camFwd.y = 0;
      if (_camFwd.lengthSq() > 1e-6) _camFwd.normalize();
      else _camFwd.set(0, 0, -1);
      _camRight.set(-_camFwd.z, 0, _camFwd.x);
      rdx = _camFwd.x * (-axis.y) + _camRight.x * axis.x;
      rdz = _camFwd.z * (-axis.y) + _camRight.z * axis.x;
    } else {
      rdx = Math.sin(p.angle);
      rdz = Math.cos(p.angle);
    }
    if (startRoll(p, rdx, rdz)) {
      p.rollVisual = 0;
      rolling = true;
    }
  }

  // 期望移动速度：基于相机朝向在 XZ 平面的投影，杜绝越肩/贴墙斜向漂移
  let targetVx = 0, targetVz = 0;
  let moveAngle = p.angle;
  if (moving && !rolling) {
    camera.getWorldDirection(_camFwd);
    _camFwd.y = 0;
    if (_camFwd.lengthSq() > 1e-6) _camFwd.normalize();
    else _camFwd.set(0, 0, -1);
    _camRight.set(-_camFwd.z, 0, _camFwd.x);
    let dx = _camFwd.x * (-axis.y) + _camRight.x * axis.x;
    let dz = _camFwd.z * (-axis.y) + _camRight.z * axis.x;
    const len = Math.hypot(dx, dz) || 1;
    dx /= len; dz /= len;
    moveAngle = Math.atan2(dx, dz);
    let sp = sprint ? RUN_SPEED : WALK_SPEED;
    if (aiming) sp *= AIM_SPEED_MUL;

    // 山城手感：上坡略慢，下坡略快
    const ahead = surfaceHeightAt(p.x + dx * 2.2, p.z + dz * 2.2, p.y);
    const grade = (ahead - p.y) / 2.2;
    if (grade > 0.12) sp *= clamp(1 - (grade - 0.12) * 1.9, 0.35, 1);
    else if (grade < -0.12) sp *= 1.12;

    targetVx = dx * sp;
    targetVz = dz * sp;
  }

  const speedBefore = Math.hypot(p.vx, p.vz);
  const inputSpeed = Math.hypot(targetVx, targetVz);
  const reversing = p.grounded && !aiming && inputSpeed > 0 && speedBefore > 1.15 &&
    p.vx * targetVx + p.vz * targetVz < -0.46 * speedBefore * inputSpeed;
  const braking = p.grounded && !rolling && (reversing || speedBefore > inputSpeed + 0.45);
  p.motion.brake = damp(p.motion.brake, braking ? clamp(speedBefore / 5, 0, 1) : 0, 15, dt);
  p.motion.impact = damp(p.motion.impact, 0, 8, dt);
  if (reversing) {
    targetVx = 0;
    targetVz = 0;
  } else if (moving && p.grounded && !aiming && speedBefore < 3.2) {
    const turn = Math.abs(angleDiff(moveAngle, p.angle));
    const push = clamp(1 - (turn - 0.65) / 2.2, 0.24, 1);
    targetVx *= push;
    targetVz *= push;
  }
  const wetSlide = (G.roadWetness > 0.35 && braking) ? (1 - G.roadWetness * 0.12) : 1;
  const accelRate = (!p.grounded ? 7 : aiming ? 24 : braking ? (reversing ? 24 : 22) :
    (sprint ? 15 : 18) * (1 - p.motion.impact * 0.62)) * wetSlide;
  const maxDv = accelRate * dt;
  const dvx = targetVx - p.vx, dvz = targetVz - p.vz;
  const dl = Math.hypot(dvx, dvz);
  const dvScale = dl > maxDv ? maxDv / dl : 1;
  p.vx += dvx * dvScale;
  p.vz += dvz * dvScale;

  // 跳跃（0.10s 土狼时间 + 0.12s 输入缓冲 + 松键可变跳高）
  if (p.grounded) p.coyoteTimer = 0.10;
  else p.coyoteTimer = Math.max(0, (p.coyoteTimer || 0) - dt);
  if (input.hit('Space')) p.jumpBuffer = 0.12;
  else p.jumpBuffer = Math.max(0, (p.jumpBuffer || 0) - dt);
  if (!rolling && p.jumpBuffer > 0 && (p.grounded || p.coyoteTimer > 0)) {
    p.vy = 6.8;
    p.grounded = false;
    p.coyoteTimer = 0;
    p.jumpBuffer = 0;
  }
  if (!p.grounded && p.vy > 2.2 && !input.down('Space')) {
    p.vy -= 14 * dt;
  }

  if (rolling) {
    /* 翻滚位移优先于 WASD，水面与边界在此限行，建筑碰撞交给 resolveCollisions。 */
    const r = p.roll;
    if (r) {
      const dist = stepRoll(p, dt);
      const nx = p.x + r.dirX * dist;
      const nz = p.z + r.dirZ * dist;
      if (isDrivableAt(nx, nz)) {
        p.x = nx;
        p.z = nz;
      }
      p.vx = (r.dirX * dist) / Math.max(1e-5, dt);
      p.vz = (r.dirZ * dist) / Math.max(1e-5, dt);
    }
  } else if (p.vx !== 0 || p.vz !== 0) {
    let surface = surfaceHeightAt(p.x, p.z, p.y);
    if (p.vx !== 0) {
      const nextX = p.x + p.vx * dt;
      if (canStepOnSurface(p.x, p.z, nextX, p.z, surface)) {
        p.x = nextX;
        if (p.vz !== 0) surface = surfaceHeightAt(p.x, p.z, surface);
      } else blockVelocity(p, -Math.sign(p.vx), 0);
    }
    if (p.vz !== 0) {
      const nextZ = p.z + p.vz * dt;
      if (canStepOnSurface(p.x, p.z, p.x, nextZ, surface)) p.z = nextZ;
      else blockVelocity(p, 0, -Math.sign(p.vz));
    }
  }

  // 先车（OBB 推出）再建筑/街景碰撞盒，并清理撞墙法向速度避免贴墙抖动
  if (G.vehicles) {
    for (const v of G.vehicles) {
      if (!v || v.expired || Math.abs(v.y - p.y) > 1.7) continue;
      const dx = v.x - p.x, dz = v.z - p.z;
      if (dx * dx + dz * dz > 36) continue;
      const h = circleVsOBB(p.x, p.z, p.radius, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle);
      if (h) {
        p.x += h.nx * h.depth;
        p.z += h.nz * h.depth;
        blockVelocity(p, h.nx, h.nz);
      }
    }
  }
  const preColX = p.x, preColZ = p.z;
  resolveCollisions(p, p.radius);
  const colDx = p.x - preColX, colDz = p.z - preColZ;
  const colLen = Math.hypot(colDx, colDz);
  if (colLen > 1e-5) {
    blockVelocity(p, colDx / colLen, colDz / colLen);
  }

  // 与存活行人柔顺分离（避免重叠穿模）
  if (G.npcs) {
    for (let i = 0; i < G.npcs.length; i++) {
      const n = G.npcs[i];
      if (!n || n.dead) continue;
      const dx = p.x - n.x, dz = p.z - n.z;
      const d2 = dx * dx + dz * dz;
      const minD = 0.72;
      if (d2 >= minD * minD || d2 < 1e-6) continue;
      if (Math.abs((n.y ?? 0) - p.y) > 1.5) continue;
      const d = Math.sqrt(d2);
      const push = minD - d;
      const nx = dx / d, nz = dz / d;
      p.x += nx * push * 0.45;
      p.z += nz * push * 0.45;
      n.x -= nx * push * 0.55;
      n.z -= nz * push * 0.55;
    }
  }
  p.speed = Math.hypot(p.vx, p.vz);

  // 垂直物理 + 落地屈膝缓冲触发（采用含人行道抬升的 surfaceHeightAt，鞋底不陷路沿）
  const wasGrounded = p.grounded;
  const groundY = surfaceHeightAt(p.x, p.z, p.y);
  if (!p.grounded || p.y > groundY + 0.14) {
    p.grounded = false;
    p.vy = (p.vy || 0) - 19.5 * dt;
    p.y += p.vy * dt;
    if (p.y <= groundY) {
      const fallVy = p.vy || 0;         // 先记下落速，置零前
      p.y = groundY;
      p.vy = 0;
      p.grounded = true;
      if (!wasGrounded) {
        p.landSquash = 0.18;
        /* 坠伤：14 m/s 以下的落地不算伤，越狠越疼（上限 60） */
        if (fallVy < -14) {
          const dmg = clamp((-fallVy - 14) * 4, 0, 60);
          if (dmg > 0) G.onPlayerDamaged?.(dmg, 'crash', p.x, p.z);
        }
      }
    }
  } else {
    p.y = damp(p.y, groundY, 16, dt);
    p.vy = 0;
    p.grounded = true;
  }

  // 朝向：举枪/持枪停顿维持瞄准，否则朝速度方向平滑转向
  const ray = aiming ? computeAimRay(camera, input, canvas) : null;
  const aimTarget = aiming ? computeCrosshairTarget(ray, 160, p.inVehicle) : null;
  if (aimTarget) {
    p.aimAngle = Math.atan2(aimTarget.x - p.x, aimTarget.z - p.z);
  } else if (moving && !rolling) {
    if (!reversing && p.speed > 3.2) p.aimAngle = Math.atan2(p.vx, p.vz);
    else if (!reversing || p.speed < 3) p.aimAngle = moveAngle;
  }
  const oldAngle = p.angle;
  if (!rolling) {
    if (aiming) p.angle = dampAngle(p.angle, p.aimAngle, 20, dt);
    else {
      const turn = angleDiff(p.aimAngle, p.angle);
      const turnRate = p.grounded ? (p.speed < 3.2 ? 12 : 8) : 8;
      p.angle += clamp(turn * 16, -turnRate, turnRate) * dt;
    }
  }

  if (!rolling) p.rollVisual = 0;
  const footfall = posePlayerOnFoot(p, p.x - oldX, p.z - oldZ, dt, sprint, rolling, aimTarget, G.time,
    surfaceHeightAt, aiming || rolling ? 0 : angleDiff(p.angle, oldAngle));
  if (footfall) ctx?.audio?.sfx('footstep', { volume: clamp(p.speed / 8, 0.2, 1) });

  // 射击
  const w = WEAPONS[p.weapon];
  const wantFire = w.auto ? input.mouse.down : input.mouse.clicked;
  if (wantFire && p.fireCooldown <= 0 && p.alive) {
    if (w.ammo === null || G.ammo[w.ammo] > 0) {
      if (w.ammo !== null) G.ammo[w.ammo]--;
      fire(p, w.ammo === null ? null : (ray ?? computeAimRay(camera, input, canvas)), w, ctx);
      p.fireCooldown = w.rate;
      p.recoil = 1;
    } else {
      p.fireCooldown = 0.25;
      if (ctx.audio) ctx.audio.sfx('ui');
    }
  }

  // 换武器（数字键 + 鼠标滚轮循环可用武器）
  if (input.hit('Digit1')) setWeapon(p, 'fists');
  if (input.hit('Digit2')) setWeapon(p, 'pistol');
  if (input.hit('Digit3')) setWeapon(p, 'smg');
  if (input.hit('Digit4')) setWeapon(p, 'shotgun');
  if (input.hit('Digit5')) setWeapon(p, 'rifle');
  if (input.hit('Digit6')) setWeapon(p, 'sniper');
  /* 滚轮是「一次一格」的边沿输入，消费掉它：固定步长一帧可能跑 2~5 步，
     不消费的话同一格滚轮会在一步里连切 5 把武器。 */
  if (input.wheel) { cycleWeapon(p, Math.sign(input.wheel)); input.wheel = 0; }
  if (input.hit('KeyR')) {
    // 捡起最近的武器/弹药
    if (ctx.onReloadRequest) ctx.onReloadRequest(p);
  }
}

const WEAPON_ORDER = ['fists', 'pistol', 'smg', 'shotgun', 'rifle', 'sniper'];
function cycleWeapon(p, dir) {
  const cur = Math.max(0, WEAPON_ORDER.indexOf(p.weapon));
  for (let step = 1; step < WEAPON_ORDER.length; step++) {
    const idx = (cur + dir * step + WEAPON_ORDER.length * 4) % WEAPON_ORDER.length;
    const name = WEAPON_ORDER[idx];
    const ammoKey = WEAPONS[name]?.ammo;
    if (!ammoKey || (G.ammo[ammoKey] || 0) > 0) {
      setWeapon(p, name);
      return;
    }
  }
}

export function setWeapon(p, name) {
  if (!WEAPONS[name]) return;
  if (name !== 'fists' && G.ammo[WEAPONS[name].ammo] <= 0) {
    if (window.NB && NB.Audio) NB.Audio.sfx('ui');
    return;
  }
  p.weapon = name;
  /* 手里那把枪的具体型号：同一槽位每换一个就是另一把真枪
     （M1911 → 沙漠之鹰 → 格洛克…），数值仍按槽位算。
     weaponModelId 是型号标识，weaponModel 是建出来的网格。 */
  p.weaponModelId = assignWeaponModel(p, name);
  setPlayerWeaponModel(p, name);
  setPlayerWeaponSpec(p, p.weaponModelId ? findWeapon(p.weaponModelId) : null);
}

/**
 * 给槽位分配一款具体型号。
 *
 * 用玩家位置做种子：同一个拾取点、同一个路口，拿到的永远是同一把，
 * 存档回放才对得上；换个街区再拿，就是另一把。
 */
function assignWeaponModel(p, name) {
  const def = WEAPONS[name];
  const kind = def?.models;
  if (!kind) return null;
  const list = weaponsOfKind(kind);
  if (!list.length) return null;
  const seed = Math.round((p.x || 0) * 7.3 + (p.z || 0) * 3.1);
  return pickByHash(list, seed, 5)?.id ?? null;
}

/** 开火：生成子弹或近战判定 */
export function fire(p, ray, w, ctx) {
  const py = p.y ?? surfaceHeightAt(p.x, p.z);

  if (w.ammo === null) {
    // 近战：左右交替挥拳 + 第三击重拳位移前冲
    p.punchArm = (p.punchArm || 0) ^ 1;
    p.comboStep = ((p.comboStep || 0) + 1) % 3;
    const heavy = p.comboStep === 2;
    p.punchTimer = 0.24;
    const lunge = heavy ? 4.6 : 2.4;
    const fx = Math.sin(p.angle), fz = Math.cos(p.angle);
    if (isDrivableAt(p.x + fx * 0.45, p.z + fz * 0.45)) {
      p.vx = fx * lunge;
      p.vz = fz * lunge;
    }
    /* comboStep 0→1→2 循环：第三拳（2）才是重拳 */
    ctx.onMelee?.(p, w, heavy);
    if (ctx.audio) ctx.audio.sfx('hit');
    return;
  }

  if (ctx.audio) ctx.audio.sfx(w.sfx);
  p.aimHoldTimer = 0.65;
  p.muzzleFlashTimer = 0.045;
  G.camShake = Math.max(G.camShake || 0, p.weapon === 'shotgun' ? 0.22 : 0.06);

  const targetPt = computeCrosshairTarget(ray, w.range + 40, p.inVehicle);
  const muzzleOrigin = new THREE.Vector3(p.x, py + 1.48, p.z);
  const baseDir = targetPt.clone().sub(muzzleOrigin).normalize();
  const spreadMul = p.ads ? 0.5 : 1.0;

  /* 开枪的「热度」按一次扣扳机算，而不是按弹丸数：霰弹 7 颗也只算一发 */
  ctx.onShotFired?.(p.x, p.z);
  const pellets = p.weapon === 'shotgun' ? 7 : 1;
  for (let i = 0; i < pellets; i++) {
    const d = baseDir.clone();
    if (w.spread > 0) {
      const sp = w.spread * spreadMul;
      const a = (Math.random() - 0.5) * sp * 2;
      const b = (Math.random() - 0.5) * sp * 2;
      d.applyAxisAngle(new THREE.Vector3(0, 1, 0), a);
      d.y += b * 0.35;
      d.normalize();
    }
    const muzzle = muzzleOrigin.clone().addScaledVector(d, 0.85);
    if (i === 0) ctx.onPanicPedestrians?.(muzzle.x, muzzle.z, 25, 4.5);
    ctx.onShoot?.(muzzle, d, w.dmg, w.range);
  }
}

/** 车内射击（GTA Drive-by）：有冲锋枪或手枪时可向车外开火，滚轮可切换手枪/冲锋枪 */
export function updateDriveBy(p, input, camera, canvas, ctx) {
  if (!p.inVehicle || p.exiting || !p.alive) return;
  if (input.wheel) {
    const alt = p.weapon === 'smg' ? 'pistol' : 'smg';
    if ((G.ammo[alt] || 0) > 0) setWeapon(p, alt);
    input.wheel = 0;            // 边沿输入：消费掉，避免一帧多步重复切换
  }
  const wName = p.weapon === 'smg' || p.weapon === 'pistol' ? p.weapon
    : (G.ammo.smg > 0 ? 'smg' : G.ammo.pistol > 0 ? 'pistol' : null);
  if (!wName) return;
  const w = WEAPONS[wName];
  const wantFire = w.auto ? input.mouse.down : input.mouse.clicked;
  if (!wantFire || p.fireCooldown > 0 || G.ammo[w.ammo] <= 0) return;

  G.ammo[w.ammo]--;
  p.fireCooldown = w.rate;
  p.recoil = 1;
  if (ctx.audio) ctx.audio.sfx(w.sfx);
  G.camShake = Math.max(G.camShake || 0, 0.05);

  const ray = computeAimRay(camera, input, canvas);
  const v = p.inVehicle;
  const vy = v.y ?? terrainHeightAt(v.x, v.z);
  const muzzleOrigin = new THREE.Vector3(v.x, vy + 1.35, v.z);
  const targetPt = computeCrosshairTarget(ray, w.range + 30, v);
  const d = targetPt.sub(muzzleOrigin).normalize();
  if (w.spread > 0) {
    d.x += (Math.random() - 0.5) * w.spread * 1.4;
    d.z += (Math.random() - 0.5) * w.spread * 1.4;
    d.normalize();
  }
  const muzzle = muzzleOrigin.addScaledVector(d, 1.3);
  ctx.onPanicPedestrians?.(muzzle.x, muzzle.z, 28, 4.5);
  ctx.onShotFired?.(v.x, v.z);
  ctx.onShoot?.(muzzle, d, w.dmg, w.range);
}

/**
 * 玩家受伤
 * @param p      玩家
 * @param amount 伤害量
 * @param ctx    战斗上下文（audio / onDeath / hitX / hitZ）
 * @param src    伤害来源：'bullet' | 'blast' | 'crash' | 'melee' …（爆炸与撞车不吃无敌帧）
 */
export function damagePlayer(p, amount, ctx, src) {
  if (!p.alive) return;
  /* 翻滚无敌帧：整个 0.42 秒里任何伤害都不结算（子弹、爆炸、撞车都一样） */
  if (p.roll) return;
  const ignoreCd = src === 'blast' || src === 'crash';
  if (!ignoreCd && p.hurtCooldown > 0) return;
  p.hurtCooldown = 0.06;

  /* 护甲全额吃伤害，穿甲后才掉血 */
  if (p.armor > 0) {
    const absorbed = Math.min(p.armor, amount);
    p.armor -= absorbed;
    amount -= absorbed;
  }
  p.health -= amount;

  /* 回复的刹车与「谁打我」记录（AI 反击用） */
  p.lastDamageAt = G.time;
  p.lastHit = { x: ctx?.hitX ?? p.x, z: ctx?.hitZ ?? p.z, at: G.time };

  G.bloodBurst?.(p.x, (p.y ?? 0) + 1.15, p.z, 4);
  if (ctx?.audio) ctx.audio.sfx('hurt');
  if (p.health <= 0) {
    p.health = 0;
    p.alive = false;
    cancelVehicleTransfer(p);
    ctx?.onDeath?.();
  }
}

/** 复活 / 医院重生 */
export function revivePlayer(p, x, z) {
  releaseDriver(p, 0.6);
  p.ads = false;
  p.recoil = 0;
  p.punchTimer = 0;
  p.aimHoldTimer = 0;
  p.hurtCooldown = 0;
  p.roll = null;
  p.rollCd = 0;
  p.rollVisual = 0;
  p.obj.visible = true;
  p.health = 100;
  p.armor = 0;
  p.alive = true;
  placePlayer(p, x, z);
}
