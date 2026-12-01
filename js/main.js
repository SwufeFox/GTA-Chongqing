/* ============================================================
   main.js — 雾层九重 NINE FOG TIERS
   一辆车，一座城，一晚。开车、抢车、搞事、被追、发财。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { EffectComposer } from '../vendor/postprocessing/EffectComposer.js';
import { RenderPass } from '../vendor/postprocessing/RenderPass.js';
import { UnrealBloomPass } from '../vendor/postprocessing/UnrealBloomPass.js';
import { OutputPass } from '../vendor/postprocessing/OutputPass.js';
import {
  G, initMap, buildColliderIndex, worldToCell, cellToWorld,
  isDrivable, terrainHeightAt, surfaceHeightAt, lineOfSight,
} from './state.js';
import { Input, clamp, damp, dampAngle, formatMoney, makeRng } from './core.js';
import { START_CELL, START_WORLD, LANDMARKS, RADIO_STATIONS, DISTRICTS, MAP_W, MAP_H, CELL } from './mapdata.js';
import { buildCity } from './city.js';
import { createPlayer, placePlayer, updatePlayer, updateDriveBy, damagePlayer, revivePlayer, setWeapon, WEAPONS, startRoll } from './player.js';
import { createVehicle, spawnTraffic, updateVehicle, despawnFarVehicles, resolveVehicleCollisions, removeVehicle, VEHICLE_TYPES } from './vehicles.js';
import { spawnPed, updatePeds, despawnFarPeds, maintainPedDensity, disposePed } from './npc.js';
import { obbVsAABB } from './physics.js';
import { initCombat, spawnBullet, updateBullets, updateEffects, damageNpc, clearDecals } from './combat.js';
import {
  raiseStars, reportCrime, updateWanted, clearWanted, wantedPressure,
  STAR_HEAT, SEARCH_R, setLkp, setDecayScale, isPlayerSeen,
} from './wanted.js';
import { updatePolice, clearPursuit } from './police.js';
import { initPickups, updatePickups } from './pickups.js';
import { initAtmosphere, updateAtmosphere, updateAtmosphereRain, setAtmosphereQuality } from './atmosphere.js';
import {
  initStreet, updateStreetMarkers, updateStreetCash, updateStreetHints,
  wantedFlash, checkPedImpacts, seedStreetCash, dropCash, showHint,
  tryStealVehicle, findStealableVehicle, boardVehicle, reactToHorn, panicTrafficNear,
} from './street.js';
import { buildStreetProps } from './props.js';
import { initPaint, updatePaint } from './paint.js';
import { buildRoadNetwork } from './world/roadnet.js';
import { initOccupants, updateOccupants, occupantCounts } from './world/occupants.js';
import { setWeather } from './world/weather.js';
import { QUALITY_PRESETS, loadTier, saveTier, stepTier, fxPreset } from './quality.js';
import { createGradePass, applyGradePreset } from './render/grade-pass.js';
import { createContactShadows } from './render/contact.js';
import { cameraClearFraction } from './render/camera-obstruction.js';
import { createRenderMotion } from './render/motion.js';
import { createLightPools } from './render/lightpools.js';
import { buildMinimapBase, drawMinimap, drawBigMap, attachMapControls } from './minimap.js';
import { saveGame, loadGame, hasSave } from './save.js';
import {
  initEconomy, openShop, closeShop, tryEconomyInteract, nearbyEconomyHint,
  dailyIncome, netWorth, accrueAssets, buy, nearShop, nearProperty,
  SHOP, SHOP_ROWS, AMMO_CEIL, SHOP_POINTS, PROPERTIES,
} from './economy.js';
import { loadManifest, assetStatus, model, tex, withFallback, preloadTextures, textureStatus } from './assets.js';
import { CHAPTERS, FIRST_CHAPTER, CHAPTER_LABELS } from './missions.js';
import { captureCheckpoint, restoreCheckpoint, clearCheckpoint } from './mission/checkpoint.js';
import {
  initJobs, updateJobs, setMissionMarker, clearMissionMarker as jobsClearMarker,
  beginObjective as jobsBeginObjective, updateObjective as jobsUpdateObjective,
  objectiveText as jobsObjectiveText, clearObjective, startActivity, stopActivity,
  updateJobToasts, showToast as jobsToast, nearbyActivity as jobsNearbyActivity,
} from './jobs.js';

/* ============================================================
   渲染器 + 全屏响应式 + UnrealBloom 后处理 + 动态光源
   ============================================================ */
const canvas = document.getElementById('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.25));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.16;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(62, (window.innerWidth || 1280) / (window.innerHeight || 720), 0.24, 6000);
let camDistCur;

const composer = new EffectComposer(renderer);
const renderPass = new RenderPass(scene, camera);
const bloomPass = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth || 1280, window.innerHeight || 720),
  0.30, 0.45, 0.90
);
const outputPass = new OutputPass();
/* 胶片调色放在 OutputPass 之后（显示域）：
   泛光在线性 HDR 上算，ACES 由 OutputPass 做，最后的 lift/gain/暗角/颗粒
   都按显示域数值调 —— 这里可读性最高，也不改渲染器状态。 */
const gradePass = createGradePass();
let bloomBaseStrength = 0.30;   // 档位给的泛光强度（夜间会临时 +0.05）
let bloomToneAcc = 0;
composer.addPass(renderPass);
composer.addPass(bloomPass);
composer.addPass(outputPass);
composer.addPass(gradePass);

function resize() {
  const w = Math.max(320, window.innerWidth || 1280);
  const h = Math.max(240, window.innerHeight || 720);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
  bloomPass.resolution.set(w, h);
}
resize();
addEventListener('resize', resize);

/* ============================================================
   WebGL 上下文丢失 / 恢复
   ------------------------------------------------------------
   驱动重置、iGPU 显存吃紧、切换显卡时浏览器会回收 WebGL 上下文。
   没有处理的话画布会永久变白、也没有任何异常（实测）。这里只做三件事：
     · 冻结模拟（loop 里提前 return，不 step、不渲染，但仍然排帧等事件）
     · 盖一层中文遮罩 + toast，暂停音频
     · restored 后让 THREE 自己重建状态，再把窗口尺寸 / 渲染缩放重新灌一遍
   不主动 lose/restore，也不 dispose 渲染器。
   ============================================================ */
let contextLost = false;
let loseCtxExt = null;       // 调试入口缓存 WEBGL_lose_context（上下文丢失后 getExtension 可能返回 null）

function setContextOverlay(on) {
  const el = UI.fade;
  if (!el) return;
  if (on) {
    if (!el.querySelector('.gl-lost')) {
      const box = document.createElement('div');
      box.className = 'gl-lost';
      box.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;'
        + 'align-items:center;justify-content:center;gap:10px;color:#e8eefc;text-align:center;'
        + 'letter-spacing:.06em;padding:24px';
      box.innerHTML = '<b style="font-size:22px">渲染中断</b>'
        + '<span style="font-size:13px;opacity:.78">显卡驱动重置了渲染上下文，正在尝试恢复…</span>';
      el.appendChild(box);
    }
    el.classList.add('on');
  } else {
    el.querySelector('.gl-lost')?.remove();
    el.classList.remove('on');
  }
}

canvas.addEventListener('webglcontextlost', (e) => {
  // preventDefault 是恢复的前提：不阻止默认行为浏览器不会派发 restored
  e.preventDefault();
  if (contextLost) return;
  contextLost = true;
  Audio?.suspend?.();
  setContextOverlay(true);
  showToast('渲染中断', '正在尝试恢复…', 8);
});

canvas.addEventListener('webglcontextrestored', () => {
  if (!contextLost) return;
  contextLost = false;
  setContextOverlay(false);
  // THREE 自己重建 GL 资源；这里补回像素比 / 尺寸（composer 的 pixelRatio 也得同步）
  renderer.resetState?.();
  resize();
  applyRenderScale();
  acc = 0;
  clock.getDelta();          // 丢掉丢失期间累积的时钟
  Audio?.resume?.();
  showToast('画面已恢复', '', 3);
});

/* 程序化 512×256 赛博山城天际线 PMREM：给湿滑路面、车漆和玻璃提供霓虹城市反射 */
(function buildEnvironment() {
  const W = 512, H = 256;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0.00, '#0b1126');
  grad.addColorStop(0.32, '#202348');
  grad.addColorStop(0.48, '#48325a');
  grad.addColorStop(0.54, '#7e5d84');
  grad.addColorStop(0.60, '#1f2238');
  grad.addColorStop(1.00, '#0a0b16');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);
  // 剪影天际线与灯带
  const rngEnv = makeRng(909);
  for (let i = 0; i < 42; i++) {
    const bx = rngEnv() * W;
    const bw = 6 + rngEnv() * 14;
    const bh = 10 + rngEnv() * 34;
    ctx.fillStyle = '#120e24';
    ctx.fillRect(bx, H * 0.54 - bh, bw, bh);
  }
  const bokeh = ['rgba(61,240,255,0.85)', 'rgba(255,46,136,0.85)', 'rgba(255,210,110,0.85)', 'rgba(170,150,255,0.75)'];
  for (let i = 0; i < 150; i++) {
    const x = rngEnv() * W;
    const y = H * 0.42 + rngEnv() * (H * 0.24);
    ctx.fillStyle = bokeh[i % bokeh.length];
    ctx.fillRect(x, y, 2 + rngEnv() * 5, 1.5 + rngEnv() * 2.5);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  G.envMap = pmrem.fromEquirectangular(tex).texture;
  scene.environment = G.envMap;
  scene.environmentIntensity = 0.75;
  tex.dispose();
  pmrem.dispose();
})();

/* 4 盏实时动态光源：车前聚光大灯、警灯红蓝闪光、枪口火光、爆炸闪光 */
const carHeadSpot = new THREE.SpotLight(0xfff1d8, 0, 52, Math.PI / 5.5, 0.48, 1.35);
const policeFlashLight = new THREE.PointLight(0xff2a55, 0, 26, 1.5);
const muzzleLight = new THREE.PointLight(0xffcf6e, 0, 14, 2);
const explosionLight = new THREE.PointLight(0xff7722, 0, 48, 1.4);
scene.add(carHeadSpot, carHeadSpot.target, policeFlashLight, muzzleLight, explosionLight);

let muzzleFlashTimer = 0;
let expFlashTimer = 0;
G.flashMuzzle = (x, y, z) => {
  muzzleLight.position.set(x, y, z);
  muzzleFlashTimer = 0.065;
};
G.flashExplosion = (x, y, z) => {
  explosionLight.position.set(x, y, z);
  expFlashTimer = 0.42;
};

function updateDynamicLights(dtReal) {
  const v = player?.inVehicle;
  const h = ((G.timeOfDay % 24) + 24) % 24;
  const night = (h >= 18 || h <= 6.5) ? 1.0 : 0.25;
  if (v && v.headlights && !v.destroyed) {
    const pose = v.mesh?.position || v;
    const angle = v.mesh ? -v.mesh.rotation.y : v.angle;
    const c = Math.cos(angle), s = Math.sin(angle);
    const hy = (pose.y ?? terrainHeightAt(pose.x, pose.z)) + (v.type === 'moto' ? 0.95 : 0.85);
    const fx = (v.len || 4.2) * 0.42;
    carHeadSpot.position.set(pose.x + c * fx, hy, pose.z + s * fx);
    const ax = pose.x + c * 22, az = pose.z + s * 22;
    carHeadSpot.target.position.set(ax, terrainHeightAt(ax, az) + 0.1, az);
    carHeadSpot.intensity = G.blackout ? 18 : 11 * night;
  } else {
    carHeadSpot.intensity = 0;
  }

  let bestCop = null, bestD = 48;
  for (const cop of G.vehicles) {
    if (!cop.isPolice || !cop.sirenOn || cop.destroyed) continue;
    const d = player ? Math.hypot(cop.x - player.x, cop.z - player.z) : 999;
    if (d < bestD) { bestD = d; bestCop = cop; }
  }
  if (bestCop) {
    const phase = Math.floor(G.time * 4.5) % 2;
    policeFlashLight.color.setHex(phase === 0 ? 0xff2850 : 0x2e88ff);
    const pose = bestCop.mesh?.position || bestCop;
    policeFlashLight.position.set(pose.x, (pose.y ?? terrainHeightAt(pose.x, pose.z)) + 1.9, pose.z);
    policeFlashLight.intensity = 5.5 * clamp(1 - bestD / 52, 0.2, 1);
  } else {
    policeFlashLight.intensity = 0;
  }

  if (muzzleFlashTimer > 0) {
    muzzleFlashTimer = Math.max(0, muzzleFlashTimer - dtReal);
    muzzleLight.intensity = 7.2 * (muzzleFlashTimer / 0.065);
  } else {
    muzzleLight.intensity = 0;
  }

  if (expFlashTimer > 0) {
    expFlashTimer = Math.max(0, expFlashTimer - dtReal);
    explosionLight.intensity = 16.0 * (expFlashTimer / 0.42);
  } else {
    explosionLight.intensity = 0;
  }
}

G.scene = scene;
G.camera = camera;
G.renderer = renderer;

/* ============================================================
   UI
   ============================================================ */
const UI = {
  hud: document.getElementById('hud'),
  radarWrap: document.getElementById('radar-wrap'),
  radar: document.getElementById('radar'),
  radarCtx: document.getElementById('radar').getContext('2d'),
  wanted: document.getElementById('wanted'),
  money: document.getElementById('money'),
  moneyPop: document.getElementById('money-pop'),
  dailyIncome: document.getElementById('daily-income'),
  health: document.querySelector('#bars .health i'),
  armor: document.querySelector('#bars .armor i'),
  objTitle: document.querySelector('#objective .obj-title'),
  objText: document.querySelector('#objective .obj-text'),
  econHint: document.getElementById('econ-hint'),
  wpName: document.querySelector('#weapon .wp-name'),
  wpAmmo: document.querySelector('#weapon .wp-ammo'),
  driveHud: document.getElementById('drive-hud'),
  spdNum: document.getElementById('spd-num'),
  vhpBar: document.querySelector('#drive-hud .vhp'),
  vhpFill: document.querySelector('#drive-hud .vhp i'),
  radioName: document.querySelector('#radio .rd-name'),
  hint: document.getElementById('hint'),
  ambient: document.getElementById('ambient'),
  toast: document.getElementById('toast'),
  crosshair: document.getElementById('crosshair'),
  hitIndicator: document.getElementById('hit-indicator'),
  placeBanner: document.getElementById('place-banner'),
  flash: document.getElementById('wantedflash'),
  wastedBanner: document.getElementById('wasted-banner'),
  wastedMain: document.querySelector('#wasted-banner .wb-main'),
  wastedSub: document.querySelector('#wasted-banner .wb-sub'),
  cutscene: document.getElementById('cutscene'),
  title: document.getElementById('title'),
  controls: document.getElementById('controls'),
  pause: document.getElementById('pause'),
  shop: document.getElementById('shop'),
  pauseCash: document.getElementById('pause-cash'),
  pauseDaily: document.getElementById('pause-daily'),
  pauseNet: document.getElementById('pause-net'),
  mapview: document.getElementById('mapview'),
  bigmap: document.getElementById('bigmap'),
  brief: document.getElementById('brief'),
  briefChapter: document.querySelector('#brief .brief-chapter'),
  briefTitle: document.querySelector('#brief .brief-title'),
  briefText: document.querySelector('#brief .brief-text'),
  briefObj: document.querySelector('#brief .brief-obj'),
  briefReward: document.querySelector('#brief .brief-reward'),
  interlude: document.getElementById('interlude'),
  chapterNum: document.querySelector('#interlude .chapter-num'),
  chapterTitle: document.querySelector('#interlude .chapter-title'),
  chapterSub: document.querySelector('#interlude .chapter-sub'),
  result: document.getElementById('result'),
  resTitle: document.querySelector('#result .res-title'),
  resBody: document.querySelector('#result .res-body'),
  ending: document.getElementById('ending'),
  endBody: document.querySelector('#ending .end-body'),
  choice: document.getElementById('choice'),
  fade: document.getElementById('fade'),
};

const Audio = window.NB?.Audio ?? null;
G.audio = Audio;

/* ============================================================
   世界
   ============================================================ */
let city = null;
let player = null;
let contactShadows = null;   // render/contact.js 的实例（buildWorld 里创建）
let lightPools = null;       // render/lightpools.js 的实例（夜间路灯光池）
const cameraTarget = new THREE.Vector3();
const cameraAnchor = new THREE.Vector3();
const cameraGoal = new THREE.Vector3();
const renderMotion = createRenderMotion();
let capturedMode;
let camYaw = Math.PI * 0.75;
let camAutoHold = 0;     // 鼠标输入后暂停自动回正的剩余时间（秒）
let camPitch = 0.22;
let camDistance = 4.6;
let camHeight = 1.72;
let camShoulder = 0;
let camFov = 62;
let mouseLook = false;

/* ============================================================
   镜头预设 / 暂停面板设置（localStorage 持久化）
   ============================================================ */
const CAM_PRESETS = [
  { dist: 3.2, high: 1.55 },
  { dist: 4.6, high: 1.72 },
  { dist: 6.4, high: 1.95 },
];

const settings = {
  camPreset: 1,
  quality: 'high',
  sens: 1.0,
  invertY: false,
};

function loadSettings() {
  try {
    const p = Number(localStorage.getItem('gta-cq.campreset'));
    if (Number.isFinite(p) && p >= 0 && p < CAM_PRESETS.length) settings.camPreset = p | 0;
    const q = localStorage.getItem('gta-cq.quality');
    if (q === 'low' || q === 'medium' || q === 'high') settings.quality = q;
    const s = Number(localStorage.getItem('gta-cq.sens'));
    if (Number.isFinite(s) && s > 0) settings.sens = clamp(s, 0.5, 2.0);
    settings.invertY = localStorage.getItem('gta-cq.invertY') === '1';
  } catch { /* 无存储权限时用默认值 */ }
}
loadSettings();

