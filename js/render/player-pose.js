import { Quaternion, Vector3 } from '../../vendor/three.module.js';
import { angleDiff, clamp, damp, lerp } from '../core.js';
import { HIP_HEIGHT, poseGroundedFeet, poseTransferFoot, poseTwoLink, releaseFootContacts } from '../world/locomotion.js';
import { buildWeapon } from './weapons-catalog.js';

const riderHeading = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI * 0.5);
const handTarget = new Vector3();
const handRest = new Quaternion();
const vehiclePoint = new Vector3();
const seatedLeg = new Quaternion();
const seatedRotation = new Quaternion();

function syncRoot(p) {
  p.obj.position.set(p.x, p.y, p.z);
  p.obj.rotation.set(0, p.angle, 0, 'YXZ');
}

export function resetPlayerPose(p) {
  syncRoot(p);
  releaseFootContacts(p.footGait);
  p.footGait.phase = 0;
  p.footGait.blend = 0;
  p.footGait.run = 0;
  p.footGait.rootOffset = 0;
  p.rig.position.set(0, 0, 0);
  p.rig.rotation.set(0, 0, 0);
  p.upper.rotation.set(0, 0, 0);
  for (const leg of p.legs) {
    leg.rotation.set(0, 0, 0);
    leg.userData.knee.rotation.x = 0;
    leg.userData.ankle.rotation.set(0, 0, 0);
  }
  for (const arm of p.arms) {
    arm.rotation.set(-0.10, 0, 0);
    arm.userData.elbow.rotation.x = 0.4;
  }
}

export function updatePlayerMuzzleFlash(p, dt) {
  if (p.muzzleFlash) {
    p.muzzleFlash.visible = p.muzzleFlashTimer > 0 && p.weapon !== 'fists';
    if (p.muzzleFlash.visible) p.muzzleFlash.rotation.z += dt * 45;
  }
}

export function setPlayerWeaponModel(p, name) {
  /* 枪挂点只有一个（gunSlot），具体型号的枪在它下面。
     槽位决定数值，型号决定外观 —— 这里只管整把枪的显隐。 */
  p.gun.visible = name !== 'fists';
  p.gun.scale.set(1, 1, 1);
}

/**
 * 换上具体型号的枪：手里那把是 120 款库里的一把真枪（M1911、AK-47…）。
 *
 * 型号没变（同一槽位同一位置）就不重建几何；换了才换网格。
 * 枪口火光的位置按型号的实际长度摆，否则短管的枪火光会飘到枪管前面。
 */
export function setPlayerWeaponSpec(p, spec) {
  if (!p.gunSlot) return;
  if (p.weaponSpecId === spec?.id) return;
  p.weaponSpecId = spec?.id ?? null;
  /* 先摘掉旧的：型号枪自己带材质与网格，留在场景里只会白占 draw call */
  for (const child of [...p.gunSlot.children]) {
    if (child === p.muzzleFlash) continue;
    p.gunSlot.remove(child);
  }
  if (!spec) return;
  const model = buildWeapon(spec, { lod: 0 });
  model.visible = true;
  p.gunSlot.add(model);
  p.weaponModel = model;
  if (p.muzzleFlash && spec.lengthM) {
    p.muzzleFlash.position.z = Math.max(0.12, spec.lengthM * 0.92);
  }
}

export function posePlayerInVehicle(p, sampleSurface) {
  releaseFootContacts(p.footGait);
  const v = p.inVehicle;
  if (v.type === 'moto') {
    p.obj.visible = true;
    p.gun.visible = false;
    const tuck = v.boosting ? 0.24 : clamp(Math.abs(v.speed) / 38, 0, 1) * 0.11;
    // 摩托车的座位跟随车身侧倾和悬挂，骑手的重心以胯部为支点。
    p.obj.position.set(-0.14 + tuck * 0.16, 0.34, 0);
    if (v.mesh) {
      p.obj.position.applyQuaternion(v.mesh.quaternion).add(v.mesh.position);
      p.obj.quaternion.copy(v.mesh.quaternion).multiply(riderHeading);
    } else {
      const c = Math.cos(v.angle), s = Math.sin(v.angle);
      p.obj.position.set(v.x + c * p.obj.position.x, (v.y ?? sampleSurface(v.x, v.z)) + 0.34, v.z + s * p.obj.position.x);
      p.obj.rotation.set(0, Math.PI * 0.5 - v.angle, 0, 'YXZ');
    }
    p.rig.position.set(0, 0, 0);
    p.rig.rotation.set(0, 0, 0);
    p.upper.rotation.set(0.40 + tuck, 0, 0);
    p.legs[0].rotation.set(-0.78, 0, -0.34);
    p.legs[1].rotation.set(-0.78, 0, 0.34);
    p.legs[0].userData.knee.rotation.x = 1.05;
    p.legs[1].userData.knee.rotation.x = 1.05;
    p.legs[0].userData.ankle.rotation.set(-0.22, 0, 0.22);
    p.legs[1].userData.ankle.rotation.set(-0.22, 0, -0.22);
    p.arms[0].rotation.set(-1.08 - tuck * 0.65, 0, 0.18);
    p.arms[1].rotation.set(-1.08 - tuck * 0.65, 0, -0.18);
    p.arms[0].userData.elbow.rotation.x = 0.45 + tuck * 0.7;
    p.arms[1].userData.elbow.rotation.x = 0.45 + tuck * 0.7;
  } else {
    p.obj.visible = false;
  }
}

