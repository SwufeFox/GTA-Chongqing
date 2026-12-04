import * as THREE from '../../vendor/three.module.js';
import { loftX } from '../shapes.js';
import { buildVehicleBody } from './vehicle-catalog.js';

const TAU = Math.PI * 2;
const IMPACT_SHAKE_TIME = 0.36;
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
   车漆与车牌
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
   每辆车各建一套时，28 辆车就是 100+ 个材质变体，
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

/* 这些材质/贴图被整条街的车共用：销毁一辆车（disposeVehicleModel）时绝不能释放它们 */
for (const m of [vcMat, trimMat, chromeMat, wheelMat, glassMat, lampMat, lampBrakeMat, lampOffMat]) {
  m.userData.shared = true;
}

const plateMatCaches = new WeakMap();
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
function surfaceBand(secs, n0, n1, exponent, grow, steps = 4, sides = [-1, 1]) {
  const ns = [];
  for (let i = 0; i <= steps; i++) ns.push(n0 + (n1 - n0) * (i / steps));
  const S = ns.length;
  const pos = [];
  const idx = [];
  for (const sign of sides) {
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

/* 先沿车长插入门缝的截面，再把放样两侧的门板分给铰链。 */
function doorSections(sections, front, rear) {
  return [
    [...sections.filter((s) => s.x > front.x), front],
    [front, ...sections.filter((s) => s.x < front.x && s.x > rear.x), rear],
    [rear, ...sections.filter((s) => s.x < rear.x)],
  ];
}

function doorFaces(source, faces, inward = 0) {
  const positions = source.attributes.position.array;
  const normals = source.attributes.normal.array;
  const remap = new Map();
  const pos = [], nor = [], index = [];
  for (const vertex of faces) {
    if (!remap.has(vertex)) {
      const i = vertex * 3;
      remap.set(vertex, pos.length / 3);
      pos.push(positions[i], positions[i + 1], positions[i + 2] - inward);
      const dir = inward === 0 ? 1 : -1;
      nor.push(normals[i] * dir, normals[i + 1] * dir, normals[i + 2] * dir);
    }
    index.push(remap.get(vertex));
  }
  if (inward) {
    for (let i = 0; i < index.length; i += 3) [index[i], index[i + 1]] = [index[i + 1], index[i]];
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setIndex(index);
  return geo;
}

function doorLoft(sections, exponent, ringEdge, fixed, panels, color, solid = false) {
  const rings = 14;
  const [ahead, middle, behind] = sections;
  const start = ahead.length - 1;
  const end = start + middle.length - 1;
  const loft = loftX([...ahead, ...middle.slice(1), ...behind.slice(1)], rings, exponent);
  const original = loft.index.array;
  const stationary = [];
  const faces = [[], []];
  for (let i = 0; i < original.length; i += 6) {
    const row = Math.floor(i / (rings * 6));
    const ring = (i / 6) % rings;
    let out = stationary;
    if (row >= start && row < end) {
      if (ring >= rings / 2 - ringEdge && ring < rings / 2 + ringEdge) out = faces[0];
      else if (ring < ringEdge || ring >= rings - ringEdge) out = faces[1];
    }
    for (let k = i; k < Math.min(i + 6, original.length); k++) out.push(original[k]);
  }
  loft.setIndex(stationary);
  fixed.push({ geo: loft, color });
  for (let i = 0; i < panels.length; i++) {
    panels[i].push({ geo: doorFaces(loft, faces[i]), color });
    if (solid) panels[i].push({ geo: doorFaces(loft, faces[i], i === 0 ? -0.045 : 0.045), color: 0x222630 });
  }
}

function doorBand(sections, fixed, panels, color, n0, n1, exponent, grow, steps) {
  const [ahead, middle, behind] = sections;
  for (const portion of [ahead, behind]) {
    if (portion.length > 1) fixed.push({ geo: surfaceBand(portion, n0, n1, exponent, grow, steps), color });
  }
  for (let i = 0; i < panels.length; i++) {
    panels[i].push({ geo: surfaceBand(middle, n0, n1, exponent, grow, steps, [i === 0 ? -1 : 1]), color });
  }
}

/* 门关上时全部合批。打开时，同一顶点缓冲的门板范围交给铰链网格。 */
function mountDoorLayer(group, ud, fixed, material, panels, noShadow = false) {
  const count = (parts) => parts.reduce((n, { geo }) => n + (geo.index ?? geo.attributes.position).count, 0);
  const fixedCount = count(fixed);
  const doorCounts = panels?.map(count);
  const mesh = new THREE.Mesh(mergeParts(panels ? fixed.concat(...panels) : fixed), material);
  mesh.userData.noShadow = noShadow;
  group.add(mesh);
  if (panels) {
    let start = fixedCount;
    const slices = ud.doors.map((hinge, i) => {
      if (!doorCounts[i]) return null;
      const geometry = new THREE.BufferGeometry();
      for (const name in mesh.geometry.attributes) geometry.setAttribute(name, mesh.geometry.attributes[name]);
      geometry.setIndex(mesh.geometry.index);
      geometry.setDrawRange(start, doorCounts[i]);
      start += doorCounts[i];
      const panel = new THREE.Mesh(geometry, material);
      panel.position.copy(hinge.position).negate();
      panel.userData.noShadow = noShadow;
      hinge.add(panel);
      return panel;
    });
    ud.doorLayers.push({ mesh, fixedCount, slices });
  }
  return mesh;
}

/**
 * 重庆地方车牌贴图（渝A·XXXX / 新能源绿牌 / 警牌）
 */
function plateTexture(type, rng) {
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

function plateMaterial(kind, rng) {
  let plates = plateMatCaches.get(rng);
  if (!plates) {
    plates = new Map();
    plateMatCaches.set(rng, plates);
  }
  let material = plates.get(kind);
  if (!material) {
    material = new THREE.MeshStandardMaterial({ map: plateTexture(kind, rng), roughness: 0.72, metalness: 0.02 });
    material.userData.shared = true;
    plates.set(kind, material);
  }
  return material;
}

/** Keep elapsed animation state when repainting replaces the mesh. */
export function createVehicleModelMotion() {
  return { lodAt: -1, lodTier: 2, wheelRoll: 0, impactTime: 0, impactShake: 0 };
}

/**
 * 型号库路径的车辆装配。
 *
 * 库负责「这辆车长什么样」：外壳放样、玻璃、灯组、车轮、货斗。
 * 本模块负责「这辆车在玩法上是什么」：车牌涂装、警灯、顶灯、贴花、门铰链。
 * 两边分开，库可以自由增加型号而不动玩法代码，玩法也不必为每个车型改几何。
 */
function createCatalogVehicleModel({ spec, kind, isPolice, isSurveillance, headlights, plateRng, motion }) {
  const g = new THREE.Group();
  const built = buildVehicleBody(spec, { lod: 0 });
  const parts = built.parts;
  const L = spec.lengthM, W = spec.widthM;
  const ud = {
    glass: parts.glass || null, lights: parts.lights || null, plate: null,
    wheels: parts.wheels || null, wheelSlots: parts.wheelSlots || null,
    glowBar: null, siren: null, sirenGroup: null, taxiSign: null, radarDish: null,
    decals: [], extras: [], motion, doors: null, doorLayers: [], doorsActive: false,
    trackZ: 0, wheelTube: spec.wheelR * 0.21, wheelR: spec.wheelR,
    axleBodyHalf: parts.bodyHalfWidth ?? W * 0.42,
    lampMats: parts.lampMats || null,
  };
  /* 朝向换算：库的车头朝 +Z（实测包围盒 Z 长、X 宽），
     本模块约定车头朝 +X。
     几何整体转 90°，轮位数据换算一次 —— 两者必须一起做：
     轮的 InstancedMesh 在几何里（跟着旋转），
     而轮位数据是纯数值（要手动换），只做一半轮子就会对不上。 */
  if (parts.wheelSlots?.length) {
    ud.wheelSlots = parts.wheelSlots.map((slot) => ({
      x: slot.z, y: slot.y, z: slot.x, front: slot.front, mirror: slot.mirror,
    }));
  }
  built.group.rotation.y = Math.PI / 2;
  /* 库已经把外壳、玻璃、灯组、车轮装进自己的 group。
     直接把整个 group 挂进来（不要把 children 一个个搬出来）：
     搬运会丢掉 group 上的旋转与层级，trim / lights 这些
     按 +Z 摆的部件就会横过来，车身看起来是侧躺的。 */
  g.add(built.group);

  /* 车门铰链：库提供门板与前门玻璃，铰链原点落在门缝前缘。
     applyVehicleDoorPose 只管转 rotation.y。铰链已经挂在库的 group 里，
     这里只要把它登记进 ud.doors，不要再往 g 里加（会脱离库的坐标系）。 */
  if (parts.doors?.length === 2) {
    ud.doors = parts.doors.map((hinge, index) => {
      const bounds = parts.doorBounds?.[index] || null;
      if (bounds) {
        /* 门把手按门板实际范围摆，不靠手写偏移 */
        const handle = new THREE.Vector3(
          (bounds.xMin + bounds.xMax) * 0.5,
          bounds.yMin + (bounds.yMax - bounds.yMin) * 0.45,
          bounds.zMax,
        );
        hinge.userData.handle = handle.sub(hinge.position);
      }
      return hinge;
    });
  }

  const roofTop = spec.heightM;

  /* --- 前后车牌：按规格尺寸摆 --- */
  const plateMat = plateMaterial(kind, plateRng);
  const plateParts = [
    { geo: new THREE.PlaneGeometry(0.48, 0.15), x: -L * 0.49 - 0.085, y: spec.clearanceM + 0.42, rotY: -Math.PI / 2 },
    { geo: new THREE.PlaneGeometry(0.46, 0.13), x: L * 0.49 + 0.085, y: spec.clearanceM + 0.34, rotY: Math.PI / 2 },
  ];
  const plate = new THREE.Mesh(mergeParts(plateParts), plateMat);
  plate.userData.noShadow = true;
  g.add(plate);
  ud.plate = plate;

  /* --- 警灯 / 顶灯 / 贴花：玩法信息，跟具体车型无关 --- */
  const addSideDecals = (texKey, lenRatio = 0.48, h = 0.38, yPos = 0.64) => {
    let mat = decalMatCache[texKey];
    if (!mat) {
      mat = new THREE.MeshBasicMaterial({ map: getLiveryTexture(texKey), transparent: true, depthWrite: false });
      mat.userData.shared = true;
      decalMatCache[texKey] = mat;
    }
    const zOff = W * 0.49 + 0.014;
    const xPos = -L * 0.02;
    const w = L * lenRatio;
    const parts2 = [];
    for (const sign of [-1, 1]) {
      const geo = new THREE.PlaneGeometry(w, h);
      parts2.push({ geo, x: xPos, y: yPos, z: sign * zOff, rotY: sign > 0 ? 0 : Math.PI });
    }
    const decal = new THREE.Mesh(mergeParts(parts2), mat);
    decal.userData.noShadow = true;
    g.add(decal);
    ud.decals.push(decal);
    ud.extras.push(decal);
  };

  if (spec.hasTaxiSign) {
    const sign = new THREE.Mesh(
      new THREE.BoxGeometry(0.42, 0.24, 0.96),
      new THREE.MeshStandardMaterial({ map: getLiveryTexture('taxiSign'), roughness: 0.45, emissive: 0x604008, emissiveIntensity: 0.75 })
    );
    sign.position.set(-L * 0.04, roofTop + 0.13, 0);
    g.add(sign);
    ud.taxiSign = sign;
    ud.extras.push(sign);
  }

  if (spec.hasLightBar || spec.hasSiren || isPolice) {
    const redMat = new THREE.MeshStandardMaterial({ color: 0x5a0d0d, emissive: 0xff2020, emissiveIntensity: 0 });
    const blueMat = new THREE.MeshStandardMaterial({ color: 0x0d0d5a, emissive: 0x2060ff, emissiveIntensity: 0 });
    const bar = new THREE.Group();
    const midBridge = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.12, 0.26), trimMat);
    const r1 = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.42), redMat);
    const b1 = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.42), blueMat);
    r1.position.set(0, 0, 0.26);
    b1.position.set(0, 0, -0.26);
    bar.add(midBridge, r1, b1);
    bar.position.set(-L * 0.04, roofTop + 0.12, 0);
    g.add(bar);
    ud.siren = [redMat, blueMat];
    ud.sirenGroup = bar;
    if (isPolice) addSideDecals('police', 0.48, 0.34, spec.heightM * 0.42);
  }

  if (spec.hasRoofRack) {
    const rack = new THREE.Mesh(
      new THREE.BoxGeometry(L * 0.34, 0.05, W * 0.72),
      new THREE.MeshStandardMaterial({ color: 0x23262b, roughness: 0.5, metalness: 0.5 })
    );
    rack.position.set(-L * 0.06, roofTop + 0.05, 0);
    rack.userData.noShadow = false;
    g.add(rack);
    ud.extras.push(rack);
  }

  g.traverse((o) => { if (o.isMesh) { o.castShadow = !o.userData.noShadow; o.receiveShadow = false; } });
  g.userData.vparts = ud;
  return g;
}

