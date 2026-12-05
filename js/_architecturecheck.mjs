/* ============================================================
   _architecturecheck.mjs — 重庆地域建筑原型库无头验收
   ------------------------------------------------------------
   检查：
     1. 原型数量 ≥ 38、体量母题数量，每种原型的体量 / 屋顶 / 立面 /
        底层 / 附属构件字段完整，贴图层不越界
     2. pickArchetype 对任意样例（含残缺输入）都返回合法原型 id
     3. 重庆地域规则生效：轨道穿楼 / 站房 / 车库 / 库房 → 轨道与交通类；
        崖坡临江 → 吊脚 / 峡谷退台；低层大跨 → 棚架与货栈；坡街 → 爬坡商住；
        窄面宽 → 筒子楼；老街核心 → 老铺与银行；以及学校 / 宿舍 / 办公 /
        厂房 / 泵站 / 桥下商铺等分支
     4. buildArchetypeShell 在样例 record 上不抛异常，追加三角面数在
        该原型的预算之内，顶点无 NaN，record.rings 未被改写，绕向正确，
        两次生成完全一致
     5. 选型覆盖度：按真实地图的标签 / 层数 / 足迹分布抽样，
        命中原型种类 ≥ 25、单一原型占比 ≤ 22%、兜底 ≤ 15%
   用法：node js/_architecturecheck.mjs
   ============================================================ */

import assert from 'node:assert/strict';

const { CQ_ARCHETYPES, CQ_URBAN_FORMS, CQ_FACADE, pickArchetype, buildArchetypeShell, buildArchetypeMassing, archetypeStats } =
  await import('./art/chongqing-architecture.js');
const { FACADE } = await import('./art/building-material.js');
const { MAP_DATA } = await import('../assets/maps/chongqing-central.js');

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
  /* 补充信号：缺省一律当作没有 */
  nearWaterEdge: false,
  nearFloodPlain: false,
  nearHistoricCore: false,
  nearPark: false,
  elevatedRoad: false,
  onRidge: false,
};

const ctx = (over = {}) => ({ ...BASE_CTX, ...over });

/* ============================================================
   1. 原型库结构
   ============================================================ */
const stats = archetypeStats();
assert.ok(stats.count >= 38, `原型数量 ${stats.count} < 38`);
assert.ok(stats.forms >= 40, `形态数量 ${stats.forms} < 40`);

for (const [id, a] of Object.entries(CQ_ARCHETYPES)) {
  assert.equal(a.id, id, `${id}: id 与键名不一致`);
  assert.ok(a.form && CQ_URBAN_FORMS[a.form], `${id}: form 必须在 CQ_URBAN_FORMS 里`);
  assert.ok(a.name && a.summary && a.rule, `${id}: 缺名称 / 概述 / 选型理由`);
  assert.ok(a.region && typeof a.region === 'string', `${id}: 缺地域`);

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

  assert.ok(Array.isArray(a.attachments) && a.attachments.length > 0, `${id}: 附属构件必须是非空数组`);
  for (const att of a.attachments) {
    assert.ok(typeof att.kind === 'string' && att.kind, `${id}: 附属构件缺 kind`);
    assert.ok(typeof att.description === 'string' && att.description, `${id}: 附属构件缺说明`);
  }
  assert.ok(a.levels && Number.isFinite(a.levels.floorHeight), `${id}: 缺层高设置`);
  assert.ok(Number.isFinite(a.levels.min) && Number.isFinite(a.levels.max), `${id}: 缺层数区间`);
  assert.ok(Number.isFinite(a.triangleBudget) && a.triangleBudget > 0, `${id}: 缺三角面预算`);
  assert.ok(a.triangleBudget <= 560, `${id}: 三角面预算 ${a.triangleBudget} 超过 560 的单栋上限`);
}

// CQ_FACADE 只能落在已有贴图层内（贴图数组固定 10 层）
for (const [name, style] of Object.entries(CQ_FACADE)) {
  assert.ok(Number.isInteger(style) && style >= 0 && style <= FACADE.metalRoof,
    `CQ_FACADE.${name} 越界：${style}`);
}

