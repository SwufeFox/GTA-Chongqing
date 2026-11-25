/* ============================================================
   police.js — 警方追捕（GTA III / Vice City）
   按星级行为：
     1★ 一辆巡逻车追捕、尝试拦停（不开枪）
     2★ 两~三辆、开枪、主动撞击；停下的警车放出徒步警员
     3★ 更多警车、直升机
     3★+ 路障（横在玩家前方路上的警车 + 下车的警员）
     4★+ 特警卡车增援，直升机火力
   关键：警察不再精确追玩家，而是追「最后已知位置」（wanted.js 的 LKP）。
   真正看见玩家时才会转而直接追人（机会主义交战）。
   本文件的警车不走 vehicles.js 的交通 AI：driver = 'pursuit'，
   由 police.js 直接写 throttle / steer，目标就是 LKP。
   ============================================================ */

import { G, worldToCell, isDrivable, isRoad, terrainHeightAt, lineOfSight, isInViewFrustum } from './state.js';
import { createVehicle, removeVehicle } from './vehicles.js';
import { spawnPed, disposePed } from './npc.js';
import {
  wantedPressure, getLastKnownPos, getSearchRadius, isSearched, isPlayerSeen,
} from './wanted.js';
import { clamp, randRange, makeRng, normAngle, angleDiff } from './core.js';
import { updateHelis, clearHelis } from './police/heli.js';
import { spawnBullet } from './combat.js';

/* 自定义驾驶员标记：绕开 vehicles.js 的交通 AI，由本模块驾驶 */
const PURSUIT_DRIVER = 'pursuit';

const rng = makeRng(20250814);
let spawnTimer = 0;

/* 警用电台人声：只在值得说的时刻开口，且各自限流，避免刷屏
   dispatch＝新车出动、spotted＝重新发现玩家、backup＝升星、clear＝收队 */
const chatterCd = { dispatch: 0, spotted: 0 };
let unseenAcc = 0;        // 连续没被看见的秒数（本模块自用，比 wanted 的更宽松）
let starsSeen = 0;        // 上一次观察到的星级；用于识别升星 / 清零

function say(kind) {
  const Audio = window.NB?.Audio;
  if (!Audio?.radioChatter) return;
  Audio.radioChatter(kind);
}

/** 星级变化：升星喊增援，清零喊收队（clearWanted / 喷漆 / 被捕都会走到这里）
    在固定步长里做，不去包装 G.onWantedChanged，避免和别处的回调互相覆盖。 */
function watchStars() {
  const stars = G.wanted | 0;
  if (stars === starsSeen) return;
  if (stars > starsSeen) say('backup');
  else if (stars === 0) say('clear');
  starsSeen = stars;
}

/* 徒步警员 / 路障的模块级状态 */
let copTimer = 0;
const MAX_FOOT_COPS = 6;
let roadblockTimer = 8;
const MAX_ROADBLOCKS = 2;
const roadblocks = [];        // [{ x, z, cars: [...], cops: [...] }]

