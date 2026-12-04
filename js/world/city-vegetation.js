import * as THREE from '../../vendor/three.module.js';
import { makeRng } from '../core.js';

const TREE_FORMS = [
  { height: 8.2, spread: 4.25, fork: 0.33, fan: 1, bark: 0.27, sprite: 4 }, // 黄葛树
  { height: 9.2, spread: 3.45, fork: 0.37, fan: 0.85, bark: 0.24, sprite: 5 }, // 香樟
  { height: 10.8, spread: 3.15, fork: 0.44, fan: 0.76, bark: 0.19, sprite: 6 }, // 山坡杂木
];
const TREE_LODS = ['near', 'mid', 'far'];
const TREE_RANGE = { low: [57, 253, 1520], medium: [105, 430, 2350], high: [148, 540, 3050] };
const TREE_EXTENT = 18; // includes the tallest crown and shader displacement
const VIEW_TRAVEL = 6;
const VIEW_TURN = Math.PI / 45;
const VIEW_TURN_DOT = Math.cos(VIEW_TURN * 0.5);
const VIEW_ROTATION_MARGIN = 2 * Math.sin(VIEW_TURN * 0.5);
const ROTATION = Array.from({ length: 256 }, (_, i) => [Math.cos(i * Math.PI / 128), Math.sin(i * Math.PI / 128)]);
const WIND_GLSL = /* glsl */ `
  #ifdef USE_INSTANCING
    vec2 root = instanceMatrix[3].xz;
    float gust = sin(vegetationTime * 1.1 + root.x * 0.38 + root.y * 0.21);
    float flutter = sin(vegetationTime * 2.4 + position.y * 2.9 + root.y * 0.44);
    transformed.x += leafFlex * (gust * 0.10 + flutter * 0.035);
    transformed.z += leafFlex * (gust * 0.065 - flutter * 0.03);
  #endif
`;

function atlasUv(tile, x, y) {
  return [(tile % 4 + 0.012 + x * 0.976) / 4, (1 - (tile >> 2) + 0.012 + y * 0.976) / 2];
}

