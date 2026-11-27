/* ============================================================
   vehicles.js — 程序化载具、街头物理、交通 AI
   《潮位 TIDE LINE》
   ------------------------------------------------------------
   约定：
   · 本模块只依赖 three / state.js / core.js / npc.js，不 import city.js
   · 城市数据通过 G.city 访问
   · createVehicle 只造车，**不入列** G.vehicles（注册由调用方负责，避免重复入列）
   · 玩家驾驶时：updateVehicle 读取 ctx.controls 或 ctx.input/Input；
     若外部自己写 v.throttle/v.steer，请设置 v.ctrlMode = 'external'
   · 上下车（F 键）由 main.js 的 toggleVehicle 负责；本模块只负责
     「AI 被抢 → 弃车跑掉」、路边停车（maintainParkedCars）、
     警车追击与路网行驶（含路口让行）
   · 路边停放车带 parked 标记、driver 为 null：updateVehicle 只同步网格，
     不跑物理；被抢走后标记自动清除，回到常规载具物理
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { loftX } from './shapes.js';
import { obbVsAABB, obbVsOBB } from './physics.js';
import { MAP_W, MAP_H, CELL_BRIDGE } from './mapdata.js';
import { G, resolveCollisions, worldToCell, isDrivable, isRoad, terrainHeightAt, surfaceHeightAt, slopeAt } from './state.js';
import { clamp, lerp, normAngle, angleDiff, makeRng, randRange, randInt, pick, Input, TAU, damp } from './core.js';
import { spawnPed, spawnPedCar } from './npc.js';

/* ============================================================
   载具类型表
   ============================================================ */

export const VEHICLE_TYPES = {
  /* maxSpeed 极速 / accel 加速 / brake 制动 / turn 转向 / mass 质量 / len 车长 / wid 车宽
     grip 横向抓地 / drift 漂移倾向 / cam 第三人称跟车距离 */
  sedan:     { label: '轿车',   maxSpeed: 32, accel: 14, brake: 22, turn: 2.55, mass: 1.00, len: 4.4, wid: 2.00, grip: 7.0, drift: 1.00, cam: 7.2, color: 0x2b3a67, roof: 0x1b2440 },
  sports:    { label: '跑车',   maxSpeed: 47, accel: 22, brake: 28, turn: 3.10, mass: 0.80, len: 4.2, wid: 1.90, grip: 9.0, drift: 1.15, cam: 7.0, color: 0xd42b6b, roof: 0x8c1d47 },
  muscle:    { label: '肌肉车', maxSpeed: 42, accel: 19, brake: 24, turn: 2.65, mass: 1.15, len: 4.6, wid: 2.00, grip: 8.0, drift: 1.25, cam: 7.4, color: 0xe05824, roof: 0x1e2028 },
  suv:       { label: '越野车', maxSpeed: 34, accel: 15, brake: 22, turn: 2.35, mass: 1.55, len: 4.8, wid: 2.15, grip: 6.5, drift: 0.90, cam: 7.8, color: 0x3b4d42, roof: 0x26322b },
  van:       { label: '厢货',   maxSpeed: 26, accel: 10, brake: 17, turn: 1.95, mass: 1.60, len: 5.4, wid: 2.30, grip: 6.0, drift: 0.80, cam: 8.2, color: 0x3d6b4a, roof: 0x2a4d34 },
  taxi:      { label: '出租车', maxSpeed: 30, accel: 12, brake: 20, turn: 2.45, mass: 1.10, len: 4.6, wid: 2.00, grip: 7.0, drift: 1.00, cam: 7.2, color: 0xf2b21c, roof: 0xd69512 },
  truck:     { label: '卡车',   maxSpeed: 22, accel: 8,  brake: 14, turn: 1.60, mass: 2.40, len: 7.0, wid: 2.60, grip: 5.5, drift: 0.70, cam: 8.8, color: 0x4a4f5c, roof: 0x353a45 },
  police:    { label: '警车',   maxSpeed: 40, accel: 17, brake: 26, turn: 2.85, mass: 1.20, len: 4.7, wid: 2.10, grip: 8.5, drift: 1.10, cam: 7.2, color: 0x1c2333, roof: 0xf2f2f2 },
  moto:      { label: '机车',   maxSpeed: 46, accel: 24, brake: 30, turn: 3.60, mass: 0.35, len: 2.2, wid: 0.80, grip: 6.0, drift: 0.85, cam: 6.4, color: 0x1c2432, roof: 0x28c7d8 },
  ambulance: { label: '救护车', maxSpeed: 33, accel: 13, brake: 21, turn: 2.10, mass: 1.80, len: 5.5, wid: 2.35, grip: 6.2, drift: 0.80, cam: 8.4, color: 0xf4f6fa, roof: 0xe6293d },
};
/* ------------------------------------------------------------
   常量
   ------------------------------------------------------------ */
const LANE_OFFSET = 2.5;      // 靠右行驶的车道偏移（单位：米）
const MAX_TRAFFIC = 24;       // 交通车总数上限（真实路网 + 大图，20 辆仍够热闹）
const FAR_LOD = 80;           // 超过该距离的 AI 车降频更新
const WHEEL_R = 0.42;                 // 兜底半径：没有登记的车型才用
/* 轮距贴合的车身半宽参考高度：沿用旧轮轴高度，轮径变小不要连带把轮距收窄 */
const TRACK_BODY_Y = 0.42;
/* 轮径按车型收：轮胎直径 / 车高保持在 0.42–0.60（轿车）与 0.35–0.50（高车身），
   否则 1.08 m 高的跑车会顶着几乎齐腰高的「马车轮」。 */
const WHEEL_R_BY_KIND = {
  sedan: 0.33, taxi: 0.33, police: 0.33, muscle: 0.33,
  sports: 0.32,
  suv: 0.38,
  van: 0.36, ambulance: 0.36,
  truck: 0.50,
  moto: 0.32,
};
/* 车身倾角只跟随「路面」：四角采样先夹到中心 ±0.12 m（路缘 0.13 m 的量级），
   再由这两个上限兜底。见 updateVehiclePose 的四轮贴地段。 */
const MAX_CORNER_STEP = 0.12;
const MAX_ROLL = 0.12;    // 6.9°
const MAX_PITCH = 0.16;   // 9.2°：重庆最陡的街约 15% = 8.5°
const GRAVITY = 9.81;         // 重力加速度（坡度阻力用）
const SLOPE_DRAG = 0.55;      // 坡度阻力系数：1.0 = 真实重力分量，0.55 让山城还能开得动
const ROLL_LINEAR = 0.12;     // 滚阻（线性项，单位 1/s）
const CRASH_LINEAR = 0.9;     // 撞墙伤害线性项（低速擦碰便宜）
const CRASH_QUAD = 0.26;      // 撞墙伤害平方项（高速才致命）
const WALL_CRASH_SPEED = 3.2; // 跑车极速下约 5° 的擦墙也应沿墙滑行
const GRIP_RECOVERY_TIME = 0.28;
const IMPACT_SHAKE_TIME = 0.36;
const TRAFFIC_TYPES = ['sedan', 'sedan', 'taxi', 'van', 'truck', 'sports', 'muscle', 'suv', 'moto', 'ambulance', 'sedan', 'taxi'];

/* 路边停车（不占交通配额，单独计数） */
const PARKED_MAX = 14;         // 停放车上限
const PARKED_NEAR = 85;        // 只在玩家这个半径内找车位
const PARKED_FAR = 150;        // 超出这个距离就回收
const PARKED_OFFSET = 5.2;     // 距路面中线：车道 2.5、路面半宽 6，贴着路缘停
const PARKED_GAP = 3.0;        // 与其它车的最小间隙（另加车身长度的一半）
const PARKED_EVERY = 0.35;     // 补车间隔（秒），避免每帧扫路网
const PARKED_TYPES = ['sedan', 'taxi', 'van', 'sports', 'muscle', 'suv', 'moto', 'ambulance', 'sedan'];

const rng = makeRng(0x5EED17);

/* ============================================================
   音频桥接（G.audio 优先，其次 window.NB.Audio）
   ============================================================ */
function audioApi() {
  if (G.audio && typeof G.audio.sfx === 'function') return G.audio;
  if (typeof window !== 'undefined' && window.NB && window.NB.Audio) return window.NB.Audio;
  return null;
}

function sfx(name, opts) {
  const a = audioApi();
  if (a) a.sfx(name, opts);
}

/* ============================================================
   粒子系统：轮胎烟 / 撞击火花 / 燃烧黑烟
   —— 全部用程序化 canvas 贴图，无外部素材
   ============================================================ */

function makeSoftTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.45, 'rgba(255,255,255,0.5)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

class Puffs {
  constructor(max, size, blending, texture) {
    this.max = max;
    this.count = 0;
    this.pos = new Float32Array(max * 3);
    this.col = new Float32Array(max * 4);
    this.vel = new Float32Array(max * 3);
    this.life = new Float32Array(max);
    this.maxLife = new Float32Array(max);
    this.base = new Float32Array(max);
    this.gravity = 0;

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage));
    geo.setDrawRange(0, 0);
    this.geo = geo;

    this.mat = new THREE.PointsMaterial({
      size,
      map: texture,
      transparent: true,
      depthWrite: false,
      vertexColors: true,
      blending,
      sizeAttenuation: true,
    });
    this.points = new THREE.Points(geo, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 6;
  }

  emit(x, y, z, vx, vy, vz, life, r, g, b, a) {
    let i;
    if (this.count < this.max) i = this.count++;
    else i = (rng() * this.max) | 0;           // 已满则随机替换一颗
    const i3 = i * 3, i4 = i * 4;
    this.pos[i3] = x; this.pos[i3 + 1] = y; this.pos[i3 + 2] = z;
    this.vel[i3] = vx; this.vel[i3 + 1] = vy; this.vel[i3 + 2] = vz;
    this.col[i4] = r; this.col[i4 + 1] = g; this.col[i4 + 2] = b; this.col[i4 + 3] = a;
    this.base[i] = a;
    this.life[i] = life;
    this.maxLife[i] = life;
  }

  update(dt) {
    for (let i = 0; i < this.count; i++) {
      this.life[i] -= dt;
      if (this.life[i] <= 0) {
        const last = --this.count;
        if (i !== last) {
          const a3 = i * 3, b3 = last * 3, a4 = i * 4, b4 = last * 4;
          for (let k = 0; k < 3; k++) {
            this.pos[a3 + k] = this.pos[b3 + k];
            this.vel[a3 + k] = this.vel[b3 + k];
          }
          for (let k = 0; k < 4; k++) this.col[a4 + k] = this.col[b4 + k];
          this.life[i] = this.life[last];
          this.maxLife[i] = this.maxLife[last];
          this.base[i] = this.base[last];
        }
        i--;
        continue;
      }
      const i3 = i * 3, i4 = i * 4;
      this.vel[i3 + 1] += this.gravity * dt;
      this.pos[i3] += this.vel[i3] * dt;
      this.pos[i3 + 1] += this.vel[i3 + 1] * dt;
      this.pos[i3 + 2] += this.vel[i3 + 2] * dt;
      const t = this.life[i] / this.maxLife[i];
      this.col[i4 + 3] = this.base[i] * t;
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
    this.geo.setDrawRange(0, this.count);
  }
}

let smokePool = null;
let sparkPool = null;
const MAX_SKIDMARKS = 280;
let skidMesh = null;
let skidIdx = 0;
const _skidDummy = new THREE.Object3D();

function initSkidmarks(scene) {
  if (!skidMesh) {
    const geo = new THREE.PlaneGeometry(0.28, 1.0);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x090a10,
      transparent: true,
      opacity: 0.50,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    skidMesh = new THREE.InstancedMesh(geo, mat, MAX_SKIDMARKS);
    skidMesh.frustumCulled = false;
    skidMesh.renderOrder = 1;
    _skidDummy.position.set(0, -999, 0);
    _skidDummy.scale.set(0, 0, 0);
    _skidDummy.updateMatrix();
    for (let i = 0; i < MAX_SKIDMARKS; i++) skidMesh.setMatrixAt(i, _skidDummy.matrix);
    skidMesh.instanceMatrix.needsUpdate = true;
  }
  if (scene && skidMesh.parent !== scene) scene.add(skidMesh);
}

function addSkidMark(x0, z0, x1, z1, y) {
  ensurePools();
  if (!skidMesh) return;
  const dx = x1 - x0, dz = z1 - z0;
  const len = Math.hypot(dx, dz);
  if (len < 0.28 || len > 4.2) return;
  _skidDummy.position.set((x0 + x1) * 0.5, y + 0.045, (z0 + z1) * 0.5);
  _skidDummy.rotation.set(0, Math.atan2(dx, dz), 0);
  _skidDummy.scale.set(1, 1, len * 1.15);
  _skidDummy.updateMatrix();
  skidMesh.setMatrixAt(skidIdx, _skidDummy.matrix);
  skidIdx = (skidIdx + 1) % MAX_SKIDMARKS;
  skidMesh.instanceMatrix.needsUpdate = true;
}

function detonateVehicle(v) {
  if (v.destroyed) return;
  v.hp = 0;
  v.onFire = true;
  v.destroyed = true;
  v.fireFuse = 0;
  v.chainDepth = 0;
  v.chainNoCrime = false;
  v.boomCount = (v.boomCount || 0) + 1;
  G.ejectBurningPlayer?.(v);
  if (G.explode) G.explode(v.x, (v.y ?? 0) + 0.85, v.z, 7.5, 95);
  else if (v.driver === 'player') G.onPlayerDamaged?.(68, 'blast', v.x, v.z);
}

function ensurePools() {
  if (smokePool) {
    // 场景后建立时补挂
    if (G.scene && !smokePool.points.parent) G.scene.add(smokePool.points);
    if (G.scene && !sparkPool.points.parent) G.scene.add(sparkPool.points);
    if (G.scene) initSkidmarks(G.scene);
    return;
  }
  const tex = makeSoftTexture();
  smokePool = new Puffs(240, 1.7, THREE.NormalBlending, tex);
  smokePool.gravity = 1.6;
  sparkPool = new Puffs(180, 0.34, THREE.AdditiveBlending, tex);
  sparkPool.gravity = -16;
  if (G.scene) {
    G.scene.add(smokePool.points);
    G.scene.add(sparkPool.points);
    initSkidmarks(G.scene);
  }
}

/** 轮胎烟 / 黑烟 */
function emitSmoke(x, y, z, vx, vz, dark) {
  ensurePools();
  const c = dark ? 0.22 : 0.62;
  smokePool.emit(
    x + (rng() - 0.5) * 0.4, y, z + (rng() - 0.5) * 0.4,
    vx * 0.3 + (rng() - 0.5) * 0.6, 0.9 + rng() * 0.7, vz * 0.3 + (rng() - 0.5) * 0.6,
    0.7 + rng() * 0.5,
    c, c * 0.97, c * 0.94, 0.45
  );
}

/** 撞击火花 */
function emitSparks(x, y, z, nx, nz, impact) {
  ensurePools();
  const n = Math.min(14, 3 + (impact | 0));
  for (let i = 0; i < n; i++) {
    const a = rng() * TAU;
    const sp = 2 + rng() * Math.min(9, impact * 0.6);
    sparkPool.emit(
      x, y, z,
      nx * sp * 0.6 + Math.cos(a) * sp * 0.5,
      1.2 + rng() * 2.6,
      nz * sp * 0.6 + Math.sin(a) * sp * 0.5,
      0.22 + rng() * 0.25,
      1, 0.72 + rng() * 0.25, 0.28, 1
    );
  }
}

/* ============================================================
   程序化载具模型
   ============================================================ */

/** 前窄后宽（带收分）的盒体 */
function taperedBox(w, h, d, frontScale) {
  const geo = new THREE.BoxGeometry(w, h, d);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    if (pos.getX(i) > 0) {
      pos.setZ(i, pos.getZ(i) * frontScale);
      pos.setY(i, pos.getY(i) * 0.9);
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

/** 生成文字贴图（出租车灯箱 / 警车贴纸） */
function makeLabelTexture(text, fg, bg) {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 96;
  const g = c.getContext('2d');
  if (bg) { g.fillStyle = bg; g.fillRect(0, 0, 256, 96); }
  g.fillStyle = fg;
  g.font = 'bold 64px "Arial Black", Arial, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, 128, 52);
  const tex = new THREE.CanvasTexture(c);
  tex.userData.shared = true;
  tex.needsUpdate = true;
  return tex;
}

/* ------------------------------------------------------------
   几何合并：把多个盒子烘成顶点色，减少 draw call
   ------------------------------------------------------------ */
function mergeParts(parts) {
  const geos = parts.map((part) => {
    const g = part.geo;
    // 先绕自身中心旋转，再平移到位（顺序反了会把部件甩到世界原点附近）
    if (part.rotZ) g.rotateZ(part.rotZ);
    if (part.rotX) g.rotateX(part.rotX);
    if (part.rotY) g.rotateY(part.rotY);
    g.translate(part.x || 0, part.y || 0, part.z || 0);
    const col = new THREE.Color(part.color != null ? part.color : 0xffffff);
    const n = g.attributes.position.count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      arr[i * 3] = col.r; arr[i * 3 + 1] = col.g; arr[i * 3 + 2] = col.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    return g;
  });

  let total = 0, totalIdx = 0;
  for (const g of geos) {
    total += g.attributes.position.count;
    totalIdx += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  const uv = new Float32Array(total * 2);
  // 必须连着索引一起搬：Box/Cylinder/放样体都是带索引的，
  // 只拷 position 会把 24 个顶点的盒子拉成 8 个错位三角形（后视镜、轮子全烂）。
  const idx = new Uint32Array(totalIdx);
  let o = 0, io = 0;
  for (const g of geos) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array, o * 3);
    nor.set(g.attributes.normal.array, o * 3);
    col.set(g.attributes.color.array, o * 3);
    if (g.attributes.uv) uv.set(g.attributes.uv.array, o * 2);   // 放样几何没有 uv，留 0
    if (g.index) {
      const src = g.index.array;
      for (let k = 0; k < src.length; k++) idx[io++] = src[k] + o;
    } else {
      for (let k = 0; k < n; k++) idx[io++] = o + k;
    }
    o += n;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

/** 颜色明暗（用于棱线/阴影面） */
function shade(hex, amt) {
  const r = Math.min(255, Math.max(0, ((hex >> 16) & 255) + amt));
  const g2 = Math.min(255, Math.max(0, ((hex >> 8) & 255) + amt));
  const b = Math.min(255, Math.max(0, (hex & 255) + amt));
  return (r << 16) | (g2 << 8) | b;
}

/** 由四片顶点拼一片四边形（轮辐、胎面块、除霜线用）：法线按绕序自动算 */
function quadGeo(a, b, c, d) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([
    a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2],
  ], 3));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  geo.computeVertexNormals();
  return geo;
}

/** 低多边形圆盘（轮毂盖 / 刹车盘）：面朝 +Z，sides 只影响轮廓 */
function discGeo(r, sides, z = 0) {
  const pos = [0, 0, z];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * TAU;
    pos.push(Math.cos(a) * r, Math.sin(a) * r, z);
  }
  const idx = [];
  for (let i = 0; i < sides; i++) idx.push(0, 1 + i, 1 + ((i + 1) % sides));
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** 后窗除霜线：沿放样截面弧面贴一条窄带（x 固定，横向跨 z） */
function deckStrip(secs, exponent, x, halfW, q0, q1, steps, grow) {
  const s = hullSectionAt(secs, x);
  const mid = (s.yb + s.yt) / 2, hh = (s.yt - s.yb) / 2;
  const yAt = (q) => mid + hh * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(q), exponent)), 1 / exponent);
  const geos = [];
  for (let i = 0; i < steps; i++) {
    const qa = q0 + (q1 - q0) * (i / steps);
    const qb = q0 + (q1 - q0) * ((i + 1) / steps);
    const ya = yAt(qa) + grow, yb = yAt(qb) + grow;
    // 绕序保证法线朝上（+Y），玻璃是单面材质
    geos.push(quadGeo(
      [x - halfW, ya, qa * s.hw], [x - halfW, yb, qb * s.hw],
      [x + halfW, yb, qb * s.hw], [x + halfW, ya, qa * s.hw],
    ));
  }
  if (geos.length === 1) return geos[0];
  return mergeParts(geos.map((geo) => ({ geo })));
}

/** 梯形盒（轮辐用）：沿 X 从 w0 收窄到 w1，仍是 12 个三角形 */
function taperedBoxGeo(len, w0, w1, thick) {
  const geo = new THREE.BoxGeometry(len, w0, thick);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const t = (pos.getX(i) + len * 0.5) / len;
    pos.setY(i, pos.getY(i) * (1 + (w1 / w0 - 1) * t));
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

/* ------------------------------------------------------------
   车漆 / 头灯光斑 / 车牌
   ------------------------------------------------------------ */

/**
 * 车漆材质：物理材质的清漆层让高光连成片，不再是一个塑料感的哑光壳。
 * 顶点色保留——车身色的明暗、饰条、窗框都靠它区分。
 */
const vcMat = new THREE.MeshPhysicalMaterial({
  vertexColors: true, roughness: 0.24, metalness: 0.36,
  clearcoat: 1.0, clearcoatRoughness: 0.05,
  emissive: 0x08080e, emissiveIntensity: 0.45,
});

/** 哑光饰件：前后杠、轮眉、A/B/C柱、防撞杠、行李架 */
const trimMat = new THREE.MeshStandardMaterial({
  vertexColors: true, roughness: 0.78, metalness: 0.12,
  emissive: 0x050508, emissiveIntensity: 0.3,
});

/** 镀铬与金属件：进气格栅、排气管、机械增压器、前叉、刹车盘 */
const chromeMat = new THREE.MeshStandardMaterial({
  vertexColors: true, roughness: 0.18, metalness: 0.85,
  emissive: 0x06080c, emissiveIntensity: 0.25,
});

/** 轮胎/轮毂：哑光，单独一份材质，别让车漆的清漆把橡胶也刷成塑料。
    双面：轮辐与轮毂盖只有一片面，左右轮的轮心两侧都要看得到。 */
const wheelMat = new THREE.MeshStandardMaterial({
  vertexColors: true, roughness: 0.72, metalness: 0.28, side: THREE.DoubleSide,
});

/* 玻璃 / 灯具 / 车牌 / 涂装全部共享材质：
   以前每辆车都在 buildVehicleMesh 里 new 一套，28 辆车就是 100+ 个材质变体，
   three 既不能合并状态，也要为每个材质单独排一次绘制。 */
/* 窗框与后窗除霜线直接烘进玻璃网格的顶点色：不换材质、不贴图、不改透明度 */
const glassMat = new THREE.MeshStandardMaterial({
  vertexColors: true,
  color: 0x162636, roughness: 0.05, metalness: 0.14,
  transparent: true, opacity: 0.64,
  emissive: 0x08131d, emissiveIntensity: 0.45,
});
/** 灯组：基础材质（车灯自带亮度，不吃场景光），红/白/青靠顶点色区分 */
const lampMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
const lampBrakeMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
lampBrakeMat.color.setRGB(1.55, 1.35, 1.25);
const lampOffMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
lampOffMat.color.setRGB(0.28, 0.28, 0.30);

/* 这些材质/贴图被整条街的车共用：销毁一辆车（disposeMesh）时绝不能释放它们 */
for (const m of [vcMat, trimMat, chromeMat, wheelMat, glassMat, lampMat, lampBrakeMat, lampOffMat]) {
  m.userData.shared = true;
}

const plateMatCache = {};
const decalMatCache = {};
const wheelGeoCache = new Map();

/**
 * 车轮几何按车型缓存：同一车型的所有车共用一份轮胎/轮圈顶点。
 * 单个车轮 328 个三角形（预算 340）：胎体 192（6×16 环面）+
 * 胎面块 16 + 五辐 60（5×梯形盒）+ 轮辋卷边 32 + 轮毂盖 6 +
 * 螺栓 8 + 轮辋内衬 6 + 刹车盘 6 + 卡钳 2。
 * 轮辐/轮毂盖靠近外侧面，左侧轮子靠实例矩阵 z 镜像，左右轮都看得到轮圈。
 */
function wheelGeometry(kind, wR, calCol) {
  const key = `${kind}:${wR}:${calCol}`;
  let geo = wheelGeoCache.get(key);
  if (geo) return geo;
  const moto = kind === 'moto';
  const tube = wR * 0.21;                 // 胎壁厚度（约 9 cm）
  const major = wR - tube;                // 胎面环中心半径
  const rimR = major - tube + 0.005;      // 轮辋（胎圈内缘）
  const parts = [];
  // 轮胎：6×16 环面 —— 16 边形轮廓，7 m / 13 m 外看是圆的
  parts.push({ geo: new THREE.TorusGeometry(major, tube, 6, 16), color: 0x0f1116 });
  // 胎面块：8 块深色胶粒，与胎冠齐平
  const treadZ = 0.022;
  const rr = major + Math.sqrt(tube * tube - treadZ * treadZ) + 0.0015;
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU + 0.14;
    const da = 0.105;
    const pt = (ang, zz) => [Math.cos(ang) * rr, Math.sin(ang) * rr, zz];
    parts.push({
      geo: quadGeo(pt(a - da, -treadZ), pt(a + da, -treadZ), pt(a + da, treadZ), pt(a - da, treadZ)),
      color: 0x0a0c10,
    });
  }
  // 五辐：梯形盒（轮毂 3.4 cm → 轮辋 2.2 cm），深灰不抢胎面的黑。
  // 轮辐正面贴到胎壁内侧 1.2 cm（z = tube - 0.012），浅角度看得到轮圈。
  const spokeFace = tube - 0.012;
  const spokeZ = spokeFace - 0.011;
  const r0 = 0.06;
  const spokeLen = rimR - r0;
  const spokeMid = (r0 + rimR) * 0.5;
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * TAU - Math.PI / 2;
    parts.push({
      geo: taperedBoxGeo(spokeLen, 0.034, 0.022, 0.022),
      rotZ: a,
      x: Math.cos(a) * spokeMid,
      y: Math.sin(a) * spokeMid,
      z: spokeZ,
      color: moto ? 0x2ec4d8 : 0x5f6a78,
    });
  }
  // 轮辋卷边：16 段开口圆柱环，给轮圈一圈圆形金属边（仍在胎面以内）
  const lip = new THREE.CylinderGeometry(rimR, rimR, 0.014, 16, 1, true);
  lip.rotateX(Math.PI / 2);
  parts.push({ geo: lip, z: tube - 0.008, color: 0x7d8795 });
  // 轮毂盖 + 深色螺栓（轮辐面再往外 2 mm）
  parts.push({ geo: discGeo(0.05, 6, spokeFace + 0.002), color: 0x8a94a0 });
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * TAU + Math.PI / 4;
    const cx = Math.cos(a) * 0.031, cy = Math.sin(a) * 0.031;
    const s = 0.007;
    parts.push({
      geo: quadGeo(
        [cx - s, cy - s, spokeFace + 0.004], [cx - s, cy + s, spokeFace + 0.004],
        [cx + s, cy + s, spokeFace + 0.004], [cx + s, cy - s, spokeFace + 0.004],
      ),
      color: 0x30363e,
    });
  }
  // 轮辋内衬：深色挡板，挡住车身钣金从轮圈缝里透出来
  parts.push({ geo: discGeo(rimR + 0.012, 6, 0.016), color: 0x1c2026 });
  // 刹车盘（浅灰）在辐条后面，卡钳从辐条缝里露出来
  parts.push({ geo: discGeo(major * 0.55, 6, 0.020), color: 0x6f7986 });
  {
    const ca = 2.0, da = 0.42, cr0 = major * 0.26, cr1 = major * 0.56;
    const p = (r, ang, zz) => [Math.cos(ang) * r, Math.sin(ang) * r, zz];
    parts.push({
      geo: quadGeo(p(cr0, ca - da, 0.024), p(cr1, ca - da, 0.024), p(cr1, ca + da, 0.024), p(cr0, ca + da, 0.024)),
      color: calCol,
    });
  }
  geo = mergeParts(parts);
  geo.userData.shared = true;
  wheelGeoCache.set(key, geo);
  return geo;
}

