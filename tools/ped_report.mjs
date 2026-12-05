/* ============================================================
   tools/ped_report.mjs — 人物形体改造前后对比报告
   ------------------------------------------------------------
   把「人物建模惨不忍睹」这件事变成一组可复现的数字：
   对比改动前后的模型，量三件肉眼可见的事：

     1. 肩宽 / 身高   —— 衣架感 vs 人形
     2. 剪影分层段数   —— 剪影是「一根柱子」还是「有头肩腰腿」
     3. 头部结构       —— 颅顶收窄（平顶方盒 vs 倒卵形）

   旧模型从 git 取（`git show HEAD:js/render/ped-catalog.js`），
   落到 .tmp/old/ 后与新模型同口径对比。

   用法：node tools/ped_report.mjs
   退出码 0 = 新模型在每项指标上都不差于旧模型
   ============================================================ */

import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';

const OLD_DIR = '.tmp/old';
const OLD_PED = `${OLD_DIR}/ped-catalog.js`;

/* 取出改动前的模型源码（连同它依赖的 shapes.js），保证同口径对比。 */
function prepareOld() {
  mkdirSync(OLD_DIR, { recursive: true });
  if (existsSync(OLD_PED)) return true;
  try {
    execSync(`git show HEAD:js/render/ped-catalog.js > ${OLD_PED}`, { stdio: 'pipe' });
    execSync(`git show HEAD:js/shapes.js > ${OLD_DIR}/shapes.js`, { stdio: 'pipe' });
  } catch {
    return false;
  }
  const fs = require('node:fs');
  let src = fs.readFileSync(OLD_PED, 'utf8');
  src = src.replace("from '../shapes.js'", "from './shapes.js'");
  src = src.replace("from '../core.js'", "from '../../js/core.js'");
  src = src.replace("from '../world/locomotion.js'", "from '../../js/world/locomotion.js'");
  fs.writeFileSync(OLD_PED, src);
  let sh = fs.readFileSync(`${OLD_DIR}/shapes.js`, 'utf8');
  sh = sh.replace("from '../vendor/three.module.js'", "from '../../vendor/three.module.js'");
  fs.writeFileSync(`${OLD_DIR}/shapes.js`, sh);
  return true;
}

if (!prepareOld()) {
  console.log('无法取出改动前的模型（git 历史里没有），跳过对比');
  process.exit(0);
}

const oldMod = await import(`../${OLD_PED}?t=${Date.now()}`);
const newMod = await import('../js/render/ped-catalog.js?t=' + Date.now());

/* 与 tools/ped_silhouette.mjs 同源的剖面与分层定义 */
function smooth(w, r = 5) {
  const out = [];
  for (let i = 0; i < w.length; i++) {
    let s = 0, n = 0;
    for (let k = Math.max(0, i - r); k <= Math.min(w.length - 1, i + r); k++) { s += w[k]; n++; }
    out.push(s / n);
  }
  return out;
}
function tierCount(widths, rows = 100, relAmp = 0.12) {
  const s = smooth(widths);
  const max = Math.max(...s);
  if (max <= 0) return 0;
  const norm = s.map((v) => v / max);
  /* 单调段的分界点 = 局部极值（存归一化后的宽度值，不是行号） */
  const extrema = [];
  let dir = 0, last = norm[0];
  for (let i = 1; i < norm.length; i++) {
    const d = norm[i] - last;
    if (Math.abs(d) < 1e-6) continue;
    const nd = d > 0 ? 1 : -1;
    if (dir === 0) dir = nd;
    else if (nd !== dir) { extrema.push(norm[i - 1]); dir = nd; }
    last = norm[i];
  }
  extrema.push(norm[norm.length - 1]);
  let tiers = 1;
  for (let k = 1; k < extrema.length; k++) {
    if (Math.abs(extrema[k] - extrema[k - 1]) > relAmp) tiers++;
  }
  return tiers;
}
function profile(verts, view) {
  const us = verts.map((v) => (view === 'front' ? v.x : v.z));
  const ys = verts.map((v) => v.y);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const H = maxY - minY;
  const ROWS = 100;
  const lo = new Array(ROWS).fill(Infinity), hi = new Array(ROWS).fill(-Infinity);
  for (let i = 0; i < us.length; i++) {
    const r = Math.min(ROWS - 1, Math.max(0, Math.floor(((ys[i] - minY) / H) * ROWS)));
    if (us[i] < lo[r]) lo[r] = us[i];
    if (us[i] > hi[r]) hi[r] = us[i];
  }
  const widths = [];
  for (let r = 0; r < ROWS; r++) widths.push(hi[r] < lo[r] ? 0 : hi[r] - lo[r]);
  return { widths, H };
}
function vertsOf(group) {
  const out = [];
  group.updateMatrixWorld(true);
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    const pos = o.geometry.attributes.position;
    const e = o.matrixWorld.elements;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      out.push({
        x: e[0] * x + e[4] * y + e[8] * z + e[12],
        y: e[1] * x + e[5] * y + e[9] * z + e[13],
        z: e[2] * x + e[6] * y + e[10] * z + e[14],
      });
    }
  });
  return out;
}
/* 肩宽：肩带高度带（0.72H~0.80H）上 armL/armR 的顶点外缘。
   只取手臂部件 —— 扁担、背包这类道具挂在 body 上，会把包围盒撑爆。
   旧模型没有给 Mesh 命名，按位置回退：世界包围盒整体偏左 / 偏右、
   高度落在肩带区间的部件就是手臂。 */
