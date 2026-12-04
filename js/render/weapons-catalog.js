/* ============================================================
   weapons-catalog.js — 程序化枪械型号库（120 款）

   用途
   ----
   商店货架 / 地面拾取物 / 敌人持枪共用同一套枪械模型。
   每条规格都由参数化几何构建器生成真实 3D 网格：没有外部模型文件，
   也没有贴图 —— 机匣轮廓、镂空枪托、套筒纹路、弹鼓全是顶点。

   契约
   ----
   · 纯 ES 模块；不联网、不读本地文件、不用 Date.now()/Math.random()。
   · 朝向：枪口 +Z，枪身沿 Z 延伸，Y 向上，单位米；握把在下、枪托在 -Z。
   · 零件按材质分桶合并，一把枪的 draw call = 它用到的材质数。
   · 材质在模块级缓存共享（userData.shared = true），同款同色不重复 new。
   · opts.lod：0 = 近景全细节，1 = 远景简化（去纹路与小零件，保留轮廓）。
   · 依赖仅限 js/shapes.js、js/core.js 与 vendor/three.module.js。

   参数含义（约定，写规格表时按此填写）
   ------------------------------------
   · recL / recH / recW：机匣长度 / 高 / 宽（米）。
   · barrelM：枪管「露出机匣」的长度（米）；套筒类武器的枪管藏在套筒里，
     所以这个值很小，露在套筒外面的那一小截才是可见枪管。
   · lengthM：整枪长度，由各零件长度自动累加得出（0.2–1.5 m）。
   · grip.angle：握把倾角（度）。正 = 握把底端向后倒（AK 那样），
     负 = 底端向前翘（1911 那样）。
   · mag.type：box 直弹匣 / stick 细长匣 / curve 弯匣 / drum 弹鼓 / none。
   · stock.type：fixed 固定托 / folding 折叠托 / telescoping 伸缩托 /
     skeleton 骨架托 / wood 木托 / none 无托。
   · sight.type：iron 铁瞄 / reddot 红点 / holo 全息 / optic 棱镜镜 /
     scope 瞄准镜 / suppressor 消音器（同时带铁瞄）/ none。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { loftX, loftY, mergeGeos, capsuleY } from '../shapes.js';
import { clamp } from '../core.js';

/* ============================================================
   一、材质：模块级共享，永不随枪械型号新建
   ============================================================ */

const MAT = {};

function fixedMat(key, mat) {
  mat.userData.shared = true;
  MAT[key] = mat;
  return mat;
}

fixedMat('rubber', new THREE.MeshStandardMaterial({ color: 0x131519, metalness: 0.03, roughness: 0.93 }));
fixedMat('wood', new THREE.MeshStandardMaterial({ color: 0x5c3a20, metalness: 0.02, roughness: 0.74 }));
fixedMat('dark', new THREE.MeshStandardMaterial({ color: 0x1b1e24, metalness: 0.58, roughness: 0.46 }));
fixedMat('lens', new THREE.MeshBasicMaterial({ color: 0x7fe9ff, toneMapped: false }));

/** 按「颜色 + 金属度 + 粗糙度」缓存材质：同色同表面处理的枪共用一份。 */
const MAT_CACHE = new Map();
function surfaceMat(color, metalness, roughness) {
  const key = `${color}|${metalness}|${roughness}`;
  let m = MAT_CACHE.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({ color, metalness, roughness });
    m.userData.shared = true;
    MAT_CACHE.set(key, m);
  }
  return m;
}

/* ============================================================
   二、几何小工具
   ============================================================ */

/**
 * 沿 Z 轴放样。
 * shapes.js 的 loftX 是沿 X 轴放样的（截面 {x, hw, yb, yt}），
 * 这里把 x 换算成 z，再整体绕 Y 轴转 -90°：X→Z、Z→-X。
 * 截面必须按 z 从大到小排列（与 loftX 的「+X 到 -X」同理），
 * 否则放样出来的法线朝里，模型会变成一层「内壳」。
 */
function loftZ(sections, sides = 10, exponent = 3.6, caps = true) {
  const geo = loftX(
    sections.map((s) => ({ x: s.z, hw: s.hw, yb: s.yb, yt: s.yt })),
    sides, exponent, caps,
  );
  geo.rotateY(-Math.PI / 2);
  return geo;
}

/** 沿 Z 轴的圆柱（管）。 */
function tubeZ(rTop, rBot, len, seg = 10) {
  const geo = capsuleY(rTop, rBot, len, seg);
  geo.rotateX(Math.PI / 2);   // +Y 轴转到 +Z 轴
  return geo;
}

/** 沿 X 轴的薄片（弹鼓、弹鼓座、垫片）。 */
function discX(r, len, seg = 12) {
  const geo = capsuleY(r, r, len, seg);
  geo.rotateZ(Math.PI / 2);   // +Y 轴转到 -X 轴
  return geo;
}

const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);

/** 旋转（rz→ry→rx）后平移，几何以局部原点为轴心。 */
function place(geo, t) {
  if (!t) return geo;
  if (t.rz) geo.rotateZ(t.rz);
  if (t.ry) geo.rotateY(t.ry);
  if (t.rx) geo.rotateX(t.rx);
  geo.translate(t.x || 0, t.y || 0, t.z || 0);
  return geo;
}

/* ============================================================
   三、规格常量：枪口装置与托底板占据的长度
   ============================================================ */

/** 各枪口装置在枪管前方额外占用的长度（米）。 */
const MUZZLE_EXTRA = { none: 0, comp: 0.016, brake: 0.020, flash: 0.024, suppressor: 0.110 };
/** 各枪托底板的厚度（米）。 */
const PAD_T = { none: 0, fixed: 0.014, folding: 0.010, telescoping: 0.012, skeleton: 0.012, wood: 0.012 };

/** 握把截面（局部坐标：y 向下，hw = 半宽，hd = 半厚）。构建与长度计算共用。 */
function gripSections(g) {
  return [
    { y: -g.len, hw: g.w / 2 * 0.84, hd: g.d / 2 * 0.84 },
    { y: -g.len * 0.72, hw: g.w / 2 * 0.92, hd: g.d / 2 * 0.97 },
    { y: -g.len * 0.34, hw: g.w / 2 * 0.97, hd: g.d / 2 * 1.01 },
    { y: 0, hw: g.w / 2, hd: g.d / 2 },
  ];
}

/** 直弹匣截面。 */
function magSections(m) {
  return [
    { y: -m.len, hw: m.w / 2 * 0.90, hd: m.d / 2 * 0.90 },
    { y: -m.len * 0.3, hw: m.w / 2, hd: m.d / 2 },
    { y: 0, hw: m.w / 2, hd: m.d / 2 },
  ];
}

/** 管式弹仓长度：不能超过枪管，否则弹仓会从枪口前面冒出来。 */
function tubeMagLen(s) {
  if (!s.mag || s.mag.type !== 'tube') return 0;
  return Math.max(0.02, Math.min(s.mag.len, s.barrelM - 0.005));
}

/**
 * 下挂件（握把 / 弹匣）绕 X 轴倾斜后，最靠后的点会探到机匣后方。
 * 这段「探出量」必须算进整枪长度，否则 lengthM 会比实际模型短。
 */
function hangRear(z, angle, sections) {
  const th = (angle * Math.PI) / 180;
  const st = Math.sin(th);
  const ct = Math.cos(th);
  let rear = 0;
  for (const s of sections) {
    const r = z + s.y * st - s.hd * ct;
    if (r < rear) rear = r;
  }
  return rear;
}

/** 整枪长度 = 前端最远点 - 后端最远点。 */
function extentOf(s) {
  if (s.kind === 'throw') {
    // 投掷物：弹体 + 弹头朝前，引信尾朝后
    const front = s.bodyLen + s.noseLen;
    const rear = -s.tailLen;
    return { front, rear, total: front - rear };
  }
  const front = s.recL + Math.max(s.slide ? s.slide.len : 0, s.barrelM) + MUZZLE_EXTRA[s.muzzleEff || s.muzzle];
  let rear = s.stock.type === 'none' ? 0 : -(s.stock.len + PAD_T[s.stock.type]);
  if (s.slide) rear = Math.min(rear, -0.004);          // 套筒尾部盖过机匣尾
  const g = s.grip;
  if (g && g.len > 0) rear = Math.min(rear, hangRear(g.z, g.angle, gripSections(g)));
  const m = s.mag;
  if (m && (m.type === 'box' || m.type === 'stick') && m.len > 0) {
    const mz = m.z === undefined ? g.z : m.z;
    const ma = m.angle === undefined ? g.angle : m.angle;
    rear = Math.min(rear, hangRear(mz, ma, magSections(m)));
  }
  return { front, rear, total: front - rear };
}

/* ============================================================
   四、类别元数据
   ============================================================ */

export const WEAPON_KINDS = {
  pistol: {
    label: '手枪', tag: '半自动手枪', caliberClass: '手枪弹',
    blurb: '短小轻便，单发精确射击，弹匣容量小',
    maxMag: 20, avgWeightKg: 1.0,
  },
  revolver: {
    label: '左轮手枪', tag: '转轮手枪', caliberClass: '手枪弹',
    blurb: '弹巢供弹，膛内六发，转轮壳体是造型主角',
    maxMag: 8, avgWeightKg: 1.2,
  },
  smg: {
    label: '冲锋枪', tag: '冲锋枪', caliberClass: '手枪弹',
    blurb: '短枪管高射速，多用折叠或伸缩托',
    maxMag: 40, avgWeightKg: 2.4,
  },
  rifle: {
    label: '突击步枪', tag: '步枪', caliberClass: '步枪弹',
    blurb: '中长枪身，通用直弹匣，配护木与瞄具',
    maxMag: 40, avgWeightKg: 3.6,
  },
  shotgun: {
    label: '泵动霰弹枪', tag: '霰弹枪', caliberClass: '霰弹',
    blurb: '管式弹仓，泵动护木可前后推拉',
    maxMag: 10, avgWeightKg: 3.6,
  },
  sniper: {
    label: '狙击步枪', tag: '狙击枪', caliberClass: '大口径',
    blurb: '长镜筒高倍瞄准镜，多数带两脚架',
    maxMag: 20, avgWeightKg: 6.5,
  },
  lmg: {
    label: '轻机枪', tag: '机枪', caliberClass: '步枪弹',
    blurb: '弹链盒供弹，重枪管，多带提把与两脚架',
    maxMag: 100, avgWeightKg: 9.5,
  },
  pistol_shotgun: {
    label: '手枪式霰弹枪', tag: '短管霰弹枪', caliberClass: '霰弹',
    blurb: '短管管式弹仓，手枪握把配折叠托',
    maxMag: 8, avgWeightKg: 3.0,
  },
  marksman: {
    label: '精确射手步枪', tag: '射手步枪', caliberClass: '步枪弹',
    blurb: '中长枪身，低倍光学瞄准镜，半自动精确射击',
    maxMag: 30, avgWeightKg: 4.6,
  },
  throw: {
    label: '投掷武器', tag: '投掷物', caliberClass: '爆炸物',
    blurb: '手雷与投掷物，手拧保险，落地起爆',
    maxMag: 4, avgWeightKg: 0.8,
  },
};

/* ============================================================
   五、各类别的造型基线
   ============================================================ */

