import {
  MAP_W, MAP_H, CELL, CELL_WATER, CELL_LAND, CELL_BRIDGE, WORLD_MIN_X, WORLD_MIN_Z,
} from '../mapdata.js';
import { ASPHALT_LIFT } from './streets.js';
import { storyBridgeHeightAt } from './storybridge.js';
import { storyStairs, storyTreadHeight } from './storysites.js';
import { BANK_SUBDIV, createRiverShore } from './shoreline.js';
import { createEmbankments } from './embankments.js';
import { createHillsideStairs } from './hillside-stairs.js';

/** 每格细分为 2×2 子格，渲染与高度查询共用。 */
export const TERRAIN_SUBDIV = 2;

/** 取地图某格的海拔（米），越界返回 0。 */
export function groundHeight(map, cx, cy) {
  if (!map || cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return 0;
  return map.height[cy * MAP_W + cx] ?? 0;
}

function cellKind(map, cx, cy) {
  if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return -1;
  return map.cells[cy * MAP_W + cx];
}

function isGap(kind) {
  return kind === CELL_WATER || kind === -1;
}

function isDeck(kind) {
  return kind === CELL_BRIDGE || kind === CELL_LAND;
}

function deckSample(map, cx, cz) {
  if (cx < 0 || cz < 0 || cx >= MAP_W || cz >= MAP_H) return 0;
  const index = cz * MAP_W + cx;
  return map.bridgeDecks?.get(index) ?? map.height[index] ?? 0;
}

function rasterSurfaceHeightInCell(map, fx, fz, cx, cz) {
  let kind = cellKind(map, cx, cz);
  const gap = kind === CELL_WATER || kind < 0;
  if (gap || kind === CELL_BRIDGE) {
    const bx = Math.floor(fx - 1e-6), bz = Math.floor(fz - 1e-6);
    if (bx !== cx || bz !== cz) {
      const back = cellKind(map, bx, bz);
      const onEdge = bx === cx || bz === cz;
      // 水边归桥，陆桥共边归陆；两侧有陆地的对角不抢。
      if ((gap && back === CELL_BRIDGE && (onEdge ||
        (cellKind(map, bx, cz) !== CELL_LAND && cellKind(map, cx, bz) !== CELL_LAND))) ||
        (kind === CELL_BRIDGE && onEdge && back === CELL_LAND)) {
        cx = bx;
        cz = bz;
        kind = back;
      }
    }
  }

  const h00 = deckSample(map, cx, cz);
  let h10 = deckSample(map, cx + 1, cz);
  let h01 = deckSample(map, cx, cz + 1);
  let h11 = deckSample(map, cx + 1, cz + 1);
  if (kind === CELL_BRIDGE) {
    const west = cellKind(map, cx - 1, cz), east = cellKind(map, cx + 1, cz);
    const south = cellKind(map, cx, cz - 1), north = cellKind(map, cx, cz + 1);
    const waterX = isGap(west) || isGap(east);
    const waterZ = isGap(south) || isGap(north);
    const eastDeck = isDeck(east), northDeck = isDeck(north);

    // 有水的轴是横断面；仍平手时看桥邻居数，再看哪一轴的高度差更大。
    let alongX = waterZ;
    if (waterX === waterZ) {
      const linksX = Number(west === CELL_BRIDGE) + Number(east === CELL_BRIDGE);
      const linksZ = Number(south === CELL_BRIDGE) + Number(north === CELL_BRIDGE);
      if (linksX !== linksZ) {
        alongX = linksX > linksZ;
      } else {
        const dx = Math.max(eastDeck ? Math.abs(h10 - h00) : 0,
          isDeck(west) ? Math.abs(deckSample(map, cx - 1, cz) - h00) : 0);
        const dz = Math.max(northDeck ? Math.abs(h01 - h00) : 0,
          isDeck(south) ? Math.abs(deckSample(map, cx, cz - 1) - h00) : 0);
        alongX = dx >= dz;
      }
    }

    // 横断面抄同一站的桥/陆高度，跨向纵坡保留。对角是水时优先抄同列。
    const clipX = !alongX && waterX, clipZ = alongX && waterZ;
    if (clipX && northDeck) h11 = h01;
    else if (clipZ && eastDeck) h11 = h10;
    else if (isGap(cellKind(map, cx + 1, cz + 1))) {
      h11 = clipX || clipZ ? h00 : northDeck ? h01 : eastDeck ? h10 : h00;
    } else if (isGap(north) && eastDeck) h11 = h10;
    if (clipX || isGap(east)) h10 = h00;
    if (clipZ || isGap(north)) h01 = h00;
  }

  // 共享边归到西/南格时，fx-cx 略大于 1，夹回 1，避免算进水格。
  const u = Math.min(1, Math.max(0, fx - cx));
  const v = Math.min(1, Math.max(0, fz - cz));
  return meshHeight(h00, h10, h01, h11, u, v);
}

function meshHeight(h00, h10, h01, h11, u, v) {
  const N = TERRAIN_SUBDIV;
  const gx = u * N, gz = v * N;
  const si = Math.min(N - 1, Math.max(0, Math.floor(gx)));
  const sj = Math.min(N - 1, Math.max(0, Math.floor(gz)));
  const fu = gx - si, fv = gz - sj;
  const u0 = si / N, v0 = sj / N, u1 = (si + 1) / N, v1 = (sj + 1) / N;
  // 同一子格的四个角共享双线性采样，随后按实际三角面插值。
  const a0 = h00 + (h10 - h00) * u0, a1 = h00 + (h10 - h00) * u1;
  const b0 = h01 + (h11 - h01) * u0, b1 = h01 + (h11 - h01) * u1;
  const p10 = a1 + (b1 - a1) * v0, p01 = a0 + (b0 - a0) * v1;
  let h;
  if (fu + fv <= 1) {
    const p00 = a0 + (b0 - a0) * v0;
    h = p00 * (1 - fu - fv) + p10 * fu + p01 * fv;
  } else {
    const p11 = a1 + (b1 - a1) * v1;
    h = p10 * (1 - fv) + p01 * (1 - fu) + p11 * (fu + fv - 1);
  }
  return Number.isFinite(h) ? h : 0;
}

function measuredGroundAt(map, fx, fz) {
  if (fx < -1e-6 || fx > MAP_W + 1e-6 || fz < -1e-6 || fz > MAP_H + 1e-6) return 0;
  // HGT values are resampled at cell centres. The 15 m mesh includes those centres as vertices.
  const x = Math.min(MAP_W - 1, Math.max(0, fx - 0.5));
  const z = Math.min(MAP_H - 1, Math.max(0, fz - 0.5));
  const cx = Math.min(MAP_W - 2, Math.floor(x));
  const cz = Math.min(MAP_H - 2, Math.floor(z));
  const i = cz * MAP_W + cx;
  const h = map.height;
  return meshHeight(h[i], h[i + 1], h[i + MAP_W], h[i + MAP_W + 1], x - cx, z - cz);
}

const riverShores = new WeakMap();
const riverEmbankments = new WeakMap();

export function riverShoreFor(map) {
  if (!map?.realMap) return null;
  let shore = riverShores.get(map);
  if (shore === undefined) {
    shore = createRiverShore(map, (x, z) => measuredGroundAt(map, (x - WORLD_MIN_X) / CELL, (z - WORLD_MIN_Z) / CELL), TERRAIN_SUBDIV);
    if (shore) {
      const groundAt = (x, z) => realGroundAt(map, (x - WORLD_MIN_X) / CELL, (z - WORLD_MIN_Z) / CELL, shore);
      riverEmbankments.set(map, createEmbankments(map, shore, groundAt));
    }
    else riverEmbankments.set(map, null);
    riverShores.set(map, shore);
  }
  return shore;
}

export function riverEmbankmentsFor(map) {
  if (!map?.realMap) return null;
  if (!riverEmbankments.has(map)) riverShoreFor(map);
  return riverEmbankments.get(map) ?? null;
}

const stairways = new WeakMap();

export function hillsideStairsFor(map) {
  if (!map?.realMap) return null;
  let stairs = stairways.get(map);
  if (!stairs) {
    stairs = createHillsideStairs(map, (x, z) => terrainHeightAt(map, x, z));
    stairways.set(map, stairs);
  }
  return stairs;
}

function realGroundAt(map, fx, fz, shore = riverShoreFor(map)) {
  if (fx >= 0 && fx <= MAP_W && fz >= 0 && fz <= MAP_H) {
    const cx = Math.min(MAP_W - 1, Math.floor(fx)), cz = Math.min(MAP_H - 1, Math.floor(fz));
    const tile = shore?.heightTiles.get(cz * MAP_W + cx);
    if (tile) {
      const n = tile.length === (BANK_SUBDIV + 1) ** 2 ? BANK_SUBDIV : TERRAIN_SUBDIV;
      const u = (fx - cx) * n, v = (fz - cz) * n;
      const i = Math.min(n - 1, Math.floor(u)), j = Math.min(n - 1, Math.floor(v));
      const s = u - i, t = v - j, width = n + 1, k = j * width + i;
      return s + t <= 1 ? tile[k] * (1 - s - t) + tile[k + 1] * s + tile[k + width] * t
        : tile[k + 1] * (1 - t) + tile[k + width] * (1 - s) + tile[k + width + 1] * (s + t - 1);
    }
  }
  return measuredGroundAt(map, fx, fz);
}

/** 世界坐标处的地形海拔，按渲染网格的 b–c 对角线插值。 */
export function terrainHeightAt(map, x, z) {
  if (!map) return 0;
  const fx = (x - WORLD_MIN_X) / CELL;
  const fz = (z - WORLD_MIN_Z) / CELL;
  if (map.realMap) return realGroundAt(map, fx, fz);
  return rasterSurfaceHeightInCell(map, fx, fz, Math.floor(fx), Math.floor(fz));
}

/** Imported raster deck height, separate from the terrain under the span. */
export function bridgeDeckHeightAt(map, x, z) {
  const fx = (x - WORLD_MIN_X) / CELL, fz = (z - WORLD_MIN_Z) / CELL;
  const cx = Math.floor(fx), cz = Math.floor(fz);
  if (cellKind(map, cx, cz) === CELL_BRIDGE) return rasterSurfaceHeightInCell(map, fx, fz, cx, cz);
  return undefined;
}

/** True where the story crossing supplies a driving surface over the land/water raster. */
export function isStoryBridgeSurface(map, x, z) {
  return !!map && storyBridgeHeightAt(map, x, z, terrainHeightAt) !== undefined;
}

/** 供角色和载具使用的地表高度。nearY 保持当前路层，roadId 用于车道生成。 */
export function surfaceHeightAt(map, x, z, nearY, roadId) {
  if (!map) return 0;
  if (map.realMap) {
    for (const stair of storyStairs) {
      if (x < stair.x0 || x >= stair.x1 || z < stair.z0 || z >= stair.z1) continue;
      const step = Math.floor((x - stair.x0) * stair.count / (stair.x1 - stair.x0));
      return storyTreadHeight(stair, step, map, terrainHeightAt);
    }
  }
  const bridgeDeck = storyBridgeHeightAt(map, x, z, terrainHeightAt);
  if (bridgeDeck !== undefined) return bridgeDeck + ASPHALT_LIFT;
  const fx = (x - WORLD_MIN_X) / CELL;
  const fz = (z - WORLD_MIN_Z) / CELL;
  const cx = Math.floor(fx), cz = Math.floor(fz);
  if (cx < 0 || cz < 0 || cx >= MAP_W || cz >= MAP_H) return terrainHeightAt(map, x, z);
  const bank = riverEmbankmentsFor(map);
  const specificDeck = roadId === undefined ? undefined : bank?.heightAt(x, z, cx, cz, roadId);
  if (specificDeck !== undefined) return specificDeck + ASPHALT_LIFT;
  const deck = bank?.heightAt(x, z, cx, cz, undefined, nearY);
  if (deck !== undefined && nearY === undefined && roadId === undefined) return deck + ASPHALT_LIFT;
  const kind = cellKind(map, cx, cz);
  if (kind === CELL_BRIDGE && !bank?.hasVehicleDeck(cx, cz)) return rasterSurfaceHeightInCell(map, fx, fz, cx, cz) + ASPHALT_LIFT;
  const base = map.realMap ? realGroundAt(map, fx, fz) : rasterSurfaceHeightInCell(map, fx, fz, cx, cz);
  if (deck !== undefined) {
    const water = riverShoreFor(map)?.waterAt(x, z, cx, cz);
    if (water === true || (water === undefined && kind !== CELL_LAND)
      || (nearY !== undefined && Math.abs(deck + ASPHALT_LIFT - nearY) <= Math.abs(base + ASPHALT_LIFT - nearY))) return deck + ASPHALT_LIFT;
  }
  const tread = hillsideStairsFor(map)?.heightAt(x, z, cx, cz);
  if (tread !== undefined && tread >= base) return tread;
  // 30 m 栅格边缘：任一 3×3 邻格是道路就按沥青抬升，避免车轮四角跨在
  // 沥青/人行道两侧时被 8 cm 高差掀起。
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const nx = cx + dx, ny = cz + dy;
      if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
      if (map.road[ny * MAP_W + nx] === 1) return base + ASPHALT_LIFT;
    }
  }
  return base;
}

/** 该格与其四邻的最大高度差（米）。 */
export function slopeAt(map, cx, cy) {
  const h = groundHeight(map, cx, cy);
  return Math.max(
    Math.abs(groundHeight(map, cx + 1, cy) - h),
    Math.abs(groundHeight(map, cx - 1, cy) - h),
    Math.abs(groundHeight(map, cx, cy + 1) - h),
    Math.abs(groundHeight(map, cx, cy - 1) - h),
  );
}
