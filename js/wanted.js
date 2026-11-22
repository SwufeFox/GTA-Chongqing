/* ============================================================
   wanted.js — 通缉系统（按 GTA III / Vice City 的实际机制实现）
   ============================================================
   参考 GTA III / Vice City：
     · 1★ 一辆巡逻车追捕、尝试拦停（不开枪）
     · 2★ 两~三辆、开枪、主动撞击；停下的警车放出徒步警员
     · 3★ 更多、更快的警车 + 路障
     · 4★ 更硬的增援（特警卡车 + 直升机火力）
     · 5★ 全市围堵

   通缉的两种上升途径：
     · 目击报案：reportCrime(kind, x, z) —— 现场有人/有车看得见你，或 opts.force
     · 内部强制升级：raiseStars(n, x, z) —— 剧情选择、任务脚本

   甩掉的方式（不是「等热度衰减」）：
     · 警察只掌握「最后已知位置」LKP，不会精确跟踪玩家
     · LKP 周围有一个搜索圈：没被看见时慢慢铺开，重新看见你时迅速收拢
     · 人不在圈内、又没人看见 → 连续 STAR_DECAY[wanted] 秒后降一星（一次一颗，不连锁）
   ============================================================ */

import { G, hasLineOfSight } from './state.js';
import * as World from './state.js';
import { clamp } from './core.js';

/** 3D 视线判定：state.js 的新实现优先，旧的两点（XZ）版兜底 */
const lineOfSight = World.lineOfSight
  ?? ((x0, y0, z0, x1, y1, z1) => hasLineOfSight(x0, z0, x1, z1));

/** 世界地面海拔 */
const heightAtWorld = World.surfaceHeightAt ?? World.heightAtWorld;

/** 每级通缉需要的热度下限（唯一的热度刻度） */
export const STAR_HEAT = [0, 25, 60, 110, 170, 240];

/** 每级通缉的搜索圈半径（米） */
export const SEARCH_R = [0, 60, 90, 120, 150, 180];

/** 每级通缉「被完全甩掉」所需的连续秒数 */
export const STAR_DECAY = [0, 20, 35, 50, 65, 80];

/** 搜索圈膨胀 / 收拢速度（米/秒） */
const R_GROW = 4;
const R_SHRINK = 40;
const R_MIN = 12;              // 搜索圈最小半径：贴脸时的范围

/* ============================================================
   各种罪行 → 基础星级
   ============================================================ */

const CRIME_STARS = {
  gunshot: 1,
  pedKill: 1,
  carSteal: 1,
  explosion: 1,
  trespass: 1,
  copHit: 2,
  guardKill: 2,
  copKill: 3,
  carDestroy: 1,
  missionForce: 1,
};

/* ============================================================
   最后已知位置（LKP）与搜索圈
   ============================================================ */

const VISION_CONE = 1.15;      // 追捕视线视锥半角（rad）≈ ±66°
const PROXIMITY = 22;          // 贴脸察觉半径：不用视线也能发现玩家
const FOOT_PROXIMITY = 16;     // 徒步警员的贴身察觉半径
const SEARCH_SUPPORT = 40;     // 搜索圈外还有这么多米内有警力 → 搜索仍然「有效」
const DISPATCH_GRACE = 4;      // 刚犯事时的「警方正在赶来」时间：这段时间搜索视为有效

/* 目击者判定：警车 70m / 徒步警员 45m / 路人 30m，±55° 视锥 */
const WITNESS_CAR_R = 70;
const WITNESS_COP_R = 45;
const WITNESS_CIV_R = 30;
const WITNESS_COS = Math.cos((55 * Math.PI) / 180);

/** 路人报案：延迟上报（GTA 里路人要跑到电话亭 / 报警） */
const CIV_REPORT_DELAY = 6;
const CIV_REPORT_MAX = 8;
const CIV_REPORT_R = 120;      // 报案生效时，玩家离案发地不超过这个距离才成立
const pending = [];            // [{ at, x, z, star }]