const KIND_BASE = {
  pistol: {
    receiver: 'rounded', recL: 0.168, recH: 0.030, recW: 0.025, recBottom: 0.0, boreY: 0.023,
    slide: { len: 0.034, h: 0.028, w: 0.026 },
    barrelM: 0.010, barrelR: 0.0092,
    grip: { z: 0.012, len: 0.112, w: 0.030, d: 0.046, angle: -18, tex: 'checkering' },
    mag: { type: 'box', cap: 7, z: 0.012, len: 0.122, w: 0.020, d: 0.028 },
    stock: { type: 'none', len: 0 },
    sight: { type: 'iron' },
    muzzle: 'none',
    handguard: null,
    serrations: 6, ejectPort: true, guard: true, bipod: false, ammoBox: false,
    cylinder: null, pump: null, rail: false, carry: false,
    color: 0x2c3037, polyColor: 0x191b20, metalColor: 0x8d949f, metalness: 0.72, roughness: 0.33,
  },
  revolver: {
    receiver: 'rounded', recL: 0.092, recH: 0.058, recW: 0.024, recBottom: 0.0, boreY: 0.030,
    slide: null,
    barrelM: 0.118, barrelR: 0.0105,
    grip: { z: 0.010, len: 0.118, w: 0.030, d: 0.046, angle: -22, tex: 'checkering' },
    mag: { type: 'none', cap: 6 },
    stock: { type: 'none', len: 0 },
    sight: { type: 'iron' },
    muzzle: 'none',
    handguard: null,
    serrations: 0, ejectPort: false, guard: true, bipod: false, ammoBox: false,
    cylinder: { r: 0.023, w: 0.040, z: 0.070 },
    pump: null, rail: false, carry: false,
    color: 0x33373e, polyColor: 0x1a1c21, metalColor: 0x99a1ac, metalness: 0.78, roughness: 0.28,
  },
  smg: {
    receiver: 'polymer', recL: 0.230, recH: 0.058, recW: 0.030, recBottom: 0.0, boreY: 0.034,
    slide: null,
    barrelM: 0.090, barrelR: 0.0105,
    grip: { z: 0.028, len: 0.105, w: 0.030, d: 0.045, angle: 6, tex: 'grooves' },
    mag: { type: 'stick', cap: 30, z: 0.090, len: 0.150, w: 0.024, d: 0.042 },
    stock: { type: 'folding', len: 0.130 },
    sight: { type: 'reddot' },
    muzzle: 'none',
    handguard: { len: 0.070, r: 0.020 },
    serrations: 0, ejectPort: true, guard: true, bipod: false, ammoBox: false,
    cylinder: null, pump: null, rail: false, carry: false,
    color: 0x23262c, polyColor: 0x16181c, metalColor: 0x868d98, metalness: 0.55, roughness: 0.46,
  },
  rifle: {
    receiver: 'rect', recL: 0.280, recH: 0.062, recW: 0.030, recBottom: 0.0, boreY: 0.036,
    slide: null,
    barrelM: 0.300, barrelR: 0.0115,
    grip: { z: 0.032, len: 0.110, w: 0.030, d: 0.046, angle: 12, tex: 'grooves' },
    mag: { type: 'stick', cap: 30, z: 0.096, len: 0.175, w: 0.026, d: 0.046 },
    stock: { type: 'fixed', len: 0.240 },
    sight: { type: 'iron' },
    muzzle: 'none',
    handguard: { len: 0.180, r: 0.024 },
    serrations: 0, ejectPort: true, guard: true, bipod: false, ammoBox: false,
    cylinder: null, pump: null, rail: true, carry: false,
    color: 0x24272c, polyColor: 0x15171b, metalColor: 0x7d848f, metalness: 0.50, roughness: 0.50,
  },
  shotgun: {
    receiver: 'rect', recL: 0.200, recH: 0.070, recW: 0.032, recBottom: 0.0, boreY: 0.040,
    slide: null,
    barrelM: 0.500, barrelR: 0.0145,
    grip: { z: 0.030, len: 0.105, w: 0.030, d: 0.048, angle: 16, tex: 'checkering' },
    mag: { type: 'tube', cap: 8, z: 0.150, len: 0.400, w: 0.020, d: 0.020 },
    stock: { type: 'fixed', len: 0.280 },
    sight: { type: 'iron' },
    muzzle: 'none',
    handguard: null,
    serrations: 0, ejectPort: false, guard: true, bipod: false, ammoBox: false,
    cylinder: null, pump: { len: 0.150, r: 0.026, z: 0.210 }, rail: false, carry: false,
    color: 0x2a2d33, polyColor: 0x17191d, metalColor: 0x8b929c, metalness: 0.66, roughness: 0.36,
  },
  sniper: {
    receiver: 'rect', recL: 0.300, recH: 0.064, recW: 0.030, recBottom: 0.0, boreY: 0.038,
    slide: null,
    barrelM: 0.450, barrelR: 0.0135,
    grip: { z: 0.034, len: 0.108, w: 0.030, d: 0.046, angle: 10, tex: 'checkering' },
    mag: { type: 'box', cap: 10, z: 0.100, len: 0.120, w: 0.028, d: 0.046 },
    stock: { type: 'fixed', len: 0.320 },
    sight: { type: 'scope' },
    muzzle: 'none',
    handguard: { len: 0.220, r: 0.026 },
    serrations: 0, ejectPort: true, guard: true, bipod: true, ammoBox: false,
    cylinder: null, pump: null, rail: false, carry: false,
    color: 0x22252a, polyColor: 0x141619, metalColor: 0x777e89, metalness: 0.48, roughness: 0.52,
  },
  lmg: {
    receiver: 'rect', recL: 0.340, recH: 0.078, recW: 0.034, recBottom: 0.0, boreY: 0.044,
    slide: null,
    barrelM: 0.420, barrelR: 0.0150,
    grip: { z: 0.036, len: 0.105, w: 0.030, d: 0.048, angle: 12, tex: 'grooves' },
    mag: { type: 'box', cap: 100, z: 0.120, len: 0.130, w: 0.060, d: 0.070 },
    stock: { type: 'fixed', len: 0.300 },
    sight: { type: 'iron' },
    muzzle: 'none',
    handguard: { len: 0.240, r: 0.028 },
    serrations: 0, ejectPort: true, guard: true, bipod: true, ammoBox: true,
    cylinder: null, pump: null, rail: false, carry: true,
    color: 0x1f2226, polyColor: 0x131518, metalColor: 0x6f7681, metalness: 0.45, roughness: 0.55,
  },
  pistol_shotgun: {
    receiver: 'rect', recL: 0.160, recH: 0.062, recW: 0.030, recBottom: 0.0, boreY: 0.034,
    slide: null,
    barrelM: 0.160, barrelR: 0.0130,
    grip: { z: 0.026, len: 0.100, w: 0.030, d: 0.046, angle: 4, tex: 'grooves' },
    mag: { type: 'tube', cap: 6, z: 0.090, len: 0.150, w: 0.020, d: 0.020 },
    stock: { type: 'folding', len: 0.140 },
    sight: { type: 'iron' },
    muzzle: 'none',
    handguard: null,
    serrations: 0, ejectPort: false, guard: true, bipod: false, ammoBox: false,
    cylinder: null, pump: { len: 0.100, r: 0.023, z: 0.120 }, rail: false, carry: false,
    color: 0x2b2e34, polyColor: 0x17191d, metalColor: 0x848b96, metalness: 0.60, roughness: 0.42,
  },
  marksman: {
    receiver: 'rect', recL: 0.300, recH: 0.060, recW: 0.029, recBottom: 0.0, boreY: 0.036,
    slide: null,
    barrelM: 0.380, barrelR: 0.0125,
    grip: { z: 0.032, len: 0.108, w: 0.030, d: 0.045, angle: 9, tex: 'checkering' },
    mag: { type: 'stick', cap: 20, z: 0.098, len: 0.130, w: 0.026, d: 0.044 },
    stock: { type: 'fixed', len: 0.260 },
    sight: { type: 'optic' },
    muzzle: 'none',
    handguard: { len: 0.200, r: 0.024 },
    serrations: 0, ejectPort: true, guard: true, bipod: false, ammoBox: false,
    cylinder: null, pump: null, rail: true, carry: false,
    color: 0x26292e, polyColor: 0x16181c, metalColor: 0x7b828d, metalness: 0.52, roughness: 0.48,
  },
  throw: {
    receiver: 'tubular', recL: 0.110, recH: 0.060, recW: 0.060, recBottom: 0.0, boreY: 0.030,
    slide: null,
    barrelM: 0.0, barrelR: 0.030,
    grip: { z: 0.0, len: 0.0, w: 0.0, d: 0.0, angle: 0, tex: 'none' },
    mag: { type: 'none', cap: 1 },
    stock: { type: 'none', len: 0 },
    sight: { type: 'none' },
    muzzle: 'none',
    handguard: null,
    serrations: 0, ejectPort: false, guard: false, bipod: false, ammoBox: false,
    cylinder: null, pump: null, rail: false, carry: false,
    bodyR: 0.030, bodyLen: 0.110, noseLen: 0.030, tailLen: 0.060,
    color: 0x3a4432, polyColor: 0x2a2f28, metalColor: 0x9aa0a8, metalness: 0.30, roughness: 0.72,
  },
};

/* ============================================================
   六、120 款型号表
   每条：[ id, 中文名, 口径, 重量(kg), 造型覆盖 ]
   ============================================================ */

