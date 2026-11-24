/* ============================================================
   render/contact.js — 接地阴影（接触阴影）
   ------------------------------------------------------------
   一辆车、一个行人脚下各贴一张径向渐变的黑色软影：
     · 一个 InstancedMesh = 1 次 draw call（车一组、人一组，最多 2 次）
     · 贴图是程序化 canvas 径向渐变，所有实例共用
     · 透明度跟日光（太阳高度角）、距离（80 m 内淡出）走
   没有逐帧分配：矩阵 / 透明度都写进预分配缓冲。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { surfaceHeightAt } from '../state.js';

/** 接触阴影的作用半径（米） */
export const CONTACT_RANGE = 80;
/** 低档：只给车，64 个实例；中/高：车 96 + 行人 128 */
export const CONTACT_CAPS = {
  low: { vehicles: 64, peds: 0 },
  medium: { vehicles: 96, peds: 128 },
  high: { vehicles: 96, peds: 128 },
};

export function contactCaps(tier) {
  return CONTACT_CAPS[tier] || CONTACT_CAPS.low;
}

/** 距离淡出：80 m 处为 0，20 m 内全强度（lookcheck 直接测这条曲线） */
export function contactFade(dist, range = CONTACT_RANGE) {
  if (!(dist >= 0) || dist >= range) return 0;
  const k = dist / range;
  const t = 1 - k;
  return t * t * (3 - 2 * t) * (0.35 + 0.65 * t);
}

/**
 * 接触阴影强度随太阳高度角变化：
 * 正午最重，夜里只留一点点（路灯下也有脏影），阴雨天交给 wet 参数压低。
 */
export function contactDaylight(timeOfDay) {
  const t = ((Number(timeOfDay) || 0) % 24 + 24) % 24;
  // 只认太阳：夜里月光不产生方向阴影（城市里影子来自路灯，交给基础项）
  if (!(t >= 5.5 && t <= 18.5)) return 0.16;
  const el = Math.sin(((t - 5.5) / 13) * Math.PI) * 1.15;
  const s = Math.sin(el);                       // 太阳高度（-1..1）
  const day = Math.max(0, Math.min(1, (s + 0.05) / 0.55));
  return 0.16 + 0.84 * day * day * (3 - 2 * day);
}

/* ---------------- 纹理：柔和的径向渐变 ---------------- */

function makeShadowTexture() {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0.0, 'rgba(0,0,0,0.85)');
    g.addColorStop(0.45, 'rgba(0,0,0,0.55)');
    g.addColorStop(0.78, 'rgba(0,0,0,0.16)');
    g.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const VERT = /* glsl */`
  attribute float aAlpha;
  varying vec2 vUv;
  varying float vA;
  void main() {
    vUv = uv;
    vA = aAlpha;
    vec4 p = instanceMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * modelViewMatrix * p;
  }
`;

const FRAG = /* glsl */`
  uniform sampler2D uMap;
  uniform float uOpacity;
  varying vec2 vUv;
  varying float vA;
  void main() {
    float a = texture2D(uMap, vUv).a * vA * uOpacity;
    if (a < 0.004) discard;
    gl_FragColor = vec4(0.0, 0.0, 0.0, a);
  }
`;

function createLayer(scene, tex, cap, name) {
  const geo = new THREE.PlaneGeometry(1, 1);
  geo.rotateX(-Math.PI / 2);
  const alpha = new Float32Array(cap);
  const alphaAttr = new THREE.InstancedBufferAttribute(alpha, 1);
  alphaAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('aAlpha', alphaAttr);

  const mat = new THREE.ShaderMaterial({
    name,
    uniforms: {
      uMap: { value: tex },
      uOpacity: { value: 1 },
    },
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });

  const mesh = new THREE.InstancedMesh(geo, mat, cap);
  mesh.name = name;
  mesh.frustumCulled = false;     // 实例散布在玩家周围，包围球不可信
  mesh.renderOrder = 1;
  mesh.count = 0;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(mesh);
  return { mesh, alpha, alphaAttr, cap };
}

/**
 * 建接触阴影。tier 只决定「要不要行人那层」与实例上限。
 * @param {THREE.Scene} scene
 * @param {{tier?:string}} opts
 */
