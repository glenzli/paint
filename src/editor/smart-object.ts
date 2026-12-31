import { layerMask, newId, type Layer, type PaintDocument, type RasterLayer } from './document';
import { corners, hasWarp, intersection, pixelRect, placedBounds, placementPlane, toWorld, union, withLayerQuad, type Quad, type Rect } from './geometry';
import { listLayers } from './layers';
import { expanded, meshMask, transformMask } from './mask';
import { makeCanvas, MAX_EDGE, MAX_PIXELS, RasterSurface } from './raster';
import { CanvasRenderer, drawSample, exportWorkQueue, stackHalo } from './renderer';
import { textBounds } from './text';
import { P3_16 } from './wide-color';

function frameForLayers(layers: Layer[], fallback: Rect): Rect {
  let result: Rect | null = null;
  for (const layer of listLayers(layers)) {
    const area = layer.kind === 'text' ? textBounds(layer)
      : layer.kind === 'raster' ? placedBounds(layer.surface.bounds, layer.placement, layer.surface)
        : null;
    if (area?.width && area.height) result = result ? union(result, area) : area;
  }
  if (!result) return fallback;
  const frame = pixelRect(result, { x: result.x + result.width, y: result.y + result.height });
  return frame.width > MAX_EDGE || frame.height > MAX_EDGE || frame.width * frame.height > MAX_PIXELS ? fallback : frame;
}

export function forkObjectDocument(object: PaintDocument): PaintDocument {
  const pathIds = new Set(object.paths?.map(path => path.id));
  function fork(source: Layer): Layer {
    let layer = source.maskPathId && !pathIds.has(source.maskPathId) ? { ...source, maskPathId: undefined } : source;
    if (layer.kind !== 'adjustment' && layer.clipped?.some(clip => clip.maskPathId && !pathIds.has(clip.maskPathId))) {
      layer = { ...layer, clipped: layer.clipped.map(clip => ({ ...clip, maskPathId: clip.maskPathId && pathIds.has(clip.maskPathId) ? clip.maskPathId : undefined })) };
    }
    if (layer.kind === 'group') return { ...layer, children: layer.children.map(fork) };
    return layer.kind === 'raster' ? { ...layer, surface: layer.surface.fork() } : layer;
  }
  return { ...object, id: newId(), layers: object.layers.map(fork),
    plans: object.plans?.map(plan => ({ ...plan, layers: plan.layers.map(fork) })) };
}

async function composite(object: PaintDocument, previous?: RasterSurface, damage: Rect = object.frame) {
  const { frame, workingSpace } = object;
  const wide = workingSpace === P3_16;
  const surface = previous?.fork() ?? new RasterSurface(frame.width, frame.height, undefined, wide);
  const viewport = intersection(frame, damage);
  if (!viewport) return surface;
  const local = { ...viewport, x: viewport.x - frame.x, y: viewport.y - frame.y };
  const renderer = new CanvasRenderer(makeCanvas(1, 1), 48 * 1024 * 1024);
  const queue = exportWorkQueue();
  try {
    for (const key of surface.keys(local)) {
      const tile = surface.tileRect(key);
      const world = { ...tile, x: frame.x + tile.x, y: frame.y + tile.y };
      if (wide) {
        const pixels = new Uint16Array(tile.width * tile.height * 4);
        await renderer.renderP3Tile(object, world, queue.next);
        await renderer.readP3Into(pixels, tile.width, 0, 0, queue.next);
        surface.restore(key, surface.source || pixels.some((value, i) => i % 4 === 3 && value > 0) ? pixels : null);
      } else {
        const ctx = drawSample(renderer, object, world);
        const pixels = ctx.getImageData(0, 0, tile.width, tile.height);
        ctx.canvas.width = 1;
        surface.restore(key, surface.source || pixels.data.some((value, i) => i % 4 === 3 && value > 0) ? pixels : null);
        await queue.next();
      }
    }
  } finally {
    renderer.dispose();
    queue.close();
  }
  return surface;
}

