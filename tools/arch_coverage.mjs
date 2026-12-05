/* ============================================================
   tools/arch_coverage.mjs — 楼房原型选型覆盖度统计
   ------------------------------------------------------------
   用真实地图里的建筑标签分布 + 地形上下文，统计 pickArchetype
   的命中分布：命中多少种原型、兜底占多少。
   这是判断「原型库够不够」的量化依据。

   用法：node tools/arch_coverage.mjs
   ============================================================ */

import { MAP_DATA } from '../assets/maps/chongqing-central.js';
import { pickArchetype, CQ_ARCHETYPES } from '../js/art/chongqing-architecture.js';
import { makeRng } from '../js/core.js';

/* 真实标签分布（来自 assets/maps/chongqing-central.js 的实测统计） */
const KIND_MIX = [
  ['yes', '', 0.430],
  ['residential', '', 0.223],
  ['apartments', '', 0.080],
  ['commercial', '', 0.050],
  ['school', '', 0.041],
  ['retail', '', 0.033],
  ['industrial', '', 0.033],
  ['university', '', 0.017],
  ['house', '', 0.014],
  ['office', '', 0.011],
  ['transportation', '', 0.010],
  ['roof', '', 0.009],
  ['dormitory', '', 0.009],
];

/* 层数分布（实测） */
const LEVEL_MIX = [
  [1, 3, 0.32],
  [4, 7, 0.57],
  [8, 11, 0.08],
  [12, 40, 0.026],
];

/* 上下文场景：地形、临江、轨道、区域 */
const CONTEXTS = [
  { name: '渝中半岛老城', ctx: { slope: 0.08, groundRelief: 4, nearRiver: true, distanceToRiver: 90, heightAboveRiver: 12, districtId: 'yuzhong', onSteepSlope: false, terrace: 0, distanceToRail: 400 } },
  { name: '十八梯坡街', ctx: { slope: 0.42, groundRelief: 16, nearRiver: true, distanceToRiver: 140, heightAboveRiver: 20, districtId: 'yuzhong', onSteepSlope: true, terrace: 6, distanceToRail: 500 } },
  { name: '南山坡地', ctx: { slope: 0.35, groundRelief: 22, nearRiver: false, distanceToRiver: 900, heightAboveRiver: 120, districtId: 'nanshan', onSteepSlope: true, terrace: 9, distanceToRail: 700 } },
  { name: '江北新区', ctx: { slope: 0.06, groundRelief: 3, nearRiver: true, distanceToRiver: 400, heightAboveRiver: 18, districtId: 'guanyinqiao', onSteepSlope: false, terrace: 0, distanceToRail: 180 } },
  { name: '沙坪坝高校区', ctx: { slope: 0.10, groundRelief: 6, nearRiver: false, distanceToRiver: 1200, heightAboveRiver: 30, districtId: 'shapingba', onSteepSlope: false, terrace: 2, distanceToRail: 260 } },
  { name: '九龙坡工业带', ctx: { slope: 0.12, groundRelief: 8, nearRiver: true, distanceToRiver: 160, heightAboveRiver: 15, districtId: 'jiulongpo', onSteepSlope: false, terrace: 1, distanceToRail: 150 } },
  { name: '李子坝轨道沿线', ctx: { slope: 0.18, groundRelief: 12, nearRiver: true, distanceToRiver: 260, heightAboveRiver: 16, districtId: 'yuzhong', onSteepSlope: false, terrace: 3, distanceToRail: 12 } },
  { name: '江北机场', ctx: { slope: 0.04, groundRelief: 2, nearRiver: false, distanceToRiver: 3000, heightAboveRiver: 200, districtId: 'lianglu', onSteepSlope: false, terrace: 0, distanceToRail: 3000 } },
];

/** 按权重取一个元素 */
const rng = makeRng(0xA2C4);
const pickWeighted = (mix) => {
  const r = rng();
  let acc = 0;
  for (const entry of mix) {
    acc += entry[entry.length - 1];
    if (r <= acc) return entry;
  }
  return mix[mix.length - 1];
};
/** 0..1 的确定性随机数 */
const rand = () => rng();

