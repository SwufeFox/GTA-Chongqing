/* ============================================================
   police/heli.js — 警用直升机（3★ 起）
   ============================================================
   · 在玩家周围 48 米半径上盘旋，机头始终朝向玩家
   · 机腹探照灯（SpotLight）+ 半透明光锥；机身程序化放样，双叶主旋翼
   · 4★+ 会在看得见、且 70 米内点射（3 发一组，每 2.6 秒）
   · 通缉清零 6 秒后、或飞得太远 → 撤走（灯光 / 光锥 / 网格一并释放）
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { G, terrainHeightAt, lineOfSight } from '../state.js';
import { loftY } from '../shapes.js';
import { clamp, damp } from '../core.js';
import { spawnBullet } from '../combat.js';
import { wantedPressure, isSearched } from '../wanted.js';

const ORBIT_R = 48;            // 环绕半径
const ORBIT_W = 0.28;          // 环绕角速度（rad/s）
const ALT = 38;                // 离地高度
const SPAWN_DIST = 140;        // 刷新距离（水平）
const DESPAWN_DIST = 400;      // 超过这个距离直接撤
const DESPAWN_DELAY = 6;       // 通缉清零后多久撤
const FIRE_RANGE = 70;         // 开火距离
const BURST = 3;               // 每组弹数
const BURST_CD = 2.6;          // 两组之间
const SPREAD = 0.06;

/** 机身涂装（顶点色），与警车同一套深蓝 */
const BODY_DARK = 0x121826;
const BODY_MID = 0x1c2436;
const BODY_LIGHT = 0x2a3448;
const GLASS = 0x0d1a2a;

/** G.helis 数组（state.js 不声明也无妨：在这里惰性建立） */
function helis() {
  if (!G.helis) G.helis = [];
  return G.helis;
}

/** 顶点着色放样体 → 单个 Mesh（一次 draw call） */
function loftMesh(sections, color, sides = 12) {
  const geo = loftY(sections, sides);
  return new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    color, vertexColors: true, roughness: 0.62, metalness: 0.24,
  }));
}

/**
 * 程序化机身：放样主机身 + 尾梁 + 双叶主旋翼 + 尾旋翼 + 起落滑橇
 */
