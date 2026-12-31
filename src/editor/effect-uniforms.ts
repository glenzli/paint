import { hueRanges, type AdjustmentEffect, type AdjustmentType } from './adjustments';

export const effectCodes: Record<AdjustmentType, number> = {
  tone: 0, light: 1, brightnessContrast: 2, levels: 3, curves: 4, exposure: 5, shadowsHighlights: 6,
  whiteBalance: 7, hueSaturation: 8, vibrance: 9, colorBalance: 10, blackWhite: 11, photoFilter: 12,
  channelMixer: 13, selectiveColor: 14, colorLookup: 15, detail: 16, invert: 17, posterize: 18, threshold: 19, gradientMap: 20,
  gaussianBlur: 21, sharpen: 22, denoise: 23,
};

export function loadEffectUniforms(effect: AdjustmentEffect, output: Float32Array) {
  output.fill(0);
  const put = (row: number, ...values: number[]) => output.set(values, row * 4);
  if (effect.type === 'curves') return;
  if (effect.type === 'colorLookup') {
    if (effect.cube) {
      put(0, effect.strength, effect.cube.size);
      put(1, ...effect.cube.min);
      put(2, ...effect.cube.max);
    }
    return;
  }
  const p = effect.values;
  const group = (row: number, key: string, names: string[]) => put(row, ...names.map(name => p[key + '.' + name]));
  const tone = (value: number) => value / 255;
  const rgb = (value: number) => [tone(value >> 16 & 255), tone(value >> 8 & 255), tone(value & 255)];
  switch (effect.type) {
    case 'tone':
      put(0, p.exposure, 1 + p.contrast, 1 + p.saturation, p.gamma);
      put(1, tone(p.black), tone(p.white));
      break;
    case 'light':
      put(0, p.exposure, p.contrast, p.shadows, p.highlights);
      put(1, p.blacks, p.whites, p.temperature, p.tint);
      put(2, p.saturation, p.vibrance);
      break;
    case 'brightnessContrast': put(0, p.brightness, p.contrast); break;
    case 'levels':
      ['all', 'red', 'green', 'blue'].forEach((channel, i) => {
        const prefix = channel + '.';
        put(i, tone(p[prefix + 'black']), tone(p[prefix + 'white']), p[prefix + 'gamma'], tone(p[prefix + 'outputBlack']));
      });
      put(4, ...['all', 'red', 'green', 'blue'].map(key => tone(p[key + '.outputWhite'])));
      break;
    case 'exposure': put(0, p.exposure, p.offset, p.gamma); break;
    case 'shadowsHighlights': put(0, p.shadows, p.highlights, p.shadowWidth, p.highlightWidth); break;
    case 'whiteBalance': put(0, p.temperature, p.tint); break;
    case 'hueSaturation':
      ['all', ...hueRanges.map(([key]) => key)].forEach((key, row) => {
        put(row, p[key + '.hue'] / 360, p[key + '.saturation'], p[key + '.lightness']);
      });
      break;
    case 'vibrance': put(0, p.vibrance, p.saturation); break;
    case 'colorBalance':
      ['shadows', 'midtones', 'highlights'].forEach((key, row) => group(row, key, ['red', 'green', 'blue']));
      put(3, p.preserve);
      break;
    case 'blackWhite': hueRanges.forEach(([key], row) => put(row, p[key])); break;
    case 'photoFilter':
      put(0, ...rgb(p.filter), p.density);
      put(1, p.preserve);
      break;
    case 'channelMixer':
      ['red', 'green', 'blue'].forEach((key, row) => group(row, key, ['red', 'green', 'blue', 'offset']));
      put(3, p.mono);
      break;
    case 'selectiveColor':
      put(0, p.relative);
      [...hueRanges.map(([key]) => key), 'white', 'neutral', 'black'].forEach((key, row) => group(row + 1, key, ['cyan', 'magenta', 'yellow', 'black']));
      break;
    case 'detail':
      put(0, p.texture, p.clarity, p.microcontrast, p.scale);
      put(1, p.dehaze);
      break;
    case 'posterize': put(0, p.steps - 1); break;
    case 'threshold': put(0, tone(p.threshold)); break;
    case 'gradientMap':
      put(0, ...rgb(p.dark), p.midpoint);
      put(1, ...rgb(p.middle));
      put(2, ...rgb(p.light));
      break;
    case 'sharpen': put(0, p.strength, tone(p.threshold)); break;
    case 'denoise': put(0, p.strength, p.radius, p.protect); break;
    case 'invert': case 'gaussianBlur': break;
  }
}
