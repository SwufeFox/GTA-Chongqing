/**
 * terrain-sculpt.mjs — 山城地形雕刻（导入后、构建前运行）
 *
 * 为什么需要这一步：
 *   SRTM 在 30 m 栅格上只给出「圆缓的山包」。重庆的真实可读性来自另一种结构——
 *   · 沿江的**崖壁与台地**：滨江路一侧是几米到几十米的直崖，崖上是台地
 *   · 台地上的**平场**：房子与街道坐落在削平的地块上，而不是斜坡上
 *   · **梯坎**：台地之间的台阶式连接（数据里完全没有）
 *   · 山脊**陡坡度**：南山一带坡度接近 30–40°，不是缓丘
 *   直接渲染 SRTM = 一片浑圆的绿馒头，无论怎么调色都不像重庆。
 *
 * 做法全部在高度场上完成，因此渲染网格与 `terrainHeightAt` 自动保持一致
 * （两边读同一份 `map.height`，且都用 2×2 子格切分）。
 *
 * 用法（由 tools/import_real_map.mjs 在道路分级之前调用）：
 *   import { sculptTerrain } from './terrain-sculpt.mjs';
 *   sculptTerrain({ heights, cells, road, water, district, width, height, cell, seed });
 */
import { makeRng } from '../js/core.js';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;

/** 3×3 均值（一次），用于把台地边缘磨圆，避免出现明显的栅格棱。 */
function smoothPass(src, dst, width, height, mask) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!mask[i]) { dst[i] = src[i]; continue; }
      let sum = 0, n = 0;
      for (let j = -1; j <= 1; j++) {
        const yy = y + j;
        if (yy < 0 || yy >= height) continue;
        for (let k = -1; k <= 1; k++) {
          const xx = x + k;
          if (xx < 0 || xx >= width) continue;
          sum += src[yy * width + xx];
          n++;
        }
      }
      dst[i] = n ? sum / n : src[i];
    }
  }
}

/**
 * 地形雕刻主函数，原地修改 `heights`。
 * @param {object} o
 * @param {Float32Array} o.heights 高度场（已减基准面）
 * @param {Uint8Array} o.cells 0=水 1=陆 2=桥
 * @param {Uint8Array} o.road 道路掩码
 * @param {Int16Array} o.district 区域索引
 * @param {(i:number)=>string|null} o.districtIdOf 取区域 id（用于分区参数）
 * @param {number} o.width
 * @param {number} o.height
 * @param {number} o.cell 30
 * @param {number} [o.seed]
 * @returns {{ terraces:number, cliffs:number, benches:number, ridges:number }}
 */
