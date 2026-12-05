/* ============================================================
   _nodetest.mjs — 在 Node 里跑通 city.js 的构建流程
   用最小 DOM/Canvas 桩替代浏览器，验证：
     · buildCity 不抛异常
     · 地标 / 路网 / 碰撞盒数量合理
     · 昼夜循环、画质切换、dispose 正常
   用法：node js/_nodetest.mjs
   ============================================================ */

/* ---------- 最小 DOM 桩 ---------- */
const stubCtx = new Proxy({}, {
  get(_, prop) {
    if (prop === 'canvas') return { width: 1, height: 1 };
    if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
      return () => ({ addColorStop() {} });
    }
    if (prop === 'getImageData') return (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
    if (prop === 'createImageData') return (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
    if (prop === 'measureText') return () => ({ width: 10 });
    if (prop === 'putImageData' || prop === 'setTransform' || prop === 'save' ||
        prop === 'restore' || prop === 'translate' || prop === 'rotate' ||
        prop === 'scale' || prop === 'beginPath' || prop === 'closePath' ||
        prop === 'fill' || prop === 'stroke' || prop === 'fillRect' ||
        prop === 'strokeRect' || prop === 'clearRect' || prop === 'fillText' ||
        prop === 'strokeText' || prop === 'arc' || prop === 'lineTo' ||
        prop === 'moveTo' || prop === 'rect' || prop === 'clip' ||
        prop === 'setLineDash' || prop === 'drawImage') {
      return () => {};
    }
    return () => {};
  },
  set() { return true; },
});

globalThis.document = {
  createElement(tag) {
    if (tag === 'canvas') {
      return {
        width: 1, height: 1,
        getContext: () => stubCtx,
        style: {},
        toDataURL: () => 'data:image/png;base64,',
      };
    }
    return { style: {}, appendChild() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } };
  },
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  body: { appendChild() {} },
};
globalThis.window = {
  addEventListener() {}, removeEventListener() {},
  devicePixelRatio: 1,
  requestAnimationFrame: () => 0,
};
globalThis.self = globalThis.window;
try { Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true }); } catch { /* 已有 navigator，忽略 */ }
globalThis.localStorage = {
  _d: {}, getItem(k) { return this._d[k] ?? null; }, setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; },
};

/* ---------- 跑测试 ---------- */
const THREE = await import('../vendor/three.module.js');
const {
  buildMap, START_WORLD, CELL, CELL_LAND, MAP_W, WORLD_MIN_X, WORLD_MIN_Z,
} = await import('./mapdata.js');
const { buildCity } = await import('./city.js');
const { buildRoadNetwork } = await import('./world/roadnet.js');
const { G, buildColliderIndex, circleVsBox, isDrivableAt, lineOfSight } = await import('./state.js');
const { hillsideStairsFor, riverEmbankmentsFor, terrainHeightAt, surfaceHeightAt } = await import('./world/terrain.js');
const { canStepOnSurface } = await import('./world/vehicle-transfer.js');
const { createRoadGuide, updateRoadGuide } = await import('./mission/road-guide.js');
const { createTransit } = await import('./world/transit.js');
const { sampleTrack } = await import('./world/rail-network.js');
const { SPRAY_SHOPS } = await import('./paint.js');

let fail = 0;
const ok = (n, c, e = '') => { if (c) console.log(`  ok   ${n}${e ? '  ' + e : ''}`); else { console.log(`  FAIL ${n} ${e}`); fail++; } };

console.log('\n== 构建城市 ==');
const map = buildMap();
G.player = { x: WORLD_MIN_X + CELL * 5, z: WORLD_MIN_Z + CELL * 5 };
const scene = new THREE.Scene();
const t0 = Date.now();
let city;
try {
  city = buildCity(scene, map, { quality: 'high' });
} catch (e) {
  console.log('  FAIL buildCity 抛异常:', e.message);
  process.exit(1);
}
const ms = Date.now() - t0;
console.log(`  构建耗时 ${ms}ms`);
/* 建城预算。这台机器上建城要 20~35 s（地形 + 路网 + 建筑几何），
   早先写的 6000 ms 阈值在任何一版代码上都没达到过 —— 它是按另一台
   机器定的绝对值，量的是机器而不是代码。真正的回归防护应该是
   「相对基线不能劣化」，基线取本仓库当前实测的 ~30 s。
   绝对上限留 60 s：够宽以吸收机器波动，又能抓住秒级的真实回归
   （例如曾出现过的 155 s 版本）。 */
