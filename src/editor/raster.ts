import { intersection, union, type Rect } from './geometry';
import { type LayerFill } from './fill';
import { readFileAsset, type NativeFileAsset } from './file-stream';
import { checkImageSize } from './image-size';
import { p3ToSrgb, readP3Pixels, srgbToP3, U16_MAX } from './wide-color';

export { checkImageSize, MAX_EDGE, MAX_PIXELS } from './image-size';
export const TILE_SIZE = 512;

export function makeCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function context2D(canvas: HTMLCanvasElement, readFrequently = false) {
  const ctx = canvas.getContext('2d', { colorSpace: 'srgb', willReadFrequently: readFrequently });
  if (!ctx) throw new Error('无法分配图像缓冲区。');
  return ctx;
}

export function encodeCanvas(canvas: HTMLCanvasElement, type = 'image/png', quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('图片编码失败。')), type, quality);
  });
}

export async function decodeImage(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } catch {
    throw new Error('无法读取这张图片。请试用 PNG、JPEG 或 WebP。');
  } finally {
    URL.revokeObjectURL(url);
  }
}

interface SourceBase {
  blob: Blob;
  thumbnail: string;
  width: number;
  height: number;
}

export interface CanvasImageSource extends SourceBase { kind: 'srgb'; image: HTMLCanvasElement }
export type WideImageSource = Omit<SourceBase, 'blob'> & { kind: 'p3'; pixels: Uint16Array<ArrayBuffer> }
  & ({ blob: Blob; nativeAsset?: undefined } | { blob?: undefined; nativeAsset?: NativeFileAsset; encodeFile: () => Promise<Blob> });
export type ImageSource = CanvasImageSource | WideImageSource;

export async function loadSource(blob: Blob): Promise<CanvasImageSource> {
  const decoded = await decodeImage(blob);
  const { naturalWidth: width, naturalHeight: height } = decoded;
  checkImageSize(width, height);
  // Canvas applies the embedded profile to sRGB before the pixels reach WebGL.
  const image = makeCanvas(width, height);
  context2D(image).drawImage(decoded, 0, 0);
  const scale = 64 / Math.max(width, height);
  const preview = makeCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  context2D(preview).drawImage(image, 0, 0, preview.width, preview.height);
  return { kind: 'srgb', blob, width, height, image, thumbnail: preview.toDataURL() };
}

export async function loadP3Source(file: Blob | NativeFileAsset): Promise<WideImageSource> {
  return p3Source(file, await readP3Pixels(file));
}

export function p3Source(file: Blob | NativeFileAsset | (() => Promise<Blob>),
  { width, height, pixels }: Pick<WideImageSource, 'width' | 'height' | 'pixels'>): WideImageSource {
  const scale = 64 / Math.max(width, height);
  const preview = makeCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  const ctx = context2D(preview);
  const thumb = ctx.createImageData(preview.width, preview.height);
  for (let y = 0; y < preview.height; y++) {
    for (let x = 0; x < preview.width; x++) {
      const from = (Math.floor(y * height / preview.height) * width + Math.floor(x * width / preview.width)) * 4;
      const to = (y * preview.width + x) * 4;
      const alpha = pixels[from + 3];
      if (!alpha) continue;
      const rgb = p3ToSrgb(pixels[from] / alpha, pixels[from + 1] / alpha, pixels[from + 2] / alpha);
      thumb.data.set(rgb.map(value => value * 255), to);
      thumb.data[to + 3] = alpha / 257;
    }
  }
  ctx.putImageData(thumb, 0, 0);
  const source = { kind: 'p3' as const, width, height, pixels, thumbnail: preview.toDataURL() };
  if (file instanceof Blob) return { ...source, blob: file };
  if (typeof file !== 'function') return { ...source, nativeAsset: file, encodeFile: () => readFileAsset(file) };

  let encode: (() => Promise<Blob>) | undefined = file;
  let pending: Promise<Blob> | undefined;
  return { ...source, encodeFile: () => pending ??= encode!().then(blob => {
    encode = undefined;
    return blob;
  }).catch(error => {
    pending = undefined;
    throw error;
  }) };
}

