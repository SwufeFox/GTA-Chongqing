/* ============================================================
   npc.js — 行人：低多边形人形、漫游、恐慌逃跑、被击中倒地
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { loftY, roundedBox } from './shapes.js';
import { G, resolveCollisions, worldToCell, isDrivableAt, surfaceHeightAt, isInViewFrustum } from './state.js';
import { clamp, damp, dampAngle, randRange, randInt, pick, makeRng } from './core.js';
import { circleVsOBB } from './physics.js';
import { BAND, getSidewalks, nearestSidewalkPoint, walkTarget, isSidewalkPoint } from './world/sidewalks.js';
import { updateUmbrellas, hashPed } from './world/pedprops.js';
import { getLastKnownPos, hasClearSight, policeCanSeePlayer } from './wanted.js';
import { spawnBullet } from './combat.js';
import { ASPHALT_HALF } from './world/streets.js';
import { MAP_W } from './mapdata.js';
import { PED_SPECS, buildPed } from './render/ped-catalog.js';
import { hashUnit } from './asset-registry.js';

const rng = makeRng(5150077);

/* 六套山城雾都重庆着装原型 + 警员/潮汐守卫专属阵营剪影。
   新一轮补三套亮色（米白雨衣 / 浅灰大衣 / 酒红夹克）：人群不再是清一色深蓝，
   白天在沥青和亮楼面之间都能靠明度读出前后层次。 */
const OUTFITS = [
  { id: 'commuter', shirt: 0x5c5346, pants: 0x1e222e, shoe: 0x16171d, hair: 0x18161d, skin: 0xe6bfa0, accent: 0xb88b5a, coat: true, bag: true },
  { id: 'raincoat', shirt: 0x243049, pants: 0x222834, shoe: 0x14171e, hair: 0x1d1916, skin: 0xd8a882, accent: 0x8a2a3c, hood: true },
  { id: 'courier',  shirt: 0x22293a, pants: 0x1b1e26, shoe: 0x181a20, hair: 0x141418, skin: 0xdca984, accent: 0x3a3f47, cap: true, pack: true },
  { id: 'street',   shirt: 0x8f2d46, pants: 0x202330, shoe: 0xd8dce4, hair: 0x241914, skin: 0xe4ba96, accent: 0x3df0ff, shades: true, hood: true },
  { id: 'suit',     shirt: 0x2a3142, pants: 0x222736, shoe: 0x13151a, hair: 0x17151c, skin: 0xebc6a8, accent: 0xd8dde8, tie: true },
  { id: 'local',    shirt: 0x3f5e56, pants: 0x2b2d38, shoe: 0x221d1a, hair: 0x2b231e, skin: 0xcf9b76, accent: 0xd4a45a, scarf: true },
  /* 亮色补充：雾都的雨衣本来就是米白胶布，大衣常见浅灰；酒红给人群一个重音 */
  { id: 'rainwhite', shirt: 0xe4e0d6, pants: 0x2a2f3a, shoe: 0x232630, hair: 0x2b241c, skin: 0xe8c3a4, accent: 0x2f6f7a, hood: true },
  { id: 'greycoat',  shirt: 0xb9bcc2, pants: 0x33363e, shoe: 0x1c1e24, hair: 0x4a4038, skin: 0xd9a882, accent: 0x8a6a3c, coat: true },
  { id: 'maroon',    shirt: 0x8e2c3a, pants: 0x24262e, shoe: 0x1a1b21, hair: 0x1b1713, skin: 0xdca27e, accent: 0xe0b070, bag: true },
];

const PED_RADIUS = 0.34;
const WALK_SPEED = 1.9;
const FLEE_SPEED = 5.6;
/* 过街时按 1.3 倍步速走（不在马路中间磨蹭） */
const CROSS_SPEED = WALK_SPEED * 1.3;
const CURB_INSET = BAND - ASPHALT_HALF;
const CROSS_WAIT_MAX = 8;       // 等太久就改走同侧；路没空时仍不下沥青
const CROSS_WAIT_CHECK = 0.25;
/* 闲站路人里 25% 摆看手机的姿势（按 ped.id 确定性分配） */
const PHONE_CHANCE = 0.25;
/* 髋部高度：腿 mesh 的支点，也是走路时腿摆动的转轴 */
const PED_HIP_Y = 0.90;

/* 刷新双环：近环补眼前街面，远环补远景人流。
   旧版只有 20~80 m 一圈 —— 城市总量够了，玩家身边却始终空街。 */
const NEAR_RING_SHARE = 0.6;
const NEAR_RING_MIN = 12;
const NEAR_RING_MAX = 34;
const FAR_RING_MIN = 35;
const FAR_RING_MAX = 85;
/* 近场补位：35 m 内少于 12 人时，同一 tick 最多补 3 个（玩家必须步行） */
const NEAR_FIELD_RADIUS = 35;
const NEAR_FIELD_TARGET = 12;
const NEAR_FIELD_TOPUP = 3;
/* 近环找点最多试 12 次，失败就退回远环 */
const NEAR_RING_TRIES = 12;
/* 行人总数硬上限（spawnPed 内也按这个数回收最老的） */
const PED_HARD_CAP = 140;
/* 星级压低目标时：40 m 外多出来的人每 tick 最多收掉 4 个，街区真的变空；
   近场（≤35 m）不参与回收，免得和近场补位互相刷。 */
const TRIM_MIN_RADIUS = 40;
const TRIM_PER_TICK = 4;

/* 人体标定（未乘体型缩放）：下巴 / 眼线 / 颅顶 / 肩线。
   自检（_npccheck）用它核对「头高 ≈ 身高 1/7.5」，镜头取景也用同一组数。 */
export const PED_METRICS = { chin: 1.545, eye: 1.672, crown: 1.782, shoulder: 1.402 };

/* 模块内时钟：恐慌计时不依赖 G.time（Node 里也能跑） */
let pedClock = 0;

/* 行人 id：雨伞 / 手机姿势等确定性分配都按它哈希（只增不减） */
let nextPedId = 1;

/* 语音：全局 0.4 秒限流 + 25 米距离门限，避免一群人同时尖叫糊成一片 */
let lastVoiceAt = -99;
function pedVoice(ped, name, chance) {
  if (!ped || ped.dead) return;
  if (Math.random() >= chance) return;
  const p = G.player;
  if (!p) return;
  const d = Math.hypot(ped.x - p.x, ped.z - p.z);
  if (d > 25) return;
  if (pedClock - lastVoiceAt < 0.4) return;
  lastVoiceAt = pedClock;
  const Audio = (typeof window !== 'undefined' && window.NB && window.NB.Audio) || null;
  if (!Audio) return;
  const vol = Math.max(0.15, 1 - d / 35);
  if (typeof Audio.sfxAt === 'function') Audio.sfxAt(name, ped.x, ped.z, { volume: vol });
  else if (typeof Audio.sfx === 'function') Audio.sfx(name, { volume: vol });
}
/* 行人距离 LOD 的节拍：0.25 s 一次，挂在 updatePeds 已有的遍历上，不额外扫一遍 */
let pedLodAcc = 0;

/* ---------------- 人行道图导航 ---------------- */

/** 确保行人有图节点；没有就吸附到最近的人行道节点 */
function ensurePedNode(ped) {
  if (ped.node && !ped.node.blocked) return true;
  const sp = nearestSidewalkPoint(ped.x, ped.z);
  if (!sp) return false;
  ped.node = sp.node;
  return true;
}

/**
 * 从当前节点规划 2~5 条边的路径。
 * 恐慌时用 away 偏置，优先往远离威胁点的一侧走（仍然贴着人行道）。
 */
function planWalk(ped, opts = {}) {
  if (!ensurePedNode(ped)) {
    ped.path = [];
    ped.pathCross = [];
    ped.nextNode = null;
    return false;
  }
  const steps = opts.steps ?? (ped.loiter ? 2 : undefined);
  /* 刚走过的那条边就别立刻往回走了：每次 planWalk 都从「当前节点」重新随机，
     A/B 两个相邻节点之间会来回抽到对方，行人就在原地来回摆（3 秒净位移≈0，
     npccheck 记成卡住）。把「来路」作为 away 偏置传进去，继续往前选边。 */
  const away = opts.away || (ped.lastNode && ped.node
    ? { x: ped.lastNode.x, z: ped.lastNode.z }
    : null);
  const raw = walkTarget(ped.node, {
    allowCross: opts.allowCross !== false,
    steps,
    away,
  });
  /* 到了死胡同先停一会儿；醒来后允许沿原路返回。逃跑时直接折返。 */
  if (!opts.away && raw.length === 1 && raw[0].n === ped.lastNode) {
    ped.lastNode = null;
    ped.path = [];
    ped.pathCross = [];
    ped.nextNode = null;
    ped.crossing = false;
    resetCrossState(ped);
    ped.state = 'idle';
    ped.idleTimer = Math.max(ped.idleTimer || 0, randRange(rng, 2, 5));
    ped.chatCd = 0;
    ped.chatTarget = null;
    return false;
  }
  ped.path = new Array(raw.length);
  ped.pathCross = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    ped.path[i] = raw[i].n;
    ped.pathCross[i] = raw[i].cross;
  }
  ped.nextNode = ped.path[0] || null;
  ped.crossing = false;
  resetCrossState(ped);
  return ped.path.length > 0;
}

/** 到达节点：推进路径；路径空了就交给调用方重新规划 */
function advancePath(ped) {
  ped.lastNode = ped.node;          // 来路：下次重新规划时避免立刻折返
  ped.node = ped.nextNode;
  ped.path.shift();
  ped.pathCross.shift();
  ped.nextNode = ped.path[0] || null;
  ped.crossing = false;
  resetCrossState(ped);
}

/**
 * 新路径 / 新的过街边：清掉路缘等待与加速记忆。
 * 下一帧如果第一步就是过街边，会立即做一次「有没有车」的检查。
 */
function resetCrossState(ped) {
  ped.waitingCross = false;
  ped.waitT = 0;
  ped.waitX = null;
  ped.waitZ = null;
  ped.crossCommit = false;
  ped.hurry = false;
  ped.hurryCheck = 0;
}

/** 卡住 → 吸附回最近人行道点并重新规划（每 10 秒最多一次） */
function resnapPed(ped) {
  let sp = nearestSidewalkPoint(ped.x, ped.z);
  /* 最近的人行道点往往就是「把人卡住的那条路」的起点：吸附过去、照原路再走
     一遍，下一帧又被同一栋楼的墙角顶回来（实测同一名行人每 10 秒重吸附一次、
     3 秒窗口位移 0）。这时改投一个较远的随机人行道点，真正换条路走。 */
  if (!sp || Math.hypot(sp.x - ped.x, sp.z - ped.z) < 2.5) {
    for (let i = 0; i < 10; i++) {
      const a = rng() * Math.PI * 2;
      const r = 18 + rng() * 22;
      const cand = nearestSidewalkPoint(ped.x + Math.cos(a) * r, ped.z + Math.sin(a) * r, 2);
      if (cand) { sp = cand; break; }
    }
  }
  if (!sp) return false;
  ped.x = sp.x;
  ped.z = sp.z;
  ped.y = surfaceHeightAt(sp.x, sp.z);
  ped.node = sp.node;
  ped.resnapCd = 10;
  ped.stuckX = ped.x;
  ped.stuckZ = ped.z;
  ped.stuckT = 0;
  ped.crossing = false;
  ped.lostPath = 0;
  ped.panicThink = 0;          // 逃跑中重吸附后立刻重新选远离方向
  planWalk(ped);
  const g = G.sidewalks;
  if (g) g.stats.resnaps++;
  return true;
}

/**
 * 沿 ped.nextNode 走一步。返回这一步是否在过街。
 * 移动方向用精确朝向（视角朝向仍走 damp，避免绕着节点打转）。
 */
function stepOnPath(ped, speed, dt) {
  const t = ped.nextNode;
  if (!t) return false;
  const dx = t.x - ped.x, dz = t.z - ped.z;
  const d = Math.hypot(dx, dz);
  const cross = ped.crossing;
  if (d < 0.9) {
    advancePath(ped);
    return cross;
  }
  ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), 7, dt);
  ped.speed = damp(ped.speed, speed, 8, dt);
  const step = Math.min(ped.speed * dt, d);
  ped.x += (dx / d) * step;
  ped.z += (dz / d) * step;
  return cross;
}

/** 朝目标点直线移动（守卫 / 警员用；不走图） */
function moveDirect(ped, tx, tz, speed, dt, turn = 7) {
  const dx = tx - ped.x, dz = tz - ped.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.05) { ped.speed = damp(ped.speed, 0, 8, dt); return d; }
  ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), turn, dt);
  ped.speed = damp(ped.speed, speed, 5, dt);
  const step = Math.min(ped.speed * dt, d);
  ped.x += (dx / d) * step;
  ped.z += (dz / d) * step;
  return d;
}

/** 3 秒内位移 < 0.5 米 → 视为卡住并重吸附（每个行人 10 秒最多一次） */
function trackStuck(ped, dt) {
  ped.resnapCd = Math.max(0, ped.resnapCd - dt);
  ped.stuckT += dt;
  if (ped.stuckT < 3) return;
  const moved = Math.hypot(ped.x - ped.stuckX, ped.z - ped.stuckZ);
  ped.stuckT = 0;
  ped.stuckX = ped.x;
  ped.stuckZ = ped.z;
  if (moved < 0.5 && ped.resnapCd <= 0) resnapPed(ped);
}

/** 让开快车 / 鸣笛时的小幅横向位移（不打断路径规划） */
function postMove(ped, dt) {
  if (ped.dodgeT > 0) {
    ped.dodgeT -= dt;
    const dx = ped.dodgeX - ped.x, dz = ped.dodgeZ - ped.z;
    const d = Math.hypot(dx, dz);
    if (d > 0.03) {
      const step = Math.min(2.4 * dt, d);
      ped.x += (dx / d) * step;
      ped.z += (dz / d) * step;
    }
  }
}


