/* ============================================================
   ped-catalog.js — 人物型号库：200 个可区分的人物规格 + 参数化人形构建器

   用途：项目是全程序化几何（不导入任何外部模型），所以「多几种人」= 写一份
   规格表 + 一个确定性的参数化几何构建器。这里给出 14 种人群原型、每类
   12~15 人，共 200 款可区分的人物；同一原型内靠身高、体态、发型、配色、
   配饰组合拉开差异。人群按重庆街头来配：上班族、棒棒军、摊贩、快递员、
   环卫工、学生、游客、老人、工地工、厨师、司机、保安、买菜阿姨、潮人。

   契约（与 docs/ASSET-CONTRACT.md 一致）：
     - 单位米，Y 向上，脚底 Y = 0，人体总高 = spec.heightM（1.55~1.90）。
     - 骨骼层次：body / armL / armR / legL / legR 五个独立 mesh。
       四肢 mesh 的原点就在关节处（肩 / 髋），几何从原点向下延伸，
       因此 js/npc.js 的 applyAnimation 直接对 userData.armL.rotation.x
       与 userData.legL.rotation.x 就能驱动，不需要任何额外骨骼。
     - userData 字段与 js/npc.js 的 makePedMesh 完全一致：
       body / arms / armL / armR / legs / legL / legR / guardGun /
       shirt / outfit / smoke。guardGun 是右手挂点，默认 visible = false。
     - 材质模块级共享（MeshStandardMaterial + vertexColors，
       roughness 0.86 / metalness 0.04），与 npc.js 的 pedMat 同规格。
     - 单个人三角面 ≤ 3000（远景用 opts.lod = 1 再砍掉配饰细节）。
     - 随机一律来自 makeRng(seed)，不碰 Date.now / Math.random。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { roundedBox } from '../shapes.js';
import { makeRng, clamp, lerp } from '../core.js';
import {
  loftProfile, paramSurface, buildHead, buildHairCap, jointBall, skullPoint,
  SKULL_PROFILE, FACE,
} from './ped-form.js';

/* ------------------------------------------------------------
   小工具
   ------------------------------------------------------------ */

/** 字符串 → 32 位种子（让每个型号有自己独立的确定性随机流） */
function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function r3(v) { return Math.round(v * 1000) / 1000; }

/** 同色系压暗 / 提亮：接缝、鞋底、褶线靠顶点色拉开层次，不新增材质 */
function shade(hex, k) {
  const r = clamp(Math.round(((hex >> 16) & 255) * k), 0, 255);
  const g = clamp(Math.round(((hex >> 8) & 255) * k), 0, 255);
  const b = clamp(Math.round((hex & 255) * k), 0, 255);
  return (r << 16) | (g << 8) | b;
}

/* ------------------------------------------------------------
   共享材质：顶点色，粗糙无金属，加一点自发光免得夜里全黑
   ------------------------------------------------------------ */

const pedMat = new THREE.MeshStandardMaterial({
  vertexColors: true, roughness: 0.86, metalness: 0.04, emissive: 0x0a0a0d,
});

/* ------------------------------------------------------------
   几何合并：把零件烘成一份带顶点色的 BufferGeometry
   （自己实现一份，不依赖 js/npc.js）
   ------------------------------------------------------------ */

const _m4 = new THREE.Matrix4();
const _m3 = new THREE.Matrix3();
const _pos = new THREE.Vector3();
const _scl = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _eul = new THREE.Euler();
const _vtx = new THREE.Vector3();
const _col = new THREE.Color();

/**
 * 把一组零件合并成单份带顶点色的几何体。
 * 零件：{ geo, x, y, z, rx, ry, rz, sx, sy, sz, color }。
 * 合并后会 dispose 掉输入几何体。
 */
