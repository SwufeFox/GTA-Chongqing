/* ============================================================
   jobs.js — 活儿
   GTA 的三件事在这里：
     1. 任务标记：开车进黄圈才接活，不自动开始
     2. 任务类型：追逐、拆车、伏击、护送、限时送达
     3. 副业：出租、赏金、横冲直撞 —— 随时能接，随时能停
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, cellToWorld, worldToCell, terrainHeightAt, surfaceHeightAt, isDrivable } from './state.js';
import { MAP_W, MAP_H, CELL_LAND, CELL_BRIDGE, LANDMARKS, START_CELL } from './mapdata.js';
import { Input, clamp, randRange, pick, makeRng } from './core.js';
import { createVehicle, removeVehicle } from './vehicles.js';
import { spawnPed, disposePed } from './npc.js';
import { setWeapon } from './player.js';
import * as Wanted from './wanted.js';
import { SHOP_POINTS, AMMO_CEIL } from './economy.js';
import { beginDrivingLeg, updateDrivingLeg } from './mission/driving-leg.js';
import { createRoadGuide, updateRoadGuide } from './mission/road-guide.js';
import { storySites } from './world/storysites.js';


const rng = makeRng(90210);

/* ============================================================
   标记
   ============================================================ */

let markerGroup = null;

/** 造一个 GTA 式的光柱标记 */
function makeMarker(color, radius = 3.2, height = 9) {
  const g = new THREE.Group();

  // 上窄下宽的光柱：没有顶沿，从任何角度都不会看成"托盘"
  const geo = new THREE.CylinderGeometry(radius * 0.22, radius * 0.9, height, 20, 1, true);
  const mat = new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 0.10,
    side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
    blending: THREE.AdditiveBlending,
  });
  const pillar = new THREE.Mesh(geo, mat);
  pillar.position.y = height / 2;
  g.add(pillar);

  // 地面圆环
  const ringGeo = new THREE.RingGeometry(radius * 0.82, radius, 28);
  const ringMat = new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 0.5,
    side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.08;
  g.add(ring);

  // 悬浮箭头
  const arrowGeo = new THREE.ConeGeometry(1.1, 2.4, 4);
  arrowGeo.rotateX(Math.PI);
  const arrowMat = new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 0.9, toneMapped: false, depthWrite: false,
  });
  const arrow = new THREE.Mesh(arrowGeo, arrowMat);
  arrow.position.y = height + 1.2;
  g.add(arrow);

  g.userData = { pillar, ring, arrow, height };
  return g;
}

/** 放一个标记到世界坐标（网格未建时安全跳过） */
function placeMarker(mesh, x, z) {
  if (!mesh) return;
  const y = surfaceHeightAt(x, z);
  mesh.position.set(x, y, z);
  mesh.visible = true;
}

/* ============================================================
   状态
   ============================================================ */

/** 任务标记（接下一单的地方） */
let missionMarker = null;
/** 任务进行中的 3D 光柱与拾取箱（首次接活按需创建，避免改动初始场景网格数） */
let objectiveBeacon = null;
let pickupCrate = null;
const targetIndicators = [];
const entranceBeacons = [];
let diamondGeo = null;
let diamondMatRed = null;
let diamondMatCyan = null;
/** 副业标记 */
const activityMarkers = [];
/** 横冲直撞光圈：结束/离开后要重新走进才再次触发（防止原地无限重开） */
let rampageArmed = true;
/** 枪店标记（青色，按 E 开面板） */
const shopMarkers = [];

function ensureObjectiveVisuals() {
  if (!markerGroup) return;
  if (!objectiveBeacon) {
    objectiveBeacon = makeMarker(0xffd23d, 2.8, 12);
    objectiveBeacon.visible = false;
    markerGroup.add(objectiveBeacon);
  }
  if (!pickupCrate) {
    const g = new THREE.Group();
    const box = new THREE.Group();
    const fabric = new THREE.MeshStandardMaterial({ color: 0x39433b, roughness: 0.86 });
    const strap = new THREE.MeshStandardMaterial({ color: 0x191d19, roughness: 0.72 });
    const bag = new THREE.Mesh(new THREE.BoxGeometry(0.67, 0.33, 0.38), fabric);
    bag.position.y = 0.17;
    box.add(bag);
    for (const x of [-0.21, 0.21]) {
      const band = new THREE.Mesh(new THREE.BoxGeometry(0.062, 0.35, 0.394), strap);
      band.position.set(x, 0.175, 0);
      box.add(band);
    }
    const handle = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.052, 0.054), strap);
    handle.position.y = 0.36;
    box.add(handle);
    g.add(box);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffd23d, transparent: true, opacity: 0.65,
      side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(1.4, 1.9, 24), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.08;
    g.add(ring);
    g.userData = { ring };
    g.visible = false;
    markerGroup.add(g);
    pickupCrate = g;
  }
  if (!diamondGeo) {
    diamondGeo = new THREE.OctahedronGeometry(0.42, 0);
    diamondMatRed = new THREE.MeshBasicMaterial({ color: 0xff4766, toneMapped: false, transparent: true, opacity: 0.92 });
    diamondMatCyan = new THREE.MeshBasicMaterial({ color: 0x3df0ff, toneMapped: false, transparent: true, opacity: 0.92 });
  }
}

function setBeaconColor(hex) {
  if (!objectiveBeacon) return;
  const ud = objectiveBeacon.userData;
  ud.pillar.material.color.setHex(hex);
  ud.ring.material.color.setHex(hex);
  ud.arrow.material.color.setHex(hex);
}

function placeInteractionMarker(x, z, color) {
  if (!objectiveBeacon) return;
  setBeaconColor(color);
  const { pillar, arrow } = objectiveBeacon.userData;
  pillar.visible = false;
  arrow.scale.setScalar(0.36);
  objectiveBeacon.userData.height = 0.24;
  placeMarker(objectiveBeacon, x, z);
}

function clearObjectiveVisuals() {
  if (objectiveBeacon) {
    const { pillar, arrow } = objectiveBeacon.userData;
    objectiveBeacon.visible = false;
    pillar.visible = true;
    arrow.scale.setScalar(1);
    objectiveBeacon.userData.height = 12;
  }
  if (pickupCrate) pickupCrate.visible = false;
  for (const beacon of entranceBeacons) beacon.visible = false;
  while (targetIndicators.length) {
    const m = targetIndicators.pop();
    m.parent?.remove(m);
  }
}

function syncTargetIndicators(t) {
  if (!markerGroup) return;
  const entries = [];
  const obj = G.currentObjective?.obj;
  if (obj) {
    if (missionEscort && !missionEscort.destroyed && missionEscort.hp > 0) {
      entries.push({ x: missionEscort.x, y: (missionEscort.y ?? terrainHeightAt(missionEscort.x, missionEscort.z)) + 3.1, z: missionEscort.z, cyan: true });
    }
    if (missionVeh && !missionVeh.destroyed && missionVeh.hp > 0) {
      entries.push({ x: missionVeh.x, y: (missionVeh.y ?? terrainHeightAt(missionVeh.x, missionVeh.z)) + 2.8, z: missionVeh.z, cyan: false });
    }
    for (const v of missionTargets) {
      if (v && !v.destroyed && v.hp > 0) {
        entries.push({ x: v.x, y: (v.y ?? terrainHeightAt(v.x, v.z)) + (v.spec?.h ?? 1.9) + 1.05, z: v.z, cyan: false });
      }
    }
    if (obj.type === 'destroy' || obj.type === 'waves') {
      for (const n of G.npcs) {
        if (n.isGuard && !n.isCop && !n.dead) {
          entries.push({ x: n.x, y: (n.mesh?.position.y ?? terrainHeightAt(n.x, n.z)) + 2.45, z: n.z, cyan: false });
        }
      }
    }
  }
  if (!entries.length && !targetIndicators.length) return;
  ensureObjectiveVisuals();
  while (targetIndicators.length < entries.length) {
    const m = new THREE.Mesh(diamondGeo, diamondMatRed);
    markerGroup.add(m);
    targetIndicators.push(m);
  }
  while (targetIndicators.length > entries.length) {
    const m = targetIndicators.pop();
    m.parent?.remove(m);
  }
  const bob = Math.sin(t * 4.2) * 0.18;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i], m = targetIndicators[i];
    m.material = e.cyan ? diamondMatCyan : diamondMatRed;
    m.position.set(e.x, e.y + bob, e.z);
    m.rotation.y = t * 2.2;
  }
}

