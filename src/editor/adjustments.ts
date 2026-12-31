import { type Cube } from './cube';
import { defaultCurves, parseCurves, type Curves } from './curves';
import { dictionary, numberIn } from './validation';

export interface AdjustmentField {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  initial: number;
  format?: 'percent' | 'ev' | 'angle' | 'px' | 'color' | 'toggle';
}

interface FieldGroup { label: string; fields: AdjustmentField[] }
interface AdjustmentSpec {
  label: string;
  fields: AdjustmentField[];
  groupLabel?: string;
  groups?: FieldGroup[];
}

const field = (key: string, label: string, min: number, max: number, step: number, initial = 0,
  format?: AdjustmentField['format']): AdjustmentField => ({ key, label, min, max, step, initial, format });
const percent = (key: string, label: string, initial = 0, min = -1, max = 1) => field(key, label, min, max, .01, initial, 'percent');
const ev = (min: number, max: number) => field('exposure', '曝光', min, max, .05, 0, 'ev');
const byte = (key: string, label: string, initial: number) => field(key, label, 0, 255, 1, initial);
const color = (key: string, label: string, initial: number) => field(key, label, 0, 0xffffff, 1, initial, 'color');
const toggle = (key: string, label: string, initial = 1) => field(key, label, 0, 1, 1, initial, 'toggle');
const levels = () => [
  field('black', '输入黑场', 0, 254, 1, 0), field('white', '输入白场', 1, 255, 1, 255),
  field('gamma', '中间调', .2, 3, .01, 1), byte('outputBlack', '输出黑场', 0), byte('outputWhite', '输出白场', 255),
];
function sections(items: readonly (readonly [string, string])[], fields: () => AdjustmentField[]): FieldGroup[] {
  return items.map(([key, label]) => ({ label, fields: fields().map(param => ({ ...param, key: key + '.' + param.key })) }));
}

export const hueRanges = [['red', '红色'], ['yellow', '黄色'], ['green', '绿色'], ['cyan', '青色'], ['blue', '蓝色'], ['magenta', '洋红']] as const;
const channels = [['red', '红通道'], ['green', '绿通道'], ['blue', '蓝通道']] as const;
const toneRanges = [['shadows', '阴影'], ['midtones', '中间调'], ['highlights', '高光']] as const;

const numeric = {
  tone: { label: '综合色调', fields: [ev(-3, 3), percent('contrast', '对比度'), percent('saturation', '饱和度'), field('black', '黑场', 0, 254, 1), field('white', '白场', 1, 255, 1, 255), field('gamma', '中间调', .2, 3, .01, 1)] },
  light: { label: '基础光色', fields: [
    ev(-5, 5), percent('contrast', '对比度'), percent('highlights', '高光'), percent('shadows', '阴影'),
    percent('whites', '白色色阶'), percent('blacks', '黑色色阶'), percent('temperature', '色温'), percent('tint', '色调'),
    percent('saturation', '饱和度'), percent('vibrance', '自然饱和度'),
  ] },
  shadowsHighlights: { label: '阴影 / 高光', fields: [
    percent('shadows', '提亮阴影', 0, 0), percent('highlights', '压低高光', 0, 0),
    percent('shadowWidth', '阴影范围', .5, .05), percent('highlightWidth', '高光范围', .5, .05),
  ] },
  brightnessContrast: { label: '亮度 / 对比度', fields: [percent('brightness', '亮度'), percent('contrast', '对比度')] },
  levels: { label: '色阶', fields: [], groupLabel: '通道', groups: sections([['all', 'RGB'], ...channels], levels) },
  exposure: { label: '曝光度', fields: [ev(-5, 5), percent('offset', '位移', 0, -.5, .5), field('gamma', '灰度系数', .2, 3, .01, 1)] },
  whiteBalance: { label: '白平衡', fields: [percent('temperature', '色温'), percent('tint', '色调')] },
  hueSaturation: { label: '色相 / 饱和度', fields: [], groupLabel: '颜色范围', groups: sections([['all', '全图'], ...hueRanges], () => [
    field('hue', '色相', -180, 180, 1, 0, 'angle'), percent('saturation', '饱和度'), percent('lightness', '明度'),
  ]) },
  vibrance: { label: '自然饱和度', fields: [percent('vibrance', '自然饱和度'), percent('saturation', '饱和度')] },
  colorBalance: { label: '色彩平衡', fields: [toggle('preserve', '保持明度')], groupLabel: '色调范围', groups: sections(toneRanges, () => [
    percent('red', '青 / 红'), percent('green', '洋红 / 绿'), percent('blue', '黄 / 蓝'),
  ]) },
  blackWhite: { label: '黑白', fields: hueRanges.map(([key, label]) => percent(key, label)) },
  photoFilter: { label: '照片滤镜', fields: [color('filter', '滤镜颜色', 0xffa257), percent('density', '浓度', .25, 0), toggle('preserve', '保持明度')] },
  channelMixer: { label: '通道混合器', fields: [toggle('mono', '单色', 0)], groupLabel: '输出通道', groups: channels.map(([key, label]) => ({
    label, fields: [
      ...channels.map(([input, inputLabel]) => percent(key + '.' + input, inputLabel, input === key ? 1 : 0, -2, 2)),
      percent(key + '.offset', '常数'),
    ],
  })) },
  selectiveColor: { label: '可选颜色', fields: [toggle('relative', '相对调整')], groupLabel: '颜色', groups: sections([
    ...hueRanges, ['white', '白色'], ['neutral', '中性色'], ['black', '黑色'],
  ], () => [percent('cyan', '青色'), percent('magenta', '洋红'), percent('yellow', '黄色'), percent('black', '黑色')]) },
  detail: { label: '质感', fields: [
    percent('texture', '纹理'), percent('clarity', '清晰度'), percent('microcontrast', '微对比度'),
    percent('scale', '微对比度尺度', .5, 0), percent('dehaze', '去朦胧'),
  ] },
  invert: { label: '反相', fields: [] },
  posterize: { label: '色调分离', fields: [field('steps', '色阶数', 2, 255, 1, 4)] },
  threshold: { label: '阈值', fields: [byte('threshold', '阈值', 128)] },
  gradientMap: { label: '渐变映射', fields: [
    color('dark', '阴影颜色', 0x18232d), color('middle', '中间调颜色', 0x826b81), color('light', '高光颜色', 0xfff3d7),
    percent('midpoint', '中点', .5, .01, .99),
  ] },
  gaussianBlur: { label: '高斯模糊', fields: [field('radius', '半径', 0, 64, .1, 4, 'px')] },
  sharpen: { label: '锐化', fields: [
    percent('strength', '强度', .65, 0, 3), field('radius', '半径', .2, 24, .1, 1.2, 'px'), byte('threshold', '阈值', 2),
  ] },
  denoise: { label: '降噪', fields: [
    percent('strength', '强度', .55, 0), field('radius', '半径', 1, 16, .5, 3, 'px'), percent('protect', '保留边缘', .65, 0),
  ] },
} satisfies Record<string, AdjustmentSpec>;

