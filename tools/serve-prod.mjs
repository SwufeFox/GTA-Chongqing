/* ============================================================
   tools/serve-prod.mjs — 生产静态服务器
   ------------------------------------------------------------
   和 tools/serve.mjs 的区别：serve.mjs 是开发服务器（禁用缓存，
   改完刷新即生效）；这个是生产服务器：
     · HTML 走协商缓存（ETag + must-revalidate），内容变了才回 304
     · 带内容指纹的静态资源可以长缓存
     · 优先吐 .br / .gz 预压缩文件
     · 目录没有 index.html 时回 404 而不是暴露目录
   ============================================================ */

import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

/** 统一成正斜杠：Windows 上 normalize 会把 / 换成 \，
    而 manifest 里的键是 / 分隔的，不统一就查不到指纹。 */
const unixPath = (p) => p.replace(/\\/g, '/');

const ROOT = join(process.cwd(), 'dist');
const PORT = Number(process.env.PORT || 8080);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
};

/* 预压缩清单：构建时写好的 build-manifest.json */
let manifest = { files: {} };
try {
  manifest = JSON.parse(readFileSync(join(ROOT, 'build-manifest.json'), 'utf8'));
} catch { /* 没有清单就退化成无压缩服务 */ }

const etagOf = (rel) => {
  const entry = manifest.files[rel];
  return entry ? `"${entry.hash}"` : null;
};

/* HTML 与入口脚本必须每次校验；其余长缓存（文件名带哈希的由构建方决定） */
function cacheControl(rel) {
  if (rel === 'index.html') return 'public, max-age=0, must-revalidate';
  if (rel.startsWith('js/') || rel.startsWith('vendor/')) return 'public, max-age=0, must-revalidate';
  return 'public, max-age=86400';
}

createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  let rel = unixPath(normalize(urlPath === '/' ? '/index.html' : urlPath)).replace(/^\/+/, '');
  if (rel.includes('..')) { res.writeHead(403).end(); return; }

  let file = join(ROOT, rel);
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 ' + urlPath);
    return;
  }

  const ext = extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const accept = String(req.headers['accept-encoding'] || '');
  const etag = etagOf(rel);
  const headers = {
    'Content-Type': type,
    'Cache-Control': cacheControl(rel),
    'X-Content-Type-Options': 'nosniff',
  };
  if (etag) headers.ETag = etag;

  /* 客户端已有副本且内容没变：直接 304，不发正文 */
  if (etag && req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers).end();
    return;
  }

  /* 预压缩：按客户端接受的编码挑一个 */
  let served = file;
  if (accept.includes('br') && existsSync(`${file}.br`)) {
    served = `${file}.br`;
    headers['Content-Encoding'] = 'br';
    headers.Vary = 'Accept-Encoding';
  } else if (accept.includes('gzip') && existsSync(`${file}.gz`)) {
    served = `${file}.gz`;
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  const size = statSync(served).size;
  headers['Content-Length'] = String(size);

  if (req.method === 'HEAD') { res.writeHead(200, headers).end(); return; }
  res.writeHead(200, headers);
  createReadStream(served).pipe(res);
}).listen(PORT, '127.0.0.1', () => {
  console.log(`生产服务 http://127.0.0.1:${PORT} (dist/, 预压缩 + ETag)`);
});
