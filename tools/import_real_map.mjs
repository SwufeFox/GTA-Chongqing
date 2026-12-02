import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { LAND_COVER, landCoverForKind } from '../js/world/land-cover.js';
import { importTransit } from './import_transit.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const INPUT_DIR = join(ROOT, 'data/geodata');
const SOURCE_DIR = join(INPUT_DIR, 'source');
const OUTPUT = join(ROOT, 'assets/maps/chongqing-central.js');
const CELL = 30;
const ZONE = 48;
const MAX_CLIMB = 4.5;
const MAX_RASTER_BRIDGE_STEP = 11.99;
const HGT_SIDE = 3601;
const HGT_COUNT = HGT_SIDE * HGT_SIDE;
const HGT_VOID = -32768;
const OSM_USER_DATA = readFileSync(join(SOURCE_DIR, 'chongqing-overpass.json'));
const DEM_BYTES = readFileSync(join(SOURCE_DIR, 'srtm/N29E106.hgt'));
const osm = JSON.parse(OSM_USER_DATA.toString('utf8'));
const anchorsInput = JSON.parse(readFileSync(join(INPUT_DIR, 'story-anchors.json'), 'utf8'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

if (anchorsInput.crs !== 'EPSG:32648') throw new Error(`Unsupported CRS: ${anchorsInput.crs}`);
if (DEM_BYTES.length !== HGT_COUNT * 2) {
  throw new Error(`N29E106.hgt has ${DEM_BYTES.length} bytes; expected ${HGT_COUNT * 2}`);
}
if (!Array.isArray(osm.elements) || !osm.elements.length) throw new Error('OSM snapshot has no elements');

const A = 6378137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const EP2 = E2 / (1 - E2);
const K0 = 0.9996;
const LON0 = ((ZONE - 1) * 6 - 180 + 3) * Math.PI / 180;
const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

function project(lat, lon) {
  const phi = lat * DEG;
  const lambda = lon * DEG;
  const sinPhi = Math.sin(phi), cosPhi = Math.cos(phi), tanPhi = Math.tan(phi);
  const n = A / Math.sqrt(1 - E2 * sinPhi * sinPhi);
  const t = tanPhi * tanPhi;
  const c = EP2 * cosPhi * cosPhi;
  const aa = cosPhi * (lambda - LON0);
  const e4 = E2 * E2, e6 = e4 * E2;
  const m = A * ((1 - E2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * phi
    - (3 * E2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * phi)
    + (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * phi)
    - (35 * e6 / 3072) * Math.sin(6 * phi));
  const easting = 500000 + K0 * n * (aa + (1 - t + c) * aa ** 3 / 6
    + (5 - 18 * t + t * t + 72 * c - 58 * EP2) * aa ** 5 / 120);
  const northing = K0 * (m + n * tanPhi * (aa * aa / 2
    + (5 - t + 9 * c + 4 * c * c) * aa ** 4 / 24
    + (61 - 58 * t + t * t + 600 * c - 330 * EP2) * aa ** 6 / 720));
  return { easting, northing };
}

function unproject(easting, northing) {
  const x = easting - 500000;
  const m = northing / K0;
  const e4 = E2 * E2, e6 = e4 * E2;
  const mu = m / (A * (1 - E2 / 4 - 3 * e4 / 64 - 5 * e6 / 256));
  const e1 = (1 - Math.sqrt(1 - E2)) / (1 + Math.sqrt(1 - E2));
  const j1 = 3 * e1 / 2 - 27 * e1 ** 3 / 32;
  const j2 = 21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32;
  const j3 = 151 * e1 ** 3 / 96;
  const j4 = 1097 * e1 ** 4 / 512;
  const fp = mu + j1 * Math.sin(2 * mu) + j2 * Math.sin(4 * mu)
    + j3 * Math.sin(6 * mu) + j4 * Math.sin(8 * mu);
  const sinFp = Math.sin(fp), cosFp = Math.cos(fp), tanFp = Math.tan(fp);
  const c1 = EP2 * cosFp * cosFp;
  const t1 = tanFp * tanFp;
  const n1 = A / Math.sqrt(1 - E2 * sinFp * sinFp);
  const r1 = A * (1 - E2) / (1 - E2 * sinFp * sinFp) ** 1.5;
  const d = x / (n1 * K0);
  const lat = fp - n1 * tanFp / r1 * (d * d / 2
    - (5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * EP2) * d ** 4 / 24
    + (61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * EP2 - 3 * c1 * c1) * d ** 6 / 720);
  const lon = LON0 + (d - (1 + 2 * t1 + c1) * d ** 3 / 6
    + (5 - 2 * c1 + 28 * t1 - 3 * c1 * c1 + 8 * EP2 + 24 * t1 * t1) * d ** 5 / 120) / cosFp;
  return { lat: lat * RAD, lon: lon * RAD };
}

const origin = { ...anchorsInput.origin, ...project(anchorsInput.origin.lat, anchorsInput.origin.lon) };
const coverageXY = anchorsInput.coverageAnchors.map((p) => project(p.lat, p.lon));
const padding = anchorsInput.coveragePaddingMeters;
const minE = Math.floor((Math.min(...coverageXY.map((p) => p.easting)) - padding) / CELL) * CELL;
const maxE = Math.ceil((Math.max(...coverageXY.map((p) => p.easting)) + padding) / CELL) * CELL;
const minN = Math.floor((Math.min(...coverageXY.map((p) => p.northing)) - padding) / CELL) * CELL;
const maxN = Math.ceil((Math.max(...coverageXY.map((p) => p.northing)) + padding) / CELL) * CELL;
const width = Math.round((maxE - minE) / CELL);
const height = Math.round((maxN - minN) / CELL);
const count = width * height;
if (width < 500 || height < 500 || count > 1_000_000) {
  throw new Error(`Unexpected grid size ${width}x${height}`);
}
const worldMinX = minE - origin.easting;
const worldMaxX = maxE - origin.easting;
const worldMinZ = origin.northing - maxN;
const worldMaxZ = origin.northing - minN;

function xyFromLatLon(lat, lon) {
  const p = project(lat, lon);
  return { x: p.easting - origin.easting, z: origin.northing - p.northing };
}

function near(a, b, epsilon = 1e-7) {
  return Math.abs(a[0] - b[0]) <= epsilon && Math.abs(a[1] - b[1]) <= epsilon;
}

function worldGeometry(geometry) {
  if (!Array.isArray(geometry)) return [];
  const out = [];
  for (const p of geometry) {
    if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lon)) continue;
    const q = xyFromLatLon(p.lat, p.lon);
    out.push([q.x, q.z]);
  }
  return out;
}

function worldGeometryWithIds(geometry, nodes) {
  if (!Array.isArray(geometry)) return [];
  const out = [];
  for (let i = 0; i < geometry.length; i++) {
    const p = geometry[i];
    if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lon)) continue;
    const q = xyFromLatLon(p.lat, p.lon);
    out.push({ x: q.x, z: q.z, nodeId: Number(nodes?.[i]) || 0 });
  }
  return out;
}

function closeRing(points) {
  if (points.length < 3) return null;
  const ring = points.map((p) => [p[0], p[1]]);
  if (!near(ring[0], ring[ring.length - 1], 1e-5)) ring.push([...ring[0]]);
  if (ring.length < 4) return null;
  return ring;
}

function stitchRings(members) {
  const groups = new Map();
  for (const member of members || []) {
    if (member.type !== 'way' || !Array.isArray(member.geometry) || member.geometry.length < 2) continue;
    const role = member.role === 'inner' ? 'inner' : 'outer';
    const line = worldGeometry(member.geometry);
    if (line.length < 2) continue;
    let list = groups.get(role);
    if (!list) groups.set(role, list = []);
    list.push(line);
  }
  const result = { outer: [], inner: [] };
  for (const role of ['outer', 'inner']) {
    const remaining = (groups.get(role) || []).map((line) => line.slice());
    while (remaining.length) {
      let ring = remaining.pop();
      let joined = true;
      while (joined && !near(ring[0], ring[ring.length - 1], 1e-5)) {
        joined = false;
        for (let i = 0; i < remaining.length; i++) {
          const candidate = remaining[i];
          if (near(ring[ring.length - 1], candidate[0], 1e-5)) {
            ring.push(...candidate.slice(1));
          } else if (near(ring[ring.length - 1], candidate[candidate.length - 1], 1e-5)) {
            candidate.reverse();
            ring.push(...candidate.slice(1));
          } else if (near(candidate[candidate.length - 1], ring[0], 1e-5)) {
            ring.unshift(...candidate.slice(0, -1));
          } else if (near(candidate[0], ring[0], 1e-5)) {
            candidate.reverse();
            ring.unshift(...candidate.slice(0, -1));
          } else continue;
          remaining.splice(i, 1);
          joined = true;
          break;
        }
      }
      const closed = closeRing(ring);
      if (closed) result[role].push(closed);
    }
  }
  return result;
}

function polygonParts(element) {
  let rings;
  if (element.type === 'way') {
    const line = worldGeometry(element.geometry);
    if (!line.length || !near(line[0], line[line.length - 1], 1e-5)) return [];
    rings = { outer: [closeRing(line)].filter(Boolean), inner: [] };
  } else if (element.type === 'relation') {
    rings = stitchRings(element.members);
  } else return [];
  const polygons = rings.outer.map((outer) => ({ outer, holes: [] }));
  for (const hole of rings.inner) {
    const owner = polygons.find((p) => pointInRing(hole[0][0], hole[0][1], p.outer));
    if (owner) owner.holes.push(hole);
  }
  return polygons;
}

