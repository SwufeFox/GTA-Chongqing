/* ============================================================
   _architecturecheck.mjs — 重庆地域建筑原型库无头验收
   ------------------------------------------------------------
   检查：
     1. 原型数量 ≥ 14，每种原型的体量 / 屋顶 / 立面 / 底层字段完整
     2. pickArchetype 对任意样例（含残缺输入）都返回合法原型 id
     3. 重庆地域规则生效：坡地临江 → 吊脚 / 峡谷退台；窄板高层 → 筒子楼；
        大跨低层商业 → 朝天门批发市场；以及轨道穿楼 / 站房 / 车库 /
        厂房 / 码头仓库 / 骑楼 / 爬坡商住 / 挡墙 / 叠翠 / 别墅等分支
     4. buildArchetypeShell 在样例 record 上不抛异常，返回追加三角面数在
        0~4000 内，顶点无 NaN，record.rings 未被改写，且两次生成完全一致
   用法：node js/_architecturecheck.mjs
   ============================================================ */

import assert from 'node:assert/strict';

const { CQ_ARCHETYPES, CQ_URBAN_FORMS, CQ_FACADE, pickArchetype, buildArchetypeShell, buildArchetypeMassing, archetypeStats } =
  await import('./art/chongqing-architecture.js');
const { FACADE } = await import('./art/building-material.js');

/* ---------- 假 builder：记录顶点并统计三角形 ---------- */
function makeBuilder() {
  const verts = [];
  const styles = [];
  const faces = [];
  let tris = 0;
  return {
    count: 0,
    vertex(x, y, z, nx, ny, nz, u, v, color) {
      verts.push({ x, y, z, nx, ny, nz, u, v, color });
      return this.count++;
    },
    triangle(a, b, c) { tris += 1; faces.push([a, b, c]); },
    quad(a, b, c, d) { tris += 2; faces.push([a, b, c]); faces.push([a, c, d]); },
    styleFaces(first, style) { styles.push([first, style]); },
    get triangles() { return tris; },
    verts,
    styles,
    faces,
  };
}

/** 几何法线必须与顶点法线同向：手写几何最容易在这里翻车 */
function checkWinding(builder, tag) {
  let checked = 0;
  for (const [a, b, c] of builder.faces) {
    const va = builder.verts[a], vb = builder.verts[b], vc = builder.verts[c];
    const e1 = [vb.x - va.x, vb.y - va.y, vb.z - va.z];
    const e2 = [vc.x - va.x, vc.y - va.y, vc.z - va.z];
    const gx = e1[1] * e2[2] - e1[2] * e2[1];
    const gy = e1[2] * e2[0] - e1[0] * e2[2];
    const gz = e1[0] * e2[1] - e1[1] * e2[0];
    const len = Math.hypot(gx, gy, gz);
    if (len < 1e-9) continue;
    const nx = (va.nx + vb.nx + vc.nx) / 3, ny = (va.ny + vb.ny + vc.ny) / 3, nz = (va.nz + vb.nz + vc.nz) / 3;
    const dot = (gx * nx + gy * ny + gz * nz) / len;
    assert.ok(dot > 0.1, `${tag}: 三角形绕向与法线相反（dot=${dot.toFixed(3)}）`);
    checked++;
  }
  return checked;
}

const BASE_CTX = {
  slope: 0.02,
  groundRelief: 1.5,
  nearRiver: false,
  districtId: 'yuzhong',
  distanceToRail: 900,
  heightAboveRiver: 40,
  onSteepSlope: false,
  terrace: 0,
  width: 16,
  depth: 14,
  area: 224,
};

const ctx = (over = {}) => ({ ...BASE_CTX, ...over });

/* ============================================================
   1. 原型库结构
   ============================================================ */
const stats = archetypeStats();
assert.ok(stats.count >= 14, `原型数量 ${stats.count} < 14`);
assert.ok(stats.forms >= 10, `形态数量 ${stats.forms} < 10`);

