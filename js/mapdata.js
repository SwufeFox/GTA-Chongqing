/* ============================================================
   mapdata.js — 雾都九重 地形数据（程序化生成）
   ============================================================
   地貌原型：重庆（长江 + 嘉陵江交汇的山城）。
   骨架要素：
     · 长江自西南入城，穿过渝中半岛东端，在朝天门与嘉陵江汇合
     · 嘉陵江自西北而来，在渝中半岛北侧切出一道深谷
     · 渝中半岛是母城，两江之间的一道脊，地势中部高、两端低
     · 南岸是连绵山脊（南山、缙云山、铜锣山），北岸是江北台地
     · 跨江大桥、索道、码头把人从这一岸送到那一岸
   高度场由「离江距离 + 山体高斯 + 区域基准」生成，
   量化出台地与陡坡，表现重庆真实的立体落差。
   所有图形程序化生成，不包含任何第三方美术素材。
   ============================================================ */

export const MAP_W = 120;
export const MAP_H = 90;
export const CELL = 30;                 // 每格 30 米
export const WORLD_W = MAP_W * CELL;    // 3600 m
export const WORLD_H = MAP_H * CELL;    // 2700 m

export const CELL_WATER = 0;
export const CELL_LAND = 1;
export const CELL_BRIDGE = 2;

/** 一格最多能爬上的高度（米）：与 README「一格最多爬 4.5 米」一致 */
export const MAX_CLIMB = 4.5;
/** 挡土墙高差阈值（米）：city.js 在相邻格高差超过它时立墙 */
export const WALL_STEP = 6.0;

/* ============================================================
   水系：中心线折线 + 宽度
   ============================================================ */
export const RIVERS = [
  {
    name: 'changjiang',
    // 长江：西南入城 → 沿渝中半岛南岸东流 → 朝天门折东北出城
    pts: [
      [4, 88], [14, 85], [24, 82], [33, 80], [42, 79], [50, 79],
      [58, 79], [66, 78], [73, 76], [79, 72], [84, 66], [88, 58],
      [92, 49], [97, 40], [103, 31], [110, 22], [117, 13],
    ],
    width: [240, 380, 460, 500, 520, 540, 560],
  },
  {
    name: 'jialing',
    // 嘉陵江：西北 → 渝中半岛北岸 → 绕东北角后在朝天门汇入长江
    pts: [
      [2, 16], [10, 20], [19, 24], [28, 28], [37, 32], [46, 35],
      [54, 38], [62, 40], [70, 42], [77, 46], [82, 53], [84, 62],
      [82, 70], [77, 75],
    ],
    width: [140, 200, 260, 300, 330, 350, 360],
  },
];

/** 山体：高斯隆起（中心 cx,cy、峰值、半径） */
export const HILLS = [
  { name: 'nanshan',   cx: 96, cy: 78, r: 24, h: 150 },  // 南山（主峰，城南屏障）
  { name: 'jinyun',    cx: 22, cy: 62, r: 20, h: 104 },   // 缙云山
  { name: 'tongluo',   cx: 106, cy: 36, r: 22, h: 108 },  // 铜锣山
  { name: 'eleping',   cx: 63, cy: 54, r: 8,  h: 72 },    // 鹅岭（渝中半岛脊线）
  { name: 'dashan',    cx: 40, cy: 76, r: 15, h: 92 },    // 大山
  { name: 'beibei',    cx: 14, cy: 40, r: 13, h: 68 },   // 北碚山
  { name: 'luoquan',   cx: 86, cy: 56, r: 12, h: 62 },    // 洛碛
];

