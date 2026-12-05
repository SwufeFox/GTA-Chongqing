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

  /* ---------------- 新增母题：坡街、老城、产业、交通 ---------------- */
  stepped_street_wall: {
    name: '爬坡街沿街面',
    massing: '沿街面被坡切成台阶，铺面一级级跟上去',
    terraces: 3,
    roof: 'flat',
    podium: 0,
    note: '十八梯一类的坡街，地面本身就是台阶，铺面不跟坡就接不上人行道。',
  },
  terrace_arcade: {
    name: '退台柱廊',
    massing: '底层连续柱廊，上部逐层退台',
    terraces: 3,
    roof: 'flat',
    podium: 1,
    note: '坡地社区服务站：底层架空成廊，上面几层退台让出挡墙顶的平地。',
  },
  sawtooth_dormitory: {
    name: '锯齿外廊宿舍',
    massing: '锯齿屋面 + 密集外廊，端头楼梯间',
    terraces: 0,
    roof: 'sawtooth',
    podium: 0,
    note: '雾多日照少，宿舍用锯齿顶抢天光，外廊抢穿堂风。',
  },
  cliff_bridge_house: {
    name: '跨崖吊脚',
    massing: '体量跨过崖口悬空，柱脚一直落到崖下',
    terraces: 2,
    roof: 'flat',
    podium: 0,
    note: '洪崖洞一带的房子跨过崖口，柱子落到崖下江水边，人在崖上走。',
  },
  loft_low_rise: {
    name: '老城低层Loft',
    massing: '窄面宽低层联排，屋面加建阁楼',
    terraces: 1,
    roof: 'flat',
    podium: 0,
    note: '老市场改造成 Loft：底商不动，屋面加一层阁楼塞进工作室。',
  },
  podium_garden: {
    name: '裙房屋顶花园',
    massing: '大裙房吃掉高差，屋面做成花园平台',
    terraces: 2,
    roof: 'flat',
    podium: 1,
    note: '坡地医院：裙楼把高差吃掉，屋顶退成平台花园。',
  },
  canopy_market: {
    name: '棚架小市场',
    massing: '雨棚顶着一层层摊棚',
    terraces: 0,
    roof: 'shed',
    podium: 0,
    note: '坡坎上的小市场：一层雨棚顶一层摊棚，摊贩一层层往上叠。',
  },
  ramp_podium: {
    name: '坡道裙房',
    massing: '架空首层 + 侧向坡道上行',
    terraces: 0,
    roof: 'canopy',
    podium: 1,
    note: '临崖商业综合体：首层架空让出坡道，坡道把人从下层送上裙房。',
  },
  silo_tank_house: {
    name: '罐体附属房',
    massing: '圆柱罐体 + 框架操作平台',
    terraces: 1,
    roof: 'flat',
    podium: 0,
    note: '化工厂罐区：储罐才是主体，操作房只是一层附属体量。',
  },
  chimney_stack: {
    name: '烟囱附房',
    massing: '矮附房 + 一根高耸排风塔',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '老电厂与通风系统：厂房旁边那根排风塔本身就是地标。',
  },
  awning_row: {
    name: '遮阳篷临街排',
    massing: '连续布篷沿街排开，木构铺面',
    terraces: 0,
    roof: 'pitched',
    podium: 0,
    note: '磁器口临江老铺：一排布篷把江风与日头一起挡在外面。',
  },
  vault_shop: {
    name: '拱顶店面',
    massing: '拱券门面 + 拱顶内壳',
    terraces: 0,
    roof: 'vault',
    podium: 0,
    note: '防空洞式拱券改成的门面，是山城地下空间留下的痕迹。',
  },
  school_yard: {
    name: '坡地教学楼',
    massing: '教学楼贴坡退台 + 操场挡墙',
    terraces: 1,
    roof: 'flat',
    podium: 1,
    note: '山城学校：操场只能在坡上挖平，教学楼贴坡退台接住它。',
  },
  pump_station: {
    name: '沿江泵房',
    massing: '泵房 + 闸门与管廊',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '沿江防洪泵站：房小闸大，闸门才是真正的主体。',
  },
  overpass_shop: {
    name: '桥下商铺',
    massing: '高架桥柱间塞进的小店铺',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '重庆高架桥下全是商铺：柱网之间的缝隙就是铺面。',
  },
  glass_hall: {
    name: '超大跨馆',
    massing: '超大跨无柱空间 + 幕墙',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '家居卖场：跨度大到没有一根柱子，幕墙只是挂在钢架上。',
  },
  cable_station: {
    name: '索道站',
    massing: '矮候车厅 + 一座索道塔',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '长江索道：站房矮，塔高，缆绳跨江而过。',
  },
  depot_shed: {
    name: '车辆段库房',
    massing: '大跨库房 + 轨道穿出洞口',
    terraces: 0,
    roof: 'shed',
    podium: 0,
    note: '轻轨车辆段：库房大门正对轨道，列车从洞口开出来。',
  },
  hangar_shell: {
    name: '机库壳',
    massing: '超大跨机库 + 整幅吊装门',
    terraces: 0,
    roof: 'vault',
    podium: 0,
    note: '机场机库：门大到飞机能开进去，屋顶是一片薄壳。',
  },
  river_apron: {
    name: '滨江挑台',
    massing: '房子让开，临江挑出平台与栏板',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '滨江路观景平台：把体量让开，只把平台挑到江边。',
  },
  rail_cut_base: {
    name: '穿楼轨道基座',
    massing: '底部让出门洞，基座整个架空',
    terraces: 0,
    roof: 'flat',
    podium: 1,
    note: '李子坝轨道穿楼的基座段：门洞把轨道整个收进去。',
  },
  barge_stilt: {
    name: '趸船吊脚',
    massing: '木构柱脚插进江滩，屋面挑向江面',
    terraces: 0,
    roof: 'pitched',
    podium: 0,
    note: '江边货栈：柱脚打进滩地，屋面挑出江面用来收雨。',
  },
  deco_bank: {
    name: '民国银行',
    massing: '对称立面 + 竖向线脚 + 深挑檐',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '抗战金融街：银行立面讲对称与竖线，重庆的湿气让挑檐加深。',
  },
  farm_terrace: {
    name: '梯坎农舍',
    massing: '独栋坡顶 + 屋前一级级菜地',
    terraces: 1,
    roof: 'hip',
    podium: 0,
    note: '梯坎边农居：屋前的坡被一级级开垦成菜地。',
  },
  power_hall: {
    name: '电厂汽机厂房',
    massing: '极大跨厂房 + 高侧窗',
    terraces: 0,
    roof: 'sawtooth',
    podium: 0,
    note: '老电厂：汽机厂房跨度极大，屋面高侧窗是给汽轮机抢的天光。',
  },
  grain_silo_bank: {
    name: '筒仓组',
    massing: '成组圆柱筒仓 + 顶部输送廊',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '粮库：一排圆柱筒仓，顶部输送廊把它们串成一条线。',
  },
  tiered_market: {
    name: '阶梯式市场棚',
    massing: '层层退台的货棚堆叠',
    terraces: 3,
    roof: 'shed',
    podium: 0,
    note: '朝天门多层货棚：每层退一截，摊主把每一层都占满。',
  },
  station_kiosk: {
    name: '出入口小亭',
    massing: '独立小亭 + 雨棚 + 扶梯口',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '地铁出入口：一个小亭加一段雨棚，人从这里下到轨道层。',
  },
  dormitory_slab: {
    name: '学生宿舍板',
    massing: '窄面宽板楼 + 连续外廊',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '大学宿舍：房间小、人多，用外廊串起来最省内部走廊。',
  },
  office_slab: {
    name: '写字楼板',
    massing: '规整幕墙板楼 + 底层裙房',
    terraces: 0,
    roof: 'flat',
    podium: 1,
    note: '写字楼：立面按幕墙分格，裙房吃下沿街商业。',
  },
  roof_top_works: {
    name: '屋顶构筑物',
    massing: '屋面小房 + 水箱 + 楼梯出口',
    terraces: 0,
    roof: 'flat',
    podium: 0,
    note: '屋顶房：水箱间与楼梯出口，是重庆楼顶最常见的构筑物。',
  },
  street_wall_row: {
    name: '老城街墙联排',
    massing: '连续贴街面宽的老屋联排',
    terraces: 0,
    roof: 'pitched',
    podium: 0,
    note: '老城联排：屋面高低不齐，一户挨一户贴着街口连成街墙。',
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

  /* ---------------- 新增：老城与坡街低层 ---------------- */
  shibati_row: {
    id: 'shibati_row',
    name: '十八梯式爬坡老街店面',
    region: '渝中十八梯、磁器口坡街',
    form: 'stepped_street_wall',
    summary: '底商沿坡一级级跌落，上部是跟着坡往上爬的木构住宅。',
    rule: '坡街的地面本身就是台阶，铺面不跟坡就接不上人行道。',
    volume: {
      strategy: '台阶式沿街面 + 上部顺坡退台',
      inset: 0.2,
      terraceLevels: 3,
      terraceInset: 0.9,
      terraceRise: 3.0,
      cantilever: { side: 'street', distance: 1.3, fromFloor: 0 },
      baseClearance: 0,
      description: '底商按 1.5 m 一级跌落，住宅体量顺坡向上退台。',
    },
    roof: { form: 'pitched', pitch: 0.3, overhang: 0.7, parapet: 0, tank: false, description: '小坡瓦顶，屋面随坡高低错落。' },
    facade: { style: FACADE.brick, density: 0.5, bayWidth: 2.6, windowRows: 'per-floor', sill: 0.85, glassBand: false, description: '旧砖与木板混砌，窗小而密。' },
    ground: { mode: 'shop', height: 3.0, openRatio: 0.5, description: '底商沿坡逐级开门面，柱脚落在台阶上。' },
    attachments: [
      { kind: 'steps', count: 4, description: '跌落台阶式店面基座。' },
      { kind: 'awning', count: 4, spacing: 2.8, description: '逐级遮阳布篷。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 2.9, offset: 0, min: 2, max: 5 },
    triangleBudget: 200,
  },

  ciqikou_old_shop: {
    id: 'ciqikou_old_shop',
    name: '磁器口式老铺面',
    region: '磁器口古镇、沙坪坝老街',
    form: 'awning_row',
    summary: '临江低层木构铺面，屋下一排连续布篷。',
    rule: '磁器口一线的铺面沿江一字排开，遮阳的布篷必须连成一片才挡得住坡上的日头。',
    volume: {
      strategy: '一字排开低层铺面 + 深挑檐',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 2.0, fromFloor: 0 },
      baseClearance: 0,
      description: '面宽窄、进深大，檐口一次挑出 2 m 把整条街罩住。',
    },
    roof: { form: 'pitched', pitch: 0.28, overhang: 1.1, parapet: 0, tank: false, description: '深檐小坡顶，出檐大到能挡整条街的雨。' },
    facade: { style: FACADE.brick, density: 0.45, bayWidth: 2.4, windowRows: 'ground', sill: 0.7, glassBand: false, description: '木板墙裙，二层是密排小窗。' },
    ground: { mode: 'shop', height: 3.2, openRatio: 0.6, description: '底层整面拆开做铺面，货直接堆在人行道上。' },
    attachments: [
      { kind: 'awning', count: 4, spacing: 2.6, description: '沿街连续布篷。' },
      { kind: 'canopy', count: 1, description: '挑檐下的通长雨棚。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 3.1, offset: 0, min: 1, max: 3 },
    triangleBudget: 160,
  },

  old_low_rise: {
    id: 'old_low_rise',
    name: '老城低层联排',
    region: '渝中、江北老城街坊',
    form: 'street_wall_row',
    summary: '面宽窄、层数少，一户挨一户贴着街口连成街墙的老屋。',
    rule: '老城地块小、临街面窄，低层联排是唯一能把街墙连续起来的排法。',
    volume: {
      strategy: '窄面宽联排 + 屋面高低错落',
      inset: 0.2,
      terraceLevels: 1,
      terraceInset: 0.4,
      terraceRise: 2.9,
      cantilever: { side: 'street', distance: 1.1, fromFloor: 0 },
      baseClearance: 0,
      description: '面宽 6~12 m，屋面按户错高，形成不整齐的天际线。',
    },
    roof: { form: 'pitched', pitch: 0.3, overhang: 0.6, parapet: 0, tank: false, description: '小坡顶，逐户错高。' },
    facade: { style: FACADE.plaster, density: 0.5, bayWidth: 2.3, windowRows: 'per-floor', sill: 0.85, glassBand: false, description: '白灰墙、窄木窗。' },
    ground: { mode: 'shop', height: 2.9, openRatio: 0.4, description: '底层门面窄，多为自家铺面。' },
    attachments: [
      { kind: 'awning', count: 2, spacing: 3.0, description: '门口遮阳篷。' },
      { kind: 'ac_unit', count: 2, spacing: 3.2, size: [0.78, 0.5, 0.34], description: '外挂空调机位。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 2.9, offset: 0, min: 1, max: 4 },
    triangleBudget: 140,
  },

  tanjin_dock_stilt: {
    id: 'tanjin_dock_stilt',
    name: '码头趸船式临江吊脚',
    region: '朝天门、寸滩江岸货栈',
    form: 'barge_stilt',
    summary: '木构柱脚插进江滩、屋面挑向江面的临江货栈。',
    rule: '江岸没有平土，货栈把木柱直接打进滩地，屋面挑出江面躲雨。',
    volume: {
      strategy: '柱脚入滩 + 屋面临江挑出',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'river', distance: 2.4, fromFloor: 0 },
      baseClearance: 2.2,
      description: '底层架空 2.2 m 露出木柱，屋面挑出江面 2.4 m。',
    },
    roof: { form: 'pitched', pitch: 0.26, overhang: 1.0, parapet: 0, tank: false, description: '大坡木构屋面，出檐极深。' },
    facade: { style: FACADE.brick, density: 0.4, bayWidth: 2.6, windowRows: 'ground', sill: 0.8, glassBand: false, description: '木墙为主，洞口大而少。' },
    ground: { mode: 'stilt', height: 2.2, openRatio: 0.8, description: '底层架空成廊，堆货与停船。' },
    attachments: [
      { kind: 'canopy', count: 1, description: '临江挑檐。' },
      { kind: 'crane', count: 1, description: '吊货的挑杆。' },
      { kind: 'dryrack', count: 1, spacing: 3.0, size: [1.8, 0.06, 0.06], description: '廊下晾衣杆。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 1, max: 3 },
    triangleBudget: 170,
  },

  hongyadong_stilt: {
    id: 'hongyadong_stilt',
    name: '洪崖洞式吊脚楼群',
    region: '渝中洪崖洞、嘉陵江崖线',
    form: 'cliff_bridge_house',
    summary: '整片贴崖吊起、层层出挑、招牌灯箱挂满的老街楼群。',
    rule: '崖上没有平地，洪崖洞把房子一层层挑出崖口，柱脚落到崖下江边。',
    volume: {
      strategy: '跨崖架空 + 多层出挑',
      inset: 0,
      terraceLevels: 2,
      terraceInset: 0,
      terraceRise: 3.1,
      cantilever: { side: 'river', distance: 1.8, fromFloor: 0 },
      baseClearance: 3.4,
      description: '底层架空 3.4 m，每层向江面再挑 0.6 m。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.6, parapet: 0.7, tank: true, description: '平顶女儿墙，屋面是观江平台。' },
    facade: { style: FACADE.brick, density: 0.55, bayWidth: 2.4, windowRows: 'per-floor', sill: 0.85, glassBand: false, description: '木栏窗与密集招牌。' },
    ground: { mode: 'stilt', height: 3.4, openRatio: 0.85, description: '底层完全架空，柱脚插在崖下石壁。' },
    attachments: [
      { kind: 'signboard', count: 5, spacing: 2.6, description: '层层挂出的灯箱招牌。' },
      { kind: 'balcony', count: 3, spacing: 3.0, size: [1.6, 0.9, 0.06], description: '挑出的木栏杆阳台。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 3.1, offset: 0, min: 3, max: 8 },
    triangleBudget: 220,
  },

  slope_canopy_market: {
    id: 'slope_canopy_market',
    name: '坡坎棚架小市场',
    region: '渝中坡坎、江北菜市棚',
    form: 'canopy_market',
    summary: '雨棚顶着一层层摊棚、层层叠在坡坎上的小市场。',
    rule: '坡坎上平地不够，摊主把棚一层层往上叠，雨棚就是全部的遮雨手段。',
    volume: {
      strategy: '雨棚 + 层叠摊棚',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 2.6, fromFloor: 0 },
      baseClearance: 2.8,
      description: '底层架空 2.8 m 作棚架，摊棚一层层往上叠。',
    },
    roof: { form: 'shed', pitch: 0.08, overhang: 0.8, parapet: 0, tank: false, description: '单坡铁皮棚架，棚顶再压一层摊棚。' },
    facade: { style: FACADE.workshop, density: 0.25, bayWidth: 3.75, windowRows: 'band', sill: 2.6, glassBand: false, description: '基本无窗，全靠柱与棚。' },
    ground: { mode: 'open', height: 2.8, openRatio: 0.9, description: '底层四通透空，柱间就是摊位。' },
    attachments: [
      { kind: 'canopy', count: 1, description: '整片雨棚。' },
      { kind: 'shed', count: 2, description: '层叠的摊棚。' },
      { kind: 'columns', count: 8, spacing: 3.0, description: '棚架钢柱。' },
    ],
    levels: { floorHeight: 2.8, offset: 0, min: 1, max: 3 },
    triangleBudget: 200,
  },

  market_shed_tier: {
    id: 'market_shed_tier',
    name: '阶梯式批发市场棚',
    region: '朝天门、果园港市场',
    form: 'tiered_market',
    summary: '层层退台的货棚堆叠、每层都摆满摊位的批发市场。',
    rule: '朝天门货多地少，摊位只能一层层往后退台叠上去。',
    volume: {
      strategy: '层层退台货棚',
      inset: 0,
      terraceLevels: 3,
      terraceInset: 1.6,
      terraceRise: 3.6,
      cantilever: { side: 'street', distance: 1.4, fromFloor: 0 },
      baseClearance: 4.2,
      description: '底层通高 4.2 m，其上三层货棚各退 1.6 m。',
    },
    roof: { form: 'shed', pitch: 0.05, overhang: 0.7, parapet: 0, tank: false, description: '轻钢棚顶，逐层错落。' },
    facade: { style: FACADE.workshop, density: 0.3, bayWidth: 3.75, windowRows: 'high-band', sill: 3.0, glassBand: true, description: '高窗带在上，下面全是卷帘门。' },
    ground: { mode: 'shop', height: 4.2, openRatio: 0.75, description: '底层通长卷帘门。' },
    attachments: [
      { kind: 'shed', count: 3, description: '逐层退台的货棚。' },
      { kind: 'shutter', count: 4, spacing: 5.0, description: '卷帘门。' },
      { kind: 'canopy', count: 1, description: '沿街雨棚。' },
    ],
    levels: { floorHeight: 3.6, offset: 0, min: 1, max: 5 },
    triangleBudget: 240,
  },

  furniture_mall: {
    id: 'furniture_mall',
    name: '家居卖场大跨馆',
    region: '江北嘴、南坪商圈卖场',
    form: 'glass_hall',
    summary: '超大跨无柱空间、幕墙直接挂在钢架上的家居卖场。',
    rule: '卖场要摆得下整套餐桌，跨度大到不能有柱子，幕墙只能挂在结构外面。',
    volume: {
      strategy: '超大跨无柱空间 + 通高幕墙',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 2.6, fromFloor: 0 },
      baseClearance: 7.0,
      description: '通高 7 m 无柱，入口雨棚挑出 2.6 m。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.6, parapet: 1.0, tank: true, description: '平顶带高女儿墙，屋面布采光天窗带。' },
    facade: { style: FACADE.glass, density: 0.8, bayWidth: 3.4, windowRows: 'per-floor', sill: 0.3, glassBand: true, description: '通高玻璃幕墙 + 横向铝板分格。' },
    ground: { mode: 'shop', height: 7.0, openRatio: 0.6, description: '底层是通高展厅与大门厅。' },
    attachments: [
      { kind: 'canopy', count: 1, description: '入口雨棚。' },
      { kind: 'skylight', count: 2, description: '屋面采光天窗带。' },
      { kind: 'tank', count: 1, description: '屋顶设备房。' },
    ],
    levels: { floorHeight: 7.0, offset: 0, min: 1, max: 3 },
    triangleBudget: 280,
  },

  flood_control_pump: {
    id: 'flood_control_pump',
    name: '沿江防洪泵站',
    region: '朝天门、磁器口江岸泵房',
    form: 'pump_station',
    summary: '小泵房配大闸门与管廊的沿江防洪设施。',
    rule: '重庆汛期江水涨得急，泵站的闸门和管廊才是主体，房子只是操作间。',
    volume: {
      strategy: '泵房 + 临江闸门',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'river', distance: 2.0, fromFloor: 0 },
      baseClearance: 0.8,
      description: '沿江一侧挑出 2 m 作闸门与出水管廊。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.5, parapet: 0.5, tank: false, description: '平顶，女儿墙压住管廊口。' },
    facade: { style: FACADE.concreteRoof, density: 0.2, bayWidth: 3.4, windowRows: 'high-band', sill: 2.4, glassBand: false, description: '实墙为主，只有高窗带。' },
    ground: { mode: 'platform', height: 0.8, openRatio: 0.25, description: '底层半在水面以下，是过水涵洞。' },
    attachments: [
      { kind: 'sluice', count: 1, description: '临江闸门与闸墩。' },
      { kind: 'pipe', count: 2, spacing: 2.0, description: '出水管廊。' },
      { kind: 'canopy', count: 1, description: '操作平台雨棚。' },
    ],
    levels: { floorHeight: 4.2, offset: 0, min: 1, max: 2 },
    triangleBudget: 170,
  },

  vault_arcade_shop: {
    id: 'vault_arcade_shop',
    name: '拱券门面老店',
    region: '渝中防空洞改造商铺',
    form: 'vault_shop',
    summary: '一连串拱券开在街面上、顶部拱壳收口的低层老店。',
    rule: '重庆防空洞改造出来的门面天然带拱券，拱券比方窗更省料也更结实。',
    volume: {
      strategy: '拱券门面 + 拱顶内壳',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 1.2, fromFloor: 0 },
      baseClearance: 0,
      description: '沿街一串拱券，券脚外挑 1.2 m 兼作雨棚脚。',
    },
    roof: { form: 'vault', pitch: 0, overhang: 0.4, parapet: 0, tank: false, description: '浅拱顶压住券洞。' },
    facade: { style: FACADE.plaster, density: 0.4, bayWidth: 3.0, windowRows: 'ground', sill: 0.5, glassBand: false, description: '拱券洞与素墙交替。' },
    ground: { mode: 'arcade', height: 3.4, openRatio: 0.55, description: '券洞下是通长店招与货台。' },
    attachments: [
      { kind: 'arcade', count: 3, spacing: 3.0, description: '拱券门洞。' },
      { kind: 'vault', count: 1, description: '顶部拱壳。' },
      { kind: 'awning', count: 2, spacing: 3.4, description: '券脚遮阳篷。' },
    ],
    levels: { floorHeight: 3.2, offset: 0, min: 1, max: 3 },
    triangleBudget: 320,
  },

  overpass_shop: {
    id: 'overpass_shop',
    name: '高架桥下商铺',
    region: '渝中、南坪高架沿线',
    form: 'overpass_shop',
    summary: '塞在高架桥柱网之间、只靠桥板当屋顶的小铺面。',
    rule: '高架桥下是重庆最便宜也最抢手的铺面，桥板直接就是屋顶。',
    volume: {
      strategy: '柱间塞铺面 + 桥板当顶',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 1.6, fromFloor: 0 },
      baseClearance: 0,
      description: '铺面顶到桥板底，只在临街一侧开门。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.4, parapet: 0.3, tank: false, description: '顶就是桥板底面，只压一道薄檐。' },
    facade: { style: FACADE.shop, density: 0.4, bayWidth: 3.2, windowRows: 'ground', sill: 0.5, glassBand: false, description: '通长店招，夜里灯箱最亮。' },
    ground: { mode: 'shop', height: 3.0, openRatio: 0.7, description: '朝街一面临街一面是桥墩。' },
    attachments: [
      { kind: 'signboard', count: 3, spacing: 2.8, description: '灯箱招牌。' },
      { kind: 'canopy', count: 1, description: '桥下垂出的雨篷。' },
      { kind: 'awning', count: 2, spacing: 3.0, description: '遮阳篷。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 1, max: 2 },
    triangleBudget: 260,
  },

  ramp_podium_mall: {
    id: 'ramp_podium_mall',
    name: '坡道裙房商场',
    region: '临崖商业综合体',
    form: 'ramp_podium',
    summary: '首层架空让出一条长坡道，直通二层的裙房商场。',
    rule: '临崖地块上下高差十几米，商场干脆把首层架空，坡道当主入口。',
    volume: {
      strategy: '架空首层 + 侧向坡道',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'ramp', distance: 2.2, fromFloor: 0 },
      baseClearance: 4.5,
      description: '首层架空 4.5 m，坡道自下沿街一侧盘旋上行。',
    },
    roof: { form: 'canopy', pitch: 0.03, overhang: 0.6, parapet: 0.8, tank: true, description: '裙房屋面带设备房与女儿墙。' },
    facade: { style: FACADE.glass, density: 0.75, bayWidth: 3.0, windowRows: 'per-floor', sill: 0.4, glassBand: true, description: '通高玻璃 + 横向线脚。' },
    ground: { mode: 'open', height: 4.5, openRatio: 0.75, description: '架空层全开敞，柱子之间是坡道与停车。' },
    attachments: [
      { kind: 'ramp', count: 1, description: '侧向坡道。' },
      { kind: 'canopy', count: 1, description: '坡道雨棚。' },
      { kind: 'tank', count: 1, description: '屋顶设备房。' },
    ],
    levels: { floorHeight: 4.2, offset: 0, min: 2, max: 8 },
    triangleBudget: 220,
  },

  terrace_farmhouse: {
    id: 'terrace_farmhouse',
    name: '梯坎边农舍',
    region: '南山、江北梯坎农居',
    form: 'farm_terrace',
    summary: '独栋坡顶小院、屋前一级级开垦成菜地的农居。',
    rule: '坡地农居把屋前的坡一级级开垦成菜地，既排水又种地。',
    volume: {
      strategy: '独栋坡顶 + 屋前梯坎',
      inset: 0.6,
      terraceLevels: 1,
      terraceInset: 0.5,
      terraceRise: 0,
      cantilever: { side: 'view', distance: 1.6, fromFloor: 0 },
      baseClearance: 0.2,
      description: '独栋退到台地内，屋前留出 1.6 m 平台接梯坎。',
    },
    roof: { form: 'hip', pitch: 0.34, overhang: 0.8, parapet: 0, tank: false, description: '四坡瓦顶，坡度大排雾水。' },
    facade: { style: FACADE.plaster, density: 0.45, bayWidth: 2.5, windowRows: 'per-floor', sill: 0.9, glassBand: false, description: '素墙小窗，屋前有晾晒的架子。' },
    ground: { mode: 'platform', height: 0.3, openRatio: 0.45, description: '底层是架起的平台与农具棚。' },
    attachments: [
      { kind: 'terrace_wall', count: 3, description: '屋前一级级挡土坎。' },
      { kind: 'dryrack', count: 2, spacing: 3.0, size: [2.0, 0.06, 0.06], description: '晾晒架。' },
      { kind: 'canopy', count: 1, description: '入口雨棚。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 1, max: 3 },
    triangleBudget: 170,
  },

  roof_utility_house: {
    id: 'roof_utility_house',
    name: '屋顶设备房',
    region: '全区各屋顶',
    form: 'roof_top_works',
    summary: '楼顶的水箱间、楼梯出口与排风管组成的小房子。',
    rule: '重庆楼顶被当成第二层地面，水箱间与楼梯出口是每栋楼都要有的小房子。',
    volume: {
      strategy: '屋面小房 + 水箱 + 楼梯出口',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'none', distance: 0, fromFloor: 0 },
      baseClearance: 0,
      description: '体量压在屋面上，不改变主楼轮廓。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.3, parapet: 0.35, tank: false, description: '小房平顶，屋面一圈矮女儿墙。' },
    facade: { style: FACADE.plinth, density: 0.2, bayWidth: 3.0, windowRows: 'band', sill: 1.8, glassBand: false, description: '素混凝土，只开高窗。' },
    ground: { mode: 'platform', height: 0.2, openRatio: 0.2, description: '直接坐在主楼屋面上。' },
    attachments: [
      { kind: 'tank', count: 2, description: '屋面水箱。' },
      { kind: 'vent', count: 3, spacing: 1.6, description: '排风管与帽。' },
      { kind: 'antenna', count: 1, description: '楼梯间天线。' },
    ],
    levels: { floorHeight: 2.6, offset: 0, min: 1, max: 2 },
    triangleBudget: 130,
  },

  vent_stack_annex: {
    id: 'vent_stack_annex',
    name: '排风塔附房',
    region: '老厂区、地下车库通风口',
    form: 'chimney_stack',
    summary: '一间矮附房加一根高耸排风塔的附属建筑。',
    rule: '重庆雾大，靠自然通风散不掉湿气，老厂房与车库顶上都立着排风塔。',
    volume: {
      strategy: '矮附房 + 高排风塔',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'none', distance: 0, fromFloor: 0 },
      baseClearance: 0,
      description: '附房贴主楼，塔身从附房屋面升到十几米。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.3, parapet: 0.4, tank: false, description: '附房屋面是塔的基座。' },
    facade: { style: FACADE.plinth, density: 0.2, bayWidth: 3.0, windowRows: 'high-band', sill: 2.2, glassBand: false, description: '素混凝土墙，高窗带。' },
    ground: { mode: 'platform', height: 0.2, openRatio: 0.25, description: '设备基座，几乎不开门。' },
    attachments: [
      { kind: 'stack', count: 1, description: '排风塔。' },
      { kind: 'vent', count: 2, description: '塔顶排风帽。' },
      { kind: 'pipe', count: 2, spacing: 1.4, description: '接管廊的管道。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 1, max: 2 },
    triangleBudget: 140,
  },

  market_loft: {
    id: 'market_loft',
    name: '老市场改造Loft',
    region: '南坪、菜园坝老市场改建',
    form: 'loft_low_rise',
    summary: '老市场加建阁楼、底层摊铺保留的改造体量。',
    rule: '老市场结构不能拆，改造的办法是在屋面上加一层阁楼当工作室。',
    volume: {
      strategy: '保留底商 + 屋面加建阁楼',
      inset: 0,
      terraceLevels: 1,
      terraceInset: 0.6,
      terraceRise: 2.8,
      cantilever: { side: 'street', distance: 1.5, fromFloor: 0 },
      baseClearance: 0,
      description: '原结构不动，屋面加建一层退进 0.6 m 的阁楼。',
    },
    roof: { form: 'pitched', pitch: 0.26, overhang: 0.7, parapet: 0, tank: false, description: '阁楼坡顶，与老屋坡向一致。' },
    facade: { style: FACADE.brick, density: 0.5, bayWidth: 3.0, windowRows: 'per-floor', sill: 0.9, glassBand: false, description: '老砖墙配大玻璃窗。' },
    ground: { mode: 'shop', height: 3.4, openRatio: 0.65, description: '底层仍是原来的摊位。' },
    attachments: [
      { kind: 'canopy', count: 1, description: '沿街雨棚。' },
      { kind: 'grille', count: 3, spacing: 3.4, description: '加建层防盗网。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 2.8, offset: 0, min: 2, max: 4 },
    triangleBudget: 260,
  },

  /* ---------------- 新增：坡地独栋与轨道 ---------------- */
  nanshan_hill_villa: {
    id: 'nanshan_hill_villa',
    name: '南山式坡地独栋住宅',
    region: '南山、江北山麓别墅区',
    form: 'hillside_villa',
    summary: '顺等高线摆的独栋住宅，坡顶加观景平台。',
    rule: '南山一带坡地连片，独栋顺着等高线摆，用坡顶而不是平顶排雾水。',
    volume: {
      strategy: '独栋顺坡 + 平台外挑',
      inset: 0.7,
      terraceLevels: 1,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'view', distance: 2.6, fromFloor: 0 },
      baseClearance: 0.5,
      description: '首层退到台地内，向观景面外挑 2.6 m 成平台。',
    },
    roof: { form: 'hip', pitch: 0.38, overhang: 0.9, parapet: 0, tank: false, description: '四坡瓦顶，出檐深，坡度大排雨水。' },
    facade: { style: FACADE.glass, density: 0.7, bayWidth: 3.2, windowRows: 'per-floor', sill: 0.25, glassBand: false, description: '落地窗朝向江面。' },
    ground: { mode: 'platform', height: 0.5, openRatio: 0.45, description: '底层架起成平台与柱，坡地填土很少。' },
    attachments: [
      { kind: 'balcony', count: 1, spacing: 6, size: [2.6, 1.0, 0.06], description: '观景平台与栏杆。' },
      { kind: 'terrace_wall', count: 2, description: '平台下的挡土坎。' },
      { kind: 'canopy', count: 1, description: '入口雨棚。' },
    ],
    levels: { floorHeight: 3.2, offset: 0, min: 2, max: 4 },
    triangleBudget: 150,
  },

  liziba_cut: {
    id: 'liziba_cut',
    name: '李子坝式穿楼轨道基座',
    region: '李子坝、单轨穿楼段',
    form: 'rail_cut_base',
    summary: '底部整个架空成门洞给轨道、基座悬空的上部体量。',
    rule: '轨道从楼里穿过时，基座必须整个架空成门洞，否则列车过不去。',
    volume: {
      strategy: '底部架空门洞 + 上部体量',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'rail', distance: 1.2, fromFloor: 0 },
      baseClearance: 9.2,
      description: '轨道面上下各留出门洞，基座墩子落在轨道两侧。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.5, parapet: 0.9, tank: true, description: '平顶带女儿墙与设备间。' },
    facade: { style: FACADE.concreteRoof, density: 0.45, bayWidth: 2.9, windowRows: 'per-floor', sill: 0.9, glassBand: false, description: '门洞段用实墙墩，上部常规开窗。' },
    ground: { mode: 'portal', height: 9.2, openRatio: 0.65, description: '门洞完全掏空，轨道从中穿过。' },
    attachments: [
      { kind: 'portal', count: 1, description: '轨道门洞与门楣。' },
      { kind: 'canopy', count: 1, description: '门洞上方挑出的雨棚。' },
      { kind: 'tank', count: 1, description: '屋顶水箱间。' },
    ],
    levels: { floorHeight: 3.2, offset: 4, min: 4, max: 12 },
    triangleBudget: 160,
  },

  rail_worker_slab: {
    id: 'rail_worker_slab',
    name: '铁路职工单身宿舍',
    region: '渝中、沙坪坝铁路沿线',
    form: 'sawtooth_dormitory',
    summary: '锯齿屋面、层层外挂走廊的铁路系统单身宿舍。',
    rule: '铁路系统的单身宿舍成排挂在轨道边，走廊式的板楼既省造价又离站近。',
    volume: {
      strategy: '长条板楼 + 密集外廊',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'corridor', distance: 1.5, fromFloor: 1 },
      baseClearance: 0,
      description: '长边通长外廊，端头外挂楼梯间。',
    },
    roof: { form: 'sawtooth', pitch: 0, overhang: 0.4, parapet: 0.4, tank: true, description: '锯齿屋面兼作检修与晾晒平台。' },
    facade: { style: FACADE.plaster, density: 0.8, bayWidth: 2.4, windowRows: 'per-floor', sill: 1.0, glassBand: false, description: '等距小窗，墙裙深色。' },
    ground: { mode: 'open', height: 2.9, openRatio: 0.45, description: '底层架空成敞厅。' },
    attachments: [
      { kind: 'corridor', count: 1, description: '连续外廊与廊柱。' },
      { kind: 'stair_core', count: 1, description: '端头楼梯间。' },
      { kind: 'dryrack', count: 2, spacing: 4.0, size: [2.0, 0.06, 0.06], description: '走廊晾衣杆。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 2.85, offset: 0, min: 4, max: 8 },
    triangleBudget: 340,
  },

  factory_worker_dorm: {
    id: 'factory_worker_dorm',
    name: '老厂区家属宿舍',
    region: '九龙坡、江北老工业区',
    form: 'sawtooth_dormitory',
    summary: '老厂旁边成排的家属宿舍，带食堂与澡堂的附属体量。',
    rule: '老厂区把宿舍、澡堂、食堂堆在一起，厂区生活自成一片。',
    volume: {
      strategy: '成排板楼 + 端头附属房',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'corridor', distance: 1.4, fromFloor: 1 },
      baseClearance: 0,
      description: '板楼外挂走廊，端头接出食堂一类附属体量。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.35, parapet: 0.5, tank: true, description: '平顶水箱间，屋面是晒场。' },
    facade: { style: FACADE.apartment, density: 0.75, bayWidth: 2.5, windowRows: 'per-floor', sill: 0.95, glassBand: false, description: '规整小窗，阳台外晒。' },
    ground: { mode: 'open', height: 3.0, openRatio: 0.4, description: '底层敞厅停放自行车。' },
    attachments: [
      { kind: 'corridor', count: 1, description: '外廊与栏杆。' },
      { kind: 'annex', count: 1, description: '端头食堂附房。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 2.95, offset: 0, min: 4, max: 8 },
    triangleBudget: 200,
  },

  university_dorm: {
    id: 'university_dorm',
    name: '大学宿舍楼',
    region: '沙坪坝、南岸高校区',
    form: 'dormitory_slab',
    summary: '窄面宽板楼加连续外廊、屋顶全是晾衣杆的学生宿舍。',
    rule: '高校区地价紧，宿舍一律做成窄板加外廊，房间小、外廊就是走廊。',
    volume: {
      strategy: '窄板楼 + 连续外廊',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'corridor', distance: 1.5, fromFloor: 1 },
      baseClearance: 0,
      description: '长边通长外廊，端头外挂楼梯间。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.35, parapet: 0.5, tank: true, description: '平顶带水箱间，屋面全是晒台。' },
    facade: { style: FACADE.apartment, density: 0.8, bayWidth: 2.4, windowRows: 'per-floor', sill: 1.0, glassBand: false, description: '等距小窗，外廊上挂满衣服。' },
    ground: { mode: 'open', height: 2.9, openRatio: 0.4, description: '底层架空成敞厅，停自行车。' },
    attachments: [
      { kind: 'corridor', count: 1, description: '连续外廊与廊柱。' },
      { kind: 'stair_core', count: 1, description: '端头楼梯间。' },
      { kind: 'dryrack', count: 3, spacing: 4.0, size: [2.2, 0.06, 0.06], description: '外廊晾衣杆。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 2.9, offset: 0, min: 4, max: 8 },
    triangleBudget: 380,
  },

  /* ---------------- 新增：学校、医院、社区与办公 ---------------- */
  school_yard_block: {
    id: 'school_yard_block',
    name: '山城学校教学楼',
    region: '渝中、沙坪坝、南坪学校',
    form: 'school_yard',
    summary: '贴坡退台的教学楼，配一道圈住操场的挡土墙。',
    rule: '山城的操场只能在坡上挖平，挡墙就是操场的一边，教学楼顺着坡退台。',
    volume: {
      strategy: '贴坡退台教学楼 + 操场挡墙',
      inset: 0.5,
      terraceLevels: 2,
      terraceInset: 1.2,
      terraceRise: 3.4,
      cantilever: { side: 'yard', distance: 1.2, fromFloor: 0 },
      baseClearance: 0.6,
      description: '教学部分层退台，底部挡墙高 1.8 m 保住操场。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.6, parapet: 0.9, tank: true, description: '平顶女儿墙，屋面是操场看台与旗杆台。' },
    facade: { style: FACADE.apartment, density: 0.6, bayWidth: 3.0, windowRows: 'per-floor', sill: 0.85, glassBand: false, description: '大窗教室带，窗洞等距成排。' },
    ground: { mode: 'platform', height: 0.6, openRatio: 0.35, description: '底层架高做架空层与门厅。' },
    attachments: [
      { kind: 'terrace_wall', count: 3, description: '操场挡土墙。' },
      { kind: 'balcony', count: 3, spacing: 4.5, size: [2.4, 1.0, 0.06], description: '走廊外挑平台。' },
      { kind: 'flagpole', count: 1, description: '屋面旗杆台。' },
      { kind: 'tank', count: 1, description: '屋顶水箱间。' },
    ],
    levels: { floorHeight: 3.4, offset: 0, min: 3, max: 6 },
    triangleBudget: 220,
  },

  hospital_podium: {
    id: 'hospital_podium',
    name: '坡地医院裙楼',
    region: '渝中、江北医院',
    form: 'podium_garden',
    summary: '大跨门厅加逐层退台、屋顶做成花园平台的医院裙楼。',
    rule: '医院要在大坡上做平场，裙楼把高差吃成一个平台，屋顶再退成花园。',
    volume: {
      strategy: '大跨门厅 + 退台裙房',
      inset: 0.4,
      terraceLevels: 3,
      terraceInset: 1.6,
      terraceRise: 3.6,
      cantilever: { side: 'entry', distance: 2.4, fromFloor: 0 },
      baseClearance: 4.8,
      description: '首层门厅通高 4.8 m 并挑出 2.4 m，上部逐层退台。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.8, parapet: 1.0, tank: true, description: '平顶带女儿墙，屋面是花园平台。' },
    facade: { style: FACADE.glass, density: 0.75, bayWidth: 3.0, windowRows: 'per-floor', sill: 0.35, glassBand: true, description: '通高玻璃门厅与横向线脚。' },
    ground: { mode: 'portal', height: 4.8, openRatio: 0.6, description: '门厅整面开敞，门前是接驳广场。' },
    attachments: [
      { kind: 'canopy', count: 1, description: '门厅雨棚。' },
      { kind: 'garden', count: 2, description: '屋顶花园与花池。' },
      { kind: 'tank', count: 1, description: '屋顶设备房。' },
    ],
    levels: { floorHeight: 3.6, offset: 0, min: 4, max: 12 },
    triangleBudget: 230,
  },

  community_service: {
    id: 'community_service',
    name: '坡地社区服务中心',
    region: '渝中、沙坪坝社区服务站',
    form: 'terrace_arcade',
    summary: '底层连续柱廊、上部逐层退台的社区服务小楼。',
    rule: '社区服务站要占住坡边一块平地，底层架空成柱廊让行人通过。',
    volume: {
      strategy: '底层柱廊 + 上部退台',
      inset: 0.5,
      terraceLevels: 2,
      terraceInset: 1.0,
      terraceRise: 3.2,
      cantilever: { side: 'street', distance: 2.0, fromFloor: 0 },
      baseClearance: 3.2,
      description: '底层柱廊挑出 2.0 m，上部两层退台。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.7, parapet: 0.8, tank: true, description: '平顶女儿墙，屋面有活动平台。' },
    facade: { style: FACADE.plaster, density: 0.55, bayWidth: 2.8, windowRows: 'per-floor', sill: 0.9, glassBand: false, description: '素墙大窗，底层全开敞。' },
    ground: { mode: 'arcade', height: 3.2, openRatio: 0.7, description: '柱廊下是活动与公示栏。' },
    attachments: [
      { kind: 'arcade', count: 1, description: '底层柱廊。' },
      { kind: 'canopy', count: 1, description: '入口雨棚。' },
      { kind: 'tank', count: 1, description: '屋顶水箱。' },
    ],
    levels: { floorHeight: 3.2, offset: 0, min: 2, max: 5 },
    triangleBudget: 280,
  },

  office_slab_tower: {
    id: 'office_slab_tower',
    name: '写字楼与新区板楼',
    region: '江北嘴、南坪、南滨路新区',
    form: 'office_slab',
    summary: '幕墙分格的规整板楼，底层裙房吃住沿街商业。',
    rule: '新区的地势平、要求高，玻璃幕墙的规整板楼是唯一不与地形打架的解法。',
    volume: {
      strategy: '裙房 + 规整幕墙板楼',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 1.0, fromFloor: 0 },
      baseClearance: 4.6,
      description: '裙房通高 4.6 m 并挑出线脚，板楼在其上。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.5, parapet: 1.0, tank: true, description: '平顶女儿墙与设备层收分。' },
    facade: { style: FACADE.glass, density: 0.75, bayWidth: 2.7, windowRows: 'per-floor', sill: 0.4, glassBand: true, description: '玻璃幕墙按层高分格，竖向铝板肋。' },
    ground: { mode: 'shop', height: 4.6, openRatio: 0.55, description: '裙房底层是通高店面与门厅。' },
    attachments: [
      { kind: 'canopy', count: 1, description: '入口雨棚与挑出线脚。' },
      { kind: 'fin', count: 4, spacing: 3.2, description: '幕墙竖向分格肋。' },
      { kind: 'tank', count: 1, description: '屋顶设备层。' },
    ],
    levels: { floorHeight: 3.1, offset: 0, min: 4, max: 26 },
    triangleBudget: 280,
  },

  new_town_slab: {
    id: 'new_town_slab',
    name: '规整大底盘住宅',
    region: '江北新区、南坪新盘、边缘城区',
    form: 'plain_slab',
    summary: '地形信号很弱的大底盘板楼，只做规整体量与标准设备。',
    rule: '新区地块平、坡度与临崖信号都没有，硬套地域符号反而假。',
    volume: {
      strategy: '规整板楼 + 标准裙房',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 0.8, fromFloor: 0 },
      baseClearance: 3.2,
      description: '规整体量，底层裙房略挑出线脚。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.4, parapet: 0.8, tank: true, description: '平顶女儿墙与水箱间。' },
    facade: { style: FACADE.apartment, density: 0.65, bayWidth: 2.8, windowRows: 'per-floor', sill: 0.9, glassBand: false, description: '等距开窗与阳台门。' },
    ground: { mode: 'shop', height: 3.2, openRatio: 0.3, description: '底层沿街开门面。' },
    attachments: [
      { kind: 'balcony', count: 3, spacing: 3.6, size: [1.4, 0.9, 0.06], description: '标准挑出阳台。' },
      { kind: 'ac_unit', count: 2, spacing: 3.4, size: [0.78, 0.5, 0.34], description: '外挂空调机位。' },
      { kind: 'tank', count: 1, description: '屋顶水箱间。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 4, max: 30 },
    triangleBudget: 170,
  },

  war_deco_bank: {
    id: 'war_deco_bank',
    name: '抗战金融街老银行',
    region: '解放碑、临江门金融街',
    form: 'deco_bank',
    summary: '对称立面、竖向线脚与深挑檐的民国银行建筑。',
    rule: '抗战时期的银行讲究对称与竖线，重庆多雨让挑檐又深了一截。',
    volume: {
      strategy: '对称体量 + 深挑檐',
      inset: 0.3,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 1.8, fromFloor: 0 },
      baseClearance: 4.5,
      description: '主体方正，檐口一次挑出 1.8 m。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 1.8, parapet: 1.2, tank: true, description: '平顶女儿墙，檐口厚重带滴水线脚。' },
    facade: { style: FACADE.plinth, density: 0.5, bayWidth: 3.0, windowRows: 'per-floor', sill: 0.8, glassBand: false, description: '竖向壁柱与深窗套，石质基座。' },
    ground: { mode: 'shop', height: 4.5, openRatio: 0.45, description: '底层是通高门厅与石材柜台。' },
    attachments: [
      { kind: 'pilaster', count: 4, spacing: 3.4, description: '竖向壁柱线脚。' },
      { kind: 'canopy', count: 1, description: '入口雨棚。' },
      { kind: 'tank', count: 1, description: '屋顶设备间。' },
    ],
    levels: { floorHeight: 4.2, offset: 0, min: 3, max: 8 },
    triangleBudget: 300,
  },

  /* ---------------- 新增：产业与交通 ---------------- */
  factory_power_hall: {
    id: 'factory_power_hall',
    name: '老电厂重工厂房',
    region: '江北、南岸老厂区',
    form: 'power_hall',
    summary: '极大跨汽机厂房，屋面高侧窗加一根独立烟囱。',
    rule: '汽机厂房跨度极大，屋面高侧窗是给车间抢的唯一天光，烟囱是厂区的地标。',
    volume: {
      strategy: '极大跨厂房 + 高侧窗',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 1.2, fromFloor: 0 },
      baseClearance: 9.0,
      description: '通高 9 m 无柱车间，屋面一侧留高侧窗带。',
    },
    roof: { form: 'sawtooth', pitch: 0, overhang: 0.5, parapet: 0, tank: false, description: '锯齿高侧窗屋面。' },
    facade: { style: FACADE.workshop, density: 0.3, bayWidth: 3.75, windowRows: 'high-band', sill: 3.6, glassBand: true, description: '高窗带压得很高，墙裙厚重。' },
    ground: { mode: 'open', height: 9.0, openRatio: 0.25, description: '大吊装门与检修门洞。' },
    attachments: [
      { kind: 'chimney', count: 1, description: '独立烟囱。' },
      { kind: 'shutter', count: 2, spacing: 8.0, description: '吊装卷帘门。' },
      { kind: 'vent', count: 3, spacing: 4.0, description: '屋面通风帽。' },
    ],
    levels: { floorHeight: 9.0, offset: 0, min: 1, max: 3 },
    triangleBudget: 180,
  },

  chemical_tank_farm: {
    id: 'chemical_tank_farm',
    name: '化工厂罐区附属楼',
    region: '九龙坡、江北化工区',
    form: 'silo_tank_house',
    summary: '成排储罐配操作平台与管廊的罐区附属建筑。',
    rule: '化工厂区的主角是罐体，操作房只是一层附属体量，管廊把它串起来。',
    volume: {
      strategy: '罐体群 + 框架操作平台',
      inset: 0,
      terraceLevels: 1,
      terraceInset: 0,
      terraceRise: 3.0,
      cantilever: { side: 'street', distance: 1.4, fromFloor: 0 },
      baseClearance: 2.4,
      description: '操作房架空 2.4 m，上面接管廊与平台。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.4, parapet: 0.5, tank: false, description: '平顶，女儿墙压住管廊接口。' },
    facade: { style: FACADE.plinth, density: 0.25, bayWidth: 3.4, windowRows: 'high-band', sill: 2.6, glassBand: false, description: '素混凝土墙，只有高窗。' },
    ground: { mode: 'open', height: 2.4, openRatio: 0.5, description: '底层架空，管道从下面穿过。' },
    attachments: [
      { kind: 'tank', count: 2, description: '立式储罐。' },
      { kind: 'pipe', count: 3, spacing: 2.4, description: '管廊与管道。' },
      { kind: 'platform', count: 1, description: '操作平台与栏杆。' },
    ],
    levels: { floorHeight: 4.5, offset: 0, min: 1, max: 3 },
    triangleBudget: 200,
  },

  grain_silo: {
    id: 'grain_silo',
    name: '粮仓筒仓',
    region: '渝北、江北粮库',
    form: 'grain_silo_bank',
    summary: '成组圆柱筒仓，顶部一条输送廊把它们串起来。',
    rule: '粮食怕潮又怕热，筒仓是圆的、气流好，顶部输送廊负责把粮食送上塔。',
    volume: {
      strategy: '圆柱筒仓组 + 顶部输送廊',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 1.0, fromFloor: 0 },
      baseClearance: 2.0,
      description: '筒仓架空 2.0 m，顶部架输送廊。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.3, parapet: 0.4, tank: false, description: '仓顶是锥形帽与走道。' },
    facade: { style: FACADE.concreteRoof, density: 0.15, bayWidth: 3.75, windowRows: 'band', sill: 3.0, glassBand: false, description: '几乎无窗，只有输送廊的检修口。' },
    ground: { mode: 'platform', height: 2.0, openRatio: 0.5, description: '架空层放输送设备与装车口。' },
    attachments: [
      { kind: 'silo', count: 3, description: '圆柱筒仓。' },
      { kind: 'gallery', count: 1, description: '顶部输送廊。' },
      { kind: 'platform', count: 1, description: '装车平台。' },
    ],
    levels: { floorHeight: 4.5, offset: 0, min: 1, max: 3 },
    triangleBudget: 220,
  },

  subway_entrance: {
    id: 'subway_entrance',
    name: '地铁出入口亭',
    region: '全区轨道出入口',
    form: 'station_kiosk',
    summary: '独立小亭加一段雨棚，人从这里下到轨道层。',
    rule: '出入口是山城最愿意花钱的地方之一，小亭与雨棚是标配。',
    volume: {
      strategy: '独立小亭 + 雨棚',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 2.4, fromFloor: 0 },
      baseClearance: 0,
      description: '亭体很小，雨棚挑出 2.4 m 罩住扶梯口。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.6, parapet: 0.5, tank: false, description: '小亭平顶压一道女儿墙。' },
    facade: { style: FACADE.glass, density: 0.7, bayWidth: 2.9, windowRows: 'per-floor', sill: 0.3, glassBand: false, description: '四面通透的玻璃亭。' },
    ground: { mode: 'portal', height: 0, openRatio: 0.8, description: '亭下就是扶梯口与下行台阶。' },
    attachments: [
      { kind: 'canopy', count: 1, description: '出入口雨棚。' },
      { kind: 'stair', count: 1, description: '下行扶梯口与栏杆。' },
      { kind: 'antenna', count: 1, description: '亭顶天线。' },
    ],
    levels: { floorHeight: 3.0, offset: 0, min: 1, max: 2 },
    triangleBudget: 160,
  },

  cable_car_station: {
    id: 'cable_car_station',
    name: '长江索道站',
    region: '新华路、新街口索道站',
    form: 'cable_station',
    summary: '矮候车厅加一座高耸索道塔的站房。',
    rule: '索道站房本身矮得不起眼，真正的地标是旁边那座把缆绳托过江面的塔。',
    volume: {
      strategy: '矮候车厅 + 高索道塔',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 2.6, fromFloor: 0 },
      baseClearance: 3.4,
      description: '候车厅通高 3.4 m，索道塔从厅侧独立升起。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.7, parapet: 0.6, tank: false, description: '候车厅平顶，塔顶是设备平台。' },
    facade: { style: FACADE.glass, density: 0.8, bayWidth: 3.0, windowRows: 'per-floor', sill: 0.3, glassBand: false, description: '通高玻璃候车厅，缆绳进出口敞开。' },
    ground: { mode: 'portal', height: 3.4, openRatio: 0.7, description: '底层是候车与检票大厅。' },
    attachments: [
      { kind: 'tower', count: 1, description: '索道塔。' },
      { kind: 'canopy', count: 1, description: '进出站雨棚。' },
      { kind: 'antenna', count: 1, description: '塔顶设备。' },
    ],
    levels: { floorHeight: 3.4, offset: 0, min: 1, max: 3 },
    triangleBudget: 180,
  },

  monorail_depot: {
    id: 'monorail_depot',
    name: '轻轨车辆段',
    region: '江北、九龙坡车辆段',
    form: 'depot_shed',
    summary: '大跨库房，轨道直接从门洞里穿出来。',
    rule: '车辆段的库房大门必须正对轨道，列车从洞里开出来才能检修。',
    volume: {
      strategy: '大跨库房 + 轨道穿出洞口',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 1.5, fromFloor: 0 },
      baseClearance: 7.5,
      description: '库房通高 7.5 m，沿轨道一侧开出门洞。',
    },
    roof: { form: 'shed', pitch: 0.05, overhang: 0.6, parapet: 0, tank: false, description: '双坡轻钢屋面。' },
    facade: { style: FACADE.workshop, density: 0.3, bayWidth: 3.75, windowRows: 'high-band', sill: 4.0, glassBand: true, description: '高窗带在上，墙裙封堵。' },
    ground: { mode: 'open', height: 7.5, openRatio: 0.4, description: '底层是轨道与检修坑。' },
    attachments: [
      { kind: 'portal', count: 1, description: '轨道门洞。' },
      { kind: 'shutter', count: 2, spacing: 9.0, description: '库房大门。' },
      { kind: 'vent', count: 3, spacing: 5.0, description: '屋面通风帽。' },
    ],
    levels: { floorHeight: 7.5, offset: 0, min: 1, max: 2 },
    triangleBudget: 170,
  },

  airport_hangar: {
    id: 'airport_hangar',
    name: '机场机库',
    region: '江北机场',
    form: 'hangar_shell',
    summary: '超大跨机库，整幅吊装门与薄壳屋盖。',
    rule: '机库的门要大到飞机能开进去，跨度一大就只能靠薄壳屋顶。',
    volume: {
      strategy: '超大跨机库 + 整幅吊装门',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'street', distance: 2.0, fromFloor: 0 },
      baseClearance: 14.0,
      description: '通高 14 m，门洞宽到能进整机。',
    },
    roof: { form: 'vault', pitch: 0, overhang: 0.8, parapet: 0, tank: false, description: '薄壳拱顶覆盖整个机库。' },
    facade: { style: FACADE.metalRoof, density: 0.2, bayWidth: 3.75, windowRows: 'high-band', sill: 8.0, glassBand: true, description: '高窗带，墙面全是金属板。' },
    ground: { mode: 'portal', height: 14.0, openRatio: 0.7, description: '整面吊装门，门前是机坪。' },
    attachments: [
      { kind: 'vault', count: 1, description: '拱壳屋盖。' },
      { kind: 'shutter', count: 1, description: '整幅吊装门。' },
      { kind: 'canopy', count: 1, description: '门前雨棚。' },
    ],
    levels: { floorHeight: 14.0, offset: 0, min: 1, max: 2 },
    triangleBudget: 160,
  },

  riverside_apron: {
    id: 'riverside_apron',
    name: '滨江观景平台',
    region: '南滨路、嘉陵江滨江路',
    form: 'river_apron',
    summary: '把体量让开、只把平台挑到江边的观景台。',
    rule: '滨江路的房子要为江让路，主流的做法是把平台挑出去而不是把房子盖出去。',
    volume: {
      strategy: '体量让位 + 临江挑台',
      inset: 0,
      terraceLevels: 0,
      terraceInset: 0,
      terraceRise: 0,
      cantilever: { side: 'river', distance: 3.6, fromFloor: 0 },
      baseClearance: 0.4,
      description: '平台自首层挑出 3.6 m 到江边，栏板实心。',
    },
    roof: { form: 'flat', pitch: 0, overhang: 0.5, parapet: 0.9, tank: true, description: '平顶带女儿墙，屋面是观景平台。' },
    facade: { style: FACADE.glass, density: 0.7, bayWidth: 3.0, windowRows: 'per-floor', sill: 0.4, glassBand: false, description: '通透玻璃面朝江。' },
    ground: { mode: 'platform', height: 0.4, openRatio: 0.6, description: '底层是架起的观景平台。' },
    attachments: [
      { kind: 'platform', count: 1, description: '临江挑台。' },
      { kind: 'guard', count: 2, spacing: 4.0, description: '实心栏板。' },
      { kind: 'tank', count: 1, description: '屋顶水箱间。' },
    ],
    levels: { floorHeight: 3.2, offset: 0, min: 1, max: 6 },
    triangleBudget: 180,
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
   通用特征构件
   ------------------------------------------------------------ */

/** 底部斜收分挡墙：整体落在 base 以下，同时沿墙线外挑 */
function retainingSkirt(ctx, tBottom, tTop) {
  const { builder } = ctx;
  let tris = 0;
  const bottom = ctx.wallBottom, top = ctx.base;
  for (const e of ctx.edges) {
    const s = uvScales(CQ_FACADE.concrete, ctx.floorHeight);
    const first = builder.count;
    builder.vertex(e.ax + e.nx * tBottom, bottom, e.az + e.nz * tBottom, e.nx, 0.3, e.nz, 0, 0, COL.concreteDark);
    builder.vertex(e.bx + e.nx * tBottom, bottom, e.bz + e.nz * tBottom, e.nx, 0.3, e.nz, e.len / s.u, 0, COL.concreteDark);
    builder.vertex(e.bx + e.nx * tTop, top, e.bz + e.nz * tTop, e.nx, 0.3, e.nz, e.len / s.u, 2, COL.concreteDark);
    builder.vertex(e.ax + e.nx * tTop, top, e.az + e.nz * tTop, e.nx, 0.3, e.nz, 0, 2, COL.concreteDark);
    builder.quad(first, first + 1, first + 2, first + 3);
    builder.styleFaces(first, CQ_FACADE.concrete);
    tris += 2;
  }
  return tris;
}

/** 架空柱：柱脚落在 base 以下，柱身沿墙线外挑 */
function stiltPosts(ctx, count, topY, offset, w, style, color) {
  let tris = 0;
  for (let i = 0; i < count; i++) {
    const e = ctx.edges[i % ctx.edges.length];
    const t = (i + 0.5) / count;
    const x = lerp(e.ax, e.bx, t) + e.nx * offset;
    const z = lerp(e.az, e.bz, t) + e.nz * offset;
    tris += emitPost(ctx, x, z, ctx.wallBottom, topY, w, style, color);
  }
  return tris;
}

/** 屋面构筑物：底面贴在 roofY 之上 */
function roofBox(ctx, w, h, d, dx = 0, dz = 0, style = CQ_FACADE.concrete, color = COL.concrete) {
  return emitBox(ctx, ctx.center.x + dx, ctx.roofY, ctx.center.z + dz, w, h, d, style, color);
}

/** 沿墙线外挑的一段栏杆 */
function railBand(ctx, y, h, offset, color = COL.metal) {
  const { builder } = ctx;
  const s = uvScales(CQ_FACADE.metal, ctx.floorHeight);
  let tris = 0;
  for (const e of ctx.edges) {
    const ox = e.nx * offset, oz = e.nz * offset;
    const first = builder.count;
    builder.vertex(e.ax + ox, y, e.az + oz, e.nx, 0, e.nz, 0, 0, color);
    builder.vertex(e.bx + ox, y, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0, color);
    builder.vertex(e.bx + ox, y + h, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, h, color);
    builder.vertex(e.ax + ox, y + h, e.az + oz, e.nx, 0, e.nz, 0, h, color);
    builder.quad(first, first + 1, first + 2, first + 3);
    builder.styleFaces(first, CQ_FACADE.metal);
    tris += 2;
  }
  return tris;
}

/** 双坡顶：沿最长边起脊 */
function gableRoof(ctx, rise, overhang, style, color) {
  const e = ctx.longest;
  const y = ctx.roofY;
  const q = 0.18;
  const r1x = lerp(e.ax, e.bx, q), r1z = lerp(e.az, e.bz, q);
  const r2x = lerp(e.ax, e.bx, 1 - q), r2z = lerp(e.az, e.bz, 1 - q);
  const A = [e.ax + e.nx * overhang, y, e.az + e.nz * overhang];
  const B = [e.bx + e.nx * overhang, y, e.bz + e.nz * overhang];
  const C = [e.ax - e.nx * overhang, y, e.az - e.nz * overhang];
  const D = [e.bx - e.nx * overhang, y, e.bz - e.nz * overhang];
  const R1 = [r1x, y + rise, r1z];
  const R2 = [r2x, y + rise, r2z];
  let tris = 0;
  tris += emitFace(ctx, [A, B, R2, R1], [e.nx, 0.8, e.nz], style, color);
  tris += emitFace(ctx, [C, R1, R2, D], [-e.nx, 0.8, -e.nz], style, color);
  tris += emitFace(ctx, [A, R1, C], [e.ux, 0.2, e.uz], style, color);
  tris += emitFace(ctx, [B, D, R2], [-e.ux, 0.2, -e.uz], style, color);
  return tris;
}

/** 四坡顶 */
function hipRoof(ctx, rise, overhang, style, color) {
  const { bounds } = ctx;
  const y = ctx.roofY;
  const cx = (bounds.x0 + bounds.x1) / 2, cz = (bounds.z0 + bounds.z1) / 2;
  const w = (bounds.x1 - bounds.x0) / 2 + overhang, d = (bounds.z1 - bounds.z0) / 2 + overhang;
  const rx = w * 0.3, rz = d * 0.3;
  let tris = 0;
  tris += emitFace(ctx, [[cx - w, y, cz - d], [cx - w, y, cz + d], [cx - rx, y + rise, cz + rz], [cx - rx, y + rise, cz - rz]],
    [-0.7, 0.7, 0], style, color);
  tris += emitFace(ctx, [[cx + w, y, cz + d], [cx + w, y, cz - d], [cx + rx, y + rise, cz - rz], [cx + rx, y + rise, cz + rz]],
    [0.7, 0.7, 0], style, color);
  tris += emitFace(ctx, [[cx - w, y, cz - d], [cx + w, y, cz - d], [cx + rx, y + rise, cz - rz]], [0, 0.7, -0.7], style, color);
  tris += emitFace(ctx, [[cx - w, y, cz + d], [cx + w, y, cz + d], [cx + rx, y + rise, cz + rz]], [0, 0.7, 0.7], style, color);
  return tris;
}

/** 锯齿屋面：朝北的竖直玻璃面 + 背光斜坡 */
function sawtoothRoof(ctx, count, rise, style, color) {
  const { bounds } = ctx;
  const x0 = bounds.x0 + 0.3, x1 = bounds.x1 - 0.3;
  const z0 = bounds.z0 + 0.3, z1 = bounds.z1 - 0.3;
  const span = Math.max(1, Math.min(count, Math.round((z1 - z0) / 5)));
  const step = (z1 - z0) / span;
  let tris = 0;
  for (let i = 0; i < span; i++) {
    const za = z0 + i * step, zb = za + step, zm = za + step * 0.3;
    tris += emitFace(ctx, [[x0, ctx.roofY, zm], [x1, ctx.roofY, zm], [x1, ctx.roofY + rise, zm], [x0, ctx.roofY + rise, zm]],
      [0, 0.2, -1], CQ_FACADE.glass, COL.glass);
    tris += emitFace(ctx, [[x0, ctx.roofY + rise, zm], [x1, ctx.roofY + rise, zm], [x1, ctx.roofY, zb], [x0, ctx.roofY, zb]],
      [0, 1, 0.4], style, color);
  }
  return tris;
}

/** 圆筒仓：多边形棱柱，顶面封盖 */
function emitCylinder(ctx, cx, cz, r, y0, y1, sides, style, color) {
  const ring = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    ring.push([cx + Math.cos(a) * r, cz + Math.sin(a) * r]);
  }
  const pts = ensureCW(ring);
  const es = edgesOf(pts);
  const s = uvScales(style, ctx.floorHeight);
  let tris = 0, u = 0;
  for (const e of es) {
    tris += emitWall(ctx, e, y0, y1, style, color, u, u + e.len / s.u);
    u += e.len / s.u;
  }
  tris += emitCap(ctx, pts, y1, true, style, color);
  return tris;
}

/** 拱券面：在墙线外侧立一段半圆券 */
function archPanel(ctx, edge, t, width, height, out, style, color) {
  const cx = lerp(edge.ax, edge.bx, t), cz = lerp(edge.az, edge.bz, t);
  const segs = 6;
  const half = width / 2;
  let tris = 0;
  for (let i = 0; i < segs; i++) {
    const a0 = Math.PI * (i / segs), a1 = Math.PI * ((i + 1) / segs);
    const u0 = Math.cos(a0) * half, y0 = Math.sin(a0) * height;
    const u1 = Math.cos(a1) * half, y1 = Math.sin(a1) * height;
    tris += emitFace(ctx, [
      [cx + edge.ux * u0 + edge.nx * out, ctx.base + y0, cz + edge.uz * u0 + edge.nz * out],
      [cx + edge.ux * u1 + edge.nx * out, ctx.base + y1, cz + edge.uz * u1 + edge.nz * out],
      [cx + edge.nx * out, ctx.base, cz + edge.nz * out],
    ], [edge.nx, 0.25, edge.nz], style, color);
  }
  return tris;
}

/** 筒形拱顶：跨在 roofY 之上 */
function barrelVault(ctx, rise, style, color) {
  const { bounds } = ctx;
  const cx = (bounds.x0 + bounds.x1) / 2, cz = (bounds.z0 + bounds.z1) / 2;
  const rx = (bounds.x1 - bounds.x0) / 2, rz = (bounds.z1 - bounds.z0) / 2;
  const segs = 5;
  let tris = 0;
  for (let i = 0; i < segs; i++) {
    const a0 = Math.PI * (i / segs), a1 = Math.PI * ((i + 1) / segs);
    const p0 = [cx - Math.cos(a0) * rx, cz - Math.cos(a0) * rz];
    const p1 = [cx - Math.cos(a1) * rx, cz - Math.cos(a1) * rz];
    const y0 = ctx.roofY + Math.sin(a0) * rise, y1 = ctx.roofY + Math.sin(a1) * rise;
    tris += emitFace(ctx, [
      [p0[0], y0, p0[1]], [p1[0], y1, p1[1]], [cx, ctx.roofY + rise, cz],
    ], [0, 1, 0], style, color);
  }
  return tris;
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

  /* ---------------- 新增原型的特征几何 ---------------- */

  /* 十八梯式：跌落台阶底商 + 逐级布篷 + 小坡屋顶 */
  shibati_row(ctx) {
    let tris = 0;
    const e = ctx.longest;
    const steps = 4;
    const drop = Math.min(0.38, ctx.floorHeight / 6);
    for (let i = 0; i < steps; i++) {
      const t = (i + 0.5) / steps;
      const x = lerp(e.ax, e.bx, t), z = lerp(e.az, e.bz, t);
      const y = ctx.base - i * drop;
      tris += emitBox(ctx, x + e.nx * 0.7, y - 0.5, z + e.nz * 0.7,
        e.len / steps + 0.2, 0.5, 1.4, CQ_FACADE.concrete, COL.concreteDark);
      const half = e.len / steps / 2;
      tris += awningPlate(ctx, {
        ax: x - e.ux * half, az: z - e.uz * half, bx: x + e.ux * half, bz: z + e.uz * half,
        ux: e.ux, uz: e.uz, nx: e.nx, nz: e.nz, len: e.len / steps,
      }, y + 2.5, y + 2.0, 1.0, i % 2 ? COL.awningGreen : COL.awning);
    }
    tris += gableRoof(ctx, 1.5, 0.7, CQ_FACADE.tile, COL.tile);
    tris += roofBox(ctx, 1.6, 1.2, 1.5, 2.2, 1.0, CQ_FACADE.metal, COL.tank);
    return tris;
  },

  /* 磁器口老铺：连续布篷 + 深挑檐 + 木构坡顶 */
  ciqikou_old_shop(ctx) {
    let tris = 0;
    const awning = ctx.rng() < 0.5 ? COL.awning : COL.awningGreen;
    for (const e of ctx.edges) {
      tris += awningPlate(ctx, e, ctx.base + 2.9, ctx.base + 2.35, 1.1, awning);
    }
    tris += projectingBand(ctx, ctx.base + 3.1, ctx.base + 3.36, 2.0, CQ_FACADE.timber, COL.timber);
    tris += gableRoof(ctx, 1.8, 1.1, CQ_FACADE.tile, COL.tile);
    tris += roofBox(ctx, 1.4, 1.0, 1.3, 1.8, 1.4, CQ_FACADE.metal, COL.tank);
    return tris;
  },

  /* 老城低层联排：高低错落的坡顶 + 门口布篷 */
  old_low_rise(ctx) {
    let tris = 0;
    tris += gableRoof(ctx, 1.4, 0.6, CQ_FACADE.tile, COL.tile);
    tris += emitBox(ctx, ctx.center.x - ctx.longest.ux * 3.2, ctx.roofY, ctx.center.z - ctx.longest.uz * 3.2,
      3.0, 1.2, 2.6, CQ_FACADE.concrete, COL.concrete);
    for (const e of ctx.edges) {
      tris += awningPlate(ctx, e, ctx.base + 2.5, ctx.base + 2.05, 0.9, COL.awning);
    }
    tris += emitBox(ctx, ctx.center.x + 2.4, ctx.base + ctx.floorHeight * 1.4, ctx.center.z,
      0.78, 0.5, 0.34, CQ_FACADE.metal, COL.metal);
    return tris;
  },

  /* 码头趸船吊脚：柱脚入滩 + 临江挑檐 + 吊货挑杆 */
  tanjin_dock_stilt(ctx) {
    let tris = 0;
    tris += stiltPosts(ctx, 6, ctx.base - 0.25, 0.9, 0.26, CQ_FACADE.timber, COL.timberDark);
    tris += projectingBand(ctx, ctx.base - 0.5, ctx.base - 0.24, 2.4, CQ_FACADE.timber, COL.timber);
    tris += railBand(ctx, ctx.base - 0.24, 0.85, 2.34, COL.timberDark);
    tris += gableRoof(ctx, 1.9, 1.0, CQ_FACADE.tile, COL.tile);
    const e = ctx.longest;
    tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 2.2, ctx.roofY + 0.4, (e.az + e.bz) / 2 + e.nz * 2.2,
      0.16, 3.2, 0.16, CQ_FACADE.timber, COL.timberDark);
    return tris;
  },

  /* 洪崖洞吊脚楼群：架空柱 + 灯箱招牌层 + 挑出阳台 */
  hongyadong_stilt(ctx) {
    let tris = 0;
    tris += stiltPosts(ctx, 6, ctx.base - 0.3, 1.0, 0.28, CQ_FACADE.timber, COL.timberDark);
    tris += projectingBand(ctx, ctx.base - 0.55, ctx.base - 0.28, 1.8, CQ_FACADE.timber, COL.timber);
    tris += projectingBand(ctx, ctx.base + 2.5, ctx.base + 3.3, 1.3, CQ_FACADE.shopfront, COL.awning);
    for (let i = 0; i < 3; i++) {
      const e = ctx.edges[i % ctx.edges.length];
      const t = 0.25 + i * 0.25;
      tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 1.35, ctx.base + 3.4, lerp(e.az, e.bz, t) + e.nz * 1.35,
        1.4, 0.9, 0.12, CQ_FACADE.shopfront, COL.awning);
    }
    tris += projectingBand(ctx, ctx.base + ctx.floorHeight - 0.2, ctx.base + ctx.floorHeight, 1.6, CQ_FACADE.deck, COL.timber);
    tris += railBand(ctx, ctx.base + ctx.floorHeight, 0.9, 1.54, COL.timberDark);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.7, CQ_FACADE.concrete, COL.concrete);
    tris += roofBox(ctx, 1.6, 1.2, 1.4, 1.8, 1.2, CQ_FACADE.metal, COL.tank);
    return tris;
  },

  /* 坡坎棚架小市场：雨棚 + 层叠摊棚 + 钢柱 */
  slope_canopy_market(ctx) {
    let tris = 0;
    for (const e of ctx.edges) {
      tris += awningPlate(ctx, e, ctx.base + 2.9, ctx.base + 2.35, 2.4, COL.metal);
      tris += columnRun(ctx, e, 2, ctx.base - 0.4, ctx.base + 2.6, 0.16, CQ_FACADE.metal, COL.rust);
    }
    tris += emitBox(ctx, ctx.center.x - 2.0, ctx.roofY, ctx.center.z, 3.0, 1.4, 2.2, CQ_FACADE.metal, COL.rust);
    tris += emitBox(ctx, ctx.center.x + 1.8, ctx.roofY + 1.4, ctx.center.z + 0.6, 2.2, 1.1, 1.8, CQ_FACADE.metal, COL.rust);
    return tris;
  },

  /* 阶梯式批发市场棚：逐层退台的货棚 + 密柱 + 卷帘门 */
  market_shed_tier(ctx) {
    let tris = 0;
    for (let i = 0; i < 3; i++) {
      tris += emitBox(ctx, ctx.center.x, ctx.roofY + i * 3.2, ctx.center.z,
        Math.max(3, ctx.spanX - i * 2.4), 1.0, Math.max(3, ctx.spanZ - i * 2.0), CQ_FACADE.metal, COL.rust);
    }
    for (const e of ctx.edges) {
      tris += columnRun(ctx, e, 2, ctx.base - 0.4, ctx.base + 3.4, 0.2, CQ_FACADE.concrete, COL.concreteDark);
      const doors = Math.max(1, Math.round(e.len / 6));
      for (let i = 0; i < doors; i++) {
        const t = (i + 0.5) / doors;
        tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 0.06, ctx.base, lerp(e.az, e.bz, t) + e.nz * 0.06,
          3.6, 3.4, 0.12, CQ_FACADE.metal, COL.metal);
      }
    }
    tris += projectingBand(ctx, ctx.eaveY - 0.28, ctx.eaveY, 1.4, CQ_FACADE.metal, COL.metal);
    return tris;
  },

  /* 家居卖场大跨馆：通高幕墙 + 入口雨棚 + 屋面采光带 */
  furniture_mall(ctx) {
    let tris = 0;
    tris += projectingBand(ctx, ctx.base + 4.6, ctx.base + 4.86, 2.6, CQ_FACADE.glass, COL.glass);
    tris += projectingBand(ctx, ctx.eaveY - 0.24, ctx.eaveY, 0.5, CQ_FACADE.glass, COL.glass);
    for (const e of ctx.edges) {
      const fins = Math.max(2, Math.round(e.len / 4));
      for (let i = 0; i < fins; i++) {
        const t = (i + 0.5) / fins;
        tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 0.14, ctx.base, lerp(e.az, e.bz, t) + e.nz * 0.14,
          0.3, ctx.eaveY - ctx.base, 0.28, CQ_FACADE.concrete, COL.concrete);
      }
    }
    tris += roofBox(ctx, Math.max(3, ctx.spanX * 0.7), 0.5, 1.6, 0, -1.2, CQ_FACADE.glass, COL.glass);
    tris += roofBox(ctx, Math.max(3, ctx.spanX * 0.7), 0.5, 1.6, 0, 1.4, CQ_FACADE.glass, COL.glass);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.9, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 沿江防洪泵站：临江闸门 + 管廊 + 操作平台 */
  flood_control_pump(ctx) {
    let tris = 0;
    const e = ctx.longest;
    tris += projectingBand(ctx, ctx.base - 1.0, ctx.base - 0.7, 2.0, CQ_FACADE.concrete, COL.concreteDark);
    for (let i = 0; i < 2; i++) {
      const t = 0.3 + i * 0.4;
      tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 1.9, ctx.base - 1.0, lerp(e.az, e.bz, t) + e.nz * 1.9,
        0.5, 2.6, 0.5, CQ_FACADE.metal, COL.rust);
    }
    tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 1.4, ctx.roofY + 0.5, (e.az + e.bz) / 2 + e.nz * 1.4,
      e.len * 0.7, 0.55, 0.55, CQ_FACADE.metal, COL.rust);
    tris += projectingBand(ctx, ctx.eaveY - 0.26, ctx.eaveY, 1.2, CQ_FACADE.metal, COL.metal);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.5, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 拱券门面老店：一串券洞 + 拱顶 + 券脚布篷 */
  vault_arcade_shop(ctx) {
    let tris = 0;
    for (const e of ctx.edges) {
      const bays = Math.max(1, Math.round(e.len / 3.4));
      for (let i = 0; i < bays; i++) {
        const t = (i + 0.5) / bays;
        tris += archPanel(ctx, e, t, Math.min(3.0, e.len / bays - 0.3), 2.3, 0.12, CQ_FACADE.plinth, COL.concrete);
      }
      tris += columnRun(ctx, e, Math.max(1, Math.round(e.len / 3.4)), ctx.base, ctx.base + 2.4, 0.2, CQ_FACADE.concrete, COL.concreteDark);
    }
    tris += barrelVault(ctx, 1.6, CQ_FACADE.concrete, COL.concrete);
    for (const e of ctx.edges) {
      tris += awningPlate(ctx, e, ctx.base + 2.5, ctx.base + 2.1, 0.9, COL.awningGreen);
    }
    return tris;
  },

  /* 高架桥下商铺：灯箱招牌 + 桥下垂出的雨篷 */
  overpass_shop(ctx) {
    let tris = 0;
    for (const e of ctx.edges) {
      const signs = Math.max(1, Math.round(e.len / 3.4));
      for (let i = 0; i < signs; i++) {
        const t = (i + 0.5) / signs;
        tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 0.16, ctx.base + 2.3, lerp(e.az, e.bz, t) + e.nz * 0.16,
          1.5, 0.8, 0.14, CQ_FACADE.shopfront, COL.awning);
      }
    }
    tris += projectingBand(ctx, ctx.base + 2.8, ctx.base + 3.02, 1.6, CQ_FACADE.metal, COL.metal);
    for (const e of ctx.edges) {
      tris += awningPlate(ctx, e, ctx.base + 2.6, ctx.base + 2.2, 0.8, COL.awningGreen);
    }
    tris += retainingSkirt(ctx, 0.5, 0.2);
    return tris;
  },

  /* 坡道裙房商场：架空首层 + 侧向坡道 + 裙房雨棚 */
  ramp_podium_mall(ctx) {
    let tris = 0;
    tris += stiltPosts(ctx, 6, ctx.base - 0.2, 0.7, 0.3, CQ_FACADE.concrete, COL.concreteDark);
    const e = ctx.longest;
    tris += emitRamp(ctx, e.ax + e.nx * 1.9, e.az + e.nz * 1.9, e.bx + e.nx * 1.9, e.bz + e.nz * 1.9,
      ctx.base - 0.2, ctx.base + ctx.floorHeight * 2.2, 2.6, CQ_FACADE.concrete, COL.concreteDark);
    tris += projectingBand(ctx, ctx.base + 4.3, ctx.base + 4.56, 2.2, CQ_FACADE.glass, COL.glass);
    tris += roofBox(ctx, 2.4, 1.6, 2.2, 1.8, 1.4, CQ_FACADE.concrete, COL.concrete);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.8, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 梯坎边农舍：坡顶 + 屋前挡土坎 + 晾晒架 */
  terrace_farmhouse(ctx) {
    let tris = 0;
    tris += hipRoof(ctx, 1.8, 0.8, CQ_FACADE.tile, COL.tile);
    tris += retainingSkirt(ctx, 1.4, 0.3);
    tris += projectingBand(ctx, ctx.base + 0.05, ctx.base + 0.28, 1.6, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x + ctx.longest.nx * 1.3, ctx.base + 1.4, ctx.center.z + ctx.longest.nz * 1.3,
      2.0, 0.08, 0.08, CQ_FACADE.timber, COL.timberDark);
    tris += emitBox(ctx, ctx.center.x - ctx.longest.nx * 2.2, ctx.base + 2.4, ctx.center.z - ctx.longest.nz * 2.2,
      2.2, 0.16, 1.6, CQ_FACADE.tile, COL.tile);
    return tris;
  },

  /* 屋顶设备房：水箱 + 排风管 + 楼梯间天线 */
  roof_utility_house(ctx) {
    let tris = 0;
    tris += roofBox(ctx, 2.2, 1.5, 1.9, 0.8, 0.6, CQ_FACADE.concrete, COL.concrete);
    tris += roofBox(ctx, 1.3, 1.1, 1.2, -2.4, 1.2, CQ_FACADE.metal, COL.tank);
    for (let i = 0; i < 3; i++) {
      tris += roofBox(ctx, 0.5, 0.7, 0.5, -1.2 + i * 1.2, -2.0, CQ_FACADE.metal, COL.metal);
    }
    tris += roofBox(ctx, 0.12, 2.2, 0.12, 2.6, -1.6, CQ_FACADE.metal, COL.metal);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.35, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 排风塔附房：附房屋面升起的高塔与管道 */
  vent_stack_annex(ctx) {
    let tris = 0;
    tris += roofBox(ctx, 2.4, 1.6, 2.2, 1.2, 0.8, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x + 1.2, ctx.roofY + 1.6, ctx.center.z + 0.8, 1.1, 9.0, 1.1, CQ_FACADE.concrete, COL.concreteDark);
    tris += emitBox(ctx, ctx.center.x + 1.2, ctx.roofY + 10.6, ctx.center.z + 0.8, 1.6, 0.6, 1.6, CQ_FACADE.metal, COL.metal);
    for (let i = 0; i < 2; i++) {
      tris += emitBox(ctx, ctx.center.x - 1.6, ctx.roofY + 0.4 + i * 0.7, ctx.center.z - 1.4 + i * 0.9,
        0.5, 0.5, 0.5, CQ_FACADE.metal, COL.rust);
    }
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + 2.6, ctx.center.z, 2.8, 0.4, 0.4, CQ_FACADE.metal, COL.rust);
    return tris;
  },

  /* 老市场改造 Loft：屋面加建阁楼 + 沿街雨棚 */
  market_loft(ctx) {
    let tris = 0;
    tris += roofBox(ctx, Math.max(3, ctx.spanX * 0.6), 2.4, Math.max(3, ctx.spanZ * 0.6), 0, 0.8, CQ_FACADE.brick, COL.timber);
    tris += gableRoof(ctx, 1.3, 0.6, CQ_FACADE.tile, COL.tile);
    tris += projectingBand(ctx, ctx.base + 2.9, ctx.base + 3.12, 1.5, CQ_FACADE.metal, COL.rust);
    for (const e of ctx.edges) {
      const n = Math.max(1, Math.round(e.len / 3.4));
      for (let i = 0; i < n; i++) {
        const t = (i + 0.5) / n;
        tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 0.1, ctx.base + ctx.floorHeight, lerp(e.az, e.bz, t) + e.nz * 0.1,
          1.6, 0.9, 0.08, CQ_FACADE.metal, COL.grille);
      }
    }
    return tris;
  },

  /* 南山坡地独栋：四坡顶 + 观景平台 + 平台下挡坎 */
  nanshan_hill_villa(ctx) {
    let tris = 0;
    tris += hipRoof(ctx, 2.0, 0.9, CQ_FACADE.tile, COL.tile);
    tris += projectingBand(ctx, ctx.base + 0.1, ctx.base + 0.34, 2.6, CQ_FACADE.deck, COL.concrete);
    tris += railBand(ctx, ctx.base + 0.34, 0.95, 2.54);
    tris += retainingSkirt(ctx, 1.2, 0.25);
    tris += emitBox(ctx, ctx.center.x - ctx.longest.nx * 2.8, ctx.base + 2.6, ctx.center.z - ctx.longest.nz * 2.8,
      2.4, 0.16, 1.8, CQ_FACADE.tile, COL.tile);
    return tris;
  },

  /* 李子坝穿楼基座：轨道门洞 + 门楣 + 上部体量 */
  liziba_cut(ctx) {
    let tris = 0;
    const e = ctx.longest;
    const mid = (e.ax + e.bx) / 2 + e.nx * 1.2, midz = (e.az + e.bz) / 2 + e.nz * 1.2;
    tris += emitPost(ctx, mid, midz, ctx.base - 1.0, ctx.base + 5.2, 1.6, CQ_FACADE.concrete, COL.concreteDark);
    tris += projectingBand(ctx, ctx.base + 5.2, ctx.base + 5.9, 1.2, CQ_FACADE.concrete, COL.concrete);
    tris += projectingBand(ctx, ctx.base + 8.4, ctx.base + 8.8, 1.6, CQ_FACADE.concrete, COL.concrete);
    tris += roofBox(ctx, Math.max(3, ctx.spanX * 0.5), 3.0, Math.max(3, ctx.spanZ * 0.5), 0, 0, CQ_FACADE.glass, COL.paint);
    tris += roofBox(ctx, 1.8, 1.2, 1.6, 2.2, 1.4, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 铁路职工单身宿舍：通长外廊 + 端头楼梯间 + 锯齿屋面 */
  rail_worker_slab(ctx) {
    let tris = 0;
    const e = ctx.longest;
    const floors = Math.min(5, Math.max(2, ctx.levels));
    for (let f = 1; f <= floors; f++) {
      const y = ctx.base + f * ctx.floorHeight;
      if (y > ctx.eaveY - 0.4) break;
      tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 0.75, y - 0.2, (e.az + e.bz) / 2 + e.nz * 0.75,
        e.len, 0.2, 1.5, CQ_FACADE.concrete, COL.concrete);
      tris += columnRun(ctx, e, Math.max(2, Math.round(e.len / 3.2)), y - 0.2, y + 2.5, 0.18, CQ_FACADE.concrete, COL.concreteDark);
      const s = uvScales(CQ_FACADE.metal, ctx.floorHeight);
      const first = ctx.builder.count;
      const ox = e.nx * 1.46, oz = e.nz * 1.46;
      ctx.builder.vertex(e.ax + ox, y, e.az + oz, e.nx, 0, e.nz, 0, 0, COL.metal);
      ctx.builder.vertex(e.bx + ox, y, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0, COL.metal);
      ctx.builder.vertex(e.bx + ox, y + 0.9, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0.9, COL.metal);
      ctx.builder.vertex(e.ax + ox, y + 0.9, e.az + oz, e.nx, 0, e.nz, 0, 0.9, COL.metal);
      ctx.builder.quad(first, first + 1, first + 2, first + 3);
      ctx.builder.styleFaces(first, CQ_FACADE.metal);
      tris += 2;
    }
    tris += emitBox(ctx, e.ax + e.ux * 1.6 + e.nx * 1.0, ctx.base, e.az + e.uz * 1.6 + e.nz * 1.0,
      2.4, ctx.eaveY - ctx.base, 2.2, CQ_FACADE.concrete, COL.concreteDark);
    tris += sawtoothRoof(ctx, 4, 1.3, CQ_FACADE.metal, COL.metal);
    tris += roofBox(ctx, 1.6, 1.1, 1.4, 2.4, 1.0, CQ_FACADE.metal, COL.tank);
    return tris;
  },

  /* 大学宿舍楼：连续外廊 + 端头楼梯间 + 屋面晒台 */
  university_dorm(ctx) {
    let tris = 0;
    const e = ctx.longest;
    const floors = Math.min(5, Math.max(3, ctx.levels));
    for (let f = 1; f <= floors; f++) {
      const y = ctx.base + f * ctx.floorHeight;
      if (y > ctx.eaveY - 0.4) break;
      tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 0.75, y - 0.2, (e.az + e.bz) / 2 + e.nz * 0.75,
        e.len, 0.2, 1.5, CQ_FACADE.concrete, COL.concrete);
      tris += columnRun(ctx, e, Math.max(2, Math.round(e.len / 3.0)), y - 0.2, y + 2.5, 0.18, CQ_FACADE.concrete, COL.concreteDark);
      const s = uvScales(CQ_FACADE.metal, ctx.floorHeight);
      const first = ctx.builder.count;
      const ox = e.nx * 1.46, oz = e.nz * 1.46;
      ctx.builder.vertex(e.ax + ox, y, e.az + oz, e.nx, 0, e.nz, 0, 0, COL.metal);
      ctx.builder.vertex(e.bx + ox, y, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0, COL.metal);
      ctx.builder.vertex(e.bx + ox, y + 0.9, e.bz + oz, e.nx, 0, e.nz, e.len / s.u, 0.9, COL.metal);
      ctx.builder.vertex(e.ax + ox, y + 0.9, e.az + oz, e.nx, 0, e.nz, 0, 0.9, COL.metal);
      ctx.builder.quad(first, first + 1, first + 2, first + 3);
      ctx.builder.styleFaces(first, CQ_FACADE.metal);
      tris += 2;
      // 外廊上的晾衣杆
      tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 1.2, y + 1.1, (e.az + e.bz) / 2 + e.nz * 1.2,
        2.2, 0.06, 0.06, CQ_FACADE.timber, COL.timberDark);
    }
    tris += emitBox(ctx, e.ax + e.ux * 1.5 + e.nx * 0.9, ctx.base, e.az + e.uz * 1.5 + e.nz * 0.9,
      2.4, ctx.eaveY - ctx.base, 2.2, CQ_FACADE.concrete, COL.concreteDark);
    tris += roofBox(ctx, 2.0, 1.3, 1.8, 0, 0.6, CQ_FACADE.concrete, COL.concrete);
    tris += roofBox(ctx, 1.3, 1.0, 1.2, 2.4, 1.0, CQ_FACADE.metal, COL.tank);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.5, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 老厂区家属宿舍：外廊 + 端头食堂附房 + 屋面晒场 */
  factory_worker_dorm(ctx) {
    let tris = 0;
    const e = ctx.longest;
    const floors = Math.min(4, Math.max(2, ctx.levels));
    for (let f = 1; f <= floors; f++) {
      const y = ctx.base + f * ctx.floorHeight;
      if (y > ctx.eaveY - 0.4) break;
      tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 0.7, y - 0.2, (e.az + e.bz) / 2 + e.nz * 0.7,
        e.len * 0.9, 0.2, 1.4, CQ_FACADE.concrete, COL.concrete);
    }
    tris += emitBox(ctx, e.bx - e.ux * 2.2 + e.nx * 1.4, ctx.base, e.bz - e.uz * 2.2 + e.nz * 1.4,
      3.6, 3.4, 3.0, CQ_FACADE.concrete, COL.concreteDark);
    tris += projectingBand(ctx, ctx.eaveY - 0.26, ctx.eaveY, 1.0, CQ_FACADE.concrete, COL.concrete);
    tris += roofBox(ctx, 2.0, 1.3, 1.8, 0, 0.6, CQ_FACADE.concrete, COL.concrete);
    tris += roofBox(ctx, 1.3, 1.0, 1.2, 2.4, 1.0, CQ_FACADE.metal, COL.tank);
    tris += retainingSkirt(ctx, 0.6, 0.2);
    return tris;
  },

  /* 山城学校教学楼：操场挡墙 + 外挑走廊 + 屋面旗杆台 */
  school_yard_block(ctx) {
    let tris = 0;
    tris += retainingSkirt(ctx, 1.8, 0.4);
    tris += projectingBand(ctx, ctx.base + 0.5, ctx.base + 0.74, 1.2, CQ_FACADE.concrete, COL.concrete);
    tris += projectingBand(ctx, ctx.base + ctx.floorHeight - 0.2, ctx.base + ctx.floorHeight, 1.6, CQ_FACADE.concrete, COL.concrete);
    tris += railBand(ctx, ctx.base + ctx.floorHeight, 0.95, 1.54);
    tris += roofBox(ctx, 2.6, 1.6, 2.2, 0, 0.4, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x + 2.4, ctx.roofY, ctx.center.z, 0.14, 4.2, 0.14, CQ_FACADE.metal, COL.metal);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.8, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 坡地医院裙楼：门厅雨棚 + 退台 + 屋顶花园 */
  hospital_podium(ctx) {
    let tris = 0;
    tris += projectingBand(ctx, ctx.base + 4.4, ctx.base + 4.66, 2.4, CQ_FACADE.glass, COL.glass);
    tris += projectingBand(ctx, ctx.base + ctx.floorHeight - 0.2, ctx.base + ctx.floorHeight, 1.4, CQ_FACADE.concrete, COL.concrete);
    tris += projectingBand(ctx, ctx.base + ctx.floorHeight * 2 - 0.2, ctx.base + ctx.floorHeight * 2, 1.2, CQ_FACADE.concrete, COL.concrete);
    tris += railBand(ctx, ctx.base + ctx.floorHeight * 2, 0.95, 1.14);
    tris += roofBox(ctx, 2.6, 0.7, 1.4, -2.4, 1.6, CQ_FACADE.concrete, COL.concrete);
    tris += roofBox(ctx, 1.6, 0.7, 1.4, 2.6, -1.4, CQ_FACADE.concrete, COL.concrete);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.9, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 坡地社区服务中心：底层柱廊 + 入口雨棚 + 屋顶水箱 */
  community_service(ctx) {
    let tris = 0;
    for (const e of ctx.edges) {
      tris += columnRun(ctx, e, Math.max(1, Math.round(e.len / 3.0)), ctx.base - 0.3, ctx.base + 3.0, 0.24, CQ_FACADE.concrete, COL.concreteDark);
    }
    tris += projectingBand(ctx, ctx.base + 3.0, ctx.base + 3.26, 2.0, CQ_FACADE.concrete, COL.concrete);
    tris += projectingBand(ctx, ctx.base + ctx.floorHeight - 0.2, ctx.base + ctx.floorHeight, 1.0, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x - ctx.longest.nx * 2.8, ctx.base + 2.6, ctx.center.z - ctx.longest.nz * 2.8,
      2.6, 0.18, 2.0, CQ_FACADE.tile, COL.tile);
    tris += roofBox(ctx, 1.6, 1.2, 1.4, 2.0, 1.2, CQ_FACADE.metal, COL.tank);
    tris += retainingSkirt(ctx, 0.8, 0.2);
    return tris;
  },

  /* 写字楼与新区板楼：裙房线脚 + 幕墙竖肋 + 屋顶设备层 */
  office_slab_tower(ctx) {
    let tris = 0;
    tris += projectingBand(ctx, ctx.base + 4.4, ctx.base + 4.66, 1.0, CQ_FACADE.concrete, COL.concrete);
    for (const e of ctx.edges) {
      const fins = Math.max(2, Math.round(e.len / 3.4));
      for (let i = 0; i < fins; i++) {
        const t = (i + 0.5) / fins;
        tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 0.12, ctx.base, lerp(e.az, e.bz, t) + e.nz * 0.12,
          0.26, ctx.eaveY - ctx.base, 0.24, CQ_FACADE.concrete, COL.concrete);
      }
    }
    tris += emitBox(ctx, ctx.center.x - ctx.longest.nx * 2.8, ctx.base + 3.9, ctx.center.z - ctx.longest.nz * 2.8,
      3.2, 0.22, 2.4, CQ_FACADE.glass, COL.glass);
    tris += roofBox(ctx, Math.max(3, ctx.spanX * 0.45), 2.0, Math.max(3, ctx.spanZ * 0.45), 0, 0, CQ_FACADE.concrete, COL.concrete);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.9, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 新区规整高层住宅：标准阳台 + 空调机位 + 屋顶水箱间 */
  new_town_slab(ctx) {
    let tris = 0;
    tris += projectingBand(ctx, ctx.base + ctx.floorHeight - 0.2, ctx.base + ctx.floorHeight, 1.4, CQ_FACADE.concrete, COL.concrete);
    tris += railBand(ctx, ctx.base + ctx.floorHeight, 0.9, 1.34);
    for (let i = 0; i < 2; i++) {
      const e = ctx.edges[i % ctx.edges.length];
      const t = 0.3 + i * 0.4;
      tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 0.22, ctx.base + ctx.floorHeight * 1.5, lerp(e.az, e.bz, t) + e.nz * 0.22,
        0.78, 0.5, 0.34, CQ_FACADE.metal, COL.metal);
    }
    tris += roofBox(ctx, 2.0, 1.5, 1.8, 1.8, 1.2, CQ_FACADE.concrete, COL.concrete);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.8, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 抗战金融街老银行：竖向壁柱 + 厚重檐口 + 入口雨棚 */
  war_deco_bank(ctx) {
    let tris = 0;
    for (const e of ctx.edges) {
      const pil = Math.max(2, Math.round(e.len / 3.4));
      for (let i = 0; i < pil; i++) {
        const t = (i + 0.5) / pil;
        tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 0.16, ctx.base, lerp(e.az, e.bz, t) + e.nz * 0.16,
          0.42, ctx.eaveY - ctx.base, 0.3, CQ_FACADE.plinth, COL.concrete);
      }
    }
    tris += projectingBand(ctx, ctx.eaveY - 0.3, ctx.eaveY, 1.8, CQ_FACADE.plinth, COL.concrete);
    tris += projectingBand(ctx, ctx.base + 4.3, ctx.base + 4.6, 1.2, CQ_FACADE.plinth, COL.concrete);
    tris += emitBox(ctx, ctx.center.x - ctx.longest.nx * 3.0, ctx.base + 3.6, ctx.center.z - ctx.longest.nz * 3.0,
      3.0, 0.26, 2.2, CQ_FACADE.glass, COL.glass);
    tris += roofBox(ctx, 2.2, 1.5, 2.0, 1.8, 1.0, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 老电厂重工厂房：锯齿高侧窗 + 独立烟囱 + 吊装门 */
  factory_power_hall(ctx) {
    let tris = 0;
    tris += sawtoothRoof(ctx, 5, 2.2, CQ_FACADE.metal, COL.metal);
    tris += emitBox(ctx, ctx.center.x + ctx.spanX * 0.34, ctx.roofY, ctx.center.z - ctx.spanZ * 0.3,
      1.6, 9.0, 1.6, CQ_FACADE.brick, COL.rust);
    tris += emitBox(ctx, ctx.center.x + ctx.spanX * 0.34, ctx.roofY + 9.0, ctx.center.z - ctx.spanZ * 0.3,
      2.0, 0.8, 2.0, CQ_FACADE.concrete, COL.concreteDark);
    const e = ctx.longest;
    for (let i = 0; i < 2; i++) {
      const t = 0.3 + i * 0.4;
      tris += emitBox(ctx, lerp(e.ax, e.bx, t) + e.nx * 0.08, ctx.base, lerp(e.az, e.bz, t) + e.nz * 0.08,
        5.0, 6.0, 0.12, CQ_FACADE.metal, COL.metal);
    }
    for (let i = 0; i < 3; i++) {
      tris += roofBox(ctx, 0.8, 0.9, 0.8, -3.0 + i * 3.0, 2.0, CQ_FACADE.metal, COL.metal);
    }
    return tris;
  },

  /* 化工厂罐区附属楼：立式储罐 + 管廊 + 操作平台 */
  chemical_tank_farm(ctx) {
    let tris = 0;
    tris += emitCylinder(ctx, ctx.center.x - 3.2, ctx.center.z + 1.4, 2.0, ctx.base + 0.6, ctx.base + 6.0, 8, CQ_FACADE.metal, COL.tank);
    tris += emitCylinder(ctx, ctx.center.x + 1.6, ctx.center.z - 1.6, 1.6, ctx.base + 0.6, ctx.base + 5.0, 8, CQ_FACADE.metal, COL.tank);
    tris += projectingBand(ctx, ctx.base + 2.2, ctx.base + 2.46, 1.4, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x + 3.0, ctx.roofY + 0.6, ctx.center.z + 1.6, 0.55, 0.55, 6.0, CQ_FACADE.metal, COL.rust);
    tris += emitBox(ctx, ctx.center.x + 1.2, ctx.roofY + 0.6, ctx.center.z + 1.6, 4.0, 0.55, 0.55, CQ_FACADE.metal, COL.rust);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.5, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 粮仓筒仓：成组圆柱筒仓 + 顶部输送廊 */
  grain_silo(ctx) {
    let tris = 0;
    tris += emitCylinder(ctx, ctx.center.x - 3.0, ctx.center.z, 1.9, ctx.base, ctx.base + 8.0, 8, CQ_FACADE.concrete, COL.concrete);
    tris += emitCylinder(ctx, ctx.center.x + 0.2, ctx.center.z, 1.9, ctx.base, ctx.base + 8.0, 8, CQ_FACADE.concrete, COL.concrete);
    tris += emitCylinder(ctx, ctx.center.x + 3.4, ctx.center.z, 1.9, ctx.base, ctx.base + 8.0, 8, CQ_FACADE.concrete, COL.concrete);
    tris += emitBox(ctx, ctx.center.x, ctx.base + 8.0, ctx.center.z, 9.0, 1.0, 1.4, CQ_FACADE.metal, COL.metal);
    tris += projectingBand(ctx, ctx.base + 1.0, ctx.base + 1.26, 1.0, CQ_FACADE.concrete, COL.concreteDark);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.4, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 地铁出入口亭：独立小亭 + 雨棚 + 下行扶梯口 */
  subway_entrance(ctx) {
    let tris = 0;
    tris += roofBox(ctx, 3.0, 2.6, 2.6, 0, 0, CQ_FACADE.glass, COL.glass);
    tris += projectingBand(ctx, ctx.base + 2.4, ctx.base + 2.62, 2.4, CQ_FACADE.metal, COL.metal);
    tris += columnRun(ctx, ctx.longest, 2, ctx.base - 0.4, ctx.base + 2.4, 0.16, CQ_FACADE.metal, COL.metal);
    tris += emitBox(ctx, ctx.center.x, ctx.base - 0.6, ctx.center.z, 3.0, 0.5, 2.0, CQ_FACADE.concrete, COL.concreteDark);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY + 2.6, ctx.center.z, 0.12, 1.6, 0.12, CQ_FACADE.metal, COL.metal);
    tris += ringBand(ctx, ctx.roofY + 2.6, ctx.roofY + 3.1, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 长江索道站：候车厅 + 高耸索道塔 */
  cable_car_station(ctx) {
    let tris = 0;
    tris += projectingBand(ctx, ctx.base + 3.2, ctx.base + 3.46, 2.6, CQ_FACADE.metal, COL.metal);
    tris += columnRun(ctx, ctx.longest, 2, ctx.base - 0.3, ctx.base + 3.2, 0.18, CQ_FACADE.metal, COL.metal);
    tris += emitBox(ctx, ctx.center.x + ctx.spanX * 0.32, ctx.base, ctx.center.z - ctx.spanZ * 0.28,
      1.4, 16.0, 1.4, CQ_FACADE.concrete, COL.concreteDark);
    tris += emitBox(ctx, ctx.center.x + ctx.spanX * 0.32, ctx.base + 16.0, ctx.center.z - ctx.spanZ * 0.28,
      2.4, 0.7, 2.4, CQ_FACADE.metal, COL.metal);
    tris += emitBox(ctx, ctx.center.x, ctx.roofY, ctx.center.z, 0.3, 1.2, 0.3, CQ_FACADE.metal, COL.metal);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.5, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },

  /* 轻轨车辆段：大跨库房 + 轨道门洞 + 屋面通风帽 */
  monorail_depot(ctx) {
    let tris = 0;
    const e = ctx.longest;
    tris += emitPost(ctx, (e.ax + e.bx) / 2 - e.ux * 3.2 + e.nx * 0.8, (e.az + e.bz) / 2 - e.uz * 3.2 + e.nz * 0.8,
      ctx.base - 0.6, ctx.base + 5.0, 1.2, CQ_FACADE.concrete, COL.concreteDark);
    tris += emitPost(ctx, (e.ax + e.bx) / 2 + e.ux * 3.2 + e.nx * 0.8, (e.az + e.bz) / 2 + e.uz * 3.2 + e.nz * 0.8,
      ctx.base - 0.6, ctx.base + 5.0, 1.2, CQ_FACADE.concrete, COL.concreteDark);
    tris += projectingBand(ctx, ctx.base + 5.0, ctx.base + 5.5, 1.5, CQ_FACADE.concrete, COL.concrete);
    tris += gableRoof(ctx, 1.6, 0.6, CQ_FACADE.metal, COL.metal);
    for (let i = 0; i < 3; i++) {
      tris += roofBox(ctx, 0.9, 1.0, 0.9, -3.0 + i * 3.0, 1.2, CQ_FACADE.metal, COL.metal);
    }
    return tris;
  },

  /* 机场机库：拱壳屋盖 + 整幅吊装门 + 门前雨棚 */
  airport_hangar(ctx) {
    let tris = 0;
    tris += barrelVault(ctx, 3.0, CQ_FACADE.metalRoof, COL.metal);
    const e = ctx.longest;
    tris += emitBox(ctx, (e.ax + e.bx) / 2 + e.nx * 0.1, ctx.base, (e.az + e.bz) / 2 + e.nz * 0.1,
      Math.min(12, e.len * 0.7), 12.0, 0.16, CQ_FACADE.metal, COL.metal);
    tris += projectingBand(ctx, ctx.base + 12.0, ctx.base + 12.4, 2.0, CQ_FACADE.metal, COL.metal);
    tris += emitBox(ctx, ctx.center.x + ctx.spanX * 0.3, ctx.roofY + 3.0, ctx.center.z, 1.6, 0.7, 1.6, CQ_FACADE.metal, COL.metal);
    return tris;
  },

  /* 滨江观景平台：临江挑台 + 实心栏板 */
  riverside_apron(ctx) {
    let tris = 0;
    tris += projectingBand(ctx, ctx.base - 0.3, ctx.base + 0.05, 3.6, CQ_FACADE.concrete, COL.concrete);
    tris += projectingBand(ctx, ctx.base + 0.05, ctx.base + 1.05, 3.4, CQ_FACADE.concrete, COL.concreteDark);
    tris += retainingSkirt(ctx, 1.0, 0.2);
    tris += roofBox(ctx, 1.8, 1.3, 1.6, 1.8, 1.2, CQ_FACADE.concrete, COL.concrete);
    tris += ringBand(ctx, ctx.roofY, ctx.roofY + 0.85, CQ_FACADE.concrete, COL.concrete);
    return tris;
  },
};

/* ============================================================
   选型
   ------------------------------------------------------------
   context 可用信号（缺省一律当作没有）：
     slope            坡度（0~1，无量纲）
     groundRelief     建筑footprint范围内的地面高差（米）
     nearRiver        是否临江
     distanceToRiver  到岸线的距离（米）
     districtId       行政区（yuzhong / nanan / nanshan / guanyinqiao …）
     distanceToRail   到最近轨道的距离（米）
     heightAboveRiver 相对江面的高度（米）
     onSteepSlope     是否位于陡坡
     terrace          退台等级（0=无）
     width / depth / area / span   足迹尺寸（可选，缺省从 outline 推算）
     nearWaterEdge    是否贴着水边（码头、滩地、岸线）
     nearFloodPlain   是否在江边的洪泛滩上
     nearHistoricCore 是否在老街核心（十八梯、解放碑、洪崖洞一带）
     nearPark         是否紧邻公园绿地
     elevatedRoad     是否在高架桥下
     onRidge          是否骑在山脊上
     crossesRail      是否有轨道从建筑里穿过

   选型的分流顺序：硬性设施（轨道 / 站房 / 车库）→ 崖坡与临水 →
   商业与产业 → 区域与跨度 → 兜底。六成以上的楼没有可用标签，
   所以大部分规则只认形态与地形信号，不认 kind / use。
   ============================================================ */
const COMMERCIAL_RE = /^(commercial|retail|shop|supermarket|marketplace|wholesale|market|office|business)$/;
const INDUSTRIAL_RE = /^(industrial|warehouse|factory|hangar|manufacture|workshop|garage|storage|storage_tank|silo)$/;
const RESIDENTIAL_RE = /^(residential|apartments|house|detached|dormitory|terrace|hotel|bungalow)$/;
const STATION_RE = /^(train_station|station|public_transport)$/;
const TRANSPORT_RE = /^(transportation)$/;
const SCHOOL_RE = /^(school|university|college|kindergarten)$/;
const HOSPITAL_RE = /^(hospital|clinic|medical)$/;
const GARAGE_RE = /^(garage|parking|car_park|multi_storey_parking)$/;
const HANGAR_RE = /^(hangar|aerodrome)$/;
const TANK_RE = /^(storage_tank|silo|tank|reservoir)$/;
const ROOF_RE = /^(roof|roof_structure|service_roof)$/;
const HILLSIDE_DISTRICTS = new Set(['nanshan', 'lianglu', 'nanping', 'yubei', 'shapingba', 'jiulongpo']);
/* 新区：地势平、要求新，用规整板楼才不像硬套地域符号 */
const NEW_DISTRICTS = new Set(['guanyinqiao', 'lianglu', 'shuangfengqiao', 'nanping']);
/* 老城：地块窄、房子密，老筒子楼与骑楼才是主流 */
const OLD_CITY_DISTRICTS = new Set(['yuzhong']);
/* 高校区：成片宿舍与教学楼 */
const CAMPUS_DISTRICTS = new Set(['shapingba']);
/* 老工业区：厂区生活区与仓储 */
const INDUSTRIAL_DISTRICTS = new Set(['jiulongpo']);

/** 跨度分档：重庆的低层建筑并不小，窄面宽只是少数 */
const SPAN_NARROW = 20;
const SPAN_WIDE = 34;

function footprintMetrics(building, context, levels) {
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
  // 缺省跨度按实测分布取值：低层中位 39 m、中层 42 m，别默认成小铺面
  if (!Number.isFinite(width) || width <= 0) width = levels <= 3 ? 34 : levels <= 7 ? 30 : 26;
  if (!Number.isFinite(depth) || depth <= 0) depth = levels <= 3 ? 22 : levels <= 7 ? 24 : 22;
  if (!Number.isFinite(area) || area <= 0) area = width * depth;
  const minSide = Math.max(1, Math.min(width, depth));
  const aspect = Math.max(width, depth) / minSide;
  // 窄面宽：面宽小或进深远大于面宽，实测里只有约三成属于这一类
  return { width, depth, area, aspect, span: Math.max(width, depth), narrow: aspect >= 2.0 || minSide <= 16 };
}

/**
 * 重庆地域规则选型：每条规则都写明「地理 → 形态」的因果。
 * 优先级：硬性设施（轨道 / 站房 / 车库 / 库房）→ 崖坡与临水 → 商业与产业 → 兜底。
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
  const onSteepSlope = c.onSteepSlope !== undefined ? !!c.onSteepSlope : slope >= 0.32;
  /* 地形与城市信号的补充项，缺省一律当作没有 */
  const nearHistoricCore = !!c.nearHistoricCore;
  const onRidge = !!c.onRidge;
  const nearFloodPlain = !!c.nearFloodPlain;
  const nearWaterEdge = !!c.nearWaterEdge;
  const elevatedRoad = !!c.elevatedRoad;
  const nearPark = !!c.nearPark;
  const m = footprintMetrics(b, c, levels);

  const commercial = COMMERCIAL_RE.test(kind) || COMMERCIAL_RE.test(use) || /retail|wholesale|market/.test(kind);
  const industrial = INDUSTRIAL_RE.test(kind) || /industrial|warehouse|factory/.test(use);
  const residential = RESIDENTIAL_RE.test(kind) || /residential|apartments/.test(use);
  const station = STATION_RE.test(kind) || use === 'station' || use === 'public_transport';

  /* 规则 1：轨道从建筑里穿过 —— 重庆把轨道编进楼里（李子坝）。
     轨道贴着楼、楼又够高，才能让列车从门洞里穿过去。 */
  if (c.crossesRail === true && levels >= 8) return 'rail_through';
  /* 规则 2：轨道穿楼的基座段 —— 门洞要整个收进轨道，基座必须全架空。 */
  if (c.crossesRail === true) return 'liziba_cut';
  /* 规则 3：轨道站房 —— 站房有专用形态（大跨入口 + 出入口雨棚）。 */
  if (station) return 'metro_station';
  /* 规则 4：轨道交通出入口亭 —— 一层高的小亭，人从这里下到轨道层。 */
  if (TRANSPORT_RE.test(kind)) return levels <= 2 ? 'subway_entrance' : 'monorail_depot';
  /* 规则 5：立体车库 —— 车库层高矮、开口大，和住宅完全不同。 */
  if (GARAGE_RE.test(kind) || use === 'parking') return 'parking_ramp';
  /* 规则 6：机库 —— 门要大到飞机能开进去，跨度一大只能薄壳。 */
  if (HANGAR_RE.test(kind)) return 'airport_hangar';
  /* 规则 7：屋顶构筑物 —— 楼顶的水箱间与楼梯出口是每栋楼都要有的小房子。 */
  if (ROOF_RE.test(kind)) return 'roof_utility_house';
  /* 规则 8：学校与高校 —— 山城的操场只能挖在坡上，教学楼贴坡退台。 */
  if (SCHOOL_RE.test(kind) || /school|university|college|kindergarten/.test(use)) return 'school_yard_block';
  /* 规则 9：学生宿舍 —— 高校区成片的外廊窄板楼。 */
  if (kind === 'dormitory' || use === 'dormitory' || use === 'hostel') return 'university_dorm';
  /* 规则 10：办公楼 —— 新区规整幕墙板楼；低层的办公与社区服务站同类。 */
  if (kind === 'office' || use === 'office') return levels >= 4 ? 'office_slab_tower' : 'community_service';
  /* 规则 11：医院 —— 大跨门厅 + 屋顶花园裙楼。 */
  if (HOSPITAL_RE.test(kind)) return 'hospital_podium';
  /* 规则 12：储罐与筒仓 —— 罐区的主体是罐体，操作房只是附属体量。 */
  if (TANK_RE.test(kind)) return 'chemical_tank_farm';
  /* 规则 13：索道站 —— 站房矮，旁边那座索道塔才是地标。 */
  if (kind === 'cable_car' || use === 'cable_car') return 'cable_car_station';
  /* 规则 14：工业建筑 —— 按区位分成电厂、化工厂、锯齿厂房与码头仓库。
     九龙坡是重庆的老化工区，罐体比房子显眼；沿江的厂房要朝江装卸。 */
  if (industrial || /industrial|warehouse|factory|manufacture|workshop/.test(kind)) {
    if (nearWaterEdge || (districtId === 'jiulongpo' && levels >= 4)) return 'chemical_tank_farm';
    if (nearRiver && levels <= 3) return 'wharf_warehouse';
    if (nearRiver) return 'factory_sawtooth';
    if (levels <= 3) return 'vent_stack_annex';
    return 'factory_power_hall';
  }
  /* 规则 15：高层商业综合体 —— 裙房吃沿街商业，塔楼回收容积率。 */
  if (commercial && levels >= 12) return 'podium_tower';
  /* 规则 16：中高层商业 —— 新区是写字楼，沿坡就势的是坡街商住。 */
  if (commercial && levels >= 6) return slope >= 0.14 ? 'stair_terrace' : 'office_slab_tower';
  /* 规则 17：历史街区的银行与老铺 —— 金融街讲对称，坡街讲跌落。 */
  if (commercial && nearHistoricCore && levels >= 3) return 'war_deco_bank';
  if (commercial && nearHistoricCore && levels <= 2) return 'ciqikou_old_shop';
  /* 规则 18：高架桥下的商铺 —— 柱网之间的缝隙就是铺面。 */
  if (elevatedRoad && commercial && levels <= 3) return 'overpass_shop';
  /* 规则 19：坡地社区服务站 —— 坡边一块平地，底层柱廊让行人通过。 */
  if (nearPark && levels <= 4 && !commercial) return 'community_service';
  /* 规则 20：沿江防洪泵站 —— 房小闸大，闸门才是主体。 */
  if (nearFloodPlain && nearWaterEdge && levels <= 2 && !commercial) return 'flood_control_pump';
  /* 规则 21：历史街区的低层老屋 —— 沿街面窄、层数少的老联排。 */
  if (nearHistoricCore && levels <= 3) return 'shibati_row';
  if (nearHistoricCore && levels <= 7) return 'old_low_rise';
  /* 规则 22：超大跨低层商业 —— 家居卖场这类门面的跨度能到 60 m 以上。 */
  if (commercial && levels <= 3 && m.span >= 60) return 'furniture_mall';
  /* 规则 23：大跨低层商业 —— 朝天门商埠货多地少，只能大跨无隔墙。 */
  if (commercial && levels <= 3 && (m.area >= 1200 || m.span >= 44)) return 'shipbuilding_market';
  /* 规则 24：退台式市场棚 —— 摊位一层层往后退台叠上去。 */
  if (commercial && levels <= 3 && m.span >= SPAN_WIDE) return 'market_shed_tier';
  /* 规则 25：中跨低层商业 —— 成排门脸与门面长排。 */
  if (commercial && levels <= 3 && m.span >= SPAN_NARROW) return 'market_loft';
  /* 规则 26：沿坡商业 —— 坡街地面本身是台阶，底商只能一级级跟着坡。 */
  if (commercial && slope >= 0.14 && levels <= 9) return 'stair_terrace';
  /* 规则 27：窄面宽低层临街面 —— 老街骑楼把街道让给人行道。 */
  if (commercial && levels <= 3 && m.span < SPAN_NARROW) return 'old_shop_house';
  /* 规则 28：临崖坡上的商业综合体 —— 首层架空，让出坡道当主入口。 */
  if (commercial && levels >= 4 && levels <= 8 && (slope >= 0.18 || onRidge)) return 'ramp_podium_mall';
  /* 规则 29：坡地农居 —— 梯坎边的独栋坡顶与菜地。 */
  if (levels <= 3 && slope >= 0.22 && !nearRiver && m.span < SPAN_NARROW && !HILLSIDE_DISTRICTS.has(districtId)) {
    return 'terrace_farmhouse';
  }
  /* 规则 30：坡地独栋 —— 南山别墅顺等高线摆，用坡顶排雾水。 */
  if (residential && levels <= 4 && (onSteepSlope || slope >= 0.3) && !nearRiver) {
    return districtId === 'nanshan' ? 'nanshan_hill_villa' : 'villa_hillside';
  }
  /* 规则 31：崖上退台 —— 崖面没有平地，房子只能一级级朝峡谷探出去。 */
  if (onSteepSlope && nearRiver && levels >= 3) return 'warp_house';
  /* 规则 32：贴崖吊脚 —— 洪崖洞一带的房子跨过崖口，柱脚落到崖下。 */
  if (onSteepSlope && nearRiver && levels <= 2) return 'hongyadong_stilt';
  /* 规则 33：临江的低层大跨 —— 码头货栈，货直接上船。 */
  if (levels <= 3 && m.span >= SPAN_WIDE && (nearRiver || nearWaterEdge)) return 'tanjin_dock_stilt';
  /* 规则 34：轨道沿线的低层大跨 —— 库房与设备用房贴着轨道。 */
  if (levels <= 3 && m.span >= SPAN_WIDE && railDist <= 80) return 'monorail_depot';
  /* 规则 35：坡坎上的低层大跨 —— 雨棚顶着一层层摊棚。 */
  if (levels <= 3 && m.span >= SPAN_WIDE && slope >= 0.18) return 'slope_canopy_market';
  /* 规则 36：平地上的低层大跨 —— 大跨棚架：市场、仓库、老校部都是这个体量。 */
  if (levels <= 3 && m.span >= SPAN_WIDE) return 'market_shed_tier';
  /* 规则 37：临水老宅的干栏 —— 底层架空，正身悬在崖口之上。 */
  if (nearWaterEdge && levels <= 4 && !commercial) return 'stilt_house';
  /* 规则 38：坡地切填方 —— 挡墙砌成房子的一部分。 */
  if (slope >= 0.25 && relief >= 9 && levels >= 4) return 'jiaochao_dam';
  /* 规则 39：轨道沿线的职工宿舍 —— 铁路系统把宿舍挂在轨道边。 */
  if (railDist <= 45 && levels >= 4 && levels <= 7) return 'rail_worker_slab';
  /* 规则 40：滨江观景平台 —— 体量让开，把平台挑到江边。 */
  if (nearRiver && levels <= 3 && !commercial) return 'riverside_apron';
  /* 规则 41：坡地民居 —— 一户压一户地叠上去是最省工的做法。 */
  if (slope >= 0.18 && levels <= 10) return 'stacked_terrace';
  /* 规则 42：窄面宽高层 —— 渝中地块窄而深，板楼加外挂走廊是唯一解。 */
  if (levels >= 8 && m.narrow) return 'tube_apartment';
  /* 规则 43：渝中老城的中高层 —— 老筒子楼。 */
  if (levels >= 8 && OLD_CITY_DISTRICTS.has(districtId)) return 'tube_apartment';
  /* 规则 44：新区的高层 —— 没有地形信号就别硬套地域符号。 */
  if (levels >= 8) return 'new_town_slab';
  /* 规则 45：职工宿舍 —— 窄面宽的外廊板楼，确实像厂矿家属院才用。 */
  if (levels >= 4 && levels <= 7 && !commercial && m.narrow && m.span >= SPAN_NARROW) return 'corridor_block';
  /* 规则 46：高校区宿舍板 —— 沙坪坝一带成片的宿舍楼。 */
  if (levels >= 4 && levels <= 7 && CAMPUS_DISTRICTS.has(districtId)) return 'university_dorm';
  /* 规则 47：老工业区的家属宿舍 —— 九龙坡厂区生活区。 */
  if (levels >= 4 && levels <= 7 && INDUSTRIAL_DISTRICTS.has(districtId)) return 'factory_worker_dorm';
  /* 规则 48：新区的中高层 —— 江北嘴、南坪一带的规整板楼。 */
  if (levels >= 4 && levels <= 7 && NEW_DISTRICTS.has(districtId)) return 'office_slab_tower';
  /* 规则 49：渝中老城的中层 —— 窄面宽，筒子楼与坡地民居之间。 */
  if (levels >= 4 && levels <= 7 && OLD_CITY_DISTRICTS.has(districtId)) return 'tube_apartment';
  /* 规则 50：铁路沿线的老厂区宿舍 —— 轨道边的成排宿舍。 */
  if (levels >= 4 && levels <= 7 && railDist <= 120) return 'rail_worker_slab';
  /* 规则 51：窄面宽的多层 —— 老筒子楼是重庆最常见的多层住宅。 */
  if (levels >= 4 && levels <= 7 && m.narrow) return 'tube_apartment';
  /* 规则 52：标了住宅的中等跨度多层 —— 顺坡退台式板楼。 */
  if (levels >= 4 && levels <= 7 && residential && m.span < SPAN_WIDE) return 'stacked_terrace';
  /* 规则 53：标了住宅的大底盘多层 —— 规整的成片住宅楼。 */
  if (levels >= 4 && levels <= 7 && residential) return 'new_town_slab';
  /* 规则 54：无标签的中等跨度多层 —— 老筒子楼。 */
  if (levels >= 4 && levels <= 7 && m.span < SPAN_WIDE) return 'tube_apartment';
  /* 规则 55：无标签的大底盘多层 —— 办公与商业合体的大底盘板楼。 */
  if (levels >= 4 && levels <= 7) return 'office_slab_tower';
  /* 规则 56：低层老城联排 —— 一户挨一户贴着街口连成街墙。 */
  if (levels <= 3) return 'old_low_rise';
  /* 规则 57：兜底 —— 地理信号不足时宁可给常规体量，也不要硬套地域符号。 */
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
