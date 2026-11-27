/* ============================================================
   economy.js — 枪店、产业与被动收入
   ============================================================
   · 两家固定枪店：走到跟前按 E 打开 #shop，买枪 / 买弹 / 买甲
   · 三处产业：一次性买下，之后 E 收钱；后台按真实时间累积
     （每 60 秒进 daily/24，上限 daily×3，离线也算）
   状态存在 G.assets[id] = { bought, pending, lastTick }，随存档落盘。
   ============================================================ */

import { G } from './state.js';
import { cellToWorld, LANDMARKS } from './mapdata.js';
import { setWeapon, WEAPONS } from './player.js';
import { formatMoney } from './core.js';

/* ============================================================
   价目表
   ============================================================ */

/** 枪店单价：枪械按把、弹药按发、护甲按件 */
export const SHOP = Object.freeze({
  pistol: 300,
  smg: 1200,
  shotgun: 900,
  rifle: 1800,
  sniper: 2600,
  ammoPistol: 1.2,
  ammoSmg: 0.8,
  ammoShotgun: 4,
  ammoRifle: 2.0,
  ammoSniper: 5,
  armor: 250,
});

/** 弹药上限：与街上拾取物完全一致 */
export const AMMO_CEIL = Object.freeze({ pistol: 120, smg: 240, shotgun: 40, rifle: 180, sniper: 20 });

/** 买枪自带的弹匣 */
const STARTER_MAG = { rifle: 90, sniper: 10 };

/** 橱窗货架 */
export const SHOP_ROWS = Object.freeze([
  { key: 'pistol', label: '手枪', sub: '制式手枪', kind: 'weapon', weapon: 'pistol' },
  { key: 'smg', label: '冲锋枪', sub: '连发压制', kind: 'weapon', weapon: 'smg' },
  { key: 'shotgun', label: '霰弹枪', sub: '近距清场', kind: 'weapon', weapon: 'shotgun' },
  { key: 'rifle', label: '步枪', sub: '远距火力', kind: 'weapon', weapon: 'rifle' },
  { key: 'sniper', label: '狙击枪', sub: '两百米一枪', kind: 'weapon', weapon: 'sniper' },
  { key: 'ammoPistol', label: '手枪弹 × 30', sub: '合装', kind: 'ammo', ammo: 'pistol', qty: 30 },
  { key: 'ammoSmg', label: '冲锋枪弹 × 60', sub: '弹匣', kind: 'ammo', ammo: 'smg', qty: 60 },
  { key: 'ammoShotgun', label: '霰弹 × 10', sub: '鹿弹盒', kind: 'ammo', ammo: 'shotgun', qty: 10 },
  { key: 'ammoRifle', label: '步枪弹 × 45', sub: '制式弹匣', kind: 'ammo', ammo: 'rifle', qty: 45 },
  { key: 'ammoSniper', label: '狙击弹 × 5', sub: '精确弹', kind: 'ammo', ammo: 'sniper', qty: 5 },
  { key: 'armor', label: '护甲', sub: '补满 100', kind: 'armor' },
]);

/** 单行总价（弹药按发计价 × 数量） */
export function priceOf(key, qty) {
  const unit = SHOP[key];
  if (unit == null) return Infinity;
  if (key === 'ammoPistol' || key === 'ammoSmg' || key === 'ammoShotgun' || key === 'ammoRifle' || key === 'ammoSniper') {
    const n = Number.isFinite(qty) ? qty : 1;
    return Math.max(1, Math.round(unit * n));
  }
  return unit;
}

/* ============================================================
   固定点位（格子坐标）
   ============================================================ */

/** 两家枪店：与 jobs.js / minimap.js 共用同一份坐标 */
const anchorCell = (id, dx = 0, dy = 0) => {
  const landmark = LANDMARKS.find((l) => l.id === id);
  if (!landmark) throw new Error(`Unknown landmark ${id}`);
  return { cx: landmark.cx + dx, cy: landmark.cy + dy };
};

