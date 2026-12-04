/* ============================================================
   save.js — localStorage 存档（v2）
   ============================================================
   v2 在 v1 的基础上补了：产业（assets）、教学单完成、检查点、
   画质 / 灵敏度 / Y 轴反转、自定路点、电台解锁。
   v1 存档不删：读的时候按已知字段映射成 v2，再写回 v2 槽位。
   ============================================================ */

import { AUTO_QUALITY_KEY, QUALITY_KEY, QUALITY_PRESETS } from './quality.js';

const KEY = 'wuchen.save.v2';
const LEGACY_KEY = 'wuchen.save.' + 'v' + 1;  // 旧档位名（迁移源）
const VERSION = 2;

const SETTING_KEYS = { sens: 'gta-cq.sens', invertY: 'gta-cq.invertY' };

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

const VALID_WEAPONS = new Set(['fists', 'pistol', 'smg', 'shotgun', 'rifle', 'sniper']);

/** 弹药：只保留已知枪械、整发、0..上限 */
function sanitizeAmmo(raw, ammoLimits) {
  const src = plainObject(raw);
  const out = {};
  for (const key of Object.keys(ammoLimits)) out[key] = intIn(src[key], 0, 0, ammoLimits[key]);
  return out;
}

/** 检查点：字段不全 / 越界 / 坐标损坏都丢弃，绝不让重放卡死 */
function sanitizeCheckpoint(raw, { chapters, ammoLimits }) {
  if (!raw || typeof raw !== 'object') return null;
  const chapter = intIn(raw.chapter, -1, -1, chapters.length - 1);
  const ch = chapters[chapter];
  if (!ch || !ch.objectives.length) return null;
  const x = num(raw.x, NaN);
  const z = num(raw.z, NaN);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  const angle = Number.isFinite(Number(raw.angle)) ? Number(raw.angle) : 0;
  const checkpoint = {
    step: intIn(raw.step, 0, 0, ch.objectives.length - 1),
    hp: numIn(raw.hp, 100, 1, 100),
    armor: numIn(raw.armor, 0, 0, 100),
    ammo: sanitizeAmmo(raw.ammo, ammoLimits),
    x,
    z,
    angle,
    veh: typeof raw.veh === 'string' ? raw.veh : null,
    chapter,
  };
  const y = num(raw.y, NaN);
  if (Number.isFinite(y)) checkpoint.y = y;
  if (ch.checkpointLayout) {
    const approach = ch.objectives.some((obj) => obj.entries?.some((entry) => entry.id === raw.approach));
    checkpoint.layout = intIn(raw.layout, 0, 0, ch.checkpointLayout);
    checkpoint.approach = approach ? raw.approach : null;
    checkpoint.witnessed = !!raw.witnessed;
    const search = plainObject(raw.search);
    const x = num(search.x, NaN), z = num(search.z, NaN);
    const stars = intIn(search.stars, 0, 0, 5);
    if (stars > 0 && Number.isFinite(x) && Number.isFinite(z)) {
      checkpoint.search = { x, z, stars, radius: numIn(search.radius, 60, 12, 180) };
    }
  }
  return checkpoint;
}

/** v1 里出现过的全部「已知字段」，迁移时只搬这些 */
const LEGACY_FIELDS = [
  'chapterIndex', 'money', 'heat', 'wanted', 'ammo', 'health', 'x', 'z', 'armor',
  'weapon', 'radioIndex', 'time', 'timeOfDay', 'stats', 'choices', 'radioUnlocked',
  'exposed', 'sidequestsDone', 'sidequestIds', 'hasWorkerVoices', 'hasStreetRegister',
  'hasOldLetter', 'hasRopeRecords', 'archive',
];

/* ---------- 读设置（存档里存一份，跨设备/清缓存后还在） ---------- */
function readSettings(getStorage) {
  const out = { quality: null, autoQuality: null, sens: 1, invertY: false };
  try {
    const storage = getStorage();
    const q = storage.getItem(QUALITY_KEY);
    if (Object.hasOwn(QUALITY_PRESETS, q)) out.quality = q;
    const auto = storage.getItem(AUTO_QUALITY_KEY);
    if (auto === '0' || auto === '1') out.autoQuality = auto === '1';
    const s = Number(storage.getItem(SETTING_KEYS.sens));
    if (Number.isFinite(s) && s > 0) out.sens = Math.min(2, Math.max(0.5, s));
    out.invertY = storage.getItem(SETTING_KEYS.invertY) === '1';
  } catch { /* 无存储权限：用默认值 */ }
  return out;
}

