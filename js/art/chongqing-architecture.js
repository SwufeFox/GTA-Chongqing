/* ============================================================
   chongqing-architecture.js — 重庆地域建筑原型库
   ------------------------------------------------------------
   契约：
     · 纯 ES 模块；运行时零网络请求、零外部模型文件。
     · 只依赖项目内模块：./building-material.js 的 FACADE、../core.js 的数学与随机。
     · 随机只能来自 makeRng(seed) 的确定性流，禁止 Math.random / Date.now。
     · 建筑原型 = 重庆特定地理条件下的体量解法，不是通用盒子换贴图：
         江 / 崖 / 坡  →  架空（吊脚）、退台（叠翠、峡谷）、挡墙；
         轨道穿城      →  穿楼、站房；
         码头货运      →  大跨棚架、吊装月台；
         老城密集      →  筒子楼、骑楼、外廊宿舍；
         朝天门商埠    →  大跨批发市场；
         南山独立坡地  →  坡顶独栋 + 平台。

   与 FACADE 的关系：
     贴图数组（DataArrayTexture）只有 FACADE 的 0..9 层，写入 facadeStyle
     的值必须落在这个范围内，否则着色器采样越界。因此本文件不新增贴图层，
     只把「语义角色」映射到已有层（见 CQ_FACADE）：
       木构 / 杉木 → FACADE.brick    （砖红最接近原木色，且自带旧砖肌理）
       素混凝土    → FACADE.plinth   （基座与挡墙通用）
       屋面金属板  → FACADE.metalRoof
       屋面瓦 / 石板 → FACADE.tileRoof
       店面玻璃    → FACADE.glass
     这样主代理把 styleFaces 的结果交给 building-material 的贴图数组时，
     不会出现越界层号，也不会改动 js/art/building-material.js。

   几何约定：Y 向上，X/Z 为水平面，单位米。建筑原型的特征几何只允许
     ① 高于 roofY（屋顶体量）② 向外挑出墙线（雨棚 / 阳台 / 柱廊 / 挡墙）
     ③ 低于 base 的架空柱（吊脚）。原始 record.rings 足迹不被改写。
   ============================================================ */

import { FACADE } from './building-material.js';
import { clamp, lerp, makeRng } from '../core.js';

/* ------------------------------------------------------------
   语义角色 → 贴图层（不新增层，只做映射）
   ------------------------------------------------------------ */
export const CQ_FACADE = Object.freeze({
  timber: FACADE.brick,
  concrete: FACADE.plinth,
  deck: FACADE.concreteRoof,
  metal: FACADE.metalRoof,
  tile: FACADE.tileRoof,
  glass: FACADE.glass,
  shopfront: FACADE.shop,
});

/** 贴图层每单位 UV 覆盖的米数：立面层按开间 / 层高，其余按 3 m 平铺 */
const BAY_WIDTH = [2.7, 2.65, 2.9, 3.4, 2.65, 3.75];

/* ============================================================
   建筑形态库（体量母题）：原型引用 form 取得体量基线
   ============================================================ */
export const CQ_URBAN_FORMS = Object.freeze({
  pier_house: {
    name: '架空干栏式',
    massing: '底层架空，正身离地成干栏',
    terraces: 0,
    roof: 'pitched',
    podium: 0,
    note: '临水临崖的老宅解法：把一层让给江水与地形。',
  },
  slope_stepped: {
    name: '顺坡退台式',
    massing: '顺等高线一层一台，屋顶层层错落',
    terraces: 3,
    roof: 'stepped',
    podium: 0,
    note: '两江之间坡地无平土，只能把房子拆成一叠台地。',
  },
  narrow_slab: {
    name: '狭长板式',
    massing: '窄面宽、长进深，贴街布置',
    terraces: 0,
    roof: 'tank',
    podium: 0,
    note: '渝中老城地块窄而深，板楼是唯一放得下的住宅。',
  },
  corridor_slab: {
    name: '外廊板式',
    massing: '长边连续外廊，端头楼梯间',
    terraces: 0,
    roof: 'tank',
    podium: 0,
    note: '职工宿舍与家属楼的典型平面：一条廊串起所有房间。',
  },
  stacked_mixed: {
    name: '底商叠住宅',
    massing: '下部台阶式底商，上部住宅体量',
    terraces: 2,
    roof: 'flat',
    podium: 0,
    note: '十八梯一类的爬坡街：下面做生意，上面住人。',
  },
  market_shed: {
    name: '大跨棚架',
    massing: '密柱网支撑的大跨度低层空间',
    terraces: 0,
    roof: 'shed',
    podium: 0,
    note: '朝天门商埠的仓储与批发：大跨、无隔墙、货棚叠加。',
  },
  tower_on_podium: {
    name: '裙房加塔楼',
    massing: '底裙房占满地块，塔楼收进',
    terraces: 0,
    roof: 'crown',
    podium: 1,
    note: '商住综合体：裙房吃住沿街商业，塔楼回收容积率。',
  },
  arcade_shop: {
    name: '骑楼柱廊',
    massing: '一层外廊柱廊，上部住宅',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '老街不设退界，人行道被廊柱占住，遮雨又遮阳。',
  },
  retaining_terrace: {
    name: '挡墙退台',
    massing: '底部大挡墙托住上部退台',
    terraces: 3,
    roof: 'flat',
    podium: 0,
    note: '坡地切方填方代价高，索性把挡墙做成房子的一部分。',
  },
  canyon_terrace: {
    name: '峡谷退台',
    massing: '贴崖层层挑出，平面逐层放大',
    terraces: 4,
    roof: 'flat',
    podium: 0,
    note: '崖面没有平地，房子只能朝峡谷里探出去。',
  },
  sawtooth_shed: {
    name: '锯齿天窗厂房',
    massing: '单层大跨，锯齿屋架采光',
    terraces: 0,
    roof: 'sawtooth',
    podium: 0,
    note: '重庆雾多、日照少，老厂房用锯齿顶抢天光。',
  },
  hillside_villa: {
    name: '坡地独栋',
    massing: '独栋 + 平台，坡顶',
    terraces: 1,
    roof: 'hip',
    podium: 0,
    note: '南山别墅：顺山势摆，屋顶用坡顶而不是平顶。',
  },
  ramp_parking: {
    name: '坡道车库',
    massing: '开敞楼层 + 侧向坡道',
    terraces: 0,
    roof: 'canopy',
    podium: 0,
    note: '山城平地稀缺，车库靠斜坡消化高差。',
  },
  rail_overpass: {
    name: '轨道穿楼',
    massing: '底部架空成门洞，上部塔楼',
    terraces: 0,
    roof: 'crown',
    podium: 0,
    note: '李子坝式的城市奇观：轨道从楼里穿过去。',
  },
  station_shell: {
    name: '站房壳体',
    massing: '大跨入口 + 出入口雨棚',
    terraces: 0,
    roof: 'vault',
    podium: 0,
    note: '轨道站房人流集中，入口必须给足跨度与遮盖。',
  },
  wharf_shed: {
    name: '码头货棚',
    massing: '沿江月台 + 吊装柱 + 屋面吊梁',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '江岸货运：装卸面必须朝江，吊车梁走在屋面上。',
  },
  plain_slab: {
    name: '普通板式',
    massing: '规则板楼，无地域特征时的兜底',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '没有明显地理信号的楼，只能给一个不添乱的常规体量。',
  },
});

/* ============================================================
   原型库
   ------------------------------------------------------------
   每个原型的字段：
     volume      体量策略（退缩 / 退台层数 / 出挑方向与距离 / 架空净高）
     roof        屋顶形式（平顶 / 坡顶 / 锯齿 / 女儿墙 / 水箱间）
     facade      立面分格（窗洞密度、开间、窗带位置）
     ground      底层处理（架空 / 骑楼 / 店面 / 挡墙）
     attachments 附属构件（空调机位、防盗网、雨棚、晾衣杆、水箱、天线、遮阳篷）
     levels      层高与层数偏移
   ============================================================ */
