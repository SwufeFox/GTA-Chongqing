import { bridge } from './storybridge.js';

const point = (x, z) => ({ x, z });
const handoff = point(-406, 711);

export const hotMoney = {
  arrival: point(-593, 3410),
  front: point(-594, 3428),
  side: point(-630, 3457),
  cargo: point(-586, 3460),
  guards: [point(-600, 3432), point(-588, 3432)],
  drop: handoff,
  dropRoad: point(-485.38, 713.91),
  dropWalk: [point(-484, 714), point(-468, 715), point(-438, 715), point(-436, 709.3), point(-428, 708), handoff],
};

export const storySites = { hotMoney, bridge };

export const storyStairs = [
  { id: 'studio', x0: -631.85, x1: -628.15, z0: 3456.05, z1: 3457.95, count: 4, color: '#8c8e85' },
  { id: 'market', x0: -426.5, x1: -418.5, z0: 707.6, z1: 710.6, count: 12, color: '#9a9081' },
];

export function storyTreadHeight(stair, step, map, terrainAt) {
  const width = (stair.x1 - stair.x0) / stair.count;
  return terrainAt(map, stair.x0 + (step + 0.5) * width, (stair.z0 + stair.z1) * 0.5) + 0.12;
}

const concrete = '#777a77';
const steel = '#45575c';
const yellow = '#e8b646';
const dark = '#353d41';
const teal = '#548581';
const warm = '#f8d897';

function site(id, reserve) {
  const paving = [], blocks = [], trim = [];
  return {
    id, reserve, paving, blocks, trim,
    pave(x0, z0, x1, z1, color, lift = 0.035) { paving.push({ x0, z0, x1, z1, color, lift }); },
    block(x0, z0, x1, z1, height, color, footing = 0.25, levelAt) {
      blocks.push({ x0, z0, x1, z1, height, color, footing, levelAt, stepped: false });
    },
    wall(x0, z0, x1, z1, height, color = concrete) {
      blocks.push({ x0, z0, x1, z1, height, color, footing: 0.22, stepped: true });
    },
    detail(x, z, y, width, height, depth, color, yaw = 0) {
      trim.push({ x, z, y, width, height, depth, color, yaw });
    },
  };
}

function nananFreight() {
  const yard = site('studio', { x0: -635, z0: 3407.5, x1: -563, z1: 3480 });
  yard.pave(-629.7, 3428, -564, 3476, '#777a74');
  yard.pave(-601, 3410.5, -587.5, 3428, '#737572', 0.095);
  yard.pave(-635, 3422, -601, 3427.8, '#666d6e');
  yard.pave(-634.7, 3427.8, -630, 3458.8, '#616967');
  yard.pave(-630, 3455.2, -601, 3458.8, '#787d70', 0.068);
  // The gate has a clear center for freight, while the side opening meets the screened service path.
  yard.wall(-630.3, 3427.7, -599.4, 3428.3, 2.6);
  yard.wall(-588.6, 3427.7, -564.2, 3428.3, 2.6);
  yard.wall(-630.3, 3428.3, -629.7, 3455.1, 2.65);
  yard.wall(-630.3, 3458.9, -629.7, 3476.3, 2.65);
  yard.wall(-564.8, 3428.3, -564.2, 3476.3, 2.65);
  yard.wall(-629.7, 3475.7, -564.8, 3476.3, 2.65);
  for (const x of [-600, -588]) {
    yard.block(x - 0.56, 3427.2, x + 0.56, 3428.8, 4.8, dark);
    yard.detail(x, 3427.14, 3.71, 0.91, 1.65, 0.13, yellow);
    yard.detail(x, 3427.05, 4.53, 0.32, 0.24, 0.2, warm);
  }
  yard.detail(-594, 3428, 4.61, 11.5, 0.48, 0.55, steel);
  yard.detail(-594, 3427.68, 4.61, 7.8, 0.36, 0.13, teal);
  yard.detail(-594, 3427.59, 4.61, 4.6, 0.08, 0.12, warm);
  for (const z of [3454.6, 3459.4]) {
    yard.block(-630.5, z - 0.26, -629.5, z + 0.26, 2.9, steel);
    yard.detail(-630.62, z, 2.37, 0.19, 0.51, 0.34, teal);
  }
  yard.detail(-630, 3457, 2.7, 0.72, 0.18, 4.9, steel);
  yard.block(-630.49, 3455.08, -629.57, 3456.25, 0.85, concrete);
  yard.block(-630.49, 3457.75, -629.57, 3458.92, 0.85, concrete);
  yard.pave(-630.1, 3455.6, -629.9, 3458.4, yellow, 0.10);

  // Corrugated sheds and real cover leave a clear freight apron on the east side of the yard.
  yard.block(-623, 3438.2, -606, 3443.8, 3.4, '#876051', 0.46);
  yard.block(-621.5, 3444.4, -608.8, 3448.6, 2.9, steel, 0.45);
  for (let x = -622.3; x < -606.2; x += 0.61) {
    yard.detail(x, 3438.13, 1.79, 0.09, 2.8, 0.17, '#9c7665');
  }
  for (const [x, z] of [[-625, 3467], [-622.1, 3467], [-612, 3469], [-574, 3442]]) {
    yard.block(x - 1.28, z - 1.05, x + 1.28, z + 1.05, 1.62, '#827050');
    yard.detail(x, z, 1.44, 2.63, 0.12, 2.17, '#ad9973');
    yard.detail(x - 0.73, z - 1.07, 0.72, 0.10, 1.43, 0.08, '#665844');
    yard.detail(x + 0.73, z - 1.07, 0.72, 0.10, 1.43, 0.08, '#665844');
  }
  yard.block(-600, 3467, -567, 3475.7, 6.0, concrete, 0.65);
  yard.detail(-583.5, 3471.35, 6.12, 34.1, 0.35, 10.3, dark);
  for (const x of [-595.5, -585.5, -575.5]) {
    yard.detail(x, 3466.93, 1.56, 6, 3.26, 0.19, steel);
    for (let y = 0.18; y <= 3; y += 0.27) yard.detail(x, 3466.81, y, 5.82, 0.045, 0.08, '#89908b');
    yard.pave(x - 2.85, 3461.7, x - 2.69, 3466.55, yellow, 0.074);
    yard.pave(x + 2.69, 3461.7, x + 2.85, 3466.55, yellow, 0.074);
  }
  const roofY = 4.27;
  yard.detail(-583.5, 3464.5, roofY, 34, 0.26, 5.2, dark);
  yard.detail(-583.5, 3461.9, roofY, 34, 0.27, 0.22, teal);
  for (const x of [-598.5, -591.1, -580, -568.5]) {
    yard.block(x - 0.15, 3461.85, x + 0.15, 3462.15, roofY, steel, 0.25, [-583.5, 3464.5]);
    yard.detail(x, 3462, 0.61, 0.37, 0.72, 0.37, yellow);
  }
  for (const x of [-594, -586, -576]) yard.detail(x, 3462, roofY - 0.19, 0.95, 0.15, 0.35, warm);
  // Flush drain bars and truck guide lines across the apron.
  for (let x = -598.8; x < -589.2; x += 0.45) yard.pave(x, 3433, x + 0.23, 3433.28, dark, 0.071);
  for (const x of [-597.7, -590.3]) yard.pave(x - 0.08, 3412.4, x + 0.08, 3427, yellow, 0.13);
  yard.block(-582.1, 3431.4, -577.9, 3435.2, 3.1, '#777c75');
  yard.detail(-580, 3433.3, 3.09, 4.7, 0.25, 4.25, dark);
  yard.detail(-580, 3431.35, 1.94, 2.83, 0.91, 0.10, '#587c80');
  yard.detail(-582.17, 3433.3, 1.94, 0.12, 0.91, 2.2, '#587c80');
  return yard;
}

