import { bounds, corners, turnPoint, type Placement, type Rect } from './geometry';
import { checkImageSize, RasterSurface, type ImageSource } from './raster';

export interface Tone {
  exposure: number;
  contrast: number;
  saturation: number;
  black: number;
  white: number;
  gamma: number;
}

export const neutralTone: Tone = { exposure: 0, contrast: 0, saturation: 0, black: 0, white: 255, gamma: 1 };

interface LayerBase { id: string; name: string; visible: boolean; locked: boolean; opacity: number }
export interface RasterLayer extends LayerBase {
  kind: 'raster';
  surface: RasterSurface;
  placement: Placement;
}
export interface AdjustmentLayer extends LayerBase {
  kind: 'adjustment';
  tone: Tone;
  mask: Rect | null;
  feather: number;
}
export type Layer = RasterLayer | AdjustmentLayer;

export interface PaintDocument {
  id: string;
  name: string;
  frame: Rect;
  layers: Layer[];
}

export function newId(): string {
  return crypto.getRandomValues(new Uint32Array(3)).join('-');
}

function layerBase(name: string): LayerBase {
  return { id: newId(), name, visible: true, locked: false, opacity: 1 };
}

export function pixels(name: string, frame: Rect, source?: ImageSource): RasterLayer {
  const width = source?.image.naturalWidth ?? frame.width;
  const height = source?.image.naturalHeight ?? frame.height;
  return {
    ...layerBase(name), kind: 'raster', surface: new RasterSurface(width, height, source),
    placement: { x: frame.x + Math.round((frame.width - width) / 2), y: frame.y + Math.round((frame.height - height) / 2), turn: 0, flipX: false, flipY: false },
  };
}

export function adjustment(name = '色调调整', mask: Rect | null = null, tone = neutralTone): AdjustmentLayer {
  return { ...layerBase(name), kind: 'adjustment', tone: { ...tone }, mask, feather: 0 };
}

export function blankDocument(name = '未命名', width = 1600, height = 1200): PaintDocument {
  checkImageSize(width, height);
  const frame = { x: 0, y: 0, width, height };
  return { id: newId(), name, frame, layers: [pixels('图层 1', frame)] };
}

export function imageDocument(name: string, source: ImageSource): PaintDocument {
  const frame = { x: 0, y: 0, width: source.image.naturalWidth, height: source.image.naturalHeight };
  return { id: newId(), name, frame, layers: [{ ...pixels('原图', frame, source), locked: true }] };
}

export function rotateDocument(doc: PaintDocument, turn: number): PaintDocument {
  const rotateRect = (rect: Rect) => bounds(corners(rect).map(point => turnPoint(point, turn)));
  return {
    ...doc, frame: rotateRect(doc.frame), layers: doc.layers.map(layer => {
      if (layer.kind === 'adjustment') return { ...layer, mask: layer.mask ? rotateRect(layer.mask) : null };
      const { width, height } = layer.surface;
      const center = turnPoint({ x: layer.placement.x + width / 2, y: layer.placement.y + height / 2 }, turn);
      return { ...layer, placement: { ...layer.placement, x: center.x - width / 2, y: center.y - height / 2, turn: (layer.placement.turn + turn + 4) % 4 } };
    }),
  };
}