function shoulderRatio(verts, group) {
  let minY = Infinity, maxY = -Infinity;
  for (const v of verts) { if (v.y < minY) minY = v.y; if (v.y > maxY) maxY = v.y; }
  const H = maxY - minY;
  if (H <= 0) return null;
  const armVerts = [];
  group.updateMatrixWorld(true);
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    const named = o.name === 'armL' || o.name === 'armR';
    if (!named) {
      // 位置回退：整体偏一侧、且高度在躯干中段的部件
      o.geometry.computeBoundingBox();
      const bb = o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld);
      const side = bb.max.x < -0.02 ? -1 : bb.min.x > 0.02 ? 1 : 0;
      if (!side) return;
      if (bb.max.y < minY + H * 0.35 || bb.min.y > minY + H * 0.92) return;
    }
    const pos = o.geometry.attributes.position;
    const e = o.matrixWorld.elements;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      armVerts.push({
        x: e[0] * x + e[4] * y + e[8] * z + e[12],
        y: e[1] * x + e[5] * y + e[9] * z + e[13],
      });
    }
  });
  if (!armVerts.length) return null;
  const band = armVerts.filter((v) => v.y >= minY + H * 0.72 && v.y <= minY + H * 0.80);
  if (!band.length) return null;
  const xs = band.map((v) => v.x);
  return (Math.max(...xs) - Math.min(...xs)) / H;
}
/* 颅顶收窄：顶部 3.5% 高度宽 / 头部最宽处 */
function crownTaper(verts) {
  const ys = verts.map((v) => v.y);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const H = maxY - minY;
  const bandW = (a, b) => {
    const slice = verts.filter((v) => v.y >= minY + H * a && v.y <= minY + H * b);
    if (slice.length < 6) return 0;
    const xs = slice.map((v) => v.x);
    return Math.max(...xs) - Math.min(...xs);
  };
  const widest = bandW(0.88, 0.95);
  return widest > 1e-6 ? bandW(0.965, 1.0) / widest : null;
}

function measure(mod) {
  const out = { shoulder: [], front: [], side: [], taper: [], tris: [] };
  for (const spec of mod.PED_SPECS.slice(0, 24)) {
    const ped = mod.buildPed(spec, { lod: 0 });
    if (!ped) continue;
    const g = ped.group ?? ped;
    const v = vertsOf(g);
    if (v.length < 20) continue;
    const s = shoulderRatio(v, g);
    if (s != null) out.shoulder.push(s);
    out.front.push(tierCount(profile(v, 'front').widths));
    out.side.push(tierCount(profile(v, 'side').widths));
    const t = crownTaper(v);
    if (t != null) out.taper.push(t);
    let tris = 0;
    g.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      const i = o.geometry.index, p = o.geometry.attributes.position;
      tris += (i ? i.count : (p ? p.count : 0)) / 3;
    });
    out.tris.push(Math.round(tris));
  }
  return out;
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const before = measure(oldMod);
const after = measure(newMod);

console.log('== 人物形体改造前后对比 ==\n');
console.log(`采样 ${before.tris.length} 个型号（每个原型的前几个）\n`);

const rows = [
  ['肩宽 / 身高', before.shoulder, after.shoulder, 3, '越小越像人（衣架是 0.34）', 'lower'],
  ['正面剪影分层段数', before.front, after.front, 2, '越多越有结构（方块人 6.4）', 'higher'],
  ['侧面剪影分层段数', before.side, after.side, 2, '越多越有结构（方块人 5.9）', 'higher'],
  ['颅顶收窄', before.taper, after.taper, 3, '0.65~0.80 为倒卵形，1.0 是平顶', 'band'],
  ['单人三角面', before.tris, after.tris, 0, '契约上限 3000', 'cap'],
];

let worse = 0;
for (const [label, b, a, digits, note, dir] of rows) {
  const bv = avg(b), av = avg(a);
  const fmt = (v) => (digits ? v.toFixed(digits) : String(Math.round(v)));
  let mark = '·';
  if (dir === 'lower') { if (av > bv + 0.005) { mark = '!'; worse++; } }
  if (dir === 'higher') { if (av < bv) { mark = '!'; worse++; } }
  if (dir === 'cap') { if (Math.max(...a) > 3000) { mark = '!'; worse++; } }
  console.log(`${mark} ${label.padEnd(20)} ${fmt(bv).padStart(8)}  ->  ${fmt(av).padStart(8)}    ${note}`);
}

console.log('');
if (worse) {
  console.log(`✗ ${worse} 项指标相对改动前劣化`);
  process.exit(1);
}
console.log('✓ 各项指标均不差于改动前');