/* ============================================================
   自适应渲染分辨率
   ------------------------------------------------------------
   集显/移动端的真实瓶颈是像素填充：降低内部渲染分辨率比砍几何更有效，
   而且画布 CSS 尺寸不变、HUD 是 DOM，不会糊字。
   - 采样渲染循环里 clock.getDelta() 的真实帧时长（不是 frameCost 探针）
   - 45 帧滚动中位数，避免单帧卡顿误判
   - 预算 30 fps（33.3 ms）：>1.15× 降 0.05，<0.85× 升 0.05
   - 每 0.5 s 最多一步；反向调整前必须有 4 次连续的反向样本（防抖）
   - 上下限来自 quality.js 的 preset.scale（low 0.60、high 0.75）
   ============================================================ */
const FRAME_BUDGET_MS = 1000 / 30;
const SCALE_STEP = 0.05;
const SCALE_SAMPLES = 45;
const frameSamples = new Float64Array(SCALE_SAMPLES);
const frameSorted = new Float64Array(SCALE_SAMPLES);
let frameSampleCount = 0;
let frameSampleAt = 0;
let renderScale = 1;          // 当前缩放（1 = 档位允许的原始像素比）
let basePixelRatio = 1;       // 档位允许的像素比上限
let adaptEnabled = true;      // false = 冻结自适应分辨率/自动降档（截图 / 基准测试用）
let lastScaleDir = 0;         // 上一次调整方向：-1 降、+1 升
let reverseRun = 0;           // 反向样本计数
let lastScaleStepAt = 0;

function pushFrameTime(ms) {
  frameSamples[frameSampleAt] = ms;
  frameSampleAt = (frameSampleAt + 1) % SCALE_SAMPLES;
  if (frameSampleCount < SCALE_SAMPLES) frameSampleCount++;
}

/** 45 帧中位数：复用缓冲 + 插入排序（45 个元素，无分配） */
function frameMedian() {
  const n = frameSampleCount;
  if (!n) return 0;
  const a = frameSorted;
  for (let i = 0; i < n; i++) a[i] = frameSamples[i];
  for (let i = 1; i < n; i++) {
    const v = a[i];
    let j = i - 1;
    while (j >= 0 && a[j] > v) { a[j + 1] = a[j]; j--; }
    a[j + 1] = v;
  }
  return a[n >> 1];
}

function updateScaleLabel() {
  const el = document.getElementById('set-scale');
  if (!el) return;
  const pct = Math.round(renderScale * 100);
  const dpr = Math.round(basePixelRatio * renderScale * 100) / 100;
  el.textContent = `${pct}% · DPR ${dpr}`;
}

/** 把当前缩放应用到渲染器与后处理链（画布 CSS 尺寸保持不变） */
function applyRenderScale() {
  const preset = QUALITY_PRESETS[settings.quality] || QUALITY_PRESETS.low;
  basePixelRatio = Math.min(window.devicePixelRatio || 1, preset.pixelRatio);
  const dpr = basePixelRatio * renderScale;
  renderer.setPixelRatio(dpr);
  // EffectComposer 自己缓存 pixelRatio：必须同步，否则降分辨率只对主渲染生效
  composer.setPixelRatio(dpr);
  composer.setSize(window.innerWidth || 1280, window.innerHeight || 720);
  updateScaleLabel();
}

/** 暂停面板的画质行里显示当前渲染缩放（DOM 由这里注入，不改 index.html） */
function ensureScaleLabel() {
  if (document.getElementById('set-scale')) { updateScaleLabel(); return; }
  const group = document.getElementById('set-quality');
  if (!group || !group.parentElement) return;
  const el = document.createElement('span');
  el.className = 'set-val';
  el.id = 'set-scale';
  group.parentElement.appendChild(el);
  updateScaleLabel();
}

/** 每帧调用：维护 45 帧中位数并按预算调整渲染缩放 */
function adaptResolution(frameDtMs) {
  if (!adaptEnabled) return;
  // 后台标签页的 rAF 节流（~1 s/帧）和切回页面时的长帧不代表 GPU 能力
  if (document.hidden || !(frameDtMs > 0) || frameDtMs > 200) return;
  pushFrameTime(frameDtMs);
  if (frameSampleCount < SCALE_SAMPLES) return;

  const preset = QUALITY_PRESETS[settings.quality] || QUALITY_PRESETS.low;
  const minScale = preset.scale ? preset.scale.min : 0.60;
  const med = frameMedian();
  let want = 0;
  if (med > FRAME_BUDGET_MS * 1.15) want = -1;
  else if (med < FRAME_BUDGET_MS * 0.85) want = 1;
  if (want === 0) { reverseRun = 0; return; }

  // 同向继续；反向必须先攒够 4 个反向样本，杜绝在阈值附近来回抖
  if (lastScaleDir !== 0 && want !== lastScaleDir) {
    if (++reverseRun < 4) return;
  } else {
    reverseRun = 0;
  }

  const nowMs = performance.now();
  if (nowMs - lastScaleStepAt < 500) return;
  const next = clamp(Math.round((renderScale + want * SCALE_STEP) * 100) / 100, minScale, 1);
  if (next === renderScale) { lastScaleDir = want; return; }
  renderScale = next;
  lastScaleDir = want;
  lastScaleStepAt = nowMs;
  reverseRun = 0;
  applyRenderScale();
}

function cycleCamPreset() {
  settings.camPreset = (settings.camPreset + 1) % CAM_PRESETS.length;
  try { localStorage.setItem('gta-cq.campreset', String(settings.camPreset)); } catch { /* 忽略 */ }
  Audio?.sfx('ui');
  const names = ['近景', '标准', '远景'];
  showToast(`镜头：${names[settings.camPreset]}`, `${CAM_PRESETS[settings.camPreset].dist.toFixed(1)}m`);
}

/** 暂停面板里的画质切换：有全局钩子就交给它，否则只存偏好 */
function applyQuality(level) {
  if (!QUALITY_PRESETS[level]) return;
  applyQualityTier(level);
  showToast('画质已设置', level === 'low' ? '低' : level === 'medium' ? '中' : '高');
}

/** 暂停面板控件回读当前设置（打开面板时调用，避免显示过期值） */
function syncSettingsUI() {
  for (const b of UI.pause?.querySelectorAll('#set-quality .chip') || []) {
    b.classList.toggle('on', b.dataset.level === settings.quality);
  }
  const sens = document.getElementById('set-sens');
  const sensVal = document.getElementById('set-sens-val');
  if (sens) sens.value = String(settings.sens);
  if (sensVal) sensVal.textContent = settings.sens.toFixed(2);
  const inv = document.getElementById('set-invert');
  if (inv) inv.checked = settings.invertY;
  ensureScaleLabel();
}

/** 存档里的设置（画质 / 灵敏度 / Y 轴反转）灌回内存与面板 */
function restoreSavedSettings() {
  const s = G.savedSettings;
  if (!s) return;
  if (s.quality && QUALITY_PRESETS[s.quality] && s.quality !== settings.quality) {
    applyQualityTier(s.quality);
  }
  if (Number.isFinite(Number(s.sens))) settings.sens = clamp(Number(s.sens), 0.5, 2.0);
  settings.invertY = !!s.invertY;
  syncSettingsUI();
}

function spawnClear(x, z, radius) {
  const cell = worldToCell(x, z);
  if (!isDrivable(cell.cx, cell.cy)) return false;
  for (const box of G.colliders.query(x, z, radius)) {
    if (Math.abs(x - box.x) < box.hw + radius && Math.abs(z - box.z) < box.hd + radius) return false;
  }
  return true;
}

function parkNearRoad(type, origin, offsets, headlights = false) {
  const net = G.roadnet;
  const nearest = net.nearestLane(origin.x, origin.z);
  if (!nearest) return;
  const { x, z, ux, uz } = net.laneProject(nearest.lane, origin.x, origin.z);
  const angle = Math.atan2(uz, ux);
  const spec = VEHICLE_TYPES[type];
  const halfLength = spec.len * 0.5 + 0.12, halfWidth = spec.wid * 0.5 + 0.12;
  const radius = Math.hypot(halfLength, halfWidth);
  for (const forward of offsets) {
    for (const shoulder of [1.8, 0]) {
      const px = x + ux * forward - uz * shoulder;
      const pz = z + uz * forward + ux * shoulder;
      const cell = worldToCell(px, pz);
      if (!isDrivable(cell.cx, cell.cy) || Math.hypot(px - origin.x, pz - origin.z) > 28) continue;
      const y = surfaceHeightAt(px, pz);
      if (G.colliders.query(px, pz, radius).some((box) => y < box.h && obbVsAABB(px, pz, halfLength, halfWidth, angle, box))) continue;
      if (G.vehicles.some((v) => Math.hypot(px - v.x, pz - v.z) < 4.6)) continue;
      const v = createVehicle(type, px, pz, angle, { y, headlights, occupants: 0 });
      v.parked = true;
      G.vehicles.push(v);
      return;
    }
  }
}

function seedParkedVehicles() {
  // 把两辆车停在教学单的交车圈外，抢车后还要开回十八梯。
  const approach = [15, 21, -18, 18, -24, 24];
  parkNearRoad('sports', spawnPoint, approach, true);
  parkNearRoad('moto', spawnPoint, approach, true);
  const curb = [5.5, -5.5, 10, -10, 15, -15];
  for (const [id, type] of [['club', 'muscle'], ['studio', 'suv'], ['hospital', 'ambulance']]) {
    const landmark = LANDMARKS.find((point) => point.id === id);
    if (landmark) parkNearRoad(type, landmark, curb);
  }
}

function buildWorld() {
  const map = initMap();
  /* 资产清单：异步读取，绝不阻塞建城；缺失时只有一条警告，全部走程序生成几何 */
  const assetsReady = loadManifest('assets/manifest.json');
  player = createPlayer();
  G.player = player;
  player.angle = Math.PI;
  player.aimAngle = Math.PI;
  placePlayer(player, START_WORLD.x, START_WORLD.z);

  city = buildCity(scene, map, { quality: 'high', playerPos: player, deferChunks: true });
  G.city = city;

  // 建城后报一次资产状态（清单为空时 loaded=0，不影响任何构建步骤）
  assetsReady.then(() => console.log('[assets] 资产状态', assetStatus()));

  /* 路网图（节点 / 路段 / 寻路）：追捕驾驶与交通 AI 共用同一张图 */
  G.roadnet = buildRoadNetwork(map);

  // 喷漆店 + 街道道具：墙与道具的碰撞盒一并进城市碰撞索引（必须在建索引时汇总）
  const paintColliders = initPaint(scene);
  const baseColliders = city.colliders.concat(paintColliders);
  const propColliders = buildStreetProps(scene, map, baseColliders) || [];
  G.colliders = buildColliderIndex(baseColliders.concat(propColliders));

  initCombat(scene);
  initOccupants(scene);
  initAtmosphere(scene);
  // 接地阴影：车 + 行人各一层 InstancedMesh（最多 2 次 draw call）
  contactShadows = createContactShadows(scene, { tier: settings.quality });
  // 路灯地面光池：夜间 1 次 draw call（贴片假光，不新增真实光源）
  lightPools = createLightPools(scene, city.lampSpots);
  initStreet(scene);
  initJobs(scene);
  initPickups(scene, map);
  initEconomy(saveGame);
  scene.add(player.obj);

  // 出生点：十八梯街口（OSM 真实锚点，道路旁）
  let px = START_WORLD.x, pz = START_WORLD.z;
  if (!spawnClear(px, pz, 1.4)) {
    outer:
    for (let r = 2; r <= 24; r += 2) {
      for (let a = 0; a < 16; a++) {
        const ang = (a / 16) * Math.PI * 2;
        const nx = START_WORLD.x + Math.cos(ang) * r;
        const nz = START_WORLD.z + Math.sin(ang) * r;
        if (spawnClear(nx, nz, 1.4)) { px = nx; pz = nz; break outer; }
      }
    }
  }
  placePlayer(player, px, pz);
  spawnPoint = { x: px, z: pz };

  seedParkedVehicles();

  buildMinimapBase(map, city);
  seedStreetCash(24);

  G.ammo.pistol = 24;
  G.ammo.smg = 60;
  G.ammo.shotgun = 12;
  G.ammo.rifle = 0;
  G.ammo.sniper = 0;
  G.money = 300;
  G.stats = { pedsHit: 0, carsStolen: 0, jobs: 0 };
}

/* ============================================================
   相机
   ============================================================ */
function updateCamera(dt) {
  if (!player) return;

  const vehicle = player.inVehicle;
  const pose = vehicle ? (vehicle.mesh?.position || vehicle) : player.obj.position;
  const tx = pose.x, ty = pose.y, tz = pose.z;

  // 指针锁定（默认）或未锁定时按住右键拖动，鼠标直接转视角
  const locked = document.pointerLockElement === canvas;
  if (locked || (!locked && mouseLook)) {
    const base = locked ? (player.ads ? 0.0017 : 0.0026) : 0.0042;
    const sens = base * (settings.sens || 1);
    const yMul = settings.invertY ? -1 : 1;
    camYaw -= Input.mouse.dx * sens;
    camPitch = clamp(camPitch + Input.mouse.dy * sens * 0.62 * yMul, -0.14, 0.72);
    if (Math.abs(Input.mouse.dx) > 0 || Math.abs(Input.mouse.dy) > 0) camAutoHold = 1.3;
  }
  // 防御：任何异常输入都不该让相机变成 NaN —— NaN 会让整屏一直黑到重开
  if (!Number.isFinite(camYaw)) camYaw = 0;
  if (!Number.isFinite(camPitch)) camPitch = 0.2;

  camAutoHold = Math.max(0, camAutoHold - dt);
  if (G.mode === 'wasted') {
    camYaw += dt * 0.42;
    camPitch = damp(camPitch, 0.54, 1.8, dt);
  } else if (player.inVehicle) {
    if (camAutoHold <= 0) {
      // 混合车头与实际行驶方向，高速漂移时相机自然带出侧滑角度
      const v = player.inVehicle;
      const spd = Math.hypot(v.vx, v.vz);
      const sr = clamp(spd / (v.spec?.maxSpeed || 32), 0, 1);
      const travelAng = spd > 4 ? Math.atan2(v.vz, v.vx) : v.angle;
      const blendAng = v.angle + Math.atan2(Math.sin(travelAng - v.angle), Math.cos(travelAng - v.angle)) * 0.35;
      const desired = -Math.PI / 2 - blendAng;
      camYaw = dampAngle(camYaw, desired, 4.8 + sr * 3.0, dt);
      const slopePitch = clamp(-(v.pitch || 0) * 0.55, -0.10, 0.14);
      camPitch = damp(camPitch, 0.17 + slopePitch, 2.8, dt);
    }
  }

  // 按住 C 查看车后追兵（经典 GTA 后视镜头）
  const rearView = G.mode === 'play' && !!player.inVehicle && Input.down('KeyC');
  const activeYaw = rearView ? (-Math.PI / 2 - player.inVehicle.angle + Math.PI) : camYaw;

  // 开车动态 FOV 速度感 / 步行越肩 ADS 推近
  const inVeh = !!player.inVehicle;
  const ads = G.mode === 'play' && !inVeh && !!player.ads;
  const speedRatio = inVeh ? clamp(Math.abs(player.inVehicle.speed) / (player.inVehicle.spec?.maxSpeed || 34), 0, 1) : 0;
  // 步行时用玩家选的镜头预设；车内保持原有跟随距离（驾驶视角要稳定）
  const preset = CAM_PRESETS[settings.camPreset] || CAM_PRESETS[1];
  const wantDist = G.mode === 'wasted' ? 7.2 : (inVeh ? (6.8 + speedRatio * 1.5) : (ads ? 2.7 : preset.dist));
  const wantHigh = G.mode === 'wasted' ? 2.2 : (inVeh ? 2.45 : (ads ? 1.62 : preset.high));
  const wantShoulder = ads ? 0.62 : 0;
  // 步行冲刺 / 重机加速时给流畅 FOV 推进
  const runRatio = inVeh ? 0 : clamp(Math.hypot(player.vx || 0, player.vz || 0) / 8.2, 0, 1);
  const boostFov = inVeh && player.inVehicle?.boosting ? 4.5 : 0;
  const wantFov = inVeh ? (62 + speedRatio * 14 + boostFov) : (ads ? 48 : 62 + runRatio * 3.5);

  camDistance = damp(camDistance, wantDist, G.mode === 'wasted' ? 2.5 : (ads ? 9 : 5), dt);
  if (camDistCur === undefined) camDistCur = camDistance;
  camHeight = damp(camHeight, wantHigh, ads ? 9 : 5, dt);
  camShoulder = damp(camShoulder, wantShoulder, 10, dt);
  camFov = damp(camFov, wantFov, 7, dt);
  if (Math.abs(camera.fov - camFov) > 0.08) {
    camera.fov = camFov;
    camera.updateProjectionMatrix();
  }

  // 右肩偏移向量（水平向右）
  const shX = Math.cos(activeYaw) * camShoulder;
  const shZ = -Math.sin(activeYaw) * camShoulder;

  // 球坐标：绕玩家一圈，pitch 越小越平视
  const back = camDistance * Math.cos(camPitch);
  const up = camDistance * Math.sin(camPitch);

  const lookY = ty + (inVeh ? 1.8 : (ads ? 1.56 : 1.45));
  cameraAnchor.set(tx, lookY, tz);
  cameraGoal.set(tx + shX + Math.sin(activeYaw) * back, ty + camHeight + up,
    tz + shZ + Math.cos(activeYaw) * back);

  // 镜头震动（开枪后坐 / 撞车 / 爆炸）
  if (G.camShake > 0) {
    const s = G.camShake * 0.35;
    cameraGoal.x += (Math.random() - 0.5) * s;
    cameraGoal.y += (Math.random() - 0.5) * s * 0.7;
    cameraGoal.z += (Math.random() - 0.5) * s;
    G.camShake = Math.max(0, G.camShake - dt * 2.8);
  }

  // 拉近立即生效，障碍移开后再缓动回弹。
  const allowed = camDistance * cameraClearFraction(cameraAnchor, cameraGoal, G.colliders);
  camDistCur = Math.min(allowed, damp(camDistCur, allowed, 3.5, dt));
  camera.position.lerpVectors(cameraAnchor, cameraGoal, camDistCur / camDistance);

  // 看向玩家胸口/车顶稍上方（ADS 带右肩偏移，驾驶转向时轻微前瞻）
  const lookAhead = inVeh ? clamp((player.inVehicle.steerCur || 0) * speedRatio * 0.55, -0.65, 0.65) : 0;
  const laX = Math.cos(activeYaw) * lookAhead;
  const laZ = -Math.sin(activeYaw) * lookAhead;
  cameraTarget.set(tx + shX + laX, lookY, tz + shZ + laZ);
  if (camera.position.distanceToSquared(cameraTarget) < 1e-5) {
    cameraTarget.x -= Math.sin(activeYaw);
    cameraTarget.z -= Math.cos(activeYaw);
  }
  camera.lookAt(cameraTarget);
  return !inVeh && (camera.position.x - tx) ** 2 + (camera.position.z - tz) ** 2 < 0.68 ** 2;
}

