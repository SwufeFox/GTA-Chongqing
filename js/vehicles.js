/* ============================================================
   vehicles.js — 载具物理、街头效果、交通 AI
   《潮位 TIDE LINE》
   ------------------------------------------------------------
   约定：
   · 载具网格由 render/vehicle-model.js 构建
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
import { obbVsAABB, obbVsOBB } from './physics.js';
import { MAP_W, MAP_H, CELL_BRIDGE } from './mapdata.js';
import { G, worldToCell, isDrivableAt, isRoad, isInViewFrustum, surfaceHeightAt } from './state.js';
import { clamp, lerp, normAngle, angleDiff, makeRng, randRange, randInt, pick, Input, TAU, damp } from './core.js';
import { isStoryBridgeSurface } from './world/terrain.js';
import { spawnPed, spawnPedCar } from './npc.js';
import { vehiclesOfClass, pickByHash } from './asset-registry.js';
import {
  createVehicleModel, createVehicleModelMotion, applyVehicleDoorPose, applyVehicleModelLOD, tickVehicleModelLOD,
  updateVehicleModel, updateVehicleModelAccessories, turnOffVehicleModelLights,
  kickVehicleModelImpact, vehicleModelRenderY, disposeVehicleModel,
} from './render/vehicle-model.js';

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

/* 玩家车辆的踏板、方向盘与悬架响应。AI 仍按各车型的巡航制动力控制。 */
const SEDAN_HANDLING = {
  steerRate: 10, brakeScale: 0.48, wetLoss: 0.30,
  pitchGain: 0.0068, pitchRate: 11, pitchMax: 0.078,
  rollGain: 0.0165, rollMax: 0.115, springK: 64, springD: 9.6,
};
const PLAYER_HANDLING = {
  sports: {
    steerRate: 17, brakeScale: 0.50, wetLoss: 0.22,
    pitchGain: 0.0036, pitchRate: 17, pitchMax: 0.048,
    rollGain: 0.0095, rollMax: 0.068, springK: 105, springD: 15.5,
  },
  muscle: {
    steerRate: 11, brakeScale: 0.47, wetLoss: 0.32,
    pitchGain: 0.0084, pitchRate: 10, pitchMax: 0.095,
    rollGain: 0.0180, rollMax: 0.122, springK: 54, springD: 8.4,
  },
  suv: {
    steerRate: 8.5, brakeScale: 0.49, wetLoss: 0.32,
    pitchGain: 0.0092, pitchRate: 8.5, pitchMax: 0.104,
    rollGain: 0.0195, rollMax: 0.128, springK: 50, springD: 8.2,
  },
  truck: {
    steerRate: 5.5, brakeScale: 0.52, wetLoss: 0.38,
    pitchGain: 0.0128, pitchRate: 6.5, pitchMax: 0.124,
    rollGain: 0.0205, rollMax: 0.128, springK: 48, springD: 7.4,
  },
  moto: {
    steerRate: 12, brakeScale: 0.62, wetLoss: 0.28,
    pitchGain: 0.0058, pitchRate: 13, pitchMax: 0.064,
    rollGain: 0.0120, rollMax: 0.440, springK: 86, springD: 12.8,
  },
};
/* ------------------------------------------------------------
   常量
   ------------------------------------------------------------ */
const LANE_OFFSET = 2.5;      // 靠右行驶的车道偏移（单位：米）
const MAX_TRAFFIC = 24;       // 交通车总数上限（真实路网 + 大图，20 辆仍够热闹）
const FAR_LOD = 80;           // 超过该距离的 AI 车降频更新
const FAR_LOD_SQ = FAR_LOD * FAR_LOD;
/* 拟合四角的路面倾角，并剔除台阶、路缘等局部高度突变。 */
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
const TRAFFIC_TYPES = ['sedan', 'sedan', 'taxi', 'van', 'truck', 'sports', 'muscle', 'suv', 'moto', 'ambulance', 'sedan', 'taxi'];

/* 路边停车（不占交通配额，单独计数） */
const PARKED_MAX = 14;         // 停放车上限
const PARKED_NEAR = 85;        // 只在玩家这个半径内找车位
const PARKED_FAR = 150;        // 超出这个距离就回收
const PARKED_OFFSET = 5.2;     // 距路面中线：车道 2.5、路面半宽 6，贴着路缘停
const PARKED_GAP = 3.0;        // 与其它车的最小间隙（另加车身长度的一半）
const PARKED_EVERY = 0.35;     // 补车间隔（秒），避免每帧扫路网
const PARKED_TYPES = ['sedan', 'taxi', 'van', 'sports', 'muscle', 'suv', 'moto', 'ambulance', 'sedan'];
const TRIM_ACCENTS = [0x1b1f28, 0xb9c0cc, 0xe6e1d2, 0x6d2230, 0x3f4a3a, 0x2b3a5c];
const TRAFFIC_DESPAWN_RADIUS = 165;
const TRAFFIC_SPAWN_RADIUS = TRAFFIC_DESPAWN_RADIUS - 12;
const trafficLanes = [];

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
   创建 / 网格
   ============================================================ */

/* 玩法类型 → 型号库类别：街上跑的车从库里挑具体一款。
   玩法数值（极速 / 转向 / 质量）仍按 kind 走，型号只决定外观与尺寸比例，
   所以加 160 款车不会动到平衡。 */
const KIND_TO_CLASS = {
  sedan: 'sedan', sports: 'sports', muscle: 'sedan', suv: 'suv',
  van: 'van', taxi: 'sedan', truck: 'truck', police: 'police',
  moto: 'moto', ambulance: 'ambulance',
};

/* 玩法类型 → 库尺寸的缩放：库里的尺寸是按真实车型给的，
   玩法那套是「手感尺寸」，两者按比例对齐，碰撞盒才不会跟外形错位。 */
const KIND_SIZE_SCALE = {
  sedan: 1.0, sports: 0.96, muscle: 1.05, suv: 1.0,
  van: 1.0, taxi: 1.04, truck: 1.0, police: 1.0,
  moto: 1.0, ambulance: 1.0,
};

/** 给一辆车挑一款具体型号（按位置散列，街上同一段路是同一批车） */
function pickVehicleSpec(type, x, z) {
  const cls = KIND_TO_CLASS[type];
  if (!cls) return null;
  const list = vehiclesOfClass(cls);
  if (!list.length) return null;
  const seed = Math.round((x || 0) * 3.7 + (z || 0) * 5.9);
  return pickByHash(list, seed, 13) || null;
}