/** 每帧：按星级维持追捕车辆、开火、路障 */
export function updatePolice(dt) {
  const p = G.player;
  if (!p) return;

  const pressure = wantedPressure();
  const seen = isPlayerSeen();
  const searched = isSearched();
  /* getLastKnownPos() 每次都会新建对象；没有 LKP 时直接复用玩家对象（只读 x/z），
     避免这一行在每帧的追捕循环里制造垃圾。 */
  const lkp = getLastKnownPos() || p;

  /* ---- 升星 / 清零：无线电里的增援与收队 ---- */
  watchStars();

  /* ---- 电台人声：重新发现玩家 → 「看见他了」 ---- */
  chatterCd.dispatch = Math.max(0, chatterCd.dispatch - dt);
  chatterCd.spotted = Math.max(0, chatterCd.spotted - dt);
  if (seen) {
    // 至少眯了 1.2 秒才算「重新发现」，否则近身缠斗时会一直喊
    if (unseenAcc > 1.2 && chatterCd.spotted <= 0) {
      say('spotted');
      chatterCd.spotted = 6;
    }
    unseenAcc = 0;
  } else {
    unseenAcc += dt;
  }

  /* ---- 追捕车辆：开向 LKP ---- */
  updatePursuitCars(dt, p, pressure, lkp);

  /* ---- 增援 ---- */
  maintainPursuit(dt, p, pressure, lkp, seen, searched);

  /* ---- 开火（只有真的看得见才打）---- */
  updateGunfire(dt, p, pressure);

  /* ---- 徒步警员 ---- */
  updateFootCops(dt, p, searched, pressure);

  /* ---- 路障 ---- */
  updateRoadblocks(dt, pressure, p, searched);

  /* ---- 警笛：开关只看「有没有开着警笛的警车在听得到的范围内」。
         距离衰减/左右定位/段调度都在 audio.js 的渲染侧逐帧完成。 ---- */
  if (window.NB?.Audio) {
    let sirenOn = false;
    for (const v of G.vehicles) {
      if (!v.isPolice || v.destroyed || !v.sirenOn) continue;
      /* 弃置的空车（玩家下车后留下的警车）不该继续拉警笛；玩家正开着的车
         （H 键手动开关警笛）和路障车照常算。 */
      if (v.driver == null && !v.roadblock) continue;
      if (Math.hypot(v.x - p.x, v.z - p.z) > 260) continue;
      sirenOn = true;
      break;
    }
    NB.Audio.setSiren(sirenOn, G.wanted);
  }

  /* ---- 直升机（3★ 起，带探照灯；4★+ 会点射）---- */
  updateHelis(dt);
}

/* ============================================================
   追捕车辆：瞄准 LKP 驾驶
   ============================================================ */

/** 场上正在追捕的警车数量（路障车、被玩家抢走的不算） */
function pursuitCount() {
  let n = 0;
  for (const v of G.vehicles) {
    if (v.isPolice && !v.destroyed && !v.roadblock && v.driver === PURSUIT_DRIVER) n++;
  }
  return n;
}

/**
 * 生成点是否空着：minR 米内没有别的车。
 * 警车 / 路障以前只检查「是不是路」，会直接叠在玩家车或民用车上生成，
 * 两具 OBB 一出生就互相顶开（原地弹飞 / 车体插进对方）。
 */
function spawnSpotClear(x, z, minR = 8) {
  const r2 = minR * minR;
  for (const o of G.vehicles) {
    if (!o || o.destroyed) continue;
    const dx = o.x - x, dz = o.z - z;
    if (dx * dx + dz * dz < r2) return false;
  }
  return true;
}

/** 增援：数量不足且还在被搜/被看见时才刷车 */
function maintainPursuit(dt, p, pressure, lkp, seen, searched) {
  if (G.wanted <= 0 || pressure.cars <= 0) return;
  if (!seen && !searched) return;                 // 已经甩脱：不再增援
  if (pursuitCount() >= pressure.cars) return;

  spawnTimer -= dt;
  if (spawnTimer > 0) return;
  spawnTimer = pressure.lockCity ? 0.9 : 1.5;
  spawnPoliceCar(pressure, p, lkp, seen);
}

