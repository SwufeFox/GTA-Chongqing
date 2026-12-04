import assert from 'node:assert/strict';
import * as THREE from '../vendor/three.module.js';
import { MAP_W, MAP_H, CELL_LAND, START_WORLD, cellToWorld } from './mapdata.js';
import { G, buildColliderIndex, worldToCell } from './state.js';
import { BAND, getSidewalks } from './world/sidewalks.js';
import { ASPHALT_HALF } from './world/streets.js';
import { buildRoadNetwork } from './world/roadnet.js';
import { disposePed, spawnPed, updatePeds } from './npc.js';
import { clearPursuit, updatePolice } from './police.js';
import { clearWanted, getLastKnownPos, isPlayerSeen, policeCanSeePlayer, raiseStars, reportCrime, updateWanted } from './wanted.js';
import { createVehicle, removeVehicle, spawnTraffic, updateVehicle } from './vehicles.js';
import { boardVehicle, findStealableVehicle } from './street.js';
import { createSimulation } from './engine/simulation.js';

const DT = 1 / 60;

function tick() {
  G.time += DT;
  updatePeds(DT);
}

function checkCrossings(from, to) {
  const curb = from.z + BAND - ASPHALT_HALF;
  const car = { x: from.x - 7, z: curb + 0.6, y: 0.02, vx: 12, vz: 0, angle: 0, spec: { len: 4.3, wid: 1.9 } };
  const pedestrian = () => {
    const ped = spawnPed(from.x, from.z);
    Object.assign(ped, { node: from, path: [to], pathCross: [true], nextNode: to, state: 'walk', loiter: false });
    return ped;
  };
  const removePed = (ped) => {
    disposePed(ped);
    G.npcs.length = 0;
  };

  const ped = pedestrian();
  for (let i = 0; i < 100 && ped.z < from.z + 0.45; i++) tick();
  assert.ok(ped.crossCommit && !ped.crossing);
  G.vehicles = [car];
  for (let i = 0; i < 20; i++) {
    tick();
    car.x += car.vx * DT;
    assert.ok(ped.z < curb && !ped.crossing, 'late-arriving car must stop a committed approach at the curb');
  }
  assert.ok(ped.waitingCross);
  car.y += 7;
  for (let i = 0; i < 100 && !ped.crossing; i++) tick();
  assert.ok(ped.crossing && !ped.waitingCross, 'traffic on an upper deck must not block this crossing');
  car.y -= 7;
  for (let i = 0; i < 30 && !ped.hurry; i++) tick();
  assert.ok(ped.hurry, 'a fast arrival after entry must trigger a hurried crossing');
  G.vehicles = [];
  for (let i = 0; i < 360 && ped.node !== to; i++) tick();
  assert.equal(ped.node, to, 'pedestrian reaches the opposite sidewalk once the gap opens');
  removePed(ped);

  const waiting = pedestrian();
  G.vehicles = [car];
  for (let i = 0; i < 550; i++) {
    car.x = from.x - 8 + (i % 20) * car.vx * DT;
    tick();
    assert.ok(waiting.z < curb && !waiting.crossing, 'waiting eight seconds must never permit an unsafe entry');
  }
  assert.notEqual(waiting.nextNode, to, 'sustained traffic should send pedestrians along the same sidewalk');
  assert.ok(waiting.state === 'walk' && Math.hypot(waiting.x - from.x, waiting.z - from.z) > 0.5);
  removePed(waiting);
}

