/* ============================================================
   tools/build.mjs — 生产构建
   ------------------------------------------------------------
   这个项目是纯静态 ES 模块站，没有打包器：产物 = 运行时代码 + 资源。
   构建做四件事：
     1. 把运行时要的文件挑出来（源数据、自检脚本、node_modules 都不进产物）
     2. 给 JS / CSS 生成内容指纹文件名，并把模块之间的引用一起改写
     3. 预压缩文本资源（.js/.json/.css/.html），服务端直接吐 .gz / .br
     4. 写 build-manifest.json，记录每个文件的内容指纹与大小
   产物在 dist/，用 tools/serve-prod.mjs 起服务。

   为什么必须要指纹：浏览器把 ES 模块图按 URL 缓存，
   「must-revalidate」只管 HTTP 缓存，模块图本身在一次页面会话里
   不会因为服务器换了内容而失效 —— 改完代码刷新页面仍跑旧模块。
   文件名带内容指纹后，URL 一变，模块图必然重建。
   ============================================================ */

import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { gzipSync, brotliCompressSync, constants } from 'node:zlib';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'dist');

/** 进产物的目录：运行时代码 + vendored three + 资源 */
const INCLUDE_DIRS = ['js', 'vendor', 'assets'];
/** 进产物的根文件 */
const INCLUDE_FILES = ['index.html', 'styles.css'];
/** 明确排除：自检脚本不进产物 */
const EXCLUDE = [/^_.*\.mjs$/];
/** 可压缩的文本类型 */
const COMPRESSIBLE = new Set(['.js', '.mjs', '.json', '.css', '.html', '.map', '.svg']);
const MIN_GZIP = 1024;
/** 要加指纹的扩展名（模块与样式） */
const FINGERPRINTED = new Set(['.js', '.mjs', '.css']);

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full, base));
    else out.push(relative(base, full).split(sep).join('/'));
  }
  return out;
}

/** 收集产物文件清单（相对路径，带 / 分隔） */
async function collect() {
  const files = [];
  for (const dir of INCLUDE_DIRS) {
    const full = join(ROOT, dir);
    try {
      await stat(full);
    } catch {
      continue;
    }
    for (const rel of await walk(full)) {
      if (EXCLUDE.some((re) => re.test(rel))) continue;
      files.push(`${dir}/${rel}`);
    }
  }
  for (const file of INCLUDE_FILES) {
    try {
      await stat(join(ROOT, file));
      files.push(file);
    } catch { /* 缺了就跳过 */ }
  }
  return files.sort();
}

