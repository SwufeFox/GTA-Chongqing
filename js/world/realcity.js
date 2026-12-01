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
  MAP_W, MAP_H, CELL, CELL_WATER, CELL_LAND,
  WORLD_MIN_X, WORLD_MIN_Z, WORLD_MAX_X, WORLD_MAX_Z,
  DISTRICTS, LANDMARKS, START_WORLD, districtOf,
} from '../mapdata.js';
import { TERRAIN_SUBDIV, terrainHeightAt as sampleTerrainHeight } from './terrain.js';
import { DAY, DUSK, NIGHT, BLOOM, EXPOSURE } from '../art/palette.js';
import { ASPHALT_LIFT, WALK_LIFT } from './streets.js';
import { texture } from '../assets.js';
import { authoredSites, storySites, storyStairs, storyTreadHeight } from './storysites.js';
import { isStoryBridgeRoad, storyBridgeHeightAt } from './storybridge.js';

const CHUNK_CELLS = 30;
const CHUNK_SIZE = CHUNK_CELLS * CELL;
const CHUNK_COLS = Math.ceil(MAP_W / CHUNK_CELLS);
const CHUNK_ROWS = Math.ceil(MAP_H / CHUNK_CELLS);
const H_SNAP = 1 / 3;
const ROAD_LIFT = ASPHALT_LIFT;
const WALK_LIFT_LOCAL = WALK_LIFT;
const SIDEWALK_WIDTH = 3.2;
const STREAM_BUDGET_MS = 3;
const CAMERA_TERRAIN_MARGIN = 24;
const ATTRIBUTE_BATCH = 12_288;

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
const LAMP_ROADS = new Set(['primary', 'secondary', 'tertiary', 'trunk', 'motorway', 'residential']);

function roadWidth(road) {
  return Math.max(2.2, road.widthMeters || 4);
}

function sidewalkWidth(road, width) {
  return MOTOR_WITH_WALK.has(road.highway) && width >= 7 && !road.tunnel ? SIDEWALK_WIDTH : 0;
}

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
  constructor(textured = true) {
    this.pos = [];
    this.nor = [];
    this.uv = textured ? [] : null;
    this.col = [];
    this.idx = [];
    this.count = 0;
  }
  vertex(x, y, z, nx, ny, nz, u, v, color) {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    if (this.uv) this.uv.push(u, v);
    this.col.push(color[0], color[1], color[2]);
    return this.count++;
  }
  triangle(a, b, c) { this.idx.push(a, b, c); }
  quad(a, b, c, d) { this.idx.push(a, b, c, a, c, d); }
  get empty() { return this.idx.length === 0; }
  build() {
    const steps = this.buildSteps();
    let result = steps.next();
    while (!result.done) result = steps.next();
    return result.value;
  }

  *buildSteps() {
    if (this.empty) return null;
    const geo = new THREE.BufferGeometry();
    const positions = new Float32Array(this.pos.length);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let first = 0; first < positions.length; first += ATTRIBUTE_BATCH) {
      const last = Math.min(first + ATTRIBUTE_BATCH, positions.length);
      for (let i = first; i < last; i += 3) {
        positions[i] = this.pos[i]; positions[i + 1] = this.pos[i + 1]; positions[i + 2] = this.pos[i + 2];
        const x = positions[i], y = positions[i + 1], z = positions[i + 2];
        minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); maxZ = Math.max(maxZ, z);
      }
      if (last < positions.length) yield;
    }
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('normal', yield* buildAttribute(this.nor, Float32Array, 3));
    if (this.uv) geo.setAttribute('uv', yield* buildAttribute(this.uv, Float32Array, 2));
    geo.setAttribute('color', yield* buildAttribute(this.col, Float32Array, 3));
    geo.setIndex(yield* buildAttribute(this.idx, this.count > 65000 ? Uint32Array : Uint16Array, 1));
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(minX, minY, minZ), new THREE.Vector3(maxX, maxY, maxZ));
    geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
    return geo;
  }
}

function* buildAttribute(values, Type, itemSize) {
  const array = new Type(values.length);
  for (let first = 0; first < array.length; first += ATTRIBUTE_BATCH) {
    const last = Math.min(first + ATTRIBUTE_BATCH, array.length);
    for (let i = first; i < last; i++) array[i] = values[i];
    if (last < array.length) yield;
  }
  return new THREE.BufferAttribute(array, itemSize);
}