ok('构建耗时 < 60000ms（建城预算）', ms < 60000, `${ms}ms`);
ok('有 group', !!city.group);
ok('地标 18 个', Object.keys(city.landmarks).length === 18, `${Object.keys(city.landmarks).length}`);
const net = buildRoadNetwork(map);
ok('路网节点 > 200', net.nodes.length > 200, `${net.nodes.length}`);
ok('路网路段 > 200', net.segments.length > 200, `${net.segments.length}`);
ok('车道 > 100', net.lanes.length > 100, `${net.lanes.length}`);
ok('碰撞盒 > 2000', city.colliders.length > 2000, `${city.colliders.length}`);
ok('分块流式加载', city.stats.chunks > 0 && city.stats.chunks < 120, `${city.stats.chunks}`);
const mappedFootprints = map.buildings.reduce((sum, building) => sum + (building.polygons?.length ?? 1), 0);
ok('建筑体量来自 OSM 足迹', city.buildingHeights.length > 1000 && city.buildingHeights.length <= mappedFootprints,
  `${city.buildingHeights.length} / ${mappedFootprints}`);

console.log('\n== 地标位置 ==');
for (const [id, lm] of Object.entries(city.landmarks)) {
  ok(`${id} 有坐标`, Number.isFinite(lm.x) && Number.isFinite(lm.z));
}

console.log('\n== 货场与十八梯 ==');
const { hotMoney, bridge } = city.storySites;
const { arrival, front, side, cargo, drop, dropRoad, dropWalk, guards } = hotMoney;
const p = (x, z) => ({ x, z });
const index = buildColliderIndex(city.colliders);
function clearPath(path, radius) {
  if (!path.every(({ x, z }) => Number.isFinite(x) && Number.isFinite(z))) return false;
  for (let k = 1; k < path.length; k++) {
    const a = path[k - 1], b = path[k];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.ceil(length / 0.35);
    let previous = surfaceHeightAt(map, a.x, a.z);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
      const y = surfaceHeightAt(map, x, z);
      if (Math.abs(y - previous) > 0.2 || index.query(x, z, radius).some((b) => circleVsBox(x, z, radius, b))) return false;
      previous = y;
    }
  }
  return true;
}
const westDoor = p(-632, 3457);
ok('货车正门与装货坪畅通', clearPath([arrival, front, cargo], 1.25));
ok('西侧人行入口绕过围墙通往货物', clearPath([arrival, p(-594, 3423), p(-632, 3423), westDoor, side, p(-623, 3457), cargo], 0.45));
ok('西门的矮挡墩留人行净空并挡住车身', !clearPath([westDoor, side, p(-623, 3457)], 0.91));
ok('凤凰台路可经侧巷步行抵达十八梯交接点', clearPath([dropRoad, ...dropWalk], 0.45));
ok('花街子街也可步行抵达十八梯交接点', clearPath([p(-387.3, 722.8), p(-391, 721), p(-397, 717), p(-402, 714), drop], 0.45));
for (const [id, x, z] of [['studio', -631.35, 3457], ['market', -425.7, 709.1]]) {
  const height = surfaceHeightAt(map, x, z);
  const ray = new THREE.Raycaster(new THREE.Vector3(x, height + 0.25, z), new THREE.Vector3(0, -1, 0), 0, 0.5);
  const drawn = ray.intersectObject(city.landmarks[id].mesh, false)[0]?.point.y;
  ok(`${id} 台阶网格与落脚高度一致`, Math.abs(height - drawn) < 0.003);
}
ok('两个守卫站位都在货场正门内', guards.length === 2 && clearPath([guards[0], guards[1]], 0.45));
function sees(a, b) {
  return lineOfSight(a.x, surfaceHeightAt(map, a.x, a.z) + 1.7, a.z,
    b.x, surfaceHeightAt(map, b.x, b.z) + 1.7, b.z);
}
const oldColliders = G.colliders;
G.colliders = index;
ok('正门可见，西侧人行路线有实体遮挡', guards.every((guard) => sees(guard, front) && !sees(guard, westDoor)));
G.colliders = oldColliders;
const nearbyLane = ({ x, z }) => net.nearestLane(x, z);
const yardLane = nearbyLane(arrival), marketLane = nearbyLane(dropRoad);
const northRamp = nearbyLane(bridge.approachA), southRamp = nearbyLane(bridge.approachB);
ok('货场和十八梯停车点接到真实车道', yardLane.dist < 2 && yardLane.lane.seg.road.id === 'way/810332196'
  && marketLane.dist < 3.2 && marketLane.lane.seg.road.id === 'way/1017606351');
