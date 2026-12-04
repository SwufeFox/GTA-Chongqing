/* ============================================================
   vehicle-catalog.js — 车型库：160 款参数化车辆规格 + 车身构建器

   用途：项目是全程序化几何（不导入任何外部模型），所以「多几种车」= 写一份
   规格表 + 一个确定性的参数化几何构建器。这里给出 16 个类别、每类 10 款，
   共 160 款可区分的车辆；同一类别内靠尺寸比例、车身轮廓和特征件
   （货斗 / 防撞杠 / 行李架 / 警灯 / 出租车顶灯）拉开差异。

   契约（与 docs/ASSET-CONTRACT.md 一致）：
     - 单位米。车头朝 +Z，车尾 -Z，Y 向上，X 居中，轮胎最低点 Y = 0。
     - 车身外壳沿车长放样：shapes.js 的 loftX 沿 X 轴放样，这里把放样轴
       换成 Z（构造时 x 取车长方向的 z，再 rotateY(-90°) 换轴）。
     - 材质全部模块级共享（userData.shared = true）。玻璃单独一份且不吃
       顶点色——玻璃一旦被顶点色压黑，车窗就变成黑洞。
     - 单车三角面 ≤ 15000（远景 LOD 用 opts.lod = 1 再砍一半）。
     - 随机一律来自 makeRng(seed)，不碰 Date.now / Math.random。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { loftX, mergeGeos } from '../shapes.js';
import { makeRng, clamp, lerp } from '../core.js';

/* ------------------------------------------------------------
   小工具
   ------------------------------------------------------------ */

/** 平滑阶跃：区间两端外夹紧，区间内做 3t²-2t³ 的过渡 */
function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

function r3(v) { return Math.round(v * 1000) / 1000; }

/** 字符串 → 32 位种子（用来让每个型号有自己的确定性随机流） */
function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** 由四个角点拼一片四边形（法线按绕序自动算） */
function quadGeo(a, b, c, d) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([
    a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2],
  ], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.computeVertexNormals();
  return g;
}

/**
 * 四边形按「期望法线方向」定向：绕序错了就把顶点反过来。
 * 门板是薄壳，正反面与四条边封口都要朝对方向，否则会看到黑面。
 */
function orientedQuad(a, b, c, d, ref) {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  if (nx * ref[0] + ny * ref[1] + nz * ref[2] >= 0) return quadGeo(a, b, c, d);
  return quadGeo(d, c, b, a);
}

