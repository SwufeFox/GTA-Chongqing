/* ============================================================
   checkpoint.js — 任务检查点
   ============================================================
   失败时给玩家三条路：从检查点重试 / 重开本单 / 放弃回街头。
   检查点在「进入下一个目标」和「开始一个目标」时抓取，
   存的是最小可重放状态：进度、护甲、弹药、位置、车辆类型。

   restoreCheckpoint 会重放一遍目标初始化，所以恢复后
   光柱 / 雷达导航点 / 敌人都是全新生成的，不会留下半死状态。
   ============================================================ */

import { G } from '../state.js';
import { placePlayer } from '../player.js';
import { createVehicle } from '../vehicles.js';
import { boardVehicle } from '../street.js';
import { clearWanted } from '../wanted.js';
import { clearPursuit } from '../police.js';
import { saveGame } from '../save.js';
import { beginObjective, clearObjective, snapToRoad } from '../jobs.js';

/** 抓取检查点：写进 G.mission.checkpoint 并落盘 */
export function captureCheckpoint(step) {
  const m = G.mission;
  const p = G.player;
  if (!m || !p) return null;
  // 已经跑到目标数组外面（完成章）→ 不再覆盖上一个有效检查点
  const objectives = m.chapter?.objectives;
  if (objectives && (step < 0 || step >= objectives.length)) return null;

  const spot = snapToRoad(p.x, p.z);
  const cp = {
    step,
    /* 检查点是「这个目标重新开始」：满血重来，不再带着上一轮的血量 */
    hp: 100,
    armor: p.armor ?? 0,
    ammo: { ...G.ammo },
    x: spot.x,
    z: spot.z,
    veh: p.inVehicle ? (p.inVehicle.type ?? null) : null,
    chapter: G.chapterIndex,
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

  clearObjective();
  clearWanted();
  clearPursuit();

  // 招式复位：先把玩家从车上摘下来，再按检查点决定要不要重新上车
  p.inVehicle = null;
  G.inVehicle = null;
  p.entering = null;
  p.vx = p.vz = p.vy = 0;
  p.obj.visible = true;

  p.armor = cp.armor ?? 0;
  if (cp.ammo) G.ammo = { ...G.ammo, ...cp.ammo };

  placePlayer(p, cp.x, cp.z);
  p.health = cp.hp ?? 100;

  if (cp.veh) {
    const v = createVehicle(cp.veh, cp.x, cp.z, p.angle ?? 0, { driver: null, speed: 0 });
    v.parked = false;
    G.vehicles.push(v);
    boardVehicle(p, v);
  }

  m.step = cp.step;
  m.done = false;
  m.timer = 0;
  G.currentObjective = beginObjective(m.chapter.objectives[cp.step]);
  if (G.currentObjective) G.currentObjective.label = m.chapter.objectives[cp.step].label;
  G.mode = 'play';
  document.getElementById('result')?.classList.add('hidden');
  return true;
}

/** 丢掉检查点（完成整单 / 放弃时调用） */
export function clearCheckpoint() {
  if (G.mission) G.mission.checkpoint = null;
}