export const SHOP_POINTS = Object.freeze([
  { id: 'shop-yuzhong', ...anchorCell('market', 1, 0) },
  { id: 'shop-jiangbei', ...anchorCell('depot', 1, 0) },
]);

/** 三处产业：unlock 为解锁所需的 chapterIndex 门槛，unlockLabel 是对应的章节数 */
export const PROPERTIES = Object.freeze([
  { id: 'radio', name: '雾都电台时段', price: 6000, daily: 400, ...anchorCell('radio'), unlock: 2, unlockLabel: '二' },
  { id: 'garage', name: '十八梯修车铺', price: 9000, daily: 600, ...anchorCell('market', -1, 0), unlock: 3, unlockLabel: '三' },
  { id: 'club', name: '雾港俱乐部', price: 12000, daily: 900, ...anchorCell('club'), unlock: 5, unlockLabel: '五' },
]);

/** 世界坐标（模块加载时算一次；cellToWorld 只做算术，不依赖 initMap） */
const SHOP_WORLD = SHOP_POINTS.map((s) => ({ ...s, ...cellToWorld(s.cx, s.cy) }));
const PROP_WORLD = PROPERTIES.map((s) => ({ ...s, ...cellToWorld(s.cx, s.cy) }));

/** 判定半径：枪店 3 m（步行或开车都算），产业 6 m（建筑有大有小） */
const SHOP_REACH = 3;
const PROP_REACH = 6;

/* ============================================================
   产业状态
   ============================================================ */

/** 每秒进账 = daily / 1440（= daily/24 每 60 秒） */
const PER_SECOND = 1 / 1440;

function assetEntry(id) {
  if (!G.assets) G.assets = {};
  let a = G.assets[id];
  if (!a) {
    a = { bought: false, pending: 0, lastTick: 0 };
    G.assets[id] = a;
  }
  if (!Number.isFinite(a.pending)) a.pending = 0;
  if (!Number.isFinite(a.lastTick)) a.lastTick = 0;
  return a;
}

/** 按真实时间结算待收（读了就结算，不需要每帧 tick） */
export function accrueAssets(now = Date.now()) {
  if (!G.assets) return;
  for (const p of PROPERTIES) {
    const a = G.assets[p.id];
    if (!a || !a.bought) continue;
    if (!a.lastTick) { a.lastTick = now; continue; }
    const dt = (now - a.lastTick) / 1000;
    // 系统时钟回拨 / 存档来自未来：把时间戳拉回现在，否则进账会永久停摆
    if (dt < 0) { a.lastTick = now; continue; }
    if (dt <= 0) continue;
    const cap = p.daily * 3;
    a.pending = Math.min(cap, (a.pending || 0) + p.daily * PER_SECOND * dt);
    a.lastTick = now;
  }
}

/** 已买产业每天的总进账 */
export function dailyIncome() {
  let sum = 0;
  for (const p of PROPERTIES) {
    const a = G.assets?.[p.id];
    if (a?.bought) sum += p.daily;
  }
  return sum;
}

/** 净资产：现金 + 已买产业的买价 + 待收 */
export function netWorth(now = Date.now()) {
  accrueAssets(now);
  let sum = G.money || 0;
  for (const p of PROPERTIES) {
    const a = G.assets?.[p.id];
    if (!a?.bought) continue;
    sum += p.price + (a.pending || 0);
  }
  return Math.round(sum);
}

/* ============================================================
   距离判定（每帧 HUD 会问一次，所以不分配对象）
   ============================================================ */

/** 复用缓冲：玩家当前位置 {x, z} */
const _spot = { x: 0, z: 0 };

function playerSpot() {
  const p = G.player;
  if (!p) return null;
  const v = p.inVehicle;
  if (v) { _spot.x = v.x; _spot.z = v.z; } else { _spot.x = p.x; _spot.z = p.z; }
  return _spot;
}

/** 最近的枪店（没有则 null）。枪店点位就在路边，直接按 3 m 圆判定。 */
const _hit = { index: -1, dist: Infinity, spot: null };

