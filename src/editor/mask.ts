import { bounds, corners, intersection, pixelRect, type Point, type Rect } from './geometry';
import { context2D, makeCanvas } from './raster';
import { dictionary, numberIn } from './validation';
import { U16_MAX } from './wide-color';

export type MaskShape =
  | { kind: 'rect'; rect: Rect }
  | { kind: 'polygon'; points: readonly Point[] }
  | { kind: 'stroke'; points: readonly Point[]; diameter: number }
  | { kind: 'raster'; origin: Point; right: Point; bottom: Point; raster: MaskRaster };

export interface MaskRaster { width: number; height: number; alpha: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer> }

export type MaskMode = 'replace' | 'add' | 'subtract' | 'intersect';
export type MaskEdit = { mode: Exclude<MaskMode, 'replace'> | 'invert'; shape: MaskShape };

// Plain rectangles retain the original fast path. Edited outlines are replayed at the target scale.
export interface Mask extends Rect {
  edits?: readonly MaskEdit[];
  feather?: number;
  boundary?: readonly Point[];
}

export interface SavedSelection { id: string; name: string; mask: Mask }

export const MAX_SAVED_SELECTIONS = 48;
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
  const edits = mask.edits ?? [{ mode: 'add', shape: { kind: 'rect', rect: mask } } as const];
  return mask.boundary ? [...edits, { mode: 'intersect', shape: { kind: 'polygon', points: mask.boundary } }] : edits;
}

export function combineMask(frame: Rect, previous: Mask | null, shape: MaskShape, mode: MaskMode): Mask | null {
  const area = intersection(frame, shapeBounds(shape));
  if (!area) return mode === 'replace' || mode === 'intersect' ? null : previous;
  if ((mode === 'subtract' || mode === 'intersect') && !previous) return null;
  if ((mode === 'replace' || !previous) && shape.kind === 'rect') return area;
  const box = previous && mode === 'intersect' ? intersection(previous, area)
    : previous && mode === 'subtract' ? previous
      : previous && mode === 'add' ? bounds([...corners(previous), ...corners(area)]) : area;
  if (!box) return null;
  const base = mode === 'replace' || !previous ? [] : maskEdits(previous);
  if (base.length >= MAX_MASK_EDITS) throw new Error('选区已达到编辑上限，请先应用或重新选取。');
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
    edits: mask.edits && [...maskEdits(mask), { mode: 'intersect', shape: { kind: 'rect', rect: area } }] };
}

function perimeter(rect: Rect) {
  const [topLeft, topRight, bottomLeft, bottomRight] = corners(rect);
  return [topLeft, topRight, bottomRight, bottomLeft];
}

function boxShape(points: Point[]): MaskShape {
  const axisAligned = points.every((point, index) => {
    const next = points[(index + 1) % points.length];
    return Math.abs(next.x - point.x) < 1e-8 || Math.abs(next.y - point.y) < 1e-8;
  });
  return axisAligned ? { kind: 'rect', rect: bounds(points) } : { kind: 'polygon', points };
}

export function transformMask(mask: Mask, point: (value: Point) => Point, scale = 1): Mask {
  const outline = (mask.boundary ?? perimeter(mask)).map(point);
  const box = boxShape(outline);
  const area = box.kind === 'rect' ? box.rect : bounds(outline);
  const feather = mask.feather === undefined ? undefined : mask.feather * scale;
  const edits = mask.edits?.map(({ mode, shape }): MaskEdit => {
    switch (shape.kind) {
      case 'rect': return { mode, shape: boxShape(perimeter(shape.rect).map(point)) };
      case 'raster': return { mode, shape: { ...shape, origin: point(shape.origin), right: point(shape.right), bottom: point(shape.bottom) } };
      case 'stroke': return { mode, shape: { ...shape, points: shape.points.map(point), diameter: shape.diameter * scale } };
      case 'polygon': return { mode, shape: { ...shape, points: shape.points.map(point) } };
    }
  });
  if (box.kind === 'rect') return { ...area, feather, edits };
  return { ...area, feather, edits: edits ?? [{ mode: 'add', shape: box }], boundary: outline };
}

const rasterCanvases = new WeakMap<MaskRaster, HTMLCanvasElement>();

