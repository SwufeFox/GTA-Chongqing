/* ============================================================
   _smoke.mjs — 数据自检
   验证：地形、地标落点、任务坐标可达性、任务结构
   用法：node js/_smoke.mjs
   ============================================================ */

import { buildMap, MAP_W, MAP_H, LANDMARKS, DISTRICTS, cellToWorld, worldToCell } from './mapdata.js';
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
check('陆地占比合理', land > 5000 && land < 9500, `land=${land}`);
check('有江有山', water > 1200 && water < 3500, `water=${water}`);
check('道路覆盖足够', road > 1500, `road=${road}`);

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
check('最高不过分', hmax < 400, `hmax=${hmax.toFixed(0)}`);
const nanshan = at(96, 78);
const riverside = at(86, 84);
check('南山比江边高', nanshan > riverside, `${nanshan.toFixed(0)} vs ${riverside.toFixed(0)}`);

console.log('\n== 地标 ==');
for (const lm of LANDMARKS) {
  const v = map.cells[lm.cy * MAP_W + lm.cx];
  const d = map.dist[lm.cy * MAP_W + lm.cx];
  const dn = d >= 0 ? DISTRICTS[d].id : null;
  check(`${lm.id} (${lm.cx},${lm.cy}) 落点正确`, (v === 1 || v === 2) && dn === lm.district,
    `cell=${v} district=${dn}`);
}

console.log('\n== 任务 ==');
check('7 单活儿', CHAPTERS.length === 7, `${CHAPTERS.length}`);
for (const ch of CHAPTERS) {
  check(`ch${ch.index} 有简报`, ch.brief.length >= 40, `${ch.brief.length} 字`);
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
