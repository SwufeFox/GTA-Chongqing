/* ============================================================
   combat.js — 子弹、爆炸、伤害结算、通缉系统
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { G, lineOfSight, worldToCell, isDrivable, terrainHeightAt } from './state.js';
import { clamp, randRange } from './core.js';
import { circleVsOBB } from './physics.js';
import { reportCrime } from './wanted.js';

const BULLET_POOL = 64;

/** 子弹池 */
function makeBullet() {
  const geo = new THREE.BoxGeometry(0.055, 0.055, 2.6);
  const mat = new THREE.MeshBasicMaterial({ color: 0xffeb88, toneMapped: false });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.visible = false;
  return {
    mesh, alive: false,
    x: 0, y: 0, z: 0,
    dx: 0, dy: 0, dz: 0,
    speed: 145, life: 0, dmg: 0,
    fromPlayer: false,
    range: 60, travelled: 0,
  };
}

export function initCombat(scene) {
  G.bulletPool = [];
  const group = new THREE.Group();
  for (let i = 0; i < BULLET_POOL; i++) {
    const b = makeBullet();
    group.add(b.mesh);
    G.bulletPool.push(b);
  }
  scene.add(group);
  G.bulletGroup = group;

  // 爆炸特效池与全局爆炸入口
  G.explosions = [];
  G.explode = explode;
}

/** 发射一颗子弹 */
export function spawnBullet(x, y, z, dx, dy, dz, dmg, range, fromPlayer) {
  if (!G.bulletPool) return;
  const b = G.bulletPool.find((x2) => !x2.alive);
  if (!b) return;
  b.alive = true;
  b.x = x; b.y = y; b.z = z;
  b.dx = dx; b.dy = dy; b.dz = dz;
  b.speed = 145;
  b.dmg = dmg;
  b.range = range;
  b.travelled = 0;
  b.fromPlayer = fromPlayer;
  b.mesh.material.color.setHex(fromPlayer ? 0xffeb88 : 0xff4d6d);
  b.mesh.visible = true;
  b.mesh.position.set(x, y, z);
  b.mesh.lookAt(x + dx * 10, y + dy * 10, z + dz * 10);
  if (fromPlayer) G.flashMuzzle?.(x, y, z);
}