function canvasForRaster(raster: MaskRaster) {
  const existing = rasterCanvases.get(raster);
  if (existing) return existing;
  const canvas = makeCanvas(raster.width, raster.height);
  const ctx = context2D(canvas);
  const pixels = ctx.createImageData(raster.width, raster.height);
  const scale = raster.alpha instanceof Uint16Array ? 1 / 257 : 1;
  for (let i = 0; i < raster.alpha.length; i++) pixels.data[4 * i + 3] = raster.alpha[i] * scale;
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
    if (mask.boundary) {
      const [first, ...rest] = mask.boundary;
      ctx.beginPath();
      ctx.moveTo(first.x, first.y);
      for (const point of rest) ctx.lineTo(point.x, point.y);
      ctx.closePath();
      ctx.clip();
    }
    for (const edit of mask.edits) {
      ctx.globalCompositeOperation = edit.mode === 'subtract' ? 'destination-out' : edit.mode === 'intersect'
        ? 'destination-in' : edit.mode === 'invert' ? 'xor' : 'source-over';
      drawShape(ctx, edit.shape);
    }
  }
  ctx.restore();
  return canvas;
}

function featherArea(region: Rect, width: number, height: number, feather: number) {
  const rx = Math.min(512, Math.round(feather * width / region.width));
  const ry = Math.min(512, Math.round(feather * height / region.height));
  const padded = { x: region.x - rx * region.width / width, y: region.y - ry * region.height / height,
    width: region.width * (width + 2 * rx) / width, height: region.height * (height + 2 * ry) / height };
  return { padded, rx, ry };
}

type AlphaSamples = Uint8ClampedArray | Uint16Array;

// The halo keeps neighboring tiles in agreement. The hard coverage keeps feathering inside the outline.
function featherCoverage(width: number, height: number, rx: number, ry: number,
  source: AlphaSamples, output: AlphaSamples, outputStride = 1) {
  for (const _ of featherSteps(width, height, rx, ry, source, output, outputStride)) { /* Complete the mask synchronously. */ }
}

function* featherSteps(width: number, height: number, rx: number, ry: number,
  source: AlphaSamples, output: AlphaSamples, outputStride = 1) {
  // Canvas alpha is interleaved with RGB. Native 16-bit mask samples are contiguous.
  const wide = source instanceof Uint16Array;
  const sourceStride = wide ? 1 : 4;
  const sourceAlpha = sourceStride - 1;
  const outputAlpha = outputStride - 1;
  const w = width + 2 * rx;
  const h = height + 2 * ry;
  const span = 2 * rx + 1;
  const horizontal = new Float32Array(width * h);
  for (let y = 0; y < h; y++) {
    let total = 0;
    const row = y * w * sourceStride + sourceAlpha;
    for (let x = 0; x < span; x++) total += source[row + x * sourceStride];
    for (let x = 0; x < width; x++) {
      horizontal[y * width + x] = total / span;
      if (x + 1 < width) total += source[row + (x + span) * sourceStride] - source[row + x * sourceStride];
    }
    if (y % 16 === 15) yield;
  }
  // Keep one running sum per column, visiting adjacent samples in memory.
  // Each sum still gets the same additions in the original order.
  const window = 2 * ry + 1;
  const fullDensity = window * (wide ? U16_MAX : 255);
  const vertical = new Float64Array(width);
  for (let y = 0; y < window; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) vertical[x] += horizontal[row + x];
    if (y % 16 === 15) yield;
  }
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const input = ((y + ry) * w + rx) * sourceStride + sourceAlpha;
    const target = row * outputStride + outputAlpha;
    const next = (y + window) * width;
    for (let x = 0; x < width; x++) {
      const density = vertical[x] / fullDensity;
      const alpha = source[input + x * sourceStride] * Math.max(0, Math.min(1, density * 2 - 1));
      output[target + x * outputStride] = wide ? Math.round(alpha) : alpha;
    }
    if (y + 1 < height) {
      for (let x = 0; x < width; x++) vertical[x] += horizontal[next + x] - horizontal[row + x];
    }
    if (y % 16 === 15) yield;
  }
}

function featherPixels(data: ImageData, width: number, height: number, rx: number, ry: number) {
  const pixels = new ImageData(width, height);
  featherCoverage(width, height, rx, ry, data.data, pixels.data, 4);
  return pixels;
}

function maskCanvas(pixels: ImageData) {
  const { width, height } = pixels;
  const output = makeCanvas(width, height);
  context2D(output, true).putImageData(pixels, 0, 0);
  return output;
}

