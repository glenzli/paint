import { maskInLayer, type RasterLayer } from './document';
import { clamp, hasWarp, intersection, placementScale, toLocal, union, type Point, type Rect } from './geometry';
import { context2D, makeCanvas, TILE_SIZE, type RasterSnapshot, type RasterSurface } from './raster';
import { rasterMask, rasterMask16, type Mask } from './mask';
import { srgbToP3, U16_MAX } from './wide-color';

export type LiquifyMode = 'push' | 'restore';
export interface LiquifyBrush { mode: LiquifyMode; diameter: number; strength: number }
export interface LiquifyPoint extends Point { pressure: number }

const step = 4;
const nodesPerTile = TILE_SIZE / step;
const historyBudget = 24 * 1024 * 1024;
const maskCacheLimit = 16;
const epsilon = 1 / 128;
type Mesh = Float32Array;
type Coverage = Uint8ClampedArray | Uint16Array;
type Damage = Map<number, Rect>;

interface Stroke {
  brush: LiquifyBrush;
  last: LiquifyPoint;
  before: Map<number, Mesh | undefined>;
  damage: Damage;
}

interface Change {
  pages: { key: number; before?: Mesh; after?: Mesh }[];
  damage: Damage;
  bytes: number;
}

function includeDamage(surface: RasterSurface, damage: Damage, area: Rect) {
  for (const key of surface.keys(area)) {
    const part = intersection(surface.tileRect(key), area)!;
    const previous = damage.get(key);
    damage.set(key, previous ? union(previous, part) : part);
  }
}

function readCanvasPixels(surface: RasterSurface, area: Rect, includeEdits: boolean) {
  const { x, y, width, height } = area;
  const canvas = makeCanvas(width, height);
  const ctx = context2D(canvas, true);
  if (surface.source?.kind === 'srgb') ctx.drawImage(surface.source.image, x, y, width, height, 0, 0, width, height);
  for (const key of includeEdits ? surface.keys(area) : []) {
    const tile = surface.edits.get(key);
    if (tile?.kind !== 'srgb') continue;
    const part = intersection(tile.rect, area)!;
    ctx.clearRect(part.x - x, part.y - y, part.width, part.height);
    ctx.drawImage(tile.canvas, part.x - tile.rect.x, part.y - tile.rect.y, part.width, part.height,
      part.x - x, part.y - y, part.width, part.height);
  }
  const pixels = ctx.getImageData(0, 0, width, height);
  canvas.width = 1;
  return pixels;
}

function readPixels(surface: RasterSurface, area: Rect): RasterSnapshot {
  if (!surface.wide) return readCanvasPixels(surface, area, true);
  const { x, y, width, height } = area;
  const pixels = new Uint16Array(width * height * 4);
  if (surface.source?.kind === 'srgb') {
    const { data } = readCanvasPixels(surface, area, false);
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3] * 257;
      if (!alpha) continue;
      const rgb = srgbToP3(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255);
      for (let c = 0; c < 3; c++) pixels[i + c] = Math.round(rgb[c] * alpha);
      pixels[i + 3] = alpha;
    }
  }
  for (const key of surface.keys(area)) {
    const tile = surface.edits.get(key) ?? surface.sourceTile(key);
    if (tile?.kind !== 'p3') continue;
    const part = intersection(tile.rect, area)!;
    for (let row = part.y; row < part.y + part.height; row++) {
      const start = ((row - tile.rect.y) * tile.stride + part.x - tile.rect.x) * 4;
      pixels.set(tile.pixels.subarray(start, start + part.width * 4), ((row - y) * width + part.x - x) * 4);
    }
  }
  return pixels;
}

export class LiquifySession {
  readonly preview: RasterLayer;
  private readonly base: RasterSurface;
  private readonly clip: Mask | null;
  private readonly pageStride: number;
  private readonly lastColumn: number;
  private readonly lastRow: number;
  private readonly scale: number;
  private readonly grid = new Map<number, Mesh>();
  private readonly masks = new Map<number, Coverage>();
  private readonly damage: Damage = new Map();
  private readonly undoStack: Change[] = [];
  private readonly redoStack: Change[] = [];
  private dabNodes = new Uint32Array(0);
  private dabOffsets = new Float32Array(0);
  private stroke: Stroke | undefined;