/* ============================================================
   战斗回调
   ============================================================ */
const combatCtx = {
  audio: Audio,
  onShoot: (muzzle, dir, dmg, range) => {
    spawnBullet(muzzle.x, muzzle.y, muzzle.z, dir.x, dir.y, dir.z, dmg, range, true, player);
    for (const npc of G.npcs) {
      if (npc.dead) continue;
      if (Math.hypot(npc.x - player.x, npc.z - player.z) < 26) {
        npc.state = 'flee';
        npc.panicTimer = 7;
      }
    }
    panicTrafficNear(muzzle.x, muzzle.z, 30);
  },
  /* 扣一次扳机只报一次案（霰弹的 7 颗弹丸不叠加） */
  onShotFired: (x, z) => { reportCrime('gunshot', x, z); },
  onMelee: (p, w, heavy) => {
    const fx = Math.sin(p.angle), fz = Math.cos(p.angle);
    let best = null, bestScore = 99;
    for (const npc of G.npcs) {
      if (npc.dead) continue;
      const dx = npc.x - p.x, dz = npc.z - p.z;
      const d = Math.hypot(dx, dz);
      if (d > 3.0) continue;
      const dot = d > 0.05 ? (dx * fx + dz * fz) / d : 1;
      if (dot < 0.2) continue;
      const score = d - dot * 0.8;
      if (score < bestScore) { bestScore = score; best = npc; }
    }
    if (best) {
      damageNpc(best, heavy ? Math.round(w.dmg * 1.45) : w.dmg, fx, fz);
      G.stats.pedsHit = (G.stats.pedsHit || 0) + 1;
      G.hitMarker = heavy ? 0.16 : 0.10;
      G.camShake = Math.max(G.camShake || 0, heavy ? 0.16 : 0.08);
      if (!best.dead && best.isCop) reportCrime('copHit', best.x, best.z);
    }
  },
  onEnterVehicle: (v) => {
    if (boardVehicle(player, v)) G.stats.carsStolen++;
  },
  onReloadRequest: () => {
    for (const pk of G.pickups) {
      if (!pk.kind || pk.taken) continue;
      if (pk.kind === 'ammo' && Math.hypot(pk.x - player.x, pk.z - player.z) < 2.6) {
        G.ammo.pistol = Math.min(AMMO_CEIL.pistol, (G.ammo.pistol || 0) + 30);
        G.ammo.smg = Math.min(AMMO_CEIL.smg, (G.ammo.smg || 0) + 60);
        G.ammo.shotgun = Math.min(AMMO_CEIL.shotgun, (G.ammo.shotgun || 0) + 8);
        G.ammo.rifle = Math.min(AMMO_CEIL.rifle, (G.ammo.rifle || 0) + 30);
        G.ammo.sniper = Math.min(AMMO_CEIL.sniper, (G.ammo.sniper || 0) + 4);
        pk.taken = true;
        if (pk.mesh) pk.mesh.visible = false;
        Audio?.sfx('pickup');
        showToast('弹药补给', '+ 手枪30 / 冲锋60 / 霰弹8 / 步枪30');
        return;
      }
    }
    showHint('附近没有弹药');
  },
  onDeath: () => startWasted('wasted', '你被放倒了', '巡逻车从你身边开过去，没有人下车。'),
};

/* 伤害来源、方位提示与命中点交给 damagePlayer */
G.onPlayerDamaged = (dmg, src, hx, hz) => {
  combatCtx.hitX = hx;
  combatCtx.hitZ = hz;
  if (Number.isFinite(hx) && Number.isFinite(hz)) {
    G.hitIndicator = { x: hx, z: hz, t: 0.85, max: 0.85 };
  }
  damagePlayer(player, dmg, combatCtx, src);
};
G.onReachMarker = (ch) => onReachMarker(ch);
G.onNpcKilled = (npc) => {
  G.killMarker = 0.24;
  if (G.activity?.kind === 'rampage') G.rampageKills = (G.rampageKills || 0) + 1;
  if (Math.random() < 0.7) dropCash(npc.x, npc.z, 20 + Math.floor(Math.random() * 65));
};
/* 载具炸毁前强制弹出幸存玩家，防止玩家隐身卡死在残骸内 */
G.ejectBurningPlayer = (v) => {
  if (!v || !player) return;
  if (v.driver !== 'player' && player.inVehicle !== v) return;
  const side = (v.wid || 2) * 0.5 + 1.15;
  const a = v.angle || 0;
  const clearSpot = (px, pz) => {
    if (!G.colliders) return true;
    for (const b of G.colliders.query(px, pz, 0.55)) {
      if (px > b.x - b.hw - 0.45 && px < b.x + b.hw + 0.45 &&
          pz > b.z - b.hd - 0.45 && pz < b.z + b.hd + 0.45) return false;
    }
    return true;
  };
  let ex = v.x + Math.sin(a) * side, ez = v.z - Math.cos(a) * side;
  if (!clearSpot(ex, ez)) {
    ex = v.x - Math.sin(a) * side; ez = v.z + Math.cos(a) * side;
    if (!clearSpot(ex, ez)) {
      const back = (v.len || 4.4) * 0.5 + 1.15;
      ex = v.x - Math.cos(a) * back; ez = v.z - Math.sin(a) * back;
    }
  }
  v.driver = null;
  v.throttle = 0;
  v.steer = 0;
  v.handbrake = false;
  player.inVehicle = null;
  G.inVehicle = null;
  player.entering = null;
  player.obj.visible = true;
  player.angle = Math.atan2(ex - v.x, ez - v.z);
  placePlayer(player, ex, ez);
  renderMotion.clear();
  player.vx = (ex - v.x) * 2.8;
  player.vz = (ez - v.z) * 2.8;
  player.vy = 3.2;
  player.grounded = false;
  Audio?.stopRadio();
  Audio?.setEngine(false);
};

/* ============================================================
   慢镜头倒地 / 被捕序列 -> 医院 / 警局结算
   ============================================================ */
function startWasted(kind, title, line) {
  if (G.mode === 'wasted' || G.mode === 'result') return;
  // 死亡 / 被捕结束副业；布局面板前先松开鼠标（结算按钮得点得到）
  stopActivity();
  releasePointerLock();
  G.mode = 'wasted';
  G.wasted = { kind, title, line, t: 0, dur: 2.35 };
  G.hitIndicator = null;
  player.entering = null;
  Audio?.setEngine(false);
  Audio?.setSiren(false);
  Audio?.stopRadio();
  if (UI.wastedBanner) {
    UI.wastedBanner.classList.toggle('busted', kind === 'busted');
    if (UI.wastedMain) UI.wastedMain.textContent = kind === 'busted' ? 'BUSTED' : 'WASTED';
    if (UI.wastedSub) UI.wastedSub.textContent = title;
    UI.wastedBanner.classList.remove('hidden');
  }
}

/** 结算面板的共用骨架：扣钱 → 复活 → 清通缉 → 回到游戏 */
function respawnAfter(title, line, kind, fee, placeKind) {
  if (G.mode === 'result') return;
  G.mode = 'result';
  G.wasted = null;
  UI.wastedBanner?.classList.add('hidden');
  Audio?.setEngine(false);
  Audio?.setSiren(false);

  const broke = Math.max(0, G.money - fee);
  // 任务进行中阵亡 / 被捕：标记重试检查点，回简报重接
  const inMission = !!G.mission && !G.mission.done;
  if (inMission) G.pendingRetry = 'checkpoint';

  showResult(title, `<p>${line}</p>
    <p style="margin-top:12px">${kind === 'busted'
      ? '他们把你带进分局，登记、按手印，收走了你身上的现金和枪。'
      : '医院把你捞回来了，账单记在你头上。'}</p>
    <p class="reward" style="margin-top:18px">− ${formatMoney(fee)}</p>`, () => {
    UI.result.classList.add('hidden');
    G.money = broke;
    clearWanted();
    clearPursuit();
    detachVehicle();          // 残骸 / 旧车不能继续挂着 driver==='player'
    G.arrestTimer = 0;
    const lm = LANDMARKS.find((l) => l.kind === placeKind);
    const w = lm ? { x: lm.x, z: lm.z } : { x: START_WORLD.x, z: START_WORLD.z };
    revivePlayer(player, w.x + 4, w.z + 4);
    G.mode = 'play';
    saveGame();
    /* 任务中阵亡 / 被捕：不静默回简报，直接落「搞砸了」面板
       （从检查点重试 / 重新开始本单 / 放弃），G.mission 与检查点都还留着。 */
    if (G.pendingRetry === 'checkpoint') {
      G.pendingRetry = null;
      if (G.mission && !G.mission.done) {
        G.lastFailReason = kind === 'busted' ? '你被带进了分局。这单黄了。' : '你被放倒了。这单黄了。';
        missionFailed();
      }
    }
  });
}

/** 被打死：只扣医疗费，弹药与武器保留，医院门口醒来 */
function wasted(title, line) {
  const fee = Math.min(Math.floor(G.money * 0.05), 5000);
  respawnAfter(title, line, 'wasted', fee, 'hospital');
}

/** 被捕：扣更多保释金，弹药清空、武器收回，公安分局门口醒来 */
function busted(title, line) {
  const fee = Math.min(Math.floor(G.money * 0.10), 5000);
  for (const k of Object.keys(G.ammo)) G.ammo[k] = 0;
  player.weapon = 'fists';
  setWeapon(player, 'fists');
  respawnAfter(title, line, 'busted', fee, 'police');
}

/* ============================================================
   对话
   ============================================================ */
let dialogueQueue = [];
let dialogueIndex = 0;
let onDialogueEnd = null;
let cutsceneT = 0;
let cutsceneSkip = false;
/* 过场镜头：一整段对白只用两个机位（开场 + 收尾），中途不跟着每句跳 */
let cutSceneHalf = 0;      // 0 = 开场机位，1 = 收尾机位
let cutMidpoint = 0;       // 切到收尾机位的那一句

const CUT_MIN = 1.5;        // 每句最少停留
function lineDuration(line) {
  return Math.max(CUT_MIN, 0.9 + (line.text?.length || 0) * 0.085);
}

function showDialogue(lines, done) {
  if (!lines || !lines.length) { done?.(); return; }
  dialogueQueue = lines.slice();
  dialogueIndex = 0;
  onDialogueEnd = done ?? null;
  cutsceneT = 0;
  cutsceneSkip = false;
  // 开场机位放在前半段，收尾机位在后半段：两句以上才真的有一次切换
  cutSceneHalf = 0;
  cutMidpoint = Math.max(1, Math.ceil(dialogueQueue.length / 2));
  G.mode = 'cutscene';
  releasePointerLock();
  Audio?.setEngine(false);
  Audio?.setSiren(false);
  Audio?.stopRadio();
  UI.cutscene?.classList.add('on');
  UI.hud?.classList.add('hidden');      // 过场里没有 HUD（GTA 的做法）
  Audio?.sfx('wave');
  renderDialogueLine();
  updateCutsceneCamera(0.016);
}

function renderDialogueLine() {
  const line = dialogueQueue[dialogueIndex];
  if (!line || !UI.cutscene) return;
  const who = UI.cutscene.querySelector('.who');
  const body = UI.cutscene.querySelector('.line');
  // 旁白（无说话人）不该留下一个空的名牌占位
  if (who) {
    const name = line.who || '';
    who.textContent = name;
    who.classList.toggle('empty', !name);
  }
  if (body) body.textContent = line.text || '';
  // 每句轻微淡入
  const sub = UI.cutscene.querySelector('.sub');
  if (sub) {
    sub.style.transition = 'none';
    sub.style.opacity = '0';
    requestAnimationFrame(() => {
      sub.style.transition = 'opacity .28s ease';
      sub.style.opacity = '1';
    });
  }
}

function advanceDialogue() {
  dialogueIndex++;
  cutsceneT = 0;
  if (dialogueIndex >= dialogueQueue.length) { endCutscene(); return; }
  // 一整段只用两个机位：走到中点才换一次，之后不再变
  if (cutSceneHalf === 0 && dialogueIndex >= cutMidpoint) cutSceneHalf = 1;
  renderDialogueLine();
}

function endCutscene() {
  UI.cutscene?.classList.remove('on');
  UI.hud?.classList.remove('hidden');
  const cb = onDialogueEnd;
  onDialogueEnd = null;
  dialogueQueue = [];
  G.mode = 'play';
  // 过场里静音了车载电台，回到街上按「只在车内播放」复位
  if (player?.inVehicle) Audio?.startRadio(G.radioIndex);
  if (cb) cb();
}

/** 过场镜头：一整段对白两个机位（开场 / 收尾），各自做碰撞避让 */
let cutAngle = 0;
function updateCutsceneCamera(dt) {
  cutAngle += dt * 0.12;
  const px = player.x, pz = player.z;
  const py = player.y;
  // 只有两个机位：0 开场（中景越肩），1 收尾（更近的低角度）
  const shot = cutSceneHalf;
  const rWant = shot === 1 ? 2.9 : 3.9;
  const yawOff = shot === 1 ? -1.4 : 2.1;
  const camYOff = shot === 1 ? 1.72 : 1.56;
  const lookYOff = shot === 1 ? 1.24 : 1.05;
  const dirX = Math.sin(cutAngle + yawOff);
  const dirZ = Math.cos(cutAngle + yawOff);
  cameraAnchor.set(px, py + lookYOff, pz);
  cameraGoal.set(px + dirX * rWant, py + camYOff, pz + dirZ * rWant);
  const fraction = cameraClearFraction(cameraAnchor, cameraGoal, G.colliders);
  camera.position.lerpVectors(cameraAnchor, cameraGoal, fraction);
  camera.lookAt(px - dirX * 0.01, py + lookYOff, pz - dirZ * 0.01);
}

/** 每帧推进过场（在 loop 里调用） */
function tickCutscene(dt) {
  if (G.mode !== 'cutscene') return;
  updateCutsceneCamera(dt);
  cutsceneT += dt;
  const line = dialogueQueue[dialogueIndex];
  if (!line) { endCutscene(); return; }
  if (cutsceneSkip || cutsceneT >= lineDuration(line)) {
    cutsceneSkip = false;
    advanceDialogue();
  }
}


/* ============================================================
   任务（工作）
   ============================================================ */
/* 电台解锁：5 号台在 chapterIndex >= unlockChapter（2）后才会被 Q 循环到；
   G.radioUnlocked 是存档里的兼容标记（老档在进入第 3 单时置位）。 */
function stationUnlocked(st) {
  if (!st || !st.locked) return true;
  if (G.radioUnlocked) return true;
  return Number.isFinite(st.unlockChapter) ? G.chapterIndex >= st.unlockChapter : false;
}

function startChapter(index) {
  const ch = CHAPTERS[index];
  if (!ch) { finishGame(); return; }
  G.chapterIndex = index;
  // 第 3 单开始：锁定频率解除
  if (index >= 2) G.radioUnlocked = true;
  if (briefTimer) { clearTimeout(briefTimer); briefTimer = null; }
  G.pendingRetry = null;
  G.lastFailReason = '';
  G.markerLock = false;
  // 副业/上一单的残余目标都不能带进新章
  stopActivity();
  clearObjective();
  jobsClearMarker();
  G.mission = null;
  G.currentObjective = null;
  G.pendingChapter = null;

  // 关掉可能还开着的面板
  UI.brief.classList.add('hidden');
  UI.result.classList.add('hidden');
  UI.interlude.classList.add('hidden');
  UI.ending.classList.add('hidden');
  UI.choice.classList.add('hidden');
  UI.cutscene?.classList.remove('on');
  releasePointerLock();

  // 不自动开始：在街上放一个黄圈，开车进去才接活
  setMissionMarker(ch);
  G.mode = 'play';
  saveGame();
  if (player.inVehicle) Audio?.startRadio(G.radioIndex);
  else Audio?.stopRadio();
  showToast(`第 ${CHAPTER_LABELS[index] ?? index + 1} 单 · ${ch.title}`, '开车进黄圈接活');
}

/** 玩家开进黄圈 → 过场 → 简报 */
let briefTimer = null;
function onReachMarker(ch) {
  G.pendingChapter = ch;
  G.mode = 'interlude';
  releasePointerLock();
  Audio?.setEngine(false);
  Audio?.setSiren(false);
  Audio?.stopRadio();
  Input.keys.clear();
  UI.interlude.classList.remove('hidden');
  UI.chapterNum.textContent = chapterLabel(ch.index);
  UI.chapterTitle.textContent = ch.title;
  UI.chapterSub.textContent = ch.subtitle;
  Audio?.sfx('ui');

  if (briefTimer) clearTimeout(briefTimer);
  briefTimer = setTimeout(() => {
    briefTimer = null;
    // 先把过场卡收掉：即便模式变了也不能留一张盖住屏幕的卡
    UI.interlude.classList.add('hidden');
    if (G.mode !== 'interlude') return;
    G.mode = 'brief';
    UI.brief.classList.remove('hidden');
    UI.briefChapter.textContent = chapterLabel(ch.index);
    UI.briefTitle.textContent = ch.title;
    UI.briefText.textContent = ch.brief;
    UI.briefObj.innerHTML = ch.objectives.map((o) => `<li>${o.label}</li>`).join('');
    if (UI.briefReward) UI.briefReward.textContent = formatMoney(ch.reward);
  }, 1500);
}

