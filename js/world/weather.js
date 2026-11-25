/* ============================================================
   weather.js — 天气状态机 + 雨雾强度
   重庆的天气是「慢慢变」的：一场雨从阴天起、转小雨、再到大雨。
   状态切换最短 240 秒，切换后 20 秒内雨量/雾浓度线性过渡，
   避免天空、雨幕、雾同时跳变。

   时钟只有 G.time 一个（主循环推进）。雨量/雾倍率是纯读取，可以
   在渲染线程每帧调用；状态机只会因为时间前进而推进，不会因为
   「读取次数」改变序列 —— 同一次游玩（同样的 G.time 轨迹）天气序列一致。
   ============================================================ */

import { G } from '../state.js';

/** 最短天气持续时间（秒） */
export const WEATHER_MIN_S = 240;
/** 切换后的过渡时长（秒） */
export const WEATHER_BLEND_S = 20;

/** 状态迁移表：每种天气的去向与权重（每行权重和为 1） */
const TRANSITIONS = {
  clear: { clear: 0.5, overcast: 0.5 },
  overcast: { drizzle: 0.6, overcast: 0.4 },
  drizzle: { rain: 0.35, overcast: 0.65 },
  rain: { drizzle: 0.7, overcast: 0.3 },
};

/** 雨天强度（0..1）：驱动雨的透明度与可视距离 */
const RAIN = { clear: 0, overcast: 0.15, drizzle: 0.5, rain: 1 };
/** 雾密度倍率：雨越大雾越浓 */
const FOGMUL = { clear: 1, overcast: 1.15, drizzle: 1.3, rain: 1.5 };

/** 只认自有属性：`'toString' in RAIN` 是 true，旧写法能把 kind 设成函数 */
const hasKind = (table, kind) => typeof kind === 'string' && Object.hasOwn(table, kind);

/** 确定性 PRNG（mulberry32 单轮）：天气序列每次运行一致，便于复现 bug */
function transitionRoll(n) {
  let a = (0xC0FFEE ^ Math.imul(n + 1, 0x9E3779B1)) >>> 0;
  a = (a + 0x6D2B79F5) >>> 0;
  let t = a;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** 调试用：乘以它可以让天气切换变快（weatherSpeed(10) = 24 秒一轮） */
let _speed = 1;
export function weatherSpeed(k) {
  if (typeof k === 'number' && Number.isFinite(k) && k > 0) _speed = Math.min(1000, k);
  return _speed;
}

const stateNow = () => (Number.isFinite(G.time) ? G.time : 0);

/** 取出（必要时初始化）天气状态，并修正非法 kind（存档 / 调试写错时兜底） */
function current() {
  let w = G.weather;
  if (!w || typeof w !== 'object') {
    w = G.weather = { kind: 'clear', since: stateNow(), mix: 1 };
    return w;
  }
  if (!hasKind(RAIN, w.kind)) {
    w.kind = 'clear';
    w.from = null;
    w.mix = 1;
  }
  return w;
}

/** 过渡进度 0..1：切换后 WEATHER_BLEND_S / _speed 秒内从 0 升到 1 */
function blendOf(w, t) {
  if (!hasKind(RAIN, w.from) || !(WEATHER_BLEND_S > 0)) return 1;
  const p = ((t - w.since) * _speed) / WEATHER_BLEND_S;
  if (!Number.isFinite(p)) return 1;
  return p <= 0 ? 0 : p >= 1 ? 1 : p;
}

/**
 * 按 G.time 推进状态机。只依赖时间，重复调用是幂等的：
 * 每次真实切换只消耗一次 PRNG，天气序列与渲染帧率无关。
 */
function step(w) {
  const t = stateNow();
  if (!Number.isFinite(w.since) || w.since > t) w.since = t;   // 读档 / 时钟回拨
  if ((t - w.since) * _speed >= WEATHER_MIN_S) {
    const n = Number.isFinite(w.transitions) ? w.transitions | 0 : 0;
    const next = pickNext(w.kind, transitionRoll(n));
    w.transitions = n + 1;
    if (next !== w.kind) {
      w.from = w.kind;
      w.kind = next;
      w.mix = 0;
    } else {
      // 同一天气续期：过渡早已完成，不要重新从上一段天气混合
      w.from = null;
      w.mix = 1;
    }
    w.since = t;
  }
  w.mix = blendOf(w, t);
  return w;
}

/** 当前天气的雨量（0..1）。顺带把状态机推进到 G.time：
 *  渲染侧只读雨量，不必依赖主循环是否调用了 updateWeather。 */
export function rainAmount() {
  const w = step(current());
  const to = RAIN[w.kind];
  if (!hasKind(RAIN, w.from)) return to;
  const from = RAIN[w.from];
  return from + (to - from) * w.mix;
}

/** 当前天气的雾密度倍率（同样按过渡进度混合） */
export function fogMul() {
  const w = step(current());
  const to = FOGMUL[w.kind];
  if (!hasKind(RAIN, w.from)) return to;
  const from = FOGMUL[w.from];
  return from + (to - from) * w.mix;
}

/** 强制切换天气（剧情脚本 / 调试用）；未知天气返回 null，不改状态 */
export function setWeather(kind) {
  if (!hasKind(RAIN, kind)) return null;
  const w = current();
  if (w.kind !== kind) {
    w.from = w.kind;
    w.kind = kind;
    w.since = stateNow();
    w.mix = 0;
  }
  return w.kind;
}

/** 按权重选下一种天气；roll 由调用方用「切换序号」派生，序列只取决于历史 */
function pickNext(kind, roll) {
  const table = TRANSITIONS[kind] || TRANSITIONS.clear;
  let r = roll;
  for (const k of Object.keys(table)) {
    const w = table[k];
    if (r < w) return k;
    r -= w;
  }
  return kind;
}

/**
 * 每帧推进天气。可以带 dt（主循环习惯），也可以不带；
 * 两者都以 G.time 为准，dt 只用于其它模块的调用约定，不参与计时。
 */
export function updateWeather() {
  step(current());
}