function fallbackAtlas() {
  const side = 32, width = 4 * side, height = 2 * side;
  const data = new Uint8Array(width * height * 4);
  const rng = makeRng(11607);
  for (let tile = 0; tile < 8; tile++) {
    const x0 = tile % 4 * side, y0 = (1 - (tile >> 2)) * side;
    const leaves = Array.from({ length: tile < 4 ? 14 : 29 }, () => {
      const a = rng() * 2 * Math.PI, radius = 0.68 * Math.sqrt(rng());
      return [Math.cos(a) * radius, Math.sin(a) * radius, 0.10 + rng() * 0.14, 0.08 + rng() * 0.10];
    });
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const i = ((y0 + y) * width + x0 + x) * 4;
        if (tile === 7) {
          const bark = 73 + 17 * Math.sin(x * 1.4 + Math.sin(y * 0.6)) + rng() * 19;
          data.set([bark, bark * 0.89, bark * 0.73, 255], i);
        } else {
          const u = (x + 0.5) / side * 2 - 1, v = (y + 0.5) / side * 2 - 1;
          const leaf = leaves.find(([lx, ly, rx, ry]) => ((u - lx) / rx) ** 2 + ((v - ly) / ry) ** 2 < 1);
          const green = 72 + rng() * 34 + v * 9;
          data.set([green * 0.72, green, green * 0.45, leaf ? 255 : 0], i);
        }
      }
    }
  }
  const tex = new THREE.DataTexture(data, width, height);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function treeGeometry(form, kind, lod) {
  const close = lod === 0;
  const rng = makeRng(0xb8de7 + kind * 163);
  const position = [], normal = [], uv = [], color = [], flex = [], index = [];
  const put = (p, n, tile, u, v, shade, wind = 0) => {
    const at = position.length / 3;
    position.push(p.x, p.y, p.z);
    normal.push(n.x, n.y, n.z);
    uv.push(...atlasUv(tile, u, v));
    color.push(shade, shade, shade);
    flex.push(wind);
    return at;
  };
  const up = new THREE.Vector3(0, 1, 0), east = new THREE.Vector3(1, 0, 0);
  const point = (x, y, z) => new THREE.Vector3(x, y, z);
  function branch(a, b, radiusA, radiusB, sides) {
    const axis = b.clone().sub(a).normalize();
    const tangent = new THREE.Vector3().crossVectors(axis, Math.abs(axis.y) > 0.9 ? east : up).normalize();
    const bitangent = new THREE.Vector3().crossVectors(axis, tangent);
    const root = position.length / 3;
    for (let i = 0; i <= sides; i++) {
      const angle = i / sides * 2 * Math.PI;
      const radial = tangent.clone().multiplyScalar(Math.cos(angle)).addScaledVector(bitangent, Math.sin(angle));
      const shade = 0.71 + 0.19 * Math.cos(angle + 0.7);
      put(a.clone().addScaledVector(radial, radiusA), radial, 7, i / sides, 0.04, shade);
      put(b.clone().addScaledVector(radial, radiusB), radial, 7, i / sides, 0.96, shade);
      if (i) {
        const next = root + i * 2, prev = next - 2;
        index.push(prev, next, prev + 1, prev + 1, next, next + 1);
      }
    }
  }

  function leafCard(center, angle, slope, width, height, tile, shade) {
    const right = point(Math.cos(angle) * width * 0.5, 0, Math.sin(angle) * width * 0.5);
    const rise = point(-Math.sin(angle) * Math.sin(slope), Math.cos(slope), Math.cos(angle) * Math.sin(slope)).multiplyScalar(height * 0.5);
    const outward = point(center.x * 0.12 - Math.sin(angle) * 0.25, 1, center.z * 0.12 + Math.cos(angle) * 0.25).normalize();
    const a = put(center.clone().sub(right).sub(rise), outward, tile, 0, 0, shade * 0.76, 0.48);
    put(center.clone().add(right).sub(rise), outward, tile, 1, 0, shade * 0.8, 0.53);
    put(center.clone().add(right).add(rise), outward, tile, 1, 1, shade, 1);
    put(center.clone().sub(right).add(rise), outward, tile, 0, 1, shade * 0.95, 0.9);
    if (close) {
      put(center.clone().addScaledVector(outward, width * 0.085), outward, tile, 0.5, 0.5, shade * 0.96, 0.72);
      index.push(a, a + 1, a + 4, a + 1, a + 2, a + 4, a + 2, a + 3, a + 4, a + 3, a, a + 4);
    } else index.push(a, a + 1, a + 2, a, a + 2, a + 3);
  }

  const { height, spread, fork, fan, bark, sprite } = form;
  const root = point(0, -0.22, 0), split = point(0.16, height * fork, -0.18);
  const crown = point(-0.24, height * 0.78, 0.28);
  if (close) {
    const heel = point(-0.04, 0.69, 0.06);
    branch(root, heel, bark * 1.58, bark, 9);
    branch(heel, split, bark, bark * 0.77, 9);
    branch(split, crown, bark * 0.77, bark * 0.19, 8);
    for (let i = 0; i < 4; i++) {
      const angle = i * 1.54 + rng() * 0.5;
      const length = bark * (2 + rng() * 1.8);
      branch(heel, point(Math.sin(angle) * length, -0.24, Math.cos(angle) * length), bark * 0.59, 0.028, 4);
    }
  } else branch(root, crown, bark * 1.2, bark * 0.29, lod === 1 ? 4 : 3);

  if (lod === 2) {
    const center = point(0, height * 0.71, 0);
    const width = spread * (1.35 + 0.58 * fan);
    leafCard(center, 0, 0.12, width, height * 0.58, sprite, 0.91);
    leafCard(center, Math.PI / 2, -0.12, width, height * 0.56, sprite, 0.86);
  }
  for (let lobe = 0; lod < 2 && lobe < 6; lobe++) {
    const angle = lobe * 2.399963 + rng() * 0.51;
    const ring = lobe === 5 ? 0.12 : (0.45 + rng() * 0.25) * fan;
    const center = point(Math.cos(angle) * spread * ring, height * (lobe === 5 ? 0.91 : 0.60 + rng() * 0.29),
      Math.sin(angle) * spread * ring);
    if (close) {
      const elbow = split.clone().lerp(center, 0.57);
      elbow.y += 0.36;
      const radius = bark * (lobe === 5 ? 0.54 : 0.39);
      branch(split, elbow, radius, radius * 0.65, 6);
      branch(elbow, center, radius * 0.65, 0.028, 5);
      for (let spray = 0; spray < 8; spray++) {
        const turn = angle + (spray + rng() * 0.45) * 2.399963;
        const reach = spread * (0.07 + rng() * 0.36);
        const at = center.clone().add(point(Math.cos(turn) * reach, (rng() - 0.48) * spread * 0.48, Math.sin(turn) * reach));
        const size = spread * (0.40 + rng() * 0.24);
        if (spray < 2) branch(center.clone().lerp(elbow, 0.32), at, radius * 0.33, 0.012, 4);
        leafCard(at, turn, (rng() - 0.5) * 2.6, size, size * (0.76 + rng() * 0.29),
          (kind + spray + lobe) & 3, 0.65 + rng() * 0.32 + (lobe === 5 ? 0.06 : 0));
      }
    } else {
      const size = spread * (1.03 + rng() * 0.26);
      leafCard(center, angle, 0.27, size, size * 0.9, sprite, 0.79 + rng() * 0.16);
      leafCard(center, angle + 1.52, -0.64, size, size * 0.87, sprite, 0.80 + rng() * 0.16);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
  geo.setAttribute('leafFlex', new THREE.Float32BufferAttribute(flex, 1));
  geo.setIndex(index);
  return geo;
}

export function createCityVegetation(atlas) {
  const fallback = atlas ? null : fallbackAtlas();
  const map = atlas ?? fallback;
  const phase = { value: 0 };
  const options = { map, vertexColors: true, side: THREE.DoubleSide, alphaTest: 0.38 };
  const material = new THREE.MeshLambertMaterial(options);
  const distantMaterial = new THREE.MeshLambertMaterial(options);
  const depth = new THREE.MeshDepthMaterial({ map, depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide, alphaTest: 0.38 });
  for (const mat of [material, depth]) {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.vegetationTime = phase;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float leafFlex;\nuniform float vegetationTime;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${WIND_GLSL}`);
    };
  }
  const leafNormals = '#include <normal_fragment_begin>\nif (!gl_FrontFacing) normal = -normal;';
  distantMaterial.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_begin>', leafNormals);
  };
  const wind = material.onBeforeCompile;
  material.onBeforeCompile = (shader) => {
    wind(shader);
    distantMaterial.onBeforeCompile(shader);
  };

  const group = new THREE.Group();
  group.name = 'Trees';
  group.matrixAutoUpdate = false;
  const batches = [];
  for (let lod = 0; lod < TREE_LODS.length; lod++) {
    for (let kind = 0; kind < TREE_FORMS.length; kind++) {
      batches.push({ lod, kind, geo: treeGeometry(TREE_FORMS[kind], kind, lod), trees: [], visibleTrees: [], uploaded: [], mesh: null });
    }
  }
  const chunks = new Map(), matrix = new THREE.Matrix4(), tint = new THREE.Color();
  let dirty = true, lastX = Infinity, lastZ = Infinity, lastQuality;
  const activeChunks = [];
  let pending = null;
  let pendingShadow = false;

  const frustum = new THREE.Frustum();
  const viewPosition = new THREE.Vector3(), viewRotation = new THREE.Quaternion();
  const projection = new THREE.Matrix4(), clipMatrix = new THREE.Matrix4();
  let hasView = false;

  function updateView(camera) {
    if (!camera) {
      const changed = hasView;
      hasView = false;
      return changed;
    }
    if (hasView && projection.equals(camera.projectionMatrix) &&
        viewPosition.distanceToSquared(camera.position) <= VIEW_TRAVEL ** 2 &&
        Math.abs(viewRotation.dot(camera.quaternion)) >= VIEW_TURN_DOT) return false;

    camera.updateMatrixWorld();
    viewPosition.copy(camera.position);
    viewRotation.copy(camera.quaternion);
    projection.copy(camera.projectionMatrix);
    frustum.setFromProjectionMatrix(clipMatrix.multiplyMatrices(projection, camera.matrixWorldInverse));
    hasView = true;
    return true;
  }

  function inView({ x, y, z }) {
    // Allow for rotation and translation since the last cull. The distance
    // term bounds the plane's shift when its normal rotates by VIEW_TURN.
    const distance = Math.abs(x - viewPosition.x) + Math.abs(y - viewPosition.y) + Math.abs(z - viewPosition.z);
    const margin = TREE_EXTENT + VIEW_TRAVEL + VIEW_ROTATION_MARGIN * distance;
    for (const { normal, constant } of frustum.planes) {
      if (normal.x * x + normal.y * y + normal.z * z + constant < -margin) return false;
    }
    return true;
  }

  function updateRange(attribute, first, end) {
    const start = first * attribute.itemSize;
    const stop = end * attribute.itemSize;
    const pendingRange = attribute.updateRanges[0];
    if (pendingRange) {
      const low = Math.min(pendingRange.start, start);
      pendingRange.count = Math.max(pendingRange.start + pendingRange.count, stop) - low;
      pendingRange.start = low;
    } else {
      attribute.addUpdateRange(start, stop - start);
    }
    attribute.needsUpdate = true;
  }

  function publish(batch, trees, quality) {
    const { lod, kind, geo, uploaded } = batch;
    let mesh = batch.mesh;
    if (!trees.length) {
      if (!mesh?.visible) return undefined;
      mesh.count = 0;
      mesh.visible = false;
      uploaded.length = 0;
      return mesh.castShadow;
    }
    if (!mesh || mesh.instanceMatrix.count < trees.length) {
      if (mesh) {
        group.remove(mesh);
        mesh.dispose();
      }
      mesh = new THREE.InstancedMesh(geo, lod === 0 ? material : distantMaterial, Math.max(32, Math.ceil(trees.length * 1.35)));
      mesh.name = `Canopy#${kind}-${TREE_LODS[lod]}`;
      mesh.matrixAutoUpdate = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.customDepthMaterial = depth;
      mesh.receiveShadow = lod === 0;
      mesh.boundingSphere = new THREE.Sphere();
      group.add(mesh);
      batch.mesh = mesh;
      uploaded.length = 0;
    }
    const castShadow = lod === 0 && quality !== 'low';
    const shadowChanged = mesh.castShadow !== castShadow;
    mesh.castShadow = castShadow;
    let first = 0;
    while (first < trees.length && uploaded[first] === trees[first]) first++;
    if (first === trees.length && first === uploaded.length) return shadowChanged || undefined;

    mesh.visible = true;
    mesh.count = trees.length;
    let end = first;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < trees.length; i++) {
      const tree = trees[i], { x, y, z, hash } = tree;
      minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); maxZ = Math.max(maxZ, z);
      if (uploaded[i] === tree) continue;
      const width = 0.72 + ((hash >>> 5) & 31) * 0.021;
      const height = 0.72 + ((hash >>> 15) & 31) * 0.022;
      const [cos, sin] = ROTATION[hash & 255];
      const c = cos * width, s = sin * width;
      matrix.set(c, 0, s, x, 0, height, 0, y, -s, 0, c, z, 0, 0, 0, 1);
      mesh.setMatrixAt(i, matrix);
      const light = 0.77 + ((hash >>> 20) & 15) * 0.017;
      tint.setRGB(light * (0.94 + ((hash >>> 24) & 7) * 0.021), light, light * 0.94);
      mesh.setColorAt(i, tint);
      uploaded[i] = tree;
      end = i + 1;
    }
    uploaded.length = trees.length;
    mesh.boundingSphere.center.set((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
    mesh.boundingSphere.radius = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5 + TREE_EXTENT;
    if (end > first) {
      updateRange(mesh.instanceMatrix, first, end);
      updateRange(mesh.instanceColor, first, end);
    }
    return castShadow || shadowChanged;
  }

  function* refresh(x, z, quality, lodChanged) {
    let work = 0;
    if (lodChanged) {
      const [near, mid, far] = TREE_RANGE[quality] ?? TREE_RANGE.high;
      const nearSq = near ** 2, keptNearSq = (near + 11) ** 2;
      const midSq = mid ** 2, keptMidSq = (mid + 26) ** 2;
      const farSq = far ** 2;
      for (const batch of batches) batch.trees.length = 0;
      for (const chunk of chunks.values()) activeChunks.push(chunk);
      for (const { trees, minX, minZ, maxX, maxZ } of activeChunks) {
        const dx = Math.max(minX - x, x - maxX, 0), dz = Math.max(minZ - z, z - maxZ, 0);
        if (dx * dx + dz * dz > farSq) continue;
        for (const tree of trees) {
          if (++work % 192 === 0) yield;
          const d2 = (tree.x - x) ** 2 + (tree.z - z) ** 2;
          if (d2 > farSq) continue;
          tree.lod = d2 < (tree.lod === 0 ? keptNearSq : nearSq) ? 0
            : d2 < (tree.lod === 1 ? keptMidSq : midSq) ? 1 : 2;
          batches[tree.lod * TREE_FORMS.length + tree.kind].trees.push(tree);
        }
      }
      activeChunks.length = 0;
    }

    for (const batch of batches) {
      const { lod, visibleTrees } = batch;
      if (lod === 0 && !lodChanged) continue; // keep nearby shadow casters outside the view
      let trees = batch.trees;
      if (lod > 0 && hasView) {
        let count = 0;
        for (const tree of trees) {
          if (++work % 192 === 0) yield;
          if (inView(tree)) visibleTrees[count++] = tree;
        }
        visibleTrees.length = count;
        trees = visibleTrees;
      }
      // Publish each complete batch so the renderer never sees half-written instances.
      const shadowChanged = publish(batch, trees, quality);
      if (shadowChanged !== undefined) yield shadowChanged;
    }
  }

  function sync(x, z, quality, camera, deadline = Infinity) {
    if (deadline !== Infinity && performance.now() >= deadline) return undefined;
    if (pending && quality !== lastQuality) {
      pending = null;
      activeChunks.length = 0;
    }
    if (!pending) {
      const lodChanged = dirty || quality !== lastQuality || (x - lastX) ** 2 + (z - lastZ) ** 2 >= 64;
      const viewChanged = updateView(camera);
      if (!lodChanged && !viewChanged) return undefined;
      if (lodChanged) {
        dirty = false;
        lastX = x; lastZ = z; lastQuality = quality;
      }
      pending = refresh(x, z, quality, lodChanged);
    }
    let published = false;
    do {
      const { done, value } = pending.next();
      if (done) {
        pending = null;
        const shadowChanged = pendingShadow;
        pendingShadow = false;
        return shadowChanged || (published ? false : undefined);
      }
      if (value !== undefined) {
        published = true;
        pendingShadow ||= value;
        // Coalesce shadow updates for all batches in this refresh.
        if (deadline !== Infinity) return false;
      }
    } while (deadline === Infinity || performance.now() < deadline);
    return undefined;
  }

  return {
    group,
    sync,
    advance(dt) { phase.value = (phase.value + dt) % (20 * Math.PI); },
    setChunk(key, trees) {
      if (!trees.length) return;
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (const { x, z } of trees) {
        minX = Math.min(minX, x); minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x); maxZ = Math.max(maxZ, z);
      }
      chunks.set(key, { trees, minX, minZ, maxX, maxZ });
      dirty = true;
    },
    removeChunk(key) { if (chunks.delete(key)) dirty = true; },
    dispose() {
      group.removeFromParent();
      chunks.clear();
      pending = null;
      activeChunks.length = 0;
      for (const batch of batches) {
        batch.mesh?.dispose();
        batch.geo.dispose();
      }
      material.dispose();
      distantMaterial.dispose();
      depth.dispose();
      fallback?.dispose();
    },
  };
}