function smooth(t) {
  const k = clamp(t, 0, 1);
  return k * k * (3 - 2 * k);
}

function pointOnVehicle(v, x, y, z) {
  vehiclePoint.set(x, y, z);
  if (v.mesh) vehiclePoint.applyQuaternion(v.mesh.quaternion);
  else vehiclePoint.set(x * Math.cos(v.angle) - z * Math.sin(v.angle), y,
    x * Math.sin(v.angle) + z * Math.cos(v.angle));
  vehiclePoint.x += v.x;
  vehiclePoint.y += v.y;
  vehiclePoint.z += v.z;
  return vehiclePoint;
}

export function posePlayerTransfer(p, t, seat, reach, sampleSurface) {
  releaseFootContacts(p.footGait);
  const v = t.vehicle;
  const seated = smooth(seat);
  const duck = Math.sin(Math.PI * seat);
  const forward = Math.PI * 0.5 - v.angle;
  const groundAngle = t.phase === 'latch' ? p.angle : t.groundAngle;
  const heading = groundAngle + angleDiff(forward, groundAngle) * smooth((seat - 0.15) / 0.75);
  const seatSide = t.bike ? 0 : -t.side * v.wid * 0.19;
  const seatPoint = pointOnVehicle(v, t.seatX, t.seatY, seatSide);
  p.obj.visible = true;
  p.gun.visible = false;
  p.obj.position.set(lerp(t.groundX, seatPoint.x, seated),
    lerp(t.groundY, seatPoint.y, seated) + duck * (t.bike ? 0.18 : -0.16),
    lerp(t.groundZ, seatPoint.z, seated));
  p.obj.rotation.set(0, heading, 0, 'YXZ');
  p.rig.position.set(0, -0.065 * reach * (1 - seated), 0);
  p.rig.rotation.set(0, 0, 0);
  p.upper.rotation.set(0.12 + (t.bike ? seated * 0.28 : seated * 0.35 + duck * 0.38) + reach * 0.22,
    -t.side * reach * 0.10, t.side * duck * 0.08);

  const sin = Math.sin(t.groundAngle), cos = Math.cos(t.groundAngle);
  const lead = t.bike === (t.side === 1) ? 0 : 1;
  const rider = t.bike ? smooth((seat - 0.77) / 0.23) : 0;
  for (let i = 0; i < 2; i++) {
    const hip = p.legs[i];
    const off = hip.position.x * 1.45;
    const stagger = i === lead ? 0.10 : -0.10;
    const x = t.groundX + cos * off + sin * stagger;
    const z = t.groundZ - sin * off + cos * stagger;
    const heel = sampleSurface(x - sin * 0.10, z - cos * 0.10, t.groundY);
    const toe = sampleSurface(x + sin * 0.18, z + cos * 0.18, t.groundY);
    const tilt = -clamp(Math.atan2(toe - heel, 0.28), -0.48, 0.48);
    const y = lerp(heel, toe, 0.10 / 0.28) + 0.142 / Math.cos(tilt);
    const k = i === lead ? smooth((seat - 0.08) / 0.59) : smooth((seat - 0.42) / 0.58);
    const step = Math.sin(k * Math.PI) * (t.bike && i === lead ? 0.57 : 0.26);
    const target = pointOnVehicle(v, t.seatX + (t.bike ? 0.18 : 0.36),
      t.bike ? 0.62 : t.seatY + 0.49, seatSide - hip.position.x * (t.bike ? 2.9 : 1));
    poseTransferFoot(p, i, lerp(x, target.x, k), lerp(y, target.y, k) + step, lerp(z, target.z, k),
      t.groundAngle + angleDiff(forward, t.groundAngle) * k, lerp(tilt, -0.22, k));
    if (rider > 0) {
      const side = i === 0 ? -1 : 1;
      seatedLeg.copy(hip.quaternion);
      seatedRotation.setFromEuler(hip.rotation.set(-0.78, 0, side * 0.34));
      hip.quaternion.copy(seatedLeg).slerp(seatedRotation, rider);
      hip.userData.knee.rotation.x = lerp(hip.userData.knee.rotation.x, 1.05, rider);
      const ankle = hip.userData.ankle.rotation;
      ankle.set(lerp(ankle.x, -0.22, rider), lerp(ankle.y, 0, rider), lerp(ankle.z, -side * 0.22, rider));
    }

    const arm = p.arms[i];
    arm.rotation.set(-0.12 - seated * (t.bike ? 0.96 : 0.58) - duck * 0.34, 0, i === 0 ? 0.18 : -0.18);
    arm.userData.elbow.rotation.x = 0.40 + seated * (t.bike ? 0.05 : 0.22);
  }

  if (rider > 0 && v.mesh) {
    seatedRotation.copy(v.mesh.quaternion).multiply(riderHeading);
    p.obj.quaternion.slerp(seatedRotation, rider);
  }
  if (reach > 0 && !t.bike) {
    const arm = p.arms[t.side === 1 ? 1 : 0];
    const elbow = arm.userData.elbow;
    const restElbow = elbow.rotation.x;
    handRest.copy(arm.quaternion);
    const swing = -t.side * 1.12 * t.open;
    const c = Math.cos(swing), s = Math.sin(swing);
    handTarget.copy(pointOnVehicle(v, t.hingeX + c * t.handleX + s * t.handleZ,
      t.handleY, t.hingeZ - s * t.handleX + c * t.handleZ));
    p.upper.worldToLocal(handTarget);
    poseTwoLink(arm, elbow, handTarget.x - arm.position.x, Math.min(-0.02, handTarget.y - arm.position.y),
      handTarget.z - arm.position.z, 0.28, 0.31);
    arm.quaternion.slerp(handRest, 1 - reach);
    elbow.rotation.x = lerp(restElbow, elbow.rotation.x, reach);
  }
}

