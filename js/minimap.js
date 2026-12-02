/* ============================================================
   minimap.js — 雷达小地图 + 全城地图（真实 OSM 矢量）
   ------------------------------------------------------------
   雷达与全图共用一张底图：
     · 水系多边形、绿地 / 公园、行政区淡色底
     · 道路按等级分级线宽，桥面单独提亮
     · 建筑足迹按高度分级
     · 地形阴影由 SRTM 高程生成
   全图按面板自适应铺满，无内部滚动条；标签按缩放级别择选并避让。
   ============================================================ */

import { G } from './state.js';
import {
  MAP_W, MAP_H, CELL, DISTRICTS, LANDMARKS,
  WORLD_MIN_X, WORLD_MIN_Z, WORLD_MAX_X, WORLD_MAX_Z,
  cellToWorld, districtOf, worldToCell,
} from './mapdata.js';
import { getLastKnownPos, getSearchRadius, getDropFlash, isPlayerSeen } from './wanted.js';
import { SPRAY_SHOPS } from './paint.js';
import { SHOP_POINTS, PROPERTIES } from './economy.js';

const FONT = '"Noto Sans SC","Microsoft YaHei","PingFang SC",sans-serif';
const BASE_SCALE = 2;                 // 底图像素 / 格（30 m）
const BASE_W = MAP_W * BASE_SCALE;
const BASE_H = MAP_H * BASE_SCALE;
const MAP_ASPECT = BASE_W / BASE_H;

const VIEW_MIN_ZOOM = 1;
const VIEW_MAX_ZOOM = 3.2;
const view = { zoom: 1, cx: BASE_W / 2, cy: BASE_H / 2 };

const LANDMARK_STYLE = {
  wugong: { color: '#ffd23d', glyph: '井' },
  ropeway: { color: '#6bffc4', glyph: '索' },
  radio: { color: '#ffd23d', glyph: '播' },
  transmitter: { color: '#ff2e88', glyph: '塔' },
  hq: { color: '#ff2e88', glyph: '总' },
  studio: { color: '#c45bff', glyph: '制' },
  police: { color: '#4f9dff', glyph: '警' },
  hospital: { color: '#6bffc4', glyph: '医' },
  market: { color: '#ff8a3d', glyph: '市' },
  safehouse: { color: '#ffd23d', glyph: '家' },
  club: { color: '#ff6bd6', glyph: '夜' },
  hangar: { color: '#3df0ff', glyph: '机' },
  apartment: { color: '#3df0ff', glyph: '楼' },
  gates: { color: '#3df0ff', glyph: '闸' },
  archive: { color: '#c45bff', glyph: '档' },
  depot: { color: '#ffb43d', glyph: '修' },
  coastguard: { color: '#4f9dff', glyph: '航' },
  press: { color: '#ff8a3d', glyph: '印' },
};

const ROAD_CLASS = {
  motorway: { width: 7.0, color: '#8d96a2', rank: 5 },
  motorway_link: { width: 4.2, color: '#7f8894', rank: 4 },
  trunk: { width: 6.2, color: '#858e9a', rank: 5 },
  trunk_link: { width: 3.8, color: '#78818d', rank: 4 },
  primary: { width: 5.2, color: '#7c8591', rank: 4 },
  primary_link: { width: 3.4, color: '#707986', rank: 3 },
  secondary: { width: 4.4, color: '#6e7783', rank: 3 },
  secondary_link: { width: 3.0, color: '#646d79', rank: 2 },
  tertiary: { width: 3.6, color: '#626b77', rank: 3 },
  tertiary_link: { width: 2.6, color: '#59626e', rank: 2 },
  residential: { width: 2.8, color: '#565f6b', rank: 2 },
  living_street: { width: 2.4, color: '#565f6b', rank: 1 },
  service: { width: 1.8, color: '#4e5763', rank: 1 },
  unclassified: { width: 2.6, color: '#565f6b', rank: 2 },
  pedestrian: { width: 1.8, color: '#5c6470', rank: 1 },
  footway: { width: 0.9, color: '#4a525e', rank: 0 },
  steps: { width: 0.8, color: '#4a525e', rank: 0 },
  cycleway: { width: 0.8, color: '#4a525e', rank: 0 },
  path: { width: 0.7, color: '#4a525e', rank: 0 },
  track: { width: 1.2, color: '#575a55', rank: 1 },
};

const ACTIVITIES = [
  { id: 'taxi', anchor: 'club', color: '#f2b21c', label: '出租' },
  { id: 'vigilante', anchor: 'police', color: '#3d8bff', label: '赏金' },
  { id: 'rampage', anchor: 'gates', color: '#c45bff', label: '横冲' },
];

let baseCanvas = null;
let baseCtx = null;
let baseMap = null;
let baseCity = null;
let lastLayout = null;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const rgb = (a) => `rgb(${a[0] | 0},${a[1] | 0},${a[2] | 0})`;
function mix(a, b, t) {
  const k = clamp01(t);
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

const baseX = (x) => ((x - WORLD_MIN_X) / CELL) * BASE_SCALE;
const baseY = (z) => ((z - WORLD_MIN_Z) / CELL) * BASE_SCALE;
const worldX = (bx) => (bx / BASE_SCALE) * CELL + WORLD_MIN_X;
const worldZ = (by) => (by / BASE_SCALE) * CELL + WORLD_MIN_Z;

function polygonPath(ctx, ring, close = true) {
  if (!ring || ring.length < 2) return;
  ctx.moveTo(baseX(ring[0][0]), baseY(ring[0][1]));
  for (let i = 1; i < ring.length; i++) ctx.lineTo(baseX(ring[i][0]), baseY(ring[i][1]));
  if (close) ctx.closePath();
}

function tracePolygons(ctx, polygons, fill, stroke = null, lineWidth = 0) {
  ctx.beginPath();
  for (const polygon of polygons) {
    polygonPath(ctx, polygon.outer);
    for (const hole of polygon.holes || []) polygonPath(ctx, hole);
  }
  ctx.fillStyle = fill;
  ctx.fill('evenodd');
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function drawRelief(ctx) {
  const w = MAP_W, h = MAP_H;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g || !baseMap) return;
  const img = g.createImageData(w, h);
  const d = img.data;
  const hAt = (x, y) => {
    const cx = Math.max(0, Math.min(MAP_W - 1, x));
    const cy = Math.max(0, Math.min(MAP_H - 1, y));
    return baseMap.height[cy * MAP_W + cx];
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const hL = hAt(x - 1, y), hR = hAt(x + 1, y);
      const hU = hAt(x, y - 1), hD = hAt(x, y + 1);
      const gx = (hR - hL) / (2 * CELL);
      const gz = (hD - hU) / (2 * CELL);
      const shade = clamp01(0.5 + (-gx - gz) * 2.0);
      const v = shade < 0.5 ? 0 : Math.round((shade - 0.5) * 120);
      const o = i * 4;
      d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
      d[o + 3] = baseMap.cells[i] === 0 ? 0 : Math.min(90, v);
    }
  }
  g.putImageData(img, 0, 0);
  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  ctx.globalAlpha = 0.45;
  ctx.drawImage(c, 0, 0, BASE_W, BASE_H);
  ctx.restore();
}

