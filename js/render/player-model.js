import * as THREE from '../../vendor/three.module.js';
import { loftY, roundedBox, mergeGeos } from '../shapes.js';
import {
  loftProfile, paramSurface, buildHead, buildHairCap, jointBall, skullPoint,
  SKULL_PROFILE, FACE,
} from './ped-form.js';
import { HIP_HEIGHT, THIGH_LENGTH, SHIN_LENGTH } from '../world/locomotion.js';

export function createPlayerModel() {
  const group = new THREE.Group();
  const rig = new THREE.Group();
  const upper = new THREE.Group();
  upper.position.y = HIP_HEIGHT;
  rig.add(upper);
  group.add(rig);

  /* 真实比例：身高 1.8 米。
     髋 0.90 / 胸 1.30 / 肩 1.45 / 头顶 1.78 */

  /* 材质：布料粗糙度接近 0.92，皮肤 0.62；全部带一点点自发光，
     夜里不会变成纯黑剪影。金属度一律压到 0.2 以下（无环境贴图保证）。
     明度分层（白天在深色沥青 / 亮楼面之间都要读得出来）：
       夹克 0x33405c（中蓝） > 马甲 0x27324a（暗） ≈ 裤子 0x242a37 > 靴子 0x4a3a2e（暖） */
  const mSkin = new THREE.MeshStandardMaterial({
    color: 0xe2a878, roughness: 0.62, metalness: 0, emissive: 0x0a0a0d,
  });
  const mJacket = new THREE.MeshStandardMaterial({
    color: 0x33405c, roughness: 0.85, metalness: 0.08, emissive: 0x090b12,
  });
  const mVest = new THREE.MeshStandardMaterial({
    color: 0x27324a, roughness: 0.82, metalness: 0.10, emissive: 0x0a0d16,
  });
  /* 青蓝赛博微光滚边：低调机能风，替代刺眼荧光黄 */
  const mStripe = new THREE.MeshStandardMaterial({
    color: 0x28c7d8, roughness: 0.42, metalness: 0.12, emissive: 0x165e6b, emissiveIntensity: 0.9,
  });
  const mPants = new THREE.MeshStandardMaterial({
    color: 0x242a37, roughness: 0.90, metalness: 0, emissive: 0x08090e,
  });
  const mShoe = new THREE.MeshStandardMaterial({
    color: 0x4a3a2e, roughness: 0.85, metalness: 0, emissive: 0x0a0a0d,
  });
  const mHair = new THREE.MeshStandardMaterial({
    color: 0x1b171f, roughness: 0.75, metalness: 0, emissive: 0x0a0a0d,
  });
  const mTrim = new THREE.MeshStandardMaterial({
    color: 0x1b1d27, roughness: 0.72, metalness: 0.03, emissive: 0x0a0a0d,
  });
  const mWhite = new THREE.MeshStandardMaterial({
    color: 0xe6eaf2, roughness: 0.35, metalness: 0, emissive: 0x0a0a0d,
  });
  const mMetal = new THREE.MeshStandardMaterial({
    color: 0x3b4252, roughness: 0.32, metalness: 0.65, emissive: 0x06080c,
  });
  const mLeather = new THREE.MeshStandardMaterial({
    color: 0x1a161e, roughness: 0.68, metalness: 0.08, emissive: 0x07060a,
  });
  const mInner = new THREE.MeshStandardMaterial({
    color: 0x39445e, roughness: 0.88, metalness: 0.02, emissive: 0x090b12,
  });
  /* 眼窝：比皮肤深一档的棕色，用来做"凹陷" */
  const mSocket = new THREE.MeshStandardMaterial({
    color: 0x744732, roughness: 0.8, metalness: 0, emissive: 0x0a0a0d,
  });
  const mEye = new THREE.MeshStandardMaterial({
    color: 0x16161e, roughness: 0.3, metalness: 0, emissive: 0x0a0a0d,
  });

  /* 按材质分桶：同材质的零件最后合并成一个 mesh，draw call = 材质数 */
  const buckets = new Map();
  const put = (mat, geo, t) => {
    if (t) {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(t.x || 0, t.y || 0, t.z || 0),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(t.rx || 0, t.ry || 0, t.rz || 0)),
        new THREE.Vector3(t.sx ?? 1, t.sy ?? 1, t.sz ?? 1)
      );
      geo.applyMatrix4(m);
    }
    const list = buckets.get(mat);
    if (list) list.push(geo); else buckets.set(mat, [geo]);
  };
  const flush = (parent) => {
    const out = [];
    for (const [mat, geos] of buckets) {
      const mesh = new THREE.Mesh(mergeGeos(geos), mat);
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      parent.add(mesh);
      out.push(mesh);
    }
    buckets.clear();
    return out;
  };

  /* --- 躯干：腰窄胸宽，肩头分两折收成斜面（正面看是溜肩而不是平顶） --- */
  put(mJacket, loftY([
    { y: 0.845, hw: 0.168, hd: 0.110 },  // 夹克下摆
    { y: 0.930, hw: 0.163, hd: 0.106 },
    { y: 1.010, hw: 0.150, hd: 0.099 },  // 收腰：明显比肩窄
    { y: 1.090, hw: 0.156, hd: 0.105 },
    { y: 1.180, hw: 0.168, hd: 0.115 },
    { y: 1.270, hw: 0.180, hd: 0.129 },
    { y: 1.340, hw: 0.186, hd: 0.135 },  // 胸腔最厚
    { y: 1.392, hw: 0.182, hd: 0.127 },
    { y: 1.418, hw: 0.166, hd: 0.115 },  // 肩峰
    { y: 1.440, hw: 0.118, hd: 0.104 },  // 斜肩第一折：颈根 → 肩峰
    { y: 1.468, hw: 0.072, hd: 0.088 },  // 斜肩第二折
    { y: 1.494, hw: 0.058, hd: 0.062 },  // 立领根部
  ], 20));

  /* 夹克下摆与双肩拼接片 */
  put(mLeather, loftY([
    { y: 0.842, hw: 0.172, hd: 0.114 },
    { y: 0.876, hw: 0.170, hd: 0.113 },
  ], 20));
  for (const side of [-1, 1]) {
    put(mLeather, roundedBox(0.105, 0.036, 0.140, 0.014, 2), {
      x: side * 0.150, y: 1.412, z: -0.005, rz: -side * 0.22,
    });
  }

  /* 内搭高领 + 赛博高立领 + 青色滚边。
     立领顶只到 1.500，上面留出 5 cm 脖子，下巴和领口之间不再糊成一块。 */
  put(mInner, loftY([
    { y: 1.330, hw: 0.062, hd: 0.056 },
    { y: 1.452, hw: 0.058, hd: 0.053 },
  ], 14));
  put(mJacket, loftY([
    { y: 1.398, hw: 0.072, hd: 0.062 },
    { y: 1.436, hw: 0.070, hd: 0.060 },
    { y: 1.462, hw: 0.074, hd: 0.064 },   // 立领口沿略外翻
  ], 14));
  put(mStripe, loftY([
    { y: 1.456, hw: 0.076, hd: 0.066 },
    { y: 1.466, hw: 0.076, hd: 0.066 },
  ], 14));

  /* 战术腰带 + 金属扣 + 左右工具腰包 */
  put(mLeather, loftY([
    { y: 0.935, hw: 0.166, hd: 0.112 },
    { y: 0.990, hw: 0.164, hd: 0.112 },
  ], 20));
  put(mMetal, roundedBox(0.064, 0.048, 0.022, 0.006, 2), { y: 0.962, z: 0.118 });
  put(mLeather, roundedBox(0.062, 0.110, 0.068, 0.012, 2), { x: -0.176, y: 0.935, z: 0.01 });
  put(mLeather, roundedBox(0.056, 0.095, 0.062, 0.012, 2), { x: 0.174, y: 0.940, z: -0.02 });

  /* 骨盆 */
  put(mPants, loftY([
    { y: 0.795, hw: 0.148, hd: 0.099 },
    { y: 0.860, hw: 0.161, hd: 0.106 },
    { y: 0.920, hw: 0.163, hd: 0.108 },
    { y: 0.970, hw: 0.157, hd: 0.104 },
  ], 18));

  /* 机能马甲 + 背部赛博标线 + 斜挎短波电台 */
  put(mVest, loftY([
    { y: 1.005, hw: 0.160, hd: 0.112 },
    { y: 1.120, hw: 0.168, hd: 0.121 },
    { y: 1.240, hw: 0.176, hd: 0.130 },
    { y: 1.350, hw: 0.180, hd: 0.132 },
  ], 20));
  put(mStripe, roundedBox(0.018, 0.24, 0.014, 0.004, 1), { x: 0, y: 1.22, z: -0.138 });
  put(mStripe, roundedBox(0.14, 0.016, 0.014, 0.004, 1), { x: 0, y: 1.33, z: -0.138 });
  put(mLeather, roundedBox(0.044, 0.48, 0.295, 0.012, 2), { x: 0.01, y: 1.19, z: 0.0, rz: -0.62 });
  put(mMetal, roundedBox(0.056, 0.115, 0.036, 0.008, 2), { x: -0.088, y: 1.255, z: 0.152, rz: 0.18 });
  put(mMetal, new THREE.CylinderGeometry(0.005, 0.006, 0.11, 6), { x: -0.108, y: 1.345, z: 0.152, rz: 0.18 });
  put(mStripe, new THREE.BoxGeometry(0.014, 0.014, 0.012), { x: -0.078, y: 1.292, z: 0.168 });

  /* 门襟 / 拉链：按背心前弧切成多段、段间重叠，避免露出黑色断口 */
  const placket = [
    [1.000, 0.127, 0.05], [1.060, 0.131, 0.117], [1.120, 0.138, 0.117],
    [1.180, 0.146, 0.117], [1.240, 0.153, 0.100], [1.300, 0.157, 0.020],
  ];
  for (const [y, z, rx] of placket) {
    put(mTrim, roundedBox(0.020, 0.086, 0.012, 0.005, 1), { y, z, rx });
  }

  /* 两个斜插口袋：深色袋口比袋盖更远也看得清 */
  for (const side of [-1, 1]) {
    put(mTrim, roundedBox(0.052, 0.070, 0.012, 0.006, 2), {
      x: side * 0.078, y: 0.912, z: 0.103, rz: side * 0.22,
    });
  }

  /* --- 夹克身份细节：拉链头 / 翻领边 / 脊柱战术骨节 / 胸挂扣 / 腰带挂具 / 右胯枪套 --- */
  /* 拉链头：门襟顶端的金属滑块 + 拉环 */
  put(mMetal, roundedBox(0.016, 0.030, 0.012, 0.004, 1), { y: 1.272, z: 0.168 });
  put(mMetal, roundedBox(0.010, 0.022, 0.008, 0.003, 1), { y: 1.248, z: 0.170, rx: 0.30 });
  /* 胸口战术插扣 + 背部脊柱机能骨节与微光信号条 */
  put(mMetal, new THREE.BoxGeometry(0.044, 0.026, 0.018), { x: 0.082, y: 1.268, z: 0.146, ry: 0.24 });
  for (let i = 0; i < 3; i++) {
    put(mMetal, new THREE.BoxGeometry(0.046, 0.028, 0.016), { x: 0, y: 1.18 + i * 0.058, z: -0.150 });
  }
  put(mStripe, new THREE.BoxGeometry(0.014, 0.014, 0.012), { x: 0, y: 1.38, z: -0.142 });
  /* 翻领：从立领向胸口收成 V 字的两条包边 */
  for (const side of [-1, 1]) {
    put(mTrim, roundedBox(0.014, 0.105, 0.010, 0.004, 1), {
      x: side * 0.058, y: 1.442, z: 0.128, rz: side * 0.34,
    });
  }
  /* 腰带挂具：金属环 + 短皮带，腰后多一点战术感 */
  put(mMetal, roundedBox(0.026, 0.034, 0.012, 0.005, 1), { x: 0.150, y: 0.952, z: 0.070, rz: 0.32 });
  put(mLeather, roundedBox(0.020, 0.090, 0.012, 0.004, 1), { x: 0.156, y: 0.902, z: 0.076, rz: 0.12 });
  /* 左肩臂章：皮革底布 + 两道青色斜纹（贴在肩前，随躯干转） */
  put(mLeather, roundedBox(0.088, 0.070, 0.016, 0.008, 2), {
    x: -0.152, y: 1.404, z: 0.100, ry: -0.55,
  });
  put(mStripe, new THREE.BoxGeometry(0.070, 0.010, 0.012), { x: -0.150, y: 1.412, z: 0.104, ry: -0.55, rz: 0.10 });
  /* 左胸识别标：整块青色 + 一颗亮钉 —— 上身唯一的高饱和焦点（不发光、不炫） */
  put(mStripe, roundedBox(0.074, 0.030, 0.012, 0.004, 1), { x: -0.100, y: 1.312, z: 0.138, ry: -0.25 });
  put(mWhite, new THREE.BoxGeometry(0.012, 0.012, 0.010), { x: -0.118, y: 1.312, z: 0.144, ry: -0.25 });
  /* 右胯枪套：皮革壳 + 固定带 + 金属按扣 */
  put(mLeather, roundedBox(0.074, 0.165, 0.064, 0.016, 2), { x: 0.180, y: 0.836, z: -0.022 });
  put(mLeather, roundedBox(0.080, 0.024, 0.070, 0.008, 2), { x: 0.180, y: 0.906, z: -0.022 });
  put(mMetal, roundedBox(0.020, 0.014, 0.010, 0.004, 1), { x: 0.180, y: 0.892, z: -0.056 });

  /* 脖子：从立领里伸出来，顶到下巴里 */
  put(mSkin, new THREE.CylinderGeometry(0.046, 0.054, 0.110, 12), { y: 1.478 });

  /* --- 头：与 NPC 共用同一套颅骨原语（js/render/ped-form.js）---
     身高 1.80：下巴 1.562、眼线 1.690、颅顶 1.792。
     颅骨是倒卵形（颅顶收进去、后脑饱满、颧骨最宽、下颌收窄），
     五官是长在颅面上的体积，不是贴片。 */
  const PH = 1.80;
  const P_CHIN = 0.845 * PH;
  const P_CROWN = PH - 0.008;
  const head = buildHead({ chinY: P_CHIN, crownY: P_CROWN, H: PH, segs: 20, rings: 14 });
  put(mSkin, head.geo);

  /* 眼窝 + 眼白 + 瞳孔：陷进眼窝的球，略突出窝沿 */
  const eyeR = 0.0106 * PH;
  const pupilR = 0.0058 * PH;
  for (const side of [-1, 1]) {
    const sm = head.sample(side * FACE.eyeX * PH, FACE.eyeY * PH);
    if (!sm) continue;
    const off = (FACE.socketDepth + 0.0016) * PH - eyeR;
    const ex = sm.x + sm.nx * off;
    const ey = sm.y + sm.ny * off;
    const ez = sm.z + sm.nz * off;
    put(mSocket, new THREE.SphereGeometry(0.0128 * PH, 10, 8), { x: ex, y: ey, z: ez, sy: 0.82, sz: 0.5 });
    put(mWhite, new THREE.SphereGeometry(eyeR, 10, 8), { x: ex, y: ey, z: ez });
    put(mEye, new THREE.SphereGeometry(pupilR, 10, 8), {
      x: ex + sm.nx * (eyeR - pupilR * 0.55),
      y: ey + sm.ny * (eyeR - pupilR * 0.55),
      z: ez + sm.nz * (eyeR - pupilR * 0.55),
      sz: 0.7,
    });
    /* 眉：贴在眉弓上的短条 */
    const br = head.sample(side * FACE.eyeX * PH * 0.95, (FACE.eyeY + FACE.browDY) * PH);
    if (br) {
      put(mHair, roundedBox(0.032 * PH, 0.0068 * PH, 0.011 * PH, 0.003 * PH, 2), {
        x: br.x, y: br.y, z: br.z - 0.002 * PH,
        rx: -Math.asin(Math.max(-1, Math.min(1, br.ny))) * 0.7,
        rz: Math.atan2(br.nx, br.nz) * 0.6 + side * 0.1,
      });
    }
  }

  /* 嘴：一条微凸的弧线 */
  const mo = head.sample(0, FACE.mouthY * PH);
  if (mo) {
    put(mEye, roundedBox(0.032 * PH, 0.007 * PH, 0.013 * PH, 0.003 * PH, 2), {
      x: mo.x, y: mo.y, z: mo.z - 0.0012 * PH,
      rx: -Math.asin(Math.max(-1, Math.min(1, mo.ny))),
    });
  }

  /* 耳朵：贴头侧、后倾、带角度；耳甲深一档，侧脸不再是光板 */
  for (const side of [-1, 1]) {
    const ep = skullPoint(SKULL_PROFILE, P_CHIN, P_CROWN, side * Math.PI / 2, 0.50, PH);
    put(mSkin, new THREE.SphereGeometry(1, 8, 6), {
      x: ep.x * 0.95, y: ep.y, z: ep.z - 0.005 * PH,
      sx: 0.0058 * PH, sy: 0.0279 * PH, sz: 0.0171 * PH,
      rx: 0.20, rz: -side * 0.14,
    });
    put(mSocket, new THREE.SphereGeometry(1, 6, 4), {
      x: ep.x * 1.0, y: ep.y, z: ep.z - 0.004 * PH,
      sx: 0.0030 * PH, sy: 0.0180 * PH, sz: 0.0120 * PH,
    });
  }
  put(mMetal, roundedBox(0.018, 0.044, 0.036, 0.008, 2), { x: -0.086, y: 1.648, z: 0.002 });
  put(mStripe, new THREE.BoxGeometry(0.008, 0.014, 0.014), { x: -0.094, y: 1.648, z: 0.008 });

  /* 头发：贴合颅形的发壳（与 NPC 共用原语）+ 束发扣 + 短马尾。
     发际线前高后低，颅顶是圆的，不是扣上去的一顶头盔。 */
  put(mHair, buildHairCap({
    chinY: P_CHIN, crownY: P_CROWN, H: PH,
    thickness: 0.012, segs: 16, rings: 6,
    front: 0.84, side: 0.76, back: 0.62,
  }), { z: -0.004 });
  put(mStripe, new THREE.CylinderGeometry(0.022, 0.022, 0.020, 10), { y: 1.640, z: -0.088, rx: Math.PI / 2 - 0.35 });
  /* 马尾：坐标以发扣为原点，绕发扣向后下方垂。 */
  put(mHair, loftY([
    { y: 0.000, hw: 0.017, hd: 0.015 },
    { y: -0.055, hw: 0.032, hd: 0.024 },
    { y: -0.130, hw: 0.031, hd: 0.024 },
    { y: -0.205, hw: 0.015, hd: 0.013 },
  ], 10), { y: 1.642, z: -0.082, rx: 0.06 });

  /* 刘海：六撮长度不齐的头发，做出不规则的额头线 */
  const fringe = [
    [-0.062, 1.748, 0.026, 0.050, 0.18],
    [-0.038, 1.754, 0.050, 0.060, -0.10],
    [-0.012, 1.746, 0.058, 0.044, 0.14],
    [0.014, 1.753, 0.058, 0.055, -0.16],
    [0.038, 1.746, 0.050, 0.042, 0.08],
    [0.063, 1.740, 0.024, 0.050, -0.20],
  ];
  for (const [x, y, z, h, rz] of fringe) {
    put(mHair, roundedBox(0.028, h, 0.026, 0.009, 2), { x, y, z, rz });
  }

  /* 碎发：四缕贴着颅顶收细的发绺（底粗顶细），不再是两根直板 */
  const locks = [
    [-0.040, 1.752, 0.038, 0.080, 0.42, 0.55],
    [-0.014, 1.766, 0.050, 0.078, -0.30, 0.28],
    [0.016, 1.768, 0.046, 0.080, 0.22, -0.26],
    [0.041, 1.748, 0.030, 0.076, -0.46, -0.50],
  ];
  for (const [x, y, z, len, rz, rx] of locks) {
    put(mHair, new THREE.CylinderGeometry(0.004, 0.012, len, 5), { x, y, z, rz, rx });
  }

  /* 鬓角：往后挪，别再盖住耳朵 */
  for (const side of [-1, 1]) {
    put(mHair, roundedBox(0.014, 0.046, 0.036, 0.006, 2), {
      x: side * 0.072, y: 1.690, z: -0.004, rz: side * 0.08,
    });
  }

  /* 静态零件（躯干 / 头 / 脸 / 头发）先合成，之后每段肢体单独 flush，
     否则四肢会把根部的桶一起带走。 */
  const staticMeshes = flush(upper);
  for (const mesh of staticMeshes) mesh.position.y = -HIP_HEIGHT;
  const staticMesh = (mat) => staticMeshes.find((m) => m.material === mat);

  /* --- 腿：髋 / 膝两段，各自同材质合并 --- */
  const legs = [];
  for (const side of [-1, 1]) {
    const leg = new THREE.Group();
    /* 髋关节间距按解剖基准 0.052H → 0.094 m，两腿之间留出可见间隙 */
    leg.position.set(side * 0.094, HIP_HEIGHT, 0);
    rig.add(leg);

    /* 髋部 + 大腿（股四头肌，近髋粗、到膝收窄）+ 侧袋/大腿枪套 */
    put(mPants, jointBall(0.082, 0.078, 0.084, 10), { y: -0.020 });
    put(mPants, loftProfile([
      { y: -0.030, hw: 0.080, hd: 0.082 },
      { y: -0.110, hw: 0.082, hd: 0.084 },
      { y: -0.220, hw: 0.073, hd: 0.076 },
      { y: -0.330, hw: 0.063, hd: 0.065 },
      { y: -0.392, hw: 0.058, hd: 0.059 },
    ], 12));
    put(mTrim, roundedBox(0.026, 0.14, 0.11, 0.008, 2), { x: side * 0.076, y: -0.20, z: 0 });
    if (side > 0) {
      put(mLeather, new THREE.CylinderGeometry(0.079, 0.076, 0.035, 12), { y: -0.18 });
      put(mLeather, roundedBox(0.038, 0.145, 0.085, 0.010, 2), { x: 0.084, y: -0.18, z: 0.015 });
    }
    flush(leg);

    const knee = new THREE.Group();
    knee.position.y = -THIGH_LENGTH;
    leg.add(knee);

    /* 膝球 + 小腿（膝下鼓一下的腓肠肌）+ 护膝 + 脚踝 */
    put(mPants, jointBall(0.060, 0.058, 0.062, 10), { z: 0.008 });
    put(mPants, loftProfile([
      { y: -0.012, hw: 0.058, hd: 0.062 },
      { y: -0.060, hw: 0.062, hd: 0.068 },
      { y: -0.140, hw: 0.055, hd: 0.060 },
      { y: -0.240, hw: 0.043, hd: 0.046 },
      { y: -0.330, hw: 0.035, hd: 0.037 },
    ], 12));
    put(mLeather, roundedBox(0.095, 0.095, 0.038, 0.016, 2), { y: -0.01, z: 0.062 });
    flush(knee);

    /* 靴子绕独立踝关节转动，坡面上脚掌能跟随地面。 */
    const ankle = new THREE.Group();
    ankle.position.y = -SHIN_LENGTH;
    knee.add(ankle);
    /* 靴筒 */
    put(mShoe, loftProfile([
      { y: -0.100, hw: 0.046, hd: 0.050 },
      { y: -0.040, hw: 0.048, hd: 0.052 },
      { y: 0.020, hw: 0.050, hd: 0.054 },
    ], 12));
    put(mLeather, new THREE.BoxGeometry(0.098, 0.030, 0.104), { y: 0.048, z: 0.004 });
    put(mStripe, new THREE.BoxGeometry(0.056, 0.012, 0.014), { y: 0.048, z: 0.048 });
    /* 脚掌：脚跟 / 脚掌 / 脚趾的方向（不是斜切方筒） */
    const boot = [
      { z: -0.058, hw: 0.036, yb: -0.140, yt: -0.086 },
      { z: -0.020, hw: 0.047, yb: -0.140, yt: -0.072 },
      { z: 0.030, hw: 0.052, yb: -0.140, yt: -0.064 },
      { z: 0.082, hw: 0.050, yb: -0.138, yt: -0.080 },
      { z: 0.122, hw: 0.041, yb: -0.132, yt: -0.100 },
      { z: 0.148, hw: 0.026, yb: -0.124, yt: -0.112 },
    ];
    put(mShoe, paramSurface(boot.length, 10, (u, v) => {
      const t = u * (boot.length - 1);
      const i = Math.min(boot.length - 2, Math.floor(t));
      const f = t - i;
      const a = boot[i], b = boot[i + 1];
      const hw = a.hw + (b.hw - a.hw) * f;
      const yb = a.yb + (b.yb - a.yb) * f;
      const yt = a.yt + (b.yt - a.yt) * f;
      const z = a.z + (b.z - a.z) * f;
      const cy = (yb + yt) / 2;
      const hh = (yt - yb) / 2;
      const ang = v * Math.PI * 2;
      const c = Math.cos(ang), s = Math.sin(ang);
      const k = 2 / 3.4;
      return [
        hw * Math.sign(c) * Math.pow(Math.abs(c), k),
        cy + hh * Math.sign(s) * Math.pow(Math.abs(s), k),
        z,
      ];
    }, { capStart: true, capEnd: true }));
    /* 鞋底 + 前掌纹路 */
    put(mLeather, roundedBox(0.106, 0.030, 0.212, 0.010, 2), { y: -0.124, z: 0.042 });
    put(mStripe, roundedBox(0.104, 0.010, 0.036, 0.003, 1), { y: -0.118, z: -0.052 });
    put(mShoe, new THREE.BoxGeometry(0.086, 0.012, 0.040), { y: -0.134, z: 0.118 });
    put(mShoe, new THREE.BoxGeometry(0.078, 0.012, 0.034), { y: -0.134, z: 0.062 });
    flush(ankle);

    legs.push(leg);
    leg.userData.knee = knee;
    leg.userData.ankle = ankle;
  }

  /* --- 手臂：肩 / 肘两段；三角肌 + 收放的上臂 + 球关节肘 --- */
  const arms = [];
  for (const side of [-1, 1]) {
    const arm = new THREE.Group();
    /* 肩关节与 NPC 同一套比例（0.080H ≈ 0.144 m，肩峰 0.111H → 肩宽 22% 身高） */
    arm.position.set(side * 0.150, 1.372 - HIP_HEIGHT, 0);
    upper.add(arm);

    /* 三角肌：肩峰处的隆起，向外下方斜落 */
    put(mJacket, new THREE.SphereGeometry(1, 10, 8), {
      y: -0.020, sx: 0.054, sy: 0.052, sz: 0.062, rz: side * 0.16,
    });
    /* 上臂：近肩粗、到肘收窄 */
    put(mJacket, loftProfile([
      { y: -0.040, hw: 0.052, hd: 0.052 },
      { y: -0.110, hw: 0.053, hd: 0.053 },
      { y: -0.200, hw: 0.048, hd: 0.048 },
      { y: -0.282, hw: 0.045, hd: 0.045 },
    ], 12));
    flush(arm);

    const elbow = new THREE.Group();
    elbow.position.y = -0.292;
    arm.add(elbow);

    /* 肘球 + 前臂：比上臂细，肘下有一点小臂肚子，到腕再收一次 */
    put(mJacket, new THREE.SphereGeometry(0.046, 10, 8), { y: 0 });
    put(mJacket, loftProfile([
      { y: -0.014, hw: 0.045, hd: 0.045 },
      { y: -0.080, hw: 0.048, hd: 0.049 },
      { y: -0.170, hw: 0.040, hd: 0.042 },
      { y: -0.238, hw: 0.031, hd: 0.033 },
    ], 12));
    /* 腕口与左腕赛博终端表带 */
    put(mJacket, new THREE.SphereGeometry(0.030, 8, 6), { y: -0.250 });
    put(mTrim, new THREE.CylinderGeometry(0.032, 0.030, 0.036, 12), { y: -0.238 });
    if (side < 0) {
      put(mMetal, new THREE.CylinderGeometry(0.030, 0.029, 0.036, 10), { y: -0.272 });
      put(mMetal, new THREE.BoxGeometry(0.022, 0.095, 0.056), { x: -0.046, y: -0.170, z: 0 });
      put(mStripe, new THREE.BoxGeometry(0.022, 0.022, 0.012), { x: -0.044, y: -0.272, z: 0.012 });
      put(mStripe, new THREE.BoxGeometry(0.010, 0.064, 0.018), { x: -0.056, y: -0.170, z: 0.010 });
    }
    flush(elbow);

    /* 露指手套 + 皮肤手掌 */
    put(mLeather, loftY([
      { y: -0.256, hw: 0.039, hd: 0.027 },
      { y: -0.286, hw: 0.052, hd: 0.034 },
      { y: -0.334, hw: 0.051, hd: 0.033 },
    ], 10));
    put(mSkin, loftY([
      { y: -0.332, hw: 0.048, hd: 0.030 },
      { y: -0.380, hw: 0.040, hd: 0.025 },
      { y: -0.396, hw: 0.026, hd: 0.019 },
    ], 10));
    put(mSkin, roundedBox(0.028, 0.062, 0.030, 0.009, 2), {
      x: -side * 0.050, y: -0.312, z: 0.006, rz: side * 0.42,
    });
    flush(elbow);

    arms.push(arm);
    arm.userData.elbow = elbow;
  }

  /* --- 三把独立 3D 枪械模型（局部 +Z 为枪口前方） --- */
  const gun = new THREE.Group();
  /* 枪挂点：具体型号的枪由 setPlayerWeaponSpec 动态挂进来，
     这里只留一个空节点和枪口火光。 */
  const gunSlot = new THREE.Group();
  gunSlot.position.set(0, -0.30, 0.05);
  gunSlot.rotation.x = Math.PI / 2;
  gunSlot.visible = false;

  // 枪口多片星芒火光（开枪瞬间闪烁 45ms）
  const muzzleFlash = new THREE.Group();
  const mfMat = new THREE.MeshBasicMaterial({
    color: 0xffeba0, toneMapped: false, transparent: true, opacity: 0.96, depthWrite: false,
  });
  const mfCore = new THREE.Mesh(new THREE.SphereGeometry(0.032, 6, 5), new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
  const mfA = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.030, 0.030), mfMat);
  const mfB = new THREE.Mesh(new THREE.BoxGeometry(0.030, 0.22, 0.030), mfMat);
  const mfC = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.024, 0.14), mfMat);
  muzzleFlash.add(mfCore, mfA, mfB, mfC);
  muzzleFlash.position.set(0, 0.024, 0.19);
  muzzleFlash.visible = false;
  gunSlot.add(muzzleFlash);

  // 挂到右手（肘组下面的手掌位置），跟着前臂一起动
  arms[1].userData.elbow.add(gunSlot);

  group.traverse((o) => {
    if (o.isMesh) { o.castShadow = true; o.receiveShadow = false; }
  });

  // 随身照明：极柔和的近身暖白冷补光，避免主角头上顶着一团黄光斑
  const lamp = new THREE.PointLight(0xdceeff, 0.85, 18, 1.8);
  lamp.position.set(0, 2.2, 0);
  group.add(lamp);

  // 脚下光圈隐藏：保持写实第三人称观感
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.32, 0.48, 24),
    new THREE.MeshBasicMaterial({
      color: 0x3df0ff, transparent: true, opacity: 0.0,
      side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
    })
  );
  ring.visible = false;
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.03;
  ring.renderOrder = 2;
  group.add(ring);

  return {
    obj: group,
    rig, upper,
    renderJoints: [rig, upper, ...legs.flatMap((leg) => [leg, leg.userData.knee, leg.userData.ankle]),
      ...arms.flatMap((arm) => [arm, arm.userData.elbow])],
    torso: staticMesh(mJacket), head: staticMesh(mSkin),
    hair: staticMesh(mHair), hairBack: staticMesh(mHair),
    arms, legs, gun: gunSlot,
    gunSlot,
    gunModels: {},
    muzzleFlash, ring,
  };
}