const liveryCache = {};
/** 生成并缓存车身涂装与顶灯贴图 */
function getLiveryTexture(kind) {
  if (liveryCache[kind]) return liveryCache[kind];
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 96;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 256, 96);
  g.textAlign = 'center';
  g.textBaseline = 'middle';

  if (kind === 'taxi') {
    g.fillStyle = '#0c1c16';
    g.fillRect(0, 12, 256, 72);
    g.fillStyle = '#188a56';
    g.fillRect(0, 56, 256, 28);
    g.fillStyle = '#f2b21c';
    for (let i = 0; i < 8; i++) g.fillRect(10 + i * 30, 16, 16, 8);
    // 车门方格带（出租车 checker stripe）：两排 6 px 小格，约 5 cm
    for (let row = 0; row < 2; row++) {
      for (let i = 0; i < 40; i++) {
        g.fillStyle = (i + row) % 2 ? '#0c1c16' : '#f2b21c';
        g.fillRect(8 + i * 6, 64 + row * 6, 6, 6);
      }
    }
    g.font = 'bold 26px "Noto Sans SC", "Microsoft YaHei", sans-serif';
    g.fillText('雾都出租 · 023', 128, 38);
  } else if (kind === 'police') {
    g.fillStyle = '#101b30';
    g.fillRect(4, 10, 248, 76);
    g.fillStyle = '#38b6ff';
    g.fillRect(4, 68, 248, 14);
    g.strokeStyle = '#ffd23d';
    g.lineWidth = 3;
    g.strokeRect(10, 16, 46, 46);
    g.fillStyle = '#ffd23d';
    g.font = 'bold 20px "Arial Black", sans-serif';
    g.fillText('09', 33, 40);
    g.fillStyle = '#ffffff';
    g.font = 'bold 24px "Noto Sans SC", "Microsoft YaHei", sans-serif';
    g.fillText('雾都警务 POLICE', 152, 42);
  } else if (kind === 'ambulance') {
    g.fillStyle = '#f4f6fa';
    g.fillRect(0, 8, 256, 80);
    g.fillStyle = '#e6293d';
    g.fillRect(0, 72, 256, 16);
    g.fillRect(28, 20, 14, 42);
    g.fillRect(14, 34, 42, 14);
    // 侧裙的巴腾堡格带（红黄相间）
    for (let i = 0; i < 16; i++) {
      g.fillStyle = i % 2 ? '#f2b21c' : '#e6293d';
      g.fillRect(i * 16, 74, 16, 13);
    }
    g.font = 'bold 26px "Noto Sans SC", "Microsoft YaHei", sans-serif';
    g.fillText('120 急救 AMBULANCE', 156, 42);
  } else if (kind === 'surveillance') {
    g.fillStyle = '#16202e';
    g.fillRect(0, 10, 256, 76);
    g.strokeStyle = '#3df0ff';
    g.lineWidth = 2;
    g.strokeRect(4, 14, 248, 68);
    g.fillStyle = '#3df0ff';
    for (let i = 0; i < 6; i++) g.fillRect(18 + i * 9, 54 - (i % 3) * 10, 5, 16 + (i % 3) * 10);
    g.font = 'bold 22px "Noto Sans SC", "Microsoft YaHei", sans-serif';
    g.fillText('无牌监听 UNMARKED', 156, 46);
  } else {
    g.fillStyle = '#f2b21c';
    g.fillRect(0, 0, 256, 96);
    g.strokeStyle = '#141414';
    g.lineWidth = 6;
    g.strokeRect(6, 6, 244, 84);
    g.fillStyle = '#141414';
    g.font = 'bold 42px "Noto Sans SC", "Microsoft YaHei", sans-serif';
    g.fillText('TAXI 空车', 128, 50);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  liveryCache[kind] = tex;
  return tex;
}

/** 车身饰条点缀色（两色车身的下裙 / 跑车车顶） */
const TRIM_ACCENTS = [0x1b1f28, 0xb9c0cc, 0xe6e1d2, 0x6d2230, 0x3f4a3a, 0x2b3a5c];

/**
 * 超椭圆截面上，归一化高度 ny 处的归一化半宽。
 * 与 shapes.js 的 ringProfile 同一套公式，用来把饰条贴在车身曲面上。
 */
function ringHalfWidth(ny, exponent) {
  const s = Math.pow(Math.min(1, Math.abs(ny)), exponent / 2);
  return Math.pow(Math.sqrt(Math.max(0, 1 - s * s)), 2 / exponent);
}

/**
 * 沿车身曲面切一条凸出的窄带（下裙、肩线、窗框都用它）。
 * 做法：直接采样放样轮廓在归一化高度 n0..n1 之间的那一段，整体往外推 grow 米。
 * 不能简单地压扁一个整环——整环两端会收成零宽，只会露出中线一条缝。
 */
