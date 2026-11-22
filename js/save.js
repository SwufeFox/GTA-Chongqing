/* ============================================================
   save.js — localStorage 存档
   ============================================================ */

import { G } from './state.js';

const KEY = 'wuchen.save.v1';

export function saveGame() {
  const data = {
    v: 1,
    chapterIndex: G.chapterIndex,
    money: G.money,
    heat: G.heat,
    wanted: G.wanted,
    weapon: G.player?.weapon ?? 'fists',
    ammo: { ...G.ammo },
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
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(data));
    return true;
  } catch (e) {
    console.warn('[雾层九重] 存档失败', e);
    return false;
  }
}

export function loadGame() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    if (d.v !== 1) return false;
    G.chapterIndex = d.chapterIndex ?? 0;
    G.money = d.money ?? 300;
    G.heat = d.heat ?? 0;
    G.wanted = d.wanted ?? 0;
    G.ammo = { ...G.ammo, ...(d.ammo ?? {}) };
    G.radioIndex = d.radioIndex ?? 0;
    G.time = d.time ?? 0;
    G.timeOfDay = d.timeOfDay ?? 17.6;
    G.stats = { pedsHit: 0, carsStolen: 0, jobs: 0, resprays: 0, ...(d.stats ?? {}) };
    G.choices = d.choices ? { ...d.choices } : {};
    G.radioUnlocked = !!d.radioUnlocked;
    G.exposed = d.exposed ?? 0;
    G.sidequestsDone = d.sidequestsDone ?? 0;
    G.sidequestIds = d.sidequestIds || [];
    G.hasWorkerVoices = !!d.hasWorkerVoices;
    G.hasStreetRegister = !!d.hasStreetRegister;
    G.hasOldLetter = !!d.hasOldLetter;
    G.hasRopeRecords = !!d.hasRopeRecords;
    G.archiveUnlocked = new Set(d.archive || []);
    G.savedPlayer = { x: d.x, z: d.z, health: d.health, armor: d.armor, weapon: d.weapon };
    return true;
  } catch (e) {
    console.warn('[雾层九重] 读档失败', e);
    return false;
  }
}

export function hasSave() {
  try {
    return !!localStorage.getItem(KEY);
  } catch {
    return false;
  }
}

export function clearSave() {
  try { localStorage.removeItem(KEY); } catch { /* 忽略 */ }
}
