import * as THREE from '../../vendor/three.module.js';
import { loftY, roundedBox, mergeGeos } from '../shapes.js';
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
    { y: 0.845, hw: 0.178, hd: 0.113 },
    { y: 0.940, hw: 0.160, hd: 0.103 },  // 收腰：比肩窄 30%
    { y: 1.020, hw: 0.162, hd: 0.105 },
    { y: 1.130, hw: 0.184, hd: 0.121 },
    { y: 1.250, hw: 0.206, hd: 0.136 },
    { y: 1.335, hw: 0.220, hd: 0.142 },  // 胸
    { y: 1.395, hw: 0.228, hd: 0.134 },  // 肩线最宽
    { y: 1.432, hw: 0.204, hd: 0.120 },  // 斜肩第一折
    { y: 1.462, hw: 0.152, hd: 0.104 },  // 斜肩第二折
    { y: 1.494, hw: 0.112, hd: 0.090 },  // 立领根部
  ], 20));

  /* 夹克下摆与双肩拼接片 */
  put(mLeather, loftY([
    { y: 0.842, hw: 0.182, hd: 0.117 },
    { y: 0.876, hw: 0.180, hd: 0.116 },
  ], 20));
  for (const side of [-1, 1]) {
    put(mLeather, roundedBox(0.115, 0.036, 0.145, 0.014, 2), {
      x: side * 0.165, y: 1.425, z: -0.005, rz: -side * 0.22,
    });
  }

  /* 内搭高领 + 赛博高立领 + 青色滚边。
     立领顶只到 1.500，上面留出 5 cm 脖子，下巴和领口之间不再糊成一块。 */
  put(mInner, loftY([
    { y: 1.380, hw: 0.090, hd: 0.075 },
    { y: 1.478, hw: 0.078, hd: 0.070 },
  ], 14));
  put(mJacket, loftY([
    { y: 1.436, hw: 0.108, hd: 0.092 },
    { y: 1.474, hw: 0.106, hd: 0.091 },
    { y: 1.500, hw: 0.112, hd: 0.096 },   // 立领口沿略外翻
  ], 14));
  put(mStripe, loftY([
    { y: 1.494, hw: 0.114, hd: 0.098 },
    { y: 1.504, hw: 0.114, hd: 0.098 },
  ], 14));

  /* 战术腰带 + 金属扣 + 左右工具腰包 */
  put(mLeather, loftY([
    { y: 0.935, hw: 0.178, hd: 0.118 },
    { y: 0.990, hw: 0.176, hd: 0.118 },
  ], 20));
  put(mMetal, roundedBox(0.064, 0.048, 0.022, 0.006, 2), { y: 0.962, z: 0.122 });
  put(mLeather, roundedBox(0.062, 0.110, 0.068, 0.012, 2), { x: -0.188, y: 0.935, z: 0.01 });
  put(mLeather, roundedBox(0.056, 0.095, 0.062, 0.012, 2), { x: 0.186, y: 0.940, z: -0.02 });

  /* 骨盆 */
  put(mPants, loftY([
    { y: 0.795, hw: 0.148, hd: 0.099 },
    { y: 0.860, hw: 0.161, hd: 0.106 },
    { y: 0.920, hw: 0.163, hd: 0.108 },
    { y: 0.970, hw: 0.157, hd: 0.104 },
  ], 18));

  /* 机能马甲 + 背部赛博标线 + 斜挎短波电台 */
  put(mVest, loftY([
    { y: 1.005, hw: 0.181, hd: 0.121 },
    { y: 1.120, hw: 0.197, hd: 0.133 },
    { y: 1.240, hw: 0.214, hd: 0.145 },
    { y: 1.350, hw: 0.228, hd: 0.148 },
  ], 20));
  put(mStripe, roundedBox(0.018, 0.24, 0.014, 0.004, 1), { x: 0, y: 1.22, z: -0.148 });
  put(mStripe, roundedBox(0.14, 0.016, 0.014, 0.004, 1), { x: 0, y: 1.33, z: -0.148 });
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

  /* 脖子：从立领里伸出来，顶到下巴（1.548）里 1.8 cm */
  put(mSkin, new THREE.CylinderGeometry(0.052, 0.060, 0.104, 12), { y: 1.514 });

  /* 头：颅骨 + 下颌的连续放样。下巴 1.548、眼线 1.664、颅顶 1.798
     （头顶到下巴 0.25 m ≈ 身高 1/7.2，正面不显大头） */
  put(mSkin, loftY([
    { y: 1.548, hw: 0.050, hd: 0.056 },
    { y: 1.572, hw: 0.074, hd: 0.082 },   // 下颌
    { y: 1.598, hw: 0.085, hd: 0.094 },   // 脸颊
    { y: 1.630, hw: 0.093, hd: 0.100 },
    { y: 1.664, hw: 0.097, hd: 0.103 },   // 眼线
    { y: 1.702, hw: 0.095, hd: 0.101 },
    { y: 1.744, hw: 0.086, hd: 0.092 },
    { y: 1.782, hw: 0.062, hd: 0.066 },
    { y: 1.798, hw: 0.030, hd: 0.034 },   // 颅顶收口
  ], 20));

  /* 鼻子：上窄下宽的小楔子，稍微朝下 */
  put(mSkin, roundedBox(0.030, 0.048, 0.036, 0.012, 2), { y: 1.636, z: 0.096, rx: 0.12 });

  /* 眉骨：一条横向凸起，眼窝就落在它下面 */
  put(mSkin, roundedBox(0.112, 0.020, 0.028, 0.009, 2), { y: 1.686, z: 0.086 });

  /* 耳朵 */
  for (const side of [-1, 1]) {
    put(mSkin, new THREE.SphereGeometry(0.023, 8, 6), {
      x: side * 0.094, y: 1.646, z: -0.004, sx: 0.55, sy: 1, sz: 0.9,
    });
    /* 耳甲：深一档的皮肤色，侧脸不再是光板 */
    put(mSocket, new THREE.SphereGeometry(0.011, 6, 4), {
      x: side * 0.103, y: 1.646, z: -0.002, sx: 0.4, sy: 0.8, sz: 0.8,
    });
  }

  /* 颧骨 / 下颌线 / 鼻翼：近景下让脸有明暗结构 */
  for (const side of [-1, 1]) {
    put(mSkin, new THREE.SphereGeometry(0.019, 6, 4), {
      x: side * 0.058, y: 1.642, z: 0.076, sy: 0.62, sz: 0.72,
    });
    put(mSkin, roundedBox(0.016, 0.032, 0.020, 0.006, 1), {
      x: side * 0.061, y: 1.596, z: 0.060, rz: -side * 0.22,
    });
    put(mSocket, roundedBox(0.009, 0.008, 0.008, 0.003, 1), { x: side * 0.015, y: 1.628, z: 0.097 });
  }
  put(mSkin, roundedBox(0.052, 0.020, 0.020, 0.007, 1), { y: 1.566, z: 0.073 });

  /* 下唇：只做很小一块，大了会像胡子 */
  put(mSkin, roundedBox(0.036, 0.010, 0.016, 0.004, 2), { y: 1.588, z: 0.090 });

  /* 眼窝 + 眼白 + 瞳孔 + 左耳赛博通讯耳麦 */
  for (const side of [-1, 1]) {
    put(mSocket, new THREE.SphereGeometry(0.027, 10, 8), {
      x: side * 0.040, y: 1.667, z: 0.084, sy: 0.72, sz: 0.45,
    });
    put(mWhite, new THREE.SphereGeometry(0.019, 10, 8), {
      x: side * 0.040, y: 1.667, z: 0.087, sx: 1.1, sy: 0.78, sz: 0.55,
    });
    put(mEye, new THREE.SphereGeometry(0.012, 10, 8), {
      x: side * 0.040, y: 1.667, z: 0.092, sz: 0.65,
    });
  }
  put(mMetal, roundedBox(0.018, 0.044, 0.036, 0.008, 2), { x: -0.104, y: 1.648, z: 0.006 });
  put(mStripe, new THREE.BoxGeometry(0.008, 0.014, 0.014), { x: -0.112, y: 1.648, z: 0.012 });

  /* 嘴线 */
  put(mEye, roundedBox(0.040, 0.007, 0.014, 0.003, 2), { y: 1.600, z: 0.094 });

  /* 头发：后脑罩 + 束发扣 + 短马尾。
     颅顶压到 1.800（不再像一顶头盔），耳高处的发壳比耳廓窄 1.7 cm，耳朵露出来。 */
  put(mHair, loftY([
    { y: 1.552, hw: 0.066, hd: 0.052 },
    { y: 1.600, hw: 0.086, hd: 0.072 },
    { y: 1.648, hw: 0.090, hd: 0.088 },   // 耳朵高度：让位给耳廓
    { y: 1.700, hw: 0.100, hd: 0.096 },
    { y: 1.748, hw: 0.101, hd: 0.098 },
    { y: 1.788, hw: 0.090, hd: 0.084 },
    { y: 1.800, hw: 0.058, hd: 0.052 },
  ], 16), { z: -0.030 });
  put(mStripe, new THREE.CylinderGeometry(0.024, 0.024, 0.022, 10), { y: 1.635, z: -0.108, rx: Math.PI / 2 - 0.35 });
  /* 马尾：坐标以发扣（1.638 / -0.100）为原点，绕发扣向后下方垂。
     之前整束绕模型原点转 0.28 rad，被甩到脸前 0.22 m，成了浮空黑块。 */
  put(mHair, loftY([
    { y: 0.000, hw: 0.018, hd: 0.016 },
    { y: -0.055, hw: 0.034, hd: 0.026 },
    { y: -0.130, hw: 0.033, hd: 0.026 },
    { y: -0.210, hw: 0.016, hd: 0.014 },
  ], 10), { y: 1.638, z: -0.100, rx: 0.06 });

  /* 头顶盖：底边抬到 1.740，额头露出 5 cm */
  put(mHair, loftY([
    { y: 1.740, hw: 0.100, hd: 0.099 },
    { y: 1.770, hw: 0.096, hd: 0.095 },
    { y: 1.792, hw: 0.074, hd: 0.074 },
    { y: 1.802, hw: 0.042, hd: 0.044 },
  ], 16), { z: -0.004 });

  /* 刘海：六撮长度不齐的头发，做出不规则的额头线 */
  const fringe = [
    [-0.076, 1.748, 0.038, 0.055, 0.18],
    [-0.046, 1.755, 0.074, 0.066, -0.10],
    [-0.015, 1.746, 0.089, 0.048, 0.14],
    [0.017, 1.754, 0.089, 0.060, -0.16],
    [0.046, 1.746, 0.074, 0.046, 0.08],
    [0.077, 1.740, 0.038, 0.056, -0.20],
  ];
  for (const [x, y, z, h, rz] of fringe) {
    put(mHair, roundedBox(0.034, h, 0.030, 0.010, 2), { x, y, z, rz });
  }

  /* 碎发：四缕贴着颅顶收细的发绺（底粗顶细），不再是两根直板 */
  const locks = [
    [-0.082, 1.746, 0.050, 0.090, 0.42, 0.55],
    [-0.030, 1.764, 0.070, 0.088, -0.30, 0.28],
    [0.034, 1.768, 0.064, 0.090, 0.22, -0.26],
    [0.083, 1.742, 0.042, 0.086, -0.46, -0.50],
  ];
  for (const [x, y, z, len, rz, rx] of locks) {
    put(mHair, new THREE.CylinderGeometry(0.004, 0.013, len, 5), { x, y, z, rz, rx });
  }

  /* 鬓角：往后挪，别再盖住耳朵 */
  for (const side of [-1, 1]) {
    put(mHair, roundedBox(0.016, 0.050, 0.040, 0.007, 2), {
      x: side * 0.088, y: 1.694, z: 0.004, rz: side * 0.08,
    });
  }

  /* 眉毛：距离一拉开，就靠这两道深色横线读表情 */
  for (const side of [-1, 1]) {
    put(mHair, roundedBox(0.054, 0.015, 0.018, 0.005, 2), {
      x: side * 0.041, y: 1.690, z: 0.088, rz: -side * 0.10,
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
    leg.position.set(side * 0.088, HIP_HEIGHT, 0);
    rig.add(leg);

    /* 髋部 + 大腿 + 侧袋/大腿枪套 */
    put(mPants, new THREE.SphereGeometry(0.082, 10, 8), { sy: 1.05, sz: 0.95 });
    put(mPants, new THREE.CylinderGeometry(0.082, 0.070, THIGH_LENGTH, 12), { y: -THIGH_LENGTH * 0.5 });
    put(mTrim, roundedBox(0.026, 0.14, 0.11, 0.008, 2), { x: side * 0.076, y: -0.20, z: 0 });
    if (side > 0) {
      put(mLeather, new THREE.CylinderGeometry(0.079, 0.076, 0.035, 12), { y: -0.18 });
      put(mLeather, roundedBox(0.038, 0.145, 0.085, 0.010, 2), { x: 0.084, y: -0.18, z: 0.015 });
    }
    flush(leg);

    const knee = new THREE.Group();
    knee.position.y = -THIGH_LENGTH;
    leg.add(knee);

    /* 膝球 + 小腿 + 护膝 + 脚踝 */
    put(mPants, new THREE.SphereGeometry(0.068, 10, 8));
    put(mPants, new THREE.CylinderGeometry(0.068, 0.052, SHIN_LENGTH, 12), { y: -SHIN_LENGTH * 0.5 });
    put(mLeather, roundedBox(0.095, 0.095, 0.038, 0.016, 2), { y: -0.01, z: 0.062 });
    flush(knee);

    /* 靴子绕独立踝关节转动，坡面上脚掌能跟随地面。 */
    const ankle = new THREE.Group();
    ankle.position.y = -SHIN_LENGTH;
    knee.add(ankle);
    put(mShoe, roundedBox(0.142, 0.125, 0.16, 0.032, 2), { y: 0.010, z: 0.008 });
    put(mLeather, new THREE.BoxGeometry(0.148, 0.030, 0.168), { y: 0.048, z: 0.010 });
    put(mStripe, new THREE.BoxGeometry(0.056, 0.012, 0.014), { y: 0.048, z: 0.092 });
    put(mShoe, roundedBox(0.152, 0.095, 0.285, 0.038, 3), { y: -0.072, z: 0.052 });
    put(mLeather, roundedBox(0.158, 0.032, 0.294, 0.012, 2), { y: -0.110, z: 0.052 });
    put(mStripe, roundedBox(0.158, 0.010, 0.04, 0.003, 1), { y: -0.095, z: -0.088 });
    put(mShoe, new THREE.BoxGeometry(0.150, 0.012, 0.062), { y: -0.128, z: 0.132 });
    put(mShoe, new THREE.BoxGeometry(0.150, 0.012, 0.052), { y: -0.128, z: 0.024 });
    put(mShoe, new THREE.BoxGeometry(0.124, 0.020, 0.064), { y: -0.132, z: -0.062 });
    flush(ankle);

    legs.push(leg);
    leg.userData.knee = knee;
    leg.userData.ankle = ankle;
  }

  /* --- 手臂：肩 / 肘两段；手是压扁的楔形 + 拇指 --- */
  const arms = [];
  for (const side of [-1, 1]) {
    const arm = new THREE.Group();
    arm.position.set(side * 0.218, 1.40 - HIP_HEIGHT, 0);
    upper.add(arm);

    /* 肩球压扁一点藏进斜肩里，肩线交给躯干；上臂加粗到从正面能看见 */
    put(mJacket, new THREE.SphereGeometry(0.072, 10, 8), { y: -0.020, sy: 0.75 });
    put(mJacket, new THREE.CylinderGeometry(0.064, 0.052, 0.235, 12), { y: -0.128 });
    flush(arm);

    const elbow = new THREE.Group();
    elbow.position.y = -0.28;
    arm.add(elbow);

    /* 腕口与左腕赛博终端表带 */
    put(mJacket, new THREE.SphereGeometry(0.054, 10, 8), { y: 0.0 });
    put(mJacket, new THREE.CylinderGeometry(0.054, 0.048, 0.175, 12), { y: -0.095 });
    put(mTrim, new THREE.CylinderGeometry(0.054, 0.050, 0.036, 12), { y: -0.195 });
    if (side < 0) {
      put(mMetal, new THREE.CylinderGeometry(0.047, 0.046, 0.036, 10), { y: -0.228 });
      put(mMetal, new THREE.BoxGeometry(0.022, 0.095, 0.056), { x: -0.046, y: -0.145, z: 0 });
      put(mStripe, new THREE.BoxGeometry(0.022, 0.022, 0.012), { x: -0.044, y: -0.228, z: 0.012 });
      put(mStripe, new THREE.BoxGeometry(0.010, 0.064, 0.018), { x: -0.056, y: -0.145, z: 0.010 });
    }
    flush(elbow);

    /* 露指手套 + 皮肤手掌 */
    put(mLeather, loftY([
      { y: -0.214, hw: 0.039, hd: 0.027 },
      { y: -0.244, hw: 0.052, hd: 0.034 },
      { y: -0.292, hw: 0.051, hd: 0.033 },
    ], 10));
    put(mSkin, loftY([
      { y: -0.290, hw: 0.048, hd: 0.030 },
      { y: -0.338, hw: 0.040, hd: 0.025 },
      { y: -0.354, hw: 0.026, hd: 0.019 },
    ], 10));
    put(mSkin, roundedBox(0.028, 0.062, 0.030, 0.009, 2), {
      x: -side * 0.050, y: -0.270, z: 0.006, rz: side * 0.42,
    });
    flush(elbow);

    arms.push(arm);
    arm.userData.elbow = elbow;
  }

  /* --- 三把独立 3D 枪械模型（局部 +Z 为枪口前方） --- */
  const gun = new THREE.Group();
  const matGunDark = new THREE.MeshStandardMaterial({ color: 0x1c1f26, roughness: 0.36, metalness: 0.72, emissive: 0x06080b });
  const matGunGrip = new THREE.MeshStandardMaterial({ color: 0x16171d, roughness: 0.85, metalness: 0.06, emissive: 0x050507 });
  const matGunSteel = new THREE.MeshStandardMaterial({ color: 0x5c6475, roughness: 0.26, metalness: 0.82 });
  const matWood = new THREE.MeshStandardMaterial({ color: 0x4f301e, roughness: 0.72, metalness: 0.05 });
  const matOptic = new THREE.MeshBasicMaterial({ color: 0x3df0ff, toneMapped: false });

  const pistolModel = new THREE.Group();
  {
    const slide = new THREE.Mesh(new THREE.BoxGeometry(0.046, 0.042, 0.24), matGunSteel);
    slide.position.set(0, 0.024, 0.04);
    const frame = new THREE.Mesh(new THREE.BoxGeometry(0.042, 0.030, 0.21), matGunDark);
    frame.position.set(0, -0.006, 0.025);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.04, 8), matGunDark);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.022, 0.17);
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.038, 0.115, 0.052), matGunGrip);
    grip.position.set(0, -0.068, -0.045);
    grip.rotation.x = 0.22;
    const guard = new THREE.Mesh(new THREE.BoxGeometry(0.016, 0.028, 0.048), matGunDark);
    guard.position.set(0, -0.030, 0.018);
    const sight = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.012, 0.014), matOptic);
    sight.position.set(0, 0.049, 0.14);
    pistolModel.add(slide, frame, barrel, grip, guard, sight);
  }

  const smgModel = new THREE.Group();
  {
    const rec = new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.072, 0.28), matGunDark);
    rec.position.set(0, 0.022, 0.03);
    const shroud = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.028, 0.14, 10), matGunSteel);
    shroud.rotation.x = Math.PI / 2;
    shroud.position.set(0, 0.026, 0.23);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.06, 8), matGunDark);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.026, 0.32);
    const mag = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.155, 0.046), matGunDark);
    mag.position.set(0, -0.085, 0.11);
    mag.rotation.x = -0.18;
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.040, 0.115, 0.050), matGunGrip);
    grip.position.set(0, -0.065, -0.06);
    grip.rotation.x = 0.20;
    const foregrip = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.075, 0.034), matGunGrip);
    foregrip.position.set(0, -0.048, 0.20);
    const opticFrame = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.026, 0.052), matGunSteel);
    opticFrame.position.set(0, 0.070, 0.03);
    const opticDot = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.012, 0.054), matOptic);
    opticDot.position.set(0, 0.072, 0.03);
    const stock = new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.065, 0.13), matGunSteel);
    stock.position.set(0, 0.015, -0.16);
    smgModel.add(rec, shroud, barrel, mag, grip, foregrip, opticFrame, opticDot, stock);
    smgModel.visible = false;
  }

  const shotgunModel = new THREE.Group();
  {
    const rec = new THREE.Mesh(new THREE.BoxGeometry(0.060, 0.076, 0.24), matGunDark);
    rec.position.set(0, 0.018, 0.02);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.017, 0.42, 10), matGunSteel);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.034, 0.34);
    const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.36, 10), matGunDark);
    tube.rotation.x = Math.PI / 2;
    tube.position.set(0, 0.002, 0.31);
    const pump = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.17, 10), matWood);
    pump.rotation.x = Math.PI / 2;
    pump.position.set(0, 0.002, 0.26);
    const stock = new THREE.Mesh(new THREE.BoxGeometry(0.048, 0.095, 0.24), matWood);
    stock.position.set(0, -0.015, -0.20);
    stock.rotation.x = 0.14;
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.042, 0.10, 0.048), matGunGrip);
    grip.position.set(0, -0.058, -0.05);
    grip.rotation.x = 0.24;
    const bead = new THREE.Mesh(new THREE.BoxGeometry(0.010, 0.012, 0.014), matOptic);
    bead.position.set(0, 0.052, 0.54);
    const pad = new THREE.Mesh(new THREE.BoxGeometry(0.050, 0.100, 0.022), matGunGrip);
    pad.position.set(0, -0.032, -0.32);
    pad.rotation.x = 0.14;
    const shield = new THREE.Mesh(new THREE.BoxGeometry(0.038, 0.020, 0.24), matGunDark);
    shield.position.set(0, 0.048, 0.28);
    shotgunModel.add(rec, barrel, tube, pump, stock, grip, bead, pad, shield);
    shotgunModel.visible = false;
  }

  // 步枪：直接复用冲锋枪网格（不加几何），只拉长枪身
  const rifleModel = smgModel.clone();
  rifleModel.scale.set(1, 1, 1.35);
  rifleModel.visible = false;

  // 狙击枪：更长的枪身 + 一个简易瞄准镜（共享冲锋枪几何，不加新材质）
  const sniperModel = smgModel.clone();
  sniperModel.scale.set(1, 1, 1.6);
  {
    const scope = new THREE.Mesh(new THREE.CylinderGeometry(0.020, 0.024, 0.14, 10), matGunDark);
    scope.rotation.x = Math.PI / 2;
    scope.position.set(0, 0.086, 0.04);
    const lens = new THREE.Mesh(new THREE.BoxGeometry(0.020, 0.020, 0.012), matOptic);
    lens.position.set(0, 0.086, 0.115);
    const mountA = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.030, 0.020), matGunSteel);
    mountA.position.set(0, 0.058, -0.01);
    const mountB = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.030, 0.020), matGunSteel);
    mountB.position.set(0, 0.058, 0.09);
    const hood = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.022, 0.045, 10), matGunDark);
    hood.rotation.x = Math.PI / 2;
    hood.position.set(0, 0.086, 0.125);
    const bipodL = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.014, 0.14), matGunSteel);
    bipodL.position.set(-0.022, -0.022, 0.22);
    const bipodR = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.014, 0.14), matGunSteel);
    bipodR.position.set(0.022, -0.022, 0.22);
    sniperModel.add(scope, lens, mountA, mountB, hood, bipodL, bipodR);
  }
  sniperModel.visible = false;

  gun.add(pistolModel, smgModel, shotgunModel, rifleModel, sniperModel);
  gun.position.set(0, -0.30, 0.05);
  gun.rotation.x = Math.PI / 2;
  gun.visible = false;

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
  gun.add(muzzleFlash);

  // 挂到右手（肘组下面的手掌位置），跟着前臂一起动
  arms[1].userData.elbow.add(gun);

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
    arms, legs, gun,
    gunModels: { pistol: pistolModel, smg: smgModel, shotgun: shotgunModel, rifle: rifleModel, sniper: sniperModel },
    muzzleFlash, ring,
  };
}
