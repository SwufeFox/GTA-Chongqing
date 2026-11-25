/* ============================================================
   minimap.js — 雷达小地图 + 全城地图
   基础地图一次性预渲染到离屏 canvas：
     · 江面按离岸距离做深浅渐变，岸内侧微光 + 确定性细流线
     · 陆地按区域配色 + 高程明暗 + 确定性噪声
     · 街道按「支路 / 干线」分级，路口补圆角接头盘，桥面单独加护栏
     · 建筑用城市碰撞盒的真实轮廓，顶面偏亮、底边压暗
     · 区域边界 1px 虚线（只在全图）
   雷达每帧只裁切可视源矩形（旋转包围盒），全图额外画地名、地标和动态标记。
   ============================================================ */

import { G } from './state.js';
import {
  MAP_W, MAP_H, CELL, DISTRICTS, LANDMARKS, RIVERS, SPANS, HILLS,
  cellToWorld, districtOf, worldToCell,
} from './mapdata.js';
import { getLastKnownPos, getSearchRadius, getDropFlash, isPlayerSeen } from './wanted.js';
import { SPRAY_SHOPS } from './paint.js';
import { SHOP_POINTS, PROPERTIES } from './economy.js';
import { ROAD_W, WALK_W } from './world/streets.js';

/* 副业点位置（与 jobs.js 保持一致） */
const ACTIVITIES = [
  { id: 'taxi', cx: 61, cy: 49, color: '#f2b21c', label: '出租' },
  { id: 'vigilante', cx: 66, cy: 62, color: '#3d8bff', label: '赏金' },
  { id: 'rampage', cx: 90, cy: 74, color: '#c45bff', label: '横冲' },
];

/* 地标图标：一个色块 + 一个汉字，完整名字在右侧档案里 */
const LANDMARK_STYLE = {
  wugong:      { color: '#ffd23d', glyph: '井' },
  ropeway:     { color: '#6bffc4', glyph: '索' },
  radio:       { color: '#ffd23d', glyph: '播' },
  transmitter: { color: '#ff2e88', glyph: '塔' },
  hq:          { color: '#ff2e88', glyph: '总' },
  studio:      { color: '#c45bff', glyph: '制' },
  police:      { color: '#4f9dff', glyph: '警' },
  hospital:    { color: '#6bffc4', glyph: '医' },
  market:      { color: '#ff8a3d', glyph: '市' },
  safehouse:   { color: '#ffd23d', glyph: '家' },
  club:        { color: '#ff6bd6', glyph: '夜' },
  hangar:      { color: '#3df0ff', glyph: '机' },
  apartment:   { color: '#3df0ff', glyph: '楼' },
  gates:       { color: '#3df0ff', glyph: '闸' },
  archive:     { color: '#c45bff', glyph: '档' },
  depot:       { color: '#ffb43d', glyph: '修' },
  coastguard:  { color: '#4f9dff', glyph: '航' },
  press:       { color: '#ff8a3d', glyph: '印' },
};

const BRIDGE_NAMES = {
  chaotianmen_bridge: '朝天门大桥',
  jialing_bridge: '嘉陵江大桥',
  dongshuimen: '东水门大桥',
  cableway: '长江索道',
  daping: '大渡口大桥',
  huanghuayuan: '黄花园大桥',
  caotangba: '菜园坝大桥',
  liangjiang: '渝北便桥',
};

const HILL_NAMES = {
  nanshan: '南山',
  jinyun: '缙云山',
  tongluo: '铜锣山',
  eleping: '鹅岭',
  dashan: '大山',
  beibei: '北碚山',
  luoquan: '洛碛山',
};

const FONT = '"Noto Sans SC","Microsoft YaHei","PingFang SC",sans-serif';

/* 底图每格像素数。雷达和全图都从这张底图裁切 / 缩放。 */
const BASE_SCALE = 12;
const BASE_W = MAP_W * BASE_SCALE;
const BASE_H = MAP_H * BASE_SCALE;
const ROAD_SHOULDER_M = ROAD_W + WALK_W * 2;

let baseCanvas = null;
let baseCtx = null;
let baseMap = null;
let baseCity = null;

/* 全图视图：缩放（1..3.2）与视图中心（底图像素，旋转坐标） */
const VIEW_MIN_ZOOM = 1;
const VIEW_MAX_ZOOM = 3.2;
const view = { zoom: 1, cx: BASE_W / 2, cy: BASE_H / 2 };

/* 街名（由 world/roadnames.js 生成，首次打开全图时懒加载） */
let streetNames = null;
let streetNamesLoading = false;
let roadNamesMissing = false;   // 模块不存在 / 构建失败：整局跳过（buildMinimapBase 会复位）

/* 区域边界线段（底图像素坐标，构建期算一次）与最近一次全图画布 */
let districtBorderSegs = [];
let lastBigCanvas = null;