function buildHeliMesh() {
  const g = new THREE.Group();

  // 主机身：机头到机尾的连续轮廓
  const fuselage = loftMesh([
    { y: -0.55, hw: 0.55, hd: 0.85 },
    { y: 0.05, hw: 1.25, hd: 1.65 },
    { y: 0.95, hw: 1.20, hd: 1.55 },
    { y: 1.55, hw: 0.80, hd: 1.05 },
  ], BODY_MID, 14);
  fuselage.position.y = 1.35;
  g.add(fuselage);

  // 尾梁
  const boom = loftMesh([
    { y: 0.00, hw: 0.30, hd: 0.34 },
    { y: 0.00, hw: 0.16, hd: 0.20 },
  ], BODY_DARK, 8);
  boom.scale.set(1, 1, 1);
  boom.rotation.z = -Math.PI / 2;
  boom.position.set(-2.9, 1.5, 0);
  g.add(boom);

  // 垂尾 + 尾旋翼护圈
  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.16, 0.10), new THREE.MeshStandardMaterial({
    color: BODY_LIGHT, roughness: 0.6, metalness: 0.2,
  }));
  fin.position.set(-5.0, 2.0, 0);
  g.add(fin);

  // 座舱玻璃
  const glass = new THREE.Mesh(new THREE.BoxGeometry(1.55, 0.72, 1.55), new THREE.MeshStandardMaterial({
    color: GLASS, roughness: 0.06, metalness: 0.18, transparent: true, opacity: 0.72,
    emissive: 0x06101c, emissiveIntensity: 0.6,
  }));
  glass.position.set(1.05, 1.72, 0);
  g.add(glass);

  // 起落滑橇
  const skidMat = new THREE.MeshStandardMaterial({ color: 0x0a0d14, roughness: 0.8, metalness: 0.3 });
  for (const sz of [-0.85, 0.85]) {
    const skid = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 3.4, 6), skidMat);
    skid.rotation.z = Math.PI / 2;
    skid.position.set(0, 0.02, sz);
    g.add(skid);
    for (const sx of [-1.0, 1.0]) {
      const strut = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.55, 0.08), skidMat);
      strut.position.set(sx, 0.32, sz * 0.68);
      g.add(strut);
    }
  }

  // 主旋翼（双叶）：一根长桨叶 + 桨毂
  const rotor = new THREE.Group();
  const bladeMat = new THREE.MeshStandardMaterial({ color: 0x0e1119, roughness: 0.55, metalness: 0.4 });
  const blade = new THREE.Mesh(new THREE.BoxGeometry(7.6, 0.05, 0.26), bladeMat);
  rotor.add(blade);
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.22, 10), bladeMat);
  rotor.add(hub);
  rotor.position.y = 2.62;
  g.add(rotor);

  // 尾旋翼
  const tailRotor = new THREE.Mesh(new THREE.BoxGeometry(0.05, 1.15, 0.14), bladeMat);
  tailRotor.position.set(-5.0, 2.0, 0.16);
  g.add(tailRotor);

  /* 探照灯 + 半透明光锥 */
  const spot = new THREE.SpotLight(0xdfe9ff, 40, 90, 0.16, 0.5, 1.2);
  spot.position.set(0.4, 0.55, 0);
  spot.target.position.set(0.4 + 6, -22, 0);
  g.add(spot, spot.target);

  const coneGeo = new THREE.ConeGeometry(7.5, 26, 16, 1, true);
  coneGeo.translate(0, -13, 0);
  const cone = new THREE.Mesh(coneGeo, new THREE.MeshBasicMaterial({
    color: 0xdfe9ff, transparent: true, opacity: 0.055, depthWrite: false,
    side: THREE.DoubleSide, toneMapped: false,
  }));
  cone.position.set(0.4, 0.5, 0);
  cone.rotation.z = -0.24;
  g.add(cone);

  return { group: g, rotor, tailRotor, spot, cone };
}

/** 在玩家附近刷一架直升机 */
function spawnHeli(p) {
  const ang = Math.random() * Math.PI * 2;
  const x = p.x + Math.cos(ang) * SPAWN_DIST;
  const z = p.z + Math.sin(ang) * SPAWN_DIST;
  const parts = buildHeliMesh();
  if (G.scene) G.scene.add(parts.group);

  const heli = {
    mesh: parts.group,
    rotor: parts.rotor,
    tailRotor: parts.tailRotor,
    spot: parts.spot,
    cone: parts.cone,
    x, z,
    y: (terrainHeightAt(x, z) ?? 0) + ALT,
    angle: ang + Math.PI,
    orbit: ang,
    rotorSpin: 0,
    targetY: (terrainHeightAt(x, z) ?? 0) + ALT,
    firing: 0,
    fireCd: 4 + Math.random() * 3,
    idleTimer: 0,
  };
  helis().push(heli);
  return heli;
}

/** 拆一架：网格、灯光、光锥材质全部释放 */
function removeHeli(heli, index) {
  const m = heli.mesh;
  if (m) {
    m.parent?.remove(m);
    m.traverse((o) => {
      if (!o.isMesh) return;
      o.geometry?.dispose();
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const mat of mats) if (mat) mat.dispose();
    });
  }
  heli.spot?.dispose?.();
  heli.mesh = null;
  const list = helis();
  const i = index ?? list.indexOf(heli);
  if (i >= 0) list.splice(i, 1);
}

/** 3 发点射 */
function fireBurst(heli, p) {
  const dy = (p.y ?? 1.0) + 1.1 - (heli.y - 0.6);
  const len = Math.hypot(p.x - heli.x, dy, p.z - heli.z) || 1;
  const bx = (p.x - heli.x) / len, by = dy / len, bz = (p.z - heli.z) / len;
  for (let i = 0; i < BURST; i++) {
    spawnBullet(
      heli.x, heli.y - 0.6, heli.z,
      bx + (Math.random() - 0.5) * SPREAD * 2,
      by + (Math.random() - 0.5) * SPREAD,
      bz + (Math.random() - 0.5) * SPREAD * 2,
      8, 120, false,
      heli,
    );
  }
}