/* ============================================================
   初始化
   ============================================================ */

/** 构建街头浮枪的立体武器剪影（替代占位绿方块） */
function makePickupGunModel(kind) {
  const grp = new THREE.Group();
  const bodyMat = new THREE.MeshBasicMaterial({ color: 0x9dff6b, transparent: true, opacity: 0.92, toneMapped: false });
  const accentMat = new THREE.MeshBasicMaterial({ color: 0x3df0ff, transparent: true, opacity: 0.95, toneMapped: false });
  const add = (w, h, d, x, y, z, mat = bodyMat, rx = 0) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y, z);
    if (rx) m.rotation.x = rx;
    grp.add(m);
  };
  if (kind === 'pistol') {
    add(0.08, 0.08, 0.42, 0, 0.04, 0.04);
    add(0.06, 0.18, 0.09, 0, -0.07, -0.09, bodyMat, 0.24);
    add(0.03, 0.03, 0.08, 0, 0.10, 0.18, accentMat);
  } else if (kind === 'shotgun') {
    add(0.09, 0.10, 0.92, 0, 0.03, 0.06);
    add(0.08, 0.06, 0.34, 0, -0.04, 0.16, accentMat);
    add(0.07, 0.14, 0.32, 0, -0.04, -0.36, bodyMat, 0.18);
  } else {
    // smg / rifle / sniper
    const len = kind === 'sniper' ? 1.05 : kind === 'rifle' ? 0.88 : 0.66;
    add(0.09, 0.11, len, 0, 0.03, 0.04);
    add(0.05, 0.24, 0.08, 0, -0.11, 0.06, accentMat, -0.20);
    add(0.06, 0.16, 0.08, 0, -0.09, -0.14, bodyMat, 0.22);
    add(0.05, 0.05, 0.14, 0, 0.11, 0.02, accentMat);
  }
  return grp;
}

export function initJobs(scene) {
  markerGroup = new THREE.Group();
  scene.add(markerGroup);
  rampageArmed = true;

  missionMarker = makeMarker(0xffd23d, 2.4, 6);
  missionMarker.visible = false;
  markerGroup.add(missionMarker);

  // 三个副业点：夜总会门口（出租调度）、警局门口（赏金）、工地面（横冲直撞）
  const spots = [
    { id: 'taxi', x: 61, y: 49, color: 0xf2b21c },       // 渝中，夜总会附近
    { id: 'vigilante', x: 66, y: 62, color: 0x3d8bff },  // 警局门口
    { id: 'rampage', x: 90, y: 74, color: 0xc45bff },    // 南山，调度中心附近
  ];
  for (const s of spots) {
    const w = cellToWorld(s.x, s.y);
    const m = makeMarker(s.color, 1.6, 4.5);
    placeMarker(m, w.x, w.z);
    m.userData.kind = s.id;
    markerGroup.add(m);
    activityMarkers.push(m);
  }

  // 两家枪店：青色光柱，走近按 E 开面板（economy.js）
  for (const sp of SHOP_POINTS) {
    const w = cellToWorld(sp.cx, sp.cy);
    const m = makeMarker(0x3df0ff, 1.9, 6.0);
    placeMarker(m, w.x, w.z);
    m.userData.kind = sp.id;
    m.userData.shop = true;
    markerGroup.add(m);
    shopMarkers.push(m);
  }

  // 街上的武器点（GTA 的 3D 浮枪）
  for (const wsp of WEAPON_SPAWNS) {
    const w = cellToWorld(wsp.cx, wsp.cy);
    const g = new THREE.Group();
    const box = makePickupGunModel(wsp.weapon);
    box.position.y = 0.9;
    g.add(box);

    const ringGeo = new THREE.RingGeometry(1.4, 1.8, 20);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x9dff6b, transparent: true, opacity: 0.45,
      side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.08;
    g.add(ring);

    const innerGeo = new THREE.RingGeometry(0.65, 0.85, 20);
    const innerMat = new THREE.MeshBasicMaterial({
      color: 0x3df0ff, transparent: true, opacity: 0.52,
      side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
    });
    const inner = new THREE.Mesh(innerGeo, innerMat);
    inner.rotation.x = -Math.PI / 2;
    inner.position.y = 0.09;
    g.add(inner);

    placeMarker(g, w.x, w.z);
    g.userData = { box, ring };
    markerGroup.add(g);
    wsp.mesh = g;
    wsp.cooldown = 0;
    wsp.x = w.x;
    wsp.z = w.z;
  }
}

/** 街上的武器点 */
const anchorCell = (id, dx = 0, dy = 0) => {
  if (id === 'spawn') return { cx: START_CELL.cx + dx, cy: START_CELL.cy + dy };
  const landmark = LANDMARKS.find((l) => l.id === id);
  if (!landmark) throw new Error(`Unknown landmark ${id}`);
  return { cx: landmark.cx + dx, cy: landmark.cy + dy };
};
const WEAPON_SPAWNS = [
  { id: 'pistol', ...anchorCell('spawn'), weapon: 'pistol', ammo: 36 },
  { id: 'smg', ...anchorCell('market'), weapon: 'smg', ammo: 120 },
  { id: 'shotgun', ...anchorCell('club'), weapon: 'shotgun', ammo: 24 },
  { id: 'smg2', ...anchorCell('depot'), weapon: 'smg', ammo: 120 },
  { id: 'pistol2', ...anchorCell('radio'), weapon: 'pistol', ammo: 36 },
  { id: 'shotgun2', ...anchorCell('coastguard'), weapon: 'shotgun', ammo: 24 },
];

/**
 * 把世界坐标吸附到最近可行驶格（陆地或桥面）的中心。
 * 任务车生成在楼里会被撞毁 / 卡住。
 */
export function snapToRoad(x, z) {
  const map = G.map;
  if (!map) return { x, z };
  const c = worldToCell(x, z);
  let best = null, bd = 1e9;
  for (let r = 0; r <= 6; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const nx = c.cx + dx, ny = c.cy + dy;
        if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
        const i = ny * MAP_W + nx;
        const cell = map.cells[i];
        if ((cell === CELL_LAND || cell === CELL_BRIDGE) && map.road[i]) {
          const d = dx * dx + dy * dy;
          if (d < bd) { bd = d; best = { x: nx, z: ny }; }
        }
      }
    }
    if (best) break;
  }
  if (!best) return { x, z };
  return cellToWorld(best.x, best.z);
}

/**
 * 该点是否不在任何建筑 / 道具盒里（留 0.5 米余量）。
 * 任务守卫按坐标直接生成，落进楼里就既看不到也打不死 → 目标永远完不成。
 */
