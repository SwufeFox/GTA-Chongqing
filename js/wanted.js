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

import { G, surfaceHeightAt } from './state.js';
import { clamp } from './core.js';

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

const VISION_COS = Math.cos(1.15); // 追捕视线视锥半角 ≈ ±66°
const PROXIMITY = 22;          // 近距离忽略朝向，仍要求同层且有视线
const FOOT_PROXIMITY = 16;
const GROUND_LEVEL_TOL = 3;
const AIR_SIGHT_RANGE = 110;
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
const pending = [];            // [{ at, witnessedAt, x, z, star }]

const lkp = { x: 0, z: 0 };    // 最后已知位置（警察以为玩家在这里）
let lkpValid = false;
let lkpAt = -Infinity;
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

/**
 * 落一个最后已知位置（main.js 的调试入口 / 内部报案用）。
 * 同时起一段「警方正在赶来」宽限：否则 isSearched() 永远等不到警力
 * 进圈（增援依赖 isSearched()），调试强设星级后街上会一直空着。
 */
export function setLkp(x, z, r) {
  lkp.x = x;
  lkp.z = z;
  lkpValid = true;
  lkpAt = G.time;
  searchRadius = Math.max(R_MIN, r ?? SEARCH_R[G.wanted] ?? R_MIN);
  decayTimer = 0;
  dispatchGrace = DISPATCH_GRACE;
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
  const p = G.player;
  applyStars(n, x ?? p?.x ?? lkp.x, z ?? p?.z ?? lkp.z);
}

function applyStars(n, x, z) {
  const stars = clamp(Math.round(n) || 0, 1, 5);
  const before = G.wanted;
  G.heat = Math.max(G.heat, STAR_HEAT[stars]);
  G.wanted = Math.max(G.wanted, stars);
  if (x !== undefined) setLkp(x, z, SEARCH_R[G.wanted]);
  if (G.wanted > before) {
    G.onWantedChanged?.(G.wanted);
    onStarUp(G.wanted);
  }
}

/**
 * 热度加法（存档迁移的旧入口）：只把热度抬到对应星级，再交给 raiseStars
 * 统一处理。游戏内一律走 reportCrime / raiseStars。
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
function targetInCone(hx, hz, px, pz, fx, fz, minDot = VISION_COS) {
  const dx = px - hx, dz = pz - hz;
  const d = Math.hypot(dx, dz);
  if (d < 1e-4) return true;               // 贴脸：方向无意义，算看得见
  return (dx * fx + dz * fz) / d >= minDot;
}

/** 精确检测眼高之间的线段，避免短距离或薄墙落在采样间隙里。 */
export function hasClearSight(from, fromY, to, toY, clearance = 0) {
  if (!G.colliders) return true;
  const dx = to.x - from.x, dz = to.z - from.z;
  const dy = toY - fromY;
  const midX = from.x + dx * 0.5, midZ = from.z + dz * 0.5;
  const list = G.colliders.query(midX, midZ, Math.max(Math.abs(dx), Math.abs(dz)) * 0.5 + clearance);
  for (const b of list) {
    let enter = 0, exit = 1;
    const hw = b.hw + clearance, hd = b.hd + clearance;
    if (dx) {
      const a = (b.x - hw - from.x) / dx, c = (b.x + hw - from.x) / dx;
      enter = Math.max(enter, Math.min(a, c));
      exit = Math.min(exit, Math.max(a, c));
    } else if (Math.abs(from.x - b.x) >= hw) continue;
    if (dz) {
      const a = (b.z - hd - from.z) / dz, c = (b.z + hd - from.z) / dz;
      enter = Math.max(enter, Math.min(a, c));
      exit = Math.min(exit, Math.max(a, c));
    } else if (Math.abs(from.z - b.z) >= hd) continue;
    if (enter >= exit) continue;
    const y0 = fromY + dy * enter, y1 = fromY + dy * exit;
    if (Math.min(y0, y1) < (b.h ?? Infinity) && Math.max(y0, y1) > (b.baseY ?? -Infinity)) return false;
  }
  return true;
}

function groundContactSees(contact, target, distance, range, proximity, minDot) {
  if (distance > range) return false;
  if (distance >= proximity) {
    const c = Math.cos(contact.angle), s = Math.sin(contact.angle);
    const fx = contact.isPolice ? c : s, fz = contact.isPolice ? s : c;
    if (!targetInCone(contact.x, contact.z, target.x, target.z, fx, fz, minDot)) return false;
  }
  const y = contact.y ?? surfaceHeightAt(contact.x, contact.z);
  const ty = target.y ?? surfaceHeightAt(target.x, target.z);
  if (Math.abs(y - ty) >= GROUND_LEVEL_TOL) {
    const fromLevel = y - surfaceHeightAt(contact.x, contact.z);
    const toLevel = ty - surfaceHeightAt(target.x, target.z);
    if (Math.abs(fromLevel - toLevel) >= GROUND_LEVEL_TOL) return false;
  }
  return hasClearSight(contact, y + 1.3, target, ty + 1.2);
}