const VARIANTS = {
  pistol: [
    ['pistol_m1911', 'M1911 型手枪', '.45 ACP', 1.10, { recL: 0.168, grip: { angle: -18, tex: 'checkering' }, mag: { cap: 7 }, serrations: 7, color: 0x2f333a, metalColor: 0x9aa1ac }],
    ['pistol_m9', 'M9 制式手枪', '9×19mm', 0.95, { recL: 0.172, grip: { angle: -17, tex: 'grooves' }, mag: { cap: 15 }, serrations: 6, color: 0x24272c, metalColor: 0x8b929c }],
    ['pistol_glock17', 'G17 聚合物手枪', '9×19mm', 0.62, { receiver: 'polymer', recL: 0.170, grip: { angle: -16, tex: 'stipple' }, mag: { cap: 17 }, serrations: 8, color: 0x1e2126, polyColor: 0x141619, metalness: 0.22 }],
    ['pistol_usp', 'USP 战术手枪', '.45 ACP', 0.70, { recL: 0.166, grip: { angle: -19, tex: 'grooves' }, mag: { cap: 12 }, serrations: 5, color: 0x2a2d33, metalColor: 0x8a919b }],
    ['pistol_p226', 'P226 海军手枪', '9×19mm', 0.90, { recL: 0.176, grip: { angle: -20, tex: 'checkering' }, mag: { cap: 15 }, serrations: 4, color: 0x272a30, metalColor: 0x8f969f }],
    ['pistol_deagle', '沙漠之鹰', '.50 AE', 2.00, { recL: 0.186, barrelM: 0.016, barrelR: 0.0118, grip: { angle: -14, tex: 'checkering' }, mag: { cap: 7 }, serrations: 6, color: 0x3a3d43, metalColor: 0x8d949f, roughness: 0.38 }],
    ['pistol_beretta92', '92 型手枪', '9×19mm', 0.80, { recL: 0.174, grip: { angle: -18, tex: 'grooves' }, mag: { cap: 15 }, serrations: 6, color: 0x1c1f24, metalColor: 0x7f868f }],
    ['pistol_wa1911', 'WA1911 定制手枪', '.45 ACP', 1.25, { recL: 0.170, grip: { angle: -18, tex: 'ridges' }, mag: { cap: 10 }, serrations: 7, color: 0x33373d, metalColor: 0xa2a9b3 }],
    ['pistol_vp9', 'VP9 手枪', '9×19mm', 0.63, { receiver: 'polymer', recL: 0.168, grip: { angle: -17, tex: 'stipple' }, mag: { cap: 18 }, serrations: 7, color: 0x22252a, polyColor: 0x15171b, metalness: 0.25 }],
    ['pistol_g17c', 'G17C 全息手枪', '9×19mm', 0.64, { receiver: 'polymer', recL: 0.171, grip: { angle: -16, tex: 'stipple' }, mag: { cap: 17 }, serrations: 6, sight: { type: 'holo' }, color: 0x1b1e23, polyColor: 0x131519, metalness: 0.22 }],
    ['pistol_mk18', 'MK18 补偿型手枪', '9×19mm', 0.72, { recL: 0.172, barrelM: 0.014, grip: { angle: -17, tex: 'ridges' }, mag: { cap: 17 }, serrations: 5, slide: { len: 0 }, sight: { type: 'suppressor' }, color: 0x212429, metalColor: 0x828995 }],
    ['pistol_deagle_gold', '沙漠之鹰 镀金版', '.50 AE', 2.10, { recL: 0.184, barrelM: 0.014, barrelR: 0.0116, grip: { angle: -13, tex: 'ridges' }, mag: { cap: 7 }, serrations: 6, color: 0x5a4a22, metalColor: 0xc0a052, metalness: 0.85, roughness: 0.22 }],
  ],
  revolver: [
    ['revolver_m1911', 'M1911 左轮', '.45 ACP', 1.10, { recL: 0.094, barrelM: 0.116, grip: { angle: -22 }, cylinder: { r: 0.023, w: 0.040, z: 0.072 }, color: 0x2f3339, metalColor: 0x969da7 }],
    ['revolver_python', '蟒蛇 357 左轮', '.357 Magnum', 1.30, { recL: 0.098, barrelM: 0.126, barrelR: 0.0112, grip: { angle: -24, tex: 'ridges' }, cylinder: { r: 0.025, w: 0.042, z: 0.078 }, color: 0x1d2025, metalColor: 0x7f868f }],
    ['revolver_judges', '审判者 双弹鼓左轮', '.357 Magnum', 1.60, { recL: 0.100, barrelM: 0.120, grip: { angle: -23, tex: 'checkering' }, cylinder: { r: 0.028, w: 0.048, z: 0.080 }, color: 0x2a2d33, metalColor: 0x9098a2 }],
    ['revolver_magnum', '.44 马格南左轮', '.44 Magnum', 1.50, { recL: 0.096, barrelM: 0.128, barrelR: 0.0116, grip: { angle: -25, tex: 'checkering' }, cylinder: { r: 0.024, w: 0.041, z: 0.074 }, color: 0x23262b, metalColor: 0x8a919b }],
    ['revolver_ragingbull', '斗牛犬左轮', '.50 AE', 2.00, { recL: 0.101, barrelM: 0.130, barrelR: 0.0124, grip: { angle: -21, tex: 'ridges' }, cylinder: { r: 0.027, w: 0.046, z: 0.080 }, color: 0x34383e, metalColor: 0x9aa1ab }],
    ['revolver_snub', '小型左轮', '.38 Special', 0.55, { recL: 0.092, barrelM: 0.114, barrelR: 0.0096, grip: { angle: -20, tex: 'stipple' }, cylinder: { r: 0.020, w: 0.034, z: 0.070 }, color: 0x2c2f35, metalColor: 0x8d949e }],
    ['revolver_model28', '28 型警用左轮', '.38 Special', 1.00, { recL: 0.094, barrelM: 0.112, grip: { angle: -22, tex: 'checkering' }, cylinder: { r: 0.022, w: 0.038, z: 0.074 }, color: 0x26292e, metalColor: 0x8b929c }],
    ['revolver_finch', '芬奇掩体左轮', '.38 Special', 1.15, { recL: 0.095, barrelM: 0.112, grip: { angle: -23, tex: 'grooves' }, cylinder: { r: 0.024, w: 0.042, z: 0.074 }, color: 0x30343a, metalColor: 0x939aa4 }],
    ['revolver_double', '双动袖珍左轮', '.32 S&W', 0.85, { recL: 0.090, barrelM: 0.118, barrelR: 0.0096, grip: { angle: -19, tex: 'panel' }, cylinder: { r: 0.021, w: 0.036, z: 0.068 }, color: 0x2e3238, metalColor: 0x8f969f }],
    ['revolver_deagle', '沙漠之鹰左轮', '.50 AE', 1.90, { recL: 0.104, barrelM: 0.124, barrelR: 0.0122, grip: { angle: -20, tex: 'ridges' }, cylinder: { r: 0.028, w: 0.047, z: 0.082 }, color: 0x383c42, metalColor: 0x9ba2ac }],
    ['revolver_rail', '铁路左轮', '.357 Magnum', 1.35, { recL: 0.097, barrelM: 0.122, grip: { angle: -24, tex: 'grooves' }, cylinder: { r: 0.025, w: 0.043, z: 0.076 }, color: 0x1f2227, metalColor: 0x848b95 }],
    ['revolver_target', '竞技靶场左轮', '.357 Magnum', 1.40, { recL: 0.102, barrelM: 0.134, barrelR: 0.0114, grip: { angle: -22, tex: 'checkering' }, cylinder: { r: 0.026, w: 0.045, z: 0.079 }, color: 0x2e3238, metalColor: 0xa3aab4, roughness: 0.24 }],
  ],
  smg: [
    ['smg_mp5', 'MP5 冲锋枪', '9×19mm', 2.90, { recL: 0.232, barrelM: 0.092, grip: { angle: 6 }, mag: { cap: 30 }, stock: { type: 'telescoping', len: 0.130 }, sight: { type: 'iron' }, color: 0x25282e, metalColor: 0x848b95 }],
    ['smg_uzi', 'UZI 冲锋枪', '9×19mm', 3.50, { receiver: 'polymer', recL: 0.238, barrelM: 0.086, grip: { angle: 8, tex: 'grooves' }, mag: { cap: 32 }, stock: { type: 'folding', len: 0.120 }, color: 0x1d2025, polyColor: 0x141619, metalness: 0.30 }],
    ['smg_p90', 'P90 冲锋枪', '5.7×28mm', 2.60, { receiver: 'rounded', recL: 0.300, barrelM: 0.070, grip: { angle: 10, tex: 'ridges' }, mag: { cap: 50 }, stock: { type: 'folding', len: 0.110 }, sight: { type: 'optic' }, color: 0x22252a, polyColor: 0x16181c }],
    ['smg_vector', 'Vector 冲锋枪', '.45 ACP', 2.60, { receiver: 'polymer', recL: 0.244, barrelM: 0.088, grip: { angle: 5, tex: 'stipple' }, mag: { cap: 25 }, stock: { type: 'folding', len: 0.126 }, sight: { type: 'reddot' }, color: 0x1a1d21, polyColor: 0x121417, metalness: 0.28 }],
    ['smg_mp7', 'MP7 个人防卫武器', '4.6×30mm', 1.90, { receiver: 'polymer', recL: 0.226, barrelM: 0.098, grip: { angle: 4, tex: 'ridges' }, mag: { cap: 40 }, stock: { type: 'telescoping', len: 0.118 }, sight: { type: 'optic' }, color: 0x1b1e22, polyColor: 0x131518, metalness: 0.32 }],
    ['smg_mac10', 'MAC-10 冲锋枪', '.45 ACP', 2.50, { receiver: 'rect', recL: 0.228, barrelM: 0.084, grip: { angle: 12, tex: 'panel' }, mag: { cap: 30 }, stock: { type: 'folding', len: 0.126 }, sight: { type: 'iron' }, color: 0x202327, metalColor: 0x7d848e }],
    ['smg_vmp', 'VMP 冲锋枪', '.45 ACP', 2.70, { receiver: 'polymer', recL: 0.236, barrelM: 0.090, grip: { angle: 7, tex: 'grooves' }, mag: { cap: 30 }, stock: { type: 'folding', len: 0.128 }, sight: { type: 'iron' }, color: 0x23262c, polyColor: 0x15171b }],
    ['smg_vmp9', 'VMP9 手枪型冲锋枪', '9×19mm', 1.90, { receiver: 'polymer', recL: 0.210, barrelM: 0.080, grip: { angle: -10, tex: 'stipple' }, mag: { cap: 15 }, stock: { type: 'none', len: 0 }, sight: { type: 'iron' }, color: 0x212429, polyColor: 0x141619 }],
    ['smg_saiga', 'Saiga 12 短管', '12 号', 3.80, { receiver: 'rect', recL: 0.246, barrelM: 0.150, barrelR: 0.0132, grip: { angle: 8, tex: 'checkering' }, mag: { type: 'box', cap: 20, z: 0.096, len: 0.140, w: 0.030, d: 0.044 }, stock: { type: 'fixed', len: 0.150 }, sight: { type: 'iron' }, color: 0x24272c, metalColor: 0x838a94 }],
    ['smg_bizon', '比宗 冲锋枪', '9×19mm', 2.60, { receiver: 'polymer', recL: 0.240, barrelM: 0.086, grip: { angle: 6, tex: 'panel' }, mag: { type: 'drum', cap: 53, z: 0.090, r: 0.046, w: 0.036 }, stock: { type: 'folding', len: 0.124 }, sight: { type: 'reddot' }, color: 0x1e2125, polyColor: 0x15171b }],
    ['smg_p90x', 'P90X 改装型', '4.6×30mm', 2.70, { receiver: 'rounded', recL: 0.302, barrelM: 0.068, grip: { angle: 11, tex: 'ridges' }, mag: { cap: 50 }, stock: { type: 'folding', len: 0.112 }, sight: { type: 'optic' }, color: 0x272a30, polyColor: 0x181a1e }],
    ['smg_mp9', 'MP9 冲锋枪', '9×19mm', 1.90, { receiver: 'polymer', recL: 0.224, barrelM: 0.094, grip: { angle: 3, tex: 'stipple' }, mag: { cap: 30 }, stock: { type: 'telescoping', len: 0.116 }, sight: { type: 'suppressor' }, color: 0x1f2227, polyColor: 0x141619, metalness: 0.26 }],
  ],
  rifle: [
    ['rifle_m4', 'M4 卡宾枪', '5.56×45mm', 3.50, { recL: 0.278, barrelM: 0.298, grip: { angle: 10, tex: 'ridges' }, mag: { cap: 30 }, stock: { type: 'telescoping', len: 0.230 }, sight: { type: 'reddot' }, color: 0x25282e, polyColor: 0x16181c, metalColor: 0x7f868f }],
    ['rifle_ak74', 'AK-74 突击步枪', '5.45×39mm', 3.40, { receiver: 'rounded', recL: 0.276, barrelM: 0.305, grip: { angle: 16, tex: 'checkering' }, mag: { type: 'curve', cap: 30, z: 0.098, len: 0.190, w: 0.026, d: 0.046 }, stock: { type: 'fixed', len: 0.240 }, sight: { type: 'iron' }, color: 0x2b2b26, polyColor: 0x3d3222, metalColor: 0x7d847e }],
    ['rifle_m16', 'M16 突击步枪', '5.56×45mm', 3.00, { receiver: 'rect', recL: 0.272, barrelM: 0.310, grip: { angle: 8, tex: 'panel' }, mag: { cap: 30 }, stock: { type: 'fixed', len: 0.235 }, sight: { type: 'iron' }, color: 0x212429, polyColor: 0x15171b, metalColor: 0x7c838d }],
    ['rifle_scarh', 'SCAR-H 突击步枪', '7.62×51mm', 3.50, { receiver: 'rect', recL: 0.286, barrelM: 0.296, barrelR: 0.0128, grip: { angle: 9, tex: 'ridges' }, mag: { cap: 20 }, stock: { type: 'telescoping', len: 0.236 }, sight: { type: 'optic' }, color: 0x3a3227, polyColor: 0x2e2a20, metalColor: 0x878d97 }],
    ['rifle_akm', 'AKM 突击步枪', '7.62×39mm', 3.10, { receiver: 'rounded', recL: 0.274, barrelM: 0.302, grip: { angle: 17, tex: 'checkering' }, mag: { type: 'curve', cap: 30, z: 0.096, len: 0.186, w: 0.026, d: 0.045 }, stock: { type: 'fixed', len: 0.238 }, sight: { type: 'iron' }, color: 0x2a2a25, polyColor: 0x3b3020, metalColor: 0x7a817b }],
    ['rifle_m14', 'M14 精确步枪', '7.62×51mm', 4.10, { receiver: 'rect', recL: 0.290, barrelM: 0.312, barrelR: 0.0132, grip: { angle: 11, tex: 'checkering' }, mag: { cap: 20 }, stock: { type: 'fixed', len: 0.246 }, sight: { type: 'optic' }, color: 0x33372d, polyColor: 0x24281f, metalColor: 0x8a919b }],
    ['rifle_l85', 'L85 步枪', '5.56×45mm', 4.90, { receiver: 'rect', recL: 0.284, barrelM: 0.304, grip: { angle: 10, tex: 'grooves' }, mag: { cap: 30 }, stock: { type: 'fixed', len: 0.244 }, sight: { type: 'optic' }, color: 0x272a30, polyColor: 0x181a1e, metalColor: 0x848b95 }],
    ['rifle_aug', 'AUG 无托步枪', '5.56×45mm', 3.80, { receiver: 'rounded', recL: 0.294, barrelM: 0.308, grip: { angle: 6, tex: 'ridges' }, mag: { cap: 30 }, stock: { type: 'none', len: 0 }, sight: { type: 'optic' }, color: 0x2c2f35, polyColor: 0x1a1c20, metalColor: 0x838a94 }],
    ['rifle_galil', 'Galil 突击步枪', '5.56×45mm', 3.50, { receiver: 'rounded', recL: 0.280, barrelM: 0.306, grip: { angle: 14, tex: 'checkering' }, mag: { type: 'curve', cap: 35, z: 0.100, len: 0.192, w: 0.027, d: 0.046 }, stock: { type: 'fixed', len: 0.242 }, sight: { type: 'iron' }, color: 0x2a2a25, polyColor: 0x3a3021, metalColor: 0x7b827c }],
    ['rifle_sig550', 'SIG 550 步枪', '5.56×45mm', 4.10, { receiver: 'rect', recL: 0.282, barrelM: 0.302, grip: { angle: 9, tex: 'panel' }, mag: { cap: 30 }, stock: { type: 'telescoping', len: 0.242 }, sight: { type: 'reddot' }, color: 0x23262b, polyColor: 0x15171b, metalColor: 0x7d848e }],
    ['rifle_ak12', 'AK-12 突击步枪', '5.45×39mm', 3.60, { receiver: 'rounded', recL: 0.286, barrelM: 0.304, grip: { angle: 15, tex: 'checkering' }, mag: { type: 'curve', cap: 30, z: 0.100, len: 0.188, w: 0.026, d: 0.046 }, stock: { type: 'telescoping', len: 0.240 }, sight: { type: 'reddot' }, color: 0x292a25, polyColor: 0x3b3122, metalColor: 0x7c837d }],
    ['rifle_qbz95', 'QBZ-95 突击步枪', '5.8×42mm', 3.90, { receiver: 'rect', recL: 0.288, barrelM: 0.300, barrelR: 0.0122, grip: { angle: 13, tex: 'grooves' }, mag: { cap: 30 }, stock: { type: 'none', len: 0 }, sight: { type: 'optic' }, color: 0x26292e, polyColor: 0x17191d, metalColor: 0x818892 }],
  ],
  shotgun: [
    ['shotgun_m870', '莫斯汀 870 霰弹枪', '12 号', 3.60, { recL: 0.198, barrelM: 0.500, grip: { angle: 16, tex: 'checkering' }, stock: { type: 'wood', len: 0.282 }, pump: { len: 0.150, r: 0.026, z: 0.212 }, color: 0x2b2b26, polyColor: 0x4a3520, metalColor: 0x82898f }],
    ['shotgun_m12', 'M12 泵动霰弹枪', '12 号', 3.40, { recL: 0.202, barrelM: 0.496, grip: { angle: 18, tex: 'ridges' }, stock: { type: 'fixed', len: 0.276 }, pump: { len: 0.156, r: 0.025, z: 0.214 }, color: 0x24272c, polyColor: 0x17191d, metalColor: 0x7f868f }],
    ['shotgun_s12', 'S12 战术霰弹枪', '12 号', 3.20, { receiver: 'rounded', recL: 0.196, barrelM: 0.470, grip: { angle: 14, tex: 'panel' }, stock: { type: 'telescoping', len: 0.268 }, pump: { len: 0.144, r: 0.025, z: 0.208 }, color: 0x1e2126, polyColor: 0x141619, metalColor: 0x7a818b }],
    ['shotgun_ksg', 'KS-12 短管霰弹枪', '12 号', 3.60, { recL: 0.200, barrelM: 0.486, grip: { angle: 17, tex: 'grooves' }, stock: { type: 'wood', len: 0.278 }, pump: { len: 0.152, r: 0.027, z: 0.210 }, color: 0x2c2c27, polyColor: 0x453320, metalColor: 0x7f8680 }],
    ['shotgun_super90', 'Super 90 战术霰弹枪', '12 号', 3.40, { receiver: 'rect', recL: 0.194, barrelM: 0.462, barrelR: 0.0148, grip: { angle: 13, tex: 'ridges' }, stock: { type: 'folding', len: 0.266 }, pump: { len: 0.148, r: 0.026, z: 0.206 }, color: 0x23262b, polyColor: 0x15171b, metalColor: 0x828995 }],
    ['shotgun_m1897', '温彻斯特 1897', '12 号', 4.20, { recL: 0.206, barrelM: 0.512, grip: { angle: 19, tex: 'checkering' }, stock: { type: 'wood', len: 0.290 }, pump: { len: 0.158, r: 0.027, z: 0.216 }, color: 0x322a1e, polyColor: 0x543a22, metalColor: 0x8a8f96 }],
    ['shotgun_saiga12', 'Saiga 12K 霰弹枪', '12 号', 3.90, { receiver: 'rounded', recL: 0.204, barrelM: 0.478, grip: { angle: 16, tex: 'checkering' }, stock: { type: 'fixed', len: 0.272 }, pump: { len: 0.150, r: 0.026, z: 0.212 }, color: 0x2a2a25, polyColor: 0x3b3021, metalColor: 0x7c837d }],
    ['shotgun_benelli', '贝内利 M4 霰弹枪', '12 号', 3.60, { receiver: 'rounded', recL: 0.199, barrelM: 0.474, grip: { angle: 15, tex: 'ridges' }, stock: { type: 'fixed', len: 0.274 }, pump: { len: 0.146, r: 0.025, z: 0.210 }, color: 0x2a2d33, polyColor: 0x1a1c20, metalColor: 0x848b95 }],
    ['shotgun_striker', 'Striker 12 霰弹枪', '12 号', 3.30, { receiver: 'rect', recL: 0.193, barrelM: 0.456, grip: { angle: 12, tex: 'panel' }, stock: { type: 'telescoping', len: 0.262 }, pump: { len: 0.142, r: 0.024, z: 0.204 }, color: 0x212429, polyColor: 0x15171b, metalColor: 0x7c838d }],
    ['shotgun_veritas', 'Veritas 霰弹枪', '12 号', 3.50, { receiver: 'rounded', recL: 0.201, barrelM: 0.492, grip: { angle: 17, tex: 'grooves' }, stock: { type: 'wood', len: 0.280 }, pump: { len: 0.154, r: 0.026, z: 0.214 }, color: 0x2b2b26, polyColor: 0x4d3722, metalColor: 0x838a92 }],
    ['shotgun_ks12short', 'KS-12 短管版', '12 号', 3.20, { receiver: 'rounded', recL: 0.197, barrelM: 0.452, grip: { angle: 15, tex: 'ridges' }, stock: { type: 'wood', len: 0.258 }, pump: { len: 0.140, r: 0.025, z: 0.208 }, color: 0x2d2d28, polyColor: 0x463320, metalColor: 0x808780 }],
    ['shotgun_usas12', 'USAAS-12 无托霰弹枪', '12 号', 3.40, { receiver: 'rect', recL: 0.192, barrelM: 0.466, grip: { angle: 10, tex: 'panel' }, stock: { type: 'none', len: 0 }, pump: { len: 0.144, r: 0.025, z: 0.206 }, color: 0x1f2227, polyColor: 0x131518, metalColor: 0x7a818b }],
  ],
  sniper: [
    ['sniper_m24', 'M24 狙击步枪', '7.62×51mm', 5.49, { recL: 0.298, barrelM: 0.448, grip: { angle: 10, tex: 'checkering' }, stock: { type: 'fixed', len: 0.318 }, sight: { type: 'scope', len: 0.240, r: 0.024 }, color: 0x2b3026, polyColor: 0x1f241c, metalColor: 0x7d847e }],
    ['sniper_awm', 'AWM 狙击步枪', '.338 Lapua', 6.90, { recL: 0.302, barrelM: 0.460, barrelR: 0.0142, grip: { angle: 11, tex: 'ridges' }, stock: { type: 'fixed', len: 0.326 }, sight: { type: 'scope', len: 0.260, r: 0.026 }, color: 0x1f2227, polyColor: 0x141619, metalColor: 0x848b95 }],
    ['sniper_barrett', '巴雷特 M82 狙击步枪', '12.7×99mm', 14.0, { recL: 0.330, barrelM: 0.600, barrelR: 0.0180, recH: 0.070, recW: 0.034, grip: { angle: 8, tex: 'grooves' }, stock: { type: 'skeleton', len: 0.360 }, sight: { type: 'scope', len: 0.290, r: 0.031 }, color: 0x1b1e22, polyColor: 0x121417, metalColor: 0x757c86 }],
    ['sniper_sv98', 'SV-98 狙击步枪', '7.62×54mmR', 5.80, { recL: 0.300, barrelM: 0.452, grip: { angle: 12, tex: 'checkering' }, stock: { type: 'fixed', len: 0.322 }, sight: { type: 'scope', len: 0.250, r: 0.024 }, color: 0x33372d, polyColor: 0x24281f, metalColor: 0x8a919b }],
    ['sniper_m700', 'M700 狙击步枪', '7.62×51mm', 4.20, { recL: 0.294, barrelM: 0.438, grip: { angle: 10, tex: 'ridges' }, stock: { type: 'fixed', len: 0.312 }, sight: { type: 'scope', len: 0.230, r: 0.022 }, color: 0x2a2a25, polyColor: 0x3b3021, metalColor: 0x7c837d }],
    ['sniper_ct19', 'CT-19 狙击步枪', '7.62×54mmR', 4.60, { recL: 0.292, barrelM: 0.434, grip: { angle: 9, tex: 'panel' }, stock: { type: 'fixed', len: 0.308 }, sight: { type: 'scope', len: 0.220, r: 0.021 }, color: 0x24272c, polyColor: 0x16181c, metalColor: 0x818892 }],
    ['sniper_vss', 'VSS 微声狙击步枪', '9×39mm', 2.60, { recL: 0.250, barrelM: 0.330, barrelR: 0.0120, grip: { angle: 7, tex: 'ridges' }, stock: { type: 'skeleton', len: 0.250 }, sight: { type: 'scope', len: 0.190, r: 0.019 }, bipod: false, color: 0x212429, polyColor: 0x15171b, metalColor: 0x7d848e }],
    ['sniper_m40', 'M40 狙击步枪', '7.62×51mm', 5.20, { recL: 0.296, barrelM: 0.444, grip: { angle: 11, tex: 'checkering' }, stock: { type: 'fixed', len: 0.316 }, sight: { type: 'scope', len: 0.235, r: 0.023 }, color: 0x282b30, polyColor: 0x191b1f, metalColor: 0x838a94 }],
    ['sniper_wa338', 'WA338 狙击步枪', '.338 Lapua', 7.10, { recL: 0.304, barrelM: 0.464, barrelR: 0.0146, grip: { angle: 12, tex: 'ridges' }, stock: { type: 'fixed', len: 0.328 }, sight: { type: 'scope', len: 0.265, r: 0.027 }, color: 0x1d2025, polyColor: 0x131518, metalColor: 0x868d97 }],
    ['sniper_psg1', 'PSG-1 狙击步枪', '7.62×51mm', 8.50, { recL: 0.310, barrelM: 0.470, barrelR: 0.0140, grip: { angle: 10, tex: 'panel' }, stock: { type: 'fixed', len: 0.332 }, sight: { type: 'scope', len: 0.280, r: 0.028 }, color: 0x1e2126, polyColor: 0x141619, metalColor: 0x7a818b }],
    ['sniper_vtac', 'VTAC 狙击步枪', '7.62×51mm', 5.00, { recL: 0.299, barrelM: 0.446, grip: { angle: 9, tex: 'grooves' }, stock: { type: 'telescoping', len: 0.320 }, sight: { type: 'scope', len: 0.245, r: 0.024 }, color: 0x23262b, polyColor: 0x15171b, metalColor: 0x7f868f }],
    ['sniper_sr25m', 'SR-25M 射手步枪', '7.62×51mm', 4.90, { recL: 0.293, barrelM: 0.436, grip: { angle: 9, tex: 'checkering' }, stock: { type: 'fixed', len: 0.310 }, sight: { type: 'scope', len: 0.225, r: 0.022 }, color: 0x26292e, polyColor: 0x16181c, metalColor: 0x818892 }],
  ],
  lmg: [
    ['lmg_m249', 'M249 轻机枪', '5.56×45mm', 7.50, { recL: 0.338, barrelM: 0.418, grip: { angle: 12, tex: 'ridges' }, stock: { type: 'fixed', len: 0.298 }, mag: { type: 'box', cap: 200, z: 0.120, len: 0.150, w: 0.070, d: 0.110 }, sight: { type: 'optic' }, carry: false, color: 0x1f2226, polyColor: 0x131518, metalColor: 0x6f7681 }],
    ['lmg_m60', 'M60 通用机枪', '7.62×51mm', 12.20, { recL: 0.352, barrelM: 0.432, barrelR: 0.0164, grip: { angle: 13, tex: 'grooves' }, stock: { type: 'fixed', len: 0.306 }, mag: { type: 'box', cap: 200, z: 0.126, len: 0.160, w: 0.080, d: 0.120 }, sight: { type: 'optic' }, carry: false, color: 0x1b1e22, polyColor: 0x121417, metalColor: 0x6b727c }],
    ['lmg_rpk', 'RPK 轻机枪', '7.62×39mm', 7.50, { recL: 0.344, barrelM: 0.424, grip: { angle: 15, tex: 'checkering' }, stock: { type: 'fixed', len: 0.300 }, mag: { type: 'box', cap: 100, z: 0.118, len: 0.140, w: 0.066, d: 0.100 }, sight: { type: 'iron' }, carry: false, color: 0x2a2a25, polyColor: 0x3b3021, metalColor: 0x777e78 }],
    ['lmg_mk48', 'MK48 轻机枪', '7.62×51mm', 10.20, { recL: 0.356, barrelM: 0.428, barrelR: 0.0158, grip: { angle: 11, tex: 'panel' }, stock: { type: 'telescoping', len: 0.302 }, mag: { type: 'box', cap: 200, z: 0.124, len: 0.156, w: 0.078, d: 0.116 }, sight: { type: 'optic' }, carry: false, color: 0x1e2125, polyColor: 0x131518, metalColor: 0x717882 }],
    ['lmg_pkp', 'PKP 通用机枪', '7.62×54mmR', 9.10, { recL: 0.350, barrelM: 0.430, barrelR: 0.0160, grip: { angle: 14, tex: 'ridges' }, stock: { type: 'fixed', len: 0.304 }, mag: { type: 'box', cap: 100, z: 0.122, len: 0.146, w: 0.072, d: 0.108 }, sight: { type: 'optic' }, carry: false, color: 0x1c1f23, polyColor: 0x121417, metalColor: 0x6d747e }],
    ['lmg_bren', 'Bren 轻机枪', '7.62×51mm', 10.30, { recL: 0.358, barrelM: 0.426, barrelR: 0.0156, grip: { angle: 12, tex: 'grooves' }, stock: { type: 'fixed', len: 0.308 }, mag: { type: 'box', cap: 30, z: 0.130, len: 0.130, w: 0.058, d: 0.090 }, sight: { type: 'iron' }, carry: true, color: 0x23262b, polyColor: 0x15171b, metalColor: 0x737a84 }],
    ['lmg_mg4', 'MG4 通用机枪', '5.56×45mm', 7.90, { recL: 0.340, barrelM: 0.414, grip: { angle: 10, tex: 'ridges' }, stock: { type: 'fixed', len: 0.294 }, mag: { type: 'box', cap: 200, z: 0.116, len: 0.148, w: 0.068, d: 0.104 }, sight: { type: 'optic' }, carry: false, color: 0x202327, polyColor: 0x141619, metalColor: 0x717882 }],
    ['lmg_minimi', 'FN Minimi 轻机枪', '5.56×45mm', 6.00, { recL: 0.332, barrelM: 0.410, grip: { angle: 9, tex: 'panel' }, stock: { type: 'telescoping', len: 0.292 }, mag: { type: 'box', cap: 200, z: 0.114, len: 0.144, w: 0.064, d: 0.098 }, sight: { type: 'optic' }, carry: false, color: 0x191c20, polyColor: 0x121417, metalColor: 0x6b727c }],
    ['lmg_m1919', 'M1919 重机枪', '.30-06', 10.60, { recL: 0.360, barrelM: 0.436, barrelR: 0.0168, grip: { angle: 15, tex: 'checkering' }, stock: { type: 'fixed', len: 0.310 }, mag: { type: 'box', cap: 100, z: 0.128, len: 0.150, w: 0.076, d: 0.112 }, sight: { type: 'iron' }, carry: false, color: 0x272a30, polyColor: 0x181a1e, metalColor: 0x787f89 }],
    ['lmg_m134', 'M134 迷你炮', '12.7×99mm', 12.50, { recL: 0.364, barrelM: 0.452, barrelR: 0.0190, recH: 0.082, recW: 0.038, grip: { angle: 10, tex: 'panel' }, stock: { type: 'skeleton', len: 0.312 }, mag: { type: 'box', cap: 200, z: 0.130, len: 0.158, w: 0.082, d: 0.120 }, sight: { type: 'optic' }, carry: false, color: 0x1a1d21, polyColor: 0x111316, metalColor: 0x6e757f }],
    ['lmg_type80', '80 式通用机枪', '7.62×51mm', 8.70, { recL: 0.346, barrelM: 0.422, grip: { angle: 13, tex: 'ridges' }, stock: { type: 'fixed', len: 0.302 }, mag: { type: 'box', cap: 200, z: 0.120, len: 0.146, w: 0.070, d: 0.106 }, sight: { type: 'iron' }, carry: true, color: 0x1d2025, polyColor: 0x121417, metalColor: 0x737a84 }],
    ['lmg_m250', 'M250 通用机枪', '7.62×51mm', 10.50, { recL: 0.354, barrelM: 0.434, barrelR: 0.0162, grip: { angle: 11, tex: 'grooves' }, stock: { type: 'fixed', len: 0.306 }, mag: { type: 'box', cap: 100, z: 0.126, len: 0.152, w: 0.074, d: 0.110 }, sight: { type: 'optic' }, carry: false, color: 0x212429, polyColor: 0x141619, metalColor: 0x767d87 }],
  ],
  pistol_shotgun: [
    ['pshot_m870', '莫斯汀 870 短管', '12 号', 3.30, { recL: 0.158, barrelM: 0.164, grip: { angle: 4, tex: 'checkering' }, stock: { type: 'folding', len: 0.142 }, pump: { len: 0.100, r: 0.023, z: 0.206 }, color: 0x2b2b26, polyColor: 0x4a3520, metalColor: 0x82898f }],
    ['pshot_usas', 'USAAS-12 手枪式', '12 号', 3.40, { receiver: 'rounded', recL: 0.162, barrelM: 0.158, grip: { angle: 2, tex: 'panel' }, stock: { type: 'folding', len: 0.138 }, pump: { len: 0.098, r: 0.023, z: 0.210 }, color: 0x1f2227, polyColor: 0x131518, metalColor: 0x7a818b }],
    ['pshot_riot', 'Riot 460 短管', '12 号', 2.60, { recL: 0.154, barrelM: 0.150, grip: { angle: 6, tex: 'ridges' }, stock: { type: 'telescoping', len: 0.134 }, pump: { len: 0.094, r: 0.022, z: 0.202 }, color: 0x23262b, polyColor: 0x15171b, metalColor: 0x7f868f }],
    ['pshot_cfp98', 'CFP-98 手枪霰弹枪', '12 号', 3.00, { receiver: 'polymer', recL: 0.156, barrelM: 0.152, grip: { angle: 3, tex: 'stipple' }, stock: { type: 'folding', len: 0.136 }, pump: { len: 0.096, r: 0.023, z: 0.204 }, color: 0x1d2025, polyColor: 0x131518, metalness: 0.30 }],
    ['pshot_mcs', 'MCS 手枪霰弹枪', '12 号', 2.80, { recL: 0.152, barrelM: 0.146, grip: { angle: 7, tex: 'grooves' }, stock: { type: 'folding', len: 0.132 }, pump: { len: 0.092, r: 0.022, z: 0.200 }, color: 0x212429, polyColor: 0x141619, metalColor: 0x7c838d }],
    ['pshot_sr1', 'SR1 短管霰弹枪', '12 号', 3.00, { recL: 0.160, barrelM: 0.156, grip: { angle: 1, tex: 'checkering' }, stock: { type: 'telescoping', len: 0.140 }, pump: { len: 0.098, r: 0.023, z: 0.208 }, color: 0x282b30, polyColor: 0x191b1f, metalColor: 0x838a94 }],
    ['pshot_maresman', '马尔斯曼 短管', '12 号', 2.70, { recL: 0.150, barrelM: 0.142, grip: { angle: 9, tex: 'panel' }, stock: { type: 'folding', len: 0.130 }, pump: { len: 0.090, r: 0.021, z: 0.198 }, color: 0x26292e, polyColor: 0x17191d, metalColor: 0x818892 }],
    ['pshot_neostead', '新型短管霰弹枪', '12 号', 3.10, { receiver: 'rounded', recL: 0.164, barrelM: 0.166, grip: { angle: 5, tex: 'ridges' }, stock: { type: 'folding', len: 0.144 }, pump: { len: 0.102, r: 0.024, z: 0.212 }, color: 0x1b1e22, polyColor: 0x121417, metalColor: 0x767d87 }],
    ['pshot_m500', 'M500 短管', '12 号', 3.20, { recL: 0.158, barrelM: 0.160, grip: { angle: 6, tex: 'stipple' }, stock: { type: 'wood', len: 0.146 }, pump: { len: 0.100, r: 0.023, z: 0.206 }, color: 0x322a1e, polyColor: 0x543a22, metalColor: 0x8a8f96 }],
    ['pshot_s12', 'S12 手枪式霰弹枪', '12 号', 3.00, { receiver: 'rounded', recL: 0.157, barrelM: 0.154, grip: { angle: 2, tex: 'grooves' }, stock: { type: 'folding', len: 0.138 }, pump: { len: 0.097, r: 0.023, z: 0.205 }, color: 0x1e2126, polyColor: 0x141619, metalColor: 0x7a818b }],
    ['pshot_sting', '斯廷格 短管', '12 号', 2.60, { recL: 0.148, barrelM: 0.140, grip: { angle: 10, tex: 'panel' }, stock: { type: 'folding', len: 0.128 }, pump: { len: 0.088, r: 0.021, z: 0.196 }, color: 0x2a2d33, polyColor: 0x1a1c20, metalColor: 0x848b95 }],
    ['pshot_fostech', '折叠托战术霰弹枪', '12 号', 3.00, { receiver: 'polymer', recL: 0.155, barrelM: 0.158, grip: { angle: 4, tex: 'ridges' }, stock: { type: 'folding', len: 0.140 }, pump: { len: 0.099, r: 0.023, z: 0.203 }, color: 0x202327, polyColor: 0x131518, metalness: 0.28 }],
  ],
  marksman: [
    ['md_m14ebr', 'M14 EBR 射手步枪', '7.62×51mm', 5.60, { recL: 0.300, barrelM: 0.378, barrelR: 0.0130, grip: { angle: 11, tex: 'checkering' }, stock: { type: 'fixed', len: 0.262 }, sight: { type: 'optic', len: 0.150 }, color: 0x33372d, polyColor: 0x24281f, metalColor: 0x8a919b }],
    ['md_sks', 'SKS 射手步枪', '7.62×39mm', 3.85, { receiver: 'rounded', recL: 0.288, barrelM: 0.372, grip: { angle: 13, tex: 'checkering' }, mag: { type: 'stick', cap: 10, z: 0.096, len: 0.110, w: 0.026, d: 0.044 }, stock: { type: 'fixed', len: 0.254 }, sight: { type: 'optic', len: 0.140 }, color: 0x3a2f1f, polyColor: 0x543a22, metalColor: 0x8a8f96 }],
    ['md_dmr14', 'DMR-14 射手步枪', '7.62×51mm', 4.60, { recL: 0.304, barrelM: 0.386, grip: { angle: 10, tex: 'ridges' }, stock: { type: 'fixed', len: 0.266 }, sight: { type: 'optic', len: 0.160 }, color: 0x22252a, polyColor: 0x15171b, metalColor: 0x7d848e }],
    ['md_fal', 'FAL 射手步枪', '7.62×51mm', 4.90, { receiver: 'rounded', recL: 0.298, barrelM: 0.374, grip: { angle: 12, tex: 'panel' }, mag: { type: 'stick', cap: 20, z: 0.098, len: 0.135, w: 0.026, d: 0.044 }, stock: { type: 'fixed', len: 0.258 }, sight: { type: 'optic', len: 0.155 }, color: 0x2a2a25, polyColor: 0x3b3021, metalColor: 0x7c837d }],
    ['md_vo10', 'VO-10 射手步枪', '7.62×51mm', 4.40, { recL: 0.296, barrelM: 0.370, grip: { angle: 9, tex: 'grooves' }, stock: { type: 'fixed', len: 0.254 }, sight: { type: 'optic', len: 0.145 }, color: 0x1f2227, polyColor: 0x141619, metalColor: 0x7a818b }],
    ['md_m110', 'M110 射手步枪', '7.62×51mm', 6.50, { recL: 0.308, barrelM: 0.392, barrelR: 0.0134, grip: { angle: 11, tex: 'ridges' }, stock: { type: 'fixed', len: 0.270 }, sight: { type: 'optic', len: 0.170 }, bipod: true, color: 0x23262b, polyColor: 0x15171b, metalColor: 0x808791 }],
    ['md_sr25', 'SR-25 精确射手步枪', '7.62×51mm', 4.90, { recL: 0.302, barrelM: 0.380, grip: { angle: 9, tex: 'checkering' }, stock: { type: 'fixed', len: 0.260 }, sight: { type: 'optic', len: 0.155 }, color: 0x26292e, polyColor: 0x16181c, metalColor: 0x818892 }],
    ['md_g36c', 'G36C 短型射手步枪', '5.56×45mm', 3.60, { receiver: 'rect', recL: 0.290, barrelM: 0.340, grip: { angle: 8, tex: 'ridges' }, mag: { type: 'stick', cap: 30, z: 0.094, len: 0.120, w: 0.026, d: 0.044 }, stock: { type: 'telescoping', len: 0.250 }, sight: { type: 'optic', len: 0.145 }, color: 0x24272c, polyColor: 0x16181c, metalColor: 0x7f868f }],
    ['md_augm', 'AUG 射手型', '5.56×45mm', 3.80, { receiver: 'rounded', recL: 0.296, barrelM: 0.372, grip: { angle: 6, tex: 'ridges' }, stock: { type: 'none', len: 0 }, sight: { type: 'optic', len: 0.150 }, color: 0x2c2f35, polyColor: 0x1a1c20, metalColor: 0x838a94 }],
    ['md_scarhdm', 'SCAR-H 精确型', '7.62×51mm', 4.20, { receiver: 'rect', recL: 0.294, barrelM: 0.368, barrelR: 0.0130, grip: { angle: 10, tex: 'panel' }, mag: { type: 'stick', cap: 20, z: 0.096, len: 0.128, w: 0.026, d: 0.044 }, stock: { type: 'telescoping', len: 0.256 }, sight: { type: 'optic', len: 0.150 }, color: 0x3a3227, polyColor: 0x2e2a20, metalColor: 0x878d97 }],
    ['md_hk417', 'HK417 射手步枪', '7.62×51mm', 4.90, { receiver: 'rect', recL: 0.306, barrelM: 0.384, grip: { angle: 10, tex: 'checkering' }, mag: { type: 'stick', cap: 20, z: 0.098, len: 0.132, w: 0.026, d: 0.044 }, stock: { type: 'fixed', len: 0.264 }, sight: { type: 'optic', len: 0.160 }, color: 0x1c1f24, polyColor: 0x131518, metalColor: 0x737a84 }],
    ['md_sa58', 'SA-58 射手步枪', '7.62×51mm', 4.30, { receiver: 'rounded', recL: 0.300, barrelM: 0.376, grip: { angle: 14, tex: 'grooves' }, mag: { type: 'stick', cap: 20, z: 0.100, len: 0.130, w: 0.027, d: 0.045 }, stock: { type: 'fixed', len: 0.258 }, sight: { type: 'optic', len: 0.150 }, color: 0x2a2a25, polyColor: 0x3b3021, metalColor: 0x7b827c }],
  ],
  throw: [
    ['throw_frag', '破片手雷', 'M26 装药', 0.40, { bodyR: 0.032, bodyLen: 0.105, noseLen: 0.032, tailLen: 0.063, spoon: true, color: 0x3a4432, metalColor: 0x9aa0a8 }],
    ['throw_flash', '闪光弹', 'M24 装药', 0.25, { bodyR: 0.028, bodyLen: 0.100, noseLen: 0.030, tailLen: 0.070, spoon: true, color: 0x4a4a52, metalColor: 0xa8aeb6 }],
    ['throw_smoke', '烟雾弹', 'M18 装药', 0.30, { bodyR: 0.029, bodyLen: 0.098, noseLen: 0.031, tailLen: 0.071, spoon: true, color: 0x3d4a52, metalColor: 0x98a0a8 }],
    ['throw_molotov', '燃烧瓶', '汽油 0.5 L', 0.60, { bodyR: 0.034, bodyLen: 0.170, noseLen: 0.050, tailLen: 0.0, bottle: true, color: 0x2f4a32, metalColor: 0x8d949c }],
    ['throw_tear', '催泪弹', 'M15 装药', 0.22, { bodyR: 0.026, bodyLen: 0.096, noseLen: 0.029, tailLen: 0.075, spoon: true, color: 0x44423a, metalColor: 0x9c9a94 }],
    ['throw_emp', 'EMP 手雷', '脉冲装药', 0.55, { bodyR: 0.031, bodyLen: 0.106, noseLen: 0.031, tailLen: 0.063, spoon: true, color: 0x2f3a4a, metalColor: 0x9aa4b0 }],
    ['throw_incendiary', '磷燃烧弹', 'M30 装药', 0.42, { bodyR: 0.033, bodyLen: 0.108, noseLen: 0.032, tailLen: 0.060, spoon: true, color: 0x4a3428, metalColor: 0xa09488 }],
    ['throw_stun', '震爆弹', 'M22 装药', 0.28, { bodyR: 0.027, bodyLen: 0.099, noseLen: 0.030, tailLen: 0.071, spoon: true, color: 0x3a3a44, metalColor: 0x9aa0aa }],
    ['throw_marker', '信号弹', 'Mg 装药', 0.20, { bodyR: 0.020, bodyLen: 0.150, noseLen: 0.020, tailLen: 0.040, marker: true, color: 0x7a2a22, metalColor: 0xb0a090 }],
    ['throw_pipe', '管道炸弹', '自制装药', 0.90, { bodyR: 0.024, bodyLen: 0.220, noseLen: 0.020, tailLen: 0.040, pipe: true, color: 0x4a4a44, metalColor: 0xa0a096 }],
    ['throw_bait', '诱饵罐', '诱饵剂', 0.35, { bodyR: 0.036, bodyLen: 0.120, noseLen: 0.028, tailLen: 0.052, color: 0x3c3a30, metalColor: 0x9a988e }],
    ['throw_decoy', '诱饵装置', '电子干扰', 0.30, { bodyR: 0.033, bodyLen: 0.112, noseLen: 0.030, tailLen: 0.058, spoon: true, color: 0x2a3238, metalColor: 0x8e98a0 }],
  ],
};

