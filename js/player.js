/* ============================================================
   player.js — 玩家角色：第三人称移动、瞄准、射击、上下车
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, resolveCollisions, worldToCell, isDrivable, terrainHeightAt, surfaceHeightAt, slopeAt } from './state.js';
import { clamp, damp, dampAngle } from './core.js';
import { loftY, roundedBox, mergeGeos } from './shapes.js';
import { circleVsOBB } from './physics.js';
import { panicPedsAround } from './npc.js';
import { createFootGait, poseGroundedFeet, releaseFootContacts, HIP_HEIGHT, THIGH_LENGTH, SHIN_LENGTH } from './world/locomotion.js';

const PLAYER_RADIUS = 0.38;
/** 可攀爬的最大坡度（rise/run）：tan(50°) ≈ 1.19，再陡就走不上去 */
const MAX_SLOPE = 1.19;
const WALK_SPEED = 4.2;
const RUN_SPEED = 8.0;
const AIM_SPEED_MUL = 0.62;
const _camFwd = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _aimNdc = new THREE.Vector2();
const _aimRay = new THREE.Raycaster();
const _riderHeading = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI * 0.5);

/** 武器定义 */
export const WEAPONS = {
  fists:   { name: '拳头',     dmg: 8,  rate: 0.35, range: 2.6, spread: 0,   auto: false, ammo: null, sfx: 'shot_smg' },
  pistol:  { name: '手枪',     dmg: 26, rate: 0.22, range: 60,  spread: 0.035, auto: false, ammo: 'pistol', sfx: 'shot' },
  smg:     { name: '冲锋枪',   dmg: 16, rate: 0.075, range: 48, spread: 0.075, auto: true,  ammo: 'smg', sfx: 'shot_smg' },
  shotgun: { name: '霰弹枪',   dmg: 12, rate: 0.85, range: 26,  spread: 0.16, auto: false, ammo: 'shotgun', sfx: 'shot' },
  rifle:   { name: '步枪',     dmg: 22, rate: 0.11, range: 70,  spread: 0.045, auto: true, ammo: 'rifle', sfx: 'shot_smg' },
  sniper:  { name: '狙击枪',   dmg: 85, rate: 1.2,  range: 200, spread: 0,     auto: false, ammo: 'sniper', sfx: 'shot' },
};

/* ---------- 翻滚（Ctrl）：4 米闪避，前 0.25 秒走 80% ---------- */
export const ROLL_DURATION = 0.42;
export const ROLL_COOLDOWN = 1.1;
const ROLL_DISTANCE = 4.0;
const ROLL_FAST_T = 0.25;
const ROLL_FAST_SHARE = 0.8;

/** 翻滚累计位移（米）：0.25 秒走完 3.2 米，剩下的 0.8 米二次减速 */
export function rollDistanceAt(t) {
  if (!(t > 0)) return 0;
  if (t <= ROLL_FAST_T) return (t / ROLL_FAST_T) * (ROLL_DISTANCE * ROLL_FAST_SHARE);
  const k = Math.min(1, (t - ROLL_FAST_T) / (ROLL_DURATION - ROLL_FAST_T));
  return ROLL_DISTANCE * ROLL_FAST_SHARE + ROLL_DISTANCE * (1 - ROLL_FAST_SHARE) * (1 - (1 - k) * (1 - k));
}

/**
 * 开始翻滚。已在车上 / 正在翻滚 / 冷却中 → 忽略（返回 false）。
 * @param {object} p  玩家
 * @param {number} dx 方向 X（未归一化）
 * @param {number} dz 方向 Z（未归一化）
 */
export function startRoll(p, dx, dz) {
  if (!p || p.inVehicle || p.roll || (p.rollCd || 0) > 0) return false;
  const len = Math.hypot(dx, dz);
  const nx = len > 1e-6 ? dx / len : Math.sin(p.angle || 0);
  const nz = len > 1e-6 ? dz / len : Math.cos(p.angle || 0);
  p.roll = { t: 0, dur: ROLL_DURATION, dirX: nx, dirZ: nz };
  p.rollCd = ROLL_COOLDOWN;
  p.angle = p.aimAngle = Math.atan2(nx, nz);
  return true;
}

/**
 * 推进翻滚计时，返回这一步应该位移的距离（米）。翻滚结束时清空 p.roll。
 * 位移本身由调用方（updatePlayer / 测试）带碰撞地应用。
 */
export function stepRoll(p, dt) {
  if (!p || !p.roll) return 0;
  const r = p.roll;
  const t0 = r.t;
  const t1 = Math.min(r.dur, t0 + dt);
  const d = rollDistanceAt(t1) - rollDistanceAt(t0);
  r.t = t1;
  p.rollVisual = t1 / r.dur;
  if (t1 >= r.dur) p.roll = null;
  return d;
}

