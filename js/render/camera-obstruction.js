import { terrainHeightAt } from '../state.js';

const WALL_CLEARANCE = 0.38;
const TERRAIN_CLEARANCE = 0.55;

export function cameraClearFraction(from, to, colliders) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  const distance = Math.hypot(dx, dz);
  let limit = 1;
  const candidates = colliders?.query(from.x + dx * 0.5, from.z + dz * 0.5, distance * 0.5 + WALL_CLEARANCE);
  if (candidates) {
    for (const box of candidates) {
      const x0 = box.x - box.hw - WALL_CLEARANCE - from.x;
      const x1 = box.x + box.hw + WALL_CLEARANCE - from.x;
      const z0 = box.z - box.hd - WALL_CLEARANCE - from.z;
      const z1 = box.z + box.hd + WALL_CLEARANCE - from.z;
      const y0 = (box.baseY ?? -Infinity) - WALL_CLEARANCE - from.y;
      const y1 = (box.h ?? Infinity) + WALL_CLEARANCE - from.y;
      let enter = -Infinity, exit = limit;
      if (dx === 0) {
        if (x0 > 0 || x1 < 0) continue;
      } else {
        enter = (dx > 0 ? x0 : x1) / dx;
        exit = Math.min(exit, (dx > 0 ? x1 : x0) / dx);
      }
      if (dz === 0) {
        if (z0 > 0 || z1 < 0) continue;
      } else {
        enter = Math.max(enter, (dz > 0 ? z0 : z1) / dz);
        exit = Math.min(exit, (dz > 0 ? z1 : z0) / dz);
      }
      if (dy === 0) {
        if (y0 > 0 || y1 < 0) continue;
      } else {
        enter = Math.max(enter, (dy > 0 ? y0 : y1) / dy);
        exit = Math.min(exit, (dy > 0 ? y1 : y0) / dy);
      }
      if (enter > exit || exit < 0) continue;
      if (enter >= 0) {
        limit = enter;
      } else if ((x0 + WALL_CLEARANCE > 0 && dx > 0) || (x1 - WALL_CLEARANCE < 0 && dx < 0) ||
          (z0 + WALL_CLEARANCE > 0 && dz > 0) || (z1 - WALL_CLEARANCE < 0 && dz < 0) ||
          (y0 + WALL_CLEARANCE > 0 && dy > 0) || (y1 - WALL_CLEARANCE < 0 && dy < 0)) {
        // Already in the clearance margin, with the wall directly ahead.
        return 0;
      }
    }
  }

  const samples = Math.ceil(Math.max(distance, Math.abs(dy)) * limit / 0.55);
  let open = 0;
  for (let i = 1; i <= samples; i++) {
    const t = limit * (i / samples);
    const ground = terrainHeightAt(from.x + dx * t, from.z + dz * t);
    if (from.y + dy * t < ground + TERRAIN_CLEARANCE) {
      let blocked = t;
      for (let refine = 0; refine < 4; refine++) {
        const middle = (open + blocked) * 0.5;
        const y = terrainHeightAt(from.x + dx * middle, from.z + dz * middle);
        if (from.y + dy * middle < y + TERRAIN_CLEARANCE) blocked = middle;
        else open = middle;
      }
      return open;
    }
    open = t;
  }
  return limit;
}