/* 每个体量母题都要有原型在用，否则母题就是死条目 */
const usedForms = new Set(Object.values(CQ_ARCHETYPES).map((a) => a.form));
for (const form of Object.keys(CQ_URBAN_FORMS)) {
  assert.ok(usedForms.has(form), `体量母题 ${form} 没有任何原型在用`);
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
  [{ kind: 'yes', levels: 4 }, { width: -10, depth: -10, area: -1, slope: 0.4, nearRiver: true }],
  [{ kind: 'industrial', levels: 1 }, { districtId: 'jiulongpo', nearWaterEdge: true, nearFloodPlain: true }],
];
for (const [b, c] of GARBAGE) {
  const id = pickArchetype(b, c);
  assert.ok(Object.prototype.hasOwnProperty.call(CQ_ARCHETYPES, id), `非法原型 id：${id}`);
}

/* ============================================================
   3. 重庆地域规则
   ============================================================ */
const RULES = [
  /* ---- 硬性设施：轨道 / 站房 / 车库 / 库房 ---- */
  {
    name: '轨道从高层楼里穿过 → 轻轨穿楼',
    building: { kind: 'residential', levels: 12, heightMeters: 38 },
    context: ctx({ crossesRail: true }),
    expect: ['rail_through'],
  },
  {
    name: '轨道从低层基座穿过 → 穿楼轨道基座',
    building: { kind: 'residential', levels: 5, heightMeters: 16 },
    context: ctx({ crossesRail: true }),
    expect: ['liziba_cut'],
  },
  {
    name: '轨道站房 → 轨道站房',
    building: { kind: 'train_station', levels: 2, heightMeters: 12 },
    context: ctx(),
    expect: ['metro_station'],
  },
  {
    name: '一层高的轨道构筑物 → 地铁出入口亭',
    building: { kind: 'transportation', levels: 1, heightMeters: 4 },
    context: ctx(),
    expect: ['subway_entrance'],
  },
  {
    name: '多层的轨道构筑物 → 轻轨车辆段',
    building: { kind: 'transportation', levels: 6, heightMeters: 20 },
    context: ctx(),
    expect: ['monorail_depot'],
  },
  {
    name: '车库 → 立体车库',
    building: { kind: 'garage', levels: 5, heightMeters: 14 },
    context: ctx(),
    expect: ['parking_ramp'],
  },
  {
    name: '机库 → 机场机库',
    building: { kind: 'hangar', levels: 1, heightMeters: 16 },
    context: ctx(),
    expect: ['airport_hangar'],
  },
  {
    name: '屋顶构筑物 → 屋顶设备房',
    building: { kind: 'roof', levels: 1, heightMeters: 4 },
    context: ctx(),
    expect: ['roof_utility_house'],
  },
  /* ---- 学校 / 宿舍 / 办公 / 医院 ---- */
  {
    name: '学校 → 山城学校教学楼',
    building: { kind: 'school', levels: 4, heightMeters: 14 },
    context: ctx(),
    expect: ['school_yard_block'],
  },
  {
    name: '高校 → 山城学校教学楼',
    building: { kind: 'university', levels: 6, heightMeters: 21 },
    context: ctx({ districtId: 'shapingba' }),
    expect: ['school_yard_block'],
  },
  {
    name: '学生宿舍 → 大学宿舍楼',
    building: { kind: 'dormitory', levels: 6, heightMeters: 17 },
    context: ctx({ districtId: 'shapingba' }),
    expect: ['university_dorm'],
  },
  {
    name: '高层办公楼 → 写字楼与新区板楼',
    building: { kind: 'office', levels: 9, heightMeters: 30 },
    context: ctx(),
    expect: ['office_slab_tower'],
  },
  {
    name: '低层办公楼 → 社区服务站一类的小体量',
    building: { kind: 'office', levels: 2, heightMeters: 7 },
    context: ctx(),
    expect: ['community_service'],
  },
  {
    name: '医院 → 坡地医院裙楼',
    building: { kind: 'hospital', levels: 8, heightMeters: 28 },
    context: ctx(),
    expect: ['hospital_podium'],
  },
  /* ---- 产业 ---- */
  {
    name: '储罐 → 化工厂罐区附属楼',
    building: { kind: 'storage_tank', levels: 1, heightMeters: 8 },
    context: ctx(),
    expect: ['chemical_tank_farm'],
  },
  {
    name: '九龙坡的化工厂高层 → 罐区附属楼',
    building: { kind: 'industrial', levels: 5, heightMeters: 18 },
    context: ctx({ districtId: 'jiulongpo', nearRiver: false }),
    expect: ['chemical_tank_farm'],
  },
  {
    name: '临江的低层厂房 → 江边码头仓库',
    building: { kind: 'warehouse', levels: 2, heightMeters: 10 },
    context: ctx({ nearRiver: true }),
    expect: ['wharf_warehouse'],
  },
  {
    name: '临江的多层厂房 → 锯齿天窗厂房',
    building: { kind: 'industrial', levels: 5, heightMeters: 20 },
    context: ctx({ nearRiver: true }),
    expect: ['factory_sawtooth'],
  },
  {
    name: '内陆的低层厂房 → 排风塔附房',
    building: { kind: 'industrial', levels: 1, heightMeters: 8 },
    context: ctx({ nearRiver: false }),
    expect: ['vent_stack_annex'],
  },
  {
    name: '内陆的多层厂房 → 老电厂重工厂房',
    building: { kind: 'industrial', levels: 5, heightMeters: 22 },
    context: ctx({ nearRiver: false }),
    expect: ['factory_power_hall'],
  },
  /* ---- 商业：跨度决定形态 ---- */
  {
    name: '高层商业 → 商务裙房 + 塔楼',
    building: { kind: 'commercial', levels: 18, heightMeters: 62 },
    context: ctx(),
    expect: ['podium_tower'],
  },
  {
    name: '沿坡商业多层 → 十八梯式爬坡商住',
    building: { kind: 'retail', levels: 5, heightMeters: 16 },
    context: ctx({ slope: 0.2 }),
    expect: ['stair_terrace'],
  },
  {
    name: '新区商业多层 → 写字楼与新区板楼',
    building: { kind: 'commercial', levels: 8, heightMeters: 26 },
    context: ctx({ slope: 0.02, districtId: 'guanyinqiao' }),
    expect: ['office_slab_tower'],
  },
  {
    name: '历史街区的银行 → 抗战金融街老银行',
    building: { kind: 'commercial', levels: 5, heightMeters: 21 },
    context: ctx({ nearHistoricCore: true }),
    expect: ['war_deco_bank'],
  },
  {
    name: '历史街区的老铺面 → 磁器口式老铺面',
    building: { kind: 'retail', levels: 2, heightMeters: 7 },
    context: ctx({ nearHistoricCore: true }),
    expect: ['ciqikou_old_shop'],
  },
  {
    name: '超大跨低层商业 → 家居卖场大跨馆',
    building: { kind: 'retail', levels: 2, heightMeters: 12 },
    context: ctx({ width: 70, depth: 40, area: 2800 }),
    expect: ['furniture_mall'],
  },
  {
    name: '大跨低层商业 → 朝天门式批发市场',
    building: { kind: 'commercial', levels: 2, heightMeters: 9 },
    context: ctx({ width: 50, depth: 26, area: 1300 }),
    expect: ['shipbuilding_market'],
  },
  {
    name: '退台式低层市场 → 阶梯式批发市场棚',
    building: { kind: 'retail', levels: 2, heightMeters: 9 },
    context: ctx({ width: 38, depth: 22, area: 836 }),
    expect: ['market_shed_tier'],
  },
  {
    name: '中跨低层商业 → 老市场改造Loft',
    building: { kind: 'retail', levels: 2, heightMeters: 8 },
    context: ctx({ width: 26, depth: 18, area: 468 }),
    expect: ['market_loft'],
  },
  {
    name: '窄面宽低层临街面 → 老街骑楼店面',
    building: { kind: 'retail', levels: 2, heightMeters: 7 },
    context: ctx({ width: 14, depth: 9, area: 126 }),
    expect: ['old_shop_house'],
  },
  {
    name: '高架桥下的商铺 → 桥下商铺',
    building: { kind: 'retail', levels: 2, heightMeters: 7 },
    context: ctx({ elevatedRoad: true, width: 20, depth: 12, area: 240 }),
    expect: ['overpass_shop'],
  },
  /* ---- 崖坡与临水 ---- */
  {
    name: '崖上多层 → 峡谷退台住宅',
    building: { kind: 'house', levels: 8, heightMeters: 24 },
    context: ctx({ slope: 0.62, nearRiver: true, onSteepSlope: true, groundRelief: 22 }),
    expect: ['warp_house'],
  },
  {
    name: '贴崖低层 → 洪崖洞式吊脚楼群',
    building: { kind: 'house', levels: 2, heightMeters: 6 },
    context: ctx({ slope: 0.5, nearRiver: true, onSteepSlope: true, width: 12, depth: 10 }),
    expect: ['hongyadong_stilt'],
  },
  {
    name: '南山的坡地独栋 → 南山式坡地独栋住宅',
    building: { kind: 'house', levels: 3, heightMeters: 10 },
    context: ctx({ districtId: 'nanshan', slope: 0.35, nearRiver: false, onSteepSlope: true }),
    expect: ['nanshan_hill_villa'],
  },
  {
    name: '其它坡地的独栋 → 南山式坡地别墅',
    building: { kind: 'house', levels: 3, heightMeters: 10 },
    context: ctx({ districtId: 'jiulongpo', slope: 0.35, nearRiver: false, onSteepSlope: true }),
    expect: ['villa_hillside'],
  },
  {
    name: '梯坎边的小农居 → 梯坎边农舍',
    building: { kind: 'house', levels: 2, heightMeters: 6 },
    context: ctx({ districtId: 'yuzhong', slope: 0.3, nearRiver: false, width: 14, depth: 12 }),
    expect: ['terrace_farmhouse'],
  },
  {
    name: '贴水的老宅 → 吊脚楼',
    building: { kind: 'house', levels: 3, heightMeters: 9 },
    context: ctx({ nearWaterEdge: true, width: 12, depth: 10 }),
    expect: ['stilt_house'],
  },
  {
    name: '坡地切填方 → 斜坡挡土墙住宅',
    building: { kind: 'residential', levels: 6, heightMeters: 18 },
    context: ctx({ slope: 0.4, onSteepSlope: true, groundRelief: 12 }),
    expect: ['jiaochao_dam'],
  },
  /* ---- 低层大跨：靠形态分流 ---- */
  {
    name: '临江的低层大跨 → 码头趸船式临江吊脚',
    building: { kind: 'yes', levels: 2, heightMeters: 8 },
    context: ctx({ nearRiver: true, width: 44, depth: 26, area: 1144 }),
    expect: ['tanjin_dock_stilt'],
  },
  {
    name: '轨道沿线的低层大跨 → 轻轨车辆段',
    building: { kind: 'yes', levels: 2, heightMeters: 9 },
    context: ctx({ distanceToRail: 40, width: 44, depth: 26, area: 1144 }),
    expect: ['monorail_depot'],
  },
  {
    name: '坡坎上的低层大跨 → 坡坎棚架小市场',
    building: { kind: 'yes', levels: 2, heightMeters: 8 },
    context: ctx({ slope: 0.25, width: 44, depth: 26, area: 1144 }),
    expect: ['slope_canopy_market'],
  },
  {
    name: '平地上的低层大跨 → 阶梯式批发市场棚',
    building: { kind: 'yes', levels: 2, heightMeters: 9 },
    context: ctx({ slope: 0.02, width: 44, depth: 26, area: 1144 }),
    expect: ['market_shed_tier'],
  },
  {
    name: '临江的窄面宽低层 → 滨江观景平台',
    building: { kind: 'yes', levels: 2, heightMeters: 7 },
    context: ctx({ nearRiver: true, width: 16, depth: 12, area: 192 }),
    expect: ['riverside_apron'],
  },
  /* ---- 轨道与社区 ---- */
  {
    name: '轨道沿线的多层 → 铁路职工单身宿舍',
    building: { kind: 'yes', levels: 5, heightMeters: 15 },
    context: ctx({ distanceToRail: 30, width: 30, depth: 16, area: 480 }),
    expect: ['rail_worker_slab'],
  },
  {
    name: '沿江的防洪泵房 → 沿江防洪泵站',
    building: { kind: 'service', levels: 1, heightMeters: 5 },
    context: ctx({ nearFloodPlain: true, nearWaterEdge: true, width: 12, depth: 9 }),
    expect: ['flood_control_pump'],
  },
  {
    name: '公园边的社区用房 → 坡地社区服务中心',
    building: { kind: 'yes', levels: 3, heightMeters: 10 },
    context: ctx({ nearPark: true, width: 20, depth: 14, area: 280 }),
    expect: ['community_service'],
  },
  /* ---- 住宅：跨度决定形态 ---- */
  {
    name: '坡地民居 → 叠翠式坡地民居',
    building: { kind: 'residential', levels: 4, heightMeters: 12 },
    context: ctx({ slope: 0.22, onSteepSlope: false }),
    expect: ['stacked_terrace'],
  },
  {
    name: '历史街区的低层 → 十八梯式爬坡老街店面',
    building: { kind: 'yes', levels: 2, heightMeters: 7 },
    context: ctx({ nearHistoricCore: true, width: 16, depth: 12, area: 192 }),
    expect: ['shibati_row'],
  },
  {
    name: '窄面宽高层 → 老筒子楼',
    building: { kind: 'residential', levels: 12, heightMeters: 36 },
    context: ctx({ width: 12, depth: 44, area: 528 }),
    expect: ['tube_apartment'],
  },
  {
    name: '渝中老城的高层 → 老筒子楼',
    building: { kind: 'yes', levels: 10, heightMeters: 30 },
    context: ctx({ districtId: 'yuzhong', width: 30, depth: 20 }),
    expect: ['tube_apartment'],
  },
  {
    name: '新区的高层 → 规整大底盘住宅',
    building: { kind: 'yes', levels: 10, heightMeters: 30 },
    context: ctx({ districtId: 'guanyinqiao', width: 30, depth: 20 }),
    expect: ['new_town_slab'],
  },
  {
    name: '窄面宽的职工宿舍 → 走廊式住宅',
    building: { kind: 'residential', levels: 5, heightMeters: 15 },
    context: ctx({ width: 12, depth: 30, area: 360 }),
    expect: ['corridor_block'],
  },
  {
    name: '高校区的多层 → 大学宿舍楼',
    building: { kind: 'yes', levels: 5, heightMeters: 15 },
    context: ctx({ districtId: 'shapingba', width: 30, depth: 20, area: 600 }),
    expect: ['university_dorm'],
  },
  {
    name: '老工业区的多层 → 老厂区家属宿舍',
    building: { kind: 'yes', levels: 5, heightMeters: 15 },
    context: ctx({ districtId: 'jiulongpo', width: 30, depth: 20, area: 600 }),
    expect: ['factory_worker_dorm'],
  },
  {
    name: '中等跨度的住宅多层 → 叠翠式坡地民居',
    building: { kind: 'residential', levels: 5, heightMeters: 15 },
    context: ctx({ districtId: 'nanan', width: 28, depth: 20, area: 560 }),
    expect: ['stacked_terrace'],
  },
  {
    name: '无标签的大底盘多层 → 大底盘商住板楼',
    building: { kind: 'yes', levels: 5, heightMeters: 16 },
    context: ctx({ districtId: 'guanyinqiao', width: 44, depth: 26, area: 1144 }),
    expect: ['office_slab_tower'],
  },
  {
    name: '低层的老城联排 → 老城低层联排',
    building: { kind: 'yes', levels: 2, heightMeters: 7 },
    context: ctx({ width: 14, depth: 12, area: 168 }),
    expect: ['old_low_rise'],
  },
];

