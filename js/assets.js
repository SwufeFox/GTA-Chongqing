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
  };
}