export const CQ_ARCHETYPES = Object.freeze({
  /* ---------------- 江岸 / 陡坡老宅 ---------------- */
  stilt_house: {
    id: 'stilt_house',
    name: '吊脚楼',
    region: '江岸、陡坡老宅',
    form: 'pier_house',
    summary: '底层架空成干栏、临崖一面出挑的木构或砖混老宅。',
    rule: '重庆江岸坡陡水涨，老宅把一层架空成干栏，正身悬在崖口之上。',
    volume: {
      strategy: '架空干栏 + 临崖悬挑',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'river', distance: 0.95, fromFloor: 0 },
      baseClearance: 2.6,
      description: '底层离地 2.4~3.0 m 架空成干栏，正身不落地；干栏板自墙线外挑约 0.9 m。',
    },
    roof: { form: 'pitched', pitch: 0.32, overhang: 0.85, parapet: 0, tank: false, description: '双坡瓦顶，出檐深，压在干栏上。' },
    facade: { style: FACADE.apartment, density: 0.62, bayWidth: 2.4, windowRows: 'per-floor', sill: 0.95, glassBand: false, description: '小窗密、深窗套，木板墙。' },
    ground: { mode: 'stilt', height: 2.6, openRatio: 0.75, description: '底层架空成干栏，前排木柱，柱间无墙。' },
    attachments: [
      { kind: 'ac_unit', count: 2, spacing: 3.2, size: [0.78, 0.5, 0.34], description: '窗下外挂空调机位。' },
      { kind: 'dryrack', count: 2, spacing: 4.0, size: [1.8, 0.06, 0.06], description: '干栏上的晾衣杆。' },
      { kind: 'stair', count: 1, description: '外挂陡梯上下干栏。' },
    ],
    levels: { floorHeight: 2.9, offset: 0, min: 1, max: 4 },
    triangleBudget: 240,
  },

  stacked_terrace: {
    id: 'stacked_terrace',
    name: '叠翠式坡地民居',
    region: '两江之间坡地聚落',
    form: 'slope_stepped',
    summary: '顺等高线一户叠一户、屋顶层层错落的坡地民居。',
    rule: '坡地上没有平地可挖，一户压一户地叠上去是最省工的做法。',
    volume: {
      strategy: '顺坡退台 + 层层出檐',
      inset: 0.6,
      terraceLevels: 3,
      terraceInset: 1.4,
      terraceRise: 3.1,
      cantilever: { side: 'street', distance: 0.8, fromFloor: 1 },
      baseClearance: 0,
      description: '每层退台进深 1.4 m、抬升 3.1 m，层间挑檐压到 0.8 m。',
    },
    roof: { form: 'stepped', pitch: 0, overhang: 0.8, parapet: 0.45, tank: true, description: '两段退台屋顶错落，檐口低矮，各台面设水箱间。' },
    facade: { style: FACADE.apartment, density: 0.58, bayWidth: 2.5, windowRows: 'per-floor', sill: 0.9, glassBand: false, description: '小窗、浅阳台，逐层错位。' },
    ground: { mode: 'shop', height: 3.2, openRatio: 0.3, description: '底层沿街开门面，后侧为自建披屋。' },
    attachments: [
      { kind: 'dryrack', count: 3, spacing: 3.6, size: [2.0, 0.06, 0.06], description: '退台上的晾衣杆。' },
      { kind: 'ac_unit', count: 3, spacing: 3.0, size: [0.78, 0.5, 0.34], description: '外挂空调机位。' },
      { kind: 'tank', count: 1, description: '屋顶水箱与水箱间。' },
    ],
    levels: { floorHeight: 3.1, offset: 0, min: 2, max: 7 },
    triangleBudget: 200,
  },

  warp_house: {
    id: 'warp_house',
    name: '峡谷退台住宅',
    region: '两江峡谷崖面',
    form: 'canyon_terrace',
    summary: '贴崖面退台、层层朝峡谷挑出的住宅。',
    rule: '崖面没有可用的平地盘，住宅只能一级级朝峡谷探出去。',
    volume: {
      strategy: '逐层放大挑出',
      inset: 0,
      terraceLevels: 4,
      terraceInset: 0,
      terraceRise: 3.0,
      cantilever: { side: 'canyon', distance: 1.7, fromFloor: 0 },
      baseClearance: 0,
      description: '自二层起每层向外挑出 0.4 m，最多挑到 1.7 m。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.4, parapet: 0.9, tank: true, description: '平顶带高女儿墙，屋面设水箱。' },
    facade: { style: FACADE.glass, density: 0.78, bayWidth: 2.8, windowRows: 'per-floor', sill: 0.35, glassBand: false, description: '大落地窗 + 阳台门，视野朝江。' },
    ground: { mode: 'retaining', height: 3.0, openRatio: 0.15, description: '底部为挡墙基座，住宅层直接压在挡墙上。' },
    attachments: [
      { kind: 'balcony', count: 4, spacing: 3.4, size: [1.7, 0.9, 0.06], description: '悬挑阳台与栏杆。' },
      { kind: 'grille', count: 2, spacing: 4.2, description: '阳台防盗网。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 3, max: 12 },
    triangleBudget: 230,
  },

  jiaochao_dam: {
    id: 'jiaochao_dam',
    name: '斜坡挡土墙住宅',
    region: '坡地切填方',
    form: 'retaining_terrace',
    summary: '底部用大挡墙托住上部退台的房子。',
    rule: '坡地切方填方代价高，重庆干脆把挡墙砌成房子的一部分。',
    volume: {
      strategy: '斜坡挡墙 + 上部退台',
      inset: 0.4,
      terraceLevels: 3,
      terraceInset: 0.9,
      terraceRise: 3.0,
      cantilever: { side: 'street', distance: 0.6, fromFloor: 1 },
      baseClearance: 0,
      description: '挡墙自下而上收分（底 1.5 m 厚 → 顶 0.25 m），上部每层退台 0.9 m。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.5, parapet: 0.6, tank: true, description: '平顶带矮女儿墙，屋面水箱间。' },
    facade: { style: FACADE.apartment, density: 0.55, bayWidth: 2.6, windowRows: 'per-floor', sill: 0.95, glassBand: false, description: '规整小窗，窗台统一。' },
    ground: { mode: 'retaining', height: 3.4, openRatio: 0.1, description: '整面挡墙，几乎不开洞。' },
    attachments: [
      { kind: 'balcony', count: 3, spacing: 3.6, size: [1.2, 0.9, 0.06], description: '退台上的挑出阳台。' },
      { kind: 'ac_unit', count: 2, spacing: 3.2, size: [0.78, 0.5, 0.34], description: '外挂空调机位。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 4, max: 12 },
    triangleBudget: 160,
  },

  villa_hillside: {
    id: 'villa_hillside',
    name: '南山式坡地别墅',
    region: '南山、江北山麓',
    form: 'hillside_villa',
    summary: '顺山势摆的独栋，坡顶加观景平台。',
    rule: '南山一带坡地连片，别墅顺着等高线摆，用坡顶而非平顶排水。',
    volume: {
      strategy: '独栋顺坡 + 平台外挑',
      inset: 0.5,
      terraceLevels: 1,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'view', distance: 2.2, fromFloor: 0 },
      baseClearance: 0.3,
      description: '首层退到台地内，二层向观景面外挑 2.2 m 形成平台。',
    },
    roof: { form: 'hip', pitch: 0.36, overhang: 0.7, parapet: 0, tank: false, description: '四坡瓦顶，坡度大以排雾水。' },
    facade: { style: FACADE.glass, density: 0.72, bayWidth: 3.0, windowRows: 'per-floor', sill: 0.25, glassBand: false, description: '落地窗为主，贴观景面开大窗。' },
    ground: { mode: 'platform', height: 0.4, openRatio: 0.4, description: '底层是架高的平台与柱，坡地填土很少。' },
    attachments: [
      { kind: 'balcony', count: 1, spacing: 6, size: [2.2, 0.95, 0.06], description: '观景平台与栏杆。' },
      { kind: 'canopy', count: 1, description: '入口雨棚。' },
      { kind: 'grille', count: 1, description: '首层防盗网。' },
    ],
    levels: { floorHeight: 3.2, offset: 0, min: 2, max: 4 },
    triangleBudget: 130,
  },

  /* ---------------- 老城密集区 ---------------- */
  tube_apartment: {
    id: 'tube_apartment',
    name: '老筒子楼',
    region: '渝中、沙坪坝老公房',
    form: 'narrow_slab',
    summary: '狭长板式、层高密、外挂走廊与楼梯间的老公房。',
    rule: '渝中地块窄而深，板楼是唯一放得下的住宅，房间全靠外挂走廊串。',
    volume: {
      strategy: '窄面宽长进深板楼',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'corridor', distance: 1.35, fromFloor: 1 },
      baseClearance: 0,
      description: '面宽 9~14 m、进深 30~45 m，外挂走廊占掉一长边。',
    },
    roof: { form: 'tank', pitch: 0, overhang: 0.3, parapet: 0.5, tank: true, description: '平顶带水箱间与天线。' },
    facade: { style: FACADE.apartment, density: 0.85, bayWidth: 2.35, windowRows: 'per-floor', sill: 1.05, glassBand: false, description: '小窗极密、窗台高，外墙贴白色涂料。' },
    ground: { mode: 'shop', height: 3.0, openRatio: 0.25, description: '底层半层住半层开店，或整层做成仓库。' },
    attachments: [
      { kind: 'corridor', count: 1, description: '外挂走廊与栏杆。' },
      { kind: 'stair_core', count: 1, description: '端头外挂楼梯间。' },
      { kind: 'ac_unit', count: 4, spacing: 2.8, size: [0.78, 0.5, 0.34], description: '窗外密排空调机位。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
      { kind: 'antenna', count: 1, description: '屋顶天线。' },
    ],
    levels: { floorHeight: 2.85, offset: 0, min: 5, max: 14 },
    triangleBudget: 240,
  },

  corridor_block: {
    id: 'corridor_block',
    name: '走廊式住宅',
    region: '职工宿舍、家属院',
    form: 'corridor_slab',
    summary: '长边连续外廊、层层相通的工人宿舍。',
    rule: '重庆湿热，走廊式布局让每间房都能通风对流，也省掉内走廊。',
    volume: {
      strategy: '长边连续外廊',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'corridor', distance: 1.6, fromFloor: 0 },
      baseClearance: 0,
      description: '外廊沿长边通长布置，层间由短梯连通。',
    },
    roof: { form: 'tank', pitch: 0, overhang: 0.35, parapet: 0.45, tank: true, description: '平顶，设水箱与晒台。' },
    facade: { style: FACADE.plaster, density: 0.7, bayWidth: 2.5, windowRows: 'per-floor', sill: 1.0, glassBand: false, description: '等距小窗，墙裙刷深色。' },
    ground: { mode: 'open', height: 3.0, openRatio: 0.4, description: '底层架空成敞厅，堆杂物与自行车。' },
    attachments: [
      { kind: 'corridor', count: 1, description: '连续外廊与廊柱。' },
      { kind: 'dryrack', count: 2, spacing: 5.0, size: [2.4, 0.06, 0.06], description: '走廊晾衣杆。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
      { kind: 'canopy', count: 1, description: '楼梯间雨棚。' },
    ],
    levels: { floorHeight: 2.9, offset: 0, min: 4, max: 8 },
    triangleBudget: 420,
  },

  old_shop_house: {
    id: 'old_shop_house',
    name: '老街骑楼店面',
    region: '十八梯、磁器口老街',
    form: 'arcade_shop',
    summary: '一层骑楼外廊、柱廊在上，住宅在上的老街房子。',
    rule: '老街不设退界，人行道被廊柱占住，既遮雨也遮阳。',
    volume: {
      strategy: '一层通廊柱廊',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 2.2, fromFloor: 0 },
      baseClearance: 3.0,
      description: '一层沿街挑出 2.2 m 成骑楼，柱列间距 3 m。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.4, parapet: 0.6, tank: true, description: '平顶带女儿墙，晒台与水箱。' },
    facade: { style: FACADE.shop, density: 0.45, bayWidth: 3.0, windowRows: 'ground', sill: 0.4, glassBand: false, description: '底层通长店招与玻璃门，二层小窗。' },
    ground: { mode: 'arcade', height: 3.0, openRatio: 0.6, description: '骑楼廊下无墙，柱间是店门与货摊。' },
    attachments: [
      { kind: 'arcade', count: 1, description: '骑楼柱廊与廊顶。' },
      { kind: 'awning', count: 3, spacing: 3.0, description: '店前遮阳篷。' },
      { kind: 'grille', count: 2, spacing: 3.6, description: '二层防盗网。' },
      { kind: 'dryrack', count: 1, spacing: 4.0, size: [2.0, 0.06, 0.06], description: '晾衣杆。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 2, max: 5 },
    triangleBudget: 340,
  },

  stair_terrace: {
    id: 'stair_terrace',
    name: '十八梯式爬坡商住',
    region: '十八梯、沿坡商业街',
    form: 'stacked_mixed',
    summary: '沿坡就势的台阶式底商 + 上部住宅。',
    rule: '坡街的地面本身就是台阶，底商只能一级级跟着坡走。',
    volume: {
      strategy: '台阶式底商 + 上部住宅',
      inset: 0.2,
      terraceLevels: 2,
      terraceInset: 0.8,
      terraceRise: 3.2,
      cantilever: { side: 'street', distance: 1.4, fromFloor: 0 },
      baseClearance: 0,
      description: '底商按 1.6 m 一级台阶跌落，上部住宅体量规整。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.4, parapet: 0.5, tank: true, description: '平顶带晒台。' },
    facade: { style: FACADE.shop, density: 0.5, bayWidth: 3.2, windowRows: 'ground', sill: 0.5, glassBand: false, description: '底层连续店招，上部住宅小窗。' },
    ground: { mode: 'shop', height: 3.2, openRatio: 0.45, description: '沿坡跌落的店面，级级带雨篷。' },
    attachments: [
      { kind: 'steps', count: 5, description: '跌落台阶式店面基座。' },
      { kind: 'awning', count: 5, spacing: 3.0, description: '逐级遮阳篷。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 3.2, offset: 0, min: 3, max: 9 },
    triangleBudget: 160,
  },

  /* ---------------- 商埠与产业 ---------------- */
  shipbuilding_market: {
    id: 'shipbuilding_market',
    name: '朝天门式批发市场',
    region: '朝天门、果园港市场',
    form: 'market_shed',
    summary: '大跨度低层、密集柱网、多层货棚与卷帘门。',
    rule: '朝天门商埠货多地少，只能用大跨无隔墙的棚架堆货。',
    volume: {
      strategy: '密柱网大跨棚架',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 1.3, fromFloor: 0 },
      baseClearance: 4.6,
      description: '柱网 3×6 m，净高 4.6 m 以上，二层再搭一层货棚。',
    },
    roof: { form: 'shed', pitch: 0.06, overhang: 0.6, parapet: 0, tank: false, description: '双坡轻钢屋面，第二层为货棚。' },
    facade: { style: FACADE.workshop, density: 0.3, bayWidth: 3.75, windowRows: 'high-band', sill: 3.2, glassBand: true, description: '高窗带在上，墙裙大面积封堵。' },
    ground: { mode: 'shop', height: 4.6, openRatio: 0.7, description: '底层通长卷帘门，白天全开做批发。' },
    attachments: [
      { kind: 'columns', count: 8, spacing: 3.2, description: '外围密柱。' },
      { kind: 'shutter', count: 4, spacing: 4.5, description: '卷帘门与门框。' },
      { kind: 'canopy', count: 1, description: '沿街雨棚。' },
      { kind: 'shed', count: 1, description: '二层货棚。' },
    ],
    levels: { floorHeight: 4.6, offset: 0, min: 1, max: 3 },
    triangleBudget: 560,
  },

  factory_sawtooth: {
    id: 'factory_sawtooth',
    name: '老厂房锯齿形天窗',
    region: '江北、南岸老厂区',
    form: 'sawtooth_shed',
    summary: '单层大跨、锯齿形天窗屋面的老厂房。',
    rule: '重庆雾多日照少，老厂房用朝北的锯齿天窗抢天光。',
    volume: {
      strategy: '单层大跨 + 锯齿屋架',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 0.6, fromFloor: 0 },
      baseClearance: 0,
      description: '柱距 6 m，锯齿沿进深方向排布。',
    },
    roof: { form: 'sawtooth', pitch: 0, overhang: 0.3, parapet: 0, tank: false, description: '锯齿天窗，竖直玻璃面朝北。' },
    facade: { style: FACADE.workshop, density: 0.35, bayWidth: 3.75, windowRows: 'high-band', sill: 2.8, glassBand: true, description: '高窗带，墙裙厚实。' },
    ground: { mode: 'open', height: 6.0, openRatio: 0.2, description: '底层大门洞装卸，侧面高窗。' },
    attachments: [
      { kind: 'sawtooth', count: 4, description: '锯齿天窗。' },
      { kind: 'shutter', count: 2, spacing: 6.0, description: '装卸卷帘门。' },
      { kind: 'vent', count: 2, description: '屋面通风帽。' },
    ],
    levels: { floorHeight: 6.0, offset: 0, min: 1, max: 2 },
    triangleBudget: 140,
  },

  wharf_warehouse: {
    id: 'wharf_warehouse',
    name: '江边码头仓库',
    region: '朝天门、寸滩、果园港',
    form: 'wharf_shed',
    summary: '沿江装卸月台、吊装柱与屋面吊车梁的仓库。',
    rule: '货要直接上船，装卸面必须朝江，吊车梁只能走在屋面上。',
    volume: {
      strategy: '沿江月台 + 吊装柱',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'river', distance: 2.5, fromFloor: 0 },
      baseClearance: 1.1,
      description: '沿江一侧挑出 2.5 m 作装卸月台，台口高 1.1 m。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.5, parapet: 0.4, tank: false, description: '平顶，屋面走吊车梁。' },
    facade: { style: FACADE.workshop, density: 0.3, bayWidth: 3.75, windowRows: 'high-band', sill: 3.0, glassBand: true, description: '高窗带 + 装卸洞口。' },
    ground: { mode: 'platform', height: 1.1, openRatio: 0.35, description: '底层是月台，货直接从车上卸到船。' },
    attachments: [
      { kind: 'platform', count: 1, description: '装卸月台。' },
      { kind: 'crane', count: 1, description: '屋面吊车梁与吊装柱。' },
      { kind: 'shutter', count: 3, spacing: 5.0, description: '装卸卷帘门。' },
    ],
    levels: { floorHeight: 5.0, offset: 0, min: 1, max: 3 },
    triangleBudget: 170,
  },

  /* ---------------- 轨道与交通 ---------------- */
  rail_through: {
    id: 'rail_through',
    name: '轻轨穿楼',
    region: '李子坝式轨道穿楼',
    form: 'rail_overpass',
    summary: '底部架空让轨道穿过，上部起塔楼。',
    rule: '轨道从建筑中间穿过，李子坝把这段轨道直接编进了楼里。',
    volume: {
      strategy: '底部架空成门洞 + 上部塔楼',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'rail', distance: 0.8, fromFloor: 0 },
      baseClearance: 9.0,
      description: '轨道面上下留出门洞，上部塔楼自门洞之上起算。',
    },
    roof: { form: 'crown', pitch: 0, overhang: 0.4, parapet: 1.2, tank: true, description: '塔楼顶部收分出檐与女儿墙。' },
    facade: { style: FACADE.glass, density: 0.7, bayWidth: 2.65, windowRows: 'per-floor', sill: 0.6, glassBand: false, description: '塔身玻璃幕墙，门洞段用实墙。' },
    ground: { mode: 'portal', height: 9.0, openRatio: 0.6, description: '门洞完全掏空给轨道，两侧为实墙墩。' },
    attachments: [
      { kind: 'portal', count: 1, description: '轨道门洞与门楣。' },
      { kind: 'tower', count: 1, description: '上部塔楼体量。' },
      { kind: 'tank', count: 1, description: '塔楼水箱间。' },
    ],
    levels: { floorHeight: 3.1, offset: 4, min: 8, max: 26 },
    triangleBudget: 140,
  },

  metro_station: {
    id: 'metro_station',
    name: '轨道站房',
    region: '轨道出入口与站房',
    form: 'station_shell',
    summary: '大跨入口加出入口雨棚的站房。',
    rule: '轨道站人流集中，入口必须给足跨度，人在雨里等车更受不了。',
    volume: {
      strategy: '大跨入口壳体',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 3.4, fromFloor: 0 },
      baseClearance: 5.0,
      description: '入口跨度不小于 12 m，雨棚挑出 3.4 m。',
    },
    roof: { form: 'vault', pitch: 0, overhang: 0.8, parapet: 0, tank: false, description: '浅拱金属壳体，覆盖整个候车区。' },
    facade: { style: FACADE.glass, density: 0.85, bayWidth: 2.65, windowRows: 'per-floor', sill: 0.2, glassBand: false, description: '通高玻璃幕，出入口处最通透。' },
    ground: { mode: 'portal', height: 5.0, openRatio: 0.7, description: '入口整面开敞，雨棚下是集散区。' },
    attachments: [
      { kind: 'canopy', count: 1, description: '出入口雨棚。' },
      { kind: 'vault', count: 1, description: '候车区拱壳。' },
      { kind: 'antenna', count: 1, description: '屋面天线。' },
    ],
    levels: { floorHeight: 4.2, offset: 0, min: 1, max: 4 },
    triangleBudget: 140,
  },

  parking_ramp: {
    id: 'parking_ramp',
    name: '立体车库 / 坡道车库',
    region: '山城停车设施',
    form: 'ramp_parking',
    summary: '开敞楼层加坡道的车库。',
    rule: '山城平地稀缺，车库靠斜坡消化高差，楼层做成开敞的格子。',
    volume: {
      strategy: '开敞楼层 + 侧向坡道',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'ramp', distance: 0.6, fromFloor: 0 },
      baseClearance: 2.6,
      description: '每层净高 2.6 m，坡道沿最长边贴外侧下行。',
    },
    roof: { form: 'canopy', pitch: 0.04, overhang: 0.5, parapet: 0.9, tank: false, description: '顶层是薄雨棚与女儿墙。' },
    facade: { style: FACADE.concreteRoof, density: 0.2, bayWidth: 3.75, windowRows: 'band', sill: 2.4, glassBand: false, description: '横向通长开口，栏板实心。' },
    ground: { mode: 'open', height: 2.6, openRatio: 0.8, description: '底层完全开敞，只有柱与坡道。' },
    attachments: [
      { kind: 'ramp', count: 1, description: '侧向坡道。' },
      { kind: 'guard', count: 3, spacing: 3.0, description: '楼层栏板。' },
      { kind: 'canopy', count: 1, description: '顶层雨棚。' },
    ],
    levels: { floorHeight: 2.6, offset: 0, min: 3, max: 9 },
    triangleBudget: 260,
  },

  /* ---------------- 商住综合体 ---------------- */
  podium_tower: {
    id: 'podium_tower',
    name: '商务裙房 + 塔楼',
    region: '江北嘴、南坪商圈',
    form: 'tower_on_podium',
    summary: '底裙房吃住沿街商业，塔楼收进上部。',
    rule: '商圈地块贵，裙房吃沿街商业，塔楼回收容积率。',
    volume: {
      strategy: '裙房通高 + 塔楼收进',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 0.9, fromFloor: 0 },
      baseClearance: 4.8,
      description: '裙房占满地块并挑出 0.9 m 出挑线脚，塔楼收至 0.5 倍进深。',
    },
    roof: { form: 'crown', pitch: 0, overhang: 0.5, parapet: 1.1, tank: true, description: '塔楼冠部收分出檐，设备层隐藏。' },
    facade: { style: FACADE.glass, density: 0.8, bayWidth: 2.65, windowRows: 'per-floor', sill: 0.4, glassBand: false, description: '裙房通高大玻璃，塔身幕墙。' },
    ground: { mode: 'shop', height: 4.8, openRatio: 0.5, description: '裙房底层是通高店面与门厅。' },
    attachments: [
      { kind: 'tower', count: 1, description: '上部塔楼体量。' },
      { kind: 'canopy', count: 1, description: '裙房挑出线脚与入口雨棚。' },
      { kind: 'tank', count: 1, description: '塔楼水箱间。' },
      { kind: 'antenna', count: 1, description: '塔顶天线。' },
    ],
    levels: { floorHeight: 3.4, offset: 0, min: 10, max: 40 },
    triangleBudget: 150,
  },

  /* ---------------- 兜底 ---------------- */
  generic_block: {
    id: 'generic_block',
    name: '通用板式住宅',
    region: '无明显地域信号时的兜底体量',
    form: 'plain_slab',
    summary: '规则板楼，只做最低限度的女儿墙与设备。',
    rule: '地理信号不足时宁可给常规体量，也不要硬套地域符号。',
    volume: {
      strategy: '规则板楼',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'none', distance: 0, fromFloor: 0 },
      baseClearance: 0,
      description: '不改变体量。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.25, parapet: 0.45, tank: true, description: '平顶带矮女儿墙与水箱间。' },
    facade: { style: FACADE.apartment, density: 0.6, bayWidth: 2.7, windowRows: 'per-floor', sill: 0.9, glassBand: false, description: '常规等距开窗。' },
    ground: { mode: 'shop', height: 3.0, openRatio: 0.25, description: '底层沿街开门面。' },
    attachments: [
      { kind: 'ac_unit', count: 2, spacing: 3.4, size: [0.78, 0.5, 0.34], description: '外挂空调机位。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 1, max: 30 },
    triangleBudget: 90,
  },
});

/* ============================================================
   几何工具
   ------------------------------------------------------------
   环线约定与 realcity.js 一致：外轮廓在 x-z 平面为顺时针（signedArea < 0），
   墙法线取 (-dz, dx)，因此沿环顺序建墙即为朝外。
   ============================================================ */
function signedArea(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    a += (pts[j][0] - pts[0][0]) * (pts[i][1] - pts[0][1])
      - (pts[i][0] - pts[0][0]) * (pts[j][1] - pts[0][1]);
  }
  return a;
}

function ringPoints(ring) {
  const pts = [];
  for (const p of ring || []) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const last = pts[pts.length - 1];
    if (last && last[0] === p[0] && last[1] === p[1]) continue;
    pts.push([p[0], p[1]]);
  }
  if (pts.length > 1) {
    const a = pts[0], b = pts[pts.length - 1];
    if (a[0] === b[0] && a[1] === b[1]) pts.pop();
  }
  return pts;
}

function ensureCW(pts) {
  return signedArea(pts) > 0 ? pts.slice().reverse() : pts;
}

function edgesOf(pts) {
  const out = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) continue;
    out.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], len, ux: dx / len, uz: dz / len, nx: -dz / len, nz: dx / len });
  }
  return out;
}