/** 合并一组「几何 + 单色」，并把颜色烘进顶点色（保持每个零件自己的颜色） */
function mergeColored(items) {
  const parts = [];
  let total = 0;
  for (const it of items) {
    if (!it || !it.geo) continue;
    let g = it.geo;
    if (g.index) {
      const flat = g.toNonIndexed();
      g.dispose();
      g = flat;
    }
    total += g.attributes.position.count;
    parts.push({ g, color: it.color });
  }
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  const c = new THREE.Color();
  let o = 0;
  for (const p of parts) {
    const n = p.g.attributes.position.count;
    pos.set(p.g.attributes.position.array, o * 3);
    if (p.g.attributes.normal) nor.set(p.g.attributes.normal.array, o * 3);
    c.set(p.color);
    for (let i = 0; i < n; i++) {
      col[(o + i) * 3] = c.r;
      col[(o + i) * 3 + 1] = c.g;
      col[(o + i) * 3 + 2] = c.b;
    }
    o += n;
    p.g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.computeBoundingSphere();
  return out;
}

/** 轴对齐盒子（直接落到目标位置，省掉一次 transform） */
function boxGeo(w, h, d, x = 0, y = 0, z = 0) {
  const g = new THREE.BoxGeometry(w, h, d);
  g.translate(x, y, z);
  return g;
}

/** 竖直圆柱（轮子/排气管用），轴向沿 Y，可旋转到 X */
function cylGeo(r1, r2, h, seg, x = 0, y = 0, z = 0, axis = 'y') {
  const g = new THREE.CylinderGeometry(r1, r2, h, seg, 1, false);
  if (axis === 'x') g.rotateZ(Math.PI / 2);
  else if (axis === 'z') g.rotateX(Math.PI / 2);
  g.translate(x, y, z);
  return g;
}

/* ------------------------------------------------------------
   材质（模块级共享——每辆车不再各建一套）
   ------------------------------------------------------------ */

function shared(m) { m.userData.shared = true; return m; }

/** 车漆：颜色走顶点色，所以材质本身必须是白的 */
const matPaint = shared(new THREE.MeshStandardMaterial({
  color: 0xffffff, vertexColors: true, roughness: 0.36, metalness: 0.40,
}));
/** 哑光饰件：保险杠、轮眉、柱、行李架、防撞杠 */
const matTrim = shared(new THREE.MeshStandardMaterial({
  color: 0xffffff, vertexColors: true, roughness: 0.76, metalness: 0.14,
}));
/** 镀铬：格栅、排气管、门把手 */
const matChrome = shared(new THREE.MeshStandardMaterial({
  color: 0xc6ccd4, roughness: 0.22, metalness: 0.92,
}));
/** 玻璃：单独一份，不开 vertexColors——否则会被顶点色压黑 */
const matGlass = shared(new THREE.MeshStandardMaterial({
  color: 0x0d1a22, roughness: 0.08, metalness: 0.12, transparent: true, opacity: 0.60,
}));
const matGlassTint = shared(new THREE.MeshStandardMaterial({
  color: 0x14242c, roughness: 0.10, metalness: 0.10, transparent: true, opacity: 0.74,
}));
const matGlassDark = shared(new THREE.MeshStandardMaterial({
  color: 0x080d12, roughness: 0.14, metalness: 0.08, transparent: true, opacity: 0.86,
}));
/** 轮胎/轮辋/刹车盘合并成一件，所以颜色靠顶点色分区 */
const matTire = shared(new THREE.MeshStandardMaterial({
  color: 0xffffff, vertexColors: true, roughness: 0.84, metalness: 0.12,
}));
/** 灯组：自带亮度不吃场景光，红/白/琥珀靠顶点色区分 */
const matLamp = shared(new THREE.MeshBasicMaterial({
  color: 0xffffff, vertexColors: true, toneMapped: false,
}));
const matLampBrake = shared(new THREE.MeshBasicMaterial({
  color: 0xffb0a0, vertexColors: true, toneMapped: false,
}));
const matLampOff = shared(new THREE.MeshStandardMaterial({
  color: 0x2a2d33, vertexColors: true, roughness: 0.5, metalness: 0.2,
}));
/** 内饰 */
const matInterior = shared(new THREE.MeshStandardMaterial({
  color: 0xffffff, vertexColors: true, roughness: 0.92, metalness: 0.04,
}));
/** 警灯 */
const matSirenRed = shared(new THREE.MeshStandardMaterial({
  color: 0xff3a26, emissive: 0x8a1200, emissiveIntensity: 1.4, roughness: 0.3,
}));
const matSirenBlue = shared(new THREE.MeshStandardMaterial({
  color: 0x2f6dff, emissive: 0x082a8a, emissiveIntensity: 1.4, roughness: 0.3,
}));
/** 出租车顶灯 */
const matSign = shared(new THREE.MeshStandardMaterial({
  color: 0xf2c33a, emissive: 0x3a2c06, roughness: 0.55,
}));

/** 玻璃按 tint 分档：材质共享，但保留三种观感 */
const GLASS_TINTS = [
  { hex: 0x0d1a22, mat: matGlass },
  { hex: 0x14242c, mat: matGlassTint },
  { hex: 0x080d12, mat: matGlassDark },
];

/** 某款车型该用哪一份玻璃材质 */
function glassMatFor(spec) {
  const t = GLASS_TINTS.find((x) => x.hex === spec.glassTint);
  return (t || GLASS_TINTS[0]).mat;
}

/* ------------------------------------------------------------
   车型类别定义
   axleTs：各轴在「半车长」上的位置比例（第一个是前轴），倒序。
   lengthM = 车长总长；轴距由 axleTs 推出来，保证轮子永远落在车身内。
   ------------------------------------------------------------ */

const CLASS_DEFS = [
  {
    id: 'sedan', label: '轿车', group: '乘用车', kind: 'car',
    lengthM: 4.62, widthM: 1.82, heightM: 1.46, wheelR: 0.33,
    wheelCount: 4, clearanceM: 0.15, seats: 5,
    axleTs: [0.56, -0.56], roofStyles: ['flat', 'arc'],
    lenSpread: 0.055, widSpread: 0.030, hgtSpread: 0.055,
    profile: {
      beltFrac: 0.64, hoodFrac: 0.55, deckFrac: 0.58, noseW: 0.86, tailW: 0.90,
      exponent: 4.0, roofInset: 0.88, rake: 0.55, rearRun: 0.34,
      cabinFrontT: 0.40, cabinRearT: -0.42, approach: 0.05, wedge: 0.0,
      arcDrop: 0.055, fastDrop: 0.10, hatchDrop: 0.06, sillY: 0.30, doorCount: 4,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0x2b3a52, 0x8f2f2f, 0xd6d8dc, 0x1b1d24, 0x3f5c46, 0xa9adb4, 0x2a2f38, 0x6d4a2a, 0x40506b, 0xa8a29a],
    names: ['启明', '远山', '流云', '静水', '青岚', '新桥', '归途', '长风', '拾光', '沐雨'],
  },
  {
    id: 'hatch', label: '两厢车', group: '乘用车', kind: 'car',
    lengthM: 4.10, widthM: 1.76, heightM: 1.52, wheelR: 0.31,
    wheelCount: 4, clearanceM: 0.15, seats: 5,
    axleTs: [0.58, -0.58], roofStyles: ['hatch', 'arc'],
    lenSpread: 0.055, widSpread: 0.030, hgtSpread: 0.050,
    profile: {
      beltFrac: 0.62, hoodFrac: 0.54, deckFrac: 0.58, noseW: 0.88, tailW: 0.94,
      exponent: 4.2, roofInset: 0.87, rake: 0.50, rearRun: 0.20,
      cabinFrontT: 0.36, cabinRearT: -0.52, approach: 0.05, wedge: 0.0,
      arcDrop: 0.05, fastDrop: 0.10, hatchDrop: 0.07, sillY: 0.30, doorCount: 4,
    },
    features: { hasSunroof: true, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0xe8e8ea, 0x2f6f8f, 0xc94f3d, 0x37414f, 0x8fae5c, 0x6a4b8a, 0xd8b23a, 0x50555c, 0x9fb6bf, 0x7a3d2e],
    names: ['短风', '雀跃', '灵巧', '雨燕', '拾贝', '随行', '小满', '微澜', '穿梭', '暖阳'],
  },
  {
    id: 'suv', label: '越野车', group: '乘用车', kind: 'car',
    lengthM: 4.82, widthM: 1.94, heightM: 1.74, wheelR: 0.37,
    wheelCount: 4, clearanceM: 0.22, seats: 5,
    axleTs: [0.56, -0.58], roofStyles: ['flat', 'boxy'],
    lenSpread: 0.055, widSpread: 0.028, hgtSpread: 0.045,
    profile: {
      beltFrac: 0.60, hoodFrac: 0.56, deckFrac: 0.60, noseW: 0.90, tailW: 0.95,
      exponent: 4.8, roofInset: 0.93, rake: 0.52, rearRun: 0.26,
      cabinFrontT: 0.38, cabinRearT: -0.48, approach: 0.08, wedge: 0.0,
      arcDrop: 0.04, fastDrop: 0.09, hatchDrop: 0.05, sillY: 0.34, doorCount: 4,
    },
    features: { hasSunroof: true, hasBullBar: false, hasRoofRack: true, hasTaxiSign: false },
    paint: [0x3b4750, 0x1e2228, 0x7d8a92, 0x4d5f4a, 0x8b6a45, 0x2b3340, 0xb0b6bb, 0x63544a, 0x365a70, 0xa8a49a],
    names: ['山岳', '苍岩', '松涛', '林海', '峰峦', '旷野', '峻岭', '云岭', '石径', '岚山'],
  },
  {
    id: 'offroad', label: '硬派越野', group: '乘用车', kind: 'car',
    lengthM: 4.90, widthM: 1.99, heightM: 1.90, wheelR: 0.40,
    wheelCount: 4, clearanceM: 0.29, seats: 5,
    axleTs: [0.55, -0.58], roofStyles: ['boxy', 'flat'],
    lenSpread: 0.050, widSpread: 0.028, hgtSpread: 0.045,
    profile: {
      beltFrac: 0.58, hoodFrac: 0.55, deckFrac: 0.60, noseW: 0.94, tailW: 0.97,
      exponent: 5.6, roofInset: 0.96, rake: 0.42, rearRun: 0.20,
      cabinFrontT: 0.40, cabinRearT: -0.46, approach: 0.10, wedge: 0.0,
      arcDrop: 0.03, fastDrop: 0.08, hatchDrop: 0.04, sillY: 0.38, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: true, hasRoofRack: true, hasTaxiSign: false },
    paint: [0x5d6b4a, 0x8a6b3a, 0x2f3a34, 0x9a9086, 0x44505c, 0x6b4a35, 0x2b2b2b, 0x7f8b7a, 0x505a44, 0x8a7f6d],
    names: ['铁骑', '军旅', '荒野', '砾石', '雄关', '赤壁', '朔风', '戈壁', '钢爪', '重装'],
  },
  {
    id: 'pickup', label: '皮卡', group: '载货', kind: 'pickup',
    lengthM: 5.50, widthM: 1.98, heightM: 1.86, wheelR: 0.38,
    wheelCount: 4, clearanceM: 0.25, seats: 5,
    axleTs: [0.56, -0.56], roofStyles: ['boxy', 'flat'],
    lenSpread: 0.060, widSpread: 0.028, hgtSpread: 0.045,
    profile: {
      beltFrac: 0.62, hoodFrac: 0.58, deckFrac: 0.62, noseW: 0.92, tailW: 0.96,
      exponent: 5.0, roofInset: 0.95, rake: 0.48, rearRun: 0.22,
      cabinFrontT: 0.40, cabinRearT: -0.10, approach: 0.09, wedge: 0.0,
      arcDrop: 0.03, fastDrop: 0.08, hatchDrop: 0.04, sillY: 0.36, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0x8f2f2f, 0x2b3f5c, 0x4b5a46, 0x9a938a, 0x1f2329, 0x6d7076, 0xb5691f, 0x3c4a55, 0x7d2f4a, 0x54606a],
    names: ['驮夫', '开拓', '牧场', '拓荒', '载物', '负重', '拉货', '悍马', '装载', '试行'],
  },
  {
    id: 'van', label: '面包车', group: '商用', kind: 'car',
    lengthM: 4.92, widthM: 1.90, heightM: 1.96, wheelR: 0.34,
    wheelCount: 4, clearanceM: 0.18, seats: 7,
    axleTs: [0.58, -0.56], roofStyles: ['boxy', 'flat'],
    lenSpread: 0.055, widSpread: 0.028, hgtSpread: 0.045,
    profile: {
      beltFrac: 0.44, hoodFrac: 0.50, deckFrac: 0.44, noseW: 0.90, tailW: 0.97,
      exponent: 5.2, roofInset: 0.97, rake: 0.40, rearRun: 0.10,
      cabinFrontT: 0.46, cabinRearT: -0.86, approach: 0.06, wedge: 0.0,
      arcDrop: 0.03, fastDrop: 0.06, hatchDrop: 0.04, sillY: 0.30, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0xe4e6e8, 0xa9b0b6, 0x6f7c88, 0x2f3a46, 0xc9b07a, 0x8b9298, 0x4d5a63, 0xd0c8b8, 0x7d6a55, 0x2f4a44],
    names: ['宏运', '通达', '迎宾', '拉客', '满载', '客栈', '摆渡', '接力', '奔忙', '穿城'],
  },
  {
    id: 'cargo', label: '厢式货车', group: '商用', kind: 'box',
    lengthM: 5.90, widthM: 2.10, heightM: 2.46, wheelR: 0.38,
    wheelCount: 4, clearanceM: 0.22, seats: 2,
    axleTs: [0.60, -0.60], roofStyles: ['boxy', 'flat'],
    lenSpread: 0.060, widSpread: 0.028, hgtSpread: 0.045,
    profile: {
      beltFrac: 0.52, hoodFrac: 0.52, deckFrac: 0.52, noseW: 0.92, tailW: 0.98,
      exponent: 5.4, roofInset: 0.96, rake: 0.44, rearRun: 0.10,
      cabinFrontT: 0.44, cabinRearT: 0.06, approach: 0.08, wedge: 0.0, cabRoofFrac: 0.76,
      arcDrop: 0.03, fastDrop: 0.06, hatchDrop: 0.04, sillY: 0.34, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0xf0f1f2, 0x2b4a7a, 0xb5451f, 0x3f4a52, 0xd8c07a, 0x6a7278, 0x8a2f3a, 0x44525c, 0xc9ccd0, 0x35543f],
    names: ['货舱', '承载', '迅达', '方厢', '运力', '重箱', '码头', '仓储', '链达', '箱行'],
  },
  {
    id: 'truck', label: '重型卡车', group: '商用', kind: 'box',
    lengthM: 8.60, widthM: 2.55, heightM: 3.20, wheelR: 0.52,
    wheelCount: 6, clearanceM: 0.34, seats: 3,
    axleTs: [0.62, -0.50, -0.78], roofStyles: ['boxy', 'flat'],
    lenSpread: 0.055, widSpread: 0.026, hgtSpread: 0.040,
    profile: {
      beltFrac: 0.50, hoodFrac: 0.50, deckFrac: 0.50, noseW: 0.94, tailW: 0.99,
      exponent: 5.8, roofInset: 0.96, rake: 0.40, rearRun: 0.08,
      cabinFrontT: 0.44, cabinRearT: 0.06, approach: 0.10, wedge: 0.0, cabRoofFrac: 0.78,
      arcDrop: 0.03, fastDrop: 0.05, hatchDrop: 0.03, sillY: 0.44, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0x2f4d8c, 0x8a2f2a, 0xb8bcc0, 0x33403c, 0xc9a13a, 0x5b6067, 0x74552f, 0x1f2a33, 0x6d7f8c, 0x8d3f5a],
    names: ['重载', '巨力', '牵引', '堡垒', '矿王', '驮运', '铁驼', '瀚海', '迁山', '撼岳'],
  },
  {
    id: 'trailer', label: '挂车', group: '商用', kind: 'trailer',
    lengthM: 10.50, widthM: 2.50, heightM: 3.10, wheelR: 0.50,
    wheelCount: 6, clearanceM: 0.36, seats: 0,
    axleTs: [0.30, -0.42, -0.74], roofStyles: ['boxy'],
    lenSpread: 0.050, widSpread: 0.026, hgtSpread: 0.040,
    profile: {
      beltFrac: 0.50, hoodFrac: 0.50, deckFrac: 0.50, noseW: 0.96, tailW: 0.99,
      exponent: 6.0, roofInset: 0.96, rake: 0.30, rearRun: 0.08,
      cabinFrontT: 0.30, cabinRearT: 0.10, approach: 0.10, wedge: 0.0,
      arcDrop: 0.02, fastDrop: 0.05, hatchDrop: 0.03, sillY: 0.48, doorCount: 0,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0xc8ccd0, 0x2a4f7d, 0x8c3a26, 0x3a444c, 0xd0b256, 0x6e757c, 0x24483c, 0x9a9ea3, 0x553f2c, 0x7a3350],
    names: ['长厢', '挂斗', '货架', '拖仓', '冷链', '龙骨', '巨箱', '平板', '水柜', '罐体'],
  },
  {
    id: 'bus', label: '客车', group: '商用', kind: 'bus',
    lengthM: 10.80, widthM: 2.52, heightM: 3.20, wheelR: 0.50,
    wheelCount: 6, clearanceM: 0.32, seats: 30,
    axleTs: [0.66, -0.44, -0.80], roofStyles: ['flat', 'boxy'],
    lenSpread: 0.050, widSpread: 0.024, hgtSpread: 0.040,
    profile: {
      beltFrac: 0.42, hoodFrac: 0.46, deckFrac: 0.42, noseW: 0.92, tailW: 0.97,
      exponent: 5.6, roofInset: 0.97, rake: 0.34, rearRun: 0.06,
      cabinFrontT: 0.72, cabinRearT: -0.90, approach: 0.08, wedge: 0.0,
      arcDrop: 0.05, fastDrop: 0.08, hatchDrop: 0.05, sillY: 0.42, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0xd8b23a, 0x2f6bb0, 0xb03a2c, 0xe0e2e4, 0x3f8a63, 0x6d5aa8, 0xd8d0c0, 0x2f3a44, 0xc06a20, 0x4a5560],
    names: ['巴士', '班车', '通衢', '城际', '环线', '通学', '专线', '旅游', '区间', '空港'],
  },
  {
    id: 'tricycle', label: '三轮车', group: '特种', kind: 'trike',
    lengthM: 2.90, widthM: 1.40, heightM: 1.72, wheelR: 0.32,
    wheelCount: 3, clearanceM: 0.26, seats: 1,
    axleTs: [0.78, -0.30], roofStyles: ['boxy'],
    lenSpread: 0.060, widSpread: 0.035, hgtSpread: 0.060,
    profile: {
      beltFrac: 0.44, hoodFrac: 0.44, deckFrac: 0.44, noseW: 0.70, tailW: 0.98,
      exponent: 4.0, roofInset: 0.90, rake: 0.30, rearRun: 0.08,
      cabinFrontT: 0.70, cabinRearT: -0.20, approach: 0.06, wedge: 0.0,
      arcDrop: 0.02, fastDrop: 0.04, hatchDrop: 0.03, sillY: 0.34, doorCount: 0,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0x2f6b4a, 0x8a5a24, 0x3a4a5c, 0x9a9a94, 0x6a2f2f, 0x4a4a4a, 0x2b6a7a, 0x8a7f2f, 0x5c3a6a, 0x7a2f3a],
    names: ['力夫', '蹬车', '搬山', '拖斗', '短驳', '小轮', '驼行', '扁担', '独轮', '苦力'],
  },
  {
    id: 'moto', label: '摩托车', group: '特种', kind: 'moto',
    lengthM: 2.09, widthM: 0.78, heightM: 1.24, wheelR: 0.32,
    wheelCount: 2, clearanceM: 0.24, seats: 1,
    axleTs: [0.69, -0.69], roofStyles: ['arc'],
    lenSpread: 0.050, widSpread: 0.040, hgtSpread: 0.060,
    profile: {
      beltFrac: 0.50, hoodFrac: 0.50, deckFrac: 0.50, noseW: 0.60, tailW: 0.62,
      exponent: 2.6, roofInset: 0.80, rake: 0.24, rearRun: 0.06,
      cabinFrontT: 0.60, cabinRearT: -0.60, approach: 0.05, wedge: 0.0,
      arcDrop: 0.02, fastDrop: 0.04, hatchDrop: 0.02, sillY: 0.30, doorCount: 0,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0xc02a2a, 0x1f2a36, 0xe4e6e8, 0x2a6fa8, 0xe0a02a, 0x3a3f46, 0x2f8a5a, 0x6a2f8a, 0xb0b4b8, 0x4a3a2a],
    names: ['疾影', '骁骑', '雷霆', '飞驰', '街霸', '山猫', '迅鹰', '夜枭', '牛仔', '公路'],
  },
  {
    id: 'sports', label: '跑车', group: '乘用车', kind: 'car',
    lengthM: 4.42, widthM: 1.90, heightM: 1.18, wheelR: 0.34,
    wheelCount: 4, clearanceM: 0.12, seats: 2,
    axleTs: [0.58, -0.56], roofStyles: ['fastback', 'arc'],
    lenSpread: 0.055, widSpread: 0.035, hgtSpread: 0.060,
    profile: {
      beltFrac: 0.58, hoodFrac: 0.46, deckFrac: 0.60, noseW: 0.78, tailW: 0.84,
      exponent: 3.2, roofInset: 0.80, rake: 0.72, rearRun: 1.05,
      cabinFrontT: 0.26, cabinRearT: -0.72, approach: 0.05, wedge: 0.55,
      arcDrop: 0.06, fastDrop: 0.26, hatchDrop: 0.08, sillY: 0.26, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasTaxiSign: false },
    paint: [0xd0201e, 0xf0b81c, 0x101418, 0xe6e8ea, 0x1f4f9c, 0x2f7a4a, 0x9c4fb0, 0xd06a20, 0x60666e, 0x8a1f3a],
    names: ['赤兔', '疾风', '烈焰', '逐星', '闪电', '破晓', '尖啸', '猎豹', '炎风', '银箭'],
  },
  {
    id: 'police', label: '警车', group: '特种', kind: 'car',
    lengthM: 4.95, widthM: 1.90, heightM: 1.50, wheelR: 0.35,
    wheelCount: 4, clearanceM: 0.17, seats: 5,
    axleTs: [0.56, -0.56], roofStyles: ['flat', 'arc'],
    lenSpread: 0.045, widSpread: 0.026, hgtSpread: 0.045,
    profile: {
      beltFrac: 0.63, hoodFrac: 0.55, deckFrac: 0.58, noseW: 0.88, tailW: 0.92,
      exponent: 4.2, roofInset: 0.90, rake: 0.52, rearRun: 0.32,
      cabinFrontT: 0.40, cabinRearT: -0.44, approach: 0.05, wedge: 0.0,
      arcDrop: 0.05, fastDrop: 0.10, hatchDrop: 0.06, sillY: 0.30, doorCount: 4,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasSiren: true, hasLightBar: true, hasTaxiSign: false },
    paint: [0xf2f4f6, 0x1b1f26, 0x2b4a86, 0x3f4b57, 0x7a2a2a, 0x2f6b4a, 0xb0b4b8, 0x4a5260, 0x8a8f96, 0x1f2f44],
    names: ['铁卫', '巡逻', '维安', '护盾', '镇暴', '哨兵', '蓝盾', '疾巡', '押运', '值守'],
  },
  {
    id: 'ambulance', label: '救护车', group: '特种', kind: 'box',
    lengthM: 5.60, widthM: 2.06, heightM: 2.42, wheelR: 0.37,
    wheelCount: 4, clearanceM: 0.22, seats: 2,
    axleTs: [0.58, -0.58], roofStyles: ['boxy', 'flat'],
    lenSpread: 0.050, widSpread: 0.026, hgtSpread: 0.040,
    profile: {
      beltFrac: 0.50, hoodFrac: 0.52, deckFrac: 0.50, noseW: 0.92, tailW: 0.97,
      exponent: 5.4, roofInset: 0.96, rake: 0.44, rearRun: 0.10,
      cabinFrontT: 0.44, cabinRearT: 0.04, approach: 0.08, wedge: 0.0, cabRoofFrac: 0.72,
      arcDrop: 0.03, fastDrop: 0.06, hatchDrop: 0.04, sillY: 0.34, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasLightBar: true, hasTaxiSign: false },
    paint: [0xf4f6f8, 0xe8eaec, 0xd6dadd, 0xffffff, 0xe4e8ea, 0xf0f2f3, 0xdfe3e6, 0xeceef0, 0xd8dde0, 0xe0e4e6],
    names: ['仁心', '回春', '悬壶', '疾救', '生机', '仁济', '安宁', '续命', '迅护', '医行'],
  },
  {
    id: 'fire', label: '消防车', group: '特种', kind: 'box',
    lengthM: 8.20, widthM: 2.50, heightM: 3.05, wheelR: 0.50,
    wheelCount: 6, clearanceM: 0.32, seats: 3,
    axleTs: [0.64, -0.46, -0.76], roofStyles: ['boxy', 'flat'],
    lenSpread: 0.050, widSpread: 0.026, hgtSpread: 0.040,
    profile: {
      beltFrac: 0.50, hoodFrac: 0.52, deckFrac: 0.50, noseW: 0.94, tailW: 0.98,
      exponent: 5.8, roofInset: 0.96, rake: 0.40, rearRun: 0.08,
      cabinFrontT: 0.46, cabinRearT: 0.06, approach: 0.10, wedge: 0.0, cabRoofFrac: 0.80,
      arcDrop: 0.03, fastDrop: 0.05, hatchDrop: 0.03, sillY: 0.44, doorCount: 2,
    },
    features: { hasSunroof: false, hasBullBar: false, hasRoofRack: false, hasLightBar: true, hasTaxiSign: false },
    paint: [0xc02a1e, 0xd03424, 0xb02418, 0xe04632, 0xc8281c, 0xd84630, 0xa81c12, 0xe05a42, 0xb8281e, 0xcc3a28],
    names: ['焰锋', '烈炬', '守护', '云梯', '淬火', '镇山', '赤龙', '烈阳', '焚风', '救援'],
  },
];

/** 类别对外表（附加可读说明，运行时真正用到的还是 VEHICLE_SPECS） */
export const VEHICLE_CLASSES = {};
for (const def of CLASS_DEFS) {
  VEHICLE_CLASSES[def.id] = {
    id: def.id,
    label: def.label,
    group: def.group,
    kind: def.kind,
    baseLengthM: def.lengthM,
    baseWidthM: def.widthM,
    baseHeightM: def.heightM,
    wheelCount: def.wheelCount,
    seats: def.seats,
    roofStyles: def.roofStyles.slice(),
    features: { ...def.features, hasPickupBed: def.kind === 'pickup' },
    profile: { ...def.profile },
  };
}

/* ------------------------------------------------------------
   规格表：每个类别 10 款
   尺寸按「同类别内线性拉开 + 少量随机」生成，保证 10 款包围盒互不相同。
   ------------------------------------------------------------ */

function buildSpecs() {
  const specs = [];
  for (const def of CLASS_DEFS) {
    for (let i = 0; i < 10; i++) {
      const rng = makeRng(hash32(`${def.id}#${i}`));
      const t = (i - 4.5) / 4.5;                       // -1 → 1，线性拉开尺寸
      const lengthM = r3(def.lengthM * (1 + t * def.lenSpread + (rng() - 0.5) * 0.018));
      const widthM = r3(def.widthM * (1 + t * def.widSpread + (rng() - 0.5) * 0.012));
      const heightM = r3(def.heightM * (1 + t * def.hgtSpread + (rng() - 0.5) * 0.018));
      const wheelR = r3(def.wheelR * (1 + t * 0.030 + (rng() - 0.5) * 0.016));
      const axleTs = def.axleTs.map((v) => r3(v + (rng() - 0.5) * 0.016));
      const halfL = lengthM / 2;
      const wheelbaseM = r3((axleTs[0] - axleTs[axleTs.length - 1]) * halfL);

      const roofStyle = def.roofStyles[i % def.roofStyles.length];
      const P = def.profile;
      const bodyStyle = {
        beltFrac: r3(P.beltFrac + (rng() - 0.5) * 0.02),
        hoodFrac: r3(P.hoodFrac + (rng() - 0.5) * 0.02),
        deckFrac: r3(P.deckFrac + (rng() - 0.5) * 0.02),
        noseW: r3(P.noseW + (rng() - 0.5) * 0.03),
        tailW: r3(P.tailW + (rng() - 0.5) * 0.03),
        exponent: r3(P.exponent + (rng() - 0.5) * 0.4),
        roofInset: r3(P.roofInset + (rng() - 0.5) * 0.02),
        rake: r3(P.rake + (rng() - 0.5) * 0.06),
        rearRun: r3(P.rearRun + (rng() - 0.5) * 0.05),
        cabinFrontT: r3(P.cabinFrontT + (rng() - 0.5) * 0.03),
        cabinRearT: r3(P.cabinRearT + (rng() - 0.5) * 0.03),
        approach: r3(P.approach + (rng() - 0.5) * 0.015),
        wedge: r3(P.wedge + (rng() - 0.5) * 0.05),
        arcDrop: P.arcDrop, fastDrop: P.fastDrop, hatchDrop: P.hatchDrop,
        sillY: P.sillY, doorCount: P.doorCount,
        cabRoofFrac: P.cabRoofFrac || 0.8,
      };

      const isSedanFamily = def.id === 'sedan' || def.id === 'hatch';
      const hasTaxiSign = def.features.hasTaxiSign || (isSedanFamily && i % 5 === 0);
      const hasBullBar = def.features.hasBullBar || (!def.features.hasBullBar && rng() < 0.18);
      const hasRoofRack = def.features.hasRoofRack || (!def.features.hasRoofRack && rng() < 0.22);
      const hasSunroof = def.features.hasSunroof || (def.kind === 'car' && rng() < 0.25);

      const paint = def.paint[Math.floor(rng() * def.paint.length) % def.paint.length];
      // 车顶大多数跟车身同色；警车是深色顶，少数车型做撞色顶
      let roofColor = paint;
      if (def.id === 'police') roofColor = 0x14181f;
      else if (rng() < 0.18) roofColor = def.paint[Math.floor(rng() * def.paint.length) % def.paint.length];
      const trimColor = def.id === 'police' ? 0x1b1f26
        : def.id === 'ambulance' ? 0xd0202a
          : def.id === 'fire' ? 0xf0f2f4
            : 0x23262b;
      const accentColor = def.id === 'ambulance' ? 0xd0202a : def.id === 'police' ? 0x1b3a7a : 0xd8b23a;

      specs.push({
        id: `car_${def.id}_${String(i + 1).padStart(2, '0')}`,
        class: def.id,
        name: `${def.names[i]}·${def.label}`,
        lengthM, widthM, heightM, wheelbaseM, wheelR,
        wheelCount: def.wheelCount,
        clearanceM: r3(def.clearanceM),
        seats: def.seats,
        bodyStyle,
        roofStyle,
        hasPickupBed: def.kind === 'pickup',
        hasSunroof,
        hasBullBar,
        hasRoofRack,
        hasSiren: !!def.features.hasSiren,
        hasLightBar: !!def.features.hasLightBar,
        hasTaxiSign,
        color: paint,
        roofColor,
        trimColor,
        accentColor,
        glassTint: GLASS_TINTS[i % GLASS_TINTS.length].hex,
        kind: def.kind,
        axleTs,
      });
    }
  }
  return specs;
}

export const VEHICLE_SPECS = buildSpecs();

const SPEC_BY_ID = new Map(VEHICLE_SPECS.map((s) => [s.id, s]));

/** 按 id 查车型 */
export function findVehicle(id) {
  return SPEC_BY_ID.get(id) || null;
}

/* ------------------------------------------------------------
   车身布局
   ------------------------------------------------------------ */

function layoutOf(spec) {
  const halfL = spec.lengthM / 2;
  const halfW = spec.widthM / 2;
  const tireW = r3(spec.wheelR * 0.64);
  // 车身最大半宽就是规格宽度的一半；轮距另算（见 buildVehicleBody）
  const bodyHw = halfW;
  const axles = spec.axleTs.map((t, i) => ({
    z: t * halfL,
    front: i === 0,
  }));
  const trackHalf = halfW - tireW * 0.5;
  const accessoryH = (spec.hasRoofRack ? 0.09 : 0)
    + (spec.hasLightBar ? 0.11 : 0)
    + (spec.hasTaxiSign ? 0.10 : 0);
  return { halfL, halfW, bodyHw, tireW, axles, trackHalf, accessoryH };
}

/** 轮位：每侧一个 x 符号，z 为轴位置；前轴永远比后轴靠前 */
function wheelSlotsOf(spec, lay) {
  const slots = [];
  const isTrike = spec.kind === 'trike';
  const isMoto = spec.kind === 'moto';
  lay.axles.forEach((ax, ai) => {
    if (isMoto) {
      slots.push({ x: 0, y: spec.wheelR, z: ax.z, front: ax.front, mirror: 1 });
      return;
    }
    if (isTrike) {
      if (ai > 0) {
        slots.push({ x: -lay.trackHalf, y: spec.wheelR, z: ax.z, front: ax.front, mirror: -1 });
        slots.push({ x: lay.trackHalf, y: spec.wheelR, z: ax.z, front: ax.front, mirror: 1 });
      } else {
        slots.push({ x: 0, y: spec.wheelR, z: ax.z, front: ax.front, mirror: 1 });
      }
      return;
    }
    slots.push({ x: -lay.trackHalf, y: spec.wheelR, z: ax.z, front: ax.front, mirror: -1 });
    slots.push({ x: lay.trackHalf, y: spec.wheelR, z: ax.z, front: ax.front, mirror: 1 });
  });
  return slots;
}

/* ------------------------------------------------------------
   外壳放样：车身沿车长方向的一串截面
   ------------------------------------------------------------ */

function shellSections(spec, lay, lod, tEnd) {
  const P = spec.bodyStyle;
  const ts = lod === 0
    ? [1, 0.95, 0.87, 0.76, 0.62, 0.46, 0.28, 0.10, -0.10, -0.28, -0.46, -0.62, -0.76, -0.87, -0.95, -1]
    : [1, 0.74, 0.44, 0.10, -0.26, -0.58, -0.82, -1];
  const beltY = spec.heightM * P.beltFrac;
  const hoodY = spec.heightM * P.hoodFrac;
  const deckY = spec.heightM * P.deckFrac;
  const secs = [];
  for (const t of ts) {
    if (t < tEnd - 1e-6) continue;
    const a = Math.abs(t);
    const endW = t >= 0 ? P.noseW : P.tailW;
    const wf = a <= 0.72 ? 1 : lerp(1, endW, smoothstep(0.72, 1, a));
    const yb = spec.clearanceM + P.approach * smoothstep(0.74, 1, a);
    let yt;
    if (t > P.cabinFrontT) yt = lerp(beltY, hoodY, smoothstep(P.cabinFrontT, 1, t));
    else if (t < P.cabinRearT) yt = lerp(beltY, deckY, smoothstep(P.cabinRearT, -1, t));
    else yt = beltY;
    yt += P.wedge * t * spec.heightM * 0.10;
    secs.push({ z: t * lay.halfL, hw: lay.bodyHw * wf, yb, yt });
  }
  // 保证最后一段正好停在车厢后沿
  const lastZ = tEnd * lay.halfL;
  if (!secs.length || secs[secs.length - 1].z > lastZ + 1e-6) {
    const prev = secs[secs.length - 1] || secs[0];
    secs.push({ z: lastZ, hw: prev.hw, yb: prev.yb, yt: prev.yt });
  }
  return secs;
}

/** 放样成网格：loftX 沿 X 放样，这里把放样轴换成 Z（车头 +Z） */
function loftShell(secs, exponent, lod) {
  const sides = lod === 0 ? 14 : 9;
  const geo = loftX(
    secs.map((s) => ({ x: s.z, hw: s.hw, yb: s.yb, yt: s.yt })),
    sides, exponent, true,
  );
  geo.rotateY(-Math.PI / 2);
  return geo;
}

/**
 * 客车的车壳：整车厢都是高箱体，只有车头一小段是发动机盖，
 * 中间那段是倾斜的风挡。
 */
function busSections(spec, lay, lod, roofY) {
  const P = spec.bodyStyle;
  const ts = lod === 0
    ? [1, 0.95, 0.88, 0.80, 0.70, 0.52, 0.30, 0.05, -0.22, -0.48, -0.72, -0.88, -1]
    : [1, 0.86, 0.60, 0.26, -0.14, -0.52, -0.82, -1];
  const beltY = spec.heightM * P.beltFrac;
  const hoodY = spec.heightM * P.hoodFrac;
  const secs = [];
  for (const t of ts) {
    const a = Math.abs(t);
    const endW = t >= 0 ? P.noseW : P.tailW;
    const wf = a <= 0.72 ? 1 : lerp(1, endW, smoothstep(0.72, 1, a));
    const yb = spec.clearanceM + P.approach * smoothstep(0.74, 1, a);
    let yt;
    if (t > 0.86) yt = hoodY;
    else if (t > 0.72) yt = lerp(beltY, roofY, smoothstep(0.72, 0.86, t));
    else yt = roofY;
    secs.push({ z: t * lay.halfL, hw: lay.bodyHw * wf, yb, yt });
  }
  return secs;
}

/** 车身侧面在 (z, y) 处的半宽：与放样截面同一条超椭圆 */
function hullHalfWidthAt(secs, z, y, exponent) {
  if (!secs.length) return 0;
  let a = secs[0];
  let b = secs[secs.length - 1];
  for (let i = 0; i < secs.length - 1; i++) {
    if (z <= secs[i].z && z >= secs[i + 1].z) { a = secs[i]; b = secs[i + 1]; break; }
  }
  const span = a.z - b.z;
  const u = span > 1e-6 ? clamp((a.z - z) / span, 0, 1) : 0;
  const hw = lerp(a.hw, b.hw, u);
  const yb = lerp(a.yb, b.yb, u);
  const yt = lerp(a.yt, b.yt, u);
  const mid = (yb + yt) / 2;
  const hh = Math.max(1e-4, (yt - yb) / 2);
  const ny = clamp((y - mid) / hh, -1, 1);
  return hw * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(ny), exponent)), 1 / exponent);
}

