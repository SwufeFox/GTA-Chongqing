/* ============================================================
   npc.js — 行人：低多边形人形、漫游、恐慌逃跑、被击中倒地
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { loftY, roundedBox } from './shapes.js';
import { G, resolveCollisions, worldToCell, cellToWorld, isDrivable, isRoad, lineOfSight, terrainHeightAt, slopeAt } from './state.js';
import { clamp, damp, dampAngle, angleDiff, randRange, randInt, pick, makeRng } from './core.js';
import { circleVsOBB } from './physics.js';

const rng = makeRng(5150077);

/* 六套山城雾都重庆着装原型 + 警员/潮汐守卫专属阵营剪影 */
const OUTFITS = [
  { id: 'commuter', shirt: 0x5c5346, pants: 0x1e222e, shoe: 0x16171d, hair: 0x18161d, skin: 0xe6bfa0, accent: 0xb88b5a, coat: true, bag: true },
  { id: 'raincoat', shirt: 0x243049, pants: 0x222834, shoe: 0x14171e, hair: 0x1d1916, skin: 0xd8a882, accent: 0x8a2a3c, hood: true },
  { id: 'courier',  shirt: 0x22293a, pants: 0x1b1e26, shoe: 0x181a20, hair: 0x141418, skin: 0xdca984, accent: 0x3a3f47, cap: true, pack: true },
  { id: 'street',   shirt: 0x8f2d46, pants: 0x202330, shoe: 0xd8dce4, hair: 0x241914, skin: 0xe4ba96, accent: 0x3df0ff, shades: true, hood: true },
  { id: 'suit',     shirt: 0x2a3142, pants: 0x222736, shoe: 0x13151a, hair: 0x17151c, skin: 0xebc6a8, accent: 0xd8dde8, tie: true },
  { id: 'local',    shirt: 0x3f5e56, pants: 0x2b2d38, shoe: 0x221d1a, hair: 0x2b231e, skin: 0xcf9b76, accent: 0xd4a45a, scarf: true },
];

const PED_RADIUS = 0.34;
const WALK_SPEED = 1.9;
const FLEE_SPEED = 5.6;
/* 髋部高度：腿 mesh 的支点，也是走路时腿摆动的转轴 */
const PED_HIP_Y = 0.90;

/* 街道断面与 city.js 保持一致：12 米沥青居中，两侧各 9 米人行道 */
const ROAD_HALF = 6;
/* 模块内时钟：恐慌计时不依赖 G.time（Node 里也能跑） */
let pedClock = 0;

/* ---------------- 人行道 / 路口的判断 ---------------- */

/** 道路格走向：0 横向、1 纵向、2 交叉口、-1 不是道路格 */
function roadKind(cx, cy) {
  if (!isRoad(cx, cy)) return -1;
  const h = isRoad(cx - 1, cy) || isRoad(cx + 1, cy);
  const v = isRoad(cx, cy - 1) || isRoad(cx, cy + 1);
  if (h && v) return 2;
  if (h) return 0;
  if (v) return 1;
  return -1;
}

/** 世界点是否落在沥青路面上（人行道不算） */
function onAsphalt(x, z) {
  const c = worldToCell(x, z);
  const kind = roadKind(c.cx, c.cy);
  if (kind < 0) return false;
  const ctr = cellToWorld(c.cx, c.cy);
  if (kind === 2) return Math.abs(x - ctr.x) < ROAD_HALF || Math.abs(z - ctr.z) < ROAD_HALF;
  if (kind === 0) return Math.abs(z - ctr.z) < ROAD_HALF;
  return Math.abs(x - ctr.x) < ROAD_HALF;
}

/** 附近 22 米内有路口 → 这里过街算「合理地点」 */
function nearCrossing(x, z) {
  const c = worldToCell(x, z);
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (roadKind(c.cx + dx, c.cy + dy) !== 2) continue;
      const ctr = cellToWorld(c.cx + dx, c.cy + dy);
      if (Math.hypot(x - ctr.x, z - ctr.z) < 22) return true;
    }
  }
  return false;
}

/**
 * 这段路要不要横穿沥青？
 * 0 不用过街，1 在路口附近过街，2 半路横穿（尽量别选）。
 */
function crossingCost(x0, z0, x1, z1) {
  const dx = x1 - x0, dz = z1 - z0;
  const len = Math.hypot(dx, dz);
  if (len < 0.001) return 0;
  const steps = Math.ceil(len / 3);
  let hit = 0;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    // 起点就站在路面上时，走回人行道那几米不算「过街」
    if (t * len < 4) continue;
    const x = x0 + dx * t, z = z0 + dz * t;
    if (!onAsphalt(x, z)) continue;
    hit++;
    if (nearCrossing(x, z)) return 1;
  }
  return hit ? 2 : 0;
}

/**
 * 在 (x,z) 周围 rMin~rMax 环带里找一个「可站立的人行道/空地」点。
 * 路面（沥青）上不站人，水里也不站人；找不到返回 null。
 */
export function pickSidewalkPoint(x, z, rMin = 25, rMax = 85) {
  for (let tries = 0; tries < 12; tries++) {
    const a = rng() * Math.PI * 2;
    const r = randRange(rng, rMin, rMax);
    const px = x + Math.cos(a) * r;
    const pz = z + Math.sin(a) * r;
    const c = worldToCell(px, pz);
    if (!isDrivable(c.cx, c.cy)) continue;
    if (onAsphalt(px, pz)) continue;
    return { x: px, z: pz };
  }
  return null;
}

/* ---------------- 恐慌 ---------------- */

/**
 * 让一个行人开始逃跑。
 * @param ped    行人
 * @param seconds 持续时间（3~6 秒）
 * @param fromX  威胁点（枪声 / 爆炸 / 撞人处）
 * @param fromZ  威胁点
 */