  constructor(readonly source: RasterLayer, scope: Mask) {
    this.base = source.surface.fork();
    this.preview = { ...source, surface: this.base.fork() };
    this.scale = placementScale(source.placement);
    const local = maskInLayer(scope, source);
    const coversLayer = !local.edits && !local.boundary && !local.feather && local.x <= 0 && local.y <= 0
      && local.x + local.width >= this.base.width && local.y + local.height >= this.base.height;
    this.clip = coversLayer ? null : local;
    this.pageStride = this.base.columns + 1;
    this.lastColumn = Math.ceil((this.base.width - 1) / step);
    this.lastRow = Math.ceil((this.base.height - 1) / step);
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  get changed() {
    for (const page of this.grid.values()) if (page.some(value => value !== 0)) return true;
    return false;
  }

  private local(point: LiquifyPoint): LiquifyPoint | null {
    const { x, y } = toLocal(point, this.source.placement, this.base);
    if ((this.source.placement.perspective || hasWarp(this.source.placement))
      && !(x >= -640 && y >= -640 && x <= this.base.width + 640 && y <= this.base.height + 640)) return null;
    return { x: x - .5, y: y - .5, pressure: point.pressure };
  }

  begin(brush: LiquifyBrush, at: LiquifyPoint) {
    const last = this.local(at);
    if (!last) return;
    const localBrush = { ...brush, diameter: clamp(brush.diameter / this.scale, step * 3, 640) };
    this.stroke = { brush: localBrush, last, before: new Map(), damage: new Map() };
    if (brush.mode === 'restore') this.stamp(this.stroke, last, 0, 0);
  }

  move(at: LiquifyPoint) {
    const stroke = this.stroke;
    if (!stroke) return;
    const point = this.local(at);
    if (!point) return;
    const dx = point.x - stroke.last.x;
    const dy = point.y - stroke.last.y;
    const length = Math.hypot(dx, dy);
    if (length < .35) return;
    const count = Math.ceil(length / Math.max(2, stroke.brush.diameter * .18));
    const mx = dx / count;
    const my = dy / count;
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      this.stamp(stroke, { x: stroke.last.x + mx * i, y: stroke.last.y + my * i,
        pressure: stroke.last.pressure + (point.pressure - stroke.last.pressure) * t }, mx, my);
    }
    stroke.last = point;
  }

  end(cancel: boolean) {
    const stroke = this.stroke;
    this.stroke = undefined;
    if (!stroke?.before.size) return;
    const pages = Array.from(stroke.before, ([key, before]) => ({ key, before, after: this.grid.get(key) }));
    const bytes = pages.reduce((total, page) => total + (page.before?.byteLength ?? 0) + (page.after?.byteLength ?? 0), 0);
    const change = { pages, damage: stroke.damage, bytes };
    if (cancel) {
      this.restore(change, false);
      return;
    }
    this.redoStack.length = 0;
    this.undoStack.push(change);
    let total = this.undoStack.reduce((sum, entry) => sum + entry.bytes, 0);
    while (this.undoStack.length > 1 && (total > historyBudget || this.undoStack.length > 40)) {
      total -= this.undoStack.shift()!.bytes;
    }
  }

  undo(redo = false) {
    const from = redo ? this.redoStack : this.undoStack;
    const to = redo ? this.undoStack : this.redoStack;
    const change = from.pop();
    if (!change) return;
    this.restore(change, redo);
    to.push(change);
  }

  private restore(change: Change, redo: boolean) {
    for (const { key, before, after } of change.pages) {
      const page = redo ? after : before;
      if (page) this.grid.set(key, page);
      else this.grid.delete(key);
    }
    for (const [key, area] of change.damage) {
      const previous = this.damage.get(key);
      this.damage.set(key, previous ? union(previous, area) : area);
    }
  }

  private pageKey(column: number, row: number) {
    return Math.floor(row / nodesPerTile) * this.pageStride + Math.floor(column / nodesPerTile);
  }

  private nodeIndex(column: number, row: number) {
    return ((row % nodesPerTile) * nodesPerTile + column % nodesPerTile) * 2;
  }

  private offsetAt(x: number, y: number, result: Float64Array) {
    const gx = x / step;
    const gy = y / step;
    const column = Math.floor(gx);
    const row = Math.floor(gy);
    const tx = gx - column;
    const ty = gy - row;
    result[0] = 0;
    result[1] = 0;
    for (let i = 0; i < 4; i++) {
      const right = i % 2;
      const bottom = i >= 2;
      const weight = (right ? tx : 1 - tx) * (bottom ? ty : 1 - ty);
      if (!weight) continue;
      const cx = column + right;
      const cy = row + Number(bottom);
      const page = this.grid.get(this.pageKey(cx, cy));
      if (!page) continue;
      const index = this.nodeIndex(cx, cy);
      result[0] += page[index] * weight;
      result[1] += page[index + 1] * weight;
    }
  }