function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > z) !== (b[1] > z)
      && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

function clipRing(ring) {
  let points = ring.slice(0, -1).map((p) => [p[0], p[1]]);
  const edges = [
    { inside: (p) => p[0] >= worldMinX, hit: (a, b) => [worldMinX, a[1] + (b[1] - a[1]) * (worldMinX - a[0]) / (b[0] - a[0])] },
    { inside: (p) => p[0] <= worldMaxX, hit: (a, b) => [worldMaxX, a[1] + (b[1] - a[1]) * (worldMaxX - a[0]) / (b[0] - a[0])] },
    { inside: (p) => p[1] >= worldMinZ, hit: (a, b) => [a[0] + (b[0] - a[0]) * (worldMinZ - a[1]) / (b[1] - a[1]), worldMinZ] },
    { inside: (p) => p[1] <= worldMaxZ, hit: (a, b) => [a[0] + (b[0] - a[0]) * (worldMaxZ - a[1]) / (b[1] - a[1]), worldMaxZ] },
  ];
  for (const edge of edges) {
    if (!points.length) break;
    const input = points;
    points = [];
    let prev = input[input.length - 1];
    let prevInside = edge.inside(prev);
    for (const cur of input) {
      const curInside = edge.inside(cur);
      if (curInside !== prevInside) points.push(edge.hit(prev, cur));
      if (curInside) points.push(cur);
      prev = cur;
      prevInside = curInside;
    }
  }
  if (points.length < 3) return null;
  return closeRing(points);
}

function clipPolyline(line) {
  const parts = [];
  let current = null;
  const clip = (a, b) => {
    let t0 = 0, t1 = 1;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const tests = [
      [-dx, a[0] - worldMinX], [dx, worldMaxX - a[0]],
      [-dz, a[1] - worldMinZ], [dz, worldMaxZ - a[1]],
    ];
    for (const [p, q] of tests) {
      if (Math.abs(p) < 1e-12) { if (q < 0) return null; continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
      else { if (r < t0) return null; if (r < t1) t1 = r; }
    }
    return [[a[0] + t0 * dx, a[1] + t0 * dz], [a[0] + t1 * dx, a[1] + t1 * dz]];
  };
  for (let i = 1; i < line.length; i++) {
    const seg = clip(line[i - 1], line[i]);
    if (!seg) { current = null; continue; }
    const [a, b] = seg;
    if (!current || !near(current[current.length - 1], a, 1e-5)) {
      current = [a, b];
      parts.push(current);
    } else if (!near(current[current.length - 1], b, 1e-5)) current.push(b);
  }
  return parts.filter((p) => p.length >= 2);
}

function lineBuffer(line, widthMeters) {
  if (line.length < 2 || !(widthMeters > 0)) return null;
  const half = widthMeters / 2;
  const left = [], right = [];
  for (let i = 0; i < line.length; i++) {
    const prev = line[Math.max(0, i - 1)], next = line[Math.min(line.length - 1, i + 1)];
    const dx = next[0] - prev[0], dz = next[1] - prev[1];
    const len = Math.hypot(dx, dz) || 1;
    const nx = -dz / len * half, nz = dx / len * half;
    left.push([line[i][0] + nx, line[i][1] + nz]);
    right.push([line[i][0] - nx, line[i][1] - nz]);
  }
  return closeRing(left.concat(right.reverse()));
}

function perpendicularDistance(p, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len2 = dx * dx + dz * dz;
  if (len2 < 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / len2));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dz * t));
}

/** Douglas-Peucker indices, stable and deterministic. */
function dpIndices(points, tolerance) {
  if (points.length <= 2) return points.map((_, i) => i);
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [lo, hi] = stack.pop();
    let maxD = -1, at = -1;
    for (let i = lo + 1; i < hi; i++) {
      const d = perpendicularDistance(points[i], points[lo], points[hi]);
      if (d > maxD) { maxD = d; at = i; }
    }
    if (maxD > tolerance && at > lo + 1) {
      keep[at] = 1;
      stack.push([lo, at], [at, hi]);
    }
  }
  const out = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(i);
  return out;
}

function simplifyLine(line, tolerance, ids = null) {
  const idx = dpIndices(line, tolerance);
  return {
    line: idx.map((i) => [line[i][0], line[i][1]]),
    ids: ids ? idx.map((i) => ids[i] || 0) : null,
  };
}

/** Simplify a closed ring without breaking closure. */
function simplifyRing(ring, tolerance) {
  if (!Array.isArray(ring) || ring.length < 4) return ring;
  const open = ring.slice(0, -1);
  const idx = dpIndices(open, tolerance);
  const result = idx.map((i) => [open[i][0], open[i][1]]);
  if (result.length < 3) return null;
  result.push([...result[0]]);
  return result;
}

function parseMeters(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return NaN;
  const s = String(value).trim().replace(',', '.');
  const match = /^([+-]?\d+(?:\.\d+)?)\s*(m|meter|meters|ft|feet|')?$/i.exec(s);
  if (!match) return NaN;
  const n = Number(match[1]);
  return /^(ft|feet|')$/i.test(match[2] || '') ? n * 0.3048 : n;
}

function parseBoolean(value) {
  return value === 'yes' || value === 'true' || value === '1' || value === 'designated';
}

const ROAD_DEFAULT_WIDTH = {
  motorway: 25, motorway_link: 12, trunk: 19, trunk_link: 11,
  primary: 14, primary_link: 10, secondary: 11, secondary_link: 9,
  tertiary: 9, tertiary_link: 8, unclassified: 7, residential: 6.5,
  living_street: 5, service: 4.5, track: 3.5, road: 7,
  footway: 1.8, pedestrian: 3, cycleway: 2, path: 1.5, steps: 1.5,
};
const MOTOR_ROADS = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street', 'service', 'track', 'road',
]);
const stableId = (e) => `${e.type}/${e.id}`;
const featureName = (tags) => tags.name || tags['name:zh'] || tags['name:en'] || '';

function featureLines(element) {
  const raw = worldGeometryWithIds(element.geometry, element.nodes);
  const paths = clipPolyline(raw.map((p) => [p.x, p.z]));
  const sourceId = stableId(element);
  const tolerance = MOTOR_ROADS.has(element.tags.highway) ? 1.5 : 0.8;
  return paths.map((rawLine, part) => {
    const ids = rawLine.map(([x, z]) => {
      let best = null, bestD = 0.08;
      for (const p of raw) {
        const d = Math.hypot(p.x - x, p.z - z);
        if (d < bestD) { bestD = d; best = p; }
      }
      return best ? best.nodeId : 0;
    });
    const simplified = simplifyLine(rawLine, tolerance, ids);
    const viaduct = element.tags.bridge === 'viaduct';
    const pier = element.tags.man_made === 'pier' ? (parseBoolean(element.tags.floating) ? 2 : 1) : 0;
    return {
      id: paths.length === 1 ? sourceId : `${sourceId}#${part}`,
      sourceId,
      highway: element.tags.highway,
      name: featureName(element.tags),
      widthMeters: Math.min(80, Math.max(1, parseMeters(element.tags.width)
        || (viaduct && element.tags.oneway === 'yes' && Number(element.tags.lanes) > 0 ? Number(element.tags.lanes) * 3.5 + 1 : 0)
        || ROAD_DEFAULT_WIDTH[element.tags.highway] || 6)),
      lanes: Math.max(1, Math.min(12, Math.floor(Number(element.tags.lanes)
        || Number(element.tags['lanes:forward']) + Number(element.tags['lanes:backward'])
        || (element.tags.highway === 'motorway' || element.tags.highway === 'trunk' ? 4 : 2)))),
      oneway: element.tags.oneway == null ? null : parseBoolean(element.tags.oneway),
      bridge: parseBoolean(element.tags.bridge) || viaduct,
      viaduct,
      pier,
      tunnel: parseBoolean(element.tags.tunnel),
      layer: Number.isFinite(Number(element.tags.layer)) ? Number(element.tags.layer) : 0,
      centerline: simplified.line,
      nodeIds: simplified.ids,
    };
  });
}

const sourceElements = osm.elements.slice().sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id);
const roads = [];
const railways = [];
const buildings = [];
const water = [];
const riverLabels = [];
const landcover = [];
const districtFeatures = new Map();
const pois = [];

const districtNames = [
  ['guanyinqiao', '观音桥街道', 'Guanyinqiao', '8'],
  ['lianglu', '两路街道', 'Lianglu', '8'],
  ['jiulongpo', '九龙坡区', 'Jiulongpo', '6'],
  ['nanan', '南岸区', 'Nan’an', '6'],
  ['nanping', '南坪街道', 'Nanping', '8'],
  ['nanshan', '南山街道', 'Nanshan', '8'],
  ['shapingba', '沙坪坝区', 'Shapingba', '6'],
  ['shuangfengqiao', '双凤桥街道', 'Shuangfengqiao', '8'],
  ['yuzhong', '渝中区', 'Yuzhong', '6'],
];
function districtFor(tags) {
  const name = featureName(tags);
  if (tags.boundary !== 'administrative') return null;
  const level = String(tags.admin_level || '');
  return districtNames.find(([, cn, , expected]) => level === expected && (name === cn || name.startsWith(cn))) || null;
}

