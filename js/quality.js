/* ============================================================
   quality.js — 画质档位（唯一真源）
   ============================================================
   档位只描述「渲染开销」这一件事：分辨率、泛光、阴影、细节。
   谁需要画质就往这里读，别再在 main.js / city.js 各写一份。
   ============================================================ */

import { BLOOM, EXPOSURE } from './art/palette.js';

/**
 * 三档预设。
 *  - pixelRatio：渲染分辨率倍率（上限，实际还要乘设备比）
 *  - bloom：泛光强度 / 半径 / 阈值
 *  - shadow：阴影贴图边长（0 = 关闭阴影）
 *  - detail：城市细节层（道具、远景小件）
 *  - fx：接地阴影 / 水洼 / SSAO / 色散 / 阴影盒半宽
 */
export const QUALITY_PRESETS = {
  low: {
    pixelRatio: 1.0,
    scale: { min: 0.60, max: 1.0 },
    bloom: { strength: 0, radius: BLOOM.radius, threshold: 1.15 },
    shadow: 0,
    detail: false,
    // 胶片调色（对比 + 暗角）会再压一档亮度：曝光补偿到 1.15，
    // 保证正午是全天最亮、可读的画面（ACES 的 toe 本身也吃中间调）
    exposure: EXPOSURE * 1.15,
    /* 新增特效开关（渲染侧唯一真源，lookcheck 断言这张表）：
       contact 接地阴影对象、puddles 湿路水洼、ssao 屏幕空间 AO、
       aberration 色散、shadowHalf 太阳阴影半宽（米） */
    fx: { contact: 'vehicles', puddles: false, ssao: false, aberration: false, shadowHalf: 60 },
  },
  medium: {
    pixelRatio: 1.0,
    scale: { min: 0.70, max: 1.0 },
    bloom: { strength: 0.18, radius: BLOOM.radius, threshold: 1.05 },
    shadow: 1024,
    detail: true,
    exposure: EXPOSURE * 1.15,
    fx: { contact: 'all', puddles: true, ssao: false, aberration: false, shadowHalf: 60 },
  },
  high: {
    pixelRatio: 1.25,
    scale: { min: 0.75, max: 1.0 },
    bloom: { strength: 0.22, radius: BLOOM.radius, threshold: 1.05 },
    shadow: 3072,
    detail: true,
    exposure: EXPOSURE * 1.15,
    fx: { contact: 'all', puddles: true, ssao: false, aberration: true, shadowHalf: 55 },
  },
};

/** 读一档的特效开关；非法档位回落到 low（渲染侧不要各自 if） */
export function fxPreset(level) {
  const p = QUALITY_PRESETS[level] || QUALITY_PRESETS.low;
  return p.fx || QUALITY_PRESETS.low.fx;
}

export const QUALITY_KEY = 'gta-cq.quality';
export const AUTO_QUALITY_KEY = 'gta-cq.auto-quality';
const ORDER = ['low', 'medium', 'high'];

/**
 * 按 GPU 名称猜一个起始档位：集显 / 移动端 GPU 走低档，其余直接高档。
 * 认不出来就当高档（宁可让 auto-degrade 自己降下来）。
 */
export function detectDefaultTier() {
  let name = '';
  try {
    if (typeof navigator !== 'undefined') name = `${navigator.userAgent || ''}`;
    // 有 WebGL 上下文时取真实 GPU 名称（比 UA 可靠得多）
    if (typeof document !== 'undefined' && document.createElement) {
      const c = document.createElement('canvas');
      const gl = c.getContext?.('webgl');
      if (gl) {
        const dbg = gl.getExtension?.('WEBGL_debug_renderer_info');
        if (dbg) name += ` ${gl.getParameter?.(dbg.UNMASKED_RENDERER_WEBGL) || ''}`;
        // 探测用的上下文要立刻归还：浏览器对同时存活的 WebGL 上下文有数量上限（约 16），
        // 让它挂着不给，重建世界时可能拿不到游戏自己的上下文。
        const lose = gl.getExtension?.('WEBGL_lose_context');
        if (lose) lose.loseContext();
      }
    }
  } catch { /* 拿不到 GPU 信息：按低端处理更安全 */ }
  return /Intel|UHD|Iris|Mali|Adreno/i.test(name) ? 'low' : 'high';
}

/** 读上次存下的档位；没有就按硬件猜 */
export function loadTier() {
  try {
    const v = localStorage.getItem(QUALITY_KEY);
    if (v === 'low' || v === 'medium' || v === 'high') return v;
  } catch { /* 无存储权限 */ }
  return detectDefaultTier();
}

/** 存档位（存档失败不影响本局） */
export function saveTier(tier) {
  if (!Object.hasOwn(QUALITY_PRESETS, tier)) return false;
  try { localStorage.setItem(QUALITY_KEY, tier); return true; } catch { return false; }
}

/** 档位上下调节：clamp 在低/高之间 */
export function stepTier(tier, dir) {
  const i = ORDER.indexOf(tier);
  if (i < 0) return null;
  const next = ORDER[clampInt(i + dir, 0, ORDER.length - 1)];
  return next === tier ? null : next;
}

export function createTierRecovery() {
  const failed = new Map();
  let trial = null;

  return {
    tryUpgrade(tier, frameMs, { x, z }) {
      const last = failed.get(tier);
      // FPS can reach the refresh-rate ceiling either side of a district boundary.
      if (last && frameMs > last.frameMs * 0.95 && (x - last.x) ** 2 + (z - last.z) ** 2 < 900 ** 2) {
        return false;
      }
      trial = { tier, frameMs };
      return true;
    },
    downgraded(tier, { x, z }) {
      if (trial?.tier === tier) failed.set(tier, { frameMs: trial.frameMs, x, z });
      trial = null;
    },
    settled(tier) {
      if (trial?.tier !== tier) return;
      failed.delete(tier);
      trial = null;
    },
    reset() {
      failed.clear();
      trial = null;
    },
  };
}

function clampInt(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}
