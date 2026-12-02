const LINES = [
  { id: '1', name: '1号线', color: '#E4002B', kind: 'subway', eastboundFirst: true },
  { id: '2', name: '2号线', color: '#009B77', kind: 'monorail', eastboundFirst: false },
];
const TERMINAL_RUNOUT = 35;
const NAMED_ACCESS_RANGE = 350;
const UNNAMED_ACCESS_RANGE = 125;
const MAX_ENTRANCES = 6;
const PEDESTRIAN_WAYS = new Set(['footway', 'pedestrian', 'steps', 'path', 'corridor']);

const inBounds = ({ x, z }, { minX, maxX, minZ, maxZ }) => (
  x >= minX && x <= maxX && z >= minZ && z <= maxZ
);
const enabled = (tag) => Boolean(tag && tag !== 'no');
const stationName = (tags) => tags['name:zh'] || tags.name;
const nameKey = (name) => name?.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

function accessCandidates(elements, toWorld, bounds) {
  const candidates = [];
  const stationAtNode = new Map();
  const footways = [];
  const groundNodes = new Set();

  for (const { id, type, tags, lat, lon, nodes, geometry } of elements) {
    if (!tags) continue;
    if (type === 'node') {
      const names = [tags['station:name'], tags.name, tags['name:zh'], tags['name:en']].filter(Boolean);
      const entrance = tags.railway === 'subway_entrance'
        || (tags.public_transport === 'entrance' && (tags.subway === 'yes' || tags.monorail === 'yes'));
      const namedEntrance = names.some((name) => /(?:地铁|轨道|站).*(?:出口|入口)|(?:metro|subway|monorail|station).*(?:entrance|exit)/i.test(name));
      if (!entrance && !namedEntrance) continue;
      if (tags.access === 'private' || tags.access === 'no') continue;
      const point = toWorld(lat, lon);
      if (inBounds(point, bounds)) candidates.push({ ...point, id, names, ref: tags.ref || '' });
      continue;
    }
    if (type !== 'way' || !nodes?.length) continue;
    const name = stationName(tags);
    if (name && (tags.railway === 'station' || tags.building === 'train_station')) {
      for (const node of nodes) stationAtNode.set(node, name);
    }
    if (!PEDESTRIAN_WAYS.has(tags.highway) || geometry?.length !== nodes.length
      || tags.access === 'private' || tags.access === 'no' || tags.foot === 'no') continue;
    footways.push({ nodes, geometry });
    if (!enabled(tags.bridge) && !enabled(tags.tunnel) && tags.indoor !== 'yes' && !Number(tags.layer)) {
      for (const node of nodes) groundNodes.add(node);
    }
  }

  // A pedestrian approach can establish access through shared OSM nodes when a
  // station has no separately tagged entrance. Use its street-side endpoint.
  const mappedApproaches = new Set();
  for (const { nodes, geometry } of footways) {
    const names = [...new Set(nodes.map((node) => stationAtNode.get(node)).filter(Boolean))];
    if (!names.length) continue;
    for (const index of [0, nodes.length - 1]) {
      const id = nodes[index];
      if (stationAtNode.has(id) || !groundNodes.has(id) || mappedApproaches.has(id)) continue;
      const p = geometry[index];
      if (!p) continue;
      const point = toWorld(p.lat, p.lon);
      if (!inBounds(point, bounds)) continue;
      candidates.push({ ...point, id, names, ref: '' });
      mappedApproaches.add(id);
    }
  }
  return candidates;
}

function entrancesFor(stop, point, candidates) {
  const keys = [stationName(stop.tags), stop.tags['name:en']].filter(Boolean).map(nameKey);
  const nearby = [];
  for (const candidate of candidates) {
    const distance2 = (point.x - candidate.x) ** 2 + (point.z - candidate.z) ** 2;
    if (distance2 > NAMED_ACCESS_RANGE ** 2) continue;
    const names = candidate.names.map(nameKey);
    const named = names.some((name) => keys.some((key) => name === key
      || name.startsWith(`${key}站`) || name.startsWith(`${key}station`)
      || name.startsWith(`${key}出口`) || name.startsWith(`${key}入口`)
      || name.startsWith(`${key}exit`) || name.startsWith(`${key}entrance`)));
    if (!named && (names.length || distance2 > UNNAMED_ACCESS_RANGE ** 2)) continue;
    nearby.push({ candidate, named, distance2 });
  }
  nearby.sort((a, b) => Number(b.named) - Number(a.named)
    || Number(Boolean(b.candidate.ref)) - Number(Boolean(a.candidate.ref))
    || a.distance2 - b.distance2 || a.candidate.id - b.candidate.id);
  return nearby.slice(0, MAX_ENTRANCES).map(({ candidate: { x, z, ref } }) => ({ x, z, ref }));
}