/** 生成一辆追捕车：看得见时截在前方，看不见时刷在搜索圈边缘 */
function spawnPoliceCar(pressure, p, lkp, seen) {
  if (!G.city) return;
  const heavy = pressure.heavy && rng() < 0.4;
  const radius = getSearchRadius() || 20;
  const baseAng = p.inVehicle ? (p.inVehicle.angle || 0) : (p.angle || 0);

  /* 前 20 次尝试避开镜头：车不该当着玩家的面凭空出现 */
  let hiddenOnly = 20;

  for (let attempt = 0; attempt < 60; attempt++) {
    let x, z, ang;
    if (attempt === 20) {
      /* 镜头里挑不出来：退一步，直接刷在玩家正后方 120~160 米 */
      const back = baseAng + Math.PI + randRange(rng, -0.28, 0.28);
      const d = randRange(rng, 120, 160);
      const bx = p.x + Math.cos(back) * d;
      const bz = p.z + Math.sin(back) * d;
      const bc = worldToCell(bx, bz);
      if (!isDrivable(bc.cx, bc.cy)) continue;    // 背后是江/楼：换下一次尝试
      if (!spawnSpotClear(bx, bz, 8)) continue;   // 别叠在别的车上
      placePursuitCar(pressure, heavy, bx, bz, back);
      return;
    }
    if (seen) {
      // 看见玩家：刷在前方道路上（GTA 的拦截感）
      ang = baseAng + randRange(rng, -0.5, 0.5);
      const d = randRange(rng, 95, 150);
      x = p.x + Math.cos(ang) * d;
      z = p.z + Math.sin(ang) * d;
    } else {
      // 没看见：警察只知道 LKP，从搜索圈边缘出发
      ang = rng() * Math.PI * 2;
      const d = radius + randRange(rng, 20, 90);
      x = lkp.x + Math.cos(ang) * d;
      z = lkp.z + Math.sin(ang) * d;
    }
    const c = worldToCell(x, z);
    if (!isDrivable(c.cx, c.cy)) continue;
    if (attempt < 40 && !isRoad(c.cx, c.cy)) continue;   // 优先刷在路面上
    // 镜头里看得见就别刷（前 20 次硬性要求；之后放宽，免得永远刷不出来）
    if (hiddenOnly > 0 && isInViewFrustum(x, z)) { hiddenOnly--; continue; }
    if (!spawnSpotClear(x, z, 8)) continue;

    placePursuitCar(pressure, heavy, x, z, ang);
    return;
  }
}

/** 真正造车入列（涂装 / 驾驶员 / 火力都在建网格前定好） */
function placePursuitCar(pressure, heavy, x, z, ang) {
  /* 涂装在建网格前就要定好：公安深色，4★ 特警卡车更厚重 */
  const v = createVehicle(heavy ? 'truck' : 'police', x, z, ang, {
    faction: 'police',
    color: heavy ? 0x1b1f2a : 0x14161d,
    roof: 0x0d0f14,
  });
  v.driver = PURSUIT_DRIVER;
  v.ctrlMode = 'external';
  v.sirenOn = true;
  v.aggressive = pressure.ram;
  v.fireTimer = randRange(rng, 0.8, 1.6);
  v.y = terrainHeightAt(x, z);
  v.heavy = heavy;
  G.vehicles.push(v);
  /* 新车出动 = 调度台在无线电里派车（限流 4 秒，路上多车时不叠成一片） */
  if (chatterCd.dispatch <= 0) {
    say('dispatch');
    chatterCd.dispatch = 4;
  }
}

/**
 * 追捕残骸回收：警车炸成残骸后 updatePursuitCars 会跳过它，
 * 不回收就会永远滞留在 G.vehicles 里（污染 counts().police，也白占 draw call）。
 * 规则：通缉清零 → 立刻收；离玩家 80 米以上 → 立刻收；烧完 5 秒 → 收。
 * 路障残骸归 updateRoadblocks 管，玩家抢走的警车当民用残骸留着。
 * 返回本帧回收的辆数（自检直接驱动这个入口）。
 */
export function reapPursuitWrecks(p) {
  if (!p) return 0;
  let n = 0;
  for (let i = G.vehicles.length - 1; i >= 0; i--) {
    const v = G.vehicles[i];
    if (!v || !v.isPolice || !v.destroyed) continue;
    if (v.roadblock) continue;
    if (v.driver !== PURSUIT_DRIVER) continue;
    const dp = Math.hypot(v.x - p.x, v.z - p.z);
    if (G.wanted <= 0 || dp > 80 || (v.burnTimer ?? 0) > 5) {
      removePoliceCar(v);
      n++;
    }
  }
  return n;
}

