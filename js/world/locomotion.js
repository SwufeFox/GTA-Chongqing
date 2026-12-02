import { Matrix4, Quaternion, Vector3 } from '../../vendor/three.module.js';
import { angleDiff, clamp, damp, lerp } from '../core.js';

export const HIP_HEIGHT = 0.90;
export const THIGH_LENGTH = 0.40;
export const SHIN_LENGTH = 0.36;
const SOLE_DEPTH = 0.142;
const MAX_REACH = THIGH_LENGTH + SHIN_LENGTH - 0.004;
const AXIS_X = new Vector3(1, 0, 0);
const AXIS_Y = new Vector3(0, 1, 0);
const thighY = new Vector3();
const thighX = new Vector3();
const thighZ = new Vector3();
const basis = new Matrix4();
const footTilt = new Quaternion();
const footPitch = new Quaternion();

export function createFootGait() {
  const foot = () => ({
    planted: false, ready: false, x: 0, z: 0, startX: 0, startZ: 0, angle: 0,
    groundY: 0, recovering: 0, localX: 0, localZ: 0, ankleY: 0, tilt: 0, lastSupport: false,
  });
  return { feet: [foot(), foot()], phase: 0, blend: 0, run: 0, rootOffset: 0, dirX: 0, dirZ: 1 };
}

export function releaseFootContacts(gait) {
  for (const foot of gait.feet) {
    foot.planted = false;
    foot.ready = false;
    foot.recovering = 0;
  }
}

// Solve in the plane containing the target and a forward joint bend.
export function poseTwoLink(joint, middle, dx, dy, dz, upperLength, lowerLength) {
  const length = Math.hypot(dx, dy, dz);
  dx /= length; dy /= length; dz /= length;
  const reach = clamp(length, Math.abs(upperLength - lowerLength) + 0.004, upperLength + lowerLength - 0.004);
  const along = clamp((upperLength ** 2 + reach ** 2 - lowerLength ** 2) / (2 * upperLength * reach), -1, 1);
  const bend = Math.sqrt(1 - along * along) / Math.hypot(dx, dy);
  thighY.set(-dx * (along - bend * dz), -dy * (along - bend * dz), -(dz * along + (1 - dz * dz) * bend));
  thighX.set(-dy, dx, 0).normalize();
  thighZ.crossVectors(thighX, thighY);
  joint.quaternion.setFromRotationMatrix(basis.makeBasis(thighX, thighY, thighZ));
  middle.rotation.x = Math.acos(clamp((reach ** 2 - upperLength ** 2 - lowerLength ** 2) / (2 * upperLength * lowerLength), -1, 1));
}

function poseLeg(hip, foot, rootY) {
  const { knee, ankle } = hip.userData;
  poseTwoLink(hip, knee, foot.localX - hip.position.x,
    Math.min(-0.055, foot.ankleY - rootY - HIP_HEIGHT), foot.localZ, THIGH_LENGTH, SHIN_LENGTH);
  footTilt.setFromAxisAngle(AXIS_Y, foot.yaw).multiply(footPitch.setFromAxisAngle(AXIS_X, foot.tilt));
  ankle.quaternion.multiplyQuaternions(hip.quaternion, knee.quaternion).invert().multiply(footTilt);
}

function sampleSole(foot, sampleSurface, level) {
  const sin = Math.sin(foot.angle), cos = Math.cos(foot.angle);
  const toe = sampleSurface(foot.x + sin * 0.18, foot.z + cos * 0.18, level);
  const heel = sampleSurface(foot.x - sin * 0.10, foot.z - cos * 0.10, level);
  foot.tilt = -clamp(Math.atan2(toe - heel, 0.28), -0.48, 0.48);
  foot.groundY = lerp(heel, toe, 0.10 / 0.28) + SOLE_DEPTH / Math.cos(foot.tilt);
}

export function poseTransferFoot(player, index, x, y, z, angle, tilt) {
  const foot = player.footGait.feet[index];
  const heading = player.obj.rotation.y;
  const sin = Math.sin(heading), cos = Math.cos(heading);
  const dx = x - player.obj.position.x, dz = z - player.obj.position.z;
  foot.localX = cos * dx - sin * dz;
  foot.localZ = sin * dx + cos * dz;
  foot.ankleY = y;
  foot.yaw = angleDiff(angle, heading);
  foot.tilt = tilt;
  poseLeg(player.legs[index], foot, player.obj.position.y + player.rig.position.y);
}