for (const [id, a] of Object.entries(CQ_ARCHETYPES)) {
  assert.equal(a.id, id, `${id}: id 与键名不一致`);
  assert.ok(a.form && CQ_URBAN_FORMS[a.form], `${id}: form 必须在 CQ_URBAN_FORMS 里`);
  assert.ok(a.name && a.summary && a.rule, `${id}: 缺名称 / 概述 / 选型理由`);

  assert.ok(a.volume && typeof a.volume === 'object', `${id}: 缺体量策略`);
  assert.ok(typeof a.volume.strategy === 'string' && a.volume.strategy, `${id}: 体量策略为空`);
  assert.ok(Number.isFinite(a.volume.inset), `${id}: 缺 footprint 退缩量`);
  assert.ok(Number.isFinite(a.volume.terraceLevels), `${id}: 缺退台层数`);
  assert.ok(Number.isFinite(a.volume.terraceInset), `${id}: 缺退台进深`);
  assert.ok(a.volume.cantilever && typeof a.volume.cantilever.side === 'string'
    && Number.isFinite(a.volume.cantilever.distance), `${id}: 缺出挑方向与距离`);
  assert.ok(Number.isFinite(a.volume.baseClearance), `${id}: 缺架空净高`);

  assert.ok(a.roof && typeof a.roof === 'object', `${id}: 缺屋顶策略`);
  assert.ok(typeof a.roof.form === 'string' && a.roof.form, `${id}: 屋顶形式为空`);
  assert.ok(Number.isFinite(a.roof.overhang) && Number.isFinite(a.roof.parapet), `${id}: 缺出檐 / 女儿墙`);

  assert.ok(a.facade && typeof a.facade === 'object', `${id}: 缺立面分格`);
  assert.ok(Number.isInteger(a.facade.style) && a.facade.style >= 0 && a.facade.style <= FACADE.metalRoof,
    `${id}: 立面样式必须是 FACADE 0..9`);
  assert.ok(Number.isFinite(a.facade.density) && a.facade.density > 0, `${id}: 缺窗洞密度`);
  assert.ok(Number.isFinite(a.facade.bayWidth), `${id}: 缺开间宽度`);

  assert.ok(a.ground && typeof a.ground === 'object', `${id}: 缺底层策略`);
  assert.ok(typeof a.ground.mode === 'string' && a.ground.mode, `${id}: 底层处理为空`);
  assert.ok(Number.isFinite(a.ground.height), `${id}: 缺底层层高`);

  assert.ok(Array.isArray(a.attachments), `${id}: 附属构件必须是数组`);
  for (const att of a.attachments) {
    assert.ok(typeof att.kind === 'string' && att.kind, `${id}: 附属构件缺 kind`);
    assert.ok(typeof att.description === 'string' && att.description, `${id}: 附属构件缺说明`);
  }
  assert.ok(a.levels && Number.isFinite(a.levels.floorHeight), `${id}: 缺层高设置`);
  assert.ok(Number.isFinite(a.triangleBudget) && a.triangleBudget > 0, `${id}: 缺三角面预算`);
}

// CQ_FACADE 只能落在已有贴图层内（贴图数组固定 10 层）
for (const [name, style] of Object.entries(CQ_FACADE)) {
  assert.ok(Number.isInteger(style) && style >= 0 && style <= FACADE.metalRoof,
    `CQ_FACADE.${name} 越界：${style}`);
}

/* ============================================================
   2. pickArchetype 的返回值恒为合法原型 id
   ============================================================ */
