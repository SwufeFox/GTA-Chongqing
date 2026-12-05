/* ============================================================
   tools/ped_silhouette.mjs — 人物剪影评分（离线，无浏览器）
   ------------------------------------------------------------
   把人物模型投影到若干个方向，量化「剪影可读性」：
   一个好的人形剪影应该能看出头、颈、肩、腰、臀、四肢的分界；
   方块人的剪影是一块带两个凸起的板子。

   指标（每个方向）：
     · 轮廓分层数：剪影在不同高度上有几段连续的横向宽度区间
       —— 人形应该有头(窄) / 躯干(宽) / 腿(两根) 至少 3~4 段
     · 腿部分叉度：腰部以下剪影是否分成左右两半（人形应该有缝）
     · 头部突出度：最宽处与头部宽度之比（人头的宽度约为肩宽的 0.35）
     · 肩线倾斜度：左右肩峰高度差（人肩是斜的，方块人是平的）

   用法：node tools/ped_silhouette.mjs
   退出码 0 = 全部通过
   ============================================================ */

import { buildPed, PED_SPECS } from './../js/render/ped-catalog.js';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ✓ ${label}${detail ? '  ' + detail : ''}`);
  else { console.log(`  ✗ ${label}  ${detail}`); failures++; }
};

/**
 * 收集模型顶点（世界坐标）。
 */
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

/**
 * 沿 view 方向投影到 (u, y) 平面，u 为横向。
 * view = 'front' 看 +Z，'side' 看 +X。
 * 每一行还记下「行内最大空隙」—— 用来判双腿是不是真的分开了。
 */
function profile(verts, view) {
  const us = verts.map((v) => (view === 'front' ? v.x : v.z));
  const ys = verts.map((v) => v.y);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const H = maxY - minY;
  const ROWS = 100;
  const rows = [];
  for (let r = 0; r < ROWS; r++) rows.push([]);
  for (let i = 0; i < us.length; i++) {
    const r = Math.min(ROWS - 1, Math.max(0, Math.floor(((ys[i] - minY) / H) * ROWS)));
    rows[r].push(us[i]);
  }
  const widths = [];
  const lo = [], hi = [], gap = [];
  for (let r = 0; r < ROWS; r++) {
    const v = rows[r];
    if (!v.length) { widths.push(0); lo.push(0); hi.push(0); gap.push(0); continue; }
    v.sort((a, b) => a - b);
    widths.push(v[v.length - 1] - v[0]);
    lo.push(v[0]);
    hi.push(v[v.length - 1]);
    /* 行内最大空隙：左右两腿之间那一段没有顶点的距离 */
    let g = 0;
    for (let k = 1; k < v.length; k++) g = Math.max(g, v[k] - v[k - 1]);
    gap.push(g);
  }
  return { widths, lo, hi, gap, rows, minY, maxY, H };
}

/**
 * 轮廓的横向分层段数。
 *
 * 旧定义（相邻平滑行差 > 0.22）在 11 行滑动平均下永远测不出人体：
 * 单行跳变上限 ≈ 原始极差/11 ≈ 0.09 < 0.22，真人和方块人都得 1 段，零判别力。
 *
 * 新定义：把平滑后的宽度剖面切成单调段，取相邻极值的峰谷差，
 * 差值超过最大宽度 12% 才算一级台阶。
 *   真人正面：头(0.41) → 肩(1.00) → 腰(0.70) → 髋(0.93) → 腿(0.62) → 5 段
 *   方块人  ：宽度全程 0.9~1.0 → 1 段
 */
function tierCount(widths, rows = 100, relAmp = 0.12) {
  const smooth = [];
  const w = 5;
  for (let i = 0; i < rows; i++) {
    let s = 0, n = 0;
    for (let k = Math.max(0, i - w); k <= Math.min(rows - 1, i + w); k++) { s += widths[k]; n++; }
    smooth.push(s / n);
  }
  const max = Math.max(...smooth);
  if (max <= 0) return { tiers: 0, normalized: smooth };
  const norm = smooth.map((v) => v / max);

  /* 单调段的分界点 = 局部极值 */
  const extrema = [];
  let dir = 0;
  let last = norm[0];
  for (let i = 1; i < norm.length; i++) {
    const d = norm[i] - last;
    if (Math.abs(d) < 1e-6) continue;
    const nd = d > 0 ? 1 : -1;
    if (dir === 0) { dir = nd; }
    else if (nd !== dir) { extrema.push(norm[i - 1]); dir = nd; }
    last = norm[i];
  }
  extrema.push(norm[norm.length - 1]);

  /* 相邻极值的峰谷差够大才算一级台阶 */
  let tiers = 1;
  for (let k = 1; k < extrema.length; k++) {
    if (Math.abs(extrema[k] - extrema[k - 1]) > relAmp) tiers++;
  }
  return { tiers, normalized: norm, extrema };
}

/**
 * 腿部是否真的分开：腰部以下每一行，顶点分布要有中间空隙（双峰）。
 * 直接量「行内最大空隙」，不再用「宽度小于躯干宽度」这种间接判据。
 */
function legSplit(prof, splitRatio = 0.45, minGap = 0.012) {
  const start = Math.floor(prof.widths.length * splitRatio);
  let splitRows = 0, counted = 0;
  for (let r = start; r < prof.widths.length; r++) {
    if (prof.widths[r] <= 1e-6) continue;
    counted++;
    if (prof.gap[r] > minGap) splitRows++;
  }
  return counted ? splitRows / counted : 0;
}

/** 头宽 / 肩宽。 */
function headShoulderRatio(prof) {
  const headBand = prof.widths.slice(Math.floor(prof.widths.length * 0.88));
  const shoulderBand = prof.widths.slice(Math.floor(prof.widths.length * 0.74), Math.floor(prof.widths.length * 0.82));
  const headW = Math.max(...headBand, 0);
  const shW = Math.max(...shoulderBand, 1e-6);
  return headW / shW;
}

/**
 * 肩线斜度：颈根（靠近中线）比肩峰（最外侧）高多少。
 * 人肩从颈根向外下方斜落，差值 > 0.01H；方块人肩顶是平的，差值 ≈ 0。
 * 左右对称的模型两侧高度必然相同，所以「左右肩峰高度差」量不出斜度 ——
 * 这里量的是同一侧「中线 → 最外缘」的高度落差。
 */
function shoulderTilt(verts, prof) {
  const H = prof.H;
  const y0 = prof.minY;
  /* 肩带：0.70H ~ 0.86H */
  const band = verts.filter((v) => v.y >= y0 + H * 0.70 && v.y <= y0 + H * 0.86);
  if (!band.length) return { tilt: 0, asym: 0 };
  let midTop = -Infinity;
  let leftTop = -Infinity;
  let rightTop = -Infinity;
  for (const v of band) {
    /* 颈根：斜方肌斜落段（|x| 在 0.04~0.06H 之间）上的顶点；
       脖子本身更窄（<0.04H），所以不会被误当成颈根。 */
    if (Math.abs(v.x) > 0.040 * H && Math.abs(v.x) < 0.060 * H) midTop = Math.max(midTop, v.y);
    if (v.x < -0.085 * H) leftTop = Math.max(leftTop, v.y);
    if (v.x > 0.085 * H) rightTop = Math.max(rightTop, v.y);
  }
  if (!Number.isFinite(midTop) || !Number.isFinite(leftTop) || !Number.isFinite(rightTop)) {
    return { tilt: 0, asym: 0 };
  }
  const tilt = (midTop - (leftTop + rightTop) / 2) / H;
  const asym = Math.abs(leftTop - rightTop) / H;
  return { tilt, asym };
}

console.log('== 人物剪影评分 ==\n');

const specs = PED_SPECS.slice(0, 8);
const frontTiers = [];
const sideTiers = [];
const splitFront = [];
const hsRatios = [];
const tilts = [];

for (const spec of specs) {
  const ped = buildPed(spec, { lod: 0 });
  const g = ped.group ?? ped;
  const verts = vertsOf(g);
  if (verts.length < 20) continue;

  const f = profile(verts, 'front');
  const s = profile(verts, 'side');
  const tf = tierCount(f.widths);
  const ts = tierCount(s.widths);
  const split = legSplit(f);
  const hs = headShoulderRatio(f);
  const tilt = shoulderTilt(verts, f);
  frontTiers.push(tf.tiers);
  sideTiers.push(ts.tiers);
  splitFront.push(split);
  hsRatios.push(hs);
  tilts.push(tilt.tilt);

  console.log(`· ${String(spec.id).padEnd(18)} 正面分层 ${String(tf.tiers).padStart(2)}  侧面分层 ${String(ts.tiers).padStart(2)}`
    + `  腿分叉 ${(split * 100).toFixed(0).padStart(3)}%  头/肩宽 ${hs.toFixed(3)}  肩斜 ${(tilt.tilt * 1000).toFixed(0)}‰`);
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const fT = avg(frontTiers), sT = avg(sideTiers);
const sp = avg(splitFront), hr = avg(hsRatios), tl = avg(tilts);

console.log('\n· 正面剪影');
console.log(`  平均分层 ${fT.toFixed(2)}（人头/躯干/腿至少要 3 段）`);
/* 阈值按「改动前的方块人模型实测」定，不是拍脑袋：
   旧模型正面 6.4 / 侧面 5.9，新模型正面 14.5 / 侧面 12.9。
   取两者之间且偏向新模型：既能放行现在的几何，又能把「退回方块人」挡住
   （旧模型 6.4 < 8 会被拦下）。 */
ok('正面剪影有层次（≥8 段，旧方块人为 6.4）', fT >= 8, `${fT.toFixed(2)}`);

console.log('\n· 侧面剪影');
console.log(`  平均分层 ${sT.toFixed(2)}（胸/腰/臀/腿至少要 3 段）`);
ok('侧面剪影有层次（≥9 段，旧方块人为 5.9）', sT >= 9, `${sT.toFixed(2)}`);

console.log('\n· 腿部');
console.log(`  正面下方双峰行占比 ${(sp * 100).toFixed(1)}%（行内中间要有空隙）`);
ok('双腿在剪影上分开（>35%）', sp > 0.35, `${(sp * 100).toFixed(1)}%`);

console.log('\n· 头身比例');
console.log(`  头宽/肩宽 ${hr.toFixed(3)}（人体约 0.32~0.40）`);
ok('头肩比例合理（0.25~0.45）', hr >= 0.25 && hr <= 0.45, `${hr.toFixed(3)}`);

console.log('\n· 肩线斜度');
console.log(`  颈根比肩峰高 ${(tl * 1000).toFixed(0)}‰ 身高（人肩要斜落）`);
ok('肩线是斜的（> 8‰ 身高）', tl > 0.008, `${(tl * 1000).toFixed(0)}‰`);

console.log('');
if (failures) {
  console.log(`✗ ${failures} 项未通过`);
  process.exit(1);
}
console.log('✓ 全部通过');
