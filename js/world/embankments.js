import { clamp, lerp } from '../core.js';
import { isStoryBridgeRoad } from './storybridge.js';
import { CELL, MAP_W, MAP_H, MAX_CLIMB, WORLD_MIN_X, WORLD_MIN_Z } from '../mapdata.js';
import { BANK_STEP, BANK_SUBDIV, BANK_VERTEX_STRIDE, WATER_SURFACE_LIFT } from './shoreline.js';

const DECK_STEP = 6;
const MAX_GRADE = MAX_CLIMB / CELL;
const FREEBOARD = 3.6;
const CUT_MARGIN = BANK_STEP * Math.SQRT2;
const CUT_SHOULDER = BANK_STEP;
const ROAD_TYPES = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road)(?:_link)?$/;

function direction(a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz);
  return length > 0.01 ? { ux: dx / length, uz: dz / length, length } : null;
}

function stationNormals(points) {
  const normals = [];
  for (let i = 0; i < points.length; i++) {
    const previous = i > 0 ? direction(points[i - 1], points[i]) : null;
    const next = i + 1 < points.length ? direction(points[i], points[i + 1]) : null;
    const a = previous || next, b = next || previous;
    if (!a || !b) { normals.push([0, 0]); continue; }
    const scale = 1 / Math.max(0.62, 1 + a.ux * b.ux + a.uz * b.uz);
    normals.push([-(a.uz + b.uz) * scale, (a.ux + b.ux) * scale]);
  }
  return normals;
}

function makeTriangle(x, z, bx, bz, cx, cz, y, bY, cY) {
  const ux = bx - x, uz = bz - z, vx = cx - x, vz = cz - z;
  const area = ux * vz - uz * vx;
  return { x, z, y, ux, uz, vx, vz, dyU: bY - y, dyV: cY - y, inv: Math.abs(area) > 1e-5 ? 1 / area : 0 };
}

function triangleHeight(triangle, x, z) {
  const { x: ax, z: az, y, ux, uz, vx, vz, dyU, dyV, inv } = triangle;
  if (!inv) return undefined;
  const ox = x - ax, oz = z - az;
  const u = (ox * vz - oz * vx) * inv, v = (ux * oz - uz * ox) * inv;
  return u >= -1e-5 && v >= -1e-5 && u + v <= 1.00001 ? y + dyU * u + dyV * v : undefined;
}

function cutRoadSlope(cuts, { a, b, halfWidth, length }, groundAt) {
  const [ax, az] = a.p, [bx, bz] = b.p;
  const ux = (bx - ax) / length, uz = (bz - az) / length;
  const width = halfWidth * Math.max(1, Math.hypot(a.nx, a.nz), Math.hypot(b.nx, b.nz));
  // The pad includes any 5 m terrain triangle touched by the pavement.
  const inside = width + CUT_MARGIN, outside = inside + CUT_SHOULDER;
  const x0 = Math.max(0, Math.ceil((Math.min(ax, bx) - outside - WORLD_MIN_X) / BANK_STEP));
  const x1 = Math.min(MAP_W * BANK_SUBDIV, Math.floor((Math.max(ax, bx) + outside - WORLD_MIN_X) / BANK_STEP));
  const z0 = Math.max(0, Math.ceil((Math.min(az, bz) - outside - WORLD_MIN_Z) / BANK_STEP));
  const z1 = Math.min(MAP_H * BANK_SUBDIV, Math.floor((Math.max(az, bz) + outside - WORLD_MIN_Z) / BANK_STEP));
  for (let gz = z0; gz <= z1; gz++) {
    const z = WORLD_MIN_Z + gz * BANK_STEP, dz = z - az;
    for (let gx = x0; gx <= x1; gx++) {
      const x = WORLD_MIN_X + gx * BANK_STEP, dx = x - ax;
      const along = clamp(dx * ux + dz * uz, 0, length);
      const distance = Math.hypot(dx - along * ux, dz - along * uz);
      if (distance >= outside) continue;
      const key = gz * BANK_VERTEX_STRIDE + gx;
      const base = groundAt(x, z), ceiling = lerp(a.y, b.y, along / length) - 0.24;
      if (base <= ceiling) continue;
      const weight = clamp((outside - distance) / CUT_SHOULDER, 0, 1);
      const floor = lerp(base, ceiling, weight * weight * (3 - 2 * weight));
      if (floor < (cuts.get(key) ?? base) - 0.005) cuts.set(key, floor);
    }
  }
}