export function featheredMaskPixels(mask: Mask, region: Rect, width: number, height: number, feather: number) {
  const { padded, rx, ry } = featherArea(region, width, height, feather);
  if ((!rx && !ry) || !intersection(mask, region)) return null;
  const source = hardMask(mask, padded, width + 2 * rx, height + 2 * ry);
  const data = context2D(source, true).getImageData(0, 0, source.width, source.height);
  source.width = 1;
  return featherPixels(data, width, height, rx, ry);
}

export function rasterMask(mask: Mask, region: Rect, width: number, height: number, feather = mask.feather ?? 0): HTMLCanvasElement {
  const pixels = featheredMaskPixels(mask, region, width, height, feather);
  return pixels ? maskCanvas(pixels) : hardMask(mask, region, width, height);
}

export function prepareMaskPages(mask: Mask, region: Rect, width: number, height: number, feather: number) {
  const { padded, rx, ry } = featherArea(region, width, height, feather);
  // Use the same hard outline as rasterMask. Canvas antialiasing can differ when the path is clipped to each page.
  const source = hardMask(mask, padded, width + 2 * rx, height + 2 * ry);
  const ctx = context2D(source, true);
  return {
    bytes: source.width * source.height * 4,
    read(x: number, y: number, w: number, h: number) {
      const data = ctx.getImageData(x, y, w + 2 * rx, h + 2 * ry);
      return maskCanvas(rx || ry ? featherPixels(data, w, h, rx, ry) : data);
    },
    dispose() { source.width = 1; },
  };
}

export function hasMask16(mask: Mask) {
  return mask.edits?.some(({ shape }) => shape.kind === 'raster' && shape.raster.alpha instanceof Uint16Array) ?? false;
}

function shapeCoverage(shape: Extract<MaskShape, { kind: 'raster' }>, region: Rect, width: number, height: number,
  sample: (index: number, value: number) => void) {
  const { origin, right, bottom, raster } = shape;
  const ax = right.x - origin.x, ay = right.y - origin.y;
  const bx = bottom.x - origin.x, by = bottom.y - origin.y;
  const determinant = ax * by - ay * bx;
  if (!determinant) return;
  const stepX = region.width / width;
  const stepY = region.height / height;
  const du = stepX * by / determinant;
  const dv = -stepX * ay / determinant;
  const { width: w, height: h, alpha } = raster;
  const factor = alpha instanceof Uint16Array ? 1 : 257;
  for (let y = 0; y < height; y++) {
    const dy = region.y + (y + .5) * stepY - origin.y;
    const dx = region.x + .5 * stepX - origin.x;
    const u0 = (dx * by - dy * bx) / determinant;
    const v0 = (dy * ax - dx * ay) / determinant;
    for (let x = 0; x < width; x++) {
      const u = u0 + x * du;
      const v = v0 + x * dv;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) { sample(y * width + x, 0); continue; }
      const sx = Math.max(0, u * w - .5);
      const sy = Math.max(0, v * h - .5);
      const left = Math.floor(sx), top = Math.floor(sy);
      const right = Math.min(w - 1, left + 1), bottom = Math.min(h - 1, top + 1);
      const mx = sx - left, my = sy - top;
      const a = alpha[top * w + left] * (1 - mx) + alpha[top * w + right] * mx;
      const b = alpha[bottom * w + left] * (1 - mx) + alpha[bottom * w + right] * mx;
      sample(y * width + x, Math.round(factor * (a * (1 - my) + b * my)));
    }
  }
}

function gray8(mask: Mask, region: Rect, width: number, height: number, feather: number) {
  const pixels = featheredMaskPixels(mask, region, width, height, feather);
  if (pixels) return pixels.data;
  const image = hardMask(mask, region, width, height);
  const data = context2D(image, true).getImageData(0, 0, width, height).data;
  image.width = 1;
  return data;
}

