/* ============================================================
   palette.js — 昼 / 昏 / 夜 三套调色板
   目标：白天可读、夜里钠灯 + 15% 霓虹，写实而非纯风格化。
   渲染模块（city.js / atmosphere.js / main.js）应只读这里，
   不允许各自硬编码十六进制颜色。
   ============================================================ */

/** 白天：清透蓝灰，太阳暖白 */
export const DAY = {
  skyTop: '#3a6fb0',
  skyMid: '#8fc0e8',
  skyHor: '#dceaf5',
  fog: '#b2c5da',
  /* 白天雾：0.001125 → 0.00062。
     原来按 3.6×2.7 km 的合成地图调的；换成 22×27 km 的真实重庆后，
     600 m 外的楼群在 0.001125 下会糊成一片白（山脊完全看不见）。
     同一密度在更大的尺度上等于「两倍厚」，这里按尺度反推压回。 */
  fogD: 0.00062,
  hemiSky: '#a8cbe8',
  hemiGnd: '#58524a',
  sun: '#fff2da',
};

/** 黄昏：江面橙金，天顶深蓝 */
export const DUSK = {
  skyTop: '#2c3f6b',
  skyMid: '#8a6a7e',
  skyHor: '#e79a63',
  fog: '#8e8b96',
  // 与 DAY 同一基准（0.0009）：实际厚度由 atmosphere 的时刻曲线给出，
  // 这里单独写大会在换成「基准随时刻走」之后把黄昏雾凭空加厚一档。
  fogD: 0.0009,
  hemiSky: '#9a8296',
  hemiGnd: '#4a4238',
  sun: '#ffb98a',
};

/** 夜：霓虹夜幕，钠灯暖黄，雾气偏冷 */
export const NIGHT = {
  skyTop: '#0c1220',
  skyMid: '#182132',
  skyHor: '#2b3546',
  fog: '#1d2532',
  // 同上：夜里的厚度来自时刻曲线（0.85 档，约为正午 1.6 倍），
  // 基准与 DAY 一致 = 夜景的雾与改动前逐像素相同（不再被冻结的旧基准覆盖）。
  fogD: 0.0009,
  // 地面/路面自发光已归零，夜里的可读性完全靠半球光 + 微弱月光：
  // 这两个色值配合 DAY_KEYS 里 NIGHT 行的 amb≈7.6 才够亮又不发灰。
  // 注意 amb 远高于白天（≈1.05）不是笔误：ACES 色调映射的 toe 会把低照度
  // 压暗约 4 倍，而这里的 hemiSky/hemiGnd 本身比 DAY 暗约 8 倍，两者相抵
  // 才落到「看得清但仍是夜」。把 NIGHT.amb 调回 1.x 会让街道重新变成黑的。
  hemiSky: '#3d4a5e',
  hemiGnd: '#23262c',
  sun: '#7f93b8',
};

/** 夜景中霓虹招牌占比（其余为钠灯/白炽） */
export const NEON_SHARE = 0.15;

/** 夜间亮起的窗户比例 */
export const WINDOW_NIGHT = 0.40;

/** 泛光后处理参数 */
export const BLOOM = { strength: 0.18, radius: 0.40, threshold: 1.15 };

/** 色调映射曝光 */
export const EXPOSURE = 1.0;

/** 路灯色温：钠灯为主，LED 为辅 */
export const LAMP = { sodium: '#ffb257', led: '#dfe9ff', mix: 0.75 };