const GARBAGE = [
  [null, null],
  [{}, {}],
  [{ kind: 'yes' }, { slope: NaN, distanceToRail: undefined }],
  [{ kind: '', levels: 0, heightMeters: -3 }, { slope: 5, groundRelief: -1 }],
  [{ kind: 'apartments', levels: 99, heightMeters: 400 }, { width: 0, depth: 0, area: 0 }],
  [{ kind: 'house', use: 'retail' }, { districtId: 'nanshan', terrace: 3 }],
];
for (const [b, c] of GARBAGE) {
  const id = pickArchetype(b, c);
  assert.ok(Object.prototype.hasOwnProperty.call(CQ_ARCHETYPES, id), `非法原型 id：${id}`);
}

/* ============================================================
   3. 重庆地域规则
   ============================================================ */
const RULES = [
  {
    name: '坡度 0.45 且临江 → 吊脚楼 / 峡谷退台',
    building: { kind: 'house', levels: 2, heightMeters: 6 },
    context: ctx({ slope: 0.45, nearRiver: true, onSteepSlope: true, groundRelief: 6, heightAboveRiver: 12, width: 12, depth: 9 }),
    expect: ['stilt_house', 'warp_house'],
  },
  {
    name: '坡陡临江 + 高差大 → 峡谷退台住宅',
    building: { kind: 'house', levels: 8, heightMeters: 24 },
    context: ctx({ slope: 0.62, nearRiver: true, onSteepSlope: true, groundRelief: 22, heightAboveRiver: 40, width: 20, depth: 18 }),
    expect: ['warp_house'],
  },
  {
    name: '层数 12 + 窄长 + 非商业 → 老筒子楼',
    building: { kind: 'residential', levels: 12, heightMeters: 36 },
    context: ctx({ width: 12, depth: 44, area: 528 }),
    expect: ['tube_apartment'],
  },
  {
    name: '大跨低层 + 商业 → 朝天门式批发市场',
    building: { kind: 'retail', levels: 2, heightMeters: 9 },
    context: ctx({ width: 44, depth: 26, area: 1144 }),
    expect: ['shipbuilding_market'],
  },
  {
    name: '轨道贴楼 + 高层 → 轻轨穿楼',
    building: { kind: 'residential', levels: 12, heightMeters: 38 },
    context: ctx({ distanceToRail: 10, width: 22, depth: 20 }),
    expect: ['rail_through'],
  },
  {
    name: '轨道站房 → 轨道站房',
    building: { kind: 'train_station', levels: 2, heightMeters: 12 },
    context: ctx(),
    expect: ['metro_station'],
  },
  {
    name: '车库 → 立体车库',
    building: { kind: 'garage', levels: 5, heightMeters: 14 },
    context: ctx(),
    expect: ['parking_ramp'],
  },
  {
    name: '临江厂房仓库 → 江边码头仓库',
    building: { kind: 'warehouse', levels: 2, heightMeters: 10 },
    context: ctx({ nearRiver: true }),
    expect: ['wharf_warehouse'],
  },
  {
    name: '内陆老厂区 → 锯齿天窗厂房',
    building: { kind: 'industrial', levels: 1, heightMeters: 9 },
    context: ctx(),
    expect: ['factory_sawtooth'],
  },
  {
    name: '高层商业 → 裙房 + 塔楼',
    building: { kind: 'commercial', levels: 18, heightMeters: 62 },
    context: ctx({ width: 30, depth: 24, area: 720 }),
    expect: ['podium_tower'],
  },
  {
    name: '中等层数板楼 → 走廊式住宅',
    building: { kind: 'residential', levels: 5, heightMeters: 15 },
    context: ctx({ width: 30, depth: 12, area: 360 }),
    expect: ['corridor_block'],
  },
  {
    name: '老街小店面 → 骑楼店面',
    building: { kind: 'retail', levels: 2, heightMeters: 7 },
    context: ctx({ width: 10, depth: 9, area: 90 }),
    expect: ['old_shop_house'],
  },
  {
    name: '沿坡商业 → 十八梯式爬坡商住',
    building: { kind: 'retail', levels: 5, heightMeters: 16 },
    context: ctx({ slope: 0.2, onSteepSlope: false, width: 14, depth: 12, area: 168 }),
    expect: ['stair_terrace'],
  },
  {
    name: '坡地切填方 → 斜坡挡土墙住宅',
    building: { kind: 'residential', levels: 6, heightMeters: 18 },
    context: ctx({ slope: 0.4, onSteepSlope: true, groundRelief: 12 }),
    expect: ['jiaochao_dam'],
  },
  {
    name: '坡地民居 → 叠翠式坡地民居',
    building: { kind: 'house', levels: 4, heightMeters: 12 },
    context: ctx({ slope: 0.3, onSteepSlope: false }),
    expect: ['stacked_terrace'],
  },
  {
    name: '南山坡地独栋 → 坡地别墅',
    building: { kind: 'house', levels: 3, heightMeters: 10 },
    context: ctx({ districtId: 'nanshan', slope: 0.06 }),
    expect: ['villa_hillside'],
  },
];

