import { bounds, clamp, type Point, type Rect } from './geometry';
import { dictionary, numberIn } from './validation';

export interface PathNode extends Point { in?: Point; out?: Point }
export type PathContours = readonly (readonly PathNode[])[];
export interface SavedPath { id: string; name: string; contours: PathContours }

export const maxPaths = 32;
export const maxPathContours = 96;
export const maxPathNodes = 2048;
const maxProjectNodes = 8192;
const maxCoordinate = 1e9;

export const shapeModes = [
  { id: 'rect', label: '矩形' }, { id: 'rounded', label: '圆角矩形' }, { id: 'ellipse', label: '椭圆' },
] as const;
export type ShapeMode = typeof shapeModes[number]['id'];
export type PathMode = 'nodes' | ShapeMode;

export function shapeContours(mode: ShapeMode, rect: Rect): PathContours {
  const { x, y, width, height } = rect;
  const right = x + width, bottom = y + height;
  if (mode === 'rect') return [[{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }]];
  const kappa = .552284749831;
  if (mode === 'ellipse') {
    const cx = x + width / 2, cy = y + height / 2;
    const dx = width / 2 * kappa, dy = height / 2 * kappa;
    return [[
      { x: cx, y, in: { x: cx - dx, y }, out: { x: cx + dx, y } },
      { x: right, y: cy, in: { x: right, y: cy - dy }, out: { x: right, y: cy + dy } },
      { x: cx, y: bottom, in: { x: cx + dx, y: bottom }, out: { x: cx - dx, y: bottom } },
      { x, y: cy, in: { x, y: cy + dy }, out: { x, y: cy - dy } },
    ]];
  }
  const r = Math.min(width, height) * .17;
  const d = r * (1 - kappa);
  return [[
    { x: x + r, y, in: { x: x + d, y } }, { x: right - r, y, out: { x: right - d, y } },
    { x: right, y: y + r, in: { x: right, y: y + d } }, { x: right, y: bottom - r, out: { x: right, y: bottom - d } },
    { x: right - r, y: bottom, in: { x: right - d, y: bottom } }, { x: x + r, y: bottom, out: { x: x + d, y: bottom } },
    { x, y: bottom - r, in: { x, y: bottom - d } }, { x, y: y + r, out: { x, y: y + d } },
  ]];
}

export function mapPath(contours: PathContours, point: (value: Point) => Point): PathContours {
  return contours.map(contour => contour.map(node => ({
    ...point(node), in: node.in && point(node.in), out: node.out && point(node.out),
  })));
}

export function pathBounds(contours: PathContours) {
  const points = contours.flatMap(contour => contour.flatMap(node => [node, node.in ?? node, node.out ?? node]));
  return bounds(points);
}

function segmentCommand(a: PathNode, b: PathNode, project: (value: Point) => Point) {
  const end = project(b);
  if (!a.out && !b.in) return `L${end.x} ${end.y}`;
  const p = project(a.out ?? a), q = project(b.in ?? b);
  return `C${p.x} ${p.y} ${q.x} ${q.y} ${end.x} ${end.y}`;
}

const identity = (point: Point) => point;

export function pathData(contours: PathContours, project = identity) {
  return contours.map(contour => {
    const first = project(contour[0]);
    return `M${first.x} ${first.y}` + contour.map((node, i) =>
      segmentCommand(node, contour[(i + 1) % contour.length], project)).join('') + 'Z';
  }).join('');
}