function checkPedReactions({ x, z }) {
  const ped = spawnPed(x + 4, z, { snap: false });
  Object.assign(ped, { state: 'idle', idleTimer: 20 });
  const p = G.player = { x, z, y: ped.y, speed: 8, vx: 8, vz: 0, inVehicle: null };
  tick();
  assert.equal(ped.state, 'idle', 'a sprint past a pedestrian does not cause panic');

  const car = { x: x - 2, z: z + 3, y: ped.y, angle: 0, vx: 12, vz: 0, spec: { len: 4.3, wid: 1.9 } };
  G.vehicles = [car];
  tick();
  assert.equal(ped.dodgeT, 0, 'a fast vehicle in the adjacent lane passes without a dodge');
  car.z = z;
  tick();
  assert.ok(ped.dodgeT > 0, 'a fast vehicle on a collision course triggers a dodge');
  G.vehicles.length = 0;

  Object.assign(p, { speed: 0, vx: 0, ads: true, weapon: 'pistol', aimAngle: -Math.PI / 2 });
  tick();
  assert.equal(ped.state, 'idle', 'a pedestrian behind the gun stays calm');
  p.aimAngle = Math.PI / 2;
  G.colliders = buildColliderIndex([{ x: x + 2, z, hw: 0.1, hd: 3, baseY: 0, h: 5 }]);
  tick();
  assert.equal(ped.state, 'idle', 'a wall hides the aiming player');
  G.colliders = buildColliderIndex([]);
  p.y += 7;
  tick();
  assert.equal(ped.state, 'idle', 'an aim from a different deck does not trigger panic');
  p.y = ped.y;
  tick();
  assert.equal(ped.state, 'flee', 'an unobstructed aim at a pedestrian triggers panic');
  disposePed(ped);
  G.npcs.length = 0;

  p.x -= 50;
  const end = { x, z, links: [] };
  const approach = { x, z: z + 3, links: [] };
  end.links.push({ n: approach, len: 3 });
  approach.links.push({ n: end, len: 3 });
  const walker = spawnPed(x, z, { snap: false });
  Object.assign(walker, { node: end, lastNode: approach, path: [], pathCross: [], nextNode: null, loiter: false });
  tick();
  assert.equal(walker.state, 'idle', 'a pedestrian pauses at the end of a sidewalk');
  for (let i = 0; i < 420 && walker.node !== approach; i++) tick();
  assert.equal(walker.node, approach, 'the pedestrian returns along the only available sidewalk');
  disposePed(walker);
  G.npcs.length = 0;
}

