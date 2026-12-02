import * as THREE from '../../vendor/three.module.js';
import { lerp } from '../core.js';
import { sampleTrack } from '../world/rail-network.js';

const STEP = 8;
const SEGMENTS = 38;
// Local section through a single track and its platform-side maintenance walk.
const SECTION = [[-3.1, -0.16], [-3.1, 2.7], [-2.2, 4.6], [0, 5.25], [2.7, 4.6], [3.5, 2.7], [3.5, -0.16]];
const CONCRETE = [0.067, 0.082, 0.092];
const BED = [0.031, 0.038, 0.041];
const STEEL = [0.16, 0.175, 0.19];
const LIGHT = [0.84, 0.94, 0.92];
const FULL_FACES = SECTION.length + 3;

export function createRailTunnel() {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(SEGMENTS * FULL_FACES * 12);
  const colors = new Float32Array(positions.length);
  const indices = new Uint16Array(SEGMENTS * FULL_FACES * 6);
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3).setUsage(THREE.DynamicDrawUsage));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  for (let i = 0; i < SEGMENTS * FULL_FACES; i++) {
    const a = i * 4, j = i * 6;
    indices[j] = a; indices[j + 1] = a + 1; indices[j + 2] = a + 2;
    indices[j + 3] = a; indices[j + 4] = a + 2; indices[j + 5] = a + 3;
  }
  const material = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'Rail tunnel';
  mesh.frustumCulled = false;
  mesh.visible = false;
  let lastStart, lastTrack, used;
  const a = {}, b = {};

  function vertex(pose, side, height, color, fade) {
    positions[used] = pose.x + pose.dz * side;
    positions[used + 1] = pose.y + height;
    positions[used + 2] = pose.z - pose.dx * side;
    colors[used] = color[0] * fade;
    colors[used + 1] = color[1] * fade;
    colors[used + 2] = color[2] * fade;
    used += 3;
  }

  function update(track, distance) {
    const start = Math.floor(distance / STEP) * STEP - 13 * STEP;
    if (start === lastStart && track === lastTrack) {
      mesh.visible = used > 0;
      return;
    }
    lastStart = start;
    lastTrack = track;
    used = 0;
    sampleTrack(track, start, a);
    for (let i = 0; i < SEGMENTS; i++) {
      sampleTrack(track, start + (i + 1) * STEP, b);
      if (a.mode === 'tunnel' || b.mode === 'tunnel') {
        const band = i % 3 === 0 ? 0.66 : 1;
        const midpoint = start + (i + 0.5) * STEP;
        const atPlatform = track.stops.some((stop) => Math.abs(stop.s - midpoint) < 33);
        for (let side = 0; side < SECTION.length; side++) {
          if (atPlatform && side !== SECTION.length - 1) continue;
          const [lx, ly] = SECTION[side], [rx, ry] = SECTION[(side + 1) % SECTION.length];
          const color = side === SECTION.length - 1 ? BED : CONCRETE;
          vertex(a, lx, ly, color, band); vertex(a, rx, ry, color, band);
          vertex(b, rx, ry, color, 0.77); vertex(b, lx, ly, color, 0.77);
        }
        for (const side of [-0.74, 0.74]) {
          vertex(a, side - 0.046, 0, STEEL, 0.78); vertex(a, side + 0.046, 0, STEEL, 0.78);
          vertex(b, side + 0.046, 0, STEEL, 1); vertex(b, side - 0.046, 0, STEEL, 1);
        }
        if ((Math.floor(start / STEP) + i) % 3 === 0) {
          const fixture = { x: lerp(a.x, b.x, 0.29), y: lerp(a.y, b.y, 0.29), z: lerp(a.z, b.z, 0.29), dx: a.dx, dz: a.dz };
          vertex(a, 2.36, 4.56, LIGHT, 1); vertex(a, 2.49, 4.56, LIGHT, 1);
          vertex(fixture, 2.49, 4.56, LIGHT, 1); vertex(fixture, 2.36, 4.56, LIGHT, 1);
        }
      }
      Object.assign(a, b);
    }
    geometry.setDrawRange(0, used / 2);
    geometry.attributes.position.needsUpdate = true;
    geometry.attributes.color.needsUpdate = true;
    mesh.visible = used > 0;
  }

  return { mesh, update, dispose() { geometry.dispose(); material.dispose(); } };
}