export function nearShop() {
  const s = playerSpot();
  _hit.index = -1;
  _hit.dist = Infinity;
  _hit.spot = null;
  if (!s) return null;
  for (let i = 0; i < SHOP_WORLD.length; i++) {
    const w = SHOP_WORLD[i];
    const d = Math.hypot(s.x - w.x, s.z - w.z);
    if (d <= SHOP_REACH && d < _hit.dist) { _hit.index = i; _hit.dist = d; }
  }
  if (_hit.index < 0) return null;
  _hit.spot = SHOP_POINTS[_hit.index];
  return _hit;
}

/* ---------- 产业：点位在地标格子中心，但那在地标建筑里。
   所以判定「离建筑外墙多近」，而不是离中心多远；盒子在第一次用到时
   从城市碰撞索引里认领（地主楼的那一个），之后不再查询。 ---------- */

/** 每个产业的建筑盒子（第一次用到时从碰撞索引认领；认领失败几次就放弃） */
const PROP_BOX = new Array(PROP_WORLD.length).fill(null);
const PROP_BOX_TRIES = new Array(PROP_WORLD.length).fill(0);
const PROP_BOX_MAX_TRIES = 4;

/** 认领每个产业自己的建筑盒子：包含点位中心的那个最大的碰撞体 */
function resolvePropBoxes() {
  if (!G.colliders?.query) return;
  for (let i = 0; i < PROP_WORLD.length; i++) {
    if (PROP_BOX[i] || PROP_BOX_TRIES[i] >= PROP_BOX_MAX_TRIES) continue;
    PROP_BOX_TRIES[i]++;
    const w = PROP_WORLD[i];
    let best = null;
    for (const b of G.colliders.query(w.x, w.z, 16)) {
      if (w.x > b.x - b.hw && w.x < b.x + b.hw && w.z > b.z - b.hd && w.z < b.z + b.hd) {
        if (!best || b.hw * b.hd > best.hw * best.hd) best = b;
      }
    }
    if (best) PROP_BOX[i] = best;
  }
}

/** 点到墙外多远（盒内为 0） */
function outsideDist(b, x, z) {
  const dx = Math.abs(x - b.x) - b.hw;
  const dz = Math.abs(z - b.z) - b.hd;
  if (dx <= 0 && dz <= 0) return 0;
  return Math.hypot(dx > 0 ? dx : 0, dz > 0 ? dz : 0);
}

/** 附近的产业（没有则 null） */
export function nearProperty() {
  const s = playerSpot();
  _hit.index = -1;
  _hit.dist = Infinity;
  _hit.spot = null;
  if (!s) return null;
  resolvePropBoxes();
  for (let i = 0; i < PROP_WORLD.length; i++) {
    const w = PROP_WORLD[i];
    // 建筑盒子还没认领到（碰撞索引未建）→ 退化成中心距离
    const b = PROP_BOX[i];
    const d = b ? outsideDist(b, s.x, s.z) : Math.hypot(s.x - w.x, s.z - w.z) - 8;
    if (d <= PROP_REACH && d < _hit.dist) { _hit.index = i; _hit.dist = d; }
  }
  if (_hit.index < 0) return null;
  _hit.spot = PROPERTIES[_hit.index];
  return _hit;
}

/* ============================================================
   枪店
   ============================================================ */

let uiRefs = null;
let shopReturnMode = 'play';   // 枪店是从哪个模式打开的（通常是 play）
const rowEls = new Map();

function sfx(name, volume) {
  try { G.audio?.sfx?.(name, volume ? { volume } : undefined); } catch { /* 静音环境 */ }
}