/** 章节序号文案：0 = 序（教学），1..7 = 一..七 */
function chapterLabel(index) {
  const zh = CHAPTER_LABELS[index];
  return `第 ${zh ?? index} 单`;
}

/** Esc：暂不接活，把黄圈放回街上（简报/过场卡不能变成死路） */
function cancelBriefing() {
  if (briefTimer) { clearTimeout(briefTimer); briefTimer = null; }
  UI.brief.classList.add('hidden');
  UI.interlude.classList.add('hidden');
  const ch = G.pendingChapter;
  G.pendingChapter = null;
  G.mission = null;
  G.currentObjective = null;
  G.markerLock = false;
  G.mode = 'play';
  const cur = CHAPTERS[G.chapterIndex];
  if (cur) setMissionMarker(cur);
  if (ch) showToast('暂不接活', `${ch.title} · 黄圈还在街上`);
}

function acceptBrief() {
  if (G.mode !== 'brief') return;      // 双击 / 键盘重复只接一次
  if (briefTimer) { clearTimeout(briefTimer); briefTimer = null; }
  const ch = G.pendingChapter || CHAPTERS[G.chapterIndex];
  if (!ch) { G.mode = 'play'; return; }
  G.markerLock = false;
  UI.brief.classList.add('hidden');
  stopActivity();
  G.mission = { chapter: ch, index: ch.index, step: 0, timer: 0, done: false, checkpoint: null };
  G.currentObjective = null;
  showDialogue(ch.dialogueIn, () => {
    G.mode = 'play';
    beginObjective();
  });
}

function beginObjective() {
  const m = G.mission;
  if (!m) return;
  const obj = m.chapter.objectives[m.step];
  if (!obj) { completeChapter(); return; }

  G.currentObjective = jobsBeginObjective(obj);
  G.currentObjective.label = obj.label;
  UI.objTitle.textContent = m.chapter.title;
  UI.objText.textContent = obj.label;
  // 目标已就位 → 抓一次检查点（重试时从这里重放，而不是退回本单开头）
  captureCheckpoint(m.step);
}

function updateMission(dt) {
  const m = G.mission;
  if (!m || m.done || G.mode !== 'play' || !G.currentObjective) return;
  const res = jobsUpdateObjective(G.currentObjective, dt);
  UI.objText.textContent = jobsObjectiveText(G.currentObjective);
  if (res === 'done') nextObjective();
  else if (res === 'fail') missionFailed();
}

function nextObjective() {
  const m = G.mission;
  if (!m) return;
  m.step++;
  G.currentObjective = null;
  Audio?.sfx('ui');
  if (m.step >= m.chapter.objectives.length) { completeChapter(); return; }
  // beginObjective 自己会抓检查点，这里不重复落盘
  beginObjective();
}

/** 从面板/选项回到 play 时恢复鼠标锁定（必须在用户手势里调用） */
function requestGameLock() {
  if (G.mode !== 'play' || document.pointerLockElement === canvas) return;
  try {
    const p = canvas.requestPointerLock?.();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* 受限上下文忽略 */ }
}

function presentChoice(spec, done) {
  if (!spec || !UI.choice) { done?.(); return; }
  const options = Array.isArray(spec.options) ? spec.options : [];
  if (!options.length) { done?.(); return; }
  G.mode = 'choice';
  releasePointerLock();
  const promptEl = UI.choice.querySelector('.choice-prompt');
  const optsEl = UI.choice.querySelector('.choice-options');
  if (promptEl) promptEl.textContent = spec.prompt || '';
  if (optsEl) {
    optsEl.innerHTML = '';
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'choice-opt';
      btn.innerHTML = `<span class="co-label">${opt.label}</span><span class="co-sub">${opt.sub || ''}</span>`;
      btn.onclick = () => {
        btn.onclick = null;              // 一次选择只生效一次
        G.choices = G.choices || {};
        G.choices[spec.key] = opt.id;
        const eff = opt.effect || {};
        if (eff.expose) G.choices.expose = (G.choices.expose || 0) + eff.expose;
        if (eff.heat) raiseStars(1);
        if (eff.toast) showToast(eff.toast[0], eff.toast[1], 3.2);
        Audio?.sfx('ui');
        UI.choice.classList.add('hidden');
        G.mode = 'play';
        done?.();
        requestGameLock();
      };
      optsEl.appendChild(btn);
    }
  }
  UI.choice.classList.remove('hidden');
}

function completeChapter() {
  const m = G.mission;
  if (!m || m.done) return;
  m.done = true;
  const ch = m.chapter;
  G.money += ch.reward;
  G.stats.jobs++;
  clearObjective();
  G.currentObjective = null;
  clearCheckpoint();

  /* 进度在这个瞬间就推进并落盘：此时读档不会重复领本单的报酬 */
  const nextIndex = ch.index === 0 ? FIRST_CHAPTER : ch.index + 1;
  const finished = nextIndex >= CHAPTERS.length;
  G.chapterIndex = finished ? CHAPTERS.length : nextIndex;
  G.mode = 'result';
  saveGame();
  Audio?.sfx('mission_pass');

  showResult('活儿干完了', `<p><b>${ch.title}</b></p>
    <p style="margin-top:12px">${ch.brief.split('。')[0]}。</p>
    <p class="reward" style="margin-top:20px">+ ${formatMoney(ch.reward)}</p>`, 'ok', () => {
    UI.result.classList.add('hidden');
    showDialogue(ch.dialogueOut, () => {
      const proceed = () => {
        G.mode = 'play';
        G.mission = null;
        // 教学单（ch0）完成后进入第一单，之后按序号往下走，最后一单通关
        if (ch.index === 0) G.tutorialDone = true;
        if (finished) finishGame();
        else startChapter(nextIndex);
      };
      if (ch.choiceAfter) presentChoice(ch.choiceAfter, proceed);
      else proceed();
    });
  });
}

/** 任务失败（护送目标被毁等） */
function missionFailed() {
  const m = G.mission;
  if (!m) return;
  m.done = true;
  clearObjective();
  G.currentObjective = null;
  G.pendingRetry = null;
  G.mode = 'result';
  Audio?.sfx('mission_fail');
  const reason = G.lastFailReason || '目标没了。这单白干。';
  G.lastFailReason = '';
  showResult('搞砸了', `<p>${reason}</p>
    <p style="margin-top:12px">钱没拿到。可以从检查点重来，或者整单重开。</p>`, 'fail');
}

function finishGame() {
  G.chapterIndex = CHAPTERS.length;   // 进度标记：通关后读档留在雾都
  G.mission = null;
  G.currentObjective = null;
  jobsClearMarker();
  G.mode = 'ending';
  releasePointerLock();
  Audio?.setEngine(false);
  Audio?.setSiren(false);
  Audio?.stopRadio();
  UI.hud.classList.add('hidden');
  UI.hud.setAttribute('aria-hidden', 'true');
  saveGame();
  const c = G.choices || {};
  const expose = c.expose || 0;
  let routeName = '人从码头消失';
  let bodyHtml = '';
  if (expose >= 3 || (c.ch5Seal === 'public' && c.ch7Broadcast === 'open')) {
    routeName = '全城都听见了';
    bodyHtml = `
      <p>账本先上了街，塔上又播了一遍。你的名字和周哥的名字写在一起。</p>
      <p style="margin-top:12px">天亮以前，出租车上都在说这单。十八梯的门关上了。陈铎的人在烧车，烧的是认识你的人。</p>
      <p style="margin-top:12px">码头没有你的位子。名字已经收不回来。</p>`;
  } else if (c.ch7Broadcast === 'mesh') {
    routeName = '盘口还在';
    bodyHtml = `
      <p>朝天门塔保不住。账本已经切进江北的地下盘口，收账的人手里都有一份。</p>
      <p style="margin-top:12px">陈铎可以把塔炸了。他炸不掉所有盘口。周哥还在找你，可他得先把那些收账的人找完。</p>`;
  } else {
    routeName = '十八梯不认你';
    bodyHtml = `
      <p>你没在码头把账本扔上街，城没有提前封。最后还是在塔上全城播了。</p>
      <p style="margin-top:12px">周哥的名字在里面。没有提前戒严，十八梯一样不认你。</p>
      <p style="margin-top:12px">车可以留。人最好别回去。</p>`;
  }
  const st = G.stats || {};
  UI.ending.classList.remove('hidden');
  UI.endBody.innerHTML = `${bodyHtml}
    <div class="journey">
      <div class="jr"><span>结局路线</span><b>${routeName}</b></div>
      <div class="jr"><span>完成章节</span><b>${st.jobs ?? CHAPTERS.length} / ${CHAPTERS.length}</b></div>
      <div class="jr"><span>征用载具</span><b>${st.carsStolen ?? 0} 辆</b></div>
      <div class="jr"><span>街头冲突</span><b>${st.pedsHit ?? 0} 次</b></div>
      <div class="jr"><span>账户余款</span><b>${formatMoney(G.money)}</b></div>
    </div>
    <p style="margin-top:16px;color:var(--cyan)">城还在。你可以继续开车、抢、躲，或者重开一档换一条路。</p>`;
  Audio?.stopRadio();
}

/* ============================================================
   结果面板
   ============================================================ */
function showResult(title, html, kind = 'ok', onOk) {
  // 兼容旧签名 showResult(title, html, onOk)：第三参是函数时按 ok 处理
  if (typeof kind === 'function') { onOk = kind; kind = 'ok'; }
  releasePointerLock();
  Audio?.stopRadio();
  UI.resTitle.textContent = title;
  UI.resBody.innerHTML = html;
  UI.result.classList.remove('hidden');

  const okBtn = UI.result.querySelector('[data-act="resok"]');
  const failMenu = UI.result.querySelector('.fail-menu');
  const retryCp = UI.result.querySelector('[data-act="retrycp"]');
  const fail = kind === 'fail';

  okBtn?.classList.toggle('hidden', fail);
  failMenu?.classList.toggle('hidden', !fail);
  if (okBtn) {
    okBtn.onclick = null;               // 先摘掉上一次面板的回调
    if (!fail) {
      okBtn.onclick = () => {
        okBtn.onclick = null;           // 连点只结算一次
        onOk?.();
      };
    }
  }

  if (fail && retryCp) {
    // 没有检查点（例如简报阶段就失败）→ 只能整单重开
    const hasCp = !!G.mission?.checkpoint;
    retryCp.classList.toggle('hidden', !hasCp);
    retryCp.disabled = !hasCp;
  }
}

/* ============================================================
   Toast / 提示
   ============================================================ */
function showToast(text, sub = '', dur = 2.0) {
  jobsToast(text, sub, dur);
}
G.showToast = showToast;

let commTimer = 0;
function showComm(who, text, dur = 4.6) {
  const el = UI.ambient;
  if (!el) return;
  el.innerHTML = who ? `<b class="comm-who">[${who}]</b> ${text}` : text;
  el.classList.add('show');
  commTimer = dur;
}
G.showComm = showComm;

const DISTRICT_LINES = {
  yuzhong: '十八梯。周哥的地盘。车别停在别人的车位上。',
  nanshan_top: '南山。盘山路弯急，夜里翻了没人拖你。',
  chaotianmen: '朝天门。货在码头，枪也在码头。',
  jiangbei: '江北。车多，喷漆店的味比江水重。',
};

let placeTimer = 0;
let lastDistrictId = null;
function showPlace(text, kind = '') {
  const el = UI.placeBanner;
  if (!el) return;
  el.textContent = text;
  el.className = kind ? `${kind} show` : 'show';
  placeTimer = 2.6;
}
G.showPlace = showPlace;

/* ============================================================
   流程
   ============================================================ */
/** 开局/读档的出生点：buildWorld 找到的净空点，重开一局复用 */
let spawnPoint = null;

/** 松开鼠标锁定（进入任何需要点击的界面之前调用） */
function releasePointerLock() {
  if (document.pointerLockElement) document.exitPointerLock?.();
}

/** 把玩家与人车关系彻底摘开：旧车里不能留着 driver==='player' */
function detachVehicle() {
  const v = player?.inVehicle;
  if (v) {
    v.driver = null;
    v.throttle = 0;
    v.steer = 0;
    v.handbrake = false;
    v.brake = 0.35;
  }
  if (player) {
    player.inVehicle = null;
    player.entering = null;
    player.obj.visible = true;
    player.ads = false;
  }
  G.inVehicle = null;
}

/** 所有运行时状态（任务 / 副业 / 通缉 / 计时 / HUD 残影）复位 */
function resetRunState() {
  stopActivity();
  clearObjective();
  jobsClearMarker();
  clearWanted();
  clearPursuit();
  detachVehicle();
  renderMotion.clear();

  if (briefTimer) { clearTimeout(briefTimer); briefTimer = null; }
  G.pendingChapter = null;
  G.pendingRetry = null;
  G.lastFailReason = '';
  G.markerLock = false;
  G.currentObjective = null;
  G.mission = null;
  G.activityText = '';
  G.markers = [];
  G.gpsTarget = null;
  G.blackout = false;
  G.arrestTimer = 0;
  G.rampageKills = 0;
  G.hitMarker = 0;
  G.killMarker = 0;
  G.hitIndicator = null;
  G.camShake = 0;
  G.wasted = null;
  lastDispatchWanted = 0;

  for (const pk of G.pickups) { if (pk && pk.mesh) pk.mesh.visible = false; }
  Input.keys.clear();
  Input.pressed.clear();
  Input.wheel = 0;
  Input.mouse.clicked = false;
  Input.mouse.down = false;
  Input.mouse.rightDown = false;
  Input.mouse.dx = 0;
  Input.mouse.dy = 0;

  /* 计时 / 提示 / 面板残影 */
  commTimer = 0;
  placeTimer = 0;
  moneyPopTimer = 0;
  lastDistrictId = null;
  UI.ambient?.classList.remove('show');
  UI.placeBanner?.classList.remove('show');
  UI.toast?.classList.remove('show');
  UI.hint?.classList.remove('show');
  UI.wastedBanner?.classList.add('hidden');
  UI.result?.classList.add('hidden');
  UI.brief?.classList.add('hidden');
  UI.interlude?.classList.add('hidden');
  UI.choice?.classList.add('hidden');
  UI.ending?.classList.add('hidden');
  UI.mapview?.classList.add('hidden');
  UI.shop?.classList.add('hidden');
  UI.pause?.classList.add('hidden');
  UI.controls?.classList.add('hidden');
  mapReturnMode = null;

  Audio?.setEngine(false);
  Audio?.setSiren(false);
  Audio?.stopRadio();
}

/**
 * 重开一局：把上一局的实体、通缉、经济与任务进度清空。
 * 世界（city / 路网 / 碰撞索引）不重建——只在同一座山上重新开始。
 * 调用方（startGame）已经先跑过 resetRunState()。
 */
function resetRun() {
  /* 实体：先从场景摘掉并释放，再清空数组，否则旧网格会永远留在场上 */
  for (let i = G.npcs.length - 1; i >= 0; i--) disposePed(G.npcs[i]);
  G.npcs.length = 0;
  for (let i = G.vehicles.length - 1; i >= 0; i--) removeVehicle(G.vehicles[i]);
  G.vehicles.length = 0;
  seedParkedVehicles();

  /* 血迹：逻辑表与 40 个实例一起清掉 */
  clearDecals();

  /* 拾取物：上一轮的网格也一并释放，然后按新一局重新铺一遍 */
  for (const pk of G.pickups) {
    const mesh = pk.mesh;
    if (!mesh) continue;
    mesh.parent?.remove(mesh);
    mesh.traverse?.((o) => {
      if (!o.isMesh) return;
      o.geometry?.dispose();
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) m?.dispose();
    });
  }
  G.pickups = [];
  initPickups(scene, G.map);

  /* 玩家：回到出生点、满血、空手 */
  if (spawnPoint) {
    player.angle = Math.PI;
    player.aimAngle = Math.PI;
    placePlayer(player, spawnPoint.x, spawnPoint.z);
  }
  player.recoil = 0;
  player.punchTimer = 0;
  player.aimHoldTimer = 0;
  player.hurtCooldown = 0;
  player.roll = null;
  player.rollCd = 0;
  player.rollVisual = 0;
  player.health = 100;
  player.armor = 0;
  player.alive = true;
  G.ammo.pistol = 24;
  G.ammo.smg = 60;
  G.ammo.shotgun = 12;
  G.ammo.rifle = 0;
  G.ammo.sniper = 0;
  player.weapon = 'fists';
  setWeapon(player, 'fists');

  /* 经济 / 统计 / 剧情进度（章节由调用方设定） */
  G.money = 300;
  G.stats = { pedsHit: 0, carsStolen: 0, jobs: 0, resprays: 0 };
  G.assets = {};
  G.tutorialDone = false;
  G.radioUnlocked = false;
  G.radioIndex = 0;
  G.choices = {};
  G.exposed = 0;
  G.sidequestsDone = 0;
  G.sidequestIds = [];
  G.archiveUnlocked = new Set();
  G.hasWorkerVoices = false;
  G.hasStreetRegister = false;
  G.hasOldLetter = false;
  G.hasRopeRecords = false;
  G.waypoint = null;
  G.savedCheckpoint = null;
  G.pendingRetry = null;
  G.lastFailReason = '';
  G.time = 0;
  G.timeOfDay = 17.6;
}

