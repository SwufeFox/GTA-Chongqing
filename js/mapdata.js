/* ============================================================
   mapdata.js — 真实重庆中心城区地图（OSM + SRTM 离线快照）
   ------------------------------------------------------------
   数据源：assets/maps/chongqing-central.js
     · 矢量：OpenStreetMap（ODbL-1.0），道路 / 建筑 / 水系 / 绿地 / POI
     · 高程：USGS SRTM 1 arc-second，河流参考基准面
     · 投影：WGS84 UTM 48N（EPSG:32648），原点为解放碑
   世界坐标：x = easting − 原点 easting，z = 原点 northing − northing
   栅格仍是 30 m，row 0 在北边缘；所有渲染、碰撞、寻路共用同一份数据。
   ============================================================ */

import { MAP_DATA } from '../assets/maps/chongqing-central.js';

export { MAP_DATA };

export const MAP_W = MAP_DATA.grid.width;
export const MAP_H = MAP_DATA.grid.height;
export const CELL = MAP_DATA.grid.cellMeters;

/** 世界坐标范围（米）。x 向东，z 向南。 */
export const WORLD_MIN_X = MAP_DATA.bounds.minEastingMeters - MAP_DATA.origin.eastingMeters;
export const WORLD_MAX_X = MAP_DATA.bounds.maxEastingMeters - MAP_DATA.origin.eastingMeters;
export const WORLD_MIN_Z = MAP_DATA.origin.northingMeters - MAP_DATA.bounds.maxNorthingMeters;
export const WORLD_MAX_Z = MAP_DATA.origin.northingMeters - MAP_DATA.bounds.minNorthingMeters;
export const WORLD_W = WORLD_MAX_X - WORLD_MIN_X;
export const WORLD_H = WORLD_MAX_Z - WORLD_MIN_Z;

export const CELL_WATER = 0;
export const CELL_LAND = 1;
export const CELL_BRIDGE = 2;

/** 一格最多能爬上的高度（米） */
export const MAX_CLIMB = 4.5;
/** 挡土墙高差阈值（米） */
export const WALL_STEP = 6.0;

/* ============================================================
   区域样式
   ------------------------------------------------------------
   OSM 提供边界，游戏提供视觉风格。每个 id 必须有样式；未知 id 用中性默认值。
   ============================================================ */

