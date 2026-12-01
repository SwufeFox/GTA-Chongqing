const ROAD_ROUTE = { oneWay: true, maxSegments: 96 };
const REFRESH_DISTANCE = 30;

export function createRoadGuide(net, goal, bridgeRoad, footpath) {
  if (!net) return null;
  const target = net.nearestLane(goal.x, goal.z);
  if (!target) return null;
  return {
    net, goal, target, footpath,
    crossing: bridgeRoad && net.lanes.find((lane) => lane.seg.road.id === bridgeRoad),
    x: Infinity, z: Infinity, vehicle: null, points: [],
  };
}

function appendLane(points, lane, fromT, toT) {
  if (fromT === 0) points.push(lane.ax, lane.az);
  for (let i = 1; i < lane.cum.length; i++) {
    const t = lane.cum[i] / lane.length;
    if (t > fromT && (toT === 1 || t <= toT)) points.push(lane.pts[i * 2], lane.pts[i * 2 + 1]);
  }
}

function appendRoute(net, points, from, to) {
  const route = net.route(from, to, ROAD_ROUTE);
  if (!route) return false;
  for (const { seg, dir } of route) {
    const start = dir > 0 ? 0 : seg.pts.length - 2;
    for (let i = start; i >= 0 && i < seg.pts.length; i += dir * 2) {
      points.push(seg.pts[i], seg.pts[i + 1]);
    }
  }
  return true;
}

export function updateRoadGuide(guide, player) {
  const vehicle = player.inVehicle;
  const { x, z } = player;
  const refresh = guide.footpath && !vehicle ? 7 : REFRESH_DISTANCE;
  if (vehicle === guide.vehicle && (x - guide.x) ** 2 + (z - guide.z) ** 2 < refresh ** 2) return;
  guide.x = x;
  guide.z = z;
  guide.vehicle = vehicle;
  const points = guide.points;
  points.length = 0;
  let nearest = -1;
  let distance = 22 ** 2;
  if (guide.footpath && !vehicle) {
    for (let i = 0; i < guide.footpath.length; i++) {
      const p = guide.footpath[i];
      const d = (p.x - x) ** 2 + (p.z - z) ** 2;
      if (d < distance) { nearest = i; distance = d; }
    }
  }
  if (nearest >= 0) {
    for (let i = nearest; i < guide.footpath.length; i++) {
      const p = guide.footpath[i];
      points.push(p.x, p.z);
    }
    return;
  }

  const { net, target, crossing, goal } = guide;
  if ((x - goal.x) ** 2 + (z - goal.z) ** 2 < 14 ** 2) return;
  const source = net.laneFor(x, z, vehicle?.angle, null, true);
  const lane = source.lane;
  if (!lane || source.dist > 95) return;
  points.push(source.x, source.z);
  if (lane === target.lane && source.t <= target.t) {
    appendLane(points, lane, source.t, target.t);
  } else {
    appendLane(points, lane, source.t, 1);
    const end = points.length;
    const crossesRiver = crossing && lane !== crossing && (crossing.bz - z) * Math.sign(crossing.bz - crossing.az) > 25;
    let from = lane.to;
    if (crossesRiver && appendRoute(net, points, from, crossing.from)) {
      appendLane(points, crossing, 0, 1);
      from = crossing.to;
    }
    if (!appendRoute(net, points, from, target.lane.from)) {
      points.length = end;
      if (from === lane.to || !appendRoute(net, points, lane.to, target.lane.from)) {
        points.length = 0;
        return;
      }
    }
    appendLane(points, target.lane, 0, target.t);
  }
  points.push(goal.x, goal.z);
}