function checkSightAndWitnesses(center) {
  G.player = { x: center.x + 8, z: center.z, y: 0.02, speed: 0, inVehicle: null };
  const p = G.player;
  const cop = spawnPed(center.x - 2, center.z, { role: 'cop' });
  Object.assign(cop, { isGuard: true, isCop: true, angle: Math.PI / 2, guardPost: { x: cop.x, z: cop.z, radius: 20 } });
  const car = { x: center.x - 3, z: center.z, y: p.y, angle: 0, driver: 'pursuit', speed: 0, isPolice: true, spec: { maxSpeed: 20, len: 4.3, wid: 1.9 } };
  G.vehicles = [car];
  raiseStars(1, p.x, p.z);
  updateWanted(DT);
  assert.ok(policeCanSeePlayer(car) && policeCanSeePlayer(cop) && isPlayerSeen());
  const lastSeen = getLastKnownPos();

  const wall = { x: center.x + 0.35, z: center.z, hw: 0.08, hd: 5, baseY: 0, h: 8 };
  G.colliders = buildColliderIndex([wall]);
  p.x += 3;
  p.z += 1;
  assert.equal(policeCanSeePlayer(car), false, 'even a thin wall occludes the cruiser at close range');
  assert.equal(policeCanSeePlayer(cop), false, 'a close officer cannot see through a wall');
  updateWanted(DT);
  assert.equal(isPlayerSeen(), false);
  assert.deepEqual(getLastKnownPos(), lastSeen);
  updatePolice(DT);
  assert.ok(!car.seesPlayer && car.handbrake, 'occluded cruiser should not drive toward the unseen player');
  G.vehicles = [];

  const guard = spawnPed(center.x - 2, center.z - 1, { role: 'guard' });
  Object.assign(guard, { isGuard: true, angle: Math.PI / 2, guardPost: { x: guard.x, z: guard.z, radius: 20 } });
  assert.equal(reportCrime('trespass', p.x, p.z, { witness: guard }), false);
  tick();
  assert.ok(!guard.aiming && guard.angle === Math.PI / 2, 'a covered guard must not turn or raise a weapon toward the player');
  guard.patrolWait = 10;

  const copStartZ = cop.z;
  for (let i = 0; i < 150; i++) tick();
  assert.ok(Math.abs(cop.z - copStartZ) > 3, 'foot officer uses a sidewalk route around the occluder');
  assert.deepEqual(getLastKnownPos(), lastSeen);
  p.x = cop.x - 5;
  p.z = cop.z;
  p.y += 7;
  G.colliders = buildColliderIndex([]);
  assert.equal(policeCanSeePlayer(cop), false, 'ground contact cannot acquire someone on another level');
  p.y -= 7;
  p.x = cop.x + 25;
  cop.angle = -Math.PI / 2;
  assert.equal(policeCanSeePlayer(cop), false, 'a distant target behind the officer is outside the cone');
  cop.angle = Math.PI / 2;
  updateWanted(DT);
  assert.ok(isPlayerSeen());
  assert.deepEqual(getLastKnownPos(), { x: p.x, z: p.z });
  disposePed(cop);
  G.npcs = [guard];

  clearWanted();
  p.x = center.x + 4;
  p.z = center.z;
  const civilian = { x: center.x - 2, z: p.z, y: p.y, angle: -Math.PI / 2, civilian: true };
  G.npcs.push(civilian);
  assert.equal(reportCrime('gunshot', p.x, p.z), false, 'a bystander facing away does not witness the crime');
  civilian.angle = Math.PI / 2;
  G.colliders = buildColliderIndex([wall]);
  assert.equal(reportCrime('gunshot', p.x, p.z), false, 'a wall blocks a civilian report');
  G.colliders = buildColliderIndex([]);
  const incident = { x: p.x, z: p.z };
  const reportTime = G.time;
  assert.ok(reportCrime('gunshot', p.x, p.z));
  p.x += 2;
  G.time = reportTime + 5.9;
  updateWanted(DT);
  assert.equal(G.wanted, 0, 'bystander reports remain delayed');
  G.time = reportTime + 6.1;
  updateWanted(DT);
  assert.equal(G.wanted, 1);
  assert.deepEqual(getLastKnownPos(), incident, 'a delayed report gives the witness location, not live tracking');
  clearWanted();
  guard.angle = -Math.PI / 2;
  assert.equal(reportCrime('trespass', p.x, p.z, { witness: guard }), false);
  guard.angle = Math.PI / 2;
  assert.ok(reportCrime('trespass', p.x, p.z, { witness: guard }));
  assert.equal(G.wanted, 1, 'a guard who saw the incident reports immediately');

  assert.ok(reportCrime('copKill', p.x, p.z));
  G.time += 1;
  p.x += 2;
  assert.ok(reportCrime('trespass', p.x, p.z, { witness: guard }));
  const latestReport = getLastKnownPos();
  G.time += 5.1;
  updateWanted(DT);
  assert.equal(G.wanted, 3);
  assert.deepEqual(getLastKnownPos(), latestReport, 'a delayed witness can raise heat without moving the search back');
  disposePed(guard);
  G.npcs.length = 0;
  clearWanted();
}

function checkCruiserRoute({ x, z }) {
  G.player = { x: x + 28, z: z + 3, y: 0.02, speed: 0 };
  G.colliders = buildColliderIndex([{ x, z, hw: 2, hd: 7, baseY: 0, h: 8 }]);
  const car = {
    x: x - 30, z, y: 0.02, angle: 0, speed: 0, driver: 'pursuit', isPolice: true,
    spec: { maxSpeed: 20, len: 4.3, wid: 1.9 },
  };
  G.vehicles = [car];
  G.roadnet = buildRoadNetwork({ roads: [{
    id: 1, highway: 'residential', centerline: [[x - 30, z], [x - 18, z - 14], [x + 9, z - 14], [x + 28, z]],
  }] });
  raiseStars(1, x + 28, z);
  updateWanted(DT);
  assert.equal(isPlayerSeen(), false);
  updatePolice(DT);
  assert.ok(car.throttle > 0 && car.steer < 0 && car.routeWp.z < z - 1,
    'a cruiser follows the first bend of the known route around the wall');
  assert.deepEqual(getLastKnownPos(), { x: x + 28, z });
  clearWanted();
}

