/* ============================================================
   save.js — localStorage 存档（v2）
   ============================================================
   v2 在 v1 的基础上补了：产业（assets）、教学单完成、检查点、
   画质 / 灵敏度 / Y 轴反转、自定路点、电台解锁。
   v1 存档不删：读的时候按已知字段映射成 v2，再写回 v2 槽位。
   ============================================================ */

import { G } from './state.js';
import { CHAPTERS } from './missions.js';
import { RADIO_STATIONS } from './mapdata.js';
import { AMMO_CEIL, PROPERTIES } from './economy.js';

const KEY = 'wuchen.save.v2';
const LEGACY_KEY = 'wuchen.save.' + 'v' + 1;  // 旧档位名（迁移源）
const VERSION = 2;

/** 设置项的独立存储键（与 main.js / quality.js 共用同一份习惯） */
const SETTING_KEYS = { quality: 'gta-cq.quality', sens: 'gta-cq.sens', invertY: 'gta-cq.invertY' };

/* ---------- 数值清洗：损坏的 localStorage 不应把 NaN / 字符串灌进游戏 ---------- */

/** 有限的数字或默认值（null / '' / 非数字都退回默认） */
function num(v, dflt) {
  if (v == null || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/** 夹在 [lo, hi] 的整数 */
function intIn(v, dflt, lo, hi) {
  return Math.min(hi, Math.max(lo, Math.round(num(v, dflt))));
}

/** 夹在 [lo, hi] 的浮点 */
function numIn(v, dflt, lo, hi) {
  return Math.min(hi, Math.max(lo, num(v, dflt)));
}

/** 只接受普通对象（数组 / null / 原始值都给空对象） */
function plainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

const AMMO_KEYS = Object.keys(AMMO_CEIL);
const VALID_WEAPONS = new Set(['fists', 'pistol', 'smg', 'shotgun', 'rifle', 'sniper']);

/** 弹药：只保留已知枪械、整发、0..上限 */
function sanitizeAmmo(raw) {
  const src = plainObject(raw);
  const out = {};
  for (const k of AMMO_KEYS) out[k] = intIn(src[k], 0, 0, AMMO_CEIL[k]);
  return out;
}

/** 检查点：字段不全 / 越界 / 坐标损坏都丢弃，绝不让重放卡死 */
function sanitizeCheckpoint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const chapter = intIn(raw.chapter, -1, -1, CHAPTERS.length - 1);
  const ch = CHAPTERS[chapter];
  if (!ch || !ch.objectives.length) return null;
  const x = num(raw.x, NaN);
  const z = num(raw.z, NaN);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  const angle = Number.isFinite(Number(raw.angle)) ? Number(raw.angle) : 0;
  return {
    step: intIn(raw.step, 0, 0, ch.objectives.length - 1),
    hp: numIn(raw.hp, 100, 1, 100),
    armor: numIn(raw.armor, 0, 0, 100),
    ammo: sanitizeAmmo(raw.ammo),
    x,
    z,
    angle,
    veh: typeof raw.veh === 'string' ? raw.veh : null,
    chapter,
  };
}

/** v1 里出现过的全部「已知字段」，迁移时只搬这些 */
const LEGACY_FIELDS = [
  'chapterIndex', 'money', 'heat', 'wanted', 'ammo', 'health', 'x', 'z', 'armor',
  'weapon', 'radioIndex', 'time', 'timeOfDay', 'stats', 'choices', 'radioUnlocked',
  'exposed', 'sidequestsDone', 'sidequestIds', 'hasWorkerVoices', 'hasStreetRegister',
  'hasOldLetter', 'hasRopeRecords', 'archive',
];

/* ---------- 读设置（存档里存一份，跨设备/清缓存后还在） ---------- */
function readSettings() {
  const out = { quality: 'high', sens: 1.0, invertY: false };
  try {
    const q = localStorage.getItem(SETTING_KEYS.quality);
    if (q === 'low' || q === 'medium' || q === 'high') out.quality = q;
    const s = Number(localStorage.getItem(SETTING_KEYS.sens));
    if (Number.isFinite(s) && s > 0) out.sens = Math.min(2, Math.max(0.5, s));
    out.invertY = localStorage.getItem(SETTING_KEYS.invertY) === '1';
  } catch { /* 无存储权限：用默认值 */ }
  return out;
}

function writeSettings(s) {
  if (!s) return;
  try {
    if (s.quality === 'low' || s.quality === 'medium' || s.quality === 'high') {
      localStorage.setItem(SETTING_KEYS.quality, s.quality);
    }
    if (Number.isFinite(Number(s.sens))) {
      localStorage.setItem(SETTING_KEYS.sens, String(Math.min(2, Math.max(0.5, Number(s.sens)))));
    }
    localStorage.setItem(SETTING_KEYS.invertY, s.invertY ? '1' : '0');
  } catch { /* 忽略 */ }
}

/** 产业数据的纯数据副本（去掉可能的函数 / 引用） */
function snapshotAssets() {
  const out = {};
  for (const [id, a] of Object.entries(G.assets || {})) {
    if (!a || typeof a !== 'object') continue;
    out[id] = {
      bought: !!a.bought,
      pending: Number(a.pending) || 0,
      lastTick: Number(a.lastTick) || 0,
    };
  }
  return out;
}

/** 检查点：只存最小可重放字段；顺手清洗，避免把 NaN 写进存档 */
function snapshotCheckpoint() {
  return sanitizeCheckpoint(G.mission?.checkpoint);
}

export function saveGame() {
  const st = readSettings();
  const data = {
    v: VERSION,
    chapterIndex: G.chapterIndex,
    money: G.money,
    heat: G.heat,
    wanted: G.wanted,
    weapon: G.player?.weapon ?? 'fists',
    ammo: { pistol: 0, smg: 0, shotgun: 0, rifle: 0, sniper: 0, ...(G.ammo || {}) },
    health: G.player?.health ?? 100,
    armor: G.player?.armor ?? 0,
    x: G.player?.x ?? 0,
    z: G.player?.z ?? 0,
    radioIndex: G.radioIndex,
    time: G.time,
    timeOfDay: G.timeOfDay,
    stats: G.stats ? { ...G.stats } : { pedsHit: 0, carsStolen: 0, jobs: 0, resprays: 0 },
    choices: G.choices ? { ...G.choices } : {},
    radioUnlocked: !!G.radioUnlocked,
    exposed: G.exposed || 0,
    sidequestsDone: G.sidequestsDone || 0,
    sidequestIds: G.sidequestIds || [],
    hasWorkerVoices: !!G.hasWorkerVoices,
    hasStreetRegister: !!G.hasStreetRegister,
    hasOldLetter: !!G.hasOldLetter,
    hasRopeRecords: !!G.hasRopeRecords,
    archive: Array.from(G.archiveUnlocked instanceof Set ? G.archiveUnlocked : []),
    /* ---- v2 ---- */
    assets: snapshotAssets(),
    tutorialDone: !!G.tutorialDone,
    checkpoint: snapshotCheckpoint(),
    quality: st.quality,
    sens: st.sens,
    invertY: st.invertY,
    waypoint: G.waypoint ? { x: Number(G.waypoint.x) || 0, z: Number(G.waypoint.z) || 0 } : null,
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(data));
    return true;
  } catch (e) {
    console.warn('[雾层九重] 存档失败', e);
    return false;
  }
}