/* ---------------- 恐慌 ---------------- */

/**
 * 让一个行人开始逃跑。
 * @param ped    行人
 * @param seconds 持续时间（3~6 秒）
 * @param fromX  威胁点（枪声 / 爆炸 / 撞人处）
 * @param fromZ  威胁点
 */
function startPanic(ped, seconds, fromX, fromZ) {
  if (!ped || ped.dead || ped.isGuard) return;
  const dur = clamp(seconds, 3, 6);
  ped.state = 'flee';
  ped.panicTimer = Math.max(ped.panicTimer || 0, dur);
  ped.panicUntil = pedClock + ped.panicTimer;
  ped.panicFromX = fromX;
  ped.panicFromZ = fromZ;
  ped.panicWander = randRange(rng, -0.45, 0.45);
  ped.panicActive = true;
  ped.panicSpread = false;
  ped.idleTimer = 0;
  ped.chatTarget = null;
  ped.speed = Math.max(ped.speed || 0, FLEE_SPEED * 0.6);
  pedVoice(ped, 'scream', 0.15);
}

/** 恐慌向 12 米内扩散；每个行人每轮恐慌只扫一遍 */
function spreadPanic(ped) {
  if (ped.panicSpread) return;
  ped.panicSpread = true;
  const list = G.npcs;
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    if (!o || o === ped || o.dead || o.isGuard) continue;
    if (o.state === 'flee') continue;
    const dx = o.x - ped.x, dz = o.z - ped.z;
    if (Math.abs(o.y - ped.y) > 3) continue;
    if (dx * dx + dz * dz > 144) continue;      // 12 米
    startPanic(o, randRange(rng, 3, 5), ped.x, ped.z);
  }
}

/**
 * 枪声 / 爆炸 / 撞人：以 (x,z) 为威胁点，让半径内所有路人恐慌。
 * 每次事件只扫一遍行人列表，不在每帧里做全表扫描。
 * @returns 新进入恐慌的人数
 */
export function panicPedsAround(x, z, radius = 25, seconds = 4.5) {
  const list = G.npcs;
  if (!list || !list.length) return 0;
  const r2 = radius * radius;
  let n = 0;
  for (let i = 0; i < list.length; i++) {
    const ped = list[i];
    if (!ped || ped.dead || ped.isGuard) continue;
    if (ped.state === 'flee') continue;          // 已经在逃的不重置计时
    const dx = ped.x - x, dz = ped.z - z;
    if (dx * dx + dz * dz > r2) continue;
    startPanic(ped, seconds, x, z);
    n++;
  }
  return n;
}

/**
 * 鸣笛：18 米内路人吓一跳 —— 面向来车、朝人行道外侧挪 0.8 米、僵 1.2 秒，
 * 然后继续原来的路径。不升级成恐慌（GTA 里按喇叭只让人躲）。
 * @returns 被吓到的人数
 */
export function flinchPedsAround(x, z, radius = 18) {
  const list = G.npcs;
  if (!list || !list.length) return 0;
  const r2 = radius * radius;
  let n = 0;
  for (let i = 0; i < list.length; i++) {
    const ped = list[i];
    if (!ped || ped.dead || ped.isGuard) continue;
    if (ped.state === 'flee' || ped.state === 'dead' || ped.crossCommit) continue;
    const dx = ped.x - x, dz = ped.z - z;
    if (dx * dx + dz * dz > r2) continue;
    if (ped.flinch > 0) continue;
    let ox = 0, oz = 0;
    if (ped.node && !ped.node.blocked) {
      ox = ped.node.ox; oz = ped.node.oz;
    } else {
      const sp = nearestSidewalkPoint(ped.x, ped.z);
      if (sp) { ox = sp.node.ox; oz = sp.node.oz; }
    }
    if (!ox && !oz) {
      // 没有图可依：沿远离来车的方向挪半步
      const d = Math.hypot(dx, dz) || 1;
      ox = dx / d; oz = dz / d;
    }
    ped.flinch = 1.2;
    ped.flinchFaceX = x;
    ped.flinchFaceZ = z;
    ped.flinchX = ped.x + ox * 0.8;
    ped.flinchZ = ped.z + oz * 0.8;
    n++;
  }
  return n;
}

/* 已经处理过的爆炸，避免每帧重复触发（WeakSet 不会拖着网格不释放） */
const seenExplosions = new WeakSet();

/** combat.js 的 explode() 会把特效塞进 G.explosions：新爆炸 → 30 米内恐慌 */
function panicFromExplosions() {
  const list = G.explosions;
  if (!Array.isArray(list) || list.length === 0) return;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const key = e && (e.mesh || e);
    if (!key || seenExplosions.has(key)) continue;
    seenExplosions.add(key);
    const pos = e.mesh && e.mesh.position;
    if (pos) panicPedsAround(pos.x, pos.z, 30, 5.5);
  }
}

/* ---------------- 模型 ---------------- */

const unitBox = new THREE.BoxGeometry();
const partTransform = new THREE.Matrix4(), partNormal = new THREE.Matrix3();
const partOffset = new THREE.Vector3(), partScale = new THREE.Vector3();
const partRotation = new THREE.Quaternion(), partEuler = new THREE.Euler();
const partVertex = new THREE.Vector3(), partColor = new THREE.Color();

/**
 * 把任意几何体 / 长方体列表合并成单份带顶点色的 BufferGeometry。
 * 支持 { geo, x, y, z, rx, ry, rz, sx, sy, sz, color } 与 { w, h, d, ... }。
 */
function mergeColoredGeos(parts) {
  let vertexCount = 0, indexCount = 0;
  for (const { geo = unitBox } of parts) {
    const count = geo.attributes.position.count;
    vertexCount += count;
    indexCount += geo.index?.count ?? count;
  }
  const pos = new Float32Array(vertexCount * 3);
  const nor = new Float32Array(vertexCount * 3);
  const col = new Float32Array(vertexCount * 3);
  const uv = new Float32Array(vertexCount * 2);
  const index = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
  let offset = 0, atIndex = 0;
  for (const part of parts) {
    const source = part.geo ?? unitBox;
    const { position, normal, uv: sourceUV } = source.attributes;
    partOffset.set(part.x ?? 0, part.y ?? 0, part.z ?? 0);
    partRotation.setFromEuler(partEuler.set(part.rx ?? 0, part.ry ?? 0, part.rz ?? 0));
    partScale.set(part.sx ?? 1, part.sy ?? 1, part.sz ?? 1);
    if (!part.geo) partScale.set(partScale.x * part.w, partScale.y * part.h, partScale.z * part.d);
    partTransform.compose(partOffset, partRotation, partScale);
    if (normal) partNormal.getNormalMatrix(partTransform);
    partColor.set(part.color ?? 0xffffff);
    if (sourceUV) uv.set(sourceUV.array, offset * 2);
    for (let i = 0, at = offset * 3; i < position.count; i++, at += 3) {
      partVertex.fromBufferAttribute(position, i).applyMatrix4(partTransform).toArray(pos, at);
      if (normal) partVertex.fromBufferAttribute(normal, i).applyNormalMatrix(partNormal).toArray(nor, at);
      partColor.toArray(col, at);
    }
    const sourceIndex = source.index?.array;
    const count = sourceIndex?.length ?? position.count;
    for (let i = 0; i < count; i++) index[atIndex++] = offset + (sourceIndex ? sourceIndex[i] : i);
    offset += position.count;
    part.geo?.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.computeBoundingSphere();
  return out;
}

/** 共用材质：顶点色；粗糙、无金属，加一点自发光免得夜里全黑 */
const pedMat = new THREE.MeshStandardMaterial({
  vertexColors: true, roughness: 0.86, metalness: 0.04, emissive: 0x0a0a0d,
});

/* 造型细节专用随机流：不消耗模块主 rng，行人行为（闲站 / 朝向 / 步相）的
   随机序列与旧版逐位一致，只让外观有更多变体。 */
const vRng = makeRng(0x51a7e3);

/** 同色系压暗 / 提亮一档：接缝、鞋底、褶线靠顶点色拉开层次，不新增材质 */
function shade(hex, k) {
  const r = Math.max(0, Math.min(255, Math.round(((hex >> 16) & 255) * k)));
  const g2 = Math.max(0, Math.min(255, Math.round(((hex >> 8) & 255) * k)));
  const b = Math.max(0, Math.min(255, Math.round((hex & 255) * k)));
  return (r << 16) | (g2 << 8) | b;
}

/** 开口圆环（袖口 / 膝缝 / 裤脚 / 发带）：8 段只要 16 个三角形 */
function bandY(rTop, rBot, h, seg = 8) {
  return new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, true);
}