  private stamp(stroke: Stroke, point: LiquifyPoint, dx: number, dy: number) {
    const radius = stroke.brush.diameter / 2;
    const left = Math.max(0, Math.ceil((point.x - radius) / step));
    const right = Math.min(this.lastColumn, Math.floor((point.x + radius) / step));
    const top = Math.max(0, Math.ceil((point.y - radius) / step));
    const bottom = Math.min(this.lastRow, Math.floor((point.y + radius) / step));
    if (right < left || bottom < top) return;
    const region = { x: (left - 1) * step, y: (top - 1) * step,
      width: (right - left + 2) * step + 1, height: (bottom - top + 2) * step + 1 };
    const bounded = intersection(region, this.base.bounds);
    if (!bounded || (this.clip && !intersection(bounded, this.clip))) return;
    const columns = right - left + 1;
    const nodeCount = columns * (bottom - top + 1);
    if (this.dabNodes.length < nodeCount) {
      this.dabNodes = new Uint32Array(nodeCount);
      this.dabOffsets = new Float32Array(nodeCount * 2);
    }
    let changed = 0;
    const offset = new Float64Array(2);
    const restoring = stroke.brush.mode === 'restore';
    const strength = stroke.brush.strength * clamp(point.pressure, 0, 1);
    for (let row = top; row <= bottom; row++) {
      const y = row * step;
      for (let column = left; column <= right; column++) {
        const x = column * step;
        const distance = ((x - point.x) ** 2 + (y - point.y) ** 2) / radius ** 2;
        if (distance >= 1) continue;
        const weight = (1 - distance) ** 2 * strength;
        const page = this.grid.get(this.pageKey(column, row));
        const index = this.nodeIndex(column, row);
        const previousX = page?.[index] ?? 0;
        const previousY = page?.[index + 1] ?? 0;
        let nextX = previousX * (1 - weight);
        let nextY = previousY * (1 - weight);
        if (!restoring) {
          const sx = clamp(x - dx * weight, 0, this.lastColumn * step);
          const sy = clamp(y - dy * weight, 0, this.lastRow * step);
          this.offsetAt(sx, sy, offset);
          nextX = sx - x + offset[0];
          nextY = sy - y + offset[1];
        }
        if (Math.abs(nextX) < epsilon) nextX = 0;
        if (Math.abs(nextY) < epsilon) nextY = 0;
        if (nextX === previousX && nextY === previousY) continue;
        this.dabNodes[changed] = (row - top) * columns + column - left;
        this.dabOffsets[changed * 2] = nextX;
        this.dabOffsets[changed * 2 + 1] = nextY;
        changed++;
      }
    }
    // Compose each dab from the previous mesh, then update all changed nodes together.
    for (let i = 0; i < changed; i++) {
      const node = this.dabNodes[i];
      const column = left + node % columns;
      const row = top + Math.floor(node / columns);
      const key = this.pageKey(column, row);
      let page = this.grid.get(key);
      if (!stroke.before.has(key)) {
        stroke.before.set(key, page);
        page = page?.slice() ?? new Float32Array(nodesPerTile * nodesPerTile * 2);
        this.grid.set(key, page);
      }
      const index = this.nodeIndex(column, row);
      page![index] = this.dabOffsets[i * 2];
      page![index + 1] = this.dabOffsets[i * 2 + 1];
    }
    if (changed) {
      includeDamage(this.base, stroke.damage, bounded);
      includeDamage(this.base, this.damage, bounded);
    }
  }

  private coverage(key: number, tile: Rect) {
    if (!this.clip) return;
    const saved = this.masks.get(key);
    if (saved) return saved;
    let samples: Coverage;
    if (this.base.wide) samples = rasterMask16(this.clip, tile, tile.width, tile.height);
    else {
      const mask = rasterMask(this.clip, tile, tile.width, tile.height);
      samples = context2D(mask, true).getImageData(0, 0, tile.width, tile.height).data;
      mask.width = 1;
    }
    if (this.masks.size >= maskCacheLimit) this.masks.delete(this.masks.keys().next().value!);
    this.masks.set(key, samples);
    return samples;
  }

