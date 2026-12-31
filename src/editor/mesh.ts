import { type Point, type Rect } from './geometry';
import { dictionary, numberIn } from './validation';

export const meshGrid = 4;
const slices = 10;
export const meshSteps = (meshGrid - 1) * slices;
const stride = meshSteps + 1;
export const unitRect: Rect = { x: 0, y: 0, width: 1, height: 1 };
export type Mesh = readonly Point[];
export const flatMesh: Mesh = Array.from({ length: meshGrid ** 2 }, (_, i) => ({
  x: i % meshGrid / (meshGrid - 1), y: Math.floor(i / meshGrid) / (meshGrid - 1),
}));

export function parseMesh(value: unknown): Mesh {
  if (!Array.isArray(value) || value.length !== flatMesh.length) throw new Error('网格控制点无效。');
  const points = value.map(value => {
    const point = dictionary(value);
    return { x: numberIn(point.x, -2, 3), y: numberIn(point.y, -2, 3) };
  });
  if (!compileMesh(points)) throw new Error('网格变形存在折叠。');
  return points;
}

export type Triangle = readonly [number, number, number];
const grid = Array.from({ length: stride ** 2 }, (_, i) => ({ x: i % stride / meshSteps, y: Math.floor(i / stride) / meshSteps }));
export const meshGridPoint = (index: number) => grid[index];
export const flatGeometry: MeshGeometry = { vertices: grid };

function regularTriangles(x: number, y: number): readonly [Triangle, Triangle] {
  const top = y * stride + x;
  return [[top, top + 1, top + stride], [top + stride + 1, top + stride, top + 1]];
}

const triangles = Array.from({ length: meshSteps ** 2 }, (_, i) => regularTriangles(i % meshSteps, Math.floor(i / meshSteps)));

export function* meshTriangles(area: Rect = unitRect) {
  const left = Math.max(0, Math.floor(area.x * meshSteps));
  const top = Math.max(0, Math.floor(area.y * meshSteps));
  const right = Math.min(meshSteps, Math.ceil((area.x + area.width) * meshSteps));
  const bottom = Math.min(meshSteps, Math.ceil((area.y + area.height) * meshSteps));
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) yield* triangles[y * meshSteps + x];
}

const cross = (a: Point, b: Point, c: Point) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

function interpolate(a: Point | undefined, b: Point, c: Point, d: Point | undefined, t: number): Point {
  const axis = (key: keyof Point) => {
    const v = b[key], w = c[key];
    const left = (w - (a?.[key] ?? (2 * v - w))) / 2;
    const right = ((d?.[key] ?? (2 * w - v)) - v) / 2;
    return v + t * (left + t * (3 * (w - v) - 2 * left - right + t * (2 * (v - w) + left + right)));
  };
  return { x: axis('x'), y: axis('y') };
}

function sampleLine(points: readonly Point[], index: number) {
  const i = Math.min(meshGrid - 2, Math.floor(index / slices));
  return interpolate(points[i - 1], points[i], points[i + 1], points[i + 2], (index - i * slices) / slices);
}

function crosses(a: Point, b: Point, c: Point, d: Point) {
  if (Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.min(a.x, b.x) > Math.max(c.x, d.x)
    || Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.min(a.y, b.y) > Math.max(c.y, d.y)) return false;
  return cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0;
}

export interface MeshGeometry { vertices: readonly Point[] }
const geometry = new WeakMap<Mesh, MeshGeometry | null>();

export function compileMesh(mesh: Mesh): MeshGeometry | null {
  const cached = geometry.get(mesh);
  if (cached !== undefined) return cached;
  if (mesh.length !== flatMesh.length || !mesh.every(({ x, y }) => x >= -2 && x <= 3 && y >= -2 && y <= 3)) return null;
  const columns = Array.from({ length: stride }, (_, x) => Array.from({ length: meshGrid }, (_, row) =>
    sampleLine(mesh.slice(row * meshGrid, (row + 1) * meshGrid), x)));
  const vertices = grid.map((_, i) => sampleLine(columns[i % stride], Math.floor(i / stride)));
  const result = meshGeometry(vertices);
  geometry.set(mesh, result);
  return result;
}

