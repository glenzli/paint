import { compileMesh, flatGeometry, inverseMesh, meshGridPoint, meshPoint, meshSteps, meshTriangles, unitRect, type Mesh } from './mesh';
import { compilePuppet, movesPuppet, type PuppetWarp } from './puppet';

export interface Point { x: number; y: number }
export interface Rect extends Point { width: number; height: number }
export type Quad = [Point, Point, Point, Point];
export type Projection = readonly [number, number, number, number, number, number, number, number, number];
export interface WarpPlane { quad: Quad; mesh?: Mesh; puppet?: PuppetWarp }
export interface Placement extends Point {
  turn: number;
  flipX: boolean;
  flipY: boolean;
  angle?: number;
  scale?: number;
  scaleY?: number;
  perspective?: Quad;
  mesh?: Mesh;
  puppet?: PuppetWarp;
}

export const minLayerScale = 0.05;
export const maxLayerScale = 16;

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function intersection(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

export function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

export function bounds(points: readonly Point[]): Rect {
  const x = Math.min(...points.map(point => point.x));
  const y = Math.min(...points.map(point => point.y));
  return { x, y, width: Math.max(...points.map(point => point.x)) - x, height: Math.max(...points.map(point => point.y)) - y };
}

export function corners(rect: Rect): Quad {
  const { x, y, width, height } = rect;
  return [{ x, y }, { x: x + width, y }, { x, y: y + height }, { x: x + width, y: y + height }];
}

export function outline(quad: Quad): Point[] {
  return [quad[0], quad[1], quad[3], quad[2]];
}

export function clipPolygon(points: Point[], rect: Rect): Point[] {
  for (const [axis, edge, direction] of [
    ['x', rect.x, 1], ['x', rect.x + rect.width, -1], ['y', rect.y, 1], ['y', rect.y + rect.height, -1],
  ] as const) {
    if (!points.length) break;
    const input = points;
    points = [];
    let before = input.at(-1)!;
    let inside = (before[axis] - edge) * direction >= 0;
    for (const after of input) {
      const next = (after[axis] - edge) * direction >= 0;
      if (next !== inside) {
        const t = (edge - before[axis]) / (after[axis] - before[axis]);
        points.push({ x: before.x + (after.x - before.x) * t, y: before.y + (after.y - before.y) * t });
      }
      if (next) points.push(after);
      before = after;
      inside = next;
    }
  }
  return points;
}

export function quadProjection(quad: Quad): Projection | null {
  const edge = outline(quad);
  const [a, b, c, d] = quad;
  const signs = edge.map((p, i) => {
    const q = edge[(i + 1) % 4], r = edge[(i + 2) % 4];
    return (q.x - p.x) * (r.y - q.y) - (q.y - p.y) * (r.x - q.x);
  });
  if (!signs.every(value => value > 1e-12) && !signs.every(value => value < -1e-12)) return null;
  const ax = b.x - d.x, ay = b.y - d.y;
  const bx = c.x - d.x, by = c.y - d.y;
  const dx = a.x - b.x - c.x + d.x, dy = a.y - b.y - c.y + d.y;
  const det = ax * by - bx * ay;
  const g = (dx * by - bx * dy) / det;
  const h = (ax * dy - dx * ay) / det;
  const w = [1, 1 + g, 1 + h, 1 + g + h];
  if (!w.every(Number.isFinite) || Math.min(...w) <= Math.max(...w) * .015) return null;
  return [b.x * (1 + g) - a.x, c.x * (1 + h) - a.x, a.x,
    b.y * (1 + g) - a.y, c.y * (1 + h) - a.y, a.y, g, h, 1];
}

export function inverseProjection([a, b, c, d, e, f, g, h, i]: Projection): Projection {
  // A common scale cancels in homogeneous coordinates.
  return [e * i - f * h, c * h - b * i, b * f - c * e,
    f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d];
}

export function projectPoint(point: Point, matrix: Projection): Point {
  const { x, y } = point;
  const w = matrix[6] * x + matrix[7] * y + matrix[8];
  return { x: (matrix[0] * x + matrix[1] * y + matrix[2]) / w, y: (matrix[3] * x + matrix[4] * y + matrix[5]) / w };
}

const placements = new WeakMap<Quad, { forward: Projection; inverse: Projection }>();
function placementProjection(quad: Quad) {
  let pair = placements.get(quad);
  if (!pair) {
    const forward = quadProjection(quad);
    if (!forward) return;
    pair = { forward, inverse: inverseProjection(forward) };
    placements.set(quad, pair);
  }
  return pair;
}

export function turnPoint(point: Point, turn: number): Point {
  switch ((turn % 4 + 4) % 4) {
    case 1: return { x: -point.y, y: point.x };
    case 2: return { x: -point.x, y: -point.y };
    case 3: return { x: point.y, y: -point.x };
    default: return point;
  }
}

export function normalizeAngle(angle: number) {
  return ((angle % 360 + 540) % 360) - 180;
}

export function placementAngle(place: Placement) {
  return place.angle ?? normalizeAngle(place.turn * 90);
}

export function placementScale(place: Placement) {
  return place.scale ?? 1;
}

export function placementScaleY(place: Placement) {
  return place.scaleY ?? placementScale(place);
}

export function withLayerScales(place: Placement, x: number, y: number): Placement {
  return { ...place, scale: x === 1 ? undefined : x, scaleY: x === y ? undefined : y };
}

export function advancedPlacement(place: Placement) {
  return Boolean(place.perspective || hasWarp(place)) || placementScale(place) !== placementScaleY(place);
}

export function hasWarp({ mesh, puppet }: Pick<WarpPlane, 'mesh' | 'puppet'>) {
  return Boolean(mesh) || movesPuppet(puppet);
}

function warpGeometry({ mesh, puppet }: Pick<WarpPlane, 'mesh' | 'puppet'>) {
  return puppet && movesPuppet(puppet) ? compilePuppet(puppet, mesh) : mesh ? compileMesh(mesh) : null;
}

export function withLayerAngle(place: Placement, degrees: number): Placement {
  const angle = normalizeAngle(degrees);
  return angle % 90 === 0
    ? { ...place, turn: (angle / 90 + 4) % 4, angle: undefined }
    : { ...place, turn: 0, angle };
}

function rotatePoint(point: Point, angle: number): Point {
  if (angle % 90 === 0) return turnPoint(point, angle / 90);
  const radians = angle * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: cos * point.x - sin * point.y, y: sin * point.x + cos * point.y };
}

