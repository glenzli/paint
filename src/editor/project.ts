import { numericEffect, parseAdjustment, type AdjustmentEffect } from './adjustments';
import { parseBlendMode } from './blend';
import { cubeAssetType, unpackCube, type Cube } from './cube';
import { type AdjustmentLayer, type Layer, type PaintDocument, type RasterLayer, newId } from './document';
import { maxLayerScale, minLayerScale, type Placement, type Rect } from './geometry';
import { parseMask, type Mask, type MaskEdit, type MaskRaster, type MaskShape } from './mask';
import { checkImageSize, decodeImage, encodeCanvas, loadSource, RasterSurface, TILE_SIZE, type RasterTile } from './raster';
import { dictionary, numberIn } from './validation';

const FILE_MAGIC = 0x504e5431;
const MAX_MANIFEST = 4 * 1024 * 1024;
export const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MASK_ASSET_TYPE = 'application/x-paint-alpha-gray8';

interface Asset {
  offset: number;
  size: number;
  type: string;
}

type DiskMaskShape = Exclude<MaskShape, { kind: 'raster' }> | (Omit<Extract<MaskShape, { kind: 'raster' }>, 'raster'> & {
  raster: Pick<MaskRaster, 'width' | 'height'> & { data: Asset };
});
type DiskMask = Omit<Mask, 'edits'> & { edits?: { mode: MaskEdit['mode']; shape: DiskMaskShape }[] };

type DiskRaster = Omit<RasterLayer, 'surface' | 'mask'> & {
  width: number; height: number; source?: Asset; tiles: { key: number; image: Asset }[]; mask?: DiskMask | null;
};
type DiskEffect = Exclude<AdjustmentEffect, { type: 'colorLookup' }> | {
  type: 'colorLookup'; strength: number; cube: (Omit<Cube, 'entries'> & { data: Asset }) | null;
};
type DiskLayer = DiskRaster | (Omit<AdjustmentLayer, 'effect' | 'mask'> & { effect: DiskEffect; mask: DiskMask | null });

const encodedTiles = new WeakMap<RasterTile, { revision: number; png: Promise<Blob> }>();

function encodeTile(tile: RasterTile) {
  const cached = encodedTiles.get(tile);
  if (cached?.revision === tile.revision) return cached.png;
  const revision = tile.revision;
  const png = encodeCanvas(tile.canvas).catch(error => {
    if (encodedTiles.get(tile)?.png === png) encodedTiles.delete(tile);
    throw error;
  });
  encodedTiles.set(tile, { revision, png });
  return png;
}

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
  const lookups = new Map<Cube, Asset>();
  const maskAssets = new Map<MaskRaster, Asset>();
  function encodeMask(mask: Mask | null | undefined): DiskMask | null {
    if (!mask) return null;
    return { ...mask, edits: mask.edits?.map(({ mode, shape }) => {
      if (shape.kind !== 'raster') return { mode, shape };
      const { width, height, alpha } = shape.raster;
      const data = maskAssets.get(shape.raster) ?? add(new Blob([alpha], { type: MASK_ASSET_TYPE }));
      maskAssets.set(shape.raster, data);
      return { mode, shape: { ...shape, raster: { width, height, data } } };
    }) };
  }
  const layers: DiskLayer[] = [];
  for (const layer of doc.layers) {
    const mask = encodeMask(layer.mask);
    if (layer.kind === 'adjustment') {
      const effect = layer.effect;
      if (effect.type === 'colorLookup') {
        let cube = null;
        if (effect.cube) {
          const { entries, ...metadata } = effect.cube;
          const data = lookups.get(effect.cube) ?? add(new Blob([entries], { type: cubeAssetType }));
          lookups.set(effect.cube, data);
          cube = { ...metadata, data };
        }
        layers.push({ ...layer, mask, effect: { ...effect, cube } });
      } else {
        layers.push({ ...layer, mask, effect });
      }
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
      tiles.push({ key, image: add(await encodeTile(tile)) });
    }
    layers.push({ ...metadata, mask, width: surface.width, height: surface.height, source, tiles });
  }

  const manifest = new TextEncoder().encode(JSON.stringify({ version: 6, projectId: doc.projectId, name: doc.name, frame: doc.frame, layers }));
  if (manifest.length > MAX_MANIFEST || size + manifest.length + 8 > MAX_FILE_BYTES) {
    throw new Error('项目超过可保存的大小。');
  }
  const header = new ArrayBuffer(8);
  const view = new DataView(header);
  view.setUint32(0, FILE_MAGIC);
  view.setUint32(4, manifest.length, true);
  return new Blob([header, manifest, ...assets], { type: 'application/x-paint-project' });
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

function parsePlacement(value: unknown, affine: boolean): Placement {
  const data = dictionary(value);
  const turn = numberIn(data.turn, 0, 3);
  if (!Number.isInteger(turn)) throw new Error('图层旋转值无效。');
  return { x: numberIn(data.x, -1e7, 1e7), y: numberIn(data.y, -1e7, 1e7), turn,
    flipX: fileFlag(data.flipX), flipY: fileFlag(data.flipY),
    angle: affine && data.angle !== undefined ? numberIn(data.angle, -180, 180) : undefined,
    scale: affine && data.scale !== undefined ? numberIn(data.scale, minLayerScale, maxLayerScale) : undefined };
}

