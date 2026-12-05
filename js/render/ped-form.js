/* ============================================================
   ped-form.js — 人体形体原语（玩家与 NPC 共用）
   ------------------------------------------------------------
   人形「像不像人」不是靠贴图，是靠形。这几件事决定形体对不对：

     1. 肩线要斜：颈根窄、肩峰宽、腋下再收，肩峰比颈根低
     2. 头要有颅骨结构：后脑饱满、颧骨最宽、下颌收窄的倒卵形，
        眼睛是陷进眼窝里的球，不是贴片
     3. 四肢要收放：上臂近肩粗、到肘收窄；小腿有腓肠肌；
        关节处有球形过渡，摆动时不露缝

   所以这里给出四个可复用的程序化原语（不依赖任何外部模型）：

     loftProfile()  纵向放样，截面可平移、可切超椭圆 —— 躯干与四肢
     buildHead()    卵形颅骨 + 面部特征位移（眼窝 / 眉弓 / 鼻梁 / 唇 / 下巴）
     buildHairCap() 贴合颅形的发壳，发际线随角度变化
     jointBall()    关节过渡球

   比例基准来自 tools/ped_portrait.mjs 的人体解剖参考表：
   肩峰 0.775H、眼线 0.939H、下巴 0.868H、颅顶 1.0H、膝 0.28H、踝 0.045H。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';

/* ------------------------------------------------------------
   小工具
   ------------------------------------------------------------ */

const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);

function smoothstep(a, b, x) {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/** 高斯核：用来在曲面上压出眼窝、眉弓这类柔和起伏 */
function gauss(d, s) {
  const q = d / (s || 1e-6);
  return Math.exp(-0.5 * q * q);
}

/* ------------------------------------------------------------
   通用几何装配
   ------------------------------------------------------------ */

/**
 * 把顶点/索引装成 BufferGeometry，并统一绕向。
 * 判据：法线应背离形体内心（computeVertexNormals 之后整体判一次）。
 */
function buildGeometry(pos, idx) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();

  /* 内心取包围盒中心，作为「朝外」的参考方向 */
  const p = geo.attributes.position;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < p.count; i++) { cx += p.getX(i); cy += p.getY(i); cz += p.getZ(i); }
  cx /= p.count; cy /= p.count; cz /= p.count;

  const n = geo.attributes.normal;
  let dot = 0;
  for (let i = 0; i < n.count; i++) {
    dot += n.getX(i) * (p.getX(i) - cx)
      + n.getY(i) * (p.getY(i) - cy)
      + n.getZ(i) * (p.getZ(i) - cz);
  }
  if (dot < 0) {
    /* 绕向反了：把每个三角形的前两个顶点对调 */
    const ix = geo.index.array;
    for (let i = 0; i < ix.length; i += 3) {
      const t = ix[i]; ix[i] = ix[i + 1]; ix[i + 1] = t;
    }
    geo.index.needsUpdate = true;
    geo.computeVertexNormals();
  }
  geo.computeBoundingSphere();
  return geo;
}

/* ------------------------------------------------------------
   1. 纵向放样
   ------------------------------------------------------------ */

/**
 * 沿 Y 轴放样一串截面。
 * 截面可以是椭圆（exp = 2）或圆角矩形（exp 越大越方），
 * 还能整体平移（cx / cz）—— 用它做「胸腔前凸、臀部后凸」这种前后不对称。
 *
 * @param {Array<{y:number, hw:number, hd:number, cx?:number, cz?:number, exp?:number}>} sections 自下而上
 * @param {number} sides 环向分段
 * @param {{capBottom?:boolean, capTop?:boolean}} opts
 * @returns {THREE.BufferGeometry}
 */