const lkp = { x: 0, z: 0 };    // 最后已知位置（警察以为玩家在这里）
let lkpValid = false;
let searchRadius = 0;          // 当前搜索半径（米）
let seenNow = false;           // 本帧是否有警察看见玩家
let unseenTime = 0;            // 连续没被看见的时间
let decayTimer = 0;            // 距离下一次降星的计时
let decayScale = 1;            // 调试：降星所需时间除以它
let dropFlash = 0;             // 降星闪烁（雷达 / HUD 用，1 → 0）
let nearestCopAtLkp = Infinity;// 搜索圈附近最近的警力距离
let dispatchGrace = 0;         // 警方正在赶来的剩余时间

/** 警察最后看见玩家的位置；没有有效位置时返回 null */
export function getLastKnownPos() {
  return lkpValid ? { x: lkp.x, z: lkp.z } : null;
}

/** 当前搜索半径（米）；没通缉时为 0（雷达据此决定不画圈） */
export function getSearchRadius() {
  return G.wanted > 0 ? searchRadius : 0;
}

/** 本帧是否有警察看得见玩家 */
export function isPlayerSeen() {
  return seenNow;
}

/** 落一个最后已知位置（main.js 的调试入口 / 内部报案用） */
export function setLkp(x, z, r) {
  lkp.x = x;
  lkp.z = z;
  lkpValid = true;
  searchRadius = Math.max(R_MIN, r ?? SEARCH_R[G.wanted] ?? R_MIN);
  decayTimer = 0;
}

/** 调试：把降星所需时间除以 k（k 越大掉得越快） */
export function setDecayScale(k) {
  decayScale = k > 0 ? k : 1;
}

/**
 * 玩家是否仍处于「被搜索」状态：被看见，或者人在搜索圈内且圈边还有警力。
 * 这是降星的唯一刹车——为 true 时计时冻结。
 */
export function isSearched() {
  if (G.wanted <= 0 || !lkpValid) return false;
  if (seenNow) return true;
  if (dispatchGrace > 0) return true;      // 刚犯事：警力还在赶来的路上
  const p = G.player;
  if (!p) return false;
  if (Math.hypot(p.x - lkp.x, p.z - lkp.z) > searchRadius) return false;
  return nearestCopAtLkp < searchRadius + SEARCH_SUPPORT;
}

/** 最近一次降星的闪烁强度（1 → 0），雷达与 HUD 共用 */
export function getDropFlash() {
  return dropFlash;
}

/** 连续没被看见的秒数（HUD 可用于显示「搜索中」） */
export function getUnseenTime() {
  return unseenTime;
}

/** 热度对应的星级 */
function starsForHeat(heat) {
  let stars = 0;
  for (let i = 1; i < STAR_HEAT.length; i++) {
    if (heat >= STAR_HEAT[i]) stars = i;
  }
  return stars;
}

/**
 * 升星：热量与星级都不允许回退，LKP 落在案发地，搜索圈取该星级的半径。
 * 每提升一级只给一次反馈（onStarUp）。
 */
export function raiseStars(n, x, z) {
  const stars = clamp(Math.round(n) || 0, 1, 5);
  const p = G.player;
  const px = x ?? p?.x ?? lkp.x;
  const pz = z ?? p?.z ?? lkp.z;
  const before = G.wanted;

  G.heat = Math.max(G.heat, STAR_HEAT[stars]);
  G.wanted = Math.max(G.wanted, stars);
  setLkp(px, pz, SEARCH_R[G.wanted]);

  if (G.wanted > before) {
    G.onWantedChanged?.(G.wanted);
    onStarUp(G.wanted);
  }
}

/**
 * 旧脚本（street.js / jobs.js）的兼容表：值现在是「加到哪个星级的刻度」。
 * 新代码一律用 reportCrime(kind, x, z)，别再加这张表。
 */
export const CRIMES = {
  pedHit: STAR_HEAT[1],
  pedKill: STAR_HEAT[1],
  carSteal: STAR_HEAT[1],
  explosion: STAR_HEAT[1],
  trespass: STAR_HEAT[1],
  copHit: STAR_HEAT[2],
  guardKill: STAR_HEAT[2],
  copKill: STAR_HEAT[3],
  carDestroy: STAR_HEAT[1],
};