/** 区域定义：颜色、密度、高度区间、路网密度 */
export const DISTRICTS = [
  {
    id: 'yuzhong', name: '渝中母城', en: 'YUZHONG',
    rect: [58, 46, 78, 60],
    fill: '#231d2b', wall: ['#7a708a', '#685f78', '#5a5268'], roof: '#342c3e',
    neon: '#ff2e88', accent: '#3df0ff', rx: 3, ry: 3,
    hMin: 18, hMax: 95, density: 0.9, palms: 0, glassy: 0.75, dense: true,
  },
  {
    id: 'jiefangbei', name: '解放碑', en: 'JIEFANGBEI',
    rect: [64, 49, 71, 55],
    fill: '#2b2236', wall: ['#8b7f9e', '#786d8a', '#665d78'], roof: '#3c324a',
    neon: '#ffd23d', accent: '#ff2e88', rx: 3, ry: 2,
    hMin: 45, hMax: 165, density: 0.95, palms: 0, glassy: 0.9, dense: true,
  },
  {
    id: 'chaotianmen', name: '朝天门', en: 'CHAOTIANMEN',
    rect: [64, 58, 80, 68],
    fill: '#261e2a', wall: ['#8c7a8e', '#77687a', '#645868'], roof: '#362b3c',
    neon: '#ff8a3d', accent: '#3df0ff', rx: 3, ry: 3,
    hMin: 14, hMax: 70, density: 0.86, palms: 0, glassy: 0.6, docks: true,
  },
  {
    id: 'hongyadong', name: '洪崖洞', en: 'HONGYADONG',
    rect: [56, 56, 64, 63],
    fill: '#2a1d22', wall: ['#a87664', '#916455', '#7c5548'], roof: '#4d322c',
    neon: '#ff6bd6', accent: '#ffb43d', rx: 3, ry: 2,
    hMin: 8, hMax: 30, density: 0.92, palms: 0, stilt: true,
  },
  {
    id: 'liziba', name: '李子坝', en: 'LIZIBA',
    rect: [50, 50, 58, 57],
    fill: '#221e2b', wall: ['#74708a', '#636078', '#545266'], roof: '#312c3e',
    neon: '#3df0ff', accent: '#8bff6b', rx: 3, ry: 3,
    hMin: 14, hMax: 62, density: 0.8, palms: 0, glassy: 0.5,
  },
  {
    id: 'nanan', name: '南岸', en: 'NANAN',
    rect: [70, 68, 104, 88],
    fill: '#1e2623', wall: ['#647c74', '#566b64', '#4a5c56'], roof: '#2d3936',
    neon: '#8bff6b', accent: '#3df0ff', rx: 5, ry: 4,
    hMin: 8, hMax: 34, density: 0.62, palms: 0.25, slope: true,
  },
  {
    id: 'nanshan_top', name: '南山顶', en: 'NANSHAN',
    rect: [80, 74, 100, 88],
    fill: '#1c2421', wall: ['#5c706a', '#4f615b', '#43524d'], roof: '#283431',
    neon: '#ff8ad8', accent: '#ffb43d', rx: 6, ry: 6,
    hMin: 5, hMax: 16, density: 0.3, palms: 0.5, slope: true,
  },
  {
    id: 'jiulongpo', name: '九龙坡', en: 'JIULONGPO',
    rect: [42, 62, 60, 80],
    fill: '#24211c', wall: ['#857c66', '#726a58', '#605a4b'], roof: '#3a352c',
    neon: '#ffd23d', accent: '#ff8a3d', rx: 5, ry: 4,
    hMin: 7, hMax: 26, density: 0.72, palms: 0.15, industrial: true,
  },
  {
    id: 'xiakou', name: '下浩老街', en: 'XIAKOU',
    rect: [26, 42, 40, 56],
    fill: '#33302a', wall: ['#f2c98e', '#e0b478', '#cb9d63'], roof: '#b4603f',
    neon: '#ffd23d', accent: '#ff8a3d', rx: 4, ry: 4,
    hMin: 5, hMax: 19, density: 0.76, palms: 0.3, oldtown: true,
  },
  {
    id: 'cuntan', name: '寸滩老街', en: 'CUNTAN',
    rect: [10, 38, 28, 50],
    fill: '#2a2a33', wall: ['#c9d6d8', '#b1c0c4', '#98a9ae'], roof: '#6d4a55',
    neon: '#ff6bd6', accent: '#8bff6b', rx: 4, ry: 4,
    hMin: 5, hMax: 20, density: 0.7, palms: 0.28, oldtown: true,
  },
  {
    id: 'shapingba', name: '沙坪坝', en: 'SHAPINGBA',
    rect: [22, 52, 44, 68],
    fill: '#231f2b', wall: ['#7d7394', '#6b627f', '#5a526c'], roof: '#342c40',
    neon: '#c07bff', accent: '#3df0ff', rx: 4, ry: 4,
    hMin: 10, hMax: 48, density: 0.74, palms: 0.2, campus: true,
  },
  {
    id: 'ciqikou', name: '磁器口', en: 'CIQIKOU',
    rect: [36, 38, 48, 50],
    fill: '#281e20', wall: ['#99786d', '#82655c', '#6e554d'], roof: '#42322e',
    neon: '#ff8a3d', accent: '#ffd23d', rx: 4, ry: 3,
    hMin: 5, hMax: 22, density: 0.84, palms: 0.1, oldtown: true,
  },
  {
    id: 'jiangbei', name: '江北', en: 'JIANGBEI',
    rect: [70, 24, 100, 46],
    fill: '#1e242b', wall: ['#6b7d8c', '#5c6c7a', '#4f5d69'], roof: '#2c343d',
    neon: '#3df0ff', accent: '#8bff6b', rx: 5, ry: 4,
    hMin: 9, hMax: 46, density: 0.66, palms: 0.15,
  },
  {
    id: 'guanyinqiao', name: '观音桥', en: 'GUANYINQIAO',
    rect: [78, 32, 92, 44],
    fill: '#24202e', wall: ['#827496', '#706482', '#5f556e'], roof: '#373046',
    neon: '#ff6bd6', accent: '#ffd23d', rx: 4, ry: 3,
    hMin: 18, hMax: 78, density: 0.88, palms: 0.1, glassy: 0.6,
  },
  {
    id: 'beibei', name: '北碚', en: 'BEIBEI',
    rect: [4, 30, 26, 48],
    fill: '#1e2620', wall: ['#6a8070', '#5a6e60', '#4d5e52'], roof: '#2d3830',
    neon: '#8bff6b', accent: '#3df0ff', rx: 6, ry: 6,
    hMin: 6, hMax: 26, density: 0.52, palms: 0.35, campus: true,
  },
  {
    id: 'lijiatuo', name: '李家沱', en: 'LIJIATUO',
    rect: [40, 84, 58, 90],
    fill: '#24201b', wall: ['#807260', '#6d6152', '#5c5245'], roof: '#383229',
    neon: '#ffb43d', accent: '#ff8a3d', rx: 6, ry: 6,
    hMin: 5, hMax: 22, density: 0.5, palms: 0.2, industrial: true,
  },
  {
    id: 'yubei', name: '渝北', en: 'YUBEI',
    rect: [100, 48, 118, 72],
    fill: '#1d2229', wall: ['#667785', '#586773', '#4b5762'], roof: '#293138',
    neon: '#3df0ff', accent: '#ff2e88', rx: 7, ry: 6,
    hMin: 9, hMax: 40, density: 0.46, palms: 0.12, airfield: true,
  },
];