function clearOfWalls(x, z, pad = 0.5) {
  if (!G.colliders) return true;
  for (const b of G.colliders.query(x, z, pad)) {
    if ((b.h ?? 0) <= 1.5) continue;          // 低矮道具不算「楼」
    if (x > b.x - b.hw - pad && x < b.x + b.hw + pad &&
        z > b.z - b.hd - pad && z < b.z + b.hd + pad) return false;
  }
  return true;
}

/** Keep interaction points outside building shells and on reachable land. */
function publicStoryPoint(point) {
  if (!G.map) return point;
  const clear = (x, z) => {
    const cell = worldToCell(x, z);
    if (!isDrivable(cell.cx, cell.cy)) return false;
    const y = surfaceHeightAt(x, z);
    const blockers = G.colliders?.query(x, z, 0.85);
    return !blockers?.some((b) => y + 0.25 < b.h && y + 1.8 > (b.baseY ?? -Infinity)
      && Math.abs(x - b.x) < b.hw + 0.8 && Math.abs(z - b.z) < b.hd + 0.8);
  };
  if (clear(point.x, point.z)) return point;
  for (let r = 4; r <= 48; r += 4) {
    for (let a = 0; a < 16; a++) {
      const angle = a * Math.PI / 8;
      const x = point.x + r * Math.cos(angle), z = point.z + r * Math.sin(angle);
      if (clear(x, z)) return { x, z };
    }
  }
  return snapToRoad(point.x, point.z);
}

/** 守卫落点：原位 → 同心环找空地 → 退回最近路面 */
function guardSpawnSpot(x, z) {
  if (clearOfWalls(x, z)) return { x, z };
  for (let ring = 3; ring <= 15; ring += 3) {
    for (let i = 0; i < 8; i++) {
      const ang = (i / 8) * Math.PI * 2 + ring * 0.13;
      const nx = x + Math.cos(ang) * ring;
      const nz = z + Math.sin(ang) * ring;
      if (clearOfWalls(nx, nz)) return { x: nx, z: nz };
    }
  }
  return snapToRoad(x, z);
}

/* ============================================================
   任务标记（主线）
   ============================================================ */

/**
 * 显示下一单的接活点
 * @param chapter 章节数据（需要 chapter.start = {cx, cy}）
 */
export function setMissionMarker(chapter) {
  if (!missionMarker || !chapter?.start) { if (missionMarker) missionMarker.visible = false; return; }
  const w = publicStoryPoint(cellToWorld(chapter.start.cx, chapter.start.cy));
  placeMarker(missionMarker, w.x, w.z);
  G.jobMarker = { x: w.x, z: w.z, chapter };
}

export function clearMissionMarker() {
  if (missionMarker) missionMarker.visible = false;
  G.jobMarker = null;
}

/* ============================================================
   副业：出租 / 赏金 / 横冲直撞
   ============================================================ */

/**
 * 开始副业
 * @param kind 'taxi' | 'vigilante' | 'rampage'
 */
export function startActivity(kind) {
  if (G.activity && !G.activity.done) return false;
  // 主线目标进行中不接副业：两套标记 / 计时 / 黑屏状态会互相打架
  if (G.currentObjective) { showToast('主线优先', '先做完这一单'); return false; }

  if (kind === 'taxi') return startTaxi();
  if (kind === 'vigilante') return startVigilante();
  if (kind === 'rampage') return startRampage();
  return false;
}

/** 释放副业光柱的几何体 / 材质（每次开张都会新建一组） */
function disposeMarker(m) {
  if (!m) return;
  m.parent?.remove(m);
  m.traverse?.((o) => {
    if (!o.isMesh) return;
    o.geometry?.dispose();
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const mat of mats) mat?.dispose();
  });
  m.visible = false;
}

export function stopActivity(reason = '') {
  const a = G.activity;
  if (!a) return;
  if (a.marker) {
    a.marker.visible = false;
    disposeMarker(a.marker);
  }
  // 玩家可能抢了副业目标车：不能连人带车一起删除
  if (a.targetVeh && a.targetVeh !== G.player?.inVehicle) {
    removeVehicle(a.targetVeh);
  }
  G.activity = null;
  G.activityText = '';
  G.rampageKills = 0;
  // 主线目标自己的标记 / 停电由 clearObjective / beginObjective 管理
  if (!G.currentObjective) {
    G.markers = [];
    G.blackout = false;
  }
  if (reason) showToast(reason.title, reason.sub);
}

/* ---------------- 出租 ---------------- */

function startTaxi() {
  const p = G.player;
  const car = p.inVehicle;
  if (!car || car.type !== 'taxi') {
    showToast('要开出租车', '找一辆黄色的车');
    return false;
  }
  G.activity = {
    kind: 'taxi',
    fare: 0,
    maxFares: 6,
    total: 0,
    timer: 0,
    limit: 0,
    dest: null,
    marker: makeMarker(0xf2b21c, 2.4, 7),
  };
  markerGroup.add(G.activity.marker);
  nextFare();
  showToast('开始拉客', '把乘客送到黄圈');
  return true;
}

function nextFare() {
  const a = G.activity;
  if (!a) return;
  a.fare++;
  if (a.fare > a.maxFares) {
    const total = a.total;
    stopActivity({ title: '收工', sub: `这一趟赚了 $${total}` });
    return;
  }
  // 目的地：玩家 200~500 米外的路口
  const p = G.player;
  let best = null, guard = 0;
  while (guard++ < 60) {
    const rp = G.city.randomRoadPoint();
    if (!rp) break;
    const d = Math.hypot(rp.x - p.x, rp.z - p.z);
    if (d > 200 && d < 520) { best = rp; break; }
  }
  if (!best) { stopActivity({ title: '没找到客人', sub: '' }); return; }

  a.dest = best;
  // 时限按距离给：约 1 米 0.09 秒，最少 32 秒
  const dist = Math.hypot(best.x - p.x, best.z - p.z);
  a.limit = Math.max(32, dist * 0.09);
  a.timer = a.limit;
  placeMarker(a.marker, best.x, best.z);
  a.marker.visible = true;
  G.markers = [{ x: best.x, z: best.z, color: '#ffd23d' }];
  G.activityText = `的士 ${a.fare}/${a.maxFares} · 送乘客`;
}

/* ---------------- 赏金（治安） ---------------- */

function startVigilante() {
  const p = G.player;
  const car = p.inVehicle;
  if (!car || !car.isPolice) {
    showToast('要开警车', '警局门口有一辆');
    return false;
  }
  G.activity = {
    kind: 'vigilante',
    wave: 0,
    maxWaves: 5,
    total: 0,
    targetVeh: null,
    marker: makeMarker(0x3d8bff, 2.6, 7),
    limit: 0,
    timer: 0,
  };
  markerGroup.add(G.activity.marker);
  nextVigilanteWave();
  showToast('开始赏金', '撞毁或打爆目标车辆');
  return true;
}

function nextVigilanteWave() {
  const a = G.activity;
  if (!a) return;
  a.wave++;
  if (a.wave > a.maxWaves) {
    stopActivity({ title: '赏金结清', sub: `一共 $${a.total}` });
    return;
  }
  const p = G.player;
  // 生成目标车：100~200 米外的路上
  let spot = null, guard = 0;
  while (guard++ < 60) {
    const rp = G.city.randomRoadPoint();
    if (!rp) break;
    const d = Math.hypot(rp.x - p.x, rp.z - p.z);
    if (d > 100 && d < 240) { spot = rp; break; }
  }
  if (!spot) { stopActivity({ title: '目标跑了', sub: '' }); return; }

  const v = createVehicle(pick(rng, ['sports', 'sedan', 'van']), spot.x, spot.z, rng() * Math.PI * 2);
  v.driver = 'ai';
  v.isCriminal = true;
  v.hp = 90;
  G.vehicles.push(v);
  a.targetVeh = v;
  a.limit = 70;
  a.timer = a.limit;
  G.markers = [{ x: spot.x, z: spot.z, color: '#ff3355' }];
  G.activityText = `赏金 ${a.wave}/${a.maxWaves} · 目标在雷达上`;
}

