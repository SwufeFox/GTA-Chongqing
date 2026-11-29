/* ============================================================
   realcity.js — 真实重庆矢量城市
   ------------------------------------------------------------
   · 地形：SRTM 30 m 栅格，按 900 m 分块，2×2 子格三角面
   · 道路：OSM 中心线挤出，真实宽度 / 桥面 / 隧道
   · 建筑：OSM 足迹挤出，高度读标签，缺失时确定性回退
   · 水系：OSM 多边形三角化，单独一张合并网格
   · 街区细节：路灯 / 行道树 / 桥栏 / 挡土墙，全部顶点色合并
   只有玩家附近的块会生成网格；远处块按需建造、离开后释放。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import {
  MAP_W, MAP_H, CELL, CELL_WATER, CELL_LAND, CELL_BRIDGE,
  WORLD_MIN_X, WORLD_MIN_Z, WORLD_MAX_X, WORLD_MAX_Z,
  DISTRICTS, LANDMARKS, START_WORLD, districtOf,
} from '../mapdata.js';
import { G, terrainHeightAt as terrainHeightAtRaw } from '../state.js';

/* 构建期的地面高程缓存：同一 30 m 格内重复查询在街区几何里非常密集
   （每栋楼的墙脚、每段路面、每个路灯都要问几次），
   纯函数结果按 3 m 格缓存可以省掉大部分 cornerH 调用。
   缓存按地图对象失效——重新导入地图后高度全变了，旧的键值会返回过期高程。 */
let _hCell = new Map();
let _hCellSource = null;
const H_SNAP = 1 / 3;          // 3 m 对齐：街面/墙脚级精度的重复查询足够命中
function terrainHeightAt(x, z) {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return 0;
  if (_hCellSource !== G.map) {
    _hCell = new Map();
    _hCellSource = G.map;
  }
  const sx = Math.round(x * H_SNAP);
  const sz = Math.round(z * H_SNAP);
  const key = sx * 1000003 + sz;
  let v = _hCell.get(key);
  if (v === undefined) {
    v = terrainHeightAtRaw(sx / H_SNAP, sz / H_SNAP);
    _hCell.set(key, v);
  }
  return v;
}
import { DAY, DUSK, NIGHT, BLOOM, EXPOSURE } from '../art/palette.js';
import { ASPHALT_LIFT, WALK_LIFT } from './streets.js';
import { texture } from '../assets.js';

const CHUNK_CELLS = 30;
const CHUNK_SIZE = CHUNK_CELLS * CELL;
const CHUNK_COLS = Math.ceil(MAP_W / CHUNK_CELLS);
const CHUNK_ROWS = Math.ceil(MAP_H / CHUNK_CELLS);
const TERRAIN_SUBDIV = 2;
const ROAD_LIFT = ASPHALT_LIFT;
const WALK_LIFT_LOCAL = WALK_LIFT;

/** 会铺人行道的车行道等级 */
const MOTOR_WITH_WALK = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street',
]);
/** 画黄色中线的道路等级（主干及以上） */
const CENTER_LINE_ROADS = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link',
]);

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;

const LINEAR_COLORS = new Map();
function hexToLinear(hex) {
  let c = LINEAR_COLORS.get(hex);
  if (!c) {
    const color = new THREE.Color(hex);
    c = [color.r, color.g, color.b];
    LINEAR_COLORS.set(hex, c);
  }
  return c;
}

function chunkIndex(cx, cy) {
  return clamp(cy, 0, CHUNK_ROWS - 1) * CHUNK_COLS + clamp(cx, 0, CHUNK_COLS - 1);
}
function chunkOfWorld(x, z) {
  return {
    cx: clamp(Math.floor((x - WORLD_MIN_X) / CHUNK_SIZE), 0, CHUNK_COLS - 1),
    cy: clamp(Math.floor((z - WORLD_MIN_Z) / CHUNK_SIZE), 0, CHUNK_ROWS - 1),
  };
}
function chunkKeyAtWorld(x, z) {
  const c = chunkOfWorld(x, z);
  return chunkIndex(c.cx, c.cy);
}

/* ------------------------------------------------------------
   几何缓冲
   ------------------------------------------------------------ */
class GeoBuilder {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.col = [];
    this.idx = [];
    this.count = 0;
  }
  vertex(x, y, z, nx, ny, nz, u, v, color) {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.uv.push(u, v);
    this.col.push(color[0], color[1], color[2]);
    return this.count++;
  }
  triangle(a, b, c) { this.idx.push(a, b, c); }
  quad(a, b, c, d) { this.idx.push(a, b, c, a, c, d); }
  get empty() { return this.idx.length === 0; }
  build() {
    if (this.empty) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.setIndex(this.count > 65000
      ? new THREE.Uint32BufferAttribute(this.idx, 1)
      : new THREE.Uint16BufferAttribute(this.idx, 1));
    geo.computeBoundingSphere();
    return geo;
  }
}

function addBox(builder, x, y, z, w, h, d, hex, uvScale = 1) {
  const color = hexToLinear(hex);
  const hw = w / 2, hh = h / 2, hd = d / 2;
  const faces = [
    { n: [0, 1, 0], v: [[-hw, hh, -hd], [-hw, hh, hd], [hw, hh, hd], [hw, hh, -hd]] },
    { n: [0, -1, 0], v: [[-hw, -hh, -hd], [hw, -hh, -hd], [hw, -hh, hd], [-hw, -hh, hd]] },
    { n: [0, 0, 1], v: [[-hw, -hh, hd], [hw, -hh, hd], [hw, hh, hd], [-hw, hh, hd]] },
    { n: [0, 0, -1], v: [[hw, -hh, -hd], [-hw, -hh, -hd], [-hw, hh, -hd], [hw, hh, -hd]] },
    { n: [1, 0, 0], v: [[hw, -hh, hd], [hw, -hh, -hd], [hw, hh, -hd], [hw, hh, hd]] },
    { n: [-1, 0, 0], v: [[-hw, -hh, -hd], [-hw, -hh, hd], [-hw, hh, hd], [-hw, hh, -hd]] },
  ];
  for (const face of faces) {
    const base = builder.count;
    for (let i = 0; i < 4; i++) {
      const p = face.v[i];
      builder.vertex(x + p[0], y + p[1], z + p[2], face.n[0], face.n[1], face.n[2],
        (i === 1 || i === 2 ? 1 : 0) * uvScale, (i <= 1 ? 0 : 1) * uvScale, color);
    }
    builder.quad(base, base + 1, base + 2, base + 3);
  }
}

function addCylinder(builder, x, y, z, r, h, hex, sides = 6) {
  const color = hexToLinear(hex);
  const base = builder.count;
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 1) / sides) * Math.PI * 2;
    const x0 = x + Math.cos(a0) * r, z0 = z + Math.sin(a0) * r;
    const x1 = x + Math.cos(a1) * r, z1 = z + Math.sin(a1) * r;
    const nx = Math.cos((a0 + a1) / 2), nz = Math.sin((a0 + a1) / 2);
    const b = builder.count;
    builder.vertex(x0, y, z0, nx, 0, nz, 0, 0, color);
    builder.vertex(x1, y, z1, nx, 0, nz, 1, 0, color);
    builder.vertex(x1, y + h, z1, nx, 0, nz, 1, 1, color);
    builder.vertex(x0, y + h, z0, nx, 0, nz, 0, 1, color);
    builder.quad(b, b + 1, b + 2, b + 3);
  }
  return base;
}

/* ------------------------------------------------------------
   基础材质
   ------------------------------------------------------------ */