for (const rule of RULES) {
  const id = pickArchetype(rule.building, rule.context);
  assert.ok(rule.expect.includes(id),
    `${rule.name}：期望 ${rule.expect.join(' / ')}，实际 ${id}`);
}
assert.ok(RULES.length >= 30, `规则用例 ${RULES.length} 条 < 30`);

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
const signatures = new Map();
let maxTris = 0;
for (const [id, arch] of Object.entries(CQ_ARCHETYPES)) {
  const rec = sampleRecord({ levels: arch.levels.max >= 8 ? 8 : Math.min(8, arch.levels.max) });
  const snapshot = JSON.stringify(rec.rings);

  const b1 = makeBuilder();
  const tris = buildArchetypeShell(b1, rec, arch);

  assert.ok(Number.isFinite(tris), `${id}: 返回的三角面数不是数字`);
  assert.ok(tris >= 0 && tris <= 4000, `${id}: 追加三角面数 ${tris} 超出 0~4000`);
  assert.ok(tris <= arch.triangleBudget, `${id}: 追加三角面数 ${tris} 超出该原型的预算 ${arch.triangleBudget}`);
  assert.ok(tris <= 560, `${id}: 追加三角面数 ${tris} 超过单栋 560 的上限`);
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
  // 形态签名：顶点数 + 包围盒，用来比对不同原型确实长得不一样
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const v of b1.verts) {
    x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x);
    z0 = Math.min(z0, v.z); z1 = Math.max(z1, v.z);
    y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y);
  }
  signatures.set(id, `${b1.verts.length}|${(x1 - x0).toFixed(2)}|${(z1 - z0).toFixed(2)}|${(y1 - y0).toFixed(2)}`);
}

