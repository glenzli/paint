export interface Point { x: number; y: number }
export interface Rect extends Point { width: number; height: number }
export interface Placement extends Point { turn: number; flipX: boolean; flipY: boolean }

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function intersection(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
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

export function toWorld(point: Point, place: Placement, size: { width: number; height: number }): Point {
  const halfW = size.width / 2;
  const halfH = size.height / 2;
  const rotated = turnPoint({ x: (point.x - halfW) * (place.flipX ? -1 : 1), y: (point.y - halfH) * (place.flipY ? -1 : 1) }, place.turn);
  return { x: place.x + halfW + rotated.x, y: place.y + halfH + rotated.y };
}

export function toLocal(point: Point, place: Placement, size: { width: number; height: number }): Point {
  const halfW = size.width / 2;
  const halfH = size.height / 2;
  const rotated = turnPoint({ x: point.x - place.x - halfW, y: point.y - place.y - halfH }, -place.turn);
  return { x: halfW + rotated.x * (place.flipX ? -1 : 1), y: halfH + rotated.y * (place.flipY ? -1 : 1) };
}

export function pixelRect(a: Point, b: Point): Rect {
  const x = Math.floor(Math.min(a.x, b.x));
  const y = Math.floor(Math.min(a.y, b.y));
  return { x, y, width: Math.ceil(Math.max(a.x, b.x)) - x, height: Math.ceil(Math.max(a.y, b.y)) - y };
}