// Phase follows distance actually travelled. A stance foot keeps its world position
// while the next foot advances; on turns its lock releases before the leg overextends.
export function poseGroundedFeet(player, dx, dz, dt, sprint, crouch, sampleSurface, turn = 0) {
  const gait = player.footGait;
  const distance = Math.hypot(dx, dz);
  const move = distance > 0.0005;
  const speed = distance / dt;
  const pivot = Math.min(Math.abs(turn) * 0.29, dt * 2.1);
  const travelling = speed > 0.14 || pivot > 0.0008;
  gait.blend = damp(gait.blend, clamp(Math.max(speed, pivot / dt) / 1.8, 0, 1), 15, dt);
  gait.run = damp(gait.run, sprint ? clamp((speed - 3.7) / 3.2, 0, 1) : 0, 10, dt);
  if (move) {
    gait.dirX = dx / distance;
    gait.dirZ = dz / distance;
  }
  const step = lerp(0.91, 1.34, gait.run);
  const stance = lerp(0.56, 0.35, gait.run);
  gait.phase = (gait.phase + Math.max(Math.min(distance, dt * 10), pivot) / (2 * step)) % 1;
  const sin = Math.sin(player.angle), cos = Math.cos(player.angle);
  let rootY = player.y - crouch - gait.blend * (0.058 + gait.run * 0.045);
  rootY += travelling ? Math.sin(gait.phase * Math.PI * 4) * gait.blend * (0.018 + gait.run * 0.019) : 0;
  let footfall = false;

  for (let i = 0; i < 2; i++) {
    const foot = gait.feet[i];
    const hip = player.legs[i];
    const phase = (gait.phase + i * 0.5) % 1;
    const support = phase < stance;
    const swing = support ? 0 : (phase - stance) / (1 - stance);
    const neutralX = player.x + cos * hip.position.x * 1.2;
    const neutralZ = player.z - sin * hip.position.x * 1.2;
    const reach2 = foot.ready ? (foot.x - neutralX) ** 2 + (foot.z - neutralZ) ** 2 : 0;
    let lift = 0;
    if (!foot.ready) {
      foot.x = foot.startX = neutralX;
      foot.z = foot.startZ = neutralZ;
      foot.angle = player.angle;
      foot.planted = true;
      foot.lastSupport = support;
      foot.ready = true;
      sampleSole(foot, sampleSurface, player.y);
    }
    if (!travelling) {
      if (foot.recovering === 0 && (!foot.planted || reach2 > 0.30 ** 2 || Math.abs(angleDiff(foot.angle, player.angle)) > 0.85)) {
        foot.startX = foot.x; foot.startZ = foot.z;
        foot.recovering = dt;
        foot.planted = false;
      }
      if (foot.recovering > 0) {
        const k = Math.min(1, foot.recovering / 0.14);
        foot.x = lerp(foot.startX, neutralX, k);
        foot.z = lerp(foot.startZ, neutralZ, k);
        foot.angle = player.angle;
        lift = Math.sin(k * Math.PI) * 0.055;
        sampleSole(foot, sampleSurface, player.y);
        foot.recovering = k < 1 ? foot.recovering + dt : 0;
        foot.planted = k >= 1;
      }
    } else {
      foot.recovering = 0;
      if (support) {
        if (!foot.planted || reach2 > 0.63 ** 2 || Math.abs(angleDiff(foot.angle, player.angle)) > 0.95) {
          const travel = step * (stance - 2 * phase) * gait.blend;
          foot.x = neutralX + gait.dirX * travel;
          foot.z = neutralZ + gait.dirZ * travel;
          foot.angle = player.angle;
          foot.planted = true;
          sampleSole(foot, sampleSurface, player.y);
          footfall ||= !foot.lastSupport && speed > 0.8;
        }
      } else {
        if (foot.planted) {
          foot.startX = foot.x; foot.startZ = foot.z;
          foot.planted = false;
        }
        const k = swing * swing * (3 - 2 * swing);
        const travel = step * stance * gait.blend;
        foot.x = lerp(foot.startX, neutralX + gait.dirX * travel, k);
        foot.z = lerp(foot.startZ, neutralZ + gait.dirZ * travel, k);
        foot.angle = player.angle;
        lift = Math.sin(Math.PI * swing) * (0.13 + gait.run * 0.12) * gait.blend;
        sampleSole(foot, sampleSurface, player.y);
      }
      foot.lastSupport = support;
    }

    foot.ankleY = foot.groundY + lift;
    foot.yaw = angleDiff(foot.angle, player.angle);
    foot.localX = cos * (foot.x - player.x) - sin * (foot.z - player.z);
    foot.localZ = sin * (foot.x - player.x) + cos * (foot.z - player.z);
    const horizontal2 = (foot.localX - hip.position.x) ** 2 + foot.localZ ** 2;
    rootY = Math.min(rootY, foot.ankleY + Math.sqrt(Math.max(0, MAX_REACH ** 2 - horizontal2)) - HIP_HEIGHT);
  }

  // Drop promptly to reach the planted foot and recover smoothly as weight transfers.
  rootY = Math.max(rootY, player.y - 0.27);
  const offset = rootY - player.y;
  gait.rootOffset = Math.min(offset, damp(gait.rootOffset, offset, 16, dt));
  player.rig.position.y = gait.rootOffset;
  for (let i = 0; i < 2; i++) poseLeg(player.legs[i], gait.feet[i], player.y + gait.rootOffset);
  return footfall;
}
