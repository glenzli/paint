export const blendModes = [
  { id: 'normal', label: '正常' },
  { id: 'multiply', label: '正片叠底' },
  { id: 'screen', label: '滤色' },
  { id: 'overlay', label: '叠加' },
  { id: 'softLight', label: '柔光' },
  { id: 'darken', label: '变暗' },
  { id: 'lighten', label: '变亮' },
] as const;

export type BlendMode = typeof blendModes[number]['id'];

export function blendCode(mode: BlendMode | undefined) {
  return blendModes.findIndex(item => item.id === (mode ?? 'normal'));
}

export function parseBlendMode(value: unknown): BlendMode | undefined {
  if (value === undefined || value === 'normal') return undefined;
  const mode = blendModes.find(item => item.id === value);
  if (!mode) throw new Error('项目含不支持的图层混合模式。');
  return mode.id;
}

export const blendColorGlsl = `
uniform int layerBlend;

vec3 blendColor(vec3 base, vec3 top) {
  if (layerBlend == ${blendCode('multiply')}) return base * top;
  if (layerBlend == ${blendCode('screen')}) return 1.0 - (1.0 - base) * (1.0 - top);
  if (layerBlend == ${blendCode('overlay')}) {
    return mix(2.0 * base * top, 1.0 - 2.0 * (1.0 - base) * (1.0 - top), step(vec3(0.5), base));
  }
  if (layerBlend == ${blendCode('softLight')}) {
    vec3 curve = mix(((16.0 * base - 12.0) * base + 4.0) * base, sqrt(base), step(vec3(0.25), base));
    return mix(base - (1.0 - 2.0 * top) * base * (1.0 - base), base + (2.0 * top - 1.0) * (curve - base), step(vec3(0.5), top));
  }
  if (layerBlend == ${blendCode('darken')}) return min(base, top);
  if (layerBlend == ${blendCode('lighten')}) return max(base, top);
  return top;
}
`;