function surfaceBand(secs, n0, n1, exponent, grow, steps = 4) {
  const ns = [];
  for (let i = 0; i <= steps; i++) ns.push(n0 + (n1 - n0) * (i / steps));
  const S = ns.length;
  const pos = [];
  const idx = [];
  for (const sign of [1, -1]) {                 // 左右两侧各一条
    const base = pos.length / 3;
    for (const s of secs) {
      const mid = (s.yb + s.yt) / 2, hh = (s.yt - s.yb) / 2;
      for (const n of ns) {
        pos.push(s.x, mid + n * hh, sign * (s.hw * ringHalfWidth(n, exponent) + grow));
      }
    }
    for (let i = 0; i < secs.length - 1; i++) {
      for (let k = 0; k < S - 1; k++) {
        const a = base + i * S + k;
        const b = a + 1;
        const c = base + (i + 1) * S + k;
        const d = c + 1;
        // 截面从 +X 排到 -X，右手侧按 a,b,c 的绕序法线朝外；左侧反过来
        if (sign > 0) idx.push(a, b, c, b, d, c);
        else idx.push(a, c, b, b, c, d);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** 放样车身在 x 处的截面（与 loftX 的截面桥接同一套线性插值） */
function hullSectionAt(secs, x) {
  if (!secs.length) return { x, hw: 0, yb: 0, yt: 0 };
  if (x >= secs[0].x) return secs[0];
  for (let i = 0; i < secs.length - 1; i++) {
    const a = secs[i], b = secs[i + 1];
    if (x <= a.x && x >= b.x) {
      const t = (a.x - x) / Math.max(1e-6, a.x - b.x);
      return {
        x,
        hw: a.hw + (b.hw - a.hw) * t,
        yb: a.yb + (b.yb - a.yb) * t,
        yt: a.yt + (b.yt - a.yt) * t,
      };
    }
  }
  return secs[secs.length - 1];
}

/**
 * 车身侧面在 (x, y) 处的 |z|：与 loftX/ringHalfWidth 同一条超椭圆曲线，
 * 用来把接缝贴到真实曲面上（不硬编码半宽）。
 */
function hullHalfWidthAt(secs, x, y, exponent = 3.8) {
  const s = hullSectionAt(secs, x);
  const mid = (s.yb + s.yt) / 2;
  const hh = Math.max(0.05, (s.yt - s.yb) / 2);
  const ny = Math.max(-0.999, Math.min(0.999, (y - mid) / hh));
  return s.hw * ringHalfWidth(ny, exponent);
}

/** 夜的程度 0..1（头灯地光斑用；G.timeOfDay 由 main.js 推进） */
function nightFactor() {
  const t = G.timeOfDay;
  if (typeof t !== 'number') return 0;
  if (t >= 20 || t < 5) return 1;
  if (t >= 18.5) return (t - 18.5) / 1.5;     // 黄昏渐亮
  if (t < 6.5) return (6.5 - t) / 1.5;        // 天亮点灭
  return 0;
}

let poolTex = null;
/** 车头前方那块柔光贴图（所有车共用一张） */
function lightPoolTexture() {
  if (poolTex) return poolTex;
  const S = 128;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g2 = c.getContext('2d');
  const grad = g2.createRadialGradient(S / 2, S / 2, 3, S / 2, S / 2, S / 2);
  grad.addColorStop(0, 'rgba(255,246,220,0.95)');
  grad.addColorStop(0.45, 'rgba(255,238,196,0.40)');
  grad.addColorStop(1, 'rgba(255,232,180,0)');
  g2.fillStyle = grad;
  g2.fillRect(0, 0, S, S);
  poolTex = new THREE.CanvasTexture(c);
  poolTex.colorSpace = THREE.SRGBColorSpace;
  return poolTex;
}

/**
 * 重庆地方车牌贴图（渝A·XXXX / 新能源绿牌 / 警牌）
 */
function plateTexture(type) {
  const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += CH[(rng() * CH.length) | 0];
  const isEv = type === 'sports' || type === 'moto' || type === 'taxi';
  const isCop = type === 'police';
  const txt = isCop ? `渝·警${code.slice(0, 3)}` : `渝A·${code}`;

  const c = document.createElement('canvas');
  c.width = 96; c.height = 28;
  const g2 = c.getContext('2d');
  if (isCop) {
    g2.fillStyle = '#eef2f7';
    g2.fillRect(0, 0, 96, 28);
    g2.strokeStyle = '#182438';
    g2.fillStyle = '#182438';
  } else if (isEv) {
    const gr = g2.createLinearGradient(0, 0, 0, 28);
    gr.addColorStop(0, '#eef7f0');
    gr.addColorStop(1, '#26a662');
    g2.fillStyle = gr;
    g2.fillRect(0, 0, 96, 28);
    g2.strokeStyle = '#123822';
    g2.fillStyle = '#102418';
  } else {
    g2.fillStyle = type === 'muscle' ? '#7a1622' : '#1448a6';
    g2.fillRect(0, 0, 96, 28);
    g2.strokeStyle = '#dbe6ff';
    g2.fillStyle = '#ffffff';
  }
  g2.lineWidth = 2;
  g2.strokeRect(1.5, 1.5, 93, 25);
  g2.font = 'bold 14px "Noto Sans SC", "Microsoft YaHei", monospace';
  g2.textAlign = 'center';
  g2.textBaseline = 'middle';
  g2.fillText(txt, 48, 15);

  const tex = new THREE.CanvasTexture(c);
  tex.userData.shared = true;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildVehicleMesh(v) {
  const spec = v.spec;
  const L = spec.len, W = spec.wid;
  const g = new THREE.Group();
  const kind = v.type;
  const wR = WHEEL_R_BY_KIND[kind] ?? WHEEL_R;

  /* 车辆零件的可视部件表：距离 LOD 与灯/轮动画都从这里取。
     glass/lights/plate/wheels 各自一块网格，extras 只在近处显示。 */
  const ud = {
    glass: null, lights: null, plate: null, wheels: null, wheelSlots: null,
    glowBar: null, siren: null, sirenGroup: null, taxiSign: null, radarDish: null,
    decals: [], extras: [],
  };

  const paint = [];
  const trim = [];
  const chrome = [];
  const interior = [];
  const accent = v.trim != null ? v.trim : shade(v.color, -46);
  let roofY = 1.35;
  let roofTop = roofY;          // 车顶 loft 的最高点（顶灯的安装基准）
  let hullSecs = null;          // 四轮车车身截面（灯组/侧转向灯贴面用）
  let zTrack = 0;               // 轮心 |z|：四轮车在下面按车身截面算
  let axleBodyHalf = 0;         // 轮胎贴合用的车身半宽（0.42 m 与轴高取小）

  if (kind === 'moto') {
    /* --- 赛博重机：流线油箱整流罩 + 编织车架 + 双前碟刹 + 前后挡泥板 + 双尾排 + 数字仪表 --- */
    roofY = 0.98;
    const frameHull = [
      { x: 0.44 * L, hw: 0.13 * W, yb: 0.48, yt: 0.70 },
      { x: 0.24 * L, hw: 0.24 * W, yb: 0.44, yt: 0.94 },
      { x: 0.04 * L, hw: 0.26 * W, yb: 0.42, yt: 0.88 },
      { x: -0.18 * L, hw: 0.21 * W, yb: 0.50, yt: 0.74 },
      { x: -0.45 * L, hw: 0.13 * W, yb: 0.64, yt: 0.80 },
    ];
    paint.push({ geo: loftX(frameHull, 12, 3.2), color: v.color });
    // 油箱赛博青色拉花与侧护导流翼
    paint.push({ geo: new THREE.BoxGeometry(L * 0.22, 0.04, W * 0.50), x: L * 0.14, y: 0.86, color: 0x28c7d8 });
    trim.push({ geo: new THREE.BoxGeometry(L * 0.34, 0.11, W * 0.36), x: -L * 0.14, y: 0.75, color: 0x13151c });
    trim.push({ geo: new THREE.BoxGeometry(L * 0.18, 0.08, W * 0.32), x: -L * 0.32, y: 0.81, rotZ: 0.18, color: 0x181b24 });
    trim.push({ geo: new THREE.BoxGeometry(L * 0.24, 0.24, W * 0.38), x: L * 0.02, y: 0.42, color: 0x222630 });
    // 编织车架斜梁 + 下护板 + 后减震红簧
    for (const sz of [-1, 1]) {
      paint.push({ geo: new THREE.BoxGeometry(0.46, 0.036, 0.036), x: L * 0.08, y: 0.63, z: sz * 0.165, rotZ: -0.42, color: accent });
      paint.push({ geo: new THREE.BoxGeometry(0.36, 0.032, 0.032), x: -L * 0.14, y: 0.62, z: sz * 0.145, rotZ: 0.36, color: accent });
      // 双前刹车碟盘 + 卡钳 + 脚踏支架
      chrome.push({ geo: new THREE.CylinderGeometry(0.185, 0.185, 0.014, 12), x: L * 0.34, y: wR, z: sz * 0.068, rotX: Math.PI / 2, color: 0xbac4d4 });
      trim.push({ geo: new THREE.BoxGeometry(0.08, 0.06, 0.04), x: -L * 0.04, y: 0.32, z: sz * 0.22, color: 0x181b22 });
      chrome.push({ geo: new THREE.BoxGeometry(0.03, 0.025, 0.09), x: -L * 0.04, y: 0.32, z: sz * 0.27, color: 0xc2cbd6 });
      // 双出尾段排气管
      chrome.push({ geo: new THREE.CylinderGeometry(0.042, 0.036, L * 0.27, 8), x: -L * 0.31, y: 0.45, z: sz * 0.16, rotZ: Math.PI / 2 - 0.22, color: 0xaab4c2 });
      trim.push({ geo: new THREE.CylinderGeometry(0.030, 0.030, 0.05, 8), x: -L * 0.43, y: 0.50, z: sz * 0.16, rotZ: Math.PI / 2 - 0.22, color: 0x111318 });
    }
    // 红色中置后避震
    paint.push({ geo: new THREE.CylinderGeometry(0.034, 0.034, 0.22, 8), x: -L * 0.10, y: 0.50, z: 0, rotZ: -0.62, color: 0xd92638 });
    // 前后挡泥板 + 牌照短尾架
    trim.push({ geo: new THREE.BoxGeometry(0.32, 0.045, 0.15), x: L * 0.34, y: wR + 0.35, rotZ: -0.22, color: 0x151820 });
    trim.push({ geo: new THREE.BoxGeometry(0.26, 0.04, 0.16), x: -L * 0.28, y: wR + 0.32, rotZ: 0.34, color: 0x151820 });
    trim.push({ geo: new THREE.BoxGeometry(0.22, 0.03, 0.06), x: -L * 0.47, y: 0.68, rotZ: -0.72, color: 0x151820 });
    // 引擎散热肋片 + 后摇臂 + 倒置前叉
    for (let f = 0; f < 3; f++) {
      chrome.push({ geo: new THREE.BoxGeometry(L * 0.18, 0.02, W * 0.42), x: L * 0.03, y: 0.37 + f * 0.055, color: 0x9aa4b4 });
    }
    trim.push({ geo: new THREE.BoxGeometry(L * 0.34, 0.05, W * 0.26), x: -L * 0.18, y: 0.38, rotZ: -0.12, color: 0x242833 });
    for (const sz of [-1, 1]) {
      chrome.push({ geo: new THREE.CylinderGeometry(0.028, 0.024, 0.54, 8), x: L * 0.28, y: 0.58, z: sz * 0.10, rotZ: -0.34, color: 0xc2cbd6 });
      trim.push({ geo: new THREE.BoxGeometry(0.05, 0.05, 0.16), x: L * 0.22, y: 0.95, z: sz * W * 0.44, color: 0x28c7d8 });
      trim.push({ geo: new THREE.BoxGeometry(0.08, 0.04, 0.10), x: L * 0.24, y: 1.03, z: sz * W * 0.42, color: 0x161922 });
    }
    trim.push({ geo: new THREE.BoxGeometry(0.05, 0.04, W * 0.90), x: L * 0.22, y: 0.95, color: 0x1b1e28 });
    const shieldGeo = new THREE.BoxGeometry(0.28, 0.24, W * 0.42);
    // 玻璃材质开了顶点色（窗框/除霜线），这块风挡必须是纯白，否则会被压黑
    shieldGeo.setAttribute('color', new THREE.BufferAttribute(
      new Float32Array(shieldGeo.attributes.position.count * 3).fill(1), 3));
    const shield = new THREE.Mesh(shieldGeo, glassMat);
    shield.position.set(L * 0.28, 0.96, 0);
    shield.rotation.z = 0.55;
    shield.userData.noShadow = true;
    g.add(shield);
    ud.glass = shield;
  } else {
    let lowerSec, cabinSec, roofSec;

    if (kind === 'truck') {
      lowerSec = [
        [0.50, 0.42, 0.40, 0.95], [0.46, 0.48, 0.34, 1.05],
        [0.18, 0.48, 0.32, 1.05], [-0.46, 0.48, 0.36, 0.62],
        [-0.50, 0.46, 0.40, 0.58],
      ];
      cabinSec = [
        [0.44, 0.43, 1.04, 1.08], [0.39, 0.44, 1.04, 2.02],
        [0.14, 0.45, 1.04, 2.08],
      ];
      roofY = 2.12;
      roofSec = [
        { x: 0.38 * L, hw: 0.42 * W, yb: roofY - 0.04, yt: roofY + 0.03 },
        { x: 0.14 * L, hw: 0.44 * W, yb: roofY - 0.04, yt: roofY + 0.03 },
      ];
    } else if (kind === 'van' || kind === 'ambulance') {
      lowerSec = [
        [0.50, 0.38, 0.42, 0.74], [0.47, 0.47, 0.34, 0.86],
        [0.36, 0.50, 0.30, 0.94], [0.20, 0.50, 0.28, 0.98],
        [-0.10, 0.50, 0.28, 1.00], [-0.42, 0.50, 0.30, 1.00],
        [-0.49, 0.46, 0.36, 0.94],
      ];
      cabinSec = [
        [0.36, 0.41, 0.94, 1.02], [0.30, 0.43, 0.94, 1.84],
        [0.12, 0.44, 0.94, 1.88],
      ];
      roofY = 1.90;
      roofSec = [
        { x: 0.26 * L, hw: 0.43 * W, yb: roofY - 0.05, yt: roofY + 0.02 },
        { x: 0.08 * L, hw: 0.45 * W, yb: roofY - 0.04, yt: roofY + 0.03 },
        { x: -0.44 * L, hw: 0.45 * W, yb: roofY - 0.04, yt: roofY + 0.03 },
        { x: -0.48 * L, hw: 0.41 * W, yb: roofY - 0.05, yt: roofY + 0.02 },
      ];
    } else if (kind === 'suv') {
      lowerSec = [
        [0.50, 0.39, 0.44, 0.72], [0.46, 0.47, 0.36, 0.84],
        [0.32, 0.49, 0.34, 0.90], [0.14, 0.50, 0.34, 0.92],
        [-0.10, 0.50, 0.34, 0.94], [-0.40, 0.49, 0.36, 0.94],
        [-0.49, 0.44, 0.42, 0.86],
      ];
      cabinSec = [
        [0.16, 0.41, 0.92, 0.98], [0.06, 0.42, 0.92, 1.54],
        [-0.14, 0.42, 0.92, 1.60], [-0.40, 0.41, 0.92, 1.56],
        [-0.46, 0.36, 0.92, 0.96],
      ];
      roofY = 1.61;
      roofSec = [
        { x: 0.05 * L, hw: 0.40 * W, yb: roofY - 0.05, yt: roofY + 0.02 },
        { x: -0.14 * L, hw: 0.41 * W, yb: roofY - 0.03, yt: roofY + 0.03 },
        { x: -0.41 * L, hw: 0.40 * W, yb: roofY - 0.04, yt: roofY + 0.02 },
      ];
    } else if (kind === 'sports') {
      lowerSec = [
        [0.50, 0.34, 0.30, 0.50], [0.45, 0.42, 0.26, 0.58],
        [0.30, 0.47, 0.24, 0.68], [0.12, 0.49, 0.23, 0.74],
        [-0.04, 0.49, 0.23, 0.76], [-0.30, 0.48, 0.25, 0.78],
        [-0.44, 0.44, 0.28, 0.74], [-0.50, 0.34, 0.32, 0.62],
      ];
      cabinSec = [
        [0.16, 0.38, 0.74, 0.78], [0.06, 0.37, 0.74, 1.02],
        [-0.10, 0.38, 0.74, 1.08], [-0.22, 0.37, 0.74, 1.00],
        [-0.30, 0.26, 0.74, 0.80],
      ];
      roofY = 1.08;
      roofSec = [
        { x: 0.04 * L, hw: 0.30 * W, yb: roofY - 0.10, yt: roofY - 0.045 },
        { x: -0.06 * L, hw: 0.31 * W, yb: roofY - 0.04, yt: roofY + 0.015 },
        { x: -0.18 * L, hw: 0.31 * W, yb: roofY - 0.04, yt: roofY + 0.015 },
        { x: -0.22 * L, hw: 0.28 * W, yb: roofY - 0.12, yt: roofY - 0.06 },
      ];
    } else if (kind === 'muscle') {
      lowerSec = [
        [0.50, 0.38, 0.34, 0.60], [0.45, 0.46, 0.28, 0.74],
        [0.24, 0.49, 0.26, 0.80], [0.06, 0.50, 0.25, 0.82],
        [-0.12, 0.50, 0.25, 0.84], [-0.36, 0.49, 0.27, 0.84],
        [-0.49, 0.40, 0.34, 0.72],
      ];
      cabinSec = [
        [0.06, 0.39, 0.82, 0.88], [-0.04, 0.39, 0.82, 1.18],
        [-0.18, 0.39, 0.82, 1.24], [-0.32, 0.38, 0.82, 0.98],
        [-0.38, 0.30, 0.82, 0.86],
      ];
      roofY = 1.25;
      roofSec = [
        { x: -0.03 * L, hw: 0.31 * W, yb: roofY - 0.11, yt: roofY - 0.06 },
        { x: -0.18 * L, hw: 0.31 * W, yb: roofY - 0.05, yt: roofY + 0.005 },
        { x: -0.24 * L, hw: 0.28 * W, yb: roofY - 0.15, yt: roofY - 0.09 },
      ];
    } else {
      lowerSec = [
        [0.50, 0.36, 0.38, 0.60], [0.46, 0.44, 0.30, 0.70],
        [0.34, 0.48, 0.27, 0.78], [0.16, 0.50, 0.26, 0.82],
        [-0.02, 0.50, 0.26, 0.84], [-0.30, 0.49, 0.28, 0.84],
        [-0.42, 0.46, 0.32, 0.80], [-0.50, 0.38, 0.38, 0.70],
      ];
      cabinSec = [
        [0.15, 0.40, 0.82, 0.88], [0.06, 0.40, 0.82, 1.24],
        [-0.06, 0.40, 0.82, 1.34], [-0.22, 0.40, 0.82, 1.34],
        [-0.32, 0.38, 0.82, 1.02], [-0.35, 0.28, 0.82, 0.88],
      ];
      roofY = 1.35;
      roofSec = [
        { x: 0.05 * L, hw: 0.30 * W, yb: roofY - 0.18, yt: roofY - 0.13 },
        { x: -0.06 * L, hw: 0.32 * W, yb: roofY - 0.05, yt: roofY + 0.005 },
        { x: -0.20 * L, hw: 0.32 * W, yb: roofY - 0.05, yt: roofY + 0.005 },
        { x: -0.24 * L, hw: 0.29 * W, yb: roofY - 0.11, yt: roofY - 0.05 },
      ];
    }

    const mkSec = (arr) => arr.map(([fx, fw, yb, yt]) => ({ x: fx * L, hw: fw * W, yb, yt }));
    const hull = mkSec(lowerSec);
    const cabin = mkSec(cabinSec);
    hullSecs = hull;
    /* 轮距贴合车身：轮胎外壁比车身半宽缩进 3 mm（验收允许凸出 5 mm）。
       车身没有轮拱开口，轮辋要靠轮距放到车身外缘才看得见；但厢货/卡车
       车身宽，旧版 W*0.47 的宽轮距会让轮胎悬在裙板外侧，看着像掉下来的轮子。
       0.42 m 与轴高 wR 两处都取样：轴高处下裙更窄时按窄的收，胎壁才不会
       从裙板下沿探出去。 */
    {
      const tube = wR * 0.21;
      const bhF = hullHalfWidthAt(hull, L * 0.32, TRACK_BODY_Y, 3.8);
      const bhR = hullHalfWidthAt(hull, -L * 0.32, TRACK_BODY_Y, 3.8);
      const bhTrack = Math.min(bhF, bhR);
      const bhAxle = Math.min(
        hullHalfWidthAt(hull, L * 0.32, wR, 3.8),
        hullHalfWidthAt(hull, -L * 0.32, wR, 3.8),
      );
      const tall = kind === 'truck' || kind === 'van' || kind === 'ambulance' || kind === 'suv';
      axleBodyHalf = tall ? Math.min(bhTrack, bhAxle) : bhTrack;
      // 保底只防轮距过窄：轿车 0.42·W；厢货/救护车下裙比 0.42·W 还窄，按 0.30·W 兜底
      const floor = (tall ? 0.30 : 0.42) * W;
      zTrack = Math.max(floor, axleBodyHalf - tube - 0.003);
    }

    paint.push({ geo: loftX(hull, 14, 3.8), color: v.color });

    if (kind === 'truck') {
      paint.push({ geo: new THREE.BoxGeometry(L * 0.56, 1.68, W * 0.94), x: -L * 0.19, y: 1.48, color: shade(v.color, -16) });
      // 集装箱侧壁瓦楞加强筋 + 顶盖 + 底盘副油箱
      for (let rx = -0.42; rx <= 0.04; rx += 0.09) {
        trim.push({ geo: new THREE.BoxGeometry(0.06, 1.62, W * 0.96), x: rx * L, y: 1.48, color: shade(v.color, -32) });
      }
      trim.push({ geo: new THREE.BoxGeometry(L * 0.58, 0.10, W * 0.96), x: -L * 0.19, y: 2.34, color: 0x2a2f38 });
      chrome.push({ geo: new THREE.CylinderGeometry(0.22, 0.22, L * 0.16, 10), x: L * 0.02, y: 0.42, z: W * 0.44, rotZ: Math.PI / 2, color: 0x9aa4b2 });
      chrome.push({ geo: new THREE.CylinderGeometry(0.22, 0.22, L * 0.16, 10), x: L * 0.02, y: 0.42, z: -W * 0.44, rotZ: Math.PI / 2, color: 0x9aa4b2 });
      for (const sz of [-1, 1]) {
        chrome.push({ geo: new THREE.CylinderGeometry(0.055, 0.055, 1.45, 8), x: L * 0.13, y: 1.65, z: sz * W * 0.44, color: 0xc2cbd8 });
        trim.push({ geo: new THREE.BoxGeometry(0.06, 0.34, 0.46), x: -L * 0.47, y: 0.34, z: sz * W * 0.36, color: 0x16181e });
      }
    } else if (kind === 'van' || kind === 'ambulance') {
      const cargoSec = mkSec([
        [0.13, 0.44, 0.94, 1.88],
        [-0.16, 0.46, 0.94, 1.88],
        [-0.44, 0.45, 0.94, 1.86],
        [-0.49, 0.41, 0.94, 1.62],
      ]);
      paint.push({ geo: loftX(cargoSec, 14, 4.2), color: v.color });
      // 滑门轨道 + 后对开门缝与把手
      for (const sz of [-1, 1]) {
        trim.push({ geo: new THREE.BoxGeometry(L * 0.42, 0.03, 0.02), x: -L * 0.16, y: 1.02, z: sz * (W * 0.47), color: 0x16181f });
      }
      trim.push({ geo: new THREE.BoxGeometry(0.03, 1.15, 0.03), x: -L * 0.485, y: 1.25, z: 0, color: 0x14161c });
      if (kind === 'ambulance') {
        paint.push({ geo: new THREE.BoxGeometry(L * 0.88, 0.18, W * 0.96), x: -L * 0.03, y: 0.82, color: 0xd92638 });
      }
    }

    paint.push({ geo: surfaceBand(hull, -0.88, -0.46, 3.8, 0.014), color: accent });
    paint.push({ geo: surfaceBand(hull, 0.44, 0.86, 3.8, 0.010), color: shade(v.color, 22) });
    trim.push({ geo: surfaceBand(cabin, -0.76, -0.44, 3.2, 0.020), color: 0x101319 });

    paint.push({
      geo: loftX(roofSec, 14, 4.2),
      color: (v.isPolice || kind === 'taxi' || kind === 'ambulance') ? v.roof
        : (kind === 'sports' || kind === 'muscle') ? accent : v.color,
    });
    // 车顶实际最高点：顶灯 / 灯箱要压在它上面，不能栽进车顶里
    for (const sec of roofSec) if (sec.yt > roofTop) roofTop = sec.yt;

    /* --- 全系四轮车通用外观雕塑（轮眉、中网、A/B柱、后视镜、门把手、内饰、前后防撞） --- */
    // 1. 前中网格栅 + 镀铬饰条
    const noseY = kind === 'truck' ? 0.82 : kind === 'sports' ? 0.46 : 0.62;
    const grW = kind === 'truck' ? W * 0.72 : W * 0.56;
    trim.push({ geo: new THREE.BoxGeometry(0.05, kind === 'truck' ? 0.55 : 0.22, grW), x: L * 0.482, y: noseY, color: 0x12141a });
    chrome.push({ geo: new THREE.BoxGeometry(0.06, 0.03, grW * 0.92), x: L * 0.486, y: noseY + 0.03, color: 0xbac4d4 });
    chrome.push({ geo: new THREE.BoxGeometry(0.06, 0.025, grW * 0.86), x: L * 0.486, y: noseY - 0.05, color: 0x9aa4b4 });

    // 2. 轮拱轮眉（三段折线贴着轮拱；轿车/出租/警车不要黑棍）+ 前唇 + 后扩散器 + 门把手 + 雨刷
    const hasFlare = kind !== 'sedan' && kind !== 'taxi' && kind !== 'police';
    const flareH = kind === 'suv' || kind === 'truck' ? 0.14 : 0.11;
    const flareD = kind === 'sports' || kind === 'suv' ? 0.06 : 0.05;
    if (hasFlare) {
      const archR = wR + 0.04;
      for (const wx of [L * 0.32, -L * 0.32]) {
        for (const sz of [-1, 1]) {
          for (const a of [Math.PI / 3, Math.PI / 2, (Math.PI * 2) / 3]) {
            const ax = wx + Math.cos(a) * archR;
            const ay = wR + Math.sin(a) * archR;
            // 轮眉中心贴着该处车身半宽（不是写死的 W*0.49），外表面外凸 2 cm
            const zBody = hullHalfWidthAt(hull, ax, ay, 3.8) + 0.02 - flareD * 0.5;
            trim.push({
              geo: new THREE.BoxGeometry(0.27, flareH, flareD),
              x: ax,
              y: ay,
              z: sz * zBody,
              rotZ: a + Math.PI / 2,
              color: 0x161920,
            });
          }
        }
      }
    }
    trim.push({ geo: new THREE.BoxGeometry(0.24, 0.06, W * 0.94), x: L * 0.44, y: 0.28, color: 0x14161c });
    trim.push({ geo: new THREE.BoxGeometry(0.20, 0.10, W * 0.86), x: -L * 0.46, y: 0.30, color: 0x16181f });
    for (const sz of [-1, 1]) {
      trim.push({ geo: new THREE.BoxGeometry(0.18, 0.04, 0.04), x: -L * 0.04, y: 0.80, z: sz * (W * 0.50), color: 0x161922 });
      // 带杆后视镜
      trim.push({ geo: new THREE.BoxGeometry(0.05, 0.04, 0.12), x: L * 0.11, y: noseY + 0.30, z: sz * (W * 0.49), color: 0x181b22 });
      paint.push({ geo: new THREE.BoxGeometry(0.16, 0.10, 0.09), x: L * 0.09, y: noseY + 0.32, z: sz * (W * 0.55), color: v.color });
    }
    // 3. 车窗立柱 (A/B/C 柱框架)
    const cabBot = kind === 'truck' ? 1.06 : kind === 'van' || kind === 'ambulance' ? 0.96 : kind === 'suv' ? 0.94 : kind === 'sports' ? 0.76 : 0.84;
    const cabH = Math.max(0.24, roofY - cabBot - 0.06);
    if (kind !== 'truck' && kind !== 'van' && kind !== 'ambulance') {
      for (const sz of [-1, 1]) {
        trim.push({ geo: new THREE.BoxGeometry(0.055, cabH, 0.04), x: L * 0.10, y: cabBot + cabH * 0.5, z: sz * W * 0.38, rotZ: -0.52, color: 0x12151c });
        trim.push({ geo: new THREE.BoxGeometry(0.06, cabH, 0.04), x: -L * 0.08, y: cabBot + cabH * 0.5, z: sz * W * 0.39, color: 0x12151c });
      }
    }
    // 4. 透过车窗可见的座舱内饰（中控台 + 方向盘 + 双前排座椅）
    const seatX = kind === 'truck' || kind === 'van' || kind === 'ambulance' ? L * 0.22 : 0;
    interior.push({ geo: new THREE.BoxGeometry(0.32, 0.22, W * 0.68), x: seatX + L * 0.09, y: cabBot + 0.08, color: 0x191d26 });
    interior.push({ geo: new THREE.TorusGeometry(0.14, 0.02, 6, 12), x: seatX + L * 0.05, y: cabBot + 0.20, z: -W * 0.18, rotY: Math.PI / 2, color: 0x262a34 });
    const seatH = Math.min(0.42, cabH * 0.75);
    for (const sz of [-0.18, 0.18]) {
      interior.push({ geo: new THREE.BoxGeometry(0.14, seatH, 0.32), x: seatX - L * 0.08, y: cabBot + 0.16, z: W * sz, rotZ: -0.14, color: 0x222630 });
    }
    // 4b. 仪表台上沿 / 挡把 / 手刹 / 后排长椅 / 头枕 / 遮阳板 / 车内后视镜
    const seatTop = cabBot + 0.16 + seatH * 0.5;
    interior.push({ geo: new THREE.BoxGeometry(0.26, 0.055, W * 0.60), x: seatX + L * 0.085, y: cabBot + 0.205, color: 0x141821 });
    interior.push({ geo: new THREE.BoxGeometry(0.035, 0.15, 0.035), x: seatX + L * 0.025, y: cabBot + 0.115, z: -W * 0.05, color: 0x2a2f3a });
    interior.push({ geo: new THREE.BoxGeometry(0.055, 0.05, 0.035), x: seatX + L * 0.02, y: cabBot + 0.195, z: -W * 0.05, color: 0x11141a });
    interior.push({ geo: new THREE.BoxGeometry(0.18, 0.04, 0.045), x: seatX + L * 0.03, y: cabBot + 0.075, z: -W * 0.10, rotY: 0.28, color: 0x2a2f3a });
    const benchX = Math.max(cabin[cabin.length - 1].x + 0.12, seatX - L * 0.24);
    interior.push({ geo: new THREE.BoxGeometry(0.16, 0.26, W * 0.56), x: benchX, y: cabBot + 0.15, color: 0x1d222c });
    for (const sz of [-0.18, 0.18]) {
      const hY = Math.min(seatTop + 0.06, roofY - 0.10);
      interior.push({ geo: new THREE.BoxGeometry(0.09, 0.09, 0.15), x: seatX - L * 0.09, y: hY, z: W * sz, color: 0x1d222c });
    }
    for (const sz of [-0.16, 0.16]) {
      interior.push({ geo: new THREE.BoxGeometry(0.15, 0.02, 0.24), x: cabin[0].x + 0.13, y: roofY - 0.09, z: W * sz, rotZ: -0.08, color: 0x191d26 });
    }
    interior.push({ geo: new THREE.BoxGeometry(0.035, 0.05, 0.18), x: cabin[0].x + 0.10, y: roofY - 0.10, color: 0x20242c });
    interior.push({ geo: new THREE.BoxGeometry(0.012, 0.07, 0.012), x: cabin[0].x + 0.075, y: roofY - 0.065, color: 0x14171d });

    // 5. 钣金接缝：门缝（三条竖缝 + 门把手高度的 2 cm 横缝）、机盖/尾盖切口、油箱盖
    //    缝是 15 mm 宽 × 20 mm 深的 trim 条，一半埋进车身、外露 4 mm；
    //    竖向缝分 5 段，每段的 |z| 用 hullHalfWidthAt() 从放样截面算，贴着真实曲面
    //    （弦高误差 ≤ 8 mm；缝条本身 20 mm 深、外露 4 mm，把这点误差吃掉，不露缝）。
    const seamThick = 0.015;
    const seamDepth = 0.02;
    const seamProud = 0.004;
    const seamColor = 0x12151b;
    const seamZ = (sx, sy) => hullHalfWidthAt(hull, sx, sy, 3.8) + seamProud - seamDepth * 0.5;
    const doorKinds = kind === 'sedan' || kind === 'taxi' || kind === 'police' || kind === 'muscle' || kind === 'sports';
    const cabFront = cabin[0].x;
    const cabRear = cabin[cabin.length - 1].x;
    // 前门前缘（A 柱后）/ 前门后缘（B 柱前，不压在柱子上）/ 后门后缘
    const seamXs = [cabFront - 0.04 * L, -0.055 * L, cabRear * 0.86];
    for (const sx of seamXs) {
      const sec = hullSectionAt(hull, sx);
      const yLo = sec.yb + 0.16;
      const yHi = Math.max(yLo + 0.10, Math.min(cabBot - 0.01, sec.yt - 0.05));
      const seg = 5;
      const segH = (yHi - yLo) / seg;
      for (let i = 0; i < seg; i++) {
        const y = yLo + segH * (i + 0.5);
        for (const sz of [-1, 1]) {
          trim.push({ geo: new THREE.BoxGeometry(seamThick, segH + 0.004, seamDepth), x: sx, y, z: sz * seamZ(sx, y), color: seamColor });
        }
      }
      // 门板边缘的一点点倒角高光：缝旁一条更浅更窄的 trim
      if (doorKinds) {
        const yMid = (yLo + yHi) * 0.5;
        for (const sz of [-1, 1]) {
          trim.push({ geo: new THREE.BoxGeometry(0.006, yHi - yLo, 0.012), x: sx + seamThick * 0.9, y: yMid, z: sz * (seamZ(sx, yMid) - 0.004), color: 0x2a2f3a });
        }
      }
    }
    if (doorKinds) {
      // 门把手高度的 2 cm 横缝：前门尾 / 后门尾各一条
      for (const gx of [seamXs[1] + 0.05, seamXs[2] + 0.06]) {
        const sec = hullSectionAt(hull, gx);
        const y = Math.min(0.80, sec.yt - 0.06);
        for (const sz of [-1, 1]) {
          trim.push({ geo: new THREE.BoxGeometry(0.15, 0.02, seamDepth), x: gx, y, z: sz * seamZ(gx, y), color: seamColor });
        }
      }
    }
    // 机盖 / 尾盖横切口：压在截面最高点，两端埋进钣金
    for (const tx of [cabFront - 0.03 * L, cabRear - 0.03 * L]) {
      const sec = hullSectionAt(hull, tx);
      trim.push({ geo: new THREE.BoxGeometry(0.016, 0.02, Math.min(sec.hw * 1.9, W * 0.72)), x: tx, y: sec.yt - 0.006, color: seamColor });
    }
    // 油箱盖：后翼子板左侧一枚小镀铬圆盘（卡车/厢车/救护车没有翼子板，跳过）
    if (kind !== 'truck' && kind !== 'van' && kind !== 'ambulance') {
      const capX = -0.40 * L;
      const capSec = hullSectionAt(hull, capX);
      const capY = Math.min(0.82, capSec.yt - 0.10);
      const capZ = hullHalfWidthAt(hull, capX, capY, 3.8);
      chrome.push({
        geo: new THREE.CylinderGeometry(0.052, 0.052, 0.02, 8),
        x: capX, y: capY, z: -(capZ - 0.004), rotX: Math.PI / 2, color: 0xbac4d4,
      });
    }

    /* 5b. 车身珠宝：后视镜玻璃面 / 雨刷 / 天线 / 排气卷边 / 车标 / 车牌框
       全部并进 paint/trim/chrome —— 不新增网格，也不新增 draw call。 */
    // 后视镜玻璃面（深色反光，贴在镜壳朝后的那一面）
    for (const sz of [-1, 1]) {
      chrome.push({ geo: new THREE.BoxGeometry(0.008, 0.082, 0.072), x: L * 0.09 - 0.084, y: noseY + 0.32, z: sz * (W * 0.55), color: 0x263646 });
    }
    // 雨刷：挡风玻璃根部两根，斜停在风挡下沿（贴着机盖/风挡夹角）
    for (const sz of [-0.15, 0.17]) {
      trim.push({ geo: new THREE.BoxGeometry(0.020, 0.016, 0.30), x: cabFront + 0.045, y: cabin[0].yb + 0.018, z: W * sz, rotY: 0.32, color: 0x0e1015 });
    }
    // 后翼子板天线：两节折弯，第二节再往后倒
    {
      const ax = -L * 0.34;
      const aSec = hullSectionAt(hull, ax);
      const ay = aSec.yt - 0.06;
      const az = -(hullHalfWidthAt(hull, ax, ay, 3.8) - 0.02);
      trim.push({ geo: new THREE.BoxGeometry(0.012, 0.34, 0.012), x: ax, y: ay + 0.15, z: az, rotZ: 0.16, color: 0x11141a });
      trim.push({ geo: new THREE.BoxGeometry(0.010, 0.24, 0.010), x: ax - 0.075, y: ay + 0.40, z: az, rotZ: 0.55, color: 0x11141a });
    }
    // 排气尾喉的镀铬卷边：套在原排气口外侧
    for (const sz of [-1, 1]) {
      chrome.push({ geo: new THREE.CylinderGeometry(0.063, 0.063, 0.028, 8, 1, true), x: -L * 0.50 - 0.082, y: 0.33, z: sz * W * 0.28, rotZ: Math.PI / 2, color: 0xd8e0ec });
    }
    // 车标：尾盖一枚镀铬矩形 + 两道竖条，前格栅一枚同款小标
    chrome.push({ geo: new THREE.BoxGeometry(0.012, 0.034, 0.11), x: -L * 0.492, y: 0.735, z: 0, color: 0xc6d0dc });
    chrome.push({ geo: new THREE.BoxGeometry(0.010, 0.010, 0.07), x: -L * 0.492, y: 0.700, z: 0, color: 0x9aa6b4 });
    chrome.push({ geo: new THREE.BoxGeometry(0.010, 0.010, 0.05), x: -L * 0.492, y: 0.682, z: 0, color: 0x9aa6b4 });
    chrome.push({ geo: new THREE.BoxGeometry(0.014, 0.036, 0.10), x: L * 0.508, y: noseY + 0.055, z: 0, color: 0xc6d0dc });
    // 车牌框：前后各一圈 12 mm 镀铬细边（贴在号牌外侧 4 mm）
    const plateFrame = (px, py, wz, wy, dir) => {
      const xo = px + dir * 0.005;
      const ry = dir > 0 ? Math.PI / 2 : -Math.PI / 2;
      chrome.push({ geo: new THREE.PlaneGeometry(wz, 0.012), x: xo, y: py + wy * 0.5, rotY: ry, color: 0xc6d0dc });
      chrome.push({ geo: new THREE.PlaneGeometry(wz, 0.012), x: xo, y: py - wy * 0.5, rotY: ry, color: 0xc6d0dc });
      chrome.push({ geo: new THREE.PlaneGeometry(0.012, wy), x: xo, y: py, z: wz * 0.5, rotY: ry, color: 0xc6d0dc });
      chrome.push({ geo: new THREE.PlaneGeometry(0.012, wy), x: xo, y: py, z: -wz * 0.5, rotY: ry, color: 0xc6d0dc });
    };
    plateFrame(-L * 0.49 - 0.09, 0.55, 0.52, 0.16, -1);
    plateFrame(L * 0.49 + 0.085, 0.48, 0.48, 0.14, 1);

    // 6. 车型专属外观部件
    if (kind === 'sports') {
      paint.push({ geo: new THREE.BoxGeometry(0.08, 0.04, W * 0.84), x: -L * 0.44, y: 0.93, color: accent });
      trim.push({ geo: new THREE.BoxGeometry(0.06, 0.18, 0.04), x: -L * 0.44, y: 0.84, z: W * 0.30, color: 0x16181f });
      trim.push({ geo: new THREE.BoxGeometry(0.06, 0.18, 0.04), x: -L * 0.44, y: 0.84, z: -W * 0.30, color: 0x16181f });
      // 尾翼的两个支撑柱：从后甲板撑到翼面（不再是一块悬空黑板）
      for (const sz of [-1, 1]) {
        trim.push({ geo: new THREE.BoxGeometry(0.07, 0.20, 0.06), x: -L * 0.44, y: 0.83, z: sz * (W * 0.24), color: 0x16181f });
      }
      for (let i = 0; i < 4; i++) {
        trim.push({ geo: new THREE.BoxGeometry(0.05, 0.025, W * 0.56), x: -L * (0.26 + i * 0.04), y: 0.765, color: 0x15181f });
      }
      chrome.push({ geo: new THREE.CylinderGeometry(0.055, 0.06, 0.14, 8), x: -L * 0.50, y: 0.33, z: W * 0.34, rotZ: Math.PI / 2, color: 0xbac4d4 });
      chrome.push({ geo: new THREE.CylinderGeometry(0.055, 0.06, 0.14, 8), x: -L * 0.50, y: 0.33, z: -W * 0.34, rotZ: Math.PI / 2, color: 0xbac4d4 });
      // 侧裙 / 门槛饰板
      for (const sz of [-1, 1]) {
        trim.push({ geo: new THREE.BoxGeometry(L * 0.34, 0.05, 0.06), x: -L * 0.02, y: 0.305, z: sz * (W * 0.495), color: 0x14171e });
      }
    } else if (kind === 'muscle') {
      paint.push({ geo: new THREE.BoxGeometry(L * 0.38, 0.02, 0.14), x: L * 0.26, y: 0.78, z: 0.14, color: accent });
      paint.push({ geo: new THREE.BoxGeometry(L * 0.38, 0.02, 0.14), x: L * 0.26, y: 0.78, z: -0.14, color: accent });
      chrome.push({ geo: new THREE.BoxGeometry(0.46, 0.16, 0.36), x: L * 0.22, y: 0.86, color: 0xbcc6d4 });
      paint.push({ geo: new THREE.BoxGeometry(0.10, 0.10, 0.30), x: L * 0.44, y: 0.88, color: 0x991826 });
      trim.push({ geo: new THREE.BoxGeometry(0.14, 0.08, W * 0.82), x: -L * 0.45, y: 0.85, rotZ: -0.25, color: 0x181a22 });
      // 尾翼端板 + 两个支撑柱 + 侧裙（肌肉车的低趴姿态）
      for (const sz of [-1, 1]) {
        trim.push({ geo: new THREE.BoxGeometry(0.10, 0.15, 0.03), x: -L * 0.45, y: 0.80, z: sz * (W * 0.41), rotZ: -0.25, color: 0x181a22 });
        trim.push({ geo: new THREE.BoxGeometry(0.08, 0.14, 0.05), x: -L * 0.45, y: 0.79, z: sz * (W * 0.24), color: 0x181a22 });
        trim.push({ geo: new THREE.BoxGeometry(L * 0.32, 0.05, 0.06), x: -L * 0.01, y: 0.305, z: sz * (W * 0.495), color: 0x14171e });
      }
    } else if (kind === 'suv') {
      trim.push({ geo: new THREE.BoxGeometry(L * 0.42, 0.05, 0.06), x: -L * 0.15, y: roofY + 0.05, z: W * 0.34, color: 0x1b1e28 });
      trim.push({ geo: new THREE.BoxGeometry(L * 0.42, 0.05, 0.06), x: -L * 0.15, y: roofY + 0.05, z: -W * 0.34, color: 0x1b1e28 });
      trim.push({ geo: new THREE.BoxGeometry(0.06, 0.04, W * 0.72), x: L * 0.04, y: roofY + 0.06, color: 0x1b1e28 });
      for (let i = 0; i < 4; i++) {
        chrome.push({ geo: new THREE.BoxGeometry(0.08, 0.07, 0.10), x: L * 0.06, y: roofY + 0.11, z: -0.36 + i * 0.24, color: 0xfff0c0 });
      }
      chrome.push({ geo: new THREE.BoxGeometry(0.14, 0.14, W * 0.62), x: L * 0.48, y: 0.32, color: 0x96a0b0 });
      const spare = new THREE.CylinderGeometry(0.33, 0.33, 0.20, 12);
      spare.rotateZ(Math.PI / 2);
      trim.push({ geo: spare, x: -L * 0.51, y: 0.74, color: 0x14161c });
    } else if (kind === 'police') {
      trim.push({ geo: new THREE.BoxGeometry(0.12, 0.36, W * 0.54), x: L * 0.52, y: 0.54, color: 0x161920 });
      trim.push({ geo: new THREE.BoxGeometry(0.16, 0.06, W * 0.62), x: L * 0.50, y: 0.68, color: 0x161920 });
      // 车尾两根电台天线：底端压到后甲板上，不再悬空
      trim.push({ geo: new THREE.CylinderGeometry(0.008, 0.012, 0.66, 6), x: -L * 0.44, y: 1.105, z: W * 0.36, color: 0x1b1f28 });
      trim.push({ geo: new THREE.CylinderGeometry(0.008, 0.012, 0.66, 6), x: -L * 0.44, y: 1.105, z: -W * 0.36, color: 0x1b1f28 });
      // A 柱探照灯：支架 + 灯头（灯头在前，夜里车灯亮时随灯组一起亮）
      const spotY = roofY - 0.18;
      chrome.push({ geo: new THREE.BoxGeometry(0.045, 0.15, 0.035), x: L * 0.10 + 0.015, y: spotY - 0.075, z: W * 0.40, color: 0x1b1f28 });
      chrome.push({ geo: new THREE.CylinderGeometry(0.052, 0.052, 0.085, 8), x: L * 0.10 + 0.055, y: spotY, z: W * 0.40, rotZ: Math.PI / 2, color: 0x2a303c });
    } else if (kind === 'taxi') {
      paint.push({ geo: new THREE.BoxGeometry(L * 0.72, 0.14, W * 0.95), x: 0, y: 0.56, color: 0x188a56 });
    }

    // 泥挡（卡车 / 厢货 / 救护车）与卡车前拖车钩
    if (kind === 'truck' || kind === 'van' || kind === 'ambulance') {
      for (const sz of [-1, 1]) {
        trim.push({ geo: new THREE.BoxGeometry(0.04, 0.30, 0.17), x: -L * 0.32 - 0.13, y: 0.20, z: sz * (W * 0.47), color: 0x101319 });
      }
    }
    if (kind === 'truck') {
      chrome.push({ geo: new THREE.BoxGeometry(0.10, 0.05, 0.10), x: L * 0.50, y: 0.37, color: 0x9aa4b4 });
      chrome.push({ geo: new THREE.BoxGeometry(0.03, 0.16, 0.03), x: L * 0.53, y: 0.30, rotZ: 0.22, color: 0x9aa4b4 });
    }

    // 通用排气、暗色轮舱内衬与前后保险杠
    const wellZ = Math.max(0.25, zTrack - 0.06);
    for (const wx of [L * 0.32, -L * 0.32]) {
      for (const sz of [-1, 1]) {
        trim.push({ geo: new THREE.BoxGeometry(wR * 1.85, wR * 1.55, 0.04), x: wx, y: wR + 0.06, z: sz * wellZ, color: 0x080a0f });
      }
    }
    chrome.push({ geo: new THREE.CylinderGeometry(0.055, 0.065, 0.16, 8), x: -L * 0.50, y: 0.33, z: W * 0.28, rotZ: Math.PI / 2, color: 0xaab4c2 });
    chrome.push({ geo: new THREE.CylinderGeometry(0.055, 0.065, 0.16, 8), x: -L * 0.50, y: 0.33, z: -W * 0.28, rotZ: Math.PI / 2, color: 0xaab4c2 });
    trim.push({ geo: new THREE.BoxGeometry(0.16, 0.22, W * 0.98), x: L * 0.49, y: 0.50, color: 0x12141a });
    trim.push({ geo: new THREE.BoxGeometry(0.16, 0.22, W * 0.98), x: -L * 0.49, y: 0.50, color: 0x12141a });

    /* 玻璃仍是一块网格、一份材质：窗框（腰线 + 上沿）和后窗除霜线
       全部烘进顶点色，不加贴图、不改透明度，draw call 不变。 */
    const glassParts = [{ geo: loftX(cabin, 14, 3.2) }];
    glassParts.push({ geo: surfaceBand(cabin, -0.44, -0.31, 3.2, 0.008, 1), color: 0x17242f });
    glassParts.push({ geo: surfaceBand(cabin, 0.80, 0.90, 3.2, 0.008, 1), color: 0x17242f });
    for (let i = 0; i < 3; i++) {
      glassParts.push({
        geo: deckStrip(cabin, 3.2, cabRear + L * (0.02 + i * 0.03), 0.005, -0.62, 0.62, 2, 0.006),
        color: 0x3c4c5c,
      });
    }
    const glassMesh = new THREE.Mesh(mergeParts(glassParts), glassMat);
    glassMesh.userData.noShadow = true;
    g.add(glassMesh);
    ud.glass = glassMesh;
  }

  /* --- 车身：车漆/饰件/镀铬/内饰合成一块网格（顶点色区分材质感） ---
     四块独立网格 = 每辆车 4 次绘制；合并后车漆的 clearcoat 稍微盖到饰件上，
     但 28 辆车的绘制次数从 112 降到 28。 */
  const bodyParts = paint.concat(trim, chrome, interior);
  if (bodyParts.length) g.add(new THREE.Mesh(mergeParts(bodyParts), vcMat));

  /* --- 车轮：4 个实例合成 1 次绘制（InstancedMesh），每帧只更新实例矩阵 --- */
  const wheelCoords = kind === 'moto'
    ? [[L * 0.34, 0, true], [-L * 0.34, 0, false]]
    : [[L * 0.32, zTrack, true], [L * 0.32, -zTrack, true], [-L * 0.32, zTrack, false], [-L * 0.32, -zTrack, false]];
  const calCol = (kind === 'sports' || kind === 'muscle') ? 0xd92638 : (kind === 'moto' ? 0x28c7d8 : 0x555c68);
  const wheels = new THREE.InstancedMesh(wheelGeometry(kind, wR, calCol), wheelMat, wheelCoords.length);
  wheels.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  wheels.userData.noShadow = false;
  wheels.castShadow = true;
  wheels.receiveShadow = false;
  const wheelSlots = [];
  {
    const m = new THREE.Matrix4();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    for (let i = 0; i < wheelCoords.length; i++) {
      const [xPos, zPos, isFront] = wheelCoords[i];
      // 左侧轮子沿 z 镜像：轮辐/轮毂朝车外，左右两侧都看得到轮圈
      const mirror = zPos < 0 ? -1 : 1;
      wheelSlots.push({ x: xPos, y: wR, z: zPos, front: isFront, mirror });
      p.set(xPos, wR, zPos);
      s.set(1, 1, mirror);
      m.compose(p, q, s);
      wheels.setMatrixAt(i, m);
    }
    wheels.instanceMatrix.needsUpdate = true;
    // 轮子绕自身轴旋转是刚性旋转，初始包围球在转向/滚动后依然有效
    wheels.computeBoundingSphere();
  }
  g.add(wheels);
  ud.wheels = wheels;
  ud.wheelSlots = wheelSlots;
  ud.trackZ = zTrack;
  ud.wheelTube = wR * 0.21;
  ud.wheelR = wR;
  ud.axleBodyHalf = axleBodyHalf;

  /* --- 车灯：灯壳 / 透镜 / 转向灯 / 倒车灯 / 反光条全部合成一块（顶点色），
     刹车与熄灭仍靠换共享材质，draw call 不变 --- */
  const lampParts = [];
  const lensCol = 0xfff4d0, amberCol = 0xffa020, redCol = 0xff2a18;
  if (kind === 'moto') {
    // 主灯：灯壳 + 白透镜 + 仪表青光屏 + 前叉两侧小转向灯
    lampParts.push({ geo: new THREE.BoxGeometry(0.05, 0.16, 0.23), x: L * 0.442, y: 0.72, color: 0x1a1d24 });
    lampParts.push({ geo: new THREE.BoxGeometry(0.03, 0.11, 0.17), x: L * 0.470, y: 0.72, color: lensCol });
    lampParts.push({ geo: new THREE.BoxGeometry(0.025, 0.06, 0.14), x: L * 0.24, y: 0.99, color: 0x3df0ff });
    for (const sz of [-1, 1]) {
      lampParts.push({ geo: new THREE.BoxGeometry(0.03, 0.045, 0.055), x: L * 0.455, y: 0.655, z: sz * 0.085, color: amberCol });
    }
    // 尾灯壳 + 红色灯片 + 后反光片
    lampParts.push({ geo: new THREE.BoxGeometry(0.05, 0.12, 0.19), x: -L * 0.462, y: 0.72, color: 0x2a0e0e });
    lampParts.push({ geo: new THREE.BoxGeometry(0.025, 0.08, 0.13), x: -L * 0.478, y: 0.72, color: redCol });
    lampParts.push({ geo: new THREE.BoxGeometry(0.02, 0.035, 0.07), x: -L * 0.470, y: 0.58, color: 0x8a1010 });
  } else {
    // 前灯：灯壳 + 白透镜 + 外侧琥珀转向灯 + 日行眉灯 + 翼子板侧转向灯
    for (const sz of [-1, 1]) {
      lampParts.push({ geo: new THREE.BoxGeometry(0.05, 0.17, 0.42), x: L * 0.482, y: 0.625, z: sz * W * 0.265, color: 0x181b22 });
      if (kind === 'muscle') {
        lampParts.push({ geo: new THREE.BoxGeometry(0.055, 0.115, 0.12), x: L * 0.492, y: 0.625, z: sz * W * 0.32, color: lensCol });
        lampParts.push({ geo: new THREE.BoxGeometry(0.055, 0.115, 0.12), x: L * 0.492, y: 0.625, z: sz * W * 0.21, color: lensCol });
        lampParts.push({ geo: new THREE.BoxGeometry(0.045, 0.085, 0.07), x: L * 0.492, y: 0.625, z: sz * (W * 0.40), color: amberCol });
      } else {
        lampParts.push({ geo: new THREE.BoxGeometry(0.035, 0.12, 0.27), x: L * 0.498, y: 0.625, z: sz * W * 0.265, color: lensCol });
        lampParts.push({ geo: new THREE.BoxGeometry(0.035, 0.10, 0.075), x: L * 0.498, y: 0.625, z: sz * (W * 0.265 + 0.155), color: amberCol });
      }
      lampParts.push({ geo: new THREE.BoxGeometry(0.04, 0.025, 0.32), x: L * 0.492, y: 0.712, z: sz * W * 0.265, color: 0xdcf8ff });
    }
    // 侧转向灯贴在翼子板圆弧上（用车身截面算 |z|，不硬编码半宽）
    const repZ = hullSecs ? hullHalfWidthAt(hullSecs, L * 0.30, 0.72, 3.8) + 0.004 : W * 0.475;
    for (const sz of [-1, 1]) {
      lampParts.push({ geo: new THREE.BoxGeometry(0.05, 0.045, 0.02), x: L * 0.30, y: 0.72, z: sz * repZ, color: amberCol });
    }
    // 尾灯：红刹车/示宽 + 琥珀转向 + 白倒车 + 后杠反光条
    if (kind === 'sports') {
      lampParts.push({ geo: new THREE.BoxGeometry(0.06, 0.11, W * 0.84), x: -L * 0.488, y: 0.64, color: redCol });
      for (const sz of [-1, 1]) {
        lampParts.push({ geo: new THREE.BoxGeometry(0.03, 0.06, 0.07), x: -L * 0.498, y: 0.64, z: sz * W * 0.34, color: amberCol });
        lampParts.push({ geo: new THREE.BoxGeometry(0.03, 0.05, 0.06), x: -L * 0.498, y: 0.64, z: sz * W * 0.14, color: 0xe8f0ff });
      }
    } else {
      for (const sz of [-1, 1]) {
        lampParts.push({ geo: new THREE.BoxGeometry(0.06, 0.15, 0.26), x: -L * 0.488, y: 0.64, z: sz * W * 0.265, color: redCol });
        lampParts.push({ geo: new THREE.BoxGeometry(0.035, 0.09, 0.075), x: -L * 0.498, y: 0.64, z: sz * (W * 0.265 + 0.15), color: amberCol });
        lampParts.push({ geo: new THREE.BoxGeometry(0.035, 0.07, 0.06), x: -L * 0.498, y: 0.64, z: sz * (W * 0.265 - 0.15), color: 0xe8f0ff });
      }
      // 高位刹车灯：贴在车顶后沿 / 厢车尾部（不再悬在后窗上方）
      const boxKind = kind === 'truck' || kind === 'van' || kind === 'ambulance';
      lampParts.push({
        geo: new THREE.BoxGeometry(0.04, 0.04, 0.42),
        x: boxKind ? -L * 0.30 : -L * 0.245,
        y: roofY - (boxKind ? 0.02 : 0.05),
        color: redCol,
      });
    }
    for (const sz of [-1, 1]) {
      lampParts.push({ geo: new THREE.BoxGeometry(0.02, 0.035, 0.17), x: -L * 0.492, y: 0.37, z: sz * W * 0.30, color: 0x8a1010 });
    }
    // 警车 A 柱探照灯灯面（夜里随灯组一起亮）
    if (kind === 'police') {
      lampParts.push({ geo: new THREE.BoxGeometry(0.008, 0.078, 0.078), x: L * 0.10 + 0.100, y: roofY - 0.18, z: W * 0.40, color: lensCol });
    }
  }
  const lights = new THREE.Mesh(mergeParts(lampParts), v.headlights ? lampMat : lampOffMat);
  lights.userData.noShadow = true;
  g.add(lights);
  ud.lights = lights;

  if (kind === 'sports') {
    const glowBar = new THREE.Mesh(
      new THREE.BoxGeometry(L * 0.62, 0.03, W * 0.86),
      new THREE.MeshBasicMaterial({ color: 0x26e6ff, toneMapped: false, transparent: true, opacity: 0.65 })
    );
    glowBar.position.set(0, 0.23, 0);
    glowBar.userData.noShadow = true;
    g.add(glowBar);
    ud.glowBar = glowBar;
    ud.extras.push(glowBar);
  }

  /* --- 前后重庆车牌：两块合并成一块；贴图按车型缓存 --- */
  let plateMat = plateMatCache[kind];
  if (!plateMat) {
    plateMat = new THREE.MeshStandardMaterial({ map: plateTexture(kind), roughness: 0.72, metalness: 0.02 });
    plateMat.userData.shared = true;
    plateMatCache[kind] = plateMat;
  }
  const plateParts = [{
    geo: new THREE.PlaneGeometry(kind === 'moto' ? 0.32 : 0.52, kind === 'moto' ? 0.12 : 0.16),
    x: -L * 0.49 - (kind === 'moto' ? 0.02 : 0.09),
    y: kind === 'moto' ? 0.58 : 0.55,
    rotY: -Math.PI / 2,
  }];
  if (kind !== 'moto') {
    plateParts.push({ geo: new THREE.PlaneGeometry(0.48, 0.14), x: L * 0.49 + 0.085, y: 0.48, rotY: Math.PI / 2 });
  }
  const plate = new THREE.Mesh(mergeParts(plateParts), plateMat);
  plate.userData.noShadow = true;
  g.add(plate);
  ud.plate = plate;

  /* --- 车厢涂装贴花（出租 / 警车 / 急救 / 监控车）：两侧合并成一块，材质共享 --- */
  const addSideDecals = (texKey, lenRatio = 0.48, h = 0.38, yPos = 0.64) => {
    let mat = decalMatCache[texKey];
    if (!mat) {
      mat = new THREE.MeshBasicMaterial({ map: getLiveryTexture(texKey), transparent: true, depthWrite: false });
      mat.userData.shared = true;
      decalMatCache[texKey] = mat;
    }
    const zOff = W * 0.49 + 0.014;
    const xPos = kind === 'ambulance' ? -L * 0.12 : -L * 0.02;
    const decal = new THREE.Mesh(mergeParts([
      { geo: new THREE.PlaneGeometry(L * lenRatio, h), x: xPos, y: yPos, z: zOff },
      { geo: new THREE.PlaneGeometry(L * lenRatio, h), x: xPos, y: yPos, z: -zOff, rotY: Math.PI },
    ]), mat);
    decal.userData.noShadow = true;
    g.add(decal);
    ud.decals.push(decal);
    ud.extras.push(decal);
  };

  if (kind === 'taxi') {
    addSideDecals('taxi', 0.46, 0.32, 0.62);
    const sign = new THREE.Mesh(
      new THREE.BoxGeometry(0.42, 0.24, 0.96),
      new THREE.MeshStandardMaterial({ map: getLiveryTexture('taxiSign'), roughness: 0.45, emissive: 0x604008, emissiveIntensity: 0.75 })
    );
    sign.position.set(-L * 0.04, roofTop + 0.13, 0);   // 0.12 = 灯箱半高，向下留 1 cm 压在车顶
    g.add(sign);
    ud.taxiSign = sign;
    ud.extras.push(sign);
  }

  if (v.isPolice || kind === 'ambulance') {
    const c1 = kind === 'ambulance' ? 0xff2840 : 0xff2020;
    const c2 = kind === 'ambulance' ? 0xffffff : 0x2060ff;
    const redMat = new THREE.MeshStandardMaterial({ color: 0x5a0d0d, emissive: c1, emissiveIntensity: 0 });
    const blueMat = new THREE.MeshStandardMaterial({ color: kind === 'ambulance' ? 0xdde6f2 : 0x0d0d5a, emissive: c2, emissiveIntensity: 0 });
    const bar = new THREE.Group();
    const midBridge = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.12, 0.26), trimMat);
    const r1 = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.42), redMat);
    const b1 = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.42), blueMat);
    r1.position.set(0, 0, 0.26);
    b1.position.set(0, 0, -0.26);
    bar.add(midBridge, r1, b1);
    /* 灯条底部要离开车顶最高点：桥座高 0.12、灯罩高 0.16，各半高相加
       才是整个灯组的最低点，所以整组的 y 至少是 roofTop + 0.06 + 0.02 余量。 */
    bar.position.set(kind === 'ambulance' ? L * 0.16 : -L * 0.04, roofTop + 0.12, 0);
    g.add(bar);
    ud.siren = [redMat, blueMat];
    ud.sirenGroup = bar;

    if (v.isPolice) addSideDecals('police', 0.48, 0.34, 0.62);
    if (kind === 'ambulance') addSideDecals('ambulance', 0.54, 0.46, 1.30);
  }

  /* --- 潮汐局监控车：深色涂装 + 车顶旋转相控阵雷达碟 --- */
  if (v.isSurveillance) {
    addSideDecals('surveillance', 0.56, 0.44, 1.28);
    const radar = new THREE.Group();
    const pedestal = new THREE.Mesh(
      new THREE.CylinderGeometry(0.10, 0.14, 0.36, 10),
      trimMat
    );
    const dish = new THREE.Mesh(
      new THREE.BoxGeometry(0.16, 0.42, 0.98),
      new THREE.MeshStandardMaterial({ color: 0x243040, roughness: 0.38, metalness: 0.6 })
    );
    dish.position.y = 0.26;
    const beam = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.08, 0.88),
      new THREE.MeshBasicMaterial({ color: 0x3df0ff, toneMapped: false })
    );
    beam.position.set(0.09, 0.26, 0);
    const horn = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.05, 0.24, 8), chromeMat);
    horn.rotation.z = -Math.PI / 2;
    horn.position.set(0.18, 0.26, 0);
    radar.add(pedestal, dish, beam, horn);
    radar.position.set(-L * 0.14, roofY + 0.18, 0);
    g.add(radar);
    ud.radarDish = radar;
    ud.extras.push(radar);
  }

  g.traverse((o) => { if (o.isMesh) { o.castShadow = !o.userData.noShadow; o.receiveShadow = false; } });

  /* 贴花不许进灯带：按实测包围盒把每张贴花压到灯带底部以下 2 cm。
     不靠「车顶高度 + 手写偏移」推算 —— 不同车身（轿车 / 厢货 / 卡车）
     的 roofTop 与灯带位置都不一样，只有量出来才是对的。 */
  if (ud.siren) {
    const bandBottom = ledBandBottom(g, ud.siren);
    if (Number.isFinite(bandBottom)) {
      for (const decal of ud.decals) {
        const bb = new THREE.Box3().setFromObject(decal);
        if (bb.max.y <= bandBottom - 0.02) continue;
        const h = bb.max.y - bb.min.y;
        const keep = Math.max(0.05, bandBottom - 0.02 - bb.min.y);   // 允许保留的高度
        decal.scale.y *= keep / Math.max(0.05, h);
        // 缩放围绕中心：把中心移到「底边不动、新高度」的位置
        decal.position.y += (bb.min.y + keep * 0.5) - (bb.min.y + h * 0.5);
        decal.updateMatrixWorld(true);
      }
    }
  }

  g.traverse((o) => { if (o.isMesh) { o.castShadow = !o.userData.noShadow; o.receiveShadow = false; } });
  g.userData.vparts = ud;
  applyVehicleLOD(v, ud);
  return g;
}