function buildShopUI() {
  if (uiRefs) return uiRefs.shop;
  const shop = document.getElementById('shop');
  if (!shop) return null;
  const rows = shop.querySelector('.shop-rows');
  const close = shop.querySelector('[data-shop-close]');
  if (!rows) return null;

  rows.innerHTML = '';
  for (const r of SHOP_ROWS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'shop-row';
    b.dataset.shopKey = r.key;
    if (r.kind === 'ammo') b.dataset.shopQty = String(r.qty);
    const price = priceOf(r.key, r.kind === 'ammo' ? r.qty : 1);
    b.innerHTML = `<span class="sr-name">${r.label}</span>`
      + `<span class="sr-sub">${r.sub}</span>`
      + `<span class="sr-price">${formatMoney(price)}</span>`;
    rows.appendChild(b);
    rowEls.set(r.key, b);
  }

  rows.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-shop-key]');
    if (!btn) return;
    const res = buy(btn.dataset.shopKey, btn.dataset.shopQty ? Number(btn.dataset.shopQty) : undefined);
    if (res.ok) return;
    // 买不成必须有回音：以前点现金不够的货架完全没反应
    if (res.reason === 'money') toast('钱不够', `${formatMoney(res.price)} · 手里 ${formatMoney(res.money)}`);
    else if (res.reason === 'full') toast('已经满了', '');
    else if (res.reason === 'held') toast('已持有', '');
    else if (res.reason === 'no-ammo') toast('缺弹', '先买弹药再买枪');
    else if (res.reason === 'stock') toast('断货', '');
    sfx('ui');
  });
  close?.addEventListener('click', closeShop);
  document.getElementById('shop')?.addEventListener('click', (e) => {
    // 点面板外的暗色背景也能关
    if (e.target.id === 'shop') closeShop();
  });

  uiRefs = { shop, wallet: shop.querySelector('.shop-wallet') };
  return shop;
}

/** 当前这一行为什么买不了（可买时返回 null） */
function rowBlock(r) {
  if (r.kind === 'weapon') {
    if (!WEAPONS[r.weapon]) return '断货';
    const ammo = WEAPONS[r.weapon].ammo;
    const have = ammo ? (G.ammo[ammo] || 0) : 0;
    if (G.player?.weapon === r.weapon && have > 0) return '已持有';
    // 步枪 / 狙击枪买枪自带弹匣，没有弹也能买；其余枪械必须自带弹药
    if (have <= 0 && STARTER_MAG[r.weapon] === undefined) return '缺弹';
  } else if (r.kind === 'ammo') {
    if ((G.ammo[r.ammo] || 0) >= AMMO_CEIL[r.ammo]) return '已满';
  } else if (r.kind === 'armor') {
    if ((G.player?.armor || 0) >= 100) return '已满';
  }
  return null;
}

/** 刷新每一行的价格 / 可买状态 */
export function refreshShop() {
  if (!uiRefs) return;
  const money = G.money || 0;
  if (uiRefs.wallet) uiRefs.wallet.textContent = formatMoney(money);
  for (const r of SHOP_ROWS) {
    const el = rowEls.get(r.key);
    if (!el) continue;
    const price = priceOf(r.key, r.kind === 'ammo' ? r.qty : 1);
    const blocked = rowBlock(r);
    const broke = money < price;
    el.classList.toggle('off', !!blocked || broke);
    el.classList.toggle('broke', !!blocked && broke);
    el.disabled = !!blocked;
    const priceEl = el.querySelector('.sr-price');
    if (priceEl) priceEl.textContent = blocked ? blocked : formatMoney(price);
  }
}

/** 打开枪店（E 键 / 控制台直接调用） */
export function openShop() {
  // 只允许从街上打开：结算 / 简报 / 过场里被调用会把模式机搞坏
  if (G.mode !== 'play') return false;
  buildShopUI();
  if (!uiRefs) return false;
  shopReturnMode = G.mode;
  uiRefs.shop.classList.remove('hidden');
  G.mode = 'shop';
  if (document.pointerLockElement) document.exitPointerLock?.();
  G.audio?.setEngine?.(false);
  refreshShop();
  sfx('ui');
  return true;
}

/** 关闭枪店，回到打开前的模式 */
export function closeShop() {
  if (!uiRefs) return false;
  uiRefs.shop.classList.add('hidden');
  if (G.mode === 'shop') G.mode = shopReturnMode || 'play';
  shopReturnMode = 'play';
  sfx('ui');
  return true;
}