/** 造一个雕刻感雾都行人 / 警员 / 潮汐守卫人形 */
function makePedMesh(tint, role = 'civilian') {
  const g = new THREE.Group();
  const isCop = role === 'cop';
  const isGuard = role === 'guard';
  const outfit = pick(rng, OUTFITS);
  const skin = outfit.skin;
  const hair = outfit.hair;
  const shirt = isCop ? 0x162642 : isGuard ? 0x262a34 : (tint ?? outfit.shirt);
  const pants = isCop ? 0x141b2c : isGuard ? 0x1b1e26 : outfit.pants;
  const shoe = (isCop || isGuard) ? 0x111318 : outfit.shoe;
  const accent = isCop ? 0x35c9ff : isGuard ? 0xff4655 : outfit.accent;
  const belt = 0x15161d;
  const face = 0x12121a;

  const style = (isCop || isGuard) ? 0 : randInt(rng, 0, 4);
  /* 外观变体全部走独立随机流：兜帽放下 / 竖起、胡须、眼镜、发型 */
  const hairTone = shade(hair, 0.82 + vRng() * 0.36);
  const hairStyle = vRng();
  const hoodUp = !!outfit.hood && vRng() < 0.35;
  const beard = !isCop && !isGuard && vRng() < 0.20;
  const glasses = !isCop && !isGuard && !outfit.shades && vRng() < 0.15;
  const flared = outfit.id === 'street';      // 喇叭裤只给街头套装

  const bodyParts = [
    // 收腰放样躯干（不再是方盒子拼装）
    {
      geo: loftY([
        { y: 0.85, hw: 0.165, hd: 0.105 },
        { y: 0.96, hw: 0.155, hd: 0.100 },
        { y: 1.12, hw: 0.174, hd: 0.114 },
        { y: 1.32, hw: 0.200, hd: 0.132 },
        { y: 1.40, hw: 0.214, hd: 0.125 },
        { y: 1.47, hw: 0.118, hd: 0.092 },
      ], 14),
      color: shirt,
    },
    { geo: loftY([{ y: 0.79, hw: 0.145, hd: 0.095 }, { y: 0.90, hw: 0.158, hd: 0.102 }], 12), color: pants },
    { geo: loftY([{ y: 0.935, hw: 0.166, hd: 0.108 }, { y: 0.985, hw: 0.164, hd: 0.108 }], 14), color: belt },
    /* 皮带扣：暗金 / 冷银，腰线因此不再是一条均匀的深色带 */
    { w: 0.042, h: 0.030, d: 0.016, y: 0.960, z: 0.112, color: (isCop || isGuard) ? 0xa8b0bd : accent },
    /* 领口：一圈略深的立领，把脖子和胸口分开 */
    { geo: bandY(0.084, 0.092, 0.040, 10), y: 1.452, color: shade(shirt, 0.84) },
    /* 肩缝：顺肩线斜铺的窄条，远看就是制服的拼接线 */
    { w: 0.100, h: 0.012, d: 0.085, x: -0.132, y: 1.398, z: 0, rz: 0.24, color: shade(shirt, 1.12) },
    { w: 0.100, h: 0.012, d: 0.085, x: 0.132, y: 1.398, z: 0, rz: -0.24, color: shade(shirt, 1.12) },
    { geo: new THREE.CylinderGeometry(0.048, 0.056, 0.10, 10), y: 1.50, color: skin },
    /* 头颅：8 段放样 —— 下颌 / 颧骨 / 眉线 / 颅顶各自有折点，不再是鸡蛋 */
    {
      geo: loftY([
        { y: 1.50, hw: 0.045, hd: 0.048 },
        { y: 1.545, hw: 0.062, hd: 0.072 },
        { y: 1.585, hw: 0.078, hd: 0.090 },
        { y: 1.620, hw: 0.090, hd: 0.098 },
        { y: 1.662, hw: 0.094, hd: 0.101 },
        { y: 1.702, hw: 0.092, hd: 0.098 },
        { y: 1.745, hw: 0.086, hd: 0.092 },
        { y: 1.782, hw: 0.052, hd: 0.056 },
      ], 14),
      color: skin,
    },
    { geo: roundedBox(0.026, 0.042, 0.030, 0.010, 1), y: 1.638, z: 0.092, rx: 0.10, color: skin },
    /* 眉骨 + 眉毛：眼睛上方压出一条阴影，脸就有表情了 */
    { w: 0.148, h: 0.015, d: 0.024, y: 1.688, z: 0.090, color: shade(skin, 0.94) },
    { w: 0.048, h: 0.009, d: 0.014, x: -0.036, y: 1.684, z: 0.098, rz: 0.08, color: hairTone },
    { w: 0.048, h: 0.009, d: 0.014, x: 0.036, y: 1.684, z: 0.098, rz: -0.08, color: hairTone },
    /* 颧骨 + 下巴 + 下颌角：低多边形里最省三角形的「人脸结构」 */
    { geo: new THREE.SphereGeometry(0.020, 6, 4), x: -0.056, y: 1.646, z: 0.082, sy: 0.62, sz: 0.70, color: shade(skin, 1.03) },
    { geo: new THREE.SphereGeometry(0.020, 6, 4), x: 0.056, y: 1.646, z: 0.082, sy: 0.62, sz: 0.70, color: shade(skin, 1.03) },
    { w: 0.060, h: 0.022, d: 0.022, y: 1.572, z: 0.080, color: shade(skin, 1.02) },
    { w: 0.020, h: 0.030, d: 0.026, x: -0.052, y: 1.586, z: 0.070, rz: 0.20, color: shade(skin, 0.9) },
    { w: 0.020, h: 0.030, d: 0.026, x: 0.052, y: 1.586, z: 0.070, rz: -0.20, color: shade(skin, 0.9) },
    /* 鼻翼阴影 */
    { w: 0.006, h: 0.007, d: 0.008, x: -0.012, y: 1.622, z: 0.100, color: shade(skin, 0.72) },
    { w: 0.006, h: 0.007, d: 0.008, x: 0.012, y: 1.622, z: 0.100, color: shade(skin, 0.72) },
    /* 耳朵 + 耳孔 */
    { geo: new THREE.SphereGeometry(0.022, 6, 5), x: -0.092, y: 1.648, z: 0, sx: 0.5, sz: 0.85, color: skin },
    { geo: new THREE.SphereGeometry(0.022, 6, 5), x: 0.092, y: 1.648, z: 0, sx: 0.5, sz: 0.85, color: skin },
    { w: 0.005, h: 0.013, d: 0.010, x: -0.101, y: 1.645, z: 0.004, color: shade(skin, 0.70) },
    { w: 0.005, h: 0.013, d: 0.010, x: 0.101, y: 1.645, z: 0.004, color: shade(skin, 0.70) },
  ];

  if (isCop) {
    // 重庆警务制服：胸前反光识别条 + 金属徽章 + 战术腰包 + 大檐警帽
    bodyParts.push({ w: 0.36, h: 0.036, d: 0.016, x: 0, y: 1.27, z: 0.130, color: accent });
    bodyParts.push({ w: 0.36, h: 0.036, d: 0.016, x: 0, y: 1.27, z: -0.130, color: accent });
    bodyParts.push({ w: 0.045, h: 0.052, d: 0.018, x: -0.08, y: 1.33, z: 0.135, color: 0xdfd488 });
    bodyParts.push({ w: 0.06, h: 0.095, d: 0.06, x: -0.178, y: 0.93, z: 0, color: belt });
    bodyParts.push({ w: 0.06, h: 0.095, d: 0.06, x: 0.178, y: 0.93, z: 0, color: belt });
    bodyParts.push({ geo: new THREE.CylinderGeometry(0.112, 0.098, 0.095, 14), y: 1.78, color: 0x14223c });
    bodyParts.push({ w: 0.18, h: 0.016, d: 0.095, x: 0, y: 1.735, z: 0.098, rx: 0.14, color: 0x0b0d14 });
    bodyParts.push({ w: 0.038, h: 0.040, d: 0.016, x: 0, y: 1.785, z: 0.105, color: 0xe6c86e });
  } else if (isGuard) {
    // 潮汐局战术武装守卫：防弹插板胸甲 + 双肩护甲 + 战术全覆头盔（红琥珀护目镜）
    bodyParts.push({ geo: roundedBox(0.35, 0.34, 0.27, 0.03, 2), y: 1.23, color: 0x191d24 });
    bodyParts.push({ geo: roundedBox(0.12, 0.05, 0.16, 0.015, 2), x: -0.17, y: 1.41, z: 0, rz: 0.25, color: 0x191d24 });
    bodyParts.push({ geo: roundedBox(0.12, 0.05, 0.16, 0.015, 2), x: 0.17, y: 1.41, z: 0, rz: -0.25, color: 0x191d24 });
    bodyParts.push({ w: 0.18, h: 0.025, d: 0.02, x: 0, y: 1.29, z: 0.138, color: accent });
    bodyParts.push({ geo: new THREE.SphereGeometry(0.118, 12, 10), y: 1.69, sx: 0.96, sy: 1.05, sz: 1.06, color: 0x1d2129 });
    /* 头盔是完整球体（半径 0.125），护目镜要压到球面之外才看得见整条 */
    bodyParts.push({ geo: roundedBox(0.180, 0.050, 0.022, 0.008, 1), y: 1.678, z: 0.140, color: accent });
    bodyParts.push({ w: 0.150, h: 0.012, d: 0.012, y: 1.646, z: 0.136, color: shade(0x1d2129, 0.6) });
  } else {
    // 平民服饰细节
    if (outfit.coat) {
      bodyParts.push({ geo: loftY([{ y: 0.68, hw: 0.20, hd: 0.125 }, { y: 0.98, hw: 0.176, hd: 0.115 }], 14), color: shirt });
      /* 长大衣：翻领 + 门襟 + 下摆开衩 + 口袋盖 */
      bodyParts.push({ w: 0.058, h: 0.150, d: 0.020, x: -0.062, y: 1.355, z: 0.120, rz: 0.30, color: shade(shirt, 1.16) });
      bodyParts.push({ w: 0.058, h: 0.150, d: 0.020, x: 0.062, y: 1.355, z: 0.120, rz: -0.30, color: shade(shirt, 1.16) });
      bodyParts.push({ w: 0.024, h: 0.070, d: 0.014, y: 1.298, z: 0.126, color: shade(shirt, 0.72) });
      bodyParts.push({ w: 0.022, h: 0.150, d: 0.100, x: -0.072, y: 0.724, z: 0.010, color: shade(shirt, 0.62) });
      bodyParts.push({ w: 0.022, h: 0.150, d: 0.100, x: 0.072, y: 0.724, z: 0.010, color: shade(shirt, 0.62) });
      bodyParts.push({ w: 0.086, h: 0.018, d: 0.022, x: -0.118, y: 0.862, z: 0.108, rz: -0.10, color: shade(shirt, 0.80) });
      bodyParts.push({ w: 0.086, h: 0.018, d: 0.022, x: 0.118, y: 0.862, z: 0.108, rz: 0.10, color: shade(shirt, 0.80) });
    }
    if (outfit.hood && !hoodUp) {
      /* 兜帽放下：在后颈叠成一圈软领 */
      bodyParts.push({ geo: loftY([
        { y: 1.418, hw: 0.128, hd: 0.104 },
        { y: 1.470, hw: 0.142, hd: 0.118 },
        { y: 1.520, hw: 0.118, hd: 0.100 },
      ], 12), z: -0.052, color: shade(shirt, 0.94) });
      bodyParts.push({ w: 0.190, h: 0.026, d: 0.060, y: 1.505, z: -0.086, rx: 0.24, color: shade(shirt, 0.80) });
    }
    if (outfit.scarf) {
      bodyParts.push({ geo: new THREE.TorusGeometry(0.086, 0.026, 5, 12), y: 1.470, rx: Math.PI / 2, color: accent });
      /* 第二圈围巾 + 垂在胸前的围巾尾（走起来会跟着躯干摆） */
      bodyParts.push({ geo: bandY(0.074, 0.084, 0.048, 10), y: 1.436, color: shade(accent, 0.88) });
      bodyParts.push({ w: 0.058, h: 0.190, d: 0.024, x: 0.028, y: 1.352, z: 0.116, rz: 0.13, rx: 0.08, color: shade(accent, 0.94) });
      bodyParts.push({ w: 0.050, h: 0.055, d: 0.026, x: 0.038, y: 1.246, z: 0.124, rz: 0.20, color: shade(accent, 0.78) });
    }
    if (outfit.tie) {
      bodyParts.push({ w: 0.11, h: 0.16, d: 0.014, x: 0, y: 1.33, z: 0.128, color: accent });
      bodyParts.push({ w: 0.032, h: 0.22, d: 0.016, x: 0, y: 1.24, z: 0.134, color: 0x7a1c28 });
      bodyParts.push({ w: 0.040, h: 0.026, d: 0.020, x: 0, y: 1.408, z: 0.126, color: shade(accent, 0.7) });
    }
    if (outfit.pack) {
      bodyParts.push({ geo: roundedBox(0.26, 0.34, 0.15, 0.03, 2), y: 1.21, z: -0.175, color: 0x1c222e });
      bodyParts.push({ w: 0.22, h: 0.025, d: 0.02, x: 0, y: 1.26, z: -0.252, color: accent });
      /* 双肩带：翻过肩膀接回胸前，背包不再是贴在背上的盒子 */
      for (const s2 of [-1, 1]) {
        bodyParts.push({ w: 0.036, h: 0.022, d: 0.235, x: s2 * 0.080, y: 1.398, z: -0.008, color: 0x1c222e });
        bodyParts.push({ w: 0.036, h: 0.245, d: 0.018, x: s2 * 0.080, y: 1.238, z: 0.126, color: 0x1c222e });
        bodyParts.push({ w: 0.036, h: 0.030, d: 0.020, x: s2 * 0.080, y: 1.148, z: 0.134, color: accent });
      }
    }
    if (outfit.bag) {
      /* 斜挎包：肩带从右肩压过胸口到左胯，包体挂在腰侧 */
      bodyParts.push({ w: 0.046, h: 0.265, d: 0.016, x: 0.086, y: 1.330, z: 0.136, rz: -0.55, color: belt });
      bodyParts.push({ w: 0.046, h: 0.280, d: 0.016, x: -0.022, y: 1.164, z: 0.124, rz: -0.62, color: belt });
      bodyParts.push({ w: 0.032, h: 0.028, d: 0.016, x: 0.040, y: 1.238, z: 0.142, color: accent });
      bodyParts.push({ geo: roundedBox(0.09, 0.18, 0.22, 0.02, 2), x: -0.192, y: 0.945, z: -0.015, color: accent });
      bodyParts.push({ w: 0.070, h: 0.042, d: 0.014, x: -0.192, y: 0.958, z: 0.096, color: shade(accent, 0.7) });
    }
    /* 发型 / 帽子：五种轮廓，全部是 body 网格里的顶点色零件 */
    if (outfit.cap) {
      bodyParts.push({ geo: new THREE.SphereGeometry(0.104, 10, 8, 0, Math.PI * 2, 0, Math.PI * 0.55), y: 1.71, color: 0x1d2330 });
      bodyParts.push({ w: 0.15, h: 0.016, d: 0.08, x: 0, y: 1.72, z: 0.09, rx: 0.12, color: accent });
    } else if (hoodUp) {
      /* 兜帽竖起：颅顶罩 + 后脑罩 + 两侧护耳 + 额前帽檐，脸露在外面 */
      bodyParts.push({ geo: loftY([
        { y: 1.690, hw: 0.112, hd: 0.110 },
        { y: 1.762, hw: 0.110, hd: 0.108 },
        { y: 1.832, hw: 0.078, hd: 0.082 },
      ], 12), z: -0.016, color: shirt });
      bodyParts.push({ w: 0.200, h: 0.230, d: 0.055, y: 1.665, z: -0.118, color: shade(shirt, 0.90) });
      bodyParts.push({ w: 0.045, h: 0.180, d: 0.130, x: -0.098, y: 1.660, z: -0.014, color: shade(shirt, 0.94) });
      bodyParts.push({ w: 0.045, h: 0.180, d: 0.130, x: 0.098, y: 1.660, z: -0.014, color: shade(shirt, 0.94) });
      bodyParts.push({ w: 0.190, h: 0.022, d: 0.048, y: 1.724, z: 0.086, rx: 0.22, color: shade(shirt, 0.76) });
      bodyParts.push({ geo: bandY(0.086, 0.096, 0.040, 10), y: 1.498, color: shade(shirt, 0.80) });
    } else {
      // 发帽：比头骨大 2~3 mm，前额留出发际线
      bodyParts.push({
        geo: loftY([
          { y: 1.686, hw: 0.100, hd: 0.099 },
          { y: 1.748, hw: 0.102, hd: 0.102 },
          { y: 1.804, hw: 0.074, hd: 0.078 },
        ], 14),
        z: -0.012, color: hairTone,
      });
      if (hairStyle < 0.24) {
        // 短寸：发际线压到眉上，两鬓刮出硬边
        bodyParts.push({ w: 0.180, h: 0.020, d: 0.040, y: 1.706, z: 0.074, rx: -0.22, color: shade(hairTone, 1.12) });
        bodyParts.push({ w: 0.016, h: 0.080, d: 0.052, x: -0.094, y: 1.658, z: 0.006, color: hairTone });
        bodyParts.push({ w: 0.016, h: 0.080, d: 0.052, x: 0.094, y: 1.658, z: 0.006, color: hairTone });
      } else if (hairStyle < 0.46) {
        // 长直发：后片垂到肩胛 + 两侧发绺包住耳朵
        bodyParts.push({ w: 0.180, h: 0.270, d: 0.060, y: 1.606, z: -0.112, color: hairTone });
        bodyParts.push({ w: 0.030, h: 0.170, d: 0.080, x: -0.090, y: 1.626, z: 0.014, color: shade(hairTone, 0.90) });
        bodyParts.push({ w: 0.030, h: 0.170, d: 0.080, x: 0.090, y: 1.626, z: 0.014, color: shade(hairTone, 0.90) });
      } else if (hairStyle < 0.64) {
        // 丸子头：后脑发髻 + 发带
        bodyParts.push({ geo: new THREE.SphereGeometry(0.046, 8, 6), y: 1.762, z: -0.108, sx: 1.05, sy: 0.92, color: hairTone });
        bodyParts.push({ geo: bandY(0.022, 0.026, 0.030, 6), y: 1.734, z: -0.090, rx: 1.18, color: accent });
      } else if (hairStyle < 0.82) {
        // 马尾：后脑束起、斜垂到肩
        bodyParts.push({ w: 0.042, h: 0.052, d: 0.044, y: 1.706, z: -0.100, color: shade(hairTone, 0.86) });
        bodyParts.push({ w: 0.054, h: 0.155, d: 0.056, y: 1.620, z: -0.124, rx: -0.30, color: hairTone });
        bodyParts.push({ w: 0.038, h: 0.115, d: 0.046, y: 1.522, z: -0.152, rx: -0.55, color: shade(hairTone, 1.10) });
      } else {
        // 贴头短发：压扁的壳，露出耳廓
        bodyParts.push({ geo: new THREE.SphereGeometry(0.097, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.56), y: 1.700, sz: 1.02, color: hairTone });
      }
      // 碎发：沿用主 rng 的 style（随机序列保持不变），只多两撮
      if (style === 1 || style === 4) {
        bodyParts.push({ w: 0.034, h: 0.120, d: 0.042, x: -0.070, y: 1.662, z: 0.062, rz: 0.20, color: shade(hairTone, 1.16) });
      }
      if (style === 2) {
        bodyParts.push({ w: 0.100, h: 0.014, d: 0.022, x: 0.024, y: 1.744, z: 0.070, rz: -0.12, color: shade(hairTone, 1.26) });
      }
    }
  }

  if (!isGuard) {
    if (outfit.shades && !isCop) {
      bodyParts.push({ w: 0.165, h: 0.038, d: 0.018, x: 0, y: 1.675, z: 0.098, color: face });
      bodyParts.push({ w: 0.170, h: 0.008, d: 0.020, x: 0, y: 1.696, z: 0.100, color: shade(face, 1.7) });
    } else {
      bodyParts.push({ w: 0.030, h: 0.022, d: 0.014, x: -0.042, y: 1.675, z: 0.095, color: face });
      bodyParts.push({ w: 0.030, h: 0.022, d: 0.014, x: 0.042, y: 1.675, z: 0.095, color: face });
    }
    bodyParts.push({ w: 0.046, h: 0.012, d: 0.012, x: 0, y: 1.59, z: 0.094, color: 0x6a3828 });
    if (glasses) {
      /* 细框眼镜：深色镜片 + 金属上沿 + 鼻梁 + 两条镜腿 */
      for (const s2 of [-1, 1]) {
        bodyParts.push({ w: 0.044, h: 0.030, d: 0.010, x: s2 * 0.042, y: 1.676, z: 0.102, color: 0x14161f });
        bodyParts.push({ w: 0.046, h: 0.005, d: 0.012, x: s2 * 0.042, y: 1.694, z: 0.103, color: 0x8f9aa8 });
        bodyParts.push({ w: 0.005, h: 0.006, d: 0.072, x: s2 * 0.086, y: 1.688, z: 0.062, color: 0x8f9aa8 });
      }
      bodyParts.push({ w: 0.018, h: 0.006, d: 0.010, y: 1.688, z: 0.104, color: 0x8f9aa8 });
    }
    if (beard) {
      /* 胡子：唇上短髭 + 下巴 + 两颊，配合同色眉毛 */
      bodyParts.push({ w: 0.048, h: 0.011, d: 0.014, y: 1.610, z: 0.096, color: hairTone });
      bodyParts.push({ w: 0.062, h: 0.030, d: 0.026, y: 1.582, z: 0.078, color: hairTone });
      bodyParts.push({ w: 0.016, h: 0.055, d: 0.024, x: -0.048, y: 1.606, z: 0.086, rz: 0.10, color: hairTone });
      bodyParts.push({ w: 0.016, h: 0.055, d: 0.024, x: 0.048, y: 1.606, z: 0.086, rz: -0.10, color: hairTone });
    }
  }

  const smoke = !isCop && !isGuard && rng() < 0.16;
  const handColor = isGuard ? 0x181a20 : skin;
  const makeArmMesh = (isRight) => {
    const parts = [
      { geo: new THREE.SphereGeometry(0.062, 8, 6), y: -0.02, color: shirt },
      { geo: new THREE.CylinderGeometry(0.058, 0.048, 0.22, 10), y: -0.13, color: shirt },
      { geo: new THREE.CylinderGeometry(0.048, 0.040, 0.18, 10), y: -0.31, color: shirt },
      /* 袖口：深一档的布边，抬手时袖口有厚度 */
      { geo: bandY(0.047, 0.045, 0.026, 8), y: -0.372, color: shade(shirt, 0.80) },
      { geo: new THREE.CylinderGeometry(0.044, 0.042, 0.032, 10), y: -0.392, color: accent },
      /* 手：掌 + 四指块 + 拇指，2~3 米能读出「手」而不是一个球 */
      { geo: loftY([
        { y: -0.404, hw: 0.043, hd: 0.030 },
        { y: -0.452, hw: 0.047, hd: 0.032 },
        { y: -0.480, hw: 0.044, hd: 0.029 },
      ], 8), z: 0.004, color: handColor },
      { w: 0.052, h: 0.040, d: 0.040, y: -0.498, z: 0.010, rx: 0.14, color: handColor },
      { w: 0.016, h: 0.038, d: 0.024, x: isRight ? -0.030 : 0.030, y: -0.452, z: 0.014, rz: isRight ? 0.55 : -0.55, color: handColor },
    ];
    if (smoke && isRight) {
      parts.push({ geo: new THREE.CylinderGeometry(0.008, 0.008, 0.09, 6), y: -0.445, z: 0.072, rx: 0.78, color: 0xf2ede0 });
      parts.push({ w: 0.022, h: 0.022, d: 0.022, x: 0, y: -0.412, z: 0.104, color: 0xff7a2e });
    }
    const m = new THREE.Mesh(mergeColoredGeos(parts), pedMat);
    m.position.set(isRight ? 0.232 : -0.232, 1.39, 0);
    m.castShadow = true;
    return m;
  };

  const makeLegMesh = (side) => {
    const parts = [
      { geo: new THREE.SphereGeometry(0.072, 8, 6), y: -0.02, color: pants },
      { geo: new THREE.CylinderGeometry(0.074, 0.060, 0.40, 10), y: -0.22, color: pants },
      /* 膝缝：略粗于裤管的深色环，抬腿时能看见膝关节 */
      { geo: bandY(0.064, 0.060, 0.020, 8), y: -0.402, color: shade(pants, 0.80) },
      /* 小腿：喇叭裤（街头套装）下摆外扩，其余收回脚踝 */
      { geo: new THREE.CylinderGeometry(0.060, flared ? 0.070 : 0.048, 0.38, 10), y: -0.61, color: pants },
      { geo: bandY(0.062, 0.058, 0.016, 8), y: -0.794, color: shade(pants, 0.88) },
      { geo: roundedBox(0.128, 0.088, 0.24, 0.028, 2), y: -0.845, z: 0.034, color: shoe },
      { geo: roundedBox(0.132, 0.026, 0.25, 0.010, 1), y: -0.882, z: 0.034, color: 0x0e0f14 },
      /* 鞋底亮条 + 后跟块：鞋不再是贴在脚上的两块砖 */
      { w: 0.136, h: 0.010, d: 0.254, y: -0.877, z: 0.034, color: 0x44474f },
      { w: 0.108, h: 0.024, d: 0.072, y: -0.896, z: -0.052, color: 0x2a2c33 },
    ];
    if (isGuard) {
      parts.push({ geo: roundedBox(0.088, 0.085, 0.036, 0.014, 1), y: -0.42, z: 0.056, color: 0x16181f });
    }
    const m = new THREE.Mesh(mergeColoredGeos(parts), pedMat);
    m.position.set(side * 0.092, PED_HIP_Y, 0);
    m.castShadow = true;
    return m;
  };

  const body = new THREE.Mesh(mergeColoredGeos(bodyParts), pedMat);
  body.castShadow = true;
  const armL = makeArmMesh(false);
  const armR = makeArmMesh(true);
  const legL = makeLegMesh(-1);
  const legR = makeLegMesh(1);

  // 守卫/警员右手法器挂点（rotation.x = Math.PI/2 保证抬臂瞄准时枪口朝前）
  const gunParts = isGuard
    ? [
        { w: 0.052, h: 0.068, d: 0.26, x: 0, y: 0.02, z: 0.04, color: 0x1c2028 },
        { w: 0.030, h: 0.030, d: 0.18, x: 0, y: 0.025, z: 0.24, color: 0x3b4250 },
        { w: 0.034, h: 0.13, d: 0.042, x: 0, y: -0.07, z: 0.10, rx: -0.18, color: 0x14161c },
        { w: 0.038, h: 0.10, d: 0.045, x: 0, y: -0.06, z: -0.05, rx: 0.22, color: 0x16181e },
      ]
    : [
        { w: 0.042, h: 0.052, d: 0.21, x: 0, y: 0.018, z: 0.04, color: 0x2a303a },
        { w: 0.036, h: 0.095, d: 0.044, x: 0, y: -0.055, z: -0.04, rx: 0.2, color: 0x16181e },
      ];
  const guardGun = new THREE.Mesh(mergeColoredGeos(gunParts), pedMat);
  guardGun.position.set(0, -0.44, 0.04);
  guardGun.rotation.x = Math.PI / 2;
  guardGun.visible = false;
  armR.add(guardGun);

  g.add(body, armL, armR, legL, legR);

  /* 体型差异 */
  g.scale.set(randRange(rng, 0.95, 1.05), randRange(rng, 0.93, 1.07), randRange(rng, 0.95, 1.05));

  g.userData.arms = [armL, armR];
  g.userData.legs = [legL, legR];
  g.userData.armL = armL;
  g.userData.armR = armR;
  g.userData.legL = legL;
  g.userData.legR = legR;
  g.userData.body = body;
  g.userData.guardGun = guardGun;
  g.userData.shirt = shirt;
  g.userData.outfit = isCop ? 'cop' : isGuard ? 'guard' : outfit.id;
  g.userData.smoke = smoke;
  return g;
}