export type NumericEffect = { type: keyof typeof numeric; values: Record<string, number> };
export type AdjustmentEffect = NumericEffect | { type: 'curves'; curves: Curves } | { type: 'colorLookup'; cube: Cube | null; strength: number };
export type AdjustmentType = AdjustmentEffect['type'];

export const adjustmentGroups = [
  { label: '色调', types: ['light', 'brightnessContrast', 'levels', 'curves', 'exposure', 'shadowsHighlights'] },
  { label: '颜色', types: ['whiteBalance', 'hueSaturation', 'vibrance', 'colorBalance', 'blackWhite', 'photoFilter', 'channelMixer', 'selectiveColor', 'colorLookup'] },
  { label: '质感与效果', types: ['detail', 'invert', 'posterize', 'threshold', 'gradientMap'] },
  { label: '滤镜', types: ['gaussianBlur', 'sharpen', 'denoise'] },
] satisfies { label: string; types: AdjustmentType[] }[];

export function adjustmentSpec(type: NumericEffect['type']): AdjustmentSpec {
  return numeric[type];
}

export function adjustmentLabel(type: AdjustmentType) {
  if (type === 'curves') return '曲线';
  if (type === 'colorLookup') return '颜色查找';
  return numeric[type].label;
}

function fieldsOf(type: NumericEffect['type']) {
  const spec = adjustmentSpec(type);
  return [...spec.fields, ...(spec.groups?.flatMap(group => group.fields) ?? [])];
}

export function numericEffect(type: NumericEffect['type'], settings: Record<string, unknown> = {}): NumericEffect {
  const values = Object.fromEntries(fieldsOf(type).map(param => {
    const value = numberIn(settings[param.key] ?? param.initial, param.min, param.max);
    if (type !== 'tone' && param.step === 1 && !Number.isInteger(value)) throw new Error('调整参数需要整数。');
    return [param.key, value];
  }));
  const prefixes = type === 'levels' ? ['all.', 'red.', 'green.', 'blue.'] : type === 'tone' ? [''] : [];
  if (prefixes.some(prefix => values[prefix + 'white'] - values[prefix + 'black'] < 1)) {
    throw new Error('输入黑场必须低于输入白场。');
  }
  return { type, values };
}

export function newAdjustmentEffect(type: AdjustmentType): AdjustmentEffect {
  if (type === 'curves') return { type, curves: defaultCurves() };
  if (type === 'colorLookup') return { type, cube: null, strength: 1 };
  return numericEffect(type);
}

export function parseAdjustment(value: unknown): AdjustmentEffect {
  const data = dictionary(value);
  if (data.type === 'curves') return { type: 'curves', curves: parseCurves(data.curves) };
  if (data.type === 'colorLookup' && data.cube === null) {
    return { type: 'colorLookup', cube: null, strength: numberIn(data.strength ?? 1, 0, 1) };
  }
  if (typeof data.type === 'string' && Object.hasOwn(numeric, data.type)) {
    return numericEffect(data.type as NumericEffect['type'], dictionary(data.values));
  }
  throw new Error('调整图层类型无效。');
}

export function isSpatialFilter(type: AdjustmentType) {
  return type === 'gaussianBlur' || type === 'sharpen' || type === 'denoise';
}

export function gaussianSigma(effect: AdjustmentEffect) {
  if (effect.type === 'gaussianBlur' || (effect.type === 'sharpen' && effect.values.strength)) return effect.values.radius;
  return 0;
}

export function adjustmentRadius(effect: AdjustmentEffect) {
  const sigma = gaussianSigma(effect);
  if (sigma) return Math.ceil(3 * sigma) + 1;
  if (effect.type === 'denoise' && effect.values.strength) return Math.ceil(effect.values.radius) + 1;
  if (effect.type !== 'detail') return 0;
  const { texture, clarity, microcontrast } = effect.values;
  return Math.max(texture ? 2 : 0, clarity ? 11 : 0, microcontrast ? 48 : 0);
}
