import { advancedPlacement, corners, hasWarp, placedBounds, placementAngle, placementPlane, placementQuad, placementScale, placementScaleY, toLocal, toWorld,
  turnPoint, withLayerAngle, type Placement, type Point, type Rect } from './geometry';
import { meshMask, paintMeshMask, projectMask, transformMask, type Mask, type SavedSelection } from './mask';
import { adjustmentLabel, type AdjustmentEffect } from './adjustments';
import { type BlendMode } from './blend';
import { type PrintSetup } from './color';
import { fillModes, type LayerFill } from './fill';
import { mapPath, type SavedPath } from './path';
import { type GenerationRecipe } from './generated-layer';
import { checkImageSize, loadP3Source, RasterSurface, snapshotTile, type ImageSource, type WideImageSource } from './raster';
import { textPoint, type TextStyle } from './text';
import { type SavedPlan } from './plans';
import { samePuppet } from './puppet';
import { P3_16 } from './wide-color';

interface LayerBase { id: string; name: string; visible: boolean; locked: boolean; opacity: number; blendMode?: BlendMode; maskPathId?: string }
interface ClipBase extends LayerBase { clipped?: AdjustmentLayer[] }
export interface RasterLayer extends ClipBase {
  kind: 'raster';
  surface: RasterSurface;
  placement: Placement;
  mask?: Mask | null;
  generation?: GenerationRecipe;
  smartObject?: PaintDocument;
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

export interface Guide { id: string; axis: 'x' | 'y'; position: number }
export const MAX_GUIDES = 64;

export interface PaintDocument {
  id: string;
  projectId: string;
  artworkRevision?: string;
  name: string;
  frame: Rect;
  layers: Layer[];
  plans?: SavedPlan[];
  selections?: SavedSelection[];
  activeSelection?: Mask;
  paths?: SavedPath[];
  protectionPathId?: string;
  guides?: Guide[];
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

export function fillLayer(frame: Rect, fill: LayerFill, wide: boolean, mask: Mask | null): RasterLayer {
  const name = fillModes.find(mode => mode.id === fill.mode)!.label;
  const layer: RasterLayer = {
    ...layerBase(name), kind: 'raster', surface: new RasterSurface(frame.width, frame.height, undefined, wide, fill),
    placement: { x: frame.x, y: frame.y, turn: 0, flipX: false, flipY: false },
  };
  return mask ? { ...layer, mask: maskInLayer(mask, layer) } : layer;
}

export function setLayerFill(layer: Layer, fill: LayerFill): Layer {
  if (layer.kind !== 'raster' || !layer.surface.fill || layer.surface.fill === fill) return layer;
  const { width, height, wide } = layer.surface;
  return { ...layer, surface: new RasterSurface(width, height, undefined, wide, fill) };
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
    : hasWarp(layer.placement) ? meshMask(layer.mask, { quad: corners(layer.surface.bounds) }, placementPlane(layer.placement, layer.surface))
      : advancedPlacement(layer.placement) ? projectMask(layer.mask, corners(layer.surface.bounds), placementQuad(layer.placement, layer.surface))
      : transformMask(layer.mask, point => toWorld(point, layer.placement, layer.surface), placementScale(layer.placement)));
  worldMasks.set(layer, mask);
  return mask;
}

export function maskInLayer(mask: Mask, { placement, surface }: RasterLayer): Mask {
  if (!advancedPlacement(placement)) {
    return transformMask(mask, point => toLocal(point, placement, surface), 1 / placementScale(placement));
  }
  const footprint = placedBounds(surface.bounds, placement, surface);
  if (!mask.edits && !mask.boundary && !mask.feather && footprint.x >= mask.x && footprint.y >= mask.y
    && footprint.x + footprint.width <= mask.x + mask.width && footprint.y + footprint.height <= mask.y + mask.height) return surface.bounds;
  const local = corners(surface.bounds);
  return hasWarp(placement) ? meshMask(mask, placementPlane(placement, surface), { quad: local })
    : projectMask(mask, placementQuad(placement, surface), local);
}

export function setLayerMask(layer: Layer, mask: Mask | null): Layer {
  if (layer.kind === 'adjustment') return { ...layer, mask, feather: mask?.feather ?? 0, maskPathId: undefined };
  if (layer.kind === 'group') return { ...layer, mask, maskPathId: undefined };
  if (layer.kind === 'text') {
    return { ...layer, maskPathId: undefined,
      mask: mask && transformMask(mask, point => turnPoint({ x: point.x - layer.origin.x, y: point.y - layer.origin.y }, -layer.turn)) };
  }
  if (hasWarp(layer.placement) && layer.mask && mask?.edits?.length === 2) {
    const [prior, stroke] = mask.edits;
    if (stroke.shape.kind === 'stroke' && (stroke.mode === 'add' || stroke.mode === 'subtract') && prior === layerMask(layer)?.edits?.[0]) {
      const painted = paintMeshMask(layer.surface.bounds, layer.mask, placementPlane(layer.placement, layer.surface), stroke.shape, stroke.mode);
      return painted === layer.mask ? layer : { ...layer, mask: painted, maskPathId: undefined };
    }
  }
  return { ...layer, mask: mask && maskInLayer(mask, layer), maskPathId: undefined };
}

export function placeRasterLayer(layer: RasterLayer, placement: Placement): RasterLayer {
  const previous = layer.placement;
  const sameShape = placement.flipX === previous.flipX && placement.flipY === previous.flipY
    && placementAngle(placement) === placementAngle(previous) && placementScale(placement) === placementScale(previous)
    && placementScaleY(placement) === placementScaleY(previous) && placement.perspective === previous.perspective
    && placement.mesh === previous.mesh && samePuppet(previous.puppet, placement.puppet);
  const dx = placement.x - previous.x, dy = placement.y - previous.y;
  if (sameShape && !dx && !dy) return previous.puppet === placement.puppet ? layer : { ...layer, placement };
  const { surface } = layer;
  const projected = advancedPlacement(previous) || advancedPlacement(placement);
  const clipped = layer.clipped?.some(clip => clip.mask) ? layer.clipped.map(clip => {
    if (!clip.mask) return clip;
    const source = layerMask(clip)!;
    let mask: Mask;
    if (sameShape) mask = transformMask(source, point => ({ x: point.x + dx, y: point.y + dy }));
    else if (hasWarp(previous) || hasWarp(placement)) mask = meshMask(source, placementPlane(previous, surface), placementPlane(placement, surface));
    else if (projected) mask = projectMask(source, placementQuad(previous, surface), placementQuad(placement, surface));
    else mask = transformMask(source, point => toWorld(toLocal(point, previous, surface), placement, surface),
      placementScale(placement) / placementScale(previous));
    return { ...clip, mask, feather: mask.feather ?? 0 };
  }) : layer.clipped;
  return { ...layer, placement, clipped };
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
    if (layer.kind !== 'raster' || layer.surface.wide || layer.smartObject) return layer;
    const old = layer.surface;
    const original = old.source;
    let source: ImageSource | undefined = original;
    if (original?.kind === 'srgb') {
      source = decoded.get(original.blob) ?? await loadP3Source(original.blob);
      if (source.width !== old.width || source.height !== old.height) throw new Error('原图转换后的像素尺寸不匹配。');
      decoded.set(original.blob, source);
    }
    const surface = new RasterSurface(old.width, old.height, source, true, old.fill);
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
  const guides = doc.guides?.map(guide => {
    const axis = turn % 2 === 0 ? guide.axis : guide.axis === 'x' ? 'y' : 'x';
    const point = rotatePoint({ x: guide.axis === 'x' ? guide.position : 0, y: guide.axis === 'y' ? guide.position : 0 });
    return { ...guide, axis, position: point[axis] };
  });
  return { ...doc, frame: transformMask(doc.frame, rotatePoint), layers: doc.layers.map(turnLayer), guides,
    paths: doc.paths?.map(path => ({ ...path, contours: mapPath(path.contours, rotatePoint) })),
    activeSelection: doc.activeSelection && transformMask(doc.activeSelection, rotatePoint),
    selections: doc.selections?.map(selection => ({ ...selection, mask: transformMask(selection.mask, rotatePoint) })) };
}
