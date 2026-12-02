import * as THREE from '../../vendor/three.module.js';
import { createRailArt } from '../render/rail-model.js';
import { createRailTunnel } from '../render/rail-tunnel.js';
import { sampleTrack, secondsToTrain, serviceAt } from './rail-network.js';

const ENTER_RANGE = 7;
const STREET_VIEW = 270;
const TRAIN_VIEW = 620;
const STATION_VIEW = 150;
const PLATFORM_OFFSET = 4.7;

function findEntrance(platforms, stations, { roads, isLand, groundAt, colliders }) {
  const anchor = platforms[0].stop;
  let best = null, bestScore = Infinity;
  function check(x, z, yaw, score) {
    if (score >= bestScore || !isLand(x, z)) return;
    if (stations.some((station) => (station.x - x) ** 2 + (station.z - z) ** 2 < 10 ** 2)) return;
    const y = groundAt(x, z), clear = 1.75;
    for (const b of colliders.query(x, z, clear)) {
      if (y + 2.6 < (b.baseY ?? -Infinity) || y > b.h) continue;
      if (Math.abs(x - b.x) < b.hw + clear && Math.abs(z - b.z) < b.hd + clear) return;
    }
    if (Math.abs(groundAt(x + 1.5, z) - groundAt(x - 1.5, z)) > 1.3 ||
        Math.abs(groundAt(x, z + 1.5) - groundAt(x, z - 1.5)) > 1.3) return;
    bestScore = score;
    best = { x, y, z, yaw };
  }
  for (const { stop } of platforms) {
    for (const { x, z } of stop.entrances) check(x, z, 0, (x - anchor.x) ** 2 + (z - anchor.z) ** 2);
  }
  if (best) return best;

  for (const lane of roads.lanesWithin(anchor.x, anchor.z, 245, [])) {
    const road = lane.seg?.road;
    if (!road || road.tunnel || road.bridge || road.layer) continue;
    const { x, z, ux, uz } = roads.laneProject(lane, anchor.x, anchor.z);
    const offset = (road.widthMeters ?? 6) * 0.5 + 2.4;
    for (const along of [0, -8, 8, -16, 16]) {
      for (const side of [-1, 1]) {
        const sx = x + ux * along - uz * side * offset;
        const sz = z + uz * along + ux * side * offset;
        check(sx, sz, Math.atan2(-uz * side, ux * side), (sx - anchor.x) ** 2 + (sz - anchor.z) ** 2);
      }
    }
  }
  if (best) return best;

  // Some stations are bounded by inaccessible track or tunnel geometry. Find a
  // walkable arrival point and keep it identical for the map, boarding and exit.
  for (let radius = 6; radius <= 220 && !best; radius += 6) {
    for (let i = 0; i < 24; i++) {
      const angle = i * Math.PI / 12;
      check(anchor.x + radius * Math.cos(angle), anchor.z + radius * Math.sin(angle), angle, radius * radius);
    }
  }
  return best;
}