/* ============================================================
   七、规格表组装
   ============================================================ */

function mergeNested(base, over) {
  if (over === null) return null;
  if (over === undefined) return base ? { ...base } : null;
  return { ...(base || {}), ...over };
}

/** 把一条变体记录展开成完整规格。 */
function expandSpec(kind, v) {
  const base = KIND_BASE[kind];
  const [id, name, caliber, weightKg, over] = v;
  const spec = {
    id, kind, name, caliber, weightKg,
    ...base,
    ...over,
  };
  spec.slide = mergeNested(base.slide, over.slide);
  spec.grip = mergeNested(base.grip, over.grip);
  spec.mag = mergeNested(base.mag, over.mag);
  spec.stock = mergeNested(base.stock, over.stock);
  spec.sight = mergeNested(base.sight, over.sight);
  spec.handguard = mergeNested(base.handguard, over.handguard);
  spec.cylinder = mergeNested(base.cylinder, over.cylinder);
  spec.pump = mergeNested(base.pump, over.pump);
  // 弹匣默认跟握把走（装在握把井里，角度同握把）
  if (spec.mag.type === 'box' || spec.mag.type === 'stick') {
    if (spec.mag.z === undefined) spec.mag.z = spec.grip.z;
    if (spec.mag.angle === undefined) spec.mag.angle = spec.grip.angle;
  }
  // 「消音器/抑制器」是瞄具表里的一项：它同时意味着枪口装了抑制器
  spec.muzzleEff = spec.sight.type === 'suppressor' ? 'suppressor' : spec.muzzle;
  return spec;
}

