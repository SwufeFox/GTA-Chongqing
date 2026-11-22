/* ============================================================
   _terraincheck.mjs — 地形一致性校验
   比较细分地面的三角形表面与引擎的 terrainHeightAt 查询。
   统计误差并限制最大偏差。
   用法：node js/_terraincheck.mjs
   ============================================================ */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildMap, MAP_W, MAP_H, CELL, CELL_LAND } from './mapdata.js';
import { G, groundHeight, terrainHeightAt, surfaceHeightAt } from './state.js';
import { ASPHALT_LIFT } from './world/streets.js';

const map = buildMap();
G.map = map;
const halfW = (MAP_W * CELL) / 2;
const halfH = (MAP_H * CELL) / 2;

const citySource = readFileSync(new URL('./city.js', import.meta.url), 'utf8');
const subdiv = /^\s*const TERRAIN_SUBDIV\s*=\s*([1-9]\d*)\s*;/m.exec(citySource);
assert.ok(subdiv, '未在 city.js 中找到 TERRAIN_SUBDIV');
const N = Number(subdiv[1]);

/** 按 city.js 的三角面计算网格高度 */
function meshHeight(wx, wz) {
  const fx = (wx + halfW) / CELL;
  const fz = (wz + halfH) / CELL;
  const gx = fx * N, gz = fz * N;
  const i = Math.floor(gx), j = Math.floor(gz);
  const tx = gx - i, tz = gz - j;
  const x0 = (i / N) * CELL - halfW, x1 = ((i + 1) / N) * CELL - halfW;
  const z0 = (j / N) * CELL - halfH, z1 = ((j + 1) / N) * CELL - halfH;
  const y00 = terrainHeightAt(x0, z0), y10 = terrainHeightAt(x1, z0);
  const y01 = terrainHeightAt(x0, z1), y11 = terrainHeightAt(x1, z1);
  // 两个三角形共用 b–c 边（tx + tz = 1）。
  if (tx + tz <= 1) return y00 * (1 - tx - tz) + y10 * tx + y01 * tz;
  return y10 * (1 - tz) + y01 * (1 - tx) + y11 * (tx + tz - 1);
}

let maxErr = 0, sumErr = 0, n = 0, terrainCells = 0;
const samples = 4 * N;
for (let cy = 0; cy < MAP_H; cy++) {
  for (let cx = 0; cx < MAP_W; cx++) {
    const cell = cy * MAP_W + cx;
    // 道路和桥面使用独立网格；只检查 TERRAIN_SUBDIV 生成的陆地。
    if (map.cells[cell] !== CELL_LAND || map.road[cell] === 1) continue;
    terrainCells++;
    for (let j = 0; j < samples; j++) {
      for (let i = 0; i < samples; i++) {
        const wx = (cx + (i + 0.5) / samples) * CELL - halfW;
        const wz = (cy + (j + 0.5) / samples) * CELL - halfH;
        const err = Math.abs(meshHeight(wx, wz) - terrainHeightAt(wx, wz));
        sumErr += err;
        n++;
      }
    }
    // 双线性高度与三角面的最大偏差出现在子格中心。
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const wx = (cx + (i + 0.5) / N) * CELL - halfW;
        const wz = (cy + (j + 0.5) / N) * CELL - halfH;
        maxErr = Math.max(maxErr, Math.abs(meshHeight(wx, wz) - terrainHeightAt(wx, wz)));
      }
    }
  }
}
console.log(`细分 N=${N}：最大误差 ${maxErr.toFixed(4)}m，平均 ${(sumErr / n).toFixed(4)}m`);
const maxAllowedError = 0.002; // terrainHeightAt 现在与 groundPatch 逐三角形一致
assert.ok(maxErr < maxAllowedError, `地形最大误差 ${maxErr.toFixed(4)}m 超出 ${maxAllowedError}m 上限`);
console.log(`✓ 地形最大误差低于 ${maxAllowedError}m（与渲染三角面一致）`);

console.log(`估算三角形：${(terrainCells * N * N * 2).toLocaleString()}（地形 ${terrainCells} 格）`);

// 坡度分布
let walk = 0, steep = 0;
for (let cy = 0; cy < MAP_H; cy++) {
  for (let cx = 0; cx < MAP_W; cx++) {
    if (map.cells[cy * MAP_W + cx] !== 1) continue;
    const h = groundHeight(cx, cy);
    let mx = 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      mx = Math.max(mx, Math.abs(groundHeight(cx + dx, cy + dy) - h));
    }
    if (mx <= 9) walk++; else steep++;
  }
}
const tot = walk + steep;
console.log(`坡度：可走 ${walk} 格 / 过陡 ${steep} 格（${(steep / tot * 100).toFixed(1)}% 过陡）`);

// ---- 街道剖面：路面必须比裸地形高 ASPHALT_LIFT ----
{
  let roadCell = null;
  for (let cy = 0; cy < MAP_H && !roadCell; cy++) {
    for (let cx = 0; cx < MAP_W; cx++) {
      const i = cy * MAP_W + cx;
      if (map.road[i] === 1 && map.cells[i] === CELL_LAND) { roadCell = { cx, cy }; break; }
    }
  }
  assert.ok(roadCell, '找不到道路格用于 surfaceHeightAt 校验');
  // 取格中心（必然落在沥青带内）
  const wx = (roadCell.cx + 0.5) * CELL - halfW;
  const wz = (roadCell.cy + 0.5) * CELL - halfH;
  const surf = surfaceHeightAt(wx, wz);
  const terr = terrainHeightAt(wx, wz);
  const d = surf - terr;
  console.log(`街道剖面：道路格中心 surface-terrain = ${d.toFixed(4)}m（期望 ${ASPHALT_LIFT}）`);
  assert.ok(Math.abs(d - ASPHALT_LIFT) < 1e-6, `路面抬升 ${d.toFixed(4)}m != ${ASPHALT_LIFT}m`);

  // 非道路格：不该有任何抬升
  let grassCell = null;
  for (let cy = 0; cy < MAP_H && !grassCell; cy++) {
    for (let cx = 0; cx < MAP_W; cx++) {
      const i = cy * MAP_W + cx;
      if (map.cells[i] === CELL_LAND && map.road[i] === 0) { grassCell = { cx, cy }; break; }
    }
  }
  assert.ok(grassCell, '找不到非道路陆地格');
  const gx = (grassCell.cx + 0.5) * CELL - halfW;
  const gz = (grassCell.cy + 0.5) * CELL - halfH;
  assert.ok(Math.abs(surfaceHeightAt(gx, gz) - terrainHeightAt(gx, gz)) < 1e-6, '非道路格不应有街道抬升');
  console.log('✓ 非道路格无抬升');
}
