import { bounds, corners, intersection, pixelRect, type Point, type Rect } from './geometry';
import { context2D, makeCanvas } from './raster';
import { dictionary, numberIn } from './validation';

export type MaskShape =
  | { kind: 'rect'; rect: Rect }
  | { kind: 'polygon'; points: readonly Point[] }
  | { kind: 'stroke'; points: readonly Point[]; diameter: number }
  | { kind: 'raster'; origin: Point; right: Point; bottom: Point; raster: MaskRaster };

export interface MaskRaster { width: number; height: number; alpha: Uint8Array<ArrayBuffer> }

export type MaskMode = 'replace' | 'add' | 'subtract';
export type MaskEdit = { mode: Exclude<MaskMode, 'replace'> | 'invert' | 'intersect'; shape: MaskShape };

// Plain rectangles retain the original fast path. Edited outlines are replayed at the target scale.
export interface Mask extends Rect {
  edits?: readonly MaskEdit[];
  feather?: number;
}

export const MAX_MASK_POINTS = 4096;
const MAX_MASK_EDITS = 256;

export function expanded(rect: Rect, amount: number): Rect {
  return { x: rect.x - amount, y: rect.y - amount, width: rect.width + amount * 2, height: rect.height + amount * 2 };
}

function shapeBounds(shape: MaskShape): Rect {
  if (shape.kind === 'rect') return shape.rect;
  const box = shape.kind === 'raster' ? bounds([shape.origin, shape.right, shape.bottom,
    { x: shape.right.x + shape.bottom.x - shape.origin.x, y: shape.right.y + shape.bottom.y - shape.origin.y }])
    : bounds([...shape.points]);
  const area = shape.kind === 'stroke' ? expanded(box, shape.diameter / 2) : box;
  return pixelRect(area, { x: area.x + area.width, y: area.y + area.height });
}

function maskEdits(mask: Mask): readonly MaskEdit[] {
  return mask.edits ?? [{ mode: 'add', shape: { kind: 'rect', rect: mask } }];
}

export function combineMask(frame: Rect, previous: Mask | null, shape: MaskShape, mode: MaskMode): Mask | null {
  const area = intersection(frame, shapeBounds(shape));
  if (!area) return mode === 'replace' ? null : previous;
  if (mode === 'subtract' && !previous) return null;
  if ((mode === 'replace' || !previous) && shape.kind === 'rect') return area;
  const base = mode === 'replace' || !previous ? [] : maskEdits(previous);
  if (base.length >= MAX_MASK_EDITS) throw new Error('选区已达到编辑上限，请先应用或重新选取。');
  const box = mode === 'subtract' && previous ? previous
    : mode === 'add' && previous ? bounds([...corners(previous), ...corners(area)]) : area;
  return { x: box.x, y: box.y, width: box.width, height: box.height,
    edits: [...base, { mode: mode === 'replace' ? 'add' : mode, shape }], feather: previous?.feather };
}

export function invertMask(frame: Rect, mask: Mask | null): Mask {
  if (!mask) return frame;
  const edits = maskEdits(mask);
  if (edits.length >= MAX_MASK_EDITS) throw new Error('选区已达到编辑上限，请先应用或重新选取。');
  return { ...frame, edits: [...edits, { mode: 'invert', shape: { kind: 'rect', rect: frame } }], feather: mask.feather };
}

export function clipMask(mask: Mask, clip: Rect): Mask | null {
  const area = intersection(mask, clip);
  if (!area) return null;
  if (area.x === mask.x && area.y === mask.y && area.width === mask.width && area.height === mask.height) return mask;
  return { ...area, feather: mask.feather,
    edits: mask.edits && [...mask.edits, { mode: 'intersect', shape: { kind: 'rect', rect: area } }] };
}

export function transformMask(mask: Mask, point: (value: Point) => Point): Mask {
  const rect = (value: Rect) => bounds(corners(value).map(point));
  return { ...rect(mask), feather: mask.feather, edits: mask.edits?.map(({ mode, shape }) => {
    switch (shape.kind) {
      case 'rect': return { mode, shape: { kind: 'rect', rect: rect(shape.rect) } };
      case 'raster': return { mode, shape: { ...shape, origin: point(shape.origin), right: point(shape.right), bottom: point(shape.bottom) } };
      default: return { mode, shape: { ...shape, points: shape.points.map(point) } };
    }
  }) };
}

const rasterCanvases = new WeakMap<MaskRaster, HTMLCanvasElement>();

function canvasForRaster(raster: MaskRaster) {
  const existing = rasterCanvases.get(raster);
  if (existing) return existing;
  const canvas = makeCanvas(raster.width, raster.height);
  const ctx = context2D(canvas);
  const pixels = ctx.createImageData(raster.width, raster.height);
  for (let i = 0; i < raster.alpha.length; i++) pixels.data[4 * i + 3] = raster.alpha[i];
  ctx.putImageData(pixels, 0, 0);
  rasterCanvases.set(raster, canvas);
  return canvas;
}