export function createPlayer() {
  const group = new THREE.Group();
  const rig = new THREE.Group();
  const upper = new THREE.Group();
  upper.position.y = HIP_HEIGHT;
  rig.add(upper);
  group.add(rig);

  /* 真实比例：身高 1.8 米。
     髋 0.90 / 胸 1.30 / 肩 1.45 / 头顶 1.78 */

  /* 材质：布料粗糙度接近 0.92，皮肤 0.62；全部带一点点自发光，
     夜里不会变成纯黑剪影。金属度一律压到 0.2 以下（无环境贴图保证）。
     明度分层（白天在深色沥青 / 亮楼面之间都要读得出来）：
       夹克 0x33405c（中蓝） > 马甲 0x27324a（暗） ≈ 裤子 0x242a37 > 靴子 0x4a3a2e（暖） */
  const mSkin = new THREE.MeshStandardMaterial({
    color: 0xe2a878, roughness: 0.62, metalness: 0, emissive: 0x0a0a0d,
  });
  const mJacket = new THREE.MeshStandardMaterial({
    color: 0x33405c, roughness: 0.85, metalness: 0.08, emissive: 0x090b12,
  });
  const mVest = new THREE.MeshStandardMaterial({
    color: 0x27324a, roughness: 0.82, metalness: 0.10, emissive: 0x0a0d16,
  });
  /* 青蓝赛博微光滚边：低调机能风，替代刺眼荧光黄 */
  const mStripe = new THREE.MeshStandardMaterial({
    color: 0x28c7d8, roughness: 0.42, metalness: 0.12, emissive: 0x165e6b, emissiveIntensity: 0.9,
  });
  const mPants = new THREE.MeshStandardMaterial({
    color: 0x242a37, roughness: 0.90, metalness: 0, emissive: 0x08090e,
  });
  const mShoe = new THREE.MeshStandardMaterial({
    color: 0x4a3a2e, roughness: 0.85, metalness: 0, emissive: 0x0a0a0d,
  });
  const mHair = new THREE.MeshStandardMaterial({
    color: 0x1b171f, roughness: 0.75, metalness: 0, emissive: 0x0a0a0d,
  });
  const mTrim = new THREE.MeshStandardMaterial({
    color: 0x1b1d27, roughness: 0.72, metalness: 0.03, emissive: 0x0a0a0d,
  });
  const mWhite = new THREE.MeshStandardMaterial({
    color: 0xe6eaf2, roughness: 0.35, metalness: 0, emissive: 0x0a0a0d,
  });
  const mMetal = new THREE.MeshStandardMaterial({
    color: 0x3b4252, roughness: 0.32, metalness: 0.65, emissive: 0x06080c,
  });
  const mLeather = new THREE.MeshStandardMaterial({
    color: 0x1a161e, roughness: 0.68, metalness: 0.08, emissive: 0x07060a,
  });
  const mInner = new THREE.MeshStandardMaterial({
    color: 0x39445e, roughness: 0.88, metalness: 0.02, emissive: 0x090b12,
  });
  /* 眼窝：比皮肤深一档的棕色，用来做"凹陷" */
  const mSocket = new THREE.MeshStandardMaterial({
    color: 0x744732, roughness: 0.8, metalness: 0, emissive: 0x0a0a0d,
  });
  const mEye = new THREE.MeshStandardMaterial({
    color: 0x16161e, roughness: 0.3, metalness: 0, emissive: 0x0a0a0d,
  });

  /* 按材质分桶：同材质的零件最后合并成一个 mesh，draw call = 材质数 */
  const buckets = new Map();
  const put = (mat, geo, t) => {
    if (t) {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(t.x || 0, t.y || 0, t.z || 0),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(t.rx || 0, t.ry || 0, t.rz || 0)),
        new THREE.Vector3(t.sx ?? 1, t.sy ?? 1, t.sz ?? 1)
      );
      geo.applyMatrix4(m);
    }
    const list = buckets.get(mat);
    if (list) list.push(geo); else buckets.set(mat, [geo]);
  };
  const flush = (parent) => {
    const out = [];
    for (const [mat, geos] of buckets) {
      const mesh = new THREE.Mesh(mergeGeos(geos), mat);
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      parent.add(mesh);
      out.push(mesh);
    }
    buckets.clear();
    return out;
  };

  /* --- 躯干：腰窄胸宽，肩头分两折收成斜面（正面看是溜肩而不是平顶） --- */
  put(mJacket, loftY([
    { y: 0.845, hw: 0.178, hd: 0.113 },
    { y: 0.940, hw: 0.160, hd: 0.103 },  // 收腰：比肩窄 30%
    { y: 1.020, hw: 0.162, hd: 0.105 },
    { y: 1.130, hw: 0.184, hd: 0.121 },
    { y: 1.250, hw: 0.206, hd: 0.136 },
    { y: 1.335, hw: 0.220, hd: 0.142 },  // 胸
    { y: 1.395, hw: 0.228, hd: 0.134 },  // 肩线最宽
    { y: 1.432, hw: 0.204, hd: 0.120 },  // 斜肩第一折
    { y: 1.462, hw: 0.152, hd: 0.104 },  // 斜肩第二折
    { y: 1.494, hw: 0.112, hd: 0.090 },  // 立领根部
  ], 20));

  /* 夹克下摆与双肩拼接片 */
  put(mLeather, loftY([
    { y: 0.842, hw: 0.182, hd: 0.117 },
    { y: 0.876, hw: 0.180, hd: 0.116 },
  ], 20));
  for (const side of [-1, 1]) {
    put(mLeather, roundedBox(0.115, 0.036, 0.145, 0.014, 2), {
      x: side * 0.165, y: 1.425, z: -0.005, rz: -side * 0.22,
    });
  }

  /* 内搭高领 + 赛博高立领 + 青色滚边。
     立领顶只到 1.500，上面留出 5 cm 脖子，下巴和领口之间不再糊成一块。 */
  put(mInner, loftY([
    { y: 1.380, hw: 0.090, hd: 0.075 },
    { y: 1.478, hw: 0.078, hd: 0.070 },
  ], 14));
  put(mJacket, loftY([
    { y: 1.436, hw: 0.108, hd: 0.092 },
    { y: 1.474, hw: 0.106, hd: 0.091 },
    { y: 1.500, hw: 0.112, hd: 0.096 },   // 立领口沿略外翻
  ], 14));
  put(mStripe, loftY([
    { y: 1.494, hw: 0.114, hd: 0.098 },
    { y: 1.504, hw: 0.114, hd: 0.098 },
  ], 14));

  /* 战术腰带 + 金属扣 + 左右工具腰包 */
  put(mLeather, loftY([
    { y: 0.935, hw: 0.178, hd: 0.118 },
    { y: 0.990, hw: 0.176, hd: 0.118 },
  ], 20));
  put(mMetal, roundedBox(0.064, 0.048, 0.022, 0.006, 2), { y: 0.962, z: 0.122 });
  put(mLeather, roundedBox(0.062, 0.110, 0.068, 0.012, 2), { x: -0.188, y: 0.935, z: 0.01 });
  put(mLeather, roundedBox(0.056, 0.095, 0.062, 0.012, 2), { x: 0.186, y: 0.940, z: -0.02 });

  /* 骨盆 */
  put(mPants, loftY([
    { y: 0.795, hw: 0.148, hd: 0.099 },
    { y: 0.860, hw: 0.161, hd: 0.106 },
    { y: 0.920, hw: 0.163, hd: 0.108 },
    { y: 0.970, hw: 0.157, hd: 0.104 },
  ], 18));

  /* 机能马甲 + 背部赛博标线 + 斜挎短波电台 */
  put(mVest, loftY([
    { y: 1.005, hw: 0.181, hd: 0.121 },
    { y: 1.120, hw: 0.197, hd: 0.133 },
    { y: 1.240, hw: 0.214, hd: 0.145 },
    { y: 1.350, hw: 0.228, hd: 0.148 },
  ], 20));
  put(mStripe, roundedBox(0.018, 0.24, 0.014, 0.004, 1), { x: 0, y: 1.22, z: -0.148 });
  put(mStripe, roundedBox(0.14, 0.016, 0.014, 0.004, 1), { x: 0, y: 1.33, z: -0.148 });
  put(mLeather, roundedBox(0.044, 0.48, 0.295, 0.012, 2), { x: 0.01, y: 1.19, z: 0.0, rz: -0.62 });
  put(mMetal, roundedBox(0.056, 0.115, 0.036, 0.008, 2), { x: -0.088, y: 1.255, z: 0.152, rz: 0.18 });
  put(mMetal, new THREE.CylinderGeometry(0.005, 0.006, 0.11, 6), { x: -0.108, y: 1.345, z: 0.152, rz: 0.18 });
  put(mStripe, new THREE.BoxGeometry(0.014, 0.014, 0.012), { x: -0.078, y: 1.292, z: 0.168 });

  /* 门襟 / 拉链：按背心前弧切成多段、段间重叠，避免露出黑色断口 */
  const placket = [
    [1.000, 0.127, 0.05], [1.060, 0.131, 0.117], [1.120, 0.138, 0.117],
    [1.180, 0.146, 0.117], [1.240, 0.153, 0.100], [1.300, 0.157, 0.020],
  ];
  for (const [y, z, rx] of placket) {
    put(mTrim, roundedBox(0.020, 0.086, 0.012, 0.005, 1), { y, z, rx });
  }

  /* 两个斜插口袋：深色袋口比袋盖更远也看得清 */
  for (const side of [-1, 1]) {
    put(mTrim, roundedBox(0.052, 0.070, 0.012, 0.006, 2), {
      x: side * 0.078, y: 0.912, z: 0.103, rz: side * 0.22,
    });
  }

  /* --- 夹克身份细节：拉链头 / 翻领边 / 脊柱战术骨节 / 胸挂扣 / 腰带挂具 / 右胯枪套 --- */
  /* 拉链头：门襟顶端的金属滑块 + 拉环 */
  put(mMetal, roundedBox(0.016, 0.030, 0.012, 0.004, 1), { y: 1.272, z: 0.168 });
  put(mMetal, roundedBox(0.010, 0.022, 0.008, 0.003, 1), { y: 1.248, z: 0.170, rx: 0.30 });
  /* 胸口战术插扣 + 背部脊柱机能骨节与微光信号条 */
  put(mMetal, new THREE.BoxGeometry(0.044, 0.026, 0.018), { x: 0.082, y: 1.268, z: 0.146, ry: 0.24 });
  for (let i = 0; i < 3; i++) {
    put(mMetal, new THREE.BoxGeometry(0.046, 0.028, 0.016), { x: 0, y: 1.18 + i * 0.058, z: -0.150 });
  }
  put(mStripe, new THREE.BoxGeometry(0.014, 0.014, 0.012), { x: 0, y: 1.38, z: -0.142 });
  /* 翻领：从立领向胸口收成 V 字的两条包边 */
  for (const side of [-1, 1]) {
    put(mTrim, roundedBox(0.014, 0.105, 0.010, 0.004, 1), {
      x: side * 0.058, y: 1.442, z: 0.128, rz: side * 0.34,
    });
  }
  /* 腰带挂具：金属环 + 短皮带，腰后多一点战术感 */
  put(mMetal, roundedBox(0.026, 0.034, 0.012, 0.005, 1), { x: 0.150, y: 0.952, z: 0.070, rz: 0.32 });
  put(mLeather, roundedBox(0.020, 0.090, 0.012, 0.004, 1), { x: 0.156, y: 0.902, z: 0.076, rz: 0.12 });
  /* 左肩臂章：皮革底布 + 两道青色斜纹（贴在肩前，随躯干转） */
  put(mLeather, roundedBox(0.088, 0.070, 0.016, 0.008, 2), {
    x: -0.152, y: 1.404, z: 0.100, ry: -0.55,
  });
  put(mStripe, new THREE.BoxGeometry(0.070, 0.010, 0.012), { x: -0.150, y: 1.412, z: 0.104, ry: -0.55, rz: 0.10 });
  /* 左胸识别标：整块青色 + 一颗亮钉 —— 上身唯一的高饱和焦点（不发光、不炫） */
  put(mStripe, roundedBox(0.074, 0.030, 0.012, 0.004, 1), { x: -0.100, y: 1.312, z: 0.138, ry: -0.25 });
  put(mWhite, new THREE.BoxGeometry(0.012, 0.012, 0.010), { x: -0.118, y: 1.312, z: 0.144, ry: -0.25 });
  /* 右胯枪套：皮革壳 + 固定带 + 金属按扣 */
  put(mLeather, roundedBox(0.074, 0.165, 0.064, 0.016, 2), { x: 0.180, y: 0.836, z: -0.022 });
  put(mLeather, roundedBox(0.080, 0.024, 0.070, 0.008, 2), { x: 0.180, y: 0.906, z: -0.022 });
  put(mMetal, roundedBox(0.020, 0.014, 0.010, 0.004, 1), { x: 0.180, y: 0.892, z: -0.056 });

  /* 脖子：从立领里伸出来，顶到下巴（1.548）里 1.8 cm */
  put(mSkin, new THREE.CylinderGeometry(0.052, 0.060, 0.104, 12), { y: 1.514 });

  /* 头：颅骨 + 下颌的连续放样。下巴 1.548、眼线 1.664、颅顶 1.798
     （头顶到下巴 0.25 m ≈ 身高 1/7.2，正面不显大头） */
  put(mSkin, loftY([
    { y: 1.548, hw: 0.050, hd: 0.056 },
    { y: 1.572, hw: 0.074, hd: 0.082 },   // 下颌
    { y: 1.598, hw: 0.085, hd: 0.094 },   // 脸颊
    { y: 1.630, hw: 0.093, hd: 0.100 },
    { y: 1.664, hw: 0.097, hd: 0.103 },   // 眼线
    { y: 1.702, hw: 0.095, hd: 0.101 },
    { y: 1.744, hw: 0.086, hd: 0.092 },
    { y: 1.782, hw: 0.062, hd: 0.066 },
    { y: 1.798, hw: 0.030, hd: 0.034 },   // 颅顶收口
  ], 20));

  /* 鼻子：上窄下宽的小楔子，稍微朝下 */
  put(mSkin, roundedBox(0.030, 0.048, 0.036, 0.012, 2), { y: 1.636, z: 0.096, rx: 0.12 });

  /* 眉骨：一条横向凸起，眼窝就落在它下面 */
  put(mSkin, roundedBox(0.112, 0.020, 0.028, 0.009, 2), { y: 1.686, z: 0.086 });

  /* 耳朵 */
  for (const side of [-1, 1]) {
    put(mSkin, new THREE.SphereGeometry(0.023, 8, 6), {
      x: side * 0.094, y: 1.646, z: -0.004, sx: 0.55, sy: 1, sz: 0.9,
    });
    /* 耳甲：深一档的皮肤色，侧脸不再是光板 */
    put(mSocket, new THREE.SphereGeometry(0.011, 6, 4), {
      x: side * 0.103, y: 1.646, z: -0.002, sx: 0.4, sy: 0.8, sz: 0.8,
    });
  }

  /* 颧骨 / 下颌线 / 鼻翼：近景下让脸有明暗结构 */
  for (const side of [-1, 1]) {
    put(mSkin, new THREE.SphereGeometry(0.019, 6, 4), {
      x: side * 0.058, y: 1.642, z: 0.076, sy: 0.62, sz: 0.72,
    });
    put(mSkin, roundedBox(0.016, 0.032, 0.020, 0.006, 1), {
      x: side * 0.061, y: 1.596, z: 0.060, rz: -side * 0.22,
    });
    put(mSocket, roundedBox(0.009, 0.008, 0.008, 0.003, 1), { x: side * 0.015, y: 1.628, z: 0.097 });
  }
  put(mSkin, roundedBox(0.052, 0.020, 0.020, 0.007, 1), { y: 1.566, z: 0.073 });

  /* 下唇：只做很小一块，大了会像胡子 */
  put(mSkin, roundedBox(0.036, 0.010, 0.016, 0.004, 2), { y: 1.588, z: 0.090 });

  /* 眼窝 + 眼白 + 瞳孔 + 左耳赛博通讯耳麦 */
  for (const side of [-1, 1]) {
    put(mSocket, new THREE.SphereGeometry(0.027, 10, 8), {
      x: side * 0.040, y: 1.667, z: 0.084, sy: 0.72, sz: 0.45,
    });
    put(mWhite, new THREE.SphereGeometry(0.019, 10, 8), {
      x: side * 0.040, y: 1.667, z: 0.087, sx: 1.1, sy: 0.78, sz: 0.55,
    });
    put(mEye, new THREE.SphereGeometry(0.012, 10, 8), {
      x: side * 0.040, y: 1.667, z: 0.092, sz: 0.65,
    });
  }
  put(mMetal, roundedBox(0.018, 0.044, 0.036, 0.008, 2), { x: -0.104, y: 1.648, z: 0.006 });
  put(mStripe, new THREE.BoxGeometry(0.008, 0.014, 0.014), { x: -0.112, y: 1.648, z: 0.012 });

  /* 嘴线 */
  put(mEye, roundedBox(0.040, 0.007, 0.014, 0.003, 2), { y: 1.600, z: 0.094 });

  /* 头发：后脑罩 + 束发扣 + 短马尾。
     颅顶压到 1.800（不再像一顶头盔），耳高处的发壳比耳廓窄 1.7 cm，耳朵露出来。 */
  put(mHair, loftY([
    { y: 1.552, hw: 0.066, hd: 0.052 },
    { y: 1.600, hw: 0.086, hd: 0.072 },
    { y: 1.648, hw: 0.090, hd: 0.088 },   // 耳朵高度：让位给耳廓
    { y: 1.700, hw: 0.100, hd: 0.096 },
    { y: 1.748, hw: 0.101, hd: 0.098 },
    { y: 1.788, hw: 0.090, hd: 0.084 },
    { y: 1.800, hw: 0.058, hd: 0.052 },
  ], 16), { z: -0.030 });
  put(mStripe, new THREE.CylinderGeometry(0.024, 0.024, 0.022, 10), { y: 1.635, z: -0.108, rx: Math.PI / 2 - 0.35 });
  /* 马尾：坐标以发扣（1.638 / -0.100）为原点，绕发扣向后下方垂。
     之前整束绕模型原点转 0.28 rad，被甩到脸前 0.22 m，成了浮空黑块。 */
  put(mHair, loftY([
    { y: 0.000, hw: 0.018, hd: 0.016 },
    { y: -0.055, hw: 0.034, hd: 0.026 },
    { y: -0.130, hw: 0.033, hd: 0.026 },
    { y: -0.210, hw: 0.016, hd: 0.014 },
  ], 10), { y: 1.638, z: -0.100, rx: 0.06 });

  /* 头顶盖：底边抬到 1.740，额头露出 5 cm */
  put(mHair, loftY([
    { y: 1.740, hw: 0.100, hd: 0.099 },
    { y: 1.770, hw: 0.096, hd: 0.095 },
    { y: 1.792, hw: 0.074, hd: 0.074 },
    { y: 1.802, hw: 0.042, hd: 0.044 },
  ], 16), { z: -0.004 });

  /* 刘海：六撮长度不齐的头发，做出不规则的额头线 */
  const fringe = [
    [-0.076, 1.748, 0.038, 0.055, 0.18],
    [-0.046, 1.755, 0.074, 0.066, -0.10],
    [-0.015, 1.746, 0.089, 0.048, 0.14],
    [0.017, 1.754, 0.089, 0.060, -0.16],
    [0.046, 1.746, 0.074, 0.046, 0.08],
    [0.077, 1.740, 0.038, 0.056, -0.20],
  ];
  for (const [x, y, z, h, rz] of fringe) {
    put(mHair, roundedBox(0.034, h, 0.030, 0.010, 2), { x, y, z, rz });
  }

  /* 碎发：四缕贴着颅顶收细的发绺（底粗顶细），不再是两根直板 */
  const locks = [
    [-0.082, 1.746, 0.050, 0.090, 0.42, 0.55],
    [-0.030, 1.764, 0.070, 0.088, -0.30, 0.28],
    [0.034, 1.768, 0.064, 0.090, 0.22, -0.26],
    [0.083, 1.742, 0.042, 0.086, -0.46, -0.50],
  ];
  for (const [x, y, z, len, rz, rx] of locks) {
    put(mHair, new THREE.CylinderGeometry(0.004, 0.013, len, 5), { x, y, z, rz, rx });
  }

  /* 鬓角：往后挪，别再盖住耳朵 */
  for (const side of [-1, 1]) {
    put(mHair, roundedBox(0.016, 0.050, 0.040, 0.007, 2), {
      x: side * 0.088, y: 1.694, z: 0.004, rz: side * 0.08,
    });
  }

  /* 眉毛：距离一拉开，就靠这两道深色横线读表情 */
  for (const side of [-1, 1]) {
    put(mHair, roundedBox(0.054, 0.015, 0.018, 0.005, 2), {
      x: side * 0.041, y: 1.690, z: 0.088, rz: -side * 0.10,
    });
  }

  /* 静态零件（躯干 / 头 / 脸 / 头发）先合成，之后每段肢体单独 flush，
     否则四肢会把根部的桶一起带走。 */
  const staticMeshes = flush(upper);
  for (const mesh of staticMeshes) mesh.position.y = -HIP_HEIGHT;
  const staticMesh = (mat) => staticMeshes.find((m) => m.material === mat);

  /* --- 腿：髋 / 膝两段，各自同材质合并 --- */
  const legs = [];
  for (const side of [-1, 1]) {
    const leg = new THREE.Group();
    leg.position.set(side * 0.088, HIP_HEIGHT, 0);
    rig.add(leg);

    /* 髋部 + 大腿 + 侧袋/大腿枪套 */
    put(mPants, new THREE.SphereGeometry(0.082, 10, 8), { sy: 1.05, sz: 0.95 });
    put(mPants, new THREE.CylinderGeometry(0.082, 0.070, THIGH_LENGTH, 12), { y: -THIGH_LENGTH * 0.5 });
    put(mTrim, roundedBox(0.026, 0.14, 0.11, 0.008, 2), { x: side * 0.076, y: -0.20, z: 0 });
    if (side > 0) {
      put(mLeather, new THREE.CylinderGeometry(0.079, 0.076, 0.035, 12), { y: -0.18 });
      put(mLeather, roundedBox(0.038, 0.145, 0.085, 0.010, 2), { x: 0.084, y: -0.18, z: 0.015 });
    }
    flush(leg);

    const knee = new THREE.Group();
    knee.position.y = -THIGH_LENGTH;
    leg.add(knee);

    /* 膝球 + 小腿 + 护膝 + 脚踝 */
    put(mPants, new THREE.SphereGeometry(0.068, 10, 8));
    put(mPants, new THREE.CylinderGeometry(0.068, 0.052, SHIN_LENGTH, 12), { y: -SHIN_LENGTH * 0.5 });
    put(mLeather, roundedBox(0.095, 0.095, 0.038, 0.016, 2), { y: -0.01, z: 0.062 });
    flush(knee);

    /* 靴子绕独立踝关节转动，坡面上脚掌能跟随地面。 */
    const ankle = new THREE.Group();
    ankle.position.y = -SHIN_LENGTH;
    knee.add(ankle);
    put(mShoe, roundedBox(0.142, 0.125, 0.16, 0.032, 2), { y: 0.010, z: 0.008 });
    put(mLeather, new THREE.BoxGeometry(0.148, 0.030, 0.168), { y: 0.048, z: 0.010 });
    put(mStripe, new THREE.BoxGeometry(0.056, 0.012, 0.014), { y: 0.048, z: 0.092 });
    put(mShoe, roundedBox(0.152, 0.095, 0.285, 0.038, 3), { y: -0.072, z: 0.052 });
    put(mLeather, roundedBox(0.158, 0.032, 0.294, 0.012, 2), { y: -0.110, z: 0.052 });
    put(mStripe, roundedBox(0.158, 0.010, 0.04, 0.003, 1), { y: -0.095, z: -0.088 });
    put(mShoe, new THREE.BoxGeometry(0.150, 0.012, 0.062), { y: -0.128, z: 0.132 });
    put(mShoe, new THREE.BoxGeometry(0.150, 0.012, 0.052), { y: -0.128, z: 0.024 });
    put(mShoe, new THREE.BoxGeometry(0.124, 0.020, 0.064), { y: -0.132, z: -0.062 });
    flush(ankle);

    legs.push(leg);
    leg.userData.knee = knee;
    leg.userData.ankle = ankle;
  }

  /* --- 手臂：肩 / 肘两段；手是压扁的楔形 + 拇指 --- */
  const arms = [];
  for (const side of [-1, 1]) {
    const arm = new THREE.Group();
    arm.position.set(side * 0.218, 1.40 - HIP_HEIGHT, 0);
    upper.add(arm);

    /* 肩球压扁一点藏进斜肩里，肩线交给躯干；上臂加粗到从正面能看见 */
    put(mJacket, new THREE.SphereGeometry(0.072, 10, 8), { y: -0.020, sy: 0.75 });
    put(mJacket, new THREE.CylinderGeometry(0.064, 0.052, 0.235, 12), { y: -0.128 });
    flush(arm);

    const elbow = new THREE.Group();
    elbow.position.y = -0.28;
    arm.add(elbow);

    /* 腕口与左腕赛博终端表带 */
    put(mJacket, new THREE.SphereGeometry(0.054, 10, 8), { y: 0.0 });
    put(mJacket, new THREE.CylinderGeometry(0.054, 0.048, 0.175, 12), { y: -0.095 });
    put(mTrim, new THREE.CylinderGeometry(0.054, 0.050, 0.036, 12), { y: -0.195 });
    if (side < 0) {
      put(mMetal, new THREE.CylinderGeometry(0.047, 0.046, 0.036, 10), { y: -0.228 });
      put(mMetal, new THREE.BoxGeometry(0.022, 0.095, 0.056), { x: -0.046, y: -0.145, z: 0 });
      put(mStripe, new THREE.BoxGeometry(0.022, 0.022, 0.012), { x: -0.044, y: -0.228, z: 0.012 });
      put(mStripe, new THREE.BoxGeometry(0.010, 0.064, 0.018), { x: -0.056, y: -0.145, z: 0.010 });
    }
    flush(elbow);

    /* 露指手套 + 皮肤手掌 */
    put(mLeather, loftY([
      { y: -0.214, hw: 0.039, hd: 0.027 },
      { y: -0.244, hw: 0.052, hd: 0.034 },
      { y: -0.292, hw: 0.051, hd: 0.033 },
    ], 10));
    put(mSkin, loftY([
      { y: -0.290, hw: 0.048, hd: 0.030 },
      { y: -0.338, hw: 0.040, hd: 0.025 },
      { y: -0.354, hw: 0.026, hd: 0.019 },
    ], 10));
    put(mSkin, roundedBox(0.028, 0.062, 0.030, 0.009, 2), {
      x: -side * 0.050, y: -0.270, z: 0.006, rz: side * 0.42,
    });
    flush(elbow);

    arms.push(arm);
    arm.userData.elbow = elbow;
  }

  /* --- 三把独立 3D 枪械模型（局部 +Z 为枪口前方） --- */
  const gun = new THREE.Group();
  const matGunDark = new THREE.MeshStandardMaterial({ color: 0x1c1f26, roughness: 0.36, metalness: 0.72, emissive: 0x06080b });
  const matGunGrip = new THREE.MeshStandardMaterial({ color: 0x16171d, roughness: 0.85, metalness: 0.06, emissive: 0x050507 });
  const matGunSteel = new THREE.MeshStandardMaterial({ color: 0x5c6475, roughness: 0.26, metalness: 0.82 });
  const matWood = new THREE.MeshStandardMaterial({ color: 0x4f301e, roughness: 0.72, metalness: 0.05 });
  const matOptic = new THREE.MeshBasicMaterial({ color: 0x3df0ff, toneMapped: false });

  const pistolModel = new THREE.Group();
  {
    const slide = new THREE.Mesh(new THREE.BoxGeometry(0.046, 0.042, 0.24), matGunSteel);
    slide.position.set(0, 0.024, 0.04);
    const frame = new THREE.Mesh(new THREE.BoxGeometry(0.042, 0.030, 0.21), matGunDark);
    frame.position.set(0, -0.006, 0.025);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.04, 8), matGunDark);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.022, 0.17);
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.038, 0.115, 0.052), matGunGrip);
    grip.position.set(0, -0.068, -0.045);
    grip.rotation.x = 0.22;
    const guard = new THREE.Mesh(new THREE.BoxGeometry(0.016, 0.028, 0.048), matGunDark);
    guard.position.set(0, -0.030, 0.018);
    const sight = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.012, 0.014), matOptic);
    sight.position.set(0, 0.049, 0.14);
    pistolModel.add(slide, frame, barrel, grip, guard, sight);
  }

  const smgModel = new THREE.Group();
  {
    const rec = new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.072, 0.28), matGunDark);
    rec.position.set(0, 0.022, 0.03);
    const shroud = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.028, 0.14, 10), matGunSteel);
    shroud.rotation.x = Math.PI / 2;
    shroud.position.set(0, 0.026, 0.23);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.06, 8), matGunDark);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.026, 0.32);
    const mag = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.155, 0.046), matGunDark);
    mag.position.set(0, -0.085, 0.11);
    mag.rotation.x = -0.18;
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.040, 0.115, 0.050), matGunGrip);
    grip.position.set(0, -0.065, -0.06);
    grip.rotation.x = 0.20;
    const foregrip = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.075, 0.034), matGunGrip);
    foregrip.position.set(0, -0.048, 0.20);
    const opticFrame = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.026, 0.052), matGunSteel);
    opticFrame.position.set(0, 0.070, 0.03);
    const opticDot = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.012, 0.054), matOptic);
    opticDot.position.set(0, 0.072, 0.03);
    const stock = new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.065, 0.13), matGunSteel);
    stock.position.set(0, 0.015, -0.16);
    smgModel.add(rec, shroud, barrel, mag, grip, foregrip, opticFrame, opticDot, stock);
    smgModel.visible = false;
  }

  const shotgunModel = new THREE.Group();
  {
    const rec = new THREE.Mesh(new THREE.BoxGeometry(0.060, 0.076, 0.24), matGunDark);
    rec.position.set(0, 0.018, 0.02);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.017, 0.42, 10), matGunSteel);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.034, 0.34);
    const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.36, 10), matGunDark);
    tube.rotation.x = Math.PI / 2;
    tube.position.set(0, 0.002, 0.31);
    const pump = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.17, 10), matWood);
    pump.rotation.x = Math.PI / 2;
    pump.position.set(0, 0.002, 0.26);
    const stock = new THREE.Mesh(new THREE.BoxGeometry(0.048, 0.095, 0.24), matWood);
    stock.position.set(0, -0.015, -0.20);
    stock.rotation.x = 0.14;
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.042, 0.10, 0.048), matGunGrip);
    grip.position.set(0, -0.058, -0.05);
    grip.rotation.x = 0.24;
    const bead = new THREE.Mesh(new THREE.BoxGeometry(0.010, 0.012, 0.014), matOptic);
    bead.position.set(0, 0.052, 0.54);
    shotgunModel.add(rec, barrel, tube, pump, stock, grip, bead);
    shotgunModel.visible = false;
  }

  // 步枪：直接复用冲锋枪网格（不加几何），只拉长枪身
  const rifleModel = smgModel.clone();
  rifleModel.scale.set(1, 1, 1.35);
  rifleModel.visible = false;

  // 狙击枪：更长的枪身 + 一个简易瞄准镜（共享冲锋枪几何，不加新材质）
  const sniperModel = smgModel.clone();
  sniperModel.scale.set(1, 1, 1.6);
  {
    const scope = new THREE.Mesh(new THREE.CylinderGeometry(0.020, 0.024, 0.14, 10), matGunDark);
    scope.rotation.x = Math.PI / 2;
    scope.position.set(0, 0.086, 0.04);
    const lens = new THREE.Mesh(new THREE.BoxGeometry(0.020, 0.020, 0.012), matOptic);
    lens.position.set(0, 0.086, 0.115);
    const mountA = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.030, 0.020), matGunSteel);
    mountA.position.set(0, 0.058, -0.01);
    const mountB = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.030, 0.020), matGunSteel);
    mountB.position.set(0, 0.058, 0.09);
    sniperModel.add(scope, lens, mountA, mountB);
  }
  sniperModel.visible = false;

  gun.add(pistolModel, smgModel, shotgunModel, rifleModel, sniperModel);
  gun.position.set(0, -0.30, 0.05);
  gun.rotation.x = Math.PI / 2;
  gun.visible = false;

  // 枪口多片星芒火光（开枪瞬间闪烁 45ms）
  const muzzleFlash = new THREE.Group();
  const mfMat = new THREE.MeshBasicMaterial({
    color: 0xffeba0, toneMapped: false, transparent: true, opacity: 0.96, depthWrite: false,
  });
  const mfCore = new THREE.Mesh(new THREE.SphereGeometry(0.032, 6, 5), new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
  const mfA = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.030, 0.030), mfMat);
  const mfB = new THREE.Mesh(new THREE.BoxGeometry(0.030, 0.22, 0.030), mfMat);
  const mfC = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.024, 0.14), mfMat);
  muzzleFlash.add(mfCore, mfA, mfB, mfC);
  muzzleFlash.position.set(0, 0.024, 0.19);
  muzzleFlash.visible = false;
  gun.add(muzzleFlash);

  // 挂到右手（肘组下面的手掌位置），跟着前臂一起动
  arms[1].userData.elbow.add(gun);

  group.traverse((o) => {
    if (o.isMesh) { o.castShadow = true; o.receiveShadow = false; }
  });

  // 随身照明：极柔和的近身暖白冷补光，避免主角头上顶着一团黄光斑
  const lamp = new THREE.PointLight(0xdceeff, 0.85, 18, 1.8);
  lamp.position.set(0, 2.2, 0);
  group.add(lamp);

  // 脚下光圈隐藏：保持写实第三人称观感
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.32, 0.48, 24),
    new THREE.MeshBasicMaterial({
      color: 0x3df0ff, transparent: true, opacity: 0.0,
      side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
    })
  );
  ring.visible = false;
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.03;
  ring.renderOrder = 2;
  group.add(ring);

  const p = {
    obj: group,
    rig, upper, footGait: createFootGait(),
    renderJoints: [rig, upper, ...legs.flatMap((leg) => [leg, leg.userData.knee, leg.userData.ankle]),
      ...arms.flatMap((arm) => [arm, arm.userData.elbow])],
    torso: staticMesh(mJacket), head: staticMesh(mSkin),
    hair: staticMesh(mHair), hairBack: staticMesh(mHair),
    arms, legs, gun,
    gunModels: { pistol: pistolModel, smg: smgModel, shotgun: shotgunModel, rifle: rifleModel, sniper: sniperModel },
    muzzleFlash, ring,
    x: 0, z: 0, y: 0,
    vx: 0, vz: 0, vy: 0,
    grounded: true,
    coyoteTimer: 0,
    landSquash: 0,
    ads: false,
    angle: 0,
    aimAngle: 0,
    aimHoldTimer: 0,
    muzzleFlashTimer: 0,
    radius: PLAYER_RADIUS,
    speed: 0,
    inVehicle: null,
    weapon: 'fists',
    fireCooldown: 0,
    hurtCooldown: 0,
    health: 100,
    armor: 0,
    alive: true,
    recoil: 0,
    punchTimer: 0,
    lastDamageAt: -99,
    roll: null,         // { t, dur, dirX, dirZ }：翻滚进行中
    rollCd: 0,
    rollVisual: 0,
  };

  group.userData.player = p;
  return p;
}

