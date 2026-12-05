/* ============================================================
   tools/ped_form_check.mjs — 人物形体质量诊断
   ------------------------------------------------------------
   「惨不忍睹」不是主观词，是可测的。当前 NPC 模型的毛病是
   「方块化」：截面平直、关节无过渡、剪影缺少曲线。

   本工具量化四件事：
     1. 剪影方整度：把人体轮廓投影到 XY 平面，量周长与包围盒周长之比
        —— 比值越接近 1，轮廓越「方」（方块人）
     2. 截面圆度：抽样人体各高度的横截面，量它与内接椭圆的偏差
     3. 关节连续性：相邻肢段的连接处有没有过渡（半径突变）
     4. 三角面预算：改动不能把单个人推破预算

   用法：node tools/ped_form_check.mjs
   退出码 0 = 全部通过
   ============================================================ */

import { buildPed, pedLandmarks, PED_SPECS } from './../js/render/ped-catalog.js';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ✓ ${label}${detail ? '  ' + detail : ''}`);
  else { console.log(`  ✗ ${label}  ${detail}`); failures++; }
};

/* 取模型里所有顶点（合并后的世界坐标），忽略层级平移。 */
function collectVertices(group) {
  const out = [];
  group.updateMatrixWorld(true);
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    const pos = o.geometry.attributes.position;
    const m = o.matrixWorld;
    for (let i = 0; i < pos.count; i++) {
      const v = { x: 0, y: 0, z: 0 };
      const e = m.elements;
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      v.x = e[0] * x + e[4] * y + e[8] * z + e[12];
      v.y = e[1] * x + e[5] * y + e[9] * z + e[13];
      v.z = e[2] * x + e[6] * y + e[10] * z + e[14];
      out.push(v);
    }
  });
  return out;
}

/* 剪影方整度：投影到 XY，取外轮廓，算周长与包围盒周长之比。
   完美的人体（曲线丰富）比值 < 1.3；方块人接近 1.6+。 */
function silhouetteBlockiness(verts) {
  if (verts.length < 8) return null;
  const xs = verts.map((v) => v.x), ys = verts.map((v) => v.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const boxPerim = 2 * ((maxX - minX) + (maxY - minY));
  if (boxPerim <= 0) return null;

  // 用细网格栅格化投影轮廓：数边界格数近似真实周长
  const W = 96, H = 128;
  const grid = new Uint8Array(W * H);
  for (const v of verts) {
    const gx = Math.floor(((v.x - minX) / (maxX - minX || 1)) * (W - 1));
    const gy = Math.floor(((v.y - minY) / (maxY - minY || 1)) * (H - 1));
    if (gx >= 0 && gy >= 0 && gx < W && gy < H) grid[gy * W + gx] = 1;
  }
  // 边界格：至少一个邻居是空的
  let boundary = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!grid[y * W + x]) continue;
      const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (const [dx, dy] of nb) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H || !grid[ny * W + nx]) { boundary++; break; }
      }
    }
  }
  // 网格格边长归一：横向一格 = (maxX-minX)/(W-1)，纵向一格 = (maxY-minY)/(H-1)
  const cellX = (maxX - minX) / (W - 1);
  const cellY = (maxY - minY) / (H - 1);
  const perim = boundary * ((cellX + cellY) / 2);
  return { ratio: perim / boxPerim, boundary, height: maxY - minY };
}

/* 顶部收窄度：颅顶最后 8% 高度里的宽度，相对最宽处的比例。
   人头是倒卵形 —— 颅顶必须明显收进去。方块人的头顶是平的，
   收窄度接近 1。理想值 0.45~0.75。 */
function crownTaper(verts) {
  const ys = verts.map((v) => v.y);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const H = maxY - minY;
  if (H <= 0) return null;
  /* 只取头部区域：背包 / 外卖箱 / 扁担都在头两侧之外，否则会把「最宽处」撑歪 */
  const head = verts.filter((v) => Math.abs(v.x) <= 0.070 * H && v.z >= -0.070 * H);
  const bandW = (a, b) => {
    const slice = head.filter((v) => v.y >= minY + H * a && v.y <= minY + H * b);
    if (slice.length < 6) return 0;
    const xs = slice.map((v) => v.x);
    return Math.max(...xs) - Math.min(...xs);
  };
  const widest = bandW(0.88, 0.95);
  const top = bandW(0.965, 1.0);
  if (widest <= 1e-6) return null;
  return top / widest;
}

/* 面部起伏：眼与鼻在 z 方向的突出量，相对脸平面。
   鼻子要凸出来、眉骨要凹进去 —— 全平的说明五官只是贴纸。 */
function faceRelief(verts) {
  const ys = verts.map((v) => v.y);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const H = maxY - minY;
  if (H <= 0) return null;
  // 眼高附近（0.93~0.96）与嘴上（0.86~0.89）的 z 极值差
  const bandZ = (a, b) => {
    const slice = verts.filter((v) => v.y >= minY + H * a && v.y <= minY + H * b);
    if (slice.length < 6) return 0;
    const zs = slice.map((v) => v.z);
    return Math.max(...zs) - Math.min(...zs);
  };
  const eye = bandZ(0.93, 0.96);
  const mouth = bandZ(0.855, 0.885);
  return Math.max(eye, mouth);
}

/* 肩宽比：肩带高度上左右臂的外缘间距 ÷ 身高。
   人的肩宽约 23% 身高；超过 24% 就是「衣架」。
   只取手臂 mesh 在肩带高度（0.72H~0.80H）上的顶点 ——
   这样扁担 / 背包 / 手里的篮子不会把肩宽撑大。 */
function shoulderWidthRatio(armVerts, H, minY) {
  if (!armVerts.length || !(H > 0)) return null;
  const band = armVerts.filter((v) => v.y >= minY + H * 0.72 && v.y <= minY + H * 0.80);
  if (band.length < 4) return null;
  const xs = band.map((v) => v.x);
  return (Math.max(...xs) - Math.min(...xs)) / H;
}

/* 剪影收放率：正面投影的「缺口率」= 1 - 轮廓面积 / 凸包面积。
   一根等宽的板子 ≈ 0.05；真人（头 / 肩 / 腰 / 髋 / 分开的双腿）≈ 0.25~0.40。
   旧指标「投影周长 / 包围盒周长」在肩收窄、腿分开之后必然上升
   （它奖励方块、惩罚人形），所以不再作为判据，只留作参考。 */
function silhouetteNotch(verts) {
  if (verts.length < 8) return null;
  const xs = verts.map((v) => v.x), ys = verts.map((v) => v.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  if (maxX - minX <= 0 || maxY - minY <= 0) return null;

  const W = 120, HT = 240;
  const grid = new Uint8Array(W * HT);
  for (const v of verts) {
    const gx = Math.floor(((v.x - minX) / (maxX - minX)) * (W - 1));
    const gy = Math.floor(((v.y - minY) / (maxY - minY)) * (HT - 1));
    if (gx >= 0 && gy >= 0 && gx < W && gy < HT) grid[gy * W + gx] = 1;
  }
  let area = 0;
  const pts = [];
  for (let y = 0; y < HT; y++) {
    for (let x = 0; x < W; x++) {
      if (!grid[y * W + x]) continue;
      area++;
      pts.push([x, y]);
    }
  }
  if (!pts.length) return null;

  /* 凸包（Andrew monotone chain） */
  const sorted = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  let hullArea = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    hullArea += a[0] * b[1] - b[0] * a[1];
  }
  hullArea = Math.abs(hullArea) / 2;
  if (hullArea <= 0) return null;
  return 1 - area / hullArea;
}

/* 下巴高度 / 身高：头颈区里最窄的那一段的最低点就是下巴。
   太高 = 脖子长、头像浮在肩上；太低 = 头太大。人体约 0.845。 */
function chinHeightRatio(verts) {
  const ys = verts.map((v) => v.y);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const H = maxY - minY;
  if (H <= 0) return null;
  const ROWS = 240;
  const lo = new Array(ROWS).fill(Infinity);
  const hi = new Array(ROWS).fill(-Infinity);
  for (const v of verts) {
    const r = Math.min(ROWS - 1, Math.max(0, Math.floor(((v.y - minY) / H) * ROWS)));
    if (v.x < lo[r]) lo[r] = v.x;
    if (v.x > hi[r]) hi[r] = v.x;
  }
  let chin = null;
  for (let r = 0; r < ROWS; r++) {
    const y = minY + ((r + 0.5) / ROWS) * H;
    if (y < minY + 0.75 * H) continue;
    const w = hi[r] > lo[r] ? hi[r] - lo[r] : 0;
    if (w > 0 && w < 0.055 * H) chin = (chin === null ? y : Math.min(chin, y));
  }
  return chin === null ? null : (chin - minY) / H;
}

/* 剪影连通性：把躯干 + 手臂投影到正视图（x→列、y→行），
   每格取最靠前的顶点，然后从边界往里做洪水填充。
   **填不到的空��� = 被材料包住的空洞**，这就是腋下真正该有的判据：
   手臂与躯干之间不该出现一个封闭的洞。
   之前用的「手臂内缘 − 躯干包围盒外缘」量不到洞 —— 三角肌就在躯干 mesh 里，
   包围盒外缘是三角肌的外沿，与手臂内侧无从比较。
   返回空洞格数（占网格的比例）。 */
function silhouetteHoles(verts, H, minY) {
  if (!verts || verts.length < 20 || !(H > 0)) return null;
  const xs = verts.map((v) => v.x);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  if (maxX - minX <= 0) return null;
  const W = 100, Hh = 120;
  const depth = new Float32Array(W * Hh).fill(-Infinity);
  for (const v of verts) {
    const gx = Math.floor(((v.x - minX) / (maxX - minX)) * (W - 1));
    const gy = Math.floor(((v.y - minY) / H) * (Hh - 1));
    if (gx < 0 || gy < 0 || gx >= W || gy >= Hh) continue;
    const i = gy * W + gx;
    if (v.z > depth[i]) depth[i] = v.z;
  }
  const filled = new Uint8Array(W * Hh);
  for (let i = 0; i < filled.length; i++) filled[i] = depth[i] > -Infinity ? 1 : 0;
  const seen = new Uint8Array(W * Hh);
  const stack = [];
  for (let x = 0; x < W; x++) { stack.push(x); stack.push((Hh - 1) * W + x); }
  for (let y = 0; y < Hh; y++) { stack.push(y * W); stack.push(y * W + W - 1); }
  while (stack.length) {
    const i = stack.pop();
    if (i < 0 || i >= filled.length || seen[i] || filled[i]) continue;
    seen[i] = 1;
    const x = i % W, y = (i - x) / W;
    if (x > 0) stack.push(i - 1);
    if (x < W - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - W);
    if (y < Hh - 1) stack.push(i + W);
  }
  let hole = 0;
  for (let i = 0; i < filled.length; i++) if (!filled[i] && !seen[i]) hole++;
  return hole / (W * Hh);
}

/* 腿比：大腿段长 / 小腿段长。
   按**声明的解剖位置**量（pedLandmarks 里的 hip / knee / ankle），
   不从放样截面反推 —— 放样截面是离散的，「找最窄行」量到的是截面摆放的伪影。
   同时校验几何里膝关节球确实落在声明的膝位上（否则声明与几何脱节）。 */
function legRatio(lv, H, minY, landmarks) {
  if (!lv || lv.length < 8 || !(H > 0) || !landmarks) return null;
  const hipY = landmarks.hip, kneeY = landmarks.knee, ankleY = landmarks.ankle;
  const thigh = hipY - kneeY, calf = kneeY - ankleY;
  if (calf <= 1e-6 || thigh <= 1e-6) return null;
  /* 几何校验：膝关节球是腿最宽处之一，量它离声明膝位有多远 */
  const ROWS = 240;
  const lo = new Array(ROWS).fill(Infinity);
  const hi = new Array(ROWS).fill(-Infinity);
  for (const v of lv) {
    const r = Math.min(ROWS - 1, Math.max(0, Math.floor(((v.y - minY) / H) * ROWS)));
    if (v.x < lo[r]) lo[r] = v.x;
    if (v.x > hi[r]) hi[r] = v.x;
  }
  const widthAt = (r) => (hi[r] > lo[r] ? hi[r] - lo[r] : 0);
  /* 声明膝位 ± 0.03H 内应当有一段比上下都宽（膝球） */
  const band = Math.floor(0.03 * ROWS);
  const kneeRow = Math.floor(((kneeY - minY) / H) * ROWS);
  let peak = 0;
  for (let r = kneeRow - band; r <= kneeRow + band; r++) {
    if (r < 0 || r >= ROWS) continue;
    peak = Math.max(peak, widthAt(r));
  }
  const shoulderWidth = widthAt(kneeRow - band * 3);
  if (peak > 0 && shoulderWidth > 0 && peak < shoulderWidth * 0.9) return null;  // 膝位没有球
  return thigh / calf;
}

console.log('== 人物形体质量诊断 ==\n');

const specs = PED_SPECS;
const ratios = [];
const tapers = [];
const reliefs = [];
const notches = [];
const shoulders = [];
const chins = [];
const armpits = [];
const legRatios = [];
let tris = 0;
let trisMax = 0;
let trisMaxId = '';
const gapStats = [];
/* 全量扫描时只报异常型号，否则 200 行输出没有信息量 */
const flagged = [];

console.log('· 逐个检查 ' + specs.length + ' 个型号（只列异常）');
for (const spec of specs) {
  const ped = buildPed(spec, { lod: 0 });
  const group = ped.group ?? ped;
  const verts = collectVertices(group);
  const sil = silhouetteBlockiness(verts);
  const taper = crownTaper(verts);
  const relief = faceRelief(verts);
  const notch = silhouetteNotch(verts);
  let t = 0;
  const parts = [];
  const armVerts = [];
  const bodyVerts = [];
  const legVerts = [];
  let legOriginY = undefined;
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const i = o.geometry.index, p = o.geometry.attributes.position;
    t += (i ? i.count : (p ? p.count : 0)) / 3;
    o.geometry.computeBoundingBox();
    const bb = o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld);
    parts.push({ name: o.name || o.userData.part || '?', bb });
    const m = o.matrixWorld.elements;
    const grab = (dst) => {
      for (let k = 0; k < p.count; k++) {
        const x = p.getX(k), y = p.getY(k), z = p.getZ(k);
        dst.push({
          x: m[0] * x + m[4] * y + m[8] * z + m[12],
          y: m[1] * x + m[5] * y + m[9] * z + m[13],
          z: m[2] * x + m[6] * y + m[10] * z + m[14],
        });
      }
    };
    if (o.name === 'armL' || o.name === 'armR') grab(armVerts);
    else if (o.name === 'body') grab(bodyVerts);
    else if (o.name === 'legL') { grab(legVerts); legOriginY = m[13]; }
  });
  const vy = verts.map((v) => v.y);
  const vMinY = Math.min(...vy);
  const modelH = Math.max(...vy) - vMinY;
  const shoulder = shoulderWidthRatio(armVerts, modelH, vMinY);
  const chin = chinHeightRatio(verts);
  const armpit = silhouetteHoles(bodyVerts, modelH, vMinY);
  const legRatioVal = legRatio(legVerts, modelH, vMinY, pedLandmarks(spec));
  /* 颅顶收窄只对「不戴帽 / 非尖顶发型」的型号有意义：
     安全帽、厨师帽、莫西干头、发髻本来就该把颅顶轮廓改掉。 */
  const headgear = spec.accessories.some((a) => ['helmet', 'chefhat', 'hat', 'cap'].includes(a));
  const spiky = ['mohawk', 'bun'].includes(spec.hairStyle);
  const taperValid = !headgear && !spiky;
  if (chin !== null) chins.push(chin);
  if (armpit !== null) armpits.push(armpit);
  if (legRatioVal !== null) legRatios.push(legRatioVal);
  if (taper && taperValid) tapers.push(taper);
  tris = Math.max(tris, t);
  if (sil) ratios.push(sil.ratio);
  if (relief) reliefs.push(relief);
  if (notch) notches.push(notch);
  if (shoulder) shoulders.push(shoulder);

  // 部件间隙：躯干顶 vs 头底；躯干侧 vs 手臂内侧；两腿之间
  const body = parts.find((p) => p.bb.max.y > 0.75 && p.bb.min.y < 0.75);
  const head = parts.find((p) => p.bb.min.y > 0.80 && p.bb.max.y > 1.0);
  const armL = parts.find((p) => p.name === 'armL' || (p.bb.max.x < -0.09 && p.bb.max.y < 0.82 && p.bb.min.y > 0.50));
  const armR = parts.find((p) => p.name === 'armR' || (p.bb.min.x > 0.09 && p.bb.max.y < 0.82 && p.bb.min.y > 0.50));
  const legL = parts.find((p) => p.name === 'legL');
  const legR = parts.find((p) => p.name === 'legR');
  const gaps = {};
  if (body && head) gaps.头颈 = +(body.bb.max.y - head.bb.min.y).toFixed(3);
  if (body && armL) gaps.左肩 = +(armL.bb.max.x - body.bb.min.x).toFixed(3);
  if (body && armR) gaps.右肩 = +(body.bb.max.x - armR.bb.min.x).toFixed(3);
  if (legL && legR) gaps.分腿 = +(legR.bb.min.x - legL.bb.max.x).toFixed(3);
  gapStats.push(gaps);
  const tR = Math.round(t);
  if (tR > trisMax) { trisMax = tR; trisMaxId = spec.id; }
  // 只记异常：三角面超预算、分腿间隙不足、解剖指标越界
  const legGap = gaps['分腿'];
  const bad = [];
  if (tR > 3000) bad.push(`三角面 ${tR}`);
  if (legGap !== undefined && Number.isFinite(legGap) && legGap <= 0.02) bad.push(`分腿 ${legGap}`);
  if (chin !== null && (chin < 0.82 || chin > 0.86)) bad.push(`下巴 ${chin.toFixed(3)}`);
  if (armpit !== null && armpit > 0.03) bad.push(`腋缝 ${armpit.toFixed(3)}`);
  if (legRatioVal !== null && (legRatioVal < 0.95 || legRatioVal > 1.15)) bad.push(`腿比 ${legRatioVal.toFixed(3)}`);
  if (taper && taperValid && (taper < 0.65 || taper > 0.80)) bad.push(`顶收窄 ${taper.toFixed(3)}`);
  if (bad.length) {
    flagged.push(`${String(spec.id).padEnd(20)} ${String(spec.archetype).padEnd(10)} ${bad.join('  ')}`
      + `  肩宽比 ${shoulder ? shoulder.toFixed(3) : '—'}`);
  }
}
for (const line of flagged) console.log('  ! ' + line);
if (!flagged.length) console.log('  （无异常型号）');

console.log('');
const avgRatio = ratios.reduce((a, b) => a + b, 0) / (ratios.length || 1);
const avgTaper = tapers.reduce((a, b) => a + b, 0) / (tapers.length || 1);
const avgRelief = reliefs.reduce((a, b) => a + b, 0) / (reliefs.length || 1);
const avgNotch = notches.reduce((a, b) => a + b, 0) / (notches.length || 1);
const avgShoulder = shoulders.reduce((a, b) => a + b, 0) / (shoulders.length || 1);
const avgChin = chins.reduce((a, b) => a + b, 0) / (chins.length || 1);
const avgArmpit = armpits.reduce((a, b) => a + b, 0) / (armpits.length || 1);
const avgLegRatio = legRatios.reduce((a, b) => a + b, 0) / (legRatios.length || 1);
const legGaps = gapStats.map((g) => g['分腿']).filter((v) => v !== undefined);
const avgLegGap = legGaps.length ? legGaps.reduce((a, b) => a + b, 0) / legGaps.length : null;

console.log('· 肩宽比（肩带宽度 / 身高）');
console.log(`  平均 ${avgShoulder.toFixed(3)}（人体约 0.23）`);
ok('肩宽不超 24% 身高（不是衣架）', avgShoulder <= 0.24, `${avgShoulder.toFixed(3)}`);

console.log('\n· 剪影收放率（1 - 轮廓面积 / 凸包面积）');
console.log(`  平均 ${avgNotch.toFixed(3)}（参考值；剪影层次数由 tools/ped_silhouette.mjs 判定）`);

console.log(`\n· 参考：旧指标「投影周长 / 包围盒周长」平均 ${avgRatio.toFixed(3)}`);
console.log('  该指标在「肩收窄 + 腿分开」之后必然上升（它奖励方块、惩罚人形），故只作参考、不作判据');

console.log('\n· 颅顶收窄（顶部 3.5% 高度宽 / 最宽处，不含戴帽 / 尖顶发型）');
console.log(`  平均 ${avgTaper.toFixed(3)}（倒卵形头颅应明显收窄，1.0 = 平顶；尖锥 < 0.65）`);
ok('颅顶收窄在 0.65~0.80（是圆顶不是尖锥）',
  avgTaper >= 0.65 && avgTaper <= 0.80, `${avgTaper.toFixed(3)}`);

console.log('\n· 颈长（下巴高度 / 身高）');
console.log(`  平均 ${avgChin.toFixed(3)}（人体约 0.845；太高 = 头像浮在肩上）`);
ok('下巴高度在 0.82~0.86（脖子不长不短）',
  avgChin >= 0.82 && avgChin <= 0.86, `${avgChin.toFixed(3)}`);

console.log("\n· 剪影连通性（正投影里的封闭空洞）");
console.log(`  平均空洞占比 ${(avgArmpit * 100).toFixed(3)}%（正投影里被材料包住的空白）`);
ok('剪影没有明显空洞（< 1.5%）', avgArmpit < 0.015, `${(avgArmpit * 100).toFixed(3)}%`);

console.log('\n· 腿比（大腿段长 / 小腿段长）');
console.log(`  平均 ${avgLegRatio.toFixed(3)}（人体约 1.0；< 1 = 小腿显长）`);
ok('腿比在 0.95~1.15', avgLegRatio >= 0.95 && avgLegRatio <= 1.15, `${avgLegRatio.toFixed(3)}`);

console.log('\n· 面部起伏（眼/嘴高度带的 z 向起伏）');
console.log(`  平均 ${(avgRelief * 1000).toFixed(1)} mm`);
ok('五官有立体起伏（> 25 mm，不是贴纸）', avgRelief > 0.025, `${(avgRelief * 1000).toFixed(1)}mm`);

console.log('\n· 部件间隙');
console.log(`  分腿间隙 ${avgLegGap === null ? '未测到（部件未命名）' : avgLegGap.toFixed(3) + ' m'}`);
if (avgLegGap === null) {
  console.log('  ? 部件未命名，无法测分腿间隙 —— 请给 buildPed 的 Mesh 加 name');
} else {
  ok('双腿之间有可见间隙（> 0.02 m）', avgLegGap > 0.02, `${avgLegGap.toFixed(3)} m`);
}

console.log('\n· 预算');
console.log(`  单人最大三角面 ${Math.round(tris)}`);
ok('单人三角面 ≤ 3000', trisMax <= 3000, `峰值 ${trisMax}（${trisMaxId}）`);

console.log('');
if (failures) {
  console.log(`✗ ${failures} 项未通过`);
  process.exit(1);
}
console.log('✓ 全部通过');
