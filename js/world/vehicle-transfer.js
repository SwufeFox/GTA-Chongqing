import { angleDiff, clamp, dampAngle, lerp } from '../core.js';
import { circleVsOBB } from '../physics.js';
import { G, circleVsBox, isDrivableAt, surfaceHeightAt } from '../state.js';
import { posePlayerInVehicle, posePlayerOnFoot, posePlayerTransfer, resetPlayerPose } from '../render/player-pose.js';
import { cancelVehicleTransfer, releaseDriver } from './driver.js';

const APPROACH_LIMIT = 4.6;
const JUMP_OUT_SPEED = 9;
const LATCH_TIME = 0.16;
const OPEN_TIME = 0.24;
const SEAT_TIME = 0.46;
const CLOSE_TIME = 0.24;
const MOUNT_TIME = 0.58;

export function canStepOnSurface(x, z, nextX, nextZ, here) {
  if (!isDrivableAt(nextX, nextZ)) return false;
  const dx = nextX - x, dz = nextZ - z;
  const distance = Math.hypot(dx, dz);
  if (distance < 1e-6) return true;
  // A short, fixed slope probe lets a walking player clear a curb at any frame speed.
  const probe = Math.max(distance, 0.5);
  const nextY = surfaceHeightAt(nextX, nextZ, here);
  const ahead = probe === distance ? nextY :
    surfaceHeightAt(x + dx * probe / distance, z + dz * probe / distance, here);
  return ahead - here <= 1.19 * probe && nextY - here >= -0.35 - 1.19 * probe;
}

function clearOfObstacles(x, z, y, radius, ignoredVehicle) {
  const boxes = G.colliders?.query(x, z, radius);
  if (boxes) {
    for (const box of boxes) {
      if (box.rail && (y >= box.h || y + 1.65 <= box.baseY)) continue;
      if (circleVsBox(x, z, radius, box)?.depth > 0.002) return false;
    }
  }
  for (const v of G.vehicles) {
    if (!v || v === ignoredVehicle || v.expired || Math.abs(v.y - y) > 1.8) continue;
    const reach = v.len * 0.5 + v.wid * 0.5 + radius;
    if (Math.abs(v.x - x) > reach || Math.abs(v.z - z) > reach) continue;
    if (circleVsOBB(x, z, radius, v.x, v.z, v.len * 0.5, v.wid * 0.5, v.angle)?.depth > 0.002) return false;
  }
  return true;
}

function clearGround(x, z, y, radius, ignoredVehicle) {
  return isDrivableAt(x, z) && clearOfObstacles(x, z, y, radius, ignoredVehicle);
}

function clearPath(x, z, toX, toZ, radius, level) {
  const steps = Math.max(1, Math.ceil(Math.hypot(toX - x, toZ - z) / 0.28));
  let lastX = x, lastZ = z, lastY = surfaceHeightAt(x, z, level);
  for (let i = 1; i <= steps; i++) {
    const nextX = lerp(x, toX, i / steps), nextZ = lerp(z, toZ, i / steps);
    const nextY = surfaceHeightAt(nextX, nextZ, lastY);
    if (!canStepOnSurface(lastX, lastZ, nextX, nextZ, lastY) ||
        !clearOfObstacles(nextX, nextZ, nextY, radius, null)) return undefined;
    lastX = nextX; lastZ = nextZ; lastY = nextY;
  }
  return lastY;
}

function smooth(t) {
  const k = clamp(t, 0, 1);
  return k * k * (3 - 2 * k);
}

function createTransfer(v, side, radius) {
  const bike = v.type === 'moto';
  const tall = v.type === 'truck' || v.type === 'van' || v.type === 'ambulance';
  const door = v.mesh?.userData.vparts?.doors?.[side === 1 ? 0 : 1];
  const hingeX = door?.position.x ?? v.len * (tall ? 0.32 : 0.15);
  const hingeZ = door?.position.z ?? -side * v.wid * 0.49;
  const handle = door?.userData.handle;
  const handleX = handle?.x ?? -v.len * (tall ? 0.17 : 0.19);
  const handleZ = handle?.z ?? 0;
  const handleY = handle ? door.position.y + handle.y : tall ? 0.94 : 0.80;
  const seatX = bike ? -0.14 : hingeX + handleX * 0.66;
  const seatY = bike ? 0.34 : tall ? 0.03 : ({ sports: -0.65, muscle: -0.49, suv: -0.17 }[v.type] ?? -0.40);
  const stepX = bike ? seatX - 0.12 : hingeX + handleX - 0.20;
  const stepZ = -side * (v.wid * 0.5 + radius + (bike ? 0.17 : 0.23));
  return {
    vehicle: v, bike, side, hingeX, hingeZ, handleX, handleY, handleZ,
    seatX, seatY, stepX, stepZ, groundX: 0, groundY: 0, groundZ: 0, groundAngle: 0,
    open: 0, phase: 'approach', time: 0, elapsed: 0,
    path: null, waypoint: 0, approachSpeed: 0,
  };
}

