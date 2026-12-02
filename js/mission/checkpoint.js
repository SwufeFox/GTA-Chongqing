/* ============================================================
   checkpoint.js — 任务检查点
   ============================================================
   失败时给玩家三条路：从检查点重试 / 重开本单 / 放弃回街头。
   检查点在「进入下一个目标」和「开始一个目标」时抓取，
   存的是最小可重放状态：进度、护甲、弹药、位置、朝向、车辆类型。

   restoreCheckpoint 会重放一遍目标初始化，所以恢复后
   光柱 / 雷达导航点 / 敌人都是全新生成的，不会留下半死状态。
   重复恢复是幂等的：上一次还原出来的车会先收掉，不会复制出第二辆。
   ============================================================ */

import { resetDriver } from '../world/driver.js';
const num = (v, dflt = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
};
const clampNum = (v, lo, hi, dflt) => Math.min(hi, Math.max(lo, num(v, dflt)));

/** 只保留已知枪械的合法发数（存档 / 旧检查点都可能带脏值） */
function sanitizeAmmo(raw, ammoLimits) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(ammoLimits)) {
    out[key] = Math.min(ammoLimits[key], Math.max(0, Math.round(num(raw[key], 0))));
  }
  return out;
}

export function createCheckpoints(game, {
  ammoLimits, snapToRoad, placePlayer, createVehicle, removeVehicle, boardVehicle,
  clearWanted, clearPursuit, beginObjective, clearObjective, stopActivity,
  getSearch, restoreSearch, legacyArrival,
}) {
  let restoredVehicle = null;

  function releaseRestoredVehicle() {
    const vehicle = restoredVehicle;
    restoredVehicle = null;
    if (!vehicle) return;
    if (game.player?.inVehicle === vehicle) resetDriver(game.player);
    if (game.vehicles.includes(vehicle)) removeVehicle(vehicle);
  }

  function capture(step) {
    const mission = game.mission;
    const player = game.player;
    if (!mission || !player) return null;
    const objectives = mission.chapter?.objectives;
    if (!Array.isArray(objectives) || !objectives.length) return null;
    const at = Math.round(num(step, -1));
    if (at < 0 || at >= objectives.length) return null;

    const vehicle = player.inVehicle;
    const spot = vehicle || (mission.chapter.site ? player : snapToRoad(player.x, player.z));
    const checkpoint = {
      step: at,
      hp: 100,
      armor: clampNum(player.armor, 0, 100, 0),
      ammo: sanitizeAmmo(game.ammo, ammoLimits),
      x: num(spot.x, player.x),
      z: num(spot.z, player.z),
      angle: num(vehicle?.angle, num(player.angle, 0)),
      veh: typeof vehicle?.type === 'string' ? vehicle.type : null,
      chapter: num(mission.chapter?.index, game.chapterIndex),
    };
    if ((spot === player || spot === vehicle) && Number.isFinite(spot.y)) checkpoint.y = spot.y;
    if (mission.chapter.checkpointLayout) {
      checkpoint.layout = mission.chapter.checkpointLayout;
      checkpoint.approach = mission.approach ?? null;
      checkpoint.witnessed = !!mission.witnessed;
      if (game.wanted > 0) checkpoint.search = getSearch?.();
    }
    mission.checkpoint = checkpoint;
    return checkpoint;
  }

  function restore() {
    const mission = game.mission;
    const cp = mission?.checkpoint;
    const player = game.player;
    if (!mission || !cp || !player) return false;
    const objectives = mission.chapter?.objectives;
    if (!Array.isArray(objectives) || !objectives.length) return false;
    if (num(cp.chapter, -1) !== num(mission.chapter?.index, game.chapterIndex)) return false;
    const step = Math.round(num(cp.step, -1));
    if (step < 0 || step >= objectives.length) return false;

    clearObjective();
    clearWanted();
    clearPursuit();
    if (game.activity) stopActivity();
    releaseRestoredVehicle();
    resetDriver(player);

    const layout = mission.chapter.checkpointLayout;
    const oldArrival = layout && cp.layout !== layout && step > 0 ? legacyArrival?.(mission.chapter.site) : null;
    const x = num(oldArrival?.x ?? cp.x, player.x);
    const z = num(oldArrival?.z ?? cp.z, player.z);
    const angle = num(cp.angle, player.angle ?? 0);
    player.armor = clampNum(cp.armor, 0, 100, 0);
    if (cp.ammo) game.ammo = { ...game.ammo, ...sanitizeAmmo(cp.ammo, ammoLimits) };
    player.angle = angle;
    placePlayer(player, x, z, oldArrival ? undefined : cp.y);
    player.health = clampNum(cp.hp, 1, 100, 100);
    player.alive = true;
    player.roll = null;
    player.rollCd = 0;
    player.rollVisual = 0;
    player.recoil = 0;
    player.punchTimer = 0;
    player.aimHoldTimer = 0;
    player.hurtCooldown = 0;

    if (cp.veh) {
      // Reloading a scene can seed the original parked vehicle again.
      let vehicle = game.vehicles.find((candidate) => !candidate.destroyed && !candidate.driver
        && candidate.type === cp.veh && Math.abs(candidate.y - player.y) < 1.3
        && (candidate.x - x) ** 2 + (candidate.z - z) ** 2 < 0.5 ** 2);
      if (!vehicle) {
        try {
          vehicle = createVehicle(cp.veh, x, z, angle, { y: player.y, driver: null, speed: 0, occupants: 0 });
        } catch { /* An unavailable vehicle leaves the player on foot. */ }
        if (vehicle) game.vehicles.push(vehicle);
      }
      if (vehicle) {
        vehicle.x = x;
        vehicle.y = player.y;
        vehicle.z = z;
        vehicle.angle = angle;
        vehicle.speed = 0;
        vehicle.vx = 0;
        vehicle.vz = 0;
        if (vehicle.mesh) {
          vehicle.mesh.position.set(x, player.y, z);
          vehicle.mesh.rotation.y = -angle;
        }
        if (boardVehicle(player, vehicle, { silent: true })) restoredVehicle = vehicle;
        else { vehicle.driver = null; vehicle.brake = 0.35; }
      }
    }

    mission.step = step;
    mission.done = false;
    mission.timer = 0;
    mission.approach = cp.approach ?? null;
    mission.witnessed = !!cp.witnessed;
    mission.checkpoint = { ...cp, x, z, step, ...(layout ? { layout } : {}) };
    if (cp.search) restoreSearch?.(cp.search);
    game.currentObjective = beginObjective(objectives[step]);
    if (game.currentObjective) game.currentObjective.label = objectives[step].label;
    game.mode = 'play';
    return true;
  }

  function clear() {
    if (game.mission) game.mission.checkpoint = null;
    // The restored vehicle now belongs to regular traffic cleanup.
    restoredVehicle = null;
  }

  return { capture, restore, clear };
}