/** 车辆距离分档：近处全细节 / 中距离车身+轮 / 远处只有车身 */
const VEHICLE_NEAR = 55;
const VEHICLE_MID = 110;

function vehicleDistance(v) {
  const p = G.player;
  return p ? Math.hypot(v.x - p.x, v.z - p.z) : 0;
}

/** 夜间判定：与 main.js 车头灯同一条件（18:00–6:30） */
function isNight() {
  const h = ((G.timeOfDay % 24) + 24) % 24;
  return h >= 18 || h <= 6.5;
}

/**
 * 车辆距离 LOD（0.25 s 一次，不做逐帧判断）：
 *  >110 m 只留车身（1 次绘制）；55–110 m 加回轮胎（InstancedMesh 1 次）
 *  与车牌，夜里加回车灯（否则夜间车流会失去尾灯）；近处才有玻璃 / 贴花 / 顶灯。
 *  玩家自己的车永远全细节。昼夜切换由下一次 0.25 s 节拍自动重新裁决。
 */
function applyVehicleLOD(v, ud, dist) {
  if (!ud) return;
  const player = v.driver === 'player';
  const d = dist === undefined ? vehicleDistance(v) : dist;
  const near = player || d <= VEHICLE_NEAR;
  const mid = player || d <= VEHICLE_MID;
  if (ud.glass) ud.glass.visible = near;
  // 夜里 110 m 内都保留车灯（尾灯是夜间车流的可读性），白天只在近处
  if (ud.lights) ud.lights.visible = near || (mid && isNight());
  // 车牌是走近任何一辆车都能看到的细节，不限于玩家车
  if (ud.plate) ud.plate.visible = near;
  if (ud.wheels) ud.wheels.visible = mid;
  for (let i = 0; i < ud.extras.length; i++) ud.extras[i].visible = near;
  // 警灯是玩法信息（远处也能看到闪烁），中距离保留
  if (ud.sirenGroup) ud.sirenGroup.visible = mid;
  v.lodTier = near ? 2 : mid ? 1 : 0;
}