function buildSpecs() {
  const list = [];
  for (const kind of Object.keys(VARIANTS)) {
    for (const v of VARIANTS[kind]) list.push(expandSpec(kind, v));
  }
  /* 整枪长度必须两两不同，否则两把枪的包围盒会一模一样 ——
     那说明型号表只是复制粘贴。机匣长度是唯一能线性改动整枪长度的量，
     所以在这里做一次去重微调（确定性、可复现）。 */
  const used = new Set();
  for (const s of list) {
    let guard = 0;
    while (used.has(+extentOf(s).total.toFixed(6)) && guard++ < 400) {
      // 机匣长度是唯一能线性改动整枪长度的量（投掷物改弹体长度）
      if (s.kind === 'throw') s.bodyLen = +(s.bodyLen + 0.0012).toFixed(4);
      else s.recL = +(s.recL + 0.0012).toFixed(4);
    }
    used.add(+extentOf(s).total.toFixed(6));
  }
  for (const s of list) {
    const e = extentOf(s);
    s.lengthM = +e.total.toFixed(4);
    s.frontZ = +e.front.toFixed(4);
    s.rearZ = +e.rear.toFixed(4);
    s.barrelM = +s.barrelM.toFixed(4);
  }
  return list;
}

export const WEAPON_SPECS = buildSpecs();