function hardCoverage16(mask: Mask, region: Rect, width: number, height: number) {
  const values = new Uint16Array(width * height);
  const area = intersection(mask, region);
  if (!area) return values;
  for (const { mode, shape } of mask.edits ?? []) {
    const compose = (index: number, src: number) => {
      const dst = values[index];
      const overlap = Math.round(dst * src / U16_MAX);
      values[index] = mode === 'add' ? dst + src - overlap : mode === 'subtract' ? dst - overlap
        : mode === 'intersect' ? overlap : dst + src - 2 * overlap;
    };
    if (shape.kind === 'raster') shapeCoverage(shape, region, width, height, compose);
    else {
      const box = { ...mask, boundary: undefined, edits: [{ mode: 'add' as const, shape }] };
      const alpha = gray8(box, region, width, height, 0);
      for (let i = 0; i < values.length; i++) compose(i, alpha[i * 4 + 3] * 257);
    }
  }
  if (mask.boundary || area.width !== region.width || area.height !== region.height) {
    const outline: Mask = { ...mask, boundary: undefined, edits: mask.boundary
      ? [{ mode: 'add', shape: { kind: 'polygon', points: mask.boundary } }] : undefined };
    const coverage = gray8(outline, region, width, height, 0);
    for (let i = 0; i < values.length; i++) values[i] = Math.round(values[i] * coverage[i * 4 + 3] / 255);
  }
  return values;
}

export function rasterMask16(mask: Mask, region: Rect, width: number, height: number, feather = mask.feather ?? 0) {
  if (!hasMask16(mask)) {
    const source = gray8(mask, region, width, height, feather);
    const output = new Uint16Array(width * height);
    for (let i = 0; i < output.length; i++) output[i] = source[i * 4 + 3] * 257;
    return output;
  }
  const { padded, rx, ry } = featherArea(region, width, height, feather);
  if (!rx && !ry) return hardCoverage16(mask, region, width, height);
  const source = hardCoverage16(mask, padded, width + 2 * rx, height + 2 * ry);
  const output = new Uint16Array(width * height);
  featherCoverage(width, height, rx, ry, source, output);
  return output;
}

export async function rasterMask16ForExport(mask: Mask, region: Rect, yieldWork: () => Promise<void>) {
  const { width, height } = region;
  const { padded, rx, ry } = featherArea(region, width, height, mask.feather ?? 0);
  if ((!rx && !ry) || !intersection(mask, region)) return rasterMask16(mask, region, width, height);

  const output = new Uint16Array(width * height);
  async function render(steps: Iterable<void>) {
    let deadline = performance.now() + 7;
    for (const _ of steps) {
      if (performance.now() < deadline) continue;
      await yieldWork();
      deadline = performance.now() + 7;
    }
  }
  if (hasMask16(mask)) {
    const source = hardCoverage16(mask, padded, width + 2 * rx, height + 2 * ry);
    await render(featherSteps(width, height, rx, ry, source, output));
  } else {
    const canvas = hardMask(mask, padded, width + 2 * rx, height + 2 * ry);
    const source = context2D(canvas, true).getImageData(0, 0, canvas.width, canvas.height).data;
    canvas.width = 1;
    // Keep the same conversion as the 8-bit canvas path, including tie rounding.
    const coverage = new Uint8ClampedArray(width * height);
    await render(featherSteps(width, height, rx, ry, source, coverage));
    for (let i = 0; i < output.length; i++) output[i] = coverage[i] * 257;
  }
  return output;
}

export async function parseMask(value: unknown, rectFrom: (value: unknown) => Rect,
  readRaster?: (value: unknown) => Promise<MaskRaster>, affine = false): Promise<Mask> {
  const box = rectFrom(value);
  const data = dictionary(value);
  const feather = data.feather === undefined ? undefined : numberIn(data.feather, 0, affine ? 16000 : 500);
  if (data.edits === undefined) return { ...box, feather };
  if (!Array.isArray(data.edits) || !data.edits.length || data.edits.length > MAX_MASK_EDITS + 2) throw new Error('蒙版编辑清单无效。');
  const coordinateLimit = affine ? 1e9 : 1e7;
  const pointFrom = (value: unknown): Point => {
    const point = dictionary(value);
    return { x: numberIn(point.x, -coordinateLimit, coordinateLimit), y: numberIn(point.y, -coordinateLimit, coordinateLimit) };
  };
  let boundary: Point[] | undefined;
  if (affine && data.boundary !== undefined) {
    if (!Array.isArray(data.boundary) || data.boundary.length !== 4) throw new Error('蒙版边界无效。');
    boundary = data.boundary.map(pointFrom);
  }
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
      : { kind: 'stroke', points, diameter: numberIn(shape.diameter, affine ? 0.01 : 1, affine ? 8192 : 256) } };
  }));
  return { ...box, feather, boundary, edits };
}