const BOX_FACES = [
  { n: [0, 1, 0], v: [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]] },
  { n: [0, -1, 0], v: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
  { n: [0, 0, 1], v: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
  { n: [0, 0, -1], v: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
  { n: [1, 0, 0], v: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
  { n: [-1, 0, 0], v: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
];

function addBox(builder, x, y, z, w, h, d, hex, uvScale = 1, ux = 1, uz = 0) {
  const color = hexToLinear(hex);
  const hw = w / 2, hh = h / 2, hd = d / 2;
  for (const face of BOX_FACES) {
    const nx = face.n[0] * ux - face.n[2] * uz, nz = face.n[0] * uz + face.n[2] * ux;
    const base = builder.count;
    for (let i = 0; i < 4; i++) {
      const [px, py, pz] = face.v[i];
      const dx = px * hw, dz = pz * hd;
      builder.vertex(x + dx * ux - dz * uz, y + py * hh, z + dx * uz + dz * ux, nx, face.n[1], nz,
        (i === 1 || i === 2 ? 1 : 0) * uvScale, (i <= 1 ? 0 : 1) * uvScale, color);
    }
    builder.quad(base, base + 1, base + 2, base + 3);
  }
}

function addCylinder(builder, x, y, z, r, h, hex, sides = 6, topRadius = r, cap = false) {
  const color = hexToLinear(hex);
  const top = cap ? builder.vertex(x, y + h, z, 0, 1, 0, 0, 0, color) : -1;
  const slope = (r - topRadius) / h;
  const n = 1 / Math.hypot(1, slope);
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 1) / sides) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    const nx = Math.cos((a0 + a1) / 2) * n, nz = Math.sin((a0 + a1) / 2) * n;
    const ny = slope * n;
    const b = builder.count;
    builder.vertex(x + c0 * r, y, z + s0 * r, nx, ny, nz, 0, 0, color);
    builder.vertex(x + c1 * r, y, z + s1 * r, nx, ny, nz, 1, 0, color);
    builder.vertex(x + c1 * topRadius, y + h, z + s1 * topRadius, nx, ny, nz, 1, 1, color);
    builder.vertex(x + c0 * topRadius, y + h, z + s0 * topRadius, nx, ny, nz, 0, 1, color);
    builder.quad(b, b + 3, b + 2, b + 1);
    if (cap) {
      const p = builder.vertex(x + c1 * topRadius, y + h, z + s1 * topRadius, 0, 1, 0, 0, 0, color);
      const q = builder.vertex(x + c0 * topRadius, y + h, z + s0 * topRadius, 0, 1, 0, 0, 0, color);
      builder.triangle(top, p, q);
    }
  }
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
  const terrainHeightAtRaw = (x, z) => sampleTerrainHeight(map, x, z);
  // 街区细节用 3 m 对齐的缓存；地形网格直接采样真实顶点坐标。
  const heightCache = new Map();
  function terrainHeightAt(x, z) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return 0;
    const sx = Math.round(x * H_SNAP);
    const sz = Math.round(z * H_SNAP);
    const key = sx * 1000003 + sz;
    let height = heightCache.get(key);
    if (height === undefined) {
      height = terrainHeightAtRaw(sx / H_SNAP, sz / H_SNAP);
      heightCache.set(key, height);
    }
    return height;
  }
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
  const sitesByChunk = new Map();
  const lampSpots = [];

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
  function occHits(x0, z0, x1, z1, margin, ignore) {
    const r = occRange(x0 - margin, z0 - margin, x1 + margin, z1 + margin);
    for (let ix = r.ix0; ix <= r.ix1; ix++) {
      for (let iz = r.iz0; iz <= r.iz1; iz++) {
        const list = occBuckets.get(occKey(ix, iz));
        if (!list) continue;
        for (const b of list) {
          if (ignore && b.owner === ignore) continue;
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
  function overlapsSite(x0, z0, x1, z1) {
    for (const { reserve } of authoredSites) {
      if (x1 > reserve.x0 && x0 < reserve.x1 && z1 > reserve.z0 && z0 < reserve.z1) return true;
    }
    return false;
  }
  for (const site of authoredSites) {
    const { x0, z0, x1, z1 } = site.reserve;
    const key = chunkKeyAtWorld((x0 + x1) / 2, (z0 + z1) / 2);
    sitesByChunk.set(key, { ...site, solids: prepareSiteSolids(site.blocks) });
    occAdd({ ...site.reserve, owner: site });
  }
  for (const building of map.buildings) {
    for (const { outer } of building.polygons || [{ outer: building.outline }]) {
      occAdd({ ...boxOfRing(outer), owner: building });
    }
  }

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
      const building = {
        id: 'infill',
        levels: Math.max(1, Math.round(height / 3.2)),
        heightMeters: Math.round(height * 10) / 10,
        outline: ring,
        infill: true,
      };
      generated.push(building);
      occAdd({ ...box, owner: building });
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
  const buildRejects = { clean: 0, ring: 0, ok: 0 };

  /* ---------------- 索引：建筑 / 道路 / 绿地 ---------------- */
  const buildingsByChunk = new Map();
  for (const buildings of [map.buildings, infillBuildings]) {
    for (const building of buildings) {
      const polygons = building.polygons || [{ outer: building.outline, holes: building.holes || [] }];
      for (const polygon of polygons) {
        const record = prepareBuilding(building, polygon);
        if (!record) continue;
        const { x, z, height, wallBottom, roofY, ring, holes, bounds } = record;
        const key = chunkKeyAtWorld(x, z);
        let list = buildingsByChunk.get(key);
        if (!list) buildingsByChunk.set(key, list = []);
        list.push(record);
        buildingHeights.push({ x, z, h: height });
        if (holes.length || (!building.infill && overlapsSite(bounds.x0, bounds.z0, bounds.x1, bounds.z1))) {
          addCourtyardColliders(ring, holes, bounds, wallBottom, roofY);
        } else {
          addBuildingCollider(bounds.x0, bounds.z0, bounds.x1, bounds.z1, wallBottom, roofY);
        }
      }
    }
  }

  const roadsByChunk = new Map();
  for (const road of map.roads) {
    if (road.highway === 'construction' || road.highway === 'proposed'
      || road.highway === 'platform' || road.highway === 'corridor'
      || road.highway === 'elevator' || road.highway === 'ladder') continue;
    const pts = road.centerline;
    const pieceSize = isStoryBridgeRoad(road) ? (road.bridge ? 18 : 4) : 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const pieces = pieceSize ? Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / pieceSize)) : 1;
      let start = a;
      for (let j = 1; j <= pieces; j++) {
        const end = j === pieces ? b : [lerp(a[0], b[0], j / pieces), lerp(a[1], b[1], j / pieces)];
        const key = chunkKeyAtWorld((start[0] + end[0]) / 2, (start[1] + end[1]) / 2);
        let list = roadsByChunk.get(key);
        if (!list) roadsByChunk.set(key, list = []);
        list.push({ road, a: start, b: end });
        start = end;
      }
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
          if (overlapsSite(px - 0.5, pz - 0.5, px + 0.5, pz + 0.5)) {
            prev = null;
            d += 26;
            continue;
          }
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
      if (road.tunnel || road.bridge || road.layer || road.highway === 'steps') continue;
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
          if ((hkey & 3) !== 0 && !occHits(px, pz, px, pz, 0.55)) {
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
    if (!GREEN_KINDS.test(feature.kind)) continue;
    for (const { outer, holes } of feature.polygons || [{ outer: feature.outline, holes: [] }]) {
      const bounds = boxOfRing(outer);
      const first = chunkOfWorld(bounds.x0, bounds.z0);
      const last = chunkOfWorld(bounds.x1, bounds.z1);
      const polygon = { outer, holes, bounds };
      for (let cy = first.cy; cy <= last.cy; cy++) {
        for (let cx = first.cx; cx <= last.cx; cx++) {
          const key = chunkIndex(cx, cy);
          let list = greenByChunk.get(key);
          if (!list) greenByChunk.set(key, list = []);
          list.push(polygon);
        }
      }
    }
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
      case 'press':
        height = 12;
        addBox(g, x, y + height / 2, z, 22, height, 18, '#7a5a3e', 2);
        addBox(g, x, y + 2.8, z + 9.08, 9.6, 5.6, 0.18, '#45575c');
        addBox(g, x, y + 5.72, z + 9.55, 10.8, 0.23, 1.2, '#a04b41');
        addBox(g, x, y + 5.5, z + 9.67, 1, 0.15, 0.33, '#f8d897');
        break;
      case 'safehouse': height = 14; addBox(g, x, y + height / 2, z, 20, height, 16, '#7c5548', 2); addBox(g, x, y + height + 1, z, 22, 2, 18, '#ffd23d'); break;
      case 'club': height = 18; addBox(g, x, y + height / 2, z, 24, height, 20, '#3c324a', 3); addBox(g, x, y + height + 1.5, z, 18, 3, 14, '#ff6bd6'); break;
      case 'apartment': height = 72; addBox(g, x, y + height / 2, z, 22, height, 18, '#786d8a', 4); addBox(g, x, y + height + 1, z, 14, 2, 12, '#3df0ff'); break;
      case 'ropeway': height = 26; addBox(g, x, y + 4, z, 22, 8, 16, '#8f97a2', 2); addCylinder(g, x + 9, y, z, 1.2, 26, '#8b919b', 6); addBox(g, x + 4, y + 12, z, 12, 0.4, 0.4, '#c9342d'); break;
      case 'depot': height = 16; addBox(g, x, y + height / 2, z, 40, height, 28, '#5c564a', 3); break;
      case 'hangar': height = 22; addBox(g, x, y + height / 2, z, 52, height, 34, '#8d959d', 4); addBox(g, x, y + height + 1, z, 54, 2, 36, '#3df0ff'); break;
      case 'archive': height = 28; addBox(g, x, y + height / 2, z, 30, height, 22, '#667785', 3); break;
      case 'coastguard': height = 42; addCylinder(g, x, y, z, 2.4, height, '#9aa3ae', 8); addBox(g, x, y + height, z, 8, 2, 8, '#4f9dff'); break;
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
    const built = authoredSites.some(({ id }) => id === landmark.id) ? null : landmarkMesh(landmark);
    landmarks[landmark.id] = {
      x: landmark.x, z: landmark.z,
      y: built ? built.y : terrainHeightAt(landmark.x, landmark.z),
      mesh: built ? built.mesh : null,
      name: landmark.name, kind: landmark.kind,
    };
  }

  /* ---------------- 块几何 ---------------- */
  const chunkMaterials = { ground: matGround, road: matRoad, building: matBuilding, prop: matProp, details: matProp };

  const urbanLinear = hexToLinear('#767b7e');
  /* 绿地色：压暗去饱和，避免正午下变成一条发光的荧光草皮。 */
  const greenLinear = hexToLinear('#4e5c44');
  const riverBedLinear = hexToLinear('#1d3d5c');

  function prepareSiteSolids(blocks) {
    const solids = [];
    for (const { x0, z0, x1, z1, height, color, footing, stepped, levelAt } of blocks) {
      const columns = stepped ? Math.ceil((x1 - x0) / 3) : 1;
      const rows = stepped ? Math.ceil((z1 - z0) / 3) : 1;
      for (let j = 0; j < rows; j++) {
        const back = lerp(z0, z1, j / rows), front = lerp(z0, z1, (j + 1) / rows);
        for (let i = 0; i < columns; i++) {
          const left = lerp(x0, x1, i / columns), right = lerp(x0, x1, (i + 1) / columns);
          const x = (left + right) / 2, z = (back + front) / 2;
          const floor = Math.min(terrainHeightAtRaw(left, back), terrainHeightAtRaw(right, back),
            terrainHeightAtRaw(left, front), terrainHeightAtRaw(right, front), terrainHeightAtRaw(x, z));
          const top = (levelAt ? terrainHeightAtRaw(...levelAt) : terrainHeightAtRaw(x, z)) + height;
          const bottom = floor - footing;
          solids.push({ x, y: (top + bottom) / 2, z, width: right - left, depth: front - back, height: top - bottom, color });
          addBuildingCollider(left, back, right, front, bottom, top);
        }
      }
    }
    return solids;
  }

  function clipSitePolygon(ring, axis, value, sign) {
    const clipped = [];
    for (let i = 0; i < ring.length; i++) {
      const prev = ring[(i + ring.length - 1) % ring.length], next = ring[i];
      const before = (prev[axis] - value) * sign, after = (next[axis] - value) * sign;
      if ((before < 0) !== (after < 0)) {
        const t = before / (before - after);
        clipped.push([lerp(prev[0], next[0], t), lerp(prev[1], next[1], t)]);
      }
      if (after >= 0) clipped.push(next);
    }
    return clipped;
  }

  function addSitePaving(builder, { x0, z0, x1, z1, color, lift }) {
    // Clip to the terrain mesh's own triangles, so a shallow overlay cannot cut into the slope.
    const size = CELL / TERRAIN_SUBDIV;
    const tint = hexToLinear(color);
    const startX = WORLD_MIN_X + Math.floor((x0 - WORLD_MIN_X) / size) * size;
    const startZ = WORLD_MIN_Z + Math.floor((z0 - WORLD_MIN_Z) / size) * size;
    for (let z = startZ; z < z1; z += size) {
      for (let x = startX; x < x1; x += size) {
        const a = [x, z], b = [x + size, z], c = [x, z + size], d = [x + size, z + size];
        for (let ring of [[a, c, b], [b, c, d]]) {
          ring = clipSitePolygon(ring, 0, x0, 1);
          ring = clipSitePolygon(ring, 0, x1, -1);
          ring = clipSitePolygon(ring, 1, z0, 1);
          ring = clipSitePolygon(ring, 1, z1, -1);
          if (ring.length < 3) continue;
          const first = builder.count;
          for (const [px, pz] of ring) {
            builder.vertex(px, terrainHeightAtRaw(px, pz) + lift, pz, 0, 1, 0, px / 2.4, pz / 2.4, tint);
          }
          for (let i = 2; i < ring.length; i++) builder.triangle(first, first + i - 1, first + i);
        }
      }
    }
  }

  function buildSite(site, { ground, prop }) {
    for (const patch of site.paving) addSitePaving(ground, patch);
    for (const stair of storyStairs) {
      if (stair.id !== site.id) continue;
      const width = (stair.x1 - stair.x0) / stair.count;
      for (let step = 0; step < stair.count; step++) {
        const x0 = stair.x0 + step * width, x1 = x0 + width;
        const top = storyTreadHeight(stair, step, map, sampleTerrainHeight);
        const bottom = Math.min(terrainHeightAtRaw(x0, stair.z0), terrainHeightAtRaw(x1, stair.z0),
          terrainHeightAtRaw(x0, stair.z1), terrainHeightAtRaw(x1, stair.z1)) - 0.04;
        addBox(prop, (x0 + x1) * 0.5, (top + bottom) * 0.5, (stair.z0 + stair.z1) * 0.5,
          width + 0.002, top - bottom, stair.z1 - stair.z0, stair.color);
      }
    }
    for (const { x, y, z, width, height, depth, color } of site.solids) {
      addBox(prop, x, y, z, width, height, depth, color);
    }
    for (const { x, y, z, width, height, depth, color, yaw } of site.trim) {
      addBox(prop, x, terrainHeightAtRaw(x, z) + y, z, width, height, depth, color, 1, Math.cos(yaw), Math.sin(yaw));
    }
  }
  const tintCache = new Map();

  function* addTerrainChunk(builder, cx0, cy0, cx1, cy1) {
    const nx = (cx1 - cx0 + 1) * TERRAIN_SUBDIV + 1;
    const nz = (cy1 - cy0 + 1) * TERRAIN_SUBDIV + 1;
    const originX = WORLD_MIN_X + cx0 * CELL;
    const originZ = WORLD_MIN_Z + cy0 * CELL;
    const step = CELL / TERRAIN_SUBDIV;
    const firstVertex = builder.count;
    const vertexColor = [0, 0, 0];
    const heights = new Float32Array(nx * nz);
    for (let j = 0; j < nz; j++) {
      const z = originZ + j * step;
      for (let i = 0; i < nx; i++) {
        const x = originX + i * step;
        heights[j * nx + i] = terrainHeightAtRaw(x, z);
      }
      if ((j & 7) === 7) yield;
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
        const slopeSquared = nxv * nxv + nzv * nzv;
        const normalScale = 1 / Math.sqrt(1 + slopeSquared);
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
        const slopeK = clamp(1 - Math.sqrt(slopeSquared) * 2.6, 0.72, 1.0)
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
        vertexColor[0] = color[0] * elevR * slopeK;
        vertexColor[1] = color[1] * elevG * slopeK;
        vertexColor[2] = color[2] * elevB * slopeK;
        builder.vertex(x, h, z, nxv * normalScale, normalScale, nzv * normalScale, x / 9, z / 9, vertexColor);
      }
      if ((j & 7) === 7) yield;
    }
    for (let j = 0; j < nz - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = firstVertex + j * nx + i, b = a + 1;
        const c = a + nx, d = c + 1;
        // 对角线必须是 b–c：高度查询也按 (a,c,b)/(b,c,d) 切分，
        // 换一条对角线会让渲染坡面比查询高度高出几十厘米，沥青直接被地形盖住。
        builder.triangle(a, c, b);
        builder.triangle(b, c, d);
      }
      if ((j & 15) === 15) yield;
    }
  }

  function addRoadRibbon(builder, a, b, width, colorHex, lift, road, heightAt = terrainHeightAt) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return;
    const nx = -dz / len, nz = dx / len;
    const hw = width / 2;
    const color = hexToLinear(colorHex);
    const ax = a[0], az = a[1], bx = b[0], bz = b[1];
    // 每个角按自己的地面取高：横坡上整条路面不能只用中线的两个高程，
    // 否则上坡侧的地形会直接盖住沥青（surfaceHeightAt 语义也是「脚下地形 + 抬升」）。
    const liftY = lift + (road.bridge && heightAt === terrainHeightAt ? 0.06 : 0);
    const ayL = heightAt(ax + nx * hw, az + nz * hw) + liftY;
    const ayR = heightAt(ax - nx * hw, az - nz * hw) + liftY;
    const byR = heightAt(bx - nx * hw, bz - nz * hw) + liftY;
    const byL = heightAt(bx + nx * hw, bz + nz * hw) + liftY;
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
      for (const side of heightAt === terrainHeightAt ? [1, -1] : []) {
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
  function addStripe(builder, a, b, nx, nz, offset, half, color, heightAt = terrainHeightAt) {
    const liftY = ROAD_LIFT + 0.035;
    const axL = a[0] + nx * (offset + half), azL = a[1] + nz * (offset + half);
    const axR = a[0] + nx * (offset - half), azR = a[1] + nz * (offset - half);
    const bxL = b[0] + nx * (offset + half), bzL = b[1] + nz * (offset + half);
    const bxR = b[0] + nx * (offset - half), bzR = b[1] + nz * (offset - half);
    const p = builder.count;
    builder.vertex(axL, heightAt(axL, azL) + liftY, azL, 0, 1, 0, 0, 0, color);
    builder.vertex(axR, heightAt(axR, azR) + liftY, azR, 0, 1, 0, 0, 1, color);
    builder.vertex(bxR, heightAt(bxR, bzR) + liftY, bzR, 0, 1, 0, 1, 1, color);
    builder.vertex(bxL, heightAt(bxL, bzL) + liftY, bzL, 0, 1, 0, 1, 0, color);
    builder.quad(p, p + 3, p + 2, p + 1);
  }

  /**
   * 车道标线：白边线 + 中央双黄 + 车道虚线。
   *
   * 只在路面子段（≤24 m）内绘制：长直线一次画完，虚线按 8 m 周期在该子段内均匀排布
   * （24 m = 3 个整周期，相位不会错位），避免逐 6 m 切段把三角形翻几倍。
   */
  function addRoadMarkings(builder, a, b, width, road, heightAt = terrainHeightAt) {
    const profiled = heightAt !== terrainHeightAt;
    if ((road.bridge && !profiled) || road.tunnel) return;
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
      const edge = halfW - (profiled ? 0.54 : 0.34), lineWidth = profiled ? 0.075 : 0.055;
      addStripe(builder, a, b, nx, nz, edge, lineWidth, white, heightAt);
      addStripe(builder, a, b, nx, nz, -edge, lineWidth, white, heightAt);
    }
    if (major && !profiled) {
      if (width >= 9) {
        addStripe(builder, a, b, nx, nz, 0.10, 0.04, yellow);
        addStripe(builder, a, b, nx, nz, -0.10, 0.04, yellow);
      } else {
        addStripe(builder, a, b, nx, nz, 0, 0.045, yellow);
      }
    }
    if (profiled) {
      // Keep the painted lane divider in phase across the streamed pieces of each carriageway.
      const origin = road.centerline[0];
      const distance = Math.hypot(a[0] - origin[0], a[1] - origin[1]);
      for (let d = Math.floor(distance / 12) * 12 - distance; d < len; d += 12) {
        const t0 = Math.max(0, d / len), t1 = Math.min(1, (d + 5) / len);
        if (t1 <= t0) continue;
        addStripe(builder, [a[0] + dx * t0, a[1] + dz * t0], [a[0] + dx * t1, a[1] + dz * t1],
          nx, nz, 0, 0.07, white, heightAt);
      }
      return;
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

  function addStoryBridgeDetails(builder, road, a, b, width, heightAt) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return;
    const ux = dx / len, uz = dz / len, nx = -uz, nz = ux;
    const start = road.centerline[0];
    const distance = Math.hypot(a[0] - start[0], a[1] - start[1]);
    const interval = road.bridge ? 86 : 35;
    for (let d = Math.ceil((distance - 13) / interval) * interval + 13 - distance; d < len; d += interval) {
      const x = a[0] + ux * d, z = a[1] + uz * d;
      const off = width / 2 - 0.36;
      const px = x + nx * off, pz = z + nz * off;
      const y = heightAt(px, pz) + ROAD_LIFT;
      const h = road.bridge ? 6.1 : 1.65;
      addBox(builder, px, y + h / 2, pz, 0.16, h, 0.18, '#737b7b', 1, ux, uz);
      addBox(builder, px - nx * 0.26, y + h - 0.11, pz - nz * 0.26,
        0.38, 0.23, 0.71, road.bridge ? '#ffdea0' : '#e7b349', 1, ux, uz);
      if (road.bridge && Math.round((distance + d - 13) / interval) % 2 === 1) {
        const deck = heightAt(x, z) + ROAD_LIFT - 1.06;
        const k = cellIndexAtWorld(x, z);
        const foot = map.cells[k] === CELL_LAND ? terrainHeightAtRaw(x, z) - 1 : -1.6;
        if (deck - foot > 2) {
          addBox(builder, x, (deck + foot) / 2, z, 4.2, deck - foot, 3.5, '#797f81', 1, ux, uz);
          addBox(builder, x, deck - 0.42, z, 4.9, 0.84, width - 1, '#8c8c87', 1, ux, uz);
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

  function cleanRing(points, hole = false) {
    const ring = [];
    for (const point of points || []) {
      const [x, z] = point;
      if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
      const last = ring[ring.length - 1];
      if (!last || x !== last[0] || z !== last[1]) ring.push(point);
    }
    if (ring.length < 3) return null;
    const first = ring[0], last = ring[ring.length - 1];
    if (first[0] === last[0] && first[1] === last[1]) ring.pop();
    if (ring.length < 3) return null;
    let twiceArea = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      twiceArea += (ring[j][0] - first[0]) * (ring[i][1] - first[1])
        - (ring[i][0] - first[0]) * (ring[j][1] - first[1]);
    }
    if (Math.abs(twiceArea) < 0.002) return null;
    // Opposite winding makes the same wall normal point into the courtyard.
    if ((twiceArea > 0) !== hole) ring.reverse();
    ring.push(ring[0]);
    return ring;
  }

  function pointInRing(x, z, ring) {
    let inside = false;
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1], b = ring[i];
      if ((a[1] > z) !== (b[1] > z) && x < a[0] + (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1])) {
        inside = !inside;
      }
    }
    return inside;
  }

  function prepareBuilding(building, polygon) {
    const ring = cleanRing(polygon.outer);
    if (!ring) { buildRejects.clean++; return null; }
    const holes = [];
    for (const points of polygon.holes || []) {
      const hole = cleanRing(points, true);
      if (hole) holes.push(hole);
    }
    const rings = [ring, ...holes];
    const bounds = boxOfRing(ring);
    const x = (bounds.x0 + bounds.x1) / 2, z = (bounds.z0 + bounds.z1) / 2;
    let base = terrainHeightAt(x, z);
    let low = base, high = base;
    for (const boundary of rings) {
      for (const [px, pz] of boundary) {
        const y = terrainHeightAt(px, pz);
        low = Math.min(low, y);
        high = Math.max(high, y);
      }
    }
    if (building.infill) base -= 0.35;
    const height = Math.max(2.4, Number(building.heightMeters) || 6);
    const roofY = Math.max(base + height, high + Math.min(height, 2.4));
    const levels = Math.max(1, Math.round(Number(building.levels) || height / 3.2));
    const floorHeight = (roofY - base) / levels;
    const hashKey = building.infill ? `${Math.round(x)}:${Math.round(z)}:${Math.round(height)}` : String(building.id);
    let hash = 2166136261;
    for (const ch of hashKey) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
    buildRejects.ok++;
    return { building, ring, holes, rings, bounds, x, z, base, height, roofY, wallBottom: low - 2,
      levels, floorHeight, hash };
  }

  function addBuildingCollider(x0, z0, x1, z1, baseY, h) {
    if (x1 - x0 < 0.05 || z1 - z0 < 0.05) return;
    colliders.push({ x: (x0 + x1) / 2, z: (z0 + z1) / 2,
      hw: (x1 - x0) / 2, hd: (z1 - z0) / 2, h, baseY });
  }

  function addCourtyardColliders(ring, holes, bounds, baseY, roofY) {
    // The engine consumes boxes. Split the solid footprint into strips, breaking at every vertex.
    const rings = [ring, ...holes];
    const cuts = new Set(rings.flatMap((boundary) => boundary.map((p) => p[1])));
    for (let z = bounds.z0 + 2; z < bounds.z1; z += 2) cuts.add(z);
    const rows = [...cuts].sort((a, b) => a - b);
    const crossings = [];
    for (let row = 1; row < rows.length; row++) {
      const z0 = rows[row - 1], z1 = rows[row];
      const z = (z0 + z1) / 2;
      crossings.length = 0;
      for (const boundary of rings) {
        for (let i = 1; i < boundary.length; i++) {
          const a = boundary[i - 1], b = boundary[i];
          if ((a[1] > z) !== (b[1] > z)) crossings.push(lerp(a[0], b[0], (z - a[1]) / (b[1] - a[1])));
        }
      }
      crossings.sort((a, b) => a - b);
      for (let i = 1; i < crossings.length; i += 2) {
        addBuildingCollider(crossings[i - 1], z0, crossings[i], z1, baseY, roofY);
      }
    }
  }

  const RESIDENTIAL = /^(residential|apartments|house|dormitory|terrace|hotel)$/;
  const COMMERCIAL = /^(commercial|retail|shop|supermarket|marketplace)$/;
  const WALL_PALETTE = ['#ded9d1', '#d2c7b8', '#d5d5d0', '#c6d1d9', '#e0d6ce', '#c9c4bc',
    '#a89f92', '#9aa4ad', '#b8a894', '#8f9aa6'];
  const TOWER_PALETTE = ['#d8e2ec', '#c9d6e2', '#e2e9f0', '#a9b6c2', '#8fa0ae', '#cfd9e0'];
  const SHOP_COLORS = ['#6b4538', '#30554c', '#65502c', '#3a4b64', '#634351'];

  function addBuildingShell(walls, roofs, record) {
    const { rings, base, wallBottom, roofY, floorHeight, levels, hash, height } = record;
    const palette = height > 60 ? TOWER_PALETTE : WALL_PALETTE;
    const tint = hexToLinear(palette[hash % palette.length]);
    const wallColor = tint.map((c) => c * (0.86 + levels % 5 * 0.03));
    const wallLow = wallColor.map((c) => c * 0.72);
    const tileWidth = 6 * (2.0 + ((hash >>> 3) % 7) * 0.13);
    const tileHeight = 4 * floorHeight;
    const v0 = (wallBottom - base) / tileHeight, v1 = (roofY - base) / tileHeight;
    let u = ((hash >>> 13) % 23) / 23;
    for (const boundary of rings) {
      for (let i = 1; i < boundary.length; i++) {
        const [ax, az] = boundary[i - 1], [bx, bz] = boundary[i];
        const dx = bx - ax, dz = bz - az;
        const len = Math.hypot(dx, dz);
        const nx = -dz / len, nz = dx / len;
        const nextU = u + len / tileWidth;
        const p = walls.count;
        walls.vertex(ax, wallBottom, az, nx, 0, nz, u, v0, wallLow);
        walls.vertex(bx, wallBottom, bz, nx, 0, nz, nextU, v0, wallLow);
        walls.vertex(bx, roofY, bz, nx, 0, nz, nextU, v1, wallColor);
        walls.vertex(ax, roofY, az, nx, 0, nz, u, v1, wallColor);
        walls.quad(p, p + 1, p + 2, p + 3);
        u = nextU;
      }
    }
    const roofTone = 0.82 + ((hash >>> 5) % 100) * 0.0038;
    const roofColor = hexToLinear('#626367').map((c) => c * roofTone);
    const contours = rings.map((boundary) => boundary.slice(0, -1).map(([x, z]) => new THREE.Vector2(x, z)));
    const faces = THREE.ShapeUtils.triangulateShape(contours[0], contours.slice(1));
    const first = roofs.count;
    for (const contour of contours) {
      for (const { x, y: z } of contour) roofs.vertex(x, roofY, z, 0, 1, 0, 0, 0, roofColor);
    }
    for (const [a, b, c] of faces) {
      const at = (first + a) * 3, bt = (first + b) * 3, ct = (first + c) * 3;
      const p = roofs.pos;
      const cross = (p[bt] - p[at]) * (p[ct + 2] - p[at + 2]) - (p[bt + 2] - p[at + 2]) * (p[ct] - p[at]);
      if (cross > 0) roofs.triangle(first + a, first + c, first + b);
      else if (cross < 0) roofs.triangle(first + a, first + b, first + c);
    }
  }

  function footprintContains(x, z, ring, holes) {
    return pointInRing(x, z, ring) && !holes.some((hole) => pointInRing(x, z, hole));
  }

  function roofFits(x, z, radius, record) {
    if (!footprintContains(x, z, record.ring, record.holes)) return false;
    const limit = (radius + 0.26) ** 2;
    for (const boundary of record.rings) {
      for (let i = 1; i < boundary.length; i++) {
        const a = boundary[i - 1], b = boundary[i];
        const dx = b[0] - a[0], dz = b[1] - a[1];
        const t = clamp(((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz), 0, 1);
        if ((x - a[0] - t * dx) ** 2 + (z - a[1] - t * dz) ** 2 < limit) return false;
      }
    }
    return true;
  }

  function addRoofDetails(builder, record) {
    const { rings, bounds, height, roofY, hash, building } = record;
    if (height < 5 || (building.roofShape && building.roofShape !== 'flat')) return;
    const width = bounds.x1 - bounds.x0, depth = bounds.z1 - bounds.z0;
    if (Math.min(width, depth) < 4) return;
    for (const boundary of rings) {
      for (let i = 1; i < boundary.length; i++) {
        const a = boundary[i - 1], b = boundary[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.32) continue;
        const ux = (b[0] - a[0]) / len, uz = (b[1] - a[1]) / len;
        addBox(builder, (a[0] + b[0]) / 2 + uz * 0.06, roofY + 0.25,
          (a[1] + b[1]) / 2 - ux * 0.06, len, 0.56, 0.18, '#83817c', 1, ux, uz);
      }
    }
    if (height < 8 || width * depth < 70) return;
    // Test the whole pad against roof edges and courtyard walls before placing any equipment.
    const pads = [];
    function place(radius) {
      for (let i = 0; i < 13; i++) {
        const slot = (i + hash % 13) % 13;
        const x = bounds.x0 + width * (0.15 + 0.7 * ((slot * 7) % 13) / 12);
        const z = bounds.z0 + depth * (0.15 + 0.7 * ((slot * 5) % 13) / 12);
        if (pads.some((p) => (p.x - x) ** 2 + (p.z - z) ** 2 < (p.radius + radius + 0.25) ** 2)) continue;
        if (!roofFits(x, z, radius, record)) continue;
        const pad = { x, z, radius };
        pads.push(pad);
        return pad;
      }
      return null;
    }
    const access = height >= 12 && hash % 3 !== 2 ? place(1.78) : null;
    if (access) {
      const { x, z } = access;
      addBox(builder, x, roofY + 1.14, z, 2.4, 2.28, 2, '#8c8b81');
      addBox(builder, x, roofY + 2.35, z, 2.65, 0.16, 2.22, '#646762');
      addBox(builder, x, roofY + 1.02, z + 1.015, 0.82, 2.04, 0.05, '#4d5b57');
    }
    if ((hash & 3) < 2) {
      const tank = place(1.1);
      if (tank) {
        const { x, z } = tank;
        addBox(builder, x, roofY + 0.11, z, 1.48, 0.22, 1.48, '#686760');
        addCylinder(builder, x, roofY + 0.2, z, 0.68, 1.42, '#a2a39d', 8, 0.64, true);
      }
    }
    const ac = !access || (hash & 7) === 3 ? place(1.04) : null;
    if (ac) {
      const { x, z } = ac;
      addBox(builder, x, roofY + 0.07, z, 1.72, 0.14, 1, '#777973');
      for (const dx of [-0.43, 0.43]) {
        addBox(builder, x + dx, roofY + 0.4, z, 0.72, 0.56, 0.64, '#a5aaa7');
        addBox(builder, x + dx, roofY + 0.42, z + 0.325, 0.53, 0.31, 0.02, '#535c5c');
      }
    }
  }

  function streetFrontage(index, record, edge, along) {
    const x = edge.x + edge.ux * along, z = edge.z + edge.uz * along;
    const { ix0, ix1, iz0, iz1 } = occRange(x - 31, z - 31, x + 31, z + 31);
    let closest = null;
    let best = Infinity;
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const segments = index.get(occKey(ix, iz));
        if (!segments) continue;
        for (const { a, ux, uz, len, halfWidth, walk } of segments) {
          if (Math.abs(edge.ux * ux + edge.uz * uz) < 0.72) continue;
          const d = (x - a[0]) * ux + (z - a[1]) * uz;
          if (d < -1.2 || d > len + 1.2) continue;
          const rx = a[0] + ux * d - x, rz = a[1] + uz * d - z;
          const facing = rx * edge.nx + rz * edge.nz;
          const distance = Math.hypot(rx, rz);
          if (facing < distance * 0.7 || distance < halfWidth + 0.3) continue;
          const shoulder = distance - halfWidth - walk;
          if (shoulder > 9 || shoulder < -0.8) continue;
          const score = Math.abs(shoulder) + distance * 0.08;
          if (score >= best) continue;
          const reach = Math.max(0.25, shoulder + 0.12);
          const sx = x + rx / distance * reach, sz = z + rz / distance * reach;
          const ground = terrainHeightAtRaw(x, z);
          const street = terrainHeightAtRaw(sx, sz) + (walk ? WALK_LIFT_LOCAL : ROAD_LIFT);
          if (Math.abs(ground - street) > 1.12 || Math.abs(ground - record.base) > 2.3) continue;
          const mx = (x + sx) / 2, mz = (z + sz) / 2;
          if (reach > 1.2 && occHits(mx, mz, mx, mz, 0.2, record.building)) continue;
          best = score;
          closest = { ground, reach };
        }
      }
    }
    return closest;
  }

  function edgeBox(builder, edge, at, out, y, width, height, depth, color) {
    addBox(builder, edge.x + edge.ux * at + edge.nx * out, y, edge.z + edge.uz * at + edge.nz * out,
      width, height, depth, color, 1, edge.ux, edge.uz);
  }

  function edgePanel(builder, edge, at, out, y, width, height, hex) {
    const x = edge.x + edge.ux * at + edge.nx * out;
    const z = edge.z + edge.uz * at + edge.nz * out;
    const wx = width * edge.ux / 2, wz = width * edge.uz / 2;
    const color = hexToLinear(hex);
    const p = builder.vertex(x - wx, y, z - wz, edge.nx, 0, edge.nz, 0, 0, color);
    builder.vertex(x + wx, y, z + wz, edge.nx, 0, edge.nz, 0, 0, color);
    builder.vertex(x + wx, y + height, z + wz, edge.nx, 0, edge.nz, 0, 0, color);
    builder.vertex(x - wx, y + height, z - wz, edge.nx, 0, edge.nz, 0, 0, color);
    builder.quad(p, p + 1, p + 2, p + 3);
  }

  function addDoor(builder, edge, at, y, width, height, color) {
    edgeBox(builder, edge, at, 0.04, y + height * 0.5, width, height, 0.16, '#666661');
    edgePanel(builder, edge, at, 0.123, y + 0.06, width - 0.15, height - 0.12, color);
    edgePanel(builder, edge, at, 0.127, y + 0.06, 0.055, height - 0.12, '#777c79');
  }

  function addEntrance(builder, record, frontage, edge, at, width, shop) {
    const { hash, roofY } = record;
    const x = edge.x + edge.ux * at, z = edge.z + edge.uz * at;
    const reach = Math.min(1.22, frontage.reach + 0.15);
    const pavement = terrainHeightAtRaw(x + edge.nx * reach, z + edge.nz * reach) + 0.09;
    const y = Math.max(frontage.ground + 0.12, pavement + 0.05);
    const rise = y - pavement;
    if (rise > 0.58 || y + 3.32 > roofY) return;
    const sign = SHOP_COLORS[hash % SHOP_COLORS.length];
    const span = shop ? width : Math.min(2.6, width);
    const doorW = Math.min(span - 0.4, shop ? 1.38 : 1.85);
    const steps = Math.max(1, Math.ceil(rise / 0.19));
    for (let i = 0; i < steps; i++) {
      const treadDepth = reach * (steps - i) / steps + 0.13;
      const top = pavement + (i + 1) * rise / steps;
      edgeBox(builder, edge, at, treadDepth / 2 - 0.1, top - 0.13, span, 0.26, treadDepth, '#88857c');
    }
    const doorAt = shop ? at - (span - doorW) / 2 + 0.2 : at;
    addDoor(builder, edge, doorAt, y, doorW, 2.37, '#324546');
    if (shop) {
      const windowW = span - doorW - 0.73;
      if (windowW > 0.5) {
        const windowAt = at + (span - windowW) / 2 - 0.22;
        edgeBox(builder, edge, windowAt, 0.05, y + 1.47, windowW + 0.15, 1.78, 0.16, '#666661');
        edgePanel(builder, edge, windowAt, 0.133, y + 0.65, windowW, 1.64, '#3f4e53');
        edgePanel(builder, edge, windowAt, 0.137, y + 0.65, 0.065, 1.64, '#777c79');
      }
      edgeBox(builder, edge, at, 0.07, y + 3.05, span, 0.46, 0.22, sign);
    }
    const canopy = Math.min(shop ? 1.3 : 0.82, reach + 0.2);
    edgeBox(builder, edge, at, canopy / 2 - 0.06, y + 2.59, span, 0.17, canopy + 0.13,
      shop ? sign : '#8a8982');
  }

  function addBalconies(builder, record, edge) {
    const { base, roofY, levels, floorHeight, hash } = record;
    if (levels < 3 || floorHeight < 2.5 || edge.len < 6.5) return;
    const bays = Math.min(2, Math.max(1, Math.floor(edge.len / 4.4)));
    const span = Math.min(edge.len / bays - 1.2, 3.05);
    const depth = 0.96 + (hash % 4) * 0.09;
    for (let bay = 0; bay < bays; bay++) {
      const at = edge.len * (bay + 0.5) / bays;
      const x = edge.x + edge.ux * at + edge.nx * depth;
      const z = edge.z + edge.uz * at + edge.nz * depth;
      if (footprintContains(x, z, record.ring, record.holes)) continue;
      const halfX = Math.abs(edge.ux) * (span / 2 - 0.15);
      const halfZ = Math.abs(edge.uz) * (span / 2 - 0.15);
      if (occHits(x - halfX, z - halfZ, x + halfX, z + halfZ, 0.04, record.building)) continue;
      const stride = Math.max(1, Math.ceil((levels - 1) / 4));
      const ground = terrainHeightAt(x, z);
      for (let floor = 1; floor < levels; floor += stride) {
        const y = base + floor * floorHeight;
        if (y + 2.3 > roofY) break;
        if (y < ground + 2.25) continue;
        edgeBox(builder, edge, at, depth / 2 - 0.04, y - 0.1, span, 0.2, depth + 0.12, '#aaa69d');
        addDoor(builder, edge, at, y, 1.42, 2.15, '#48585d');
        for (const side of [-1, 1]) {
          const sideAt = at + side * (span / 2 - 0.05);
          edgeBox(builder, edge, sideAt, depth / 2, y + 0.43, 0.075, 0.86, depth, '#626a69');
        }
        edgeBox(builder, edge, at, depth - 0.05, y + 0.47, span, 0.94, 0.11, '#808c8c');
      }
    }
  }

  function addBuildingDetails(builder, record, streetIndex) {
    const { building, ring, height, hash } = record;
    addRoofDetails(builder, record);
    if (height < 4) return;
    const residential = RESIDENTIAL.test(building.kind) || building.infill;
    const shop = COMMERCIAL.test(building.kind) || ((building.infill || building.kind === 'yes') && hash % 4 === 0);
    let facade = null;
    let balcony = null;
    for (let i = 1; i < ring.length; i++) {
      const [x, z] = ring[i - 1];
      const dx = ring[i][0] - x, dz = ring[i][1] - z;
      const len = Math.hypot(dx, dz);
      if (len < 3.1) continue;
      const edge = { x, z, len, ux: dx / len, uz: dz / len, nx: -dz / len, nz: dx / len };
      if (residential && len > (balcony?.len || 0)) balcony = edge;
      if (!facade || len > facade.len) {
        if (streetFrontage(streetIndex, record, edge, len / 2)) facade = edge;
      }
    }
    if (facade) {
      const bays = shop ? Math.min(4, Math.max(1, Math.round(facade.len / 5.4))) : 1;
      const width = Math.min(6.6, facade.len / bays - 0.62);
      for (let i = 0; i < bays; i++) {
        const at = facade.len * (i + 0.5) / bays;
        const frontage = streetFrontage(streetIndex, record, facade, at);
        if (frontage) addEntrance(builder, record, frontage, facade, at, width, shop);
      }
    }
    if (balcony) addBalconies(builder, record, (facade && facade.len > balcony.len * 0.72) ? facade : balcony);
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
    addCylinder(builder, x, y - 0.3, z, trunkR, trunkH + 0.3, trunkCol, 4);
    const crown = y + trunkH;
    addCylinder(builder, x, crown - 0.65, z, spread * 0.42, 1.05, leafCol, 5, spread);
    addCylinder(builder, x, crown + 0.4, z, spread, 1.3 + spread * 0.24, leafCol, 5, spread * 0.28, true);
  }

  function* addLandcoverTrees(propBuilder, key, x0, z0, x1, z1) {
    const step = 28;
    const planted = new Set();
    let work = 0;
    for (const { outer, holes, bounds } of greenByChunk.get(key) || []) {
      const endX = Math.min(bounds.x1, x1), endZ = Math.min(bounds.z1, z1);
      for (let x = Math.ceil(Math.max(bounds.x0, x0) / step) * step; x < endX; x += step) {
        for (let z = Math.ceil(Math.max(bounds.z0, z0) / step) * step; z < endZ; z += step) {
          if (++work % 64 === 0) yield;
          const hash = Math.imul(x, 73856093) ^ Math.imul(z, 19349663);
          if ((hash >>> 8) % 100 >= 32 || planted.has(hash)) continue;
          const px = x + ((hash >>> 3) % 11) - 5, pz = z + ((hash >>> 15) % 11) - 5;
          if (chunkKeyAtWorld(px, pz) !== key) continue;
          const k = cellIndexAtWorld(px, pz);
          if (map.cells[k] !== CELL_LAND || map.road[k] || occHits(px, pz, px, pz, 0.7)) continue;
          if (!footprintContains(px, pz, outer, holes)) continue;
          planted.add(hash);
          addTree(propBuilder, px, terrainHeightAt(px, pz), pz, hash);
        }
      }
    }
  }
  function getOrCreateChunk(key) {
    let chunk = chunkGroups.get(key);
    if (chunk) return chunk;
    const cx = key % CHUNK_COLS, cy = Math.floor(key / CHUNK_COLS);
    const cx0 = cx * CHUNK_CELLS, cy0 = cy * CHUNK_CELLS;
    const cx1 = Math.min(MAP_W - 1, cx0 + CHUNK_CELLS - 1);
    const cy1 = Math.min(MAP_H - 1, cy0 + CHUNK_CELLS - 1);
    const chunkGroup = new THREE.Group();
    chunkGroup.name = `Chunk#${cx},${cy}`;
    chunk = { cx, cy, cx0, cy0, cx1, cy1, group: chunkGroup, meshes: {}, ready: false, detailed: false };
    chunkGroups.set(key, chunk);
    group.add(chunkGroup);
    return chunk;
  }

  function removeChunkMesh(chunk, name) {
    const mesh = chunk.meshes[name];
    if (!mesh) return;
    chunk.group.remove(mesh);
    mesh.geometry.dispose();
    const site = sitesByChunk.get(chunkIndex(chunk.cx, chunk.cy));
    if (name === 'prop' && site) landmarks[site.id].mesh = null;
    delete chunk.meshes[name];
  }

  function installChunkMesh(chunk, name, geo) {
    if (!geo) return;
    removeChunkMesh(chunk, name);
    const mesh = new THREE.Mesh(geo, chunkMaterials[name]);
    mesh.name = `${name === 'building' ? 'Buildings' : name}#${chunk.cx},${chunk.cy}`;
    mesh.castShadow = quality !== 'low' && castsChunkShadow(name);
    mesh.receiveShadow = true;
    chunk.meshes[name] = mesh;
    chunk.group.add(mesh);
    const site = sitesByChunk.get(chunkIndex(chunk.cx, chunk.cy));
    if (name === 'prop' && site) landmarks[site.id].mesh = mesh;
    if (mesh.castShadow && nearShadow(chunk)) sun.shadow.needsUpdate = true;
  }

  function castsChunkShadow(name) {
    return name === 'building' || name === 'prop' || name === 'details';
  }

  function nearShadow(chunk) {
    const x = WORLD_MIN_X + chunk.cx0 * CELL, z = WORLD_MIN_Z + chunk.cy0 * CELL;
    return shadowFocus.x > x - 100 && shadowFocus.x < x + CHUNK_SIZE + 100
      && shadowFocus.z > z - 100 && shadowFocus.z < z + CHUNK_SIZE + 100;
  }

  function ensureTerrain(key) {
    const chunk = getOrCreateChunk(key);
    if (chunk.meshes.ground) return;
    const builder = new GeoBuilder();
    const terrain = addTerrainChunk(builder, chunk.cx0, chunk.cy0, chunk.cx1, chunk.cy1);
    while (!terrain.next().done) { /* 地形必须在镜头到达前可用。 */ }
    chunk.groundBuilder = builder;
    installChunkMesh(chunk, 'ground', builder.build());
  }

  function* buildChunk(key) {
    const chunk = getOrCreateChunk(key);
    const { cx0, cy0, cx1, cy1 } = chunk;
    const builders = {
      ground: chunk.groundBuilder || new GeoBuilder(),
      road: new GeoBuilder(), building: new GeoBuilder(), prop: new GeoBuilder(false),
    };
    chunk.groundBuilder = null;
    if (builders.ground.empty) yield* addTerrainChunk(builders.ground, cx0, cy0, cx1, cy1);
    const site = sitesByChunk.get(key);
    if (site) buildSite(site, builders);
    yield;
    let work = 0;
    const roads = roadsByChunk.get(key) || [];
    for (const { road, a, b } of roads) {
      const width = roadWidth(road);
      const profiled = isStoryBridgeRoad(road);
      const heightAt = profiled
        ? (x, z) => storyBridgeHeightAt(map, x, z, sampleTerrainHeight, road.id) ?? terrainHeightAtRaw(x, z)
        : terrainHeightAt;
      const walk = profiled ? 0 : sidewalkWidth(road, width);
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
        if (walk) addSidewalkRibbons(builders.ground, null, pa, pb, width, walk, '#7c7f82', road);
        /* 顶点色是沥青贴图的乘数：贴图本身已是中灰（≈#8f），
           再乘 #efeee9 等于把路面拉到接近纯白（线性 0.86）——阳光下就是一片白楔子。
           沥青用 0.52 的中灰压暗，桥面混凝土略亮一点。 */
        addRoadRibbon(builders.road, pa, pb, width, road.bridge ? '#c2c5cb' : '#a19e96', ROAD_LIFT, road, heightAt);
        addRoadMarkings(builders.road, pa, pb, width, road, heightAt);
        if (profiled) addStoryBridgeDetails(builders.prop, road, pa, pb, width, heightAt);
        else addRetainingWall(builders.prop, pa, pb, width, road);
        if (++work % 24 === 0) yield;
      }
    }
    // 路口：斑马线 + 停止线（画在真实岔口上，不是按固定周期撒）
    for (const j of junctionByChunk.get(key) || []) {
      addCrosswalks(builders.road, j);
      if (++work % 24 === 0) yield;
    }
    // 行道树：按坐标散开树干/冠幅，避免全城同一个绿球
    for (const t of streetTreesByChunk.get(key) || []) {
      addTree(builders.prop, t.x, terrainHeightAt(t.x, t.z), t.z, t.hash);
      if (++work % 24 === 0) yield;
    }
    // 架空线：电线杆 + 两根带垂度的导线
    for (const p of polesByChunk.get(key) || []) {
      addPole(builders.prop, p);
      if (++work % 24 === 0) yield;
    }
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
        if (++work % 12 === 0) yield;
      }
    }
    for (const record of buildingsByChunk.get(key) || []) {
      addBuildingShell(builders.building, builders.prop, record);
      if (++work % 24 === 0) yield;
    }
    yield* addLandcoverTrees(builders.prop, key, WORLD_MIN_X + cx0 * CELL, WORLD_MIN_Z + cy0 * CELL,
      WORLD_MIN_X + (cx1 + 1) * CELL, WORLD_MIN_Z + (cy1 + 1) * CELL);
    // 路灯：沿主干道每 70 m 一盏，只在当前块内
    for (const { road, a, b } of roads) {
      if (++work % 48 === 0) yield;
      if (road.tunnel || road.bridge || road.layer || !LAMP_ROADS.has(road.highway)) continue;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < 35) continue;
      const nx = -dz / len, nz = dx / len;
      for (let d = 20; d < len; d += 70) {
        const setback = roadWidth(road) / 2 + 1.2;
        const x = a[0] + dx * (d / len) + nx * setback;
        const z = a[1] + dz * (d / len) + nz * setback;
        if (occHits(x, z, x, z, 0.3)) continue;
        const y = terrainHeightAt(x, z) + WALK_LIFT_LOCAL;
        addCylinder(builders.prop, x, y, z, 0.16, 6.2, '#8d9298', 5);
        addBox(builders.prop, x - nx * 0.75, y + 6.14, z - nz * 0.75,
          1.6, 0.12, 0.12, '#8d9298', 1, nx, nz);
        addBox(builders.prop, x - nx * 1.5, y + 6.02, z - nz * 1.5, 0.64, 0.14, 0.38, '#ffdca0', 1, nx, nz);
        if (collectLampSpots && lampSpots.length < 4000) lampSpots.push({ x, z, alongX: Math.abs(dx) > Math.abs(dz) });
      }
    }
    for (const name of Object.keys(builders)) {
      const geo = yield* builders[name].buildSteps();
      if (name === 'ground') chunk.groundBuilder = null;
      builders[name] = null;
      installChunkMesh(chunk, name, geo);
      yield;
    }
    chunk.ready = true;
  }

  function* buildDetailChunk(key) {
    const chunk = getOrCreateChunk(key);
    const buildings = buildingsByChunk.get(key);
    if (!buildings?.length) { chunk.detailed = true; return; }
    const streetIndex = new Map();
    let work = 0;
    for (let cy = Math.max(0, chunk.cy - 1); cy <= Math.min(CHUNK_ROWS - 1, chunk.cy + 1); cy++) {
      for (let cx = Math.max(0, chunk.cx - 1); cx <= Math.min(CHUNK_COLS - 1, chunk.cx + 1); cx++) {
        for (const { road, a, b } of roadsByChunk.get(chunkIndex(cx, cy)) || []) {
          if (++work % 96 === 0) yield;
          if (road.bridge || road.tunnel || road.layer || (!FILL_CLASSES.has(road.highway) && road.highway !== 'service')) continue;
          const dx = b[0] - a[0], dz = b[1] - a[1];
          const len = Math.hypot(dx, dz);
          if (len < 1.2) continue;
          const width = roadWidth(road);
          const segment = { a, ux: dx / len, uz: dz / len, len, halfWidth: width / 2, walk: sidewalkWidth(road, width) };
          const r = occRange(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1]));
          for (let ix = r.ix0; ix <= r.ix1; ix++) {
            for (let iz = r.iz0; iz <= r.iz1; iz++) {
              const id = occKey(ix, iz);
              let list = streetIndex.get(id);
              if (!list) streetIndex.set(id, list = []);
              list.push(segment);
            }
          }
        }
      }
    }
    const builder = new GeoBuilder(false);
    for (const record of buildings) {
      addBuildingDetails(builder, record, streetIndex);
      if (++work % 8 === 0) yield;
    }
    installChunkMesh(chunk, 'details', yield* builder.buildSteps());
    chunk.detailed = true;
  }

  function disposeChunk(key) {
    const chunk = chunkGroups.get(key);
    for (const name of Object.keys(chunk.meshes)) removeChunkMesh(chunk, name);
    group.remove(chunk.group);
    chunkGroups.delete(key);
  }

  /* ---------------- 流式加载 ---------------- */
  const deferChunks = opts.deferChunks === true;
  const trackedPlayer = opts.playerPos || opts.player;
  const playerPos = { ...START_WORLD };
  let collectLampSpots = true;
  let lastChunk = -1;
  let disposed = false;
  let queue = [];

  function readPlayerPosition() {
    if (!Number.isFinite(trackedPlayer?.x) || !Number.isFinite(trackedPlayer?.z)) return;
    playerPos.x = trackedPlayer.x;
    playerPos.z = trackedPlayer.z;
  }

  function refreshChunks(force = false, sync = !deferChunks) {
    const { cx, cy } = chunkOfWorld(playerPos.x, playerPos.z);
    const key = chunkIndex(cx, cy);
    if (!force && key === lastChunk) return;
    lastChunk = key;
    const radius = quality === 'low' ? 2 : quality === 'medium' ? 3 : 4;
    const wanted = new Map();
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= CHUNK_COLS || y >= CHUNK_ROWS) continue;
        if (dx * dx + dy * dy > (radius + 0.5) ** 2) continue;
        const k = chunkIndex(x, y);
        const detailed = quality === 'low' ? k === key : Math.abs(dx) + Math.abs(dy) <= 1;
        const wx = WORLD_MIN_X + (x + 0.5) * CHUNK_SIZE, wz = WORLD_MIN_Z + (y + 0.5) * CHUNK_SIZE;
        const distance = k === key ? -1 : (wx - playerPos.x) ** 2 + (wz - playerPos.z) ** 2;
        wanted.set(k, { key: k, detailed, distance });
      }
    }
    for (const [k, chunk] of chunkGroups) {
      const target = wanted.get(k);
      if (!target) disposeChunk(k);
      else if (!target.detailed && chunk.detailed) {
        if (chunk.meshes.details && nearShadow(chunk)) sun.shadow.needsUpdate = true;
        removeChunkMesh(chunk, 'details');
        chunk.detailed = false;
      }
    }
    if (!sync) {
      const first = chunkOfWorld(playerPos.x - CAMERA_TERRAIN_MARGIN, playerPos.z - CAMERA_TERRAIN_MARGIN);
      const last = chunkOfWorld(playerPos.x + CAMERA_TERRAIN_MARGIN, playerPos.z + CAMERA_TERRAIN_MARGIN);
      for (let y = first.cy; y <= last.cy; y++) {
        for (let x = first.cx; x <= last.cx; x++) ensureTerrain(chunkIndex(x, y));
      }
    }
    const pending = new Map(queue.map((job) => [job.id, job]));
    queue = [];
    const ordered = [...wanted.values()].sort((a, b) => a.distance - b.distance);
    for (const target of ordered) {
      const k = target.key, chunk = chunkGroups.get(k);
      const shellId = k * 2;
      if (!chunk?.ready) queue.push(pending.get(shellId) || { id: shellId, key: k, detail: false });
      if (target.detailed && !chunk?.detailed) {
        const detailId = shellId + 1;
        queue.push(pending.get(detailId) || { id: detailId, key: k, detail: true });
      }
    }
    if (sync) while (queue.length) advanceChunkJob();
  }

  function advanceChunkJob() {
    const job = queue[0];
    job.iterator ||= job.detail ? buildDetailChunk(job.key) : buildChunk(job.key);
    if (!job.iterator.next().done) return false;
    queue.shift();
    return true;
  }

  function streamFrame() {
    if (!deferChunks || disposed) return;
    readPlayerPosition();
    refreshChunks();
    if (!queue.length) return;
    const deadline = performance.now() + STREAM_BUDGET_MS;
    // Stop after one finished job, or as soon as the time slice ends between batches.
    for (let step = 0; step < 24; step++) {
      if (advanceChunkJob() || performance.now() >= deadline) return;
    }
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
  readPlayerPosition();
  shadowFocus.set(playerPos.x, 0, playerPos.z);
  sky.position.copy(shadowFocus);
  sun.target.position.set(playerPos.x, 0, playerPos.z);
  applyDaylight(curTime);
  sun.shadow.needsUpdate = true;
  refreshChunks(true, true);
  collectLampSpots = false;

  function update(dt, timeOfDay) {
    if (disposed) return;
    blackout += (blackoutTarget - blackout) * Math.min(1, dt * 2.5);
    readPlayerPosition();
    updateShadows(playerPos.x, playerPos.z);
    if (!deferChunks || dt === 0) refreshChunks();
    sky.position.set(playerPos.x, 0, playerPos.z);
    if (Math.abs(timeOfDay - curTime) > 0.01 || blackout > 0.001) applyDaylight(timeOfDay);
  }

  function setQuality(q) {
    if (disposed || quality === q) return;
    quality = q;
    sun.castShadow = q !== 'low';
    sun.shadow.mapSize.set(q === 'high' ? 2048 : 1024, q === 'high' ? 2048 : 1024);
    // 阴影贴图是手动驱动的（autoUpdate = false）。释放后必须置 needsUpdate，
    // 否则这一帧起所有接收者都采样空贴图，整屏变成黑色硬边阴影。
    if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    sun.shadow.needsUpdate = true;
    readPlayerPosition();
    refreshChunks(true);
    for (const chunk of chunkGroups.values()) {
      for (const [name, mesh] of Object.entries(chunk.meshes)) mesh.castShadow = q !== 'low' && castsChunkShadow(name);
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
    if (disposed) return;
    disposed = true;
    queue.length = 0;
    heightCache.clear();
    for (const key of chunkGroups.keys()) disposeChunk(key);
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
    storySites,
    buildingHeights,
    randomRoadPoint,
    update,
    streamFrame,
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
      buildings: buildingHeights.length,
      get chunks() { return chunkGroups.size; },
      roads: map.roads.length,
      colliders: colliders.length,
      lamps: lampSpots.length,
    },
    streetDetail: { facade: {}, roof: 0, furniture: {} },
    traffic: { density: 0.6, spawnInterval: 2.4 },
    source: 'osm',
  };
}
