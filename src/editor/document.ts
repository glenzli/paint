import { placementAngle, placementScale, toLocal, toWorld, turnPoint, withLayerAngle, type Placement, type Point, type Rect } from './geometry';
import { transformMask, type Mask, type SavedSelection } from './mask';
import { adjustmentLabel, type AdjustmentEffect } from './adjustments';
import { type BlendMode } from './blend';
import { type PrintSetup } from './color';
import { checkImageSize, loadP3Source, RasterSurface, snapshotTile, type ImageSource, type WideImageSource } from './raster';
import { textPoint, type TextStyle } from './text';
import { type SavedPlan } from './plans';
import { P3_16 } from './wide-color';

interface LayerBase { id: string; name: string; visible: boolean; locked: boolean; opacity: number; blendMode?: BlendMode }
interface ClipBase extends LayerBase { clipped?: AdjustmentLayer[] }
export interface RasterLayer extends ClipBase {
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
export interface GroupLayer extends ClipBase {
  kind: 'group';
  isolation: 'isolate' | 'auto';
  children: Layer[];
  mask?: Mask | null;
}
export interface TextLayer extends ClipBase {
  kind: 'text';
  origin: Point;
  turn: number;
  style: TextStyle;
  mask?: Mask | null;
}
export type ClipTarget = RasterLayer | GroupLayer | TextLayer;
export type Layer = ClipTarget | AdjustmentLayer;

export interface PaintDocument {
  id: string;
  projectId: string;
  artworkRevision?: string;
  name: string;
  frame: Rect;
  layers: Layer[];
  plans?: SavedPlan[];
  selections?: SavedSelection[];
  printSetup?: PrintSetup;
  workingSpace?: typeof P3_16;
}

export function retainDocument(doc: PaintDocument) {
  const views = new Map<RasterSurface, ReturnType<RasterSurface['retainForReading']>>();
  function retain(layer: Layer): Layer {
    if (layer.kind === 'group') return { ...layer, children: layer.children.map(retain) };
    if (layer.kind !== 'raster') return layer;
    let view = views.get(layer.surface);
    if (!view) {
      view = layer.surface.retainForReading();
      views.set(layer.surface, view);
    }
    return { ...layer, surface: view.surface };
  }
  return { doc: { ...doc, layers: doc.layers.map(retain),
    plans: doc.plans?.map(plan => ({ ...plan, layers: plan.layers.map(retain) })) },
  release: () => {
    for (const view of views.values()) view.release();
    views.clear();
  } };
}

export function newId(): string {
  return crypto.getRandomValues(new Uint32Array(3)).join('-');
}

function layerBase(name: string): LayerBase {
  return { id: newId(), name, visible: true, locked: false, opacity: 1 };
}

export function pixels(name: string, frame: Rect, source?: ImageSource, wide = source?.kind === 'p3'): RasterLayer {
  const width = source?.width ?? frame.width;
  const height = source?.height ?? frame.height;
  return {
    ...layerBase(name), kind: 'raster', surface: new RasterSurface(width, height, source, wide),
    placement: { x: frame.x + Math.round((frame.width - width) / 2), y: frame.y + Math.round((frame.height - height) / 2), turn: 0, flipX: false, flipY: false },
  };
}

export function adjustment(effect: AdjustmentEffect, mask: Mask | null = null, name = adjustmentLabel(effect.type)): AdjustmentLayer {
  return { ...layerBase(name), kind: 'adjustment', effect, mask, feather: mask?.feather ?? 0 };
}

export function group(name = '图层组', children: Layer[] = [], isolation: GroupLayer['isolation'] = 'isolate'): GroupLayer {
  return { ...layerBase(name), kind: 'group', children, isolation };
}

export function lettering(origin: Point, style: TextStyle, name = '文字'): TextLayer {
  return { ...layerBase(name), kind: 'text', origin, turn: 0, style };
}

const worldMasks = new WeakMap<RasterLayer | TextLayer, Mask>();

export function layerMask(layer: Layer): Mask | null {
  if (!layer.mask) return null;
  if (layer.kind === 'adjustment') {
    return (layer.mask.feather ?? 0) === layer.feather ? layer.mask : { ...layer.mask, feather: layer.feather };
  }
  if (layer.kind === 'group') return layer.mask;
  const mask = worldMasks.get(layer) ?? (layer.kind === 'text'
    ? transformMask(layer.mask, point => textPoint(layer, point))
    : transformMask(layer.mask, point => toWorld(point, layer.placement, layer.surface), placementScale(layer.placement)));
  worldMasks.set(layer, mask);
  return mask;
}

export function setLayerMask(layer: Layer, mask: Mask | null): Layer {
  if (layer.kind === 'adjustment') return { ...layer, mask, feather: mask?.feather ?? 0 };
  if (layer.kind === 'group') return { ...layer, mask };
  if (layer.kind === 'text') {
    return { ...layer, mask: mask && transformMask(mask, point => turnPoint({ x: point.x - layer.origin.x, y: point.y - layer.origin.y }, -layer.turn)) };
  }
  return { ...layer, mask: mask && transformMask(mask, point => toLocal(point, layer.placement, layer.surface),
    1 / placementScale(layer.placement)) };
}

export function setLayerMaskFeather(layer: Layer, width: number): Layer {
  if (!layer.mask) return layer;
  if (layer.kind === 'adjustment') return width === layer.feather ? layer : { ...layer, feather: width };
  const feather = layer.kind === 'raster' ? width / placementScale(layer.placement) : width;
  return feather === (layer.mask.feather ?? 0) ? layer : { ...layer, mask: { ...layer.mask, feather } };
}

export function blankDocument(name = '未命名', width = 1600, height = 1200, workingSpace?: typeof P3_16): PaintDocument {
  checkImageSize(width, height);
  const frame = { x: 0, y: 0, width, height };
  const id = newId();
  return { id, projectId: id, name, frame, layers: [pixels('图层 1', frame, undefined, workingSpace === P3_16)], workingSpace };
}

export function imageDocument(name: string, source: ImageSource): PaintDocument {
  const frame = { x: 0, y: 0, width: source.width, height: source.height };
  const id = newId();
  return { id, projectId: id, name, frame, layers: [{ ...pixels('原图', frame, source), locked: true }],
    workingSpace: source.kind === 'p3' ? P3_16 : undefined };
}

export async function promoteP3Layers(layers: Layer[]) {
  const decoded = new WeakMap<Blob, WideImageSource>();
  async function promote(layer: Layer): Promise<Layer> {
    if (layer.kind === 'group') return { ...layer, children: await convert(layer.children) };
    if (layer.kind !== 'raster' || layer.surface.wide) return layer;
    const old = layer.surface;
    const original = old.source;
    let source: ImageSource | undefined = original;
    if (original?.kind === 'srgb') {
      source = decoded.get(original.blob) ?? await loadP3Source(original.blob);
      if (source.width !== old.width || source.height !== old.height) throw new Error('原图转换后的像素尺寸不匹配。');
      decoded.set(original.blob, source);
    }
    const surface = new RasterSurface(old.width, old.height, source, true);
    for (const [key, tile] of old.edits) surface.restore(key, snapshotTile(tile));
    return { ...layer, surface };
  }
  async function convert(stack: Layer[]) {
    const result: Layer[] = [];
    for (const layer of stack) result.push(await promote(layer));
    return result;
  }
  return convert(layers);
}

export function rotateDocument(doc: PaintDocument, turn: number): PaintDocument {
  const rotatePoint = (point: { x: number; y: number }) => turnPoint(point, turn);
  const turnAdjustment = (layer: AdjustmentLayer): AdjustmentLayer =>
    layer.mask ? { ...layer, mask: transformMask(layer.mask, rotatePoint) } : layer;
  function turnLayer(layer: Layer): Layer {
    if (layer.kind === 'adjustment') return turnAdjustment(layer);
    const clipped = layer.clipped?.map(turnAdjustment);
    if (layer.kind === 'group') return { ...layer, clipped, mask: layer.mask && transformMask(layer.mask, rotatePoint), children: layer.children.map(turnLayer) };
    if (layer.kind === 'text') return { ...layer, clipped, origin: rotatePoint(layer.origin), turn: (layer.turn + turn + 4) % 4 };
    const { width, height } = layer.surface;
    const center = rotatePoint({ x: layer.placement.x + width / 2, y: layer.placement.y + height / 2 });
    const placement = withLayerAngle(layer.placement, placementAngle(layer.placement) + turn * 90);
    return { ...layer, clipped, placement: { ...placement, x: center.x - width / 2, y: center.y - height / 2 } };
  }
  return { ...doc, frame: transformMask(doc.frame, rotatePoint), layers: doc.layers.map(turnLayer),
    selections: doc.selections?.map(selection => ({ ...selection, mask: transformMask(selection.mask, rotatePoint) })) };
}
