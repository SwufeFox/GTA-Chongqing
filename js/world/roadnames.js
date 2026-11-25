/* ============================================================
   roadnames.js — 街道命名（纯函数，不依赖 DOM / 全局 G）
   输入：roadnet 的节点与路段 + buildMap() 的 district 数组
   输出：按长度降序的街名列表，供全图 / 雷达绘制

   命名思路（重庆风格）：
   先按路段中点所在区域的属性判定风格（老城 / 工业 / 商圈 / 滨江 / 山脊），
   再从该风格的词库里用「路段 id」的确定性哈希取「词干 + 街路后缀」，
   重名时依次加方位字（东/西/南/北）与序数（二/三/四）去重。
   ============================================================ */

import { DISTRICTS, worldToCell, CELL_WATER, MAP_W } from '../mapdata.js';

/** 各风格的后缀候选（≥6 个，都是重庆常见的通名） */
const KINDS = {
  oldtown: ['街', '正街', '巷', '路', '横街', '梯', '坝街'],
  industrial: ['大道', '路', '街', '支路', '正街', '工业大道', '横街'],
  commerce: ['路', '大道', '南路', '北路', '街', '广场路', '步行街'],
  river: ['路', '大道', '正街', '支路', '街', '堤路', '东路'],
  ridge: ['路', '坡道', '支路', '岭道', '崖路', '栈道', '径'],
  generic: ['路', '街', '大道', '支路', '正街', '巷', '横街'],
};

/** 各风格的词干（不含通名，拼起来才是完整街名） */
const STEMS = {
  oldtown: ['中山', '棉花', '上清寺', '打铜', '白象', '石板坡', '下浩', '磁器口', '临江门', '千厮门', '储奇门', '十八'],
  industrial: ['鹅公岩', '九龙', '滩子口', '黄桷坪', '茄子溪', '伏牛溪', '杨家坪', '铜元局', '大渡口', '重钢'],
  commerce: ['建新', '民族', '青年', '民权', '邹容', '八一', '民生', '新华', '正阳', '凯旋', '较场口', '大坪'],
  river: ['南滨', '北滨', '九滨', '沙滨', '嘉陵', '长江', '海棠溪', '玄坛庙', '铜锣峡', '寸滩'],
  ridge: ['南山', '涂山', '黄桷', '老君', '一棵树', '凉风垭', '文峰', '狮岭', '弹子石', '龙脊'],
  generic: ['雾都', '山城', '两江', '临华', '嘉华', '菜园坝', '观音岩', '化龙桥', '石桥铺', '渝州'],
};

const AXIS_WORD = { x: ['东', '西'], z: ['南', '北'] };
const NUMERALS = ['二', '三', '四', '五', '六', '七', '八', '九'];

/** FNV-1a（32 位）——同输入必得同输出 */
function hash32(str, seed = 2166136261) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** 判定风格：区域属性优先，其次看路段是否贴着江面 */
function styleFor(district, nearWater) {
  if (!district) return nearWater ? 'river' : 'generic';
  if (district.oldtown) return 'oldtown';
  if (district.industrial) return 'industrial';
  if (district.docks || nearWater) return 'river';
  if (district.dense || (district.glassy ?? 0) >= 0.6 || (district.hMax ?? 0) >= 60) return 'commerce';
  if (district.slope) return 'ridge';
  return 'generic';
}

/** 中点周围 2 格内是否有水面 */
function waterNear(cells, cx, cy) {
  if (!cells) return false;
  const R = 2;
  for (let dy = -R; dy <= R; dy++) {
    const y = cy + dy;
    if (y < 0) continue;
    for (let dx = -R; dx <= R; dx++) {
      const x = cx + dx;
      if (x < 0 || x >= MAP_W) continue;
      if (cells[y * MAP_W + x] === CELL_WATER) return true;
    }
  }
  return false;
}

/**
 * 生成街名。
 * @param {{nodes:Array, segments:Array}} net G.roadnet
 * @param {{dist:Int8Array, cells?:Uint8Array}} map G.map
 * @returns {Array<{ax:number, az:number, bx:number, bz:number, name:string, length:number, axis:string}>}
 */
export function buildRoadNames(net, map) {
  if (!net || !Array.isArray(net.nodes) || !Array.isArray(net.segments)) return [];
  const dist = map?.dist;
  const cells = map?.cells;

  const byId = new Map();
  for (const n of net.nodes) byId.set(n.id, n);

  const used = new Set();
  const out = [];

  /* 先按长度降序，保证长街先拿好名字、截断也只砍短街 */
  const segs = net.segments
    .filter((s) => s && s.length >= 120)
    .slice()
    .sort((a, b) => b.length - a.length);

  for (const seg of segs) {
    if (out.length >= 120) break;
    const a = byId.get(seg.from);
    const b = byId.get(seg.to);
    if (!a || !b) continue;

    const mx = (a.x + b.x) / 2;
    const mz = (a.z + b.z) / 2;
    const cell = worldToCell(mx, mz);
    const di = dist && dist[cell.cy * MAP_W + cell.cx];
    const district = di != null && di >= 0 ? DISTRICTS[di] : null;
    const style = styleFor(district, waterNear(cells, cell.cx, cell.cy));

    const stems = STEMS[style] || STEMS.generic;
    const kinds = KINDS[style] || KINDS.generic;

    const h1 = hash32(`${style}:stem:${seg.id}`);
    const h2 = hash32(`${style}:kind:${seg.id}`, 0x9e3779b1);
    const stem = stems[h1 % stems.length];
    const kind = kinds[h2 % kinds.length];
    const base = stem + kind;

    let name = base;
    if (used.has(name)) {
      const axisPair = AXIS_WORD[seg.axis] || AXIS_WORD.x;
      const dir = axisPair[(h1 >>> 8) & 1];
      name = stem + dir + kind;
      if (used.has(name)) {
        /* 加序数：中山二路 / 中山三路… */
        for (let i = 0; i < NUMERALS.length && used.has(name); i++) {
          name = stem + NUMERALS[i] + kind;
        }
        /* 极端兜底：编号支线，保证唯一 */
        if (used.has(name)) name = `${base}支线${seg.id}`;
      }
    }
    used.add(name);

    out.push({
      ax: a.x, az: a.z,
      bx: b.x, bz: b.z,
      name,
      length: seg.length,
      axis: seg.axis,
    });
  }

  return out;
}