/* ------------------------------------------------------------
   座舱（风挡 / 侧窗 / 车顶）
   ------------------------------------------------------------ */

function roofLine(style, zf, zr, roofY, P, n) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    const z = lerp(zf, zr, u);
    let y = roofY;
    if (style === 'arc') y = roofY - P.arcDrop * Math.pow(Math.abs(2 * u - 1), 1.7);
    else if (style === 'fastback') y = roofY - P.fastDrop * Math.pow(u, 1.6);
    else if (style === 'hatch') y = roofY - P.hatchDrop * Math.pow(Math.max(0, (u - 0.5) / 0.5), 2);
    else if (style === 'flat') y = roofY - 0.015 * Math.pow(Math.abs(2 * u - 1), 3);
    pts.push({ z, y });
  }
  return pts;
}

function roofYAt(pts, z) {
  if (!pts.length) return 0;
  if (z >= pts[0].z) return pts[0].y;
  const last = pts[pts.length - 1];
  if (z <= last.z) return last.y;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (z <= a.z && z >= b.z) {
      const u = (a.z - z) / Math.max(1e-6, a.z - b.z);
      return lerp(a.y, b.y, u);
    }
  }
  return last.y;
}

/**
 * 造一座座舱：风挡 + 侧窗 + 后窗（玻璃）、车顶（车顶色）、A/B/C 柱（饰件）。
 * 返回 { glass:[], roof:[], trim:[] }，各自是几何数组。
 */