function boundsOf(pts) {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of pts) {
    if (p[0] < x0) x0 = p[0];
    if (p[0] > x1) x1 = p[0];
    if (p[1] < z0) z0 = p[1];
    if (p[1] > z1) z1 = p[1];
  }
  if (!Number.isFinite(x0)) return { x0: 0, x1: 0, z0: 0, z1: 0 };
  return { x0, x1, z0, z1 };
}

function pointInPolygon(x, z, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], zi = pts[i][1], xj = pts[j][0], zj = pts[j][1];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** 环线偏移：dist > 0 向内，dist < 0 向外；内缩结果会被夹回多边形内部 */
function offsetRing(pts, dist) {
  const n = pts.length;
  if (n < 3) return pts.map((p) => [p[0], p[1]]);
  const ccw = signedArea(pts) > 0;
  let cx = 0, cz = 0;
  for (const p of pts) { cx += p[0]; cz += p[1]; }
  cx /= n; cz /= n;
  const out = [];
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n], cur = pts[i], next = pts[(i + 1) % n];
    const n1 = inwardNormal(prev, cur, ccw);
    const n2 = inwardNormal(cur, next, ccw);
    let bx = n1[0] + n2[0], bz = n1[1] + n2[1];
    const bl = Math.hypot(bx, bz);
    if (bl < 1e-6) { out.push([cur[0], cur[1]]); continue; }
    bx /= bl; bz /= bl;
    const cosHalf = bx * n1[0] + bz * n1[1];
    const m = cosHalf > 0.25 ? dist / cosHalf : dist * 4;
    let px = cur[0] + bx * m, pz = cur[1] + bz * m;
    if (dist > 0 && !pointInPolygon(px, pz, pts)) {
      // 凹角处偏移会跑到外面：沿中心方向二分收回
      let lo = 0, hi = 1;
      for (let k = 0; k < 8; k++) {
        const mid = (lo + hi) / 2;
        const tx = lerp(cur[0], cx, mid), tz = lerp(cur[1], cz, mid);
        if (pointInPolygon(tx, tz, pts)) lo = mid; else hi = mid;
      }
      px = lerp(cur[0], cx, lo); pz = lerp(cur[1], cz, lo);
    }
    out.push([px, pz]);
  }
  return out;
}

