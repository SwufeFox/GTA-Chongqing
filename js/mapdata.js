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
    id: 'little_havana', name: '小哈瓦那', en: 'LITTLE HAVANA',
    rect: [26, 42, 40, 56],
    fill: '#33302a', wall: ['#f2c98e', '#e0b478', '#cb9d63'], roof: '#b4603f',
    neon: '#ffd23d', accent: '#ff8a3d', rx: 4, ry: 4,
    hMin: 5, hMax: 19, density: 0.76, palms: 0.3, oldtown: true,
  },
  {
    id: 'little_haiti', name: '小海地', en: 'LITTLE HAITI',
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

/** 绿地 / 广场（不建楼） */
export const GREEN_RECTS = [
  [59, 49, 62, 52],   // 解放碑中心广场
  [69, 48, 72, 51],   // 朝天门码头空地
  [26, 40, 29, 43],   // 磁器口后街
  [75, 30, 78, 33],   // 观音桥商圈绿地
  [66, 70, 70, 74],   // 南山茶园
  [45, 50, 47, 52],   // 李子坝公园
];

/** 地标（格坐标）—— 引擎为其保留地块并放置专属建筑 */
export const LANDMARKS = [
  { id: 'wugong', name: '雾场九号井', kind: 'wugong', cx: 86, cy: 84, district: 'nanan' },
  { id: 'ropeway', name: '江北索道站', kind: 'ropeway', cx: 84, cy: 38, district: 'jiangbei' },
  { id: 'radio', name: '雾都电台', kind: 'radio', cx: 26, cy: 60, district: 'shapingba' },
  { id: 'transmitter', name: '老君洞塔', kind: 'transmitter', cx: 96, cy: 78, district: 'nanan' },
  { id: 'hq', name: '雾霭集团总部', kind: 'hq', cx: 64, cy: 52, district: 'yuzhong' },
  { id: 'studio', name: '雾场调度中心', kind: 'studio', cx: 94, cy: 74, district: 'nanan' },
  { id: 'police', name: '雾都公安分局', kind: 'police', cx: 66, cy: 62, district: 'chaotianmen' },
  { id: 'hospital', name: '江城医院', kind: 'hospital', cx: 60, cy: 58, district: 'yuzhong' },
  { id: 'market', name: '十八梯夜市', kind: 'market', cx: 58, cy: 60, district: 'yuzhong' },
  { id: 'safehouse', name: '码头吊脚楼', kind: 'safehouse', cx: 57, cy: 62, district: 'hongyadong' },
  { id: 'club', name: '雾港俱乐部', kind: 'club', cx: 62, cy: 48, district: 'yuzhong' },
  { id: 'hangar', name: '两江机库', kind: 'hangar', cx: 108, cy: 58, district: 'yubei' },
  { id: 'apartment', name: '临江高层', kind: 'apartment', cx: 60, cy: 48, district: 'yuzhong' },
  { id: 'gates', name: '九号闸口', kind: 'gates', cx: 80, cy: 84, district: 'nanan' },
  { id: 'archive', name: '雾务局档案库', kind: 'archive', cx: 106, cy: 50, district: 'yubei' },
  { id: 'depot', name: '江北机修厂', kind: 'depot', cx: 88, cy: 34, district: 'jiangbei' },
  { id: 'coastguard', name: '航务塔', kind: 'coastguard', cx: 68, cy: 64, district: 'chaotianmen' },
  { id: 'press', name: '梯坎印刷所', kind: 'press', cx: 56, cy: 60, district: 'hongyadong' },
];

/** 玩家初始位置：渝中母城内部（十八梯北侧，街道密集） */
export const START_CELL = { cx: 58, cy: 58 };

export const RADIO_STATIONS = [
  { id: 'FM 98.7', name: '山城调频', sub: 'CHONGQING FM', genre: 'synthwave', locked: false },
  { id: 'FM 101.3', name: '雾里人间', sub: 'MIST RADIO', genre: 'house', locked: false },
  { id: 'CH 16', name: '江上航务', sub: 'RIVER TRAFFIC', genre: 'police', locked: false },
  { id: 'FM 104.5', name: '雾语', sub: 'AMBIENT', genre: 'ambient', locked: false },
  { id: 'FM 89.3', name: '深夜频率', sub: 'DEEP FREQUENCY', genre: 'synthwave', locked: true, unlockChapter: 2 },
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
  // 东水门大桥：渝中南岸 → 长江南岸
  { name: 'dongshuimen', pts: [[60, 62], [58, 66], [56, 70]], bridge: true },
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

function stampSpans(cells, height) {
  for (const s of SPANS) {
    for (let i = 0; i < s.pts.length - 1; i++) {
      const [x0, y0] = s.pts[i], [x1, y1] = s.pts[i + 1];
      const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 5;
      for (let st = 0; st <= steps; st++) {
        const t = st / steps;
        const x = Math.round(x0 + (x1 - x0) * t);
        const y = Math.round(y0 + (y1 - y0) * t);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
            const j = ny * MAP_W + nx;
            if (cells[j] === CELL_WATER) {
              cells[j] = CELL_BRIDGE;
              // 桥面高度取两端较高者 + 桥拱
              const h0 = height[Math.min(height.length - 1, y0 * MAP_W + x0)] || 6;
              const h1 = height[Math.min(height.length - 1, y1 * MAP_W + x1)] || 6;
              height[j] = Math.max(h0, h1) + 6;
            }
          }
        }
      }
    }
  }
}

/** 区域索引表 */
function buildDistrictIndex() {
  const idx = new Int8Array(MAP_W * MAP_H).fill(-1);
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      for (let d = 0; d < DISTRICTS.length; d++) {
        const [x0, y0, x1, y1] = DISTRICTS[d].rect;
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) { idx[y * MAP_W + x] = d; break; }
      }
    }
  }
  return idx;
}

const districtIndex = buildDistrictIndex();

/**
 * 生成完整地图数据
 * @returns {{cells, dist, road, green, height, districtIndex}}
 */
export function buildMap() {
  const cells = rasterizeWater();
  // 除江面外都是陆地
  for (let i = 0; i < cells.length; i++) if (cells[i] !== CELL_WATER) cells[i] = CELL_LAND;

  erode(cells, 1);

  const height = buildHeight(cells);
  stampSpans(cells, height);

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

  return { cells, dist: districtIndex, road, green, height };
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