type PlaneSize = Pick<Rect, 'width' | 'height'>;

function baseToWorld(point: Point, place: Placement, size: PlaneSize): Point {
  const halfW = size.width / 2;
  const halfH = size.height / 2;
  const warp = place.perspective && placementProjection(place.perspective);
  if (warp) {
    const projected = projectPoint({ x: point.x / size.width, y: point.y / size.height }, warp.forward);
    point = { x: projected.x * size.width, y: projected.y * size.height };
  }
  const rotated = rotatePoint({ x: (point.x - halfW) * placementScale(place) * (place.flipX ? -1 : 1),
    y: (point.y - halfH) * placementScaleY(place) * (place.flipY ? -1 : 1) }, placementAngle(place));
  return { x: place.x + halfW + rotated.x, y: place.y + halfH + rotated.y };
}

export function toWorld(point: Point, place: Placement, size: PlaneSize): Point {
  const mesh = warpGeometry(place);
  if (!mesh) return baseToWorld(point, place, size);
  const mapped = meshPoint(mesh, point.x / size.width, point.y / size.height);
  return baseToWorld({ x: mapped.x * size.width, y: mapped.y * size.height }, place, size);
}

export function toLocal(point: Point, place: Placement, size: PlaneSize): Point {
  if (hasWarp(place)) {
    const unit = planeMapping(placementPlane(place, size)).inverse(point.x, point.y);
    return unit ? { x: unit.x * size.width, y: unit.y * size.height } : { x: NaN, y: NaN };
  }
  const halfW = size.width / 2;
  const halfH = size.height / 2;
  const rotated = rotatePoint({ x: point.x - place.x - halfW, y: point.y - place.y - halfH }, -placementAngle(place));
  const x = halfW + rotated.x / placementScale(place) * (place.flipX ? -1 : 1);
  const y = halfH + rotated.y / placementScaleY(place) * (place.flipY ? -1 : 1);
  const warp = place.perspective && placementProjection(place.perspective);
  if (!warp) return { x, y };
  const local = projectPoint({ x: x / size.width, y: y / size.height }, warp.inverse);
  return { x: local.x * size.width, y: local.y * size.height };
}