function locateGround(t) {
  const v = t.vehicle;
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  t.groundX = v.x + c * t.stepX - s * t.stepZ;
  t.groundZ = v.z + s * t.stepX + c * t.stepZ;
  t.groundY = surfaceHeightAt(t.groundX, t.groundZ, v.y);
  const forward = Math.PI * 0.5 - v.angle;
  t.groundAngle = t.bike ? forward - t.side * 0.46 :
    forward + Math.atan2(-(t.hingeZ + t.handleZ - t.stepZ), t.hingeX + t.handleX - t.stepX);
}

function clearDoor(t, radius) {
  const v = t.vehicle;
  if (!clearGround(t.groundX, t.groundZ, t.groundY, radius, v) || Math.abs(t.groundY - v.y) > 0.85) return false;
  if (t.bike) return true;
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  const sillZ = -t.side * v.wid * 0.5;
  for (const fraction of [0, 0.5]) {
    const z = lerp(sillZ, t.stepZ, fraction);
    if (!clearOfObstacles(v.x + c * t.stepX - s * z, v.z + s * t.stepX + c * z, v.y, radius, v)) return false;
  }
  // Sample the door's outer edge along its arc, plus the middle of the open panel.
  for (let i = 1; i <= 4; i++) {
    const a = -t.side * 1.12 * i / 4;
    const ca = Math.cos(a), sa = Math.sin(a);
    const dx = ca * t.handleX + sa * t.handleZ, dz = -sa * t.handleX + ca * t.handleZ;
    const x = t.hingeX + dx, z = t.hingeZ + dz;
    if (!clearOfObstacles(v.x + c * x - s * z, v.z + s * x + c * z, v.y, 0.21, v)) return false;
    if (i === 4) {
      const mx = t.hingeX + dx * 0.5, mz = t.hingeZ + dz * 0.5;
      if (!clearOfObstacles(v.x + c * mx - s * mz, v.z + s * mx + c * mz, v.y, 0.21, v)) return false;
    }
  }
  return true;
}

function checkRoute(player, v, path, limit) {
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  let x = player.x, z = player.z, distance = 0;
  let y = player.y;
  for (const point of path) {
    const nextX = v.x + c * point.x - s * point.z;
    const nextZ = v.z + s * point.x + c * point.z;
    distance += Math.hypot(nextX - x, nextZ - z);
    if (distance >= limit) return Infinity;
    y = clearPath(x, z, nextX, nextZ, player.radius, y);
    if (y === undefined) return Infinity;
    x = nextX; z = nextZ;
  }
  return distance;
}

export function beginVehicleEntry(player, v) {
  if (!player?.alive || !player.grounded || player.inVehicle || player.entering || player.roll ||
      !v || v.destroyed || v.onFire || v.expired || v.driver === 'player' || Math.abs(v.speed) > 6.5 ||
      Math.abs(player.y - v.y) > 1.65 || Math.hypot(player.x - v.x, player.z - v.z) > APPROACH_LIMIT) return false;

  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  const localZ = -(player.x - v.x) * s + (player.z - v.z) * c;
  const near = localZ <= 0 ? 1 : -1;
  let bestDistance = v.len + 6;
  for (const side of [near, -near]) {
    const t = createTransfer(v, side, player.radius);
    locateGround(t);
    if (!clearDoor(t, player.radius)) continue;
    const goal = { x: t.stepX, z: t.stepZ };
    const routes = [[goal]];
    for (const end of [1, -1]) {
      const x = end * (v.len * 0.5 + player.radius + 0.22);
      const corner = { x, z: t.stepZ };
      routes.push([corner, goal]);
      if (side !== near) routes.push([{ x, z: -t.stepZ }, corner, goal]);
    }
    for (const route of routes) {
      const distance = checkRoute(player, v, route, bestDistance);
      if (distance >= bestDistance) continue;
      bestDistance = distance;
      t.path = route;
      player.entering = t;
    }
  }
  if (!player.entering) return false;
  player.ads = false;
  player.aimHoldTimer = 0;
  player.jumpBuffer = 0;
  player.motion.brake = 0;
  player.motion.impact = 0;
  return true;
}