/* ---------------- 横冲直撞 ---------------- */

function startRampage() {
  const p = G.player;
  if (!p) return false;
  const need = 12;
  const limit = 45;
  G.activity = {
    kind: 'rampage',
    kills: 0,
    need,
    total: 0,
    timer: limit,
    limit,
    marker: null,
  };
  G.rampageKills = 0;
  // 给一把枪和子弹，不然没法打
  if ((G.ammo.smg || 0) < 80) G.ammo.smg = Math.min(AMMO_CEIL.smg, 180);
  if (p.weapon === 'fists' || p.weapon === 'pistol') {
    setWeapon(p, 'smg');
    showToast('拿到冲锋枪', '横冲直撞开始');
  } else {
    showToast('横冲直撞', `${limit} 秒内放倒 ${need} 个`);
  }
  // 街头屠杀：直接抬到 1★（满街开枪本身就是报案，不依赖某个目击者）
  Wanted.raiseStars(1, p.x, p.z);
  return true;
}

/* ============================================================
   每帧更新
   ============================================================ */

export function updateJobs(dt) {
  const p = G.player;
  if (!p || G.mode !== 'play') return;

  // 标记动画
  if (markerGroup) {
    const t = G.time;
    for (const child of markerGroup.children) {
      if (!child.visible) continue;
      const ud = child.userData;
      if (ud.arrow) {
        ud.arrow.rotation.y = t * 1.6;
        ud.arrow.position.y = ud.height + 1.2 + Math.sin(t * 2.4) * 0.4;
      }
      if (ud.ring) {
        ud.ring.material.opacity = 0.4 + Math.sin(t * 2.2) * 0.14;
      }
    }
    syncTargetIndicators(t);
  }

  // 主任务标记：开车进圈就接活
  if (G.jobMarker) {
    const d = Math.hypot(p.x - G.jobMarker.x, p.z - G.jobMarker.z);
    if (d >= 4.5) G.markerLock = false;
    else if (!G.markerLock) {
      const ch = G.jobMarker.chapter;
      G.markerLock = true;
      clearMissionMarker();
      G.onReachMarker?.(ch);
      return;
    }
  }

  // 副业标记
  if (!G.activity) {
    const px = p.inVehicle ? p.inVehicle.x : p.x;
    const pz = p.inVehicle ? p.inVehicle.z : p.z;
    for (const m of activityMarkers) {
      const d = Math.hypot(px - m.position.x, pz - m.position.z);
      const kind = m.userData.kind;

      // 横冲直撞：走进去就开始（结束时要先离开光圈，避免原地无限重开）
      if (kind === 'rampage' && d < 4.0) {
        if (rampageArmed && !G.currentObjective) {
          rampageArmed = false;
          startActivity('rampage');
          return;
        }
      }

      if (d < 11 && (G.time - (G.activityHintAt || 0)) > 6) {
        G.activityHintAt = G.time;
        const label = kind === 'taxi' ? '出租车调度点' : kind === 'vigilante' ? '赏金任务' : '横冲直撞';
        const how = kind === 'taxi' ? '开一辆出租车来，按 E 接活'
          : kind === 'vigilante' ? '开一辆警车来，按 E 接活' : '走进去就开始';
        showToast(label, how);
      }
    }
  } else {
    // 副业进行中：离横冲直撞光圈足够远才重新武装
    const m = activityMarkers.find((x) => x.userData.kind === 'rampage');
    if (m && Math.hypot(p.x - m.position.x, p.z - m.position.z) > 9) rampageArmed = true;
  }

  // 枪店：走近给一次提示（进门交互在 economy.js）
  if (!G.activity) {
    const px = p.inVehicle ? p.inVehicle.x : p.x;
    const pz = p.inVehicle ? p.inVehicle.z : p.z;
    for (const m of shopMarkers) {
      if (Math.hypot(px - m.position.x, pz - m.position.z) < 10
          && (G.time - (G.shopHintAt || 0)) > 6) {
        G.shopHintAt = G.time;
        showToast('枪店', '走到门口按 E 买枪');
      }
    }
  }

  // 横冲直撞的击杀计数：由 G.onNpcKilled（main.js）通知，避免统计「尸体淡化」造成漏计
  if (G.activity?.kind !== 'rampage') G.rampageKills = 0;

  // 武器点
  for (const wsp of WEAPON_SPAWNS) {
    if (!wsp.mesh) continue;
    if (wsp.cooldown > 0) {
      wsp.cooldown -= dt;
      if (wsp.cooldown <= 0) wsp.mesh.visible = true;
      continue;
    }
    wsp.mesh.userData.box.rotation.y += dt * 1.8;
    wsp.mesh.userData.box.position.y = 0.9 + Math.sin(G.time * 2.6 + wsp.cx) * 0.12;
    const d = Math.hypot(p.x - wsp.x, p.z - wsp.z);
    if (d < 2.2) {
      wsp.mesh.visible = false;
      wsp.cooldown = 35;
      G.ammo[wsp.weapon] = Math.min(AMMO_CEIL[wsp.weapon] ?? 300, (G.ammo[wsp.weapon] || 0) + wsp.ammo);
      setWeapon(G.player, wsp.weapon);
      G.audio?.sfx('pickup');
      showToast('捡到枪', `${wsp.weapon.toUpperCase()} +${wsp.ammo}`);
    }
  }

  // 副业运行
  if (G.activity) updateActivity(dt);
}

function updateActivity(dt) {
  const a = G.activity;
  const p = G.player;
  if (!a || !p) return;

  if (a.kind === 'taxi') {
    a.timer -= dt;
    if (a.timer <= 0) { stopActivity({ title: '客人走了', sub: '超时' }); return; }
    const car = p.inVehicle;
    if (!car || car.type !== 'taxi') { stopActivity({ title: '车没了', sub: '副业结束' }); return; }
    const d = Math.hypot(car.x - a.dest.x, car.z - a.dest.z);
    if (d < 6) {
      // 车费：基础 + 距离 + 剩余时间奖励
      const pay = Math.round(60 + a.fare * 25 + a.timer * 1.5);
      a.total += pay;
      G.money += pay;
      G.audio?.sfx('pickup');
      showToast(`+$${pay}`, `车费 · 第 ${a.fare} 趟`);
      nextFare();
      return;
    }
    G.activityText = `的士 ${a.fare}/${a.maxFares} · ${Math.ceil(d)}m · ${Math.ceil(a.timer)}s`;
    if (G.markers[0]) { G.markers[0].x = a.dest.x; G.markers[0].z = a.dest.z; }
    // 标记跟随目的地
    placeMarker(a.marker, a.dest.x, a.dest.z);
    return;
  }

  if (a.kind === 'vigilante') {
    a.timer -= dt;
    const t = a.targetVeh;
    if (!t || t.destroyed || t.hp <= 0) {
      if (t) {
        const pay = Math.round(180 + a.wave * 120);
        a.total += pay;
        G.money += pay;
        showToast(`+$${pay}`, `目标清除 · 第 ${a.wave} 波`);
      }
      a.targetVeh = null;
      a.marker.visible = false;
      nextVigilanteWave();
      return;
    }
    if (a.timer <= 0) { stopActivity({ title: '目标跑了', sub: '副业结束' }); return; }
    G.activityText = `赏金 ${a.wave}/${a.maxWaves} · ${Math.ceil(a.timer)}s`;
    if (G.markers[0]) { G.markers[0].x = t.x; G.markers[0].z = t.z; }
    a.marker.visible = false;
    return;
  }

  if (a.kind === 'rampage') {
    a.timer -= dt;
    a.kills = G.rampageKills || 0;
    if (a.kills >= a.need) {
      const pay = 800 + a.kills * 40;
      G.money += pay;
      stopActivity({ title: '横冲直撞完成', sub: `+$${pay}` });
      return;
    }
    if (a.timer <= 0) {
      stopActivity({ title: '时间到了', sub: `放倒 ${a.kills}/${a.need}` });
      return;
    }
    G.activityText = `横冲直撞 ${a.kills}/${a.need} · ${Math.ceil(a.timer)}s`;
    return;
  }
}