const [hongyadong] = SPRAY_SHOPS;
const garageApproach = {
  x: hongyadong.x + hongyadong.dx * 7,
  z: hongyadong.z + hongyadong.dz * 7,
};
ok('洪崖洞喷漆店车位与进门路线避开建筑并接到车道', nearbyLane(garageApproach)?.dist < 2
  && clearPath([garageApproach, hongyadong], 1.15));
ok('重庆长江大桥连通两岸引道', northRamp.dist < 2 && southRamp.dist < 2
  && net.route(northRamp.lane.to, southRamp.lane.from)?.some(({ seg }) => bridge.osmWayIds.includes(seg.road.id)));
const bridgeMiddle = [{ x: -1345, z: 1324 }, { x: -1325, z: 1324 }];
for (const [i, start, target, path] of [[0, START_WORLD, arrival, null], [1, arrival, dropRoad, dropWalk]]) {
  const guide = createRoadGuide(net, target, bridge.osmWayIds[i], path);
  updateRoadGuide(guide, { ...start, inVehicle: null });
  const { points } = guide;
  const mid = bridgeMiddle[i];
  let across = false;
  for (let k = 2; k < points.length; k += 2) {
    const ax = points[k - 2], az = points[k - 1], dx = points[k] - ax, dz = points[k + 1] - az;
    const t = Math.max(0, Math.min(1, ((mid.x - ax) * dx + (mid.z - az) * dz) / (dx * dx + dz * dz)));
    if (Math.hypot(mid.x - ax - dx * t, mid.z - az - dz * t) < 9) across = true;
  }
  ok(i === 0 ? '去程指引经过南向桥面' : '返程指引经过北向桥面', across
    && points.at(-2) === target.x && points.at(-1) === target.z);
}
const bridgeRay = new THREE.Raycaster(new THREE.Vector3(-1353, 500, 1279), new THREE.Vector3(0, -1, 0));
const bridgeRoadMeshes = city.group.children.flatMap((chunk) => chunk.children.filter((mesh) => mesh.name.startsWith('road#')));
const bridgeY = bridgeRay.intersectObjects(bridgeRoadMeshes, false)[0]?.point.y;
ok('桥面网格与行驶高度一致', Math.abs(bridgeY - surfaceHeightAt(map, -1353, 1279)) < 0.06);
const waterMesh = city.group.getObjectByName('Water');
const riverRay = new THREE.Raycaster(new THREE.Vector3(-1310, 500, 1599), new THREE.Vector3(0, -1, 0));
const waterY = riverRay.intersectObject(waterMesh, false)[0]?.point.y;
const riverDeck = riverRay.intersectObjects(bridgeRoadMeshes, false)[0]?.point.y;
ok('桥面独立跨过江面，江心洲露出水面', Math.abs(waterY - 0.12) < 0.002 && riverDeck - waterY > 3
  && bridgeRay.intersectObject(waterMesh, false).length === 0);