/** 绿地 / 广场（不建楼）—— 每个矩形必须整块落在陆地上（江面/桥面上一格都没有） */
export const GREEN_RECTS = [
  [59, 49, 62, 52],   // 解放碑中心广场
  [66, 48, 68, 50],   // 朝天门码头空地（原 69..72/48..51 压在索道桥面上）
  [26, 40, 29, 43],   // 磁器口后街
  [75, 30, 78, 33],   // 观音桥商圈绿地
  [88, 76, 91, 79],   // 南山茶园（原 66..70/70..74 整块在长江江面上）
  [45, 50, 47, 52],   // 李子坝公园
];

/** 地标（格坐标）—— 引擎为其保留地块并放置专属建筑 */
export const LANDMARKS = [
  { id: 'wugong', name: '南山矿井', kind: 'wugong', cx: 86, cy: 84, district: 'nanshan_top', note: '井口封了' },
  { id: 'ropeway', name: '江北索道站', kind: 'ropeway', cx: 84, cy: 38, district: 'guanyinqiao', note: '麦雅在这传话' },
  { id: 'radio', name: '雾都电台', kind: 'radio', cx: 26, cy: 60, district: 'shapingba', note: '铁梅的台' },
  { id: 'transmitter', name: '老君洞塔', kind: 'transmitter', cx: 96, cy: 78, district: 'nanshan_top', note: '拉闸的塔' },
  { id: 'hq', name: '潮汐集团总部', kind: 'hq', cx: 64, cy: 52, district: 'jiefangbei', note: '陈铎的楼' },
  { id: 'studio', name: '南岸货场', kind: 'studio', cx: 94, cy: 74, district: 'nanshan_top', note: '热钱在这' },
  { id: 'police', name: '雾都公安分局', kind: 'police', cx: 66, cy: 62, district: 'chaotianmen', note: '何德生关在这' },
  { id: 'hospital', name: '江城医院', kind: 'hospital', cx: 60, cy: 58, district: 'hongyadong', note: '死了从这醒' },
  { id: 'market', name: '十八梯夜市', kind: 'market', cx: 58, cy: 60, district: 'hongyadong', note: '周哥的地盘' },
  { id: 'safehouse', name: '码头吊脚楼', kind: 'safehouse', cx: 57, cy: 62, district: 'hongyadong', note: '人从这撤' },
  { id: 'club', name: '雾港俱乐部', kind: 'club', cx: 62, cy: 48, district: 'yuzhong', note: '夜里开工' },
  { id: 'hangar', name: '两江机库', kind: 'hangar', cx: 108, cy: 58, district: 'yubei', note: '陈铎的机库' },
  { id: 'apartment', name: '临江高层', kind: 'apartment', cx: 60, cy: 48, district: 'yuzhong', note: '阿岚的窝' },
  { id: 'gates', name: '南山闸口', kind: 'gates', cx: 80, cy: 84, district: 'nanshan_top', note: '上塔必经' },
  { id: 'archive', name: '集团档案库', kind: 'archive', cx: 106, cy: 50, district: 'yubei', note: '陈铎的账' },
  { id: 'depot', name: '江北机修厂', kind: 'depot', cx: 88, cy: 34, district: 'guanyinqiao', note: '图纸交到这' },
  { id: 'coastguard', name: '航务塔', kind: 'coastguard', cx: 68, cy: 64, district: 'chaotianmen', note: '账本从这推上去' },
  { id: 'press', name: '梯坎印刷所', kind: 'press', cx: 56, cy: 60, district: 'hongyadong', note: '账本在这印' },
];

/** 玩家初始位置：渝中母城内部（十八梯北侧，街道密集） */
export const START_CELL = { cx: 58, cy: 58 };

/** 地标所在格：道路不铺、连通修补也不许占用（否则地标会被车道穿过） */
const LANDMARK_CELLS = new Set(LANDMARKS.map((l) => l.cy * MAP_W + l.cx));

export const RADIO_STATIONS = [
  { id: 'FM 98.7', name: '山城调频', sub: 'CHONGQING FM', genre: 'synthwave', locked: false },
  { id: 'FM 101.3', name: '雾里人间', sub: 'MIST RADIO', genre: 'house', locked: false },
  { id: 'CH 16', name: '江上航务', sub: 'RIVER TRAFFIC', genre: 'police', locked: false },
  { id: 'FM 104.5', name: '雾语', sub: 'AMBIENT', genre: 'ambient', locked: false },
  { id: 'FM 89.3', name: '海盗台', sub: 'PIRATE', genre: 'synthwave', locked: true, unlockChapter: 2 },
];

/* ============================================================
   高度场
   ============================================================ */

/** 确定性 hash → [0,1) */
function hash2(x, y) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** 二维值噪声 */
function valueNoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi), b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

/** 点到线段的距离与最近参数 */
function distToSegment(px, py, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - x0) * dx + (py - y0) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = x0 + dx * t, cy = y0 + dy * t;
  return { d: Math.hypot(px - cx, py - cy), t };
}

/**
 * 计算某点到最近江岸线的距离（格）与该处江宽
 */
