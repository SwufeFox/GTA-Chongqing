/* ============================================================
   _smoke.mjs — 数据自检
   验证：地形、桥面连续性、路网连通、区域覆盖、地标落点、任务结构
   用法：node js/_smoke.mjs
   ============================================================ */

import {
  buildMap, MAP_W, MAP_H, CELL, CELL_LAND, CELL_BRIDGE, MAX_CLIMB,
  LANDMARKS, DISTRICTS, SPANS, cellToWorld, worldToCell,
} from './mapdata.js';
import { CHAPTERS } from './missions.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok   ${name}${extra ? '  ' + extra : ''}`);
  else { console.log(`  FAIL ${name} ${extra}`); failures++; }
};

console.log('\n== 地形 ==');
const map = buildMap();
let land = 0, water = 0, bridge = 0, road = 0;
for (let i = 0; i < map.cells.length; i++) {
  if (map.cells[i] === 0) water++;
  else if (map.cells[i] === 1) land++;
  else bridge++;
  if (map.road[i]) road++;
}
console.log(`  陆地 ${land} / 水 ${water} / 桥 ${bridge} / 道路格 ${road}`);
check('陆地占比合理', land > 500000 && land < 650000, `land=${land}`);
check('有江有山', water > 30000 && water < 70000, `water=${water}`);
check('道路覆盖足够', road > 150000 && road < 190000, `road=${road}`);

const changbin = map.buildings.find(({ id }) => id === 'way/704006717');
check('长滨大楼保留测绘转角', changbin?.outline.length >= 12, `${changbin?.outline.length ?? 0} 点`);
check('测绘屋顶保留坡形和材料', map.buildings.some((b) => b.roofShape === 'hipped' && b.roofHeight > 0)
  && map.buildings.some((b) => b.roofMaterial === 'roof_tiles'));
const crystal = map.buildings.find(({ id }) => id === 'way/661717188');
check('朝天门水晶连廊保留实测架空高度', crystal?.minHeightMeters === 250 && crystal.heightMeters === 276.5);
for (const [number, count, first, last] of [['1', 17, '磁器口', '朝天门'], ['2', 15, '较场口', '马王场']]) {
  const line = map.transit.find(({ id }) => id === number);
  const track = line?.tracks[0], reverse = line?.tracks[1];
  check(`${number} 号线保留双向测绘车站`, track?.stops.length === count && reverse?.stops.length === count &&
    track.stops[0].name === first && track.stops.at(-1).name === last &&
    track.stops.every((stop, i) => stop.name === reverse.stops[count - i - 1].name));
}

console.log('\n== 高度场 ==');
let hmin = Infinity, hmax = -Infinity, hsum = 0, hn = 0;
const at = (cx, cy) => map.height[cy * MAP_W + cx];
for (let i = 0; i < map.height.length; i++) {
  if (map.cells[i] === 1) {
    const h = map.height[i];
    hmin = Math.min(hmin, h); hmax = Math.max(hmax, h); hsum += h; hn++;
  }
}
console.log(`  高度 min ${hmin.toFixed(0)}m / max ${hmax.toFixed(0)}m / avg ${(hsum / hn).toFixed(0)}m`);
check('有高差（山城）', hmax - hmin > 50, `range=${(hmax - hmin).toFixed(0)}`);
check('最高不过分', hmax < 700, `hmax=${hmax.toFixed(0)}`);
const nanshan = map.height[LANDMARKS.find((l) => l.id === 'wugong').cy * MAP_W + LANDMARKS.find((l) => l.id === 'wugong').cx];
const riverside = map.height[LANDMARKS.find((l) => l.id === 'coastguard').cy * MAP_W + LANDMARKS.find((l) => l.id === 'coastguard').cx];
check('南山比江边高', nanshan > riverside, `${nanshan.toFixed(0)} vs ${riverside.toFixed(0)}`);

