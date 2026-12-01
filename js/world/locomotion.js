import { Matrix4, Quaternion, Vector3 } from '../../vendor/three.module.js';
import { clamp, damp, lerp } from '../core.js';
import { surfaceHeightAt } from '../state.js';

export const HIP_HEIGHT = 0.90;
export const THIGH_LENGTH = 0.40;
export const SHIN_LENGTH = 0.36;
const SOLE_DEPTH = 0.142;
const MAX_REACH = THIGH_LENGTH + SHIN_LENGTH - 0.004;
const AXIS_X = new Vector3(1, 0, 0);
const thighY = new Vector3();
const thighX = new Vector3();
const thighZ = new Vector3();
const basis = new Matrix4();
const footTilt = new Quaternion();

export function createFootGait() {
  const foot = () => ({ planted: false, x: 0, z: 0, localX: 0, localZ: 0, ankleY: 0, tilt: 0 });
  return { feet: [foot(), foot()], phase: 0, blend: 0, run: 0, rootOffset: 0, dirX: 0, dirZ: 1 };
}

export function releaseFootContacts(gait) {
  for (const foot of gait.feet) foot.planted = false;
}

// Solve a two-link leg in the plane containing the ankle target and the forward knee bend.
function poseLeg(hip, foot, rootY) {
  let dx = foot.localX - hip.position.x;
  let dy = Math.min(-0.18, foot.ankleY - rootY - HIP_HEIGHT);
  let dz = foot.localZ;
  const length = Math.hypot(dx, dy, dz);
  dx /= length; dy /= length; dz /= length;
  const reach = Math.min(length, MAX_REACH);
  const along = clamp((THIGH_LENGTH ** 2 + reach ** 2 - SHIN_LENGTH ** 2) / (2 * THIGH_LENGTH * reach), -1, 1);
  const bend = Math.sqrt(1 - along * along) / Math.hypot(dx, dy);
  thighY.set(-dx * (along - bend * dz), -dy * (along - bend * dz), -(dz * along + (1 - dz * dz) * bend));
  thighX.set(-dy, dx, 0).normalize();
  thighZ.crossVectors(thighX, thighY);
  hip.quaternion.setFromRotationMatrix(basis.makeBasis(thighX, thighY, thighZ));

  const { knee, ankle } = hip.userData;
  knee.rotation.x = Math.acos(clamp((reach ** 2 - THIGH_LENGTH ** 2 - SHIN_LENGTH ** 2) / (2 * THIGH_LENGTH * SHIN_LENGTH), -1, 1));
  footTilt.setFromAxisAngle(AXIS_X, foot.tilt);
  ankle.quaternion.multiplyQuaternions(hip.quaternion, knee.quaternion).invert().multiply(footTilt);
}

// Phase follows distance actually travelled. A stance foot keeps its world position
// while the next foot advances; on turns its lock releases before the leg overextends.
export function poseGroundedFeet(player, dx, dz, dt, sprint, crouch) {
  const gait = player.footGait;
  const distance = Math.hypot(dx, dz);
  const move = distance > 0.0005;
  const speed = distance / dt;
  gait.blend = damp(gait.blend, clamp(speed / 1.8, 0, 1), 15, dt);
  gait.run = damp(gait.run, sprint ? clamp((speed - 3.7) / 3.2, 0, 1) : 0, 10, dt);
  if (move) {
    gait.dirX = dx / distance;
    gait.dirZ = dz / distance;
  }
  const step = lerp(1.03, 1.55, gait.run);
  const stance = lerp(0.44, 0.30, gait.run);
  gait.phase = (gait.phase + Math.min(distance, dt * 10) / (2 * step)) % 1;
  const sin = Math.sin(player.angle), cos = Math.cos(player.angle);
  let rootY = player.y - crouch - gait.blend * (0.07 + gait.run * 0.025);
  let footfall = false;

  for (let i = 0; i < 2; i++) {
    const foot = gait.feet[i];
    const hip = player.legs[i];
    const phase = (gait.phase + i * 0.5) % 1;
    const supporting = phase < stance;
    const swing = supporting ? 0 : (phase - stance) / (1 - stance);
    const travel = supporting ? step * (stance - 2 * phase) : -step * stance * Math.cos(Math.PI * swing);
    const neutralX = player.x + cos * hip.position.x;
    const neutralZ = player.z - sin * hip.position.x;
    let x = neutralX + gait.dirX * travel * gait.blend;
    let z = neutralZ + gait.dirZ * travel * gait.blend;
    if (supporting && move && gait.blend > 0.12) {
      if (!foot.planted || (foot.x - neutralX) ** 2 + (foot.z - neutralZ) ** 2 > 0.55 ** 2) {
        footfall ||= !foot.planted && gait.blend > 0.38;
        foot.x = x;
        foot.z = z;
        foot.planted = true;
      }
    } else if (!supporting || gait.blend < 0.12) {
      foot.planted = false;
    }
    if (foot.planted) {
      x = lerp(x, foot.x, gait.blend);
      z = lerp(z, foot.z, gait.blend);
    }

    const lift = Math.sin(Math.PI * swing) * (0.11 + gait.run * 0.13) * gait.blend;
    const toe = surfaceHeightAt(x + sin * 0.18, z + cos * 0.18);
    const heel = surfaceHeightAt(x - sin * 0.10, z - cos * 0.10);
    foot.tilt = -clamp(Math.atan2(toe - heel, 0.28), -0.48, 0.48);
    foot.ankleY = lerp(heel, toe, 0.10 / 0.28) + SOLE_DEPTH / Math.cos(foot.tilt) + lift;
    foot.localX = cos * (x - player.x) - sin * (z - player.z);
    foot.localZ = sin * (x - player.x) + cos * (z - player.z);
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