function riverDistance(x, y) {
  let best = Infinity, bestWidth = 200;
  for (const r of RIVERS) {
    for (let i = 0; i < r.pts.length - 1; i++) {
      const [x0, y0] = r.pts[i], [x1, y1] = r.pts[i + 1];
      const { d, t } = distToSegment(x, y, x0, y0, x1, y1);
      if (d < best) {
        best = d;
        const seg = i / (r.pts.length - 1);
        const w = r.width;
        const f = seg * (w.length - 1);
        const i0 = Math.floor(f);
        const i1 = Math.min(w.length - 1, i0 + 1);
        bestWidth = w[i0] + (w[i1] - w[i0]) * (f - i0);
      }
    }
  }
  return { d: best, width: bestWidth };
}

/** 计算高度场（米） */
function buildHeight(cells) {
  const h = new Float32Array(MAP_W * MAP_H);

  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (cells[i] === CELL_WATER) { h[i] = 0; continue; }

      const { d, width } = riverDistance(x, y);
      // 离江越远越高：滨江 4~12 米，然后缓升
      let base = 3 + Math.pow(Math.min(d, 30) / 30, 1.5) * 22;

      // 山体高斯
      for (const hill of HILLS) {
        const hd = Math.hypot(x - hill.cx, y - hill.cy);
        if (hd < hill.r) {
          const k = 1 - hd / hill.r;
          base += hill.h * k * k;
        }
      }

      // 渝中半岛中部抬升（母城脊线）
      const pd = Math.hypot((x - 63) / 1.15, y - 52);
      if (pd < 14) {
        const k = 1 - pd / 14;
        base += 30 * k * k;
      }

      // 噪声：让等高线不规则
      base += (valueNoise(x * 0.19 + 3.1, y * 0.19 - 7.4) - 0.5) * 7;

      h[i] = Math.max(2, base);
    }
  }

  // 保留滨江缓坡与柔和的城市台地起伏，避免过陡的台阶断层卡车
  for (let i = 0; i < h.length; i++) {
    if (cells[i] === CELL_WATER) continue;
    const v = h[i];
    if (v < 65) {
      const soft = Math.round(v / 3) * 3;
      h[i] = v * 0.78 + soft * 0.22;
    } else {
      const step = 8;
      h[i] = v * 0.55 + Math.round(v / step) * step * 0.45;
    }
  }

  // 平滑：市区道路与街区采用连续缓坡，高山区保留雄浑轮廓
  for (let pass = 0; pass < 7; pass++) {
    const next = h.slice();
    for (let y = 0; y < MAP_H; y++) {
      for (let x = 0; x < MAP_W; x++) {
        const i = y * MAP_W + x;
        if (cells[i] === CELL_WATER) continue;
        let sum = 0, n = 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
          const j = ny * MAP_W + nx;
          if (cells[j] === CELL_WATER) continue;
          sum += h[j]; n++;
        }
        if (!n) continue;
        const avg = sum / n;
        const thresh = h[i] < 65 ? 2.2 : 6.0;
        if (Math.abs(h[i] - avg) > thresh) next[i] = h[i] * 0.35 + avg * 0.65;
      }
    }
    h.set(next);
  }

  return h;
}

/** 水面：按到江心线的距离栅格化（非江面为陆地） */
function rasterizeWater() {
  const cells = new Uint8Array(MAP_W * MAP_H).fill(CELL_LAND);
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const { d, width } = riverDistance(x, y);
      // width 是米，d 是格；统一换算成格比较
      const halfCells = (width * 0.5) / CELL;
      if (d < halfCells) cells[y * MAP_W + x] = CELL_WATER;
    }
  }
  return cells;
}

/** 海岸侵蚀：让江岸线不规则 */
function erode(cells, amount = 1) {
  for (let pass = 0; pass < amount; pass++) {
    const next = cells.slice();
    for (let y = 0; y < MAP_H; y++) {
      for (let x = 0; x < MAP_W; x++) {
        const i = y * MAP_W + x;
        const isWater = cells[i] === CELL_WATER;
        let wN = 0, lN = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) { wN++; continue; }
            if (cells[ny * MAP_W + nx] === CELL_WATER) wN++; else lN++;
          }
        }
        if (isWater) {
          const n = valueNoise(x * 0.33 - 5.5, y * 0.33 + 2.2);
          if (lN >= 7 && n < 0.26) next[i] = CELL_LAND;
        } else {
          const n = valueNoise(x * 0.33 + 8.8, y * 0.33 - 4.4);
          if (wN >= 5 && n > 0.5) next[i] = CELL_WATER;
        }
      }
    }
    cells.set(next);
  }
}