function canvasTexture(kind) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  /* 地面/人行道贴图按 9 m 平铺。128 px 时只有 14 px/m，近看就是一片糊掉的色斑
     （庭院、广场、人行道上没有一处能读出「这是什么材质」）。
     地面用 512 px（57 px/m），沥青/人行道 256 px，颗粒才立得住。 */
  const size = kind === 'ground' ? 512 : kind === 'asphalt' ? 512 : 256;
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const S = size;
  if (kind === 'asphalt') {
    /* 沥青：深灰底 + 两档骨料。骨料必须有明暗两色，
       只有一档亮点的路面在阳光下会读成「磨砂铝板」。 */
    ctx.fillStyle = '#3f4247';
    ctx.fillRect(0, 0, S, S);
    for (let i = 0; i < 26000; i++) {
      const g = 46 + Math.floor(Math.random() * 34);
      ctx.fillStyle = `rgb(${g},${g + 2},${g + 5})`;
      const w = 1 + Math.random() * 2.6;
      ctx.fillRect(Math.random() * S, Math.random() * S, w, w);
    }
    for (let i = 0; i < 4200; i++) {
      const g = 96 + Math.floor(Math.random() * 40);
      ctx.fillStyle = `rgba(${g},${g + 1},${g + 3},0.55)`;
      ctx.fillRect(Math.random() * S, Math.random() * S, 1 + Math.random() * 1.8, 1 + Math.random() * 1.8);
    }
    // 沥青补丁：几块略深/略浅的矩形，读作修补与沉降
    for (let i = 0; i < 7; i++) {
      const g = 44 + Math.floor(Math.random() * 16);
      ctx.fillStyle = `rgba(${g},${g + 1},${g + 2},0.5)`;
      ctx.fillRect(Math.random() * S, Math.random() * S, 40 + Math.random() * 140, 30 + Math.random() * 120);
    }
  } else if (kind === 'sidewalk') {
    /* 人行道：1 m 见方的铺装板，接缝清晰但不刺眼。
       板面按块轻微错色，真实人行道没有一块是同一灰度的。 */
    ctx.fillStyle = '#6a6c6f';
    ctx.fillRect(0, 0, S, S);
    const tile = S / 8;               // 8 块 × 1 m（贴图覆盖 9 m 时接近 1.1 m/块）
    for (let gy = 0; gy < 8; gy++) {
      for (let gx = 0; gx < 8; gx++) {
        const g = 100 + Math.floor(Math.random() * 18);
        ctx.fillStyle = `rgb(${g},${g + 1},${g + 1})`;
        ctx.fillRect(gx * tile + 1.5, gy * tile + 1.5, tile - 3, tile - 3);
      }
    }
    // 接缝
    ctx.strokeStyle = 'rgba(46,48,52,0.62)';
    ctx.lineWidth = Math.max(2, S / 128);
    for (let i = 0; i <= 8; i++) {
      const v = i * tile;
      ctx.beginPath(); ctx.moveTo(v, 0); ctx.lineTo(v, S); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, v); ctx.lineTo(S, v); ctx.stroke();
    }
    // 颗粒磨损
    for (let i = 0; i < 9000; i++) {
      const g = 80 + Math.floor(Math.random() * 60);
      ctx.fillStyle = `rgba(${g},${g},${g},0.22)`;
      ctx.fillRect(Math.random() * S, Math.random() * S, 1 + Math.random() * 2, 1 + Math.random() * 2);
    }
  } else if (kind === 'ground') {
    /* 地形贴图：只有颗粒时，整片山城在正午光下读成一张均匀的灰纸。
       这里叠四层可平铺的细节：
         · 细砂砾（高频，保证近看有颗粒）
         · 土色斑块（低频，打破均匀感）
         · 低矮植被团块（暗绿，给坡面质感）
         · 干裂/踩踏小路（极低频，连成片才有尺度感）
       不用网格线：那是广场地砖，整片铺开会一眼看穿。 */
    ctx.fillStyle = '#7c7f82';
    ctx.fillRect(0, 0, S, S);
    for (let i = 0; i < 260; i++) {
      const r = (6 + Math.random() * 16) * (S / 128);
      const g = 104 + Math.floor(Math.random() * 34);
      ctx.fillStyle = `rgba(${g - 4},${g},${g - 8},0.26)`;
      ctx.beginPath();
      ctx.arc(Math.random() * S, Math.random() * S, r, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 0; i < 420; i++) {
      const r = (2 + Math.random() * 5) * (S / 128);
      const g = 72 + Math.floor(Math.random() * 26);
      ctx.fillStyle = `rgba(${g - 14},${g + 6},${g - 18},0.34)`;
      ctx.beginPath();
      ctx.arc(Math.random() * S, Math.random() * S, r, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 0; i < 24000; i++) {
      const g = 92 + Math.floor(Math.random() * 60);
      ctx.fillStyle = `rgba(${g},${g + 1},${g + 3},0.40)`;
      const s2 = 1 + Math.random() * (2.2 * S / 128);
      ctx.fillRect(Math.random() * S, Math.random() * S, s2, s2);
    }
    // 踩踏出的土路：低对比的暖色蜿蜒条带
    for (let i = 0; i < 5; i++) {
      ctx.strokeStyle = `rgba(126,104,76,${0.10 + Math.random() * 0.10})`;
      ctx.lineWidth = (10 + Math.random() * 22) * (S / 128);
      ctx.beginPath();
      let px = Math.random() * S, py = 0;
      ctx.moveTo(px, py);
      while (py < S) { py += 26 * (S / 128); px += (Math.random() - 0.5) * 46 * (S / 128); ctx.lineTo(px, py); }
      ctx.stroke();
    }
  } else {
    ctx.fillStyle = '#8a8f98';
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillStyle = 'rgba(35,40,50,0.55)';
    for (let y = 8; y < 128; y += 32) {
      for (let x = 8; x < 128; x += 32) ctx.fillRect(x, y, 18, 20);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  /* 各向异性 2 在俯视角下会把远处地面糊成一条条灰带。
     用渲染器允许的上限（通常 16），路面与人行道在斜视时才能保持锐利。 */
  tex.anisotropy = 8;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  return tex;
}

function assetTexture(name) {
  try { return texture(name) || null; } catch { return null; }
}

/* ------------------------------------------------------------
   主构建
   ------------------------------------------------------------ */
export function buildRealCity(scene, map, opts = {}) {
  G.map = map;
  let quality = opts.quality || 'high';
  const seed = opts.seed === undefined ? 20251121 : opts.seed;
  let rngState = (seed >>> 0) || 1;
  const rng = () => {
    rngState = (rngState + 0x6d2b79f5) >>> 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const group = new THREE.Group();
  group.name = 'RealCity';
  scene.add(group);

  const ownedTextures = [];
  const ownedMaterials = [];
  const chunkGroups = new Map();
  const colliders = [];
  const buildingHeights = [];
  const landmarks = {};
  const lampSpots = [];
  const landmarkTicks = [];

  // 资产贴图是跨模块共享的缓存对象（city.js 也会改它的 repeat 并在 dispose 时释放）。
  // 这里一律 clone 一份自己用：既不会互相改平铺参数，也不会在关城时把别人的贴图释放掉。
  const ownTexture = (src, tileMeters) => {
    if (!src) return null;
    const t = src.clone();
    t.needsUpdate = true;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(1, 1);
    t.userData.tileMeters = tileMeters;
    ownedTextures.push(t);
    return t;
  };
  const texAsphalt = ownTexture(assetTexture('asphalt') || canvasTexture('asphalt'), 4);
  const texFacade = ownTexture(assetTexture('facade_concrete') || canvasTexture('facade'), 12.8);
  const texGround = ownTexture(canvasTexture('ground'), 9);

  const matGround = new THREE.MeshStandardMaterial({
    map: texGround, vertexColors: true, roughness: 0.95, metalness: 0,
  });
  const matRoad = new THREE.MeshStandardMaterial({
    map: texAsphalt, vertexColors: true, roughness: 0.85, metalness: 0.14,
    envMapIntensity: 0.4,
    polygonOffset: true, polygonOffsetFactor: -1.5, polygonOffsetUnits: -1.5,
  });
  const matBuilding = new THREE.MeshStandardMaterial({
    map: texFacade, vertexColors: true, roughness: 0.86, metalness: 0.02,
    emissive: 0xffc48a, emissiveIntensity: 0,
  });
  const matProp = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.8, metalness: 0.05,
  });
  /* 标线不单独成 mesh（每块多一个 draw call 会顶破 308 的预算），
     而是并进 road builder：同一个材质，靠顶点色与 `polygonOffset` 区分。 */
  const matWater = new THREE.MeshStandardMaterial({
    color: 0x16294a, roughness: 0.18, metalness: 0.1,
    emissive: 0x0a1428, emissiveIntensity: 0, transparent: true, opacity: 0.94,
  });
  ownedMaterials.push(matGround, matRoad, matBuilding, matProp, matWater);

  /* ---------------- 天空 / 光照 ---------------- */
  const skyGeo = new THREE.SphereGeometry(4200, 24, 12);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      top: { value: new THREE.Color('#0c1220') },
      mid: { value: new THREE.Color('#24364e') },
      hor: { value: new THREE.Color('#2b3546') },
    },
    vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: 'uniform vec3 top; uniform vec3 mid; uniform vec3 hor; varying vec3 vP; void main(){ float t = clamp(normalize(vP).y * 0.5 + 0.5, 0.0, 1.0); vec3 c = t < 0.52 ? mix(hor, mid, smoothstep(0.5,0.52,t)) : mix(mid, top, smoothstep(0.52,1.0,t)); gl_FragColor = vec4(c,1.0); }',
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  sky.renderOrder = -10;
  group.add(sky);
  ownedMaterials.push(skyMat);

  const sun = new THREE.DirectionalLight(0xffffff, 2.0);
  sun.castShadow = quality !== 'low';
  /* 阴影相机：160 m 见方 / 1024² ≈ 每纹素 16 cm，墙体自阴影条纹（shadow acne）
     在这个尺度下会大块出现。加 normalBias 沿法线推一点再采样，
     比单纯放大 bias 更稳（bias 大会让接触阴影脱开）。 */
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.camera.left = -90;
  sun.shadow.camera.right = 90;
  sun.shadow.camera.top = 90;
  sun.shadow.camera.bottom = -90;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 420;
  sun.shadow.bias = -0.0009;
  sun.shadow.normalBias = 0.9;
  sun.shadow.autoUpdate = false;
  group.add(sun);
  group.add(sun.target);
  const hemi = new THREE.HemisphereLight(0x9fc4e8, 0x4a463f, 1.0);
  group.add(hemi);
  /* 江面/街面反射：一盏从下往上的弱冷光。重庆的背光立面之所以不是黑块，
     很大程度靠这两条江的地面反光；没有它，朝北的墙与窗洞会一起沉进黑里。 */
  const bounce = new THREE.DirectionalLight(0x9fb6cf, 0.3);
  bounce.castShadow = false;
  group.add(bounce);
  group.add(bounce.target);
  /* 环境补光：半球光对**垂直**立面几乎不起作用（它按法线 y 分量插值），
     所以背光的整面墙会连窗框一起沉成纯黑。一盏弱环境光均匀提亮所有朝向，
     幅度很小（0.18）只用来把黑面拉回可读，不破坏太阳方向的明暗关系。 */
  const ambient = new THREE.AmbientLight(0xa8bfd8, 0.18);
  group.add(ambient);

  if (!scene.fog || !scene.fog.isFogExp2) scene.fog = new THREE.FogExp2(0x1b2436, 0.0018);
  const fog = scene.fog;

  /* ------------------------------------------------------------
     临街填充：OSM 在重庆的覆盖率只有 2 %（CBD 附近约 12 %），
     只画真实足迹会得到「路网 + 空地」。这里沿车道按固定间距补建低层沿街体量，
     让街墙连续；真实足迹优先，冲突位置一律让给 OSM。
     ------------------------------------------------------------ */
  const cellIndexAtWorld = (x, z) => {
    const cx = clamp(Math.floor((x - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
    const cy = clamp(Math.floor((z - WORLD_MIN_Z) / CELL), 0, MAP_H - 1);
    return cy * MAP_W + cx;
  };
  const cellKeyAtWorld = (x, z) => cellIndexAtWorld(x, z);
  const inBounds = (x, z, margin) => (
    x > WORLD_MIN_X + margin && x < WORLD_MAX_X - margin
    && z > WORLD_MIN_Z + margin && z < WORLD_MAX_Z - margin
  );

  /* 占位索引：按 60 m 网格分桶存 AABB，避免「一格占用」把整片街区锁死。 */
  const OCC_CELL = 60;
  const occBuckets = new Map();
  const occKey = (ix, iz) => ix * 100003 + iz;
  function occRange(x0, z0, x1, z1) {
    return {
      ix0: Math.floor(x0 / OCC_CELL), ix1: Math.floor(x1 / OCC_CELL),
      iz0: Math.floor(z0 / OCC_CELL), iz1: Math.floor(z1 / OCC_CELL),
    };
  }
  function occAdd(box) {
    const r = occRange(box.x0, box.z0, box.x1, box.z1);
    for (let ix = r.ix0; ix <= r.ix1; ix++) {
      for (let iz = r.iz0; iz <= r.iz1; iz++) {
        const k = occKey(ix, iz);
        let list = occBuckets.get(k);
        if (!list) occBuckets.set(k, list = []);
        list.push(box);
      }
    }
  }
  function occHits(x0, z0, x1, z1, margin) {
    const r = occRange(x0 - margin, z0 - margin, x1 + margin, z1 + margin);
    for (let ix = r.ix0; ix <= r.ix1; ix++) {
      for (let iz = r.iz0; iz <= r.iz1; iz++) {
        const list = occBuckets.get(occKey(ix, iz));
        if (!list) continue;
        for (const b of list) {
          if (x1 + margin > b.x0 && x0 - margin < b.x1
            && z1 + margin > b.z0 && z0 - margin < b.z1) return true;
        }
      }
    }
    return false;
  }
  const boxOfRing = (ring) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of ring) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (z < z0) z0 = z;
      if (z > z1) z1 = z;
    }
    return { x0, z0, x1, z1 };
  };
  for (const building of map.buildings) occAdd(boxOfRing(building.outline));

  /**
   * 把候选中心推到最近的空闲陆地格中心。
   * 真实路网是 30–60 m 的毛细血管网，按几何偏移算出的落点几乎总压在另一条路上；
   * 扫到半径 maxCells（±30/60 m），取最近的空闲格，找不到就返回 null。
   */
  /** 沿给定方向（路轴）在 ±maxCells 格内找最近的空闲陆地格，保持退线不变。 */
  function snapAlong(x, z, ux, uz, maxCells = 2) {
    const base = cellIndexAtWorld(x, z);
    if (map.cells[base] === CELL_LAND && !map.road[base] && !map.green[base]) return [x, z];
    for (let step = 1; step <= maxCells; step++) {
      for (const sign of [1, -1]) {
        for (const scale of [1, 2, 3, 4]) {
          const d = step * CELL * 0.5 * scale * 0.5;
          const wx = x + ux * d * sign;
          const wz = z + uz * d * sign;
          const k = cellIndexAtWorld(wx, wz);
          if (map.cells[k] !== CELL_LAND || map.road[k] || map.green[k]) continue;
          return [wx, wz];
        }
      }
    }
    return null;
  }

  function snapToFreeCell(x, z, maxCells = 2) {
    const base = cellIndexAtWorld(x, z);
    if (map.cells[base] === CELL_LAND && !map.road[base] && !map.green[base]) return [x, z];
    const bx = base % MAP_W, bz = (base / MAP_W) | 0;
    for (let r = 1; r <= maxCells; r++) {
      let best = null, bestD2 = Infinity;
      for (let j = -r; j <= r; j++) {
        for (let i = -r; i <= r; i++) {
          if (Math.abs(i) !== r && Math.abs(j) !== r) continue;
          const cx = bx + i, cz = bz + j;
          if (cx < 0 || cz < 0 || cx >= MAP_W || cz >= MAP_H) continue;
          const k = cz * MAP_W + cx;
          if (map.cells[k] !== CELL_LAND || map.road[k] || map.green[k]) continue;
          const wx = WORLD_MIN_X + (cx + 0.5) * CELL;
          const wz = WORLD_MIN_Z + (cz + 0.5) * CELL;
          const d2 = (wx - x) ** 2 + (wz - z) ** 2;
          if (d2 < bestD2) { bestD2 = d2; best = [wx, wz]; }
        }
      }
      if (best) return best;
    }
    return null;
  }

  /** 临街填充总量上限（性能预算；按 _nodetest 的 3.5 s 构建预算反推）。 */
  const MAX_INFILL = 9000;

  const FILL_CLASSES = new Set([
    'primary', 'primary_link', 'secondary', 'secondary_link', 'tertiary', 'tertiary_link',
    'residential', 'living_street', 'unclassified',
  ]);
  /** 沿街体量：矩形沿道路方向拉长，进深随机。 */
  function streetRing(cx, cz, ux, uz, nx, nz, halfLen, halfDepth) {
    const ax = cx + ux * halfLen + nx * halfDepth;
    const az = cz + uz * halfLen + nz * halfDepth;
    const bx = cx - ux * halfLen + nx * halfDepth;
    const bz = cz - uz * halfLen + nz * halfDepth;
    const cxx = cx - ux * halfLen - nx * halfDepth;
    const czz = cz - uz * halfLen - nz * halfDepth;
    const dx = cx + ux * halfLen - nx * halfDepth;
    const dz = cz + uz * halfLen - nz * halfDepth;
    return [[ax, az], [bx, bz], [cxx, czz], [dx, dz], [ax, az]];
  }

  function buildStreetInfill() {
    const generated = [];
    /**
     * @param strict true = 临街排（四个角都必须干净）；false = 街区内部（中心格干净即可）。
     *   内部体量本来就该压住格子边界，逐角判会把整片街区判死。
     */
    const push = (startX, startZ, ux, uz, nx, nz, halfLen, halfDepth, district, strict = true) => {
      // 性能预算：全图铺满会产生 4 万栋，构建时间翻倍。
      // 只填玩家可能到达的核心区（出生点 3.2 km 内），并给总量设硬上限。
      if (generated.length >= MAX_INFILL) return false;
      {
        const d = Math.hypot(startX - START_WORLD.x, startZ - START_WORLD.z);
        if (d > 2400) return false;
      }
      // 落点先吸附到最近的空闲陆地格：这里的路网是 30–60 m 的毛细血管，
      // 按几何偏移算出的点几乎总压在另一条路上（实测 15.9 万次拒绝全在这里）。
      // 临街排沿「路方向」找空位，别沿法线吸：沿法线吸会一路退进街区内部（实测平均偏 26 m），
      // 街墙就散了。内部填充才用就近吸附。
      const snapped = strict
        ? (snapAlong(startX, startZ, ux, uz, 2) || snapToFreeCell(startX, startZ, 1))
        : snapToFreeCell(startX, startZ, 2);
      if (!snapped) { infillRejects.onRoad++; return false; }
      const cx = snapped[0], cz = snapped[1];
      const ring = streetRing(cx, cz, ux, uz, nx, nz, halfLen, halfDepth);
      if (!inBounds(cx, cz, Math.max(halfLen, halfDepth) + 3)) { infillRejects.bounds++; return false; }
      const centerCell = cellIndexAtWorld(cx, cz);
      if (map.cells[centerCell] !== CELL_LAND) { infillRejects.notLand++; return false; }
      if (map.green[centerCell]) { infillRejects.onGreen++; return false; }
      if (strict) {
        for (const [vx, vz] of ring) {
          if (!inBounds(vx, vz, 3)) return false;
          const k = cellIndexAtWorld(vx, vz);
          if (map.cells[k] !== CELL_LAND || map.road[k] || map.green[k]) { infillRejects.corner++; return false; }
        }
      }
      const box = boxOfRing(ring);
      // 沿街体量本来就该彼此相接成连续街墙：只留 0.25 m 缝隙；
      // 与 OSM 真实足迹之间才需要更大的余量。
      if (occHits(box.x0, box.z0, box.x1, box.z1, strict ? 0.25 : 0.4)) { infillRejects.overlap++; return false; }
      const hMin = district.hMin === undefined ? 8 : district.hMin;
      const hMax = district.hMax === undefined ? 40 : district.hMax;
      const t = rng();
      let height = hMin + (hMax - hMin) * (t * t * 0.8 + 0.05);
      /* 高宽比封顶：8 m 宽的进深配 100 m 高会变成纸片塔（街景一眼就是硬纸板剪影）。
         城市里最细的塔楼也有 20 m 见方，这里按「最窄边 × 4.5」压高度。 */
      const narrowest = Math.min(halfLen, halfDepth) * 2;
      height = Math.min(height, Math.max(9, narrowest * 4.5));
      // 只存渲染必需的字段：map.buildings 每多一个对象都会进 GC 统计，
      // 7000 个体量带 6 个键就会明显抬高 Scavenge 频率。
      generated.push({
        id: 'infill',
        levels: Math.max(1, Math.round(height / 3.2)),
        heightMeters: Math.round(height * 10) / 10,
        outline: ring,
        infill: true,
      });
      occAdd(box);
      return true;
    };

    const districtAt = (x, z) => districtOf(map.dist, ...(() => {
      const k = cellIndexAtWorld(x, z);
      return [k % MAP_W, (k / MAP_W) | 0];
    })());

    // 1) 沿街一排：两个立面都贴街，形成连续街墙
    for (const road of map.roads) {
      if (road.bridge || road.tunnel) continue;
      if (!FILL_CLASSES.has(road.highway)) continue;
      const pts = road.centerline;
      if (!pts || pts.length < 2) continue;
      const width = Math.max(4, road.widthMeters || 8);
      // 退线只到路面外沿 + 1.5 m：真实重庆的沿街楼贴着人行道，
      // 之前 4 m 的人行道外再加 0.8 m，斜向路上就把体量推进了下一格道路。
      const roadEdge = width / 2 + 1.5;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const dx = b[0] - a[0], dz = b[1] - a[1];
        const len = Math.hypot(dx, dz);
        if (len < 12) continue;
        const nx = -dz / len, nz = dx / len;
        const ux = dx / len, uz = dz / len;
        for (let d = 6; d < len - 4; d += 11) {
          const px = a[0] + dx * (d / len);
          const pz = a[1] + dz * (d / len);
          const district = districtAt(px, pz);
          if (!district) continue;
          const density = district.density === undefined ? 0.6 : district.density;
          for (const side of [1, -1]) {
            // 临街一侧几乎不做抽稀：真实重庆的街墙是连续的，
            // 抽稀会留下整段空地，远处看就是「路网 + 草坪」。
            if (rng() > Math.min(1, density * 1.25)) continue;
            const depth = 12 + rng() * 8;
            const halfLen = 4.6 + rng() * 2.2;   // 约 9–14 m：与 11 m 间距配合，相邻体量相接成街墙
            const setback = roadEdge + depth / 2 + 0.5;
            const cx = px + nx * setback * side;
            const cz = pz + nz * setback * side;
            push(cx, cz, ux, uz, nx * side, nz * side, halfLen, depth / 2, district);
          }
        }
      }
    }

    // 2) 第二排：填进街区内部，让鸟瞰不再是一排孤立的板楼
    const firstRow = generated.slice();
    for (const b of firstRow) {
      const district = districtAt(b.outline[0][0], b.outline[0][1]);
      if (!district) continue;
      const density = (district.density === undefined ? 0.6 : district.density) * 0.8;
      const box = boxOfRing(b.outline);
      const w = box.x1 - box.x0, h = box.z1 - box.z0;
      const long = Math.max(w, h);
      const short = Math.min(w, h);
      const horizontal = w >= h;
      const cx = (box.x0 + box.x1) / 2;
      const cz = (box.z0 + box.z1) / 2;
      for (const dir of [1, -1]) {
        if (rng() > density) continue;
        const off = short / 2 + 15;
        const nx2 = horizontal ? 0 : dir;
        const nz2 = horizontal ? dir : 0;
        const halfDepth = 8 + rng() * 6;
        push(cx + nx2 * off, cz + nz2 * off,
          horizontal ? 1 : 0, horizontal ? 0 : 1,
          nx2, nz2, long / 2 - 1, halfDepth, district);
      }
    }
    /* 3) 街区内部：临街两排之后，把街区进深里仍然空着的地块补成体量。
       做法是对每个 6×6 格（180 m）区块先判「整块是否可建」，
       再在块内随机撒 1–3 个体量；比逐点严格判四角宽松得多，
       OSM 在重庆只覆盖 2 %，靠这一层才有街区体量。 */
    for (let cy0 = 0; cy0 + 6 <= MAP_H; cy0 += 6) {
      for (let cx0 = 0; cx0 + 6 <= MAP_W; cx0 += 6) {
        const district = districtOf(map.dist, cx0 + 3, cy0 + 3);
        if (!district) continue;
        // 整块可建率：陆地、非路、非绿
        let usable = 0;
        for (let j = 0; j < 6; j++) {
          for (let i = 0; i < 6; i++) {
            const k = (cy0 + j) * MAP_W + (cx0 + i);
            if (map.cells[k] === CELL_LAND && !map.road[k] && !map.green[k]) usable++;
          }
        }
        if (usable < 18) continue;                  // 半块以上可建
        const density = district.density === undefined ? 0.5 : district.density;
        const tries = Math.round((usable / 36) * density * 3.0);
        for (let t = 0; t < tries; t++) {
          if (rng() > density) continue;
          const gx = WORLD_MIN_X + (cx0 + rng() * 6) * CELL;
          const gz = WORLD_MIN_Z + (cy0 + rng() * 6) * CELL;
          if (!inBounds(gx, gz, 14)) continue;
          push(gx, gz, 1, 0, 0, 1, 7 + rng() * 6, 6 + rng() * 5, district, false);
        }
      }
    }
    return generated;
  }

  const infillRejects = { bounds: 0, notLand: 0, onRoad: 0, onGreen: 0, corner: 0, overlap: 0 };
  const infillBuildings = buildStreetInfill();
  infillRejects.generated = infillBuildings.length;
  for (const building of infillBuildings) map.buildings.push(building);

  /* ---------------- 索引：建筑 / 道路 / 绿地 ---------------- */
  const buildingsByChunk = new Map();
  for (const building of map.buildings) {
    let sx = 0, sz = 0;
    for (const [x, z] of building.outline) { sx += x; sz += z; }
    const n = building.outline.length || 1;
    const cx = sx / n, cz = sz / n;
    const key = chunkKeyAtWorld(cx, cz);
    let list = buildingsByChunk.get(key);
    if (!list) buildingsByChunk.set(key, list = []);
    list.push(building);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    for (const [x, z] of building.outline) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      const y = terrainHeightAt(x, z);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    if (maxX - minX < 2 || maxZ - minZ < 2) continue;
    const base = Math.max(maxY, minY + 0.1);
    const top = base + building.heightMeters;
    buildingHeights.push({ x: cx, z: cz, h: building.heightMeters });
    colliders.push({
      x: cx, z: cz, hw: (maxX - minX) / 2, hd: (maxZ - minZ) / 2,
      h: top, baseY: Math.min(minY, base - 6),
    });
  }

  const roadsByChunk = new Map();
  for (const road of map.roads) {
    if (road.highway === 'construction' || road.highway === 'proposed'
      || road.highway === 'platform' || road.highway === 'corridor'
      || road.highway === 'elevator' || road.highway === 'ladder') continue;
    const pts = road.centerline;
    for (let i = 1; i < pts.length; i++) {
      const mx = (pts[i - 1][0] + pts[i][0]) / 2;
      const mz = (pts[i - 1][1] + pts[i][1]) / 2;
      const key = chunkKeyAtWorld(mx, mz);
      let list = roadsByChunk.get(key);
      if (!list) roadsByChunk.set(key, list = []);
      list.push({ road, a: pts[i - 1], b: pts[i] });
    }
  }

  /* 铁路 / 单轨 / 地铁：按块索引。地面线铺设轨道，高架线生成桥梁 + 支柱，
     地下线只在站体附近露出（这里先跳过，避免在街面上画出看不见的隧道）。 */
  /* ---------------- 路口索引 ----------------
     斑马线必须画在真实岔口上。OSM 把路口两侧的 way 拆开，共享节点即路口；
     一个 2.5 m 量化格里出现 ≥3 条不同 way，说明这里确实是个岔口。
     每条 way 在该格里记录「远离路口」的方向，用来把斑马线推到各自的进口道上。 */
  const junctionByChunk = new Map();
  {
    const QUANT = 2.5;
    const buckets = new Map();
    for (const road of map.roads) {
      if (road.tunnel || road.bridge) continue;
      const hw = road.highway;
      if (hw === 'footway' || hw === 'steps' || hw === 'path' || hw === 'cycleway'
        || hw === 'track' || hw === 'corridor' || hw === 'elevator') continue;
      const pts = road.centerline;
      if (!pts || pts.length < 2) continue;
      const width = Math.max(2.2, road.widthMeters || 4);
      for (let i = 0; i < pts.length; i++) {
        const x = pts[i][0], z = pts[i][1];
        const key = Math.round(x / QUANT) * 300007 + Math.round(z / QUANT);
        let b = buckets.get(key);
        if (!b) buckets.set(key, b = { sx: 0, sz: 0, n: 0, ways: new Map() });
        b.sx += x; b.sz += z; b.n++;
        if (!b.ways.has(road.id)) b.ways.set(road.id, { pts, i, width, hw });
      }
    }
    for (const b of buckets.values()) {
      if (b.ways.size < 3 || b.n < 3) continue;
      const jx = b.sx / b.n, jz = b.sz / b.n;
      const legs = [];
      for (const w of b.ways.values()) {
        if (legs.length >= 4) break;
        const pts = w.pts, i = w.i;
        // 取离路口中心更远的那个相邻点，得到「从路口往外」的方向
        let best = null, bestD = -1;
        for (const k of [i - 1, i + 1]) {
          const q = pts[k];
          if (!q) continue;
          const d = Math.hypot(q[0] - jx, q[1] - jz);
          if (d > bestD) { bestD = d; best = q; }
        }
        if (!best || bestD < 0.5) continue;
        const dx = (best[0] - jx) / bestD, dz = (best[1] - jz) / bestD;
        legs.push({ dx, dz, width: w.width });
      }
      if (legs.length < 2) continue;
      const key = chunkKeyAtWorld(jx, jz);
      let list = junctionByChunk.get(key);
      if (!list) junctionByChunk.set(key, list = []);
      list.push({ x: jx, z: jz, legs });
    }
  }

  /* ---------------- 架空线 ----------------
     重庆老城的电线是街景的一部分：一根水泥杆 + 两根导线，
     沿路每 26 m 一档。按 way 连续布点，避免每个 24 m 子段各自生成
     一组杆子、在中缝处断线。 */
  const polesByChunk = new Map();
  {
    const POLE_ROADS = new Set(['residential', 'service', 'tertiary', 'tertiary_link',
      'unclassified', 'living_street', 'secondary', 'secondary_link']);
    for (const road of map.roads) {
      if (road.tunnel || road.bridge) continue;
      if (!POLE_ROADS.has(road.highway)) continue;
      const width = Math.max(2.2, road.widthMeters || 4);
      if (width > 16) continue;
      const pts = road.centerline;
      if (!pts || pts.length < 2) continue;
      let idHash = 2166136261;
      for (const ch of String(road.id)) idHash = Math.imul(idHash ^ ch.charCodeAt(0), 16777619) >>> 0;
      const side = (idHash & 1) ? 1 : -1;
      const off = width / 2 + 1.3;
      let prev = null;
      let carry = 0;
      for (let i = 1; i < pts.length; i++) {
        const ax = pts[i - 1][0], az = pts[i - 1][1];
        const bx = pts[i][0], bz = pts[i][1];
        const segLen = Math.hypot(bx - ax, bz - az);
        if (segLen < 1) continue;
        const ux = (bx - ax) / segLen, uz = (bz - az) / segLen;
        const lx = -uz * off * side, lz = ux * off * side;
        let d = carry;
        while (d <= segLen) {
          const t = d / segLen;
          const px = ax + (bx - ax) * t + lx;
          const pz = az + (bz - az) * t + lz;
          const gy = terrainHeightAt(px, pz);
          const h = 8.0 + ((idHash >>> 3) % 5) * 0.22;
          const key = chunkKeyAtWorld(px, pz);
          let list = polesByChunk.get(key);
          if (!list) polesByChunk.set(key, list = []);
          list.push({ px, pz, gy, h, wireTo: prev });
          prev = { x: px, z: pz, y: gy + h };
          d += 26;
        }
        carry = d - segLen;
      }
    }
  }

  /* ---------------- 行道树 ----------------
     OSM 在这一片几乎没有 leisure=park / landuse=grass 的多边形，
     只按 landcover 种树的结果是「整座城没有一棵树」。
     真实重庆的街树是密集的：沿车行道两侧 20 m 一棵。
     这里按 way 连续布点，落在人行道外沿 1.8 m 处。 */
  const streetTreesByChunk = new Map();
  {
    const TREE_ROADS = new Set(['residential', 'tertiary', 'tertiary_link', 'secondary',
      'secondary_link', 'primary', 'primary_link', 'unclassified', 'living_street']);
    for (const road of map.roads) {
      if (road.tunnel || road.bridge || road.highway === 'steps') continue;
      if (!TREE_ROADS.has(road.highway)) continue;
      const width = Math.max(2.2, road.widthMeters || 4);
      if (width < 4.5) continue;
      const pts = road.centerline;
      if (!pts || pts.length < 2) continue;
      let idHash = 2166136261;
      for (const ch of String(road.id)) idHash = Math.imul(idHash ^ ch.charCodeAt(0), 16777619) >>> 0;
      const side = (idHash & 2) ? 1 : -1;
      const off = width / 2 + 1.8;
      let carry = 0;
      for (let i = 1; i < pts.length; i++) {
        const ax = pts[i - 1][0], az = pts[i - 1][1];
        const bx = pts[i][0], bz = pts[i][1];
        const segLen = Math.hypot(bx - ax, bz - az);
        if (segLen < 1) continue;
        const ux = (bx - ax) / segLen, uz = (bz - az) / segLen;
        const lx = -uz * off * side, lz = ux * off * side;
        let d = carry;
        while (d <= segLen) {
          const t = d / segLen;
          const px = ax + (bx - ax) * t + lx;
          const pz = az + (bz - az) * t + lz;
          // 只种在人行道够宽、且地面不是水面的地方
          const cx = Math.floor((px - WORLD_MIN_X) / CELL);
          const cy = Math.floor((pz - WORLD_MIN_Z) / CELL);
          if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) { d += 28; continue; }
          if (map.cells[cy * MAP_W + cx] === CELL_WATER) { d += 28; continue; }
          const hkey = (idHash ^ Math.round(px * 7.3) ^ Math.round(pz * 3.1)) >>> 0;
          if ((hkey & 3) !== 0) {
            const key = chunkKeyAtWorld(px, pz);
            let list = streetTreesByChunk.get(key);
            if (!list) streetTreesByChunk.set(key, list = []);
            list.push({ x: px, z: pz, hash: hkey });
          }
          d += 28;
        }
        carry = d - segLen;
      }
    }
  }

  const railByChunk = new Map();
  for (const line of map.railways || []) {
    if (line.tunnel || line.layer < 0) continue;
    const pts = line.centerline;
    if (!pts || pts.length < 2) continue;
    for (let i = 1; i < pts.length; i++) {
      const mx = (pts[i - 1][0] + pts[i][0]) / 2;
      const mz = (pts[i - 1][1] + pts[i][1]) / 2;
      const key = chunkKeyAtWorld(mx, mz);
      let list = railByChunk.get(key);
      if (!list) railByChunk.set(key, list = []);
      list.push({ line, a: pts[i - 1], b: pts[i] });
    }
  }

  /* 只给真正「能走进去的绿」上色：公园 / 花园 / 草地 / 林地。
     landuse:residential / commercial / industrial 也是 landcover，
     但它们是街区而不是草坪，刷绿会让整片城区变成草地（滨江那条宽绿带就是这个来的）。 */
  const GREEN_KINDS = /leisure:(park|garden|playground|nature_reserve)|landuse:(grass|meadow|forest|orchard|vineyard|cemetery|recreation_ground|village_green)/;

  const greenByChunk = new Map();
  for (const feature of map.landcover) {
    let sx = 0, sz = 0;
    for (const [x, z] of feature.outline) { sx += x; sz += z; }
    const n = feature.outline.length || 1;
    const key = chunkKeyAtWorld(sx / n, sz / n);
    let list = greenByChunk.get(key);
    if (!list) greenByChunk.set(key, list = []);
    list.push(feature);
  }

  /* ---------------- 水系（整张合并网格） ---------------- */
  const waterBuilder = new GeoBuilder();
  const waterColor = hexToLinear('#1d3d5c');
  for (const feature of map.water) {
    for (const polygon of feature.polygons || []) {
      const ring = polygon.outer;
      if (!ring || ring.length < 4) continue;
      const contour = ring.slice(0, -1).map(([x, z]) => new THREE.Vector2(x, -z));
      let faces = [];
      try { faces = THREE.ShapeUtils.triangulateShape(contour, []); } catch { faces = []; }
      const base = waterBuilder.count;
      for (const p of contour) {
        waterBuilder.vertex(p.x, 0.12, -p.y, 0, 1, 0, p.x * 0.01, p.y * 0.01, waterColor);
      }
      for (const face of faces) waterBuilder.triangle(base + face[0], base + face[2], base + face[1]);
    }
  }
  const waterGeo = waterBuilder.build();
  if (waterGeo) {
    const water = new THREE.Mesh(waterGeo, matWater);
    water.name = 'Water';
    water.receiveShadow = false;
    group.add(water);
  }

  /* ---------------- 地标 ---------------- */
  function landmarkMesh(landmark) {
    const g = new GeoBuilder();
    const x = landmark.x, z = landmark.z;
    const y = terrainHeightAt(x, z);
    const d = DISTRICTS.find((district) => district.id === landmark.district);
    const color = d ? d.neon : '#3df0ff';
    const wall = d ? d.wall[0] : '#7a708a';
    let height = 18;
    switch (landmark.kind) {
      case 'hq': height = 120; addBox(g, x, y + height / 2, z, 28, height, 24, wall, 4); addBox(g, x, y + height + 2, z, 20, 4, 18, color); break;
      case 'transmitter': height = 64; addCylinder(g, x, y, z, 3, height, '#8b919b', 8); addBox(g, x, y + height, z, 14, 1.2, 14, color); break;
      case 'hospital': height = 34; addBox(g, x, y + height / 2, z, 34, height, 26, '#a9b6bf', 3); addBox(g, x, y + 9, z, 35, 2, 27, '#6bffc4'); break;
      case 'police': height = 22; addBox(g, x, y + height / 2, z, 26, height, 20, '#5c6d84', 3); addBox(g, x, y + height + 1, z, 10, 2, 8, '#4f9dff'); break;
      case 'market': addBox(g, x, y + 2, z, 34, 4, 18, '#8a5a3a'); addBox(g, x, y + 5, z, 36, 0.5, 20, '#ff8a3d'); break;
      case 'press': height = 12; addBox(g, x, y + height / 2, z, 22, height, 18, '#7a5a3e', 2); break;
      case 'safehouse': height = 14; addBox(g, x, y + height / 2, z, 20, height, 16, '#7c5548', 2); addBox(g, x, y + height + 1, z, 22, 2, 18, '#ffd23d'); break;
      case 'club': height = 18; addBox(g, x, y + height / 2, z, 24, height, 20, '#3c324a', 3); addBox(g, x, y + height + 1.5, z, 18, 3, 14, '#ff6bd6'); break;
      case 'apartment': height = 72; addBox(g, x, y + height / 2, z, 22, height, 18, '#786d8a', 4); addBox(g, x, y + height + 1, z, 14, 2, 12, '#3df0ff'); break;
      case 'ropeway': height = 26; addBox(g, x, y + 4, z, 22, 8, 16, '#8f97a2', 2); addCylinder(g, x + 9, y, z, 1.2, 26, '#8b919b', 6); addBox(g, x + 4, y + 12, z, 12, 0.4, 0.4, '#c9342d'); break;
      case 'depot': height = 16; addBox(g, x, y + height / 2, z, 40, height, 28, '#5c564a', 3); break;
      case 'hangar': height = 22; addBox(g, x, y + height / 2, z, 52, height, 34, '#8d959d', 4); addBox(g, x, y + height + 1, z, 54, 2, 36, '#3df0ff'); break;
      case 'archive': height = 28; addBox(g, x, y + height / 2, z, 30, height, 22, '#667785', 3); break;
      case 'coastguard': height = 42; addCylinder(g, x, y, z, 2.4, height, '#9aa3ae', 8); addBox(g, x, y + height, z, 8, 2, 8, '#4f9dff'); break;
      case 'studio': height = 18; addBox(g, x, y + height / 2, z, 42, height, 26, '#6b5f52', 3); addBox(g, x, y + height + 1, z, 44, 1.2, 28, '#c45bff'); break;
      case 'wugong': height = 10; addBox(g, x, y + height / 2, z, 18, height, 14, '#5c554a', 2); addCylinder(g, x, y + height, z, 5, 3, '#ffd23d', 8); break;
      case 'gates': height = 12; addBox(g, x - 8, y + height / 2, z, 3, height, 3, '#3df0ff'); addBox(g, x + 8, y + height / 2, z, 3, height, 3, '#3df0ff'); addBox(g, x, y + height, z, 20, 1.2, 1.2, '#3df0ff'); break;
      default: height = 16; addBox(g, x, y + height / 2, z, 24, height, 20, wall, 3);
    }
    const geo = g.build();
    if (!geo) return null;
    const mesh = new THREE.Mesh(geo, matProp);
    mesh.name = `Landmark:${landmark.id}`;
    mesh.position.set(0, 0, 0);
    group.add(mesh);
    colliders.push({ x, z, hw: 14, hd: 12, h: y + height, baseY: y - 2 });
    return { mesh, y, height };
  }

  for (const landmark of LANDMARKS) {
    const built = landmarkMesh(landmark);
    landmarks[landmark.id] = {
      x: landmark.x, z: landmark.z,
      y: built ? built.y : terrainHeightAt(landmark.x, landmark.z),
      mesh: built ? built.mesh : null,
      name: landmark.name, kind: landmark.kind,
    };
  }

  /* ---------------- 块几何 ---------------- */
  const chunkMaterials = { ground: matGround, road: matRoad, building: matBuilding, prop: matProp };

  const urbanLinear = hexToLinear('#767b7e');
  /* 绿地色：压暗去饱和，避免正午下变成一条发光的荧光草皮。 */
  const greenLinear = hexToLinear('#4e5c44');
  const riverBedLinear = hexToLinear('#1d3d5c');
  const tintCache = new Map();

  function addTerrainChunk(builder, cx0, cy0, cx1, cy1) {
    const nx = CHUNK_CELLS * TERRAIN_SUBDIV + 1;
    const nz = CHUNK_CELLS * TERRAIN_SUBDIV + 1;
    const originX = WORLD_MIN_X + cx0 * CELL;
    const originZ = WORLD_MIN_Z + cy0 * CELL;
    const step = CELL / TERRAIN_SUBDIV;
    const ids = new Int32Array(nx * nz).fill(-1);
    const heights = new Float32Array(nx * nz);
    for (let j = 0; j < nz; j++) {
      const z = originZ + j * step;
      for (let i = 0; i < nx; i++) {
        const x = originX + i * step;
        heights[j * nx + i] = terrainHeightAt(x, z);
      }
    }
    for (let j = 0; j < nz; j++) {
      const z = originZ + j * step;
      for (let i = 0; i < nx; i++) {
        const x = originX + i * step;
        const hL = heights[j * nx + Math.max(0, i - 1)];
        const hR = heights[j * nx + Math.min(nx - 1, i + 1)];
        const hU = heights[Math.max(0, j - 1) * nx + i];
        const hD = heights[Math.min(nz - 1, j + 1) * nx + i];
        const nxv = (hL - hR) / (2 * step);
        const nzv = (hU - hD) / (2 * step);
        const len = Math.hypot(nxv, 1, nzv);
        const cellX = clamp(cx0 + Math.floor(i / TERRAIN_SUBDIV), 0, MAP_W - 1);
        const cellY = clamp(cy0 + Math.floor(j / TERRAIN_SUBDIV), 0, MAP_H - 1);
        const d = districtOf(map.dist, cellX, cellY);
        const h = heights[j * nx + i];
        let color;
        if (map.cells[cellY * MAP_W + cellX] === CELL_WATER) {
          // OSM 水面多边形不会严丝合缝盖满所有水域栅格；露出来的河床必须读作江水，
          // 否则江面就成了大片浅灰地形。
          color = riverBedLinear;
        } else if (map.green[cellY * MAP_W + cellX]) color = greenLinear;
        else {
          color = tintCache.get(d);
          if (!color) {
            const tint = d ? hexToLinear(d.fill) : hexToLinear('#7a8078');
            color = [urbanLinear[0] * 0.88 + tint[0] * 0.12,
              urbanLinear[1] * 0.88 + tint[1] * 0.12,
              urbanLinear[2] * 0.88 + tint[2] * 0.12];
            tintCache.set(d, color);
          }
        }
        /* 高程分层：江谷冷、山腰暖、山顶偏雾。
           只有 ±10% 的明度抖动时，整片地形读起来是一张平板；
           按 0–300 m 分三段上色（体量参考：河口 0 m、台地 116 m、山顶 267 m）。 */
        // 坡度压暗：与太阳角度无关的「结构阴影」。
        // 7° 的缓坡在正午几乎同亮度，按坡度给 0.72–1.0 的乘数后，
        // 谷/脊/台地的分界立刻读得出来。
        /* 低频色斑：整片地面同一种灰时，7° 的坡在屏幕上完全读不出体积。
           sin 组合（非随机）保证确定性，幅度 ±6%。 */
        const patch = Math.sin(x * 0.0127 + z * 0.0091) * Math.sin(z * 0.0173 - x * 0.0061);
        /* 铺装斑驳：平地（slopeK 恒为 1）上原本只有 ±6% 的极低频起伏，
           在 55 m 的俯视角里就是一整块灰色纸板。叠两组 20–90 m 周期的
           sin 组合（确定性），把「混凝土地坪 / 磨损补丁 / 泥土」的层次读出来。 */
        const mottle = Math.sin(x * 0.031 + z * 0.019) * Math.sin(z * 0.043 - x * 0.023) * 0.62
          + Math.sin(x * 0.0107 - z * 0.0089) * 0.38;
        const slopeK = clamp(1 - Math.hypot(nxv, nzv) * 2.6, 0.72, 1.0)
          * (1 + patch * 0.06) * (1 + mottle * 0.085);
        /* 高程分层只调**明度**，不调色相。
           上一版山腰给了 R/B ≈ 1.2 的暖偏，乘上本就很暖的地表底色后，
           整片街区内院被染成沙漠色（截图里那块卡其色地面就是这么来的）。
           重庆的城区地面是中性混凝土灰，冷暖只允许在 ±4% 内做微调。 */
        const tElev = clamp(h / 260, 0, 1);
        const bright = 0.80 + 0.26 * tElev;
        const cool = 0.02 * (1 - tElev);          // 江谷微微偏冷，山顶中性
        const elevR = bright - cool;
        const elevG = bright;
        const elevB = bright + cool * 1.5;
        // 必须新建数组：color 可能是 tintCache / hexToLinear 缓存的同一个对象，
        // 原地相乘会把缓存本身改掉，之后的格子全部继承第一次的高程色调。
        color = [color[0] * elevR * slopeK, color[1] * elevG * slopeK, color[2] * elevB * slopeK];
        ids[j * nx + i] = builder.vertex(x, h, z, nxv / len, 1 / len, nzv / len,
          x / 9, z / 9, color);
      }
    }
    for (let j = 0; j < nz - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = ids[j * nx + i], b = ids[j * nx + i + 1];
        const c = ids[(j + 1) * nx + i], d = ids[(j + 1) * nx + i + 1];
        // 对角线必须是 a–d：terrainHeightAt 也按 (a,c,b)/(b,c,d) 切分，
        // 换一条对角线会让渲染坡面比查询高度高出几十厘米，沥青直接被地形盖住。
        builder.triangle(a, c, b);
        builder.triangle(b, c, d);
      }
    }
  }

  function addRoadRibbon(builder, a, b, width, colorHex, lift, road) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return;
    const nx = -dz / len, nz = dx / len;
    const hw = width / 2;
    const color = hexToLinear(colorHex);
    const ax = a[0], az = a[1], bx = b[0], bz = b[1];
    // 每个角按自己的地面取高：横坡上整条路面不能只用中线的两个高程，
    // 否则上坡侧的地形会直接盖住沥青（surfaceHeightAt 语义也是「脚下地形 + 抬升」）。
    const liftY = lift + (road.bridge ? 0.06 : 0);
    const ayL = terrainHeightAt(ax + nx * hw, az + nz * hw) + liftY;
    const ayR = terrainHeightAt(ax - nx * hw, az - nz * hw) + liftY;
    const byR = terrainHeightAt(bx - nx * hw, bz - nz * hw) + liftY;
    const byL = terrainHeightAt(bx + nx * hw, bz + nz * hw) + liftY;
    const base = builder.count;
    const uW = width / 4, vL = len / 4;
    builder.vertex(ax + nx * hw, ayL, az + nz * hw, 0, 1, 0, 0, 0, color);
    builder.vertex(ax - nx * hw, ayR, az - nz * hw, 0, 1, 0, uW, 0, color);
    builder.vertex(bx - nx * hw, byR, bz - nz * hw, 0, 1, 0, uW, vL, color);
    builder.vertex(bx + nx * hw, byL, bz + nz * hw, 0, 1, 0, 0, vL, color);
    builder.quad(base, base + 3, base + 2, base + 1);
    if (road.bridge && road.highway !== 'footway') {
      for (const side of [1, -1]) {
        const ox = nx * (hw - 0.25) * side, oz = nz * (hw - 0.25) * side;
        const r0 = builder.count;
        const rail = hexToLinear('#9aa0a6');
        const ray = side > 0 ? ayL : ayR;
        const rby = side > 0 ? byL : byR;
        builder.vertex(ax + ox, ray + 0.05, az + oz, -nx * side, 0, -nz * side, 0, 0, rail);
        builder.vertex(bx + ox, rby + 0.05, bz + oz, -nx * side, 0, -nz * side, 1, 0, rail);
        builder.vertex(bx + ox, rby + 1.25, bz + oz, -nx * side, 0, -nz * side, 1, 1, rail);
        builder.vertex(ax + ox, ray + 1.25, az + oz, -nx * side, 0, -nz * side, 0, 1, rail);
        builder.quad(r0, r0 + 1, r0 + 2, r0 + 3);
      }
      /* 桥墩 + 梁底：只有护栏的桥面从侧面看是一条悬空的飘带。
         沿跨向两侧各下一根矩形柱到地面，梁底再补一条浅色腹板。 */
      const rail = hexToLinear('#8d9299');
      for (const side of [1, -1]) {
        const ox = nx * (hw - 0.6) * side, oz = nz * (hw - 0.6) * side;
        const px = ax + ox, pz = az + oz;
        const deckY = side > 0 ? ayL : ayR;
        const groundY = terrainHeightAt(px, pz);
        const drop = deckY - groundY;
        if (drop < 2.2) continue;
        const w = 0.7;
        const p0 = builder.count;
        // 四棱柱：绕 y 轴四个面
        const cs = [[-w, -w], [w, -w], [w, w], [-w, w]];
        for (let k = 0; k < 4; k++) {
          const [x0, z0] = cs[k], [x1, z1] = cs[(k + 1) % 4];
          const base = builder.count;
          builder.vertex(px + x0, groundY - 0.4, pz + z0, 0, 0, 1, 0, 0, rail);
          builder.vertex(px + x1, groundY - 0.4, pz + z1, 0, 0, 1, 1, 0, rail);
          builder.vertex(px + x1, deckY, pz + z1, 0, 0, 1, 1, 1, rail);
          builder.vertex(px + x0, deckY, pz + z0, 0, 0, 1, 0, 1, rail);
          builder.quad(base, base + 1, base + 2, base + 3);
        }
        void p0;
      }
      // 梁底腹板：从两侧护栏底拉一条到桥面下 1.1 m，侧视不再是纸片
      const soffit = hexToLinear('#6f747a');
      for (const side of [1, -1]) {
        const ox = nx * hw * side, oz = nz * hw * side;
        const s0 = builder.count;
        const ray = (side > 0 ? ayL : ayR) - 1.15;
        const rby = (side > 0 ? byL : byR) - 1.15;
        builder.vertex(ax + ox, ray, az + oz, -nx * side, 0, -nz * side, 0, 0, soffit);
        builder.vertex(bx + ox, rby, bz + oz, -nx * side, 0, -nz * side, 1, 0, soffit);
        builder.vertex(bx + ox, rby + 1.15, bz + oz, -nx * side, 0, -nz * side, 1, 1, soffit);
        builder.vertex(ax + ox, ray + 1.15, az + oz, -nx * side, 0, -nz * side, 0, 1, soffit);
        builder.quad(s0, s0 + 1, s0 + 2, s0 + 3);
      }
    }
  }

  function addSidewalkRibbons(builder, curbBuilder, a, b, roadWidth, walkWidth, colorHex, road) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return;
    const nx = -dz / len, nz = dx / len;
    const inner = roadWidth / 2, outer = inner + walkWidth;
    const color = hexToLinear(colorHex);
    const curb = hexToLinear('#8a877f');
    for (const side of [1, -1]) {
      const ax = a[0] + nx * inner * side, az = a[1] + nz * inner * side;
      const bx = b[0] + nx * inner * side, bz = b[1] + nz * inner * side;
      const ox = a[0] + nx * outer * side, oz = a[1] + nz * outer * side;
      const px = b[0] + nx * outer * side, pz = b[1] + nz * outer * side;
      // 同样按各自角点取高：人行道跨在坡上时，只用中线高程会一半埋进地里。
      const ai = terrainHeightAt(ax, az) + WALK_LIFT_LOCAL;
      const ao = terrainHeightAt(ox, oz) + WALK_LIFT_LOCAL;
      const bo = terrainHeightAt(px, pz) + WALK_LIFT_LOCAL;
      const bi = terrainHeightAt(bx, bz) + WALK_LIFT_LOCAL;
      /* 人行道也进 ground 缓冲（省一个 draw call），但地形贴图是按 9 m 平铺的，
         直接沿用就会把 1 m 见方的铺装板放大成 9 m 的色斑。
         这里单独用 1.6 m 的平铺尺度：颗粒密度立刻变成「可以踩的板」，
         与旁边粗颗粒的地表拉开材质层次。 */
      const base = builder.count;
      const uW = walkWidth / 1.6, vL = len / 1.6;
      builder.vertex(ax, ai, az, 0, 1, 0, 0, 0, color);
      builder.vertex(ox, ao, oz, 0, 1, 0, uW, 0, color);
      builder.vertex(px, bo, pz, 0, 1, 0, uW, vL, color);
      builder.vertex(bx, bi, bz, 0, 1, 0, 0, vL, color);
      if (side > 0) builder.quad(base, base + 1, base + 2, base + 3);
      else builder.quad(base, base + 3, base + 2, base + 1);
      // 路缘石：从沥青面抬到人行道面，正面朝车道。进 prop（无贴图、只吃顶点色），
      // 人行道本身进 ground（石板贴图），这样两者都不会被沥青贴图染成同一条黑带。
      if (curbBuilder) {
        const r0 = curbBuilder.count;
        const roadAy = terrainHeightAt(ax, az) + ROAD_LIFT;
        const roadBy = terrainHeightAt(bx, bz) + ROAD_LIFT;
        curbBuilder.vertex(ax, roadAy, az, -nx * side, 0, -nz * side, 0, 0, curb);
        curbBuilder.vertex(bx, roadBy, bz, -nx * side, 0, -nz * side, 1, 0, curb);
        curbBuilder.vertex(bx, bi, bz, -nx * side, 0, -nz * side, 1, 1, curb);
        curbBuilder.vertex(ax, ai, az, -nx * side, 0, -nz * side, 0, 1, curb);
        curbBuilder.quad(r0, r0 + 1, r0 + 2, r0 + 3);
      }
    }
  }

  /** 一条与路面平行的细带（车道线 / 边线）。offset 为相对中线的横向米数。 */
  function addStripe(builder, a, b, nx, nz, offset, half, color) {
    const liftY = ROAD_LIFT + 0.035;
    const axL = a[0] + nx * (offset + half), azL = a[1] + nz * (offset + half);
    const axR = a[0] + nx * (offset - half), azR = a[1] + nz * (offset - half);
    const bxL = b[0] + nx * (offset + half), bzL = b[1] + nz * (offset + half);
    const bxR = b[0] + nx * (offset - half), bzR = b[1] + nz * (offset - half);
    const p = builder.count;
    builder.vertex(axL, terrainHeightAt(axL, azL) + liftY, azL, 0, 1, 0, 0, 0, color);
    builder.vertex(axR, terrainHeightAt(axR, azR) + liftY, azR, 0, 1, 0, 0, 1, color);
    builder.vertex(bxR, terrainHeightAt(bxR, bzR) + liftY, bzR, 0, 1, 0, 1, 1, color);
    builder.vertex(bxL, terrainHeightAt(bxL, bzL) + liftY, bzL, 0, 1, 0, 1, 0, color);
    builder.quad(p, p + 3, p + 2, p + 1);
  }

  /**
   * 车道标线：白边线 + 中央双黄 + 车道虚线。
   *
   * 只在路面子段（≤24 m）内绘制：长直线一次画完，虚线按 8 m 周期在该子段内均匀排布
   * （24 m = 3 个整周期，相位不会错位），避免逐 6 m 切段把三角形翻几倍。
   */
  function addRoadMarkings(builder, a, b, width, road) {
    if (road.bridge || road.tunnel) return;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 4) return;
    const nx = -dz / len, nz = dx / len;
    const halfW = width / 2;
    const lanes = Math.max(2, Math.min(8, Math.round(Number(road.lanes) || 2)));
    const white = hexToLinear('#9a988f');
    const yellow = hexToLinear('#8a7638');
    const major = CENTER_LINE_ROADS.has(road.highway);

    if (major && width >= 7) {
      addStripe(builder, a, b, nx, nz, halfW - 0.34, 0.055, white);
      addStripe(builder, a, b, nx, nz, -(halfW - 0.34), 0.055, white);
    }
    if (major) {
      if (width >= 9) {
        addStripe(builder, a, b, nx, nz, 0.10, 0.04, yellow);
        addStripe(builder, a, b, nx, nz, -0.10, 0.04, yellow);
      } else {
        addStripe(builder, a, b, nx, nz, 0, 0.045, yellow);
      }
    }
    if (lanes <= 2 || width < 9) return;

    const perSide = lanes / 2;
    const cycle = 8, dash = 3;
    for (let s = 0; s < 2; s++) {
      const sign = s ? -1 : 1;
      for (let i = 1; i < perSide; i++) {
        const off = sign * (halfW * (i / perSide));
        for (let d = 0; d + dash <= len + 1e-6; d += cycle) {
          const t0 = d / len, t1 = Math.min(1, (d + dash) / len);
          const pa = [a[0] + dx * t0, a[1] + dz * t0];
          const pb = [a[0] + dx * t1, a[1] + dz * t1];
          addStripe(builder, pa, pb, nx, nz, off, 0.055, white);
        }
      }
    }
  }

  /**
   * 斑马线 + 停止线。
   * 每条进口道各画一幅，位置在路口外沿 width/2 + 2 m 处，
   * 条形垂直于行进方向。这是「这里是路口」最省三角形也最有效的信号。
   */
  function addCrosswalks(builder, j) {
    const white = hexToLinear('#8f8d84');
    const lift = ROAD_LIFT + 0.038;
    for (const leg of j.legs) {
      const dx = leg.dx, dz = leg.dz;
      const px = -dz, pz = dx;                 // 横向单位向量
      const span = Math.min(leg.width - 1.0, 13);
      if (span < 3.2) continue;
      const bars = Math.max(3, Math.min(11, Math.floor(span / 1.25)));
      const gapM = span / bars;
      const across = 2.6;                      // 沿行进方向的条带总宽
      const dist = Math.max(4.2, leg.width * 0.5 + 2.0);
      const cx = j.x + dx * dist, cz = j.z + dz * dist;
      const bw = Math.min(0.55, gapM * 0.46);
      for (let k = 0; k < bars; k++) {
        const o = -span / 2 + gapM * (k + 0.5);
        const c0x = cx + px * (o - bw) - dx * across * 0.5;
        const c0z = cz + pz * (o - bw) - dz * across * 0.5;
        const c1x = cx + px * (o + bw) - dx * across * 0.5;
        const c1z = cz + pz * (o + bw) - dz * across * 0.5;
        const c2x = cx + px * (o + bw) + dx * across * 0.5;
        const c2z = cz + pz * (o + bw) + dz * across * 0.5;
        const c3x = cx + px * (o - bw) + dx * across * 0.5;
        const c3z = cz + pz * (o - bw) + dz * across * 0.5;
        const b = builder.count;
        builder.vertex(c0x, terrainHeightAt(c0x, c0z) + lift, c0z, 0, 1, 0, 0, 0, white);
        builder.vertex(c1x, terrainHeightAt(c1x, c1z) + lift, c1z, 0, 1, 0, 1, 0, white);
        builder.vertex(c2x, terrainHeightAt(c2x, c2z) + lift, c2z, 0, 1, 0, 1, 1, white);
        builder.vertex(c3x, terrainHeightAt(c3x, c3z) + lift, c3z, 0, 1, 0, 0, 1, white);
        builder.quad(b, b + 3, b + 2, b + 1);
      }
      // 停止线：贴斑马线靠路口一侧，占半幅（右侧通行）
      const sx = cx - dx * (across * 0.5 + 0.55), sz = cz - dz * (across * 0.5 + 0.55);
      const ln = leg.width * 0.5 - 0.9;
      if (ln > 0.8) {
        const r0x = sx + px * 0.35 - dx * 0.22, r0z = sz + pz * 0.35 - dz * 0.22;
        const r1x = sx + px * ln - dx * 0.22, r1z = sz + pz * ln - dz * 0.22;
        const r2x = sx + px * ln + dx * 0.22, r2z = sz + pz * ln + dz * 0.22;
        const r3x = sx + px * 0.35 + dx * 0.22, r3z = sz + pz * 0.35 + dz * 0.22;
        const b = builder.count;
        builder.vertex(r0x, terrainHeightAt(r0x, r0z) + lift, r0z, 0, 1, 0, 0, 0, white);
        builder.vertex(r1x, terrainHeightAt(r1x, r1z) + lift, r1z, 0, 1, 0, 1, 0, white);
        builder.vertex(r2x, terrainHeightAt(r2x, r2z) + lift, r2z, 0, 1, 0, 1, 1, white);
        builder.vertex(r3x, terrainHeightAt(r3x, r3z) + lift, r3z, 0, 1, 0, 0, 1, white);
        builder.quad(b, b + 3, b + 2, b + 1);
      }
    }
  }

  /** 一根电线杆 + 到上一杆的两根导线（带垂度）。 */
  function addPole(builder, p) {
    const wireCol = hexToLinear('#3c3b38');
    addCylinder(builder, p.px, p.gy - 0.6, p.pz, 0.13, p.h + 0.6, '#6d6b66', 5);
    const top = p.gy + p.h;
    if (!p.wireTo) return;
    const ax = p.wireTo.x, az = p.wireTo.z, ay = p.wireTo.y;
    const bx = p.px, bz = p.pz, by = top;
    const dash = Math.hypot(bx - ax, bz - az);
    if (dash < 1.5 || dash > 60) return;
    const sag = Math.min(1.0, dash * 0.03);
    const mx = (ax + bx) / 2, mz = (az + bz) / 2, my = (ay + by) / 2 - sag;
    for (const off of [-0.32, 0.32]) {
      const nx2 = -(bz - az) / dash * off, nz2 = (bx - ax) / dash * off;
      addWireSeg(builder, ax + nx2, ay, az + nz2, mx + nx2, my, mz + nz2, wireCol);
      addWireSeg(builder, mx + nx2, my, mz + nz2, bx + nx2, by, bz + nz2, wireCol);
    }
  }

  function addWireSeg(builder, x0, y0, z0, x1, y1, z1, col) {
    const dx = x1 - x0, dz = z1 - z0;
    const L = Math.hypot(dx, dz) || 1;
    const nx = -dz / L, nz = dx / L;
    const t = 0.045;
    const b = builder.count;
    builder.vertex(x0, y0 - t, z0, nx, 0, nz, 0, 0, col);
    builder.vertex(x1, y1 - t, z1, nx, 0, nz, 1, 0, col);
    builder.vertex(x1, y1 + t, z1, nx, 0, nz, 1, 1, col);
    builder.vertex(x0, y0 + t, z0, nx, 0, nz, 0, 1, col);
    builder.quad(b, b + 1, b + 2, b + 3);
  }

  /* ------------------------------------------------------------
     铁路 / 单轨
     · 地面线：道砟带 + 两条钢轨 + 枕木色
     · 高架线：混凝土箱梁 + 支柱（单轨 2 根柱、铁路 1 根粗柱）
     全部写进 prop 缓冲（纯顶点色），不新增 draw call。
     ------------------------------------------------------------ */
  const RAIL_COL = {
    ballast: '#585349',
    sleeper: '#6a5f52',
    // 钢轨顶面是磨光的：反照率不高，天光靠金属度抬；这里压到 #6e7378，
    // 否则在阳光直射下会变成一条刺眼的白楔子（上一版 #9aa0a4 就是这个毛病）。
    steel: '#6e7378',
    beam: '#9498a0',
    pier: '#a3a5a7',
  };

  function addRailSegment(propBuilder, a, b, line) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.6) return;
    const nx = -dz / len, nz = dx / len;
    const monorail = line.kind === 'monorail';
    const halfGauge = monorail ? 0.0 : 0.72;
    const deckHalf = monorail ? 1.5 : 2.6;
    const elevated = line.bridge || line.layer > 0;
    const surfaceY = (x, z) => terrainHeightAt(x, z);
    /* 高架净空：单轨/铁路在重庆普遍 10–14 m。
       关键：桥面高度必须按**沿线墩位**插值，而不是「每个顶点各自加固定抬升」——
       后者会让梁面沿坡面上下锯齿（每个顶点都贴着起伏的地面 +11.5 m）。
       这里用两端中点处的地面高程做线性插值，得到平顺的刚性梁。 */
    const clearance = monorail ? 11.5 : 12.5;
    const lift = elevated ? clearance + Math.max(0, line.layer) * 1.2 : 0.12;
    const midAx = a[0], midAz = a[1], midBx = b[0], midBz = b[1];
    const deckA = surfaceY(midAx, midAz) + lift;
    const deckB = surfaceY(midBx, midBz) + lift;
    const liftY = (x, z) => {
      if (!elevated) return surfaceY(x, z) + lift;
      // 沿 a→b 的投影参数，插值到刚性桥面
      const vx = b[0] - a[0], vz = b[1] - a[1];
      const l2 = vx * vx + vz * vz || 1;
      const t = clamp(((x - a[0]) * vx + (z - a[1]) * vz) / l2, 0, 1);
      return deckA + (deckB - deckA) * t;
    };

    const ballast = hexToLinear(RAIL_COL.ballast);
    const steel = hexToLinear(RAIL_COL.steel);

    // 道砟 / 箱梁顶面
    const p0 = propBuilder.count;
    const aL = [a[0] + nx * deckHalf, a[1] + nz * deckHalf];
    const aR = [a[0] - nx * deckHalf, a[1] - nz * deckHalf];
    const bL = [b[0] + nx * deckHalf, b[1] + nz * deckHalf];
    const bR = [b[0] - nx * deckHalf, b[1] - nz * deckHalf];
    const col = elevated ? hexToLinear(RAIL_COL.beam) : ballast;
    propBuilder.vertex(aL[0], liftY(aL[0], aL[1]), aL[1], 0, 1, 0, 0, 0, col);
    propBuilder.vertex(aR[0], liftY(aR[0], aR[1]), aR[1], 0, 1, 0, 1, 0, col);
    propBuilder.vertex(bR[0], liftY(bR[0], bR[1]), bR[1], 0, 1, 0, 1, 1, col);
    propBuilder.vertex(bL[0], liftY(bL[0], bL[1]), bL[1], 0, 1, 0, 0, 1, col);
    propBuilder.quad(p0, p0 + 3, p0 + 2, p0 + 1);

    // 钢轨（单轨只有一根导轨）
    const rails = monorail ? [0] : [-halfGauge, halfGauge];
    for (const off of rails) {
      const rh = 0.16;
      const s0 = propBuilder.count;
      const gx = nx * off, gz = nz * off;
      const ax2 = a[0] + gx, az2 = a[1] + gz;
      const bx2 = b[0] + gx, bz2 = b[1] + gz;
      const ay = liftY(ax2, az2) + 0.12;
      const by = liftY(bx2, bz2) + 0.12;
      propBuilder.vertex(ax2 + nx * rh, ay, az2 + nz * rh, 0, 1, 0, 0, 0, steel);
      propBuilder.vertex(ax2 - nx * rh, ay, az2 - nz * rh, 0, 1, 0, 1, 0, steel);
      propBuilder.vertex(bx2 - nx * rh, by, bz2 - nz * rh, 0, 1, 0, 1, 1, steel);
      propBuilder.vertex(bx2 + nx * rh, by, bz2 + nz * rh, 0, 1, 0, 0, 1, steel);
      propBuilder.quad(s0, s0 + 3, s0 + 2, s0 + 1);
    }

    if (!elevated && !monorail) return;

    // 高架：箱梁腹板 + 支柱
    if (elevated) {
      const beam = hexToLinear(RAIL_COL.beam);
      const depth = monorail ? 1.1 : 1.5;
      for (const side of [1, -1]) {
        const ox = nx * deckHalf * side, oz = nz * deckHalf * side;
        const w0 = propBuilder.count;
        propBuilder.vertex(a[0] + ox, liftY(a[0], a[1]) - depth, a[1] + oz, -nx * side, 0, -nz * side, 0, 0, beam);
        propBuilder.vertex(b[0] + ox, liftY(b[0], b[1]) - depth, b[1] + oz, -nx * side, 0, -nz * side, 1, 0, beam);
        propBuilder.vertex(b[0] + ox, liftY(b[0], b[1]), b[1] + oz, -nx * side, 0, -nz * side, 1, 1, beam);
        propBuilder.vertex(a[0] + ox, liftY(a[0], a[1]), a[1] + oz, -nx * side, 0, -nz * side, 0, 1, beam);
        propBuilder.quad(w0, w0 + 1, w0 + 2, w0 + 3);
      }
      /* 箱梁底板（soffit）：法线朝下。没有这一面时，梁顶面被背面剔除，
         从地面看就是「柱子顶着空气」——高架桥最典型的穿帮。 */
      const s0 = propBuilder.count;
      propBuilder.vertex(aL[0], liftY(aL[0], aL[1]) - depth, aL[1], 0, -1, 0, 0, 0, beam);
      propBuilder.vertex(aR[0], liftY(aR[0], aR[1]) - depth, aR[1], 0, -1, 0, 1, 0, beam);
      propBuilder.vertex(bR[0], liftY(bR[0], bR[1]) - depth, bR[1], 0, -1, 0, 1, 1, beam);
      propBuilder.vertex(bL[0], liftY(bL[0], bL[1]) - depth, bL[1], 0, -1, 0, 0, 1, beam);
      propBuilder.quad(s0, s0 + 1, s0 + 2, s0 + 3);
      // 支柱：每 30 m 一对
      const pier = hexToLinear(RAIL_COL.pier);
      const pierEvery = 30;
      const n = Math.floor(len / pierEvery);
      for (let i = 0; i <= n; i++) {
        const t = n ? i / n : 0;
        const px = a[0] + dx * t, pz = a[1] + dz * t;
        const groundY = surfaceY(px, pz);
        const topY = liftY(px, pz) - depth;
        if (topY - groundY < 2) continue;
        /* 支柱：单轨是粗墩（真实 2 号线墩身 1.5–2 m 见方），铁路是细高墩。
           柱顶加一段横梁（盖梁）接到箱梁两侧，视觉上把梁「托住」。 */
        const pr = monorail ? 0.9 : 1.15;
        const capHalf = deckHalf + 0.35;
        // 墩身四棱
        const corners = [[-pr, -pr], [pr, -pr], [pr, pr], [-pr, pr]];
        for (let ci = 0; ci < 4; ci++) {
          const [x0, z0] = corners[ci], [x1, z1] = corners[(ci + 1) % 4];
          const q0 = propBuilder.count;
          propBuilder.vertex(px + x0, groundY - 1.0, pz + z0, 0, 0, 1, 0, 0, pier);
          propBuilder.vertex(px + x1, groundY - 1.0, pz + z1, 0, 0, 1, 1, 0, pier);
          propBuilder.vertex(px + x1, topY, pz + z1, 0, 0, 1, 1, 1, pier);
          propBuilder.vertex(px + x0, topY, pz + z0, 0, 0, 1, 0, 1, pier);
          propBuilder.quad(q0, q0 + 1, q0 + 2, q0 + 3);
        }
        // 盖梁：横跨桥面宽度的一条厚板，从墩顶伸到箱梁底
        const capY0 = topY, capY1 = topY + 0.55;
        const c0 = propBuilder.count;
        propBuilder.vertex(px - nx * capHalf, capY0, pz - nz * capHalf, 0, 1, 0, 0, 0, pier);
        propBuilder.vertex(px + nx * capHalf, capY0, pz + nz * capHalf, 0, 1, 0, 1, 0, pier);
        propBuilder.vertex(px + nx * capHalf, capY1, pz + nz * capHalf, 0, 1, 0, 1, 1, pier);
        propBuilder.vertex(px - nx * capHalf, capY1, pz - nz * capHalf, 0, 1, 0, 0, 1, pier);
        propBuilder.quad(c0, c0 + 3, c0 + 2, c0 + 1);
      }
    }
  }

  function addRetainingWall(builder, a, b, width, road) {
    if (road.bridge || road.tunnel || road.highway === 'footway' || road.highway === 'steps') return;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 4) return;
    const nx = -dz / len, nz = dx / len;
    const hw = width / 2 + 1.0;
    for (const side of [1, -1]) {
      const ax = a[0] + nx * hw * side, az = a[1] + nz * hw * side;
      const bx = b[0] + nx * hw * side, bz = b[1] + nz * hw * side;
      const gA = terrainHeightAt(ax, az), gB = terrainHeightAt(bx, bz);
      const rA = terrainHeightAt(a[0], a[1]) + ROAD_LIFT;
      const rB = terrainHeightAt(b[0], b[1]) + ROAD_LIFT;
      const lowA = Math.min(gA, rA), lowB = Math.min(gB, rB);
      const rawHighA = Math.max(gA, rA), rawHighB = Math.max(gB, rB);
      if (rawHighA - lowA < 6 && rawHighB - lowB < 6) continue;
      // 每级挡土面最多 8 m；更高的切坡交给多级台地，避免出现几十米高的黑色三角墙。
      const highA = Math.min(rawHighA, lowA + 8);
      const highB = Math.min(rawHighB, lowB + 8);
      const col = hexToLinear('#d0d2d6');
      const p = builder.count;
      builder.vertex(ax, lowA, az, -nx * side, 0, -nz * side, 0, 0, col);
      builder.vertex(bx, lowB, bz, -nx * side, 0, -nz * side, 1, 0, col);
      builder.vertex(bx, highB, bz, -nx * side, 0, -nz * side, 1, 1, col);
      builder.vertex(ax, highA, az, -nx * side, 0, -nz * side, 0, 1, col);
      builder.quad(p, p + 1, p + 2, p + 3);
      // 压顶：一条横挑到坡侧的浅色带，让挡土墙有厚度。
      const capW = 0.9 * side;
      const c0 = builder.count;
      const capCol = hexToLinear('#e2e4e8');
      builder.vertex(ax, highA, az, 0, 1, 0, 0, 0, capCol);
      builder.vertex(bx, highB, bz, 0, 1, 0, 1, 0, capCol);
      builder.vertex(bx + nx * capW, highB, bz + nz * capW, 0, 1, 0, 1, 1, capCol);
      builder.vertex(ax + nx * capW, highA, az + nz * capW, 0, 1, 0, 0, 1, capCol);
      const capCrossY = (bx - ax) * (az + nz * capW - az) - (bz - az) * (ax + nx * capW - ax);
      if (capCrossY > 0) builder.quad(c0, c0 + 3, c0 + 2, c0 + 1);
      else builder.quad(c0, c0 + 1, c0 + 2, c0 + 3);
    }
  }

  // z 轴向南：面积为负时，边方向 +x 的右侧是 +z；取负面积，
  // 外墙法线 (-dz, dx) 才朝外，墙体不会被背面剔除。
  function ensureOuterRing(ring) {
    let area = 0;
    for (let i = 1; i < ring.length; i++) {
      area += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1];
    }
    return area > 0 ? ring.slice().reverse() : ring;
  }

  function addPerimeterBand(builder, ring, y0, y1, offset, hex) {
    if (!(y1 > y0)) return;
    /* 只给「像样」的环做饰带：3–4 点的退化环（贴边小地块、被裁切的足迹）
       沿法线外扩后各边会互相交叉，生成从地面窜到屋顶的斜插板。
       要求至少 5 个点（含闭合点）且周长 > 12 m。 */
    if (ring.length < 5) return;
    let perimeter = 0;
    for (let i = 1; i < ring.length; i++) {
      perimeter += Math.hypot(ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]);
    }
    if (perimeter < 12) return;
    const color = hexToLinear(hex);
    for (let i = 1; i < ring.length; i++) {
      const [ax, az] = ring[i - 1], [bx, bz] = ring[i];
      const dx = bx - ax, dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 0.3) continue;
      const nx = -dz / len, nz = dx / len;
      const p = builder.count;
      builder.vertex(ax + nx * offset, y0, az + nz * offset, nx, 0, nz, 0, 0, color);
      builder.vertex(bx + nx * offset, y0, bz + nz * offset, nx, 0, nz, 1, 0, color);
      builder.vertex(bx + nx * offset, y1, bz + nz * offset, nx, 0, nz, 1, 1, color);
      builder.vertex(ax + nx * offset, y1, az + nz * offset, nx, 0, nz, 0, 1, color);
      builder.quad(p, p + 1, p + 2, p + 3);
    }
  }

  function ringArea(ring) {
    let area = 0;
    for (let i = 1; i < ring.length; i++) {
      area += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1];
    }
    return Math.abs(area) / 2;
  }

  /* 点到多边形内测试（射线法）。屋顶设备要落在屋里，不能飘在院子上空。 */
  function pointInRing(x, z, ring) {
    let inside = false;
    for (let i = 1; i < ring.length; i++) {
      const x1 = ring[i - 1][0], z1 = ring[i - 1][1];
      const x2 = ring[i][0], z2 = ring[i][1];
      if ((z1 > z) !== (z2 > z)) {
        const t = (z - z1) / (z2 - z1);
        if (x < x1 + t * (x2 - x1)) inside = !inside;
      }
    }
    return inside;
  }

  /** 去掉重复点；拒绝点数不足或面积接近零的退化足迹。 */
  function cleanRing(ring) {
    const out = [];
    for (const [x, z] of ring) {
      if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
      const last = out[out.length - 1];
      if (last && Math.hypot(x - last[0], z - last[1]) < 0.25) continue;
      out.push([x, z]);
    }
    if (out.length < 4) return null;
    const first = out[0], last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.25) out.pop();
    if (out.length < 3) return null;
    if (ringArea(out) < 4) return null;
    // 轮廓抽稀：OSM 环常有大量共线点，0.35 m 容差肉眼不可见，
    // 却能省掉立面与屋顶里成片的退化三角形。
    return simplifyRing(out, 0.35);
  }

  function simplifyRing(ring, tol) {
    if (ring.length <= 6) return ring;
    const keep = new Uint8Array(ring.length);
    keep[0] = 1;
    const stack = [[0, ring.length - 1]];
    const tol2 = tol * tol;
    while (stack.length) {
      const [a, b] = stack.pop();
      const ax = ring[a][0], az = ring[a][1];
      const bx = ring[b][0], bz = ring[b][1];
      const dx = bx - ax, dz = bz - az;
      const len2 = dx * dx + dz * dz;
      let bestI = -1, bestD2 = tol2;
      for (let i = a + 1; i < b; i++) {
        const px = ring[i][0], pz = ring[i][1];
        let d2;
        if (len2 < 1e-9) d2 = (px - ax) ** 2 + (pz - az) ** 2;
        else {
          const t = clamp(((px - ax) * dx + (pz - az) * dz) / len2, 0, 1);
          d2 = (px - (ax + dx * t)) ** 2 + (pz - (az + dz * t)) ** 2;
        }
        if (d2 > bestD2) { bestD2 = d2; bestI = i; }
      }
      if (bestI > 0) { keep[bestI] = 1; stack.push([a, bestI], [bestI, b]); }
    }
    const simplified = [];
    for (let i = 0; i < ring.length; i++) if (keep[i]) simplified.push(ring[i]);
    return simplified.length >= 3 && ringArea(simplified) >= 4 ? simplified : ring;
  }

  const buildRejects = { clean: 0, ring: 0, ok: 0 };

  /* 临街判定：按 30 m 格缓存「该格及邻居是否有路面」。
     十万次逐边查询直接扫栅格太贵，缓存后每个格子只算一次。 */
  const _roadNearCache = new Map();
  function roadNear(x, z, radiusM) {
    const r = Math.max(1, Math.ceil(radiusM / CELL));
    const cx = Math.floor((x - WORLD_MIN_X) / CELL);
    const cy = Math.floor((z - WORLD_MIN_Z) / CELL);
    const key = (cx + 4096) * 8192 + (cy + 4096) + r * 1e8;
    const hit = _roadNearCache.get(key);
    if (hit !== undefined) return hit;
    let found = false;
    for (let dy = -r; dy <= r && !found; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const ix = cx + dx, iy = cy + dy;
        if (ix < 0 || iy < 0 || ix >= MAP_W || iy >= MAP_H) continue;
        if (map.road[iy * MAP_W + ix]) { found = true; break; }
      }
    }
    _roadNearCache.set(key, found);
    return found;
  }

  /* 最近路面格的高程。铺面只应该出现在「楼底与街面基本同高」的边上：
     高架步道上的楼、挡土墙顶上的楼，底层根本不临街——
     给它们挂雨棚会得到一排悬在 8 m 高空的红蓝板子。 */
  const _roadHeightCache = new Map();
  function roadHeightNear(x, z, radiusM) {
    const r = Math.max(1, Math.ceil(radiusM / CELL));
    const cx = Math.floor((x - WORLD_MIN_X) / CELL);
    const cy = Math.floor((z - WORLD_MIN_Z) / CELL);
    const key = (cx + 4096) * 8192 + (cy + 4096) + r * 1e8;
    if (_roadHeightCache.has(key)) return _roadHeightCache.get(key);
    let bx = -1, by = -1, bestD = Infinity;
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const ix = cx + dx, iy = cy + dy;
        if (ix < 0 || iy < 0 || ix >= MAP_W || iy >= MAP_H) continue;
        if (!map.road[iy * MAP_W + ix]) continue;
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; bx = ix; by = iy; }
      }
    }
    const h = bx < 0 ? null
      : terrainHeightAt(WORLD_MIN_X + (bx + 0.5) * CELL, WORLD_MIN_Z + (by + 0.5) * CELL);
    _roadHeightCache.set(key, h);
    return h;
  }

  /* 屋顶设备。重庆的屋顶几乎没有一块是平的：水箱、出屋面楼梯间、
     空调外机、天线。这四样决定了侧视天际线的可信度，
     比再加一万个窗格更有效。全部写进 prop 缓冲（顶点色，无贴图）。 */
  function addRoofClutter(propBuilder, ring, roofY, height, idHash, area) {
    if (height < 9 || area < 110) return;
    let sx = 0, sz = 0;
    for (let i = 0; i < ring.length - 1; i++) { sx += ring[i][0]; sz += ring[i][1]; }
    const n = Math.max(1, ring.length - 1);
    const cx = sx / n, cz = sz / n;
    let span = 0;
    for (let i = 1; i < ring.length; i++) {
      span = Math.max(span, Math.hypot(ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]));
    }
    const reach = Math.min(span * 0.28, 7);
    const h = (idHash >>> 3) % 1000;
    const tryPlace = (fx, fz) => {
      const px = cx + fx * reach, pz = cz + fz * reach;
      return pointInRing(px, pz, ring) ? [px, pz] : null;
    };
    // 水箱：圆柱 + 支架（顶盖省略，从街面仰视看不到）
    if (h % 3 !== 0) {
      const p = tryPlace(0.55, 0.35) || tryPlace(0.3, -0.4) || tryPlace(0, 0);
      if (p) {
        const r = 0.75 + (h % 7) * 0.11;
        const th = 1.5 + (h % 5) * 0.18;
        addCylinder(propBuilder, p[0], roofY + 0.35, p[1], r + 0.06, 0.35, '#5d5a52', 8);
        addCylinder(propBuilder, p[0], roofY + 0.7, p[1], r, th, '#8d8b84', 8);
        addCylinder(propBuilder, p[0], roofY + 0.7 + th, p[1], r + 0.04, 0.12, '#6f6d66', 8);
      }
    }
    // 出屋面楼梯间：真实的屋顶都有个凸起的方盒子
    if (h % 5 !== 2) {
      const p = tryPlace(-0.55, 0.4) || tryPlace(-0.3, -0.45) || tryPlace(0, 0);
      if (p) {
        addBox(propBuilder, p[0], roofY + 1.3, p[1], 2.4, 2.6, 2.1, '#7e7b74');
        addBox(propBuilder, p[0], roofY + 2.68, p[1], 2.7, 0.16, 2.4, '#63615b');
      }
    }
    // 空调外机：沿屋面一角摆两三台
    const acCount = 2 + (h % 3);
    for (let k = 0; k < acCount; k++) {
      const ang = (h % 17) * 0.37 + k * 2.1;
      const p = tryPlace(Math.cos(ang) * 0.75, Math.sin(ang) * 0.75);
      if (!p) continue;
      addBox(propBuilder, p[0], roofY + 0.42, p[1], 0.85, 0.72, 0.55, '#a3a19a');
    }
    // 高层加一根天线/避雷针
    if (height > 42 && h % 4 === 1) {
      const p = tryPlace(0.2, 0.2) || [cx, cz];
      addCylinder(propBuilder, p[0], roofY, p[1], 0.08, 3.4 + (h % 4) * 0.9, '#55534e', 4);
    }
  }

  /* 临街立面：按「间」切分的铺面。
     一条 40 m 的长边如果只挂一条通长店招 + 一块通长卷帘门，
     远看就是一条深棕色色带——真实街道是十几家小店拼起来的。
     这里按 4.5–7 m 切间，每间各自换招牌色、雨棚色，卷帘门宽窄也不同。 */
  function addShopFronts(propBuilder, edges, base, height, idHash) {
    const SIGN = ['#6d3a31', '#33544a', '#6d4f24', '#374963', '#5a3a50', '#454545', '#7d5630'];
    const AWN = ['#33493d', '#53302b', '#5f5138', '#334560', '#464640'];
    const shutter = hexToLinear('#48453f');
    const frame = hexToLinear('#6f6c66');
    const glass = hexToLinear('#2f353c');
    let seed = idHash | 0;
    const next = () => {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x2545f491) + 0x9e3779b9) | 0;
      return (seed >>> 8) / 0x1000000;
    };
    for (const [ax, az, bx, bz, nx, nz, len] of edges) {
      const units = Math.max(1, Math.min(3, Math.round(len / (7 + next() * 3))));
      const ux = (bx - ax), uz = (bz - az);
      for (let u = 0; u < units; u++) {
        const t0 = u / units, t1 = (u + 1) / units;
        // 每间留 0.25 m 的墙垛
        const gap = 0.25 / len;
        const s0 = t0 + (u === 0 ? 0 : gap);
        const s1 = t1 - (u === units - 1 ? 0 : gap);
        if (s1 - s0 < 0.12) continue;
        const p0x = ax + ux * s0, p0z = az + uz * s0;
        const p1x = ax + ux * s1, p1z = az + uz * s1;
        const signColor = hexToLinear(SIGN[(next() * SIGN.length) | 0]);
        const awnColor = hexToLinear(AWN[(next() * AWN.length) | 0]);
        // 招牌：整间通宽，2.62–3.30 m
        let p = propBuilder.count;
        propBuilder.vertex(p0x + nx * 0.14, base + 2.62, p0z + nz * 0.14, nx, 0, nz, 0, 0, signColor);
        propBuilder.vertex(p1x + nx * 0.14, base + 2.62, p1z + nz * 0.14, nx, 0, nz, 1, 0, signColor);
        propBuilder.vertex(p1x + nx * 0.14, base + 3.30, p1z + nz * 0.14, nx, 0, nz, 1, 1, signColor);
        propBuilder.vertex(p0x + nx * 0.14, base + 3.30, p0z + nz * 0.14, nx, 0, nz, 0, 1, signColor);
        propBuilder.quad(p, p + 1, p + 2, p + 3);
        // 门洞：这间是靠里的「门」还是整间橱窗，由确定性 rng 决定
        const isDoor = next() < 0.55;
        if (isDoor) {
          const dw = Math.min(1.15 / len, (s1 - s0) * 0.4);
          const dMid = (s0 + s1) / 2;
          const d0 = dMid - dw, d1 = dMid + dw;
          const d0x = ax + ux * d0, d0z = az + uz * d0;
          const d1x = ax + ux * d1, d1z = az + uz * d1;
          // 门框
          p = propBuilder.count;
          propBuilder.vertex(d0x + nx * 0.05, base + 0.02, d0z + nz * 0.05, nx, 0, nz, 0, 0, frame);
          propBuilder.vertex(d1x + nx * 0.05, base + 0.02, d1z + nz * 0.05, nx, 0, nz, 1, 0, frame);
          propBuilder.vertex(d1x + nx * 0.05, base + 2.42, d1z + nz * 0.05, nx, 0, nz, 1, 1, frame);
          propBuilder.vertex(d0x + nx * 0.05, base + 2.42, d0z + nz * 0.05, nx, 0, nz, 0, 1, frame);
          propBuilder.quad(p, p + 1, p + 2, p + 3);
          // 门扇（略内凹）
          const i0x = d0x + nx * 0.02, i0z = d0z + nz * 0.02;
          const i1x = d1x + nx * 0.02, i1z = d1z + nz * 0.02;
          p = propBuilder.count;
          propBuilder.vertex(i0x + nx * 0.1, base + 0.10, i0z + nz * 0.1, nx, 0, nz, 0, 0, shutter);
          propBuilder.vertex(i1x + nx * 0.1, base + 0.10, i1z + nz * 0.1, nx, 0, nz, 1, 0, shutter);
          propBuilder.vertex(i1x + nx * 0.1, base + 2.36, i1z + nz * 0.1, nx, 0, nz, 1, 1, shutter);
          propBuilder.vertex(i0x + nx * 0.1, base + 2.36, i0z + nz * 0.1, nx, 0, nz, 0, 1, shutter);
          propBuilder.quad(p, p + 1, p + 2, p + 3);
        }
        // 橱窗：门洞两侧的玻璃
        if (next() < 0.8) {
          const g0x = ax + ux * (s0 + 0.06), g0z = az + uz * (s0 + 0.06);
          const g1x = ax + ux * (s1 - 0.06), g1z = az + uz * (s1 - 0.06);
          const gy0 = base + 0.58, gy1 = base + 2.34;
          p = propBuilder.count;
          propBuilder.vertex(g0x + nx * 0.07, gy0, g0z + nz * 0.07, nx, 0, nz, 0, 0, glass);
          propBuilder.vertex(g1x + nx * 0.07, gy0, g1z + nz * 0.07, nx, 0, nz, 1, 0, glass);
          propBuilder.vertex(g1x + nx * 0.07, gy1, g1z + nz * 0.07, nx, 0, nz, 1, 1, glass);
          propBuilder.vertex(g0x + nx * 0.07, gy1, g0z + nz * 0.07, nx, 0, nz, 0, 1, glass);
          propBuilder.quad(p, p + 1, p + 2, p + 3);
        }
        // 雨棚：每间独立，挑出 1.35 m
        const reach = 1.35;
        const yWall = base + 2.58, yEdge = base + 2.34;
        const ox = nx * reach, oz = nz * reach;
        p = propBuilder.count;
        propBuilder.vertex(p0x + nx * 0.12, yWall, p0z + nz * 0.12, 0, 1, 0, 0, 0, awnColor);
        propBuilder.vertex(p1x + nx * 0.12, yWall, p1z + nz * 0.12, 0, 1, 0, 1, 0, awnColor);
        propBuilder.vertex(p1x + ox, yEdge, p1z + oz, 0, 1, 0, 1, 1, awnColor);
        propBuilder.vertex(p0x + ox, yEdge, p0z + oz, 0, 1, 0, 0, 1, awnColor);
        propBuilder.quad(p, p + 3, p + 2, p + 1);
        // 围布：外沿下垂，棚子才有厚度
        p = propBuilder.count;
        propBuilder.vertex(p0x + ox, yEdge, p0z + oz, nx, 0, nz, 0, 1, awnColor);
        propBuilder.vertex(p1x + ox, yEdge, p1z + oz, nx, 0, nz, 1, 1, awnColor);
        propBuilder.vertex(p1x + ox, yEdge - 0.34, p1z + oz, nx, 0, nz, 1, 0, awnColor);
        propBuilder.vertex(p0x + ox, yEdge - 0.34, p0z + oz, nx, 0, nz, 0, 0, awnColor);
        propBuilder.quad(p, p + 3, p + 2, p + 1);
      }
    }
  }

  /* 阳台 / 楼板挑檐。
     中国的住宅塔楼不是一个光板盒子：每三层就有一道挑出的楼板 + 一排阳台，
     这条横向线条是它和写字楼最直观的区别。只画向外的立面（不做顶面），
     每个边每道 2 个三角形，成本可以忽略。 */
  const RESI_KINDS = /residential|apartments|house|dormitory|terrace|hotel/;
  function addBalconyBands(builder, edges, base, height, floors, idHash) {
    if (height < 9 || floors < 3) return;
    const bandCol = hexToLinear('#8d8a83');
    const step = (height < 22 ? 2 : 3) * 3.15;   // 低层两层一道，高层三层一道
    const count = Math.min(6, Math.floor(height / step));
    for (const [ax, az, bx, bz, nx, nz] of edges) {
      for (let k = 1; k <= count; k++) {
        const y = base + k * step;
        if (y > base + height - 2.2) break;
        const off = 0.55;
        const y1 = y + 0.42;
        const p = builder.count;
        builder.vertex(ax + nx * off, y, az + nz * off, nx, 0, nz, 0, 0, bandCol);
        builder.vertex(bx + nx * off, y, bz + nz * off, nx, 0, nz, 1, 0, bandCol);
        builder.vertex(bx + nx * off, y1, bz + nz * off, nx, 0, nz, 1, 1, bandCol);
        builder.vertex(ax + nx * off, y1, az + nz * off, nx, 0, nz, 0, 1, bandCol);
        builder.quad(p, p + 1, p + 2, p + 3);
        // 挑檐下沿：一条更暗的阴影线，让挑出量与墙面分开
        const y0 = y - 0.06;
        const q = builder.count;
        builder.vertex(ax + nx * off, y0, az + nz * off, nx, 0, nz, 0, 0, bandCol);
        builder.vertex(bx + nx * off, y0, bz + nz * off, nx, 0, nz, 1, 0, bandCol);
        builder.vertex(bx + nx * off, y, bz + nz * off, nx, 0, nz, 1, 1, bandCol);
        builder.vertex(ax + nx * off, y, az + nz * off, nx, 0, nz, 0, 1, bandCol);
        builder.quad(q, q + 1, q + 2, q + 3);
      }
    }
  }

  function addBuilding(buildingBuilder, propBuilder, building) {
    // 填充体量是我们自己生成的 5 点矩形：跳过清洗/抽稀/定向的完整流程。
    let ring;
    if (building.infill) {
      ring = building.outline;
    } else {
      const cleaned = cleanRing(building.outline);
      if (!cleaned) { buildRejects.clean++; return; }
      ring = ensureOuterRing(cleaned);
    }
    if (!ring || ring.length < 4) { buildRejects.ring++; return; }
    buildRejects.ok++;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, z] of ring) {
      const y = terrainHeightAt(x, z);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    /* 基座落在足迹中心的地面上，而不是 maxY。
       OSM 足迹在重庆的坡度上内部高差中位数 4.4 m、p90 12.8 m；
       取 maxY 会让整栋楼浮在高的一侧，低的一侧悬空几十米（鸟瞰一眼可见）。
       中心落地 + 墙脚降到该边最低地表，两侧都能接上。 */
    const [ccx, ccz] = ring.reduce((a, p) => [a[0] + p[0], a[1] + p[1]], [0, 0]);
    const centerY = terrainHeightAt(ccx / ring.length, ccz / ring.length);
    const base = centerY + (building.infill ? -0.35 : 0);
    const footprintArea = ringArea(ring);
    let height = Math.max(Number(building.heightMeters) || 6, footprintArea > 300 ? 10 : 6);
    /* 同样的高宽比封顶：OSM 里有大量 3–5 m 宽的零碎附属足迹，
       乘以 100 m 标签高度就是立在街边的细柱。 */
    {
      let spanMin = Infinity;
      const bx = Math.max(...ring.map((p2) => p2[0])) - Math.min(...ring.map((p2) => p2[0]));
      const bz = Math.max(...ring.map((p2) => p2[1])) - Math.min(...ring.map((p2) => p2[1]));
      spanMin = Math.min(bx, bz);
      height = Math.min(height, Math.max(6, spanMin * 4.5));
    }
    const tall = height > 60;
    let idHash = 2166136261;
    /* 填充体量的 id 全都是字符串 'infill'：直接散列 id 会让全城每一栋生成体量
       共用同一套墙色、同一个窗格尺度、同一份屋顶设备——这是整片城市
       「像同一个模子」的根因。改用足迹中心 + 高度做散列键。 */
    const hashKey = building.infill
      ? `${Math.round(ccx / ring.length)}:${Math.round(ccz / ring.length)}:${Math.round(height)}`
      : String(building.id);
    for (const ch of hashKey) idHash = Math.imul(idHash ^ ch.charCodeAt(0), 16777619) >>> 0;
    /* 立面贴图已是中性灰的反照率（均值 ≈126/130/128），顶点色只当乘数用。
       之前给的是 #e0ddd6 一类的暖米色，乘上贴图就成了棕色板楼。 */
    /* 贴图是中性灰 albedo，顶点色当乘数；但纯白会让整片城市在远景雾里糊成一团。
       保留 0.82–1.0 的明度带 + 轻微冷暖差异，楼群才有层次。 */
    /* 色调必须拉开：原来的 6 个浅色乘上中性立面贴图后，
       整片城市是同一个中灰，远看像一堆没贴图的方块。
       加入暖灰 / 冷灰 / 深一档的旧楼色，街区的「年龄差」才读得出来。 */
    const palette = tall
      ? ['#d8e2ec', '#c9d6e2', '#e2e9f0', '#a9b6c2', '#8fa0ae', '#cfd9e0']
      : ['#ded9d1', '#d2c7b8', '#d5d5d0', '#c6d1d9', '#e0d6ce', '#c9c4bc',
        '#a89f92', '#9aa4ad', '#b8a894', '#8f9aa6'];
    const color = hexToLinear(palette[idHash % palette.length]);
    const wallColor = color.map((c) => c * (0.86 + (Number(building.levels) % 5) * 0.03));
    const wallLow = wallColor.map((c) => c * 0.72);
    /* 立面贴图平铺尺度按建筑散开。
       一律用 12.8 m 时，整条街的窗格像同一个模子刻出来的——这是最刺眼的
       「程序生成感」。这里让开间在 2.0–2.9 m、层高在 3.0–3.7 m 之间散开，
       再给每栋一个水平相位偏移，相邻楼的窗对不齐。
       贴图一行 4 层、一列 6 樘，所以一个完整 tile 横跨 6 个开间、4 个层高。 */
    const bayM = 6 * (2.0 + ((idHash >>> 3) % 7) * 0.13);
    const floorM = 4 * (3.0 + ((idHash >>> 8) % 6) * 0.12);
    const uOff = (((idHash >>> 13) % 23) / 23) * bayM;
    let uv = uOff;
    /* 临街边先记下来：只有真正贴街的那几条边才挂店招和雨棚。
       整圈都挂满雨棚一眼就假（背街的楼没有铺面）。 */
    const shopEdges = [];
    for (let i = 1; i < ring.length; i++) {
      const [ax, az] = ring[i - 1], [bx, bz] = ring[i];
      const dx = bx - ax, dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 0.3) continue;
      const nx = -dz / len, nz = dx / len;
      /* 墙脚埋进地面：取「整圈最低地表 − 2 m」。
         以前按每条边两端的地表取 min，坡上的长边会在中间悬空，
         俯视就是一片楼浮在草地上；统一埋深 2 m 后任何坡向都不会露缝。 */
      const y0 = Math.min(base, minY) - 2;
      const y1 = base + height;
      const b = buildingBuilder.count;
      buildingBuilder.vertex(ax, y0, az, nx, 0, nz, uv / bayM, 0, wallLow);
      buildingBuilder.vertex(bx, y0, bz, nx, 0, nz, (uv + len) / bayM, 0, wallLow);
      buildingBuilder.vertex(bx, y1, bz, nx, 0, nz, (uv + len) / bayM, height / floorM, wallColor);
      buildingBuilder.vertex(ax, y1, az, nx, 0, nz, uv / bayM, height / floorM, wallColor);
      buildingBuilder.quad(b, b + 1, b + 2, b + 3);
      uv += len;
      if (len >= 5 && height > 6) {
        const mx = (ax + bx) / 2, mz = (az + bz) / 2;
        if (roadNear(mx, mz, 16)) {
          const roadH = roadHeightNear(mx, mz, 16);
          // 楼底与街面同高、且这条边本身不悬在坡上，才算真临街
          if (roadH !== null && Math.abs(base - roadH) < 2.6
            && Math.abs(terrainHeightAt(mx, mz) - base) < 2.2) {
            shopEdges.push([ax, az, bx, bz, nx, nz, len]);
          }
        }
      }
    }
    /* 只给主临街面（最长的 1–2 条边）挂铺面。
       一开始给所有临街边都挂，单块 prop 缓冲直接翻三倍、城市构建 14 s——
       而玩家站在街上永远只看得到朝向道路的那一面。 */
    if (shopEdges.length > 2) {
      shopEdges.sort((p1, p2) => p2[6] - p1[6]);
      shopEdges.length = 2;
    }
    if (shopEdges.length) addShopFronts(propBuilder, shopEdges, base, height, idHash);
    /* 住宅塔楼的横向挑檐：只挂最长的一到两条边，避免整圈都挑出来。 */
    if (building.infill || RESI_KINDS.test(String(building.kind || ''))) {
      let longest = null;
      for (let i = 1; i < ring.length; i++) {
        const len = Math.hypot(ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]);
        if (len < 6) continue;
        if (!longest || len > longest[6]) {
          longest = [ring[i - 1][0], ring[i - 1][1], ring[i][0], ring[i][1],
            -(ring[i][1] - ring[i - 1][1]) / len, (ring[i][0] - ring[i - 1][0]) / len, len];
        }
      }
      if (longest) addBalconyBands(propBuilder, [longest], base, height, Number(building.levels) || 0, idHash);
    }
    // 底层商铺带 / 屋顶女儿墙：把立面与屋顶收成有厚度的体块。
    /* 勒脚：临街楼有卷帘门与店招，石带只做到 0.9 m 高，否则会把铺面盖掉；
       背街的楼保持 2.2 m 的整圈墙裙。 */
    if (height > 5.5) {
      const plinthH = shopEdges.length ? 0.9 : Math.min(2.2, height * 0.3);
      addPerimeterBand(propBuilder, ring, base + 0.04, base + plinthH, 0.06, '#6d6a66');
    }
    // 女儿墙：与立面同色系、只比墙身略深，不要做成一条亮白描边（远处会读成白色冠顶）。
    addPerimeterBand(propBuilder, ring, base + height - 0.05, base + height + 0.45, 0.08, '#7c7a76');
    // 屋顶进 prop 缓冲：不采立面窗格贴图，避免出现「棕色浮板」。
    /* 屋顶明度按建筑 id 散开 ±20%：整片同一种灰会读成「纸盒」。
       基准取同一个中性深灰，再整体乘系数——分别给 RGB 取不同底色会偏色（上一版屋顶发绿）。 */
    const roofTone = 0.78 + ((idHash >>> 5) % 100) / 100 * 0.44;
    const roofBase = hexToLinear('#5a5d61');
    const roofColor = [roofBase[0] * roofTone, roofBase[1] * roofTone, roofBase[2] * roofTone];
    // ring 是闭合环（末点 == 首点）：直接喂给 triangulateShape 会产生退化面，
    // 被下面的最长边检查全部丢掉 —— 屋顶就整片消失，只剩四面墙。
    const contour = ring.slice(0, -1).map(([x, z]) => new THREE.Vector2(x, -z));
    let faces = [];
    try { faces = THREE.ShapeUtils.triangulateShape(contour, []); } catch { faces = []; }
    const rb = propBuilder.count;
    for (const p of contour) propBuilder.vertex(p.x, base + height, -p.y, 0, 1, 0, 0, 0, roofColor);
    /* 凹多边形（U 形、带院子的楼）三角化会连出跨过缺口的长条三角，
       从高处看就是一片白色浮板。判据用「最长边不得超过轮廓自身最长边 × 1.35」，
       比面积阈值可靠：面积为 0 的退化三角也会被这条规则一并丢掉。 */
    let ringMaxEdge = 0;
    for (let i = 1; i < ring.length; i++) {
      ringMaxEdge = Math.max(ringMaxEdge, Math.hypot(ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]));
    }
    const maxEdge = Math.max(3, ringMaxEdge * 1.35);
    const maxEdge2 = maxEdge * maxEdge;
    for (const face of faces) {
      const ia = rb + face[0], ib = rb + face[1], ic = rb + face[2];
      const ax = propBuilder.pos[ia * 3], az = propBuilder.pos[ia * 3 + 2];
      const bx = propBuilder.pos[ib * 3], bz = propBuilder.pos[ib * 3 + 2];
      const cx = propBuilder.pos[ic * 3], cz = propBuilder.pos[ic * 3 + 2];
      const e0 = (bx - ax) ** 2 + (bz - az) ** 2;
      const e1 = (cx - bx) ** 2 + (cz - bz) ** 2;
      const e2 = (ax - cx) ** 2 + (az - cz) ** 2;
      if (e0 > maxEdge2 || e1 > maxEdge2 || e2 > maxEdge2) continue;
      const crossY = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
      if (crossY > 0) propBuilder.triangle(ia, ic, ib);
      else propBuilder.triangle(ia, ib, ic);
    }
    addRoofClutter(propBuilder, ring, base + height, height, idHash, footprintArea);
  }

  /* 行道树 / 山体植被。
     原来全城只有一种树：0.28 m 树干 + 2 m 球冠，远看是一排同一个绿球。
     真实的重青山城：黄葛树冠幅大、树干矮粗；边坡上多是细高的杂木。
     这里按坐标散开树干粗细、冠幅、冠层数和叶色，尺寸差异本身就能读出层次。 */
  const TREE_TRUNK = ['#4a3a2a', '#443429', '#51402f', '#3d3226'];
  const TREE_LEAF = ['#31512f', '#3a5c34', '#2b472b', '#456a3a', '#3f6136'];
  function addTree(builder, x, y, z, hash) {
    const h = (hash >>> 0);
    const trunkH = 2.4 + (h % 7) * 0.55;
    const trunkR = 0.16 + ((h >>> 4) % 5) * 0.045;
    const spread = 1.35 + ((h >>> 7) % 6) * 0.32;
    const trunkCol = TREE_TRUNK[(h >>> 3) % TREE_TRUNK.length];
    const leafCol = TREE_LEAF[(h >>> 9) % TREE_LEAF.length];
    /* 每棵 28 个三角形封顶：树干 4 棱（8）+ 两层 5 棱冠（20）。
       行道树在城区有上万棵，多给一个冠层就直接顶破构建预算。 */
    addCylinder(builder, x, y - 0.3, z, trunkR, trunkH + 0.3, trunkCol, 4);
    let cy = y + trunkH;
    for (let i = 0; i < 2; i++) {
      const r = spread * (1 - i * 0.28);
      const ch = 0.95 + (1 - i) * 0.5;
      addCylinder(builder, x + (i === 1 ? 0.28 : 0), cy, z - (i === 1 ? 0.22 : 0), r, ch, leafCol, 5);
      cy += ch * 0.72;
    }
  }

  function addTreesAndLamps(propBuilder, cx0, cy0, cx1, cy1) {
    const x0 = WORLD_MIN_X + cx0 * CELL, x1 = WORLD_MIN_X + (cx1 + 1) * CELL;
    const z0 = WORLD_MIN_Z + cy0 * CELL, z1 = WORLD_MIN_Z + (cy1 + 1) * CELL;
    for (const feature of map.landcover) {
      if (!GREEN_KINDS.test(feature.kind)) continue;
      if (feature.outline[0][0] < x0 - 200 || feature.outline[0][0] > x1 + 200
        || feature.outline[0][1] < z0 - 200 || feature.outline[0][1] > z1 + 200) continue;
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [x, z] of feature.outline) {
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      }
      const step = 28;
      for (let x = Math.max(minX, x0); x <= Math.min(maxX, x1); x += step) {
        for (let z = Math.max(minZ, z0); z <= Math.min(maxZ, z1); z += step) {
          if (rng() > 0.32) continue;
          const y = terrainHeightAt(x, z);
          addTree(propBuilder, x, y, z, (x * 31.7 + z * 17.3) | 0);
        }
      }
    }
  }

  function buildChunk(key) {
    if (chunkGroups.has(key)) return;
    const cx = key % CHUNK_COLS;
    const cy = Math.floor(key / CHUNK_COLS);
    const cx0 = cx * CHUNK_CELLS, cy0 = cy * CHUNK_CELLS;
    const cx1 = Math.min(MAP_W - 1, cx0 + CHUNK_CELLS - 1);
    const cy1 = Math.min(MAP_H - 1, cy0 + CHUNK_CELLS - 1);
    const builders = {
      ground: new GeoBuilder(), road: new GeoBuilder(), building: new GeoBuilder(),
      prop: new GeoBuilder(),
    };
    addTerrainChunk(builders.ground, cx0, cy0, cx1, cy1);
    const roads = roadsByChunk.get(key) || [];
    for (const { road, a, b } of roads) {
      const width = Math.max(2.2, road.widthMeters);
      // 人行道只铺在够宽的车行道上：窄巷 / 步道 / 小服务道没有人行道，
      // OSM 里也没画，多铺一层只会浪费三角形并把路口糊平。
      const hasWalk = MOTOR_WITH_WALK.has(road.highway) && width >= 7;
      // 一条 OSM 线段可能长过几百米：按 24 m 折点切开，路面/人行道才能贴住分级后的地形，
      // 否则单块四边形会用两端高程插值，在坡上翘成浮板。
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = road.bridge || road.tunnel ? 1 : Math.max(1, Math.ceil(segLen / 24));
      for (let k = 0; k < steps; k++) {
        const t0 = k / steps, t1 = (k + 1) / steps;
        const pa = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
        const pb = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
        // 人行道进 ground builder：地形贴图是细颗粒、无网格线的中性灰，
        // 配浅混凝土顶点色就与粗糙的沥青分开；放进 road builder 会和车行道同材质。
        if (hasWalk) addSidewalkRibbons(builders.ground, null, pa, pb, width, 3.2, '#7c7f82', road);
        /* 顶点色是沥青贴图的乘数：贴图本身已是中灰（≈#8f），
           再乘 #efeee9 等于把路面拉到接近纯白（线性 0.86）——阳光下就是一片白楔子。
           沥青用 0.52 的中灰压暗，桥面混凝土略亮一点。 */
        addRoadRibbon(builders.road, pa, pb, width, road.bridge ? '#c2c5cb' : '#a19e96', ROAD_LIFT, road);
        addRoadMarkings(builders.road, pa, pb, width, road);
        addRetainingWall(builders.prop, pa, pb, width, road);
      }
    }
    // 路口：斑马线 + 停止线（画在真实岔口上，不是按固定周期撒）
    for (const j of junctionByChunk.get(key) || []) addCrosswalks(builders.road, j);
    // 行道树：按坐标散开树干/冠幅，避免全城同一个绿球
    for (const t of streetTreesByChunk.get(key) || []) {
      addTree(builders.prop, t.x, terrainHeightAt(t.x, t.z), t.z, t.hash);
    }
    // 架空线：电线杆 + 两根带垂度的导线
    for (const p of polesByChunk.get(key) || []) addPole(builders.prop, p);
    // 铁路：地面线铺道砟 + 钢轨，高架线出箱梁 + 支柱
    for (const { line, a, b } of railByChunk.get(key) || []) {
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      // 高架段整段一次成型：墩距由 addRailSegment 的 pierEvery 控制，
      // 再按 24 m 细分只会在接缝处生成重复支柱。
      const steps = (line.bridge || line.layer > 0) ? 1 : Math.max(1, Math.ceil(segLen / 24));
      for (let k = 0; k < steps; k++) {
        const t0 = k / steps, t1 = (k + 1) / steps;
        addRailSegment(builders.prop,
          [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0],
          [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1], line);
      }
    }
    for (const building of buildingsByChunk.get(key) || []) {
      addBuilding(builders.building, builders.prop, building);
      // roof builder is covered by building builder's roof triangles; keep separate empty
    }
    addTreesAndLamps(builders.prop, cx0, cy0, cx1, cy1);
    // 路灯：沿主干道每 70 m 一盏，只在当前块内
    for (const { road, a, b } of roads) {
      if (!['primary', 'secondary', 'tertiary', 'trunk', 'motorway', 'residential'].includes(road.highway)) continue;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < 35) continue;
      const nx = -dz / len, nz = dx / len;
      for (let d = 20; d < len; d += 70) {
        const x = a[0] + dx * (d / len) + nx * (road.widthMeters / 2 + 1.2);
        const z = a[1] + dz * (d / len) + nz * (road.widthMeters / 2 + 1.2);
        const y = terrainHeightAt(x, z) + WALK_LIFT_LOCAL;
        addCylinder(builders.prop, x, y, z, 0.16, 6.2, '#8d9298', 5);
        // 灯臂朝车道一侧探出 1.5 m，灯头挂在臂端（addBox 是轴对齐方盒，按主方向选一条臂）。
        const armLen = 1.5;
        const armX = -nx * armLen, armZ = -nz * armLen;
        const sideways = Math.abs(armZ) > Math.abs(armX);
        addBox(builders.prop, x + armX * 0.5, y + 6.14, z + armZ * 0.5,
          sideways ? 0.12 : Math.abs(armX), 0.12, sideways ? Math.abs(armZ) : 0.12, '#8d9298');
        addBox(builders.prop, x + armX, y + 6.02, z + armZ, 0.7, 0.14, 0.7, '#ffdca0');
        if (lampSpots.length < 4000) lampSpots.push({ x, z, alongX: Math.abs(dx) > Math.abs(dz) });
      }
    }
    const chunkGroup = new THREE.Group();
    chunkGroup.name = `Chunk#${cx},${cy}`;
    for (const [name, builder] of Object.entries(builders)) {
      const geo = builder.build();
      if (!geo) continue;
      const mesh = new THREE.Mesh(geo, chunkMaterials[name]);
      mesh.name = name === 'building' ? `Buildings#${cx},${cy}` : `${name}#${cx},${cy}`;
      mesh.castShadow = name === 'building' || name === 'prop';
      mesh.receiveShadow = name !== 'lamp';
      chunkGroup.add(mesh);
    }
    group.add(chunkGroup);
    chunkGroups.set(key, chunkGroup);
  }

  function disposeChunk(key) {
    const chunk = chunkGroups.get(key);
    if (!chunk) return;
    chunk.traverse((object) => {
      if (object.geometry) object.geometry.dispose();
    });
    group.remove(chunk);
    chunkGroups.delete(key);
  }

  /* ---------------- 流式加载 ---------------- */
  let activeRadius = quality === 'low' ? 2 : quality === 'medium' ? 3 : 4;
  let lastChunk = null;
  const playerPos = opts.playerPos || opts.player || { x: START_WORLD.x, z: START_WORLD.z };

  function refreshChunks(force = false) {
    const center = chunkOfWorld(playerPos.x, playerPos.z);
    const key = chunkIndex(center.cx, center.cy);
    if (!force && key === lastChunk) return;
    lastChunk = key;
    const wanted = new Set();
    for (let dy = -activeRadius; dy <= activeRadius; dy++) {
      for (let dx = -activeRadius; dx <= activeRadius; dx++) {
        const cx = center.cx + dx, cy = center.cy + dy;
        if (cx < 0 || cy < 0 || cx >= CHUNK_COLS || cy >= CHUNK_ROWS) continue;
        if (dx * dx + dy * dy > (activeRadius + 0.5) ** 2) continue;
        const k = chunkIndex(cx, cy);
        wanted.add(k);
      }
    }
    for (const k of [...chunkGroups.keys()]) if (!wanted.has(k)) disposeChunk(k);
    for (const k of wanted) buildChunk(k);
  }

  /* ---------------- 昼夜 ---------------- */
  /* 与 city.js 的 DAY_KEYS 同一套灯值（amb 尤其重要）：ACES 的 toe 会把低照度
     压掉约 4 倍，夜里 hemi 必须给到白天的 7 倍左右，街道才看得清又不发灰。
     之前这里只有 sun/neon，hemi 固定 0.65+sun*0.18，入夜后整条街是黑的。 */
  const DAY_KEYS = [
    { t: 0, sun: 0.80, neon: 0.55, amb: 7.60, sky: NIGHT },
    { t: 5, sun: 0.85, neon: 0.50, amb: 7.70, sky: NIGHT },
    { t: 6.6, sun: 0.95, neon: 0.30, amb: 2.60, sky: DUSK },
    { t: 9, sun: 2.30, neon: 0.06, amb: 1.05, sky: DAY },
    { t: 15, sun: 2.35, neon: 0.05, amb: 1.06, sky: DAY },
    { t: 18.2, sun: 1.10, neon: 0.28, amb: 1.60, sky: DUSK },
    { t: 19.6, sun: 0.90, neon: 0.45, amb: 4.40, sky: DUSK },
    { t: 21, sun: 0.80, neon: 0.55, amb: 7.40, sky: NIGHT },
    { t: 24, sun: 0.80, neon: 0.55, amb: 7.60, sky: NIGHT },
  ];
  function sampleDay(time) {
    const t = ((time % 24) + 24) % 24;
    let a = DAY_KEYS[0], b = DAY_KEYS[DAY_KEYS.length - 1];
    for (let i = 1; i < DAY_KEYS.length; i++) {
      if (t <= DAY_KEYS[i].t) { a = DAY_KEYS[i - 1]; b = DAY_KEYS[i]; break; }
    }
    const k = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
    return {
      sun: lerp(a.sun, b.sun, k),
      amb: lerp(a.amb, b.amb, k),
      neon: lerp(a.neon, b.neon, k),
      sky: a.sky,
      mix: k,
    };
  }
  const _sunDir = new THREE.Vector3(0.45, 0.72, 0.35).normalize();
  let curTime = 6.6;
  let blackout = 0;
  let blackoutTarget = 0;
  let wetState = 0;

  function applyDaylight(time) {
    curTime = time;
    const k = sampleDay(time);
    const sky = k.sky;
    skyMat.uniforms.top.value.set(sky.skyTop);
    skyMat.uniforms.mid.value.set(sky.skyMid);
    skyMat.uniforms.hor.value.set(sky.skyHor);
    scene.fog.color.set(sky.fog);
    fog.density = sky.fogD;
    hemi.color.set(sky.hemiSky);
    hemi.groundColor.set(sky.hemiGnd);
    /* 白天半球光 +18%（背光立面几乎只吃半球光），夜里按 amb 直接给足。
       重庆的峡谷里，背光立面靠天光与对岸反射还能看清窗洞；
       只给 0.18 的半球光会让整面墙连同窗格一起变黑（近看是蜂窝）。 */
    hemi.intensity = k.amb * (k.sun > 1.2 ? 1.55 : 1.0);
    // 峡谷补光：从地面方向打一盏极弱的冷色，模拟江面与街面的反射
    bounce.intensity = k.sun > 1.2 ? 0.42 : 0.15;
    ambient.intensity = k.sun > 1.2 ? 0.18 : 0.32;
    const day = clamp((k.sun - 1.2) / 1.1, 0, 1);
    /* 太阳高度角封顶 ≈62°。原来的轨迹在正午到 90°（垂直照射），
       重庆主城的中位坡度只有 7.6°，垂直光下所有缓坡同亮度，
       整座山城在屏幕上被压成一张平板 —— 地形起伏「看不见」的根因在这里，
       而不是几何。压顶后坡面才有朝光/背光的分化。 */
    const angle = ((time - 6) / 24) * Math.PI * 2;
    const elevRaw = Math.sin(angle);
    const elev = Math.max(-0.2, Math.min(0.88, elevRaw));
    // 方位随时间转过约 ±60°，让同一片坡在上午/下午得到不同的明暗
    const az = Math.cos(angle) * 0.75;
    _sunDir.set(az, elev, Math.sqrt(Math.max(0.04, 1 - elev * elev - az * az))).normalize();
    sun.position.set(shadowFocus.x + _sunDir.x * 260, _sunDir.y * 260, shadowFocus.z + _sunDir.z * 260);
    // 补光从相反方位、低于地平线打上来
    bounce.position.set(shadowFocus.x - _sunDir.x * 200, -60, shadowFocus.z - _sunDir.z * 200);
    bounce.target.position.set(shadowFocus.x, 40, shadowFocus.z);
    sun.intensity = k.sun * (1 - blackout * 0.9);
    sun.color.set(sky.sun);
    /* 夜间窗灯：只让**贴图上的窗格**亮，不要整面墙一起发光。
       matBuilding.emissive 是 #ffc48a，emissiveIntensity 一给就让整张立面（含墙身）
       被染成橙色 —— 夜里远看是一堵橙色墙。这里只在贴图的窗格区域有足够的亮度差，
       因此把强度压到 0.10 以内，墙身保持中性，窗格仍能透出暖光。 */
    matBuilding.emissive.setHex(k.sun > 1.2 ? 0x000000 : 0x6a5a48);
    matBuilding.emissiveIntensity = Math.min(k.neon, 0.55) * 0.22 * (1 - blackout);
    // 白天（k.sun > 1.2）完全关掉窗灯自发光，否则整面墙被暖色提亮成棕色
    if (k.sun > 1.2) matBuilding.emissiveIntensity = 0;
    matWater.emissiveIntensity = 0.05 + k.neon * 0.06;
    // 湿路：更光滑 + 更强环境反射（干 0.85/0.4 → 湿 0.42/1.25）
    matRoad.roughness = lerp(0.85, 0.42, wetState);
    matRoad.envMapIntensity = lerp(0.4, 1.25, wetState);
    matBuilding.color.setScalar(1 - wetState * 0.08);
    matGround.color.setScalar(1 - wetState * 0.06);
    sun.castShadow = quality !== 'low' && day > 0.1;
  }

  const shadowFocus = new THREE.Vector3(playerPos.x, 0, playerPos.z);
  let shadowDist2 = 0;

  function updateShadows(x, z) {
    if (quality === 'low' || !sun.castShadow) return;
    const dx = x - shadowFocus.x, dz = z - shadowFocus.z;
    shadowDist2 = dx * dx + dz * dz;
    if (shadowDist2 < 64) return;
    shadowFocus.set(x, 0, z);
    sun.target.position.set(x, 0, z);
    sun.position.set(x + _sunDir.x * 260, _sunDir.y * 260, z + _sunDir.z * 260);
    sun.shadow.needsUpdate = true;
  }

  /* ---------------- 初始化 ---------------- */
  sun.target.position.set(playerPos.x, 0, playerPos.z);
  applyDaylight(curTime);
  sun.shadow.needsUpdate = true;
  refreshChunks(true);

  function update(dt, timeOfDay) {
    blackout += (blackoutTarget - blackout) * Math.min(1, dt * 2.5);
    const p = opts.player && Number.isFinite(opts.player.x)
      ? opts.player : (G.player && Number.isFinite(G.player.x) ? G.player : playerPos);
    if (p) {
      playerPos.x = p.x; playerPos.z = p.z;
      updateShadows(p.x, p.z);
      refreshChunks(false);
      sky.position.set(p.x, 0, p.z);
    }
    if (Math.abs(timeOfDay - curTime) > 0.01 || blackout > 0.001) applyDaylight(timeOfDay);
    for (const tick of landmarkTicks) tick(0, 0);
  }

  function setQuality(q) {
    quality = q;
    activeRadius = q === 'low' ? 2 : q === 'medium' ? 3 : 4;
    sun.castShadow = q !== 'low';
    sun.shadow.mapSize.set(q === 'high' ? 2048 : 1024, q === 'high' ? 2048 : 1024);
    // 阴影贴图是手动驱动的（autoUpdate = false）。释放后必须置 needsUpdate，
    // 否则这一帧起所有接收者都采样空贴图，整屏变成黑色硬边阴影。
    if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    sun.shadow.needsUpdate = true;
    lastChunk = null;
    refreshChunks(true);
    for (const chunk of chunkGroups.values()) {
      chunk.traverse((o) => {
        if (o.isMesh) o.castShadow = q !== 'low' && /building|prop/.test(o.name);
      });
    }
  }

  function setWetness(k) {
    wetState = clamp(k, 0, 1);
    applyDaylight(curTime);
    return wetSnapshot();
  }
  function wetSnapshot() {
    return {
      roughness: matRoad.roughness,
      env: matRoad.envMapIntensity,
      puddles: quality === 'low' ? 0 : 12,
    };
  }

  function randomRoadPoint() {
    const roads = map.roads.filter((road) => ['primary', 'secondary', 'tertiary', 'residential'].includes(road.highway));
    if (!roads.length) return { x: START_WORLD.x, z: START_WORLD.z };
    for (let tries = 0; tries < 20; tries++) {
      const road = roads[Math.floor(rng() * roads.length)];
      const p = road.centerline[Math.floor(rng() * road.centerline.length)];
      if (p) return { x: p[0], z: p[1] };
    }
    return { x: START_WORLD.x, z: START_WORLD.z };
  }

  function dispose() {
    for (const key of [...chunkGroups.keys()]) disposeChunk(key);
    group.traverse((object) => {
      if (object.geometry) object.geometry.dispose();
    });
    for (const t of ownedTextures) if (t && t.dispose) t.dispose();
    for (const m of ownedMaterials) if (m && m.dispose) m.dispose();
    if (sun.shadow && sun.shadow.map) sun.shadow.map.dispose();
    if (group.parent) group.parent.remove(group);
  }

  return {
    group,
    colliders,
    landmarks,
    buildingHeights,
    randomRoadPoint,
    update,
    dispose,
    setQuality,
    setBlackout: (on) => { blackoutTarget = on ? 1 : 0; },
    lampSpots,
    infillRejects,
    buildRejects,
    lampLevel: () => clamp(1 - sampleDay(curTime).sun / 2.4, 0, 1),
    setWetness,
    wetness: () => wetState,
    shadowInfo: () => ({ size: sun.shadow.mapSize.x, half: sun.shadow.camera.right, cast: sun.castShadow }),
    render: { exposure: EXPOSURE, bloom: BLOOM, get wet() { return wetSnapshot(); } },
    stats: {
      buildings: map.buildings.length,
      chunks: chunkGroups.size,
      roads: map.roads.length,
      colliders: colliders.length,
      lamps: lampSpots.length,
    },
    streetDetail: { facade: {}, roof: 0, furniture: {} },
    traffic: { density: 0.6, spawnInterval: 2.4 },
    source: 'osm',
  };
}
