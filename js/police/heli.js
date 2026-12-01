/* ============================================================
   police/heli.js — 警用直升机（3★ 起）
   ============================================================
   · 在玩家周围 48 米半径上盘旋，机头始终朝向玩家
   · 机腹探照灯（SpotLight）+ 半透明光锥；机身程序化放样，双叶主旋翼
   · 4★+ 会在看得见、且 70 米内点射（3 发一组，每 2.6 秒）
   · 通缉清零 6 秒后、或飞得太远 → 撤走（灯光 / 光锥 / 网格一并释放）
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { G, terrainHeightAt } from '../state.js';
import { loftY } from '../shapes.js';
import { clamp, damp } from '../core.js';
import { spawnBullet } from '../combat.js';
import { wantedPressure, isSearched, getLastKnownPos, policeCanSeePlayer } from '../wanted.js';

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

/** 机身涂装，与警车同一套深蓝 */
const BODY_DARK = 0x121826;
const BODY_MID = 0x1e283c;
const BODY_LIGHT = 0x2c3852;
const STRIPE_WHITE = 0xdbe5f4;
const GLASS = 0x0d1e30;

/** G.helis 数组（state.js 不声明也无妨：在这里惰性建立） */
function helis() {
  if (!G.helis) G.helis = [];
  return G.helis;
}

/** 放样体 → 单个 Mesh（loftY 不生成顶点色属性，不可开 vertexColors） */
function loftMesh(sections, color, sides = 14) {
  const geo = loftY(sections, sides);
  return new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    color, roughness: 0.44, metalness: 0.34, emissive: 0x050812,
  }));
}

/**
 * 程序化机身：气动放样主机身 + 一体化渐变尾梁 + 双发顶罩 + 四叶交叉主/尾旋翼 + 警灯与探照灯
 */
