import { intersection, type Rect } from './geometry';

export const TILE_SIZE = 512;
export const MAX_EDGE = 8192;
export const MAX_PIXELS = 48_000_000;

export function checkImageSize(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) {
    throw new Error('画布最大边长为 8192 px，且总像素数须在 4800 万以内。');
  }
}

export function makeCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function context2D(canvas: HTMLCanvasElement, readFrequently = false) {
  const ctx = canvas.getContext('2d', { willReadFrequently: readFrequently });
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

export interface ImageSource {
  blob: Blob;
  image: HTMLImageElement;
  thumbnail: string;
}

export async function loadSource(blob: Blob): Promise<ImageSource> {
  const image = await decodeImage(blob);
  const { naturalWidth: width, naturalHeight: height } = image;
  checkImageSize(width, height);
  const scale = 64 / Math.max(width, height);
  const preview = makeCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  context2D(preview).drawImage(image, 0, 0, preview.width, preview.height);
  return { blob, image, thumbnail: preview.toDataURL() };
}

export interface RasterTile {
  rect: Rect;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  revision: number;
}

export class RasterSurface {
  readonly edits = new Map<number, RasterTile>();
  readonly columns: number;

  constructor(readonly width: number, readonly height: number, readonly source?: ImageSource) {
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

  editableTile(key: number): RasterTile {
    const existing = this.edits.get(key);
    if (existing) return existing;
    const rect = this.tileRect(key);
    if (!Number.isInteger(key) || key < 0 || rect.width <= 0 || rect.height <= 0) {
      throw new Error('图层像素区块无效。');
    }
    const canvas = makeCanvas(rect.width, rect.height);
    const ctx = context2D(canvas, true);
    if (this.source) {
      ctx.drawImage(this.source.image, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
    }
    const tile = { rect, canvas, ctx, revision: 0 };
    this.edits.set(key, tile);
    return tile;
  }

  restore(key: number, pixels: ImageData | null) {
    if (!pixels) {
      this.edits.delete(key);
      return;
    }
    const tile = this.editableTile(key);
    tile.ctx.putImageData(pixels, 0, 0);
    tile.revision++;
  }

  duplicate() {
    const copy = new RasterSurface(this.width, this.height, this.source);
    for (const [key, tile] of this.edits) {
      const target = copy.editableTile(key);
      target.ctx.clearRect(0, 0, target.rect.width, target.rect.height);
      target.ctx.drawImage(tile.canvas, 0, 0);
    }
    return copy;
  }
}