/** 让玩家出现在世界某点 */
export function placePlayer(p, x, z) {
  p.x = x; p.z = z; p.vx = 0; p.vz = 0; p.vy = 0;
  p.y = surfaceHeightAt(x, z);
  p.grounded = true;
  p.aimAngle = p.angle;
  p.speed = 0;
  p.obj.position.set(x, p.y, z);
  p.obj.rotation.set(0, p.angle, 0, 'YXZ');
  releaseFootContacts(p.footGait);
  p.footGait.blend = 0;
  p.footGait.run = 0;
  p.footGait.rootOffset = 0;
  p.rig.position.set(0, 0, 0);
  p.rig.rotation.set(0, 0, 0);
  p.upper.rotation.set(0, 0, 0);
  p.landSquash = 0;
  p.jumpBuffer = 0;
  p.coyoteTimer = 0;
  for (const leg of p.legs) {
    leg.rotation.set(0, 0, 0);
    leg.userData.knee.rotation.x = 0;
    leg.userData.ankle.rotation.set(0, 0, 0);
  }
}

/** 瞄准射线：从相机屏幕中心出发 */
function computeAimRay(camera, input, canvas) {
  // 指针锁定时鼠标没有位置概念，准心就是屏幕中心（略偏上对应 #crosshair top:47%）
  const locked = typeof document !== 'undefined' && document.pointerLockElement === canvas;
  if (locked) _aimNdc.set(0, 0.06);
  else _aimNdc.set(
    (input.mouse.x / Math.max(1, canvas.width)) * 2 - 1,
    -(input.mouse.y / Math.max(1, canvas.height)) * 2 + 1,
  );
  _aimRay.setFromCamera(_aimNdc, camera);
  return _aimRay;
}