function chooseExit(player, v, preferredSide, fast) {
  for (const side of [preferredSide, -preferredSide]) {
    const t = createTransfer(v, side, player.radius);
    locateGround(t);
    if (fast ? clearGround(t.groundX, t.groundZ, t.groundY, player.radius, v) : clearDoor(t, player.radius)) return t;
  }
  if (fast) {
    const t = createTransfer(v, preferredSide, player.radius);
    t.stepX = -(v.len * 0.5 + player.radius + 0.70);
    t.stepZ = 0;
    locateGround(t);
    if (clearGround(t.groundX, t.groundZ, t.groundY, player.radius, v)) return t;
  }
  return null;
}

export function beginVehicleExit(player) {
  const v = player?.inVehicle;
  if (!player?.alive || !v || v.destroyed || player.exiting) return false;
  const fast = Math.abs(v.speed) > JUMP_OUT_SPEED;
  const side = v.lastDoorSide || 1;
  const t = chooseExit(player, v, side, fast);
  if (!t) return false;
  t.phase = fast ? 'jump' : 'brake';
  t.jumpSpeed = v.speed;
  player.exiting = t;
  player.ads = false;
  player.aimHoldTimer = 0;
  return true;
}

function setPhase(t, phase) {
  t.phase = phase;
  t.time = 0;
}

function moveToDoor(player, t, dt) {
  const v = t.vehicle;
  const point = t.path[t.waypoint];
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  const goalX = v.x + c * point.x - s * point.z;
  const goalZ = v.z + s * point.x + c * point.z;
  const oldX = player.x, oldZ = player.z;
  const dx = goalX - oldX, dz = goalZ - oldZ;
  const distance = Math.hypot(dx, dz);
  const atDoor = t.waypoint === t.path.length - 1;
  t.approachSpeed = Math.min(4.9, t.approachSpeed + 19 * dt, Math.sqrt(2 * 18 * distance));
  const travel = t.approachSpeed * dt;
  const scale = distance > travel ? travel / distance : 1;
  const nextX = oldX + dx * scale, nextZ = oldZ + dz * scale;
  const nextY = clearPath(oldX, oldZ, nextX, nextZ, player.radius, player.y);
  if (nextY === undefined) return false;
  player.x = nextX; player.z = nextZ; player.y = nextY;
  player.vx = (nextX - oldX) / dt; player.vz = (nextZ - oldZ) / dt;
  player.speed = t.approachSpeed;
  player.angle = dampAngle(player.angle, atDoor && distance < 0.35 ? t.groundAngle : Math.atan2(dx, dz), 16, dt);
  player.aimAngle = player.angle;
  const footfall = posePlayerOnFoot(player, nextX - oldX, nextZ - oldZ, dt, false, false, null, G.time, surfaceHeightAt);
  player.gun.visible = false;
  if (footfall) t.footfall = true;
  if (distance <= travel + 0.02) {
    if (!atDoor) t.waypoint++;
    else if (Math.abs(v.speed) < 1.8 && clearDoor(t, player.radius)) {
      player.vx = 0; player.vz = 0; player.speed = 0;
      t.startAngle = player.angle;
      setPhase(t, t.bike ? 'seat' : 'latch');
    }
  }
  return true;
}

function doorPose(player, t, seat, reach, open) {
  t.open = open;
  if (!t.bike) {
    t.vehicle.doorSide = t.side;
    t.vehicle.doorOpen = open;
  }
  posePlayerTransfer(player, t, seat, reach, surfaceHeightAt);
}

function finishEntry(player, t, ctx) {
  const v = t.vehicle;
  cancelVehicleTransfer(player);
  ctx?.onEnterVehicle?.(v);
  if (player.inVehicle !== v) return;
  v.lastDoorSide = t.side;
  posePlayerInVehicle(player, surfaceHeightAt);
}

function finishExit(player, t, ctx, fast) {
  const v = t.vehicle;
  releaseDriver(player, 0.25);
  player.x = t.groundX; player.y = t.groundY; player.z = t.groundZ;
  player.angle = player.aimAngle = fast ? Math.atan2(player.x - v.x, player.z - v.z) : t.groundAngle;
  player.vx = fast ? Math.cos(v.angle) * t.jumpSpeed * 0.55 : 0;
  player.vz = fast ? Math.sin(v.angle) * t.jumpSpeed * 0.55 : 0;
  player.vy = fast ? 2.2 : 0;
  player.grounded = !fast;
  player.coyoteTimer = 0;
  player.jumpBuffer = 0;
  player.speed = Math.hypot(player.vx, player.vz);
  if (fast) {
    G.camShake = Math.max(G.camShake || 0, 0.35);
    resetPlayerPose(player);
    posePlayerOnFoot(player, 0, 0, 1 / 60, false, false, null, G.time, surfaceHeightAt);
  }
  ctx?.onExitVehicle?.(v);
}