function startPanic(ped, seconds, fromX, fromZ) {
  if (!ped || ped.dead || ped.isGuard) return;
  const dur = clamp(seconds, 3, 6);
  ped.state = 'flee';
  ped.panicTimer = Math.max(ped.panicTimer || 0, dur);
  ped.panicUntil = pedClock + ped.panicTimer;
  ped.panicFromX = fromX;
  ped.panicFromZ = fromZ;
  ped.panicWander = randRange(rng, -0.45, 0.45);
  ped.panicActive = true;
  ped.panicSpread = false;
  ped.idleTimer = 0;
  ped.chatTarget = null;
  ped.speed = Math.max(ped.speed || 0, FLEE_SPEED * 0.6);
}

/** 恐慌向 12 米内扩散；每个行人每轮恐慌只扫一遍 */
function spreadPanic(ped) {
  if (ped.panicSpread) return;
  ped.panicSpread = true;
  const list = G.npcs;
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    if (!o || o === ped || o.dead || o.isGuard) continue;
    if (o.state === 'flee') continue;
    const dx = o.x - ped.x, dz = o.z - ped.z;
    if (dx * dx + dz * dz > 144) continue;      // 12 米
    startPanic(o, randRange(rng, 3, 5), ped.x, ped.z);
  }
}

/**
 * 枪声 / 爆炸 / 撞人：以 (x,z) 为威胁点，让半径内所有路人恐慌。
 * 每次事件只扫一遍行人列表，不在每帧里做全表扫描。
 * @returns 新进入恐慌的人数
 */
export function panicPedsAround(x, z, radius = 25, seconds = 4.5) {
  const list = G.npcs;
  if (!list || !list.length) return 0;
  const r2 = radius * radius;
  let n = 0;
  for (let i = 0; i < list.length; i++) {
    const ped = list[i];
    if (!ped || ped.dead || ped.isGuard) continue;
    if (ped.state === 'flee') continue;          // 已经在逃的不重置计时
    const dx = ped.x - x, dz = ped.z - z;
    if (dx * dx + dz * dz > r2) continue;
    startPanic(ped, seconds, x, z);
    n++;
  }
  return n;
}

/* 已经处理过的爆炸，避免每帧重复触发（WeakSet 不会拖着网格不释放） */
const seenExplosions = new WeakSet();

/** combat.js 的 explode() 会把特效塞进 G.explosions：新爆炸 → 30 米内恐慌 */
function panicFromExplosions() {
  const list = G.explosions;
  if (!Array.isArray(list) || list.length === 0) return;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const key = e && (e.mesh || e);
    if (!key || seenExplosions.has(key)) continue;
    seenExplosions.add(key);
    const pos = e.mesh && e.mesh.position;
    if (pos) panicPedsAround(pos.x, pos.z, 30, 5.5);
  }
}

/* ---------------- 模型 ---------------- */

/**
 * 把任意几何体 / 长方体列表合并成单份带顶点色的 BufferGeometry。
 * 支持 { geo, x, y, z, rx, ry, rz, sx, sy, sz, color } 与 { w, h, d, ... }。
 */
function mergeColoredGeos(parts) {
  const geos = [];
  for (const p of parts) {
    const raw = p.geo || new THREE.BoxGeometry(p.w, p.h, p.d);
    if (p.x || p.y || p.z || p.rx || p.ry || p.rz || p.sx || p.sy || p.sz) {
      raw.applyMatrix4(new THREE.Matrix4().compose(
        new THREE.Vector3(p.x || 0, p.y || 0, p.z || 0),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(p.rx || 0, p.ry || 0, p.rz || 0)),
        new THREE.Vector3(p.sx ?? 1, p.sy ?? 1, p.sz ?? 1)
      ));
    }
    const flat = raw.index ? raw.toNonIndexed() : raw;
    if (flat !== raw) raw.dispose();
    const col = new THREE.Color(p.color ?? 0xffffff);
    const n = flat.attributes.position.count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      arr[i * 3] = col.r; arr[i * 3 + 1] = col.g; arr[i * 3 + 2] = col.b;
    }
    flat.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    if (!flat.attributes.uv) {
      flat.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    }
    geos.push(flat);
  }
  let total = 0;
  for (const g of geos) total += g.attributes.position.count;
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  const uv = new Float32Array(total * 2);
  let o = 0;
  for (const g of geos) {
    pos.set(g.attributes.position.array, o * 3);
    if (g.attributes.normal) nor.set(g.attributes.normal.array, o * 3);
    col.set(g.attributes.color.array, o * 3);
    uv.set(g.attributes.uv.array, o * 2);
    o += g.attributes.position.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.computeBoundingSphere();
  return out;
}

/** 共用材质：顶点色；粗糙、无金属，加一点自发光免得夜里全黑 */
const pedMat = new THREE.MeshStandardMaterial({
  vertexColors: true, roughness: 0.86, metalness: 0.04, emissive: 0x0a0a0d,
});