function buildHeliMesh() {
  const g = new THREE.Group();
  const matDark = new THREE.MeshStandardMaterial({ color: BODY_DARK, roughness: 0.50, metalness: 0.32 });
  const matLight = new THREE.MeshStandardMaterial({ color: BODY_LIGHT, roughness: 0.45, metalness: 0.30 });
  const matStripe = new THREE.MeshStandardMaterial({ color: STRIPE_WHITE, roughness: 0.42, metalness: 0.16 });
  const matIntake = new THREE.MeshStandardMaterial({ color: 0x090c12, roughness: 0.78, metalness: 0.25 });

  // 主机身：沿 +X（机头）到 -X（机尾）放样
  const fuselage = loftMesh([
    { y: -1.65, hw: 0.40, hd: 0.44 },
    { y: -0.95, hw: 0.72, hd: 0.88 },
    { y:  0.10, hw: 0.78, hd: 1.02 },
    { y:  1.15, hw: 0.68, hd: 0.88 },
    { y:  2.05, hw: 0.34, hd: 0.50 },
  ], BODY_MID, 14);
  fuselage.rotation.z = -Math.PI / 2;
  fuselage.position.y = 1.38;
  g.add(fuselage);

  // 机身两侧警用白条涂装
  const livery = new THREE.Mesh(new THREE.BoxGeometry(2.15, 0.16, 1.98), matStripe);
  livery.position.set(-0.15, 1.26, 0);
  g.add(livery);

  // 顶置双发涡轴引擎舱 + 进气口 + 尾喷管
  const cowling = new THREE.Mesh(new THREE.BoxGeometry(2.05, 0.42, 0.96), matLight);
  cowling.position.set(-0.35, 2.20, 0);
  g.add(cowling);
  for (const sz of [-0.28, 0.28]) {
    const intake = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.18, 0.36, 10), matIntake);
    intake.rotation.z = Math.PI / 2;
    intake.position.set(0.68, 2.22, sz);
    g.add(intake);
    const exhaust = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 0.40, 10), matDark);
    exhaust.rotation.z = Math.PI / 2;
    exhaust.position.set(-1.42, 2.22, sz);
    g.add(exhaust);
  }

  // 渐变尾梁（从机身尾部 x=-1.15 连续延伸至尾翼 x=-5.15）
  const boom = loftMesh([
    { y: -2.00, hw: 0.14, hd: 0.14 },
    { y: -0.40, hw: 0.20, hd: 0.20 },
    { y:  1.20, hw: 0.27, hd: 0.28 },
    { y:  2.00, hw: 0.32, hd: 0.35 },
  ], BODY_DARK, 10);
  boom.rotation.z = -Math.PI / 2;
  boom.position.set(-3.15, 1.56, 0);
  g.add(boom);

  // 后掠垂尾 + 水平安定翼 + 腹鳍
  const vFin = new THREE.Mesh(new THREE.BoxGeometry(0.76, 1.18, 0.11), matLight);
  vFin.position.set(-5.02, 2.02, 0);
  vFin.rotation.z = 0.28;
  g.add(vFin);
  const vStripe = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.18, 0.13), matStripe);
  vStripe.position.set(-5.10, 2.30, 0);
  vStripe.rotation.z = 0.28;
  g.add(vStripe);
  const hStab = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.06, 1.62), matDark);
  hStab.position.set(-4.65, 1.58, 0);
  g.add(hStab);

  // 包裹式座舱挡风玻璃
  const glassMat = new THREE.MeshStandardMaterial({
    color: GLASS, roughness: 0.08, metalness: 0.22, transparent: true, opacity: 0.74,
    emissive: 0x0a1e34, emissiveIntensity: 0.65,
  });
  const glass = new THREE.Mesh(new THREE.BoxGeometry(1.52, 0.68, 1.58), glassMat);
  glass.position.set(1.08, 1.68, 0);
  glass.rotation.z = -0.22;
  g.add(glass);

  // 机鼻前视红外光电转塔
  const flir = new THREE.Mesh(new THREE.SphereGeometry(0.20, 10, 8), matIntake);
  flir.position.set(1.88, 1.02, 0);
  g.add(flir);

  // 起落滑橇 + 斜撑杆 + 登机踏板
  const skidMat = new THREE.MeshStandardMaterial({ color: 0x0a0d14, roughness: 0.78, metalness: 0.35 });
  for (const sz of [-0.90, 0.90]) {
    const skid = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 3.6, 8), skidMat);
    skid.rotation.z = Math.PI / 2;
    skid.position.set(0.10, 0.04, sz);
    g.add(skid);
    const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.055, 0.38, 8), skidMat);
    tip.rotation.z = -0.78;
    tip.position.set(2.02, 0.16, sz);
    g.add(tip);
    for (const sx of [-0.95, 0.95]) {
      const strut = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.68, 0.075), skidMat);
      strut.position.set(sx, 0.36, sz * 0.72);
      strut.rotation.x = sz > 0 ? 0.32 : -0.32;
      g.add(strut);
    }
  }

  // 四叶交叉主旋翼 + 旋转虚影盘 + 桨毂轴柱
  const rotor = new THREE.Group();
  const bladeMat = new THREE.MeshStandardMaterial({ color: 0x0d1018, roughness: 0.52, metalness: 0.42 });
  const blade1 = new THREE.Mesh(new THREE.BoxGeometry(7.9, 0.045, 0.24), bladeMat);
  const blade2 = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.045, 7.9), bladeMat);
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.20, 0.24, 0.32, 12), bladeMat);
  const disc = new THREE.Mesh(
    new THREE.CircleGeometry(3.9, 24),
    new THREE.MeshBasicMaterial({
      color: 0x9ab0cc, transparent: true, opacity: 0.11, depthWrite: false, side: THREE.DoubleSide,
    }),
  );
  disc.rotation.x = -Math.PI / 2;
  rotor.add(blade1, blade2, hub, disc);
  rotor.position.set(0, 2.58, 0);
  g.add(rotor);

  // 交叉四叶尾旋翼 + 轴壳
  const tailRotor = new THREE.Group();
  const tr1 = new THREE.Mesh(new THREE.BoxGeometry(0.045, 1.24, 0.13), bladeMat);
  const tr2 = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.13, 1.24), bladeMat);
  const trHub = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.18, 8), bladeMat);
  trHub.rotation.x = Math.PI / 2;
  tailRotor.add(tr1, tr2, trHub);
  tailRotor.position.set(-5.10, 2.08, 0.16);
  g.add(tailRotor);

  // 机腹红蓝频闪警灯 + 尾灯
  const strobeRedMat = new THREE.MeshBasicMaterial({ color: 0xff2848, toneMapped: false });
  const strobeBlueMat = new THREE.MeshBasicMaterial({ color: 0x2e88ff, toneMapped: false });
  const strobeRed = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), strobeRedMat);
  strobeRed.position.set(-0.55, 0.74, 0.28);
  const strobeBlue = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), strobeBlueMat);
  strobeBlue.position.set(-0.55, 0.74, -0.28);
  const tailNav = new THREE.Mesh(new THREE.SphereGeometry(0.08, 6, 5), new THREE.MeshBasicMaterial({ color: 0xffe4b8, toneMapped: false }));
  tailNav.position.set(-5.26, 2.56, 0);
  g.add(strobeRed, strobeBlue, tailNav);

  /* 探照灯 + 半透明光锥 */
  const spot = new THREE.SpotLight(0xdfe9ff, 44, 95, 0.18, 0.5, 1.2);
  spot.position.set(0.65, 0.62, 0);
  spot.target.position.set(6.5, -22, 0);
  g.add(spot, spot.target);

  const coneGeo = new THREE.ConeGeometry(7.5, 26, 16, 1, true);
  coneGeo.translate(0, -13, 0);
  const cone = new THREE.Mesh(coneGeo, new THREE.MeshBasicMaterial({
    color: 0xdfe9ff, transparent: true, opacity: 0.055, depthWrite: false,
    side: THREE.DoubleSide, toneMapped: false,
  }));
  cone.position.set(0.65, 0.58, 0);
  cone.rotation.z = -0.24;
  g.add(cone);

  return { group: g, rotor, tailRotor, spot, cone, strobeRed, strobeBlue };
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
    strobeRed: parts.strobeRed,
    strobeBlue: parts.strobeBlue,
    isPoliceHeli: true,
    trackX: x - Math.cos(ang) * ORBIT_R,
    trackZ: z - Math.sin(ang) * ORBIT_R,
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
  const lkp = getLastKnownPos();

  for (let i = list.length - 1; i >= 0; i--) {
    const h = list[i];
    const dist = Math.hypot(h.x - p.x, h.z - p.z);
    const canSee = G.wanted > 0 && policeCanSeePlayer(h, p);

    /* ---- 撤离：通缉清零 6 秒后，或飞得太远 ---- */
    if (G.wanted <= 0) {
      h.idleTimer += dt;
      if (h.idleTimer >= DESPAWN_DELAY) { removeHeli(h, i); continue; }
    } else {
      h.idleTimer = 0;
    }
    if (dist > DESPAWN_DIST) { removeHeli(h, i); continue; }

    /* 从真实机位发现目标后才能跟踪；失去视线就绕已知位置搜索。 */
    const target = canSee ? p : lkp;
    if (target) {
      h.trackX = damp(h.trackX, target.x, 0.8, dt);
      h.trackZ = damp(h.trackZ, target.z, 0.8, dt);
    }
    h.orbit += ORBIT_W * dt;
    h.x = h.trackX + Math.cos(h.orbit) * ORBIT_R;
    h.z = h.trackZ + Math.sin(h.orbit) * ORBIT_R;

    // 高度：贴地 + 38 米，再叠一层慢速正弦（悬停修正感）
    const groundY = terrainHeightAt(h.x, h.z) ?? 0;
    h.targetY = groundY + ALT;
    h.y = damp(h.y, h.targetY + Math.sin(G.time * 0.42 + h.orbit) * 2.2, 1.6, dt);

    const wantAngle = Math.atan2(h.trackZ - h.z, h.trackX - h.x);
    let dA = wantAngle - h.angle;
    dA = Math.atan2(Math.sin(dA), Math.cos(dA));
    h.angle += dA * clamp(dt * 3.4, 0, 1);

    if (h.mesh) {
      h.mesh.position.set(h.x, h.y, h.z);
      h.mesh.rotation.set(0.06, -h.angle, Math.sin(h.orbit) * 0.05);
    }

    /* ---- 旋翼与频闪警灯 ---- */
    h.rotorSpin = (h.rotorSpin + dt * 34) % (Math.PI * 2);
    if (h.rotor) h.rotor.rotation.y = h.rotorSpin;
    if (h.tailRotor) h.tailRotor.rotation.x = h.rotorSpin * 1.7;
    if (h.strobeRed && h.strobeBlue) {
      const ph = Math.floor(G.time * 5.2) % 2;
      h.strobeRed.visible = ph === 0;
      h.strobeBlue.visible = ph === 1;
    }

    /* ---- 开火：只有 4★+ 的硬单位才打，且要看得见、够近 ---- */
    h.fireCd = Math.max(0, h.fireCd - dt);
    if (!pressure.heavy) { h.firing = 0; continue; }
    if (h.fireCd > 0 || !canSee || dist >= FIRE_RANGE) { h.firing = 0; continue; }
    h.firing = 1;
    h.fireCd = BURST_CD;
    fireBurst(h, p);
  }

  /* ---- 维持数量：还在被搜索时补到 pressure.heli 架 ---- */
  let live = 0;
  for (const h of list) if (h.mesh) live++;
  if (pressure.heli > live && lkp && isSearched()) spawnHeli(lkp);
}

/** 清场：被捕 / 进医院 / 通缉清零时把所有直升机拆掉 */
export function clearHelis() {
  const list = helis();
  for (let i = list.length - 1; i >= 0; i--) removeHeli(list[i], i);
  list.length = 0;
  G.helis = list;
}
