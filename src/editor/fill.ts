import { type Point } from './geometry';
import { dictionary, numberIn } from './validation';

export const maxFillStops = 8;
export const fillCoordinateLimits = [-4, 5] as const;

export const fillModes = [
  { id: 'solid', label: '纯色填充' },
  { id: 'linear', label: '线性渐变' },
  { id: 'radial', label: '径向渐变' },
] as const;

export type FillMode = typeof fillModes[number]['id'];
export interface FillStop { position: number; color: string; opacity: number }
export interface LayerFill {
  mode: FillMode;
  start: Point;
  end: Point;
  stops: readonly FillStop[];
}

export function createFill(mode: FillMode, color: string): LayerFill {
  return {
    mode,
    start: mode === 'radial' ? { x: .5, y: .5 } : { x: .25, y: .5 },
    end: { x: .75, y: .5 },
    stops: [{ position: 0, color, opacity: 1 }, { position: 1, color, opacity: 0 }],
  };
}

export function readFill(value: unknown): LayerFill {
  const input = dictionary(value);
  const mode = fillModes.find(option => option.id === input.mode)?.id;
  if (!mode || !Array.isArray(input.stops) || input.stops.length < 2 || input.stops.length > maxFillStops) {
    throw new Error('填充图层参数无效。');
  }
  const stops = input.stops.map(value => {
    const stop = dictionary(value);
    if (typeof stop.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(stop.color)) throw new Error('填充颜色无效。');
    return { position: numberIn(stop.position, 0, 1), color: stop.color, opacity: numberIn(stop.opacity, 0, 1) };
  });
  if (stops[0].position !== 0 || stops.at(-1)!.position !== 1 || stops.some((stop, i) => i > 0 && stop.position <= stops[i - 1].position)) {
    throw new Error('渐变色标位置无效。');
  }
  function point(value: unknown) {
    const { x, y } = dictionary(value);
    return { x: numberIn(x, ...fillCoordinateLimits), y: numberIn(y, ...fillCoordinateLimits) };
  }
  return { mode, stops, start: point(input.start), end: point(input.end) };
}
