import { type AdjustmentLayer, type Layer } from './document';
import { findLayer, MAX_LAYER_DEPTH, selectedRoots, type LayerLocation } from './layers';

export interface LayerDrop { targetId: string | null; position: 'above' | 'inside' | 'below' }

export interface LayerDrag {
  layers: Layer[];
  items: LayerLocation[];
  ids: Set<string>;
  clipped: boolean;
  depth: number;
}

function depthOf(layer: Layer): number {
  return layer.kind === 'group' ? 1 + Math.max(0, ...layer.children.map(depthOf)) : 0;
}

export function prepareLayerDrag(layers: Layer[], ids: readonly string[]): LayerDrag {
  const items = selectedRoots(layers, ids);
  if (!items.length || items.some(item => item.layer.locked || item.parents.some(parent => parent.locked))) {
    throw new Error('拖动前请解锁所选图层和它们所在的组。');
  }
  const first = items[0];
  if (items.some(item => item.clipped !== first.clipped || (item.clipped && item.stack !== first.stack))) {
    throw new Error('剪贴调整可在原图层内排序。跨组移动时请选择它所依附的图层。');
  }
  return { layers, items, ids: new Set(items.map(item => item.layer.id)), clipped: first.clipped,
    depth: Math.max(...items.map(item => depthOf(item.layer))) };
}

export function layerDropDestination(drag: LayerDrag, drop: LayerDrop) {
  if (!drop.targetId) return drag.clipped ? null : { ownerId: null, stack: drag.layers,
    index: drop.position === 'below' ? 0 : drag.layers.length };
  const target = findLayer(drag.layers, drop.targetId);
  if (!target || drag.ids.has(target.layer.id) || target.parents.some(parent => drag.ids.has(parent.id) || parent.locked)) return null;
  if (drop.position === 'inside') {
    if (target.layer.kind !== 'group' || drag.clipped || target.layer.locked || target.parents.length + 1 + drag.depth > MAX_LAYER_DEPTH) return null;
    return { ownerId: target.layer.id, stack: target.layer.children, index: target.layer.children.length };
  }
  if (drag.clipped !== target.clipped || (drag.clipped && target.stack !== drag.items[0].stack)
    || (!drag.clipped && target.parents.length + drag.depth > MAX_LAYER_DEPTH)) return null;
  return { ownerId: target.parents.at(-1)?.id ?? null, stack: target.stack,
    index: target.index + (drop.position === 'above' ? 1 : 0) };
}

export function reorderLayers(drag: LayerDrag, drop: LayerDrop): Layer[] {
  const destination = layerDropDestination(drag, drop);
  if (!destination) return drag.layers;
  const owner = destination.ownerId;
  const insertAt = destination.stack.slice(0, destination.index).filter(layer => !drag.ids.has(layer.id)).length;
  const incoming = drag.items.map(item => item.layer);
  function rewrite(stack: Layer[], ownerId: string | null, clipped = false): Layer[] {
    const unchanged = stack.length;
    const next = stack.filter(layer => !drag.ids.has(layer.id)).map(layer => {
      if (layer.kind === 'adjustment') return layer;
      const clips = layer.clipped && rewrite(layer.clipped, layer.id, true) as AdjustmentLayer[];
      if (layer.kind === 'group') {
        const children = rewrite(layer.children, layer.id);
        if (children !== layer.children || clips !== layer.clipped) return { ...layer, children, clipped: clips };
      } else if (clips !== layer.clipped) return { ...layer, clipped: clips };
      return layer;
    });
    if (ownerId === owner && clipped === drag.clipped) next.splice(insertAt, 0, ...incoming);
    return next.length === unchanged && next.every((layer, index) => layer === stack[index]) ? stack : next;
  }
  return rewrite(drag.layers, null);
}