/** 跨江大桥与索道：连接两岸的线段，栅格化为桥面 */
export const SPANS = [
  // 朝天门大桥：跨长江（南岸 y≈79 → 渝中 y≈62）
  { name: 'chaotianmen_bridge', pts: [[70, 74], [68, 70], [66, 66], [65, 63]], bridge: true },
  // 嘉陵江大桥：跨嘉陵江北岸（y≈40 → 渝中 y≈44）
  { name: 'jialing_bridge', pts: [[56, 39], [59, 41], [62, 43]], bridge: true },
  // 东水门大桥：渝中（十八梯南侧）→ 长江南岸。
  // 旧折线 [[60,62],[58,66],[56,70]] 整段都落在渝中陆地上（stampSpans 只在江面上铺桥格），
  // 等于一座「没有江的桥」；这里按实测江面（x≈60 处水面 y≈71..85）改成真正跨江。
  { name: 'dongshuimen', pts: [[60, 66], [60, 76], [60, 86]], bridge: true },
  // 长江索道：渝中 → 江北
  { name: 'cableway', pts: [[68, 46], [72, 48], [76, 51]], bridge: true },
  // 大渡口大桥：长江南岸东西向
  { name: 'daping', pts: [[46, 78], [52, 79], [58, 80]], bridge: true },
  // 黄花园大桥：渝中 → 长江南岸
  { name: 'huanghuayuan', pts: [[72, 70], [74, 74]], bridge: true },
  // 菜园坝大桥：嘉陵江下游
  { name: 'caotangba', pts: [[44, 38], [48, 40], [52, 42]], bridge: true },
  // 渝北便桥
  { name: 'liangjiang', pts: [[78, 58], [84, 60]], bridge: true },
];

/** 桥面格标记（1 = 桥），由 buildMap 填充 */
export let BRIDGE_CELLS = new Int32Array(MAP_W * MAP_H);

/** 取桥面格标记（外部模块不能重绑定 export let） */
export function getBridgeCells() { return BRIDGE_CELLS; }

/** 桥的最大纵坡：0.12（12%），重庆山城桥的实际量级 */
const BRIDGE_MAX_GRADE = 0.12;
/** 每跨一格允许的最大高差（12% × 30 m = 3.6 m） */
const BRIDGE_MAX_STEP = BRIDGE_MAX_GRADE * CELL;
/** 桥面最低高度（米）：江面高程是 0，桥面不许沉进江里 */
const BRIDGE_MIN_DECK_H = 3.0;
/** 端点找不到岸线时的兜底高度（米） */
const BRIDGE_FALLBACK_H = 3.0;

const DIR4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];

/**
 * 从 span 端点朝「岸」的方向找最近的陆地格，返回其下标（找不到返回 -1）。
 *
 * 半空间约束对**所有**格生效（旧实现只约束水面格）：只要允许从陆地格绕过去，
 * BFS 就会回到端点身后，把近岸当成对岸。朝天门大桥因此曾把南岸锚点找成北岸
 * (68,69)，桥面停在江心、车开到一半就没路。现在锚点必然落在端点外侧的岸边。
 */
function findShoreAnchor(cells, x0, y0, dx, dy) {
  const W = MAP_W, H = MAP_H;
  const start = y0 * W + x0;
  if (cells[start] === CELL_LAND) return start;
  const seen = new Uint8Array(W * H);
  const queue = [start];
  seen[start] = 1;
  for (let qi = 0; qi < queue.length; qi++) {
    const c = queue[qi];
    if (cells[c] === CELL_LAND) return c;
    const x = c % W, y = (c / W) | 0;
    for (const [ox, oy] of DIR4) {
      const nx = x + ox, ny = y + oy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if ((nx - x0) * dx + (ny - y0) * dy < 0) continue;
      const n = ny * W + nx;
      if (seen[n]) continue;
      seen[n] = 1;
      queue.push(n);
    }
  }
  return -1;
}

/**
 * 桥面纵坡松弛：陆地格是硬约束（不动），桥格之间互相拉平，
 * 反复迭代直到与相邻陆地、以及相邻桥格的落差都不超过 12%（3.6 m）。
 */
function relaxBridgeHeights(cells, height, bridgeCells) {
  for (let pass = 0; pass < 200; pass++) {
    let worst = 0;
    for (const j of bridgeCells) {
      const x = j % MAP_W, y = (j / MAP_W) | 0;
      let h = height[j];
      for (const [dx, dy] of DIR4) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
        const k = ny * MAP_W + nx;
        if (cells[k] !== CELL_LAND) continue;
        const excess = Math.abs(h - height[k]) - (BRIDGE_MAX_STEP - 1e-3);
        if (excess > 0) h += Math.sign(height[k] - h) * excess;
      }
      height[j] = h;
      for (const [dx, dy] of DIR4) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
        const k = ny * MAP_W + nx;
        if (cells[k] !== CELL_BRIDGE) continue;
        const d = Math.abs(height[j] - height[k]);
        if (d > worst) worst = d;
      }
    }
    // 桥格之间：每轮把超限对的中点拉近一半
    for (const j of bridgeCells) {
      const x = j % MAP_W, y = (j / MAP_W) | 0;
      for (const [dx, dy] of [[1, 0], [0, 1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx >= MAP_W || ny >= MAP_H) continue;
        const k = ny * MAP_W + nx;
        if (cells[k] !== CELL_BRIDGE) continue;
        const d = height[j] - height[k];
        if (Math.abs(d) > BRIDGE_MAX_STEP - 1e-3) {
          const target = (height[j] + height[k]) * 0.5;
          height[j] += (target - height[j]) * 0.5;
          height[k] += (target - height[k]) * 0.5;
        }
      }
    }
    if (worst <= BRIDGE_MAX_STEP - 1e-3) break;
  }
  for (const j of bridgeCells) height[j] = Math.max(BRIDGE_MIN_DECK_H, height[j]);
}
/**
 * 跨江桥：栅格化 + 连续坡道高度。
 *
 * 流程：
 *   1. 每个 span 先向两端外推找到岸边锚点，中心线 = 锚点A + span 折线 + 锚点B。
 *      span 折线本身常停在江心（它是照着河道画的），必须补上引桥段，
 *      否则桥面会断在水里 —— 车开到一半没路。
 *   2. 只把江面格改成桥格（陆地格一律不动），桥面 3 格宽。
 *   3. 按弧长在两端岸线高度之间插值 + 小拱，再用 12% 纵坡约束松弛，
 *      桥面保证 ≥ 3 m（不沉江）。
 */