/** 按 0.25 s 节拍刷新一辆车的距离 LOD（停放车 / 行驶车共用）。 */
function tickVehicleLOD(v) {
  const ud = v.mesh && v.mesh.userData.vparts;
  if (!ud) return;
  const nowT = G.time || 0;
  if (nowT - (v.lodAt || -1) < 0.25) return;
  v.lodAt = nowT;
  applyVehicleLOD(v, ud);
}

/** 灯带最底部的本地 y（没有灯带返回 NaN） */
function ledBandBottom(group, sirenMats) {
  let bottom = Infinity;
  group.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(group.matrixWorld).invert();
  const box = new THREE.Box3();
  group.traverse((o) => {
    if (!o.isMesh || !sirenMats.includes(o.material)) return;
    box.copy(o.geometry.boundingBox || (o.geometry.computeBoundingBox(), o.geometry.boundingBox));
    box.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
    if (box.min.y < bottom) bottom = box.min.y;
  });
  return bottom;
}

/* ============================================================
   创建 / 网格
   ============================================================ */

export function createVehicle(type, x, z, angle = 0, opts = {}) {
  const spec = VEHICLE_TYPES[type] || VEHICLE_TYPES.sedan;
  const maxHp = opts.maxHp || Math.round(70 + spec.mass * 40);

  const v = {
    type: VEHICLE_TYPES[type] ? type : 'sedan',
    spec,
    x, z, y: opts.y != null ? opts.y : (G.map ? terrainHeightAt(x, z) : 0), angle,
    speed: opts.speed || 0,          // 带符号的前向速度 (m/s)
    vx: 0, vz: 0,
    steer: 0, throttle: 0, brake: 0, handbrake: false,
    radius: spec.len * 0.42,          // 撞墙判定半径
    len: spec.len, wid: spec.wid,
    color: opts.color != null ? opts.color : jitterColor(spec.color),
    roof: opts.roof != null ? opts.roof : spec.roof,
    /* 两色车身的饰条色：下裙/跑车车顶用它，警车统一深色 */
    trim: opts.trim != null ? opts.trim : (type === 'police' ? 0x1b1f28 : pick(rng, TRIM_ACCENTS)),
    hp: opts.hp != null ? opts.hp : maxHp, maxHp,
    onFire: false, destroyed: false,
    fireFuse: 0, chainDepth: 0, boomCount: 0, chainNoCrime: false,
    driver: opts.driver || null,      // null | 'player' | 'ai'
    aiTimer: 0,
    lane: null, laneT: 0, trip: null,        // 交通 AI：当前车道 + 行程（车道序列）
    mesh: null,
    /* faction: 'police' → 借用民用车体（如 4★ 特警卡车）也走警用涂装 / 警笛 / 路障 */
    isPolice: type === 'police' || opts.faction === 'police',
    isSurveillance: !!opts.isSurveillance,
    escortDest: opts.escortDest || null,
    sirenOn: !!opts.sirenOn || (type === 'ambulance' && opts.driver === 'ai'),
    occupants: opts.occupants != null ? opts.occupants : (type === 'police' || type === 'taxi' || type === 'ambulance' ? 1 : 0),
    headlights: opts.headlights !== false,
    brakeLight: false, reverse: false,

    /* 内部状态 */
    ctrlMode: opts.ctrlMode || 'auto',
    burnTimer: 0, lodAcc: 0, steerAngle: 0, expired: false,
    wasAi: opts.driver === 'ai',
    pitch: 0,                            // 车身俯仰（跟随地形的坡度）
    terrainRoll: 0,                      // 地形横向坡度（与 bodyRoll 分开叠加）
    gripRecover: 1, loadPitch: 0, bodyRoll: 0, impactTime: 0, impactShake: 0,
  };

  if (opts.vx || opts.vz) { v.vx = opts.vx || 0; v.vz = opts.vz || 0; }
  // 注意：本函数不自动 push 进 G.vehicles（调用方负责注册，避免重复入列）
  // 场景就绪时直接建好网格（否则等第一次 vehicleMesh / updateVehicle）
  if (G.scene) vehicleMesh(v);
  return v;
}

/** 车漆色相扰动：同车型也有细微差别（明度拉开一点，车流才有层次） */
function jitterColor(hex) {
  const c = new THREE.Color(hex);
  c.offsetHSL(randRange(rng, -0.05, 0.05), randRange(rng, -0.08, 0.08), randRange(rng, -0.115, 0.115));
  return c.getHex();
}

/** 取（并缓存）载具网格 */
export function vehicleMesh(v) {
  if (v.mesh) return v.mesh;
  const g = buildVehicleMesh(v);
  v.mesh = g;
  g.position.set(v.x, v.y, v.z);
  g.rotation.y = -v.angle;
  if (G.scene) G.scene.add(g);
  return g;
}

/* ============================================================
   物理
   ============================================================ */

/** 玩家输入 → 控制量 */
function readPlayerControls(v, ctx) {
  if (ctx.controls) {
    const c = ctx.controls;
    v.throttle = c.throttle || 0;
    v.steer = c.steer || 0;
    v.brake = c.brake || 0;
    v.handbrake = !!c.handbrake;
    v.boost = !!c.boost;
    return;
  }
  if (v.ctrlMode === 'external') return;         // 外部自己写 v.throttle / v.steer
  const input = ctx.input || Input;
  if (!input) return;
  const up = input.down('KeyW', 'ArrowUp');
  const dn = input.down('KeyS', 'ArrowDown');
  const lf = input.down('KeyA', 'ArrowLeft');
  const rt = input.down('KeyD', 'ArrowRight');
  v.throttle = (up ? 1 : 0) - (dn ? 1 : 0);
  v.steer = (rt ? 1 : 0) - (lf ? 1 : 0);
  v.brake = 0;                                   // 手刹是 Space，S/↓ 是刹车倒车
  v.handbrake = input.down('Space');
  v.boost = input.down('ShiftLeft', 'ShiftRight');
}

/** 四轮平均接地高度：采真实路面（沥青 / 人行道抬升），不是裸地形 */
function groundRestY(v) {
  const spec = v.spec;
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  const halfL = spec.len * 0.42, halfW = spec.wid * 0.42;
  const rx = -s, rz = c;
  const a = surfaceHeightAt(v.x + c * halfL - rx * halfW, v.z + s * halfL - rz * halfW);
  const b = surfaceHeightAt(v.x + c * halfL + rx * halfW, v.z + s * halfL + rz * halfW);
  const d = surfaceHeightAt(v.x - c * halfL - rx * halfW, v.z - s * halfL - rz * halfW);
  const e = surfaceHeightAt(v.x - c * halfL + rx * halfW, v.z - s * halfL + rz * halfW);
  return Math.max(surfaceHeightAt(v.x, v.z), (a + b + d + e) * 0.25);
}

/** 载具每帧更新 */
export function updateVehicle(v, dt, ctx) {
  if (!v || dt <= 0) return;
  ctx = ctx || {};
  const spec = v.spec;

  // 驾驶员变更检测（AI 弃车跑掉）
  checkDriverChange(v);

  tickParticles(dt, ctx);

  // 网格兜底创建
  if (!v.mesh && G.scene) vehicleMesh(v);

  /* ---------- 燃烧中的残骸 ---------- */
  if (v.destroyed || v.onFire) {
    v.onFire = true;
    v.destroyed = true;
    v.speed = 0; v.vx = 0; v.vz = 0;
    v.throttle = 0; v.brake = 1; v.steer = 0;
    /* 爆炸连锁：0.12 秒引信到了才炸，depth 继续往下一层传。
       引信在引爆前清零：同一残骸绝不会在后续帧重复触发。 */
    if (v.fireFuse > 0) {
      v.fireFuse -= dt;
      if (v.fireFuse <= 0) {
        v.fireFuse = 0;
        const depth = v.chainDepth || 0;
        const noCrime = !!v.chainNoCrime;
        v.chainDepth = 0;
        v.chainNoCrime = false;
        v.boomCount = (v.boomCount || 0) + 1;
        G.ejectBurningPlayer?.(v);
        G.explode?.(v.x, (v.y ?? 0) + 0.8, v.z, 7.5, 95, depth, noCrime);
      }
    }
    v.burnTimer += dt;
    if (v.mesh) {
      updateVehiclePose(v, dt, 0, 0);
      const ud = v.mesh.userData.vparts;
      if (ud && ud.lights) {
        ud.lights.material = lampOffMat;
        ud.lampState = 0;
      }
    }
    // 黑烟
    const c = Math.cos(v.angle), s = Math.sin(v.angle);
    if (rng() < 0.6) {
      emitSmoke(v.x + c * spec.len * 0.3, (v.y ?? 0) + 1.1, v.z + s * spec.len * 0.3, -v.vx, -v.vz, true);
    }
    // 烧完 5 秒：撤掉网格（数组的增删交给 despawnFarVehicles，避免打断调用方的遍历）
    if (v.burnTimer > 5 && !v.expired) {
      v.expired = true;
      scorchVehicle(v);
    }
    return;
  }

  /* ---------- 路边停放车：只同步网格，绝不跑物理 ---------- */
  // 停放车的 driver 恒为 null；一旦被玩家/AI 开走就摘掉标记，恢复常规物理。
  if (v.parked) {
    if (v.driver != null) {
      v.parked = false;
    } else {
      v.speed = 0; v.vx = 0; v.vz = 0;
      v.throttle = 0; v.brake = 0; v.steer = 0;
      // 被别车撞开（resolveVehicleCollisions 推了位置）时，网格跟上即可
      if (v.mesh) {
        updateVehiclePose(v, dt, 0, 0);
        tickVehicleLOD(v);
      }
      return;
    }
  }

  /* ---------- 控制 ---------- */
  v.boosting = false;
  if (v.driver === 'player') {
    readPlayerControls(v, ctx);
    v.boosting = v.type === 'moto' && !!v.boost && v.throttle > 0 && !v.handbrake;
  } else if (v.driver === 'ai') {
    // 远处的 AI 车降频更新（性能）
    const pl = ctx.player || G.player;
    if (pl && ctx.lod !== false) {
      const d = Math.hypot(v.x - pl.x, v.z - pl.z);
      /* 路口里（连接段 / 正在进弯）的车不降频：圆弧半径只有 2.5–3.5 m，
         0.1 s 一步的降频积分根本转不过来，实测被甩到 6 m 外。v.hot 由
         aiControl 每次更新时写好，最多旧 0.25 s。 */
      if (d > FAR_LOD && !v.hot) {
        v.lodAcc += dt;
        if (v.lodAcc < 0.25) return;
        /* 远处车攒够 0.25 s 才更新一次。但转向 / 转向速率是按 dt 积分的，
           0.25 s 一步会把车甩出车道（实测远处车会漂到 14 m 外），
           所以物理最多按 0.1 s 一步算，多出来的时间只用来推进状态机。 */
        dt = Math.min(v.lodAcc, 0.1);
        v.lodAcc = 0;
      }
    }
    aiControl(v, dt, ctx);
  }

  /* ---------- 预分解（用于转向增益） ---------- */
  const cos0 = Math.cos(v.angle), sin0 = Math.sin(v.angle);
  const fwd0 = v.vx * cos0 + v.vz * sin0;
  const lat0 = -v.vx * sin0 + v.vz * cos0;

  const maxSpeed = v.boosting ? spec.maxSpeed * 1.18 : spec.maxSpeed;
  const maxRev = maxSpeed * 0.3;
  const accel = (v.boosting ? spec.accel * 1.38 : spec.accel) / (0.6 + 0.4 * spec.mass);

  /* ---------- 转向：低速响应迅速，手刹漂移更犀利，反打漂移修角更顺手 ---------- */
  const sp = Math.abs(fwd0);
  const ratio = clamp(sp / maxSpeed, 0, 1);
  const counterSteer = v.driver === 'player' && sp > 4 && Math.abs(lat0) > 1.8 && (v.steer * lat0 > 0);
  const turnGain = lerp(1.0, 0.42, ratio) * (v.handbrake && sp > 2.2 ? 1.30 : 1.0) * (counterSteer ? 1.22 : 1.0);
  const pivot = clamp(sp / 1.5, 0, 1);        // 低速起步转向干脆不肉
  const dirSign = fwd0 < -0.15 ? -1 : 1;
  if (v.steerCur === undefined) v.steerCur = 0;
  const steerRate = counterSteer ? 18 : 12;
  v.steerCur = damp(v.steerCur, v.steer, steerRate, dt);
  const aOld = v.angle;
  const aNew = normAngle(aOld + v.steerCur * spec.turn * turnGain * pivot * dirSign * dt);

  /* ---------- 抓地：平滑侧滑限幅与渐进抓取恢复，取消硬突变 ---------- */
  v.gripRecover = v.handbrake ? 0 : Math.min(1, v.gripRecover + dt / GRIP_RECOVERY_TIME);
  let follow = lerp(0.14, 0.92, v.gripRecover);
  const dA = normAngle(aNew - aOld);
  const slip0 = Math.atan2(lat0, Math.abs(fwd0) + 0.001);
  const slipAfter = slip0 - dA * (1 - follow) * dirSign;
  // drift 越大越容易突破抓地（肌肉车甩尾、厢货稳）
  const overSlip = Math.abs(slipAfter) - 0.85 * spec.drift;
  if (overSlip > 0) follow = lerp(follow, 0.78, clamp(overSlip / 0.5, 0, 1));
  const th = dA * follow;
  const ct = Math.cos(th), st = Math.sin(th);
  const nvx = v.vx * ct - v.vz * st;
  const nvz = v.vx * st + v.vz * ct;
  v.vx = nvx; v.vz = nvz;
  v.angle = aNew;

  /* ---------- 用新车头重新分解 ---------- */
  const c2 = Math.cos(v.angle), s2 = Math.sin(v.angle);
  let fwd = v.vx * c2 + v.vz * s2;
  let lat = -v.vx * s2 + v.vz * c2;

  /* ---------- 油门 / 刹车 / 倒车 / 手刹 ---------- */
  const fwdBeforeLoad = fwd;
  if (v.throttle > 0 && !v.handbrake) {
    // 牵引力随速度平方衰减：低转有力，越高转越推不动（取代旧的 lowEndBoost 台阶）
    const pull = Math.max(0.15, 1 - 0.7 * (fwd / maxSpeed) ** 2);
    fwd += v.throttle * accel * pull * dt;
  } else if (v.throttle < 0) {
    if (fwd > 0.15) fwd = Math.max(0, fwd + v.throttle * spec.brake * dt);   // 轻点即停，倒车无迟滞
    else fwd += v.throttle * accel * 0.65 * dt;
  }
  if (v.handbrake && Math.abs(fwd) > 0.2) {
    const hb = (v.driver === 'player' ? 6.2 : 8.5) * dt;
    if (Math.abs(fwd) <= hb) fwd = 0;
    else fwd -= Math.sign(fwd) * hb;
  }
  if (v.brake > 0) {
    const b = v.brake * spec.brake * dt;
    if (Math.abs(fwd) <= b) fwd = 0;
    else fwd -= Math.sign(fwd) * b;
  }
  if (fwd > maxSpeed) fwd = maxSpeed;
  if (fwd < -maxRev) fwd = -maxRev;
  const vTop = Math.max(6, maxSpeed);
  const quad = Math.max(0.0004, (accel / vTop - ROLL_LINEAR) / vTop);
  fwd -= fwd * (ROLL_LINEAR + quad * Math.abs(fwd)) * dt;
  if (Math.abs(fwd) < 0.04 && v.throttle === 0) fwd = 0;
  const longitudinalAccel = (fwd - fwdBeforeLoad) / dt;

  /* ---------- 坡度阻力：纯地表高差（前轮减后轮），消除 v.y 阻尼滞后带来的平路虚阻力 ---------- */
  if (G.map && fwd !== 0) {
    const halfLen = spec.len * 0.5;
    const frontY = terrainHeightAt(v.x + c2 * halfLen, v.z + s2 * halfLen);
    const backY = terrainHeightAt(v.x - c2 * halfLen, v.z - s2 * halfLen);
    const gradeAhead = (frontY - backY) / Math.max(1, spec.len);
    if (gradeAhead !== 0) {
      const climbMul = (v.type === 'suv' || v.type === 'truck') ? 0.58 : 1.0;
      let dv = GRAVITY * gradeAhead * SLOPE_DRAG * climbMul * dt * Math.sign(fwd);
      if (Math.abs(dv) > Math.abs(fwd)) dv = Math.sign(dv) * Math.abs(fwd);
      fwd -= dv;
      if (fwd > maxSpeed) fwd = maxSpeed;
      else if (fwd < -maxRev) fwd = -maxRev;
    }
  }

  /* ---------- 横向抓地衰减：按车型 grip 缩放，手刹时只留 35%，雨天玩家驾驶略带湿滑感 ---------- */
  let grip = v.handbrake
    ? spec.grip * 0.35 / spec.drift          // 手刹：drift 大的车横滑得更狠
    : lerp(spec.grip * 1.6, spec.grip * 0.55, ratio);
  if (v.driver === 'player' && (G.roadWetness || 0) > 0.15) {
    grip *= 1 - 0.16 * clamp(G.roadWetness, 0, 1);
  }
  lat *= Math.exp(-grip * v.gripRecover * dt);

  /* ---------- 合成速度 ---------- */
  v.vx = fwd * c2 - lat * s2;
  v.vz = fwd * s2 + lat * c2;
  v.speed = fwd;
  v.reverse = fwd < -0.2;

  /* ---------- 位移与山城坡度控制 ---------- */
  const nx = v.x + v.vx * dt, nz = v.z + v.vz * dt;
  let offRoad = false;
  let steepBlocked = false;
  if (G.map) {
    const checkPts = [
      [nx, nz],
      [nx + c2 * spec.len * 0.42, nz + s2 * spec.len * 0.42],
      [nx - c2 * spec.len * 0.42, nz - s2 * spec.len * 0.42],
    ];
    for (const [px, pz] of checkPts) {
      const cell = worldToCell(px, pz);
      if (!isDrivable(cell.cx, cell.cy)) { offRoad = true; break; }
    }
    if (!offRoad) {
      // 坡度按「抬升 / 实际走的距离」算，而不是按格子高度差一刀切
      const run = Math.hypot(nx - v.x, nz - v.z);
      const slope = (surfaceHeightAt(nx, nz) - surfaceHeightAt(v.x, v.z)) / Math.max(0.2, run);
      if (slope > 0.8) steepBlocked = true;
    }
  }
  if (offRoad) {
    // 禁止驶入江水/出界：温和回退并扣少量耐久
    v.vx *= -0.25; v.vz *= -0.25;
    v.hp -= 6 * dt;
    if (v.hp <= 0) detonateVehicle(v);
  } else if (steepBlocked) {
    v.vx *= 0.3; v.vz *= 0.3;
  } else {
    v.x = nx; v.z = nz;
    /* 越野惩罚：离开柏油路（非路、非桥）就掉速掉耐久 */
    const dest = worldToCell(nx, nz);
    const onBridge = G.map?.cells?.[dest.cy * MAP_W + dest.cx] === CELL_BRIDGE;
    if (!isRoad(dest.cx, dest.cy) && !onBridge) {
      v.vx *= 0.985;
      v.vz *= 0.985;
      v.hp -= 0.4 * dt;
    }
  }

  /* ---------- 撞墙：小角度贴墙顺滑滑行，重撞才扣血与火花 ---------- */
  v.crashCd = Math.max(0, (v.crashCd || 0) - dt);
  {
    const hw = spec.len * 0.5, hd = spec.wid * 0.5;
    const list = G.colliders ? G.colliders.query(v.x, v.z, Math.hypot(hw, hd) + 0.8) : null;
    if (list) {
      for (let iter = 0; iter < 3; iter++) {
        let moved = false;
        for (const b of list) {
          if (v.y > b.h - 0.25) continue;
          const h = obbVsAABB(v.x, v.z, hw, hd, v.angle, b);
          if (!h) continue;
          v.x += h.nx * h.depth;
          v.z += h.nz * h.depth;
          moved = true;
          const vn = v.vx * h.nx + v.vz * h.nz;
          if (vn < 0) {
            const impact = -vn;
            const totSpd = Math.hypot(v.vx, v.vz) + 0.01;
            const sinA = impact / totSpd;
            const hardCrash = impact > 4.2 && sinA > 0.38;
            // 小角度擦墙只消掉法向分量，保留切向顺畅滑行；大角度重撞才触发反弹与车损
            const normalResponse = hardCrash ? 1.18 * vn : vn;
            v.vx -= normalResponse * h.nx;
            v.vz -= normalResponse * h.nz;
            if (hardCrash) {
              v.vx *= 0.84; v.vz *= 0.84;
              v.throttle = 0;
            }
            if (hardCrash && v.crashCd <= 0) {
              v.crashCd = 0.28;
              kickVehicleImpact(v, impact);
              if (v.driver === 'player') G.camShake = Math.max(G.camShake || 0, clamp(impact * 0.025, 0.08, 0.45));
              v.hp -= (CRASH_LINEAR * impact + CRASH_QUAD * impact * impact) * (0.7 + 0.3 * spec.mass);
              sfx('crash', { volume: clamp(impact / 12, 0.25, 1) });
              emitSparks(v.x - h.nx * hw * 0.5, (v.y ?? 0) + 0.85, v.z - h.nz * hw * 0.5, h.nx, h.nz, impact);
              if (v.hp <= 0) detonateVehicle(v);
            }
          }
        }
        if (!moved) break;
      }
    }
  }

  /* ---------- 重新分解（碰撞后） ---------- */
  const c3 = Math.cos(v.angle), s3 = Math.sin(v.angle);
  fwd = v.vx * c3 + v.vz * s3;
  lat = -v.vx * s3 + v.vz * c3;
  v.speed = fwd;
  v.reverse = fwd < -0.2;
  v.brakeLight = v.brake > 0 || (v.throttle < 0 && fwd > 0.4);

  /* ---------- 四轮四角贴地：车身随纵向坡度俯仰 + 横向侧倾 ----------
     采 surfaceHeightAt（沥青 +0.02 / 人行道 +0.10）而不是裸地形：
     轮子要压在真实路面上，压在裸地形上会陷进沥青 2 cm。 */
  if (G.map) {
    const halfL = spec.len * 0.42, halfW = spec.wid * 0.42;
    const rx3 = -s3, rz3 = c3;
    const hFL = surfaceHeightAt(v.x + c3 * halfL - rx3 * halfW, v.z + s3 * halfL - rz3 * halfW);
    const hFR = surfaceHeightAt(v.x + c3 * halfL + rx3 * halfW, v.z + s3 * halfL + rz3 * halfW);
    const hBL = surfaceHeightAt(v.x - c3 * halfL - rx3 * halfW, v.z - s3 * halfL - rz3 * halfW);
    const hBR = surfaceHeightAt(v.x - c3 * halfL + rx3 * halfW, v.z - s3 * halfL + rz3 * halfW);
    /* 车轮必须落地：车身原点就是接地高度（轮轴在下文 wR，轮胎外径随车型），
       所以 v.y 直接缓到四轮平均路面高度 —— 不减 0.04，也不加余量。
       残差夹 3 cm：斜坡上四轮平均与中心点本来就有几厘米差。 */
    /* restY 用**未夹取**的四角均值：车还要能爬上真正的坡 / 路缘坡道。
       倾角只用夹取后的高度 —— 车身应当跟随「路面」，不该被某个轮下的
       台阶细节（花坛、基座、桥唇、陡坎）整体掀起来：
       一侧轮压在 0.13 m 人行道上、另一侧在沥青上时，raw roll 只有约 4°，
       实测却会歪到 20–25°，说明某个角采到了比路缘高得多的东西。 */
    const restY = Math.max(surfaceHeightAt(v.x, v.z), (hFL + hFR + hBL + hBR) * 0.25);
    v.y = clamp(damp(v.y, restY, 14, dt), restY - 0.03, restY + 0.03);
    /* 拟合平面 → 剔除偏离平面超过 MAX_CORNER_STEP 的角 → 重拟合。
       注意不能「夹到四角均值 ±0.12」：真实 15% 的纵坡在 3.7 m 轴距上
       两端就差 0.55 m，每角偏离均值 ±0.28 m，那样会把整条坡道也压平
       （实测 15% 纵坡只剩 3.7°）。偏离**平面**才是台阶细节的特征：
       真正的坡四角本来就在一个平面上，残差≈0；某个轮压在花坛/桥唇/
       陡坎上时，那个角的残差会是半米级。 */
    const plane = (a, b, c, d) => {
      const mean = (a + b + c + d) * 0.25;
      const dLong = ((a + b) - (c + d)) * 0.25 / halfL;   // 每米纵向梯度
      const dLat = ((b + d) - (a + c)) * 0.25 / halfW;    // 每米横向梯度
      return { mean, dLong, dLat };
    };
    let pf = plane(hFL, hFR, hBL, hBR);
    const predFL = pf.mean + pf.dLong * halfL - pf.dLat * halfW;
    const predFR = pf.mean + pf.dLong * halfL + pf.dLat * halfW;
    const predBL = pf.mean - pf.dLong * halfL - pf.dLat * halfW;
    const predBR = pf.mean - pf.dLong * halfL + pf.dLat * halfW;
    let cFL = hFL, cFR = hFR, cBL = hBL, cBR = hBR;
    const off = (h, p) => h - p;
    const bad = (h, p) => Math.abs(off(h, p)) > MAX_CORNER_STEP;
    if (bad(hFL, predFL) || bad(hFR, predFR) || bad(hBL, predBL) || bad(hBR, predBR)) {
      cFL = clamp(hFL, predFL - MAX_CORNER_STEP, predFL + MAX_CORNER_STEP);
      cFR = clamp(hFR, predFR - MAX_CORNER_STEP, predFR + MAX_CORNER_STEP);
      cBL = clamp(hBL, predBL - MAX_CORNER_STEP, predBL + MAX_CORNER_STEP);
      cBR = clamp(hBR, predBR - MAX_CORNER_STEP, predBR + MAX_CORNER_STEP);
      pf = plane(cFL, cFR, cBL, cBR);
    }
    const frontH = pf.mean + pf.dLong * halfL, rearH = pf.mean - pf.dLong * halfL;
    const leftH = (cFL + cBL) * 0.5, rightH = (cFR + cBR) * 0.5;
    /* 终值再夹一道：坡地上的极限倾角。重庆最陡的街约 15%（8.5°），
       俯仰留到 0.16 rad（9.2°）让陡坡读得出来；侧倾 0.12 rad（6.9°）
       —— 横坡不会有 15%，超过这个量只可能是轮下的台阶细节。 */
    const rawPitch = Math.atan2(pf.dLong * 2 * halfL, 2 * halfL);
    const rawRoll = -Math.atan2(pf.dLat * 2 * halfW, 2 * halfW);
    v.pitch = clamp(damp(v.pitch, rawPitch, 10, dt), -MAX_PITCH, MAX_PITCH);
    v.terrainRoll = clamp(damp(v.terrainRoll || 0, rawRoll, 10, dt), -MAX_ROLL, MAX_ROLL);
    void frontH; void rearH;
  }

  /* ---------- 三段车损视觉与起火倒计时（<60% 水汽 / <35% 黑烟 / <18% 起火 3.5 秒爆炸） ---------- */
  const maxHp = Math.max(1, v.maxHp || 100);
  const hpFrac = v.hp / maxHp;
  if (!v.destroyed && hpFrac < 0.60) {
    const hx = v.x + c3 * spec.len * 0.36;
    const hz = v.z + s3 * spec.len * 0.36;
    const hy = (v.y ?? 0) + 1.0;
    if (hpFrac < 0.18) {
      /* createVehicle 把 fireFuse 初始化为 0，不是 undefined：
         用 `=== undefined` 判定时新车没有 3.5 秒引信，第一次跌破 18% 就
         在同一帧 detonate（玩家看不到「引擎着火」的逃生窗口）。 */
      if (!(v.fireFuse > 0)) v.fireFuse = 3.5;
      v.fireFuse -= dt;
      if (v.driver === 'player' && !v.fireWarned) {
        v.fireWarned = true;
        G.showToast?.('引擎着火！', '车辆即将爆炸 — 按 F 弃车！');
      }
      if (rng() < 0.72) emitSmoke(hx, hy, hz, -v.vx * 0.25, -v.vz * 0.25, true);
      if (rng() < 0.55) emitSparks(hx, hy - 0.15, hz, (rng() - 0.5) * 0.4, (rng() - 0.5) * 0.4, 3);
      if (v.fireFuse <= 0) detonateVehicle(v);
    } else if (hpFrac < 0.35) {
      if (rng() < 0.35) emitSmoke(hx, hy, hz, -v.vx * 0.2, -v.vz * 0.2, true);
    } else {
      if (rng() < 0.22) emitSmoke(hx, hy, hz, -v.vx * 0.15, -v.vz * 0.15, false);
    }
  }

  updateVehicleVisual(v, dt, lat, longitudinalAccel);
  /* 引擎声由 main.js 渲染侧独占驱动（GTA 式按档位算转速）：本模块不再自动
     setEngine —— 两处每帧各写一次会让引擎音互相拉扯。audioApi() 仍保留给
     显式调用方 / 测试使用。 */
}