function cabinParts(spec, lay, lod, roofY) {
  const P = spec.bodyStyle;
  const glass = [];
  const doorGlass = {};   // 前门玻璃：随门转动
  const roof = [];
  const trim = [];
  const halfL = lay.halfL;
  const cabinFrontZ = P.cabinFrontT * halfL;
  const cabinRearZ = P.cabinRearT * halfL;
  const beltY = spec.heightM * P.beltFrac;
  const cw = lay.bodyHw * P.roofInset;
  const zf = cabinFrontZ - P.rake;
  const zr = cabinRearZ + P.rearRun;
  const n = lod === 0 ? 5 : 3;
  const pts = roofLine(spec.roofStyle, zf, zr, roofY, P, n);
  const roofFrontY = pts[0].y;
  const roofRearY = pts[pts.length - 1].y;
  const bottomY = beltY - 0.14;
  const pw = 0.075;

  // 风挡
  glass.push(quadGeo(
    [-cw, bottomY, cabinFrontZ], [cw, bottomY, cabinFrontZ],
    [cw, roofFrontY, zf], [-cw, roofFrontY, zf],
  ));
  // 后窗
  glass.push(quadGeo(
    [cw, bottomY, cabinRearZ], [-cw, bottomY, cabinRearZ],
    [-cw, roofRearY, zr], [cw, roofRearY, zr],
  ));

  // 侧窗：沿车顶折线切成前后两段，中间留 B 柱
  const bZ = lerp(cabinFrontZ, cabinRearZ, 0.52);
  const sideStations = [
    { zb: cabinFrontZ + pw, zt: zf + pw },
    { zb: bZ, zt: bZ },
    { zb: cabinRearZ - pw, zt: zr - pw },
  ];
  for (const side of [1, -1]) {
    const x = side * cw;
    for (let i = 0; i < sideStations.length - 1; i++) {
      const s0 = sideStations[i];
      const s1 = sideStations[i + 1];
      const y0 = roofYAt(pts, s0.zt);
      const y1 = roofYAt(pts, s1.zt);
      const q = side > 0
        ? quadGeo(
          [x, bottomY, s0.zb], [x, bottomY, s1.zb],
          [x, y1, s1.zt], [x, y0, s0.zt],
        )
        : quadGeo(
          [x, bottomY, s1.zb], [x, bottomY, s0.zb],
          [x, y0, s0.zt], [x, y1, s1.zt],
        );
      // 前侧窗属于前门，要跟着门一起转；后侧窗留在车身上
      if (i === 0) doorGlass[side > 0 ? 'left' : 'right'] = q;
      else glass.push(q);
    }
    // A 柱 / B 柱 / C 柱：贴在座舱侧面，微微凸出玻璃面
    const px = side * (cw + 0.008);
    const pillar = (z0, y0, z1, y1, w) => {
      if (side > 0) {
        trim.push(quadGeo(
          [px, y0, z0], [px, y0, z0 - w], [px, y1, z1 - w], [px, y1, z1],
        ));
      } else {
        trim.push(quadGeo(
          [px, y0, z0 - w], [px, y0, z0], [px, y1, z1], [px, y1, z1 - w],
        ));
      }
    };
    pillar(cabinFrontZ, bottomY, zf, roofFrontY, 0.10);
    pillar(bZ + 0.05, bottomY, bZ + 0.05, roofYAt(pts, bZ), 0.09);
    pillar(cabinRearZ, bottomY, zr, roofRearY, 0.12);
  }

  // 车顶：沿折线铺一片带状面，中间微微隆起（弧顶）
  const rise = spec.roofStyle === 'arc' ? 0.03 : 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const um = (i + 0.5) / (pts.length - 1);
    const ym = lerp(a.y, b.y, 0.5) + rise * Math.sin(Math.PI * um);
    if (rise > 0.001) {
      roof.push(quadGeo(
        [-cw, a.y, a.z], [0, a.y + rise * Math.sin(Math.PI * (i / (pts.length - 1))), a.z],
        [0, ym, b.z], [-cw, b.y, b.z],
      ));
      roof.push(quadGeo(
        [0, a.y + rise * Math.sin(Math.PI * (i / (pts.length - 1))), a.z], [cw, a.y, a.z],
        [cw, b.y, b.z], [0, ym, b.z],
      ));
    } else {
      roof.push(quadGeo(
        [-cw, a.y, a.z], [cw, a.y, a.z], [cw, b.y, b.z], [-cw, b.y, b.z],
      ));
    }
  }

  return {
    glass, roof, trim, doorGlass,
    cabinFrontZ, cabinRearZ, beltY, cw, roofFrontY, roofRearY, zf, zr, bZ, pts, bottomY,
  };
}

