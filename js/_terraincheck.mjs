/* ============================================================
   _terraincheck.mjs — 地形一致性校验（真实 SRTM 栅格）
   抽样比较渲染三角面与 terrainHeightAt 查询；统计坡度与街道剖面。
   用法：node js/_terraincheck.mjs
   ============================================================ */

import assert from 'node:assert/strict';
import {
  buildMap, MAP_W, MAP_H, CELL, CELL_WATER, CELL_BRIDGE, CELL_LAND, WORLD_MIN_X, WORLD_MIN_Z,
} from './mapdata.js';
import { G, buildColliderIndex, groundHeight, isDrivableAt, terrainHeightAt, surfaceHeightAt, worldToCell } from './state.js';
import {
  TERRAIN_SUBDIV as N, terrainHeightAt as sampleTerrainHeight, surfaceHeightAt as sampleSurfaceHeight,
  isStoryBridgeSurface, riverEmbankmentsFor, riverShoreFor,
} from './world/terrain.js';
import { ASPHALT_LIFT } from './world/streets.js';
import { bridge } from './world/storybridge.js';
import { BANK_STEP, BANK_SUBDIV, WATER_SURFACE_LIFT } from './world/shoreline.js';

const map = buildMap();
G.map = map;
const shore = riverShoreFor(map);

/** 按渲染网格的三角面计算高度 */
function meshHeight(wx, wz, N) {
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
    const subdivisions = shore.fineCells.has(cy * MAP_W + cx) ? BANK_SUBDIV : N;
    for (let j = 0; j < samples; j++) {
      for (let i = 0; i < samples; i++) {
        const wx = (cx + (i + 0.5) / samples) * CELL + WORLD_MIN_X;
        const wz = (cy + (j + 0.5) / samples) * CELL + WORLD_MIN_Z;
        const err = Math.abs(meshHeight(wx, wz, subdivisions) - terrainHeightAt(wx, wz));
        maxErr = Math.max(maxErr, err);
        sumErr += err;
        n++;
      }
    }
  }
}
console.log(`地形细分 ${N} / 岸坡细分 ${BANK_SUBDIV}：抽样 ${n} 点，最大误差 ${maxErr.toFixed(4)}m，平均 ${(sumErr / n).toFixed(4)}m`);
const maxAllowedError = 0.002;
assert.ok(maxErr < maxAllowedError, `地形最大误差 ${maxErr.toFixed(4)}m 超出 ${maxAllowedError}m 上限`);
console.log(`✓ 地形最大误差低于 ${maxAllowedError}m（与渲染三角面一致）`);
for (let i = 0; i < map.height.length; i += sampleStride) {
  if (shore.heightTiles.has(i)) continue;
  const x = WORLD_MIN_X + (i % MAP_W + 0.5) * CELL;
  const z = WORLD_MIN_Z + (Math.floor(i / MAP_W) + 0.5) * CELL;
  assert.ok(Math.abs(terrainHeightAt(x, z) - map.height[i]) < 0.002, `SRTM sample is shifted at cell ${i}`);
}
assert.ok(!map.water.some(({ id }) => id === 'relation/11331927'), 'OSM running track must stay dry');
assert.ok(map.water.some(({ kind, polygons }) => kind === 'reservoir' && polygons.some((p) => p.levelMeters > 20)),
  'inland reservoirs must retain their measured elevation above the rivers');
assert.ok(['长江', '嘉陵江'].every((name) => map.riverLabels.some((label) => label.name === name)), 'both main river labels are retained');
console.log('✓ SRTM 格中心对齐，内陆水体使用独立高程，两江标签保留');

// The Liziba river polygon passes through raster cells also marked as bridge approaches.
let submergedSamples = 0;
let shallowest = -Infinity;
for (let x = -4460; x < -3570; x += 5) {
  for (let z = 490; z < 920; z += 5) {
    const distance = shore.distance(x, z);
    if (distance < BANK_STEP * Math.SQRT2 || distance > 23 || !shore.containsWater(x, z)) continue;
    submergedSamples++;
    shallowest = Math.max(shallowest, terrainHeightAt(x, z));
  }
}
assert.ok(submergedSamples > 100 && shallowest < WATER_SURFACE_LIFT, `李子坝江床露出水面：${shallowest.toFixed(3)} m`);
console.log(`✓ 李子坝岸线内 ${submergedSamples} 个江床采样均在水下`);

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

