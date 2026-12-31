import { bounds, clipPolygon, corners, hasWarp, intersection, inverseProjection, outline, pixelRect, planeBounds, planeLocalBounds, planeMapping,
  projectPoint, quadProjection, validMeshPlane, type Point, type Quad, type Rect, type WarpPlane } from './geometry';
import { parseMesh, unitRect } from './mesh';
import { mapPath, pathBounds, pathData, readPathContours, type PathContours } from './path';
import { parsePuppet, samePuppet } from './puppet';
import { context2D, makeCanvas } from './raster';
import { dictionary, numberIn } from './validation';
import { U16_MAX } from './wide-color';

export type MaskShape =
  | { kind: 'rect'; rect: Rect }
  | { kind: 'polygon'; points: readonly Point[] }
  | { kind: 'path'; contours: PathContours }
  | { kind: 'coverage'; mask: Mask }
  | { kind: 'stroke'; points: readonly Point[]; diameter: number }
  | { kind: 'raster'; origin: Point; right: Point; bottom: Point; raster: MaskRaster }
  | { kind: 'projected'; mask: Mask; from: Quad; to: Quad }
  | { kind: 'meshed'; mask: Mask; from: WarpPlane; to: WarpPlane };

export type WarpedShape = Extract<MaskShape, { kind: 'projected' | 'meshed' }>;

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
export const MAX_MASK_PROJECTIONS = 32;

export function expanded(rect: Rect, amount: number): Rect {
  return { x: rect.x - amount, y: rect.y - amount, width: rect.width + amount * 2, height: rect.height + amount * 2 };
}

function shapeBounds(shape: MaskShape): Rect {
  if (shape.kind === 'rect') return shape.rect;
  if (shape.kind === 'coverage') return shape.mask;
  if (shape.kind === 'projected') return bounds(shape.to);
  if (shape.kind === 'meshed') {
    const local = planeLocalBounds(shape.from, shape.mask);
    return (local && planeBounds(shape.to, local)) ?? bounds(shape.to.quad);
  }
  const box = shape.kind === 'raster' ? bounds([shape.origin, shape.right, shape.bottom,
    { x: shape.right.x + shape.bottom.x - shape.origin.x, y: shape.right.y + shape.bottom.y - shape.origin.y }])
    : shape.kind === 'path' ? pathBounds(shape.contours) : bounds([...shape.points]);
  const area = shape.kind === 'stroke' ? expanded(box, shape.diameter / 2) : box;
  return pixelRect(area, { x: area.x + area.width, y: area.y + area.height });
}

export function maskFromPath(contours: PathContours): Mask {
  const shape = { kind: 'path', contours } as const;
  return { ...shapeBounds(shape), edits: [{ mode: 'add', shape }] };
}

export function excludePathFromMask(frame: Rect, mask: Mask | null, contours: PathContours): Mask | null {
  const box = mask?.feather ? expanded(mask, mask.feather) : mask ?? frame;
  const shape = { kind: 'path', contours } as const;
  if (!intersection(box, shapeBounds(shape))) return mask;
  const current = maskEdits(mask ?? frame);
  // Preserve feathering before subtracting the protection, so it cannot bleed back in.
  const edits: readonly MaskEdit[] = mask && (mask.feather || current.length >= MAX_MASK_EDITS)
    ? [{ mode: 'add', shape: { kind: 'coverage', mask } }] : current;
  return { x: box.x, y: box.y, width: box.width, height: box.height, edits: [...edits, { mode: 'subtract', shape }] };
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

const perimeter = (rect: Rect) => outline(corners(rect));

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
      case 'projected': return { mode, shape: { ...shape, to: shape.to.map(point) as Quad } };
      case 'meshed': return { mode, shape: { ...shape, to: { ...shape.to, quad: shape.to.quad.map(point) as Quad } } };
      case 'stroke': return { mode, shape: { ...shape, points: shape.points.map(point), diameter: shape.diameter * scale } };
      case 'polygon': return { mode, shape: { ...shape, points: shape.points.map(point) } };
      case 'path': return { mode, shape: { ...shape, contours: mapPath(shape.contours, point) } };
      case 'coverage': return { mode, shape: { ...shape, mask: transformMask(shape.mask, point, scale) } };
    }
  });
  if (box.kind === 'rect') return { ...area, feather, edits };
  return { ...area, feather, edits: edits ?? [{ mode: 'add', shape: box }], boundary: outline };
}

