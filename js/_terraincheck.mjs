/* ============================================================
   _terraincheck.mjs — 地形一致性校验（真实 SRTM 栅格）
   抽样比较渲染三角面与 terrainHeightAt 查询；统计坡度与街道剖面。
   用法：node js/_terraincheck.mjs
   ============================================================ */

import assert from 'node:assert/strict';
import {
  buildMap, MAP_W, MAP_H, CELL, CELL_WATER, CELL_BRIDGE, CELL_LAND, WORLD_MIN_X, WORLD_MIN_Z,
} from './mapdata.js';
import { G, buildColliderIndex, groundHeight, terrainHeightAt, surfaceHeightAt } from './state.js';
import {
  TERRAIN_SUBDIV as N, terrainHeightAt as sampleTerrainHeight, surfaceHeightAt as sampleSurfaceHeight,
  isStoryBridgeSurface,
} from './world/terrain.js';
import { ASPHALT_LIFT } from './world/streets.js';
import { bridge } from './world/storybridge.js';

const map = buildMap();
G.map = map;

/** 按渲染网格的三角面计算高度 */
function meshHeight(wx, wz) {
  const fx = (wx - WORLD_MIN_X) / CELL;
  const fz = (wz - WORLD_MIN_Z) / CELL;
  const gx = fx * N, gz = fz * N;
  const i = Math.floor(gx), j = Math.floor(gz);
  const tx = gx - i, tz = gz - j;
  const x0 = (i / N) * CELL + WORLD_MIN_X, x1 = ((i + 1) / N) * CELL + WORLD_MIN_X;
  const z0 = (j / N) * CELL + WORLD_MIN_Z, z1 = ((j + 1) / N) * CELL + WORLD_MIN_Z;
  const y00 = terrainHeightAt(x0, z0), y10 = terrainHeightAt(x1, z0);
  const y01 = terrainHeightAt(x0, z1), y11 = terrainHeightAt(x1, z1);
  if (tx + tz <= 1) return y00 * (1 - tx - tz) + y10 * tx + y01 * tz;
  return y10 * (1 - tz) + y01 * (1 - tx) + y11 * (tx + tz - 1);
}

let maxErr = 0, sumErr = 0, n = 0;
const samples = 4 * N;
// Sample the entire map at fixed intervals, including road, water, and bridge cells.
const sampleStride = Math.max(1, Math.floor((MAP_W * MAP_H) / 4000));
let sampleCursor = 0;
for (let cy = 0; cy < MAP_H; cy++) {
  for (let cx = 0; cx < MAP_W; cx++) {
    if ((sampleCursor++ % sampleStride) !== 0) continue;
    for (let j = 0; j < samples; j++) {
      for (let i = 0; i < samples; i++) {
        const wx = (cx + (i + 0.5) / samples) * CELL + WORLD_MIN_X;
        const wz = (cy + (j + 0.5) / samples) * CELL + WORLD_MIN_Z;
        const err = Math.abs(meshHeight(wx, wz) - terrainHeightAt(wx, wz));
        maxErr = Math.max(maxErr, err);
        sumErr += err;
        n++;
      }
    }
  }
}
console.log(`细分 N=${N}：抽样 ${n} 点，最大误差 ${maxErr.toFixed(4)}m，平均 ${(sumErr / n).toFixed(4)}m`);
const maxAllowedError = 0.002;
assert.ok(maxErr < maxAllowedError, `地形最大误差 ${maxErr.toFixed(4)}m 超出 ${maxAllowedError}m 上限`);
console.log(`✓ 地形最大误差低于 ${maxAllowedError}m（与渲染三角面一致）`);
for (let i = 0; i < map.height.length; i += sampleStride) {
  const x = WORLD_MIN_X + (i % MAP_W + 0.5) * CELL;
  const z = WORLD_MIN_Z + (Math.floor(i / MAP_W) + 0.5) * CELL;
  assert.ok(Math.abs(terrainHeightAt(x, z) - map.height[i]) < 0.002, `SRTM sample is shifted at cell ${i}`);
}
assert.ok(!map.water.some(({ id }) => id === 'relation/11331927'), 'OSM running track must stay dry');
assert.ok(map.water.some(({ kind, polygons }) => kind === 'reservoir' && polygons.some((p) => p.levelMeters > 20)),
  'inland reservoirs must retain their measured elevation above the rivers');
