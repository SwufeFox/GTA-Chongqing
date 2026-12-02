const roadPaint = /* glsl */ `
  vec2 meters = vRoadUv * 4.0;
  vec2 footprint = max(fwidth(meters), vec2(0.006));
  if (vRoadMarking.z > 0.0) {
    float width = vRoadMarking.x * 0.1;
    float lanes = vRoadMarking.y;
    float middle = meters.x - 0.5 * width;
    float across = abs(middle);
    float major = step(1.5, vRoadMarking.z);
    float oneWay = step(2.5, vRoadMarking.z);
    float storySpan = step(3.5, vRoadMarking.z);
    float edge = min(meters.x, width - meters.x);
    float resolved = 1.0 - smoothstep(0.12, 0.7, footprint.x);
    float white = major * (1.0 - smoothstep(0.055, 0.055 + footprint.x, abs(edge - mix(0.34, 0.54, storySpan))));
    float centering = mix(0.0, 0.10, step(9.0, width));
    float yellow = major * (1.0 - oneWay) * (1.0 - smoothstep(0.042, 0.042 + footprint.x, abs(across - centering)));
    if (lanes > 2.0 || (oneWay > 0.0 && lanes > 1.0) || storySpan > 0.0) {
      float laneWidth = width / lanes;
      float offset = mix(middle, meters.x, oneWay);
      float line = mix(abs(fract(offset / laneWidth + 0.5) - 0.5) * laneWidth, across, storySpan);
      float period = mix(8.0, 12.0, storySpan);
      float dash = abs(fract(meters.y / period) - 0.5) * period;
      float dashLength = mix(1.5, 2.5, storySpan);
      float dashAlpha = (1.0 - smoothstep(dashLength, dashLength + footprint.y, dash)) * (1.0 - smoothstep(1.0, 3.0, footprint.y));
      float interior = step(1.0, edge) * max(oneWay, step(1.0, across));
      white = max(white, interior * dashAlpha * (1.0 - smoothstep(0.052, 0.052 + footprint.x, line)));
    }
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.205, 0.184, 0.142), white * resolved * 0.75);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.224, 0.163, 0.056), yellow * resolved * 0.82);
  }
`;

/** Road UVs are in 4 m units. Road marking attributes are width in decimeters, lane count and paint type. */
export function addRoadPaint(material) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec3 roadMarking;
        varying vec3 vRoadMarking;
        varying vec2 vRoadUv;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vRoadMarking = roadMarking;
        vRoadUv = uv;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vRoadMarking;
        varying vec2 vRoadUv;`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${roadPaint}`);
  };
}
