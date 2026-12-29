import { placementAngle, placementScale, toLocal, toWorld, turnPoint, withLayerAngle, type Placement, type Rect } from './geometry';
import { transformMask, type Mask } from './mask';
import { adjustmentLabel, type AdjustmentEffect } from './adjustments';
import { type BlendMode } from './blend';
import { checkImageSize, RasterSurface, type ImageSource } from './raster';

interface LayerBase { id: string; name: string; visible: boolean; locked: boolean; opacity: number; blendMode?: BlendMode }
export interface RasterLayer extends LayerBase {
  kind: 'raster';
  surface: RasterSurface;
  placement: Placement;
  mask?: Mask | null;
}
export interface AdjustmentLayer extends LayerBase {
  kind: 'adjustment';
  effect: AdjustmentEffect;
  mask: Mask | null;
  feather: number;
}
export type Layer = RasterLayer | AdjustmentLayer;

export interface PaintDocument {
  id: string;
  projectId: string;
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

export function adjustment(effect: AdjustmentEffect, mask: Mask | null = null, name = adjustmentLabel(effect.type)): AdjustmentLayer {
  return { ...layerBase(name), kind: 'adjustment', effect, mask, feather: mask?.feather ?? 0 };
}

const worldMasks = new WeakMap<RasterLayer, Mask>();

export function layerMask(layer: Layer): Mask | null {
  if (!layer.mask) return null;
  if (layer.kind === 'adjustment') {
    return (layer.mask.feather ?? 0) === layer.feather ? layer.mask : { ...layer.mask, feather: layer.feather };
  }
  const mask = worldMasks.get(layer) ?? transformMask(layer.mask, point => toWorld(point, layer.placement, layer.surface),
    placementScale(layer.placement));
  worldMasks.set(layer, mask);
  return mask;
}

export function setLayerMask(layer: Layer, mask: Mask | null): Layer {
  return layer.kind === 'adjustment' ? { ...layer, mask, feather: mask?.feather ?? 0 }
    : { ...layer, mask: mask && transformMask(mask, point => toLocal(point, layer.placement, layer.surface),
      1 / placementScale(layer.placement)) };
}

export function blankDocument(name = '未命名', width = 1600, height = 1200): PaintDocument {
  checkImageSize(width, height);
  const frame = { x: 0, y: 0, width, height };
  const id = newId();
  return { id, projectId: id, name, frame, layers: [pixels('图层 1', frame)] };
}

export function imageDocument(name: string, source: ImageSource): PaintDocument {
  const frame = { x: 0, y: 0, width: source.image.naturalWidth, height: source.image.naturalHeight };
  const id = newId();
  return { id, projectId: id, name, frame, layers: [{ ...pixels('原图', frame, source), locked: true }] };
}

export function rotateDocument(doc: PaintDocument, turn: number): PaintDocument {
  const rotatePoint = (point: { x: number; y: number }) => turnPoint(point, turn);
  return {
    ...doc, frame: transformMask(doc.frame, rotatePoint), layers: doc.layers.map(layer => {
      if (layer.kind === 'adjustment') return { ...layer, mask: layer.mask ? transformMask(layer.mask, rotatePoint) : null };
      const { width, height } = layer.surface;
      const center = turnPoint({ x: layer.placement.x + width / 2, y: layer.placement.y + height / 2 }, turn);
      const placement = withLayerAngle(layer.placement, placementAngle(layer.placement) + turn * 90);
      return { ...layer, placement: { ...placement, x: center.x - width / 2, y: center.y - height / 2 } };
    }),
  };
}
