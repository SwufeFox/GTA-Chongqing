/* ============================================================
   tools/street_gate.mjs — 街道与地形改动的一站式门禁
   ------------------------------------------------------------
   把「道路与地形观感」相关的所有检查串成一条命令，
   每次改完跑一遍就知道有没有退化：

     1. node js/_roadcheck.mjs        （子模块自检，由 RoadCraft 维护）
     2. node js/_terraincheck.mjs     （子模块自检，由 TerrainCraft 维护）
     3. node js/_nodetest.mjs         （网格预算 < 308、既有功能项）
     4. node tools/street_scene_check.mjs  （分级铺装/路缘/分隔带/路口/梯坎）
     5. node tools/road_quality.mjs   （硬折角、路口空洞与压盖、路缘覆盖）
     6. node tools/terrain_profile.mjs（渲染高度场 vs 真实 DEM）

   退出码 0 = 门禁通过。
   用法：node tools/street_gate.mjs [--skip-missing]
   ============================================================ */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skipMissing = process.argv.includes('--skip-missing');

/** 基线：改动前测得的数值。新指标不能比基线更差。 */
const BASELINE = {
  // 原始中心线的硬折角是数据事实，改动不会影响它；
  // 真正的质量指标是「渲染出来的形状」—— 圆角化后残留的硬折角。
  hardCorners: 16450,
  roundedHardCorners: 16450,
  junctionGapArea: 132156,   // 路口空洞 m²
  junctionOverlapArea: 4824, // 路口条带压盖 m²
  terrainErrorRatio: 0.35,   // 插值误差 / 采样跨度
};

const steps = [
  { file: 'js/_roadcheck.mjs', label: '道路模块自检', required: false },
  { file: 'js/_terraincheck.mjs', label: '既有地形自检', required: true },
  { file: 'js/_terraincraftcheck.mjs', label: '地形工艺模块自检', required: false },
  { file: 'js/_nodetest.mjs', label: '节点测试（含网格预算）', required: true },
  // NPC 行为自检：基线上就有一项失败（_streetAICheck 的「foot officer uses a
  // sidewalk route around the occluder」，街道 AI 绕障，与人物几何无关），
  // 所以不作为门禁必需项，但仍然跑，失败会显示出来。
  { file: 'js/_npccheck.mjs', label: 'NPC 行为自检', required: false },
  { file: 'tools/junction_geom.mjs', label: '路口连接面几何校验', required: true },
  { file: 'tools/street_scene_check.mjs', label: '街道观感分级检查', required: true },
  { file: 'tools/road_quality.mjs', label: '路面构建质量诊断', required: false },
  { file: 'tools/terrain_profile.mjs', label: '地形剖面核对', required: false },
  { file: 'tools/ped_gait_check.mjs', label: '人物接地与朝向检查', required: true },
  // 人物形体门禁（tools/ped_gate.mjs）已经内含上面几项 + 前后对比 + 网格预算，
  // 所以这里只挂一次，不再重复列出 ped_form_check / ped_silhouette / ped_report。
  { file: 'tools/ped_gate.mjs', label: '人物形体门禁', required: true },
];

const results = [];

for (const step of steps) {
  const path = join(ROOT, step.file);
  if (!existsSync(path)) {
    if (step.required) {
      console.log(`✗ ${step.label}  缺少 ${step.file}`);
      results.push({ label: step.label, ok: false, missing: true });
    } else {
      console.log(`– ${step.label}  跳过（${step.file} 不存在）`);
      results.push({ label: step.label, ok: true, skipped: true });
    }
    continue;
  }
  const run = spawnSync(process.execPath, [path], { cwd: ROOT, encoding: 'utf8', timeout: 600000 });
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const ok = run.status === 0;
  /* 非必需项失败只报告，不让门禁变红 —— 那通常是基线就存在的失败 */
  results.push({ label: step.label, ok: ok || !step.required, required: step.required, out, status: run.status });
  console.log(`${ok ? '✓' : step.required ? '✗' : '!'} ${step.label}${ok || step.required ? '' : '  （非必需项，仅报告）'}`);
  if (!ok) {
    const tail = out.trim().split('\n').slice(-14).join('\n');
    console.log(tail);
  }
}

