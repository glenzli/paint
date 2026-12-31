import { type Point } from './geometry';
import { compileMesh, flatGeometry, meshGeometry, meshPoint, meshStencil, meshSteps, type Mesh, type MeshGeometry } from './mesh';
import { dictionary, numberIn } from './validation';

export const maxPuppetPins = 24;
const minPinGap = 1.2 / meshSteps;
const support = .38;

export interface PuppetWarp {
  readonly aspect: number;
  readonly anchors: readonly Point[];
  readonly offsets: readonly Point[];
}

export function movesPuppet(puppet?: PuppetWarp) {
  return puppet?.offsets.some(point => point.x !== 0 || point.y !== 0) ?? false;
}

export function samePuppet(a?: PuppetWarp, b?: PuppetWarp) {
  if (a === b || (!movesPuppet(a) && !movesPuppet(b))) return true;
  if (!a || !b || a.aspect !== b.aspect || a.anchors.length !== b.anchors.length) return false;
  const close = (point: Point, other: Point) => Math.abs(point.x - other.x) < 1e-9 && Math.abs(point.y - other.y) < 1e-9;
  return a.anchors.every((point, i) => close(point, b.anchors[i]) && close(a.offsets[i], b.offsets[i]));
}

export function parsePuppet(value: unknown): PuppetWarp {
  const data = dictionary(value);
  if (!Array.isArray(data.anchors) || !data.anchors.length || data.anchors.length > maxPuppetPins
    || !Array.isArray(data.offsets) || data.offsets.length !== data.anchors.length) throw new Error('操控变形钉点无效。');
  const points = (values: unknown[], min: number, max: number) => values.map(value => {
    const point = dictionary(value);
    return { x: numberIn(point.x, min, max), y: numberIn(point.y, min, max) };
  });
  const puppet = { aspect: numberIn(data.aspect, 1 / 8192, 8192), anchors: points(data.anchors, 0, 1), offsets: points(data.offsets, -2, 2) };
  if (!pinBasis(puppet)) throw new Error('操控变形钉点重叠。');
  return puppet;
}

interface PinBasis { fields: Float64Array[]; inverse: Float64Array[] }
const bases = new WeakMap<readonly Point[], { aspect: number; basis: PinBasis | null }>();

function invert(matrix: Float64Array[]) {
  const n = matrix.length;
  const rows = matrix.map((values, i) => {
    const row = new Float64Array(2 * n);
    row.set(values);
    row[n + i] = 1;
    return row;
  });
  for (let column = 0; column < n; column++) {
    let pivot = column;
    for (let i = column + 1; i < n; i++) if (Math.abs(rows[i][column]) > Math.abs(rows[pivot][column])) pivot = i;
    if (Math.abs(rows[pivot][column]) < 1e-7) return null;
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    const lead = rows[column];
    const divisor = lead[column];
    for (let j = column; j < 2 * n; j++) lead[j] /= divisor;
    for (let i = 0; i < n; i++) {
      if (i === column) continue;
      const factor = rows[i][column];
      for (let j = column; j < 2 * n; j++) rows[i][j] -= factor * lead[j];
    }
  }
  return rows.map(row => row.slice(n));
}

function pinBasis({ anchors, aspect }: PuppetWarp): PinBasis | null {
  const cached = bases.get(anchors);
  if (cached?.aspect === aspect) return cached.basis;
  for (let i = 0; i < anchors.length; i++) for (let j = i + 1; j < anchors.length; j++) {
    if (Math.hypot(anchors[i].x - anchors[j].x, anchors[i].y - anchors[j].y) < minPinGap) return null;
  }
  const sx = Math.min(3, Math.max(1, aspect)) / support;
  const sy = Math.min(3, Math.max(1, 1 / aspect)) / support;
  // The compact kernel leaves vertices outside the pin's neighborhood unchanged.
  const fields = anchors.map(anchor => Float64Array.from(flatGeometry.vertices, point => {
    const r = Math.hypot((point.x - anchor.x) * sx, (point.y - anchor.y) * sy);
    return r >= 1 ? 0 : (1 - r) ** 4 * (1 + 4 * r);
  }));
  // Evaluate at the same triangle samples used by the renderer, including off-grid pins.
  const matrix = anchors.map(anchor => {
    const { triangle: [a, b, c], fx, fy } = meshStencil(anchor.x, anchor.y);
    return Float64Array.from(fields, field => field[a] + fx * (field[b] - field[a]) + fy * (field[c] - field[a]));
  });
  const inverse = invert(matrix);
  const basis = inverse && { fields, inverse };
  bases.set(anchors, { aspect, basis });
  return basis;
}

const compiled = new WeakMap<PuppetWarp, { mesh?: Mesh; geometry: MeshGeometry | null }>();

export function compilePuppet(puppet: PuppetWarp, mesh?: Mesh): MeshGeometry | null {
  const cached = compiled.get(puppet);
  if (cached && cached.mesh === mesh) return cached.geometry;
  const base = mesh ? compileMesh(mesh) : flatGeometry;
  const basis = pinBasis(puppet);
  if (!base || !basis) return null;
  if (!movesPuppet(puppet)) return base;
  const coefficients = basis.inverse.map(row => {
    let x = 0, y = 0;
    for (let i = 0; i < row.length; i++) { x += row[i] * puppet.offsets[i].x; y += row[i] * puppet.offsets[i].y; }
    return { x, y };
  });
  const vertices = base.vertices.map((point, i) => {
    let x = point.x, y = point.y;
    coefficients.forEach((coefficient, j) => {
      const weight = basis.fields[j][i];
      x += coefficient.x * weight;
      y += coefficient.y * weight;
    });
    return { x, y };
  });
  const geometry = meshGeometry(vertices);
  compiled.set(puppet, { mesh, geometry });
  return geometry;
}

export function addPuppetPin(puppet: PuppetWarp | undefined, mesh: Mesh | undefined, aspect: number, anchor: Point): PuppetWarp | null {
  if ((puppet?.anchors.length ?? 0) >= maxPuppetPins) return null;
  const base = mesh && compileMesh(mesh);
  const rest = base ? meshPoint(base, anchor.x, anchor.y) : anchor;
  const current = puppet && movesPuppet(puppet) && compilePuppet(puppet, mesh);
  const here = current ? meshPoint(current, anchor.x, anchor.y) : rest;
  const dx = here.x - rest.x, dy = here.y - rest.y;
  const result = { aspect: puppet?.aspect ?? aspect, anchors: [...(puppet?.anchors ?? []), anchor],
    offsets: [...(puppet?.offsets ?? []), { x: Math.abs(dx) < 1e-12 ? 0 : dx, y: Math.abs(dy) < 1e-12 ? 0 : dy }] };
  return compilePuppet(result, mesh) ? result : null;
}