function stampSpans(cells, height, bridges) {
  bridges.fill(0);

  // ---- 1. 中心线：锚点 + 折线 + 锚点 ----
  const lines = [];
  for (const s of SPANS) {
    const head = s.pts[0], tail = s.pts[s.pts.length - 1];
    const ph = s.pts[1], pt = s.pts[s.pts.length - 2];
    const aIdx = findShoreAnchor(cells, head[0], head[1], Math.sign(head[0] - ph[0]), Math.sign(head[1] - ph[1]));
    const bIdx = findShoreAnchor(cells, tail[0], tail[1], Math.sign(tail[0] - pt[0]), Math.sign(tail[1] - pt[1]));
    const nodes = [];
    const push = (x, y) => {
      const last = nodes[nodes.length - 1];
      if (!last || last[0] !== x || last[1] !== y) nodes.push([x, y]);
    };
    if (aIdx >= 0) push(aIdx % MAP_W, (aIdx / MAP_W) | 0);
    for (const p of s.pts) push(p[0], p[1]);
    if (bIdx >= 0) push(bIdx % MAP_W, (bIdx / MAP_W) | 0);
    lines.push({ nodes, aIdx, bIdx });
  }

  // ---- 2. 江面上栅格化桥面（3 格宽） ----
  for (const { nodes } of lines) {
    for (let i = 1; i < nodes.length; i++) {
      const [x0, y0] = nodes[i - 1], [x1, y1] = nodes[i];
      const steps = Math.max(1, Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 5);
      for (let st = 0; st <= steps; st++) {
        const t = st / steps;
        const x = Math.round(x0 + (x1 - x0) * t);
        const y = Math.round(y0 + (y1 - y0) * t);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
            const j = ny * MAP_W + nx;
            if (cells[j] === CELL_WATER) cells[j] = CELL_BRIDGE;
          }
        }
      }
    }
  }

  const bridgeCellsAll = [];
  for (let i = 0; i < cells.length; i++) if (cells[i] === CELL_BRIDGE) bridgeCellsAll.push(i);

  /** 桥面高度累加器：同一格被多个 span 覆盖时取加权平均 */
  const sum = new Float64Array(cells.length);
  const wsum = new Float64Array(cells.length);

  for (const { nodes, aIdx, bIdx } of lines) {
    const hA = aIdx >= 0 ? height[aIdx] : BRIDGE_FALLBACK_H;
    const hB = bIdx >= 0 ? height[bIdx] : BRIDGE_FALLBACK_H;

    // 弧长
    const cum = [0];
    for (let i = 1; i < nodes.length; i++) {
      cum.push(cum[i - 1] + Math.hypot(nodes[i][0] - nodes[i - 1][0], nodes[i][1] - nodes[i - 1][1]));
    }
    const L = cum[cum.length - 1] || 1;
    // 拱高：0.04 * 长度，上限 6 m
    const crown = Math.min(6, Math.max(0, 0.04 * (L * CELL)));

    // 沿折线密集取样。高度写在中心线格的 Chebyshev 邻域上：
    // 3 格宽的桥面同一站用同一个 deck，避免两侧各算各的。
    for (let i = 1; i < nodes.length; i++) {
      const [ax, ay] = nodes[i - 1], [bx, by] = nodes[i];
      const segLen = cum[i] - cum[i - 1];
      const steps = Math.max(1, Math.round(segLen * 4));
      for (let st = 0; st <= steps; st++) {
        const f = st / steps;
        const t = (cum[i - 1] + segLen * f) / L;
        const x = Math.round(ax + (bx - ax) * f);
        const y = Math.round(ay + (by - ay) * f);
        const deck = hA + (hB - hA) * t + crown * Math.sin(Math.PI * t);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
            const k = ny * MAP_W + nx;
            if (cells[k] !== CELL_BRIDGE) continue;
            sum[k] += deck;
            wsum[k] += 1;
          }
        }
      }
    }
  }

  for (const j of bridgeCellsAll) {
    if (wsum[j] > 0) height[j] = Math.max(BRIDGE_MIN_DECK_H, sum[j] / wsum[j]);
    else height[j] = Math.max(BRIDGE_MIN_DECK_H, height[j] || BRIDGE_FALLBACK_H);
  }

  // ---- 3. 12% 纵坡松弛 + 标记 ----
  relaxBridgeHeights(cells, height, bridgeCellsAll);
  for (const j of bridgeCellsAll) bridges[j] = 1;
}


/**
 * 区域索引表。
 * 区域矩形互相嵌套（解放碑 ⊂ 渝中母城、南山顶 ⊂ 南岸、观音桥 ⊂ 江北），
 * 所以必须按面积从小到大遍历：小区域先占位，大区域只填补剩余，
 * 否则 3 个中心区会被父区域完全遮蔽（17 个区只剩 14 个存在）。
 */
const DISTRICT_ORDER = DISTRICTS.map((d, i) => ({
  i,
  area: (d.rect[2] - d.rect[0] + 1) * (d.rect[3] - d.rect[1] + 1),
})).sort((a, b) => a.area - b.area);

