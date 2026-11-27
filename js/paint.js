/* ============================================================
   paint.js — 喷漆店 Pay 'n' Spray
   GTA 的招牌机制：把车开进车库、停稳两秒，车漆换新、车修好、
   通缉清零。店门口有条发光的入口光带，夜里一眼认得出来。
   ------------------------------------------------------------
   · 车库是程序化几何：三面墙 + 顶 + 朝路的敞口，直接加进动态场景，
     不进 city.js 的静态合批（不占 draw-call 预算）
   · 触发判定只有 3 个固定点：每帧 3 次距离测试，没有 O(n²)
   · 计时全部走固定步长 dt=1/60（由 main.js 的 step 调用）
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, terrainHeightAt } from './state.js';
import { cellToWorld, LANDMARKS } from './mapdata.js';
import { clearWanted } from './wanted.js';
import { clearPursuit } from './police.js';
import { vehicleMesh } from './vehicles.js';
import { showHint } from './street.js';

/* ---------------- 参数 ---------------- */

const FEE = 100;            // 喷漆费（GTA 是 $100）
const DWELL = 2.0;          // 在车库里停稳多久才喷漆
const STOP_SPEED = 2;       // |speed| 小于这个值才算「停稳」
const ENTER_R = 6.8;        // 车库中心的触发半径
const COOLDOWN = 20;        // 喷完漆的冷却，防止刷
const REFUSE_CD = 3;        // 没钱时的冷却，防止每帧弹提示

/* 车库尺寸（局部坐标：+x 朝路，±z 是两侧墙） */
const DEPTH = 11;           // 进深
const WIDTH = 10.4;         // 内宽
const WALL_T = 0.6;         // 墙厚
const WALL_H = 4.2;         // 净高
const ROOF_T = 0.36;
const HALF_D = DEPTH / 2;
const HALF_W = WIDTH / 2;

/* ---------------- 门店位置（确定性） ---------------- */

/**
 * 三家店都挑在「地标保留区 / 绿地」的临路格上：
 *   · 洪崖洞（58,63）朝南面路  —— 离出生点 150 米，开局就能摸到
 *   · 磁器口（47,50）朝东面路  —— 老城西侧
 *   · 江北（84,37）朝东面路    —— 索道站旁边
 * 这些格 city.js 不建楼、props.js 也不放杂物，车位是干净的平地。
 */
const anchorCell = (id) => {
  const landmark = LANDMARKS.find((l) => l.id === id);
  if (!landmark) throw new Error(`Unknown landmark ${id}`);
  return { cx: landmark.cx, cy: landmark.cy };
};
const SITES = [
  { id: 'hongyadong', name: '洪崖洞喷漆', ...anchorCell('safehouse'), dx: 0, dz: 1 },
  { id: 'ciqikou',    name: '沙坪坝喷漆', ...anchorCell('radio'),     dx: 1, dz: 0 },
  { id: 'jiangbei',   name: '江北喷漆',   ...anchorCell('depot'),     dx: 1, dz: 0 },
];

/**
 * 三家喷漆店（给 minimap / 存档 / 调试用）。
 * x,z 是车位（车库内部中心）的世界坐标；angle 是把局部 +x 转到朝路方向。
 */
export const SPRAY_SHOPS = SITES.map((s) => {
  const w = cellToWorld(s.cx, s.cy);
  const x = w.x + s.dx * (HALF_D + 4.0);
  const z = w.z + s.dz * (HALF_D + 4.0);
  return {
    id: s.id, name: s.name, cx: s.cx, cy: s.cy,
    x, z,
    dx: s.dx, dz: s.dz,
    angle: Math.atan2(-s.dz, s.dx),
    cool: 0,                 // 冷却（秒）
  };
});

/* ---------------- 运行时状态 ---------------- */

let shellGroup = null;
let signTex = null;
let stripMat = null;

let activeShop = null;       // 当前停在哪个车库里
let dwell = 0;               // 已停稳的时间
let flash = 0;               // 屏幕闪白剩余时间
let flashEl = null;          // 闪白层（首次喷漆时创建）
let paintIndex = 0;          // 喷漆色轮换（确定性，便于复现）