const DISTRICT_STYLE = {
  yuzhong: {
    name: '渝中母城', en: 'YUZHONG',
    fill: '#231d2b', wall: ['#7a708a', '#685f78', '#5a5268'], roof: '#342c3e',
    neon: '#ff2e88', accent: '#3df0ff', rx: 3, ry: 3,
    hMin: 18, hMax: 110, density: 0.9, palms: 0, glassy: 0.7, dense: true,
  },
  guanyinqiao: {
    name: '观音桥', en: 'GUANYINQIAO',
    fill: '#24202e', wall: ['#827496', '#706482', '#5f556e'], roof: '#373046',
    neon: '#ff6bd6', accent: '#ffd23d', rx: 4, ry: 3,
    hMin: 18, hMax: 82, density: 0.88, palms: 0.1, glassy: 0.6, dense: true,
  },
  jiefangbei: {
    name: '解放碑', en: 'JIEFANGBEI',
    fill: '#2b2236', wall: ['#8b7f9e', '#786d8a', '#665d78'], roof: '#3c324a',
    neon: '#ffd23d', accent: '#ff2e88', rx: 3, ry: 2,
    hMin: 45, hMax: 165, density: 0.95, palms: 0, glassy: 0.9, dense: true,
  },
  chaotianmen: {
    name: '朝天门', en: 'CHAOTIANMEN',
    fill: '#261e2a', wall: ['#8c7a8e', '#77687a', '#645868'], roof: '#362b3c',
    neon: '#ff8a3d', accent: '#3df0ff', rx: 3, ry: 3,
    hMin: 14, hMax: 70, density: 0.86, palms: 0, glassy: 0.6, docks: true,
  },
  hongyadong: {
    name: '洪崖洞', en: 'HONGYADONG',
    fill: '#2a1d22', wall: ['#a87664', '#916455', '#7c5548'], roof: '#4d322c',
    neon: '#ff6bd6', accent: '#ffb43d', rx: 3, ry: 2,
    hMin: 8, hMax: 30, density: 0.92, palms: 0, stilt: true,
  },
  liziba: {
    name: '李子坝', en: 'LIZIBA',
    fill: '#221e2b', wall: ['#74708a', '#636078', '#545266'], roof: '#312c3e',
    neon: '#3df0ff', accent: '#8bff6b', rx: 3, ry: 3,
    hMin: 14, hMax: 62, density: 0.8, palms: 0, glassy: 0.5,
  },
  nanan: {
    name: '南岸', en: 'NANAN',
    fill: '#1e2623', wall: ['#647c74', '#566b64', '#4a5c56'], roof: '#2d3936',
    neon: '#8bff6b', accent: '#3df0ff', rx: 5, ry: 4,
    hMin: 8, hMax: 38, density: 0.62, palms: 0.25, slope: true,
  },
  nanshan: {
    name: '南山', en: 'NANSHAN',
    fill: '#1c2421', wall: ['#5c706a', '#4f615b', '#43524d'], roof: '#283431',
    neon: '#ff8ad8', accent: '#ffb43d', rx: 6, ry: 6,
    hMin: 5, hMax: 18, density: 0.32, palms: 0.5, slope: true,
  },
  jiulongpo: {
    name: '九龙坡', en: 'JIULONGPO',
    fill: '#24211c', wall: ['#857c66', '#726a58', '#605a4b'], roof: '#3a352c',
    neon: '#ffd23d', accent: '#ff8a3d', rx: 5, ry: 4,
    hMin: 7, hMax: 30, density: 0.72, palms: 0.15, industrial: true,
  },
  shapingba: {
    name: '沙坪坝', en: 'SHAPINGBA',
    fill: '#231f2b', wall: ['#7d7394', '#6b627f', '#5a526c'], roof: '#342c40',
    neon: '#c07bff', accent: '#3df0ff', rx: 4, ry: 4,
    hMin: 10, hMax: 52, density: 0.74, palms: 0.2, campus: true,
  },
  nanping: {
    name: '南坪', en: 'NANPING',
    fill: '#22242b', wall: ['#71808c', '#606e7a', '#516069'], roof: '#30343d',
    neon: '#3df0ff', accent: '#ffd23d', rx: 4, ry: 3,
    hMin: 10, hMax: 62, density: 0.8, palms: 0.12, glassy: 0.35,
  },
  lianglu: {
    name: '两路', en: 'LIANGLU',
    fill: '#1d2229', wall: ['#667785', '#586773', '#4b5762'], roof: '#293138',
    neon: '#3df0ff', accent: '#ff2e88', rx: 7, ry: 6,
    hMin: 5, hMax: 28, density: 0.42, palms: 0.12, airfield: true,
  },
  shuangfengqiao: {
    name: '双凤桥', en: 'SHUANGFENGQIAO',
    fill: '#1d2229', wall: ['#667785', '#586773', '#4b5762'], roof: '#293138',
    neon: '#3df0ff', accent: '#ff2e88', rx: 7, ry: 6,
    hMin: 5, hMax: 28, density: 0.42, palms: 0.12, airfield: true,
  },
};
const DEFAULT_STYLE = {
  name: '重庆', en: 'CHONGQING',
  fill: '#22252c', wall: ['#707887', '#5f6774', '#505864'], roof: '#30343c',
  neon: '#3df0ff', accent: '#ff2e88', rx: 5, ry: 5,
  hMin: 8, hMax: 40, density: 0.55, palms: 0.08,
};

function districtRect(district) {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const polygon of district.polygons) {
    for (const [x, z] of polygon.outer) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
  }
  return [
    Math.max(0, Math.floor((minX - WORLD_MIN_X) / CELL)),
    Math.max(0, Math.floor((minZ - WORLD_MIN_Z) / CELL)),
    Math.min(MAP_W - 1, Math.ceil((maxX - WORLD_MIN_X) / CELL)),
    Math.min(MAP_H - 1, Math.ceil((maxZ - WORLD_MIN_Z) / CELL)),
  ];
}

export const DISTRICTS = MAP_DATA.districts.map((district) => {
  const style = DISTRICT_STYLE[district.id] || DEFAULT_STYLE;
  return {
    id: district.id,
    name: style.name || district.name,
    en: style.en || district.en,
    rect: districtRect(district),
    polygons: district.polygons,
    ...style,
  };
});

export const DISTRICT_INDEX_BY_ID = new Map(DISTRICTS.map((district, index) => [district.id, index]));

/* ============================================================
   地标 / 出生点 / 桥梁
   ============================================================ */

