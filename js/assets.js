/* ============================================================
   assets.js — 资产清单（manifest）与 GLTF 注册表
   ------------------------------------------------------------
   · 清单缺失（404 / 解析失败）不抛异常：只警告一次，loaded = 0，
     withFallback 一律回落到程序生成几何。
   · 顶层不 import 任何模块，Node（_nodetest 的 DOM 桩）可直接引用；
     GLTFLoader 只在真正 preload 时动态载入。
   ============================================================ */

const DEFAULT_MANIFEST = 'assets/manifest.json';

/** @type {null | { version:number, models:Record<string,object>, textures:Record<string,object> }} */
let manifest = null;
/** 'idle' | 'loading' | 'ok' | 'missing' */
let manifestState = 'idle';
let loaded = 0;

let warned = false;
function warnOnce(message, err) {
  if (warned) return;
  warned = true;
  const detail = err && err.message ? `: ${err.message}` : '';
  console.warn(`[assets] ${message}${detail}`);
}

/* 已加载完成的模型场景（key → THREE.Object3D）与进行中的加载 */
const sceneCache = Object.create(null);
const scenePending = Object.create(null);
const failedKeys = new Set();

let loaderPromise = null;
function getLoader() {
  if (!loaderPromise) {
    loaderPromise = import('../vendor/loaders/GLTFLoader.js').then((m) => new m.GLTFLoader());
  }
  return loaderPromise;
}

/* ---------------- 清单 ---------------- */

/**
 * 读取资产清单。缺文件 / 坏 JSON / 版本不符都走降级路径，绝不 reject。
 * @param {string} [url]
 * @returns {Promise<object>} 永远是合法结构（可能为空清单）
 */
export async function loadManifest(url = DEFAULT_MANIFEST) {
  if (manifest) return manifest;

  const empty = () => {
    manifest = { version: 1, models: {}, textures: {} };
    loaded = 0;
    manifestState = 'missing';
    return manifest;
  };

  manifestState = 'loading';
  try {
    if (typeof fetch !== 'function') throw new Error('fetch 不可用');
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || typeof data !== 'object' || data.version !== 1) {
      throw new Error('清单版本或结构不合法');
    }
    const models = data.models && typeof data.models === 'object' ? data.models : {};
    const textures = data.textures && typeof data.textures === 'object' ? data.textures : {};
    manifest = { version: 1, models, textures };
    loaded = Object.keys(models).length + Object.keys(textures).length;
    manifestState = 'ok';
    return manifest;
  } catch (err) {
    warnOnce('资产清单不可用，使用程序生成几何', err);
    return empty();
  }
}

/* ---------------- 查询 ---------------- */

function entry(table, key) {
  if (!manifest) return null;
  const e = table === 'models' ? manifest.models[key] : manifest.textures[key];
  if (!e || typeof e.url !== 'string' || !e.url) return null;
  return e;
}

/** @returns {{url:string, scale?:number, lod1?:string}|null} */
export function model(key) {
  const e = entry('models', key);
  return e ? { url: e.url, scale: e.scale ?? 1, lod1: e.lod1 ?? null } : null;
}

/** @returns {{url:string}|null} */
export function tex(key) {
  const e = entry('textures', key);
  return e ? { url: e.url } : null;
}

/* ---------------- 加载 ---------------- */

/**
 * 预加载若干模型 key。清单没有的 key 记为失败，不抛异常。
 * @param {string[]} keys
 * @returns {Promise<{ok:string[], failed:string[]}>}
 */
export async function preload(keys = []) {
  if (!manifest) await loadManifest();
  const list = Array.isArray(keys) ? keys : [];

  await Promise.all(list.map(async (key) => {
    if (sceneCache[key]) return;
    if (scenePending[key]) return scenePending[key];

    const m = model(key);
    if (!m) { failedKeys.add(key); return; }

    scenePending[key] = (async () => {
      try {
        const loader = await getLoader();
        const gltf = await loader.loadAsync(m.url);
        const scene = gltf && gltf.scene ? gltf.scene : null;
        if (!scene) throw new Error('GLB 无 scene');
        sceneCache[key] = scene;
        failedKeys.delete(key);
      } catch (err) {
        failedKeys.add(key);
        warnOnce(`模型 ${key} 加载失败，使用程序生成几何`, err);
      } finally {
        delete scenePending[key];
      }
    })();
    return scenePending[key];
  }));

  const ok = [];
  const failed = [];
  for (const k of list) (sceneCache[k] ? ok : failed).push(k);
  return { ok, failed };
}

