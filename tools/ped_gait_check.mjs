/* ============================================================
   tools/ped_gait_check.mjs — 人物接地与朝向检查
   ------------------------------------------------------------
   游戏里 NPC 90% 的时间在走路，玩家从背后看它们的次数最多。
   这把尺子量三件最容易露馅的事：

     1. 脚掌朝向：脚的前后长度是否明显大于左右宽度
        （脚掌朝前的鞋才不像方块）
     2. 双脚间距：站立时两脚之间是否有可见间隙
     3. 接地：脚底是否真的落在 y = 0（不悬空、不陷地）

   用法：node tools/ped_gait_check.mjs
   退出码 0 = 全部通过
   ============================================================ */

import { buildPed, PED_SPECS } from './../js/render/ped-catalog.js';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ✓ ${label}${detail ? '  ' + detail : ''}`);
  else { console.log(`  ✗ ${label}  ${detail}`); failures++; }
};

/** 收集部件包围盒（世界坐标）。 */
function partBoxes(group) {
  const boxes = [];
  group.updateMatrixWorld(true);
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    o.geometry.computeBoundingBox();
    boxes.push({
      name: o.name || '',
      bb: o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld),
    });
  });
  return boxes;
}

console.log('== 人物接地与朝向检查 ==\n');

const specs = PED_SPECS;
let footRatioSum = 0;
let footSamples = 0;
let minGround = Infinity;
let maxGround = -Infinity;
const stanceGaps = [];
const ratios = [];
const flagged = [];

for (const spec of specs) {
  const ped = buildPed(spec, { lod: 0 });
  const group = ped.group ?? ped;
  const boxes = partBoxes(group);

  // 找脚：只认命名的腿部件（legL / legR）。
  // 不能用「谁的 min.y 最低」—— 环卫工扛的扫帚、摊贩手里的篮子都可能比脚更低。
  const legBoxes = boxes.filter((b) => b.name === 'legL' || b.name === 'legR');
  const foot = (legBoxes.length ? legBoxes : boxes).reduce((a, b) => (b.bb.min.y < a.bb.min.y ? b : a));
  const depth = foot.bb.max.z - foot.bb.min.z;
  const width = foot.bb.max.x - foot.bb.min.x;
  const ratio = width > 1e-6 ? depth / width : 0;
  footRatioSum += ratio;
  footSamples++;
  ratios.push(ratio);

  minGround = Math.min(minGround, foot.bb.min.y);
  maxGround = Math.max(maxGround, foot.bb.min.y);

  // 双脚间距：两个命名腿部件之间的横向间隙
  const legs = legBoxes;
  let gap = null;
  if (legs.length === 2) {
    const [a, b] = legs.sort((x, y) => x.bb.min.x - y.bb.min.x);
    gap = b.bb.min.x - a.bb.max.x;
    stanceGaps.push(gap);
  }

  // 只记异常：脚掌朝向、接地、双脚间距
  const bad = [];
  if (!(ratio > 1.4)) bad.push(`脚前后/左右 ${ratio.toFixed(2)}`);
  if (Math.abs(foot.bb.min.y) >= 0.01) bad.push(`脚底 y ${foot.bb.min.y.toFixed(4)}`);
  if (!(gap !== null && gap > 0.01)) bad.push(`双脚间距 ${gap === null ? '未测到' : gap.toFixed(3)}`);
  if (bad.length) {
    flagged.push(`${String(spec.id).padEnd(20)} ${spec.archetype.padEnd(10)} ${bad.join('  ')}`);
  }
}

console.log(`· 逐个检查 ${specs.length} 个型号（只列异常）`);
for (const line of flagged) console.log('  ! ' + line);
if (!flagged.length) console.log('  （无异常型号）');

console.log('\n· 脚掌朝向');
console.log(`  平均前后/左右 ${(footRatioSum / footSamples).toFixed(2)}，最小 ${Math.min(...ratios).toFixed(2)}（>1.4 才是脚掌，不是方块）`);
ok('每个型号的脚掌都有前后方向（最小 > 1.4）', Math.min(...ratios) > 1.4,
  `最小 ${Math.min(...ratios).toFixed(2)}`);

console.log('\n· 接地');
console.log(`  脚底 y 范围 ${minGround.toFixed(4)} ~ ${maxGround.toFixed(4)}`);
ok('双脚都落在地面（|y| < 0.01 m）', Math.abs(minGround) < 0.01 && Math.abs(maxGround) < 0.01,
  `${minGround.toFixed(4)} ~ ${maxGround.toFixed(4)}`);

console.log('\n· 站姿');
if (stanceGaps.length) {
  const avg = stanceGaps.reduce((a, b) => a + b, 0) / stanceGaps.length;
  console.log(`  平均双脚间距 ${avg.toFixed(3)} m，最小 ${Math.min(...stanceGaps).toFixed(3)} m`);
  ok('每个型号双脚都分开（最小 > 0.01 m）', Math.min(...stanceGaps) > 0.01,
    `最小 ${Math.min(...stanceGaps).toFixed(3)} m`);
} else {
  console.log('  ? 部件未命名，无法测站姿间距 —— 请给 buildPed 的 Mesh 加 name');
}

console.log('');
if (failures) {
  console.log(`✗ ${failures} 项未通过`);
  process.exit(1);
}
console.log('✓ 全部通过');