export interface CanvasTile {
  kind: 'srgb';
  rect: Rect;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  revision: number;
}

export interface WideTile {
  kind: 'p3';
  rect: Rect;
  pixels: Uint16Array<ArrayBuffer>;
  stride: number;
  revision: number;
}

export type RasterTile = CanvasTile | WideTile;
export type RasterSnapshot = ImageData | Uint16Array<ArrayBuffer>;

const tilePreviews = new WeakMap<WideTile, Map<number, WideTile>>();

export function previewP3Tile(tile: WideTile, step: number) {
  let previews = tilePreviews.get(tile);
  if (!previews) {
    previews = new Map();
    tilePreviews.set(tile, previews);
  }
  const previous = previews.get(step);
  if (previous?.revision === tile.revision) return previous;

  const { width, height } = tile.rect;
  const sampleWidth = Math.ceil(width / step);
  const sampleHeight = Math.ceil(height / step);
  const pixels = previous?.pixels ?? new Uint16Array(sampleWidth * sampleHeight * 4);
  const offset = Math.floor(step / 4);
  for (let y = 0; y < sampleHeight; y++) {
    const top = Math.min(height - 1, y * step + offset) * tile.stride;
    const bottom = Math.min(height - 1, y * step + step - 1 - offset) * tile.stride;
    for (let x = 0; x < sampleWidth; x++) {
      const left = Math.min(width - 1, x * step + offset);
      const right = Math.min(width - 1, x * step + step - 1 - offset);
      const a = (top + left) * 4;
      const b = (top + right) * 4;
      const c = (bottom + left) * 4;
      const d = (bottom + right) * 4;
      const index = (y * sampleWidth + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        pixels[index + channel] = (tile.pixels[a + channel] + tile.pixels[b + channel]
          + tile.pixels[c + channel] + tile.pixels[d + channel] + 2) >> 2;
      }
    }
  }
  const preview: WideTile = previous ?? { kind: 'p3', rect: { x: 0, y: 0, width: sampleWidth, height: sampleHeight },
    pixels, stride: sampleWidth, revision: tile.revision };
  preview.revision = tile.revision;
  previews.set(step, preview);
  return preview;
}

type RasterChannels = Uint8ClampedArray<ArrayBuffer> | Uint16Array<ArrayBuffer>;

function copyPixelRegion<T extends RasterChannels>(source: T, stride: number, area: Rect): T {
  const { x, y, width, height } = area;
  if (x === 0 && width === stride) return source.slice(y * stride * 4, (y + height) * stride * 4) as T;
  const length = width * height * 4;
  const target = source instanceof Uint16Array ? new Uint16Array(length) : new Uint8ClampedArray(length);
  for (let row = 0; row < height; row++) {
    const start = ((y + row) * stride + x) * 4;
    target.set(source.subarray(start, start + width * 4), row * width * 4);
  }
  return target as T;
}

function tileRegion(rect: Rect, area: Rect): Rect {
  return { ...area, x: area.x - rect.x, y: area.y - rect.y };
}

export function snapshotTile(tile: RasterTile, area = tile.rect): RasterSnapshot {
  const local = tileRegion(tile.rect, area);
  return tile.kind === 'p3' ? copyPixelRegion(tile.pixels, tile.stride, local)
    : tile.ctx.getImageData(local.x, local.y, local.width, local.height);
}

export function cropTileSnapshot(snapshot: RasterSnapshot, original: Rect, area: Rect): RasterSnapshot {
  if (area.width === original.width && area.height === original.height) return snapshot;
  const local = tileRegion(original, area);
  return snapshot instanceof Uint16Array ? copyPixelRegion(snapshot, original.width, local)
    : new ImageData(copyPixelRegion(snapshot.data, original.width, local), local.width, local.height);
}

const sourceTiles = new WeakMap<WideImageSource, Map<number, WideTile>>();
const readers = new WeakMap<RasterTile, number>();
const sharedTiles = new WeakSet<RasterTile>();
const damageHistoryLength = 256;

export class RasterSurface {
  readonly edits = new Map<number, RasterTile>();
  readonly columns: number;
  private changeCount = 0;
  private damageHistory: Rect[] = [];