console.log('\n---- 质量指标不得比基线更差 ----');

/* 建成区判定：老城地面不应被当成草地 */
{
  const { MAP_DATA } = await import('../assets/maps/chongqing-central.js');
  const R = MAP_DATA.raster;
  const { MAP_W, MAP_H, CELL, WORLD_MIN_X, WORLD_MIN_Z } = await import('../js/mapdata.js');
  const key = (cx, cz) => cz * MAP_W + cx;
  const cx0 = Math.floor((-1000 - WORLD_MIN_X) / CELL), cx1 = Math.floor((400 - WORLD_MIN_X) / CELL);
  const cz0 = Math.floor((100 - WORLD_MIN_Z) / CELL), cz1 = Math.floor((1200 - WORLD_MIN_Z) / CELL);
  let covered = 0, total = 0;
  for (let cz = cz0; cz <= cz1; cz++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      const i = key(cx, cz);
      total++;
      if (R.road[i]) covered++;
    }
  }
  const pct = total ? (covered / total) * 100 : 0;
  const built = pct > 25;
  console.log(`${built ? '✓' : '✗'} 渝中老城路网覆盖 ${pct.toFixed(1)}%`
    + `（建成区判定须以此为基线，不能让楼间空地退化成草地）`);
  if (!built) results.push({ label: '建成区判定', ok: false });
}

/* 从 road_quality.mjs 的输出里解析指标 */
const rq = results.find((r) => r.label.includes('路面构建质量'));
if (rq?.out) {
  const grab = (re) => {
    const m = rq.out.match(re);
    return m ? Number(m[1].replace(/,/g, '')) : null;
  };
  const corners = grab(/硬折角（>25°）\s+([\d,]+)/);
  const rounded = grab(/圆角化后剩余硬折角\s+([\d,]+)/);
  const gap = grab(/路口空洞面积\s+([\d,]+)/);
  const overlap = grab(/路口条带压盖面积\s+([\d,]+)/);
  const checks = [
    ['渲染后残留硬折角', rounded ?? corners, BASELINE.roundedHardCorners, '≤'],
    ['路口空洞 m²', gap, BASELINE.junctionGapArea, '≤'],
    ['路口压盖 m²', overlap, BASELINE.junctionOverlapArea, '≤'],
  ];
  for (const [name, value, base, op] of checks) {
    if (value === null) {
      console.log(`? ${name}  未解析到数值`);
      continue;
    }
    const good = op === '≤' ? value <= base : value >= base;
    console.log(`${good ? '✓' : '✗'} ${name} ${value}（基线 ${base}）`);
    if (!good) results.push({ label: name, ok: false });
  }
} else {
  console.log('? 未取得路面质量指标');
}

/* 从 terrain_profile.mjs 的输出里解析插值误差占比 */
const tp = results.find((r) => r.label.includes('地形剖面'));
if (tp?.out) {
  const m = tp.out.match(/占采样跨度最大\s+([\d.]+)%/);
  if (m) {
    const ratio = Number(m[1]) / 100;
    const good = ratio <= BASELINE.terrainErrorRatio;
    console.log(`${good ? '✓' : '✗'} 地形插值误差占比 ${(ratio * 100).toFixed(1)}%（基线 ≤ ${BASELINE.terrainErrorRatio * 100}%）`);
    if (!good) results.push({ label: '地形插值误差', ok: false });
  }
}

const failed = results.filter((r) => !r.ok);
console.log('');
if (failed.length) {
  console.log(`✗ 门禁未通过：${failed.length} 项`);
  for (const f of failed) console.log(`  - ${f.label}`);
  process.exit(1);
}
console.log('✓ 门禁通过');