function cleanRing(ring, tolerance) {
  if (!ring) return null;
  const simplified = simplifyRing(ring, tolerance);
  return simplified && simplified.length >= 4 ? simplified : null;
}

function ringArea(ring) {
  let area = 0;
  for (let i = 1; i < ring.length; i++) {
    area += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1];
  }
  return Math.abs(area) / 2;
}

function buildingRing(ring) {
  if (!ring) return null;
  const points = [];
  for (const [x, z] of ring) {
    const point = [Math.round(x * 10) / 10, Math.round(z * 10) / 10];
    if (!points.length || !near(points.at(-1), point, 0.001)) points.push(point);
  }
  const closed = closeRing(points);
  return closed && ringArea(closed) > 0.01 ? closed : null;
}


for (const element of sourceElements) {
  const tags = element.tags || {};
  if (tags.highway && element.type === 'way') roads.push(...featureLines(element));

  /* 铁路 / 单轨 / 地铁：重庆最标志性的城市结构（李子坝穿楼单轨、渝中半岛地下地铁）。
     源数据里有 1 751 条带几何的轨道线，此前完全没导入。 */
  if (tags.railway && element.type === 'way') {
    const kind = tags.railway;
    const lineKind = /^(rail|monorail|subway|light_rail|narrow_gauge|funicular|tram|construction|proposed)$/.test(kind);
    if (lineKind) {
      const layer = Math.round(Number(tags.layer) || 0);
      const isTunnel = tags.tunnel === 'yes' || layer < 0;
      const isBridge = tags.bridge === 'yes' || tags.bridge === 'viaduct' || layer > 0;
      for (const line of featureLines(element)) {
        railways.push({
          id: line.id,
          kind,
          name: line.name || '',
          layer,
          bridge: isBridge,
          tunnel: isTunnel,
          gauge: Number(tags.gauge) || null,
          electrified: tags.electrified || null,
          maxspeed: tags.maxspeed || null,
          operator: tags.operator || '',
          centerline: line.centerline,
        });
      }
    }
  }

  if (tags.building && tags.building !== 'no') {
    const polygons = polygonParts(element).map((p) => {
      const outer = buildingRing(clipRing(p.outer));
      return outer ? { outer, holes: p.holes.map((h) => buildingRing(clipRing(h))).filter(Boolean) } : null;
    }).filter((p) => p && ringArea(p.outer) >= 12);
    if (polygons.length) {
      const levels = Number(tags['building:levels']);
      let levelsOut = Number.isFinite(levels) && levels > 0 ? Math.min(120, levels) : null;
      let heightMeters = parseMeters(tags.height);
      const taggedRoofHeight = parseMeters(tags['roof:height']);
      const roofLevels = Number(tags['roof:levels']);
      const roofHeight = taggedRoofHeight > 0 ? taggedRoofHeight : roofLevels > 0 ? roofLevels * 2.4 : null;
      if (!(heightMeters > 0) && levelsOut) heightMeters = levelsOut * 3 + (roofHeight && roofHeight < 12 ? roofHeight : 0);
      if (!(heightMeters > 0)) {
        let h = (Number(element.id) ^ 0x9e3779b9) >>> 0;
        h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
        h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
        h = (h ^ (h >>> 16)) >>> 0;
        heightMeters = 6 + (h / 0xffffffff) * 18;
      }
      if (!levelsOut) levelsOut = Math.max(1, Math.round(heightMeters / 3));
      const raisedLevels = Math.max(0, Number(tags['building:min_level']) || 0);
      const minHeight = parseMeters(tags.min_height) || raisedLevels * 3;
      const use = tags.office ? 'office' : tags.shop ? 'retail' : tags.tourism === 'hotel' ? 'hotel' : '';
      buildings.push({
        id: stableId(element),
        kind: tags.building,
        name: featureName(tags),
        levels: levelsOut,
        heightMeters: Math.round(heightMeters * 100) / 100,
        minHeightMeters: minHeight > 0 && minHeight < heightMeters ? Math.round(minHeight * 100) / 100 : 0,
        use,
        roofShape: tags['roof:shape'] || null,
        roofHeight: roofHeight > 0 && roofHeight <= Math.min(12, heightMeters * 0.6) ? Math.round(roofHeight * 100) / 100 : null,
        wallMaterial: tags['building:material'] || null,
        roofMaterial: tags['roof:material'] || null,
        outline: polygons[0].outer,
        holes: polygons[0].holes,
        polygons,
      });
    }
  }

  const polygonalWater = tags.natural === 'water' || tags.waterway === 'riverbank'
    || tags.water === 'river' || tags.water === 'lake' || tags.landuse === 'reservoir';
  if (polygonalWater || (tags.waterway && ['river', 'canal', 'stream', 'ditch'].includes(tags.waterway))) {
    const polygons = polygonalWater ? polygonParts(element).map((p) => {
      const outer = cleanRing(clipRing(p.outer), 1.2);
      return outer ? { outer, holes: p.holes.map((h) => cleanRing(clipRing(h), 1.2)).filter(Boolean) } : null;
    }).filter((p) => p && ringArea(p.outer) >= 20) : [];
    const name = featureName(tags);
    if (polygons.length) {
      const kind = tags.water || (tags.waterway === 'riverbank' ? 'river' : tags.waterway)
        || (tags.landuse === 'reservoir' ? 'reservoir' : 'water');
      water.push({ id: stableId(element), kind, name, polygons, outline: polygons[0].outer });
    } else if (!polygonalWater && element.type === 'way' && (!tags.tunnel || tags.tunnel === 'no')) {
      const lineParts = clipPolyline(worldGeometry(element.geometry));
      if (/^(长江|嘉陵江|Yangtze|Jialing)( River)?$/i.test(name)) {
        // Keep names on the mapped centreline without drawing a second riverbank.
        for (const line of lineParts) {
          const [x, z] = line[line.length >> 1];
          riverLabels.push({ name, x, z });
        }
      } else {
        const defaultWidth = tags.waterway === 'river' ? 24 : tags.waterway === 'canal' ? 10 : 5;
        const taggedWidth = parseMeters(tags.width);
        const waterWidth = Math.min(60, taggedWidth > 0 ? taggedWidth : defaultWidth);
        for (const [part, centerline] of lineParts.entries()) {
          const outline = cleanRing(clipRing(lineBuffer(centerline, waterWidth)), 0.8);
          if (outline) water.push({
            id: lineParts.length === 1 ? stableId(element) : `${stableId(element)}#${part}`,
            kind: tags.waterway, name, widthMeters: waterWidth, centerline, outline,
            polygons: [{ outer: outline, holes: [] }],
          });
        }
      }
    }
  }

  if (tags.landuse || tags.leisure || tags.natural || tags.aeroway === 'aerodrome') {
    const kind = tags.leisure ? `leisure:${tags.leisure}` : tags.landuse ? `landuse:${tags.landuse}`
      : tags.natural ? `natural:${tags.natural}` : 'aeroway:aerodrome';
    const cover = landCoverForKind(kind);
    const name = featureName(tags);
    if (cover !== LAND_COVER.unknown || (name && (tags.landuse || tags.leisure))) {
      const polygons = polygonParts(element).map((p) => {
        const outer = cleanRing(clipRing(p.outer), 1.5);
        return outer ? { outer, holes: p.holes.map((h) => cleanRing(clipRing(h), 1.5)).filter(Boolean) } : null;
      }).filter((p) => p && ringArea(p.outer) >= 60);
      if (polygons.length) landcover.push({
        id: stableId(element), kind, name, cover, polygons, outline: polygons[0].outer,
      });
    }
  }

  const district = districtFor(tags);
  if (district && element.type === 'relation') {
    const polygons = polygonParts(element).map((p) => ({
      outer: cleanRing(clipRing(p.outer), 1.5), holes: p.holes.map((h) => cleanRing(clipRing(h), 1.5)).filter(Boolean),
    })).filter((p) => p.outer);
    if (polygons.length) districtFeatures.set(district[0], {
      id: district[0], name: district[1], en: district[2], level: Number(district[3]), sourceId: stableId(element), polygons,
    });
  }

  const poiKinds = ['amenity', 'historic', 'tourism', 'public_transport', 'shop', 'railway', 'aeroway'];
  const poiKind = poiKinds.find((key) => tags[key]);
  if (poiKind && element.type !== 'relation' || (poiKind && element.type === 'relation' && element.members?.length)) {
    let x, z;
    if (element.type === 'node') ({ x, z } = xyFromLatLon(element.lat, element.lon));
    else {
      const points = worldGeometry(element.geometry || element.members?.flatMap((m) => m.geometry || []));
      if (points.length) {
        x = points.reduce((sum, p) => sum + p[0], 0) / points.length;
        z = points.reduce((sum, p) => sum + p[1], 0) / points.length;
      }
    }
    const name = featureName(tags);
    const importantKind = tags.public_transport === 'station' || tags.railway === 'station'
      || tags.aeroway === 'terminal' || tags.amenity === 'ferry_terminal' || tags.highway === 'bus_stop';
    if ((name || importantKind) && Number.isFinite(x) && Number.isFinite(z)
      && x >= worldMinX && x <= worldMaxX && z >= worldMinZ && z <= worldMaxZ) {
      pois.push({ id: stableId(element), kind: `${poiKind}:${tags[poiKind]}`, name, x, z });
    }
  }
}

