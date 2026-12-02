import { clamp, lerp } from '../core.js';
import { CELL, CELL_LAND, MAP_W, MAP_H, WORLD_MIN_X, WORLD_MIN_Z } from '../mapdata.js';
import { authoredSites } from './storysites.js';

const RISER = 0.17;

/** The imported way supplies the alignment. Derive tread heights from the local hill profile. */
export function createHillsideStairs(map, groundAt) {
  const flights = new Map(), buckets = new Map();
  for (const road of map.roads) {
    if (road.highway !== 'steps' || road.bridge || road.tunnel || road.layer) continue;
    const pieces = new Array(road.centerline.length - 1);
    for (let i = 1; i < road.centerline.length; i++) {
      const a = road.centerline[i - 1], b = road.centerline[i];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 2) continue;
      const x = (a[0] + b[0]) * 0.5, z = (a[1] + b[1]) * 0.5;
      if (authoredSites.some(({ reserve }) => Math.min(a[0], b[0]) <= reserve.x1 && Math.max(a[0], b[0]) >= reserve.x0
        && Math.min(a[1], b[1]) <= reserve.z1 && Math.max(a[1], b[1]) >= reserve.z0)) continue;
      const cx = Math.floor((x - WORLD_MIN_X) / CELL), cz = Math.floor((z - WORLD_MIN_Z) / CELL);
      if (cx < 0 || cx >= MAP_W || cz < 0 || cz >= MAP_H) continue;
      const key = cz * MAP_W + cx;
      if (map.cells[key] !== CELL_LAND || map.road[key]) continue;
      const yA = groundAt(...a), yB = groundAt(...b);
      const grade = Math.abs(yA - yB) / length;
      if (grade < 0.12 || grade > 0.65) continue;
      const halfWidth = clamp(road.widthMeters * 0.5, 0.6, 1.8);
      const ux = (b[0] - a[0]) / length, uz = (b[1] - a[1]) / length;
      const sections = Math.ceil(length / 2);
      const heights = [yA];
      let coversTerrain = true;
      for (let j = 1; j <= sections; j++) {
        const t = j / sections;
        const px = lerp(a[0], b[0], t), pz = lerp(a[1], b[1], t);
        const height = j === sections ? yB : groundAt(px, pz);
        const edge = Math.max(groundAt(px - uz * halfWidth, pz + ux * halfWidth), groundAt(px + uz * halfWidth, pz - ux * halfWidth));
        coversTerrain &&= Math.abs(height - heights[j - 1]) <= length / sections * 0.72 && edge - height < 0.85;
        heights.push(height);
      }
      if (!coversTerrain) continue;
      const run = length / sections, steps = [];
      for (let j = 1; j <= sections; j++) {
        const y0 = heights[j - 1] + 0.10, y1 = heights[j] + 0.10;
        const count = Math.max(1, Math.ceil(Math.abs(y1 - y0) / RISER));
        for (let k = 0; k < count; k++) {
          const from = (j - 1 + k / count) * run, end = (j - 1 + (k + 1) / count) * run;
          const top = lerp(y0, y1, (k + 0.5) / count);
          steps.push({ from, end, top });
        }
      }
      const flight = { a, ux, uz, length, halfWidth, steps };
      pieces[i - 1] = flight;
      const x0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - halfWidth - WORLD_MIN_X) / CELL));
      const x1 = Math.min(MAP_W - 1, Math.floor((Math.max(a[0], b[0]) + halfWidth - WORLD_MIN_X) / CELL));
      const z0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - halfWidth - WORLD_MIN_Z) / CELL));
      const z1 = Math.min(MAP_H - 1, Math.floor((Math.max(a[1], b[1]) + halfWidth - WORLD_MIN_Z) / CELL));
      for (let cz = z0; cz <= z1; cz++) {
        for (let cx = x0; cx <= x1; cx++) {
          const cell = cz * MAP_W + cx;
          let list = buckets.get(cell);
          if (!list) buckets.set(cell, list = []);
          list.push(flight);
        }
      }
    }
    if (pieces.some(Boolean)) flights.set(road.id, pieces);
  }

  return {
    flights,
    heightAt(x, z, cx, cz) {
      const list = buckets.get(cz * MAP_W + cx);
      if (!list) return undefined;
      let top;
      for (const { a, ux, uz, length, halfWidth, steps } of list) {
        const dx = x - a[0], dz = z - a[1];
        const along = dx * ux + dz * uz;
        if (along < 0 || along > length || Math.abs(dz * ux - dx * uz) > halfWidth) continue;
        let low = 0, high = steps.length - 1;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (along < steps[mid].end) high = mid;
          else low = mid + 1;
        }
        top = Math.max(top ?? -Infinity, steps[low].top);
      }
      return top;
    },
  };
}