const SPEC_BY_ID = new Map(WEAPON_SPECS.map((s) => [s.id, s]));

/** 按 id 查规格，找不到返回 null。 */
export function findWeapon(id) {
  return SPEC_BY_ID.get(id) || null;
}

/* ============================================================
   八、构建器
   ============================================================ */

const EXPONENT = { rect: 7.0, rounded: 3.2, tubular: 2.0, polymer: 4.4 };

function buildReceiver(spec, ctx) {
  const { put, fine } = ctx;
  const recBottom = spec.recBottom;
  const recTop = recBottom + spec.recH;
  const shape = spec.receiver;
  const n = fine ? 5 : 3;
  const secs = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);            // 0 = 前端, 1 = 后端
    const z = spec.recL * (1 - t);    // z 递减 → 放样法线朝外
    let hw = spec.recW / 2;
    if (shape === 'polymer') hw *= 0.74 + 0.32 * t;
    else if (shape === 'rounded') hw *= 0.9 + 0.1 * Math.sin(t * Math.PI);
    else if (shape === 'tubular') hw *= 0.98;
    else hw *= 0.94 + 0.06 * t;
    let yb = recBottom;
    let yt = recTop;
    if (shape === 'tubular') {         // 管状机匣以枪管轴线为心
      yb = spec.boreY - spec.recH / 2;
      yt = spec.boreY + spec.recH / 2;
    }
    secs.push({ z, hw, yb, yt });
  }
  put(ctx.mBody, loftZ(secs, fine ? 10 : 6, EXPONENT[shape], true));
}

function buildSlide(spec, ctx) {
  const { put, fine } = ctx;
  const s = spec.slide;
  if (!s) return;
  const recTop = spec.recBottom + spec.recH;
  const zFront = spec.recL + s.len;
  const zBack = -0.004;
  const yb = recTop - 0.008;
  const yt = recTop + s.h;
  const n = fine ? 4 : 2;
  const secs = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const z = zFront + (zBack - zFront) * t;
    let hw = s.w / 2;
    if (t > 0.8) hw *= 0.95;          // 套筒尾部略收
    secs.push({ z, hw, yb, yt });
  }
  put(ctx.mMetal, loftZ(secs, fine ? 10 : 6, 6.0, true));

  if (!fine) return;
  // 套筒纹路：两侧各一排短槽
  for (let k = 0; k < spec.serrations; k++) {
    const z = zBack + 0.010 + k * 0.0072;
    for (const side of [-1, 1]) {
      const g = box(0.004, s.h * 0.60, 0.0042);
      place(g, { x: side * (s.w / 2 + 0.0008), y: recTop + s.h * 0.46, z });
      put(MAT.dark, g);
    }
  }
  // 抛壳窗（右侧，深色内凹）
  if (spec.ejectPort) {
    const g = box(0.004, s.h * 0.32, 0.032);
    place(g, { x: s.w / 2 + 0.0012, y: recTop + s.h * 0.66, z: zFront - 0.058 });
    put(MAT.dark, g);
  }
}

function buildBarrel(spec, ctx) {
  const { put, fine } = ctx;
  if (spec.kind === 'throw') return;
  const over = 0.03;                    // 枪管往机匣里插一小段
  const len = spec.barrelM + over;
  const cz = spec.recL + (spec.barrelM - over) / 2;
  const g = tubeZ(spec.barrelR, spec.barrelR * 0.94, len, fine ? 10 : 6);
  place(g, { y: spec.boreY, z: cz });
  put(ctx.mMetal, g);
}

function buildMuzzle(spec, ctx) {
  const { put, fine } = ctx;
  const type = spec.muzzleEff || spec.muzzle;
  if (type === 'none') return;
  const frontBase = spec.recL + Math.max(spec.slide ? spec.slide.len : 0, spec.barrelM);
  const r = spec.barrelR;
  if (type === 'suppressor') {
    const len = MUZZLE_EXTRA.suppressor;
    const g = tubeZ(r * 1.85, r * 1.85, len, fine ? 12 : 6);
    place(g, { y: spec.boreY, z: frontBase + len / 2 });
    put(ctx.mDark, g);
    if (fine) {
      for (const dz of [0.006, len - 0.006]) {
        const cap = tubeZ(r * 2.0, r * 2.0, 0.010, fine ? 12 : 6);
        place(cap, { y: spec.boreY, z: frontBase + dz });
        put(ctx.mMetal, cap);
      }
    }
    return;
  }
  if (type === 'flash') {
    const len = MUZZLE_EXTRA.flash;
    const g = capsuleY(r * 1.1, r * 1.85, len, fine ? 10 : 6);
    g.rotateX(Math.PI / 2);
    place(g, { y: spec.boreY, z: frontBase + len / 2 });
    put(ctx.mMetal, g);
    return;
  }
  if (type === 'brake') {
    const len = MUZZLE_EXTRA.brake;
    const g = tubeZ(r * 1.7, r * 1.7, len, fine ? 10 : 6);
    place(g, { y: spec.boreY, z: frontBase + len / 2 });
    put(ctx.mMetal, g);
    if (fine) {
      for (const dz of [len * 0.35, len * 0.7]) {
        const slot = box(r * 3.4, r * 0.6, 0.004);
        place(slot, { y: spec.boreY, z: frontBase + dz });
        put(MAT.dark, slot);
      }
    }
    return;
  }
  // comp：短补偿器
  const len = MUZZLE_EXTRA.comp;
  const g = tubeZ(r * 1.45, r * 1.45, len, fine ? 8 : 6);
  place(g, { y: spec.boreY, z: frontBase + len / 2 });
  put(ctx.mMetal, g);
}