function inwardNormal(a, b, ccw) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz) || 1;
  const nx = -dz / len, nz = dx / len;
  return ccw ? [nx, nz] : [-nx, -nz];
}

function pointInTriangle(p, a, b, c) {
  const d1 = (p[0] - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (p[1] - b[1]);
  const d2 = (p[0] - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (p[1] - c[1]);
  const d3 = (p[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (p[1] - a[1]);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** 耳切三角化：返回按入环顺序的三元组（保持输入绕向） */
function earClip(pts) {
  const n = pts.length;
  if (n < 3) return [];
  const ccw = signedArea(pts) > 0;
  const idx = [];
  for (let i = 0; i < n; i++) idx.push(i);
  const faces = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < n * n + 32) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = pts[ia], b = pts[ib], c = pts[ic];
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (ccw ? cross <= 0 : cross >= 0) continue;
      let contains = false;
      for (const j of idx) {
        if (j === ia || j === ib || j === ic) continue;
        if (pointInTriangle(pts[j], a, b, c)) { contains = true; break; }
      }
      if (contains) continue;
      faces.push([ia, ib, ic]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (idx.length === 3) faces.push([idx[0], idx[1], idx[2]]);
  return faces.length === n - 2 ? faces : [];
}

/* ------------------------------------------------------------
   颜色：sRGB → 线性，与 THREE.Color(hex) 在开启色彩管理时一致
   ------------------------------------------------------------ */
function lin(hex) {
  const n = parseInt(hex.slice(1), 16);
  const conv = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return [conv(((n >> 16) & 255) / 255), conv(((n >> 8) & 255) / 255), conv((n & 255) / 255)];
}

const COL = {
  concrete: lin('#9d9a90'),
  concreteDark: lin('#6c6a63'),
  timber: lin('#8a6440'),
  timberDark: lin('#5d4029'),
  tile: lin('#6a6862'),
  metal: lin('#8f9895'),
  rust: lin('#8a6046'),
  glass: lin('#7e97a4'),
  awning: lin('#8c5b48'),
  awningGreen: lin('#4e6a52'),
  grille: lin('#585b56'),
  paint: lin('#cfc7b4'),
  tank: lin('#9aa39c'),
};

const WALL_TINTS = ['#e6dfd3', '#d8d2c7', '#cdd9d7', '#ded8c9', '#e2d9cc', '#eae8e4'];

/* ------------------------------------------------------------
   发射原语
   ------------------------------------------------------------ */
function uvScales(style, floorHeight) {
  if (style <= FACADE.workshop) return { u: BAY_WIDTH[style] || 2.7, v: floorHeight };
  return { u: 3, v: 3 };
}

/** 一段墙（外法线已给） */
function emitWall(ctx, e, y0, y1, style, color, u0, u1) {
  const { builder } = ctx;
  const s = uvScales(style, ctx.floorHeight);
  const v0 = (y0 - ctx.base) / s.v, v1 = (y1 - ctx.base) / s.v;
  const first = builder.count;
  builder.vertex(e.ax, y0, e.az, e.nx, 0, e.nz, u0, v0, color);
  builder.vertex(e.bx, y0, e.bz, e.nx, 0, e.nz, u1, v0, color);
  builder.vertex(e.bx, y1, e.bz, e.nx, 0, e.nz, u1, v1, color);
  builder.vertex(e.ax, y1, e.az, e.nx, 0, e.nz, u0, v1, color);
  builder.quad(first, first + 1, first + 2, first + 3);
  builder.styleFaces(first, style);
  return 2;
}

/** 沿整圈外墙贴一条水平带（墙裙、线脚、挑檐） */
function ringBand(ctx, y0, y1, style, color) {
  const s = uvScales(style, ctx.floorHeight);
  let tris = 0, u = 0;
  for (const e of ctx.edges) {
    tris += emitWall(ctx, e, y0, y1, style, color, u, u + e.len / s.u);
    u += e.len / s.u;
  }
  return tris;
}

/**
 * 外挑带：自墙线向外挑出 out 的水平板 + 外侧立面。
 * 用逐边法线外推，凹角也不会自交。
 */
function projectingBand(ctx, y0, y1, out, style, color) {
  const { builder } = ctx;
  const s = uvScales(style, ctx.floorHeight);
  let tris = 0, u = 0;
  for (const e of ctx.edges) {
    const ox = e.nx * out, oz = e.nz * out;
    const ax = e.ax + ox, az = e.az + oz, bx = e.bx + ox, bz = e.bz + oz;
    const u1 = u + e.len / s.u;
    const first = builder.count;
    // 外侧立面
    builder.vertex(ax, y0, az, e.nx, 0, e.nz, u, 0, color);
    builder.vertex(bx, y0, bz, e.nx, 0, e.nz, u1, 0, color);
    builder.vertex(bx, y1, bz, e.nx, 0, e.nz, u1, (y1 - y0) / s.v, color);
    builder.vertex(ax, y1, az, e.nx, 0, e.nz, u, (y1 - y0) / s.v, color);
    builder.quad(first, first + 1, first + 2, first + 3);
    // 顶面（朝上）
    const top = builder.count;
    builder.vertex(ax, y1, az, 0, 1, 0, u, 0, color);
    builder.vertex(bx, y1, bz, 0, 1, 0, u1, 0, color);
    builder.vertex(e.bx, y1, e.bz, 0, 1, 0, u1, out / s.u, color);
    builder.vertex(e.ax, y1, e.az, 0, 1, 0, u, out / s.u, color);
    builder.quad(top, top + 1, top + 2, top + 3);
    // 底面（朝下）：与顶面反向绕序
    const bot = builder.count;
    builder.vertex(e.ax, y0, e.az, 0, -1, 0, u, 0, color);
    builder.vertex(e.bx, y0, e.bz, 0, -1, 0, u1, 0, color);
    builder.vertex(bx, y0, bz, 0, -1, 0, u1, out / s.u, color);
    builder.vertex(ax, y0, az, 0, -1, 0, u, out / s.u, color);
    builder.quad(bot, bot + 1, bot + 2, bot + 3);
    builder.styleFaces(first, style);
    u = u1;
    tris += 6;
  }
  return tris;
}

/** 方柱（4 面，不封顶封底） */
function emitPost(ctx, x, z, y0, y1, w, style, color) {
  const { builder } = ctx;
  const h = w / 2;
  const corners = [[x - h, z - h], [x - h, z + h], [x + h, z + h], [x + h, z - h]];
  const es = edgesOf(corners);
  const s = uvScales(style, ctx.floorHeight);
  let u = 0;
  for (const e of es) {
    emitWall(ctx, e, y0, y1, style, color, u, u + e.len / s.u);
    u += e.len / s.u;
  }
  return 8;
}

/** 长方体（4 侧 + 顶 + 底） */
function emitBox(ctx, cx, cy, cz, w, h, d, style, color, skipBottom = true) {
  const { builder } = ctx;
  const hx = w / 2, hz = d / 2;
  const corners = [[cx - hx, cz - hz], [cx - hx, cz + hz], [cx + hx, cz + hz], [cx + hx, cz - hz]];
  const es = edgesOf(corners);
  const s = uvScales(style, ctx.floorHeight);
  let tris = 0, u = 0;
  for (const e of es) {
    tris += emitWall(ctx, e, cy, cy + h, style, color, u, u + e.len / s.u);
    u += e.len / s.u;
  }
  const first = builder.count;
  // 顶面
  builder.vertex(cx - hx, cy + h, cz - hz, 0, 1, 0, 0, 0, color);
  builder.vertex(cx - hx, cy + h, cz + hz, 0, 1, 0, 0, d / s.u, color);
  builder.vertex(cx + hx, cy + h, cz + hz, 0, 1, 0, w / s.u, d / s.u, color);
  builder.vertex(cx + hx, cy + h, cz - hz, 0, 1, 0, w / s.u, 0, color);
  builder.quad(first, first + 1, first + 2, first + 3);
  tris += 2;
  if (!skipBottom) {
    const b = builder.count;
    builder.vertex(cx - hx, cy, cz - hz, 0, -1, 0, 0, 0, color);
    builder.vertex(cx + hx, cy, cz - hz, 0, -1, 0, w / s.u, 0, color);
    builder.vertex(cx + hx, cy, cz + hz, 0, -1, 0, w / s.u, d / s.u, color);
    builder.vertex(cx - hx, cy, cz + hz, 0, -1, 0, 0, d / s.u, color);
    builder.quad(b, b + 1, b + 2, b + 3);
    tris += 2;
  }
  builder.styleFaces(first, style);
  return tris;
}

/** 水平环形板：outer 与 inner 顶点数一致，一圈四边形带 */
function emitSlabRing(ctx, outer, inner, y, up, style, color) {
  const { builder } = ctx;
  const n = outer.length;
  if (n !== inner.length || n < 3) return 0;
  const s = uvScales(style, ctx.floorHeight);
  const first = builder.count;
  for (let i = 0; i < n; i++) {
    const o = outer[i], o2 = outer[(i + 1) % n];
    const i0 = inner[i], i2 = inner[(i + 1) % n];
    const len = Math.hypot(o2[0] - o[0], o2[1] - o[1]);
    if (up) {
      builder.vertex(o[0], y, o[1], 0, 1, 0, 0, 0, color);
      builder.vertex(o2[0], y, o2[1], 0, 1, 0, len / s.u, 0, color);
      builder.vertex(i2[0], y, i2[1], 0, 1, 0, len / s.u, 1, color);
      builder.vertex(i0[0], y, i0[1], 0, 1, 0, 0, 1, color);
    } else {
      builder.vertex(o[0], y, o[1], 0, -1, 0, 0, 0, color);
      builder.vertex(i0[0], y, i0[1], 0, -1, 0, 0, 1, color);
      builder.vertex(i2[0], y, i2[1], 0, -1, 0, len / s.u, 1, color);
      builder.vertex(o2[0], y, o2[1], 0, -1, 0, len / s.u, 0, color);
    }
    builder.quad(first + i * 4, first + i * 4 + 1, first + i * 4 + 2, first + i * 4 + 3);
  }
  builder.styleFaces(first, style);
  return n * 2;
}

/** 水平盖板（耳切三角化） */
function emitCap(ctx, pts, y, up, style, color) {
  const { builder } = ctx;
  const faces = earClip(pts);
  if (!faces.length) return 0;
  const first = builder.count;
  const s = uvScales(style, ctx.floorHeight);
  for (const p of pts) builder.vertex(p[0], y, p[1], 0, up ? 1 : -1, 0, p[0] / s.u, p[1] / s.u, color);
  for (const [a, b, c] of faces) {
    if (up) builder.triangle(first + a, first + b, first + c);
    else builder.triangle(first + a, first + c, first + b);
  }
  builder.styleFaces(first, style);
  return faces.length;
}

/** 多边形几何法线（取前三点） */
function geomNormal(pts) {
  if (pts.length < 3) return null;
  const [a, b, c] = pts;
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const g = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const len = Math.hypot(g[0], g[1], g[2]);
  if (len < 1e-9) return null;
  return [g[0] / len, g[1] / len, g[2] / len];
}

/**
 * 发一个任意平面多边形：绕序按期望朝向自动纠正，法线取几何法线。
 * 斜板（雨篷 / 锯齿屋面 / 拱壳 / 坡顶）都走这里，免得手写绕序翻面。
 */
function emitFace(ctx, pts, ref, style, color) {
  const { builder } = ctx;
  const g = geomNormal(pts);
  if (!g) return 0;
  const flip = g[0] * ref[0] + g[1] * ref[1] + g[2] * ref[2] < 0;
  const order = flip ? pts.slice().reverse() : pts;
  const n = flip ? [-g[0], -g[1], -g[2]] : g;
  const s = uvScales(style, ctx.floorHeight);
  const first = builder.count;
  for (const p of order) builder.vertex(p[0], p[1], p[2], n[0], n[1], n[2], p[0] / s.u, p[2] / s.u, color);
  if (order.length === 3) {
    builder.triangle(first, first + 1, first + 2);
  } else {
    builder.triangle(first, first + 1, first + 2);
    builder.triangle(first, first + 2, first + 3);
  }
  builder.styleFaces(first, style);
  return order.length === 3 ? 1 : 2;
}

/** 遮阳篷：从墙线向外下倾的斜板 */
function awningPlate(ctx, e, yWall, yEdge, out, color) {
  return emitFace(ctx, [
    [e.ax, yWall, e.az],
    [e.bx, yWall, e.bz],
    [e.bx + e.nx * out, yEdge, e.bz + e.nz * out],
    [e.ax + e.nx * out, yEdge, e.az + e.nz * out],
  ], [e.nx, 0.35, e.nz], CQ_FACADE.timber, color);
}

/** 斜板（两端高度不同） */
function emitRamp(ctx, x0, z0, x1, z1, y0, y1, width, style, color) {
  const dx = x1 - x0, dz = z1 - z0;
  const len = Math.hypot(dx, dz) || 1;
  const px = -dz / len * width / 2, pz = dx / len * width / 2;
  return emitFace(ctx, [
    [x0 - px, y0, z0 - pz],
    [x1 - px, y1, z1 - pz],
    [x1 + px, y1, z1 + pz],
    [x0 + px, y0, z0 + pz],
  ], [0, 1, 0], style, color);
}

/* ------------------------------------------------------------
   构件组合
   ------------------------------------------------------------ */
function pickWallColor(hash) {
  return lin(WALL_TINTS[(hash >>> 3) % WALL_TINTS.length]);
}

/** 沿最长边走一串外挂柱（阳台 / 走廊 / 柱廊） */
function columnRun(ctx, edge, count, y0, y1, w, style, color) {
  let tris = 0;
  for (let i = 0; i < count; i++) {
    const t = count === 1 ? 0.5 : i / (count - 1);
    const x = lerp(edge.ax, edge.bx, t), z = lerp(edge.az, edge.bz, t);
    tris += emitPost(ctx, x, z, y0, y1, w, style, color);
  }
  return tris;
}

function longestEdge(edges) {
  let best = edges[0];
  if (!best) return { ax: 0, az: 0, bx: 0, bz: 0, len: 0, ux: 1, uz: 0, nx: 0, nz: 1 };
  for (const e of edges) if (e.len > best.len) best = e;
  return best;
}

/* ------------------------------------------------------------
   各原型的特征几何
   ------------------------------------------------------------ */
const SHELL_BUILDERS = {
  /* 吊脚楼：架空干栏 + 前排木柱 + 外挂陡梯 */
  stilt_house(ctx) {
    const { base, wallBottom } = ctx;
    const deckY = base + 0.12;
    let tris = projectingBand(ctx, deckY - 0.26, deckY, 0.95, CQ_FACADE.timber, COL.timber);
    // 干栏栏杆
    const rail = ctx.edges.map((e) => ({ ...e }));
    for (const e of rail) {
      const ox = e.nx * 0.92, oz = e.nz * 0.92;
      const s = uvScales(CQ_FACADE.timber, ctx.floorHeight);
      const first = ctx.builder.count;
      ctx.builder.vertex(e.ax + ox, deckY, e.az + oz, e.nx, 0, e.nz, 0, 0, COL.timberDark);
      ctx.builder.vertex(e.bx + ox, deckY, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0, COL.timberDark);
      ctx.builder.vertex(e.bx + ox, deckY + 0.86, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0.9, COL.timberDark);
      ctx.builder.vertex(e.ax + ox, deckY + 0.86, e.az + oz, e.nx, 0, e.nz, 0, 0.9, COL.timberDark);
      ctx.builder.quad(first, first + 1, first + 2, first + 3);
      ctx.builder.styleFaces(first, CQ_FACADE.timber);
      tris += 2;
    }
    // 前排木柱：把底层架空成干栏
    const posts = Math.min(8, Math.max(4, Math.round(ctx.perimeter / 3.2)));
    for (let i = 0; i < posts; i++) {
      const t = i / posts;
      const e = ctx.edges[i % ctx.edges.length];
      const x = lerp(e.ax, e.bx, t), z = lerp(e.az, e.bz, t);
      const ox = e.nx * 0.78, oz = e.nz * 0.78;
      tris += emitPost(ctx, x + ox, z + oz, wallBottom, deckY - 0.26, 0.26, CQ_FACADE.timber, COL.timberDark);
    }
    // 外挂陡梯
    const e = longestEdge(ctx.edges);
    for (let i = 0; i < 4; i++) {
      const t = (i + 0.5) / 4;
      const x = lerp(e.ax, e.bx, t), z = lerp(e.az, e.bz, t);
      tris += emitBox(ctx, x + e.nx * 1.35, wallBottom + i * 0.62, z + e.nz * 1.35, 1.1, 0.22, 0.55,
        CQ_FACADE.concrete, COL.concreteDark);
    }
    // 晾衣杆
    tris += emitBox(ctx, ctx.center.x + ctx.longest.nx * 1.2, base + 2.0, ctx.center.z + ctx.longest.nz * 1.2,
      1.8, 0.07, 0.07, CQ_FACADE.timber, COL.timberDark);
    return tris;
  },

  /* 叠翠式：屋顶层层错落的退台 + 低檐 */
  stacked_terrace(ctx) {
    let tris = 0;
    const steps = 2;
    let y = ctx.roofY;
    let inset = 0.55;
    for (let i = 0; i < steps; i++) {
      const ring = offsetRing(ctx.pts, inset);
      tris += emitCap(ctx, ring, y, true, CQ_FACADE.concrete, COL.concrete);
      tris += emitSlabRing(ctx, ctx.pts, ring, y, false, CQ_FACADE.concrete, COL.concreteDark);
      // 低檐
      tris += projectingBand(ctx, y - 0.34, y - 0.12, 0.8, CQ_FACADE.tile, COL.tile);
      // 女儿墙
      tris += ringBand(ctx, y, y + 0.42, CQ_FACADE.concrete, COL.concrete);
      y += 2.5;
      inset += 1.4;
    }
    // 水箱间
    tris += emitBox(ctx, ctx.center.x, y, ctx.center.z, 2.2, 1.9, 2.0, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x + 1.6, y, ctx.center.z, 1.1, 1.2, 1.0, CQ_FACADE.metal, COL.tank);
    // 晾衣杆
    tris += emitBox(ctx, ctx.center.x + ctx.longest.nx * 1.0, ctx.roofY + 1.2, ctx.center.z + ctx.longest.nz * 1.0,
      2.0, 0.06, 0.06, CQ_FACADE.timber, COL.timberDark);
    return tris;
  },

  /* 峡谷退台：逐层挑出的阳台 */
  warp_house(ctx) {
    let tris = 0;
    const floors = Math.min(4, Math.max(2, ctx.levels));
    for (let i = 0; i < floors; i++) {
      const y = ctx.base + (i + 1) * ctx.floorHeight;
      if (y > ctx.eaveY - 0.6) break;
      const out = 0.55 + i * 0.38;
      tris += projectingBand(ctx, y - 0.22, y, out, CQ_FACADE.deck, COL.concrete);
      // 栏杆
      const s = uvScales(CQ_FACADE.metal, ctx.floorHeight);
      for (const e of ctx.edges) {
        const ox = e.nx * out, oz = e.nz * out;
        const first = ctx.builder.count;
        ctx.builder.vertex(e.ax + ox, y, e.az + oz, e.nx, 0, e.nz, 0, 0, COL.metal);
        ctx.builder.vertex(e.bx + ox, y, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0, COL.metal);
        ctx.builder.vertex(e.bx + ox, y + 0.92, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0.9, COL.metal);
        ctx.builder.vertex(e.ax + ox, y + 0.92, e.az + oz, e.nx, 0, e.nz, 0, 0.9, COL.metal);
        ctx.builder.quad(first, first + 1, first + 2, first + 3);
        ctx.builder.styleFaces(first, CQ_FACADE.metal);
        tris += 2;
      }
    }
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + 0.5, ctx.center.z, 2.0, 1.6, 1.8, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 斜坡挡墙：底部斜收分挡墙 + 上部退台挑板 */
  jiaochao_dam(ctx) {
    const { builder } = ctx;
    let tris = 0;
    const bottom = ctx.wallBottom, top = ctx.base;
    // 斜收分挡墙：底厚 1.5 m → 顶厚 0.25 m
    for (const e of ctx.edges) {
      const s = uvScales(CQ_FACADE.concrete, ctx.floorHeight);
      const first = builder.count;
      builder.vertex(e.ax + e.nx * 1.5, bottom, e.az + e.nz * 1.5, e.nx, 0.3, e.nz, 0, 0, COL.concreteDark);
      builder.vertex(e.bx + e.nx * 1.5, bottom, e.bz + e.nz * 1.5, e.nx, 0.3, e.nz, e.len / s.u, 0, COL.concreteDark);
      builder.vertex(e.bx + e.nx * 0.25, top, e.bz + e.nz * 0.25, e.nx, 0.3, e.nz, e.len / s.u, 2, COL.concreteDark);
      builder.vertex(e.ax + e.nx * 0.25, top, e.az + e.nz * 0.25, e.nx, 0.3, e.nz, 0, 2, COL.concreteDark);
      builder.quad(first, first + 1, first + 2, first + 3);
      builder.styleFaces(first, CQ_FACADE.concrete);
      tris += 2;
    }
    // 上部退台挑板
    const floors = Math.min(3, Math.max(1, ctx.levels - 1));
    for (let i = 0; i < floors; i++) {
      const y = ctx.base + (i + 1) * ctx.floorHeight;
      if (y > ctx.eaveY - 0.6) break;
      tris += projectingBand(ctx, y - 0.2, y, 0.62 - i * 0.16, CQ_FACADE.concrete, COL.concrete);
    }
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + 0.45, ctx.center.z, 1.9, 1.5, 1.7, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 南山别墅：坡顶 + 观景平台 */
  villa_hillside(ctx) {
    const { bounds } = ctx;
    let tris = 0;
    const cx = (bounds.x0 + bounds.x1) / 2, cz = (bounds.z0 + bounds.z1) / 2;
    const w = (bounds.x1 - bounds.x0) * 0.86, d = (bounds.z1 - bounds.z0) * 0.86;
    const rise = Math.min(2.6, w * 0.34);
    const y = ctx.roofY;
    // 四坡顶
    const corners = [[cx - w / 2, cz - d / 2], [cx - w / 2, cz + d / 2], [cx + w / 2, cz + d / 2], [cx + w / 2, cz - d / 2]];
    const ridge = [[cx - w / 2 + w * 0.22, cz], [cx + w / 2 - w * 0.22, cz]];
    const s = uvScales(CQ_FACADE.tile, ctx.floorHeight);
    const faces = [
      [[corners[0][0], y, corners[0][1]], [corners[1][0], y, corners[1][1]], [ridge[0][0], y + rise, ridge[0][1]]],
      [[corners[1][0], y, corners[1][1]], [corners[2][0], y, corners[2][1]], [ridge[1][0], y + rise, ridge[1][1]], [ridge[0][0], y + rise, ridge[0][1]]],
      [[corners[2][0], y, corners[2][1]], [corners[3][0], y, corners[3][1]], [ridge[1][0], y + rise, ridge[1][1]]],
      [[corners[3][0], y, corners[3][1]], [corners[0][0], y, corners[0][1]], [ridge[0][0], y + rise, ridge[0][1]], [ridge[1][0], y + rise, ridge[1][1]]],
    ];
    for (const pts of faces) {
      tris += emitFace(ctx, pts, [0, 1, 0], CQ_FACADE.tile, COL.tile);
    }
    // 观景平台 + 栏杆
    tris += projectingBand(ctx, ctx.base, ctx.base + 0.24, 2.2, CQ_FACADE.deck, COL.concrete);
    tris += columnRun(ctx, ctx.longest, 3, ctx.base, ctx.base + 2.6, 0.22, CQ_FACADE.concrete, COL.concrete);
    // 入口雨棚
    tris += emitBox(ctx, ctx.center.x - ctx.longest.nx * 2.4, ctx.base + 2.5, ctx.center.z - ctx.longest.nz * 2.4,
      2.4, 0.18, 2.0, CQ_FACADE.tile, COL.tile);
    return tris;
  },

  /* 老筒子楼：外挂走廊 + 楼梯间 + 屋顶水箱 */
  tube_apartment(ctx) {
    let tris = 0;
    const e = ctx.longest;
    const floors = Math.min(6, Math.max(2, ctx.levels));
    // 外挂走廊：每层一条板
    for (let f = 1; f <= floors; f++) {
      const y = ctx.base + f * ctx.floorHeight;
      if (y > ctx.eaveY - 0.4) break;
      tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 0.68, y - 0.2, (e.az + e.bz) / 2 + e.nz * 0.68,
        e.len, 0.2, 1.36, CQ_FACADE.concrete, COL.concrete);
      // 走廊栏杆
      const s = uvScales(CQ_FACADE.metal, ctx.floorHeight);
      const first = ctx.builder.count;
      const ox = e.nx * 1.32, oz = e.nz * 1.32;
      ctx.builder.vertex(e.ax + ox, y, e.az + oz, e.nx, 0, e.nz, 0, 0, COL.metal);
      ctx.builder.vertex(e.bx + ox, y, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0, COL.metal);
      ctx.builder.vertex(e.bx + ox, y + 0.92, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0.9, COL.metal);
      ctx.builder.vertex(e.ax + ox, y + 0.92, e.az + oz, e.nx, 0, e.nz, 0, 0.9, COL.metal);
      ctx.builder.quad(first, first + 1, first + 2, first + 3);
      ctx.builder.styleFaces(first, CQ_FACADE.metal);
      tris += 2;
    }
    // 端头外挂楼梯间
    const sx = e.ax + e.ux * 1.6 + e.nx * 0.9, sz = e.az + e.uz * 1.6 + e.nz * 0.9;
    tris += emitBox(ctx, sx, ctx.base, sz, 2.6, ctx.eaveY - ctx.base, 2.4, CQ_FACADE.concrete, COL.concreteDark);
    // 屋顶水箱 + 天线
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + 0.5, ctx.center.z, 2.2, 1.7, 1.9, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x + 2.4, ctx.roofY + 0.4, ctx.center.z, 1.3, 1.4, 1.2, CQ_FACADE.metal, COL.tank);
    tris += emitBox(ctx, ctx.center.x - 1.9, ctx.roofY + 0.6, ctx.center.z + 0.8, 0.1, 2.4, 0.1, CQ_FACADE.metal, COL.metal);
    // 外挂空调机位
    for (let i = 0; i < 3; i++) {
      const t = 0.25 + i * 0.25;
      const x = lerp(e.ax, e.bx, t) + e.nx * 0.24, z = lerp(e.az, e.bz, t) + e.nz * 0.24;
      tris += emitBox(ctx, x, ctx.base + ctx.floorHeight * 1.4, z, 0.78, 0.5, 0.34, CQ_FACADE.metal, COL.metal);
    }
    return tris;
  },

  /* 走廊式住宅：长边通长外廊 + 廊柱 + 晒台 */
  corridor_block(ctx) {
    let tris = 0;
    const e = ctx.longest;
    const floors = Math.min(5, Math.max(3, ctx.levels));
    for (let f = 1; f <= floors; f++) {
      const y = ctx.base + f * ctx.floorHeight;
      if (y > ctx.eaveY - 0.4) break;
      tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 0.8, y - 0.2, (e.az + e.bz) / 2 + e.nz * 0.8,
        e.len, 0.2, 1.6, CQ_FACADE.concrete, COL.concrete);
      // 廊柱
      const cols = Math.max(2, Math.round(e.len / 3.2));
      tris += columnRun(ctx, e, cols, y - 0.2, y + 2.6, 0.2, CQ_FACADE.concrete, COL.concreteDark);
      // 栏杆
      const s = uvScales(CQ_FACADE.metal, ctx.floorHeight);
      const first = ctx.builder.count;
      const ox = e.nx * 1.56, oz = e.nz * 1.56;
      ctx.builder.vertex(e.ax + ox, y, e.az + oz, e.nx, 0, e.nz, 0, 0, COL.metal);
      ctx.builder.vertex(e.bx + ox, y, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0, COL.metal);
      ctx.builder.vertex(e.bx + ox, y + 0.95, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0.95, COL.metal);
      ctx.builder.vertex(e.ax + ox, y + 0.95, e.az + oz, e.nx, 0, e.nz, 0, 0.95, COL.metal);
      ctx.builder.quad(first, first + 1, first + 2, first + 3);
      ctx.builder.styleFaces(first, CQ_FACADE.metal);
      tris += 2;
    }
    // 屋面晒台 + 水箱 + 雨棚
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + 0.05, ctx.center.z, 2.4, 1.3, 2.0, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x + 2.6, ctx.roofY + 0.05, ctx.center.z, 1.4, 1.2, 1.2, CQ_FACADE.metal, COL.tank);
    tris += emitBox(ctx, ctx.center.x - ctx.longest.nx * 2.2, ctx.base + 2.6, ctx.center.z - ctx.longest.nz * 2.2,
      2.2, 0.16, 1.8, CQ_FACADE.tile, COL.tile);
    return tris;
  },

  /* 老街骑楼：一层柱廊 + 廊顶 + 二层阳台 */
  old_shop_house(ctx) {
    let tris = 0;
    const gh = Math.min(ctx.groundHeight, ctx.eaveY - ctx.base);
    // 底层店面：沿墙线外挑 4 cm 的通长店招 / 玻璃门面带
    tris += projectingBand(ctx, ctx.base + 0.25, ctx.base + gh - 0.2, 0.04, CQ_FACADE.shopfront, COL.paint);
    // 廊柱
    for (const e of ctx.edges) {
      const cols = Math.max(1, Math.round(e.len / 3.0));
      tris += columnRun(ctx, e, cols, ctx.base, ctx.base + gh, 0.24, CQ_FACADE.concrete, COL.concreteDark);
    }
    // 廊顶（自墙线挑出 2.2 m）
    tris += projectingBand(ctx, ctx.base + gh, ctx.base + gh + 0.26, 2.2, CQ_FACADE.concrete, COL.concrete);
    // 廊顶女儿墙
    tris += ringBand(ctx, ctx.base + gh + 0.26, ctx.base + gh + 0.9, CQ_FACADE.concrete, COL.concreteDark);
    // 二层挑出阳台
    if (ctx.base + ctx.floorHeight * 2 < ctx.eaveY) {
      tris += projectingBand(ctx, ctx.base + ctx.floorHeight - 0.22, ctx.base + ctx.floorHeight, 0.85, CQ_FACADE.concrete, COL.concrete);
      // 防盗网
      const s = uvScales(CQ_FACADE.metal, ctx.floorHeight);
      for (const e of ctx.edges) {
        const ox = e.nx * 0.82, oz = e.nz * 0.82;
        const first = ctx.builder.count;
        ctx.builder.vertex(e.ax + ox, ctx.base + ctx.floorHeight, e.az + oz, e.nx, 0, e.nz, 0, 0, COL.grille);
        ctx.builder.vertex(e.bx + ox, ctx.base + ctx.floorHeight, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0, COL.grille);
        ctx.builder.vertex(e.bx + ox, ctx.base + ctx.floorHeight + 1.1, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 1.1, COL.grille);
        ctx.builder.vertex(e.ax + ox, ctx.base + ctx.floorHeight + 1.1, e.az + oz, e.nx, 0, e.nz, 0, 1.1, COL.grille);
        ctx.builder.quad(first, first + 1, first + 2, first + 3);
        ctx.builder.styleFaces(first, CQ_FACADE.metal);
        tris += 2;
      }
    }
    // 店前遮阳篷（颜色按 hash 变，程序化但可复现）
    const awning = ctx.rng() < 0.5 ? COL.awning : COL.awningGreen;
    for (const e of ctx.edges) {
      tris += awningPlate(ctx, e, ctx.base + gh - 0.1, ctx.base + gh - 0.75, 1.1, awning);
    }
    return tris;
  },

  /* 十八梯式：跌落台阶底商 + 逐级雨篷 */
  stair_terrace(ctx) {
    let tris = 0;
    const e = ctx.longest;
    const steps = 4;
    const drop = Math.min(0.42, ctx.floorHeight / 6);
    for (let i = 0; i < steps; i++) {
      const t = (i + 0.5) / steps;
      const x = lerp(e.ax, e.bx, t), z = lerp(e.az, e.bz, t);
      const y = ctx.base + 0.2 - i * drop;
      const out = 1.5 - i * 0.22;
      tris += emitBox(ctx, x + e.nx * out * 0.5, y - 0.4, z + e.nz * out * 0.5,
        e.len / steps + 0.2, 0.4 + i * drop, out, CQ_FACADE.concrete, COL.concreteDark);
      // 雨篷
      tris += awningPlate(ctx, { ...e, ax: x - e.ux * (e.len / steps / 2), az: z - e.uz * (e.len / steps / 2),
        bx: x + e.ux * (e.len / steps / 2), bz: z + e.uz * (e.len / steps / 2), len: e.len / steps },
        ctx.base + 2.9, ctx.base + 2.35, 1.2, COL.awning);
    }
    // 上部住宅阳台
    tris += projectingBand(ctx, ctx.base + ctx.floorHeight * 2 - 0.2, ctx.base + ctx.floorHeight * 2, 0.7, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + 0.45, ctx.center.z, 1.8, 1.4, 1.6, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 朝天门批发市场：外围密柱 + 沿街雨棚 + 二层货棚 + 卷帘门 */
  shipbuilding_market(ctx) {
    let tris = 0;
    // 外围密柱
    for (const e of ctx.edges) {
      const cols = Math.max(2, Math.round(e.len / 3.4));
      tris += columnRun(ctx, e, cols, ctx.base, ctx.eaveY, 0.34, CQ_FACADE.concrete, COL.concreteDark);
    }
    // 沿街雨棚
    tris += projectingBand(ctx, ctx.eaveY - 0.3, ctx.eaveY, 1.35, CQ_FACADE.metal, COL.metal);
    // 二层货棚
    const shedY = ctx.base + ctx.floorHeight;
    if (shedY < ctx.eaveY - 1.2) {
      tris += projectingBand(ctx, shedY, shedY + 0.24, 1.9, CQ_FACADE.metal, COL.rust);
      for (const e of ctx.edges) {
        const cols = Math.max(1, Math.round(e.len / 4.5));
        tris += columnRun(ctx, e, cols, ctx.base, shedY, 0.22, CQ_FACADE.metal, COL.rust);
      }
    }
    // 卷帘门
    for (const e of ctx.edges) {
      const doors = Math.max(1, Math.round(e.len / 5.5));
      for (let i = 0; i < doors; i++) {
        const t = (i + 0.5) / doors;
        const x = lerp(e.ax, e.bx, t), z = lerp(e.az, e.bz, t);
        tris += emitBox(ctx, x + e.nx * 0.06, ctx.base, z + e.nz * 0.06, 3.6, 3.4, 0.1, CQ_FACADE.metal, COL.metal);
      }
    }
    return tris;
  },

  /* 老厂房锯齿天窗 */
  factory_sawtooth(ctx) {
    const { bounds } = ctx;
    let tris = 0;
    const x0 = bounds.x0 + 0.2, x1 = bounds.x1 - 0.2;
    const z0 = bounds.z0 + 0.2, z1 = bounds.z1 - 0.2;
    const span = Math.max(1, Math.round((z1 - z0) / 7));
    const step = (z1 - z0) / span;
    const rise = Math.min(1.9, step * 0.45);
    const y = ctx.roofY;
    for (let i = 0; i < span; i++) {
      const za = z0 + i * step, zb = za + step;
      const zm = za + step * 0.32;
      // 竖直玻璃面（朝北）
      tris += emitFace(ctx, [
        [x0, y, zm], [x1, y, zm], [x1, y + rise, zm], [x0, y + rise, zm],
      ], [0, 0, -1], CQ_FACADE.glass, COL.glass);
      // 斜屋面
      tris += emitFace(ctx, [
        [x0, y + rise, zm], [x1, y + rise, zm], [x1, y, zb], [x0, y, zb],
      ], [0, 1, 0.4], CQ_FACADE.metal, COL.metal);
      // 两端封口
      tris += emitFace(ctx, [[x0, y, zm], [x0, y + rise, zm], [x0, y, zb]], [-1, 0, 0], CQ_FACADE.metal, COL.metal);
      tris += emitFace(ctx, [[x1, y, zm], [x1, y + rise, zm], [x1, y, zb]], [1, 0, 0], CQ_FACADE.metal, COL.metal);
    }
    // 装卸卷帘门
    const e = ctx.longest;
    for (let i = 0; i < 2; i++) {
      const t = 0.3 + i * 0.4;
      const x = lerp(e.ax, e.bx, t), z = lerp(e.az, e.bz, t);
      tris += emitBox(ctx, x + e.nx * 0.06, ctx.base, z + e.nz * 0.06, 4.2, 4.4, 0.1, CQ_FACADE.metal, COL.metal);
    }
    return tris;
  },

  /* 江边码头仓库：装卸月台 + 吊装柱 + 屋面吊梁 */
  wharf_warehouse(ctx) {
    let tris = 0;
    // 装卸月台
    tris += projectingBand(ctx, ctx.base - 1.1, ctx.base, 2.5, CQ_FACADE.concrete, COL.concreteDark);
    // 吊装柱
    const e = ctx.longest;
    const cols = 3;
    for (let i = 0; i < cols; i++) {
      const t = (i + 0.5) / cols;
      const x = lerp(e.ax, e.bx, t) + e.nx * 2.3, z = lerp(e.az, e.bz, t) + e.nz * 2.3;
      tris += emitPost(ctx, x, z, ctx.base, ctx.roofY + 2.4, 0.28, CQ_FACADE.metal, COL.rust);
    }
    // 屋面吊车梁
    tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 2.3, ctx.roofY + 2.4, (e.az + e.bz) / 2 + e.nz * 2.3,
      e.len * 0.8, 0.3, 0.4, CQ_FACADE.metal, COL.rust);
    // 装卸卷帘门
    for (let i = 0; i < 3; i++) {
      const t = 0.2 + i * 0.3;
      const x = lerp(e.ax, e.bx, t), z = lerp(e.az, e.bz, t);
      tris += emitBox(ctx, x + e.nx * 0.06, ctx.base, z + e.nz * 0.06, 3.4, 3.8, 0.1, CQ_FACADE.metal, COL.metal);
    }
    return tris;
  },

  /* 轻轨穿楼：轨道门洞 + 上部塔楼 */
  rail_through(ctx) {
    let tris = 0;
    const passage = ctx.rec.passage;
    const bottom = passage && Number.isFinite(passage.bottom) ? passage.bottom : ctx.base + 3.2;
    const top = passage && Number.isFinite(passage.top) ? passage.top : ctx.base + 8.4;
    let nx = 0, nz = 1, half = 5.0;
    if (passage && Number.isFinite(passage.nx)) {
      nx = passage.nx; nz = passage.nz;
      half = Math.max(2.4, (Math.abs(passage.right - passage.left) || 8) / 2);
    }
    // 门洞两侧墩与门楣
    for (const sign of [-1, 1]) {
      const px = ctx.center.x + nx * half * sign, pz = ctx.center.z + nz * half * sign;
      tris += emitPost(ctx, px, pz, bottom - 1.2, top, 1.5, CQ_FACADE.concrete, COL.concreteDark);
    }
    tris += emitBox(ctx, ctx.center.x, top, ctx.center.z,
      Math.abs(nx) > Math.abs(nz) ? half * 2.4 : 1.6, 1.1,
      Math.abs(nx) > Math.abs(nz) ? 1.6 : half * 2.4, CQ_FACADE.concrete, COL.concreteDark);
    // 上部塔楼
    const tw = Math.max(4, ctx.spanX * 0.52), td = Math.max(4, ctx.spanZ * 0.52);
    const towerH = Math.max(8, ctx.eaveY - ctx.roofY + 6);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY, ctx.center.z, tw, towerH, td, CQ_FACADE.glass, COL.paint);
    // 冠部收分
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + towerH, ctx.center.z, tw * 1.12, 0.5, td * 1.12, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + towerH + 0.5, ctx.center.z, tw * 0.4, 1.6, td * 0.4, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 轨道站房：大跨入口 + 雨棚 + 拱壳 */
  metro_station(ctx) {
    const { bounds } = ctx;
    let tris = 0;
    const e = ctx.longest;
    // 入口雨棚
    tris += projectingBand(ctx, ctx.base + 4.6, ctx.base + 4.85, 3.4, CQ_FACADE.metal, COL.metal);
    tris += columnRun(ctx, e, 3, ctx.base, ctx.base + 4.6, 0.26, CQ_FACADE.metal, COL.metal);
    // 候车区拱壳
    const cx = (bounds.x0 + bounds.x1) / 2, cz = (bounds.z0 + bounds.z1) / 2;
    const rx = (bounds.x1 - bounds.x0) / 2, rz = (bounds.z1 - bounds.z0) / 2;
    const segs = 5;
    const rise = Math.min(2.2, Math.min(rx, rz) * 0.45);
    for (let i = 0; i < segs; i++) {
      const a0 = Math.PI * (i / segs), a1 = Math.PI * ((i + 1) / segs);
      const p0 = [cx - Math.cos(a0) * rx, cz - Math.cos(a0) * rz];
      const p1 = [cx - Math.cos(a1) * rx, cz - Math.cos(a1) * rz];
      const y0 = ctx.roofY + Math.sin(a0) * rise, y1 = ctx.roofY + Math.sin(a1) * rise;
      tris += emitFace(ctx, [
        [p0[0], y0, p0[1]], [p1[0], y1, p1[1]], [cx, ctx.roofY + rise, cz],
      ], [0, 1, 0], CQ_FACADE.metal, COL.metal);
    }
    // 屋面天线
    tris += emitBox(ctx, cx, ctx.roofY + rise, cz, 0.12, 3.0, 0.12, CQ_FACADE.metal, COL.metal);
    return tris;
  },

  /* 立体车库：楼层栏板 + 侧向坡道 + 顶层雨棚 */
  parking_ramp(ctx) {
    let tris = 0;
    const floors = Math.min(4, Math.max(2, ctx.levels));
    for (let f = 1; f <= floors; f++) {
      const y = ctx.base + f * ctx.floorHeight;
      if (y > ctx.eaveY - 0.4) break;
      tris += projectingBand(ctx, y - 0.5, y, 0.6, CQ_FACADE.concrete, COL.concreteDark);
      tris += ringBand(ctx, y, y + 0.9, CQ_FACADE.concrete, COL.concrete);
    }
    // 侧向坡道
    const e = ctx.longest;
    tris += emitRamp(ctx, e.ax, e.az, e.bx, e.bz, ctx.base, ctx.base + ctx.floorHeight * floors, 3.2, CQ_FACADE.concrete, COL.concreteDark);
    // 顶层雨棚
    tris += projectingBand(ctx, ctx.eaveY - 0.25, ctx.eaveY, 0.5, CQ_FACADE.metal, COL.metal);
    return tris;
  },

  /* 裙房 + 塔楼 */
  podium_tower(ctx) {
    let tris = 0;
    // 裙房挑出线脚
    tris += projectingBand(ctx, ctx.base + 4.6, ctx.base + 4.95, 0.9, CQ_FACADE.concrete, COL.concrete);
    // 入口雨棚
    tris += emitBox(ctx, ctx.center.x - ctx.longest.nx * 2.6, ctx.base + 3.8, ctx.center.z - ctx.longest.nz * 2.6,
      3.2, 0.24, 2.4, CQ_FACADE.glass, COL.glass);
    // 塔楼
    const tw = Math.max(5, ctx.spanX * 0.5), td = Math.max(5, ctx.spanZ * 0.5);
    const towerH = Math.max(10, ctx.eaveY - ctx.roofY + 10);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY, ctx.center.z, tw, towerH, td, CQ_FACADE.glass, COL.paint);
    // 冠部
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + towerH, ctx.center.z, tw * 1.15, 0.6, td * 1.15, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + towerH + 0.6, ctx.center.z, tw * 0.35, 1.8, td * 0.35, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + towerH + 2.4, ctx.center.z, 0.12, 3.0, 0.12, CQ_FACADE.metal, COL.metal);
    return tris;
  },

  /* 兜底：矮女儿墙 + 水箱 + 空调机位 */
  generic_block(ctx) {
    let tris = 0;
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.45, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY, ctx.center.z, 2.0, 1.5, 1.8, CQ_FACADE.concrete, COL.concrete);
    for (let i = 0; i < 2; i++) {
      const t = 0.3 + i * 0.4;
      const e = ctx.edges[i % ctx.edges.length];
      const x = lerp(e.ax, e.bx, t) + e.nx * 0.22, z = lerp(e.az, e.bz, t) + e.nz * 0.22;
      tris += emitBox(ctx, x, ctx.base + ctx.floorHeight * 1.5, z, 0.78, 0.5, 0.34, CQ_FACADE.metal, COL.metal);
    }
    return tris;
  },
};

/* ============================================================
   选型
   ------------------------------------------------------------
   context 可用信号：
     slope            坡度（0~1，无量纲）
     groundRelief     建筑footprint范围内的地面高差（米）
     nearRiver        是否临江
     districtId       行政区（yuzhong / nanan / nanshan / guanyinqiao …）
     distanceToRail   到最近轨道的距离（米）
     heightAboveRiver 相对江面的高度（米）
     onSteepSlope     是否位于陡坡
     terrace          退台等级（0=无）
     width / depth / area / span   足迹尺寸（可选，缺省从 outline 推算）
   ============================================================ */
const COMMERCIAL_RE = /^(commercial|retail|shop|supermarket|marketplace|wholesale|market|office)$/;
const INDUSTRIAL_RE = /^(industrial|warehouse|factory|hangar|manufacture|workshop|garage|storage)$/;
const RESIDENTIAL_RE = /^(residential|apartments|house|detached|dormitory|terrace|hotel|bungalow)$/;
const STATION_RE = /^(train_station|transportation|station|public_transport)$/;
const HILLSIDE_DISTRICTS = new Set(['nanshan', 'lianglu', 'nanping', 'yubei', 'shapingba', 'jiulongpo']);

function footprintMetrics(building, context) {
  let width = Number(context.width), depth = Number(context.depth), area = Number(context.area);
  if (!Number.isFinite(width) || !Number.isFinite(depth)) {
    const outline = (building && (building.outline || (building.polygons && building.polygons[0] && building.polygons[0].outer))) || null;
    if (Array.isArray(outline) && outline.length >= 3) {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const p of outline) {
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
        x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
        z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]);
      }
      if (Number.isFinite(x0)) {
        width = width || x1 - x0;
        depth = depth || z1 - z0;
        if (!Number.isFinite(area)) area = (x1 - x0) * (z1 - z0);
      }
    }
  }
  if (!Number.isFinite(width) || width <= 0) width = 14;
  if (!Number.isFinite(depth) || depth <= 0) depth = 14;
  if (!Number.isFinite(area) || area <= 0) area = width * depth;
  const minSide = Math.max(1, Math.min(width, depth));
  const aspect = Math.max(width, depth) / minSide;
  return { width, depth, area, aspect, span: Math.max(width, depth), narrow: aspect >= 2.4 || minSide <= 13 };
}

