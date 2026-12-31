import { layerMask, setLayerMask, type AdjustmentLayer, type Layer, type PaintDocument } from './document';
import { excludePathFromMask, maskFromPath } from './mask';
import { checkPaths, type SavedPath } from './path';

export function protectionPath(doc: PaintDocument) {
  return doc.paths?.find(path => path.id === doc.protectionPathId);
}

export function applyPathMask<T extends Layer>(layer: T, path: SavedPath): T {
  const mask = { ...maskFromPath(path.contours), feather: layerMask(layer)?.feather };
  return { ...setLayerMask(layer, mask), maskPathId: path.id } as T;
}

function updatePathMasks(layers: Layer[], id: string, path?: SavedPath): Layer[] {
  const link = <T extends Layer>(layer: T): T => {
    if (layer.maskPathId !== id) return layer;
    return path ? applyPathMask(layer, path) : { ...layer, maskPathId: undefined };
  };
  let changed = false;
  const next = layers.map(layer => {
    let update = link(layer);
    if (update.kind !== 'adjustment' && update.clipped?.some(clip => clip.maskPathId === id)) {
      update = { ...update, clipped: update.clipped.map(clip => link<AdjustmentLayer>(clip)) };
    }
    if (update.kind === 'group') {
      const children = updatePathMasks(update.children, id, path);
      if (children !== update.children) update = { ...update, children };
    }
    changed ||= update !== layer;
    return update;
  });
  return changed ? next : layers;
}

export function editDocumentPath(doc: PaintDocument, path: SavedPath) {
  if (!doc.paths?.some(item => item.id === path.id)) return doc;
  const paths = doc.paths.map(item => item.id === path.id ? path : item);
  checkPaths(paths);
  return { ...doc, paths, layers: updatePathMasks(doc.layers, path.id, path) };
}

export function deleteDocumentPath(doc: PaintDocument, id: string) {
  return { ...doc, paths: doc.paths?.filter(item => item.id !== id), layers: updatePathMasks(doc.layers, id),
    protectionPathId: doc.protectionPathId === id ? undefined : doc.protectionPathId };
}

export function protectPlanLayers(doc: PaintDocument, layers: Layer[]) {
  const path = protectionPath(doc);
  if (!path) return layers;
  return layers.map(layer => {
    const current = layerMask(layer);
    const mask = excludePathFromMask(doc.frame, current, path.contours);
    return mask === current ? layer : setLayerMask(layer, mask);
  });
}
