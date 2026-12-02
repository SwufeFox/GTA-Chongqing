import { Box3, Frustum, Matrix4 } from '../../vendor/three.module.js';

const INDICES_PER_RANGE = 128 * 3;
const BOUNDS_PER_RANGE = 6;
const EDGE_MARGIN = 0.02;

// Keep the original index order. Bounding contiguous ranges lets a draw skip
// its offscreen prefix and suffix without uploading indices or adding draws.
export function* buildIndexBounds(geometry) {
  const { array: indices, count } = geometry.index;
  if (count <= INDICES_PER_RANGE) return null;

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

  function intersects(bounds, range, clip) {
    const i = range * BOUNDS_PER_RANGE;
    box.min.fromArray(bounds, i);
    box.max.fromArray(bounds, i + 3);
    return clip.intersectsBox(box);
  }

  return function cullChunkMesh(mesh, bounds) {
    const { geometry } = mesh;
    const rangeCount = bounds.length / BOUNDS_PER_RANGE;
    let lastView = -1, firstIndex = 0, endIndex = geometry.index.count;
    let savedStart = 0, savedCount = Infinity;

    function trim(camera) {
      if (!viewVersion || !projection.equals(camera.projectionMatrix) || !view.equals(camera.matrixWorldInverse)) {
        projection.copy(camera.projectionMatrix);
        view.copy(camera.matrixWorldInverse);
        frustum.setFromProjectionMatrix(projectionView.multiplyMatrices(projection, view));
        viewVersion++;
      }
      const worldSpace = mesh.matrixWorld.equals(identity);
      if (!worldSpace || lastView !== viewVersion) {
        const clip = worldSpace ? frustum
          : localFrustum.setFromProjectionMatrix(localProjection.multiplyMatrices(projectionView, mesh.matrixWorld));
        let first = 0, last = rangeCount;
        while (first < last && !intersects(bounds, first, clip)) first++;
        while (last > first && !intersects(bounds, last - 1, clip)) last--;
        firstIndex = first * INDICES_PER_RANGE;
        endIndex = Math.min(geometry.index.count, last * INDICES_PER_RANGE);
        lastView = worldSpace ? viewVersion : -1;
      }
      savedStart = geometry.drawRange.start;
      savedCount = geometry.drawRange.count;
      const start = Math.max(savedStart, firstIndex);
      geometry.setDrawRange(start, Math.max(0, Math.min(endIndex, savedStart + savedCount) - start));
    }

    mesh.onBeforeRender = (_renderer, _scene, camera) => trim(camera);
    mesh.onBeforeShadow = (_renderer, _object, _camera, shadowCamera) => trim(shadowCamera);
    mesh.onAfterRender = mesh.onAfterShadow = () => geometry.setDrawRange(savedStart, savedCount);
  };
}