/** 可用车漆（和路段上的车有明显区分，喷完一眼看得出换过漆） */
const PAINT_COLORS = [
  0xd42b6b, 0x3d9bd6, 0x2fbf8a, 0xf2b21c, 0xb03a4a,
  0x2b3a67, 0x8a2f9a, 0xe6e1d2, 0x4a7ac8, 0x6d2230,
];

/* ---------------- 几何小工具 ---------------- */

/**
 * 把若干带颜色的盒子烘成一个几何（顶点色）。
 * 与 vehicles.js / npc.js 同一套做法：避免为 3 个店面引入额外依赖。
 */
function mergeParts(parts) {
  const geos = parts.map((part) => {
    const g = part.geo;
    if (part.rotY) g.rotateY(part.rotY);
    if (part.rotX) g.rotateX(part.rotX);
    g.translate(part.x || 0, part.y || 0, part.z || 0);
    const col = new THREE.Color(part.color != null ? part.color : 0xffffff);
    const n = g.attributes.position.count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      arr[i * 3] = col.r; arr[i * 3 + 1] = col.g; arr[i * 3 + 2] = col.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    return g;
  });

  let total = 0, totalIdx = 0;
  for (const g of geos) {
    total += g.attributes.position.count;
    totalIdx += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  const uv = new Float32Array(total * 2);
  const idx = new Uint32Array(totalIdx);
  let o = 0, io = 0;
  for (const g of geos) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array, o * 3);
    nor.set(g.attributes.normal.array, o * 3);
    col.set(g.attributes.color.array, o * 3);
    if (g.attributes.uv) uv.set(g.attributes.uv.array, o * 2);
    if (g.index) {
      const src = g.index.array;
      for (let k = 0; k < src.length; k++) idx[io++] = src[k] + o;
    } else {
      for (let k = 0; k < n; k++) idx[io++] = o + k;
    }
    o += n;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

/** 招牌贴图：所有店共用一张（省一份纹理上传） */
function makeSignTexture() {
  if (signTex) return signTex;
  const c = document.createElement('canvas');
  c.width = 512; c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#08141c';
  g.fillRect(0, 0, 512, 128);
  g.strokeStyle = '#3df0ff';
  g.lineWidth = 7;
  g.strokeRect(6, 6, 500, 116);
  g.fillStyle = '#3df0ff';
  g.font = 'bold 66px "Arial Black", Arial, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('SPRAY 喷漆', 256, 70);
  signTex = new THREE.CanvasTexture(c);
  signTex.colorSpace = THREE.SRGBColorSpace;
  return signTex;
}

/* ---------------- 搭建 ---------------- */

/**
 * 建三家喷漆店，返回它们的碰撞盒（交给 main.js 一起进碰撞索引）。
 * 必须在 buildColliderIndex 之前调用。
 * @returns {Array<{x,z,hw,hd,h}>}
 */
export function initPaint(scene) {
  const colliders = [];
  if (!scene) return colliders;

  shellGroup = new THREE.Group();
  shellGroup.name = 'PaintShops';
  scene.add(shellGroup);

  const shellMat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.88, metalness: 0.02,
  });
  if (!stripMat) {
    stripMat = new THREE.MeshBasicMaterial({
      color: 0x3df0ff, transparent: true, opacity: 0.55,
      blending: THREE.AdditiveBlending, depthWrite: false,
      side: THREE.DoubleSide, toneMapped: false,
    });
  }
  const signMat = new THREE.MeshBasicMaterial({
    map: makeSignTexture(), toneMapped: false,
  });

  const wallColor = 0x6b707a;
  const wallColor2 = 0x5d626c;
  const roofColor = 0x3a3f48;

  for (const shop of SPRAY_SHOPS) {
    const base = terrainHeightAt(shop.x, shop.z);

    /* --- 外壳：两面侧墙 + 后墙 + 顶（一次合批，1 个 mesh） ---
       没有地台：车辆的 y 由 terrainHeightAt 决定，铺一块抬高的板子只会让
       车陷进去。墙面往下多埋 1.2 米，坡地上也不会露出墙脚。 */
    const parts = [];
    for (const s of [-1, 1]) {
      parts.push({
        geo: new THREE.BoxGeometry(DEPTH, WALL_H + 1.2, WALL_T),
        x: 0, y: (WALL_H - 1.2) * 0.5, z: s * (HALF_W + WALL_T * 0.5),
        color: s > 0 ? wallColor : wallColor2,
      });
    }
    parts.push({
      geo: new THREE.BoxGeometry(WALL_T, WALL_H + 1.2, WIDTH + WALL_T * 2),
      x: -(HALF_D + WALL_T * 0.5), y: (WALL_H - 1.2) * 0.5,
      color: wallColor2,
    });
    // 顶（略微朝路面出挑，给招牌一个檐口）
    parts.push({
      geo: new THREE.BoxGeometry(DEPTH + WALL_T * 2 + 0.9, ROOF_T, WIDTH + WALL_T * 2 + 0.7),
      x: -0.2, y: WALL_H + ROOF_T * 0.5,
      color: roofColor,
    });
    // 门楣：敞口上方的一道横梁，车顶轮廓有了边界
    parts.push({
      geo: new THREE.BoxGeometry(WALL_T, 0.9, WIDTH + WALL_T * 2),
      x: HALF_D + WALL_T * 0.5, y: WALL_H - 0.45,
      color: wallColor2,
    });
    // 两侧立柱防撞黄黑条纹 + 侧壁立筋 + 后墙喷漆空压储气罐 + 屋顶排气管
    for (const s of [-1, 1]) {
      for (let hIdx = 0; hIdx < 4; hIdx++) {
        parts.push({
          geo: new THREE.BoxGeometry(0.18, 0.48, 0.36),
          x: HALF_D + WALL_T + 0.04, y: 0.45 + hIdx * 0.55, z: s * (HALF_W + 0.14),
          color: (hIdx % 2 === 0) ? 0xeab31c : 0x161820,
        });
      }
      for (let rIdx = -1; rIdx <= 1; rIdx++) {
        parts.push({
          geo: new THREE.BoxGeometry(0.22, WALL_H - 0.2, 0.14),
          x: rIdx * 3.2, y: WALL_H * 0.5, z: s * (HALF_W - 0.04),
          color: 0x484d58,
        });
      }
    }
    const tankGeo = new THREE.CylinderGeometry(0.45, 0.45, 1.5, 10);
    parts.push({ geo: tankGeo, x: -(HALF_D - 0.7), y: 0.75, z: -(HALF_W - 0.8), color: 0x265872 });
    parts.push({ geo: new THREE.BoxGeometry(1.8, 1.4, 0.5), x: -(HALF_D - 0.4), y: 1.2, z: HALF_W - 1.1, color: 0x3b404c });
    parts.push({ geo: new THREE.CylinderGeometry(0.28, 0.34, 1.2, 8), x: -1.5, y: WALL_H + ROOF_T + 0.5, z: 0, color: 0x525864 });

    const shell = new THREE.Mesh(mergeParts(parts), shellMat);
    shell.position.set(shop.x, base, shop.z);
    shell.rotation.y = shop.angle;
    shell.castShadow = true;
    shell.receiveShadow = true;
    shellGroup.add(shell);

    /* --- 室内冷白日光灯管（让喷漆车库内部不黑洞） --- */
    const tube = new THREE.Mesh(
      new THREE.BoxGeometry(DEPTH * 0.7, 0.10, 0.22),
      new THREE.MeshBasicMaterial({ color: 0xdcf4ff, toneMapped: false })
    );
    tube.position.set(shop.x, base + WALL_H - 0.18, shop.z);
    tube.rotation.y = shop.angle;
    tube.userData.noShadow = true;
    shellGroup.add(tube);

    /* --- 招牌：贴在门楣正面，朝路 --- */
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(7.4, 1.5), signMat);
    sign.position.set(shop.x + shop.dx * (HALF_D + WALL_T + 0.04), base + WALL_H + 0.86,
      shop.z + shop.dz * (HALF_D + WALL_T + 0.04));
    // 平面法线默认 +z；先转到「朝路」（局部 +x），再跟外壳同一个 yaw
    sign.rotation.set(0, shop.angle + Math.PI / 2, 0);
    sign.userData.noShadow = true;
    shellGroup.add(sign);

    /* --- 入口光带：地上一条青色发光条，夜里就是招牌 --- */
    const stripGeo = new THREE.PlaneGeometry(2.0, WIDTH - 1.2);
    stripGeo.rotateX(-Math.PI / 2);
    const strip = new THREE.Mesh(stripGeo, stripMat);
    strip.position.set(shop.x + shop.dx * (HALF_D - 1.1), base + 0.035,
      shop.z + shop.dz * (HALF_D - 1.1));
    strip.rotation.y = shop.angle;
    strip.renderOrder = 2;
    strip.userData.noShadow = true;
    shellGroup.add(strip);

    /* --- 碰撞：侧墙 + 后墙（敞口不挡，车要能开进去） --- */
    const fx = shop.dx, fz = shop.dz;
    const rx = -shop.dz, rz = shop.dx;
    const push = (fOff, rOff, fHalf, rHalf) => {
      colliders.push({
        x: shop.x + fx * fOff + rx * rOff,
        z: shop.z + fz * fOff + rz * rOff,
        hw: Math.abs(fx) * fHalf + Math.abs(rx) * rHalf,
        hd: Math.abs(fz) * fHalf + Math.abs(rz) * rHalf,
        h: base + WALL_H,   // 与 city.js 一致：h 是绝对高度（车辆用 v.y > b.h 跳过）
      });
    };
    push(0, HALF_W + WALL_T * 0.5, HALF_D, WALL_T * 0.5);
    push(0, -(HALF_W + WALL_T * 0.5), HALF_D, WALL_T * 0.5);
    push(-(HALF_D + WALL_T * 0.5), 0, WALL_T * 0.5, HALF_W + WALL_T);
  }

  return colliders;
}

