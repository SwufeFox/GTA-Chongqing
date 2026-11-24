/* ============================================================
   atmosphere.js — 雾都氛围
   重庆的雾是分层的：江面雾最浓，爬到南山顶就散了。
   这里用几片半透明的水平雾层模拟，配合高度插值。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G } from './state.js';
import { damp } from './core.js';
import { rainAmount, fogMul } from './world/weather.js';

let fogGroup = null;
let fogLayers = [];
let fogTex = null;
let fogBaseY = 0;

/** 生成一张柔和的雾团贴图（程序化 canvas） */
function makeFogTexture() {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(S, S);

  // 若干个随机软斑叠加
  const blobs = [];
  for (let i = 0; i < 26; i++) {
    blobs.push({
      x: Math.random() * S,
      y: Math.random() * S,
      r: 30 + Math.random() * 70,
    });
  }

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let a = 0;
      for (const b of blobs) {
        // 平铺距离
        let dx = Math.abs(x - b.x), dy = Math.abs(y - b.y);
        dx = Math.min(dx, S - dx);
        dy = Math.min(dy, S - dy);
        const d = Math.hypot(dx, dy);
        if (d < b.r) a += (1 - d / b.r) ** 2;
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
    gl_FragColor = vec4(uColor, 0.05 + 0.16 * uAmount * vFade);
  }
`;

/**
 * 雨幕：一次建好几何，之后只改 uniform。
 * 每根雨丝 = 两个顶点（起点 + 沿斜向的尖端偏移，存在 aTip 里）。
 */
function initRain(scene) {
  const seeds = new Float32Array(RAIN_COUNT * 2 * 3);
  const tips = new Float32Array(RAIN_COUNT * 2 * 3);
  for (let i = 0; i < RAIN_COUNT; i++) {
    const x = (Math.random() - 0.5) * RAIN_W;
    const y = Math.random() * RAIN_H;
    const z = (Math.random() - 0.5) * RAIN_D;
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

export function initAtmosphere(scene) {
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
    fogLayers.push({ mesh, mat, level: levels[i], weight: 1 - t });
  }

  // 雾的基准高度：跟着玩家脚下的地形走，
  // 这样在山顶上雾会稀薄（真实的雾都：高处看得远），在江边浓
  fogBaseY = 0;
  initRain(scene);
}

/**
 * 雾层画质：low 只画一层，并把整片雾缩到 900×900（雾层始终跟着相机，
 * 2200×2200 的覆盖在低端集显上全是纯填充成本）。high/medium 保持两层。
 */
export function setAtmosphereQuality(level) {
  const low = level === 'low';
  for (let i = 0; i < fogLayers.length; i++) fogLayers[i].mesh.visible = !low || i === 0;
  if (fogLayers[0]) fogLayers[0].mesh.scale.setScalar(low ? 900 / 2200 : 1);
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
  const rain = rainAmount();
  u.uAmount.value = rain;
  rainLines.visible = rain > 0.01;
}

/** 每帧（渲染侧）调用：只推进雨幕，不做雾层 CPU 工作。 */
export function updateAtmosphereRain() {
  applyRainUniforms();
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
    const altFactor = Math.max(0.4, 1 - (p.y / 150) * 0.6);
    fogObj.density = base * (0.55 + density * 0.8) * altFactor * wet;
    ud.writtenDensity = fogObj.density;
  }

  // 雾的基准高度：脚下的地形高度（江面为 0，山顶为 150）
  fogBaseY = damp(fogBaseY, Math.max(0, p.y - 2), 1.2, dt);

  for (const layer of fogLayers) {
    if (!layer.mesh.visible) continue;
    layer.mesh.position.y = fogBaseY + layer.level;
    layer.mesh.position.x = p.x;
    layer.mesh.position.z = p.z;

    const t = G.time * 0.008;
    layer.mat.map.offset.x = (t * (0.6 + layer.level * 0.01)) % 1;
    layer.mat.map.offset.y = (t * 0.35) % 1;

    const dy = Math.abs(layer.mesh.position.y - p.y);
    const near = Math.max(0, 1 - dy / 40);
    const altThin = Math.max(0.25, 1 - (p.y / 150) * 0.75);
    layer.mat.opacity = density * layer.weight * near * 0.16 * altThin * wet;
  }
}


/**
 * 玩家当前所处的雾浓度（0-1），用于影响视野/音效
 */
export function localFogDensity() {
  const p = G.player;
  if (!p || !fogLayers.length) return 0;
  let sum = 0, wsum = 0;
  for (const l of fogLayers) {
    const dy = Math.abs(fogBaseY + l.level - p.y);
    const near = Math.max(0, 1 - dy / 40);
    sum += l.weight * near;
    wsum += l.weight;
  }
  const altThin = Math.max(0.25, 1 - (p.y / 150) * 0.75);
  return wsum ? (sum / wsum) * altThin : 0;
}