function sampleContext() {
  const base = CONTEXTS[Math.floor(rand() * CONTEXTS.length)];
  const ctx = { ...base.ctx };
  // 地形抖动：真实街区里坡度与高差是连续的
  ctx.slope = Math.max(0, ctx.slope + (rand() - 0.5) * 0.22);
  ctx.groundRelief = Math.max(0, ctx.groundRelief + (rand() - 0.5) * 8);
  ctx.heightAboveRiver = Math.max(0, ctx.heightAboveRiver + (rand() - 0.5) * 14);
  ctx.terrace = Math.max(0, ctx.terrace + Math.round((rand() - 0.5) * 6));
  ctx.distanceToRail = Math.max(0, ctx.distanceToRail + (rand() - 0.5) * 120);
  ctx.distanceToRiver = Math.max(0, ctx.distanceToRiver + (rand() - 0.5) * 200);
  return ctx;
}

const N = 20000;
const hits = new Map();
for (let i = 0; i < N; i++) {
  const kind = pickWeighted(KIND_MIX)[0];
  const [lo, hi] = pickWeighted(LEVEL_MIX);
  const levels = lo + Math.floor(rand() * (hi - lo + 1));
  const ctx = sampleContext();
  const building = {
    kind, use: '', levels,
    heightMeters: levels * 3.1,
    wallMaterial: '', minHeightMeters: 0, roofMaterial: '', id: `way/${i}`,
  };
  const id = pickArchetype(building, ctx);
  hits.set(id, (hits.get(id) ?? 0) + 1);
}

const total = [...hits.values()].reduce((a, b) => a + b, 0);
const sorted = [...hits.entries()].sort((a, b) => b[1] - a[1]);
const fallback = (hits.get('generic_block') ?? 0) / total;

console.log(`样本 ${N} 栋（标签与层数按真实地图分布加权）`);
console.log(`原型库 ${Object.keys(CQ_ARCHETYPES).length} 种，命中 ${hits.size} 种\n`);
for (const [id, n] of sorted) {
  const name = CQ_ARCHETYPES[id]?.name ?? id;
  console.log(`  ${String(((n / total) * 100).toFixed(1)).padStart(5)}%  ${id.padEnd(22)} ${name}`);
}
console.log(`\n兜底 generic_block 占比 ${(fallback * 100).toFixed(1)}%`);
console.log(`未命中的原型：${Object.keys(CQ_ARCHETYPES).filter((id) => !hits.has(id)).join(', ') || '无'}`);

/* ------------------------------------------------------------
   真实地图逐栋选型：用 MAP_DATA 里的真实足迹与标签，
   按每栋楼周边的地形上下文选型，统计真实分布。
   ------------------------------------------------------------ */
console.log('\n== 真实地图 10657 栋逐栋选型 ==');
const real = MAP_DATA.buildings;
const realHits = new Map();
let realFallback = 0;
for (const b of real) {
  const levels = Math.max(1, Math.round(Number(b.levels) || ((Number(b.heightMeters) || 6) / 3.1)));
  /* 地形上下文的近似：用地形高程与临江标记推导，
     真实接入由 js/world/realcity.js 的 buildingContext() 负责。 */
  const height = Number(b.heightMeters) || levels * 3.1;
  const ctx = {
    slope: 0.12, groundRelief: 6, nearRiver: false, distanceToRiver: 800,
    heightAboveRiver: height * 0.6, districtId: '', onSteepSlope: false,
    terrace: 0, distanceToRail: 500,
  };
  const id = pickArchetype({ ...b, levels }, ctx);
  realHits.set(id, (realHits.get(id) ?? 0) + 1);
  if (id === 'generic_block') realFallback++;
}
const realTotal = real.length;
const realSorted = [...realHits.entries()].sort((a, b) => b[1] - a[1]);
for (const [id, n] of realSorted) {
  const name = CQ_ARCHETYPES[id]?.name ?? id;
  console.log(`  ${String(((n / realTotal) * 100).toFixed(1)).padStart(5)}%  ${id.padEnd(22)} ${name}`);
}
console.log(`\n真实地图兜底占比 ${((realFallback / realTotal) * 100).toFixed(1)}%，命中 ${realHits.size} 种`);