const LANDMARK_DEFS = [
  { id: 'wugong', name: '南山矿井', kind: 'wugong', district: 'nanshan' },
  { id: 'ropeway', name: '江北索道站', kind: 'ropeway', district: 'guanyinqiao' },
  { id: 'radio', name: '雾都电台', kind: 'radio', district: 'shapingba' },
  { id: 'transmitter', name: '老君洞塔', kind: 'transmitter', district: 'nanshan' },
  { id: 'hq', name: '潮汐集团总部', kind: 'hq', district: 'yuzhong' },
  { id: 'studio', name: '南岸货场', kind: 'studio', district: 'nanping' },
  { id: 'police', name: '雾都公安分局', kind: 'police', district: 'yuzhong' },
  { id: 'hospital', name: '江城医院', kind: 'hospital', district: 'yuzhong' },
  { id: 'market', name: '十八梯夜市', kind: 'market', district: 'yuzhong' },
  { id: 'safehouse', name: '码头吊脚楼', kind: 'safehouse', district: 'yuzhong' },
  { id: 'club', name: '雾港俱乐部', kind: 'club', district: 'yuzhong' },
  { id: 'hangar', name: '两江机库', kind: 'hangar', district: 'lianglu' },
  { id: 'apartment', name: '临江高层', kind: 'apartment', district: 'yuzhong' },
  { id: 'gates', name: '南山闸口', kind: 'gates', district: 'nanshan' },
  { id: 'archive', name: '集团档案库', kind: 'archive', district: 'lianglu' },
  { id: 'depot', name: '江北机修厂', kind: 'depot', district: 'guanyinqiao' },
  { id: 'coastguard', name: '航务塔', kind: 'coastguard', district: 'yuzhong' },
  { id: 'press', name: '梯坎印刷所', kind: 'press', district: 'yuzhong' },
];

export const STORY_ANCHORS = MAP_DATA.storyAnchors;
const ANCHOR_BY_ID = new Map(STORY_ANCHORS.map((anchor) => [anchor.id, anchor]));

export const LANDMARKS = LANDMARK_DEFS.map((def) => {
  const anchor = ANCHOR_BY_ID.get(def.id);
  if (!anchor) throw new Error(`Missing story anchor for landmark ${def.id}`);
  return {
    ...def,
    name: anchor.name || def.name,
    district: anchor.district || def.district,
    note: anchor.note || '',
    cx: anchor.cx,
    cy: anchor.cy,
    x: anchor.x,
    z: anchor.z,
    lat: anchor.lat,
    lon: anchor.lon,
  };
});

const SPAWN_ANCHOR = ANCHOR_BY_ID.get('spawn');
if (!SPAWN_ANCHOR) throw new Error('Missing spawn anchor');

const SPAWN_ROAD_TYPES = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street', 'service', 'track', 'road',
]);

/** 最近的可行驶路段：把剧情锚点落到沥青边缘，而不是街区空地。 */
function nearestRoadSpawn(anchor) {
  let best = null, bestD2 = Infinity;
  for (const road of MAP_DATA.roads) {
    if (road.tunnel || !road.centerline || road.centerline.length < 2) continue;
    if (!SPAWN_ROAD_TYPES.has(road.highway)) continue;
    for (let i = 1; i < road.centerline.length; i++) {
      const a = road.centerline[i - 1], b = road.centerline[i];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-6) continue;
      const t = Math.max(0, Math.min(1, ((anchor.x - a[0]) * dx + (anchor.z - a[1]) * dz) / len2));
      const x = a[0] + dx * t, z = a[1] + dz * t;
      const d2 = (x - anchor.x) ** 2 + (z - anchor.z) ** 2;
      if (d2 < bestD2) { bestD2 = d2; best = { x, z, dx, dz, road }; }
    }
  }
  if (!best) return { x: anchor.x, z: anchor.z };
  const len = Math.hypot(best.dx, best.dz) || 1;
  const off = Math.max(0.6, (best.road.widthMeters || 6) * 0.5 - 0.6);
  let nx = -best.dz / len, nz = best.dx / len;
  if ((anchor.x - best.x) * nx + (anchor.z - best.z) * nz < 0) { nx = -nx; nz = -nz; }
  return { x: best.x + nx * off, z: best.z + nz * off };
}

