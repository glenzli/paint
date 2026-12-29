import { invoke } from '@tauri-apps/api/core';
import { type PaintDocument } from './document';
import { clamp, type Point, type Rect } from './geometry';
import { combineMask } from './mask';
import { encodeCanvas, makeCanvas } from './raster';
import { CanvasRenderer, drawSample } from './renderer';

export const subjectMaskEdge = 256;
const inputEdge = 1536;

export const cancelSubjectSelection = (requestId: string) => invoke<void>('cancel_local_subject', { requestId });

export function maskFromSubject(samples: Uint8Array, frame: Rect) {
  const edge = subjectMaskEdge;
  if (samples.length !== edge * edge) throw new Error('SAM 蒙版尺寸无效。');
  // Compress the uncertainty band around the contour, preserving soft edge coverage.
  const alpha = new Uint8Array(samples.length);
  let minX = edge;
  let minY = edge;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < edge; y++) {
    for (let x = 0; x < edge; x++) {
      const offset = y * edge + x;
      const t = clamp((samples[offset] - 96) / 64, 0, 1);
      const coverage = Math.round(255 * t * t * (3 - 2 * t));
      if (!coverage) continue;
      alpha[offset] = coverage;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) throw new Error('这个位置没有形成选区，请点在主体内部。');
  // Keep one background sample at the crop edges for bilinear interpolation.
  const left = Math.max(0, minX - 1);
  const top = Math.max(0, minY - 1);
  const right = Math.min(edge, maxX + 2);
  const bottom = Math.min(edge, maxY + 2);
  const width = right - left;
  const height = bottom - top;
  const cropped = new Uint8Array(width * height);
  for (let y = top; y < bottom; y++) cropped.set(alpha.subarray(y * edge + left, y * edge + right), (y - top) * width);
  const map = (x: number, y: number) => ({ x: frame.x + x * frame.width / edge, y: frame.y + y * frame.height / edge });
  return combineMask(frame, null, { kind: 'raster', origin: map(left, top), right: map(right, top), bottom: map(left, bottom),
    raster: { width, height, alpha: cropped } }, 'replace');
}

export async function selectSubject(doc: PaintDocument, point: Point, requestId: string, cancelled: () => boolean) {
  const { frame } = doc;
  const scale = Math.min(1, inputEdge / Math.max(frame.width, frame.height));
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  const width = Math.max(1, Math.round(frame.width * scale));
  const height = Math.max(1, Math.round(frame.height * scale));
  let picture: Blob;
  try {
    const image = drawSample(renderer, doc, frame, width, height, '#ffffff').canvas;
    picture = await encodeCanvas(image);
  } finally {
    renderer.dispose();
  }
  if (cancelled()) return null;
  const prompt = new DataView(new ArrayBuffer(8));
  prompt.setFloat32(0, clamp((point.x - frame.x) / frame.width, 0, 0.999999), true);
  prompt.setFloat32(4, clamp((point.y - frame.y) / frame.height, 0, 0.999999), true);
  const packet = await new Blob([prompt.buffer, picture]).arrayBuffer();
  if (cancelled()) return null;
  const result = await invoke<ArrayBuffer>('select_local_subject', packet, { headers: { 'x-paint-subject-id': requestId } });
  return cancelled() ? null : maskFromSubject(new Uint8Array(result), frame);
}
