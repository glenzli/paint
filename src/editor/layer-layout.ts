import { layerMask, type Guide, type Layer } from './document';
import { intersection, placedBounds, union, type Point, type Rect } from './geometry';
import { selectedRoots } from './layers';
import { transformMask } from './mask';
import { type RasterSurface, type RasterTile } from './raster';
import { textBounds } from './text';

export interface LayoutItem { layer: Layer; bounds: Rect }
export type Arrange = 'left' | 'centerX' | 'right' | 'top' | 'centerY' | 'bottom' | 'spaceX' | 'spaceY';
const tileBounds = new WeakMap<RasterTile, { revision: number; bounds: Rect | null }>();

function rasterBounds(surface: RasterSurface): Rect | null {
  if (surface.hasSource) return surface.bounds;
  let result: Rect | null = null;
  for (const tile of surface.edits.values()) {
    let cached = tileBounds.get(tile);
    if (cached?.revision !== tile.revision) {
      const { width, height, x, y } = tile.rect;
      const data = tile.kind === 'p3' ? tile.pixels : tile.ctx.getImageData(0, 0, width, height).data;
      const stride = tile.kind === 'p3' ? tile.stride : width;
      let top = height, left = width, bottom = -1, right = -1;
      for (let row = 0; row < height; row++) {
        const start = row * stride * 4 + 3;
        let first = 0;
        while (first < width && !data[start + first * 4]) first++;
        if (first === width) continue;
        let last = width - 1;
        while (last > first && !data[start + last * 4]) last--;
        left = Math.min(left, first);
        right = Math.max(right, last);
        top = Math.min(top, row);
        bottom = row;
      }
      cached = { revision: tile.revision, bounds: bottom < 0 ? null : { x: x + left, y: y + top, width: right - left + 1, height: bottom - top + 1 } };
      tileBounds.set(tile, cached);
    }
    if (cached.bounds) result = result ? union(result, cached.bounds) : cached.bounds;
  }
  return result;
}

function contentBounds(layer: Layer): Rect | null {
  if (!layer.visible || layer.kind === 'adjustment') return null;
  let area: Rect | null = null;
  if (layer.kind === 'raster') {
    const local = rasterBounds(layer.surface);
    if (local) area = placedBounds(local, layer.placement, layer.surface);
  } else if (layer.kind === 'text') area = textBounds(layer);
  else for (const child of layer.children) {
    const childBounds = contentBounds(child);
    if (childBounds) area = area ? union(area, childBounds) : childBounds;
  }
  const mask = area && layerMask(layer);
  return mask && area ? intersection(area, mask) : area;
}

export function layoutSelection(layers: Layer[], ids: readonly string[]): LayoutItem[] {
  const locations = selectedRoots(layers, ids);
  if (locations.some(item => item.layer.locked || item.parents.some(parent => parent.locked || !parent.visible))) return [];
  return locations.flatMap(({ layer }) => {
    const bounds = contentBounds(layer);
    return bounds ? [{ layer, bounds }] : [];
  });
}

export function layoutBounds(items: readonly LayoutItem[]): Rect | null {
  return items.reduce<Rect | null>((area, item) => area ? union(area, item.bounds) : item.bounds, null);
}

export function arrangeLayers(items: LayoutItem[], action: Arrange): Map<string, Point> {
  const area = layoutBounds(items);
  if (!area || items.length < 2) return new Map();
  const horizontal = action === 'left' || action === 'centerX' || action === 'right' || action === 'spaceX';
  const axis = horizontal ? 'x' : 'y';
  const size = horizontal ? 'width' : 'height';
  const delta = (shift: number): Point => horizontal ? { x: shift, y: 0 } : { x: 0, y: shift };
  if (action === 'spaceX' || action === 'spaceY') {
    if (items.length < 3) return new Map();
    const sorted = [...items].sort((a, b) => a.bounds[axis] - b.bounds[axis]);
    const last = sorted.at(-1)!.bounds;
    let start = sorted[0].bounds[axis];
    const spacing = (last[axis] + last[size] - start - items.reduce((sum, item) => sum + item.bounds[size], 0)) / (items.length - 1);
    return new Map(sorted.map(({ layer, bounds: box }) => {
      const shift = delta(start - box[axis]);
      start += box[size] + spacing;
      return [layer.id, shift];
    }));
  }
  const anchor = action === 'centerX' || action === 'centerY' ? .5 : action === 'right' || action === 'bottom' ? 1 : 0;
  return new Map(items.map(({ layer, bounds: box }) => [layer.id, delta(area[axis] - box[axis] + anchor * (area[size] - box[size]))]));
}

export function translateLayer(layer: Layer, delta: Point): Layer {
  if (!delta.x && !delta.y) return layer;
  const move = (point: Point) => ({ x: point.x + delta.x, y: point.y + delta.y });
  const mask = layer.kind === 'group' || layer.kind === 'adjustment' ? layer.mask && transformMask(layer.mask, move) : layer.mask;
  if (layer.kind === 'adjustment') return mask ? { ...layer, mask } : layer;
  const clipped = layer.clipped?.map(clip => clip.mask ? { ...clip, mask: transformMask(clip.mask, move) } : clip);
  if (layer.kind === 'group') return { ...layer, mask, clipped, children: layer.children.map(child => translateLayer(child, delta)) };
  if (layer.kind === 'text') return { ...layer, clipped, origin: move(layer.origin) };
  return { ...layer, clipped, placement: { ...layer.placement, ...move(layer.placement) } };
}

export function translateLayers(layers: Layer[], deltas: ReadonlyMap<string, Point>): Layer[] {
  const next = layers.map(layer => {
    const delta = deltas.get(layer.id);
    if (delta) return translateLayer(layer, delta);
    if (layer.kind !== 'group') return layer;
    const children = translateLayers(layer.children, deltas);
    return children === layer.children ? layer : { ...layer, children };
  });
  return next.every((layer, i) => layer === layers[i]) ? layers : next;
}

export function snapLayout(area: Rect, delta: Point, guides: readonly Guide[], distance: number) {
  function nearest(axis: Guide['axis'], size: 'width' | 'height') {
    let offset = 0, closest = distance;
    let guide: Guide | undefined;
    for (const candidate of guides) {
      if (candidate.axis !== axis) continue;
      for (const part of [0, .5, 1]) {
        const shift = candidate.position - (area[axis] + delta[axis] + area[size] * part);
        if (Math.abs(shift) > closest) continue;
        closest = Math.abs(shift);
        offset = shift;
        guide = candidate;
      }
    }
    return { value: delta[axis] + offset, guide };
  }
  const x = nearest('x', 'width');
  const y = nearest('y', 'height');
  return { delta: { x: x.value, y: y.value }, guideX: x.guide?.id, guideY: y.guide?.id };
}