/**
 * 重庆地域规则选型：每条规则都写明「地理 → 形态」的因果。
 * 返回 CQ_ARCHETYPES 的合法 id。
 */
export function pickArchetype(building, context) {
  const b = building || {};
  const c = context || {};
  const kind = String(b.kind || '').toLowerCase();
  const use = String(b.use || '').toLowerCase();
  const height = Number(b.heightMeters) || 0;
  const levels = Math.max(1, Math.round(Number(b.levels) || (height > 0 ? height / 3.1 : 3)));
  const slope = clamp(Number(c.slope) || 0, 0, 1);
  const relief = Math.max(0, Number(c.groundRelief) || 0);
  const nearRiver = !!c.nearRiver;
  const districtId = String(c.districtId || '').toLowerCase();
  const railDist = Number.isFinite(c.distanceToRail) ? c.distanceToRail : 9999;
  const aboveRiver = Number(c.heightAboveRiver) || 0;
  const onSteepSlope = c.onSteepSlope !== undefined ? !!c.onSteepSlope : slope >= 0.32;
  const terrace = Math.max(0, Number(c.terrace) || 0);
  const m = footprintMetrics(b, c);

  const commercial = COMMERCIAL_RE.test(kind) || COMMERCIAL_RE.test(use) || /retail|wholesale|market/.test(kind);
  const industrial = INDUSTRIAL_RE.test(kind) || /industrial|warehouse|factory/.test(use);
  const residential = RESIDENTIAL_RE.test(kind) || RESIDENTIAL_RE.test(use);
  const station = STATION_RE.test(kind) || use === 'station' || use === 'public_transport';

  /* 规则 1：轨道从建筑里穿过 —— 重庆把轨道编进楼里（李子坝）。
     轨道贴着楼、楼又够高，才能让列车从门洞里穿过去。 */
  if (c.crossesRail === true || (railDist <= 24 && levels >= 8)) return 'rail_through';

  /* 规则 2：轨道站房 —— 站房有专用形态（大跨入口 + 出入口雨棚）。 */
  if (station) return 'metro_station';

  /* 规则 3：立体车库 —— 车库层高矮、开口大，和住宅完全不同。 */
  if (/^(garage|parking)$/.test(kind) || use === 'parking') return 'parking_ramp';

  /* 规则 4：临江的厂房仓库 —— 货要直接上船，装卸面必须朝江。 */
  if (nearRiver && industrial && levels <= 3) return 'wharf_warehouse';

  /* 规则 5：老厂区 —— 雾多光少，用锯齿顶抢天光。 */
  if (industrial && !nearRiver) return 'factory_sawtooth';

  /* 规则 6：大跨低层 + 商业 —— 朝天门商埠货多地少，只能大跨无隔墙。 */
  if (commercial && levels <= 4 && (m.span >= 16 || m.area >= 260)) return 'shipbuilding_market';

  /* 规则 7：商住综合体 —— 沿街商业吃满裙房，上部塔楼回收容积率。 */
  if (commercial && levels >= 12) return 'podium_tower';

  /* 规则 8：临崖临江 + 高差大 —— 房子只能一级级朝峡谷探出去。
     地形的优先级高于「板楼」形态：崖上盖筒子楼不如顺着崖退台。 */
  if (onSteepSlope && nearRiver && (relief >= 14 || slope >= 0.55) && levels >= 3) return 'warp_house';

  /* 规则 9：坡地临水小体量 —— 底层架空成干栏，正身悬在崖口。 */
  if (onSteepSlope && (nearRiver || aboveRiver < 26) && levels <= 5) return 'stilt_house';

  /* 规则 10：坡地切填方 —— 挡墙砌成房子的一部分。 */
  if (slope >= 0.25 && relief >= 9 && levels >= 4) return 'jiaochao_dam';

  /* 规则 11：沿坡商业 —— 坡街地面本身是台阶，底商只能一级级跟着坡。 */
  if (commercial && slope >= 0.14 && levels <= 9) return 'stair_terrace';

  /* 规则 12：老街小店面 —— 一层骑楼把街道让给人行道。 */
  if (commercial && levels <= 3) return 'old_shop_house';

  /* 规则 13：窄面宽 + 层数多 —— 渝中地块窄而深，板楼加外挂走廊是唯一解。 */
  if (!commercial && levels >= 8 && m.narrow) return 'tube_apartment';

  /* 规则 14：坡地住宅 —— 顺等高线一户叠一户；坡上盖外廊宿舍没有意义。 */
  if (slope >= 0.18 && residential && levels <= 10) return 'stacked_terrace';

  /* 规则 15：中等层数的板楼 —— 长边挂外廊，就是职工宿舍那一套。 */
  if (!commercial && levels >= 4 && levels <= 7 && m.span >= 16) return 'corridor_block';

  /* 规则 16：南山一带坡地上的独栋 —— 顺山势摆，坡顶排水。 */
  if (residential && levels <= 4 && HILLSIDE_DISTRICTS.has(districtId)) return 'villa_hillside';

  /* 规则 17：山区高层的常规住宅 —— 没有地域信号就别硬套符号。 */
  if (levels >= 8) return 'tube_apartment';
  if (levels >= 4) return 'corridor_block';
  if (commercial) return 'old_shop_house';
  if (slope >= 0.15) return 'stacked_terrace';
  if (terrace > 0) return 'stacked_terrace';
  return 'generic_block';
}