/* ------------------------------------------------------------
   车门
   ------------------------------------------------------------ */

/**
 * 一扇前门：铰链落在前门门缝（前缘）上，门板是一层薄壳，
 * 贴着车身侧面并向外让出 2 mm（关着时不能和车身共面闪烁）。
 * 门玻璃挂在铰链下，开门时跟着转。
 */
function buildDoorPanel(spec, secs, side, zFront, zRear, yBot, yTop, glassGeo, glassMat) {
  const exp = spec.bodyStyle.exponent;
  const nz = 4;
  const ny = 3;
  const surf = [];
  for (let i = 0; i < nz; i++) {
    const z = lerp(zFront, zRear, i / (nz - 1));
    const row = [];
    for (let j = 0; j < ny; j++) {
      const y = lerp(yBot, yTop, j / (ny - 1));
      row.push([side * hullHalfWidthAt(secs, z, y, exp), y, z]);
    }
    surf.push(row);
  }
  const OUT = 0.002;      // 外扩 2 mm
  const THICK = 0.020;    // 门板厚度
  const outer = surf.map((r) => r.map((p) => [p[0] + side * OUT, p[1], p[2]]));
  const inner = surf.map((r) => r.map((p) => [p[0] - side * THICK, p[1], p[2]]));

  const geos = [];
  for (let i = 0; i < nz - 1; i++) {
    for (let j = 0; j < ny - 1; j++) {
      geos.push(orientedQuad(outer[i][j], outer[i + 1][j], outer[i + 1][j + 1], outer[i][j + 1], [side, 0, 0]));
      geos.push(orientedQuad(inner[i][j], inner[i + 1][j], inner[i + 1][j + 1], inner[i][j + 1], [-side, 0, 0]));
    }
  }
  // 上下两条长边封口
  for (let i = 0; i < nz - 1; i++) {
    for (const j of [0, ny - 1]) {
      const ref = j === 0 ? [0, -1, 0] : [0, 1, 0];
      geos.push(orientedQuad(outer[i][j], outer[i + 1][j], inner[i + 1][j], inner[i][j], ref));
    }
  }
  // 前后两条封口
  for (let j = 0; j < ny - 1; j++) {
    geos.push(orientedQuad(outer[0][j], outer[0][j + 1], inner[0][j + 1], inner[0][j], [0, 0, 1]));
    geos.push(orientedQuad(outer[nz - 1][j + 1], outer[nz - 1][j], inner[nz - 1][j], inner[nz - 1][j + 1], [0, 0, -1]));
  }

  const hy = (yBot + yTop) * 0.5;
  const hx = side * (hullHalfWidthAt(secs, zFront, hy, exp) + OUT);
  const hinge = new THREE.Group();
  hinge.name = side > 0 ? 'door_left' : 'door_right';
  hinge.position.set(hx, hy, zFront);
  hinge.userData.side = side;      // +1 = 左侧（+X），-1 = 右侧（-X）
  hinge.userData.front = true;

  const panelGeo = mergeColored(geos.map((g) => ({ geo: g, color: spec.color })));
  panelGeo.translate(-hx, -hy, -zFront);
  const panel = new THREE.Mesh(panelGeo, matPaint);
  panel.name = 'doorPanel';
  panel.castShadow = true;
  hinge.add(panel);

  let glass = null;
  if (glassGeo) {
    const gg = glassGeo.clone();
    gg.translate(-hx, -hy, -zFront);
    glass = new THREE.Mesh(gg, glassMat);
    glass.name = 'doorGlass';
    hinge.add(glass);
  }

  // 门板在车身坐标系下的范围（上层摆门把手用）
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  let zMin = Infinity, zMax = -Infinity;
  for (const row of outer) {
    for (const p of row) {
      xMin = Math.min(xMin, p[0]); xMax = Math.max(xMax, p[0]);
      yMin = Math.min(yMin, p[1]); yMax = Math.max(yMax, p[1]);
      zMin = Math.min(zMin, p[2]); zMax = Math.max(zMax, p[2]);
    }
  }
  return {
    hinge, panel, glass,
    bounds: { xMin, xMax, yMin, yMax, zMin, zMax },
  };
}

/* ------------------------------------------------------------
   车轮几何（轮胎 + 轮辋 + 刹车盘合成一件）
   ------------------------------------------------------------ */

const wheelGeoCache = new Map();