/** 每帧驱动所有追捕车：目标默认是 LKP，真正看见玩家时追人 */
function updatePursuitCars(dt, p, pressure, lkp) {
  reapPursuitWrecks(p);
  for (let i = G.vehicles.length - 1; i >= 0; i--) {
    const v = G.vehicles[i];
    if (!v || !v.isPolice || v.destroyed || v.roadblock) continue;
    if (v.driver !== PURSUIT_DRIVER) continue;      // 被玩家抢走 / 已交还

    const dp = Math.hypot(v.x - p.x, v.z - p.z);

    /* ---- 该撤了：通缉清零，或者已经离得太远 ---- */
    if (G.wanted <= 0) {
      v.coolOff = (v.coolOff ?? 4) - dt;
      // 通缉清零后不再追人：原地收车，过几秒再撤走
      v.throttle = 0;
      v.brake = 1;
      v.steer = 0;
      v.handbrake = true;
      v.sirenOn = false;
      if (v.coolOff <= 0 || dp > 120) removePoliceCar(v);
      /* 关键：不要落到下面的 driveTo —— 那里会把 throttle 重新写成 1、
         把 sirenOn 打开，通缉清零后的 4 秒里警车仍在追着玩家跑。 */
      continue;
    } else if (dp > 260) {
      removePoliceCar(v);
      continue;
    }

    /* ---- 机会主义交战：每 0.25 秒做一次视线判定 ---- */
    v.spotTimer = (v.spotTimer ?? 0) - dt;
    if (v.spotTimer <= 0) {
      v.spotTimer = 0.25;
      v.seesPlayer = dp < 95 && lineOfSight(
        v.x, (v.y ?? terrainHeightAt(v.x, v.z)) + 1.3, v.z,
        p.x, (p.y ?? terrainHeightAt(p.x, p.z)) + 1.2, p.z);
    }

    // 看得见 → 追人；看不见 → 追 LKP（警察也不知道你在哪）
    driveTo(v, v.seesPlayer ? p : lkp, dt, pressure);
  }
}

/**
 * 追捕车辆的下一个路网航点：沿 roadnet 从车所在节点开向目标所在节点。
 * 返回 { x, z } 或 null（没有路网 / 找不到路 / 已经同节点）。
 * 每辆车缓存 route 与重算时刻，避免每帧 BFS。
 */
function routeWaypoint(v, target, dt) {
  const net = G.roadnet;
  if (!net) return null;

  v.routeTimer = (v.routeTimer ?? 0) - dt;
  const stale = v.routeTimer <= 0 || !v.route || !v.route.length;
  /* 偏离路线太远（>15 m）也立刻重算 */
  const offRoute = v.routeWp && Math.hypot(v.routeWp.x - v.x, v.routeWp.z - v.z) > 15;

  if (stale || offRoute) {
    v.routeTimer = 2;
    v.route = null;
    v.routeWp = null;

    const a = net.nearestNode(v.x, v.z);
    const b = net.nearestNode(target.x, target.z);
    if (!a || !b) return null;
    if (a.id === b.id) {
      /* 同一个路口：直接开向目标 */
      return null;
    }
    const segs = net.route(a, b);
    if (!segs || !segs.length) return null;
    v.route = segs;
    v.routeIdx = 0;
  }

  if (!v.route || !v.route.length) return null;

  /* 推进航点：已经到手的这个路口（或开过去了）就换下一个 */
  let idx = v.routeIdx ?? 0;
  let seg = v.route[idx];
  let node = net.nodes[seg.dir > 0 ? seg.to : seg.from];
  while (node && Math.hypot(node.x - v.x, node.z - v.z) < 9 && idx < v.route.length - 1) {
    idx++;
    seg = v.route[idx];
    node = net.nodes[seg.dir > 0 ? seg.to : seg.from];
  }
  v.routeIdx = idx;

  /* 车道偏移：往行进方向的右侧让出半个车道，别贴着中线开 */
  const fromN = net.nodes[seg.dir > 0 ? seg.from : seg.to];
  if (!node || !fromN) return null;
  const sx = node.x - fromN.x, sz = node.z - fromN.z;
  const sl = Math.hypot(sx, sz) || 1;
  const off = seg.laneOffset ?? 2.5;
  const wp = { x: node.x + (-sz / sl) * off, z: node.z + (sx / sl) * off };
  v.routeWp = wp;
  return wp;
}

/** 简易警车驾驶：转向目标、控制速度、卡住时倒车。
 * 只写 throttle / steer / brake，物理仍由 vehicles.js 负责。
 *
 * 转向分两种情况：
 *   近（≤25 m）且看得见 → 直接朝目标开（近身逼停 / 撞人）
 *   远或看不见          → 沿 roadnet 的下一个路口转向，像人一样开马路
 * 寻路每车缓存，最多 2 秒重算一次，或车偏离路线 15 米以上时才提前重算。
 */