for (const [id, name] of districtNames) {
  if (!districtFeatures.has(id)) throw new Error(`Missing OSM administrative boundary for ${name}`);
}
roads.sort((a, b) => a.id.localeCompare(b.id));
buildings.sort((a, b) => a.id.localeCompare(b.id));
water.sort((a, b) => a.id.localeCompare(b.id));
riverLabels.sort((a, b) => a.name.localeCompare(b.name) || a.x - b.x || a.z - b.z);
landcover.sort((a, b) => a.id.localeCompare(b.id));
pois.sort((a, b) => a.id.localeCompare(b.id));
const districts = [...districtFeatures.values()].sort((a, b) => a.id.localeCompare(b.id));
const transit = importTransit(sourceElements, {
  toWorld: xyFromLatLon,
  bounds: { minX: worldMinX, maxX: worldMaxX, minZ: worldMinZ, maxZ: worldMaxZ },
});

const cells = new Uint8Array(count).fill(1);
const road = new Uint8Array(count);
const green = new Uint8Array(count);
const cover = new Uint8Array(count);
const waterOwner = new Int16Array(count).fill(-1);
const district = new Int16Array(count).fill(-1);
const districtPriority = new Int8Array(count).fill(-1);
const roadLayer = new Int8Array(count).fill(-128);
const roadBridge = new Uint8Array(count);
const roadTunnel = new Uint8Array(count);
const roadOwner = new Int32Array(count).fill(-1);

function rasterizePolygon(polygon, visit) {
  const ring = polygon.outer;
  if (!ring || ring.length < 4) return;
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const p of ring) { x0 = Math.min(x0, p[0]); z0 = Math.min(z0, p[1]); x1 = Math.max(x1, p[0]); z1 = Math.max(z1, p[1]); }
  const cx0 = Math.max(0, Math.floor((x0 - worldMinX) / CELL));
  const cy0 = Math.max(0, Math.floor((z0 - worldMinZ) / CELL));
  const cx1 = Math.min(width - 1, Math.floor((x1 - worldMinX) / CELL));
  const cy1 = Math.min(height - 1, Math.floor((z1 - worldMinZ) / CELL));
  for (let cy = cy0; cy <= cy1; cy++) {
    const z = worldMinZ + (cy + 0.5) * CELL;
    for (let cx = cx0; cx <= cx1; cx++) {
      const x = worldMinX + (cx + 0.5) * CELL;
      if (!pointInRing(x, z, ring) || polygon.holes.some((hole) => pointInRing(x, z, hole))) continue;
      visit(cy * width + cx);
    }
  }
}

const waterAreas = [];
for (const feature of water) {
  if (feature.centerline) continue;
  for (const polygon of feature.polygons) {
    const area = ringArea(polygon.outer);
    const owner = waterAreas.length;
    waterAreas.push({ polygon, area, mainRiver: feature.kind === 'river' && area > 500_000, samples: [] });
    rasterizePolygon(polygon, (i) => {
      cells[i] = 0;
      if (waterOwner[i] < 0 || waterAreas[waterOwner[i]].area < area) waterOwner[i] = owner;
    });
  }
}

// A small park or field inside a broader land-use polygon keeps its own surface.
const coverAreas = landcover.flatMap((feature) => feature.cover === LAND_COVER.unknown ? []
  : feature.polygons.map((polygon) => ({ polygon, area: ringArea(polygon.outer), kind: feature.cover })));
coverAreas.sort((a, b) => b.area - a.area);
for (const { polygon, kind } of coverAreas) {
  rasterizePolygon(polygon, (i) => { if (cells[i] === 1) cover[i] = kind; });
}
for (let i = 0; i < count; i++) green[i] = Number(cover[i] === LAND_COVER.grass || cover[i] === LAND_COVER.forest);
for (let di = 0; di < districts.length; di++) {
  const level = districts[di].level;
  for (const polygon of districts[di].polygons) rasterizePolygon(polygon, (i) => {
    if (level > districtPriority[i]) { district[i] = di; districtPriority[i] = level; }
  });
}

function rasterLine(line, visit) {
  for (let s = 1; s < line.length; s++) {
    const a = line[s - 1], b = line[s];
    let x0 = Math.floor((a[0] - worldMinX) / CELL);
    let y0 = Math.floor((a[1] - worldMinZ) / CELL);
    const x1 = Math.floor((b[0] - worldMinX) / CELL);
    const y1 = Math.floor((b[1] - worldMinZ) / CELL);
    const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
    const dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      if (x0 >= 0 && y0 >= 0 && x0 < width && y0 < height) visit(y0 * width + x0);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      const moveX = e2 >= dy, moveY = e2 <= dx;
      if (moveX && moveY) {
        err += dy; x0 += sx;
        if (x0 >= 0 && y0 >= 0 && x0 < width && y0 < height) visit(y0 * width + x0);
        err += dx; y0 += sy;
      } else if (moveX) { err += dy; x0 += sx; }
      else if (moveY) { err += dx; y0 += sy; }
    }
  }
}

let driveRoadIndex = 0;
const roadOwnerIds = [];
for (const feature of roads) {
  if (!MOTOR_ROADS.has(feature.highway) || feature.bridge && feature.tunnel) continue;
  const layer = Math.max(-64, Math.min(64, Math.round(feature.layer)));
  roadOwnerIds[driveRoadIndex] = feature.id;
  rasterLine(feature.centerline, (i) => {
    if (cells[i] === 0) {
      if (!feature.bridge) return;
      cells[i] = 2;
    }
    road[i] = 1;
    if (roadLayer[i] === -128) roadLayer[i] = layer;
    else if (roadLayer[i] !== layer) roadLayer[i] = 127;
    if (feature.bridge) roadBridge[i] = 1;
    if (feature.tunnel) roadTunnel[i] = 1;
    if (roadOwner[i] < 0) roadOwner[i] = driveRoadIndex;
  });
  driveRoadIndex++;
}

const shortBridgeCells = new Set();
{
  const bridgeDecks = [];
  for (const feature of roads) {
    if (!feature.bridge || feature.tunnel || !MOTOR_ROADS.has(feature.highway)) continue;
    const deck = [];
    rasterLine(feature.centerline, (i) => { if (cells[i] === 2) deck.push(i); });
    if (deck.length) bridgeDecks.push({ deck, length: deck.length });
  }
  bridgeDecks.sort((a, b) => b.length - a.length);
  const reservedBridge = new Set();
  for (const { deck, length } of bridgeDecks) {
    if (length >= 3) {
      for (const i of deck) reservedBridge.add(i);
      continue;
    }
    if (deck.some((i) => reservedBridge.has(i))) continue;
    for (const i of deck) {
      cells[i] = 1;             // 短涵洞按路基处理，避免 30 m 内出现不可能爬上的桥头台阶
      shortBridgeCells.add(i);
    }
  }
}

function labelRoadComponents() {
  const seen = new Uint8Array(count);
  const label = new Int32Array(count).fill(-1);
  const queue = new Int32Array(count);
  const sizes = [];
  let roadCells = 0;
  for (let i = 0; i < count; i++) {
    if (!road[i]) continue;
    roadCells++;
    if (seen[i]) continue;
    const id = sizes.length;
    let head = 0, tail = 0;
    queue[tail++] = i;
    seen[i] = 1;
    label[i] = id;
    while (head < tail) {
      const cur = queue[head++];
      const x = cur % width, y = (cur / width) | 0;
      const neighbours = [x ? cur - 1 : -1, x + 1 < width ? cur + 1 : -1,
        y ? cur - width : -1, y + 1 < height ? cur + width : -1];
      for (const n of neighbours) if (n >= 0 && road[n] && !seen[n]) {
        seen[n] = 1; label[n] = id; queue[tail++] = n;
      }
    }
    sizes.push(tail);
  }
  const largest = sizes.length ? sizes.indexOf(Math.max(...sizes)) : -1;
  return { label, sizes, largest, cells: roadCells };
}
const roadComponents = labelRoadComponents();

function countRoadComponents() {
  return { components: roadComponents.sizes.length, cells: roadComponents.cells };
}

const hgt = new Int16Array(HGT_COUNT);
for (let i = 0; i < HGT_COUNT; i++) hgt[i] = DEM_BYTES.readInt16BE(i * 2);
let voidCount = 0;
for (let i = 0; i < hgt.length; i++) if (hgt[i] === HGT_VOID) voidCount++;
if (voidCount) {
  const originalVoids = voidCount;
  for (let i = 0; i < hgt.length; i++) {
    if (hgt[i] !== HGT_VOID) continue;
    const y = (i / HGT_SIDE) | 0, x = i - y * HGT_SIDE;
    let best = -1, bestD2 = Infinity;
    for (let r = 1; r < HGT_SIDE; r++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(HGT_SIDE - 1, y + r);
      const x0 = Math.max(0, x - r), x1 = Math.min(HGT_SIDE - 1, x + r);
      for (let xx = x0; xx <= x1; xx++) {
        for (const yy of [y0, y1]) {
          const j = yy * HGT_SIDE + xx;
          if (hgt[j] === HGT_VOID) continue;
          const d2 = (xx - x) ** 2 + (yy - y) ** 2;
          if (d2 < bestD2) { bestD2 = d2; best = j; }
        }
      }
      for (let yy = y0 + 1; yy < y1; yy++) {
        for (const xx of [x0, x1]) {
          const j = yy * HGT_SIDE + xx;
          if (hgt[j] === HGT_VOID) continue;
          const d2 = (xx - x) ** 2 + (yy - y) ** 2;
          if (d2 < bestD2) { bestD2 = d2; best = j; }
        }
      }
      if (best >= 0 && (r + 1) ** 2 > bestD2) break;
    }
    if (best < 0) throw new Error(`Could not fill SRTM void at ${x},${y}`);
    hgt[i] = hgt[best];
  }
  voidCount = originalVoids;
}

