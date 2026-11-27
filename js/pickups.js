/* ============================================================
   pickups.js — 街道拾取物（弹药、护甲、现金、急救包）
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, isDrivable, cellToWorld, surfaceHeightAt } from './state.js';
import { START_WORLD } from './mapdata.js';
import { makeRng, randRange } from './core.js';
import { AMMO_CEIL } from './economy.js';

const rng = makeRng(884422);
let group = null;

/** 在玩家出生点附近与城市各处生成拾取物（严格使用 120×90 地图与地形海拔） */
export function initPickups(scene, map) {
  // 重开一局：先摘掉旧的 Group（其中的网格由调用方 / 本函数回收），避免每局多挂一个空节点
  if (group?.parent) group.parent.remove(group);
  group = new THREE.Group();
  scene.add(group);
  G.pickups = [];

  // 阁楼附近：手枪弹药 + 现金 + 护甲 + 急救包
  const start = G.player ? { x: G.player.x, z: G.player.z } : { x: START_WORLD.x, z: START_WORLD.z };
  addPickup(start.x + 3, start.z + 2, 'ammo');
  addPickup(start.x - 4, start.z + 5, 'cash', 150);
  addPickup(start.x + 6, start.z - 6, 'armor');
  addPickup(start.x - 5, start.z - 4, 'medkit');

  // 散布在完整 120×90 山城各处陆地与路口
  for (let i = 0; i < 48; i++) {
    const cx = Math.floor(randRange(rng, 4, 116));
    const cy = Math.floor(randRange(rng, 4, 86));
    if (!isDrivable(cx, cy)) continue;
    const w = cellToWorld(cx, cy);
    const ox = randRange(rng, -8, 8);
    const oz = randRange(rng, -8, 8);
    const roll = rng();
    const kind = roll < 0.35 ? 'ammo' : roll < 0.60 ? 'cash' : roll < 0.80 ? 'armor' : 'medkit';
    addPickup(w.x + ox, w.z + oz, kind, kind === 'cash' ? 80 + Math.floor(rng() * 220) : 0);
  }
}

/** 按道具类型构建差异化 3D 拾取物（军用弹药箱 / 手提急救箱 / 凯夫拉护甲 / 捆扎现钞） */
export function addPickup(x, z, kind, value = 0) {
  if (!group) return null;

  const y = surfaceHeightAt(x, z) + 0.85;
  const item = new THREE.Group();
  const colors = { ammo: 0x3b4d2b, cash: 0x62ba6e, armor: 0x1e2c3e, medkit: 0xf4f7fb };
  const col = colors[kind] ?? 0xffffff;
  const mat = new THREE.MeshStandardMaterial({
    color: col, emissive: kind === 'medkit' ? 0x202630 : col, emissiveIntensity: kind === 'medkit' ? 0.35 : 0.45, roughness: 0.38, metalness: 0.12,
  });

  if (kind === 'cash') {
    const stackMat = mat;
    const bandMat = new THREE.MeshBasicMaterial({ color: 0xf2b21c, toneMapped: false });
    const s1 = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.18, 0.34), stackMat);
    const s2 = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.08, 0.32), stackMat);
    s2.position.set(0.02, 0.12, 0.01);
    s2.rotation.y = 0.08;
    const band = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.28, 0.36), bandMat);
    band.position.y = 0.03;
    item.add(s1, s2, band);
  } else if (kind === 'medkit') {
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.44, 0.30), mat);
    const handle = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.07, 0.07), new THREE.MeshStandardMaterial({ color: 0x2c3442, roughness: 0.6 }));
    handle.position.y = 0.25;
    const claspMat = new THREE.MeshStandardMaterial({ color: 0x9aa4b4, metalness: 0.7, roughness: 0.3 });
    for (const sx of [-0.18, 0.18]) {
      const cl = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.10, 0.33), claspMat);
      cl.position.set(sx, 0.10, 0);
      item.add(cl);
    }
    const crossMat = new THREE.MeshBasicMaterial({ color: 0xff2e4d, toneMapped: false });
    const c1 = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.09, 0.33), crossMat);
    const c2 = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.26, 0.33), crossMat);
    box.castShadow = true;
    item.add(box, handle, c1, c2);
  } else if (kind === 'armor') {
    const chest = new THREE.Mesh(new THREE.BoxGeometry(0.50, 0.56, 0.22), mat);
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.38, 0.25), new THREE.MeshStandardMaterial({ color: 0x161c26, roughness: 0.5 }));
    const rim = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.05, 0.24), new THREE.MeshBasicMaterial({ color: 0x3df0ff, toneMapped: false }));
    rim.position.y = -0.14;
    for (const sx of [-0.15, 0.15]) {
      const strap = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.16, 0.20), mat);
      strap.position.set(sx, 0.34, 0);
      item.add(strap);
    }
    chest.castShadow = true;
    item.add(chest, plate, rim);
  } else {
    const crate = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.36, 0.40), mat);
    const lid = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.08, 0.44), mat);
    lid.position.y = 0.20;
    const strip = new THREE.Mesh(new THREE.BoxGeometry(0.59, 0.08, 0.42), new THREE.MeshBasicMaterial({ color: 0xffb43d, toneMapped: false }));
    strip.position.y = 0.06;
    const handle = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.05, 0.06), new THREE.MeshStandardMaterial({ color: 0x1a1e26, metalness: 0.5 }));
    handle.position.y = 0.26;
    crate.castShadow = true;
    item.add(crate, lid, strip, handle);
  }

  item.position.set(x, y, z);
  group.add(item);

  const pk = { mesh: item, kind, value, x, z, y, taken: false, bob: rng() * 6.28 };
  G.pickups.push(pk);
  return pk;
}
/** 垂直门限（米）：脚底/轮底相对拾取物基准 y。同层差约 0.85，桥面最低 3 m */
export const PICKUP_Y_GATE = 2.0;