/**
 * 热度加法的兼容包装（存档迁移 / 旧脚本）。
 * 只把热度抬到对应星级，再交给 raiseStars 统一处理。
 */
export function addHeat(amount) {
  if (!(amount > 0)) return;
  const before = G.wanted;
  G.heat = Math.min(STAR_HEAT[STAR_HEAT.length - 1], G.heat + amount);
  const stars = starsForHeat(G.heat);
  if (stars <= before) return;
  const p = G.player;
  raiseStars(stars, p?.x, p?.z);
}

/** 升星时的反馈（音效 / 提示 / 返场宽限） */
function onStarUp(stars) {
  G.audio?.sfx('siren');
  G.escapeTimer = 0;
  G.escapeProgress = 0;
  dispatchGrace = DISPATCH_GRACE;
  unseenTime = 0;
  decayTimer = 0;
  const tier = [
    '',
    '警方介入',
    '警方开火',
    '路障与增援',
    '特警出动',
    '全市围堵',
  ][stars] || '';
  G.showToast?.('★'.repeat(stars), tier);
}

/**
 * 目标方位是否落在观察者视锥内。
 * 用前向点积判定，不要拿 atan2 的方位角去减 heading：
 * 方位角是「从观察者指向目标」，与 heading 同向，两者相减会立刻把
 * 「朝你」和「背对你」颠倒过来（这一处以前就是这样错的）。
 * @param hx,hz  观察者位置
 * @param px,pz  目标位置
 * @param fx,fz  观察者前向单位向量
 *               警车 (cos angle, sin angle)；行人 (sin angle, cos angle) —— 两套约定，别混
 */
function targetInCone(hx, hz, px, pz, fx, fz, minDot = Math.cos(VISION_CONE)) {
  const dx = px - hx, dz = pz - hz;
  const d = Math.hypot(dx, dz);
  if (d < 1e-4) return true;               // 贴脸：方向无意义，算看得见
  return (dx * fx + dz * fz) / d >= minDot;
}

/**
 * 一次扫描：谁看得见玩家、最近警力在哪。
 * 车辆与行人都只遍历一遍，避免每帧多次全表扫描。
 */
function scanPolice(p) {
  const wantRange = p.inVehicle ? 115 : 88;   // 开车时目标更大，更容易被看见
  let seen = false;
  let nearest = Infinity;
  let nearLkp = Infinity;

  for (const v of G.vehicles) {
    if (!v.isPolice || v.destroyed) continue;
    if (v.driver === 'player') continue;      // 玩家抢走的警车不算警力
    const dx = v.x - p.x, dz = v.z - p.z;
    const d = Math.hypot(dx, dz);
    if (d < nearest) nearest = d;
    if (lkpValid) {
      const dl = Math.hypot(v.x - lkp.x, v.z - lkp.z);
      if (dl < nearLkp) nearLkp = dl;
    }
    if (seen || d > wantRange) continue;

    // 贴脸：不用视线也发现你
    if (d < PROXIMITY) { seen = true; continue; }

    /* 朝向判定：警车车头朝着玩家才看得见。车的前向是 (cos angle, sin angle)。 */
    if (!targetInCone(v.x, v.z, p.x, p.z, Math.cos(v.angle), Math.sin(v.angle))) continue;
    // 视线遮挡：躲在楼后面就看不见你
    if (!lineOfSight(v.x, (v.y ?? 0) + 1.3, v.z, p.x, p.y ?? 1.0, p.z)) continue;
    seen = true;
  }

  // 徒步警员
  for (const n of G.npcs) {
    if (!n.isCop || n.dead) continue;
    const d = Math.hypot(n.x - p.x, n.z - p.z);
    if (d < nearest) nearest = d;
    if (lkpValid) {
      const dl = Math.hypot(n.x - lkp.x, n.z - lkp.z);
      if (dl < nearLkp) nearLkp = dl;
    }
    if (seen || d > 55) continue;
    if (d < FOOT_PROXIMITY) { seen = true; continue; }
    /* 行人的前向是 (sin angle, cos angle)（npc.js 的移动约定），和车不一样 */
    if (!targetInCone(n.x, n.z, p.x, p.z, Math.sin(n.angle), Math.cos(n.angle))) continue;
    if (lineOfSight(n.x, (n.y ?? 0) + 1.3, n.z, p.x, p.y ?? 1.0, p.z)) seen = true;
  }

  return { seen, nearest, nearLkp };
}