/**
 * 买一件。
 * @param {string} item  SHOP 里的键（pistol / smg / shotgun / rifle / ammoPistol / ammoSmg / ammoShotgun / armor）
 * @param {number} [qty] 弹药买几发；缺省用橱窗里的整包
 * @returns {{ok:boolean, reason?:string, price?:number, money?:number}}
 */
export function buy(item, qty) {
  const unit = SHOP[item];
  if (unit == null) return { ok: false, reason: 'unknown' };

  if (item === 'armor') {
    const p = G.player;
    if (!p) return { ok: false, reason: 'no-player' };
    if ((p.armor || 0) >= 100) return { ok: false, reason: 'full' };
    const price = unit;
    if ((G.money || 0) < price) return { ok: false, reason: 'money', price, money: G.money || 0 };
    G.money -= price;
    p.armor = Math.min(100, (p.armor || 0) + 100);
    sfx('pickup');
    toast('护甲', `护甲 ${Math.round(p.armor)} / 100`);
    refreshShop();
    return { ok: true, price, money: G.money };
  }

  if (item === 'ammoPistol' || item === 'ammoSmg' || item === 'ammoShotgun' || item === 'ammoRifle' || item === 'ammoSniper') {
    const ammo = item === 'ammoPistol' ? 'pistol'
      : item === 'ammoSmg' ? 'smg'
      : item === 'ammoRifle' ? 'rifle'
      : item === 'ammoSniper' ? 'sniper' : 'shotgun';
    const pack = item === 'ammoPistol' ? 30
      : item === 'ammoSmg' ? 60
      : item === 'ammoRifle' ? 45
      : item === 'ammoSniper' ? 5 : 10;
    const requested = Number.isFinite(qty) ? Math.max(1, Math.round(qty)) : pack;
    const room = AMMO_CEIL[ammo] - (G.ammo[ammo] || 0);
    if (room <= 0) return { ok: false, reason: 'full' };
    // 只卖装得下的部分，按实际发数收钱：不能收 30 发却只给 5 发
    const n = Math.min(requested, room);
    const price = priceOf(item, n);
    if ((G.money || 0) < price) return { ok: false, reason: 'money', price, money: G.money || 0 };
    G.money -= price;
    G.ammo[ammo] = Math.min(AMMO_CEIL[ammo], (G.ammo[ammo] || 0) + n);
    sfx('pickup');
    const label = ammo === 'pistol' ? '手枪' : ammo === 'smg' ? '冲锋枪' : ammo === 'rifle' ? '步枪' : ammo === 'sniper' ? '狙击' : '霰弹';
    toast(item === 'ammoShotgun' ? '霰弹' : item === 'ammoRifle' ? '步枪弹' : item === 'ammoSniper' ? '狙击弹' : '弹药', `${label} ${G.ammo[ammo]} 发`);
    refreshShop();
    return { ok: true, price, money: G.money, ammo: G.ammo[ammo] };
  }

  // 枪械
  const w = WEAPONS[item];
  if (!w) return { ok: false, reason: 'stock' };
  const have = w.ammo ? (G.ammo[w.ammo] || 0) : 0;
  // 手上就是这把且还有弹 → 不必再买；打空了按下面的 STARTER_MAG 补
  if (G.player?.weapon === item && have > 0) return { ok: false, reason: 'held' };
  // 步枪 / 狙击枪没有别的补弹来源，买枪自带一个弹匣
  const starter = STARTER_MAG[item];
  if (w.ammo && have <= 0 && starter === undefined) return { ok: false, reason: 'no-ammo' };
  const price = unit;
  if ((G.money || 0) < price) return { ok: false, reason: 'money', price, money: G.money || 0 };
  G.money -= price;
  if (starter !== undefined) {
    const key = w.ammo;
    if (G.ammo[key] === undefined) G.ammo[key] = 0;
    G.ammo[key] = Math.max(G.ammo[key], Math.min(AMMO_CEIL[key], starter));
  }
  if (G.player) setWeapon(G.player, item);
  sfx('pickup');
  toast(w.name, `已装备 · ${formatMoney(price)}`);
  refreshShop();
  return { ok: true, price, money: G.money, weapon: G.player?.weapon, ammo: w.ammo ? G.ammo[w.ammo] : undefined };
}

