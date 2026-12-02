import { Box3, Frustum, Matrix4 } from '../../vendor/three.module.js';

const INDICES_PER_RANGE = 128 * 3;
const BOUNDS_PER_RANGE = 6;
const EDGE_MARGIN = 0.02;

// Keep the original index order. Bounding contiguous ranges lets a draw skip
// its offscreen prefix and suffix without uploading indices or adding draws.
export function* buildIndexBounds(geometry, includeSmall = false) {
  const { array: indices, count } = geometry.index;
  if (!count || (count <= INDICES_PER_RANGE && !includeSmall)) return null;

  const positions = geometry.attributes.position.array;
  const rangeCount = Math.ceil(count / INDICES_PER_RANGE);
  const bounds = new Float32Array(rangeCount * BOUNDS_PER_RANGE);
  for (let range = 0; range < rangeCount; range++) {
    const start = range * INDICES_PER_RANGE;
    const end = Math.min(start + INDICES_PER_RANGE, count);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = start; i < end; i++) {
      const offset = indices[i] * 3;
      const x = positions[offset], y = positions[offset + 1], z = positions[offset + 2];
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    const offset = range * BOUNDS_PER_RANGE;
    // Allow for GPU float rounding at a clip plane.
    bounds[offset] = minX - EDGE_MARGIN;
    bounds[offset + 1] = minY - EDGE_MARGIN;
    bounds[offset + 2] = minZ - EDGE_MARGIN;
    bounds[offset + 3] = maxX + EDGE_MARGIN;
    bounds[offset + 4] = maxY + EDGE_MARGIN;
    bounds[offset + 5] = maxZ + EDGE_MARGIN;
    if ((range & 31) === 31) yield;
  }
  return bounds;
}

export function createChunkCuller() {
  const frustum = new Frustum(), localFrustum = new Frustum();
  const projectionView = new Matrix4(), projection = new Matrix4(), view = new Matrix4();
  const localProjection = new Matrix4(), identity = new Matrix4();
  const box = new Box3();
  let viewVersion = 0;

  function intersects(bounds, range, clip, transform, distanceSquared, x, z) {
    const i = range * BOUNDS_PER_RANGE;
    box.min.fromArray(bounds, i);
    box.max.fromArray(bounds, i + 3);
    if (!clip.intersectsBox(box)) return false;
    if (!distanceSquared) return true;
    if (transform) box.applyMatrix4(transform);
    const dx = Math.max(box.min.x - x, x - box.max.x, 0);
    const dz = Math.max(box.min.z - z, z - box.max.z, 0);
    return dx * dx + dz * dz <= distanceSquared;
  }

  return function cullChunkMesh(mesh, bounds, viewDistance = 0) {
    const { geometry } = mesh;
    const rangeCount = bounds.length / BOUNDS_PER_RANGE;
    const viewDistanceSquared = viewDistance * viewDistance;
    let lastView = -1, lastDistance = 0, firstIndex = 0, endIndex = geometry.index.count;
    let savedStart = 0, savedCount = Infinity;

    function trim(camera, distanceSquared) {
      if (!viewVersion || !projection.equals(camera.projectionMatrix) || !view.equals(camera.matrixWorldInverse)) {
        projection.copy(camera.projectionMatrix);
        view.copy(camera.matrixWorldInverse);
        frustum.setFromProjectionMatrix(projectionView.multiplyMatrices(projection, view));
        viewVersion++;
      }
      const worldSpace = mesh.matrixWorld.equals(identity);
      if (!worldSpace || lastView !== viewVersion || lastDistance !== distanceSquared) {
        const transform = worldSpace ? null : mesh.matrixWorld;
        const clip = worldSpace ? frustum
          : localFrustum.setFromProjectionMatrix(localProjection.multiplyMatrices(projectionView, transform));
        const x = camera.matrixWorld.elements[12], z = camera.matrixWorld.elements[14];
        let first = 0, last = rangeCount;
        while (first < last && !intersects(bounds, first, clip, transform, distanceSquared, x, z)) first++;
        while (last > first && !intersects(bounds, last - 1, clip, transform, distanceSquared, x, z)) last--;
        firstIndex = first * INDICES_PER_RANGE;
        endIndex = Math.min(geometry.index.count, last * INDICES_PER_RANGE);
        lastView = worldSpace ? viewVersion : -1;
        lastDistance = distanceSquared;
      }
      savedStart = geometry.drawRange.start;
      savedCount = geometry.drawRange.count;
      const start = Math.max(savedStart, firstIndex);
      geometry.setDrawRange(start, Math.max(0, Math.min(endIndex, savedStart + savedCount) - start));
    }

    mesh.onBeforeRender = (_renderer, _scene, camera) => trim(camera, viewDistanceSquared);
    mesh.onBeforeShadow = (_renderer, _object, _camera, shadowCamera) => trim(shadowCamera, 0);
    mesh.onAfterRender = mesh.onAfterShadow = () => geometry.setDrawRange(savedStart, savedCount);
  };
}
