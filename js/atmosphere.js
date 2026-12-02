/* ============================================================
   atmosphere.js — 雾都氛围
   重庆的雾是分层的：江面雾最浓，爬到南山顶就散了。
   这里用几片半透明的水平雾层模拟，配合高度插值。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G } from './state.js';
import { makeRng } from './core.js';
import { rainAmount, fogMul } from './world/weather.js';

let fogGroup = null;
let fogLayers = [];
let fogTex = null;

/** 生成一张柔和的雾团贴图（程序化 canvas） */
function makeFogTexture() {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(S, S);

  // 若干个随机软斑叠加（固定种子：雾团形状每次加载都一样，便于截图复现）
  const blobRng = makeRng(0x5f0c);
  const blobs = [];
  for (let i = 0; i < 26; i++) {
    blobs.push({
      x: blobRng() * S,
      y: blobRng() * S,
      r: 30 + blobRng() * 70,
    });
  }

  for (const b of blobs) { b.r2 = b.r * b.r; b.invR = 1 / b.r; }
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let a = 0;
      for (let bi = 0; bi < blobs.length; bi++) {
        const b = blobs[bi];
        let dx = Math.abs(x - b.x);
        if (dx > S * 0.5) dx = S - dx;
        if (dx >= b.r) continue;
        let dy = Math.abs(y - b.y);
        if (dy > S * 0.5) dy = S - dy;
        if (dy >= b.r) continue;
        const d2 = dx * dx + dy * dy;
        if (d2 < b.r2) {
          const t = 1 - Math.sqrt(d2) * b.invR;
          a += t * t;
        }
      }
      a = Math.min(1, a * 0.75);
      const i = (y * S + x) * 4;
      img.data[i] = 255;
      img.data[i + 1] = 255;
      img.data[i + 2] = 255;
      img.data[i + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 初始化雾层
 * @param scene
 */
let rainLines = null;
let rainMat = null;
const RAIN_COUNT = 850;
const RAIN_W = 48;
const RAIN_H = 26;
const RAIN_D = 48;

/**
 * 雨的几何体：只有每个雨丝的起点（seed）作为属性，
 * 实际位置在顶点着色器里用 mod(seed - uTime*speed + uCam, size) 循环包裹。
 * CPU 每帧只更新三个 uniform（uTime / uCam / uAmount），
 * 850 段 × 6 个浮点再也不用每帧重写。
 */
const RAIN_VERT = /* glsl */`
  uniform float uTime;
  uniform vec3 uCam;
  uniform float uAmount;
  attribute vec3 aSeed;
  attribute vec3 aTip;
  varying float vFade;

  const vec3 SIZE = vec3(${RAIN_W.toFixed(1)}, ${RAIN_H.toFixed(1)}, ${RAIN_D.toFixed(1)});
  const float SPEED = 28.0;
  const float SLANT_X = 0.14;
  const float SLANT_Z = 0.08;

  void main() {
    vec3 fall = vec3(SLANT_X, 1.0, SLANT_Z) * (uTime * SPEED);
    vec3 rel = aSeed - fall - uCam;
    // 与旧 JS 包装公式一致：把相对坐标卷回 [-size/2, size/2)
    vec3 wrapped = mod(rel + SIZE * 0.5, SIZE) - SIZE * 0.5;
    vec3 world = wrapped + uCam;
    world += aTip * mix(0.35, 1.0, uAmount);
    vFade = mix(0.25, 1.0, uAmount);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(world, 1.0);
  }
`;

const RAIN_FRAG = /* glsl */`
  uniform vec3 uColor;
  uniform float uAmount;
  varying float vFade;
  void main() {
    vec3 tint = mix(uColor, vec3(0.92, 0.84, 0.72), 0.16);
    gl_FragColor = vec4(tint, 0.06 + 0.18 * uAmount * vFade);
  }
`;

/**
 * 雨幕：一次建好几何，之后只改 uniform。
 * 每根雨丝 = 两个顶点（起点 + 沿斜向的尖端偏移，存在 aTip 里）。
 */
function initRain(scene) {
  const rainRng = makeRng(0x7a17);
  const seeds = new Float32Array(RAIN_COUNT * 2 * 3);
  const tips = new Float32Array(RAIN_COUNT * 2 * 3);
  for (let i = 0; i < RAIN_COUNT; i++) {
    const x = (rainRng() - 0.5) * RAIN_W;
    const y = rainRng() * RAIN_H;
    const z = (rainRng() - 0.5) * RAIN_D;
    for (let k = 0; k < 2; k++) {
      const o = (i * 2 + k) * 3;
      seeds[o] = x; seeds[o + 1] = y; seeds[o + 2] = z;
      // 第二顶点 = 尖端（沿斜向下落的线段长度）
      tips[o] = k === 0 ? 0 : 0.14 * 0.90;
      tips[o + 1] = k === 0 ? 0 : 0.90;
      tips[o + 2] = k === 0 ? 0 : 0.08 * 0.90;
    }
  }
  const geo = new THREE.BufferGeometry();
  // position 属性是着色器要求的占位（真实位置全在 aSeed/aTip 里算）
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(RAIN_COUNT * 2 * 3), 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 3));
  geo.setAttribute('aTip', new THREE.BufferAttribute(tips, 3));

  rainMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uCam: { value: new THREE.Vector3() },
      uAmount: { value: 0 },
      uColor: { value: new THREE.Color(0x8ab4e8) },
    },
    vertexShader: RAIN_VERT,
    fragmentShader: RAIN_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    fog: false,
  });
  rainLines = new THREE.LineSegments(geo, rainMat);
  rainLines.frustumCulled = false;
  rainLines.renderOrder = 6;
  scene.add(rainLines);
}