// 不同原型必须真的长不一样：几何完全相同的两个原型等于没做原型库
assert.equal(geometry.size, rows.length, '原型 id 有重复');
const seen = new Map();
for (const [id, dump] of geometry) {
  const prior = seen.get(dump);
  assert.ok(prior === undefined, `${id} 与 ${prior} 的几何完全相同（复制粘贴）`);
  seen.set(dump, id);
}

// 形态签名也要两两不同：顶点数与包围盒都一样的原型等于同一个壳
const seenSig = new Map();
for (const [id, sig] of signatures) {
  const prior = seenSig.get(sig);
  assert.ok(prior === undefined, `${id} 与 ${prior} 的形态签名相同（顶点数与包围盒一致）`);
  seenSig.set(sig, id);
}

assert.ok(maxTris <= 560, `单栋追加三角面数峰值 ${maxTris} 过大`);

/* 新增原型必须至少 21 种，且各自的形态签名互不相同 */
const NEW_ARCHETYPES = [
  'shibati_row', 'ciqikou_old_shop', 'old_low_rise', 'tanjin_dock_stilt', 'hongyadong_stilt',
  'slope_canopy_market', 'market_shed_tier', 'furniture_mall', 'flood_control_pump',
  'vault_arcade_shop', 'overpass_shop', 'ramp_podium_mall', 'terrace_farmhouse', 'roof_utility_house',
  'vent_stack_annex', 'market_loft', 'nanshan_hill_villa', 'liziba_cut', 'rail_worker_slab',
  'factory_worker_dorm', 'school_yard_block', 'hospital_podium', 'community_service',
  'office_slab_tower', 'new_town_slab', 'war_deco_bank', 'factory_power_hall', 'chemical_tank_farm',
  'grain_silo', 'subway_entrance', 'cable_car_station', 'monorail_depot', 'airport_hangar', 'riverside_apron',
];
assert.ok(NEW_ARCHETYPES.length >= 21, `新增原型 ${NEW_ARCHETYPES.length} 种 < 21`);
for (const id of NEW_ARCHETYPES) {
  assert.ok(CQ_ARCHETYPES[id], `新增原型 ${id} 不在原型库里`);
  assert.ok(signatures.has(id), `新增原型 ${id} 没有生成几何`);
}
const newSigs = new Set(NEW_ARCHETYPES.map((id) => signatures.get(id)));
assert.equal(newSigs.size, NEW_ARCHETYPES.length, '新增原型之间存在形态签名重复');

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
   5. 选型覆盖度：按真实分布抽样
   ------------------------------------------------------------
   抽样用真实地图里的建筑标签、层数与足迹，外加 8 类地形场景，
   断言：命中原型种类 ≥ 25、单一原型占比 ≤ 22%、兜底 ≤ 15%。
   ============================================================ */
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 8 类地形场景：老城、坡街、南山、新区、高校区、工业带、轨道沿线、机场 */
const SCENARIOS = [
  { slope: 0.08, relief: 4, nearRiver: true, river: 90, above: 12, district: 'yuzhong', rail: 400, steep: false },
  { slope: 0.42, relief: 16, nearRiver: true, river: 140, above: 20, district: 'yuzhong', rail: 500, steep: true },
  { slope: 0.35, relief: 22, nearRiver: false, river: 900, above: 120, district: 'nanshan', rail: 700, steep: true },
  { slope: 0.06, relief: 3, nearRiver: true, river: 400, above: 18, district: 'guanyinqiao', rail: 180, steep: false },
  { slope: 0.10, relief: 6, nearRiver: false, river: 1200, above: 30, district: 'shapingba', rail: 260, steep: false },
  { slope: 0.12, relief: 8, nearRiver: true, river: 160, above: 15, district: 'jiulongpo', rail: 150, steep: false },
  { slope: 0.18, relief: 12, nearRiver: true, river: 260, above: 16, district: 'yuzhong', rail: 12, steep: false },
  { slope: 0.04, relief: 2, nearRiver: false, river: 3000, above: 200, district: 'lianglu', rail: 3000, steep: false },
];

