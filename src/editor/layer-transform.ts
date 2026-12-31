import { placeRasterLayer, type PaintDocument, type RasterLayer } from './document';
import { bounds, clamp, corners, maxLayerScale, minLayerScale, placementAngle, placementPlane, placementQuad, placementScale, placementScaleY,
  planeMapping, quadProjection, toLocal, toWorld, validMeshPlane, withLayerAngle, withLayerQuad, withLayerScales,
  type Placement, type Point, type Quad, type Rect } from './geometry';
import { flatMesh, meshGrid, meshSteps } from './mesh';
import { addPuppetPin } from './puppet';
import { context2D, makeCanvas } from './raster';
import { CanvasRenderer } from './renderer';

export type TransformMode = 'scale' | 'stretch' | 'perspective' | 'mesh' | 'puppet';
export type TransformHandle = number | 'top' | 'bottom' | 'left' | 'right' | 'rotate';

const sideCorners = { top: [0, 1], bottom: [2, 3], left: [0, 2], right: [1, 3] } as const;
const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } as const;

export function transformHandlePoint(quad: Quad, handle: Exclude<TransformHandle, 'rotate'>) {
  if (typeof handle === 'number') return quad[handle];
  const [a, b] = sideCorners[handle];
  return { x: (quad[a].x + quad[b].x) / 2, y: (quad[a].y + quad[b].y) / 2 };
}

export function pinLayer(layer: RasterLayer, point: Point): Placement | null {
  const { surface, placement } = layer;
  const local = toLocal(point, placement, surface);
  if (!(local.x >= 0 && local.y >= 0 && local.x <= surface.width && local.y <= surface.height)) return null;
  const puppet = addPuppetPin(placement.puppet, placement.mesh, surface.width / surface.height,
    { x: local.x / surface.width, y: local.y / surface.height });
  if (!puppet) return null;
  const next = { ...placement, puppet };
  return validMeshPlane(placementPlane(next, surface)) ? next : null;
}

export function removeLayerPin(layer: RasterLayer, index: number): Placement | null {
  const { placement, surface } = layer;
  const current = placement.puppet;
  if (!current?.anchors[index]) return null;
  const puppet = current.anchors.length === 1 ? undefined : { ...current,
    anchors: current.anchors.filter((_, i) => i !== index), offsets: current.offsets.filter((_, i) => i !== index) };
  const next = { ...placement, puppet };
  return validMeshPlane(placementPlane(next, surface)) ? next : null;
}