export function createContactShadows(scene, opts = {}) {
  const tex = makeShadowTexture();
  const cfg = { tier: opts.tier || 'low' };
  const veh = createLayer(scene, tex, CONTACT_CAPS.high.vehicles, 'ContactShadowsVehicles');
  const ped = createLayer(scene, tex, CONTACT_CAPS.high.peds, 'ContactShadowsPeds');

  // 预分配的逐帧暂存（无 alloc）
  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const stats = { vehicles: 0, peds: 0, total: 0, tier: cfg.tier, daylight: 1, opacity: 0 };

  let enabled = true;

  function setTier(tier) {
    cfg.tier = CONTACT_CAPS[tier] ? tier : 'low';
    stats.tier = cfg.tier;
    ped.mesh.visible = enabled && contactCaps(cfg.tier).peds > 0;
    veh.mesh.visible = enabled;
    return cfg.tier;
  }

  /** 整组开关（性能 A/B 对比 / 调试用） */
  function setEnabled(on) {
    enabled = !!on;
    setTier(cfg.tier);
    return enabled;
  }

  function writeLayer(layer, list, cap, isVehicle, px, pz, baseAlpha, scaleMul) {
    let n = 0;
    if (cap > 0) {
      for (let i = 0; i < list.length && n < cap; i++) {
        const e = list[i];
        if (!e) continue;
        const dx = e.x - px, dz = e.z - pz;
        const d2 = dx * dx + dz * dz;
        if (!(d2 < CONTACT_RANGE * CONTACT_RANGE)) continue;   // 同时挡掉 NaN
        const fade = contactFade(Math.sqrt(d2));
        if (fade <= 0.002) continue;

        const gy = surfaceHeightAt(e.x, e.z);
        if (!Number.isFinite(gy)) continue;

        let sx, sz, yaw;
        if (isVehicle) {
          const len = e.len || 4.2;
          const wid = e.wid || 1.9;
          sx = wid * 1.32 * scaleMul;
          sz = len * 1.06 * scaleMul;
          yaw = -e.angle || 0;
        } else {
          sx = 1.0 * scaleMul;
          sz = 1.0 * scaleMul;
          yaw = 0;
        }
        pos.set(e.x, gy + 0.045, e.z);
        euler.set(0, yaw, 0);
        quat.setFromEuler(euler);
        scl.set(sx, 1, sz);
        mtx.compose(pos, quat, scl);
        layer.mesh.setMatrixAt(n, mtx);
        layer.alpha[n] = baseAlpha * fade;
        n++;
      }
    }
    layer.mesh.count = n;
    layer.mesh.instanceMatrix.needsUpdate = n > 0;
    layer.alphaAttr.needsUpdate = n > 0;
    return n;
  }

  /**
   * 每渲染帧调用一次。读 G.vehicles / G.npcs / G.player，不分配内存。
   * @param {number} dt
   * @param {object} G 全局状态（lookcheck 里可注入假数据）
   */
  function update(dt, G) {
    if (!G || !enabled) return stats;
    const p = G.player;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) return stats;

    const want = contactCaps(cfg.tier);
    const day = contactDaylight(G.timeOfDay);
    // 雨里地面反射强，接触阴影弱一点（值 0..1，由天气状态机驱动）
    const wet = G.weather && (G.weather.kind === 'rain' || G.weather.kind === 'drizzle')
      ? (G.weather.kind === 'rain' ? 0.55 : 0.35) : 0;
    const base = day * (1 - wet * 0.45);

    const nv = writeLayer(veh, G.vehicles || [], want.vehicles, true, p.x, p.z, base, 1.0);
    const np = writeLayer(ped, G.npcs || [], want.peds, false, p.x, p.z, base * 0.8, 0.85);

    const op = 0.42 + 0.16 * day;
    veh.mesh.material.uniforms.uOpacity.value = op;
    ped.mesh.material.uniforms.uOpacity.value = op;
    stats.vehicles = nv;
    stats.peds = np;
    stats.total = nv + np;
    stats.daylight = day;
    stats.opacity = op;
    return stats;
  }

  function dispose() {
    for (const l of [veh, ped]) {
      if (l.mesh.parent) l.mesh.parent.remove(l.mesh);
      l.mesh.geometry.dispose();
      l.mesh.material.dispose();
    }
    tex.dispose();
  }

  setTier(cfg.tier);

  return {
    vehicles: veh.mesh,
    peds: ped.mesh,
    stats,
    setTier,
    setEnabled,
    update,
    dispose,
    /** 调试 / lookcheck：当前实例上限 */
    caps: () => contactCaps(cfg.tier),
  };
}