// Survey an actual waterfront viaduct through its abutment and over the river.
{
  const id = 'way/177942749';
  const road = map.roads.find((candidate) => candidate.id === id);
  const bank = riverEmbankmentsFor(map);
  const pieces = bank.byRoad.get(id);
  assert.ok(road?.viaduct && road.bridge && pieces?.length > 20, '嘉陵江滨江路缺少高架线形');
  let wet = 0, layered = 0, maxGrade = 0;
  for (const { a, b, length, raised } of pieces) {
    const x = (a.p[0] + b.p[0]) / 2, z = (a.p[1] + b.p[1]) / 2;
    const { cx, cy } = worldToCell(x, z);
    maxGrade = Math.max(maxGrade, Math.abs(b.y - a.y) / length);
    if (!raised) continue;
    const deck = sampleSurfaceHeight(map, x, z, undefined, id);
    assert.ok(Math.abs(deck - (a.y + b.y) * 0.5 - ASPHALT_LIFT) < 0.002, `${id} 车道离开高架桥面`);
    assert.ok(isDrivableAt(x, z), `${id} 未连接到可行驶面`);
    const ground = sampleTerrainHeight(map, x, z);
    assert.ok(deck >= ground - 0.001, `${id} 路面穿入岸坡`);
    if (shore.waterAt(x, z, cx, cy) === true) {
      assert.ok(deck > 3.6, `${id} 跨水面缺少净空`);
      wet++;
    } else if (deck - ground > 2.5) {
      assert.ok(Math.abs(sampleSurfaceHeight(map, x, z, ground) - ground) <= ASPHALT_LIFT + 1e-6,
        `${id} 桥下采样跳到桥面`);
      layered++;
    }
  }
  assert.ok(wet > 0 && layered > 0 && maxGrade <= 0.15001, '李子坝高架纵坡或上下层覆盖异常');
  const approach = bank.byRoad.get('way/482912402');
  assert.ok(approach?.at(-1).raised && Math.abs(approach.at(-1).b.y - pieces[0].a.y) < 0.002,
    '沿江匝道与高架路交汇处高度连续');
  let clearance = Infinity;
  for (const way of ['way/177942748', id]) {
    for (const { a, b, halfWidth } of bank.byRoad.get(way)) {
      for (const t of [0.25, 0.5, 0.75]) {
        for (const side of [-0.85, 0.85]) {
          const x = a.p[0] + (b.p[0] - a.p[0]) * t + (a.nx + (b.nx - a.nx) * t) * halfWidth * side;
          const z = a.p[1] + (b.p[1] - a.p[1]) * t + (a.nz + (b.nz - a.nz) * t) * halfWidth * side;
          const { cx, cy } = worldToCell(x, z);
          const deck = bank.heightAt(x, z, cx, cy, way);
          assert.ok(deck !== undefined, `${way} 车道外缘未落在高架桥面`);
          clearance = Math.min(clearance, deck + ASPHALT_LIFT - sampleTerrainHeight(map, x, z));
        }
      }
    }
  }
  assert.ok(clearance > 0, `车道外缘有岸坡穿入：${clearance.toFixed(3)} m`);
  console.log(`✓ 李子坝双幅车道边缘净空 ${clearance.toFixed(3)} m`);
  console.log(`✓ 李子坝高架纵坡 ${(maxGrade * 100).toFixed(1)}%，${wet} 个跨水段和 ${layered} 个桥下断面`);
}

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

// 地形立体表达（挡墙 / 台地 / 梯坎 / 岩层分色 / 岸壁 / 建成区铺装）。
// 独立的 _terraincraftcheck.mjs 也可以单独跑。
{
  const { runTerrainCraftChecks } = await import('./_terraincraftcheck.mjs');
  await runTerrainCraftChecks();
}
