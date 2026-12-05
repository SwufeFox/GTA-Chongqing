/* ============================================================
   realcity.js — 真实重庆矢量城市
   ------------------------------------------------------------
   · 地形：SRTM 30 m 高程，900 m 分块，近江岸用 OSM 轮廓细化至 5 m
   · 道路：OSM 中心线挤出，真实宽度 / 桥面 / 隧道
   · 建筑：OSM 足迹挤出，高度读标签，缺失时确定性回退
   · 水系：OSM 多边形三角化，单独一张合并网格
   · 街区细节：近景立面和树冠按距离细化，路灯、桥栏和挡墙并入分块网格
   只有玩家附近的块会生成网格；远处块按需建造、离开后释放。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import {
  MAP_W, MAP_H, CELL, CELL_WATER, CELL_LAND, WORLD_MIN_X, WORLD_MIN_Z, WORLD_W, WORLD_H, WALL_STEP,
  DISTRICTS, LANDMARKS, START_WORLD, districtOf,
} from '../mapdata.js';
import { TERRAIN_SUBDIV, bridgeDeckHeightAt, hillsideStairsFor, riverEmbankmentsFor, riverShoreFor, surfaceHeightAt as sampleSurfaceHeight, terrainHeightAt as sampleTerrainHeight } from './terrain.js';
import { LAND_COVER, landCoverForKind } from './land-cover.js';
import { BANK_SUBDIV, BANK_STEP, RIVER_DISTANCE_SPAN, WATER_SURFACE_LIFT } from './shoreline.js';
import { DAY, DUSK, NIGHT, BLOOM, EXPOSURE } from '../art/palette.js';
import { createRiverMaterial } from '../art/river-material.js';
import { addRoadPaint } from '../art/road-markings.js';
import { createTerrainMaterial } from '../art/terrain-material.js';
import { createBuildingMaterial, FACADE, facadeOpening } from '../art/building-material.js';
import { addBuildingRoof, addRoofFascia, roofPitch } from './building-roof.js';
import { createCityVegetation } from './city-vegetation.js';
import { buildIndexBounds, createChunkCuller } from '../render/chunk-culling.js';
import { createRailNetwork, sampleTrack } from './rail-network.js';
import { pickArchetype, buildArchetypeShell } from '../art/chongqing-architecture.js';
import { CHONGQING_BUILDINGS, addChongqingLandmark } from './chongqing-landmarks.js';
import { ASPHALT_LIFT, WALK_LIFT } from './streets.js';
import {
  ROAD_TYPE_BY_ID, classifyRoad, cornerRadius,
  emitAwning, emitBusStop, emitCurb, emitGreenStrip, emitGuardRail, emitHandrail,
  emitJunctionFace, emitLightMast, emitMedian, emitPathEdge, emitPortalFrame,
  emitRetainingWall, emitSteps, findJunctions, markingStyle,
  medianPlan, roadContext, roadWidthFor, roundCenterline, surfaceTone,
} from './road-craft.js';
import { texture } from '../assets.js';
import { authoredSites, storySites, storyStairs, storyTreadHeight } from './storysites.js';
import { isStoryBridgeRoad, storyBridgeHeightAt } from './storybridge.js';
import { createTerrainCraft } from './terrain-craft.js';

const CHUNK_CELLS = 30;
const CHUNK_SIZE = CHUNK_CELLS * CELL;
const CHUNK_COLS = Math.ceil(MAP_W / CHUNK_CELLS);
const CHUNK_ROWS = Math.ceil(MAP_H / CHUNK_CELLS);
const H_SNAP = 1 / 3;
const ROAD_LIFT = ASPHALT_LIFT;
const WALK_LIFT_LOCAL = WALK_LIFT;
const SIDEWALK_WIDTH = 3.2;
const STREAM_BUDGET_MS = 3;
const STREAM_MIN_MS = 2;
const TERRAIN_LOOKAHEAD = 90;
const ATTRIBUTE_BATCH = 12_288;
const TERRAIN_STEP = CELL / TERRAIN_SUBDIV;
const DISTANT_TERRAIN_STEP = CELL * 5;
const DISTANT_CHUNK_RADIUS = 8; // Beyond the 6 km camera far plane plus a chunk margin.
const DETAIL_SECTOR_SIZE = CHUNK_SIZE / 6;
const DETAIL_SECTOR_COLS = Math.ceil(WORLD_W / DETAIL_SECTOR_SIZE);
const DETAIL_VIEW_DISTANCE = 330;

/** 会铺人行道的车行道等级 */
const MOTOR_WITH_WALK = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street',
]);
/** 画黄色中线的道路等级（主干及以上） */
/** 铺装类道路类型：路面进 ground builder（与地形同一材质），不画标线 */
const TRAIL_TYPES = new Set(['urban_sidewalk', 'hill_path', 'riverside_path', 'cycleway', 'stepped_street']);
const FRONTAGE_ROADS = new Set([
  'primary', 'primary_link', 'secondary', 'secondary_link', 'tertiary', 'tertiary_link',
  'residential', 'living_street', 'unclassified', 'service',
]);
const RESIDENTIAL = /^(residential|apartments|house|detached|dormitory|terrace|hotel)$/;
const COMMERCIAL = /^(commercial|retail|shop|supermarket|marketplace)$/;
const WALL_PALETTE = ['#eee8dd', '#ded9d0', '#d6e1df', '#e2ddcf', '#e9e1d6', '#efefed'];
const SHOP_COLORS = ['#695144', '#42645a', '#6e5e3d', '#475971', '#654f5b'];
const BAY_WIDTH = [2.7, 2.65, 2.9, 3.4, 2.65, 3.75];
const UNTAGGED_FACADES = [FACADE.plaster, FACADE.apartment, FACADE.brick, FACADE.plaster];
const LIZIBA_BUILDING = 'way/481835399';
const HONGYA_DONG = 'way/939578294';
const GLASS_TINTS = ['#a2b8c4', '#a7b8c1', '#b7c8ce', '#acbac0', '#a6bbbd', '#b1c5d4'];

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
function growAttribute(buffer, length) {
  const grown = new buffer.constructor(length);
  grown.set(buffer);
  return grown;
}

class GeoBuilder {
  constructor(textured = true, surface = null, precisePositions = false) {
    // Roof winding and distant terrain seams read source positions before upload.
    this.pos = precisePositions ? new Float64Array(0) : new Float32Array(0);
    this.nor = new Int16Array(0);
    this.uv = textured ? new Float32Array(0) : null;
    this.surface = surface === 'ground' ? new Uint8Array(0) : null;
    this.paint = surface === 'road' ? new Uint16Array(0) : null;
    this.facade = surface === 'building' ? new Uint8Array(0) : null;
    // 铺装分组的边界：建成区的面排在前面，用另一套铺装贴图。
    // -1 = 不分组（远景地形只有一种材质）。
    this.pavedEnd = -1;
    this.col = new Uint16Array(0);
    this.idx = new Uint16Array(0);
    this.indexCount = 0;
    this.count = 0;
  }

  reserveVertices(capacity) {
    if (this.pos.length >= capacity * 3) return;
    if (capacity > 65_535 && this.idx instanceof Uint16Array) this.idx = new Uint32Array(this.idx);
    this.pos = growAttribute(this.pos, capacity * 3);
    this.nor = growAttribute(this.nor, capacity * 3);
    this.col = growAttribute(this.col, capacity * 3);
    if (this.uv) this.uv = growAttribute(this.uv, capacity * 2);
    if (this.surface) this.surface = growAttribute(this.surface, capacity * 4);
    if (this.paint) this.paint = growAttribute(this.paint, capacity * 3);
    if (this.facade) this.facade = growAttribute(this.facade, capacity);
  }

  reserveIndices(capacity) {
    if (this.idx.length < capacity) this.idx = growAttribute(this.idx, capacity);
  }

  vertex(x, y, z, nx, ny, nz, u, v, color, plant, rock, silt) {
    const i = this.count * 3;
    if (i === this.pos.length) this.reserveVertices(Math.max(256, Math.ceil(this.count * 1.5)));
    this.pos[i] = x;
    this.pos[i + 1] = y;
    this.pos[i + 2] = z;
    // Unit normals and linear palette colors fit in normalized 16-bit attributes.
    this.nor[i] = nx * 32767;
    this.nor[i + 1] = ny * 32767;
    this.nor[i + 2] = nz * 32767;
    this.col[i] = color[0] * 65535;
    this.col[i + 1] = color[1] * 65535;
    this.col[i + 2] = color[2] * 65535;
    if (this.uv) {
      const j = this.count * 2;
      this.uv[j] = u;
      this.uv[j + 1] = v;
    }
    if (this.surface) {
      const j = this.count * 4;
      this.surface[j] = plant === undefined ? 0 : 255;
      this.surface[j + 1] = plant ?? 0;
      this.surface[j + 2] = rock ?? 0;
      this.surface[j + 3] = silt ?? 0;
    }
    return this.count++;
  }
  triangle(a, b, c) {
    const i = this.indexCount;
    if (i + 3 > this.idx.length) this.reserveIndices(Math.max(384, Math.ceil((i + 3) * 1.5)));
    this.idx[i] = a;
    this.idx[i + 1] = b;
    this.idx[i + 2] = c;
    this.indexCount += 3;
  }
  quad(a, b, c, d) {
    const i = this.indexCount;
    if (i + 6 > this.idx.length) this.reserveIndices(Math.max(384, Math.ceil((i + 6) * 1.5)));
    this.idx[i] = a;
    this.idx[i + 1] = b;
    this.idx[i + 2] = c;
    this.idx[i + 3] = a;
    this.idx[i + 4] = c;
    this.idx[i + 5] = d;
    this.indexCount += 6;
  }
  styleFaces(first, style) { this.facade.fill(style, first, this.count); }
  get empty() { return this.indexCount === 0; }
  build() {
    const steps = this.buildSteps();
    let result = steps.next();
    while (!result.done) result = steps.next();
    return result.value;
  }

  *buildSteps() {
    if (this.empty) return null;
    const geo = new THREE.BufferGeometry();
    const precise = this.pos instanceof Float64Array;
    const positions = precise ? new Float32Array(this.count * 3) : this.pos.subarray(0, this.count * 3);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let first = 0; first < positions.length; first += ATTRIBUTE_BATCH) {
      const last = Math.min(first + ATTRIBUTE_BATCH, positions.length);
      if (precise) positions.set(this.pos.subarray(first, last), first);
      for (let i = first; i < last; i += 3) {
        const x = positions[i], y = positions[i + 1], z = positions[i + 2];
        minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); maxZ = Math.max(maxZ, z);
      }
      if (last < positions.length) yield;
    }
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(this.nor.subarray(0, this.count * 3), 3, true));
    if (this.uv) geo.setAttribute('uv', new THREE.BufferAttribute(this.uv.subarray(0, this.count * 2), 2));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col.subarray(0, this.count * 3), 3, true));
    if (this.surface) {
      geo.setAttribute('terrainSurface', new THREE.BufferAttribute(this.surface.subarray(0, this.count * 4), 4, true));
    }
    if (this.paint) geo.setAttribute('roadMarking', new THREE.BufferAttribute(this.paint.subarray(0, this.count * 3), 3));
    if (this.facade) geo.setAttribute('facadeStyle', new THREE.BufferAttribute(this.facade.subarray(0, this.count), 1));
    geo.setIndex(new THREE.BufferAttribute(this.idx.subarray(0, this.indexCount), 1));
    if (this.pavedEnd >= 0) {
      // 两套贴图：建成区铺装 + 原生地形。不新增网格，只多一个分组。
      geo.addGroup(0, this.pavedEnd, 0);
      geo.addGroup(this.pavedEnd, this.indexCount - this.pavedEnd, 1);
    }
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(minX, minY, minZ), new THREE.Vector3(maxX, maxY, maxZ));
    geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
    return geo;
  }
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

const CYLINDER_DIRECTIONS = new Map();