function mergeColored(parts) {
  let vcount = 0, icount = 0;
  for (const p of parts) {
    if (!p || !p.geo) continue;
    const n = p.geo.attributes.position.count;
    vcount += n;
    icount += p.geo.index ? p.geo.index.count : n;
  }
  const pos = new Float32Array(vcount * 3);
  const nor = new Float32Array(vcount * 3);
  const col = new Float32Array(vcount * 3);
  const index = vcount > 65535 ? new Uint32Array(icount) : new Uint16Array(icount);
  let vo = 0, io = 0;
  for (const part of parts) {
    if (!part || !part.geo) continue;
    const src = part.geo;
    const n = src.attributes.position.count;
    _pos.set(part.x ?? 0, part.y ?? 0, part.z ?? 0);
    _eul.set(part.rx ?? 0, part.ry ?? 0, part.rz ?? 0);
    _quat.setFromEuler(_eul);
    _scl.set(part.sx ?? 1, part.sy ?? 1, part.sz ?? 1);
    _m4.compose(_pos, _quat, _scl);
    _m3.getNormalMatrix(_m4);
    _col.set(part.color ?? 0xffffff);
    for (let i = 0; i < n; i++) {
      const at = (vo + i) * 3;
      _vtx.fromBufferAttribute(src.attributes.position, i).applyMatrix4(_m4);
      pos[at] = _vtx.x; pos[at + 1] = _vtx.y; pos[at + 2] = _vtx.z;
      if (src.attributes.normal) {
        _vtx.fromBufferAttribute(src.attributes.normal, i).applyNormalMatrix(_m3);
        nor[at] = _vtx.x; nor[at + 1] = _vtx.y; nor[at + 2] = _vtx.z;
      }
      col[at] = _col.r; col[at + 1] = _col.g; col[at + 2] = _col.b;
    }
    const srcIndex = src.index ? src.index.array : null;
    const count = srcIndex ? srcIndex.length : n;
    for (let i = 0; i < count; i++) index[io++] = vo + (srcIndex ? srcIndex[i] : i);
    vo += n;
    src.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.computeBoundingSphere();
  return out;
}

/** 零件构造糖：{ geo, color, 位置/旋转 } */
function P(geo, color, o) {
  return { geo, color, ...(o || {}) };
}

/** 轴对齐小盒子 */
function box(w, h, d, color, o) {
  return P(new THREE.BoxGeometry(w, h, d), color, o);
}

/** 圆角盒子（配件用） */
function rbox(w, h, d, r, seg, color, o) {
  return P(roundedBox(w, h, d, r, seg), color, o);
}

/* ------------------------------------------------------------
   体态：瘦 / 中 / 壮 / 胖 → 肩宽、胸厚、腰围、肢体粗细
   （中文写法也认，方便直接写规格表）
   ------------------------------------------------------------ */

const BUILD_BASE = {
  slim: { shoulder: 0.93, chest: 0.93, waist: 0.90, limb: 0.88, hip: 0.92 },
  medium: { shoulder: 1.00, chest: 1.00, waist: 1.00, limb: 1.00, hip: 1.00 },
  heavy: { shoulder: 1.09, chest: 1.10, waist: 1.08, limb: 1.09, hip: 1.06 },
  fat: { shoulder: 1.14, chest: 1.20, waist: 1.22, limb: 1.02, hip: 1.16 },
};

/** 英文键 → 中文标签（规格表里的 build 字段用中文，和原型表一致） */
const BUILD_CN = { slim: '瘦', medium: '中', heavy: '壮', fat: '胖' };

/* 中文键（瘦/中/壮/胖）和英文键指向同一套系数，手写规格表两种写法都能用 */
const BUILD = {};
for (const [key, v] of Object.entries(BUILD_BASE)) {
  BUILD[key] = v;
  BUILD[BUILD_CN[key]] = v;
}

/**
 * 远景 LOD 仍然保留的配件：它们决定轮廓（帽子、背包、外卖箱、围裙、扁担）。
 * 眼镜、耳机、手机这类小件在远景直接不画。
 */
const SILHOUETTE_ACC = new Set([
  'helmet', 'chefhat', 'hat', 'cap',
  'backpack', 'deliverybox', 'apron', 'pole',
]);

/* ------------------------------------------------------------
   原型定义：14 类重庆街头人群
   ------------------------------------------------------------ */

const SKINS = [0xeed2ae, 0xe8c39d, 0xdfb287, 0xd6a87c, 0xcb9a6d, 0xc08f65, 0xe5c0a0];

const ARCH_DEFS = [
  {
    id: 'office', label: '上班族', count: 15,
    height: [1.58, 1.82], age: [22, 48],
    builds: { medium: 5, heavy: 3, slim: 2, fat: 1 },
    tops: [0x2b3242, 0x3a4152, 0x1f2530, 0x515a6b, 0x4a4f58, 0x2f3a45, 0x5b6270, 0x6a6f78],
    bottoms: [0x232733, 0x2b2f3b, 0x1d212b, 0x343846, 0x272b35],
    shoes: [0x15171d, 0x23262e, 0x1a1c22, 0x2c2f36],
    hairs: [0x141118, 0x1c1613, 0x241a14, 0x2b2119],
    styles: ['short', 'sidepart', 'bob', 'medium'],
    always: [], optional: ['shoulderbag', 'handbag', 'phone', 'glasses', 'headphones'],
    smoke: 0.14,
  },
  {
    id: 'street', label: '街头潮人', count: 15,
    height: [1.58, 1.86], age: [16, 34],
    builds: { slim: 5, medium: 4, heavy: 2, fat: 1 },
    tops: [0x8f2d46, 0x2b3550, 0x1f2530, 0x3f5e56, 0x2f6f7a, 0xb8452f, 0x1a1c22, 0x4b3f6b],
    bottoms: [0x20222b, 0x2a2d38, 0x1b1e26, 0x33313c, 0x3d3a45],
    shoes: [0xd8dce4, 0x17181d, 0x8a2a3c, 0x2a2d36, 0xe0e2e6],
    hairs: [0x141118, 0x241a14, 0x1d1512, 0x2a1f18],
    styles: ['buzz', 'short', 'long', 'ponytail', 'curly', 'mohawk'],
    always: [], optional: ['backpack', 'headphones', 'phone', 'handbag', 'hat', 'glasses'],
    smoke: 0.45,
  },
  {
    id: 'worker', label: '棒棒军', count: 15,
    height: [1.55, 1.80], age: [22, 56],
    builds: { heavy: 5, medium: 4, fat: 2, slim: 1 },
    sleeveless: true,
    tops: [0x8f8a7c, 0x6d7a72, 0x7d6a58, 0x5f6b78, 0xa89a86, 0x6b5f4e],
    bottoms: [0x3a3f48, 0x2b3038, 0x463f34, 0x2f3a45],
    shoes: [0x2a2c33, 0x3d3229, 0x1b1d22],
    hairs: [0x1a1512, 0x241a14, 0x12100e],
    styles: ['buzz', 'short', 'bald'],
    always: ['pole'], optional: ['broom', 'toolbelt', 'basket', 'phone'],
    smoke: 0.50,
  },
  {
    id: 'vendor', label: '街头摊贩', count: 15,
    height: [1.55, 1.76], age: [24, 60],
    builds: { medium: 5, heavy: 3, fat: 3, slim: 1 },
    tops: [0x9a8f7c, 0x6f7f8c, 0x8c5a4a, 0x5f7a63, 0x7a6f8a, 0xb0a48c],
    bottoms: [0x2f3540, 0x3a3b34, 0x27303a, 0x333a44],
    shoes: [0x33302b, 0x22252c, 0x1d1e22],
    hairs: [0x1a1512, 0x241a14, 0x12100e],
    styles: ['short', 'buzz', 'bun', 'ponytail'],
    always: ['apron'], optional: ['basket', 'bag', 'cap', 'handbag'],
    smoke: 0.35,
  },
  {
    id: 'courier', label: '快递员', count: 14,
    height: [1.60, 1.84], age: [18, 42],
    builds: { slim: 4, medium: 6, heavy: 3, fat: 1 },
    tops: [0x2b3550, 0x1f2a3a, 0x33404f, 0x26303c, 0x3a4152],
    bottoms: [0x1b1e26, 0x22262e, 0x2a2d38],
    shoes: [0x17181d, 0x22252c, 0x2f323a],
    hairs: [0x141118, 0x1c1613, 0x241a14],
    styles: ['buzz', 'short', 'sidepart'],
    always: ['deliverybox'], optional: ['cap', 'headphones', 'backpack', 'phone'],
    smoke: 0.28,
  },
  {
    id: 'cleaner', label: '环卫工', count: 14,
    height: [1.55, 1.78], age: [26, 62],
    builds: { heavy: 5, medium: 5, fat: 3, slim: 1 },
    reflective: true,
    tops: [0xc96a24, 0xe0892f, 0xb85d1e, 0xd07a28],
    bottoms: [0x2c3038, 0x39404a, 0x22252c],
    shoes: [0x2a2c33, 0x1b1d22, 0x3d3229],
    hairs: [0x1a1512, 0x12100e, 0x241a14],
    styles: ['buzz', 'short', 'bald'],
    always: ['broom'], optional: ['hat', 'toolbelt', 'bag', 'gloves'],
    smoke: 0.34,
  },
  {
    id: 'student', label: '学生', count: 14,
    height: [1.55, 1.79], age: [12, 22],
    builds: { slim: 6, medium: 5, heavy: 2, fat: 1 },
    tops: [0x2f4a7a, 0x7a2f3a, 0x3f5e56, 0xd8d4cc, 0x4a4f58, 0x1f2530],
    bottoms: [0x232733, 0x2b2f3b, 0x1d212b, 0x33313c],
    shoes: [0x2a2d36, 0xd8dce4, 0x17181d, 0x8a2a3c],
    hairs: [0x141118, 0x241a14, 0x1d1512],
    styles: ['short', 'bob', 'ponytail', 'long', 'bun'],
    always: ['backpack'], optional: ['headphones', 'phone', 'handbag', 'glasses'],
    smoke: 0.06,
  },
  {
    id: 'tourist', label: '游客', count: 14,
    height: [1.58, 1.88], age: [18, 66],
    builds: { slim: 4, medium: 5, heavy: 3, fat: 2 },
    tops: [0xb8452f, 0x2f6f7a, 0xd8a24a, 0x3f5e56, 0x4b3f6b, 0x9a8f7c, 0xe0e2e6],
    bottoms: [0x3a3f48, 0x2b3038, 0x4a4a55, 0x5b5145, 0x27303a],
    shoes: [0xc9a06a, 0x2a2d36, 0xd8dce4, 0x1b1d22],
    hairs: [0x1a1512, 0x241a14, 0x3a2a1b, 0x8f8d88, 0xb3b0aa],
    styles: ['short', 'medium', 'long', 'bob', 'bun'],
    always: ['backpack'], optional: ['hat', 'glasses', 'phone', 'handbag'],
    smoke: 0.10,
  },
  {
    id: 'elder', label: '街边老人', count: 14,
    height: [1.55, 1.75], age: [58, 86],
    builds: { medium: 5, slim: 3, heavy: 3, fat: 3 },
    tops: [0x5b6270, 0x6b5f4e, 0x3a4152, 0x7a6f8a, 0x8f8a7c, 0x2f3a45],
    bottoms: [0x232733, 0x2b2f3b, 0x1d212b, 0x3a3f48],
    shoes: [0x15171d, 0x22252c, 0x33302b],
    hairs: [0x8f8d88, 0xb3b0aa, 0x6d6a66, 0x9a978f],
    styles: ['short', 'bald', 'sidepart'],
    always: ['cane'], optional: ['bag', 'handbag', 'glasses'],
    smoke: 0.32,
  },
  {
    id: 'construction', label: '工地工人', count: 14,
    height: [1.58, 1.84], age: [20, 54],
    builds: { heavy: 5, medium: 5, fat: 2, slim: 2 },
    reflective: true,
    tops: [0x2f6f7a, 0x3f5e56, 0x4a4f58, 0xb8452f, 0x2b3550],
    bottoms: [0x3a3f48, 0x4a4235, 0x2b3038, 0x22252c],
    shoes: [0x2a2c33, 0x3d3229, 0x1b1d22],
    hairs: [0x1a1512, 0x12100e, 0x241a14],
    styles: ['buzz', 'short', 'bald'],
    always: ['helmet'], optional: ['toolbelt', 'phone', 'gloves'],
    smoke: 0.40,
  },
  {
    id: 'chef', label: '餐馆厨师', count: 14,
    height: [1.60, 1.82], age: [22, 58],
    builds: { heavy: 5, medium: 5, fat: 3, slim: 1 },
    tops: [0xe4e0d6, 0xd8d4cc, 0xc8c4ba],
    bottoms: [0x22252c, 0x2b2f3b, 0x1b1d22],
    shoes: [0x1b1d22, 0x22252c],
    hairs: [0x1a1512, 0x141118, 0x241a14],
    styles: ['buzz', 'short', 'bald'],
    always: ['apron', 'chefhat'], optional: ['toolbelt', 'towel'],
    smoke: 0.42,
  },
  {
    id: 'driver', label: '摩的司机', count: 14,
    height: [1.60, 1.82], age: [24, 56],
    builds: { medium: 6, heavy: 4, slim: 2, fat: 2 },
    tops: [0x2b3242, 0x3a4152, 0x1f2530, 0x4a4f58, 0x6b5f4e],
    bottoms: [0x232733, 0x1d212b, 0x2b2f3b],
    shoes: [0x15171d, 0x22252c],
    hairs: [0x141118, 0x1c1613, 0x241a14],
    styles: ['buzz', 'short', 'sidepart'],
    always: ['cap'], optional: ['glasses', 'phone', 'handbag'],
    smoke: 0.46,
  },
  {
    id: 'security', label: '保安门卫', count: 14,
    height: [1.62, 1.84], age: [22, 55],
    builds: { heavy: 5, medium: 6, fat: 2, slim: 1 },
    tops: [0x1e2a3f, 0x243049, 0x2a3448, 0x1b2536],
    bottoms: [0x141b2c, 0x222834, 0x1d212b],
    shoes: [0x111318, 0x1b1d22],
    hairs: [0x141118, 0x1c1613],
    styles: ['buzz', 'short'],
    always: ['cap'], optional: ['toolbelt', 'phone', 'handbag'],
    smoke: 0.22,
  },
  {
    id: 'housewife', label: '买菜阿姨', count: 14,
    height: [1.55, 1.72], age: [28, 68],
    builds: { medium: 4, fat: 5, heavy: 3, slim: 2 },
    tops: [0x8f2d46, 0x2f6f7a, 0x6b5f4e, 0x9a8f7c, 0x5b6270, 0xd8a24a, 0xb8452f],
    bottoms: [0x3a3f48, 0x2b3038, 0x4a4a55, 0x33313c],
    shoes: [0x2a2d36, 0x33302b, 0x1b1d22],
    hairs: [0x1a1512, 0x8f8d88, 0x241a14, 0xb3b0aa],
    styles: ['bun', 'short', 'ponytail', 'bob'],
    always: ['basket'], optional: ['bag', 'handbag', 'scarf', 'umbrella'],
    smoke: 0.18,
  },
];

/** 原型对外表（附加可读说明，运行时真正用到的还是 PED_SPECS） */
export const PED_ARCHETYPES = {};
for (const def of ARCH_DEFS) {
  PED_ARCHETYPES[def.id] = {
    id: def.id,
    label: def.label,
    count: def.count,
    heightRange: def.height.slice(),
    ageRange: def.age.slice(),
    buildWeights: Object.fromEntries(
      Object.entries(def.builds).map(([k, v]) => [BUILD_CN[k], v]),
    ),
    tops: def.tops.slice(),
    bottoms: def.bottoms.slice(),
    shoes: def.shoes.slice(),
    hairStyles: def.styles.slice(),
    accessories: def.always.concat(def.optional).slice(),
    smokeRate: def.smoke,
    sleeveless: !!def.sleeveless,
    reflective: !!def.reflective,
  };
}

/* ------------------------------------------------------------
   规格表：每个原型 14~15 款
   同原型内身高线性拉开 + 随机扰动，保证包围盒互不相同。
   ------------------------------------------------------------ */

/** 按权重抽一个键 */
function weightedPick(rng, weights) {
  let total = 0;
  for (const k in weights) total += weights[k];
  let r = rng() * total;
  for (const k in weights) {
    r -= weights[k];
    if (r <= 0) return k;
  }
  return Object.keys(weights)[0];
}

function buildSpecs() {
  const specs = [];
  for (const def of ARCH_DEFS) {
    for (let i = 0; i < def.count; i++) {
      const rng = makeRng(hash32(`${def.id}#${i}`));
      const t = (i + 0.5) / def.count;
      const age = Math.floor(def.age[0] + rng() * (def.age[1] - def.age[0] + 1));
      /* 年龄影响身高：未成年还没长开，老人脊柱压缩，成年人最高 */
      const ageScale = age < 18 ? 0.94
        : age > 66 ? 0.975
          : 1 + (age - 30) * 0.0004;
      const heightM = clamp(
        r3(lerp(def.height[0], def.height[1], t) * ageScale + (rng() - 0.5) * 0.022),
        1.55, 1.90,
      );
      const buildKey = weightedPick(rng, def.builds);
      const old = age >= 58;
      const skin = old
        ? SKINS[Math.floor(rng() * 4) % 4]
        : SKINS[Math.floor(rng() * SKINS.length) % SKINS.length];
      const hair = old && rng() < 0.65
        ? (rng() < 0.5 ? 0x8f8d88 : 0xb3b0aa)
        : def.hairs[Math.floor(rng() * def.hairs.length) % def.hairs.length];
      let hairStyle = def.styles[Math.floor(rng() * def.styles.length) % def.styles.length];
      if (old && rng() < 0.35) hairStyle = rng() < 0.5 ? 'bald' : 'short';
      const top = def.tops[Math.floor(rng() * def.tops.length) % def.tops.length];
      const bottom = def.bottoms[Math.floor(rng() * def.bottoms.length) % def.bottoms.length];
      const shoe = def.shoes[Math.floor(rng() * def.shoes.length) % def.shoes.length];
      const acc = def.always.slice();
      if (def.optional.length && rng() < 0.72) {
        const extra = def.optional[Math.floor(rng() * def.optional.length) % def.optional.length];
        if (!acc.includes(extra)) acc.push(extra);
        if (def.optional.length > 2 && rng() < 0.22) {
          const extra2 = def.optional[Math.floor(rng() * def.optional.length) % def.optional.length];
          if (!acc.includes(extra2)) acc.push(extra2);
        }
      }
      specs.push({
        id: `ped_${def.id}_${String.fromCharCode(97 + Math.floor(i / 5))}${String((i % 5) + 1).padStart(2, '0')}`,
        archetype: def.id,
        label: def.label,
        heightM,
        build: BUILD_CN[buildKey],
        buildKey,
        age,
        skin,
        hair,
        hairStyle,
        top,
        bottom,
        shoe,
        accessories: acc,
        smoke: rng() < def.smoke,
        sleeveless: !!def.sleeveless,
        reflective: !!def.reflective,
      });
    }
  }
  return specs;
}

export const PED_SPECS = buildSpecs();

const SPEC_BY_ID = new Map(PED_SPECS.map((s) => [s.id, s]));

/** 按 id 查人物规格 */
export function findPed(id) {
  return SPEC_BY_ID.get(id) || null;
}

/* ------------------------------------------------------------
   人体标定：所有关键高度都是身高的比例，保证任意身高都自洽
   ------------------------------------------------------------ */

function metrics(spec) {
  const H = spec.heightM;
  /* build 字段是中文标签，buildKey 是英文键；两者都能查到同一套体态系数 */
  const B = BUILD[spec.buildKey] || BUILD[spec.build] || BUILD.medium;
  /* 老人肌肉流失：肩窄一点、四肢细一点，体型才不是年轻人的复制 */
  const age = spec.age ?? 30;
  const shrink = age >= 58 ? 1 - Math.min(0.10, (age - 58) * 0.0022) : 1;
  const B2 = {
    shoulder: B.shoulder * shrink,
    /* 胸围 / 腰围的体型系数压一压：肩宽上限 24% 身高是硬指标，
       躯干太宽会把手臂整个吞进肚子里，腋下就看不见手臂了。 */
    chest: (1 + (B.chest - 1) * 0.5) * (1 - (1 - shrink) * 0.5),
    waist: 1 + (B.waist - 1) * 0.5,
    limb: B.limb * shrink,
    hip: B.hip,
  };
  return {
    H,
    B: B2,
    /* 关节高度（解剖基准，单位为身高比例）：
       肩关节 0.760H（肩峰 0.775H，比颈根 0.788H 低 → 肩线是斜的）
       髋关节 0.522H、膝 0.280H、踝 0.045H
       眼线 0.939H、下巴 0.868H、颅顶 1.0H */
    hipY: 0.522 * H,
    shoulderY: 0.760 * H,
    eyeY: 0.939 * H,
    chinY: 0.845 * H,
    /* 膝关节：髋 0.522H 往下 0.255H = 0.267H（人体比例约 26.7%）。
       声明出来是为了让「腿比」这类检查按解剖位置量，
       而不是靠采样截面找「最窄行」—— 放样截面是离散的，
       最窄行量到的是截面摆放的伪影，不是解剖上的膝。 */
    kneeY: 0.267 * H,
    ankleY: 0.045 * H,
    /* 肩宽是硬约束（≤ 24% 身高），所以体型系数在这里压一压：
       胖人肩不能按 1.14 倍长，否则肩宽直接破 24%。 */
    shoulderScale: 1 + (B2.shoulder - 1) * 0.38,
    /* 肩关节横坐标：加上三角肌半径 ≈ 0.111H → 肩宽 22.2% 身高（人体约 23%） */
    shoulderX: 0.086 * H * (1 + (B2.shoulder - 1) * 0.33),
    /* 髋关节横坐标：两腿之间留出可见间隙（大腿半径 0.041H，髋球 0.040H） */
    hipX: 0.054 * H * B.hip,
    /* 老人微驼：头往前探一点，身体读起来才不是一根棍 */
    stoop: age >= 58 ? Math.min(0.035, (age - 58) * 0.0009) * H : 0,
  };
}

/* ------------------------------------------------------------
   躯干 / 头 / 头发
   ------------------------------------------------------------ */

/**
 * 躯干 + 头 + 脸 + 头发 + 身上配件。
 * 几何用世界坐标（脚底 Y=0），body mesh 原点在脚底，与 npc.js 一致。
 */
function bodyParts(spec, m, lod) {
  const H = m.H;
  const B = m.B;
  const parts = [];
  const top = spec.top;
  const bottom = spec.bottom;
  const skin = spec.skin;
  const hair = spec.hair;
  const acc = lod ? spec.accessories.filter((a) => SILHOUETTE_ACC.has(a)) : spec.accessories;

  /* 头部护具：即使远景 LOD 也要按「戴了帽子」来定型头颅，
     否则同一型号在两个 LOD 下头型不一样，轮廓会跳。 */
  const hasHeadgear = spec.accessories.includes('helmet')
    || spec.accessories.includes('chefhat')
    || spec.accessories.includes('hat')
    || spec.accessories.includes('cap');

  /* 颅顶高度：光头 / 戴帽时颅骨直接顶到总高；
     其余留出头发厚度 —— 两种 LOD 下头型一致，戴不戴帽体型读起来一样。 */
  const hairThick = hasHeadgear ? 0.006 * H
    : spec.hairStyle === 'bald' ? 0
      : (spec.hairStyle === 'buzz' ? 0.002 : 0.005) * H;
  const skullTop = H - hairThick;

  /* --- 躯干：胯 → 收腰 → 胸腔 → 斜肩 → 颈 ---
     截面是可平移的超椭圆：cz 前移 = 胸腔前凸，cz 后移 = 臀部后凸。
     肩线从颈根（0.794H，半宽 0.046H）斜落到肩峰（0.782H，半宽 0.075H），
     肩峰比颈根低 —— 这就是「斜肩」的来源，不再是一根水平直杠。 */
  parts.push(P(loftProfile([
    { y: 0.472 * H, hw: 0.070 * H * B.hip, hd: 0.048 * H * B.chest, cz: -0.002 * H, exp: 2.3 },
    { y: 0.500 * H, hw: 0.092 * H * B.hip, hd: 0.060 * H * B.chest, cz: -0.006 * H, exp: 2.3 },
    { y: 0.545 * H, hw: 0.086 * H * B.hip, hd: 0.056 * H * B.chest, cz: -0.004 * H, exp: 2.3 },
    { y: 0.600 * H, hw: 0.068 * H * B.waist, hd: 0.048 * H * B.waist, cz: 0.000 * H, exp: 2.3 },
    { y: 0.645 * H, hw: 0.072 * H * B.chest, hd: 0.054 * H * B.chest, cz: 0.002 * H, exp: 2.3 },
    { y: 0.690 * H, hw: 0.076 * H * B.chest, hd: 0.059 * H * B.chest, cz: 0.004 * H, exp: 2.3 },
    { y: 0.735 * H, hw: 0.078 * H * B.chest, hd: 0.060 * H * B.chest, cz: 0.005 * H, exp: 2.3 },
    { y: 0.764 * H, hw: 0.080 * H * B.shoulder, hd: 0.055 * H * B.chest, cz: 0.002 * H, exp: 2.3 },
    { y: 0.784 * H, hw: 0.072 * H * B.shoulder, hd: 0.051 * H * B.chest, cz: 0.000 * H, exp: 2.3 },
    { y: 0.812 * H, hw: 0.046 * H * B.shoulder, hd: 0.040 * H, cz: 0.000 * H, exp: 2.2 },
    { y: 0.836 * H, hw: 0.037 * H, hd: 0.031 * H, cz: 0.000 * H, exp: 2.1 },
    { y: 0.858 * H, hw: 0.034 * H, hd: 0.028 * H, cz: 0.001 * H, exp: 2.1 },
    { y: 0.878 * H, hw: 0.026 * H, hd: 0.022 * H, cz: 0.003 * H, exp: 2.1 },
  ], 10), top));

  /* --- 胯（裤装）：托住大腿根，裆部收进去 --- */
  parts.push(P(loftProfile([
    { y: 0.462 * H, hw: 0.064 * H * B.hip, hd: 0.046 * H * B.chest, cz: -0.001 * H, exp: 2.3 },
    { y: 0.500 * H, hw: 0.093 * H * B.hip, hd: 0.060 * H * B.chest, cz: -0.006 * H, exp: 2.3 },
    { y: 0.545 * H, hw: 0.090 * H * B.hip, hd: 0.057 * H * B.chest, cz: -0.004 * H, exp: 2.3 },
    { y: 0.588 * H, hw: 0.080 * H * B.waist, hd: 0.052 * H * B.waist, cz: -0.001 * H, exp: 2.3 },
  ], 10), bottom));

  /* 腰带 + 扣 */
  parts.push(box(0.158 * H * B.waist, 0.022 * H, 0.122 * H * B.waist, shade(bottom, 0.72), { y: 0.596 * H }));
  parts.push(box(0.026 * H, 0.020 * H, 0.014 * H, 0xb8a06a, { y: 0.596 * H, z: 0.062 * H }));

  /* --- 头：卵形颅骨 + 立体五官 ---
     颅顶明显收进去（倒卵形），后脑比前脸饱满，颧骨最宽，下颌收窄。 */
  const head = buildHead({
    chinY: m.chinY, crownY: skullTop, H,
    segs: lod ? 12 : 16, rings: lod ? 8 : 11,
    withFace: !lod,
  });
  parts.push(P(head.geo, skin, { z: m.stoop }));

  if (!lod) {
    /* 眼：陷进眼窝的球，略突出窝沿 —— 不是贴片 */
    const eyeR = 0.0104 * H;
    const pupilR = 0.0056 * H;
    for (const s of [-1, 1]) {
      const sm = head.sample(s * FACE.eyeX * H, m.eyeY);
      if (!sm) continue;
      const off = (FACE.socketDepth + 0.0016) * H - eyeR;
      const ex = sm.x + sm.nx * off;
      const ey = sm.y + sm.ny * off;
      const ez = sm.z + sm.nz * off + m.stoop;
      parts.push(P(new THREE.SphereGeometry(eyeR, 6, 4), 0xe9e3d9, { x: ex, y: ey, z: ez }));
      parts.push(P(new THREE.SphereGeometry(pupilR, 6, 3), 0x14151b, {
        x: ex + sm.nx * (eyeR - pupilR * 0.55),
        y: ey + sm.ny * (eyeR - pupilR * 0.55),
        z: ez + sm.nz * (eyeR - pupilR * 0.55),
      }));
      /* 眉：贴在眉弓上的短条，跟着颅面走 */
      const br = head.sample(s * FACE.eyeX * H * 0.95, m.eyeY + FACE.browDY * H);
      if (br) {
        parts.push(box(0.030 * H, 0.0065 * H, 0.011 * H, shade(hair, 0.9), {
          x: br.x, y: br.y, z: br.z + m.stoop - 0.002 * H,
          rx: -Math.asin(clamp(br.ny, -1, 1)) * 0.7,
          rz: Math.atan2(br.nx, br.nz) * 0.6 + s * 0.10,
        }));
      }
    }
    /* 嘴：一条嵌在唇上的弧线 */
    const mo = head.sample(0, FACE.mouthY * H);
    if (mo) {
      const mg = new THREE.SphereGeometry(1, 8, 5);
      mg.scale(0.014 * H, 0.0022 * H, 0.005 * H);
      parts.push(P(mg, 0x6e3a30, {
        x: mo.x, y: mo.y, z: mo.z + m.stoop - 0.0008 * H,
        rx: -Math.asin(clamp(mo.ny, -1, 1)),
      }));
    }
    /* 耳：贴头侧、后倾、带角度 */
    for (const s of [-1, 1]) {
      const ep = skullPoint(SKULL_PROFILE, m.chinY, skullTop, s * Math.PI / 2, 0.50, H);
      const eg = new THREE.SphereGeometry(1, 6, 4);
      eg.scale(0.0032 * H, 0.0155 * H, 0.0095 * H);
      parts.push(P(eg, shade(skin, 0.97), {
        x: ep.x * 0.96, y: ep.y, z: ep.z - 0.005 * H + m.stoop,
        rx: 0.20, rz: -s * 0.14,
      }));
    }
  }

  /* --- 头发 --- */
  for (const p of hairParts(spec, m, hasHeadgear, lod)) parts.push(p);

  /* --- 身上配件 --- */
  for (const p of bodyAccessories(spec, m, acc)) parts.push(p);

  return parts;
}

/** 头发：十种轮廓。发壳贴合新颅形，其余靠后片 / 鬓角 / 尾巴区分 */
function hairParts(spec, m, hasHeadgear, lod) {
  const H = m.H;
  const hair = spec.hair;
  const parts = [];
  /* 戴帽子就不画头发：帽子下面的头发看不见，画了只会穿模 */
  if (hasHeadgear || spec.hairStyle === 'bald') return parts;

  const style = spec.hairStyle;
  const buzz = style === 'buzz';
  const thick = (buzz ? 0.002 : 0.005) * H;
  const skullTop = H - thick;

  /* 发壳：贴着颅骨，发际线前高后低 */
  parts.push(P(buildHairCap({
    chinY: m.chinY, crownY: skullTop, H,
    thickness: thick,
    segs: lod ? 10 : 12, rings: lod ? 3 : 4,
  }), hair, { z: m.stoop - 0.002 * H }));

  /* 刘海：额前一道斜压的头发（各发型共用，位置按新颅面算）。
     宽度压在颅宽之内、底边停在眉线上方 —— 既不盖住眉，也不越过颅顶收窄带。 */
  const fringe = (w, h, d, x, y, z, rz) => box(w, h, d, shade(hair, 1.08), {
    x, y, z: z + m.stoop, rx: -0.16, rz: rz || 0,
  });

  if (buzz) {
    /* 寸头：只有发壳，额前加一道发际阴影 */
    parts.push(box(0.056 * H, 0.010 * H, 0.022 * H, shade(hair, 1.10), { y: 0.954 * H, z: 0.030 * H + m.stoop, rx: -0.26 }));
  } else if (style === 'short') {
    parts.push(fringe(0.062 * H, 0.014 * H, 0.026 * H, 0, 0.956 * H, 0.030 * H));
    parts.push(box(0.012 * H, 0.042 * H, 0.026 * H, shade(hair, 0.9), { x: -0.038 * H, y: 0.936 * H, z: 0.004 * H + m.stoop }));
    parts.push(box(0.012 * H, 0.042 * H, 0.026 * H, shade(hair, 0.9), { x: 0.038 * H, y: 0.936 * H, z: 0.004 * H + m.stoop }));
  } else if (style === 'sidepart') {
    parts.push(fringe(0.060 * H, 0.014 * H, 0.028 * H, 0.004 * H, 0.956 * H, 0.029 * H, 0.10));
    parts.push(box(0.028 * H, 0.028 * H, 0.026 * H, shade(hair, 0.94), {
      x: 0.026 * H, y: 0.942 * H, z: 0.022 * H + m.stoop, rz: -0.30,
    }));
  } else if (style === 'medium') {
    parts.push(fringe(0.062 * H, 0.014 * H, 0.028 * H, 0, 0.956 * H, 0.029 * H));
    parts.push(box(0.078 * H, 0.070 * H, 0.030 * H, shade(hair, 0.92), { y: 0.920 * H, z: -0.030 * H + m.stoop }));
    parts.push(box(0.022 * H, 0.072 * H, 0.034 * H, shade(hair, 0.88), { x: -0.036 * H, y: 0.924 * H, z: 0.002 * H + m.stoop }));
    parts.push(box(0.022 * H, 0.072 * H, 0.034 * H, shade(hair, 0.88), { x: 0.036 * H, y: 0.924 * H, z: 0.002 * H + m.stoop }));
  } else if (style === 'long') {
    parts.push(fringe(0.064 * H, 0.014 * H, 0.028 * H, 0, 0.956 * H, 0.029 * H));
    parts.push(box(0.082 * H, 0.150 * H, 0.032 * H, shade(hair, 0.90), { y: 0.868 * H, z: -0.032 * H + m.stoop }));
    parts.push(box(0.024 * H, 0.120 * H, 0.038 * H, shade(hair, 0.86), { x: -0.038 * H, y: 0.910 * H, z: 0.000 * H + m.stoop }));
    parts.push(box(0.024 * H, 0.120 * H, 0.038 * H, shade(hair, 0.86), { x: 0.038 * H, y: 0.910 * H, z: 0.000 * H + m.stoop }));
  } else if (style === 'ponytail') {
    parts.push(fringe(0.062 * H, 0.014 * H, 0.028 * H, 0, 0.956 * H, 0.029 * H));
    parts.push(box(0.030 * H, 0.034 * H, 0.032 * H, shade(hair, 0.86), { y: 0.940 * H, z: -0.044 * H + m.stoop }));
    parts.push(box(0.034 * H, 0.090 * H, 0.034 * H, shade(hair, 0.94), { y: 0.896 * H, z: -0.056 * H + m.stoop, rx: -0.32 }));
  } else if (style === 'bun') {
    parts.push(fringe(0.062 * H, 0.014 * H, 0.028 * H, 0, 0.956 * H, 0.029 * H));
    /* 发髻最高点正好落在颅顶，不超出总身高 */
    parts.push(P(new THREE.SphereGeometry(0.026 * H, 8, 6), hair, { y: skullTop - 0.026 * H, z: -0.038 * H + m.stoop, sy: 0.9 }));
    parts.push(box(0.068 * H, 0.052 * H, 0.030 * H, shade(hair, 0.9), { y: 0.915 * H, z: -0.034 * H + m.stoop }));
  } else if (style === 'bob') {
    parts.push(fringe(0.064 * H, 0.014 * H, 0.028 * H, 0, 0.956 * H, 0.029 * H));
    parts.push(box(0.080 * H, 0.100 * H, 0.032 * H, shade(hair, 0.90), { y: 0.893 * H, z: -0.030 * H + m.stoop }));
    parts.push(box(0.024 * H, 0.086 * H, 0.036 * H, shade(hair, 0.86), { x: -0.037 * H, y: 0.916 * H, z: 0.000 * H + m.stoop }));
    parts.push(box(0.024 * H, 0.086 * H, 0.036 * H, shade(hair, 0.86), { x: 0.037 * H, y: 0.916 * H, z: 0.000 * H + m.stoop }));
  } else if (style === 'curly') {
    parts.push(fringe(0.060 * H, 0.014 * H, 0.028 * H, 0, 0.956 * H, 0.029 * H));
    parts.push(P(new THREE.SphereGeometry(0.018 * H, 6, 5), hair, { x: -0.022 * H, y: 0.946 * H, z: 0.024 * H + m.stoop }));
    parts.push(P(new THREE.SphereGeometry(0.018 * H, 6, 5), hair, { x: 0.022 * H, y: 0.946 * H, z: 0.024 * H + m.stoop }));
    parts.push(P(new THREE.SphereGeometry(0.020 * H, 6, 5), hair, { x: 0, y: 0.942 * H, z: -0.030 * H + m.stoop }));
  } else if (style === 'mohawk') {
    parts.push(box(0.038 * H, 0.056 * H, 0.086 * H, hair, { y: H - 0.028 * H, z: -0.006 * H + m.stoop }));
    parts.push(box(0.086 * H, 0.014 * H, 0.026 * H, shade(hair, 0.8), { y: 0.946 * H, z: 0.028 * H + m.stoop, rx: -0.22 }));
  }
  return parts;
}

/* ------------------------------------------------------------
   身上配件（背面 / 腰部 / 头部）
   ------------------------------------------------------------ */

function bodyAccessories(spec, m, acc) {
  const H = m.H;
  const parts = [];
  const top = spec.top;
  const has = (k) => acc.includes(k);
  /* 驼背时头部配件跟着头一起前探 */
  const hz = m.stoop;

  if (has('backpack')) {
    parts.push(rbox(0.230 * H, 0.300 * H, 0.130 * H, 0.022 * H, 2, 0x1c222e, { y: 0.700 * H, z: -0.135 * H }));
    parts.push(box(0.190 * H, 0.022 * H, 0.016 * H, 0x8a2a3c, { y: 0.760 * H, z: -0.202 * H }));
    parts.push(box(0.030 * H, 0.018 * H, 0.200 * H, 0x1c222e, { x: -0.070 * H, y: 0.790 * H, z: -0.010 * H }));
    parts.push(box(0.030 * H, 0.018 * H, 0.200 * H, 0x1c222e, { x: 0.070 * H, y: 0.790 * H, z: -0.010 * H }));
    parts.push(box(0.030 * H, 0.220 * H, 0.016 * H, 0x1c222e, { x: -0.070 * H, y: 0.700 * H, z: 0.098 * H }));
    parts.push(box(0.030 * H, 0.220 * H, 0.016 * H, 0x1c222e, { x: 0.070 * H, y: 0.700 * H, z: 0.098 * H }));
  }
  if (has('deliverybox')) {
    parts.push(rbox(0.300 * H, 0.360 * H, 0.240 * H, 0.020 * H, 2, 0x2a3a52, { y: 0.720 * H, z: -0.180 * H }));
    parts.push(box(0.270 * H, 0.026 * H, 0.020 * H, 0xd8a24a, { y: 0.780 * H, z: -0.302 * H }));
    parts.push(box(0.060 * H, 0.040 * H, 0.020 * H, 0xe8e2d4, { y: 0.690 * H, z: -0.302 * H }));
  }
  if (has('apron')) {
    /* 围裙：顺着躯干前弧包几片（胸挡 + 前片 + 两侧片），而不是一块大板子把上身糊住。
       侧片不能太高、不能转太多 —— 长条绕 z 转会把上角甩到肩膀外面去。 */
    parts.push(rbox(0.075 * H, 0.170 * H, 0.016 * H, 0.008 * H, 1, shade(top, 0.72), { y: 0.760 * H, z: 0.066 * H }));
    parts.push(rbox(0.105 * H, 0.280 * H, 0.016 * H, 0.008 * H, 1, shade(top, 0.72), { y: 0.615 * H, z: 0.064 * H }));
    parts.push(rbox(0.038 * H, 0.200 * H, 0.014 * H, 0.007 * H, 1, shade(top, 0.72), {
      x: -0.058 * H, y: 0.622 * H, z: 0.046 * H, rz: 0.14,
    }));
    parts.push(rbox(0.038 * H, 0.200 * H, 0.014 * H, 0.007 * H, 1, shade(top, 0.72), {
      x: 0.058 * H, y: 0.622 * H, z: 0.046 * H, rz: -0.14,
    }));
    parts.push(box(0.032 * H, 0.150 * H, 0.014 * H, shade(top, 0.72), { x: -0.044 * H, y: 0.790 * H, z: 0.056 * H, rz: 0.16 }));
    parts.push(box(0.032 * H, 0.150 * H, 0.014 * H, shade(top, 0.72), { x: 0.044 * H, y: 0.790 * H, z: 0.056 * H, rz: -0.16 }));
    parts.push(box(0.125 * H, 0.024 * H, 0.018 * H, shade(top, 0.58), { y: 0.500 * H, z: 0.068 * H }));
  }
  if (has('toolbelt')) {
    parts.push(box(0.180 * H, 0.046 * H, 0.140 * H, 0x2a2b31, { y: 0.590 * H }));
    parts.push(box(0.050 * H, 0.070 * H, 0.040 * H, 0x3a3c44, { x: -0.090 * H, y: 0.585 * H, z: 0.030 * H }));
    parts.push(box(0.040 * H, 0.060 * H, 0.036 * H, 0x3a3c44, { x: 0.092 * H, y: 0.585 * H, z: -0.020 * H }));
    parts.push(box(0.030 * H, 0.090 * H, 0.028 * H, 0x8a6a3c, { x: -0.100 * H, y: 0.540 * H, z: -0.040 * H, rz: 0.18 }));
  }
  if (has('shoulderbag')) {
    parts.push(box(0.040 * H, 0.250 * H, 0.014 * H, 0x1b1e26, { x: 0.078 * H, y: 0.720 * H, z: 0.072 * H, rz: -0.52 }));
    parts.push(box(0.040 * H, 0.240 * H, 0.014 * H, 0x1b1e26, { x: -0.020 * H, y: 0.570 * H, z: 0.068 * H, rz: -0.58 }));
    parts.push(rbox(0.090 * H, 0.170 * H, 0.200 * H, 0.018 * H, 2, 0x8f2d46, { x: -0.170 * H, y: 0.540 * H, z: -0.010 * H }));
  }
  if (has('scarf')) {
    parts.push(P(new THREE.TorusGeometry(0.080 * H, 0.024 * H, 5, 12), 0x8a2a3c, { y: 0.852 * H, rx: Math.PI / 2 }));
    parts.push(box(0.050 * H, 0.170 * H, 0.020 * H, 0x8a2a3c, { x: 0.024 * H, y: 0.760 * H, z: 0.078 * H, rz: 0.12 }));
  }
  if (has('glasses')) {
    for (const s of [-1, 1]) {
      parts.push(box(0.040 * H, 0.026 * H, 0.010 * H, 0x14161f, { x: s * 0.020 * H, y: m.eyeY + 0.002 * H, z: 0.050 * H + hz }));
      parts.push(box(0.005 * H, 0.005 * H, 0.060 * H, 0x8f9aa8, { x: s * 0.042 * H, y: m.eyeY + 0.006 * H, z: 0.022 * H + hz }));
    }
    parts.push(box(0.016 * H, 0.005 * H, 0.010 * H, 0x8f9aa8, { y: m.eyeY + 0.006 * H, z: 0.052 * H + hz }));
  }
  if (has('headphones')) {
    /* 头梁：默认就在 XY 平面，正好是从左耳拱到右耳的半圆 */
    parts.push(P(new THREE.TorusGeometry(0.058 * H, 0.008 * H, 5, 12, Math.PI), 0x22252c, { y: 0.930 * H, z: hz }));
    parts.push(P(new THREE.CylinderGeometry(0.024 * H, 0.024 * H, 0.018 * H, 8), 0x2a2d36, { x: -0.050 * H, y: 0.930 * H, z: hz, rz: Math.PI / 2 }));
    parts.push(P(new THREE.CylinderGeometry(0.024 * H, 0.024 * H, 0.018 * H, 8), 0x2a2d36, { x: 0.050 * H, y: 0.930 * H, z: hz, rz: Math.PI / 2 }));
  }
  /* 所有头部护具的顶面都精确落在总高处：帽顶 = 颅顶 + 帽子厚度 */
  if (has('helmet')) {
    /* 安全帽：半球扣在颅顶上，帽檐压到眉线上方 */
    parts.push(P(new THREE.SphereGeometry(0.062 * H, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.55), 0xd8a24a, { y: H - 0.065 * H, z: hz, sy: 1.05 }));
    parts.push(P(new THREE.CylinderGeometry(0.064 * H, 0.058 * H, 0.016 * H, 10), 0xc08a2a, { y: H - 0.075 * H, z: hz }));
    parts.push(box(0.012 * H, 0.060 * H, 0.012 * H, 0x3a3c44, { x: -0.040 * H, y: H - 0.105 * H, z: 0.030 * H + hz }));
  }
  if (has('chefhat')) {
    parts.push(P(new THREE.CylinderGeometry(0.058 * H, 0.052 * H, 0.058 * H, 10), 0xe8e4da, { y: H - 0.055 * H, z: hz }));
    parts.push(P(new THREE.SphereGeometry(0.044 * H, 8, 6), 0xf0ece2, { y: H - 0.035 * H, z: hz, sy: 0.8 }));
  }
  if (has('hat')) {
    parts.push(P(new THREE.CylinderGeometry(0.060 * H, 0.062 * H, 0.052 * H, 10), 0x4a4f58, { y: H - 0.026 * H, z: hz }));
    parts.push(P(new THREE.CylinderGeometry(0.096 * H, 0.096 * H, 0.010 * H, 12), 0x3a3f48, { y: H - 0.049 * H, z: 0.020 * H + hz }));
  }
  if (has('cap')) {
    parts.push(P(new THREE.SphereGeometry(0.058 * H, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.55), 0x2b3242, { y: H - 0.058 * H, z: hz }));
    parts.push(box(0.090 * H, 0.010 * H, 0.070 * H, 0x1f2530, { y: H - 0.070 * H, z: 0.062 * H + hz, rx: 0.14 }));
  }
  if (has('reflective') || spec.reflective) {
    parts.push(box(0.150 * H, 0.026 * H, 0.140 * H, 0xd8e4ee, { y: 0.700 * H }));
    parts.push(box(0.150 * H, 0.026 * H, 0.140 * H, 0xd8e4ee, { y: 0.630 * H }));
  }
  if (has('towel')) {
    parts.push(box(0.060 * H, 0.130 * H, 0.020 * H, 0xe4e0d6, { x: 0.100 * H, y: 0.560 * H, z: 0.070 * H, rz: 0.20 }));
  }
  if (has('pole')) {
    /* 棒棒军的扁担：横在双肩后方（不是脖子上），两头各挂一只竹筐 */
    parts.push(P(new THREE.CylinderGeometry(0.011 * H, 0.011 * H, 0.900 * H, 6), 0x8a6a3c, { y: 0.792 * H, z: -0.090 * H, rz: Math.PI / 2 }));
    parts.push(rbox(0.190 * H, 0.150 * H, 0.170 * H, 0.014 * H, 1, 0x9a7a46, { x: -0.400 * H, y: 0.696 * H, z: -0.090 * H }));
    parts.push(rbox(0.190 * H, 0.150 * H, 0.170 * H, 0.014 * H, 1, 0x9a7a46, { x: 0.400 * H, y: 0.696 * H, z: -0.090 * H }));
    /* 吊绳：筐挂回扁担上 */
    parts.push(box(0.010 * H, 0.070 * H, 0.010 * H, 0x6b5f34, { x: -0.400 * H, y: 0.762 * H, z: -0.090 * H }));
    parts.push(box(0.010 * H, 0.070 * H, 0.010 * H, 0x6b5f34, { x: 0.400 * H, y: 0.762 * H, z: -0.090 * H }));
  }
  return parts;
}

/* ------------------------------------------------------------
   四肢：原点在关节，几何向下延伸
   ------------------------------------------------------------ */

/**
 * 手臂（局部坐标：原点 = 肩关节）
 * @param side -1 左 / +1 右
 */
function armParts(spec, m, side, lod) {
  const H = m.H;
  const B = m.B;
  const parts = [];
  const skin = spec.skin;
  const sleeve = spec.sleeveless ? skin : spec.top;
  /* 远景不画手持物：手里提的东西在 30 米外看不见，只会多占三角面 */
  const acc = lod ? [] : spec.accessories;

  /* 手臂微微外撇：腋下留缝，肩线才不会糊成一块板 */
  const slant = (d) => side * 0.030 * d;

  /* 三角肌：肩峰处的隆起，向外下方斜落 —— 肩线是斜的，不是横的。
     顶面比颈根（0.794H）低约 0.016H，剪影上才有「斜肩」。 */
  parts.push(P(jointBall(0.024 * H * m.shoulderScale, 0.030 * H * m.shoulderScale, 0.034 * H * B.chest, 6), sleeve, {
    y: -0.016 * H, rz: side * 0.16,
  }));

  /* 上臂：近肩粗（三角肌 / 肱二头），到肘收窄 */
  parts.push(P(loftProfile([
    { y: -0.022 * H, hw: 0.025 * H * B.limb, hd: 0.025 * H * B.limb, cx: slant(0.022 * H) },
    { y: -0.068 * H, hw: 0.025 * H * B.limb, hd: 0.025 * H * B.limb, cx: slant(0.068 * H) },
    { y: -0.118 * H, hw: 0.023 * H * B.limb, hd: 0.023 * H * B.limb, cx: slant(0.118 * H) },
    { y: -0.152 * H, hw: 0.022 * H * B.limb, hd: 0.022 * H * B.limb, cx: slant(0.152 * H) },
  ], 8), sleeve));

  /* 肘：球关节，摆臂时不露缝 */
  parts.push(P(jointBall(0.022 * H * B.limb, 0.022 * H * B.limb, 0.022 * H * B.limb, 6), sleeve, {
    y: -0.163 * H, cx: slant(0.163 * H),
  }));

  /* 小臂：比上臂细，肘下有一点小臂肚子，到腕再收一次 */
  parts.push(P(loftProfile([
    { y: -0.172 * H, hw: 0.022 * H * B.limb, hd: 0.022 * H * B.limb, cx: slant(0.172 * H) },
    { y: -0.208 * H, hw: 0.024 * H * B.limb, hd: 0.025 * H * B.limb, cx: slant(0.208 * H) },
    { y: -0.252 * H, hw: 0.021 * H * B.limb, hd: 0.022 * H * B.limb, cx: slant(0.252 * H) },
    { y: -0.290 * H, hw: 0.017 * H * B.limb, hd: 0.018 * H * B.limb, cx: slant(0.290 * H) },
  ], 8), sleeve));

  /* 腕 */
  parts.push(P(jointBall(0.016 * H, 0.016 * H, 0.016 * H, 5), skin, {
    y: -0.300 * H, cx: slant(0.300 * H),
  }));

  /* 手：掌 + 指的暗示 + 拇指（不是方块） */
  parts.push(P(loftProfile([
    { y: -0.306 * H, hw: 0.018 * H, hd: 0.013 * H, cx: slant(0.306 * H) },
    { y: -0.330 * H, hw: 0.021 * H, hd: 0.014 * H, cx: slant(0.330 * H) },
    { y: -0.352 * H, hw: 0.020 * H, hd: 0.013 * H, cx: slant(0.352 * H) },
    { y: -0.382 * H, hw: 0.014 * H, hd: 0.008 * H, cx: slant(0.382 * H) },
    { y: -0.394 * H, hw: 0.008 * H, hd: 0.005 * H, cx: slant(0.394 * H) },
  ], 6), skin));
  /* 拇指 */
  parts.push(box(0.012 * H, 0.030 * H, 0.014 * H, skin, {
    x: side * -0.020 * H + slant(0.330 * H), y: -0.330 * H, z: 0.004 * H, rz: side * 0.55,
  }));

  /* 抽烟 */
  if (spec.smoke && side > 0) {
    parts.push(P(new THREE.CylinderGeometry(0.006 * H, 0.006 * H, 0.062 * H, 5), 0xf2ede0, { y: -0.340 * H, z: 0.062 * H, rx: 0.80 }));
    parts.push(box(0.016 * H, 0.016 * H, 0.016 * H, 0xff7a2e, { y: -0.322 * H, z: 0.086 * H }));
  }

  /* 右手持物 */
  if (side > 0) {
    for (const p of handAccessories(spec, m, acc)) parts.push(p);
  }
  return parts;
}

/**
 * 手里拿的东西（伞、筐、扫帚、保温杯、手机、编织袋、拐杖）。
 * 手臂局部坐标原点在肩，手心在 y ≈ -0.31H，所有手持物都从手心往下长。
 */
function handAccessories(spec, m, acc) {
  const H = m.H;
  const parts = [];
  const has = (k) => acc.includes(k);
  const HAND = -0.342 * H;

  if (has('umbrella')) {
    /* 收拢的伞：手握着伞柄，伞尖朝下靠在腿边 */
    parts.push(P(new THREE.CylinderGeometry(0.007 * H, 0.007 * H, 0.300 * H, 5), 0x2a2d36, { y: HAND - 0.150 * H, z: 0.026 * H, rz: -0.10 }));
    parts.push(P(new THREE.CylinderGeometry(0.026 * H, 0.010 * H, 0.130 * H, 7), 0x8a2a3c, { y: HAND - 0.355 * H, z: 0.026 * H, rz: -0.10 }));
    parts.push(box(0.028 * H, 0.026 * H, 0.028 * H, 0x1b1d22, { y: HAND + 0.006 * H, z: 0.026 * H }));
  }
  if (has('basket')) {
    parts.push(rbox(0.220 * H, 0.180 * H, 0.180 * H, 0.016 * H, 1, 0x9a7a46, { y: HAND - 0.110 * H, z: 0.020 * H }));
    parts.push(P(new THREE.TorusGeometry(0.070 * H, 0.010 * H, 4, 10, Math.PI), 0x7a5f34, { y: HAND - 0.020 * H, z: 0.020 * H, rx: Math.PI / 2 }));
  }
  if (has('bag')) {
    parts.push(P(new THREE.SphereGeometry(0.070 * H, 8, 6), 0x9a8f7c, { y: HAND - 0.100 * H, z: 0.020 * H, sy: 1.15 }));
    parts.push(P(new THREE.TorusGeometry(0.045 * H, 0.008 * H, 4, 10, Math.PI), 0x7a6f5c, { y: HAND - 0.020 * H, z: 0.020 * H, rx: Math.PI / 2 }));
  }
  if (has('broom')) {
    /* 扫帚：手握上端，扫帚毛拖在地面 */
    parts.push(P(new THREE.CylinderGeometry(0.008 * H, 0.008 * H, 0.430 * H, 5), 0x8a6a3c, { y: HAND - 0.215 * H, z: 0.026 * H, rz: -0.08 }));
    parts.push(rbox(0.150 * H, 0.070 * H, 0.070 * H, 0.010 * H, 1, 0x6b5f4e, { y: HAND - 0.440 * H, z: 0.040 * H }));
  }
  if (has('thermos')) {
    parts.push(P(new THREE.CylinderGeometry(0.032 * H, 0.032 * H, 0.150 * H, 8), 0x2f6f7a, { y: HAND - 0.075 * H, z: 0.022 * H }));
    parts.push(P(new THREE.CylinderGeometry(0.034 * H, 0.034 * H, 0.024 * H, 8), 0x1b1d22, { y: HAND + 0.012 * H, z: 0.022 * H }));
  }
  if (has('phone')) {
    parts.push(box(0.046 * H, 0.086 * H, 0.012 * H, 0x15161c, { y: HAND - 0.020 * H, z: 0.030 * H, rx: -0.22 }));
    parts.push(box(0.038 * H, 0.070 * H, 0.004 * H, 0x3a4a5a, { y: HAND - 0.020 * H, z: 0.038 * H, rx: -0.22 }));
  }
  if (has('cane')) {
    /* 拐杖：手握顶端，杖尖落在脚边 */
    parts.push(P(new THREE.CylinderGeometry(0.009 * H, 0.009 * H, 0.460 * H, 5), 0x3a2b1c, { y: HAND - 0.230 * H, z: 0.030 * H, rz: -0.05 }));
    parts.push(box(0.046 * H, 0.024 * H, 0.024 * H, 0x3a2b1c, { y: HAND - 0.005 * H, z: 0.030 * H }));
  }
  if (has('handbag')) {
    parts.push(rbox(0.130 * H, 0.170 * H, 0.060 * H, 0.012 * H, 1, 0x6b5f4e, { y: HAND - 0.110 * H, z: 0.020 * H }));
    parts.push(P(new THREE.TorusGeometry(0.048 * H, 0.008 * H, 4, 10, Math.PI), 0x4a4034, { y: HAND - 0.020 * H, z: 0.020 * H, rx: Math.PI / 2 }));
  }
  return parts;
}

/**
 * 腿（局部坐标：原点 = 髋关节）
 * @param side -1 左 / +1 右
 */
function legParts(spec, m, side) {
  const H = m.H;
  const B = m.B;
  const parts = [];
  const bottom = spec.bottom;
  const shoe = spec.shoe;

  /* 髋球：比大腿略窄，否则它会顶开包围盒、把两腿挤回并拢 */
  parts.push(P(jointBall(0.040 * H * B.limb, 0.040 * H * B.limb, 0.042 * H * B.limb, 6), bottom, { y: -0.016 * H }));

  /* 大腿：股四头肌，近髋粗，到膝收窄。
     膝落在绝对高度 0.522H - 0.255H = 0.267H（人体比例：膝约在身高的 26.7%），
     太高会让小腿显长、腿比失衡。 */
  parts.push(P(loftProfile([
    { y: -0.020 * H, hw: 0.040 * H * B.limb, hd: 0.041 * H * B.limb },
    { y: -0.080 * H, hw: 0.041 * H * B.limb, hd: 0.042 * H * B.limb },
    { y: -0.150 * H, hw: 0.038 * H * B.limb, hd: 0.040 * H * B.limb },
    { y: -0.222 * H, hw: 0.034 * H * B.limb, hd: 0.036 * H * B.limb },
    { y: -0.246 * H, hw: 0.031 * H * B.limb, hd: 0.032 * H * B.limb },
  ], 8), bottom));

  /* 膝：球关节 + 略微前凸的膝盖轮廓 */
  parts.push(P(jointBall(0.032 * H * B.limb, 0.032 * H * B.limb, 0.031 * H * B.limb, 6), bottom, {
    y: -0.255 * H, z: 0.006 * H,
  }));

  /* 小腿：膝下鼓一下（腓肠肌），到踝收细；截面偏方，胫骨前缘有棱 */
  parts.push(P(loftProfile([
    { y: -0.265 * H, hw: 0.034 * H * B.limb, hd: 0.036 * H * B.limb, exp: 2.5 },
    { y: -0.310 * H, hw: 0.037 * H * B.limb, hd: 0.040 * H * B.limb, exp: 2.4 },
    { y: -0.352 * H, hw: 0.033 * H * B.limb, hd: 0.035 * H * B.limb, exp: 2.5 },
    { y: -0.402 * H, hw: 0.026 * H * B.limb, hd: 0.029 * H * B.limb, exp: 2.4 },
    { y: -0.450 * H, hw: 0.020 * H * B.limb, hd: 0.022 * H * B.limb, exp: 2.2 },
  ], 8), bottom));

  /* 踝 */
  parts.push(P(jointBall(0.019 * H, 0.019 * H, 0.019 * H, 5), bottom, { y: -0.477 * H }));

  /* 鞋：脚跟 / 脚掌 / 脚趾的方向，不是斜切方筒 */
  const foot = [
    { z: -0.040, hw: 0.014, yb: -0.522, yt: -0.500 },
    { z: -0.015, hw: 0.019, yb: -0.522, yt: -0.486 },
    { z: 0.018, hw: 0.021, yb: -0.522, yt: -0.482 },
    { z: 0.050, hw: 0.021, yb: -0.521, yt: -0.489 },
    { z: 0.076, hw: 0.018, yb: -0.519, yt: -0.497 },
    { z: 0.095, hw: 0.011, yb: -0.515, yt: -0.504 },
  ];
  parts.push(P(paramSurface(foot.length, 6, (u, v) => {
    const t = u * (foot.length - 1);
    const i = Math.min(foot.length - 2, Math.floor(t));
    const f = t - i;
    const a = foot[i], b = foot[i + 1];
    const hw = a.hw + (b.hw - a.hw) * f;
    const yb = a.yb + (b.yb - a.yb) * f;
    const yt = a.yt + (b.yt - a.yt) * f;
    const z = a.z + (b.z - a.z) * f;
    const cy = (yb + yt) / 2;
    const hh = (yt - yb) / 2;
    const ang = v * Math.PI * 2;
    const c = Math.cos(ang), s = Math.sin(ang);
    const k = 2 / 3.2;
    return [
      hw * Math.sign(c) * Math.pow(Math.abs(c), k) * H,
      (cy + hh * Math.sign(s) * Math.pow(Math.abs(s), k)) * H,
      z * H,
    ];
  }, { capStart: true, capEnd: true }), shoe));

  /* 鞋底 */
  parts.push(box(0.038 * H, 0.010 * H, 0.120 * H, shade(shoe, 0.55), { y: -0.518 * H, z: 0.024 * H }));

  return parts;
}

/* ------------------------------------------------------------
   右手挂点（守卫 / 警员用）：默认不可见
   ------------------------------------------------------------ */

function gunParts(m) {
  const H = m.H;
  /* 挂点固定在手臂局部 -0.300H（js/npc.js 里写死），而掌心在 -0.342H，
     所以枪身整体沿手臂轴往后挪，握把正好落在掌心。 */
  return [
    box(0.040 * H, 0.050 * H, 0.190 * H, 0x2a303a, { y: 0.016 * H, z: 0.125 * H }),
    box(0.034 * H, 0.088 * H, 0.042 * H, 0x16181e, { y: -0.056 * H, z: 0.045 * H, rx: 0.20 }),
  ];
}

/* ------------------------------------------------------------
   组装
   ------------------------------------------------------------ */

/** 生成零件表（不合并）：{ body, armL, armR, legL, legR, gun } */
function composeParts(spec, lod) {
  const m = metrics(spec);
  return {
    m,
    body: bodyParts(spec, m, lod),
    armL: armParts(spec, m, -1, lod),
    armR: armParts(spec, m, 1, lod),
    legL: legParts(spec, m, -1),
    legR: legParts(spec, m, 1),
    gun: gunParts(m),
  };
}

/**
 * 人物解剖地标（绝对高度，米）。
 *
 * 供诊断工具按**声明的解剖位置**量比例，而不是从放样截面里反推 ——
 * 放样截面是离散的，「找最窄行」量到的是截面摆放的伪影，不是解剖位置。
 * 返回值与 buildPed 实际用的几何一一对应。
 */
export function pedLandmarks(spec) {
  const s = typeof spec === 'string' ? findPed(spec) : spec;
  if (!s) return null;
  const m = composeParts(s, 0).m;
  const H = m.H;
  return {
    height: H,
    crown: m.eyeY + (1 - m.eyeY),      // 颅顶 = 1.0H
    eye: m.eyeY,
    chin: m.chinY,
    shoulder: m.shoulderY,
    hip: m.hipY,
    knee: m.kneeY,
    ankle: m.ankleY,
    shoulderX: m.shoulderX,
    hipX: m.hipX,
    thigh: m.hipY - m.kneeY,
    calf: m.kneeY - m.ankleY,
    legRatio: (m.hipY - m.kneeY) / (m.kneeY - m.ankleY),
  };
}

/**
 * 造一个人物模型。
 * @param {object} spec 人物规格（也接受 id 字符串）
 * @param {object} opts { lod }：lod = 1 为远景简化（去掉配饰细节）
 * @returns {THREE.Group}
 */
export function buildPed(spec, opts = {}) {
  const s = typeof spec === 'string' ? findPed(spec) : spec;
  if (!s) return null;
  const lod = opts.lod ?? 0;
  const parts = composeParts(s, lod);
  const m = parts.m;

  const group = new THREE.Group();
  const body = new THREE.Mesh(mergeColored(parts.body), pedMat);
  body.castShadow = true;
  body.receiveShadow = false;
  /* 部件名给诊断工具用（量部件间隙 / 肩宽 / 分腿）；
     动画驱动仍走 userData，两套并存不冲突。 */
  body.name = 'body';

  const armL = new THREE.Mesh(mergeColored(parts.armL), pedMat);
  armL.position.set(-m.shoulderX, m.shoulderY, 0);
  armL.castShadow = true;
  armL.name = 'armL';

  const armR = new THREE.Mesh(mergeColored(parts.armR), pedMat);
  armR.position.set(m.shoulderX, m.shoulderY, 0);
  armR.castShadow = true;
  armR.name = 'armR';

  const legL = new THREE.Mesh(mergeColored(parts.legL), pedMat);
  legL.position.set(-m.hipX, m.hipY, 0);
  legL.castShadow = true;
  legL.name = 'legL';

  const legR = new THREE.Mesh(mergeColored(parts.legR), pedMat);
  legR.position.set(m.hipX, m.hipY, 0);
  legR.castShadow = true;
  legR.name = 'legR';

  /* 右手挂点：抬臂瞄准时枪口朝前 */
  const guardGun = new THREE.Mesh(mergeColored(parts.gun), pedMat);
  guardGun.position.set(0, -0.300 * m.H, 0.030 * m.H);
  guardGun.rotation.x = Math.PI / 2;
  guardGun.visible = false;
  armR.add(guardGun);

  group.add(body, armL, armR, legL, legR);

  group.userData.body = body;
  group.userData.arms = [armL, armR];
  group.userData.armL = armL;
  group.userData.armR = armR;
  group.userData.legs = [legL, legR];
  group.userData.legL = legL;
  group.userData.legR = legR;
  group.userData.guardGun = guardGun;
  group.userData.shirt = s.top;
  group.userData.outfit = s.archetype;
  group.userData.smoke = !!s.smoke;
  group.userData.spec = s;
  return group;
}

/** 三角面数（body + 四肢 + 挂点） */
function countTriangles(geo) {
  return geo.index ? geo.index.count / 3 : geo.attributes.position.count / 3;
}

const triCache = new Map();

/** 缓存键：只取决定几何的字段，避免手写规格表和内置规格表撞 key */
function triKey(s, lod) {
  return `${lod}|${s.heightM}|${s.buildKey ?? s.build}|${s.age}|${s.hairStyle}`
    + `|${s.skin}|${s.hair}|${s.top}|${s.bottom}|${s.shoe}`
    + `|${(s.accessories || []).join(',')}|${s.sleeveless}|${s.reflective}|${s.smoke}`;
}

/**
 * 统计一个型号的三角面数（不建网格，只算零件）。
 * @param {object} spec 人物规格或 id
 * @param {object} opts { lod }
 * @returns {number}
 */
export function pedTriangles(spec, opts = {}) {
  const s = typeof spec === 'string' ? findPed(spec) : spec;
  if (!s) return 0;
  const lod = opts.lod ?? 0;
  const key = triKey(s, lod);
  const cached = triCache.get(key);
  if (cached !== undefined) return cached;
  const parts = composeParts(s, lod);
  let tris = 0;
  for (const key2 of ['body', 'armL', 'armR', 'legL', 'legR', 'gun']) {
    for (const p of parts[key2]) {
      if (!p || !p.geo) continue;
      tris += countTriangles(p.geo);
      p.geo.dispose();
    }
  }
  triCache.set(key, tris);
  return tris;
}

export { countTriangles };