function poseAirborneLeg(leg, thigh, shin, dt) {
  const { knee, ankle } = leg.userData;
  leg.rotation.set(damp(leg.rotation.x, thigh, 22, dt),
    damp(leg.rotation.y, 0, 22, dt), damp(leg.rotation.z, 0, 22, dt));
  knee.rotation.x = damp(knee.rotation.x, shin, 24, dt);
  ankle.rotation.set(damp(ankle.rotation.x, -0.22, 22, dt),
    damp(ankle.rotation.y, 0, 22, dt), damp(ankle.rotation.z, 0, 22, dt));
}

// 返回落脚事件，由调用方在射击前播放脚步声。
export function posePlayerOnFoot(p, dx, dz, dt, sprint, rolling, aimTarget, time, sampleSurface, turn = 0) {
  syncRoot(p);
  const aiming = aimTarget !== null;
  const feet = p.footGait;
  const { brake, impact, impactSide } = p.motion;
  let tuck = 0;
  let footfall = false;
  if (rolling) {
    releaseFootContacts(feet);
    const progress = p.rollVisual;
    const angle = progress * Math.PI * 2;
    tuck = Math.sin(progress * Math.PI);
    p.rig.rotation.x = angle;
    p.rig.position.set(0, HIP_HEIGHT * (1 - Math.cos(angle)) - tuck * 0.16, -HIP_HEIGHT * Math.sin(angle));
    poseAirborneLeg(p.legs[0], -1.10 * tuck, 1.65 * tuck, dt);
    poseAirborneLeg(p.legs[1], -1.30 * tuck, 1.80 * tuck, dt);
  } else {
    p.rig.rotation.set(0, 0, 0);
    p.rig.position.z = 0;
    if (p.grounded) {
      const landing = Math.sin((p.landSquash / 0.18) * Math.PI) * 0.13;
      footfall = poseGroundedFeet(p, dx, dz, dt, sprint, landing + (p.ads ? 0.04 : 0) +
        (aiming ? 0 : brake * 0.075 + impact * 0.12), sampleSurface, turn);
    } else {
      releaseFootContacts(feet);
      p.rig.position.y = damp(p.rig.position.y, 0.04, 18, dt);
      feet.rootOffset = p.rig.position.y;
      const rise = clamp(p.vy / 6.6, -1, 1);
      poseAirborneLeg(p.legs[0], -0.38 - rise * 0.18, 0.85, dt);
      poseAirborneLeg(p.legs[1], 0.28 - rise * 0.12, 0.42, dt);
    }
  }

  const gait = feet.blend;
  const sw = Math.cos(feet.phase * Math.PI * 2);
  const elbowL = p.arms[0].userData.elbow;
  const elbowR = p.arms[1].userData.elbow;
  const lean = !aiming && p.grounded && !rolling;
  const turnRate = clamp(turn / Math.max(dt, 0.008), -10, 10);
  const idleBreathe = (!aiming && p.grounded && gait < 0.05) ? Math.sin(time * 1.65) * 0.018 : 0;
  const recoilLean = aiming ? -(p.recoil || 0) * 0.085 : 0;
  const forwardLean = aiming ? (0.11 + recoilLean) : p.grounded ? (gait * (0.08 + feet.run * 0.19) - brake * 0.22 - impact * 0.30 + idleBreathe) : 0.10;
  p.upper.rotation.x = damp(p.upper.rotation.x, rolling ? tuck * 0.98 : forwardLean, 20, dt);
  p.upper.rotation.y = damp(p.upper.rotation.y, lean ? sw * gait * 0.17 - turnRate * 0.028 : 0, 15, dt);
  p.upper.rotation.z = damp(p.upper.rotation.z, lean ? sw * gait * 0.038 - turnRate * feet.run * 0.014 + impact * impactSide * 0.18 : 0, 15, dt);

  let armLX = 0, armRX = 0, armLZ = 0.08, armRZ = -0.08, elbowLX = 0.22, elbowRX = 0.22;
  if (rolling) {
    armLX = -1.4 * tuck; armRX = -1.2 * tuck;
    elbowLX = 1.1 * tuck; elbowRX = 1.2 * tuck;
  } else if (aiming) {
    const kick = p.recoil * 0.24;
    const pitch = clamp(Math.atan2(aimTarget.y - p.y - 1.38, Math.hypot(aimTarget.x - p.x, aimTarget.z - p.z)), -0.38, 0.38);
    armRX = -1.50 - kick - pitch;
    armRZ = 0.10;
    elbowRX = 0.12;
    armLX = -1.15 - kick * 0.4 - pitch * 0.8;
    armLZ = -0.48;
    elbowLX = 0.75;
  } else if (p.punchTimer > 0) {
    const k = Math.sin((p.punchTimer / 0.24) * Math.PI);
    const leftPunch = !!p.punchArm;
    if (leftPunch) {
      armLX = -1.78 * k; armLZ = -0.18 * k; elbowLX = -0.35 * k; armRX = 0.35 * k;
    } else {
      armRX = -1.78 * k; armRZ = 0.18 * k; elbowRX = -0.35 * k; armLX = 0.35 * k;
    }
  } else if (p.weapon !== 'fists') {
    // 持枪跑动/待机戒备姿：右臂前端端枪，不穿插大腿
    armRX = -0.48 + sw * 0.12 * gait;
    armRZ = -0.04;
    elbowRX = 0.88;
    armLX = sw * 0.45 * gait;
    elbowLX = 0.28 + Math.max(0, sw) * 0.35 * gait;
  } else if (!p.grounded) {
    armLX = -0.46; armRX = 0.21;
    elbowLX = 0.75; elbowRX = 0.60;
  } else if (gait > 0.05) {
    armLX = sw * 0.55 * gait;
    armRX = -sw * 0.55 * gait;
    elbowLX = 0.22 + Math.max(0, sw) * 0.45 * gait;
    elbowRX = 0.22 + Math.max(0, -sw) * 0.45 * gait;
  } else {
    /* 站姿：手肘微屈、双臂略向前，避免两根直棍挂在身侧 */
    const breathe = Math.sin(time * 1.6) * 0.025;
    armLX = -0.07 + breathe;
    armRX = -0.11 - breathe;
    elbowLX = 0.42;
    elbowRX = 0.40;
  }
  if (lean) {
    const brace = brake * 0.22 + impact * 0.42;
    armLX -= brace;
    armRX -= brace;
  }

  p.arms[0].rotation.x = damp(p.arms[0].rotation.x, armLX, 18, dt);
  p.arms[0].rotation.y = damp(p.arms[0].rotation.y, 0, 18, dt);
  p.arms[1].rotation.y = damp(p.arms[1].rotation.y, 0, 18, dt);
  p.arms[1].rotation.x = damp(p.arms[1].rotation.x, armRX, 18, dt);
  p.arms[0].rotation.z = damp(p.arms[0].rotation.z, armLZ, 16, dt);
  p.arms[1].rotation.z = damp(p.arms[1].rotation.z, armRZ, 16, dt);
  elbowL.rotation.x = damp(elbowL.rotation.x, elbowLX, 18, dt);
  elbowR.rotation.x = damp(elbowR.rotation.x, elbowRX, 18, dt);

  p.gun.visible = p.weapon !== 'fists';
  return footfall;
}
