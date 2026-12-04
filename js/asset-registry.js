/* ============================================================
   asset-registry.js — 资产库总入口
   ------------------------------------------------------------
   四类资产库各自独立（枪械 / 人物 / 车辆 / 楼房原型），这里
   统一对外暴露「注册表」语义：
     · 按 id 取规格，按 id 取构建器
     · 按确定性哈希把「类别」映射到具体型号（街上跑的哪一辆、哪个路人）
     · 构建结果按 id 缓存，避免每次生成都重建几何
   运行时零网络请求：所有资产都是代码里的参数化几何。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { makeRng } from './core.js';
import { WEAPON_SPECS, buildWeapon, findWeapon } from './render/weapons-catalog.js';
import { PED_SPECS, buildPed, findPed } from './render/ped-catalog.js';
import { VEHICLE_SPECS, buildVehicleBody, findVehicle } from './render/vehicle-catalog.js';
import {
  CQ_ARCHETYPES, pickArchetype, buildArchetypeShell, archetypeStats,
} from './art/chongqing-architecture.js';

/* ============================================================
   确定性挑选
   ------------------------------------------------------------
   同一个 seed 永远挑到同一批型号：城市的「人潮与车流长什么样」
   在同一局里必须可复现，否则存档回放对不上。
   ============================================================ */

/** 把整数散列成 [0,1) 的稳定浮点数（FNV-1a 变体） */
export function hashUnit(seed, salt = 0) {
  let h = (seed ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (salt + 0x85ebca6b), 0xcc9e2d51) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x1b873593) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return h / 4294967296;
}

/** 从数组里按 seed 稳定取一个 */
export function pickByHash(list, seed, salt = 0) {
  if (!list.length) return null;
  return list[Math.floor(hashUnit(seed, salt) * list.length) % list.length];
}

/* ============================================================
   分类索引
   ============================================================ */

/** 类别 → 该类全部规格 */
function indexByKind(specs, kindKey) {
  const map = new Map();
  for (const spec of specs) {
    const kind = spec[kindKey];
    const list = map.get(kind);
    if (list) list.push(spec);
    else map.set(kind, [spec]);
  }
  return map;
}

const weaponsByKind = indexByKind(WEAPON_SPECS, 'kind');
const pedsByArchetype = indexByKind(PED_SPECS, 'archetype');
const vehiclesByClass = indexByKind(VEHICLE_SPECS, 'class');

/** 全部类别 id（顺序按规格表首次出现，保证可复现） */
export const WEAPON_KIND_IDS = [...weaponsByKind.keys()];
export const PED_ARCHETYPE_IDS = [...pedsByArchetype.keys()];
export const VEHICLE_CLASS_IDS = [...vehiclesByClass.keys()];

/* ============================================================
   规格查询
   ============================================================ */

export const WEAPONS = WEAPON_SPECS;
export const PEDS = PED_SPECS;
export const VEHICLES = VEHICLE_SPECS;
/* 具名导出：调用方按语义取，不用猜缩写 */
export { WEAPON_SPECS, PED_SPECS, VEHICLE_SPECS };
export { findWeapon, findPed, findVehicle, CQ_ARCHETYPES, archetypeStats };

export function weaponsOfKind(kind) { return weaponsByKind.get(kind) || []; }
export function pedsOfArchetype(archetype) { return pedsByArchetype.get(archetype) || []; }
export function vehiclesOfClass(cls) { return vehiclesByClass.get(cls) || []; }

/** 街景用「按类别随机取一款」：同一类别内不同型号混在同一股人流里 */
export function randomWeaponOfKind(kind, seed) { return pickByHash(weaponsOfKind(kind), seed, 11); }
export function randomPedOfArchetype(archetype, seed) { return pickByHash(pedsOfArchetype(archetype), seed, 23); }
export function randomVehicleOfClass(cls, seed) { return pickByHash(vehiclesOfClass(cls), seed, 37); }

/* ============================================================
   构建缓存
   ------------------------------------------------------------
   车辆与人物会被反复生成（每个路人、每辆车一份网格），所以按
   「型号 + 变体参数」缓存几何。缓存的是几何，不是 Object3D：
   网格实例各自持有自己的变换与动画状态。
   ============================================================ */

const geometryCache = new Map();
const CACHE_LIMIT = 320;

/** 缓存写满后清掉最旧的一半：几何缓存的价值随距离衰减，
    但不能因为一直开新车型就把内存吃光。 */
