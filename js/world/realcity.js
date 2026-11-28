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
  MAP_W, MAP_H, CELL, CELL_WATER, CELL_BRIDGE,
  WORLD_MIN_X, WORLD_MIN_Z, WORLD_MAX_X, WORLD_MAX_Z,
  DISTRICTS, LANDMARKS, START_WORLD, districtOf,
} from '../mapdata.js';
import { G, terrainHeightAt } from '../state.js';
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
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  if (kind === 'asphalt') {
    ctx.fillStyle = '#2d3036';
    ctx.fillRect(0, 0, 128, 128);
    for (let i = 0; i < 1800; i++) {
      const g = 30 + Math.floor(Math.random() * 30);
      ctx.fillStyle = `rgb(${g},${g + 2},${g + 4})`;
      ctx.fillRect(Math.random() * 128, Math.random() * 128, 1, 1);
    }
  } else if (kind === 'sidewalk') {
    ctx.fillStyle = '#6d6f72';
    ctx.fillRect(0, 0, 128, 128);
    ctx.strokeStyle = 'rgba(40,42,46,0.55)';
    ctx.lineWidth = 2;
    for (let i = 0; i <= 128; i += 32) {
      ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, 128); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i); ctx.lineTo(128, i); ctx.stroke();
    }
  } else if (kind === 'ground') {
    // 只做颗粒噪声，不画格子：这张图同时铺满整片地形，网格会变成一眼可见的
    // 广场地砖（人行道另有 sidewalk 贴图与更亮的顶点色区分）。
    ctx.fillStyle = '#8c9086';
    ctx.fillRect(0, 0, 128, 128);
    for (let i = 0; i < 2600; i++) {
      const g = 110 + Math.floor(Math.random() * 50);
      ctx.fillStyle = `rgba(${g},${g + 2},${g - 8},0.5)`;
      const s = 1 + Math.random() * 3;
      ctx.fillRect(Math.random() * 128, Math.random() * 128, s, s);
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
  tex.anisotropy = 2;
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
  const texAsphalt = ownTexture(assetTexture('asphalt') || canvasTexture('asphalt'), 6);
  const texFacade = ownTexture(assetTexture('facade_concrete') || canvasTexture('facade'), 12.8);
  const texGround = ownTexture(canvasTexture('ground'), 9);

  const matGround = new THREE.MeshStandardMaterial({
    map: texGround, vertexColors: true, roughness: 0.95, metalness: 0,
  });
  const matRoad = new THREE.MeshStandardMaterial({
    map: texAsphalt, vertexColors: true, roughness: 0.82, metalness: 0.02,
    envMapIntensity: 0.4,
  });
  const matBuilding = new THREE.MeshStandardMaterial({
    map: texFacade, vertexColors: true, roughness: 0.86, metalness: 0.02,
    emissive: 0xffc48a, emissiveIntensity: 0,
  });
  const matProp = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.8, metalness: 0.05,
  });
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
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.camera.left = -80;
  sun.shadow.camera.right = 80;
  sun.shadow.camera.top = 80;
  sun.shadow.camera.bottom = -80;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 500;
  sun.shadow.bias = -0.0006;
  sun.shadow.autoUpdate = false;
  group.add(sun);
  group.add(sun.target);
  const hemi = new THREE.HemisphereLight(0x9fc4e8, 0x4a463f, 1.0);
  group.add(hemi);

  if (!scene.fog || !scene.fog.isFogExp2) scene.fog = new THREE.FogExp2(0x1b2436, 0.0018);
  const fog = scene.fog;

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

  const urbanLinear = hexToLinear('#b9bdb2');
  const greenLinear = hexToLinear('#8fa877');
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
        if (map.green[cellY * MAP_W + cellX]) color = greenLinear;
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
        const shade = clamp(0.82 + h / 1200, 0.78, 1.18);
        color = [color[0] * shade, color[1] * shade, color[2] * shade];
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
    const uW = width / 6, vL = len / 6;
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
    }
  }

  function addSidewalkRibbons(builder, curbBuilder, a, b, roadWidth, walkWidth, colorHex, road) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return;
    const nx = -dz / len, nz = dx / len;
    const inner = roadWidth / 2, outer = inner + walkWidth;
    const color = hexToLinear(colorHex);
    const curb = hexToLinear('#d9d6cd');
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
      const base = builder.count;
      const uW = walkWidth / 9, vL = len / 9;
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

  function addCenterLine(builder, a, b, road) {
    if (road.bridge || road.tunnel || !CENTER_LINE_ROADS.has(road.highway)) return;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 12) return;
    const nx = -dz / len, nz = dx / len;
    const half = 0.09;
    const color = hexToLinear('#e8d28a');
    const liftY = ROAD_LIFT + 0.035;
    const aL = terrainHeightAt(a[0] + nx * half, a[1] + nz * half) + liftY;
    const aR = terrainHeightAt(a[0] - nx * half, a[1] - nz * half) + liftY;
    const bR = terrainHeightAt(b[0] - nx * half, b[1] - nz * half) + liftY;
    const bL = terrainHeightAt(b[0] + nx * half, b[1] + nz * half) + liftY;
    const p = builder.count;
    builder.vertex(a[0] + nx * half, aL, a[1] + nz * half, 0, 1, 0, 0, 0, color);
    builder.vertex(a[0] - nx * half, aR, a[1] - nz * half, 0, 1, 0, 0, 1, color);
    builder.vertex(b[0] - nx * half, bR, b[1] - nz * half, 0, 1, 0, 1, 1, color);
    builder.vertex(b[0] + nx * half, bL, b[1] + nz * half, 0, 1, 0, 1, 0, color);
    builder.quad(p, p + 3, p + 2, p + 1);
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

  function addBuilding(buildingBuilder, propBuilder, building) {
    const cleaned = cleanRing(building.outline);
    if (!cleaned) return;
    const ring = ensureOuterRing(cleaned);
    if (!ring || ring.length < 4) return;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, z] of ring) {
      const y = terrainHeightAt(x, z);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const base = maxY;
    const footprintArea = ringArea(ring);
    const height = Math.max(Number(building.heightMeters) || 6, footprintArea > 300 ? 10 : 6);
    const tall = height > 60;
    let idHash = 2166136261;
    for (const ch of String(building.id)) idHash = Math.imul(idHash ^ ch.charCodeAt(0), 16777619) >>> 0;
    const palette = tall
      ? ['#c8dce8', '#b8ccd8', '#d0dce4']
      : ['#e0ddd6', '#d6c8b8', '#c8c8c4', '#b9c4cc', '#d8c8c0'];
    const color = hexToLinear(palette[idHash % palette.length]);
    const wallColor = color.map((c) => c * (0.86 + (Number(building.levels) % 5) * 0.03));
    const wallLow = wallColor.map((c) => c * 0.72);
    let uv = 0;
    for (let i = 1; i < ring.length; i++) {
      const [ax, az] = ring[i - 1], [bx, bz] = ring[i];
      const dx = bx - ax, dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 0.3) continue;
      const nx = -dz / len, nz = dx / len;
      // 墙脚落到这条边下面最低的地表：坡地上既不悬空，也不会像包围盒基座那样
      // 在街角铺出一整块高出人行道的灰板。
      const y0 = Math.min(base, terrainHeightAt(ax, az), terrainHeightAt(bx, bz));
      const y1 = base + height;
      const b = buildingBuilder.count;
      buildingBuilder.vertex(ax, y0, az, nx, 0, nz, uv / 12.8, 0, wallLow);
      buildingBuilder.vertex(bx, y0, bz, nx, 0, nz, (uv + len) / 12.8, 0, wallLow);
      buildingBuilder.vertex(bx, y1, bz, nx, 0, nz, (uv + len) / 12.8, height / 12.8, wallColor);
      buildingBuilder.vertex(ax, y1, az, nx, 0, nz, uv / 12.8, height / 12.8, wallColor);
      buildingBuilder.quad(b, b + 1, b + 2, b + 3);
      uv += len;
    }
    // 底层商铺带 / 屋顶女儿墙：把立面与屋顶收成有厚度的体块。
    // 勒脚：只用一条 2.2 m 的浅色石带，别做成整面深色墙裙。
    if (height > 5.5) {
      addPerimeterBand(propBuilder, ring, base + 0.04, base + Math.min(2.2, height * 0.3), 0.06, '#9a9791');
    }
    addPerimeterBand(propBuilder, ring, base + height - 0.05, base + height + 0.55, 0.12, '#a8acb2');
    // 屋顶进 prop 缓冲：不采立面窗格贴图，避免出现「棕色浮板」。
    const roofColor = hexToLinear('#8e9298');
    const contour = ring.map(([x, z]) => new THREE.Vector2(x, -z));
    let faces = [];
    try { faces = THREE.ShapeUtils.triangulateShape(contour, []); } catch { faces = []; }
    const rb = propBuilder.count;
    for (const p of contour) propBuilder.vertex(p.x, base + height, -p.y, 0, 1, 0, 0, 0, roofColor);
    const maxFace = Math.max(4, footprintArea * 1.6);
    for (const face of faces) {
      const ia = rb + face[0], ib = rb + face[1], ic = rb + face[2];
      const ax = propBuilder.pos[ia * 3], az = propBuilder.pos[ia * 3 + 2];
      const bx = propBuilder.pos[ib * 3], bz = propBuilder.pos[ib * 3 + 2];
      const cx = propBuilder.pos[ic * 3], cz = propBuilder.pos[ic * 3 + 2];
      const faceArea = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) / 2;
      if (faceArea > maxFace) continue;
      const crossY = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
      if (crossY > 0) propBuilder.triangle(ia, ic, ib);
      else propBuilder.triangle(ia, ib, ic);
    }
  }

  function addTreesAndLamps(propBuilder, cx0, cy0, cx1, cy1) {
    const x0 = WORLD_MIN_X + cx0 * CELL, x1 = WORLD_MIN_X + (cx1 + 1) * CELL;
    const z0 = WORLD_MIN_Z + cy0 * CELL, z1 = WORLD_MIN_Z + (cy1 + 1) * CELL;
    for (const feature of map.landcover) {
      if (!/park|garden|forest|grass|meadow|wood/.test(feature.kind)) continue;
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
          addCylinder(propBuilder, x, y, z, 0.28, 2.4, '#4a3a2a', 5);
          addCylinder(propBuilder, x, y + 2.2, z, 2.0, 1.0, '#365c38', 6);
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
      ground: new GeoBuilder(), road: new GeoBuilder(), building: new GeoBuilder(), prop: new GeoBuilder(),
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
        if (hasWalk) addSidewalkRibbons(builders.ground, builders.prop, pa, pb, width, 3.2, '#c3c0b6', road);
        addRoadRibbon(builders.road, pa, pb, width, road.bridge ? '#c8ccd2' : '#d2d2d2', ROAD_LIFT, road);
        addCenterLine(builders.prop, pa, pb, road);
        addRetainingWall(builders.prop, pa, pb, width, road);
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
        addCylinder(builders.prop, x, y, z, 0.18, 6.2, '#5c626b', 5);
        addBox(builders.prop, x, y + 6.2, z, 1.2, 0.25, 0.45, '#ffdca0');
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
  const DAY_KEYS = [
    { t: 0, sun: 0.06, neon: 0.55, sky: NIGHT },
    { t: 5, sun: 0.1, neon: 0.5, sky: DUSK },
    { t: 6.6, sun: 0.9, neon: 0.3, sky: DUSK },
    { t: 9, sun: 2.3, neon: 0.06, sky: DAY },
    { t: 15, sun: 2.35, neon: 0.05, sky: DAY },
    { t: 18.2, sun: 1.1, neon: 0.28, sky: DUSK },
    { t: 19.6, sun: 0.3, neon: 0.45, sky: DUSK },
    { t: 21, sun: 0.08, neon: 0.55, sky: NIGHT },
    { t: 24, sun: 0.06, neon: 0.55, sky: NIGHT },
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
    hemi.intensity = 0.65 + k.sun * 0.18;
    const day = clamp((k.sun - 1.2) / 1.1, 0, 1);
    const angle = ((time - 6) / 24) * Math.PI * 2;
    _sunDir.set(Math.cos(angle), Math.max(-0.2, Math.sin(angle)), 0.35).normalize();
    sun.position.set(shadowFocus.x + _sunDir.x * 260, _sunDir.y * 260, shadowFocus.z + _sunDir.z * 260);
    sun.intensity = k.sun * (1 - blackout * 0.9);
    sun.color.set(sky.sun);
    matBuilding.emissiveIntensity = Math.min(k.neon, 0.55) * 0.55 * (1 - blackout);
    matWater.emissiveIntensity = 0.05 + k.neon * 0.06;
    matRoad.roughness = lerp(0.82, 0.42, wetState);
    matRoad.envMapIntensity = lerp(0.4, 1.0, wetState);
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