for (const rule of RULES) {
  const id = pickArchetype(rule.building, rule.context);
  assert.ok(rule.expect.includes(id),
    `${rule.name}：期望 ${rule.expect.join(' / ')}，实际 ${id}`);
}

/* ============================================================
   4. buildArchetypeShell 的几何
   ============================================================ */
function sampleRecord(over = {}) {
  const w = over.width ?? 16;
  const d = over.depth ?? 14;
  const levels = over.levels ?? 6;
  const floorHeight = over.floorHeight ?? 3;
  const base = 100;
  // 顺时针外环（与 realcity.js 的外轮廓绕向一致）
  const ring = [[0, 0], [0, d], [w, d], [w, 0], [0, 0]];
  return {
    rings: [ring],
    base,
    wallBottom: base - 2,
    eaveY: base + levels * floorHeight,
    roofY: base + levels * floorHeight,
    levels,
    floorHeight,
    hash: 0x9e3779b9,
    style: FACADE.apartment,
    bounds: { x0: 0, x1: w, z0: 0, z1: d },
    x: w / 2,
    z: d / 2,
    ...over,
  };
}

const rows = [];
const geometry = new Map();
let maxTris = 0;
for (const [id, arch] of Object.entries(CQ_ARCHETYPES)) {
  const rec = sampleRecord({ levels: arch.levels.max >= 8 ? 8 : Math.min(8, arch.levels.max) });
  const snapshot = JSON.stringify(rec.rings);

  const b1 = makeBuilder();
  const tris = buildArchetypeShell(b1, rec, arch);

  assert.ok(Number.isFinite(tris), `${id}: 返回的三角面数不是数字`);
  assert.ok(tris >= 0 && tris <= 4000, `${id}: 追加三角面数 ${tris} 超出 0~4000`);
  assert.ok(tris <= arch.triangleBudget, `${id}: 追加三角面数 ${tris} 超出该原型的预算 ${arch.triangleBudget}`);
  assert.equal(tris, b1.triangles, `${id}: 返回的三角面数与实际写入不一致`);
  assert.equal(JSON.stringify(rec.rings), snapshot, `${id}: 改写了 record.rings 足迹`);
  assert.ok(b1.verts.length > 0, `${id}: 没有生成任何顶点`);

  for (const v of b1.verts) {
    for (const k of ['x', 'y', 'z', 'nx', 'ny', 'nz', 'u', 'v']) {
      assert.ok(Number.isFinite(v[k]), `${id}: 顶点 ${k} = ${v[k]} 不是有限数`);
    }
    assert.ok(Array.isArray(v.color) && v.color.length === 3
      && v.color.every((c) => Number.isFinite(c) && c >= 0 && c <= 1), `${id}: 顶点颜色非法`);
  }

  // 外挑几何最多允许伸出足迹 4.2 m（骑楼柱廊 / 站台 / 雨棚）
  const b = rec.bounds;
  for (const v of b1.verts) {
    assert.ok(v.x >= b.x0 - 4.2 && v.x <= b.x1 + 4.2 && v.z >= b.z0 - 4.2 && v.z <= b.z1 + 4.2,
      `${id}: 顶点跑出足迹过远 (${v.x.toFixed(2)}, ${v.z.toFixed(2)})`);
  }
  const wound = checkWinding(b1, id);
  assert.ok(wound > 0, `${id}: 没有可校验的三角形`);

  // 确定性：同一 record 两次生成完全一致
  const b2 = makeBuilder();
  const tris2 = buildArchetypeShell(b2, sampleRecord({
    levels: arch.levels.max >= 8 ? 8 : Math.min(8, arch.levels.max),
  }), arch);
  assert.equal(tris2, tris, `${id}: 两次生成的三角面数不一致`);
  assert.equal(JSON.stringify(b2.verts), JSON.stringify(b1.verts), `${id}: 两次生成的顶点不一致`);

  maxTris = Math.max(maxTris, tris);
  rows.push([id, arch.name, tris, arch.triangleBudget]);
  geometry.set(id, JSON.stringify(b1.verts));
}