const hgtTileCache = new Map([['29/106', hgt]]);
function sampleHgt(lat, lon) {
  const tileLat = Math.floor(lat), tileLon = Math.floor(lon);
  const key = `${tileLat}/${tileLon}`;
  const tile = hgtTileCache.get(key);
  if (!tile) throw new Error(`Missing required SRTM tile N${tileLat}E${tileLon}`);
  const row = Math.max(0, Math.min(HGT_SIDE - 1, (tileLat + 1 - lat) * 3600));
  const col = Math.max(0, Math.min(HGT_SIDE - 1, (lon - tileLon) * 3600));
  const r0 = Math.floor(row), c0 = Math.floor(col);
  const r1 = Math.min(HGT_SIDE - 1, r0 + 1), c1 = Math.min(HGT_SIDE - 1, c0 + 1);
  const ty = row - r0, tx = col - c0;
  const a = tile[r0 * HGT_SIDE + c0] * (1 - tx) + tile[r0 * HGT_SIDE + c1] * tx;
  const b = tile[r1 * HGT_SIDE + c0] * (1 - tx) + tile[r1 * HGT_SIDE + c1] * tx;
  return a * (1 - ty) + b * ty;
}

const rawHeights = new Float32Array(count);
let rawMin = Infinity, rawMax = -Infinity;
for (let cy = 0; cy < height; cy++) {
  const northing = maxN - (cy + 0.5) * CELL;
  for (let cx = 0; cx < width; cx++) {
    const easting = minE + (cx + 0.5) * CELL;
    const ll = unproject(easting, northing);
    const value = sampleHgt(ll.lat, ll.lon);
    if (!Number.isFinite(value)) throw new Error(`Invalid elevation at ${cx},${cy}`);
    const i = cy * width + cx;
    rawHeights[i] = value;
    rawMin = Math.min(rawMin, value);
    rawMax = Math.max(rawMax, value);
  }
}

const riverSamples = [];
for (let i = 0; i < count; i++) {
  if (waterOwner[i] < 0) continue;
  const area = waterAreas[waterOwner[i]];
  if (area.mainRiver) riverSamples.push(rawHeights[i]);
  else area.samples.push(rawHeights[i]);
}
if (riverSamples.length < 100) throw new Error(`Only ${riverSamples.length} main river samples; river datum is not reliable`);
function median(samples) {
  samples.sort((a, b) => a - b);
  return samples[samples.length >> 1];
}
const datumMeters = median(riverSamples);
for (const { mainRiver, polygon, samples } of waterAreas) {
  if (mainRiver) { polygon.levelMeters = 0; continue; }
  // Small mapped ponds may fall between all raster centres. Sample their actual perimeter.
  if (!samples.length) {
    for (const [x, z] of polygon.outer.slice(0, -1)) {
      const { lat, lon } = unproject(x + origin.easting, origin.northing - z);
      samples.push(sampleHgt(lat, lon));
    }
  }
  polygon.levelMeters = Math.round((median(samples) - datumMeters) * 100) / 100;
}

const groundHeights = new Float32Array(count);
for (let i = 0; i < count; i++) {
  // The DEM measures the water surface. Hide ground triangles just below the mapped water.
  groundHeights[i] = waterOwner[i] < 0 || shortBridgeCells.has(i) ? rawHeights[i] - datumMeters
    : waterAreas[waterOwner[i]].polygon.levelMeters - 0.4;
}
const heights = groundHeights.slice();

function assertFiniteHeights(stage) {
  const i = heights.findIndex((value) => !Number.isFinite(value));
  if (i >= 0) throw new Error(`Non-finite ${stage} height at ${i}: height=${heights[i]} ground=${groundHeights[i]} datum=${datumMeters}`);
}
assertFiniteHeights('DEM');

// 短桥 / 涵洞改成路基：高度取最近两岸陆地，不生成 30 m 内的陡坡。
for (const i of shortBridgeCells) {
  const x = i % width, y = (i / width) | 0;
  let sum = 0, n = 0;
  for (let r = 1; r <= 8 && !n; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const j = ny * width + nx;
      if (cells[j] !== 1 || shortBridgeCells.has(j) || !road[j]) continue;
      sum += heights[j]; n++;
    }
  }
  const base = n ? sum / n : (heights[i] || 2);
  heights[i] = base;
  groundHeights[i] = base;
}
assertFiniteHeights('causeway');

const bridgeCells = [];
for (let i = 0; i < count; i++) if (cells[i] === 2) bridgeCells.push(i);
const bridgeAbutment = new Uint8Array(count);
const bridgeApproaches = new Map();
for (const feature of roads) {
  if (!feature.bridge || feature.tunnel || !MOTOR_ROADS.has(feature.highway)) continue;
  let previous = -1;
  rasterLine(feature.centerline, (i) => {
    const adjacent = Math.abs(i - previous) === 1 || Math.abs(i - previous) === width;
    if (previous >= 0 && adjacent && cells[i] !== cells[previous] && cells[i] && cells[previous]) {
      const deck = cells[i] === 2 ? i : previous;
      const approach = cells[i] === 1 ? i : previous;
      bridgeAbutment[deck] = 1;
      let approaches = bridgeApproaches.get(deck);
      if (!approaches) bridgeApproaches.set(deck, approaches = new Map());
      if (!approaches.has(approach)) approaches.set(approach, feature.id);
    }
    previous = i;
  });
}
const bridgeKnown = new Uint8Array(count);
for (const i of bridgeCells) {
  const x = i % width, y = (i / width) | 0;
  const neighbours = [x ? i - 1 : -1, x + 1 < width ? i + 1 : -1,
    y ? i - width : -1, y + 1 < height ? i + width : -1];
  for (const j of neighbours) {
    if (j < 0 || cells[j] !== 1) continue;
    heights[i] = heights[j] + 2;
    bridgeKnown[i] = 1;
    break;
  }
}
for (let pass = 0; pass < 200; pass++) {
  let changed = 0;
  for (const i of bridgeCells) {
    if (bridgeKnown[i]) continue;
    const x = i % width, y = (i / width) | 0;
    let sum = 0, n = 0;
    for (const j of [x ? i - 1 : -1, x + 1 < width ? i + 1 : -1,
      y ? i - width : -1, y + 1 < height ? i + width : -1]) {
      if (j >= 0 && cells[j] === 2 && bridgeKnown[j]) { sum += heights[j]; n++; }
    }
    if (n) { heights[i] = sum / n; bridgeKnown[i] = 1; changed++; }
  }
  if (!changed) break;
}
for (const i of bridgeCells) {
  if (bridgeKnown[i]) continue;
  const x = i % width, y = (i / width) | 0;
  let found = false;
  for (let r = 1; r <= 480 && !found; r++) {
    const x0 = Math.max(0, x - r), x1 = Math.min(width - 1, x + r);
    const y0 = Math.max(0, y - r), y1 = Math.min(height - 1, y + r);
    for (let xx = x0; xx <= x1 && !found; xx++) {
      for (const yy of [y0, y1]) {
        const j = yy * width + xx;
        if (cells[j] === 1) { heights[i] = heights[j] + 2; found = true; break; }
      }
    }
    for (let yy = y0 + 1; yy < y1 && !found; yy++) {
      for (const xx of [x0, x1]) {
        const j = yy * width + xx;
        if (cells[j] === 1) { heights[i] = heights[j] + 2; found = true; break; }
      }
    }
  }
  if (!found) heights[i] = 8;
  bridgeKnown[i] = 1;
}
// 桥面纵坡与桥头落差的松弛：桥面独立于桥下地形，但接桥处不得出现台阶。
for (let pass = 0; pass < 300; pass++) {
  let changed = 0;
  for (const i of bridgeCells) {
    const x = i % width, y = (i / width) | 0;
    for (const j of [x ? i - 1 : -1, x + 1 < width ? i + 1 : -1,
      y ? i - width : -1, y + 1 < height ? i + width : -1]) {
      if (j < 0) continue;
      if (cells[j] === 1) {
        const target = heights[j] + 2.0;
        if (heights[i] < target) { heights[i] = target; changed++; }
        if (heights[i] - heights[j] > 3.5) { heights[i] = heights[j] + 3.5; changed++; }
      } else if (cells[j] === 2) {
        const delta = heights[j] - heights[i];
        const ad = Math.abs(delta);
        if (ad > 3.5) {
          const correction = (ad - 3.5) * 0.5;
          if (delta > 0) { heights[i] += correction; heights[j] -= correction; }
          else { heights[i] -= correction; heights[j] += correction; }
          changed++;
        }
      }
    }
  }
  if (!changed) break;
}
assertFiniteHeights('bridge deck');