/** 造一个雕刻感雾都行人 / 警员 / 潮汐守卫人形 */
function makePedMesh(tint, role = 'civilian') {
  const g = new THREE.Group();
  const isCop = role === 'cop';
  const isGuard = role === 'guard';
  const outfit = pick(rng, OUTFITS);
  const skin = outfit.skin;
  const hair = outfit.hair;
  const shirt = isCop ? 0x162642 : isGuard ? 0x262a34 : (tint ?? outfit.shirt);
  const pants = isCop ? 0x141b2c : isGuard ? 0x1b1e26 : outfit.pants;
  const shoe = (isCop || isGuard) ? 0x111318 : outfit.shoe;
  const accent = isCop ? 0x35c9ff : isGuard ? 0xff4655 : outfit.accent;
  const belt = 0x15161d;
  const face = 0x12121a;

  const style = (isCop || isGuard) ? 0 : randInt(rng, 0, 4);

  const bodyParts = [
    // 收腰放样躯干（不再是方盒子拼装）
    {
      geo: loftY([
        { y: 0.85, hw: 0.165, hd: 0.105 },
        { y: 0.96, hw: 0.155, hd: 0.100 },
        { y: 1.12, hw: 0.174, hd: 0.114 },
        { y: 1.32, hw: 0.200, hd: 0.132 },
        { y: 1.40, hw: 0.214, hd: 0.125 },
        { y: 1.47, hw: 0.118, hd: 0.092 },
      ], 14),
      color: shirt,
    },
    { geo: loftY([{ y: 0.79, hw: 0.145, hd: 0.095 }, { y: 0.90, hw: 0.158, hd: 0.102 }], 12), color: pants },
    { geo: loftY([{ y: 0.935, hw: 0.166, hd: 0.108 }, { y: 0.985, hw: 0.164, hd: 0.108 }], 14), color: belt },
    { geo: new THREE.CylinderGeometry(0.048, 0.056, 0.10, 10), y: 1.50, color: skin },
    {
      geo: loftY([
        { y: 1.50, hw: 0.045, hd: 0.048 },
        { y: 1.55, hw: 0.072, hd: 0.078 },
        { y: 1.61, hw: 0.090, hd: 0.096 },
        { y: 1.67, hw: 0.094, hd: 0.100 },
        { y: 1.74, hw: 0.082, hd: 0.088 },
        { y: 1.78, hw: 0.052, hd: 0.056 },
      ], 14),
      color: skin,
    },
    { geo: roundedBox(0.026, 0.042, 0.030, 0.010, 1), y: 1.638, z: 0.092, rx: 0.10, color: skin },
    { geo: new THREE.SphereGeometry(0.021, 7, 5), x: -0.092, y: 1.648, z: 0, sx: 0.5, sz: 0.85, color: skin },
    { geo: new THREE.SphereGeometry(0.021, 7, 5), x: 0.092, y: 1.648, z: 0, sx: 0.5, sz: 0.85, color: skin },
  ];

  if (isCop) {
    // 重庆警务制服：胸前反光识别条 + 金属徽章 + 战术腰包 + 大檐警帽
    bodyParts.push({ w: 0.36, h: 0.036, d: 0.016, x: 0, y: 1.27, z: 0.130, color: accent });
    bodyParts.push({ w: 0.36, h: 0.036, d: 0.016, x: 0, y: 1.27, z: -0.130, color: accent });
    bodyParts.push({ w: 0.045, h: 0.052, d: 0.018, x: -0.08, y: 1.33, z: 0.135, color: 0xdfd488 });
    bodyParts.push({ w: 0.06, h: 0.095, d: 0.06, x: -0.178, y: 0.93, z: 0, color: belt });
    bodyParts.push({ w: 0.06, h: 0.095, d: 0.06, x: 0.178, y: 0.93, z: 0, color: belt });
    bodyParts.push({ geo: new THREE.CylinderGeometry(0.112, 0.098, 0.095, 14), y: 1.78, color: 0x14223c });
    bodyParts.push({ w: 0.18, h: 0.016, d: 0.095, x: 0, y: 1.735, z: 0.098, rx: 0.14, color: 0x0b0d14 });
    bodyParts.push({ w: 0.038, h: 0.040, d: 0.016, x: 0, y: 1.785, z: 0.105, color: 0xe6c86e });
  } else if (isGuard) {
    // 潮汐局战术武装守卫：防弹插板胸甲 + 双肩护甲 + 战术全覆头盔（红琥珀护目镜）
    bodyParts.push({ geo: roundedBox(0.35, 0.34, 0.27, 0.03, 2), y: 1.23, color: 0x191d24 });
    bodyParts.push({ geo: roundedBox(0.12, 0.05, 0.16, 0.015, 2), x: -0.17, y: 1.41, z: 0, rz: 0.25, color: 0x191d24 });
    bodyParts.push({ geo: roundedBox(0.12, 0.05, 0.16, 0.015, 2), x: 0.17, y: 1.41, z: 0, rz: -0.25, color: 0x191d24 });
    bodyParts.push({ w: 0.18, h: 0.025, d: 0.02, x: 0, y: 1.29, z: 0.138, color: accent });
    bodyParts.push({ geo: new THREE.SphereGeometry(0.118, 12, 10), y: 1.69, sx: 0.96, sy: 1.05, sz: 1.06, color: 0x1d2129 });
    bodyParts.push({ geo: roundedBox(0.175, 0.052, 0.04, 0.012, 1), y: 1.67, z: 0.096, color: accent });
  } else {
    // 平民服饰细节
    if (outfit.coat) {
      bodyParts.push({ geo: loftY([{ y: 0.68, hw: 0.20, hd: 0.125 }, { y: 0.98, hw: 0.176, hd: 0.115 }], 14), color: shirt });
    }
    if (outfit.hood) {
      bodyParts.push({ geo: roundedBox(0.20, 0.12, 0.11, 0.03, 2), y: 1.46, z: -0.075, color: shirt });
    }
    if (outfit.scarf) {
      bodyParts.push({ geo: new THREE.TorusGeometry(0.088, 0.028, 6, 12), y: 1.47, rx: Math.PI / 2, color: accent });
    }
    if (outfit.tie) {
      bodyParts.push({ w: 0.11, h: 0.16, d: 0.014, x: 0, y: 1.33, z: 0.128, color: accent });
      bodyParts.push({ w: 0.032, h: 0.22, d: 0.016, x: 0, y: 1.24, z: 0.134, color: 0x7a1c28 });
    }
    if (outfit.pack) {
      bodyParts.push({ geo: roundedBox(0.26, 0.34, 0.15, 0.03, 2), y: 1.21, z: -0.175, color: 0x1c222e });
      bodyParts.push({ w: 0.22, h: 0.025, d: 0.02, x: 0, y: 1.26, z: -0.25, color: accent });
    }
    if (outfit.bag) {
      bodyParts.push({ w: 0.038, h: 0.50, d: 0.24, x: 0.02, y: 1.18, z: 0.0, rz: 0.52, color: belt });
      bodyParts.push({ geo: roundedBox(0.08, 0.18, 0.22, 0.02, 2), x: -0.19, y: 0.95, z: -0.02, color: accent });
    }
    // 发型 / 帽子
    if (outfit.cap) {
      bodyParts.push({ geo: new THREE.SphereGeometry(0.104, 10, 8, 0, Math.PI * 2, 0, Math.PI * 0.55), y: 1.71, color: 0x1d2330 });
      bodyParts.push({ w: 0.15, h: 0.016, d: 0.08, x: 0, y: 1.72, z: 0.09, rx: 0.12, color: accent });
    } else if (style === 3) {
      bodyParts.push({ geo: new THREE.SphereGeometry(0.098, 10, 8), y: 1.74, sy: 0.4, z: -0.01, color: hair });
    } else {
      bodyParts.push({
        geo: loftY([
          { y: 1.68, hw: 0.100, hd: 0.096 },
          { y: 1.75, hw: 0.101, hd: 0.101 },
          { y: 1.80, hw: 0.072, hd: 0.076 },
        ], 14),
        z: -0.01, color: hair,
      });
      if (style === 1 || style === 4) {
        bodyParts.push({
          geo: roundedBox(0.18, style === 4 ? 0.26 : 0.13, 0.075, 0.025, 2),
          y: style === 4 ? 1.64 : 1.72, z: -0.095, color: hair,
        });
      }
    }
  }

  if (!isGuard) {
    if (outfit.shades && !isCop) {
      bodyParts.push({ w: 0.165, h: 0.038, d: 0.018, x: 0, y: 1.675, z: 0.098, color: face });
    } else {
      bodyParts.push({ w: 0.030, h: 0.022, d: 0.014, x: -0.042, y: 1.675, z: 0.095, color: face });
      bodyParts.push({ w: 0.030, h: 0.022, d: 0.014, x: 0.042, y: 1.675, z: 0.095, color: face });
    }
    bodyParts.push({ w: 0.046, h: 0.012, d: 0.012, x: 0, y: 1.59, z: 0.094, color: 0x6a3828 });
  }

  const smoke = !isCop && !isGuard && rng() < 0.16;
  const makeArmMesh = (isRight) => {
    const parts = [
      { geo: new THREE.SphereGeometry(0.062, 8, 6), y: -0.02, color: shirt },
      { geo: new THREE.CylinderGeometry(0.058, 0.048, 0.22, 10), y: -0.13, color: shirt },
      { geo: new THREE.CylinderGeometry(0.048, 0.040, 0.18, 10), y: -0.31, color: shirt },
      { geo: new THREE.CylinderGeometry(0.044, 0.042, 0.032, 10), y: -0.39, color: accent },
      { geo: new THREE.SphereGeometry(0.045, 8, 6), y: -0.445, z: 0.005, sx: 0.9, sy: 1.15, sz: 0.75, color: isGuard ? 0x181a20 : skin },
    ];
    if (smoke && isRight) {
      parts.push({ geo: new THREE.CylinderGeometry(0.008, 0.008, 0.09, 6), y: -0.445, z: 0.072, rx: 0.78, color: 0xf2ede0 });
      parts.push({ w: 0.022, h: 0.022, d: 0.022, x: 0, y: -0.412, z: 0.104, color: 0xff7a2e });
    }
    const m = new THREE.Mesh(mergeColoredGeos(parts), pedMat);
    m.position.set(isRight ? 0.232 : -0.232, 1.39, 0);
    m.castShadow = true;
    return m;
  };

  const makeLegMesh = (side) => {
    const parts = [
      { geo: new THREE.SphereGeometry(0.072, 8, 6), y: -0.02, color: pants },
      { geo: new THREE.CylinderGeometry(0.074, 0.060, 0.40, 10), y: -0.22, color: pants },
      { geo: new THREE.CylinderGeometry(0.060, 0.048, 0.38, 10), y: -0.61, color: pants },
      { geo: roundedBox(0.128, 0.088, 0.24, 0.028, 2), y: -0.845, z: 0.034, color: shoe },
      { geo: roundedBox(0.132, 0.026, 0.25, 0.010, 1), y: -0.882, z: 0.034, color: 0x0e0f14 },
    ];
    if (isGuard) {
      parts.push({ geo: roundedBox(0.088, 0.085, 0.036, 0.014, 1), y: -0.42, z: 0.056, color: 0x16181f });
    }
    const m = new THREE.Mesh(mergeColoredGeos(parts), pedMat);
    m.position.set(side * 0.092, PED_HIP_Y, 0);
    m.castShadow = true;
    return m;
  };

  const body = new THREE.Mesh(mergeColoredGeos(bodyParts), pedMat);
  body.castShadow = true;
  const armL = makeArmMesh(false);
  const armR = makeArmMesh(true);
  const legL = makeLegMesh(-1);
  const legR = makeLegMesh(1);

  // 守卫/警员右手法器挂点（rotation.x = Math.PI/2 保证抬臂瞄准时枪口朝前）
  const gunParts = isGuard
    ? [
        { w: 0.052, h: 0.068, d: 0.26, x: 0, y: 0.02, z: 0.04, color: 0x1c2028 },
        { w: 0.030, h: 0.030, d: 0.18, x: 0, y: 0.025, z: 0.24, color: 0x3b4250 },
        { w: 0.034, h: 0.13, d: 0.042, x: 0, y: -0.07, z: 0.10, rx: -0.18, color: 0x14161c },
        { w: 0.038, h: 0.10, d: 0.045, x: 0, y: -0.06, z: -0.05, rx: 0.22, color: 0x16181e },
      ]
    : [
        { w: 0.042, h: 0.052, d: 0.21, x: 0, y: 0.018, z: 0.04, color: 0x2a303a },
        { w: 0.036, h: 0.095, d: 0.044, x: 0, y: -0.055, z: -0.04, rx: 0.2, color: 0x16181e },
      ];
  const guardGun = new THREE.Mesh(mergeColoredGeos(gunParts), pedMat);
  guardGun.position.set(0, -0.44, 0.04);
  guardGun.rotation.x = Math.PI / 2;
  guardGun.visible = false;
  armR.add(guardGun);

  g.add(body, armL, armR, legL, legR);

  /* 体型差异 */
  g.scale.set(randRange(rng, 0.95, 1.05), randRange(rng, 0.93, 1.07), randRange(rng, 0.95, 1.05));

  g.userData.arms = [armL, armR];
  g.userData.legs = [legL, legR];
  g.userData.armL = armL;
  g.userData.armR = armR;
  g.userData.legL = legL;
  g.userData.legR = legR;
  g.userData.body = body;
  g.userData.guardGun = guardGun;
  g.userData.shirt = shirt;
  g.userData.outfit = isCop ? 'cop' : isGuard ? 'guard' : outfit.id;
  g.userData.smoke = smoke;
  return g;
}