/**
 * 每帧：维持数量、盘旋、开火、撤离
 * @param dt 秒
 */
export function updateHelis(dt) {
  const p = G.player;
  const list = helis();
  if (!p) return;

  if (dt <= 0) return;

  const pressure = wantedPressure();

  for (let i = list.length - 1; i >= 0; i--) {
    const h = list[i];
    const dist = Math.hypot(h.x - p.x, h.z - p.z);

    /* ---- 撤离：通缉清零 6 秒后，或飞得太远 ---- */
    if (G.wanted <= 0) {
      h.idleTimer += dt;
      if (h.idleTimer >= DESPAWN_DELAY) { removeHeli(h, i); continue; }
    } else {
      h.idleTimer = 0;
    }
    if (dist > DESPAWN_DIST) { removeHeli(h, i); continue; }

    /* ---- 盘旋：以玩家为圆心转圈，机头朝玩家 ---- */
    h.orbit += ORBIT_W * dt;
    h.x = p.x + Math.cos(h.orbit) * ORBIT_R;
    h.z = p.z + Math.sin(h.orbit) * ORBIT_R;

    // 高度：贴地 + 38 米，再叠一层慢速正弦（悬停修正感）
    const groundY = terrainHeightAt(h.x, h.z) ?? 0;
    h.targetY = groundY + ALT;
    h.y = damp(h.y, h.targetY + Math.sin(G.time * 0.42 + h.orbit) * 2.2, 1.6, dt);

    // 机头/机身朝向玩家（rotateY 是顺时针，故取负）
    const wantAngle = Math.atan2(p.z - h.z, p.x - h.x) + Math.PI;
    let dA = wantAngle - h.angle;
    dA = Math.atan2(Math.sin(dA), Math.cos(dA));
    h.angle += dA * clamp(dt * 3.4, 0, 1);

    if (h.mesh) {
      h.mesh.position.set(h.x, h.y, h.z);
      h.mesh.rotation.set(0.06, -h.angle, Math.sin(h.orbit) * 0.05);
    }

    /* ---- 旋翼 ---- */
    h.rotorSpin = (h.rotorSpin + dt * 34) % (Math.PI * 2);
    if (h.rotor) h.rotor.rotation.y = h.rotorSpin;
    if (h.tailRotor) h.tailRotor.rotation.x = h.rotorSpin * 1.7;

    /* ---- 开火：只有 4★+ 的硬单位才打，且要看得见、够近 ---- */
    h.fireCd = Math.max(0, h.fireCd - dt);
    if (!pressure.heavy) { h.firing = 0; continue; }
    // 直升机在空中：从机身高度向玩家射线判定，楼顶/桥面上的人也能被打到
    const hEye = (h.y ?? terrainHeightAt(h.x, h.z)) + 1.0;
    const pEye = (p.y ?? terrainHeightAt(p.x, p.z)) + 1.2;
    const canSee = dist < FIRE_RANGE && lineOfSight(h.x, hEye, h.z, p.x, pEye, p.z);
    if (h.fireCd > 0 || !canSee) { h.firing = 0; continue; }
    h.firing = 1;
    h.fireCd = BURST_CD;
    fireBurst(h, p);
  }

  /* ---- 维持数量：还在被搜索时补到 pressure.heli 架 ---- */
  let live = 0;
  for (const h of list) if (h.mesh) live++;
  if (pressure.heli > live && isSearched()) spawnHeli(p);
}

/** 清场：被捕 / 进医院 / 通缉清零时把所有直升机拆掉 */
export function clearHelis() {
  const list = helis();
  for (let i = list.length - 1; i >= 0; i--) removeHeli(list[i], i);
  list.length = 0;
  G.helis = list;
}