/* ---------------- 纹理 ---------------- */

/* 已加载的 THREE.Texture（key → Texture）与失败 key。纹理加载是「有则更好」，
   清单缺项 / 404 / 解码失败都只记失败并保留程序化贴图，绝不抛异常。 */
const textureCache = Object.create(null);
const texturePending = Object.create(null);
const textureFailed = new Set();

/**
 * 预加载若干纹理 key。清单没有的 key 记为失败，不抛异常。
 * @param {string[]} keys
 * @param {any} [renderer] 可选 WebGLRenderer；不给则各向异性固定上限 4
 * @returns {Promise<{ok:string[], failed:string[]}>}
 */
export async function preloadTextures(keys = [], renderer = null) {
  if (!manifest) await loadManifest();
  const list = Array.isArray(keys) ? keys : [];

  let maxAniso = 4;
  if (renderer && renderer.capabilities && typeof renderer.capabilities.getMaxAnisotropy === 'function') {
    maxAniso = Math.min(4, renderer.capabilities.getMaxAnisotropy() || 0) || 1;
  }

  await Promise.all(list.map(async (key) => {
    if (textureCache[key]) return;
    if (texturePending[key]) return texturePending[key];

    const e = entry('textures', key);
    if (!e) {
      textureFailed.add(key);
      warnOnce(`纹理 ${key} 不在清单中，使用程序化贴图`);
      return;
    }

    texturePending[key] = (async () => {
      try {
        const THREE = await import('../vendor/three.module.js');
        const loader = new THREE.TextureLoader();
        const tex = await new Promise((resolve, reject) => {
          loader.load(e.url, resolve, undefined, reject);
        });
        /* 颜色空间按清单条目走：清单里可以写 "colorSpace": "linear"（法线 / 粗糙度），
           缺省仍按 sRGB（albedo）。以前一律 sRGB，一旦有人把法线贴图登记进来就会解错。 */
        const cs = e.colorSpace;
        tex.colorSpace = (cs === 'linear' || cs === 'none' || cs === 'no-color-space')
          ? THREE.NoColorSpace : THREE.SRGBColorSpace;
        /* 清单里的 repeat 只在同一张贴图被所有使用者共享时才有意义；
           城市会在 city.js 里自己按世界米数改 repeat，这里仅作缺省值。 */
        if (Array.isArray(e.repeat) && e.repeat.length === 2) {
          tex.repeat.set(Number(e.repeat[0]) || 1, Number(e.repeat[1]) || 1);
        }
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = maxAniso;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.needsUpdate = true;
        textureCache[key] = tex;
        textureFailed.delete(key);
      } catch (err) {
        textureFailed.add(key);
        warnOnce(`纹理 ${key} 加载失败，使用程序化贴图`, err);
      } finally {
        delete texturePending[key];
      }
    })();
    return texturePending[key];
  }));

  const ok = [];
  const failed = [];
  for (const k of list) (textureCache[k] ? ok : failed).push(k);
  return { ok, failed };
}

/** 已加载的纹理；没有就返回 null（调用方保留程序化贴图）。 */
export function texture(key) {
  return textureCache[key] || null;
}

/** 纹理加载状态（调试 / 启动日志）。 */
export function textureStatus() {
  return { loaded: Object.keys(textureCache), failed: Array.from(textureFailed) };
}

/* ---------------- 使用 ---------------- */

/**
 * 取已加载模型的实例副本；没有可用模型时返回 make() 的程序生成结果。
 * @param {string} key
 * @param {() => any} make
 */
export function withFallback(key, make) {
  const scene = sceneCache[key];
  return scene ? scene.clone(true) : make();
}

/** 运行时资产状态，供调试面板/日志使用。 */
export function assetStatus() {
  return {
    manifestLoaded: manifestState === 'ok',
    version: manifest ? manifest.version : 0,
    loaded,
    models: manifest ? Object.keys(manifest.models).length : 0,
    textures: manifest ? Object.keys(manifest.textures).length : 0,
    cached: Object.keys(sceneCache),
    failed: Array.from(failedKeys),
    texturesCached: Object.keys(textureCache),
    texturesFailed: Array.from(textureFailed),
  };
}