export function loftProfile(sections, sides = 10, opts = {}) {
  const { capBottom = true, capTop = true } = opts;
  const n = sections.length;
  const pos = [];
  const idx = [];

  for (const sec of sections) {
    const cx = sec.cx ?? 0;
    const cz = sec.cz ?? 0;
    const k = 2 / (sec.exp ?? 2);
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      const c = Math.cos(a);
      const s = Math.sin(a);
      pos.push(
        cx + sec.hw * Math.sign(c) * Math.pow(Math.abs(c), k),
        sec.y,
        cz + sec.hd * Math.sign(s) * Math.pow(Math.abs(s), k),
      );
    }
  }

  for (let r = 0; r < n - 1; r++) {
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      const a = r * sides + i;
      const b = r * sides + j;
      const c = (r + 1) * sides + i;
      const d = (r + 1) * sides + j;
      idx.push(a, c, b, b, c, d);
    }
  }

  if (capBottom) {
    const sec = sections[0];
    const c0 = pos.length / 3;
    pos.push(sec.cx ?? 0, sec.y, sec.cz ?? 0);
    for (let i = 0; i < sides; i++) idx.push(c0, (i + 1) % sides, i);
  }
  if (capTop) {
    const sec = sections[n - 1];
    const c0 = pos.length / 3;
    pos.push(sec.cx ?? 0, sec.y, sec.cz ?? 0);
    const base = (n - 1) * sides;
    for (let i = 0; i < sides; i++) idx.push(c0, base + i, base + (i + 1) % sides);
  }

  return buildGeometry(pos, idx);
}

/* ------------------------------------------------------------
   2. 参数曲面
   ------------------------------------------------------------ */

/**
 * 通用参数曲面：rings 圈 × segs 段，fn(u, v) 给出该点的坐标。
 * u 沿「纵向」，v 绕一圈（v = 0 与 v = 1 是同一根线）。
 *
 * @param {number} rings
 * @param {number} segs
 * @param {(u:number, v:number) => number[]} fn
 * @param {{capStart?:boolean, capEnd?:boolean}} opts
 */
export function paramSurface(rings, segs, fn, opts = {}) {
  const { capStart = false, capEnd = false } = opts;
  const pos = [];
  const idx = [];
  for (let r = 0; r < rings; r++) {
    const u = rings === 1 ? 0 : r / (rings - 1);
    for (let i = 0; i < segs; i++) {
      const p = fn(u, i / segs);
      pos.push(p[0], p[1], p[2]);
    }
  }
  for (let r = 0; r < rings - 1; r++) {
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      const a = r * segs + i;
      const b = r * segs + j;
      const c = (r + 1) * segs + i;
      const d = (r + 1) * segs + j;
      idx.push(a, c, b, b, c, d);
    }
  }
  /* 端盖用该端环的中心点扇形封口 */
  const capAt = (ring, flip) => {
    const c0 = pos.length / 3;
    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < segs; i++) {
      sx += pos[(ring * segs + i) * 3];
      sy += pos[(ring * segs + i) * 3 + 1];
      sz += pos[(ring * segs + i) * 3 + 2];
    }
    pos.push(sx / segs, sy / segs, sz / segs);
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      if (flip) idx.push(c0, ring * segs + i, ring * segs + j);
      else idx.push(c0, ring * segs + j, ring * segs + i);
    }
  };
  if (capStart) capAt(0, true);
  if (capEnd) capAt(rings - 1, false);

  return buildGeometry(pos, idx);
}

/* ------------------------------------------------------------
   3. 头骨
   ------------------------------------------------------------ */

/**
 * 颅骨轮廓（归一，v = 0 下巴 → v = 1 颅顶）。
 * rx 半宽 / rzF 前半深 / rzB 后半深 / cz 前后偏移。
 * 关键：最宽处（颧骨）在 v≈0.55，颅顶明显收进去 —— 头顶是圆的，
 * 不是一块水平盖子（那正是「方盒头」的成因）。
 */