function wheelGeometryFor(spec, lod) {
  const R = spec.wheelR;
  const W = r3(R * 0.64);
  const seg = lod === 0 ? 16 : 10;
  const key = `${R.toFixed(3)}_${W.toFixed(3)}_${seg}`;
  const cached = wheelGeoCache.get(key);
  if (cached) return cached;

  const items = [];
  // 胎面（开口圆筒）
  items.push({ geo: cylGeo(R, R, W, seg, 0, 0, 0, 'x'), color: 0x141519 });
  // 胎肩：两圈收口的锥台
  for (const s of [1, -1]) {
    items.push({
      geo: cylGeo(R * 0.985, R * 0.80, W * 0.20, seg, s * (W * 0.42), 0, 0, 'x'),
      color: 0x18191e,
    });
  }
  // 轮辋 + 刹车盘 + 轮毂
  items.push({ geo: cylGeo(R * 0.62, R * 0.62, W * 0.86, seg, 0, 0, 0, 'x'), color: 0xb4bbc3 });
  items.push({ geo: cylGeo(R * 0.48, R * 0.48, W * 0.30, Math.max(8, seg >> 1), 0, 0, 0, 'x'), color: 0x40464e });
  items.push({ geo: cylGeo(R * 0.20, R * 0.20, W * 1.02, 8, 0, 0, 0, 'x'), color: 0x8e959d });

  const geo = mergeColored(items);
  geo.userData.shared = true;   // 轮子几何是共享缓存，别跟着单辆车释放
  wheelGeoCache.set(key, geo);
  return geo;
}

/* ------------------------------------------------------------
   车身装配
   ------------------------------------------------------------ */