/* ============================================================
   任务运行时（多种目标类型）
   ============================================================ */

let missionVeh = null;      // 追逐/拆车目标
let missionEscort = null;   // 护送目标
let missionTargets = [];    // destroyVeh 的多辆目标车
let waveState = null;
let siteSecurity = null;

/** 释放上一目标的任务车（玩家正开着的那辆不删） */
function releaseMissionActors() {
  const mine = G.player?.inVehicle;
  if (missionVeh && missionVeh !== mine) removeVehicle(missionVeh);
  if (missionEscort && missionEscort !== mine) removeVehicle(missionEscort);
  for (const v of missionTargets) {
    if (v && v !== mine && v.driver !== 'player') removeVehicle(v);
  }
  missionVeh = null;
  missionEscort = null;
  missionTargets = [];
}

/** 清掉任务守卫（尸体 / 没打死的都算） */
function clearMissionGuards() {
  siteSecurity = null;
  if (!G.npcs) return;
  for (let i = G.npcs.length - 1; i >= 0; i--) {
    const n = G.npcs[i];
    if (n.isGuard && !n.isCop) {
      disposePed(n);
      G.npcs.splice(i, 1);
    }
  }
}

function stationSentries(site) {
  if (siteSecurity?.site === site) return siteSecurity;
  const guards = [];
  for (const point of site.guards) {
    const guard = spawnPed(point.x, point.z, { role: 'guard' });
    if (!guard) continue;
    guard.isGuard = true;
    guard.civilian = false;
    guard.angle = Math.atan2(site.front.x - point.x, site.front.z - point.z);
    guard.guardPost = { ...point, radius: 8 };
    guard.hp = 55;
    guard.shootTimer = 1.45;
    guards.push(guard);
  }
  siteSecurity = { site, guards, checkIn: 0 };
  return siteSecurity;
}

function updateSiteSecurity(security, player, dt) {
  if (G.mission.witnessed || player.z < security.site.front.z - 3.8) return;
  security.checkIn -= dt;
  if (security.checkIn > 0) return;
  security.checkIn = 0.18;
  for (const guard of security.guards) {
    if (guard.dead || Math.hypot(guard.x - player.x, guard.z - player.z) > 22) continue;
    if (Wanted.reportCrime('trespass', player.x, player.z, { witness: guard })) {
      G.mission.witnessed = true;
      G.showComm?.('周哥', '看门的报了警。拿包以后先甩掉他们。', 4.8);
      break;
    }
  }
}

function entranceMarkers(entries, site) {
  return entries.map((entry, index) => {
    const { x, z } = site[entry.point];
    const target = { x, z, color: entry.color };
    if (markerGroup) {
      let beacon = entranceBeacons[index];
      if (!beacon) {
        beacon = makeMarker(entry.color, 1.35, 2.5);
        entranceBeacons[index] = beacon;
        markerGroup.add(beacon);
      }
      for (const part of [beacon.userData.pillar, beacon.userData.ring, beacon.userData.arrow]) {
        part.material.color.set(entry.color);
      }
      placeMarker(beacon, x, z);
    }
    return { ...entry, target, y: surfaceHeightAt(x, z) };
  });
}

function updateEntrance(st, player) {
  let nearest = null;
  let nearestDistance = Infinity;
  for (const entry of st.entrances) {
    if (entry.onFoot && player.inVehicle) continue;
    const { x, z } = entry.target;
    const distance = Math.hypot(player.x - x, player.z - z);
    if (distance < nearestDistance) { nearest = entry.target; nearestDistance = distance; }
    if (distance > entry.reach || Math.abs(player.y - entry.y) > 1.8) continue;
    if (!Wanted.hasClearSight(player, player.y + 1.15, entry.target, entry.y + 1.15)) continue;
    G.mission.approach = entry.id;
    showToast(entry.label, entry.onFoot ? '沿围墙到卸货台' : '在卸货台旁下车', 2.8);
    return 'done';
  }
  if (nearest) G.gpsTarget = nearest;
  return null;
}

export function isNearObjectiveInteraction(st, player) {
  if (!st?.interaction || !player) return false;
  if (Math.hypot(player.x - st.world.x, player.z - st.world.z) >= st.radiusWorld) return false;
  return Math.abs(player.y - st.interactionY) < 2.25
    && Wanted.hasClearSight(player, player.y + 1.15, st.world, st.interactionY + 1.15);
}

/**
 * 开始一个目标
 * @returns 目标状态
 */