/* ------------------------------------------------------------
   小工具
   ------------------------------------------------------------ */
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 确定性 0..1 哈希（只用于底图纹理，不影响城市生成） */
function cellHash(x, y) {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function hexRgb(hex) {
  let h = String(hex || '#000').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixRgb(a, b, t) {
  const k = clamp01(t);
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function rgbCss(c, a = 1) {
  const r = Math.round(clamp01(c[0] / 255) * 255);
  const g = Math.round(clamp01(c[1] / 255) * 255);
  const b = Math.round(clamp01(c[2] / 255) * 255);
  return a >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a})`;
}

/** 格坐标（可带小数）→ 世界坐标；u=0 是地图西边缘 */
const cellCoordToWorld = (u, v) => ({
  x: (u - MAP_W / 2) * CELL,
  z: (v - MAP_H / 2) * CELL,
});

const cellCenterWorld = (cx, cy) => cellCoordToWorld(cx + 0.5, cy + 0.5);

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, rr);
    return;
  }
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function strokeRoadPx(ctx, segs, widthPx, color) {
  if (!segs.length) return;
  const path = new Path2D();
  for (const s of segs) {
    path.moveTo(s[0], s[1]);
    path.lineTo(s[2], s[3]);
  }
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.lineWidth = widthPx;
  ctx.stroke(path);
  ctx.restore();
}

/**
 * 高分辨率坡面明暗：在 600×450 的网格上双线性采样高程场，
 * 再平滑放大覆盖全城。道路和建筑也跟着山体受光，城市不再像平铺的格子纸。
 */
function drawReliefOverlay(ctx, map) {
  const RSCALE = BASE_SCALE / 2;
  const RW = MAP_W * RSCALE;
  const RH = MAP_H * RSCALE;
  const c = document.createElement('canvas');
  c.width = RW;
  c.height = RH;
  const g = c.getContext('2d');
  const img = g.createImageData(RW, RH);
  const d = img.data;

  const cells = map.cells;
  const heights = map.height;
  const hAt = (x, y) => {
    if (x < 0 || y < 0 || x >= MAP_W || y >= MAP_H) return 0;
    const i = y * MAP_W + x;
    return cells[i] === 1 ? (heights[i] || 0) : 0;
  };
  const sampleHeight = (bx, by) => {
    const u = bx / BASE_SCALE - 0.5;
    const v = by / BASE_SCALE - 0.5;
    const x0 = Math.floor(u);
    const y0 = Math.floor(v);
    const tx = u - x0;
    const ty = v - y0;
    const h00 = hAt(x0, y0);
    const h10 = hAt(x0 + 1, y0);
    const h01 = hAt(x0, y0 + 1);
    const h11 = hAt(x0 + 1, y0 + 1);
    const a = h00 + (h10 - h00) * tx;
    const b = h01 + (h11 - h01) * tx;
    return a + (b - a) * ty;
  };

  const metersPerPixel = CELL / BASE_SCALE;
  const step = 2; // 以全分辨率底图的 2 px 为采样步长
  for (let y = 0; y < RH; y++) {
    const baseY = y * 2;
    for (let x = 0; x < RW; x++) {
      const baseX = x * 2;
      const cx = Math.floor(baseX / BASE_SCALE);
      const cy = Math.floor(baseY / BASE_SCALE);
      const o = (y * RW + x) * 4;
      if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H || cells[cy * MAP_W + cx] !== 1) {
        d[o + 3] = 0;
        continue;
      }
      const hL = sampleHeight(baseX - step, baseY);
      const hR = sampleHeight(baseX + step, baseY);
      const hU = sampleHeight(baseX, baseY - step);
      const hD = sampleHeight(baseX, baseY + step);
      const span = step * metersPerPixel * 2;
      const gx = (hR - hL) / span;
      const gz = (hD - hU) / span;
      const shade = clamp01(0.5 + (-gx - gz) * 2.6);
      const amp = Math.abs(shade - 0.5) * 2;
      /* 朝光坡暖白、背光坡冷黑，避免把整张图洗成灰白 */
      const v = shade < 0.5 ? 0 : 255;
      d[o] = v;
      d[o + 1] = shade < 0.5 ? 0 : 236;
      d[o + 2] = shade < 0.5 ? 0 : 204;
      const alpha = shade < 0.5 ? amp * 86 : amp * 58;
      d[o + 3] = Math.round(clamp01(alpha));
    }
  }
  g.putImageData(img, 0, 0);
  ctx.save();
  ctx.globalAlpha = 0.9;
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(c, 0, 0, RW, RH, 0, 0, BASE_W, BASE_H);
  ctx.restore();
}

/**
 * 等高线：在与底图同位的高程场上跑 marching squares。
 * 采样网格是 2× 密度（步长 BASE_SCALE/2），高程用双线性插值取，
 * 末端与地图边缘对齐，插值后的线段不再是一格一折的锯齿。
 * 每 20 m 一条，50 m 的整数倍加亮；水面格不参与，所以江面上不画。
 * 构建期只跑一次。
 */
function drawTerrainContours(ctx, map) {
  const STEP = BASE_SCALE / 2;            // 半格采样步长（像素）
  const SW = MAP_W * 2 - 1;               // 采样点落在格中心与格边界上
  const SH = MAP_H * 2 - 1;
  const cells = map.cells;
  const height = map.height;
  /* 20 m 等间距细线；50 m 的整数倍（50 / 100）作为加亮主线 */
  const levels = [20, 40, 50, 60, 80, 100, 120, 140];

  const hAt = (x, y) => (
    x < 0 || y < 0 || x >= MAP_W || y >= MAP_H ? 0 : (height[y * MAP_W + x] || 0)
  );

  /* 半格网格：格中心的原始高程之间做双线性插值，等值线因此是平滑的斜线。
     掩码要求采样点左右两侧的格都是陆地，江岸处不会把线压进水面。 */
  const grid = new Float32Array(SW * SH);
  const mask = new Uint8Array(SW * SH);
  const landAt = (x, y) => (
    x >= 0 && y >= 0 && x < MAP_W && y < MAP_H && cells[y * MAP_W + x] === 1
  );
  for (let sy = 0; sy < SH; sy++) {
    const v = sy / 2;                     // 格坐标，整数 = 格中心
    const y0 = Math.floor(v);
    const ty = v - y0;
    for (let sx = 0; sx < SW; sx++) {
      const u = sx / 2;
      const x0 = Math.floor(u);
      const tx = u - x0;
      const k = sy * SW + sx;
      const y1 = ty > 0 ? y0 + 1 : y0;
      const x1 = tx > 0 ? x0 + 1 : x0;
      if (!landAt(x0, y0) || !landAt(x1, y0) || !landAt(x0, y1) || !landAt(x1, y1)) {
        mask[k] = 0;
        continue;
      }
      const h00 = hAt(x0, y0), h10 = hAt(x0 + 1, y0);
      const h01 = hAt(x0, y0 + 1), h11 = hAt(x0 + 1, y0 + 1);
      const a = h00 + (h10 - h00) * tx;
      const b = h01 + (h11 - h01) * tx;
      grid[k] = a + (b - a) * ty;
      mask[k] = 1;
    }
  }

  /* 半格网格 → 底图像素：格中心在 (x+0.5)*BASE_SCALE */
  const px = (sx) => (sx / 2 + 0.5) * BASE_SCALE;
  const py = (sy) => (sy / 2 + 0.5) * BASE_SCALE;

  for (const level of levels) {
    const seg = [];
    for (let sy = 0; sy < SH - 1; sy++) {
      for (let sx = 0; sx < SW - 1; sx++) {
        const i = sy * SW + sx;
        if (!mask[i] || !mask[i + 1] || !mask[i + SW] || !mask[i + SW + 1]) continue;
        const h00 = grid[i], h10 = grid[i + 1];
        const h01 = grid[i + SW], h11 = grid[i + SW + 1];
        let below = 0;
        if (h00 < level) below++;
        if (h10 < level) below++;
        if (h01 < level) below++;
        if (h11 < level) below++;
        if (below === 0 || below === 4) continue;

        const x0 = px(sx), y0 = py(sy);
        const x1 = x0 + STEP, y1 = y0 + STEP;
        const hit = [];
        const edge = (ha, hb, ax, ay, bx, by) => {
          if ((ha < level) === (hb < level)) return;
          const t = (level - ha) / (hb - ha);
          hit.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
        };
        edge(h00, h10, x0, y0, x1, y0);
        edge(h10, h11, x1, y0, x1, y1);
        edge(h01, h11, x0, y1, x1, y1);
        edge(h00, h01, x0, y0, x0, y1);

        if (hit.length === 2) {
          seg.push(hit[0], hit[1]);
        } else if (hit.length === 4) {
          /* 鞍点：按端点距离最短的方式配对，两段不会交叉成 X */
          const d02 = (hit[0][0] - hit[2][0]) ** 2 + (hit[0][1] - hit[2][1]) ** 2;
          const d03 = (hit[0][0] - hit[3][0]) ** 2 + (hit[0][1] - hit[3][1]) ** 2;
          if (d02 <= d03) seg.push(hit[0], hit[2], hit[1], hit[3]);
          else seg.push(hit[0], hit[3], hit[1], hit[2]);
        }
      }
    }
    if (!seg.length) continue;

    ctx.save();
    ctx.beginPath();
    for (let i = 0; i < seg.length; i += 2) {
      const a = seg[i], b = seg[i + 1];
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
    }
    const major = level % 50 === 0;
    ctx.strokeStyle = major ? 'rgba(218,240,252,0.58)' : 'rgba(178,206,226,0.26)';
    ctx.lineWidth = major ? 1.5 : 1;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }
}

/* ------------------------------------------------------------
   底图构建
   ------------------------------------------------------------ */
export function buildMinimapBase(map, city = null) {
  if (!map) return;
  baseMap = map;
  baseCity = city || null;
  resetMapView();
  districtBorderSegs = collectDistrictBorders(map);
  streetNames = null;          // 新地图 / 新路网要重新取街名
  streetNamesLoading = false;
  roadNamesMissing = false;    // 上一次的 import 失败不能把本局街名永久关掉

  baseCanvas = document.createElement('canvas');
  baseCanvas.width = BASE_W;
  baseCanvas.height = BASE_H;
  baseCtx = baseCanvas.getContext('2d');
  baseCtx.imageSmoothingEnabled = true;

  const n = MAP_W * MAP_H;

  /* 水面离岸距离：多源 BFS（只从陆地出发），用于江面深浅渐变 */
  const depth = new Uint16Array(n).fill(65535);
  const queue = new Int32Array(n);
  let qh = 0, qt = 0;
  for (let i = 0; i < n; i++) {
    if (map.cells[i] === 1) { depth[i] = 0; queue[qt++] = i; }
  }
  while (qh < qt) {
    const i = queue[qh++];
    const d = depth[i] + 1;
    const x = i % MAP_W, y = (i / MAP_W) | 0;
    if (x > 0) {
      const k = i - 1;
      if (depth[k] === 65535) { depth[k] = d; queue[qt++] = k; }
    }
    if (x < MAP_W - 1) {
      const k = i + 1;
      if (depth[k] === 65535) { depth[k] = d; queue[qt++] = k; }
    }
    if (y > 0) {
      const k = i - MAP_W;
      if (depth[k] === 65535) { depth[k] = d; queue[qt++] = k; }
    }
    if (y < MAP_H - 1) {
      const k = i + MAP_W;
      if (depth[k] === 65535) { depth[k] = d; queue[qt++] = k; }
    }
  }

  /* 低分辨率区域色 → 双线性放大，得到柔和的岸线 / 区域过渡 */
  const zone = document.createElement('canvas');
  zone.width = MAP_W;
  zone.height = MAP_H;
  const zctx = zone.getContext('2d');
  const img = zctx.createImageData(MAP_W, MAP_H);
  const pix = img.data;
  const deepWater = [5, 17, 33];
  const shallowWater = [17, 47, 74];

  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      let c;
      if (map.cells[i] !== 1) {
        const waterT = Math.min(depth[i] === 65535 ? 14 : depth[i], 14) / 14;
        c = mixRgb(shallowWater, deepWater, waterT);
        const ripple = cellHash(x + 7, y + 13) * 4;
        c = [c[0] + ripple, c[1] + ripple * 1.2, c[2] + ripple * 1.4];
      } else {
        const di = map.dist[i];
        const region = di >= 0 ? DISTRICTS[di] : null;
        const h = map.height[i] || 0;
        const elev = Math.pow(clamp01(h / 150), 0.80);

        /* 地形主色：低处偏青灰，高处偏黄褐；区域色只做轻 tint */
        const terrain = mixRgb([44, 66, 70], [160, 136, 96], elev);
        const tint = region
          ? mixRgb(hexRgb(region.fill), [60, 70, 80], 0.55)
          : [45, 52, 60];
        c = mixRgb(terrain, tint, 0.14);

        /* 西北光源的坡面明暗：山脊朝光、谷地背光 */
        const hL = x > 0 && map.cells[i - 1] === 1 ? (map.height[i - 1] || 0) : h;
        const hR = x < MAP_W - 1 && map.cells[i + 1] === 1 ? (map.height[i + 1] || 0) : h;
        const hU = y > 0 && map.cells[i - MAP_W] === 1 ? (map.height[i - MAP_W] || 0) : h;
        const hD = y < MAP_H - 1 && map.cells[i + MAP_W] === 1 ? (map.height[i + MAP_W] || 0) : h;
        const gx = (hR - hL) / (2 * CELL);
        const gz = (hD - hU) / (2 * CELL);
        const shade = clamp01(0.50 + (-gx - gz) * 2.2);
        if (shade < 0.5) c = mixRgb(c, [12, 16, 20], (0.5 - shade) * 0.38);
        else c = mixRgb(c, [178, 186, 190], (shade - 0.5) * 0.24);

        if (map.green[i]) c = mixRgb(c, [28, 72, 46], 0.50);
        if (region && region.neon) c = mixRgb(c, hexRgb(region.neon), 0.055);
        /* 道路格只轻微压暗，具体路面留给上层线条，避免整张图变成灰格子 */
        if (map.road[i]) c = mixRgb(c, [58, 66, 74], 0.14);
        const noise = (cellHash(x + 17, y + 31) - 0.5) * 9;
        c = [c[0] + noise, c[1] + noise, c[2] + noise];
      }
      const o = i * 4;
      pix[o] = c[0];
      pix[o + 1] = c[1];
      pix[o + 2] = c[2];
      pix[o + 3] = 255;
    }
  }
  zctx.putImageData(img, 0, 0);

  baseCtx.drawImage(zone, 0, 0, MAP_W, MAP_H, 0, 0, BASE_W, BASE_H);

  /* 先把地形光影铺在地表，再画道路/建筑；城市细节保持边缘清晰 */
  drawReliefOverlay(baseCtx, map);

  /* 岸线：只在地/水边界画一圈冷色细线，让江岸有清晰轮廓 */
  baseCtx.save();
  baseCtx.beginPath();
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (map.cells[i] !== 1) continue;
      const x0 = x * BASE_SCALE, y0 = y * BASE_SCALE;
      const x1 = x0 + BASE_SCALE, y1 = y0 + BASE_SCALE;
      if (x + 1 < MAP_W && map.cells[i + 1] === 0) {
        baseCtx.moveTo(x1, y0); baseCtx.lineTo(x1, y1);
      }
      if (x > 0 && map.cells[i - 1] === 0) {
        baseCtx.moveTo(x0, y0); baseCtx.lineTo(x0, y1);
      }
      if (y + 1 < MAP_H && map.cells[i + MAP_W] === 0) {
        baseCtx.moveTo(x0, y1); baseCtx.lineTo(x1, y1);
      }
      if (y > 0 && map.cells[i - MAP_W] === 0) {
        baseCtx.moveTo(x0, y0); baseCtx.lineTo(x1, y0);
      }
    }
  }
  baseCtx.strokeStyle = 'rgba(112,172,210,0.30)';
  baseCtx.lineWidth = 1.3;
  baseCtx.stroke();
  baseCtx.restore();

  /* 岸线内侧微光：向陆地一侧散一圈极淡的冷光，江岸与街区自然分开 */
  baseCtx.save();
  baseCtx.beginPath();
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (map.cells[i] !== 1) continue;
      const x0 = x * BASE_SCALE, y0 = y * BASE_SCALE;
      const x1 = x0 + BASE_SCALE, y1 = y0 + BASE_SCALE;
      if (x + 1 < MAP_W && map.cells[i + 1] === 0) {
        baseCtx.moveTo(x1, y0); baseCtx.lineTo(x1, y1);
      }
      if (x > 0 && map.cells[i - 1] === 0) {
        baseCtx.moveTo(x0, y0); baseCtx.lineTo(x0, y1);
      }
      if (y + 1 < MAP_H && map.cells[i + MAP_W] === 0) {
        baseCtx.moveTo(x0, y1); baseCtx.lineTo(x1, y1);
      }
      if (y > 0 && map.cells[i - MAP_W] === 0) {
        baseCtx.moveTo(x0, y0); baseCtx.lineTo(x1, y0);
      }
    }
  }
  baseCtx.shadowColor = 'rgba(120,196,236,0.55)';
  baseCtx.shadowBlur = 5;
  baseCtx.strokeStyle = 'rgba(150,214,246,0.16)';
  baseCtx.lineWidth = 2.6;
  baseCtx.stroke();
  baseCtx.restore();

  /* 江面细流线：沿河道中心线平滑采样，再横向偏移出若干条长流线。
     位置 / 长度 / 偏移都由哈希决定，底图构建一次后完全静止，不会闪。 */
  const riverSamples = [];
  for (let r = 0; r < RIVERS.length; r++) {
    const pts = RIVERS[r].pts;
    /* Catmull-Rom 采样，把折线变成平滑曲线（仍以格坐标表示） */
    const curve = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)], p1 = pts[i];
      const p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
      const steps = 8;
      for (let s = 0; s < steps; s++) {
        const t = s / steps, t2 = t * t, t3 = t2 * t;
        const x = 0.5 * ((2 * p1[0]) + (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
        const y = 0.5 * ((2 * p1[1]) + (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
        curve.push([x * BASE_SCALE, y * BASE_SCALE]);
      }
    }
    curve.push([pts[pts.length - 1][0] * BASE_SCALE, pts[pts.length - 1][1] * BASE_SCALE]);
    riverSamples.push(curve);
  }

  /* 一段流线：从一个采样点出发，沿曲线前进若干步，左右轻微起伏 */
  const waterAtPx = (bx, by) => {
    const cx = Math.floor(bx / BASE_SCALE), cy = Math.floor(by / BASE_SCALE);
    if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return false;
    return map.cells[cy * MAP_W + cx] !== 1;
  };
  baseCtx.save();
  baseCtx.lineCap = 'round';
  baseCtx.lineJoin = 'round';
  for (let r = 0; r < riverSamples.length; r++) {
    const curve = riverSamples[r];
    const streaks = 26;
    for (let k = 0; k < streaks; k++) {
      const h0 = cellHash(k * 17 + r * 101, k * 29 + 7);
      const h1 = cellHash(k * 53 + 11, r * 71 + 3);
      const h2 = cellHash(k * 7 + r * 13, k * 91 + 5);
      let idx = Math.floor(h0 * (curve.length - 4)) + 1;
      const lateral = (h1 - 0.5) * 26;          // ±13 px 横向偏移
      const wobble = (h2 - 0.5) * 5;
      const steps = 8 + Math.floor(h0 * 22);    // 流线长度（采样步数）
      const path = [];
      for (let s = 0; s < steps && idx + s < curve.length; s++) {
        const j = idx + s;
        const a = curve[j - 1], b = curve[j];
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len, ny = dx / len;
        const off = lateral + wobble * Math.sin(s * 0.55 + h0 * 6.28);
        const px2 = b[0] + nx * off;
        const py2 = b[1] + ny * off;
        if (!waterAtPx(px2, py2)) break;
        path.push([px2, py2]);
      }
      if (path.length < 4) continue;
      /* 一次成形：内部按 alpha 分段描，端点自然消隐 */
      const grad = baseCtx.createLinearGradient(path[0][0], path[0][1],
        path[path.length - 1][0], path[path.length - 1][1]);
      const alpha = 0.10 + h1 * 0.14;
      grad.addColorStop(0, 'rgba(186,222,246,0)');
      grad.addColorStop(0.3, `rgba(196,228,248,${alpha.toFixed(3)})`);
      grad.addColorStop(0.7, `rgba(196,228,248,${alpha.toFixed(3)})`);
      grad.addColorStop(1, 'rgba(186,222,246,0)');
      baseCtx.strokeStyle = grad;
      baseCtx.lineWidth = 0.7 + h2 * 0.7;
      baseCtx.beginPath();
      baseCtx.moveTo(path[0][0], path[0][1]);
      for (let s = 1; s < path.length - 1; s++) {
        const mid = [(path[s][0] + path[s + 1][0]) / 2, (path[s][1] + path[s + 1][1]) / 2];
        baseCtx.quadraticCurveTo(path[s][0], path[s][1], mid[0], mid[1]);
      }
      const last = path[path.length - 1];
      baseCtx.lineTo(last[0], last[1]);
      baseCtx.stroke();
    }
  }
  baseCtx.restore();

  /* 陡坎：相邻陆地高差 ≥ 6 m 的地方描一条暗线，读出山城的台地 */
  baseCtx.save();
  baseCtx.beginPath();
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (map.cells[i] !== 1) continue;
      const h = map.height[i] || 0;
      const x0 = x * BASE_SCALE, y0 = y * BASE_SCALE;
      if (x + 1 < MAP_W && map.cells[i + 1] === 1 &&
          Math.abs((map.height[i + 1] || 0) - h) >= 6) {
        baseCtx.moveTo((x + 1) * BASE_SCALE, y0);
        baseCtx.lineTo((x + 1) * BASE_SCALE, y0 + BASE_SCALE);
      }
      if (y + 1 < MAP_H && map.cells[i + MAP_W] === 1 &&
          Math.abs((map.height[i + MAP_W] || 0) - h) >= 6) {
        baseCtx.moveTo(x0, (y + 1) * BASE_SCALE);
        baseCtx.lineTo(x0 + BASE_SCALE, (y + 1) * BASE_SCALE);
      }
    }
  }
  baseCtx.strokeStyle = 'rgba(8,12,18,0.32)';
  baseCtx.lineWidth = 1.1;
  baseCtx.stroke();
  baseCtx.restore();

  /* 绿地里的树点：两个/格，位置确定，不随画质变化 */
  baseCtx.save();
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (!map.green[i]) continue;
      for (let k = 0; k < 2; k++) {
        const hx = cellHash(x * 3 + k, y * 5 + k * 7);
        const hy = cellHash(x * 11 + k * 13, y * 2 + k);
        const px = (x + 0.16 + hx * 0.68) * BASE_SCALE;
        const py = (y + 0.16 + hy * 0.68) * BASE_SCALE;
        baseCtx.fillStyle = `rgba(62,122,84,${(0.36 + hx * 0.20).toFixed(2)})`;
        baseCtx.beginPath();
        baseCtx.arc(px, py, 0.55 + hy * 0.55, 0, Math.PI * 2);
        baseCtx.fill();
      }
    }
  }
  baseCtx.restore();

  /* 道路分级：先把路网拆成「横 / 纵向连续路段」，按长度与端点连通度
     判定干线（长且贯穿、端点 deg≥3 的路段），其余为支路。
     分级在路段层做，所以同一格只属于一条路段，不会出现双色拼接。 */
  const roadAt = (x, y) => (
    x >= 0 && y >= 0 && x < MAP_W && y < MAP_H && map.road[y * MAP_W + x] === 1
  );
  const roadDeg = new Uint8Array(MAP_W * MAP_H);
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (!map.road[i]) continue;
      let deg = 0;
      if (roadAt(x - 1, y)) deg++;
      if (roadAt(x + 1, y)) deg++;
      if (roadAt(x, y - 1)) deg++;
      if (roadAt(x, y + 1)) deg++;
      roadDeg[i] = deg;
    }
  }

  /* 干线判据：两端都是路口且足够长，或很长（贯穿全城的脊线） */
  const isArterial = (len, degA, degB) => {
    const mn = Math.min(degA, degB);
    return (len >= 6 && mn >= 3) || (len >= 20 && mn >= 2);
  };

  const arterialSegs = [];
  const localSegs = [];
  const bridgeSegs = [];   // 桥面段（不分级，统一单独加亮）
  const nodes = [];        // 路口 / 拐角接头盘
  const isolated = [];

  const pushRun = (x0, y0, x1, y1, len, degA, degB) => {
    const seg = [x0, y0, x1, y1];
    (isArterial(len, degA, degB) ? arterialSegs : localSegs).push(seg);
  };

  /* 横向路段 */
  for (let y = 0; y < MAP_H; y++) {
    let x = 0;
    while (x < MAP_W) {
      if (!roadAt(x, y)) { x++; continue; }
      const x0 = x;
      while (x + 1 < MAP_W && roadAt(x + 1, y)) x++;
      const len = x - x0 + 1;
      pushRun((x0 + 0.5) * BASE_SCALE, (y + 0.5) * BASE_SCALE,
        (x + 0.5) * BASE_SCALE, (y + 0.5) * BASE_SCALE,
        len, roadDeg[y * MAP_W + x0], roadDeg[y * MAP_W + x]);
      x++;
    }
  }
  /* 纵向路段 */
  for (let x = 0; x < MAP_W; x++) {
    let y = 0;
    while (y < MAP_H) {
      if (!roadAt(x, y)) { y++; continue; }
      const y0 = y;
      while (y + 1 < MAP_H && roadAt(x, y + 1)) y++;
      const len = y - y0 + 1;
      pushRun((x + 0.5) * BASE_SCALE, (y0 + 0.5) * BASE_SCALE,
        (x + 0.5) * BASE_SCALE, (y + 0.5) * BASE_SCALE,
        len, roadDeg[y0 * MAP_W + x], roadDeg[y * MAP_W + x]);
      y++;
    }
  }

  /* 逐格补格：上面按路段的整段归类，这里再按单格精细修边——
     把干线相邻的桥面记录到 bridgeSegs，并收集接头盘与孤立格 */
  const arterialMask = new Uint8Array(MAP_W * MAP_H);
  for (const [ax, ay, bx, by] of arterialSegs) {
    const c0x = Math.round(ax / BASE_SCALE - 0.5), c0y = Math.round(ay / BASE_SCALE - 0.5);
    const c1x = Math.round(bx / BASE_SCALE - 0.5), c1y = Math.round(by / BASE_SCALE - 0.5);
    if (c0y === c1y) {
      for (let cx = c0x; cx <= c1x; cx++) arterialMask[c0y * MAP_W + cx] = 1;
    } else {
      for (let cy = c0y; cy <= c1y; cy++) arterialMask[cy * MAP_W + c0x] = 1;
    }
  }

  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (!map.road[i]) continue;
      const deg = roadDeg[i];
      if (deg === 0) { isolated.push(i); continue; }
      /* 接头盘：路口（deg≥3）与拐角（deg=2 但一横一纵）都补圆 */
      const hz = roadAt(x - 1, y) || roadAt(x + 1, y);
      const vt = roadAt(x, y - 1) || roadAt(x, y + 1);
      if (deg >= 3 || (deg === 2 && hz && vt)) nodes.push(i);
      const px0 = (x + 0.5) * BASE_SCALE, py0 = (y + 0.5) * BASE_SCALE;
      if (map.cells[i] === 2) {
        /* 桥面格经常沿对角线排布（正交网格上的斜桥），八邻域都要接上，
           否则每格只剩一个圆点，连不成一条桥。 */
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (dx < 0 || (dx === 0 && dy < 0)) continue;   // 只取一半，避免重复
            const nx = x + dx, ny = y + dy;
            if (!roadAt(nx, ny)) continue;
            bridgeSegs.push([px0, py0,
              (nx + 0.5) * BASE_SCALE, (ny + 0.5) * BASE_SCALE]);
          }
        }
      }
    }
  }

  /* ---------- 底图道路：支路 → 干线（含深色描边）→ 接头盘 → 桥面 ---------- */
  const roadW = (ROAD_W - 4.5) / CELL * BASE_SCALE;
  const shoulderW = (ROAD_SHOULDER_M - 9) / CELL * BASE_SCALE;
  const artW = roadW * 1.5;
  const artShoulderW = shoulderW * 1.5;

  /* 支路 */
  strokeRoadPx(baseCtx, localSegs, shoulderW, '#525c66');
  strokeRoadPx(baseCtx, localSegs, roadW, '#3d4652');

  /* 干线：先描一圈深色边，再压上更宽的亮沥青；路面因此比支路宽 1.5× */
  if (arterialSegs.length) {
    strokeRoadPx(baseCtx, arterialSegs, artShoulderW + 1.6, 'rgba(9,14,22,0.62)');
    strokeRoadPx(baseCtx, arterialSegs, artShoulderW, '#68737f');
    strokeRoadPx(baseCtx, arterialSegs, artW, '#4a5563');
  }

  /* 接头盘：路口圆角化，消除折角缺口与锯齿。
     每个接头先铺外圈（人行走道），再压内圈（沥青），两级各用本色。 */
  baseCtx.save();
  const jointArtOuter = new Path2D();
  const jointArtInner = new Path2D();
  const jointLocalOuter = new Path2D();
  const jointLocalInner = new Path2D();
  const disc = (path, cx0, cy0, r) => {
    path.moveTo(cx0 + r, cy0);
    path.arc(cx0, cy0, r, 0, Math.PI * 2);
  };
  for (const i of nodes) {
    const x = i % MAP_W, y = (i / MAP_W) | 0;
    const cx0 = (x + 0.5) * BASE_SCALE, cy0 = (y + 0.5) * BASE_SCALE;
    if (arterialMask[i]) {
      disc(jointArtOuter, cx0, cy0, artShoulderW * 0.5);
      disc(jointArtInner, cx0, cy0, artW * 0.5);
    } else {
      disc(jointLocalOuter, cx0, cy0, shoulderW * 0.5);
      disc(jointLocalInner, cx0, cy0, roadW * 0.5);
    }
  }
  baseCtx.fillStyle = '#525c66';
  baseCtx.fill(jointLocalOuter);
  baseCtx.fillStyle = '#3d4652';
  baseCtx.fill(jointLocalInner);
  baseCtx.fillStyle = '#68737f';
  baseCtx.fill(jointArtOuter);
  baseCtx.fillStyle = '#4a5563';
  baseCtx.fill(jointArtInner);
  baseCtx.restore();

  if (bridgeSegs.length) {
    /* 桥面整体铺设：八邻域连通（斜桥在正交格上就是台阶状），
       不再逐格画护栏，避免桥面被交叉线切成网格。 */
    strokeRoadPx(baseCtx, bridgeSegs, artShoulderW * 0.92, '#7d8896');
    strokeRoadPx(baseCtx, bridgeSegs, artW * 0.92, '#596574');

    /* 护栏只沿「桥面 → 江面」的外缘画：内侧（接陆地/接下一格桥）不画 */
    baseCtx.save();
    baseCtx.beginPath();
    const inset = Math.max(2.6, artShoulderW * 0.44);
    for (let y = 0; y < MAP_H; y++) {
      for (let x = 0; x < MAP_W; x++) {
        const i = y * MAP_W + x;
        if (map.cells[i] !== 2) continue;
        const x0 = x * BASE_SCALE, y0 = y * BASE_SCALE;
        const x1 = x0 + BASE_SCALE, y1 = y0 + BASE_SCALE;
        const openAt = (nx, ny) => (
          nx >= 0 && ny >= 0 && nx < MAP_W && ny < MAP_H
            ? map.cells[ny * MAP_W + nx] === 0
            : true
        );
        const ext = inset * 0.85;   // 侧边两头外伸，转角处不留豁口
        if (openAt(x, y - 1)) {
          baseCtx.moveTo(x0 + inset, y0 + inset - ext);
          baseCtx.lineTo(x1 - inset, y0 + inset - ext);
        }
        if (openAt(x, y + 1)) {
          baseCtx.moveTo(x0 + inset, y1 - inset + ext);
          baseCtx.lineTo(x1 - inset, y1 - inset + ext);
        }
        if (openAt(x - 1, y)) {
          baseCtx.moveTo(x0 + inset - ext, y0 + inset);
          baseCtx.lineTo(x0 + inset - ext, y1 - inset);
        }
        if (openAt(x + 1, y)) {
          baseCtx.moveTo(x1 - inset + ext, y0 + inset);
          baseCtx.lineTo(x1 - inset + ext, y1 - inset);
        }
      }
    }
    baseCtx.strokeStyle = 'rgba(186,208,230,0.38)';
    baseCtx.lineWidth = 0.8;
    baseCtx.stroke();
    baseCtx.restore();
  }

  /* 中线虚线：只在干线画，避免每个路口都糊成一团 */
  baseCtx.save();
  baseCtx.setLineDash([BASE_SCALE * 0.85, BASE_SCALE * 0.75]);
  baseCtx.lineWidth = 0.6;
  baseCtx.strokeStyle = 'rgba(255,213,140,0.26)';
  const centerPath = new Path2D();
  for (const s of arterialSegs) {
    const lenPx = Math.abs(s[2] - s[0]) + Math.abs(s[3] - s[1]);
    if (lenPx < BASE_SCALE * 4) continue;
    centerPath.moveTo(s[0], s[1]);
    centerPath.lineTo(s[2], s[3]);
  }
  baseCtx.stroke(centerPath);
  baseCtx.restore();

  /* 断头 / 孤立路格：画成圆头停车湾 */
  baseCtx.save();
  for (const i of isolated) {
    const x = i % MAP_W, y = (i / MAP_W) | 0;
    const cx0 = (x + 0.5) * BASE_SCALE, cy0 = (y + 0.5) * BASE_SCALE;
    baseCtx.fillStyle = '#525c66';
    baseCtx.beginPath();
    baseCtx.arc(cx0, cy0, shoulderW * 0.5, 0, Math.PI * 2);
    baseCtx.fill();
    baseCtx.fillStyle = '#3d4652';
    baseCtx.beginPath();
    baseCtx.arc(cx0, cy0, roadW * 0.5, 0, Math.PI * 2);
    baseCtx.fill();
  }
  baseCtx.restore();

  /* 建筑轮廓：直接读城市碰撞盒的真实矩形。
     顶面偏亮、底边（南缘与西缘）压暗，形成克制的立体感；
     >120 m 的塔楼在顶部点亮一个标记，地标所在格铺专属符号底衬。 */
  if (baseCity && Array.isArray(baseCity.colliders)) {
    /* 地标底衬准备：地标格中心 + 专属颜色 */
    const padCells = new Map();
    for (const lm of LANDMARKS) {
      const style = LANDMARK_STYLE[lm.kind] || { color: '#8dd8ff', glyph: '·' };
      padCells.set(lm.cy * MAP_W + lm.cx, style);
    }

    baseCtx.save();
    for (const b of baseCity.colliders) {
      if (!(b.hw >= 3 && b.hd >= 3 && (b.h || 0) > 3)) continue;
      const bw = (b.hw * 2 / CELL) * BASE_SCALE;
      const bd = (b.hd * 2 / CELL) * BASE_SCALE;
      const bx = (b.x / CELL + MAP_W / 2) * BASE_SCALE;
      const by = (b.z / CELL + MAP_H / 2) * BASE_SCALE;
      const x0 = bx - bw / 2, y0 = by - bd / 2;
      const t = clamp01(((b.h || 0) - 4) / 160);
      const top = mixRgb([44, 51, 60], [104, 115, 128], 0.12 + t * 0.62);
      const base = mixRgb([20, 24, 30], [46, 52, 60], 0.10 + t * 0.40);

      if (b.h > 50) {
        baseCtx.fillStyle = 'rgba(2,6,12,0.22)';
        baseCtx.fillRect(x0 + 0.9, y0 + 0.9, bw, bd);
      }
      /* 底：整块偏暗 */
      baseCtx.fillStyle = rgbCss(base, 0.92);
      baseCtx.fillRect(x0, y0, bw, bd);
      /* 顶面：内缩一圈的亮块，制造「屋顶 + 墙脚」双色 */
      const inset = Math.min(bw, bd) > 5 ? 0.7 : 0.35;
      baseCtx.fillStyle = rgbCss(top, 0.94);
      baseCtx.fillRect(x0 + inset, y0 + inset, Math.max(0.4, bw - inset * 2),
        Math.max(0.4, bd - inset * 2));
      /* 底边（南、西）再压一道暗边，光从西北来 */
      baseCtx.fillStyle = 'rgba(4,8,13,0.42)';
      baseCtx.fillRect(x0, y0 + bd - 0.9, bw, 0.9);
      baseCtx.fillRect(x0, y0, 0.7, bd);
      baseCtx.strokeStyle = 'rgba(4,8,13,0.45)';
      baseCtx.lineWidth = 0.5;
      baseCtx.strokeRect(x0 + 0.25, y0 + 0.25, bw - 0.5, bd - 0.5);

      /* 塔楼：顶部点亮一个小十字标 */
      if (b.h > 120) {
        const cx0 = bx, cy0 = y0 + 1.4;
        baseCtx.fillStyle = 'rgba(255,226,150,0.92)';
        baseCtx.fillRect(cx0 - 0.6, cy0 - 1.6, 1.2, 3.2);
        baseCtx.fillRect(cx0 - 1.6, cy0 - 0.6, 3.2, 1.2);
        baseCtx.strokeStyle = 'rgba(255,246,214,0.55)';
        baseCtx.lineWidth = 0.6;
        baseCtx.beginPath();
        baseCtx.arc(cx0, cy0, 2.6, 0, Math.PI * 2);
        baseCtx.stroke();
      }
    }
    baseCtx.restore();

    /* 地标底衬：所在格铺一层低透明度符号色，让地标在全图上一眼认出 */
    baseCtx.save();
    for (const [i, style] of padCells) {
      const x = i % MAP_W, y = (i / MAP_W) | 0;
      const px0 = x * BASE_SCALE, py0 = y * BASE_SCALE;
      baseCtx.fillStyle = rgbCss(hexRgb(style.color), 0.13);
      baseCtx.fillRect(px0, py0, BASE_SCALE, BASE_SCALE);
      baseCtx.strokeStyle = rgbCss(hexRgb(style.color), 0.34);
      baseCtx.lineWidth = 0.8;
      baseCtx.beginPath();
      baseCtx.moveTo(px0 + 2.4, py0 + 2.4);
      baseCtx.lineTo(px0 + BASE_SCALE - 2.4, py0 + 2.4);
      baseCtx.lineTo(px0 + BASE_SCALE - 2.4, py0 + BASE_SCALE - 2.4);
      baseCtx.lineTo(px0 + 2.4, py0 + BASE_SCALE - 2.4);
      baseCtx.closePath();
      baseCtx.stroke();
    }
    baseCtx.restore();
  }

  /* 等高线压在街区之上：即使建筑很密，也能读出山脊与谷地 */
  drawTerrainContours(baseCtx, map);
}

/* ------------------------------------------------------------
   通缉搜索圈 + LKP（雷达与大地图共用）
   ------------------------------------------------------------ */
function drawSearchZone(ctx, x, y, rPx, flash, k = 1) {
  if (!(rPx > 0)) return;
  const t = G.time;

  const grad = ctx.createRadialGradient(x, y, rPx * 0.1, x, y, rPx);
  grad.addColorStop(0, 'rgba(255,64,80,0.03)');
  grad.addColorStop(0.7, 'rgba(255,64,80,0.11)');
  grad.addColorStop(1, 'rgba(255,64,80,0.30)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, rPx, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.setLineDash([6 * k, 5 * k]);
  ctx.lineDashOffset = -t * 9 * k;
  if (flash > 0) {
    const a = 0.55 + 0.45 * Math.abs(Math.sin(t * 18));
    ctx.strokeStyle = `rgba(255,240,240,${a.toFixed(2)})`;
    ctx.lineWidth = 2.6 * k;
  } else {
    const a = 0.72 + 0.1 * Math.sin(t * 2.6);
    ctx.strokeStyle = `rgba(255,96,110,${a.toFixed(2)})`;
    ctx.lineWidth = 1.9 * k;
  }
  ctx.beginPath();
  ctx.arc(x, y, rPx, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  const blink = flash > 0 ? (Math.sin(t * 24) > 0 ? 1 : 0.4) : 1;
  ctx.strokeStyle = 'rgba(0,0,0,0.7)';
  ctx.lineWidth = 4 * k;
  ctx.beginPath();
  ctx.arc(x, y, 5.5 * k, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = `rgba(255,58,70,${(0.95 * blink).toFixed(2)})`;
  ctx.lineWidth = 1.8 * k;
  ctx.beginPath();
  ctx.arc(x, y, 5.5 * k, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    ctx.moveTo(x + dx * 6.5 * k, y + dy * 6.5 * k);
    ctx.lineTo(x + dx * 10 * k, y + dy * 10 * k);
  }
  ctx.stroke();
  ctx.fillStyle = `rgba(255,225,225,${(0.95 * blink).toFixed(2)})`;
  ctx.beginPath();
  ctx.arc(x, y, 1.7 * k, 0, Math.PI * 2);
  ctx.fill();
}

/* ------------------------------------------------------------
   雷达
   ------------------------------------------------------------ */

/**
 * 雷达可视源矩形（底图像素，整数对齐）。
 * 雷达视口是旋转 + 缩放后的方形，反推到底图坐标后取轴对齐包围盒：
 * 半边长 = size/2/viewScale，旋转让两个轴向外扩 (|cos|+|sin|) 倍。
 * 再夹紧到 0..BASE_W/H，所以地图到边界时源矩形自然收窄。
 */
function radarSourceRect(px, py, viewScale, size, rot) {
  const c = Math.abs(Math.cos(rot)) + Math.abs(Math.sin(rot));
  const half = (size * 0.5 * c) / viewScale;
  /* 8 px 余量：旋转裁剪的圆角与边缘抗锯齿不会露出底噪 */
  const pad = 8;
  const sx = Math.max(0, Math.floor(px - half - pad));
  const sy = Math.max(0, Math.floor(py - half - pad));
  const ex = Math.min(BASE_W, Math.ceil(px + half + pad));
  const ey = Math.min(BASE_H, Math.ceil(py + half + pad));
  return { sx, sy, sw: Math.max(0, ex - sx), sh: Math.max(0, ey - sy) };
}

export function drawMinimap(ctx, size) {
  if (!baseCanvas) return;
  const p = G.player;
  if (!p) return;

  const SCALE = BASE_SCALE;
  /* 屏幕像素 / 格：步行 8.7、车内 6.3，和底图分辨率解耦 */
  const zoom = p.inVehicle ? 6.3 : 8.7;
  const viewScale = zoom / SCALE;
  /* 旋转坐标系里 1 屏幕像素对应的底图单位：标记尺寸不随底图分辨率变化 */
  const K = 1 / viewScale;

  ctx.save();
  ctx.clearRect(0, 0, size, size);

  const roundClip = () => {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(1.5, 1.5, size - 3, size - 3, 14);
    else ctx.rect(1.5, 1.5, size - 3, size - 3);
    ctx.clip();
  };

  roundClip();

  ctx.fillStyle = '#050b18';
  ctx.fillRect(0, 0, size, size);

  const px = (p.x / CELL + MAP_W / 2) * SCALE;
  const py = (p.z / CELL + MAP_H / 2) * SCALE;
  const mapRot = p.inVehicle ? (-p.inVehicle.angle - Math.PI / 2) : (p.angle - Math.PI);

  ctx.translate(size / 2, size / 2);
  ctx.rotate(mapRot);
  ctx.scale(viewScale, viewScale);
  ctx.translate(-px, -py);

  /* 只裁切可视区域：雷达是旋转的，先把视口反推到底图坐标，
     取轴对齐包围盒（半对角 = 边长/2·√2），再夹紧到 0..BASE_W/H。
     源矩形取整像素，平移时不会因亚像素采样而抖动。 */
  const src = radarSourceRect(px, py, viewScale, size, mapRot);
  ctx.imageSmoothingEnabled = true;
  if (src.sw > 0 && src.sh > 0) {
    ctx.drawImage(baseCanvas, src.sx, src.sy, src.sw, src.sh,
      src.sx, src.sy, src.sw, src.sh);
  }

  ctx.restore();

  /* 屏幕坐标工具：把底图像素转到雷达上的屏幕位置 */
  const cosR = Math.cos(mapRot), sinR = Math.sin(mapRot);
  const toScreen = (bx, by) => {
    const dx = (bx - px) * viewScale;
    const dy = (by - py) * viewScale;
    return [size / 2 + dx * cosR - dy * sinR, size / 2 + dx * sinR + dy * cosR];
  };

  const worldToMini = (wx, wz) => [
    (wx / CELL + MAP_W / 2) * SCALE,
    (wz / CELL + MAP_H / 2) * SCALE,
  ];

  /* 区域名：屏幕空间绘制，保持直立，做一次简单避让 */
  ctx.save();
  roundClip();
  const currentCell = worldToCell(p.x, p.z);
  const currentDistrict = baseMap
    ? districtOf(baseMap.dist, currentCell.cx, currentCell.cy)
    : null;
  const districtList = DISTRICTS.map((d) => ({
    d,
    area: (d.rect[2] - d.rect[0] + 1) * (d.rect[3] - d.rect[1] + 1),
  })).sort((a, b) => {
    if (a.d === currentDistrict) return -1;
    if (b.d === currentDistrict) return 1;
    return a.area - b.area;
  });
  const taken = resetTaken();
  ctx.font = `bold 10px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  let labels = 0;
  for (const { d } of districtList) {
    if (labels >= 4) break;
    const [x0, y0, x1, y1] = d.rect;
    const w = cellCoordToWorld((x0 + x1 + 1) / 2, (y0 + y1 + 1) / 2);
    const [gx, gy] = worldToMini(w.x, w.z);
    const [sx, sy] = toScreen(gx, gy);
    if (sx < size * 0.12 || sx > size * 0.88 || sy < size * 0.12 || sy > size * 0.88) continue;
    if (Math.hypot(sx - size / 2, sy - size / 2) < 24) continue;
    const tw = ctx.measureText(d.name).width;
    if (overlapsBox(taken, sx, sy, tw + 6, 14, 3)) continue;
    pushBox(taken, sx, sy, tw + 6, 14);
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = 3;
    ctx.fillStyle = d === currentDistrict ? 'rgba(160,236,255,0.85)' : 'rgba(226,239,252,0.40)';
    ctx.fillText(d.name, sx, sy);
    ctx.shadowBlur = 0;
    labels++;
  }

  /* 当前区域：把区域矩形四角投到屏幕，画一圈青色细描边。
     屏幕空间绘制，雷达旋转 / 缩放时不抖，也不参与文字避让。 */
  if (currentDistrict) {
    const [x0, y0, x1, y1] = currentDistrict.rect;
    ctx.beginPath();
    const corners = [[x0, y0], [x1 + 1, y0], [x1 + 1, y1 + 1], [x0, y1 + 1]];
    for (let i = 0; i < corners.length; i++) {
      const cw = cellCoordToWorld(corners[i][0], corners[i][1]);
      const [mx, my] = worldToMini(cw.x, cw.z);
      const [sx, sy] = toScreen(mx, my);
      if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
    ctx.strokeStyle = 'rgba(120,232,255,0.40)';
    ctx.lineWidth = 1.1;
    ctx.stroke();
  }
  ctx.restore();

  /* 目标标记与 GPS 引导线（旋转坐标系里画） */
  ctx.save();
  roundClip();
  ctx.translate(size / 2, size / 2);
  ctx.rotate(mapRot);
  ctx.scale(viewScale, viewScale);
  ctx.translate(-px, -py);

  /* GPS 导航引导线：主线/副业目标（gpsTarget）→ 接活黄圈 → 自定路点 */
  const gpsTarget = G.gpsTarget || G.jobMarker || null;
  const waypoint = G.waypoint || null;
  if (gpsTarget) {
    const [gx, gy] = worldToMini(gpsTarget.x, gpsTarget.z);
    ctx.strokeStyle = 'rgba(61,240,255,0.45)';
    ctx.lineWidth = 4 / viewScale;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(gx, gy);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,210,61,0.92)';
    ctx.lineWidth = 1.6 / viewScale;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(gx, gy);
    ctx.stroke();
  }

  /* 通缉：LKP 搜索圈 */
  const lk = getLastKnownPos();
  const searchR = getSearchRadius();
  if (lk && searchR > 0) {
    const [lx, ly] = worldToMini(lk.x, lk.z);
    drawSearchZone(ctx, lx, ly, (searchR / CELL) * SCALE, getDropFlash(), K);
  }

  /* 任务路点 */
  for (const m of G.markers) {
    const [mx, my] = worldToMini(m.x, m.z);
    ctx.fillStyle = m.color || '#ffd23d';
    ctx.beginPath();
    ctx.arc(mx, my, 4.5 * K, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    ctx.lineWidth = 1 * K;
    ctx.stroke();
  }

  /* 移动目标：和 G.jobMarker 指向同一点时不重复画 */
  if (gpsTarget && gpsTarget !== G.jobMarker) {
    const [gx, gy] = worldToMini(gpsTarget.x, gpsTarget.z);
    const col = gpsTarget.color || '#ffd23d';
    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = col;
    ctx.fillRect(-4 * K, -4 * K, 8 * K, 8 * K);
    ctx.strokeStyle = 'rgba(0,0,0,0.7)';
    ctx.lineWidth = 1.1 * K;
    ctx.strokeRect(-4 * K, -4 * K, 8 * K, 8 * K);
    ctx.restore();
  }

  /* 自定路点 */
  if (waypoint) {
    const [wx, wy] = worldToMini(waypoint.x, waypoint.z);
    ctx.save();
    ctx.translate(wx, wy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#ffd23d';
    ctx.fillRect(-5 * K, -5 * K, 10 * K, 10 * K);
    ctx.strokeStyle = 'rgba(0,0,0,0.8)';
    ctx.lineWidth = 1.3 * K;
    ctx.strokeRect(-5 * K, -5 * K, 10 * K, 10 * K);
    ctx.restore();
  }

  /* 任务接活点 */
  if (G.jobMarker && G.jobMarker !== gpsTarget) {
    const [jx, jy] = worldToMini(G.jobMarker.x, G.jobMarker.z);
    ctx.fillStyle = '#ffd23d';
    ctx.beginPath();
    ctx.arc(jx, jy, 5.5 * K, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.7)';
    ctx.lineWidth = 1.2 * K;
    ctx.stroke();
  }

  /* 副业点 */
  for (const a of ACTIVITIES) {
    const w = cellToWorld(a.cx, a.cy);
    const [ax, ay] = worldToMini(w.x, w.z);
    ctx.fillStyle = a.color;
    ctx.fillRect(ax - 2.5 * K, ay - 2.5 * K, 5 * K, 5 * K);
    ctx.strokeStyle = 'rgba(0,0,0,0.5)';
    ctx.lineWidth = 0.8 * K;
    ctx.strokeRect(ax - 2.5 * K, ay - 2.5 * K, 5 * K, 5 * K);
  }

  /* 枪店 */
  const pulse = 0.55 + 0.45 * Math.abs(Math.sin(G.time * 2.4));
  for (const s of SHOP_POINTS) {
    const w = cellToWorld(s.cx, s.cy);
    const [sx, sy] = worldToMini(w.x, w.z);
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#3df0ff';
    ctx.fillRect(-2.1 * K, -2.1 * K, 4.2 * K, 4.2 * K);
    ctx.strokeStyle = `rgba(0,0,0,${(0.55 * pulse).toFixed(2)})`;
    ctx.lineWidth = 1 * K;
    ctx.strokeRect(-2.1 * K, -2.1 * K, 4.2 * K, 4.2 * K);
    ctx.restore();
  }

  /* 产业 */
  for (const s of PROPERTIES) {
    const w = cellToWorld(s.cx, s.cy);
    const [sx, sy] = worldToMini(w.x, w.z);
    const owned = !!G.assets?.[s.id]?.bought;
    ctx.fillStyle = owned ? '#6bffc4' : 'rgba(61,240,255,0.55)';
    ctx.beginPath();
    ctx.arc(sx, sy, 3.0 * K, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = owned ? 'rgba(0,0,0,0.7)' : 'rgba(61,240,255,0.85)';
    ctx.lineWidth = 1.2 * K;
    ctx.beginPath();
    ctx.arc(sx, sy, (owned ? 5.2 : 4.4) * K, 0, Math.PI * 2);
    ctx.stroke();
  }

  /* 喷漆店 */
  for (const s of SPRAY_SHOPS) {
    const [sx, sy] = worldToMini(s.x, s.z);
    const r = 3.4 * K;
    if (s.cool > 0) {
      ctx.strokeStyle = 'rgba(61,240,255,0.55)';
      ctx.lineWidth = 1.4 * K;
      ctx.strokeRect(sx - r, sy - r, r * 2, r * 2);
    } else {
      ctx.fillStyle = '#3df0ff';
      ctx.fillRect(sx - r, sy - r, r * 2, r * 2);
      ctx.strokeStyle = 'rgba(0,0,0,0.65)';
      ctx.lineWidth = 1 * K;
      ctx.strokeRect(sx - r, sy - r, r * 2, r * 2);
    }
  }

  /* 警察：带朝向；没被看见时画视野扇形 */
  const seen = isPlayerSeen();
  for (const v of G.vehicles) {
    if (!v.isPolice || v.destroyed) continue;
    const [vx, vy] = worldToMini(v.x, v.z);
    const d = Math.hypot(v.x - p.x, v.z - p.z);
    const a = Math.max(0.25, 1 - d / 90);

    if (!seen) {
      const halfAngle = (55 * Math.PI) / 180;
      const fanR = (12 / CELL) * SCALE;
      ctx.save();
      ctx.translate(vx, vy);
      ctx.rotate(v.angle);
      const grad = ctx.createRadialGradient(0, 0, 2, 0, 0, fanR);
      grad.addColorStop(0, `rgba(120,190,255,${(0.28 * a).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(120,190,255,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, fanR, -halfAngle, halfAngle);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    ctx.fillStyle = `rgba(79,157,255,${a.toFixed(2)})`;
    ctx.beginPath();
    ctx.arc(vx, vy, 3.4 * K, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = `rgba(140,200,255,${a.toFixed(2)})`;
    ctx.lineWidth = 1.4 * K;
    ctx.beginPath();
    ctx.moveTo(vx, vy);
    ctx.lineTo(vx + Math.cos(v.angle) * 6 * K, vy + Math.sin(v.angle) * 6 * K);
    ctx.stroke();
  }

  ctx.restore();

  /* 降星时雷达边缘红闪 */
  const dropFlash = getDropFlash();
  if (dropFlash > 0) {
    const a = (0.20 + 0.32 * Math.abs(Math.sin(G.time * 16))) * dropFlash;
    ctx.save();
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(3, 3, size - 6, size - 6, 13);
    else ctx.rect(3, 3, size - 6, size - 6);
    ctx.strokeStyle = `rgba(255,70,80,${a.toFixed(3)})`;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.restore();
  }

  /* 通缉：沿雷达玻璃内缘一圈 2px 描边，颜色随星级从橙到红，
     脉动速度也随星级加快。不是全屏闪烁，只是边框。 */
  if (G.wanted > 0) {
    const star = Math.min(5, G.wanted) / 5;
    const pulseHz = 1.6 + star * 3.2;
    const k = 0.62 + 0.38 * Math.abs(Math.sin(G.time * Math.PI * pulseHz));
    const r = 255;
    const g = Math.round(150 - 110 * star);
    const b = Math.round(70 - 40 * star);
    ctx.save();
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(2, 2, size - 4, size - 4, 13);
    else ctx.rect(2, 2, size - 4, size - 4);
    /* 外圈是柔光，内圈是实线：只有 2px 的边框在强调，不遮地图 */
    ctx.strokeStyle = `rgba(${r},${g},${b},${(0.10 * k).toFixed(3)})`;
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.strokeStyle = `rgba(${r},${g},${b},${(0.55 * k).toFixed(3)})`;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  /* 屏幕外目标：沿雷达边缘画金色方向箭头，箭头外侧再贴一行极小距离数字。
     两者都是屏幕像素固定；若箭头方向与「N 指示器」重合，距离数字让位给箭头。 */
  const N_TEXT_TOP = 10;          // N 指示器贴玻璃上缘内侧的距离
  const edgeFor = (target) => {
    if (!target) return;
    const [gx, gy] = worldToMini(target.x, target.z);
    const vx = (gx - px) * viewScale;
    const vy = (gy - py) * viewScale;
    const rx = vx * cosR - vy * sinR;
    const ry = vx * sinR + vy * cosR;
    const halfBox = size * 0.43;
    const maxAxis = Math.max(Math.abs(rx), Math.abs(ry));
    if (maxAxis <= halfBox) return;
    const clampScale = halfBox / maxAxis;
    let ax = size / 2 + rx * clampScale;
    let ay = size / 2 + ry * clampScale;
    let ang = Math.atan2(ry, rx);
    /* 与 N 徽标抢位时：沿玻璃边缘偏 8°，箭头位置与朝向一起让开 */
    const nCx = size / 2;
    const nCy = N_TEXT_TOP + 5;
    let nDist = Math.hypot(nCx - ax, nCy - ay);
    const nConflict = nDist < 24;
    if (nConflict) {
      const sign = rx >= nCx ? 1 : -1;
      ang += sign * (8 * Math.PI) / 180;
      const c = Math.cos(ang), s = Math.sin(ang);
      const scale2 = halfBox / Math.max(Math.abs(c), Math.abs(s));
      ax = size / 2 + c * scale2;
      ay = size / 2 + s * scale2;
      nDist = Math.hypot(nCx - ax, nCy - ay);
    }
    const drawnAng = ang;

    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(drawnAng);
    ctx.fillStyle = target.color || '#ffd23d';
    ctx.beginPath();
    ctx.moveTo(8, 0);
    ctx.lineTo(-5, 5.5);
    ctx.lineTo(-2.5, 0);
    ctx.lineTo(-5, -5.5);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.85)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.restore();

    /* 距离数字：优先贴箭头外侧；若外扩会出玻璃，就改贴在箭头内侧。
       与 N 徽标冲突时让位给箭头，不画文字。 */
    if (!nConflict) {
      const dist = Math.round(Math.hypot(target.x - p.x, target.z - p.z));
      const text = `${dist}m`;
      let lx = ax + Math.cos(drawnAng) * 19;
      let ly = ay + Math.sin(drawnAng) * 19;
      const inside = (x0, y0) => x0 > 22 && x0 < size - 22 && y0 > 18 && y0 < size - 16;
      if (!inside(lx, ly)) {
        lx = ax - Math.cos(drawnAng) * 21;
        ly = ay - Math.sin(drawnAng) * 21;
      }
      if (inside(lx, ly)) {
        ctx.save();
        ctx.font = `bold 9px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.strokeStyle = 'rgba(4,8,15,0.9)';
        ctx.lineWidth = 2.4;
        ctx.lineJoin = 'round';
        ctx.strokeText(text, lx, ly);
        ctx.fillStyle = target.color || 'rgba(255,215,110,0.95)';
        ctx.fillText(text, lx, ly);
        ctx.restore();
      }
    }
  };
  edgeFor(gpsTarget);
  if (waypoint) edgeFor({ x: waypoint.x, z: waypoint.z, color: '#ffd23d' });

  /* 玩家箭头（固定在中心） */
  let arrowColor = '#f2f5ff';
  if (G.wanted > 0) {
    if (seen) arrowColor = (Math.floor(G.time * 5) % 2) ? '#ff2a55' : '#3d8bff';
    else arrowColor = '#8b8f9a';
  }
  ctx.save();
  ctx.translate(size / 2, size / 2);
  ctx.fillStyle = arrowColor;
  ctx.beginPath();
  ctx.moveTo(0, -8);
  ctx.lineTo(6, 7);
  ctx.lineTo(0, 3.5);
  ctx.lineTo(-6, 7);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.75)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();

  /* 北向：固定贴在雷达玻璃上缘内侧（距边 10px）的小胶囊，
     左侧小三角随地图旋转指向北方，右侧字母 N 保持直立，二者不叠在一起。 */
  const nCx = size / 2;
  const nCy = N_TEXT_TOP + 5;
  const nW = 24, nH = 11;
  ctx.save();
  roundRectPath(ctx, nCx - nW / 2, nCy - nH / 2, nW, nH, 5.5);
  ctx.fillStyle = 'rgba(4,10,18,0.66)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,122,160,0.30)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.save();
  ctx.translate(nCx - 6.2, nCy);
  ctx.rotate(mapRot);
  ctx.fillStyle = 'rgba(255,90,140,0.98)';
  ctx.beginPath();
  ctx.moveTo(0, -4.4);
  ctx.lineTo(2.5, 1.4);
  ctx.lineTo(0, 0.2);
  ctx.lineTo(-2.5, 1.4);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  ctx.fillStyle = 'rgba(255,150,180,0.95)';
  ctx.font = 'bold 7.5px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('N', nCx + 5.4, nCy + 0.3);
  ctx.restore();
}

/* ============================================================
   全城地图
   ============================================================ */

/* 全图布局按画布实际尺寸计算，短窗口 / 高 DPI 都能自适应 */
function bigMapLayout(W, H) {
  const pad = 14;
  const top = 54;
  const availW = W - pad * 2;
  const panelW = Math.min(240, Math.max(170, Math.round(availW * 0.19)));
  const gap = 18;
  const mapAreaW = availW - panelW - gap;
  const mapAreaH = H - top - pad;
  const cellPx = Math.min(mapAreaW / MAP_W, mapAreaH / MAP_H);
  const mapW = MAP_W * cellPx;
  const mapH = MAP_H * cellPx;
  const mapX = pad + (mapAreaW - mapW) * 0.5;
  const mapY = top + (mapAreaH - mapH) * 0.5;
  return {
    W, H, pad, top,
    mapX, mapY, mapW, mapH, cellPx,
    panelX: W - pad - panelW,
    panelY: mapY,
    panelW,
    panelH: mapH,
  };
}

/** 全图内部像素 → 世界坐标；点在地图外返回 null（供点击设路点用） */
export function bigMapPointToWorld(canvas, px, py) {
  if (!canvas) return null;
  const L = bigMapLayout(canvas.width, canvas.height);
  if (px < L.mapX || py < L.mapY || px > L.mapX + L.mapW || py > L.mapY + L.mapH) return null;
  const bx = viewFromMapX(L, px);
  const by = viewFromMapY(L, py);
  if (bx < 0 || by < 0 || bx > BASE_W || by > BASE_H) return null;
  return { x: (bx / BASE_SCALE - MAP_W / 2) * CELL, z: (by / BASE_SCALE - MAP_H / 2) * CELL };
}

/** 当前缩放下的屏幕像素 / 格 */
const viewCellPx = (L) => L.cellPx * view.zoom;
/** 当前缩放下屏幕像素 / 底图像素 */
const viewPxScale = (L) => (L.cellPx * view.zoom) / BASE_SCALE;

/** 夹紧视图中心：缩放后地图可以比图框大，但边界不能露出空白 */
function viewClamp() {
  const hx = BASE_W / (2 * view.zoom);
  const hy = BASE_H / (2 * view.zoom);
  view.cx = Math.min(BASE_W - hx, Math.max(hx, view.cx));
  view.cy = Math.min(BASE_H - hy, Math.max(hy, view.cy));
  /* 退出缩放时把中心拉回整图中心，不然复位后地图会贴着边 */
  if (view.zoom <= VIEW_MIN_ZOOM + 1e-6) {
    view.cx = BASE_W / 2;
    view.cy = BASE_H / 2;
  }
}

/** 底图像素 → 全图内部像素（受缩放 / 平移影响） */
function viewToMapX(L, bx) {
  return L.mapX + L.mapW / 2 + (bx - view.cx) * viewPxScale(L);
}
function viewToMapY(L, by) {
  return L.mapY + L.mapH / 2 + (by - view.cy) * viewPxScale(L);
}
/** 全图内部像素 → 底图像素 */
function viewFromMapX(L, px) {
  return (px - L.mapX - L.mapW / 2) / viewPxScale(L) + view.cx;
}
function viewFromMapY(L, py) {
  return (py - L.mapY - L.mapH / 2) / viewPxScale(L) + view.cy;
}

/** 当前视图下底图的可视源矩形（夹紧到 0..BASE_W/H，像素取整） */
function viewSourceRect(L) {
  const k = viewPxScale(L);
  const sw = L.mapW / k;
  const sh = L.mapH / k;
  const sx = Math.max(0, Math.min(BASE_W, view.cx - sw / 2));
  const sy = Math.max(0, Math.min(BASE_H, view.cy - sh / 2));
  const ex = Math.max(0, Math.min(BASE_W, view.cx + sw / 2));
  const ey = Math.max(0, Math.min(BASE_H, view.cy + sh / 2));
  return { sx, sy, ex, ey, k };
}

/* ------------------------------------------------------------
   标签避让：8px 网格占用表
   标签盒子通常只有十几个像素宽，逐个线性比较在几十个标记时仍是 O(n²)。
   这里把每个已占盒子登记到它覆盖的 8px 网格里，查询只看候选格，
   每个格子的盒子数量是个小常数，因此「查重 + 占位」整体近似 O(1)。
   ------------------------------------------------------------ */
const TAKEN_CELL = 8;
const TAKEN_BIAS = 4096;                // 支持 ±32768px 的负坐标
const takenIndex = new WeakMap();        // Array<box> → { map, count }

const cellKey = (cx, cy) => (cx + TAKEN_BIAS) * 8192 + (cy + TAKEN_BIAS);

function insertTakenBox(grid, b) {
  const c0x = Math.floor(b.x / TAKEN_CELL);
  const c0y = Math.floor(b.y / TAKEN_CELL);
  const c1x = Math.floor((b.x + b.w) / TAKEN_CELL);
  const c1y = Math.floor((b.y + b.h) / TAKEN_CELL);
  for (let cy = c0y; cy <= c1y; cy++) {
    for (let cx = c0x; cx <= c1x; cx++) {
      const key = cellKey(cx, cy);
      const list = grid.map.get(key);
      if (list) list.push(b); else grid.map.set(key, [b]);
    }
  }
}

/** 复用的占位表：每帧开头顶层 clear，网格表随之重建，避免每帧新数组/新 Map */
const takenBoxes = [];

/** 清空复用占位表（雷达与全图各自一帧内独占，不会互相踩） */
function resetTaken() {
  takenBoxes.length = 0;
  return takenBoxes;
}

/** 取（必要时重建）某个 taken 数组的网格表；数组被清空/替换时自动重建 */
function takenGrid(taken) {
  let grid = takenIndex.get(taken);
  if (!grid) {
    grid = { map: new Map(), count: -1 };
    takenIndex.set(taken, grid);
  }
  if (grid.count !== taken.length) {
    grid.map.clear();
    for (const b of taken) insertTakenBox(grid, b);
    grid.count = taken.length;
  }
  return grid;
}

function overlapsBox(taken, x, y, w, h, pad = 3) {
  if (!taken.length) return false;
  const grid = takenGrid(taken);
  const left = x - w / 2;
  const top = y - h / 2;
  const right = x + w / 2 + pad;
  const bottom = y + h / 2 + pad;
  /* 盒子的「膨胀」是双侧的（b.x-pad .. b.x+b.w+pad），网格候选再放宽 pad，
     保证不漏判；精确判定仍走下面的矩形相交。 */
  const c0x = Math.floor((left - pad) / TAKEN_CELL);
  const c0y = Math.floor((top - pad) / TAKEN_CELL);
  const c1x = Math.floor((right + pad) / TAKEN_CELL);
  const c1y = Math.floor((bottom + pad) / TAKEN_CELL);
  for (let cy = c0y; cy <= c1y; cy++) {
    for (let cx = c0x; cx <= c1x; cx++) {
      const list = grid.map.get(cellKey(cx, cy));
      if (!list) continue;
      for (const b of list) {
        if (left < b.x + b.w + pad && right > b.x &&
            top < b.y + b.h + pad && bottom > b.y) return true;
      }
    }
  }
  return false;
}

function pushBox(taken, x, y, w, h) {
  const grid = takenGrid(taken);
  const b = { x: x - w / 2, y: y - h / 2, w, h };
  insertTakenBox(grid, b);
  taken.push(b);
  grid.count = taken.length;
}

function drawMapText(ctx, text, x, y, opts = {}) {
  const {
    font = `10px ${FONT}`,
    color = 'rgba(220,235,248,0.9)',
    align = 'center',
    baseline = 'middle',
    outline = 'rgba(3,8,15,0.9)',
    lineWidth = 2.6,
  } = opts;
  ctx.save();
  ctx.font = font;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  if (outline) {
    ctx.strokeStyle = outline;
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.strokeText(text, x, y);
  }
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

/** 全图文字字号：大缩放时按阶梯抬一档，3.2× 下街名/地标名仍清晰 */
function labelPx(basePx) {
  const z = view.zoom;
  if (z > 2.6) return Math.max(basePx, Math.min(12, basePx + 3));
  if (z > 2) return Math.max(basePx, Math.min(12, basePx + 2));
  if (z > 1.4) return Math.max(basePx, Math.min(11, basePx + 1));
  return basePx;
}

/** 标注用的字体串（带可选粗细），字号统一走 labelPx */
function labelFont(basePx, weight = '') {
  return `${weight}${labelPx(basePx)}px ${FONT}`;
}

function measureText(ctx, text, font) {
  ctx.save();
  ctx.font = font;
  const w = ctx.measureText(text).width;
  ctx.restore();
  return w;
}

function sampleCellPolyline(pts, t) {
  if (!pts || pts.length < 2) return { cx: 0, cy: 0, angle: 0 };
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  let want = total * t;
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][0], ay = pts[i - 1][1];
    const bx = pts[i][0], by = pts[i][1];
    const len = Math.hypot(bx - ax, by - ay);
    if (want <= len || i === pts.length - 1) {
      const f = len > 1e-6 ? Math.min(1, want / len) : 0;
      return {
        cx: ax + (bx - ax) * f,
        cy: ay + (by - ay) * f,
        angle: Math.atan2(by - ay, bx - ax),
      };
    }
    want -= len;
  }
  return { cx: pts[0][0], cy: pts[0][1], angle: 0 };
}

function drawBigHeader(ctx, L) {
  const W = L.W;
  const grad = ctx.createLinearGradient(0, 0, 0, L.top);
  grad.addColorStop(0, 'rgba(7,18,34,0.98)');
  grad.addColorStop(1, 'rgba(5,11,22,0.86)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, L.top);
  ctx.strokeStyle = 'rgba(61,240,255,0.22)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, L.top - 0.5);
  ctx.lineTo(W, L.top - 0.5);
  ctx.stroke();

  let district = '江面';
  const p = G.player;
  if (p && baseMap) {
    const c = worldToCell(p.x, p.z);
    const d = districtOf(baseMap.dist, c.cx, c.cy);
    if (d) district = d.name;
  }

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `10px ${FONT}`;
  ctx.fillStyle = 'rgba(140,180,210,0.75)';
  ctx.fillText('当前位置', 18, 20);
  ctx.font = `bold 19px ${FONT}`;
  ctx.fillStyle = '#dff4ff';
  ctx.fillText(district, 18, 42);

  const hours = Math.floor(G.timeOfDay) % 24;
  const mins = Math.floor((G.timeOfDay % 1) * 60);
  const time = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  ctx.textAlign = 'right';
  ctx.font = 'bold 19px monospace';
  ctx.fillStyle = '#dff4ff';
  ctx.fillText(time, W - 18, 28);

  ctx.font = `10px ${FONT}`;
  if (G.wanted > 0) {
    ctx.fillStyle = 'rgba(255,110,130,0.92)';
    ctx.fillText(`通缉 ${'★'.repeat(Math.min(5, G.wanted))}`, W - 18, 44);
  } else {
    ctx.fillStyle = 'rgba(140,180,210,0.55)';
    ctx.fillText('无通缉', W - 18, 44);
  }
}

function drawRiverLabels(ctx, L, toMap, taken) {
  for (const river of RIVERS) {
    const isYangtze = river.name === 'changjiang';
    const text = isYangtze ? '长    江' : '嘉 陵 江';
    const spots = isYangtze ? [0.40, 0.73] : [0.36, 0.67];
    for (const t of spots) {
      const s = sampleCellPolyline(river.pts, t);
      const w = cellCenterWorld(s.cx, s.cy);
      const [mx, my] = toMap(w.x, w.z);
      if (mx < L.mapX + 60 || mx > L.mapX + L.mapW - 60 ||
          my < L.mapY + 30 || my > L.mapY + L.mapH - 30) continue;
      const font = `italic 20px ${FONT}`;
      const tw = measureText(ctx, text, font);
      if (overlapsBox(taken, mx, my, tw, 24, 8)) continue;
      ctx.save();
      ctx.translate(mx, my);
      let angle = s.angle;
      if (Math.cos(angle) < 0) angle += Math.PI;
      ctx.rotate(angle);
      drawMapText(ctx, text, 0, 0, {
        font,
        color: 'rgba(126,188,224,0.28)',
        outline: 'rgba(3,10,18,0.55)',
        lineWidth: 2,
      });
      ctx.restore();
      pushBox(taken, mx, my, tw + 10, 24);
    }
  }
}

function drawBridgeLabels(ctx, L, toMap, taken) {
  for (const span of SPANS) {
    const name = BRIDGE_NAMES[span.name];
    if (!name) continue;
    const s = sampleCellPolyline(span.pts, 0.5);
    const w = cellCenterWorld(s.cx, s.cy);
    const [mx, my] = toMap(w.x, w.z);
    if (mx < L.mapX + 30 || mx > L.mapX + L.mapW - 30 ||
        my < L.mapY + 20 || my > L.mapY + L.mapH - 20) continue;
    const font = labelFont(9);
    const tw = measureText(ctx, name, font);
    let angle = s.angle;
    if (Math.cos(angle) < 0) angle += Math.PI;
    const nx = -Math.sin(angle), ny = Math.cos(angle);
    const lx = mx + nx * 8;
    const ly = my + ny * 8;
    if (overlapsBox(taken, lx, ly, tw + 6, 13, 4)) continue;
    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(angle);
    drawMapText(ctx, name, 0, 0, {
      font,
      color: 'rgba(208,226,242,0.62)',
      outline: 'rgba(3,8,15,0.85)',
      lineWidth: 2.4,
    });
    ctx.restore();
    pushBox(taken, lx, ly, tw + 8, 13);
  }
}

function drawHillLabels(ctx, L, toMap, taken) {
  const font = labelFont(10);
  for (const hill of HILLS) {
    const name = HILL_NAMES[hill.name];
    if (!name) continue;
    const w = cellToWorld(hill.cx, hill.cy);
    const [mx, my] = toMap(w.x, w.z);
    if (mx < L.mapX + 30 || mx > L.mapX + L.mapW - 30 ||
        my < L.mapY + 14 || my > L.mapY + L.mapH - 14) continue;
    const text = `▲ ${name} ${Math.round(hill.h)}m`;
    const tw = measureText(ctx, text, font);
    if (overlapsBox(taken, mx, my, tw + 6, 13, 4)) continue;
    drawMapText(ctx, text, mx, my, {
      font,
      color: 'rgba(206,222,190,0.58)',
      outline: 'rgba(3,9,12,0.9)',
      lineWidth: 2.6,
    });
    pushBox(taken, mx, my, tw + 8, 14);
  }
}

function drawDistrictLabels(ctx, L, toMap, taken, currentDistrict) {
  const list = DISTRICTS.map((d) => ({
    d,
    area: (d.rect[2] - d.rect[0] + 1) * (d.rect[3] - d.rect[1] + 1),
  })).sort((a, b) => a.area - b.area);

  const anchors = [
    [0.5, 0.5], [0.28, 0.5], [0.72, 0.5], [0.5, 0.30], [0.5, 0.70],
  ];

  for (const { d, area } of list) {
    const isCurrent = d === currentDistrict;
    const font = area < 40
      ? labelFont(12, 'bold ')
      : labelFont(14, 'bold ');
    const tw = measureText(ctx, d.name, font);
    const [x0, y0, x1, y1] = d.rect;
    const wCells = x1 - x0 + 1;
    const hCells = y1 - y0 + 1;

    for (const [ax, ay] of anchors) {
      const w = cellCoordToWorld(x0 + wCells * ax, y0 + hCells * ay);
      const [mx, my] = toMap(w.x, w.z);
      if (mx - tw / 2 < L.mapX + 6 || mx + tw / 2 > L.mapX + L.mapW - 6 ||
          my < L.mapY + 12 || my > L.mapY + L.mapH - 12) continue;
      if (overlapsBox(taken, mx, my, tw + 6, 15, 4)) continue;
      drawMapText(ctx, d.name, mx, my, {
        font,
        color: isCurrent ? 'rgba(150,235,255,0.96)' : 'rgba(226,238,250,0.55)',
        outline: 'rgba(3,8,15,0.85)',
        lineWidth: 3,
      });
      pushBox(taken, mx, my, tw + 8, 16);
      break;
    }
  }
}

function drawLandmarkIcons(ctx, L, toMap, taken) {
  const entries = [];
  const iconSize = 15;
  const offsets = [
    [0, 0], [0, -18], [18, 0], [-18, 0], [0, 18],
    [18, -18], [-18, -18], [18, 18], [-18, 18],
    [0, -36], [36, 0], [-36, 0], [0, 36],
  ];

  for (const lm of LANDMARKS) {
    const style = LANDMARK_STYLE[lm.kind] || { color: '#8dd8ff', glyph: '·' };
    const cityLm = baseCity?.landmarks?.[lm.id];
    const w = cityLm && Number.isFinite(cityLm.x) ? cityLm : cellToWorld(lm.cx, lm.cy);
    const [mx, my] = toMap(w.x, w.z);
    if (mx < L.mapX || mx > L.mapX + L.mapW || my < L.mapY || my > L.mapY + L.mapH) continue;

    let spot = null;
    for (const [dx, dy] of offsets) {
      const ix = mx + dx, iy = my + dy;
      if (ix < L.mapX + iconSize / 2 + 2 || ix > L.mapX + L.mapW - iconSize / 2 - 2 ||
          iy < L.mapY + iconSize / 2 + 2 || iy > L.mapY + L.mapH - iconSize / 2 - 2) continue;
      if (overlapsBox(taken, ix, iy, iconSize, iconSize, 2)) continue;
      spot = { x: ix, y: iy, dx, dy };
      break;
    }

    if (!spot) {
      ctx.fillStyle = style.color;
      ctx.beginPath();
      ctx.arc(mx, my, 2, 0, Math.PI * 2);
      ctx.fill();
      pushBox(taken, mx, my, 4, 4);
      entries.push({ lm, style, mx, my, ix: mx, iy: my, placed: false });
      continue;
    }

    if (Math.hypot(spot.dx, spot.dy) > 1) {
      ctx.save();
      ctx.strokeStyle = 'rgba(160,200,235,0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(mx, my);
      ctx.lineTo(spot.x, spot.y);
      ctx.stroke();
      ctx.fillStyle = 'rgba(190,225,250,0.75)';
      ctx.beginPath();
      ctx.arc(mx, my, 1.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const h = iconSize / 2;
    roundRectPath(ctx, spot.x - h, spot.y - h, iconSize, iconSize, 3.5);
    ctx.fillStyle = 'rgba(5,12,22,0.92)';
    ctx.fill();
    ctx.strokeStyle = style.color;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.font = `bold 9px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = style.color;
    ctx.fillText(style.glyph, spot.x, spot.y + 0.5);
    pushBox(taken, spot.x, spot.y, iconSize, iconSize);

    entries.push({ lm, style, mx, my, ix: spot.x, iy: spot.y, placed: true });
  }
  return entries;
}

function drawLandmarkLabels(ctx, L, entries, taken) {
  const font = labelFont(11);
  const namePx = labelPx(11);
  const notePx = namePx - 2;
  const noteFont = `${notePx}px ${FONT}`;
  const showNote = viewCellPx(L) >= 16;
  for (const e of entries) {
    const name = e.lm.name;
    const tw = measureText(ctx, name, font);
    const half = e.placed ? 7.5 : 2;
    const candidates = [
      { x: e.ix + half + 4, y: e.iy, align: 'left' },
      { x: e.ix - half - 4, y: e.iy, align: 'right' },
      { x: e.ix, y: e.iy - half - 8, align: 'center' },
      { x: e.ix, y: e.iy + half + 8, align: 'center' },
    ];
    for (const c of candidates) {
      const left = c.align === 'left' ? c.x
        : c.align === 'right' ? c.x - tw
        : c.x - tw / 2;
      const right = left + tw;
      if (left < L.mapX + 5 || right > L.mapX + L.mapW - 5 ||
          c.y < L.mapY + 7 || c.y > L.mapY + L.mapH - 7) continue;
      if (overlapsBox(taken, left + tw / 2, c.y, tw, 12, 2)) continue;
      drawMapText(ctx, name, c.align === 'left' ? left : c.align === 'right' ? right : c.x,
        c.y, {
          font,
          color: 'rgba(220,235,248,0.90)',
          align: c.align,
          outline: 'rgba(3,8,15,0.92)',
          lineWidth: 2.6,
        });
      pushBox(taken, left + tw / 2, c.y, tw + 4, 12);
      const note = e.lm.note;
      if (note && showNote) {
        const ny = c.y + namePx / 2 + notePx / 2 + 2;
        const ntw = measureText(ctx, note, noteFont);
        if (ny > L.mapY + 7 && ny < L.mapY + L.mapH - 7) {
          const nleft = c.align === 'left' ? left
            : c.align === 'right' ? right - ntw
            : c.x - ntw / 2;
          drawMapText(ctx, note, c.align === 'left' ? nleft : c.align === 'right' ? nleft + ntw : c.x,
            ny, {
              font: noteFont,
              color: 'rgba(180,200,220,0.62)',
              align: c.align,
              outline: 'rgba(3,8,15,0.92)',
              lineWidth: 2.2,
            });
          pushBox(taken, nleft + ntw / 2, ny, ntw + 4, notePx + 2);
        }
      }
      break;
    }
  }
}

function drawGameMarkers(ctx, L, toMap, taken, p) {
  const [px, py] = toMap(p.x, p.z);
  const gps = G.gpsTarget || G.jobMarker || null;

  /* GPS 线：从玩家指向移动目标 / 接活点 */
  if (gps) {
    const [gx, gy] = toMap(gps.x, gps.z);
    ctx.save();
    ctx.setLineDash([7, 6]);
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = 'rgba(61,240,255,0.38)';
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(gx, gy);
    ctx.stroke();
    ctx.restore();
  }

  /* 警察 */
  const seen = isPlayerSeen();
  for (const v of G.vehicles) {
    if (!v.isPolice || v.destroyed) continue;
    const [vx, vy] = toMap(v.x, v.z);
    if (vx < L.mapX || vx > L.mapX + L.mapW || vy < L.mapY || vy > L.mapY + L.mapH) continue;
    const d = Math.hypot(v.x - p.x, v.z - p.z);
    const a = Math.max(0.30, 1 - d / 120);
    if (G.wanted > 0) {
      ctx.fillStyle = `rgba(79,157,255,${(0.10 * a).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(vx, vy, 8.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = `rgba(79,157,255,${a.toFixed(2)})`;
    ctx.beginPath();
    ctx.arc(vx, vy, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(4,10,18,0.8)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.strokeStyle = `rgba(150,205,255,${a.toFixed(2)})`;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(vx, vy);
    ctx.lineTo(vx + Math.cos(v.angle) * 8, vy + Math.sin(v.angle) * 8);
    ctx.stroke();
    pushBox(taken, vx, vy, 12, 12);
  }

  /* 产业 */
  for (const s of PROPERTIES) {
    const w = cellToWorld(s.cx, s.cy);
    const [mx, my] = toMap(w.x, w.z);
    const owned = !!G.assets?.[s.id]?.bought;
    ctx.fillStyle = owned ? '#6bffc4' : 'rgba(61,240,255,0.72)';
    ctx.beginPath();
    ctx.arc(mx, my, owned ? 5.5 : 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(4,10,18,0.8)';
    ctx.lineWidth = 1.1;
    ctx.stroke();
    pushBox(taken, mx, my, 12, 12);
    const label = owned ? `${s.name} · 已买` : s.name;
    const font = labelFont(9);
    const tw = measureText(ctx, label, font);
    if (!overlapsBox(taken, mx + tw / 2 + 8, my, tw, 11, 2)) {
      drawMapText(ctx, label, mx + 8, my, {
        font,
        color: owned ? 'rgba(140,255,210,0.82)' : 'rgba(180,240,255,0.60)',
        align: 'left',
        outline: 'rgba(3,8,15,0.85)',
        lineWidth: 2.2,
      });
      pushBox(taken, mx + tw / 2 + 8, my, tw + 4, 11);
    }
  }

  /* 枪店 */
  for (const s of SHOP_POINTS) {
    const w = cellToWorld(s.cx, s.cy);
    const [mx, my] = toMap(w.x, w.z);
    ctx.save();
    ctx.translate(mx, my);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#3df0ff';
    ctx.fillRect(-5, -5, 10, 10);
    ctx.strokeStyle = 'rgba(4,10,18,0.85)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(-5, -5, 10, 10);
    ctx.restore();
    pushBox(taken, mx, my, 14, 14);
  }

  /* 喷漆店 */
  for (const s of SPRAY_SHOPS) {
    const [mx, my] = toMap(s.x, s.z);
    const r = 5;
    if (s.cool > 0) {
      ctx.strokeStyle = 'rgba(61,240,255,0.65)';
      ctx.lineWidth = 1.6;
      ctx.strokeRect(mx - r, my - r, r * 2, r * 2);
    } else {
      ctx.fillStyle = '#3df0ff';
      ctx.fillRect(mx - r, my - r, r * 2, r * 2);
      ctx.strokeStyle = 'rgba(4,10,18,0.85)';
      ctx.lineWidth = 1.2;
      ctx.strokeRect(mx - r, my - r, r * 2, r * 2);
    }
    pushBox(taken, mx, my, 14, 14);
  }

  /* 副业：带文字，方便在全图上找 */
  for (const a of ACTIVITIES) {
    const w = cellToWorld(a.cx, a.cy);
    const [mx, my] = toMap(w.x, w.z);
    ctx.fillStyle = a.color;
    ctx.fillRect(mx - 4.5, my - 4.5, 9, 9);
    ctx.strokeStyle = 'rgba(4,10,18,0.85)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(mx - 4.5, my - 4.5, 9, 9);
    pushBox(taken, mx, my, 12, 12);
    const font = labelFont(9);
    const tw = measureText(ctx, a.label, font);
    if (!overlapsBox(taken, mx + tw / 2 + 8, my, tw, 11, 2)) {
      drawMapText(ctx, a.label, mx + 8, my, {
        font,
        color: 'rgba(235,244,255,0.82)',
        align: 'left',
        outline: 'rgba(3,8,15,0.85)',
        lineWidth: 2.2,
      });
      pushBox(taken, mx + tw / 2 + 8, my, tw + 4, 11);
    }
  }

  /* 任务路点 */
  for (const m of G.markers) {
    const [mx, my] = toMap(m.x, m.z);
    ctx.fillStyle = m.color || '#ffd23d';
    ctx.beginPath();
    ctx.arc(mx, my, 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(4,10,18,0.8)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    pushBox(taken, mx, my, 16, 16);
  }

  /* 接活点 / 移动目标（和雷达一样，不重复画同一点） */
  if (G.jobMarker && G.jobMarker !== gps) {
    const [mx, my] = toMap(G.jobMarker.x, G.jobMarker.z);
    ctx.fillStyle = '#ffd23d';
    ctx.beginPath();
    ctx.arc(mx, my, 7.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(4,10,18,0.85)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    pushBox(taken, mx, my, 18, 18);
  }

  if (gps) {
    const [gx, gy] = toMap(gps.x, gps.z);
    const col = gps.color || '#ffd23d';
    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = col;
    ctx.fillRect(-7, -7, 14, 14);
    ctx.strokeStyle = 'rgba(4,10,18,0.85)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(-7, -7, 14, 14);
    ctx.restore();
    pushBox(taken, gx, gy, 20, 20);
  }

  /* 自定路点 */
  if (G.waypoint) {
    const [wx, wy] = toMap(G.waypoint.x, G.waypoint.z);
    ctx.save();
    ctx.translate(wx, wy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#ffd23d';
    ctx.fillRect(-8, -8, 16, 16);
    ctx.strokeStyle = 'rgba(4,10,18,0.9)';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(-8, -8, 16, 16);
    ctx.fillStyle = '#3b2a05';
    ctx.fillRect(-2, -2, 4, 4);
    ctx.restore();
    pushBox(taken, wx, wy, 22, 22);
    const distLabel = `${Math.round(Math.hypot(G.waypoint.x - p.x, G.waypoint.z - p.z))}m`;
    const font = labelFont(10);
    const tw = measureText(ctx, distLabel, font);
    const labelX = wx + 14;
    if (!overlapsBox(taken, labelX + tw / 2, wy, tw, 12, 2)) {
      drawMapText(ctx, distLabel, labelX, wy, {
        font,
        color: 'rgba(255,220,120,0.95)',
        align: 'left',
        outline: 'rgba(3,8,15,0.9)',
        lineWidth: 2.4,
      });
      pushBox(taken, labelX + tw / 2, wy, tw + 4, 12);
    }
  }

  /* 玩家：外圈 + 朝向箭头 */
  const arrowColor = G.wanted > 0
    ? (seen ? ((Math.floor(G.time * 5) % 2) ? '#ff2a55' : '#3d8bff') : '#8b8f9a')
    : '#f2f5ff';
  ctx.save();
  ctx.fillStyle = 'rgba(242,245,255,0.10)';
  ctx.beginPath();
  ctx.arc(px, py, 13, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(242,245,255,0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(px, py, 9.5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.translate(px, py);
  ctx.rotate(p.inVehicle ? p.inVehicle.angle + Math.PI / 2 : Math.PI - p.angle);
  ctx.fillStyle = arrowColor;
  ctx.beginPath();
  ctx.moveTo(0, -9);
  ctx.lineTo(6, 7);
  ctx.lineTo(0, 3.5);
  ctx.lineTo(-6, 7);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(4,10,18,0.9)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
  pushBox(taken, px, py, 28, 28);
}

/* 网格刻度：沿图框边缘按当前缩放的 10 格间距分布，缩放后仍然对齐地物 */
function drawMapGridTicks(ctx, L) {
  const cell = viewCellPx(L);
  const stepPx = cell * 10;
  if (stepPx < 12) return;
  ctx.save();
  ctx.strokeStyle = 'rgba(130,190,230,0.13)';
  ctx.lineWidth = 1;
  for (let i = 10; i < MAP_W; i += 10) {
    const x = viewToMapX(L, i * BASE_SCALE);
    if (x < L.mapX + 1 || x > L.mapX + L.mapW - 1) continue;
    ctx.beginPath();
    ctx.moveTo(x, L.mapY + 2);
    ctx.lineTo(x, L.mapY + 8);
    ctx.moveTo(x, L.mapY + L.mapH - 8);
    ctx.lineTo(x, L.mapY + L.mapH - 2);
    ctx.stroke();
  }
  for (let j = 10; j < MAP_H; j += 10) {
    const y = viewToMapY(L, j * BASE_SCALE);
    if (y < L.mapY + 1 || y > L.mapY + L.mapH - 1) continue;
    ctx.beginPath();
    ctx.moveTo(L.mapX + 2, y);
    ctx.lineTo(L.mapX + 8, y);
    ctx.moveTo(L.mapX + L.mapW - 8, y);
    ctx.lineTo(L.mapX + L.mapW - 2, y);
    ctx.stroke();
  }
  ctx.restore();
}

/* 比例尺：长度随缩放变化，刻度文字跟着选一个「好看」的整数米 */
const SCALE_STEPS = [50, 100, 200, 250, 500, 1000, 2000, 4000];
function scaleBarMeters(L) {
  const pxPerM = viewCellPx(L) / CELL;
  for (const m of SCALE_STEPS) {
    if (m * pxPerM >= 70) return m;
  }
  return SCALE_STEPS[SCALE_STEPS.length - 1];
}
/* 缩放徽标：比例尺正上方的小胶囊，读数来自 mapViewInfo()（视图唯一出口） */
function drawZoomBadge(ctx, L) {
  const z = mapViewInfo().zoom;
  const text = `${z.toFixed(1)}×`;
  const bx = L.mapX + 9;
  const by = L.mapY + L.mapH - 62;
  const w = 46;
  const h = 16;
  ctx.save();
  roundRectPath(ctx, bx, by, w, h, 5);
  ctx.fillStyle = 'rgba(4,10,18,0.72)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(61,240,255,0.25)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.font = `bold 9px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = z > 1.001 ? 'rgba(141,233,255,0.92)' : 'rgba(150,185,210,0.70)';
  ctx.fillText(text, bx + w / 2, by + h / 2 + 0.3);
  ctx.restore();
}

function drawScaleBar(ctx, L) {
  const pxPerM = viewCellPx(L) / CELL;
  const meters = scaleBarMeters(L);
  const len = meters * pxPerM;
  const label = meters >= 1000 ? `${meters / 1000} km` : `${meters} m`;
  const bx = L.mapX + 16;
  const by = L.mapY + L.mapH - 24;
  ctx.save();
  roundRectPath(ctx, bx - 7, by - 16, len + 52, 24, 5);
  ctx.fillStyle = 'rgba(4,10,18,0.72)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(61,240,255,0.25)';
  ctx.lineWidth = 1;
  ctx.stroke();

  const segs = 4;
  for (let i = 0; i < segs; i++) {
    ctx.fillStyle = i % 2 ? 'rgba(226,242,255,0.85)' : 'rgba(36,78,108,0.95)';
    ctx.fillRect(bx + (len / segs) * i, by - 2, len / segs, 3);
  }
  ctx.fillStyle = 'rgba(190,220,240,0.8)';
  ctx.font = `9px ${FONT}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText('0', bx, by + 7);
  ctx.textAlign = 'right';
  ctx.fillText(label, bx + len, by + 7);
  ctx.restore();
}

function drawCompass(ctx, L) {
  const cx = L.mapX + L.mapW - 30;
  const cy = L.mapY + 30;
  ctx.save();
  ctx.fillStyle = 'rgba(4,10,18,0.68)';
  ctx.beginPath();
  ctx.arc(cx, cy, 16, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(61,240,255,0.28)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = 'rgba(255,90,140,0.95)';
  ctx.beginPath();
  ctx.moveTo(cx, cy - 10);
  ctx.lineTo(cx + 4.5, cy + 2);
  ctx.lineTo(cx, cy);
  ctx.lineTo(cx - 4.5, cy + 2);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = 'rgba(220,235,250,0.85)';
  ctx.font = 'bold 8px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('N', cx, cy + 9);
  ctx.restore();
}

function drawMapFrame(ctx, L) {
  ctx.save();
  roundRectPath(ctx, L.mapX, L.mapY, L.mapW, L.mapH, 5);
  ctx.strokeStyle = 'rgba(61,240,255,0.35)';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  const c = 16;
  ctx.strokeStyle = 'rgba(140,240,255,0.62)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(L.mapX, L.mapY + c);
  ctx.lineTo(L.mapX, L.mapY);
  ctx.lineTo(L.mapX + c, L.mapY);
  ctx.moveTo(L.mapX + L.mapW - c, L.mapY);
  ctx.lineTo(L.mapX + L.mapW, L.mapY);
  ctx.lineTo(L.mapX + L.mapW, L.mapY + c);
  ctx.moveTo(L.mapX + L.mapW, L.mapY + L.mapH - c);
  ctx.lineTo(L.mapX + L.mapW, L.mapY + L.mapH);
  ctx.lineTo(L.mapX + L.mapW - c, L.mapY + L.mapH);
  ctx.moveTo(L.mapX + c, L.mapY + L.mapH);
  ctx.lineTo(L.mapX, L.mapY + L.mapH);
  ctx.lineTo(L.mapX, L.mapY + L.mapH - c);
  ctx.stroke();
  ctx.restore();
}

function drawLandmarkPanel(ctx, L) {
  const { panelX: x, panelY: y, panelW: w, panelH: h } = L;
  ctx.save();
  roundRectPath(ctx, x, y, w, h, 6);
  ctx.fillStyle = 'rgba(6,13,24,0.90)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(61,240,255,0.26)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = `bold 13px ${FONT}`;
  ctx.fillStyle = '#8de9ff';
  ctx.fillText('地标档案', x + 14, y + 21);
  ctx.textAlign = 'right';
  ctx.font = `10px ${FONT}`;
  ctx.fillStyle = 'rgba(130,170,200,0.65)';
  ctx.fillText(`${LANDMARKS.length} 处`, x + w - 14, y + 21);
  ctx.strokeStyle = 'rgba(61,240,255,0.16)';
  ctx.beginPath();
  ctx.moveTo(x + 12, y + 32);
  ctx.lineTo(x + w - 12, y + 32);
  ctx.stroke();

  const districtIdx = new Map(DISTRICTS.map((d, i) => [d.id, i]));
  const rows = LANDMARKS.slice().sort((a, b) => (
    (districtIdx.get(a.district) ?? 99) - (districtIdx.get(b.district) ?? 99) ||
    a.cy - b.cy || a.cx - b.cx
  ));

  const rowCount = rows.length;
  const footerH = 18;
  const showElev = h >= 520;
  const showLegend = h >= 480;
  const reserved = 46 + footerH + (showElev ? 40 : 0) + (showLegend ? 108 : 0);
  const rowH = Math.max(13, Math.min(21, (h - reserved) / rowCount));
  const nameFont = rowH >= 18 ? 12 : rowH >= 15 ? 11 : 10;
  const districtFont = nameFont - 2;

  let ry = y + 46;
  ctx.textBaseline = 'middle';
  for (const lm of rows) {
    const style = LANDMARK_STYLE[lm.kind] || { color: '#8dd8ff', glyph: '·' };
    ctx.fillStyle = style.color;
    ctx.fillRect(x + 14, ry - 4, 8, 8);
    ctx.strokeStyle = 'rgba(4,10,18,0.8)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 14, ry - 4, 8, 8);
    ctx.textAlign = 'left';
    ctx.font = `${nameFont}px ${FONT}`;
    ctx.fillStyle = 'rgba(222,236,248,0.90)';
    ctx.fillText(lm.name, x + 28, ry);
    const d = DISTRICTS[districtIdx.get(lm.district)];
    if (d) {
      ctx.textAlign = 'right';
      ctx.font = `${districtFont}px ${FONT}`;
      ctx.fillStyle = 'rgba(130,165,190,0.55)';
      ctx.fillText(d.name, x + w - 12, ry);
    }
    ry += rowH;
  }

  let cursor = ry + 6;
  if (showElev) {
    drawElevationScale(ctx, x + 14, cursor, w - 28);
    cursor += 38;
  }

  if (showLegend) {
    const legendY = cursor + 4;
    ctx.textAlign = 'left';
    ctx.font = `bold 11px ${FONT}`;
    ctx.fillStyle = '#8de9ff';
    ctx.fillText('图例', x + 14, legendY);
    ctx.strokeStyle = 'rgba(61,240,255,0.16)';
    ctx.beginPath();
    ctx.moveTo(x + 12, legendY - 10);
    ctx.lineTo(x + w - 12, legendY - 10);
    ctx.stroke();

    const legend = [
      { color: '#ffd23d', shape: 'circle', text: '主线任务' },
      { color: '#c45bff', shape: 'square', text: '副业' },
      { color: '#3df0ff', shape: 'diamond', text: '枪店 / 喷漆' },
      { color: '#6bffc4', shape: 'dot', text: '产业' },
      { color: '#4f9dff', shape: 'dot', text: '警察' },
    ];
    let ly = legendY + 19;
    for (const row of legend) {
      drawLegendShape(ctx, x + 18, ly, row.color, row.shape);
      ctx.textAlign = 'left';
      ctx.font = `10px ${FONT}`;
      ctx.fillStyle = 'rgba(200,220,238,0.78)';
      ctx.fillText(row.text, x + 30, ly);
      ly += 17;
    }
  }

  ctx.textAlign = 'center';
  ctx.font = `9px ${FONT}`;
  ctx.fillStyle = 'rgba(130,165,190,0.55)';
  ctx.fillText('点击设路点 · 右键清除 · 滚轮缩放', x + w / 2, y + h - 10);
  ctx.restore();
}

/** 侧栏底部：0–150 m 的海拔色带，和地图上的山体明暗对应 */
function drawElevationScale(ctx, x, y, w) {
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = `10px ${FONT}`;
  ctx.fillStyle = 'rgba(160,195,220,0.85)';
  ctx.fillText('海拔', x, y);
  ctx.textAlign = 'right';
  ctx.font = `9px ${FONT}`;
  ctx.fillStyle = 'rgba(130,165,190,0.60)';
  ctx.fillText('0 – 150 m', x + w, y);

  const bx = x;
  const by = y + 10;
  const bw = w;
  const bh = 5;
  const grad = ctx.createLinearGradient(bx, by, bx + bw, by);
  grad.addColorStop(0, 'rgb(34,48,47)');
  grad.addColorStop(0.55, 'rgb(76,78,62)');
  grad.addColorStop(1, 'rgb(98,90,70)');
  ctx.fillStyle = grad;
  ctx.fillRect(bx, by, bw, bh);
  ctx.strokeStyle = 'rgba(4,10,18,0.8)';
  ctx.lineWidth = 1;
  ctx.strokeRect(bx, by, bw, bh);

  ctx.fillStyle = 'rgba(180,210,232,0.70)';
  for (let i = 1; i < 6; i++) {
    const tx = bx + (bw / 6) * i;
    ctx.fillRect(tx, by + bh, 1, 2);
  }
  ctx.restore();
}

function drawLegendShape(ctx, x, y, color, shape) {
  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = 'rgba(4,10,18,0.8)';
  ctx.lineWidth = 1;
  if (shape === 'circle') {
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (shape === 'square') {
    ctx.fillRect(x - 4, y - 4, 8, 8);
    ctx.strokeRect(x - 4, y - 4, 8, 8);
  } else if (shape === 'diamond') {
    ctx.beginPath();
    ctx.moveTo(x, y - 5);
    ctx.lineTo(x + 5, y);
    ctx.lineTo(x, y + 5);
    ctx.lineTo(x - 5, y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** 区域边界：相邻格属于不同区域（且都是陆地）处画 1px 低透明度虚线。构建期算一次。 */
function collectDistrictBorders(map) {
  const segs = [];
  const dist = map.dist;
  const cells = map.cells;
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (dist[i] < 0) continue;
      const x0 = x * BASE_SCALE, y0 = y * BASE_SCALE;
      if (x + 1 < MAP_W && cells[i + 1] === 1 && dist[i + 1] >= 0 && dist[i + 1] !== dist[i]) {
        segs.push([(x + 1) * BASE_SCALE, y0, (x + 1) * BASE_SCALE, y0 + BASE_SCALE]);
      }
      if (y + 1 < MAP_H && cells[i + MAP_W] === 1 && dist[i + MAP_W] >= 0 &&
          dist[i + MAP_W] !== dist[i]) {
        segs.push([x0, (y + 1) * BASE_SCALE, x0 + BASE_SCALE, (y + 1) * BASE_SCALE]);
      }
    }
  }
  return segs;
}

function drawDistrictBorders(ctx, L) {
  if (!districtBorderSegs.length) return;
  ctx.save();
  ctx.beginPath();
  for (const [ax, ay, bx, by] of districtBorderSegs) {
    const x0 = viewToMapX(L, ax), y0 = viewToMapY(L, ay);
    const x1 = viewToMapX(L, bx), y1 = viewToMapY(L, by);
    if (Math.max(x0, x1) < L.mapX || Math.min(x0, x1) > L.mapX + L.mapW ||
        Math.max(y0, y1) < L.mapY || Math.min(y0, y1) > L.mapY + L.mapH) continue;
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
  }
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = 'rgba(126,196,255,0.30)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

/** 街名：懒加载 world/roadnames.js，取最长约 26 条沿路旋转绘制，参与碰撞避让 */
function ensureRoadNames() {
  if (streetNames || streetNamesLoading || roadNamesMissing) return;
  streetNamesLoading = true;
  import('./world/roadnames.js')
    .then((mod) => {
      const fn = mod && mod.buildRoadNames;
      if (typeof fn !== 'function') { roadNamesMissing = true; return; }
      /* 路网还没建好时先留空，下次重开 / 重绘再取（import 已缓存，重试无成本） */
      if (!G.roadnet || !baseMap) return;
      const list = fn(G.roadnet, baseMap);
      if (!Array.isArray(list)) { roadNamesMissing = true; return; }
      /* 路网存在但暂时没有可用街名：记为空数组，避免每次重绘都重算一遍 */
      /* 全量保留（按长度降序）：绘制时再挑「当前视口内最长的 26 条」，
         这样放大到 3.2× 时视野里仍然有街名，而不是只剩远处的几条长街。 */
      streetNames = list
        .filter((s) => s && s.name && Number.isFinite(s.ax) && Number.isFinite(s.az) &&
          Number.isFinite(s.bx) && Number.isFinite(s.bz))
        .sort((a, b) => (b.length || 0) - (a.length || 0));
      /* 名单到齐后补画一帧（此时全图仍打开才有意义） */
      if (streetNames.length && lastBigCanvas && isCanvasVisible(lastBigCanvas)) {
        drawBigMap(lastBigCanvas);
      }
    })
    .catch(() => { roadNamesMissing = true; })   // 模块不存在 / 构建失败：静默跳过
    .finally(() => { streetNamesLoading = false; });
}

function drawStreetNames(ctx, L, taken) {
  if (!streetNames || !streetNames.length) return;
  const font = labelFont(9.5);
  const bright = view.zoom > 1.6;
  let placed = 0;
  for (const s of streetNames) {
    if (placed >= 26) break;
    const [ax, ay] = worldToBigMap(L, s.ax, s.az);
    const [bx, by] = worldToBigMap(L, s.bx, s.bz);
    /* 屏幕外整段跳过（含少量余量） */
    const minX = Math.min(ax, bx), maxX = Math.max(ax, bx);
    const minY = Math.min(ay, by), maxY = Math.max(ay, by);
    if (maxX < L.mapX + 4 || minX > L.mapX + L.mapW - 4 ||
        maxY < L.mapY + 4 || minY > L.mapY + L.mapH - 4) continue;
    /* 太短的段（屏幕上不足 26px）不写名，免得挤成一堆 */
    if (Math.hypot(bx - ax, by - ay) < 26) continue;
    const mx = (ax + bx) / 2, my = (ay + by) / 2;
    if (mx < L.mapX + 12 || mx > L.mapX + L.mapW - 12 ||
        my < L.mapY + 10 || my > L.mapY + L.mapH - 10) continue;
    let angle = Math.atan2(by - ay, bx - ax);
    if (Math.cos(angle) < 0) angle += Math.PI;
    const tw = measureText(ctx, s.name, font);
    if (overlapsBox(taken, mx, my, tw, 11, 3)) continue;
    /* 名字只在地图上够宽的段上出现，缩放越大出现得越多 */
    if (tw > Math.hypot(bx - ax, by - ay) + 14) continue;
    ctx.save();
    ctx.translate(mx, my);
    ctx.rotate(angle);
    drawMapText(ctx, s.name, 0, 0, {
      font,
      color: bright ? 'rgba(226,238,250,0.80)' : 'rgba(214,230,246,0.62)',
      outline: 'rgba(3,8,15,0.92)',
      lineWidth: 2.4,
    });
    ctx.restore();
    const c = Math.abs(Math.cos(angle)), sn = Math.abs(Math.sin(angle));
    pushBox(taken, mx, my, tw * c + 11 * sn + 2, tw * sn + 11 * c + 2);
    placed++;
  }
}

/** 绘制全城地图（M 键）。视图缩放 / 平移通过模块内的 view 状态生效。 */
export function drawBigMap(canvas) {
  if (!baseCanvas || !canvas) return;
  lastBigCanvas = canvas;
  ensureRoadNames();

  const ctx = canvas.getContext('2d');
  const L = bigMapLayout(canvas.width, canvas.height);
  const W = canvas.width, H = canvas.height;
  viewClamp();
  ctx.clearRect(0, 0, W, H);

  const bg = ctx.createRadialGradient(W * 0.42, H * 0.38, 40, W * 0.42, H * 0.38, W * 0.8);
  bg.addColorStop(0, '#08162a');
  bg.addColorStop(1, '#03070f');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  drawBigHeader(ctx, L);

  const p = G.player;
  const toMap = (wx, wz) => worldToBigMap(L, wx, wz);

  const taken = resetTaken();
  /* 预留比例尺和罗盘的不可读区 */
  const scaleLen = scaleBarMeters(L) * (viewCellPx(L) / CELL);
  pushBox(taken, L.mapX + 16 + (scaleLen + 52) / 2,
    L.mapY + L.mapH - 12, scaleLen + 60, 28);
  /* 比例尺上方的缩放徽标 */
  pushBox(taken, L.mapX + 9 + 23, L.mapY + L.mapH - 54, 46, 16);
  pushBox(taken, L.mapX + L.mapW - 30, L.mapY + 30, 36, 36);

  ctx.save();
  roundRectPath(ctx, L.mapX, L.mapY, L.mapW, L.mapH, 5);
  ctx.clip();

  ctx.fillStyle = '#061021';
  ctx.fillRect(L.mapX, L.mapY, L.mapW, L.mapH);

  /* 底图：按视图只贴可视源矩形，缩放后不会把整张 1440×1080 反复重采样 */
  const src = viewSourceRect(L);
  if (src.ex > src.sx && src.ey > src.sy) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(baseCanvas,
      src.sx, src.sy, src.ex - src.sx, src.ey - src.sy,
      viewToMapX(L, src.sx), viewToMapY(L, src.sy),
      (src.ex - src.sx) * src.k, (src.ey - src.sy) * src.k);
  }

  /* 区域边界虚线与网格刻度贴在底图上，先画 */
  drawDistrictBorders(ctx, L);

  const lk = getLastKnownPos();
  const searchR = getSearchRadius();
  if (lk && searchR > 0) {
    const [lx, ly] = toMap(lk.x, lk.z);
    drawSearchZone(ctx, lx, ly, (searchR / CELL) * viewCellPx(L), getDropFlash());
  }

  const currentCell = p ? worldToCell(p.x, p.z) : null;
  const currentDistrict = baseMap && currentCell
    ? districtOf(baseMap.dist, currentCell.cx, currentCell.cy)
    : null;

  drawRiverLabels(ctx, L, toMap, taken);
  drawBridgeLabels(ctx, L, toMap, taken);
  drawHillLabels(ctx, L, toMap, taken);
  const landmarkEntries = drawLandmarkIcons(ctx, L, toMap, taken);
  drawDistrictLabels(ctx, L, toMap, taken, currentDistrict);
  /* 街名优先级低于区域 / 地标，仍参与同一套避让 */
  drawStreetNames(ctx, L, taken);
  if (p) drawGameMarkers(ctx, L, toMap, taken, p);
  drawLandmarkLabels(ctx, L, landmarkEntries, taken);
  drawMapGridTicks(ctx, L);
  drawScaleBar(ctx, L);
  drawZoomBadge(ctx, L);
  drawCompass(ctx, L);

  ctx.restore();

  drawMapFrame(ctx, L);
  drawLandmarkPanel(ctx, L);
}

/* ============================================================
   全图交互（main.js 接线：attachMapControls + mapViewInfo）
   ============================================================ */

/** 世界坐标 → 全图内部像素（含缩放 / 平移） */
function worldToBigMap(L, wx, wz) {
  return [
    viewToMapX(L, (wx / CELL + MAP_W / 2) * BASE_SCALE),
    viewToMapY(L, (wz / CELL + MAP_H / 2) * BASE_SCALE),
  ];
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

/** 当前视图状态（缩放倍数与底图像素中心），调试 / 存档复位用 */
export function mapViewInfo() {
  return { zoom: view.zoom, cx: view.cx, cy: view.cy };
}

/** 视图复位：整张地图铺满图框 */
function resetMapView() {
  view.zoom = 1;
  view.cx = BASE_W / 2;
  view.cy = BASE_H / 2;
}

/**
 * 全图鼠标交互：滚轮以指针为中心缩放、左键拖动平移、点击设点、右键清除、双击复位。
 * opts: { redraw(), onWaypoint(world|null), onToast(title, sub) }
 * 本模块不写 G.waypoint、不弹提示，只把意图交给调用方。
 */
export function attachMapControls(canvas, opts = {}) {
  if (!canvas) return () => {};
  const redraw = typeof opts.redraw === 'function' ? opts.redraw : () => drawBigMap(canvas);
  const onWaypoint = typeof opts.onWaypoint === 'function' ? opts.onWaypoint : null;
  const onToast = typeof opts.onToast === 'function' ? opts.onToast : null;

  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      redraw();
    });
  };

  /* 事件坐标 → 画布内部像素（画布有 DPR 缩放） */
  const toCanvasPx = (e) => {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return {
      px: ((e.clientX - r.left) / r.width) * canvas.width,
      py: ((e.clientY - r.top) / r.height) * canvas.height,
    };
  };

  /* 以某个画布点为中心缩放，点下的地物保持不动 */
  const zoomAt = (px, py, nextZoom) => {
    const L = bigMapLayout(canvas.width, canvas.height);
    const z = Math.min(VIEW_MAX_ZOOM, Math.max(VIEW_MIN_ZOOM, nextZoom));
    if (Math.abs(z - view.zoom) < 1e-4) return;
    const bx = viewFromMapX(L, px);
    const by = viewFromMapY(L, py);
    view.zoom = z;
    const k = viewPxScale(L);
    view.cx = bx - (px - L.mapX - L.mapW / 2) / k;
    view.cy = by - (py - L.mapY - L.mapH / 2) / k;
    viewClamp();
  };

  const zoomCenter = (factor) => {
    const L = bigMapLayout(canvas.width, canvas.height);
    zoomAt(L.mapX + L.mapW / 2, L.mapY + L.mapH / 2, view.zoom * factor);
    schedule();
  };

  const onWheel = (e) => {
    const pt = toCanvasPx(e);
    if (!pt) return;
    const L = bigMapLayout(canvas.width, canvas.height);
    /* 只在地图框内缩放；右侧档案面板滚轮保持原样 */
    if (pt.px < L.mapX || pt.px > L.mapX + L.mapW ||
        pt.py < L.mapY || pt.py > L.mapY + L.mapH) return;
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * 0.0016);
    zoomAt(pt.px, pt.py, view.zoom * factor);
    schedule();
  };

  let dragging = false;
  let lastX = 0, lastY = 0;
  let pressD = 0, pressX = 0, pressY = 0;
  let pathD = 0;                 // 累计移动路径长度：拖出去再拖回原点也不算点击
  /* 双击复位会把两次 click 一起吃掉：点击延迟 300ms 落地（dblclick 阈值 ~500ms） */
  const CLICK_DELAY = 300;
  let clickTimer = 0;
  let pendingPt = null;

  const inMapFrame = (L, px, py) => (
    px >= L.mapX && px <= L.mapX + L.mapW &&
    py >= L.mapY && py <= L.mapY + L.mapH
  );

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    const pt = toCanvasPx(e);
    if (!pt) return;
    /* 只有落在地图框内才允许拖动 / 点击；右侧档案面板与标题区不响应 */
    const L = bigMapLayout(canvas.width, canvas.height);
    if (!inMapFrame(L, pt.px, pt.py)) return;
    /* 双击的第二次按下：立刻取消待落地点击，避免先设点再复位 */
    if (e.detail >= 2) {
      clearTimeout(clickTimer);
      clickTimer = 0;
      pendingPt = null;
    }
    dragging = true;
    pressD = 0;
    pathD = 0;
    lastX = pressX = pt.px;
    lastY = pressY = pt.py;
    try { canvas.setPointerCapture?.(e.pointerId); } catch { /* 合成事件 / 已释放 */ }
  };

  const onPointerMove = (e) => {
    if (!dragging) return;
    const pt = toCanvasPx(e);
    if (!pt) return;
    const dx = pt.px - lastX, dy = pt.py - lastY;
    if (!dx && !dy) return;
    lastX = pt.px;
    lastY = pt.py;
    pressD = Math.hypot(pt.px - pressX, pt.py - pressY);
    pathD += Math.abs(dx) + Math.abs(dy);
    /* 位移超过 4px 才算拖动：小于阈值时当点击处理 */
    if (pressD <= 4) return;
    const L = bigMapLayout(canvas.width, canvas.height);
    const k = viewPxScale(L);
    view.cx -= dx / k;
    view.cy -= dy / k;
    viewClamp();
    if (!canvas.classList.contains('dragging')) canvas.classList.add('dragging');
    schedule();
  };

  const onPointerUp = (e) => {
    if (!dragging) return;
    dragging = false;
    try { canvas.releasePointerCapture?.(e.pointerId); } catch { /* 已释放 */ }
    canvas.classList.remove('dragging');
    if (pressD > 4 || pathD > 6) return;   // 拖动（哪怕拖回原点）后不触发点击
    const pt = toCanvasPx(e);
    if (!pt) return;
    pendingPt = pt;
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      clickTimer = 0;
      const p0 = pendingPt;
      pendingPt = null;
      if (!p0) return;
      /* 单击设点：内部像素 → 世界坐标；吸附与 G.waypoint 由调用方负责 */
      const world = bigMapPointToWorld(canvas, p0.px, p0.py);
      if (!world) {
        onToast?.('点在地图上', '地图右侧是地标档案');
        return;
      }
      onWaypoint?.(world);
      schedule();          // 让路点标记立刻出现，不必等下一次视图变化
    }, CLICK_DELAY);
  };

  const onPointerCancel = (e) => {
    dragging = false;
    pressD = 0;
    pathD = 0;
    try { canvas.releasePointerCapture?.(e.pointerId); } catch { /* 已释放 */ }
    canvas.classList.remove('dragging');
  };

  const onContextMenu = (e) => {
    e.preventDefault();
    onWaypoint?.(null);
    schedule();            // 清除路点后立即重绘
  };

  const onDblClick = (e) => {
    /* 双击 = 复位：取消两次待落地点击，不设路点 */
    e.preventDefault();
    clearTimeout(clickTimer);
    clickTimer = 0;
    pendingPt = null;
    resetMapView();
    schedule();
  };

  /* 打开地图期间：+/- 缩放、0 复位。地图关闭时完全不响应，避免抢走游戏按键 */
  const onKeyDown = (e) => {
    if (!isCanvasVisible(canvas)) return;
    if (e.key === '+' || e.key === '=') { zoomCenter(1.25); e.preventDefault(); }
    else if (e.key === '-' || e.key === '_') { zoomCenter(0.8); e.preventDefault(); }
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
