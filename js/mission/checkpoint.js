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

import { G } from '../state.js';
import { AMMO_CEIL } from '../economy.js';
import { placePlayer } from '../player.js';
import { createVehicle, removeVehicle } from '../vehicles.js';
import { boardVehicle } from '../street.js';
import { clearWanted } from '../wanted.js';
import { clearPursuit } from '../police.js';
import { saveGame } from '../save.js';
import { beginObjective, clearObjective, stopActivity, snapToRoad } from '../jobs.js';

/** 上一次由检查点还原出来的车：重复 restore 时先收掉，避免复制车辆 */
let restoredVeh = null;

const num = (v, dflt = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
};
const clampNum = (v, lo, hi, dflt) => Math.min(hi, Math.max(lo, num(v, dflt)));

/** 只保留已知枪械的合法发数（存档 / 旧检查点都可能带脏值） */
function sanitizeAmmo(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(AMMO_CEIL)) {
    out[key] = Math.min(AMMO_CEIL[key], Math.max(0, Math.round(num(raw[key], 0))));
  }
  return out;
}

/** 把玩家从任意车上摘下来，别给旧车留下 driver==='player' */
function detachPlayerFromVehicle(p) {
  const v = p?.inVehicle;
  if (v) {
    v.driver = null;
    v.throttle = 0;
    v.steer = 0;
    v.handbrake = false;
    v.brake = 0.35;
  }
  if (p) {
    p.inVehicle = null;
    p.entering = null;
    p.obj.visible = true;
    p.ads = false;
  }
  G.inVehicle = null;
}

/** 收掉上一次检查点还原出来的那辆车（玩家开着也一起摘掉） */
function releaseRestoredVehicle() {
  const v = restoredVeh;
  restoredVeh = null;
  if (!v) return;
  if (G.player?.inVehicle === v) detachPlayerFromVehicle(G.player);
  if (G.vehicles.includes(v)) removeVehicle(v);
}

/** 抓取检查点：写进 G.mission.checkpoint 并落盘 */
export function captureCheckpoint(step) {
  const m = G.mission;
  const p = G.player;
  if (!m || !p) return null;
  const objectives = m.chapter?.objectives;
  if (!Array.isArray(objectives) || !objectives.length) return null;
  // 已经跑到目标数组外面（完成章）→ 不再覆盖上一个有效检查点
  const at = Math.round(num(step, -1));
  if (at < 0 || at >= objectives.length) return null;

  const spot = snapToRoad(p.x, p.z);
  const cp = {
    step: at,
    /* 检查点是「这个目标重新开始」：满血重来，不再带着上一轮的血量 */
    hp: 100,
    armor: clampNum(p.armor, 0, 100, 0),
    ammo: sanitizeAmmo(G.ammo),
    x: num(spot.x, p.x),
    z: num(spot.z, p.z),
    angle: num(p.angle, 0),
    veh: p.inVehicle && typeof p.inVehicle.type === 'string' ? p.inVehicle.type : null,
    chapter: num(m.chapter?.index, G.chapterIndex),
  };
  m.checkpoint = cp;
  saveGame();
  return cp;
}

/** 从检查点恢复：清掉残留目标 / 通缉，复位玩家，重放该目标 */
export function restoreCheckpoint() {
  const m = G.mission;
  const cp = m?.checkpoint;
  const p = G.player;
  if (!m || !cp || !p) return false;

  const objectives = m.chapter?.objectives;
  if (!Array.isArray(objectives) || !objectives.length) return false;
  // 检查点必须属于当前这一单；step 越界说明检查点已过期 → 让调用方退化成整单重开
  if (num(cp.chapter, -1) !== num(m.chapter?.index, G.chapterIndex)) return false;
  const step = Math.round(num(cp.step, -1));
  if (!Number.isFinite(step) || step < 0 || step >= objectives.length) return false;

  clearObjective();
  clearWanted();
  clearPursuit();
  if (G.activity) stopActivity();
  releaseRestoredVehicle();
  detachPlayerFromVehicle(p);

  const x = num(cp.x, p.x);
  const z = num(cp.z, p.z);
  const angle = num(cp.angle, p.angle ?? 0);

  p.armor = clampNum(cp.armor, 0, 100, 0);
  if (cp.ammo) G.ammo = { ...G.ammo, ...sanitizeAmmo(cp.ammo) };

  placePlayer(p, x, z);
  p.angle = angle;
  p.aimAngle = angle;
  p.health = clampNum(cp.hp, 1, 100, 100);
  p.alive = true;
  p.ads = false;
  p.roll = null;
  p.rollCd = 0;
  p.rollVisual = 0;
  p.recoil = 0;
  p.punchTimer = 0;
  p.aimHoldTimer = 0;
  p.hurtCooldown = 0;
  p.entering = null;
  p.obj.visible = true;

  if (cp.veh) {
    let v = null;
    try {
      v = createVehicle(cp.veh, x, z, angle, { driver: null, speed: 0 });
    } catch { v = null; }               // 未知车型 / 资源异常：退回步行，别让检查点炸掉
    if (v) {
      v.parked = false;
      G.vehicles.push(v);
      // silent：读档 / 重试不是抢车，不能触发报案、上星或「征用车辆」浮标
      if (boardVehicle(p, v, { silent: true })) restoredVeh = v;
      else { v.driver = null; v.brake = 0.35; }
    }
  }

  m.step = step;
  m.done = false;
  m.timer = 0;
  m.checkpoint = { ...cp, step };
  G.currentObjective = beginObjective(objectives[step]);
  if (G.currentObjective) G.currentObjective.label = objectives[step].label;

  G.mode = 'play';
  document.getElementById('result')?.classList.add('hidden');
  const hud = document.getElementById('hud');
  hud?.classList.remove('hidden');
  hud?.setAttribute('aria-hidden', 'false');
  return true;
}

/** 丢掉检查点（完成整单 / 放弃时调用） */
export function clearCheckpoint() {
  if (G.mission) G.mission.checkpoint = null;
  // 还原出来的车从此算普通载具，不再随下一次恢复被删除
  restoredVeh = null;
}