function kickVehicleImpact(v, speed) {
  v.impactShake = Math.min(0.12, speed * 0.007);
  v.impactTime = IMPACT_SHAKE_TIME;
}

function updateVehiclePose(v, dt, lat, longitudinalAccel) {
  /* 渲染插值：记下这一步开始前的位姿，网格位置用 prev→cur 按 G.renderAlpha 插值。
     物理/查询始终读 v.x / v.z / v.angle 的当前值。 */
  const prevX = v.renderX ?? v.x;
  const prevZ = v.renderZ ?? v.z;
  const prevAngle = v.renderAngle ?? v.angle;
  v.renderX = v.x;
  v.renderZ = v.z;
  v.renderAngle = v.angle;
  const alpha = G.renderAlpha ?? 1;
  const rx = prevX + (v.x - prevX) * alpha;
  const rz = prevZ + (v.z - prevZ) * alpha;
  const rAngle = prevAngle + angleDiff(v.angle, prevAngle) * alpha;

  /* 侧倾 / 俯仰都从实际加速度推：横向加速度把车身压向弯外（负号 = 外倾），
     纵向加速度让车头在加速时抬起、刹车时下沉。 */
  const latAccel = lat * Math.abs(v.speed);
  v.loadPitch = clamp(longitudinalAccel * 0.008, -0.05, 0.05);
  if (v.type === 'moto') {
    const lean = clamp(-lat / 7.5 - (v.steerCur || 0) * 0.28, -0.44, 0.44);
    v.bodyRoll = damp(v.bodyRoll, lean, 9, dt);
  } else {
    v.bodyRoll = damp(v.bodyRoll, clamp(-latAccel * 0.012, -0.09, 0.09), 7, dt);
  }
  /* 侧翻自救：车身悬在离地 1.2 m 以上超过 1.2 s（掉出路面 / 卡在坡边 /
     被撞翻）→ 3 s 内把车放回地面并翻正，期间车已停稳，下车不再算跳车摔伤。 */
  if (!v.destroyed && v.rightTimer > 0) {
    v.rightTimer = Math.max(0, v.rightTimer - dt);
    const k = 1 - v.rightTimer / 3;                 // 0 → 1
    /* 高度由物理侧的四轮贴地负责（那边按 14/s 缓降），姿态在这里翻正：
       混着改 v.y 会让贴地残差超过 3 cm。 */
    v.pitch *= 1 - k;
    v.terrainRoll *= 1 - k;
    v.bodyRoll *= 1 - k;
    v.loadPitch *= 1 - k;
    v.speed = 0; v.vx = 0; v.vz = 0;
  } else if (!v.destroyed && G.map && v.y - surfaceHeightAt(v.x, v.z) > 1.2) {
    v.upsideTimer = (v.upsideTimer || 0) + dt;
    if (v.upsideTimer > 1.2) { v.upsideTimer = 0; v.rightTimer = 3; }
  } else {
    v.upsideTimer = 0;
  }

  let shake = 0;
  if (v.impactTime > 0) {
    v.impactTime = Math.max(0, v.impactTime - dt);
    const fade = v.impactTime / IMPACT_SHAKE_TIME;
    const age = IMPACT_SHAKE_TIME - v.impactTime;
    shake = Math.sin(age * TAU * 8) * fade * fade * v.impactShake;
  }
  const roadJitter = Math.abs(v.speed) > 1.5
    ? Math.sin((G.time || 0) * 24 + v.x * 0.7) * Math.min(0.014, Math.abs(v.speed) * 0.0005)
    : 0;
  v.mesh.position.set(rx, v.y + shake + roadJitter, rz);
  v.mesh.rotation.order = 'YZX';
  v.mesh.rotation.y = -rAngle;
  v.mesh.rotation.z = v.pitch + v.loadPitch;
  v.mesh.rotation.x = (v.bodyRoll || 0) + (v.terrainRoll || 0);
}

/* 车轮实例矩阵的复用缓冲（避免每帧分配） */
const _wheelM = new THREE.Matrix4();
const _wheelQ = new THREE.Quaternion();
const _wheelE = new THREE.Euler(0, 0, 0, 'YZX');
const _wheelP = new THREE.Vector3();
const _wheelS = new THREE.Vector3(1, 1, 1);

/* ---------- 视觉：车轮正转、转向、刹车灯、警灯/雷达、排气管回火、刹车印 ---------- */
function updateVehicleVisual(v, dt, lat, longitudinalAccel) {
  if (!v.mesh) return;
  updateVehiclePose(v, dt, lat, longitudinalAccel);
  const ud = v.mesh.userData.vparts;
  if (!ud) return;

  // 修复车轮旋转方向：沿 +X 前进需负向绕 Z 轴转动 (-roll)
  const wR = ud.wheelR ?? WHEEL_R;
  const steerAngle = (v.steerCur ?? v.steer) * 0.5;
  v.steerAngle = steerAngle;
  // 车轮：4 个实例共 1 次绘制；只有近/中距离可见时才推进矩阵
  const wheels = ud.wheels;
  if (wheels && wheels.visible) {
    v.wheelRoll = (v.wheelRoll || 0) - (v.speed / wR) * dt;
    const slots = ud.wheelSlots;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      _wheelE.set(0, slot.front ? -steerAngle : 0, v.wheelRoll);
      _wheelQ.setFromEuler(_wheelE);
      _wheelP.set(slot.x, slot.y, slot.z);
      _wheelS.set(1, 1, slot.mirror || 1);
      _wheelM.compose(_wheelP, _wheelQ, _wheelS);
      wheels.setMatrixAt(i, _wheelM);
    }
    wheels.instanceMatrix.needsUpdate = true;
  }

  // 车灯：单块网格，刹车/熄灭切换共享材质（不增加绘制次数）
  if (ud.lights) {
    const lampState = v.brakeLight ? 2 : (v.headlights ? 1 : 0);
    if (ud.lampState !== lampState) {
      ud.lampState = lampState;
      ud.lights.material = lampState === 2 ? lampBrakeMat : lampState === 1 ? lampMat : lampOffMat;
    }
  }

  // 距离 LOD：0.25 s 一次（与 AI 物理降频同一节拍）
  tickVehicleLOD(v);

  // 警灯 / 急救灯闪烁
  if (ud.siren) {
    const active = v.sirenOn || (v.type === 'ambulance' && v.driver != null);
    const phase = Math.floor(G.time * 4.5) % 2;
    ud.siren[0].emissiveIntensity = active && phase === 0 ? 3.2 : 0;
    ud.siren[1].emissiveIntensity = active && phase === 1 ? 3.2 : 0;
  }

  // 第 4 单监控车顶雷达旋转
  if (ud.radarDish) {
    ud.radarDish.rotation.y += dt * 2.8;
  }

  // 跑车/肌肉车/重机高速加速尾气回火 + 重机 Shift 压弯冲刺青焰
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  if (v.driver === 'player' && v.boosting && v.type === 'moto') {
    ensurePools();
    for (let k = 0; k < 2; k++) {
      sparkPool.emit(
        v.x - c * (v.len * 0.46), (v.y ?? 0) + 0.48, v.z - s * (v.len * 0.46),
        -c * (7 + rng() * 4) + (rng() - 0.5) * 0.8,
        0.5 + rng() * 0.7,
        -s * (7 + rng() * 4) + (rng() - 0.5) * 0.8,
        0.10 + rng() * 0.08,
        0.24, 0.88, 1.0, 0.95,
      );
    }
  } else if (v.driver === 'player' && v.throttle > 0.8 && Math.abs(v.speed) > v.spec.maxSpeed * 0.68 &&
      (v.type === 'sports' || v.type === 'muscle' || v.type === 'moto') && rng() < 0.16) {
    emitSparks(v.x - c * v.len * 0.52, (v.y ?? 0) + 0.36, v.z - s * v.len * 0.52, -c, -s, 2);
  }

  // 湿滑路面高速飞溅水雾
  const wet = G.roadWetness || 0;
  if (wet > 0.25 && Math.abs(v.speed) > 7.5 && rng() < 0.45) {
    ensurePools();
    const rxW = -s, rzW = c;
    const wxW = v.len * 0.32, wzW = v.type === 'moto' ? 0 : v.wid * 0.42;
    const sidesW = wzW > 0.05 ? [-1, 1] : [0];
    for (const sz of sidesW) {
      smokePool.emit(
        v.x - c * wxW + rxW * sz * wzW,
        (v.y ?? 0) + 0.18,
        v.z - s * wxW + rzW * sz * wzW,
        -v.vx * 0.25 + (rng() - 0.5) * 0.8,
        0.45 + rng() * 0.55,
        -v.vz * 0.25 + (rng() - 0.5) * 0.8,
        0.28 + rng() * 0.22,
        0.68, 0.76, 0.86, 0.20 * wet,
      );
    }
  }

  // 漂移胎烟 + 尖叫声 + 路面刹车印环形缓冲
  const skidding = (v.handbrake && Math.abs(lat) > 1.0 && Math.abs(v.speed) > 2.2) ||
    (Math.abs(v.speed) > 9.0 && v.brake > 0.5) ||
    (Math.abs(lat) > 3.2 && Math.abs(v.speed) > 4.0);
  const rx = -s, rz = c;
  const wx = v.len * 0.32, wz = v.type === 'moto' ? 0 : v.wid * 0.45;
  const ltx = v.x - c * wx - rx * wz, ltz = v.z - s * wx - rz * wz;
  const rtx = v.x - c * wx + rx * wz, rtz = v.z - s * wx + rz * wz;
  if (skidding) {
    if (v._prevTire && Math.hypot(ltx - v._prevTire[0], ltz - v._prevTire[1]) >= 0.32) {
      const groundY = v.y ?? terrainHeightAt(v.x, v.z);
      addSkidMark(v._prevTire[0], v._prevTire[1], ltx, ltz, groundY);
      if (wz > 0.05) addSkidMark(v._prevTire[2], v._prevTire[3], rtx, rtz, groundY);
      v._prevTire = [ltx, ltz, rtx, rtz];
    } else if (!v._prevTire) {
      v._prevTire = [ltx, ltz, rtx, rtz];
    }
  } else {
    v._prevTire = null;
  }

  if (v.handbrake && Math.abs(lat) > 1.4 && Math.abs(v.speed) > 2) {
    if (v.driver === 'player' && Math.abs(v.speed) > 4.5 && G.time - (v.skidSfxAt || -9) > 0.52) {
      v.skidSfxAt = G.time;
      sfx('skid', { volume: clamp(Math.abs(lat) / 8, 0.35, 0.85) });
    }
    const sides = wz > 0.05 ? [1, -1] : [0];
    for (const sz of sides) {
      emitSmoke(
        v.x - c * wx + rx * sz * wz,
        (v.y ?? 0) + 0.25,
        v.z - s * wx + rz * sz * wz,
        -v.vx * 0.2, -v.vz * 0.2, false
      );
    }
  }
}

/* ============================================================
   交通 AI
/** 前方最近车辆间距（用于避让） */
function forwardGap(v) {
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  let gap = 60;
  for (const o of G.vehicles) {
    if (o === v || o.destroyed) continue;
    if (o.parked) continue;                     // 路边停放车不在车道上，不当障碍
    /* 立交 / 桥下：同一水平位置但不在同一层，不算前车。
       山城桥多，少了这一条，桥下车会为桥上（或反过来）的车排队刹车。 */
    if (Math.abs((o.y ?? 0) - (v.y ?? 0)) > 2.2) continue;
    const dx = o.x - v.x, dz = o.z - v.z;
    const d = Math.hypot(dx, dz);
    if (d > 26 || d < 0.05) continue;
    const dot = (dx * c + dz * s) / d;
    if (dot < 0.5) continue;                    // 不在正前方
    const lateral = Math.abs(-dx * s + dz * c);
    if (lateral > 3.4) continue;                // 不同车道
    /* 横穿 / 对向的车不当「前车」：它们在路口里挡住去路是暂时的，
       按前车减速会让两个方向的队列互相刹死（实测会在路口永久锁死）。
       只有同向行驶（车头夹角 < 60°）的才算前车。 */
    const ocos = Math.cos(o.angle), osin = Math.sin(o.angle);
    if (ocos * c + osin * s < 0.5) continue;
    const g = d - (v.len + o.len) * 0.5;
    if (g < gap) gap = g;
  }
  return gap;
}

/* ---------------- 路口「不堵箱」 ---------------- */

/**
 * 出口车道头段是不是已经堵住了（含路障车 / 停摆残骸）。
 * 判据：把出口车道起点 40 m 内的车投到这条车道上，只要有一辆落在
 * t <= (v.len + 6) / length（也就是「我开进去就会顶到它」的位置）且
 * |speed| < 2，或者它本身是路障 / 停放残骸，就算堵住。
 * 零分配：只读 G.vehicles，不建数组。
 */
function exitOccupied(v, exitLane, reachT) {
  const L = exitLane;
  const dx = L.bx - L.ax, dz = L.bz - L.az;
  const l2 = dx * dx + dz * dz || 1;
  const len = L.length || 1;
  for (const o of G.vehicles) {
    if (o === v || o.destroyed) continue;
    /* 别的楼层的车不挡我的出口（桥 / 高架上下重叠时否则会误判堵死） */
    if (Math.abs((o.y ?? 0) - (v.y ?? 0)) > 2.2) continue;
    /* 只在出口车道起始段附近找：先把整条车道包进一个 40 m 的粗筛 */
    const ddx = o.x - L.ax, ddz = o.z - L.az;
    if (ddx * ddx + ddz * ddz > 1600) continue;
    let t = (ddx * dx + ddz * dz) / l2;
    if (t > reachT) continue;
    /* 横向：不在自己这条车道上的车不算（对向 / 横穿的车不挡我的出口） */
    const off = Math.abs(-ddx * dz + ddz * dx) / Math.sqrt(l2);
    if (off > 3.4) continue;
    if (o.roadblock || o.parked) return true;       // 路障 / 停放残骸
    /* 正在等出口的车不算「堵死」：否则「A 等 B、B 等 C」会级联成整个路网锁死
       （实测：15 辆车被扣住、最长 58 s、均速 7.9 → 5.2）。 */
    if (o.boxBlocked) continue;
    if (Math.abs(o.speed ?? 0) < 0.8) return true;
  }
  void len;
  return false;
}

/* ---------------- 车道跟随 ---------------- */

/** 车在这条车道上的投影参数（0=入口，1=出口，按弧长归一化）；越界视为已过完 */
function laneParam(lane, x, z) {
  return G.roadnet.laneProject(lane, x, z).t;
}

/**
 * 给 AI 车重新选一条「起步车道」。
 * 车可能停在路口里、也可能刚生成，所以取最近车道并允许中途接入。
 */
/**
 * 重新把车接到车道上。
 * excludeSelf=true 时禁止投回当前车道：车已经开过车道尽头（或被挤出去）
 * 时，最近的车道往往就是那条已经开完的来路，投回去会「走完 → 重投 → 还是
 * 它」无限循环，队列在路口原地堵死。
 */
function adoptLane(v, net, excludeSelf = false) {
  let hit = net.laneFor(v.x, v.z, v.angle, excludeSelf && v.lane ? v.lane.id : null, true);
  /* 别把车接到死胡同车道（spur）上：那种车道尽头只能掉头，掉头弧半径 2.5 m，
     车身长度就把它顶出 2 m 多。只有在周围真没有别的车道时才退而求其次。 */
  if (hit.lane && hit.lane.spur) {
    const alt = net.laneFor(v.x, v.z, v.angle, hit.lane.id, true);
    if (alt.lane && !alt.lane.spur && alt.dist < 12) hit = alt;
  }
  /* 压进碰撞盒里的车道也躲开：车开上去只会被墙顶出来（离车道 6~12 m）。 */
  if (hit.lane && laneBlocked(hit.lane)) {
    const alt = net.laneFor(v.x, v.z, v.angle, hit.lane.id, true);
    if (alt.lane && !alt.lane.spur && !laneBlocked(alt.lane) && alt.dist < 12) hit = alt;
  }
  if (!hit.lane) { v.lane = null; v.trip = null; return false; }
  v.lane = hit.lane;
  v.laneT = hit.t;
  v.trip = null;
  planTrip(v, net);
  return true;
}