export const SKULL_PROFILE = [
  { v: 0.00, rx: 0.0130, rzF: 0.0165, rzB: 0.0200, cz: 0.0050 },
  { v: 0.08, rx: 0.0255, rzF: 0.0300, rzB: 0.0255, cz: 0.0035 },
  { v: 0.20, rx: 0.0340, rzF: 0.0375, rzB: 0.0315, cz: 0.0015 },
  { v: 0.32, rx: 0.0390, rzF: 0.0420, rzB: 0.0355, cz: 0.0000 },
  { v: 0.45, rx: 0.0420, rzF: 0.0455, rzB: 0.0395, cz: 0.0000 },
  { v: 0.55, rx: 0.0420, rzF: 0.0465, rzB: 0.0420, cz: 0.0000 },
  { v: 0.66, rx: 0.0375, rzF: 0.0450, rzB: 0.0435, cz: 0.0005 },
  { v: 0.76, rx: 0.0295, rzF: 0.0390, rzB: 0.0405, cz: 0.0020 },
  { v: 0.86, rx: 0.0280, rzF: 0.0350, rzB: 0.0360, cz: 0.0035 },
  { v: 0.94, rx: 0.0195, rzF: 0.0255, rzB: 0.0260, cz: 0.0040 },
  { v: 1.00, rx: 0.0110, rzF: 0.0145, rzB: 0.0150, cz: 0.0040 },
];

/**
 * 面部特征参数（归一到身高 H）。
 * 全部是「沿表面法线的位移量」，因此五官是长在颅骨上的，不是贴片。
 */
export const FACE = {
  eyeX: 0.0190,       // 眼间距的一半
  eyeY: 0.9390,       // 眼线高度
  mouthY: 0.8760,     // 唇线高度
  chinY: 0.8450,      // 下巴底
  socketDepth: 0.0060, // 眼窝凹陷深度
  socketSX: 0.0125, socketSY: 0.0090,
  browH: 0.0030, browDY: 0.0105, browSX: 0.0155, browSY: 0.0062,
  noseH: 0.0128, noseTopDY: 0.0125, noseTipDY: 0.0360,
  noseSX: 0.0072, noseTipSX: 0.0108,
  wingH: 0.0030, wingX: 0.0112, wingDY: 0.0345, wingSX: 0.0060, wingSY: 0.0070,
  lipH: 0.0036, lipSX: 0.0165, lipSY: 0.0085,
  philtrumH: 0.0013, philtrumDY: 0.0105, philtrumSX: 0.0034, philtrumSY: 0.0058,
  sulcusH: 0.0017, sulcusDY: 0.0168, sulcusSX: 0.0092, sulcusSY: 0.0055,
  chinH: 0.0052, chinDY: 0.0100, chinSX: 0.0135, chinSY: 0.0098,
  cheekH: 0.0021, cheekX: 0.0270, cheekDY: 0.0115, cheekSX: 0.0110, cheekSY: 0.0110,
};

/** 轮廓表插值：v → {rx, rzF, rzB, cz} */
function profileAt(profile, v) {
  const n = profile.length;
  if (v <= profile[0].v) return profile[0];
  if (v >= profile[n - 1].v) return profile[n - 1];
  let i = 0;
  while (i < n - 2 && profile[i + 1].v < v) i++;
  const a = profile[i], b = profile[i + 1];
  const t = (v - a.v) / (b.v - a.v);
  return {
    rx: a.rx + (b.rx - a.rx) * t,
    rzF: a.rzF + (b.rzF - a.rzF) * t,
    rzB: a.rzB + (b.rzB - a.rzB) * t,
    cz: a.cz + (b.cz - a.cz) * t,
  };
}

/**
 * 颅骨基础面（未加五官位移）。
 * 前后用不同的深度（rzF / rzB），后脑因此比前脸饱满。
 * 轮廓表里的 rx / rzF / rzB / cz 是「身高比例」，这里乘 H 变成米。
 */
export function skullPoint(profile, chinY, crownY, theta, v, H = 1) {
  const p = profileAt(profile, v);
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const rz = p.rzB + (p.rzF - p.rzB) * ((1 + c) / 2);
  return {
    x: p.rx * H * s,
    y: chinY + v * (crownY - chinY),
    z: (p.cz + rz * c) * H,
  };
}