export function createTransit(scene, network, access, placePlayer) {
  const group = new THREE.Group();
  group.name = 'Chongqing rail transit';
  scene.add(group);
  const art = createRailArt(), tunnel = createRailTunnel();
  group.add(tunnel.mesh);
  const stations = [], groundPlaces = new Map(), platformMeshes = new Map();
  const runs = network.flatMap((line) => line.tracks.map((track) => ({
    track, trains: Array.from({ length: track.slots }, () => ({ pose: {}, model: null })),
  })));
  for (const line of network) {
    const stops = new Map();
    for (const track of line.tracks) {
      for (const stop of track.stops) {
        const platform = { track, stop, pose: sampleTrack(track, stop.s, {}) };
        const platforms = stops.get(stop.name);
        if (platforms) platforms.push(platform);
        else stops.set(stop.name, [platform]);
      }
    }
    for (const [name, platforms] of stops) {
      const point = findEntrance(platforms, stations, access);
      if (!point) continue;
      const underground = platforms.every(({ pose }) => pose.mode === 'tunnel');
      const station = { ...point, name, line, platforms, underground, model: null };
      stations.push(station);
      for (const platform of platforms) {
        const opposite = platforms.find((other) => other !== platform);
        const { pose } = platform;
        const across = opposite ? (opposite.pose.x - pose.x) * pose.dz - (opposite.pose.z - pose.z) * pose.dx : 0;
        platform.side = pose.mode === 'passage' && across > 0 ? -1 : 1;
        groundPlaces.set(platform.stop, station);
      }
    }
  }

  let passenger = null, clock = 0, nextStreetCheck = 0;
  let viewX = Infinity, viewZ = Infinity;
  const sample = {}, front = {}, rear = {}, head = {};
  const platformDistance = (pose, observer) => (pose.x - observer.x) ** 2 + (pose.z - observer.z) ** 2;

  function eligible(player) {
    return player.alive && player.grounded && !player.inVehicle && !player.entering && !player.exiting && !player.roll;
  }

  function nearby(player) {
    if (!eligible(player)) return null;
    let closest = null, limit = ENTER_RANGE ** 2;
    for (const station of stations) {
      const d2 = platformDistance(station, player);
      if (d2 >= limit || Math.abs(station.y - player.y) > 2.8) continue;
      limit = d2;
      closest = station;
    }
    return closest;
  }

  function presentEntrances(player) {
    if (clock < nextStreetCheck && platformDistance({ x: viewX, z: viewZ }, player) < 22 ** 2) return;
    viewX = player.x; viewZ = player.z; nextStreetCheck = clock + 0.5;
    for (const station of stations) {
      const visible = platformDistance(station, player) < STREET_VIEW ** 2;
      if (visible && !station.model) {
        station.model = art.makeEntrance({ name: station.name, lineName: station.line.name, color: station.line.color, underground: station.underground });
        station.model.position.set(station.x, station.y, station.z);
        station.model.rotation.y = station.yaw;
        group.add(station.model);
      }
      if (station.model) station.model.visible = visible;
    }
  }

  function showPlatform(platform) {
    const { track, stop, pose } = platform;
    let model = platformMeshes.get(stop);
    if (!model) {
      model = art.makeStation({ name: stop.name, lineName: track.line.name, color: track.line.color, underground: pose.mode === 'tunnel' });
      model.name = `${track.line.name} ${stop.name} platform`;
      model.position.set(pose.x, pose.y, pose.z);
      model.rotation.order = 'YXZ';
      model.rotation.y = Math.atan2(pose.dx, pose.dz) + (platform.side < 0 ? Math.PI : 0);
      model.rotation.x = -Math.atan(pose.grade) * platform.side;
      platformMeshes.set(stop, model);
      group.add(model);
    }
    model.visible = true;
  }

  function presentTrains(observer) {
    for (const { track, trains } of runs) {
      for (let slot = 0; slot < trains.length; slot++) {
        const train = trains[slot];
        train.live = serviceAt(track, clock, slot, train);
        const model = train.model;
        if (!train.live) {
          if (model) model.group.visible = false;
          continue;
        }
        const pose = sampleTrack(track, train.s, train.pose);
        const visible = platformDistance(pose, observer) < TRAIN_VIEW ** 2 && (pose.mode !== 'tunnel' || passenger !== null);
        if (!visible) {
          if (model) model.group.visible = false;
          continue;
        }
        if (!model) {
          train.model = art.makeTrain(track.line.kind, track.line.color);
          group.add(train.model.group);
        }
        const { group: consist, cars, spacing } = train.model;
        consist.visible = true;
        for (let i = 0; i < cars.length; i++) {
          const at = train.s + ((cars.length - 1) * 0.5 - i) * spacing;
          sampleTrack(track, at, sample);
          sampleTrack(track, at + spacing * 0.42, front);
          sampleTrack(track, at - spacing * 0.42, rear);
          const car = cars[i];
          car.position.set(sample.x, sample.y, sample.z);
          car.rotation.order = 'YXZ';
          car.rotation.y = Math.atan2(front.x - rear.x, front.z - rear.z);
          car.rotation.x = -Math.atan2(front.y - rear.y, Math.hypot(front.x - rear.x, front.z - rear.z));
        }
      }
    }
  }

  function waitingTrain(platform) {
    const run = runs.find(({ track }) => track === platform.track);
    return run.trains.find((train) => train.live && train.stop === platform.stop && train.next);
  }

  function leave(player, station) {
    if (!passenger) return false;
    passenger = null;
    tunnel.mesh.visible = false;
    for (const model of platformMeshes.values()) model.visible = false;
    placePlayer(player, station.x, station.z, station.y);
    return true;
  }

  function syncPassenger(player) {
    if (!passenger) return;
    const { platform, train, service } = passenger;
    const { track } = platform;
    if (train && (!train.live || train.service !== service)) {
      leave(player, passenger.lastStation);
      return;
    }
    const s = train?.s ?? platform.stop.s;
    const pose = train?.pose ?? platform.pose;
    if (train?.stop && train.stop !== platform.stop) {
      const station = groundPlaces.get(train.stop);
      if (station) {
        passenger.lastStation = station;
        if (passenger.exitNext || !train.next) {
          leave(player, station);
          return;
        }
      }
    }
    player.x = pose.x; player.y = pose.y + 1.05; player.z = pose.z;
    player.angle = Math.atan2(pose.dz, pose.dx);
    player.vx = player.vy = player.vz = player.speed = 0;
    player.obj.position.set(player.x, player.y, player.z);
    for (const model of platformMeshes.values()) model.visible = false;
    if (!train) showPlatform(platform);
    else {
      for (const stop of track.stops) {
        if (Math.abs(stop.s - s) > STATION_VIEW) continue;
        const platformAtStop = groundPlaces.get(stop)?.platforms.find((other) => other.stop === stop);
        if (platformAtStop) showPlatform(platformAtStop);
      }
    }
    if (pose.mode === 'tunnel') tunnel.update(track, s);
    else tunnel.mesh.visible = false;
  }

  function update(player, time) {
    clock = time;
    presentEntrances(player);
    presentTrains(player);
    syncPassenger(player);
  }

  function interact(player, blocked) {
    if (!passenger) {
      const station = nearby(player);
      if (!station) return null;
      if (blocked) return '结束追捕或副业后进站';
      const directions = station.platforms.filter(({ stop }) => stop.leg);
      directions.sort((a, b) => secondsToTrain(a.track, a.stop, clock) - secondsToTrain(b.track, b.stop, clock));
      passenger = { directions, platform: directions[0], lastStation: station, train: null, exitNext: false };
      player.ads = false;
      syncPassenger(player);
      return '已进站';
    }
    const { platform, train } = passenger;
    if (!train) {
      const next = waitingTrain(platform);
      if (!next) return '请在站台候车';
      passenger.train = next;
      passenger.service = next.service;
      return '已上车';
    }
    const station = train.stop !== platform.stop && groundPlaces.get(train.stop);
    if (station) { leave(player, station); return `已到 ${station.name}`; }
    passenger.exitNext = !passenger.exitNext;
    return passenger.exitNext ? '将在下一站下车' : '继续乘车';
  }

  function switchPlatform(player) {
    if (!passenger) return false;
    const { train, directions, platform } = passenger;
    if (!train && directions.length > 1) {
      passenger.platform = directions[(directions.indexOf(platform) + 1) % directions.length];
      syncPassenger(player);
    }
    return true;
  }

  function hint(player) {
    if (!passenger) {
      const station = nearby(player);
      return station && `E 进站 · ${station.line.name} ${station.name}`;
    }
    const { platform, train, directions, exitNext } = passenger;
    const { track, stop } = platform;
    if (train) {
      if (train.stop && train.stop !== stop) return `${track.line.name} · ${train.stop.name} · E 下车`;
      const action = exitNext ? '已选下车 · E 取消' : 'E 下一站下车';
      return `${track.line.name} · 下一站 ${train.next?.name ?? track.stops.at(-1).name} · ${action}`;
    }
    const message = waitingTrain(platform) ? 'E 上车' : `约 ${Math.ceil(secondsToTrain(track, stop, clock))} 秒到站`;
    const switchHint = directions.length > 1 ? ' · Q 换方向' : '';
    return `${track.line.name} ${stop.name} · 往 ${track.stops.at(-1).name} · ${message}${switchHint} · F 出站`;
  }

  function cameraPose(camera) {
    if (!passenger) return false;
    const { platform, train } = passenger;
    if (!train) {
      const { x, y, z, dx, dz, grade } = platform.pose;
      const offset = PLATFORM_OFFSET * platform.side;
      camera.position.set(x + dz * offset - dx * 15, y - grade * 15 + 2.72, z - dx * offset - dz * 15);
      camera.lookAt(x + dx * 15, y + grade * 15 + 2.17, z + dz * 15);
      return true;
    }
    const { track, model } = train;
    const at = train.s + (model ? model.cars.length * model.spacing * 0.5 + 1.2 : 35);
    sampleTrack(track, at, head);
    sampleTrack(track, at + 24, front);
    camera.position.set(head.x + head.dz * 0.78, head.y + 2.77, head.z - head.dx * 0.78);
    camera.lookAt(front.x, front.y + 2.04, front.z);
    return true;
  }

  return {
    lines: network, stations, group, update, interact, hint, switchPlatform, cameraPose,
    get active() { return passenger !== null; },
    get underground() {
      return (passenger?.train?.pose ?? passenger?.platform.pose)?.mode === 'tunnel';
    },
    exit(player) {
      if (!passenger) return false;
      if (!passenger.train) leave(player, passenger.lastStation);
      return true;
    },
    reset(player) { if (passenger) leave(player, passenger.lastStation); },
    savePosition() { return passenger?.lastStation ?? null; },
    dispose() { group.removeFromParent(); tunnel.dispose(); art.dispose(); },
  };
}