/**
 * 从某条车道挑下一步的去向。
 * allowFallback=false：只走「正常交通」的出口（不进退死胡同、不走掉头弧）；
 * allowFallback=true：没得选时退而求其次 —— 掉头弧 / 死胡同车道都可以，
 * 因为「停在路上不动」比「慢慢掉个头」更糟（实测车会在路段尽头漂出去）。
 */
/**
 * 这条车道的中心线是否钻进了建筑 / 道具的碰撞盒里（缓存结果，每条车道只测一次）。
 *
 * 历史：城市生成器曾在路面上落下三种实体 —— 工业厂房（2×2 格）、校园板楼
 * （2×1 格）和临水岸堤。车开上去会被 resolveVehicleWalls 顶出来，于是
 * 「离车道 6~12 m」，而那不是 AI 没跟住线，是路本身画到楼里去了。
 * 生成器修好之后（js/city.js：厂房/板楼只在四/两格都空闲时跨格，岸堤不立在
 * 道路格上），这类车道从 38 条降到 **2 条**。
 *
 * 剩下 2 条是南山顶「八号闸门控制室」这个地标：两个 6.2 m 的闸墩按设计立在
 * ±12 m 处，正好跨在路中线上（车从钢闸梁下面穿过，闸墩本身挡路）。这是地标
 * 摆放与道路冲突，属于另一处生成逻辑，不在交通 AI 的处理范围里 —— 交通车
 * 不生成、不规划、也不重投到这几条车道上。
 */
function laneBlocked(lane) {
  if (lane._blk !== undefined) return lane._blk;
  lane._blk = false;
  if (!G.colliders || lane.isLink) return lane._blk;
  const n = Math.max(2, Math.ceil(lane.length / 4));
  const pts = lane.pts;
  const cum = lane.cum;
  for (let i = 0; i <= n; i++) {
    let x, z;
    if (pts && cum) {
      const s = (i / n) * lane.length;
      let k = 1;
      while (k < cum.length - 1 && cum[k] < s) k++;
      const segLen = cum[k] - cum[k - 1] || 1;
      const t = clamp((s - cum[k - 1]) / segLen, 0, 1);
      const o = (k - 1) * 2;
      x = pts[o] + (pts[o + 2] - pts[o]) * t;
      z = pts[o + 1] + (pts[o + 3] - pts[o + 1]) * t;
    } else {
      x = lane.ax + (lane.bx - lane.ax) * (i / n);
      z = lane.az + (lane.bz - lane.az) * (i / n);
    }
    for (const b of G.colliders.query(x, z, 0.3)) {
      if (x > b.x - b.hw && x < b.x + b.hw && z > b.z - b.hd && z < b.z + b.hd) {
        lane._blk = true;
        return lane._blk;
      }
    }
  }
  return lane._blk;
}

function nextLaneOptions(net, cur, allowFallback) {
  const out = [];
  for (const o of net.laneNext[cur.id] || []) {
    const target = o.isLink ? o.next : o;
    if (!target || target.isLink) continue;
    if (!allowFallback && (o.noTraffic || target.spur)) continue;
    if (target.spur || laneBlocked(target)) continue;   // 死胡同 / 压进楼里的路：交通车不去
    out.push({ lane: target, straight: Math.cos(angleDiff(target.angle, cur.angle)) });
  }
  return out;
}

/**
 * 规划下一段行程：从当前车道的出口出发，随机走 3–6 段。
 * 结果存进 v.trip = { route: [lane...], idx }。
 * **只要能开出去就一定有行程**：`trip === null` 只允许出现在「连一条出口
 * 车道都找不到」的极端情形，调用方必须当帧重投，不能就这么滑过路口。
 */
function planTrip(v, net) {
  const from = v.lane;
  if (!from) { v.trip = null; return; }
  const endDeg = (net.nodes[from.to] || {}).deg || 0;
  if (endDeg <= 1) {
    /* 已经开进死胡同（生成在这条路上 / 被撞进来）：只能掉头出去。
       掉头走的是 roadnet 给的那条掉头连接段（半径 2.5 m 的半圆），
       而且必须龟速 —— 这是唯一允许走掉头弧的情形。 */
    const uLink = (net.laneNext[from.id] || []).find((l) => l.isLink && l.uTurn);
    const uLane = uLink ? uLink.next
      : net.lanes.find((l) => l.seg === from.seg && l.dir !== from.dir);
    v.trip = uLane ? { route: [uLane], idx: 0 } : null;
    return;
  }
  const want = 3 + Math.floor(rng() * 4);       // 3..6 段
  const route = [];
  let cur = from;
  for (let k = 0; k < want; k++) {
    const options = nextLaneOptions(net, cur, false);
    if (!options.length) break;
    // 偏好直行（cos 越大越可能），再加一点随机
    let best = null, bestScore = -Infinity;
    for (const o of options) {
      const score = o.straight * 1.6 + rng() * 1.1;
      if (score > bestScore) { bestScore = score; best = o.lane; }
    }
    if (!best) break;
    route.push(best);
    cur = best;
  }
  /* 一段都排不出来（例如整条路口都只通向死胡同）：退到「随便能开出去的那条」。
     单段行程是合法的 —— 最后一步允许是掉头，总比原地滑出车道强。 */
  if (!route.length) {
    const any = nextLaneOptions(net, from, true);
    let best = null, bestScore = -Infinity;
    for (const o of any) {
      const score = o.straight * 1.6 + rng() * 1.1;
      if (score > bestScore) { bestScore = score; best = o.lane; }
    }
    if (best) route.push(best);
    else {
      const uLane = net.lanes.find((l) => l.seg === from.seg && l.dir !== from.dir);
      if (uLane) route.push(uLane);
    }
  }
  v.trip = route.length ? { route, idx: 0 } : null;
}

/**
 * 推进行程：当前车道走完后换下一条；行程空了就重新规划。
 * 返回当前应当在的车道（可能与 v.lane 相同）。
 */
function advanceTrip(v, net) {
  if (!v.lane) return adoptLane(v, net) ? v.lane : null;
  const proj = net.laneProject(v.lane, v.x, v.z);
  const p = proj.t;
  const off = Math.abs(proj.off);
  /* 死胡同车道的尽头只有一条掉头弧：车会顶着弯道口排队，永远吃不满到 98%
     （实测卡在 p≈0.87、还开始倒车）。这类车道在 80% 就交棒，把最后 20%
     留给掉头弧本身 —— 早点进弧，车才不会在尽头反复起步/倒车。 */
  const endAt = v.lane.spur ? 0.8 : 0.98;
  /* 走到车道终点前 2%（30 m 车道上是 0.6 m；远处 AI 车按 0.25 s 降频更新，
     一步能走好几米，必须提前换段，否则会冲过出口再回来找路），
     或（被撞 / 堵车推到）退到起点之前 —— 两种情况都说明车已经不在自己的
     车道上，必须重新接管，否则它会一直照着一条过期的中线开车。 */
  if (p < -0.02 || p > endAt) {
    /* 让车真的开到车道尽头才换：降频的远处车一步能跨好几米，
       光看投影参数会提前把车「传送」到下一段上，误差会一段段累积。
       （只在「冲过出口」时这样卡；被撞到起点之前要允许它重投。） */
    if (p > 0.98 && p <= 1.1 && distToPoint(v.x, v.z, v.lane.bx, v.lane.bz) > 2.0) return v.lane;
    /* 死胡同车道的唯一出路就是尽头那条掉头弧：这里不设「必须开到端点 2.5 m
       内」的护栏 —— 那个护栏是防「连接段↔出口车道」空转的，而掉头弧的起点
       就是本条车道的终点，车本来就该沿这条车道一直开到那里。设了护栏车会
       在 p≈0.88 反复起步/倒车（实测 40 s 都出不去）。 */
    if (v.lane.spur) {
      const uLink = (net.laneNext[v.lane.id] || []).find((l) => l.isLink && l.uTurn);
      if (uLink) { v.lane = uLink; v.trip = { route: [uLink.next], idx: 0 }; return uLink; }
    }
    if (v.lane.isLink && v.lane.next) {
      /* 连接段的末点就是出口车道的起点，走完就接上。 */
      const nxt = v.lane.next;
      if (v.trip && v.trip.idx < v.trip.route.length && v.trip.route[v.trip.idx] === nxt) v.trip.idx++;
      v.lane = nxt;
      return nxt;
    }
    if (!v.trip || v.trip.idx >= v.trip.route.length) planTrip(v, net);
    const nextLane = v.trip && v.trip.idx < v.trip.route.length ? v.trip.route[v.trip.idx] : null;
    if (nextLane) {
      /* 过路口要走连接段，不能从「A 车道的终点」直接跳到「B 车道的起点」：
         连接段两端与两条车道中线相切，是车在路口里真正该走的那条弧。 */
      const link = (net.laneNext[v.lane.id] || []).find((l) => l.isLink && l.next === nextLane);
      if (link && distToPoint(v.x, v.z, link.ax, link.az) < 2.5) {
        /* 连接段的起点就是本条车道的终点。只允许在真的开到那里时接管：
           卡不住就会在「连接段 → 出口车道 → 连接段」之间空转，
           一步不挪却把投影参数累加出几十米（实测 off 到 -35 m）。 */
        v.trip.route[v.trip.idx] = link.next;
        v.lane = link;
        return link;
      }
      /* 直行：两条车道首尾重合，横向偏差应当接近 0。偏了说明车还没走到
         该换的位置（或者根本没对齐），先在本车道继续开，下一次再试。 */
      const tp = laneParam(nextLane, v.x, v.z);
      if (tp >= -0.05 && tp <= 1.05 && off <= 1.0
        && distToPoint(v.x, v.z, nextLane.ax, nextLane.az) < 2.5) {
        v.trip.idx++;
        v.lane = nextLane;
        return nextLane;
      }
    }
    /* 换不过去也不要把车横着挪到邻居车道上：只要还在本车道附近，
       就继续沿它开到出口，下一次再换。真走丢了（>3.5 m）才重投。 */
    if (p <= 1.15 && off <= 3.5 && nextLane) return v.lane;
    /* 没有下一条（行程吃光了）就当场重投：宁可慢一秒，也不能照着一条
       已经开完的中线继续滑（这是「路段尽头漂出车道」的直接来源）。 */
    return adoptLane(v, net, true) ? v.lane : null;
  }
  /* 偏离车道中线太远（被挤出去 / 卡在路口）：只有「确实有更近的车道」才重投。
     无条件按位置重投会把车甩到更远的车道上去（实测来回跳、越开越偏），
     所以要求新车道至少近 1 m。 */
  if (off > 3.5) {
    const near = net.laneFor(v.x, v.z, v.angle, null, true);
    if (near.lane && near.lane !== v.lane && near.dist < off - 1) {
      return adoptLane(v, net, true) ? v.lane : null;
    }
  }
  return v.lane;
}

/** 两点距离（避免每帧分配） */
function distToPoint(x, z, px, pz) {
  return Math.hypot(x - px, z - pz);
}

/** 车到所在车道中线的垂直距离（米） */
function offOfLane(v) {
  if (!v.lane) return 0;
  return G.roadnet.laneProject(v.lane, v.x, v.z).off;
}

/* 前视点复用的结果（零分配） */
const _aim = { x: 0, z: 0 };
/**
 * 车道上「沿线 s 米」处的点。直车道直接插值；连接段沿折线走。
 * 结果写进 _aim —— 调用方当下用掉，不要跨调用保存。
 */
function lanePointAt(lane, s) {
  const pts = lane.pts;
  if (!pts) {
    const dx = lane.bx - lane.ax, dz = lane.bz - lane.az;
    const t = s / (Math.hypot(dx, dz) || 1);
    _aim.x = lane.ax + dx * t;
    _aim.z = lane.az + dz * t;
    return _aim;
  }
  const cum = lane.cum;
  let i = 1;
  while (i < cum.length - 1 && cum[i] < s) i++;
  const segLen = cum[i] - cum[i - 1] || 1;
  const t = clamp((s - cum[i - 1]) / segLen, 0, 1);
  const k = (i - 1) * 2;
  _aim.x = pts[k] + (pts[k + 2] - pts[k]) * t;
  _aim.z = pts[k + 1] + (pts[k + 3] - pts[k + 1]) * t;
  return _aim;
}

/**
 * 前视点：沿「当前车道 → 路口连接段 → 出口车道」的折线走 look 米。
 * a 是当前车道走完后的那一节（连接段，或直行时的下一条车道），b 是 a 之后
 * 的那一节。结果写进 _aim —— 调用方当下用掉。
 */
function aimAhead(cur, along, look, a, b) {
  let s = along + look;
  if (s <= cur.length) { lanePointAt(cur, s); return _aim; }
  s -= cur.length;
  if (a) {
    if (s <= a.length) { lanePointAt(a, s); return _aim; }
    s -= a.length;
  }
  if (b) { lanePointAt(b, Math.min(s, b.length)); return _aim; }
  const last = a || cur;
  _aim.x = last.bx; _aim.z = last.bz;
  return _aim;
}

/**
 * 圆弧连接段能稳住的速度：v ≤ R × ω_max。
 * ω_max 取 spec.turn 的 55%（不是 75%）：物理侧的转向是 damp 到目标值的，
 * 留 25% 余量时车会切进弯内 2 m 以上（实测救护车出弯时 off=2.25 m）。
 * 掉头半径只有 2.5 m，再压到 3.0 m/s —— 断头路掉头本来就该是龟速。
 */
function arcSpeed(spec, r, uTurn) {
  const v = r * spec.turn * 0.55;
  return uTurn ? Math.min(v, 3.0) : Math.max(2.4, v);
}

/**
 * 车道出口在车前方多远（米）。
 * laneParam 是「沿线已走的距离 / 车道长度」的归一化值；车已经越过出口时
 * 它是 > 1，这里必须夹到 0 —— 否则「前方剩余」会算成负数，
 * 红灯距离变成 0，车会在每个路口前无限点刹（实测把整条路堵死）。
 */
function distToLaneEnd(v) {
  if (!v.lane) return Infinity;
  const p = laneParam(v.lane, v.x, v.z);
  return Math.max(0, 1 - (p < 0 ? 0 : p > 1 ? 1 : p)) * v.lane.length;
}

/** AI 驾驶控制 */
function aiControl(v, dt, ctx) {
  const net = G.roadnet;

  /* 警车追捕：玩家脱离视线一段时间后失去目标，转为巡游 */
  if (v.isPolice && G.wanted > 0) {
    const p = ctx.player || G.player;
    const lost = (G.escapeProgress || 0) > 1.6;
    if (p && !lost) {
      chaseControl(v, p);
      v.sirenOn = true;
      G.policeChasing = true;
      return;
    }
    v.sirenOn = false;
  }
  v.sirenOn = false;

  if (!net || !net.lanes || !net.lanes.length) { v.throttle = 0; v.steer = 0; return; }

  // 短时间间隔推进行程（车道 / 路线是离散状态，不必每帧重算）
  v.aiTimer -= dt;
  if (v.aiTimer <= 0) {
    v.aiTimer = 0.12;
    advanceTrip(v, net);
  }
  /* 没有行程 = 不许「就这么开着」。以前 trip 为 null 时 aiControl 照常按
     旧车道中线继续开，车会在路段尽头、路口里一路漂出去（实测这是 4061/4207
     帧越界的主要来源）。这里当帧兜底：先按航向重投最近的非死胡同车道，
     投不上就走掉头弧，再不行就刹停等下一帧 —— trip === null 只允许存在一帧。 */
  if (!v.trip) {
    if (v.lane) planTrip(v, net);
    if (!v.trip && (!adoptLane(v, net, true) || !v.trip)) {
      const uLink = v.lane ? (net.laneNext[v.lane.id] || []).find((l) => l.isLink && l.uTurn) : null;
      if (uLink) { v.lane = uLink; v.trip = { route: [uLink.next], idx: 0 }; }
      else { v.throttle = 0; v.brake = 0.6; v.steer = 0; return; }
    }
  }
  if (!v.lane) { v.throttle = 0; v.steer = 0; return; }

  // 护送目标车到达终点后停稳等玩家汇合，不冲过头
  if (v.escortDest && Math.hypot(v.escortDest.x - v.x, v.escortDest.z - v.z) < 15) {
    v.throttle = 0; v.steer = 0; v.brake = Math.abs(v.speed) > 0.3 ? 1 : 0.6;
    return;
  }

  if (v.aiPanic > 0) v.aiPanic = Math.max(0, v.aiPanic - dt);

  /* ---- 横向误差：到车道的垂直距离与航向偏差 ----
     连接段是折线（路口里的圆弧），所以用 laneProject() 一次算出投影：
     沿线距离、有符号横向偏移、所在那一小段的行进方向。 */
  const lane = v.lane;
  const proj = net.laneProject(lane, v.x, v.z);
  const laneLen = lane.length || 1;
  const ux = proj.ux, uz = proj.uz;                   // 所在小段的行进方向
  const along = clamp(proj.t * laneLen, 0, laneLen);  // 沿线已走的距离
  const headDiff = angleDiff(Math.atan2(uz, ux), v.angle);

  /* ---- 转向：前视点 + 横向纠偏 ----
     前视点沿「当前车道 → 路口连接段 → 出口车道」的折线取，而且不越过
     弧线的出口：连接段是路口里的圆弧，旧写法直接瞄准出口车道的起点，
     掉头时那个点在车身正后方，方向盘会在离路口 9 m 处就打死（实测甩到
     6~14 m 外）。先顺着车道开到弧的入口，上了弧再跟着弧走。 */
  const look = clamp(6 + Math.abs(v.speed) * 0.55, 7, 18);
  const remain = Math.max(0, laneLen - along);
  const nextRaw = v.trip && v.trip.idx < v.trip.route.length ? v.trip.route[v.trip.idx] : null;
  const nextLane = nextRaw && nextRaw.isLink ? (nextRaw.next || null) : nextRaw;
  const link = lane.isLink || !nextLane
    ? null
    : (net.laneNext[lane.id] || []).find((l) => l.isLink && l.next === nextLane);
  /* 弧线上的前视距离必须随半径缩：纯追踪的弦向偏差是「前视弧长 / 2R」，
     2.5 m 半径上取 3.5 m 前视要 40° 的航向差，方向盘直接打满、车切进弯内。
     取 0.45×R（≈ 13° 需求）车才跟得住弧；剩下的靠下面的横向回正补。 */
  let lookUse;
  if (lane.isLink && Number.isFinite(lane.radius)) {
    lookUse = clamp(lane.radius * 0.45, 1.0, 3);
  } else {
    lookUse = Math.min(look, Math.max(1, remain));
  }
  const aim = aimAhead(lane, along, lookUse, lane.isLink ? lane.next : (link || nextLane),
    lane.isLink ? null : (link ? nextLane : null));
  const aimX = aim.x, aimZ = aim.z;
  /* 纯追踪 + 航向阻尼 + 横向纠偏：朝前视点打方向，横向偏差大时把「车道行进
     方向」混进目标角（否则前视点几乎在正侧方，方向盘打满、车原地画圈），
     再叠一项小的横向回正。三项一起才稳：只留航向差时车会在弯里甩出去
     （实测最大 5.7 m），只留前两项时又会贴着外缘不回来。 */
  /* 两个转向项的符号约定（一次说清，别再互相抵消）：
     · 角度增大 = 朝右侧转（航向 +x 时右向量 = (0,1) = +z，正是角度增大的方向）；
     · `diff = want − v.angle`：前视点在车头右侧 → 正 → 该右转 → steer 取正，✓
     · `proj.off`：右正左负 → 车在车道右侧时该左转 → 取负，±号也 ✓
     但两项量级相近时会互相抵消（实测 off=2.92 m 时 +0.265 与 −0.263 恰好抵消，
     方向盘停在 0，车歪着直行）。所以：横向项加死区（小偏差一律不介入，交给
     航向项），并把航向混合权重压低 —— 大偏差时让「指回车道的方位角」说了算。 */
  const aimAngle = Math.atan2(aimZ - v.z, aimX - v.x);
  const headingMix = lane.isLink ? 0 : clamp(Math.abs(proj.off) / 6, 0, 0.5);
  const want = aimAngle + angleDiff(Math.atan2(uz, ux), aimAngle) * headingMix;
  const diff = angleDiff(want, v.angle);
  const crossTrack = Math.abs(proj.off) < 0.15 ? 0 : proj.off;
  const correction = clamp(-crossTrack * 0.16, -0.6, 0.6);
  /* 倒车时物理侧会把转向取反（dirSign = -1），所以 AI 也要跟着取反，
     否则它会朝错误的方向修正，一路打着方向盘原地画圈。 */
  const steerSign = v.speed < -0.15 ? -1 : 1;
  v.steer = clamp((diff * 2.6 + correction) * steerSign, -1, 1);

  /* ---- 目标速度 ---- */
  let target = v.spec.maxSpeed * 0.62;
  if (v.aiPanic > 0) target = v.spec.maxSpeed * 1.05;     // 听见枪声/鸣笛急加速避让
  if (v.isFleeing) target = v.spec.maxSpeed * 1.0;
  if (v.isTailing) target = v.spec.maxSpeed * 0.55;
  if (v.escort) target = v.spec.maxSpeed * 0.5;

  /* ---- 路口：红灯停，转弯限速 ---- */
  // 连接段在路口里，路口的停止线已经开过了，不再看灯
  const endNode = lane.isLink ? null : net.nodes[lane.to];
  /* 到红灯停止线还剩多少米（Infinity = 前方没有红灯，不受限制）。
     下面「蠕行回正」要用它：红灯前 6 m 内绝不许蠕行进路口。 */
  let redStopGap = Infinity;
  if (endNode && endNode.deg >= 3 && !net.isGreen(endNode, lane.seg.axis, G.time)) {
    // 车道已经缩到路口边线，停止线就是车道尽头，再留出车身半长
    const stopGap = remain - 1.2 - v.len * 0.5;
    redStopGap = stopGap;
    /* 已经越过停止线就不要再刹了 —— 车头已经在路口里，停下来会挡住
       横向车流，也会把「车停路口中央」的样子做出来。让它先过去。 */
    if (stopGap > -1.0) {
      const allow = Math.sqrt(2 * v.spec.brake * 0.6 * Math.max(0, stopGap));
      target = Math.min(target, allow);
    }
  }
  /* ---- 路口「不堵箱」：出不去就别进去 ----
     绿灯（或无信号）不等于可以开进路口：如果出口车道头段已经堵死，
     开进去只会横在路口里挡住横向车流，然后被挤到 laneT<0（实测最大 2.49 m）。
     所以接近停止线（remain < 16）时检查出口占用；堵住就按红灯同一套
     stopGap 公式把车停在停止线后，并且禁止蠕行回正。
     已经在连接段里的车（已经进场）一律继续走完，不回收、不倒车。 */
  let boxBlocked = false;
  if (!lane.isLink && nextLane && remain < 16) {
    /* 每 0.3 s 才重算一次：这一步是 O(附近车辆)，不逐帧跑 */
    if (!(G.time < (v.boxCheckAt || 0))) {
      v.boxCheckAt = G.time + 0.3;
      const exitLane = nextLane;
      const reachT = (v.len + 6) / (exitLane.length || 1);
      v.boxBlocked = exitOccupied(v, exitLane, reachT);
    }
    boxBlocked = !!v.boxBlocked;
  } else {
    v.boxBlocked = false;
  }
  /* 等待上限：一直被堵住也不能永远不进 —— 真实司机堵急了会慢慢往里蹭。
     超过 6 s 就放行，否则「A 等 B、B 等 C」会把整个路网锁死
     （实测无上限时 15 辆车被扣、最长 58 s、均速 7.9 → 5.2）。 */
  if (boxBlocked && !(v.boxWait > 2)) {
    v.boxWait = (v.boxWait || 0) + dt;
    const stopGap = remain - 1.2 - v.len * 0.5;
    if (stopGap > -1.0) {
      const allow = Math.sqrt(2 * v.spec.brake * 0.6 * Math.max(0, stopGap));
      target = Math.min(target, allow);
    }
  } else if (!boxBlocked) {
    v.boxWait = 0;
  }

  if (nextLane) {
    const turn = Math.abs(angleDiff(nextLane.angle, lane.angle));
    if (turn > 0.15) {
      /* 转弯：连接段是圆弧，弯心速度由半径定 —— v ≤ R × ω_max。
         半径：90° 弯 3.5 m，掉头 2.5 m（见 roadnet 的 JUNCTION_CUT）。
         提前一个「按 spec.brake 刹得住」的距离开始降速：v² = vc² + 2·a·d。 */
      const cornerR = turn > 2.5 ? 2.5 : 3.5;
      const cornerSpeed = arcSpeed(v.spec, cornerR, turn > 2.5);
      const allow = Math.sqrt(cornerSpeed * cornerSpeed + 2 * v.spec.brake * 0.55 * Math.max(0.5, remain));
      target = Math.min(target, allow);
    }
  }
  if (Math.abs(headDiff) > 0.9) target = Math.min(target, 6);   // 车头还没对准：慢点
  /* 路口连接段是圆弧：能稳住的速度由半径决定。
     直穿路口的直线连接段半径无穷大，不需要限速。 */
  if (lane.isLink) {
    const r = lane.radius;
    target = Number.isFinite(r)
      ? Math.min(target, arcSpeed(v.spec, r, lane.uTurn))
      : Math.min(target, 10);
  }
  /* 标记「需要全速仿真」：远处的车在这些情形下不能降频（见 updateVehicle 的 LOD）
       · 正在走路口连接段（弧半径只有 2.5–3.5 m）；
       · 30 m 内要进弯；
       · 已经明显离开车道 —— 降频时一步 0.1 s 的转向积分会把回正打成绕圈
         （实测在直线段上绕到 4.7 m 外），全速更新才能收敛回来。 */
  v.hot = lane.isLink
    || Math.abs(proj.off) > 1.0
    || (!!nextLane && Math.abs(angleDiff(nextLane.angle, lane.angle)) > 0.3 && remain < 30);

  /* ---- 前车避让 ---- */
  const gap = forwardGap(v);
  if (gap < 14) target = Math.min(target, Math.max(0, (gap - 4) * 2.2));

  const cur = Math.abs(v.speed);

  /* ---- 被挤偏的停车排队车：蠕行回正 ----
     排队时 target≈0 → 没有轮速 → 转向项积分不动。被 resolveVehicleCollisions
     顶偏 2 m 的车就会一直歪在车道外，直到队伍偶然动起来（线上实测 2.4 m）。
     GTA 里被蹭歪的车会一边慢慢往前蹭一边把车头摆回来，这里照做：
     满足条件的静止车以 1.6 m/s 蠕行，走同一套转向 + 横向回正。
     进入条件：几乎停住、偏出 0.9 m 以上、前方 8 m 内没车（蠕行不会把跟车
     距离压到 6 m 以内）、不在路口连接段里、红灯停止线前至少 6 m。
     退出：回到 0.35 m 内、或任一条件不成立。每段最多连蹭 4 s，之后冷却 2 s。 */
  const offAbs = Math.abs(proj.off);
  const creepWant = offAbs > (v.creepOn ? 0.35 : 0.9);
  const creepClear = gap > 8 && !lane.isLink && !boxBlocked
    && (redStopGap === Infinity || redStopGap >= 6);
  /* 「几乎停住」只是**进入**条件：一旦开始蠕行，车速自然会超过 0.6 m/s，
     若把它当成持续条件，规则会在「刚起步就取消 → 刹停 → 再起步」之间抖动，
     一米都挪不动（实测）。所以进入时要求 cur < 0.6，之后只看是否回正。 */
  if (v.creepOn && (!creepWant || !creepClear)) {
    v.creepOn = false;
    v.creepT = 0;
  } else if (!v.creepOn && creepWant && creepClear && cur < 0.6 && !(v.creepCool > 0)) {
    v.creepOn = true;
    v.creepT = 0;
  }
  if (v.creepOn) {
    v.creepT = (v.creepT || 0) + dt;
    if (v.creepT > 4) { v.creepOn = false; v.creepT = 0; v.creepCool = 2; }
  } else if (v.creepCool > 0) {
    v.creepCool = Math.max(0, v.creepCool - dt);
  }
  if (v.creepOn) {
    target = Math.max(target, 1.6);
    /* 蠕行回正必须全速仿真：降频（0.25 s 一步）时转向积分会把回正打成绕圈。 */
    v.hot = true;
  }

  if (target <= 0.25) {
    v.throttle = 0;
    v.brake = cur > 0.2 ? 0.9 : 0.6;
  } else if (cur < target - 0.6) { v.throttle = 1; v.brake = 0; }
  else if (cur > target + 0.6) {
    /* 刹车按超速量给：离散的 0 / 0.7 会让车一直贴着上限开进弯里
       （掉头前还带着 7 m/s，2.5 m 的弧根本拐不过来）。 */
    v.throttle = 0;
    v.brake = clamp((cur - target) * 0.45, 0.3, 1);
  } else { v.throttle = 0.3; v.brake = 0; }

  /* ---- 卡住自救 ----
     只在「前面确实没车」时才算卡住：排队等灯、等前车是天经地义的，
     真卡住的判据是 3 s 内想走却一步没动，而且跟车距离还很大
     （几何卡死 / 贴着墙 / 路口互相顶住）。 */
  const blockedByTraffic = gap < 6;
  /* 正在蠕行回正的车不算「卡住」：它是有意慢慢挪，别触发 adoptLane 重投。 */
  if (cur < 0.4 && v.throttle > 0.5 && !blockedByTraffic && !v.creepOn) {
    v.stuckTimer = (v.stuckTimer || 0) + dt;
    if (v.stuckTimer > 3) {
      v.stuckTimer = 0;
      adoptLane(v, net);
      v.unstick = 1.0;
    }
  } else {
    v.stuckTimer = 0;
  }
  /* 倒车脱困：先沿自己的车道退半步再走，比原地重投更容易挣脱车堆。
     倒车时方向盘要反打，而且必须贴着车道退 —— 否则车会被倒出路面。
     两条护栏（实测不设的话：以 −7.6 m/s 倒车、横向漂到 3.07 m 外）：
       · 倒车限速 2.5 m/s，够挪出路障就行，不需要倒着飙车；
       · 转向除航向差外必须带横向回正，否则车头一对正就只剩侧滑。 */
  const UNSTICK_REV_SPEED = 2.5;
  v.unstick = Math.max(0, (v.unstick || 0) - dt);
  if (v.unstick > 0) {
    const revNow = v.speed < 0 ? -v.speed : 0;          // 当前倒车速度（正数）
    v.throttle = revNow > UNSTICK_REV_SPEED ? 0 : -0.55;
    v.brake = revNow > UNSTICK_REV_SPEED + 0.6 ? 0.5 : 0;
    // 目标：沿车道往回走（航向 = 车道方向 + π），倒车时转向取反
    const backWant = normAngle(Math.atan2(uz, ux) + Math.PI);
    const backDiff = angleDiff(backWant, v.angle);
    const backCross = Math.abs(proj.off) < 0.15 ? 0 : proj.off;
    v.steer = clamp(-backDiff * 1.8 + clamp(-backCross * 0.09, -0.35, 0.35), -1, 1);
  }
}
/** 警车追玩家（2★ 起主动撞击，1★ 只是跟随） */
function chaseControl(v, p) {
  const dx = p.x - v.x, dz = p.z - v.z;
  const d = Math.hypot(dx, dz);
  const want = Math.atan2(dz, dx);
  const diff = angleDiff(want, v.angle);
  v.steer = clamp(diff * 2.6, -1, 1);

  // 1★：靠到近处就减速，做出「拦停」的姿态，不撞
  if (!v.aggressive) {
    if (d < 10) { v.throttle = 0.1; v.brake = 0.6; return; }
    const target0 = Math.min(v.spec.maxSpeed * 0.82, 6 + d * 0.55);
    const cur0 = Math.abs(v.speed);
    if (cur0 < target0 - 0.6) { v.throttle = 1; v.brake = 0; }
    else { v.throttle = 0; v.brake = 0.35; }
    return;
  }

  // 2★ 起：贴上去撞
  if (d < 6) { v.throttle = 0.6; v.brake = 0; return; }
  const target = Math.min(v.spec.maxSpeed, 10 + d * 0.75);
  const cur = Math.abs(v.speed);
  if (cur < target - 0.6) { v.throttle = 1; v.brake = 0; }
  else { v.throttle = 0.35; v.brake = 0.2; }
}