/**
 * 取行人的网格（必要时创建）
 * @param ped 行人对象
 * @returns THREE.Group
 */
export function pedMesh(ped) {
  if (!ped) return null;
  if (!ped.mesh) {
    const role = ped.role || (ped.isCop ? 'cop' : ped.isGuard ? 'guard' : 'civilian');
    /* 平民走 200 人型号库：街上的人各有各的样子，不再是同一张脸换颜色。
       警员与守卫是玩法角色，保留原有的阵营剪影（制服、警帽、枪）。 */
    const mesh = role === 'civilian'
      ? catalogPedMesh(ped)
      : makePedMesh(ped.tint, role);
    mesh.position.set(ped.x, ped.y ?? 0, ped.z);
    mesh.rotation.y = ped.angle;
    ped.mesh = mesh;
    if (G.scene) G.scene.add(mesh);
  }
  return ped.mesh;
}

/** 按行人的 id 稳定挑一款型号：同一个人刷新出来还是同一张脸 */
function specOfPed(pedId) {
  if (!PED_SPECS.length) return null;
  const seed = (pedId || 1) * 2654435761;
  return PED_SPECS[Math.floor(hashUnit(seed, 29) * PED_SPECS.length) % PED_SPECS.length];
}

/** 按行人的 id 稳定挑一款型号：同一个人刷新出来还是同一张脸 */
function catalogPedMesh(ped) {
  const spec = ped.modelSpec || specOfPed(ped.id);
  ped.modelSpec = spec;
  const model = spec ? buildPed(spec, { lod: 0 }) : null;
  if (model) return model;
  return makePedMesh(ped.tint, 'civilian');
}

/* ---------------- 生成 ---------------- */

/**
 * 生成一个行人
 * @param x 世界坐标
 * @param z 世界坐标
 * @param opts 可选 { role: 'civilian'|'cop'|'guard', tint }
 */
export function spawnPed(x, z, opts = {}) {
  if (!G.scene) return null;

  // 防止无限增长：只数活人（尸体按规定要在场景里躺几秒）
  if (G.npcs.length > PED_HARD_CAP) {
    let live = 0;
    for (const n of G.npcs) if (!n.dead) live++;
    if (live > PED_HARD_CAP) despawnOldestPed();
  }

  const role = opts.role || (opts.isCop ? 'cop' : opts.isGuard ? 'guard' : 'civilian');

  /* 平民刷在人行道节点上；守卫 / 警员由任务或警方按指定位置放置。
     近场刷新传 snap:false —— 人行道节点 30 米一格，全吸附会把近环压成几个点。 */
  let node = null;
  if (role === 'civilian') {
    const sp = nearestSidewalkPoint(x, z, 3);
    if (sp) {
      if (opts.snap !== false) { x = sp.x; z = sp.z; }
      node = sp.node;
    }
  }

  const y = surfaceHeightAt(x, z, opts.nearY);
  const pedId = nextPedId++;
  const modelSpec = role === 'civilian' ? specOfPed(pedId) : null;
  /* 平民用 200 人型号库：街上的人各有各的样子，不再是同一张脸换颜色。
     警员与守卫是玩法角色，保留原有的阵营剪影（制服、警帽、枪）。 */
  const mesh = modelSpec ? buildPed(modelSpec, { lod: 0 }) : makePedMesh(opts.tint, role);
  mesh.position.set(x, y, z);
  G.scene.add(mesh);

  /* 性格：抽烟的、以及另外约两成人愿意在街上闲站，其余慢慢走 */
  const loiter = role === 'civilian' && (!!mesh.userData.smoke || rng() < 0.22);

  const ped = {
    mesh,
    id: pedId,
    role,
    modelSpec,
    x, y, z,
    angle: rng() * Math.PI * 2,
    speed: 0,
    radius: PED_RADIUS,
    state: 'walk',
    hp: 30,
    hpLast: 30,
    dead: false,
    civilian: true,
    isGuard: false,
    guardPost: null,
    walkPhase: rng() * 6.28,
    tint: mesh.userData.shirt,   // 上衣颜色
    deathTimer: 0,
    shootTimer: 0,
    /* 人行道图状态 */
    node,
    path: [], pathCross: [], nextNode: null,
    crossing: false,
    /* 路缘等车 / 过街加速 */
    waitingCross: false, waitT: 0, waitX: null, waitZ: null,
    crossCommit: false, hurry: false, hurryCheck: 0,
    /* 玩家撞人：踉跄 + 反应冷却 */
    bumpT: 0, bumpCd: 0, bumpVx: 0, bumpVz: 0,
    bumpFromX: 0, bumpFromZ: 0, bumpFlee: false,
    /* 闲站：看玩家 / 瞄过路车 / 看手机 */
    glanceT: 0, glanceCd: 0, glanceV: null,
    phone: hashPed(pedId) < PHONE_CHANCE,
    stuckX: x, stuckZ: z, stuckT: 0,
    resnapCd: 0,
    /* 让车 / 鸣笛 */
    dodgeT: 0, dodgeX: 0, dodgeZ: 0, dodgeCd: 0,
    flinch: 0, flinchX: 0, flinchZ: 0, flinchFaceX: 0, flinchFaceZ: 0,
    /* 闲站：走到就停 3~8 秒 */
    loiter,
    idleTimer: 0,
    chatCd: 0,
    chatTarget: null,
    /* 恐慌 */
    panicTimer: 0,
    panicUntil: 0,
    panicFromX: undefined,
    panicFromZ: undefined,
    panicActive: false,
    panicSpread: false,
    panicWander: 0,
    panicThink: 0,
    deathPanic: false,
    /* 守卫 / 警员 */
    aiming: false,
    braceUntil: 0,
    coverCheckAt: -9,
    sideX: 0, sideZ: 0, sideT: 0,
    patrol: null, patrolIdx: 0, patrolWait: 0,
    cop: null,
  };

  planWalk(ped);
  G.npcs.push(ped);
  return ped;
}