function startGame(fresh) {
  /* 通缉状态要先留住：resetRunState() 会清空 wanted/heat */
  const savedWanted = fresh ? 0 : clamp(Math.round(G.wanted) || 0, 0, 5);
  const savedHeat = fresh ? 0 : Math.max(0, G.heat || 0);
  resetRunState();
  UI.title.classList.add('hidden');
  UI.hud.classList.remove('hidden');
  UI.hud.setAttribute('aria-hidden', 'false');
  G.mode = 'play';

  if (fresh) {
    resetRun();
    lastDispatchWanted = 0;
    startChapter(0);
  } else {
    const sp = G.savedPlayer;
    if (sp) {
      const cell = worldToCell(sp.x, sp.z);
      if (isDrivable(cell.cx, cell.cy)) placePlayer(player, sp.x, sp.z);
      else if (spawnPoint) placePlayer(player, spawnPoint.x, spawnPoint.z);
      player.health = clamp(sp.health ?? 100, 1, 100);
      player.armor = clamp(sp.armor ?? 0, 0, 100);
      player.alive = true;
      setWeapon(player, sp.weapon || 'fists');
    }

    const cp = G.savedCheckpoint;
    G.savedCheckpoint = null;
    const ch = CHAPTERS[G.chapterIndex];
    if (ch && cp && cp.chapter === G.chapterIndex) {
      /* 存档里有本单的检查点：直接在那一步续上（载具 / 弹药 / 位置一起还原） */
      G.mission = {
        chapter: ch, index: ch.index, step: cp.step,
        timer: 0, done: false, checkpoint: cp,
      };
      jobsClearMarker();
      if (restoreCheckpoint()) {
        G.mode = 'play';
        showToast('继续本单', `从检查点 ${cp.step + 1} 接着干`);
      } else {
        G.mission = null;
        startChapter(G.chapterIndex);
      }
    } else if (G.chapterIndex >= CHAPTERS.length) {
      /* 已经通关：读档后留在雾都自由活动 */
      G.currentObjective = null;
      jobsClearMarker();
      G.mode = 'play';
      showToast('雾都', '故事已通关，接着开车');
    } else {
      startChapter(G.chapterIndex);
    }

    /* 通缉状态跟着存档走：没有 LKP 的星级是坏状态，必须落一个搜索圈 */
    G.wanted = savedWanted;
    if (G.wanted > 0) {
      G.heat = Math.max(savedHeat, STAR_HEAT[G.wanted]);
      setLkp(player.x, player.z, SEARCH_R[G.wanted]);
    } else {
      G.heat = 0;
    }
    lastDispatchWanted = G.wanted;
  }
  Audio?.init();
  // GTA 习惯：车载电台只在车内播放，步行时关闭
  if (player.inVehicle) Audio?.startRadio(G.radioIndex);
  else Audio?.stopRadio();
}

function togglePause() {
  if (G.mode === 'play') {
    G.mode = 'paused';
    UI.pause.classList.remove('hidden');
    syncSettingsUI();
    releasePointerLock();
    Audio?.setEngine(false);
    Audio?.setSiren(false);
    refreshPauseWallet();
  } else if (G.mode === 'paused') {
    G.mode = 'play';
    UI.pause.classList.add('hidden');
  }
}

/** 暂停面板的钱包：现金 / 日进 / 净资产（打开时结算一次产业待收） */
function refreshPauseWallet() {
  accrueAssets();
  if (UI.pauseCash) UI.pauseCash.textContent = formatMoney(G.money);
  if (UI.pauseDaily) UI.pauseDaily.textContent = formatMoney(dailyIncome());
  if (UI.pauseNet) UI.pauseNet.textContent = formatMoney(netWorth());
}

/* ============================================================
   HUD
   ============================================================ */
let lastHudMoney = null;
let lastHudDaily = -1;
let moneyPopTimer = 0;

function updateHUD(dt) {
  if (lastHudMoney === null) lastHudMoney = G.money;
  if (G.money !== lastHudMoney) {
    const delta = G.money - lastHudMoney;
    lastHudMoney = G.money;
    if (delta > 0 && UI.moneyPop) {
      UI.moneyPop.textContent = `+${formatMoney(delta)}`;
      UI.moneyPop.classList.add('show');
      moneyPopTimer = 1.6;
    }
  }
  if (moneyPopTimer > 0) {
    moneyPopTimer -= dt;
    if (moneyPopTimer <= 0) UI.moneyPop?.classList.remove('show');
  }

  UI.money.textContent = formatMoney(G.money);
  // 产业日进：有产业才显示（文案只在数字变化时重写）
  const daily = dailyIncome();
  if (UI.dailyIncome) {
    UI.dailyIncome.classList.toggle('hidden', daily <= 0);
    if (daily !== lastHudDaily && daily > 0) {
      lastHudDaily = daily;
      UI.dailyIncome.innerHTML = `资产 <b>${formatMoney(daily)}</b>/日`;
    }
  }
  UI.health.style.width = `${clamp(player.health, 0, 100)}%`;
  UI.armor.style.width = `${clamp(player.armor, 0, 100)}%`;

  const w = WEAPONS[player.weapon];
  UI.wpName.textContent = w.name;
  UI.wpAmmo.textContent = w.ammo
    ? `${G.ammo[w.ammo] ?? 0} / ${AMMO_CEIL[w.ammo] ?? 100}`
    : '—';

  // 通缉星与雷达脉冲边框
  if (UI.wanted.childElementCount !== 5) UI.wanted.innerHTML = '<i></i>'.repeat(5);
  for (let i = 0; i < 5; i++) UI.wanted.children[i].classList.toggle('on', i < G.wanted);
  UI.radarWrap?.classList.toggle('wanted-pulse', G.wanted > 0);

  const st = RADIO_STATIONS[G.radioIndex] || RADIO_STATIONS[0];
  UI.radioName.textContent = player.inVehicle ? `${st.id} ${st.name}` : '车载电台（上车收听）';

  // 驾驶仪表盘：实时时速 KM/H + 车体耐久条
  if (UI.driveHud) {
    const v = player.inVehicle;
    UI.driveHud.classList.toggle('hidden', !v);
    if (v) {
      if (UI.spdNum) UI.spdNum.textContent = String(Math.round(Math.abs(v.speed) * 3.6));
      const hpPct = clamp((v.hp / Math.max(1, v.maxHp || 100)) * 100, 0, 100);
      if (UI.vhpFill) UI.vhpFill.style.width = `${hpPct}%`;
      UI.vhpBar?.classList.toggle('crit', hpPct < 35);
    }
  }

  // 准星：动态扩散、ADS 收缩、命中闪红、击杀脉冲
  if (UI.crosshair) {
    // 与 player.js updateDriveBy 的武器选择一致：车内只用小枪，没弹时的回退也一致
    const driveByW = player.weapon === 'smg' || player.weapon === 'pistol'
      ? player.weapon
      : (G.ammo.smg > 0 ? 'smg' : G.ammo.pistol > 0 ? 'pistol' : null);
    const showAim = G.mode === 'play' && (
      (!player.inVehicle && player.weapon !== 'fists') ||
      (player.inVehicle && !!driveByW)
    );
    UI.crosshair.classList.toggle('hidden', !showAim);
    const ads = !player.inVehicle && !!player.ads;
    UI.crosshair.classList.toggle('ads', ads);
    UI.crosshair.classList.toggle('kick', player.recoil > 0.35);
    const spdGap = player.inVehicle ? 3.5 : clamp((player.speed || 0) * 0.65, 0, 5);
    const spreadGap = (w.spread || 0) * (ads ? 18 : 34);
    const gap = Math.round(clamp((ads ? 1.5 : 3.0) + spdGap + spreadGap + player.recoil * 6.5, 1.5, 14) * 10) / 10;
    UI.crosshair.style.setProperty('--gap', `${gap}px`);
    if (G.hitMarker > 0) {
      G.hitMarker = Math.max(0, G.hitMarker - dt);
      UI.crosshair.classList.add('hit');
    } else {
      UI.crosshair.classList.remove('hit');
    }
    if (G.killMarker > 0) {
      G.killMarker = Math.max(0, G.killMarker - dt);
      UI.crosshair.classList.add('kill');
    } else {
      UI.crosshair.classList.remove('kill');
    }
  }

  // 受击方向指示弧
  if (UI.hitIndicator) {
    const hi = G.hitIndicator;
    if (hi && hi.t > 0 && G.mode === 'play') {
      hi.t = Math.max(0, hi.t - dt);
      const dx = hi.x - player.x, dz = hi.z - player.z;
      const fwdX = -Math.sin(camYaw), fwdZ = -Math.cos(camYaw);
      const rightX = Math.cos(camYaw), rightZ = -Math.sin(camYaw);
      const ang = Math.atan2(dx * rightX + dz * rightZ, dx * fwdX + dz * fwdZ);
      UI.hitIndicator.classList.remove('hidden');
      UI.hitIndicator.style.setProperty('--ang', `${ang.toFixed(3)}rad`);
      UI.hitIndicator.style.setProperty('--op', (hi.t / hi.max).toFixed(3));
    } else {
      UI.hitIndicator.classList.add('hidden');
    }
  }

  if (commTimer > 0) {
    commTimer -= dt;
    if (commTimer <= 0) UI.ambient?.classList.remove('show');
  }
  // 区域 / 载具名称浮标
  if (placeTimer > 0) {
    placeTimer -= dt;
    if (placeTimer <= 0) UI.placeBanner?.classList.remove('show');
  }
  if (G.mode === 'play' && G.map) {
    const c = worldToCell(player.x, player.z);
    const di = (c.cx >= 0 && c.cy >= 0 && c.cx < MAP_W && c.cy < MAP_H) ? G.map.dist[c.cy * MAP_W + c.cx] : -1;
    const distObj = di >= 0 ? DISTRICTS[di] : null;
    if (distObj && distObj.id !== lastDistrictId) {
      if (lastDistrictId !== null && !player.inVehicle) showPlace(distObj.name);
      else if (lastDistrictId !== null && placeTimer <= 0) showPlace(distObj.name);
      if (lastDistrictId !== null && commTimer <= 0 && DISTRICT_LINES[distObj.id]) {
        showComm('', DISTRICT_LINES[distObj.id], 3.4);
      }
      lastDistrictId = distObj.id;
    }
  }

  // 底部任务条与实时距离：GPS 只认 gpsTarget（移动目标）→ 接活点 → 自定路点
  const playing = G.mode === 'play';
  const gpsTarget = G.gpsTarget || (G.activity ? null : G.jobMarker) || G.waypoint || null;
  const distTag = gpsTarget ? ` · ${Math.round(Math.hypot(gpsTarget.x - player.x, gpsTarget.z - player.z))}m` : '';
  if (playing && G.activity) {
    UI.objTitle.textContent = G.activity.kind === 'taxi' ? '出租'
      : G.activity.kind === 'vigilante' ? '赏金' : '横冲直撞';
    UI.objText.textContent = (G.activityText || '') + distTag;
  } else if (playing && G.mission && G.currentObjective) {
    UI.objTitle.textContent = G.mission.chapter.title;
    UI.objText.textContent = jobsObjectiveText(G.currentObjective) + distTag;
  } else if (playing && G.jobMarker) {
    UI.objTitle.textContent = G.jobMarker.chapter.title;
    UI.objText.textContent = '去黄圈接活' + distTag;
  } else {
    UI.objTitle.textContent = playing ? '雾都' : '';
    UI.objText.textContent = playing
      ? `抢车 · 搞事 · 甩掉警察　（${G.stats?.jobs ?? 0} 单已结）` + distTag
      : '';
  }

  /* 店门口 / 产业门口：一行交互提示（不在任务里也显示） */
  if (UI.econHint) {
    const hint = G.mode === 'play' ? nearbyEconomyHint() : null;
    UI.econHint.classList.toggle('hidden', !hint);
    if (hint) UI.econHint.textContent = hint;
  }

  /* 通缉闪屏：只有警察确实看得见才闪（street.js 的 wantedFlash 只判星级）。
     被搜索但没被看见时，改由雷达边框的 searched 状态表达，屏幕不闪。 */
  const seen = G.wanted > 0 && isPlayerSeen();
  if (seen) wantedFlash(dt);
  else if (UI.flash) UI.flash.style.opacity = '0';
  UI.radarWrap?.classList.toggle('searched', G.wanted > 0 && !seen);

  drawMinimap(UI.radarCtx, UI.radar.width);
}

/* ============================================================
   输入
   ============================================================ */
/* 地图打开时冻结模拟；关闭时回到打开前的状态（游玩 / 暂停菜单） */
let mapReturnMode = null;

/** 按实际显示尺寸重设画布内部分辨率，短窗口下文字也不会缩成针尖 */
function renderBigMap() {
  const c = UI.bigmap;
  if (!c) return;
  const r = c.getBoundingClientRect();
  const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
  const cssW = r.width || 900;
  const w = Math.max(760, Math.min(1900, Math.round(cssW * dpr)));
  const h = Math.round(w / 1.5);
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  drawBigMap(c);
}

function setMapOpen(open) {
  const isOpen = !UI.mapview.classList.contains('hidden');
  if (open === isOpen) return;

  if (open) {
    mapReturnMode = G.mode;
    if (G.mode === 'play') G.mode = 'paused';
    UI.pause.classList.add('hidden');
    UI.mapview.classList.remove('hidden');
    if (document.pointerLockElement) document.exitPointerLock?.();
    Input.keys.clear();
    Input.mouse.dx = 0;
    Input.mouse.dy = 0;
    Input.mouse.down = false;
    Input.mouse.rightDown = false;
    Audio?.setEngine(false);
    Audio?.setSiren(false);
    renderBigMap();
  } else {
    UI.mapview.classList.add('hidden');
    Input.keys.clear();
    Input.mouse.dx = 0;
    Input.mouse.dy = 0;
    if (mapReturnMode === 'play') {
      if (G.mode === 'paused') G.mode = 'play';
      requestGameLock();
    } else if (mapReturnMode === 'paused') {
      UI.pause.classList.remove('hidden');
    }
    mapReturnMode = null;
  }
}

