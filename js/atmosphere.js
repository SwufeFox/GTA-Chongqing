/* ============================================================
   atmosphere.js — 雾都氛围
   重庆的雾是分层的：江面雾最浓，爬到南山顶就散了。
   这里用几片半透明的水平雾层模拟，配合高度插值。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G } from './state.js';
import { heightAtWorld } from './state.js';
import { damp } from './core.js';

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
let rainGeo = null;
let rainPosAttr = null;
const RAIN_COUNT = 850;
const RAIN_W = 48;
const RAIN_H = 26;
const RAIN_D = 48;
const RAIN_LEN = 0.90;
const RAIN_SLANT_X = 0.14;
const RAIN_SLANT_Z = 0.08;
const rainSeeds = new Float32Array(RAIN_COUNT * 3);

function initRain(scene) {
  const positions = new Float32Array(RAIN_COUNT * 6);
  for (let i = 0; i < RAIN_COUNT; i++) {
    const x = (Math.random() - 0.5) * RAIN_W;
    const y = Math.random() * RAIN_H;
    const z = (Math.random() - 0.5) * RAIN_D;
    rainSeeds[i * 3] = x;
    rainSeeds[i * 3 + 1] = y;
    rainSeeds[i * 3 + 2] = z;
    const k = i * 6;
    positions[k] = x;
    positions[k + 1] = y;
    positions[k + 2] = z;
    positions[k + 3] = x + RAIN_SLANT_X * RAIN_LEN;
    positions[k + 4] = y + RAIN_LEN;
    positions[k + 5] = z + RAIN_SLANT_Z * RAIN_LEN;
  }
  rainGeo = new THREE.BufferGeometry();
  rainPosAttr = new THREE.BufferAttribute(positions, 3);
  rainPosAttr.setUsage(THREE.DynamicDrawUsage);
  rainGeo.setAttribute('position', rainPosAttr);
  const rainMat = new THREE.LineBasicMaterial({
    color: 0x8ab4e8,
    transparent: true,
    opacity: 0.18,
    depthWrite: false,
    blending: THREE.NormalBlending,
    fog: false,
  });
  rainLines = new THREE.LineSegments(rainGeo, rainMat);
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
 * 每帧更新：雾层跟随玩家并随风漂移 + 3D 雨夜斜雨滴围绕相机循环下落
 */
export function updateAtmosphere(dt, timeOfDay) {
  if (!fogGroup || !G.player) return;
  const p = G.player;

  // 夜间与清晨雾最浓，正午最淡
  const h = ((timeOfDay % 24) + 24) % 24;
  let density;
  if (h < 7) density = 0.95;
  else if (h < 10) density = 0.55;
  else if (h < 17) density = 0.28;
  else if (h < 20) density = 0.5;
  else density = 0.85;

  // 场景雾：低处更浓，高处更清
  if (G.scene && G.scene.fog && G.scene.fog.isFogExp2) {
    const base = G.scene.fog.userData?.baseDensity ?? G.scene.fog.density;
    G.scene.fog.userData = G.scene.fog.userData || {};
    G.scene.fog.userData.baseDensity = base;
    // 玩家所在高度越低，雾越浓
    const altFactor = Math.max(0.4, 1 - (p.y / 150) * 0.6);
    G.scene.fog.density = base * (0.55 + density * 0.8) * altFactor;
  }

  // 雾的基准高度：脚下的地形高度（江面为 0，山顶为 150）
  fogBaseY = damp(fogBaseY, Math.max(0, p.y - 2), 1.2, dt);

  for (const layer of fogLayers) {
    // 雾层跟着地形基准高度走：山顶雾稀，江边雾浓
    layer.mesh.position.y = fogBaseY + layer.level;
    layer.mesh.position.x = p.x;
    layer.mesh.position.z = p.z;

    // 缓慢漂移
    const t = G.time * 0.008;
    layer.mat.map.offset.x = (t * (0.6 + layer.level * 0.01)) % 1;
    layer.mat.map.offset.y = (t * 0.35) % 1;

    // 玩家所在高度附近的雾层最浓
    const dy = Math.abs(layer.mesh.position.y - p.y);
    const near = Math.max(0, 1 - dy / 40);
    // 海拔越高，整体越薄
    const altThin = Math.max(0.25, 1 - (p.y / 150) * 0.75);
    layer.mat.opacity = density * layer.weight * near * 0.16 * altThin;
  }

  // 雨夜细雨：柔冷蓝色细丝，避免强加法刺眼划痕
  if (rainLines && rainPosAttr) {
    const nightWeight = (h >= 18 || h <= 6.5) ? 1.0 : (h < 8 ? (8 - h) / 1.5 : (h > 16.5 ? (h - 16.5) / 1.5 : 0.12));
    rainLines.material.opacity = 0.05 + 0.16 * nightWeight;
    const cx = G.camera ? G.camera.position.x : p.x;
    const cy = G.camera ? G.camera.position.y : (p.y + 4);
    const cz = G.camera ? G.camera.position.z : p.z;
    const arr = rainPosAttr.array;
    const fallY = G.time * 28.0;
    const windX = G.time * 28.0 * RAIN_SLANT_X;
    const windZ = G.time * 28.0 * RAIN_SLANT_Z;
    const halfW = RAIN_W * 0.5;
    const halfH = RAIN_H * 0.5;
    const halfD = RAIN_D * 0.5;
    for (let i = 0; i < RAIN_COUNT; i++) {
      const s = i * 3;
      const sx = (((rainSeeds[s] - windX - cx) % RAIN_W) + RAIN_W + halfW) % RAIN_W - halfW + cx;
      const sy = (((rainSeeds[s + 1] - fallY - cy) % RAIN_H) + RAIN_H + halfH) % RAIN_H - halfH + cy;
      const sz = (((rainSeeds[s + 2] - windZ - cz) % RAIN_D) + RAIN_D + halfD) % RAIN_D - halfD + cz;
      const k = i * 6;
      arr[k] = sx;
      arr[k + 1] = sy;
      arr[k + 2] = sz;
      arr[k + 3] = sx + RAIN_SLANT_X * RAIN_LEN;
      arr[k + 4] = sy + RAIN_LEN;
      arr[k + 5] = sz + RAIN_SLANT_Z * RAIN_LEN;
    }
    rainPosAttr.needsUpdate = true;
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