/* ============================================================
   特征几何生成
   ============================================================ */
function makeContext(builder, record, arch) {
  const rec = record || {};
  const pts = ensureCW(ringPoints((rec.rings && rec.rings[0]) || []));
  const edges = edgesOf(pts);
  const bounds = rec.bounds && Number.isFinite(rec.bounds.x0) ? rec.bounds : boundsOf(pts);
  const floorHeight = Number.isFinite(rec.floorHeight) && rec.floorHeight > 0.05 ? rec.floorHeight : 3;
  const levels = Math.max(1, Math.round(Number(rec.levels) || 1));
  const base = Number.isFinite(rec.base) ? rec.base : 0;
  const eaveY = Number.isFinite(rec.eaveY) ? rec.eaveY : base + floorHeight * levels;
  const roofY = Number.isFinite(rec.roofY) ? rec.roofY : eaveY;
  const wallBottom = Number.isFinite(rec.wallBottom) ? rec.wallBottom : base - 2;
  let perimeter = 0;
  for (const e of edges) perimeter += e.len;
  const center = {
    x: Number.isFinite(rec.x) ? rec.x : (bounds.x0 + bounds.x1) / 2,
    z: Number.isFinite(rec.z) ? rec.z : (bounds.z0 + bounds.z1) / 2,
  };
  return {
    builder, rec, arch, pts, edges, bounds, floorHeight, levels, base, eaveY, roofY, wallBottom,
    perimeter, center, longest: longestEdge(edges),
    spanX: Math.max(1, bounds.x1 - bounds.x0), spanZ: Math.max(1, bounds.z1 - bounds.z0),
    groundHeight: arch && arch.ground ? arch.ground.height : 3,
    rng: makeRng((Number(rec.hash) || 1) >>> 0),
  };
}

