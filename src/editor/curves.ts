import { clamp, type Point } from './geometry';
import { dictionary, numberIn } from './validation';

export const curveChannels = ['rgb', 'red', 'green', 'blue'] as const;
export type CurveChannel = typeof curveChannels[number];
export type Curves = Record<CurveChannel, Point[]>;
export const curveResolution = 1024;
export const curvePointLimit = 16;
export const identityCurve = () => [{ x: 0, y: 0 }, { x: 1, y: 1 }];

export function defaultCurves(): Curves {
  return { rgb: identityCurve(), red: identityCurve(), green: identityCurve(), blue: identityCurve() };
}

export function parseCurvePoints(value: unknown): Point[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > curvePointLimit) {
    throw new Error('曲线控制点数无效。');
  }
  const points = value.map(item => {
    const point = dictionary(item);
    return { x: numberIn(point.x, 0, 1), y: numberIn(point.y, 0, 1) };
  });
  if (points[0].x !== 0 || points.at(-1)!.x !== 1 ||
      points.some((point, index) => index > 0 && point.x - points[index - 1].x < 1e-6)) {
    throw new Error('曲线控制点的输入值必须递增，并包含两个端点。');
  }
  return points;
}

export function parseCurves(value: unknown): Curves {
  const source = dictionary(value);
  const result = defaultCurves();
  for (const channel of curveChannels) result[channel] = parseCurvePoints(source[channel]);
  return result;
}

export function curveEvaluator(points: Point[]) {
  const slopes = points.slice(1).map((point, index) => (point.y - points[index].y) / (point.x - points[index].x));
  const tangents = points.map((_, index) => {
    if (index === 0) return slopes[0];
    if (index === points.length - 1) return slopes[index - 1];
    const left = slopes[index - 1];
    const right = slopes[index];
    return left * right > 0 ? 2 * left * right / (left + right) : 0;
  });

  return (x: number) => {
    const right = points.findIndex((point, index) => index > 0 && x <= point.x);
    if (right < 0) return points.at(-1)!.y;
    const a = points[right - 1];
    const b = points[right];
    const width = b.x - a.x;
    const t = clamp((x - a.x) / width, 0, 1);
    const t2 = t * t;
    const t3 = t2 * t;
    const y = (2 * t3 - 3 * t2 + 1) * a.y + (t3 - 2 * t2 + t) * width * tangents[right - 1]
      + (-2 * t3 + 3 * t2) * b.y + (t3 - t2) * width * tangents[right];
    return clamp(y, Math.min(a.y, b.y), Math.max(a.y, b.y));
  };
}

export function curveTable(curves: Curves) {
  const table = new Float32Array(curveResolution * 4);
  const channels = curveChannels.map(channel => curveEvaluator(curves[channel]));
  for (let i = 0; i < curveResolution; i++) {
    const input = i / (curveResolution - 1);
    channels.forEach((evaluate, channel) => { table[i * 4 + channel] = evaluate(input); });
  }
  return table;
}