function bindUI() {
  document.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    switch (act) {
      case 'start': startGame(true); break;
      case 'continue':
        if (!hasSave()) { showToast('没有存档', '先开一局'); break; }
        if (!loadGame()) { showToast('存档损坏', '无法读取，已留在标题'); break; }
        restoreSavedSettings();
        startGame(false);
        break;
      case 'controls': UI.controls.classList.remove('hidden'); break;
      case 'back': UI.controls.classList.add('hidden'); break;
      case 'resume': togglePause(); break;
      case 'save':
        if (saveGame()) showToast('已保存', chapterLabel(G.chapterIndex));
        else showToast('保存失败', '浏览器禁用了本地存储');
        break;
      case 'quit':
        resetRunState();
        G.mode = 'title';
        UI.hud.classList.add('hidden');
        UI.hud.setAttribute('aria-hidden', 'true');
        UI.title.classList.remove('hidden');
        break;
      case 'accept': acceptBrief(); break;
      case 'quality':
        applyQuality(e.target.closest('[data-level]')?.dataset.level);
        syncSettingsUI();
        break;
      case 'campreset':
        cycleCamPreset();
        break;
      // 成功面板的「继续」由 showResult() 直接挂 onclick，不能再走这里
      // （否则 document 委托会再 .click() 同一个按钮，递归到爆栈）
      case 'retrycp':
        UI.result.classList.add('hidden');
        G.pendingRetry = null;
        G.lastFailReason = '';
        detachVehicle();
        if (!restoreCheckpoint()) {
          // 检查点丢了（例如切章清了任务）→ 退化成整单重开
          G.mission = null;
          startChapter(G.chapterIndex);
        }
        break;
      case 'retrymission':
        UI.result.classList.add('hidden');
        G.mission = null;
        detachVehicle();
        startChapter(G.chapterIndex);
        break;
      case 'abandon':
        UI.result.classList.add('hidden');
        G.mission = null;
        clearCheckpoint();
        G.lastFailReason = '';
        detachVehicle();
        // 放弃后黄圈要重新立起来，否则这一单再也接不到（软锁）
        if (CHAPTERS[G.chapterIndex]) startChapter(G.chapterIndex);
        else { clearObjective(); G.mode = 'play'; }
        break;
      case 'closemap': setMapOpen(false); break;
      case 'toTitle':
        resetRunState();
        G.mode = 'title';
        UI.title.classList.remove('hidden');
        UI.hud.classList.add('hidden');
        UI.hud.setAttribute('aria-hidden', 'true');
        break;
      case 'freeRoam':
        UI.ending.classList.add('hidden');
        UI.hud.classList.remove('hidden');
        UI.hud.setAttribute('aria-hidden', 'false');
        G.mode = 'play';
        G.mission = null;
        G.currentObjective = null;
        G.markers = [];
        G.gpsTarget = null;
        if (player.inVehicle) Audio?.startRadio(G.radioIndex);
        else Audio?.stopRadio();
        break;
    }
    if (G.mode === 'play') requestGameLock();
  });

  /* 暂停面板：画质 / 灵敏度 / Y 轴反转 / 镜头预设 */
  syncSettingsUI();

  document.getElementById('set-sens')?.addEventListener('input', (e) => {
    settings.sens = clamp(Number(e.target.value) || 1, 0.5, 2.0);
    try { localStorage.setItem('gta-cq.sens', String(settings.sens)); } catch { /* 忽略 */ }
    const v = document.getElementById('set-sens-val');
    if (v) v.textContent = settings.sens.toFixed(2);
  });
  document.getElementById('set-invert')?.addEventListener('change', (e) => {
    settings.invertY = !!e.target.checked;
    try { localStorage.setItem('gta-cq.invertY', settings.invertY ? '1' : '0'); } catch { /* 忽略 */ }
  });

  canvas.addEventListener('mousedown', (e) => {
    if (e.button === 0 && G.mode === 'play' && document.pointerLockElement !== canvas) {
      // 首次点击锁鼠标：吃掉这一次点击边沿，防止误出拳/误开枪
      Input.mouse.down = false;
      Input.mouse.clicked = false;
      requestGameLock();
    }
    if (e.button === 2) mouseLook = true;
  });
  addEventListener('mouseup', (e) => { if (e.button === 2) mouseLook = false; });
  // 失焦时右键拖拽的 mouseup 会丢：不清掉的话相机会跟着鼠标乱转
  addEventListener('blur', () => { mouseLook = false; });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  /* 全图交互：滚轮缩放 / 拖动平移 / 双击复位 / 单击设路点 / 右键清除
     视图状态由 minimap.js 自己维护，它会在变化后回调 redraw()。 */
  if (UI.bigmap) {
    attachMapControls(UI.bigmap, {
      redraw: renderBigMap,
      onToast: (title, sub) => showToast(title, sub || ''),
      onWaypoint: (w) => {
        if (!w) {
          G.waypoint = null;
          Audio?.sfx('ui');
          showToast('路点已清除', '');
          return;
        }
        const hit = G.roadnet?.nearestLane(w.x, w.z);
        if (!hit || hit.dist > 45) { showToast('那里没有路', '点街区里的路面'); return; }
        const lane = hit.lane;
        const wx = lane.ax + (lane.bx - lane.ax) * hit.t;
        const wz = lane.az + (lane.bz - lane.az) * hit.t;
        G.waypoint = { x: wx, z: wz };
        Audio?.sfx('ui');
        showToast('已设路点', `${Math.round(Math.hypot(wx - player.x, wz - player.z))}m`);
      },
    });
  }

  addEventListener('resize', () => {
    if (!UI.mapview.classList.contains('hidden')) renderBigMap();
  });

  addEventListener('keydown', (e) => {
    // 按住键的自动重复只该影响「持续输入」；F/E/Q/H/M/V 这些一次性动作
    // 若吃重复事件会反复上下车、反复接活、连开地图。
    if (e.repeat) return;
    if (G.mode === 'wasted' && G.wasted && G.wasted.t > 0.7 && (e.code === 'Space' || e.code === 'Enter')) {
      G.wasted.t = G.wasted.dur;
      e.preventDefault();
      return;
    }
    if (G.mode === 'cutscene' && (e.code === 'Space' || e.code === 'Enter' || e.code === 'Escape')) {
      cutsceneSkip = true; e.preventDefault(); return;
    }

    if (e.code === 'Escape') {
      if (G.mode === 'shop') { closeShop(); e.preventDefault(); return; }
      if (!UI.controls.classList.contains('hidden')) { UI.controls.classList.add('hidden'); return; }
      if (!UI.mapview.classList.contains('hidden')) { setMapOpen(false); return; }
      if (G.mode === 'brief' || G.mode === 'interlude') { cancelBriefing(); e.preventDefault(); return; }
      if (G.mode === 'play' || G.mode === 'paused') togglePause();
    }

    // 枪店开着时：不吃其它快捷键（避免在地图上蹦出暂停面板之类）
    if (G.mode === 'shop') return;

    if (e.code === 'KeyV' && (G.mode === 'play' || G.mode === 'paused')) {
      cycleCamPreset();
    }

    if (e.code === 'KeyM' && (G.mode === 'play' || G.mode === 'paused')) {
      setMapOpen(UI.mapview.classList.contains('hidden'));
    }

    if (e.code === 'KeyF' && G.mode === 'play') {
      if (player.inVehicle) {
        // 下车：清掉 v.driver，找不被墙挡的车门外点；高速跳车带惯性与摔伤
        const v = player.inVehicle;
        const side = (v.wid || 2) * 0.5 + 1.05;
        const a = v.angle;
        const clearDoor = (px, pz) => {
          if (!G.colliders) return true;
          for (const b of G.colliders.query(px, pz, 0.6)) {
            if (px > b.x - b.hw - 0.5 && px < b.x + b.hw + 0.5 &&
                pz > b.z - b.hd - 0.5 && pz < b.z + b.hd + 0.5) return false;
          }
          return true;
        };
        let ex = v.x + Math.sin(a) * side, ez = v.z - Math.cos(a) * side;
        if (!clearDoor(ex, ez)) {
          ex = v.x - Math.sin(a) * side; ez = v.z + Math.cos(a) * side;
          if (!clearDoor(ex, ez)) {
            const back = (v.len || 4.4) * 0.5 + 1.1;
            ex = v.x - Math.cos(a) * back; ez = v.z - Math.sin(a) * back;
          }
        }
        v.driver = null;
        v.throttle = 0;
        v.steer = 0;
        v.handbrake = false;
        v.brake = 0.25;
        player.inVehicle = null;
        G.inVehicle = null;
        player.angle = Math.atan2(ex - v.x, ez - v.z);
        placePlayer(player, ex, ez);
        renderMotion.clear();
        if (Math.abs(v.speed) > 9) {
          player.vx = Math.cos(a) * v.speed * 0.55;
          player.vz = Math.sin(a) * v.speed * 0.55;
          G.camShake = Math.max(G.camShake || 0, 0.35);
          damagePlayer(player, 8, combatCtx, 'crash');
        }
        player.obj.visible = true;
        Audio?.stopRadio();
        Audio?.sfx('ui');
      } else if (!player.entering && !player.roll) {
        const targetCar = findStealableVehicle(player, G.vehicles);
        if (targetCar) {
          const doorDot = (player.x - targetCar.x) * Math.sin(targetCar.angle)
            - (player.z - targetCar.z) * Math.cos(targetCar.angle);
          player.entering = {
            vehicle: targetCar,
            startX: player.x,
            startZ: player.z,
            sideSign: doorDot >= 0 ? 1 : -1,
            t: 0,
            dur: 0.28,
          };
        } else {
          showHint('附近没有车');
        }
      }
    }

    if (e.code === 'KeyL' && G.mode === 'play' && player.inVehicle) {
      player.inVehicle.headlights = !player.inVehicle.headlights;
      Audio?.sfx('ui');
      showHint(player.inVehicle.headlights ? '车灯已开启' : '车灯已关闭');
    }

    if (e.code === 'KeyE' && G.mode === 'play') {
      // 长按式剧情交互（拉闸 / 推流）自己消费 E：不能被枪店 / 副业抢走
      const io = G.currentObjective;
      if (io && io.obj?.type === 'interact') {
        const d = Math.hypot(player.x - io.world.x, player.z - io.world.z);
        if (d < Math.max(4, io.radiusWorld)) return;
      }
      // 枪店 / 产业：门口按 E 优先（买枪、买店、收钱）
      if (tryEconomyInteract()) return;
      // 副业：按 E 接活 / 收工
      if (G.activity) {
        stopActivity({ title: '收工', sub: '' });
      } else {
        const kind = jobsNearbyActivity();
        if (kind) {
          if (kind === 'taxi' && !player.inVehicle) { showHint('要开出租车来'); }
          else if (kind === 'vigilante' && !player.inVehicle) { showHint('要开警车来'); }
          else startActivity(kind);
        } else {
          showHint('这里没有活儿');
        }
      }
    }

    if (e.code === 'KeyQ' && G.mode === 'play') {
      /* 只循环已解锁电台：locked 台要等 chapterIndex >= unlockChapter */
      let idx = G.radioIndex;
      for (let i = 0; i < RADIO_STATIONS.length; i++) {
        idx = (idx + 1) % RADIO_STATIONS.length;
        if (stationUnlocked(RADIO_STATIONS[idx])) break;
      }
      G.radioIndex = idx;
      const st = RADIO_STATIONS[G.radioIndex];
      if (player.inVehicle) Audio?.startRadio(G.radioIndex);
      showToast(st.name, player.inVehicle ? st.sub : '上车后收听');
    }
    if (e.code === 'KeyH' && G.mode === 'play') {
      if (player.inVehicle?.isPolice) {
        player.inVehicle.sirenOn = !player.inVehicle.sirenOn;
        Audio?.sfx('siren');
      } else if (player.inVehicle) {
        Audio?.sfx('horn');
        reactToHorn(player.x, player.z);
      } else {
        Audio?.sfx('ui');
      }
    }
  });
}

/* ============================================================
   主循环：固定步长模拟 + 独立渲染
   ------------------------------------------------------------
   旧 loop() 用可变 dt 同时推进模拟与渲染，于是每个物理项都隐式
   依赖帧率（坡道阻力曾写作 0.865/帧，只在特定帧率下把上坡极速
   压到 1.25 m/s）。现在世界只按固定 60 Hz 整步推进，渲染按浏览器
   实际帧率插在步与步之间；渲染侧的时间绝不回流进模拟。
   ============================================================ */
const clock = new THREE.Clock();

const STEP = 1 / 60;        // 固定模拟步长：所有物理项都按这个 dt 积分
const MAX_FRAME_DT = 0.25;  // 单帧最多累计 0.25 s（15 步的量）：切标签页回来不会补几千步
const MAX_STEPS = 5;        // 单帧最多补 5 步（≈12 fps 以下才开始丢模拟时间），防止死亡螺旋

let acc = 0;

/** 清掉“按下那一下”的边沿输入（pressed / mouse.clicked / wheel）。 */
function consumeFrameEdges() {
  Input.pressed.clear();
  Input.mouse.clicked = false;
  Input.wheel = 0;      // 滚轮是边沿：一帧多步时只切一次枪
}

let lastDispatchWanted = 0;

/* ---- 低频维护累加器 ----
   交通/停车 4 Hz、行人密度 2 Hz、喷漆 10 Hz、氛围 10 Hz。
   这些函数每次都要扫全表（1053 段车道 / 全车 / 全行人），60 Hz 跑没有意义。 */
const TRAFFIC_PERIOD = 0.25;
const PED_PERIOD = 0.5;
const PAINT_PERIOD = 0.1;
const ATMOS_PERIOD = 0.1;
let trafficAcc = TRAFFIC_PERIOD;
let pedAcc = PED_PERIOD;
let paintAcc = PAINT_PERIOD;
let atmosAcc = ATMOS_PERIOD;

/**
 * 模拟：只有这里能改世界状态，dt 恒等于 STEP。
 *
 * 外面包一层是为了「每一步」都能通知到订阅者（`G.onSimStep`）：
 * step() 内部有多条提前 return（抓捕结算、死亡镜头都直接返回），
 * 把钩子写在函数体末尾会漏掉那些步。订阅者只在真有调试探针时才有值，
 * 没设置时这一次可选调用就是一次 undefined 判空，成本可以忽略。
 */
function step(dt) {
  stepInner(dt);
  if (G.onSimStep) G.onSimStep(dt);
}

function stepInner(dt) {
  if (G.mode === 'wasted' && G.wasted) {
    const sdt = dt * 0.22;
    G.time += sdt;
    G.timeOfDay = (G.timeOfDay + sdt / 1440) % 24;
    city?.setBlackout?.(!!G.blackout);
    city?.update(sdt, G.timeOfDay);
    atmosAcc += sdt;
    if (atmosAcc >= ATMOS_PERIOD) { updateAtmosphere(atmosAcc, G.timeOfDay); atmosAcc = 0; }
    updateBullets(sdt);
    updateEffects(sdt);
    updatePeds(sdt);
    for (const v of G.vehicles) {
      if (v.destroyed && !(v.fireFuse > 0)) continue;
      updateVehicle(v, sdt, null);
    }
    G.wasted.t += dt;
    if (G.wasted.t >= G.wasted.dur) {
      UI.wastedBanner?.classList.add('hidden');
      if (G.wasted.kind === 'busted') busted(G.wasted.title, G.wasted.line);
      else wasted(G.wasted.title, G.wasted.line);
    }
    return;
  }

  // 过场推进改的是 G.mode / 对白游标，属于世界状态，留在模拟里
  tickCutscene(dt);

  /* 世界只在「街上有事发生」的模式里推进：暂停 / 商店 / 地图（paused）/
     简报卡 / 任务结算 / 选择 / 通关 / 标题 一律冻结（含 G.time 与昼夜时钟） */
  const worldLive = G.mode === 'play' || G.mode === 'cutscene' || G.mode === 'brief';
  if (!worldLive) return;

  G.time += dt;
  G.timeOfDay = (G.timeOfDay + dt / 1440) % 24;
  city?.setBlackout?.(!!G.blackout);
  city?.update(dt, G.timeOfDay);
  G.roadWetness = city?.wetness?.()?.k ?? 0;
  atmosAcc += dt;
  if (atmosAcc >= ATMOS_PERIOD) { updateAtmosphere(atmosAcc, G.timeOfDay); atmosAcc = 0; }

  if (G.mode !== 'play') return;

  const wasDriving = !!player.inVehicle;
  if (!wasDriving) updatePlayer(player, dt, Input, camera, canvas, combatCtx);
  // 玩家可能在 updatePlayer 里被打死 → 本步不再继续推进世界
  if (G.mode !== 'play') return;

  if (player.inVehicle) {
    const v = player.inVehicle;
    const throttle = (Input.down('KeyW', 'ArrowUp') ? 1 : 0) - (Input.down('KeyS', 'ArrowDown') ? 1 : 0);
    const steer = (Input.down('KeyD', 'ArrowRight') ? 1 : 0) - (Input.down('KeyA', 'ArrowLeft') ? 1 : 0);
    const boost = Input.down('ShiftLeft', 'ShiftRight');
    updateVehicle(v, dt, { controls: { throttle, steer, brake: 0, handbrake: Input.down('Space'), boost } });
    if (player.inVehicle === v) {
      player.x = v.x; player.z = v.z; player.angle = v.angle; player.y = v.y;
      if (wasDriving) updatePlayer(player, dt, Input, camera, canvas, combatCtx);
      updateDriveBy(player, Input, camera, canvas, combatCtx);
    }
  }
  if (G.mode !== 'play') return;

  updateBullets(dt);
  updateEffects(dt);
  updatePeds(dt);
  despawnFarPeds();
  pedAcc += dt;
  if (pedAcc >= PED_PERIOD) {
    // GTA 式人口：通缉等级越高，街上越空；0 星最热闹
    maintainPedDensity(G.wanted >= 5 ? 10 : G.wanted >= 4 ? 14 : G.wanted >= 2 ? 24 : 42);
    pedAcc = 0;
  }
  updatePickups(dt);

  // 交通：星级越高，民用车辆越少（GTA 的 5★ 封锁感）；深夜车流减少到 60%
  let trafficWant = G.wanted >= 5 ? 8 : G.wanted >= 4 ? 12 : G.wanted >= 2 ? 20 : 28;
  if (G.timeOfDay >= 22 || G.timeOfDay < 6) trafficWant = Math.round(trafficWant * 0.6);
  trafficAcc += dt;
  if (trafficAcc >= TRAFFIC_PERIOD) { spawnTraffic(trafficWant); trafficAcc = 0; }
  for (const v of G.vehicles) {
    if (v === player.inVehicle) continue;
    /* 残骸也要继续走 updateVehicle：burnTimer 才会推进到 expired，
       再由 despawnFarVehicles 回收。只跳过已经烧完（撤过网格）的，
       否则残骸会永远停在被毁那一帧占着数组。 */
    if (v.destroyed && v.expired) continue;
    updateVehicle(v, dt, null);
  }
  resolveVehicleCollisions();
  despawnFarVehicles();
  updatePolice(dt);
  // 中弹倒地可能发生在警察这一环 → 后面的任务/逮捕判定不能再跑
  if (G.mode !== 'play') return;

  updateStreetMarkers();
  updateStreetCash(dt);
  paintAcc += dt;
  if (paintAcc >= PAINT_PERIOD) { updatePaint(paintAcc); paintAcc = 0; }  // 喷漆店：3 个固定点距离测试，10 Hz 足够
  checkPedImpacts();
  updateWanted(dt);
  if (G.wanted > lastDispatchWanted) {
    const dispatch = {
      1: '巡逻组注意，渝中区域报告治安纠纷，核查嫌疑人。',
      2: '各单位注意，嫌疑人持械逃逸，就近巡逻车前往拦截！',
      3: '重案频段接入，正在调派多车封锁桥面与滨江路出口！',
      4: '升级四级警戒！防暴组立即支援并包抄目标车辆！',
      5: '全城最高警戒！特警与路障单位全面合围，准许强行逼停！',
    };
    if (dispatch[G.wanted]) showComm('警务频道', dispatch[G.wanted], 4.2);
  }
  lastDispatchWanted = G.wanted;
  updateJobs(dt);
  updateMission(dt);
  // 进入接活 / 完成 / 失败面板后，本步不再改世界
  if (G.mode !== 'play') return;

  /* ---- 逮捕机制（GTA：低星被警察贴身逼停 / 重伤被徒步警员围住） ---- */
  const playerSpeed = player.inVehicle ? Math.abs(player.inVehicle.speed) : Math.hypot(player.vx, player.vz);

  // 1★ 且站着不动：警察贴到 6 米内并停稳 → 直接被捕
  if (G.wanted === 1 && playerSpeed < 1.2) {
    for (const v of G.vehicles) {
      if (!v.isPolice || v.destroyed) continue;
      if (Math.hypot(v.x - player.x, v.z - player.z) < 6 && Math.abs(v.speed) < 3) {
        startWasted('busted', '被捕 · BUSTED', '他们拉开车门把你按在车盖上。');
        return;
      }
    }
  }

  // 徒步 + 重伤：两名以上警员贴身 8 米超过 2 秒 → 被捕
  if (!player.inVehicle && player.alive && player.health <= 25) {
    let close = 0;
    for (const n of G.npcs) {
      if (!n.isCop || n.dead) continue;
      if (Math.hypot(n.x - player.x, n.z - player.z) < 8) close++;
    }
    if (close >= 2) {
      G.arrestTimer = (G.arrestTimer || 0) + dt;
      if (G.arrestTimer >= 2) {
        G.arrestTimer = 0;
        startWasted('busted', '被捕 · BUSTED', '你流了太多血，几只枪口顶住了你的后颈。');
        return;
      }
    } else {
      G.arrestTimer = 0;
    }
  } else {
    G.arrestTimer = 0;
  }
}

/* ============================================================
   电台信号：桥面格 / 桥 25 米内掉到 0.6（只压电台，不动音乐音量）
   ============================================================ */
const RADIO_BRIDGE_RANGE = 25;
let bridgeCellCenters = null;
let bridgeCellsSrc = null;
let lastRadioSignal = -1;

/** 桥格中心缓存：map 重建（仅启动一次）时失效重算 */
function bridgeCenters() {
  const bridges = G.map?.bridges;
  if (!bridges) return null;
  if (bridgeCellCenters && bridgeCellsSrc === bridges) return bridgeCellCenters;
  const out = [];
  for (let cy = 0; cy < MAP_H; cy++) {
    for (let cx = 0; cx < MAP_W; cx++) {
      if (bridges[cy * MAP_W + cx] !== 1) continue;
      const w = cellToWorld(cx, cy);
      out.push({ x: w.x, z: w.z });
    }
  }
  bridgeCellCenters = out;
  bridgeCellsSrc = bridges;
  return out;
}