function cachePut(key, value) {
  if (geometryCache.size >= CACHE_LIMIT) {
    const drop = CACHE_LIMIT >> 1;
    let i = 0;
    for (const k of geometryCache.keys()) {
      geometryCache.delete(k);
      if (++i >= drop) break;
    }
  }
  geometryCache.set(key, value);
}

export function assetCacheSize() { return geometryCache.size; }
export function clearAssetCache() { geometryCache.clear(); }

/* ============================================================
   枪械
   ============================================================ */

/** 枪械模型：几何按型号缓存，材质共享 */
export function weaponModel(spec, opts = {}) {
  if (!spec) return null;
  const key = `w:${spec.id}:${opts.lod ? 1 : 0}`;
  let geo = geometryCache.get(key);
  if (!geo) {
    geo = buildWeapon(spec, opts);
    cachePut(key, geo);
  }
  return geo;
}

/* ============================================================
   人物
   ============================================================ */

/**
 * 路人模型。返回的 Group 与 npc.js 现有约定一致：
 * userData.body / arms / legs / guardGun / shirt / outfit / smoke。
 */
export function pedModel(spec, opts = {}) {
  if (!spec) return null;
  const key = `p:${spec.id}:${opts.lod ? 1 : 0}`;
  let geo = geometryCache.get(key);
  if (!geo) {
    geo = buildPed(spec, opts);
    cachePut(key, geo);
  }
  /* 缓存的是「构建结果模板」：每次要独立实例，
     否则两个路人会共用同一个 Group，动画会互相污染。 */
  return clonePed(geo);
}

/** 复制行人骨架：几何共享，节点与动画状态各自独立 */
function clonePed(template) {
  const g = new THREE.Group();
  const ud = template.userData;
  const body = ud.body.clone();
  const armL = ud.armL.clone(), armR = ud.armR.clone();
  const legL = ud.legL.clone(), legR = ud.legR.clone();
  g.add(body, armL, armR, legL, legR);
  g.userData.arms = [armL, armR];
  g.userData.legs = [legL, legR];
  g.userData.armL = armL;
  g.userData.armR = armR;
  g.userData.legL = legL;
  g.userData.legR = legR;
  g.userData.body = body;
  g.userData.shirt = ud.shirt;
  g.userData.outfit = ud.outfit;
  g.userData.smoke = ud.smoke;
  if (ud.guardGun) {
    const gun = ud.guardGun.clone();
    gun.visible = false;
    armR.add(gun);
    g.userData.guardGun = gun;
  }
  g.scale.copy(template.scale);
  return g;
}

/* ============================================================
   车辆
   ============================================================ */

/**
 * 车辆模型。返回 { group, parts }，parts 里的 wheels / wheelSlots /
 * glass / lights / doors 与 vehicle-model.js 的约定一致。
 */
export function vehicleModel(spec, opts = {}) {
  if (!spec) return null;
  const key = `v:${spec.id}:${opts.lod ? 1 : 0}`;
  let built = geometryCache.get(key);
  if (!built) {
    built = buildVehicleBody(spec, opts);
    cachePut(key, built);
  }
  /* 车身几何共享，但轮子必须是独立 InstancedMesh：
     每辆车的轮子转角、位移都不一样。 */
  const group = built.group.clone(true);
  const parts = { ...built.parts };
  if (built.parts.wheels) {
    const wheels = built.parts.wheels.clone();
    wheels.instanceMatrix = built.parts.wheels.instanceMatrix.clone();
    parts.wheels = wheels;
    group.add(wheels);
  }
  return { group, parts };
}

/* ============================================================
   楼房原型
   ============================================================ */

export { pickArchetype, buildArchetypeShell };

/* ============================================================
   汇总
   ============================================================ */

export function registryStats() {
  return {
    weapons: WEAPON_SPECS.length,
    weaponKinds: WEAPON_KIND_IDS.length,
    peds: PED_SPECS.length,
    pedArchetypes: PED_ARCHETYPE_IDS.length,
    vehicles: VEHICLE_SPECS.length,
    vehicleClasses: VEHICLE_CLASS_IDS.length,
    architectures: Object.keys(CQ_ARCHETYPES).length,
    cached: geometryCache.size,
  };
}

/** 让未使用的导入不至于被摇树（THREE 在这里只作为类型参照） */
export const _threeRef = THREE;