/**
 * 有没有警察能看见玩家
 */
export function policeCanSeePlayer() {
  const p = G.player;
  if (!p) return false;
  return scanPolice(p).seen;
}

/** 最近的警察/警车距离玩家多远 */
export function nearestCopDistance() {
  const p = G.player;
  if (!p) return Infinity;
  return scanPolice(p).nearest;
}

/* ============================================================
   目击报案
   ============================================================ */

/**
 * 报案：有了目击者（警车 / 徒步警员 / 路人）才算数，opts.force 直接成立。
 * @param kind 罪行种类（CRIME_STARS 的键）
 * @param x,z  案发地世界坐标（同时成为新的 LKP）
 * @param opts { force }
 */
export function reportCrime(kind, x, z, opts = {}) {
  const base = CRIME_STARS[kind];
  if (!base) return;
  if (opts.force) {
    raiseStars(base, x, z);
    return;
  }

  const p = G.player;
  if (!p) return;
  const px = x ?? p.x, pz = z ?? p.z;
  const py = heightAtWorld?.(px, pz) ?? 0;
  const eyeY = py + 1.4;

  let witnessed = false;
  let civilian = false;

  /* 警车：车头 ±55°、70 米内、视线通畅 */
  for (const v of G.vehicles) {
    if (!v.isPolice || v.destroyed || v.driver === 'player') continue;
    const d = Math.hypot(v.x - px, v.z - pz);
    if (d > WITNESS_CAR_R) continue;
    if (!targetInCone(v.x, v.z, px, pz, Math.cos(v.angle), Math.sin(v.angle), WITNESS_COS)) continue;
    if (!lineOfSight(v.x, (v.y ?? 0) + 1.3, v.z, px, eyeY, pz)) continue;
    witnessed = true;
    break;
  }

  /* 徒步警员：脸朝 ±55°、45 米内、视线通畅 */
  if (!witnessed) {
    for (const n of G.npcs) {
      if (!n.isCop || n.dead) continue;
      const d = Math.hypot(n.x - px, n.z - pz);
      if (d > WITNESS_COP_R) continue;
      if (!targetInCone(n.x, n.z, px, pz, Math.sin(n.angle), Math.cos(n.angle), WITNESS_COS)) continue;
      if (!lineOfSight(n.x, (n.y ?? 0) + 1.3, n.z, px, eyeY, pz)) continue;
      witnessed = true;
      break;
    }
  }

  /* 路人：30 米内视线通畅 → 6 秒后跑去报案 */
  if (!witnessed) {
    for (const n of G.npcs) {
      if (n.isCop || n.dead) continue;
      const d = Math.hypot(n.x - px, n.z - pz);
      if (d > WITNESS_CIV_R) continue;
      if (!lineOfSight(n.x, (n.y ?? 0) + 1.3, n.z, px, eyeY, pz)) continue;
      civilian = true;
      break;
    }
  }

  if (witnessed) {
    raiseStars(base, px, pz);
    return;
  }

  if (civilian) {
    if (pending.length >= CIV_REPORT_MAX) pending.shift();
    pending.push({ at: G.time + CIV_REPORT_DELAY, x: px, z: pz, star: base });
  }
}

/** 处理路人延迟报案（时间到 + 玩家还在案发地附近才成立） */
function processPending(p) {
  for (let i = pending.length - 1; i >= 0; i--) {
    const it = pending[i];
    if (G.time < it.at) continue;
    pending.splice(i, 1);
    if (Math.hypot(p.x - it.x, p.z - it.z) > CIV_REPORT_R) continue;  // 早跑远了：这通电话没用
    raiseStars(it.star, it.x, it.z);
  }
}

