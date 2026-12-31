import { newId, type AdjustmentLayer, type ClipTarget, type GroupLayer, type Layer } from './document';

export const MAX_LAYERS = 256;
export const MAX_LAYER_DEPTH = 12;

export interface LayerLocation {
  layer: Layer;
  stack: Layer[];
  index: number;
  parents: ClipTarget[];
  clipped: boolean;
}

export function findLayer(stack: Layer[], id: string | null | undefined, parents: ClipTarget[] = []): LayerLocation | null {
  if (!id) return null;
  const index = stack.findIndex(layer => layer.id === id);
  if (index >= 0) return { layer: stack[index], stack, index, parents, clipped: false };
  for (const layer of stack) {
    if (layer.kind === 'adjustment') continue;
    const clip = layer.clipped?.findIndex(item => item.id === id) ?? -1;
    if (clip >= 0) return { layer: layer.clipped![clip], stack: layer.clipped!, index: clip, parents: [...parents, layer], clipped: true };
    if (layer.kind === 'group') {
      const found = findLayer(layer.children, id, [...parents, layer]);
      if (found) return found;
    }
  }
  return null;
}

export function listLayers(stack: Layer[]): Layer[] {
  return stack.flatMap(layer => {
    if (layer.kind === 'adjustment') return [layer];
    return [layer, ...(layer.clipped ?? []), ...(layer.kind === 'group' ? listLayers(layer.children) : [])];
  });
}

export function selectedRoots(layers: Layer[], ids: readonly string[]): LayerLocation[] {
  const selected = new Set(ids);
  const result: LayerLocation[] = [];
  function visit(stack: Layer[], parents: ClipTarget[], clipped = false) {
    for (const [index, layer] of stack.entries()) {
      if (selected.has(layer.id)) {
        result.push({ layer, stack, index, parents, clipped });
      } else if (layer.kind !== 'adjustment') {
        const trail = [...parents, layer];
        if (layer.clipped) visit(layer.clipped, trail, true);
        if (layer.kind === 'group') visit(layer.children, trail);
      }
    }
  }
  visit(layers, []);
  return result;
}

export function changeLayer(stack: Layer[], id: string, change: (layer: Layer) => Layer): Layer[] {
  const found = findLayer(stack, id);
  if (!found) return stack;
  const layer = change(found.layer);
  if (layer === found.layer) return stack;
  const updated = [...found.stack];
  updated[found.index] = layer;
  return replaceStack(stack, found, updated);
}

export function isAdjustment(layer: Layer): layer is AdjustmentLayer {
  return layer.kind === 'adjustment';
}

export function clipRecipient(layers: Layer[], id?: string) {
  const location = findLayer(layers, id);
  return location && !isAdjustment(location.layer) && location.layer.visible
    && !location.parents.some(parent => parent.locked || !parent.visible) ? location.layer : null;
}

export function appendClips(layers: Layer[], target: string, clips: AdjustmentLayer[]) {
  return changeLayer(layers, target, layer => {
    if (isAdjustment(layer)) return layer;
    const clipped = [...(layer.clipped ?? []), ...clips];
    return layer.kind === 'group' ? { ...layer, isolation: 'isolate', clipped } : { ...layer, clipped };
  });
}

export function replaceStack(root: Layer[], location: LayerLocation, stack: Layer[]): Layer[] {
  if (stack === location.stack) return root;
  for (let depth = location.parents.length - 1; depth >= 0; depth--) {
    const parent = location.parents[depth];
    const container = depth > 0 ? (location.parents[depth - 1] as GroupLayer).children : root;
    const updated = [...container];
    const index = container.indexOf(parent);
    updated[index] = depth === location.parents.length - 1 && location.clipped
      ? { ...parent, clipped: stack as AdjustmentLayer[] }
      : { ...parent as GroupLayer, children: stack };
    stack = updated;
  }
  return stack;
}

export function addLayerToStack(root: Layer[], selected: string | null, layer: Layer) {
  let location = findLayer(root, selected);
  const lockedParent = location?.parents.find(parent => parent.locked);
  if (lockedParent) location = findLayer(root, lockedParent.id);
  if (location?.clipped) location = findLayer(root, location.parents.at(-1)?.id);
  if (!location) return [...root, layer];
  if (location.layer.kind === 'group' && !location.layer.locked) {
    const group = location.layer;
    return changeLayer(root, group.id, () => ({ ...group, children: [...group.children, layer] }));
  }
  const stack = [...location.stack];
  stack.splice(location.index + 1, 0, layer);
  return replaceStack(root, location, stack);
}

export function cloneLayer(layer: Layer): Layer {
  const id = newId();
  if (layer.kind === 'adjustment') return { ...layer, id };
  const clipped = layer.clipped?.map(item => ({ ...item, id: newId() }));
  if (layer.kind === 'group') return { ...layer, id, clipped, children: layer.children.map(cloneLayer) };
  return layer.kind === 'raster' ? { ...layer, id, clipped, surface: layer.smartObject ? layer.surface : layer.surface.duplicate() }
    : { ...layer, id, clipped };
}

export function checkLayerTree(stack: Layer[], depth = 0): number {
  if (depth > MAX_LAYER_DEPTH) throw new Error('图层组嵌套过深。');
  const count = stack.reduce((total, layer) => total + 1
    + (layer.kind === 'adjustment' ? 0 : layer.clipped?.length ?? 0)
    + (layer.kind === 'group' ? checkLayerTree(layer.children, depth + 1) : 0), 0);
  if (count > MAX_LAYERS) throw new Error('项目最多支持 ' + MAX_LAYERS + ' 个图层。');
  return count;
}