function buildGrip(spec, ctx) {
  const { put, fine } = ctx;
  const g = spec.grip;
  if (!g || g.len <= 0) return;
  const ang = (g.angle * Math.PI) / 180;
  const secs = gripSections(g);
  const geo = loftY(secs, fine ? 8 : 6);
  geo.rotateX(ang);
  geo.translate(0, spec.recBottom + 0.004, g.z);
  put(ctx.mPoly, geo);

  if (!fine || g.tex === 'none') return;
  /* 防滑纹：在握把的局部坐标里摆好，再跟握把一起倾斜，
     这样纹路始终贴着握把侧面。 */
  const local = [];
  const push = (w, h, d, x, y, z) => local.push({ w, h, d, x, y, z });
  if (g.tex === 'grooves' || g.tex === 'ridges') {
    const rows = g.tex === 'ridges' ? 3 : 4;
    for (let k = 0; k < rows; k++) {
      const y = -g.len * (0.24 + k * 0.19);
      push(g.w * 0.92, 0.005, g.d * 0.80, 0, y, 0);
    }
  } else if (g.tex === 'checkering') {
    for (let k = 0; k < 3; k++) {
      const y = -g.len * (0.26 + k * 0.20);
      push(g.w * 0.90, 0.0045, g.d * 0.86, 0, y, 0);
    }
    for (let k = 0; k < 3; k++) {
      const y = -g.len * (0.33 + k * 0.20);
      push(g.w * 0.55, 0.0045, g.d * 0.86, 0, y, 0);
    }
  } else if (g.tex === 'stipple') {
    for (let k = 0; k < 5; k++) {
      const y = -g.len * (0.22 + k * 0.14);
      push(g.w * 0.80, 0.004, g.d * 0.72, 0, y, 0);
    }
  } else if (g.tex === 'panel') {
    push(g.w * 0.86, g.len * 0.52, g.d * 0.70, 0, -g.len * 0.48, 0);
  }
  for (const p of local) {
    const geo2 = box(p.w, p.h, p.d);
    geo2.translate(p.x, p.y, p.z);      // 先摆到握把局部坐标
    geo2.rotateX(ang);                  // 再跟握把一起倾斜
    geo2.translate(0, spec.recBottom + 0.004, g.z);
    put(MAT.rubber, geo2);
  }
}

function buildTriggerGroup(spec, ctx) {
  const { put, fine } = ctx;
  if (!spec.guard) return;
  const g = spec.grip;
  const yb = spec.recBottom;
  const frontZ = g.z + g.d * 0.55 + 0.010;
  const guardW = 0.013;
  // 前立柱
  const post = box(guardW, 0.030, 0.010);
  place(post, { y: yb - 0.013, z: frontZ });
  put(ctx.mBody, post);
  // 底横梁
  const bot = box(guardW, 0.008, frontZ - (g.z + g.d * 0.20));
  place(bot, { y: yb - 0.026, z: (frontZ + g.z + g.d * 0.20) / 2 });
  put(ctx.mBody, bot);
  // 扳机
  const trg = box(0.008, 0.019, 0.006);
  place(trg, { y: yb - 0.013, z: g.z + g.d * 0.42, rx: -0.18 });
  put(MAT.dark, trg);
  if (!fine) return;
  // 扳机护圈上的防滑点
  const dot = box(0.015, 0.004, 0.030);
  place(dot, { y: yb - 0.030, z: (frontZ + g.z + g.d * 0.20) / 2 });
  put(MAT.rubber, dot);
}

function buildMagazine(spec, ctx) {
  const { put, fine } = ctx;
  const m = spec.mag;
  if (!m || m.type === 'none' || m.type === 'tube') return;
  const yTop = spec.recBottom + 0.002;
  if (m.type === 'drum') {
    const g = discX(m.r, m.w, fine ? 12 : 8);
    place(g, { y: spec.recBottom - m.r * 0.55, z: m.z });
    put(ctx.mBody, g);
    if (fine) {
      const hub = discX(m.r * 0.34, m.w * 1.15, 8);
      place(hub, { y: spec.recBottom - m.r * 0.55, z: m.z });
      put(MAT.dark, hub);
    }
    return;
  }
  if (m.type === 'curve') {
    const upLen = m.len * 0.44;
    const up = loftY([
      { y: -upLen, hw: m.w / 2, hd: m.d / 2 },
      { y: 0, hw: m.w / 2, hd: m.d / 2 },
    ], fine ? 6 : 5);
    up.translate(0, yTop, m.z);
    put(ctx.mBody, up);
    const low = loftY([
      { y: -(m.len - upLen), hw: m.w / 2 * 0.94, hd: m.d / 2 * 0.94 },
      { y: 0, hw: m.w / 2, hd: m.d / 2 },
    ], fine ? 6 : 5);
    low.rotateX(-0.40);                 // 下段向前弯
    low.translate(0, yTop - upLen, m.z);
    put(ctx.mBody, low);
    return;
  }
  // 直弹匣：与握把同倾角，装在握把井里
  const ang = ((m.angle === undefined ? spec.grip.angle : m.angle) * Math.PI) / 180;
  const secs = magSections(m);
  const geo = loftY(secs, fine ? 6 : 5);
  geo.rotateX(ang);
  geo.translate(0, yTop, m.z);
  put(ctx.mBody, geo);
}

function buildStock(spec, ctx) {
  const { put, fine } = ctx;
  const st = spec.stock;
  if (!st || st.type === 'none') return;
  const recBottom = spec.recBottom;
  const recTop = recBottom + spec.recH;
  const padT = PAD_T[st.type];
  const L = st.len;
  const wood = st.type === 'wood';
  const mat = wood ? MAT.wood : ctx.mPoly;

  if (st.type === 'fixed' || wood) {
    const secs = [
      { z: 0, hw: spec.recW * 0.46, yb: recBottom - 0.018, yt: recTop - 0.004 },
      { z: -L * 0.30, hw: spec.recW * 0.42, yb: recBottom - 0.034, yt: recTop - 0.013 },
      { z: -L * 0.74, hw: spec.recW * 0.44, yb: recBottom - 0.030, yt: recTop - 0.017 },
      { z: -L, hw: spec.recW * 0.50, yb: recBottom - 0.026, yt: recTop - 0.013 },
    ];
    put(mat, loftZ(secs, fine ? 8 : 5, 3.2, true));
    const padH = (recTop - 0.013) - (recBottom - 0.026);
    const pad = box(spec.recW * 0.56, padH, padT);
    place(pad, { y: recBottom - 0.026 + padH / 2, z: -(L + padT / 2) });
    put(MAT.rubber, pad);
    return;
  }
  if (st.type === 'folding') {
    // 折叠托：一根横杆 + 竖挡把，折叠时贴住机匣侧面
    const strut = box(0.013, 0.030, L);
    place(strut, { y: recBottom + 0.006, z: -L / 2 });
    put(ctx.mMetal, strut);
    const riser = box(0.013, 0.042, 0.016);
    place(riser, { y: recBottom - 0.006, z: -L + 0.008 });
    put(ctx.mMetal, riser);
    const pad = box(0.040, 0.048, padT);
    place(pad, { y: recBottom - 0.008, z: -(L + padT / 2) });
    put(MAT.rubber, pad);
    return;
  }
  if (st.type === 'telescoping') {
    const tubeLen = L * 0.56;
    const outer = tubeZ(spec.recW * 0.42, spec.recW * 0.42, tubeLen, fine ? 8 : 6);
    place(outer, { y: recBottom + 0.004, z: -tubeLen / 2 });
    put(ctx.mMetal, outer);
    const innerLen = L - tubeLen + 0.02;
    const inner = tubeZ(spec.recW * 0.30, spec.recW * 0.30, innerLen, fine ? 8 : 6);
    place(inner, { y: recBottom + 0.004, z: -tubeLen - innerLen / 2 + 0.01 });
    put(ctx.mDark, inner);
    const pad = box(spec.recW * 0.52, 0.052, padT);
    place(pad, { y: recBottom + 0.004, z: -(L + padT / 2) });
    put(MAT.rubber, pad);
    return;
  }
  // skeleton：骨架托，两根侧杆 + 上下横梁 + 托底板
  const side = spec.recW * 0.36;
  for (const s of [-1, 1]) {
    const strut = box(0.010, 0.034, L);
    place(strut, { x: s * side, y: recBottom + 0.002, z: -L / 2 });
    put(ctx.mMetal, strut);
  }
  const top = box(side * 2 + 0.010, 0.012, 0.016);
  place(top, { y: recBottom + 0.016, z: -L + 0.010 });
  put(ctx.mMetal, top);
  const bot = box(side * 2 + 0.010, 0.012, 0.016);
  place(bot, { y: recBottom - 0.012, z: -L + 0.010 });
  put(ctx.mMetal, bot);
  const pad = box(side * 2 + 0.016, 0.044, padT);
  place(pad, { y: recBottom + 0.002, z: -(L + padT / 2) });
  put(MAT.rubber, pad);
}

function buildHandguard(spec, ctx) {
  const { put, fine } = ctx;
  const hg = spec.handguard;
  if (!hg) return;
  const zFront = spec.recL + hg.len;
  const zBack = spec.recL - 0.008;
  const r = hg.r;
  const n = fine ? 4 : 2;
  const secs = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const z = zFront + (zBack - zFront) * t;
    let rr = r;
    if (t > 0.85) rr *= 0.92;
    secs.push({ z, hw: rr, yb: spec.boreY - rr, yt: spec.boreY + rr });
  }
  put(ctx.mPoly, loftZ(secs, fine ? 8 : 6, 2.0, true));
  if (!fine) return;
  // 护木上的散热槽
  for (let k = 0; k < 3; k++) {
    const z = spec.recL + hg.len * (0.25 + k * 0.24);
    for (const s of [-1, 1]) {
      const slot = box(0.004, r * 1.2, 0.020);
      place(slot, { x: s * r * 0.99, y: spec.boreY, z });
      put(MAT.dark, slot);
    }
  }
}

function buildTubeMag(spec, ctx) {
  const { put, fine } = ctx;
  const m = spec.mag;
  if (!m || m.type !== 'tube') return;
  const len = tubeMagLen(spec);
  const cz = spec.recL + len * 0.5;
  const g = tubeZ(m.w * 0.5, m.w * 0.5, len, fine ? 10 : 6);
  place(g, { y: spec.boreY - spec.barrelR * 1.55, z: cz });
  put(ctx.mMetal, g);
  if (!fine) return;
  const cap = tubeZ(m.w * 0.56, m.w * 0.56, 0.014, fine ? 10 : 6);
  place(cap, { y: spec.boreY - spec.barrelR * 1.55, z: spec.recL + len - 0.007 });
  put(ctx.mDark, cap);
}

function buildPump(spec, ctx) {
  const { put, fine } = ctx;
  const p = spec.pump;
  if (!p) return;
  const g = tubeZ(p.r, p.r, p.len, fine ? 10 : 6);
  place(g, { y: spec.boreY - spec.barrelR * 1.5, z: p.z });
  put(ctx.mPoly, g);
  if (!fine) return;
  // 泵动护木的防滑刻纹
  for (let k = 0; k < 5; k++) {
    const z = p.z - p.len * 0.36 + k * (p.len * 0.18);
    const ring = tubeZ(p.r * 1.03, p.r * 1.03, 0.005, fine ? 10 : 6);
    place(ring, { y: spec.boreY - spec.barrelR * 1.5, z });
    put(MAT.dark, ring);
  }
}

function buildCylinder(spec, ctx) {
  const { put, fine } = ctx;
  const c = spec.cylinder;
  if (!c) return;
  const g = discX(c.r, c.w, fine ? 12 : 8);
  place(g, { y: spec.boreY, z: c.z });
  put(ctx.mMetal, g);
  if (!fine) return;
  // 弹巢两侧的钢环与抛壳杆
  for (const s of [-1, 1]) {
    const ring = discX(c.r * 1.04, 0.006, fine ? 12 : 8);
    place(ring, { x: s * (c.w / 2 + 0.003), y: spec.boreY, z: c.z });
    put(ctx.mDark, ring);
  }
  const rod = tubeZ(0.005, 0.005, spec.barrelM * 0.66, fine ? 8 : 5);
  place(rod, { y: spec.boreY - 0.019, z: c.z + spec.barrelM * 0.40 });
  put(ctx.mDark, rod);
}