export function buildVehicleBody(spec, opts = {}) {
  const lod = opts.lod | 0;
  const detail = lod === 0;
  const lay = layoutOf(spec);
  const group = new THREE.Group();
  group.name = spec.id;

  const paint = [];      // 车漆（车身色）
  const roofG = [];      // 车顶（车顶色）
  const trimG = [];      // 饰件
  const accentG = [];    // 强调色（救护车红十字、出租车顶灯）
  const chromeG = [];    // 镀铬
  const glassG = [];     // 玻璃
  const lampG = [];      // 灯组
  const innerG = [];     // 内饰

  const P = spec.bodyStyle;
  const beltY = spec.heightM * P.beltFrac;
  const hoodY = spec.heightM * P.hoodFrac;
  const deckY = spec.heightM * P.deckFrac;
  const roofY = spec.heightM - lay.accessoryH;
  const halfL = lay.halfL;

  let secs = [];
  let cabin = null;
  let rearSurfaceZ = -halfL;      // 尾灯贴的后端面
  const kind = spec.kind;

  if (kind === 'car') {
    secs = shellSections(spec, lay, lod, -1);
    cabin = cabinParts(spec, lay, lod, roofY);
  } else if (kind === 'pickup' || kind === 'box') {
    // 车厢另做，车身只放「车头 + 驾驶室」这一段；货厢车的驾驶室顶比货厢顶矮一截
    secs = shellSections(spec, lay, lod, P.cabinRearT);
    const cabRoofY = kind === 'box'
      ? Math.min(roofY, spec.heightM * (P.cabRoofFrac || 0.8))
      : roofY;
    cabin = cabinParts(spec, lay, lod, cabRoofY);
  } else if (kind === 'bus') {
    secs = busSections(spec, lay, lod, roofY);
  } else if (kind === 'trailer') {
    secs = [];
  } else if (kind === 'trike' || kind === 'moto') {
    secs = [];
  }

  if (secs.length) paint.push({ geo: loftShell(secs, P.exponent, lod), color: spec.color });

  /* 轮距贴合车身：车身没有轮拱开口，轮胎外壁要贴着「轴高处车身裙板」的
     实际半宽摆，否则轮子会像掉下来的零件一样悬在裙板外侧。
     轴高处取前后轴较小的一侧，保证两侧轮子对称。 */
  if (secs.length && kind !== 'trike' && kind !== 'moto') {
    const tube = lay.tireW * 0.5;
    const bhF = hullHalfWidthAt(secs, lay.axles[0].z, spec.wheelR, P.exponent);
    const bhR = hullHalfWidthAt(secs, lay.axles[lay.axles.length - 1].z, spec.wheelR, P.exponent);
    lay.trackHalf = Math.max(0.05, Math.min(bhF, bhR) - tube - 0.003);
  }

  /* ---------- 车厢 / 货斗 / 集装箱 ---------- */
  if (kind === 'pickup') {
    const bedHalf = lay.bodyHw * 0.97;
    const bedFront = cabin.cabinRearZ - 0.02;
    const bedRear = -halfL + 0.02;
    rearSurfaceZ = bedRear;
    const bedFloor = spec.clearanceM + 0.14;
    const bedTop = deckY;
    // 底板
    paint.push({ geo: quadGeo(
      [-bedHalf, bedFloor, bedFront], [bedHalf, bedFloor, bedFront],
      [bedHalf, bedFloor, bedRear], [-bedHalf, bedFloor, bedRear],
    ), color: spec.color });
    // 两侧板 + 前挡板 + 尾门
    for (const s of [1, -1]) {
      const x = s * bedHalf;
      if (s > 0) {
        paint.push({ geo: quadGeo([x, bedFloor, bedFront], [x, bedFloor, bedRear], [x, bedTop, bedRear], [x, bedTop, bedFront]), color: spec.color });
      } else {
        paint.push({ geo: quadGeo([x, bedFloor, bedRear], [x, bedFloor, bedFront], [x, bedTop, bedFront], [x, bedTop, bedRear]), color: spec.color });
      }
      trimG.push({ geo: boxGeo(0.06, 0.05, bedFront - bedRear, x + s * 0.01, bedTop + 0.02, (bedFront + bedRear) / 2), color: spec.trimColor });
    }
    paint.push({ geo: quadGeo(
      [-bedHalf, bedFloor, bedFront], [-bedHalf, bedTop, bedFront],
      [bedHalf, bedTop, bedFront], [bedHalf, bedFloor, bedFront],
    ), color: spec.color });
    paint.push({ geo: quadGeo(
      [bedHalf, bedFloor, bedRear], [bedHalf, bedTop, bedRear],
      [-bedHalf, bedTop, bedRear], [-bedHalf, bedFloor, bedRear],
    ), color: spec.color });
    trimG.push({ geo: boxGeo(bedHalf * 2, 0.05, 0.05, 0, bedTop + 0.02, bedRear - 0.02), color: spec.trimColor });
  } else if (kind === 'box') {
    // 货厢：圆角箱体 + 侧板腰线
    const boxFront = cabin.cabinRearZ + 0.02;
    const boxRear = -halfL + 0.01;
    rearSurfaceZ = boxRear;
    const boxHalf = lay.bodyHw * 0.97;
    const boxBottom = spec.clearanceM + 0.12;
    const boxTop = spec.heightM;      // 货厢就是整车最高处，驾驶室顶另算
    const boxLen = boxFront - boxRear;
    const box = new THREE.BoxGeometry(boxHalf * 2, boxTop - boxBottom, boxLen, 1, 1, 1);
    box.translate(0, (boxTop + boxBottom) / 2, (boxFront + boxRear) / 2);
    paint.push({ geo: box, color: spec.color });
    trimG.push({ geo: boxGeo(boxHalf * 2 + 0.02, 0.05, 0.05, 0, boxBottom + 0.10, boxFront - 0.01), color: spec.trimColor });
    trimG.push({ geo: boxGeo(boxHalf * 2 + 0.02, 0.05, 0.05, 0, boxBottom + 0.10, boxRear + 0.01), color: spec.trimColor });
    // 后门缝
    trimG.push({ geo: boxGeo(0.05, boxTop - boxBottom - 0.1, 0.05, 0, (boxTop + boxBottom) / 2, boxRear - 0.005), color: spec.trimColor });
    if (spec.class === 'ambulance') {
      // 红十字
      const zc = (boxFront + boxRear) / 2;
      for (const s of [1, -1]) {
        accentG.push({ geo: boxGeo(0.06, 0.52, 0.14, s * (boxHalf + 0.01), boxBottom + (boxTop - boxBottom) * 0.55, zc), color: spec.accentColor });
        accentG.push({ geo: boxGeo(0.06, 0.14, 0.52, s * (boxHalf + 0.01), boxBottom + (boxTop - boxBottom) * 0.55, zc), color: spec.accentColor });
      }
    }
  } else if (kind === 'bus') {
    // 侧窗带 + 风挡 + 后窗
    const winY0 = spec.heightM * 0.44;
    const winY1 = spec.heightM * 0.74;
    const x = lay.bodyHw + 0.006;
    const z0 = halfL * 0.62;
    const z1 = -halfL * 0.80;
    const count = 5;
    for (let i = 0; i < count; i++) {
      const a = lerp(z0, z1, i / count);
      const b = lerp(z0, z1, (i + 1) / count) - 0.06;
      for (const s of [1, -1]) {
        const px = s * x;
        if (s > 0) {
          glassG.push({ geo: quadGeo([px, winY0, a], [px, winY0, b], [px, winY1, b], [px, winY1, a]) });
        } else {
          glassG.push({ geo: quadGeo([px, winY0, b], [px, winY0, a], [px, winY1, a], [px, winY1, b]) });
        }
      }
    }
    glassG.push({ geo: quadGeo(
      [-lay.bodyHw * 0.90, winY0, halfL * 0.86], [lay.bodyHw * 0.90, winY0, halfL * 0.86],
      [lay.bodyHw * 0.90, winY1, halfL * 0.72], [-lay.bodyHw * 0.90, winY1, halfL * 0.72],
    ) });
    glassG.push({ geo: quadGeo(
      [lay.bodyHw * 0.9, winY0, -halfL + 0.08], [-lay.bodyHw * 0.9, winY0, -halfL + 0.08],
      [-lay.bodyHw * 0.9, winY1, -halfL + 0.18], [lay.bodyHw * 0.9, winY1, -halfL + 0.18],
    ) });
    trimG.push({ geo: boxGeo(lay.bodyHw * 1.9, 0.06, 0.06, 0, winY0 - 0.05, 0), color: spec.trimColor });
  } else if (kind === 'trailer') {
    const boxRear = -halfL + 0.02;
    rearSurfaceZ = boxRear;
    const boxFront = halfL * 0.42;
    const boxHalf = lay.bodyHw * 0.97;
    const boxBottom = spec.clearanceM + 0.16;
    const boxTop = roofY;
    const boxLen = boxFront - boxRear;
    const box = new THREE.BoxGeometry(boxHalf * 2, boxTop - boxBottom, boxLen, 1, 1, 1);
    box.translate(0, (boxTop + boxBottom) / 2, (boxFront + boxRear) / 2);
    paint.push({ geo: box, color: spec.color });
    // 后门 + 门缝
    trimG.push({ geo: boxGeo(0.05, boxTop - boxBottom - 0.12, 0.05, 0, (boxTop + boxBottom) / 2, boxRear - 0.01), color: spec.trimColor });
    trimG.push({ geo: boxGeo(boxHalf * 1.9, 0.06, 0.06, 0, boxBottom + 0.12, boxRear - 0.01), color: spec.trimColor });
    // 牵引杆
    chromeG.push({ geo: boxGeo(0.13, 0.13, halfL - 0.22 - boxFront, 0, boxBottom + 0.02, (boxFront + halfL - 0.22) / 2), color: 0xc6ccd4 });
    trimG.push({ geo: boxGeo(0.42, 0.10, 0.24, 0, boxBottom + 0.02, halfL - 0.12), color: spec.trimColor });
    // 侧防护栏
    for (const s of [1, -1]) {
      trimG.push({ geo: boxGeo(0.05, 0.28, boxLen * 0.7, s * (boxHalf - 0.03), boxBottom - 0.10, (boxFront + boxRear) / 2), color: spec.trimColor });
    }
  } else if (kind === 'trike') {
    // 货斗 + 车架 + 车把
    const bedHalf = lay.bodyHw * 0.94;
    const bedFront = lay.axles[1].z + 0.05;
    const bedRear = -halfL + 0.02;
    const bedFloor = spec.clearanceM + 0.42;
    const bedTop = spec.heightM * 0.72;
    paint.push({ geo: quadGeo(
      [-bedHalf, bedFloor, bedFront], [bedHalf, bedFloor, bedFront],
      [bedHalf, bedFloor, bedRear], [-bedHalf, bedFloor, bedRear],
    ), color: spec.color });
    for (const s of [1, -1]) {
      const x = s * bedHalf;
      if (s > 0) {
        paint.push({ geo: quadGeo([x, bedFloor, bedFront], [x, bedFloor, bedRear], [x, bedTop, bedRear], [x, bedTop, bedFront]), color: spec.color });
      } else {
        paint.push({ geo: quadGeo([x, bedFloor, bedRear], [x, bedFloor, bedFront], [x, bedTop, bedFront], [x, bedTop, bedRear]), color: spec.color });
      }
    }
    paint.push({ geo: quadGeo(
      [bedHalf, bedFloor, bedRear], [bedHalf, bedTop, bedRear],
      [-bedHalf, bedTop, bedRear], [-bedHalf, bedFloor, bedRear],
    ), color: spec.color });
    // 车架斜梁
    chromeG.push({ geo: boxGeo(0.07, 0.07, 1.15, 0, bedFloor - 0.16, bedFront - 0.42), color: 0xc6ccd4 });
    chromeG.push({ geo: boxGeo(0.06, 0.60, 0.06, 0, bedFloor + 0.12, bedFront + 0.06), color: 0xc6ccd4 });
    // 车把
    chromeG.push({ geo: cylGeo(0.035, 0.035, lay.bodyHw * 1.9, 8, 0, spec.heightM - 0.05, lay.axles[0].z + 0.16, 'x'), color: 0xc6ccd4 });
    chromeG.push({ geo: boxGeo(0.05, 0.42, 0.05, 0, spec.heightM * 0.72, lay.axles[0].z + 0.14), color: 0xc6ccd4 });
    // 车灯
    lampG.push({ geo: boxGeo(0.14, 0.11, 0.06, 0, spec.heightM * 0.62, lay.axles[0].z + 0.26), color: 0xfff2d6 });
    // 挡泥板
    for (const s of [1, -1]) {
      trimG.push({ geo: boxGeo(0.16, 0.05, 0.62, s * (lay.trackHalf - 0.06), spec.wheelR + 0.24, lay.axles[1].z), color: spec.trimColor });
    }
  } else if (kind === 'moto') {
    // 斜挎车架：前叉 + 主梁 + 摇臂 + 油箱 + 坐垫 + 排气
    const wz = lay.axles[0].z;
    const rz = lay.axles[1].z;
    const seatY = spec.heightM * 0.68;
    chromeG.push({ geo: boxGeo(0.06, 0.06, Math.abs(wz - rz) * 0.55, 0, seatY - 0.16, wz - (wz - rz) * 0.30), color: 0xc6ccd4 });
    chromeG.push({ geo: boxGeo(0.06, 0.06, Math.abs(wz - rz) * 0.45, 0, seatY - 0.22, rz + (wz - rz) * 0.22), color: 0xc6ccd4 });
    chromeG.push({ geo: boxGeo(0.05, 0.62, 0.05, 0, seatY + 0.10, wz + 0.10), color: 0xc6ccd4 });
    // 前叉
    for (const s of [1, -1]) {
      chromeG.push({ geo: cylGeo(0.028, 0.028, 0.70, 8, s * 0.09, spec.wheelR + 0.20, wz - 0.03, 'y'), color: 0xc6ccd4 });
    }
    // 油箱
    const tank = new THREE.BoxGeometry(0.30, 0.26, 0.52);
    tank.translate(0, seatY + 0.02, wz - 0.42);
    paint.push({ geo: tank, color: spec.color });
    // 坐垫
    trimG.push({ geo: boxGeo(0.26, 0.11, 0.56, 0, seatY + 0.10, rz + 0.34), color: spec.trimColor });
    // 发动机 + 排气
    trimG.push({ geo: boxGeo(0.30, 0.32, 0.40, 0, seatY - 0.24, wz - 0.36), color: spec.trimColor });
    chromeG.push({ geo: cylGeo(0.055, 0.065, 0.62, 10, 0.10, seatY - 0.22, wz - 0.72, 'z'), color: 0xc6ccd4 });
    // 车把
    chromeG.push({ geo: cylGeo(0.028, 0.028, lay.halfW * 1.9, 8, 0, seatY + 0.36, wz + 0.12, 'x'), color: 0xc6ccd4 });
    // 尾灯
    lampG.push({ geo: boxGeo(0.12, 0.08, 0.05, 0, seatY + 0.12, rz - 0.02), color: 0xff2a18 });
  }

  /* ---------- 座舱玻璃 / 车顶 / 柱 ---------- */
  if (cabin) {
    for (const g of cabin.glass) glassG.push({ geo: g });
    for (const g of cabin.roof) roofG.push({ geo: g, color: spec.roofColor });
    for (const g of cabin.trim) trimG.push({ geo: g, color: spec.trimColor });
  }

  /* ---------- 保险杠 / 格栅 / 车灯 / 后视镜 ---------- */
  const hasNose = kind === 'car' || kind === 'pickup' || kind === 'box' || kind === 'bus';
  if (hasNose) {
    const bumperZ = spec.hasBullBar ? halfL - 0.09 : halfL - 0.005;
    const bumperY = spec.clearanceM + 0.16;
    trimG.push({ geo: boxGeo(lay.bodyHw * 1.92, 0.24, 0.19, 0, bumperY, bumperZ - 0.095), color: spec.trimColor });
    trimG.push({ geo: boxGeo(lay.bodyHw * 1.92, 0.24, 0.19, 0, bumperY, -bumperZ + 0.095), color: spec.trimColor });
    // 格栅
    trimG.push({ geo: boxGeo(lay.bodyHw * 1.05, 0.16, 0.07, 0, hoodY - 0.10, halfL - 0.075), color: 0x1c1f24 });
    chromeG.push({ geo: boxGeo(lay.bodyHw * 0.95, 0.03, 0.03, 0, hoodY - 0.10, halfL - 0.045), color: 0xc6ccd4 });
    // 大灯 + 尾灯（贴在前后端面上，略微凸出才看得见）
    const lightY = kind === 'bus' ? spec.heightM * 0.36 : hoodY - 0.12;
    const rearY = kind === 'bus' ? spec.heightM * 0.36 : deckY - 0.10;
    for (const s of [1, -1]) {
      lampG.push({ geo: boxGeo(0.30, 0.14, 0.11, s * lay.bodyHw * 0.58, lightY, halfL - 0.055), color: 0xfff2d6 });
      lampG.push({ geo: boxGeo(0.26, 0.15, 0.07, s * lay.bodyHw * 0.60, rearY, rearSurfaceZ + 0.02), color: 0xff2a18 });
    }
    // 后视镜
    if (detail && cabin) {
      for (const s of [1, -1]) {
        trimG.push({ geo: boxGeo(0.09, 0.08, 0.16, s * (lay.bodyHw - 0.025), beltY + 0.06, cabin.cabinFrontZ - 0.16), color: spec.trimColor });
      }
    }
  } else if (kind === 'trailer') {
    // 挂车只有尾灯
    for (const s of [1, -1]) {
      lampG.push({ geo: boxGeo(0.22, 0.14, 0.07, s * lay.bodyHw * 0.62, spec.clearanceM + 0.55, rearSurfaceZ + 0.02), color: 0xff2a18 });
    }
  }

  /* ---------- 防撞杠 / 行李架 / 顶灯 / 天窗 ---------- */
  if (spec.hasBullBar && hasNose) {
    const bw = lay.bodyHw * 0.92;
    const by = spec.clearanceM + 0.34;
    const bz = halfL - 0.05;
    for (const s of [1, -1]) {
      trimG.push({ geo: boxGeo(0.08, 0.72, 0.09, s * bw * 0.62, by + 0.10, bz), color: spec.trimColor });
    }
    trimG.push({ geo: boxGeo(bw * 1.5, 0.10, 0.09, 0, by + 0.42, bz), color: spec.trimColor });
    trimG.push({ geo: boxGeo(bw * 1.5, 0.08, 0.09, 0, by - 0.06, bz), color: spec.trimColor });
  }
  if (spec.hasRoofRack && cabin) {
    const railY = cabin.roofFrontY + 0.02;
    const z0 = cabin.zf + 0.06;
    const z1 = cabin.zr - 0.06;
    for (const s of [1, -1]) {
      trimG.push({ geo: boxGeo(0.05, 0.05, z0 - z1, s * lay.bodyHw * P.roofInset * 0.86, railY + 0.03, (z0 + z1) / 2), color: spec.trimColor });
    }
    for (let i = 0; i < 3; i++) {
      const z = lerp(z0, z1, (i + 0.5) / 3);
      trimG.push({ geo: boxGeo(lay.bodyHw * P.roofInset * 1.72, 0.045, 0.05, 0, railY + 0.06, z), color: spec.trimColor });
    }
  }
  if (spec.hasSunroof && cabin) {
    const zs = lerp(cabin.zf, cabin.zr, 0.35);
    const ze = lerp(cabin.zf, cabin.zr, 0.65);
    const y = roofYAt(cabin.pts, (zs + ze) / 2) + 0.006;
    trimG.push({ geo: quadGeo(
      [-lay.bodyHw * P.roofInset * 0.52, y, zs], [lay.bodyHw * P.roofInset * 0.52, y, zs],
      [lay.bodyHw * P.roofInset * 0.52, y, ze], [-lay.bodyHw * P.roofInset * 0.52, y, ze],
    ), color: 0x14161a });
  }

  /* ---------- 警灯 / 顶灯组 ---------- */
  let lightBar = null;
  let siren = null;
  if (spec.hasLightBar && cabin) {
    lightBar = new THREE.Group();
    lightBar.name = 'lightBar';
    const base = new THREE.Mesh(boxGeo(lay.bodyHw * P.roofInset * 1.25, 0.05, 0.20, 0, cabin.roofFrontY + 0.03, cabin.zf + 0.16), matTrim);
    lightBar.add(base);
    const segs = 4;
    for (let i = 0; i < segs; i++) {
      const x = lerp(-lay.bodyHw * P.roofInset * 0.52, lay.bodyHw * P.roofInset * 0.52, i / (segs - 1));
      const mat = i % 2 === 0 ? matSirenRed : matSirenBlue;
      const seg = new THREE.Mesh(boxGeo(lay.bodyHw * P.roofInset * 0.24, 0.09, 0.17, x, cabin.roofFrontY + 0.09, cabin.zf + 0.16), mat);
      seg.name = i % 2 === 0 ? 'sirenRed' : 'sirenBlue';
      lightBar.add(seg);
    }
    group.add(lightBar);
  }
  if (spec.hasSiren) {
    siren = new THREE.Group();
    siren.name = 'siren';
    const dome = new THREE.Mesh(cylGeo(0.07, 0.09, 0.10, 10, 0, spec.clearanceM + 0.34, halfL - 0.16), matSirenRed);
    siren.add(dome);
    group.add(siren);
  }
  if (spec.hasTaxiSign && cabin) {
    const sign = new THREE.Mesh(
      boxGeo(0.30, 0.11, 0.13, 0, cabin.roofFrontY + 0.07, cabin.zf + 0.30), matSign,
    );
    sign.name = 'taxiSign';
    group.add(sign);
  }

  /* ---------- 内饰（近景 LOD） ---------- */
  if (detail && cabin) {
    const iw = lay.bodyHw * 0.86;
    innerG.push({ geo: boxGeo(iw * 1.7, 0.12, 0.30, 0, beltY + 0.02, cabin.cabinFrontZ - 0.30), color: 0x2a2f38 });
    const seatRows = Math.max(1, Math.min(4, Math.round(spec.seats / 2)));
    for (let i = 0; i < seatRows; i++) {
      const z = cabin.cabinFrontZ - 0.55 - i * 0.62;
      if (z < cabin.cabinRearZ + 0.1) break;
      for (const s of [1, -1]) {
        innerG.push({ geo: boxGeo(0.42, 0.10, 0.42, s * iw * 0.42, beltY - 0.12, z), color: 0x30353d });
        innerG.push({ geo: boxGeo(0.42, 0.42, 0.08, s * iw * 0.42, beltY + 0.08, z - 0.20), color: 0x30353d });
      }
    }
    const wheel = new THREE.TorusGeometry(0.15, 0.028, 6, 12);
    wheel.rotateX(Math.PI / 2);
    wheel.translate(-iw * 0.42, beltY - 0.02, cabin.cabinFrontZ - 0.36);
    innerG.push({ geo: wheel, color: 0x1c1f24 });
  }

  /* ---------- 车门铰链：左右各一扇前门 ----------
     铰链落在前门门缝（前缘）上，门板贴着车身侧面外扩 2 mm，
     常态 visible = true、rotation.y = 0 就是关闭状态；
     上层只要转 hinge.rotation.y，门板与前门玻璃会跟着转。 */
  const doors = [];
  const doorBounds = [];
  if (secs.length) {
    const yTop = beltY - 0.03;
    const yBot = Math.max(spec.clearanceM + 0.05, P.sillY);
    let zFront;
    let zRear;
    if (cabin) {
      zFront = cabin.cabinFrontZ + 0.04;
      // 四门车：前门只到 B 柱；两门车：前门一直到门后沿
      const want = P.doorCount >= 4 ? cabin.bZ - 0.05 : cabin.cabinRearZ - 0.06;
      // 门也不能越过车身截面的后缘（皮卡/货厢车的驾驶室后面就是车厢了）
      const shellRear = secs[secs.length - 1].z;
      zRear = Math.max(want, shellRear - 0.02);
    } else {
      // 客车没有座舱参数：车门取车头后面那一段
      zFront = halfL * 0.56;
      zRear = halfL * 0.34;
    }
    if (zFront - zRear > 0.3) {
      for (const side of [1, -1]) {
        const glassGeo = cabin ? (cabin.doorGlass[side > 0 ? 'left' : 'right'] || null) : null;
        const built = buildDoorPanel(spec, secs, side, zFront, zRear, yBot, yTop, glassGeo, glassMatFor(spec));
        group.add(built.hinge);
        doors.push(built.hinge);
        doorBounds.push(built.bounds);
      }
    }
  }

  /* ---------- 网格装配 ---------- */
  const parts = {
    wheels: null, wheelSlots: [], glass: null, lights: null, doors, doorBounds,
    body: null, roof: null, trim: null, accent: null, chrome: null,
    interior: null, lightBar, siren, lampMats: { on: matLamp, brake: matLampBrake, off: matLampOff },
    wheelRadius: spec.wheelR, wheelWidth: lay.tireW, spec,
  };

  const addMesh = (items, material, key) => {
    if (!items.length) return null;
    const geo = mergeColored(items);
    if (!geo.attributes.position.count) return null;
    const mesh = new THREE.Mesh(geo, material);
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.name = key;
    group.add(mesh);
    parts[key] = mesh;
    return mesh;
  };

  addMesh(paint, matPaint, 'body');
  addMesh(roofG, matPaint, 'roof');
  addMesh(trimG, matTrim, 'trim');
  addMesh(accentG, matTrim, 'accent');
  addMesh(chromeG, matChrome, 'chrome');

  if (glassG.length) {
    const geo = mergeGeos(glassG.map((it) => it.geo));
    const mesh = new THREE.Mesh(geo, glassMatFor(spec));
    mesh.name = 'glass';
    mesh.castShadow = false;
    group.add(mesh);
    parts.glass = mesh;
  }

  if (lampG.length) {
    const geo = mergeColored(lampG);
    const mesh = new THREE.Mesh(geo, matLamp);
    mesh.name = 'lights';
    group.add(mesh);
    parts.lights = mesh;
  }

  if (innerG.length) {
    const geo = mergeColored(innerG);
    const mesh = new THREE.Mesh(geo, matInterior);
    mesh.name = 'interior';
    group.add(mesh);
    parts.interior = mesh;
  }

  /* ---------- 车轮实例 ---------- */
  const slots = wheelSlotsOf(spec, lay);
  parts.wheelSlots = slots;
  /* 车身半宽：轮距贴合要拿它当基准（轮胎外壁比车身窄一点才嵌得住） */
  parts.bodyHalfWidth = lay.bodyHw;
  const wheelGeo = wheelGeometryFor(spec, lod);
  const wheels = new THREE.InstancedMesh(wheelGeo, matTire, slots.length);
  wheels.name = 'wheels';
  wheels.castShadow = true;
  const m = new THREE.Matrix4();
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3(1, 1, 1);
  for (let i = 0; i < slots.length; i++) {
    p.set(slots[i].x, spec.wheelR, slots[i].z);
    m.compose(p, q, s);
    wheels.setMatrixAt(i, m);
  }
  wheels.instanceMatrix.needsUpdate = true;
  wheels.computeBoundingSphere();
  group.add(wheels);
  parts.wheels = wheels;

  return { group, parts };
}