/** 沿瞄准射线步进求准星落点 3D 坐标（依次检测 NPC / 载具 / 建筑 / 地形） */
function computeCrosshairTarget(ray, maxRange = 180) {
  const o = ray.ray.origin;
  const d = ray.ray.direction;
  const step = 1.5;
  const npcs = G.npcs || [];
  const vehicles = G.vehicles || [];
  const colliders = G.colliders;
  for (let dist = 2.5; dist <= maxRange; dist += step) {
    const px = o.x + d.x * dist;
    const py = o.y + d.y * dist;
    const pz = o.z + d.z * dist;

    for (let i = 0; i < npcs.length; i++) {
      const n = npcs[i];
      if (!n || n.dead) continue;
      const dx = n.x - px, dz = n.z - pz;
      const ny = n.y ?? 0;
      if (dx * dx + dz * dz < 0.7 && py >= ny && py <= ny + 1.9) {
        return new THREE.Vector3(px, py, pz);
      }
    }
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (!v || v.destroyed || v === G.inVehicle) continue;
      const dx = v.x - px, dz = v.z - pz;
      const vy = v.y ?? 0;
      if (dx * dx + dz * dz < (v.radius || 2.2) ** 2 && py >= vy && py <= vy + 2.0) {
        return new THREE.Vector3(px, py, pz);
      }
    }
    if (colliders) {
      const list = colliders.query(px, pz, 0.4);
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (px > b.x - b.hw && px < b.x + b.hw && pz > b.z - b.hd && pz < b.z + b.hd && py < b.h) {
          return new THREE.Vector3(px, py, pz);
        }
      }
    }
    const gy = surfaceHeightAt(px, pz);
    if (py <= gy + 0.05) {
      return new THREE.Vector3(px, gy + 0.05, pz);
    }
  }
  return o.clone().addScaledVector(d, maxRange);
}