const mix = (a: Point, b: Point, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

function split(a: PathNode, b: PathNode, t: number) {
  const p = mix(a, a.out ?? a, t), q = mix(a.out ?? a, b.in ?? b, t), r = mix(b.in ?? b, b, t);
  const left = mix(p, q, t), right = mix(q, r, t);
  return { p, r, left, right, center: mix(left, right, t) };
}

export function nearestPathSegment(contour: readonly PathNode[], point: Point) {
  let segment = 0, nearest = Infinity;
  for (const [index, a] of contour.entries()) {
    const b = contour[(index + 1) % contour.length];
    const curved = a.out || b.in;
    const samples = curved ? 8 : 1;
    let previous: Point = a;
    for (let i = 1; i <= samples; i++) {
      const next = curved ? split(a, b, i / samples).center : b;
      const dx = next.x - previous.x, dy = next.y - previous.y;
      const length = dx * dx + dy * dy;
      const t = length ? clamp(((point.x - previous.x) * dx + (point.y - previous.y) * dy) / length, 0, 1) : 0;
      const distance = (point.x - previous.x - t * dx) ** 2 + (point.y - previous.y - t * dy) ** 2;
      if (distance < nearest) { nearest = distance; segment = index; }
      previous = next;
    }
  }
  return segment;
}

export function insertPathNode(contour: readonly PathNode[], index: number, point: Point) {
  const next = (index + 1) % contour.length;
  const a = contour[index], b = contour[next];
  const length = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
  let t = length ? clamp(((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / length, 0, 1) : .5;
  const result = [...contour];
  if (!a.out && !b.in) {
    if (t < .01 || t > .99) return contour;
    result.splice(index + 1, 0, mix(a, b, t));
    return result;
  }
  const distance = (t: number) => {
    const { center } = split(a, b, t);
    return (center.x - point.x) ** 2 + (center.y - point.y) ** 2;
  };
  t = 0;
  for (let i = 1; i <= 32; i++) if (distance(i / 32) < distance(t)) t = i / 32;
  for (let step = 1 / 64; step > 1 / 2048; step /= 2) {
    const before = Math.max(0, t - step), after = Math.min(1, t + step);
    t = [before, t, after].reduce((best, value) => distance(value) < distance(best) ? value : best);
  }
  if (t < .01 || t > .99) return contour;
  const { p, r, left, right, center } = split(a, b, t);
  result[index] = { ...a, out: p };
  result[next] = { ...b, in: r };
  result.splice(index + 1, 0, { ...center, in: left, out: right });
  return result;
}

export function togglePathCorner(contour: readonly PathNode[], index: number): PathNode {
  const { x, y, in: incoming, out: outgoing } = contour[index];
  if (incoming || outgoing) return { x, y };
  const a = contour[(index + contour.length - 1) % contour.length], b = contour[(index + 1) % contour.length];
  const step = Math.hypot(b.x - a.x, b.y - a.y);
  if (!step) return { x, y };
  const dx = (b.x - a.x) / step, dy = (b.y - a.y) / step;
  const left = Math.hypot(x - a.x, y - a.y) / 3, right = Math.hypot(b.x - x, b.y - y) / 3;
  return { x, y, in: { x: x - dx * left, y: y - dy * left }, out: { x: x + dx * right, y: y + dy * right } };
}

export function pathNodeCount(contours: PathContours) {
  return contours.reduce((total, contour) => total + contour.length, 0);
}

export function checkPaths(paths: readonly SavedPath[]) {
  if (paths.length > maxPaths || paths.reduce((total, path) => total + pathNodeCount(path.contours), 0) > maxProjectNodes) {
    throw new Error('工程的路径或节点已达上限。请精简轮廓或删除不用的路径。');
  }
  const ids = new Set<string>();
  for (const { id, contours } of paths) {
    if (ids.has(id) || !contours.length || contours.length > maxPathContours || pathNodeCount(contours) > maxPathNodes
      || contours.some(contour => contour.length < 3)) throw new Error('路径清单无效。');
    ids.add(id);
  }
  return ids;
}

export function readPathContours(value: unknown): PathContours {
  if (!Array.isArray(value) || !value.length || value.length > maxPathContours) throw new Error('路径轮廓无效。');
  let count = 0;
  function point(value: unknown) {
    const { x, y } = dictionary(value);
    return { x: numberIn(x, -maxCoordinate, maxCoordinate), y: numberIn(y, -maxCoordinate, maxCoordinate) };
  }
  return value.map(contour => {
    if (!Array.isArray(contour) || contour.length < 3 || (count += contour.length) > maxPathNodes) throw new Error('路径节点数无效。');
    return contour.map(value => {
      const node = dictionary(value);
      return { ...point(node), in: node.in === undefined ? undefined : point(node.in), out: node.out === undefined ? undefined : point(node.out) };
    });
  });
}
