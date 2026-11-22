/* ============================================================
   wanted.js — 通缉系统（按 GTA III / Vice City 的实际机制实现）
   ============================================================
   参考 GTA III / Vice City：
     · 1★ 一辆巡逻车追捕、尝试拦停（不开枪）
     · 2★ 两~三辆、开枪、主动撞击
     · 3★ 更多、更快的警车
     · 4★+ 路障与更强硬的围堵
   甩掉的方式（不是「等热度衰减」）：
     · 警察只掌握「最后已知位置」LKP，不会精确跟踪玩家
     · LKP 周围有一个搜索圈：没被看见时慢慢铺开，重新看见你时收拢
     · 人不在圈内、又没人看见 → 每 8~12 秒降一星，雷达闪一下
     · 人在圈内、或还被看见 → 降星计时冻结
   热度模型保持原样：热度是星级唯一的来源（addHeat / STAR_HEAT / syncWanted）。
   ============================================================ */

import { G, hasLineOfSight } from './state.js';
import { clamp } from './core.js';

/** 每级通缉需要的热度 */
export const STAR_HEAT = [0, 20, 55, 110, 185, 280];
export const MAX_HEAT = 320;

/** 各种罪行加多少热度（参照 GTA 的量级） */
export const CRIMES = {
  pedHit: 26,          // 撞/杀一个路人（GTA：一下就 1 星）
  pedKill: 32,         // 用枪杀路人
  carSteal: 14,        // 抢车（有人看见就会报警）
  copHit: 55,          // 打警察
  copKill: 90,         // 杀警察
  carDestroy: 18,      // 炸车
  explosion: 30,       // 爆炸
  guardKill: 45,       // 杀保安
  trespass: 30,        // 闯入禁区
};

/* ============================================================
   最后已知位置（LKP）与搜索圈
   ============================================================ */

const R_MIN = 16;          // 搜索圈最小半径（米）——贴脸时的范围
const R_MAX = 150;         // 搜索圈最大半径（米）
const R_GROW = 3.0;        // 没被看见时每秒的基础扩张（米）
const R_GROW_PER_STAR = 2.5; // 每多一星，扩张速度再加这么多
const R_SHRINK = 30;       // 被看见时搜索圈每秒收拢多少
const PROXIMITY = 22;      // 贴身察觉半径：不用视线也能发现玩家
const FOOT_PROXIMITY = 16; // 徒步警员的贴身察觉半径（比车小：人也更小）
const VISION_CONE = 1.15;  // 视锥半角（rad）≈ ±66°：车头/脸朝着你才看得见
const SEARCH_SUPPORT = 80; // 搜索圈外还有这么多米内有警力 → 搜索仍然「有效」
const DECAY_BASE = 8.0;    // 降星间隔基础值（GTA 是 8~12 秒）
const DECAY_PER_STAR = 0.8;// 星级越高，甩掉越慢
const DISPATCH_GRACE = 10; // 刚犯事时的「警方正在赶来」时间：这段时间搜索视为有效

const lkp = { x: 0, z: 0 };  // 最后已知位置（警察以为玩家在这里）
let lkpValid = false;
let searchRadius = 0;        // 当前搜索半径（米）
let seenNow = false;         // 本帧是否有警察看见玩家
let unseenTime = 0;          // 连续没被看见的时间
let decayTimer = 0;          // 距离下一次降星的计时
let dropFlash = 0;           // 降星闪烁（雷达 / HUD 用，1 → 0）
let nearestCopAtLkp = Infinity; // 搜索圈附近最近的警力距离
let dispatchGrace = 0;       // 警方正在赶来的剩余时间（刚犯事时用）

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
 * 玩家是否仍处于「被搜索」状态：被看见，或者人在搜索圈内且圈边还有警力。
 * 这是降星的唯一刹车——为 true 时计时冻结。
 */