function policeContactSees(contact, p, distance) {
  if (contact.isPoliceHeli) {
    return distance < AIR_SIGHT_RANGE && hasClearSight(contact, contact.y + 1, p,
      (p.y ?? surfaceHeightAt(p.x, p.z)) + 1.2);
  }
  if (contact.isCop && !contact.dead) return groundContactSees(contact, p, distance, 55, FOOT_PROXIMITY);
  if (occupiedPoliceCar(contact)) {
    return groundContactSees(contact, p, distance, p.inVehicle ? 115 : 88, PROXIMITY);
  }
  return false;
}

function occupiedPoliceCar(v) {
  return v?.isPolice && !v.destroyed && v.driver != null && v.driver !== 'player' && !v.crewOut;
}

/**
 * 一次扫描：谁看得见玩家、最近警力在哪。
 * 车辆与行人都只遍历一遍，避免每帧多次全表扫描。
 */
function scanPolice(p) {
  let seen = false;
  let nearest = Infinity;
  let nearLkp = Infinity;

  for (const v of G.vehicles) {
    if (!occupiedPoliceCar(v)) continue;
    const dx = v.x - p.x, dz = v.z - p.z;
    const d = Math.hypot(dx, dz);
    if (d < nearest) nearest = d;
    if (lkpValid) {
      const dl = Math.hypot(v.x - lkp.x, v.z - lkp.z);
      if (dl < nearLkp) nearLkp = dl;
    }
    if (!seen) seen = policeContactSees(v, p, d);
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
    if (!seen) seen = policeContactSees(n, p, d);
  }

  for (const h of G.helis || []) {
    if (lkpValid) nearLkp = Math.min(nearLkp, Math.hypot(h.x - lkp.x, h.z - lkp.z));
    if (!seen) seen = policeContactSees(h, p, Math.hypot(h.x - p.x, h.z - p.z));
  }

  return { seen, nearest, nearLkp };
}

/**
 * 有没有警察能看见玩家
 */
export function policeCanSeePlayer(contact = null, p = G.player) {
  if (!p) return false;
  return contact ? policeContactSees(contact, p, Math.hypot(contact.x - p.x, contact.z - p.z)) : scanPolice(p).seen;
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

/** 有目击才报案；任务可以指定一名守卫作为即时目击者。 */
export function reportCrime(kind, x, z, opts = {}) {
  const base = CRIME_STARS[kind];
  if (!base) return false;
  if (opts.force) {
    raiseStars(base, x, z);
    return true;
  }

  const p = G.player;
  if (!p) return false;
  const px = x ?? p.x, pz = z ?? p.z;
  const target = { x: px, z: pz, y: px === p.x && pz === p.z ? p.y : undefined };
  const witnessedBy = (n, range) => groundContactSees(n, target,
    Math.hypot(n.x - px, n.z - pz), range, 0, WITNESS_COS);

  if (opts.witness) {
    const n = opts.witness;
    if (!n.isGuard || n.dead || !witnessedBy(n, WITNESS_COP_R)) return false;
    raiseStars(base, px, pz);
    return true;
  }

  for (const v of G.vehicles) {
    if (!occupiedPoliceCar(v)) continue;
    if (!witnessedBy(v, WITNESS_CAR_R)) continue;
    raiseStars(base, px, pz);
    return true;
  }

  let civilian = false;
  for (const n of G.npcs) {
    if (n.dead) continue;
    if (n.isCop && witnessedBy(n, WITNESS_COP_R)) {
      raiseStars(base, px, pz);
      return true;
    }
    if (!n.isCop && !n.isGuard && !civilian && witnessedBy(n, WITNESS_CIV_R)) civilian = true;
  }

  if (!civilian) return false;
  if (pending.length >= CIV_REPORT_MAX) pending.shift();
  pending.push({ at: G.time + CIV_REPORT_DELAY, witnessedAt: G.time, x: px, z: pz, star: base });
  return true;
}

/** 处理路人延迟报案（时间到 + 玩家还在案发地附近才成立） */
function processPending(p) {
  for (let i = pending.length - 1; i >= 0; i--) {
    const it = pending[i];
    if (G.time < it.at) continue;
    pending.splice(i, 1);
    if (Math.hypot(p.x - it.x, p.z - it.z) > CIV_REPORT_R) continue;  // 早跑远了：这通电话没用
    if (lkpValid && it.witnessedAt < lkpAt) {
      applyStars(it.star);
    } else {
      raiseStars(it.star, it.x, it.z);
      lkpAt = it.witnessedAt;
    }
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
    lkpAt = G.time;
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