/**
 * 抢车后：被赶下车的司机逃跑。
 * 威胁点取玩家（抢车的人），这样他会沿着远离车主的方向跑开。
 */
export function spawnPedCar(ped) {
  if (!ped) return;
  ped.isGuard = false;
  ped.guardPost = null;
  ped.civilian = true;
  const p = G.player;
  startPanic(ped, 6, p ? p.x : ped.x, p ? p.z : ped.z);
  ped.panicTimer = Math.max(ped.panicTimer, 6);
  ped.panicUntil = pedClock + ped.panicTimer;
}

/* ---------------- 守卫 / 徒步警员 ---------------- */

/**
 * 中弹但没死：
 *  · 徒步警员：若 2.5 米内有碰撞体 → 原地铆住 1.5 秒（不后退，只借墙）
 *  · 任务守卫：被压制 → 横向挪 2~4 米（一步），不离开岗位圈
 * 碰撞查询每名警员最多 0.5 秒一次，且只在真的中弹时做。
 */
function onNpcDamaged(ped, p) {
  if (!ped.isGuard || ped.dead) return;
  if (ped.isCop) {
    if (pedClock - ped.coverCheckAt < 0.5) return;
    ped.coverCheckAt = pedClock;
    if (!G.colliders) return;
    const list = G.colliders.query(ped.x, ped.z, 2.5);
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const nx = Math.max(b.x - b.hw, Math.min(ped.x, b.x + b.hw));
      const nz = Math.max(b.z - b.hd, Math.min(ped.z, b.z + b.hd));
      if (Math.hypot(ped.x - nx, ped.z - nz) < 2.5) {
        ped.braceUntil = pedClock + 1.5;
        break;
      }
    }
    return;
  }
  if (!p) return;
  const dx = p.x - ped.x, dz = p.z - ped.z;
  const d = Math.hypot(dx, dz) || 1;
  const sign = rng() < 0.5 ? 1 : -1;
  const px = (-dz / d) * sign, pz = (dx / d) * sign;
  let tx = ped.x + px * randRange(rng, 2, 4);
  let tz = ped.z + pz * randRange(rng, 2, 4);
  const gp = ped.guardPost;
  if (gp) {
    const ox = tx - gp.x, oz = tz - gp.z;
    const od = Math.hypot(ox, oz);
    if (od > gp.radius) {
      tx = gp.x + (ox / od) * gp.radius;
      tz = gp.z + (oz / od) * gp.radius;
    }
  }
  ped.sideX = tx;
  ped.sideZ = tz;
  ped.sideT = 1.2;
}

function canWalkToward(from, to) {
  const y = surfaceHeightAt(from.x, from.z);
  const ty = surfaceHeightAt(to.x, to.z);
  return hasClearSight(from, y + 0.45, to, ty + 0.45, PED_RADIUS * 0.9);
}

function findCopRoute(ped, target) {
  const graph = getSidewalks();
  if (!graph) return [];
  const cell = worldToCell(ped.x, ped.z);
  const open = [];
  const costs = new Map();
  for (let z = cell.cy - 1; z <= cell.cy + 1; z++) {
    for (let x = Math.max(0, cell.cx - 1); x <= Math.min(MAP_W - 1, cell.cx + 1); x++) {
      for (const node of graph.grid.get(z * MAP_W + x) || []) {
        const cost = Math.hypot(node.x - ped.x, node.z - ped.z);
        if (cost > 32 || !canWalkToward(ped, node)) continue;
        const distance = Math.hypot(node.x - target.x, node.z - target.z);
        open.push({ node, cost, distance, prev: null });
        costs.set(node, cost);
      }
    }
  }

  let best = null;
  for (let i = 0; i < 96 && open.length; i++) {
    let index = 0;
    for (let k = 1; k < open.length; k++) {
      if (open[k].cost + open[k].distance < open[index].cost + open[index].distance) index = k;
    }
    const [step] = open.splice(index, 1);
    if (step.cost !== costs.get(step.node)) continue;
    if (!best || step.distance < best.distance) best = step;
    if (step.distance < 25 && canWalkToward(step.node, target)) { best = step; break; }
    for (const link of step.node.links) {
      const n = link.n;
      const cost = step.cost + link.len + (link.cross ? 4 : 0);
      if (n.blocked || cost >= (costs.get(n) ?? Infinity) || !canWalkToward(step.node, n)) continue;
      costs.set(n, cost);
      open.push({ node: n, cost, distance: Math.hypot(n.x - target.x, n.z - target.z), prev: step });
    }
  }

  const path = [];
  for (let step = best; step; step = step.prev) path.push(step.node);
  return path.reverse();
}

/** 警员先找通得过去的人行道，再沿图接近最后已知位置。 */
function copRouteStep(ped, target, dt) {
  const c = ped.cop;
  const distance = Math.hypot(target.x - ped.x, target.z - ped.z);
  if (distance < 25 && canWalkToward(ped, target)) {
    if (distance <= 4) return false;
    moveDirect(ped, target.x, target.z, 2.6, dt, 6);
    return true;
  }
  if (!c.route || Math.hypot(target.x - c.goalX, target.z - c.goalZ) > 4) {
    c.route = findCopRoute(ped, target);
    c.routeIndex = 0;
    c.goalX = target.x;
    c.goalZ = target.z;
  }
  let next = c.route[c.routeIndex];
  if (next && Math.hypot(next.x - ped.x, next.z - ped.z) < 0.85) next = c.route[++c.routeIndex];
  if (!next) return false;
  moveDirect(ped, next.x, next.z, 2.6, dt, 6);
  return true;
}

/** 警员点射：0.35 秒抬枪 → 2~4 发（0.13 秒间隔）→ 1.2~2.4 秒间隔 */
function copFire(ped, p, dt, canFire) {
  const c = ped.cop;
  if (!canFire) {
    if (c.phase === 'windup') { c.phase = 'idle'; c.timer = 0; }
    return;
  }
  switch (c.phase) {
    case 'idle':
      c.phase = 'windup';
      c.timer = 0.35;
      break;
    case 'windup':
      c.timer -= dt;
      if (c.timer <= 0) {
        c.phase = 'burst';
        c.burst = randInt(rng, 2, 4);
        c.timer = 0;
      }
      break;
    case 'burst':
      c.timer -= dt;
      if (c.timer <= 0) {
        fireAt(ped, p);
        c.burst--;
        c.timer = 0.13;
        if (c.burst <= 0) {
          c.phase = 'gap';
          c.timer = randRange(rng, 1.2, 2.4);
        }
      }
      break;
    default:                       // gap
      c.timer -= dt;
      if (c.timer <= 0) { c.phase = 'windup'; c.timer = 0.35; }
      break;
  }
}

/**
 * 徒步警员：站位环 7~11 米；有视线就压上去/拉开距离，没视线就沿人行道
 * 去最后已知位置；站定才开火。
 */
function updateFootCop(ped, p, dt) {
  const c = ped.cop || (ped.cop = {
    los: false,
    phase: 'idle', timer: 0, burst: 0,
    route: null, routeIndex: 0,
  });
  const dx = p.x - ped.x, dz = p.z - ped.z;
  const dist = Math.hypot(dx, dz) || 0.001;

  c.los = policeCanSeePlayer(ped, p);
  if (c.los) c.route = null;

  if (pedClock < ped.braceUntil) {
    // 借墙铆住：站定 1.5 秒，仍然可以还击
    ped.speed = damp(ped.speed, 0, 10, dt);
    if (c.los) ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), 8, dt);
  } else if (c.los) {
    if (dist > 11) {
      moveDirect(ped, p.x, p.z, 3.4, dt, 7);
    } else if (dist < 7) {
      moveDirect(ped, ped.x - (dx / dist) * 2.5, ped.z - (dz / dist) * 2.5, 2.0, dt, 7);
    } else {
      ped.speed = damp(ped.speed, 0, 8, dt);
      ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), 9, dt);
    }
  } else {
    const lkp = getLastKnownPos() || ped.guardPost;
    if (!copRouteStep(ped, lkp, dt)) {
      ped.speed = damp(ped.speed, 0, 8, dt);
      ped.angle += ((ped.id & 1) ? 0.65 : -0.65) * dt;
    }
  }

  ped.aiming = c.los && dist < 32;
  copFire(ped, p, dt, c.los && dist < 32 && ped.speed <= WALK_SPEED * 1.05);
}

/**
 * 任务守卫：
 *  · 玩家 > 25 米：在岗位半径 9 米内绕 2~3 个路点巡逻
 *  · 玩家 < 25 米：停下举枪、面向玩家（保持 guardPost.radius 的开火语义）
 *  · 中弹存活：横向一步 2~4 米（在岗位圈内），然后恢复
 */
function updateMissionGuard(ped, p, dt) {
  const gp = ped.guardPost;
  const dx = p.x - ped.x, dz = p.z - ped.z;
  const seesPlayer = Math.hypot(dx, dz) < 25 && hasClearSight(ped, ped.y + 1.3, p,
    (p.y ?? surfaceHeightAt(p.x, p.z)) + 1.2);
  /* 开火语义沿用旧版：玩家离岗位（不是离守卫）小于 guardPost.radius 才开火 */
  const playerToPost = Math.hypot(p.x - gp.x, p.z - gp.z);
  /* 巡逻绳长：守卫自己离岗位的距离 */
  const guardToPost = Math.hypot(ped.x - gp.x, ped.z - gp.z);

  if (!ped.patrol) {
    const n = rng() < 0.5 ? 2 : 3;
    ped.patrol = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + rng() * 0.7;
      const r = randRange(rng, 2.5, Math.max(3.5, gp.radius * 0.85));
      ped.patrol.push({ x: gp.x + Math.cos(a) * r, z: gp.z + Math.sin(a) * r });
    }
    ped.patrolIdx = 0;
    ped.patrolWait = randRange(rng, 0.4, 1.6);
  }

  if (ped.sideT > 0) {
    // 被压制：横向挪一步，不还击
    ped.sideT -= dt;
    const sd = Math.hypot(ped.sideX - ped.x, ped.sideZ - ped.z);
    if (sd > 0.2) moveDirect(ped, ped.sideX, ped.sideZ, 3.6, dt, 10);
    else ped.sideT = 0;
    if (seesPlayer) ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), 8, dt);
    ped.aiming = false;
  } else if (seesPlayer) {
    // 举枪站位
    ped.speed = damp(ped.speed, 0, 8, dt);
    ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), 8, dt);
    ped.aiming = playerToPost < gp.radius;
    if (ped.aiming) {
      ped.shootTimer -= dt;
      if (ped.shootTimer <= 0) {
        ped.shootTimer = randRange(rng, 1.1, 2.4);
        fireAt(ped, p);
      }
    }
  } else if (guardToPost > gp.radius * 1.15) {
    // 被推离岗位 → 走回去
    ped.aiming = false;
    moveDirect(ped, gp.x, gp.z, WALK_SPEED * 1.2, dt, 6);
  } else {
    ped.aiming = false;
    if (ped.patrolWait > 0) {
      ped.patrolWait -= dt;
      ped.speed = damp(ped.speed, 0, 8, dt);
    } else {
      const wp = ped.patrol[ped.patrolIdx];
      if (Math.hypot(wp.x - ped.x, wp.z - ped.z) < 0.8) {
        ped.patrolIdx = (ped.patrolIdx + 1) % ped.patrol.length;
        ped.patrolWait = randRange(rng, 0.8, 2.2);
        ped.speed = damp(ped.speed, 0, 8, dt);
      } else {
        moveDirect(ped, wp.x, wp.z, WALK_SPEED, dt, 6);
      }
    }
  }
}

/** 鸣笛后的 1.2 秒：面向来车，朝人行道外侧挪 0.8 米 */
function updateFlinch(ped, dt) {
  ped.flinch -= dt;
  ped.angle = dampAngle(ped.angle, Math.atan2(ped.flinchFaceX - ped.x, ped.flinchFaceZ - ped.z), 9, dt);
  const dx = ped.flinchX - ped.x, dz = ped.flinchZ - ped.z;
  const d = Math.hypot(dx, dz);
  ped.speed = damp(ped.speed, 0.7, 10, dt);
  if (d > 0.05) {
    const step = Math.min(ped.speed * dt, d);
    ped.x += (dx / d) * step;
    ped.z += (dz / d) * step;
  }
  resolveCollisions(ped, ped.radius);
  avoidVehicles(ped, dt);
}