/** 把一份已经规整成 v2 形状的数据灌进 G — 所有数值都过一遍清洗 */
function applySave(d) {
  const data = plainObject(d);
  // 章节指针可以等于 CHAPTERS.length：那是「已通关，留在雾都」的进度标记
  G.chapterIndex = intIn(data.chapterIndex, 0, 0, CHAPTERS.length);
  G.money = Math.max(0, Math.round(num(data.money, 300)));
  G.heat = Math.max(0, num(data.heat, 0));
  G.wanted = intIn(data.wanted, 0, 0, 5);
  G.ammo = sanitizeAmmo(data.ammo);
  G.radioIndex = intIn(data.radioIndex, 0, 0, RADIO_STATIONS.length - 1);
  G.time = Math.max(0, num(data.time, 0));
  G.timeOfDay = ((num(data.timeOfDay, 17.6) % 24) + 24) % 24;
  G.stats = { pedsHit: 0, carsStolen: 0, jobs: 0, resprays: 0 };
  for (const [k, v] of Object.entries(plainObject(data.stats))) {
    const n = num(v, NaN);
    if (Number.isFinite(n)) G.stats[k] = Math.max(0, Math.round(n));
  }
  G.choices = {};
  for (const [k, v] of Object.entries(plainObject(data.choices))) {
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') G.choices[k] = v;
  }
  G.radioUnlocked = !!data.radioUnlocked;
  G.exposed = Math.max(0, Math.round(num(data.exposed, 0)));
  G.sidequestsDone = Math.max(0, Math.round(num(data.sidequestsDone, 0)));
  G.sidequestIds = Array.isArray(data.sidequestIds)
    ? data.sidequestIds.filter((v) => typeof v === 'string') : [];
  G.hasWorkerVoices = !!data.hasWorkerVoices;
  G.hasStreetRegister = !!data.hasStreetRegister;
  G.hasOldLetter = !!data.hasOldLetter;
  G.hasRopeRecords = !!data.hasRopeRecords;
  G.archiveUnlocked = new Set(
    Array.isArray(data.archive) ? data.archive.filter((v) => typeof v === 'string') : [],
  );

  /* v2：产业（待收不超过 daily×3，时间戳不能是 NaN / 负数） */
  G.assets = {};
  const savedAssets = plainObject(data.assets);
  for (const p of PROPERTIES) {
    const a = savedAssets[p.id];
    if (!a || typeof a !== 'object') continue;
    G.assets[p.id] = {
      bought: !!a.bought,
      pending: numIn(a.pending, 0, 0, p.daily * 3),
      lastTick: Math.max(0, num(a.lastTick, 0)),
    };
  }
  G.tutorialDone = !!data.tutorialDone;
  // 检查点留一份待用：main.js 读 G.savedCheckpoint 从任务中途续上
  G.savedCheckpoint = sanitizeCheckpoint(data.checkpoint);
  const wp = plainObject(data.waypoint);
  G.waypoint = Number.isFinite(num(wp.x, NaN)) && Number.isFinite(num(wp.z, NaN))
    ? { x: num(wp.x, 0), z: num(wp.z, 0) } : null;

  const quality = data.quality === 'low' || data.quality === 'medium' || data.quality === 'high'
    ? data.quality : null;
  const savedSens = data.sens == null ? null : numIn(data.sens, 1, 0.5, 2);
  const savedInvert = data.invertY == null ? null : !!data.invertY;
  if (quality || savedSens != null || savedInvert != null) {
    const cur = readSettings();
    writeSettings({
      quality: quality || cur.quality,
      sens: savedSens ?? cur.sens,
      invertY: savedInvert ?? cur.invertY,
    });
  }
  G.savedSettings = {
    quality,
    sens: savedSens,
    invertY: savedInvert,
  };

  const px = num(data.x, NaN);
  const pz = num(data.z, NaN);
  G.savedPlayer = {
    x: Number.isFinite(px) ? px : 0,
    z: Number.isFinite(pz) ? pz : 0,
    health: numIn(data.health, 100, 1, 100),
    armor: numIn(data.armor, 0, 0, 100),
    weapon: VALID_WEAPONS.has(data.weapon) ? data.weapon : 'fists',
  };
}

