import { clamp, corners, type Point, type Rect } from './geometry';
import { transformMask, type Mask } from './mask';

export interface SelectionTransform extends Point { scale: number }

export function moveSelection(selection: Rect, frame: Rect, delta: Point): SelectionTransform {
  return {
    x: clamp(Math.round(delta.x), frame.x - selection.x, frame.x + frame.width - selection.x - selection.width),
    y: clamp(Math.round(delta.y), frame.y - selection.y, frame.y + frame.height - selection.y - selection.height),
    scale: 1,
  };
}

export function resizeSelection(selection: Rect, frame: Rect, corner: number, delta: Point): SelectionTransform {
  const points = corners(selection);
  const anchor = points[3 - corner];
  const dx = points[corner].x - anchor.x;
  const dy = points[corner].y - anchor.y;
  const maxX = (dx < 0 ? frame.x - anchor.x : frame.x + frame.width - anchor.x) / dx;
  const maxY = (dy < 0 ? frame.y - anchor.y : frame.y + frame.height - anchor.y) / dy;
  const smallest = Math.min(1, 1 / Math.min(selection.width, selection.height));
  const scale = clamp(1 + (delta.x * dx + delta.y * dy) / (dx * dx + dy * dy), smallest, Math.min(maxX, maxY));
  return { x: anchor.x * (1 - scale), y: anchor.y * (1 - scale), scale };
}

export function transformSelection(mask: Mask, { x, y, scale }: SelectionTransform): Mask {
  if (x === 0 && y === 0 && scale === 1) return mask;
  const result = transformMask(mask, point => ({ x: point.x * scale + x, y: point.y * scale + y }), scale);
  // Feather stays in canvas pixels. Extremely small or large transformed strokes still fit the project codec.
  return { ...result, feather: mask.feather, edits: result.edits?.map(edit => edit.shape.kind === 'stroke'
    ? { ...edit, shape: { ...edit.shape, diameter: clamp(edit.shape.diameter, .01, 8192) } } : edit) };
}