/**
 * 取行人的网格（必要时创建）
 * @param ped 行人对象
 * @returns THREE.Group
 */
export function pedMesh(ped) {
  if (!ped) return null;
  if (!ped.mesh) {
    const role = ped.role || (ped.isCop ? 'cop' : ped.isGuard ? 'guard' : 'civilian');
    const mesh = makePedMesh(ped.tint, role);
    mesh.position.set(ped.x, ped.y ?? 0, ped.z);
    mesh.rotation.y = ped.angle;
    ped.mesh = mesh;
    if (G.scene) G.scene.add(mesh);
  }
  return ped.mesh;
}

/* ---------------- 生成 ---------------- */

/**
 * 生成一个行人
 * @param x 世界坐标
 * @param z 世界坐标
 * @param opts 可选 { role: 'civilian'|'cop'|'guard', tint }
 */
export function spawnPed(x, z, opts = {}) {
  if (!G.scene) return null;

  // 防止无限增长
  if (G.npcs.length > 140) despawnOldestPed();

  const role = opts.role || (opts.isCop ? 'cop' : opts.isGuard ? 'guard' : 'civilian');
  const mesh = makePedMesh(opts.tint, role);
  mesh.position.set(x, terrainHeightAt(x, z), z);
  G.scene.add(mesh);

  /* 性格：抽烟的、以及另外约两成人愿意在街上闲站，其余慢慢走 */
  const loiter = role === 'civilian' && (!!mesh.userData.smoke || rng() < 0.22);

  const ped = {
    mesh,
    role,
    x, z, y: terrainHeightAt(x, z),
    angle: rng() * Math.PI * 2,
    speed: 0,
    radius: PED_RADIUS,
    targetX: x, targetZ: z,
    state: 'walk',
    hp: 30,
    dead: false,
    civilian: true,
    isGuard: false,
    guardPost: null,
    timer: 0,
    walkPhase: rng() * 6.28,
    tint: mesh.userData.shirt,   // 上衣颜色
    deathTimer: 0,
    shootTimer: 0,
    /* 闲站：在出生点附近晃，走到就停 3~8 秒 */
    homeX: x, homeZ: z,
    loiter,
    idleTimer: 0,
    chatCd: 0,
    chatTarget: null,
    /* 恐慌 */
    panicTimer: 0,
    panicUntil: 0,
    panicFromX: undefined,
    panicFromZ: undefined,
    panicActive: false,
    panicSpread: false,
    panicWander: 0,
    deathPanic: false,
  };

  pickTarget(ped);
  G.npcs.push(ped);
  return ped;
}

