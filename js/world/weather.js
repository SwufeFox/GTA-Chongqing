/* ============================================================
   weather.js — 天气状态机 + 雨雾强度
   重庆的天气是「慢慢变」的：一场雨从阴天起、转小雨、再到大雨。
   状态切换最短 240 秒，20 秒过渡混合，避免天空/雨/雾同时跳变。
   ============================================================ */

import { G } from '../state.js';

/** 最短天气持续时间（秒） */
export const WEATHER_MIN_S = 240;
/** 过渡混合时长（秒） */
export const WEATHER_BLEND_S = 20;

/** 状态迁移表：每种天气的去向与权重 */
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

/** 确定性 PRNG（mulberry32）：天气序列每次运行一致，便于复现 bug */
function makeRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = makeRng(0xC0FFEE);

/** 调试用：除以它可以让天气切换变快（weatherSpeed(10) = 24 秒一轮） */
let _speed = 1;
export function weatherSpeed(k) {
  if (k > 0) _speed = k;
  return _speed;
}

/** 当前天气的雨量（0..1）。顺带把状态机推进到 G.time：
 *  渲染侧只读雨量，不必依赖主循环是否调用了 updateWeather。 */
export function rainAmount() {
  if (G.weather && (G.time || 0) - G.weather.since > 1) stepWeather(0);
  const w = G.weather;
  if (!w) return 0;
  return RAIN[w.kind] ?? 0;
}

/** 当前天气的雾密度倍率 */
export function fogMul() {
  const w = G.weather;
  if (!w) return 1;
  return FOGMUL[w.kind] ?? 1;
}

/** 强制切换天气（剧情脚本用） */
export function setWeather(kind) {
  if (!(kind in RAIN)) return;
  G.weather = G.weather || { kind: 'clear', since: 0, mix: 0 };
  G.weather.kind = kind;
  G.weather.since = G.time || 0;
  G.weather.mix = 0;
}

function pickNext(kind) {
  const table = TRANSITIONS[kind] || TRANSITIONS.clear;
  let r = rng();
  for (const [k, w] of Object.entries(table)) {
    if (r < w) return k;
    r -= w;
  }
  return kind;
}

/**
 * 天气状态机的一步：切换判定 + 过渡混合进度。
 * since 记的是「当前状态开始的时间」，mix 是过渡进度 0..1。
 */
function stepWeather(dt) {
  const w = (G.weather = G.weather || { kind: 'clear', since: 0, mix: 0 });
  const now = G.time || 0;

  if (!Number.isFinite(w.since) || w.since === 0) w.since = now;
  const life = (now - w.since) * _speed;
  const minLife = WEATHER_MIN_S;

  if (life >= minLife) {
    const next = pickNext(w.kind);
    if (next !== w.kind) {
      w.kind = next;
      w.since = now;
      w.mix = 0;
    } else {
      // 同一天气再维持一段时间
      w.since = now;
    }
    return;
  }

  // 过渡混合：最后 20 秒里 mix 从 0 升到 1
  const remain = (minLife - life) / _speed;
  w.mix = Math.max(0, Math.min(1, 1 - remain / WEATHER_BLEND_S));
}

/**
 * 每帧推进天气。
 *
 * 允许两种调用方式：
 *   updateWeather(dt)          —— 由主循环每帧调用
 *   updateWeather()            —— 无参「自驱动」：以 G.time 为时钟
 * `since` 记的是「当前状态开始的时间」，`mix` 是过渡进度 0..1。
 */
export function updateWeather(dt) {
  stepWeather(dt);
}