/**
 * 脱战回复：8 秒没挨打、站着不动、不在车上 → 慢慢回到 50 HP。
 * 只补不削：血量高于 50（例如复活满血、检查点满血）时这里一个字节都不写。
 */
export function regenHealth(p, dt) {
  if (p.health >= 50) return;
  if (!p.alive || p.inVehicle || !(p.speed < 2)) return;
  if (G.time - (p.lastDamageAt ?? -99) <= 8) return;
  p.health = Math.min(50, p.health + 4 * dt);
}

function poseAirborneLeg(leg, thigh, shin, dt) {
  const { knee, ankle } = leg.userData;
  leg.rotation.set(damp(leg.rotation.x, thigh, 22, dt),
    damp(leg.rotation.y, 0, 22, dt), damp(leg.rotation.z, 0, 22, dt));
  knee.rotation.x = damp(knee.rotation.x, shin, 24, dt);
  ankle.rotation.set(damp(ankle.rotation.x, -0.22, 22, dt),
    damp(ankle.rotation.y, 0, 22, dt), damp(ankle.rotation.z, 0, 22, dt));
}

/**
 * 玩家每帧更新
 * @param p    玩家对象
 * @param dt   秒
 * @param input Input 单例
 * @param camera 相机
 * @param canvas 画布
 * @param ctx { audio, onShoot, onShotFired }
 */
