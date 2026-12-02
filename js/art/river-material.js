import * as THREE from '../../vendor/three.module.js';
import { DAY } from './palette.js';

const waveSpeeds = [1.03, 1.47, 2.32, 3.76]; // radians per second
const fullTurn = Math.PI * 2;

const vertexShader = /* glsl */ `
  #include <fog_pars_vertex>

  varying vec3 vWorldPosition;

  void main() {
    vec4 vertex = vec4(position, 1.0);
    vWorldPosition = (modelMatrix * vertex).xyz;
    vec4 mvPosition = modelViewMatrix * vertex;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;

const fragmentShader = /* glsl */ `
  #include <fog_pars_fragment>

  uniform sampler2D distanceMap;
  uniform vec2 mapOrigin;
  uniform vec2 inverseMapExtent;
  uniform vec4 wavePhase;
  uniform vec3 skyColor;
  uniform vec3 sunColor;
  uniform vec3 sunDirection;
  uniform float day;
  uniform float rain;

  varying vec3 vWorldPosition;

  vec3 rippleNormal(vec2 worldXZ) {
    const vec2 wind = vec2(0.95, 0.31);
    const vec2 crosswind = vec2(-0.37, 0.93);
    const vec2 chop = vec2(0.70, -0.72);
    const vec2 rainRipple = vec2(0.21, 0.98);
    // Spatial frequencies are in radians per metre. Fade frequencies that
    // span a large fraction of a cycle across one grazing-angle pixel.
    vec4 phase = vec4(
      dot(worldXZ, wind) * 0.48,
      dot(worldXZ, crosswind) * 0.89,
      dot(worldXZ, chop) * 1.61,
      dot(worldXZ, rainRipple) * 4.19
    );
    vec4 resolved = 1.0 - smoothstep(vec4(0.65), vec4(3.14), fwidth(phase));
    vec4 slope = cos(phase - wavePhase) * resolved;
    slope *= vec4(0.026, 0.019, 0.016 + 0.012 * rain, 0.006 + 0.030 * rain);
    vec2 tilt = slope.x * wind + slope.y * crosswind + slope.z * chop + slope.w * rainRipple;
    return normalize(vec3(-tilt.x, 1.0, -tilt.y));
  }

  void main() {
    vec2 worldXZ = vWorldPosition.xz;
    float bankDistance = texture2D(distanceMap, (worldXZ - mapOrigin) * inverseMapExtent).r;
    float margin = 1.0 - smoothstep(0.0, 0.68, bankDistance);

    // Coordinates are metres from Jiefangbei. Tint the Jialing side of
    // Yuzhong, then let the tint dissipate around the Chaotianmen confluence.
    float divideZ = mix(-290.0, 1160.0, smoothstep(2900.0, 4600.0, -worldXZ.x));
    float northChannel = 1.0 - smoothstep(-180.0, 210.0, worldXZ.y - divideZ);
    float downstream = smoothstep(830.0, 1880.0, worldXZ.x);
    float northeast = smoothstep(-2000.0, -400.0, worldXZ.x)
                    * (1.0 - smoothstep(-2400.0, -1520.0, worldXZ.y));
    float jialing = northChannel * (1.0 - max(downstream, northeast));
    vec3 deepWater = mix(vec3(0.133, 0.146, 0.128), vec3(0.087, 0.138, 0.104), jialing);
    vec3 water = mix(deepWater, vec3(0.245, 0.187, 0.116), 0.84 * margin);
    water *= mix(0.24, 0.93, day) * (1.0 - 0.17 * rain);
    water *= mix(vec3(1.0), sunColor, 0.16 * day * (1.0 - rain));

    vec3 normal = rippleNormal(worldXZ);
    vec3 viewDirection = normalize(cameraPosition - vWorldPosition);
    float grazing = 1.0 - clamp(dot(normal, viewDirection), 0.0, 1.0);
    float grazingSquared = grazing * grazing;
    float fresnel = 0.025 + 0.51 * grazingSquared * grazingSquared * grazing;
    vec3 reflection = skyColor * mix(0.49, 0.34, rain);
    vec3 color = mix(water, reflection, fresnel);

    float sunAlignment = max(dot(reflect(-sunDirection, normal), viewDirection), 0.0);
    float aboveHorizon = smoothstep(-0.045, 0.07, sunDirection.y);
    float glint = pow(sunAlignment, mix(64.0, 26.0, rain));
    color += sunColor * glint * aboveHorizon * (0.06 + 0.30 * day) * (1.0 - 0.79 * rain);

    // 夜间两江沿岸钠灯与霓虹倒影波光（GTA4 暗夜海港 + 重庆两江夜景层次）
    float nightFactor = clamp(1.0 - day * 1.45, 0.0, 1.0);
    if (nightFactor > 0.01) {
      vec2 shimmerUv = worldXZ * 0.032 + normal.xz * 7.5;
      float bandA = sin(shimmerUv.x * 2.1 + shimmerUv.y * 0.7 + wavePhase.x * 0.6);
      float bandB = sin(shimmerUv.x * 0.9 - shimmerUv.y * 2.6 + wavePhase.y * 0.8);
      float sparkle = smoothstep(0.42, 0.96, bandA * 0.55 + bandB * 0.45);
      float shoreGlow = (0.18 + 0.82 * margin) * (0.35 + 0.65 * fresnel);
      vec3 cityHue = mix(vec3(1.0, 0.58, 0.22), vec3(0.92, 0.28, 0.36), smoothstep(0.65, 0.95, bandB));
      color += cityHue * sparkle * shoreGlow * nightFactor * (0.14 + 0.10 * rain);
    }

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

export function createRiverMaterial({ distanceMap, worldMinX, worldMinZ, worldWidth, worldDepth }) {
  const wavePhase = new THREE.Vector4(0.2, 1.9, 3.6, 5.2);
  const uniforms = {
    ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    distanceMap: { value: distanceMap },
    mapOrigin: { value: new THREE.Vector2(worldMinX, worldMinZ) },
    inverseMapExtent: { value: new THREE.Vector2(1 / worldWidth, 1 / worldDepth) },
    wavePhase: { value: wavePhase },
    skyColor: { value: new THREE.Color(DAY.skyHor) },
    sunColor: { value: new THREE.Color(DAY.sun) },
    sunDirection: { value: new THREE.Vector3(0.45, 0.72, 0.35).normalize() },
    day: { value: 1 },
    rain: { value: 0 },
  };
  const material = new THREE.ShaderMaterial({
    name: 'Chongqing rivers',
    uniforms,
    vertexShader,
    fragmentShader,
    fog: true,
  });

  function advance(dt) {
    // Wrap the individual phases so GPU precision stays stable over long plays.
    wavePhase.set(
      (wavePhase.x + waveSpeeds[0] * dt) % fullTurn,
      (wavePhase.y + waveSpeeds[1] * dt) % fullTurn,
      (wavePhase.z + waveSpeeds[2] * dt) % fullTurn,
      (wavePhase.w + waveSpeeds[3] * dt) % fullTurn,
    );
  }

  function setLighting({ skyColor, sunColor, sunDirection, day, rain }) {
    uniforms.skyColor.value.set(skyColor);
    uniforms.sunColor.value.set(sunColor);
    uniforms.sunDirection.value.copy(sunDirection);
    uniforms.day.value = day;
    uniforms.rain.value = rain;
  }

  return { material, advance, setLighting };
}
