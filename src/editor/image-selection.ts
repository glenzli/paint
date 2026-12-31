import { type PaintDocument } from './document';
import { clamp, intersection, pixelRect, type Point, type Rect } from './geometry';
import { combineMask, expanded, rasterMask, rasterMask16, type Mask, type MaskMode } from './mask';
import { context2D, makeCanvas } from './raster';
import { CanvasRenderer, drawSample } from './renderer';
import { P3_16 } from './wide-color';

type Coverage = Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;

export interface RefineOptions { radius: number; smooth: number; shift: number; contrast: number }
export const maxRefineDistance = 24;
const maxSamples = 4_000_000;
const maxEdge = 3072;

export interface SelectionSource {
  kind: 'source'; width: number; height: number; scaleX: number; scaleY: number;
  pixels: Uint8ClampedArray<ArrayBuffer>; mask?: Coverage;
}
export type SelectionQuery = { kind: 'color'; seed: number; tolerance: number; softness: number; connected: boolean }
  | { kind: 'refine'; options: RefineOptions };
export type SelectionBitmap = Rect & { alpha: Coverage };
export type SelectionReply = { bitmap: SelectionBitmap | null; color?: string } | { error: string };

export function captureSelectionSource(doc: PaintDocument, outline?: Mask) {
  const area = outline ? intersection(expanded(outline, 2 * maxRefineDistance + 2), doc.frame) : doc.frame;
  if (!area) throw new Error('选区与画布不相交。');
  const rect = pixelRect(area, { x: area.x + area.width, y: area.y + area.height });
  const scale = Math.min(1, maxEdge / Math.max(rect.width, rect.height), Math.sqrt(maxSamples / (rect.width * rect.height)));
  const width = Math.max(1, Math.floor(rect.width * scale));
  const height = Math.max(1, Math.floor(rect.height * scale));
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  let pixels: SelectionSource['pixels'];
  try {
    const sample = drawSample(renderer, doc, rect, width, height);
    pixels = sample.getImageData(0, 0, width, height).data;
    sample.canvas.width = 1;
  } finally {
    renderer.dispose();
    renderer.canvas.width = 1;
  }
  let mask: Coverage | undefined;
  if (outline && doc.workingSpace === P3_16) mask = rasterMask16(outline, rect, width, height);
  else if (outline) {
    const canvas = rasterMask(outline, rect, width, height);
    const rgba = context2D(canvas, true).getImageData(0, 0, width, height).data;
    canvas.width = 1;
    mask = new Uint8Array(width * height);
    for (let i = 0; i < mask.length; i++) mask[i] = rgba[i * 4 + 3];
  }
  const source: SelectionSource = { kind: 'source', width, height, scaleX: width / rect.width, scaleY: height / rect.height, pixels, mask };
  return { rect, source };
}

export function selectionSeed(point: Point, area: Rect, width: number, height: number) {
  const x = clamp(Math.floor((point.x - area.x) * width / area.width), 0, width - 1);
  const y = clamp(Math.floor((point.y - area.y) * height / area.height), 0, height - 1);
  return y * width + x;
}

export function selectionFromBitmap(frame: Rect, area: Rect, width: number, height: number,
  bitmap: SelectionBitmap | null, previous: Mask | null, mode: MaskMode): Mask | null {
  if (!bitmap) return mode === 'add' || mode === 'subtract' ? previous : null;
  const map = (x: number, y: number) => ({ x: area.x + x * area.width / width, y: area.y + y * area.height / height });
  return combineMask(frame, previous, { kind: 'raster', origin: map(bitmap.x, bitmap.y),
    right: map(bitmap.x + bitmap.width, bitmap.y), bottom: map(bitmap.x, bitmap.y + bitmap.height),
    raster: { width: bitmap.width, height: bitmap.height, alpha: bitmap.alpha } }, mode);
}
