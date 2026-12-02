import * as THREE from '../../vendor/three.module.js';

const DETAIL_SIZE = 128;

function hash(x, y, seed) {
  let n = Math.imul(x ^ seed, 0x9e3779b1) ^ Math.imul(y + seed, 0x85ebca77);
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d);
  return ((n ^ (n >>> 15)) >>> 0) / 0xffffffff;
}

function tileNoise(u, v, cells, seed) {
  const x = Math.floor(u * cells), y = Math.floor(v * cells);
  const nextX = (x + 1) % cells, nextY = (y + 1) % cells;
  const fx = u * cells - x, fy = v * cells - y;
  const tx = fx * fx * (3 - 2 * fx), ty = fy * fy * (3 - 2 * fy);
  const top = THREE.MathUtils.lerp(hash(x, y, seed), hash(nextX, y, seed), tx);
  const bottom = THREE.MathUtils.lerp(hash(x, nextY, seed), hash(nextX, nextY, seed), tx);
  return THREE.MathUtils.lerp(top, bottom, ty);
}

function createDetailTexture() {
  const data = new Uint8Array(DETAIL_SIZE * DETAIL_SIZE * 4);
  for (let y = 0; y < DETAIL_SIZE; y++) {
    for (let x = 0; x < DETAIL_SIZE; x++) {
      const u = (x + 0.5) / DETAIL_SIZE, v = (y + 0.5) / DETAIL_SIZE;
      const i = (y * DETAIL_SIZE + x) * 4;
      const patches = 0.66 * tileNoise(u, v, 8, 17) +
        0.24 * tileNoise(u, v, 19, 31) + 0.10 * tileNoise(u, v, 43, 73);
      const clumps = 0.65 * tileNoise(u, v, 29, 37) + 0.35 * tileNoise(u, v, 61, 53);
      data[i] = Math.round(255 * patches);
      data[i + 1] = Math.round(255 * clumps);
      data[i + 2] = Math.round(255 * hash(x, y, 97));
      data[i + 3] = Math.round(255 * tileNoise(u, v, 5, 59));
    }
  }
  const detail = new THREE.DataTexture(data, DETAIL_SIZE, DETAIL_SIZE);
  detail.name = 'Terrain detail';
  detail.wrapS = detail.wrapT = THREE.RepeatWrapping;
  detail.magFilter = THREE.LinearFilter;
  detail.minFilter = THREE.LinearMipmapLinearFilter;
  detail.generateMipmaps = true;
  detail.needsUpdate = true;
  return detail;
}