function shibatiHandoff() {
  const market = site('market', { x0: -432, z0: 697, x1: -383.5, z1: 724.7 });
  market.pave(-424, 701.6, -395, 714.1, '#8a8073');
  market.pave(-407.5, 710.2, -396, 715.8, '#938777', 0.066);
  market.pave(-397.5, 714.9, -390.1, 719.8, '#938777', 0.066);
  market.pave(-392, 718.9, -388.7, 723.8, '#938777', 0.075);
  // Work tables occupy the edges of the lane. The red awnings and lit posts mark the cut-through.
  for (const [x, z, color] of [[-418.5, 701.9, '#a04b41'], [-410.6, 701.9, '#9a4740'], [-400, 704.9, '#ae6951']]) {
    market.block(x - 2.65, z - 0.75, x + 2.65, z + 0.75, 1, '#745b49');
    market.detail(x, z, 1.01, 5.6, 0.18, 1.72, '#ab8265');
    for (const offset of [-2.63, 2.63]) {
      market.block(x + offset - 0.08, z - 1.07, x + offset + 0.08, z - 0.91, 2.8, steel);
      market.detail(x + offset, z + 1.16, 2.5, 0.27, 0.32, 0.28, warm);
    }
    market.detail(x, z, 2.8, 5.8, 0.10, 2.74, color);
    market.detail(x, z + 1.36, 2.7, 5.8, 0.19, 0.11, color);
    for (const offset of [-1.7, 0, 1.7]) market.detail(x + offset, z + 1.42, 2.69, 0.17, 0.14, 0.11, warm);
  }
  for (const [x, z] of [[-405.4, 705.8], [-412.4, 707.4]]) {
    market.block(x - 0.8, z - 0.28, x + 0.8, z + 0.28, 0.67, '#745b49');
    market.detail(x, z, 0.66, 1.72, 0.12, 0.64, '#9d896b');
  }
  for (const [x, z] of [[-394.4, 716.1], [-391.9, 717.6]]) {
    market.block(x - 0.14, z - 0.14, x + 0.14, z + 0.14, 1.07, dark);
    market.detail(x, z, 0.79, 0.31, 0.20, 0.31, warm);
  }
  return market;
}

export const authoredSites = [nananFreight(), shibatiHandoff()];