/* ---------------- 喷漆 ---------------- */

/**
 * 重建车辆网格（换色）。
 * 车漆是烘进顶点色的，改 v.color 只能重新放样。
 *
 * 释放策略：先建新网格，再按「新网格用到的材质 / 贴图」求差集。
 * 这样不必知道 vehicles.js 里哪些是模块级共享材质（车漆 vcMat、轮毂
 * wheelMat、头灯光斑 poolTex），只释放这辆车独有、且新网格不再用的
 * 那一批（玻璃、车灯、车牌贴图、警灯贴纸）—— 场上只剩一辆车时也安全。
 */
function rebuildVehicleMesh(v) {
  const old = v.mesh;
  if (old && old.parent) old.parent.remove(old);
  v.mesh = null;
  const fresh = vehicleMesh(v);      // 用新的 v.color 重新放样，并摆回位姿

  if (!old) return;

  const keepMats = new Set();
  const keepMaps = new Set();
  fresh.traverse((n) => {
    if (!n.isMesh) return;
    const ms = Array.isArray(n.material) ? n.material : [n.material];
    for (const m of ms) {
      if (!m) continue;
      keepMats.add(m);
      if (m.map) keepMaps.add(m.map);
    }
  });

  old.traverse((n) => {
    if (!n.isMesh) return;
    if (n.geometry) n.geometry.dispose();
    const ms = Array.isArray(n.material) ? n.material : [n.material];
    for (const m of ms) {
      if (!m || keepMats.has(m)) continue;
      if (m.map && !keepMaps.has(m.map)) m.map.dispose();
      m.dispose();
    }
  });
}

