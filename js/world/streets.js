/* ============================================================
   streets.js — 街道剖面常量（唯一真源）
   沥青宽度 / 人行道宽度 / 路缘高 / 抬升量都在这里定义，
   城市几何（city.js）与查询（state.js）必须读取同一组数值，
   否则角色会浮空或陷进路面。
   ============================================================ */

/** 沥青路面宽度（米）——与 city.js 现状一致 */
export const ROAD_W = 12;

/** 人行道宽度（米） */
export const WALK_W = 4.5;

/** 路缘石高度（米） */
export const CURB_H = 0.13;

/** 沥青面相对地表网格的抬升（米） */
export const ASPHALT_LIFT = 0.02;

/** 人行道相对地表网格的抬升（米） */
export const WALK_LIFT = 0.10;

/** 沥青半宽（米） */
export const ASPHALT_HALF = ROAD_W / 2;

/** 车道中心偏移（米）= 5/24 路宽 = 2.5 */
export const LANE_OFFSET = ROAD_W * (5 / 24);

/** 路边停车带中心偏移（米）= 13/30 路宽 = 5.2 */
export const PARK_OFFSET = ROAD_W * (13 / 30);

/** 画质档位（由 main.js 写入，渲染模块读取） */
export const QUALITY = { level: 'high' };