/** 当前应推送的电台信号（0..1） */
function radioSignalNow() {
  const p = player;
  const bridges = G.map?.bridges;
  if (!p || !bridges) return 1;
  const c = worldToCell(p.x, p.z);
  if (c.cx >= 0 && c.cy >= 0 && c.cx < MAP_W && c.cy < MAP_H &&
      bridges[c.cy * MAP_W + c.cx] === 1) return 0.6;
  const centers = bridgeCenters();
  if (centers) {
    const r2 = RADIO_BRIDGE_RANGE * RADIO_BRIDGE_RANGE;
    for (let i = 0; i < centers.length; i++) {
      const dx = centers[i].x - p.x, dz = centers[i].z - p.z;
      if (dx * dx + dz * dz < r2) return 0.6;
    }
  }
  return 1;
}

/** 每渲染帧一次；只在目标变化超过 0.01 时才推给音频线程 */
function syncRadioSignal() {
  const s = radioSignalNow();
  if (Math.abs(s - lastRadioSignal) > 0.01) {
    lastRadioSignal = s;
    Audio?.setRadioSignal(s);
  }
  return s;
}

function captureMotion() {
  capturedMode = G.mode;
  if (capturedMode !== 'play' && capturedMode !== 'wasted') return;
  renderMotion.capture(player.obj);
  if (player.obj.visible) for (const joint of player.renderJoints) renderMotion.capture(joint);
  for (const vehicle of G.vehicles) renderMotion.capture(vehicle.mesh);
  for (const ped of G.npcs) renderMotion.capture(ped.mesh);
}

function blendMotion(alpha) {
  if (G.mode !== capturedMode || (G.mode !== 'play' && G.mode !== 'wasted')) return;
  renderMotion.blend(player.obj, alpha);
  if (player.obj.visible) for (const joint of player.renderJoints) renderMotion.blend(joint, alpha);
  for (const vehicle of G.vehicles) renderMotion.blend(vehicle.mesh, alpha);
  for (const ped of G.npcs) renderMotion.blend(ped.mesh, alpha);
}

/** 渲染与每帧一次的呈现：只读世界状态，dtReal 只用于平滑/补偿。 */
function render(dtReal, simSteps, alpha) {
  syncRadioSignal();
  // 引擎音是逐帧的参数斜坡（setTargetAtTime）：放渲染侧，
  // 一帧跑多个模拟步时不该把同一个值重复推给音频线程。
  if (G.mode === 'play' && player?.inVehicle) {
    const v = player.inVehicle;
    const throttle = (Input.down('KeyW', 'ArrowUp') ? 1 : 0) - (Input.down('KeyS', 'ArrowDown') ? 1 : 0);
    const sr = clamp(Math.abs(v.speed) / Math.max(1, v.spec.maxSpeed), 0, 1);
    const gearRev = 0.65 * sr + 0.35 * ((sr * 4.5) % 1) * clamp(sr * 4, 0, 1);
    Audio?.setEngine(true, v.boosting ? Math.min(1, gearRev + 0.15) : gearRev, Math.max(0, throttle));
  } else {
    // 暂停 / 商店 / 地图 / 简报 / 过场 / 结算 / 死亡：持续音必须停，
    // 否则引擎会在菜单后面空转（只有真正在开车时才允许出声）
    Audio?.setEngine(false);
  }
  // 警笛只在街上跑的时候更新；其他模式立即停（暂停菜单里不能继续呜咽）
  if (G.mode === 'play') Audio?.updateSiren();
  else Audio?.setSiren(false);
  // 警笛的空间化（距离/方位）与环境床的压低都是逐帧参数斜坡，同理只在渲染侧推。
  Audio?.updateAmbience(dtReal);

  // UI 计时器按真实时间走：暂停/结算时 toast、提示也必须能自然消失
  updateJobToasts(dtReal);
  updateStreetHints(dtReal);

  // 雨丝位置由 uTime 推进，必须逐渲染帧更新（雾层本体仍是 10 Hz）
  if (G.mode === 'play' || G.mode === 'cutscene' || G.mode === 'brief' || G.mode === 'wasted') {
    updateAtmosphereRain();
  }
  // 调色颗粒需要时间；接地阴影跟着车/人走（每帧写实例缓冲，无分配）
  const gu = gradePass.uniforms.uTime;
  gu.value = (gu.value + dtReal) % 1000;
  // 路灯光池：亮度跟 city 的 lampK（白天为 0 时整组隐藏），湿路时加反光条
  if (lightPools) {
    const wk = G.weather ? G.weather.kind : 'clear';
    const wetNow = wk === 'rain' ? 1 : (wk === 'drizzle' ? 0.7 : 0);
    lightPools.update(player ? player.x : 0, player ? player.z : 0, city ? city.lampLevel() : 0, wetNow);
  }
  // 夜间泛光阈值只需低频同步（0.3 s 一次）
  bloomToneAcc += dtReal;
  if (bloomToneAcc > 0.3) { bloomToneAcc = 0; syncBloomTone(); }

  if (G.mode !== 'title' && G.mode !== 'ending') updateHUD(dtReal);
  city?.streamFrame?.();
  blendMotion(alpha);
  const wasVisible = player.obj.visible;

  try {
    updateDynamicLights(dtReal);
    updateOccupants();
    contactShadows?.update(dtReal, G);
    if ((G.mode === 'play' || G.mode === 'wasted' || G.mode === 'title') && updateCamera(dtReal)) {
      player.obj.visible = false;
    }
    composer.render();
  } finally {
    player.obj.visible = wasVisible;
    renderMotion.restore();
  }

  // 边沿输入已在第一步之后清掉；endFrame 顺手清视角增量。
  // 本帧一步都没跑（>60 fps 的屏幕）时不能清 pressed/clicked/wheel，
  // 否则会把留给下一个模拟步的按键和滚轮吃掉 —— 只清逐帧的视角增量。
  if (simSteps > 0) {
    Input.endFrame();
  } else {
    Input.mouse.dx = 0;
    Input.mouse.dy = 0;
  }
}

function loop() {
  requestAnimationFrame(loop);
  const frameDt = Math.min(clock.getDelta(), MAX_FRAME_DT);
  /* 上下文丢失：世界冻结（不 step、不渲染），但继续排帧，好让 restored 事件能接上 */
  if (contextLost) return;
  // 真实帧时长 → 自适应渲染分辨率（后台节流帧在函数内部过滤）
  adaptResolution(frameDt * 1000);

  acc += frameDt;
  let steps = 0;
  while (acc >= STEP && steps < MAX_STEPS) {
    if (acc - STEP < STEP || steps === MAX_STEPS - 1) captureMotion();
    step(STEP);
    // 一个渲染帧只允许第一步看到边沿输入：同一帧的第 2、3 步若再看到
    // Input.pressed / mouse.clicked，会重复起跳、开火、切枪（点一下打两枪）。
    if (steps === 0) consumeFrameEdges();
    acc -= STEP;
    steps++;
  }
  if (steps === MAX_STEPS) acc = 0;   // 追不上就丢掉积压，而不是越补越慢

  autoDegrade(frameDt);
  render(frameDt, steps, clamp(acc / STEP, 0, 1));
}

/* ============================================================
   启动
   ============================================================ */
/* 生成贴图：先加载再建城，让 matRoad/matSidewalk/立面一次就用上真实纹理；
   2.5 秒超时兜底——慢网络下先按程序化贴图开门，绝不让标题画面卡住。 */
const PRELOAD_TEXTURES = ['asphalt', 'sidewalk', 'facade_glass', 'facade_concrete', 'facade_oldtown'];
const ASSET_TIMEOUT_MS = 2500;

async function boot() {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let timedOut = false;
  const assetsReady = (async () => {
    await loadManifest('assets/manifest.json');
    await preloadTextures(PRELOAD_TEXTURES, renderer);
  })().catch((err) => console.warn('[assets] 纹理预加载异常', err));
  await Promise.race([
    assetsReady,
    new Promise((resolve) => setTimeout(() => { timedOut = true; resolve(); }, ASSET_TIMEOUT_MS)),
  ]);
  const st = textureStatus();
  const ms = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
  console.log(`[assets] 纹理 ${st.loaded.length} 已加载 / ${st.failed.length} 失败${timedOut ? '（超时，先用程序化贴图）' : ''} ${ms}ms`);

  buildWorld();
  Input.attach(canvas);
  bindUI();

  const s = { x: START_WORLD.x, z: START_WORLD.z };
  camYaw = 0.25;
  camPitch = 0.20;
  camDistance = 4.6;
  camHeight = 1.72;
  camera.position.set(s.x + 9.5, terrainHeightAt(s.x, s.z) + 2.5, s.z + 7.5);

  UI.wanted.innerHTML = '<i></i>'.repeat(5);
  /* 起始画质：上次存的档位，没有就按硬件猜 */
  applyQualityTier(loadTier());
  loop();

  console.log('[雾层九重] 城市已生成:', {
    建筑碰撞体: city.colliders.length,
    地标: Object.keys(city.landmarks).length,
    路网节点: (G.roadnet?.nodes.length ?? city.roadNetwork?.nodes.length ?? 0),
  });
}

addEventListener('pointerdown', () => Audio?.init(), { once: true });
addEventListener('keydown', () => Audio?.init(), { once: true });

boot();

/**
 * 应用一档画质：城市（阴影 / 细节层）+ 后处理泛光 + 渲染分辨率。
 * 所有入口（暂停面板、boot、自动降档）都走这里，避免三处各写一份。
 */
function applyQualityTier(level) {
  const preset = QUALITY_PRESETS[level];
  if (!preset) return;
  settings.quality = level;
  saveTier(level);

  city?.setQuality?.(level);
  setAtmosphereQuality(level);

  bloomBaseStrength = preset.bloom.strength;
  bloomPass.enabled = preset.bloom.strength > 0;
  bloomPass.strength = preset.bloom.strength;
  bloomPass.threshold = preset.bloom.threshold;
  if (preset.bloom.radius != null) bloomPass.radius = preset.bloom.radius;
  renderer.toneMappingExposure = preset.exposure;

  /* 调色 + 接地阴影：档位开关统一从 quality.js 的 fx 表来 */
  const fx = fxPreset(level);
  applyGradePreset(gradePass, level);
  contactShadows?.setTier(fx.contact === 'all' ? level : 'low');
  syncBloomTone();

  /* 换档重置自适应缩放：新档位的分辨率上限/下限可能不同 */
  renderScale = 1;
  lastScaleDir = 0;
  reverseRun = 0;
  frameSampleCount = 0;
  frameSampleAt = 0;
  applyRenderScale();
  ensureScaleLabel();

  /* 阴影贴图边长：city.js 已按档位调太阳阴影，这里兜住渲染器的全局开关 */
  renderer.shadowMap.enabled = preset.shadow > 0;
}

/**
 * 太阳高度角 → 夜色权重（0 白天 / 1 深夜）。
 * 只给泛光阈值用：夜里车灯、霓虹、湿路高光更容易过阈值，
 * 阈值平滑压低 0.22、强度加 0.05，等于「车灯自带一圈光晕」。
 */
function nightBlend() {
  const t = ((G.timeOfDay % 24) + 24) % 24;
  let el;
  if (t >= 5.5 && t <= 18.5) el = Math.sin(((t - 5.5) / 13) * Math.PI) * 1.15;
  else { const nt = t < 5.5 ? t + 24 : t; el = Math.sin(((nt - 18.5) / 11) * Math.PI) * 1.05; }
  return clamp(1 - (Math.sin(el) + 0.05) / 0.35, 0, 1);
}

/**
 * 按太阳高度同步曝光与泛光（档位切换 / 每次 0.3 s 调一次）。
 * 曝光：调色 Pass 的对比与暗角会再压暗一档，白天补 8%、夜里几乎不动，
 * 这样「正午」始终是全天最亮的读数（原画参考是 17:30 的侧光）。
 * 泛光：夜里车灯 / 霓虹 / 湿路高光更容易过阈值 → 阈值平滑压低 0.22、强度 +0.05。
 */
function syncBloomTone() {
  const preset = QUALITY_PRESETS[settings.quality] || QUALITY_PRESETS.high;
  const n = nightBlend();
  renderer.toneMappingExposure = preset.exposure * (0.95 + 0.13 * (1 - n));
  if (!bloomPass.enabled) return;
  bloomPass.threshold = preset.bloom.threshold - 0.22 * n;
  bloomPass.strength = bloomBaseStrength + 0.05 * n;
}

/**
 * 自动降/升档：滚动 fps 连续低于 26 就降一档，连续高于 55 就升一档（每次会话只升一次）。
 * @param {number} frameDt 本帧真实秒数
 */
let fpsLowRun = 0;
let fpsHighRun = 0;
let upgradedThisSession = false;
function autoDegrade(frameDt) {
  if (!adaptEnabled || !(frameDt > 0)) return;
  const fps = 1 / frameDt;
  if (fps < 26) { fpsLowRun++; fpsHighRun = 0; } else if (fps > 55) { fpsHighRun++; fpsLowRun = 0; } else { fpsLowRun = 0; fpsHighRun = 0; }

  if (fpsLowRun >= 90 && settings.quality !== 'low') {
    fpsLowRun = 0;
    const next = stepTier(settings.quality, -1);
    if (next) {
      applyQualityTier(next);
      showToast('画质已降低', '为保持流畅');
    }
  } else if (fpsHighRun >= 600 && settings.quality !== 'high' && !upgradedThisSession) {
    fpsHighRun = 0;
    const next = stepTier(settings.quality, 1);
    if (next) {
      upgradedThisSession = true;
      applyQualityTier(next);
    }
  }
}

/**
 * 点到路网最近路段的垂直距离（米）。调试用：AI 车是否走在车道里。
 * 路段两端就是两个路口节点，直接取节点世界坐标做点-线段距离。
 */
/* 离最近「车道中线」的距离（米）。车道已含 ±LANE_OFFSET 靠右偏移，
   所以正确行驶的车应当接近 0，而不是 2.5。实现见 roadnet.laneDistance()。 */
function nearestSegmentDist(net, x, z) {
  if (!net || typeof net.laneDistance !== 'function') return 0;
  const d = net.laneDistance(x, z);
  return Number.isFinite(d) ? d : 0;
}