export function updatePlayer(p, dt, input, camera, canvas, ctx) {
  p.fireCooldown = Math.max(0, p.fireCooldown - dt);
  p.hurtCooldown = Math.max(0, p.hurtCooldown - dt);
  p.rollCd = Math.max(0, (p.rollCd || 0) - dt);
  p.punchTimer = Math.max(0, (p.punchTimer || 0) - dt);
  p.aimHoldTimer = Math.max(0, (p.aimHoldTimer || 0) - dt);
  p.muzzleFlashTimer = Math.max(0, (p.muzzleFlashTimer || 0) - dt);
  p.landSquash = Math.max(0, (p.landSquash || 0) - dt);
  p.recoil = damp(p.recoil, 0, 12, dt);

  regenHealth(p, dt);

  if (p.muzzleFlash) {
    p.muzzleFlash.visible = p.muzzleFlashTimer > 0 && p.weapon !== 'fists';
    if (p.muzzleFlash.visible) p.muzzleFlash.rotation.z += dt * 45;
  }

  // 驾驶中：汽车隐藏模型；摩托车保留骑乘坐姿（极速或 Shift 冲刺时前倾俯伏）
  if (p.inVehicle) {
    p.entering = null;
    releaseFootContacts(p.footGait);
    const v = p.inVehicle;
    if (v.type === 'moto') {
      p.obj.visible = true;
      p.gun.visible = false;
      const tuck = v.boosting ? 0.24 : clamp(Math.abs(v.speed) / 38, 0, 1) * 0.11;
      // 摩托车的座位跟随车身侧倾和悬挂，骑手的重心以胯部为支点。
      p.obj.position.set(-0.14 + tuck * 0.16, 0.34, 0);
      if (v.mesh) {
        p.obj.position.applyQuaternion(v.mesh.quaternion).add(v.mesh.position);
        p.obj.quaternion.copy(v.mesh.quaternion).multiply(_riderHeading);
      } else {
        const c = Math.cos(v.angle), s = Math.sin(v.angle);
        p.obj.position.set(v.x + c * p.obj.position.x, (v.y ?? surfaceHeightAt(v.x, v.z)) + 0.34, v.z + s * p.obj.position.x);
        p.obj.rotation.set(0, Math.PI * 0.5 - v.angle, 0, 'YXZ');
      }
      p.rig.position.set(0, 0, 0);
      p.rig.rotation.set(0, 0, 0);
      p.upper.rotation.set(0.40 + tuck, 0, 0);
      p.legs[0].rotation.set(-0.78, 0, -0.34);
      p.legs[1].rotation.set(-0.78, 0, 0.34);
      p.legs[0].userData.knee.rotation.x = 1.05;
      p.legs[1].userData.knee.rotation.x = 1.05;
      p.legs[0].userData.ankle.rotation.set(-0.22, 0, 0.22);
      p.legs[1].userData.ankle.rotation.set(-0.22, 0, -0.22);
      p.arms[0].rotation.set(-1.08 - tuck * 0.65, 0, 0.18);
      p.arms[1].rotation.set(-1.08 - tuck * 0.65, 0, -0.18);
      p.arms[0].userData.elbow.rotation.x = 0.45 + tuck * 0.7;
      p.arms[1].userData.elbow.rotation.x = 0.45 + tuck * 0.7;
    } else {
      p.obj.visible = false;
    }
    return;
  }
  p.obj.visible = true;
  const oldX = p.x, oldZ = p.z;

  // 平滑跑向较近一侧车门并上车（0.28 秒过渡动画）
  if (p.entering) {
    const ent = p.entering;
    const v = ent.vehicle;
    if (!v || v.destroyed || v.driver === 'player') {
      p.entering = null;
    } else {
      ent.t += dt;
      const side = (v.wid || 2) * 0.5 + 0.65;
      const sSign = ent.sideSign ?? 1;
      const doorX = v.x + Math.sin(v.angle) * side * sSign;
      const doorZ = v.z - Math.cos(v.angle) * side * sSign;
      const k = Math.min(1, ent.t / ent.dur);
      const ease = k * (2 - k);
      p.x = ent.startX + (doorX - ent.startX) * ease;
      p.z = ent.startZ + (doorZ - ent.startZ) * ease;
      p.y = surfaceHeightAt(p.x, p.z);
      p.angle = dampAngle(p.angle, Math.atan2(doorX - ent.startX, doorZ - ent.startZ), 24, dt);
      p.aimAngle = p.angle;
      p.obj.position.set(p.x, p.y, p.z);
      p.obj.rotation.set(0, p.angle, 0, 'YXZ');
      p.rig.rotation.x = 0;
      const reach = clamp((k - 0.48) / 0.52, 0, 1);
      poseGroundedFeet(p, p.x - oldX, p.z - oldZ, dt, true, reach * 0.12);
      const sw = Math.cos(p.footGait.phase * Math.PI * 2) * p.footGait.blend;
      p.upper.rotation.set(0.16 + reach * 0.26, 0, 0);
      for (let i = 0; i < 2; i++) {
        const arm = p.arms[i];
        const nearHand = (i === 0) === (sSign < 0);
        arm.rotation.x = damp(arm.rotation.x, (i === 0 ? sw : -sw) * 0.58 * (1 - reach) - reach * (nearHand ? 1.2 : 0.55), 24, dt);
        arm.userData.elbow.rotation.x = damp(arm.userData.elbow.rotation.x, 0.38 + reach * 0.27, 22, dt);
      }
      if (k >= 1) {
        p.entering = null;
        ctx.onEnterVehicle?.(v);
      }
      return;
    }
  }

  const ads = input.mouse.rightDown && p.weapon !== 'fists';
  p.ads = ads;
  const aiming = ads || (p.weapon !== 'fists' && (input.mouse.down || p.aimHoldTimer > 0));
  const axis = input.axis();
  const sprint = input.down('ShiftLeft', 'ShiftRight') && !ads;
  const moving = (axis.x !== 0 || axis.y !== 0);

  /* Ctrl / LeftAlt 翻滚：按当前移动方向起身；站定时朝面朝方向。
     冷却 1.1 秒，翻滚期间不再是普通移动。 */
  let rolling = !!p.roll;
  if (!rolling && input.hit('ControlLeft', 'ControlRight', 'AltLeft')) {
    let rdx, rdz;
    if (moving) {
      camera.getWorldDirection(_camFwd);
      _camFwd.y = 0;
      if (_camFwd.lengthSq() > 1e-6) _camFwd.normalize();
      else _camFwd.set(0, 0, -1);
      _camRight.set(-_camFwd.z, 0, _camFwd.x);
      rdx = _camFwd.x * (-axis.y) + _camRight.x * axis.x;
      rdz = _camFwd.z * (-axis.y) + _camRight.z * axis.x;
    } else {
      rdx = Math.sin(p.angle);
      rdz = Math.cos(p.angle);
    }
    if (startRoll(p, rdx, rdz)) {
      p.rollVisual = 0;
      rolling = true;
    }
  }

  // 期望移动速度：基于相机朝向在 XZ 平面的投影，杜绝越肩/贴墙斜向漂移
  let targetVx = 0, targetVz = 0;
  if (moving && !rolling) {
    camera.getWorldDirection(_camFwd);
    _camFwd.y = 0;
    if (_camFwd.lengthSq() > 1e-6) _camFwd.normalize();
    else _camFwd.set(0, 0, -1);
    _camRight.set(-_camFwd.z, 0, _camFwd.x);
    let dx = _camFwd.x * (-axis.y) + _camRight.x * axis.x;
    let dz = _camFwd.z * (-axis.y) + _camRight.z * axis.x;
    const len = Math.hypot(dx, dz) || 1;
    dx /= len; dz /= len;
    let sp = sprint ? RUN_SPEED : WALK_SPEED;
    if (aiming) sp *= AIM_SPEED_MUL;

    // 山城手感：上坡略慢，下坡略快
    const ahead = surfaceHeightAt(p.x + dx * 2.2, p.z + dz * 2.2);
    const grade = (ahead - p.y) / 2.2;
    if (grade > 0.12) sp *= clamp(1 - (grade - 0.12) * 1.9, 0.35, 1);
    else if (grade < -0.12) sp *= 1.12;

    targetVx = dx * sp;
    targetVz = dz * sp;
  }

  const accelRate = p.grounded ? (moving ? 22 : 28) : 7;
  const maxDv = accelRate * dt;
  {
    const dvx = targetVx - p.vx, dvz = targetVz - p.vz;
    const dl = Math.hypot(dvx, dvz);
    if (dl > maxDv) {
      p.vx += dvx / dl * maxDv;
      p.vz += dvz / dl * maxDv;
    } else {
      p.vx = targetVx; p.vz = targetVz;
    }
  }

  // 跳跃（0.10s 土狼时间 + 0.12s 输入缓冲 + 松键可变跳高）
  if (p.grounded) p.coyoteTimer = 0.10;
  else p.coyoteTimer = Math.max(0, (p.coyoteTimer || 0) - dt);
  if (input.hit('Space')) p.jumpBuffer = 0.12;
  else p.jumpBuffer = Math.max(0, (p.jumpBuffer || 0) - dt);
  if (!rolling && p.jumpBuffer > 0 && (p.grounded || p.coyoteTimer > 0)) {
    p.vy = 6.8;
    p.grounded = false;
    p.coyoteTimer = 0;
    p.jumpBuffer = 0;
  }
  if (!p.grounded && p.vy > 2.2 && !input.down('Space')) {
    p.vy -= 14 * dt;
  }

  // X/Z 分轴试步移动 + 禁入深水 + 按坡度限行（不再按格子高度差一刀切）
  const canStepTo = (tx, tz) => {
    const tc = worldToCell(tx, tz);
    if (!isDrivable(tc.cx, tc.cy)) return false;        // 水 / 出界
    const dx = tx - p.x, dz = tz - p.z;
    const stepLen = Math.hypot(dx, dz);
    const here = surfaceHeightAt(p.x, p.z);
    const rise = surfaceHeightAt(tx, tz) - here;
    /* 坡度要用固定探针长度评估，不能拿「这一帧走了多长」当分母：
       步行 4.2 m/s 一帧 0.07 m，0.08 m 的路缘算出来是 1.14（能过）；
       瞄准慢走 2.6 m/s 一帧 0.043 m，同一个路缘变成 1.86 > MAX_SLOPE，
       直接被永久挡在路缘前（实测：瞄准时 240 帧一步都上不去人行道）。 */
    const probe = Math.max(stepLen, 0.5);
    let grade = 0;
    if (stepLen > 1e-6) {
      const ahead = surfaceHeightAt(p.x + (dx / stepLen) * probe, p.z + (dz / stepLen) * probe);
      grade = (ahead - here) / probe;
    }
    if (grade > MAX_SLOPE) return false;                // 上坡太陡（≈50°）
    /* 下坡：可以跳下去，但台阶落差不能超过探针能跨过的高度 */
    if (rise < -0.35 - probe * MAX_SLOPE) return false;
    return true;
  };
  if (rolling) {
    /* 翻滚位移优先于 WASD：只按 isDrivable 挡水/出界，建筑推挤交给下面的 resolveCollisions */
    const r = p.roll;
    if (r) {
      const dist = stepRoll(p, dt);
      const nx = p.x + r.dirX * dist;
      const nz = p.z + r.dirZ * dist;
      const tc = worldToCell(nx, nz);
      if (isDrivable(tc.cx, tc.cy)) {
        p.x = nx;
        p.z = nz;
      }
      p.vx = (r.dirX * dist) / Math.max(1e-5, dt);
      p.vz = (r.dirZ * dist) / Math.max(1e-5, dt);
    }
  } else {
    const nextX = p.x + p.vx * dt;
    if (canStepTo(nextX, p.z)) p.x = nextX;
    else p.vx *= 0.2;

    const nextZ = p.z + p.vz * dt;
    if (canStepTo(p.x, nextZ)) p.z = nextZ;
    else p.vz *= 0.2;
  }

  // 先车（OBB 推出）再建筑/街景碰撞盒，并清理撞墙法向速度避免贴墙抖动
  if (G.vehicles) {
    for (const v of G.vehicles) {
      if (!v || v.destroyed || v === p.inVehicle) continue;
      const dx = v.x - p.x, dz = v.z - p.z;
      if (dx * dx + dz * dz > 36) continue;
      const h = circleVsOBB(p.x, p.z, p.radius, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle);
      if (h) {
        p.x += h.nx * h.depth;
        p.z += h.nz * h.depth;
        const vn = p.vx * h.nx + p.vz * h.nz;
        if (vn < 0) { p.vx -= vn * h.nx; p.vz -= vn * h.nz; }
      }
    }
  }
  const preColX = p.x, preColZ = p.z;
  resolveCollisions(p, p.radius);
  const colDx = p.x - preColX, colDz = p.z - preColZ;
  const colLen = Math.hypot(colDx, colDz);
  if (colLen > 1e-5) {
    const cnx = colDx / colLen, cnz = colDz / colLen;
    const vn = p.vx * cnx + p.vz * cnz;
    if (vn < 0) { p.vx -= vn * cnx; p.vz -= vn * cnz; }
  }

  // 与存活行人柔顺分离（避免重叠穿模）
  if (G.npcs) {
    for (let i = 0; i < G.npcs.length; i++) {
      const n = G.npcs[i];
      if (!n || n.dead) continue;
      const dx = p.x - n.x, dz = p.z - n.z;
      const d2 = dx * dx + dz * dz;
      const minD = 0.72;
      if (d2 >= minD * minD || d2 < 1e-6) continue;
      if (Math.abs((n.y ?? 0) - p.y) > 1.5) continue;
      const d = Math.sqrt(d2);
      const push = minD - d;
      const nx = dx / d, nz = dz / d;
      p.x += nx * push * 0.45;
      p.z += nz * push * 0.45;
      n.x -= nx * push * 0.55;
      n.z -= nz * push * 0.55;
    }
  }
  p.speed = Math.hypot(p.vx, p.vz);

  // 垂直物理 + 落地屈膝缓冲触发（采用含人行道抬升的 surfaceHeightAt，鞋底不陷路沿）
  const wasGrounded = p.grounded;
  const groundY = surfaceHeightAt(p.x, p.z);
  if (!p.grounded || p.y > groundY + 0.14) {
    p.grounded = false;
    p.vy = (p.vy || 0) - 19.5 * dt;
    p.y += p.vy * dt;
    if (p.y <= groundY) {
      const fallVy = p.vy || 0;         // 先记下落速，置零前
      p.y = groundY;
      p.vy = 0;
      p.grounded = true;
      if (!wasGrounded) {
        p.landSquash = 0.18;
        /* 坠伤：14 m/s 以下的落地不算伤，越狠越疼（上限 60） */
        if (fallVy < -14) {
          const dmg = clamp((-fallVy - 14) * 4, 0, 60);
          if (dmg > 0) G.onPlayerDamaged?.(dmg, 'crash', p.x, p.z);
        }
      }
    }
  } else {
    p.y = damp(p.y, groundY, 16, dt);
    p.vy = 0;
    p.grounded = true;
  }

  // 朝向：举枪/持枪停顿维持瞄准，否则朝速度方向平滑转向
  const ray = aiming ? computeAimRay(camera, input, canvas) : null;
  const aimTarget = aiming ? computeCrosshairTarget(ray, 160) : null;
  if (aimTarget) {
    p.aimAngle = Math.atan2(aimTarget.x - p.x, aimTarget.z - p.z);
  } else if (moving && p.speed > 0.05 && !rolling) {
    p.aimAngle = Math.atan2(p.vx, p.vz);
  }
  if (!rolling) p.angle = dampAngle(p.angle, p.aimAngle, aiming ? 20 : 14, dt);

  p.obj.position.set(p.x, p.y, p.z);
  p.obj.rotation.set(0, p.angle, 0, 'YXZ');
  const feet = p.footGait;
  let tuck = 0;
  if (rolling) {
    releaseFootContacts(feet);
    const progress = p.rollVisual;
    const angle = progress * Math.PI * 2;
    tuck = Math.sin(progress * Math.PI);
    p.rig.rotation.x = angle;
    p.rig.position.set(0, HIP_HEIGHT * (1 - Math.cos(angle)) - tuck * 0.16, -HIP_HEIGHT * Math.sin(angle));
    poseAirborneLeg(p.legs[0], -1.10 * tuck, 1.65 * tuck, dt);
    poseAirborneLeg(p.legs[1], -1.30 * tuck, 1.80 * tuck, dt);
  } else {
    p.rollVisual = 0;
    p.rig.rotation.x = 0;
    p.rig.position.z = 0;
    if (p.grounded) {
      const landing = Math.sin((p.landSquash / 0.18) * Math.PI) * 0.13;
      if (poseGroundedFeet(p, p.x - oldX, p.z - oldZ, dt, sprint, landing + (ads ? 0.04 : 0))) {
        ctx?.audio?.sfx('footstep', { volume: clamp(p.speed / 8, 0.2, 1) });
      }
    } else {
      releaseFootContacts(feet);
      p.rig.position.y = damp(p.rig.position.y, 0.04, 18, dt);
      feet.rootOffset = p.rig.position.y;
      const rise = clamp(p.vy / 6.6, -1, 1);
      poseAirborneLeg(p.legs[0], -0.38 - rise * 0.18, 0.85, dt);
      poseAirborneLeg(p.legs[1], 0.28 - rise * 0.12, 0.42, dt);
    }
  }

  const gait = feet.blend;
  const sw = Math.cos(feet.phase * Math.PI * 2);
  const elbowL = p.arms[0].userData.elbow;
  const elbowR = p.arms[1].userData.elbow;
  const forwardLean = p.grounded ? (aiming ? 0.11 : gait * (0.07 + feet.run * 0.13)) : 0.10;
  p.upper.rotation.x = damp(p.upper.rotation.x, rolling ? tuck * 0.98 : forwardLean, 22, dt);
  p.upper.rotation.y = damp(p.upper.rotation.y, aiming || rolling ? 0 : sw * gait * 0.17, 16, dt);
  p.upper.rotation.z = damp(p.upper.rotation.z, aiming || rolling ? 0 : sw * gait * 0.035, 16, dt);

  let armLX = 0, armRX = 0, armLZ = 0.08, armRZ = -0.08, elbowLX = 0.22, elbowRX = 0.22;
  if (rolling) {
    armLX = -1.4 * tuck; armRX = -1.2 * tuck;
    elbowLX = 1.1 * tuck; elbowRX = 1.2 * tuck;
  } else if (aiming) {
    const kick = p.recoil * 0.24;
    const pitch = clamp(Math.atan2(aimTarget.y - p.y - 1.38, Math.hypot(aimTarget.x - p.x, aimTarget.z - p.z)), -0.38, 0.38);
    armRX = -1.50 - kick - pitch;
    armRZ = 0.10;
    elbowRX = 0.12;
    armLX = -1.15 - kick * 0.4 - pitch * 0.8;
    armLZ = -0.48;
    elbowLX = 0.75;
  } else if (p.punchTimer > 0) {
    const k = Math.sin((p.punchTimer / 0.24) * Math.PI);
    const leftPunch = !!p.punchArm;
    if (leftPunch) {
      armLX = -1.78 * k; armLZ = -0.18 * k; elbowLX = -0.35 * k; armRX = 0.35 * k;
    } else {
      armRX = -1.78 * k; armRZ = 0.18 * k; elbowRX = -0.35 * k; armLX = 0.35 * k;
    }
  } else if (p.weapon !== 'fists') {
    // 持枪跑动/待机戒备姿：右臂前端端枪，不穿插大腿
    armRX = -0.48 + sw * 0.12 * gait;
    armRZ = -0.04;
    elbowRX = 0.88;
    armLX = sw * 0.45 * gait;
    elbowLX = 0.28 + Math.max(0, sw) * 0.35 * gait;
  } else if (!p.grounded) {
    armLX = -0.46; armRX = 0.21;
    elbowLX = 0.75; elbowRX = 0.60;
  } else if (gait > 0.05) {
    armLX = sw * 0.55 * gait;
    armRX = -sw * 0.55 * gait;
    elbowLX = 0.22 + Math.max(0, sw) * 0.45 * gait;
    elbowRX = 0.22 + Math.max(0, -sw) * 0.45 * gait;
  } else {
    /* 站姿：手肘微屈、双臂略向前，避免两根直棍挂在身侧 */
    const breathe = Math.sin(G.time * 1.6) * 0.025;
    armLX = -0.07 + breathe;
    armRX = -0.11 - breathe;
    elbowLX = 0.42;
    elbowRX = 0.40;
  }

  p.arms[0].rotation.x = damp(p.arms[0].rotation.x, armLX, 18, dt);
  p.arms[1].rotation.x = damp(p.arms[1].rotation.x, armRX, 18, dt);
  p.arms[0].rotation.z = damp(p.arms[0].rotation.z, armLZ, 16, dt);
  p.arms[1].rotation.z = damp(p.arms[1].rotation.z, armRZ, 16, dt);
  elbowL.rotation.x = damp(elbowL.rotation.x, elbowLX, 18, dt);
  elbowR.rotation.x = damp(elbowR.rotation.x, elbowRX, 18, dt);

  p.gun.visible = p.weapon !== 'fists';

  // 射击
  const w = WEAPONS[p.weapon];
  const wantFire = w.auto ? input.mouse.down : input.mouse.clicked;
  if (wantFire && p.fireCooldown <= 0 && p.alive) {
    if (w.ammo === null || G.ammo[w.ammo] > 0) {
      if (w.ammo !== null) G.ammo[w.ammo]--;
      fire(p, w.ammo === null ? null : (ray ?? computeAimRay(camera, input, canvas)), w, ctx);
      p.fireCooldown = w.rate;
      p.recoil = 1;
    } else {
      p.fireCooldown = 0.25;
      if (ctx.audio) ctx.audio.sfx('ui');
    }
  }

  // 换武器（数字键 + 鼠标滚轮循环可用武器）
  if (input.hit('Digit1')) setWeapon(p, 'fists');
  if (input.hit('Digit2')) setWeapon(p, 'pistol');
  if (input.hit('Digit3')) setWeapon(p, 'smg');
  if (input.hit('Digit4')) setWeapon(p, 'shotgun');
  if (input.hit('Digit5')) setWeapon(p, 'rifle');
  if (input.hit('Digit6')) setWeapon(p, 'sniper');
  /* 滚轮是「一次一格」的边沿输入，消费掉它：固定步长一帧可能跑 2~5 步，
     不消费的话同一格滚轮会在一步里连切 5 把武器。 */
  if (input.wheel) { cycleWeapon(p, Math.sign(input.wheel)); input.wheel = 0; }
  if (input.hit('KeyR')) {
    // 捡起最近的武器/弹药
    if (ctx.onReloadRequest) ctx.onReloadRequest(p);
  }
}