export function sculptTerrain(o) {
  const { heights, cells, road, width, height, cell = 30 } = o;
  const count = width * height;
  const rng = makeRng(o.seed === undefined ? 0x5c1b7f : o.seed);
  const land = new Uint8Array(count);
  for (let i = 0; i < count; i++) land[i] = cells[i] === 1 ? 1 : 0;

  const idAt = (i) => (typeof o.districtIdOf === 'function' ? o.districtIdOf(i) : null);
  const isHillDistrict = (id) => id === 'nanshan';
  const isCoreDistrict = (id) => id === 'yuzhong' || id === 'jiefangbei' || id === 'guanyinqiao';

  const stats = { terraces: 0, cliffs: 0, benches: 0, ridges: 0 };

  /* 桥面与桥头引道必须保持雕刻前的相对高程：桥面是独立于地面的构筑物，
     雕刻只会把两侧地面抬或压，从而在桥头撕出几十米落差。 */
  /* 桥格 + 两侧 2 格一起冻结。
     只冻结桥格时，邻格的雕刻会把桥头撕出 30–39 m 落差（实测），
     导入器的分级循环修不回来（它跳过桥格与不同图层的邻格）。
     2 格带宽足够覆盖桥台，又不会冻结整片地面。 */
  const bridgeKeep = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (cells[i] !== 2) continue;
    const x = i % width, y = (i / width) | 0;
    for (let j = -2; j <= 2; j++) {
      for (let k = -2; k <= 2; k++) {
        const yy = y + j, xx = x + k;
        if (yy < 0 || xx < 0 || yy >= height || xx >= width) continue;
        bridgeKeep[yy * width + xx] = 1;
      }
    }
  }
  const preSculpt = new Float32Array(heights);

  /* ------------------------------------------------------------
     1. 江岸崖壁：把「靠水且高出水面 X 米」的陆地格压成崖壁顶部。
        SRTM 会把江岸画成缓坡（30 m 一格只能给平均高程），
        真实重庆是「一条路 + 一道崖」。
     ------------------------------------------------------------ */
  const nearWater = new Uint8Array(count);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (cells[i] !== 1) continue;
      let touches = false;
      for (let j = -2; j <= 2 && !touches; j++) {
        for (let k = -2; k <= 2; k++) {
          const yy = y + j, xx = x + k;
          if (yy < 0 || xx < 0 || yy >= height || xx >= width) continue;
          if (cells[yy * width + xx] === 0) { touches = true; break; }
        }
      }
      if (touches) nearWater[i] = 1;
    }
  }

  /* 崖顶抬升：离水 2 格内、高度在 0.5–22 m 的岸坡抬到 12–34 m，
     形成「滨江路抬头上看是崖」的关系。只抬不压，避免把码头压到水下。 */
  const cliffTop = new Float32Array(count);
  cliffTop.set(heights);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (!land[i] || !nearWater[i] || road[i]) continue;
      const h = heights[i];
      if (h < 0.6 || h > 24) continue;
      // 越靠江面越接近水面，向内抬升：用「离水距离」的粗估——检查 1..3 格
      let dist = 3;
      for (let r = 1; r <= 3; r++) {
        let found = false;
        for (let j = -r; j <= r && !found; j++) {
          for (let k = -r; k <= r; k++) {
            const yy = y + j, xx = x + k;
            if (yy < 0 || xx < 0 || yy >= height || xx >= width) continue;
            if (cells[yy * width + xx] === 0) { found = true; break; }
          }
        }
        if (found) { dist = r; break; }
      }
      const rise = 15 - dist * 4;              // 1 格 → 11 m，3 格 → 3 m
      cliffTop[i] = Math.max(h, Math.min(30, h + rise));
      stats.cliffs++;
    }
  }
  heights.set(cliffTop);

  /* ------------------------------------------------------------
     2. 台地：城区里的地块要「平」，而不是贴着山坡斜下去。
        按 5×5 格（150 m）为一块，算出块内中位高程，
        把非道路、非崖壁的陆地格向中位高程压（台地边缘保留 18% 原坡度做过渡）。
     ------------------------------------------------------------ */
  const flat = new Uint8Array(count);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!land[i] || road[i] || nearWater[i]) continue;
      if (isHillDistrict(idAt(i))) continue;      // 山地保留自然坡
      flat[i] = 1;
    }
  }
  const block = 5;
  const blockVals = [];
  for (let by = 0; by < height; by += block) {
    for (let bx = 0; bx < width; bx += block) {
      blockVals.length = 0;
      for (let j = 0; j < block; j++) {
        for (let k = 0; k < block; k++) {
          const y = by + j, x = bx + k;
          if (y >= height || x >= width) continue;
          const i = y * width + x;
          if (flat[i]) blockVals.push(heights[i]);
        }
      }
      if (blockVals.length < 8) continue;
      blockVals.sort((a, b) => a - b);
      const median = blockVals[blockVals.length >> 1];
      // 城区台地压平力度：核心区更强
      let pull = 0.55;
      for (let j = 0; j < block; j++) {
        for (let k = 0; k < block; k++) {
          const y = by + j, x = bx + k;
          if (y >= height || x >= width) continue;
          const i = y * width + x;
          if (!flat[i]) continue;
          const id = idAt(i);
          // 城区「轻压」而不是「削平」：整片压到中位会把重庆拍成一张台地，
          // 保留 65–78% 的本地坡度起伏，只把建筑地块整理得更规整。
          if (isCoreDistrict(id)) pull = 0.34;
          else if (isHillDistrict(id)) pull = 0.0;
          else pull = 0.22;
          // 只压「比中位高太多」的部分：低洼不动，避免填出平台浮在坡上
          const h = heights[i];
          // 只整理明显凸起的台地（>5 m），轻微起伏原样保留：
          // 过度压平会把每一格都拉向中位，路口四角高差被抹乱，AI 会偏出车道。
          if (h > median + 5) heights[i] = lerp(h, median + 3.5, pull);
          else if (h < median - 5) heights[i] = lerp(h, median - 3.5, pull * 0.4);
          stats.terraces++;
        }
      }
    }
  }

  /* ------------------------------------------------------------
     3. 台地衔接的梯坎：相邻台地之间若高差 > 3.5 m，
        在中间插一级缓冲，形成「折线断面」而不是 45° 斜面。
        只在整块台地边界上做，且不动道路。
     ------------------------------------------------------------ */
  const benchSrc = new Float32Array(heights);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (!land[i] || road[i]) continue;
      const h = benchSrc[i];
      const right = benchSrc[i + 1], down = benchSrc[i + width];
      if (cells[i + 1] !== 1 || cells[i + width] !== 1) continue;
      const step = Math.max(Math.abs(h - right), Math.abs(h - down));
      if (step < 3.5 || step > 12) continue;
      // 台阶：把低的一侧抬到「高侧 - 2.6 m」，形成可见的路肩
      const hi = Math.max(h, right, down);
      heights[i] = lerp(h, Math.min(hi, h + 2.6), 0.5);
      stats.benches++;
    }
  }

  /* ------------------------------------------------------------
     4. 山脊陡坡：南山一带 SRTM 过于圆缓。
        对山地分区做「坡度增强」——离中位高程越高越陡。
     ------------------------------------------------------------ */
  const ridgeSrc = new Float32Array(heights);
  const hillMask = new Uint8Array(count);
  let hillSum = 0, hillN = 0;
  for (let i = 0; i < count; i++) {
    if (cells[i] !== 1) continue;
    if (!isHillDistrict(idAt(i))) continue;
    hillMask[i] = 1;
    hillSum += heights[i];
    hillN++;
  }
  if (hillN > 100) {
    const hillMean = hillSum / hillN;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        if (!hillMask[i] || road[i]) continue;
        const lap = (ridgeSrc[i - 1] + ridgeSrc[i + 1] + ridgeSrc[i - width] + ridgeSrc[i + width]) / 4;
        const d = ridgeSrc[i] - lap;
        // 凸起更凸、凹陷更凹：脊线更锋利，谷底更低
        heights[i] = clamp(ridgeSrc[i] + d * 0.55 + (ridgeSrc[i] - hillMean) * 0.06, 0, 620);
        stats.ridges++;
      }
    }
  }

  /* ------------------------------------------------------------
     4.5 台地边缘倒角：台地压平与梯坎会在格边留下 1.5–3 m 的硬台阶，
        两轮 3×3 均值只能抹到 1 m 内。这里先对「与邻格高差 > 1.2 m」的格
        做一次定向软化，把台阶摊成 2–3 格宽的斜面，车不会骑出路缘侧倾。
     ------------------------------------------------------------ */
  {
    const before = new Float32Array(heights);
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        if (cells[i] !== 1 || road[i] || bridgeKeep[i]) continue;
        const h = before[i];
        let maxDiff = 0, sum = 0, n = 0;
        for (const j of [i - 1, i + 1, i - width, i + width]) {
          if (cells[j] !== 1) continue;
          const d = Math.abs(before[j] - h);
          if (d > maxDiff) maxDiff = d;
          sum += before[j]; n++;
        }
        if (maxDiff < 1.05 || n === 0) continue;
        // 向邻域均值靠 55%，台阶两侧各摊一格
        heights[i] = lerp(h, sum / n, 0.585);
      }
    }
  }

  /* ------------------------------------------------------------
     5. 磨圆：两次 3×3 均值，只作用于陆地非道路格。
        台地与崖壁的边缘留 1 格过渡，否则渲染会出现明显的折线棱。
     ------------------------------------------------------------ */
  const tmp = new Float32Array(count);
  const smoothMask = new Uint8Array(count);
  for (let i = 0; i < count; i++) smoothMask[i] = cells[i] === 1 && !road[i] ? 1 : 0;
  smoothPass(heights, tmp, width, height, smoothMask);
  heights.set(tmp);

  /* ------------------------------------------------------------
     6. 道路回归：雕刻后道路格必须是「两侧地面的中位」，否则路面会陷进台地。
        取该道路格 3×3 邻域内陆地非道路格的中位高度，再给 +0.4 m 的余量。
     ------------------------------------------------------------ */
  const roadFix = new Float32Array(heights);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!road[i]) continue;
      const vals = [];
      for (let j = -1; j <= 1; j++) {
        for (let k = -1; k <= 1; k++) {
          const yy = y + j, xx = x + k;
          if (yy < 0 || xx < 0 || yy >= height || xx >= width) continue;
          const ii = yy * width + xx;
          if (cells[ii] !== 1 || road[ii]) continue;
          vals.push(heights[ii]);
        }
      }
      if (!vals.length) continue;
      /* 路面高度取邻域**均值**而不是中位：中位会从一排邻格里挑一个，
         在长坡上等价于把路面量化到相邻格的高度，形成 1–3 m 的台阶
         （实测 kerbRoll 5.4°、AI 偏出车道 6.5 m）。均值保持连续。 */
      let sum = 0;
      for (const v of vals) sum += v;
      roadFix[i] = Math.max(0, sum / vals.length);
    }
  }
  for (let i = 0; i < count; i++) if (road[i]) heights[i] = roadFix[i];

  /* 桥面：保持 preSculpt 的原始高度。
     邻接道路格在雕刻后可能被抬高/压低几十米，但那不该由桥面去迁就 ——
     导入器在此之后会跑「桥面纵坡 + 桥头引道」两段松弛，
     它的做法是让引道去贴桥面，而不是反过来。这里只把桥格复原即可。 */
  for (let i = 0; i < count; i++) if (bridgeKeep[i]) heights[i] = preSculpt[i];

  void rng;
  void cell;
  void rng;
  return stats;
}