function checkCruiserDismount({ x, z }) {
  G.roadnet = null;
  G.colliders = buildColliderIndex([]);
  const cruiser = createVehicle('police', x, z, 0, { driver: 'pursuit', ctrlMode: 'external' });
  const car = createVehicle('sedan', x + 5.8, z);
  const p = G.player = { x: car.x, y: car.y, z, inVehicle: car, obj: new THREE.Group() };
  G.vehicles = [cruiser, car];
  raiseStars(1, p.x, p.z);
  updatePolice(DT);
  assert.ok(cruiser.handbrake && cruiser.throttle === 0, 'a one-star cruiser gives a stopped car room');
  car.vx = 6;
  updatePolice(DT);
  assert.ok(cruiser.throttle > 0 && !cruiser.handbrake, 'the cruiser follows a car that pulls away');

  p.inVehicle = null;
  p.x = x + 20;
  G.colliders = buildColliderIndex([{ x: x + 10, z, hw: 1, hd: 6, baseY: 0, h: 8 }]);
  raiseStars(2, cruiser.x, cruiser.z);
  updateWanted(DT);
  updatePolice(DT);
  const officers = G.npcs.filter((ped) => ped.isCop).length;
  assert.ok(officers > 0 && cruiser.crewOut && cruiser.handbrake && !cruiser.sirenOn);

  G.colliders = buildColliderIndex([]);
  G.time += 10;
  updatePolice(5);
  assert.ok(cruiser.handbrake && cruiser.throttle === 0 && !cruiser.sirenOn, 'the empty cruiser stays parked');
  assert.equal(G.npcs.length, officers, 'the same cruiser cannot deploy a second crew');
  assert.equal(G.bullets.length, 0, 'an empty cruiser cannot shoot');
  assert.ok(boardVehicle(p, cruiser, { silent: true }));
  assert.equal(G.npcs.length, officers, 'boarding an empty cruiser does not eject a driver');
  clearWanted();
  clearPursuit();
  removeVehicle(cruiser);
  removeVehicle(car);
}

function checkTrafficAndDispatch({ x, z }) {
  const loop = [[x - 80, z - 80], [x + 80, z - 80], [x + 80, z + 80], [x - 80, z + 80]];
  G.roadnet = buildRoadNetwork({ roads: loop.map((point, i) => ({
    id: i + 1, highway: 'residential', centerline: [point, loop[(i + 1) % loop.length]],
  })) });
  G.player = { x, z, y: 0.02, angle: Math.PI / 2, inVehicle: null };
  const trafficCount = () => G.vehicles.filter((v) => v.driver === 'ai').length;
  const before = G.vehicles.length;
  spawnTraffic(4, 2);
  assert.ok(trafficCount() > 0 && G.vehicles.length - before <= 2, 'traffic and parked cars share the refill limit');
  for (let i = 0; i < 4; i++) spawnTraffic(4, 2);
  assert.equal(trafficCount(), 4, 'spawning tops up to the requested population');
  spawnTraffic(2);
  assert.equal(trafficCount(), 3, 'surplus traffic leaves gradually');
  spawnTraffic(2);
  assert.equal(trafficCount(), 2);
  for (const v of [...G.vehicles]) removeVehicle(v);

  const lane = G.roadnet.lanes[0];
  const ux = Math.cos(lane.angle), uz = Math.sin(lane.angle);
  const fx = lane.ax + 25 * ux, fz = lane.az + 25 * uz;
  const drive = (leadLane) => {
    const follower = createVehicle('sedan', fx, fz, lane.angle, { driver: 'ai', speed: 13, vx: 13 * ux, vz: 13 * uz });
    const lead = createVehicle('sedan', fx + 12 * ux, fz + 12 * uz, lane.angle, { driver: 'ai', y: follower.y + 4 });
    follower.lane = lane;
    lead.lane = leadLane;
    G.vehicles = [follower, lead];
    updateVehicle(follower, DT, { lod: false });
    const brake = follower.brake;
    removeVehicle(lead);
    removeVehicle(follower);
    return brake;
  };
  assert.ok(drive(lane) > 0, 'a following car brakes for a higher vehicle on the same slope');
  assert.equal(drive(null), 0, 'the car keeps driving past a vehicle four meters above its lane');

  G.city = {};
  raiseStars(1, x, z);
  updateWanted(DT);
  updatePolice(2);
  const unit = G.vehicles.find((v) => v.driver === 'pursuit');
  assert.ok(unit, 'dispatch finds a valid street outside the immediate area');
  const dispatchLane = G.roadnet.laneFor(unit.x, unit.z, unit.angle, null, true);
  assert.ok(dispatchLane.dist < 0.01, 'the new cruiser spawns on a lane');
  clearWanted();
  clearPursuit();
  G.city = null;
}