function drawShape(ctx: CanvasRenderingContext2D, shape: MaskShape) {
  if (shape.kind === 'rect') {
    const { x, y, width, height } = shape.rect;
    ctx.fillRect(x, y, width, height);
    return;
  }
  if (shape.kind === 'raster') {
    const { origin, right, bottom, raster } = shape;
    ctx.save();
    ctx.transform((right.x - origin.x) / raster.width, (right.y - origin.y) / raster.width,
      (bottom.x - origin.x) / raster.height, (bottom.y - origin.y) / raster.height, origin.x, origin.y);
    ctx.drawImage(canvasForRaster(raster), 0, 0);
    ctx.restore();
    return;
  }
  const [first, ...rest] = shape.points;
  if (!first) return;
  ctx.beginPath();
  if (shape.kind === 'stroke' && !rest.length) {
    ctx.arc(first.x, first.y, shape.diameter / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.moveTo(first.x, first.y);
  for (const point of rest) ctx.lineTo(point.x, point.y);
  if (shape.kind === 'stroke') {
    ctx.lineWidth = shape.diameter;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
  } else {
    ctx.closePath();
    ctx.fill('evenodd');
  }
}

function hardMask(mask: Mask, region: Rect, width: number, height: number) {
  const canvas = makeCanvas(width, height);
  const ctx = context2D(canvas, true);
  if (!intersection(mask, region)) return canvas;
  const sx = width / region.width;
  const sy = height / region.height;
  ctx.save();
  ctx.setTransform(sx, 0, 0, sy, -region.x * sx, -region.y * sy);
  if (!mask.edits) {
    ctx.fillRect(mask.x, mask.y, mask.width, mask.height);
  } else {
    ctx.beginPath();
    ctx.rect(mask.x, mask.y, mask.width, mask.height);
    ctx.clip();
    for (const edit of mask.edits) {
      ctx.globalCompositeOperation = edit.mode === 'subtract' ? 'destination-out' : edit.mode === 'intersect'
        ? 'destination-in' : edit.mode === 'invert' ? 'xor' : 'source-over';
      drawShape(ctx, edit.shape);
    }
  }
  ctx.restore();
  return canvas;
}

// The blur is sampled with a halo so overlapping tiles agree. Multiplying by the hard mask keeps the feather inside.
export function rasterMask(mask: Mask, region: Rect, width: number, height: number, feather = mask.feather ?? 0): HTMLCanvasElement {
  const rx = Math.min(512, Math.round(feather * width / region.width));
  const ry = Math.min(512, Math.round(feather * height / region.height));
  if ((!rx && !ry) || !intersection(mask, region)) return hardMask(mask, region, width, height);
  const padded = { x: region.x - rx * region.width / width, y: region.y - ry * region.height / height,
    width: region.width * (width + 2 * rx) / width, height: region.height * (height + 2 * ry) / height };
  const source = hardMask(mask, padded, width + 2 * rx, height + 2 * ry);
  const w = source.width;
  const h = source.height;
  const maskData = context2D(source, true).getImageData(0, 0, w, h).data;
  const horizontal = new Float32Array(width * h);
  for (let y = 0; y < h; y++) {
    let total = 0;
    const row = y * w;
    for (let x = 0; x < rx * 2 + 1; x++) total += maskData[(row + x) * 4 + 3];
    for (let x = 0; x < width; x++) {
      horizontal[y * width + x] = total / (rx * 2 + 1);
      if (x + 1 < width) total += maskData[(row + x + 2 * rx + 1) * 4 + 3] - maskData[(row + x) * 4 + 3];
    }
  }
  const output = makeCanvas(width, height);
  const ctx = context2D(output, true);
  const pixels = ctx.createImageData(width, height);
  for (let x = 0; x < width; x++) {
    let total = 0;
    for (let y = 0; y < ry * 2 + 1; y++) total += horizontal[y * width + x];
    for (let y = 0; y < height; y++) {
      const original = maskData[((y + ry) * w + x + rx) * 4 + 3];
      const density = total / ((ry * 2 + 1) * 255);
      pixels.data[(y * width + x) * 4 + 3] = original * Math.max(0, Math.min(1, density * 2 - 1));
      if (y + 1 < height) total += horizontal[(y + 2 * ry + 1) * width + x] - horizontal[y * width + x];
    }
  }
  ctx.putImageData(pixels, 0, 0);
  source.width = 1;
  return output;
}

export async function parseMask(value: unknown, rectFrom: (value: unknown) => Rect,
  readRaster?: (value: unknown) => Promise<MaskRaster>): Promise<Mask> {
  const box = rectFrom(value);
  const data = dictionary(value);
  const feather = data.feather === undefined ? undefined : numberIn(data.feather, 0, 500);
  if (data.edits === undefined) return { ...box, feather };
  if (!Array.isArray(data.edits) || !data.edits.length || data.edits.length > MAX_MASK_EDITS + 1) throw new Error('蒙版编辑清单无效。');
  const pointFrom = (value: unknown): Point => {
    const point = dictionary(value);
    return { x: numberIn(point.x, -1e7, 1e7), y: numberIn(point.y, -1e7, 1e7) };
  };
  const edits = await Promise.all(data.edits.map(async (value): Promise<MaskEdit> => {
    const { mode, shape: raw } = dictionary(value);
    if (mode !== 'add' && mode !== 'subtract' && mode !== 'invert' && mode !== 'intersect') throw new Error('未知的蒙版操作。');
    const shape = dictionary(raw);
    if (shape.kind === 'rect') return { mode, shape: { kind: 'rect', rect: rectFrom(shape.rect) } };
    if (shape.kind === 'raster' && readRaster) {
      return { mode, shape: { kind: 'raster', origin: pointFrom(shape.origin), right: pointFrom(shape.right),
        bottom: pointFrom(shape.bottom), raster: await readRaster(shape.raster) } };
    }
    if (shape.kind !== 'stroke' && shape.kind !== 'polygon') throw new Error('未知的蒙版形状。');
    const min = shape.kind === 'polygon' ? 3 : 1;
    if (!Array.isArray(shape.points) || shape.points.length < min || shape.points.length > MAX_MASK_POINTS) throw new Error('蒙版路径长度无效。');
    const points = shape.points.map(pointFrom);
    return { mode, shape: shape.kind === 'polygon' ? { kind: 'polygon', points }
      : { kind: 'stroke', points, diameter: numberIn(shape.diameter, 1, 256) } };
  }));
  return { ...box, feather, edits };
}