/* ============================================================
   交通生成 / 回收
   ============================================================ */

/* ---------------- 路边停车 ---------------- */

let parkedLast = -1e9;        // 上次尝试补车的时间

/** 该格的路面朝向：'h' 横向 / 'v' 纵向 / null 拐角、路口或不是直路 */
function roadAxis(cx, cy) {
  const l = isRoad(cx - 1, cy), r = isRoad(cx + 1, cy);
  const u = isRoad(cx, cy - 1), d = isRoad(cx, cy + 1);
  if (l && r && !u && !d) return 'h';
  if (u && d && !l && !r) return 'v';
  return null;
}

/** 这个车位是否已被别的车占住（圆近似：车身半长 + 间隙） */
function spotOccupied(x, z) {
  for (const o of G.vehicles) {
    if (o.destroyed) continue;
    const dx = o.x - x, dz = o.z - z;
    const r = PARKED_GAP + o.len * 0.5;
    if (dx * dx + dz * dz < r * r) return true;
  }
  return false;
}

/**
 * 维持玩家附近的路边停车数量（不占 spawnTraffic 的交通配额）。
 * 由 spawnTraffic 每帧调用；内部做了数量封顶 + 补车限频 + 远距回收，
 * 所以每帧成本只有一次 G.vehicles 扫描（停放车只有十几辆）。
 * @returns {object|null} 本次新停的车
 */
export function maintainParkedCars(player = G.player, wantedCount = 12) {
  const cap = Math.max(0, Math.min(wantedCount | 0, PARKED_MAX));
  const p = player || G.player;
  const net = G.roadnet;

  /* ---- 回收：被开走的、烧掉的、离玩家太远的 ---- */
  let count = 0;
  for (let i = G.vehicles.length - 1; i >= 0; i--) {
    const v = G.vehicles[i];
    if (!v.parked) continue;
    if (v.driver != null || v.destroyed) { v.parked = false; continue; }   // 交给常规逻辑
    if (p && Math.hypot(v.x - p.x, v.z - p.z) > PARKED_FAR) { removeVehicle(v); continue; }
    count++;
  }

  if (!p || count >= cap) return null;
  if (!net || !net.segments || !net.segments.length) return null;

  // 限频：一辆一辆补齐，别每帧扫路网
  const now = G.time || 0;
  if (now - parkedLast < PARKED_EVERY) return null;
  parkedLast = now;

  /* ---- 找车位：玩家附近任意一条路段的右缘 ---- */
  const nodes = net.nodes;
  for (let attempt = 0; attempt < 12; attempt++) {
    const seg = net.segments[randInt(rng, 0, net.segments.length - 1)];
    const a = nodes[seg.from], b = nodes[seg.to];
    if (!a || !b) continue;
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    const t = randRange(rng, 0.35, 0.65);              // 避开两端的路口
    const bx = a.x + dx * t, bz = a.z + dz * t;
    if (Math.hypot(bx - p.x, bz - p.z) > PARKED_NEAR) continue;

    const ang = Math.atan2(dz, dx);
    const rx = -dz / len, rz = dx / len;               // 边的右向量
    const side = rng() < 0.5 ? 1 : -1;                 // 停哪一侧
    const x = bx + rx * PARKED_OFFSET * side;
    const z = bz + rz * PARKED_OFFSET * side;
    const yaw = side > 0 ? ang - Math.PI : ang;        // 车头顺着这一侧的车流（靠右）

    const cell = worldToCell(x, z);
    if (!isDrivable(cell.cx, cell.cy)) continue;
    // 只停直路的路缘：拐角/路口（roadAxis 为 null）不停，
    // 且所在格的道路朝向必须与这条边一致，免得斜停在弯道上
    const axis = roadAxis(cell.cx, cell.cy);
    if (axis === null || axis !== (seg.axis === 'x' ? 'h' : 'v')) continue;
    if (Math.hypot(x - p.x, z - p.z) < 26) continue;        // 别在玩家眼前凭空冒出来
    if (spotOccupied(x, z)) continue;                       // 别叠在别的车上

    const v = createVehicle(pick(rng, PARKED_TYPES), x, z, yaw, {
      driver: null, speed: 0, headlights: false,
    });
    v.parked = true;                 // updateVehicle 见到这个标记只同步网格，不跑物理
    v.speed = 0; v.vx = 0; v.vz = 0;
    v.throttle = 0; v.brake = 0; v.steer = 0;
    G.vehicles.push(v);
    return v;
  }
  return null;
}

export function spawnTraffic(count = 10) {
  // 路边停车先补齐/回收：它不吃 count 配额，也不走下面的早退分支
  maintainParkedCars(G.player, PARKED_MAX);

  const net = G.roadnet;
  if (!net || !net.lanes || !net.lanes.length) return;

  let alive = 0;
  for (const v of G.vehicles) if (v.driver === 'ai' && !v.destroyed) alive++;
  const room = Math.max(0, Math.min(count, MAX_TRAFFIC - alive));
  if (room <= 0) return;

  const p = G.player;

  /* 只在玩家附近的车道上生成，否则生成的车玩家看不到，还会被立刻回收。
     死胡同车道不生成：那种车道尽头只能掉头（半径 2.5 m，车长 4.4 m 转不过来）。 */
  const NEAR = 280;
  const near = [];
  for (const lane of net.lanes) {
    if (lane.spur || laneBlocked(lane)) continue;
    if (!p) { near.push(lane); continue; }
    const mx = (lane.ax + lane.bx) * 0.5, mz = (lane.az + lane.bz) * 0.5;
    if (Math.hypot(mx - p.x, mz - p.z) < NEAR) near.push(lane);
  }
  if (!near.length) {
    // 真实建筑足迹很密，AABB 碰撞盒偶尔会压到路缘，laneBlocked 把附近
    // 所有车道都判死。这里退一步：先放宽碰撞过滤，再不行就全局取车道；
    // 车生成后由 resolveVehicleWalls 推出来，总比一辆车都没有强。
    for (const lane of net.lanes) {
      if (lane.spur) continue;
      if (!p) { near.push(lane); continue; }
      const mx = (lane.ax + lane.bx) * 0.5, mz = (lane.az + lane.bz) * 0.5;
      if (Math.hypot(mx - p.x, mz - p.z) < NEAR * 2) near.push(lane);
    }
  }
  if (!near.length) {
    for (const lane of net.lanes) if (!lane.spur) near.push(lane);
  }
  if (!near.length) return;

  let spawned = 0;
  const maxTry = room * 12;
  for (let attempt = 0; attempt < maxTry && spawned < room; attempt++) {
    const lane = near[randInt(rng, 0, near.length - 1)];
    // 车道两端各留出 12 m，免得一生成就在路口里
    const t = randRange(rng, 0.15, 0.85);
    const s = lane.length * t;
    const aim = lanePointAt(lane, s);
    const x = aim.x, z = aim.z;
    const ahead = lanePointAt(lane, Math.min(lane.length, s + 2));
    const angle = Math.atan2(ahead.z - z, ahead.x - x);
    if (p && Math.hypot(x - p.x, z - p.z) < 12) continue;   // 别生在玩家脸上
    // 别叠在别的车上
    let crowded = false;
    for (const o of G.vehicles) {
      if (o.destroyed) continue;
      if (Math.hypot(o.x - x, o.z - z) < 5.5) { crowded = true; break; }
    }
    if (crowded) continue;

    const v = createVehicle(pick(rng, TRAFFIC_TYPES), x, z, angle, { driver: 'ai' });
    G.vehicles.push(v);
    v.lane = lane;
    v.laneT = t;
    v.trip = null;
    v.speed = v.spec.maxSpeed * 0.45;
    v.vx = Math.cos(angle) * v.speed;
    v.vz = Math.sin(angle) * v.speed;
    planTrip(v, net);
    spawned++;
  }
}

/** 警车增援由 js/police.js 负责（那边按通缉等级补车），此处不再重复生成 */

function resolveVehicleWalls(v) {
  if (!G.colliders || v.destroyed) return;
  const hw = v.spec.len * 0.5, hd = v.spec.wid * 0.5;
  const list = G.colliders.query(v.x, v.z, Math.hypot(hw, hd) + 0.6);
  for (let iter = 0; iter < 2; iter++) {
    let moved = false;
    for (const b of list) {
      if ((v.y ?? 0) > b.h - 0.25) continue;
      const h = obbVsAABB(v.x, v.z, hw, hd, v.angle, b);
      if (!h) continue;
      v.x += h.nx * h.depth;
      v.z += h.nz * h.depth;
      const vn = v.vx * h.nx + v.vz * h.nz;
      if (vn < 0) {
        v.vx -= vn * h.nx;
        v.vz -= vn * h.nz;
      }
      moved = true;
    }
    if (!moved) break;
  }
}

/**
 * 车与车的碰撞：OBB vs OBB，按质量分配位移与动量。
 * 每帧由主循环调用一次。
 */
export function resolveVehicleCollisions() {
  const vs = G.vehicles;
  for (let i = 0; i < vs.length; i++) {
    const a = vs[i];
    if (!a || a.expired || a.destroyed) continue;
    const ahl = a.spec.len * 0.5, ahw = a.spec.wid * 0.5;
    for (let j = i + 1; j < vs.length; j++) {
      const b = vs[j];
      if (!b || b.expired || b.destroyed) continue;
      const bhl = b.spec.len * 0.5, bhw = b.spec.wid * 0.5;
      const reach = ahl + bhl + 0.4;
      const dx = b.x - a.x, dz = b.z - a.z;
      if (dx * dx + dz * dz > reach * reach) continue;
      if (Math.abs(a.y - b.y) > 2.2) continue;
      const h = obbVsOBB(a.x, a.z, ahl, ahw, a.angle, b.x, b.z, bhl, bhw, b.angle,
        a.vx - b.vx, a.vz - b.vz);
      if (!h) continue;

      const ma = a.spec.mass, mb = b.spec.mass, mt = ma + mb;
      const wa = mb / mt, wb = ma / mt;

      // 位置分开，并补做建筑推离，防止车被顶进楼里
      a.x += h.nx * h.depth * wa;
      a.z += h.nz * h.depth * wa;
      b.x -= h.nx * h.depth * wb;
      b.z -= h.nz * h.depth * wb;
      resolveVehicleWalls(a);
      resolveVehicleWalls(b);
      // 车被顶开：高度立刻跟着新位置接地，别等下一帧才落
      if (G.map) {
        const ra = groundRestY(a), rb = groundRestY(b);
        a.y = clamp(a.y, ra - 0.03, ra + 0.03);
        b.y = clamp(b.y, rb - 0.03, rb + 0.03);
      }

      // 沿法线的相对速度（B 指向 A）
      const rel = (a.vx - b.vx) * h.nx + (a.vz - b.vz) * h.nz;
      if (rel < 0) {
        const impact = -rel;
        if (impact > 2.0) {
          if (a.parked) a.parked = false;
          if (b.parked) b.parked = false;
        }
        const imp = impact * 0.78;
        a.vx += h.nx * imp * wa;
        a.vz += h.nz * imp * wa;
        b.vx -= h.nx * imp * wb;
        b.vz -= h.nz * imp * wb;

        if (impact > 2.2) {
          kickVehicleImpact(a, impact * wa);
          kickVehicleImpact(b, impact * wb);
          if (a.driver === 'player' || b.driver === 'player') {
            G.camShake = Math.max(G.camShake || 0, clamp(impact * 0.022, 0.08, 0.4));
          }
        }
        if (impact > 2.2 && (a.crashCd || 0) <= 0 && (b.crashCd || 0) <= 0) {
          const dmg = impact * 1.9;
          a.hp -= dmg * 0.55; b.hp -= dmg * 0.55;
          a.crashCd = b.crashCd = 0.3;
          sfx('crash', { volume: clamp(impact / 14, 0.25, 1) });
          emitSparks((a.x + b.x) / 2, ((a.y ?? 0) + (b.y ?? 0)) * 0.5 + 0.85, (a.z + b.z) / 2, h.nx, h.nz, impact);
          for (const x of [a, b]) if (x.hp <= 0 && !x.destroyed) detonateVehicle(x);
        }
      }
    }
  }
}

export function despawnFarVehicles() {
  const p = G.player;
  for (let i = G.vehicles.length - 1; i >= 0; i--) {
    const v = G.vehicles[i];
    if (v.expired) { removeVehicle(v); continue; }
    if (!p) continue;
    // 任务/副业的目标车不回收，否则任务会卡死
    if (v.isFleeing || v.isTailing || v.isTarget || v.isCriminal || v.escort) continue;
    const far = Math.hypot(v.x - p.x, v.z - p.z) > 165;
    if (!far) continue;
    if (v.driver === 'ai') { removeVehicle(v); continue; }
    /* 停放车被别车撞开后 parked 标记会被 resolveVehicleCollisions 清掉，
       从此既不跑物理也没人回收 —— 远距离变成一个永久占位的空壳。
       这类车（无司机、非路障、非警车）跟 AI 车一样在远处回收。 */
    if (v.driver == null && !v.parked && !v.roadblock && !v.isPolice && !v.isSurveillance) {
      removeVehicle(v);
    }
  }
}

/** 只撤网格，不动 G.vehicles（避免在遍历中修改数组） */
function scorchVehicle(v) {
  if (v.mesh) {
    if (G.scene) G.scene.remove(v.mesh);
    disposeMesh(v.mesh);
    v.mesh = null;
  }
}

/** 释放网格资源（共享的材质/几何/贴图只跳过，不能跟着一辆车释放） */
function disposeMesh(mesh) {
  mesh.traverse((o) => {
    if (!o.isMesh) return;
    if (!o.geometry.userData.shared) o.geometry.dispose();
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m || m.userData.shared) continue;
      // 车牌/顶灯/警徽都是每车一张贴图；头灯光斑那张是全局共用的，不能跟着释放
      if (m.map && !m.map.userData.shared && m.map !== poolTex) m.map.dispose();
      m.dispose();
    }
  });
}

/** 移除载具（并释放网格） */
export function removeVehicle(v) {
  const i = G.vehicles.indexOf(v);
  if (i >= 0) G.vehicles.splice(i, 1);
  scorchVehicle(v);
}

/* ============================================================
   上下车：由 main.js 的 toggleVehicle 负责（按 F）
   本模块只负责「AI 弃车跑掉」：检测到驾驶员从 ai 变成 player 时，
   在车旁生成一个逃跑的 NPC。
   ============================================================ */

/** AI 弃车：车边冒出一个落荒而逃的行人 */
function abandonDriver(v) {
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  const ped = spawnPed(v.x - s * 1.8, v.z + c * 1.8);
  if (ped) spawnPedCar(ped);
}

/** 驾驶员变更检测（main.js 直接写 v.driver） */
function checkDriverChange(v) {
  // AI 车被玩家抢走 → AI 弃车跑掉
  if (v.wasAi && v.driver === 'player') {
    v.wasAi = false;
    abandonDriver(v);
  }
  if (v.driver === 'ai') v.wasAi = true;
}

/* 每帧一次的公共状态处理（警车追捕标记 + 粒子推进） */
let lastPuffFrame = -1;
function tickPoliceState() {
  const p = G.player;
  let chasing = false;
  for (const v of G.vehicles) {
    if (!v.isPolice || v.destroyed || !v.sirenOn) continue;
    if (!p) { chasing = true; break; }
    if (Math.hypot(v.x - p.x, v.z - p.z) < 120) chasing = true;
  }
  G.policeChasing = chasing;
}

/* 每帧一次的粒子推进 */
function tickParticles(dt, ctx) {
  const frame = ctx && ctx.frame !== undefined ? ctx.frame : G.time;
  if (frame === lastPuffFrame) return;
  lastPuffFrame = frame;
  tickPoliceState();
  if (!smokePool) return;
  smokePool.update(dt);
  sparkPool.update(dt);
}