const SPAWN_WORLD = nearestRoadSpawn(SPAWN_ANCHOR);
export const START_WORLD = SPAWN_WORLD;
export const START_CELL = {
  cx: Math.floor((START_WORLD.x - WORLD_MIN_X) / CELL),
  cy: Math.floor((START_WORLD.z - WORLD_MIN_Z) / CELL),
};

export const RADIO_STATIONS = [
  { id: 'FM 98.7', name: '山城调频', sub: 'CHONGQING FM', genre: 'synthwave', locked: false },
  { id: 'FM 101.3', name: '雾里人间', sub: 'MIST RADIO', genre: 'house', locked: false },
  { id: 'CH 16', name: '江上航务', sub: 'RIVER TRAFFIC', genre: 'police', locked: false },
  { id: 'FM 104.5', name: '雾语', sub: 'AMBIENT', genre: 'ambient', locked: false },
  { id: 'FM 89.3', name: '海盗台', sub: 'PIRATE', genre: 'synthwave', locked: true, unlockChapter: 2 },
];

/** 兼容旧接口：RIVERS / HILLS / GREEN_RECTS 已由真实矢量代替。 */
export const RIVERS = [];
export const HILLS = [];
export const GREEN_RECTS = [];

function toCellPolyline(points) {
  return points.map(([x, z]) => [
    (x - WORLD_MIN_X) / CELL,
    (z - WORLD_MIN_Z) / CELL,
  ]);
}
export const SPANS = MAP_DATA.roads
  .filter((road) => road.bridge && road.name)
  .map((road) => ({ name: road.name, pts: toCellPolyline(road.centerline) }));

/* ============================================================
   坐标
   ============================================================ */

/** 格坐标 → 世界坐标（格中心） */
export const cellToWorld = (cx, cy) => ({
  x: WORLD_MIN_X + (cx + 0.5) * CELL,
  z: WORLD_MIN_Z + (cy + 0.5) * CELL,
});

/** 世界坐标 → 格坐标 */
export const worldToCell = (x, z) => ({
  cx: Math.floor((x - WORLD_MIN_X) / CELL),
  cy: Math.floor((z - WORLD_MIN_Z) / CELL),
});

/** 世界坐标 → 连续格坐标（用于插值与矢量裁剪） */
export const worldToCellF = (x, z) => ({
  cx: (x - WORLD_MIN_X) / CELL,
  cy: (z - WORLD_MIN_Z) / CELL,
});

/* ============================================================
   地图构建
   ============================================================ */

let cachedMap = null;

/**
 * 生成完整地图数据。
 * 栅格与矢量来自同一份离线快照；任何调用者都不应修改返回的数组。
 * @returns {{cells, dist, road, green, cover, height, bridgeDecks, roadLayer, roadBridge, roadTunnel,
 *   roadStats, bridges, roads, railways, transit, buildings, water, landcover, pois, districts,
 *   storyAnchors, bounds, origin, realMap: true}}
 */
export function buildMap() {
  if (cachedMap) return cachedMap;
  const data = MAP_DATA;
  cachedMap = {
    cells: data.raster.cells,
    dist: data.raster.district,
    road: data.raster.road,
    green: data.raster.green,
    cover: data.raster.cover,
    height: data.terrain.heightsMeters,
    groundHeight: data.terrain.heightsMeters,
    bridgeDecks: data.terrain.bridgeDecks,
    roadLayer: data.raster.roadLayer,
    roadBridge: data.raster.roadBridge,
    roadTunnel: data.raster.roadTunnel,
    bridges: data.raster.roadBridge,
    roadStats: data.roadStats,
    roads: data.roads,
    railways: data.railways || [],
    transit: data.transit ?? [],
    buildings: data.buildings,
    water: data.water,
    riverLabels: data.riverLabels,
    landcover: data.landcover,
    pois: data.pois,
    districts: data.districts,
    storyAnchors: data.storyAnchors,
    bounds: data.bounds,
    origin: data.origin,
    source: data.source,
    diagnostics: data.diagnostics,
    realMap: true,
  };
  return cachedMap;
}

/** 取某格所属区域 */
export function districtOf(dist, cx, cy) {
  if (!dist || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return null;
  const d = dist[cy * MAP_W + cx];
  return d >= 0 ? DISTRICTS[d] || null : null;
}

/** 地标是否占用该格（道路 / 建筑放置时避让） */
export function landmarkAtCell(cx, cy) {
  return LANDMARKS.find((landmark) => landmark.cx === cx && landmark.cy === cy) || null;
}