/** Build an unparented model from dimensions, colors and equipment.
 *
 * 传 spec 时走「型号库」路径：外壳、玻璃、灯组、车轮由 160 款车型库生成，
 * 玩法挂点（车门铰链、警灯、顶灯、贴花、牌照）仍由本模块负责。
 * 不传 spec 就是原来的按 kind 手工建模，两条路并存互不影响。
 */
export function createVehicleModel({
  kind, length: L, width: W, color, roof, trimColor,
  isPolice = kind === 'police', isSurveillance = false, headlights = true,
  plateRng = Math.random, motion = createVehicleModelMotion(), spec = null,
}) {
  if (spec) return createCatalogVehicleModel({ spec, kind, isPolice, isSurveillance, headlights, plateRng, motion });
  const g = new THREE.Group();
  const wR = WHEEL_R_BY_KIND[kind] ?? WHEEL_R;

  /* 车辆零件的可视部件表：距离 LOD 与灯/轮动画都从这里取。
     glass/lights/plate/wheels 各自一块网格，extras 只在近处显示。 */
  const ud = {
    glass: null, lights: null, plate: null, wheels: null, wheelSlots: null,
    glowBar: null, siren: null, sirenGroup: null, taxiSign: null, radarDish: null,
    decals: [], extras: [], motion, doors: null, doorLayers: [], doorsActive: false,
  };

  const paint = [];
  const trim = [];
  const chrome = [];
  const interior = [];
  const accent = trimColor != null ? trimColor : shade(color, -46);
  let roofY = 1.35;
  let roofTop = roofY;          // 车顶 loft 的最高点（顶灯的安装基准）
  let hullSecs = null;          // 四轮车车身截面（灯组/侧转向灯贴面用）
  let zTrack = 0;               // 轮心 |z|：四轮车在下面按车身截面算
  let axleBodyHalf = 0;         // 轮胎贴合用的车身半宽（0.42 m 与轴高取小）
  let doorBody = null, doorFront, doorRear;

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
    paint.push({ geo: loftX(frameHull, 12, 3.2), color });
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
    const raisedCab = kind === 'truck' || kind === 'van' || kind === 'ambulance';
    const seatX = raisedCab ? L * 0.22 : 0;
    doorFront = cabin[0].x - L * 0.04;
    doorRear = Math.max(cabin[cabin.length - 1].x + L * 0.025, seatX - L * (raisedCab ? 0.075 : 0.14));
    const hullDoor = doorSections(hull, hullSectionAt(hull, doorFront), hullSectionAt(hull, doorRear));
    const cabinDoor = doorSections(cabin, hullSectionAt(cabin, doorFront), hullSectionAt(cabin, doorRear));
    doorBody = [[], []];
    const doorGlass = [[], []];
    const front = hullDoor[1][0], rear = hullDoor[2][0];
    const latchX = rear.x + Math.min(0.14, (front.x - rear.x) * 0.22);
    const latchY = rear.yt - (rear.yt - rear.yb) * 0.22;
    const latchZ = hullHalfWidthAt(hull, latchX, latchY) + 0.009;
    ud.doors = [-1, 1].map((side, i) => {
      const hinge = new THREE.Group();
      hinge.position.set(front.x, (front.yb + front.yt) * 0.5, side * front.hw);
      hinge.userData.handle = new THREE.Vector3(latchX, latchY, side * (latchZ + 0.02)).sub(hinge.position);
      hinge.visible = false;
      doorBody[i].push({
        geo: new THREE.BoxGeometry(0.15, 0.026, 0.028), x: latchX, y: latchY, z: side * latchZ, color: 0x161922,
      });
      g.add(hinge);
      return hinge;
    });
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

    doorLoft(hullDoor, 3.8, 2, paint, doorBody, color, true);

    if (kind === 'truck') {
      paint.push({ geo: new THREE.BoxGeometry(L * 0.56, 1.68, W * 0.94), x: -L * 0.19, y: 1.48, color: shade(color, -16) });
      // 集装箱侧壁瓦楞加强筋 + 顶盖 + 底盘副油箱
      for (let rx = -0.42; rx <= 0.04; rx += 0.09) {
        trim.push({ geo: new THREE.BoxGeometry(0.06, 1.62, W * 0.96), x: rx * L, y: 1.48, color: shade(color, -32) });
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
      paint.push({ geo: loftX(cargoSec, 14, 4.2), color });
      // 滑门轨道 + 后对开门缝与把手
      for (const sz of [-1, 1]) {
        trim.push({ geo: new THREE.BoxGeometry(L * 0.42, 0.03, 0.02), x: -L * 0.16, y: 1.02, z: sz * (W * 0.47), color: 0x16181f });
      }
      trim.push({ geo: new THREE.BoxGeometry(0.03, 1.15, 0.03), x: -L * 0.485, y: 1.25, z: 0, color: 0x14161c });
      if (kind === 'ambulance') {
        paint.push({ geo: new THREE.BoxGeometry(L * 0.88, 0.18, W * 0.96), x: -L * 0.03, y: 0.82, color: 0xd92638 });
      }
    }

    doorBand(hullDoor, paint, doorBody, accent, -0.88, -0.46, 3.8, 0.014, 4);
    doorBand(hullDoor, paint, doorBody, shade(color, 22), 0.44, 0.86, 3.8, 0.010, 4);
    doorBand(cabinDoor, trim, doorBody, 0x101319, -0.76, -0.44, 3.2, 0.020, 4);

    paint.push({
      geo: loftX(roofSec, 14, 4.2),
      color: (isPolice || kind === 'taxi' || kind === 'ambulance') ? roof
        : (kind === 'sports' || kind === 'muscle') ? accent : color,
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
      // 带杆后视镜
      trim.push({ geo: new THREE.BoxGeometry(0.05, 0.04, 0.12), x: L * 0.11, y: noseY + 0.30, z: sz * (W * 0.49), color: 0x181b22 });
      paint.push({ geo: new THREE.BoxGeometry(0.16, 0.10, 0.09), x: L * 0.09, y: noseY + 0.32, z: sz * (W * 0.55), color });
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

    // 前后门边缘、机盖、尾盖与油箱盖接缝。
    const seamThick = 0.015;
    const seamDepth = 0.02;
    const seamProud = 0.004;
    const seamColor = 0x12151b;
    const seamZ = (sx, sy) => hullHalfWidthAt(hull, sx, sy, 3.8) + seamProud - seamDepth * 0.5;
    const cabFront = cabin[0].x;
    const cabRear = cabin[cabin.length - 1].x;
    const rearDoors = kind === 'sedan' || kind === 'taxi' || kind === 'police' || kind === 'suv';
    const seamXs = rearDoors ? [doorFront, doorRear, cabRear * 0.86] : [doorFront, doorRear];
    for (const sx of seamXs) {
      const sec = hullSectionAt(hull, sx);
      const yLo = sec.yb + 0.16;
      const yHi = Math.max(yLo + 0.10, Math.min(cabBot - 0.01, sec.yt - 0.05));
      const seg = 3;
      const segH = (yHi - yLo) / seg;
      for (let i = 0; i < seg; i++) {
        const y = yLo + segH * (i + 0.5);
        for (const sz of [-1, 1]) {
          trim.push({ geo: new THREE.BoxGeometry(seamThick, segH + 0.004, seamDepth), x: sx, y, z: sz * seamZ(sx, y), color: seamColor });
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
    /* 底盘消音鼓 + 后差速器轴（爬坡/刹车俯仰时车底更有机械厚重感，零额外 draw call） */
    trim.push({ geo: new THREE.BoxGeometry(0.42, 0.11, 0.28), x: -L * 0.36, y: 0.29, z: W * 0.24, color: 0x262a32 });
    trim.push({ geo: new THREE.BoxGeometry(0.14, 0.10, W * 0.62), x: -L * 0.32, y: Math.max(0.24, wR - 0.06), color: 0x1a1d24 });
    /* 运动/肌肉车后扩散器导流鳍片 + 轿车/警车鲨鱼鳍天线 */
    if (kind === 'sports' || kind === 'muscle') {
      for (const sz of [-0.22, -0.075, 0.075, 0.22]) {
        trim.push({ geo: new THREE.BoxGeometry(0.14, 0.10, 0.022), x: -L * 0.485, y: 0.32, z: W * sz, color: 0x101218 });
      }
    } else if (kind === 'sedan' || kind === 'taxi' || kind === 'police' || kind === 'suv') {
      trim.push({ geo: new THREE.BoxGeometry(0.14, 0.055, 0.032), x: -L * 0.18, y: roofY + 0.028, rotZ: -0.22, color: 0x181b22 });
    }
    trim.push({ geo: new THREE.BoxGeometry(0.16, 0.22, W * 0.98), x: L * 0.49, y: 0.50, color: 0x12141a });
    trim.push({ geo: new THREE.BoxGeometry(0.16, 0.22, W * 0.98), x: -L * 0.49, y: 0.50, color: 0x12141a });

    const glassParts = [];
    doorLoft(cabinDoor, 3.2, 3, glassParts, doorGlass);
    doorBand(cabinDoor, glassParts, doorGlass, 0x17242f, -0.44, -0.31, 3.2, 0.008, 1);
    doorBand(cabinDoor, glassParts, doorGlass, 0x17242f, 0.80, 0.90, 3.2, 0.008, 1);
    for (let i = 0; i < 3; i++) {
      glassParts.push({
        geo: deckStrip(cabin, 3.2, cabRear + L * (0.02 + i * 0.03), 0.005, -0.62, 0.62, 2, 0.006),
        color: 0x3c4c5c,
      });
    }
    ud.glass = mountDoorLayer(g, ud, glassParts, glassMat, doorGlass, true);
  }

  /* --- 车身：车漆/饰件/镀铬/内饰合成一块网格（顶点色区分材质感） ---
     四块独立网格 = 每辆车 4 次绘制；合并后车漆的 clearcoat 稍微盖到饰件上，
     但 28 辆车的绘制次数从 112 降到 28。 */
  const bodyParts = paint.concat(trim, chrome, interior);
  if (bodyParts.length) mountDoorLayer(g, ud, bodyParts, vcMat, doorBody);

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
  const lights = new THREE.Mesh(mergeParts(lampParts), headlights ? lampMat : lampOffMat);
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
  const plateMat = plateMaterial(kind, plateRng);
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
    const fixed = [];
    const panels = ud.doors ? [[], []] : null;
    const w = L * lenRatio;
    const edgeA = xPos - w * 0.5, edgeB = xPos + w * 0.5;
    for (let i = 0; i < 2; i++) {
      const sign = i === 0 ? -1 : 1;
      const add = (parts, a, b) => {
        if (a >= b) return;
        const geo = new THREE.PlaneGeometry(b - a, h);
        const uv = geo.attributes.uv;
        for (let k = 0; k < uv.count; k++) {
          const frac = sign > 0 ? (a + (b - a) * uv.getX(k) - edgeA) / w
            : (edgeB - b + (b - a) * uv.getX(k)) / w;
          uv.setX(k, frac);
        }
        parts.push({ geo, x: (a + b) * 0.5, y: yPos, z: sign * zOff, rotY: sign > 0 ? 0 : Math.PI });
      };
      if (panels) {
        add(fixed, edgeA, Math.min(edgeB, doorRear));
        add(panels[i], Math.max(edgeA, doorRear), Math.min(edgeB, doorFront));
        add(fixed, Math.max(edgeA, doorFront), edgeB);
      } else add(fixed, edgeA, edgeB);
    }
    const decal = mountDoorLayer(g, ud, fixed, mat, panels, true);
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

  if (isPolice || kind === 'ambulance') {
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

    if (isPolice) addSideDecals('police', 0.48, 0.34, 0.62);
    if (kind === 'ambulance') addSideDecals('ambulance', 0.54, 0.46, 1.30);
  }

  /* --- 潮汐局监控车：深色涂装 + 车顶旋转相控阵雷达碟 --- */
  if (isSurveillance) {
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
  return g;
}

/** 车辆距离分档：近处全细节 / 中距离车身+轮 / 远处只有车身 */
const VEHICLE_NEAR = 55;
const VEHICLE_MID = 110;

/** 夜间判定：与 main.js 车头灯同一条件（18:00–6:30） */
function isNight(timeOfDay) {
  const h = ((timeOfDay % 24) + 24) % 24;
  return h >= 18 || h <= 6.5;
}

/**
 * 车辆距离 LOD（0.25 s 一次，不做逐帧判断）：
 *  >110 m 只留车身（1 次绘制）；55–110 m 加回轮胎（InstancedMesh 1 次）
 *  与车牌，夜里加回车灯（否则夜间车流会失去尾灯）；近处才有玻璃 / 贴花 / 顶灯。
 *  玩家自己的车永远全细节。昼夜切换由下一次 0.25 s 节拍自动重新裁决。
 */
export function applyVehicleModelLOD(mesh, keepDetail, timeOfDay, viewerX, viewerZ) {
  const ud = mesh.userData.vparts;
  if (!ud) return;
  const { x, z } = mesh.position;
  const distance = viewerX === undefined ? 0 : Math.hypot(x - viewerX, z - viewerZ);
  const near = keepDetail || distance <= VEHICLE_NEAR;
  const mid = keepDetail || distance <= VEHICLE_MID;
  if (ud.glass) ud.glass.visible = near;
  // 夜里 110 m 内都保留车灯（尾灯是夜间车流的可读性），白天只在近处
  if (ud.lights) ud.lights.visible = near || (mid && isNight(timeOfDay));
  // 车牌是走近任何一辆车都能看到的细节，不限于玩家车
  if (ud.plate) ud.plate.visible = near;
  if (ud.wheels) ud.wheels.visible = mid;
  for (let i = 0; i < ud.extras.length; i++) ud.extras[i].visible = near;
  // 警灯是玩法信息（远处也能看到闪烁），中距离保留
  if (ud.sirenGroup) ud.sirenGroup.visible = mid;
  for (const { mesh: layer, slices } of ud.doorLayers) {
    for (const panel of slices) if (panel) panel.visible = layer.visible;
  }
  ud.motion.lodTier = near ? 2 : mid ? 1 : 0;
}

/** 以 0.25 s 的节拍刷新距离 LOD（停放车和行驶车共用）。 */
export function tickVehicleModelLOD(mesh, time, keepDetail, timeOfDay, viewerX, viewerZ) {
  const motion = mesh.userData.vparts?.motion;
  if (!motion) return;
  const now = time || 0;
  if (now - (motion.lodAt || -1) < 0.25) return;
  motion.lodAt = now;
  applyVehicleModelLOD(mesh, keepDetail, timeOfDay, viewerX, viewerZ);
}

/** Apply the normalized door swing independently of model detail and paint. */
export function applyVehicleDoorPose(mesh, side, open) {
  const ud = mesh.userData.vparts;
  if (!ud?.doors) return;
  const swing = Math.min(1, Math.max(0, open || 0)) * 1.12;
  const active = swing > 0;
  if (active !== ud.doorsActive) {
    ud.doorsActive = active;
    /* 门板常态可见（它就是车身的一部分，关着时也要显示）。
       旧的手工建模把门板合批进车身，所以要靠可见性切换；
       型号库路径的门板是独立网格，隐藏会让车门凭空消失。 */
    if (ud.doorLayers.length) {
      for (const door of ud.doors) {
        door.visible = active;
        if (!active) door.rotation.y = 0;
      }
      for (const { mesh: layer, fixedCount } of ud.doorLayers) {
        layer.geometry.setDrawRange(0, active ? fixedCount : Infinity);
      }
    } else if (!active) {
      for (const door of ud.doors) door.rotation.y = 0;
    }
  }
  if (active) {
    ud.doors[0].rotation.y = side === 1 ? -swing : 0;
    ud.doors[1].rotation.y = side === -1 ? swing : 0;
  }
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

export function kickVehicleModelImpact(motion, speed) {
  motion.impactShake = Math.min(0.12, speed * 0.007);
  motion.impactTime = IMPACT_SHAKE_TIME;
}

export function vehicleModelRenderY(motion, dt, speed, x, y, time) {
  let shake = 0;
  if (motion.impactTime > 0) {
    motion.impactTime = Math.max(0, motion.impactTime - dt);
    const fade = motion.impactTime / IMPACT_SHAKE_TIME;
    const age = IMPACT_SHAKE_TIME - motion.impactTime;
    shake = Math.sin(age * TAU * 8) * fade * fade * motion.impactShake;
  }
  const roadJitter = Math.abs(speed) > 1.5
    ? Math.sin((time || 0) * 24 + x * 0.7) * Math.min(0.014, Math.abs(speed) * 0.0005)
    : 0;
  return y + shake + roadJitter;
}

/* 车轮实例矩阵的复用缓冲（避免每帧分配） */
const _wheelM = new THREE.Matrix4();
const _wheelQ = new THREE.Quaternion();
const _wheelE = new THREE.Euler(0, 0, 0, 'YZX');
const _wheelP = new THREE.Vector3();
const _wheelS = new THREE.Vector3(1, 1, 1);

export function updateVehicleModel(mesh, dt, speed, steerAngle, headlights, brakeLight, loadPitch = 0, bodyRoll = 0, suspHeave = 0, headlightFault = false, time = 0) {
  const ud = mesh.userData.vparts;
  if (!ud) return false;

  // 修复车轮旋转方向：沿 +X 前进需负向绕 Z 轴转动 (-roll)
  const wR = ud.wheelR ?? WHEEL_R;
  // 车轮：4 个实例共 1 次绘制；静止且姿态未变时跳过实例矩阵上传（省 GPU 带宽）
  const wheels = ud.wheels;
  if (wheels && wheels.visible) {
    const moving = Math.abs(speed) > 0.005;
    const poseDirty = ud._lastSteer === undefined
      || Math.abs(steerAngle - ud._lastSteer) > 0.002
      || Math.abs(loadPitch - (ud._lastPitch || 0)) > 0.0015
      || Math.abs(bodyRoll - (ud._lastRoll || 0)) > 0.0015
      || Math.abs(suspHeave - (ud._lastHeave || 0)) > 0.001;
    if (moving || poseDirty) {
      ud.motion.wheelRoll = (ud.motion.wheelRoll || 0) - (speed / wR) * dt;
      ud._lastSteer = steerAngle;
      ud._lastPitch = loadPitch;
      ud._lastRoll = bodyRoll;
      ud._lastHeave = suspHeave;
      const slots = ud.wheelSlots;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        // GTA IV 悬挂车轮反向行程补偿：车身点头/侧倾/起伏时车轮贴地伸缩
        let wy = slot.y;
        if (loadPitch || bodyRoll || suspHeave) {
          const travel = -slot.x * loadPitch + slot.z * bodyRoll - suspHeave;
          wy += travel < -0.07 ? -0.07 : (travel > 0.08 ? 0.08 : travel);
        }
        _wheelE.set(0, slot.front ? -steerAngle : 0, ud.motion.wheelRoll);
        _wheelQ.setFromEuler(_wheelE);
        _wheelP.set(slot.x, wy, slot.z);
        _wheelS.set(1, 1, slot.mirror || 1);
        _wheelM.compose(_wheelP, _wheelQ, _wheelS);
        wheels.setMatrixAt(i, _wheelM);
      }
      wheels.instanceMatrix.needsUpdate = true;
    }
  }

  // 车灯：单块网格，刹车/熄灭切换共享材质；车头重创后车灯出现 GTA IV 接触不良闪烁
  if (ud.lights) {
    let effHead = headlights;
    if (effHead && headlightFault && !brakeLight) {
      const h = Math.sin(time * 23.7) + Math.sin(time * 57.3) * 0.6;
      if (h > 0.72) effHead = false;
    }
    const lampState = brakeLight ? 2 : (effHead ? 1 : 0);
    if (ud.lampState !== lampState) {
      ud.lampState = lampState;
      /* 灯组材质按路径不同：手工建模用本模块的共享材质，
         型号库路径用库里随车带来的那套（同样是共享材质）。 */
      const mats = ud.lampMats || { on: lampMat, brake: lampBrakeMat, off: lampOffMat };
      ud.lights.material = lampState === 2 ? mats.brake : lampState === 1 ? mats.on : mats.off;
    }
  }
  return true;
}

export function turnOffVehicleModelLights(mesh) {
  const ud = mesh.userData.vparts;
  if (!ud?.lights) return;
  const mats = ud.lampMats || { on: lampMat, brake: lampBrakeMat, off: lampOffMat };
  ud.lights.material = mats.off;
  ud.lampState = 0;
}

export function updateVehicleModelAccessories(mesh, dt, sirenActive, time) {
  const ud = mesh.userData.vparts;
  // 警灯 / 急救灯闪烁
  if (ud.siren) {
    const phase = Math.floor(time * 4.5) % 2;
    ud.siren[0].emissiveIntensity = sirenActive && phase === 0 ? 3.2 : 0;
    ud.siren[1].emissiveIntensity = sirenActive && phase === 1 ? 3.2 : 0;
  }

  // 第 4 单监控车顶雷达旋转
  if (ud.radarDish) {
    ud.radarDish.rotation.y += dt * 2.8;
  }
}

/** 释放网格资源（共享的材质/几何/贴图只跳过，不能跟着一辆车释放） */
export function disposeVehicleModel(mesh) {
  mesh.traverse((o) => {
    if (!o.isMesh) return;
    if (o.isInstancedMesh) o.dispose();
    if (!o.geometry.userData.shared) o.geometry.dispose();
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m || m.userData.shared) continue;
      if (m.map && !m.map.userData.shared) m.map.dispose();
      m.dispose();
    }
  });
}