function sampleContext(rnd) {
  const s = SCENARIOS[Math.floor(rnd() * SCENARIOS.length)];
  const riverDist = Math.max(0, s.river + (rnd() - 0.5) * 200);
  return {
    slope: Math.max(0, s.slope + (rnd() - 0.5) * 0.22),
    groundRelief: Math.max(0, s.relief + (rnd() - 0.5) * 8),
    nearRiver: s.nearRiver,
    distanceToRiver: riverDist,
    heightAboveRiver: Math.max(0, s.above + (rnd() - 0.5) * 14),
    districtId: s.district,
    onSteepSlope: s.steep,
    terrace: Math.max(0, Math.round(s.relief + (rnd() - 0.5) * 6)),
    distanceToRail: Math.max(0, s.rail + (rnd() - 0.5) * 120),
    nearWaterEdge: riverDist < 30,
    nearFloodPlain: s.above < 12 && riverDist < 260,
    nearHistoricCore: s.district === 'yuzhong' && riverDist < 300 && rnd() < 0.35,
    nearPark: rnd() < 0.18,
    elevatedRoad: rnd() < 0.12,
    onRidge: s.steep && rnd() < 0.3,
  };
}

function footprintOf(building) {
  const outline = building.outline || [];
  if (outline.length < 3) return { width: 30, depth: 22, area: 660 };
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of outline) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
    z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]);
  }
  if (!Number.isFinite(x0)) return { width: 30, depth: 22, area: 660 };
  return { width: x1 - x0, depth: z1 - z0, area: (x1 - x0) * (z1 - z0) };
}

