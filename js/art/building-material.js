import * as THREE from '../../vendor/three.module.js';
import { makeRng } from '../core.js';

export const FACADE = Object.freeze({ plaster: 0, apartment: 1, brick: 2, shop: 3, glass: 4, workshop: 5, plinth: 6, concreteRoof: 7, tileRoof: 8, metalRoof: 9 });
const TILE = 256;
const LAYERS = FACADE.metalRoof + 1;
const BAY = TILE / 4;
const STYLES = [
  { wall: '#b9b5a4', joint: '#a19d8f', frame: '#767e73', glass: '#53615a', opening: 35, band: '#a5a08d' },
  { wall: '#c9c3b2', joint: '#b0afa7', frame: '#778282', glass: '#50636b', opening: 40, band: '#999889' },
  { wall: '#ab8f7f', joint: '#bba79a', frame: '#796d5b', glass: '#516063', opening: 31, band: '#b4a293' },
  { wall: '#b6aaa2', joint: '#9b8f84', frame: '#606a6b', glass: '#485c64', opening: 47, band: '#958d83' },
  { wall: '#667a84', joint: '#5d7078', frame: '#727d7e', glass: '#48677a', opening: 57, band: '#7d8d95' },
  { wall: '#a2aba6', joint: '#87918d', frame: '#666c65', glass: '#5f6d68', opening: 39, band: '#8a918d' },
];

function openingLayout(spec, style, column, row) {
  if (style === FACADE.workshop && (row + column) % 3 > 0) return null;
  const glass = style === FACADE.glass;
  const width = spec.opening - (glass ? 0 : (column & 1) * 4);
  const top = glass ? 3 : style === FACADE.workshop ? 13 : 11;
  const height = glass ? 44 : style === FACADE.workshop ? 17 : 35 + (row % 2);
  const left = Math.floor((BAY - width) * 0.5);
  return { width: width / BAY, height: height / BAY, sill: 1 - (top + height) / BAY,
    center: (left + width / 2) / BAY, pixels: { left, top, width, height } };
}

const OPENINGS = STYLES.map((spec, style) => Array.from({ length: 16 }, (_, i) => openingLayout(spec, style, i % 4, i >> 2)));

export function facadeOpening(style, column, row) {
  return OPENINGS[style][row * 4 + column];
}

