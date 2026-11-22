/* ============================================================
   shapes.js — 程序化几何：沿轴放样、圆角截面
   目标是让车/人有连续的外形轮廓，而不是拼盒子。
   ============================================================ */

import * as THREE from '../vendor/three.module.js';

/**
 * 生成一圈截面点（圆角矩形，用超椭圆逼近）。
 * @param {number} sides 环向分段
 * @param {number} exponent 越大越方，3~5 是圆角矩形
 * @returns {Array<[number, number]>} [z 归一, y 归一]
 */
function ringProfile(sides, exponent) {
  const pts = [];
  const e = 2 / exponent;
  for (let k = 0; k < sides; k++) {
    const a = (k / sides) * Math.PI * 2;
    const cz = Math.cos(a), cy = Math.sin(a);
    pts.push([
      Math.sign(cz) * Math.pow(Math.abs(cz), e),
      Math.sign(cy) * Math.pow(Math.abs(cy), e),
    ]);
  }
  return pts;
}

/**
 * 沿 X 轴放样一组截面，得到一个连续的车身/躯干。
 * sections: [{ x, hw, yb, yt }]  从 +X 到 -X 排列
 */
export function loftX(sections, sides = 14, exponent = 3.6, caps = true) {
  const N = sections.length;
  const ring = ringProfile(sides, exponent);
  const pos = [];
  const idx = [];

  for (let i = 0; i < N; i++) {
    const s = sections[i];
    const yMid = (s.yb + s.yt) / 2;
    const hh = (s.yt - s.yb) / 2;
    for (let k = 0; k < sides; k++) {
      const [nz, ny] = ring[k];
      pos.push(s.x, yMid + ny * hh, nz * s.hw);
    }
  }

  // 环之间桥接
  for (let i = 0; i < N - 1; i++) {
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      const a = i * sides + k;
      const b = i * sides + k2;
      const c = (i + 1) * sides + k;
      const d = (i + 1) * sides + k2;
      idx.push(a, b, c, b, d, c);
    }
  }

  if (caps) {
    // 两端封盖
    for (const end of [0, N - 1]) {
      const s = sections[end];
      const yMid = (s.yb + s.yt) / 2;
      const center = pos.length / 3;
      pos.push(s.x, yMid, 0);
      for (let k = 0; k < sides; k++) {
        const k2 = (k + 1) % sides;
        const a = end * sides + k;
        const b = end * sides + k2;
        if (end === 0) idx.push(center, b, a);
        else idx.push(center, a, b);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/**
 * 沿 Y 轴放样（躯干、头、四肢）。sections: [{ y, hw, hd }] 从下到上。
 */
export function loftY(sections, sides = 16) {
  const N = sections.length;
  const ring = ringProfile(sides, 2.0); // 椭圆截面
  const pos = [];
  const idx = [];

  for (let i = 0; i < N; i++) {
    const s = sections[i];
    for (let k = 0; k < sides; k++) {
      const [nx, nz] = ring[k];
      pos.push(nx * s.hw, s.y, nz * s.hd);
    }
  }
  for (let i = 0; i < N - 1; i++) {
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      const a = i * sides + k;
      const b = i * sides + k2;
      const c = (i + 1) * sides + k;
      const d = (i + 1) * sides + k2;
      idx.push(a, c, b, b, c, d);
    }
  }
  // 端盖
  for (const end of [0, N - 1]) {
    const s = sections[end];
    const center = pos.length / 3;
    pos.push(0, s.y, 0);
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      const a = end * sides + k;
      const b = end * sides + k2;
      if (end === 0) idx.push(center, a, b);
      else idx.push(center, b, a);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/**
 * 合并一组几何体（只保留 position / normal，忽略 uv —— 本项目不用贴图）。
 * 用途：同材质的零件合成一个 mesh，把角色的 draw call 压到材质数量。
 * 传入的几何体会被 dispose。
 */
export function mergeGeos(list) {
  const geos = [];
  for (const src of list) {
    if (!src) continue;
    if (src.index) {
      const flat = src.toNonIndexed();
      src.dispose();
      geos.push(flat);
    } else {
      geos.push(src);
    }
  }
  let total = 0;
  for (const g of geos) total += g.attributes.position.count;
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  let o = 0;
  for (const g of geos) {
    pos.set(g.attributes.position.array, o * 3);
    if (g.attributes.normal) nor.set(g.attributes.normal.array, o * 3);
    o += g.attributes.position.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.computeBoundingSphere();
  return out;
}

/**
 * 圆角立方体：用放样做，四个轴都有圆角。
 */
export function roundedBox(w, h, d, r = 0.06, seg = 4) {
  const hw = w / 2, hh = h / 2, hd = d / 2;
  const rr = Math.min(r, hw * 0.9, hh * 0.9, hd * 0.9);
  const sections = [];
  const n = seg + 1;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    // 两端收圆
    const k = Math.sin(t * Math.PI * 0.5);
    const shrink = rr * (1 - k);
    sections.push({
      x: -hw + t * w,
      hw: Math.max(0.001, hd - shrink),
      yb: -hh + shrink,
      yt: hh - shrink,
    });
  }
  return loftX(sections, 16, 6, true);
}

/**
 * 圆柱（竖直方向），带端盖。
 */
export function capsuleY(rTop, rBot, h, seg = 12) {
  return new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, false);
}
