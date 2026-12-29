export const rasterVertex = [
  '#version 300 es',
  'layout(location=0) in vec2 position;',
  'layout(location=1) in vec2 sampleAt;',
  'uniform vec4 view;',
  'out vec2 uv;',
  'void main() {',
  '  vec2 p = (position - view.xy) / view.zw;',
  '  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0, 1);',
  '  uv = sampleAt;',
  '}',
].join('\n');

export const rasterFragment = [
  '#version 300 es',
  'precision highp float;',
  'in vec2 uv;',
  'out vec4 pixel;',
  'uniform sampler2D image;',
  'uniform float opacity;',
  'void main() { pixel = texture(image, uv) * opacity; }',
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
  'in vec2 uv;',
  'out vec4 pixel;',
  'uniform sampler2D image;',
  'uniform vec4 outputRegion;',
  'void main() { pixel = texture(image, outputRegion.xy + uv * outputRegion.zw); }',
].join('\n');
