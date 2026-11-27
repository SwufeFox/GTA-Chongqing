/* ============================================================
   city.js — 《潮位 TIDE LINE》程序化城市生成
   ------------------------------------------------------------
   包含：海面 / 逐格陆地 / 道路与车道虚线 / 人行道 / 建筑
        霓虹招牌 / 12 处地标 / 交通路网 / 路灯与棕榈 / 昼夜系统
   所有纹理均由 canvas 程序化绘制，不引用任何外部素材。
   仅依赖 three（vendor/three.module.js）与 mapdata。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';
import { MAP_W, MAP_H, CELL, DISTRICTS, LANDMARKS, START_CELL, cellToWorld } from './mapdata.js';
import { DAY, DUSK, NIGHT, BLOOM, EXPOSURE, NEON_SHARE, WINDOW_NIGHT } from './art/palette.js';
import { ROAD_W, WALK_W, CURB_H, ASPHALT_HALF, ASPHALT_LIFT, WALK_LIFT } from './world/streets.js';
import { fxPreset, QUALITY_PRESETS } from './quality.js';
import { G } from './state.js';
import { texture } from './assets.js';
import { buildRealCity } from './world/realcity.js';

// 静态网格按世界格分块，兼顾视锥裁剪和绘制次数。
const CHUNK_CELLS = 30;
const CHUNK_SIZE = CHUNK_CELLS * CELL;
const CHUNK_COLS = Math.ceil(MAP_W / CHUNK_CELLS);
const CHUNK_ROWS = Math.ceil(MAP_H / CHUNK_CELLS);

function chunkKey(x, z) {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  const cx = clamp(Math.floor((x + MAP_W * CELL / 2) / CHUNK_SIZE), 0, CHUNK_COLS - 1);
  const cz = clamp(Math.floor((z + MAP_H * CELL / 2) / CHUNK_SIZE), 0, CHUNK_ROWS - 1);
  return cz * CHUNK_COLS + cx;
}

function pushChunked(chunks, geo) {
  // Route by the center of the stored position bounds, including rotated geometry.
  const positions = geo.attributes.position.array;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], z = positions[i + 2];
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  const key = chunkKey((minX + maxX) / 2, (minZ + maxZ) / 2);
  let geos = chunks.get(key);
  if (!geos) chunks.set(key, geos = []);
  geos.push(geo);
}

function chunkBuffer(chunks, x, z) {
  const key = chunkKey(x, z);
  let buf = chunks.get(key);
  if (!buf) chunks.set(key, buf = new GeoBuf());
  return buf;
}

/* ------------------------------------------------------------
   基础工具
   ------------------------------------------------------------ */

function makeRng(seed) {
    let s = (seed >>> 0) || 1;
    return function () {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
/**
 * 立面烘焙 AO 的纯函数部分（lookcheck 直接测这条曲线）：
 *   dy = 离地高度（米），ny = 顶点法线的 y 分量。
 * 街面遮光只压到 0.72（0~4 m）、4~9 m 再从 0.80 缓到 0.92、9 m 以上回到 1。
 * 原来的 0.55 让背光立面在白天接近纯黑，分区墙色再亮也读不出颜色；
 * 0.72 起步仍然保留「街面比楼顶暗」的层次，只是不再把楼底吃掉。
 * 法线朝下的面（檐底 / 阳台底）再乘 0.86。
 */
export function facadeAO(dy, ny) {
    const y = Number.isFinite(dy) ? dy : 99;
    let base;
    if (y < 4) base = 0.72;
    else if (y < 9) base = 0.80 + 0.12 * smoothstep(4, 9, y);
    else base = 1;
    return (ny < -0.45 ? 0.86 : 1) * base;
}

const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const rr = (rng, a, b) => a + rng() * (b - a);
const ri = (rng, a, b) => Math.floor(a + rng() * (b - a + 1));
const pick = (rng, arr) => arr[Math.min(arr.length - 1, Math.floor(rng() * arr.length))];

/* ------------------------------------------------------------
   几何合并（只处理 position/normal/uv/color，足够本文件使用）
   ------------------------------------------------------------ */

function mergeGeos(geos) {
    if (!geos || !geos.length) return null;
    let total = 0;
    let idxTotal = 0;
    let hasColor = false;
    let hasUv = false;
    for (const g of geos) {
        const count = g.attributes.position.count;
        total += count;
        idxTotal += g.index ? g.index.count : count;
        if (g.attributes.color) hasColor = true;
        if (g.attributes.uv) hasUv = true;
    }
    const positions = new Float32Array(total * 3);
    const normals = new Float32Array(total * 3);
    const uvs = hasUv ? new Float32Array(total * 2) : null;
    const colors = hasColor ? new Float32Array(total * 3) : null;
    const idx = total > 65000 ? new Uint32Array(idxTotal) : new Uint16Array(idxTotal);
    let io = 0;
    let vo = 0;
    for (const g of geos) {
        const { position, normal, uv, color } = g.attributes;
        const cnt = position.count;
        const offset = vo * 3;
        positions.set(position.array, offset);
        if (normal) normals.set(normal.array, offset);
        if (uvs && uv) uvs.set(uv.array, vo * 2);
        if (colors) {
            if (color) colors.set(color.array, offset);
            else colors.fill(1, offset, offset + cnt * 3);
        }
        if (g.index) {
            const ia = g.index.array;
            for (let i = 0; i < ia.length; i++) idx[io + i] = ia[i] + vo;
            io += ia.length;
        } else {
            for (let i = 0; i < cnt; i++) idx[io + i] = vo + i;
            io += cnt;
        }
        vo += cnt;
    }
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    if (uvs) out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    if (colors) out.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    out.setIndex(new THREE.BufferAttribute(idx, 1));
    return out;
}

/** 十六进制颜色 → 线性无关的 sRGB 分量（避免为每个几何体分配 THREE.Color） */
function hexToRgb(hex) {
    if (typeof hex === 'number') {
        const s = [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
        const conv = (c) => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));
        return [conv(s[0]), conv(s[1]), conv(s[2])];
    }
    let h = hex;
    if (h.charCodeAt(0) === 35) h = h.slice(1);   // '#'
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    const n = parseInt(h, 16);
    // sRGB → 线性（与 THREE.Color 的默认色彩空间处理一致）
    const s = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    const conv = (c) => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));
    return [conv(s[0]), conv(s[1]), conv(s[2])];
}

/** 给几何体写入顶点色（sRGB 十六进制） */
// Source geometries only read these attributes when they are merged.
const solidColors = new Map();
function setColor(geo, hex) {
    const count = geo.attributes.position.count;
    let byCount = solidColors.get(hex);
    if (!byCount) solidColors.set(hex, byCount = new Map());
    let attribute = byCount.get(count);
    if (!attribute) {
        const [r, g, b] = hexToRgb(hex);
        const colors = new Float32Array(count * 3);
        for (let i = 0; i < colors.length; i += 3) {
            colors[i] = r;
            colors[i + 1] = g;
            colors[i + 2] = b;
        }
        attribute = new THREE.BufferAttribute(colors, 3);
        byCount.set(count, attribute);
    }
    geo.attributes.color = attribute;
    return geo;
}

/**
 * 高度雾：低处雾更浓，高处雾淡。
 * 通过 onBeforeCompile 给材质注入世界高度 varying，按高度衰减 fogFactor。
 */
function applyHeightFog(material, base, falloff) {
    material.onBeforeCompile = (shader) => {
        shader.uniforms.uFogBase = { value: base };
        shader.uniforms.uFogFalloff = { value: falloff };
        shader.vertexShader = 'varying float vFogWorldY;\n' + shader.vertexShader.replace(
            '#include <fog_vertex>',
            '#include <fog_vertex>\n\tvFogWorldY = ( modelMatrix * vec4( transformed, 1.0 ) ).y;'
        );
        shader.fragmentShader = 'varying float vFogWorldY;\nuniform float uFogBase;\nuniform float uFogFalloff;\n' +
            shader.fragmentShader.replace(
                '#include <fog_fragment>',
                [
                    '#ifdef USE_FOG',
                    '  #ifdef FOG_EXP2',
                    '    float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );',
                    '  #else',
                    '    float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );',
                    '  #endif',
                    '  float fogHeightK = clamp( 1.0 - ( vFogWorldY - uFogBase ) / uFogFalloff, 0.22, 1.0 );',
                    '  fogFactor = clamp( fogFactor * fogHeightK, 0.0, 1.0 );',
                    '  gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );',
                    '#endif',
                ].join('\n')
            );
    };
    material.needsUpdate = true;
    return material;
}

/** 发光体用的高亮顶点色（可超过 1） */
function setGlow(geo, hex, boost = 1.6) {
    const c = new THREE.Color(hex);
    const n = geo.attributes.position.count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
        arr[i * 3] = c.r * boost;
        arr[i * 3 + 1] = c.g * boost;
        arr[i * 3 + 2] = c.b * boost;
    }
    geo.attributes.color = new THREE.BufferAttribute(arr, 3);
    return geo;
}

/* ------------------------------------------------------------
   程序化纹理
   ------------------------------------------------------------ */

function newCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
}

function canvasTexture(canvas, opt) {
    const o = opt || {};
    const t = new THREE.CanvasTexture(canvas);
    if (o.srgb !== false) t.colorSpace = THREE.SRGBColorSpace;
    if (o.wrap) {
        t.wrapS = THREE.RepeatWrapping;
        t.wrapT = THREE.RepeatWrapping;
    }
    t.anisotropy = o.aniso || 4;
    t.needsUpdate = true;
    return t;
}

/** 赛博夜窗灯：适度饱和的暖黄 / 霓虹青 / 品红 / 暖白，既有夜色层次又不成马赛克 */
const CYBER_WINDOW_COLORS = ['#c99e52', '#4c9eb5', '#9e5676', '#b88346', '#4a9484', '#d4c290'];

/** 日间窗玻璃修正（一次、缓存在 Texture.userData）：
 *  生成立面的窗洞像素接近纯黑（luma < 0.12），白天像破洞。把这类像素向
 *  冷天光 #2c3a4a 混合 25%，保留窗格层次；emissiveMap 完全不动，夜景照旧。
 *  返回处理后的贴图，并记录改动像素数。 */
function liftDaytimeWindows(tex, label) {
    if (!tex || !tex.image) return tex;
    if (tex.userData && tex.userData.dayLift) return tex.userData.dayLift;
    const S = 1024;
    const c = newCanvas(S, S);
    const ctx = c.getContext('2d');
    ctx.drawImage(tex.image, 0, 0, S, S);
    const img = ctx.getImageData(0, 0, S, S);
    const d = img.data;
    let changed = 0;
    for (let i = 0; i < d.length; i += 4) {
        const lum = (d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722) / 255;
        if (lum < 0.12) {
            d[i] = d[i] * 0.75 + 0x2c * 0.25;
            d[i + 1] = d[i + 1] * 0.75 + 0x3a * 0.25;
            d[i + 2] = d[i + 2] * 0.75 + 0x4a * 0.25;
            changed++;
        }
    }
    ctx.putImageData(img, 0, 0);
    const out = canvasTexture(c, { wrap: true, aniso: 4 });
    out.userData.dayLiftPixels = changed;
    tex.userData = tex.userData || {};
    tex.userData.dayLift = out;
    console.log(`[city] 日间窗玻璃提亮 ${label}: ${changed} 像素`);
    return out;
}

/**
 * 生成立面纹理 × 程序化窗格合成（仅旧城 plaster 用）。
 * 生成图本身没有窗洞，直接替换会丢掉白天的窗框/空调/层线；这里用 multiply
 * 把程序化立面的结构（窗洞、窗框、层间线）压到生成图表面，窗洞位置与
 * emissiveMap 完全一致，夜里的亮灯窗仍然对得上。
 * @param {THREE.Texture} base 生成贴图（1024²）
 * @param {{map:THREE.Texture}} overlay 程序化立面（512² canvas）
 */
function makeHybridFacade(base, overlay) {
    const S = 1024;
    const c = newCanvas(S, S);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#d8d6de';
    ctx.fillRect(0, 0, S, S);
    const img = base && base.image;
    if (img) ctx.drawImage(img, 0, 0, S, S);
    if (overlay && overlay.map && overlay.map.image) {
        ctx.globalCompositeOperation = 'multiply';
        ctx.drawImage(overlay.map.image, 0, 0, S, S);
        ctx.globalCompositeOperation = 'source-over';
    }
    return canvasTexture(c, { wrap: true, aniso: 4 });
}

/**
 * 立面：漫反射（墙+窗）与自发光（夜间亮灯）。
 * @param style 'wall' | 'wall2' | 'glass' —— 两套住宅立面交错使用，避免全城一个花色
 */
function makeFacadeTextures(style) {
    const S = 512;
    const diff = newCanvas(S, S);
    const emi = newCanvas(S, S);
    const cd = diff.getContext('2d');
    const ce = emi.getContext('2d');
    const glass = style === 'glass';
    const variant = style === 'wall2';
    const rng = makeRng(glass ? 7717 : (variant ? 5501 : 3313));

    cd.fillStyle = glass ? '#8ea2b8' : (variant ? '#d8d6de' : '#e2e0e6');
    cd.fillRect(0, 0, S, S);
    ce.fillStyle = '#000000';
    ce.fillRect(0, 0, S, S);

    // 4×4 真实尺度楼层窗格（配合 applyFacadeUV span = tile * 4 = 12.8m，每层严格 3.2m）
    const N = 4;
    const cell = S / N;
    // 每层 4×4 窗格：夜里亮灯比例取自 palette 的 WINDOW_NIGHT（0.40），
    // 住宅立面（wall2）比写字楼略低，幕墙略高，但都以它为准绳。
    const litRate = variant ? WINDOW_NIGHT * 0.55 : WINDOW_NIGHT * 0.72;
    for (let gy = 0; gy < N; gy++) {
        for (let gx = 0; gx < N; gx++) {
            const ox = gx * cell;
            const oy = gy * cell;
            if (glass) {
                cd.fillStyle = '#243245';
                cd.fillRect(ox + 4, oy + 4, cell - 8, cell - 10);
                // 幕墙冷峻反射底纹与分隔铝框
                cd.fillStyle = '#2d4056';
                cd.fillRect(ox + 6, oy + 6, cell - 12, (cell - 14) * 0.42);
                cd.fillStyle = '#6d8299';
                cd.fillRect(ox, oy + cell - 7, cell, 7);
                cd.fillRect(ox + cell - 5, oy, 5, cell);
                cd.fillStyle = '#8fa4ba';
                cd.fillRect(ox + cell * 0.5 - 1.5, oy + 4, 3, cell - 11);
                if (rng() < WINDOW_NIGHT * 0.75) {
                    const col = CYBER_WINDOW_COLORS[Math.floor(rng() * CYBER_WINDOW_COLORS.length)];
                    const blind = rng() < 0.45;
                    const winH = blind ? (cell - 12) * 0.68 : (cell - 10);
                    ce.fillStyle = col;
                    ce.fillRect(ox + 5, oy + 4, cell - 10, winH * 0.36);
                    ce.globalAlpha = 0.72;
                    ce.fillRect(ox + 5, oy + 4 + winH * 0.36, cell - 10, winH * 0.64);
                    ce.globalAlpha = 1;
                    // 办公室吊灯条细节
                    ce.fillStyle = '#ffffff';
                    ce.globalAlpha = 0.45;
                    ce.fillRect(ox + 12, oy + 8, cell - 24, 3);
                    ce.globalAlpha = 1;
                    if (blind) {
                        ce.fillStyle = '#000000';
                        for (let sy = oy + 10; sy < oy + winH; sy += 9) ce.fillRect(ox + 5, sy, cell - 10, 2);
                    }
                    ce.fillStyle = '#000000';
                    ce.fillRect(ox + cell * 0.5 - 1.5, oy + 4, 3, cell - 10);
                }
                ce.fillStyle = '#000000';
                ce.fillRect(ox, oy + cell - 7, cell, 7);
                ce.fillRect(ox + cell - 5, oy, 5, cell);
            } else {
                const w = cell * (variant ? 0.50 : 0.56);
                const h = cell * 0.58;
                const wx = ox + (cell - w) / 2;
                const wy = oy + (cell - h) / 2;
                // 墙面混凝土接缝与山城雨水渗痕（更有老渝中烟火与岁月感）
                cd.fillStyle = variant ? 'rgba(40,42,56,0.16)' : 'rgba(55,58,72,0.14)';
                cd.fillRect(ox + cell - 2, oy, 2, cell);
                cd.fillRect(wx + 2, wy + h + 4, w - 4, Math.min(18, cell - (wy - oy) - h));
                cd.fillStyle = '#242a3a';
                cd.fillRect(wx, wy, w, h);
                // 窗框、中梃与外挂空调百叶格栅剪影
                cd.fillStyle = '#8b92a1';
                cd.fillRect(wx - 4, wy - 4, w + 8, 4);
                cd.fillRect(wx - 4, wy + h, w + 8, 5);
                cd.fillRect(wx + w * 0.5 - 1.5, wy, 3, h);
                if (variant && ((gx + gy) & 1) === 0) {
                    cd.fillStyle = '#5f6778';
                    cd.fillRect(wx + w + 3, wy + h * 0.45, 11, h * 0.48);
                }
                // 层间混凝土分隔线
                cd.fillStyle = '#eceaf2';
                cd.fillRect(ox, oy + cell - 4, cell, 4);
                if (rng() < litRate) {
                    const col = CYBER_WINDOW_COLORS[Math.floor(rng() * CYBER_WINDOW_COLORS.length)];
                    ce.fillStyle = col;
                    ce.fillRect(wx + 2, wy + 2, w - 4, h * 0.40);
                    ce.globalAlpha = 0.68;
                    ce.fillRect(wx + 2, wy + 2 + h * 0.40, w - 4, h * 0.56);
                    ce.globalAlpha = 1;
                    ce.fillStyle = '#000000';
                    ce.fillRect(wx + w * 0.5 - 1.5, wy, 3, h);
                    if (rng() < 0.35) ce.fillRect(wx, wy + h * 0.52, w, 3);
                }
            }
        }
    }
    return {
        map: canvasTexture(diff, { wrap: true }),
        emissive: canvasTexture(emi, { wrap: true }),
    };
}

/** 底层商铺橱窗贴图（512×128 循环铺面：卷帘门 / 亮灯橱窗 / 门框） */
function makeShopfrontTexture() {
    const W = 512, H = 128;
    const diff = newCanvas(W, H);
    const emi = newCanvas(W, H);
    const cd = diff.getContext('2d');
    const ce = emi.getContext('2d');
    cd.fillStyle = '#242230';
    cd.fillRect(0, 0, W, H);
    ce.fillStyle = '#000000';
    ce.fillRect(0, 0, W, H);

    const bays = 4;
    const bw = W / bays;
    const tints = ['#ffc988', '#7cf2ff', '#ff7cc8', '#ffe3a8'];
    for (let i = 0; i < bays; i++) {
        const bx = i * bw;
        // 立柱框架与门头霓虹灯槽
        cd.fillStyle = '#383448';
        cd.fillRect(bx, 0, 10, H);
        cd.fillRect(bx, 0, bw, 18);
        cd.fillRect(bx, H - 14, bw, 14);
        ce.fillStyle = tints[(i + 1) % tints.length];
        ce.fillRect(bx + 12, 8, bw - 16, 4);
        if (i === 2) {
            // 拉下的卷帘门 + 街头小广告贴纸，增加街头烟火与写实节奏
            cd.fillStyle = '#4a4e5c';
            cd.fillRect(bx + 12, 20, bw - 16, H - 34);
            cd.fillStyle = '#313542';
            for (let y = 26; y < H - 16; y += 9) cd.fillRect(bx + 12, y, bw - 16, 2);
            cd.fillStyle = '#d4b878';
            cd.fillRect(bx + 34, 48, 18, 24);
            cd.fillStyle = '#4ec4e8';
            cd.fillRect(bx + 62, 54, 14, 18);
        } else {
            // 玻璃橱窗 + 室内货架/吧台剪影
            cd.fillStyle = '#1b202e';
            cd.fillRect(bx + 12, 20, bw - 16, H - 34);
            cd.fillStyle = '#121520';
            cd.fillRect(bx + 16, 62, bw - 24, 8);
            cd.fillRect(bx + 16, 86, bw - 24, 20);
            ce.fillStyle = tints[i % tints.length];
            ce.fillRect(bx + 14, 22, bw - 20, 26);
            ce.globalAlpha = 0.55;
            ce.fillRect(bx + 14, 48, bw - 20, H - 64);
            ce.globalAlpha = 1;
            cd.fillStyle = '#201e2b';
            cd.fillRect(bx + bw * 0.48, 20, 5, H - 34);
            ce.fillStyle = '#000000';
            ce.fillRect(bx + bw * 0.48, 20, 5, H - 34);
        }
    }
    return {
        map: canvasTexture(diff, { wrap: true }),
        emissive: canvasTexture(emi, { wrap: true }),
    };
}

/** 屋顶：粗糙的水泥 / 砾石 */
function makeRoofTexture() {
    const S = 128;
    const c = newCanvas(S, S);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#9a9a9a';
    ctx.fillRect(0, 0, S, S);
    const rng = makeRng(9182);
    for (let i = 0; i < 900; i++) {
        const x = rng() * S;
        const y = rng() * S;
        const r = rr(rng, 0.6, 2.4);
        ctx.fillStyle = rng() < 0.5 ? 'rgba(60,60,60,0.35)' : 'rgba(220,220,220,0.25)';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
    }
    ctx.strokeStyle = 'rgba(70,70,70,0.5)';
    ctx.lineWidth = 2;
    for (let i = 0; i < 6; i++) {
        const y = (i + 0.5) * (S / 6);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(S, y);
        ctx.stroke();
    }
    return canvasTexture(c, { wrap: true });
}

/* ---------------- 街道表面贴图（程序化、可平铺） ---------------- */

/** 整数哈希 → [0,1)：逐块石板 / 逐格的稳定随机量，不依赖调用顺序 */
function hash01(n) {
    let h = Math.imul((n | 0) ^ 0x9e3779b9, 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/* ------------------------------------------------------------
   分区墙色：统一抬亮 8%
   ------------------------------------------------------------
   0.55 的立面 AO + ACES 的 toe 让背光立面几乎读不出颜色，
   即使分区色板本身是蓝灰 / 暖褐。这里把每个墙色的 HSL **明度** +0.08
   （色相与饱和度原样保留），只在城市网格里用；mapdata 的原始色板
   保持不动，小地图等读 palettes 的模块不受影响。
   ------------------------------------------------------------ */
export const WALL_LIFT = 0.08;
const _liftHsl = { h: 0, s: 0, l: 0 };
export function liftHex(hex, dl) {
    const c = new THREE.Color(hex);
    c.getHSL(_liftHsl, THREE.SRGBColorSpace);
    const l = _liftHsl.l + dl;
    c.setHSL(_liftHsl.h, _liftHsl.s, l > 1 ? 1 : (l < 0 ? 0 : l), THREE.SRGBColorSpace);
    return '#' + c.getHexString();
}

const liftedWalls = new Map();
/** 分区墙色（已抬亮）。同一分区只算一次，返回的数组只读。 */
export function wallPalette(d) {
    let w = liftedWalls.get(d);
    if (!w) {
        w = d.wall.map((hex) => liftHex(hex, WALL_LIFT));
        liftedWalls.set(d, w);
    }
    return w;
}

/**
 * 可平铺值噪声：格点索引取模回绕，贴图四边因此严丝合缝。
 * 返回 (x, y) → 0..1，x / y 是贴图像素坐标。
 */
function tileNoise(size, cells, seed) {
    const rng = makeRng(seed);
    const grid = new Float32Array(cells * cells);
    for (let i = 0; i < grid.length; i++) grid[i] = rng();
    const k = cells / size;
    const start = new Uint16Array(size);
    const end = new Uint16Array(size);
    const blend = new Float64Array(size);
    for (let i = 0; i < size; i++) {
        const f = i * k;
        const cell = Math.floor(f);
        const t = f - cell;
        start[i] = cell % cells;
        end[i] = (cell + 1) % cells;
        blend[i] = t * t * (3 - 2 * t);
    }
    // Each scanline reuses the same horizontal interpolation of the lattice rows.
    const rows = new Float64Array(cells * size);
    for (let row = 0; row < cells; row++) {
        const offset = row * cells;
        for (let x = 0; x < size; x++) {
            const a = grid[offset + start[x]], b = grid[offset + end[x]];
            rows[row * size + x] = a + (b - a) * blend[x];
        }
    }
    return function (x, y) {
        const v = blend[y];
        const ab = rows[start[y] * size + x], cd = rows[end[y] * size + x];
        return ab + (cd - ab) * v;
    };
}

/**
 * 表面贴图：一次逐像素循环同时写出漫反射与粗糙度两张画布。
 * shade(x, y, out) 把颜色写进 out.r/g/b、粗糙度写进 out.rough（0..1）；
 * 粗糙度刻意压低对比度，避免地面整片像镜子，或整片像砂纸。
 */
function makeSurfaceTextures(size, shade) {
    const diff = newCanvas(size, size);
    const rough = newCanvas(size, size);
    const dctx = diff.getContext('2d');
    const rctx = rough.getContext('2d');
    const dImg = dctx.createImageData(size, size);
    const rImg = rctx.createImageData(size, size);
    const dd = dImg.data;
    const rd = rImg.data;
    const out = { r: 1, g: 1, b: 1, rough: 0.85 };
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            shade(x, y, out);
            const i = (y * size + x) * 4;
            dd[i] = out.r * 255;
            dd[i + 1] = out.g * 255;
            dd[i + 2] = out.b * 255;
            dd[i + 3] = 255;
            const g = out.rough * 255;
            rd[i] = g; rd[i + 1] = g; rd[i + 2] = g; rd[i + 3] = 255;
        }
    }
    dctx.putImageData(dImg, 0, 0);
    rctx.putImageData(rImg, 0, 0);
    return {
        map: canvasTexture(diff, { wrap: true, aniso: 8 }),
        rough: canvasTexture(rough, { srgb: false, wrap: true, aniso: 2 }),
    };
}

/** 沥青：深灰颗粒 + 雨夜微湿反光坑 + 细裂缝（提亮基础反照率避免夜间死黑） */
function makeAsphaltTextures() {
    const S = 512;
    // 油渍的半径减半（格子数 5 → 10）；积水同理（3 → 6）
    const nOil = tileNoise(S, 10, 12007);
    const nMid = tileNoise(S, 21, 12011);
    const nPuddle = tileNoise(S, 6, 12017);
    const grain = new Float32Array(S * S);
    const rng = makeRng(12013);
    for (let i = 0; i < grain.length; i++) grain[i] = rng();
    return makeSurfaceTextures(S, (x, y, out) => {
        const mid = nMid(x, y);
        const crack = Math.abs(mid - 0.5) < 0.008 ? 0.72 : 1;
        const oil = nOil(x, y);
        // 油渍与积水的**固定色压暗**必须很轻：贴图 9 米一循环、积水噪声只有 3 格，
        // 压暗 26% 会在沥青上形成一块几米宽的深色椭圆，白天像污渍、夜里像黑洞。
        // 湿感交给 roughness（镜面反射），不要交给 albedo。
        // 斑块对比度再砍 60%（0.42 → 0.168），小半径噪声 → 只留下细碎的油点而不是大块泥斑。
        const oilK = oil > 0.66 ? 1 - (oil - 0.66) * 0.168 : 1;
        const rawP = (nPuddle(x, y) - 0.62) / 0.12;
        const puddle = rawP <= 0 ? 0 : (rawP >= 1 ? 1 : rawP * rawP * (3 - 2 * rawP));
        const wetDark = 1 - puddle * 0.04;
        // 中频噪声的振幅同样砍 60%（0.48 → 0.192）：这才是白天那块 1~2 米的暗泥斑，
        // 细颗粒（grain 0.28）保留，沥青的质感靠颗粒和裂缝读，不靠大色块。
        const v = (0.94 + (grain[y * S + x] - 0.5) * 0.28 + (mid - 0.5) * 0.192) * crack * oilK * wetDark;
        // 基础灰 ×1.12：原基准线性 0.255 / 0.265 / 0.298（≈ #414450）
        out.r = 0.2856 * v;
        out.g = 0.2968 * v;
        out.b = 0.33376 * v;
        const dampRough = 0.64 + (mid - 0.5) * 0.16 + (oilK < 0.9 ? -0.10 : 0);
        // 0.14 太镜面：没有环境贴图时低粗糙度等于把这一片的天光反射走，反而更黑
        out.rough = dampRough + (0.34 - dampRough) * puddle;
    });
}

/** 人行道：600 毫米石板 + 浅灰勾缝 + 逐块色差与磨损（贴图 4.2 米一循环） */
function makePavingTextures() {
    const S = 512;
    const SLABS = 7;                          // 7 块 / 4.2 米 → 每块 0.6 米
    const cell = S / SLABS;
    const nWear = tileNoise(S, 7, 23003);     // 大片水渍 / 磨损
    const nSpeck = tileNoise(S, 44, 23009);   // 细颗粒
    const grain = new Float32Array(S * S);
    const rng = makeRng(23011);
    for (let i = 0; i < grain.length; i++) grain[i] = rng();
    return makeSurfaceTextures(S, (x, y, out) => {
        const gx = Math.floor(x / cell), gy = Math.floor(y / cell);
        const tone = hash01((gy % SLABS) * 97 + (gx % SLABS) * 13 + 5);
        const ex = x - gx * cell, ey = y - gy * cell;
        const grout = ex < 2.2 || ey < 2.2;   // 勾缝 ≈ 16 毫米
        const v = 0.94 + (tone - 0.5) * 0.13 + (nWear(x, y) - 0.5) * 0.16 +
            (nSpeck(x, y) - 0.5) * 0.10 + (grain[y * S + x] - 0.5) * 0.06;
        const k = grout ? v * 0.60 : v;
        out.r = 0.660 * k;
        out.g = 0.640 * k;
        out.b = 0.600 * k;
        out.rough = grout ? 0.95 : 0.70 + (tone - 0.5) * 0.14;
    });
}

/** 地面：土 / 草 / 碎石三种土色混合（贴图 14 米一循环，保持高调以保留区域色偏） */
function makeTerrainTextures() {
    const S = 512;
    const nBig = tileNoise(S, 4, 33001);      // 大块地貌
    const nMid = tileNoise(S, 13, 33007);     // 土块 / 碎石
    const nFine = tileNoise(S, 52, 33011);    // 细颗粒
    const grain = new Float32Array(S * S);
    const rng = makeRng(33013);
    for (let i = 0; i < grain.length; i++) grain[i] = rng();
    return makeSurfaceTextures(S, (x, y, out) => {
        const big = nBig(x, y), mid = nMid(x, y);
        // 土（暖褐）↔ 草（橄榄绿），由大尺度噪声控制
        const k = clamp((big - 0.34) / 0.46, 0, 1);
        let r = 0.88 - 0.22 * k;
        let g = 0.82 - 0.04 * k;
        let b = 0.68 - 0.11 * k;
        // 碎石：中频噪声的高值区抬亮
        const rock = mid > 0.66 ? (mid - 0.66) * 1.5 : 0;
        r += rock * 0.16; g += rock * 0.15; b += rock * 0.14;
        const v = 0.95 + (nFine(x, y) - 0.5) * 0.28 + (grain[y * S + x] - 0.5) * 0.13;
        out.r = r * v;
        out.g = g * v;
        out.b = b * v;
        out.rough = 0.88 + (mid - 0.5) * 0.10;
    });
}

/** 海面法线：可平铺的值噪声 */
function makeWaterNormal() {
    const S = 256;
    const c = newCanvas(S, S);
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(S, S);
    const rng = makeRng(20250714);
    const h = new Float32Array(S * S);
    for (let i = 0; i < h.length; i++) h[i] = rng();
    // A separable 5×5 box filter. Float64 sums keep the seeded samples exact until the final write.
    const mask = S - 1;
    const horizontal = new Float64Array(h.length);
    const sm = new Float32Array(h.length);
    for (let y = 0; y < S; y++) {
        const row = y * S;
        for (let x = 0; x < S; x++) {
            let sum = 0;
            for (let dx = -2; dx <= 2; dx++) sum += h[row + ((x + dx) & mask)];
            horizontal[row + x] = sum;
        }
    }
    for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
            let sum = 0;
            for (let dy = -2; dy <= 2; dy++) sum += horizontal[((y + dy) & mask) * S + x];
            sm[y * S + x] = sum / 25;
        }
    }
    for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
            const l = sm[y * S + ((x - 1 + S) % S)];
            const r = sm[y * S + ((x + 1) % S)];
            const u = sm[((y - 1 + S) % S) * S + x];
            const d = sm[((y + 1) % S) * S + x];
            const nx = (l - r) * 6;
            const nz = (u - d) * 6;
            const len = Math.sqrt(nx * nx + nz * nz + 1);
            const i = (y * S + x) * 4;
            img.data[i] = ((nx / len) * 0.5 + 0.5) * 255;
            img.data[i + 1] = ((nz / len) * 0.5 + 0.5) * 255;
            img.data[i + 2] = (1 / len) * 0.5 * 255 + 127;
            img.data[i + 3] = 255;
        }
    }
    ctx.putImageData(img, 0, 0);
    return canvasTexture(c, { srgb: false, wrap: true, aniso: 4 });
}

/**
 * 天空穹顶：用顶点色画三段渐变（顶 / 中 / 地平线）。
 * 昼夜不同时由 applyDaylight 重写顶点色，
 * 夜间是赛博夜（深靛紫 → 雾紫 → 地平橙红），白天是常规天蓝。
 */
function makeSkyDome() {
    const geo = new THREE.SphereGeometry(2600, 32, 20);
    const n = geo.getAttribute('position').count;
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    return geo;
}

/** 光斑（路灯 / 星星 / 太阳） */
function makeGlowTexture() {
    const S = 64;
    const c = newCanvas(S, S);
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.35, 'rgba(255,255,255,0.55)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
    return canvasTexture(c, { wrap: false, aniso: 1 });
}

/** 霓虹招牌图集：8 列 × 4 行，山城重庆霓虹群落（用顶点色染色） */
const NEON_TEXTS = [
    '潮汐集团', '黑车行', '山城调频', '十八梯', '洪崖茶楼', '电玩城', '老火锅', '重庆小面',
    '江湖菜', '夜宵烧烤', '冰粉茶室', '麻将馆', '录像厅', '中药铺', '修车喷漆', '雾都酒廊',
    '当铺', '网咖24H', '码头货栈', '渝中旅社', '海盗89.3', '理发厅', 'CLUB 023', 'NEON BAR',
    'HOTEL', 'MART', 'RADIO', 'NOODLE', 'ARCADE', 'PORT 07', 'TOWER', 'OPEN',
];

const NEON_COLS = 8;
const NEON_ROWS = 4;
const NEON_CELL_W = 96;
const NEON_CELL_H = 256;
const NEON_H_CELL_W = 192;
const NEON_H_CELL_H = 64;

function drawNeonText(ctx, text, cx, cy, maxW, maxH, vertical) {
    const n = text.length;
    if (vertical) {
        const fs = Math.min(maxH / n, maxW * 0.62);
        ctx.font = 'bold ' + fs.toFixed(0) + 'px "Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif';
        /* 竖排按「字符块」居中：cy 是块的垂直中心，每行要相对块顶 top 排，
           旧写法 cy + (k+0.5)·step 把整串往下顶了半块，n=3 时第三个字落出格子被裁掉。 */
        const step = maxH / n;
        const top = cy - maxH / 2;
        for (let k = 0; k < n; k++) {
            ctx.save();
            ctx.shadowColor = '#ffffff';
            ctx.shadowBlur = 14;
            ctx.fillStyle = '#ffffff';
            ctx.fillText(text[k], cx, top + (k + 0.5) * step);
            ctx.restore();
        }
        return;
    }
    // 横排：过长则拆成两行
    const lines = n > 6 ? [text.slice(0, Math.ceil(n / 2)), text.slice(Math.ceil(n / 2))] : [text];
    const lh = maxH / lines.length;
    for (let i = 0; i < lines.length; i++) {
        const fs = Math.min(lh * 0.82, (maxW / Math.max(1, lines[i].length)) * 1.25);
        ctx.font = 'bold ' + fs.toFixed(0) + 'px "Microsoft YaHei","PingFang SC","Arial Black",sans-serif';
        ctx.save();
        ctx.shadowColor = '#ffffff';
        ctx.shadowBlur = 14;
        ctx.fillStyle = '#ffffff';
        ctx.fillText(lines[i], cx, cy + (i + 0.5) * lh);
        ctx.restore();
    }
}

function makeNeonAtlas(vertical) {
    const cw = vertical ? NEON_CELL_W : NEON_H_CELL_W;
    const ch = vertical ? NEON_CELL_H : NEON_H_CELL_H;
    const W = NEON_COLS * cw;
    const H = NEON_ROWS * ch;
    const c = newCanvas(W, H);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < NEON_TEXTS.length; i++) {
        const col = i % NEON_COLS;
        const row = Math.floor(i / NEON_COLS);
        const x0 = col * cw;
        const y0 = row * ch;
        const pad = 6;
        const iw = cw - pad * 2;
        const ih = ch - pad * 2;
        // 底板与描边
        ctx.fillStyle = '#08080c';
        ctx.fillRect(x0 + pad, y0 + pad, iw, ih);
        ctx.strokeStyle = '#2a2a33';
        ctx.lineWidth = 3;
        ctx.strokeRect(x0 + pad + 2, y0 + pad + 2, iw - 4, ih - 4);
        drawNeonText(ctx, NEON_TEXTS[i], x0 + pad + iw / 2, y0 + pad + ih / 2, iw - 8, ih - 8, vertical);
    }
    return { texture: canvasTexture(c, { wrap: false, aniso: 4 }), cellW: cw, cellH: ch, W: W, H: H };
}

/** 大型横招牌（总部 / 俱乐部） */
function makeSignboardTexture(lines, w, h) {
    const c = newCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#05050a';
    ctx.fillRect(0, 0, w, h);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const lh = h / (lines.length + 0.6);
    for (let i = 0; i < lines.length; i++) {
        const fs = Math.min(lh * 0.78, (w * 0.9) / Math.max(1, lines[i].length) * 1.05);
        ctx.font = 'bold ' + fs.toFixed(0) + 'px "Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif';
        const cx = w / 2;
        const cy = lh * (i + 0.8);
        ctx.save();
        ctx.shadowColor = '#ffffff';
        ctx.shadowBlur = 22;
        ctx.fillStyle = '#ffffff';
        ctx.fillText(lines[i], cx, cy);
        ctx.restore();
    }
    ctx.strokeStyle = 'rgba(61,240,255,0.85)';
    ctx.lineWidth = 4;
    ctx.strokeRect(6, 6, w - 12, h - 12);
    return canvasTexture(c, { wrap: false, aniso: 4 });
}

/* ------------------------------------------------------------
   几何构件
   ------------------------------------------------------------ */

/**
 * 直接写入 typed array 的几何累加器。
 * 城市地形有上万个格面，逐个建 BufferGeometry 再合并太慢；
 * 这里直接攒进一块可增长的缓冲，最后一次性产出 BufferGeometry。
 */
function GeoBuf() {
    this.pos = new Float32Array(3 * 4096);
    this.nor = new Float32Array(3 * 4096);
    this.uv = new Float32Array(2 * 4096);
    this.col = new Float32Array(3 * 4096);
    this.idx = new Uint32Array(6 * 4096);
    this.v = 0;
    this.i = 0;
}

GeoBuf.prototype._growVerts = function (need) {
    let cap = this.pos.length / 3;
    while (cap < this.v + need) cap *= 2;
    const p = new Float32Array(cap * 3); p.set(this.pos); this.pos = p;
    const n = new Float32Array(cap * 3); n.set(this.nor); this.nor = n;
    const u = new Float32Array(cap * 2); u.set(this.uv); this.uv = u;
    const c = new Float32Array(cap * 3); c.set(this.col); this.col = c;
};

GeoBuf.prototype._growIdx = function (need) {
    let cap = this.idx.length;
    while (cap < this.i + need) cap *= 2;
    const a = new Uint32Array(cap); a.set(this.idx); this.idx = a;
};

/** 追加一个顶点，返回索引 */
GeoBuf.prototype.vertex = function (x, y, z, nx, ny, nz, u, v, r, g, b) {
    if (this.v * 3 === this.pos.length) this._growVerts(1);
    const k = this.v++;
    this.pos[k * 3] = x; this.pos[k * 3 + 1] = y; this.pos[k * 3 + 2] = z;
    this.nor[k * 3] = nx; this.nor[k * 3 + 1] = ny; this.nor[k * 3 + 2] = nz;
    this.uv[k * 2] = u; this.uv[k * 2 + 1] = v;
    this.col[k * 3] = r; this.col[k * 3 + 1] = g; this.col[k * 3 + 2] = b;
    return k;
};

GeoBuf.prototype.tri = function (a, b, c) {
    if (this.i + 3 > this.idx.length) this._growIdx(3);
    this.idx[this.i++] = a;
    this.idx[this.i++] = b;
    this.idx[this.i++] = c;
};

GeoBuf.prototype.geometry = function () {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos.subarray(0, this.v * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nor.subarray(0, this.v * 3), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(this.uv.subarray(0, this.v * 2), 2));
    g.setAttribute('color', new THREE.BufferAttribute(this.col.subarray(0, this.v * 3), 3));
    g.setIndex(new THREE.BufferAttribute(this.idx.subarray(0, this.i), 1));
    return g;
};

// City boxes use one quad per face. Keep both vertex orders used by the city.
const unitBox = new THREE.BoxGeometry(2, 2, 2);
const boxPositions = unitBox.getAttribute('position').array;
const boxNormals = unitBox.getAttribute('normal').array;
const boxUvs = unitBox.getAttribute('uv').array;
const boxIndex = unitBox.getIndex();
const propBoxPositions = new Float32Array(boxPositions.length);
for (let vertex = 0; vertex < 24; vertex++) {
    // Prop boxes number the opposite row first on each face.
    const source = (vertex ^ 2) * 3;
    propBoxPositions[vertex * 3] = boxPositions[source];
    propBoxPositions[vertex * 3 + 1] = boxPositions[source + 1];
    propBoxPositions[vertex * 3 + 2] = boxPositions[source + 2];
}

function makeBoxPositions(w, h, d, x, y, z, template) {
    const hw = Math.fround(w / 2), hh = Math.fround(h / 2), hd = Math.fround(d / 2);
    const positions = new Float32Array(template.length);
    for (let i = 0; i < positions.length; i += 3) {
        positions[i] = template[i] * hw + x;
        positions[i + 1] = template[i + 1] * hh + y;
        positions[i + 2] = template[i + 2] * hd + z;
    }
    return new THREE.BufferAttribute(positions, 3);
}

// Unrotated building boxes go straight to mergeGeos, so their template attributes are read-only.
const boxNormal = new THREE.BufferAttribute(boxNormals, 3);
const boxUv = new THREE.BufferAttribute(boxUvs, 2);
function cityBoxGeometry(w, h, d, x, y, z) {
    return {
        attributes: { position: makeBoxPositions(w, h, d, x, y, z, boxPositions), normal: boxNormal, uv: boxUv },
        index: boxIndex,
    };
}

/**
 * 玻璃幕墙楼体：按 3.2 m 一层切侧面四边形，逐层顶点色 ×(0.9 + 0.1·hash(层))。
 * 目的是打破整片幕墙一块色的塑料感（同一面墙上下三十层完全同色）。
 * 仍然并进 glassGeos 的合并缓冲 —— 新增 0 次 draw call，只多一些顶点。
 * UV 与 applyFacadeUV 同规则：u 沿面宽 / 12.8 m，v 沿高度 / 12.8 m。
 */
const GLASS_FLOOR_H = 3.2;
const GLASS_SPAN = GLASS_FLOOR_H * 4;
function glassBodyGeometry(w, h, d, x, baseY, z, colorHex, seed) {
    const floors = Math.max(1, Math.round(h / GLASS_FLOOR_H));
    const fh = h / floors;
    const hw = w / 2, hd = d / 2;
    const x0 = x - hw, x1 = x + hw, z0 = z - hd, z1 = z + hd;
    const [r, g, b] = hexToRgb(colorHex);
    const quads = floors * 4 + 1;                       // 四面 × 层 + 顶面
    const positions = new Float32Array(quads * 4 * 3);
    const normals = new Float32Array(quads * 4 * 3);
    const uvs = new Float32Array(quads * 4 * 2);
    const colors = new Float32Array(quads * 4 * 3);
    const indices = new Uint16Array(quads * 6);
    let v = 0, ix = 0;
    const quad = (px, py, pz, nx, ny, nz, u0, u1, vy0, vy1, k) => {
        // 四个角：左下 → 右下 → 右上 → 左上（面法线朝外，见下方调用顺序）
        const cr = r * k, cg = g * k, cb = b * k;
        const pts = [
            [px[0], vy0, pz[0], u0], [px[1], vy0, pz[1], u1],
            [px[1], vy1, pz[1], u1], [px[0], vy1, pz[0], u0],
        ];
        const base = v;
        for (const [ax, ay, az, uu] of pts) {
            const o = v * 3;
            positions[o] = ax; positions[o + 1] = ay; positions[o + 2] = az;
            normals[o] = nx; normals[o + 1] = ny; normals[o + 2] = nz;
            colors[o] = cr; colors[o + 1] = cg; colors[o + 2] = cb;
            uvs[v * 2] = uu; uvs[v * 2 + 1] = (ay - baseY) / GLASS_SPAN;
            v++;
        }
        indices[ix++] = base; indices[ix++] = base + 1; indices[ix++] = base + 2;
        indices[ix++] = base; indices[ix++] = base + 2; indices[ix++] = base + 3;
    };
    for (let f = 0; f < floors; f++) {
        const yb = baseY + f * fh, yt = yb + fh;
        const k = 0.9 + 0.1 * hash01(f * 7 + seed);
        // +x / -x 面：u 沿 z 展开（宽度 d）
        quad([x1, x1], [yb, yb], [z1, z0], 1, 0, 0, 0, d / GLASS_SPAN, yb, yt, k);
        quad([x0, x0], [yb, yb], [z0, z1], -1, 0, 0, 0, d / GLASS_SPAN, yb, yt, k);
        // +z / -z 面：u 沿 x 展开（宽度 w）
        quad([x0, x1], [yb, yb], [z1, z1], 0, 0, 1, 0, w / GLASS_SPAN, yb, yt, k);
        quad([x1, x0], [yb, yb], [z0, z0], 0, 0, -1, 0, w / GLASS_SPAN, yb, yt, k);
    }
    // 顶面：贴图取边角（纯墙色），用最后一层的明度
    {
        const yt = baseY + h;
        const base = v;
        const pts = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
        const k = 0.9 + 0.1 * hash01((floors - 1) * 7 + seed);
        for (const [px, pz] of pts) {
            const o = v * 3;
            positions[o] = px; positions[o + 1] = yt; positions[o + 2] = pz;
            normals[o] = 0; normals[o + 1] = 1; normals[o + 2] = 0;
            colors[o] = r * k; colors[o + 1] = g * k; colors[o + 2] = b * k;
            uvs[v * 2] = 0.02; uvs[v * 2 + 1] = 0.02;
            v++;
        }
        indices[ix++] = base; indices[ix++] = base + 2; indices[ix++] = base + 1;
        indices[ix++] = base; indices[ix++] = base + 3; indices[ix++] = base + 2;
    }
    return {
        attributes: {
            position: new THREE.BufferAttribute(positions, 3),
            normal: new THREE.BufferAttribute(normals, 3),
            uv: new THREE.BufferAttribute(uvs, 2),
            color: new THREE.BufferAttribute(colors, 3),
        },
        index: new THREE.BufferAttribute(indices, 1),
    };
}


/** 盒体（可旋转），自动带顶点色 */
function boxGeo(w, h, d, x, y, z, color, rot) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', rot
        ? makeBoxPositions(w, h, d, 0, 0, 0, boxPositions)
        : makeBoxPositions(w, h, d, x, y, z, boxPositions));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(boxNormals), 3));
    g.setAttribute('uv', boxUv);
    g.setIndex(boxIndex);
    if (rot) {
        if (rot.x) g.rotateX(rot.x);
        if (rot.y) g.rotateY(rot.y);
        if (rot.z) g.rotateZ(rot.z);
        g.translate(x, y, z);
    }
    if (color) setColor(g, color);
    return g;
}

/* 盒体面序（unitBox）：+x / -x / +y / -y / +z / -z，每面 4 顶点 6 索引。
   桥面护栏沿江铺 7 km 多，整盒 12 个三角形里有一半永远看不见（底面埋进桥面、
   端面被相邻段盖住），按面裁掉能把护栏的三角形砍一半。 */
const F_XP = 0, F_XN = 1, F_YP = 2, F_YN = 3, F_ZP = 4, F_ZN = 5;
const boxFaceIdxCache = new Map();
function boxGeoFaces(w, h, d, x, y, z, color, faces) {
    const g = boxGeo(w, h, d, x, y, z, color);
    const key = faces.join(',');
    let idx = boxFaceIdxCache.get(key);
    if (!idx) {
        const list = [];
        for (const f of faces) {
            const base = f * 6;
            for (let k = 0; k < 6; k++) list.push(boxIndex.array[base + k]);
        }
        idx = new THREE.BufferAttribute(new Uint16Array(list), 1);
        boxFaceIdxCache.set(key, idx);
    }
    g.setIndex(idx);
    return g;
}

/** 坡地基础裙：顶面 w×d，向下收分到 62%，4 面 + 底。
 *  陡坡上 footBase 只把基座压到 top-6，再往下就露出悬空；
 *  这段收分基础补到足迹最低角，读作砌体/岩石基座而不是几十米高的方盒子。
 *  必须非索引化后重算法线：4 段圆柱的顶点法线会沿径向，斜面看起来像钻石。 */
function taperBaseGeo(w, d, x, yTop, z, yBottom, color) {
    const h = yTop - yBottom;
    if (!(h > 0.05)) return null;
    let g = cylGeo(1, 0.62, h, 4, 0, 0, 0, null, { y: Math.PI / 4 });
    g.scale(w / Math.SQRT2, 1, d / Math.SQRT2);
    g.translate(x, yBottom + h / 2, z);
    g = g.toNonIndexed();
    g.computeVertexNormals();
    if (color) setColor(g, color);
    return g;
}

/** 坡地基座：从 fb.top 一直压到 fb.bottom 以下 0.4 m，避免地形接缝露出负空间。
 *  颜色取分区墙色的 0.55 倍（或专用石灰色 #6a6460），最暗也保留可读的石灰。
 *  最底部再叠 0.3 m 更暗的勒脚条：只在地面线以下，读成基础而不是悬空黑缝。
 *  当足迹最低角比 6 m 基座还低（陡坡 / 江岸）时，再补一段收分基础落到地面，
 *  否则楼角会悬空 —— 实测 252 栋有缺口，最深 47 m。 */
function addPlinth(chunks, w, d, x, z, fb, wallHex) {
    const drop = 0.4;
    const bottom = fb.bottom - drop;
    const top = fb.top;
    const lowY = Number.isFinite(fb.low) ? fb.low - drop : bottom;
    if (!(top - bottom > 0.5) && !(bottom - lowY > 0.5)) return;
    const c = new THREE.Color(wallHex || '#6a6460');
    c.multiplyScalar(0.55);
    // 深色分区乘 0.55 后会接近纯黑；给一个 sRGB ≈ #3a3532 的下限。
    const lit = Math.max(c.r, c.g, c.b);
    if (lit < 0.045) c.setRGB(0.045, 0.042, 0.038);
    const hex = '#' + c.getHexString();
    if (top - bottom > 0.5) {
        pushChunked(chunks, boxGeo(w, top - bottom, d, x, (top + bottom) / 2, z, hex));
        const fc = c.clone().multiplyScalar(0.55);
        pushChunked(chunks, boxGeo(w + 0.06, 0.3, d + 0.06, x, bottom + 0.15, z, '#' + fc.getHexString()));
    }
    if (bottom - lowY > 0.5) {
        const skirt = taperBaseGeo(w, d, x, bottom, z, lowY, hex);
        if (skirt) pushChunked(chunks, skirt);
    }
}

const leafRotation = new THREE.Matrix4();
const leafPitchNormal = new THREE.Matrix3();
const leafYawNormal = new THREE.Matrix3();
const leafTranslationNormal = new THREE.Matrix3();
const leafNormal = new THREE.Vector3();

function palmLeafGeometry(w, h, d, x, y, z, pitch, yaw, color) {
    const pitchMatrix = leafRotation.makeRotationZ(pitch);
    const cosPitch = pitchMatrix.elements[0], sinPitch = pitchMatrix.elements[1];
    leafPitchNormal.getNormalMatrix(pitchMatrix);
    const yawMatrix = leafRotation.makeRotationY(yaw);
    const cosYaw = yawMatrix.elements[0], sinYaw = yawMatrix.elements[8];
    leafYawNormal.getNormalMatrix(yawMatrix);

    const position = makeBoxPositions(w, h, d, 0, 0, 0, boxPositions);
    const positions = position.array;
    const normals = new Float32Array(positions.length);
    // Preserve Float32 rounding between the old pitch, yaw and translation steps.
    for (let face = 0; face < positions.length; face += 12) {
        leafNormal.fromArray(boxNormals, face).applyNormalMatrix(leafPitchNormal);
        leafNormal.set(Math.fround(leafNormal.x), Math.fround(leafNormal.y), Math.fround(leafNormal.z));
        leafNormal.applyNormalMatrix(leafYawNormal);
        leafNormal.set(Math.fround(leafNormal.x), Math.fround(leafNormal.y), Math.fround(leafNormal.z));
        leafNormal.applyNormalMatrix(leafTranslationNormal);
        for (let i = face; i < face + 12; i += 3) {
            const lx = positions[i], ly = positions[i + 1], lz = positions[i + 2];
            const pitchedX = Math.fround(cosPitch * lx - sinPitch * ly);
            positions[i] = Math.fround(cosYaw * pitchedX + sinYaw * lz) + x;
            positions[i + 1] = Math.fround(sinPitch * lx + cosPitch * ly) + y;
            positions[i + 2] = Math.fround(-sinYaw * pitchedX + cosYaw * lz) + z;
            leafNormal.toArray(normals, i);
        }
    }
    return setColor({
        attributes: { position, normal: new THREE.BufferAttribute(normals, 3), uv: boxUv },
        index: boxIndex,
    }, color);
}

// The detail material needs positions, normals and colors only. Reuse the unit box winding.
const detailBox = new THREE.BoxGeometry(1, 1, 1);
const detailPositions = detailBox.getAttribute('position').array;
const detailNormals = detailBox.getAttribute('normal').array;
const detailIndices = detailBox.getIndex().array;
const ALL_DETAIL_FACES = [0, 1, 2, 3, 4, 5];
const SILL_FACES = { r: [0, 2, 3], l: [1, 2, 3], d: [4, 2, 3], u: [5, 2, 3] };

function detailGeo(w, h, d, x, y, z, color, faces = ALL_DETAIL_FACES, count = 1) {
    const quadCount = faces.length * count;
    const positions = new Float32Array(quadCount * 12);
    const normals = new Float32Array(positions.length);
    const colors = new Float32Array(positions.length);
    const indices = new Uint16Array(quadCount * 6);
    const [r, g, b] = hexToRgb(color);
    let vertex = 0;
    let index = 0;
    for (let floor = 0; floor < count; floor++, y += 3.2) {
        for (const face of faces) {
            const base = face * 4;
            for (let i = 0; i < 6; i++) indices[index++] = vertex + detailIndices[face * 6 + i] - base;
            for (let i = 0; i < 4; i++, vertex++) {
                const from = (base + i) * 3;
                const to = vertex * 3;
                positions[to] = x + detailPositions[from] * w;
                positions[to + 1] = y + detailPositions[from + 1] * h;
                positions[to + 2] = z + detailPositions[from + 2] * d;
                normals[to] = detailNormals[from];
                normals[to + 1] = detailNormals[from + 1];
                normals[to + 2] = detailNormals[from + 2];
                colors[to] = r;
                colors[to + 1] = g;
                colors[to + 2] = b;
            }
        }
    }
    return {
        attributes: {
            position: new THREE.BufferAttribute(positions, 3),
            normal: new THREE.BufferAttribute(normals, 3),
            color: new THREE.BufferAttribute(colors, 3),
        },
        index: new THREE.BufferAttribute(indices, 1),
    };
}

/** Attach a box to a facade in wall-local coordinates. */
function facadeBox(face, x, y, z, w, d, along, out, width, height, depth, color, faces, count) {
    const xFace = face === 'l' || face === 'r';
    const sign = face === 'l' || face === 'u' ? -1 : 1;
    if (xFace) return detailGeo(depth, height, width, x + sign * (w / 2 + out), y, z + along, color, faces, count);
    return detailGeo(width, height, depth, x + along, y, z + sign * (d / 2 + out), color, faces, count);
}

// The darker door sits behind the surrounding trim faces.
const ENTRY_QUADS = [
    [-0.58, 0.58, 0, 2.32, 0.06],
    [-0.70, -0.58, 0, 2.32, 0.14],
    [0.58, 0.70, 0, 2.32, 0.14],
    [-0.70, 0.70, 2.32, 2.46, 0.14],
];
const ENTRY_INDICES = new THREE.BufferAttribute(new Uint16Array([
    0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7, 8, 9, 10, 10, 9, 11, 12, 13, 14, 14, 13, 15,
]), 1);
const ENTRY_PANEL_COLOR = hexToRgb('#15161d');
const ENTRY_TRIM_COLOR = hexToRgb('#59545a');

function entranceGeo(face, x, y, z, projection) {
    const xFace = face === 'l' || face === 'r';
    const sign = face === 'l' || face === 'u' ? -1 : 1;
    const positions = new Float32Array(48);
    const normals = new Float32Array(48);
    const colors = new Float32Array(48);
    let vertex = 0;
    for (const [left, right, bottom, top, depth] of ENTRY_QUADS) {
        const color = depth === 0.06 ? ENTRY_PANEL_COLOR : ENTRY_TRIM_COLOR;
        const offset = sign * (projection + depth);
        for (let corner = 0; corner < 4; corner++, vertex += 3) {
            const along = sign * ((corner & 1) ? right : left);
            positions[vertex] = x + (xFace ? offset : along);
            positions[vertex + 1] = y + (corner & 2 ? top : bottom);
            positions[vertex + 2] = z + (xFace ? -along : offset);
            normals[vertex] = xFace ? sign : 0;
            normals[vertex + 2] = xFace ? 0 : sign;
            colors.set(color, vertex);
        }
    }
    return {
        attributes: {
            position: new THREE.BufferAttribute(positions, 3),
            normal: new THREE.BufferAttribute(normals, 3),
            color: new THREE.BufferAttribute(colors, 3),
        },
        index: ENTRY_INDICES,
    };
}

function addEntrance(geos, face, x, y, z, w, d, projection, accent) {
    const span = face === 'l' || face === 'r' ? d : w;
    const along = span / 2 - Math.max(0.72, span * 0.07);
    const xFace = face === 'l' || face === 'r';
    const entryX = xFace ? x + (face === 'l' ? -w / 2 : w / 2) : x + along;
    const entryZ = xFace ? z + along : z + (face === 'u' ? -d / 2 : d / 2);
    pushChunked(geos, entranceGeo(face, entryX, y, entryZ, projection));
    if (accent) {
        pushChunked(geos, facadeBox(face, x, y + 2.58, z, w, d, along, projection + 0.53, 1.78, 0.2, 1.12, accent));
    }
}

/* ------------------------------------------------------------
   立面临街细节（全部并进各格块的合并缓冲：新增 0 次 draw call）
   ------------------------------------------------------------
   面片集按"看得见的面"裁剪：一个薄斗只写朝外 + 顶 + 底，一根立杆只写
   朝外 + 两侧。10~30 米的观察距离上，箱体的背面永远在墙里。
   ------------------------------------------------------------ */
const STRIP_FACES = { r: [0, 4, 5], l: [1, 4, 5], u: [5, 0, 1], d: [4, 0, 1] };  // 竖条 / 落水管
const POST_FACES = { r: [0, 4], l: [1, 5], u: [5, 1], d: [4, 0] };               // 细圆杆 / 支撑杆
const AC_FACES = { r: [0, 2, 3, 4, 5], l: [1, 2, 3, 4, 5], u: [5, 2, 3, 0, 1], d: [4, 2, 3, 0, 1] };

/**
 * 阳台：挑板 + 栏杆。opts.open 为真时做开放式铁栏杆（3~5 根竖杆 + 扶手），
 * 住宅区还会挂一根晾衣杆与两件衣物；否则退回原来的实心栏板（办公 / 玻璃楼）。
 */
function addBalcony(geos, face, x, y, z, w, d, along, slabColor, opts) {
    pushChunked(geos, facadeBox(face, x, y, z, w, d, along, 0.51, 2.8, 0.21, 1.1, slabColor));
    if (!opts || !opts.open) {
        pushChunked(geos, facadeBox(face, x, y + 0.49, z, w, d, along, 1.0, 2.68, 0.77, 0.065, '#49434a'));
        return;
    }
    // 扶手 + 竖杆（扶手在 y+1.16，杆根落在挑板上，杆顶顶住扶手）
    pushChunked(geos, facadeBox(face, x, y + 1.16, z, w, d, along, 0.99, 2.72, 0.07, 0.10, opts.rail));
    const bars = opts.bars || 4;
    for (let k = 0; k < bars; k++) {
        const a = along + (bars > 1 ? (k / (bars - 1) - 0.5) : 0) * 2.5;
        pushChunked(geos, facadeBox(face, x, y + 0.66, z, w, d, a, 0.99, 0.06, 0.86, 0.06,
            opts.rail, POST_FACES[face]));
    }
    if (opts.laundry) {
        // 晾衣杆横在栏杆外侧上方，两件衣物贴着杆垂下
        pushChunked(geos, facadeBox(face, x, y + 1.62, z, w, d, along, 0.52, 3.3, 0.05, 0.05,
            opts.rail, POST_FACES[face]));
        for (let k = 0; k < 2; k++) {
            pushChunked(geos, facadeBox(face, x, y + 1.27, z, w, d, along + (k ? 0.62 : -0.55), 0.50,
                k ? 0.46 : 0.34, 0.66, 0.03, k ? opts.clothA : opts.clothB));
        }
    }
}

/** 窗台 / 窗楣：每列窗一道 1.9 米的薄挑斗（不是铺满整层的连续腰线） */
function addWindowSills(geos, face, x, z, w, d, sillY, color, cols) {
    for (let k = 0; k < cols; k++) {
        const along = (k - (cols - 1) / 2) * 3.2;
        pushChunked(geos, facadeBox(face, x, sillY, z, w, d, along, 0.06, 1.9, 0.11, 0.17,
            color, SILL_FACES[face]));
    }
}

/** 中梃 / 壁柱：窗列之间的竖线，把平整立面切成一段段开间 */
function addPilasters(geos, face, x, y0, z, w, d, span, height, color) {
    const n = Math.max(1, Math.floor(span / 3.2));
    for (let k = 0; k <= n; k++) {
        const along = (k - n / 2) * 3.2;
        if (Math.abs(along) > span / 2 - 0.3) continue;
        pushChunked(geos, facadeBox(face, x, y0 + height / 2, z, w, d, along, 0.055,
            0.17, height, 0.13, color, STRIP_FACES[face]));
    }
}

/** 外挂空调机：墙体挑出的机箱 + 支架 + 一路落到底的冷凝水管 */
function addACUnit(geos, face, x, y, z, w, d, along, groundY, body, pipe) {
    pushChunked(geos, facadeBox(face, x, y, z, w, d, along, 0.31, 0.80, 0.56, 0.52,
        body, AC_FACES[face]));
    // 机箱下方的三角支架（两根短杆）
    pushChunked(geos, facadeBox(face, x, y - 0.32, z, w, d, along, 0.24, 0.9, 0.05, 0.10,
        pipe, POST_FACES[face]));
    const drop = Math.max(0.5, y - 0.3 - groundY);
    pushChunked(geos, facadeBox(face, x, groundY + drop / 2, z, w, d, along + 0.46, 0.16,
        0.06, drop, 0.06, pipe, POST_FACES[face]));
}

/** 落水管：贴墙从檐口落到基座，底部一个弯头 */
function addDrainPipe(geos, face, x, baseY, z, w, d, along, top, color) {
    const h = Math.max(1, top - baseY);
    pushChunked(geos, facadeBox(face, x, baseY + h / 2, z, w, d, along, 0.10,
        0.18, h, 0.15, color, STRIP_FACES[face]));
    pushChunked(geos, facadeBox(face, x, baseY + 0.12, z, w, d, along + 0.16, 0.10,
        0.34, 0.2, 0.18, color, STRIP_FACES[face]));
}

/** 店面雨棚：斜面棚布 + 两根落到人行道的细撑杆 */
function addShopAwning(geos, face, x, y, z, w, d, along, width, groundY, cloth, pole) {
    const xFace = face === 'l' || face === 'r';
    const sign = face === 'l' || face === 'u' ? -1 : 1;
    const reach = 1.9;
    const out = 0.30 + reach / 2;
    const tilt = xFace ? (face === 'r' ? -0.13 : 0.13) : (face === 'd' ? 0.13 : -0.13);
    const cx = xFace ? x + sign * (w / 2 + out) : x + along;
    const cz = xFace ? z + along : z + sign * (d / 2 + out);
    pushChunked(geos, xFace
        ? boxGeo(reach, 0.09, width, cx, y, cz, cloth, { z: tilt })
        : boxGeo(width, 0.09, reach, cx, y, cz, cloth, { x: tilt }));
    const poleH = Math.max(0.7, y - groundY - 0.1);
    for (const side of [-1, 1]) {
        pushChunked(geos, facadeBox(face, x, groundY + poleH / 2, z, w, d,
            along + side * (width / 2 - 0.22), 0.30 + reach - 0.12,
            0.07, poleH, 0.07, pole, POST_FACES[face]));
    }
}

/** 外挂楼梯：山城常见的贴墙铁梯，一级一级挑出墙面升到楼层标高 */
function addExternalStair(geos, face, x, baseY, z, w, d, along, rise, stepColor, railColor) {
    const n = clamp(Math.round(rise / 0.30), 6, 20);
    const run = 0.32;
    const RISE = 0.30;
    for (let k = 0; k < n; k++) {
        const y = baseY - (n - k) * RISE;
        pushChunked(geos, facadeBox(face, x, y, z, w, d, along + (k - (n - 1) / 2) * run,
            0.55, run + 0.02, 0.42, 1.05, stepColor, SILL_FACES[face]));
    }
    // 斜扶手：与梯段同坡（xFace 绕 x 轴、其余绕 z 轴，符号由"往哪头升"决定）
    const xFace = face === 'l' || face === 'r';
    const sign = face === 'l' || face === 'u' ? -1 : 1;
    const slope = Math.atan2(RISE, run);
    const len = Math.hypot(n * run, n * RISE) * 1.04;
    const midY = baseY - (n - 1) * RISE / 2 + 0.98;
    const cx = xFace ? x + sign * (w / 2 + 1.02) : x + along;
    const cz = xFace ? z + along : z + sign * (d / 2 + 1.02);
    pushChunked(geos, xFace
        ? boxGeo(0.07, 0.07, len, cx, midY, cz, railColor, { x: -slope })
        : boxGeo(len, 0.07, 0.07, cx, midY, cz, railColor, { z: slope }));
    // 扶手两端的立柱
    for (const side of [-1, 1]) {
        pushChunked(geos, facadeBox(face, x, midY - 0.55, z, w, d,
            along + side * (n * run) / 2, 1.02, 0.07, 1.1, 0.07, railColor, POST_FACES[face]));
    }
}

const SIDE_FACES = [0, 1, 4, 5];   // 只有四周的面片（立杆 / 腿 / 电缆段，不需要顶底）

/**
 * 屋顶杂件：钢水箱 / 电视天线 / 卫星锅 / 晾衣架 / 花盆。
 * 每栋楼只抽 1 件，位置全部由哈希决定（不动主随机流，城市布局不变）。
 */
function addRoofClutter(geos, x, roofY, z, bw, bd, seed, avoid) {
    const h = (k) => hash01(seed * 131 + k);
    const spanX = Math.max(0.6, bw / 2 - 1.6);
    const spanZ = Math.max(0.6, bd / 2 - 1.6);
    let px = x + (h(1) - 0.5) * spanX;
    let pz = z + (h(2) - 0.5) * spanZ;
    // 楼梯出口占着的那半边就翻到对面去，别把门堵上
    if (avoid && Math.abs(px - avoid.x) < 2.6 && Math.abs(pz - avoid.z) < 2.4) {
        px = x - (px - x);
        pz = z - (pz - z);
    }
    const kind = Math.floor(h(3) * 100) % 5;
    if (kind === 0) {
        // 钢水箱：6 面圆筒 + 三条腿（重庆楼顶最常见的一件东西）
        const r = 0.75 + h(4) * 0.35;
        const th = 1.05 + h(5) * 0.5;
        pushChunked(geos, cylGeo(r, r, th, 6, px, roofY + 0.75 + th / 2, pz, '#9aa0a8'));
        pushChunked(geos, cylGeo(r * 0.55, r, 0.28, 6, px, roofY + 0.75 + th + 0.14, pz, '#8a9098'));
        for (let k = 0; k < 3; k++) {
            const a = (k / 3) * Math.PI * 2 + 0.5;
            pushChunked(geos, detailGeo(0.10, 0.75, 0.10,
                px + Math.cos(a) * r * 0.62, roofY + 0.37, pz + Math.sin(a) * r * 0.62,
                '#6d747c', SIDE_FACES));
        }
    } else if (kind === 1) {
        // 电视天线：一根杆 + 三根横担
        pushChunked(geos, detailGeo(0.07, 2.5, 0.07, px, roofY + 1.25, pz, '#596069', SIDE_FACES));
        for (let k = 0; k < 3; k++) {
            pushChunked(geos, detailGeo(1.15 - k * 0.22, 0.05, 0.05,
                px, roofY + 2.42 - k * 0.34, pz, '#6b727b', SIDE_FACES));
        }
    } else if (kind === 2) {
        // 卫星锅：斜锅面 + 支杆
        const dish = cylGeo(0.52, 0.34, 0.10, 8, 0, 0, 0, '#b8bec6');
        dish.rotateX(0.85);
        dish.rotateY(h(6) * Math.PI * 2);
        dish.translate(px, roofY + 1.55, pz);
        pushChunked(geos, dish);
        pushChunked(geos, detailGeo(0.08, 1.6, 0.08, px, roofY + 0.8, pz, '#6d747c', SIDE_FACES));
    } else if (kind === 3) {
        // 晾衣架：两根立柱 + 一道横杆 + 三件衣服
        const len = 2.2 + h(7) * 1.4;
        for (const s of [-1, 1]) {
            pushChunked(geos, detailGeo(0.07, 1.85, 0.07,
                px + s * len / 2, roofY + 0.92, pz, '#6d747c', SIDE_FACES));
        }
        pushChunked(geos, detailGeo(len, 0.05, 0.05, px, roofY + 1.8, pz, '#7b828b', SIDE_FACES));
        for (let k = 0; k < 3; k++) {
            pushChunked(geos, detailGeo(0.42, 0.66, 0.03,
                px + (k - 1) * len * 0.28, roofY + 1.44, pz, k ? '#b9c2cc' : '#c9b9a8',
                [4, 5]));
        }
    } else {
        // 花盆：三只小盆 + 一丛低矮灌木
        for (let k = 0; k < 3; k++) {
            const ox = (k - 1) * 0.62;
            pushChunked(geos, detailGeo(0.42, 0.36, 0.42, px + ox, roofY + 0.18, pz,
                '#8a6a52', SIDE_FACES));
            pushChunked(geos, detailGeo(0.46, 0.34, 0.46, px + ox, roofY + 0.52, pz,
                k === 1 ? '#3a7d46' : '#2f6a3c', SIDE_FACES));
        }
    }
}

function streetFaces(inset) {
    const faces = [];
    if (inset.l >= 5) faces.push('l');
    if (inset.r >= 5) faces.push('r');
    if (inset.u >= 5) faces.push('u');
    if (inset.d >= 5) faces.push('d');
    return faces;
}

function cylGeo(rTop, rBot, h, seg, x, y, z, color, rot) {
    const g = new THREE.CylinderGeometry(rTop, rBot, h, seg);
    if (rot) {
        if (rot.x) g.rotateX(rot.x);
        if (rot.y) g.rotateY(rot.y);
        if (rot.z) g.rotateZ(rot.z);
    }
    g.translate(x, y, z);
    if (color) setColor(g, color);
    return g;
}

function placeCylinder(template, x, y, z) {
    const { position, normal, uv, color } = template.attributes;
    const positions = new Float32Array(position.array.length);
    for (let i = 0; i < positions.length; i += 3) {
        positions[i] = position.array[i] + x;
        positions[i + 1] = position.array[i + 1] + y;
        positions[i + 2] = position.array[i + 2] + z;
    }
    return {
        attributes: { position: new THREE.BufferAttribute(positions, 3), normal, uv, color },
        index: template.index,
    };
}

const manholeCover = cylGeo(0.34, 0.34, 0.05, 12, 0, 0, 0, '#31333a');
const chimneyCap = cylGeo(1.9, 1.9, 0.6, 10, 0, 0, 0, '#5a5148');
const trashCan = cylGeo(0.55, 0.62, 1.2, 8, 0, 0, 0, '#3f4a3c');
const lampPost = cylGeo(0.18, 0.26, 7.2, 6, 0, 0, 0, '#5c626b');

/** 水平面片 */
function quadGeo(w, d, x, y, z, color) {
    const g = new THREE.PlaneGeometry(w, d);
    g.rotateX(-Math.PI / 2);
    g.translate(x, y, z);
    if (color) setColor(g, color);
    return g;
}

/**
 * 立面 UV：侧面按楼层重复窗格，顶/底面取贴图边角（纯墙色）
 * BoxGeometry 面序：+x, -x, +y, -y, +z, -z，每面 4 顶点。
 */
function applyFacadeUV(geo, w, h, d, tile) {
    const span = tile * 4; // 4×4 窗格周期 = 12.8 米，单层窗高严格 3.2 米
    const uv = new Float32Array(geo.attributes.uv.array);
    const v = h / span;
    for (let i = 0; i < uv.length; i += 2) {
        if (i >= 16 && i < 32) {
            uv[i] = 0.02;
            uv[i + 1] = 0.02;
        } else {
            uv[i] *= i < 16 ? d / span : w / span;
            uv[i + 1] *= v;
        }
    }
    geo.attributes.uv = new THREE.BufferAttribute(uv, 2);
    return geo;
}

/** 霓虹竖招牌：面片 + 图集 UV + 顶点色 */
function neonSignGeo(textIndex, w, h, x, y, z, rotY, colorHex, layout) {
    const g = new THREE.PlaneGeometry(w, h);
    const col = textIndex % NEON_COLS;
    const row = Math.floor(textIndex / NEON_COLS) % NEON_ROWS;
    const W = layout.W;
    const H = layout.H;
    const pad = 6;
    const u0 = (col * layout.cellW + pad) / W;
    const u1 = (col * layout.cellW + layout.cellW - pad) / W;
    const vTop = 1 - (row * layout.cellH + pad) / H;
    const vBot = 1 - (row * layout.cellH + layout.cellH - pad) / H;
    const uv = g.getAttribute('uv');
    const pos = uv.array;
    // PlaneGeometry 顶点顺序：左上,右上,左下,右下
    pos[0] = u0; pos[1] = vTop;
    pos[2] = u1; pos[3] = vTop;
    pos[4] = u0; pos[5] = vBot;
    pos[6] = u1; pos[7] = vBot;
    uv.needsUpdate = true;
    if (rotY) g.rotateY(rotY);
    g.translate(x, y, z);
    if (colorHex) setColor(g, colorHex);
    return g;
}

/* ------------------------------------------------------------
   昼夜关键帧
   ------------------------------------------------------------
   9 行等距表（t = 0 / 5 / 6.6 / 9 / 15 / 18.2 / 19.6 / 21 / 24），
   相邻行之间线性插值。颜色全部来自 art/palette.js 的三套调色板，
   这里只负责「几点用哪套、多亮、多少霓虹」。
   ------------------------------------------------------------ */

/** 把调色板展开成一行关键帧 */
function paletteRow(t, pal, { sun, neon, amb, stars }) {
    return {
        t,
        amb,
        sun,
        sunCol: pal.sun,
        hemiSky: pal.hemiSky,
        hemiGnd: pal.hemiGnd,
        fog: pal.fog,
        fogD: pal.fogD,
        skyTop: pal.skyTop,
        skyMid: pal.skyMid,
        skyHor: pal.skyHor,
        neon,
        stars,
    };
}

const DAY_KEYS = [
    // 路面自发光已归零，夜的亮度全部来自半球光 + 月光。ACES 的 toe 会把
    // 低照度压掉约 4 倍，所以夜里的 amb 必须比白天高才落到「看得清但仍是夜」。
    paletteRow(0, NIGHT, { sun: 0.80, neon: 0.55, amb: 7.60, stars: 0.95 }),   // 深夜
    paletteRow(5, NIGHT, { sun: 0.85, neon: 0.50, amb: 7.70, stars: 0.88 }),   // 拂晓前
    paletteRow(6.6, DAY, { sun: 0.95, neon: 0.30, amb: 2.60, stars: 0.10 }),   // 日出（玩家起始时刻）
    paletteRow(9, DAY, { sun: 2.30, neon: 0.06, amb: 1.05, stars: 0.0 }),      // 上午
    paletteRow(15, DAY, { sun: 2.35, neon: 0.05, amb: 1.06, stars: 0.0 }),     // 下午
    paletteRow(18.2, DUSK, { sun: 1.10, neon: 0.28, amb: 1.60, stars: 0.0 }),  // 日落
    paletteRow(19.6, DUSK, { sun: 0.90, neon: 0.45, amb: 4.40, stars: 0.35 }), // 蓝调
    paletteRow(21, NIGHT, { sun: 0.80, neon: 0.55, amb: 7.40, stars: 0.92 }),  // 入夜
    paletteRow(24, NIGHT, { sun: 0.80, neon: 0.55, amb: 7.60, stars: 0.95 }),  // 回到深夜
];

const _colA = new THREE.Color();
const _colB = new THREE.Color();

function sampleDay(t) {
    t = ((t % 24) + 24) % 24;
    let a = DAY_KEYS[0];
    let b = DAY_KEYS[DAY_KEYS.length - 1];
    for (let i = 0; i < DAY_KEYS.length - 1; i++) {
        if (t >= DAY_KEYS[i].t && t <= DAY_KEYS[i + 1].t) {
            a = DAY_KEYS[i];
            b = DAY_KEYS[i + 1];
            break;
        }
    }
    const span = b.t - a.t;
    const k = span > 0 ? clamp((t - a.t) / span, 0, 1) : 0;
    const mix = (x, y) => lerp(x, y, k);
    const mixCol = (x, y) => _colA.set(x).lerp(_colB.set(y), k).getHex();
    return {
        amb: mix(a.amb, b.amb),
        sun: mix(a.sun, b.sun),
        sunCol: mixCol(a.sunCol, b.sunCol),
        hemiSky: mixCol(a.hemiSky, b.hemiSky),
        hemiGnd: mixCol(a.hemiGnd, b.hemiGnd),
        fog: mixCol(a.fog, b.fog),
        fogD: mix(a.fogD, b.fogD),
        skyTop: mixCol(a.skyTop, b.skyTop),
        skyMid: mixCol(a.skyMid, b.skyMid),
        skyHor: mixCol(a.skyHor, b.skyHor),
        neon: mix(a.neon, b.neon),
        stars: mix(a.stars, b.stars),
    };
}

/* ------------------------------------------------------------
   地标造型
   ------------------------------------------------------------ */

function landmarkBuilder(x, z, colliders, extra, baseY, yaw = 0) {
    const struct = [];
    const glow = [];
    const gy = baseY || 0;
    /* 局部坐标 → 世界坐标：yaw 只支持 90°（绕地标中心）。
       闸门这类「必须横跨道路」的地标用它转向 —— 否则闸墩会直接站在车道里。 */
    const q = Math.abs(yaw) > 1e-6;
    const px = (lx, lz) => x + (q ? lz : lx);
    const pz = (lx, lz) => z + (q ? -lx : lz);
    const pw = (w, d) => (q ? d : w);
    const pd = (w, d) => (q ? w : d);
    const prot = (rot) => {
        if (!q || !rot) return rot;
        const o = {};
        if (rot.x) o.z = -rot.x;
        if (rot.z) o.x = rot.z;
        if (rot.y) o.y = rot.y;
        return o;
    };
    const api = {
        x: x,
        z: z,
        struct: struct,
        glow: glow,
        box(w, h, d, lx, ly, lz, color, rot) {
            const g = boxGeo(pw(w, d), h, pd(w, d), 0, 0, 0, color, prot(rot));
            g.translate(px(lx, lz), gy + ly, pz(lx, lz));
            struct.push(g);
            return g;
        },
        glowBox(w, h, d, lx, ly, lz, color, rot) {
            const g = boxGeo(pw(w, d), h, pd(w, d), 0, 0, 0, null, prot(rot));
            setGlow(g, color);
            g.translate(px(lx, lz), gy + ly, pz(lx, lz));
            glow.push(g);
            return g;
        },
        cyl(rt, rb, h, seg, lx, ly, lz, color, rot) {
            const g = cylGeo(rt, rb, h, seg, 0, 0, 0, color, rot);
            g.translate(px(lx, lz), gy + ly, pz(lx, lz));
            struct.push(g);
            return g;
        },
        sphere(r, lx, ly, lz, color) {
            const g = new THREE.SphereGeometry(r, 10, 8);
            setGlow(g, color);
            g.translate(x + lx, gy + ly, z + lz);
            glow.push(g);
            return g;
        },
        cone(r, h, seg, lx, ly, lz, color, rot) {
            const g = cylGeo(0.05, r, h, seg, 0, 0, 0, color, rot);
            g.translate(x + lx, gy + ly, z + lz);
            struct.push(g);
            return g;
        },
        glowCyl(rt, rb, h, seg, lx, ly, lz, color, rot) {
            const g = cylGeo(rt, rb, h, seg, 0, 0, 0, null, rot);
            setGlow(g, color);
            g.translate(px(lx, lz), gy + ly, pz(lx, lz));
            glow.push(g);
            return g;
        },
        quad(w, d, lx, ly, lz, color) {
            const g = quadGeo(pw(w, d), pd(w, d), 0, 0, 0, color);
            g.translate(px(lx, lz), gy + ly, pz(lx, lz));
            struct.push(g);
            return g;
        },
        sign(index, w, h, lx, ly, lz, rotY, color) {
            const g = neonSignGeo(index, w, h, 0, 0, 0, rotY, color, extra.neonLayoutV);
            g.translate(x + lx, gy + ly, z + lz);
            if (extra.signGeosV) pushChunked(extra.signGeosV, g);
            else struct.push(g);
            return g;
        },
        collider(lx, lz, hw, hd, h) {
            colliders.push({ x: px(lx, lz), z: pz(lx, lz), hw: q ? hd : hw, hd: q ? hw : hd, h: gy + h });
        },
    };
    return api;
}

/** 各式地标：返回 { tick(t, night) } 供动画使用 */
/** 构建器支持的 18 种地标 kind —— 必须与 mapdata.js 的 LANDMARKS.kind 集合完全一致。
 *  _smoke.mjs 会断言两者相等，防止「数据加了地标、渲染没实现」的静默缺楼。 */
export const LANDMARK_KINDS = [
    'wugong', 'ropeway', 'radio', 'transmitter', 'hq', 'studio',
    'police', 'hospital', 'market', 'safehouse', 'club', 'hangar',
    'apartment', 'gates', 'archive', 'depot', 'coastguard', 'press',
];

function buildLandmarkShape(kind, lm, colliders, extra) {
    const gy = lm.gy || 0;
    const b = landmarkBuilder(lm.x, lm.z, colliders, extra, gy, lm.yaw || 0);
    let tick = null;

    switch (kind) {
        case 'radio': {
            // 山城半山转播小屋 + 青瓦飞檐坡顶 + 发射铁塔
            b.box(11.4, 4.6, 9.2, 0, 2.3, 0, '#bfa174');
            for (const s of [-1, 1]) {
                b.box(13.2, 0.42, 5.8, 0, 5.4, s * 2.5, '#3b404c', { x: s * 0.30 });
            }
            b.box(13.4, 0.45, 0.5, 0, 6.4, 0, '#5a606e');
            b.box(4.6, 0.5, 2.4, 0, 0.25, 5.8, '#8a6a4a');
            b.cyl(0.14, 0.18, 17, 6, -3.4, 13, -2.6, '#9aa0aa');
            b.box(3.8, 0.14, 0.14, -3.4, 18.2, -2.6, '#9aa0aa');
            b.box(2.6, 0.14, 0.14, -3.4, 15.2, -2.6, '#9aa0aa');
            b.glowBox(0.45, 0.45, 0.45, -3.4, 21.6, -2.6, '#3df0ff');
            b.glowBox(2.4, 1.5, 0.25, 0, 2.8, 4.7, '#ffcf82');
            b.glowBox(1.4, 1.2, 0.2, 3.6, 2.6, 4.7, '#ffdca0');
            b.collider(0, 0, 5.8, 4.8, 5.6);
            break;
        }
        case 'transmitter': {
            // 南山老电视塔：八角基座 + 锥形桁架钢塔 + 双层发光悬挑观光球 + 微波雷达碟 + 红色航障灯
            const H = 44;
            b.cyl(5.2, 6.4, 3.2, 8, 0, 1.6, 0, '#5a606a');
            b.cyl(4.4, 5.2, 2.0, 8, 0, 4.0, 0, '#727984');
            for (let i = 0; i < 4; i++) {
                const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
                b.box(0.58, H, 0.58, Math.cos(a) * 2.4, H / 2, Math.sin(a) * 2.4, '#7d838d', {
                    x: Math.sin(a) * 0.055, z: -Math.cos(a) * 0.055,
                });
            }
            for (let lv = 6; lv <= H - 4; lv += 5) {
                const r = 2.9 * (1 - lv / H * 0.52);
                b.box(r * 2, 0.28, 0.28, 0, lv, 0, '#8b919b');
                b.box(0.28, 0.28, r * 2, 0, lv, 0, '#8b919b');
                b.box(r * 2.1, 0.2, 0.2, 0, lv + 2.5, 0, '#767c86', { z: 0.20 });
            }
            // 双层悬挑观光大厅 + 环形蓝青霓虹窗带 + 微波天线锅
            b.cyl(6.2, 4.6, 2.8, 12, 0, 31.4, 0, '#4d5768');
            b.glowCyl(6.45, 6.45, 1.35, 12, 0, 32.8, 0, '#3df0ff');
            b.cyl(4.8, 6.2, 2.0, 12, 0, 34.4, 0, '#5d687a');
            b.cyl(4.0, 3.2, 1.6, 12, 0, 36.2, 0, '#444e5e');
            b.box(7.2, 0.5, 7.2, 0, H + 0.3, 0, '#6d747e');
            b.cyl(0.16, 0.26, 13, 6, 0, H + 6.8, 0, '#aeb4bd');
            for (let i = 0; i < 3; i++) {
                const a = (i / 3) * Math.PI * 2;
                b.box(0.12, 30, 0.12, Math.cos(a) * 6.5, 15, Math.sin(a) * 6.5, '#6f757e', { z: Math.cos(a) * 0.32, x: Math.sin(a) * 0.32 });
            }
            b.collider(0, 0, 3.6, 3.6, H);
            const beacon = new THREE.Mesh(
                new THREE.SphereGeometry(0.95, 12, 10),
                new THREE.MeshBasicMaterial({ color: 0xff2a2a, toneMapped: false })
            );
            beacon.position.set(lm.x, gy + H + 13.5, lm.z);
            extra.extraMeshes.push(beacon);
            tick = (t) => {
                const on = (t % 2) < 1.0;
                beacon.material.color.setHex(on ? 0xff2a2a : 0x300505);
                beacon.visible = true;
            };
            break;
        }
        case 'hq': {
            // 潮汐局总部：来福士意象双塔 + 高空发光天桥连廊 + 竖向结构肋条 + 屋顶停机坪
            for (const ox of [-7.5, 7.5]) {
                const g = boxGeo(11, 58, 13, 0, 0, 0, '#7f96b8');
                applyFacadeUV(g, 11, 58, 13, 3.2);
                g.translate(lm.x + ox, gy + 29, lm.z);
                pushChunked(extra.glassGeos, g);
                b.box(12.2, 1.4, 14.2, ox, 58.6, 0, '#39445c');
                b.box(11.6, 56, 0.55, ox, 28, 6.7, '#4c5c78');
                // 东塔的桅杆挪到塔身边缘，给屋顶停机坪留出中心
                b.cyl(0.28, 0.42, 9, 6, ox, 63.5, ox > 0 ? 5.5 : 0, '#9aa3ae');
            }
            // 横跨双塔的高空水晶连廊天桥（带青色灯带）
            b.box(18, 4.2, 7.2, 0, 44.0, 0, '#41506b');
            b.glowBox(15, 1.9, 7.45, 0, 44.0, 0, '#7ce8ff');
            b.box(22, 0.9, 14, 0, 4.0, 0, '#2c3548');
            /* 停机坪放在东塔屋顶：旧位置在 z=+21（比 30 m 地块多出 6 m），
               正好压在相邻地块的高层楼体里；屋顶坪也更接近来福士的意象。
               塔顶屋面顶标高 = 58.6 + 0.7 = 59.3。 */
            b.cyl(4.6, 4.6, 0.35, 20, 7.5, 59.5, 0, '#2e3440');
            b.box(0.62, 0.14, 4.0, 7.5, 59.75, 0, '#e8e8e8');
            b.box(3.0, 0.14, 0.62, 7.5, 59.75, 0, '#e8e8e8');
            b.collider(-7.5, 0, 6.0, 7.0, 58);
            b.collider(7.5, 0, 6.0, 7.0, 58);
            const board = new THREE.Mesh(
                new THREE.PlaneGeometry(18, 4.6),
                new THREE.MeshBasicMaterial({ map: extra.hqSignTex, transparent: true, toneMapped: false })
            );
            board.position.set(lm.x, gy + 49.0, lm.z + 4.1);
            extra.extraMeshes.push(board);
            const boardGlow = new THREE.Mesh(
                new THREE.PlaneGeometry(18, 4.6),
                new THREE.MeshBasicMaterial({
                    map: extra.hqSignTex, transparent: true, blending: THREE.AdditiveBlending,
                    depthWrite: false, toneMapped: false, opacity: 0,
                })
            );
            boardGlow.position.copy(board.position);
            extra.extraMeshes.push(boardGlow);
            extra.glowOverlays.push(boardGlow);
            break;
        }
        case 'studio': {
            // 大平顶棚 + 摄影灯 + 侧门
            b.box(32, 11, 25, 0, 5.5, 0, '#9aa3ad');
            b.box(34, 0.9, 27, 0, 11.3, 0, '#5c646e');
            /* ---- 立面：竖向波纹肋（每 2.5 m，深 8%）+ 两条腰线 ----
               32×25 m 的大棚原本四面都是白板，肋条给墙面一条竖向节奏，
               腰线把 11 m 高的墙分成三段，远看不再是「一块大灰板」。 */
            for (let i = 0; i < 10; i++) {
                const zr = -11.25 + i * 2.5;
                for (const s of [-1, 1]) b.box(0.12, 11, 0.16, s * 16, 5.5, zr, '#8e969f');
            }
            for (let i = 0; i < 13; i++) {
                const xr = -15 + i * 2.5;
                for (const s of [-1, 1]) {
                    if (s > 0 && Math.abs(xr) > 3.6 && Math.abs(xr) < 10.4) continue; // 让开卷帘门
                    b.box(0.16, 11, 0.12, xr, 5.5, s * 12.5, '#8e969f');
                }
            }
            for (const ly of [6.2, 8.2]) b.box(32.4, 0.3, 25.4, 0, ly, 0, '#6f7780');
            // 正面两个卷帘门（6×5 m）+ 门楣灯
            for (const dx of [-7, 7]) {
                b.box(6, 5, 0.3, dx, 2.5, 12.62, '#3a4149');
                b.box(6.4, 0.28, 0.42, dx, 5.15, 12.64, '#5b636d');
                b.glowBox(6.4, 0.3, 0.36, dx, 5.44, 12.66, '#ffe0a8');
            }
            // 侧墙一排高窗（1.2×1.6，深蓝）
            for (let i = 0; i < 5; i++) {
                const wz = -8 + i * 4;
                b.box(0.06, 1.8, 1.4, 16.04, 9.6, wz, '#7d8791');
                b.box(0.12, 1.6, 1.2, 16.07, 9.6, wz, '#2f4a68');
            }
            // 屋顶通风帽 ×3
            for (const vx of [-9, 0, 9]) {
                b.cyl(0.95, 1.05, 1.0, 10, vx, 12.4, -4.0, '#5f6873');
                b.box(2.1, 0.16, 2.1, vx, 12.98, -4.0, '#4c545e');
            }
            b.box(0.5, 7, 9, 16.2, 3.5, 0, '#3d4550');
            b.box(6, 0.6, 4, 20, 8, 0, '#4c545e');
            for (let i = 0; i < 3; i++) {
                const px = -10 + i * 10;
                b.cyl(0.25, 0.3, 9, 6, px, 4.5, 16, '#6a7178');
                b.sphere(1.5, px, 9.6, 16, '#fff2c0');
            }
            b.box(24, 0.4, 12, 0, 0.2, 20, '#3b4048');
            b.collider(0, 0, 16.5, 13, 11.5);
            break;
        }
        case 'police': {
            // 雾都市警总部：对称指挥翼楼 + 门厅廊柱 + 蓝色警徽灯带 + 通讯天线球罩 + 动态警灯
            b.box(24, 10, 17, 0, 5, 0, '#aeb6c2');
            b.box(25.5, 0.8, 18.5, 0, 10.3, 0, '#363d48');
            b.glowBox(24.8, 0.25, 17.8, 0, 9.6, 0, '#38a8ff');
            b.box(9, 0.5, 4.4, 0, 5.2, 10.6, '#444c58');
            b.cyl(0.32, 0.38, 5.2, 8, -3.5, 2.6, 11.6, '#8f98a6');
            b.cyl(0.32, 0.38, 5.2, 8, 3.5, 2.6, 11.6, '#8f98a6');
            b.box(0.6, 4.6, 8, 12.2, 2.3, 0, '#39404a');
            b.cyl(0.3, 0.3, 6, 6, 9, 3, 9.5, '#8a919b');
            b.box(3.2, 1.4, 3.2, 5, 11.2, -3, '#586270');
            b.cyl(0.12, 0.16, 4.5, 6, -6, 13.0, -4, '#a2aab8');
            b.collider(0, 0, 12.4, 8.8, 10.6);
            const red = new THREE.Mesh(
                new THREE.BoxGeometry(2.8, 0.9, 1.4),
                new THREE.MeshBasicMaterial({ color: 0xff2222, toneMapped: false })
            );
            red.position.set(lm.x - 1.7, gy + 11.3, lm.z);
            const blue = new THREE.Mesh(
                new THREE.BoxGeometry(2.8, 0.9, 1.4),
                new THREE.MeshBasicMaterial({ color: 0x2255ff, toneMapped: false })
            );
            blue.position.set(lm.x + 1.7, gy + 11.3, lm.z);
            extra.extraMeshes.push(red, blue);
            tick = (t) => {
                const p = (t * 2.4) % 2;
                red.material.color.setHex(p < 1 ? 0xff2222 : 0x220707);
                blue.material.color.setHex(p < 1 ? 0x111133 : 0x2255ff);
            };
            break;
        }
        case 'hospital': {
            // 渝中中心医院：医疗主楼 + 救护车急诊雨棚立柱 + 双面发光红十字 + 屋顶停机坪
            b.box(27, 17, 15, 0, 8.5, 0, '#eef2f5');
            b.box(28.2, 0.8, 16.2, 0, 17.4, 0, '#7e94a8');
            /* ---- 立面细节 ----
               27×17 m 的白板墙在出生点正前方，原本一片空白。四道层间分缝绕四周，
               再加窗格：±z 长面每层 7 列、±x 短面每层 4 列。
               墙是实心盒体（没有墙洞），所以窗套做成贴在墙上的浅灰底板（凸 0.06 m），
               深蓝灰玻璃再比底板凸 0.06 m —— 远看就是一圈浅窗套里的深色窗。
               每层用固定种子挑 2~3 扇点灯，不扰动城市 rng。 */
            for (let lv = 1; lv <= 4; lv++) {
                b.box(27.3, 0.18, 15.3, 0, lv * 3.2, 0, '#caced0');
            }
            const hsFloorY = [4.8, 8.0, 11.2, 14.9];
            const hsWinZ = [-3, -2, -1, 0, 1, 2, 3].map((i) => i * 3.6);
            const hsWinX = [-1.5, -0.5, 0.5, 1.5].map((i) => i * 3.75);
            const hsRng = makeRng(0x51e2d7);
            for (const fy of hsFloorY) {
                const slots = [];
                for (const s of [-1, 1]) {
                    for (const ox of hsWinZ) {
                        if (s > 0 && ox === 0 && fy > 10) continue; // 让开正面红十字
                        b.box(1.45, 1.9, 0.06, ox, fy, s * 7.53, '#c9ced4');
                        b.box(1.25, 1.7, 0.12, ox, fy, s * 7.56, '#37506b');
                        slots.push({ x: ox, z: s * 7.61, on: 'z' });
                    }
                    for (const oz of hsWinX) {
                        b.box(0.06, 1.9, 1.45, s * 13.53, fy, oz, '#c9ced4');
                        b.box(0.12, 1.7, 1.25, s * 13.56, fy, oz, '#37506b');
                        slots.push({ x: s * 13.61, z: oz, on: 'x' });
                    }
                }
                const nLit = 2 + Math.floor(hsRng() * 2);
                const used = new Set();
                for (let k = 0; k < nLit; k++) {
                    let pick = Math.floor(hsRng() * slots.length);
                    while (used.has(pick)) pick = (pick + 1) % slots.length;
                    used.add(pick);
                    const sl = slots[pick];
                    const col = hsRng() < 0.55 ? '#ffd9a0' : '#cfe6ff';
                    if (sl.on === 'x') b.glowBox(0.06, 1.6, 1.15, sl.x, fy, sl.z, col);
                    else b.glowBox(1.15, 1.6, 0.06, sl.x, fy, sl.z, col);
                }
            }
            // 入口：深色门厅 + 双开玻璃门 + 雨棚边灯 + 红色急救灯箱
            b.box(8, 4.6, 0.5, 0, 2.3, 7.75, '#2e3947');
            b.glowBox(2.4, 3.0, 0.12, -2.1, 1.55, 8.02, '#dfeefc');
            b.glowBox(2.4, 3.0, 0.12, 2.1, 1.55, 8.02, '#dfeefc');
            b.glowBox(9.6, 0.16, 0.16, 0, 3.9, 12.5, '#dff2ff');
            b.glowBox(1.6, 0.7, 0.3, 0, 5.2, 7.9, '#ff2b3c');
            b.box(10, 0.5, 5.2, 0, 4.2, 10.0, '#d8e0e8');
            b.cyl(0.32, 0.36, 4.2, 8, -4.2, 2.1, 11.8, '#8fa3b5');
            b.cyl(0.32, 0.36, 4.2, 8, 4.2, 2.1, 11.8, '#8fa3b5');
            /* ---- 西面入口 ----
               出生点正对的是 x=-13.5 的西立面（原来的急诊门厅只做在 +z 面，首层是一条白带）。
               西面补一套同样的门厅 + 双开玻璃门 + 挑出 5.2 m 的雨棚（两根柱落到人行道上）
               + 檐下灯带 + 红色急救灯箱，位置都避开 +z 入口、红十字与屋顶停机坪。 */
            b.box(0.5, 4.6, 8, -13.75, 2.3, 0, '#2e3947');
            b.glowBox(0.12, 3.0, 2.4, -14.02, 1.55, -2.1, '#dfeefc');
            b.glowBox(0.12, 3.0, 2.4, -14.02, 1.55, 2.1, '#dfeefc');
            b.box(5.2, 0.5, 10, -16.5, 4.2, 0, '#d8e0e8');
            b.cyl(0.32, 0.36, 4.2, 8, -17.0, 2.1, -4.2, '#8fa3b5');
            b.cyl(0.32, 0.36, 4.2, 8, -17.0, 2.1, 4.2, '#8fa3b5');
            b.glowBox(0.16, 0.16, 9.6, -14.2, 3.9, 0, '#dff2ff');
            b.glowBox(0.3, 0.7, 1.6, -14.1, 5.2, 0, '#ff2b3c');
            b.glowBox(1.4, 6.4, 0.5, 0, 12.6, 7.7, '#ff2b3c');
            b.glowBox(6.4, 1.4, 0.5, 0, 12.6, 7.7, '#ff2b3c');
            b.glowBox(1.4, 5, 0.5, 0, 18.6, 0, '#ff2b3c');
            b.glowBox(5, 1.4, 0.5, 0, 18.6, 0, '#ff2b3c');
            b.cyl(4.8, 4.8, 0.3, 18, 7.5, 17.95, 0, '#363c46');
            b.box(0.6, 0.14, 3.8, 7.5, 18.18, 0, '#e8eef5');
            b.box(2.8, 0.14, 0.6, 7.5, 18.18, 0, '#e8eef5');
            // 屋顶设备层 + 空调机组 + 三根排风管（停机坪在 +x 一侧，设备都收在 -x 一侧）
            b.box(7.6, 2.6, 5.6, -6.2, 19.1, -2.6, '#c4ccd4');
            b.box(7.9, 0.5, 5.9, -6.2, 20.05, -2.6, '#8f9aa4');
            b.box(2.4, 1.1, 1.8, -1.4, 18.35, 3.4, '#aeb7c0');
            for (const vx of [-9.8, -6.2, -2.6]) {
                b.cyl(0.32, 0.38, 2.2, 8, vx, 18.9, 2.4, '#9aa3ac');
            }
            b.collider(0, 0, 13.8, 7.8, 17.6);
            break;
        }
        case 'market': {
            // 十八梯夜市：开敞式市场大厅。
            // 柱网把棚顶撑起来，棚底压一层深色 soffit，下面是石板地坪与六组摊位，
            // 足迹仍是原来的 27×27（半径 13.5），只是不再有几片悬空的"托盘"。
            const HALL = 13.5;                    // 棚子半跨
            const FLOOR_Y = 0.93;                 // 地坪完成面
            const COL_H = 6.0;                    // 柱高
            const ROOF_Y = FLOOR_Y + COL_H;       // 柱顶 / 棚底标高
            const stallColors = ['#c85a5a', '#5ac8a0', '#c8b45a', '#7a6ad0', '#d07a3a'];
            // 基座（埋进地形）+ 地坪 + 中央石板铺装
            b.box(HALL * 2, 2.4, HALL * 2, 0, -0.6, 0, '#4a463c');
            b.box(HALL * 2 - 0.8, 0.42, HALL * 2 - 0.8, 0, FLOOR_Y - 0.21, 0, '#6f6a5c');
            b.box(HALL * 2 - 3.2, 0.06, HALL * 2 - 3.2, 0, FLOOR_Y + 0.01, 0, '#7d7768');
            // 柱网：外圈 12 根（中间留空当），从地坪顶到檐梁
            const colXs = [-11.4, -3.8, 3.8, 11.4];
            for (let a = 0; a < colXs.length; a++) {
                for (let c2 = 0; c2 < colXs.length; c2++) {
                    const cxp = colXs[a], czp = colXs[c2];
                    if (Math.abs(cxp) < 5 && Math.abs(czp) < 5) continue;
                    b.box(0.5, COL_H, 0.5, cxp, FLOOR_Y + COL_H / 2, czp, '#57544c');
                    b.box(0.9, 0.24, 0.9, cxp, FLOOR_Y + 0.12, czp, '#6b675c');
                    b.collider(cxp, czp, 0.45, 0.45, COL_H);
                }
            }
            // 檐梁（四边一圈，托住屋面板）
            for (const s of [-1, 1]) {
                b.box(HALL * 2 + 0.8, 0.5, 0.45, 0, ROOF_Y + 0.1, s * 13.2, '#5f5a4e');
                b.box(0.45, 0.5, HALL * 2 + 0.8, s * 13.2, ROOF_Y + 0.1, 0, '#5f5a4e');
            }
            // 深色棚底（从棚下抬头看到的 soffit）+ 屋面板
            b.box(HALL * 2 - 0.4, 0.16, HALL * 2 - 0.4, 0, ROOF_Y + 0.36, 0, '#3a352c');
            b.box(HALL * 2 + 0.6, 0.42, HALL * 2 + 0.6, 0, ROOF_Y + 0.66, 0, '#6a4436');
            // 屋面板四周的深红檐口，让棚顶有厚度
            for (const s of [-1, 1]) {
                b.box(HALL * 2 + 0.9, 0.8, 0.35, 0, ROOF_Y + 0.62, s * (HALL + 0.3), '#8a4a3a');
                b.box(0.35, 0.8, HALL * 2 + 0.9, s * (HALL + 0.3), ROOF_Y + 0.62, 0, '#8a4a3a');
            }
            // 屋脊采光带：架在屋面上的长条灯笼
            b.box(4.8, 1.4, 24, 0, ROOF_Y + 1.55, 0, '#5c4a3c');
            b.glowBox(3.4, 0.46, 22.4, 0, ROOF_Y + 1.56, 0, '#ffd9a0');
            // 六组摊位：柜台 + 四根立柱 + 条纹遮棚
            for (let i = 0; i < 6; i++) {
                const ang = (i / 6) * Math.PI * 2 + 0.32;
                const px = Math.cos(ang) * 9.2;
                const pz = Math.sin(ang) * 9.2;
                const yaw = -ang;                 // 摊位朝外摆
                const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
                b.box(5.2, 1.05, 2.6, px, FLOOR_Y + 0.52, pz, '#8a7f6a', { y: yaw });
                b.box(5.4, 0.12, 2.9, px, FLOOR_Y + 1.1, pz, '#b9ac92', { y: yaw });
                for (const off of [[-2.5, -1.2], [2.5, -1.2], [-2.5, 1.2], [2.5, 1.2]]) {
                    const ox = off[0] * cosY + off[1] * sinY;
                    const oz = -off[0] * sinY + off[1] * cosY;
                    b.box(0.14, 1.75, 0.14, px + ox, FLOOR_Y + 2.03, pz + oz, '#4d4a42');
                }
                b.box(5.8, 0.16, 3.2, px, FLOOR_Y + 2.98, pz, stallColors[i % stallColors.length], { y: yaw });
                b.collider(px, pz, 2.8, 1.7, 3.1);
            }
            /* ---- 街心花坛 + 石凳 ----
               大厅中央原来是 22×22 的空水泥地。加一个小八角石花坛（0.6 m 壁 + 土）、
               一棵黄桷树，外圈四张石凳；花坛半径收到 2.2 m（旧 3.2 m 太大，站在中心会穿进去），
               六组摊位仍在 9.2 m 外圈。 */
            const soilY = FLOOR_Y + 0.62;   // 土面比石壁压顶高 2 cm，实心池壁才看得见土
            b.cyl(2.0, 2.2, 0.6, 8, 0, FLOOR_Y + 0.3, 0, '#6b675c');
            b.cyl(1.86, 1.86, 0.18, 8, 0, soilY - 0.09, 0, '#3e3528');
            // 黄桷树：树干 3.8 m，三层树冠压在树干顶上方，最高一层 6.4 m（棚底 7.21 m）
            const trunkTop = soilY + 3.8;
            b.cyl(0.28, 0.38, 3.8, 6, 0, soilY + 1.9, 0, '#5a4432');
            b.cyl(1.5, 1.0, 1.2, 8, 0, trunkTop - 0.15, 0, '#3f6a3a');
            b.cyl(1.2, 0.8, 1.0, 8, 0, trunkTop + 0.3, 0, '#3f6a3a');
            b.cyl(0.9, 0.6, 0.8, 8, 0, trunkTop + 0.65, 0, '#3f6a3a');
            b.collider(0, 0, 2.2, 2.2, 1.2);
            // 四张石凳（3.0×0.35×0.7）收到 ±3.6：长边顺着花坛切向，两条 0.5×0.22×0.4 石腿
            for (const [sx2, sz2, alongZ] of [[3.6, 0, true], [-3.6, 0, true], [0, 3.6, false], [0, -3.6, false]]) {
                b.box(alongZ ? 0.7 : 3.0, 0.35, alongZ ? 3.0 : 0.7, sx2, FLOOR_Y + 0.395, sz2, '#8a8170');
                for (const l2 of [-1.1, 1.1]) {
                    if (alongZ) b.box(0.5, 0.22, 0.4, sx2, FLOOR_Y + 0.11, sz2 + l2, '#8a8170');
                    else b.box(0.4, 0.22, 0.5, sx2 + l2, FLOOR_Y + 0.11, sz2, '#8a8170');
                }
            }
            /* 中庭上方的暖红灯笼 ×6（半径 4 m 一圈，球形软边，不再是硬方块），
               各带一根细吊线接到棚底，给缩小的中心花坛补一圈暖光。 */
            const SOFFIT_Y = ROOF_Y + 0.28;       // 棚底（soffit 板底面）
            for (let i = 0; i < 6; i++) {
                const a = (i / 6) * Math.PI * 2 + Math.PI / 6;
                const lx = Math.cos(a) * 4.0;
                const lz = Math.sin(a) * 4.0;
                b.sphere(0.32, lx, 5.2, lz, '#ff7a4a');
                b.box(0.03, SOFFIT_Y - 5.52, 0.03, lx, (SOFFIT_Y + 5.52) / 2, lz, '#2a2620');
            }
            /* 串灯：18 颗灯泡统一高度（旧版有 0.5 m 起伏，环线接不上）+ 自发光灯线
               + 0.04 宽吊线（0.025 太细看不见）+ 灯座。灯线与灯座都走 glow，
               夜里能看见暖色微光；灯泡本体尺寸不变。 */
            const LIGHT_R = 12.2;
            const SEGS = 18;
            const ringY = FLOOR_Y + 3.9;                       // 灯线 = 灯泡中心 +0.2 m
            const segLen = 2 * LIGHT_R * Math.sin(Math.PI / SEGS);
            for (let i = 0; i < SEGS; i++) {
                const a = (i / SEGS) * Math.PI * 2;
                const lx = Math.cos(a) * LIGHT_R;
                const lz = Math.sin(a) * LIGHT_R;
                const by = FLOOR_Y + 3.7;
                b.sphere(0.4, lx, by, lz, ['#ffd27a', '#ff8ad8', '#8affd2'][i % 3]);
                const cordBot = by + 0.2;
                b.box(0.04, SOFFIT_Y - cordBot, 0.04, lx, (cordBot + SOFFIT_Y) / 2, lz, '#6a5a44');
                // 球半径 0.4：灯座落在球顶（中心 +0.48）才不会整颗埋进玻璃里
                b.glowBox(0.16, 0.16, 0.16, lx, by + 0.48, lz, '#6a5236');
                // 灯线：本灯 → 下一灯的弦，中点落在半径 12.2·cos(π/18) 处，18 段闭合
                const mid = a + Math.PI / SEGS;
                const mr = LIGHT_R * Math.cos(Math.PI / SEGS);
                b.glowBox(segLen, 0.05, 0.05, Math.cos(mid) * mr, ringY, Math.sin(mid) * mr,
                    '#6a5236', { y: -(mid + Math.PI / 2) });
            }
            /* 门口招牌：市场入口在东侧（相机从 +x 看），门头挂在东面 x=13.55。
               挂在 z=+7 而不是正中 z=0：站在入口正中时玩家身体会挡住招牌下半截（只剩「十」），
               挪到北侧后从入口看它落在右侧；吊杆 z=7±1.3 即 5.7 / 8.3，避开 z=3.8 / 11.4 的柱。
               背板 0.22×4.8×3.4，两根 0.08×0.08 吊杆从板顶接进棚板底（y 7.38），不落地柱；
               灯箱 rotY +π/2 让面朝 +x，入口方向能读全「十八梯」（图集第 3 格）。 */
            b.box(0.22, 4.8, 3.4, 13.55, 4.6, 7.0, '#2a2620');
            for (const hz of [5.7, 8.3]) {
                b.box(0.08, 0.5, 0.08, 13.55, 7.15, hz, '#2a2620');
            }
            b.sign(3, 3.0, 4.4, 13.68, 4.6, 7.0, Math.PI / 2, '#ff6bd6');
            break;
        }
        case 'safehouse': {
            // 洪崖洞巴渝吊脚楼：木撑吊脚底座 + 三层重檐坡顶 + 朱木走廊栏杆 + 满檐金暖灯笼
            for (const [sx, sz] of [[-4.2, -3.6], [4.2, -3.6], [-4.2, 3.6], [4.2, 3.6], [0, -3.6], [0, 3.6]]) {
                b.cyl(0.32, 0.38, 4.2, 6, sx, 2.1, sz, '#4a3628');
            }
            b.box(10.6, 0.45, 9.6, 0, 4.1, 0, '#5a4130');
            // 底层 + 一檐
            b.box(9.6, 3.2, 8.6, 0, 5.8, 0, '#b5a388');
            b.box(12.2, 0.42, 11.2, 0, 7.5, 0, '#363c48');
            // 二层退台 + 二檐
            b.box(8.0, 3.0, 7.2, 0, 9.1, 0, '#c2b195');
            b.box(10.6, 0.42, 9.8, 0, 10.7, 0, '#363c48');
            // 阁楼顶层 + 双坡瓦顶 + 屋脊翘角
            b.box(6.0, 2.6, 5.4, 0, 12.1, 0, '#c8b89b');
            for (const s of [-1, 1]) {
                b.box(8.2, 0.32, 3.8, 0, 13.8, s * 1.4, '#2d3340', { x: s * 0.36 });
            }
            b.box(8.4, 0.36, 0.45, 0, 14.7, 0, '#525b6b');
            // 铁门台阶 + 檐下暖灯串
            b.box(0.35, 3.4, 6.2, -3.2, 1.7, 5.4, '#4d5259');
            b.box(0.35, 3.4, 6.2, 3.2, 1.7, 5.4, '#4d5259');
            for (let i = -2; i <= 2; i++) {
                b.glowBox(0.45, 0.55, 0.45, i * 2.1, 7.1, 5.4, '#ffbd66');
                b.glowBox(0.40, 0.50, 0.40, i * 1.8, 10.3, 4.7, '#ffbd66');
            }
            b.glowBox(2.2, 1.4, 0.25, 0, 12.1, 2.8, '#ffd490');
            b.sign(4, 2.2, 5.8, 5.3, 6.4, 2.2, Math.PI / 2, '#ffae42');
            b.collider(0, 0, 5.4, 4.8, 14.5);
            break;
        }
        case 'club': {
            // 紫粉霓虹 + 大招牌
            b.box(21, 12, 16, 0, 6, 0, '#3a2350');
            b.box(22.4, 0.8, 17.4, 0, 12.4, 0, '#251539');
            for (let i = -2; i <= 2; i++) {
                b.glowBox(0.4, 8.5, 0.3, i * 4, 6.5, 8.2, i % 2 === 0 ? '#ff2e88' : '#c07bff');
                b.glowBox(0.4, 8.5, 0.3, i * 4, 6.5, -8.2, i % 2 === 0 ? '#ff2e88' : '#c07bff');
            }
            b.glowBox(4.6, 5, 0.3, 0, 2.6, 8.3, '#ff6bd6');
            b.box(9, 0.5, 4.5, 0, 5.6, 10, '#2c1b40');
            b.glowBox(9, 0.25, 0.3, 0, 5.35, 12.2, '#ff8ad8');
            b.collider(0, 0, 10.8, 8.3, 12.8);
            const board = new THREE.Mesh(
                new THREE.PlaneGeometry(13, 3.6),
                new THREE.MeshBasicMaterial({ map: extra.clubSignTex, transparent: true, toneMapped: false })
            );
            board.position.set(lm.x, gy + 14.6, lm.z + 8.4);
            const boardGlow = new THREE.Mesh(
                new THREE.PlaneGeometry(13, 3.6),
                new THREE.MeshBasicMaterial({
                    map: extra.clubSignTex, transparent: true, blending: THREE.AdditiveBlending,
                    depthWrite: false, toneMapped: false, opacity: 0,
                })
            );
            boardGlow.position.copy(board.position);
            extra.extraMeshes.push(board, boardGlow);
            extra.glowOverlays.push(boardGlow);
            break;
        }
        case 'hangar': {
            // 大弧顶机库 + 停机坪 + 塔台
            const R = 13.5;
            const SEG = 12;
            for (let i = 0; i < SEG; i++) {
                const a = (i / (SEG - 1)) * Math.PI;
                const chord = 2 * R * Math.sin(Math.PI / (2 * (SEG - 1))) + 0.5;
                b.box(chord, 0.7, 27, Math.cos(a) * R, Math.sin(a) * R, 0, '#9aa3ab', { z: a + Math.PI / 2 });
            }
            b.box(30, 1, 2, 0, 0.5, 13.5, '#7d868e');
            b.box(9, 13, 0.8, -10, 6.5, 13.8, '#8d959d');
            b.box(9, 13, 0.8, 10, 6.5, 13.8, '#8d959d');
            b.box(11, 2, 0.8, 0, 12.2, 13.8, '#8d959d');
            b.quad(70, 46, 0, 0.08, 0, '#3b4048');
            b.box(6.5, 13, 6.5, 26, 6.5, -8, '#c3cad2');
            b.box(8.5, 4, 8.5, 26, 15, -8, '#7f97ad');
            b.cyl(0.3, 0.4, 6, 6, 26, 20, -8, '#9aa3ae');
            b.glowBox(8.6, 0.5, 0.3, 26, 15, -3.9, '#8fd8ff');
            b.collider(0, 0, 14.5, 13.6, 14);
            b.collider(26, -8, 4.5, 4.5, 17);
            break;
        }
        case 'apartment': {
            // 渝中江景塔楼：架空石柱门厅 + 退台公寓主体 + 错层景观阳台 + 温暖窗灯（告别迈阿密粉绿泳池）
            for (const sx of [-6.5, 0, 6.5]) {
                b.box(1.4, 3.6, 1.4, sx, 1.8, 5.2, '#5a6270');
                b.box(1.4, 3.6, 1.4, sx, 1.8, -5.2, '#5a6270');
            }
            const g = boxGeo(17, 20, 13, 0, 0, 0, '#9fa8b6');
            applyFacadeUV(g, 17, 20, 13, 3.2);
            g.translate(lm.x, gy + 13.2, lm.z);
            pushChunked(extra.wallGeos, g);
            b.box(18.2, 0.8, 14.2, 0, 23.5, 0, '#444d5c');
            for (let i = 0; i < 6; i++) {
                b.box(17.8, 0.32, 1.8, 0, 5.6 + i * 3.0, 7.3, '#c8cdd6');
                b.box(0.32, 1.0, 1.8, -8.7, 6.2 + i * 3.0, 7.3, '#5c6472');
                b.box(0.32, 1.0, 1.8, 8.7, 6.2 + i * 3.0, 7.3, '#5c6472');
            }
            b.glowBox(2.2, 2.2, 0.25, 0, 2.2, 5.6, '#ffd490');
            b.glowBox(14.0, 0.25, 0.3, 0, 23.5, 7.2, '#3df0ff');
            b.collider(0, 0, 8.8, 6.8, 23.8);
            break;
        }
        case 'gates': {
            // 八号闸门控制室：混凝土闸墩 + 钢闸梁 + 闸门叶片
            const pierH = 16 + (lm.yaw ? 8.3 : 0);
            b.box(6, pierH, 6, -12, pierH / 2, 0, '#9aa0a6');
            b.box(6, pierH, 6, 12, pierH / 2, 0, '#9aa0a6');
            b.box(7, 1.2, 9, -12, 0.6, -7, '#8d949b');
            b.box(7, 1.2, 9, 12, 0.6, -7, '#8d949b');
            b.box(30, 3, 3, 0, 15.5 + (lm.yaw ? 8.3 : 0), 0, '#aab0b6');
            b.box(31, 0.6, 4.4, 0, 17.4 + (lm.yaw ? 8.3 : 0), 0, '#8d949b');
            /* 三片闸门叶片（向水侧延伸）。
               横跨道路时（yaw≠0）把叶片整体吊起：留出 8.5 m 的净空，
               车从闸下过 —— 否则叶片垂到路面，车会从铁皮里穿过去。 */
            const leafLift = lm.yaw ? 8.3 : 0;
            for (let i = -1; i <= 1; i++) {
                b.box(9, 9.5, 0.8, i * 10, 5 + leafLift, -2.2, '#5f6a72', { z: 0.03 });
                b.box(9.6, 0.6, 1.4, i * 10, 10 + leafLift, -2.2, '#7c868e', { z: 0.03 });
                b.cyl(0.5, 0.5, 2.4, 8, i * 10, 11.6 + leafLift, -2.2, '#5a636b');
            }
            // 顶部控制室
            b.box(6, 5, 4, 0, 19.5 + (lm.yaw ? 8.3 : 0), 0, '#b4b8bc');
            b.box(6.6, 0.5, 4.6, 0, 22.2 + (lm.yaw ? 8.3 : 0), 0, '#7d858d');
            b.glowBox(4, 1.7, 0.3, 0, 19.8 + (lm.yaw ? 8.3 : 0), 2.15, '#e6f2ff');
            b.glowBox(1.7, 1.7, 0.3, 3.15, 19.8 + (lm.yaw ? 8.3 : 0), 0, '#e6f2ff');
            // 两侧引桥
            b.quad(6, 14, -19, 0.16, 0, '#5a5f66');
            b.quad(6, 14, 19, 0.16, 0, '#5a5f66');
            b.collider(-12, 0, 3.1, 3.1, pierH);
            b.collider(12, 0, 3.1, 3.1, pierH);
            // 顶部琥珀警示灯（闪烁）
            const warn = new THREE.Mesh(
                new THREE.SphereGeometry(0.75, 10, 8),
                new THREE.MeshBasicMaterial({ color: 0xffb020, toneMapped: false })
            );
            warn.position.set(lm.x, gy + 23.2 + (lm.yaw ? 8.3 : 0), lm.z);
            extra.extraMeshes.push(warn);
            tick = (t) => {
                warn.material.color.setHex((t % 1.4) < 0.7 ? 0xffb020 : 0x3a2405);
            };
            break;
        }
        case 'archive': {
            // 维西港档案馆：三层石造建筑 + 壁柱 + 门廊
            b.box(22, 16, 14, 0, 8, 0, '#d6c9a6');
            b.box(23, 0.8, 15, 0, 16.4, 0, '#b8ac8c');
            for (let i = 0; i < 6; i++) {
                b.box(0.9, 13, 0.6, -8.75 + i * 3.5, 6.5, 7.25, '#cabb98');
            }
            // 窄高窗，只点亮一半
            for (let i = 0; i < 6; i++) {
                for (let j = 0; j < 2; j++) {
                    if ((i + j) % 2 === 0) {
                        b.glowBox(1.1, 2.7, 0.25, -8.75 + i * 3.5, 3.4 + j * 7.2, 7.15, '#ffd08a');
                    } else {
                        b.box(1.1, 2.7, 0.25, -8.75 + i * 3.5, 3.4 + j * 7.2, 7.15, '#3b4048');
                    }
                }
            }
            // 门廊与台阶
            b.quad(13, 6, 0, 0.2, 10.5, '#c3b894');
            b.cyl(0.55, 0.65, 6.4, 10, -4.2, 3.2, 10.5, '#d2c6a4');
            b.cyl(0.55, 0.65, 6.4, 10, 4.2, 3.2, 10.5, '#d2c6a4');
            b.box(13, 0.45, 1.8, 0, 0.22, 7.6, '#c8bd99');
            b.box(15, 0.4, 1.8, 0, 0.2, 6.2, '#bfb48f');
            b.glowBox(2.2, 3, 0.3, 0, 2.6, 7.2, '#ffcf82');
            // 屋顶石匾
            b.box(7, 1.8, 0.7, 0, 17.6, 0, '#e0d6b8');
            // 侧面通风机组
            b.box(3.4, 2.4, 2.6, 12, 2.2, -2, '#8b9199');
            b.cyl(1.1, 1.1, 0.4, 12, 12, 3.4, -2, '#6f777f');
            b.collider(0, 0, 11.2, 7.2, 16.8);
            break;
        }
        case 'depot': {
            // Marsh & Boyle 工场：开放式钢车间 + 工程车
            b.quad(30, 22, 0, 0.1, 0, '#33383e');
            const postX = [-10, 10];
            const postZ = [-7, 7];
            for (const px of postX) {
                for (const pz of postZ) {
                    b.cyl(0.7, 0.9, 12, 10, px, 6, pz, '#7b828a');
                }
            }
            b.box(24, 0.7, 18, 0, 12.4, 0, '#697079');
            // 两台工程车
            b.box(4.6, 1.7, 2.5, -5, 1.15, 3, '#d4741f');
            b.box(2, 2.1, 2.3, -2.2, 1.6, 3, '#c26a1c');
            b.box(4.6, 1.7, 2.5, 4, 1.15, -3.5, '#d4741f');
            b.box(2, 2.1, 2.3, 6.8, 1.6, -3.5, '#c26a1c');
            // 脚手架
            for (let i = 0; i < 4; i++) {
                b.box(0.25, 7, 0.25, -13 + i * 2.2, 3.5, -9, '#8a9199');
            }
            b.box(8, 0.3, 0.3, -9.7, 5.5, -9, '#8a9199');
            b.box(8, 0.3, 0.3, -9.7, 2.5, -9, '#8a9199');
            // 围栏四段
            b.box(30, 0.35, 0.35, 0, 3, 14, '#5d646c');
            b.box(30, 0.35, 0.35, 0, 3, -14, '#5d646c');
            b.box(0.35, 0.35, 28, 15, 3, 0, '#5d646c');
            b.box(0.35, 0.35, 28, -15, 3, 0, '#5d646c');
            for (let i = -2; i <= 2; i++) {
                b.box(0.3, 3.2, 0.3, i * 7, 1.6, 14, '#656c74');
                b.box(0.3, 3.2, 0.3, i * 7, 1.6, -14, '#656c74');
            }
            // 探照灯塔
            b.cyl(0.3, 0.5, 16, 8, -14, 8, 10, '#8a9199');
            b.glowBox(1.7, 1.1, 1.1, -14, 16.6, 10, '#ffffff');
            b.sign(25, 3, 8, 11.6, 8.5, 8, 0, '#ffb44a');
            b.collider(-10, -7, 0.9, 0.9, 12.7);
            b.collider(10, 7, 0.9, 0.9, 12.7);
            b.collider(-3.6, 3, 2.6, 1.4, 2.6);
            b.collider(5.4, -3.5, 2.6, 1.4, 2.6);
            break;
        }
        case 'coastguard': {
            // 朝天门航务塔：船艏意象调度主楼 + 悬挑 360° 玻璃指挥塔台 + 外挂钢走廊 + 双雷达碟
            b.box(20, 14, 10, 0, 7, 0, '#e2e8f0');
            b.box(21.4, 0.7, 11.4, 0, 14.4, 0, '#5a7288');
            b.glowBox(20.6, 0.25, 10.6, 0, 14.0, 0, '#3df0ff');
            for (let i = 0; i < 3; i++) {
                b.glowBox(3.4, 1.7, 0.3, -5 + i * 5, 4 + i * 4, 5.15, '#dff0ff');
            }
            b.cyl(3.2, 4.6, 7, 10, 0, 18.2, 0, '#8cb8d4');
            b.glowCyl(4.4, 4.2, 1.6, 10, 0, 20.6, 0, '#7fe4ff');
            b.cyl(4.6, 4.6, 0.6, 10, 0, 22.1, 0, '#51667a');
            b.cyl(0.12, 0.16, 6.2, 6, 0, 25.4, 0, '#aeb4bd');
            b.box(3.6, 0.12, 0.12, 0, 25.8, 0, '#aeb4bd');
            b.box(2.4, 0.12, 0.12, 0, 27.0, 0, '#aeb4bd');
            b.cyl(4.4, 4.4, 0.4, 16, 10.4, 11, 0, '#f2f4f6', { x: Math.PI / 2 });
            b.cyl(0.7, 0.7, 2.4, 8, 10.4, 10, 0, '#8a9199');
            b.sign(29, 2.4, 6.4, -10.2, 9.6, 0, Math.PI / 2, '#7fd8ff');
            b.sign(30, 2.4, 6.4, -10.2, 3.6, 0, Math.PI / 2, '#ffffff');
            b.glowBox(0.5, 0.5, 0.5, -2.2, 3.4, 5.3, '#e8f4ff');
            b.glowBox(0.5, 0.5, 0.5, 2.2, 3.4, 5.3, '#e8f4ff');
            b.collider(0, 0, 10.2, 5.2, 14.8);
            b.collider(10.4, 0, 1.6, 1.6, 12);
            break;
        }
        case 'press': {
            // 渝光印刷所 / 老铅字楼：红砖体量 + 坡瓦屋檐 + 门廊石柱 + 纸捆墨桶 + 晾衣阳台
            b.box(14, 11, 8, 0, 5.5, 0, '#8a4a3a');
            /* ---- 主墙面 14 m > 12 m 且原本没有一扇窗 ----
               补两层窗格（±z 两个 14 m 长面，各 5 列）+ 砖墙分缝 + 入口雨棚 + 屋顶排气管。
               窗沿用档案馆的做法：深蓝窗片直接凸出砖墙 0.06 m，不再加窗套
               （砖墙面本身够碎，加一圈浅色边反而抢戏）。 */
            for (const s of [-1, 1]) {
                for (const fy of [5.6, 9.0]) {
                    for (let i = 0; i < 5; i++) {
                        // 与档案馆同一套窗做法：深色窗片直接贴在砖墙上
                        b.box(1.3, 1.7, 0.18, (i - 2) * 2.7, fy, s * 4.06, '#2f4a68');
                    }
                }
            }
            for (const ly of [4.4, 7.2]) b.box(14.24, 0.14, 8.24, 0, ly, 0, '#743d2f');
            // 入口雨棚 + 檐下灯带
            b.box(4.8, 0.18, 1.3, 0, 4.55, 4.65, '#4a4038');
            b.glowBox(4.2, 0.12, 0.16, 0, 4.44, 5.2, '#ffd08a');
            for (const s of [-1, 1]) {
                b.box(15.6, 0.4, 5.0, 0, 11.7, s * 2.1, '#4f2820', { x: s * 0.28 });
            }
            // 屋顶杂物：水箱 + 天线 + 三根排气管
            b.box(1.7, 1.3, 1.7, 4.2, 12.95, -0.6, '#6b7480');
            b.box(1.9, 0.18, 1.9, 4.2, 13.68, -0.6, '#4f565f');
            b.cyl(0.08, 0.1, 3.4, 6, -4.6, 13.5, -2.2, '#8d949c');
            for (const px of [-2.2, 0, 2.2]) {
                b.cyl(0.24, 0.3, 4.0, 8, px, 11.6, 1.6, '#5f6873');
                b.cyl(0.4, 0.42, 0.22, 8, px, 13.7, 1.6, '#4a505a');
            }
            b.box(15, 0.4, 3, 0, 3.6, 5.6, '#6b4a33');
            b.cyl(0.22, 0.24, 3.6, 8, -6, 1.8, 6.7, '#5b4130');
            b.cyl(0.22, 0.24, 3.6, 8, 6, 1.8, 6.7, '#5b4130');
            b.glowBox(7, 3.4, 0.3, 0, 2.4, 4.15, '#ffcf82');
            b.glowBox(1.8, 2.2, 0.25, 4.5, 9.2, 4.15, '#ffd08a');
            b.box(1.7, 0.5, 1.3, -5.6, 0.3, 5.4, '#e8e4d8');
            b.box(1.7, 0.5, 1.3, -5.6, 0.85, 5.4, '#dedacd');
            b.box(1.7, 0.5, 1.3, -3.6, 0.3, 5.9, '#e8e4d8');
            b.cyl(0.75, 0.65, 1.3, 12, 5.4, 0.65, 5.4, '#2f3a44');
            b.box(13, 0.3, 2.2, 0, 7.4, 4.6, '#7a5a42');
            const cloth = ['#d8d4cc', '#7f97ad', '#c06a5a', '#8fae7d', '#d8c48a'];
            for (let i = 0; i < 5; i++) {
                b.box(1.1, 1.4, 0.12, -4.6 + i * 2.3, 8.4, 5.6, cloth[i], { z: 0.06 });
            }
            b.sign(31, 1.7, 4.5, -7.2, 6.4, 4.3, Math.PI / 2, '#ffd08a');
            b.box(4, 2.2, 2.2, 9, 1.3, 2.2, '#a8322c');
            b.box(2, 1.7, 2, 9.8, 1.85, 2.2, '#8f2a25');
            b.cyl(0.55, 0.55, 0.4, 10, 7.2, 0.6, 2.2, '#2b2b30', { x: Math.PI / 2 });
            b.cyl(0.55, 0.55, 0.4, 10, 10.8, 0.6, 2.2, '#2b2b30', { x: Math.PI / 2 });
            b.collider(0, 0, 7.2, 4.2, 11.6);
            b.collider(9, 2.2, 2.3, 1.3, 2.5);
            break;
        }
        case 'wugong': {
            // 雾场九号井：八角井口泵座 + 工业矿井井架 + 双天轮绞车 + 青红警示光环与蒸汽管道
            b.cyl(8.2, 9.4, 2.6, 8, 0, 1.3, 0, '#5d636c');
            b.cyl(6.6, 6.6, 0.7, 8, 0, 2.9, 0, '#363b44');
            b.glowCyl(6.4, 6.4, 0.28, 12, 0, 3.25, 0, '#3df0ff');
            const LEG = 17;
            for (let i = 0; i < 4; i++) {
                const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
                b.box(0.55, LEG, 0.55, Math.cos(a) * 5.0, LEG / 2 + 2.6, Math.sin(a) * 5.0, '#8b919b', {
                    x: Math.sin(a) * 0.08, z: -Math.cos(a) * 0.08,
                });
            }
            for (let lv = 5; lv <= LEG; lv += 4) {
                b.box(8.8, 0.24, 0.24, 0, lv + 2.6, 0, '#7d838d');
                b.box(0.24, 0.24, 8.8, 0, lv + 2.6, 0, '#7d838d');
            }
            // 天轮双绞车轮 + 顶部机房与烟囱
            for (const oz of [-1.4, 1.4]) {
                b.cyl(2.2, 2.2, 0.35, 14, 0, LEG + 4.4, oz, '#b6bec8', { x: Math.PI / 2 });
            }
            b.box(10.4, 0.6, 10.4, 0, LEG + 2.6, 0, '#6d747e');
            b.box(4.6, 3.2, 4.6, 0, LEG + 6.4, 0, '#596069');
            b.cyl(1.1, 1.3, 5.5, 10, 0, LEG + 10.5, 0, '#8e959e');
            b.glowBox(4.8, 0.4, 4.8, 0, LEG + 8.1, 0, '#ff2e88');
            // 侧边调度房与蒸汽管线
            // 调度房收进地块：旧位置 -13（半宽 4.75）越过 15 m 格边 2.75 m，
            // 那段正好压在隔壁道路格的沥青带里（车道被楼角截断）。
            b.box(9.5, 4.4, 7.2, -10, 2.2, 3, '#6e5240');
            b.box(9.8, 0.45, 7.8, -10, 4.6, 3, '#4f3b30');
            b.cyl(0.55, 0.55, 12, 8, -6, 3.4, -5.5, '#6b7480', { z: Math.PI / 2 });
            b.glowBox(2.4, 1.4, 0.25, -10, 2.7, 6.7, '#ffd08a');
            b.sign(1, 2.8, 7.2, 13, 5.2, 0, Math.PI / 2, '#3df0ff');
            b.collider(0, 0, 6.8, 6.8, LEG + 6);
            b.collider(-10, 3, 4.8, 3.6, 4.6);
            break;
        }
        case 'ropeway': {
            // 长江索道站：坡檐站房 + 落地青玻璃立面 + 梯形钢索塔 + 悬空红白涂装发光长江索道吊厢
            b.box(16, 7.4, 12, 0, 3.7, 0, '#8f97a2');
            b.box(18.0, 0.7, 13.6, 0, 7.7, 0, '#3e4754');
            b.glowBox(13, 3.8, 0.3, 0, 4.3, 6.15, '#7fd8ff');
            b.sign(2, 2.4, 6.4, -8.3, 4.5, 0, -Math.PI / 2, '#ffd23d');
            const TOWER_H = 26;
            /* 塔架收进地块内（x=17 时塔顶平台伸到 21.8 m，越过 15 m 格边，
               正好插进隔壁地块那栋 88 m 高的住宅楼里）。 */
            for (let i = 0; i < 4; i++) {
                const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
                b.box(0.62, TOWER_H, 0.62, 10 + Math.cos(a) * 2.3, TOWER_H / 2, Math.sin(a) * 2.3, '#8b919b');
            }
            for (let lv = 5; lv <= TOWER_H - 2; lv += 5) {
                b.box(5.6, 0.24, 0.24, 10, lv, 0, '#7d838d');
                b.box(0.24, 0.24, 5.6, 10, lv, 0, '#7d838d');
            }
            b.box(9.6, 0.65, 4.2, 10, TOWER_H, 0, '#6d747e');
            // 双根主缆绳 + 悬空“长江索道”红奶油色经典吊厢 + 滑轮吊架
            for (const oz of [-0.6, 0.6]) {
                b.box(22, 0.14, 0.14, 4, 9.2, oz, '#aeb4bd', { z: 0.06 });
            }
            b.box(3.8, 1.3, 3.0, 5.5, 4.8, 0, '#c9342d');
            b.box(3.8, 1.8, 3.0, 5.5, 6.3, 0, '#ece8dc');
            b.box(4.0, 0.3, 3.2, 5.5, 7.3, 0, '#2a303a');
            b.glowBox(3.2, 1.3, 3.1, 5.5, 6.3, 0, '#ffe8a8');
            b.cyl(0.12, 0.12, 1.9, 6, 5.5, 8.2, 0, '#9aa3ae');
            b.box(1.4, 0.3, 1.6, 5.5, 9.1, 0, '#444b54');
            b.collider(0, 0, 8, 6, 7.8);
            b.collider(10, 0, 3, 3, TOWER_H);
            break;
        }
        default:
            break;
    }
    return { builder: b, tick: tick };
}

/* ------------------------------------------------------------
   主构建函数
   ------------------------------------------------------------ */

/**
 * 构建整座城市。
 * @param {THREE.Scene} scene
 * @param {object} map buildMap() 的结果
 * @param {object} opts { seed, quality, player, playerPos }
 */
export function buildCity(scene, map, opts = {}) {
    if (map && map.realMap) return buildRealCity(scene, map, opts);
    const rng = makeRng(opts.seed === undefined ? 20251121 : opts.seed);
    const cells = map.cells;
    const roadMask = map.road || map.isRoad;
    const greenMask = map.green || map.isGreen;
    const distMask = map.dist;

    const group = new THREE.Group();
    group.name = 'City';
    scene.add(group);

    const colliders = [];
    const landmarks = {};
    const ownedTextures = [];
    const ownedMaterials = [];
    const detailMeshes = [];
    /* 路灯灯头单独一组：纯自发光（MeshBasicMaterial、toneMapped:false、不投影、不发光的
       假光源），低画质也必须保留，否则夜里整座城没有一盏亮着的灯。可见性只跟灯的亮度
       （applyDaylight 里的 lampK）走，和窗灯同一条昼夜曲线。 */
    const lampHeadMeshes = [];

    const isRoad = (x, y) => x >= 0 && y >= 0 && x < MAP_W && y < MAP_H && roadMask[y * MAP_W + x] === 1;
    const isLand = (x, y) => x >= 0 && y >= 0 && x < MAP_W && y < MAP_H && cells[y * MAP_W + x] === 1;
    const isBridge = (x, y) => x >= 0 && y >= 0 && x < MAP_W && y < MAP_H && cells[y * MAP_W + x] === 2;
    const isWater = (x, y) => x < 0 || y < 0 || x >= MAP_W || y >= MAP_H || cells[y * MAP_W + x] === 0;
    const districtAt = (x, y) => {
        const d = distMask[y * MAP_W + x];
        return d >= 0 ? DISTRICTS[d] : null;
    };

    /* ---------------- 共享材质 ---------------- */

    const facadeWall = makeFacadeTextures('wall');
    const facadeWall2 = makeFacadeTextures('wall2');
    const facadeGlass = makeFacadeTextures('glass');
    const shopFront = makeShopfrontTexture();
    const roofTex = makeRoofTexture();
    // 街道面：沥青 / 人行道铺装 / 地形各一套（漫反射 + 粗糙度）
    const surfAsphalt = makeAsphaltTextures();
    const surfPaving = makePavingTextures();
    const surfTerrain = makeTerrainTextures();

    /* Gemini 生成的可平铺贴图（boot 里预加载；缺失时全为 null，保留程序化贴图）。
       纹理 tile 的「世界米数」由几何 UV（road 9m / walk 4.2m / facade 12.8m）决定，
       街道面稍后用 map.repeat 换成 4.0m / 2.8m，不动任何几何 UV。
       立面生成图本身就是 4 层 × 4 窗格 / 12.8m，与 applyFacadeUV 的周期一致，
       repeat 保持 1 即可复刻现有窗距；旧城 plaster 没有窗洞，需要与程序化
       窗格合成（makeHybridFacade），否则白天会变成一堵没有窗的墙。 */
    const texAsphalt = texture('asphalt');
    const texSidewalk = texture('sidewalk');
    const texFacadeConcrete = texture('facade_concrete');
    const texFacadeGlass = texture('facade_glass');
    const texFacadeOldtown = texture('facade_oldtown');
    // 只处理白天可见的窗洞玻璃；玻璃幕墙同样受益（深色分格不再纯黑）。
    const texFacadeConcreteDay = liftDaytimeWindows(texFacadeConcrete, 'facade_concrete');
    const texFacadeGlassDay = liftDaytimeWindows(texFacadeGlass, 'facade_glass');
    const facadeWall2Map = texFacadeOldtown ? makeHybridFacade(texFacadeOldtown, facadeWall2) : null;
    const waterNormal = makeWaterNormal();
    const glowTex = makeGlowTexture();
    const neonAtlasV = makeNeonAtlas(true);
    const neonAtlasH = makeNeonAtlas(false);
    const hqSignTex = makeSignboardTexture(['潮汐集团', 'TIDE GROUP'], 512, 160);
    const clubSignTex = makeSignboardTexture(['雾夜俱乐部', 'COBALT CLUB'], 512, 160);
    ownedTextures.push(facadeWall.map, facadeWall.emissive, facadeWall2.map, facadeWall2.emissive,
        facadeGlass.map, facadeGlass.emissive, shopFront.map, shopFront.emissive,
        roofTex, waterNormal, glowTex,
        surfAsphalt.map, surfAsphalt.rough, surfPaving.map, surfPaving.rough,
        surfTerrain.map, surfTerrain.rough,
        neonAtlasV.texture, neonAtlasH.texture, hqSignTex, clubSignTex);
    if (facadeWall2Map) ownedTextures.push(facadeWall2Map);
    if (texFacadeConcreteDay) ownedTextures.push(texFacadeConcreteDay);
    if (texFacadeGlassDay) ownedTextures.push(texFacadeGlassDay);

    const matWall = new THREE.MeshStandardMaterial({
        map: texFacadeConcreteDay || facadeWall.map, emissiveMap: facadeWall.emissive, emissive: 0xffffff, emissiveIntensity: 0,
        vertexColors: true, roughness: 0.86, metalness: 0,
    });
    const matGlass = new THREE.MeshStandardMaterial({
        map: texFacadeGlassDay || facadeGlass.map, emissiveMap: facadeGlass.emissive, emissive: 0xffffff, emissiveIntensity: 0,
        vertexColors: true, roughness: 0.18, metalness: 0.16, envMapIntensity: 1.6,
    });
    // 第二套住宅立面（与 matWall 交错使用，避免全城同一个花色）
    const matWall2 = new THREE.MeshStandardMaterial({
        map: facadeWall2Map || facadeWall2.map, emissiveMap: facadeWall2.emissive, emissive: 0xffffff, emissiveIntensity: 0,
        vertexColors: true, roughness: 0.9, metalness: 0,
    });
    const matShop = new THREE.MeshStandardMaterial({
        map: shopFront.map, emissiveMap: shopFront.emissive, emissive: 0xffffff, emissiveIntensity: 0,
        vertexColors: true, roughness: 0.42, metalness: 0.16, envMapIntensity: 1.25,
    });
    /* 生成立面的线性反照率远低于原程序化立面（sRGB 均值：混凝土 0.49 / 旧城 0.62 /
       玻璃 0.38，程序化墙底约 0.89），直接贴到 matWall 上会把背光立面压成黑块。
       这里用材质 color 做一次线性增益（不改 emissiveMap，夜间窗灯照常对齐）。
       4.0 是实测值：12:00 背光旧城墙面裁切亮度 76.5，程序化基线 74.3（+3%），
       落在 ±25% 目标内；砖缝/混凝土分格对比仍然清晰，没有洗白。 */
    const GEN_FACADE_GAIN = 4.0;
    if (texFacadeConcrete) matWall.color.setScalar(GEN_FACADE_GAIN);
    if (facadeWall2Map) matWall2.color.setScalar(GEN_FACADE_GAIN);
    if (texFacadeGlass) matGlass.color.setScalar(GEN_FACADE_GAIN);
    const matRoof = new THREE.MeshStandardMaterial({
        map: roofTex, vertexColors: true, roughness: 0.95, metalness: 0.0,
    });
    const matGround = new THREE.MeshStandardMaterial({
        map: surfTerrain.map, roughnessMap: surfTerrain.rough,
        vertexColors: true, roughness: 1.0, metalness: 0.0,
        emissive: 0x3a3050, emissiveIntensity: 0.0,
    });
    // 路面单独材质：适度湿地反光且保留路面清晰度
    const matRoad = new THREE.MeshStandardMaterial({
        map: texAsphalt || surfAsphalt.map, roughnessMap: surfAsphalt.rough,
        vertexColors: true, roughness: 0.85, metalness: 0.14, envMapIntensity: 1.25,
        emissive: 0x161826, emissiveIntensity: 0.0,
    });
    const matMark = new THREE.MeshStandardMaterial({
        color: 0xd8d4c0, vertexColors: true, roughness: 0.8, metalness: 0.0,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    // 人行道：潮湿石板贴图
    const matSidewalk = new THREE.MeshStandardMaterial({
        map: texSidewalk || surfPaving.map, roughnessMap: surfPaving.rough,
        vertexColors: true, roughness: 0.84, metalness: 0.10, envMapIntensity: 1.05,
        emissive: 0x2e2a3e, emissiveIntensity: 0.0,
    });
    // 路缘石：浅色混凝土，不贴图（一条 0.3 米的窄带会被贴图拉花）
    const matCurb = new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 0.84, metalness: 0.0,
    });
    const matNeonV = new THREE.MeshBasicMaterial({
        map: neonAtlasV.texture, vertexColors: true, toneMapped: false,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
    const matNeonVGlow = new THREE.MeshBasicMaterial({
        map: neonAtlasV.texture, vertexColors: true, toneMapped: false, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const matNeonH = new THREE.MeshBasicMaterial({
        map: neonAtlasH.texture, vertexColors: true, toneMapped: false,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
    const matNeonHGlow = new THREE.MeshBasicMaterial({
        map: neonAtlasH.texture, vertexColors: true, toneMapped: false, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const matProp = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.15 });
    const matPalm = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0 });
    /* 灯头 / 桥栏灯带 / 航空障碍灯 / 塔冠灯带共用这一个不受光材质。
       vertexColors 必须打开：灯几何体上已经烘了各自的颜色（暖白、青蓝、品红、红），
       关着的话 matNeon 那条暖色会把它们全部染成同一种钠灯色 —— 桥上青蓝色的护栏
       灯带、塔顶的品红航障灯都会变成路灯色。 */
    const matLamp = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
    const matLandmark = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, metalness: 0.12 });
    const matLandmarkGlow = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
    // 高度雾：低处浓、高处淡（雾都的江谷里最浓）
    applyHeightFog(matWall, 6, 58);
    applyHeightFog(matWall2, 6, 58);
    applyHeightFog(matShop, 6, 58);
    applyHeightFog(matGlass, 6, 58);
    applyHeightFog(matRoof, 6, 58);
    applyHeightFog(matGround, 6, 58);
    applyHeightFog(matMark, 6, 58);
    applyHeightFog(matProp, 6, 58);
    applyHeightFog(matPalm, 6, 58);
    applyHeightFog(matLandmark, 6, 58);
    ownedMaterials.push(matWall, matWall2, matShop, matGlass, matRoof, matGround, matRoad, matSidewalk, matMark,
        matCurb, matNeonV, matNeonVGlow, matNeonH, matNeonHGlow,
        matProp, matPalm, matLamp, matLandmark, matLandmarkGlow);

    /* ---------------- 湿路 / 水洼 ---------------- */
    // 干路面的基准值：setWetness 只在「湿」这一维上插值，永远能精确回到干态。
    const WET_BASE = {
        roadRough: matRoad.roughness, roadEnv: matRoad.envMapIntensity,
        sideRough: matSidewalk.roughness, sideEnv: matSidewalk.envMapIntensity,
        markRough: matMark.roughness,
    };
    // 渲染侧 / lookcheck 读这张快照（不是每帧新建对象）
    const wetState = { k: 0, roughness: WET_BASE.roadRough, env: WET_BASE.roadEnv, puddles: 0 };
    let puddleMesh = null;
    let puddleOn = false;           // 中/高画质才画水洼
    let puddlePlacedAt = -1;        // 上次铺水洼时的玩家位置（-1 = 还没铺）
    let puddlePX = 0, puddlePZ = 0;

    /* ---------------- 高度场 / 地形 ---------------- */

    // 高度约定（与 js/state.js 的 heightAtWorld 严格一致）：
    //   map.height[cy*MAP_W+cx] 是格中心的海拔（米），水格为 0。
    //   地面网格每格细分 N×N，顶点高度直接用下面的 hAtWorld 采样，
    //   因此几何表面与引擎查询零误差——角色/车辆既不浮空也不陷地。
    const heightMap = (map.height && map.height.length >= MAP_W * MAP_H) ? map.height : null;
    const halfW = (MAP_W * CELL) / 2;
    const halfH = (MAP_H * CELL) / 2;
    const WATER_Y = 0;

    /** 格中心的海拔。越界或没有高度场时为 0。 */
    function cellH(cx, cy) {
        if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return 0;
        if (!heightMap) return 0;
        return heightMap[cy * MAP_W + cx];
    }

    /**
     * 查询点所属的格。与 state.js owningCell 同一规则：
     * 水或越界与桥的共享边归桥；桥与陆地的共享边归陆。
     */
    function owningCell(fx, fz) {
        let cx = Math.floor(fx), cz = Math.floor(fz);
        if (isWater(cx, cz)) {
            const bx = Math.floor(fx - 1e-6), bz = Math.floor(fz - 1e-6);
            if (isBridge(bx, bz)) {
                if (bx === cx || bz === cz) return [bx, bz];
                if (!isLand(bx, cz) && !isLand(cx, bz)) return [bx, bz];
            }
        }
        if (isBridge(cx, cz)) {
            const bx = Math.floor(fx - 1e-6), bz = Math.floor(fz - 1e-6);
            if ((bx === cx || bz === cz) && (bx !== cx || bz !== cz) && isLand(bx, bz)) return [bx, bz];
        }
        return [cx, cz];
    }

    /**
     * 跨向沿 x 为真。与 state.js spanAlongX 同一顺序：
     * 有水的轴是横断面；两轴都有水或都没有时，桥邻居多的一侧是跨向，再平手取高度差更大的一侧。
     */
    function spanAlongX(read, qx, qz) {
        const wX = isWater(qx - 1, qz) || isWater(qx + 1, qz);
        const wZ = isWater(qx, qz - 1) || isWater(qx, qz + 1);
        if (wZ && !wX) return true;
        if (wX && !wZ) return false;
        const xL = (isBridge(qx - 1, qz) ? 1 : 0) + (isBridge(qx + 1, qz) ? 1 : 0);
        const zL = (isBridge(qx, qz - 1) ? 1 : 0) + (isBridge(qx, qz + 1) ? 1 : 0);
        if (xL !== zL) return xL > zL;
        const step = (x, z) => isWater(x, z) ? 0 : Math.abs(read(x, z) - read(qx, qz));
        const dx = Math.max(step(qx + 1, qz), step(qx - 1, qz));
        const dz = Math.max(step(qx, qz + 1), step(qx, qz - 1));
        return dx >= dz;
    }

    /**
     * 双线性的一个角。与 state.js cornerH 同一顺序：
     * 查询格不是桥 → 原高度（越界 0）；
     * 朝水的横断面角点抄同一条纵向边在同一站的高度（沿 z 抄查询列，沿 x 抄查询行），
     * 不用 0，也不收成查询格自己的高度；其余水/越界角再按 x、再按 z 挤回桥或陆地。
     * read 是高度来源：hAtWorld 用 heightMap，地面网格用 paddedHeights。
     */
    function cornerH(read, sx, sz, qx, qz) {
        if (!isBridge(qx, qz)) return read(sx, sz);
        const alongX = spanAlongX(read, qx, qz);
        const waterOnX = isWater(qx - 1, qz) || isWater(qx + 1, qz);
        const waterOnZ = isWater(qx, qz - 1) || isWater(qx, qz + 1);
        if (!alongX && waterOnX && sx !== qx) {
            if (!isWater(qx, sz)) return read(qx, sz);
            if (isWater(sx, sz)) return read(qx, qz);
        }
        if (alongX && waterOnZ && sz !== qz) {
            if (!isWater(sx, qz)) return read(sx, qz);
            if (isWater(sx, sz)) return read(qx, qz);
        }
        if (!isWater(sx, sz)) {
            // 与 state.js 同一顺序：北侧是水时，东北角抄东侧纵向边上的桥/陆高度。越界算水。
            if (sx === qx + 1 && sz === qz + 1 && isWater(qx, qz + 1) && !isWater(sx, qz)) {
                return read(sx, qz);
            }
            return read(sx, sz);
        }
        if (sx !== qx && !isWater(qx, sz)) return read(qx, sz);
        if (sz !== qz && !isWater(sx, qz)) return read(sx, qz);
        return read(qx, qz);
    }

    function bilinearOwned(read, fx, fz) {
        const [cx, cz] = owningCell(fx, fz);
        const tx = Math.min(1, Math.max(0, fx - cx));
        const tz = Math.min(1, Math.max(0, fz - cz));
        const h00 = cornerH(read, cx, cz, cx, cz);
        const h10 = cornerH(read, cx + 1, cz, cx, cz);
        const h01 = cornerH(read, cx, cz + 1, cx, cz);
        const h11 = cornerH(read, cx + 1, cz + 1, cx, cz);
        const a = h00 + (h10 - h00) * tx;
        const b = h01 + (h11 - h01) * tx;
        return a + (b - a) * tz;
    }

    /** 任意世界点的地面高度（与 state.js 的 terrainHeightAt 同一套角点规则） */
    function hAtWorld(x, z) {
        return bilinearOwned(cellH, (x + halfW) / CELL, (z + halfH) / CELL);
    }

    /** 格中心的世界坐标 */
    function cellWorld(cx, cy) {
        return {
            x: (cx + 0.5) * CELL - halfW,
            z: (cy + 0.5) * CELL - halfH,
        };
    }

    /**
     * 烘焙立面 AO：一次性改顶点色（运行期零成本）。
     *   · 贴地 9 m 之内压暗到 0.55 —— 街面反射光进不去、雨棚/招牌挡光
     *   · 法线朝下的面（檐底 / 阳台底 / 招牌底）再压 8%
     * 高度用 hAtWorld 取地表，所以坡地上不会把整栋楼当成一个平面。
     */
    function bakeFacadeAO(geo) {
        if (!geo) return geo;
        const pos = geo.getAttribute('position');
        const col = geo.getAttribute('color');
        if (!pos || !col) return geo;
        const nor = geo.getAttribute('normal');
        const arr = col.array;
        const n = pos.count;
        for (let i = 0; i < n; i++) {
            const dy = pos.getY(i) - hAtWorld(pos.getX(i), pos.getZ(i));
            const k = facadeAO(dy, nor ? nor.getY(i) : 0);
            const o = i * 3;
            arr[o] *= k;
            arr[o + 1] *= k;
            arr[o + 2] *= k;
        }
        col.needsUpdate = true;
        return geo;
    }

    /**
     * 建筑基底：取足迹四角 + 中心的地表高度。
     * 最高者作为建筑底面（避免悬空），最低者作为基座下沉高度（填掉坡地缺口）。
     */
    function footBase(bx, bz, bw, bd) {
        const hx = bw / 2, hz = bd / 2;
        const hs = [
            hAtWorld(bx - hx, bz - hz),
            hAtWorld(bx + hx, bz - hz),
            hAtWorld(bx + hx, bz + hz),
            hAtWorld(bx - hx, bz + hz),
            hAtWorld(bx, bz),
        ];
        let top = hs[4], low = hs[4];
        for (let k = 0; k < 4; k++) {
            if (hs[k] > top) top = hs[k];
            if (hs[k] < low) low = hs[k];
        }
        // 基座最多下沉 6 米，避免临水地块出现巨大裙房；
        // low 原样返回，交给 addPlinth 在缺口过大时补一段收分基础（防止悬空）
        return { top: top, bottom: Math.max(low, top - 6), low: low };
    }

    /* ---------------- 地面 / 道路 / 人行道 ---------------- */

    // 地形细分级数：每格 N×N 子格，顶点高度直接用 hAtWorld 采样，
    // 与 state.js 的 terrainHeightAt 是同一个函数 → 几何表面与查询零误差。
    // 4 级（7.5 米子格）要 16.6 万个三角形，且 state.js 的查询常量
    // 必须与网格一致，否则地形查询会和看到的坡面分离。2 级（15 米子格）
    // 把地形压到 4.2 万三角形，坡面略多面体化，但换来的 GPU 预算是实打实的。
    const TERRAIN_SUBDIV = 2;

    // 沥青单独用 2 级：路面是 12 米窄带，坡向上沿边的插值是线性的（双线性场沿轴直线线性），
    // 加密对观感提升很小，却要多花 ~8 万个三角形 —— 预算留给山坡
    const ROAD_SUBDIV = 2;

    // 地形类几何直接写进缓冲（数量巨大，逐个建 BufferGeometry 太慢）
    const groundBuf = new Map();
    const roadBuf = new Map();
    const sidewalkBuf = new Map();
    const cliffBuf = new Map();
    const markBuf = new Map();
    const curbChunks = new Map();
    const propGeos = new Map();
    /* 结构基座单独一组：低画质会隐藏 detailMeshes（装饰），但坡地建筑靠它落地，
       吊脚楼靠它支撑，桥梁靠它过江——这些必须三档常驻。 */
    const plinthGeos = new Map();
    const palmGeos = new Map();
    const poleGeos = new Map();
    const lampGeos = new Map();
    const roofDetailGeos = new Map();
    const wallGeos = new Map();
    const wallGeos2 = new Map();
    const shopGeos = new Map();
    const glassGeos = new Map();
    const roofGeos = new Map();
    const signGeosV = new Map();
    const signGeosH = new Map();
    const seawallGeos = new Map();
    const reflectGeos = [];

    /* ---------------- 街道断面 ---------------- */

    // 路面 12 米居中（AI 车道与可行驶宽度都按这个尺寸），两侧各 9 米人行道；
    // 人行道再分两圈：靠路 4.5 米是步道，外侧 4.5 米是建筑前区。
    // 宽度 / 抬高 / 路缘高度全部来自 js/world/streets.js（唯一真源），
    // 与 state.js 的 surfaceHeightAt 读同一组常量 —— 角色不会浮空或陷进路面。
    const SIDEWALK_W = (CELL - ROAD_W) / 2;
    const CURB_W = 0.3;      // 路缘石宽
    const CURB_TOP = CURB_H; // 路缘石顶面（比铺装高 3 厘米，比沥青高 11 厘米）

    // 贴图 UV 一律按世界米数写入（u = x / 贴图的世界重复尺寸），
    // 配合 RepeatWrapping：相邻格面之间不会出现接缝，贴图尺度也不会跳变。
    const TILE_ROAD = 9;
    const TILE_WALK = 4.2;
    const TILE_GROUND = 14;
    const tileOf = (buf) => (buf === roadBuf ? TILE_ROAD : buf === sidewalkBuf ? TILE_WALK : TILE_GROUND);

    /* 生成纹理是 1024² + mipmap，几何 UV 仍按 9m / 4.2m 世界周期写入；
       这里只调 map.repeat，把贴图实际格子压到 4.0m / 2.8m，避免大块重复。
       roughnessMap 保持程序化贴图自己的 UV（three 对每张贴图分别应用 transform）。 */
    if (texAsphalt) {
        texAsphalt.repeat.set(TILE_ROAD / 4.0, TILE_ROAD / 4.0);
        texAsphalt.needsUpdate = true;
    }
    if (texSidewalk) {
        texSidewalk.repeat.set(TILE_WALK / 2.8, TILE_WALK / 2.8);
        texSidewalk.needsUpdate = true;
    }

    // 街道杂物专用的随机流：与建筑/棕榈的 rng 分开，改动街面不会重排整座城市
    const streetRng = makeRng(0x7a3f11);

    // 贴图已经提供了材质感，顶点色只负责整体明度与分区色偏
    const COLOR_ROAD = '#f2f1ed';
    const COLOR_WALK = '#bcb9b2';    // 步道：暖灰
    const COLOR_FRONT = '#8d939c';   // 建筑前区：更暗更冷
    const COLOR_CURB = '#cfccc2';    // 路缘石：浅色混凝土
    // 预建颜色对象，避免逐顶点 new Color()
    const cRoad = new THREE.Color(COLOR_ROAD);
    const cWalk = new THREE.Color(COLOR_WALK);
    const cFront = new THREE.Color(COLOR_FRONT);
    const cCurb = new THREE.Color(COLOR_CURB);
    const cWhite = new THREE.Color('#ffffff');
    const cRunway = new THREE.Color('#2a2c33');
    const cRunwayMark = new THREE.Color('#e8e8e0');
    // 轮迹磨光带：车道中心 ±2.2 m 的两条 5% 提亮带（见铺路代码）
    const cRoadWear = cRoad.clone().multiplyScalar(1.05);
    const roadColor = () => cRoad;
    const roadWearColor = () => cRoadWear;
    const walkColor = () => cWalk;
    const frontColor = () => cFront;
    const markColor = () => cWhite;
    const runwayColor = () => cRunway;
    const runwayMarkColor = () => cRunwayMark;
    const COLOR_SAND = '#e6d2a2';
    const COLOR_GREEN = '#3f7a3c';
    const COLOR_DEFAULT = '#43464f';
    /* 机场跑道所在行。mapdata 把这一行铺成了道路格（roadMask=1），
       建筑段的机场分支只处理非道路格 —— 跑道必须在「铺路」这一段画，
       否则 `if (cy === RUNWAY_CY)` 永远不命中（旧代码就是这样整段失效的）。 */
    const RUNWAY_CY = 60;

    // 高处偏暖褐 / 雾灰，低处偏冷蓝 / 深紫
    const cCold = new THREE.Color('#2b2b33');
    const cCool = new THREE.Color('#38383f');
    const cWarm = new THREE.Color('#5a5048');
    const cFog = new THREE.Color('#4a4a52');
    const cBase = new THREE.Color();

    /** 地形顶点色：随高度渐变 + 噪声（避免逐顶点 new Color / offsetHSL） */
    const _baseCache = new Map();
    function baseColor(hex) {
        let c = _baseCache.get(hex);
        if (!c) { c = new THREE.Color(hex); _baseCache.set(hex, c); }
        return c;
    }
    // 立面粉刷的深浅变体：同一分区的墙色加减明度，得到窗台 / 腰线 / 落水管
    const _shadeCache = new Map();
    function shadeHex(hex, dl) {
        const key = hex + '|' + dl;
        let s = _shadeCache.get(key);
        if (!s) {
            const c = baseColor(hex).clone();
            c.offsetHSL(0, 0, dl);
            s = '#' + c.getHexString();
            _shadeCache.set(key, s);
        }
        return s;
    }
    const cliffTint = baseColor('#3a3a44');
    const cliffCol = (x, z, y) => terrainColor(x, y, z, cliffTint);
    function terrainColor(x, y, z, base) {
        const t = clamp(y / 95, 0, 1);
        let r, g, b;
        if (t < 0.35) {
            const k = t / 0.35;
            r = cCold.r + (cCool.r - cCold.r) * k;
            g = cCold.g + (cCool.g - cCold.g) * k;
            b = cCold.b + (cCool.b - cCold.b) * k;
        } else if (t < 0.7) {
            const k = (t - 0.35) / 0.35;
            r = cCool.r + (cWarm.r - cCool.r) * k;
            g = cCool.g + (cWarm.g - cCool.g) * k;
            b = cCool.b + (cWarm.b - cCool.b) * k;
        } else {
            const k = (t - 0.7) / 0.3;
            r = cWarm.r + (cFog.r - cWarm.r) * k;
            g = cWarm.g + (cFog.g - cWarm.g) * k;
            b = cWarm.b + (cFog.b - cWarm.b) * k;
        }
        r = r + (base.r - r) * 0.35;
        g = g + (base.g - g) * 0.35;
        b = b + (base.b - b) * 0.35;
        const n = (Math.sin(x * 0.117 + z * 0.071) + Math.sin(x * 0.031 - z * 0.043)) * 0.0225;
        cBase.setRGB(r + n, g + n, b + n);
        return cBase;
    }

    /**
     * 地面四边形：格内细分 N×N，顶点高度用 hAtWorld 采样。
     * 相邻格共享边界顶点，采样值相同 → 无缝；与引擎查询零误差。
     * 直接写入 GeoBuf，避免为每个格面单独分配 BufferGeometry。
     */
    const sampleStride = MAP_W + 4;
    const paddedHeights = new Float64Array(sampleStride * (MAP_H + 4));
    if (heightMap) {
        for (let z = 0; z < MAP_H; z++) {
            for (let x = 0; x < MAP_W; x++) {
                paddedHeights[(z + 2) * sampleStride + x + 2] = heightMap[z * MAP_W + x];
            }
        }
    }
    const normalStep = 1.2;

    /** paddedHeights 仍是 heightMap 的原始拷贝；水/越界角在这里挤出，不改存储。 */
    function rawPadded(sx, sz) {
        if (sx < 0 || sz < 0 || sx >= MAP_W || sz >= MAP_H) return 0;
        return paddedHeights[(sz + 2) * sampleStride + (sx + 2)];
    }

    function samplePatchHeight(fx, fz) {
        return bilinearOwned(rawPadded, fx, fz);
    }

    function groundPatch(chunks, x0, z0, x1, z1, yOffset, colorFn, subdiv, tint) {
        const N = subdiv === undefined ? TERRAIN_SUBDIV : subdiv;
        const vw = N + 1;
        const tile = tileOf(chunks);
        const buf = chunkBuffer(chunks, (x0 + x1) / 2, (z0 + z1) / 2);
        const base = buf.v;
        const e = normalStep;
        for (let j = 0; j <= N; j++) {
            const wz = z0 + (z1 - z0) * (j / N);
            const v = wz / tile;
            const fz = (wz + halfH) / CELL;
            const fzL = (wz - e + halfH) / CELL;
            const fzU = (wz + e + halfH) / CELL;
            for (let i = 0; i <= N; i++) {
                const wx = x0 + (x1 - x0) * (i / N);
                const fx = (wx + halfW) / CELL;
                const wy = samplePatchHeight(fx, fz) + yOffset;
                const hx = samplePatchHeight((wx + e + halfW) / CELL, fz)
                    - samplePatchHeight((wx - e + halfW) / CELL, fz);
                const hz = samplePatchHeight(fx, fzU) - samplePatchHeight(fx, fzL);
                let nx = -hx / (2 * e), ny = 1, nz = -hz / (2 * e);
                const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
                nx /= len; ny /= len; nz /= len;
                const c = colorFn(wx, wy, wz, tint);
                buf.vertex(wx, wy, wz, nx, ny, nz, wx / tile, v, c.r, c.g, c.b);
            }
        }
        for (let j = 0; j < N; j++) {
            for (let i = 0; i < N; i++) {
                const a = base + j * vw + i, b = a + 1, c = a + vw, d = c + 1;
                buf.tri(a, c, b);
                buf.tri(b, c, d);
            }
        }
    }

    /** 竖直崖面（沿格边，从 yLow 到两端各自的顶高），法线由 nDir 指定 */
    function cliffPatch(chunks, x0, z0, x1, z1, yLow, yTopA, yTopB, colorFn, nDir) {
        const buf = chunkBuffer(chunks, (x0 + x1) / 2, (z0 + z1) / 2);
        const base = buf.v;
        const pts = [
            [x0, yLow, z0, yTopA], [x1, yLow, z1, yTopB],
            [x1, yTopB, z1, yTopB], [x0, yTopA, z0, yTopA],
        ];
        const uMax = Math.hypot(x1 - x0, z1 - z0) / TILE_GROUND;
        for (let i = 0; i < 4; i++) {
            const p = pts[i];
            const c = colorFn(p[0], p[2], p[1]);
            buf.vertex(p[0], p[1], p[2], nDir[0], 0, nDir[1],
                (i === 1 || i === 2) ? uMax : 0, p[1] / TILE_GROUND, c.r, c.g, c.b);
        }
        /* 基础绕序的法线朝 (-x / +z)；水面在 +x（东）或 -z（北）时必须翻面，
           否则崖壁从江面看是背面剔除掉的 —— 东岸会直接透出后面的海与天。
           旧代码按 nDir 分量和判断（>=0 不翻），把东岸判反了。 */
        if (nDir[0] > 0 || nDir[1] < 0) {
            buf.tri(base, base + 2, base + 1);
            buf.tri(base, base + 3, base + 2);
        } else {
            buf.tri(base, base + 1, base + 2);
            buf.tri(base, base + 2, base + 3);
        }
    }

    /* ---------------- 街道构件：人行道分区 / 路缘石 ---------------- */

    /**
     * 人行道铺装：靠路的 4.5 米是步道（暖灰），外侧 4.5 米是建筑前区（更暗更冷）。
     * side 是路面所在的边：'x0' | 'x1' | 'z0' | 'z1'。
     */
    function sidewalkBlock(bx0, bz0, bx1, bz1, side) {
        if (side === 'x0') {
            groundPatch(sidewalkBuf, bx0, bz0, bx0 + WALK_W, bz1, WALK_LIFT, walkColor, ROAD_SUBDIV);
            groundPatch(sidewalkBuf, bx0 + WALK_W, bz0, bx1, bz1, WALK_LIFT, frontColor, ROAD_SUBDIV);
        } else if (side === 'x1') {
            groundPatch(sidewalkBuf, bx1 - WALK_W, bz0, bx1, bz1, WALK_LIFT, walkColor, ROAD_SUBDIV);
            groundPatch(sidewalkBuf, bx0, bz0, bx1 - WALK_W, bz1, WALK_LIFT, frontColor, ROAD_SUBDIV);
        } else if (side === 'z0') {
            groundPatch(sidewalkBuf, bx0, bz0, bx1, bz0 + WALK_W, WALK_LIFT, walkColor, ROAD_SUBDIV);
            groundPatch(sidewalkBuf, bx0, bz0 + WALK_W, bx1, bz1, WALK_LIFT, frontColor, ROAD_SUBDIV);
        } else {
            groundPatch(sidewalkBuf, bx0, bz1 - WALK_W, bx1, bz1, WALK_LIFT, walkColor, ROAD_SUBDIV);
            groundPatch(sidewalkBuf, bx0, bz0, bx1, bz1 - WALK_W, WALK_LIFT, frontColor, ROAD_SUBDIV);
        }
    }

    /**
     * 转角铺装块（9×9）：ex / ez = -1 表示该块贴着格的 x0 / z0 边（+1 则是 x1 / z1），
     * 路面因此在该块的相反一侧。roadX / roadZ 表示 x 向 / z 向的那条邻边是否临沥青：
     * 两条都临路时内圈铺成 L 形，只有一条时内圈只沿着那条边。
     */
    function cornerBlock(bx0, bz0, ex, ez, roadX, roadZ) {
        const bx1 = bx0 + SIDEWALK_W;
        const bz1 = bz0 + SIDEWALK_W;
        const dirX = -ex, dirZ = -ez;        // 指向路面的方向
        const xEdge = dirX > 0 ? bx1 : bx0;
        const zEdge = dirZ > 0 ? bz1 : bz0;
        let xa = bx0, xb = bx1, za = bz0, zb = bz1;
        // 沿 x 侧临路边的步道（满高）
        if (roadX) {
            if (dirX > 0) {
                groundPatch(sidewalkBuf, bx1 - WALK_W, bz0, bx1, bz1, WALK_LIFT, walkColor, ROAD_SUBDIV);
                xb = bx1 - WALK_W;
            } else {
                groundPatch(sidewalkBuf, bx0, bz0, bx0 + WALK_W, bz1, WALK_LIFT, walkColor, ROAD_SUBDIV);
                xa = bx0 + WALK_W;
            }
            curbRun(xEdge, bz0, xEdge, bz1, dirX, 0);
        }
        // 沿 z 侧临路边的步道（避开上面那条，拼成 L 形）
        if (roadZ) {
            if (dirZ > 0) {
                groundPatch(sidewalkBuf, xa, bz1 - WALK_W, xb, bz1, WALK_LIFT, walkColor, ROAD_SUBDIV);
                zb = bz1 - WALK_W;
            } else {
                groundPatch(sidewalkBuf, xa, bz0, xb, bz0 + WALK_W, WALK_LIFT, walkColor, ROAD_SUBDIV);
                za = bz0 + WALK_W;
            }
            curbRun(xa, zEdge, xb, zEdge, 0, dirZ);
        }
        // 其余铺建筑前区
        if (xa < xb && za < zb) groundPatch(sidewalkBuf, xa, za, xb, zb, WALK_LIFT, frontColor, ROAD_SUBDIV);
    }

    /** 人行道外缘裙边：封死坡地上 10cm 抬高留出的蓝天/蓝海地缝 */
    function outerSkirt(ax, az, bx, bz, dx, dz) {
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 0.2) return;
        const curbBuf = chunkBuffer(curbChunks, (ax + bx) / 2, (az + bz) / 2);
        const segs = Math.max(1, Math.round(len / 15));
        const tx = (bx - ax) / len, tz = (bz - az) / len;
        const flip = (tz * dx - tx * dz) > 0;
        const c = cFront;
        for (let s = 0; s < segs; s++) {
            const f0 = s / segs, f1 = (s + 1) / segs;
            const p0x = ax + (bx - ax) * f0, p0z = az + (bz - az) * f0;
            const p1x = ax + (bx - ax) * f1, p1z = az + (bz - az) * f1;
            const h0 = hAtWorld(p0x, p0z), h1 = hAtWorld(p1x, p1z);
            const v = curbBuf.v;
            curbBuf.vertex(p0x, h0 - 0.22, p0z, dx, 0, dz, p0x / TILE_WALK, 0, c.r, c.g, c.b);
            curbBuf.vertex(p1x, h1 - 0.22, p1z, dx, 0, dz, p1x / TILE_WALK, 0, c.r, c.g, c.b);
            curbBuf.vertex(p1x, h1 + 0.10, p1z, dx, 0, dz, p1x / TILE_WALK, 0.3, c.r, c.g, c.b);
            curbBuf.vertex(p0x, h0 + 0.10, p0z, dx, 0, dz, p0x / TILE_WALK, 0.3, c.r, c.g, c.b);
            if (flip) {
                curbBuf.tri(v, v + 2, v + 1);
                curbBuf.tri(v, v + 3, v + 2);
            } else {
                curbBuf.tri(v, v + 1, v + 2);
                curbBuf.tri(v, v + 2, v + 3);
            }
        }
    }

    /**
     * 路缘石：沿格内的一条边线铺 0.3 米宽、0.15 米高的浅色石条。
     * (dx, dz) 指向路面；顶面压在人行道边缘、立面落在沥青上，
     * 取样点跟着地表走，既不悬空也不啃进路面。
     */
    function curbRun(ax, az, bx, bz, dx, dz) {
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 0.2) return;
        const curbBuf = chunkBuffer(curbChunks, (ax + bx) / 2, (az + bz) / 2);
        // 分段与 groundPatch(subdiv=2) 的节点对齐（每 15 米一个取样点），
        // 顶面因此严丝合缝地贴在铺装上
        const segs = Math.max(1, Math.round(len / 15));
        const tx = (bx - ax) / len, tz = (bz - az) / len;
        const ix = -dx * CURB_W, iz = -dz * CURB_W;     // 往人行道内侧的偏移
        const topFlip = (tz * dx - tx * dz) > 0;   // 顶面与立面共用同一个绕序判断
        const c = cCurb;
        for (let s = 0; s < segs; s++) {
            const f0 = s / segs, f1 = (s + 1) / segs;
            const p0x = ax + (bx - ax) * f0, p0z = az + (bz - az) * f0;
            const p1x = ax + (bx - ax) * f1, p1z = az + (bz - az) * f1;
            const i0x = p0x + ix, i0z = p0z + iz;
            const i1x = p1x + ix, i1z = p1z + iz;
            const h0 = hAtWorld(p0x, p0z);
            const h1 = hAtWorld(p1x, p1z);
            const hi0 = hAtWorld(i0x, i0z);
            const hi1 = hAtWorld(i1x, i1z);
            // 顶面（压在铺装边缘）
            let v = curbBuf.v;
            curbBuf.vertex(p0x, h0 + CURB_TOP, p0z, 0, 1, 0, p0x / TILE_WALK, p0z / TILE_WALK, c.r, c.g, c.b);
            curbBuf.vertex(p1x, h1 + CURB_TOP, p1z, 0, 1, 0, p1x / TILE_WALK, p1z / TILE_WALK, c.r, c.g, c.b);
            curbBuf.vertex(i1x, hi1 + CURB_TOP, i1z, 0, 1, 0, i1x / TILE_WALK, i1z / TILE_WALK, c.r, c.g, c.b);
            curbBuf.vertex(i0x, hi0 + CURB_TOP, i0z, 0, 1, 0, i0x / TILE_WALK, i0z / TILE_WALK, c.r, c.g, c.b);
            if (topFlip) {
                curbBuf.tri(v, v + 2, v + 1);
                curbBuf.tri(v, v + 3, v + 2);
            } else {
                curbBuf.tri(v, v + 1, v + 2);
                curbBuf.tri(v, v + 2, v + 3);
            }
            // 朝路面的立面（从沥青面以下 0.22m 一直立到顶面，封死坡地缝隙）
            v = curbBuf.v;
            curbBuf.vertex(p0x, h0 - 0.22, p0z, dx, 0, dz, p0x / TILE_WALK, h0 / TILE_WALK, c.r, c.g, c.b);
            curbBuf.vertex(p1x, h1 - 0.22, p1z, dx, 0, dz, p1x / TILE_WALK, h1 / TILE_WALK, c.r, c.g, c.b);
            curbBuf.vertex(p1x, h1 + CURB_TOP, p1z, dx, 0, dz, p1x / TILE_WALK, (h1 + CURB_TOP) / TILE_WALK, c.r, c.g, c.b);
            curbBuf.vertex(p0x, h0 + CURB_TOP, p0z, dx, 0, dz, p0x / TILE_WALK, (h0 + CURB_TOP) / TILE_WALK, c.r, c.g, c.b);
            if (topFlip) {
                curbBuf.tri(v, v + 2, v + 1);
                curbBuf.tri(v, v + 3, v + 2);
            } else {
                curbBuf.tri(v, v + 1, v + 2);
                curbBuf.tri(v, v + 2, v + 3);
            }
        }
    }

    /* ---------------- 逐格铺地 ---------------- */

    /**
     * 桥面护栏：混凝土矮墙 + 金属栏杆（旧版是 1.9 m 高的实心栏板，
     * 下沿比桥面低 0.9 m —— 从侧面看就是一块漂在江上的深蓝黑板）。
     * 结构：0.55 m 混凝土护墙 + 0.12 m 浅色压顶 + 1.0 m 栏杆（立柱每 3 m、两道横杆）。
     * 每 7.5 m 一段，段内所有构件的底 / 顶都相对同一个地面基准：
     * 基准取段两端地面高的那端，低端再多埋 6 cm，坡道上既不会一段悬空，
     * 也不会让护墙从桥面里钻出来。
     */
    function bridgeRail(ax, az, bx, bz) {
        const len = Math.hypot(bx - ax, bz - az);
        if (!(len > 0.5)) return;
        const segs = Math.max(1, Math.round(len / 7.5));
        const alongX = Math.abs(bx - ax) >= Math.abs(bz - az);
        const thick = 0.45;               // 护墙厚
        const WALL_H = 0.55;              // 护墙高
        const CAP_H = 0.12;               // 压顶
        const RAIL_H = 1.0;               // 栏杆高
        const ux = (bx - ax) / len;
        const uz = (bz - az) / len;
        const segStep = len / segs;
        const tops = [];
        let railTop = -Infinity;
        for (let s = 0; s < segs; s++) {
            const t0 = s / segs;
            const t1 = (s + 1) / segs;
            const sx = ax + (bx - ax) * t0;
            const sz = az + (bz - az) * t0;
            const g0 = hAtWorld(sx, sz);
            const g1 = hAtWorld(ax + (bx - ax) * t1, az + (bz - az) * t1);
            const gy = Math.max(g0, g1);          // 段基准：两端高的那端
            const gLow = Math.min(g0, g1) - 0.06; // 低端埋 6 cm，坡上不露缝
            const mx = (sx + ax + (bx - ax) * t1) / 2;
            const mz = (sz + az + (bz - az) * t1) / 2;
            const segLen = segStep + 0.06;        // 相邻段轻微搭接
            // 混凝土护墙 + 浅色压顶（只留看得见的面：底面埋在桥面、端面被邻段盖住、
            // 墙顶被压顶盖住 —— 护栏 7 km 铺下来这是最省的画法）
            const wallH = gy + WALL_H - gLow;
            pushChunked(seawallGeos, boxGeoFaces(
                alongX ? segLen : thick, wallH, alongX ? thick : segLen,
                mx, gLow + wallH / 2, mz, '#9aa0a6',
                alongX ? [F_ZP, F_ZN] : [F_XP, F_XN]));
            pushChunked(seawallGeos, boxGeoFaces(
                alongX ? segLen : thick + 0.08, CAP_H, alongX ? thick + 0.08 : segLen,
                mx, gy + WALL_H + CAP_H / 2, mz, '#c3c8cd',
                alongX ? [F_YP, F_ZP, F_ZN] : [F_YP, F_XP, F_XN]));
            const railBase = gy + WALL_H + CAP_H;
            tops.push(railBase);
            // 两道横杆随这一段的地面高一起升降
            for (const hy of [0.45, 0.95]) {
                pushChunked(seawallGeos, boxGeoFaces(
                    alongX ? segLen : 0.07, 0.07, alongX ? 0.07 : segLen,
                    mx, railBase + hy, mz, '#b9c2cc',
                    alongX ? [F_YP, F_ZP, F_ZN] : [F_YP, F_XP, F_XN]));
            }
            if (railBase + RAIL_H > railTop) railTop = railBase + RAIL_H;
        }
        /* 立柱每 3.0 m 一根：按整条护栏统一排（跨段间距也正好 3 m，
           段边界不额外加密），柱脚落在所属那一段的压顶面上。 */
        const posts = Math.max(1, Math.floor(len / 3.0));
        for (let k = 0; k < posts; k++) {
            const o = 0.4 + k * 3.0;
            if (o > len - 0.15) break;
            const railBase = tops[Math.min(segs - 1, Math.floor(o / segStep))];
            pushChunked(seawallGeos, boxGeoFaces(0.08, RAIL_H, 0.08,
                ax + ux * o, railBase + RAIL_H / 2, az + uz * o, '#8f98a3',
                [F_XP, F_XN, F_ZP, F_ZN]));
        }
        // 栏板碰撞盒保留（高 1.7 m），车和行人都被挡在桥面里
        colliders.push({
            x: (ax + bx) / 2, z: (az + bz) / 2,
            hw: Math.abs(bx - ax) / 2 + thick / 2,
            hd: Math.abs(bz - az) / 2 + thick / 2,
            h: railTop,
        });
    }

    for (let cy = 0; cy < MAP_H; cy++) {
        for (let cx = 0; cx < MAP_W; cx++) {
            const i = cy * MAP_W + cx;
            const type = cells[i];
            const d = districtAt(cx, cy);
            const isRd = roadMask[i] === 1;
            const x0 = cx * CELL - halfW;
            const x1 = x0 + CELL;
            const z0 = cy * CELL - halfH;
            const z1 = z0 + CELL;
            const wc = (x0 + x1) / 2;
            const zc = (z0 + z1) / 2;

            if (type === 2) {
                // 桥面：mapdata 的 stampSpans 现在按「岸线插值 + 拱 + 12% 纵坡」写高度，
                // 桥面是连续坡道而不是水平面 —— 用 groundPatch 采样 hAtWorld 才贴得住。
                const deckY = heightMap ? heightMap[i] : 0;
                groundPatch(roadBuf, x0, z0, x1, z1, ASPHALT_LIFT, roadColor, ROAD_SUBDIV);
                const overWater = isWater(cx + 1, cy) || isWater(cx - 1, cy) || isWater(cx, cy + 1) || isWater(cx, cy - 1);
                if (overWater && (cx + cy) % 2 === 0) {
                    pushChunked(plinthGeos, cylGeo(1.9, 2.5, Math.max(1, deckY - 0.6), 10, wc, (deckY - 0.6) / 2, zc, '#6e737c'));
                    // 承台收进桥面投影内（3.6×0.9×3.6，顶面压到 deckY-0.7），
                    // 原来 6.4 m 见方的承台在窄桥和塔脚处会探出桥缘，像一块浮板
                    pushChunked(plinthGeos, boxGeo(3.6, 0.9, 3.6, wc, deckY - 1.15, zc, '#585d66'));
                }
                const hw = CELL / 2;
                const bU = isBridge(cx, cy - 1), bD = isBridge(cx, cy + 1), bL = isBridge(cx - 1, cy), bR = isBridge(cx + 1, cy);
                const horizSpan = (bL || bR) && !bU && !bD;
                const vertSpan = (bU || bD) && !bL && !bR;
                if (overWater && (horizSpan || vertSpan) && ((cx + cy) % 4 === 0)) {
                    /* 斜拉索主塔：只在「朝水」的那一侧立塔。
                       旧写法给每个格子的 ±两侧都放塔 —— 三格宽的桥于是每格都有 6 根柱子
                       横在桥面上（出生点桥头正前方那根深蓝柱就是中心行的塔）。
                       现在只认 isWater 的邻格：中心行两侧都是桥面 → 不放塔；
                       只有真正临水的外侧才立塔：塔心在格边内侧 1.6 m（离车道中心 13.4 m），
                       2.2 m 见方的基座外缘只到 14.5 m，不再探出 15 m 桥缘。 */
                    const PH = 26;                       // 塔身净高
                    const towerSides = [];
                    if (horizSpan) {
                        if (isWater(cx, cy - 1)) towerSides.push(-1);
                        if (isWater(cx, cy + 1)) towerSides.push(1);
                    } else {
                        if (isWater(cx - 1, cy)) towerSides.push(-1);
                        if (isWater(cx + 1, cy)) towerSides.push(1);
                    }
                    let shaftTop = -Infinity;
                    for (const s of towerSides) {
                        // 塔脚：沿跨向的格边内侧 1.6 m（塔心 13.4 m，基座 12.3–14.5 m）
                        const tx = horizSpan ? wc : wc + s * (hw - 1.6);
                        const tz = horizSpan ? zc + s * (hw - 1.6) : zc;
                        // 塔基用 hAtWorld 贴在实际桥面上：沿桥向仍有纵坡，
                        // 不能用格心 deckY 代替塔脚那一点。
                        const base = hAtWorld(tx, tz);
                        const shaftBase = base + 1.2;
                        // 混凝土墩 + 塔身 + 四条竖向肋（深 12%）+ 0.4 m 压顶
                        pushChunked(plinthGeos, boxGeo(2.2, 1.2, 2.2, tx, base + 0.6, tz, '#9aa0a6'));
                        pushChunked(plinthGeos, boxGeo(1.8, PH, 1.8, tx, shaftBase + PH / 2, tz, '#8a929e'));
                        const ribH = PH - 1.6;
                        for (const rib of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
                            pushChunked(plinthGeos, rib[0]
                                ? boxGeo(0.10, ribH, 1.2, tx + rib[0] * 0.92, shaftBase + ribH / 2, tz, '#79808b')
                                : boxGeo(1.2, ribH, 0.10, tx, shaftBase + ribH / 2, tz + rib[1] * 0.92, '#79808b'));
                        }
                        pushChunked(plinthGeos, boxGeo(2.0, 0.4, 2.0, tx, shaftBase + PH + 0.2, tz, '#6d757f'));
                        // 塔顶航障灯
                        const beacon = boxGeo(0.55, 0.45, 0.55, tx, shaftBase + PH + 0.62, tz, null);
                        setGlow(beacon, '#ff5c8a', 1.0);
                        pushChunked(lampGeos, beacon);
                        // 斜拉索：塔顶 → 桥面锚点（沿跨向 ±7 m），从桥面一直拉到塔顶
                        const anchorY = base + 0.35;
                        const topY = shaftBase + PH - 1.2;
                        const reach = 7.0;
                        const stLen = Math.hypot(reach, topY - anchorY);
                        const stAng = Math.asin(reach / stLen);
                        for (const dir of [-1, 1]) {
                            if (horizSpan) {
                                pushChunked(plinthGeos, boxGeo(0.14, stLen, 0.14, tx + dir * reach / 2,
                                    (topY + anchorY) / 2, tz, '#b8c4d4', { z: dir * stAng }));
                            } else {
                                pushChunked(plinthGeos, boxGeo(0.14, stLen, 0.14, tx,
                                    (topY + anchorY) / 2, tz + dir * reach / 2, '#b8c4d4', { x: -dir * stAng }));
                            }
                        }
                        // 塔基碰撞 1.6×1.6，车不会穿柱
                        colliders.push({ x: tx, z: tz, hw: 0.8, hd: 0.8, h: shaftBase + PH });
                        if (shaftBase + PH > shaftTop) shaftTop = shaftBase + PH;
                    }
                    if (shaftTop > -Infinity) {
                        // 塔顶横梁：两端落在塔顶 / 对岸护栏上方
                        if (horizSpan) {
                            pushChunked(plinthGeos, boxGeo(1.6, 2.2, CELL - 1.2, wc, shaftTop - 1.1, zc, '#7a828e'));
                        } else {
                            pushChunked(plinthGeos, boxGeo(CELL - 1.2, 2.2, 1.6, wc, shaftTop - 1.1, zc, '#7a828e'));
                        }
                    }
                } else if (overWater && (cx + cy) % 2 === 1) {
                    // 桥面每隔两格装暖白/青蓝路灯杆（同样按实际桥面高落地）
                    const lx = horizSpan ? wc : (x1 - 1.1);
                    const lz = horizSpan ? (z0 + 1.1) : zc;
                    const gy = hAtWorld(lx, lz);
                    pushChunked(poleGeos, placeCylinder(lampPost, lx, gy + 3.6, lz));
                    const lg = boxGeo(1.1, 0.28, 1.1, lx, gy + 7.1, lz, null);
                    setGlow(lg, '#ffdca0', 1.0);
                    pushChunked(lampGeos, lg);
                }
                if (isWater(cx, cy - 1)) bridgeRail(x0, z0 + 0.25, x1, z0 + 0.25);
                if (isWater(cx, cy + 1)) bridgeRail(x0, z1 - 0.25, x1, z1 - 0.25);
                if (isWater(cx - 1, cy)) bridgeRail(x0 + 0.25, z0, x0 + 0.25, z1);
                if (isWater(cx + 1, cy)) bridgeRail(x1 - 0.25, z0, x1 - 0.25, z1);
                // 桥面中心虚线：沿跨向 4.5 m、宽 0.16 m（旧尺寸 8×0.7 m 像一条白板），
                // 虚线高度由 groundPatch 跟着桥面走
                if (horizSpan) groundPatch(markBuf, wc - 2.25, zc - 0.08, wc + 2.25, zc + 0.08, 0.07, markColor, 1);
                else groundPatch(markBuf, wc - 0.08, zc - 2.25, wc + 0.08, zc + 2.25, 0.07, markColor, 1);
                continue;
            }
            if (type !== 1) continue;

            // 邻水判定
            let nearWater = false;
            for (let dy = -1; dy <= 1 && !nearWater; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    if (isWater(cx + dx, cy + dy) && !isBridge(cx + dx, cy + dy)) { nearWater = true; break; }
                }
            }
            const green = greenMask[i] === 1;
            const cellHeight = cellH(cx, cy);

            const runwayCell = !!(d && d.airfield && cy === RUNWAY_CY);
            if (runwayCell) {
                /* 机场跑道：整格铺深色沥青（30 m 宽，比城市道路的 12 m 宽），
                   画中线长虚线与两侧实线，跳过城市车道虚线 / 斑马线 / 人行道。
                   这一行是道路格，AI 车会从跑道上过 —— 地图数据如此，保持可行驶。 */
                groundPatch(roadBuf, x0, z0, x1, z1, ASPHALT_LIFT, runwayColor, ROAD_SUBDIV);
                // 中线：每格 20 m 实 + 10 m 空；两侧各一条跑道边线
                groundPatch(markBuf, wc - 10, zc - 0.45, wc + 10, zc + 0.45, 0.07, runwayMarkColor, 1);
                groundPatch(markBuf, wc - 15, zc - 5.4, wc + 15, zc - 5.0, 0.07, runwayMarkColor, 1);
                groundPatch(markBuf, wc - 15, zc + 5.0, wc + 15, zc + 5.4, 0.07, runwayMarkColor, 1);
            } else if (isRd) {
                // 道路格断面：中间 12 米沥青（AI 车道按这个宽度算），两侧各 9 米人行道：
                // 靠路 4.5 米步道 + 外侧 4.5 米建筑前区。重庆老城是窄巷密路，路面不宜过宽。
                const up = isRoad(cx, cy - 1);
                const dn = isRoad(cx, cy + 1);
                const lf = isRoad(cx - 1, cy);
                const rt = isRoad(cx + 1, cy);
                const inter = up && dn && lf && rt;
                const vBand = up || dn;         // 纵向沥青带
                const hBand = lf || rt;         // 横向沥青带
                const ax0 = wc - ROAD_W / 2, ax1 = wc + ROAD_W / 2;
                const az0 = zc - ROAD_W / 2, az1 = zc + ROAD_W / 2;

                // 沥青：纵向带铺满全格；横向带只补纵向带两侧，避免共面重叠
                if (vBand) groundPatch(roadBuf, ax0, z0, ax1, z1, ASPHALT_LIFT, roadColor, ROAD_SUBDIV);
                if (hBand) {
                    if (vBand) {
                        groundPatch(roadBuf, x0, az0, ax0, az1, ASPHALT_LIFT, roadColor, ROAD_SUBDIV);
                        groundPatch(roadBuf, ax1, az0, x1, az1, ASPHALT_LIFT, roadColor, ROAD_SUBDIV);
                    } else {
                        groundPatch(roadBuf, x0, az0, x1, az1, ASPHALT_LIFT, roadColor, ROAD_SUBDIV);
                    }
                }
                if (!vBand && !hBand) groundPatch(roadBuf, ax0, az0, ax1, az1, ASPHALT_LIFT, roadColor, ROAD_SUBDIV);

                /* 轮迹磨光带：车道中心 ±2.2 m 两条 0.9 m 宽的淡带（约 5% 提亮）。
                   沥青贴图 9 米一循环、噪声两边对称，光靠 albedo 读不出「车压出来的两条亮痕」；
                   这里用顶点色提亮两条长条（同在 roadBuf 里合并，新增 0 次 draw call）。
                   路口整块跳过：那里没有连续的行车轨迹，叠四条出来反而像斑马线。 */
                if (!inter) {
                    const WEAR_OFF = 2.2, WEAR_HW = 0.45, WEAR_Y = 0.03;
                    if (vBand) {
                        groundPatch(roadBuf, wc - WEAR_OFF - WEAR_HW, z0, wc - WEAR_OFF + WEAR_HW, z1, WEAR_Y, roadWearColor, 1);
                        groundPatch(roadBuf, wc + WEAR_OFF - WEAR_HW, z0, wc + WEAR_OFF + WEAR_HW, z1, WEAR_Y, roadWearColor, 1);
                    } else if (hBand) {
                        groundPatch(roadBuf, x0, zc - WEAR_OFF - WEAR_HW, x1, zc - WEAR_OFF + WEAR_HW, WEAR_Y, roadWearColor, 1);
                        groundPatch(roadBuf, x0, zc + WEAR_OFF - WEAR_HW, x1, zc + WEAR_OFF + WEAR_HW, WEAR_Y, roadWearColor, 1);
                    }
                }

                // 人行道：直线段直接用两条通长的铺装带（每带内圈步道 + 外圈前区），
                // 路口 / 转弯才拆成四角 + 四臂 —— 几何完全一致，但直线段的面片数少一半以上
                if (vBand && !hBand) {
                    sidewalkBlock(x0, z0, ax0, z1, 'x1');
                    curbRun(ax0, z0, ax0, z1, 1, 0);
                    outerSkirt(x0, z0, x0, z1, -1, 0);
                    sidewalkBlock(ax1, z0, x1, z1, 'x0');
                    curbRun(ax1, z0, ax1, z1, -1, 0);
                    outerSkirt(x1, z0, x1, z1, 1, 0);
                } else if (hBand && !vBand) {
                    sidewalkBlock(x0, z0, x1, az0, 'z1');
                    curbRun(x0, az0, x1, az0, 0, 1);
                    outerSkirt(x0, z0, x1, z0, 0, -1);
                    sidewalkBlock(x0, az1, x1, z1, 'z0');
                    curbRun(x0, az1, x1, az1, 0, -1);
                    outerSkirt(x0, z1, x1, z1, 0, 1);
                } else {
                    // 四角铺装：临路边铺步道 + 路缘石，其余铺建筑前区
                    cornerBlock(x0, z0, -1, -1, vBand, hBand);
                    cornerBlock(x1 - SIDEWALK_W, z0, 1, -1, vBand, hBand);
                    cornerBlock(x0, z1 - SIDEWALK_W, -1, 1, vBand, hBand);
                    cornerBlock(x1 - SIDEWALK_W, z1 - SIDEWALK_W, 1, 1, vBand, hBand);
                    // 四臂（12 米宽 × 9 米深）：对应方向没有沥青带时才是人行道
                    if (!vBand) {
                        sidewalkBlock(ax0, z0, ax1, az0, 'z1');        // 北臂
                        curbRun(ax0, az0, ax1, az0, 0, 1);
                        outerSkirt(x0, z0, x1, z0, 0, -1);
                        sidewalkBlock(ax0, az1, ax1, z1, 'z0');        // 南臂
                        curbRun(ax0, az1, ax1, az1, 0, -1);
                        outerSkirt(x0, z1, x1, z1, 0, 1);
                    }
                    if (!hBand) {
                        sidewalkBlock(x0, az0, ax0, az1, 'x1');        // 西臂
                        curbRun(ax0, az0, ax0, az1, 1, 0);
                        outerSkirt(x0, z0, x0, z1, -1, 0);
                        sidewalkBlock(ax1, az0, x1, az1, 'x0');        // 东臂
                        curbRun(ax1, az0, ax1, az1, -1, 0);
                        outerSkirt(x1, z0, x1, z1, 1, 0);
                    }
                }

                // 车道虚线（路口不画）：0.16 m 宽 × 3 m 长。
                // 旧尺寸 0.7 × 4.5 m 近看就是一块白漆板，车道上像贴着标牌。
                if (!inter) {
                    if (vBand) {
                        for (let s = -12; s <= 12; s += 9) {
                            groundPatch(markBuf, wc - 0.08, zc + s - 1.5, wc + 0.08, zc + s + 1.5, 0.07, markColor, 1);
                        }
                    } else {
                        for (let s = -12; s <= 12; s += 9) {
                            groundPatch(markBuf, wc + s - 1.5, zc - 0.08, wc + s + 1.5, zc + 0.08, 0.07, markColor, 1);
                        }
                    }
                } else {
                    // 斑马线：四条进口各铺一条，条纹顺着车行方向，
                    // 距路口边缘 1.2 米、深 3 米 —— 全部落在沥青上，且离中央路口框还有 4.8 米
                    // 10 条 0.55 米宽的条纹 + 0.6 米间距 = 10.9 米，正好居中铺在 12 米路面上
                    const BAR = 0.55, GAP = 1.15, DEPTH = 3, OFS = 1.2;
                    for (let t = -5.175; t < 5.45; t += GAP) {
                        groundPatch(markBuf, wc + t - BAR / 2, z0 + OFS, wc + t + BAR / 2, z0 + OFS + DEPTH, 0.075, markColor, 1);
                        groundPatch(markBuf, wc + t - BAR / 2, z1 - OFS - DEPTH, wc + t + BAR / 2, z1 - OFS, 0.075, markColor, 1);
                        groundPatch(markBuf, x0 + OFS, zc + t - BAR / 2, x0 + OFS + DEPTH, zc + t + BAR / 2, 0.075, markColor, 1);
                        groundPatch(markBuf, x1 - OFS - DEPTH, zc + t - BAR / 2, x1 - OFS, zc + t + BAR / 2, 0.075, markColor, 1);
                    }
                }

                // 检修井盖：沥青上的深色圆盘，稀疏分布（独立随机流，不扰动建筑布局）
                if ((vBand || hBand) && streetRng() < 0.07) {
                    const mx = vBand ? wc + rr(streetRng, -3.2, 3.2) : wc + rr(streetRng, -9, 9);
                    const mz = vBand ? zc + rr(streetRng, -9, 9) : zc + rr(streetRng, -3.2, 3.2);
                    const my = hAtWorld(mx, mz);
                    pushChunked(propGeos, placeCylinder(manholeCover, mx, my + 0.045, mz));
                }
            } else {
                let col = d ? d.fill : COLOR_DEFAULT;
                if (green) col = d && d.green ? d.fill : COLOR_GREEN;
                else if (nearWater) col = COLOR_SAND;
                else if (d && d.green) col = COLOR_GREEN;
                groundPatch(groundBuf, x0, z0, x1, z1, 0, terrainColor, TERRAIN_SUBDIV, baseColor(col));
            }

            // （非道路格的人行道已并入道路格的铺装里，这里不再重复铺）

            // 岸壁与吊脚楼支柱：临水且地势较高的陆地格
            /* dir 表：dx/dy 是网格方向，ox/oz 是「该侧格边」在世界坐标里的偏移。
               以前这张表把 X 向的偏移配到了 Z 向的邻居上（西邻→北边、北邻→东边），
               于是整排崖面和岸堤绕格子转了 90°：**真正临水的那条边上既没有崖面
               也没有岸堤**（从滨江路看过去是路肩下面一段空洞），而岸堤却横在
               别的边上、有时正压在车道里（实测九龙坡沿江 (39/43/46/48, 72)）。
               现在按方向对齐；崖面与倒影无条件生成，只有岸堤在滨江路上外移。 */
            const dirs = [
                { dx: -1, dy: 0, ox: -CELL / 2, oz: 0, horiz: false },   // 西：边线沿 z 走
                { dx: 1, dy: 0, ox: CELL / 2, oz: 0, horiz: false },     // 东
                { dx: 0, dy: -1, ox: 0, oz: -CELL / 2, horiz: true },    // 北：边线沿 x 走
                { dx: 0, dy: 1, ox: 0, oz: CELL / 2, horiz: true },      // 南
            ];
            const roadCell = isRoad(cx, cy);
            for (const dir of dirs) {
                const nx = cx + dir.dx;
                const ny = cy + dir.dy;
                if (!isWater(nx, ny)) continue;
                if (isBridge(nx, ny)) continue;    // 留出桥口
                /* 路从水上过（堤道 / 高架）：邻格地形是水、但路面压在水上。
                   这种格子不能立岸堤 —— 堤会横在自家车道上（实测 4 条车道）；
                   崖面照旧，岸壁必须连续。 */
                const horiz = dir.horiz;
                const lx = wc + dir.ox;
                const lz = zc + dir.oz;
                const sx = horiz ? CELL : 1.4;
                const sz = horiz ? 1.4 : CELL;
                // 岸边地形高度（格边处）
                const edgeA = horiz ? hAtWorld(lx - CELL / 2, lz) : hAtWorld(lx, lz - CELL / 2);
                const edgeB = horiz ? hAtWorld(lx + CELL / 2, lz) : hAtWorld(lx, lz + CELL / 2);
                const edgeY = (edgeA + edgeB) / 2;
                /* 岸堤：防止玩家走进水里。滨江路上再往水面方向外移 1.2 m，
                   并保证碰撞盒内侧面离道路中线（= 格心）≥ ASPHALT_HALF + 0.8；
                   实在挤不下就只留崖面 —— 崖面永远不能省。 */
                const wx = lx + dir.dx * (roadCell ? 1.2 : 0);
                const wz = lz + dir.dy * (roadCell ? 1.2 : 0);
                let wallOk = !isRoad(nx, ny);
                if (wallOk && roadCell) {
                    const inner = Math.abs(horiz ? (wz - zc) : (wx - wc)) - 0.7;
                    if (inner < ASPHALT_HALF + 0.8) wallOk = false;
                }
                if (wallOk) {
                    pushChunked(seawallGeos, boxGeo(sx, 0.55, sz, wx, edgeY + 0.27, wz, '#9a9a92'));
                    colliders.push({
                        x: wx, z: wz,
                        hw: horiz ? CELL / 2 : 0.7,
                        hd: horiz ? 0.7 : CELL / 2,
                        h: edgeY + 0.55,
                    });
                }
                // 崖面：江岸的竖直石壁，从水面下沿到岸顶（无条件，路面也一样）
                // 法线必须指向水面：horiz 的边线沿 x 走，法线是 ±z；否则沿 z 走、法线 ±x。
                if (horiz) {
                    cliffPatch(cliffBuf, lx - CELL / 2, lz, lx + CELL / 2, lz, WATER_Y - 2.5, edgeA, edgeB, cliffCol, [0, dir.dy]);
                } else {
                    cliffPatch(cliffBuf, lx, lz - CELL / 2, lx, lz + CELL / 2, WATER_Y - 2.5, edgeA, edgeB, cliffCol, [dir.dx, 0]);
                }
                // 吊脚楼 / 高架支柱：只在落差不大时用细柱撑，
                // 落差大的地方靠上面那道崖壁表现（否则会出现几十米高的细柱，像骨架）
                if (cellHeight > 5 && cellHeight < 14) {
                    for (let k = 0; k < 4; k++) {
                        const ox = (k & 1 ? 1 : -1) * (CELL / 2 - 3.5);
                        const oz = (k & 2 ? 1 : -1) * (CELL / 2 - 3.5);
                        const pTop = hAtWorld(wc + ox, zc + oz);
                        pushChunked(plinthGeos, cylGeo(0.55, 0.65, Math.max(0.5, pTop - 0.2), 6, wc + ox, (pTop - 0.2) / 2, zc + oz, '#5d6169'));
                    }
                    pushChunked(plinthGeos, boxGeo(CELL - 4, 0.5, CELL - 4, wc, edgeY - 0.35, zc, '#4e525a'));
                }
                // 岸上霓虹在江面的倒影带（加色混合，贴在水面上）
                if (d) {
                    const nCol = new THREE.Color(d.neon);
                    reflectGeos.push(quadGeo(CELL * 0.9, CELL * 0.9,
                        lx + dir.dx * (CELL / 2), -0.45, lz + dir.dy * (CELL / 2), nCol.getHex()));
                }
            }
        }
    }

    /* ---------------- 挡土墙（相邻格高差 > 6m） ---------------- */
    // 地表在相邻陆地格之间是连续的双线性曲面（无空洞），
    // 因此这里只补"挡土墙"：在高的一侧沿格边立一道深灰混凝土墙，
    // 让 6 米以上的落差读起来是重庆式梯坎而不是缓坡。
    for (let cy = 0; cy < MAP_H; cy++) {
        for (let cx = 0; cx < MAP_W; cx++) {
            const i = cy * MAP_W + cx;
            const t = cells[i];
            if (t !== 1) continue;
            const hHere = cellH(cx, cy);
            const w = cellToWorld(cx, cy);
            const pairs = [
                { nx: cx + 1, ny: cy, horiz: true },
                { nx: cx, ny: cy + 1, horiz: false },
            ];
            for (const p of pairs) {
                if (p.nx < 0 || p.ny < 0 || p.nx >= MAP_W || p.ny >= MAP_H) continue;
                const j = p.ny * MAP_W + p.nx;
                if (cells[j] !== 1) continue;
                const hThere = cellH(p.nx, p.ny);
                const diff = hHere - hThere;
                if (Math.abs(diff) <= 6) continue;
                const high = Math.max(hHere, hThere);
                const low = Math.min(hHere, hThere);
                const wallH = high - low;
                const midY = (high + low) / 2;
                // 墙体向低侧偏 1.1 m：正面朝街，背面埋进坡里
                const off = diff > 0 ? 1.1 : -1.1;
                if (p.horiz) {
                    const lx = (w.x + cellToWorld(p.nx, p.ny).x) / 2;
                    // 靠高的一侧立墙（墙体向低处略微倾斜的观感由宽度提供）
                    pushChunked(seawallGeos, boxGeo(2.2, wallH, CELL, lx + off, midY, w.z, '#55565e'));
                } else {
                    const lz = (w.z + cellToWorld(p.nx, p.ny).z) / 2;
                    pushChunked(seawallGeos, boxGeo(CELL, wallH, 2.2, w.x, midY, lz + off, '#55565e'));
                }
                /* ---- 较高的挡土墙加细节（压顶 / 基脚 / 分缝 / 泄水孔 / 雨痕 / 爬藤 / 补丁） ----
                   注意：上面的门槛已经是「相邻格高差 > 6 m」，全城 873 面墙净高都 > 6 m，
                   所以 wallH >= 4.5 其实筛不掉任何一面；全补要 873×40 ≈ 35k 三角形，超预算。
                   这里仅补低侧是道路格的墙面（临街面）且净高 >= 6.5 m。
                   地图数据共 256 面 × 40 个三角形 = 10,240，低于 12k 上限。
                   细节只生成在朝低侧的表面，并并入既有 seawallGeos 结构块。 */
                const lowX = diff > 0 ? p.nx : cx;
                const lowY = diff > 0 ? p.ny : cy;
                if (wallH >= 6.5 && isRoad(lowX, lowY)) {
                    const alongX = !p.horiz;
                    const wx0 = p.horiz ? (w.x + cellToWorld(p.nx, p.ny).x) / 2 + off : w.x;
                    const wz0 = p.horiz ? w.z : (w.z + cellToWorld(p.nx, p.ny).z) / 2 + off;
                    // cellToWorld makes +x / +z point toward the positive-index neighbor;
                    // diff picks the low-side face, and the detail boxes sit 12 cm proud
                    // of it so distant faces do not z-fight with the wall.
                    const frontSign = diff > 0 ? 1 : -1;
                    const front = alongX
                        ? (frontSign > 0 ? F_ZP : F_ZN)
                        : (frontSign > 0 ? F_XP : F_XN);
                    const mk = (len, h, thick, o, y, color) => pushChunked(seawallGeos, boxGeoFaces(
                        alongX ? len : thick, h, alongX ? thick : len,
                        alongX ? wx0 + o : wx0 + frontSign * 0.12, y,
                        alongX ? wz0 + frontSign * 0.12 : wz0 + o,
                        color, [front]));
                    mk(CELL + 0.2, 0.26, 2.5, 0, high + 0.13, '#8f9098');           // 压顶（比墙亮）
                    mk(CELL + 0.1, 0.45, 2.35, 0, low + 0.22, '#303138');           // 基脚（比墙深）
                    mk(CELL, 0.14, 2.24, 0, low + wallH * 0.55, '#303138');         // 水平分缝
                    for (let k = 1; k <= 5; k++) {                                  // 竖向分缝每 5 m，离端 5 m 起
                        mk(0.12, wallH - 0.7, 2.26, -CELL / 2 + k * 5, midY, '#303138');
                    }
                    for (const o of [-8, 0, 8]) {                                   // 泄水孔 + 雨痕
                        mk(0.26, 0.26, 2.26, o, low + 0.9, '#1c1d22');
                        mk(0.5, 1.25, 2.40, o, low + 0.175, '#292a30');
                    }
                    for (const e of [-1, 1]) {                                      // 两端苔藓 + 爬藤
                        const o = e * (CELL / 2 - 0.55);
                        mk(1.1, 0.35, 2.28, o, low + 0.625, '#4f7a46');
                        mk(0.35, wallH * 0.55, 2.27, o, low + wallH * 0.275, '#42663c');
                    }
                    for (const e of [-1, 1]) {                                      // 1/3、2/3 处混凝土补丁
                        mk(3.8, 2.0, 2.23, e * CELL / 6, midY, '#676870');
                    }
                }
            }
        }
    }

    /* ---------------- 地标保留区 ---------------- */

    const reserved = new Uint8Array(MAP_W * MAP_H);
    const WIDE_LANDMARKS = new Set(['gates', 'studio', 'hangar', 'depot', 'wugong']);
    for (const lm of LANDMARKS) {
        const pad = WIDE_LANDMARKS.has(lm.kind) ? 1 : 0;
        for (let dy = -pad; dy <= pad; dy++) {
            for (let dx = -pad; dx <= pad; dx++) {
                const x = lm.cx + dx;
                const y = lm.cy + dy;
                if (x < 0 || y < 0 || x >= MAP_W || y >= MAP_H) continue;
                reserved[y * MAP_W + x] = 1;
            }
        }
    }
    // 出生点与三家喷漆店格不建楼，保留干净的路口/车位视野
    for (const [rx, ry] of [[START_CELL.cx, START_CELL.cy], [58, 63], [47, 50], [84, 37]]) {
        if (rx >= 0 && ry >= 0 && rx < MAP_W && ry < MAP_H) reserved[ry * MAP_W + rx] = 1;
    }

    /* ---------------- 建筑 ---------------- */

    const occupied = new Uint8Array(MAP_W * MAP_H);
    let buildingCount = 0;
    let signCount = 0;
    let neonBuildingCount = 0;
    let palmCount = 0;
    let lampCount = 0;
    // 路灯灯头位置（世界坐标 + 道路走向），给 render/lightpools.js 铺地面光池用。
    // alongX = true 表示路灯所在的路面沿 X 延伸（光池在 X 方向拉长）。
    const lampSpots = [];
    // 街面家具要用的两张小表：临街立面锚点（挂电缆 / 横幅）与灯杆落点（电缆的另一头）。
    const facadeAnchors = new Map();
    const poleSpots = [];
    // 街面细节计数（报告 / 调密度用，不参与逻辑）
    const facadeStats = { pilasters: 0, lintels: 0, ac: 0, pipes: 0, awnings: 0, stairs: 0, balconies: 0 };
    let roofCount = 0;
    // B8：每栋建筑的 { x, z, h }（世界坐标 + 高度米），供 NBGame.debug.tallest 使用
    const buildingHeights = [];

    const insetOf = (cx, cy) => ({
        l: isRoad(cx - 1, cy) ? 5 : 2,
        r: isRoad(cx + 1, cy) ? 5 : 2,
        u: isRoad(cx, cy - 1) ? 5 : 2,
        d: isRoad(cx, cy + 1) ? 5 : 2,
    });

    /** 区域风格标记 */
    const styleOf = (d) => (d ? {
        dense: !!d.dense, stilt: !!d.stilt, oldtown: !!d.oldtown, slope: !!d.slope,
        industrial: !!d.industrial, campus: !!d.campus, docks: !!d.docks, airfield: !!d.airfield,
    } : {
        dense: false, stilt: false, oldtown: false, slope: false,
        industrial: false, campus: false, docks: false, airfield: false,
    });

    // 旧街暖木色 / 工业厂房色
    const OLDTOWN_WALLS = ['#8a6a4a', '#7a5a3e', '#96785a', '#6d4e38'];
    const OLDTOWN_ROOF = '#5a3a2a';
    const INDUSTRIAL_WALL = ['#5c564a', '#4e4a42', '#67604f'];
    const CONTAINER_COLORS = ['#c85a4a', '#4a7ac8', '#c8a84a', '#5ac88a', '#8a5ac8', '#c85a9a'];

    for (let cy = 0; cy < MAP_H; cy++) {
        for (let cx = 0; cx < MAP_W; cx++) {
            const i = cy * MAP_W + cx;
            if (cells[i] !== 1) continue;
            if (roadMask[i] === 1) continue;
            if (greenMask[i] === 1) continue;
            if (reserved[i] === 1) continue;
            if (occupied[i] === 1) continue;
            const d = districtAt(cx, cy);
            const st = styleOf(d);
            const density = d ? d.density : 0.35;
            /* 密度抽样保持每格恰好一次（随机流位置不动）；机场机库是手工排布的地标
               构件，不参与这次抽样 —— 以前 46% 的机库格被密度门槛吞掉，
               现在的跑道行是道路格，机库是唯一还能看出「机场」的东西。 */
            const roll = rng();
            const hangarSlot = st.airfield && (cy === 52 || cy === 68) && cx % 4 === 1;
            if (roll > density && !hangarSlot) continue;

            const ins = insetOf(cx, cy);
            const c0 = cellToWorld(cx, cy);
            const gy = hAtWorld(c0.x, c0.z);   // 该格地表高度

            /* ---- 机场：机库 + 机务房（跑道在铺地段绘制，见 runwayCell） ---- */
            if (st.airfield) {
                if (cy === 52 || cy === 68) {
                    if (cx % 4 === 1) {
                        // 机库：拱顶厂房
                        const R = 11;
                        const SEG = 8;
                        for (let k = 0; k < SEG; k++) {
                            const a = (k / (SEG - 1)) * Math.PI;
                            const chord = 2 * R * Math.sin(Math.PI / (2 * (SEG - 1))) + 0.6;
                            const g = new THREE.BoxGeometry(chord, 0.8, 24);
                            g.rotateZ(a + Math.PI / 2);
                            g.translate(c0.x, gy + Math.sin(a) * R, c0.z);
                            setColor(g, '#8d959d');
                            pushChunked(wallGeos, g);
                        }
                        pushChunked(propGeos, boxGeo(26, 0.8, 26, c0.x, gy + 0.3, c0.z, '#6d747c'));
                        colliders.push({ x: c0.x, z: c0.z, hw: 13, hd: 12, h: gy + 12 });
                        occupied[i] = 1;
                        continue;
                    }
                }
                // 其余机场地块：低矮机务房
                const body = cityBoxGeometry(16, 5, 12, c0.x, gy + 2.5, c0.z);
                applyFacadeUV(body, 16, 5, 12, 3.2);
                setColor(body, '#7d858d');
                pushChunked(wallGeos, body);
                pushChunked(propGeos, boxGeo(17, 0.4, 13, c0.x, gy + 5.2, c0.z, '#5c636b'));
                colliders.push({ x: c0.x, z: c0.z, hw: 8, hd: 6, h: gy + 5 });
                occupied[i] = 1;
                continue;
            }

            /* ---- 码头：集装箱堆场 + 吊机 + 货轮 ---- */
            if (st.docks) {
                if (rng() < 0.62) {
                    // 集装箱堆
                    const rows = ri(rng, 1, 2);
                    const cols = ri(rng, 2, 4);
                    for (let r = 0; r < rows; r++) {
                        for (let cIdx = 0; cIdx < cols; cIdx++) {
                            const stack = ri(rng, 1, 3);
                            for (let s = 0; s < stack; s++) {
                                const cc = pick(rng, CONTAINER_COLORS);
                                const px = c0.x - 9 + cIdx * 6.2 + rr(rng, -0.4, 0.4);
                                const pz = c0.z - 6 + r * 6.4 + rr(rng, -0.4, 0.4);
                                pushChunked(propGeos, boxGeo(5.8, 2.6, 2.5, px, gy + 1.3 + s * 2.7, pz, cc));
                            }
                        }
                    }
                    colliders.push({ x: c0.x, z: c0.z, hw: 12, hd: 8, h: gy + 8 });
                } else if (rng() < 0.35) {
                    // 门式吊机
                    const legH = 17;
                    for (const sx of [-8, 8]) {
                        for (const sz of [-7, 7]) {
                            pushChunked(propGeos, cylGeo(0.6, 0.8, legH, 6, c0.x + sx, gy + legH / 2, c0.z + sz, '#c8a02c'));
                        }
                    }
                    pushChunked(propGeos, boxGeo(20, 1.6, 17, c0.x, gy + legH, c0.z, '#d0aa36'));
                    pushChunked(propGeos, boxGeo(24, 1.2, 2.4, c0.x, gy + legH - 1.4, c0.z, '#b8902a'));
                    pushChunked(propGeos, boxGeo(2.2, 6, 2.2, c0.x + 4, gy + legH - 4.4, c0.z, '#8d7a2a'));
                    colliders.push({ x: c0.x, z: c0.z, hw: 10, hd: 9, h: gy + legH });
                } else {
                    // 仓库
                    const body = cityBoxGeometry(22, 8, 15, c0.x, gy + 4, c0.z);
                    applyFacadeUV(body, 22, 8, 15, 3.2);
                    setColor(body, '#6b5f52');
                    pushChunked(wallGeos, body);
                    pushChunked(propGeos, boxGeo(23, 0.5, 16, c0.x, gy + 8.3, c0.z, '#4a423a'));
                    colliders.push({ x: c0.x, z: c0.z, hw: 11, hd: 7.5, h: gy + 8 });
                }
                occupied[i] = 1;
                continue;
            }

            /* ---- 校园：规整板楼阵列 ----
               板楼默认横跨两格（cx 与 cx+1）。**必须确认第二格真的可以建**：
               以前无条件跨两格，右邻格是道路时，54 m 宽的板楼就直接压在路面上
               （实测九龙坡 5 处，10 条车道中线整段埋在楼里）。
               现在右邻格不是空地（路 / 水 / 绿地 / 保留 / 已占）就退回单格板楼，
               保持这一排仍然连续，不在街区里打洞。 */
            if (st.campus) {
                if (cx % 2 !== 0 || cy % 3 !== 1) { occupied[i] = 1; continue; }
                const j = i + 1;
                const canSpan = cx + 1 < MAP_W
                    && cells[j] === 1
                    && roadMask[j] !== 1
                    && greenMask[j] !== 1
                    && reserved[j] !== 1
                    && occupied[j] !== 1;
                /* 两端各按真实退界内缩：跨格时右边界用右邻格自己的 r 退界 */
                const insR = canSpan ? insetOf(cx + 1, cy) : ins;
                const left = c0.x - CELL / 2 + ins.l;
                const right = c0.x + (canSpan ? CELL * 1.5 : CELL / 2) - insR.r;
                const slabW = Math.max(8, right - left);
                const bx = (left + right) / 2;
                const slabD = Math.max(8, CELL - ins.u - ins.d);
                const bz = c0.z + (ins.u - ins.d) / 2;
                const rowH = 13 + (cy % 5);
                const cfb = footBase(bx, bz, slabW, slabD);
                const body = cityBoxGeometry(slabW, rowH, slabD, bx, cfb.top + rowH / 2, bz);
                applyFacadeUV(body, slabW, rowH, slabD, 3.2);
                const rowWall = d ? pick(rng, wallPalette(d)) : '#8d8798';
                setColor(body, rowWall);
                pushChunked(wallGeos, body);
                pushChunked(propGeos, boxGeo(slabW + 0.6, 0.4, slabD + 0.6, bx, cfb.top + rowH + 0.2, bz, d ? d.roof : '#4a4553'));
                addPlinth(plinthGeos, slabW, slabD, bx, bz, cfb, rowWall);
                colliders.push({ x: bx, z: bz, hw: slabW / 2, hd: slabD / 2, h: cfb.top + rowH });
                // 板楼之间的小路绿化
                pushChunked(propGeos, boxGeo(slabW * 0.5, 0.9, 1.6, bx, cfb.top + 0.45, bz + slabD / 2 + 3, '#3f7a3c'));
                /* 只占真正覆盖到的格子：单格板楼不能把右邻格也标成已占 */
                occupied[i] = 1;
                if (canSpan) occupied[j] = 1;
                buildingCount++;
                buildingHeights.push({ x: bx, z: bz, h: rowH });
                continue;
            }

            /* ---- 工业：大跨度厂房体量，少而大 ----
               厂房默认占 2×2 格。以前只看起始格可建就直接跨 4 格，右/下邻格
               是道路时 56×54 m 的厂房就压在路面上（九龙坡沿江一片 10 条车道
               中线整段埋在楼里）。现在四格必须都是空地，否则退成单格厂房，
               保持厂区连片、不在街区里打洞。 */
            if (st.industrial) {
                if (cx % 2 !== 0 || cy % 2 !== 0) { occupied[i] = 1; continue; }
                const jR = i + 1;                      // (cx+1, cy)
                const jD = i + MAP_W;                  // (cx, cy+1)
                const jDR = i + MAP_W + 1;             // (cx+1, cy+1)
                const free = (k) => cells[k] === 1 && roadMask[k] !== 1
                    && greenMask[k] !== 1 && reserved[k] !== 1 && occupied[k] !== 1;
                const canSpan = cx + 1 < MAP_W && cy + 1 < MAP_H
                    && free(jR) && free(jD) && free(jDR);
                const spanW = canSpan ? 2 : 1;
                const spanD = canSpan ? 2 : 1;
                const insR2 = canSpan ? insetOf(cx + 1, cy) : ins;
                const insD2 = canSpan ? insetOf(cx, cy + 1) : ins;
                const left = c0.x - CELL / 2 + ins.l;
                const right = c0.x + (spanW === 2 ? CELL * 1.5 : CELL / 2) - insR2.r;
                const near = c0.z - CELL / 2 + ins.u;
                const far = c0.z + (spanD === 2 ? CELL * 1.5 : CELL / 2) - insD2.d;
                const shedW = Math.max(10, right - left);
                const shedD = Math.max(10, far - near);
                const shedH = rr(rng, 7, 13);
                const bx = (left + right) / 2;
                const bz = (near + far) / 2;
                const ifb = footBase(bx, bz, shedW, shedD);
                const body = cityBoxGeometry(shedW, shedH, shedD, bx, ifb.top + shedH / 2, bz);
                applyFacadeUV(body, shedW, shedH, shedD, 3.2);
                const shedWall = pick(rng, INDUSTRIAL_WALL);
                setColor(body, shedWall);
                pushChunked(wallGeos, body);
                addPlinth(plinthGeos, shedW, shedD, bx, bz, ifb, shedWall);
                // 锯齿形厂房屋顶
                const teeth = 5;
                for (let t = 0; t < teeth; t++) {
                    const tx = bx - shedW / 2 + (t + 0.5) * (shedW / teeth);
                    const tg = new THREE.BoxGeometry(shedW / teeth - 0.4, 2.4, shedD - 2);
                    tg.rotateZ(0.32);
                    tg.translate(tx, ifb.top + shedH + 1.1, bz);
                    setColor(tg, '#6a645a');
                    pushChunked(roofGeos, tg);
                }
                // 烟囱
                if (rng() < 0.6) {
                    const chx = bx + rr(rng, -shedW / 3, shedW / 3);
                    const chz = bz + rr(rng, -shedD / 3, shedD / 3);
                    const chH = rr(rng, 16, 26);
                    pushChunked(propGeos, cylGeo(1.6, 2.2, chH, 10, chx, ifb.top + chH / 2, chz, '#8a7d70'));
                    pushChunked(propGeos, placeCylinder(chimneyCap, chx, ifb.top + chH, chz));
                }
                colliders.push({ x: bx, z: bz, hw: shedW / 2, hd: shedD / 2, h: ifb.top + shedH });
                /* 只占真正覆盖到的格子：单格厂房不能把邻格也标成已占 */
                occupied[i] = 1;
                if (canSpan) { occupied[jR] = 1; occupied[jD] = 1; occupied[jDR] = 1; }
                buildingCount++;
                buildingHeights.push({ x: bx, z: bz, h: shedH });
                continue;
            }

            /* ---- 旧街：低矮密排，木色斜屋顶 ---- */
            if (st.oldtown) {
                const bw = CELL - ins.l - ins.r;
                const bd = CELL - ins.u - ins.d;
                if (bw < 8 || bd < 8) continue;
                const bx = c0.x + (ins.l - ins.r) / 2;
                const bz = c0.z + (ins.u - ins.d) / 2;
                const h = rr(rng, 3.2, 6.2);
                const fb = footBase(bx, bz, bw, bd);
                const gy = fb.top;
                const oldWall = pick(rng, OLDTOWN_WALLS);
                addPlinth(plinthGeos, bw, bd, bx, bz, fb, oldWall);
                const body = cityBoxGeometry(bw, h, bd, bx, gy + h / 2, bz);
                applyFacadeUV(body, bw, h, bd, 2.6);
                setColor(body, oldWall);
                pushChunked(wallGeos, body);
                const [front] = streetFaces(ins);
                if (front) {
                    addEntrance(propGeos, front, bx, gy, bz, bw, bd, 0,
                        hash01(i * 3 + 13) < 0.55 ? d.accent : null);
                    if (h > 4.8 && hash01(i * 3 + 17) < 0.66) {
                        addBalcony(propGeos, front, bx, gy + 2.6, bz, bw, bd,
                            -2.2, '#80624d', {
                                open: true, rail: '#5c4436', bars: 3,
                                laundry: hash01(i * 37 + 155) < 0.6,
                                clothA: '#c4b6a2', clothB: '#9aa8b4',
                            });
                    }
                    // 老街铺面：挑出一顶布棚，撑杆落在青石板上
                    if (hash01(i * 37 + 131) < 0.5) {
                        const oSpan = front === 'l' || front === 'r' ? bd : bw;
                        const cloth = hash01(i * 37 + 132) < 0.5
                            ? shadeHex(d.accent, -0.34) : shadeHex(d.roof, 0.12);
                        const ofx = front === 'l' ? bx - bw / 2 : front === 'r' ? bx + bw / 2 : bx;
                        const ofz = front === 'u' ? bz - bd / 2 : front === 'd' ? bz + bd / 2 : bz;
                        addShopAwning(propGeos, front, bx, gy + 2.92, bz, bw, bd,
                            (hash01(i * 37 + 133) - 0.5) * Math.max(0, oSpan - 9),
                            3.2, hAtWorld(ofx, ofz) + WALK_LIFT, cloth, '#4a3a30');
                    }
                }
                // 斜屋顶（两坡）
                const roofH = 1.7;
                for (const s of [-1, 1]) {
                    const rg = new THREE.BoxGeometry(bw + 1.2, 0.35, bd / 2 + 0.7);
                    rg.rotateX(s * 0.34);
                    rg.translate(bx, gy + h + roofH * 0.42, bz + s * bd / 4);
                    setColor(rg, OLDTOWN_ROOF);
                    pushChunked(roofGeos, rg);
                }
                pushChunked(propGeos, boxGeo(bw + 1.4, 0.3, bd + 1.4, bx, gy + h + 0.1, bz, '#4a3226'));
                colliders.push({ x: bx, z: bz, hw: bw / 2, hd: bd / 2, h: gy + h });
                // 门口暖灯
                if (rng() < 0.5) {
                    const s = neonSignGeo(ri(rng, 0, NEON_TEXTS.length - 1), 1.6, 4.2,
                        bx + bw / 2 + 0.16, gy + h * 0.6, bz, Math.PI / 2, '#ffb43d', neonAtlasV);
                    pushChunked(signGeosV, s);
                    signCount++;
                }
                buildingCount++;
                buildingHeights.push({ x: bx, z: bz, h });
                continue;
            }

            /* ---- 通用建筑 ---- */
            let w = CELL - ins.l - ins.r;
            let dd = CELL - ins.u - ins.d;
            if (w < 9 || dd < 9) continue;

            let bx = c0.x + (ins.l - ins.r) / 2;
            let bz = c0.z + (ins.u - ins.d) / 2;
            let bw = w;
            let bd = dd;
            let mergedInset;
            /* 可建范围 = 本格（合并时含邻格）的格边。坡地错落只允许在这个范围内平移：
               以前直接 ±4.5 m 平移，26 m 的楼在 30 m 格里必然越过格边 ——
               实测有楼压进车道、有楼悬在江面上。夹到格边后仍保留 ±2 m 的错落观感，
               但不会再有楼跨进道路格 / 水面格。 */
            let cellMinX = c0.x - CELL / 2, cellMaxX = c0.x + CELL / 2;
            let cellMinZ = c0.z - CELL / 2, cellMaxZ = c0.z + CELL / 2;

            // 合并成更大体量：密集区更容易合并
            const mergeChance = st.dense ? 0.45 : 0.3;
            const mergeDir = rng() < mergeChance ? (rng() < 0.5 ? 1 : 2) : 0;   // 1=右, 2=下
            if (mergeDir) {
                const nx = cx + (mergeDir === 1 ? 1 : 0);
                const ny = cy + (mergeDir === 2 ? 1 : 0);
                const ni = ny * MAP_W + nx;
                const ok = nx < MAP_W && ny < MAP_H && cells[ni] === 1 && roadMask[ni] !== 1
                    && greenMask[ni] !== 1 && reserved[ni] !== 1 && occupied[ni] !== 1;
                if (ok) {
                    const ins2 = insetOf(nx, ny);
                    const c1 = cellToWorld(nx, ny);
                    if (mergeDir === 1) {
                        const minX = c0.x - CELL / 2 + ins.l;
                        const maxX = c1.x + CELL / 2 - ins2.r;
                        const newW = maxX - minX;
                        if (newW > 20) {
                            bw = newW;
                            bx = (minX + maxX) / 2;
                            bd = Math.min(dd, CELL - ins2.u - ins2.d, 28);
                            bz = (c0.z + (ins.u - ins.d) / 2 + c1.z + (ins2.u - ins2.d) / 2) / 2;
                            mergedInset = ins2;
                            cellMaxX = c1.x + CELL / 2;
                            occupied[ni] = 1;
                        }
                    } else {
                        const minZ = c0.z - CELL / 2 + ins.u;
                        const maxZ = c1.z + CELL / 2 - ins2.d;
                        const newD = maxZ - minZ;
                        if (newD > 20) {
                            bd = newD;
                            bz = (minZ + maxZ) / 2;
                            bw = Math.min(bw, CELL - ins2.l - ins2.r, 28);
                            bx = (c0.x + (ins.l - ins.r) / 2 + c1.x + (ins2.l - ins2.r) / 2) / 2;
                            mergedInset = ins2;
                            cellMaxZ = c1.z + CELL / 2;
                            occupied[ni] = 1;
                        }
                    }
                }
            }
            if (bw < 9 || bd < 9) continue;

            // 坡地：建筑错落摆放，不整齐对齐（仍消耗两次 rng，随机流不变）
            if (st.slope) {
                const jx = rr(rng, -4.5, 4.5);
                const jz = rr(rng, -4.5, 4.5);
                // 0.5 m 留给裙房（碰撞盒比楼体每侧宽 0.45 m）：错落量再大也不能
                // 把裙房探到隔壁格（那里可能是车道或江面）。
                const loX = cellMinX + bw / 2 + 0.5, hiX = cellMaxX - bw / 2 - 0.5;
                const loZ = cellMinZ + bd / 2 + 0.5, hiZ = cellMaxZ - bd / 2 - 0.5;
                bx = loX <= hiX ? clamp(bx + jx, loX, hiX) : (cellMinX + cellMaxX) / 2;
                bz = loZ <= hiZ ? clamp(bz + jz, loZ, hiZ) : (cellMinZ + cellMaxZ) / 2;
            }

            // 高度：区域范围内随机（越高越倾向矮，模拟街区层次）
            const hMin = d ? d.hMin : 2;
            const hMax = d ? (st.dense ? Math.max(d.hMax, 24) : d.hMax) : 5;
            // 高度分布：偏向中段并带长尾，让城市有高低起伏而不是一堆矮盒
            const t = (rng() + rng() + rng()) / 3;      // 近似正态
            const h = Math.max(2.5, lerp(hMin, hMax, Math.pow(t, st.dense ? 0.8 : 1.15)));
            const glassy = d ? (d.glassy > 0.5 ? true : (d.glassy > 0.25 && rng() < 0.4)) : false;
            const wallCol = d ? pick(rng, wallPalette(d)) : '#9aa0a8';
            const roofCol = d ? d.roof : '#6b6b6b';
            const neonCol = d ? (rng() < 0.5 ? d.neon : d.accent) : '#ff6bd6';
            // 霓虹招牌只铺在 NEON_SHARE 的楼面上（其余楼只留暖色门灯/橱窗）。
            // 用 hash01 而不是 rng()：不消耗确定性 PRNG 流，城市布局与之前逐格一致。
            const neonBuilding = hash01(i * 7 + 9919) < NEON_SHARE;
            if (neonBuilding) neonBuildingCount++;

            // 基底：建筑坐在足迹地表上（最高角为准），低处补基座防止悬空
            const fb = footBase(bx, bz, bw, bd);
            let baseY = fb.top;

            // 吊脚楼：底部悬空抬起，下方留空做吊脚层 + 飞檐暖灯
            let lift = 0;
            if (st.stilt) {
                lift = rr(rng, 4.5, 11);
                baseY = fb.top + lift;
                const nLeg = 4;
                for (let k = 0; k < nLeg; k++) {
                    const ox = (k & 1 ? 1 : -1) * (bw / 2 - 2.5);
                    const oz = (k & 2 ? 1 : -1) * (bd / 2 - 2.5);
                    /* 每条腿落到自己脚下的地面：fb.top 是足迹「最高角」，
                       坡地上低侧的那两条腿如果从 fb.top 起步就会悬空。 */
                    const legBase = hAtWorld(bx + ox, bz + oz) - 0.35;
                    const legH = Math.max(0.6, baseY - legBase);
                    pushChunked(plinthGeos, cylGeo(0.5, 0.62, legH, 6, bx + ox, legBase + legH / 2, bz + oz, '#5f5348'));
                    // 横穿木梁
                    pushChunked(plinthGeos, boxGeo(bw - 4, 0.36, 0.36, bx, fb.top + lift * 0.55, bz + oz, '#4a3c30'));
                }
                pushChunked(plinthGeos, boxGeo(bw - 1, 0.6, bd - 1, bx, fb.top + lift - 0.3, bz, '#4e453c'));
                // 巴渝檐下暖色灯笼
                const lan = boxGeo(0.55, 0.7, 0.55, bx, baseY + 0.3, bz + bd / 2 + 0.55, null);
                setGlow(lan, '#ffbd66', 1.1);
                pushChunked(lampGeos, lan);
            } else {
                // 坡地：基座填掉高差并压到地面线以下，避免建筑一端悬空 / 黑色接缝
                addPlinth(plinthGeos, bw, bd, bx, bz, fb, wallCol);
            }

            const body = glassy
                ? glassBodyGeometry(bw, h, bd, bx, baseY, bz, wallCol, i)
                : cityBoxGeometry(bw, h, bd, bx, baseY + h / 2, bz);
            if (!glassy) {
                applyFacadeUV(body, bw, h, bd, 3.2);
                setColor(body, wallCol);
            }
            // 两套住宅立面交错，避免整城同一个窗格花色
            const useAlt = !glassy && rng() < 0.45;
            pushChunked(glassy ? glassGeos : (useAlt ? wallGeos2 : wallGeos), body);

            /* ---- 临街立面：底层商铺带 + 橱窗灯 + 檐口 ---- */
            const facing = streetFaces(ins);
            const hasPodium = h > 5.5 && facing.length > 0 && rng() < 0.82;
            if (hasPodium) {
                const podH = 3.2;
                // 商铺底座（比楼体略宽，形成一道檐）
                const pod = cityBoxGeometry(bw + 0.7, podH, bd + 0.7, bx, baseY + podH / 2, bz);
                const pc = new THREE.Color(wallCol);
                pc.offsetHSL(0, -0.04, -0.12);
                setColor(pod, '#' + pc.getHexString());
                pushChunked(wallGeos, pod);

                // 雨棚
                const aw = cityBoxGeometry(bw + 1.6, 0.22, bd + 1.6, bx, baseY + podH + 0.1, bz);
                setColor(aw, '#4a4048');
                pushChunked(wallGeos, aw);

                // 底层商铺橱窗贴图带：取代平淡色块，展现真实门面与夜宵卷帘韵味
                for (const f of facing) {
                    let ox = 0, oz = 0;
                    if (f === 'l') ox = -(bw / 2 + 0.37);
                    if (f === 'r') ox = bw / 2 + 0.37;
                    if (f === 'u') oz = -(bd / 2 + 0.37);
                    if (f === 'd') oz = bd / 2 + 0.37;
                    const sideFace = f === 'l' || f === 'r';
                    const span = (sideFace ? bd : bw) * 0.78;
                    const g = sideFace
                        ? cityBoxGeometry(0.14, 2.3, span, bx + ox, baseY + 1.45, bz + oz)
                        : cityBoxGeometry(span, 2.3, 0.14, bx + ox, baseY + 1.45, bz + oz);
                    const uv = new Float32Array(g.attributes.uv.array);
                    const reps = Math.max(0.5, span / 9.6);
                    for (let k = 0; k < uv.length; k += 2) uv[k] *= reps;
                    g.attributes.uv = new THREE.BufferAttribute(uv, 2);
                    setColor(g, '#ffffff');
                    pushChunked(shopGeos, g);
                }
            }

            // 跨两格地块时，临街面沿合并后的外边缘判断。
            const frontage = !mergedInset ? facing : streetFaces(mergeDir === 1 ? {
                l: ins.l, r: mergedInset.r, u: Math.max(ins.u, mergedInset.u), d: Math.max(ins.d, mergedInset.d),
            } : {
                l: Math.max(ins.l, mergedInset.l), r: Math.max(ins.r, mergedInset.r), u: ins.u, d: mergedInset.d,
            });
            if (frontage.length) {
                const firstFace = Math.floor(hash01(i * 3 + 19) * frontage.length);
                const front = frontage[firstFace];
                if (!lift) {
                    addEntrance(propGeos, front, bx, baseY, bz, bw, bd, hasPodium ? 0.35 : 0,
                        hash01(i * 3 + 13) < 0.38 ? d?.accent ?? '#85718a' : null);
                }
                const firstSill = glassy ? 4.04 : 4.17;
                if (h > 8) {
                    // 每 3.2 米的贴图含四排窗；挑出同一位置的窗台线。
                    const floors = Math.min(4, 1 + Math.floor((h - firstSill - 0.3) / 3.2));
                    for (let f = 0; f < Math.min(2, frontage.length); f++) {
                        const face = frontage[(firstFace + f) % frontage.length];
                        const span = face === 'l' || face === 'r' ? bd : bw;
                        pushChunked(propGeos, facadeBox(face, bx, baseY + firstSill, bz, bw, bd,
                            0, 0.045, span - 0.55, 0.12, 0.09, glassy ? '#232633' : '#37303b', SILL_FACES[face], floors));
                    }
                }
                if (d && !glassy && !st.dense && h > 6.4 && hash01(i * 3 + 17) < 0.52) {
                    // 住宅阳台：开放式铁栏杆 + 晾衣杆（比实心栏板更像住人的楼）
                    const bOpts = {
                        open: true,
                        rail: shadeHex(roofCol, 0.14),
                        bars: hash01(i * 37 + 151) < 0.5 ? 3 : 5,
                        laundry: hash01(i * 37 + 153) < 0.5,
                        clothA: shadeHex(wallCol, 0.28),
                        clothB: shadeHex(roofCol, 0.22),
                    };
                    addBalcony(propGeos, front, bx, baseY + 4.12, bz, bw, bd, -2.2, '#797078', bOpts);
                    facadeStats.balconies++;
                    if (h > 12 && hash01(i * 3 + 23) < 0.55) {
                        addBalcony(propGeos, front, bx, baseY + 7.32, bz, bw, bd, -2.2, '#797078', bOpts);
                        facadeStats.balconies++;
                    }
                }

                /* ---- 临街立面细节：壁柱 / 窗楣 / 空调 / 落水管 / 雨棚 / 外挂梯 ----
                   全部并进本格的 propGeos 缓冲（新增 0 次 draw call）；每种构件由
                   hash01 抽签，只有三到六成立面长得出东西，同一条街才不会变成
                   复制粘贴的装饰。颜色一律取分区调色板的明度变体。 */
                const dSpan = front === 'l' || front === 'r' ? bd : bw;
                const cols = clamp(Math.floor((dSpan - 1.4) / 3.2), 2, 6);
                const trim = shadeHex(wallCol, -0.06);
                const pipeCol = shadeHex(wallCol, -0.20);
                const fx = front === 'l' ? bx - bw / 2 : front === 'r' ? bx + bw / 2 : bx;
                const fz = front === 'u' ? bz - bd / 2 : front === 'd' ? bz + bd / 2 : bz;
                const frontGround = hAtWorld(fx, fz) + 0.10;
                if (h > 9 && hash01(i * 37 + 101) < 0.40) {
                    addPilasters(propGeos, front, bx, baseY + 6.2, bz, bw, bd, dSpan,
                        Math.max(2.4, h - 6.6), trim);
                    facadeStats.pilasters++;
                }
                if (h > 7.5 && hash01(i * 37 + 103) < 0.42) {
                    // 窗楣：贴窗头一道细挑，只占 1~2 层（避开通长窗台线）
                    const lanes = Math.min(3, Math.floor((h - firstSill - 2.6) / 3.2));
                    if (lanes >= 1) {
                        const f0 = Math.floor(hash01(i * 37 + 104) * lanes);
                        const n = (hash01(i * 37 + 105) < 0.45 && f0 + 1 < lanes) ? 2 : 1;
                        for (let k = 0; k < n; k++) {
                            addWindowSills(propGeos, front, bx, bz, bw, bd,
                                baseY + firstSill + 2.42 + (f0 + k) * 3.2, trim, cols);
                            facadeStats.lintels++;
                        }
                    }
                }
                if (h > 6 && hash01(i * 37 + 107) < 0.56) {
                    // 外挂空调机 + 冷凝水管：重庆立面上最抢眼的零件
                    const units = hash01(i * 37 + 108) < 0.35 ? 2 : 1;
                    const top = baseY + h - 1.0;
                    for (let k = 0; k < units; k++) {
                        const ay = Math.min(top, baseY + 4.9 +
                            hash01(i * 37 + 109 + k * 7) * Math.max(1, h - 7.2));
                        const along = (hash01(i * 37 + 111 + k * 7) - 0.5) * (dSpan - 2.6);
                        addACUnit(propGeos, front, bx, ay, bz, bw, bd, along, frontGround - 0.2,
                            '#aab2bc', pipeCol);
                        facadeStats.ac++;
                    }
                }
                if (h > 5 && hash01(i * 37 + 121) < 0.62) {
                    const side = hash01(i * 37 + 122) < 0.5 ? -1 : 1;
                    addDrainPipe(propGeos, front, bx, baseY, bz, bw, bd,
                        side * (dSpan / 2 - 0.30), baseY + h + 0.10, pipeCol);
                    facadeStats.pipes++;
                }
                if ((hasPodium || st.oldtown) && h > 4.4 && hash01(i * 37 + 131) < 0.50) {
                    // 店面雨棚：撑杆落在人行道上（离路缘 2.5 米以外，不占车行道）
                    const bays = dSpan > 19 ? 2 : 1;
                    const ow = hasPodium ? 0.35 : 0;
                    const cloth = hash01(i * 37 + 132) < 0.55
                        ? shadeHex(d ? d.accent : roofCol, -0.34)
                        : shadeHex(roofCol, 0.10);
                    for (let k = 0; k < bays; k++) {
                        const a = bays === 1
                            ? (hash01(i * 37 + 133) - 0.5) * Math.max(0, dSpan - 9)
                            : (k ? 1 : -1) * dSpan * 0.24;
                        addShopAwning(propGeos, front, bx, baseY + 2.92, bz,
                            bw + ow, bd + ow, a, 3.4, frontGround, cloth, '#4a4248');
                        facadeStats.awnings++;
                    }
                }
                if ((st.slope || st.stilt) && h > 4 && hash01(i * 37 + 141) < 0.34) {
                    // 外挂楼梯：坡地 / 吊脚楼的楼层比街面高一截，铁梯贴墙上去
                    const a0 = (hash01(i * 37 + 142) < 0.5 ? -1 : 1) * Math.max(1.2, dSpan / 2 - 3.6);
                    const sx = front === 'l' ? bx - bw / 2 - 1 : front === 'r' ? bx + bw / 2 + 1 : bx + a0;
                    const sz = front === 'u' ? bz - bd / 2 - 1 : front === 'd' ? bz + bd / 2 + 1 : bz + a0;
                    const rise = baseY - hAtWorld(sx, sz);
                    if (rise > 0.9) {
                        addExternalStair(propGeos, front, bx, baseY, bz, bw, bd, a0, rise,
                            '#6e6a74', '#4a4a54');
                        facadeStats.stairs++;
                    }
                }
                // 立面锚点：电缆 / 横幅从这一串点挂出去（贴墙、离地 6 米上下）
                if (!lift && baseY + h > 5.2) {
                    let anchors = facadeAnchors.get(i);
                    if (!anchors) facadeAnchors.set(i, anchors = []);
                    anchors.push({
                        x: fx, z: fz,
                        nx: front === 'l' ? -1 : front === 'r' ? 1 : 0,
                        nz: front === 'u' ? -1 : front === 'd' ? 1 : 0,
                        top: baseY + h,
                    });
                }
            }

            // 高层：顶部退台真正叠在屋顶上方 + 檐口 + 摩天玻璃塔冠天际线灯带
            let tierH = 0;
            if (h > 16) {
                const tw = bw * 0.72, td = bd * 0.72;
                tierH = h * 0.22;
                const tier = cityBoxGeometry(tw, tierH, td, bx, baseY + h + 0.4 + tierH / 2, bz);
                applyFacadeUV(tier, tw, tierH, td, 3.2);
                setColor(tier, wallCol);
                pushChunked(wallGeos, tier);
                const tierRoof = cityBoxGeometry(tw + 0.5, 0.35, td + 0.5, bx, baseY + h + 0.4 + tierH + 0.18, bz);
                setColor(tierRoof, roofCol);
                pushChunked(roofGeos, tierRoof);
                if (glassy) {
                    const topY = baseY + h + 0.4 + tierH + 0.45;
                    const crownGlow = boxGeo(tw + 0.8, 0.25, td + 0.8, bx, topY, bz, null);
                    setGlow(crownGlow, neonCol, 0.9);
                    pushChunked(lampGeos, crownGlow);
                    pushChunked(roofDetailGeos, cylGeo(0.18, 0.32, 6.5, 6, bx, topY + 3.2, bz, '#98a2b2'));
                }
            }
            // 檐口
            pushChunked(propGeos, boxGeo(bw + 1.1, 0.45, bd + 1.1, bx, baseY + h - 0.15, bz, '#33303a'));

            // 屋顶板
            const roof = cityBoxGeometry(bw + 0.6, 0.4, bd + 0.6, bx, baseY + h + 0.2, bz);
            setColor(roof, roofCol);
            pushChunked(roofGeos, roof);

            // 屋顶设备分开摆放，留出楼梯出口前的通道。
            const hasRoofStair = rng() < 0.3;
            if (hasRoofStair) {
                const roofY = baseY + h + 0.4 + tierH;
                const stairX = bx - bw * 0.24;
                const stairZ = bz - bd * 0.23;
                pushChunked(roofDetailGeos, detailGeo(3.1, 2.7, 2.8, stairX, roofY + 1.35, stairZ, '#76727c'));
                pushChunked(roofDetailGeos, detailGeo(1.04, 2.02, 0.08, stairX, roofY + 1.01, stairZ + 1.43, '#34333c'));
                // 保留原有随机取样顺序，让其他建筑和招牌的位置保持稳定。
                const n = ri(rng, 1, 3);
                for (let k = 0; k < n; k++) {
                    const uw = rr(rng, 1.6, 3.2);
                    const ud = rr(rng, 1.4, 2.8);
                    const uh = rr(rng, 0.8, 1.6);
                    const ux = bx + rr(rng, bw * 0.2, bw / 2 - uw / 2 - 0.25);
                    const uz = bz + (k - 0.5) * bd * 0.34 + rr(rng, -0.22, 0.22);
                    if (k < 2) pushChunked(roofDetailGeos, detailGeo(uw, uh, ud, ux, roofY + uh / 2, uz, '#8e939b'));
                }
                let tr = 1.08, th = 2.05;
                let tx = bx - bw * 0.24, tz = bz + bd * 0.25;
                if (rng() < 0.45) {
                    tr = rr(rng, 0.9, 1.5);
                    th = rr(rng, 1.8, 3);
                    tx = bx + rr(rng, -bw * 0.28, -bw * 0.18);
                    tz = bz + rr(rng, bd * 0.22, bd * 0.29);
                }
                pushChunked(roofDetailGeos, cylGeo(tr, tr, th, 8, tx, roofY + 0.3 + th / 2, tz, '#9a8f80'));
                pushChunked(roofDetailGeos, detailGeo(tr * 2.2, 0.3, tr * 2.2, tx, roofY + 0.15, tz, '#7d7367'));
            }

            // 屋顶杂件：水箱 / 天线 / 卫星锅 / 晾衣架 / 花盆。
            // 只在 30% 的楼顶抽一件 —— 屋顶是俯瞰视角的信息量来源，但不是杂物堆。
            if (hash01(i * 37 + 161) < 0.30) {
                const rfY = baseY + h + 0.4 + tierH;
                const tierK = tierH > 0 ? 0.72 : 1;
                addRoofClutter(roofDetailGeos, bx, rfY, bz, bw * tierK, bd * tierK, i + 7,
                    hasRoofStair ? { x: bx - bw * 0.24, z: bz - bd * 0.23 } : null);
                roofCount++;
            }

            const colHw = (hasPodium ? bw + 0.9 : bw) / 2;
            const colHd = (hasPodium ? bd + 0.9 : bd) / 2;
            colliders.push({ x: bx, z: bz, hw: colHw, hd: colHd, h: baseY + h + tierH + 0.4 });

            // 霓虹招牌：0~2 块，高楼贴墙，中低层带悬挑钢架双面伸出人行道上方（港味/山城夜街视觉纵深）
            // 循环永远跑满 signNum 次、把该消耗的 rng() 全部消耗掉，
            // 只是非霓虹楼不落地几何 —— 这样 gating 不会挪动随机流，城市布局逐格不变。
            const signNum = rng() < 0.28 ? 0 : (rng() < 0.62 ? 1 : 2);
            const emitSign = neonBuilding;
            for (let s = 0; s < signNum; s++) {
                const vertical = h >= 10;
                const sw = vertical ? rr(rng, 2.2, 3.4) : rr(rng, 3.0, 5.4);
                const sh = vertical ? sw * (neonAtlasV.cellH / neonAtlasV.cellW) : sw * (neonAtlasH.cellH / neonAtlasH.cellW);
                if (h < sh + 1.0) continue;
                const face = ri(rng, 0, 3);
                const sy = baseY + rr(rng, Math.max(4.4, sh / 2 + 0.35), Math.max(4.5, h - sh / 2 - 0.25));
                const idx = ri(rng, 0, NEON_TEXTS.length - 1);
                const layout = vertical ? neonAtlasV : neonAtlasH;
                const bucket = vertical ? signGeosV : signGeosH;
                const overhang = !vertical && facing.length > 0 && sy >= baseY + 4.3 && sw <= 4.4 && rng() < 0.42;
                if (!emitSign) continue;      // rng 已消耗，只是不落地
                if (overhang) {
                    const f = facing[s % facing.length];
                    const reach = sw * 0.5 + 0.65;
                    if (f === 'l' || f === 'r') {
                        const dirX = f === 'l' ? -1 : 1;
                        const sx = bx + dirX * (bw / 2 + reach);
                        pushChunked(propGeos, boxGeo(reach * 2 - sw * 0.4, 0.12, 0.12, bx + dirX * (bw / 2 + 0.38), sy, bz, '#323646'));
                        pushChunked(bucket, neonSignGeo(idx, sw, sh, sx, sy, bz + 0.06, 0, neonCol, layout));
                        pushChunked(bucket, neonSignGeo(idx, sw, sh, sx, sy, bz - 0.06, Math.PI, neonCol, layout));
                    } else {
                        const dirZ = f === 'u' ? -1 : 1;
                        const sz = bz + dirZ * (bd / 2 + reach);
                        pushChunked(propGeos, boxGeo(0.12, 0.12, reach * 2 - sw * 0.4, bx, sy, bz + dirZ * (bd / 2 + 0.38), '#323646'));
                        pushChunked(bucket, neonSignGeo(idx, sw, sh, bx + 0.06, sy, sz, Math.PI / 2, neonCol, layout));
                        pushChunked(bucket, neonSignGeo(idx, sw, sh, bx - 0.06, sy, sz, -Math.PI / 2, neonCol, layout));
                    }
                } else {
                    let g;
                    if (face === 0) g = neonSignGeo(idx, sw, sh, bx + bw / 2 + 0.18, sy, bz, Math.PI / 2, neonCol, layout);
                    else if (face === 1) g = neonSignGeo(idx, sw, sh, bx - bw / 2 - 0.18, sy, bz, -Math.PI / 2, neonCol, layout);
                    else if (face === 2) g = neonSignGeo(idx, sw, sh, bx, sy, bz + bd / 2 + 0.18, 0, neonCol, layout);
                    else g = neonSignGeo(idx, sw, sh, bx, sy, bz - bd / 2 - 0.18, Math.PI, neonCol, layout);
                    pushChunked(bucket, g);
                }
                signCount++;
            }

            // 街道杂物：垃圾桶 / 空调外机 / 遮阳棚
            if (rng() < 0.28) {
                const side = ri(rng, 0, 3);
                const ox = side === 0 ? -bw / 2 - 0.9 : (side === 1 ? bw / 2 + 0.9 : 0);
                const oz = side === 2 ? -bd / 2 - 0.9 : (side === 3 ? bd / 2 + 0.9 : 0);
                pushChunked(propGeos, placeCylinder(trashCan, bx + ox, baseY + 0.6, bz + oz));
            }
            if (rng() < 0.16 && h > 4) {
                const side = ri(rng, 0, 3);
                const ox = side === 0 ? -bw / 2 - 0.5 : (side === 1 ? bw / 2 + 0.5 : 0);
                const oz = side === 2 ? -bd / 2 - 0.5 : (side === 3 ? bd / 2 + 0.5 : 0);
                pushChunked(propGeos, boxGeo(1.2, 0.9, 1.0, bx + ox, baseY + 3.4, bz + oz, '#b6bcc4'));
            }
            if (rng() < 0.14 && h > 3) {
                const side = ri(rng, 0, 3);
                const y = baseY + 3.2;
                const g = side === 0
                    ? boxGeo(1.6, 0.25, 5, bx - bw / 2 - 0.7, y, bz, neonCol, { z: 0.16 })
                    : side === 1
                        ? boxGeo(1.6, 0.25, 5, bx + bw / 2 + 0.7, y, bz, neonCol, { z: -0.16 })
                        : side === 2
                            ? boxGeo(5, 0.25, 1.6, bx, y, bz - bd / 2 - 0.7, neonCol, { x: 0.16 })
                            : boxGeo(5, 0.25, 1.6, bx, y, bz + bd / 2 + 0.7, neonCol, { x: -0.16 });
                pushChunked(propGeos, g);
            }
            buildingCount++;
            // 塔楼/裙房合计高度（米），供 NBGame.debug.tallest 空间查询
            buildingHeights.push({ x: bx, z: bz, h: h + tierH });
        }
    }

    /* ---- 码头货轮（漂在水面上） ---- */
    for (let cy = 0; cy < MAP_H; cy++) {
        for (let cx = 0; cx < MAP_W; cx++) {
            const i = cy * MAP_W + cx;
            if (cells[i] !== 0) continue;
            const d = districtAt(cx, cy);
            if (!d || !d.docks) continue;
            // 只有靠近码头的江面才停船
            let nearDock = false;
            for (let dy = -2; dy <= 2 && !nearDock; dy++) {
                for (let dx = -2; dx <= 2; dx++) {
                    const nx = cx + dx, ny = cy + dy;
                    if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
                    const dd = districtAt(nx, ny);
                    if (dd && dd.docks && cells[ny * MAP_W + nx] === 1) { nearDock = true; break; }
                }
            }
            if (!nearDock || rng() > 0.22) continue;
            const wc = cellToWorld(cx, cy).x;
            const zc = cellToWorld(cx, cy).z;
            pushChunked(propGeos, boxGeo(34, 3.2, 11, wc, 1.0, zc, '#3f4a56'));
            pushChunked(propGeos, boxGeo(9, 5, 8, wc - 11, 4.6, zc, '#8a9099'));
            pushChunked(propGeos, boxGeo(20, 6, 8, wc + 5, 5.6, zc, pick(rng, CONTAINER_COLORS)));
            pushChunked(propGeos, boxGeo(8, 1.2, 1.2, wc + 12, 8.8, zc, '#c8a02c'));
        }
    }

    /* ---------------- 路灯 / 棕榈 / 杂物 ---------------- */

    for (let cy = 0; cy < MAP_H; cy++) {
        for (let cx = 0; cx < MAP_W; cx++) {
            const i = cy * MAP_W + cx;
            if (roadMask[i] !== 1) continue;
            if (cells[i] !== 1) continue;
            if ((cx + cy) % 3 !== 0) continue;
            const w = cellToWorld(cx, cy);
            // 找一侧有非道路陆地格，把灯杆立在靠路缘的步道上（离道路中线 ASPHALT_HALF + 1.4 m）。
            // 旧位置离中线 13.8 m：3.2 m 的灯臂只伸到 10.8 m，565 盏灯照的全是人行道深处，
            // 路面反而没有光池。灯头现在落在 4.4 m 处（沥青范围内），光池照到车道上。
            let placed = false;
            const sides = [[-1, 0], [1, 0], [0, -1], [0, 1]];
            const poleOff = ASPHALT_HALF + 1.4;
            for (let s = 0; s < sides.length && !placed; s++) {
                const nx = cx + sides[s][0];
                const ny = cy + sides[s][1];
                if (!isLand(nx, ny)) continue;
                if (roadMask[ny * MAP_W + nx] === 1) continue;
                const horiz = sides[s][1] === 0;
                const lx = horiz ? w.x + sides[s][0] * poleOff : w.x + 2;
                const lz = horiz ? w.z + 2 : w.z + sides[s][1] * poleOff;
                const gy = hAtWorld(lx, lz) + WALK_LIFT;
                pushChunked(poleGeos, placeCylinder(lampPost, lx, gy + 3.6, lz));
                // 灯臂伸向路面
                const ax = horiz ? -sides[s][0] * 1.6 : 0;
                const az = horiz ? 0 : -sides[s][1] * 1.6;
                pushChunked(poleGeos, boxGeo(horiz ? 3.2 : 0.22, 0.22, horiz ? 0.22 : 3.2, lx + ax, gy + 7.1, lz + az, '#5c626b'));
                const lamp = boxGeo(1.1, 0.34, horiz ? 0.6 : 1.1, lx + ax * 1.9, gy + 6.95, lz + az * 1.9, null);
                lampCount++;
                // 灯臂指向路面；臂沿 X 伸 → 路沿 Z 走，光池在 Z 方向拉长
                lampSpots.push({ x: lx + ax * 1.9, z: lz + az * 1.9, alongX: !horiz });
                setGlow(lamp, '#ffdca0', 1.0);
                pushChunked(lampGeos, lamp);
                // 碰撞体 h 是绝对高度：以前写 7.2，坡地上的灯杆全部失去碰撞
                colliders.push({ x: lx, z: lz, hw: 0.3, hd: 0.3, h: gy + 7.2 });
                poleSpots.push({ x: lx, z: lz, y: gy });
                placed = true;
            }
        }
    }

    /* ---------------- 街面家具（并进 propGeos：新增 0 次 draw call） ----------------
       只落在人行道上：离路缘 0.9~4.2 米，车行道与车道中线一律不碰。
       只有候车亭与配电柜带碰撞盒（都站在离路缘 2.4 米以上的步道内侧）；
       垃圾桶 / 隔离柱 / 消防栓 / 花坛一律不带碰撞盒，免得绊住行人与车流。 */
    const furn = {
        bollards: 0, bins: 0, hydrants: 0, cabinets: 0, vending: 0,
        planters: 0, shelters: 0, banners: 0, cables: 0,
    };

    // 现有碰撞盒铺成 30 米网格，摆家具时避开楼体 / 灯杆 / 树
    const solidGrid = new Map();
    for (const c of colliders) {
        const x0 = clamp(Math.floor((c.x - c.hw + halfW) / CELL), 0, MAP_W - 1);
        const x1 = clamp(Math.floor((c.x + c.hw + halfW) / CELL), 0, MAP_W - 1);
        const z0 = clamp(Math.floor((c.z - c.hd + halfH) / CELL), 0, MAP_H - 1);
        const z1 = clamp(Math.floor((c.z + c.hd + halfH) / CELL), 0, MAP_H - 1);
        for (let z = z0; z <= z1; z++) {
            for (let x = x0; x <= x1; x++) {
                const k = z * MAP_W + x;
                let arr = solidGrid.get(k);
                if (!arr) solidGrid.set(k, arr = []);
                arr.push(c);
            }
        }
    }
    function solidAt(x, z, pad) {
        const cx = Math.floor((x + halfW) / CELL), cy = Math.floor((z + halfH) / CELL);
        for (let dz = -1; dz <= 1; dz++) {
            const row = cy + dz;
            if (row < 0 || row >= MAP_H) continue;
            for (let dx = -1; dx <= 1; dx++) {
                const col = cx + dx;
                if (col < 0 || col >= MAP_W) continue;
                const arr = solidGrid.get(row * MAP_W + col);
                if (!arr) continue;
                for (let k = 0; k < arr.length; k++) {
                    const c = arr[k];
                    if (Math.abs(x - c.x) < c.hw + pad && Math.abs(z - c.z) < c.hd + pad) return true;
                }
            }
        }
        return false;
    }

    const facingDirs = (cx, cy) => {
        const dirs = [];
        if (isRoad(cx - 1, cy)) dirs.push([-1, 0]);
        if (isRoad(cx + 1, cy)) dirs.push([1, 0]);
        if (isRoad(cx, cy - 1)) dirs.push([0, -1]);
        if (isRoad(cx, cy + 1)) dirs.push([0, 1]);
        return dirs;
    };

    /* 公交站台：在商圈里按哈希挑 3 处"只有一面临街"的干净地块 */
    const shelterCells = [];
    {
        const cand = [];
        for (let cy = 1; cy < MAP_H - 1; cy++) {
            for (let cx = 1; cx < MAP_W - 1; cx++) {
                const i = cy * MAP_W + cx;
                if (cells[i] !== 1 || roadMask[i] === 1) continue;
                const d = districtAt(cx, cy);
                if (!d || !(d.dense || d.density >= 0.72)) continue;
                const dirs = facingDirs(cx, cy);
                if (dirs.length !== 1) continue;
                cand.push({ i, cx, cy, dir: dirs[0], k: hash01(i * 61 + 7) });
            }
        }
        cand.sort((a, b) => a.k - b.k);
        for (const c of cand) {
            if (shelterCells.length >= 3) break;
            let far = true;
            for (const s of shelterCells) {
                if (Math.hypot(s.cx - c.cx, s.cy - c.cy) < 5) far = false;
            }
            if (far) shelterCells.push(c);
        }
    }
    const shelterByCell = new Map();
    for (const s of shelterCells) shelterByCell.set(s.i, s);

    /** 电缆：三段折线下垂，贴着墙与灯杆之间拉过去 */
    function cableSpan(ax, ay, az, bx, by, bz, col, sag) {
        const dx = bx - ax, dy = by - ay, dz = bz - az;
        const SEG = 3;
        for (let s = 0; s < SEG; s++) {
            const t0 = s / SEG, t1 = (s + 1) / SEG;
            const x0 = ax + dx * t0, z0 = az + dz * t0;
            const y0 = ay + dy * t0 - sag * 4 * t0 * (1 - t0);
            const x1 = ax + dx * t1, z1 = az + dz * t1;
            const y1 = ay + dy * t1 - sag * 4 * t1 * (1 - t1);
            const sx = x1 - x0, sy = y1 - y0, sz = z1 - z0;
            const len = Math.hypot(sx, sy, sz) * 1.08;
            if (len < 0.05) continue;
            const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, mz = (z0 + z1) / 2;
            pushChunked(propGeos, Math.abs(sx) > Math.abs(sz)
                ? boxGeo(len, 0.045, 0.045, mx, my, mz, col, { z: Math.atan2(sy, sx) })
                : boxGeo(0.045, 0.045, len, mx, my, mz, col, { x: -Math.atan2(sy, sz) }));
        }
    }

    for (let cy = 1; cy < MAP_H - 1; cy++) {
        for (let cx = 1; cx < MAP_W - 1; cx++) {
            const i = cy * MAP_W + cx;
            if (cells[i] !== 1 || roadMask[i] === 1) continue;
            const shelter = shelterByCell.get(i);
            const dirs = shelter ? [shelter.dir] : facingDirs(cx, cy);
            if (!dirs.length) continue;
            const d = districtAt(cx, cy);
            if (!d) continue;
            const w = cellToWorld(cx, cy);
            const dir = dirs[Math.floor(hash01(i * 53 + 11) * dirs.length)];
            const dxn = dir[0], dzn = dir[1];
            const ex = w.x + dxn * (CELL / 2), ez = w.z + dzn * (CELL / 2);
            // 前区坐标：ed = 离路缘往里的米数，al = 沿街面的米数
            const at = (ed, al) => (dxn !== 0
                ? { x: ex - dxn * ed, z: ez + al }
                : { x: ex + al, z: ez - dzn * ed });
            const metal = shadeHex(d.roof, 0.08);
            const dark = shadeHex(d.roof, -0.08);
            const stone = shadeHex(wallPalette(d)[2] || wallPalette(d)[0], -0.10);
            const across = dxn !== 0 ? 0.55 : 1.05;     // x 向尺寸
            const alongD = dxn !== 0 ? 1.05 : 0.55;     // z 向尺寸
            // 夜间自己会亮的灯箱：走 lampGeos（同一套昼夜亮度曲线，0 次新增 draw call）
            const lit = (g, hex, boost) => {
                setGlow(g, hex, boost);
                pushChunked(lampGeos, g);
            };

            if (shelter) {
                // ---- 公交站台：雨棚 + 站牌灯箱 + 长椅 + 线路牌 ----
                const c0 = at(3.3, 0);
                const gy = hAtWorld(c0.x, c0.z) + 0.10;
                const half = 1.6;
                for (const s of [-1, 1]) {
                    const p = at(3.3, s * half);
                    pushChunked(propGeos, detailGeo(0.11, 2.45, 0.11, p.x, gy + 1.22, p.z, dark, SIDE_FACES));
                }
                // 雨棚（朝路面一侧略低）
                pushChunked(propGeos, dxn !== 0
                    ? boxGeo(1.55, 0.10, half * 2 + 0.5, c0.x, gy + 2.55, c0.z, metal, { z: dxn * 0.09 })
                    : boxGeo(half * 2 + 0.5, 0.10, 1.55, c0.x, gy + 2.55, c0.z, metal, { x: -dzn * 0.09 }));
                // 背板（靠建筑一侧）
                const back = at(4.25, 0);
                pushChunked(propGeos, detailGeo(dxn !== 0 ? 0.06 : half * 2, 1.7, dxn !== 0 ? half * 2 : 0.06,
                    back.x, gy + 1.25, back.z, shadeHex(wallPalette(d)[0], 0.06), SIDE_FACES));
                // 长椅：坐板 + 两条腿
                const b0 = at(3.85, -0.2);
                pushChunked(propGeos, detailGeo(dxn !== 0 ? 0.42 : 1.7, 0.08, dxn !== 0 ? 1.7 : 0.42,
                    b0.x, gy + 0.48, b0.z, '#6d747c', [2]));
                for (const s of [-1, 1]) {
                    const p = at(3.85, -0.2 + s * 0.7);
                    pushChunked(propGeos, detailGeo(0.30, 0.44, 0.30, p.x, gy + 0.22, p.z, dark, SIDE_FACES));
                }
                // 线路牌：杆 + 灯箱（灯箱进 lampGeos，夜里自己会亮）
                const sp = at(3.0, half + 0.9);
                pushChunked(propGeos, detailGeo(0.10, 2.7, 0.10, sp.x, gy + 1.35, sp.z, dark, SIDE_FACES));
                const box = dxn !== 0
                    ? boxGeo(0.16, 1.05, 0.72, sp.x, gy + 2.0, sp.z, null)
                    : boxGeo(0.72, 1.05, 0.16, sp.x, gy + 2.0, sp.z, null);
                lit(box, '#ffd890', 1.15);
                colliders.push({
                    x: c0.x, z: c0.z,
                    hw: dxn !== 0 ? 0.95 : half + 0.3, hd: dxn !== 0 ? half + 0.3 : 0.95,
                    h: gy + 2.6,
                });
                furn.shelters++;
                continue;
            }

            const slot = hash01(i * 53 + 13);
            // ---- 隔离柱：商圈临街面每 8 米一根，贴路缘往里 1.05 米 ----
            if ((d.dense || d.density >= 0.72) && hash01(i * 53 + 17) < 0.55) {
                for (let k = -1; k <= 1; k++) {
                    const al = k * 8 + (hash01(i * 53 + 19 + k) - 0.5) * 2.6;
                    const p = at(1.05, al);
                    if (solidAt(p.x, p.z, 0.4)) continue;
                    const gy = hAtWorld(p.x, p.z) + WALK_LIFT;
                    pushChunked(propGeos, detailGeo(0.13, 0.82, 0.13, p.x, gy + 0.41, p.z, dark, SIDE_FACES));
                    pushChunked(propGeos, detailGeo(0.17, 0.07, 0.17, p.x, gy + 0.85, p.z, '#c8c4bc', SIDE_FACES));
                    furn.bollards++;
                }
            }
            // ---- 其余街道家具：一格一件，密度 ~30% ----
            if (slot >= 0.52) continue;
            const al = (hash01(i * 53 + 23) - 0.5) * 17;
            if (slot < 0.14) {
                // 垃圾桶
                const p = at(1.5, al);
                if (solidAt(p.x, p.z, 0.4)) continue;
                const gy = hAtWorld(p.x, p.z) + WALK_LIFT;
                pushChunked(propGeos, detailGeo(0.52, 0.78, 0.44, p.x, gy + 0.39, p.z, metal, SIDE_FACES));
                pushChunked(propGeos, detailGeo(0.58, 0.07, 0.50, p.x, gy + 0.81, p.z, dark, SIDE_FACES));
                pushChunked(propGeos, detailGeo(0.38, 0.02, 0.28, p.x, gy + 0.86, p.z, '#1c1f26', [2]));
                furn.bins++;
            } else if (slot < 0.22) {
                // 消防栓：贴路缘的红色矮柱
                const p = at(1.3, al);
                if (solidAt(p.x, p.z, 0.4)) continue;
                const gy = hAtWorld(p.x, p.z) + WALK_LIFT;
                pushChunked(propGeos, detailGeo(0.30, 0.62, 0.30, p.x, gy + 0.31, p.z, '#a8443c', SIDE_FACES));
                pushChunked(propGeos, detailGeo(0.38, 0.10, 0.38, p.x, gy + 0.67, p.z, '#8e3630', SIDE_FACES));
                pushChunked(propGeos, detailGeo(dxn !== 0 ? 0.20 : 0.14, 0.14, dxn !== 0 ? 0.14 : 0.20,
                    p.x + (dzn !== 0 ? 0.19 : 0), gy + 0.47, p.z + (dxn !== 0 ? 0.19 : 0), '#8e3630', SIDE_FACES));
                furn.hydrants++;
            } else if (slot < 0.30) {
                // 自动售货机：贴着建筑前区的内边，机面朝路，夜里亮
                const p = at(3.95, al * 0.7);
                if (solidAt(p.x, p.z, 0.6)) continue;
                const gy = hAtWorld(p.x, p.z) + WALK_LIFT;
                pushChunked(propGeos, detailGeo(dxn !== 0 ? 0.72 : 0.95, 1.88, dxn !== 0 ? 0.95 : 0.72,
                    p.x, gy + 0.94, p.z, shadeHex(d.accent, -0.22), SIDE_FACES));
                const face = dxn !== 0
                    ? boxGeo(0.03, 1.5, 0.78, p.x + dxn * 0.38, gy + 1.05, p.z, null)
                    : boxGeo(0.78, 1.5, 0.03, p.x, gy + 1.05, p.z + dzn * 0.38, null);
                lit(face, '#cfe8ff', 1.05);
                furn.vending++;
            } else if (slot < 0.40) {
                // 配电柜（带碰撞盒，站在步道内侧）
                const p = at(3.9, al * 0.7);
                if (solidAt(p.x, p.z, 0.9)) continue;
                const gy = hAtWorld(p.x, p.z) + WALK_LIFT;
                pushChunked(propGeos, detailGeo(across, 1.28, alongD, p.x, gy + 0.64, p.z, metal, SIDE_FACES));
                pushChunked(propGeos, detailGeo(across + 0.08, 0.09, alongD + 0.08, p.x, gy + 1.32, p.z, dark, [2]));
                pushChunked(propGeos, detailGeo(across + 0.02, 0.05, alongD - 0.22, p.x, gy + 1.02, p.z, dark, [2]));
                colliders.push({ x: p.x, z: p.z, hw: across / 2, hd: alongD / 2, h: gy + 1.3 });
                furn.cabinets++;
            } else {
                // 花坛 + 矮灌木
                const p = at(3.75, al * 0.7);
                if (solidAt(p.x, p.z, 0.9)) continue;
                const gy = hAtWorld(p.x, p.z) + WALK_LIFT;
                pushChunked(propGeos, detailGeo(across + 0.35, 0.50, alongD + 0.35, p.x, gy + 0.25, p.z, stone, SIDE_FACES));
                pushChunked(propGeos, detailGeo(across + 0.45, 0.09, alongD + 0.45, p.x, gy + 0.52, p.z, shadeHex(wallPalette(d)[0], 0.10), [2]));
                pushChunked(propGeos, detailGeo(across + 0.1, 0.34, alongD + 0.1, p.x, gy + 0.72, p.z, '#2f6a3c', SIDE_FACES));
                pushChunked(propGeos, detailGeo(0.42, 0.30, 0.42, p.x + (dxn !== 0 ? 0.22 : 0), gy + 0.92,
                    p.z + (dxn !== 0 ? 0 : 0.22), '#3a7d46', SIDE_FACES));
                furn.planters++;
            }
        }
    }

    /* ---- 挑出的店招布幡（贴在临街立面上方，不挡路） ---- */
    for (const [i, anchors] of facadeAnchors) {
        if (hash01(i * 83 + 5) > 0.14) continue;
        const d = districtAt(i % MAP_W, Math.floor(i / MAP_W));
        if (!d || !(d.dense || d.oldtown)) continue;
        const a = anchors[0];
        const y = Math.min(a.top - 1.6, 6.4);
        if (y < 4.4) continue;
        const xFace = a.nx !== 0;
        const cx = a.x + a.nx * 1.0, cz = a.z + a.nz * 1.0;
        pushChunked(propGeos, boxGeo(xFace ? 1.85 : 0.05, 1.9, xFace ? 0.05 : 1.85,
            cx, y - 1.0, cz, shadeHex(d.accent, -0.28)));
        // 撑杆：从墙挑出去
        pushChunked(propGeos, xFace
            ? boxGeo(1.2, 0.05, 0.05, a.x + a.nx * 0.6, y + 0.05, a.z, '#4a4f58')
            : boxGeo(0.05, 0.05, 1.2, a.x, y + 0.05, a.z + a.nz * 0.6, '#4a4f58'));
        furn.banners++;
    }

    /* ---- 灯杆到立面的过街电缆（重庆街头的天际线） ---- */
    for (const p of poleSpots) {
        if (hash01(Math.round(p.x * 0.5) * 7 + Math.round(p.z * 0.5) * 13) > 0.34) continue;
        const pcx = Math.floor((p.x + halfW) / CELL), pcy = Math.floor((p.z + halfH) / CELL);
        let best = null, bestD = 1e9;
        for (let dz = -1; dz <= 1; dz++) {
            const row = pcy + dz;
            if (row < 0 || row >= MAP_H) continue;
            for (let dx = -1; dx <= 1; dx++) {
                const col = pcx + dx;
                if (col < 0 || col >= MAP_W) continue;
                const anchors = facadeAnchors.get(row * MAP_W + col);
                if (!anchors) continue;
                for (const a of anchors) {
                    const dist = Math.hypot(a.x - p.x, a.z - p.z);
                    if (dist > 1.6 && dist < bestD) { bestD = dist; best = a; }
                }
            }
        }
        if (!best || bestD > 14) continue;
        const y0 = p.y + 6.8;
        const y1 = clamp(Math.min(best.top - 0.6, p.y + 6.9), p.y + 4.6, p.y + 6.9);
        cableSpan(p.x, y0, p.z, best.x, y1, best.z, '#2e3138', 0.55);
        furn.cables++;
    }

    /* ---- 跨街横幅：只在商圈 / 老街，两侧都有立面才拉 ---- */
    for (let cy = 1; cy < MAP_H - 1; cy++) {
        for (let cx = 1; cx < MAP_W - 1; cx++) {
            const i = cy * MAP_W + cx;
            if (roadMask[i] !== 1) continue;
            if (hash01(i * 71 + 3) > 0.05) continue;
            const d = districtAt(cx, cy);
            if (!d || !(d.dense || d.oldtown)) continue;
            const A = facadeAnchors.get(i - 1);
            const B = facadeAnchors.get(i + 1);
            const C = facadeAnchors.get(i - MAP_W);
            const D = facadeAnchors.get(i + MAP_W);
            let pa = null, pb = null, alongX = false;
            if (A && B && A[0].nx > 0 && B[0].nx < 0) { pa = A[0]; pb = B[0]; alongX = true; }
            else if (C && D && C[0].nz > 0 && D[0].nz < 0) { pa = C[0]; pb = D[0]; }
            if (!pa || !pb) continue;
            const span = Math.hypot(pb.x - pa.x, pb.z - pa.z);
            if (span < 12 || span > 36) continue;
            const y = 5.9;
            const mx = (pa.x + pb.x) / 2, mz = (pa.z + pb.z) / 2;
            const bw2 = Math.min(4.2, span * 0.34);
            pushChunked(propGeos, alongX
                ? boxGeo(bw2, 0.9, 0.05, mx, y - 0.45, mz, shadeHex(d.accent, -0.26))
                : boxGeo(0.05, 0.9, bw2, mx, y - 0.45, mz, shadeHex(d.accent, -0.26)));
            cableSpan(pa.x, y, pa.z, pb.x, y, pb.z, '#2e3138', 0.7);
            furn.banners++;
        }
    }

    /* ---------------- 重庆山城黄桷树 / 山林木 ---------------- */
    for (let cy = 0; cy < MAP_H; cy++) {
        for (let cx = 0; cx < MAP_W; cx++) {
            const i = cy * MAP_W + cx;
            if (cells[i] !== 1 || roadMask[i] === 1 || reserved[i] === 1) continue;
            const d = districtAt(cx, cy);
            const treeChance = d ? d.palms : 0.05;
            if (rng() > treeChance * 0.65) continue;
            const w = cellToWorld(cx, cy);
            const px = w.x + rr(rng, -10, 10);
            const pz = w.z + rr(rng, -10, 10);
            const gy = hAtWorld(px, pz);
            const th = rr(rng, 5.2, 8.8);
            const lean = rr(rng, -0.10, 0.10);
            // 盘根粗树干 + 分叉枝干
            const trunk = cylGeo(0.28, 0.58, th * 0.68, 7, 0, th * 0.34, 0, '#5a4332');
            trunk.rotateZ(lean);
            trunk.translate(px, gy, pz);
            pushChunked(palmGeos, trunk);
            palmCount++;
            const forkY = gy + th * 0.62;
            const forkX = px - th * 0.55 * Math.sin(lean);
            for (const b of [-1, 1]) {
                const br = cylGeo(0.14, 0.24, th * 0.42, 6, 0, th * 0.2, 0, '#523c2c');
                br.rotateZ(b * 0.45);
                br.rotateY(b * 0.6);
                br.translate(forkX + b * 0.55, forkY, pz + b * 0.35);
                pushChunked(palmGeos, br);
            }
            // 三簇重叠山林蓬松树冠（取代热带棕榈扇叶，还原重庆黄桷树冠影）
            const shades = ['#285636', '#336a3f', '#224a30'];
            for (let c2 = 0; c2 < 3; c2++) {
                const ang = (c2 / 3) * Math.PI * 2 + rr(rng, -0.3, 0.3);
                const rad = rr(rng, 1.8, 2.7);
                const cg = new THREE.DodecahedronGeometry(rad, 0);
                cg.scale(1.22, 0.72, 1.22);
                cg.translate(forkX + Math.cos(ang) * 1.15, forkY + th * 0.28 + (c2 === 0 ? 0.5 : 0), pz + Math.sin(ang) * 1.15);
                setColor(cg, shades[(c2 + cx) % shades.length]);
                pushChunked(palmGeos, cg);
            }
            // h 是绝对高度（引擎比较 py < b.h）：写成相对树高 th 时，
            // 只要地形高于 ~9 m，全城行道树都失去碰撞
            colliders.push({ x: px, z: pz, hw: 0.55, hd: 0.55, h: gy + th });
        }
    }

    /* ---------------- 地标 ---------------- */

    const extra = {
        extraMeshes: [], glowOverlays: [],
        glassGeos: glassGeos, wallGeos: wallGeos,
        signGeosV: signGeosV,
        hqSignTex: hqSignTex, clubSignTex: clubSignTex,
        neonLayoutV: neonAtlasV, neonLayoutH: neonAtlasH,
    };
    const landmarkTicks = [];
    for (const lm of LANDMARKS) {
        const w = cellToWorld(lm.cx, lm.cy);
        const gy = hAtWorld(w.x, w.z);
        /* 闸门（gates）必须横跨道路：本地模型是「沿 +x 铺开、闸墩在 ±12 m」，
           如果所在格的路本身是东西向，闸墩就正好落在车道里。
           这里按路走向给它转 90°，让闸墩站到路两侧的人行道上。 */
        let yaw = 0;
        if (lm.kind === 'gates') {
            const road = (cx, cy) => (cx >= 0 && cy >= 0 && cx < MAP_W && cy < MAP_H && map.road[cy * MAP_W + cx] === 1);
            if (road(lm.cx - 1, lm.cy) || road(lm.cx + 1, lm.cy)) yaw = Math.PI / 2;
        }
        const res = buildLandmarkShape(lm.kind, { x: w.x, z: w.z, gy: gy, yaw: yaw }, colliders, extra);
        const lg = new THREE.Group();
        lg.name = 'lm_' + lm.id;
        if (res.builder.struct.length) {
            const gm = mergeGeos(res.builder.struct);
            lg.add(new THREE.Mesh(gm, matLandmark));
        }
        if (res.builder.glow.length) {
            const gm = mergeGeos(res.builder.glow);
            lg.add(new THREE.Mesh(gm, matLandmarkGlow));
        }
        lg.position.set(0, 0, 0);
        group.add(lg);
        landmarks[lm.id] = { x: w.x, z: w.z, y: gy, mesh: lg, name: lm.name, kind: lm.kind };
        if (res.tick) landmarkTicks.push(res.tick);
    }
    // 地标附加网格（警灯 / 航障灯 / 招牌）单独加入根节点
    for (const m of extra.extraMeshes) group.add(m);

    /* ---------------- 路网 ---------------- */

    const nodes = [];
    const nodeIndex = new Map();
    for (let cy = 0; cy < MAP_H; cy++) {
        for (let cx = 0; cx < MAP_W; cx++) {
            const i = cy * MAP_W + cx;
            if (roadMask[i] !== 1) continue;
            let nb = 0;
            if (isRoad(cx + 1, cy)) nb++;
            if (isRoad(cx - 1, cy)) nb++;
            if (isRoad(cx, cy + 1)) nb++;
            if (isRoad(cx, cy - 1)) nb++;
            if (nb < 2) continue;
            const d = districtAt(cx, cy);
            const rx = d ? d.rx : 6;
            const ry = d ? d.ry : 6;
            const onV = cx % rx === 0;
            const onH = cy % ry === 0;
            if (!onV && !onH) continue;
            // 路口节点全保留；直线上的节点隔一个取一个，控制规模
            if (!(onV && onH)) {
                const coord = onV ? cy : cx;
                if (coord % 2 !== 0) continue;
            }
            const w = cellToWorld(cx, cy);
            const id = nodes.length;
            nodes.push({ x: w.x, z: w.z, id: id, cx: cx, cy: cy });
            nodeIndex.set(cy * MAP_W + cx, id);
        }
    }
    const edges = [];
    const edgeSeen = new Set();
    for (let n = 0; n < nodes.length; n++) {
        const a = nodes[n];
        const steps = [[1, 0], [0, 1], [2, 0], [0, 2]];
        for (const st of steps) {
            const nx = a.cx + st[0];
            const ny = a.cy + st[1];
            const j = nodeIndex.get(ny * MAP_W + nx);
            if (j === undefined || j <= n) continue;
            let ok = true;
            const total = st[0] + st[1];
            for (let s = 1; s < total; s++) {
                const px = a.cx + Math.round(st[0] * s / total);
                const py = a.cy + Math.round(st[1] * s / total);
                if (!isRoad(px, py)) { ok = false; break; }
            }
            if (!ok) continue;
            const key = n * 100000 + j;
            if (edgeSeen.has(key)) continue;
            edgeSeen.add(key);
            edges.push([n, j]);
        }
    }
    const roadNetwork = { nodes: nodes, edges: edges };

    /* ---------------- 海面 ---------------- */

    // 江面：不用高金属度（场景没有环境贴图，金属材质会全黑）。
    // 改用低粗糙度 + 轻微自发光 + 法线流动来表现湿润的江面。
    const seaMat = new THREE.MeshStandardMaterial({
        color: 0x16294a, roughness: 0.18, metalness: 0.15,
        normalMap: waterNormal, normalScale: new THREE.Vector2(0.42, 0.42),
        emissive: 0x0a1428, emissiveIntensity: 0,
        envMapIntensity: 0.6,
    });
    ownedMaterials.push(seaMat);
    const sea = new THREE.Mesh(new THREE.PlaneGeometry(7000, 7000, 1, 1), seaMat);
    sea.rotation.x = -Math.PI / 2;
    sea.position.y = -0.55;
    sea.receiveShadow = false;
    group.add(sea);

    // 岸上霓虹在江面的倒影带（加色混合，网格在下方 meshFrom 定义后组装）

    /* ---------------- 天空 / 星星 / 日月 ---------------- */

    // 赛博夜天空：顶点色三段渐变（顶 / 中 / 地平线），按昼夜重写
    const skyGeo = makeSkyDome();
    const skyMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false });
    ownedMaterials.push(skyMat);
    const sky = new THREE.Mesh(skyGeo, skyMat);
    sky.renderOrder = -10;
    group.add(sky);
    // 预计算每个顶点的归一化高度（0=天底, 0.5=地平线, 1=天顶）
    const skyPos = skyGeo.getAttribute('position');
    const skyCol = skyGeo.getAttribute('color');
    const skyT = new Float32Array(skyPos.count);
    const skyAz = new Float32Array(skyPos.count);
    for (let i = 0; i < skyPos.count; i++) {
        skyT[i] = clamp(skyPos.getY(i) / 2600 * 0.5 + 0.5, 0, 1);
        skyAz[i] = Math.atan2(skyPos.getZ(i), skyPos.getX(i));
    }
    const _skyTop = new THREE.Color();
    const _skyMid = new THREE.Color();
    const _skyHor = new THREE.Color();
    const _skyTmp = new THREE.Color();
    const _skyFog = new THREE.Color();
    const _skyWarm = new THREE.Color(0xffd9a8);
    /** 天空三段渐变 + 地平线雾带 + 太阳方位暖带（只改顶点色，不新增材质）。 */
    function paintSky(top, mid, hor, fogHex, dayWarm) {
        _skyTop.setHex(top);
        _skyMid.setHex(mid);
        _skyHor.setHex(hor);
        _skyFog.setHex(fogHex || hor);
        const sunAz = Math.atan2(_dir.z, _dir.x);
        for (let i = 0; i < skyT.length; i++) {
            const t = skyT[i];
            if (t >= 0.5) {
                // 地平线 → 天顶：hor → mid → top
                const k = (t - 0.5) / 0.5;
                if (k < 0.34) _skyTmp.copy(_skyHor).lerp(_skyMid, k / 0.34);
                else _skyTmp.copy(_skyMid).lerp(_skyTop, (k - 0.34) / 0.66);
                // 最低 12%：向雾色靠拢，消掉地平线上那条硬白带
                const band = clamp(1 - (t - 0.5) / 0.12, 0, 1);
                if (band > 0) _skyTmp.lerp(_skyFog, band * 0.38);
                // 白天太阳方位附近的极淡暖色（夜里 dayWarm = 0）
                if (dayWarm > 0) {
                    const align = Math.cos(skyAz[i] - sunAz);
                    const warm = clamp((align - 0.55) / 0.45, 0, 1);
                    const hf = clamp(1 - (t - 0.5) / 0.16, 0, 1);
                    if (warm > 0) _skyTmp.lerp(_skyWarm, 0.09 * dayWarm * warm * warm * hf);
                }
            } else {
                // 天底 → 地平线：暗 → hor
                const k = t / 0.5;
                _skyTmp.setRGB(_skyHor.r * k, _skyHor.g * k, _skyHor.b * k);
            }
            skyCol.setXYZ(i, _skyTmp.r, _skyTmp.g, _skyTmp.b);
        }
        skyCol.needsUpdate = true;
    }

    // 星空
    const starPos = [];
    const starRng = makeRng(31337);
    for (let i = 0; i < 700; i++) {
        const th = starRng() * Math.PI * 2;
        const ph = Math.acos(rr(starRng, 0.05, 1));
        const r = 2300;
        starPos.push(Math.sin(ph) * Math.cos(th) * r, Math.cos(ph) * r * 0.95 + 120, Math.sin(ph) * Math.sin(th) * r);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.Float32BufferAttribute(starPos, 3));
    const starMat = new THREE.PointsMaterial({
        size: 3.2, map: glowTex, transparent: true, depthWrite: false, fog: false,
        blending: THREE.AdditiveBlending, opacity: 0, sizeAttenuation: false, toneMapped: false,
    });
    ownedMaterials.push(starMat);
    const stars = new THREE.Points(starGeo, starMat);
    group.add(stars);

    // 日 / 月
    const sunSpriteMat = new THREE.SpriteMaterial({
        map: glowTex, color: 0xfff0d0, transparent: true, depthWrite: false, fog: false,
        blending: THREE.AdditiveBlending, toneMapped: false,
    });
    ownedMaterials.push(sunSpriteMat);
    const sunSprite = new THREE.Sprite(sunSpriteMat);
    sunSprite.scale.set(360, 360, 1);
    group.add(sunSprite);

    /* 月亮：独立的夜空 sprite —— 旧版本靠 sunSprite 在夜里兼任月亮（一团 0.35 不透明度的
       暖光），实拍 23:00 看不出月面。月亮方向在世界里固定（不随相机转，与太阳方位错开），
       每帧位置 = focus + moonDir·1900；只多 2 个 draw call（月面 + 亮核），
       不投影、不加真实光源。 */
    const _moonDir = new THREE.Vector3(0.42, 0.72, 0.55).normalize();
    const _moonWarm = new THREE.Color(0xffe2c0);   // 黄昏（星星少）偏暖
    const _moonCool = new THREE.Color(0xcfe0ff);   // 深夜冷白
    const moonSpriteMat = new THREE.SpriteMaterial({
        map: glowTex, color: 0xcfe0ff, transparent: true, depthWrite: false, fog: false,
        blending: THREE.AdditiveBlending, toneMapped: false, opacity: 0,
    });
    ownedMaterials.push(moonSpriteMat);
    const moonSprite = new THREE.Sprite(moonSpriteMat);
    moonSprite.scale.set(330, 330, 1);
    moonSprite.visible = false;
    group.add(moonSprite);
    // 亮核：additive 光晕外面套一个小亮盘，月面才不是一团糊光
    const moonCoreMat = new THREE.SpriteMaterial({
        map: glowTex, color: 0xf6f9ff, transparent: true, depthWrite: false, fog: false,
        blending: THREE.AdditiveBlending, toneMapped: false, opacity: 0,
    });
    ownedMaterials.push(moonCoreMat);
    const moonCore = new THREE.Sprite(moonCoreMat);
    moonCore.scale.set(70, 70, 1);
    moonCore.visible = false;
    group.add(moonCore);

    /* ---------------- 光照 ---------------- */

    const sun = new THREE.DirectionalLight(0xffffff, 2.0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -60;
    sun.shadow.camera.right = 60;
    sun.shadow.camera.top = 60;
    sun.shadow.camera.bottom = -60;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 420;
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.35;
    // 开放世界里每帧重渲染 2048² 阴影贴图是整条管线最贵的一项。
    // 只在玩家真的移动了、或太阳方向真的转了的时候才重算（见 applyDaylight）。
    sun.shadow.autoUpdate = false;
    group.add(sun);
    group.add(sun.target);

    const hemi = new THREE.HemisphereLight(0x9fc4e8, 0x4a463f, 1.0);
    group.add(hemi);

    if (!scene.fog || !scene.fog.isFogExp2) scene.fog = new THREE.FogExp2(0x1b2436, 0.0023);
    const fog = scene.fog;

    /* ---------------- 组装静态网格 ---------------- */

    function addMesh(geometry, material, name, castShadow, receiveShadow) {
        if (!geometry) return null;
        const m = new THREE.Mesh(geometry, material);
        m.name = name;
        m.castShadow = castShadow;
        m.receiveShadow = receiveShadow;
        group.add(m);
        return m;
    }

    const shadowCasterMeshes = [];

    function addChunkMeshes(chunks, geometryFrom, material, name, castShadow, receiveShadow) {
        const meshes = [];
        for (const [key, source] of chunks) {
            const geometry = geometryFrom(source);
            if (!geometry) continue;
            // 无法定位的几何仍走原来的单网格路径。
            const suffix = key === null ? '' : `#${key % CHUNK_COLS},${Math.floor(key / CHUNK_COLS)}`;
            const m = addMesh(geometry, material, name + suffix, castShadow, receiveShadow);
            if (m && key !== null) {
                m.userData.chunkKey = key;
                if (castShadow) shadowCasterMeshes.push(m);
            }
            meshes.push(m);
        }
        return meshes;
    }

    /**
     * 把多组同类缓冲并成「每块一条网格」：材质、可见性、阴影标记必须完全一致。
     * chunk 粒度不变（视锥剔除精度不变），只是把同材质的类别合并，减少绘制调用：
     *   · Plinths + LampPosts + Seawalls（matProp，常驻、投影）3 类 → 1 类
     *   · RoofDetails + Props（matProp，细节层、投影）2 类 → 1 类
     *   · Ground + Cliffs（matGround，常驻、只接收阴影）2 类 → 1 类
     */
    function addMergedChunkMeshes(chunkMaps, material, name, castShadow, receiveShadow) {
        const byKey = new Map();
        for (const chunks of chunkMaps) {
            for (const [key, source] of chunks) {
                // pushChunked() 存的是几何体数组；chunkBuffer() 存的是可直接出几何的 GeoBuf。
                let list = byKey.get(key);
                if (!list) byKey.set(key, list = []);
                if (Array.isArray(source)) list.push(...source);
                else if (source.i) list.push(source.geometry());
            }
        }
        const meshes = [];
        for (const [key, geos] of byKey) {
            if (!geos.length) continue;
            const geometry = mergeGeos(geos);
            if (!geometry) continue;
            const suffix = key === null ? '' : `#${key % CHUNK_COLS},${Math.floor(key / CHUNK_COLS)}`;
            const m = addMesh(geometry, material, name + suffix, castShadow, receiveShadow);
            if (m && key !== null) {
                m.userData.chunkKey = key;
                if (castShadow) shadowCasterMeshes.push(m);
            }
            meshes.push(m);
        }
        return meshes;
    }

    const bufferGeometry = (buf) => buf.i ? buf.geometry() : null;
    addMergedChunkMeshes([groundBuf, cliffBuf], matGround, 'Terrain', false, true);
    addChunkMeshes(roadBuf, bufferGeometry, matRoad, 'Roads', false, true);
    addChunkMeshes(sidewalkBuf, bufferGeometry, matSidewalk, 'Sidewalks', false, true);
    addChunkMeshes(curbChunks, bufferGeometry, matCurb, 'Curbs', false, true);
    addChunkMeshes(markBuf, bufferGeometry, matMark, 'LaneMarks', false, true);
    const aoMerge = (src) => bakeFacadeAO(mergeGeos(src));
    addChunkMeshes(wallGeos, aoMerge, matWall, 'Buildings', true, true);
    addChunkMeshes(wallGeos2, aoMerge, matWall2, 'BuildingsB', true, true);
    addChunkMeshes(shopGeos, mergeGeos, matShop, 'Shopfronts', false, true);
    addChunkMeshes(glassGeos, aoMerge, matGlass, 'GlassBuildings', true, true);
    addChunkMeshes(roofGeos, mergeGeos, matRoof, 'Roofs', true, true);
    /* 结构基座 / 吊脚楼支柱 / 桥墩 / 灯杆 / 岸壁：三档常驻，不进 detailMeshes ——
       低画质隐藏装饰时建筑不能悬空、桥面不能失去支撑。顶点色携带分区石材色。 */
    addMergedChunkMeshes([plinthGeos, poleGeos, seawallGeos], matProp, 'Structures', true, true);
    detailMeshes.push(...addMergedChunkMeshes([roofDetailGeos, propGeos], matProp, 'Props', true, true));
    detailMeshes.push(...addChunkMeshes(palmGeos, mergeGeos, matPalm, 'Palms', true, true));
    lampHeadMeshes.push(...addChunkMeshes(lampGeos, mergeGeos, matLamp, 'Lamps', false, false));

    // 岸上霓虹在江面的倒影带（加色混合）
    const reflectMat = new THREE.MeshBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0.22,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
    });
    ownedMaterials.push(reflectMat);
    const reflectMesh = addMesh(mergeGeos(reflectGeos), reflectMat, 'WaterReflections', false, false);
    if (reflectMesh) reflectMesh.renderOrder = 2;

    for (const set of [
        { geos: signGeosV, mat: matNeonV, glow: matNeonVGlow, tag: 'NeonSignsV' },
        { geos: signGeosH, mat: matNeonH, glow: matNeonHGlow, tag: 'NeonSignsH' },
    ]) {
        for (const m of addChunkMeshes(set.geos, mergeGeos, set.mat, set.tag, false, false)) {
            const suffix = m.name.slice(set.tag.length);
            const gm = addMesh(m.geometry, set.glow, set.tag + 'Glow' + suffix, false, false);
            gm.renderOrder = 3;
            // 光晕网格是招牌网格的孪生体，补齐 chunkKey —— 否则 applyDetailVisibility
            // 的「无 key → 常显」兜底会把霓虹光晕一直画到天边，NEON_DETAIL_RANGE 形同虚设
            gm.userData.chunkKey = m.userData.chunkKey;
            detailMeshes.push(gm);
        }
    }

    /* ---------------- 玩家位置 ---------------- */

    const playerObj = opts.player || null;
    const playerPos = opts.playerPos || null;
    const focus = { x: 0, y: 0, z: 0 };
    if (playerObj && playerObj.position) { focus.x = playerObj.position.x; focus.y = playerObj.position.y; focus.z = playerObj.position.z; }
    else if (playerPos) { focus.x = playerPos.x; focus.y = playerPos.y ?? 0; focus.z = playerPos.z; }
    else {
        const w = cellToWorld(START_CELL.cx, START_CELL.cy);
        focus.x = w.x;
        focus.z = w.z;
    }

    /* ---------------- 湿路水洼（实例化，1 次 draw call） ---------------- */
    const PUDDLE_MAX = 24;
    const puddleMat = new THREE.MeshStandardMaterial({
        color: 0x9fb0c8, roughness: 0.05, metalness: 0.82, envMapIntensity: 1.7,
        transparent: true, opacity: 0, alphaMap: glowTex, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
    });
    ownedMaterials.push(puddleMat);
    const puddleGeo = new THREE.PlaneGeometry(1, 1);
    puddleGeo.rotateX(-Math.PI / 2);
    puddleMesh = new THREE.InstancedMesh(puddleGeo, puddleMat, PUDDLE_MAX);
    puddleMesh.name = 'Puddles';
    puddleMesh.frustumCulled = false;
    puddleMesh.visible = false;
    puddleMesh.count = 0;
    puddleMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.add(puddleMesh);

    const puddleRng = makeRng(90210);
    const _pm = new THREE.Matrix4();
    const _pq = new THREE.Quaternion();
    const _pv = new THREE.Vector3();
    const _ps = new THREE.Vector3();
    const _pAxis = new THREE.Vector3(0, 1, 0);

    /** 在玩家 30 m 内的路面上铺 24 块水洼（只做一次 / 移动超过 12 m 才重铺） */
    function placePuddles(px, pz) {
        let n = 0;
        for (let i = 0; i < PUDDLE_MAX; i++) {
            let x = px, z = pz, ok = false;
            for (let attempt = 0; attempt < 8; attempt++) {
                const a = puddleRng() * Math.PI * 2;
                const r = 4 + puddleRng() * 26;
                x = px + Math.cos(a) * r;
                z = pz + Math.sin(a) * r;
                const cx = Math.floor((x + halfW) / CELL);
                const cz = Math.floor((z + halfH) / CELL);
                if (cx < 0 || cz < 0 || cx >= MAP_W || cz >= MAP_H) continue;
                const idx = cz * MAP_W + cx;
                if (!map.road || map.road[idx] !== 1) continue;
                if (map.cells && map.cells[idx] === 0) continue;   // 水面不铺
                ok = true;
                break;
            }
            _pv.set(x, hAtWorld(x, z) + ASPHALT_LIFT + 0.025, z);
            _pq.setFromAxisAngle(_pAxis, puddleRng() * Math.PI);
            const sc = ok ? 2.2 + puddleRng() * 4.6 : 0;
            _ps.set(sc, 1, sc * 0.72);
            _pm.compose(_pv, _pq, _ps);
            puddleMesh.setMatrixAt(i, _pm);
            if (ok) n++;
        }
        puddleMesh.count = PUDDLE_MAX;
        puddleMesh.instanceMatrix.needsUpdate = true;
        wetState.puddles = n;
        return n;
    }

    /** 玩家走远就把水洼重铺到他附近（雨天静止站桩时不重铺） */
    function followPuddles() {
        const dx = focus.x - puddlePX, dz = focus.z - puddlePZ;
        if (puddlePlacedAt < 0 || dx * dx + dz * dz > 12 * 12) {
            placePuddles(focus.x, focus.z);
            puddlePlacedAt = 1;
            puddlePX = focus.x;
            puddlePZ = focus.z;
        }
    }

    /**
     * 设置路面湿度 0..1：干燥 ↔ 湿滑的插值。
     * 雨水由 G.weather 的现有状态机驱动（update 里每帧平滑），没有第二个天气时钟。
     * 低档也要湿（roughness/env），但低档不画水洼。
     */
    function setWetness(k) {
        const w = clamp(Number.isFinite(k) ? k : 0, 0, 1);
        wetState.k = w;
        matRoad.roughness = lerp(WET_BASE.roadRough, 0.28, w);
        matRoad.envMapIntensity = lerp(WET_BASE.roadEnv, 2.05, w);
        // 湿沥青反照率低 ~10%（干 1.0 → 湿 0.90）
        matRoad.color.setRGB(1 - 0.10 * w, 1 - 0.10 * w, 1 - 0.085 * w);
        matSidewalk.roughness = lerp(WET_BASE.sideRough, 0.52, w);
        matSidewalk.envMapIntensity = lerp(WET_BASE.sideEnv, 1.55, w);
        matMark.roughness = lerp(WET_BASE.markRough, 0.42, w);
        puddleMat.opacity = w * 0.5;
        puddleMesh.visible = puddleOn && w > 0.03;
        if (!puddleMesh.visible) {
            puddlePlacedAt = -1;
            wetState.puddles = 0;
        } else {
            followPuddles();
        }
        wetState.roughness = matRoad.roughness;
        wetState.env = matRoad.envMapIntensity;
        return wetState;
    }

    /* ---------------- 昼夜状态 ---------------- */

    let clock = 0;
    let curTime = 21.5;
    let blackoutTarget = 0;
    let blackoutMix = 0;
    const state = { neon: 1, stars: 1, lampK: 0 };
    const _sunDir = new THREE.Vector3();

    function sunDirection(t, dir) {
        if (t >= 5.5 && t <= 18.5) {
            const f = (t - 5.5) / 13;
            const el = Math.sin(Math.PI * f) * 1.15;
            const az = Math.PI * f;
            dir.set(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el));
        } else {
            const nt = t < 5.5 ? t + 24 : t;
            const f = (nt - 18.5) / 11;
            const el = Math.sin(Math.PI * f) * 1.05;
            const az = Math.PI * f + Math.PI;
            dir.set(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el));
        }
        return dir.normalize();
    }

    const _dir = _sunDir;
    const _sunColor = new THREE.Color();
    const _fogColor = new THREE.Color();

    let dayShadowOk = true;

    // 阴影贴图按需重算：玩家位移 > 8 m、或太阳方向偏转 > 0.02 rad 才置 needsUpdate。
    // 世界不动时（站桩看夜景/等雨停）阴影贴图完全不重渲染。
    const SHADOW_MOVE_SQ = 8 * 8;
    const SHADOW_ANGLE_COS = Math.cos(0.02);
    // 阴影投射范围：超过这个距离的静态块不再进阴影 pass（接收阴影保持不变）
    const SHADOW_CASTER_RANGE = 160;
    const SHADOW_CASTER_RANGE_SQ = SHADOW_CASTER_RANGE * SHADOW_CASTER_RANGE;
    const _lastShadowFocus = new THREE.Vector3(Infinity, Infinity, Infinity);
    const _lastShadowDir = new THREE.Vector3(0, 1, 0);
    let shadowDirty = true;

    // 昼夜状态只在时刻/停电/画质真的变化时重算（见 update）。
    let _lastDaylightTime = NaN;
    let _lastDaylightMix = NaN;
    let daylightDirty = true;

    /**
     * 按块中心到玩家的最近距离裁决 castShadow。
     * 块是 900 m 见方，所以用块 AABB 的最近点：包含玩家所在位置的块永远保留。
     */
    function updateShadowCasterDistance() {
        const fx = focus.x, fz = focus.z;
        for (let i = 0; i < shadowCasterMeshes.length; i++) {
            const m = shadowCasterMeshes[i];
            const key = m.userData.chunkKey;
            const cx = key % CHUNK_COLS;
            const cz = (key / CHUNK_COLS) | 0;
            const x0 = -MAP_W * CELL / 2 + cx * CHUNK_SIZE;
            const z0 = -MAP_H * CELL / 2 + cz * CHUNK_SIZE;
            const dx = Math.max(x0 - fx, 0, fx - (x0 + CHUNK_SIZE));
            const dz = Math.max(z0 - fz, 0, fz - (z0 + CHUNK_SIZE));
            m.castShadow = dx * dx + dz * dz <= SHADOW_CASTER_RANGE_SQ;
        }
    }

    /** 便宜的一半：太阳/阴影相机跟随玩家 + 8 m 位移触发的阴影重算。 */
    function updateSunFollow(t) {
        sunDirection(t, _dir);
        const fy = focus.y || 0;
        sun.position.set(focus.x + _dir.x * 150, fy + Math.max(45, _dir.y * 170), focus.z + _dir.z * 150);
        sun.target.position.set(focus.x, fy, focus.z);
        sun.target.updateMatrixWorld();
        sunSprite.position.set(focus.x + _dir.x * 1900, Math.max(60, _dir.y * 1900), focus.z + _dir.z * 1900);
        // 月亮走 world 固定方向：focus + moonDir·1900，玩家走多远它都在同一片天上
        moonSprite.position.set(
            focus.x + _moonDir.x * 1900,
            focus.y + _moonDir.y * 1900,
            focus.z + _moonDir.z * 1900);
        moonCore.position.copy(moonSprite.position);

        // autoUpdate 已关：仅在玩家真的移动 / 太阳方向真的转了时重算
        const fdx = focus.x - _lastShadowFocus.x;
        const fdy = focus.y - _lastShadowFocus.y;
        const fdz = focus.z - _lastShadowFocus.z;
        const moved = fdx * fdx + fdy * fdy + fdz * fdz > SHADOW_MOVE_SQ;
        const turned = _lastShadowDir.dot(_dir) < SHADOW_ANGLE_COS;
        if (moved || turned) {
            _lastShadowFocus.set(focus.x, focus.y, focus.z);
            _lastShadowDir.copy(_dir);
            shadowDirty = true;
        }
        markShadowUpdate();
    }

    function markShadowUpdate() {
        if (!sun.castShadow || !shadowDirty) return;
        updateShadowCasterDistance();
        sun.shadow.needsUpdate = true;
        shadowDirty = false;
    }

    /** 一次性应用全部昼夜材质 + 阴影状态（时刻/停电/画质变化时调用）。 */
    function applyDaylightNow() {
        updateSunFollow(curTime);
        applyDaylight(curTime);
        _lastDaylightTime = curTime;
        _lastDaylightMix = blackoutMix;
        daylightDirty = false;
        markShadowUpdate();
    }

    function applyDaylight(t) {
        const k = sampleDay(t);
        const gridPow = 1 - blackoutMix * 0.92;
        state.neon = k.neon;
        state.stars = k.stars;

        _sunColor.setHex(k.sunCol);
        sun.color.copy(_sunColor);
        sun.intensity = k.sun * (1 - blackoutMix * 0.35);
        // 夜里没有方向光，不要再渲染阴影贴图
        const wantShadow = dayShadowOk && k.sun > 1.2;
        if (sun.castShadow !== wantShadow) {
            sun.castShadow = wantShadow;
            // 从「不投影」切回「投影」时必须重算一次，否则贴图是上一个太阳角度
            if (wantShadow) shadowDirty = true;
        }

        hemi.color.setHex(k.hemiSky);
        hemi.groundColor.setHex(k.hemiGnd);
        /* 白天半球光 +18%：太阳方向光只负责阴影与受光面，背光立面几乎只吃
           半球光；这一档抬升只加在 hemi 上，sun 不动，所以阴影对比度不变。
           黄昏 / 夜里 k.sun <= 1.2，倍率回 1.0，夜景不会发灰。 */
        const hemiDay = k.sun > 1.2 ? 1.18 : 1.0;
        hemi.intensity = k.amb * hemiDay * (1 - blackoutMix * 0.65);

        skyMat.color.setHex(0xffffff);
        paintSky(k.skyTop, k.skyMid, k.skyHor, k.fog, clamp((k.sun - 1.2) / 1.15, 0, 1));
        _fogColor.setHex(k.fog);
        fog.color.copy(_fogColor);
        fog.density = k.fogD;

        // 窗户、商铺与路灯：大停电时同步压暗，仅留零星应急霓虹与车灯
        // B7：任何 emissiveIntensity 不得超过当前 k.neon；
        // A3：白天（k.sun > 1.2）窗灯必须完全熄灭 —— 之前白天楼面泛白就是这里没关。
        const winK = k.sun > 1.2 ? 0 : k.neon;
        matWall.emissive.setHex(0xffffff);
        matWall2.emissive.setHex(0xffffff);
        matShop.emissive.setHex(0xffffff);
        matGlass.emissive.setHex(0xffffff);
        matWall.emissiveIntensity = Math.min(winK, winK * 1.15 * gridPow);
        matWall2.emissiveIntensity = Math.min(winK, winK * 1.05 * gridPow);
        matShop.emissiveIntensity = Math.min(winK, (0.25 + winK * 1.15) * gridPow);
        matGlass.emissiveIntensity = Math.min(winK, winK * 0.95 * gridPow);

        // 路面 / 地面 / 人行道：自发光恒为 0（B7）。
        // 原先的 0.08~0.16 常量项既让白天沥青泛灰光，又是夜里唯一的"路面亮度来源"——
        // 现在改成完全靠 NIGHT 的半球光 + 0.20 月光，光是真的光，不是自发光。
        matGround.emissiveIntensity = 0;
        matRoad.emissiveIntensity = 0;
        matSidewalk.emissiveIntensity = 0;
        // 江面自发光也只跟霓虹系数走，白天硬置 0（否则江面在正午泛紫）
        seaMat.emissiveIntensity = k.sun > 1.2
            ? 0
            : Math.min(k.neon, k.neon * 0.55 * (1 - blackoutMix * 0.7));
        /* 水面环境反射：main.js 的 PMREM 是一张固定的紫色夜景 equirect，
           不随昼夜变化。seaMat（roughness .18 / metalness .15）白天会把它反射成紫斑。
           白天把全局 environmentIntensity 压到 0.18、江面 envMapIntensity 压到 0.10，
           紫斑就消掉；入夜恢复全局 0.75 / 江面 0.60。
           （只动这两个运行时系数，车漆/玻璃各自的 envMapIntensity 字段与 main.js 的
           PMREM 生成都不碰。） */
        const dayLit = k.sun > 1.2;
        scene.environmentIntensity = dayLit ? 0.18 : 0.75;
        seaMat.envMapIntensity = dayLit ? 0.10 : 0.60;

        const flicker = 1 + 0.05 * Math.sin(clock * 9.3) + 0.03 * Math.sin(clock * 23.7);
        const signMul = 1 - blackoutMix * 0.72;
        matNeonVGlow.opacity = clamp(k.neon * 0.85 * flicker * signMul, 0, 1);
        matNeonHGlow.opacity = clamp(k.neon * 0.85 * flicker * signMul, 0, 1);
        for (const g of extra.glowOverlays) g.material.opacity = clamp(k.neon * 0.9 * flicker * signMul, 0, 1);

        /* 招牌面、地标霓虹、江面倒影的昼夜 / 停电 gating。
           它们都是 MeshBasicMaterial（不受光），此前一直按 1.0 全亮渲染：
           正午的 NEON 面板照样刺眼、停电时整条街的招牌和江面倒影还是亮的。
           k.neon 已经包含「天黑程度」，乘上去即可；白天留 0.30~0.45 让漆面仍可读。 */
        const neonFaceK = clamp(0.32 + k.neon * 1.25 * flicker, 0, 1) * signMul;
        matNeonV.color.setScalar(neonFaceK);
        matNeonH.color.setScalar(neonFaceK);
        const glowK = clamp(0.22 + k.neon * 1.45 * flicker, 0, 1) * signMul;
        matLandmarkGlow.color.setScalar(glowK);
        // 江面霓虹倒影：白天（k.sun > 1.2）直接关掉，黄昏以后按 k.neon 恢复；
        // 停电时同样不亮。否则正午江心会挂着两道紫红色光带。
        if (k.sun > 1.2) {
            reflectMat.opacity = 0;
            if (reflectMesh) reflectMesh.visible = false;
        } else {
            reflectMat.opacity = clamp(k.neon * 0.4 * flicker * signMul, 0, 0.22);
            if (reflectMesh) reflectMesh.visible = reflectMat.opacity > 0.004;
        }

        // 灯头亮度：顶点色自带色相，材质颜色只做整体亮度（钠灯 / LED 配比见 lightpools）
        const lampK = clamp(k.neon * 1.2 * gridPow, 0, 1);
        matLamp.color.setScalar(lampK);
        /* 灯头网格的可见性复用同一个 lampK（不另起时钟）：
           白天（k.sun > 1.2）与窗灯同一条规则 → 整组熄掉，避免白天出现漂浮的暗盒子；
           其余时段按 lampK > 0.05 判断「灯亮着」。低画质不参与这个判断。 */
        const lampOnK = k.sun > 1.2 ? 0 : lampK;
        state.lampK = lampOnK;
        for (const m of lampHeadMeshes) m.visible = lampOnK > 0.05;

        // 星空 / 日月（位置由 updateSunFollow 逐帧跟随，这里只改外观）
        starMat.opacity = k.stars * 0.9;
        // 低画质没有星空层：这条判定必须和 setQuality 的 q>=1 一致，
        // 否则每次时刻推进都会把星空重新打开（低档变成高档）。
        stars.visible = detailOn && k.stars > 0.02;
        const warm = clamp(1 - Math.abs(t - 12) / 8, 0, 1);
        // 白天是暖白的太阳，夜里是 NIGHT 调色板的冷月光
        if (k.sun > 1.2) sunSpriteMat.color.setRGB(1, 0.85 + 0.12 * (1 - warm), 0.55 + 0.4 * (1 - warm));
        else sunSpriteMat.color.setHex(k.sunCol);
        const sunK = clamp(0.35 + 0.65 * (1 - k.stars), 0, 1);
        /* 深夜不再用 sunSprite 兼任月亮（旧行为 stars=1 时还留 0.35 的暖光团），
           交给独立的 moonSprite；白天 / 黄昏保持原来的太阳亮度曲线。 */
        sunSpriteMat.opacity = k.sun > 1.2 ? sunK : sunK * clamp(1 - k.stars * 1.25, 0, 1);
        sunSprite.visible = sunSpriteMat.opacity > 0.01;
        sunSprite.scale.setScalar(280 + 120 * (1 - k.stars));

        /* 月亮：k.stars 0 → 1 淡入（白天为 0，sprite 直接隐藏），
           黄昏暖白 #ffe2c0 → 深夜冷白 #cfe0ff，外晕 300 → 360、亮核 70（23:00 看着要够大）。 */
        const moonK = clamp(k.stars, 0, 1);
        moonSpriteMat.opacity = clamp(k.stars * 0.95, 0, 0.95);
        moonCoreMat.opacity = clamp(k.stars, 0, 1);
        moonSpriteMat.color.copy(_moonWarm).lerp(_moonCool, moonK);
        moonSprite.scale.setScalar(300 + 60 * moonK);
        const moonOn = moonSpriteMat.opacity > 0.01;
        moonSprite.visible = moonOn;
        moonCore.visible = moonOn;
    }

    /* 细节层（次要装饰 / 星空 / 霓虹光晕）在低画质关闭。applyDaylight 也要读它，
       否则每次时刻推进都会把星空重新打开（低画质变回高画质）。 */
    let detailOn = true;

    /* 细节层按块距离剔除：detailMeshes 是 900 m 一块整块合并出来的
       （Props 屋顶杂物/道具、Palms 棕榈、NeonSigns*Glow 霓虹光晕），
       离得再远也会整块提交。这里按块心到玩家的平面距离决定可见性：
       普通细节 320 m，霓虹光晕 460 m（远处仍要那层氛围）。
       低画质仍然整组隐藏；中/高按距离。0.35 s 跑一次，一次只是几十次平方距离比较。 */
    const DETAIL_RANGE = 320;          // 普通细节：屋顶杂物 / 棕榈
    const NEON_DETAIL_RANGE = 460;     // 霓虹光晕：远一点仍需要氛围
    let detailCullT = 0;
    function applyDetailVisibility() {
        if (!detailOn) {
            for (const m of detailMeshes) m.visible = false;
            return;
        }
        for (const m of detailMeshes) {
            const key = m.userData.chunkKey;
            if (key === undefined) { m.visible = true; continue; }
            const cx = key % CHUNK_COLS;
            const cz = (key / CHUNK_COLS) | 0;
            const x0 = -MAP_W * CELL / 2 + cx * CHUNK_SIZE;
            const z0 = -MAP_H * CELL / 2 + cz * CHUNK_SIZE;
            /* 到「块矩形最近点」的距离，不是到块心：块是 900 m 见方，
               块心最远能离玩家 636 m —— 用块心判距会把玩家脚下那块也剔掉（实测全城 0 可见）。
               这里 clamp 到块边，和 updateShadowCasterDistance 的判法一致。 */
            const dx = Math.max(x0 - focus.x, 0, focus.x - (x0 + CHUNK_SIZE));
            const dz = Math.max(z0 - focus.z, 0, focus.z - (z0 + CHUNK_SIZE));
            const range = /Neon/i.test(m.name) ? NEON_DETAIL_RANGE : DETAIL_RANGE;
            m.visible = dx * dx + dz * dz <= range * range;
        }
    }

    applyDaylightNow();

    /* ---------------- 质量设置 ---------------- */

    let qualityLevel = opts.quality || 'high';

    function setQuality(level) {
        qualityLevel = level;
        const q = level === 'low' ? 0 : (level === 'medium' ? 1 : 2);
        const preset = QUALITY_PRESETS[level] || QUALITY_PRESETS.high;
        const fx = fxPreset(level);
        dayShadowOk = q >= 1;
        detailOn = q >= 1;
        // castShadow 由 applyDaylight 按太阳强度统一裁决，这里只声明「重算一次」
        shadowDirty = true;
        if (sun.shadow.map) {
            // 档位切换后旧贴图尺寸可能不再适用，丢掉重建
            sun.shadow.map.dispose();
            sun.shadow.map = null;
        }
        if (q >= 1) {
            // 高：3072² + ±55 m（贴着玩家的更小阴影盒 = 同分辨率下更细）；
            // 中：1024² + ±60 m；低：没有阴影。
            const size = preset.shadow | 0;
            if (size > 0 && sun.shadow.mapSize.x !== size) sun.shadow.mapSize.set(size, size);
            const half = fx.shadowHalf || 60;
            const sc = sun.shadow.camera;
            if (sc.right !== half) {
                sc.left = -half; sc.right = half;
                sc.top = half; sc.bottom = -half;
                sc.updateProjectionMatrix();
            }
        }
        // 水洼只在有湿度的中/高档可见；湿路面参数本身三档都生效
        puddleOn = !!fx.puddles;
        setWetness(wetState.k);
        applyDaylightNow();
        applyDetailVisibility();
        stars.visible = q >= 1 && state.stars > 0.02;
        for (const g of extra.glowOverlays) g.visible = q >= 1;
    }

    setQuality(qualityLevel);

    /* ---------------- 公共 API ---------------- */

    function randomRoadPoint() {
        if (!edges.length) return null;
        const e = edges[Math.floor(rng() * edges.length)];
        const a = nodes[e[0]];
        const b = nodes[e[1]];
        return { x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 };
    }

    function update(dt, timeOfDay) {
        const d = dt === undefined ? 0.016 : dt;
        clock += d;
        if (timeOfDay !== undefined && timeOfDay !== null) curTime = timeOfDay;
        blackoutMix += (blackoutTarget - blackoutMix) * (1 - Math.exp(-4.5 * Math.max(0, d)));
        // 玩家位置（阴影相机跟随含海拔 y）
        if (playerObj && playerObj.position) {
            focus.x = playerObj.position.x;
            focus.y = playerObj.position.y;
            focus.z = playerObj.position.z;
        } else if (playerPos) {
            focus.x = playerPos.x;
            focus.y = playerPos.y ?? 0;
            focus.z = playerPos.z;
        }
        // 湿路：天气状态机（weather.js）是唯一真源，这里只做 0..1 的指数平滑
        const kind = G.weather ? G.weather.kind : 'clear';
        const wetTarget = kind === 'rain' ? 1 : (kind === 'drizzle' ? 0.7 : 0);
        if (Math.abs(wetTarget - wetState.k) > 0.004) {
            setWetness(wetState.k + (wetTarget - wetState.k) * (1 - Math.exp(-0.45 * Math.max(0, d))));
        }
        // 雨停前玩家一直移动：水洼跟着玩家重新铺（12 m 一跳，不是每帧）
        if (puddleMesh.visible) followPuddles();
        // 昼夜材质重算只在时刻推进 ≥0.01 小时（24 分钟一昼夜 ≈ 0.6 s）、
        // 停电过渡或画质切换时执行；其余时候只做天空/星空的跟随。
        if (daylightDirty ||
            Math.abs(curTime - _lastDaylightTime) >= 0.01 ||
            Math.abs(blackoutMix - _lastDaylightMix) >= 0.002) {
            applyDaylightNow();
        } else {
            // 玩家移动 > 8 m 时阴影盒与日月位置才需要跟上
            const dxf = focus.x - _lastShadowFocus.x;
            const dzf = focus.z - _lastShadowFocus.z;
            if (dxf * dxf + dzf * dzf > SHADOW_MOVE_SQ) updateSunFollow(curTime);
        }
        // 细节层按块距离剔除：0.35 s 一次就够（块 900 m，玩家 0.35 s 走不了几米）
        detailCullT -= d;
        if (detailCullT <= 0) {
            applyDetailVisibility();
            detailCullT = 0.35;
        }
        // 海面法线缓慢流动
        if (waterNormal.offset) {
            waterNormal.offset.x = (clock * 0.012) % 1;
            waterNormal.offset.y = (clock * 0.008) % 1;
        }
        // 天空与星空跟随玩家
        sky.position.set(focus.x, 0, focus.z);
        stars.position.set(focus.x, 0, focus.z);
        // 地标动态
        for (const t of landmarkTicks) t(clock, state.neon);
    }

    /* 从 assets.js 缓存借来的贴图（asphalt / sidewalk / facade_*）不属于城市：
       它们跨重建复用，这里只能释放 city 自己生成的 canvas 贴图，
       否则重建后资产缓存里全是已 dispose 的 Texture（首帧再上传一次，白白抖动）。 */
    const borrowedTextures = new Set(
        [texAsphalt, texSidewalk, texFacadeConcrete, texFacadeGlass, texFacadeOldtown].filter(Boolean));

    function dispose() {
        group.traverse((o) => {
            if (o.geometry) o.geometry.dispose();
            if (o.isInstancedMesh && o.dispose) o.dispose();   // instanceMatrix / instanceColor 缓冲
            const m = o.material;
            if (!m) return;
            const list = Array.isArray(m) ? m : [m];
            for (const mm of list) {
                for (const key of Object.keys(mm)) {
                    const val = mm[key];
                    if (val && val.isTexture && !borrowedTextures.has(val)) val.dispose();
                }
                mm.dispose();
            }
        });
        for (const t of ownedTextures) if (t && t.dispose) t.dispose();
        for (const m of ownedMaterials) if (m && m.dispose) m.dispose();
        // 灯本身持有阴影 RenderTarget（high 档 3072² 深度图 ≈ 36 MB），
        // 只把 group 从场景移除不会释放它。
        if (sun.dispose) sun.dispose();
        else if (sun.shadow && sun.shadow.map) sun.shadow.map.dispose();
        if (group.parent) group.parent.remove(group);
    }

    const city = {
        group: group,
        colliders: colliders,
        roadNetwork: roadNetwork,
        landmarks: landmarks,
        // B8：塔楼高度表（世界坐标 + 高度米），NBGame.debug.tallest 直接读这张表
        buildingHeights: buildingHeights,
        randomRoadPoint: randomRoadPoint,
        update: update,
        dispose: dispose,
        setQuality: setQuality,
        setBlackout: (on) => { blackoutTarget = on ? 1 : 0; },
        // 路灯灯头表 + 当前路灯亮度（0..1）：夜间地面光池的唯一真源
        lampSpots: lampSpots,
        lampLevel: () => state.lampK,
        // 湿路（0..1）：main / 调试 / lookcheck 都可直接调用，天气状态机是正常入口
        setWetness: (k) => setWetness(k),
        wetness: () => wetState,
        // 阴影配置（调试 / lookcheck：验证档位真的改了贴图边长与阴影盒）
        shadowInfo: () => ({
            size: sun.shadow.mapSize.x,
            half: sun.shadow.camera.right,
            cast: sun.castShadow,
        }),
        // B5：调色板驱动的渲染参数（渲染器/后处理应读这里，不要各自硬编码）
        render: { exposure: EXPOSURE, bloom: BLOOM, wet: wetState },
        // 附加信息，便于其它系统（交通、天气、任务）使用
        stats: {
            buildings: buildingCount,
            neonBuildings: neonBuildingCount,
            signs: signCount,
            palms: palmCount,
            lamps: lampCount,
            nodes: nodes.length,
            edges: edges.length,
            colliders: colliders.length,
        },
        // 街面细节计数（立面临街件 / 屋顶杂件 / 街面家具）：调密度时看这张表
        streetDetail: {
            facade: facadeStats,
            roof: roofCount,
            furniture: furn,
        },
        traffic: {
            density: 0.6,
            spawnInterval: 2.4,
        },
    };

    // 昼夜变化时车流密度随之变化（夜间更热闹）
    const baseUpdate = update;
    city.update = function (dt, timeOfDay) {
        baseUpdate(dt, timeOfDay);
        const t = ((curTime % 24) + 24) % 24;
        const night = t < 6 || t > 19.5;
        city.traffic.density = night ? 0.85 : 0.55;
        city.traffic.spawnInterval = night ? 1.8 : 2.8;
    };

    return city;
}