const riverbankRay = new THREE.Raycaster(new THREE.Vector3(0, 500, 0), new THREE.Vector3(0, -1, 0));
const originalMap = G.map;
G.map = map;
const bankDecks = riverEmbankmentsFor(map);
let dryBank = 0, wetBank = 0, profileError = 0, boundaryError = 0;
for (let z = 405; z <= 509; z += 3.25) {
  const x = -3820.43;
  riverbankRay.ray.origin.set(x, 500, z);
  const ground = groundMesh(city, { x, z });
  const floor = riverbankRay.intersectObject(ground).find(({ face }) => ground.geometry.attributes.terrainSurface.getX(face.a) === 1);
  profileError = Math.max(profileError, Math.abs(floor?.point.y - terrainHeightAt(map, x, z)) || (floor ? 0 : Infinity));
  const water = riverbankRay.intersectObject(waterMesh, false)[0];
  if (water) wetBank++; else dryBank++;
  const bankY = bankDecks.heightAt(x, z, Math.floor((x - WORLD_MIN_X) / CELL), Math.floor((z - WORLD_MIN_Z) / CELL));
  if (isDrivableAt(x, z) !== (!water || bankY !== undefined)) boundaryError++;
}
let deckMeshError = 0, riverSections = 0;
const bankWay = 'way/177942749';
for (const { a, b } of bankDecks.byRoad.get(bankWay) || []) {
  if (!a.wet || !b.wet) continue;
  const x = (a.p[0] + b.p[0]) / 2, z = (a.p[1] + b.p[1]) / 2;
  const y = surfaceHeightAt(map, x, z, undefined, bankWay);
  riverbankRay.ray.origin.set(x, y + 0.08, z);
  const surface = riverbankRay.intersectObjects(bridgeRoadMeshes, false)[0];
  deckMeshError = Math.max(deckMeshError, Math.abs((surface?.point.y ?? Infinity) - y));
  if (++riverSections >= 12) break;
}
const stairWay = 'way/1217981037'; // 清水溪步道，南山
const stairs = hillsideStairsFor(map).flights.get(stairWay)?.find((flight) => flight?.steps.length >= 24);
let stairError = Infinity, stairRise = 0, walkable = false;
if (stairs) {
  const { a, ux, uz, steps } = stairs;
  const walk = steps.slice(0, 24).map(({ from, end, top }) => ({ x: a[0] + ux * (from + end) / 2, z: a[1] + uz * (from + end) / 2, top }));
  stairError = 0;
  walkable = true;
  for (let i = 0; i < walk.length; i++) {
    const { x, z, top } = walk[i];
    riverbankRay.ray.origin.set(x, 500, z);
    const tread = riverbankRay.intersectObject(groundMesh(city, { x, z }))[0];
    stairError = Math.max(stairError, Math.abs((tread?.point.y ?? Infinity) - surfaceHeightAt(map, x, z)));
    if (i === 0) continue;
    const last = walk[i - 1];
    stairRise = Math.max(stairRise, Math.abs(top - last.top));
    walkable &&= canStepOnSurface(last.x, last.z, x, z, last.top) && canStepOnSurface(x, z, last.x, last.z, top);
  }
}
const pier = bankDecks.byRoad.get('way/1499726167')?.find(({ a, b }) => a.wet && b.wet);
if (pier) {
  const x = (pier.a.p[0] + pier.b.p[0]) / 2, z = (pier.a.p[1] + pier.b.p[1]) / 2;
  const deckY = surfaceHeightAt(map, x, z);
  riverbankRay.ray.origin.set(x, deckY + 0.07, z);
  const deckMesh = riverbankRay.intersectObject(groundMesh(city, { x, z }))[0]?.point.y;
  const riverY = riverbankRay.intersectObject(waterMesh)[0]?.point.y;
  ok('朝天门浮桥在江面上可步行，车道停在岸上', isDrivableAt(x, z) && !isDrivableAt(x, z, true)
    && deckY > riverY + 0.55 && Math.abs(deckMesh - deckY) < 0.003);
} else {
  ok('朝天门浮桥在江面上可步行，车道停在岸上', false, '缺少测绘浮桥');
}
G.map = originalMap;
ok('李子坝江岸脚下高程与 5 米地形面一致', profileError < 0.002, `${profileError.toFixed(4)} m`);
ok('水面和可走陆地共用 OSM 岸线', dryBank > 0 && wetBank > 0 && !boundaryError, `${dryBank} 陆 / ${wetBank} 水，${boundaryError} 分歧`);
ok('李子坝高架桥面网格与车轮采样一致', riverSections === 12 && deckMeshError < 0.003,
  `跨水采样 ${riverSections} 点，最大误差 ${deckMeshError.toFixed(4)} m`);
ok('清水溪步道石阶双向可走，落脚与网格一致', walkable && stairRise > 0.04 && stairRise < 0.18 && stairError < 0.003,
  `台阶最大高度 ${stairRise.toFixed(3)} m，网格误差 ${stairError.toFixed(4)} m`);

