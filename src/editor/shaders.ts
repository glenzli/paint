import { blendColorGlsl } from './blend';
import { maxFillStops } from './fill';
import { workingRgbGlsl } from './wide-color';

export const rasterVertex = [
  '#version 300 es',
  'layout(location=0) in vec2 position;',
  'layout(location=1) in vec2 sampleAt;',
  'layout(location=2) in float weight;',
  'uniform vec4 view;',
  'out vec2 uv;',
  'out vec3 maskPosition;',
  'void main() {',
  '  vec2 p = (position - view.xy) / view.zw;',
  '  maskPosition = vec3(p, 1.0) * weight;',
  '  gl_Position = vec4((p.x * 2.0 - 1.0) * weight, (1.0 - p.y * 2.0) * weight, 0, weight);',
  '  uv = sampleAt;',
  '}',
].join('\n');

export const maskSampling = `
uniform sampler2D coverage;
uniform vec4 coverageRegion;
uniform bool useCoverage;
uniform bool coverageRed;
float maskAt(vec2 position) {
  vec2 sampleAt = (position - coverageRegion.xy) / coverageRegion.zw;
  if (any(lessThan(sampleAt, vec2(0))) || any(greaterThanEqual(sampleAt, vec2(1)))) return 0.0;
  vec4 value = texture(coverage, sampleAt);
  return coverageRed ? value.r : value.a;
}
`;

export const rasterFragment = [
  '#version 300 es',
  'precision highp float;',
  'precision highp sampler2D;',
  'in vec2 uv;',
  'in vec3 maskPosition;',
  'out vec4 pixel;',
  'uniform sampler2D image;',
  'uniform sampler2D backdrop;',
  'uniform float opacity;',
  'uniform int sourceConversion;',
  'uniform int fillMode;',
  'uniform int fillStopCount;',
  'uniform vec2 fillSize;',
  'uniform vec4 fillLine;',
  `uniform vec4 fillColors[${maxFillStops}];`,
  `uniform float fillStops[${maxFillStops}];`,
  maskSampling,
  blendColorGlsl,
  workingRgbGlsl,
  `vec4 fillColor() {
    if (fillMode == 1) return fillColors[0];
    vec2 delta = (uv - fillLine.xy) * fillSize;
    vec2 direction = (fillLine.zw - fillLine.xy) * fillSize;
    float distanceSquared = max(dot(direction, direction), 1e-6);
    float position = fillMode == 3 ? sqrt(dot(delta, delta) / distanceSquared) : dot(delta, direction) / distanceSquared;
    position = clamp(position, 0.0, 1.0);
    for (int index = 1; index < ${maxFillStops}; index++) {
      if (index >= fillStopCount) break;
      float end = fillStops[index];
      if (position <= end) {
        float start = fillStops[index - 1];
        return mix(fillColors[index - 1], fillColors[index], (position - start) / max(end - start, 1e-6));
      }
    }
    return fillColors[fillStopCount - 1];
  }
  void main() {
    vec4 source = fillMode == 0 ? texture(image, uv) : fillColor();
    if (sourceConversion != 0 && source.a > 0.0) {
      source.rgb = convertWorkingRgb(clamp(source.rgb / source.a, 0.0, 1.0), sourceConversion > 0) * source.a;
    }
    source *= opacity * (useCoverage ? maskAt(maskPosition.xy / maskPosition.z) : 1.0);
    if (layerBlend == 0) { pixel = source; return; }
    vec4 base = texelFetch(backdrop, ivec2(gl_FragCoord.xy), 0);
    if (source.a == 0.0) { pixel = base; return; }
    if (base.a == 0.0) { pixel = source; return; }
    vec3 mixed = blendColor(clamp(base.rgb / base.a, 0.0, 1.0), clamp(source.rgb / source.a, 0.0, 1.0));
    pixel = vec4(base.rgb * (1.0 - source.a) + source.rgb * (1.0 - base.a) + mixed * base.a * source.a,
      source.a + base.a * (1.0 - source.a));
  }`,
].join('\n');

export const screenVertex = [
  '#version 300 es',
  'out vec2 uv;',
  'void main() {',
  '  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);',
  '  gl_Position = vec4(uv * 2.0 - 1.0, 0, 1);',
  '}',
].join('\n');

export const screenFragment = [
  '#version 300 es',
  'precision highp float;',
  'precision highp sampler2D;',
  'precision highp sampler3D;',
  'in vec2 uv;',
  'out vec4 pixel;',
  'uniform sampler2D image;',
  'uniform vec4 outputRegion;',
  'uniform bool cameraPreview;',
  'uniform sampler2D overview;',
  'uniform vec4 overviewRegion;',
  'uniform bool hasOverview;',
  'uniform sampler3D proofLookup;',
  'uniform float proofEdge;',
  'uniform vec4 proofBounds;',
  'uniform bool convertToSrgb;',
  workingRgbGlsl,
  `bool withinImage(vec2 p) {
    return all(greaterThanEqual(p, vec2(0.0))) && all(lessThan(p, vec2(1.0)));
  }`,
  `void main() {
    vec2 location = outputRegion.xy + uv * outputRegion.zw;
    if (!cameraPreview || withinImage(location)) {
      pixel = texture(image, location);
    } else {
      vec2 fallback = overviewRegion.xy + uv * overviewRegion.zw;
      if (!hasOverview || !withinImage(fallback)) { pixel = vec4(0.0); return; }
      pixel = texture(overview, fallback);
    }
    if (proofEdge > 0.0 && all(greaterThanEqual(uv, proofBounds.xy)) && all(lessThan(uv, proofBounds.zw))) {
      vec3 onPaper = clamp(pixel.rgb + vec3(1.0 - pixel.a), 0.0, 1.0);
      vec3 location = (onPaper * (proofEdge - 1.0) + 0.5) / proofEdge;
      pixel = vec4(texture(proofLookup, location).rgb, 1.0);
    }
    if (convertToSrgb && pixel.a > 0.0) pixel.rgb = convertWorkingRgb(clamp(pixel.rgb / pixel.a, 0.0, 1.0), false) * pixel.a;
  }`,
].join('\n');

export const layerCompositeFragment = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 pixel;
uniform sampler2D image;
uniform sampler2D backdrop;
uniform float opacity;
uniform bool replaceBackdrop;
${maskSampling}
${blendColorGlsl}
void main() {
  float strength = opacity * (useCoverage ? maskAt(vec2(uv.x, 1.0 - uv.y)) : 1.0);
  vec4 content = texture(image, uv);
  if (replaceBackdrop) {
    vec4 base = texelFetch(backdrop, ivec2(gl_FragCoord.xy), 0);
    pixel = mix(base, content, strength);
    return;
  }
  vec4 source = content * strength;
  if (layerBlend == 0) { pixel = source; return; }
  vec4 base = texelFetch(backdrop, ivec2(gl_FragCoord.xy), 0);
  if (source.a == 0.0) { pixel = base; return; }
  if (base.a == 0.0) { pixel = source; return; }
  vec3 mixed = blendColor(clamp(base.rgb / base.a, 0.0, 1.0), clamp(source.rgb / source.a, 0.0, 1.0));
  pixel = vec4(base.rgb * (1.0 - source.a) + source.rgb * (1.0 - base.a) + mixed * base.a * source.a,
    source.a + base.a * (1.0 - source.a));
}`;