const WEAPON_ORDER = ['fists', 'pistol', 'smg', 'shotgun', 'rifle', 'sniper'];
function cycleWeapon(p, dir) {
  const cur = Math.max(0, WEAPON_ORDER.indexOf(p.weapon));
  for (let step = 1; step < WEAPON_ORDER.length; step++) {
    const idx = (cur + dir * step + WEAPON_ORDER.length * 4) % WEAPON_ORDER.length;
    const name = WEAPON_ORDER[idx];
    const ammoKey = WEAPONS[name]?.ammo;
    if (!ammoKey || (G.ammo[ammoKey] || 0) > 0) {
      setWeapon(p, name);
      return;
    }
  }
}

export function setWeapon(p, name) {
  if (!WEAPONS[name]) return;
  if (name !== 'fists' && G.ammo[WEAPONS[name].ammo] <= 0) {
    if (window.NB && NB.Audio) NB.Audio.sfx('ui');
    return;
  }
  p.weapon = name;
  p.gun.visible = name !== 'fists';
  p.gun.scale.set(1, 1, 1);
  if (p.gunModels) {
    for (const [k, m] of Object.entries(p.gunModels)) m.visible = (k === name);
  }
  if (p.muzzleFlash) {
    p.muzzleFlash.position.z = name === 'shotgun' ? 0.56
      : name === 'rifle' ? 0.42
      : name === 'sniper' ? 0.52
      : name === 'smg' ? 0.34 : 0.19;
  }
}

