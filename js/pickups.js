/* ============================================================
   pickups.js — 街道拾取物（弹药、护甲、现金、急救包）
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, isDrivable, cellToWorld, terrainHeightAt } from './state.js';
import { makeRng, randRange } from './core.js';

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
  const start = G.player ? { x: G.player.x, z: G.player.z } : cellToWorld(58, 58);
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

  const y = terrainHeightAt(x, z) + 0.85;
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

    const d = Math.hypot(pk.x - p.x, pk.z - p.z);
    if (d < 1.9) {
      pk.taken = true;
      pk.mesh.visible = false;
      if (pk.kind === 'ammo') {
        G.ammo.pistol = Math.min(120, G.ammo.pistol + 18);
        G.ammo.smg = Math.min(240, G.ammo.smg + 40);
        G.ammo.shotgun = Math.min(40, G.ammo.shotgun + 6);
        G.audio?.sfx('pickup');
        showPickupToast('弹药箱', '手枪 +18 / 冲锋枪 +40 / 霰弹 +6');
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