/**
 * 抢车后：被赶下车的司机逃跑。
 * 威胁点取玩家（抢车的人），这样他会沿着远离车主的方向跑开。
 */
export function spawnPedCar(ped) {
  if (!ped) return;
  ped.isGuard = false;
  ped.guardPost = null;
  ped.civilian = true;
  const p = G.player;
  startPanic(ped, 6, p ? p.x : ped.x, p ? p.z : ped.z);
  ped.panicTimer = Math.max(ped.panicTimer, 6);
  ped.panicUntil = pedClock + ped.panicTimer;
}

/* ---------------- 目标选择 ---------------- */

/**
 * 在附近找可走点。
 * 行人不用路网图：这里给候选点打分，优先人行道、避免站上沥青，
 * 半路横穿马路会加分（只有附近没有别的选择时才发生）。
 * 闲站的人以出生点为圆心，不会走远。
 */
function pickTarget(ped) {
  const hx = ped.loiter ? (ped.homeX ?? ped.x) : ped.x;
  const hz = ped.loiter ? (ped.homeZ ?? ped.z) : ped.z;
  const rMin = ped.loiter ? 2.5 : 4;
  const rMax = ped.loiter ? 9 : 16;

  let bestX = ped.x, bestZ = ped.z, bestScore = Infinity;
  for (let i = 0; i < 14; i++) {
    const a = rng() * Math.PI * 2;
    const r = randRange(rng, rMin, rMax);
    const nx = hx + Math.cos(a) * r;
    const nz = hz + Math.sin(a) * r;
    const c = worldToCell(nx, nz);
    if (!isDrivable(c.cx, c.cy)) continue;

    let score = r;
    if (onAsphalt(nx, nz)) score += 120;              // 别站在马路中间
    if (crossingCost(ped.x, ped.z, nx, nz) === 2) score += 45;  // 别半路横穿
    if (score < bestScore) { bestScore = score; bestX = nx; bestZ = nz; }
  }

  if (bestScore === Infinity) {
    // 一个候选都不合格：就在脚边挪一小步，等下一轮再挑
    const a = rng() * Math.PI * 2;
    bestX = ped.x + Math.cos(a) * 2.5;
    bestZ = ped.z + Math.sin(a) * 2.5;
  }
  ped.targetX = bestX;
  ped.targetZ = bestZ;
}

/* ---------------- 更新 ---------------- */

/**
 * 行人每帧更新
 * @param dt 秒
 * @param ctx { player } 可选
 */