function writeSettings(getStorage, s) {
  if (!s) return;
  try {
    const storage = getStorage();
    if (s.quality) storage.setItem(QUALITY_KEY, s.quality);
    if (s.autoQuality != null) storage.setItem(AUTO_QUALITY_KEY, s.autoQuality ? '1' : '0');
    if (Number.isFinite(Number(s.sens))) {
      storage.setItem(SETTING_KEYS.sens, String(Math.min(2, Math.max(0.5, Number(s.sens)))));
    }
    storage.setItem(SETTING_KEYS.invertY, s.invertY ? '1' : '0');
  } catch { /* 忽略 */ }
}

/** 产业数据的纯数据副本（去掉可能的函数 / 引用） */
function snapshotAssets(assets) {
  const out = {};
  for (const [id, a] of Object.entries(assets || {})) {
    if (!a || typeof a !== 'object') continue;
    out[id] = {
      bought: !!a.bought,
      pending: Number(a.pending) || 0,
      lastTick: Number(a.lastTick) || 0,
    };
  }
  return out;
}

function saveGame(game, getStorage, catalog) {
  const st = readSettings(getStorage);
  const stationExit = game.transit?.savePosition();
  const data = {
    v: VERSION,
    chapterIndex: game.chapterIndex,
    money: game.money,
    heat: game.heat,
    wanted: game.wanted,
    weapon: game.player?.weapon ?? 'fists',
    ammo: { pistol: 0, smg: 0, shotgun: 0, rifle: 0, sniper: 0, ...(game.ammo || {}) },
    health: game.player?.health ?? 100,
    armor: game.player?.armor ?? 0,
    x: stationExit?.x ?? game.player?.x ?? 0,
    z: stationExit?.z ?? game.player?.z ?? 0,
    y: stationExit?.y ?? game.player?.inVehicle?.y ?? game.player?.y,
    radioIndex: game.radioIndex,
    time: game.time,
    timeOfDay: game.timeOfDay,
    stats: game.stats ? { ...game.stats } : { pedsHit: 0, carsStolen: 0, jobs: 0, resprays: 0 },
    choices: game.choices ? { ...game.choices } : {},
    radioUnlocked: !!game.radioUnlocked,
    exposed: game.exposed || 0,
    sidequestsDone: game.sidequestsDone || 0,
    sidequestIds: game.sidequestIds || [],
    hasWorkerVoices: !!game.hasWorkerVoices,
    hasStreetRegister: !!game.hasStreetRegister,
    hasOldLetter: !!game.hasOldLetter,
    hasRopeRecords: !!game.hasRopeRecords,
    archive: Array.from(game.archiveUnlocked instanceof Set ? game.archiveUnlocked : []),
    /* ---- v2 ---- */
    assets: snapshotAssets(game.assets),
    tutorialDone: !!game.tutorialDone,
    checkpoint: sanitizeCheckpoint(game.mission?.checkpoint, catalog),
    pendingDebrief: game.pendingDebrief ?? null,
    quality: st.quality,
    autoQuality: st.autoQuality,
    sens: st.sens,
    invertY: st.invertY,
    waypoint: game.waypoint ? { x: Number(game.waypoint.x) || 0, z: Number(game.waypoint.z) || 0 } : null,
  };
  try {
    getStorage().setItem(KEY, JSON.stringify(data));
    return true;
  } catch (e) {
    console.warn('[雾层九重] 存档失败', e);
    return false;
  }
}