/**
 * 实际上在用的世界坐标。
 * player.y 是脚底（= surfaceHeightAt），上车后 updatePlayer 提前 return，
 * y/xz 停在上车前的地面；载具 v.y 是轮底贴地高度，和脚底同一基准。
 */
export function actorWorldPos(p) {
  const v = p?.inVehicle;
  if (v && Number.isFinite(v.x) && Number.isFinite(v.z)) {
    return { x: v.x, y: Number.isFinite(v.y) ? v.y : (p.y ?? 0), z: v.z };
  }
  return { x: p?.x ?? 0, y: Number.isFinite(p?.y) ? p.y : 0, z: p?.z ?? 0 };
}

/** 水平 reachXZ 内、且垂直差小于 PICKUP_Y_GATE 才算可捡。pk.y 优先，否则用 mesh */
export function canTakePickup(actorY, pk, ax, az, reachXZ = 1.9) {
  if (!pk || pk.taken) return false;
  if (!Number.isFinite(actorY) || !Number.isFinite(ax) || !Number.isFinite(az)) return false;
  const py = Number.isFinite(pk.y) ? pk.y
    : (Number.isFinite(pk.mesh?.position?.y) ? pk.mesh.position.y : NaN);
  if (!Number.isFinite(py) || !Number.isFinite(pk.x) || !Number.isFinite(pk.z)) return false;
  return Math.hypot(pk.x - ax, pk.z - az) < reachXZ && Math.abs(actorY - py) < PICKUP_Y_GATE;
}


/** 每帧：旋转 + 贴地起伏 + 拾取判定 */
export function updatePickups(dt) {
  const p = G.player;
  if (!p) return;
  for (const pk of G.pickups) {
    if (!pk.kind) continue;              // 街头现金（street.js 的 dropCash）由 updateStreetCash 负责
    if (pk.taken) continue;
    pk.bob += dt * 2.2;
    pk.mesh.rotation.y += dt * 1.6;
    pk.mesh.position.y = pk.y + Math.sin(pk.bob) * 0.14;

    const a = actorWorldPos(p);
    if (canTakePickup(a.y, pk, a.x, a.z)) {
      pk.taken = true;
      pk.mesh.visible = false;
      if (pk.kind === 'ammo') {
        G.ammo.pistol = Math.min(AMMO_CEIL.pistol, (G.ammo.pistol || 0) + 18);
        G.ammo.smg = Math.min(AMMO_CEIL.smg, (G.ammo.smg || 0) + 40);
        G.ammo.shotgun = Math.min(AMMO_CEIL.shotgun, (G.ammo.shotgun || 0) + 6);
        G.ammo.rifle = Math.min(AMMO_CEIL.rifle, (G.ammo.rifle || 0) + 24);
        G.ammo.sniper = Math.min(AMMO_CEIL.sniper, (G.ammo.sniper || 0) + 3);
        G.audio?.sfx('pickup');
        showPickupToast('弹药箱', '手枪+18 / 冲锋+40 / 霰弹+6 / 步枪+24');
      } else if (pk.kind === 'cash') {
        G.money += pk.value;
        G.audio?.sfx('pickup');
        showPickupToast('现金', `+$${pk.value}`);
      } else if (pk.kind === 'armor') {
        p.armor = Math.min(100, p.armor + 50);
        G.audio?.sfx('pickup');
        showPickupToast('防弹衣', '护甲 +50');
      } else if (pk.kind === 'medkit') {
        p.health = Math.min(100, p.health + 45);
        G.audio?.sfx('pickup');
        showPickupToast('急救包', '生命 +45');
      }
    }
  }
}

function showPickupToast(text, sub) {
  if (G.showToast) { G.showToast(text, sub); return; }
  const el = document.getElementById('toast');
  if (!el) return;
  el.innerHTML = text + (sub ? `<small>${sub}</small>` : '');
  el.classList.add('show');
}