export function updatePeds(dt, ctx) {
  const p = (ctx && ctx.player) || G.player;
  if (!p) return;

  pedClock += dt;
  /* 新爆炸 → 30 米内恐慌；每帧只多扫一遍爆炸数组（通常为空） */
  panicFromExplosions();

  for (let i = G.npcs.length - 1; i >= 0; i--) {
    const ped = G.npcs[i];
    if (!ped) continue;

    // 受击击退速度衰减（存活与临终倒地期间均生效）
    if (ped.hitStun > 0) ped.hitStun = Math.max(0, ped.hitStun - dt);
    if (ped.knockVx || ped.knockVz) {
      ped.x += ped.knockVx * dt;
      ped.z += ped.knockVz * dt;
      resolveCollisions(ped, ped.radius);
      const decay = Math.exp(-8.5 * dt);
      ped.knockVx *= decay;
      ped.knockVz *= decay;
      if (Math.hypot(ped.knockVx, ped.knockVz) < 0.08) {
        ped.knockVx = 0;
        ped.knockVz = 0;
      }
    }

    if (ped.dead) {
      /* 有人被撞死 / 打死 → 周围的人四散（撞人逻辑在 street.js，只能在这里补） */
      if (!ped.deathPanic) {
        ped.deathPanic = true;
        panicPedsAround(ped.x, ped.z, 30, 4);
      }
      if (ped.deathFall != null && ped.deathFall < 1) {
        ped.deathFall = Math.min(1, ped.deathFall + dt / 0.35);
        const ease = 1 - (1 - ped.deathFall) * (1 - ped.deathFall);
        if (ped.mesh) {
          ped.y = damp(ped.y ?? terrainHeightAt(ped.x, ped.z), terrainHeightAt(ped.x, ped.z), 12, dt);
          ped.mesh.rotation.x = -Math.PI * 0.5 * ease;
          ped.mesh.position.set(ped.x, ped.y + 0.4 * ease, ped.z);
        }
      }
      ped.deathTimer += dt;
      if (ped.deathTimer > 8) {
        disposePed(ped);
        G.npcs.splice(i, 1);
      }
      continue;
    }

    ped.timer -= dt;

    /* 玩家举枪瞄准（非驾车）→ 8 米内路人拔腿就跑；每人每 2 秒最多一次 */
    if (!p.inVehicle && p.ads === true && p.weapon && p.weapon !== 'fists' && !ped.isGuard) {
      const now = G.time || 0;
      const ad = Math.hypot(p.x - ped.x, p.z - ped.z);
      if (ad < 8 && (ped.aimPanicAt == null || now - ped.aimPanicAt >= 2)) {
        ped.aimPanicAt = now;
        startPanic(ped, 4, p.x, p.z);
      }
    }

    /* 外部（main.js 开枪回调 / combat.js 中弹 / street.js 抢车）直接把 state
       设成 flee 时，补上威胁点并向外扩散一次。 */
    if (ped.state === 'flee' && !ped.isGuard && !ped.panicActive) {
      startPanic(ped, clamp(ped.panicTimer || 4, 3, 6), p.x, p.z);
    }
    if (ped.state === 'flee' && ped.panicActive) spreadPanic(ped);

function avoidVehicles(ped) {
  if (!G.vehicles) return;
  for (let i = 0; i < G.vehicles.length; i++) {
    const v = G.vehicles[i];
    if (!v || v.destroyed) continue;
    const dx = v.x - ped.x, dz = v.z - ped.z;
    if (dx * dx + dz * dz > 36) continue;
    if (Math.abs((v.y ?? 0) - (ped.y ?? 0)) > 2.0) continue;
    const h = circleVsOBB(ped.x, ped.z, ped.radius, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle);
    if (h) { ped.x += h.nx * h.depth; ped.z += h.nz * h.depth; }
  }
}

    // 守卫：回到岗位并向玩家开火
    if (ped.isGuard && ped.guardPost) {
      const gp = ped.guardPost;
      const gd = Math.hypot(p.x - gp.x, p.z - gp.z);
      ped.aiming = gd < gp.radius;
      if (ped.aiming) {
        // 在岗位范围内：面向玩家
        ped.angle = dampAngle(ped.angle, Math.atan2(p.x - ped.x, p.z - ped.z), 8, dt);
        ped.speed = damp(ped.speed, 0, 8, dt);

        // 开火
        ped.shootTimer -= dt;
        if (ped.shootTimer <= 0) {
          ped.shootTimer = randRange(rng, 1.1, 2.4);
          fireAt(ped, p);
        }
      } else {
        // 走回岗位
        const dx = gp.x - ped.x, dz = gp.z - ped.z;
        ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), 6, dt);
        ped.speed = damp(ped.speed, WALK_SPEED * 1.2, 6, dt);
        ped.x += Math.sin(ped.angle) * ped.speed * dt;
        ped.z += Math.cos(ped.angle) * ped.speed * dt;
        resolveCollisions(ped, ped.radius);
        avoidVehicles(ped);
      }
      applyAnimation(ped, dt);
      syncMesh(ped, dt);
      continue;
    }

    // 恐慌状态
    if (ped.state === 'flee') {
      // 外部回调可能把计时器拉到 7 秒；统一收在 3~6 秒的恐慌区间内
      if (ped.panicTimer > 6) ped.panicTimer = 6;
      ped.panicTimer -= dt;
      ped.panicUntil = pedClock + Math.max(0, ped.panicTimer);
      if (ped.panicTimer <= 0) {
        ped.state = 'walk';
        ped.panicTimer = 0;
        ped.panicUntil = 0;
        ped.panicActive = false;
        ped.panicFromX = undefined;
        ped.panicFromZ = undefined;
        pickTarget(ped);
      } else {
        // 远离威胁点（枪声 / 爆炸 / 撞人处），而不是永远远离玩家
        const fromX = ped.panicFromX ?? p.x;
        const fromZ = ped.panicFromZ ?? p.z;
        const dx = ped.x - fromX, dz = ped.z - fromZ;
        // 加一点切向偏移，避免所有人踩同一条线
        const away = Math.atan2(dx, dz) + ped.panicWander;
        ped.angle = dampAngle(ped.angle, away, 9, dt);
        ped.speed = damp(ped.speed, FLEE_SPEED, 9, dt);
        ped.x += Math.sin(ped.angle) * ped.speed * dt;
        ped.z += Math.cos(ped.angle) * ped.speed * dt;
        resolveCollisions(ped, ped.radius);
        avoidVehicles(ped);

        // 跑进海里就停下
        const c = worldToCell(ped.x, ped.z);
        if (!isDrivable(c.cx, c.cy)) {
          ped.x -= Math.sin(ped.angle) * ped.speed * dt;
          ped.z -= Math.cos(ped.angle) * ped.speed * dt;
          ped.speed *= 0.6;
        }
        applyAnimation(ped, dt);
        syncMesh(ped, dt);
        continue;
      }
    }

    // 玩家高速逼近 → 恐慌（与枪声同等对待）
    if (!ped.isGuard && ped.state !== 'flee') {
      const pd = Math.hypot(p.x - ped.x, p.z - ped.z);
      const fast = p.speed > 5.5 || (p.inVehicle && p.speed > 9);
      if (pd < 12 && fast) startPanic(ped, 5, p.x, p.z);
    }

    /* 闲站：走到地方就停下来抽烟 / 聊天；恐慌优先级高于它 */
    if (ped.state === 'idle') {
      ped.speed = damp(ped.speed, 0, 8, dt);
      ped.idleTimer -= dt;
      ped.chatCd -= dt;
      if (ped.chatCd <= 0) {
        ped.chatCd = randRange(rng, 0.8, 1.6);
        // 附近还有闲站的人就转过去面对面（成对聊天）
        let partner = null, bd = 3.6 * 3.6;
        for (let k = 0; k < G.npcs.length; k++) {
          const o = G.npcs[k];
          if (!o || o === ped || o.dead || o.state !== 'idle') continue;
          const ox = o.x - ped.x, oz = o.z - ped.z;
          const d2 = ox * ox + oz * oz;
          if (d2 < bd) { bd = d2; partner = o; }
        }
        ped.chatTarget = partner;
      }
      const ct = ped.chatTarget;
      if (ct && !ct.dead && ct.state === 'idle') {
        ped.angle = dampAngle(ped.angle, Math.atan2(ct.x - ped.x, ct.z - ped.z), 3, dt);
      }
      if (ped.idleTimer <= 0) {
        ped.state = 'walk';
        ped.chatTarget = null;
        ped.timer = randRange(rng, 2.5, 6.5);
        pickTarget(ped);
      }
      applyAnimation(ped, dt);
      syncMesh(ped, dt);
      continue;
    }

    // 常态漫游
    if (ped.timer <= 0) {
      ped.timer = randRange(rng, 2.5, 6.5);
      pickTarget(ped);
    }

    const dx = ped.targetX - ped.x, dz = ped.targetZ - ped.z;
    const d = Math.hypot(dx, dz);
    if (d < 1.2) {
      ped.speed = damp(ped.speed, 0, 8, dt);
      if (ped.loiter && rng() < 0.7) {
        // 闲站的人到位后停 3~8 秒，而不是立刻折返
        ped.state = 'idle';
        ped.idleTimer = randRange(rng, 3, 8);
        ped.chatCd = 0;
        ped.chatTarget = null;
      } else {
        ped.timer = Math.min(ped.timer, randRange(rng, 0.6, 2.2));
      }
    } else {
      ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), 5, dt);
      ped.speed = damp(ped.speed, WALK_SPEED, 5, dt);
      ped.x += Math.sin(ped.angle) * ped.speed * dt;
      ped.z += Math.cos(ped.angle) * ped.speed * dt;
      resolveCollisions(ped, ped.radius);
      avoidVehicles(ped);

      const c = worldToCell(ped.x, ped.z);
      if (!isDrivable(c.cx, c.cy)) {
        ped.x -= Math.sin(ped.angle) * ped.speed * dt;
        ped.z -= Math.cos(ped.angle) * ped.speed * dt;
        pickTarget(ped);
      }
    }

    applyAnimation(ped, dt);
    syncMesh(ped, dt);
  }
}