/** 构建雷达 / 全图共用底图 */
export function buildMinimapBase(map, city = null) {
  if (!map) return;
  baseMap = map;
  baseCity = city || null;
  resetMapView();
  if (typeof document === 'undefined') return;
  baseCanvas = document.createElement('canvas');
  baseCanvas.width = BASE_W;
  baseCanvas.height = BASE_H;
  baseCtx = baseCanvas.getContext('2d');
  if (!baseCtx) return;
  baseCtx.imageSmoothingEnabled = true;

  // 区域淡色底
  for (const district of DISTRICTS) {
    const style = district.fill || '#22252c';
    tracePolygons(baseCtx, district.polygons, style, 'rgba(150,200,235,0.10)', 1.2);
  }

  // 绿地 / 公园
  baseCtx.save();
  for (const feature of map.landcover) {
    if (!/park|garden|forest|grass|meadow|wood|nature|cemetery|recreation/.test(feature.kind)) continue;
    tracePolygons(baseCtx, feature.polygons, 'rgba(46,88,58,0.62)');
  }
  baseCtx.restore();

  // 水系
  for (const feature of map.water) {
    const river = /长江|嘉陵江|river|canal/.test(`${feature.name} ${feature.kind}`);
    tracePolygons(baseCtx, feature.polygons,
      river ? 'rgba(18,48,78,0.92)' : 'rgba(24,58,86,0.85)',
      'rgba(92,158,198,0.45)', river ? 1.4 : 0.8);
  }

  // 地形阴影
  drawRelief(baseCtx);

  // 道路：按等级分组，先画外描边再画路面
  const groups = new Map();
  for (const road of map.roads) {
    const style = ROAD_CLASS[road.highway];
    if (!style) continue;
    let group = groups.get(style.rank);
    if (!group) groups.set(style.rank, group = { style, paths: new Map() });
    let path = group.paths.get(style.width);
    if (!path) group.paths.set(style.width, path = new Path2D());
    const pts = road.centerline;
    if (!pts || pts.length < 2) continue;
    path.moveTo(baseX(pts[0][0]), baseY(pts[0][1]));
    for (let i = 1; i < pts.length; i++) path.lineTo(baseX(pts[i][0]), baseY(pts[i][1]));
  }
  const ranks = [...groups.keys()].sort((a, b) => a - b);
  baseCtx.save();
  baseCtx.lineCap = 'round';
  baseCtx.lineJoin = 'round';
  for (const rank of ranks) {
    const { style, paths } = groups.get(rank);
    for (const [width, path] of paths) {
      const w = width * 0.5;
      if (style.rank >= 3) {
        baseCtx.strokeStyle = 'rgba(9,13,20,0.55)';
        baseCtx.lineWidth = w + 1.2;
        baseCtx.stroke(path);
      }
      baseCtx.strokeStyle = style.color;
      baseCtx.lineWidth = w;
      baseCtx.stroke(path);
    }
  }
  baseCtx.restore();

  // 桥面提亮
  baseCtx.save();
  baseCtx.lineCap = 'round';
  baseCtx.lineJoin = 'round';
  const bridges = new Path2D();
  for (const road of map.roads) {
    if (!road.bridge) continue;
    const pts = road.centerline;
    if (!pts || pts.length < 2) continue;
    bridges.moveTo(baseX(pts[0][0]), baseY(pts[0][1]));
    for (let i = 1; i < pts.length; i++) bridges.lineTo(baseX(pts[i][0]), baseY(pts[i][1]));
  }
  baseCtx.strokeStyle = 'rgba(174,196,218,0.55)';
  baseCtx.lineWidth = 1.6;
  baseCtx.stroke(bridges);
  baseCtx.restore();

  // 建筑足迹
  const low = new Path2D();
  const mid = new Path2D();
  const high = new Path2D();
  for (const building of map.buildings) {
    const h = building.heightMeters || 6;
    const path = h > 80 ? high : h > 24 ? mid : low;
    for (const { outer, holes } of building.polygons || [{ outer: building.outline, holes: building.holes || [] }]) {
      polygonPath(path, outer);
      for (const hole of holes) polygonPath(path, hole);
    }
  }
  baseCtx.save();
  baseCtx.fillStyle = 'rgba(20,24,31,0.78)';
  baseCtx.fill(low, 'evenodd');
  baseCtx.fillStyle = 'rgba(44,52,63,0.86)';
  baseCtx.fill(mid, 'evenodd');
  baseCtx.fillStyle = 'rgba(78,88,102,0.92)';
  baseCtx.fill(high, 'evenodd');
  baseCtx.strokeStyle = 'rgba(6,10,16,0.42)';
  baseCtx.lineWidth = 0.5;
  baseCtx.stroke(low);
  baseCtx.stroke(mid);
  baseCtx.stroke(high);
  baseCtx.restore();

  const operating = new Set((map.transit || []).map((line) => line.name));
  const otherTracks = new Path2D();
  for (const line of map.railways || []) {
    if (!/^(rail|subway|monorail|light_rail)$/.test(line.kind) || operating.has(line.name)) continue;
    polygonPath(otherTracks, line.centerline, false);
  }
  baseCtx.save();
  baseCtx.lineWidth = 0.65;
  baseCtx.strokeStyle = 'rgba(162,180,197,0.43)';
  baseCtx.setLineDash([1.3, 1.35]);
  baseCtx.stroke(otherTracks);
  for (const { tracks, color } of map.transit || []) {
    const { points, spans } = tracks[0];
    const aerial = new Path2D(), underground = new Path2D();
    for (const { from, to, mode } of spans) {
      const path = mode === 'tunnel' ? underground : aerial;
      path.moveTo(baseX(points[from][0]), baseY(points[from][1]));
      for (let i = from + 1; i <= to; i++) path.lineTo(baseX(points[i][0]), baseY(points[i][1]));
    }
    baseCtx.lineWidth = 1.25;
    baseCtx.strokeStyle = color;
    baseCtx.setLineDash([]);
    baseCtx.stroke(aerial);
    baseCtx.setLineDash([2.8, 1.65]);
    baseCtx.stroke(underground);
  }
  baseCtx.restore();

  // 塔楼顶部亮标
  baseCtx.save();
  baseCtx.fillStyle = 'rgba(255,226,150,0.85)';
  for (const building of map.buildings) {
    if ((building.heightMeters || 0) < 120) continue;
    let sx = 0, sz = 0;
    for (const [x, z] of building.outline) { sx += x; sz += z; }
    const n = building.outline.length || 1;
    baseCtx.fillRect(baseX(sx / n) - 0.8, baseY(sz / n) - 0.8, 1.6, 1.6);
  }
  baseCtx.restore();
}

