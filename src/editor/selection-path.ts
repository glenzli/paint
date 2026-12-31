import { intersection, pixelRect, type Point, type Rect } from './geometry';
import { rasterMask, type Mask } from './mask';
import { maxPathContours, maxPathNodes, pathBounds, shapeContours, type PathContours } from './path';
import { context2D } from './raster';

const traceSampleLimit = 1_400_000;

function distanceSquared(point: Point, a: Point, b: Point) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const u = length ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length)) : 0;
  return (point.x - a.x - dx * u) ** 2 + (point.y - a.y - dy * u) ** 2;
}

function simplifyLine(points: Point[], threshold: number) {
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const ranges = [[0, points.length - 1]];
  while (ranges.length) {
    const [start, end] = ranges.pop()!;
    let furthest = threshold, index = -1;
    for (let i = start + 1; i < end; i++) {
      const distance = distanceSquared(points[i], points[start], points[end]);
      if (distance > furthest) { furthest = distance; index = i; }
    }
    if (index < 0) continue;
    keep[index] = 1;
    ranges.push([start, index], [index, end]);
  }
  return points.filter((_, i) => keep[i]);
}

function simplifyRing(points: Point[], threshold: number) {
  let across = 1, furthest = 0;
  for (let i = 1; i < points.length; i++) {
    const distance = distanceSquared(points[i], points[0], points[0]);
    if (distance > furthest) { furthest = distance; across = i; }
  }
  const a = simplifyLine(points.slice(0, across + 1), threshold);
  const b = simplifyLine([...points.slice(across), points[0]], threshold);
  const contour = [...a.slice(0, -1), ...b.slice(0, -1)];
  return contour.length >= 3 ? contour : points;
}

function contoursOf(data: Uint8ClampedArray, area: Rect, width: number, height: number): PathContours {
  const stride = width + 1;
  const edges = new Uint8Array(stride * (height + 1));
  const dx = area.width / width, dy = area.height / height;
  const limit = Math.max(1.1, .9 * Math.max(dx, dy)) ** 2;
  const filled = (i: number) => data[i * 4 + 3] >= 128;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      if (!filled(pixel)) continue;
      const vertex = y * stride + x;
      if (!y || !filled(pixel - width)) edges[vertex] |= 1;
      if (x === width - 1 || !filled(pixel + 1)) edges[vertex + 1] |= 2;
      if (y === height - 1 || !filled(pixel + width)) edges[vertex + stride + 1] |= 4;
      if (!x || !filled(pixel - 1)) edges[vertex + stride] |= 8;
    }
  }
  const steps = [1, stride, -1, -stride];
  const contours: Point[][] = [];
  let nodes = 0;
  for (let start = 0; start < edges.length; start++) {
    while (edges[start]) {
      const points: Point[] = [];
      let vertex = start, direction = Math.log2(edges[start] & -edges[start]), last = -1;
      do {
        if (direction !== last) {
          points.push({ x: area.x + (vertex % stride) * dx, y: area.y + Math.floor(vertex / stride) * dy });
          if (points.length > maxPathNodes * 16) throw new Error('轮廓转折过多。请缩小范围或先清理散点。');
        }
        edges[vertex] &= ~(1 << direction);
        vertex += steps[direction];
        if (vertex === start) break;
        last = direction;
        // Taking the right turn first keeps diagonally touching islands separate.
        const flags = edges[vertex];
        const right = (last + 1) & 3, left = (last + 3) & 3;
        direction = flags & (1 << right) ? right : flags & (1 << last) ? last : left;
      } while (edges[vertex] & (1 << direction));
      if (vertex !== start || points.length < 3) continue;
      const contour = simplifyRing(points, limit);
      contours.push(contour);
      nodes += contour.length;
      if (contours.length > maxPathContours || nodes > maxPathNodes) {
        throw new Error('选区轮廓过于复杂。请缩小范围或先清理散点，再转为路径。');
      }
    }
  }
  return contours;
}

export function traceSelection(mask: Mask, frame: Rect): PathContours {
  const region = intersection(mask, frame);
  if (!region) throw new Error('选区与画布不相交。');
  if (!mask.edits) return shapeContours('rect', region);
  const only = mask.edits.length === 1 && !mask.boundary ? mask.edits[0] : undefined;
  if (only?.mode === 'add' && only.shape.kind === 'polygon') {
    const points = [...only.shape.points];
    const deduplicated = points.filter(({ x, y }, i) => {
      const before = points[(i + points.length - 1) % points.length];
      return before.x !== x || before.y !== y;
    });
    if (deduplicated.length >= 3 && deduplicated.every(({ x, y }) => x >= region.x && y >= region.y
      && x <= region.x + region.width && y <= region.y + region.height)) {
      const contour = simplifyRing(deduplicated, .75 ** 2);
      if (contour.length <= maxPathNodes) return [contour];
    }
  } else if (only?.mode === 'add' && only.shape.kind === 'path') {
    const hull = pathBounds(only.shape.contours);
    if (hull.x >= region.x && hull.y >= region.y && hull.x + hull.width <= region.x + region.width
      && hull.y + hull.height <= region.y + region.height) return only.shape.contours;
  }
  const area = pixelRect(region, { x: region.x + region.width, y: region.y + region.height });
  const scale = Math.min(1, Math.sqrt(traceSampleLimit / (area.width * area.height)));
  const width = Math.max(1, Math.ceil(area.width * scale)), height = Math.max(1, Math.ceil(area.height * scale));
  const image = rasterMask(mask, area, width, height, 0);
  try {
    const data = context2D(image, true).getImageData(0, 0, width, height).data;
    const contours = contoursOf(data, area, width, height);
    if (!contours.length) throw new Error('选区没有达到一半覆盖的硬边区域。');
    return contours;
  } finally { image.width = 1; }
}