export function dragLayerTransform(layer: RasterLayer, handle: TransformHandle, mode: TransformMode,
  start: Point, point: Point, shift: boolean): Placement | null {
  const { placement: base, surface } = layer;
  const delta = { x: point.x - start.x, y: point.y - start.y };
  if (!delta.x && !delta.y) return base;
  const plane = { ...base, mesh: undefined, puppet: undefined };
  if (mode === 'puppet' && typeof handle === 'number') {
    const current = base.puppet, anchor = current?.anchors[handle];
    if (!current || !anchor) return null;
    const pin = toWorld({ x: anchor.x * surface.width, y: anchor.y * surface.height }, base, surface);
    const startLocal = toLocal(pin, plane, surface);
    const moved = toLocal({ x: pin.x + delta.x, y: pin.y + delta.y }, plane, surface);
    const offsets = current.offsets.map((value, i) => i === handle ? {
      x: value.x + (moved.x - startLocal.x) / surface.width, y: value.y + (moved.y - startLocal.y) / surface.height,
    } : value);
    const placement = { ...base, puppet: { ...current, offsets } };
    return validMeshPlane(placementPlane(placement, surface)) ? placement : null;
  }
  if (mode === 'mesh' && typeof handle === 'number') {
    const points = base.mesh ?? flatMesh;
    const original = points[handle];
    const pin = toWorld({ x: original.x * surface.width, y: original.y * surface.height }, plane, surface);
    const moved = toLocal({ x: pin.x + delta.x, y: pin.y + delta.y }, plane, surface);
    const mesh = points.map((point, i) => i === handle ? { x: moved.x / surface.width, y: moved.y / surface.height } : point);
    if (mesh.every((point, i) => Math.hypot(point.x - flatMesh[i].x, point.y - flatMesh[i].y) < 1e-9)) return plane;
    const placement = { ...base, mesh };
    return validMeshPlane(placementPlane(placement, surface)) ? placement : null;
  }
  const quad = placementQuad(base, surface);
  if (mode === 'perspective' && typeof handle === 'number') {
    const moved = quad.map((point, i) => i === handle ? { x: point.x + delta.x, y: point.y + delta.y } : point) as Quad;
    return withLayerQuad(base, surface, moved);
  }
  const pin = (place: Placement, anchor: Point) => {
    const after = toWorld(toLocal(anchor, plane, surface), { ...place, mesh: undefined, puppet: undefined }, surface);
    return { ...place, x: place.x + anchor.x - after.x, y: place.y + anchor.y - after.y };
  };
  if (handle === 'rotate') {
    const pivot = toWorld({ x: surface.width / 2, y: surface.height / 2 }, plane, surface);
    const before = Math.atan2(start.y - pivot.y, start.x - pivot.x);
    const after = Math.atan2(point.y - pivot.y, point.x - pivot.x);
    const degrees = placementAngle(base) + (after - before) * 180 / Math.PI;
    return pin(withLayerAngle(base, shift ? Math.round(degrees / 15) * 15 : degrees), pivot);
  }
  const corner = transformHandlePoint(quad, handle);
  const anchor = transformHandlePoint(quad, typeof handle === 'number' ? 3 - handle : opposite[handle]);
  const sx = placementScale(base), sy = placementScaleY(base);
  if (mode === 'scale' || (shift && typeof handle === 'number')) {
    const dx = corner.x - anchor.x, dy = corner.y - anchor.y;
    const ratio = clamp(1 + (dx * delta.x + dy * delta.y) / (dx * dx + dy * dy),
      Math.max(minLayerScale / sx, minLayerScale / sy), Math.min(maxLayerScale / sx, maxLayerScale / sy));
    return pin(withLayerScales(base, sx * ratio, sy * ratio), anchor);
  }
  const affine = { ...plane, perspective: undefined };
  const a = toLocal(anchor, affine, surface), b = toLocal(corner, affine, surface);
  const c = toLocal({ x: corner.x + delta.x, y: corner.y + delta.y }, affine, surface);
  const x = handle === 'top' || handle === 'bottom' || Math.abs(b.x - a.x) < 1e-6 ? sx
    : clamp(sx * (c.x - a.x) / (b.x - a.x), minLayerScale, maxLayerScale);
  const y = handle === 'left' || handle === 'right' || Math.abs(b.y - a.y) < 1e-6 ? sy
    : clamp(sy * (c.y - a.y) / (b.y - a.y), minLayerScale, maxLayerScale);
  return pin(withLayerScales(base, x, y), anchor);
}

export function meshGuides(placement: Placement, surface: Pick<Rect, 'width' | 'height'>, screen: (point: Point) => Point) {
  const { forward } = planeMapping(placementPlane(placement, surface));
  const pins = flatMesh.map(point => screen(forward(point)));
  const path: string[] = [];
  for (const axis of ['x', 'y'] as const) for (let line = 0; line < meshGrid; line++) {
    const value = line / (meshGrid - 1);
    for (let i = 0; i <= meshSteps; i++) {
      const along = i / meshSteps;
      const point = screen(forward(axis === 'x' ? { x: value, y: along } : { x: along, y: value }));
      path.push((i ? 'L' : 'M') + point.x + ',' + point.y);
    }
  }
  return { pins, path: path.join(' ') };
}

export function previewMatrix(width: number, height: number, quad: Quad) {
  const matrix = quadProjection(quad);
  if (!matrix) return '';
  const [a, b, c, d, e, f, g, h, i] = matrix;
  return `matrix3d(${a / width},${d / width},0,${g / width},${b / height},${e / height},0,${h / height},0,0,1,0,${c},${f},0,${i})`;
}

export function drawLayerPreview(layer: RasterLayer, doc: PaintDocument, output: HTMLCanvasElement): Rect | undefined {
  const { surface } = layer;
  if (!surface.hasSource && !surface.edits.size) return;
  const frame = surface.hasSource ? surface.bounds : bounds([...surface.edits.values()].flatMap(tile => corners(tile.rect)));
  const scale = Math.min(1, 720 / Math.max(frame.width, frame.height));
  const width = Math.max(1, Math.round(frame.width * scale)), height = Math.max(1, Math.round(frame.height * scale));
  const local = placeRasterLayer(layer, { x: 0, y: 0, turn: 0, flipX: false, flipY: false });
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    renderer.render({ ...doc, frame: surface.bounds, layers: [{ ...local, blendMode: undefined }] }, frame, width, height, undefined, true);
    output.width = width;
    output.height = height;
    context2D(output).drawImage(renderer.canvas, 0, 0);
    return frame;
  } finally {
    renderer.dispose();
    renderer.canvas.width = 1;
  }
}