let gradePasses = 0;
for (; gradePasses < 2600; gradePasses++) {
  let changed = 0;
  for (let i = 0; i < count; i++) {
    if (!road[i] || cells[i] !== 1 || roadBridge[i] || roadTunnel[i] || roadLayer[i] === 127) continue;
    const x = i % width, y = (i / width) | 0;
    const neighbours = [x + 1 < width ? i + 1 : -1, y + 1 < height ? i + width : -1];
    for (const j of neighbours) {
      if (j < 0 || !road[j] || cells[j] !== 1 || roadBridge[j] || roadTunnel[j] || roadLayer[j] !== roadLayer[i]) continue;
      const delta = heights[j] - heights[i];
      if (!Number.isFinite(delta)) throw new Error(`Non-finite road grade at ${i}/${j}: ${heights[i]}/${heights[j]} pass=${gradePasses}`);
      const ad = Math.abs(delta);
      if (ad <= MAX_CLIMB + 0.001) continue;
      const correction = (ad - MAX_CLIMB) * 0.5;
      if (delta > 0) { heights[i] += correction; heights[j] -= correction; }
      else { heights[i] -= correction; heights[j] += correction; }
      changed++;
    }
  }
  if (!changed) break;
}
assertFiniteHeights('road grade');

// A. 先把桥面自身抹平：只处理桥-桥边，避免被两侧高岸来回拉扯。
for (let pass = 0; pass < 6000; pass++) {
  let changed = 0;
  for (const i of bridgeCells) {
    const x = i % width, y = (i / width) | 0;
    for (const j of [x ? i - 1 : -1, x + 1 < width ? i + 1 : -1,
      y ? i - width : -1, y + 1 < height ? i + width : -1]) {
      if (j < 0 || cells[j] !== 2) continue;
      const delta = heights[j] - heights[i];
      const ad = Math.abs(delta);
      if (ad > 3.4) {
        const correction = (ad - 3.4) * 0.5;
        if (delta > 0) { heights[i] += correction; heights[j] -= correction; }
        else { heights[i] -= correction; heights[j] += correction; }
        changed++;
      }
    }
  }
  if (!changed) break;
}
// Only grade against land cells reached along the mapped bridge way.
function fitBridgeApproaches() {
  for (const [i, approaches] of bridgeApproaches) {
    let low = -Infinity, high = Infinity;
    for (const j of approaches.keys()) {
      low = Math.max(low, heights[j] + 1.5);
      high = Math.min(high, heights[j] + 3.5);
    }
    heights[i] = low <= high ? Math.min(high, Math.max(low, heights[i])) : (low + high) * 0.5;
  }
}
fitBridgeApproaches();
// C. 桥头调整后再抹一次，保证桥面连续。
for (let pass = 0; pass < 2000; pass++) {
  let changed = 0;
  for (const i of bridgeCells) {
    const x = i % width, y = (i / width) | 0;
    for (const j of [x ? i - 1 : -1, x + 1 < width ? i + 1 : -1,
      y ? i - width : -1, y + 1 < height ? i + width : -1]) {
      if (j < 0 || cells[j] !== 2) continue;
      const delta = heights[j] - heights[i];
      const ad = Math.abs(delta);
      if (ad > 3.4) {
        const correction = (ad - 3.4) * 0.5;
        if (delta > 0) { heights[i] += correction; heights[j] -= correction; }
        else { heights[i] -= correction; heights[j] += correction; }
        changed++;
      }
    }
  }
  if (!changed) break;
}
// Pin the mapped joins again before the final deck smoothing pass.
fitBridgeApproaches();
for (let pass = 0; pass < 4000; pass++) {
  let changed = 0;
  for (const i of bridgeCells) {
    const x = i % width, y = (i / width) | 0;
    for (const j of [x ? i - 1 : -1, x + 1 < width ? i + 1 : -1,
      y ? i - width : -1, y + 1 < height ? i + width : -1]) {
      if (j < 0 || cells[j] !== 2) continue;
      const delta = heights[j] - heights[i];
      const ad = Math.abs(delta);
      if (ad <= 3.4) continue;
      const correction = (ad - 3.4) * 0.5;
      if (!bridgeAbutment[i] && !bridgeAbutment[j]) {
        if (delta > 0) { heights[i] += correction; heights[j] -= correction; }
        else { heights[i] -= correction; heights[j] += correction; }
      } else if (!bridgeAbutment[i]) {
        heights[i] += delta > 0 ? correction : -correction;
      } else if (!bridgeAbutment[j]) {
        heights[j] -= delta > 0 ? correction : -correction;
      } else continue;
      changed++;
    }
  }
  if (!changed) break;
}
for (const i of bridgeCells) heights[i] = Math.max(groundHeights[i] + 3.4, heights[i]);
// Two separate decks can occupy one coarse cell. After pinning mapped joins,
// raise low neighbours just enough to preserve the raster's continuity limit.
let raisedDeck;
do {
  raisedDeck = false;
  for (const i of bridgeCells) {
    const x = i % width, y = (i / width) | 0;
    const minimum = heights[i] - MAX_RASTER_BRIDGE_STEP;
    for (const j of [x ? i - 1 : -1, x + 1 < width ? i + 1 : -1,
      y ? i - width : -1, y + 1 < height ? i + width : -1]) {
      if (j < 0 || cells[j] !== 2 || heights[j] >= minimum - 0.001) continue;
      heights[j] = minimum;
      raisedDeck = true;
    }
  }
} while (raisedDeck);
assertFiniteHeights('bridge final');

const bridgeGradeExceptions = [];
let bridgeGradeMax = 0;
let abutmentGradeMax = 0;
for (const i of bridgeCells) {
  const x = i % width, y = (i / width) | 0;
  for (const j of [x ? i - 1 : -1, x + 1 < width ? i + 1 : -1,
    y ? i - width : -1, y + 1 < height ? i + width : -1]) {
    if (j < 0) continue;
    const delta = Math.abs(heights[i] - heights[j]);
    if (cells[j] === 2) {
      if (delta > bridgeGradeMax) bridgeGradeMax = delta;
      if (delta > MAX_CLIMB) bridgeGradeExceptions.push({
        cell: i, neighbour: j, deltaMeters: Math.round(delta * 100) / 100,
        featureId: roadOwnerIds[roadOwner[i]] || null, kind: 'bridge-deck',
      });
    }
  }
}
for (const [i, approaches] of bridgeApproaches) {
  for (const [j, featureId] of approaches) {
    const delta = Math.abs(heights[i] - heights[j]);
    abutmentGradeMax = Math.max(abutmentGradeMax, delta);
    if (delta > MAX_CLIMB) bridgeGradeExceptions.push({
      cell: i, neighbour: j, deltaMeters: Math.round(delta * 100) / 100, featureId, kind: 'abutment',
    });
  }
}

const gradeExceptions = [];
for (let i = 0; i < count; i++) {
  if (!road[i] || cells[i] !== 1 || roadBridge[i] || roadTunnel[i] || roadLayer[i] === 127) continue;
  const x = i % width, y = (i / width) | 0;
  for (const j of [x + 1 < width ? i + 1 : -1, y + 1 < height ? i + width : -1]) {
    if (j < 0 || !road[j] || cells[j] !== 1 || roadBridge[j] || roadTunnel[j] || roadLayer[j] !== roadLayer[i]) continue;
    const delta = Math.abs(heights[j] - heights[i]);
    if (delta <= MAX_CLIMB + 0.01) continue;
    const owner = roadOwnerIds[roadOwner[i]] || null;
    gradeExceptions.push({ cell: i, neighbour: j, deltaMeters: Math.round(delta * 100) / 100, featureId: owner, reason: 'same-level raster grade remains above MAX_CLIMB' });
  }
}

function projectToGrid(x, z) {
  return { cx: Math.floor((x - worldMinX) / CELL), cy: Math.floor((z - worldMinZ) / CELL) };
}

