/* ============================================================
   minimap.js — 雷达小地图
   把整张地图预渲染到离屏 canvas，每帧旋转裁切出玩家周围的窗口。
   ============================================================ */

import { G } from './state.js';
import { MAP_W, MAP_H, CELL, DISTRICTS, cellToWorld, LANDMARKS } from './mapdata.js';
import { getLastKnownPos, getSearchRadius, getDropFlash, isPlayerSeen } from './wanted.js';
import { SPRAY_SHOPS } from './paint.js';
import { SHOP_POINTS, PROPERTIES } from './economy.js';

/* 副业点位置（与 jobs.js 保持一致） */
const ACTIVITIES = [
  { cx: 61, cy: 49, color: '#f2b21c' },
  { cx: 66, cy: 62, color: '#3d8bff' },
  { cx: 90, cy: 74, color: '#c45bff' },
];

let baseCanvas = null;
let baseCtx = null;

/** 预渲染整张地图（道路 / 陆地 / 绿地 / 水） */
export function buildMinimapBase(map) {
  const SCALE = 6;                       // 每格 6 像素
  const W = MAP_W * SCALE, H = MAP_H * SCALE;
  baseCanvas = document.createElement('canvas');
  baseCanvas.width = W;
  baseCanvas.height = H;
  baseCtx = baseCanvas.getContext('2d');

  // 水
  baseCtx.fillStyle = '#0a2038';
  baseCtx.fillRect(0, 0, W, H);

  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      const cell = map.cells[i];
      if (cell === 0) continue;                    // 水
      const d = map.dist[i];
      const region = d >= 0 ? DISTRICTS[d] : null;

      let color;
      if (map.green[i]) color = '#1d4a2a';
      else if (map.road[i]) color = '#4a4d58';
      else color = region ? region.fill : '#33333d';

      baseCtx.fillStyle = color;
      baseCtx.fillRect(x * SCALE, y * SCALE, SCALE, SCALE);
    }
  }

  // 区域名（只在雷达里做标记）
  baseCtx.font = 'bold 9px sans-serif';
  baseCtx.textAlign = 'center';
  baseCtx.fillStyle = 'rgba(255,255,255,0.5)';
  for (const d of DISTRICTS) {
    const [x0, y0, x1, y1] = d.rect;
    const cx = ((x0 + x1) / 2) * SCALE;
    const cy = ((y0 + y1) / 2) * SCALE;
    baseCtx.fillText(d.name, cx, cy);
  }
}

/**
 * 画通缉搜索圈 + LKP 标记（雷达与大地图共用）
 * @param ctx    已经换算到地图坐标系的 2D context
 * @param x,y    LKP 的像素坐标
 * @param rPx    搜索半径（像素）
 * @param flash  降星闪烁强度 0..1
 */