export function placementQuad(place: Placement, size: PlaneSize): Quad {
  return corners({ ...size, x: 0, y: 0 }).map(point => baseToWorld(point, place, size)) as Quad;
}

export function projectionWeight(point: Point, place: Placement, size: { width: number; height: number }) {
  const warp = place.perspective && placementProjection(place.perspective);
  return warp ? 1 + warp.forward[6] * point.x / size.width + warp.forward[7] * point.y / size.height : 1;
}

export function withLayerQuad(place: Placement, size: { width: number; height: number }, quad: Quad): Placement | null {
  const affine = { ...place, perspective: undefined };
  const straight = { ...affine, mesh: undefined, puppet: undefined };
  const points = quad.map(point => {
    const local = toLocal(point, straight, size);
    return { x: local.x / size.width, y: local.y / size.height };
  }) as Quad;
  const ideal = corners({ x: 0, y: 0, width: 1, height: 1 });
  if (points.every((point, index) => Math.hypot(point.x - ideal[index].x, point.y - ideal[index].y) < 1e-9)) return affine;
  if (points.some(point => Math.abs(point.x) > 8 || Math.abs(point.y) > 8) || !placementProjection(points)) return null;
  // Preserve the original corner order so a corner cannot cross an adjacent edge.
  const [a, b, c] = points;
  if ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) <= 0) return null;
  const result = { ...affine, perspective: points };
  return validMeshPlane(placementPlane(result, size)) ? result : null;
}

const rasterPlanes = new WeakMap<Placement, { size: PlaneSize; plane: WarpPlane }>();
export function placementPlane(place: Placement, size: PlaneSize): WarpPlane {
  const cached = rasterPlanes.get(place);
  if (cached?.size.width === size.width && cached.size.height === size.height) return cached.plane;
  const plane = { quad: placementQuad(place, size), mesh: place.mesh, puppet: place.puppet };
  rasterPlanes.set(place, { size, plane });
  return plane;
}

export function validMeshPlane(plane: WarpPlane) {
  if (!hasWarp(plane)) return true;
  const mesh = warpGeometry(plane), projection = placementProjection(plane.quad);
  if (!mesh || !projection) return false;
  const weights = mesh.vertices.map(({ x, y }) => 1 + projection.forward[6] * x + projection.forward[7] * y);
  return Math.min(...weights) > Math.max(...weights) * .015;
}

function compilePlane(plane: WarpPlane) {
  const projection = placementProjection(plane.quad)!;
  const mesh = warpGeometry(plane);
  const forward = (point: Point) => projectPoint(mesh ? meshPoint(mesh, point.x, point.y) : point, projection.forward);
  let localMesh: ReturnType<typeof inverseMesh> | undefined;
  const inverse = (x: number, y: number) => {
    const unit = projectPoint({ x, y }, projection.inverse);
    if (!mesh) return unit;
    localMesh ??= inverseMesh(mesh);
    return localMesh(unit.x, unit.y);
  };
  return { forward, inverse, mesh, projection: projection.forward,
    vertices: mesh?.vertices.map(point => projectPoint(point, projection.forward)) };
}

const planeMappings = new WeakMap<WarpPlane, ReturnType<typeof compilePlane>>();
export function planeMapping(plane: WarpPlane) {
  let mapping = planeMappings.get(plane);
  if (!mapping) { mapping = compilePlane(plane); planeMappings.set(plane, mapping); }
  return mapping;
}

export function planeBounds(plane: WarpPlane, area = unitRect): Rect | null {
  const mapping = planeMapping(plane);
  if (!mapping.vertices) return bounds(corners(area).map(mapping.forward));
  if (area.x === 0 && area.y === 0 && area.width === 1 && area.height === 1) return bounds(mapping.vertices);
  const points: Point[] = [];
  for (const triangle of meshTriangles(area)) points.push(...clipPolygon(triangle.map(meshGridPoint), area).map(mapping.forward));
  return points.length ? bounds(points) : null;
}