/* ------------------------------------------------------------
   雷达
   ------------------------------------------------------------ */
function drawGuidedRoute(ctx, points, scale, offsetX, offsetY, lineWidth) {
  if (!points?.length) return;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(baseX(points[0]) * scale + offsetX, baseY(points[1]) * scale + offsetY);
  for (let i = 2; i < points.length; i += 2) {
    ctx.lineTo(baseX(points[i]) * scale + offsetX, baseY(points[i + 1]) * scale + offsetY);
  }
  ctx.strokeStyle = 'rgba(4,10,18,0.82)';
  ctx.lineWidth = lineWidth * 2.35;
  ctx.stroke();
  ctx.strokeStyle = '#ffd23d';
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

function drawMinimapMarkers(ctx, size, px, py, viewScale, K) {
  const worldToMini = (wx, wz) => [baseX(wx), baseY(wz)];
  const marker = (wx, wz, color, radius, stroke = true) => {
    const [mx, my] = worldToMini(wx, wz);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(mx, my, radius * K, 0, Math.PI * 2);
    ctx.fill();
    if (stroke) {
      ctx.strokeStyle = 'rgba(0,0,0,0.65)';
      ctx.lineWidth = 1 * K;
      ctx.stroke();
    }
  };

  const p = G.player;
  const gps = G.gpsTarget || G.jobMarker || null;
  const guide = G.currentObjective?.guide;
  if (guide?.points.length) drawGuidedRoute(ctx, guide.points, 1, 0, 0, 2 / viewScale);
  else if (gps && (!guide || Math.hypot(gps.x - p.x, gps.z - p.z) < 75)) {
    const [gx, gy] = worldToMini(gps.x, gps.z);
    ctx.strokeStyle = 'rgba(61,240,255,0.42)';
    ctx.lineWidth = 4 / viewScale;
    ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(gx, gy); ctx.stroke();
    ctx.strokeStyle = 'rgba(255,210,61,0.9)';
    ctx.lineWidth = 1.5 / viewScale;
    ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(gx, gy); ctx.stroke();
  }

  const lk = getLastKnownPos();
  const searchR = getSearchRadius();
  if (lk && searchR > 0) {
    const [lx, ly] = worldToMini(lk.x, lk.z);
    const r = (searchR / CELL) * BASE_SCALE;
    const flash = getDropFlash();
    const a = flash > 0 ? 0.5 + 0.4 * Math.abs(Math.sin(G.time * 18)) : 0.65;
    ctx.strokeStyle = `rgba(255,80,96,${a.toFixed(2)})`;
    ctx.lineWidth = 2 * K;
    ctx.setLineDash([6 * K, 5 * K]);
    ctx.beginPath(); ctx.arc(lx, ly, r, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
    marker(lk.x, lk.z, '#ff4050', 3.2);
  }

  for (const m of G.markers) marker(m.x, m.z, m.color || '#ffd23d', 4.2);
  for (const station of G.transit?.stations ?? []) marker(station.x, station.z, station.line.color, 2.8);
  if (guide?.footpath && p.inVehicle) marker(guide.goal.x, guide.goal.z, '#3df0ff', 4.2);
  if (G.jobMarker && G.jobMarker !== gps) marker(G.jobMarker.x, G.jobMarker.z, '#ffd23d', 5.2);
  if (gps && gps !== G.jobMarker) {
    const [gx, gy] = worldToMini(gps.x, gps.z);
    ctx.save();
    ctx.translate(gx, gy); ctx.rotate(Math.PI / 4);
    ctx.fillStyle = gps.color || '#ffd23d';
    ctx.fillRect(-4 * K, -4 * K, 8 * K, 8 * K);
    ctx.strokeStyle = 'rgba(0,0,0,0.7)'; ctx.lineWidth = 1.1 * K;
    ctx.strokeRect(-4 * K, -4 * K, 8 * K, 8 * K);
    ctx.restore();
  }
  if (G.waypoint) {
    const [wx, wy] = worldToMini(G.waypoint.x, G.waypoint.z);
    ctx.save();
    ctx.translate(wx, wy); ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#ffd23d'; ctx.fillRect(-5 * K, -5 * K, 10 * K, 10 * K);
    ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.lineWidth = 1.3 * K;
    ctx.strokeRect(-5 * K, -5 * K, 10 * K, 10 * K);
    ctx.restore();
  }

  for (const activity of ACTIVITIES) {
    const anchor = LANDMARKS.find((l) => l.id === activity.anchor);
    if (!anchor) continue;
    const [ax, ay] = worldToMini(anchor.x, anchor.z);
    ctx.fillStyle = activity.color;
    ctx.fillRect(ax - 2.5 * K, ay - 2.5 * K, 5 * K, 5 * K);
  }
  for (const shop of SHOP_POINTS) {
    const w = cellToWorld(shop.cx, shop.cy);
    const [sx, sy] = worldToMini(w.x, w.z);
    ctx.save();
    ctx.translate(sx, sy); ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#3df0ff'; ctx.fillRect(-2 * K, -2 * K, 4 * K, 4 * K);
    ctx.restore();
  }
  for (const property of PROPERTIES) {
    const w = cellToWorld(property.cx, property.cy);
    const [sx, sy] = worldToMini(w.x, w.z);
    const owned = !!G.assets?.[property.id]?.bought;
    ctx.fillStyle = owned ? '#6bffc4' : 'rgba(61,240,255,0.6)';
    ctx.beginPath(); ctx.arc(sx, sy, 3 * K, 0, Math.PI * 2); ctx.fill();
  }
  for (const shop of SPRAY_SHOPS) {
    const [sx, sy] = worldToMini(shop.x, shop.z);
    ctx.fillStyle = shop.cool > 0 ? 'rgba(61,240,255,0.55)' : '#3df0ff';
    ctx.fillRect(sx - 3 * K, sy - 3 * K, 6 * K, 6 * K);
  }

  const seen = isPlayerSeen();
  for (const vehicle of G.vehicles) {
    if (!vehicle.isPolice || vehicle.destroyed) continue;
    const [vx, vy] = worldToMini(vehicle.x, vehicle.z);
    const d = Math.hypot(vehicle.x - p.x, vehicle.z - p.z);
    const a = Math.max(0.25, 1 - d / 90);
    ctx.fillStyle = `rgba(79,157,255,${a.toFixed(2)})`;
    ctx.beginPath(); ctx.arc(vx, vy, 3.2 * K, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = `rgba(150,205,255,${a.toFixed(2)})`;
    ctx.lineWidth = 1.2 * K;
    ctx.beginPath();
    ctx.moveTo(vx, vy);
    ctx.lineTo(vx + Math.cos(vehicle.angle) * 7 * K, vy + Math.sin(vehicle.angle) * 7 * K);
    ctx.stroke();
    if (!seen && G.wanted > 0) {
      ctx.fillStyle = `rgba(79,157,255,${(0.08 * a).toFixed(3)})`;
      ctx.beginPath(); ctx.arc(vx, vy, 7 * K, 0, Math.PI * 2); ctx.fill();
    }
  }

  // 玩家箭头
  const heading = p.inVehicle ? p.inVehicle.angle : p.angle;
  ctx.save();
  ctx.translate(px, py);
  ctx.rotate(heading + Math.PI / 2);
  ctx.fillStyle = '#eaf8ff';
  ctx.beginPath();
  ctx.moveTo(0, -6.2 * K);
  ctx.lineTo(4.4 * K, 4.8 * K);
  ctx.lineTo(0, 2.6 * K);
  ctx.lineTo(-4.4 * K, 4.8 * K);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(3,8,15,0.9)';
  ctx.lineWidth = 1.2 * K;
  ctx.stroke();
  ctx.restore();
}

export function drawMinimap(ctx, size) {
  if (!baseCanvas) return;
  const p = G.player;
  if (!p) return;

  const zoom = p.inVehicle ? 6.3 : 8.7;
  const viewScale = zoom / BASE_SCALE;
  const K = 1 / viewScale;
  const px = baseX(p.x);
  const py = baseY(p.z);
  const rot = p.inVehicle ? (-p.inVehicle.angle - Math.PI / 2) : (p.angle - Math.PI);

  ctx.save();
  ctx.clearRect(0, 0, size, size);
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(1.5, 1.5, size - 3, size - 3, 14);
  else ctx.rect(1.5, 1.5, size - 3, size - 3);
  ctx.clip();
  ctx.fillStyle = '#050b18';
  ctx.fillRect(0, 0, size, size);

  ctx.translate(size / 2, size / 2);
  ctx.rotate(rot);
  ctx.scale(viewScale, viewScale);
  ctx.translate(-px, -py);

  const pad = 8;
  const c = Math.abs(Math.cos(rot)) + Math.abs(Math.sin(rot));
  const half = (size * 0.5 * c) / viewScale + pad;
  const sx = Math.max(0, Math.floor(px - half));
  const sy = Math.max(0, Math.floor(py - half));
  const ex = Math.min(BASE_W, Math.ceil(px + half));
  const ey = Math.min(BASE_H, Math.ceil(py + half));
  if (ex > sx && ey > sy) ctx.drawImage(baseCanvas, sx, sy, ex - sx, ey - sy, sx, sy, ex - sx, ey - sy);

  const worldToMini = (wx, wz) => [baseX(wx), baseY(wz)];
  const toScreen = (bx, by) => {
    const dx = (bx - px) * viewScale, dy = (by - py) * viewScale;
    return [size / 2 + dx * Math.cos(rot) - dy * Math.sin(rot), size / 2 + dx * Math.sin(rot) + dy * Math.cos(rot)];
  };

  // 当前区域名
  const cell = worldToCell(p.x, p.z);
  const district = districtOf(baseMap.dist, cell.cx, cell.cy);
  if (district) {
    const [dx, dy] = toScreen(baseX(p.x), baseY(p.z));
    ctx.save();
    ctx.font = `bold 10px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = 3;
    ctx.fillStyle = 'rgba(160,236,255,0.82)';
    ctx.fillText(district.name, size / 2, 16);
    ctx.restore();
  }

  drawMinimapMarkers(ctx, size, px, py, viewScale, K);
  ctx.restore();
}

/* ------------------------------------------------------------
   全图布局 / 标签
   ------------------------------------------------------------ */
function bigMapLayout(w, h) {
  const header = 0;
  const pad = 8;
  const panelMin = 250;
  const availW = w - pad * 2;
  const availH = h - header - pad * 2;
  let mapH = availH;
  let mapW = mapH * MAP_ASPECT;
  if (mapW > availW - panelMin) {
    mapW = Math.max(320, availW - panelMin);
    mapH = mapW / MAP_ASPECT;
  }
  const mapX = pad;
  const mapY = header + pad + (availH - mapH) / 2;
  const panelX = mapX + mapW + pad;
  return {
    W: w, H: h, header, mapX, mapY, mapW, mapH,
    panelX, panelY: mapY, panelW: w - panelX - pad, panelH: mapH,
  };
}

function viewScalePx(L) {
  return (L.mapW / BASE_W) * view.zoom;
}

function viewToMap(L, bx, by) {
  const k = viewScalePx(L);
  return [
    L.mapX + L.mapW / 2 + (bx - view.cx) * k,
    L.mapY + L.mapH / 2 + (by - view.cy) * k,
  ];
}

function mapToView(L, mx, my) {
  const k = viewScalePx(L);
  return [
    view.cx + (mx - L.mapX - L.mapW / 2) / k,
    view.cy + (my - L.mapY - L.mapH / 2) / k,
  ];
}

function viewClamp() {
  const halfW = BASE_W / (2 * view.zoom);
  const halfH = BASE_H / (2 * view.zoom);
  view.cx = Math.max(halfW, Math.min(BASE_W - halfW, view.cx));
  view.cy = Math.max(halfH, Math.min(BASE_H - halfH, view.cy));
}

function resetMapView() {
  view.zoom = 1;
  view.cx = BASE_W / 2;
  view.cy = BASE_H / 2;
}

const overlaps = (boxes, x, y, w, h) => boxes.some((b) => Math.abs(x - b.x) < (w + b.w) / 2 && Math.abs(y - b.y) < (h + b.h) / 2);

function drawMapText(ctx, text, x, y, opts) {
  ctx.save();
  ctx.font = opts.font;
  ctx.textAlign = opts.align || 'center';
  ctx.textBaseline = opts.baseline || 'middle';
  if (opts.outline) {
    ctx.lineWidth = opts.lineWidth || 3;
    ctx.strokeStyle = opts.outline;
    ctx.lineJoin = 'round';
    ctx.strokeText(text, x, y);
  }
  ctx.fillStyle = opts.color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

function drawDistrictLabels(ctx, L, boxes) {
  for (const district of DISTRICTS) {
    const poly = district.polygons[0];
    if (!poly) continue;
    let sx = 0, sz = 0;
    for (const [x, z] of poly.outer) { sx += x; sz += z; }
    const n = poly.outer.length || 1;
    const [mx, my] = viewToMap(L, baseX(sx / n), baseY(sz / n));
    if (mx < L.mapX + 30 || mx > L.mapX + L.mapW - 30 || my < L.mapY + 20 || my > L.mapY + L.mapH - 20) continue;
    const font = `bold ${view.zoom > 1.6 ? 15 : 13}px ${FONT}`;
    const tw = ctx.measureText(district.name).width;
    if (overlaps(boxes, mx, my, tw + 8, 18)) continue;
    drawMapText(ctx, district.name, mx, my, {
      font, color: 'rgba(226,238,250,0.64)', outline: 'rgba(3,8,15,0.85)', lineWidth: 3,
    });
    boxes.push({ x: mx, y: my, w: tw + 10, h: 20 });
  }
}

function drawLandmarkLabels(ctx, L, boxes) {
  for (const landmark of LANDMARKS) {
    const style = LANDMARK_STYLE[landmark.kind] || { color: '#8dd8ff', glyph: '·' };
    const [mx, my] = viewToMap(L, baseX(landmark.x), baseY(landmark.z));
    if (mx < L.mapX + 8 || mx > L.mapX + L.mapW - 8 || my < L.mapY + 8 || my > L.mapY + L.mapH - 8) continue;
    const icon = 15;
    if (overlaps(boxes, mx, my, icon, icon)) continue;
    ctx.save();
    ctx.fillStyle = 'rgba(5,12,22,0.92)';
    ctx.strokeStyle = style.color;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(mx - icon / 2, my - icon / 2, icon, icon, 3.5);
    else ctx.rect(mx - icon / 2, my - icon / 2, icon, icon);
    ctx.fill(); ctx.stroke();
    ctx.font = `bold 9px ${FONT}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = style.color;
    ctx.fillText(style.glyph, mx, my + 0.5);
    ctx.restore();
    boxes.push({ x: mx, y: my, w: icon + 3, h: icon + 3 });

    const font = `11px ${FONT}`;
    const tw = ctx.measureText(landmark.name).width;
    const candidates = [
      [mx + 12, my], [mx - 12 - tw, my], [mx - tw / 2, my - 16],
    ];
    for (const [lx, ly] of candidates) {
      if (lx < L.mapX + 4 || lx + tw > L.mapX + L.mapW - 4 || ly < L.mapY + 6 || ly > L.mapY + L.mapH - 6) continue;
      if (overlaps(boxes, lx + tw / 2, ly, tw, 16)) continue;
      drawMapText(ctx, landmark.name, lx, ly, {
        font, color: 'rgba(224,236,248,0.9)', align: 'left', outline: 'rgba(3,8,15,0.9)', lineWidth: 2.5,
      });
      boxes.push({ x: lx + tw / 2, y: ly, w: tw + 4, h: 14 });
      break;
    }
  }
}

function drawTransitLabels(ctx, L, boxes) {
  for (const station of G.transit?.stations ?? []) {
    const [x, y] = viewToMap(L, baseX(station.x), baseY(station.z));
    if (x < L.mapX || x > L.mapX + L.mapW || y < L.mapY || y > L.mapY + L.mapH) continue;
    ctx.beginPath(); ctx.arc(x, y, 3.9, 0, Math.PI * 2);
    ctx.fillStyle = station.line.color;
    ctx.strokeStyle = '#0b1420'; ctx.lineWidth = 1.5;
    ctx.fill(); ctx.stroke();
    if (view.zoom < 1.35 && station.name !== '李子坝') continue;
    const font = `11px ${FONT}`;
    ctx.font = font;
    const w = ctx.measureText(station.name).width + 4;
    if (overlaps(boxes, x + 8 + w * 0.5, y, w, 14)) continue;
    drawMapText(ctx, station.name, x + 8, y, { font, align: 'left', color: '#e4eff5', outline: '#09121c', lineWidth: 2.2 });
    boxes.push({ x: x + 8 + w * 0.5, y, w, h: 14 });
  }
}

function drawPoiLabels(ctx, L, boxes) {
  if (view.zoom < 1.45) return;
  const kinds = /station|terminal|ferry|bus_stop|museum|attraction|historic|viewpoint|park|hospital|university|college/;
  let drawn = 0;
  for (const poi of baseMap.pois) {
    if (!poi.name || !kinds.test(poi.kind)) continue;
    const [mx, my] = viewToMap(L, baseX(poi.x), baseY(poi.z));
    if (mx < L.mapX + 10 || mx > L.mapX + L.mapW - 10 || my < L.mapY + 10 || my > L.mapY + L.mapH - 10) continue;
    const font = `10px ${FONT}`;
    const tw = ctx.measureText(poi.name).width;
    if (overlaps(boxes, mx, my, tw + 6, 13)) continue;
    drawMapText(ctx, poi.name, mx, my, {
      font, color: 'rgba(176,206,232,0.62)', outline: 'rgba(3,8,15,0.85)', lineWidth: 2.2,
    });
    boxes.push({ x: mx, y: my, w: tw + 6, h: 13 });
    if (++drawn >= 42) break;
  }
}

function drawRiverLabels(ctx, L, boxes) {
  for (const { name, x, z } of baseMap.riverLabels) {
    const [mx, my] = viewToMap(L, baseX(x), baseY(z));
    if (mx < L.mapX || mx > L.mapX + L.mapW || my < L.mapY || my > L.mapY + L.mapH) continue;
    const text = name;
    const font = `italic 22px ${FONT}`;
    const tw = ctx.measureText(text).width;
    if (overlaps(boxes, mx, my, tw + 20, 26)) continue;
    drawMapText(ctx, text, mx, my, {
      font, color: 'rgba(126,188,224,0.32)', outline: 'rgba(3,10,18,0.55)', lineWidth: 2,
    });
    boxes.push({ x: mx, y: my, w: tw + 20, h: 26 });
  }
}

function drawDynamic(ctx, L, boxes) {
  const p = G.player;
  if (!p) return;
  const toMap = (x, z) => viewToMap(L, baseX(x), baseY(z));

  const [px, py] = toMap(p.x, p.z);
  for (const marker of G.markers) {
    const [mx, my] = toMap(marker.x, marker.z);
    if (mx < L.mapX || mx > L.mapX + L.mapW || my < L.mapY || my > L.mapY + L.mapH) continue;
    ctx.fillStyle = marker.color || '#ffd23d';
    ctx.beginPath(); ctx.arc(mx, my, 6.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(4,10,18,0.8)'; ctx.lineWidth = 1.4; ctx.stroke();
  }

  for (const vehicle of G.vehicles) {
    if (!vehicle.isPolice || vehicle.destroyed) continue;
    const [vx, vy] = toMap(vehicle.x, vehicle.z);
    if (vx < L.mapX || vx > L.mapX + L.mapW || vy < L.mapY || vy > L.mapY + L.mapH) continue;
    const d = Math.hypot(vehicle.x - p.x, vehicle.z - p.z);
    const a = Math.max(0.3, 1 - d / 120);
    ctx.fillStyle = `rgba(79,157,255,${a.toFixed(2)})`;
    ctx.beginPath(); ctx.arc(vx, vy, 4, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = `rgba(150,205,255,${a.toFixed(2)})`;
    ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.moveTo(vx, vy); ctx.lineTo(vx + Math.cos(vehicle.angle) * 9, vy + Math.sin(vehicle.angle) * 9); ctx.stroke();
  }

  for (const activity of ACTIVITIES) {
    const anchor = LANDMARKS.find((l) => l.id === activity.anchor);
    if (!anchor) continue;
    const [mx, my] = toMap(anchor.x, anchor.z);
    ctx.fillStyle = activity.color;
    ctx.fillRect(mx - 4.5, my - 4.5, 9, 9);
    const font = `10px ${FONT}`;
    const tw = ctx.measureText(activity.label).width;
    if (!overlaps(boxes, mx + tw / 2 + 8, my, tw, 12)) {
      drawMapText(ctx, activity.label, mx + 8, my, { font, color: 'rgba(235,244,255,0.82)', align: 'left', outline: 'rgba(3,8,15,0.85)', lineWidth: 2.2 });
      boxes.push({ x: mx + tw / 2 + 8, y: my, w: tw + 4, h: 12 });
    }
  }

  if (G.waypoint) {
    const [wx, wy] = toMap(G.waypoint.x, G.waypoint.z);
    ctx.save();
    ctx.translate(wx, wy); ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#ffd23d'; ctx.fillRect(-7, -7, 14, 14);
    ctx.strokeStyle = 'rgba(4,10,18,0.85)'; ctx.lineWidth = 1.4;
    ctx.strokeRect(-7, -7, 14, 14);
    ctx.restore();
  }

  // 玩家
  ctx.save();
  ctx.translate(px, py);
  ctx.rotate((p.inVehicle ? p.inVehicle.angle : p.angle) + Math.PI / 2);
  ctx.fillStyle = '#eaf8ff';
  ctx.beginPath(); ctx.moveTo(0, -8); ctx.lineTo(6, 6); ctx.lineTo(0, 3.5); ctx.lineTo(-6, 6); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = 'rgba(3,8,15,0.9)'; ctx.lineWidth = 1.4; ctx.stroke();
  ctx.restore();
}

function drawPanel(ctx, L) {
  if (L.panelW < 190) return;
  ctx.save();
  ctx.fillStyle = 'rgba(5,12,22,0.72)';
  ctx.strokeStyle = 'rgba(61,240,255,0.16)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(L.panelX, L.panelY, L.panelW, L.panelH, 8);
  else ctx.rect(L.panelX, L.panelY, L.panelW, L.panelH);
  ctx.fill(); ctx.stroke();

  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `bold 12px ${FONT}`;
  ctx.fillStyle = `rgba(140,180,210,${view.zoom > 1.02 ? '0.9' : '0.45'})`;
  ctx.fillText(`${view.zoom.toFixed(1)}×`, L.panelX + L.panelW - 16, L.panelY + 24);

  const x = L.panelX + 16;
  let y = L.panelY + 26;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `10px ${FONT}`;
  ctx.fillStyle = 'rgba(140,180,210,0.72)';
  ctx.fillText('当前位置', x, y);
  y += 20;
  const p = G.player;
  let districtName = '江面';
  if (p) {
    const c = worldToCell(p.x, p.z);
    const d = districtOf(baseMap.dist, c.cx, c.cy);
    if (d) districtName = d.name;
  }
  ctx.font = `bold 20px ${FONT}`;
  ctx.fillStyle = '#dff4ff';
  ctx.fillText(districtName, x, y);
  y += 26;
  ctx.font = `10px ${FONT}`;
  ctx.fillStyle = 'rgba(140,180,210,0.55)';
  ctx.fillText('地标 / 区域', x, y);
  const transit = baseMap.transit || [];
  const legend = transit.length > 0 && L.panelH >= 200;
  y += 14;

  ctx.font = `12px ${FONT}`;
  for (const landmark of LANDMARKS) {
    if (y > L.panelY + L.panelH - (legend ? 83 : 56)) break;
    const style = LANDMARK_STYLE[landmark.kind] || { color: '#8dd8ff', glyph: '·' };
    ctx.fillStyle = style.color;
    ctx.fillText(style.glyph, x, y);
    ctx.fillStyle = 'rgba(220,235,248,0.82)';
    ctx.fillText(landmark.name, x + 18, y);
    ctx.font = `9px ${FONT}`;
    ctx.fillStyle = 'rgba(140,180,210,0.5)';
    const d = DISTRICTS.find((dd) => dd.id === landmark.district);
    ctx.fillText(d ? d.name : '', x + L.panelW - 72, y);
    ctx.font = `12px ${FONT}`;
    y += 20;
  }

  const bottom = L.panelY + L.panelH - 18;
  if (legend) {
    ctx.font = `11px ${FONT}`;
    let at = x;
    for (const line of transit) {
      ctx.fillStyle = line.color;
      ctx.fillRect(at, bottom - 53, 10, 2);
      ctx.fillStyle = '#c0d5e5';
      ctx.fillText(line.name, at + 14, bottom - 49);
      at += 72;
    }
  }
  ctx.font = `10px ${FONT}`;
  ctx.fillStyle = 'rgba(140,180,210,0.62)';
  ctx.fillText('© OpenStreetMap contributors · ODbL 1.0', x, bottom - 22);
  ctx.fillStyle = 'rgba(140,180,210,0.42)';
  ctx.fillText('USGS SRTM 1 arc-second · 30 m', x, bottom - 8);
  ctx.restore();
}

export function drawBigMap(canvas) {
  if (!canvas || !baseCtx) return;
  const L = bigMapLayout(canvas.width, canvas.height);
  lastLayout = L;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, L.W, L.H);
  ctx.fillStyle = '#040a14';
  ctx.fillRect(0, 0, L.W, L.H);

  ctx.save();
  ctx.beginPath();
  ctx.rect(L.mapX, L.mapY, L.mapW, L.mapH);
  ctx.clip();
  ctx.fillStyle = '#0a1420';
  ctx.fillRect(L.mapX, L.mapY, L.mapW, L.mapH);
  const k = viewScalePx(L);
  const dx = L.mapX + L.mapW / 2 - view.cx * k;
  const dy = L.mapY + L.mapH / 2 - view.cy * k;
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(baseCanvas, 0, 0, BASE_W, BASE_H, dx, dy, BASE_W * k, BASE_H * k);
  drawGuidedRoute(ctx, G.currentObjective?.guide?.points, k, dx, dy, 2);

  const boxes = [];
  drawRiverLabels(ctx, L, boxes);
  drawDistrictLabels(ctx, L, boxes);
  drawTransitLabels(ctx, L, boxes);
  drawPoiLabels(ctx, L, boxes);
  drawLandmarkLabels(ctx, L, boxes);
  drawDynamic(ctx, L, boxes);
  ctx.restore();

  ctx.strokeStyle = 'rgba(61,240,255,0.22)';
  ctx.lineWidth = 1;
  ctx.strokeRect(L.mapX - 0.5, L.mapY - 0.5, L.mapW + 1, L.mapH + 1);
  drawPanel(ctx, L);
}

/* ------------------------------------------------------------
   交互
   ------------------------------------------------------------ */
export function bigMapPointToWorld(canvas, px, py) {
  if (!canvas || !baseCtx) return null;
  const L = lastLayout || bigMapLayout(canvas.width, canvas.height);
  if (px < L.mapX || px > L.mapX + L.mapW || py < L.mapY || py > L.mapY + L.mapH) return null;
  const [bx, by] = mapToView(L, px, py);
  if (bx < 0 || by < 0 || bx > BASE_W || by > BASE_H) return null;
  return { x: worldX(bx), z: worldZ(by) };
}

export function mapViewInfo() {
  return { zoom: view.zoom, cx: view.cx, cy: view.cy };
}

function isCanvasVisible(canvas) {
  if (!canvas) return false;
  const r = canvas.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  for (let el = canvas; el; el = el.parentElement) {
    if (el.classList && el.classList.contains('hidden')) return false;
  }
  return true;
}

export function attachMapControls(canvas, opts = {}) {
  if (!canvas) return () => {};
  const redraw = typeof opts.redraw === 'function' ? opts.redraw : () => drawBigMap(canvas);
  const onWaypoint = typeof opts.onWaypoint === 'function' ? opts.onWaypoint : null;
  const onToast = typeof opts.onToast === 'function' ? opts.onToast : null;

  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; redraw(); });
  };
  const toCanvasPx = (e) => {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return {
      px: ((e.clientX - r.left) / r.width) * canvas.width,
      py: ((e.clientY - r.top) / r.height) * canvas.height,
    };
  };
  const zoomAt = (px, py, nextZoom) => {
    const L = bigMapLayout(canvas.width, canvas.height);
    const z = Math.min(VIEW_MAX_ZOOM, Math.max(VIEW_MIN_ZOOM, nextZoom));
    if (Math.abs(z - view.zoom) < 1e-4) return;
    const [bx, by] = mapToView(L, px, py);
    view.zoom = z;
    const k = viewScalePx(L);
    view.cx = bx - (px - L.mapX - L.mapW / 2) / k;
    view.cy = by - (py - L.mapY - L.mapH / 2) / k;
    viewClamp();
  };

  let dragging = false, lastX = 0, lastY = 0, pressD = 0, pressX = 0, pressY = 0;
  let clickTimer = 0, pendingPt = null;
  const CLICK_DELAY = 280;

  const inMap = (L, px, py) => px >= L.mapX && px <= L.mapX + L.mapW && py >= L.mapY && py <= L.mapY + L.mapH;

  const onWheel = (e) => {
    const pt = toCanvasPx(e);
    if (!pt) return;
    const L = bigMapLayout(canvas.width, canvas.height);
    if (!inMap(L, pt.px, pt.py)) return;
    e.preventDefault();
    zoomAt(pt.px, pt.py, view.zoom * Math.exp(-e.deltaY * 0.0016));
    schedule();
  };
  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    const pt = toCanvasPx(e);
    if (!pt) return;
    const L = bigMapLayout(canvas.width, canvas.height);
    if (!inMap(L, pt.px, pt.py)) return;
    if (e.detail >= 2) { clearTimeout(clickTimer); clickTimer = 0; pendingPt = null; }
    dragging = true;
    pressD = 0;
    lastX = pressX = pt.px;
    lastY = pressY = pt.py;
    try { canvas.setPointerCapture?.(e.pointerId); } catch { /* synthetic */ }
  };
  const onPointerMove = (e) => {
    if (!dragging) return;
    const pt = toCanvasPx(e);
    if (!pt) return;
    const dx = pt.px - lastX, dy = pt.py - lastY;
    if (!dx && !dy) return;
    lastX = pt.px; lastY = pt.py;
    pressD = Math.hypot(pt.px - pressX, pt.py - pressY);
    if (pressD <= 4) return;
    const L = bigMapLayout(canvas.width, canvas.height);
    const k = viewScalePx(L);
    view.cx -= dx / k;
    view.cy -= dy / k;
    viewClamp();
    if (!canvas.classList.contains('dragging')) canvas.classList.add('dragging');
    schedule();
  };
  const onPointerUp = (e) => {
    if (!dragging) return;
    dragging = false;
    try { canvas.releasePointerCapture?.(e.pointerId); } catch { /* released */ }
    canvas.classList.remove('dragging');
    if (pressD > 4) return;
    const pt = toCanvasPx(e);
    if (!pt) return;
    pendingPt = pt;
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      clickTimer = 0;
      const p0 = pendingPt;
      pendingPt = null;
      if (!p0) return;
      const world = bigMapPointToWorld(canvas, p0.px, p0.py);
      if (!world) { onToast?.('点在地图上', '右侧是地标档案'); return; }
      const L = bigMapLayout(canvas.width, canvas.height);
      let stop, distance = 8 ** 2;
      for (const station of G.transit?.stations ?? []) {
        const [x, y] = viewToMap(L, baseX(station.x), baseY(station.z));
        const d2 = (x - p0.px) ** 2 + (y - p0.py) ** 2;
        if (d2 < distance) { stop = station; distance = d2; }
      }
      if (stop) {
        onWaypoint?.({ x: stop.x, z: stop.z, station: `${stop.line.name} ${stop.name}` });
        schedule();
        return;
      }
      onWaypoint?.(world);
      schedule();
    }, CLICK_DELAY);
  };
  const onPointerCancel = () => {
    dragging = false; pressD = 0;
    canvas.classList.remove('dragging');
  };
  const onContextMenu = (e) => {
    e.preventDefault();
    onWaypoint?.(null);
    schedule();
  };
  const onDblClick = (e) => {
    e.preventDefault();
    clearTimeout(clickTimer); clickTimer = 0; pendingPt = null;
    resetMapView(); schedule();
  };
  const onKeyDown = (e) => {
    if (!isCanvasVisible(canvas)) return;
    if (e.key === '+' || e.key === '=') { zoomAt(canvas.width / 2, canvas.height / 2, view.zoom * 1.25); schedule(); e.preventDefault(); }
    else if (e.key === '-' || e.key === '_') { zoomAt(canvas.width / 2, canvas.height / 2, view.zoom * 0.8); schedule(); e.preventDefault(); }
    else if (e.key === '0') { resetMapView(); schedule(); e.preventDefault(); }
  };

  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);
  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('dblclick', onDblClick);
  addEventListener('keydown', onKeyDown);

  return () => {
    if (raf) cancelAnimationFrame(raf);
    clearTimeout(clickTimer);
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointercancel', onPointerCancel);
    canvas.removeEventListener('contextmenu', onContextMenu);
    canvas.removeEventListener('dblclick', onDblClick);
    removeEventListener('keydown', onKeyDown);
  };
}
