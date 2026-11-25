/* ============================================================
   core.js — 数学、随机、输入、碰撞、缓动
   潮位 TIDE LINE
   ============================================================ */

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const TAU = Math.PI * 2;

/** 角度归一到 (-PI, PI] */
export function normAngle(a) {
  if (!Number.isFinite(a)) return 0;   // NaN 一旦流进角度会污染整条相机/朝向链
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

/** 两个角之间的最短差值 */
export const angleDiff = (a, b) => normAngle(a - b);

/** 指数插值，帧率无关 */
export function damp(cur, target, lambda, dt) {
  return lerp(cur, target, 1 - Math.exp(-lambda * dt));
}

export function dampAngle(cur, target, lambda, dt) {
  return cur + angleDiff(target, cur) * (1 - Math.exp(-lambda * dt));
}

export const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
export const dist2 = (ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  return dx * dx + dy * dy;
};

/** mulberry32：确定性 PRNG，城市与任务用固定种子保证可复现 */
export function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const randRange = (rng, a, b) => a + rng() * (b - a);
export const randInt = (rng, a, b) => Math.floor(a + rng() * (b - a + 1));
export const pick = (rng, arr) => (arr && arr.length ? arr[Math.floor(rng() * arr.length) % arr.length] : undefined);

/** 洗牌（原地） */
export function shuffle(rng, arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
export const easeInOutQuad = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

/* ------------------------------------------------------------
   输入
   ------------------------------------------------------------ */
export const Input = {
  keys: new Set(),
  pressed: new Set(),   // 本帧新按下
  mouse: { x: 0, y: 0, dx: 0, dy: 0, down: false, rightDown: false, clicked: false },
  wheel: 0,
  _canvas: null,
  _lastCX: null,        // 上一次 mousemove 的 clientX / clientY（无 movementX 时的兜底）
  _lastCY: null,

  attach(canvas) {
    this._canvas = canvas;
    addEventListener('keydown', (e) => {
      const c = e.code;
      if (!this.keys.has(c)) this.pressed.add(c);
      this.keys.add(c);
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(c)) e.preventDefault();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => {
      this.keys.clear();
      this.pressed.clear();
      this.wheel = 0;
      this.mouse.down = false;
      this.mouse.rightDown = false;
      this.mouse.clicked = false;
      this.mouse.dx = 0;
      this.mouse.dy = 0;
      this._lastCX = null;
      this._lastCY = null;
    });

    canvas.addEventListener('mousemove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.mouse.x = (e.clientX - r.left) * (canvas.width / r.width);
      this.mouse.y = (e.clientY - r.top) * (canvas.height / r.height);
      // 视角增量：平时逐帧累加，由 endFrame() 清零。
      // Pointer Lock 下用 movementX/Y（Chromium 在未锁定时也提供），
      // 否则退回到与上一次事件位置之差；第一帧没有参照，记 0。
      const mx = Number.isFinite(e.movementX) ? e.movementX
        : (this._lastCX === null ? 0 : e.clientX - this._lastCX);
      const my = Number.isFinite(e.movementY) ? e.movementY
        : (this._lastCY === null ? 0 : e.clientY - this._lastCY);
      this._lastCX = e.clientX;
      this._lastCY = e.clientY;
      this.mouse.dx += mx;
      this.mouse.dy += my;
    });
    canvas.addEventListener('mousedown', (e) => {
      if (e.button === 0) { this.mouse.down = true; this.mouse.clicked = true; }
      if (e.button === 2) { this.mouse.rightDown = true; }
    });
    addEventListener('mouseup', (e) => {
      if (e.button === 0) this.mouse.down = false;
      if (e.button === 2) this.mouse.rightDown = false;
    });
    canvas.addEventListener('wheel', (e) => {
      if (e.deltaY !== 0) {
        this.wheel += Math.sign(e.deltaY);
        e.preventDefault();
      }
    }, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  },

  down(...codes) { return codes.some((c) => this.keys.has(c)); },
  hit(...codes) { return codes.some((c) => this.pressed.has(c)); },
  /** 归一化的移动轴 */
  axis() {
    let x = 0, y = 0;
    if (this.down('KeyA', 'ArrowLeft')) x -= 1;
    if (this.down('KeyD', 'ArrowRight')) x += 1;
    if (this.down('KeyW', 'ArrowUp')) y -= 1;
    if (this.down('KeyS', 'ArrowDown')) y += 1;
    if (x && y) { const s = Math.SQRT1_2; x *= s; y *= s; }
    return { x, y };
  },
  endFrame() {
    /* pressed / mouse.clicked 由模拟侧的第一步消费（main.js 的 consumeFrameEdges），
       这里只清逐帧的视角增量与滚轮。若在这里也清 pressed/clicked，
       渲染期间到达的点击会被丢掉（半自动武器出现「点了没响」）。 */
    this.mouse.dx = 0;
    this.mouse.dy = 0;
    this.wheel = 0;
  },
};

/* ------------------------------------------------------------
   碰撞
   ------------------------------------------------------------ */

/** 点是否在矩形内 */
export function pointInRect(px, py, r) {
  return px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
}

/**
 * 圆与 AABB 相交检测。
 * 返回 { nx, ny, depth }：法线与穿透深度，未相交返回 null。
 */
export function circleRect(cx, cy, cr, r) {
  const nx = clamp(cx, r.x, r.x + r.w);
  const ny = clamp(cy, r.y, r.y + r.h);
  let dx = cx - nx, dy = cy - ny;
  let d2 = dx * dx + dy * dy;
  if (d2 > cr * cr) return null;
  let d = Math.sqrt(d2);
  if (d < 1e-6) {
    // 圆心在矩形内：沿最近边推出
    const left = cx - r.x, right = r.x + r.w - cx;
    const top = cy - r.y, bottom = r.y + r.h - cy;
    const m = Math.min(left, right, top, bottom);
    if (m === left) return { nx: -1, ny: 0, depth: left + cr };
    if (m === right) return { nx: 1, ny: 0, depth: right + cr };
    if (m === top) return { nx: 0, ny: -1, depth: top + cr };
    return { nx: 0, ny: 1, depth: bottom + cr };
  }
  return { nx: dx / d, ny: dy / d, depth: cr - d };
}

/** 从实体列表中把圆推出所有相交的 AABB（最多迭代 3 次） */
export function resolveCircleRects(pos, radius, rects, out) {
  out.hit = false;
  for (let iter = 0; iter < 3; iter++) {
    let moved = false;
    for (const r of rects) {
      const hit = circleRect(pos.x, pos.y, radius, r);
      if (!hit) continue;
      pos.x += hit.nx * hit.depth;
      pos.y += hit.ny * hit.depth;
      out.hit = true;
      moved = true;
    }
    if (!moved) break;
  }
  return out;
}

/* ------------------------------------------------------------
   颜色
   ------------------------------------------------------------ */
export function rgba(r, g, b, a = 1) { return `rgba(${r|0},${g|0},${b|0},${a})`; }

export function hsl(h, s, l, a = 1) {
  return `hsla(${((h % 360) + 360) % 360},${s}%,${l}%,${a})`;
}

/** 颜色明度调整 */
export function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  r = clamp(Math.round(r + amt), 0, 255);
  g = clamp(Math.round(g + amt), 0, 255);
  b = clamp(Math.round(b + amt), 0, 255);
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

/* ------------------------------------------------------------
   杂项
   ------------------------------------------------------------ */
export function formatMoney(n) {
  // 存档 / 经济链路偶尔会收到 NaN：宁可显示 $0 也不要让 HUD 出现 NaN
  const v = Number.isFinite(n) ? n : 0;
  return '$' + Math.round(v).toLocaleString('en-US');
}

export function formatTime(sec) {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 简易对象池 */
export class Pool {
  constructor(factory, reset, size = 64) {
    this.factory = factory; this.reset = reset;
    this.free = []; this.active = [];
    for (let i = 0; i < size; i++) this.free.push(factory());
  }
  spawn() {
    const o = this.free.pop() || this.factory();
    this.active.push(o);
    return o;
  }
  release(o) {
    const i = this.active.indexOf(o);
    if (i >= 0) this.active.splice(i, 1);
    this.reset(o);
    this.free.push(o);
  }
  releaseAll() {
    while (this.active.length) this.release(this.active[0]);
  }
}