const roadSegments = [];
for (const feature of roads) {
  if (!MOTOR_ROADS.has(feature.highway) || feature.bridge || feature.tunnel) continue;
  for (let i = 1; i < feature.centerline.length; i++) {
    roadSegments.push({ a: feature.centerline[i - 1], b: feature.centerline[i], feature });
  }
}
function nearestRoadPoint(target, requestedDistrict) {
  let best = null, bestD2 = Infinity;
  let nearestRaw = null, nearestRawD2 = Infinity;
  for (const seg of roadSegments) {
    const dx = seg.b[0] - seg.a[0], dz = seg.b[1] - seg.a[1];
    const len2 = dx * dx + dz * dz;
    if (len2 < 1e-8) continue;
    const t = Math.max(0, Math.min(1, ((target.x - seg.a[0]) * dx + (target.z - seg.a[1]) * dz) / len2));
    const x = seg.a[0] + dx * t, z = seg.a[1] + dz * t;
    const d2 = (x - target.x) ** 2 + (z - target.z) ** 2;
    if (d2 < nearestRawD2) { nearestRawD2 = d2; nearestRaw = { x, z, feature: seg.feature }; }
    if (d2 >= bestD2) continue;
    const c = projectToGrid(x, z);
    if (c.cx < 0 || c.cy < 0 || c.cx >= width || c.cy >= height) continue;
    const cellIndex = c.cy * width + c.cx;
    if (cells[cellIndex] !== 1 || !road[cellIndex]) continue;
    if (roadComponents.label[cellIndex] !== roadComponents.largest) continue;
    if (requestedDistrict && districts[district[cellIndex]]?.id !== requestedDistrict) continue;
    bestD2 = d2;
    best = { x, z, feature: seg.feature, dx, dz, t, cellIndex };
  }
  if (!best && requestedDistrict) return nearestRoadPoint(target, null);
  if (!best) {
    const c = nearestRaw ? projectToGrid(nearestRaw.x, nearestRaw.z) : null;
    const i = c && c.cx >= 0 && c.cy >= 0 && c.cx < width && c.cy < height ? c.cy * width + c.cx : -1;
    const detail = nearestRaw ? `${nearestRaw.feature.id} ${Math.sqrt(nearestRawD2).toFixed(1)}m, cell=${i} land=${i >= 0 ? cells[i] : 'out'} road=${i >= 0 ? road[i] : 'out'} district=${i >= 0 && district[i] >= 0 ? districts[district[i]].id : 'none'}` : 'no in-bounds road geometry';
    throw new Error(`No road raster candidate for ${requestedDistrict || 'story anchor'}; nearest ${detail}`);
  }
  if (bestD2 > 1200 * 1200) {
    const c = projectToGrid(nearestRaw.x, nearestRaw.z);
    const i = c.cy >= 0 && c.cy < height && c.cx >= 0 && c.cx < width ? c.cy * width + c.cx : -1;
    const wx = worldMinX + (c.cx + 0.5) * CELL, wz = worldMinZ + (c.cy + 0.5) * CELL;
    const coveringWater = water.filter((feature) => feature.polygons?.some((p) => pointInRing(wx, wz, p.outer)
      && !p.holes.some((hole) => pointInRing(wx, wz, hole)))).map((feature) => feature.id).slice(0, 8);
    throw new Error(`No nearby road for ${requestedDistrict || 'anchor'}: nearest raster road ${best.feature.id} is ${Math.sqrt(bestD2).toFixed(1)}m away; nearest geometry ${nearestRaw.feature.id} is ${Math.sqrt(nearestRawD2).toFixed(1)}m away, land=${i >= 0 ? cells[i] : 'out'}, road=${i >= 0 ? road[i] : 'out'}, water=${coveringWater.join(',') || 'none'}`);
  }

  const len = Math.hypot(best.dx, best.dz) || 1;
  const nx = -best.dz / len, nz = best.dx / len;
  const offset = Math.max(18, best.feature.widthMeters * 0.5 + 8);
  const candidates = [
    { x: best.x + nx * offset, z: best.z + nz * offset },
    { x: best.x - nx * offset, z: best.z - nz * offset },
  ];
  const chosen = candidates.find((p) => {
    const c = projectToGrid(p.x, p.z);
    if (c.cx < 0 || c.cy < 0 || c.cx >= width || c.cy >= height) return false;
    const i = c.cy * width + c.cx;
    return cells[i] === 1 && (!requestedDistrict || (district[i] >= 0 && districts[district[i]]?.id === requestedDistrict));
  }) || { x: best.x, z: best.z };
  const chosenCell = projectToGrid(chosen.x, chosen.z);
  const chosenIndex = chosenCell.cx < 0 || chosenCell.cy < 0 || chosenCell.cx >= width || chosenCell.cy >= height
    ? -1 : chosenCell.cy * width + chosenCell.cx;
  const actualDistrict = chosenIndex >= 0 && district[chosenIndex] >= 0 ? districts[district[chosenIndex]].id : null;
  return {
    ...chosen, roadId: best.feature.id, distanceMeters: Math.sqrt(bestD2), actualDistrict,
    districtMatch: actualDistrict === requestedDistrict,
  };
}

const storyAnchors = [];
const anchorIds = new Set();
for (const input of anchorsInput.anchors.slice().sort((a, b) => a.id.localeCompare(b.id))) {
  if (anchorIds.has(input.id)) throw new Error(`Duplicate story anchor ${input.id}`);
  anchorIds.add(input.id);
  const target = xyFromLatLon(input.lat, input.lon);
  const snapped = nearestRoadPoint(target, input.district);
  if (!snapped) throw new Error(`No nearby land road for story anchor ${input.id} (${input.district})`);
  if (snapped.distanceMeters > 1200) throw new Error(`Story anchor ${input.id} is ${snapped.distanceMeters.toFixed(1)}m from a road`);
  const ll = unproject(snapped.x + origin.easting, origin.northing - snapped.z);
  const grid = projectToGrid(snapped.x, snapped.z);
  storyAnchors.push({
    id: input.id, name: input.name, kind: input.kind, district: input.district, note: input.note,
    lat: ll.lat, lon: ll.lon, x: snapped.x, z: snapped.z, cx: grid.cx, cy: grid.cy,
    roadId: snapped.roadId, targetLat: input.lat, targetLon: input.lon,
    assignedDistrict: snapped.actualDistrict, districtMatch: snapped.districtMatch,
  });
}

const bridgeDecks = bridgeCells.map((i) => [i, heights[i]]);
for (const i of bridgeCells) heights[i] = groundHeights[i];
let measuredLandSamples = 0;
let gradedRoadSamples = 0;
for (let i = 0; i < count; i++) {
  if (waterOwner[i] >= 0) continue;
  if (heights[i] === Math.fround(rawHeights[i] - datumMeters)) measuredLandSamples++;
  else if (road[i] && cells[i] === 1) gradedRoadSamples++;
  else throw new Error(`Terrain outside the road corridor changed at ${i}`);
}

const invalidHeightIndex = heights.findIndex((h) => !Number.isFinite(h));
if (invalidHeightIndex >= 0) throw new Error(`Non-finite road-adjusted terrain at ${invalidHeightIndex}: height=${heights[invalidHeightIndex]} ground=${groundHeights[invalidHeightIndex]} datum=${datumMeters}`);
let heightsMin = Infinity, heightsMax = -Infinity;
for (const h of heights) { heightsMin = Math.min(heightsMin, h); heightsMax = Math.max(heightsMax, h); }
if (!Number.isFinite(heightsMin) || !Number.isFinite(heightsMax) || heightsMin < -500 || heightsMax > 1500) {
  throw new Error(`Unreasonable terrain range ${heightsMin}..${heightsMax}`);
}
const duplicateCheck = (items, label) => {
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.id)) throw new Error(`Duplicate ${label} ID ${item.id}`);
    seen.add(item.id);
  }
};
for (const [items, label] of [[roads, 'road'], [buildings, 'building'], [water, 'water'], [landcover, 'landcover'], [pois, 'POI'], [districts, 'district'], [storyAnchors, 'story anchor']]) duplicateCheck(items, label);

function validateRings(items, label) {
  for (const item of items) {
    const polygons = item.polygons || [{ outer: item.outline, holes: item.holes || [] }];
    for (const polygon of polygons) {
      for (const ring of [polygon.outer, ...(polygon.holes || [])]) {
        if (!Array.isArray(ring) || ring.length < 4 || !near(ring[0], ring[ring.length - 1], 1e-5)) {
          throw new Error(`Open or invalid ${label} ring ${item.id}`);
        }
        for (const point of ring) if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) throw new Error(`Non-finite ${label} point ${item.id}`);
      }
    }
  }
}
validateRings(buildings, 'building');
validateRings(water, 'water');
validateRings(landcover, 'landcover');
validateRings(districts, 'district');

const roadStats = countRoadComponents();
const control = project(anchorsInput.origin.lat, anchorsInput.origin.lon);
const roundTrip = unproject(control.easting, control.northing);
if (Math.abs(roundTrip.lat - anchorsInput.origin.lat) > 1e-8 || Math.abs(roundTrip.lon - anchorsInput.origin.lon) > 1e-8) {
  throw new Error(`UTM control point round-trip failed: ${JSON.stringify(roundTrip)}`);

}
const source = {
  osmSnapshotDate: osm.osm3s?.timestamp_osm_base?.slice(0, 10) || 'unknown',
  osmSnapshotTimestamp: osm.osm3s?.timestamp_osm_base || null,
  osmLicense: 'ODbL-1.0',
  osmSha256: sha256(OSM_USER_DATA),
  osmUrl: 'https://ovp.dresel.systems/api-as/interpreter',
  dem: 'USGS SRTM 1 arc-second global (SRTMGL1)',
  demTile: 'N29E106.hgt',
  demSha256: sha256(DEM_BYTES),
  demUrl: 'https://s3.amazonaws.com/elevation-tiles-prod/skadi/N29/N29E106.hgt.gz',
  hgtVoidSamplesFilled: voidCount,
};
const bounds = { minEastingMeters: minE, minNorthingMeters: minN, maxEastingMeters: maxE, maxNorthingMeters: maxN };
const grid = { width, height, cellMeters: CELL };
const arraysLength = [cells, road, green, cover, district, roadLayer, roadBridge, roadTunnel, heights].every((a) => a.length === count);
if (!arraysLength) throw new Error('Raster or terrain array length does not match grid');
for (let i = 0; i < heights.length; i++) if (!Number.isFinite(heights[i]) || !Number.isFinite(groundHeights[i])) throw new Error(`Invalid elevation at ${i}`);
for (const a of storyAnchors) {
  if (a.cx < 0 || a.cy < 0 || a.cx >= width || a.cy >= height) throw new Error(`Story anchor ${a.id} out of bounds`);
}

const coordBuffer = [];
const nodeBuffer = [];
function packPoints(points) {
  const offset = coordBuffer.length / 2;
  for (const p of points) coordBuffer.push(Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10);
  return [offset, points.length];
}
function packPolygons(polygons) {
  return polygons.map((polygon) => {
    const packed = packPoints(polygon.outer);
    for (const hole of polygon.holes || []) packed.push(...packPoints(hole));
    return packed;
  });
}
const roadTuples = roads.map((road) => {
  const [o, n] = packPoints(road.centerline);
  const no = nodeBuffer.length;
  for (const id of road.nodeIds || []) nodeBuffer.push(id || 0);
  return [road.id, road.highway, road.name || '', Math.round(road.widthMeters * 10) / 10,
    road.lanes, road.oneway == null ? -1 : (road.oneway ? 1 : 0),
    road.bridge ? 1 : 0, road.tunnel ? 1 : 0, road.layer, o, n, no, n, road.viaduct ? 1 : 0, road.pier];
});
const buildingTuples = buildings.map((building) => [building.id, building.kind, building.name || '', building.levels,
  building.heightMeters, building.minHeightMeters, building.use, building.roofShape, building.roofHeight,
  building.wallMaterial, building.roofMaterial, packPolygons(building.polygons)]);