function buildDistrictIndex() {
  const idx = new Int8Array(MAP_W * MAP_H).fill(-1);
  for (const { i: d } of DISTRICT_ORDER) {
    const [x0, y0, x1, y1] = DISTRICTS[d].rect;
    for (let y = Math.max(0, y0); y <= Math.min(MAP_H - 1, y1); y++) {
      const row = y * MAP_W;
      for (let x = Math.max(0, x0); x <= Math.min(MAP_W - 1, x1); x++) {
        if (idx[row + x] === -1) idx[row + x] = d;
      }
    }
  }
  return idx;
}

const districtIndex = buildDistrictIndex();

/**
 * 路网连通性修复。
 *
 * 1) 4 邻域 flood fill 求出所有道路连通块；小于 12 格的碎片直接抹掉
 *    （它们只是区域边界上的孤立网格线，留着会让人在荒山上看到断头路），
 *    但含桥面的碎片必须保留 —— 那是真正跨江的桥。
 * 2) 剩下的每个非最大连通块，用**只走陆地**的 Dijkstra 接到主干：
 *    - 不许穿水（旧实现沿 L 形折线把水格改造成桥，凭空造出 18 格假桥，
 *      其中 4 格还贴着地图边界，与 SPANS 里的真桥毫无关系）；
 *    - 不许过地标保留格；
 *    - 每一步都要满足可攀爬高差（MAX_CLIMB），接出来的路才开得动。
 *    找不到可行路径的碎片直接丢弃，绝不为了「连通块 = 1」硬造桥。
 */
function connectRoads(road, cells, height) {
  const N = MAP_W * MAP_H;
  const maxStep = MAX_CLIMB + 1e-6;
  const climbOk = (a, b) => Math.abs(height[a] - height[b]) <= maxStep;

  const neighbours = (i, out) => {
    out.length = 0;
    const x = i % MAP_W, y = (i / MAP_W) | 0;
    if (x + 1 < MAP_W) out.push(y * MAP_W + x + 1);
    if (x > 0) out.push(y * MAP_W + x - 1);
    if (y + 1 < MAP_H) out.push((y + 1) * MAP_W + x);
    if (y > 0) out.push((y - 1) * MAP_W + x);
    return out;
  };
  const nb = [];

  const collect = () => {
    const lab = new Int32Array(N).fill(-1);
    const out = [];
    const stack = [];
    for (let i = 0; i < N; i++) {
      if (!road[i] || lab[i] >= 0) continue;
      const id = out.length;
      const cellsOf = [];
      stack.length = 0;
      stack.push(i);
      lab[i] = id;
      while (stack.length) {
        const c = stack.pop();
        cellsOf.push(c);
        neighbours(c, nb);
        for (const j of nb) if (road[j] && lab[j] < 0) { lab[j] = id; stack.push(j); }
      }
      out.push(cellsOf);
    }
    return out;
  };

  /** 0/1 权 Dijkstra：已有道路格 cost 0，新铺一格 cost 1；返回路径（含两端）或 null */
  const findPath = (from, target) => {
    const dist = new Float64Array(N).fill(Infinity);
    const prev = new Int32Array(N).fill(-1);
    const heap = [];
    const less = (a, b) => heap[a][0] < heap[b][0] || (heap[a][0] === heap[b][0] && heap[a][1] < heap[b][1]);
    const push = (c, i) => {
      heap.push([c, i]);
      let k = heap.length - 1;
      while (k > 0) {
        const p = (k - 1) >> 1;
        if (!less(k, p)) break;
        const t = heap[p]; heap[p] = heap[k]; heap[k] = t;
        k = p;
      }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let k = 0;
        for (;;) {
          const l = 2 * k + 1, r = l + 1;
          let m = k;
          if (l < heap.length && less(l, m)) m = l;
          if (r < heap.length && less(r, m)) m = r;
          if (m === k) break;
          const t = heap[m]; heap[m] = heap[k]; heap[k] = t;
          k = m;
        }
      }
      return top;
    };
    for (const i of from) { dist[i] = 0; push(0, i); }
    let goal = -1;
    while (heap.length) {
      const [cost, i] = pop();
      if (cost > dist[i]) continue;
      if (target.has(i)) { goal = i; break; }
      neighbours(i, nb);
      for (const j of nb) {
        if (cells[j] === CELL_WATER) continue;     // 不穿水
        if (LANDMARK_CELLS.has(j)) continue;        // 不占地标
        if (!climbOk(i, j)) continue;              // 坡度必须能爬
        const nc = cost + (road[j] ? 0 : 1);
        if (nc < dist[j]) { dist[j] = nc; prev[j] = i; push(nc, j); }
      }
    }
    if (goal < 0) return null;
    const path = [];
    for (let c = goal; c !== -1; c = prev[c]) {
      path.push(c);
      if (dist[c] === 0) break;
    }
    return path.reverse();
  };

  const countComponents = () => {
    const seen = new Uint8Array(N);
    let n = 0;
    const stack = [];
    for (let i = 0; i < N; i++) {
      if (!road[i] || seen[i]) continue;
      n++;
      stack.length = 0;
      stack.push(i);
      seen[i] = 1;
      while (stack.length) {
        const c = stack.pop();
        neighbours(c, nb);
        for (const j of nb) if (road[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    return n;
  };

  let dropped = 0;
  let connectors = 0;
  let unconnected = 0;

  // ---- 1. 丢碎片（含桥面的必须留下，那是真正跨江的桥） ----
  const comps = collect();
  if (comps.length > 1) {
    let mainK = 0;
    for (let k = 1; k < comps.length; k++) if (comps[k].length > comps[mainK].length) mainK = k;
    for (let k = 0; k < comps.length; k++) {
      if (k === mainK) continue;
      if (comps[k].some((c) => cells[c] === CELL_BRIDGE)) continue;
      if (comps[k].length < 12) {
        for (const c of comps[k]) road[c] = 0;
        dropped++;
        comps[k] = null;
      }
    }

    // ---- 2. 只走陆地接通剩下的块 ----
    const main = new Set(comps[mainK]);
    const pending = comps.filter((c) => c && c !== comps[mainK]);
    pending.sort((a, b) => b.length - a.length);
    for (const comp of pending) {
      const path = findPath(comp, main);
      if (!path) {
        // 只能靠水接上：含桥的块保留（它在等真实桥），其余丢弃
        if (!comp.some((c) => cells[c] === CELL_BRIDGE)) {
          for (const c of comp) road[c] = 0;
          dropped++;
        } else {
          unconnected++;
        }
        continue;
      }
      let fresh = 0;
      for (const i of path) {
        if (!road[i]) { road[i] = 1; fresh++; }
        main.add(i);
      }
      for (const i of comp) main.add(i);
      if (fresh) connectors++;
    }
  }

  return { components: countComponents(), connectors, dropped, unconnected };
}

/**
 * 整理地形：相邻陆地格的高差只允许两种形态 ——
 *   ≤ MAX_CLIMB（能爬上去的坡）或 > WALL_STEP（city.js 会立挡土墙的坎）。
 * 旧地形在 (4.5, 6] 这段有 621 处：既爬不上去、又不会立墙，等于隐形墙。
 * 只下压较高的一侧（不抬山、不改水面），所以山头轮廓保持原样。
 */
function enforceClimbOrWall(cells, height) {
  for (let pass = 0; pass < 200; pass++) {
    let changed = 0;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] !== CELL_LAND) continue;
      const x = i % MAP_W, y = (i / MAP_W) | 0;
      for (const [dx, dy] of DIR4) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
        const j = ny * MAP_W + nx;
        if (j <= i || cells[j] !== CELL_LAND) continue;
        const d = height[j] - height[i];
        const ad = Math.abs(d);
        if (ad <= MAX_CLIMB + 1e-9 || ad > WALL_STEP) continue;
        const hi = d > 0 ? j : i, lo = d > 0 ? i : j;
        const target = height[lo] + MAX_CLIMB;
        if (target < height[hi] - 1e-9) { height[hi] = target; changed++; }
      }
    }
    if (!changed) break;
  }
}