console.log('\n== 区域覆盖 ==');
const distCount = new Array(DISTRICTS.length).fill(0);
for (let i = 0; i < map.dist.length; i++) {
  const d = map.dist[i];
  if (d >= 0) distCount[d]++;
}
for (let d = 0; d < DISTRICTS.length; d++) {
  check(`${DISTRICTS[d].id} 有格子`, distCount[d] > 0, `${distCount[d]} 格`);
}
const present = distCount.filter((c) => c > 0).length;
check('全部 OSM 区域存在', present === DISTRICTS.length, `${present}/${DISTRICTS.length}`);
check('区域格数合计不超过地图', distCount.reduce((a, b) => a + b, 0) <= MAP_W * MAP_H);

console.log('\n== 桥面连续性 ==');
const bridgeCells = [];
for (let i = 0; i < map.cells.length; i++) if (map.cells[i] === CELL_BRIDGE) bridgeCells.push(i);
check('有桥梁格', bridgeCells.length > 40, `${bridgeCells.length} 格`);
check('BRIDGE_CELLS 与 cells 一致', bridgeCells.every((i) => map.bridges[i] === 1), `${bridgeCells.length}`);
let maxStep = 0, maxStepAt = '';
let maxAlong = 0, maxAlongAt = '';
for (const i of bridgeCells) {
  const cx = i % MAP_W, cy = (i / MAP_W) | 0;
  for (const [dx, dy] of [[1, 0], [0, 1]]) {
    const nx = cx + dx, ny = cy + dy;
    if (nx >= MAP_W || ny >= MAP_H) continue;
    const j = ny * MAP_W + nx;
    if (map.cells[j] === CELL_LAND) {
      const step = Math.abs(map.bridgeDecks.get(i) - map.height[j]);
      if (step > maxStep) { maxStep = step; maxStepAt = `(${cx},${cy})→(${nx},${ny})`; }
    }
    if (map.cells[j] === CELL_BRIDGE) {
      const step = Math.abs(map.bridgeDecks.get(i) - map.bridgeDecks.get(j));
      if (step > maxAlong) { maxAlong = step; maxAlongAt = `(${cx},${cy})→(${nx},${ny})`; }
    }
  }
}
console.log(`  桥面最大纵坡 ${maxAlong.toFixed(3)}m/30m ${maxAlongAt}；桥头最大落差 ${map.roadStats.abutmentGradeMax.toFixed(3)}m；侧岸台阶 ${maxStep.toFixed(3)}m ${maxStepAt}`);
check('桥面纵坡有界（≤12m/30m，例外已列出）', maxAlong <= 12 + 1e-6, `${maxAlong.toFixed(3)}m`);
check('桥头引道落差有界（≤20m，挡土墙处理）', map.roadStats.abutmentGradeMax <= 20 + 1e-6, `${map.roadStats.abutmentGradeMax.toFixed(3)}m`);
check('桥面坡度例外逐条记录', Array.isArray(map.roadStats.bridgeGradeExceptions)
  && map.roadStats.bridgeGradeExceptions.every((e) => e.deltaMeters > MAX_CLIMB && e.featureId),
  `${map.roadStats.bridgeGradeExceptions.length} 条`);
const minClearance = Math.min(...bridgeCells.map((i) => map.bridgeDecks.get(i) - map.height[i]));
check('桥面独立于下方地形（净空 ≥3m）', minClearance >= 3 - 1e-6, `${minClearance.toFixed(2)}m`);
check('桥梁命名表存在', Array.isArray(SPANS));

console.log('\n== 路网连通 ==');
check('roadStats 存在', !!map.roadStats);
check('roadStats.components > 0', map.roadStats.components > 0, `${map.roadStats.components}`);
check('道路坡度例外为零', (map.roadStats.gradeExceptions || []).length === 0, `${(map.roadStats.gradeExceptions || []).length}`);