/** 更新所有子弹 + 分段扫掠防穿透命中判定 */
export function updateBullets(dt) {
  if (!G.bulletPool) return;
  for (const b of G.bulletPool) {
    if (!b.alive) continue;
    const totalStep = b.speed * dt;
    const subSteps = Math.max(1, Math.ceil(totalStep / 0.55));
    const segStep = totalStep / subSteps;
    let hit = false;

    for (let s = 0; s < subSteps && !hit; s++) {
      b.travelled += segStep;
      b.x += b.dx * segStep;
      b.y += b.dy * segStep;
      b.z += b.dz * segStep;

      if (b.fromPlayer) {
        // 命中 NPC（传入子弹方向击退）
        for (const npc of G.npcs) {
          if (npc.dead) continue;
          const dx = npc.x - b.x, dz = npc.z - b.z;
          const ny = npc.y ?? 0;
          if (dx * dx + dz * dz < 0.85 && b.y >= ny && b.y <= ny + 1.88) {
            damageNpc(npc, b.dmg, b.dx, b.dz);
            G.hitMarker = 0.14;
            makeSpark(b.x, b.y, b.z);
            hit = true;
            break;
          }
        }
        // 命中车辆：OBB 精确盒判定，且跳过玩家自己乘坐的车
        if (!hit) {
          for (const v of G.vehicles) {
            if (v.destroyed || v === G.inVehicle) continue;
            const vy = v.y ?? 0;
            if (b.y < vy - 0.1 || b.y > vy + 2.2) continue;
            const dx = v.x - b.x, dz = v.z - b.z;
            const reach = v.spec.len * 0.6 + 0.5;
            if (dx * dx + dz * dz > reach * reach) continue;
            if (circleVsOBB(b.x, b.z, 0.22, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle)) {
              damageVehicle(v, b.dmg * 0.65);
              G.hitMarker = 0.12;
              makeSpark(b.x, b.y, b.z);
              hit = true;
              break;
            }
          }
        }
      } else {
        // 敌对子弹命中玩家（步行或骑摩托时均可直接命中）
        const p = G.player;
        if (p && p.alive && (!p.inVehicle || p.inVehicle.type === 'moto')) {
          const dx = p.x - b.x, dz = p.z - b.z;
          const py = p.y ?? terrainHeightAt(p.x, p.z);
          if (dx * dx + dz * dz < 0.72 && b.y >= py && b.y <= py + 1.85) {
            G.onPlayerDamaged?.(b.dmg, 'bullet', b.x, b.z);
            makeSpark(b.x, b.y, b.z);
            hit = true;
          }
        }
        // 敌对子弹命中玩家载具（OBB 精确判定）
        if (!hit && G.inVehicle) {
          const v = G.inVehicle;
          const vy = v.y ?? terrainHeightAt(v.x, v.z);
          if (b.y >= vy - 0.1 && b.y <= vy + 2.2 &&
              circleVsOBB(b.x, b.z, 0.22, v.x, v.z, v.spec.len * 0.5, v.spec.wid * 0.5, v.angle)) {
            damageVehicle(v, b.dmg * 0.35);
            makeSpark(b.x, b.y, b.z);
            hit = true;
          }
        }
      }

      // 命中地面 / 超出射程
      if (!hit) {
        const groundY = terrainHeightAt(b.x, b.z);
        if (b.y <= groundY + 0.05 || b.travelled > b.range) {
          hit = true;
          if (b.y <= groundY + 0.05) makeSpark(b.x, groundY + 0.15, b.z);
        }
      }

      // 命中建筑碰撞体
      if (!hit && G.colliders) {
        const list = G.colliders.query(b.x, b.z, 0.3);
        for (const c of list) {
          if (b.x > c.x - c.hw && b.x < c.x + c.hw && b.z > c.z - c.hd && b.z < c.z + c.hd && b.y < c.h) {
            hit = true;
            makeSpark(b.x, b.y, b.z);
            break;
          }
        }
      }
    }

    b.mesh.position.set(b.x, b.y, b.z);
    if (hit) {
      b.alive = false;
      b.mesh.visible = false;
    }
  }
}

/** NPC 受伤 */
export function damageNpc(npc, dmg, kx = 0, kz = 0) {
  if (npc.dead) return;
  npc.hp -= dmg;
  npc.state = 'flee';
  npc.panicTimer = 6;
  // 命中硬直与击退（优先用传入冲击向量，否则从玩家位置向外推）
  let ix = kx, iz = kz;
  if (ix === 0 && iz === 0 && G.player) {
    const dx = npc.x - G.player.x;
    const dz = npc.z - G.player.z;
    const d = Math.hypot(dx, dz) || 1;
    ix = dx / d;
    iz = dz / d;
  }
  const force = Math.min(7.5, 2.8 + dmg * 0.06);
  npc.knockVx = (npc.knockVx || 0) + ix * force;
  npc.knockVz = (npc.knockVz || 0) + iz * force;
  npc.hitStun = 0.16;

  if (npc.hp <= 0) {
    npc.dead = true;
    npc.state = 'dead';
    npc.deathFall = 0;
    G.onNpcKilled?.(npc);
    // 杀人引来通缉：要有目击者（警察/路人）才算
    if (npc.isCop) reportCrime('copKill', npc.x, npc.z);
    else if (npc.isGuard) reportCrime('guardKill', npc.x, npc.z);
    else if (npc.civilian) reportCrime('pedKill', npc.x, npc.z);
  }
}

/** 车辆受伤 */
export function damageVehicle(v, dmg) {
  v.hp -= dmg;
  if (v.hp <= 0 && !v.destroyed) {
    v.destroyed = true;
    v.onFire = true;
    v.hp = 0;
    v.speed = 0;
    explode(v.x, v.y + 0.8, v.z, 7.5, 95);
    if (v.isPolice) reportCrime('carDestroy', v.x, v.z);
  }
}

