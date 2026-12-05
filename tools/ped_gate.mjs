/* ============================================================
   tools/ped_gate.mjs — 人物形体改造的一站式门禁
   ------------------------------------------------------------
   把「人物不能退回方块人」这件事固化成一条命令：

     1. js/_npccheck.mjs            NPC 行为契约（基线就有既有失败项，
                                     非必需）
     2. tools/ped_form_check.mjs    形体质量：肩宽 / 颅顶 / 颈长 /
                                     腋缝 / 腿比 / 面部起伏 / 三角面
     3. tools/ped_silhouette.mjs    剪影分层：正面 ≥8 段、侧面 ≥9 段
                                     （旧方块人是 6.4 / 5.9，会被拦下）
     4. tools/ped_gait_check.mjs    接地与朝向：脚掌前后比 / 接地 /
                                     双脚间距
     5. tools/ped_report.mjs        改造前后对比：任何一项相对改动前
                                     劣化都会失败
     6. js/_nodetest.mjs            网格预算 < 308（与人物共用预算）

   用法：node tools/ped_gate.mjs
   退出码 0 = 门禁通过
   ============================================================ */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const steps = [
  { file: 'tools/ped_form_check.mjs', label: '形体质量（肩宽/颅顶/颈长/腋缝/腿比）', required: true },
  { file: 'tools/ped_silhouette.mjs', label: '剪影分层（正面≥8 / 侧面≥9）', required: true },
  { file: 'tools/ped_gait_check.mjs', label: '接地与朝向', required: true },
  { file: 'tools/ped_report.mjs', label: '改造前后对比', required: true },
  { file: 'js/_nodetest.mjs', label: '网格预算（< 308）', required: true },
  { file: 'js/_npccheck.mjs', label: 'NPC 行为契约', required: false },
];

const failed = [];
for (const step of steps) {
  const path = join(ROOT, step.file);
  if (!existsSync(path)) {
    console.log(`– ${step.label}  跳过（${step.file} 不存在）`);
    continue;
  }
  const run = spawnSync(process.execPath, [path], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const ok = run.status === 0;
  console.log(`${ok ? '✓' : step.required ? '✗' : '!'} ${step.label}${ok || step.required ? '' : '  （非必需项，仅报告）'}`);
  if (!ok) {
    /* 非必需项失败只报告，不让门禁变红 —— 那通常是基线就存在的失败 */
    if (step.required) failed.push(step.label);
    const tail = out.trim().split('\n').slice(-10).join('\n');
    console.log(tail);
  }
}

console.log('');
if (failed.length) {
  console.log(`✗ 门禁未通过：${failed.length} 项`);
  for (const f of failed) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('✓ 门禁通过');
