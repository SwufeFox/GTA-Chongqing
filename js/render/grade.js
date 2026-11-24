/* ============================================================
   render/grade.js — 最终胶片调色（一个全屏 Pass，无额外渲染）
   ------------------------------------------------------------
   放在 OutputPass 之后：
     RenderPass → UnrealBloomPass → OutputPass → GradePass
   OutputPass 已经把线性 HDR 做过 ACES + sRGB，因此这里拿到的是
   0..1 的显示域数值 —— lift/gamma/gain、对比、暗角、颗粒都按
   显示域调，比在线性域里硬套更符合直觉，也省掉一次解码。

   颜色取向：雾都的阴影偏青绿、高光偏暖（钠灯 + 霓虹 + 湿气），
   饱和度只加一点点，暗角很轻，颗粒不超过 ±2/255。
   ============================================================ */

/* 本文件不 import THREE，也不 import vendor 的 Pass：
   无头校验（_lookcheck.mjs）直接读档位表与着色器源码，不需要 node_modules。
   真正构造 Pass 的代码在 grade-pass.js（浏览器走 importmap 的 three）。 */

/**
 * 每档的调色参数。lookcheck 直接读这张表断言档位开关。
 *  - saturation / contrast / vignette：显示域的强度
 *  - aberration：色散强度（0 = 关；high 才开，≤1 px）
 *  - grain：颗粒振幅（显示域 0..1，0.006 ≈ 1.5/255）
 */
export const GRADE_PRESETS = {
  low: {
    saturation: 1.05, contrast: 1.035, vignette: 0.08,
    aberration: 0, grain: 0.0045,
  },
  medium: {
    saturation: 1.07, contrast: 1.05, vignette: 0.13,
    aberration: 0, grain: 0.0055,
  },
  high: {
    saturation: 1.09, contrast: 1.06, vignette: 0.14,
    aberration: 0.55, grain: 0.0062,
  },
};

/** 阴影偏青、高光偏暖：显示域上的 lift / gain（数组，构造 Pass 时再转 Vector3） */
export const GRADE_TINT = {
  lift: [-0.008, 0.001, 0.014],
  gain: [1.035, 1.0, 0.962],
};

/** 一档的最终 uniform 数值（纯函数：lookcheck 直接断言） */
export function gradeValues(tier) {
  const p = GRADE_PRESETS[tier] || GRADE_PRESETS.low;
  return {
    tier: GRADE_PRESETS[tier] ? tier : 'low',
    saturation: p.saturation,
    contrast: p.contrast,
    vignette: p.vignette,
    grain: p.grain,
    aberration: p.aberration,
    aberrationOn: p.aberration > 0,
  };
}

export const GRADE_FRAG = /* glsl */`
  uniform sampler2D tDiffuse;
  uniform float uTime;
  uniform float uSat;
  uniform float uContrast;
  uniform float uVignette;
  uniform float uGrain;
  uniform float uAberr;
  uniform vec3 uLift;
  uniform vec3 uGain;
  varying vec2 vUv;

  float gradeHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  void main() {
    vec2 c = vUv - 0.5;
    float d = length(c) * 2.0;           // 0 中心 → 1 边中点 → 1.41 角

    vec3 col;
    #ifdef GRADE_ABERR
      /* 径向色散：边缘约 1 px，中心几乎为零 */
      vec2 off = c * d * uAberr * 0.0016;
      col.r = texture2D(tDiffuse, clamp(vUv + off, 0.001, 0.999)).r;
      col.g = texture2D(tDiffuse, vUv).g;
      col.b = texture2D(tDiffuse, clamp(vUv - off, 0.001, 0.999)).b;
    #else
      col = texture2D(tDiffuse, vUv).rgb;
    #endif

    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));

    /* lift：只抬暗部（青绿），gain：整体推暖高光 */
    col += uLift * (1.0 - smoothstep(0.0, 0.42, l));
    col *= uGain;

    /* 饱和度（保亮度）+ 围绕 0.5 的轻对比 */
    col = mix(vec3(l), col, uSat);
    col = (col - 0.5) * uContrast + 0.5;

    /* 暗角：形状按屏幕椭圆，不做 aspect 修正（额角更暗一点点更好看） */
    col *= 1.0 - uVignette * smoothstep(0.55, 1.3, d);

    /* 颗粒：逐帧动画，振幅 ≤ 1.6/255 */
    float g = gradeHash(vUv * vec2(1837.0, 1133.0) + uTime * 91.7) - 0.5;
    col += g * uGrain;

    gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
  }
`;

export const GRADE_VERT = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;