/**
 * 车流避让：
 *  · 近身重叠仍然推出（原有行为）
 *  · 8 米内的快车预计会扫到行人时，向车道外侧让 1.2 米
 */
function avoidVehicles(ped, dt) {
  if (!G.vehicles) return;
  for (let i = 0; i < G.vehicles.length; i++) {
    const v = G.vehicles[i];
    if (!v || v.destroyed) continue;
    const dx = ped.x - v.x, dz = ped.z - v.z;
    const d2 = dx * dx + dz * dz;
    if (d2 > 64) continue;                       // 8 米
    if (Math.abs((v.y ?? 0) - (ped.y ?? 0)) > 2.0) continue;

    if (ped.dodgeT <= 0 && ped.dodgeCd <= 0) {
      const vx = v.vx || 0, vz = v.vz || 0;
      const speed2 = vx * vx + vz * vz;
      const side = vx * dz - vz * dx;
      const reach = v.spec.wid * 0.5 + ped.radius + 0.3;
      if (speed2 > 64 && vx * dx + vz * dz > 0 && side * side <= reach * reach * speed2) {
        const offset = (side >= 0 ? 1.2 : -1.2) / Math.sqrt(speed2);
        ped.dodgeX = ped.x - vz * offset;
        ped.dodgeZ = ped.z + vx * offset;
        ped.dodgeT = 0.55;
        ped.dodgeCd = 2.0;
      }
    }

    const h = circleVsOBB(ped.x, ped.z, ped.radius, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle);
    if (h) { ped.x += h.nx * h.depth; ped.z += h.nz * h.depth; }
  }
}

/* ---------------- 路缘等车 / 撞人反应 ---------------- */

/** 该等待点是否已被别的等车路人占用（0.9 米内） */
function waitSpotTaken(ped, x, z) {
  const list = G.npcs;
  if (!list) return false;
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    if (!o || o === ped || !o.waitingCross || o.waitX == null) continue;
    const dx = o.waitX - x, dz = o.waitZ - z;
    if (dx * dx + dz * dz < 0.81) return true;
  }
  return false;
}

/** 等待点不能压进楼体 / 花坛（与 sidewalk 的 blockedAt 同义） */
function waitSpotBlocked(x, z) {
  if (!G.colliders) return false;
  const list = G.colliders.query(x, z, 0.45);
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const nx = Math.max(b.x - b.hw, Math.min(x, b.x + b.hw));
    const nz = Math.max(b.z - b.hd, Math.min(z, b.z + b.hd));
    const dx = x - nx, dz = z - nz;
    if (dx * dx + dz * dz < 0.2025) return true;   // 0.45²
  }
  return false;
}

/**
 * 给等车的行人一个个人站位：沿路缘方向错开 0.8~3.2 米、
 * 再向远离马路的一侧退 0.4~1.0 米。用 ped.id 哈希保证方向确定性；
 * 站位被占就继续沿路缘外推，最多试 4 次，仍不空就原地等。
 * 只在开始等待时算一次，不进入每帧热路径。
 */
function assignWaitSpot(ped) {
  const ax = ped.node.x, az = ped.node.z;
  const cdx = ped.nextNode.x - ax, cdz = ped.nextNode.z - az;
  const cd = Math.hypot(cdx, cdz) || 1;
  const cx = cdx / cd, cz = cdz / cd;          // 过街方向
  const px = -cz, pz = cx;                     // 垂直于过街方向 = 沿路缘
  const h = hashPed(ped.id || 0);
  const sign = h < 0.5 ? -1 : 1;
  let along = (0.8 + h * 2.4) * sign;          // 0.8~3.2 米
  const back = 0.4 + ((h * 7) % 1) * 0.6;      // 0.4~1.0 米
  for (let i = 0; i < 4; i++) {
    const x = ax + px * along - cx * back;
    const z = az + pz * along - cz * back;
    if (isSidewalkPoint(x, z) && !waitSpotTaken(ped, x, z) && !waitSpotBlocked(x, z)) {
      ped.waitX = x;
      ped.waitZ = z;
      return;
    }
    along += sign * 1.2;
    if (Math.abs(along) > 6) break;
  }
  /* 四处都挤：不硬挤，按当前点等 */
  ped.waitX = ax;
  ped.waitZ = az;
}

/** 同层车辆的行进线是否与即将进入的过街线冲突。 */
function crossingHasTraffic(ped, ux, uz, length) {
  const origin = ped.node;
  const edgeX = origin.x + ux * CURB_INSET, edgeZ = origin.z + uz * CURB_INSET;
  const midX = origin.x + ux * length * 0.5, midZ = origin.z + uz * length * 0.5;
  const py = ped.y ?? 0;
  for (const v of G.vehicles) {
    if (!v || v.destroyed || Math.abs((v.y ?? 0) - py) >= 3) continue;
    const vx = v.vx || 0, vz = v.vz || 0;
    const speed2 = vx * vx + vz * vz;
    if (speed2 < 0.64) continue;

    // 下路缘前保留一个车头余量，即使车辆还在拐弯。
    const ex = edgeX - v.x, ez = edgeZ - v.z;
    if (ex * ex + ez * ez < 100 && ex * vx + ez * vz > 0) return true;

    const dx = v.x - midX, dz = v.z - midZ;
    const lateral = dx * -uz + dz * ux;
    const lateralSpeed = vx * -uz + vz * ux;
    const along = dx * ux + dz * uz;
    const alongSpeed = vx * ux + vz * uz;
    const reach = length * 0.5 - CURB_INSET + 2;
    if (Math.abs(lateralSpeed) < 0.1) {
      if (Math.abs(lateral) < 3 && (Math.abs(along) <= reach ||
          (Math.abs(along) < reach + 18 && along * alongSpeed < 0))) return true;
      continue;
    }
    const at = -lateral / lateralSpeed;
    if (at < -0.4 || at > length / CROSS_SPEED + 1) continue;
    const meet = along + alongSpeed * at;
    if (Math.abs(meet) <= reach && at < (meet + reach) / CROSS_SPEED + 1.5) return true;
  }
  return false;
}

/** 正在马路中间：14 米内有一辆车以 > 5 m/s 的接近速度压过来 */
function crossingClosingFast(ped) {
  const vs = G.vehicles;
  if (!vs) return false;
  const py = ped.y ?? 0;
  for (let i = 0; i < vs.length; i++) {
    const v = vs[i];
    if (!v || v.destroyed) continue;
    const dx = ped.x - v.x, dz = ped.z - v.z;
    const d2 = dx * dx + dz * dz;
    if (d2 > 196 || d2 < 1e-4) continue;       // 14 m
    if (Math.abs((v.y ?? 0) - py) >= 3) continue;
    const vx = v.vx || 0, vz = v.vz || 0;
    if ((vx * dx + vz * dz) / Math.sqrt(d2) > 5) return true;
  }
  return false;
}

function stepAcross(ped, speed, dt) {
  const from = ped.node, to = ped.nextNode;
  const dx = to.x - from.x, dz = to.z - from.z;
  const length = Math.hypot(dx, dz);
  const ux = dx / length, uz = dz / length;
  if (!ped.crossing) {
    ped.dodgeT = 0;
    const atCurb = Math.hypot(ped.x - from.x, ped.z - from.z) <= 0.25;
    if ((ped.crossCommit || atCurb || ped.waitX != null) && crossingHasTraffic(ped, ux, uz, length)) {
      ped.waitT += dt;
      if (ped.waitT >= CROSS_WAIT_MAX && from.links.some((edge) => !edge.cross)) {
        planWalk(ped, { allowCross: false });
        return false;
      }
      ped.waitingCross = true;
      ped.stuckT = 0;
      if (!ped.crossCommit && ped.waitX == null) assignWaitSpot(ped);
      if (ped.waitX != null && !ped.crossCommit) {
        moveDirect(ped, ped.waitX, ped.waitZ, WALK_SPEED, dt);
      } else {
        ped.speed = damp(ped.speed, 0, 10, dt);
      }
      ped.angle = dampAngle(ped.angle, Math.atan2(dx, dz), 4, dt);
      return false;
    }

    ped.waitingCross = false;
    if (!ped.crossCommit && !atCurb) {
      moveDirect(ped, from.x, from.z, WALK_SPEED, dt);
      return false;
    }
    ped.waitX = null;
    ped.waitZ = null;
    ped.crossCommit = true;
    moveDirect(ped, to.x, to.z, speed, dt);
    const progress = (ped.x - from.x) * ux + (ped.z - from.z) * uz;
    ped.crossing = progress >= CURB_INSET;
    return ped.crossing;
  }

  ped.hurryCheck -= dt;
  if (!ped.hurry && ped.hurryCheck <= 0) {
    ped.hurryCheck = CROSS_WAIT_CHECK;
    ped.hurry = crossingClosingFast(ped);
  }
  return stepOnPath(ped, ped.hurry ? Math.max(CROSS_SPEED * 1.6, speed) : speed, dt);
}

/**
 * 玩家撞到人：1.25 米左右的踉跄冲量 + 转向玩家，0.5 秒后
 * 30% 逃跑 3 秒 / 70% 嘟囔一声继续走。每名行人 3 秒冷却，
 * 避开 player.js 里那套 0.72 米「柔顺分离」的持续推挤。
 */
function detectBump(ped, p) {
  if (ped.bumpT > 0 || ped.bumpCd > 0) return;
  const car = p.inVehicle;
  if (car) {
    /* 高速撞人由 street.js 的 checkPedImpacts 负责；这里只管低速顶到 */
    const sp = Math.abs(car.speed ?? Math.hypot(car.vx || 0, car.vz || 0));
    if (sp < 1.5 || sp > 2.2) return;
    if (Math.abs((car.y ?? 0) - ped.y) > 2.2) return;
    const h = circleVsOBB(ped.x, ped.z, ped.radius,
      car.x, car.z, car.spec.len * 0.5, car.spec.wid * 0.5, car.angle);
    if (h) triggerBump(ped, car.x, car.z);
    return;
  }
  const dx = ped.x - p.x, dz = ped.z - p.z;
  const d2 = dx * dx + dz * dz;
  if (d2 > 0.81) return;                       // 0.9 m
  if ((p.speed || 0) < 2.5) return;            // 慢走 / 站定不算撞
  if (Math.abs((p.y ?? 0) - ped.y) > 1.2) return;
  if ((p.vx || 0) * dx + (p.vz || 0) * dz <= 0) return;   // 人不在前进方向
  triggerBump(ped, p.x, p.z);
}

function triggerBump(ped, fromX, fromZ) {
  const dx = ped.x - fromX, dz = ped.z - fromZ;
  const d = Math.hypot(dx, dz) || 1;
  ped.bumpT = 0.5;
  ped.bumpCd = 3;
  ped.bumpVx = (dx / d) * 6.2;                 // 衰减积分 ≈ 1.2 m
  ped.bumpVz = (dz / d) * 6.2;
  ped.bumpFromX = fromX;
  ped.bumpFromZ = fromZ;
  ped.bumpFlee = rng() < 0.3;
  ped.speed = 0;
  ped.waitingCross = false;                    // 被撞了就别再干等
  ped.waitX = null;
  ped.waitZ = null;
  ped.crossCommit = false;
  ped.chatTarget = null;
  ped.idleTimer = 0;
  if (ped.state === 'idle') ped.state = 'walk';
  ped.angle = Math.atan2(fromX - ped.x, fromZ - ped.z);
}

/** 踉跄位移（指数衰减）→ 0.5 秒到点时逃跑 / 嘟囔并恢复行走 */
function updateBump(ped, dt, p) {
  ped.bumpT -= dt;
  ped.angle = dampAngle(ped.angle,
    Math.atan2(ped.bumpFromX - ped.x, ped.bumpFromZ - ped.z), 10, dt);
  if (ped.bumpT > 0.15) {
    ped.x += ped.bumpVx * dt;
    ped.z += ped.bumpVz * dt;
    const decay = Math.exp(-4 * dt);
    ped.bumpVx *= decay;
    ped.bumpVz *= decay;
  }
  ped.speed = damp(ped.speed, 0, 10, dt);
  if (ped.bumpT <= 0) {
    ped.bumpT = 0;
    ped.bumpVx = 0;
    ped.bumpVz = 0;
    ped.crossCommit = false;
    if (ped.bumpFlee) {
      const px = p ? p.x : ped.bumpFromX;
      const pz = p ? p.z : ped.bumpFromZ;
      startPanic(ped, 3, px, pz);
    } else {
      pedVoice(ped, 'grunt', 1);
      if (!ped.nextNode) planWalk(ped);
    }
  }
  resolveCollisions(ped, ped.radius);
  avoidVehicles(ped, dt);
  postMove(ped, dt);
  applyAnimation(ped, dt);
  syncMesh(ped, dt);
}

/* ---------------- 更新 ---------------- */

/**
 * 行人距离 LOD（0.25 s 一次）：
 *  ≤35 m 全细节；35–65 m 收手臂与手持道具；>65 m 只留躯干。
 *  尸体 25 m 外只剩躯干（近处不动，保留倒地死亡表现）。
 */