function checkArrest({ x, z }) {
  const p = G.player = { x, z, y: 0.02, vx: 0, vz: 0, health: 100, alive: true, inVehicle: null };
  const cruiser = createVehicle('police', x - 5, z, 0, { driver: 'pursuit', ctrlMode: 'external' });
  G.vehicles = [cruiser];
  G.mode = 'play';
  G.timeOfDay = 12;
  raiseStars(1, x, z);
  const arrests = [];
  const idle = () => {};
  const sim = createSimulation(G, {
    updateEnvironment: () => 0, updateAtmosphere: idle, updatePlayer: idle,
    updateBullets: idle, updateEffects: idle, updatePeds: idle, despawnFarPeds: idle,
    maintainPedDensity: idle, updatePickups: idle, spawnTraffic: idle, updateVehicle: idle,
    resolveVehicleCollisions: idle, despawnFarVehicles: idle, updatePolice: idle,
    updateStreetMarkers: idle, updateStreetCash: idle, updatePaint: idle, checkPedImpacts: idle,
    updateWanted, dispatchWanted: idle, updateJobs: idle, updateMission: idle, policeCanSeePlayer,
    arrest: (line) => arrests.push(line),
  });
  const advance = (frames) => { for (let i = 0; i < frames; i++) sim.step(DT); };
  advance(100);
  assert.equal(arrests.length, 0, 'one-star arrest requires sustained contact');
  p.vx = 2;
  advance(1);
  p.vx = 0;
  advance(119);
  assert.equal(arrests.length, 0, 'player movement resets the arrest hold');
  advance(2);
  assert.deepEqual(arrests, ['巡警下了车，把你铐了起来。']);
  clearWanted();
  removeVehicle(cruiser);
}

export function checkStreetAI() {
  const { cx, cy } = worldToCell(START_WORLD.x, START_WORLD.z);
  const center = cellToWorld(cx, cy);
  const road = new Uint8Array(MAP_W * MAP_H);
  for (let i = -2; i <= 2; i++) {
    road[(cy + i) * MAP_W + cx] = 1;
    road[cy * MAP_W + cx + i] = 1;
  }
  G.map = { road, cells: new Uint8Array(road.length).fill(CELL_LAND), height: new Float32Array(road.length) };
  G.scene = new THREE.Scene();
  G.city = null;
  G.roadnet = null;
  G.colliders = buildColliderIndex([]);
  G.camera = null;
  G.weather = { kind: 'clear' };
  G.npcs = [];
  G.vehicles = [];
  G.explosions = [];
  G.bullets = [];
  G.time = 0;
  G.player = { x: center.x + 50, z: center.z + 50, speed: 0, inVehicle: null };
  const from = getSidewalks().grid.get(cy * MAP_W + cx).find((n) => n.sx === 1 && n.sz === -1);
  const to = from.links.find((edge) => edge.cross && edge.n.sx === 1).n;
  checkCrossings(from, to);
  checkPedReactions(center);
  checkSightAndWitnesses(center);
  checkCruiserRoute(center);
  checkCruiserDismount(center);
  checkTrafficAndDispatch(center);
  checkArrest(center);
  const closerOnAnotherDeck = { x: G.player.x + 1, z: G.player.z, y: G.player.y + 5, speed: 0 };
  const reachable = { x: G.player.x + 3, z: G.player.z, y: G.player.y, speed: 0 };
  assert.equal(findStealableVehicle(G.player, [closerOnAnotherDeck, reachable]), reachable);
  console.log('PASS street AI: crossings, reaction to threats, dead ends, layered traffic, pursuit, arrest, vehicle entry');
}
