/* ============================================================
   save.js — localStorage 存档（v2）
   ============================================================
   v2 在 v1 的基础上补了：产业（assets）、教学单完成、检查点、
   画质 / 灵敏度 / Y 轴反转、自定路点、电台解锁。
   v1 存档不删：读的时候按已知字段映射成 v2，再写回 v2 槽位。
   ============================================================ */

import { G } from './state.js';

const KEY = 'wuchen.save.v2';
const LEGACY_KEY = 'wuchen.save.' + 'v' + 1;  // 旧档位名（迁移源）
const VERSION = 2;

/** 设置项的独立存储键（与 main.js / quality.js 共用同一份习惯） */
const SETTING_KEYS = { quality: 'gta-cq.quality', sens: 'gta-cq.sens', invertY: 'gta-cq.invertY' };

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

/** 检查点：只存最小可重放字段，深拷贝一份 */
function snapshotCheckpoint() {
  const cp = G.mission?.checkpoint;
  if (!cp) return null;
  return {
    step: cp.step | 0,
    hp: Number(cp.hp) || 100,
    armor: Number(cp.armor) || 0,
    ammo: { ...(cp.ammo || {}) },
    x: Number(cp.x) || 0,
    z: Number(cp.z) || 0,
    veh: cp.veh ?? null,
    chapter: Number(cp.chapter) || 0,
  };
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

/** 把一份已经规整成 v2 形状的数据灌进 G */
function applySave(d) {
  G.chapterIndex = d.chapterIndex ?? 0;
  G.money = d.money ?? 300;
  G.heat = d.heat ?? 0;
  G.wanted = d.wanted ?? 0;
  G.ammo = { pistol: 0, smg: 0, shotgun: 0, rifle: 0, sniper: 0, ...(d.ammo ?? {}) };
  G.radioIndex = d.radioIndex ?? 0;
  G.time = d.time ?? 0;
  G.timeOfDay = d.timeOfDay ?? 17.6;
  G.stats = { pedsHit: 0, carsStolen: 0, jobs: 0, resprays: 0, ...(d.stats ?? {}) };
  G.choices = d.choices ? { ...d.choices } : {};
  G.radioUnlocked = !!d.radioUnlocked;
  G.exposed = d.exposed ?? 0;
  G.sidequestsDone = d.sidequestsDone ?? 0;
  G.sidequestIds = Array.isArray(d.sidequestIds) ? d.sidequestIds.slice() : [];
  G.hasWorkerVoices = !!d.hasWorkerVoices;
  G.hasStreetRegister = !!d.hasStreetRegister;
  G.hasOldLetter = !!d.hasOldLetter;
  G.hasRopeRecords = !!d.hasRopeRecords;
  G.archiveUnlocked = new Set(Array.isArray(d.archive) ? d.archive : []);

  /* v2 */
  G.assets = {};
  for (const [id, a] of Object.entries(d.assets || {})) {
    if (!a || typeof a !== 'object') continue;
    G.assets[id] = {
      bought: !!a.bought,
      pending: Number(a.pending) || 0,
      lastTick: Number(a.lastTick) || 0,
    };
  }
  G.tutorialDone = !!d.tutorialDone;
  // 检查点留一份待用：任务侧（mission/checkpoint.js）读 G.savedCheckpoint 重放
  G.savedCheckpoint = d.checkpoint && typeof d.checkpoint === 'object' ? d.checkpoint : null;
  G.waypoint = d.waypoint && Number.isFinite(d.waypoint.x) && Number.isFinite(d.waypoint.z)
    ? { x: d.waypoint.x, z: d.waypoint.z } : null;

  if (d.quality || d.sens != null || d.invertY != null) {
    writeSettings({ quality: d.quality, sens: d.sens, invertY: d.invertY });
  }
  G.savedSettings = { quality: d.quality, sens: d.sens, invertY: !!d.invertY };

  G.savedPlayer = {
    x: d.x ?? 0,
    z: d.z ?? 0,
    health: d.health ?? 100,
    armor: d.armor ?? 0,
    weapon: d.weapon ?? 'fists',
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
  try {
    let d = null;
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.v === VERSION) d = parsed;
    }
    if (!d) {
      // 没有 v2：看看有没有 v1，能读就迁过来（v1 本身不删）
      const legacy = localStorage.getItem(LEGACY_KEY);
      if (!legacy) return false;
      const old = JSON.parse(legacy);
      if (!old || old.v !== 1) return false;
      d = migrateV1(old);
      try { localStorage.setItem(KEY, JSON.stringify(d)); } catch { /* 写不进去就只在本局用 */ }
    }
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
      const parsed = JSON.parse(raw);
      if (parsed && parsed.v === VERSION) return true;
    }
    return !!localStorage.getItem(LEGACY_KEY);
  } catch {
    return false;
  }
}

/** 只删 v2；v1 作为迁移源保留（不回滚玩家的旧档） */
export function clearSave() {
  try { localStorage.removeItem(KEY); } catch { /* 忽略 */ }
}