export function createVehicle(type, x, z, angle = 0, opts = {}) {
  const spec = VEHICLE_TYPES[type] || VEHICLE_TYPES.sedan;
  const maxHp = opts.maxHp || Math.round(70 + spec.mass * 40);
  const modelSpec = opts.spec || pickVehicleSpec(type, x, z);

  const v = {
    type: VEHICLE_TYPES[type] ? type : 'sedan',
    spec,
    modelSpec,
    x, z, y: opts.y ?? surfaceHeightAt(x, z), angle,
    speed: opts.speed || 0,          // 带符号的前向速度 (m/s)
    vx: 0, vz: 0,
    steer: 0, throttle: 0, brake: 0, handbrake: false,
    /* 车身尺寸跟型号走：库里每款的实际尺寸都不同（轿车 4.2 m、
       面包 5.1 m、卡车 7.4 m），碰撞盒必须跟着外形走，
       否则会出现「车看着很大、撞上去像小车」。 */
    radius: (modelSpec ? modelSpec.lengthM : spec.len) * 0.42,
    len: modelSpec ? modelSpec.lengthM : spec.len,
    wid: modelSpec ? modelSpec.widthM : spec.wid,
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
    modelMotion: createVehicleModelMotion(),
    /* faction: 'police' → 借用民用车体（如 4★ 特警卡车）也走警用涂装 / 警笛 / 路障 */
    isPolice: type === 'police' || opts.faction === 'police',
    isSurveillance: !!opts.isSurveillance,
    escortDest: opts.escortDest || null,
    sirenOn: !!opts.sirenOn || (type === 'ambulance' && opts.driver === 'ai'),
    occupants: opts.occupants != null ? opts.occupants : (type === 'police' || type === 'taxi' || type === 'ambulance' ? 1 : 0),
    headlights: opts.headlights !== false,
    brakeLight: false, reverse: false,
    doorSide: 1, doorOpen: 0,

    /* 内部状态 */
    ctrlMode: opts.ctrlMode || 'auto',
    burnTimer: 0, lodAcc: 0, expired: false,
    wasAi: opts.driver === 'ai',
    pitch: 0,                            // 车身俯仰（跟随地形的坡度）
    terrainRoll: 0,                      // 地形横向坡度（与 bodyRoll 分开叠加）
    gripRecover: 1, loadPitch: 0, bodyRoll: 0,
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
  const g = createVehicleModel({
    kind: v.type, length: v.spec.len, width: v.spec.wid,
    color: v.color, roof: v.roof, trimColor: v.trim,
    isPolice: !!v.isPolice, isSurveillance: !!v.isSurveillance, headlights: v.headlights,
    plateRng: rng, motion: v.modelMotion, spec: v.modelSpec,
  });
  v.mesh = g;
  g.position.set(v.x, v.y, v.z);
  g.rotation.y = -v.angle;
  const viewer = G.player;
  applyVehicleModelLOD(g, v.driver === 'player', G.timeOfDay, viewer?.x, viewer?.z);
  applyVehicleDoorPose(g, v.doorSide, v.doorOpen);
  if (G.scene) G.scene.add(g);
  return g;
}

function tickVehicleLOD(v) {
  const viewer = G.player;
  tickVehicleModelLOD(v.mesh, G.time, v.driver === 'player', G.timeOfDay, viewer?.x, viewer?.z);
}

/* ============================================================
   物理
   ============================================================ */

/** 玩家输入 → 控制量 */
function readPlayerControls(v, ctx) {
  if (ctx?.controls) {
    const c = ctx.controls;
    v.throttle = c.throttle || 0;
    v.steer = c.steer || 0;
    v.brake = c.brake || 0;
    v.handbrake = !!c.handbrake;
    v.boost = !!c.boost;
    return;
  }
  if (v.ctrlMode === 'external') return;         // 外部自己写 v.throttle / v.steer
  const input = ctx?.input || Input;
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
  const a = surfaceHeightAt(v.x + c * halfL - rx * halfW, v.z + s * halfL - rz * halfW, v.y);
  const b = surfaceHeightAt(v.x + c * halfL + rx * halfW, v.z + s * halfL + rz * halfW, v.y);
  const d = surfaceHeightAt(v.x - c * halfL - rx * halfW, v.z - s * halfL - rz * halfW, v.y);
  const e = surfaceHeightAt(v.x - c * halfL + rx * halfW, v.z - s * halfL + rz * halfW, v.y);
  return Math.max(surfaceHeightAt(v.x, v.z, v.y), (a + b + d + e) * 0.25);
}

/** 载具每帧更新 */
export function updateVehicle(v, dt, ctx) {
  if (!v || dt <= 0) return;
  const spec = v.spec;
  const wet = clamp(G.roadWetness || 0, 0, 1);
  const handling = v.driver === 'player' ? PLAYER_HANDLING[v.type] || SEDAN_HANDLING : null;
  const roadGrip = 1 - wet * (handling?.wetLoss ?? 0.16);
  const brakeForce = spec.brake * (handling?.brakeScale ?? 1) * roadGrip;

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
      turnOffVehicleModelLights(v.mesh);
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
      // 被别车撞开（resolveVehicleCollisions 推了位置）或车门/撞击动画中才同步网格，其余静止帧直接跳过
      if (v.mesh) {
        const moved = v._parkedX !== v.x || v._parkedZ !== v.z || v._parkedA !== v.angle;
        if (moved || v.doorOpen > 0.001 || (v.modelMotion && v.modelMotion.impactTime > 0)) {
          v._parkedX = v.x; v._parkedZ = v.z; v._parkedA = v.angle;
          updateVehiclePose(v, dt, 0, 0);
        }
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
    const pl = ctx?.player || G.player;
    if (pl && ctx?.lod !== false) {
      /* 路口里（连接段 / 正在进弯）的车不降频：圆弧半径只有 2.5–3.5 m，
         0.1 s 一步的降频积分根本转不过来，实测被甩到 6 m 外。v.hot 由
         aiControl 每次更新时写好，最多旧 0.25 s。 */
      const ldx = v.x - pl.x, ldz = v.z - pl.z;
      if (!v.hot && (ldx * ldx + ldz * ldz) > FAR_LOD_SQ) {
        v.lodAcc += dt;
        if (v.lodAcc < 0.25) return;
        /* 远处车攒够 0.25 s 才更新一次。但转向 / 转向速率是按 dt 积分的，
           0.25 s 一步会把车甩出车道（实测远处车会漂到 14 m 外），
           所以物理最多按 0.1 s 一步算，多出来的时间只用来推进状态机。 */
        dt = Math.min(v.lodAcc, 0.1);
        v.lodAcc = 0;
      }
    }
    aiControl(v, dt, ctx, brakeForce, roadGrip);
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
  const turnGain = lerp(1.0, 0.42, ratio) * (0.66 + 0.34 * roadGrip)
    * (v.handbrake && sp > 2.2 ? 1.30 : 1.0) * (counterSteer ? 1.22 : 1.0);
  const pivot = clamp(sp / 1.5, 0, 1);        // 低速起步转向干脆不肉
  const dirSign = fwd0 < -0.15 ? -1 : 1;
  if (v.steerCur === undefined) v.steerCur = 0;
  /* GTA IV 主销后倾自动回正力矩：松开方向盘且车尾侧滑时，前轮自然顺向滑移方向微幅回正 */
  let targetSteer = v.steer;
  if (v.driver === 'player' && Math.abs(v.steer) < 0.05 && sp > 4 && Math.abs(lat0) > 1.5) {
    targetSteer = clamp(lat0 * 0.09, -0.35, 0.35);
  }
  const steerRate = (handling?.steerRate ?? 12) * (counterSteer ? 1.5 : 1);
  v.steerCur = damp(v.steerCur, targetSteer, steerRate, dt);
  const aOld = v.angle;
  const aNew = normAngle(aOld + v.steerCur * spec.turn * turnGain * pivot * dirSign * dt);

  /* ---------- 抓地：平滑侧滑限幅与渐进抓取恢复，取消硬突变 ---------- */
  v.gripRecover = v.handbrake ? 0 : Math.min(1, v.gripRecover + dt / GRIP_RECOVERY_TIME);
  let follow = lerp(0.14, 0.92, v.gripRecover) * roadGrip;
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
    if (fwd > 0.15) fwd = Math.max(0, fwd + v.throttle * brakeForce * dt);
    else fwd += v.throttle * accel * 0.65 * dt;
  }
  if (v.handbrake && Math.abs(fwd) > 0.2) {
    const hb = (v.driver === 'player' ? 6.2 : 8.5) * roadGrip * dt;
    if (Math.abs(fwd) <= hb) fwd = 0;
    else fwd -= Math.sign(fwd) * hb;
  }
  if (v.brake > 0) {
    const b = v.brake * brakeForce * dt;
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

  /* 重力方向由坡面决定，与车当前前进或倒退无关。 */
  const roadId = v.driver === 'ai' ? v.lane?.seg?.road?.id : undefined;
  if (G.map && fwd !== 0) {
    const halfLen = spec.len * 0.5;
    const frontY = surfaceHeightAt(v.x + c2 * halfLen, v.z + s2 * halfLen, v.y, roadId);
    const backY = surfaceHeightAt(v.x - c2 * halfLen, v.z - s2 * halfLen, v.y, roadId);
    const gradeAhead = clamp((frontY - backY) / spec.len, -0.35, 0.35);
    const gravityStep = GRAVITY * gradeAhead * SLOPE_DRAG * dt;
    const graded = fwd - gravityStep;
    fwd = graded * fwd > 0 ? clamp(graded, -maxRev, maxSpeed) : 0;
  }

  /* ---------- 横向抓地衰减：车型、手刹和路面湿度共同决定恢复速度 ---------- */
  let grip = v.handbrake
    ? spec.grip * 0.35 / spec.drift          // 手刹：drift 大的车横滑得更狠
    : lerp(spec.grip * 1.6, spec.grip * 0.55, ratio);
  lat *= Math.exp(-grip * roadGrip * v.gripRecover * dt);

  /* ---------- 合成速度 ---------- */
  v.vx = fwd * c2 - lat * s2;
  v.vz = fwd * s2 + lat * c2;
  v.speed = fwd;
  v.reverse = fwd < -0.2;

  /* ---------- 位移与山城坡度控制 ---------- */
  const nx = v.x + v.vx * dt, nz = v.z + v.vz * dt;
  const dest = worldToCell(nx, nz);
  let offRoad = false;
  let steepBlocked = false;
  let surfaceY;
  if (G.map) {
    const noseX = c2 * spec.len * 0.42, noseZ = s2 * spec.len * 0.42;
    offRoad = !isDrivableAt(nx, nz, true)
      || !isDrivableAt(nx + noseX, nz + noseZ, true)
      || !isDrivableAt(nx - noseX, nz - noseZ, true);
    if (!offRoad && (nx !== v.x || nz !== v.z)) {
      // 坡度按「抬升 / 实际走的距离」算；复用上帧终点缓存高度以省掉每步一次 surfaceHeightAt 查询
      const rdx = nx - v.x, rdz = nz - v.z;
      const run = Math.sqrt(rdx * rdx + rdz * rdz);
      const startY = (v._surfX === v.x && v._surfZ === v.z && v._surfY !== undefined)
        ? v._surfY
        : surfaceHeightAt(v.x, v.z, v.y, roadId);
      const destY = surfaceHeightAt(nx, nz, startY, roadId);
      const slope = (destY - startY) / Math.max(0.2, run);
      steepBlocked = slope > 0.8;
      surfaceY = steepBlocked ? startY : destY;
      if (!steepBlocked) { v._surfX = nx; v._surfZ = nz; v._surfY = destY; }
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
    const onBridge = G.map?.cells?.[dest.cy * MAP_W + dest.cx] === CELL_BRIDGE;
    if (!onBridge && !isRoad(dest.cx, dest.cy) && !isStoryBridgeSurface(G.map, nx, nz)) {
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
          if (v.y > b.h - 0.25 || (b.rail && v.y + 1.45 <= b.baseY)) continue;
          const h = obbVsAABB(v.x, v.z, hw, hd, v.angle, b);
          if (!h) continue;
          v.x += h.nx * h.depth;
          v.z += h.nz * h.depth;
          surfaceY = undefined;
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
              kickVehicleModelImpact(v.modelMotion, impact);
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
  const c3 = v.angle === aNew ? c2 : Math.cos(v.angle);
  const s3 = v.angle === aNew ? s2 : Math.sin(v.angle);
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
    const hFL = surfaceHeightAt(v.x + c3 * halfL - rx3 * halfW, v.z + s3 * halfL - rz3 * halfW, v.y, roadId);
    const hFR = surfaceHeightAt(v.x + c3 * halfL + rx3 * halfW, v.z + s3 * halfL + rz3 * halfW, v.y, roadId);
    const hBL = surfaceHeightAt(v.x - c3 * halfL - rx3 * halfW, v.z - s3 * halfL - rz3 * halfW, v.y, roadId);
    const hBR = surfaceHeightAt(v.x - c3 * halfL + rx3 * halfW, v.z - s3 * halfL + rz3 * halfW, v.y, roadId);
    /* 车轮必须落地：车身原点就是接地高度（轮轴在下文 wR，轮胎外径随车型），
       所以 v.y 直接缓到四轮平均路面高度 —— 不减 0.04，也不加余量。
       残差夹 3 cm：斜坡上四轮平均与中心点本来就有几厘米差。 */
    /* restY 用**未夹取**的四角均值：车还要能爬上真正的坡 / 路缘坡道。
       倾角只用夹取后的高度 —— 车身应当跟随「路面」，不该被某个轮下的
       台阶细节（花坛、基座、桥唇、陡坎）整体掀起来：
       一侧轮压在 0.13 m 人行道上、另一侧在沥青上时，raw roll 只有约 4°，
       实测却会歪到 20–25°，说明某个角采到了比路缘高得多的东西。 */
    const mean = (hFL + hFR + hBL + hBR) * 0.25;
    surfaceY ??= surfaceHeightAt(v.x, v.z, v.y, roadId);
    const restY = Math.max(surfaceY, mean);
    v.y = clamp(damp(v.y, restY, 14, dt), restY - 0.03, restY + 0.03);
    /* 拟合平面 → 剔除偏离平面超过 MAX_CORNER_STEP 的角 → 重拟合。
       注意不能「夹到四角均值 ±0.12」：真实 15% 的纵坡在 3.7 m 轴距上
       两端就差 0.55 m，每角偏离均值 ±0.28 m，那样会把整条坡道也压平
       （实测 15% 纵坡只剩 3.7°）。偏离**平面**才是台阶细节的特征：
       真正的坡四角本来就在一个平面上，残差≈0；某个轮压在花坛/桥唇/
       陡坎上时，那个角的残差会是半米级。 */
    let dLong = ((hFL + hFR) - (hBL + hBR)) * 0.25 / halfL;
    let dLat = ((hFR + hBR) - (hFL + hBL)) * 0.25 / halfW;
    const predFL = mean + dLong * halfL - dLat * halfW;
    const predFR = mean + dLong * halfL + dLat * halfW;
    const predBL = mean - dLong * halfL - dLat * halfW;
    const predBR = mean - dLong * halfL + dLat * halfW;
    if (Math.abs(hFL - predFL) > MAX_CORNER_STEP || Math.abs(hFR - predFR) > MAX_CORNER_STEP ||
        Math.abs(hBL - predBL) > MAX_CORNER_STEP || Math.abs(hBR - predBR) > MAX_CORNER_STEP) {
      const cFL = clamp(hFL, predFL - MAX_CORNER_STEP, predFL + MAX_CORNER_STEP);
      const cFR = clamp(hFR, predFR - MAX_CORNER_STEP, predFR + MAX_CORNER_STEP);
      const cBL = clamp(hBL, predBL - MAX_CORNER_STEP, predBL + MAX_CORNER_STEP);
      const cBR = clamp(hBR, predBR - MAX_CORNER_STEP, predBR + MAX_CORNER_STEP);
      dLong = ((cFL + cFR) - (cBL + cBR)) * 0.25 / halfL;
      dLat = ((cFR + cBR) - (cFL + cBL)) * 0.25 / halfW;
    }
    /* 终值再夹一道：坡地上的极限倾角。重庆最陡的街约 15%（8.5°），
       俯仰留到 0.16 rad（9.2°）让陡坡读得出来；侧倾 0.12 rad（6.9°）
       —— 横坡不会有 15%，超过这个量只可能是轮下的台阶细节。 */
    const rawPitch = Math.atan2(dLong * 2 * halfL, 2 * halfL);
    const rawRoll = -Math.atan2(dLat * 2 * halfW, 2 * halfW);
    v.pitch = clamp(damp(v.pitch, rawPitch, 10, dt), -MAX_PITCH, MAX_PITCH);
    v.terrainRoll = clamp(damp(v.terrainRoll || 0, rawRoll, 10, dt), -MAX_ROLL, MAX_ROLL);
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

  updateVehicleVisual(v, dt, lat, longitudinalAccel, surfaceY);
  /* 引擎声由 main.js 渲染侧独占驱动（GTA 式按档位算转速）：本模块不再自动
     setEngine —— 两处每帧各写一次会让引擎音互相拉扯。audioApi() 仍保留给
     显式调用方 / 测试使用。 */
}

function updateVehiclePose(v, dt, lat, longitudinalAccel, surfaceY) {
  /* GTA IV 风格二阶弹簧阻尼悬架：
     玩家车辆启用欠阻尼弹簧（急刹点头回弹、过弯厚重外倾、坡顶起伏压缩），
     AI 车辆保留轻量一阶阻尼以节省每步 CPU。 */
  const latAccel = lat * Math.abs(v.speed);
  const suspension = PLAYER_HANDLING[v.type] || SEDAN_HANDLING;
  const targetPitch = clamp(longitudinalAccel * suspension.pitchGain, -suspension.pitchMax, suspension.pitchMax);
  if (v.driver === 'player') {
    const step = Math.min(dt, 0.05);
    const k = suspension.springK || 58;
    const d = suspension.springD || 9.2;
    v.pitchVel = (v.pitchVel || 0) + ((targetPitch - (v.loadPitch || 0)) * k - (v.pitchVel || 0) * d) * step;
    v.loadPitch = clamp((v.loadPitch || 0) + v.pitchVel * step, -suspension.pitchMax * 1.25, suspension.pitchMax * 1.25);

    if (v.type === 'moto') {
      const lean = clamp(-lat / 7.2 - (v.steerCur || 0) * 0.30, -0.44, 0.44);
      v.bodyRoll = damp(v.bodyRoll || 0, lean, 9.5, step);
    } else {
      const targetRoll = clamp(-latAccel * (suspension.rollGain || 0.0165), -(suspension.rollMax || 0.115), suspension.rollMax || 0.115);
      v.rollVel = (v.rollVel || 0) + ((targetRoll - (v.bodyRoll || 0)) * (k * 0.82) - (v.rollVel || 0) * (d * 0.88)) * step;
      v.bodyRoll = clamp((v.bodyRoll || 0) + v.rollVel * step, -(suspension.rollMax || 0.115) * 1.2, (suspension.rollMax || 0.115) * 1.2);
    }
    /* 山城坡顶/桥缝垂直悬架压缩与回弹 */
    const curY = v.y ?? 0;
    const prevY = v._prevPoseY ?? curY;
    const vyDiff = (curY - prevY) / Math.max(step, 0.008);
    const prevVy = v._prevPoseVy ?? vyDiff;
    const ay = clamp((vyDiff - prevVy) / Math.max(step, 0.012), -18, 18);
    v._prevPoseY = curY;
    v._prevPoseVy = vyDiff;
    v.heaveVel = (v.heaveVel || 0) + (-ay * 0.0065 - (v.suspHeave || 0) * (k * 1.15) - (v.heaveVel || 0) * (d * 1.05)) * step;
    v.suspHeave = clamp((v.suspHeave || 0) + v.heaveVel * step, -0.075, 0.065);
  } else {
    v.loadPitch = damp(v.loadPitch || 0, targetPitch, suspension.pitchRate, dt);
    v.suspHeave = 0;
    if (v.type === 'moto') {
      const lean = clamp(-lat / 7.5 - (v.steerCur || 0) * 0.28, -0.44, 0.44);
      v.bodyRoll = damp(v.bodyRoll || 0, lean, 9, dt);
    } else {
      v.bodyRoll = damp(v.bodyRoll || 0, clamp(-latAccel * 0.012, -0.09, 0.09), 7, dt);
    }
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
  } else if (!v.destroyed && G.map && v.y - (surfaceY ?? surfaceHeightAt(v.x, v.z, v.y)) > 1.2) {
    v.upsideTimer = (v.upsideTimer || 0) + dt;
    if (v.upsideTimer > 1.2) { v.upsideTimer = 0; v.rightTimer = 3; }
  } else {
    v.upsideTimer = 0;
  }

  const y = vehicleModelRenderY(v.modelMotion, dt, v.speed, v.x, v.y, G.time) + (v.suspHeave || 0);
  v.mesh.position.set(v.x, y, v.z);
  const dmgRoll = v._dmgTilt || 0;
  v.mesh.rotation.set((v.bodyRoll || 0) + (v.terrainRoll || 0) + dmgRoll, -v.angle, v.pitch + v.loadPitch, 'YZX');
  applyVehicleDoorPose(v.mesh, v.doorSide, v.doorOpen);
}

/* ---------- 视觉：车轮正转、转向、刹车灯、警灯/雷达、排气管回火、刹车印 ---------- */
function updateVehicleVisual(v, dt, lat, longitudinalAccel, surfaceY) {
  if (!v.mesh) return;
  updateVehiclePose(v, dt, lat, longitudinalAccel, surfaceY);
  const steerAngle = (v.steerCur ?? v.steer) * 0.5;
  const fault = v.headlightFault || v.hp < 55;
  if (!updateVehicleModel(v.mesh, dt, v.speed, steerAngle, v.headlights, v.brakeLight, v.loadPitch || 0, v.bodyRoll || 0, v.suspHeave || 0, fault, G.time)) return;
  tickVehicleLOD(v);

  const sirenActive = v.sirenOn || (v.type === 'ambulance' && v.driver != null);
  updateVehicleModelAccessories(v.mesh, dt, sirenActive, G.time);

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
    if (!v._prevTireBuf) v._prevTireBuf = new Float64Array(4);
    const pt = v._prevTireBuf;
    if (v._hasPrevTire) {
      const dtx = ltx - pt[0], dtz = ltz - pt[1];
      if (dtx * dtx + dtz * dtz >= 0.1024) {
        const groundY = v.y ?? surfaceHeightAt(v.x, v.z);
        addSkidMark(pt[0], pt[1], ltx, ltz, groundY);
        if (wz > 0.05) addSkidMark(pt[2], pt[3], rtx, rtz, groundY);
        pt[0] = ltx; pt[1] = ltz; pt[2] = rtx; pt[3] = rtz;
      }
    } else {
      pt[0] = ltx; pt[1] = ltz; pt[2] = rtx; pt[3] = rtz;
      v._hasPrevTire = true;
    }
  } else {
    v._hasPrevTire = false;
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
   ============================================================ */

function isRoadIncident(o) {
  return o.destroyed || o.parked || o.roadblock || o.crewOut || (o.driver == null && Math.abs(o.speed) < 0.8);
}

function vehicleExtent(o, ux, uz) {
  const c = Math.cos(o.angle), s = Math.sin(o.angle);
  return (Math.abs(c * ux + s * uz) * o.len + Math.abs(c * uz - s * ux) * o.wid) * 0.5;
}

const forwardTraffic = { gap: 60, speed: 0 };

/** 沿当前行驶方向查前车及其速度。结果只在本次 AI 更新中使用。 */
function scanForwardTraffic(v) {
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  const lane = v.lane;
  let gap = 60, speed = 0;
  for (const o of G.vehicles) {
    if (o === v || o.expired) continue;
    const dx = o.x - v.x, dz = o.z - v.z;
    if (Math.abs(dx) > 26 || Math.abs(dz) > 26) continue;
    if (Math.abs(o.y - v.y) > 2.2) {
      // 同一段坡道或紧接着的同层车道，车身高度可以相差数米。
      const next = o.lane;
      if (o.driver !== 'ai' || !next ||
          !(next.seg === lane.seg || (next.from === lane.to && next.seg.layer === lane.seg.layer))) continue;
    }
    const ahead = dx * c + dz * s;
    const lateral = Math.abs(-dx * s + dz * c);
    if (ahead <= 0 || ahead > 26) continue;
    if (isRoadIncident(o)) {
      if (lateral > v.wid * 0.5 + vehicleExtent(o, -s, c) + 0.2) continue;
      const clearance = ahead - v.len * 0.5 - vehicleExtent(o, c, s);
      if (clearance < gap) { gap = clearance; speed = 0; }
      continue;
    }
    if (lateral > 3.4) continue;
    const d2 = dx * dx + dz * dz;
    if (d2 > 26 ** 2 || d2 < 0.05 ** 2 || ahead * ahead < d2 * 0.25) continue;
    // 横穿、对向车辆由路口和碰撞规则处理，避免两股车流互相锁住。
    if (Math.cos(o.angle) * c + Math.sin(o.angle) * s < 0.5) continue;
    const clearance = ahead - (v.len + o.len) * 0.5;
    if (clearance < gap) {
      gap = clearance;
      speed = Math.max(0, o.vx * c + o.vz * s);
    }
  }
  forwardTraffic.gap = gap;
  forwardTraffic.speed = speed;
  return forwardTraffic;
}

/* ---------------- 路口「不堵箱」 ---------------- */

/** 检查出口头段，停车与事故按车身横截面判断是否占道。 */
function exitObstruction(v, net, lane) {
  const length = v.len + 6;
  let queue = null;
  for (const o of G.vehicles) {
    if (o === v || o.expired) continue;
    const incident = isRoadIncident(o);
    if (!incident && (o.boxBlocked || Math.abs(o.speed) >= 0.8)) continue;
    const dx = o.x - lane.ax, dz = o.z - lane.az;
    if (dx * dx + dz * dz > 24 ** 2) continue;
    const point = net.laneProject(lane, o.x, o.z);
    const along = point.t * lane.length;
    const end = incident ? vehicleExtent(o, point.ux, point.uz) : 0;
    const width = incident ? v.wid * 0.5 + vehicleExtent(o, -point.uz, point.ux) + 0.2 : 3.4;
    if (along < -end || along > length + end || Math.abs(point.off) > width) continue;
    if (Math.abs(o.y - surfaceHeightAt(point.x, point.z, v.y, lane.seg?.road?.id)) > 2.2) continue;
    if (incident) return o;
    queue ??= o;
  }
  return queue;
}

function alternateExit(v, net, lane, blocked) {
  for (const option of net.laneNext[lane.id] || []) {
    const target = option.isLink ? option.next : option;
    if (!target || target === blocked || option.noTraffic || option.uTurn || target.spur || laneBlocked(target)) continue;
    if (!exitObstruction(v, net, target)) return target;
  }
  return null;
}

function crossingDistance(v, net, lane, from, next, exit) {
  const reach = 26;
  const halfWidth = v.wid * 0.5 + 1.15;
  let gap = Infinity;
  for (const ped of G.npcs) {
    if (!ped.crossing || ped.dead || Math.abs(ped.x - v.x) > reach || Math.abs(ped.z - v.z) > reach) continue;
    let offset = -from;
    for (let path = lane; path && offset < reach; path = path === lane ? next : path === next ? exit : null) {
      const hit = net.laneProject(path, ped.x, ped.z);
      const along = hit.t * path.length;
      const ahead = offset + along;
      if (along >= -0.8 && along <= path.length + 0.8 && ahead > -0.4 && ahead < reach &&
          Math.abs(hit.off) < halfWidth && Math.abs(ped.y - surfaceHeightAt(hit.x, hit.z)) <= 2.2) {
        gap = Math.min(gap, ahead - v.len * 0.5 - 1.6);
        break;
      }
      offset += path.length;
    }
  }
  return gap;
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
  let k = 1;
  for (let i = 0; i <= n; i++) {
    let x, z;
    if (pts && cum) {
      const s = (i / n) * lane.length;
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
        if (b.rail) {
          const y = surfaceHeightAt(x, z, undefined, lane.seg?.road?.id);
          if (y + 1.45 <= b.baseY || y > b.h - 0.25) continue;
        }
        lane._blk = true;
        return lane._blk;
      }
    }
  }
  return lane._blk;
}

function bestNextLane(net, cur, allowFallback) {
  let best = null, bestScore = -Infinity;
  const options = net.laneNext[cur.id];
  if (!options) return null;
  for (const option of options) {
    const target = option.isLink ? option.next : option;
    if (!target || target.isLink) continue;
    if (!allowFallback && option.noTraffic) continue;
    if (target.spur || laneBlocked(target)) continue;   // 死胡同 / 压进楼里的路：交通车不去
    const straight = Math.cos(angleDiff(target.angle, cur.endAngle ?? cur.angle));
    const score = straight * 1.6 + rng() * 1.1;
    if (score > bestScore) { bestScore = score; best = target; }
  }
  return best;
}

function reverseLane(net, lane) {
  if (lane.reverseId === null) return null;
  if (lane.reverseId !== undefined) return net.lanes[lane.reverseId];
  return net.lanes.find((other) => other.seg === lane.seg && other.dir !== lane.dir);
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
  const endDeg = net.nodes[from.to]?.deg || 0;
  if (endDeg <= 1) {
    /* 已经开进死胡同（生成在这条路上 / 被撞进来）：只能掉头出去。
       掉头走的是 roadnet 给的那条掉头连接段（半径 2.5 m 的半圆），
       而且必须龟速 —— 这是唯一允许走掉头弧的情形。 */
    const uLink = net.laneNext[from.id]?.find((l) => l.isLink && l.uTurn);
    const uLane = uLink ? uLink.next : reverseLane(net, from);
    v.trip = uLane ? { route: [uLane], idx: 0 } : null;
    return;
  }
  const want = 3 + Math.floor(rng() * 4);       // 3..6 段
  let route;
  let cur = from;
  for (let k = 0; k < want; k++) {
    // 偏好直行（cos 越大越可能），再加一点随机
    const best = bestNextLane(net, cur, false);
    if (!best) break;
    (route ??= []).push(best);
    cur = best;
  }
  /* 一段都排不出来（例如整条路口都只通向死胡同）：退到「随便能开出去的那条」。
     单段行程是合法的 —— 最后一步允许是掉头，总比原地滑出车道强。 */
  if (!route) {
    const next = bestNextLane(net, from, true) || reverseLane(net, from);
    if (next) route = [next];
  }
  v.trip = route ? { route, idx: 0 } : null;
}

/**
 * 推进行程：当前车道走完后换下一条；行程空了就重新规划。
 * 返回当前应当在的车道（可能与 v.lane 相同）。
 */
function advanceTrip(v, net) {
  if (!v.lane) return adoptLane(v, net) ? v.lane : null;
  if (v.lane.isLink && v.lane.next) {
    // 急弯会再次经过入口附近，驶到出口横截面后才切换车道。
    const next = v.lane.next;
    const dx = v.x - next.ax, dz = v.z - next.az;
    const distance2 = dx * dx + dz * dz;
    if (distance2 > (v.lane.length + 5) ** 2) return adoptLane(v, net, true) ? v.lane : null;
    if (distance2 > 2.5 ** 2) return v.lane;
    const alongExit = dx * Math.cos(next.angle) + dz * Math.sin(next.angle);
    if (alongExit < -0.10) return v.lane;
    if (v.trip?.route[v.trip.idx] === next) v.trip.idx++;
    v.lane = next;
    return next;
  }
  const proj = net.laneProject(v.lane, v.x, v.z);
  const p = proj.t;
  const off = Math.abs(proj.off);
  if (v.boxBlocked && !v.lane.isLink && p >= 0 && p < 1 && off < 3.5) return v.lane;
  /* 死胡同车道的尽头只有一条掉头弧：车会顶着弯道口排队，永远吃不满到 98%
     （实测卡在 p≈0.87、还开始倒车）。这类车道在 80% 就交棒，把最后 20%
     留给掉头弧本身 —— 早点进弧，车才不会在尽头反复起步/倒车。 */
  const endAt = v.lane.spur ? 0.8 : 0.98;
  /* 走到车道终点前 2%（30 m 车道上是 0.6 m；远处 AI 车按 0.25 s 降频更新，
     一步能走好几米，必须提前换段，否则会冲过出口再回来找路），
     或（被撞 / 堵车推到）退到起点之前 —— 两种情况都说明车已经不在自己的
     车道上，必须重新接管，否则它会一直照着一条过期的中线开车。 */
  if (p < -0.02 || p > endAt) {
    /* 在本车道内等到真正到达出口才切段。若车在路口被横向挤出车道，
       允许重新找路，避免继续朝已在侧后方的旧出口开。 */
    if (p > 0.98 && p <= 1.1 && off <= 3.5 && distToPoint(v.x, v.z, v.lane.bx, v.lane.bz) > 2.0) return v.lane;
    /* 死胡同车道的唯一出路就是尽头那条掉头弧：这里不设「必须开到端点 2.5 m
       内」的护栏 —— 那个护栏是防「连接段↔出口车道」空转的，而掉头弧的起点
       就是本条车道的终点，车本来就该沿这条车道一直开到那里。设了护栏车会
       在 p≈0.88 反复起步/倒车（实测 40 s 都出不去）。 */
    if (v.lane.spur) {
      const uLink = (net.laneNext[v.lane.id] || []).find((l) => l.isLink && l.uTurn);
      if (uLink) { v.lane = uLink; v.trip = { route: [uLink.next], idx: 0 }; return uLink; }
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
        v.turnProgress = 0;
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

/** 连接段限速以半径和有效转向速度为准，为转向响应和侧滑留出余量。 */
function arcSpeed(spec, r, uTurn) {
  const v = r * spec.turn * 0.40;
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
function aiControl(v, dt, ctx, brakeForce, roadGrip) {
  const net = G.roadnet;

  /* 警车追捕：玩家脱离视线一段时间后失去目标，转为巡游 */
  if (v.isPolice && G.wanted > 0) {
    const p = ctx?.player || G.player;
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
  const along = lane.isLink ? Math.max(v.turnProgress || 0, clamp(proj.t * laneLen, 0, laneLen))
    : clamp(proj.t * laneLen, 0, laneLen);
  v.turnProgress = lane.isLink ? along : 0;
  const heading = Math.atan2(uz, ux);
  // laneProject 复用同一结果对象，出口和人行横道查询之前保留本车的偏移。
  const laneOff = proj.off;
  const headDiff = angleDiff(heading, v.angle);

  /* ---- 转向：前视点 + 横向纠偏 ----
     前视点沿「当前车道 → 路口连接段 → 出口车道」的折线取，而且不越过
     弧线的出口：连接段是路口里的圆弧，旧写法直接瞄准出口车道的起点，
     掉头时那个点在车身正后方，方向盘会在离路口 9 m 处就打死（实测甩到
     6~14 m 外）。先顺着车道开到弧的入口，上了弧再跟着弧走。 */
  /* 前视点：越短越早转向，车头贴住车道中线。
     车越长要越早转 —— 原来固定 6 m 起、18 m 封顶，是按 4.4 m 轿车调的；
     换成 4.9 m 的长车后同样 18 m 的前视点在弯里已经转不过来，
     车尾扫出车道 4 m 以上。前视点按车长收一收即可，
     不用改转向增益（那会连累直线段的稳定性）。 */
  const look = clamp(6 + Math.abs(v.speed) * 0.55, 7, 18) * clamp(4.6 / Math.max(4.0, v.len), 0.62, 1.05);
  const remain = Math.max(0, laneLen - along);
  const nextRaw = v.trip && v.trip.idx < v.trip.route.length ? v.trip.route[v.trip.idx] : null;
  let nextLane = nextRaw?.isLink ? nextRaw.next : nextRaw;
  const endNode = lane.isLink ? null : net.nodes[lane.to];
  // Leave the full crossing clear even if a car stops on the downhill approach.
  const stopLine = endNode?.deg >= 3
    ? clamp((lane.seg.road?.widthMeters || 0) * 0.5 + 2, LANE_OFFSET + 1.5, Math.max(LANE_OFFSET + 1.5, laneLen - v.len * 0.5))
    : 1.2;
  const stopGap = remain - v.len * 0.5 - stopLine;
  // 先在停止线前确认持续的占道，再沿同一路网换到可用的出口。
  if (!lane.isLink && nextLane && remain < 22) {
    if (v.boxExit !== nextLane || G.time >= v.boxCheckAt) {
      const block = exitObstruction(v, net, nextLane);
      if (block !== v.boxObstacle) v.boxSince = G.time;
      v.boxObstacle = block;
      v.boxExit = nextLane;
      v.boxCheckAt = G.time + 0.25;
      if (block && isRoadIncident(block) && !v.isPolice && !v.escort && !v.isTailing && !v.isFleeing &&
          stopGap > -1 && G.time - v.boxSince >= 1.5) {
        const detour = alternateExit(v, net, lane, nextLane);
        if (detour) {
          nextLane = detour;
          v.trip = { route: [detour], idx: 0 };
          v.boxExit = detour;
          v.boxObstacle = null;
        }
      }
      v.boxBlocked = !!v.boxObstacle;
    }
  } else {
    v.boxExit = null;
    v.boxObstacle = null;
    v.boxBlocked = false;
  }
  const boxBlocked = v.boxBlocked;
  const link = lane.isLink || !nextLane ? null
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
  const headingMix = lane.isLink ? 0 : clamp(Math.abs(laneOff) / 6, 0, 0.5);
  const want = aimAngle + angleDiff(heading, aimAngle) * headingMix;
  const diff = angleDiff(want, v.angle);
  const crossTrack = Math.abs(laneOff) < 0.15 ? 0 : laneOff;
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
  /* 到红灯停止线还剩多少米（Infinity = 前方没有红灯，不受限制）。
     下面「蠕行回正」要用它：红灯前 6 m 内绝不许蠕行进路口。 */
  let redStopGap = Infinity;
  if (endNode && endNode.deg >= 3 && !net.isGreen(endNode, lane.seg.axis, G.time)) {
    redStopGap = stopGap;
    /* 已经越过停止线就不要再刹了 —— 车头已经在路口里，停下来会挡住
       横向车流，也会把「车停路口中央」的样子做出来。让它先过去。 */
    if (stopGap > -1.0) {
      const allow = Math.sqrt(2 * brakeForce * 0.6 * Math.max(0, stopGap));
      target = Math.min(target, allow);
    }
  }
  if (boxBlocked) target = Math.min(target, Math.sqrt(2 * brakeForce * 0.6 * Math.max(0, stopGap)));
  const pedGap = crossingDistance(v, net, lane, along, lane.isLink ? lane.next : (link || nextLane), link ? nextLane : null);
  if (pedGap < Infinity) {
    target = Math.min(target, Math.sqrt(2 * brakeForce * 0.42 * Math.max(0, pedGap)));
  }

  const turn = nextLane ? Math.abs(angleDiff(nextLane.angle, lane.endAngle ?? heading)) : 0;
  if (link && Number.isFinite(link.radius)) {
    const cornerSpeed = arcSpeed(v.spec, link.radius, link.uTurn) * roadGrip;
    const allow = Math.sqrt(cornerSpeed * cornerSpeed + 2 * brakeForce * 0.55 * Math.max(0.5, remain));
    target = Math.min(target, allow);
  } else if (!lane.isLink && turn > 0.15) {
    const cornerSpeed = arcSpeed(v.spec, turn > 2.5 ? 2.5 : 3.5, turn > 2.5) * roadGrip;
    target = Math.min(target, Math.sqrt(cornerSpeed * cornerSpeed + brakeForce * 1.1 * Math.max(0.5, remain)));
  }
  if (Math.abs(headDiff) > 0.9) target = Math.min(target, 6);   // 车头还没对准：慢点
  /* 路口连接段是圆弧：能稳住的速度由半径决定。
     直穿路口的直线连接段半径无穷大，不需要限速。 */
  if (lane.isLink) {
    const r = lane.radius;
    target = Number.isFinite(r)
      ? Math.min(target, arcSpeed(v.spec, r, lane.uTurn) * roadGrip)
      : Math.min(target, 10);
  }
  /* 标记「需要全速仿真」：远处的车在这些情形下不能降频（见 updateVehicle 的 LOD）
       · 正在走路口连接段（弧半径只有 2.5–3.5 m）；
       · 30 m 内要进弯；
       · 已经明显离开车道 —— 降频时一步 0.1 s 的转向积分会把回正打成绕圈
         （实测在直线段上绕到 4.7 m 外），全速更新才能收敛回来。 */
  v.hot = lane.isLink
    || pedGap < Infinity || boxBlocked
    || Math.abs(laneOff) > 1.0
    || (turn > 0.3 && remain < 30);

  /* ---- 前车避让 ---- */
  const { gap, speed: leadSpeed } = scanForwardTraffic(v);
  if (gap < 26) {
    const followGap = 3 + leadSpeed * 0.45;
    const safeSpeed = Math.sqrt(leadSpeed * leadSpeed + brakeForce * 1.3 * Math.max(0, gap - 3));
    target = Math.min(target, safeSpeed, Math.max(0, leadSpeed + (gap - followGap) * 2.2));
    if (gap < 12) v.hot = true;
  }

  const cur = Math.abs(v.speed);

  /* ---- 被挤偏的停车排队车：蠕行回正 ----
     排队时 target≈0 → 没有轮速 → 转向项积分不动。被 resolveVehicleCollisions
     顶偏 2 m 的车就会一直歪在车道外，直到队伍偶然动起来（线上实测 2.4 m）。
     GTA 里被蹭歪的车会一边慢慢往前蹭一边把车头摆回来，这里照做：
     满足条件的静止车以 1.6 m/s 蠕行，走同一套转向 + 横向回正。
     进入条件：几乎停住、偏出 0.9 m 以上、前方 8 m 内没车（蠕行不会把跟车
     距离压到 6 m 以内）、不在路口连接段里、红灯停止线前至少 6 m。
     退出：回到 0.35 m 内、或任一条件不成立。每段最多连蹭 4 s，之后冷却 2 s。 */
  const offAbs = Math.abs(laneOff);
  const creepWant = offAbs > (v.creepOn ? 0.35 : 0.9);
  const creepClear = gap > 8 && !lane.isLink && !boxBlocked && pedGap === Infinity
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
  v.unstick = boxBlocked || pedGap < Infinity ? 0 : Math.max(0, (v.unstick || 0) - dt);
  if (v.unstick > 0) {
    const revNow = v.speed < 0 ? -v.speed : 0;          // 当前倒车速度（正数）
    v.throttle = revNow > UNSTICK_REV_SPEED ? 0 : -0.55;
    v.brake = revNow > UNSTICK_REV_SPEED + 0.6 ? 0.5 : 0;
    // 目标：沿车道往回走（航向 = 车道方向 + π），倒车时转向取反
    const backWant = normAngle(heading + Math.PI);
    const backDiff = angleDiff(backWant, v.angle);
    const backCross = Math.abs(laneOff) < 0.15 ? 0 : laneOff;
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
 * 由 spawnTraffic 定期调用，按数量封顶和补车间隔逐辆补齐。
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
    if (seg.road?.bridge) continue;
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
    if (!isDrivableAt(x, z, true)) continue;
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

export function spawnTraffic(target = 10, spawnLimit = Infinity) {
  if (spawnLimit <= 0) return;
  const p = G.player;
  const parked = maintainParkedCars(p, PARKED_MAX);

  const net = G.roadnet;
  if (!net?.lanes?.length) return;

  const limit = clamp(target | 0, 0, MAX_TRAFFIC);
  let alive = 0;
  for (const v of G.vehicles) if (v.driver === 'ai' && !v.destroyed && !v.expired) alive++;
  if (alive > limit && p) {
    // 每轮只回收一辆远离镜头的普通车，车流随时段和通缉缓慢变稀。
    for (let i = G.vehicles.length - 1; i >= 0; i--) {
      const v = G.vehicles[i];
      if (v.driver !== 'ai' || v.destroyed || v.expired || v.isPolice ||
          v.isFleeing || v.isTailing || v.isTarget || v.isCriminal || v.escort) continue;
      const dx = v.x - p.x, dz = v.z - p.z;
      if (dx * dx + dz * dz < 55 ** 2 || isInViewFrustum(v.x, v.z)) continue;
      removeVehicle(v);
      break;
    }
  }
  const room = Math.min(limit - alive, spawnLimit - Number(!!parked));
  if (room <= 0) return;

  // Use the geometry near the player, including the near end of a long lane.
  // Keep newly spawned traffic inside the radius used by despawnFarVehicles.
  const near = trafficLanes;
  const local = p ? net.lanesWithin(p.x, p.z, TRAFFIC_SPAWN_RADIUS, near) : net.lanes;
  let eligible = 0;
  for (const lane of local) {
    if (lane.spur || laneBlocked(lane)) continue;
    near[eligible++] = lane;
  }
  near.length = eligible;
  if (!eligible) return;

  let spawned = 0;
  const maxTry = room * 12;
  for (let attempt = 0; attempt < maxTry && spawned < room; attempt++) {
    const lane = near[randInt(rng, 0, near.length - 1)];
    let lo = lane.length * 0.15, hi = lane.length * 0.85;
    if (p) {
      const center = clamp(net.laneProject(lane, p.x, p.z).t * lane.length, lo, hi);
      lo = Math.max(lo, center - 60);
      hi = Math.min(hi, center + 60);
    }
    const s = randRange(rng, lo, hi);
    const t = s / lane.length;
    const aim = lanePointAt(lane, s);
    const x = aim.x, z = aim.z;
    const ahead = lanePointAt(lane, Math.min(lane.length, s + 2));
    const angle = Math.atan2(ahead.z - z, ahead.x - x);
    if (p) {
      const d2 = (x - p.x) ** 2 + (z - p.z) ** 2;
      if (d2 < 12 ** 2 || d2 > TRAFFIC_SPAWN_RADIUS ** 2) continue;
    }
    if (!isDrivableAt(x, z, true)) continue;
    const y = surfaceHeightAt(x, z, undefined, lane.seg?.road?.id);
    // 别叠在别的车上
    let crowded = false;
    for (const o of G.vehicles) {
      if (o.destroyed || Math.abs(o.y - y) > 2.2) continue;
      if (Math.hypot(o.x - x, o.z - z) < 5.5) { crowded = true; break; }
    }
    if (crowded) continue;

    const v = createVehicle(pick(rng, TRAFFIC_TYPES), x, z, angle, { driver: 'ai', y });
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

function settleVehicleCollision(v) {
  let dy = 0;
  if (G.map) {
    const restY = groundRestY(v), oldY = v.y;
    v.y = clamp(oldY, restY - 0.03, restY + 0.03);
    dy = v.y - oldY;
  }
  if (v.mesh) {
    const p = v.mesh.position;
    p.set(v.x, p.y + dy, v.z);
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
      // 车被顶开后，物理和网格都跟到新位置，保留原来的车身抖动。
      settleVehicleCollision(a);
      settleVehicleCollision(b);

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
          if (impact > 6.5) {
            a.headlightFault = true; b.headlightFault = true;
            if (!a._dmgTilt) a._dmgTilt = ((a.angle % 2) > 1 ? 1 : -1) * 0.024;
            if (!b._dmgTilt) b._dmgTilt = ((b.angle % 2) > 1 ? 1 : -1) * 0.024;
          }
          kickVehicleModelImpact(a.modelMotion, impact * wa);
          kickVehicleModelImpact(b.modelMotion, impact * wb);
          /* GTA IV 撞击悬架余震：重撞时触发车身弹簧俯仰/侧倾抖动 */
          if (a.driver === 'player') {
            a.pitchVel = (a.pitchVel || 0) - clamp(impact * wa * 0.045, 0, 0.35);
            a.rollVel = (a.rollVel || 0) + (h.nx * Math.sin(a.angle) - h.nz * Math.cos(a.angle)) * clamp(impact * 0.04, 0, 0.35);
          }
          if (b.driver === 'player') {
            b.pitchVel = (b.pitchVel || 0) - clamp(impact * wb * 0.045, 0, 0.35);
            b.rollVel = (b.rollVel || 0) - (h.nx * Math.sin(b.angle) - h.nz * Math.cos(b.angle)) * clamp(impact * 0.04, 0, 0.35);
          }
          if (a.driver === 'player' || b.driver === 'player') {
            G.camShake = Math.max(G.camShake || 0, clamp(impact * 0.025, 0.10, 0.45));
          }
        }
        if (impact > 2.2 && (a.crashCd || 0) <= 0 && (b.crashCd || 0) <= 0) {
          const dmg = impact * 1.9;
          a.hp -= dmg * 0.55; b.hp -= dmg * 0.55;
          a.crashCd = b.crashCd = 0.3;
          sfx('crash', { volume: clamp(impact / 14, 0.25, 1) });
          emitSparks((a.x + b.x) / 2, ((a.y ?? 0) + (b.y ?? 0)) * 0.5 + 0.85, (a.z + b.z) / 2, h.nx, h.nz, impact);
          if (a.hp <= 0 && !a.destroyed) detonateVehicle(a);
          if (b.hp <= 0 && !b.destroyed) detonateVehicle(b);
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
    const far = (v.x - p.x) ** 2 + (v.z - p.z) ** 2 > TRAFFIC_DESPAWN_RADIUS ** 2;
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
    disposeVehicleModel(v.mesh);
    v.mesh = null;
  }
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