function updateEntry(player, t, dt, ctx) {
  const v = t.vehicle;
  if (v.destroyed || v.onFire || v.expired || v.driver === 'player' ||
      Math.hypot(player.x - v.x, player.z - v.z) > APPROACH_LIMIT + 1.5 || t.elapsed > 3.6) return false;
  if (t.phase === 'approach') {
    if (!moveToDoor(player, t, dt)) return false;
    if (t.footfall) {
      ctx?.audio?.sfx('footstep', { volume: clamp(player.speed / 8, 0.2, 1) });
      t.footfall = false;
    }
    return true;
  }
  if (Math.hypot(player.x - t.groundX, player.z - t.groundZ) > 0.48 ||
      !clearGround(t.groundX, t.groundZ, t.groundY, player.radius, v)) return false;
  if (t.phase === 'latch') {
    const progress = smooth(t.time / LATCH_TIME);
    player.angle = player.aimAngle = t.startAngle + angleDiff(t.groundAngle, t.startAngle) * progress;
    doorPose(player, t, 0, progress, 0);
    if (t.time >= LATCH_TIME) {
      if (!clearDoor(t, player.radius)) return false;
      ctx?.audio?.sfx('doorOpen');
      setPhase(t, 'open');
    }
  } else if (t.phase === 'open') {
    const progress = smooth(t.time / OPEN_TIME);
    doorPose(player, t, 0, 1 - 0.6 * smooth((progress - 0.65) / 0.35), progress);
    if (t.time >= OPEN_TIME) setPhase(t, 'seat');
  } else if (t.phase === 'seat') {
    const duration = t.bike ? MOUNT_TIME : SEAT_TIME;
    doorPose(player, t, clamp(t.time / duration, 0, 1), 0, 1);
    if (t.time >= duration) {
      if (t.bike) finishEntry(player, t, ctx);
      else setPhase(t, 'close');
    }
  } else {
    const progress = smooth(t.time / CLOSE_TIME);
    doorPose(player, t, 1, 0.70 * Math.sin(progress * Math.PI), 1 - progress);
    if (t.time >= CLOSE_TIME) {
      ctx?.audio?.sfx('doorClose');
      finishEntry(player, t, ctx);
    }
  }
  return true;
}

// Returns true when a transfer consumed the update, or 'jump' for jump-out injury.
export function updateVehicleTransfer(player, dt, ctx) {
  const t = player.entering || player.exiting;
  if (!t) return false;
  const v = t.vehicle;
  t.time += dt;
  t.elapsed += dt;
  locateGround(t);
  if (player.entering) {
    if (updateEntry(player, t, dt, ctx)) return true;
    cancelVehicleTransfer(player);
    return false;
  }
  if (t.phase === 'jump') {
    const choice = chooseExit(player, v, t.side, true);
    if (choice) {
      choice.jumpSpeed = t.jumpSpeed;
      finishExit(player, choice, ctx, true);
      return 'jump';
    }
    cancelVehicleTransfer(player);
    return false;
  }
  if (t.phase === 'brake') {
    if (Math.hypot(v.vx, v.vz) > 0.55 && t.time < 1.15) return false;
    const choice = chooseExit(player, v, t.side, false);
    if (!choice || Math.hypot(v.vx, v.vz) > 1.15) {
      cancelVehicleTransfer(player);
      return false;
    }
    player.exiting = choice;
    if (!choice.bike) ctx?.audio?.sfx('doorOpen');
    setPhase(choice, choice.bike ? 'seat' : 'open');
    return false;
  }
  if (Math.hypot(v.vx, v.vz) > 1.8 || !clearGround(t.groundX, t.groundZ, player.radius, v)) {
    cancelVehicleTransfer(player);
    return false;
  }
  if (t.phase === 'open') {
    const progress = smooth(t.time / OPEN_TIME);
    doorPose(player, t, 1, 0.45 * Math.sin(progress * Math.PI), progress);
    if (t.time >= OPEN_TIME) setPhase(t, 'seat');
  } else if (t.phase === 'seat') {
    const duration = t.bike ? MOUNT_TIME : SEAT_TIME;
    doorPose(player, t, 1 - clamp(t.time / duration, 0, 1), 0, 1);
    if (t.time >= duration) {
      if (t.bike) finishExit(player, t, ctx, false);
      else setPhase(t, 'close');
    }
  } else {
    const progress = smooth(t.time / CLOSE_TIME);
    doorPose(player, t, 0, Math.sin(progress * Math.PI), 1 - progress);
    if (t.time >= CLOSE_TIME) {
      ctx?.audio?.sfx('doorClose');
      finishExit(player, t, ctx, false);
    }
  }
  return true;
}
