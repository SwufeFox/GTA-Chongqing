import { clamp, lerp } from '../core.js';
import {
  CELL, CELL_LAND, MAP_W, MAP_H, WORLD_MIN_X, WORLD_MIN_Z, WORLD_MAX_X, WORLD_MAX_Z,
} from '../mapdata.js';

export const BANK_SUBDIV = 6;
export const BANK_STEP = CELL / BANK_SUBDIV;
export const BANK_VERTEX_STRIDE = MAP_W * BANK_SUBDIV + 1;
export const WATER_SURFACE_LIFT = 0.12;
export const RIVER_DISTANCE_SPAN = 72;

const DISTANCE_SUBDIV = 2;
const DISTANCE_STEP = CELL / DISTANCE_SUBDIV;
const BORDER_TOLERANCE = 0.12; // The snapshot rounds vector coordinates to decimeters.
const MIN_RIVER_AREA = 500_000;

function area(ring) {
  let doubled = 0;
  for (let i = 1; i < ring.length; i++) {
    const [ax, az] = ring[i - 1], [bx, bz] = ring[i];
    doubled += ax * bz - bx * az;
  }
  return Math.abs(doubled) * 0.5;
}

function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

function makeSegment(x, z, dx, dz) {
  return { x, z, dx, dz, inverseLength2: 1 / (dx * dx + dz * dz) };
}

function atMapBorder(a, b) {
  return [WORLD_MIN_X, WORLD_MAX_X].some((x) => Math.abs(a[0] - x) < BORDER_TOLERANCE && Math.abs(b[0] - x) < BORDER_TOLERANCE)
    || [WORLD_MIN_Z, WORLD_MAX_Z].some((z) => Math.abs(a[1] - z) < BORDER_TOLERANCE && Math.abs(b[1] - z) < BORDER_TOLERANCE);
}

function cellColumn(x) { return Math.floor((x - WORLD_MIN_X) / CELL); }
function cellRow(z) { return Math.floor((z - WORLD_MIN_Z) / CELL); }