/** 真双腿交替步态 + 双臂反向摆动 + 持枪瞄准平滑过渡 */
function applyAnimation(ped, dt) {
  const ud = ped.mesh.userData;
  ped.walkPhase += ped.speed * dt * 2.6;
  ped.shootRecoil = damp(ped.shootRecoil || 0, 0, 12, dt);
  const swing = Math.min(1, ped.speed / FLEE_SPEED);
  const s = Math.sin(ped.walkPhase * 2.4);
  const fleeing = ped.state === 'flee';
  const idle = ped.state === 'idle' || ped.speed < 0.18;

  if (ud.guardGun) ud.guardGun.visible = !!ped.isGuard;

  if (ud.body) {
    const by = idle ? Math.sin(pedClock * 1.4 + ped.walkPhase) * 0.006 : Math.abs(s) * (fleeing ? 0.055 : 0.03) * swing;
    const bz = idle ? Math.sin(pedClock * 0.9 + ped.walkPhase) * 0.018 : s * (fleeing ? 0.075 : 0.045) * swing;
    const bx = fleeing && !idle ? -0.22 * Math.max(0.35, swing) : 0;
    ud.body.position.y = damp(ud.body.position.y, by, 14, dt);
    ud.body.rotation.z = damp(ud.body.rotation.z, bz, 14, dt);
    ud.body.rotation.x = damp(ud.body.rotation.x, bx, 12, dt);
  }

  const legAmp = idle ? 0 : (fleeing ? 0.68 : 0.48) * swing;
  const targetLegL = legAmp * s;
  const targetLegR = -legAmp * s;
  if (ud.legL) ud.legL.rotation.x = damp(ud.legL.rotation.x, targetLegL, 14, dt);
  if (ud.legR) ud.legR.rotation.x = damp(ud.legR.rotation.x, targetLegR, 14, dt);

  let targetArmL = idle ? Math.sin(pedClock * 1.4 + ped.walkPhase) * 0.025 : -legAmp * 0.72 * s;
  let targetArmR = idle ? -Math.sin(pedClock * 1.4 + ped.walkPhase) * 0.025 : legAmp * 0.72 * s;
  if (ped.isGuard) {
    if (ped.aiming) {
      targetArmR = -1.48 - (ped.shootRecoil || 0) * 0.25;
      targetArmL = -0.35;
    } else {
      targetArmR = -0.45;
    }
  }
  if (ud.armL) ud.armL.rotation.x = damp(ud.armL.rotation.x, targetArmL, 14, dt);
  if (ud.armR) ud.armR.rotation.x = damp(ud.armR.rotation.x, targetArmR, 16, dt);
}