function applyPedLOD(ped, p) {
  const mesh = ped.mesh;
  if (!mesh) return;
  const ud = mesh.userData;
  if (!ud.arms || !ud.legs) return;
  const d = Math.hypot(ped.x - p.x, ped.z - p.z);
  let arms, legs;
  if (ped.dead) {
    arms = d <= 25;
    legs = d <= 25;
  } else {
    arms = d <= 35;
    legs = d <= 65;
  }
  for (let i = 0; i < ud.arms.length; i++) ud.arms[i].visible = arms;
  for (let i = 0; i < ud.legs.length; i++) ud.legs[i].visible = legs;

  /* 闲站路人瞄过路车：挂在 0.25 s LOD 上，不新增每帧扫描 */
  if (!ped.dead && ped.state === 'idle' && ped.glanceT <= 0 && ped.glanceCd <= 0) {
    const vs = G.vehicles;
    if (vs) {
      let best = null, bd2 = 36;                  // 6 m
      for (let i = 0; i < vs.length; i++) {
        const v = vs[i];
        if (!v || v.destroyed) continue;
        const dx = v.x - ped.x, dz = v.z - ped.z;
        const d2 = dx * dx + dz * dz;
        if (d2 >= bd2) continue;
        if ((v.vx || 0) * (v.vx || 0) + (v.vz || 0) * (v.vz || 0) < 9) continue;  // > 3 m/s
        bd2 = d2; best = v;
      }
      if (best) {
        ped.glanceV = best;
        ped.glanceT = 1.2;
        ped.glanceCd = 3;
      }
    }
  }
}

/**
 * 行人每帧更新
 * @param dt 秒
 * @param ctx { player } 可选
 */
export function updatePeds(dt, ctx) {
  const p = (ctx && ctx.player) || G.player;
  if (!p) return;
  const aimed = !p.inVehicle && p.ads === true && p.weapon && p.weapon !== 'fists';
  const aimX = aimed ? Math.sin(p.aimAngle) : 0;
  const aimZ = aimed ? Math.cos(p.aimAngle) : 0;

  pedClock += dt;
  /* 新爆炸 → 30 米内恐慌；每帧只多扫一遍爆炸数组（通常为空） */
  panicFromExplosions();

  /* 距离 LOD 节拍：0.25 s 一次；与下面的既有遍历共用，不新增循环 */
  pedLodAcc += dt;
  const lodNow = pedLodAcc >= 0.25;
  if (lodNow) pedLodAcc = 0;

  for (let i = G.npcs.length - 1; i >= 0; i--) {
    const ped = G.npcs[i];
    if (!ped) continue;
    if (lodNow) applyPedLOD(ped, p);

    // 受击击退速度衰减（存活与临终倒地期间均生效）
    if (ped.hitStun > 0) ped.hitStun = Math.max(0, ped.hitStun - dt);
    if (ped.knockVx || ped.knockVz) {
      ped.x += ped.knockVx * dt;
      ped.z += ped.knockVz * dt;
      resolveCollisions(ped, ped.radius);
      const decay = Math.exp(-8.5 * dt);
      ped.knockVx *= decay;
      ped.knockVz *= decay;
      if (Math.hypot(ped.knockVx, ped.knockVz) < 0.08) {
        ped.knockVx = 0;
        ped.knockVz = 0;
      }
    }

    if (ped.dead) {
      /* 有人被撞死 / 打死 → 周围的人四散（撞人逻辑在 street.js，只能在这里补） */
      if (!ped.deathPanic) {
        ped.deathPanic = true;
        panicPedsAround(ped.x, ped.z, 30, 4);
      }
      if (ped.deathFall != null && ped.deathFall < 1) {
        ped.deathFall = Math.min(1, ped.deathFall + dt / 0.35);
        const ease = 1 - (1 - ped.deathFall) * (1 - ped.deathFall);
        if (ped.mesh) {
          const floor = surfaceHeightAt(ped.x, ped.z, ped.y);
          ped.y = damp(ped.y ?? floor, floor, 12, dt);
          ped.mesh.rotation.x = -Math.PI * 0.5 * ease;
          ped.mesh.position.set(ped.x, ped.y + 0.4 * ease, ped.z);
        }
      }
      ped.deathTimer += dt;
      if (ped.deathTimer > 8) {
        disposePed(ped);
        G.npcs.splice(i, 1);
      }
      continue;
    }

    /* 让车 / 闪避冷却 */
    ped.dodgeCd = Math.max(0, ped.dodgeCd - dt);
    ped.bumpCd = Math.max(0, ped.bumpCd - dt);

    /* 玩家（步行或低速车辆）撞到人 → 踉跄；高速撞飞仍归 street.js */
    if (!ped.isGuard) detectBump(ped, p);

    /* 中弹（hp 下降）→ 警员借墙 / 守卫压制；damageNpc 在 combat.js 改 hp */
    if (ped.hp < ped.hpLast) {
      ped.hpLast = ped.hp;
      pedVoice(ped, 'grunt', 0.3);
      onNpcDamaged(ped, p);
    } else {
      ped.hpLast = ped.hp;
    }

    /* 近处被枪指着且视线无遮挡，才触发举枪恐慌。 */
    if (aimed && !ped.isGuard && ped.state !== 'flee') {
      const dx = ped.x - p.x, dz = ped.z - p.z;
      const distance2 = dx * dx + dz * dz;
      const forward = dx * aimX + dz * aimZ;
      const py = p.y ?? 0;
      if (distance2 < 64 && forward > 0 && forward * forward >= 0.75 * distance2 &&
          Math.abs(ped.y - py) < 3 && hasClearSight(p, py + 1.3, ped, ped.y + 1.3)) {
        startPanic(ped, 4, p.x, p.z);
      }
    }

    /* 外部（main.js 开枪回调 / combat.js 中弹 / street.js 抢车）直接把 state
       设成 flee 时，补上威胁点并向外扩散一次。 */
    if (ped.state === 'flee' && !ped.isGuard && !ped.panicActive) {
      startPanic(ped, clamp(ped.panicTimer || 4, 3, 6), p.x, p.z);
    }
    if (ped.state === 'flee' && ped.panicActive) spreadPanic(ped);

    // 守卫 / 徒步警员
    if (ped.isGuard && ped.guardPost) {
      if (ped.isCop) updateFootCop(ped, p, dt);
      else updateMissionGuard(ped, p, dt);
      resolveCollisions(ped, ped.radius);
      avoidVehicles(ped, dt);
      postMove(ped, dt);
      applyAnimation(ped, dt);
      syncMesh(ped, dt);
      continue;
    }

    // 被玩家撞了：先踉跄 0.5 秒，再决定逃跑还是嘟囔一声继续走
    if (ped.bumpT > 0) {
      updateBump(ped, dt, p);
      continue;
    }

    // 恐慌状态：沿人行道远离威胁点（不穿墙、不半路横穿）
    if (ped.state === 'flee') {
      // 外部回调可能把计时器拉到 7 秒；统一收在 3~6 秒的恐慌区间内
      if (ped.panicTimer > 6) ped.panicTimer = 6;
      ped.panicTimer -= dt;
      ped.panicUntil = pedClock + Math.max(0, ped.panicTimer);
      if (ped.panicTimer <= 0) {
        ped.state = 'walk';
        ped.panicTimer = 0;
        ped.panicUntil = 0;
        ped.panicActive = false;
        ped.panicFromX = undefined;
        ped.panicFromZ = undefined;
        if (!ped.pathCross[0]) planWalk(ped);
      } else {
        const fromX = ped.panicFromX ?? p.x;
        const fromZ = ped.panicFromZ ?? p.z;
        ped.panicThink -= dt;
        if (!ped.nextNode || (!ped.pathCross[0] && ped.panicThink <= 0)) {
          ped.panicThink = randRange(rng, 0.9, 1.7);
          planWalk(ped, { away: { x: fromX, z: fromZ }, steps: 3 });
        }
        const approachingCross = ped.pathCross[0] && !ped.crossing;
        if (ped.pathCross[0]) {
          stepAcross(ped, FLEE_SPEED, dt);
        } else if (ped.nextNode) {
          stepOnPath(ped, FLEE_SPEED, dt);
        } else {
          if (ped.state === 'idle') continue;
          // 图外（水里 / 地图边缘）：直接远离
          const dx = ped.x - fromX, dz = ped.z - fromZ;
          const away = Math.atan2(dx, dz) + ped.panicWander;
          ped.angle = dampAngle(ped.angle, away, 9, dt);
          ped.speed = damp(ped.speed, FLEE_SPEED, 9, dt);
          ped.x += Math.sin(ped.angle) * ped.speed * dt;
          ped.z += Math.cos(ped.angle) * ped.speed * dt;
        }
        resolveCollisions(ped, ped.radius);
        if (!approachingCross) {
          avoidVehicles(ped, dt);
          postMove(ped, dt);
        }

        // 跑进海里就停下
        if (!isDrivableAt(ped.x, ped.z)) {
          ped.x -= Math.sin(ped.angle) * ped.speed * dt;
          ped.z -= Math.cos(ped.angle) * ped.speed * dt;
          ped.speed *= 0.6;
        }
        if (!ped.waitingCross) trackStuck(ped, dt);
        applyAnimation(ped, dt);
        syncMesh(ped, dt);
        continue;
      }
    }

    // 鸣笛受惊：面向来车、朝人行道外挪半步，1.2 秒后继续原路
    if (ped.flinch > 0) {
      updateFlinch(ped, dt);
      applyAnimation(ped, dt);
      syncMesh(ped, dt);
      continue;
    }

    /* 闲站：走到地方就停下来抽烟 / 聊天；恐慌优先级高于它 */
    if (ped.state === 'idle') {
      ped.speed = damp(ped.speed, 0, 8, dt);
      ped.idleTimer -= dt;
      ped.chatCd -= dt;
      if (ped.chatCd <= 0) {
        ped.chatCd = randRange(rng, 0.8, 1.6);
        // 附近还有闲站的人就转过去面对面（成对聊天）
        let partner = null, bd = 3.6 * 3.6;
        for (let k = 0; k < G.npcs.length; k++) {
          const o = G.npcs[k];
          if (!o || o === ped || o.dead || o.state !== 'idle') continue;
          const ox = o.x - ped.x, oz = o.z - ped.z;
          const d2 = ox * ox + oz * oz;
          if (d2 < bd) { bd = d2; partner = o; }
        }
        ped.chatTarget = partner;
      }
      const ct = ped.chatTarget;
      ped.glanceT = Math.max(0, ped.glanceT - dt);
      ped.glanceCd = Math.max(0, ped.glanceCd - dt);
      if (ped.glanceT <= 0) ped.glanceV = null;
      /* 面向优先级：身边的玩家 > 路过的车 > 聊天对象（全部阻尼转身） */
      const pdx = p.x - ped.x, pdz = p.z - ped.z;
      if (pdx * pdx + pdz * pdz < 49) {                 // 7 m
        ped.angle = dampAngle(ped.angle, Math.atan2(pdx, pdz), 3, dt);
      } else if (ped.glanceT > 0 && ped.glanceV && !ped.glanceV.destroyed) {
        ped.angle = dampAngle(ped.angle,
          Math.atan2(ped.glanceV.x - ped.x, ped.glanceV.z - ped.z), 5, dt);
      } else if (ct && !ct.dead && ct.state === 'idle') {
        ped.angle = dampAngle(ped.angle, Math.atan2(ct.x - ped.x, ct.z - ped.z), 3, dt);
      }
      if (ped.idleTimer <= 0) {
        ped.state = 'walk';
        ped.chatTarget = null;
        planWalk(ped);
      }
      avoidVehicles(ped, dt);
      postMove(ped, dt);
      applyAnimation(ped, dt);
      syncMesh(ped, dt);
      continue;
    }

    // 常态漫游：沿人行道图走
    if (!ped.nextNode && !planWalk(ped)) {
      /* 图外 / 图这段断了：以前只是原地站着，state 仍是 'walk' —— 既不动
         也不触发重吸附，最后 3 秒位移 <0.5 m，被当成「卡住的行人」。
         连续两次无路可走就重吸附回最近人行道节点；还不行就进入 idle
         （闲站会自己等 idleTimer 到期再重新规划），不留在 walk 状态装走路。 */
      ped.lostPath = (ped.lostPath || 0) + 1;
      ped.speed = damp(ped.speed, 0, 8, dt);
      if (ped.lostPath >= 2 && ped.resnapCd <= 0) {
        ped.lostPath = 0;
        resnapPed(ped);
      } else if (ped.lostPath >= 2) {
        ped.lostPath = 0;
        ped.state = 'idle';
        ped.idleTimer = randRange(rng, 1.5, 3);
        ped.chatCd = 0;
        ped.chatTarget = null;
      }
      postMove(ped, dt);
      applyAnimation(ped, dt);
      syncMesh(ped, dt);
      continue;
    }
    ped.lostPath = 0;

    const crossNext = ped.pathCross[0] === true;
    const approachingCross = crossNext && !ped.crossing;
    const bx = ped.x, bz = ped.z;
    const cross = crossNext ? stepAcross(ped, CROSS_SPEED, dt) : stepOnPath(ped, WALK_SPEED, dt);
    if (cross) ped.idleTimer = 0;               // 过街途中不闲站
    resolveCollisions(ped, ped.radius);
    /* 灯柱 / 消防栓这类 0.3 m 的街具：resolveCollisions 只有沿法线推出，
       没有切向滑动，行人会顶着杆子永远原地踏步。检测「这一步被整个推回」
       后，沿垂直于前进方向横挪约 1.1 米绕过去（postMove 在碰撞之后执行）。 */
    if (!approachingCross && ped.dodgeT <= 0 && ped.speed > 0.5 && ped.nextNode &&
        Math.hypot(ped.x - bx, ped.z - bz) < 0.02) {
      const t = ped.nextNode;
      const dx = t.x - ped.x, dz = t.z - ped.z;
      const d = Math.hypot(dx, dz) || 1;
      const sgn = ((ped.id || 0) & 1) ? 1 : -1;
      ped.dodgeX = ped.x - (dz / d) * 1.1 * sgn;
      ped.dodgeZ = ped.z + (dx / d) * 1.1 * sgn;
      ped.dodgeT = 0.5;
      ped.dodgeCd = Math.max(ped.dodgeCd || 0, 0.25);
    }
    if (!approachingCross) {
      avoidVehicles(ped, dt);
      postMove(ped, dt);
    }

    if (!isDrivableAt(ped.x, ped.z)) {
      resnapPed(ped);
    } else if (!ped.nextNode) {
      // 到路径终点
      ped.speed = damp(ped.speed, 0, 8, dt);
      if (ped.loiter && rng() < 0.7) {
        ped.state = 'idle';
        ped.idleTimer = randRange(rng, 3, 8);
        ped.chatCd = 0;
        ped.chatTarget = null;
      } else {
        planWalk(ped);
      }
    }
    if (!ped.waitingCross) trackStuck(ped, dt);

    applyAnimation(ped, dt);
    syncMesh(ped, dt);
  }

  /* 雨伞实例跟着 0.25 s LOD 节拍走：只重排矩阵，不新建几何 / 材质 */
  if (lodNow) updateUmbrellas(G.npcs, p);
}