function buildSight(spec, ctx) {
  const { put, fine } = ctx;
  const sg = spec.sight;
  const recTop = spec.recBottom + spec.recH;
  const slideTop = spec.slide ? recTop + spec.slide.h : recTop;
  const frontBase = spec.recL + Math.max(spec.slide ? spec.slide.len : 0, spec.barrelM);
  if (sg.type === 'none') return;

  if (sg.type === 'iron' || sg.type === 'suppressor') {
    // 消音器型号沿用铁瞄（瞄具表里 suppressor 与 iron 共用这一套）
    const post = box(0.0045, 0.013, 0.0045);
    place(post, { y: slideTop + 0.006, z: frontBase - 0.022 });
    put(MAT.dark, post);
    const blade = box(0.020, 0.009, 0.005);
    place(blade, { y: slideTop + 0.004, z: spec.recL * 0.18 });
    put(MAT.dark, blade);
    if (fine) {
      const notchL = box(0.005, 0.008, 0.005);
      place(notchL, { x: -0.008, y: slideTop + 0.005, z: spec.recL * 0.18 });
      put(MAT.dark, notchL);
      const notchR = box(0.005, 0.008, 0.005);
      place(notchR, { x: 0.008, y: slideTop + 0.005, z: spec.recL * 0.18 });
      put(MAT.dark, notchR);
    }
    return;
  }
  if (sg.type === 'reddot' || sg.type === 'holo') {
    const big = sg.type === 'holo';
    const w = big ? 0.044 : 0.032;
    const h = big ? 0.034 : 0.028;
    const mount = box(w * 0.7, 0.010, 0.048);
    place(mount, { y: slideTop + 0.005, z: spec.recL * 0.42 });
    put(ctx.mDark, mount);
    const shell = tubeZ(h * 0.5, h * 0.5, 0.046, fine ? 10 : 6);
    place(shell, { y: slideTop + 0.010 + h * 0.5, z: spec.recL * 0.42 });
    put(ctx.mDark, shell);
    const lens = tubeZ(h * 0.42, h * 0.42, 0.005, fine ? 10 : 6);
    place(lens, { y: slideTop + 0.010 + h * 0.5, z: spec.recL * 0.42 + 0.024 });
    put(MAT.lens, lens);
    if (fine && big) {
      const hood = tubeZ(h * 0.56, h * 0.56, 0.008, 10);
      place(hood, { y: slideTop + 0.010 + h * 0.5, z: spec.recL * 0.42 + 0.026 });
      put(ctx.mDark, hood);
    }
    return;
  }
  if (sg.type === 'optic') {
    const len = sg.len || 0.150;
    const r = 0.019;
    const y = slideTop + 0.030;
    const zc = spec.recL * 0.45;
    const mount = box(0.030, 0.014, 0.040);
    place(mount, { y: slideTop + 0.007, z: zc });
    put(ctx.mDark, mount);
    const body = tubeZ(r, r, len, fine ? 10 : 6);
    place(body, { y, z: zc });
    put(ctx.mDark, body);
    const lens = tubeZ(r * 0.86, r * 0.86, 0.005, fine ? 10 : 6);
    place(lens, { y, z: zc + len / 2 - 0.002 });
    put(MAT.lens, lens);
    if (fine) {
      const bell = tubeZ(r * 1.22, r * 1.05, 0.030, 10);
      place(bell, { y, z: zc + len / 2 + 0.014 });
      put(ctx.mDark, bell);
    }
    return;
  }
  if (sg.type === 'scope') {
    const len = sg.len || 0.240;
    const r = sg.r || 0.024;
    const y = slideTop + 0.036 + r * 0.5;
    const zc = spec.recL * 0.46;
    // 镜座
    for (const dz of [-len * 0.26, len * 0.26]) {
      const ring = tubeZ(r * 1.16, r * 1.16, 0.020, fine ? 10 : 6);
      place(ring, { y, z: zc + dz });
      put(ctx.mDark, ring);
      const foot = box(0.024, 0.030, 0.018);
      place(foot, { y: slideTop + 0.015, z: zc + dz });
      put(ctx.mDark, foot);
    }
    const tube = tubeZ(r, r, len, fine ? 12 : 7);
    place(tube, { y, z: zc });
    put(ctx.mDark, tube);
    if (!fine) return;
    // 物镜与目镜
    const hood = tubeZ(r * 1.30, r * 1.30, 0.048, 12);
    place(hood, { y, z: zc + len / 2 + 0.020 });
    put(ctx.mDark, hood);
    const lens = tubeZ(r * 1.16, r * 1.16, 0.005, 12);
    place(lens, { y, z: zc + len / 2 + 0.042 });
    put(MAT.lens, lens);
    const ocular = tubeZ(r * 1.12, r * 1.12, 0.032, 12);
    place(ocular, { y, z: zc - len / 2 - 0.014 });
    put(ctx.mDark, ocular);
    // 调节旋钮
    const knob = tubeZ(0.010, 0.010, 0.012, 8);
    place(knob, { y: y + r + 0.005, z: zc });
    put(ctx.mMetal, knob);
  }
}

function buildBipod(spec, ctx) {
  const { put, fine } = ctx;
  if (!spec.bipod) return;
  const z = spec.recL + (spec.handguard ? spec.handguard.len * 0.72 : 0.16);
  const hinge = box(0.026, 0.014, 0.026);
  place(hinge, { y: spec.boreY - spec.barrelR * 2.0, z });
  put(ctx.mDark, hinge);
  for (const s of [-1, 1]) {
    const leg = tubeZ(0.005, 0.005, 0.150, fine ? 8 : 5);
    leg.rotateX(0.46);              // 先向下倾
    leg.rotateZ(s * 0.26);          // 再向外撇（绕 Z 轴把已倾斜的杆拉开）
    place(leg, { x: s * 0.010, y: spec.boreY - spec.barrelR * 2.0 - 0.006, z });
    put(ctx.mDark, leg);
  }
}

function buildAmmoBox(spec, ctx) {
  const { put } = ctx;
  if (!spec.ammoBox) return;
  const b = box(0.052, 0.080, 0.110);
  place(b, { x: -(spec.recW / 2 + 0.030), y: spec.recBottom + 0.012, z: spec.recL * 0.34 });
  put(ctx.mBody, b);
  const lid = box(0.056, 0.008, 0.114);
  place(lid, { x: -(spec.recW / 2 + 0.030), y: spec.recBottom + 0.054, z: spec.recL * 0.34 });
  put(ctx.mDark, lid);
}

function buildCarryHandle(spec, ctx) {
  const { put, fine } = ctx;
  if (!spec.carry) return;
  const recTop = spec.recBottom + spec.recH;
  const y = recTop + 0.030;
  const z = spec.recL * 0.40;
  for (const dz of [-0.040, 0.040]) {
    const post = box(0.012, 0.030, 0.012);
    place(post, { y: recTop + 0.015, z: z + dz });
    put(ctx.mMetal, post);
  }
  const bar = box(0.014, 0.012, 0.098);
  place(bar, { y, z });
  put(ctx.mMetal, bar);
  if (fine) {
    const grip = box(0.016, 0.010, 0.060);
    place(grip, { y: y + 0.002, z });
    put(MAT.rubber, grip);
  }
}

function buildRail(spec, ctx) {
  const { put, fine } = ctx;
  if (!spec.rail || !fine) return;
  const recTop = spec.recBottom + spec.recH;
  const n = 6;
  for (let k = 0; k < n; k++) {
    const z = spec.recL * 0.20 + k * 0.026;
    if (z > spec.recL * 0.86) break;
    const slot = box(0.020, 0.005, 0.012);
    place(slot, { y: recTop + 0.005, z });
    put(MAT.dark, slot);
  }
}

function buildHeatShield(spec, ctx) {
  const { put, fine } = ctx;
  if (!fine || !spec.heat) return;
  const len = spec.barrelM * 0.45;
  const z = spec.recL + spec.barrelM * 0.32;
  for (const s of [-1, 1]) {
    const bar = box(0.006, 0.004, len);
    place(bar, { x: s * spec.barrelR * 0.9, y: spec.boreY + spec.barrelR * 1.1, z });
    put(ctx.mMetal, bar);
  }
}

/* ---- 投掷物：弹体 + 弹头 + 引信尾 ---- */
function buildThrowable(spec, ctx) {
  const { put, fine } = ctx;
  const r = spec.bodyR;
  const body = tubeZ(r, r, spec.bodyLen, fine ? 12 : 8);
  place(body, { z: spec.bodyLen / 2 });
  put(ctx.mBody, body);
  if (spec.noseLen > 0) {
    const nose = capsuleY(r * 0.42, r, spec.noseLen, fine ? 12 : 8);
    nose.rotateX(Math.PI / 2);
    place(nose, { z: spec.bodyLen + spec.noseLen / 2 });
    put(ctx.mMetal, nose);
  }
  if (spec.tailLen > 0) {
    // 引信尾：整段长度就是 tailLen，保证整枪长度算得准
    const plug = tubeZ(r * 0.34, r * 0.34, spec.tailLen, fine ? 8 : 6);
    place(plug, { z: -spec.tailLen / 2 });
    put(ctx.mMetal, plug);
    if (spec.spoon && fine) {
      const spoon = box(0.006, r * 1.5, spec.tailLen * 0.8);
      place(spoon, { x: r * 0.55, z: -spec.tailLen * 0.5 });
      put(ctx.mMetal, spoon);
      const ring = new THREE.TorusGeometry(0.010, 0.002, 3, 8);
      place(ring, { x: r * 0.62, z: -spec.tailLen * 0.5, ry: Math.PI / 2 });
      put(ctx.mMetal, ring);
    }
    if (spec.marker && fine) {
      const cap = tubeZ(r * 0.38, r * 0.38, 0.012, 8);
      place(cap, { z: -spec.tailLen + 0.006 });
      put(ctx.mDark, cap);
    }
  }
  if (spec.pipe && fine) {
    for (const s of [-1, 1]) {
      const ring = tubeZ(r * 1.06, r * 1.06, 0.010, 10);
      place(ring, { z: spec.bodyLen * 0.28 });
      put(ctx.mMetal, ring);
    }
  }
  if (spec.bottle && fine) {
    const rag = box(0.010, 0.016, 0.026);
    place(rag, { z: spec.bodyLen + spec.noseLen - 0.013 });
    put(MAT.rubber, rag);
  }
}

/* ============================================================
   九、公开接口
   ============================================================ */

/**
 * 按规格生成一把枪的三维模型。
 * @param {object} spec WEAPON_SPECS 里的一条规格
 * @param {{lod?: number}} [opts] lod=0 近景全细节，lod=1 远景简化
 * @returns {THREE.Group} 枪口朝 +Z、握把在下、枪托在 -Z
 */
export function buildWeapon(spec, opts = {}) {
  const lod = Number.isFinite(opts.lod) ? opts.lod : 0;
  const fine = lod < 1;
  const group = new THREE.Group();
  group.name = 'weapon_' + spec.id;

  const buckets = new Map();
  const put = (mat, geo) => {
    if (!geo) return;
    const list = buckets.get(mat);
    if (list) list.push(geo);
    else buckets.set(mat, [geo]);
  };

  const ctx = {
    put, fine,
    mBody: surfaceMat(spec.color, spec.metalness, spec.roughness),
    mMetal: surfaceMat(spec.metalColor, clamp(spec.metalness + 0.28, 0, 0.95), Math.max(0.12, spec.roughness - 0.22)),
    mPoly: surfaceMat(spec.polyColor, 0.04, 0.90),
    mDark: MAT.dark,
  };

  if (spec.kind === 'throw') {
    buildThrowable(spec, ctx);
  } else {
    buildReceiver(spec, ctx);
    buildSlide(spec, ctx);
    buildBarrel(spec, ctx);
    buildHandguard(spec, ctx);
    buildTubeMag(spec, ctx);
    buildPump(spec, ctx);
    buildCylinder(spec, ctx);
    buildGrip(spec, ctx);
    buildTriggerGroup(spec, ctx);
    buildMagazine(spec, ctx);
    buildStock(spec, ctx);
    buildSight(spec, ctx);
    buildBipod(spec, ctx);
    buildAmmoBox(spec, ctx);
    buildCarryHandle(spec, ctx);
    buildRail(spec, ctx);
    buildHeatShield(spec, ctx);
    buildMuzzle(spec, ctx);
  }

  /* 按材质分桶合并：最终 draw call = 这把枪用到的材质数 */
  for (const [mat, geos] of buckets) {
    const mesh = new THREE.Mesh(mergeGeos(geos), mat);
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.name = 'part';
    group.add(mesh);
  }
  group.userData.specId = spec.id;
  group.userData.kind = spec.kind;
  group.userData.lod = lod;
  return group;
}

const TRI_CACHE = new Map();

/** 量一把枪的三角面数（实测，不是估算）。 */
export function weaponTriangles(spec, opts = {}) {
  const lod = Number.isFinite(opts.lod) ? opts.lod : 0;
  const key = `${spec.id}|${lod}`;
  const cached = TRI_CACHE.get(key);
  if (cached !== undefined) return cached;
  const group = buildWeapon(spec, { lod });
  let tris = 0;
  group.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry;
    tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
  });
  disposeWeapon(group);
  TRI_CACHE.set(key, tris);
  return tris;
}

/** 释放一把枪的几何缓冲（共享材质不动）。 */
export function disposeWeapon(group) {
  group.traverse((o) => {
    if (o.isMesh && o.geometry) o.geometry.dispose();
  });
  group.clear();
}