function syncMesh(ped, dt = 0.016) {
  // 贴地：跟随地形高度
  ped.y = damp(ped.y, terrainHeightAt(ped.x, ped.z), 10, dt);
  /* 渲染插值：网格位置按上一步→这一步的真实位移插值（物理仍用当前值） */
  const alpha = G.renderAlpha ?? 1;
  const px = ped.renderX ?? ped.x;
  const pz = ped.renderZ ?? ped.z;
  const pa = ped.renderAngle ?? ped.angle;
  ped.renderX = ped.x;
  ped.renderZ = ped.z;
  ped.renderAngle = ped.angle;
  const rx = px + (ped.x - px) * alpha;
  const rz = pz + (ped.z - pz) * alpha;
  const ry = pa + angleDiff(ped.angle, pa) * alpha;
  ped.mesh.position.set(rx, ped.y, rz);
  ped.mesh.rotation.y = ry;
}

/** 守卫向玩家开火 */
function fireAt(ped, player) {
  // 看不到玩家就别开枪。6 参 3D 视线判定：眼高参与遮挡测试，
  // 所以站在楼顶/桥上俯射不会被误判成「隔着一栋楼」。
  const pedEye = (ped.y ?? terrainHeightAt(ped.x, ped.z)) + 1.3;
  const playerEye = (player.y ?? terrainHeightAt(player.x, player.z)) + 1.2;
  if (!lineOfSight(ped.x, pedEye, ped.z, player.x, playerEye, player.z)) return;
  ped.shootRecoil = 1;
  /* 按世界坐标做距离衰减 / 左右定位；老环境没有 sfxAt 时退回单声道 */
  const Audio = window.NB?.Audio;
  if (Audio?.sfxAt) Audio.sfxAt('shot', ped.x, ped.z);
  else Audio?.sfx('shot');
  const pedY = ped.y ?? terrainHeightAt(ped.x, ped.z);
  const playerY = player.y ?? terrainHeightAt(player.x, player.z);
  const fx = ped.x, fy = pedY + 1.3, fz = ped.z;
  // 警卫开枪也会吓跑附近路人（警卫自己不会逃，由 startPanic 过滤）
  panicPedsAround(fx, fz, 25, 4);
  const dx = player.x - fx, dz = player.z - fz;
  const len = Math.hypot(dx, dz) || 1;
  const dir = {
    x: dx / len + (rng() - 0.5) * 0.12,
    y: ((playerY + 1.2) - fy) / len + (rng() - 0.5) * 0.05,
    z: dz / len + (rng() - 0.5) * 0.12,
  };
  const dl = Math.hypot(dir.x, dir.y, dir.z) || 1;
  dir.x /= dl; dir.y /= dl; dir.z /= dl;

  import('./combat.js').then((m) => {
    m.spawnBullet(fx, fy, fz, dir.x, dir.y, dir.z, 8, 50, false);
  });
}

/* ---------------- 增删 ---------------- */

/**
 * 释放一名行人的 GPU 资源并从场景摘掉（不改 G.npcs，由调用方决定何时 splice）。
 * 行人的几何体是每人一份的合并网格；材质是共享的 pedMat，绝不能跟着释放。
 */
export function disposePed(ped) {
  const mesh = ped && ped.mesh;
  if (!mesh) return;
  if (mesh.parent) mesh.parent.remove(mesh);
  mesh.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry?.dispose();
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) if (m && m !== pedMat) m.dispose();
  });
  ped.mesh = null;
}

/** 移除最老的行人 */
function despawnOldestPed() {
  for (let i = 0; i < G.npcs.length; i++) {
    if (!G.npcs[i].dead) {
      disposePed(G.npcs[i]);
      G.npcs.splice(i, 1);
      return;
    }
  }
}

/** 回收离玩家太远的行人 */
export function despawnFarPeds() {
  const p = G.player;
  if (!p) return;
  for (let i = G.npcs.length - 1; i >= 0; i--) {
    const ped = G.npcs[i];
    if (ped.dead) continue;
    // 任务守卫不回收；徒步警员（isGuard 也成立）可以回收
    if (ped.isGuard && !ped.isCop) continue;
    const d = Math.hypot(ped.x - p.x, ped.z - p.z);
    if (d > 110) {
      disposePed(ped);
      G.npcs.splice(i, 1);
    }
  }
}

/** 在玩家周围补充行人到目标密度 */
export function maintainPedDensity(target = 30) {
  const p = G.player;
  if (!p) return;
  let near = 0;
  for (const ped of G.npcs) {
    if (ped.dead || ped.isGuard) continue;
    if (Math.hypot(ped.x - p.x, ped.z - p.z) < 90) near++;
  }
  let toSpawn = target - near;
  let guard = 0;
  while (toSpawn > 0 && guard++ < 12) {
    const pt = pickSidewalkPoint(p.x, p.z, 25, 85);
    if (!pt) continue;
    spawnPed(pt.x, pt.z);
    toSpawn--;
  }
}