const terrainFragment = /* glsl */ `
  // Evaluate derivatives before branching, including where terrain meets paving.
  vec3 terrainDx = dFdx(vTerrainPosition);
  vec3 terrainDy = dFdy(vTerrainPosition);
  vec2 course = vTerrainUv / vec2(1.1, 0.46);
  vec2 courseFootprint = fwidth(course);
  if (vTerrainSurface.x > 0.0 && vViewPosition.z < 580.0) {
    const mat2 patchProjection = mat2(0.887, 0.461, -0.461, 0.887) / 187.0;
    const mat2 grainProjection = mat2(0.6, -0.8, 0.8, 0.6) / 13.7;
    vec4 patches = texture2DGradEXT(terrainDetail, patchProjection * vTerrainPosition.xz,
      patchProjection * terrainDx.xz, patchProjection * terrainDy.xz);
    vec4 grains = texture2DGradEXT(terrainDetail, grainProjection * vTerrainPosition.xz,
      grainProjection * terrainDx.xz, grainProjection * terrainDy.xz);

    float vegetation = vTerrainSurface.y;
    float rock = vTerrainSurface.z;
    float shore = vTerrainSurface.w;
    float grass = vegetation * smoothstep(0.34, 0.65, 0.72 * patches.r + 0.28 * grains.r);
    vec3 soilTint = vec3(1.13, 1.02, 0.90) * mix(0.82, 1.22, patches.r);
    vec3 grassTint = vec3(0.88, 1.13, 0.87) * mix(0.78, 1.22, grains.g);
    vec3 detailTint = mix(soilTint, grassTint, grass) * mix(0.79, 1.21, grains.b);

    if (rock > 0.0) {
      // Elevation along a gently tilted bed, stretched along its horizontal strike.
      const vec3 strike = vec3(0.033, 0.0, 0.023);
      const vec3 bedHeight = vec3(0.017, 0.23, -0.010);
      vec2 bedUv = vec2(dot(vTerrainPosition, strike), dot(vTerrainPosition, bedHeight));
      bedUv.y += 0.11 * (patches.a - 0.5) + 0.025 * (grains.r - 0.5);
      vec4 stone = texture2DGradEXT(terrainDetail, bedUv,
        vec2(dot(terrainDx, strike), dot(terrainDx, bedHeight)),
        vec2(dot(terrainDy, strike), dot(terrainDy, bedHeight)));
      float mineral = mix(stone.r, stone.a, 0.38);
      vec3 rockTint = mix(vec3(0.63, 0.56, 0.49), vec3(1.33, 1.30, 1.24), mineral);
      rockTint *= mix(0.68, 1.32, stone.g);
      detailTint = mix(detailTint, rockTint, rock);
    }

    float dampness = mix(0.82, 1.0, patches.r);
    vec3 siltTint = vec3(0.83, 0.81, 0.76) * dampness * mix(0.95, 1.05, grains.g);
    detailTint = mix(detailTint, siltTint, shore);
    float detail = vTerrainSurface.x * (1.0 - smoothstep(320.0, 580.0, vViewPosition.z));
    diffuseColor.rgb *= mix(vec3(1.0), detailTint, detail);
  } else if (vTerrainSurface.x == 0.0 && vTerrainSurface.z > 0.5 && max(courseFootprint.x, courseFootprint.y) < 0.32) {
    float row = floor(course.y);
    float block = course.x + mod(row, 2.0) * 0.5;
    vec2 seam = abs(fract(vec2(block, course.y) + 0.5) - 0.5);
    vec2 mortar = smoothstep(vec2(0.025), vec2(0.048) + courseFootprint, seam);
    float joint = 1.0 - min(mortar.x, mortar.y);
    float coursesVisible = 1.0 - smoothstep(0.08, 0.32, max(courseFootprint.x, courseFootprint.y));
    float aggregate = texture2D(terrainDetail, vec2(block * 0.28, course.y * 0.19)).g;
    vec3 stainedStone = mix(vec3(0.75, 0.81, 0.71), vec3(1.09, 1.08, 1.02), aggregate);
    diffuseColor.rgb *= stainedStone * (1.0 - 0.45 * joint * coursesVisible);
  }
`;

/** Ground meshes use an identity transform and a normalized Uint8 terrainSurface
 * attribute with [enabled, vegetation, rock, shore]. With terrain disabled, rock marks masonry.
 * Three r169's color chunk has already applied the base map and vertex colors.
 */
export function createTerrainMaterial(baseMap) {
  const material = new THREE.MeshLambertMaterial({ map: baseMap, vertexColors: true });
  const detail = createDetailTexture();
  material.addEventListener('dispose', () => detail.dispose());
  material.onBeforeCompile = (shader) => {
    shader.uniforms.terrainDetail = { value: detail };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec4 terrainSurface;
        varying vec4 vTerrainSurface;
        varying vec3 vTerrainPosition;
        varying vec2 vTerrainUv;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vTerrainSurface = terrainSurface;
        vTerrainPosition = position;
        vTerrainUv = uv;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D terrainDetail;
        varying vec4 vTerrainSurface;
        varying vec3 vTerrainPosition;
        varying vec2 vTerrainUv;`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${terrainFragment}`);
  };
  return material;
}