export function beginObjective(obj) {
  const site = storySites[G.mission?.chapter?.site];
  // 上一目标留下的车 / 守卫 / 指示器不能带进新目标
  releaseMissionActors();
  if (!obj.security || site !== siteSecurity?.site) clearMissionGuards();
  clearObjectiveVisuals();
  ensureObjectiveVisuals();
  waveState = null;
  const cellPoint = cellToWorld(obj.cx, obj.cy);
  const w = obj.point ? site[obj.point] : obj.onFoot ? publicStoryPoint(cellPoint) : cellPoint;
  G.blackout = !!obj.blackout;
  const tint = obj.color || '#ffd23d';
  // G.markers 只放剧情固定路点；移动目标（chase / tail / destroyVeh）走 G.gpsTarget，
  // 否则雷达会把敌人点当成导航点，HUD 距离也会乱跳。
  // 只有抢车目标没有固定位置。
  const storyPoint = obj.type !== 'steal';
  G.markers = storyPoint ? [{ x: w.x, z: w.z, color: tint }] : [];
  G.gpsTarget = { x: w.x, z: w.z, color: tint };

  const st = {
    obj,
    world: w,
    radiusWorld: obj.reach ?? (obj.type === 'pickup'
      ? Math.max(4, (obj.radius ?? 2.6) * 1.8)
      : Math.max(8, (obj.radius ?? 3) * 3.8)),
    timer: 0,
    elapsed: 0,
    commsSent: new Set(),
    done: false,
    /* interact：按住 E 的累计秒数 */
    hold: 0,
    /* tail：被发现程度 0..1 */
    suspect: 0,
    /* chase：跟丢累计秒数 */
    lost: 0,
    /* survive：星级只加一次的闸门 */
    starsAppliedStart: false,
    starsAppliedMidway: false,
    /* escort：卡死检测 */
    escortCheckX: 0,
    escortCheckZ: 0,
    escortCheckT: 0,
  };
  if (obj.driveMetres) st.driving = beginDrivingLeg(G.player, w, st.radiusWorld);
  if (obj.type === 'interact' || obj.hold > 0) {
    st.interaction = true;
    st.interactionY = surfaceHeightAt(w.x, w.z);
  }
  if (obj.navigation) {
    const { parking, walk, crossing } = obj.navigation;
    const bridgeRoad = storySites.bridge.osmWayIds[crossing];
    st.guide = createRoadGuide(G.roadnet, parking ? site[parking] : w, bridgeRoad, site[walk]);
    if (st.guide) updateRoadGuide(st.guide, G.player);
  }
  if (obj.security) st.security = stationSentries(site);

  if (obj.twist) showToast('局势突变', obj.twist, 4.0);

  switch (obj.type) {
    case 'access': {
      st.entrances = entranceMarkers(obj.entries, site);
      G.markers = st.entrances.map((entry) => entry.target);
      G.gpsTarget = st.entrances[0].target;
      break;
    }
    case 'goto':
    case 'drop': {
      const markerColor = obj.type === 'drop' ? 0x3df0ff : 0xffd23d;
      if (st.interaction) placeInteractionMarker(w.x, w.z, markerColor);
      else {
        setBeaconColor(markerColor);
        placeMarker(objectiveBeacon, w.x, w.z);
      }
      G.gpsTarget = { x: w.x, z: w.z, color: obj.type === 'drop' ? '#3df0ff' : '#ffd23d' };
      break;
    }
    case 'pickup': {
      if (pickupCrate) placeMarker(pickupCrate, w.x, w.z);
      setBeaconColor(0x3df0ff);
      if (objectiveBeacon) objectiveBeacon.visible = false;
      G.gpsTarget = { x: w.x, z: w.z, color: '#3df0ff' };
      break;
    }
    case 'interact': {
      if (obj.item) placeMarker(pickupCrate, w.x, w.z);
      else placeInteractionMarker(w.x, w.z, 0xffd23d);
      break;
    }
    case 'steal': {
      // 抢车目标：没有光柱也没有导航点，上车即完成
      if (objectiveBeacon) objectiveBeacon.visible = false;
      if (pickupCrate) pickupCrate.visible = false;
      G.markers = [];
      G.gpsTarget = null;
      break;
    }
    case 'destroyVeh': {
      // 目标车辆：监控车用带雷达的深蓝厢车，普通任务用厢车/卡车/轿车
      const list = [];
      for (let i = 0; i < (obj.count ?? 2); i++) {
        const a = (i / Math.max(1, obj.count ?? 2)) * Math.PI * 2 + 0.4;
        const r = 2.5 + i * 3.2;
        const x = w.x + Math.cos(a) * r;
        const z = w.z + Math.sin(a) * r;
        const sp = snapToRoad(x, z);
        const type = obj.surveillance ? 'van' : pick(rng, ['van', 'truck', 'sedan']);
        const v = createVehicle(type, sp.x, sp.z, rng() * Math.PI * 2, obj.surveillance
          ? { color: 0x263548, isSurveillance: true }
          : undefined);
        v.driver = 'ai';
        v.isTarget = true;
        v.hp = obj.surveillance ? 85 : 75;
        G.vehicles.push(v);
        list.push(v);
      }
      st.targets = list;
      missionTargets = list;
      st.indicatorVeh = list.find((v) => !v.destroyed) || null;
      G.gpsTarget = list.length ? { x: list[0].x, z: list[0].z, color: '#ff4d6d' } : null;
      break;
    }
    case 'chase': {
      // 目标车逃跑
      const sp = snapToRoad(w.x, w.z);
      const v = createVehicle(pick(rng, ['sports', 'muscle', 'sedan']), sp.x, sp.z, rng() * Math.PI * 2);
      v.driver = 'ai';
      v.isTarget = true;
      v.isFleeing = true;
      v.hp = 115;
      G.vehicles.push(v);
      missionVeh = v;
      st.target = v;
      G.gpsTarget = { x: v.x, z: v.z, color: '#ff4d6d' };
      break;
    }
    case 'escort': {
      // 护送目标车从起点开往目的地
      const startW = (obj.fromCx != null && obj.fromCy != null) ? cellToWorld(obj.fromCx, obj.fromCy) : w;
      const sp = snapToRoad(startW.x, startW.z);
      const initAng = Math.atan2(w.z - sp.z, w.x - sp.x);
      const v = createVehicle('van', sp.x, sp.z, initAng, {
        color: obj.surveillance ? 0x263548 : 0xeef3f8,
        isSurveillance: !!obj.surveillance,
        escortDest: w,
      });
      v.driver = 'ai';
      v.escort = true;
      v.hp = 260;
      v.maxHp = 260;
      G.vehicles.push(v);
      missionEscort = v;
      st.target = v;
      st.progress = 0;
      st.escortStartDist = Math.max(1, Math.hypot(w.x - sp.x, w.z - sp.z));
      st.escortCheckX = v.x;
      st.escortCheckZ = v.z;
      setBeaconColor(0x3df0ff);
      placeMarker(objectiveBeacon, w.x, w.z);
      G.gpsTarget = { x: w.x, z: w.z, color: '#ffd23d' };
      break;
    }
    case 'tail': {
      // 尾行：目标车沿路开，你要跟住又不被发现
      const sp = snapToRoad(w.x, w.z);
      const v = createVehicle(pick(rng, ['sedan', 'van']), sp.x, sp.z, rng() * Math.PI * 2);
      v.driver = 'ai';
      v.isTailing = true;
      v.hp = 260;
      v.speed = 8;
      G.vehicles.push(v);
      missionVeh = v;
      st.target = v;
      st.followTimer = 0;
      st.suspect = 0;
      G.gpsTarget = { x: v.x, z: v.z, color: '#ffd23d' };
      break;
    }
    case 'waves': {
      waveState = { wave: 0, max: obj.count ?? 3, alive: 0, spawnTimer: 0, center: w, radius: 26 };
      spawnWave();
      break;
    }
    case 'destroy': {
      setBeaconColor(0xff4d6d);
      placeMarker(objectiveBeacon, w.x, w.z);
      const rng2 = makeRng(1000 + obj.cx * 31 + obj.cy);
      for (let i = 0; i < (obj.count ?? 3); i++) {
        const a = rng2() * Math.PI * 2;
        const r = 3 + rng2() * 7;
        // 坐标可能落在楼体里（实测 ch1 / ch5 都有）：挪到最近的空地再生成
        const spot = guardSpawnSpot(w.x + Math.cos(a) * r, w.z + Math.sin(a) * r);
        const npc = spawnPed(spot.x, spot.z, { role: 'guard' });
        if (!npc) continue;
        npc.isGuard = true;
        npc.hp = 55;
        npc.shootTimer = 1.2 + rng2() * 2;
        npc.guardPost = { x: w.x, z: w.z, radius: 9 };
      }
      G.gpsTarget = { x: w.x, z: w.z, color: '#ff4d6d' };
      break;
    }
    case 'survive': {
      setBeaconColor(0xff4d6d);
      placeMarker(objectiveBeacon, w.x, w.z);
      G.gpsTarget = { x: w.x, z: w.z, color: '#ff4d6d' };
      break;
    }
  }
  return st;
}

function spawnWave() {
  if (!waveState) return;
  const p = G.player;
  waveState.wave++;
  const n = 2 + waveState.wave;
  for (let i = 0; i < n; i++) {
    const a = rng() * Math.PI * 2;
    const r = randRange(rng, 16, 30);
    const spot = guardSpawnSpot(waveState.center.x + Math.cos(a) * r, waveState.center.z + Math.sin(a) * r);
    const npc = spawnPed(spot.x, spot.z, { role: 'guard' });
    if (!npc) continue;
    npc.isGuard = true;
    npc.hp = 50;
    npc.shootTimer = 0.8 + rng() * 1.6;
    npc.guardPost = { x: p.x, z: p.z, radius: 60 };
    waveState.alive++;
  }
}