/** 换一个和现在不同的车漆，然后重建网格 */
function repaint(v) {
  let next = PAINT_COLORS[paintIndex++ % PAINT_COLORS.length];
  if (next === v.color) next = PAINT_COLORS[paintIndex++ % PAINT_COLORS.length];
  v.color = next;
  rebuildVehicleMesh(v);
}

/** 闪一下：由模拟步驱动力度，不用 CSS 过渡（避免依赖真实帧率） */
function applyFlash() {
  if (!flashEl) return;
  const a = flash / 1.1;
  flashEl.style.opacity = (a * a * 0.85).toFixed(3);
}

/** 屏幕闪白层：paint.js 自己建，不碰 #fade（那边是过场用的深色遮罩） */
function ensureFlashEl() {
  if (flashEl) return flashEl;
  const el = document.createElement('div');
  el.id = 'paintflash';
  el.style.cssText = [
    'position:fixed', 'inset:0', 'pointer-events:none', 'z-index:40',
    'background:radial-gradient(circle at 50% 55%, #ffffff 0%, #cfe4ff 45%, #8fb6ff 100%)',
    'opacity:0', 'transition:none', 'mix-blend-mode:screen',
  ].join(';');
  document.body.appendChild(el);
  flashEl = el;
  return el;
}

/** 完成一次喷漆：扣钱、换漆、修满、清通缉、清追捕 */
function respray(shop, v) {
  if (G.money < FEE) {
    shop.cool = REFUSE_CD;
    showHint(`喷漆要 <b>$${FEE}</b> · 钱不够`);
    return;
  }
  G.money -= FEE;
  shop.cool = COOLDOWN;

  /* 开着抢来的警车进来：先摘掉警车身份再清场。
     clearPursuit 会把 G.vehicles 里所有 isPolice 的车连网格一起删掉，
     不摘标记的话正开的这台会被当场抹掉 —— 人还坐在里面。 */
  if (v.isPolice) {
    v.isPolice = false;
    v.sirenOn = false;
  }

  repaint(v);
  v.hp = v.maxHp;
  v.onFire = false;
  v.fireFuse = undefined;
  v.fireWarned = false;
  clearWanted();
  clearPursuit();          // 追捕车当场撤掉，否则一出门又被咬住

  flash = 1.1;
  ensureFlashEl();
  applyFlash();
  G.audio?.sfx('pickup');
  G.stats && (G.stats.resprays = (G.stats.resprays || 0) + 1);
  showHint(`<b>${shop.name}</b> 完工 · <b>-$${FEE}</b> · 通缉清零`);
}