  get generation() { return this.changeCount; }
  get hasSource() { return Boolean(this.source || this.fill); }

  constructor(readonly width: number, readonly height: number, readonly source?: ImageSource,
    readonly wide = source?.kind === 'p3', readonly fill?: LayerFill) {
    checkImageSize(width, height);
    this.columns = Math.ceil(width / TILE_SIZE);
  }

  get bounds(): Rect {
    return { x: 0, y: 0, width: this.width, height: this.height };
  }

  tileRect(key: number): Rect {
    const x = key % this.columns * TILE_SIZE;
    const y = Math.floor(key / this.columns) * TILE_SIZE;
    return { x, y, width: Math.min(TILE_SIZE, this.width - x), height: Math.min(TILE_SIZE, this.height - y) };
  }

  *keys(rect: Rect) {
    const area = intersection(rect, this.bounds);
    if (!area) return;
    const lastColumn = Math.ceil((area.x + area.width) / TILE_SIZE);
    const lastRow = Math.ceil((area.y + area.height) / TILE_SIZE);
    for (let row = Math.floor(area.y / TILE_SIZE); row < lastRow; row++) {
      for (let column = Math.floor(area.x / TILE_SIZE); column < lastColumn; column++) {
        yield row * this.columns + column;
      }
    }
  }

  sourceTile(key: number): WideTile | undefined {
    const source = this.source;
    if (source?.kind !== 'p3') return;
    let tiles = sourceTiles.get(source);
    if (!tiles) {
      tiles = new Map();
      sourceTiles.set(source, tiles);
    }
    let tile = tiles.get(key);
    if (!tile) {
      const rect = this.tileRect(key);
      const start = (rect.y * source.width + rect.x) * 4;
      const end = start + ((rect.height - 1) * source.width + rect.width) * 4;
      tile = { kind: 'p3', rect, pixels: source.pixels.subarray(start, end), stride: source.width, revision: 0 };
      tiles.set(key, tile);
    }
    return tile;
  }

  private markChanged(area: Rect) {
    this.damageHistory[this.changeCount % damageHistoryLength] = area;
    this.changeCount++;
  }

  changedAreaSince(generation: number): Rect | null {
    if (generation === this.changeCount) return null;
    if (generation < Math.max(0, this.changeCount - damageHistoryLength) || generation > this.changeCount) return this.bounds;
    let area = this.damageHistory[generation % damageHistoryLength];
    for (let i = generation + 1; i < this.changeCount; i++) area = union(area, this.damageHistory[i % damageHistoryLength]);
    return area;
  }

  editableTile(key: number, damage?: Rect): RasterTile {
    const existing = this.edits.get(key);
    const rect = existing?.rect ?? this.tileRect(key);
    if (!Number.isInteger(key) || key < 0 || rect.width <= 0 || rect.height <= 0) {
      throw new Error('图层像素区块无效。');
    }
    // An sRGB original is split into different quads when a replacement tile first appears.
    this.markChanged(!existing && this.source?.kind === 'srgb' ? this.bounds : damage ?? rect);
    if (existing) {
      if (!readers.has(existing) && !sharedTiles.has(existing)) return existing;
      let copy: RasterTile;
      if (existing.kind === 'p3') {
        copy = { ...existing, pixels: existing.pixels.slice() };
      } else {
        const canvas = makeCanvas(existing.rect.width, existing.rect.height);
        const ctx = context2D(canvas, true);
        ctx.drawImage(existing.canvas, 0, 0);
        copy = { ...existing, canvas, ctx };
      }
      this.edits.set(key, copy);
      return copy;
    }
    if (this.wide) {
      const tile: WideTile = { kind: 'p3', rect, pixels: new Uint16Array(rect.width * rect.height * 4), stride: rect.width, revision: 0 };
      const source = this.sourceTile(key);
      if (source) {
        for (let y = 0; y < rect.height; y++) {
          const start = y * source.stride * 4;
          tile.pixels.set(source.pixels.subarray(start, start + rect.width * 4), y * rect.width * 4);
        }
      } else if (this.source?.kind === 'srgb') {
        const pad = makeCanvas(rect.width, rect.height);
        const context = context2D(pad, true);
        context.drawImage(this.source.image, -rect.x, -rect.y);
        writeP3Tile(tile, context.getImageData(0, 0, rect.width, rect.height));
        pad.width = 1;
      }
      this.edits.set(key, tile);
      return tile;
    }
    const canvas = makeCanvas(rect.width, rect.height);
    const ctx = context2D(canvas, true);
    if (this.source?.kind === 'srgb') ctx.drawImage(this.source.image, -rect.x, -rect.y);
    const tile: CanvasTile = { kind: 'srgb', rect, canvas, ctx, revision: 0 };
    this.edits.set(key, tile);
    return tile;
  }