/** 真双腿交替步态 + 双臂反向摆动 + 持枪瞄准平滑过渡 */
function applyAnimation(ped, dt) {
  const ud = ped.mesh.userData;
  const distance = Math.hypot(ped.x - (ped.poseX ?? ped.x), ped.z - (ped.poseZ ?? ped.z));
  ped.poseX = ped.x;
  ped.poseZ = ped.z;
  const speed = Math.min(distance / dt, FLEE_SPEED);
  ped.walkPhase += speed * dt * 2.6;
  ped.shootRecoil = damp(ped.shootRecoil || 0, 0, 12, dt);
  const swing = Math.min(1, speed / FLEE_SPEED);
  const s = Math.sin(ped.walkPhase * 2.4);
  const fleeing = ped.state === 'flee';
  const idle = ped.state === 'idle' || speed < 0.18;
  /* 25% 的闲站路人看手机：右臂抬起 + 轻微含胸低头（纯姿势，没有道具） */
  const phone = ped.state === 'idle' && ped.phone && !ped.isGuard;

  if (ud.guardGun) ud.guardGun.visible = !!ped.isGuard;

  if (ud.body) {
    const by = idle ? Math.sin(pedClock * 1.4 + ped.walkPhase) * 0.006 : Math.abs(s) * (fleeing ? 0.055 : 0.03) * swing;
    const bz = idle ? Math.sin(pedClock * 0.9 + ped.walkPhase) * 0.018 : s * (fleeing ? 0.075 : 0.045) * swing;
    const bx = (fleeing && !idle ? -0.22 * Math.max(0.35, swing) : 0) + (phone ? 0.14 : 0);
    /* 躯干反向旋转：肩线比髋部慢半拍，走起来不再像一块木板 */
    const byaw = idle ? Math.sin(pedClock * 0.6 + ped.walkPhase) * 0.012 : -s * 0.09 * swing;
    /* 头部减震：步幅上浮时躯干略后仰，头顶的俯仰摆幅比肩线小一档 */
    const headPitch = idle ? 0 : -Math.abs(s) * 0.022 * swing;
    /* 呼吸 / 重心：闲站时慢慢左右换脚，靠 position.x 复用，不新增对象 */
    const shiftX = idle ? Math.sin(pedClock * 0.55 + ped.walkPhase) * 0.012 : 0;
    ud.body.position.x = damp(ud.body.position.x, shiftX, 6, dt);
    ud.body.position.y = damp(ud.body.position.y, by, 14, dt);
    ud.body.rotation.y = damp(ud.body.rotation.y, byaw, 10, dt);
    ud.body.rotation.z = damp(ud.body.rotation.z, bz, 14, dt);
    ud.body.rotation.x = damp(ud.body.rotation.x, bx + headPitch, 12, dt);
  }

  const legAmp = idle ? 0 : (fleeing ? 0.68 : 0.48) * swing;
  const targetLegL = legAmp * s;
  const targetLegR = -legAmp * s;
  if (ud.legL) ud.legL.rotation.x = damp(ud.legL.rotation.x, targetLegL, 14, dt);
  if (ud.legR) ud.legR.rotation.x = damp(ud.legR.rotation.x, targetLegR, 14, dt);
  /* 踝部滚动：承重侧脚掌外缘先着地，整条腿绕髋微微侧倾（廉价、无新对象） */
  const ankleRoll = idle ? 0 : s * 0.035 * swing;
  if (ud.legL) ud.legL.rotation.z = damp(ud.legL.rotation.z, ankleRoll, 12, dt);
  if (ud.legR) ud.legR.rotation.z = damp(ud.legR.rotation.z, ankleRoll, 12, dt);

  let targetArmL = idle ? Math.sin(pedClock * 1.4 + ped.walkPhase) * 0.025 : -legAmp * 0.72 * s;
  let targetArmR = idle ? -Math.sin(pedClock * 1.4 + ped.walkPhase) * 0.025 : legAmp * 0.72 * s;
  if (phone) {
    targetArmR = -1.15;               // 抬前臂到胸前看手机
    targetArmL = -0.12;
  }
  if (ped.isGuard) {
    if (ped.aiming) {
      targetArmR = -1.48 - (ped.shootRecoil || 0) * 0.25;
      targetArmL = -0.35;
    } else {
      targetArmR = -0.45;
    }
  }
  if (ud.armL) ud.armL.rotation.x = damp(ud.armL.rotation.x, targetArmL, 14, dt);
  if (ud.armR) ud.armR.rotation.x = damp(ud.armR.rotation.x, targetArmR, 16, dt);
}

function syncMesh(ped, dt = 0.016) {
  // 贴地：跟随地形高度
  ped.y = damp(ped.y, surfaceHeightAt(ped.x, ped.z, ped.y), 10, dt);
  ped.mesh.position.set(ped.x, ped.y, ped.z);
  ped.mesh.rotation.y = ped.angle;
}

/** 守卫向玩家开火 */
function fireAt(ped, player) {
  // 看不到玩家就别开枪。6 参 3D 视线判定：眼高参与遮挡测试，
  // 所以站在楼顶/桥上俯射不会被误判成「隔着一栋楼」。
  const pedEye = (ped.y ?? surfaceHeightAt(ped.x, ped.z)) + 1.3;
  const playerEye = (player.y ?? surfaceHeightAt(player.x, player.z)) + 1.2;
  if (!hasClearSight(ped, pedEye, player, playerEye)) return;
  ped.shootRecoil = 1;
  /* 按世界坐标做距离衰减 / 左右定位；老环境没有 sfxAt 时退回单声道 */
  const Audio = window.NB?.Audio;
  if (Audio?.sfxAt) Audio.sfxAt('shot', ped.x, ped.z);
  else Audio?.sfx('shot');
  const pedY = ped.y ?? surfaceHeightAt(ped.x, ped.z);
  const playerY = player.y ?? surfaceHeightAt(player.x, player.z);
  const fx = ped.x, fy = pedY + 1.3, fz = ped.z;
  // 警卫开枪也会吓跑附近路人（警卫自己不会逃，由 startPanic 过滤）
  panicPedsAround(fx, fz, 25, 4);
  const dx = player.x - fx, dz = player.z - fz;
  const len = Math.hypot(dx, dz) || 1;
  const dir = {
    x: dx / len + (rng() - 0.5) * 0.12,
    y: ((playerY + 1.2) - fy) / len + (rng() - 0.5) * 0.05,
    z: dz / len + (rng() - 0.5) * 0.12,
  };
  const dl = Math.hypot(dir.x, dir.y, dir.z) || 1;
  dir.x /= dl; dir.y /= dl; dir.z /= dl;

  spawnBullet(fx, fy, fz, dir.x, dir.y, dir.z, 8, 50, false, ped);
}

/* ---------------- 增删 ---------------- */

/**
 * 释放一名行人的 GPU 资源并从场景摘掉（不改 G.npcs，由调用方决定何时 splice）。
 * 行人的几何体是每人一份的合并网格；材质是共享的 pedMat，绝不能跟着释放。
 */
export function disposePed(ped) {
  const mesh = ped && ped.mesh;
  if (!mesh) return;
  if (mesh.parent) mesh.parent.remove(mesh);
  mesh.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry?.dispose();
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) if (m && m !== pedMat) m.dispose();
  });
  ped.mesh = null;
}

/** 移除最老的行人 */
function despawnOldestPed() {
  /* 优先回收平民：任务守卫 / 徒步警员被硬上限挤掉会直接毁掉任务或追捕。
     只有找不出平民时才退而求其次。 */
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < G.npcs.length; i++) {
      const p = G.npcs[i];
      if (!p || p.dead) continue;
      if (pass === 0 && p.isGuard) continue;
      disposePed(p);
      G.npcs.splice(i, 1);
      return;
    }
  }
}

/** 回收离玩家太远的行人 */
export function despawnFarPeds() {
  const p = G.player;
  if (!p) return;
  for (let i = G.npcs.length - 1; i >= 0; i--) {
    const ped = G.npcs[i];
    if (ped.dead) continue;
    // 任务守卫不回收；徒步警员（isGuard 也成立）可以回收
    if (ped.isGuard && !ped.isCop) continue;
    const d = Math.hypot(ped.x - p.x, ped.z - p.z);
    if (d > 110) {
      disposePed(ped);
      G.npcs.splice(i, 1);
    }
  }
}

/** 近环候选：必须是人行道带上的点，且不在镜头视锥里（会突兀地刷在眼前） */
function pickNearSpawnPoint(p) {
  for (let t = 0; t < NEAR_RING_TRIES; t++) {
    const a = rng() * Math.PI * 2;
    /* 半径平方偏置：均匀撒在圆环面积上会让近环空出一个大洞，
       越靠近 12 米越密，才真能填满玩家眼前的街面。 */
    const u = rng();
    const r = NEAR_RING_MIN + (NEAR_RING_MAX - NEAR_RING_MIN) * u * u;
    const x = p.x + Math.cos(a) * r;
    const z = p.z + Math.sin(a) * r;
    if (!isSidewalkPoint(x, z)) continue;
    if (waitSpotBlocked(x, z)) continue;
    if (isInViewFrustum(x, z)) continue;
    return { x, z };
  }
  return null;
}

/** 远环候选：吸附到最近的人行道节点（沿用旧版刷新方式） */
function pickFarSpawnPoint(p) {
  for (let t = 0; t < 6; t++) {
    const a = rng() * Math.PI * 2;
    const r = randRange(rng, FAR_RING_MIN, FAR_RING_MAX);
    const sp = nearestSidewalkPoint(p.x + Math.cos(a) * r, p.z + Math.sin(a) * r, 3);
    if (sp && sp.dist <= 18) return sp;
  }
  return null;
}

/** 在双环里挑一个刷新点并生成；近环找不到就退回远环 */
function spawnDensityPed(p, preferNear) {
  let pt = null;
  let exact = false;
  if (preferNear || rng() < NEAR_RING_SHARE) {
    pt = pickNearSpawnPoint(p);
    exact = !!pt;
  }
  if (!pt) pt = pickFarSpawnPoint(p);
  if (!pt) return false;
  const ped = spawnPed(pt.x, pt.z, exact ? { snap: false } : undefined);
  /* 精确落点起步第一步就是过街边：站回路口节点，别在走廊外点亮 crossing */
  if (exact && ped && ped.pathCross.length && ped.pathCross[0]) {
    ped.x = ped.node.x;
    ped.z = ped.node.z;
    ped.y = surfaceHeightAt(ped.x, ped.z, ped.y);
    if (ped.mesh) ped.mesh.position.set(ped.x, ped.y, ped.z);
  }
  return true;
}

/** 在玩家周围补充行人到目标密度（近环 60% / 远环 40%，再补近场） */
export function maintainPedDensity(target = 30, spawnLimit = Infinity) {
  const p = G.player;
  if (!p) return;
  let near = 0;
  /* 活人数量单独数：尸体要在场景里躺 8 秒（倒地动画 + 血迹），
     但它们不该占 PED_HARD_CAP 的人口配额，否则大屠杀之后街道不再刷新。 */
  let live = 0;
  for (const ped of G.npcs) {
    if (ped.dead) continue;
    live++;
    if (ped.isGuard) continue;
    if (Math.hypot(ped.x - p.x, ped.z - p.z) < 90) near++;
  }
  let toSpawn = target - near;
  let remaining = spawnLimit;
  const maxAttempts = Math.min(12, spawnLimit * 3);
  let attempts = 0;
  while (toSpawn > 0 && remaining > 0 && attempts++ < maxAttempts && live < PED_HARD_CAP) {
    if (!spawnDensityPed(p, false)) continue;
    toSpawn--;
    remaining--;
    live++;
  }

  /* 目标被星级压低时（42 → 24），多出来的人从 40 m 外最远处收掉，街区真的变空。
     近场不参与回收，避免和下一条的近场补位来回刷。 */
  if (near > target) {
    let trim = Math.min(near - target, Number.isFinite(spawnLimit) ? 1 : TRIM_PER_TICK);
    while (trim-- > 0) {
      let far = null;
      let farD2 = TRIM_MIN_RADIUS * TRIM_MIN_RADIUS;
      for (const ped of G.npcs) {
        if (ped.dead || ped.isGuard) continue;
        const dx = ped.x - p.x, dz = ped.z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > farD2) { farD2 = d2; far = ped; }
      }
      if (!far) break;
      const i = G.npcs.indexOf(far);
      if (i >= 0) G.npcs.splice(i, 1);
      disposePed(far);
      near--;
    }
  }

  /* 近场补位：站在街上时 35 m 内至少 12 人。只补近环，不动远景总量。 */
  if (p.inVehicle || remaining <= 0) return;
  let nearField = 0;
  for (const ped of G.npcs) {
    if (ped.dead || ped.isGuard) continue;
    if (Math.hypot(ped.x - p.x, ped.z - p.z) < NEAR_FIELD_RADIUS) nearField++;
  }
  let topUp = Math.min(remaining, NEAR_FIELD_TOPUP);
  while (nearField < NEAR_FIELD_TARGET && topUp-- > 0 && live < PED_HARD_CAP) {
    if (!spawnDensityPed(p, true)) break;
    nearField++;
    live++;
  }
}