function segmentTags(tags) {
  let mode = 'surface';
  if (tags.tunnel === 'building_passage') mode = 'passage';
  else if (enabled(tags.tunnel)) mode = 'tunnel';
  else if (enabled(tags.bridge)) mode = 'bridge';
  return { mode, layer: Number(tags.layer || 0) };
}

function appendWay({ points, segments }, way, node, toWorld) {
  const { nodes, geometry } = way;
  if (nodes.length < 2 || geometry?.length !== nodes.length) {
    throw new Error(`Incomplete geometry on transit way ${way.id}`);
  }
  const segment = segmentTags(way.tags);
  if (!Number.isFinite(segment.layer)) throw new Error(`Invalid layer on transit way ${way.id}`);
  const step = nodes[0] === node ? 1 : -1;
  const first = step === 1 ? 0 : nodes.length - 1;
  for (let i = first + (points.length ? step : 0); i >= 0 && i < nodes.length; i += step) {
    const { lat, lon } = geometry[i];
    const point = toWorld(lat, lon);
    if (!Number.isFinite(point.x) || !Number.isFinite(point.z)) {
      throw new Error(`Invalid geometry on transit way ${way.id}`);
    }
    if (points.length) segments.push(segment);
    points.push({ id: nodes[i], ...point });
  }
}

function mainTracks(elements, { id, kind }, toWorld) {
  const ways = elements.filter((element) => element.type === 'way' && element.tags?.railway === kind
    && element.tags.ref === id && element.tags.usage === 'main' && !element.tags.service);
  const atEnd = new Map();
  for (const way of ways) {
    const { nodes } = way;
    if (!nodes?.length) throw new Error(`Missing nodes on transit way ${way.id}`);
    for (const node of [nodes[0], nodes.at(-1)]) {
      if (!atEnd.has(node)) atEnd.set(node, []);
      atEnd.get(node).push(way);
    }
  }
  // Some terminal platforms are the exact main-way endpoint. A unique yard
  // continuation provides measured runout without adding service track to the route.
  const yardAtEnd = new Map();
  for (const way of elements) {
    const tags = way.tags;
    if (way.type !== 'way' || tags?.railway !== kind || tags.service !== 'yard'
      || (tags.ref && tags.ref !== id) || !way.nodes?.length) continue;
    for (const node of [way.nodes[0], way.nodes.at(-1)]) {
      if (atEnd.get(node)?.length !== 1) continue;
      yardAtEnd.set(node, yardAtEnd.has(node) ? null : way);
    }
  }
  const visited = new Set();
  const tracks = [];
  const ends = [...atEnd].sort(([a], [b]) => a - b);
  for (const [node, connected] of ends) {
    if (connected.length > 2) throw new Error(`Unexpected branch on Line ${id} at OSM node ${node}`);
    if (connected.length !== 1 || visited.has(connected[0].id)) continue;
    const points = [];
    const segments = [];
    let directionScore = 0;
    let next = node;
    for (let way; (way = atEnd.get(next).find(({ id: wayId }) => !visited.has(wayId)));) {
      const reverse = way.nodes[0] !== next;
      const step = reverse ? -1 : 1;
      const preferred = way.tags['railway:preferred_direction'];
      if (preferred === 'forward') directionScore += step;
      if (preferred === 'backward') directionScore -= step;
      appendWay({ points, segments }, way, next, toWorld);
      visited.add(way.id);
      next = reverse ? way.nodes[0] : way.nodes.at(-1);
    }
    if (directionScore < 0) {
      points.reverse();
      segments.reverse();
    }
    const yardTail = (point) => {
      const yard = { points: [], segments: [] };
      const way = yardAtEnd.get(point.id);
      if (way) appendWay(yard, way, point.id, toWorld);
      return yard;
    };
    tracks.push({ points, segments, before: yardTail(points[0]), after: yardTail(points.at(-1)) });
  }
  if (tracks.length !== 2 || visited.size !== ways.length) {
    throw new Error(`Expected two connected main tracks on Line ${id}; traced ${tracks.length} across ${visited.size}/${ways.length} ways`);
  }
  return tracks;
}