/**
 * 更新当前任务目标
 * @returns 'done' | 'fail' | null
 *   'fail' 时把原因写进 G.lastFailReason（main.js 读它显示给玩家）
 *
 * 目标上的可选字段：
 *   seconds     —— 限时（秒）。超时即失败，适用于任何类型。
 *   chaseLimit  —— chase 专用：目标离玩家超过这个距离即失败（跟丢）。
 *   failReason  —— 失败时显示给玩家的一句话。
 */
export function updateObjective(st, dt) {
  if (!st || st.done) return null;
  const p = G.player;
  const obj = st.obj;
  st.elapsed = (st.elapsed || 0) + dt;

  if (obj.comms && obj.comms.length) {
    let prog = st.elapsed / 24;
    if (obj.type === 'survive') prog = clamp(st.timer / (obj.seconds ?? 30), 0, 1);
    else if (obj.type === 'tail') prog = clamp((st.followTimer || 0) / (obj.seconds ?? 25), 0, 1);
    else if (obj.type === 'escort' && st.target) {
      const rem = Math.hypot(st.target.x - st.world.x, st.target.z - st.world.z);
      prog = Math.max(prog, clamp(1 - rem / Math.max(1, st.escortStartDist || 120), 0, 1));
    } else if (obj.seconds != null) {
      prog = clamp((st.deadline ?? 0) / Math.max(1, obj.seconds), 0, 1);
    }
    for (let i = 0; i < obj.comms.length; i++) {
      const c = obj.comms[i];
      if (!st.commsSent.has(i) && prog >= c.at) {
        st.commsSent.add(i);
        G.showComm?.(c.who, c.text, 4.8);
      }
    }
  }

  /* ---- 只有 survive 用通用秒数（撑满时长）；其它类型靠各自语义判定 ----
     goto / pickup / drop / chase / tail / escort 早已没有时限：
     无限时能让玩家慢慢熟悉山路，也避免「开车路上超时」的廉价失败。 */
  if (obj.type === 'survive') {
    // 第 7 单：开场 3 星、过半 5 星（各只加一次）
    if (obj.starsOnStart && !st.starsAppliedStart) {
      st.starsAppliedStart = true;
      applyMissionHeat(obj.starsOnStart);
    }
    if (obj.starsMidway && !st.starsAppliedMidway && st.timer >= (obj.seconds ?? 30) * 0.5) {
      st.starsAppliedMidway = true;
      applyMissionHeat(obj.starsMidway);
    }
  }

  if (st.security) updateSiteSecurity(st.security, p, dt);
  if (st.guide) updateRoadGuide(st.guide, p);

  switch (obj.type) {
    case 'access':
      return updateEntrance(st, p);
    case 'goto':
    case 'pickup':
    case 'drop':
    case 'interact': {
      if (st.driving) updateDrivingLeg(st.driving, p, st.world, st.radiusWorld, dt);
      if ((obj.requiresVehicle && !p.inVehicle) || (obj.onFoot && p.inVehicle)) {
        st.hold = 0;
        return null;
      }
      if (st.driving && (!st.driving.leftCircle || st.driving.distance < obj.driveMetres)) return null;
      if (obj.requiresClearWanted && G.wanted > 0) { st.hold = 0; return null; }
      if (st.interaction) {
        const target = obj.hold ?? 1.5;
        if (p.grounded && !p.entering && !p.exiting && !p.roll
            && isNearObjectiveInteraction(st, p) && Input.down('KeyE') && Math.abs(p.speed || 0) < 1.2) {
          st.hold = Math.min(target, st.hold + dt);
        } else {
          st.hold = 0;
        }
        if (st.hold < target) return null;
        G.audio?.sfx('pickup');
      } else if (Math.hypot(p.x - st.world.x, p.z - st.world.z) >= st.radiusWorld) return null;
      if (obj.crimeOnComplete) applyMissionCrime(obj.crimeOnComplete);
      return 'done';
    }

    case 'steal': {
      // 上车即完成：G.player.inVehicle 由 street.js 的 boardVehicle 写入
      if (p.inVehicle) return 'done';
      return null;
    }


    case 'destroy': {
      if (countAliveGuards(st) === 0) return 'done';
      return null;
    }

    case 'destroyVeh': {
      const alive = (st.targets || []).filter((v) => !v.destroyed && v.hp > 0);
      if (!alive.length) return 'done';
      const t = alive[0];
      st.indicatorVeh = t;
      G.gpsTarget = { x: t.x, z: t.z, color: '#ff4d6d' };
      return null;
    }

    case 'chase': {
      const t = st.target;
      if (!t || t.destroyed || t.hp <= 0) return 'done';
      G.gpsTarget = { x: t.x, z: t.z, color: '#ff4d6d' };
      const d = Math.hypot(t.x - p.x, t.z - p.z);
      st.timer = d;
      /* 橡皮筋：贴得近时目标全力逃（aiPanic → 1.05×极速），
         被拉开到 150 米外就收敛成巡航速度等玩家追上来。
         只借用 vehicles.js 已有的 AI 语义字段，不改车辆物理。 */
      if (!t.destroyed) {
        if (d < 55) { t.aiPanic = 0.5; t.isFleeing = true; }
        else if (d > 150) { t.aiPanic = 0; t.isFleeing = false; }
        else { t.aiPanic = 0; t.isFleeing = true; }
      }
      // 跟丢：连续 12 秒超出 120 米才失败；靠近时以两倍速度回退
      if (d > 120) {
        st.lost = (st.lost || 0) + dt;
        if (st.lost >= 12) {
          G.lastFailReason = obj.failReason || '目标跑掉了';
          return 'fail';
        }
      } else {
        st.lost = Math.max(0, (st.lost || 0) - dt * 2);
      }
      return null;
    }

    case 'escort': {
      const t = st.target;
      if (!t || t.destroyed || t.hp <= 0) {
        G.lastFailReason = obj.failReason || '护送目标被摧毁';
        return 'fail';
      }
      G.gpsTarget = { x: t.x, z: t.z, color: '#3df0ff' };
      const dEnd = Math.hypot(t.x - st.world.x, t.z - st.world.z);
      const dPlayer = Math.hypot(t.x - p.x, t.z - p.z);
      if (dEnd < 20 && dPlayer < 110) return 'done';

      // 玩家掉队太远：护送车原地等（escortDest 钉在自己脚下，
      // vehicles.js 对「距终点 <15m」的护送车会刹停），别让它自己冲进包围圈
      if (dPlayer > 120 && dEnd > 24) {
        t.waiting = true;
        t.escortDest = { x: t.x, z: t.z };
      } else if (t.waiting) {
        t.waiting = false;
        t.escortDest = st.world;
        t.path = [];
        t.aiTimer = 0;
      }

      // 卡死自救：15 秒内位移不足 3 米就把它挪回路面并重排路径（等待中不算卡死）
      if (!t.waiting) {
        st.escortCheckT = (st.escortCheckT || 0) + dt;
        if (st.escortCheckT >= 15) {
          const moved = Math.hypot(t.x - (st.escortCheckX ?? t.x), t.z - (st.escortCheckZ ?? t.z));
          if (moved < 3 && dEnd > 20) nudgeEscort(t);
          st.escortCheckT = 0;
          st.escortCheckX = t.x;
          st.escortCheckZ = t.z;
        }
      }
      return null;
    }

    case 'tail': {
      const t = st.target;
      if (!t || t.destroyed) {
        G.lastFailReason = obj.failReason || '跟踪目标没了';
        return 'fail';
      }
      G.gpsTarget = { x: t.x, z: t.z, color: '#ffd23d' };
      const d = Math.hypot(t.x - p.x, t.z - p.z);
      st.timer = d;

      /* 怀疑度仪表（GTA 式「跟太近会被发现」）：
         <10m 贴太近 +0.55/s；10~60m 安全 -0.25/s；
         60~110m 开始可疑 +0.15/s；>110m 跟丢 +0.35/s。满 1 = 被发现。 */
      if (d < 10) st.suspect += 0.55 * dt;
      else if (d <= 60) st.suspect -= 0.25 * dt;
      else if (d <= 110) st.suspect += 0.15 * dt;
      else st.suspect += 0.35 * dt;
      st.suspect = clamp(st.suspect, 0, 1);
      if (st.suspect >= 1) {
        G.lastFailReason = obj.failReason || '被发现了';
        return 'fail';
      }

      // 跟住时间：只有处在「不近不远」的区间才累积
      if (d >= 10 && d <= 110) st.followTimer = (st.followTimer || 0) + dt;
      if (st.followTimer >= (obj.seconds ?? 25)) return 'done';
      return null;
    }

    case 'survive': {
      // 撑时间的中途死了 / 目标丢了，同样算失败
      if (obj.failWhenDead && (!p.alive || p.health <= 0)) {
        G.lastFailReason = obj.failReason || '没能撑住';
        return 'fail';
      }
      st.timer += dt;
      if (st.timer >= (obj.seconds ?? 30)) return 'done';
      return null;
    }

    case 'waves': {
      if (!waveState) return 'done';
      waveState.spawnTimer -= dt;
      const alive = G.npcs.filter((n) => n.isGuard && !n.isCop && !n.dead);
      if (alive.length === 0) {
        if (waveState.wave >= waveState.max) return 'done';
        if (waveState.spawnTimer <= 0) {
          waveState.spawnTimer = 2.2;
          spawnWave();
        }
      }
      return null;
    }
  }
  return null;
}