/* ------------------------------------------------------------
   引用改写
   ------------------------------------------------------------
   模块之间的引用都是相对路径（./state.js、../vendor/three.module.js），
   加上文件名指纹后要把这些引用一起改成带指纹的路径。
   只改「引号里的相对路径」，其余内容原样保留。
   */
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.\.?\/[^'"]+)\2/g;

/** 把一个相对引用解析成「相对产物根的路径」（不带 ./ 前缀，与清单键一致） */
function resolveSpecifier(fromRel, spec) {
  const dir = dirname(fromRel);
  return relative(ROOT, resolve(ROOT, dir, spec)).split(sep).join('/');
}

/** 引用里的路径可能被写成 ./x.js 或 x.js 或带查询串 */
function splitSpecifier(spec) {
  const clean = spec.split('?')[0].split('#')[0];
  return clean;
}

async function build() {
  const t0 = Date.now();
  const sources = await collect();

  /* ---- 第一遍：算出每个文件的内容指纹与新名字 ---- */
  const contents = new Map();
  const hashed = new Map();      // 源路径 → 产物路径
  const hashByPath = new Map();
  for (const rel of sources) {
    const buf = await readFile(join(ROOT, rel));
    contents.set(rel, buf);
    if (!FINGERPRINTED.has(extOf(rel))) continue;
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 10);
    hashByPath.set(rel, hash);
    const dir = dirname(rel);
    const base = rel.slice(dir === '.' ? 0 : dir.length + 1);
    const dot = base.lastIndexOf('.');
    hashed.set(rel, dir === '.' ? `${base.slice(0, dot)}.${hash}${base.slice(dot)}` : `${dir}/${base.slice(0, dot)}.${hash}${base.slice(dot)}`);
  }

  /* ---- 第二遍：改写引用后写出 ---- */
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  const manifest = { builtAt: new Date().toISOString(), files: {} };
  let rawTotal = 0;
  let gzipTotal = 0;

  for (const rel of sources) {
    const buf = contents.get(rel);
    let out = buf;
    if (FINGERPRINTED.has(extOf(rel))) {
      let text = buf.toString('utf8');
      /* 模块引用改写 */
      text = text.replace(SPECIFIER, (match, prefix, quote, spec) => {
        const clean = splitSpecifier(spec);
        const target = resolveSpecifier(rel, clean);
        const hashedTarget = hashed.get(target);
        if (!hashedTarget) return match;
        /* 引用要保持相对于当前文件的相对形式 */
        const dir = dirname(rel);
        let next = relative(dir === '.' ? '.' : dir, hashedTarget).split(sep).join('/');
        if (!next.startsWith('.')) next = `./${next}`;
        const suffix = spec.slice(clean.length);
        return `${prefix}${quote}${next}${suffix}${quote}`;
      });
      /* CSS 里的 url() 与 HTML 里的引用由 CSS/HTML 各自处理 */
      out = Buffer.from(text, 'utf8');
    }

    const outRel = hashed.get(rel) || rel;
    const dst = join(OUT, outRel);
    await mkdir(dirname(dst), { recursive: true });
    await writeFile(dst, out);

    const hash = createHash('sha256').update(out).digest('hex').slice(0, 16);
    const ext = extOf(rel);
    rawTotal += out.length;

    const entry = { hash, bytes: out.length, source: rel };
    if (COMPRESSIBLE.has(ext) && out.length >= MIN_GZIP) {
      const gz = gzipSync(out, { level: 9 });
      // brotli quality 11 在 19 MB 的地图模块上要几十秒；quality 5 体积只多
      // 不到 3%，构建时间降一个数量级。生产构建不该让人等。
      const br = brotliCompressSync(out, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: out.length },
      });
      // 只在真的省得下体积时才落盘：压缩包比原文还大就没有意义
      if (gz.length < out.length) {
        await writeFile(`${dst}.gz`, gz);
        entry.gzip = gz.length;
        gzipTotal += gz.length;
      }
      if (br.length < out.length) {
        await writeFile(`${dst}.br`, br);
        entry.brotli = br.length;
      }
    }
    manifest.files[outRel] = entry;
    if (outRel !== rel) manifest.files[outRel].source = rel;
  }

  /* ---- HTML：改写样式表与入口脚本的引用 ---- */
  {
    const htmlRel = 'index.html';
    const htmlPath = join(OUT, htmlRel);
    let html = await readFile(htmlPath, 'utf8');
    for (const [src, target] of hashed) {
      /* 样式表与两个入口脚本：引号里的路径直接换成带指纹的路径 */
      if (src === 'styles.css' || src === 'js/main.js' || src === 'js/audio.js') {
        html = html.replaceAll(`"${src}"`, `"${target}"`);
      }
    }
    /* importmap：'three' 是裸模块名，vendor 里的文件用 `from 'three'` 引用。
       它指向的具体文件改名了，映射要跟着换 —— 否则整张 vendor 图都解析失败。
       'three/addons/' 是目录前缀（没有文件被直接引用），保持原样。 */
    for (const [src, target] of hashed) {
      if (src === 'vendor/three.module.js') {
        html = html.replaceAll(`"./${src}"`, `"./${target}"`);
        html = html.replaceAll(`"${src}"`, `"./${target}"`);
      }
    }
    await writeFile(htmlPath, html);
    const out = await readFile(htmlPath);
    manifest.files[htmlRel].bytes = out.length;
    manifest.files[htmlRel].hash = createHash('sha256').update(out).digest('hex').slice(0, 16);
    const gz = gzipSync(out, { level: 9 });
    await writeFile(`${htmlPath}.gz`, gz);
    manifest.files[htmlRel].gzip = gz.length;
    const br = brotliCompressSync(out, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: out.length },
    });
    await writeFile(`${htmlPath}.br`, br);
    manifest.files[htmlRel].brotli = br.length;
  }

  await writeFile(join(OUT, 'build-manifest.json'), JSON.stringify(manifest, null, 2));
  const count = Object.keys(manifest.files).length;
  console.log(`产物 ${count} 个文件 · 原始 ${(rawTotal / 1048576).toFixed(1)} MB`
    + ` · gzip 后 ${(gzipTotal / 1048576).toFixed(1)} MB · 用时 ${Date.now() - t0} ms`);
  console.log(`输出目录 ${OUT}`);
}

function extOf(rel) {
  const dot = rel.lastIndexOf('.');
  return dot < 0 ? '' : rel.slice(dot);
}

build().catch((err) => {
  console.error('构建失败', err);
  process.exit(1);
});
