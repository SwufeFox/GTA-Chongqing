/* ============================================================
   lock.mjs — 文件级协作锁（零依赖，Node 18+）

   用法：
     node tools/lock.mjs acquire <path> --owner=<name>
     node tools/lock.mjs release <path>
     node tools/lock.mjs status

   锁文件落在 .locks/<path 中 / 换 _>.json，内容：
     { owner, at, mtime }
   超过 30 分钟视为过期锁，可取走。
   ============================================================ */

import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_DIR = join(ROOT, '.locks');
const LOCK_TTL_MS = 30 * 60 * 1000;

/** 仓库相对路径 → 锁文件名 */
function lockFileFor(target) {
  const rel = relative(ROOT, target).replace(/\\/g, '/');
  return join(LOCK_DIR, rel.replace(/\//g, '_') + '.json');
}

function readLock(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function fail(msg, code) {
  console.error(msg);
  process.exit(code);
}

const [cmd, rawPath, ...rest] = process.argv.slice(2);
const ownerArg = rest.find((a) => a.startsWith('--owner='));
const owner = ownerArg ? ownerArg.slice('--owner='.length) : null;

if (cmd === 'acquire') {
  if (!rawPath) fail('用法: node tools/lock.mjs acquire <path> --owner=<name>', 1);
  if (!owner) fail('缺少 --owner=<name>', 1);
  const target = resolve(ROOT, rawPath);
  let stat = null;
  try { stat = statSync(target); } catch { /* 新文件：尚无 mtime */ }
  mkdirSync(LOCK_DIR, { recursive: true });
  const file = lockFileFor(target);
  const existing = readLock(file);
  if (existing) {
    const age = Date.now() - existing.at;
    if (age <= LOCK_TTL_MS) {
      const left = Math.ceil((LOCK_TTL_MS - age) / 60000);
      fail(`锁被占用：${rawPath} by ${existing.owner}（剩余 ${left} 分钟）`, 2);
    }
  }
  const payload = { owner, at: Date.now(), mtime: stat ? stat.mtimeMs : 0 };
  writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');
  console.log(`已锁定 ${rawPath} → ${owner}`);
} else if (cmd === 'release') {
  if (!rawPath) fail('用法: node tools/lock.mjs release <path>', 1);
  const target = resolve(ROOT, rawPath);
  const file = lockFileFor(target);
  const existing = readLock(file);
  if (!existing) fail(`没有锁：${rawPath}`, 1);
  let changed = false;
  try {
    changed = statSync(target).mtimeMs > existing.mtime;
  } catch { /* 文件已删除：不算改动 */ }
  unlinkSync(file);
  if (changed) {
    console.error(`WARNING: file changed while locked: ${rawPath}`);
    process.exit(3);
  }
  console.log(`已释放 ${rawPath}`);
} else if (cmd === 'status') {
  let files = [];
  try { files = readdirSync(LOCK_DIR).filter((f) => f.endsWith('.json')); } catch { /* 无锁目录 */ }
  if (!files.length) { console.log('没有锁'); process.exit(0); }
  for (const f of files) {
    const lock = readLock(join(LOCK_DIR, f));
    if (!lock) continue;
    const rel = f.slice(0, -'.json'.length).replace(/_/g, '/');
    let cur = 'missing';
    try { cur = statSync(resolve(ROOT, rel)).mtimeMs; } catch { /* 文件不存在 */ }
    const expired = Date.now() - lock.at > LOCK_TTL_MS ? ' [过期]' : '';
    console.log(`${rel}  owner=${lock.owner}  mtime=${lock.mtime} → ${cur}${expired}`);
  }
} else {
  fail('用法: node tools/lock.mjs <acquire|release|status> [path] [--owner=name]', 1);
}
