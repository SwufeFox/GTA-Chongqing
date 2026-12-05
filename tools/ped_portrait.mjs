/* ============================================================
   tools/ped_portrait.mjs — 人物取景工具
   ------------------------------------------------------------
   把 NPC 摆到镜头前拍指定角度，用来对比人物形体改动前后的效果。
   截图由调用方（浏览器）完成；本脚本负责算出该站哪里、朝哪看。

   用法：node tools/ped_portrait.mjs [port]
   输出 JSON：{ target, camera, yaw, pitch, dist }
   ============================================================ */

import { PED_SPECS } from './../js/render/ped-catalog.js';

/* 人体解剖基准（身高 1.78 m 的人），与 js/npc.js 的 PED_METRICS 同源 */
export const ANATOMY = {
  height: 1.78,
  crown: 1.782,
  eye: 1.672,
  chin: 1.545,
  shoulder: 1.402,
  /* 肩宽：人体实测约 0.23 × 身高 */
  shoulderWidthRatio: 0.23,
  /* 头高约 1/7.5 身高 */
  headHeightRatio: 1 / 7.5,
};

export function anatomyFor(height) {
  const k = height / ANATOMY.height;
  return {
    height,
    crown: ANATOMY.crown * k,
    eye: ANATOMY.eye * k,
    chin: ANATOMY.chin * k,
    shoulder: ANATOMY.shoulder * k,
    shoulderHalfWidth: (height * ANATOMY.shoulderWidthRatio) / 2,
    headHeight: height * ANATOMY.headHeightRatio,
  };
}

/* 一个人站在原点、面向 +Z 时，各个部位的局部坐标（按身高归一）。 */
export const LANDMARKS = {
  crown: [0, 1.0, 0],
  eye: [0, 0.939, 0.045],
  chin: [0, 0.868, 0.035],
  shoulderLine: [0, 0.788, 0],
  shoulderTip: [0.115, 0.775, 0],
  chest: [0, 0.72, 0.02],
  waist: [0, 0.60, 0],
  hip: [0, 0.53, 0],
  knee: [0, 0.28, 0.012],
  ankle: [0, 0.045, 0],
  toe: [0, 0.008, 0.09],
  elbow: [0.125, 0.60, 0.01],
  wrist: [0.135, 0.46, 0.02],
  hand: [0.14, 0.42, 0.025],
};

/** 取景解：把人放在 camera 前 dist 米，面朝 camera。 */
export function framing(view = 'front', dist = 1.6) {
  const yawByView = { front: 0, side: Math.PI / 2, back: Math.PI, threeQuarter: Math.PI * 0.32 };
  return {
    view,
    yaw: yawByView[view] ?? 0,
    pitch: 0.03,
    dist,
    /* 相机高度对准胸腔偏上，构图更接近人像 */
    height: 1.15,
  };
}

/* CLI：打印一份参考解剖表，方便对照 */
if (process.argv[1] && process.argv[1].includes('ped_portrait')) {
  const h = PED_SPECS[0]?.heightM ?? 1.78;
  console.log('== 人体解剖参考 (H = ' + h.toFixed(3) + ' m) ==\n');
  const a = anatomyFor(h);
  for (const [k, v] of Object.entries(a)) {
    console.log('  ' + k.padEnd(20) + (typeof v === 'number' ? v.toFixed(4) : v));
  }
  console.log('\n== 局部地标（身高归一，面向 +Z）==');
  for (const [k, v] of Object.entries(LANDMARKS)) {
    console.log('  ' + k.padEnd(16) + v.map((x) => x.toFixed(3)).join('  '));
  }
  console.log('\n== 取景 ==');
  for (const v of ['front', 'side', 'threeQuarter']) {
    const f = framing(v);
    console.log('  ' + v.padEnd(14) + 'yaw ' + f.yaw.toFixed(2) + '  pitch ' + f.pitch + '  dist ' + f.dist);
  }
}