export function planeLocalBounds(plane: WarpPlane, visible: Rect): Rect | null {
  const { vertices, inverse } = planeMapping(plane);
  if (!vertices) {
    const polygon = clipPolygon(outline(plane.quad), visible);
    return polygon.length >= 3 ? bounds(polygon.map(point => inverse(point.x, point.y)!)) : null;
  }
  const maxX = visible.x + visible.width, maxY = visible.y + visible.height;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const [i, j, k] of meshTriangles()) {
    const a = vertices[i], b = vertices[j], c = vertices[k];
    if (Math.max(a.x, b.x, c.x) < visible.x || Math.min(a.x, b.x, c.x) > maxX
      || Math.max(a.y, b.y, c.y) < visible.y || Math.min(a.y, b.y, c.y) > maxY) continue;
    for (const index of [i, j, k]) {
      const point = meshGridPoint(index);
      x0 = Math.min(x0, point.x); y0 = Math.min(y0, point.y);
      x1 = Math.max(x1, point.x); y1 = Math.max(y1, point.y);
    }
  }
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

export function rectInUnits(rect: Rect, size: PlaneSize): Rect {
  return { x: rect.x / size.width, y: rect.y / size.height, width: rect.width / size.width, height: rect.height / size.height };
}

export function placedBounds(rect: Rect, place: Placement, size: PlaneSize): Rect {
  return hasWarp(place) ? planeBounds(placementPlane(place, size), rectInUnits(rect, size)) ?? { x: place.x, y: place.y, width: 0, height: 0 }
    : bounds(corners(rect).map(point => toWorld(point, place, size)));
}

// Pin motion usually affects a fraction of a layer. Compare the same triangles
// used for drawing so the cached compositor can keep the rest of the viewport.
export function puppetDamage(before: Placement, after: Placement, size: PlaneSize, material: Rect): Rect | null | undefined {
  if ((!before.puppet && !after.puppet) || before.mesh !== after.mesh) return undefined;
  const a = placementPlane(before, size), b = placementPlane(after, size);
  if (a.quad.some((point, i) => point.x !== b.quad[i].x || point.y !== b.quad[i].y)) return undefined;
  const old = (warpGeometry(a) ?? flatGeometry).vertices, current = (warpGeometry(b) ?? flatGeometry).vertices;
  if (old === current) return null;
  const projection = placementProjection(b.quad)!.forward;
  const points: Point[] = [];
  for (const triangle of meshTriangles(rectInUnits(material, size))) {
    if (!triangle.some(i => Math.abs(old[i].x - current[i].x) > 1e-12 || Math.abs(old[i].y - current[i].y) > 1e-12)) continue;
    for (const i of triangle) points.push(projectPoint(old[i], projection), projectPoint(current[i], projection));
  }
  return points.length ? bounds(points) : null;
}

export function meshVertices(plane: WarpPlane, area: Rect, uv: Rect): Float32Array<ArrayBuffer> {
  const { mesh, projection, vertices: mapped } = planeMapping(plane);
  if (mesh && mapped && area.x === 0 && area.y === 0 && area.width === 1 && area.height === 1) {
    const data = new Float32Array(meshSteps ** 2 * 6 * 5);
    let offset = 0;
    for (const triangle of meshTriangles()) for (const index of triangle) {
      const point = meshGridPoint(index), world = mapped[index], p = mesh.vertices[index];
      data[offset++] = world.x;
      data[offset++] = world.y;
      data[offset++] = uv.x + point.x * uv.width;
      data[offset++] = uv.y + point.y * uv.height;
      data[offset++] = 1 + projection[6] * p.x + projection[7] * p.y;
    }
    return data;
  }
  const values: number[] = [];
  for (const triangle of meshTriangles(area)) {
    const polygon = clipPolygon(triangle.map(meshGridPoint), area);
    const vertices = polygon.map(point => {
      const p = mesh ? meshPoint(mesh, point.x, point.y) : point;
      const world = projectPoint(p, projection);
      return [world.x, world.y, uv.x + (point.x - area.x) * uv.width / area.width,
        uv.y + (point.y - area.y) * uv.height / area.height, 1 + projection[6] * p.x + projection[7] * p.y];
    });
    for (let i = 1; i + 1 < vertices.length; i++) values.push(...vertices[0], ...vertices[i], ...vertices[i + 1]);
  }
  return new Float32Array(values);
}

export function pixelRect(a: Point, b: Point): Rect {
  const x = Math.floor(Math.min(a.x, b.x));
  const y = Math.floor(Math.min(a.y, b.y));
  return { x, y, width: Math.ceil(Math.max(a.x, b.x)) - x, height: Math.ceil(Math.max(a.y, b.y)) - y };
}