function wallBay(ctx, x, y, style, column, floor, rng, light) {
  const spec = STYLES[style];
  ctx.fillStyle = spec.wall;
  ctx.fillRect(x, y, BAY, BAY);
  const glass = style === FACADE.glass, brick = style === FACADE.brick;
  if (brick) {
    ctx.fillStyle = spec.joint;
    for (let row = 0; row < BAY; row += 6) {
      ctx.fillRect(x, y + row, BAY, 0.75);
      for (let at = (row % 12) * 1.1; at < BAY; at += 13.2) ctx.fillRect(x + at, y + row, 0.7, 6);
    }
  } else if (style === FACADE.apartment || style === FACADE.shop) {
    ctx.fillStyle = spec.joint;
    for (let row = 0; row < BAY; row += 7.5) ctx.fillRect(x, y + row, BAY, 0.72);
    for (let i = 0; i < BAY; i += 10) ctx.fillRect(x + i, y, 0.61, BAY);
  } else if (style === FACADE.workshop) {
    ctx.fillStyle = spec.joint;
    for (let i = 0; i < BAY; i += 5) ctx.fillRect(x + i, y, 1.2, BAY);
  }
  const streak = ctx.createLinearGradient(0, y, 0, y + BAY);
  streak.addColorStop(0, 'rgba(40,38,32,0.10)');
  streak.addColorStop(0.24, 'rgba(234,228,211,0.06)');
  streak.addColorStop(0.83, 'rgba(235,228,215,0.02)');
  streak.addColorStop(1, 'rgba(50,53,42,0.19)');
  ctx.fillStyle = streak;
  ctx.fillRect(x, y, BAY, BAY);
  ctx.fillStyle = spec.band;
  ctx.fillRect(x, y + BAY - (glass ? 10 : 4), BAY, glass ? 10 : 4);
  ctx.fillStyle = 'rgba(255,248,230,0.18)';
  ctx.fillRect(x, y + BAY - (glass ? 10 : 4), BAY, 1);
  const opening = facadeOpening(style, column, floor);
  if (!opening) return;
  const { left: offset, top: inset, width, height } = opening.pixels;
  const left = x + offset, top = y + inset;
  ctx.fillStyle = 'rgba(50,48,43,0.28)';
  ctx.fillRect(left - 2, top - 2, width + 4, height + 6);
  ctx.fillStyle = spec.frame;
  ctx.fillRect(left, top, width, height);
  const glassTint = ctx.createLinearGradient(left, top, left + width * 0.36, top + height);
  glassTint.addColorStop(0, glass ? '#a1b6be' : '#879899');
  glassTint.addColorStop(0.52, spec.glass);
  glassTint.addColorStop(1, glass ? '#394b5a' : '#343e3d');
  ctx.fillStyle = glassTint;
  ctx.fillRect(left + 2, top + 2, width - 4, height - 4);
  const mullions = glass || style === FACADE.shop ? 3 : 2;
  const curtain = rng() < (glass ? 0.24 : 0.55);
  const lit = rng() < (glass ? 0.36 : 0.26);
  for (let pane = 0; pane < mullions; pane++) {
    const px = Math.ceil(left + 2 + (width - 4) * pane / mullions);
    const pw = Math.floor((width - 4) / mullions) - 2;
    if (curtain && (pane + column) % 3 !== 2) {
      ctx.fillStyle = pane % 2 ? 'rgba(188,182,158,0.56)' : 'rgba(217,210,190,0.65)';
      const extent = (pane + floor) % 3 === 0 ? height * 0.57 : height - 4;
      ctx.fillRect(px, top + 2, pw, extent);
      ctx.fillStyle = 'rgba(66,63,60,0.20)';
      for (let fold = 2; fold < pw; fold += 3) ctx.fillRect(px + fold, top + 3, 0.75, extent - 2);
    }
    if (pane) {
      ctx.fillStyle = spec.frame;
      ctx.fillRect(px - 1, top + 2, 2, height - 4);
    }
    if (lit && (pane + floor) % 3 !== 1) {
      const strength = (glass ? 85 : 145) + Math.floor(rng() * 105);
      for (let row = top + 3; row < top + height - 3; row++) light.fill(strength, row * TILE + px, row * TILE + px + pw);
    }
  }
  if (!glass) {
    ctx.fillStyle = spec.frame;
    ctx.fillRect(left + 2, top + Math.round(height * 0.62), width - 4, 1.6);
    ctx.fillStyle = '#d0c6b4';
    ctx.fillRect(left - 2, top + height + 1, width + 4, 2);
    /* 雨渍与窗台滴水阴影（山城潮湿旧楼质感） */
    ctx.fillStyle = 'rgba(62,58,48,0.19)';
    ctx.fillRect(left + 2, top + height + 3, 3 + (column & 1) * 2, 8 + floor);
    ctx.fillRect(left + width - 5, top + height + 3, 2.5, 6 + ((column + floor) & 3));
    /* 重庆老楼/公寓常见窗外空调外机剪影（零额外三角面） */
    if ((style === FACADE.apartment || style === FACADE.plaster || style === FACADE.brick) && rng() < 0.30) {
      const acX = (column & 1) ? left + width - 11 : left + 1;
      const acY = top + height + 3;
      ctx.fillStyle = 'rgba(42,45,42,0.38)';
      ctx.fillRect(acX + 1, acY + 1, 10, 7);
      ctx.fillStyle = '#9aa09a';
      ctx.fillRect(acX, acY, 10, 6.5);
      ctx.fillStyle = '#4c5452';
      ctx.fillRect(acX + 1.5, acY + 1.2, 4.5, 4.2);
      ctx.fillStyle = 'rgba(220,224,218,0.35)';
      ctx.fillRect(acX, acY, 10, 1);
    }
  }
}

function roofAndPlinth(ctx, x, y, style, rng) {
  const tile = style === FACADE.tileRoof, metal = style === FACADE.metalRoof, plinth = style === FACADE.plinth;
  ctx.fillStyle = tile ? '#676663' : metal ? '#939f9c' : plinth ? '#989387' : '#898a83';
  ctx.fillRect(x, y, TILE, TILE);
  if (tile) {
    for (let j = 0; j < TILE; j += 10) {
      for (let i = 0; i < TILE; i += 8) {
        const tint = 81 + rng() * 29;
        ctx.fillStyle = `rgb(${tint + 8},${tint + 4},${tint})`;
        ctx.fillRect(x + i, y + j, 7.8, 9);
        ctx.fillStyle = 'rgba(216,213,201,0.16)';
        ctx.fillRect(x + i + 1, y + j, 2, 8.5);
      }
    }
  } else {
    ctx.fillStyle = metal ? '#737f7d' : 'rgba(53,50,45,0.25)';
    for (let i = 0; i < TILE; i += metal ? 12 : 64) ctx.fillRect(x + i, y, metal ? 1.4 : 0.8, TILE);
    if (!metal) {
      for (let j = 0; j < TILE; j += plinth ? 16 : 64) ctx.fillRect(x, y + j, TILE, 0.9);
      for (let i = 0; i < 90; i++) {
        ctx.fillStyle = i % 2 ? 'rgba(84,92,76,0.11)' : 'rgba(195,185,162,0.12)';
        const px = x + Math.floor(rng() * (TILE - 14)), py = y + Math.floor(rng() * (TILE - 16));
        ctx.fillRect(px, py, 5 + (i % 9), 4 + ((i * 3) % 11));
      }
    }
  }
}