function driveTo(v, target, dt, pressure) {
  const dx = target.x - v.x, dz = target.z - v.z;
  const d = Math.hypot(dx, dz);

  const direct = d <= 25 && !!v.seesPlayer;
  const aim = direct ? target : (routeWaypoint(v, target, dt) || target);

  const want = Math.atan2(aim.z - v.z, aim.x - v.x);
  const diff = angleDiff(want, v.angle);

  v.sirenOn = true;


  /* ---- 卡住自救：倒车一秒再重来 ---- */
  v.unstick = Math.max(0, (v.unstick || 0) - dt);
  if (v.unstick > 0) {
    v.throttle = -0.7;
    v.brake = 0;
    v.handbrake = false;
    v.steer = clamp(-diff * 2.2, -1, 1);
    return;
  }
  if (Math.abs(v.speed) < 0.6 && v.throttle > 0.5) v.stuckTimer = (v.stuckTimer || 0) + dt;
  else v.stuckTimer = 0;
  if (v.stuckTimer > 2.2) {
    v.stuckTimer = 0;
    v.unstick = 1.1;
  }

  /* ---- 转向 ---- */
  const ahead = Math.min(14, 5 + Math.abs(v.speed) * 0.6);
  const c = worldToCell(v.x + Math.cos(v.angle) * ahead, v.z + Math.sin(v.angle) * ahead);
  const clearAhead = isDrivable(c.cx, c.cy);
  if (!clearAhead) {
    // 前方没路：打方向打得更狠，靠碰撞物理贴着墙滑过去
    v.steer = clamp(diff * 3.4 + Math.sign(diff || 1) * 0.4, -1, 1);
  } else {
    v.steer = clamp(diff * 2.6, -1, 1);
  }

  /* ---- 目标速度 ---- */
  let targetSpeed;
  if (d < 8 && !v.seesPlayer) {
    targetSpeed = 0;                              // 到 LKP 了：停车搜索
  } else {
    targetSpeed = Math.min(v.spec.maxSpeed, (pressure.ram ? 9 : 7) + d * 0.75);
  }
  if (Math.abs(diff) > 0.9) targetSpeed = Math.min(targetSpeed, 8);
  if (!clearAhead) targetSpeed = Math.min(targetSpeed, 6);

  const cur = Math.abs(v.speed);
  if (targetSpeed <= 0.5 && cur < 1.2) {
    v.throttle = 0;
    v.brake = 1;
    v.handbrake = true;                            // 停在 LKP 上，像 GTA 搜街
  } else if (cur < targetSpeed - 0.6) {
    v.throttle = 1;
    v.brake = 0;
    v.handbrake = false;
  } else if (cur > targetSpeed + 1.6) {
    v.throttle = 0;
    v.brake = 0.65;
    v.handbrake = false;
  } else {
    v.throttle = 0.35;
    v.brake = 0;
    v.handbrake = false;
  }
}

/** 移除一辆追捕车（网格 + 数组） */
function removePoliceCar(v) {
  removeVehicle(v);
}

/* ============================================================
   开火
   ============================================================ */

function updateGunfire(dt, p, pressure) {
  if (!pressure.shoot) return;
  const range = pressure.heavy ? 45 : 34;
  for (const v of G.vehicles) {
    if (!v.isPolice || v.destroyed) continue;
    /* 只有正在追捕的警车开火：玩家抢来又丢下的警车不是自动炮台 */
    if (v.driver !== PURSUIT_DRIVER) continue;
    if (v.roadblock) continue;                    // 路障车是布景，不会开火
    const dist = Math.hypot(p.x - v.x, p.z - v.z);
    if (dist > range) continue;
    v.fireTimer = (v.fireTimer ?? 1) - dt;
    if (v.fireTimer > 0) continue;
    v.fireTimer = 0.7 + rng() * 0.9;
    // 不隔着楼开枪
    if (!lineOfSight(
      v.x, (v.y ?? terrainHeightAt(v.x, v.z)) + 1.3, v.z,
      p.x, (p.y ?? terrainHeightAt(p.x, p.z)) + 1.2, p.z)) continue;
    shootAtPlayer(v, p, pressure.heavy ? 13 : 9);
  }
}