function terminalTail(track, at, step, bounds) {
  const { points, segments } = track;
  const tail = { points: [], segments: [] };
  let remaining = TERMINAL_RUNOUT;
  const yard = step === 1 ? track.after : track.before;
  const atPoint = (i) => points[i] ?? yard.points[step === 1 ? i - points.length + 1 : -i];
  const atSegment = (i) => segments[i] ?? yard.segments[step === 1 ? i - segments.length : -i - 1];
  for (let i = at; remaining > 0; i += step) {
    const from = atPoint(i);
    const to = atPoint(i + step);
    if (!to) break;
    const dx = to.x - from.x, dz = to.z - from.z;
    const length = Math.hypot(dx, dz);
    const xLimit = dx ? ((dx > 0 ? bounds.maxX : bounds.minX) - from.x) / dx : Infinity;
    const zLimit = dz ? ((dz > 0 ? bounds.maxZ : bounds.minZ) - from.z) / dz : Infinity;
    const ratio = Math.min(1, xLimit, zLimit, remaining / length);
    if (ratio <= 0) break;
    tail.segments.push(atSegment(Math.min(i, i + step)));
    tail.points.push(ratio === 1 ? to : {
      x: Math.max(bounds.minX, Math.min(bounds.maxX, from.x + dx * ratio)),
      z: Math.max(bounds.minZ, Math.min(bounds.maxZ, from.z + dz * ratio)),
    });
    if (ratio < 1) break;
    remaining -= length;
  }
  return tail;
}

function buildTrack(track, id, stopNodes, candidates, bounds) {
  const stops = [];
  for (const [at, point] of track.points.entries()) {
    const stop = stopNodes.get(point.id);
    if (!stop || !inBounds(point, bounds)) continue;
    stops.push({ name: stationName(stop.tags), at, entrances: entrancesFor(stop, point, candidates) });
  }
  if (stops.length < 2) throw new Error(`Line ${id} has fewer than two named stops in bounds`);
  const start = stops[0].at;
  const end = stops.at(-1).at;
  const middle = track.points.slice(start, end + 1);
  if (middle.some((point) => !inBounds(point, bounds))) {
    throw new Error(`Line ${id} leaves the map between in-bounds stops`);
  }
  const before = terminalTail(track, start, -1, bounds);
  const after = terminalTail(track, end, 1, bounds);
  const points = [...before.points.reverse(), ...middle, ...after.points].map(({ x, z }) => [x, z]);
  const segments = [...before.segments.reverse(), ...track.segments.slice(start, end), ...after.segments];
  const spans = [];
  for (const [from, { mode, layer }] of segments.entries()) {
    const last = spans.at(-1);
    if (last?.mode === mode && last.layer === layer) last.to = from + 1;
    else spans.push({ from, to: from + 1, mode, layer });
  }
  for (const stop of stops) stop.at += before.points.length - start;
  return { points, spans, stops };
}

export function importTransit(elements, { toWorld, bounds }) {
  const stopNodes = new Map();
  for (const element of elements) {
    if (element.type === 'node' && element.tags?.railway === 'stop' && stationName(element.tags)) {
      stopNodes.set(element.id, element);
    }
  }
  const candidates = accessCandidates(elements, toWorld, bounds);
  return LINES.map(({ eastboundFirst, ...line }) => {
    const tracks = mainTracks(elements, line, toWorld)
      .map((track) => buildTrack(track, line.id, stopNodes, candidates, bounds));
    tracks.sort((a, b) => (eastboundFirst ? 1 : -1) * (a.points[0][0] - b.points[0][0]));
    return { ...line, tracks };
  });
}
