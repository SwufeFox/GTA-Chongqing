import assert from 'node:assert/strict';
import * as THREE from '../vendor/three.module.js';
import { MAP_W, MAP_H, CELL_LAND, START_WORLD, cellToWorld } from './mapdata.js';
import { G, buildColliderIndex, worldToCell } from './state.js';
import { BAND, getSidewalks } from './world/sidewalks.js';
import { ASPHALT_HALF } from './world/streets.js';
import { buildRoadNetwork } from './world/roadnet.js';
import { disposePed, spawnPed, updatePeds } from './npc.js';
import { updatePolice } from './police.js';
import { clearWanted, getLastKnownPos, isPlayerSeen, policeCanSeePlayer, raiseStars, reportCrime, updateWanted } from './wanted.js';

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
  checkSightAndWitnesses(center);
  checkCruiserRoute(center);
  console.log('PASS street AI: safe crossing entry, reroute, hurry, covered pursuit and delayed witnesses');
}