/** A positive-layer bank road can sit above the river even when its DEM sample is water. */
export function createEmbankments(map, shore, groundAt) {
  const byRoad = new Map(), buckets = new Map(), vehicleCells = new Set();
  const terrainCuts = new Map();
  const column = (x) => Math.floor((x - WORLD_MIN_X) / CELL);
  const row = (z) => Math.floor((z - WORLD_MIN_Z) / CELL);
  const routes = [], links = [], bankEndpoints = new Map();
  for (const road of map.roads) {
    const ramp = road.layer > 0 && road.highway.endsWith('_link');
    const landRoad = (!road.bridge && road.layer > 0) || road.viaduct || ramp;
    if (road.tunnel || isStoryBridgeRoad(road) || (!road.pier && (!landRoad || road.widthMeters < 6 || !ROAD_TYPES.test(road.highway)))) continue;
    const points = road.centerline;
    const samples = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], segment = direction(a, b);
      if (!segment) continue;
      const pieces = Math.ceil(segment.length / DECK_STEP);
      for (let j = 1; j < pieces; j++) samples.push([lerp(a[0], b[0], j / pieces), lerp(a[1], b[1], j / pieces)]);
      samples.push(b);
    }
    if (samples.length < 2) continue;
    const halfWidth = Math.max(road.pier ? 1.1 : 0, road.widthMeters * 0.5);
    const normals = stationNormals(samples);
    const freeboard = road.pier ? (road.pier === 2 ? 0.68 : 1.2) : FREEBOARD + clamp(road.layer - 1, 0, 2) * 2.3;
    const deckFloor = WATER_SURFACE_LIFT + freeboard;
    const stations = [];
    let needsDeck = false;
    for (let i = 0; i < samples.length; i++) {
      const p = samples[i], [x, z] = p;
      const ground = groundAt(x, z);
      let wet = road.pier ? shore.containsWater(x, z) : false;
      if (!wet && ground < deckFloor + 0.4 && shore.distance(x, z) < 38) {
        const [nx, nz] = normals[i];
        const lx = x + nx * halfWidth, lz = z + nz * halfWidth, rx = x - nx * halfWidth, rz = z - nz * halfWidth;
        wet = shore.waterAt(x, z, column(x), row(z)) === true || shore.waterAt(lx, lz, column(lx), row(lz)) === true
          || shore.waterAt(rx, rz, column(rx), row(rz)) === true;
      }
      needsDeck ||= wet;
      stations.push({ p, ground, y: wet ? Math.max(ground, deckFloor) : ground, wet, nx: normals[i][0], nz: normals[i][1] });
    }
    const first = stations[0], last = stations.at(-1);
    if (!needsDeck && (!ramp || Math.min(shore.distance(...first.p), shore.distance(...last.p)) >= 38)) continue;
    const ends = [first, last];
    const endKeys = ends.map(({ p }, i) => road.nodeIds?.at(i === 0 ? 0 : -1) || `${road.layer}:${p[0]},${p[1]}`);
    const route = { road, stations, halfWidth, endKeys };
    if (needsDeck) addRoute(route);
    else links.push(route);
  }

  function addRoute(route) {
    const { stations, endKeys } = route;
    for (let i = 0; i < endKeys.length; i++) {
      const key = endKeys[i];
      let ends = bankEndpoints.get(key);
      if (!ends) bankEndpoints.set(key, ends = []);
      ends.push(stations.at(i === 0 ? 0 : -1));
    }
    routes.push(route);
  }

  // The short mapped ramps must land on the same surface at a shared junction.
  let attached;
  do {
    attached = false;
    for (let i = links.length - 1; i >= 0; i--) {
      if (!links[i].endKeys.some((key) => bankEndpoints.has(key))) continue;
      addRoute(links[i]);
      links.splice(i, 1);
      attached = true;
    }
  } while (attached);

  function constrainGrade({ stations, distance, road }) {
    const grade = road.pier ? 0.32 : MAX_GRADE;
    const last = stations.length - 1;
    for (let i = 1; i <= last; i++) {
      const drop = grade * (distance[i] - distance[i - 1]);
      stations[i].y = Math.max(stations[i].y, stations[i - 1].y - drop);
    }
    for (let i = last - 1; i >= 0; i--) {
      const drop = grade * (distance[i + 1] - distance[i]);
      stations[i].y = Math.max(stations[i].y, stations[i + 1].y - drop);
    }
  }

  function settleGrades() {
    let joined;
    do {
      for (const route of routes) constrainGrade(route);
      joined = false;
      for (const ends of bankEndpoints.values()) {
        if (ends.length < 2) continue;
        let top = -Infinity;
        for (const station of ends) top = Math.max(top, station.y);
        for (const station of ends) {
          if (station.y === top) continue;
          station.y = top;
          joined = true;
        }
      }
    } while (joined);
  }

  for (const route of routes) {
    const { stations } = route;
    route.distance = new Float64Array(stations.length);
    for (let i = 1; i < stations.length; i++) {
      const [x, z] = stations[i].p, [px, pz] = stations[i - 1].p;
      route.distance[i] = route.distance[i - 1] + Math.hypot(x - px, z - pz);
    }
    // Cover breaks in the finer shoreline grid between road stations as well.
    for (let i = 1; i < stations.length; i++) {
      const a = stations[i - 1], b = stations[i];
      const x = (a.p[0] + b.p[0]) * 0.5, z = (a.p[1] + b.p[1]) * 0.5;
      const excess = groundAt(x, z) - (a.y + b.y) * 0.5;
      if (excess <= 0) continue;
      a.y += excess;
      b.y += excess;
    }
  }
  settleGrades();

  // Mapped opposing one-way viaducts often share a deck. Transfer the higher
  // grade across their width, where both ways run parallel along the same bank.
  for (let pass = 0; pass < 2; pass++) {
    for (const route of routes) {
      const { road, stations } = route;
      if (!road.name || !road.oneway) continue;
      for (const other of routes) {
        if (other === route || other.road.name !== road.name || other.road.layer !== road.layer || !other.road.oneway) continue;
        for (let i = 1; i + 1 < stations.length; i++) {
          const station = stations[i], [x, z] = station.p;
          if (shore.distance(x, z) >= 56) continue;
          let closest = (route.halfWidth + other.halfWidth) ** 2, acrossY = station.y;
          for (let j = 1; j < other.stations.length; j++) {
            const a = other.stations[j - 1], b = other.stations[j];
            const dx = b.p[0] - a.p[0], dz = b.p[1] - a.p[1], length2 = dx * dx + dz * dz;
            const ox = x - a.p[0], oz = z - a.p[1];
            if (Math.abs(ox) > 18 || Math.abs(oz) > 18 || Math.abs(station.nx * dx + station.nz * dz) > Math.sqrt(length2) * 0.32) continue;
            const t = clamp((ox * dx + oz * dz) / length2, 0, 1);
            const d2 = (ox - t * dx) ** 2 + (oz - t * dz) ** 2;
            if (d2 >= closest) continue;
            closest = d2;
            acrossY = lerp(a.y, b.y, t);
          }
          station.y = Math.max(station.y, acrossY);
        }
      }
    }
    settleGrades();
  }

  for (const { road, stations, halfWidth, distance } of routes) {
    const last = stations.length - 1;
    const pieces = [];
    const pedestrian = !!road.pier && !ROAD_TYPES.test(road.highway);
    for (let i = 1; i <= last; i++) {
      const a = stations[i - 1], b = stations[i];
      const [ax, az] = a.p, [bx, bz] = b.p;
      const clearance = Math.max(a.y - a.ground, b.y - b.ground);
      const raised = road.viaduct || road.pier || a.wet || b.wet || clearance > 0.08;
      const piece = { a, b, halfWidth, along: distance[i - 1], raised, length: distance[i] - distance[i - 1] };
      pieces.push(piece);
      if (!raised) continue;
      if (!pedestrian) cutRoadSlope(terrainCuts, piece, groundAt);
      const alx = ax + a.nx * halfWidth, alz = az + a.nz * halfWidth, arx = ax - a.nx * halfWidth, arz = az - a.nz * halfWidth;
      const blx = bx + b.nx * halfWidth, blz = bz + b.nz * halfWidth, brx = bx - b.nx * halfWidth, brz = bz - b.nz * halfWidth;
      const triangles = [
        makeTriangle(alx, alz, blx, blz, bx, bz, a.y, b.y, b.y),
        makeTriangle(alx, alz, bx, bz, ax, az, a.y, b.y, a.y),
        makeTriangle(ax, az, bx, bz, brx, brz, a.y, b.y, b.y),
        makeTriangle(ax, az, brx, brz, arx, arz, a.y, b.y, a.y),
      ];
      for (const triangle of triangles) {
        triangle.roadId = road.id;
        triangle.pedestrian = pedestrian;
      }
      const x0 = Math.max(0, column(Math.min(alx, arx, blx, brx))), x1 = Math.min(MAP_W - 1, column(Math.max(alx, arx, blx, brx)));
      const z0 = Math.max(0, row(Math.min(alz, arz, blz, brz))), z1 = Math.min(MAP_H - 1, row(Math.max(alz, arz, blz, brz)));
      for (let cz = z0; cz <= z1; cz++) {
        for (let cx = x0; cx <= x1; cx++) {
          const key = cz * MAP_W + cx;
          let entries = buckets.get(key);
          if (!entries) buckets.set(key, entries = []);
          entries.push(...triangles);
          if (!pedestrian) vehicleCells.add(key);
        }
      }
    }
    byRoad.set(road.id, pieces);
  }

  function heightAt(x, z, cx, cz, roadId, nearY, vehicle = false) {
    const triangles = buckets.get(cz * MAP_W + cx);
    if (!triangles) return undefined;
    let height, distance = Infinity;
    for (const triangle of triangles) {
      if ((roadId && triangle.roadId !== roadId) || (vehicle && triangle.pedestrian)) continue;
      const y = triangleHeight(triangle, x, z);
      if (y === undefined) continue;
      const delta = nearY === undefined ? -y : Math.abs(y - nearY);
      if (delta < distance) {
        height = y;
        distance = delta;
      }
    }
    return height;
  }
  shore.applyRoadCuts(terrainCuts, groundAt);

  for (const route of routes) {
    const pieces = byRoad.get(route.road.id);
    for (const piece of pieces) {
      if (!piece.raised) continue;
      const { a, b, halfWidth } = piece;
      const [ax, az] = a.p, [bx, bz] = b.p;
      const y = (a.y + b.y) * 0.5;
      piece.rails = [];
      for (const side of [-1, 1]) {
        const x0 = ax + side * a.nx * halfWidth, z0 = az + side * a.nz * halfWidth;
        const x1 = bx + side * b.nx * halfWidth, z1 = bz + side * b.nz * halfWidth;
        const length = Math.hypot(x1 - x0, z1 - z0);
        if (length < 0.1) continue;
        const nx = (z0 - z1) / length * side, nz = (x1 - x0) / length * side;
        const x = (x0 + x1) * 0.5 + nx * 0.55, z = (z0 + z1) * 0.5 + nz * 0.55;
        const beside = heightAt(x, z, column(x), row(z), undefined, y);
        if (y - groundAt(x, z) < (route.road.pier ? 0.5 : 1.2)
          || (beside !== undefined && Math.abs(beside - y) < 0.8)) continue;
        piece.rails.push({ x0, z0, x1, z1, nx, nz, length });
      }
    }
  }

  return {
    byRoad,
    heightAt,
    hasVehicleDeck(cx, cz) { return vehicleCells.has(cz * MAP_W + cx); },
  };
}