/* ============================================================
   云层 — 一张程序化贴图 + 8 个 Sprite
   y 用绝对海拔（450–770 m），只有 x/z 跟随玩家：
   上下坡时云不会贴脸。
   ============================================================ */

const CLOUD_TEX_SIZE = 256;
const CLOUD_COUNT = 8;
const CLOUD_LOW_COUNT = 4;

/* 月亮方向（与天空穹顶一致）。云在生成时避开这个方向 25°，
   避免高不透明度的云糊住月核。 */
const MOON_DIR = new THREE.Vector3(0.42, 0.72, 0.55).normalize();
const CLOUD_MOON_MIN_DOT = Math.cos((25 * Math.PI) / 180);

let cloudGroup = null;
let cloudTex = null;
let clouds = [];
let cloudVisCount = CLOUD_COUNT;

/** 云团贴图：10–14 个椭圆软斑叠加，四周强制透明（不会出现硬边方块） */
function makeCloudTexture() {
  const S = CLOUD_TEX_SIZE;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const rng = makeRng(0x5c10d);

  const blobs = 10 + Math.floor(rng() * 5); // 10–14
  for (let i = 0; i < blobs; i++) {
    const x = S * (0.24 + rng() * 0.52);
    const y = S * (0.32 + rng() * 0.36);
    const rx = S * (0.10 + rng() * 0.14);
    const ry = rx * (0.55 + rng() * 0.45);
    const a = 0.82 + rng() * 0.14; // peak alpha 0.82–0.96
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1, ry / rx);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    g.addColorStop(0, `rgba(255,255,255,${a.toFixed(3)})`);
    g.addColorStop(0.55, 'rgba(255,255,255,0.72)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /* 边缘遮罩：贴图边界处 alpha 归零，sprite 不会露出方形硬边。 */
  const mask = ctx.createRadialGradient(S / 2, S / 2, S * 0.08, S / 2, S / 2, S * 0.5);
  mask.addColorStop(0, 'rgba(255,255,255,1)');
  mask.addColorStop(0.7, 'rgba(255,255,255,0.7)');
  mask.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, S, S);
  ctx.globalCompositeOperation = 'source-over';

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/* 昼夜云色关键帧 [小时, 颜色, 基础透明度]，中间线性插值。
   21 点 → 次日 5 点用 29 点表示，夜间段自动跨零点。 */
const CLOUD_TINT_KEYS = [
  [5, new THREE.Color(0x46566f), 0.32],  // 夜里要比夜空（#0c1220）亮一档
  [9, new THREE.Color(0xf2f6fb), 0.82],
  [16, new THREE.Color(0xf2f6fb), 0.82],
  [18, new THREE.Color(0xe0a080), 0.5],
  [20, new THREE.Color(0xe0a080), 0.5],
  [21, new THREE.Color(0x46566f), 0.32],
  [29, new THREE.Color(0x46566f), 0.32],
];

// 每帧复用的临时颜色/透明度，避免新建对象
const cloudTint = new THREE.Color();
let cloudOpacity = 0;

function sampleCloudTint(hours) {
  const h = hours < 5 ? hours + 24 : hours;
  for (let i = 0; i < CLOUD_TINT_KEYS.length - 1; i++) {
    const a = CLOUD_TINT_KEYS[i];
    const b = CLOUD_TINT_KEYS[i + 1];
    if (h < a[0] || h > b[0]) continue;
    const k = (h - a[0]) / (b[0] - a[0]);
    cloudTint.copy(a[1]).lerp(b[1], k);
    cloudOpacity = a[2] + (b[2] - a[2]) * k;
    return;
  }
  cloudTint.copy(CLOUD_TINT_KEYS[0][1]);
  cloudOpacity = CLOUD_TINT_KEYS[0][2];
}

function initClouds(scene) {
  cloudTex = makeCloudTexture();
  cloudGroup = new THREE.Group();
  cloudGroup.renderOrder = 3;
  scene.add(cloudGroup);
  clouds = [];

  const rng = makeRng(0x51ce7);
  for (let i = 0; i < CLOUD_COUNT; i++) {
    // 固定种子 + 拒绝采样：位置落在月亮 25° 锥内就重抽，最多 24 次
    let radius = 0, ang = 0, y = 0;
    for (let attempt = 0; attempt < 24; attempt++) {
      radius = 900 + rng() * 700; // 900–1600 m
      ang = rng() * Math.PI * 2;
      y = 450 + rng() * 320; // absolute altitude 450–770 m
      const cx = Math.cos(ang) * radius;
      const cz = Math.sin(ang) * radius;
      const len = Math.hypot(cx, y, cz);
      const dot = (cx * MOON_DIR.x + y * MOON_DIR.y + cz * MOON_DIR.z) / len;
      if (dot < CLOUD_MOON_MIN_DOT) break;
    }
    const s = 650 + rng() * 400; // 650–1050 m
    const mat = new THREE.SpriteMaterial({
      map: cloudTex,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(s, s * 0.55, 1); // 略扁，接近层云
    sprite.position.set(Math.cos(ang) * radius, y, Math.sin(ang) * radius);
    sprite.renderOrder = 3;
    sprite.visible = i < cloudVisCount;
    cloudGroup.add(sprite);
    clouds.push({
      sprite,
      mat,
      relX: Math.cos(ang) * radius,
      relZ: Math.sin(ang) * radius,
      y,
      wrap: radius,
      speed: 0.6 + rng() * 0.6, // 0.6–1.2 m/s
      alphaMul: 0.9 + rng() * 0.2,
    });
  }
}

function disposeClouds(scene) {
  if (!cloudGroup) return;
  for (const c of clouds) {
    cloudGroup.remove(c.sprite);
    c.mat.dispose();
  }
  scene.remove(cloudGroup);
  if (cloudTex) { cloudTex.dispose(); cloudTex = null; }
  cloudGroup = null;
  clouds = [];
}

/** 每帧：漂移 + 跟随玩家 x/z（y 固定海拔）+ 昼夜变色。 */
function updateClouds(dt, hours) {
  const p = G.player;
  if (!p || !clouds.length) return;
  sampleCloudTint(hours);
  for (let i = 0; i < clouds.length; i++) {
    const c = clouds[i];
    // 沿 x 缓慢平移，越过跟随半径后回卷到另一侧
    c.relX += c.speed * dt;
    if (c.relX > c.wrap) c.relX -= c.wrap * 2;
    c.sprite.position.set(p.x + c.relX, c.y, p.z + c.relZ);
    c.mat.color.copy(cloudTint);
    c.mat.opacity = cloudOpacity * c.alphaMul;
  }
}

export function initAtmosphere(scene) {
  /* 重复初始化（重启世界 / 上下文恢复）时先拆掉上一套：否则旧雾层和旧雨幕
     留在场景里继续画，雾的透明度还会叠加两层。 */
  if (fogGroup) {
    for (const layer of fogLayers) {
      fogGroup.remove(layer.mesh);
      layer.mesh.geometry.dispose();
      if (layer.mat.map) layer.mat.map.dispose();
      layer.mat.dispose();
    }
    scene.remove(fogGroup);
    fogLayers = [];
  }
  if (rainLines) {
    scene.remove(rainLines);
    rainLines.geometry.dispose();
    rainMat.dispose();
    rainLines = null;
    rainMat = null;
  }
  if (fogTex) { fogTex.dispose(); fogTex = null; }
  disposeClouds(scene);

  fogGroup = new THREE.Group();
  fogGroup.renderOrder = 5;
  scene.add(fogGroup);
  fogTex = makeFogTexture();

  // 柔和高度雾层，保留层次不遮挡霓虹与街道细节
  const levels = [2.5, 70];
  for (let i = 0; i < levels.length; i++) {
    const t = i / Math.max(1, levels.length - 1);
    const geo = new THREE.PlaneGeometry(2200, 2200);
    const mat = new THREE.MeshBasicMaterial({
      map: fogTex.clone(),
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE.DoubleSide,
      color: 0xb8c4d8,
      fog: false,
    });
    mat.map.repeat.set(5 + i, 5 + i);
    mat.map.needsUpdate = true;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = levels[i];
    mesh.renderOrder = 5;
    fogGroup.add(mesh);
    /* 上层（山腰雾）要比江面雾薄，但必须非零：旧写法 1 - t 在 i=1 时
       正好是 0，高层雾片永远不画，山腰云海就没了。 */
    fogLayers.push({ mesh, mat, level: levels[i], weight: 1 - t * 0.5 });
  }

  /* 雾层高度是绝对海拔：江面雾贴着 2.5 m，山腰雾在 70 m。
     不再叠加玩家脚下的高度，否则低层永远停在脚上方 0.5 m，
     被近距淡出带压成 0，江雾/山雾整体消失。 */
  initRain(scene);
  initClouds(scene);
}

/**
 * 雾层画质：low 只画一层，并把整片雾缩到 900×900（雾层始终跟着相机，
 * 2200×2200 的覆盖在低端集显上全是纯填充成本）。high/medium 保持两层。
 */
export function setAtmosphereQuality(level) {
  const low = level === 'low';
  for (let i = 0; i < fogLayers.length; i++) fogLayers[i].mesh.visible = !low || i === 0;
  if (fogLayers[0]) fogLayers[0].mesh.scale.setScalar(low ? 900 / 2200 : 1);

  // 低画质只留 4 片云，其余不参与绘制
  cloudVisCount = low ? CLOUD_LOW_COUNT : CLOUD_COUNT;
  for (let i = 0; i < clouds.length; i++) clouds[i].sprite.visible = i < cloudVisCount;
}

/** 雨幕 uniform：渲染帧必须每帧更新（uTime 决定雨丝下落位置）。 */
function applyRainUniforms() {
  if (!rainLines || !rainMat) return;
  const u = rainMat.uniforms;
  u.uTime.value = G.time;
  const cam = G.camera ? G.camera.position : null;
  const p = G.player;
  if (cam) u.uCam.value.copy(cam);
  else if (p) u.uCam.value.set(p.x, p.y + 4, p.z);
  const rain = G.transit?.underground ? 0 : rainAmount();
  u.uAmount.value = rain;
  rainLines.visible = rain > 0.01;
}

/** 每帧（渲染侧）调用：只推进雨幕，不做雾层 CPU 工作。 */
export function updateAtmosphereRain() {
  applyRainUniforms();
}

function smoothstep(edge0, edge1, x) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * 雾层到玩家的可见度：雾面离人越近越该消失，否则站在桥面/街面/楼顶时
 * 脚下会露出一张发亮的平板。|dy| < 6 m 完全透明，6→16 m 平滑升到 1，
 * 24→40 m 再收掉（保留原来 40 m 外的自然衰减）。渲染与 localFogDensity 共用。
 */
function layerNearFactor(dy) {
  const d = Math.abs(dy);
  return smoothstep(6, 16, d) * (1 - smoothstep(24, 40, d));
}

/**
 * 每帧更新：雾层跟随玩家并随风漂移 + 雨幕 uniform 推进。
 * 雨量只由天气决定（不再由时刻推导），雾密度同样受天气倍率影响。
 */
export function updateAtmosphere(dt, timeOfDay) {
  if (!fogGroup || !G.player) return;
  const p = G.player;
  const rain = rainAmount();
  const wet = fogMul();

  // 时刻只影响雾的基线浓度（清晨最浓、正午最淡），不再影响是否有雨
  const h = ((timeOfDay % 24) + 24) % 24;
  let density;
  if (h < 7) density = 0.95;
  else if (h < 10) density = 0.55;
  else if (h < 17) density = 0.28;
  else if (h < 20) density = 0.5;
  else density = 0.85;

  /* 场景雾：低处更浓，高处更清；再乘天气雾倍率。
     基准必须跟着 city 的调色板走（applyDaylight 每次换时刻都会写 fog.density）：
     以前这里把第一帧的 density 当成 baseDensity 永久缓存，于是 DAY_KEYS 里的
     fogD 只在开局那一刻生效，正午加 25% 空气透视根本到不了屏幕上。
     现在只在「别人写过」时重新取基准 —— 自己刚写下去的值不参与，避免自乘。 */
  if (G.scene && G.scene.fog && G.scene.fog.isFogExp2) {
    const fogObj = G.scene.fog;
    const ud = fogObj.userData || (fogObj.userData = {});
    if (fogObj.density !== ud.writtenDensity) ud.baseDensity = fogObj.density;
    const base = ud.baseDensity;
    /* 「雾都」的正确读法是：江谷浓、山脊清。
       原来的 altFactor 在 150 m 就到 0.4 的下限，200–500 m 的山脊与江面同浓度，
       从江边看过去是一堵白墙（山城没有轮廓）。改成按指数衰减到更高海拔：
       0 m → 1.0，150 m → 0.62，300 m → 0.38，480 m → 0.22。 */
    const altFactor = Math.min(1, Math.max(0.18, Math.exp(-Math.max(0, p.y) / 260)));
    fogObj.density = base * (0.55 + density * 0.8) * altFactor * wet;
    ud.writtenDensity = fogObj.density;
  }

  /* 雾层高度是绝对海拔，x/z 每帧跟随玩家。
     雾色跟随当前场景雾色（夜里是深蓝黑，白天是灰白），
     不再固定用 #b8c4d8 在夜间发亮。缓动避免昼夜切换时突兀。 */
  const fogCol = G.scene && G.scene.fog ? G.scene.fog.color : null;

  for (const layer of fogLayers) {
    if (!layer.mesh.visible) continue;
    layer.mesh.position.y = layer.level;
    layer.mesh.position.x = p.x;
    layer.mesh.position.z = p.z;

    const t = G.time * 0.008;
    layer.mat.map.offset.x = (t * (0.6 + layer.level * 0.01)) % 1;
    layer.mat.map.offset.y = (t * 0.35) % 1;

    if (fogCol) layer.mat.color.lerp(fogCol, Math.min(1, dt * 2));

    /* 玩家在高处时，雾层方片会正好铺满整个视野变成一道白墙。
       除「层与玩家同高」的近距离淡出外，再按绝对海拔衰减：
       爬到 150 m 以上时江面雾只留象征性的薄纱，山脊才看得见。 */
    const near = layerNearFactor(layer.level - p.y);
    const altThin = Math.exp(-Math.max(0, p.y - layer.level) / 120);
    layer.mat.opacity = density * layer.weight * near * 0.12 * (0.25 + altThin * 0.75) * wet;
  }

  updateClouds(dt, h);
}


/**
 * 玩家当前所处的雾浓度（0-1），用于影响视野/音效
 */
export function localFogDensity() {
  const p = G.player;
  if (!p || !fogLayers.length) return 0;
  let sum = 0, wsum = 0;
  for (const l of fogLayers) {
    const near = layerNearFactor(l.level - p.y);
    sum += l.weight * near;
    wsum += l.weight;
  }
  const altThin = Math.max(0.25, 1 - (p.y / 150) * 0.75);
  return wsum ? (sum / wsum) * altThin : 0;
}
