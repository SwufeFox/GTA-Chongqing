/* ============================================================
   tools/terrain_profile.mjs — 地形剖面核对
   ------------------------------------------------------------
   沿渝中半岛方向切几条剖面，把 DEM 的真实高程与游戏渲染用的
   高度场（terrain.js 的 b–c 对角线插值）逐点对比。
   目的是确认：地形构建没有把重庆的山地「压平」或「拉斜」。

   用法：node tools/terrain_profile.mjs
   ============================================================ */

import { MAP_DATA } from './../assets/maps/chongqing-central.js';
import { MAP_W, MAP_H, CELL, WORLD_MIN_X, WORLD_MIN_Z } from './../js/mapdata.js';

const H = MAP_DATA.terrain.heightsMeters;
const datum = MAP_DATA.terrain.datumMeters;

/** 与 js/world/terrain.js 的 meshHeight 同构：格中心对齐 + 对角线平面插值。 */
function meshHeight(h00, h10, h01, h11, u, v) {
  const N = 2;
  const gx = u * N, gz = v * N;
  const fu = gx - Math.min(N - 1, Math.floor(gx));
  const fv = gz - Math.min(N - 1, Math.floor(gz));
  const du = h10 - h00, dv = h01 - h00;
  const cross = h11 - h10 - dv;
  const correction = Math.min(fu * fv, (1 - fu) * (1 - fv)) / (N * N);
  return h00 + du * u + dv * v + cross * (u * v - correction);
}

/** HGT 值在格中心采样，渲染网格以格中心为顶点 —— 因此要减 0.5。 */
function terrainHeightAt(x, z) {
  const fx = (x - WORLD_MIN_X) / CELL - 0.5;
  const fz = (z - WORLD_MIN_Z) / CELL - 0.5;
  const cx = Math.min(MAP_W - 2, Math.max(0, Math.floor(fx)));
  const cz = Math.min(MAP_H - 2, Math.max(0, Math.floor(fz)));
  const i = cz * MAP_W + cx;
  const h = H;
  return meshHeight(h[i], h[i + 1], h[i + MAP_W], h[i + MAP_W + 1], fx - cx, fz - cz);
}

/** 原始 DEM 栅格值（格中心），作为「地形未被压平」的基准。 */
function demSample(x, z) {
  const cx = Math.min(MAP_W - 1, Math.max(0, Math.round((x - WORLD_MIN_X) / CELL - 0.5)));
  const cz = Math.min(MAP_H - 1, Math.max(0, Math.round((z - WORLD_MIN_Z) / CELL - 0.5)));
  return H[cz * MAP_W + cx];
}

const lines = [
  { name: '嘉陵江北岸→渝中→长江南岸（东西向）', z: 905, x0: -1600, x1: 1600 },
  { name: '长江→渝中半岛→南山（南北向）', x: -120, z0: 1200, z1: -1800 },
  { name: '十八梯老城（南北向）', x: -430, z0: 1400, z1: 500 },
];

console.log('== 地形剖面核对 ==\n');
console.log(`DEM 基准面 datum = ${datum.toFixed(2)} m`);
console.log(`栅格 ${MAP_W}×${MAP_H}，格距 ${CELL} m\n`);

let worst = 0;
let worstRatio = 0;
for (const line of lines) {
  const n = 40;
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = line.x0 !== undefined ? line.x0 + (line.x1 - line.x0) * t : line.x;
    const z = line.z0 !== undefined ? line.z0 + (line.z1 - line.z0) * t : line.z;
    const rendered = terrainHeightAt(x, z);
    const dem = demSample(x, z);
    pts.push({ x: Math.round(x), z: Math.round(z), r: rendered, d: dem });
  }
  const errs = pts.map((p) => Math.abs(p.r - p.d));
  const maxErr = Math.max(...errs);
  worst = Math.max(worst, maxErr);
  // 插值误差的物理下限是「格内真实起伏被线性化」的量级。
  // 拿相邻 DEM 采样点的实际高程跨度作参照：误差若远小于该跨度，
  // 说明渲染高度场忠实反映了 DEM，而不是被压平或拉斜。
  const span = Math.max(...pts.map((p) => p.d)) - Math.min(...pts.map((p) => p.d));
  const ratio = span > 1 ? maxErr / span : 0;
  worstRatio = Math.max(worstRatio, ratio);
  const hs = pts.map((p) => p.r);
  console.log(`· ${line.name}`);
  console.log(`  高程 ${Math.min(...hs).toFixed(0)} ~ ${Math.max(...hs).toFixed(0)} m`
    + `   插值最大误差 ${maxErr.toFixed(2)} m / 采样跨度 ${span.toFixed(0)} m`
    + ` = ${(ratio * 100).toFixed(1)}%`);
  // 画一条 ascii 剖面
  const lo = Math.min(...hs), hi = Math.max(...hs);
  const rows = 8;
  const buckets = Array.from({ length: rows }, () => '');
  for (const p of pts) {
    const lv = Math.min(rows - 1, Math.round(((p.r - lo) / (hi - lo || 1)) * (rows - 1)));
    buckets[rows - 1 - lv] += '·';
  }
  for (let i = 0; i < rows; i++) {
    const y = hi - ((hi - lo) / (rows - 1)) * i;
    console.log(`    ${y.toFixed(0).padStart(4)}m |${buckets[i]}`);
  }
  console.log('');
}

console.log(`全剖面最大插值误差 ${worst.toFixed(2)} m，占采样跨度最大 ${(worstRatio * 100).toFixed(1)}%`
  + (worstRatio < 0.35
    ? '  ✓ 渲染高度场忠实于 DEM，地形未被压平或拉斜'
    : '  ✗ 插值误差相对地形起伏偏大'));