function maskRectFrom(value: unknown): Rect {
  const data = dictionary(value);
  return { x: numberIn(data.x, -1e9, 1e9), y: numberIn(data.y, -1e9, 1e9),
    width: numberIn(data.width, 1e-8, 1e9), height: numberIn(data.height, 1e-8, 1e9) };
}

async function projectIdentity(value: unknown, version: number, manifest: ArrayBuffer) {
  if (version < 6) {
    if (!crypto.subtle) return newId();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', manifest));
    return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{64}|\d{1,10}-\d{1,10}-\d{1,10})$/.test(value)) {
    throw new Error('项目标识无效。');
  }
  return value;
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
  const manifestBytes = await blob.slice(8, assetsStart).arrayBuffer();
  const manifest = dictionary(JSON.parse(new TextDecoder().decode(manifestBytes)));
  const version = manifest.version;
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== 6) throw new Error('此项目版本暂不支持。');
  const projectId = await projectIdentity(manifest.projectId, version, manifestBytes);
  const frame = rectFrom(manifest.frame);
  if (!Array.isArray(manifest.layers) || manifest.layers.length > 256) throw new Error('项目中的图层清单无效。');

  function readAsset(value: unknown, expectedType?: string) {
    const asset = dictionary(value);
    const offset = numberIn(asset.offset, 0, blob.size - assetsStart);
    const size = numberIn(asset.size, 1, blob.size - assetsStart - offset);
    if (!Number.isInteger(offset) || !Number.isInteger(size)) throw new Error('图像资源位置无效。');
    const type = expectedType ? (asset.type === expectedType ? expectedType : '')
      : typeof asset.type === 'string' && /^image\/(?:png|jpeg|webp|avif|bmp|tiff|gif)$/.test(asset.type) ? asset.type : '';
    if ((expectedType || asset.type) && !type) throw new Error('项目资源格式无效。');
    return { offset, size, blob: blob.slice(assetsStart + offset, assetsStart + offset + size, type) };
  }

  const ids = new Set<string>();
  const sourceCache = new Map<string, Awaited<ReturnType<typeof loadSource>>>();
  const lookupCache = new Map<string, Cube>();
  const maskCache = new Map<string, Promise<MaskRaster>>();
  function readMaskRaster(value: unknown) {
    const data = dictionary(value);
    const width = numberIn(data.width, 1, 1024);
    const height = numberIn(data.height, 1, 1024);
    const asset = readAsset(data.data, MASK_ASSET_TYPE);
    if (!Number.isInteger(width) || !Number.isInteger(height) || asset.size !== width * height) throw new Error('蒙版的尺寸与像素数据不匹配。');
    const cacheKey = [asset.offset, width, height].join('/');
    const raster = maskCache.get(cacheKey) ?? asset.blob.arrayBuffer().then(bytes => ({ width, height, alpha: new Uint8Array(bytes) }));
    maskCache.set(cacheKey, raster);
    return raster;
  }
  const readMask = (value: unknown) => parseMask(value, version >= 6 ? maskRectFrom : rectFrom, version >= 4 ? readMaskRaster : undefined, version >= 6);
  const layers: Layer[] = [];
  for (const value of manifest.layers) {
    const data = dictionary(value);
    const id = fileText(data.id);
    if (ids.has(id)) throw new Error('图层标识重复。');
    ids.add(id);
    const base = { id, name: fileText(data.name), visible: fileFlag(data.visible), locked: fileFlag(data.locked),
      opacity: numberIn(data.opacity, 0, 1), blendMode: version >= 5 ? parseBlendMode(data.blendMode) : undefined };
    if (data.kind === 'adjustment') {
      let effect: AdjustmentEffect;
      if (version === 1) {
        effect = numericEffect('tone', dictionary(data.tone));
      } else {
        const stored = dictionary(data.effect);
        if (stored.type === 'colorLookup' && stored.cube != null) {
          const info = dictionary(stored.cube);
          const asset = readAsset(info.data, cubeAssetType);
          const key = JSON.stringify([asset.offset, asset.size, info.name, info.size, info.min, info.max]);
          if (asset.size > 65 ** 3 * 12) throw new Error('查找表资源过大。');
          const cube = lookupCache.get(key) ?? unpackCube(info, await asset.blob.arrayBuffer());
          lookupCache.set(key, cube);
          effect = { type: 'colorLookup', strength: numberIn(stored.strength, 0, 1), cube };
        } else {
          effect = parseAdjustment(stored);
        }
      }
      const mask = data.mask === null ? null : version >= 3 ? await readMask(data.mask) : rectFrom(data.mask);
      layers.push({ ...base, kind: 'adjustment', effect, mask, feather: numberIn(data.feather, 0, 500) });
      continue;
    }
    if (data.kind !== 'raster' || !Array.isArray(data.tiles)) throw new Error('图层类型无效。');
    const width = numberIn(data.width, 1, 8192);
    const height = numberIn(data.height, 1, 8192);
    checkImageSize(width, height);
    const placement = parsePlacement(data.placement, version >= 6);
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
    const mask = version >= 3 && data.mask != null ? await readMask(data.mask) : null;
    layers.push({ ...base, kind: 'raster', placement, surface, mask });
  }
  return { id: newId(), projectId, name: fileText(manifest.name), frame, layers };
}
