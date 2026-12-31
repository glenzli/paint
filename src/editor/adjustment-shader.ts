import { blendColorGlsl } from './blend';
import { curveResolution } from './curves';
import { effectCodes } from './effect-uniforms';
import { maskSampling } from './shaders';

export const maxGaussianTaps = 24;

export const adjustmentFragment = [
  '#version 300 es',
  ...Object.entries(effectCodes).map(([name, code]) => '#define FX_' + name + ' ' + code),
  '#define CURVE_SIZE ' + curveResolution,
  '#define GAUSSIAN_TAPS ' + maxGaussianTaps,
  String.raw`
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
in vec2 uv;
out vec4 pixel;
uniform sampler2D image, curves, blurred;
uniform sampler3D lookup;
uniform vec4 view, region;
uniform vec4 p[10];
uniform float opacity, feather;
uniform float blurStep, blurWeights[GAUSSIAN_TAPS + 1];
uniform bool masked;
uniform int effect, blurTaps;
uniform vec3 workingLuma;

${maskSampling}
${blendColorGlsl}

float luma(vec3 c) { return dot(c, workingLuma); }

vec3 linearize(vec3 c) {
  return mix(c / 12.92, pow((c + .055) / 1.055, vec3(2.4)), step(vec3(.04045), c));
}

vec3 encode(vec3 c) {
  return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - .055, step(vec3(.0031308), c));
}

vec3 expose(vec3 c, float ev, float offset, float gamma) {
  vec3 linear = clamp(linearize(clamp(c, 0.0, 1.0)) * exp2(ev) + offset, 0.0, 1.0);
  return encode(pow(linear, vec3(1.0 / gamma)));
}

vec3 saturation(vec3 c, float gain) { return mix(vec3(luma(c)), c, gain); }

vec3 lightness(vec3 c, float amount) {
  return amount >= 0.0 ? mix(c, vec3(1.0), amount) : c * (1.0 + amount);
}

vec3 whiteBalance(vec3 c, float temperature, float tint) {
  vec3 gains = exp2(vec3(.34 * temperature + .11 * tint, -.24 * tint, -.38 * temperature + .10 * tint));
  return encode(clamp(linearize(c) * gains, 0.0, 1.0));
}

vec3 vivid(vec3 c, float amount, float sat) {
  float chroma = max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b);
  return saturation(c, 1.0 + sat + amount * (1.0 - chroma) * .85);
}

vec3 hsl(vec3 c) {
  float top = max(max(c.r, c.g), c.b);
  float bottom = min(min(c.r, c.g), c.b);
  float d = top - bottom;
  float l = .5 * (top + bottom);
  if (d < .00001) return vec3(0.0, 0.0, l);
  float h = top == c.r ? (c.g - c.b) / d : top == c.g ? 2.0 + (c.b - c.r) / d : 4.0 + (c.r - c.g) / d;
  return vec3(fract(h / 6.0), d / max(.00001, 1.0 - abs(2.0 * l - 1.0)), l);
}

vec3 fromHsl(vec3 c) {
  vec3 hue = clamp(abs(mod(c.x * 6.0 + vec3(0, 4, 2), 6.0) - 3.0) - 1.0, 0.0, 1.0);
  float chroma = (1.0 - abs(2.0 * c.z - 1.0)) * c.y;
  return (hue - .5) * chroma + c.z;
}

float hueWeight(float h, int band) {
  float d = abs(h - float(band) / 6.0);
  return 1.0 - smoothstep(.045, .155, min(d, 1.0 - d));
}

vec3 withLuma(vec3 c, float desired) {
  return clamp(c + desired - luma(c), 0.0, 1.0);
}

vec3 blurredColor(vec3 center) {
  if (blurTaps == 0) return center;
  vec4 sampleColor = texture(blurred, uv) * blurWeights[0];
  for (int i = 1; i <= GAUSSIAN_TAPS; i++) {
    if (i > blurTaps) break;
    vec2 offset = vec2(0.0, blurStep * float(i));
    sampleColor += (texture(blurred, uv + offset) + texture(blurred, uv - offset)) * blurWeights[i];
  }
  return sampleColor.a > .00001 ? sampleColor.rgb / sampleColor.a : center;
}

vec3 denoisedColor(vec3 center) {
  if (p[0].x == 0.0) return center;
  const vec2 directions[8] = vec2[8](vec2(1, 0), vec2(-1, 0), vec2(0, 1), vec2(0, -1),
    vec2(.7071, .7071), vec2(-.7071, .7071), vec2(.7071, -.7071), vec2(-.7071, -.7071));
  vec2 radius = p[0].y / view.zw;
  float sigma = mix(.22, .025, p[0].z);
  float inverseVariance = .5 / (sigma * sigma);
  vec3 sum = center;
  float total = 1.0;
  for (int ring = 1; ring <= 2; ring++) {
    float distance = .5 * float(ring);
    float spatial = ring == 1 ? .72 : .32;
    for (int i = 0; i < 8; i++) {
      vec4 neighbor = texture(image, uv + directions[i] * radius * distance);
      if (neighbor.a < .00001) continue;
      vec3 color = neighbor.rgb / neighbor.a;
      vec3 difference = color - center;
      float weight = spatial * neighbor.a * exp(-dot(difference * difference, vec3(.25, .5, .25)) * inverseVariance);
      sum += color * weight;
      total += weight;
    }
  }
  return mix(center, sum / total, p[0].x);
}

float level(float value, vec4 levels, float outputWhite) {
  float inputValue = clamp((value - levels.x) / (levels.y - levels.x), 0.0, 1.0);
  return mix(levels.w, outputWhite, pow(inputValue, 1.0 / levels.z));
}

float sampleCurve(float value, int band) {
  float index = clamp(value, 0.0, 1.0) * float(CURVE_SIZE - 1);
  int left = int(index);
  int right = min(left + 1, CURVE_SIZE - 1);
  return mix(texelFetch(curves, ivec2(left, 0), 0)[band], texelFetch(curves, ivec2(right, 0), 0)[band], fract(index));
}

vec3 sampleCube(vec3 c) {
  if (p[0].y < 2.0 || p[0].x == 0.0) return c;
  int last = int(p[0].y) - 1;
  vec3 coordinate = clamp((c - p[1].rgb) / (p[2].rgb - p[1].rgb), 0.0, 1.0) * float(last);
  ivec3 a = ivec3(coordinate);
  ivec3 b = min(a + 1, last);
  vec3 w = fract(coordinate);
  vec3 low = mix(
    mix(texelFetch(lookup, a, 0).rgb, texelFetch(lookup, ivec3(b.x, a.yz), 0).rgb, w.x),
    mix(texelFetch(lookup, ivec3(a.x, b.y, a.z), 0).rgb, texelFetch(lookup, ivec3(b.xy, a.z), 0).rgb, w.x), w.y);
  vec3 high = mix(
    mix(texelFetch(lookup, ivec3(a.xy, b.z), 0).rgb, texelFetch(lookup, ivec3(b.x, a.y, b.z), 0).rgb, w.x),
    mix(texelFetch(lookup, ivec3(a.x, b.yz), 0).rgb, texelFetch(lookup, b, 0).rgb, w.x), w.y);
  return mix(c, mix(low, high, w.z), p[0].x);
}

vec2 neighborhoodSample(vec2 offset, float center, float tolerance) {
  vec4 s = texture(image, uv + offset);
  float value = luma(s.rgb) / max(s.a, .00001);
  float weight = s.a * (1.0 - smoothstep(.03, tolerance, abs(value - center)));
  return vec2(value * weight, weight);
}

float localDetail(float center, float radius, float tolerance) {
  vec2 d = radius / view.zw;
  vec2 sum = vec2(center, 1.0) + neighborhoodSample(vec2(d.x, 0), center, tolerance)
    + neighborhoodSample(vec2(-d.x, 0), center, tolerance) + neighborhoodSample(vec2(0, d.y), center, tolerance)
    + neighborhoodSample(vec2(0, -d.y), center, tolerance);
  return center - sum.x / sum.y;
}

vec3 grade(vec3 c) {
  float l = luma(c);
  if (effect == FX_tone) {
    vec3 leveled = clamp((c - p[1].x) / (p[1].y - p[1].x), 0.0, 1.0);
    leveled = pow(leveled, vec3(1.0 / p[0].w));
    vec3 exposed = encode(clamp(linearize(leveled) * exp2(p[0].x), 0.0, 1.0));
    return saturation((exposed - .5) * p[0].y + .5, p[0].z);
  }
  if (effect == FX_light) {
    c = expose(whiteBalance(c, p[1].z, p[1].w), p[0].x, 0.0, 1.0);
    l = luma(c);
    float offset = .35 * (p[0].z * (1.0 - smoothstep(.06, .63, l)) * smoothstep(0.0, .15, l)
      + p[0].w * smoothstep(.36, .93, l) * (1.0 - smoothstep(.88, 1.0, l)))
      + .23 * (p[1].x * (1.0 - smoothstep(.0, .31, l)) + p[1].y * smoothstep(.65, 1.0, l));
    return vivid(clamp((c - .5) * (1.0 + p[0].y) + .5 + offset, 0.0, 1.0), p[2].y, p[2].x);
  }
  if (effect == FX_brightnessContrast) return (lightness(c, p[0].x) - .5) * (1.0 + p[0].y) + .5;
  if (effect == FX_levels) {
    vec3 rgb = vec3(level(c.r, p[0], p[4].x), level(c.g, p[0], p[4].x), level(c.b, p[0], p[4].x));
    return vec3(level(rgb.r, p[1], p[4].y), level(rgb.g, p[2], p[4].z), level(rgb.b, p[3], p[4].w));
  }
  if (effect == FX_curves) {
    return vec3(sampleCurve(sampleCurve(c.r, 0), 1), sampleCurve(sampleCurve(c.g, 0), 2), sampleCurve(sampleCurve(c.b, 0), 3));
  }
  if (effect == FX_exposure) return expose(c, p[0].x, p[0].y, p[0].z);
  if (effect == FX_shadowsHighlights) {
    float shadows = p[0].x * (1.0 - smoothstep(0.0, p[0].z, l));
    float highlights = p[0].y * smoothstep(1.0 - p[0].w, 1.0, l);
    return c + .56 * (shadows * (1.0 - l) - highlights * l);
  }
  if (effect == FX_whiteBalance) return whiteBalance(c, p[0].x, p[0].y);
  if (effect == FX_hueSaturation) {
    vec3 color = hsl(c);
    vec3 delta = p[0].xyz;
    for (int i = 0; i < 6; ++i) {
      delta += p[i + 1].xyz * hueWeight(color.x, i) * smoothstep(.03, .25, color.y);
    }
    color.x = fract(color.x + delta.x);
    color.y = clamp(color.y * (1.0 + delta.y), 0.0, 1.0);
    color.z = clamp(lightness(vec3(color.z), clamp(delta.z, -1.0, 1.0)).x, 0.0, 1.0);
    return fromHsl(color);
  }
  if (effect == FX_vibrance) return vivid(c, p[0].x, p[0].y);
  if (effect == FX_colorBalance) {
    float low = 1.0 - smoothstep(.12, .55, l);
    float high = smoothstep(.45, .88, l);
    vec3 mixed = c + .35 * (p[0].rgb * low + p[1].rgb * (1.0 - low - high) + p[2].rgb * high);
    return p[3].x > .5 ? withLuma(mixed, l) : mixed;
  }
  if (effect == FX_blackWhite) {
    vec3 color = hsl(c);
    float offset = 0.0;
    for (int i = 0; i < 6; ++i) offset += hueWeight(color.x, i) * p[i].x;
    return vec3(l + .5 * offset * color.y);
  }
  if (effect == FX_photoFilter) {
    vec3 filtered = c * mix(vec3(1), p[0].rgb, p[0].w);
    return p[1].x > .5 ? withLuma(filtered, l) : filtered;
  }
  if (effect == FX_channelMixer) {
    vec4 source = vec4(c, 1);
    vec3 result = vec3(dot(p[0], source), dot(p[1], source), dot(p[2], source));
    return p[3].x > .5 ? result.rrr : result;
  }
  if (effect == FX_selectiveColor) {
    vec3 color = hsl(c);
    vec4 change = vec4(0);
    float chromatic = smoothstep(.04, .6, color.y);
    for (int i = 0; i < 6; ++i) change += hueWeight(color.x, i) * chromatic * p[i + 1];
    change += smoothstep(.55, .98, l) * p[7] + (1.0 - abs(2.0 * l - 1.0)) * (1.0 - chromatic) * p[8]
      + (1.0 - smoothstep(.02, .45, l)) * p[9];
    vec3 shift = change.rgb + change.a;
    if (p[0].x > .5) shift *= mix(c, 1.0 - c, step(vec3(0), shift));
    return c - .78 * shift;
  }
  if (effect == FX_colorLookup) return sampleCube(c);
  if (effect == FX_detail) {
    float detail = 0.0;
    if (p[0].x != 0.0) detail += p[0].x * localDetail(l, 2.0, .22);
    if (p[0].y != 0.0) detail += p[0].y * localDetail(l, 11.0, .34) * (1.0 - abs(2.0 * l - 1.0));
    if (p[0].z != 0.0) detail += p[0].z * localDetail(l, 16.0 + 32.0 * p[0].w, .5);
    float haze = p[1].x * .24;
    return saturation((c + detail - haze) / (1.0 - haze), 1.0 + haze);
  }
  if (effect == FX_invert) return 1.0 - c;
  if (effect == FX_posterize) return floor(c * p[0].x + .5) / p[0].x;
  if (effect == FX_threshold) return vec3(step(p[0].x, l));
  if (effect == FX_gradientMap) {
    return l <= p[0].w ? mix(p[0].rgb, p[1].rgb, l / p[0].w) : mix(p[1].rgb, p[2].rgb, (l - p[0].w) / (1.0 - p[0].w));
  }
  if (effect == FX_gaussianBlur) return blurredColor(c);
  if (effect == FX_sharpen) {
    vec3 detail = c - blurredColor(c);
    vec3 magnitude = abs(detail);
    float edge = max(max(magnitude.r, magnitude.g), magnitude.b);
    float gate = p[0].y == 0.0 ? 1.0 : smoothstep(p[0].y, p[0].y + 2.0 / 255.0, edge);
    return c + p[0].x * gate * detail;
  }
  if (effect == FX_denoise) return denoisedColor(c);
  return c;
}

void main() {
  vec4 inputColor = texture(image, uv);
  float amount = opacity;
  if (useCoverage) {
    amount *= maskAt(vec2(uv.x, 1.0 - uv.y));
  } else if (masked) {
    vec2 point = view.xy + vec2(uv.x, 1.0 - uv.y) * view.zw;
    vec2 d = min(point - region.xy, region.zw - point);
    float edge = min(d.x, d.y);
    amount *= feather > 0.0 ? smoothstep(0.0, feather, edge) : step(0.0, edge);
  }
  if (inputColor.a == 0.0 || amount == 0.0) { pixel = inputColor; return; }
  vec3 original = clamp(inputColor.rgb / inputColor.a, 0.0, 1.0);
  vec3 color = blendColor(original, clamp(grade(original), 0.0, 1.0));
  pixel = vec4(mix(inputColor.rgb, color * inputColor.a, amount), inputColor.a);
}
`,
].join('\n');

export const gaussianFragment = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 uv;
out vec4 pixel;
uniform sampler2D image;
uniform vec2 stride;
uniform int taps;
uniform float weights[${maxGaussianTaps + 1}];

void main() {
  vec4 sum = texture(image, uv) * weights[0];
  for (int i = 1; i <= ${maxGaussianTaps}; i++) {
    if (i > taps) break;
    vec2 d = stride * float(i);
    sum += (texture(image, uv + d) + texture(image, uv - d)) * weights[i];
  }
  pixel = sum;
}
`;