function sameQuad(a: Quad, b: Quad) {
  return a.every((point, i) => Math.abs(point.x - b[i].x) < 1e-7 && Math.abs(point.y - b[i].y) < 1e-7);
}

export function projectMask(mask: Mask, from: Quad, to: Quad): Mask {
  if (sameQuad(from, to)) return mask;
  const previous = mask.edits?.length === 1 && mask.edits[0];
  if (previous && previous.mode === 'add' && previous.shape.kind === 'projected' && !mask.feather && !mask.boundary
    && sameQuad(previous.shape.to, from)) {
    // Retain one reference to the source coverage through repeated transforms.
    return projectMask(previous.shape.mask, previous.shape.from, to);
  }
  const source = quadProjection(from), target = quadProjection(to);
  if (!source || !target) return mask;
  const inverse = inverseProjection(source);
  const points = clipPolygon(outline(from), mask).map(point => projectPoint(projectPoint(point, inverse), target));
  const area = points.length > 2 ? intersection(bounds(to), bounds(points)) : null;
  return { ...(area ?? bounds(to)), edits: [{ mode: 'add', shape: { kind: 'projected', mask, from, to } }] };
}

function samePlane(a: WarpPlane, b: WarpPlane) {
  return sameQuad(a.quad, b.quad) && samePuppet(a.puppet, b.puppet) && (a.mesh === b.mesh || Boolean(a.mesh && b.mesh
    && a.mesh.every((point, i) => Math.hypot(point.x - b.mesh![i].x, point.y - b.mesh![i].y) < 1e-9)));
}

export function meshMask(mask: Mask, from: WarpPlane, to: WarpPlane): Mask {
  if (samePlane(from, to)) return mask;
  const previous = mask.edits?.length === 1 && mask.edits[0];
  if (previous && previous.mode === 'add' && !mask.feather && !mask.boundary) {
    const { shape } = previous;
    if (shape.kind === 'meshed' && samePlane(shape.to, from)) return meshMask(shape.mask, shape.from, to);
    if (shape.kind === 'projected' && !hasWarp(from) && sameQuad(shape.to, from.quad)) return meshMask(shape.mask, { quad: shape.from }, to);
  }
  if (!hasWarp(from) && !hasWarp(to)) return projectMask(mask, from.quad, to.quad);
  const local = planeLocalBounds(from, mask);
  const area = local && planeBounds(to, local);
  return { ...(area ?? planeBounds(to) ?? bounds(to.quad)), edits: [{ mode: 'add', shape: { kind: 'meshed', mask, from, to } }] };
}

export function paintMeshMask(frame: Rect, localMask: Mask, from: WarpPlane,
  stroke: Extract<MaskShape, { kind: 'stroke' }>, mode: 'add' | 'subtract'): Mask {
  const area = shapeBounds(stroke);
  if (!planeLocalBounds(from, area)) return localMask;
  // Put just the new dab path in layer space. Reprojecting the whole accumulated mask
  // each time would nest two additional warps per stroke.
  const shape: MaskShape = { kind: 'meshed', from, to: { quad: corners(frame) },
    mask: { ...area, edits: [{ mode: 'add', shape: stroke }] } };
  return combineMask(frame, localMask, shape, mode) ?? localMask;
}

const rasterCanvases = new WeakMap<MaskRaster, HTMLCanvasElement>();
const canvasPaths = new WeakMap<PathContours, Path2D>();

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