function addCylinder(builder, x, y, z, r, h, hex, sides = 6, topRadius = r, cap = false) {
  const color = hexToLinear(hex);
  let directions = CYLINDER_DIRECTIONS.get(sides);
  if (!directions) {
    directions = Array.from({ length: sides }, (_, i) => {
      const edge = i * Math.PI * 2 / sides, middle = (i + 0.5) * Math.PI * 2 / sides;
      return [Math.cos(edge), Math.sin(edge), Math.cos(middle), Math.sin(middle)];
    });
    CYLINDER_DIRECTIONS.set(sides, directions);
  }
  const top = cap ? builder.vertex(x, y + h, z, 0, 1, 0, 0, 0, color) : -1;
  const rim = builder.count;
  if (cap) {
    for (const [c, s] of directions) builder.vertex(x + c * topRadius, y + h, z + s * topRadius, 0, 1, 0, 0, 0, color);
  }
  const slope = (r - topRadius) / h;
  const n = 1 / Math.hypot(1, slope), ny = slope * n;
  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    const [c0, s0, centerX, centerZ] = directions[i];
    const [c1, s1] = directions[next];
    const nx = centerX * n, nz = centerZ * n;
    const b = builder.count;
    builder.vertex(x + c0 * r, y, z + s0 * r, nx, ny, nz, 0, 0, color);
    builder.vertex(x + c1 * r, y, z + s1 * r, nx, ny, nz, 1, 0, color);
    builder.vertex(x + c1 * topRadius, y + h, z + s1 * topRadius, nx, ny, nz, 1, 1, color);
    builder.vertex(x + c0 * topRadius, y + h, z + s0 * topRadius, nx, ny, nz, 0, 1, color);
    builder.quad(b, b + 3, b + 2, b + 1);
    if (cap) builder.triangle(top, rim + next, rim + i);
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
  const bridgeHeightAt = (x, z) => bridgeDeckHeightAt(map, x, z) ?? terrainHeightAtRaw(x, z);
  const shore = riverShoreFor(map);
  const embankments = riverEmbankmentsFor(map);
  // 地形立体表达：挡墙 / 台地 / 梯坎 / 岸壁 / 岩层分色。
  const craft = createTerrainCraft(map, { shore });
  const hillsideStairs = hillsideStairsFor(map);
  const lizibaOutline = map.buildings.find((building) => building.id === LIZIBA_BUILDING)?.outline;
  const railNetwork = createRailNetwork(map.transit || [], terrainHeightAtRaw, lizibaOutline);

  /* 轨道线段的空间索引。网格边长 120 m：轨道采样间距 15 m，
     所以每格最多几十段，邻格 5×5 的查询足够覆盖任何最近距离。
     索引在第一次查询时才建 —— buildRealCity 早于它的定义位置，
     用 const 提前初始化会撞上 TDZ。 */
  const RAIL_GRID = 120;
  let railGrid = null;
  const railKey = (gx, gz) => gx * 100000 + gz;

  function buildRailGrid() {
    const grid = new Map();
    for (const { tracks } of railNetwork) {
      for (const { points } of tracks) {
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1], b = points[i];
          const dx = b.x - a.x, dz = b.z - a.z;
          const len2 = dx * dx + dz * dz;
          if (len2 < 1e-6) continue;
          const seg = { ax: a.x, az: a.z, dx, dz, len2 };
          const gx0 = Math.floor((Math.min(a.x, b.x) - 60) / RAIL_GRID);
          const gx1 = Math.floor((Math.max(a.x, b.x) + 60) / RAIL_GRID);
          const gz0 = Math.floor((Math.min(a.z, b.z) - 60) / RAIL_GRID);
          const gz1 = Math.floor((Math.max(a.z, b.z) + 60) / RAIL_GRID);
          for (let gz = gz0; gz <= gz1; gz++) {
            for (let gx = gx0; gx <= gx1; gx++) {
              const k = railKey(gx, gz);
              let list = grid.get(k);
              if (!list) grid.set(k, list = []);
              list.push(seg);
            }
          }
        }
      }
    }
    railGrid = grid;
  }

  /** 查询点附近的轨道线段。
   *
   * 线段被注册进它覆盖的格子，每格边长 120 m。判据用的最大阈值是 120 m
   * （见 js/art/chongqing-architecture.js 的 rail_worker_slab 判据），
   * 取 5×5 格能覆盖到 300 m 半径，远超阈值，因此与逐段线性扫结果等价。 */
  function railSegmentsNear(x, z) {
    if (!railGrid) buildRailGrid();
    const gx = Math.floor(x / RAIL_GRID), gz = Math.floor(z / RAIL_GRID);
    let found = null;
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        const list = railGrid.get(railKey(gx + dx, gz + dz));
        if (!list) continue;
        if (!found) found = [];
        for (const seg of list) found.push(seg);
      }
    }
    return found || [];
  }

  const shoreCellsByChunk = new Map();
  const fineShoreCounts = new Uint16Array(CHUNK_COLS * CHUNK_ROWS);
  for (const [cell, heights] of shore?.heightTiles ?? []) {
    const key = chunkIndex(Math.floor((cell % MAP_W) / CHUNK_CELLS), Math.floor(cell / MAP_W / CHUNK_CELLS));
    if (heights.length === (BANK_SUBDIV + 1) ** 2) fineShoreCounts[key]++;
    let cells = shoreCellsByChunk.get(key);
    if (!cells) shoreCellsByChunk.set(key, cells = []);
    cells.push(cell);
  }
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
  group.matrixAutoUpdate = false;
  scene.add(group);

  const ownedTextures = [];
  const ownedMaterials = [];
  const chunkGroups = new Map();
  const cullChunkMesh = createChunkCuller();
  const colliders = [];
  const buildingHeights = [];
  const landmarks = {};
  const sitesByChunk = new Map();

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
  const texGround = ownTexture(canvasTexture('ground'), 9);
  // 建成区的地面铺水泥板：同一张地面贴图铺满全城，正是「整片黄绿色」的来源。
  // 这里给建成区单独一套人行道铺装贴图，靠几何分组切换，不新增网格。
  const texPaving = ownTexture(assetTexture('sidewalk') || canvasTexture('ground'), 9);
  if (texPaving) texPaving.repeat.set(3, 3);

  const matGround = createTerrainMaterial(texGround);
  const matPaving = createTerrainMaterial(texPaving);
  const matRoad = new THREE.MeshStandardMaterial({
    map: texAsphalt, vertexColors: true, roughness: 0.85, metalness: 0.14,
    envMapIntensity: 0.4,
    polygonOffset: true, polygonOffsetFactor: -1.5, polygonOffsetUnits: -1.5,
  });
  addRoadPaint(matRoad);
  const facadeMaterial = createBuildingMaterial();
  const matBuilding = facadeMaterial.material;
  const vegetation = createCityVegetation(assetTexture('tree_canopy'));
  group.add(vegetation.group);
  const matProp = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.8, metalness: 0.05,
  });
  // 沥青标线由路面材质绘制，斑马线与停车线合并进同一个网格。
  ownedMaterials.push(matGround, matPaving, matRoad, matBuilding, facadeMaterial.lowMaterial, matProp);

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
  sun.shadow.mapSize.setScalar(quality === 'high' ? 2048 : 1024);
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

  const cellIndexAtWorld = (x, z) => {
    const cx = clamp(Math.floor((x - WORLD_MIN_X) / CELL), 0, MAP_W - 1);
    const cy = clamp(Math.floor((z - WORLD_MIN_Z) / CELL), 0, MAP_H - 1);
    return cy * MAP_W + cx;
  };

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
  const buildRejects = { clean: 0, ring: 0, ok: 0 };

  /* ---------------- 索引：建筑 / 道路 / 绿地 ---------------- */
  const buildingsByChunk = new Map();
  for (const building of map.buildings) {
    const polygons = building.polygons || [{ outer: building.outline, holes: building.holes || [] }];
    for (const polygon of polygons) {
      const record = prepareBuilding(building, polygon);
      if (!record) continue;
      const { x, z, height, wallBottom, roofY, rings, bounds, concave, overhead } = record;
      const key = chunkKeyAtWorld(x, z);
      let list = buildingsByChunk.get(key);
      if (!list) buildingsByChunk.set(key, list = []);
      list.push(record);
      buildingHeights.push({ x, z, h: height });
      if (overhead) continue;
      occAdd({ ...bounds, owner: building });
      if (concave || rings.length > 1 || overlapsSite(bounds.x0, bounds.z0, bounds.x1, bounds.z1)) {
        addFootprintColliders(rings, wallBottom, roofY);
      } else {
        addBuildingCollider(bounds.x0, bounds.z0, bounds.x1, bounds.z1, wallBottom, roofY);
      }
    }
  }
  for (const buildings of buildingsByChunk.values()) buildings.sort((a, b) => a.sector - b.sector);

  /* ---------------- 高架轻轨走廊 ----------------
     轻轨高架从路面上方穿过时，路面是「低净空」的路：灯要矮、不能有候车亭。
     把高架轻轨的点打进粗网格，路网索引时就能判断一条路是否从下面穿过。 */
  const railCorridorGrid = new Map();
  const RAIL_CELL = 40;
  {
    for (const line of railNetwork) {
      for (const track of line.tracks || []) {
        for (const p of track.points || []) {
          const rise = (p.y ?? 0) - (p.ground ?? 0);
          if (p.mode !== 'bridge' && !(rise > 4)) continue;
          const cx = Math.floor(p.x / RAIL_CELL), cz = Math.floor(p.z / RAIL_CELL);
          const key = cx * 100003 + cz;
          let list = railCorridorGrid.get(key);
          if (!list) railCorridorGrid.set(key, list = []);
          list.push(p);
        }
      }
    }
  }
  function nearElevatedRail(x, z) {
    const cx = Math.floor(x / RAIL_CELL), cz = Math.floor(z / RAIL_CELL);
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const list = railCorridorGrid.get((cx + i) * 100003 + (cz + j));
        if (!list) continue;
        for (const p of list) {
          if (Math.abs(p.x - x) < 26 && Math.abs(p.z - z) < 26) return true;
        }
      }
    }
    return false;
  }

  /* ---------------- 道路语境 ----------------
     道路类型不只看 highway 标签：坡度、离江距离、是否在城区、
     是否从高架轻轨下穿过，决定了这条路的类型。 */
  const urbanAt = (x, z) => {
    const k = cellIndexAtWorld(x, z);
    return k >= 0 && map.dist[k] >= 0;
  };
  const riverAt = (x, z) => shore?.distance(x, z) ?? RIVER_DISTANCE_SPAN;
  const roadSample = { heightAt: terrainHeightAtRaw, riverAt, urbanAt, nearRail: nearElevatedRail };

  /* ---------------- 道路类型 ----------------
     类型判定要地形语境（坡度、离江、是否城区、是否从高架轻轨下穿过），
     先整批算一遍：路口索引与渲染都要用到。 */
  const roadTypes = new Map();
  for (const road of map.roads) {
    if (road.highway === 'construction' || road.highway === 'proposed'
      || road.highway === 'platform' || road.highway === 'corridor'
      || road.highway === 'elevator' || road.highway === 'ladder') continue;
    roadTypes.set(road.id, classifyRoad(road, roadContext(road, roadSample)));
  }

  /* ---------------- 路口索引 ----------------
     OSM 把路口拆成多条 way，各自挤出自己的条带，在路口中心留下一堆压盖与空洞。
     findJunctions 找出共享节点构成的岔口，算出路口连接面，
     并给出每条进口道应当被裁到的端点（裁完之后条带不再压盖路口中心）。 */
  const junctionByChunk = new Map();
  const junctionClips = new Map();     // road.id → [{ index, x, z }]
  for (const j of findJunctions(map.roads)) {
    const key = chunkKeyAtWorld(j.x, j.z);
    let list = junctionByChunk.get(key);
    if (!list) junctionByChunk.set(key, list = []);
    // 路口面的材质取最宽那条进口道的路面色
    let tone = surfaceTone(j.legs[0]?.road);
    let widest = 0;
    for (const leg of j.legs) {
      if (leg.width <= widest) continue;
      widest = leg.width;
      const recipe = ROAD_TYPE_BY_ID.get(roadTypes.get(leg.road.id));
      if (recipe?.tone) tone = recipe.tone;
    }
    list.push({ x: j.x, z: j.z, legs: j.legs, face: j.face, tone });
    for (const clip of j.clips) {
      let clips = junctionClips.get(clip.roadId);
      if (!clips) junctionClips.set(clip.roadId, clips = []);
      clips.push({ index: clip.index, x: clip.x, z: clip.z });
    }
  }

  /* ---------------- 道路索引 ----------------
     渲染几何用「圆角后的中心线」：OSM 原始折线在拐点处直接折断，
     路面在拐角内侧留缺口、外侧出尖刺。按等级倒圆角后才像真实街道。 */
  const roadsByChunk = new Map();
  function indexRoad(road, a, b, along, embankment, stair, type) {
    const key = chunkKeyAtWorld((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5);
    let list = roadsByChunk.get(key);
    if (!list) roadsByChunk.set(key, list = []);
    list.push({ road, a, b, along, embankment, stair, type });
  }

  /** 把原始折线切成渲染段：连续段倒圆角，踏步段保持原样，剧情桥再细分 */
  function renderSegments(pts, flights, radius, pieceSize) {
    const out = [];
    const flightAt = new Map();
    if (flights) flights.forEach((f, i) => { if (f) flightAt.set(i, f); });
    let i = 0;
    while (i < pts.length - 1) {
      if (flightAt.has(i)) {
        out.push({ a: pts[i], b: pts[i + 1], flight: flightAt.get(i) });
        i++;
        continue;
      }
      let j = i;
      while (j < pts.length - 1 && !flightAt.has(j)) j++;
      const run = pts.slice(i, j + 1);
      const rounded = roundCenterline(run, radius);
      for (let k = 1; k < rounded.points.length; k++) {
        const a = rounded.points[k - 1], b = rounded.points[k];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.05) continue;
        if (pieceSize && len > pieceSize) {
          const count = Math.ceil(len / pieceSize);
          for (let m = 1; m <= count; m++) {
            const t0 = (m - 1) / count, t1 = m / count;
            out.push({
              a: [lerp(a[0], b[0], t0), lerp(a[1], b[1], t0)],
              b: [lerp(a[0], b[0], t1), lerp(a[1], b[1], t1)],
            });
          }
        } else {
          out.push({ a, b });
        }
      }
      i = j;
    }
    return out;
  }

  for (const road of map.roads) {
    if (road.highway === 'construction' || road.highway === 'proposed'
      || road.highway === 'platform' || road.highway === 'corridor'
      || road.highway === 'elevator' || road.highway === 'ladder') continue;
    const type = roadTypes.get(road.id);
    const deck = embankments?.byRoad.get(road.id);
    if (deck) {
      for (const piece of deck) {
        indexRoad(road, piece.a.p, piece.b.p, piece.along, piece.raised ? piece : undefined, undefined, type);
        for (const rail of piece.rails || []) {
          const { x0, z0, x1, z1, length } = rail;
          const count = Math.ceil(length / 0.7);
          const hw = Math.abs(x1 - x0) / (2 * count) + 0.12;
          const hd = Math.abs(z1 - z0) / (2 * count) + 0.12;
          for (let i = 0; i < count; i++) {
            const t = (i + 0.5) / count;
            const y = lerp(piece.a.y, piece.b.y, t) + ROAD_LIFT;
            colliders.push({ x: lerp(x0, x1, t), z: lerp(z0, z1, t), hw, hd, baseY: y - 0.16, h: y + 0.89, rail: true });
          }
        }
      }
      continue;
    }
    const pts = road.centerline;
    const pieceSize = isStoryBridgeRoad(road) ? (road.bridge ? 18 : 4) : 0;
    const flights = hillsideStairs?.flights.get(road.id);
    const segments = renderSegments(pts, flights, cornerRadius(road.highway), pieceSize);
    // 路口裁切：进口道端点外推到路口边界，条带不再压盖路口中心
    const clips = junctionClips.get(road.id);
    if (clips && segments.length) {
      for (const clip of clips) {
        if (clip.index === 0) {
          if (segments[0].flight) continue;
          segments[0].a = [clip.x, clip.z];
        } else {
          const last = segments[segments.length - 1];
          if (last.flight) continue;
          last.b = [clip.x, clip.z];
        }
      }
    }
    let along = 0;
    for (const seg of segments) {
      if (seg.flight) {
        indexRoad(road, seg.a, seg.b, along, undefined, seg.flight, type);
        along += seg.flight.length;
        continue;
      }
      indexRoad(road, seg.a, seg.b, along, undefined, undefined, type);
      along += Math.hypot(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]);
    }
  }

  /* ---------------- 架空线 ----------------
     重庆老城的电线是街景的一部分：一根水泥杆 + 两根导线，
     沿路每 26 m 一档。按 way 连续布点，避免每个 24 m 子段各自生成
     一组杆子、在中缝处断线。 */
  const polesByChunk = new Map();
  {
    for (const road of map.roads) {
      if (road.tunnel || road.bridge) continue;
      // 电线杆只出现在次要道及以下：由道路类型决定，不看 highway 标签
      const recipe = ROAD_TYPE_BY_ID.get(roadTypes.get(road.id));
      if (!recipe?.pole) continue;
      const width = roadWidthFor(road);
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
    // 有行道树的道路类型：城市街道类才有，梯坎街、后巷、货运道没有
    const TREE_TYPES = new Set(['arterial', 'mountain_arterial', 'plain_residential',
      'market_street', 'old_town_ramp', 'light_rail_corridor', 'urban_sidewalk']);
    for (const road of map.roads) {
      if (road.tunnel || road.bridge || road.layer || road.highway === 'steps') continue;
      if (!TREE_TYPES.has(roadTypes.get(road.id))) continue;
      const width = roadWidthFor(road);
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

  /* ---------------- 候车亭 ----------------
     主干道上每隔一段就有一座候车亭：只有「有名字」的路才算公交线路，
     没名字的支路不摆亭子。位置在路缘外侧的人行道边。 */
  const busStopsByChunk = new Map();
  {
    const SPACING = 320;
    for (const road of map.roads) {
      if (road.tunnel || road.bridge) continue;
      const recipe = ROAD_TYPE_BY_ID.get(roadTypes.get(road.id));
      if (!recipe?.busStop) continue;
      if (!road.name) continue;
      const pts = road.centerline;
      if (!pts || pts.length < 2) continue;
      const width = roadWidthFor(road);
      let idHash = 2166136261;
      for (const ch of String(road.id)) idHash = Math.imul(idHash ^ ch.charCodeAt(0), 16777619) >>> 0;
      const side = (idHash & 1) ? 1 : -1;
      let along = 0;
      let next = 60 + (idHash % 40);
      for (let i = 1; i < pts.length; i++) {
        const ax = pts[i - 1][0], az = pts[i - 1][1];
        const bx = pts[i][0], bz = pts[i][1];
        const segLen = Math.hypot(bx - ax, bz - az);
        if (segLen < 0.5) continue;
        const ux = (bx - ax) / segLen, uz = (bz - az) / segLen;
        while (next <= along + segLen) {
          const t = (next - along) / segLen;
          const off = width / 2 + 1.1;
          const px = ax + (bx - ax) * t - uz * off * side;
          const pz = az + (bz - az) * t + ux * off * side;
          if (!occHits(px, pz, px, pz, 0.6)) {
            const key = chunkKeyAtWorld(px, pz);
            let list = busStopsByChunk.get(key);
            if (!list) busStopsByChunk.set(key, list = []);
            list.push({ px, pz, ux, uz, side });
          }
          next += SPACING;
        }
        along += segLen;
      }
    }
  }

  const railByChunk = new Map();
  function indexRail(a, b, line, grade) {
    const key = chunkKeyAtWorld((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5);
    let list = railByChunk.get(key);
    if (!list) railByChunk.set(key, list = []);
    list.push({ a, b, line, grade });
  }
  const servicedLines = new Set();
  for (const { name, kind, tracks } of railNetwork) {
    servicedLines.add(name);
    for (const { points } of tracks) {
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        if (a.mode === 'tunnel') continue;
        const passage = a.mode === 'passage';
        const bridge = passage || a.mode === 'bridge' || Math.max(a.y - a.ground, b.y - b.ground) > 2.5;
        indexRail([a.x, a.z], [b.x, b.z], { kind, bridge, passage, layer: a.layer }, { a, b });
      }
    }
  }
  for (const line of map.railways || []) {
    if (line.tunnel || line.layer < 0 || servicedLines.has(line.name)) continue;
    const pts = line.centerline;
    if (!pts || pts.length < 2) continue;
    for (let i = 1; i < pts.length; i++) {
      indexRail(pts[i - 1], pts[i], line);
    }
  }

  // Put canopy in mapped woodland and parks. Open grass, fields and sports grounds stay open.
  const greenByChunk = new Map();
  for (const feature of map.landcover) {
    const forest = landCoverForKind(feature.kind) === LAND_COVER.forest;
    if (!forest && !/^leisure:(park|garden|nature_reserve)$/.test(feature.kind)) continue;
    for (const { outer, holes } of feature.polygons || [{ outer: feature.outline, holes: [] }]) {
      const bounds = boxOfRing(outer);
      const first = chunkOfWorld(bounds.x0, bounds.z0);
      const last = chunkOfWorld(bounds.x1, bounds.z1);
      const polygon = { outer, holes, bounds, forest };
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
  const waterColor = hexToLinear('#68705e');
  for (const feature of map.water) {
    if (feature.centerline) {
      const line = feature.centerline;
      for (let i = 1; i < line.length; i++) {
        const a = line[i - 1], b = line[i];
        const parts = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 8);
        let start = a;
        for (let part = 1; part <= parts; part++) {
          const end = part === parts ? b : [lerp(a[0], b[0], part / parts), lerp(a[1], b[1], part / parts)];
          addRoadRibbon(waterBuilder, start, end, feature.widthMeters, '#68705e', 0.07, feature, terrainHeightAtRaw);
          start = end;
        }
      }
      continue;
    }
    for (const { outer, holes, levelMeters } of feature.polygons) {
      const toContour = (ring) => ring.slice(0, -1).map(([x, z]) => new THREE.Vector2(x, -z));
      const contour = toContour(outer), islands = holes.map(toContour);
      const faces = THREE.ShapeUtils.triangulateShape(contour, islands);
      const base = waterBuilder.count;
      for (const ring of [contour, ...islands]) {
        for (const p of ring) waterBuilder.vertex(p.x, levelMeters + WATER_SURFACE_LIFT, -p.y, 0, 1, 0, 0, 0, waterColor);
      }
      for (const [a, b, c] of faces) waterBuilder.triangle(base + a, base + b, base + c);
    }
  }
  const waterGeo = waterBuilder.build();
  let river;
  if (waterGeo) {
    const distance = shore?.distanceRaster() ?? { data: new Uint8Array([255]), width: 1, height: 1 };
    const distanceMap = new THREE.DataTexture(distance.data, distance.width, distance.height, THREE.RedFormat);
    distanceMap.minFilter = distanceMap.magFilter = THREE.LinearFilter;
    distanceMap.needsUpdate = true;
    ownedTextures.push(distanceMap);
    river = createRiverMaterial({ distanceMap, worldMinX: WORLD_MIN_X, worldMinZ: WORLD_MIN_Z, worldWidth: WORLD_W, worldDepth: WORLD_H });
    ownedMaterials.push(river.material);
    const water = new THREE.Mesh(waterGeo, river.material);
    water.name = 'Water';
    water.matrixAutoUpdate = false;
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
  const chunkMaterials = { ground: [matPaving, matGround], road: matRoad,
    building: quality === 'low' ? facadeMaterial.lowMaterial : matBuilding, prop: matProp, details: matProp };

  // 地表配色（按 land cover 混合、按坡度露岩、按高程分层）搬到
  // terrain-craft.js：那里同时负责挡墙 / 台地 / 梯坎，配色与几何同源。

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
      const a = axis === 2 ? prev[0] + prev[1] : prev[axis];
      const b = axis === 2 ? next[0] + next[1] : next[axis];
      const before = (a - value) * sign, after = (b - value) * sign;
      if ((before < 0 && after > 0) || (before > 0 && after < 0)) {
        const t = before / (before - after);
        clipped.push([lerp(prev[0], next[0], t), lerp(prev[1], next[1], t)]);
      }
      if (after >= 0) clipped.push(next);
    }
    return clipped;
  }

  function* addSitePaving(builder, { x0, z0, x1, z1, color, lift }) {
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
      yield;
    }
  }

  function* buildSite(site, { ground, prop }) {
    for (const patch of site.paving) yield* addSitePaving(ground, patch);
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

  function addDrapedRing(builder, ring, uv, tint, lift, masonry = false) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const [x, z] of ring) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      z0 = Math.min(z0, z); z1 = Math.max(z1, z);
    }
    const cx0 = Math.floor((x0 - WORLD_MIN_X) / CELL), cx1 = Math.floor((x1 - WORLD_MIN_X) / CELL);
    const cz0 = Math.floor((z0 - WORLD_MIN_Z) / CELL), cz1 = Math.floor((z1 - WORLD_MIN_Z) / CELL);
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const tileX = WORLD_MIN_X + cx * CELL, tileZ = WORLD_MIN_Z + cz * CELL;
        const refined = cx >= 0 && cx < MAP_W && cz >= 0 && cz < MAP_H && shore?.fineCells.has(cz * MAP_W + cx);
        const step = refined ? BANK_STEP : TERRAIN_STEP;
        const startX = tileX + Math.max(0, Math.floor((x0 - tileX) / step)) * step;
        const startZ = tileZ + Math.max(0, Math.floor((z0 - tileZ) / step)) * step;
        const endX = Math.min(x1, tileX + CELL), endZ = Math.min(z1, tileZ + CELL);
        for (let z = startZ; z < endZ; z += step) {
          const row = clipSitePolygon(clipSitePolygon(ring, 1, z, 1), 1, z + step, -1);
          if (row.length < 3) continue;
          for (let x = startX; x < endX; x += step) {
            const clipped = clipSitePolygon(clipSitePolygon(row, 0, x, 1), 0, x + step, -1);
            if (clipped.length < 3) continue;
            const diagonal = x + z + step;
            let low = Infinity, high = -Infinity;
            for (const p of clipped) { const sum = p[0] + p[1]; low = Math.min(low, sum); high = Math.max(high, sum); }
            const upper = low < diagonal - 1e-6, lower = high > diagonal + 1e-6;
            const right = terrainHeightAtRaw(x + step, z), bottom = terrainHeightAtRaw(x, z + step);
            const near = upper ? terrainHeightAtRaw(x, z) : 0;
            const far = lower ? terrainHeightAtRaw(x + step, z + step) : 0;
            // One polygon is enough when both terrain triangles share a plane.
            if (upper && lower && Math.abs(near + far - right - bottom) < 0.002) {
              addSurfaceFace(builder, clipped, uv, tint, lift, masonry, x, z, near, (right - near) / step, (bottom - near) / step);
              continue;
            }
            if (upper) {
              const polygon = lower ? clipSitePolygon(clipped, 2, diagonal, -1) : clipped;
              addSurfaceFace(builder, polygon, uv, tint, lift, masonry, x, z, near, (right - near) / step, (bottom - near) / step);
            }
            if (lower) {
              const polygon = upper ? clipSitePolygon(clipped, 2, diagonal, 1) : clipped;
              addSurfaceFace(builder, polygon, uv, tint, lift, masonry, x + step, z + step, far, (far - bottom) / step, (far - right) / step);
            }
          }
        }
      }
    }
  }

  function addSurfaceFace(builder, ring, uv, tint, lift, masonry, ax, az, h, dx, dz) {
    if (ring.length < 3) return;
    const first = builder.count, ny = 1 / Math.hypot(1, dx, dz);
    for (const [x, z] of ring) {
      const y = h + (x - ax) * dx + (z - az) * dz + lift;
      const u = (x - uv.x) * uv.nx + (z - uv.z) * uv.nz;
      const v = (z - uv.z) * uv.nx - (x - uv.x) * uv.nz;
      builder.vertex(x, y, z, -dx * ny, ny, -dz * ny, u, masonry ? y : v + (uv.along || 0), tint, undefined, masonry ? 255 : 0);
    }
    for (let i = 2; i < ring.length; i++) builder.triangle(first, first + i - 1, first + i);
  }

  function addSurfaceStrip(builder, ax, az, bx, bz, cx, cz, dx, dz, ay, by, cy, dy, uv, tint, lift) {
    // A flat or uniformly sloped strip needs only four vertices.
    const variation = Math.max(ay, by, cy, dy) - Math.min(ay, by, cy, dy);
    const byRiver = (shore?.distance((ax + cx) * 0.5, (az + cz) * 0.5) ?? RIVER_DISTANCE_SPAN) < 38;
    if (!byRiver && variation < 0.55) return false;
    const tolerance = byRiver ? 0.045 : 0.14;
    const differs = (x, z, y, xx, zz, yy) =>
      Math.abs(terrainHeightAtRaw((x + xx) * 0.5, (z + zz) * 0.5) + lift - (y + yy) * 0.5) > tolerance;
    if (differs(ax, az, ay, cx, cz, cy) || differs(ax, az, ay, bx, bz, by) || differs(bx, bz, by, cx, cz, cy)
      || differs(cx, cz, cy, dx, dz, dy) || differs(dx, dz, dy, ax, az, ay)) {
      addDrapedRing(builder, [[ax, az], [bx, bz], [cx, cz], [dx, dz]], uv, tint, lift);
      return true;
    }
    return false;
  }

  const coverAt = (k) => map.cover[k] || (map.road[k] ? LAND_COVER.developed : LAND_COVER.unknown);

  /* terrain-craft 产出的装饰几何（挡墙 / 台地 / 岸壁）统一并进地面网格。
     plant 传 undefined、rock 传满，交给地形材质的「砌石」分支画墙面。 */
  function appendCraftQuads(builder, quads) {
    for (const q of quads) {
      const first = builder.count;
      for (let i = 0; i < 4; i++) {
        const p = q.p[i];
        const uv = q.uv ? q.uv[i] : [p[0] / 9, p[2] / 9];
        builder.vertex(p[0], p[1], p[2], q.n[0], q.n[1], q.n[2], uv[0], uv[1], q.color, undefined, 255);
      }
      builder.quad(first, first + 1, first + 2, first + 3);
    }
  }

  function addGroundVertex(builder, x, h, z, nx, nz, color) {
    const normalY = 1 / Math.sqrt(1 + nx * nx + nz * nz);
    // 岩层分层在 terrain-craft 里：坡度越大露岩越多，岩色按高程在
    // 红砂岩与灰岩之间过渡，坡脚保留土色过渡带。三个 flag 语义不变。
    const shade = craft.surfaceShade(x, z, nx, nz, h);
    color[0] = shade.color[0]; color[1] = shade.color[1]; color[2] = shade.color[2];
    return builder.vertex(x, h, z, nx * normalY, normalY, nz * normalY, x / 9, z / 9, color,
      Math.round(shade.vegetation * 255), Math.round(shade.rock * 255), Math.round(shade.silt * 255));
  }

  function addBankCell(builder, cx, cz, heights, color) {
    const x0 = WORLD_MIN_X + cx * CELL, z0 = WORLD_MIN_Z + cz * CELL;
    const size = BANK_SUBDIV + 1, start = builder.count;
    for (let j = 0; j < size; j++) {
      const z = z0 + j * BANK_STEP;
      for (let i = 0; i < size; i++) {
        const x = x0 + i * BANK_STEP;
        const index = j * size + i;
        const interior = i > 0 && j > 0 && i < BANK_SUBDIV && j < BANK_SUBDIV;
        const nx = interior ? (heights[index - 1] - heights[index + 1]) / (2 * BANK_STEP)
          : (terrainHeightAtRaw(x - TERRAIN_STEP, z) - terrainHeightAtRaw(x + TERRAIN_STEP, z)) / (2 * TERRAIN_STEP);
        const nz = interior ? (heights[index - size] - heights[index + size]) / (2 * BANK_STEP)
          : (terrainHeightAtRaw(x, z - TERRAIN_STEP) - terrainHeightAtRaw(x, z + TERRAIN_STEP)) / (2 * TERRAIN_STEP);
        addGroundVertex(builder, x, heights[index], z, nx, nz, color);
      }
    }
    for (let j = 0; j < BANK_SUBDIV; j++) {
      for (let i = 0; i < BANK_SUBDIV; i++) {
        const a = start + j * size + i, b = a + 1, c = a + size;
        builder.triangle(a, c, b);
        builder.triangle(b, c, c + 1);
      }
    }
  }

  function addTerrainBoundaryVertex(builder, x, y, z, color) {
    const x0 = Math.max(WORLD_MIN_X, x - TERRAIN_STEP), x1 = Math.min(WORLD_MIN_X + WORLD_W, x + TERRAIN_STEP);
    const z0 = Math.max(WORLD_MIN_Z, z - TERRAIN_STEP), z1 = Math.min(WORLD_MIN_Z + WORLD_H, z + TERRAIN_STEP);
    return addGroundVertex(builder, x, y, z, (terrainHeightAtRaw(x0, z) - terrainHeightAtRaw(x1, z)) / (2 * TERRAIN_STEP),
      (terrainHeightAtRaw(x, z0) - terrainHeightAtRaw(x, z1)) / (2 * TERRAIN_STEP), color);
  }

  function addDistantEdge(builder, start, end, vertices, color) {
    const ax = builder.pos[start * 3], az = builder.pos[start * 3 + 2];
    const bx = builder.pos[end * 3], bz = builder.pos[end * 3 + 2];
    const length = Math.abs(bx - ax) + Math.abs(bz - az), alongX = az === bz;
    const ux = Math.sign(bx - ax), uz = Math.sign(bz - az);
    const increment = shore ? BANK_STEP : TERRAIN_STEP;
    let anchor = 0, anchorY = builder.pos[start * 3 + 1];
    let pending = 0, pendingY = anchorY;
    for (let d = increment; ; d += increment) {
      const endOfEdge = d >= length - 0.001;
      const distance = endOfEdge ? length : d;
      const x = ax + ux * distance, z = az + uz * distance;
      if (!endOfEdge && d % TERRAIN_STEP !== 0) {
        const cx = Math.floor((x - WORLD_MIN_X + 0.01) / CELL), cz = Math.floor((z - WORLD_MIN_Z + 0.01) / CELL);
        const cell = cz * MAP_W + cx, across = alongX ? MAP_W : 1;
        if (!shore.fineCells.has(cell) && !shore.fineCells.has(cell - across)) continue;
      }
      const y = endOfEdge ? builder.pos[end * 3 + 1] : terrainHeightAtRaw(x, z);
      // Retain every bend of the shared boundary, and omit collinear samples.
      if (pending > anchor && Math.abs(pendingY - lerp(anchorY, y, (pending - anchor) / (distance - anchor))) > 1e-5) {
        vertices.push(addTerrainBoundaryVertex(builder, ax + ux * pending, pendingY, az + uz * pending, color));
        anchor = pending;
        anchorY = pendingY;
      }
      if (endOfEdge) break;
      pending = distance;
      pendingY = y;
    }
  }

  function addDistantFace(builder, a, b, c, ab, bc, ca, color) {
    if (!ab && !bc && !ca) { builder.triangle(a, b, c); return; }
    if (ab && !bc && !ca) { addDistantFace(builder, c, a, b, false, true, false, color); return; }
    if (ca && !ab && !bc) { addDistantFace(builder, b, c, a, false, true, false, color); return; }
    if (!ab && !ca) {
      const edge = [b];
      addDistantEdge(builder, b, c, edge, color);
      edge.push(c);
      for (let i = 1; i < edge.length; i++) builder.triangle(a, edge[i - 1], edge[i]);
      return;
    }
    // At the corners, a fan from the original plane splits both outer edges.
    const x = (builder.pos[a * 3] + builder.pos[b * 3] + builder.pos[c * 3]) / 3;
    const y = (builder.pos[a * 3 + 1] + builder.pos[b * 3 + 1] + builder.pos[c * 3 + 1]) / 3;
    const z = (builder.pos[a * 3 + 2] + builder.pos[b * 3 + 2] + builder.pos[c * 3 + 2]) / 3;
    const middle = addTerrainBoundaryVertex(builder, x, y, z, color);
    const edge = [a];
    if (ab) addDistantEdge(builder, a, b, edge, color);
    edge.push(b);
    if (bc) addDistantEdge(builder, b, c, edge, color);
    edge.push(c);
    if (ca) addDistantEdge(builder, c, a, edge, color);
    edge.push(a);
    for (let i = 1; i < edge.length; i++) builder.triangle(middle, edge[i - 1], edge[i]);
  }

  function* addTerrainChunk(builder, cx0, cy0, cx1, cy1, step = TERRAIN_STEP) {
    const width = (cx1 - cx0 + 1) * CELL, depth = (cy1 - cy0 + 1) * CELL;
    const nx = Math.ceil(width / step) + 1, nz = Math.ceil(depth / step) + 1;
    const originX = WORLD_MIN_X + cx0 * CELL, originZ = WORLD_MIN_Z + cy0 * CELL;
    const firstVertex = builder.count, vertexColor = [0, 0, 0];
    const detailed = step === TERRAIN_STEP;
    if (detailed) {
      const shoreCells = fineShoreCounts[chunkIndex(cx0 / CHUNK_CELLS, cy0 / CHUNK_CELLS)];
      builder.reserveVertices(firstVertex + nx * nz + shoreCells * (BANK_SUBDIV + 1) ** 2);
      const subcells = (nx - 1) * (nz - 1) + shoreCells * (BANK_SUBDIV ** 2 - TERRAIN_SUBDIV ** 2);
      builder.reserveIndices(builder.indexCount + subcells * 6);
    }
    const heights = new Float32Array(nx * nz);
    for (let j = 0; j < nz; j++) {
      const z = originZ + Math.min(j * step, depth);
      for (let i = 0; i < nx; i++) {
        const x = originX + Math.min(i * step, width);
        heights[j * nx + i] = terrainHeightAtRaw(x, z);
      }
      if ((j & 7) === 7) yield;
    }
    for (let j = 0; j < nz; j++) {
      const z = originZ + Math.min(j * step, depth), row = j * nx;
      for (let i = 0; i < nx; i++) {
        const x = originX + Math.min(i * step, width), h = heights[row + i];
        if (!detailed && (i === 0 || j === 0 || i === nx - 1 || j === nz - 1)) {
          addTerrainBoundaryVertex(builder, x, h, z, vertexColor);
          continue;
        }
        const hL = i ? heights[row + i - 1] : cx0 ? terrainHeightAtRaw(x - step, z) : h;
        const hR = i + 1 < nx ? heights[row + i + 1] : cx1 + 1 < MAP_W ? terrainHeightAtRaw(x + step, z) : h;
        const hU = j ? heights[row + i - nx] : cy0 ? terrainHeightAtRaw(x, z - step) : h;
        const hD = j + 1 < nz ? heights[row + i + nx] : cy1 + 1 < MAP_H ? terrainHeightAtRaw(x, z + step) : h;
        addGroundVertex(builder, x, h, z, (hL - hR) / (2 * step), (hU - hD) / (2 * step), vertexColor);
      }
      if ((j & 7) === 7) yield;
    }
    if (!detailed) {
      for (let j = 0; j < nz - 1; j++) {
        for (let i = 0; i < nx - 1; i++) {
          const a = firstVertex + j * nx + i, b = a + 1, c = a + nx;
          addDistantFace(builder, a, c, b, i === 0, false, j === 0, vertexColor);
          addDistantFace(builder, b, c, c + 1, false, j === nz - 2, i === nx - 2, vertexColor);
        }
        if ((j & 7) === 7) yield;
      }
      return;
    }

    let fineCells = 0;
    /* 一格的地形面。抽出来是为了把建成区排在前面：
       建成区用铺装贴图，郊野用原来的地面贴图，靠索引分组切换，
       不新增网格也不新增三角面。 */
    const emitCell = (cx, cz, i, j) => {
      const cell = cz * MAP_W + cx;
      const bank = shore?.heightTiles.get(cell);
      if (bank?.length === (BANK_SUBDIV + 1) ** 2) {
        addBankCell(builder, cx, cz, bank, vertexColor);
        fineCells++;
        return;
      }
      if (shore && !bank && map.cells[cell] === CELL_WATER) {
        const x = originX + (i + TERRAIN_SUBDIV * 0.5) * step;
        const z = originZ + (j + TERRAIN_SUBDIV * 0.5) * step;
        let submerged = shore.distance(x, z) > CELL * Math.SQRT1_2 && shore.containsWater(x, z);
        for (let dz = 0; submerged && dz <= TERRAIN_SUBDIV; dz++) {
          const row = (j + dz) * nx + i;
          for (let dx = 0; dx <= TERRAIN_SUBDIV; dx++) submerged &&= heights[row + dx] < WATER_SURFACE_LIFT;
        }
        // The opaque river covers the entire cell at every viewing angle above the surface.
        if (submerged) return;
      }
      for (let dz = 0; dz < TERRAIN_SUBDIV; dz++) {
        for (let dx = 0; dx < TERRAIN_SUBDIV; dx++) {
          const a = firstVertex + (j + dz) * nx + i + dx, b = a + 1, c = a + nx;
          // The b–c diagonal is shared with the height query.
          builder.triangle(a, c, b);
          builder.triangle(b, c, c + 1);
        }
      }
    };
    if (detailed && craft.masks) {
      // 第一遍：建成区（路网 + 建筑外扩一格）。
      for (let cz = cy0; cz <= cy1; cz++) {
        const j = (cz - cy0) * TERRAIN_SUBDIV;
        for (let cx = cx0; cx <= cx1; cx++) {
          const cell = cz * MAP_W + cx;
          if (!craft.masks.developed[cell]) continue;
          if (shore?.heightTiles.get(cell)?.length === (BANK_SUBDIV + 1) ** 2) continue;
          emitCell(cx, cz, (cx - cx0) * TERRAIN_SUBDIV, j);
        }
        if ((j & 7) === 8 - TERRAIN_SUBDIV) yield;
      }
      builder.pavedEnd = builder.indexCount;
      // 第二遍：其余地形。
      for (let cz = cy0; cz <= cy1; cz++) {
        const j = (cz - cy0) * TERRAIN_SUBDIV;
        for (let cx = cx0; cx <= cx1; cx++) {
          const cell = cz * MAP_W + cx;
          if (craft.masks.developed[cell] && shore?.heightTiles.get(cell)?.length !== (BANK_SUBDIV + 1) ** 2) continue;
          emitCell(cx, cz, (cx - cx0) * TERRAIN_SUBDIV, j);
        }
        if ((j & 7) === 8 - TERRAIN_SUBDIV) yield;
      }
      return;
    }
    for (let cz = cy0; cz <= cy1; cz++) {
      const j = (cz - cy0) * TERRAIN_SUBDIV;
      for (let cx = cx0; cx <= cx1; cx++) {
        emitCell(cx, cz, (cx - cx0) * TERRAIN_SUBDIV, j);
      }
      if ((j & 7) === 8 - TERRAIN_SUBDIV) yield;
    }
  }

  function buildDistantTerrain() {
    const builder = new GeoBuilder(true, 'ground', true);
    const tiles = new Array(CHUNK_COLS * CHUNK_ROWS);
    for (let cy = 0; cy < CHUNK_ROWS; cy++) {
      for (let cx = 0; cx < CHUNK_COLS; cx++) {
        const cx0 = cx * CHUNK_CELLS, cy0 = cy * CHUNK_CELLS;
        const cx1 = Math.min(MAP_W, cx0 + CHUNK_CELLS) - 1;
        const cy1 = Math.min(MAP_H, cy0 + CHUNK_CELLS) - 1;
        const key = chunkIndex(cx, cy), start = builder.indexCount;
        const firstVertex = builder.count;
        const step = shoreCellsByChunk.has(key) ? DISTANT_TERRAIN_STEP / 2 : DISTANT_TERRAIN_STEP;
        const samples = addTerrainChunk(builder, cx0, cy0, cx1, cy1, step);
        while (!samples.next().done) { /* The coarse terrain is ready at the first frame. */ }
        let minY = Infinity, maxY = -Infinity;
        for (let i = firstVertex * 3 + 1; i < builder.count * 3; i += 3) {
          minY = Math.min(minY, builder.pos[i]);
          maxY = Math.max(maxY, builder.pos[i]);
        }
        const box = new THREE.Box3(
          new THREE.Vector3(WORLD_MIN_X + cx0 * CELL, minY, WORLD_MIN_Z + cy0 * CELL),
          new THREE.Vector3(WORLD_MIN_X + (cx1 + 1) * CELL, maxY, WORLD_MIN_Z + (cy1 + 1) * CELL),
        ).expandByScalar(0.02);
        tiles[key] = { start, end: builder.indexCount, box, covered: false };
      }
    }
    const geometry = builder.build();
    const mesh = new THREE.Mesh(geometry, [matGround]);
    mesh.name = 'DistantTerrain';
    mesh.matrixAutoUpdate = false;
    group.add(mesh);

    const frustum = new THREE.Frustum();
    const projection = new THREE.Matrix4(), view = new THREE.Matrix4(), clip = new THREE.Matrix4();
    let hasView = false;
    mesh.onBeforeRender = (_renderer, _scene, camera, _geometry, _material, span) => {
      if (!hasView || !projection.equals(camera.projectionMatrix) || !view.equals(camera.matrixWorldInverse)) {
        projection.copy(camera.projectionMatrix);
        view.copy(camera.matrixWorldInverse);
        frustum.setFromProjectionMatrix(clip.multiplyMatrices(projection, view));
        hasView = true;
      }
      let first = span.first, last = span.last;
      while (first <= last && !frustum.intersectsBox(tiles[first].box)) first++;
      while (last > first && !frustum.intersectsBox(tiles[last].box)) last--;
      if (first > last) geometry.setDrawRange(span.start, 0);
      else geometry.setDrawRange(tiles[first].start, tiles[last].end - tiles[first].start);
    };
    mesh.onAfterRender = () => geometry.setDrawRange(0, Infinity);
    return { geometry, tiles, key: -1, dirty: true };
  }

  function setTerrainCovered(key, covered) {
    const tile = distantTerrain.tiles[key];
    if (tile.covered === covered) return;
    tile.covered = covered;
    distantTerrain.dirty = true;
  }

  function refreshDistantTerrain() {
    const { geometry, tiles, key, dirty } = distantTerrain;
    if (!dirty && key === lastChunk) return;
    const cx = lastChunk % CHUNK_COLS, cy = Math.floor(lastChunk / CHUNK_COLS);
    const x0 = Math.max(0, cx - DISTANT_CHUNK_RADIUS), x1 = Math.min(CHUNK_COLS - 1, cx + DISTANT_CHUNK_RADIUS);
    let spans = 0;
    // The index buffer stays immutable. Each row draws only uncovered spans in view.
    for (let z = Math.max(0, cy - DISTANT_CHUNK_RADIUS); z <= Math.min(CHUNK_ROWS - 1, cy + DISTANT_CHUNK_RADIUS); z++) {
      const end = z * CHUNK_COLS + x1;
      for (let tile = z * CHUNK_COLS + x0; tile <= end;) {
        if (tiles[tile].covered) { tile++; continue; }
        const first = tile++;
        while (tile <= end && !tiles[tile].covered) tile++;
        const span = geometry.groups[spans] ??= { materialIndex: 0 };
        span.first = first;
        span.last = tile - 1;
        span.start = tiles[first].start;
        span.count = tiles[span.last].end - span.start;
        spans++;
      }
    }
    geometry.groups.length = spans;
    distantTerrain.key = lastChunk;
    distantTerrain.dirty = false;
  }

  function addRoadRibbon(builder, a, b, width, colorHex, lift, road, heightAt, along = 0) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return;
    const nx = -dz / len, nz = dx / len;
    const hw = width / 2;
    const color = hexToLinear(colorHex);
    const ax = a[0], az = a[1], bx = b[0], bz = b[1];
    // 每个角按自己的地面取高：横坡上整条路面不能只用中线的两个高程，
    // 否则上坡侧的地形会直接盖住沥青（surfaceHeightAt 语义也是「脚下地形 + 抬升」）。
    const ayL = heightAt(ax + nx * hw, az + nz * hw) + lift;
    const ayR = heightAt(ax - nx * hw, az - nz * hw) + lift;
    const byR = heightAt(bx - nx * hw, bz - nz * hw) + lift;
    const byL = heightAt(bx + nx * hw, bz + nz * hw) + lift;
    const base = builder.count, station = along / 4;
    const draped = heightAt === terrainHeightAtRaw && road.highway && addSurfaceStrip(builder,
      ax + nx * hw, az + nz * hw, bx + nx * hw, bz + nz * hw, bx - nx * hw, bz - nz * hw, ax - nx * hw, az - nz * hw,
      ayL, byL, byR, ayR, { x: ax + nx * hw, z: az + nz * hw, nx: -nx / 4, nz: -nz / 4, along: station }, color, lift);
    if (!draped) {
      const uW = width / 4, end = station + len / 4;
      builder.vertex(ax + nx * hw, ayL, az + nz * hw, 0, 1, 0, 0, station, color);
      builder.vertex(ax - nx * hw, ayR, az - nz * hw, 0, 1, 0, uW, station, color);
      builder.vertex(bx - nx * hw, byR, bz - nz * hw, 0, 1, 0, uW, end, color);
      builder.vertex(bx + nx * hw, byL, bz + nz * hw, 0, 1, 0, 0, end, color);
      builder.quad(base, base + 3, base + 2, base + 1);
    }
    markAsphalt(builder, base, road, width);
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
      for (const side of isStoryBridgeRoad(road) ? [] : [1, -1]) {
        const ox = nx * (hw - 0.6) * side, oz = nz * (hw - 0.6) * side;
        const px = ax + ox, pz = az + oz;
        const deckY = side > 0 ? ayL : ayR;
        const groundY = terrainHeightAtRaw(px, pz);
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

  function addSidewalkRibbons(builder, a, b, roadWidth, walkWidth, colorHex, innerOffset = 0) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) return;
    const nx = -dz / len, nz = dx / len;
    const inner = roadWidth / 2 + innerOffset, outer = inner + walkWidth;
    const color = hexToLinear(colorHex);
    for (const side of [1, -1]) {
      const ax = a[0] + nx * inner * side, az = a[1] + nz * inner * side;
      const bx = b[0] + nx * inner * side, bz = b[1] + nz * inner * side;
      const ox = a[0] + nx * outer * side, oz = a[1] + nz * outer * side;
      const px = b[0] + nx * outer * side, pz = b[1] + nz * outer * side;
      const ai = terrainHeightAtRaw(ax, az) + WALK_LIFT_LOCAL;
      const ao = terrainHeightAtRaw(ox, oz) + WALK_LIFT_LOCAL;
      const bo = terrainHeightAtRaw(px, pz) + WALK_LIFT_LOCAL;
      const bi = terrainHeightAtRaw(bx, bz) + WALK_LIFT_LOCAL;
      const uv = { x: ax, z: az, nx: nx * side / 1.6, nz: nz * side / 1.6 };
      const draped = side > 0
        ? addSurfaceStrip(builder, ax, az, ox, oz, px, pz, bx, bz, ai, ao, bo, bi, uv, color, WALK_LIFT_LOCAL)
        : addSurfaceStrip(builder, ax, az, bx, bz, px, pz, ox, oz, ai, bi, bo, ao, uv, color, WALK_LIFT_LOCAL);
      if (draped) continue;
      const base = builder.count;
      const uW = walkWidth / 1.6, vL = len / 1.6;
      builder.vertex(ax, ai, az, 0, 1, 0, 0, 0, color);
      builder.vertex(ox, ao, oz, 0, 1, 0, uW, 0, color);
      builder.vertex(px, bo, pz, 0, 1, 0, uW, vL, color);
      builder.vertex(bx, bi, bz, 0, 1, 0, 0, vL, color);
      if (side > 0) builder.quad(base, base + 1, base + 2, base + 3);
      else builder.quad(base, base + 3, base + 2, base + 1);
    }
  }

  function markAsphalt(builder, base, road, width) {
    if (!builder.paint || !road.highway || road.tunnel) return;
    const profiled = isStoryBridgeRoad(road);
    const style = profiled ? 4 : markingStyle(road, width);
    if (style === null) return;
    const lanes = clamp(Math.round(Number(road.lanes) || 2), 1, 8);
    const decimeters = Math.round(width * 10);
    for (let i = base * 3; i < builder.count * 3; i += 3) {
      builder.paint[i] = decimeters;
      builder.paint[i + 1] = lanes;
      builder.paint[i + 2] = style;
    }
  }

  function addEmbankmentDeck(builders, road, { a, b, halfWidth, along, length, rails }) {
    const [ax, az] = a.p, [bx, bz] = b.p;
    const pavement = road.pier ? builders.ground : builders.road, retaining = builders.ground;
    const uvScale = road.pier ? 1.4 : 4;
    const wide = halfWidth * 2 / uvScale, start = along / uvScale, end = (along + length) / uvScale;
    const yA = a.y + ROAD_LIFT, yB = b.y + ROAD_LIFT;
    const asphalt = hexToLinear(road.pier ? '#8e8978' : '#a19e96');
    const wetStone = hexToLinear('#716e62'), stone = hexToLinear('#a19b89');
    const base = pavement.count;
    pavement.vertex(ax + a.nx * halfWidth, yA, az + a.nz * halfWidth, 0, 1, 0, 0, start, asphalt);
    pavement.vertex(bx + b.nx * halfWidth, yB, bz + b.nz * halfWidth, 0, 1, 0, 0, end, asphalt);
    pavement.vertex(bx, yB, bz, 0, 1, 0, wide * 0.5, end, asphalt);
    pavement.vertex(ax, yA, az, 0, 1, 0, wide * 0.5, start, asphalt);
    pavement.vertex(bx - b.nx * halfWidth, yB, bz - b.nz * halfWidth, 0, 1, 0, wide, end, asphalt);
    pavement.vertex(ax - a.nx * halfWidth, yA, az - a.nz * halfWidth, 0, 1, 0, wide, start, asphalt);
    pavement.quad(base, base + 1, base + 2, base + 3);
    pavement.quad(base + 3, base + 2, base + 4, base + 5);
    markAsphalt(pavement, base, road, halfWidth * 2);
    const concrete = road.viaduct || road.pier;
    const beamDepth = road.pier ? 0.28 : 1.1;
    if (concrete && Math.max(a.y - a.ground, b.y - b.ground) > 0.65) {
      const soffit = hexToLinear('#777976'), beam = builders.prop, first = beam.count;
      beam.vertex(ax + a.nx * halfWidth, yA - beamDepth, az + a.nz * halfWidth, 0, -1, 0, 0, 0, soffit);
      beam.vertex(ax - a.nx * halfWidth, yA - beamDepth, az - a.nz * halfWidth, 0, -1, 0, 0, 0, soffit);
      beam.vertex(bx - b.nx * halfWidth, yB - beamDepth, bz - b.nz * halfWidth, 0, -1, 0, 0, 0, soffit);
      beam.vertex(bx + b.nx * halfWidth, yB - beamDepth, bz + b.nz * halfWidth, 0, -1, 0, 0, 0, soffit);
      beam.quad(first, first + 1, first + 2, first + 3);
      const spacing = road.pier ? 5.5 : 24;
      const at = Math.ceil(along / spacing) * spacing;
      if (at < along + length) {
        const t = (at - along) / length;
        const x = lerp(ax, bx, t), z = lerp(az, bz, t);
        const top = lerp(yA, yB, t) - beamDepth;
        if (road.pier === 2) {
          addBox(beam, x, top - 0.31, z, 2.05, 0.62, halfWidth * 2.1, '#585d56', 1,
            (bx - ax) / length, (bz - az) / length);
        } else {
          const floor = terrainHeightAtRaw(x, z) - 0.45;
          const width = road.pier ? 0.48 : 1.65, depth = road.pier ? 0.48 : 1.85;
          if (top - floor > 0.35) addBox(beam, x, (floor + top) * 0.5, z, width, top - floor, depth, '#95978f');
          if (!road.pier && top - floor > 0.6) {
            addBox(beam, x, top - 0.21, z, 1.9, 0.48, halfWidth * 1.6, '#a2a39b', 1,
              (bx - ax) / length, (bz - az) / length);
          }
        }
      }
    }
    for (const side of [-1, 1]) {
      const x0 = ax + side * a.nx * halfWidth, z0 = az + side * a.nz * halfWidth;
      const x1 = bx + side * b.nx * halfWidth, z1 = bz + side * b.nz * halfWidth;
      const floor0 = terrainHeightAtRaw(x0, z0) - 0.08, floor1 = terrainHeightAtRaw(x1, z1) - 0.08;
      const g0 = Math.min(yA, concrete ? Math.max(floor0, yA - beamDepth) : floor0);
      const g1 = Math.min(yB, concrete ? Math.max(floor1, yB - beamDepth) : floor1);
      if (Math.max(yA - g0, yB - g1) < 0.18) continue;
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.01) continue;
      const nx = (z0 - z1) / len * side, nz = (x1 - x0) / len * side;
      const wall = concrete ? builders.prop : retaining;
      const bottom = concrete ? hexToLinear('#8b8d86') : wetStone;
      const top = concrete ? hexToLinear('#a4a69f') : stone;
      const p = wall.count;
      wall.vertex(x0, g0, z0, nx, 0, nz, along, g0, bottom, undefined, 255);
      wall.vertex(x1, g1, z1, nx, 0, nz, along + length, g1, bottom, undefined, 255);
      wall.vertex(x1, yB, z1, nx, 0, nz, along + length, yB, top, undefined, 255);
      wall.vertex(x0, yA, z0, nx, 0, nz, along, yA, top, undefined, 255);
      if (side > 0) wall.quad(p, p + 1, p + 2, p + 3);
      else wall.quad(p, p + 3, p + 2, p + 1);
    }
    const rail = builders.prop, tint = hexToLinear('#747976');
    for (const { x0, z0, x1, z1, nx, nz } of rails) {
      for (let at = Math.ceil(along / 3.8) * 3.8; at < along + length; at += 3.8) {
        const t = (at - along) / length;
        addBox(rail, lerp(x0, x1, t), lerp(yA, yB, t) + 0.43, lerp(z0, z1, t),
          0.14, 0.86, 0.14, '#96968d', 1, nz, -nx);
      }
      const first = rail.count;
      rail.vertex(x0, yA + 0.66, z0, nx, 0, nz, 0, 0, tint);
      rail.vertex(x1, yB + 0.66, z1, nx, 0, nz, 0, 0, tint);
      rail.vertex(x1, yB + 0.83, z1, nx, 0, nz, 0, 0, tint);
      rail.vertex(x0, yA + 0.83, z0, nx, 0, nz, 0, 0, tint);
      rail.quad(first, first + 1, first + 2, first + 3);
      rail.quad(first, first + 3, first + 2, first + 1);
    }
  }

  function addHillsideFlight(builder, { a, ux, uz, halfWidth, steps }) {
    const [ax, az] = a, nx = -uz * halfWidth, nz = ux * halfWidth;
    const stones = ['#a39e8b', '#a19b87', '#969485', '#aaa38f'].map(hexToLinear);
    const riser = hexToLinear('#85816f');
    let previous = steps[0].top;
    let startX = ax, startZ = az;
    let leftGround = terrainHeightAtRaw(ax + nx, az + nz) - 0.08;
    let rightGround = terrainHeightAtRaw(ax - nx, az - nz) - 0.08;
    for (const { from, end, top } of steps) {
      const x = ax + ux * end, z = az + uz * end;
      const leftEnd = terrainHeightAtRaw(x + nx, z + nz) - 0.08;
      const rightEnd = terrainHeightAtRaw(x - nx, z - nz) - 0.08;
      const stone = stones[(Math.imul(Math.round((ax + az + from) * 73), 0x45d9f3b) >>> 14) & 3];
      const first = builder.count;
      builder.vertex(startX + nx, top, startZ + nz, 0, 1, 0, 0, from, stone, undefined, 255);
      builder.vertex(x + nx, top, z + nz, 0, 1, 0, 0, end, stone, undefined, 255);
      builder.vertex(x - nx, top, z - nz, 0, 1, 0, halfWidth * 2, end, stone, undefined, 255);
      builder.vertex(startX - nx, top, startZ - nz, 0, 1, 0, halfWidth * 2, from, stone, undefined, 255);
      builder.quad(first, first + 1, first + 2, first + 3);
      if (Math.abs(top - previous) > 0.003) {
        const face = builder.count, faceDirection = Math.sign(previous - top);
        builder.vertex(startX + nx, previous, startZ + nz, ux * faceDirection, 0, uz * faceDirection, 0, previous, riser);
        builder.vertex(startX - nx, previous, startZ - nz, ux * faceDirection, 0, uz * faceDirection, halfWidth * 2, previous, riser);
        builder.vertex(startX - nx, top, startZ - nz, ux * faceDirection, 0, uz * faceDirection, halfWidth * 2, top, riser);
        builder.vertex(startX + nx, top, startZ + nz, ux * faceDirection, 0, uz * faceDirection, 0, top, riser);
        builder.quad(face, face + 3, face + 2, face + 1);
      }
      for (const side of [-1, 1]) {
        const low0 = Math.min(top, side > 0 ? leftGround : rightGround);
        const low1 = Math.min(top, side > 0 ? leftEnd : rightEnd);
        if (top - Math.min(low0, low1) < 0.055) continue;
        const face = builder.count, sx = nx * side, sz = nz * side;
        const normalX = -uz * side, normalZ = ux * side;
        builder.vertex(startX + sx, low0, startZ + sz, normalX, 0, normalZ, from, low0, riser, undefined, 255);
        builder.vertex(x + sx, low1, z + sz, normalX, 0, normalZ, end, low1, riser, undefined, 255);
        builder.vertex(x + sx, top, z + sz, normalX, 0, normalZ, end, top, riser, undefined, 255);
        builder.vertex(startX + sx, top, startZ + sz, normalX, 0, normalZ, from, top, riser, undefined, 255);
        if (side > 0) builder.quad(face, face + 1, face + 2, face + 3);
        else builder.quad(face, face + 3, face + 2, face + 1);
      }
      startX = x; startZ = z;
      leftGround = leftEnd; rightGround = rightEnd;
      previous = top;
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
   * 每一小段的地形语境：上坡侧在哪一边、江在哪一边、这段本身够不够陡。
   * 只在需要这些信息的道路类型上计算，别给全城每段都算一遍岸线距离。
   */
  function pieceFlags(pa, pb, type) {
    const flags = { uphillSide: 1, riverSide: 1, steep: false };
    const needsSide = type === 'mountain_arterial' || type === 'old_town_ramp'
      || type === 'riverside_highway' || type === 'tunnel_approach';
    const needsRiver = type === 'riverside_highway' || type === 'riverside_path'
      || type === 'cargo_quay';
    const needsSteep = type === 'old_town_ramp' || type === 'stepped_street' || type === 'hill_path';
    if (!needsSide && !needsRiver && !needsSteep) return flags;
    const dx = pb[0] - pa[0], dz = pb[1] - pa[1];
    const len = Math.hypot(dx, dz) || 1;
    const nx = -dz / len, nz = dx / len;
    const mx = (pa[0] + pb[0]) * 0.5, mz = (pa[1] + pb[1]) * 0.5;
    if (needsSide) {
      const hL = terrainHeightAtRaw(mx + nx * 6, mz + nz * 6);
      const hR = terrainHeightAtRaw(mx - nx * 6, mz - nz * 6);
      flags.uphillSide = hL >= hR ? 1 : -1;
    }
    if (needsRiver) {
      const dL = shore?.distance(mx + nx * 9, mz + nz * 9) ?? RIVER_DISTANCE_SPAN;
      const dR = shore?.distance(mx - nx * 9, mz - nz * 9) ?? RIVER_DISTANCE_SPAN;
      flags.riverSide = dL <= dR ? 1 : -1;
    }
    if (needsSteep) {
      const rise = Math.abs(terrainHeightAtRaw(pa[0], pa[1]) - terrainHeightAtRaw(pb[0], pb[1]));
      flags.steep = rise / len > 0.12;
    }
    return flags;
  }

  /**
   * 斑马线 + 停止线。
   * 每条进口道各画一幅，位置在路口边界之外（leg.r 是进口道被裁到的距离），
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
      // 进口道被裁到路口边界（leg.r），斑马线必须落在裁切线之外，否则会浮在空地上
      const dist = Math.max(4.2, (leg.r ?? (leg.width * 0.5 + 2)) + 1.3);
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
    // 钢轨顶面是磨光的：反照率不高，天光靠金属度抬；这里压到 #6e7378，
    // 否则在阳光直射下会变成一条刺眼的白楔子（上一版 #9aa0a4 就是这个毛病）。
    steel: '#6e7378',
    beam: '#9498a0',
    pier: '#a3a5a7',
  };

  function addRailSegment(propBuilder, a, b, line, grade) {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.6) return;
    const nx = -dz / len, nz = dx / len;
    const monorail = line.kind === 'monorail';
    const deckHalf = monorail ? 0.43 : 2.6;
    const elevated = line.bridge || line.layer > 0;
    const surfaceY = terrainHeightAtRaw;
    const lift = elevated ? (monorail ? 11.5 : 12.5) + Math.max(0, line.layer) * 1.2 : 0.12;
    const railLift = monorail ? 0 : 0.12;
    const deckA = grade ? grade.a.y - railLift : surfaceY(a[0], a[1]) + lift;
    const deckB = grade ? grade.b.y - railLift : surfaceY(b[0], b[1]) + lift;
    const liftY = (x, z) => {
      if (!grade && !elevated) return surfaceY(x, z) + lift;
      const t = clamp(((x - a[0]) * dx + (z - a[1]) * dz) / (len * len), 0, 1);
      return lerp(deckA, deckB, t);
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

    // The monorail tires ride on top of the concrete beam.
    if (!monorail) for (const off of [-0.72, 0.72]) {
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
      const depth = monorail ? 1.35 : 1.5;
      for (const side of [1, -1]) {
        const ox = nx * deckHalf * side, oz = nz * deckHalf * side;
        const w0 = propBuilder.count;
        propBuilder.vertex(a[0] + ox, deckA - depth, a[1] + oz, nx * side, 0, nz * side, 0, 0, beam);
        propBuilder.vertex(b[0] + ox, deckB - depth, b[1] + oz, nx * side, 0, nz * side, 1, 0, beam);
        propBuilder.vertex(b[0] + ox, deckB, b[1] + oz, nx * side, 0, nz * side, 1, 1, beam);
        propBuilder.vertex(a[0] + ox, deckA, a[1] + oz, nx * side, 0, nz * side, 0, 1, beam);
        if (side > 0) propBuilder.quad(w0, w0 + 1, w0 + 2, w0 + 3);
        else propBuilder.quad(w0, w0 + 3, w0 + 2, w0 + 1);
      }
      /* 箱梁底板（soffit）：法线朝下。没有这一面时，梁顶面被背面剔除，
         从地面看就是「柱子顶着空气」——高架桥最典型的穿帮。 */
      const s0 = propBuilder.count;
      propBuilder.vertex(aL[0], liftY(aL[0], aL[1]) - depth, aL[1], 0, -1, 0, 0, 0, beam);
      propBuilder.vertex(aR[0], liftY(aR[0], aR[1]) - depth, aR[1], 0, -1, 0, 1, 0, beam);
      propBuilder.vertex(bR[0], liftY(bR[0], bR[1]) - depth, bR[1], 0, -1, 0, 1, 1, beam);
      propBuilder.vertex(bL[0], liftY(bL[0], bL[1]) - depth, bL[1], 0, -1, 0, 0, 1, beam);
      propBuilder.quad(s0, s0 + 1, s0 + 2, s0 + 3);
      if (line.passage) return;
      // 支柱：每 30 m 一对
      const ux = dx / len, uz = dz / len;
      const pierEvery = 30;
      const firstPier = grade ? Math.ceil(grade.a.s / pierEvery) * pierEvery - grade.a.s : 0;
      for (let at = firstPier; at < len; at += pierEvery) {
        const t = at / len;
        const px = a[0] + dx * t, pz = a[1] + dz * t;
        const groundY = surfaceY(px, pz);
        const topY = liftY(px, pz) - depth;
        if (topY - groundY < 2) continue;
        const postWidth = monorail ? 1.8 : 2.3;
        const baseY = groundY - 1, shoulderY = topY - 0.55;
        addBox(propBuilder, px, (baseY + shoulderY) * 0.5, pz, postWidth, shoulderY - baseY, postWidth,
          RAIL_COL.pier, 1, ux, uz);
        addBox(propBuilder, px, topY - 0.275, pz, postWidth, 0.55, Math.max(postWidth + 0.35, 2 * deckHalf + 0.7),
          RAIL_COL.pier, 1, ux, uz);
      }
    }
  }

  function addRetainingWall(builder, a, b, width, walk, road) {
    if (road.bridge || road.tunnel || !MOTOR_WITH_WALK.has(road.highway)) return;
    const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz);
    if (len < 2) return;
    const nx = -dz / len, nz = dx / len;
    const edge = width / 2 + walk + 0.28, outside = edge + 4.2;
    const mx = (a[0] + b[0]) * 0.5, mz = (a[1] + b[1]) * 0.5;
    const byRiver = (shore?.distance(mx, mz) ?? RIVER_DISTANCE_SPAN) < 60;
    const threshold = byRiver ? 2.6 : WALL_STEP;
    const color = hexToLinear(byRiver ? '#98917d' : '#a3998a');
    for (const side of [1, -1]) {
      const acrossX = nx * side, acrossZ = nz * side;
      const hInner = terrainHeightAtRaw(mx + acrossX * edge, mz + acrossZ * edge);
      const hOuter = terrainHeightAtRaw(mx + acrossX * outside, mz + acrossZ * outside);
      if (Math.abs(hInner - hOuter) < threshold) continue;
      const innerAtA = [a[0] + acrossX * edge, a[1] + acrossZ * edge];
      const outerAtA = [a[0] + acrossX * outside, a[1] + acrossZ * outside];
      const outerAtB = [b[0] + acrossX * outside, b[1] + acrossZ * outside];
      const innerAtB = [b[0] + acrossX * edge, b[1] + acrossZ * edge];
      if (occHits(Math.min(innerAtA[0], innerAtB[0], outerAtA[0], outerAtB[0]),
        Math.min(innerAtA[1], innerAtB[1], outerAtA[1], outerAtB[1]),
        Math.max(innerAtA[0], innerAtB[0], outerAtA[0], outerAtB[0]),
        Math.max(innerAtA[1], innerAtB[1], outerAtA[1], outerAtB[1]), 0.05)) continue;
      // Both the lip and toe use the same measured triangles as the shoulder.
      const polygon = [innerAtA, outerAtA, outerAtB, innerAtB];
      if (side < 0) polygon.reverse();
      addDrapedRing(builder, polygon, { x: 0, z: 0, nx: dx / len, nz: dz / len }, color, 0.065, true);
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

  function lizibaOpening(bounds) {
    const tracks = railNetwork.find(({ id }) => id === '2')?.tracks;
    const track = tracks?.[0];
    const station = track?.stops.find(({ name }) => name === '李子坝');
    if (!station) return null;
    const { dx, dz } = sampleTrack(track, station.s, {});
    const nx = dz, nz = -dx;
    let bottom = Infinity, top = -Infinity, left = Infinity, right = -Infinity;
    for (const { points } of tracks) {
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (p.mode !== 'passage' && points[i - 1]?.mode !== 'passage') continue;
        if (p.x < bounds.x0 - 2 || p.x > bounds.x1 + 2 || p.z < bounds.z0 - 2 || p.z > bounds.z1 + 2) continue;
        const across = p.x * nx + p.z * nz;
        left = Math.min(left, across);
        right = Math.max(right, across);
        bottom = Math.min(bottom, p.y);
        top = Math.max(top, p.y);
      }
    }
    if (!Number.isFinite(bottom)) return null;
    return { nx, nz, left: left - 1.85, right: right + 1.85, bottom: bottom - 1.45, top: top + 5.5 };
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
    const groundBase = terrainHeightAtRaw(x, z);
    let low = groundBase, high = groundBase, concave = false;
    for (const boundary of rings) {
      for (let i = 1; i < boundary.length; i++) {
        const [ax, az] = boundary[i - 1], [bx, bz] = boundary[i];
        const dx = bx - ax, dz = bz - az;
        if (boundary === ring) {
          const [cx, cz] = ring[i + 1 < ring.length ? i + 1 : 1];
          concave ||= dx * (cz - bz) - dz * (cx - bx) > 0.85 * Math.hypot(cx - ax, cz - az);
        }
        const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / 9));
        for (let j = 0; j < steps; j++) {
          const t = j / steps;
          const y = terrainHeightAtRaw(ax + dx * t, az + dz * t);
          low = Math.min(low, y);
          high = Math.max(high, y);
        }
      }
    }
    const landmark = CHONGQING_BUILDINGS[building.id];
    const passage = building.id === LIZIBA_BUILDING ? lizibaOpening(bounds) : null;
    const nominalHeight = landmark?.height ?? (passage ? 57 : Math.max(2.4, Number(building.heightMeters) || 6));
    const minHeight = building.minHeightMeters || 0;
    const height = nominalHeight - minHeight;
    const base = groundBase + minHeight;
    const datum = building.id === HONGYA_DONG ? low : groundBase;
    const roofY = Math.max(datum + nominalHeight, high + 2.4, (passage?.top ?? -Infinity) + 10);
    const allLevels = landmark?.levels ?? (passage ? 19 : Math.round(Number(building.levels) || nominalHeight / 3.2));
    const levels = Math.max(1, allLevels - Math.round(minHeight / 3));
    const roof = roofPitch(building, ring, holes, height, roofY - high);
    const eaveY = roofY - (roof?.rise ?? 0), floorHeight = (eaveY - base) / levels;
    const wallBottom = minHeight ? base : low - 2;
    let hash = 2166136261;
    for (const ch of String(building.id)) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
    const style = buildingStyle(building, height, hash);
    /* 重庆地域形态：地形、临江、轨道这些信号决定房子长什么样，
       而不是所有楼都走同一套放样方盒子。 */
    const context = buildingContext(building, bounds, groundBase, low, high, passage);
    const archetype = landmark ? null : pickArchetype(building, context);
    buildRejects.ok++;
    const sector = Math.floor((z - WORLD_MIN_Z) / DETAIL_SECTOR_SIZE) * DETAIL_SECTOR_COLS
      + Math.floor((x - WORLD_MIN_X) / DETAIL_SECTOR_SIZE);
    return { building, ring, holes, rings, bounds, x, z, base, height, roofY, eaveY, roof, wallBottom,
      levels, floorHeight, hash, style, concave, landmark, passage, sector, archetype, context,
      overhead: wallBottom > high + 5 };
  }

  /* ------------------------------------------------------------
     重庆地域上下文：坡度、离江远近、轨道距离、高差、所属区域
     ------------------------------------------------------------
     这些信号决定房子长成什么样：临崖的吊脚楼、顺坡的退台民居、
     大跨低层的批发市场。坡度取楼四周的地形起伏（高差 / 跨度），
     离江用岸线距离，轨道距离量到最近的轨道中心线。
     历史街区、公园、高架道路这类点位很多，逐栋线性扫太慢，
     先按 64 m 网格打标，查询时只看周边几个格子。
     ------------------------------------------------------------ */
  /** 城市信号索引：历史街区 / 公园 / 高架道路。惰性构建，只建一次。 */
  function contextIndex() {
    if (buildingContext.index) return buildingContext.index;
    const CELL = 64;
    const historic = new Set();
    const parks = new Set();
    const elevated = new Set();
    const key = (cx, cz) => `${cx},${cz}`;
    const mark = (set, x, z, pad) => {
      const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
      for (let dx = -pad; dx <= pad; dx++) {
        for (let dz = -pad; dz <= pad; dz++) set.add(key(cx + dx, cz + dz));
      }
    };
    // 老街核心：十八梯、解放碑、洪崖洞、朝天门一带，加上市里的历史点位
    for (const anchor of map.storyAnchors || []) {
      if (!/^(spawn|market|press|hq|club|hospital|safehouse|coastguard|police)$/.test(anchor.id)) continue;
      mark(historic, anchor.x, anchor.z, 4);
    }
    for (const poi of map.pois || []) {
      if (!/^historic/.test(poi.kind)) continue;
      mark(historic, poi.x, poi.z, 0);
    }
    for (const patch of map.landcover || []) {
      if (patch.kind !== 'leisure:park') continue;
      for (const poly of patch.polygons || []) {
        for (const p of poly.outer || []) mark(parks, p[0], p[1], 0);
      }
    }
    for (const road of map.roads || []) {
      if (!road.bridge) continue;
      for (const p of road.centerline || []) mark(elevated, p[0], p[1], 1);
    }
    buildingContext.index = { cell: CELL, historic, parks, elevated };
    return buildingContext.index;
  }

  /** 查询某个网格集合里是否有周边点位 */
  function contextNear(index, name, x, z, radiusCells) {
    const set = index[name];
    const cx = Math.floor(x / index.cell), cz = Math.floor(z / index.cell);
    for (let dx = -radiusCells; dx <= radiusCells; dx++) {
      for (let dz = -radiusCells; dz <= radiusCells; dz++) {
        if (set.has(`${cx + dx},${cz + dz}`)) return true;
      }
    }
    return false;
  }

  function buildingContext(building, bounds, groundBase, low, high, passage) {
    const cx = Math.floor((bounds.x0 + bounds.x1) * 0.5 - WORLD_MIN_X) / CELL;
    const cy = Math.floor((bounds.z0 + bounds.z1) * 0.5 - WORLD_MIN_Z) / CELL;
    const span = Math.max(1, Math.max(bounds.x1 - bounds.x0, bounds.z1 - bounds.z0));
    const relief = Math.max(0, high - low);
    const slope = Math.min(1, relief / span);
    const waterDist = shore ? shore.distance((bounds.x0 + bounds.x1) * 0.5, (bounds.z0 + bounds.z1) * 0.5) : 9999;
    const nearRiver = waterDist < 120;
    const aboveRiver = Math.max(0, groundBase - WATER_SURFACE_LIFT);
    const district = districtOf(map.dist, Math.floor(cx), Math.floor(cy));
    const mx = (bounds.x0 + bounds.x1) * 0.5, mz = (bounds.z0 + bounds.z1) * 0.5;
    const index = contextIndex();
    // 山脊：四周的地面都比脚下低，楼就骑在一条脊上。
    // 直接读高程栅格，避免逐点插值地形拖慢构建。
    let onRidge = false;
    const heights = map.terrain && map.terrain.heightsMeters;
    const gw = map.grid ? map.grid.width : 0;
    if (heights && gw) {
      const cx = Math.floor((mx - WORLD_MIN_X) / CELL);
      const cz = Math.floor((mz - WORLD_MIN_Z) / CELL);
      const base = heights[cz * gw + cx];
      if (Number.isFinite(base)) {
        onRidge = true;
        for (let i = 0; i < 8; i++) {
          const a = (i / 8) * Math.PI * 2;
          const sx = Math.floor((mx + Math.cos(a) * 48 - WORLD_MIN_X) / CELL);
          const sz = Math.floor((mz + Math.sin(a) * 48 - WORLD_MIN_Z) / CELL);
          const h = heights[sz * gw + sx];
          if (!Number.isFinite(h) || h > base + 3) { onRidge = false; break; }
        }
      }
    }
    return {
      slope,
      groundRelief: relief,
      nearRiver,
      distanceToRiver: waterDist,
      heightAboveRiver: aboveRiver,
      districtId: district?.id ?? '',
      onSteepSlope: slope >= 0.32,
      terrace: Math.max(0, high - groundBase),
      distanceToRail: railDistance(mx, mz),
      crossesRail: !!passage,
      /* 补充信号：贴水的岸线、洪泛滩、山脊、老街核心、桥下、高架沿线、公园边 */
      nearWaterEdge: waterDist < 30,
      nearFloodPlain: aboveRiver < 12 && waterDist < 260,
      onRidge,
      nearHistoricCore: contextNear(index, 'historic', mx, mz, 4),
      elevatedRoad: contextNear(index, 'elevated', mx, mz, 1),
      nearPark: contextNear(index, 'parks', mx, mz, 2),
    };
  }

  /** 到最近轨道中心线的距离（米）。
   *
   * 轨道点有一万多条，而每栋楼都要问一次 —— 逐段线性扫是 O(楼数 × 点数)，
   * 实测占掉整城构建的 16% CPU。这里把线段按 120 m 的网格散列，
   * 查询只看查询点周围三格，代价降到常数级。
   */
  function railDistance(x, z) {
    let best = 9999;
    for (const seg of railSegmentsNear(x, z)) {
      const dx = seg.dx, dz = seg.dz;
      const ox = x - seg.ax, oz = z - seg.az;
      const t = clamp((ox * dx + oz * dz) / seg.len2, 0, 1);
      const d = Math.hypot(ox - dx * t, oz - dz * t);
      if (d < best) best = d;
      if (best <= 0.5) return best;
    }
    return best;
  }

  function addBuildingCollider(x0, z0, x1, z1, baseY, h) {
    if (x1 - x0 < 0.05 || z1 - z0 < 0.05) return;
    colliders.push({ x: (x0 + x1) / 2, z: (z0 + z1) / 2,
      hw: (x1 - x0) / 2, hd: (z1 - z0) / 2, h, baseY });
  }

  function addFootprintColliders(rings, baseY, roofY) {
    // The engine consumes boxes. Break at polygon vertices, then subdivide slanted edges.
    const cuts = new Set();
    const edges = [];
    for (const boundary of rings) {
      for (let i = 1; i < boundary.length; i++) {
        let [x0, z0] = boundary[i - 1], [x1, z1] = boundary[i];
        if (z0 === z1) continue;
        if (z0 > z1) {
          [x0, x1] = [x1, x0];
          [z0, z1] = [z1, z0];
        }
        cuts.add(z0);
        cuts.add(z1);
        edges.push({ x0, z0, z1, slope: (x1 - x0) / (z1 - z0) });
      }
    }
    const rows = [...cuts].sort((a, b) => a - b);
    const active = [], crossings = [];
    for (let row = 1; row < rows.length; row++) {
      const start = rows[row - 1], end = rows[row];
      const span = end - start;
      let sweep = 0;
      active.length = 0;
      for (const edge of edges) {
        if (edge.z0 > start || edge.z1 < end) continue;
        active.push(edge);
        sweep = Math.max(sweep, Math.abs(edge.slope) * span);
      }
      const steps = Math.max(1, Math.ceil(Math.min(span, sweep) / 1.6));
      for (let step = 0; step < steps; step++) {
        const z0 = start + span * step / steps, z1 = start + span * (step + 1) / steps;
        const z = (z0 + z1) * 0.5;
        crossings.length = 0;
        for (const edge of active) crossings.push(edge.x0 + (z - edge.z0) * edge.slope);
        crossings.sort((a, b) => a - b);
        for (let i = 1; i < crossings.length; i += 2) {
          addBuildingCollider(crossings[i - 1], z0, crossings[i], z1, baseY, roofY);
        }
      }
    }
  }

  function buildingStyle(building, height, hash) {
    const { kind, wallMaterial, use } = building;
    const commercial = COMMERCIAL.test(kind) || use === 'retail';
    if (wallMaterial === 'glass' || kind === 'office' || use === 'office' || (commercial && height > 32) ||
        (kind === 'yes' && height >= 70 && (hash & 3) !== 0) || building.minHeightMeters >= 40) return FACADE.glass;
    if (wallMaterial === 'brick') return FACADE.brick;
    if (/^(industrial|warehouse|transportation|train_station|hangar|roof|garage)$/.test(kind)) return FACADE.workshop;
    if (commercial) return FACADE.shop;
    if (height >= 23 || RESIDENTIAL.test(kind)) return hash % 6 ? FACADE.apartment : FACADE.plaster;
    return UNTAGGED_FACADES[hash & 3];
  }

  function facadeEdge(record, boundary, i) {
    const [x, z] = boundary[i - 1], [bx, bz] = boundary[i];
    const dx = bx - x, dz = bz - z, len = Math.hypot(dx, dz);
    if (len < 0.05) return null;
    const ux = dx / len, uz = dz / len;
    const bays = Math.max(1, Math.round(len / BAY_WIDTH[record.style]));
    return { x, z, bx, bz, len, ux, uz, nx: -uz, nz: ux, bays, uvStart: ((record.hash >>> 8) + i * 3) & 255 };
  }

  function buildingWall(builder, edge, y0, y1, u0, u1, v0, v1, lowColor, highColor, style) {
    const { x, z, bx, bz, nx, nz } = edge;
    const first = builder.count;
    builder.vertex(x, y0, z, nx, 0, nz, u0, v0, lowColor);
    builder.vertex(bx, y0, bz, nx, 0, nz, u1, v0, lowColor);
    builder.vertex(bx, y1, bz, nx, 0, nz, u1, v1, highColor);
    builder.vertex(x, y1, z, nx, 0, nz, u0, v1, highColor);
    builder.quad(first, first + 1, first + 2, first + 3);
    builder.styleFaces(first, style);
  }

  function addStationBand(builder, edge, passage, color) {
    const { x, z, bx, bz, len, uvStart, bays } = edge;
    const from = x * passage.nx + z * passage.nz;
    const advance = bx * passage.nx + bz * passage.nz - from;
    const { bottom, top } = passage;
    if (Math.abs(advance) < len * 0.28) {
      const glass = hexToLinear('#92a9b5');
      buildingWall(builder, edge, bottom, top, uvStart, uvStart + bays, 0, 2, glass, glass, FACADE.glass);
      return;
    }
    const a = clamp((passage.left - from) / advance, 0, 1), b = clamp((passage.right - from) / advance, 0, 1);
    for (const [start, end] of [[0, Math.min(a, b)], [Math.max(a, b), 1]]) {
      if ((end - start) * len < 0.05) continue;
      const section = { ...edge, x: lerp(x, bx, start), z: lerp(z, bz, start), bx: lerp(x, bx, end), bz: lerp(z, bz, end) };
      buildingWall(builder, section, bottom, top, start * len / 2.4, end * len / 2.4, 0, (top - bottom) / 2.4,
        color, color, FACADE.plinth);
    }
  }

  function addBuildingShell(builder, record) {
    if (record.landmark) {
      addChongqingLandmark(builder, record);
      return;
    }
    const { rings, base, wallBottom, eaveY, levels, hash, style, passage, floorHeight } = record;
    const palette = style === FACADE.glass ? GLASS_TINTS : WALL_PALETTE;
    const wallColor = hexToLinear(palette[hash % palette.length]);
    const foundation = wallColor.map((c) => c * 0.69);
    const lowWall = wallColor.map((c) => c * (style === FACADE.glass ? 0.89 : 0.83));
    const floorPhase = (hash >>> 19) & 127;
    for (const boundary of rings) {
      for (let i = 1; i < boundary.length; i++) {
        const edge = facadeEdge(record, boundary, i);
        if (!edge) continue;
        const { len, bays, uvStart } = edge, u1 = uvStart + bays, v1 = floorPhase + levels;
        if (wallBottom < base) {
          buildingWall(builder, edge, wallBottom, base, 0, len / 2.4, (wallBottom - base) / 2.4, 0,
            foundation, lowWall, FACADE.plinth);
        }
        if (!passage) {
          buildingWall(builder, edge, base, eaveY, uvStart, u1, floorPhase, v1, lowWall, wallColor, style);
          continue;
        }
        const lowerV = floorPhase + (passage.bottom - base) / floorHeight;
        const upperV = floorPhase + (passage.top - base) / floorHeight;
        buildingWall(builder, edge, base, passage.bottom, uvStart, u1, floorPhase, lowerV, lowWall, wallColor, style);
        buildingWall(builder, edge, passage.top, eaveY, uvStart, u1, upperV, v1, wallColor, wallColor, style);
        addStationBand(builder, edge, passage, lowWall);
      }
    }
    addBuildingRoof(builder, record);
    if (passage) {
      addBuildingRoof(builder, { ...record, roofY: passage.bottom, roof: null });
      addBuildingRoof(builder, record, passage.top);
    } else if (record.overhead) addBuildingRoof(builder, record, base);
  }

  /**
   * 重庆原型的特征几何（架空柱、挑檐、外廊、锯齿顶…）。
   *
   * 放在近景细节层而不是主体层：这些特征是站在街上看的东西，
   * 几百米外只是一层贴图立面。10674 栋楼每栋都生成一遍的话，
   * 光原型几何就要多出上百万三角面，而远处根本看不见。
   */
  function addArchetypeFeatures(builder, record) {
    if (!record.archetype) return 0;
    return buildArchetypeShell(builder, record, record.archetype);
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
    const { rings, bounds, height, roofY, hash, roof } = record;
    const width = bounds.x1 - bounds.x0, depth = bounds.z1 - bounds.z0;
    if (height < 4 || (!roof && Math.min(width, depth) < 4)) return;
    for (const boundary of rings) {
      for (let i = 1; i < boundary.length; i++) {
        const edge = facadeEdge(record, boundary, i);
        if (edge?.len >= 1.6) addRoofFascia(builder, edge, record.eaveY, !!roof);
      }
    }
    if (roof || height < 8 || width * depth < 70) return;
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

  function edgeLedge(builder, edge, at, out, y, width, height, hex) {
    edgePanel(builder, edge, at, out, y - height, width, height, hex);
    const x = edge.x + edge.ux * at, z = edge.z + edge.uz * at;
    const wx = width * edge.ux / 2, wz = width * edge.uz / 2;
    const color = hexToLinear(hex), ox = edge.nx * out, oz = edge.nz * out;
    const p = builder.vertex(x - wx + ox, y, z - wz + oz, 0, 1, 0, 0, 0, color);
    builder.vertex(x + wx + ox, y, z + wz + oz, 0, 1, 0, 0, 0, color);
    builder.vertex(x + wx, y, z + wz, 0, 1, 0, 0, 0, color);
    builder.vertex(x - wx, y, z - wz, 0, 1, 0, 0, 0, color);
    builder.quad(p, p + 1, p + 2, p + 3);
  }

  function addFacadeRelief(builder, record, edge, streetFacing) {
    const { style, eaveY, base, floorHeight, levels, building, hash } = record;
    const bayWidth = edge.len / edge.bays;
    const step = Math.max(1, Math.ceil(edge.bays / (quality === 'low' ? 4 : 7)));
    const phase = (hash >>> 19) & 3;
    const trim = style === FACADE.brick ? '#b4a08e' : style === FACADE.glass ? '#6c7779' : '#c2bcb0';
    for (let bay = 0; bay < edge.bays; bay += step) {
      const at = (bay + 0.5) * bayWidth;
      const x = edge.x + edge.ux * at, z = edge.z + edge.uz * at;
      const px = x + edge.nx * 0.52, pz = z + edge.nz * 0.52;
      if (footprintContains(px, pz, record.ring, record.holes) || occHits(px, pz, px, pz, 0.20, building)) continue;
      const ground = terrainHeightAtRaw(x, z);
      const first = Math.max(streetFacing ? 1 : 0, Math.floor((ground - base) / floorHeight));
      const top = Math.min(levels, first + (quality === 'low' ? 3 : style === FACADE.glass ? 4 : 5));
      for (let floor = first; floor < top; floor++) {
        const opening = facadeOpening(style, (edge.uvStart + bay) & 3, 3 - ((floor + phase) & 3));
        if (!opening) continue;
        const width = opening.width * bayWidth, openingHeight = opening.height * floorHeight;
        const sill = base + (floor + opening.sill) * floorHeight;
        if (sill < ground + 0.18 || sill + openingHeight + 0.18 >= eaveY) continue;
        const center = at + (opening.center - 0.5) * bayWidth;
        edgeLedge(builder, edge, center, 0.16, sill - 0.025, width + 0.23, 0.10, trim);
        edgeLedge(builder, edge, center, 0.105, sill + openingHeight + 0.12, width + 0.21, 0.095, trim);
        if (style === FACADE.glass) {
          edgePanel(builder, edge, center - width * 0.5, 0.107, sill, 0.072, openingHeight + 0.10, '#68787d');
        } else if (floor > 0 && ((hash + bay * 7 + floor * 9) & 7) <= 1) {
          edgeBox(builder, edge, center + width * 0.24, 0.19, sill - 0.28, 0.73, 0.52, 0.35, '#9da19b');
          for (let slot = 0; slot < 4; slot++) edgePanel(builder, edge, center + width * 0.24, 0.372, sill - 0.47 + slot * 0.085, 0.56, 0.038, '#596260');
        }
      }
    }
    if (style === FACADE.glass || edge.len < 5.5) return;
    const at = (hash & 1) ? 0.20 : edge.len - 0.20;
    const x = edge.x + edge.ux * at + edge.nx * 0.10, z = edge.z + edge.uz * at + edge.nz * 0.10;
    if (footprintContains(x + edge.nx * 0.14, z + edge.nz * 0.14, record.ring, record.holes) || occHits(x, z, x, z, 0.10, building)) return;
    const y = terrainHeightAtRaw(x, z) + 0.35, height = Math.min(eaveY - y, 15.0);
    if (height > 1) addCylinder(builder, x, y, z, 0.058, height, '#65716b', 5);
  }

  function addDoor(builder, edge, at, y, width, height, color) {
    edgeBox(builder, edge, at, 0.04, y + height * 0.5, width, height, 0.16, '#666661');
    edgePanel(builder, edge, at, 0.123, y + 0.06, width - 0.15, height - 0.12, color);
    edgePanel(builder, edge, at, 0.127, y + 0.06, 0.055, height - 0.12, '#777c79');
  }

  function addEntrance(builder, record, frontage, edge, at, width, shop) {
    const { hash, eaveY } = record;
    const x = edge.x + edge.ux * at, z = edge.z + edge.uz * at;
    const reach = Math.min(1.22, frontage.reach + 0.15);
    const pavement = terrainHeightAtRaw(x + edge.nx * reach, z + edge.nz * reach) + 0.09;
    const y = Math.max(frontage.ground + 0.12, pavement + 0.05);
    const rise = y - pavement;
    if (rise > 0.58 || y + 3.32 > eaveY) return;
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
    const { base, eaveY, levels, floorHeight, hash } = record;
    if (levels < 3 || floorHeight < 2.5 || edge.len < 6.5) return;
    const bays = Math.min(3, Math.max(1, Math.floor(edge.len / 4.4)));
    const span = Math.min(edge.len / bays - 1.2, 3.15);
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
        if (y + 2.3 > eaveY) break;
        if (y < ground + 2.25) continue;
        edgeBox(builder, edge, at, depth / 2 - 0.04, y - 0.1, span, 0.2, depth + 0.12, '#aaa69d');
        addDoor(builder, edge, at, y, 1.42, 2.15, '#48585d');
        for (const side of [-1, 1]) {
          const sideAt = at + side * (span / 2 - 0.05);
          edgeBox(builder, edge, sideAt, depth / 2, y + 0.42, 0.085, 0.84, depth, '#727d77');
        }
        edgeBox(builder, edge, at, depth - 0.04, y + 0.98, span, 0.065, 0.09, '#65716f');
        edgeLedge(builder, edge, at, depth + 0.025, y + 0.34, span, 0.24, '#a19988');
        for (let bar = -span * 0.38; bar < span * 0.49; bar += 0.29) {
          edgePanel(builder, edge, at + bar, depth, y + 0.32, 0.036, 0.65, '#697674');
        }
      }
    }
  }

  function addBuildingDetails(builder, record, streetIndex) {
    const { building, ring, height, hash, style, landmark, passage, overhead } = record;
    if (landmark || passage || overhead) return;
    addRoofDetails(builder, record);
    if (height < 4) return;
    const residential = RESIDENTIAL.test(building.kind) || (building.kind === 'yes' && style === FACADE.apartment);
    const shop = COMMERCIAL.test(building.kind) || building.use === 'retail' || (building.kind === 'yes' && hash % 4 === 0);
    let facade = null, balcony = null;
    const exposed = [];
    for (let i = 1; i < ring.length; i++) {
      const edge = facadeEdge(record, ring, i);
      if (!edge || edge.len < 3.1) continue;
      const { x, z, ux, uz, nx, nz, len } = edge;
      const frontX = x + ux * len * 0.5 + nx * 0.65, frontZ = z + uz * len * 0.5 + nz * 0.65;
      if (footprintContains(frontX, frontZ, ring, record.holes) || occHits(frontX, frontZ, frontX, frontZ, 0.28, building)) continue;
      exposed.push(edge);
      if (residential && len > (balcony?.len || 0)) balcony = edge;
      if (len > (facade?.len || 0) && streetFrontage(streetIndex, record, edge, len / 2)) facade = edge;
    }
    if (facade) addFacadeRelief(builder, record, facade, true);
    exposed.sort((a, b) => b.len - a.len);
    let remaining = facade ? (quality === 'low' ? 0 : 1) : quality === 'low' ? 1 : 2;
    for (const edge of exposed) {
      if (remaining === 0) break;
      if (edge === facade) continue;
      addFacadeRelief(builder, record, edge, false);
      if (--remaining === 0) break;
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

  function* collectLandcoverTrees(trees, key, x0, z0, x1, z1) {
    const planted = new Set();
    let work = 0;
    for (const { outer, holes, bounds, forest } of greenByChunk.get(key) || []) {
      const step = forest ? 17 : 27;
      const endX = Math.min(bounds.x1, x1) + 9, endZ = Math.min(bounds.z1, z1) + 9;
      for (let x = Math.ceil((Math.max(bounds.x0, x0) - 9) / step) * step; x <= endX; x += step) {
        for (let z = Math.ceil((Math.max(bounds.z0, z0) - 9) / step) * step; z <= endZ; z += step) {
          if (++work % 64 === 0) yield;
          const hash = Math.imul(x, 73856093) ^ Math.imul(z, 19349663);
          const patch = (Math.imul(Math.floor(x / 92), 733) ^ Math.imul(Math.floor(z / 92), 1619)) & 31;
          if ((hash >>> 8) % 100 >= (forest ? 53 + patch : 22 + patch / 3) || planted.has(hash)) continue;
          const px = x + ((hash >>> 3) % 19) - 9, pz = z + ((hash >>> 15) % 19) - 9;
          if (chunkKeyAtWorld(px, pz) !== key) continue;
          const k = cellIndexAtWorld(px, pz);
          if (map.cells[k] !== CELL_LAND || map.road[k] || occHits(px, pz, px, pz, 0.7)) continue;
          if (!footprintContains(px, pz, outer, holes)) continue;
          planted.add(hash);
          trees.push({ x: px, y: terrainHeightAtRaw(px, pz), z: pz, hash: hash >>> 0, kind: forest ? 2 : 1 });
        }
      }
    }
  }

  const bankGrasses = ['#526343', '#647348', '#697957'];
  const trailGrasses = ['#526942', '#748054', '#415b35', '#687244'];

  function addGrassClump(builder, x, y, z, radius, height, hash, tint, blades) {
    for (let leaf = 0; leaf < blades; leaf++) {
      const angle = (hash & 31) * 0.21 + leaf * 2.40;
      const dx = Math.cos(angle), dz = Math.sin(angle), base = builder.count;
      const width = radius * (0.28 + (leaf & 1) * 0.12);
      builder.vertex(x + dz * width, y - 0.03, z - dx * width, -dx, 0.6, -dz, 0, 0, tint);
      builder.vertex(x + dx * radius, y + height * (1 - leaf * 0.10), z + dz * radius, 0, 1, 0, 0, 0, tint);
      builder.vertex(x - dz * width, y - 0.03, z + dx * width, dx, 0.6, dz, 0, 0, tint);
      builder.triangle(base, base + 1, base + 2);
      builder.triangle(base, base + 2, base + 1);
    }
  }

  function addTrailShoulders(builder, { a, ux, uz, length, halfWidth }) {
    for (let d = 1.4; d < length; d += 2.3) {
      const x = a[0] + ux * d, z = a[1] + uz * d;
      const hash = (Math.imul(Math.round(x * 13), 73856093) ^ Math.imul(Math.round(z * 17), 19349663)) >>> 0;
      const side = hash & 1 ? -1 : 1;
      const offset = side * (halfWidth + 0.65 + ((hash >>> 8) & 15) * 0.20);
      const px = x - uz * offset, pz = z + ux * offset;
      const cell = cellIndexAtWorld(px, pz), cover = coverAt(cell);
      if ((cover !== LAND_COVER.forest && cover !== LAND_COVER.grass) || map.cells[cell] !== CELL_LAND
        || map.road[cell] || occHits(px, pz, px, pz, 0.5)) continue;
      const y = terrainHeightAtRaw(px, pz), radius = 0.22 + ((hash >>> 16) & 31) * 0.014;
      if ((hash & 7) === 2) {
        addCylinder(builder, px, y - 0.13, pz, radius, 0.20 + radius * 0.30, '#86806b', 5, radius * 0.53, true);
      } else {
        addGrassClump(builder, px, y, pz, radius, 0.24 + radius * 0.9, hash, hexToLinear(trailGrasses[(hash >>> 22) & 3]), 5);
      }
    }
  }

  function* addBankDetails(builder, key) {
    const cells = shoreCellsByChunk.get(key);
    if (!cells) return;
    let planted = 0, scanned = 0;
    const stones = ['#7b7565', '#8d8170', '#746d61', '#9a8d74'];
    for (const cell of cells) {
      if (++scanned % 32 === 0) yield;
      if (map.road[cell] || planted >= 130) continue;
      const cx = cell % MAP_W, cz = Math.floor(cell / MAP_W);
      for (let j = 0; j < 4; j++) {
        const hash = (Math.imul(cell ^ (j + 1) * 4373, 0x2c1b3c6d) ^ Math.imul(cell + j, 0x27d4eb2d)) >>> 0;
        const x = WORLD_MIN_X + (cx + (1 + (hash & 255)) / 257) * CELL;
        const z = WORLD_MIN_Z + (cz + (1 + ((hash >>> 8) & 255)) / 257) * CELL;
        const distance = shore.distance(x, z);
        if (distance < 2.5 || distance > 26 || shore.waterAt(x, z, cx, cz) !== false || occHits(x, z, x, z, 0.7)) continue;
        const y = terrainHeightAtRaw(x, z);
        if (y < WATER_SURFACE_LIFT + 0.15 || y > 16) continue;
        const radius = 0.23 + (hash >>> 24) / 530;
        if (coverAt(cell) !== LAND_COVER.developed && y < 4.2 && (hash & 3) !== 0) {
          const tint = hexToLinear(bankGrasses[(hash >>> 20) % bankGrasses.length]);
          addGrassClump(builder, x, y, z, radius, 0.48 + radius, hash, tint, 3);
        } else {
          addCylinder(builder, x, y - 0.17, z, radius, 0.25 + radius * 0.35,
            stones[(hash >>> 22) % stones.length], 5, radius * 0.48, true);
        }
        planted++;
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
    chunkGroup.matrixAutoUpdate = false;
    chunk = { cx, cy, cx0, cy0, cx1, cy1, group: chunkGroup, meshes: {}, lamps: [], ready: false, detailed: false };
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

  function installChunkMesh(chunk, name, geo, indexBounds, viewDistance, material) {
    if (name === 'ground') setTerrainCovered(chunkIndex(chunk.cx, chunk.cy), true);
    removeChunkMesh(chunk, name);
    const mesh = new THREE.Mesh(geo, material || chunkMaterials[name]);
    mesh.name = `${name === 'building' ? 'Buildings' : name}#${chunk.cx},${chunk.cy}`;
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = quality !== 'low' && castsChunkShadow(name);
    mesh.receiveShadow = true;
    if (indexBounds) cullChunkMesh(mesh, indexBounds, viewDistance);
    chunk.meshes[name] = mesh;
    chunk.group.add(mesh);
    const site = sitesByChunk.get(chunkIndex(chunk.cx, chunk.cy));
    if (name === 'prop' && site) landmarks[site.id].mesh = mesh;
    if (mesh.castShadow && nearShadow(chunk)) sun.shadow.needsUpdate = true;
  }

  function* buildChunkMesh(chunk, name, builder, material) {
    const geometry = yield* builder.buildSteps();
    if (!geometry) return false;
    const viewDistance = name === 'details' ? DETAIL_VIEW_DISTANCE : 0;
    const bounds = yield* buildIndexBounds(geometry, viewDistance > 0);
    installChunkMesh(chunk, name, geometry, bounds, viewDistance, material);
    return true;
  }

  function castsChunkShadow(name) {
    return name === 'building' || name === 'prop' || name === 'details';
  }

  function nearShadow(chunk) {
    const x = WORLD_MIN_X + chunk.cx0 * CELL, z = WORLD_MIN_Z + chunk.cy0 * CELL;
    return shadowFocus.x > x - 100 && shadowFocus.x < x + CHUNK_SIZE + 100
      && shadowFocus.z > z - 100 && shadowFocus.z < z + CHUNK_SIZE + 100;
  }

  function* prepareGround(chunk) {
    if (!chunk.groundBuilder) {
      chunk.groundBuilder = new GeoBuilder(true, 'ground');
      chunk.groundSteps = addTerrainChunk(chunk.groundBuilder, chunk.cx0, chunk.cy0, chunk.cx1, chunk.cy1);
    }
    while (chunk.groundSteps) {
      if (chunk.groundSteps.next().done) chunk.groundSteps = null;
      else yield;
    }
    return chunk.groundBuilder;
  }

  function* showTerrain(key) {
    const chunk = getOrCreateChunk(key);
    const builder = yield* prepareGround(chunk);
    yield* buildChunkMesh(chunk, 'ground', builder);
    chunk.terrainReady = true;
  }

  function* buildChunk(key) {
    const chunk = getOrCreateChunk(key);
    const { cx0, cy0, cx1, cy1 } = chunk;
    /* 近景块：玩家身边一圈。原型的特征几何只在这里生成。
       距离用块中心算，和流式加载的半径判定同一套尺度。 */
    const nearDetail = Math.hypot(
      WORLD_MIN_X + (chunk.cx + 0.5) * CHUNK_SIZE - playerPos.x,
      WORLD_MIN_Z + (chunk.cy + 0.5) * CHUNK_SIZE - playerPos.z,
    ) < CHUNK_SIZE * 1.5;
    const builders = {
      ground: yield* prepareGround(chunk),
      road: new GeoBuilder(true, 'road'), building: new GeoBuilder(true, 'building', true), prop: new GeoBuilder(false),
    };
    const site = sitesByChunk.get(key);
    if (site) yield* buildSite(site, builders);
    let work = 0;
    const roads = roadsByChunk.get(key) || [];
    for (const { road, a, b, along, embankment, stair, type } of roads) {
      if (stair) {
        /* OSM 标了 steps 的真实梯坎由 hillside-stairs 系统负责（它按地形高差反推踏步）。
           这一段直接跳过，道路类型配方不会再叠一层踏步，两套系统空间上互斥。 */
        addHillsideFlight(builders.ground, stair);
        addTrailShoulders(builders.prop, stair);
        if (++work % 24 === 0) yield;
        continue;
      }
      if (embankment) {
        addEmbankmentDeck(builders, road, embankment);
        if (++work % 24 === 0) yield;
        continue;
      }
      const recipe = ROAD_TYPE_BY_ID.get(type) || ROAD_TYPE_BY_ID.get('service_alley');
      const width = roadWidthFor(road);
      const profiled = isStoryBridgeRoad(road);
      const heightAt = profiled
        ? (x, z) => storyBridgeHeightAt(map, x, z, sampleTerrainHeight, road.id) ?? terrainHeightAtRaw(x, z)
        : road.bridge ? bridgeHeightAt : terrainHeightAtRaw;
      const walk = profiled || road.bridge ? 0 : sidewalkWidth(road, width);
      const trail = TRAIL_TYPES.has(type);
      // 一条 OSM 线段可能长过几百米：按 24 m 折点切开，路面/人行道才能贴住分级后的地形，
      // 否则单块四边形会用两端高程插值，在坡上翘成浮板。梯坎街按 3 m 一段，才能起出真实踏步。
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const naturalPath = !road.bridge && !road.tunnel && trail;
      const byWater = naturalPath && (shore?.distance((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5) ?? RIVER_DISTANCE_SPAN) < 45;
      const pieceLen = type === 'stepped_street' || type === 'hill_path' ? 3 : 24;
      const steps = road.bridge || road.tunnel ? 1 : Math.max(1, Math.ceil(segLen / (byWater ? 6 : pieceLen)));
      const surfaceAt = (x, z) => heightAt(x, z) + ROAD_LIFT;
      const groundAt = (x, z) => terrainHeightAtRaw(x, z);
      for (let k = 0; k < steps; k++) {
        const t0 = k / steps, t1 = (k + 1) / steps;
        const pa = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
        const pb = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
        if (naturalPath) {
          const x = (pa[0] + pb[0]) * 0.5, z = (pa[1] + pb[1]) * 0.5;
          const cell = cellIndexAtWorld(x, z);
          if (shore && (map.cells[cell] !== CELL_LAND || shore.fineCells.has(cell)) && shore.containsWater(x, z)) continue;
        }
        const flags = pieceFlags(pa, pb, type);
        const ctx = {
          road, type, width, walkWidth: walk, flags, builders,
          a: pa, b: pb,
          along: along + segLen * t0,
          pieceLength: segLen / steps,
          pavement(from, to, opts) {
            const w = opts.width ?? width;
            if (trail) {
              addRoadRibbon(builders.ground, from, to, w, opts.tone, 0.055, road, heightAt);
            } else {
              addRoadRibbon(builders.road, from, to, w, opts.tone, ROAD_LIFT, road, heightAt, ctx.along);
            }
          },
          sidewalk(from, to, opts) {
            if (!opts.walk) return;
            addSidewalkRibbons(builders.ground, from, to, opts.width, opts.walk, '#7c7f82', opts.offset || 0);
          },
          greenStrip(from, to, w) {
            const c = { builder: builders.ground, surfaceAt, groundAt };
            emitGreenStrip(c, from, to, w, 1);
            emitGreenStrip(c, from, to, w, -1);
          },
          pathEdge(from, to, w) {
            const c = { builder: builders.ground, surfaceAt, groundAt };
            emitPathEdge(c, from, to, w, 1);
            emitPathEdge(c, from, to, w, -1);
          },
          awning(from, to) {
            /* 雨棚每 16 m 一座：位置由里程决定，同一条路每次生成都一样 */
            const start = Math.floor(ctx.along / 16) * 16;
            if (start < ctx.along - 1e-6 || start >= ctx.along + ctx.pieceLength) return;
            const dx = to[0] - from[0], dz = to[1] - from[1];
            const len = Math.hypot(dx, dz) || 1;
            const ux = dx / len, uz = dz / len;
            const off = width / 2 + 1.4;
            emitAwning({ builder: builders.prop, surfaceAt },
              from[0] - uz * off, from[1] + ux * off, ux, uz);
          },
          autoMedian(from, to) {
            const plan = medianPlan(road, width);
            if (!plan) return;
            emitMedian({ builder: builders.road, surfaceAt }, from, to, plan);
          },
          curb(from, to, w) {
            const c = { builder: builders.ground, surfaceAt, groundAt, walkRise: WALK_LIFT_LOCAL - ROAD_LIFT };
            emitCurb(c, from, to, w, 1);
            emitCurb(c, from, to, w, -1);
          },
          median(from, to, plan) {
            emitMedian({ builder: builders.road, surfaceAt }, from, to, plan);
          },
          guardRail(from, to, offset, side) {
            emitGuardRail({ builder: builders.prop, surfaceAt }, from, to, offset, side);
          },
          retainingWall(from, to, w, side) {
            emitRetainingWall({ builder: builders.ground, surfaceAt, groundAt }, from, to, w, side);
          },
          steps(from, to, halfWidth) {
            emitSteps({ builder: builders.ground, surfaceAt, groundAt }, from, to, halfWidth);
          },
          handrail(from, to, offset, height) {
            emitHandrail({ builder: builders.prop, surfaceAt }, from, to, offset, height);
          },
          portalFrame(from, to, w, h) {
            emitPortalFrame({ builder: builders.ground, surfaceAt }, from, to, w, h);
          },
          busStop(x, z, dx, dz) {
            emitBusStop({ builder: builders.prop, surfaceAt }, x, z, dx, dz);
          },
          lightMast(from, to) {
            /* 高杆灯每 45 m 一根：位置由里程决定，同一条路每次生成都一样 */
            const start = Math.floor(ctx.along / 45) * 45;
            if (start < ctx.along - 1e-6 || start >= ctx.along + ctx.pieceLength) return;
            const dx = to[0] - from[0], dz = to[1] - from[1];
            const len = Math.hypot(dx, dz) || 1;
            const ux = dx / len, uz = dz / len;
            const off = width / 2 + 1.4;
            emitLightMast({ builder: builders.prop, surfaceAt },
              from[0] - uz * off, from[1] + ux * off, ux, uz);
          },
        };
        recipe.build(ctx);
        if (profiled) addStoryBridgeDetails(builders.prop, road, pa, pb, width, heightAt);
        else if (!trail) addRetainingWall(builders.ground, pa, pb, width, walk, road);
        if (++work % 8 === 0) yield;
      }
    }
    // 路口：斑马线 + 停止线 + 路口连接面（进口道裁到路口边界后，中心补一块整体铺装）
    for (const j of junctionByChunk.get(key) || []) {
      addCrosswalks(builders.road, j);
      if (j.face) {
        emitJunctionFace({
          builder: builders.road,
          surfaceAt: (x, z) => terrainHeightAtRaw(x, z) + ROAD_LIFT,
          tone: j.tone,
        }, j.face);
      }
      if (++work % 24 === 0) yield;
    }
    const trees = [];
    for (const { x, z, hash } of streetTreesByChunk.get(key) || []) {
      trees.push({ x, y: terrainHeightAtRaw(x, z), z, hash, kind: (hash >>> 9) % 4 ? 0 : 1 });
      if (++work % 24 === 0) yield;
    }
    // 架空线：电线杆 + 两根带垂度的导线
    for (const p of polesByChunk.get(key) || []) {
      addPole(builders.prop, p);
      if (++work % 24 === 0) yield;
    }
    // 候车亭：只在主干道上、且只在该路有名字（= 公交线路）时出现
    for (const stop of busStopsByChunk.get(key) || []) {
      emitBusStop({ builder: builders.prop, surfaceAt: (x, z) => terrainHeightAtRaw(x, z) + ROAD_LIFT },
        stop.px, stop.pz, stop.ux, stop.uz);
      if (++work % 24 === 0) yield;
    }
    // 铁路：地面线铺道砟 + 钢轨，高架线出箱梁 + 支柱
    for (const { line, a, b, grade } of railByChunk.get(key) || []) {
      if (grade) {
        addRailSegment(builders.prop, a, b, line, grade);
        if (++work % 12 === 0) yield;
        continue;
      }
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
      addBuildingShell(builders.building, record);
      /* 原型的特征几何（架空柱、挑檐、外廊、锯齿顶…）只在近景生成：
         这些是站在街上看的东西，几百米外只是一层贴图立面。
         10674 栋楼每栋都生成一遍的话，光原型几何就要多出上百万
         三角面，而远处根本看不见。 */
      if (nearDetail) addArchetypeFeatures(builders.building, record);
      if (++work % 24 === 0) yield;
    }
    /* 地形立体表达：挡墙 / 梯坎 / 台地 / 岸壁。
       全部是叠在既有高度场之上的装饰几何，terrainHeightAt 的语义不变。 */
    const craftOut = craft.chunkCraft(cx0, cy0, cx1, cy1, buildingsByChunk.get(key) || []);
    for (const wall of craftOut.walls) appendCraftQuads(builders.ground, wall.quads);
    for (const terrace of craftOut.terraces) appendCraftQuads(builders.ground, terrace.quads);
    for (const bank of craftOut.banks) appendCraftQuads(builders.ground, bank.quads);
    for (const flight of craftOut.stairs) {
      addHillsideFlight(builders.ground, flight);
      addTrailShoulders(builders.prop, flight);
    }
    yield* collectLandcoverTrees(trees, key, WORLD_MIN_X + cx0 * CELL, WORLD_MIN_Z + cy0 * CELL,
      WORLD_MIN_X + (cx1 + 1) * CELL, WORLD_MIN_Z + (cy1 + 1) * CELL);
    yield* addBankDetails(builders.prop, key);
// 路灯：按道路类型配置间距与高度，只在当前块内
    const lamps = [];
    for (const { road, a, b, type, along } of roads) {
      if (++work % 48 === 0) yield;
      if (road.tunnel || road.bridge || road.layer) continue;
      const recipe = ROAD_TYPE_BY_ID.get(type);
      if (!recipe?.lamp) continue;
      const spacing = recipe.lampSpacing || 70;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < spacing * 0.5) continue;
      const nx = -dz / len, nz = dx / len;
      /* 灯按「沿路里程」排布：圆角之后一条路被切成很多短段，
         每段各自从头起算会在每个段头都立一盏灯。 */
      const first = Math.ceil((along + spacing * 0.3) / spacing) * spacing - along;
      for (let d = first; d < len; d += spacing) {
        const setback = roadWidthFor(road) / 2 + 1.2;
        const x = a[0] + dx * (d / len) + nx * setback;
        const z = a[1] + dz * (d / len) + nz * setback;
        if (occHits(x, z, x, z, 0.3)) continue;
        const y = terrainHeightAt(x, z) + WALK_LIFT_LOCAL;
        addCylinder(builders.prop, x, y, z, 0.16, 6.2, '#8d9298', 5);
        addBox(builders.prop, x - nx * 0.75, y + 6.14, z - nz * 0.75,
          1.6, 0.12, 0.12, '#8d9298', 1, nx, nz);
        addBox(builders.prop, x - nx * 1.5, y + 6.02, z - nz * 1.5, 0.64, 0.14, 0.38, '#ffdca0', 1, nx, nz);
        lamps.push({ x, y: sampleSurfaceHeight(map, x, z), z, alongX: Math.abs(dx) > Math.abs(dz) });
      }
    }
    for (const name of Object.keys(builders)) {
      const builder = builders[name];
      let installed = false;
      // A terrain job may have already installed these exact triangles.
      if (name !== 'ground' || chunk.meshes.ground?.geometry.index.count !== builder.indexCount) {
        installed = yield* buildChunkMesh(chunk, name, builder);
      }
      builders[name] = null;
      if (name === 'ground') {
        chunk.groundBuilder = null;
        chunk.terrainReady = true;
      }
      if (name === 'prop') chunk.lamps = lamps;
      yield installed;
    }
    vegetation.setChunk(key, trees);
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
          if (road.bridge || road.tunnel || road.layer || !FRONTAGE_ROADS.has(road.highway)) continue;
          const dx = b[0] - a[0], dz = b[1] - a[1];
          const len = Math.hypot(dx, dz);
          if (len < 1.2) continue;
          const width = roadWidthFor(road);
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
    /* 细节层照旧用顶点色材质：门、窗、空调机这些小件有自己的颜色，
       不能被立面贴图盖成窗格。 */
    const builder = new GeoBuilder(false);
    for (const record of buildings) {
      addBuildingDetails(builder, record, streetIndex);
      if (++work % 4 === 0) yield;
    }
    yield* buildChunkMesh(chunk, 'details', builder);
    chunk.detailed = true;
  }

  function disposeChunk(key) {
    const chunk = chunkGroups.get(key);
    vegetation.removeChunk(key);
    if (chunk.meshes.ground && !disposed) setTerrainCovered(key, false);
    for (const name of Object.keys(chunk.meshes)) removeChunkMesh(chunk, name);
    group.remove(chunk.group);
    chunkGroups.delete(key);
  }

  /* ---------------- 流式加载 ---------------- */
  const deferChunks = opts.deferChunks === true;
  const trackedPlayer = opts.playerPos || opts.player;
  const playerPos = { ...START_WORLD };
  let lastChunk = -1;
  let lastNearStart = -1, lastNearEnd = -1;
  let disposed = false;
  let queue = [];
  const evictions = new Set();
  let vegetationFirst = false;

  function readPlayerPosition() {
    if (!Number.isFinite(trackedPlayer?.x) || !Number.isFinite(trackedPlayer?.z)) return;
    playerPos.x = trackedPlayer.x;
    playerPos.z = trackedPlayer.z;
  }
  function evictChunk(key) {
    evictions.delete(key);
    disposeChunk(key);
  }

  function refreshChunks(force = false, bootstrap = false) {
    const { cx, cy } = chunkOfWorld(playerPos.x, playerPos.z);
    const key = chunkIndex(cx, cy);
    const first = chunkOfWorld(playerPos.x - TERRAIN_LOOKAHEAD, playerPos.z - TERRAIN_LOOKAHEAD);
    const last = chunkOfWorld(playerPos.x + TERRAIN_LOOKAHEAD, playerPos.z + TERRAIN_LOOKAHEAD);
    const nearStart = chunkIndex(first.cx, first.cy), nearEnd = chunkIndex(last.cx, last.cy);
    if (!force && key === lastChunk && nearStart === lastNearStart && nearEnd === lastNearEnd) return;
    lastNearStart = nearStart;
    lastNearEnd = nearEnd;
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
      if (!target) {
        evictions.add(k);
        continue;
      }
      evictions.delete(k);
      if (!target.detailed && chunk.detailed) {
        if (chunk.meshes.details && nearShadow(chunk)) sun.shadow.needsUpdate = true;
        removeChunkMesh(chunk, 'details');
        chunk.detailed = false;
      }
    }
    const pending = new Map(queue.map((job) => [job.id, job]));
    queue = [];
    function enqueue(k, type, offset) {
      const id = k * 3 + offset;
      queue.push(pending.get(id) || { id, key: k, type });
    }
    if (deferChunks) {
      // Prepare upcoming ground ahead of shell/detail work while the coarse mesh covers the gap.
      for (let y = first.cy; y <= last.cy; y++) {
        for (let x = first.cx; x <= last.cx; x++) {
          const k = chunkIndex(x, y);
          if (!(bootstrap && k === key) && !chunkGroups.get(k)?.terrainReady) enqueue(k, 'terrain', 0);
        }
      }
    }
    const ordered = [...wanted.values()].sort((a, b) => a.distance - b.distance);
    for (const target of ordered) {
      const k = target.key, chunk = chunkGroups.get(k);
      if (!chunk?.ready) enqueue(k, 'shell', 1);
      if (target.detailed && !chunk?.detailed) enqueue(k, 'detail', 2);
    }
    if (!deferChunks) {
      for (const k of evictions) evictChunk(k);
      while (queue.length) advanceChunkJob();
    } else if (bootstrap) {
      while (queue[0]?.type === 'terrain') advanceChunkJob();
      while (queue[0]?.key === key && queue[0].type === 'shell') advanceChunkJob();
    }
    if (bootstrap || !deferChunks) {
      syncVegetation();
      refreshDistantTerrain();
    }
  }

  function advanceChunkJob() {
    const job = queue[0];
    if (!job.iterator) {
      switch (job.type) {
        case 'terrain': job.iterator = showTerrain(job.key); break;
        case 'shell': job.iterator = buildChunk(job.key); break;
        case 'detail': job.iterator = buildDetailChunk(job.key); break;
      }
    }
    const { done, value } = job.iterator.next();
    if (done) queue.shift();
    return done || value === true;
  }

  function syncVegetation(camera, deadline) {
    const published = vegetation.sync(playerPos.x, playerPos.z, quality, camera, deadline);
    if (published && quality !== 'low') sun.shadow.needsUpdate = true;
    return published !== undefined;
  }

  function streamGeometry(deadline) {
    for (let step = 0; queue.length && step < 24 && performance.now() < deadline; step++) {
      if (advanceChunkJob()) return true;
    }
    return false;
  }

  function streamFrame(camera, frameDeadline = Infinity) {
    if (!deferChunks || disposed) return;
    const now = performance.now();
    const deadline = Math.max(now + STREAM_MIN_MS, Math.min(frameDeadline, now + STREAM_BUDGET_MS));
    readPlayerPosition();
    refreshChunks();
    const terrainFirst = queue[0]?.type === 'terrain';
    if (!terrainFirst && evictions.size && performance.now() < deadline) {
      evictChunk(evictions.values().next().value);
    }
    // Let each render pick up one mesh or tree batch. Prioritize approaching ground.
    const treesFirst = !terrainFirst && vegetationFirst;
    if (treesFirst && syncVegetation(camera, deadline)) vegetationFirst = false;
    else if (streamGeometry(deadline)) vegetationFirst = true;
    else if (!treesFirst && syncVegetation(camera, deadline)) vegetationFirst = false;
    refreshDistantTerrain();
  }

  function queryLampSpots(x, z, range, out) {
    out.length = 0;
    const { cx, cy } = chunkOfWorld(x, z);
    const radius = Math.ceil(range / CHUNK_SIZE);
    const limit = range * range;
    // 灯柱在人行道侧，可能略微越过其道路所属块的边界。
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const tx = cx + dx, ty = cy + dy;
        if (tx < 0 || tx >= CHUNK_COLS || ty < 0 || ty >= CHUNK_ROWS) continue;
        const chunk = chunkGroups.get(chunkIndex(tx, ty));
        if (!chunk) continue;
        for (const lamp of chunk.lamps) {
          if ((lamp.x - x) ** 2 + (lamp.z - z) ** 2 < limit) out.push(lamp);
        }
      }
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
    facadeMaterial.setNight(0.73 * clamp((1.75 - k.sun) / 0.95, 0, 1) * (1 - blackout));
    river?.setLighting({ skyColor: sky.skyHor, sunColor: sky.sun, sunDirection: _sunDir,
      day: clamp((k.sun - 0.68) / 1.6, 0, 1), rain: wetState });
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
  const distantTerrain = buildDistantTerrain();
  readPlayerPosition();
  shadowFocus.set(playerPos.x, 0, playerPos.z);
  sky.position.copy(shadowFocus);
  sun.target.position.set(playerPos.x, 0, playerPos.z);
  applyDaylight(curTime);
  sun.shadow.needsUpdate = true;
  refreshChunks(true, true);

  function update(dt, timeOfDay) {
    if (disposed) return;
    river?.advance(dt);
    vegetation.advance(dt);
    blackout += (blackoutTarget - blackout) * Math.min(1, dt * 2.5);
    readPlayerPosition();
    updateShadows(playerPos.x, playerPos.z);
    if (!deferChunks || dt === 0) refreshChunks();
    if (deferChunks && dt === 0) {
      for (const key of evictions) evictChunk(key);
      while (queue[0]?.type === 'terrain') advanceChunkJob();
      refreshDistantTerrain();
    }
    sky.position.set(playerPos.x, 0, playerPos.z);
    if (Math.abs(timeOfDay - curTime) > 0.01 || blackout > 0.001) applyDaylight(timeOfDay);
  }

  function setQuality(q) {
    if (disposed || quality === q) return;
    if ((quality === 'low') !== (q === 'low')) {
      queue = queue.filter((job) => job.type !== 'detail');
      for (const chunk of chunkGroups.values()) {
        removeChunkMesh(chunk, 'details');
        chunk.detailed = false;
      }
    }
    quality = q;
    sun.castShadow = q !== 'low';
    sun.shadow.mapSize.setScalar(q === 'high' ? 2048 : 1024);
    // 阴影贴图是手动驱动的（autoUpdate = false）。释放后必须置 needsUpdate，
    // 否则这一帧起所有接收者都采样空贴图，整屏变成黑色硬边阴影。
    if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    sun.shadow.needsUpdate = true;
    chunkMaterials.building = q === 'low' ? facadeMaterial.lowMaterial : matBuilding;
    readPlayerPosition();
    refreshChunks(true);
    for (const chunk of chunkGroups.values()) {
      for (const [name, mesh] of Object.entries(chunk.meshes)) {
        mesh.castShadow = q !== 'low' && castsChunkShadow(name);
        if (name === 'building') mesh.material = chunkMaterials.building;
      }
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
    vegetation.dispose();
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
    railNetwork,
    buildingHeights,
    randomRoadPoint,
    update,
    streamFrame,
    dispose,
    setQuality,
    setBlackout: (on) => { blackoutTarget = on ? 1 : 0; },
    queryLampSpots,
    get lampSpots() {
      const lamps = [];
      for (const chunk of chunkGroups.values()) lamps.push(...chunk.lamps);
      return lamps;
    },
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
      get lamps() {
        let count = 0;
        for (const chunk of chunkGroups.values()) count += chunk.lamps.length;
        return count;
      },
    },
    streetDetail: { facade: {}, roof: 0, furniture: {} },
    traffic: { density: 0.6, spawnInterval: 2.4 },
    source: 'osm',
    craftStats: { craft: craft.stats },
  };
}