/**
 * 追加该原型的特征几何。返回追加的三角形数量。
 * record.rings 不会被改写：所有新增几何要么高于 roofY，
 * 要么沿墙线外挑，要么落在 base 以下（架空柱）。
 */
export function buildArchetypeShell(builder, record, archetype) {
  if (!builder || typeof builder.vertex !== 'function') return 0;
  const arch = typeof archetype === 'string' ? CQ_ARCHETYPES[archetype] : archetype;
  if (!arch || !arch.id) return 0;
  const fn = SHELL_BUILDERS[arch.id];
  if (!fn) return 0;
  let tris = 0;
  const wrap = {
    get count() { return builder.count; },
    vertex: (...args) => builder.vertex(...args),
    triangle: (a, b, c) => { tris++; builder.triangle(a, b, c); },
    quad: (a, b, c, d) => { tris += 2; builder.quad(a, b, c, d); },
    styleFaces: (first, style) => builder.styleFaces(first, style),
  };
  const ctx = makeContext(wrap, record, arch);
  if (!ctx.pts.length || !ctx.edges.length) return 0;
  const before = tris;
  fn(ctx);
  return tris - before;
}

/**
 * 可选：按原型重建整栋体量（体量 + 特征几何）。
 * 主代理若想完全摆脱「通用盒子」可以改用这个入口替代 addBuildingShell；
 * 足迹仍然沿用 record.rings，只是把墙面拆成原型自己的分层体量。
 */