/** 爆炸：范围内伤害 + 多层冲击波特效 */
export function explode(x, y, z, radius, dmg) {
  if (!G.scene) return;
  // 内层白热火核
  const coreGeo = new THREE.SphereGeometry(radius * 0.34, 12, 10);
  const coreMat = new THREE.MeshBasicMaterial({
    color: 0xfff6cf, transparent: true, opacity: 0.95, depthWrite: false, toneMapped: false,
  });
  const coreMesh = new THREE.Mesh(coreGeo, coreMat);
  coreMesh.position.set(x, y + 0.25, z);
  G.scene.add(coreMesh);
  G.explosions.push({ mesh: coreMesh, life: 0.28, max: 0.28, geo: coreGeo, mat: coreMat });

  // 外层橙红火球
  const geo = new THREE.SphereGeometry(radius * 0.62, 14, 10);
  const mat = new THREE.MeshBasicMaterial({
    color: 0xff5a1f, transparent: true, opacity: 0.86, depthWrite: false, toneMapped: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(x, y, z);
  G.scene.add(mesh);
  G.explosions.push({ mesh, life: 0.56, max: 0.56, geo, mat });

  G.flashExplosion?.(x, y + 1.2, z);
  if (G.audio) G.audio.sfx('explosion');
  G.camShake = Math.max(G.camShake || 0, 0.72);

  // 伤害与冲击波推力
  const p = G.player;
  if (p && !p.inVehicle && Math.hypot(p.x - x, p.z - z) < radius) {
    G.onPlayerDamaged?.(dmg * 0.6, 'blast', x, z);
  }
  for (const npc of G.npcs) {
    if (npc.dead) continue;
    const dx = npc.x - x, dz = npc.z - z;
    const dist = Math.hypot(dx, dz);
    if (dist < radius) {
      const inv = 1 / (dist || 1);
      damageNpc(npc, dmg, dx * inv, dz * inv);
    }
  }
  const blastR = radius * 1.45;
  for (const v of G.vehicles) {
    const dx = v.x - x, dz = v.z - z;
    const dist = Math.hypot(dx, dz);
    if (dist < blastR && dist > 0.25) {
      const falloff = 1 - dist / blastR;
      const nx = dx / dist, nz = dz / dist;
      const push = 9.5 * falloff;
      v.speed = (v.speed || 0) + (Math.sin(v.angle) * nx + Math.cos(v.angle) * nz) * push;
      v.bodyRoll = clamp((v.bodyRoll || 0) + (rngBlastSign(dx, dz) * 0.14 * falloff), -0.18, 0.18);
      v.loadPitch = clamp((v.loadPitch || 0) - 0.08 * falloff, -0.14, 0.14);
      v.x += nx * falloff * 0.45;
      v.z += nz * falloff * 0.45;
    }
    if (!v.destroyed && dist < radius) damageVehicle(v, dmg);
  }
}

function rngBlastSign(dx, dz) {
  return (dx + dz) >= 0 ? 1 : -1;
}

/** 火花粒子（子弹击中） */
const sparks = [];
export function makeSpark(x, y, z) {
  if (!G.scene) return;
  const geo = new THREE.SphereGeometry(0.09, 4, 4);
  const mat = new THREE.MeshBasicMaterial({ color: 0xffd27a });
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  G.scene.add(m);
  sparks.push({ mesh: m, life: 0.18, geo, mat });
}

/** 更新特效 */
export function updateEffects(dt) {
  if (G.explosions) {
    for (let i = G.explosions.length - 1; i >= 0; i--) {
      const e = G.explosions[i];
      e.life -= dt;
      const t = Math.max(0, e.life / e.max);
      e.mesh.scale.setScalar(1 + (1 - t) * 1.6);
      e.mat.opacity = t;
      if (e.life <= 0) {
        G.scene.remove(e.mesh);
        e.geo.dispose(); e.mat.dispose();
        G.explosions.splice(i, 1);
      }
    }
  }
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i];
    s.life -= dt;
    s.mat.opacity = Math.max(0, s.life / 0.18);
    if (s.life <= 0) {
      G.scene.remove(s.mesh);
      s.geo.dispose(); s.mat.dispose();
      sparks.splice(i, 1);
    }
  }
}