/* ============================================================
   每帧更新
   ============================================================ */

export function updateWanted(dt) {
  if (dt <= 0) return;
  const p = G.player;
  if (!p) return;

  if (dropFlash > 0) dropFlash = Math.max(0, dropFlash - dt * 0.75);

  if (pending.length) processPending(p);

  if (G.wanted <= 0) {
    // 没通缉：热度慢慢散掉，搜索状态全部清空
    G.heat = Math.max(0, G.heat - dt * 5);
    seenNow = false;
    unseenTime = 0;
    decayTimer = 0;
    lkpValid = false;
    searchRadius = 0;
    nearestCopAtLkp = Infinity;
    dispatchGrace = 0;
    G.escapeProgress = 0;
    return;
  }

  if (dispatchGrace > 0) dispatchGrace = Math.max(0, dispatchGrace - dt);

  // 首次有星（或外部直接写 G.wanted）时，LKP 从玩家脚下开始
  if (!lkpValid) setLkp(p.x, p.z, SEARCH_R[G.wanted] ?? R_MIN);

  const scan = scanPolice(p);
  seenNow = scan.seen;
  nearestCopAtLkp = scan.nearLkp;

  if (seenNow) {
    // 被看见：LKP 刷新到真实位置，搜索圈迅速收拢
    lkp.x = p.x;
    lkp.z = p.z;
    searchRadius = Math.max(R_MIN, searchRadius - R_SHRINK * dt);
    unseenTime = 0;
    decayTimer = 0;
    G.escapeProgress = 0;
    G.escapeTimer = 0;
    G.lastSeenAt = G.time;
    return;
  }

  // 没被看见：搜索圈慢慢铺开
  unseenTime += dt;
  G.escapeTimer = unseenTime;
  G.escapeProgress = unseenTime;
  searchRadius = clamp(searchRadius + R_GROW * dt, R_MIN, SEARCH_R[G.wanted] ?? R_MIN);

  const dLkp = Math.hypot(p.x - lkp.x, p.z - lkp.z);

  // 还在圈里：降星计时清零（要求「连续」在圈外）
  if (dLkp <= searchRadius) {
    decayTimer = 0;
    return;
  }

  decayTimer += dt;
  const need = STAR_DECAY[G.wanted] / decayScale;
  if (decayTimer >= need) dropOneStar();
}

/** 降一星：热度压到下一级，重置计时，雷达闪一下（一次只降一颗，不连锁） */
function dropOneStar() {
  decayTimer = 0;
  const next = Math.max(0, G.wanted - 1);
  G.heat = Math.max(0, STAR_HEAT[next]);
  G.wanted = next;
  dropFlash = 1;
  nearestCopAtLkp = Infinity;
  searchRadius = Math.max(R_MIN, Math.min(searchRadius, SEARCH_R[next] || R_MIN));
  G.onWantedChanged?.(next);

  if (next === 0) {
    lkpValid = false;
    G.escapeProgress = 0;
    G.showToast?.('甩掉了', '热度清零');
  }
}

/** 当前星级对应的追捕强度 */
export function wantedPressure() {
  const s = G.wanted;
  return {
    cars: [0, 1, 2, 3, 4, 6][s] ?? 0,
    shoot: s >= 2,
    ram: s >= 2,
    foot: [0, 1, 2, 3, 4, 6][s] ?? 0,
    heli: [0, 0, 0, 1, 1, 2][s] ?? 0,
    roadblock: s >= 3,
    heavy: s >= 4,
    lockCity: s >= 5,
  };
}

/** 清空通缉（进医院/被捕/任务完成） */
export function clearWanted() {
  G.heat = 0;
  G.wanted = 0;
  G.escapeProgress = 0;
  G.escapeTimer = 0;
  lkpValid = false;
  searchRadius = 0;
  seenNow = false;
  unseenTime = 0;
  decayTimer = 0;
  dropFlash = 0;
  nearestCopAtLkp = Infinity;
  dispatchGrace = 0;
  pending.length = 0;
  G.onWantedChanged?.(0);
}