export function meshGeometry(vertices: readonly Point[]): MeshGeometry | null {
  // Positive triangles and a simple boundary keep the sampled warp invertible.
  const edge: Point[] = [];
  for (let i = 0; i < meshSteps; i++) edge.push(vertices[i]);
  for (let i = 0; i < meshSteps; i++) edge.push(vertices[i * stride + meshSteps]);
  for (let i = meshSteps; i > 0; i--) edge.push(vertices[meshSteps * stride + i]);
  for (let i = meshSteps; i > 0; i--) edge.push(vertices[i * stride]);
  let valid = triangles.every(pair => pair.every(([a, b, c]) => cross(vertices[a], vertices[b], vertices[c]) > .025 / meshSteps ** 2));
  for (let a = 0; valid && a < edge.length; a++) for (let b = a + 2; b < edge.length; b++) {
    if (a === 0 && b === edge.length - 1) continue;
    if (crosses(edge[a], edge[a + 1], edge[b], edge[(b + 1) % edge.length])) { valid = false; break; }
  }
  return valid ? { vertices } : null;
}

export function meshStencil(x: number, y: number) {
  const u = x * meshSteps, v = y * meshSteps;
  const column = Math.min(meshSteps - 1, Math.max(0, Math.floor(u)));
  const row = Math.min(meshSteps - 1, Math.max(0, Math.floor(v)));
  const s = u - column, t = v - row;
  const pair = triangles[row * meshSteps + column];
  const first = s + t <= 1;
  return { triangle: pair[first ? 0 : 1], fx: first ? s : 1 - s, fy: first ? t : 1 - t };
}

export function meshPoint(compiled: MeshGeometry, x: number, y: number): Point {
  const { triangle: [i, j, k], fx, fy } = meshStencil(x, y);
  const { vertices } = compiled;
  const a = vertices[i], b = vertices[j], c = vertices[k];
  return { x: a.x + fx * (b.x - a.x) + fy * (c.x - a.x), y: a.y + fx * (b.y - a.y) + fy * (c.y - a.y) };
}

interface InverseTriangle { a: Point; sx: number; sy: number; tx: number; ty: number; index: number; first: boolean }
interface MeshIndex { left: number; top: number; sx: number; sy: number; cells: InverseTriangle[][] }
const indices = new WeakMap<MeshGeometry, MeshIndex>();

function meshIndex(compiled: MeshGeometry): MeshIndex {
  const cached = indices.get(compiled);
  if (cached) return cached;
  const { vertices } = compiled;
  const xs = vertices.map(point => point.x), ys = vertices.map(point => point.y);
  const left = Math.min(...xs), top = Math.min(...ys);
  const sx = meshSteps / (Math.max(...xs) - left), sy = meshSteps / (Math.max(...ys) - top);
  const cells: InverseTriangle[][] = Array.from({ length: meshSteps ** 2 }, () => []);
  triangles.forEach((pair, index) => pair.forEach(([i, j, k], side) => {
    const a = vertices[i], b = vertices[j], c = vertices[k];
    const det = cross(a, b, c);
    const item = { a, sx: (c.y - a.y) / det, sy: (a.x - c.x) / det,
      tx: (a.y - b.y) / det, ty: (b.x - a.x) / det, index, first: side === 0 };
    const x0 = Math.floor((Math.min(a.x, b.x, c.x) - left) * sx);
    const y0 = Math.floor((Math.min(a.y, b.y, c.y) - top) * sy);
    const x1 = Math.min(meshSteps - 1, Math.floor((Math.max(a.x, b.x, c.x) - left) * sx));
    const y1 = Math.min(meshSteps - 1, Math.floor((Math.max(a.y, b.y, c.y) - top) * sy));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) cells[y * meshSteps + x].push(item);
  }));
  const index = { left, top, sx, sy, cells };
  indices.set(compiled, index);
  return index;
}

export function inverseMesh(compiled: MeshGeometry) {
  const { left, top, sx, sy, cells } = meshIndex(compiled);
  return (x: number, y: number): Point | null => {
    const u = (x - left) * sx, v = (y - top) * sy;
    const epsilon = 1e-8;
    if (!(u >= -epsilon && u <= meshSteps + epsilon && v >= -epsilon && v <= meshSteps + epsilon)) return null;
    const column = Math.min(meshSteps - 1, Math.max(0, Math.floor(u)));
    const row = Math.min(meshSteps - 1, Math.max(0, Math.floor(v)));
    for (const item of cells[row * meshSteps + column]) {
      const dx = x - item.a.x, dy = y - item.a.y;
      const s = item.sx * dx + item.sy * dy, t = item.tx * dx + item.ty * dy;
      if (s < -epsilon || t < -epsilon || s + t > 1 + epsilon) continue;
      return { x: (item.index % meshSteps + (item.first ? s : 1 - s)) / meshSteps,
        y: (Math.floor(item.index / meshSteps) + (item.first ? t : 1 - t)) / meshSteps };
    }
    return null;
  };
}