function drawSearchZone(ctx, x, y, rPx, flash) {
  if (!(rPx > 0)) return;
  const t = G.time;

  // 柔和的红色光晕：在深色地图上读得清，又不会盖住道路
  const grad = ctx.createRadialGradient(x, y, rPx * 0.1, x, y, rPx);
  grad.addColorStop(0, 'rgba(255,64,80,0.03)');
  grad.addColorStop(0.7, 'rgba(255,64,80,0.11)');
  grad.addColorStop(1, 'rgba(255,64,80,0.30)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, rPx, 0, Math.PI * 2);
  ctx.fill();

  // 虚线圆：GTA 雷达上最有辨识度的通缉反馈；降星时变白并快速闪
  ctx.save();
  ctx.setLineDash([6, 5]);
  ctx.lineDashOffset = -t * 9;
  if (flash > 0) {
    const a = 0.55 + 0.45 * Math.abs(Math.sin(t * 18));
    ctx.strokeStyle = `rgba(255,240,240,${a.toFixed(2)})`;
    ctx.lineWidth = 2.6;
  } else {
    const a = 0.72 + 0.1 * Math.sin(t * 2.6);
    ctx.strokeStyle = `rgba(255,96,110,${a.toFixed(2)})`;
    ctx.lineWidth = 1.9;
  }
  ctx.beginPath();
  ctx.arc(x, y, rPx, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // LKP 标记：黑底空心圈 + 准星，和蓝色警车点、黄色任务点都区分得开
  const blink = flash > 0 ? (Math.sin(t * 24) > 0 ? 1 : 0.4) : 1;
  ctx.strokeStyle = 'rgba(0,0,0,0.7)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(x, y, 5.5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = `rgba(255,58,70,${(0.95 * blink).toFixed(2)})`;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.arc(x, y, 5.5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    ctx.moveTo(x + dx * 6.5, y + dy * 6.5);
    ctx.lineTo(x + dx * 10, y + dy * 10);
  }
  ctx.stroke();
  ctx.fillStyle = `rgba(255,225,225,${(0.95 * blink).toFixed(2)})`;
  ctx.beginPath();
  ctx.arc(x, y, 1.7, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * 绘制雷达
 * @param ctx    2D context（#radar 元素）
 * @param size   画布尺寸（像素）
 */
export function drawMinimap(ctx, size) {
  if (!baseCanvas) return;
  const p = G.player;
  if (!p) return;

  const SCALE = 6;
  const RANGE_CELLS = 16;                   // 半径覆盖的格数
  const zoom = SCALE * (p.inVehicle ? 1.05 : 1.45);

  ctx.save();
  ctx.clearRect(0, 0, size, size);

  const roundClip = () => {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(1.5, 1.5, size - 3, size - 3, 14);
    else ctx.rect(1.5, 1.5, size - 3, size - 3);
    ctx.clip();
  };

  // 玻璃方窗裁切
  roundClip();

  ctx.fillStyle = '#050b18';
  ctx.fillRect(0, 0, size, size);

  const px = (p.x / CELL + MAP_W / 2) * SCALE;
  const py = (p.z / CELL + MAP_H / 2) * SCALE;
  // 步行朝向是 (sin, cos)，车载朝向是 (cos, sin)；统一把玩家前方旋转到雷达正上方
  const mapRot = p.inVehicle ? (-p.inVehicle.angle - Math.PI / 2) : (p.angle - Math.PI);

  ctx.translate(size / 2, size / 2);
  ctx.rotate(mapRot);                      // 地图随玩家朝向旋转
  ctx.scale(zoom / SCALE, zoom / SCALE);
  ctx.translate(-px, -py);

  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(baseCanvas, 0, 0);

  ctx.restore();

  // 目标标记与 GPS 引导线（在旋转后的坐标系里画，所以要重做变换）
  ctx.save();
  roundClip();
  ctx.translate(size / 2, size / 2);
  ctx.rotate(mapRot);
  ctx.scale(zoom / SCALE, zoom / SCALE);
  ctx.translate(-px, -py);

  const worldToMini = (wx, wz) => [
    (wx / CELL + MAP_W / 2) * SCALE,
    (wz / CELL + MAP_H / 2) * SCALE,
  ];

  // GPS 导航引导线：主线/副业目标（gpsTarget）→ 接活黄圈 → 自定路点
  const gpsTarget = G.gpsTarget || G.jobMarker || null;
  const waypoint = G.waypoint || null;
  if (gpsTarget) {
    const [gx, gy] = worldToMini(gpsTarget.x, gpsTarget.z);
    ctx.strokeStyle = 'rgba(61,240,255,0.45)';
    ctx.lineWidth = (4.0 * SCALE) / zoom;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(gx, gy);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,210,61,0.92)';
    ctx.lineWidth = (1.6 * SCALE) / zoom;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(gx, gy);
    ctx.stroke();
  }

  // 通缉：LKP 搜索圈（地图之上、所有标记之下）
  const lk = getLastKnownPos();
  const searchR = getSearchRadius();
  if (lk && searchR > 0) {
    const [lx, ly] = worldToMini(lk.x, lk.z);
    drawSearchZone(ctx, lx, ly, (searchR / CELL) * SCALE, getDropFlash());
  }

  // 任务路点（剧情固定点，黄/青色）
  for (const m of G.markers) {
    const [mx, my] = worldToMini(m.x, m.z);
    ctx.fillStyle = m.color || '#ffd23d';
    ctx.beginPath();
    ctx.arc(mx, my, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // 移动目标（gpsTarget 不是剧情路点时，画成红/金色菱形）
  if (gpsTarget) {
    const [gx, gy] = worldToMini(gpsTarget.x, gpsTarget.z);
    const col = gpsTarget.color || '#ffd23d';
    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = col;
    ctx.fillRect(-4, -4, 8, 8);
    ctx.strokeStyle = 'rgba(0,0,0,0.7)';
    ctx.lineWidth = 1.1;
    ctx.strokeRect(-4, -4, 8, 8);
    ctx.restore();
  }

  // 自定路点（金色菱形 + 内点）
  if (waypoint) {
    const [wx, wy] = worldToMini(waypoint.x, waypoint.z);
    ctx.save();
    ctx.translate(wx, wy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#ffd23d';
    ctx.fillRect(-5, -5, 10, 10);
    ctx.strokeStyle = 'rgba(0,0,0,0.8)';
    ctx.lineWidth = 1.3;
    ctx.strokeRect(-5, -5, 10, 10);
    ctx.restore();
  }

  // 任务接活点（黄色）
  if (G.jobMarker) {
    const [jx, jy] = worldToMini(G.jobMarker.x, G.jobMarker.z);
    ctx.fillStyle = '#ffd23d';
    ctx.beginPath();
    ctx.arc(jx, jy, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.7)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }

  // 副业点（不同颜色的小方块）
  for (const a of ACTIVITIES) {
    const w = cellToWorld(a.cx, a.cy);
    const [ax, ay] = worldToMini(w.x, w.z);
    ctx.fillStyle = a.color;
    ctx.fillRect(ax - 2.5, ay - 2.5, 5, 5);
    ctx.strokeStyle = 'rgba(0,0,0,0.5)';
    ctx.lineWidth = 0.8;
    ctx.strokeRect(ax - 2.5, ay - 2.5, 5, 5);
  }

  // 枪店（青色实心菱形，带脉冲描边；雷达上只留色块，不画字）
  const pulse = 0.55 + 0.45 * Math.abs(Math.sin(G.time * 2.4));
  for (const s of SHOP_POINTS) {
    const w = cellToWorld(s.cx, s.cy);
    const [sx, sy] = worldToMini(w.x, w.z);
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#3df0ff';
    ctx.fillRect(-2.1, -2.1, 4.2, 4.2);
    ctx.strokeStyle = `rgba(0,0,0,${(0.55 * pulse).toFixed(2)})`;
    ctx.lineWidth = 1;
    ctx.strokeRect(-2.1, -2.1, 4.2, 4.2);
    ctx.restore();
  }

  // 产业（青绿小圆点；已买下的带一圈实心环）
  for (const s of PROPERTIES) {
    const w = cellToWorld(s.cx, s.cy);
    const [sx, sy] = worldToMini(w.x, w.z);
    const owned = !!G.assets?.[s.id]?.bought;
    ctx.fillStyle = owned ? '#6bffc4' : 'rgba(61,240,255,0.55)';
    ctx.beginPath();
    ctx.arc(sx, sy, 3.0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = owned ? 'rgba(0,0,0,0.7)' : 'rgba(61,240,255,0.85)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(sx, sy, owned ? 5.2 : 4.4, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 喷漆店（青色车库方块，比副业点大一号，冷却中画成空心）
  for (const s of SPRAY_SHOPS) {
    const [sx, sy] = worldToMini(s.x, s.z);
    const r = 3.4;
    if (s.cool > 0) {
      ctx.strokeStyle = 'rgba(61,240,255,0.55)';
      ctx.lineWidth = 1.4;
      ctx.strokeRect(sx - r, sy - r, r * 2, r * 2);
    } else {
      ctx.fillStyle = '#3df0ff';
      ctx.fillRect(sx - r, sy - r, r * 2, r * 2);
      ctx.strokeStyle = 'rgba(0,0,0,0.65)';
      ctx.lineWidth = 1;
      ctx.strokeRect(sx - r, sy - r, r * 2, r * 2);
    }
  }

  // 警察（蓝）：带朝向指示；没被看见时画出 ±55° / 12m 的视野扇形
  const seen = isPlayerSeen();
  for (const v of G.vehicles) {
    if (!v.isPolice || v.destroyed) continue;
    const [vx, vy] = worldToMini(v.x, v.z);
    // 距离越近越亮
    const d = Math.hypot(v.x - p.x, v.z - p.z);
    const a = Math.max(0.25, 1 - d / 90);

    // 视野扇形：告诉他们「看不见你的时候在找哪儿」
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
    ctx.arc(vx, vy, 3.4, 0, Math.PI * 2);
    ctx.fill();
    // 朝向短线
    ctx.strokeStyle = `rgba(140,200,255,${a.toFixed(2)})`;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(vx, vy);
    ctx.lineTo(vx + Math.cos(v.angle) * 6, vy + Math.sin(v.angle) * 6);
    ctx.stroke();
  }

  ctx.restore();

  // 降星时雷达边缘红闪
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

  // 屏幕外目标：沿雷达玻璃边缘画金色方向箭头
  const edgeFor = (target) => {
    if (!target) return;
    const [gx, gy] = worldToMini(target.x, target.z);
    const vx = (gx - px) * (zoom / SCALE);
    const vy = (gy - py) * (zoom / SCALE);
    const cosR = Math.cos(mapRot), sinR = Math.sin(mapRot);
    const rx = vx * cosR - vy * sinR;
    const ry = vx * sinR + vy * cosR;
    const halfBox = size * 0.43;
    const maxAxis = Math.max(Math.abs(rx), Math.abs(ry));
    if (maxAxis <= halfBox) return;
    const clampScale = halfBox / maxAxis;
    const ax = size / 2 + rx * clampScale;
    const ay = size / 2 + ry * clampScale;
    const ang = Math.atan2(ry, rx);
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(ang);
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
  };
  edgeFor(gpsTarget);
  if (waypoint) edgeFor({ x: waypoint.x, z: waypoint.z, color: '#ffd23d' });

  // 玩家箭头（固定在中心，不旋转）
  // 颜色语义：常态白；被通缉但没人看见 → 冷灰（被搜索）；
  //           被通缉且被看见 → 红蓝交替（警灯在追你）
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

  // 北向指示
  ctx.save();
  ctx.translate(size / 2, size / 2);
  ctx.rotate(mapRot);
  ctx.fillStyle = 'rgba(255,90,140,0.9)';
  ctx.font = 'bold 10px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('N', 0, -size / 2 + 14);
  ctx.restore();
}

/** 绘制大地图（暂停时的 M 键全屏地图） */
export function drawBigMap(canvas) {
  if (!baseCanvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#061021';
  ctx.fillRect(0, 0, W, H);

  const sx = W / (MAP_W * 6), sy = H / (MAP_H * 6);
  ctx.drawImage(baseCanvas, 0, 0, MAP_W * 6, MAP_H * 6, 0, 0, W, H);

  const toMap = (wx, wz) => [
    (wx / CELL + MAP_W / 2) * sx,
    (wz / CELL + MAP_H / 2) * sy,
  ];

  // 通缉：搜索圈同样画在大地图上（半径按 sx 换算）
  const lk = getLastKnownPos();
  const searchR = getSearchRadius();
  if (lk && searchR > 0) {
    const [lx, ly] = toMap(lk.x, lk.z);
    drawSearchZone(ctx, lx, ly, (searchR / CELL) * sx, getDropFlash());
  }

  // 区域名
  ctx.font = 'bold 13px sans-serif';
  ctx.textAlign = 'center';
  for (const d of DISTRICTS) {
    const [x0, y0, x1, y1] = d.rect;
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    ctx.fillText(d.name, ((x0 + x1) / 2) * sx, ((y0 + y1) / 2) * sy);
    ctx.fillStyle = 'rgba(255,255,255,0.3)';
    ctx.font = '10px sans-serif';
    ctx.fillText(d.en.toUpperCase(), ((x0 + x1) / 2) * sx, ((y0 + y1) / 2) * sy + 13);
    ctx.font = 'bold 13px sans-serif';
  }

  // 地标
  for (const lm of LANDMARKS) {
    const w = cellToWorld(lm.cx, lm.cy);
    const [mx, my] = toMap(w.x, w.z);
    ctx.fillStyle = 'rgba(61,240,255,0.9)';
    ctx.beginPath();
    ctx.arc(mx, my, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(180,220,255,0.75)';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(lm.name, mx + 6, my + 3);
    ctx.textAlign = 'center';
  }

  // 任务标记
  for (const m of G.markers) {
    const [mx, my] = toMap(m.x, m.z);
    ctx.fillStyle = m.color || '#ffd23d';
    ctx.beginPath();
    ctx.arc(mx, my, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // GPS 目标（移动中的敌人/接活点）
  const gps = G.gpsTarget || G.jobMarker || null;
  if (gps) {
    const [gx, gy] = toMap(gps.x, gps.z);
    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = gps.color || '#ffd23d';
    ctx.fillRect(-5.5, -5.5, 11, 11);
    ctx.strokeStyle = 'rgba(0,0,0,0.75)';
    ctx.lineWidth = 1.4;
    ctx.strokeRect(-5.5, -5.5, 11, 11);
    ctx.restore();
  }

  // 枪店（青色菱形）与产业（青绿圆点 + 名称，只在全图上标字）
  for (const s of SHOP_POINTS) {
    const w = cellToWorld(s.cx, s.cy);
    const [mx, my] = toMap(w.x, w.z);
    ctx.save();
    ctx.translate(mx, my);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#3df0ff';
    ctx.fillRect(-5, -5, 10, 10);
    ctx.strokeStyle = 'rgba(0,0,0,0.75)';
    ctx.lineWidth = 1.3;
    ctx.strokeRect(-5, -5, 10, 10);
    ctx.restore();
  }
  ctx.font = '10px sans-serif';
  for (const s of PROPERTIES) {
    const w = cellToWorld(s.cx, s.cy);
    const [mx, my] = toMap(w.x, w.z);
    const owned = !!G.assets?.[s.id]?.bought;
    ctx.fillStyle = owned ? '#6bffc4' : 'rgba(61,240,255,0.8)';
    ctx.beginPath();
    ctx.arc(mx, my, owned ? 5.5 : 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.7)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = owned ? 'rgba(140,255,210,0.85)' : 'rgba(180,240,255,0.62)';
    ctx.textAlign = 'left';
    ctx.fillText(owned ? `${s.name} · 已买` : s.name, mx + 8, my + 3);
    ctx.textAlign = 'center';
  }

  // 自定路点
  if (G.waypoint) {
    const [wx, wy] = toMap(G.waypoint.x, G.waypoint.z);
    ctx.save();
    ctx.translate(wx, wy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#ffd23d';
    ctx.fillRect(-6.5, -6.5, 13, 13);
    ctx.strokeStyle = 'rgba(0,0,0,0.85)';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(-6.5, -6.5, 13, 13);
    ctx.restore();
  }

  drawMapLegend(ctx, W, H);

  const p = G.player;
  if (!p) return;
  const [px, py] = toMap(p.x, p.z);

  // 玩家朝向三角
  ctx.save();
  ctx.translate(px, py);
  ctx.rotate(-p.angle);
  ctx.fillStyle = G.wanted > 0 ? (isPlayerSeen() ? '#ff2a55' : '#8b8f9a') : '#f2f5ff';
  ctx.beginPath();
  ctx.moveTo(0, -9);
  ctx.lineTo(6, 7);
  ctx.lineTo(0, 3.5);
  ctx.lineTo(-6, 7);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.75)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

/**
 * 全图右下角的四行图例：主线 / 副业 / 喷漆 / 警察。
 * 每行一个小色块 + 说明，画在地图右下角的半透明底板上。
 */
function drawMapLegend(ctx, W, H) {
  const rows = [
    { color: '#ffd23d', text: '主线' },
    { color: '#c45bff', text: '副业' },
    { color: '#3df0ff', text: '枪店 / 喷漆' },
    { color: '#6bffc4', text: '产业' },
    { color: '#4f9dff', text: '警察' },
  ];
  const padX = 12, rowH = 18, boxW = 118;
  const boxH = rows.length * rowH + padX * 2 - 4;
  const x0 = W - boxW - 14, y0 = H - boxH - 14;

  ctx.save();
  ctx.fillStyle = 'rgba(6,10,22,0.78)';
  ctx.strokeStyle = 'rgba(61,240,255,0.28)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x0, y0, boxW, boxH, 8);
  else ctx.rect(x0, y0, boxW, boxH);
  ctx.fill();
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 11px sans-serif';
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const cy = y0 + padX + i * rowH + 5;
    ctx.fillStyle = r.color;
    ctx.fillRect(x0 + padX, cy - 4, 8, 8);
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + padX, cy - 4, 8, 8);
    ctx.fillStyle = 'rgba(226,232,246,0.92)';
    ctx.fillText(r.text, x0 + padX + 16, cy);
  }
  ctx.restore();
}