// 独立复核：求最大连通块，并确认所有任务地标都落在最大块上。
{
  const seen = new Uint8Array(map.road.length);
  const label = new Int32Array(map.road.length).fill(-1);
  const queue = new Int32Array(map.road.length);
  const sizes = [];
  for (let i = 0; i < map.road.length; i++) {
    if (!map.road[i] || seen[i]) continue;
    const id = sizes.length;
    let head = 0, tail = 0;
    queue[tail++] = i;
    seen[i] = 1;
    label[i] = id;
    while (head < tail) {
      const c = queue[head++];
      const x = c % MAP_W, y = (c / MAP_W) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
        const j = ny * MAP_W + nx;
        if (map.road[j] && !seen[j]) { seen[j] = 1; label[j] = id; queue[tail++] = j; }
      }
    }
    sizes.push(tail);
  }
  const largest = sizes.indexOf(Math.max(...sizes));
  const largestSize = sizes[largest];
  check('最大连通块覆盖 ≥95% 道路', largestSize / road >= 0.95, `${(largestSize / road * 100).toFixed(1)}%`);
  const offMain = LANDMARKS.filter((lm) => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const x = lm.cx + dx, y = lm.cy + dy;
        if (x < 0 || y < 0 || x >= MAP_W || y >= MAP_H) continue;
        const i = y * MAP_W + x;
        if (map.road[i] && label[i] === largest) return false;
      }
    }
    return true;
  });
  check('全部地标接入最大连通块', offMain.length === 0, offMain.map((lm) => lm.id).join(',') || '无');
}

console.log('\n== 地标 ==');
for (const lm of LANDMARKS) {
  const v = map.cells[lm.cy * MAP_W + lm.cx];
  const d = map.dist[lm.cy * MAP_W + lm.cx];
  const dn = d >= 0 ? DISTRICTS[d].id : null;
  check(`${lm.id} (${lm.cx},${lm.cy}) 落点正确`, (v === 1 || v === 2) && dn === lm.district,
    `cell=${v} district=${dn} 期望=${lm.district}`);
}
// 渲染侧必须实现数据侧声明的每一种 kind，否则地标会静默缺楼
{
  const { LANDMARK_KINDS } = await import('./city.js');
  const built = new Set(LANDMARK_KINDS);
  const wanted = new Set(LANDMARKS.map((l) => l.kind));
  const missing = [...wanted].filter((k) => !built.has(k));
  const extra = [...built].filter((k) => !wanted.has(k));
  check('LANDMARK_KINDS 与 LANDMARKS 的 kind 集合一致',
    missing.length === 0 && extra.length === 0,
    `缺 ${missing.join(',') || '无'} / 多 ${extra.join(',') || '无'} (${built.size} 种)`);
}

console.log('\n== 任务 ==');
check('8 单活儿', CHAPTERS.length === 8, `${CHAPTERS.length}`);
for (const ch of CHAPTERS) {
  check(`ch${ch.index} 有简报`, ch.brief.length >= 12, `${ch.brief.length} 字`);
  check(`ch${ch.index} 有目标`, ch.objectives.length >= 1, `${ch.objectives.length} 个`);
  check(`ch${ch.index} 有报酬`, ch.reward > 0, `$${ch.reward}`);
  check(`ch${ch.index} 区域有效`, DISTRICTS.some((d) => d.id === ch.district), ch.district);
  for (const o of ch.objectives) {
    const v = map.cells[o.cy * MAP_W + o.cx];
    check(`ch${ch.index} ${o.type} (${o.cx},${o.cy}) 可达`, v === 1 || v === 2, `cell=${v}`);
    if (o.type === 'destroy') check(`ch${ch.index} destroy 有 count`, (o.count ?? 0) > 0);
    if (o.type === 'survive') check(`ch${ch.index} survive 有秒数`, (o.seconds ?? 0) > 0);
  }
}
let rewardOk = true;
for (let i = 1; i < CHAPTERS.length; i++) {
  if (CHAPTERS[i].reward <= CHAPTERS[i - 1].reward) rewardOk = false;
}
check('报酬递增', rewardOk);

console.log('\n== 坐标互转 ==');
for (const [cx, cy] of [[58, 58], [67, 51], [94, 74], [26, 60]]) {
  const w = cellToWorld(cx, cy);
  const back = worldToCell(w.x, w.z);
  check(`(${cx},${cy}) 往返一致`, back.cx === cx && back.cy === cy, `→ ${back.cx},${back.cy}`);
}

console.log(failures === 0 ? '\n全部通过\n' : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