// 不同原型必须真的长不一样：几何完全相同的两个原型等于没做原型库
assert.equal(geometry.size, rows.length, '原型 id 有重复');
const seen = new Map();
for (const [id, dump] of geometry) {
  const prior = seen.get(dump);
  assert.ok(prior === undefined, `${id} 与 ${prior} 的几何完全相同（复制粘贴）`);
  seen.set(dump, id);
}

assert.ok(maxTris <= 900, `单栋追加三角面数峰值 ${maxTris} 过大`);

/* 退化输入：空足迹 / 非法原型 / 空 builder 都不能崩 */
assert.equal(buildArchetypeShell(makeBuilder(), { rings: [] }, CQ_ARCHETYPES.stilt_house), 0);
assert.equal(buildArchetypeShell(makeBuilder(), { rings: [[[0, 0], [0, 0], [0, 0]]] }, 'stilt_house'), 0);
assert.equal(buildArchetypeShell(makeBuilder(), sampleRecord(), 'not_an_archetype'), 0);
assert.equal(buildArchetypeShell(null, null, null), 0);

/* 备用入口：按原型重建整栋体量，也要自洽（无 NaN、绕向正确） */
for (const [id, arch] of Object.entries(CQ_ARCHETYPES)) {
  const rec = sampleRecord({ levels: Math.min(8, arch.levels.max) });
  const b = makeBuilder();
  const tris = buildArchetypeMassing(b, rec, arch);
  assert.ok(tris > 0 && tris <= 4000, `${id}: 体量重建返回了异常的三角面数 ${tris}`);
  for (const v of b.verts) {
    for (const k of ['x', 'y', 'z', 'nx', 'ny', 'nz']) {
      assert.ok(Number.isFinite(v[k]), `${id}: 体量顶点 ${k} 不是有限数`);
    }
  }
  checkWinding(b, `${id}(massing)`);
}

/* ============================================================
   输出
   ============================================================ */
console.log('原型统计');
console.log(`  原型数：${stats.count}    形态数：${stats.forms}    预算合计：${stats.triangleBudget}`);
console.log(`  底层策略：${Object.entries(stats.byGround).map(([k, v]) => `${k}×${v}`).join('  ')}`);
console.log(`  屋顶形式：${Object.entries(stats.byRoof).map(([k, v]) => `${k}×${v}`).join('  ')}`);
console.log('');
console.log('id                      名称              追加三角面  预算');
for (const [id, name, tris, budget] of rows) {
  console.log(`${id.padEnd(22)} ${String(name).padEnd(16)} ${String(tris).padStart(8)}  ${String(budget).padStart(5)}`);
}
console.log('');
console.log(`规则用例：${RULES.length} 条全部命中`);
console.log(`峰值追加三角面：${maxTris}`);
console.log('PASS _architecturecheck');