/** 警察开枪（按世界坐标做距离衰减 / 左右定位） */
function shootAtPlayer(car, player, dmg) {
  const Audio = window.NB?.Audio;
  if (Audio?.sfxAt) Audio.sfxAt('shot', car.x, car.z);
  else Audio?.sfx('shot');
  const carY = car.y ?? terrainHeightAt(car.x, car.z);
  const playerY = player.y ?? terrainHeightAt(player.x, player.z);
  const from = { x: car.x, y: carY + 1.5, z: car.z };
  const dx = player.x - from.x, dz = player.z - from.z;
  const len = Math.hypot(dx, dz) || 1;
  const dir = {
    x: dx / len + (rng() - 0.5) * 0.10,
    y: ((playerY + 1.3) - from.y) / len + (rng() - 0.5) * 0.05,
    z: dz / len + (rng() - 0.5) * 0.10,
  };
  const dl = Math.hypot(dir.x, dir.y, dir.z) || 1;
  dir.x /= dl; dir.y /= dl; dir.z /= dl;

  spawnBullet(from.x, from.y, from.z, dir.x, dir.y, dir.z, dmg, 60, false, car);
}

/* ============================================================
   徒步警员
   2★ 起，从「停在 LKP 附近的警车」里放出 1~2 名警员；
   岗位在 LKP 周围（不是玩家脚下）——他们也是在搜索。
   ============================================================ */

/** 在车旁放 n 名徒步警员，岗位是 (postX, postZ) 周围；out 收集生成的警员 */
function deployFootCops(car, count, postX, postZ, postR, out) {
  let spawned = 0;
  const sideAng = car.angle + Math.PI / 2;
  for (let i = 0; i < count; i++) {
    const side = i % 2 === 0 ? 1 : -1;
    let px = car.x + Math.cos(sideAng) * (2.4 + 0.6 * i) * side;
    let pz = car.z + Math.sin(sideAng) * (2.4 + 0.6 * i) * side;
    const c = worldToCell(px, pz);
    if (!isDrivable(c.cx, c.cy)) {
      px = car.x;
      pz = car.z;
    }
    const ped = spawnPed(px, pz, { role: 'cop' });
    if (!ped) continue;
    ped.isGuard = true;
    ped.isCop = true;
    ped.civilian = false;
    ped.hp = 45;
    ped.state = 'walk';
    ped.guardPost = {
      x: postX + randRange(rng, -3, 3),
      z: postZ + randRange(rng, -3, 3),
      radius: postR,
    };
    ped.shootTimer = randRange(rng, 0.5, 1.4);
    out?.push(ped);
    spawned++;
  }
  /* 真的有人下车了：这辆车从此是空车（乘员系统据此不再画车内的人）。
     用标记而不是清 driver —— 追捕计数 / 残骸回收都还认这个 driver。 */
  if (spawned > 0) car.crewOut = true;
  return spawned;
}

/** 移除一名徒步警员 */
function removeCopPed(n) {
  const i = G.npcs.indexOf(n);
  if (i >= 0) G.npcs.splice(i, 1);
  disposePed(n);
}

