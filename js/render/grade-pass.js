/* ============================================================
   render/grade-pass.js — 调色 Pass 的 THREE 侧（浏览器用）
   ------------------------------------------------------------
   纯数据 / 着色器源码在 grade.js（无 THREE 依赖，可无头校验）。
   这里只做一件事：把档位数值灌进 ShaderPass 的 uniform。
   ============================================================ */

import * as THREE from '../../vendor/three.module.js';
import { ShaderPass } from '../../vendor/postprocessing/ShaderPass.js';
import { GRADE_FRAG, GRADE_VERT, GRADE_TINT, gradeValues } from './grade.js';

/** 构造一个全屏调色 Pass（uniform 对象长期复用，切换档位只改值） */
export function createGradePass() {
  const pass = new ShaderPass({
    name: 'GradeShader',
    uniforms: {
      tDiffuse: { value: null },
      uTime: { value: 0 },
      uSat: { value: 1 },
      uContrast: { value: 1 },
      uVignette: { value: 0 },
      uGrain: { value: 0 },
      uAberr: { value: 0 },
      uLift: { value: new THREE.Vector3().fromArray(GRADE_TINT.lift) },
      uGain: { value: new THREE.Vector3().fromArray(GRADE_TINT.gain) },
    },
    vertexShader: GRADE_VERT,
    fragmentShader: GRADE_FRAG,
  });
  pass.enabled = true;
  return pass;
}

/**
 * 按档位套参数。返回实际生效的档位（非法档位回落到 low）。
 * 色散用 define 开关：低/中档完全不付出额外采样。
 */
export function applyGradePreset(pass, tier) {
  const v = gradeValues(tier);
  const u = pass.uniforms;
  u.uSat.value = v.saturation;
  u.uContrast.value = v.contrast;
  u.uVignette.value = v.vignette;
  u.uGrain.value = v.grain;
  u.uAberr.value = v.aberration;
  const hasAberr = !!(pass.material.defines && pass.material.defines.GRADE_ABERR !== undefined);
  if (v.aberrationOn !== hasAberr) {
    if (v.aberrationOn) pass.material.defines = { GRADE_ABERR: '' };
    else delete pass.material.defines.GRADE_ABERR;
    pass.material.needsUpdate = true;
  }
  return v;
}