  private footprint(area: Rect): Rect {
    let left = 0, right = 0, top = 0, bottom = 0;
    const lastX = Math.ceil((area.x + area.width - 1) / step);
    const lastY = Math.ceil((area.y + area.height - 1) / step);
    for (let y = Math.floor(area.y / step); y <= lastY; y++) {
      for (let x = Math.floor(area.x / step); x <= lastX; x++) {
        const page = this.grid.get(this.pageKey(x, y));
        if (!page) continue;
        const index = this.nodeIndex(x, y);
        left = Math.min(left, page[index]);
        right = Math.max(right, page[index]);
        top = Math.min(top, page[index + 1]);
        bottom = Math.max(bottom, page[index + 1]);
      }
    }
    const x = Math.max(0, Math.floor(area.x + left));
    const y = Math.max(0, Math.floor(area.y + top));
    return { x, y,
      width: Math.min(this.base.width, Math.ceil(area.x + area.width + right)) - x,
      height: Math.min(this.base.height, Math.ceil(area.y + area.height + bottom)) - y };
  }

  private renderPatch(key: number, area: Rect) {
    const tile = this.base.tileRect(key);
    const world = this.footprint(area);
    const source = readPixels(this.base, world);
    const wide = source instanceof Uint16Array;
    const input = source instanceof Uint16Array ? source : source.data;
    const output = wide ? new Uint16Array(area.width * area.height * 4) : new Uint8ClampedArray(area.width * area.height * 4);
    const mask = this.coverage(key, tile);
    const offset = new Float64Array(2);
    const positions = new Uint32Array(4);
    const weights = new Float64Array(4);
    const firstNodeX = Math.floor(area.x / step) * step;
    const rowOffsets = new Float64Array((Math.floor((area.x + area.width - 1 - firstNodeX) / step) + 2) * 2);
    for (let y = area.y; y < area.y + area.height; y++) {
      // The field is linear between nodes. Sample it once per node along each scanline.
      for (let i = 0; i < rowOffsets.length; i += 2) {
        this.offsetAt(firstNodeX + i / 2 * step, y, offset);
        rowOffsets[i] = offset[0];
        rowOffsets[i + 1] = offset[1];
      }
      for (let x = area.x; x < area.x + area.width; x++) {
        const dest = ((y - area.y) * area.width + x - area.x) * 4;
        const maskIndex = ((y - tile.y) * tile.width + x - tile.x);
        const strength = mask ? (wide ? mask[maskIndex] / U16_MAX : mask[maskIndex * 4 + 3] / 255) : 1;
        const cell = (x - firstNodeX) / step;
        const node = Math.floor(cell);
        const mix = cell - node;
        const position = node * 2;
        const offsetX = rowOffsets[position] * (1 - mix) + rowOffsets[position + 2] * mix;
        const offsetY = rowOffsets[position + 1] * (1 - mix) + rowOffsets[position + 3] * mix;
        if (!strength || (!offsetX && !offsetY)) {
          const here = ((y - world.y) * world.width + x - world.x) * 4;
          for (let c = 0; c < 4; c++) output[dest + c] = input[here + c];
          continue;
        }
        const sx = clamp(x + offsetX * strength, world.x, world.x + world.width - 1) - world.x;
        const sy = clamp(y + offsetY * strength, world.y, world.y + world.height - 1) - world.y;
        const ox = Math.floor(sx);
        const oy = Math.floor(sy);
        const dx = sx - ox;
        const dy = sy - oy;
        const nextX = Math.min(ox + 1, world.width - 1);
        const nextY = Math.min(oy + 1, world.height - 1);
        positions[0] = (oy * world.width + ox) * 4;
        positions[1] = (oy * world.width + nextX) * 4;
        positions[2] = (nextY * world.width + ox) * 4;
        positions[3] = (nextY * world.width + nextX) * 4;
        weights[0] = (1 - dx) * (1 - dy);
        weights[1] = dx * (1 - dy);
        weights[2] = (1 - dx) * dy;
        weights[3] = dx * dy;
        let alpha = 0;
        for (let i = 0; i < 4; i++) {
          const sampleAlpha = input[positions[i] + 3] * weights[i];
          alpha += sampleAlpha;
          if (!wide) weights[i] = sampleAlpha;
        }
        output[dest + 3] = Math.round(alpha);
        if (!wide && !alpha) continue;
        for (let c = 0; c < 3; c++) {
          let value = 0;
          for (let i = 0; i < 4; i++) value += input[positions[i] + c] * weights[i];
          output[dest + c] = Math.round(wide ? value : value / alpha);
        }
      }
    }
    this.preview.surface.restorePatch(key, area, output instanceof Uint16Array ? output : new ImageData(output, area.width, area.height));
  }

  flush(budget = Infinity) {
    const deadline = performance.now() + budget;
    for (const [key, area] of this.damage) {
      this.renderPatch(key, area);
      this.damage.delete(key);
      if (performance.now() >= deadline) break;
    }
    return this.damage.size > 0;
  }
}