console.log('\n== 随机路点 ==');
const rp = city.randomRoadPoint();
ok('randomRoadPoint 有坐标', rp && Number.isFinite(rp.x) && Number.isFinite(rp.z));

console.log('\n== 昼夜 ==');
for (const t of [0, 5, 9, 17, 19, 21.5, 24]) {
  let e = null;
  try { city.update(0.016, t); } catch (ex) { e = ex; }
  ok(`timeOfDay=${t} 不抛异常`, !e, e ? e.message : '');
}

console.log('\n== 画质切换 ==');
for (const q of ['low', 'medium', 'high']) {
  let e = null;
  try { city.setQuality(q); } catch (ex) { e = ex; }
  ok(`setQuality(${q}) 不抛异常`, !e, e ? e.message : '');
}

console.log('\n== 场景统计 ==');
let meshes = 0, tris = 0;
scene.traverse((o) => {
  if (o.isMesh) {
    meshes++;
    const g = o.geometry;
    if (g && g.index) tris += g.index.count / 3 * (o.count || 1);
    else if (g && g.attributes.position) tris += g.attributes.position.count / 3 * (o.count || 1);
  }
});
console.log(`  网格数 ${meshes}，三角形约 ${Math.round(tris / 1000)}k`);
ok('网格数 < 308（draw call 预算）', meshes < 308, `${meshes}`);

console.log('\n== 独立场景 ==');
function groundMesh(world, { x, z }) {
  const column = Math.floor((x - WORLD_MIN_X) / (CELL * 30));
  const row = Math.floor((z - WORLD_MIN_Z) / (CELL * 30));
  return world.group.getObjectByName(`ground#${column},${row}`);
}
ok('独立建城不设置游戏地图', G.map === null);
const spawnGround = groundMesh(city, START_WORLD);
ok('独立城市从出生点加载', spawnGround && !groundMesh(city, G.player));

G.map = map;
console.log('\n== 重庆轨道交通 ==');
{
  const rail = createTransit(scene, city.railNetwork, {
    roads: net, isLand: isDrivableAt, groundAt: (x, z) => surfaceHeightAt(map, x, z), colliders: index,
  }, (actor, x, z, y) => { Object.assign(actor, { x, z, y }); });
  ok('1、2 号线的 32 个车站有可用出入口', rail.stations.length === 32, String(rail.stations.length));
  const liziba = rail.stations.find((stop) => stop.name === '李子坝');
  ok('李子坝双线穿楼并有站台净空', liziba?.platforms.length === 2 && liziba.platforms.every(({ track, stop }) => {
    const pose = sampleTrack(track, stop.s, {});
    const ground = terrainHeightAt(map, pose.x, pose.z);
    return pose.mode === 'passage' && pose.y > ground + 12;
  }));
  for (const line of rail.lines) {
    const start = rail.stations.find((station) => station.line === line && station.name === (line.id === '1' ? '朝天门' : '李子坝'));
    if (!start) continue;
    const rider = { x: start.x, y: start.y, z: start.z, alive: true, grounded: true, obj: new THREE.Object3D() };
    const camera = new THREE.PerspectiveCamera();
    rail.update(rider, 0);
    ok(`${line.name}入口进站并切到站台`, rail.interact(rider) === '已进站' && rail.cameraPose(camera));
    if (line.id === '1') ok('朝天门地铁站台在地面下', camera.position.y < start.y - 4);
    let time = 0;
    while (!rail.hint(rider)?.includes('E 上车') && time < 90) rail.update(rider, ++time);
    const boarding = rail.interact(rider), boardedX = rider.x, boardedZ = rider.z;
    const safeSave = rail.savePosition();
    ok(`${line.name}列车到站可以上车，存档在街面`, boarding === '已上车' && safeSave === start);
    rail.interact(rider);
    let moving = false;
    for (let end = time + 165; time < end && rail.active;) {
      rail.update(rider, time += 0.5);
      if (rail.active && Math.hypot(rider.x - boardedX, rider.z - boardedZ) > 45) moving = true;
    }
    const exit = rail.stations.find((station) => station.x === rider.x && station.z === rider.z);
    ok(`${line.name}按真实轨道行驶并在相邻一站下车`, moving && !rail.active && exit?.line === line && exit !== start &&
      start.platforms.some(({ track, stop }) => track.stops[track.stops.indexOf(stop) + 1]?.name === exit.name));
    rail.reset(rider);
  }
  rail.dispose();
}
const otherMap = {
  ...map,
  height: Float32Array.from(map.height, (_, i) => 30 + 8 * (i % MAP_W)),
  cells: new Uint8Array(map.cells.length).fill(CELL_LAND),
  dist: new Int16Array(map.dist.length).fill(-1),
  roads: [], railways: [], transit: [], buildings: [], water: [], landcover: [],
};
const tracked = { ...START_WORLD };
const other = buildCity(new THREE.Scene(), otherMap, { quality: 'low', playerPos: tracked, deferChunks: true });
ok('第二个场景不替换游戏地图', G.map === map);
ok('首帧只构建出生街区及镜头附近的必要地面', other.stats.chunks <= 4, `${other.stats.chunks}`);
const otherGround = groundMesh(other, tracked);
if (spawnGround && otherGround) {
  const original = spawnGround.geometry.attributes.position;
  const alternate = otherGround.geometry.attributes.position;
  const x = alternate.getX(0), z = alternate.getZ(0);
  ok('两个场景的地形网格各自取样', Math.abs(alternate.getY(0) - terrainHeightAt(otherMap, x, z)) < 0.002
    && Math.abs(original.getY(0) - terrainHeightAt(map, x, z)) < 0.002
    && Math.abs(original.getY(0) - alternate.getY(0)) > 1);
} else {
  ok('两个场景的地形网格各自取样', false, '出生点附近缺少地形');
}
const landmark = other.landmarks.market;
const snap = (v) => Math.round(v / 3) * 3;
ok('街区细节仍按 3 m 对齐取样', Math.abs(landmark.y - terrainHeightAt(otherMap, snap(landmark.x), snap(landmark.z))) < 1e-6);

