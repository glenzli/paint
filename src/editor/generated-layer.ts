import { pixels, type Layer, type PaintDocument, type RasterLayer } from './document';
import { clamp, maxLayerScale, minLayerScale } from './geometry';
import { findLayer, replaceStack } from './layers';
import { context2D, encodeCanvas, loadSource, makeCanvas, type CanvasImageSource } from './raster';

export type GenerationSource = { kind: 'composite' } | { kind: 'layer'; layerId: string };

export interface GenerationRecipe {
  source: GenerationSource;
  direction: string;
}

export interface GenerationBinding {
  artworkRevision: string;
  targetId?: string;
}

export const MAX_GENERATION_DIRECTION = 1200;

function layersBelow(stack: Layer[], id: string): Layer[] | null {
  for (const [index, layer] of stack.entries()) {
    if (layer.id === id) return stack.slice(0, index);
    if (layer.kind === 'group') {
      const children = layersBelow(layer.children, id);
      if (children) return [...stack.slice(0, index), { ...layer, children }];
    }
  }
  return null;
}

export function generationTarget(doc: PaintDocument, id: string) {
  const location = findLayer(doc.layers, id);
  if (!location || location.layer.kind !== 'raster' || !location.layer.generation || !location.layer.visible || location.layer.locked
    || location.parents.some(parent => !parent.visible || parent.locked)) return null;
  return { location, layer: location.layer };
}

export function generationInput(doc: PaintDocument, source: GenerationSource, targetId?: string): PaintDocument {
  if (source.kind === 'composite') {
    if (!targetId) return doc;
    const layers = layersBelow(doc.layers, targetId);
    if (!layers) throw new Error('生成图层已不存在。');
    return { ...doc, layers };
  }

  const layer = findLayer(doc.layers, source.layerId)?.layer;
  if (!layer || layer.kind === 'adjustment' || layer.id === targetId) throw new Error('关联图层已不可用，请重新选择生成来源。');
  const isolated = [{ ...layer, visible: true }];
  const target = targetId && findLayer(isolated, targetId);
  // A linked result can be moved into its source group. Exclude its pixels from the next input.
  const layers = target ? replaceStack(isolated, target, target.stack.filter(item => item.id !== targetId)) : isolated;
  return { ...doc, layers };
}

async function fitSource(source: CanvasImageSource, width: number, height: number) {
  if (source.width === width && source.height === height) return source;
  const canvas = makeCanvas(width, height);
  const scale = Math.min(width / source.width, height / source.height);
  const w = source.width * scale;
  const h = source.height * scale;
  try {
    context2D(canvas).drawImage(source.image, (width - w) / 2, (height - h) / 2, w, h);
    return await loadSource(await encodeCanvas(canvas));
  } finally {
    canvas.width = 1;
  }
}

export async function generatedLayer(image: Blob, doc: PaintDocument, generation: GenerationRecipe, target?: RasterLayer): Promise<RasterLayer> {
  const frame = doc.frame;
  let source = await loadSource(image);
  if (target) {
    source = await fitSource(source, target.surface.width, target.surface.height);
    return { ...pixels(target.name, frame, source), generation, placement: target.placement };
  }
  const fit = Math.min(frame.width / source.width, frame.height / source.height);
  if (fit < minLayerScale) {
    source = await fitSource(source, Math.max(1, Math.floor(source.width * fit / minLayerScale)),
      Math.max(1, Math.floor(source.height * fit / minLayerScale)));
  }
  const scale = clamp(Math.min(frame.width / source.width, frame.height / source.height), minLayerScale, maxLayerScale);
  const words = Array.from(generation.direction.trim().split(/[\n，。；,;]/u, 1)[0]);
  const name = '生成 · ' + (words.slice(0, 24).join('') || '画面') + (words.length > 24 ? '…' : '');
  const layer = pixels(name, frame, source);
  return { ...layer, generation, placement: { ...layer.placement, scale } };
}
