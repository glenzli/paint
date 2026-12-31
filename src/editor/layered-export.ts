import { type BlendMode } from './blend';
import { type GroupLayer, type Layer, type RasterLayer, type TextLayer } from './document';
import { advancedPlacement, bounds, corners, intersection, pixelRect, placedBounds, type Rect } from './geometry';
import { type Mask } from './mask';
import { type ImageSource } from './raster';
import { textBounds } from './text';

interface LayerView { name: string; visible: boolean; opacity: number; locked?: boolean; blendMode?: BlendMode }
type ExchangeFormat = 'ora' | 'photoshop';

export type ExchangeLayer =
  | (LayerView & { kind: 'group'; isolation: GroupLayer['isolation']; children: ExchangeLayer[]; mask?: Mask })
  | (LayerView & { kind: 'pixels'; frame: Rect; render: Layer[]; original?: ImageSource; independentlyMasked?: RasterLayer | TextLayer });

function visible(layer: Layer) {
  return layer.visible && layer.opacity > 0;
}

function affectsBackdrop(layer: Layer, format: ExchangeFormat): boolean {
  return visible(layer) && (layer.kind === 'adjustment' || (layer.kind === 'group' && layer.isolation === 'auto'
    && !layer.clipped?.some(visible) && (Boolean(layer.mask && format === 'ora') || layer.children.some(child => affectsBackdrop(child, format)))));
}

function rasterBounds(layer: RasterLayer) {
  const { surface, placement } = layer;
  const tiles = surface.hasSource ? null : [...surface.edits.values()].flatMap(tile => corners(tile.rect));
  if (tiles && !tiles.length) return null;
  return placedBounds(tiles ? bounds(tiles) : surface.bounds, placement, surface);
}

function originalImage(layer: RasterLayer, format: ExchangeFormat) {
  const { placement, surface } = layer;
  return surface.source && (format === 'photoshop' || surface.source.kind === 'srgb') && !surface.edits.size && !layer.mask
    && !layer.clipped?.some(visible) && !placement.turn && !advancedPlacement(placement)
    && !placement.angle && !placement.flipX && !placement.flipY && (placement.scale ?? 1) === 1
    && Number.isInteger(placement.x) && Number.isInteger(placement.y) ? surface.source : undefined;
}

function view(layer: Layer): LayerView {
  return { name: layer.name, visible: layer.visible, opacity: layer.opacity, locked: layer.locked, blendMode: layer.blendMode };
}

function appearance(layer: Exclude<Layer, { kind: 'adjustment' }>): Layer {
  return { ...layer, opacity: 1, visible: true, blendMode: undefined };
}

export function planLayeredExport(layers: Layer[], frame: Rect, format: ExchangeFormat, sourceOnly = false): ExchangeLayer[] {
  const result: ExchangeLayer[] = [];
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (!sourceOnly && affectsBackdrop(layer, format)) {
      const prefix = layers.slice(0, i + 1);
      result.push({ kind: 'pixels', name: layer.name + ' · 合成结果', visible: true, opacity: 1, frame, render: prefix });
      result.push({ kind: 'group', name: '合成前图层', visible: false, opacity: 1, isolation: 'isolate',
        children: planLayeredExport(prefix, frame, format, true) });
      break;
    }
    if (layer.kind === 'adjustment') continue;
    if (layer.kind === 'group') {
      const clips = layer.clipped?.some(visible);
      const nativeMask = format === 'photoshop' ? layer.mask ?? undefined : undefined;
      const bakeMask = format === 'ora' && layer.mask && !sourceOnly;
      const children = planLayeredExport(layer.children, frame, format, sourceOnly && layer.isolation === 'auto');
      if (clips || bakeMask) {
        const combined = nativeMask ? { ...layer, mask: null } : layer;
        result.push({ ...view(layer), kind: 'group', isolation: 'isolate', mask: nativeMask, children: [
          { kind: 'pixels', name: bakeMask ? '蒙版合成结果' : '剪贴调色结果', visible: true, opacity: 1, frame, render: [appearance(combined)] },
          { kind: 'group', name: '合成前图层', visible: false, opacity: 1, isolation: 'isolate', children },
        ] });
      } else {
        result.push({ ...view(layer), kind: 'group', isolation: layer.isolation, mask: nativeMask, children });
      }
      continue;
    }
    const original = layer.kind === 'raster' ? originalImage(layer, format) : undefined;
    if (original && layer.kind === 'raster') {
      result.push({ ...view(layer), kind: 'pixels', frame: { ...layer.surface.bounds, x: layer.placement.x, y: layer.placement.y },
        original, render: [appearance(layer)] });
      continue;
    }
    const area = layer.kind === 'text' ? textBounds(layer) : rasterBounds(layer);
    const bounded = area && intersection(frame, pixelRect(area, { x: area.x + area.width, y: area.y + area.height }));
    const independentlyMasked = bounded && layer.mask && !layer.clipped?.some(visible) ? layer : undefined;
    result.push({ ...view(layer), kind: 'pixels', frame: bounded ?? { x: frame.x, y: frame.y, width: 1, height: 1 },
      independentlyMasked, render: bounded ? [appearance(layer)] : [] });
  }
  return result;
}