/** 基础面的法线（有限差分） */
function skullNormal(profile, chinY, crownY, theta, v, H = 1) {
  const e = 0.012;
  const a = skullPoint(profile, chinY, crownY, theta + e, v, H);
  const b = skullPoint(profile, chinY, crownY, theta - e, v, H);
  const c = skullPoint(profile, chinY, crownY, theta, Math.min(1, v + e), H);
  const d = skullPoint(profile, chinY, crownY, theta, Math.max(0, v - e), H);
  const tx = a.x - b.x, ty = a.y - b.y, tz = a.z - b.z;
  const vx = c.x - d.x, vy = c.y - d.y, vz = c.z - d.z;
  let nx = ty * vz - tz * vy;
  let ny = tz * vx - tx * vz;
  let nz = tx * vy - ty * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len; ny /= len; nz /= len;
  /* 正面（theta = 0）法线应指向 +Z */
  if (nz < 0 && Math.abs(Math.sin(theta)) < 0.2) { nx = -nx; ny = -ny; nz = -nz; }
  return { x: nx, y: ny, z: nz };
}

/**
 * 面部特征位移：在颅骨面上压出眼窝、抬起眉弓、挤出鼻梁与唇、推出下巴。
 * 权重按「正面程度」衰减，后脑不会被鼻子顶歪。
 */
function faceOffset(x, y, front, f) {
  const ax = Math.abs(x);
  let d = 0;
  /* 眼窝：两颗对称的凹坑 */
  d -= f.socketDepth * gauss(ax - f.eyeX, f.socketSX) * gauss(y - f.eyeY, f.socketSY);
  /* 眉弓：眼窝上缘抬起 */
  d += f.browH * gauss(ax - f.eyeX, f.browSX) * gauss(y - (f.eyeY + f.browDY), f.browSY);
  /* 鼻梁 → 鼻头：一路加宽的凸脊，到鼻尖后迅速收掉 */
  const t = smoothstep(f.eyeY + f.noseTopDY, f.eyeY - f.noseTipDY, y);
  const cut = 1 - smoothstep(f.eyeY - f.noseTipDY + 0.002, f.eyeY - f.noseTipDY - 0.014, y);
  const nw = f.noseSX + (f.noseTipSX - f.noseSX) * t;
  d += f.noseH * t * cut * gauss(x, nw);
  /* 鼻翼 */
  d += f.wingH * gauss(ax - f.wingX, f.wingSX) * gauss(y - (f.eyeY - f.wingDY), f.wingSY);
  /* 唇 */
  d += f.lipH * gauss(x, f.lipSX) * gauss(y - f.mouthY, f.lipSY);
  /* 人中沟 / 颏唇沟 */
  d -= f.philtrumH * gauss(x, f.philtrumSX) * gauss(y - (f.mouthY + f.philtrumDY), f.philtrumSY);
  d -= f.sulcusH * gauss(x, f.sulcusSX) * gauss(y - (f.mouthY - f.sulcusDY), f.sulcusSY);
  /* 下巴 */
  d += f.chinH * gauss(x, f.chinSX) * gauss(y - (f.chinY + f.chinDY), f.chinSY);
  /* 颧骨 */
  d += f.cheekH * gauss(ax - f.cheekX, f.cheekSX) * gauss(y - (f.eyeY - f.cheekDY), f.cheekSY);
  return d * front;
}

/**
 * 造一颗头。
 *
 * @param {object} o
 *   chinY / crownY  下巴底 / 颅顶（米）
 *   H               身高（米），五官位移按它归一
 *   profile         颅骨轮廓（默认 SKULL_PROFILE）
 *   segs / rings    精度
 * @returns {{geo: THREE.BufferGeometry, sample: (x:number, y:number) => object}}
 */
