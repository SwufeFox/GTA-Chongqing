/* ============================================================
   _terraincraftcheck.mjs — 地形立体表达自检
   ------------------------------------------------------------
   校验 world/terrain-craft.js 生成的挡墙 / 台地 / 梯坎 / 岩层分色 /
   岸壁是否与真实高程一致，并守住三角形预算与确定性。

   用法：node js/_terraincraftcheck.mjs
   退出码 0 = 全部通过。
   ============================================================ */

import assert from 'node:assert/strict';
import { buildMap, CELL, MAP_W, MAP_H, WORLD_MIN_X, WORLD_MIN_Z } from './mapdata.js';
import { terrainHeightAt, riverShoreFor } from './world/terrain.js';
import {
  createTerrainCraft, buildRoadCorridor, surfaceShade, TRI_BUDGET,
  WALL_MIN_DROP, CRAFT_STEP, STAIR_RISER, TERRACE_MARGIN,
} from './world/terrain-craft.js';

const CHUNK_CELLS = 30;

/** 一块的格范围。 */
function chunkCells(cx, cy) {
  const cx0 = cx * CHUNK_CELLS, cy0 = cy * CHUNK_CELLS;
  return {
    cx0, cy0,
    cx1: Math.min(MAP_W - 1, cx0 + CHUNK_CELLS - 1),
    cy1: Math.min(MAP_H - 1, cy0 + CHUNK_CELLS - 1),
  };
}

/** 建筑轮廓（用于台地）。 */
function buildingRecords(map, limit) {
  const records = [];
  for (const building of map.buildings) {
    const polygons = building.polygons || [{ outer: building.outline, holes: building.holes || [] }];
    for (const polygon of polygons) {
      const ring = (polygon.outer || []).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (ring.length < 3) continue;
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const [x, z] of ring) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        z0 = Math.min(z0, z); z1 = Math.max(z1, z);
      }
      records.push({ ring, x: (x0 + x1) / 2, z: (z0 + z1) / 2, id: building.id });
      if (records.length >= limit) return records;
    }
  }
  return records;
}

