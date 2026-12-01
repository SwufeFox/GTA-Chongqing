/* ============================================================
   render/contact.js — 接地阴影（接触阴影 + 低画质方向性假投影）
   ------------------------------------------------------------
   一辆车、一个行人脚下各贴一张径向渐变的黑色软影：
     · 一个 InstancedMesh = 1 次 draw call（车一组、人一组，最多 2 次）
     · 贴图是程序化 canvas 径向渐变，所有实例共用
     · 透明度跟日光（太阳高度角）、距离（80 m 内淡出）走
   另外一层「方向性假投影」补低画质（shadowMap 关闭）时缺失的太阳投影：
     · 只有一个 InstancedMesh（车 + 人合并），白天 1 次 draw call
     · 只在 renderer.shadowMap.enabled === false 时显示（逐帧读，避免双影）
     · 每实例沿背离太阳的水平方向拉长，正午短、早晚长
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

/* ---------------- 低画质方向性假投影 ---------------- */

/** 假投影实例上限：车 96 + 人 96 合并进同一个 InstancedMesh（1 次 draw call） */
export const CAST_CAPS = { vehicles: 96, peds: 96 };
/** 假投影沿太阳方位偏移的比例（× 物体高度） */
export const CAST_K = 0.55;
/** 假投影用的物体高度（米） */
export const CAST_HEIGHT = { vehicles: 1.2, peds: 1.0 };
/** 假投影基础不透明度（再 × 日光系数 × 距离淡出） */
export const CAST_OPACITY = 0.6;
/** 假投影不透明度下限：25 m 内日光足够时至少这么深（否则远车几乎看不见） */
export const CAST_FLOOR = 0.22;
/** 不透明度下限的作用半径：25 m 内满额，80 m 归零 */
export const CAST_FLOOR_RANGE = { full: 25, end: 80 };
/** 太阳高度角（正弦）高于此值才启用下限 */
export const CAST_FLOOR_ELEV = 0.15;

/** 下限的距离权重：25 m 内 1，80 m 处 0（线性） */
export function castFloorFade(dist, range = CAST_FLOOR_RANGE) {
  if (!(dist > range.full)) return 1;
  if (dist >= range.end) return 0;
  return 1 - (dist - range.full) / (range.end - range.full);
}

/**
 * 单实例假投影不透明度。
 * 取「常规衰减」和「日光足够时 25 m 内的下限」两者的较大值：
 *   alpha = max(CAST_OPACITY·daylight·fade, CAST_FLOOR·step·floorFade)
 * 这样近处影子始终读得出方向，远处仍然在 80 m 内淡到 0。
 */
export function castAlphaAt(dist, daylight, elev, floorAmt = CAST_FLOOR) {
  const base = CAST_OPACITY * daylight * contactFade(dist);
  const step = elev > CAST_FLOOR_ELEV ? 1 : 0;
  const floor = floorAmt * step * castFloorFade(dist);
  return base > floor ? base : floor;
}

/**
 * 便宜的太阳模型（只给假投影用，不参与 city.js 的打光）：
 *   06:00 东升、18:00 西落，白天 12 小时走半个圆弧。
 *   elevation = sin(π·(t−6)/12)          0 = 地平线，1 = 天顶（即太阳高度角的正弦）
 *   azimuth   = −π/2 + π·(t−6)/12        −π/2 = 东，0 = 正午，+π/2 = 西
 *   指向太阳的水平单位向量 = (−sin(az), cos(az))：
 *     06:00 → (+1,0) 东，12:00 → (0,+1)，18:00 → (−1,0) 西。
 *   这一映射和 city.js 的太阳方位（az = π·(t−5.5)/13）相差 < 3°，
 *   所以假投影的方向和天空里那颗太阳对得上；只是时间窗更规整。
 * 结果写进调用方给的 out（无分配）。
 * @param {number} timeOfDay
 * @param {{elev:number,azimuth:number,x:number,z:number,low:number}} out
 */