/* ============================================================
   产业
   ============================================================ */

function toast(text, sub = '') {
  G.showToast?.(text, sub);
}

function buyProperty(p, now) {
  if (G.chapterIndex < p.unlock) {
    toast(p.name, `剧情到第 ${p.unlockLabel} 单后开放`);
    sfx('ui');
    return false;
  }
  if ((G.money || 0) < p.price) {
    toast(p.name, `要 ${formatMoney(p.price)}，手里只有 ${formatMoney(G.money || 0)}`);
    sfx('ui');
    return false;
  }
  G.money -= p.price;
  const a = assetEntry(p.id);
  a.bought = true;
  a.pending = 0;
  a.lastTick = now;
  sfx('mission_pass');
  toast(`买下 ${p.name}`, `每天进账 ${formatMoney(p.daily)}`);
  saveSoon();
  return true;
}

function collectProperty(p, a, now) {
  accrueAssets(now);
  const got = Math.floor(Math.min(a.pending || 0, p.daily * 3));
  if (got <= 0) {
    toast(p.name, a.pending > 0 ? '还没到账，攒一攒再来' : '暂时没有进账');
    sfx('ui');
    return 0;
  }
  // 保留不足一块的零头，避免每次收钱都抹掉几分钱
  a.pending = Math.max(0, (a.pending || 0) - got);
  a.lastTick = now;
  G.money = (G.money || 0) + got;
  sfx('pickup');
  toast(p.name, `+ ${formatMoney(got)}`);
  saveSoon();
  return got;
}

/* ============================================================
   存档节流：产业买卖是重要节点，买了/收了就落盘
   ============================================================ */

let saveHook = null;
/** main.js 启动时注入 saveGame（避免 economy ↔ save 的重复引用） */
export function setSaveHook(fn) {
  saveHook = typeof fn === 'function' ? fn : null;
}
function saveSoon() {
  try { saveHook?.(); } catch { /* 存档失败不影响游戏 */ }
}

/* ============================================================
   E 键分发 / HUD 提示
   ============================================================ */

/**
 * 按 E 时先看枪店与产业；命中返回 true（消费这次按键）。
 */
export function tryEconomyInteract() {
  const shop = nearShop();
  if (shop) { return openShop(); }

  const prop = nearProperty();
  if (prop) {
    const now = Date.now();
    const a = assetEntry(prop.spot.id);
    if (a.bought) collectProperty(prop.spot, a, now);
    else buyProperty(prop.spot, now);
    return true;
  }
  return false;
}

/**
 * 站在店门口 / 产业门口时给 HUD 目标条用的文案（没有则 null）。
 */
export function nearbyEconomyHint() {
  const shop = nearShop();
  if (shop) return '按 E 进枪店';
  const prop = nearProperty();
  if (prop) {
    const a = assetEntry(prop.spot.id);
    if (a.bought) {
      accrueAssets();
      return `${prop.spot.name} · 待收 ${formatMoney(Math.floor(a.pending || 0))}　按 E 收钱`;
    }
    if (G.chapterIndex < prop.spot.unlock) return `${prop.spot.name} · 第 ${prop.spot.unlockLabel} 单后开放`;
    return `${prop.spot.name} · ${formatMoney(prop.spot.price)}　按 E 买下（日入 ${formatMoney(prop.spot.daily)}）`;
  }
  return null;
}

/* ============================================================
   初始化
   ============================================================ */

/** main.js buildWorld 末尾调用一次：建面板、注入存档钩子、结算一次待收 */
export function initEconomy(saveFn) {
  if (typeof saveFn === 'function') setSaveHook(saveFn);
  buildShopUI();
  accrueAssets();
}