/** destroy / waves 共用：目标圈里活着的守卫数（HUD 与判定必须同源） */
function countAliveGuards(st) {
  if (!G.npcs) return 0;
  const cx = st?.world?.x ?? 0, cz = st?.world?.z ?? 0;
  let n = 0;
  for (const npc of G.npcs) {
    if (!npc.isGuard || npc.isCop || npc.dead) continue;
    if (Math.hypot(npc.x - cx, npc.z - cz) < 42) n++;
  }
  return n;
}

/** 任务给的通缉压力：第 N 单要求直接抬到 N 星 */
function applyMissionHeat(stars) {
  const p = G.player;
  Wanted.raiseStars(stars, p?.x ?? 0, p?.z ?? 0);
}

/** 任务完成时附带的一次性罪行（例如 ch1 送货触发的举报） */
function applyMissionCrime(spec) {
  if (!spec) return;
  const p = G.player;
  Wanted.reportCrime(spec.kind || 'missionForce', p?.x ?? 0, p?.z ?? 0, { force: !!spec.force });
}

/** 护送车卡住：挪回最近路面并重排路点 */
function nudgeEscort(t) {
  const sp = snapToRoad(t.x, t.z);
  t.x = sp.x;
  t.z = sp.z;
  t.y = terrainHeightAt(t.x, t.z);
  t.speed = 0;
  t.vx = 0;
  t.vz = 0;
  t.stuckTimer = 0;
  t.path = [];
  t.targetNode = -1;
  t.prevNode = -1;
  t.nodeIndex = -1;
  t.aiTimer = 0;
}

/** 目标进度文案 */
export function objectiveText(st) {
  const obj = st?.obj;
  if (!obj) return '';
  const player = G.player;
  if (obj.requiresClearWanted && G.wanted > 0) return '甩掉警察后再去交包';
  if (st.driving) {
    if (!player?.inVehicle) return '上车开回十八梯';
    if (!st.driving.leftCircle) return '先把车开出交车圈';
    if (st.driving.distance < obj.driveMetres) return '开一段路再掉头交车';
  }
  if (isNearObjectiveInteraction(st, player)) {
    if (obj.onFoot && player.inVehicle) return `下车 · ${obj.label}`;
    const progress = st.hold > 0 ? ` ${Math.floor(100 * st.hold / (obj.hold ?? 1.5))}%` : '';
    return `长按 E · ${obj.label}${progress}`;
  }
  if (player?.inVehicle && obj.navigation?.parkLabel && st.guide
      && Math.hypot(player.x - st.guide.goal.x, player.z - st.guide.goal.z) < 22) return obj.navigation.parkLabel;
  switch (obj.type) {
    case 'survive':
      return `${obj.label}（${Math.max(0, Math.ceil((obj.seconds ?? 30) - st.timer))}s）`;
    case 'destroyVeh': {
      const left = (st.targets || []).filter((v) => !v.destroyed && v.hp > 0).length;
      return `${obj.label}（剩 ${left}）`;
    }
    case 'destroy':
      return `${obj.label}（剩 ${countAliveGuards(st)}）`;
    case 'chase': {
      const lost = st.lost || 0;
      const tail = lost > 0.2 ? ` · 跟丢 ${lost.toFixed(1)}/12s` : '';
      return `${obj.label}（目标 ${Math.round(st.timer || 0)}m）${tail}`;
    }
    case 'waves':
      return `${obj.label}（第 ${waveState?.wave ?? 1}/${waveState?.max ?? 3} 波）`;
    case 'tail': {
      const need = obj.seconds ?? 25;
      const got = Math.floor(st.followTimer || 0);
      const d = Math.round(st.timer || 0);
      const zone = d < 10 ? '太近' : d > 110 ? '跟丢了' : d > 60 ? '可疑' : '安全';
      const sus = Math.round((st.suspect || 0) * 100);
      return `${obj.label}（跟住 ${got}/${need}s · ${d}m ${zone} · 怀疑 ${sus}%）`;
    }
    case 'escort':
      return `${obj.label}（${Math.round(Math.hypot(
        (st.target?.x ?? 0) - st.world.x,
        (st.target?.z ?? 0) - st.world.z))}m）`;
  }
  return obj.label;
}

/** 玩家附近的副业点类型（没有则 null） */
export function nearbyActivity() {
  const p = G.player;
  if (!p) return null;
  // 开车时用车的位置判定（车身比人多占地方）
  const px = p.inVehicle ? p.inVehicle.x : p.x;
  const pz = p.inVehicle ? p.inVehicle.z : p.z;
  const reach = p.inVehicle ? 11 : 7;
  for (const m of activityMarkers) {
    if (Math.hypot(px - m.position.x, pz - m.position.z) < reach) {
      return m.userData.kind;
    }
  }
  return null;
}

/** 清理任务目标（切章/失败时） */
export function clearObjective() {
  releaseMissionActors();
  clearMissionGuards();
  clearObjectiveVisuals();
  waveState = null;
  G.blackout = false;
  G.markers = [];
  G.gpsTarget = null;
}

/* ============================================================
   提示
   ============================================================ */

let toastTimer = 0;
export function showToast(text, sub = '', dur = 2.0) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.innerHTML = text + (sub ? `<small>${sub}</small>` : '');
  el.classList.add('show');
  toastTimer = dur;
}

export function updateJobToasts(dt) {
  if (toastTimer > 0) {
    toastTimer -= dt;
    if (toastTimer <= 0) document.getElementById('toast')?.classList.remove('show');
  }
}
