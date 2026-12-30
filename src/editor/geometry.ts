export interface Point { x: number; y: number }
export interface Rect extends Point { width: number; height: number }
export interface Placement extends Point {
  turn: number;
  flipX: boolean;
  flipY: boolean;
  angle?: number;
  scale?: number;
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

export function bounds(points: Point[]): Rect {
  const x = Math.min(...points.map(point => point.x));
  const y = Math.min(...points.map(point => point.y));
  return { x, y, width: Math.max(...points.map(point => point.x)) - x, height: Math.max(...points.map(point => point.y)) - y };
}

export function corners(rect: Rect): Point[] {
  const { x, y, width, height } = rect;
  return [{ x, y }, { x: x + width, y }, { x, y: y + height }, { x: x + width, y: y + height }];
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

export function toWorld(point: Point, place: Placement, size: { width: number; height: number }): Point {
  const halfW = size.width / 2;
  const halfH = size.height / 2;
  const scale = placementScale(place);
  const rotated = rotatePoint({ x: (point.x - halfW) * scale * (place.flipX ? -1 : 1),
    y: (point.y - halfH) * scale * (place.flipY ? -1 : 1) }, placementAngle(place));
  return { x: place.x + halfW + rotated.x, y: place.y + halfH + rotated.y };
}

export function toLocal(point: Point, place: Placement, size: { width: number; height: number }): Point {
  const halfW = size.width / 2;
  const halfH = size.height / 2;
  const scale = placementScale(place);
  const rotated = rotatePoint({ x: point.x - place.x - halfW, y: point.y - place.y - halfH }, -placementAngle(place));
  return { x: halfW + rotated.x / scale * (place.flipX ? -1 : 1), y: halfH + rotated.y / scale * (place.flipY ? -1 : 1) };
}

export function pixelRect(a: Point, b: Point): Rect {
  const x = Math.floor(Math.min(a.x, b.x));
  const y = Math.floor(Math.min(a.y, b.y));
  return { x, y, width: Math.ceil(Math.max(a.x, b.x)) - x, height: Math.ceil(Math.max(a.y, b.y)) - y };
}
