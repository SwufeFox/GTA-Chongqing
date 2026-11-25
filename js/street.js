/* ============================================================
   street.js — 街头玩法
   GTA 的核心不是剧情，是「在城市里搞事」：
     · 停着的车可以抢
     · 地上散着现金，开了就有
     · 路人可以打，可以撞
     · 干得越大，通缉越高，警察越多
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, resolveCollisions, worldToCell, isDrivable, terrainHeightAt } from './state.js';
import { clamp, randRange, randInt, pick, makeRng } from './core.js';
import { circleVsOBB } from './physics.js';
import { reportCrime } from './wanted.js';
import { spawnPed, spawnPedCar, flinchPedsAround } from './npc.js';
import { damageNpc } from './combat.js';
import { actorWorldPos, canTakePickup } from './pickups.js';

const rng = makeRng(4711);

/* ---------------- 街头提示与前照灯 ---------------- */

/**
 * 每帧：更新近身抢车提示（移除穿插地形的廉价地面灯光片，车灯照明交由真实 SpotLight）
 */
export function updateStreetMarkers() {
  const p = G.player;
  if (!p) return;

  // 步行靠近可抢车辆时给出简洁提示，同时附近车主受到惊吓
  if (!p.inVehicle) {
    let nearCar = null, bestD = 4.6;
    for (const v of G.vehicles) {
      if (v.destroyed || v.driver === 'player') continue;
      const d = Math.hypot(v.x - p.x, v.z - p.z);
      if (d < bestD) { bestD = d; nearCar = v; }
    }
    if (nearCar && hintTimer <= 0) {
      const el = document.getElementById('hint');
      if (el) {
        el.innerHTML = `按 <b>F</b> 抢车 · ${nearCar.spec?.label || '车辆'}`;
        el.classList.add('show');
        promptHintActive = true;
      }
    } else if (!nearCar && promptHintActive && hintTimer <= 0) {
      document.getElementById('hint')?.classList.remove('show');
      promptHintActive = false;
    }
  } else if (promptHintActive && hintTimer <= 0) {
    document.getElementById('hint')?.classList.remove('show');
    promptHintActive = false;
  }
}

let promptHintActive = false;
/** 玩家车的前照灯光斑 */
let headlightGlow = null;