function drawShape(ctx: CanvasRenderingContext2D, shape: Exclude<MaskShape, WarpedShape | { kind: 'coverage' }>) {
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
  if (shape.kind === 'path') {
    let path = canvasPaths.get(shape.contours);
    if (!path) {
      path = new Path2D(pathData(shape.contours));
      canvasPaths.set(shape.contours, path);
    }
    ctx.fill(path, 'evenodd');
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
  function drawCoverage(sheet: HTMLCanvasElement) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(sheet, 0, 0);
    ctx.restore();
    sheet.width = 1;
  }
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
      if (edit.shape.kind === 'coverage') {
        drawCoverage(rasterMask(edit.shape.mask, region, width, height));
      } else if (edit.shape.kind === 'projected' || edit.shape.kind === 'meshed') {
        const alpha = warpedCoverage(edit.shape, region, width, height);
        const pixels = ctx.createImageData(width, height);
        for (let i = 0; i < alpha.length; i++) pixels.data[i * 4 + 3] = alpha[i] / 257;
        drawCoverage(maskCanvas(pixels));
      } else drawShape(ctx, edit.shape);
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

export function hasMask16(mask: Mask): boolean {
  return mask.edits?.some(({ shape }) => shape.kind === 'raster' ? shape.raster.alpha instanceof Uint16Array
    : (shape.kind === 'projected' || shape.kind === 'meshed' || shape.kind === 'coverage') && hasMask16(shape.mask)) ?? false;
}

function warpedCoverage(shape: WarpedShape, region: Rect, width: number, height: number): Uint16Array<ArrayBuffer> {
  const output = new Uint16Array(width * height);
  const from = shape.kind === 'projected' ? { quad: shape.from } : shape.from;
  const to = shape.kind === 'projected' ? { quad: shape.to } : shape.to;
  const original = planeBounds(from), projected = planeBounds(to);
  const maskArea = shape.kind === 'meshed' ? planeLocalBounds(from, shape.mask) : unitRect;
  const footprint = maskArea && planeBounds(to, maskArea);
  const targetArea = footprint && intersection(region, footprint);
  if (!original || !projected || !targetArea) return output;
  const visible = planeLocalBounds(to, targetArea);
  const unitArea = visible && intersection(visible, unitRect);
  const sourceBounds = unitArea && planeBounds(from, unitArea);
  const sourceArea = sourceBounds && intersection(sourceBounds, shape.mask);
  if (!sourceArea) return output;
  // Read only the source corresponding to the destination tile, with a bilinear margin.
  const stepX = region.width / width, stepY = region.height / height;
  const scale = Math.min(2, Math.max(projected.width / (original.width * stepX), projected.height / (original.height * stepY)));
  if (!Number.isFinite(scale) || scale <= 0) return output;
  const left = Math.floor(sourceArea.x * scale) - 2;
  const top = Math.floor(sourceArea.y * scale) - 2;
  const w = Math.ceil((sourceArea.x + sourceArea.width) * scale) - left + 2;
  const h = Math.ceil((sourceArea.y + sourceArea.height) * scale) - top + 2;
  // Keep the same source sampling grid when reading a viewport patch or a full frame.
  if (w * h > 2048 ** 2 && (width > 1 || height > 1)) {
    const columns = Math.min(width, Math.max(1, Math.ceil(w / 2048)));
    const rows = Math.min(height, Math.max(1, Math.ceil(h / 2048)));
    const chunkX = Math.ceil(width / (columns === 1 && rows === 1 && width > 1 ? 2 : columns));
    const chunkY = Math.ceil(height / (columns === 1 && rows === 1 && width === 1 ? 2 : rows));
    for (let y = 0; y < height; y += chunkY) for (let x = 0; x < width; x += chunkX) {
      const tileW = Math.min(chunkX, width - x), tileH = Math.min(chunkY, height - y);
      const tile = warpedCoverage(shape, { x: region.x + x * stepX, y: region.y + y * stepY,
        width: tileW * stepX, height: tileH * stepY }, tileW, tileH);
      for (let row = 0; row < tileH; row++) output.set(tile.subarray(row * tileW, (row + 1) * tileW), (y + row) * width + x);
    }
    return output;
  }
  const area = { x: left / scale, y: top / scale, width: w / scale, height: h / scale };
  const alpha = rasterMask16(shape.mask, area, w, h);
  const x0 = Math.max(0, Math.floor((targetArea.x - region.x) / stepX));
  const x1 = Math.min(width, Math.ceil((targetArea.x + targetArea.width - region.x) / stepX));
  const y0 = Math.max(0, Math.floor((targetArea.y - region.y) / stepY));
  const y1 = Math.min(height, Math.ceil((targetArea.y + targetArea.height - region.y) / stepY));
  const inverse = planeMapping(to).inverse, forward = planeMapping(from).forward;
  for (let y = y0; y < y1; y++) {
    const worldY = region.y + (y + .5) * stepY;
    for (let x = x0; x < x1; x++) {
      const unit = inverse(region.x + (x + .5) * stepX, worldY);
      if (!unit || !(unit.x >= 0 && unit.x <= 1 && unit.y >= 0 && unit.y <= 1)) continue;
      const point = forward(unit);
      const sx = point.x * scale - left - .5, sy = point.y * scale - top - .5;
      if (sx < 0 || sy < 0 || sx >= w - 1 || sy >= h - 1) continue;
      const ix = Math.floor(sx), iy = Math.floor(sy);
      const i = iy * w + ix;
      const fx = sx - ix, fy = sy - iy;
      const upper = alpha[i] * (1 - fx) + alpha[i + 1] * fx;
      const lower = alpha[i + w] * (1 - fx) + alpha[i + w + 1] * fx;
      output[y * width + x] = Math.round(upper * (1 - fy) + lower * fy);
    }
  }
  return output;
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
    else if (shape.kind === 'coverage') rasterMask16(shape.mask, region, width, height).forEach((value, index) => compose(index, value));
    else if (shape.kind === 'projected' || shape.kind === 'meshed') warpedCoverage(shape, region, width, height).forEach((value, index) => compose(index, value));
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
  readRaster?: (value: unknown) => Promise<MaskRaster>, version = 3, depth = 0): Promise<Mask> {
  const box = rectFrom(value);
  const data = dictionary(value);
  const affine = version >= 6;
  const feather = data.feather === undefined ? undefined : numberIn(data.feather, 0, affine ? 16000 : 500);
  if (data.edits === undefined) return { ...box, feather };
  if (!Array.isArray(data.edits) || !data.edits.length || data.edits.length > MAX_MASK_EDITS + 2) throw new Error('蒙版编辑清单无效。');
  const coordinateLimit = affine ? 1e9 : 1e7;
  const pointFrom = (value: unknown): Point => {
    const point = dictionary(value);
    return { x: numberIn(point.x, -coordinateLimit, coordinateLimit), y: numberIn(point.y, -coordinateLimit, coordinateLimit) };
  };
  function quad(value: unknown) {
    if (!Array.isArray(value) || value.length !== 4) throw new Error('蒙版变形边界无效。');
    const points = value.map(pointFrom) as Quad;
    if (!quadProjection(points)) throw new Error('蒙版变形边界无效。');
    return points;
  }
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
    if (shape.kind === 'path' && version >= 23) return { mode, shape: { kind: 'path', contours: readPathContours(shape.contours) } };
    if (shape.kind === 'coverage' && version >= 23 && depth < MAX_MASK_PROJECTIONS) {
      return { mode, shape: { kind: 'coverage', mask: await parseMask(shape.mask, rectFrom, readRaster, version, depth + 1) } };
    }
    if (shape.kind === 'raster' && readRaster) {
      return { mode, shape: { kind: 'raster', origin: pointFrom(shape.origin), right: pointFrom(shape.right),
        bottom: pointFrom(shape.bottom), raster: await readRaster(shape.raster) } };
    }
    if (shape.kind === 'projected' && version >= 19 && depth < MAX_MASK_PROJECTIONS) {
      return { mode, shape: { kind: 'projected', from: quad(shape.from), to: quad(shape.to),
        mask: await parseMask(shape.mask, rectFrom, readRaster, version, depth + 1) } };
    }
    if (shape.kind === 'meshed' && version >= 20 && depth < MAX_MASK_PROJECTIONS) {
      function plane(value: unknown): WarpPlane {
        const data = dictionary(value);
        const result = { quad: quad(data.quad), mesh: data.mesh === undefined ? undefined : parseMesh(data.mesh),
          puppet: version >= 21 && data.puppet !== undefined ? parsePuppet(data.puppet) : undefined };
        if (!validMeshPlane(result)) throw new Error('蒙版的网格与透视边界冲突。');
        return result;
      }
      return { mode, shape: { kind: 'meshed', from: plane(shape.from), to: plane(shape.to),
        mask: await parseMask(shape.mask, rectFrom, readRaster, version, depth + 1) } };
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