/** v1 → v2：只搬已知字段，其余补默认值 */
function migrateV1(old) {
  const d = { v: VERSION };
  for (const f of LEGACY_FIELDS) {
    if (old[f] !== undefined) d[f] = old[f];
  }
  d.assets = {};
  d.tutorialDone = false;
  d.checkpoint = null;
  const st = readSettings();
  d.quality = st.quality;
  d.sens = st.sens;
  d.invertY = st.invertY;
  d.waypoint = null;
  return d;
}

export function loadGame() {
  let d = null;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      // 单条坏档不能让玩家也失去可迁移的 v1
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.v === VERSION) d = parsed;
      } catch { /* 落到 v1 */ }
    }
  } catch { /* localStorage 被禁用 */ }

  if (!d) {
    try {
      const legacy = localStorage.getItem(LEGACY_KEY);
      if (!legacy) return false;
      let old = null;
      try { old = JSON.parse(legacy); } catch { return false; }
      if (!old || typeof old !== 'object' || old.v !== 1) return false;
      d = migrateV1(old);
      try { localStorage.setItem(KEY, JSON.stringify(d)); } catch { /* 写不进去就只在本局用 */ }
    } catch {
      return false;
    }
  }

  try {
    applySave(d);
    return true;
  } catch (e) {
    console.warn('[雾层九重] 读档失败', e);
    return false;
  }
}

export function hasSave() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.v === VERSION) return true;
      } catch { /* 坏档：再看 v1 */ }
    }
  } catch {
    return false;
  }
  try {
    return !!localStorage.getItem(LEGACY_KEY);
  } catch {
    return false;
  }
}

/** 只删 v2；v1 作为迁移源保留（不回滚玩家的旧档） */
export function clearSave() {
  try { localStorage.removeItem(KEY); } catch { /* 忽略 */ }
}