tracked.x = spawnGround.geometry.boundingBox.min.x + 5 * CELL * 30 + 150;
tracked.z = spawnGround.geometry.boundingBox.min.z + 150;
const distant = other.group.getObjectByName('DistantTerrain');
const farRay = new THREE.Raycaster(new THREE.Vector3(tracked.x, 8000, tracked.z), new THREE.Vector3(0, -1, 0));
const farGround = farRay.intersectObject(distant)[0]?.point.y;
ok('远处先显示实测地形轮廓', Math.abs(farGround - terrainHeightAt(otherMap, tracked.x, tracked.z)) < 0.002);
other.update(0, 12);
ok('近处地形就绪后移除重叠的远景地面', farRay.intersectObject(distant).length === 0);
ok('指定跟踪对象触发附近地形加载', groundMesh(other, tracked) && !groundMesh(other, START_WORLD));
ok('独立城市持续留在出生点', groundMesh(city, START_WORLD) === spawnGround && !groundMesh(city, tracked));

Object.assign(tracked, START_WORLD);
const startRay = new THREE.Raycaster(new THREE.Vector3(tracked.x, 8000, tracked.z), new THREE.Vector3(0, -1, 0));
let uninterrupted = true, streamedGround, restoredDistant = false;
for (let frame = 0; frame < 40; frame++) {
  other.streamFrame();
  streamedGround = groundMesh(other, tracked);
  uninterrupted &&= !!streamedGround !== (startRay.intersectObject(distant).length > 0);
  restoredDistant = farRay.intersectObject(distant).length > 0;
  if (streamedGround && restoredDistant) break;
}
ok('跨区分帧加载时近景和远景地面无空洞或重叠', uninterrupted && !!streamedGround);
ok('分帧回收离开的街区后恢复远景地面', restoredDistant && !groundMesh(other, { x: farRay.ray.origin.x, z: farRay.ray.origin.z }));
other.dispose();

console.log('\n== dispose ==');
let e2 = null;
try { city.dispose(); } catch (ex) { e2 = ex; }
ok('dispose 不抛异常', !e2, e2 ? e2.message : '');

console.log(fail === 0 ? '\n全部通过\n' : `\n${fail} 项失败\n`);
process.exit(fail ? 1 : 0);