/** 柔光贴图：径向渐变，避免硬边 */
function makeSoftGlow() {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(S / 2, S / 2, 2, S / 2, S / 2, S / 2);
  g.addColorStop(0, 'rgba(255,240,200,0.95)');
  g.addColorStop(0.45, 'rgba(255,230,170,0.42)');
  g.addColorStop(1, 'rgba(255,220,150,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** 初始化街头效果 */
export function initStreet(scene) {
  headlightGlow = null;
}

/* ---------------- 街头现金 ---------------- */

const CASH_DROP_VALUES = [10, 20, 40, 60, 100];

/**
 * 在玩家附近撒一点现金（路边、地上）
 * 开着车压过去就能捡到。
 */
export function dropCash(x, z, value) {
  if (!G.scene) return null;
  const geo = new THREE.PlaneGeometry(0.55, 0.36);
  const mat = new THREE.MeshBasicMaterial({
    color: 0x3fa85e, transparent: true, opacity: 0.55,
    side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.rotation.x = -Math.PI / 2;
  const y = terrainHeightAt(x, z) + 0.1;
  mesh.position.set(x, y, z);
  G.scene.add(mesh);

  const item = { mesh, x, z, y, value, taken: false, life: 45 };
  G.pickups.push(item);
  return item;
}

/**
 * 生成一批街头现金（分散在道路边）
 */
export function seedStreetCash(count = 40) {
  const map = G.map;
  if (!map) return;
  let placed = 0, guard = 0;
  while (placed < count && guard++ < count * 40) {
    const cx = randInt(rng, 4, 115);
    const cy = randInt(rng, 4, 85);
    const i = cy * 120 + cx;
    if (map.cells[i] !== 1) continue;
    if (!map.road[i]) continue;         // 撒在路上，压过去能捡
    const w = { x: (cx + 0.5) * 30 - 1800, z: (cy + 0.5) * 30 - 1350 };
    dropCash(w.x + randRange(rng, -6, 6), w.z + randRange(rng, -6, 6),
      pick(rng, CASH_DROP_VALUES));
    placed++;
  }
}

/**
 * 现金被车压到 / 人走过 → 收进口袋
 */
export function updateStreetCash(dt) {
  const p = G.player;
  if (!p) return;
  for (let i = G.pickups.length - 1; i >= 0; i--) {
    const it = G.pickups[i];
    if (it.kind) continue;               // 其它拾取物（弹药等）另行处理
    it.life -= dt;
    if (it.life <= 0) {
      G.scene.remove(it.mesh);
      it.mesh.geometry.dispose();
      it.mesh.material.dispose();
      G.pickups.splice(i, 1);
      continue;
    }
    const a = actorWorldPos(p);
    const reach = p.inVehicle ? 4.5 : 2.2;
    if (canTakePickup(a.y, it, a.x, a.z, reach)) {
      G.money += it.value;
      G.audio?.sfx('pickup');
      G.scene.remove(it.mesh);
      it.mesh.geometry.dispose();
      it.mesh.material.dispose();
      G.pickups.splice(i, 1);
      showCashToast(it.value);
    }
  }
}

function showCashToast(v) {
  if (G.showToast) { G.showToast(`$${v}`, '捡到了'); return; }
  const el = document.getElementById('toast');
  if (!el) return;
  el.innerHTML = `$${v}<small>捡到了</small>`;
  el.classList.add('show');
}

/* ---------------- 撞人 ---------------- */

/**
 * 车辆撞到行人：人飞出去，血迹/倒地，加热度
 */
export function checkPedImpacts() {
  const p = G.player;
  const car = p.inVehicle;
  if (!car) return;
  const sp = Math.abs(car.speed);
  if (sp < 2.2) return;
  const hw = car.spec.len * 0.5, hd = car.spec.wid * 0.5;
  for (const npc of G.npcs) {
    if (npc.dead) continue;
    if (npc.hitBy === car) continue;      // 同一辆车只撞一次
    /* 用车体 OBB 判定：旧写法的 car.radius + 1.4 是半径 3 米的圆，
       会把车侧 2 米外、其实没碰到车的行人整片撞飞。 */
    if (!circleVsOBB(npc.x, npc.z, npc.radius, car.x, car.z, hw, hd, car.angle)) continue;
    if (Math.abs((npc.y ?? 0) - (car.y ?? 0)) > 2.2) continue;   // 桥上下不算
    npc.hitBy = car;
    const dir = Math.atan2(npc.z - car.z, npc.x - car.x);
    const fly = clamp(sp * 0.9, 4.5, 14);
    const dirX = Math.cos(dir), dirZ = Math.sin(dir);
    // 死亡 / 击退 / 开枪杀人的热度都走 combat.js，绕开平民过滤与掉落的两套逻辑
    damageNpc(npc, 999, dirX, dirZ);
    npc.knockVx = dirX * fly;
    npc.knockVz = dirZ * fly;
    G.audio?.sfx('hurt');
    if (rng() < 0.75) dropCash(npc.x, npc.z, pick(rng, CASH_DROP_VALUES));
    G.camShake = Math.max(G.camShake || 0, 0.20);
    if (G.stats) G.stats.pedsHit = (G.stats.pedsHit || 0) + 1;
  }
}

/* ---------------- 抢车 ---------------- */

/**
 * 这辆车里现在到底有没有人开着？
 * 必须用「诚实」的判断：createVehicle 给 police / taxi 的默认 occupants 是 1，
 * 而路边停放车（maintainParkedCars）恰好也爱刷出租车 —— 只看 occupants
 * 会给空无一人的停放出租车凭空变出一个司机。
 */
function hasOccupant(v) {
  if (v.parked) return false;                 // 路边停放车：车主不在车上
  if (v.driver === 'ai') return true;         // 交通车
  if (v.driver === 'pursuit') return true;    // 追捕警车
  if (v.roadblock) return false;              // 路障车的人已经站在车外了
  if (v.driver) return true;
  return (v.occupants || 0) > 0;
}

/** 该点是否被建筑/路缘卡住（半径 r 的圆） */
function blockedAt(x, z, r) {
  if (!G.colliders) return false;
  const list = G.colliders.query(x, z, r);
  for (const b of list) {
    const nx = Math.max(b.x - b.hw, Math.min(x, b.x + b.hw));
    const nz = Math.max(b.z - b.hd, Math.min(z, b.z + b.hd));
    if (Math.hypot(x - nx, z - nz) < r) return true;
  }
  return false;
}

/**
 * 把司机从车里赶出来，站在车身左侧（左舵车的驾驶位），并让他逃开。
 * 车门那一侧贴着墙时换副驾驶侧，再不行就丢到车尾。
 * @returns 被赶下车的行人（没人生成时返回 null）
 */
function ejectDriver(v) {
  const a = v.angle;
  const side = (v.wid || 2) * 0.5 + 1.0;
  // 世界前向 = (cos, sin)；左舵驾驶位在局部 +z（车左侧），
  // 该侧映射到世界 (-sin, cos)。旧代码多了一个负号，司机总从副驾侧下车。
  let px = v.x - Math.sin(a) * side;
  let pz = v.z + Math.cos(a) * side;

  if (blockedAt(px, pz, 0.8)) {
    px = v.x + Math.sin(a) * side;
    pz = v.z - Math.cos(a) * side;
    if (blockedAt(px, pz, 0.8)) {
      const back = (v.len || 4.4) * 0.5 + 1.1;
      px = v.x - Math.cos(a) * back;
      pz = v.z - Math.sin(a) * back;
    }
  }

  const ped = spawnPed(px, pz);
  if (!ped) return null;
  ped.angle = a + Math.PI;      // 下车先面朝车头反方向
  spawnPedCar(ped);             // 被抢车的车主：恐慌、跑开
  return ped;
}

/** 查找最近的可抢车辆（未炸、非玩家当前驾驶） */
export function findStealableVehicle(player, vehicles) {
  let best = null, bestD = 4.6;
  for (const v of vehicles) {
    if (v.destroyed) continue;
    if (v.driver === 'player') continue;
    const d = Math.hypot(v.x - player.x, v.z - player.z);
    if (d < bestD) { bestD = d; best = v; }
  }
  return best;
}

/**
 * 玩家实际进入指定车辆（在平跑动画结束或立即抢车时调用）。
 * @param {object} player
 * @param {object} best  目标载具
 * @param {{silent?:boolean}} [opts] silent：剧情/检查点恢复用 —— 不报案、不弹地名横幅
 *（引擎声与电台照常），避免恢复载具时被路人目击而误上星。
 */
export function boardVehicle(player, best, opts = {}) {
  if (!best || best.destroyed || best.driver === 'player') return false;

  // 车上有人：先把人赶下去（只有原本真有司机才赶）
  const occupied = hasOccupant(best);
  if (occupied) {
    ejectDriver(best);
    best.wasAi = false;
  }

  best.driver = 'player';
  best.parked = false;          // 抢来的路边车不再算「停放」，交给常规载具物理
  best.ctrlMode = 'auto';       // 路障/追捕车被抢后恢复玩家操控
  best.roadblock = false;
  best.crewOut = false;
  best.escortDest = null;
  best.occupants = 0;           // 现在车里只剩玩家
  best.speed *= 0.35;           // 抢车门一脚刹住，别直接继承 AI 全速飞出去
  best.vx *= 0.35;
  best.vz *= 0.35;
  player.inVehicle = best;
  G.inVehicle = best;
  player.obj.visible = false;
  G.audio?.sfx('engine_start');
  G.audio?.startRadio(G.radioIndex);
  if (!opts.silent) {
    G.showPlace?.(best.spec?.label || '车辆', 'car');
    // 抢车会被车主和路人看见（GTA：有人报警就上星）
    reportCrime('carSteal', best.x, best.z);
  }
  if (best.type === 'ambulance' && !best.medClaimed) {
    best.medClaimed = true;
    player.health = Math.min(100, player.health + 25);
    G.showToast?.('医疗包 +25 HP', '急救车随车医药箱');
  }
  if (best.type === 'moto') {
    showHint('按 <b>F</b> 下车 · <b>Shift</b> 压弯冲刺 · <b>C</b> 后视 · <b>L</b> 车灯');
  } else {
    showHint('按 <b>F</b> 下车 · <b>Space</b> 手刹 · <b>C</b> 后视 · <b>L</b> 车灯 · <b>Q</b> 换台');
  }
  return true;
}

/**
 * 玩家按 F：直接抢最近的车（兼容旧调用）
 */
export function tryStealVehicle(player, vehicles) {
  if (player.inVehicle) return false;
  const best = findStealableVehicle(player, vehicles);
  return best ? boardVehicle(player, best) : false;
}

/** 鸣笛惊扰：18 米内路人吓一跳（面向车、朝人行道外挪半步），并让周边车流避让加速 */
export function reactToHorn(x, z) {
  flinchPedsAround(x, z, 18);
  for (const v of G.vehicles) {
    if (v.driver !== 'ai' || v.destroyed || v.parked) continue;
    const d = Math.hypot(v.x - x, v.z - z);
    if (d < 16) v.aiPanic = Math.max(v.aiPanic || 0, 1.8);
  }
}

/** 枪声引发周边民用司机惊慌踩油门逃窜 */
export function panicTrafficNear(x, z, radius = 30) {
  for (const v of G.vehicles) {
    if (v.driver !== 'ai' || v.isPolice || v.destroyed || v.parked) continue;
    if (Math.hypot(v.x - x, v.z - z) < radius) {
      v.aiPanic = Math.max(v.aiPanic || 0, 4.5);
    }
  }
}

/* ---------------- 通缉反馈 ---------------- */

/**
 * 通缉时屏幕边缘闪红蓝光（GTA 的招牌反馈）
 * 返回 0..1 的强度，供 HUD 使用。
 */
export function wantedFlash(dt) {
  const el = document.getElementById('wantedflash');
  if (!el) return 0;
  const stars = G.wanted;
  if (stars <= 0) {
    el.style.opacity = '0';
    return 0;
  }
  // 频率随星级提高
  const hz = 1.6 + stars * 0.7;
  const t = (G.time * hz) % 1;
  const a = t < 0.5 ? 1 : 0;
  const alpha = 0.06 + stars * 0.035;
  el.style.boxShadow = a
    ? `inset 0 0 90px 20px rgba(255,30,60,${alpha.toFixed(3)})`
    : `inset 0 0 90px 20px rgba(40,110,255,${alpha.toFixed(3)})`;
  el.style.opacity = '1';
  return alpha;
}

/* ---------------- 提示 ---------------- */

let hintTimer = 0;
export function showHint(html) {
  const el = document.getElementById('hint');
  if (!el) return;
  el.innerHTML = html;
  el.classList.add('show');
  hintTimer = 3.2;
}

export function updateStreetHints(dt) {
  if (hintTimer > 0) {
    hintTimer -= dt;
    if (hintTimer <= 0) {
      document.getElementById('hint')?.classList.remove('show');
    }
  }
}