export function buildArchetypeMassing(builder, record, archetype) {
  if (!builder || typeof builder.vertex !== 'function') return 0;
  const arch = typeof archetype === 'string' ? CQ_ARCHETYPES[archetype] : archetype;
  if (!arch || !arch.id) return 0;
  let tris = 0;
  const wrap = {
    get count() { return builder.count; },
    vertex: (...args) => builder.vertex(...args),
    triangle: (a, b, c) => { tris++; builder.triangle(a, b, c); },
    quad: (a, b, c, d) => { tris += 2; builder.quad(a, b, c, d); },
    styleFaces: (first, style) => builder.styleFaces(first, style),
  };
  const ctx = makeContext(wrap, record, arch);
  if (!ctx.pts.length || !ctx.edges.length) return 0;
  // 主体：沿足迹放样的墙体（墙线与 record.rings 一致）
  const style = arch.facade ? arch.facade.style : FACADE.apartment;
  const color = pickWallColor(ctx.rec.hash || 1);
  let u = 0;
  for (const e of ctx.edges) {
    tris += emitWall(ctx, e, ctx.base, ctx.eaveY, style, color, u, u + e.len / uvScales(style, ctx.floorHeight).u);
    u += e.len / uvScales(style, ctx.floorHeight).u;
  }
  tris += emitCap(ctx, ctx.pts, ctx.eaveY, true, CQ_FACADE.concrete, COL.concrete);
  const fn = SHELL_BUILDERS[arch.id];
  if (fn) fn(ctx);
  return tris;
}

/** 统计：原型数量、形态分布、预算合计 */
export function archetypeStats() {
  const ids = Object.keys(CQ_ARCHETYPES);
  const byGround = {}, byRoof = {}, byForm = {};
  let budget = 0;
  for (const id of ids) {
    const a = CQ_ARCHETYPES[id];
    byGround[a.ground.mode] = (byGround[a.ground.mode] || 0) + 1;
    byRoof[a.roof.form] = (byRoof[a.roof.form] || 0) + 1;
    byForm[a.form] = (byForm[a.form] || 0) + 1;
    budget += a.triangleBudget;
  }
  return {
    count: ids.length,
    ids: ids.slice(),
    forms: Object.keys(CQ_URBAN_FORMS).length,
    byGround, byRoof, byForm,
    triangleBudget: budget,
  };
}