/** 开火：生成子弹或近战判定 */
export function fire(p, ray, w, ctx) {
  const py = p.y ?? surfaceHeightAt(p.x, p.z);

  if (w.ammo === null) {
    // 近战：左右交替挥拳 + 第三击重拳位移前冲
    p.punchArm = (p.punchArm || 0) ^ 1;
    p.comboStep = ((p.comboStep || 0) + 1) % 3;
    const heavy = p.comboStep === 2;
    p.punchTimer = 0.24;
    const lunge = heavy ? 4.6 : 2.4;
    const fx = Math.sin(p.angle), fz = Math.cos(p.angle);
    const tc = worldToCell(p.x + fx * 0.45, p.z + fz * 0.45);
    if (isDrivable(tc.cx, tc.cy)) {
      p.vx = fx * lunge;
      p.vz = fz * lunge;
    }
    /* comboStep 0→1→2 循环：第三拳（2）才是重拳 */
    ctx.onMelee?.(p, w, heavy);
    if (ctx.audio) ctx.audio.sfx('hit');
    return;
  }

  if (ctx.audio) ctx.audio.sfx(w.sfx);
  p.aimHoldTimer = 0.65;
  p.muzzleFlashTimer = 0.045;
  G.camShake = Math.max(G.camShake || 0, p.weapon === 'shotgun' ? 0.22 : 0.06);

  const targetPt = computeCrosshairTarget(ray, w.range + 40);
  const muzzleOrigin = new THREE.Vector3(p.x, py + 1.48, p.z);
  const baseDir = targetPt.clone().sub(muzzleOrigin).normalize();
  const spreadMul = p.ads ? 0.5 : 1.0;

  /* 开枪的「热度」按一次扣扳机算，而不是按弹丸数：霰弹 7 颗也只算一发 */
  ctx.onShotFired?.(p.x, p.z);
  const pellets = p.weapon === 'shotgun' ? 7 : 1;
  for (let i = 0; i < pellets; i++) {
    const d = baseDir.clone();
    if (w.spread > 0) {
      const sp = w.spread * spreadMul;
      const a = (Math.random() - 0.5) * sp * 2;
      const b = (Math.random() - 0.5) * sp * 2;
      d.applyAxisAngle(new THREE.Vector3(0, 1, 0), a);
      d.y += b * 0.35;
      d.normalize();
    }
    const muzzle = muzzleOrigin.clone().addScaledVector(d, 0.85);
    if (i === 0) panicPedsAround(muzzle.x, muzzle.z, 25, 4.5);
    ctx.onShoot?.(muzzle, d, w.dmg, w.range);
  }
}

/** 车内射击（GTA Drive-by）：有冲锋枪或手枪时可向车外开火，滚轮可切换手枪/冲锋枪 */
export function updateDriveBy(p, input, camera, canvas, ctx) {
  if (!p.inVehicle || !p.alive) return;
  if (input.wheel) {
    const alt = p.weapon === 'smg' ? 'pistol' : 'smg';
    if ((G.ammo[alt] || 0) > 0) setWeapon(p, alt);
    input.wheel = 0;            // 边沿输入：消费掉，避免一帧多步重复切换
  }
  const wName = p.weapon === 'smg' || p.weapon === 'pistol' ? p.weapon
    : (G.ammo.smg > 0 ? 'smg' : G.ammo.pistol > 0 ? 'pistol' : null);
  if (!wName) return;
  const w = WEAPONS[wName];
  const wantFire = w.auto ? input.mouse.down : input.mouse.clicked;
  if (!wantFire || p.fireCooldown > 0 || G.ammo[w.ammo] <= 0) return;

  G.ammo[w.ammo]--;
  p.fireCooldown = w.rate;
  p.recoil = 1;
  if (ctx.audio) ctx.audio.sfx(w.sfx);
  G.camShake = Math.max(G.camShake || 0, 0.05);

  const ray = computeAimRay(camera, input, canvas);
  const v = p.inVehicle;
  const vy = v.y ?? terrainHeightAt(v.x, v.z);
  const muzzleOrigin = new THREE.Vector3(v.x, vy + 1.35, v.z);
  const targetPt = computeCrosshairTarget(ray, w.range + 30);
  const d = targetPt.sub(muzzleOrigin).normalize();
  if (w.spread > 0) {
    d.x += (Math.random() - 0.5) * w.spread * 1.4;
    d.z += (Math.random() - 0.5) * w.spread * 1.4;
    d.normalize();
  }
  const muzzle = muzzleOrigin.addScaledVector(d, 1.3);
  panicPedsAround(muzzle.x, muzzle.z, 28, 4.5);
  ctx.onShotFired?.(v.x, v.z);
  ctx.onShoot?.(muzzle, d, w.dmg, w.range);
}

/**
 * 玩家受伤
 * @param p      玩家
 * @param amount 伤害量
 * @param ctx    战斗上下文（audio / onDeath / hitX / hitZ）
 * @param src    伤害来源：'bullet' | 'blast' | 'crash' | 'melee' …（爆炸与撞车不吃无敌帧）
 */
export function damagePlayer(p, amount, ctx, src) {
  if (!p.alive) return;
  /* 翻滚无敌帧：整个 0.42 秒里任何伤害都不结算（子弹、爆炸、撞车都一样） */
  if (p.roll) return;
  const ignoreCd = src === 'blast' || src === 'crash';
  if (!ignoreCd && p.hurtCooldown > 0) return;
  p.hurtCooldown = 0.06;

  /* 护甲全额吃伤害，穿甲后才掉血 */
  if (p.armor > 0) {
    const absorbed = Math.min(p.armor, amount);
    p.armor -= absorbed;
    amount -= absorbed;
  }
  p.health -= amount;

  /* 回复的刹车与「谁打我」记录（AI 反击用） */
  p.lastDamageAt = G.time;
  p.lastHit = { x: ctx?.hitX ?? p.x, z: ctx?.hitZ ?? p.z, at: G.time };

  G.bloodBurst?.(p.x, (p.y ?? 0) + 1.15, p.z, 4);
  if (ctx?.audio) ctx.audio.sfx('hurt');
  if (p.health <= 0) {
    p.health = 0;
    p.alive = false;
    ctx?.onDeath?.();
  }
}

/** 复活 / 医院重生 */
export function revivePlayer(p, x, z) {
  /* 死亡 / 被捕时可能还在车里：先把司机身份还给那辆车再下车。
     只清 p.inVehicle 不清 v.driver 的话，那辆车仍带着 driver='player'，
     复活后它在主循环里继续读全局 WASD —— 玩家徒步按 W，空车会自己开走，
     引擎声也一直挂在这辆车上（状态 + 音频双泄漏）。 */
  const old = p.inVehicle;
  if (old && old.driver === 'player') {
    old.driver = null;
    old.throttle = 0;
    old.steer = 0;
    old.brake = 0.6;
    old.handbrake = false;
  }
  p.inVehicle = null;
  G.inVehicle = null;
  p.entering = null;
  p.ads = false;
  p.recoil = 0;
  p.punchTimer = 0;
  p.aimHoldTimer = 0;
  p.hurtCooldown = 0;
  p.roll = null;
  p.rollCd = 0;
  p.rollVisual = 0;
  p.obj.visible = true;
  p.health = 100;
  p.armor = 0;
  p.alive = true;
  placePlayer(p, x, z);
}