export function isSearched() {
  if (G.wanted <= 0 || !lkpValid) return false;
  if (seenNow) return true;
  if (dispatchGrace > 0) return true;      // 刚犯事：警力还在赶来的路上
  const p = G.player;
  if (!p) return false;
  const d = Math.hypot(p.x - lkp.x, p.z - lkp.z);
  if (d > searchRadius) return false;
  // 圈边早没警察了：这轮搜索已经散了，不再冻结降星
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

/** 加通缉热度 */
export function addHeat(amount) {
  if (amount <= 0) return;
  const before = G.wanted;
  G.heat = Math.min(MAX_HEAT, G.heat + amount);
  syncWanted();
  if (G.wanted > before) onStarUp(G.wanted);
}

/** 由热度换算星级 */
export function syncWanted() {
  let stars = 0;
  for (let i = 1; i < STAR_HEAT.length; i++) {
    if (G.heat >= STAR_HEAT[i]) stars = i;
  }
  if (stars !== G.wanted) {
    G.wanted = stars;
    G.onWantedChanged?.(stars);
  }
}

/** 升星时的反馈 */
function onStarUp(stars) {
  G.audio?.sfx('siren');
  G.escapeTimer = 0;
  G.escapeProgress = 0;
  dispatchGrace = DISPATCH_GRACE;
  // 刚犯事就被看见：LKP 落在玩家脚下，搜索圈从最小开始
  const p = G.player;
  if (p) {
    lkp.x = p.x;
    lkp.z = p.z;
    lkpValid = true;
    searchRadius = R_MIN;
    unseenTime = 0;
    decayTimer = 0;
  }
  // 屏幕提示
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
function targetInCone(hx, hz, px, pz, fx, fz) {
  const dx = px - hx, dz = pz - hz;
  const d = Math.hypot(dx, dz);
  if (d < 1e-4) return true;               // 贴脸：方向无意义，算看得见
  return (dx * fx + dz * fz) / d >= Math.cos(VISION_CONE);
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

    /* 朝向判定：警车车头朝着玩家才看得见。
       车的前向是 (cos angle, sin angle)（vehicles.js 的约定），
       所以直接用前向点积判定，不要拿 atan2 的方位角去减 heading
       —— 那会把「朝玩家」和「背对玩家」颠倒过来。 */
    if (!targetInCone(v.x, v.z, p.x, p.z, Math.cos(v.angle), Math.sin(v.angle))) continue;

    // 视线遮挡：躲在楼后面就看不见你
    if (!hasLineOfSight(v.x, v.z, p.x, p.z)) continue;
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
    /* 徒步警员也讲朝向：背对着你的警察不该后脑勺长眼睛。
       行人的前向是 (sin angle, cos angle)（npc.js 的移动约定），
       和车不一样，这里单独换算。 */
    if (!targetInCone(n.x, n.z, p.x, p.z, Math.sin(n.angle), Math.cos(n.angle))) continue;
    if (hasLineOfSight(n.x, n.z, p.x, p.z)) seen = true;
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

/**
 * 每帧更新：刷新 LKP / 搜索圈，按 GTA 规则逐星降级
 */
export function updateWanted(dt) {
  if (dt <= 0) return;
  const p = G.player;
  if (!p) return;

  if (dropFlash > 0) dropFlash = Math.max(0, dropFlash - dt * 0.75);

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
  if (!lkpValid) {
    lkp.x = p.x;
    lkp.z = p.z;
    lkpValid = true;
    searchRadius = R_MIN;
    nearestCopAtLkp = Infinity;
  }

  const scan = scanPolice(p);
  seenNow = scan.seen;
  nearestCopAtLkp = scan.nearLkp;

  if (seenNow) {
    // 被看见：LKP 刷新到真实位置，搜索圈迅速收拢到最小
    lkp.x = p.x;
    lkp.z = p.z;
    searchRadius = Math.max(R_MIN, searchRadius - R_SHRINK * dt);
    unseenTime = 0;
    decayTimer = 0;
    G.escapeProgress = 0;
    G.escapeTimer = 0;
    G.lastSeenAt = G.time;
    // 追捕中热度缓慢上涨（原行为），星级只可能因此上升
    G.heat = Math.min(MAX_HEAT, G.heat + dt * 0.8);
    syncWanted();
    return;
  }

  // 没被看见：搜索圈慢慢铺开（星级越高，警力越多，搜得越开）
  unseenTime += dt;
  G.escapeTimer = unseenTime;
  const grow = R_GROW + R_GROW_PER_STAR * (G.wanted - 1);
  searchRadius = clamp(searchRadius + grow * dt, R_MIN, R_MAX);

  const dLkp = Math.hypot(p.x - lkp.x, p.z - lkp.z);
  const outside = dLkp > searchRadius;
  // 圈边已经没警力 → 这轮搜索散了，等同于「甩掉」
  const supported = scan.nearLkp < searchRadius + SEARCH_SUPPORT;

  if (!outside && supported) {
    // 还在圈里、周围有警察：降星计时冻结
    G.escapeProgress = 0;
    if (decayTimer > 0) decayTimer = Math.max(0, decayTimer - dt * 2);
    return;
  }

  // 甩脱中：累计逃跑时间，满了就降一星（一次只降一星）
  G.escapeProgress = unseenTime;
  decayTimer += dt;
  const need = DECAY_BASE + DECAY_PER_STAR * (G.wanted - 1);
  if (decayTimer >= need) dropOneStar();
}

/** 降一星：热度压到下一级，重置计时，雷达闪一下 */
function dropOneStar() {
  decayTimer = 0;
  const next = Math.max(0, G.wanted - 1);
  G.heat = next === 0 ? 0 : STAR_HEAT[next] + 1;
  G.wanted = next;
  dropFlash = 1;
  nearestCopAtLkp = Infinity;
  searchRadius = Math.max(R_MIN, searchRadius * 0.8);
  G.onWantedChanged?.(next);

  if (next === 0) {
    G.showToast?.('甩掉了', '热度清零');
  }
}

/** 当前星级对应的追捕强度 */
export function wantedPressure() {
  const s = G.wanted;
  return {
    cars: [0, 1, 3, 4, 6, 8][s] ?? 0,  // 1★ 一辆，2★ 三辆，3★ 四辆，4★ 六辆
    fast: s >= 3,                      // 3★ 起警车更快
    shoot: s >= 2,                     // 2★ 起开枪
    ram: s >= 2,                       // 2★ 起主动撞
    roadblock: s >= 4,                 // 4★ 起路障（GTA III/VC）
    heavy: s >= 4,                     // 4★ 起更硬的增援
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
  G.onWantedChanged?.(0);
}