/* ---------------- 每帧（固定步长） ---------------- */

/**
 * 喷漆店更新。只应在 main.js 的 step() 里调用，dt 恒为 1/60。
 */
export function updatePaint(dt) {
  // 闪白衰减：固定步长推进，帧率无关
  if (flash > 0) {
    flash = Math.max(0, flash - dt);
    applyFlash();
  }

  for (const s of SPRAY_SHOPS) {
    if (s.cool > 0) s.cool = Math.max(0, s.cool - dt);
  }

  const p = G.player;
  const v = p && p.inVehicle;
  if (!v || v.destroyed) {
    activeShop = null;
    dwell = 0;
    return;
  }

  // 3 家店，3 次距离测试
  let shop = null, bestD = ENTER_R;
  for (const s of SPRAY_SHOPS) {
    const d = Math.hypot(v.x - s.x, v.z - s.z);
    if (d < bestD) { bestD = d; shop = s; }
  }

  if (!shop) { activeShop = null; dwell = 0; return; }
  if (shop !== activeShop) { activeShop = shop; dwell = 0; }

  // 必须停稳：还在动 / 正在倒车都不算
  if (Math.abs(v.speed) >= STOP_SPEED) { dwell = 0; return; }
  if (shop.cool > 0) { dwell = 0; return; }

  dwell += dt;
  if (dwell < DWELL) return;
  dwell = 0;
  respray(shop, v);
}

/** 调试/存档用：当前停在哪家店、进度多少 */
export function paintState() {
  return { shop: activeShop ? activeShop.id : null, dwell, flash };
}