export function sunModel(timeOfDay, out) {
  const t = (((Number(timeOfDay) || 0) % 24) + 24) % 24;
  const f = (t - 6) / 12;
  const elev = Math.sin(Math.PI * f);
  const az = -Math.PI / 2 + Math.PI * f;
  out.elev = elev;
  out.azimuth = az;
  out.x = -Math.sin(az);       // 水平方向指向太阳
  out.z = Math.cos(az);
  // 低太阳因子：天顶 0、地平线 1（影子长度用）
  out.low = Math.sqrt(Math.max(0, 1 - elev * elev));
  return out;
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
  // 方向性假投影：车 + 人 + 玩家共用一个 mesh（96 + 96 + 1），只在 shadowMap 关闭时显示
  const cast = createLayer(scene, tex, CAST_CAPS.vehicles + CAST_CAPS.peds + 1, 'CastShadowsLow');
  cast.mesh.renderOrder = 0;      // 先画假投影，接触阴影（renderOrder 1）盖在上面
  cast.mesh.visible = false;
  const CAST_VEH_OFF = 0;
  const CAST_PED_OFF = CAST_CAPS.vehicles;
  const CAST_PLAYER_OFF = CAST_CAPS.vehicles + CAST_CAPS.peds;

  // 预分配的逐帧暂存（无 alloc）
  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const sun = { elev: 0, azimuth: 0, x: 0, z: 0, low: 0 };
  const stats = {
    vehicles: 0, peds: 0, total: 0, tier: cfg.tier, daylight: 1, opacity: 0,
    cast: { vehicles: 0, peds: 0, player: 0, total: 0, visible: false, sunElev: 0, azimuth: 0, length: 0, alpha: 0 },
  };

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
    if (!enabled) { cast.mesh.count = 0; cast.mesh.visible = false; }
    setTier(cfg.tier);
    return enabled;
  }

  function writeLayer(layer, list, cap, isVehicle, px, pz, baseAlpha, scaleMul) {
    let n = 0;
    if (cap > 0) {
      for (let i = 0; i < list.length && n < cap; i++) {
        const e = list[i];
        if (!e) continue;
        const pose = e.mesh?.position || e;
        const dx = pose.x - px, dz = pose.z - pz;
        const d2 = dx * dx + dz * dz;
        if (!(d2 < CONTACT_RANGE * CONTACT_RANGE)) continue;   // 同时挡掉 NaN
        const fade = contactFade(Math.sqrt(d2));
        if (fade <= 0.002) continue;

        const gy = surfaceHeightAt(pose.x, pose.z);
        if (!Number.isFinite(gy)) continue;

        let sx, sz, yaw;
        if (isVehicle) {
          const len = e.len || 4.2;
          const wid = e.wid || 1.9;
          sx = wid * 1.32 * scaleMul;
          sz = len * 1.06 * scaleMul;
          yaw = e.mesh?.rotation?.y ?? (-e.angle || 0);
        } else {
          sx = 1.0 * scaleMul;
          sz = 1.0 * scaleMul;
          yaw = 0;
        }
        pos.set(pose.x, gy + 0.045, pose.z);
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
   * 写一个「背离太阳」的拉长假投影实例。成功返回 1，被淘汰返回 0。
   * 四边形近端落在 k·height 处（接触阴影盖住这段缝），整体沿影子方向拉长；
   * 长轴 = 世界 z 经 yaw 旋转后的方向 → yaw = atan2(影子 x, 影子 z)。
   */
  function writeCastOne(idx, e, height, width, length, dirX, dirZ, base, elev, px, pz) {
    const pose = e.mesh?.position || e.obj?.position || e;
    const ddx = pose.x - px, ddz = pose.z - pz;
    const d2 = ddx * ddx + ddz * ddz;
    if (!(d2 < CONTACT_RANGE * CONTACT_RANGE)) return 0;   // 同时挡掉 NaN
    const dist = Math.sqrt(d2);
    const fade = contactFade(dist);
    if (fade <= 0.002) return 0;

    const off = CAST_K * height + length * 0.5;   // 近端 k·height，中心再推半长
    const ox = pose.x + dirX * off, oz = pose.z + dirZ * off;
    let gy = surfaceHeightAt(ox, oz);
    if (!Number.isFinite(gy)) gy = surfaceHeightAt(pose.x, pose.z);
    if (!Number.isFinite(gy)) return 0;

    pos.set(ox, gy + 0.04, oz);
    euler.set(0, Math.atan2(dirX, dirZ), 0);
    quat.setFromEuler(euler);
    scl.set(width, 1, length);
    mtx.compose(pos, quat, scl);
    cast.mesh.setMatrixAt(idx, mtx);
    cast.alpha[idx] = castAlphaAt(dist, base, elev);
    return 1;
  }

  /**
   * 批量写同一类物体的假投影。
   * @param {number} start cast 层里的起始实例下标
   */
  function writeCast(list, cap, height, width, length, start, dirX, dirZ, base, elev, px, pz) {
    let n = 0;
    if (cap <= 0) return 0;
    for (let i = 0; i < list.length && n < cap; i++) {
      const e = list[i];
      if (!e) continue;
      n += writeCastOne(start + n, e, height, width, length, dirX, dirZ, base, elev, px, pz);
    }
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

    const focus = p.inVehicle?.mesh?.position || p.obj?.position || p;
    const nv = writeLayer(veh, G.vehicles || [], want.vehicles, true, focus.x, focus.z, base, 1.0);
    const np = writeLayer(ped, G.npcs || [], want.peds, false, focus.x, focus.z, base * 0.8, 0.85);

    const op = 0.42 + 0.16 * day;
    veh.mesh.material.uniforms.uOpacity.value = op;
    ped.mesh.material.uniforms.uOpacity.value = op;

    /* ---- 方向性假投影：只在真实阴影贴图关闭时出现（逐帧读开关，换档即生效） ---- */
    sunModel(G.timeOfDay, sun);
    const sm = G.renderer && G.renderer.shadowMap;
    const shadowMapOn = !sm || sm.enabled !== false;   // 未知状态按「有真实阴影」处理，宁可不出假影
    const castLen = 1.6 + 1.5 * sun.low;
    const castBase = CAST_OPACITY * base;
    let cv = 0, cp = 0, cpl = 0;
    if (shadowMapOn || sun.elev <= 0.02) {
      cast.mesh.count = 0;
      cast.mesh.visible = false;
    } else {
      // 影子方向 = 背离太阳（sun.x/z 指向太阳）
      const dx = -sun.x, dz = -sun.z;
      cv = writeCast(G.vehicles || [], Math.min(CAST_CAPS.vehicles, G.vehicles ? G.vehicles.length : 0),
        CAST_HEIGHT.vehicles, 1.2, castLen, CAST_VEH_OFF, dx, dz, castBase, sun.elev, focus.x, focus.z);
      // 行人：低档也要（tier 只关接触阴影 blob，不关方向影）
      cp = writeCast(G.npcs || [], Math.min(CAST_CAPS.peds, G.npcs ? G.npcs.length : 0),
        CAST_HEIGHT.peds, 0.9, castLen * 0.85, CAST_PED_OFF, dx, dz, castBase * 0.8, sun.elev, focus.x, focus.z);
      // 玩家：坐车里时车已经有影，跳过避免重叠
      if (!p.inVehicle) {
        cpl = writeCastOne(CAST_PLAYER_OFF, p, CAST_HEIGHT.peds, 0.8, castLen * 0.8,
          dx, dz, castBase * 0.9, sun.elev, focus.x, focus.z);
      }
      const total = cv + cp + cpl;
      cast.mesh.count = total;
      cast.mesh.visible = total > 0;
      cast.mesh.instanceMatrix.needsUpdate = total > 0;
      cast.alphaAttr.needsUpdate = total > 0;
      cast.mesh.material.uniforms.uOpacity.value = 1;
    }

    stats.vehicles = nv;
    stats.peds = np;
    stats.total = nv + np;
    stats.daylight = day;
    stats.opacity = op;
    stats.cast.vehicles = cv;
    stats.cast.peds = cp;
    stats.cast.player = cpl;
    stats.cast.total = cv + cp + cpl;
    stats.cast.visible = cast.mesh.visible;
    stats.cast.sunElev = sun.elev;
    stats.cast.azimuth = sun.azimuth;
    stats.cast.length = castLen;
    stats.cast.alpha = castBase;
    return stats;
  }

  function dispose() {
    for (const l of [veh, ped, cast]) {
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
    cast: cast.mesh,
    stats,
    setTier,
    setEnabled,
    update,
    dispose,
    /** 调试 / lookcheck：当前实例上限 */
    caps: () => contactCaps(cfg.tier),
  };
}
