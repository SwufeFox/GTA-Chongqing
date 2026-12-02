/* ============================================================
   render/lightpools.js — 路灯地面光池（夜间，纯贴片假光）
   ------------------------------------------------------------
   重庆的夜街靠路灯撑起来，但城市里没有真实点光源（一盏都不想加）。
   这里在每盏路灯灯头下方的地面上贴一张软加色光斑：
     · 一个 InstancedMesh = 1 次 draw call（光池 + 雨后反光条共用）
     · 程序化径向渐变贴图，颜色用 instanceColor（钠灯 75% + LED 25%）
     · 亮度跟 city 的 state.lampK（黄昏亮、停电暗、白天灭）与 90 m 距离
   湿路面时亮度略升，并在同一批次里加一条沿视线方向的窄反光条
   （竖直的 quad 从驾驶视角看是侧边一条线，所以做成贴在路面上的斜向光带）。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { surfaceHeightAt } from '../state.js';
import { LAMP } from '../art/palette.js';

/** 光池作用半径（米）：再远的灯在地面上也看不出什么 */
export const POOL_RANGE = 90;
/** 光池实例上限（一屏内 90 m 的路灯不会超过这个数） */
export const POOL_CAP = 64;
/** 雨后反光条实例上限（与光池同一个 InstancedMesh） */
export const STREAK_CAP = 24;

const TOTAL = POOL_CAP + STREAK_CAP;

const _led = new THREE.Color(LAMP.led);
const _mix = new THREE.Color(LAMP.sodium).lerp(_led, 1 - LAMP.mix);
const _spot = new THREE.Color();

/**
 * 额外灯位（夜市摊位灯泡 / 门口暖灯）。props.js 建完街面后注册，
 * createLightPools 取走并清空，避免重建世界时重复叠加。
 * 元素：{ x, z, alongX, color?: 0xRRGGBB, size?: number }
 */
const pendingSpots = [];

/** 注册一批额外暖灯位（只影响地面光斑，不产生真实光源）。 */
export function registerLampSpots(list) {
  if (!Array.isArray(list)) return 0;
  for (const L of list) {
    if (L && Number.isFinite(L.x) && Number.isFinite(L.z)) pendingSpots.push(L);
  }
  return pendingSpots.length;
}

/** 取走待建灯位（createLightPools 内部用；取走后清空）。 */
function takePendingSpots() {
  if (!pendingSpots.length) return [];
  const out = pendingSpots.slice();
  pendingSpots.length = 0;
  return out;
}

/** 路灯色：钠灯 LAMP.mix + LED 其余（与 city.js 的 lampTint 同一公式） */
export function poolColor(out) {
  const c = out || new THREE.Color();
  return c.copy(_mix);
}

/* ---------------- 贴图：径向柔光 ---------------- */

function makePoolTexture() {
  const S = 96;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.28, 'rgba(255,255,255,0.55)');
    g.addColorStop(0.6, 'rgba(255,255,255,0.16)');
    g.addColorStop(1.0, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  return tex;
}

const VERT = /* glsl */`
  attribute float aAlpha;
  varying vec2 vUv;
  varying float vA;
  varying vec3 vCol;
  void main() {
    vUv = uv;
    vA = aAlpha;
    #ifdef USE_INSTANCING_COLOR
      vCol = instanceColor;
    #else
      vCol = vec3(1.0);
    #endif
    vec4 p = instanceMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * modelViewMatrix * p;
  }
`;

const FRAG = /* glsl */`
  uniform sampler2D uMap;
  varying vec2 vUv;
  varying float vA;
  varying vec3 vCol;
  void main() {
    float m = texture2D(uMap, vUv).a * vA;
    // 加色混合：alpha 通道不参与，直接把颜色叠到路面上
    gl_FragColor = vec4(vCol * m, 1.0);
  }
`;

/**
 * 建夜间地面光池。
 * 灯位可带 { color?: 0xRRGGBB, size?: number }：color 覆盖默认钠灯/LED 混色，
 * size 是圆斑直径（默认沿用沿路拉长的 15/11 m）。
 * @param {THREE.Scene} scene
 * @param {Array|Function} lamps 固定灯位，或按范围填充结果缓冲的分块查询
 */
