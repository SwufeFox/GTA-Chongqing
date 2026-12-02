import { ShaderChunk } from '../../vendor/three.module.js';

function guardLocalLight(source, name) {
  const assignment = `${name} = ${name}s[ i ];`;
  const start = source.indexOf(assignment);
  if (start === -1) return source;
  const body = start + assignment.length;
  const end = source.indexOf('\n\t}\n\t#pragma unroll_loop_end', body);
  if (end === -1) return source;

  // Match Three's finite light cutoff. Keeping the slots fixed lets flashes and
  // headlights turn on without changing the shader program's light counts.
  return source.slice(0, body) + /* glsl */ `
    if (any(notEqual(${name}.color, vec3(0.0)))) {
      vec3 localLightOffset = ${name}.position - geometryPosition;
      if (${name}.distance <= 0.0 || dot(localLightOffset, localLightOffset) < ${name}.distance * ${name}.distance) {
${source.slice(body + 1, end)}
      }
    }` + source.slice(end);
}

const lighting = ShaderChunk.lights_fragment_begin;
ShaderChunk.lights_fragment_begin = guardLocalLight(guardLocalLight(lighting, 'pointLight'), 'spotLight');