assert.ok(['长江', '嘉陵江'].every((name) => map.riverLabels.some((label) => label.name === name)), 'both main river labels are retained');
console.log('✓ SRTM 格中心对齐，内陆水体使用独立高程，两江标签保留');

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
  const wx = (roadCell.cx + 0.5) * CELL + WORLD_MIN_X;
  const wz = (roadCell.cy + 0.5) * CELL + WORLD_MIN_Z;
  const surf = surfaceHeightAt(wx, wz);
  const terr = terrainHeightAt(wx, wz);
  const d = surf - terr;
  console.log(`街道剖面：道路格中心 surface-terrain = ${d.toFixed(4)}m（期望 ${ASPHALT_LIFT}）`);
  assert.ok(Math.abs(d - ASPHALT_LIFT) < 1e-6, `路面抬升 ${d.toFixed(4)}m != ${ASPHALT_LIFT}m`);

  let grassCell = null;
  for (let cy = 0; cy < MAP_H && !grassCell; cy++) {
    for (let cx = 0; cx < MAP_W; cx++) {
      const i = cy * MAP_W + cx;
      if (map.cells[i] === CELL_LAND && map.road[i] === 0) { grassCell = { cx, cy }; break; }
    }
  }
  assert.ok(grassCell, '找不到非道路陆地格');
  const gx = (grassCell.cx + 0.5) * CELL + WORLD_MIN_X;
  const gz = (grassCell.cy + 0.5) * CELL + WORLD_MIN_Z;
  assert.ok(Math.abs(surfaceHeightAt(gx, gz) - terrainHeightAt(gx, gz)) < 1e-6, '非道路格不应有街道抬升');
  console.log('✓ 非道路格无抬升');
}

// 桥面跨水边时共用边缘高度，同时保留沿桥方向的坡度。
{
  const bridgeMap = {
    cells: new Uint8Array(MAP_W * 4),
    height: new Float32Array(MAP_W * 4),
    road: new Uint8Array(MAP_W * 4),
  };
  const index = 2 * MAP_W + 10;
  bridgeMap.cells.set([CELL_LAND, CELL_BRIDGE, CELL_BRIDGE, CELL_LAND], index - 1);
  bridgeMap.height.set([24, 27, 39, 45], index - 1);
  const x = (10 + 0.25) * CELL + WORLD_MIN_X;
  const z = 3 * CELL + WORLD_MIN_Z;
  const height = sampleTerrainHeight(bridgeMap, x, z - CELL / 4);
  assert.ok(Math.abs(height - 30) < 1e-6, '桥面保留纵坡');
  assert.ok(Math.abs(sampleTerrainHeight(bridgeMap, x, z) - height) < 1e-6, '桥面水边高度一致');
  assert.ok(Math.abs(sampleSurfaceHeight(bridgeMap, x, z - CELL / 4) - height - ASPHALT_LIFT) < 1e-6);
  assert.equal(G.map, map, '地形采样未修改游戏地图');
  console.log('✓ 桥面纵坡、水边和道路抬升一致');
}

// The recognized OSM carriageways remain drivable where the coarse river mask says water.
for (const id of bridge.osmWayIds) {
  const road = map.roads.find((candidate) => candidate.id === id);
  assert.ok(road?.bridge, `导入快照缺少桥梁 ${id}`);
  let overRiver = false;
  for (let k = 1; k < road.centerline.length; k++) {
    const a = road.centerline[k - 1], b = road.centerline[k];
    const steps = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]));
    let previous;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, x = a[0] + (b[0] - a[0]) * t, z = a[1] + (b[1] - a[1]) * t;
      const floor = sampleTerrainHeight(map, x, z), deck = sampleSurfaceHeight(map, x, z);
      assert.ok(isStoryBridgeSurface(map, x, z), `${id} 车道丢失桥面`);
      if (previous !== undefined) assert.ok(Math.abs(deck - previous) < 0.16, `${id} 车道桥面高差突变`);
      const cx = Math.floor((x - WORLD_MIN_X) / CELL), cz = Math.floor((z - WORLD_MIN_Z) / CELL);
      if (map.cells[cz * MAP_W + cx] === CELL_WATER) {
        overRiver = true;
        assert.ok(deck - floor > 2, `${id} 车道桥面埋进河床`);
      }
      previous = deck;
    }
  }
  assert.ok(overRiver, `${id} 未覆盖水域格，无法校验桥面`);
}
console.log('✓ 重庆长江大桥的双向行驶面连续跨过水域格');

// 索引之间的查询结果不共享，同一索引仍复用结果数组。
{
  const first = { x: 0, z: 0, hw: 2, hd: 2 };
  const second = { x: 0, z: 0, hw: 3, hd: 3 };
  const a = buildColliderIndex([first]);
  const b = buildColliderIndex([second]);
  const resultA = a.query(0, 0, 3);
  const resultB = b.query(0, 0, 3);
  assert.notEqual(resultA, resultB);
  assert.deepEqual(resultA, [first]);
  assert.deepEqual(resultB, [second]);
  assert.equal(a.query(500, 500, 3), resultA);
  assert.deepEqual(resultA, []);
  assert.deepEqual(resultB, [second]);
  console.log('✓ 碰撞索引各自复用查询结果');
}