  restore(key: number, pixels: RasterSnapshot | null) {
    if (!pixels) {
      if (this.edits.delete(key)) this.markChanged(this.source?.kind === 'srgb' ? this.bounds : this.tileRect(key));
      return;
    }
    const tile = this.editableTile(key);
    if (tile.kind === 'p3') {
      if (pixels instanceof Uint16Array) tile.pixels.set(pixels);
      else writeP3Tile(tile, pixels);
    } else {
      if (pixels instanceof Uint16Array) throw new Error('8 位区块无法接收 16 位像素。');
      tile.ctx.putImageData(pixels, 0, 0);
    }
    tile.revision++;
  }

  restorePatch(key: number, area: Rect, pixels: RasterSnapshot | null) {
    if (!pixels) {
      this.restore(key, null);
      return;
    }
    const tile = this.editableTile(key, area);
    const { x, y, width, height } = tileRegion(tile.rect, area);
    if (tile.kind === 'p3' && pixels instanceof Uint16Array) {
      for (let row = 0; row < height; row++) {
        const start = row * width * 4;
        tile.pixels.set(pixels.subarray(start, start + width * 4), ((y + row) * tile.stride + x) * 4);
      }
    } else if (tile.kind === 'srgb' && !(pixels instanceof Uint16Array)) {
      tile.ctx.putImageData(pixels, x, y);
    } else throw new Error('像素补丁与区块格式不一致。');
    tile.revision++;
  }

  retainForReading() {
    const surface = new RasterSurface(this.width, this.height, this.source, this.wide, this.fill);
    for (const [key, tile] of this.edits) {
      readers.set(tile, (readers.get(tile) ?? 0) + 1);
      surface.edits.set(key, tile);
    }
    return { surface, release: () => {
      for (const tile of surface.edits.values()) {
        const count = readers.get(tile) ?? 0;
        if (count <= 1) readers.delete(tile);
        else readers.set(tile, count - 1);
      }
    } };
  }

  fork() {
    const surface = new RasterSurface(this.width, this.height, this.source, this.wide, this.fill);
    for (const [key, tile] of this.edits) {
      sharedTiles.add(tile);
      surface.edits.set(key, tile);
    }
    return surface;
  }

  duplicate() {
    const copy = new RasterSurface(this.width, this.height, this.source, this.wide, this.fill);
    for (const [key, tile] of this.edits) {
      const target = copy.editableTile(key);
      if (target.kind === 'p3' && tile.kind === 'p3') target.pixels.set(tile.pixels);
      if (target.kind === 'srgb' && tile.kind === 'srgb') {
        target.ctx.clearRect(0, 0, target.rect.width, target.rect.height);
        target.ctx.drawImage(tile.canvas, 0, 0);
      }
    }
    return copy;
  }
}

function writeP3Tile(tile: WideTile, image: ImageData) {
  for (let index = 0; index < tile.pixels.length; index += 4) {
    const alpha = image.data[index + 3] * 257;
    if (alpha) {
      const rgb = srgbToP3(image.data[index] / 255, image.data[index + 1] / 255, image.data[index + 2] / 255);
      tile.pixels[index] = Math.round(rgb[0] * alpha);
      tile.pixels[index + 1] = Math.round(rgb[1] * alpha);
      tile.pixels[index + 2] = Math.round(rgb[2] * alpha);
    } else tile.pixels.fill(0, index, index + 3);
    tile.pixels[index + 3] = Math.min(U16_MAX, alpha);
  }
}