export function buildHead(o) {
  const {
    chinY, crownY, H = 1.78,
    profile = SKULL_PROFILE,
    segs = 18, rings = 13,
    withFace = true,
  } = o;

  /* 五官参数按身高归一 */
  const f = {};
  for (const [k, v] of Object.entries(FACE)) f[k] = v * H;

  const samples = [];
  const geo = paramSurface(rings, segs, (u, vv) => {
    const theta = vv * Math.PI * 2;
    const p = skullPoint(profile, chinY, crownY, theta, u, H);
    const n = skullNormal(profile, chinY, crownY, theta, u, H);
    let off = 0;
    if (withFace) {
      /* 只在脸的前半面加权，后脑不受五官影响 */
      const front = smoothstep(0.25, 0.80, Math.cos(theta));
      off = faceOffset(p.x, p.y, front, f);
    }
    const x = p.x + n.x * off;
    const y = p.y + n.y * off;
    const z = p.z + n.z * off;
    samples.push({ x, y, z, nx: n.x, ny: n.y, nz: n.z });
    return [x, y, z];
  }, { capStart: true, capEnd: true });

  /**
   * 取脸面上离 (x, y) 最近的一点（含法线）。
   * 五官零件靠它精确贴回颅面，而不是靠手填坐标。
   */
  const sample = (x, y) => {
    let best = null;
    let bestD = Infinity;
    for (const s of samples) {
      if (s.z <= 0) continue;
      const d = (s.x - x) * (s.x - x) + (s.y - y) * (s.y - y);
      if (d < bestD) { bestD = d; best = s; }
    }
    return best;
  };

  return { geo, sample, samples };
}

/* ------------------------------------------------------------
   4. 发壳
   ------------------------------------------------------------ */

/**
 * 贴合颅形的发壳。发际线随角度变化（前额高、后颈低），
 * 下缘收进颅面 0.5 mm，不留缝也不打架。
 *
 * @param {object} o { chinY, crownY, profile, thickness, segs, rings, front, back }
 */
export function buildHairCap(o) {
  const {
    chinY, crownY, H = 1.78,
    profile = SKULL_PROFILE,
    thickness = 0.014,
    segs = 14, rings = 6,
    front = 0.82, side = 0.74, back = 0.60,
  } = o;

  /* 发际线：前额高、鬓角低、后颈最低 */
  const hairline = (theta) => {
    const c = Math.cos(theta);
    const t = clamp01((1 - c) / 2);          // 0 = 正前，1 = 正后
    const s = Math.sin(theta);
    const sideMix = Math.abs(s);
    const base = front + (back - front) * Math.pow(t, 0.8);
    return base - (base - side) * sideMix * 0.8;
  };

  const geo = paramSurface(rings, segs, (u, vv) => {
    const theta = vv * Math.PI * 2;
    const hl = hairline(theta);
    const v = hl + (1 - hl) * u;
    const p = skullPoint(profile, chinY, crownY, theta, v, H);
    const n = skullNormal(profile, chinY, crownY, theta, v, H);
    /* 厚度：发际线处为 0（贴头皮），往上逐渐饱满 */
    const k = smoothstep(hl, hl + 0.16, v);
    const off = thickness * k * (0.45 + 0.55 * v) - 0.0005;
    return [p.x + n.x * off, p.y + n.y * off, p.z + n.z * off];
  }, { capEnd: true });

  return geo;
}

/* ------------------------------------------------------------
   5. 关节球
   ------------------------------------------------------------ */

/**
 * 关节过渡球：肩 / 肘 / 腕 / 髋 / 膝 / 踝处垫一个椭球，
 * 相邻肢段摆动时不会露出缝隙。
 *
 * @param {number} rx 横半径 @param {number} ry 纵半径 @param {number} rz 前后半径
 * @param {number} seg 环向分段（低模够用）
 */
export function jointBall(rx, ry, rz, seg = 8) {
  const geo = new THREE.SphereGeometry(1, seg, Math.max(3, seg - 2));
  geo.scale(rx, ry, rz);
  return geo;
}