function createAtlas() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = TILE;
  const ctx = canvas.getContext('2d');
  const area = TILE * TILE;
  const light = new Uint8Array(area), data = new Uint8Array(area * LAYERS * 4);
  const rng = makeRng(507317);
  for (let style = 0; style < LAYERS; style++) {
    light.fill(0);
    if (style < FACADE.plinth) {
      for (let row = 0; row < 4; row++) {
        for (let column = 0; column < 4; column++) wallBay(ctx, column * BAY, row * BAY, style, column, row, rng, light);
      }
    } else roofAndPlinth(ctx, 0, 0, style, rng);
    const color = ctx.getImageData(0, 0, TILE, TILE).data;
    const start = style * area * 4;
    for (let i = 0; i < area; i++) {
      const at = i * 4;
      const grain = ((Math.imul(i ^ (i >>> 7), 0x85ebca77) >>> 24) & 15) - 7;
      data[start + at] = Math.max(0, Math.min(255, color[at] + grain));
      data[start + at + 1] = Math.max(0, Math.min(255, color[at + 1] + grain));
      data[start + at + 2] = Math.max(0, Math.min(255, color[at + 2] + grain));
      data[start + at + 3] = light[i];
    }
  }
  // Each facade has independent mip levels so distant windows resolve to the wall tone.
  const atlas = new THREE.DataArrayTexture(data, TILE, TILE, LAYERS);
  atlas.name = 'Chongqing facade materials';
  atlas.colorSpace = THREE.SRGBColorSpace;
  atlas.wrapS = atlas.wrapT = THREE.RepeatWrapping;
  atlas.generateMipmaps = true;
  atlas.minFilter = THREE.LinearMipmapLinearFilter;
  atlas.magFilter = THREE.LinearFilter;
  atlas.anisotropy = 2;
  atlas.needsUpdate = true;
  return atlas;
}

const facadeSample = /* glsl */ `
  vec4 facade = texture(facadeAtlas, vec3(vFacadeUv * vec2(0.25, -0.25), vFacadeStyle));
  diffuseColor.rgb *= facade.rgb;
  float reflectiveGlass = 1.0 - step(0.25, abs(vFacadeStyle - 4.0));
`;

export function createBuildingMaterial() {
  const atlas = createAtlas();
  const windowLight = { value: 0 };
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0.025, envMapIntensity: 0.58 });
  const lowMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });
  lowMaterial.color = material.color;
  function compile(shader) {
    shader.uniforms.facadeAtlas = { value: atlas };
    shader.uniforms.windowLight = windowLight;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute float facadeStyle;
        flat varying float vFacadeStyle;
        varying vec2 vFacadeUv;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vFacadeStyle = facadeStyle;
        vFacadeUv = uv;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform highp sampler2DArray facadeAtlas;
        uniform float windowLight;
        flat varying float vFacadeStyle;
        varying vec2 vFacadeUv;`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${facadeSample}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        if (windowLight > 0.0 && facade.a > 0.0) {
          vec2 pane = floor(vFacadeUv);
          float brightness = fract(47.13 * fract(dot(pane, vec2(0.06711, 0.00584))));
          float tempHash = fract(91.7 * fract(dot(pane, vec2(0.0317, 0.0791))));
          vec3 warmHome = mix(vec3(1.0, 0.56, 0.21), vec3(1.0, 0.76, 0.42), smoothstep(0.25, 0.85, tempHash));
          vec3 coolOffice = mix(vec3(0.58, 0.76, 1.0), vec3(0.84, 0.90, 0.98), smoothstep(0.3, 0.8, tempHash));
          vec3 tint = mix(warmHome, coolOffice, clamp(reflectiveGlass + step(0.86, tempHash) * 0.65, 0.0, 1.0));
          totalEmissiveRadiance += facade.a * windowLight * smoothstep(0.18, 0.82, brightness) * tint;
        }`);
    if (this.isMeshStandardMaterial) {
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.34, reflectiveGlass);')
        .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor += reflectiveGlass * 0.27;');
    }
  }
  material.onBeforeCompile = lowMaterial.onBeforeCompile = compile;
  material.addEventListener('dispose', () => atlas.dispose());
  return { material, lowMaterial, setNight(amount) { windowLight.value = amount; } };
}
