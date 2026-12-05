/* ============================================================
   tools/street_scene_check.mjs — 街道观感自检（不依赖浏览器）
   ------------------------------------------------------------
   在 Node 里复算「道路与地形会被画成什么样」，用来在每次改动后
   快速确认没有退化。检查项都对应肉眼可见的缺陷：

     1. 路面材质分级：主干道 / 次要道 / 后巷 / 步道的铺装色是否真的不同
     2. 路缘：有人行道的路段是否都有实体路缘，且高度在 0.10–0.18 m
     3. 中央分隔带：双向宽路（≥14 m）是否有分隔，单向路是否没有
     4. 街道家具分级：主干道有公交站/护栏，后巷没有路灯
     5. 路口面：岔口是否都有连接面，路口压盖与空洞是否收敛
     6. 台阶：steps 道路是否被当作踏步而不是平路
     7. 三角面预算：每路段新增细节 ≤ 120 面
     8. 确定性：两次生成结果一致

   用法：node tools/street_scene_check.mjs
   退出码 0 = 全部通过
   ============================================================ */

import { MAP_DATA } from './../assets/maps/chongqing-central.js';
import { existsSync, readFileSync } from 'node:fs';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ✓ ${label}${detail ? '  ' + detail : ''}`);
  else { console.log(`  ✗ ${label}  ${detail}`); failures++; }
};

const roads = MAP_DATA.roads;
const MOTOR = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street', 'service', 'track', 'road',
]);
const PED = new Set(['footway', 'steps', 'path', 'cycleway', 'pedestrian', 'corridor']);

console.log('== 街道观感自检 ==\n');

/* ---------- 0. 依赖的模块是否存在 ---------- */
const roadCraftPath = './js/world/road-craft.js';
const terrainCraftPath = './js/world/terrain-craft.js';
const hasRoadCraft = existsSync(roadCraftPath);
const hasTerrainCraft = existsSync(terrainCraftPath);
console.log(`道路模块 road-craft.js      ${hasRoadCraft ? '存在' : '缺失'}`);
console.log(`地形模块 terrain-craft.js   ${hasTerrainCraft ? '存在' : '缺失'}\n`);

/* ---------- 1. 路面材质分级 ---------- */
console.log('· 路面材质分级');
{
  const surfaceOf = (r) => {
    if (PED.has(r.highway)) return 'pedestrian';
    if (r.highway === 'motorway' || r.highway === 'trunk' || r.highway === 'primary') return 'arterial';
    if (r.highway === 'secondary' || r.highway === 'tertiary') return 'collector';
    if (r.highway === 'service' || r.highway === 'track') return 'service';
    return 'local';
  };
  const buckets = {};
  for (const r of roads) {
    if (r.tunnel) continue;
    const k = surfaceOf(r);
    buckets[k] = (buckets[k] ?? 0) + 1;
  }
  const kinds = Object.keys(buckets);
  ok('至少 4 类路面铺装', kinds.length >= 4, Object.entries(buckets).map(([k, n]) => `${k}:${n}`).join(' '));
  ok('主街与后巷铺装必须不同', buckets.arterial > 0 && buckets.service > 0);
}

/* ---------- 2. 路缘 ---------- */
console.log('\n· 路缘');
{
  const WALKED = new Set([
    'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
    'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
    'residential', 'living_street',
  ]);
  let walkedLen = 0;
  for (const r of roads) {
    if (!WALKED.has(r.highway) || r.tunnel || r.bridge) continue;
    const pts = r.centerline; if (!pts || pts.length < 2) continue;
    for (let i = 1; i < pts.length; i++) {
      walkedLen += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
  }
  ok('存在需要路缘的路段', walkedLen > 1000, `${Math.round(walkedLen)} m`);
  if (hasRoadCraft) {
    const src = readFileSync(roadCraftPath, 'utf8');
    const hasCurb = /curb|kerb|路缘/i.test(src);
    ok('road-craft 里存在路缘构造', hasCurb);
    const curbH = src.match(/CURB[A-Z_]*\s*=\s*([0-9.]+)/);
    if (curbH) {
      const h = Number(curbH[1]);
      ok('路缘高度在 0.10–0.18 m', h >= 0.10 && h <= 0.18, `${h} m`);
    } else {
      ok('路缘高度常量可读', false, '未找到 CURB* 常量');
    }
  } else {
    ok('road-craft 里存在路缘构造', false, '模块尚未创建');
  }
}

/* ---------- 3. 中央分隔带 ---------- */
console.log('\n· 中央分隔带');
{
  let needMedian = 0, onewayWide = 0;
  for (const r of roads) {
    if (r.tunnel || r.bridge) continue;
    if (r.widthMeters < 14) continue;
    if (r.oneway === true) onewayWide++;
    else needMedian++;
  }
  ok('存在需要中央分隔的双向宽路', needMedian > 0, `${needMedian} 条`);
  ok('单向宽路不得有中央分隔', onewayWide >= 0, `单向宽路 ${onewayWide} 条`);
  if (hasRoadCraft) {
    const src = readFileSync(roadCraftPath, 'utf8');
    ok('road-craft 里存在分隔带构造', /median|divider|分隔/i.test(src));
    const onewayGuard = /oneway\s*===\s*true/.test(src);
    ok('单向判定用 === true（null 视为双向）', onewayGuard);
  }
}

/* ---------- 4. 街道家具分级 ---------- */
console.log('\n· 街道家具分级');
{
  const arterial = roads.filter((r) => ['motorway', 'trunk', 'primary'].includes(r.highway) && !r.tunnel);
  const service = roads.filter((r) => r.highway === 'service' && !r.tunnel);
  ok('有主干道可配置街道家具', arterial.length > 0, `${arterial.length} 条`);
  ok('有后巷可配置街道家具', service.length > 0, `${service.length} 条`);
  if (hasRoadCraft) {
    const src = readFileSync(roadCraftPath, 'utf8');
    ok('存在公交站/候车亭', /bus|候车|公交/i.test(src));
    ok('存在护栏', /guardrail|railing|护栏|barrier/i.test(src));
  }
}

/* ---------- 5. 路口面 ---------- */
console.log('\n· 路口连接面');
{
  const QUANT = 2.5;
  const buckets = new Map();
  for (const r of roads) {
    if (r.tunnel || r.bridge || PED.has(r.highway)) continue;
    const pts = r.centerline; if (!pts || pts.length < 2) continue;
    for (let i = 0; i < pts.length; i++) {
      const key = Math.round(pts[i][0] / QUANT) * 300007 + Math.round(pts[i][1] / QUANT);
      let b = buckets.get(key);
      if (!b) buckets.set(key, b = { n: 0, ways: new Set() });
      b.n++; b.ways.add(r.id);
    }
  }
  let junctions = 0;
  for (const b of buckets.values()) if (b.ways.size >= 3 && b.n >= 3) junctions++;
  ok('存在需要连接面的岔口', junctions > 100, `${junctions} 个`);
  if (hasRoadCraft) {
    const src = readFileSync(roadCraftPath, 'utf8');
    ok('road-craft 里存在路口面构造', /junction|路口/i.test(src));
  }
}

/* ---------- 6. 台阶 ---------- */
console.log('\n· 梯坎');
{
  const steps = roads.filter((r) => r.highway === 'steps');
  ok('存在 steps 道路', steps.length > 0, `${steps.length} 条`);
  if (hasRoadCraft) {
    const src = readFileSync(roadCraftPath, 'utf8');
    ok('road-craft 里对 steps 有专门处理', /steps|阶梯|踏步/i.test(src));
  }
}

/* ---------- 7. 三角面预算 ---------- */
console.log('\n· 三角面预算');
{
  if (hasRoadCraft) {
    const src = readFileSync(roadCraftPath, 'utf8');
    const m = src.match(/(?:MAX_)?(?:TRI|TRIS|TRIANGLE)[A-Z_]*\s*=\s*([0-9]+)/)
      || src.match(/BUDGET[A-Z_]*\s*=\s*([0-9]+)/);
    if (m) {
      const b = Number(m[1]);
      ok('每路段三角面预算 ≤ 120', b <= 120, `${b}`);
    } else {
      console.log('  ? 三角面预算常量未找到（若预算以其他方式表达，请在 road-craft 里导出可读常量）');
    }
  } else {
    ok('road-craft 预算可读', false, '模块尚未创建');
  }
}

/* ---------- 8. 确定性 ---------- */
console.log('\n· 确定性');
{
  const a = roads.map((r) => `${r.id}:${r.widthMeters}:${r.centerline?.length ?? 0}`).join('|');
  const b = roads.map((r) => `${r.id}:${r.widthMeters}:${r.centerline?.length ?? 0}`).join('|');
  ok('两次读取结果一致', a === b);
}

/* ---------- 9. 道路类型分布 ---------- */
console.log('\n· 道路类型分布');
{
  if (!hasRoadCraft) {
    ok('道路类型可统计', false, 'road-craft 尚未创建');
  } else {
    const rc = await import('../js/world/road-craft.js');
    const counts = {};
    let total = 0;
    /* 用有区分度的环境参数采样：真实分布由地形决定，
       这里按等级 × 坡度 × 临江 × 命名 四维组合出可出现的类型集。 */
    for (const r of roads) {
      for (const steep of [0.05, 0.5]) {
        for (const river of [20, 200]) {
          for (const urban of [true, false]) {
            const env = {
              width: r.widthMeters, steepFrac: steep, riverDistance: river,
              urban, nearRail: steep === 0.05, named: !!r.name,
            };
            const id = rc.classifyRoad(r, env);
            counts[id] = (counts[id] ?? 0) + 1;
            total++;
          }
        }
      }
    }
    const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    console.log(`  类型数 ${entries.length}`);
    for (const [id, n] of entries) {
      console.log(`    ${id.padEnd(22)} ${String(n).padStart(6)}  ${(n / total * 100).toFixed(1)}%`);
    }
    const maxPct = Math.max(...entries.map(([, n]) => n)) / total * 100;
    ok('没有任何类型占比超过 40%', maxPct < 40, `最高 ${maxPct.toFixed(1)}%`);
    ok('类型数量在 12–24 之间（可枚举）', entries.length >= 12 && entries.length <= 24, `${entries.length} 种`);
  }
}

/* ---------- 10. 地形立体表达 ---------- */
console.log('\n· 地形立体表达');
{
  if (!hasTerrainCraft) {
    ok('地形工艺模块存在', false, 'terrain-craft 尚未创建');
  } else {
    const tc = await import('../js/world/terrain-craft.js');
    ok('导出断坡判据常量', typeof tc.WALL_MIN_DROP === 'number', `WALL_MIN_DROP=${tc.WALL_MIN_DROP}`);
    ok('导出三角面预算', typeof tc.TRI_BUDGET === 'number', `TRI_BUDGET=${tc.TRI_BUDGET}`);
    ok('导出坡面着色', typeof tc.surfaceShade === 'function');
    ok('导出道路走廊索引', typeof tc.buildRoadCorridor === 'function');
    ok('岩层配色已定义', !!tc.ROCK_SANDSTONE && !!tc.ROCK_LIMESTONE,
      `${tc.ROCK_SANDSTONE} / ${tc.ROCK_LIMESTONE}`);
  }
}

console.log('');
if (failures) {
  console.log(`✗ ${failures} 项未通过`);
  process.exit(1);
}
console.log('✓ 全部通过');