export async function embedLayer(parent: PaintDocument, layer: Exclude<Layer, { kind: 'adjustment' }>): Promise<RasterLayer> {
  if (layer.kind === 'group' && layer.isolation === 'auto') {
    throw new Error('穿透组会影响外部图层。请先在图层属性里将组设为「隔离」，确认合成后再转换。');
  }
  if (listLayers([layer]).some(item => item.kind === 'raster' && item.smartObject)) {
    throw new Error('请选择不含智能对象的图层或图层组。');
  }
  const id = newId();
  const contents: Layer[] = layer.kind === 'group' ? layer.children
    : [{ ...layer, id: newId(), visible: true, locked: false, opacity: 1, blendMode: undefined, mask: null, clipped: undefined }];
  const frame = layer.kind === 'raster' ? layer.surface.bounds : frameForLayers(contents, parent.frame);
  if (layer.kind === 'raster') {
    contents[0] = { ...contents[0], kind: 'raster', surface: layer.surface,
      placement: { x: 0, y: 0, turn: 0, flipX: false, flipY: false } };
  }
  const workingSpace = layer.kind === 'raster' ? (layer.surface.wide ? P3_16 : undefined) : parent.workingSpace;
  const smartObject = forkObjectDocument({ id, projectId: id, name: layer.name, frame, layers: contents, workingSpace });
  const surface = layer.kind === 'raster' && !layer.surface.fill ? layer.surface.fork() : await composite(smartObject);
  const placement = layer.kind === 'raster' ? layer.placement : { x: frame.x, y: frame.y, turn: 0, flipX: false, flipY: false };
  const mask = layer.kind === 'raster' ? layer.mask : layerMask(layer);
  return {
    kind: 'raster', id: layer.id, name: layer.name, visible: layer.visible, locked: layer.locked, opacity: layer.opacity,
    blendMode: layer.blendMode, clipped: layer.clipped, smartObject, surface, placement,
    maskPathId: layer.maskPathId,
    mask: layer.kind === 'raster' || !mask ? mask : transformMask(mask, point => ({ x: point.x - frame.x, y: point.y - frame.y })),
  };
}

function contentDamage(before: Layer[], after: Layer[]): Rect | null | undefined {
  if (before.length !== after.length) return;
  let damage: Rect | null = null;
  for (const [i, next] of after.entries()) {
    const prior = before[i];
    if (prior.kind !== next.kind || prior.id !== next.id || prior.visible !== next.visible
      || prior.opacity !== next.opacity || prior.blendMode !== next.blendMode || prior.mask !== next.mask) return;
    let area: Rect | null | undefined = null;
    if (next.kind === 'group' && prior.kind === 'group') {
      if (next.isolation !== prior.isolation || next.clipped !== prior.clipped) return;
      area = contentDamage(prior.children, next.children);
      if (area === undefined) return;
    } else if (next.kind === 'raster' && prior.kind === 'raster') {
      if (next.placement !== prior.placement || next.surface !== prior.surface || next.clipped !== prior.clipped) return;
      const patch = next.surface.changedAreaSince(0);
      if (patch) area = placedBounds(expanded(patch, 1), next.placement, next.surface);
    } else if (prior !== next) return;
    if (area) damage = damage ? union(damage, area) : area;
  }
  return damage;
}

export async function refreshSmartObject(instance: RasterLayer, baseline: PaintDocument, edited: PaintDocument) {
  const before = baseline.frame;
  const frame = edited.frame;
  const resize = before.width !== frame.width || before.height !== frame.height || before.x !== frame.x || before.y !== frame.y;
  const rebuild = resize || baseline.workingSpace !== edited.workingSpace;
  const damage = rebuild ? undefined : contentDamage(baseline.layers, edited.layers);
  let surface = instance.surface;
  if (damage === undefined) surface = await composite(edited);
  else if (damage) {
    const area = expanded(damage, stackHalo(edited.layers) + 1);
    surface = await composite(edited, surface, pixelRect(area, { x: area.x + area.width, y: area.y + area.height }));
  }
  const id = baseline.projectId;
  function update(layer: Layer): Layer {
    if (layer.kind === 'group') {
      const children = layer.children.map(update);
      return children.some((child, i) => child !== layer.children[i]) ? { ...layer, children } : layer;
    }
    if (layer.kind !== 'raster' || layer.smartObject?.projectId !== id) return layer;
    if (!resize) return { ...layer, surface, smartObject: edited };
    const dx = frame.x - before.x;
    const dy = frame.y - before.y;
    const original = { ...layer.placement, mesh: undefined, puppet: undefined };
    const center = toWorld({ x: dx + frame.width / 2, y: dy + frame.height / 2 }, { ...original, perspective: undefined }, layer.surface);
    const rebased = { ...layer.placement, x: center.x - frame.width / 2, y: center.y - frame.height / 2 };
    const footprint = layer.placement.perspective && corners({ ...surface.bounds, x: dx, y: dy })
      .map(point => toWorld(point, original, layer.surface)) as Quad | undefined;
    const placement = footprint ? withLayerQuad(rebased, surface, footprint) ?? rebased : rebased;
    const clipped = hasWarp(layer.placement) ? layer.clipped?.map(clip => {
      const mask = layerMask(clip);
      return mask ? { ...clip, mask: meshMask(mask, placementPlane(layer.placement, layer.surface), placementPlane(placement, surface)), feather: 0 } : clip;
    }) : layer.clipped;
    return { ...layer, smartObject: edited, surface,
      placement, clipped,
      mask: layer.mask && transformMask(layer.mask, point => ({ x: point.x - dx, y: point.y - dy })) };
  }
  return (doc: PaintDocument): PaintDocument => ({ ...doc,
    layers: doc.layers.map(update), plans: doc.plans?.map(plan => ({ ...plan, layers: plan.layers.map(update) })),
  });
}