export function createLightPools(scene, lamps) {
  // 摊位暖灯优先；道路灯位随分块加载与回收。
  const fixed = takePendingSpots().concat(Array.isArray(lamps) ? lamps : []);
  const query = typeof lamps === 'function' ? lamps : null;
  const nearby = [];
  const tex = makePoolTexture();

  const geo = new THREE.PlaneGeometry(1, 1);
  geo.rotateX(-Math.PI / 2);
  const alpha = new Float32Array(TOTAL);
  const alphaAttr = new THREE.InstancedBufferAttribute(alpha, 1);
  alphaAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('aAlpha', alphaAttr);

  const mat = new THREE.ShaderMaterial({
    name: 'LampPools',
    uniforms: { uMap: { value: tex } },
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    // 双面：重庆是立体城市，光池可能在玩家视线的下方（山道）或上方（高架）
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    // 贴地 5 cm + polygon offset：不与沥青/人行道抢深度
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });

  const mesh = new THREE.InstancedMesh(geo, mat, TOTAL);
  mesh.name = 'LampPools';
  mesh.frustumCulled = false;     // 实例散布在玩家周围，包围球不可信
  mesh.renderOrder = 2;           // 路面之后、霓虹光晕之前
  mesh.count = 0;
  mesh.visible = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  // 先写一次颜色，确保 instanceColor 在第一次编译前就存在（USE_INSTANCING_COLOR）
  const tmpColor = poolColor();
  for (let i = 0; i < TOTAL; i++) mesh.setColorAt(i, tmpColor);
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  scene.add(mesh);

  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');

  let enabled = true;
  const stats = {
    pools: 0, streaks: 0, visible: false, lampK: 0, capacity: POOL_CAP,
    range: POOL_RANGE,
  };

  /** 线性衰减：90 m 处 0，20 m 内接近满强度 */
  function fade(d) {
    if (!(d >= 0) || d >= POOL_RANGE) return 0;
    const k = d / POOL_RANGE;
    const t = 1 - k;
    return t * t * (3 - 2 * t);
  }

  /**
   * 每帧（或 10 Hz）调用：铺玩家 90 m 内的光池。
   * @param {number} px 玩家 x
   * @param {number} pz 玩家 z
   * @param {number} lampK city 的 state.lampK（0..1）
   * @param {number} wet 0..1（湿路反光条 + 亮度提升）
   */
  function update(px, pz, lampK, wet) {
    const k = Number.isFinite(lampK) ? Math.max(0, Math.min(1, lampK)) : 0;
    stats.lampK = k;
    const on = enabled && k > 0.05;
    mesh.visible = on;
    stats.visible = on;
    if (!on || !Number.isFinite(px) || !Number.isFinite(pz)) {
      mesh.count = 0;
      stats.pools = 0;
      stats.streaks = 0;
      return stats;
    }

    const w = Number.isFinite(wet) ? Math.max(0, Math.min(1, wet)) : 0;
    const bright = 0.52 * k * (1 + 0.35 * w);
    query?.(px, pz, POOL_RANGE, nearby);
    const count = fixed.length + nearby.length;

    // ① 光池
    let n = 0;
    for (let i = 0; i < count && n < POOL_CAP; i++) {
      const L = i < fixed.length ? fixed[i] : nearby[i - fixed.length];
      const dx = L.x - px, dz = L.z - pz;
      const d2 = dx * dx + dz * dz;
      if (!(d2 < POOL_RANGE * POOL_RANGE)) continue;
      const f = fade(Math.sqrt(d2));
      if (f <= 0.002) continue;
      const gy = Number.isFinite(L.y) ? L.y : surfaceHeightAt(L.x, L.z);
      if (!Number.isFinite(gy)) continue;
      // 默认沿路方向拉长 1.3×；夜市灯泡指定 size 时按圆斑铺（直径 = size）。
      const size = Number.isFinite(L.size) ? Math.max(2, Math.min(30, L.size)) : 0;
      const sx = size || (L.alongX ? 15 : 11);
      const sz = size || (L.alongX ? 11 : 15);
      pos.set(L.x, gy + 0.1, L.z);
      euler.set(0, 0, 0);
      quat.setFromEuler(euler);
      scl.set(sx, 1, sz);
      mtx.compose(pos, quat, scl);
      mesh.setMatrixAt(n, mtx);
      alpha[n] = bright * f;
      // 有 color 用灯位指定的颜色，否则用钠灯 / LED 混合色。
      // 每帧重写：同一个实例槽可能在不同更新里换给不同灯。
      if (L.color != null) _spot.setHex(L.color); else _spot.copy(_mix);
      mesh.setColorAt(n, _spot);
      n++;
    }

    // ② 湿路反光条：紧跟在光池后面连续打包（第 n..n+s-1 个实例就是反光条）。
    //    旧版把反光条固定写在 POOL_CAP 槽，而 mesh.count 只取到 n+s ——
    //    全城 90 m 内路灯中位数只有 1 盏（最多 7 盏），n 远小于 64，
    //    于是反光条永远不会落进绘制范围，湿路反光条实际上从来没出现过。
    //    旧槽位仍写一份 alpha 镜像（不占绘制实例），供按旧索引读取的调用方。
    let s = 0;
    if (w > 0.05) {
      const base = 0.16 * w * k;
      for (let i = 0; i < count && s < STREAK_CAP; i++) {
        const L = i < fixed.length ? fixed[i] : nearby[i - fixed.length];
        const dx = L.x - px, dz = L.z - pz;
        const d2 = dx * dx + dz * dz;
        if (!(d2 < POOL_RANGE * POOL_RANGE)) continue;
        const f = fade(Math.sqrt(d2));
        if (f <= 0.002) continue;
        const gy = Number.isFinite(L.y) ? L.y : surfaceHeightAt(L.x, L.z);
        if (!Number.isFinite(gy)) continue;
        const yaw = Math.atan2(px - L.x, pz - L.z);
        pos.set(L.x, gy + 0.105, L.z);
        euler.set(0, yaw, 0);
        quat.setFromEuler(euler);
        scl.set(2.4, 1, 13);
        mtx.compose(pos, quat, scl);
        mesh.setMatrixAt(n + s, mtx);
        alpha[n + s] = base * f;
        if (L.color != null) _spot.setHex(L.color); else _spot.copy(_mix);
        mesh.setColorAt(n + s, _spot);
        s++;
      }
      if (s > 0 && POOL_CAP + s <= alpha.length) {
        for (let i = 0; i < s; i++) alpha[POOL_CAP + i] = alpha[n + i];
      }
    }

    mesh.count = n + s;
    mesh.instanceMatrix.needsUpdate = n + s > 0;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = n + s > 0;
    alphaAttr.needsUpdate = n + s > 0;
    stats.pools = n;
    stats.streaks = s;
    return stats;
  }

  function setEnabled(on) {
    enabled = !!on;
    if (!enabled) {
      mesh.visible = false;
      mesh.count = 0;
      stats.visible = false;
      stats.pools = 0;
      stats.streaks = 0;
    }
    return enabled;
  }

  function dispose() {
    if (mesh.parent) mesh.parent.remove(mesh);
    geo.dispose();
    mat.dispose();
    tex.dispose();
  }

  return { mesh, stats, update, setEnabled, dispose, color: poolColor };
}