/** Refine the banks of the datum-level rivers. Baseline SRTM and road grade arrays stay immutable. */
export function createRiverShore(map, baseHeightAt, subdivisions) {
  const coastRings = [];
  const rows = Array.from({ length: MAP_H }, () => []);
  for (const feature of map.water || []) {
    if (feature.kind !== 'river' || feature.centerline) continue;
    for (const { outer, holes, levelMeters } of feature.polygons) {
      if (levelMeters !== 0 || area(outer) < MIN_RIVER_AREA) continue;
      const rings = [outer, ...holes];
      coastRings.push(...rings);
      const polygonRows = new Map();
      let minX = Infinity, maxX = -Infinity;
      for (const ring of rings) {
        for (let i = 1; i < ring.length; i++) {
          const a = ring[i - 1], b = ring[i];
          minX = Math.min(minX, a[0]); maxX = Math.max(maxX, a[0]);
          if (a[1] === b[1]) continue;
          const start = Math.max(0, cellRow(Math.min(a[1], b[1])));
          const end = Math.min(MAP_H - 1, cellRow(Math.max(a[1], b[1])));
          for (let j = start; j <= end; j++) {
            let edges = polygonRows.get(j);
            if (!edges) polygonRows.set(j, edges = []);
            edges.push(a, b);
          }
        }
      }
      for (const [j, edges] of polygonRows) rows[j].push({ minX, maxX, edges });
    }
  }
  if (!coastRings.length) return null;

  function containsWater(x, z) {
    const groups = rows[clamp(cellRow(z), 0, MAP_H - 1)];
    for (const { minX, maxX, edges } of groups) {
      if (x < minX || x > maxX) continue;
      let inside = false;
      for (let i = 0; i < edges.length; i += 2) {
        const a = edges[i], b = edges[i + 1];
        if ((a[1] > z) !== (b[1] > z) && x < a[0] + (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1])) inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  }

  const buckets = new Map();
  function indexSegment(s) {
    const margin = RIVER_DISTANCE_SPAN + BANK_STEP;
    const cx0 = Math.max(0, cellColumn(Math.min(s.x, s.x + s.dx) - margin));
    const cx1 = Math.min(MAP_W - 1, cellColumn(Math.max(s.x, s.x + s.dx) + margin));
    const cz0 = Math.max(0, cellRow(Math.min(s.z, s.z + s.dz) - margin));
    const cz1 = Math.min(MAP_H - 1, cellRow(Math.max(s.z, s.z + s.dz) + margin));
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = cz * MAP_W + cx;
        let segments = buckets.get(key);
        if (!segments) buckets.set(key, segments = []);
        segments.push(s);
      }
    }
  }

  for (const ring of coastRings) {
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1], b = ring[i];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const length = Math.hypot(dx, dz);
      if (length < 0.01 || atMapBorder(a, b)) continue;
      const count = Math.ceil(length / 20);
      const sx = dx / count, sz = dz / count;
      const nx = -dz / length * 0.6, nz = dx / length * 0.6;
      for (let j = 0; j < count; j++) {
        const x = a[0] + sx * j, z = a[1] + sz * j;
        const mx = x + sx * 0.5, mz = z + sz * 0.5;
        // Relation fragments and overlapping river ways can share interior edges.
        if (containsWater(mx + nx, mz + nz) === containsWater(mx - nx, mz - nz)) continue;
        indexSegment(makeSegment(x, z, sx, sz));
      }
    }
  }

  function distanceInBucket(segments, x, z) {
    let best = RIVER_DISTANCE_SPAN ** 2;
    for (const { x: ax, z: az, dx, dz, inverseLength2 } of segments) {
      const ox = x - ax, oz = z - az;
      const t = clamp((ox * dx + oz * dz) * inverseLength2, 0, 1);
      best = Math.min(best, (ox - dx * t) ** 2 + (oz - dz * t) ** 2);
    }
    return Math.sqrt(best);
  }

  function distance(x, z) {
    const cx = clamp(cellColumn(x), 0, MAP_W - 1), cz = clamp(cellRow(z), 0, MAP_H - 1);
    const segments = buckets.get(cz * MAP_W + cx);
    return segments ? distanceInBucket(segments, x, z) : RIVER_DISTANCE_SPAN;
  }

  function profileAt(x, z) {
    const original = baseHeightAt(x, z);
    const d = distance(x, z);
    if (d >= 45) return original;
    if (containsWater(x, z)) {
      // The river polygons define the ground below mapped bridges and viaducts.
      const bed = WATER_SURFACE_LIFT - Math.min(1.04, d * 0.24);
      const submerged = lerp(bed, Math.min(original, bed), smoothstep(0, 8, d));
      return lerp(submerged, original, smoothstep(35, 45, d));
    }
    if (d >= 32) return original;
    const cx = clamp(cellColumn(x), 0, MAP_W - 1), cz = clamp(cellRow(z), 0, MAP_H - 1);
    const i = cz * MAP_W + cx;
    const beach = Math.min(d, BANK_STEP);
    const toe = WATER_SURFACE_LIFT + d * 0.13;
    const crest = WATER_SURFACE_LIFT + beach * 0.24 + (d - beach) * clamp(0.36 + original * 0.053, 0.36, 2.15);
    let preserve = smoothstep(10, 32, d);
    if (map.road[i] && map.cells[i] === CELL_LAND && original > 0.5) {
      preserve = Math.max(preserve, smoothstep(8, 18, d));
    }
    return lerp(clamp(original, toe, crest), original, preserve);
  }

  const heightTiles = new Map(), fineCells = new Set(), affected = [];
  const vertices = new Map();
  const coarse = BANK_SUBDIV / subdivisions;
  for (const key of buckets.keys()) {
    const cx = key % MAP_W, cz = Math.floor(key / MAP_W);
    const d = distance(WORLD_MIN_X + (cx + 0.5) * CELL, WORLD_MIN_Z + (cz + 0.5) * CELL);
    if (d >= 45 + CELL * Math.SQRT1_2) continue;
    affected.push(key);
    if (d < 4 + CELL * Math.SQRT1_2) fineCells.add(key);
  }

  function vertexHeight(gx, gz) {
    const key = gz * BANK_VERTEX_STRIDE + gx;
    let height = vertices.get(key);
    if (height === undefined) {
      height = Math.fround(profileAt(WORLD_MIN_X + gx * BANK_STEP, WORLD_MIN_Z + gz * BANK_STEP));
      vertices.set(key, height);
    }
    return height;
  }

  function joinedHeight(gx, gz, alongX) {
    const at = alongX ? gx : gz;
    const lo = at - at % coarse;
    if (at === lo) return vertexHeight(gx, gz);
    const hi = lo + coarse;
    const a = alongX ? vertexHeight(lo, gz) : vertexHeight(gx, lo);
    const b = alongX ? vertexHeight(hi, gz) : vertexHeight(gx, hi);
    return lerp(a, b, (at - lo) / coarse);
  }

  for (const key of affected) {
    const cx = key % MAP_W, cz = Math.floor(key / MAP_W);
    const gx = cx * BANK_SUBDIV, gz = cz * BANK_SUBDIV;
    const fine = fineCells.has(key), n = fine ? BANK_SUBDIV : subdivisions;
    const side = n + 1, stride = fine ? 1 : coarse;
    const west = cx > 0 && fineCells.has(key - 1), east = cx + 1 < MAP_W && fineCells.has(key + 1);
    const north = cz > 0 && fineCells.has(key - MAP_W), south = cz + 1 < MAP_H && fineCells.has(key + MAP_W);
    const heights = new Float32Array(side * side);
    for (let j = 0; j < side; j++) {
      for (let i = 0; i < side; i++) {
        const x = gx + i * stride, z = gz + j * stride;
        const acrossX = fine && ((j === 0 && !north) || (j === n && !south));
        const acrossZ = fine && ((i === 0 && !west) || (i === n && !east));
        heights[j * side + i] = acrossX || acrossZ ? joinedHeight(x, z, acrossX) : vertexHeight(x, z);
      }
    }
    heightTiles.set(key, heights);
  }

  function applyRoadCuts(cuts, groundAt) {
    const cutCells = new Set();
    for (const vertex of cuts.keys()) {
      const gx = vertex % BANK_VERTEX_STRIDE, gz = Math.floor(vertex / BANK_VERTEX_STRIDE);
      const x0 = Math.max(0, Math.floor((gx - 1) / BANK_SUBDIV));
      const x1 = Math.min(MAP_W - 1, Math.floor(gx / BANK_SUBDIV));
      const z0 = Math.max(0, Math.floor((gz - 1) / BANK_SUBDIV));
      const z1 = Math.min(MAP_H - 1, Math.floor(gz / BANK_SUBDIV));
      for (let cz = z0; cz <= z1; cz++) {
        for (let cx = x0; cx <= x1; cx++) cutCells.add(cz * MAP_W + cx);
      }
    }

    // Read the original profile until all replacement tiles are ready. Every
    // tile sharing an edited vertex uses the same lowered height at its edge.
    const tiles = new Map(), size = BANK_SUBDIV + 1;
    for (const cell of cutCells) {
      const gx = (cell % MAP_W) * BANK_SUBDIV, gz = Math.floor(cell / MAP_W) * BANK_SUBDIV;
      const heights = new Float32Array(size * size);
      for (let j = 0; j < size; j++) {
        const row = (gz + j) * BANK_VERTEX_STRIDE + gx;
        const z = WORLD_MIN_Z + (gz + j) * BANK_STEP;
        for (let i = 0; i < size; i++) {
          heights[j * size + i] = cuts.get(row + i) ?? groundAt(WORLD_MIN_X + (gx + i) * BANK_STEP, z);
        }
      }
      tiles.set(cell, heights);
    }
    for (const [cell, heights] of tiles) {
      heightTiles.set(cell, heights);
      fineCells.add(cell);
    }
  }

  return {
    heightTiles,
    fineCells,
    applyRoadCuts,
    containsWater,
    distance,
    waterAt(x, z, cx, cz) {
      if (cx < 0 || cx >= MAP_W || cz < 0 || cz >= MAP_H || !buckets.has(cz * MAP_W + cx)) return undefined;
      if (containsWater(x, z)) return true;
      if (map.cells[cz * MAP_W + cx] === CELL_LAND) return false;
      // Inland ponds in the same band still use their own raster and datum.
      const xMid = WORLD_MIN_X + (cx + 0.5) * CELL, zMid = WORLD_MIN_Z + (cz + 0.5) * CELL;
      return containsWater(xMid, zMid) ? false : undefined;
    },
    distanceRaster() {
      const width = MAP_W * DISTANCE_SUBDIV, height = MAP_H * DISTANCE_SUBDIV;
      const data = new Uint8Array(width * height).fill(255);
      for (const [key, segments] of buckets) {
        const x0 = (key % MAP_W) * DISTANCE_SUBDIV, z0 = Math.floor(key / MAP_W) * DISTANCE_SUBDIV;
        for (let j = z0; j < z0 + DISTANCE_SUBDIV; j++) {
          const z = WORLD_MIN_Z + (j + 0.5) * DISTANCE_STEP;
          for (let i = x0; i < x0 + DISTANCE_SUBDIV; i++) {
            const x = WORLD_MIN_X + (i + 0.5) * DISTANCE_STEP;
            data[j * width + i] = Math.round(distanceInBucket(segments, x, z) * (255 / RIVER_DISTANCE_SPAN));
          }
        }
      }
      return { width, height, data };
    },
  };
}
