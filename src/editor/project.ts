import { type AdjustmentLayer, type Layer, type PaintDocument, type RasterLayer, type Tone, newId } from './document';
import { type Placement, type Rect } from './geometry';
import { checkImageSize, decodeImage, encodeCanvas, loadSource, RasterSurface, TILE_SIZE } from './raster';

const FILE_MAGIC = 0x504e5431;
const MAX_MANIFEST = 4 * 1024 * 1024;
export const MAX_FILE_BYTES = 512 * 1024 * 1024;

interface Asset {
  offset: number;
  size: number;
  type: string;
}

type DiskRaster = Omit<RasterLayer, 'surface'> & {
  width: number; height: number; source?: Asset; tiles: { key: number; image: Asset }[];
};
type DiskLayer = DiskRaster | AdjustmentLayer;

export async function encodeProject(doc: PaintDocument) {
  const assets: Blob[] = [];
  let size = 0;
  function add(blob: Blob): Asset {
    const result = { offset: size, size: blob.size, type: blob.type };
    size += blob.size;
    if (size > MAX_FILE_BYTES) throw new Error('项目超过 512 MB。');
    assets.push(blob);
    return result;
  }

  const originals = new Map<Blob, Asset>();
  const layers: DiskLayer[] = [];
  for (const layer of doc.layers) {
    if (layer.kind === 'adjustment') {
      layers.push(layer);
      continue;
    }
    const { surface, ...metadata } = layer;
    let source: Asset | undefined;
    if (surface.source) {
      const blob = surface.source.blob;
      source = originals.get(blob) ?? add(blob);
      originals.set(blob, source);
    }
    const tiles: DiskRaster['tiles'] = [];
    for (const [key, tile] of surface.edits) {
      tiles.push({ key, image: add(await encodeCanvas(tile.canvas)) });
    }
    layers.push({ ...metadata, width: surface.width, height: surface.height, source, tiles });
  }

  const manifest = new TextEncoder().encode(JSON.stringify({ version: 1, name: doc.name, frame: doc.frame, layers }));
  if (manifest.length > MAX_MANIFEST || size + manifest.length + 8 > MAX_FILE_BYTES) {
    throw new Error('项目超过可保存的大小。');
  }
  const header = new ArrayBuffer(8);
  const view = new DataView(header);
  view.setUint32(0, FILE_MAGIC);
  view.setUint32(4, manifest.length, true);
  return new Blob([header, manifest, ...assets], { type: 'application/x-paint-project' });
}

export function dictionary(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('文件结构无效。');
  return value as Record<string, unknown>;
}

export function numberIn(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error('文件中的数值超出范围。');
  return value;
}

function fileText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 240) throw new Error('文件中的名称无效。');
  return value;
}

function fileFlag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('图层属性无效。');
  return value;
}

function rectFrom(value: unknown): Rect {
  const data = dictionary(value);
  const width = numberIn(data.width, 1, 8192);
  const height = numberIn(data.height, 1, 8192);
  checkImageSize(width, height);
  return { x: numberIn(data.x, -1e7, 1e7), y: numberIn(data.y, -1e7, 1e7), width, height };
}

export function parseTone(data: Record<string, unknown>): Tone {
  const black = numberIn(data.black, 0, 254);
  return {
    black, white: numberIn(data.white, black + 1, 255),
    exposure: numberIn(data.exposure, -3, 3), contrast: numberIn(data.contrast, -1, 1),
    saturation: numberIn(data.saturation, -1, 1), gamma: numberIn(data.gamma, 0.2, 3),
  };
}

function parsePlacement(value: unknown): Placement {
  const data = dictionary(value);
  const turn = numberIn(data.turn, 0, 3);
  if (!Number.isInteger(turn)) throw new Error('图层旋转值无效。');
  return { x: numberIn(data.x, -1e7, 1e7), y: numberIn(data.y, -1e7, 1e7), turn, flipX: fileFlag(data.flipX), flipY: fileFlag(data.flipY) };
}

export async function isProject(blob: Blob) {
  if (blob.size < 4) return false;
  return new DataView(await blob.slice(0, 4).arrayBuffer()).getUint32(0) === FILE_MAGIC;
}