export async function runTerrainCraftChecks() {
  const map = buildMap();
  const shore = riverShoreFor(map);

  // 道路走廊索引单独建，避免把耗时算进 craft 的初始化。
  let t0 = performance.now();
  const corridor = buildRoadCorridor(map);
  const corridorMs = performance.now() - t0;

  t0 = performance.now();
  const craft = createTerrainCraft(map, { shore, corridor });
  const initMs = performance.now() - t0;
  // 上限留出余量：这台机器上并发跑多个自检时实测 200~390 ms，
  // 阈值卡在 300 ms 会因负载波动假失败。真正的回归是秒级（原实现 4622 ms）。
  assert.ok(initMs < 800, `createTerrainCraft 用了 ${initMs.toFixed(0)}ms（上限 800ms）`);

  // 采样区：老城（十八梯/解放碑）与其周边，再加一片南岸坡地。
  const chunkList = [];
  for (const [cx, cy] of [[13, 23], [14, 23], [12, 23], [13, 24], [14, 22], [20, 30], [21, 30]]) {
    chunkList.push(chunkCells(cx, cy));
  }
  const records = buildingRecords(map, 400);

  let wallSegments = 0, wallLength = 0, wallHeightSum = 0;
  let stairCount = 0, stairSteps = 0;
  let terraceCount = 0, terraceArea = 0;
  let bankCount = 0;
  let maxTriangles = 0;
  let maxChunkMs = 0;

  // 先热身一块，避免把 JIT 预热算进单块耗时。
  craft.chunkCraft(chunkList[0].cx0, chunkList[0].cy0, chunkList[0].cx1, chunkList[0].cy1, []);
  for (const { cx0, cy0, cx1, cy1 } of chunkList) {
    const t = performance.now();
    const out = craft.chunkCraft(cx0, cy0, cx1, cy1, records.filter((r) =>
      r.x >= WORLD_MIN_X + cx0 * CELL && r.x < WORLD_MIN_X + (cx1 + 1) * CELL
      && r.z >= WORLD_MIN_Z + cy0 * CELL && r.z < WORLD_MIN_Z + (cy1 + 1) * CELL));
    const ms = performance.now() - t;
    maxChunkMs = Math.max(maxChunkMs, ms);
    assert.ok(out.triangles <= TRI_BUDGET,
      `一块新增 ${out.triangles} 三角面，超过 ${TRI_BUDGET} 上限`);

    // ---- 挡墙 ----
    for (const wall of out.walls) {
      for (const run of wall.runs) {
        for (const p of run) {
          const drop = p.top - p.base;
          // 墙只出现在高差超过阈值的地方。
          assert.ok(drop > WALL_MIN_DROP,
            `挡墙高差 ${drop.toFixed(3)}m 未超过 ${WALL_MIN_DROP}m 阈值`);
          // 墙高必须等于实测高差：重新在地形上量一次。
          const measuredTop = terrainHeightAt(map, p.topPoint[0], p.topPoint[1]);
          const measuredBase = terrainHeightAt(map, p.basePoint[0], p.basePoint[1]);
          assert.ok(Math.abs(drop - (measuredTop - measuredBase)) < 0.15,
            `挡墙高 ${drop.toFixed(3)}m 与实测 ${(measuredTop - measuredBase).toFixed(3)}m 不符`);
          assert.ok(Math.abs(p.top - measuredTop) < 0.15 && Math.abs(p.base - measuredBase) < 0.15,
            '挡墙顶/底高程与地形采样不一致');
          // 墙不能压在行车面上。
          assert.ok(corridor.clearance(p.x, p.z) > 0, '挡墙侵入行车面');
          // 墙必须落在自己这一块的范围内。
          assert.ok(p.x >= WORLD_MIN_X + cx0 * CELL - CRAFT_STEP && p.x <= WORLD_MIN_X + (cx1 + 1) * CELL + CRAFT_STEP
            && p.z >= WORLD_MIN_Z + cy0 * CELL - CRAFT_STEP && p.z <= WORLD_MIN_Z + (cy1 + 1) * CELL + CRAFT_STEP,
            `挡墙坐标 (${p.x.toFixed(1)}, ${p.z.toFixed(1)}) 跑出了所属块的范围`);
          wallSegments++;
          wallHeightSum += drop;
        }
      }
      wallLength += wall.length;
    }

    // ---- 梯坎 ----
    for (const flight of out.stairs) {
      const rise = Math.abs(flight.rise);
      assert.ok(rise > 1.0, `梯坎高差 ${rise.toFixed(2)}m 过小`);
      const first = flight.steps[0].top, last = flight.steps[flight.steps.length - 1].top;
      const groundA = terrainHeightAt(map, flight.startPoint[0], flight.startPoint[1]);
      const groundB = terrainHeightAt(map, flight.endPoint[0], flight.endPoint[1]);
      // 踏步总高必须等于两端的地面高差。
      assert.ok(Math.abs((last - first) - (groundB - groundA)) < 0.3,
        `梯坎总高 ${(last - first).toFixed(3)}m 与两端地面差 ${(groundB - groundA).toFixed(3)}m 不符`);
      // 踏步数必须是高差 / 0.17。
      const expected = rise / STAIR_RISER;
      assert.ok(Math.abs(flight.steps.length - expected) <= 1,
        `梯坎 ${flight.steps.length} 步，高差 ${rise.toFixed(2)}m 应为 ${expected.toFixed(1)} 步`);
      for (const step of flight.steps) {
        assert.ok(Number.isFinite(step.top), '梯坎踏步高度非法');
      }
      stairCount++;
      stairSteps += flight.steps.length;
    }

    // ---- 台地 ----
    for (const terrace of out.terraces) {
      const ground = terrainHeightAt(map, terrace.center[0], terrace.center[1]);
      assert.ok(Math.abs(terrace.platform - ground) < 0.3,
        `台地平台面与建筑底面高差 ${Math.abs(terrace.platform - ground).toFixed(3)}m 超过 0.3m`);
      assert.ok(terrace.quads.length >= 2, '台地缺少裙边');
      for (const q of terrace.quads) {
        for (const [x, y, z] of q.p) {
          assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), '台地顶点坐标非法');
        }
      }
      terraceCount++;
      terraceArea += terrace.area;
    }

    bankCount += out.banks.length;
    maxTriangles = Math.max(maxTriangles, out.triangles);
  }

  assert.ok(wallSegments > 0, '采样区内没有生成任何挡墙');
  assert.ok(stairCount > 0, '采样区内没有生成任何梯坎');
  assert.ok(terraceCount > 0, '采样区内没有生成任何台地');
  assert.ok(bankCount > 0, '采样区内没有生成任何岸壁');

  // ---- 建成区判定：路网 + 建筑外扩，老城要判成城市而不是草地 ----
  const masks = craft.masks;
  let builtCells = 0;
  for (let i = 0; i < masks.developed.length; i++) builtCells += masks.developed[i];
  const builtRatio = builtCells / masks.developed.length;
  assert.ok(builtRatio > 0.15 && builtRatio < 0.45,
    `建成区占比 ${(builtRatio * 100).toFixed(1)}% 不合理（应在 15%~45% 之间）`);
  // 老城（十八梯 / 解放碑一带）必须是建成区。
  let oldTown = 0, oldTownCells = 0;
  for (let cz = 0; cz < MAP_H; cz++) {
    const z = WORLD_MIN_Z + (cz + 0.5) * CELL;
    if (z < 100 || z > 1200) continue;
    for (let cx = 0; cx < MAP_W; cx++) {
      const x = WORLD_MIN_X + (cx + 0.5) * CELL;
      if (x < -1000 || x > 400) continue;
      oldTownCells++;
      if (masks.developed[cz * MAP_W + cx]) oldTown++;
    }
  }
  const oldTownRatio = oldTown / Math.max(1, oldTownCells);
  assert.ok(oldTownRatio > 0.45,
    `老城只有 ${(oldTownRatio * 100).toFixed(1)}% 被判成建成区，地面还是草地`);
  // 郊野不能被判成城市。
  let wildBuilt = 0, wildCells = 0;
  for (let cz = 0; cz < MAP_H; cz += 3) {
    for (let cx = 0; cx < MAP_W; cx += 3) {
      const index = cz * MAP_W + cx;
      if (masks.buildings[index]) continue;
      wildCells++;
      if (masks.developed[index]) wildBuilt++;
    }
  }
  assert.ok(wildBuilt / Math.max(1, wildCells) < 0.4,
    `没有建筑的自然地块有 ${(wildBuilt / Math.max(1, wildCells) * 100).toFixed(1)}% 被判成建成区`);

  // ---- 铺装色分级：紧邻车行道的人行道比街区内部的水泥地亮 ----
  let sidewalkLuma = 0, sidewalkCount = 0, concreteLuma = 0, concreteCount = 0;
  for (let i = 0; i < 4000; i++) {
    const cx = (i * 37) % MAP_W, cz = (i * 91) % MAP_H;
    const index = cz * MAP_W + cx;
    if (!masks.developed[index]) continue;
    const x = WORLD_MIN_X + (cx + 0.5) * CELL, z = WORLD_MIN_Z + (cz + 0.5) * CELL;
    const shade = surfaceShade(map, x, z, 0, 1, terrainHeightAt(map, x, z), shore, masks);
    const luma = shade.color[0] * 0.3 + shade.color[1] * 0.6 + shade.color[2] * 0.1;
    if (masks.sidewalk[index]) { sidewalkLuma += luma; sidewalkCount++; }
    else { concreteLuma += luma; concreteCount++; }
  }
  assert.ok(sidewalkCount > 0 && concreteCount > 0, '缺少人行道 / 水泥地样本');
  const walkLuma = sidewalkLuma / sidewalkCount, courtLuma = concreteLuma / concreteCount;
  assert.ok(walkLuma > courtLuma, `人行道铺装 (${walkLuma.toFixed(3)}) 没有比街区水泥地 (${courtLuma.toFixed(3)}) 亮`);

  // ---- 岩层分色：坡度大于 30% 的面必须带岩石色 ----
  let steepFaces = 0, rockFaces = 0;
  for (let i = 0; i < 4000; i++) {
    const x = WORLD_MIN_X + ((i * 977) % (MAP_W * CELL));
    const z = WORLD_MIN_Z + ((i * 613) % (MAP_H * CELL));
    const h = terrainHeightAt(map, x, z);
    // 30% 的坡：法线的水平分量与竖直分量之比为 0.3。
    const nz = 0.3, inv = 1 / Math.sqrt(1 + nz * nz);
    const shade = surfaceShade(map, x, z, 0, nz * inv, h, shore);
    // 江滩本来就是淤泥，不是岩层。
    if (shade.silt > 0.5) continue;
    steepFaces++;
    if (shade.rock > 0.01) rockFaces++;
  }
  assert.ok(steepFaces > 0 && rockFaces === steepFaces,
    `30% 坡面里只有 ${rockFaces}/${steepFaces} 带岩石色`);

  // ---- 确定性：同样输入两次生成必须完全一致 ----
  const shape = (out) => JSON.stringify({
    walls: out.walls.map((w) => [w.points.map((p) => [p.x, p.z, p.top, p.base]), w.length]),
    stairs: out.stairs.map((s) => [s.a, s.ux, s.uz, s.steps.map((t) => t.top)]),
    terraces: out.terraces.map((t) => [t.platform, t.quads.length]),
    banks: out.banks.map((b) => b.topY),
  });
  const first = chunkList.map((c) => shape(craft.chunkCraft(c.cx0, c.cy0, c.cx1, c.cy1, [])));
  const second = chunkList.map((c) => shape(craft.chunkCraft(c.cx0, c.cy0, c.cx1, c.cy1, [])));
  assert.deepEqual(second, first, '两次生成的结果不一致');

  // ---- 性能：单块生成必须够快，否则流式加载会掉帧 ----
  const warm = chunkList[0];
  craft.chunkCraft(warm.cx0, warm.cy0, warm.cx1, warm.cy1, []);
  const times = [];
  for (const c of chunkList) {
    const t = performance.now();
    craft.chunkCraft(c.cx0, c.cy0, c.cx1, c.cy1, []);
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const median = times[times.length >> 1];
  assert.ok(median < 80, `单块地形立体表达中位耗时 ${median.toFixed(0)}ms（上限 80ms）`);

  console.log(`地形立体表达：道路走廊索引 ${corridorMs.toFixed(0)}ms（${corridor.segments} 段），`
    + `craft 初始化 ${initMs.toFixed(0)}ms，单块中位 ${median.toFixed(0)}ms / 最慢 ${maxChunkMs.toFixed(0)}ms`);
  console.log(`  挡墙 ${wallSegments} 段 / 总长 ${wallLength.toFixed(0)}m / 平均墙高 ${(wallHeightSum / Math.max(1, wallSegments)).toFixed(2)}m`);
  console.log(`  台地 ${terraceCount} 处 / 覆盖 ${terraceArea.toFixed(0)} m²`);
  console.log(`  梯坎 ${stairCount} 处 / 共 ${stairSteps} 级踏步`);
  console.log(`  岸壁 ${bankCount} 段，单块新增三角面峰值 ${maxTriangles}（上限 ${TRI_BUDGET}）`);
  console.log(`  岩层分色：30% 坡面 ${rockFaces}/${steepFaces} 带岩石色`);
  console.log(`  建成区判定：全图 ${(builtRatio * 100).toFixed(1)}%，老城 ${(oldTownRatio * 100).toFixed(1)}%；`
    + `人行道铺装亮度 ${walkLuma.toFixed(3)} > 街区水泥地 ${courtLuma.toFixed(3)}`);
  console.log('✓ 地形立体表达自检通过');
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  await runTerrainCraftChecks();
  console.log('地形立体表达自检全部通过');
}