/**
 * 生成完整地图数据
 * @returns {{cells, dist, road, green, height, roadStats, bridges}}
 */
export function buildMap() {
  const cells = rasterizeWater();
  erode(cells, 1);

  const height = buildHeight(cells);
  enforceClimbOrWall(cells, height);

  // 桥面在整理后的地形上落位：引桥高度直接读锚点陆地的高度
  const bridges = new Int32Array(MAP_W * MAP_H);
  stampSpans(cells, height, bridges);
  BRIDGE_CELLS = bridges;

  // 绿地
  const green = new Uint8Array(MAP_W * MAP_H);
  for (const [x0, y0, x1, y1] of GREEN_RECTS) {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (x < 0 || y < 0 || x >= MAP_W || y >= MAP_H) continue;
        const i = y * MAP_W + x;
        if (cells[i] === CELL_LAND) green[i] = 1;
      }
    }
  }

  // 路网：按区域疏密铺设
  const road = new Uint8Array(MAP_W * MAP_H);
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const i = y * MAP_W + x;
      if (cells[i] !== CELL_LAND) continue;
      const d = districtIndex[i];
      const rx = d >= 0 ? DISTRICTS[d].rx : 6;
      const ry = d >= 0 ? DISTRICTS[d].ry : 6;
      if (x % rx === 0 || y % ry === 0) road[i] = 1;
    }
  }
  for (let i = 0; i < cells.length; i++) if (cells[i] === CELL_BRIDGE) road[i] = 1;

  // 地标所在格不铺道路：防止地标建筑直接坐在路口或车道正中间挡住车辆
  for (const lm of LANDMARKS) {
    const i = lm.cy * MAP_W + lm.cx;
    if (cells[i] === CELL_LAND) road[i] = 0;
  }

  const roadStats = connectRoads(road, cells, height);
  return { cells, dist: districtIndex, road, green, height, roadStats, bridges };
}

/** 取某格所属区域 */
export function districtOf(dist, cx, cy) {
  if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return null;
  const d = dist[cy * MAP_W + cx];
  return d >= 0 ? DISTRICTS[d] : null;
}

/** 格坐标 → 世界坐标（格中心，Y 为地面高度） */
export const cellToWorld = (cx, cy) => ({
  x: (cx + 0.5) * CELL - (MAP_W * CELL) / 2,
  z: (cy + 0.5) * CELL - (MAP_H * CELL) / 2,
});

/** 世界坐标 → 格坐标 */
export const worldToCell = (x, z) => ({
  cx: Math.floor(x / CELL + MAP_W / 2),
  cy: Math.floor(z / CELL + MAP_H / 2),
});