function updateFootCops(dt, p, searched, pressure) {
  /* 已经甩掉 / 星级不够：所有徒步警员停止追捕 */
  if (!searched || G.wanted < 2) {
    for (const n of G.npcs) {
      if (!n.isCop || n.dead) continue;
      if (n.guardPost) n.guardPost = null;
      n.state = 'walk';
    }
    /* 通缉清零：徒步警员就地消失，否则每轮追捕都会把上一轮的警员留下 */
    if (G.wanted < 1) {
      for (let i = G.npcs.length - 1; i >= 0; i--) {
        const n = G.npcs[i];
        if (n.isCop) removeCopPed(n);
      }
    }
    return;
  }

  /* 上限：星级决定（wantedPressure().foot），再夹在硬上限内 */
  const cap = clamp(pressure?.foot ?? MAX_FOOT_COPS, 0, MAX_FOOT_COPS);
  const lkpNow = getLastKnownPos() || p;
  const spreadNow = Math.max(6, Math.min(30, getSearchRadius()));
  let count = 0;
  for (const n of G.npcs) {
    if (!n.isCop || n.dead) continue;
    /* 上一轮搜索结束时被清了岗位的警员：重新搜索时把他们派回岗位。
       只清 guardPost 不重新武装的话，这些警员仍占着人数上限却永远
       在 updatePeds 里走平民分支 —— 第二次追捕就再也叫不动徒步警员了。 */
    if (!n.guardPost) {
      n.guardPost = { x: lkpNow.x + randRange(rng, -3, 3), z: lkpNow.z + randRange(rng, -3, 3), radius: spreadNow };
      n.state = 'walk';
      if (!n.cop) n.cop = { think: 0, los: false, phase: 'idle', timer: 0, burst: 0, routeT: 0, next: null, last: null };
    }
    count++;
  }
  if (count >= cap) return;

  copTimer -= dt;
  if (copTimer > 0) return;

  /* 找一辆停在 LKP 附近的警车（警察在搜街时会下车） */
  const lkp = getLastKnownPos() || p;
  let best = null;
  let bestD = Infinity;
  for (const v of G.vehicles) {
    if (!v.isPolice || v.destroyed) continue;
    if (v.driver === 'player' || v.roadblock) continue;
    if (Math.abs(v.speed) > 3.5) continue;
    if (G.time - (v.lastCopDrop || -999) < 8) continue;
    const d = Math.hypot(v.x - lkp.x, v.z - lkp.z);
    if (d > 70 || d >= bestD) continue;
    best = v;
    bestD = d;
  }
  if (!best) {
    copTimer = 0.8;
    return;
  }

  best.lastCopDrop = G.time;
  const want = Math.min(2, cap - count, 1 + (rng() < 0.45 ? 1 : 0));
  // 岗位撒在 LKP 周围，形成一圈搜索队形
  const spread = Math.max(6, Math.min(30, getSearchRadius()));
  const spawned = deployFootCops(best, want, lkp.x, lkp.z, spread);
  copTimer = spawned ? randRange(rng, 2.5, 4.5) : 1.2;
}

/* ============================================================
   路障（3★+）
   在玩家前方 80~120 米的路上横停一辆警车，警员下车守着。
   车用外部控制钉在原地，不参与追击。
   ============================================================ */

/** 把路障车钉死在生成时的位置 */
function pinRoadblockCar(v) {
  if (v.driver === 'player') return;              // 被玩家抢走：不再钉住
  v.ctrlMode = 'external';
  v.x = v.blockX;
  v.z = v.blockZ;
  v.angle = v.blockAngle;
  v.speed = 0;
  v.vx = 0;
  v.vz = 0;
  v.throttle = 0;
  v.brake = 1;
  v.steer = 0;
  v.handbrake = true;
  v.y = terrainHeightAt(v.x, v.z);
  v.sirenOn = true;
  if (v.mesh) {
    v.mesh.position.set(v.x, v.y, v.z);
    v.mesh.rotation.y = -v.angle;
  }
}

/** 估算某点处道路的走向（弧度，模 π）；找不到道路返回 null */
function roadTangent(x, z) {
  let best = null;
  let bestScore = -1;
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 8;
    const dx = Math.cos(a) * 8;
    const dz = Math.sin(a) * 8;
    const c1 = worldToCell(x + dx, z + dz);
    const c2 = worldToCell(x - dx, z - dz);
    const s = (isRoad(c1.cx, c1.cy) ? 1 : 0) + (isRoad(c2.cx, c2.cy) ? 1 : 0);
    if (s > bestScore) {
      bestScore = s;
      best = a;
    }
  }
  return bestScore > 0 ? best : null;
}

/** 移除一辆路障车（只处理我们自己生成的） */
function removeRoadblockCar(v) {
  removeVehicle(v);
}

function removeRoadblock(rb) {
  for (const v of rb.cars) {
    if (v.driver === 'player') continue;          // 玩家开走的就当民用警车留下
    removeRoadblockCar(v);
  }
  rb.cars.length = 0;
  for (const n of rb.cops) removeCopPed(n);
  rb.cops.length = 0;
}

