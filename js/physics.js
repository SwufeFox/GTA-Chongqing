/* ============================================================
   physics.js — 2D 碰撞：有向包围盒(OBB) / 圆
   车是 4×2 米的长方体，用圆做碰撞必然车头插进墙、车侧隔 0.8 米剐蹭。
   ============================================================ */

const _axes = [[1, 0], [0, 1]];

/**
 * OBB(中心 c, 半长 hw, 半宽 hd, 朝向 ang) vs AABB(b)
 * 返回把 OBB 推出去的法线与深度，或 null。
 */
export function obbVsAABB(cx, cz, hw, hd, ang, b) {
  const ux = Math.cos(ang), uz = Math.sin(ang);
  const vx = -uz, vz = ux;
  const dx = b.x - cx, dz = b.z - cz;

  // 快速剔除：中心距超过外接半径就直接跳过
  const rO = Math.hypot(hw, hd);
  const rB = Math.hypot(b.hw, b.hd);
  if (dx * dx + dz * dz > (rO + rB) * (rO + rB)) return null;

  let minOverlap = Infinity;
  let nx = 0, nz = 0;

  for (let k = 0; k < 4; k++) {
    let ax, az;
    if (k === 0) { ax = 1; az = 0; }
    else if (k === 1) { ax = 0; az = 1; }
    else if (k === 2) { ax = ux; az = uz; }
    else { ax = vx; az = vz; }

    const rOBB = Math.abs(ax * ux + az * uz) * hw + Math.abs(ax * vx + az * vz) * hd;
    const rAABB = Math.abs(ax) * b.hw + Math.abs(az) * b.hd;
    const dist = Math.abs(ax * dx + az * dz);
    const overlap = rOBB + rAABB - dist;
    if (overlap <= 0) return null;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      // 法线从 AABB 指向 OBB（把车推离墙）
      const s = ax * dx + az * dz > 0 ? -1 : 1;
      nx = ax * s; nz = az * s;
    }
  }
  return { nx, nz, depth: minOverlap };
}

/**
 * OBB vs OBB（SAT，4 轴）。返回把 A 推离 B 的法线与深度。
 */
export function obbVsOBB(ax0, az0, ahw, ahd, aang, bx0, bz0, bhw, bhd, bang, preferX = 0, preferZ = 0) {
  const aux = Math.cos(aang), auz = Math.sin(aang);
  const avx = -auz, avz = aux;
  const bux = Math.cos(bang), buz = Math.sin(bang);
  const bvx = -buz, bvz = bux;
  const dx = bx0 - ax0, dz = bz0 - az0;

  const rA = Math.hypot(ahw, ahd), rB = Math.hypot(bhw, bhd);
  if (dx * dx + dz * dz > (rA + rB) * (rA + rB)) return null;

  const cand = [];
  let minOverlap = Infinity;

  for (let k = 0; k < 4; k++) {
    let ax, az;
    if (k === 0) { ax = aux; az = auz; }
    else if (k === 1) { ax = avx; az = avz; }
    else if (k === 2) { ax = bux; az = buz; }
    else { ax = bvx; az = bvz; }

    const rOBBa = Math.abs(ax * aux + az * auz) * ahw + Math.abs(ax * avx + az * avz) * ahd;
    const rOBBb = Math.abs(ax * bux + az * buz) * bhw + Math.abs(ax * bvx + az * bvz) * bhd;
    const dist = Math.abs(ax * dx + az * dz);
    const overlap = rOBBa + rOBBb - dist;
    if (overlap <= 0) return null;
    const s = ax * dx + az * dz > 0 ? -1 : 1;
    cand.push({ ax, az, overlap, s });
    if (overlap < minOverlap) minOverlap = overlap;
  }

  // 只要不是差得离谱，优先选与相对速度最对齐的轴。
  // 否则两车正面对撞时，SAT 会挑最小穿透轴，把车推到侧面去。
  const prefLen = Math.hypot(preferX, preferZ);
  let pick = cand[0];
  if (prefLen > 0.3) {
    const px = preferX / prefLen, pz = preferZ / prefLen;
    let bestAlign = -1;
    for (const c of cand) {
      if (c.overlap > minOverlap * 1.6) continue;
      const align = Math.abs(c.ax * px + c.az * pz);
      if (align > bestAlign) { bestAlign = align; pick = c; }
    }
  } else {
    for (const c of cand) if (c.overlap === minOverlap) { pick = c; break; }
  }

  return { nx: pick.ax * pick.s, nz: pick.az * pick.s, depth: pick.overlap };
}

/**
 * 圆 vs OBB：把圆心推出去。返回 {nx,nz,depth} 或 null。
 */
export function circleVsOBB(px, pz, r, cx, cz, hw, hd, ang) {
  const ux = Math.cos(ang), uz = Math.sin(ang);
  const vx = -uz, vz = ux;
  const dx = px - cx, dz = pz - cz;
  // 转到 OBB 局部坐标
  const lx = dx * ux + dz * uz;
  const lz = dx * vx + dz * vz;
  const clx = Math.max(-hw, Math.min(hw, lx));
  const clz = Math.max(-hd, Math.min(hd, lz));
  let ex = lx - clx, ez = lz - clz;
  const d2 = ex * ex + ez * ez;
  if (d2 > r * r) return null;

  let nlx, nlz, depth;
  if (d2 > 1e-8) {
    const d = Math.sqrt(d2);
    nlx = ex / d; nlz = ez / d;
    depth = r - d;
  } else {
    // 圆心在盒内：沿最近的面推出去
    const ox = hw - Math.abs(lx), oz = hd - Math.abs(lz);
    if (ox < oz) { nlx = Math.sign(lx) || 1; nlz = 0; depth = ox + r; }
    else { nlx = 0; nlz = Math.sign(lz) || 1; depth = oz + r; }
  }
  // 转回世界坐标
  const wnx = nlx * ux + nlz * vx;
  const wnz = nlx * uz + nlz * vz;
  return { nx: wnx, nz: wnz, depth };
}