/** Apply a v2 save to the supplied game, sanitizing persisted values. */
function applySave(game, d, getStorage, catalog) {
  const data = plainObject(d);
  // 章节指针可以等于章节总数，表示已通关。
  game.chapterIndex = intIn(data.chapterIndex, 0, 0, catalog.chapters.length);
  game.money = Math.max(0, Math.round(num(data.money, 300)));
  game.heat = Math.max(0, num(data.heat, 0));
  game.wanted = intIn(data.wanted, 0, 0, 5);
  game.ammo = sanitizeAmmo(data.ammo, catalog.ammoLimits);
  game.radioIndex = intIn(data.radioIndex, 0, 0, catalog.stationCount - 1);
  game.time = Math.max(0, num(data.time, 0));
  game.timeOfDay = ((num(data.timeOfDay, 17.6) % 24) + 24) % 24;
  game.stats = { pedsHit: 0, carsStolen: 0, jobs: 0, resprays: 0 };
  for (const [k, v] of Object.entries(plainObject(data.stats))) {
    const n = num(v, NaN);
    if (Number.isFinite(n)) game.stats[k] = Math.max(0, Math.round(n));
  }
  game.choices = {};
  for (const [k, v] of Object.entries(plainObject(data.choices))) {
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') game.choices[k] = v;
  }
  game.radioUnlocked = !!data.radioUnlocked;
  game.exposed = Math.max(0, Math.round(num(data.exposed, 0)));
  game.sidequestsDone = Math.max(0, Math.round(num(data.sidequestsDone, 0)));
  game.sidequestIds = Array.isArray(data.sidequestIds)
    ? data.sidequestIds.filter((v) => typeof v === 'string') : [];
  game.hasWorkerVoices = !!data.hasWorkerVoices;
  game.hasStreetRegister = !!data.hasStreetRegister;
  game.hasOldLetter = !!data.hasOldLetter;
  game.hasRopeRecords = !!data.hasRopeRecords;
  game.archiveUnlocked = new Set(
    Array.isArray(data.archive) ? data.archive.filter((v) => typeof v === 'string') : [],
  );

  /* v2：产业（待收不超过 daily×3，时间戳不能是 NaN / 负数） */
  game.assets = {};
  const savedAssets = plainObject(data.assets);
  for (const p of catalog.properties) {
    const a = savedAssets[p.id];
    if (!a || typeof a !== 'object') continue;
    game.assets[p.id] = {
      bought: !!a.bought,
      pending: numIn(a.pending, 0, 0, p.daily * 3),
      lastTick: Math.max(0, num(a.lastTick, 0)),
    };
  }
  game.tutorialDone = !!data.tutorialDone;
  // 章节控制器会用这份检查点接续未完成的任务。
  game.savedCheckpoint = sanitizeCheckpoint(data.checkpoint, catalog);
  const completed = catalog.chapters[game.chapterIndex - 1];
  const debrief = data.pendingDebrief;
  game.savedDebrief = completed && (debrief === 'result' || (debrief === 'choice' && completed.choiceAfter))
    ? debrief : null;
  const wp = plainObject(data.waypoint);
  game.waypoint = Number.isFinite(num(wp.x, NaN)) && Number.isFinite(num(wp.z, NaN))
    ? { x: num(wp.x, 0), z: num(wp.z, 0) } : null;

  const cur = readSettings(getStorage);
  const savedQuality = typeof data.quality === 'string' && Object.hasOwn(QUALITY_PRESETS, data.quality) ? data.quality : null;
  const quality = cur.quality ?? savedQuality;
  const autoQuality = cur.autoQuality ?? (typeof data.autoQuality === 'boolean' ? data.autoQuality : null);
  const savedSens = data.sens == null ? null : numIn(data.sens, 1, 0.5, 2);
  const savedInvert = data.invertY == null ? null : !!data.invertY;
  if (quality || autoQuality != null || savedSens != null || savedInvert != null) {
    writeSettings(getStorage, {
      quality,
      autoQuality,
      sens: savedSens ?? cur.sens,
      invertY: savedInvert ?? cur.invertY,
    });
  }
  game.savedSettings = {
    quality,
    autoQuality,
    sens: savedSens,
    invertY: savedInvert,
  };

  const px = num(data.x, NaN);
  const pz = num(data.z, NaN);
  game.savedPlayer = {
    x: Number.isFinite(px) ? px : 0,
    z: Number.isFinite(pz) ? pz : 0,
    y: num(data.y, undefined),
    health: numIn(data.health, 100, 1, 100),
    armor: numIn(data.armor, 0, 0, 100),
    weapon: VALID_WEAPONS.has(data.weapon) ? data.weapon : 'fists',
  };
}

/** v1 → v2：只搬已知字段，其余补默认值 */
function migrateV1(old, getStorage) {
  const d = { v: VERSION };
  for (const f of LEGACY_FIELDS) {
    if (old[f] !== undefined) d[f] = old[f];
  }
  d.assets = {};
  d.tutorialDone = false;
  d.checkpoint = null;
  const st = readSettings(getStorage);
  d.quality = st.quality;
  d.autoQuality = st.autoQuality;
  d.sens = st.sens;
  d.invertY = st.invertY;
  d.waypoint = null;
  return d;
}

function loadGame(game, getStorage, catalog) {
  let d = null;
  try {
    const raw = getStorage().getItem(KEY);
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
      const legacy = getStorage().getItem(LEGACY_KEY);
      if (!legacy) return false;
      let old = null;
      try { old = JSON.parse(legacy); } catch { return false; }
      if (!old || typeof old !== 'object' || old.v !== 1) return false;
      d = migrateV1(old, getStorage);
      try { getStorage().setItem(KEY, JSON.stringify(d)); } catch { /* 写不进去就只在本局用 */ }
    } catch {
      return false;
    }
  }

  try {
    applySave(game, d, getStorage, catalog);
    return true;
  } catch (e) {
    console.warn('[雾层九重] 读档失败', e);
    return false;
  }
}

function hasSave(getStorage) {
  try {
    const raw = getStorage().getItem(KEY);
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
    return !!getStorage().getItem(LEGACY_KEY);
  } catch {
    return false;
  }
}

export function createSaveStore(game, getStorage, catalog) {
  return {
    saveGame: () => saveGame(game, getStorage, catalog),
    loadGame: () => loadGame(game, getStorage, catalog),
    hasSave: () => hasSave(getStorage),
  };
}