window.NBGame = {
  G,
  city: () => city,
  /** 路网图（调试 / 验证）：nodes / segments / nearestNode / route ... */
  roadnet: () => G.roadnet,
  player: () => player,
  THREE,
  /** 资产系统（调试）：清单状态 / 模型 / 贴图 / 程序生成回落 */
  assets: { status: () => assetStatus(), model, tex, withFallback },
  /** 经济（调试 / 验证）：枪店价目、买卖、产业 */
  economy: {
    openShop, closeShop, buy, dailyIncome, netWorth, accrueAssets, nearbyEconomyHint,
    shop: SHOP, rows: SHOP_ROWS, ammoCeil: AMMO_CEIL,
    shops: SHOP_POINTS, properties: PROPERTIES,
    nearShop, nearProperty, tryEconomyInteract,
  },
  // 调试用：直接跳到某一单
  goChapter: (i) => { G.markerLock = false; startChapter(i); },
  // 调试用：镜头 / 传送 / 时间
  cam: (yaw, pitch) => {
    if (yaw !== undefined) camYaw = yaw;
    if (pitch !== undefined) camPitch = pitch;
    camAutoHold = 30;
    return { yaw: camYaw, pitch: camPitch };
  },
  teleport: (x, z) => {
    placePlayer(player, x, z);
    const v = player.inVehicle;
    if (v) {
      v.x = x; v.y = player.y; v.z = z;
      v.mesh?.position.set(x, v.y, z);
    }
    renderMotion.clear();
  },
  cellToWorld,
  setTime: (h) => {
    G.timeOfDay = ((h % 24) + 24) % 24;
    city?.update(0, G.timeOfDay);
    return G.timeOfDay;
  },
  startActivity,
  stopActivity,
  /** 画质档位（暂停面板 / boot / 自动降档共用这一条路径） */
  setQuality: (level) => applyQualityTier(level),

  /* ============================================================
     调试入口（控制台）：都返回可直接打印的字面量，不抛异常
     ============================================================ */
  debug: {
    /** 传送到格子中心 */
    warp(cx, cy) {
      const w = cellToWorld(cx, cy);
      placePlayer(player, w.x, w.z);
      renderMotion.clear();
      return { x: w.x, z: w.z };
    },

    /** 传送到地标旁 6 米（city.landmarks 里存的是世界坐标，不是格子） */
    warpLandmark(id) {
      const lm = city?.landmarks?.[id];
      if (!lm) return null;
      placePlayer(player, lm.x + 6, lm.z + 6);
      renderMotion.clear();
      return { x: player.x, z: player.z };
    },

    /** 强设通缉星级（0..5），同时把搜索圈落到玩家脚下 */
    setWanted(n) {
      const s = clamp(Math.round(n) || 0, 0, 5);
      G.wanted = s;
      G.heat = STAR_HEAT[s];
      setLkp(player.x, player.z, SEARCH_R[s]);
      return G.wanted;
    },

    /** 调试：降星计时所需时间除以 k */
    decayScale(k) {
      setDecayScale(k);
      return k;
    },

    /** 让当前任务失败（内部有「没有任务」的守卫） */
    failMission() {
      missionFailed();
    },

    /** 从检查点 / 本单开头重来 */
    retry(kind) {
      detachVehicle();
      if (kind === 'checkpoint') return restoreCheckpoint();
      startChapter(G.chapterIndex);
      return true;
    },

    /** 世界实体计数（真源；JS 15.1 的 debug.counts） */
    counts() {
      let police = 0, traffic = 0, parked = 0;
      for (const v of G.vehicles) {
        if (v.isPolice) police++;
        else if (v.parked) parked++;
        else traffic++;
      }
      return {
        vehicles: G.vehicles.length,
        peds: G.npcs.length,
        police,
        helis: (G.helis || []).length,
        traffic,
        parked,
      };
    },

    /** 车内乘员数（司机 / 骑手 / 乘客）：验证「车里有人」 */
    occupants() {
      return occupantCounts();
    },

    /** 直接给一把枪 + 弹药（狙击枪验证用）；返回实际装备状态 */
    giveWeapon(name, ammo = 10) {
      const w = WEAPONS[name];
      if (!w) return null;
      if (w.ammo) {
        const cap = AMMO_CEIL[w.ammo] ?? 999;
        G.ammo[w.ammo] = Math.min(cap, Math.max(G.ammo[w.ammo] || 0, Math.max(1, Math.round(ammo))));
      }
      setWeapon(player, name);
      return { weapon: player.weapon, ammo: w.ammo ? G.ammo[w.ammo] : null };
    },

    /** 按面朝方向触发一次翻滚；返回是否真的滚了 */
    roll() {
      const ok = startRoll(player, Math.sin(player.angle), Math.cos(player.angle));
      return { ok, rolling: !!player.roll, cd: Math.round((player.rollCd || 0) * 100) / 100 };
    },

    /** 在玩家前方摆一排 6 米间距、30 HP 的测试车（爆炸连锁验证） */
    spawnTestCars(n = 3) {
      const count = Math.max(1, Math.min(6, Math.round(n)));
      const fx = Math.sin(player.angle), fz = Math.cos(player.angle);
      const rx = Math.cos(player.angle), rz = -Math.sin(player.angle);
      const cx = player.x + fx * 12;
      const cz = player.z + fz * 12;
      const out = [];
      for (let i = 0; i < count; i++) {
        const off = (i - (count - 1) / 2) * 6;
        const x = cx + rx * off;
        const z = cz + rz * off;
        const v = createVehicle('sedan', x, z, player.angle, { hp: 30 });
        G.vehicles.push(v);
        out.push({ i, x: Math.round(x * 10) / 10, z: Math.round(z * 10) / 10, hp: v.hp });
      }
      return out;
    },

    /** 在 (x,z) 地面起爆（连锁验证用） */
    explodeAt(x, z) {
      const px = Number(x) || 0, pz = Number(z) || 0;
      G.explode?.(px, surfaceHeightAt(px, pz) + 0.8, pz, 7.5, 120);
      return { x: px, z: pz, explosions: G.explosionCount || 0 };
    },

    /** 当前电台信号目标 / 实际增益（桥下 0.6，普通路面 1.0） */
    radioSignal() {
      const signal = radioSignalNow();
      const applied = Audio?.debug ? Audio.debug().radioSignalGain : signal;
      return { signal, applied: Math.round((applied ?? signal) * 1000) / 1000 };
    },

    /** 120 帧的帧率与渲染开销采样 */
    perf() {
      return new Promise((resolve) => {
        const info = renderer.info;
        info.autoReset = false;
        info.reset();
        let frames = 0, calls = 0, tris = 0;
        const t0 = performance.now();
        const tick = () => {
          calls += info.render.calls;
          tris += info.render.triangles;
          info.reset();
          if (++frames < 120) { requestAnimationFrame(tick); return; }
          const ms = performance.now() - t0;
          info.autoReset = true;
          resolve({
            fps: ms > 0 ? Math.round((frames * 1000) / ms) : 0,
            calls: Math.round(calls / frames),
            triangles: Math.round(tris / frames),
            pixelRatio: Math.round(renderer.getPixelRatio() * 100) / 100,
          });
        };
        requestAnimationFrame(tick);
      });
    },

    /**
     * 60 帧 rAF 采样（比 perf() 的 120 帧快一半，避免低帧率机器上超时）。
     * 返回 fps / draw call / 三角形 / pixelRatio / 画布尺寸。
     */
    frameStats(frames = 60) {
      return new Promise((resolve) => {
        const info = renderer.info;
        info.autoReset = false;
        info.reset();
        let n = 0, calls = 0, tris = 0;
        const t0 = performance.now();
        const tick = () => {
          calls += info.render.calls;
          tris += info.render.triangles;
          info.reset();
          if (++n < frames) { requestAnimationFrame(tick); return; }
          const ms = performance.now() - t0;
          info.autoReset = true;
          const gl = renderer.getContext();
          resolve({
            fps: ms > 0 ? Math.round((n * 1000) / ms) : 0,
            calls: Math.round(calls / n),
            triangles: Math.round(tris / n),
            pixelRatio: Math.round(renderer.getPixelRatio() * 100) / 100,
            canvas: `${gl.drawingBufferWidth}x${gl.drawingBufferHeight}`,
            css: `${window.innerWidth}x${window.innerHeight}`,
            quality: settings.quality,
          });
        };
        requestAnimationFrame(tick);
      });
    },

    /**
     * 同步帧成本探测：直接连续渲染 N 帧并用 readPixels 强制 GPU 同步。
     * 后台标签页的 rAF 会被 Chrome 限流到 1 Hz，rAF 帧率在那里没有意义；
     * 这里量的是单帧真实的 GPU + 提交成本（fps = 1000 / 平均帧耗时）。
     */
    frameCost(frames = 24) {
      const gl = renderer.getContext();
      const px = new Uint8Array(4);
      const info = renderer.info;
      info.autoReset = false;
      info.reset();
      const times = [];
      let calls = 0, tris = 0;
      for (let i = 0; i < frames; i++) {
        const t0 = performance.now();
        composer.render();
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        times.push(performance.now() - t0);
        calls += info.render.calls;
        tris += info.render.triangles;
        info.reset();
      }
      info.autoReset = true;
      const sorted = times.slice().sort((a, b) => a - b);
      const avg = times.reduce((s, v) => s + v, 0) / times.length;
      return {
        fps: Math.round(1000 / avg),
        frameMs: Math.round(avg * 100) / 100,
        medianMs: Math.round(sorted[Math.floor(sorted.length / 2)] * 100) / 100,
        p95Ms: Math.round(sorted[Math.floor(sorted.length * 0.95)] * 100) / 100,
        calls: Math.round(calls / frames),
        triangles: Math.round(tris / frames),
        pixelRatio: Math.round(renderer.getPixelRatio() * 100) / 100,
        canvas: `${gl.drawingBufferWidth}x${gl.drawingBufferHeight}`,
        quality: settings.quality,
      };
    },

    /**
     * 自适应渲染分辨率状态（调试 / 验证）。
     * 传一个数字可临时设定缩放（验证分辨率对帧成本的影响），无参只读。
     */
    renderScale(scale) {
      if (typeof scale === 'number' && Number.isFinite(scale)) {
        const preset = QUALITY_PRESETS[settings.quality] || QUALITY_PRESETS.low;
        const minScale = preset.scale ? preset.scale.min : 0.6;
        renderScale = clamp(Math.round(scale * 100) / 100, minScale, 1);
        lastScaleDir = 0;
        reverseRun = 0;
        applyRenderScale();
      }
      return {
        scale: Math.round(renderScale * 100) / 100,
        baseDpr: Math.round(basePixelRatio * 100) / 100,
        effectiveDpr: Math.round(renderer.getPixelRatio() * 100) / 100,
        budgetMs: Math.round(FRAME_BUDGET_MS * 10) / 10,
        medianMs: frameSampleCount ? Math.round(frameMedian() * 10) / 10 : null,
        samples: frameSampleCount,
        bloom: bloomPass.enabled,
        quality: settings.quality,
      };
    },

    /**
     * 自适应分辨率 / 自动降档总开关（截图与基准测试需要固定档位时用）：
     *   NBGame.debug.adapt(false) 冻结，NBGame.debug.adapt(true) 恢复
     */
    adapt(on) {
      if (on !== undefined) adaptEnabled = !!on;
      return adaptEnabled;
    },

    /**
     * 画面特效总览 / 开关（性能 A/B 对比用）：
     *   NBGame.debug.look()                       只读
     *   NBGame.debug.look({ grade:false })        临时关掉调色
     *   NBGame.debug.look({ contacts:false })     临时关掉接地阴影
     */
    look(fx) {
      if (fx && typeof fx === 'object') {
        if (fx.grade !== undefined) gradePass.enabled = !!fx.grade;
        if (fx.contacts !== undefined) contactShadows?.setEnabled(!!fx.contacts);
        if (fx.bloom !== undefined) bloomPass.enabled = !!fx.bloom;
        if (fx.pools !== undefined) lightPools?.setEnabled(!!fx.pools);
      }
      return {
        quality: settings.quality,
        grade: gradePass.enabled,
        gradeAberration: !!(gradePass.material.defines && gradePass.material.defines.GRADE_ABERR !== undefined),
        bloom: { enabled: bloomPass.enabled, strength: Math.round(bloomPass.strength * 100) / 100, threshold: Math.round(bloomPass.threshold * 100) / 100 },
        contacts: contactShadows ? { ...contactShadows.stats } : null,
        wet: city ? { ...city.render.wet } : null,
        pools: lightPools ? { ...lightPools.stats } : null,
        shadowMap: renderer.shadowMap.enabled ? (city?.shadowInfo?.() ?? null) : null,
        exposure: renderer.toneMappingExposure,
      };
    },

    /**
     * 后处理链句柄 + 尺寸快照（诊断用：黑块 / 尺寸不同步 / resize 验证）。
     * 返回真实对象与当前尺寸，仅供 CDP 探针读写，不进游戏逻辑。
     */
    post() {
      return {
        renderer, composer, renderPass, bloomPass, outputPass, gradePass,
        size: {
          css: [window.innerWidth, window.innerHeight],
          composer: [composer._width, composer._height, composer._pixelRatio],
          rendererPR: renderer.getPixelRatio(),
          canvas: [renderer.domElement.width, renderer.domElement.height],
          rt1: [composer.renderTarget1.width, composer.renderTarget1.height],
          bloomRes: [bloomPass.resolution.x, bloomPass.resolution.y],
          bloomBright: [bloomPass.renderTargetBright.width, bloomPass.renderTargetBright.height],
          bloomMip0: [bloomPass.renderTargetsHorizontal[0].width, bloomPass.renderTargetsHorizontal[0].height],
          bloomMip4: [bloomPass.renderTargetsHorizontal[4].width, bloomPass.renderTargetsHorizontal[4].height],
        },
      };
    },

    /** 调试：强制丢失 WebGL 上下文（验证「渲染中断」遮罩与恢复流程） */
    loseContext() {
      loseCtxExt = loseCtxExt || renderer.getContext().getExtension('WEBGL_lose_context');
      if (!loseCtxExt) return false;
      loseCtxExt.loseContext();
      return true;
    },

    /** 调试：让浏览器恢复上下文（必须紧随 loseContext） */
    restoreContext() {
      loseCtxExt = loseCtxExt || renderer.getContext().getExtension('WEBGL_lose_context');
      if (!loseCtxExt) return false;
      loseCtxExt.restoreContext();
      return true;
    },

    /** 调试：上下文当前是否处于丢失状态 */
    contextLost() {
      return contextLost;
    },

    /** 采样一段时间内每帧的垂直位移（楼梯/台阶手感） */
    maxStepY(ms = 4000) {
      return new Promise((resolve) => {
        const target = () => (player.inVehicle || player);
        let last = target().y ?? 0;
        let max = 0;
        const t0 = performance.now();
        const tick = () => {
          const y = target().y ?? 0;
          const dy = Math.abs(y - last);
          if (dy > max) max = dy;
          last = y;
          if (performance.now() - t0 < ms) { requestAnimationFrame(tick); return; }
          resolve({ max: Math.round(max * 1000) / 1000 });
        };
        requestAnimationFrame(tick);
      });
    },

    /** 格子属于哪个行政区 */
    district(cx, cy) {
      const id = G.map?.dist?.[cy * MAP_W + cx];
      return DISTRICTS[id]?.id ?? null;
    },

    /**
     * 某格附近最高的楼（city.buildingHeights 只有楼顶高度，没有包围盒）。
     * @param {number} cx 格坐标 x
     * @param {number} cy 格坐标 y
     * @param {number} [r] 半径（米），默认 60
     * @returns {{max:number, count:number} | null} 附近没有楼时返回 null
     */
    tallest(cx, cy, r = 60) {
      const list = city?.buildingHeights;
      if (!list || !list.length) return null;
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
      const c = cellToWorld(cx, cy);
      const reach = Number.isFinite(r) && r > 0 ? r : 60;
      let max = -Infinity, count = 0;
      for (const b of list) {
        if (Math.hypot(b.x - c.x, b.z - c.z) <= reach) {
          if (b.h > max) max = b.h;
          count++;
        }
      }
      return count ? { max: Math.round(max * 100) / 100, count } : null;
    },

    /** 切天气（'clear' | 'rain' | …，非法值忽略） */
    setWeather(kind) {
      setWeather(kind);
      return G.weather?.kind ?? null;
    },

    /** 两点 3D 视线判定（眼高 +1.2） */
    losCheck(a, b) {
      if (!a || !b) return null;
      return lineOfSight(a.x, (a.y ?? 0) + 1.2, a.z, b.x, (b.y ?? 0) + 1.2, b.z);
    },

    /**
     * 民用 AI 车偏离最近车道中线的最大值（米）。
     *
     * **按模拟步采样，不按墙钟。** 以前这里用 requestAnimationFrame 计时，
     * 于是「30 秒」在 1–2 fps 的后台标签页里只覆盖了 ~1.5 s 的模拟（一帧最多
     * 只补 MAX_STEPS 步），量出来的数字没有意义。现在改成累加 seconds × 60 个
     * **模拟步**（即 seconds 秒游戏内时间），每一步都由 main.js 的 G.onSimStep
     * 通知采样一次 —— 和帧率、标签页是否被节流都无关。
     *
     * 浏览器可能把后台标签页压到 1 fps，所以另设一个墙钟兜底（默认 180 s）：
     * 超时就带着 throttled: true 返回已采到的样本，而不是永远挂着。
     *
     * 过滤口径：只统计民用交通车，任务车（逃跑 / 护送 / 尾行 / 目标 / 罪犯）
     * 与警车 / 路障车可以合法离开车道。
     */
    laneDeviation(seconds = 30, opts = {}) {
      const simSteps = Math.max(1, Math.round(seconds * 60));
      const wallLimitMs = opts.wallLimitMs ?? 180000;
      return new Promise((resolve) => {
        const net = G.roadnet;
        const prevHook = G.onSimStep;
        const t0 = performance.now();
        let max = 0;
        let samples = 0;          // 采样的车·步数
        let overFrames = 0;       // 超过 1.2 m 的车·步数
        let steps = 0;            // 已完成的模拟步
        let done = false;
        /* 分布统计：用直方图算分位数，避免为每个样本分配数组元素。
           桶宽 5 cm、覆盖 0…40 m；40 m 以上归入溢出桶（只影响 p100）。 */
        const BIN = 0.05, NBINS = 800;
        const hist = new Uint32Array(NBINS);
        let overflow = 0;
        /* 四个状态各一份：普通车道的行驶 / 静止，连接段的行驶 / 静止。
           分类用「车自己所在的车道」而不是最近车道 —— 要回答的是
           「这条路走得好不好」，不是「离最近任何线多远」。 */
        const groups = {};
        for (const k of ['lane_moving', 'lane_stopped', 'link_moving', 'link_stopped']) {
          groups[k] = { n: 0, over: 0, max: 0, hist: new Uint32Array(NBINS), overflow: 0 };
        }
        const pct = (h, n, of, q) => {
          if (!n) return 0;
          const want = n * q;
          let acc = 0;
          for (let i = 0; i < NBINS; i++) {
            acc += h[i];
            if (acc >= want) return Math.round(i * BIN * 100) / 100;
          }
          return of ? 40 : Math.round((NBINS - 1) * BIN * 100) / 100;
        };
        const statsOf = (g) => ({
          n: g.n,
          max: Math.round(g.max * 100) / 100,
          over: g.over,
          overShare: g.n ? Math.round(g.over / g.n * 10000) / 100 : 0,
          p50: pct(g.hist, g.n, g.overflow, 0.5),
          p90: pct(g.hist, g.n, g.overflow, 0.9),
          p95: pct(g.hist, g.n, g.overflow, 0.95),
          p99: pct(g.hist, g.n, g.overflow, 0.99),
        });
        const finish = (throttled) => {
          if (done) return;
          done = true;
          // 还原钩子：别把别的探针的订阅覆盖掉
          if (G.onSimStep === onStep) G.onSimStep = prevHook || null;
          resolve({
            max: Math.round(max * 100) / 100,
            samples,
            overFrames,
            overShare: samples ? Math.round(overFrames / samples * 10000) / 100 : 0,
            seconds,
            simSteps: steps,
            vehicles: G.vehicles.filter((v) => v.driver === 'ai' && !v.destroyed).length,
            throttled: !!throttled,
            /* 分布（p50/p90/p95/p99）与按 车道/连接段 × 行驶/静止 的分组 */
            p50: pct(hist, samples, overflow, 0.5),
            p90: pct(hist, samples, overflow, 0.9),
            p95: pct(hist, samples, overflow, 0.95),
            p99: pct(hist, samples, overflow, 0.99),
            byState: {
              lane_moving: statsOf(groups.lane_moving),
              lane_stopped: statsOf(groups.lane_stopped),
              link_moving: statsOf(groups.link_moving),
              link_stopped: statsOf(groups.link_stopped),
            },
          });
        };
        const onStep = () => {
          if (done) return;
          steps++;
          if (net) {
            for (const v of G.vehicles) {
              if (v.driver !== 'ai' || v.destroyed) continue;
              if (v.isPolice || v.roadblock) continue;
              if (v.isFleeing || v.isTailing || v.isTarget || v.isCriminal || v.escort) continue;
              const dev = nearestSegmentDist(net, v.x, v.z);
              samples++;
              if (dev > 1.2) overFrames++;
              if (dev > max) max = dev;
              /* 直方图（零分配：只写预分配的桶） */
              if (dev >= 40) overflow++;
              else hist[(dev / BIN) | 0]++;
              const moving = Math.abs(v.speed) >= 2;
              const g = groups[(v.lane && v.lane.isLink ? 'link_' : 'lane_') + (moving ? 'moving' : 'stopped')];
              if (g) {
                g.n++;
                if (dev > 1.2) g.over++;
                if (dev > g.max) g.max = dev;
                if (dev >= 40) g.overflow++;
                else g.hist[(dev / BIN) | 0]++;
              }
            }
          }
          if (steps >= simSteps) { finish(false); return; }
          // 墙钟兜底：标签页被节流时也能带着部分样本返回
          if (performance.now() - t0 >= wallLimitMs) finish(true);
        };
        G.onSimStep = onStep;
      });
    },

    /** 当前速度（m/s） */
    speed() {
      return player.inVehicle ? Math.abs(player.inVehicle.speed) : Math.hypot(player.vx, player.vz);
    },
  },
};
