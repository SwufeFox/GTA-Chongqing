import { OutputPass } from '../../vendor/postprocessing/OutputPass.js';
import { UnrealBloomPass } from '../../vendor/postprocessing/UnrealBloomPass.js';

export class SceneBloomPass extends UnrealBloomPass {
  constructor(resolution, strength, radius, threshold) {
    super(resolution, strength, radius, threshold);
    // Fullscreen passes only need color. OutputPass will composite the result.
    for (const target of [this.renderTargetBright, ...this.renderTargetsHorizontal, ...this.renderTargetsVertical]) {
      target.depthBuffer = false;
    }
    this.blendMaterial.visible = false;
  }

  setSize(width, height) {
    // The vendor pass halves its input again for the first mip.
    super.setSize(Math.max(160, Math.floor(width * 0.5)), Math.max(120, Math.floor(height * 0.5)));
  }
}

export class BloomOutputPass extends OutputPass {
  constructor(bloomPass) {
    super();
    this.bloomPass = bloomPass;
    this.uniforms.tBloom = { value: null };
    this.uniforms.bloomEnabled = { value: false };
    // Three r169 blends the composite with SRC_ALPHA, ONE in linear HDR.
    // Do the same addition while fetching the scene for tone mapping.
    this.material.fragmentShader = this.material.fragmentShader
      .replace('uniform sampler2D tDiffuse;', `
        uniform sampler2D tDiffuse;
        uniform sampler2D tBloom;
        uniform bool bloomEnabled;`)
      .replace('gl_FragColor = texture2D( tDiffuse, vUv );', `
        gl_FragColor = texture2D( tDiffuse, vUv );
        if ( bloomEnabled ) {
          vec4 bloom = texture2D( tBloom, vUv );
          gl_FragColor += bloom * bloom.a;
        }`);
  }

  render(renderer, writeBuffer, readBuffer) {
    this.uniforms.bloomEnabled.value = this.bloomPass.enabled;
    this.uniforms.tBloom.value = this.bloomPass.enabled ? this.bloomPass.renderTargetsHorizontal[0].texture : null;
    super.render(renderer, writeBuffer, readBuffer);
  }
}