export async function decodeProject(blob: Blob): Promise<PaintDocument> {
  if (blob.size < 8 || blob.size > MAX_FILE_BYTES || !await isProject(blob)) throw new Error('无法识别 Paint 项目。');
  const header = new DataView(await blob.slice(0, 8).arrayBuffer());
  const manifestSize = header.getUint32(4, true);
  const assetsStart = 8 + manifestSize;
  if (manifestSize > MAX_MANIFEST || assetsStart > blob.size) throw new Error('项目清单大小无效。');
  const manifest = dictionary(JSON.parse(await blob.slice(8, assetsStart).text()));
  if (manifest.version !== 1) throw new Error('此项目版本暂不支持。');
  const frame = rectFrom(manifest.frame);
  if (!Array.isArray(manifest.layers) || manifest.layers.length > 256) throw new Error('项目中的图层清单无效。');

  function readAsset(value: unknown) {
    const asset = dictionary(value);
    const offset = numberIn(asset.offset, 0, blob.size - assetsStart);
    const size = numberIn(asset.size, 1, blob.size - assetsStart - offset);
    if (!Number.isInteger(offset) || !Number.isInteger(size)) throw new Error('图像资源位置无效。');
    const type = typeof asset.type === 'string' && /^image\/(?:png|jpeg|webp|avif|bmp|tiff|gif)$/.test(asset.type) ? asset.type : '';
    if (asset.type && !type) throw new Error('图像资源格式无效。');
    return { offset, size, blob: blob.slice(assetsStart + offset, assetsStart + offset + size, type) };
  }

  const ids = new Set<string>();
  const sourceCache = new Map<string, Awaited<ReturnType<typeof loadSource>>>();
  const layers: Layer[] = [];
  for (const value of manifest.layers) {
    const data = dictionary(value);
    const id = fileText(data.id);
    if (ids.has(id)) throw new Error('图层标识重复。');
    ids.add(id);
    const base = { id, name: fileText(data.name), visible: fileFlag(data.visible), locked: fileFlag(data.locked), opacity: numberIn(data.opacity, 0, 1) };
    if (data.kind === 'adjustment') {
      layers.push({ ...base, kind: 'adjustment', tone: parseTone(dictionary(data.tone)), mask: data.mask === null ? null : rectFrom(data.mask), feather: numberIn(data.feather, 0, 500) });
      continue;
    }
    if (data.kind !== 'raster' || !Array.isArray(data.tiles)) throw new Error('图层类型无效。');
    const width = numberIn(data.width, 1, 8192);
    const height = numberIn(data.height, 1, 8192);
    checkImageSize(width, height);
    const placement = parsePlacement(data.placement);
    let source;
    if (data.source) {
      const asset = readAsset(data.source);
      const cacheKey = String(asset.offset) + '/' + String(asset.size);
      source = sourceCache.get(cacheKey) ?? await loadSource(asset.blob);
      sourceCache.set(cacheKey, source);
      if (source.image.naturalWidth !== width || source.image.naturalHeight !== height) throw new Error('原图尺寸与图层不匹配。');
    }
    const surface = new RasterSurface(width, height, source);
    const maxTiles = surface.columns * Math.ceil(height / TILE_SIZE);
    if (data.tiles.length > maxTiles) throw new Error('像素区块数无效。');
    for (const record of data.tiles) {
      const tile = dictionary(record);
      const key = numberIn(tile.key, 0, maxTiles - 1);
      if (!Number.isInteger(key) || surface.edits.has(key)) throw new Error('像素区块索引无效。');
      const bitmap = await decodeImage(readAsset(tile.image).blob);
      const target = surface.editableTile(key);
      if (bitmap.naturalWidth !== target.rect.width || bitmap.naturalHeight !== target.rect.height) throw new Error('像素区块尺寸无效。');
      target.ctx.clearRect(0, 0, target.rect.width, target.rect.height);
      target.ctx.drawImage(bitmap, 0, 0);
    }
    layers.push({ ...base, kind: 'raster', placement, surface });
  }
  return { id: newId(), name: fileText(manifest.name), frame, layers };
}