/* ------------------------------------------------------------
   面数统计
   ------------------------------------------------------------ */

function countTriangles(root) {
  let n = 0;
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const g = o.geometry;
    const c = g.index ? g.index.count : g.attributes.position.count;
    n += (c / 3) * (o.isInstancedMesh ? o.count : 1);
  });
  return Math.round(n);
}

const triCache = new Map();

/**
 * 某个车型的三角面数（按近景 LOD 构建一次后缓存）。
 */
export function vehicleTriangles(spec, opts = {}) {
  const key = `${spec.id}|${opts.lod | 0}`;
  const hit = triCache.get(key);
  if (hit !== undefined) return hit;
  const { group } = buildVehicleBody(spec, opts);
  const n = countTriangles(group);
  // 统计完就拆：轮子几何是共享缓存，不能跟着释放
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    if (!o.geometry.userData.shared) o.geometry.dispose();
  });
  triCache.set(key, n);
  return n;
}

export { countTriangles };

/**
 * 车身侧面在 (z, y) 处的半宽（与放样截面同一条超椭圆）。
 * 上层摆门把手、校验门板是否贴合车身都用它。
 */
export function vehicleSideHalfWidth(spec, z, y) {
  const lay = layoutOf(spec);
  const P = spec.bodyStyle;
  const roofY = spec.heightM - lay.accessoryH;
  let secs;
  if (spec.kind === 'bus') secs = busSections(spec, lay, 0, roofY);
  else if (spec.kind === 'pickup' || spec.kind === 'box') secs = shellSections(spec, lay, 0, P.cabinRearT);
  else if (spec.kind === 'trailer' || spec.kind === 'moto' || spec.kind === 'trike') return 0;
  else secs = shellSections(spec, lay, 0, -1);
  return hullHalfWidthAt(secs, z, y, P.exponent);
}