/** 在玩家前方道路上生成一个路障（一辆横停的警车 + 下车的警员） */
function spawnRoadblock(p) {
  if (!G.city || !G.map) return false;
  const baseAng = p.inVehicle && p.inVehicle.angle != null ? p.inVehicle.angle : (p.angle || 0);

  for (let attempt = 0; attempt < 60; attempt++) {
    const spread = attempt < 30 ? 0.35 : 1.2;
    const ang = baseAng + randRange(rng, -spread, spread);
    const dist = randRange(rng, 80, 120);            // GTA 的路障：前方 80~120 米
    const x = p.x + Math.cos(ang) * dist;
    const z = p.z + Math.sin(ang) * dist;
    const c = worldToCell(x, z);
    if (!isDrivable(c.cx, c.cy) || !isRoad(c.cx, c.cy)) continue;
    if (!spawnSpotClear(x, z, 8)) continue;      // 别叠在玩家/别的车上

    const roadAng = roadTangent(x, z);
    if (roadAng == null) continue;
    const blockAng = normAngle(roadAng + Math.PI / 2);  // 横着挡路

    const v = createVehicle('police', x, z, blockAng, { faction: 'police', color: 0x14161d, roof: 0x0d0f14 });
    v.driver = null;                 // 没人开：车停着，人站在旁边
    v.ctrlMode = 'external';
    v.sirenOn = true;
    v.roadblock = true;
    v.blockX = x;
    v.blockZ = z;
    v.blockAngle = blockAng;
    v.y = terrainHeightAt(x, z);
    G.vehicles.push(v);
    pinRoadblockCar(v);

    /* 车上的人下车：两名警员守在车后（岗位在路障处） */
    const cops = [];
    deployFootCops(v, 2, x, z, 26, cops);

    roadblocks.push({ x, z, cars: [v], cops });
    return true;
  }
  return false;
}

function updateRoadblocks(dt, pressure, p, searched) {
  /* 维护已有的路障：钉住 + 清理 */
  for (let i = roadblocks.length - 1; i >= 0; i--) {
    const rb = roadblocks[i];
    const dPlayer = Math.hypot(rb.x - p.x, rb.z - p.z);
    let gone = !pressure.roadblock || dPlayer > 240;
    for (const v of rb.cars) {
      if (v.driver === 'player') { v.roadblock = false; gone = true; continue; }
      if (G.vehicles.indexOf(v) < 0 || !v.mesh || v.destroyed) { gone = true; continue; }
      pinRoadblockCar(v);
    }
    if (gone) {
      removeRoadblock(rb);
      roadblocks.splice(i, 1);
    }
  }

  /* 生成条件：3★+、玩家在车内、还在被搜 */
  if (!pressure.roadblock || !searched || !p.inVehicle) {
    roadblockTimer = Math.max(roadblockTimer, 3);
    return;
  }
  if (roadblocks.length >= MAX_ROADBLOCKS) return;

  roadblockTimer -= dt;
  if (roadblockTimer > 0) return;

  // 玩家身边已经有路障，不重复叠
  for (const rb of roadblocks) {
    if (Math.hypot(rb.x - p.x, rb.z - p.z) < 70) {
      roadblockTimer = 6;
      return;
    }
  }

  roadblockTimer = spawnRoadblock(p) ? randRange(rng, 26, 40) : 3;
}

/* ============================================================
   清场
   ============================================================ */

/** 清场：被捕或进医院时清掉所有追捕车、路障、徒步警员 */
export function clearPursuit() {
  for (let i = G.vehicles.length - 1; i >= 0; i--) {
    const v = G.vehicles[i];
    if (!v.isPolice) continue;
    removeVehicle(v);
  }
  roadblocks.length = 0;
  roadblockTimer = 8;
  spawnTimer = 0;

  for (let i = G.npcs.length - 1; i >= 0; i--) {
    const n = G.npcs[i];
    if (!n.isCop) continue;
    disposePed(n);
    G.npcs.splice(i, 1);
  }
  copTimer = 0;

  clearHelis();
  if (window.NB?.Audio) NB.Audio.setSiren(false);
}