const REAL_BUILDINGS = MAP_DATA.buildings;
const rnd = lcg(0x5eed1234);
const SAMPLES = 8000;
const hits = new Map();
for (let i = 0; i < SAMPLES; i++) {
  const b = REAL_BUILDINGS[Math.floor(rnd() * REAL_BUILDINGS.length)];
  const footprint = footprintOf(b);
  const id = pickArchetype(
    { kind: b.kind, use: b.use || '', levels: b.levels, heightMeters: b.heightMeters },
    { ...sampleContext(rnd), ...footprint },
  );
  hits.set(id, (hits.get(id) ?? 0) + 1);
}
const total = [...hits.values()].reduce((a, b) => a + b, 0);
const sorted = [...hits.entries()].sort((a, b) => b[1] - a[1]);
const topShare = sorted[0][1] / total;
const fallbackShare = (hits.get('generic_block') ?? 0) / total;
assert.ok(hits.size >= 25, `选型命中的原型种类 ${hits.size} < 25`);
assert.ok(topShare <= 0.22, `单一原型占比 ${(topShare * 100).toFixed(1)}% > 22%（${sorted[0][0]}）`);
assert.ok(fallbackShare <= 0.15, `兜底 generic_block 占比 ${(fallbackShare * 100).toFixed(1)}% > 15%`);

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
console.log(`覆盖度抽样：${SAMPLES} 栋，命中 ${hits.size} 种，单一原型最高 ${(topShare * 100).toFixed(1)}%，兜底 ${(fallbackShare * 100).toFixed(1)}%`);
console.log('PASS _architecturecheck');