const railwayTuples = railways.map((line) => {
  const [o, n] = packPoints(line.centerline);
  return [line.id, line.kind, line.name || '', line.layer, line.bridge ? 1 : 0,
    line.tunnel ? 1 : 0, line.operator || '', o, n];
});
const transitTuples = transit.map(({ id, name, color, kind, tracks }) => [id, name, color, kind,
  tracks.map(({ points, spans, stops }) => [packPoints(points), spans, stops])]);
const waterTuples = water.map((feature) => {
  const [o, n] = feature.centerline ? packPoints(feature.centerline) : [0, 0];
  return [feature.id, feature.kind, feature.name || '', feature.widthMeters || 0, packPolygons(feature.polygons),
    feature.polygons.map((polygon) => polygon.levelMeters ?? null), o, n];
});
const landcoverTuples = landcover.map((feature) => [feature.id, feature.kind, feature.name || '',
  0, packPolygons(feature.polygons)]);
const districtTuples = districts.map((feature) => [feature.id, feature.name, feature.en || '',
  feature.level || 0, feature.sourceId || '', packPolygons(feature.polygons)]);
const poiTuples = pois.map((poi) => [poi.id, poi.kind, poi.name || '',
  Math.round(poi.x * 10) / 10, Math.round(poi.z * 10) / 10]);

const pointsF32 = new Float32Array(coordBuffer);
const nodesI32 = new Int32Array(nodeBuffer);
const b64 = (typedArray) => Buffer.from(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength).toString('base64');
const moduleText = [
  '// Generated by npm run map:import. Source data: OpenStreetMap (ODbL-1.0) and USGS SRTM.',
  '// Do not edit by hand; rerun the importer to refresh geometry, elevations, and provenance.',
  'const B64 = (s) => { const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };',
  'const F32 = (s) => { const b = B64(s); return new Float32Array(b.buffer, 0, b.length >> 2); };',
  'const U8 = (s) => B64(s);',
  'const I8 = (s) => { const b = B64(s); return new Int8Array(b.buffer, 0, b.length); };',
  'const I16 = (s) => { const b = B64(s); return new Int16Array(b.buffer, 0, b.length >> 1); };',
  'const I32 = (s) => { const b = B64(s); return new Int32Array(b.buffer, 0, b.length >> 2); };',
  `const P = F32('${b64(pointsF32)}');`,
  `const NI = I32('${b64(nodesI32)}');`,
  'const readPts = (o, n) => { const out = new Array(n); for (let i = 0; i < n; i++) out[i] = [P[(o + i) * 2], P[(o + i) * 2 + 1]]; return out; };',
  'const readPoly = (a) => { const p = { outer: readPts(a[0], a[1]), holes: [] }; for (let i = 2; i < a.length; i += 2) p.holes.push(readPts(a[i], a[i + 1])); return p; };',
  `const RAW_ROADS = ${JSON.stringify(roadTuples)};`,
  `const RAW_BUILDINGS = ${JSON.stringify(buildingTuples)};`,
  `const RAW_RAILWAYS = ${JSON.stringify(railwayTuples)};`,
  `const RAW_TRANSIT = ${JSON.stringify(transitTuples)};`,
  `const RAW_WATER = ${JSON.stringify(waterTuples)};`,
  `const RAW_LANDCOVER = ${JSON.stringify(landcoverTuples)};`,
  `const RAW_DISTRICTS = ${JSON.stringify(districtTuples)};`,
  `const RAW_POIS = ${JSON.stringify(poiTuples)};`,
  'const roads = RAW_ROADS.map((r) => ({ id: r[0], highway: r[1], name: r[2], widthMeters: r[3], lanes: r[4], oneway: r[5] < 0 ? null : r[5] === 1, bridge: r[6] === 1, tunnel: r[7] === 1, layer: r[8], centerline: readPts(r[9], r[10]), nodeIds: Array.from(NI.subarray(r[11], r[11] + r[12])), viaduct: r[13] === 1, pier: r[14] }));',
  'const buildings = RAW_BUILDINGS.map(([id, kind, name, levels, heightMeters, minHeightMeters, use, roofShape, roofHeight, wallMaterial, roofMaterial, parts]) => {',
  '  const polygons = parts.map(readPoly);',
  '  return { id, kind, name, levels, heightMeters, minHeightMeters, use, roofShape, roofHeight, wallMaterial, roofMaterial, polygons, outline: polygons[0].outer, holes: polygons[0].holes };',
  '});',
  'const railways = RAW_RAILWAYS.map((r) => ({ id: r[0], kind: r[1], name: r[2], layer: r[3], bridge: r[4] === 1, tunnel: r[5] === 1, operator: r[6], centerline: readPts(r[7], r[8]) }));',
  'const transit = RAW_TRANSIT.map(([id, name, color, kind, tracks]) => ({ id, name, color, kind, tracks: tracks.map(([points, spans, stops]) => ({ points: readPts(...points), spans, stops })) }));',
  'const water = RAW_WATER.map(([id, kind, name, widthMeters, rings, levels, o, n]) => {',
  '  const polygons = rings.map((ring, i) => ({ ...readPoly(ring), levelMeters: levels[i] }));',
  '  return { id, kind, name, polygons, outline: polygons[0].outer, ...(n ? { widthMeters, centerline: readPts(o, n) } : {}) };',
  '});',
  'const landcover = RAW_LANDCOVER.map((l) => ({ id: l[0], kind: l[1], name: l[2], polygons: l[4].map(readPoly) }));',
  'for (const l of landcover) l.outline = l.polygons[0].outer;',
  'const districts = RAW_DISTRICTS.map((d) => ({ id: d[0], name: d[1], en: d[2], level: d[3], sourceId: d[4], polygons: d[5].map(readPoly) }));',
  'const pois = RAW_POIS.map((p) => ({ id: p[0], kind: p[1], name: p[2], x: p[3], z: p[4] }));',
  'export const MAP_DATA = {',
  '  schemaVersion: 5,',
  `  source: ${JSON.stringify(source)},`,
  `  crs: ${JSON.stringify(anchorsInput.crs)},`,
  `  origin: ${JSON.stringify({ lat: origin.lat, lon: origin.lon, eastingMeters: origin.easting, northingMeters: origin.northing })},`,
  `  bounds: ${JSON.stringify(bounds)},`,
  `  grid: ${JSON.stringify(grid)},`,
  `  terrain: { datumMeters: ${datumMeters}, heightsMeters: F32('${b64(heights)}'), bridgeDecks: new Map(${JSON.stringify(bridgeDecks)}) },`,
  `  raster: { cells: U8('${b64(cells)}'), road: U8('${b64(road)}'), green: U8('${b64(green)}'), cover: U8('${b64(cover)}'), district: I16('${b64(district)}'), roadLayer: I8('${b64(roadLayer)}'), roadBridge: U8('${b64(roadBridge)}'), roadTunnel: U8('${b64(roadTunnel)}') },`,
  '  districts, roads, railways, transit, buildings, water, landcover, pois,',
  `  riverLabels: ${JSON.stringify(riverLabels)},`,
  `  storyAnchors: ${JSON.stringify(storyAnchors)},`,
  `  roadStats: ${JSON.stringify({ ...roadStats, gradePasses, gradeExceptions, bridgeGradeMax, abutmentGradeMax, bridgeGradeExceptions })},`,
  `  diagnostics: ${JSON.stringify({ rawElevationMinMeters: rawMin, rawElevationMaxMeters: rawMax, elevationMinMeters: heightsMin, elevationMaxMeters: heightsMax, measuredLandSamples, gradedRoadSamples, utmControlEastingMeters: control.easting, utmControlNorthingMeters: control.northing })},`,
  '};',
  '',
].join('\n');
writeFileSync(OUTPUT, moduleText);

console.log(`Wrote ${OUTPUT}`);
console.log(`Grid ${width}x${height} (${count} cells), bounds ${minE},${minN}..${maxE},${maxN} m`);
console.log(`OSM features: ${roads.length} roads, ${railways.length} railways, ${buildings.length} buildings, ${water.length} water, ${landcover.length} landcover, ${districts.length} districts, ${pois.length} POIs`);
console.log(`Transit: ${transit.map((line) => `${line.name} ${line.tracks[0].stops.length} stops`).join(', ')}`);
console.log(`Road raster: ${roadStats.cells} cells, ${roadStats.components} components; grade passes ${gradePasses}; exceptions ${gradeExceptions.length}`);
console.log(`Terrain: ${measuredLandSamples} unchanged land samples; ${gradedRoadSamples} graded road samples; ${bridgeDecks.length} separate deck samples`);
console.log(`Story anchors: ${storyAnchors.length}; SRTM voids filled ${voidCount}; datum ${datumMeters.toFixed(2)} m`);
console.log(`UTM origin: ${control.easting.toFixed(3)} E, ${control.northing.toFixed(3)} N; output SHA-256 ${sha256(Buffer.from(moduleText))}`);
