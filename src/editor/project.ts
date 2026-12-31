import { isSpatialFilter, numericEffect, parseAdjustment, type AdjustmentEffect } from './adjustments';
import { parseBlendMode } from './blend';
import { iccAssetType, readPrintProfile, type PrintSetup } from './color';
import { cubeAssetType, unpackCube, type Cube } from './cube';
import { type AdjustmentLayer, type GroupLayer, type Guide, type Layer, type PaintDocument, type RasterLayer, type TextLayer,
  MAX_GUIDES, newId, retainDocument } from './document';
import { readFileAsset, type FileAsset, type NativeFileAsset } from './file-stream';
import { readFill, type LayerFill } from './fill';
import { MAX_GENERATION_DIRECTION, type GenerationRecipe } from './generated-layer';
import { corners, maxLayerScale, minLayerScale, quadProjection, validMeshPlane, type Placement, type Quad, type Rect } from './geometry';
import { checkLayerTree, MAX_LAYER_DEPTH, MAX_LAYERS } from './layers';
import { clipMask, MAX_MASK_PROJECTIONS, MAX_SAVED_SELECTIONS, parseMask, type Mask, type MaskEdit, type MaskRaster, type MaskShape, type SavedSelection } from './mask';
import { parseMesh, unitRect } from './mesh';
import { checkPaths, maxPaths, readPathContours, type SavedPath } from './path';
import { parsePuppet } from './puppet';
import { checkPlans, MAX_PLANS, MAX_PLAN_LAYERS, REPAIR_SAMPLE_EDGE, REPAIR_SAMPLE_TYPE, type SavedPlan } from './plans';
import { checkImageSize, decodeImage, encodeCanvas, loadP3Source, loadSource, RasterSurface, TILE_SIZE, type ImageSource, type RasterTile } from './raster';
import { MAX_TEXT_LENGTH, type TextStyle } from './text';
import { dictionary, numberIn } from './validation';
import { P3_16, rgba16AssetType } from './wide-color';

const FILE_MAGIC = 0x504e5431;
const MAX_MANIFEST = 4 * 1024 * 1024;
export const MAX_FILE_BYTES = 512 * 1024 * 1024;
export const MAX_PROJECT_BYTES = 4 * 1024 * 1024 * 1024;
const MASK_ASSET_TYPE = 'application/x-paint-alpha-gray8';
const MASK16_ASSET_TYPE = 'application/x-paint-alpha-gray16';

interface Asset {
  offset: number;
  size: number;
  type: string;
}

type DiskMaskShape = Exclude<MaskShape, { kind: 'raster' | 'projected' | 'meshed' | 'coverage' }> | (Omit<Extract<MaskShape, { kind: 'raster' }>, 'raster'> & {
  raster: Pick<MaskRaster, 'width' | 'height'> & { data: Asset };
}) | (Omit<Extract<MaskShape, { kind: 'projected' }>, 'mask'> & { mask: DiskMask })
  | (Omit<Extract<MaskShape, { kind: 'meshed' }>, 'mask'> & { mask: DiskMask })
  | { kind: 'coverage'; mask: DiskMask };
type DiskMask = Omit<Mask, 'edits'> & { edits?: { mode: MaskEdit['mode']; shape: DiskMaskShape }[] };

type DiskSurface = { width: number; height: number; depth?: 16; source?: Asset; fill?: LayerFill; tiles: { key: number; image: Asset }[] };
type DiskRaster = Omit<RasterLayer, 'surface' | 'mask' | 'clipped' | 'smartObject'> & DiskSurface & {
  mask?: DiskMask | null; clipped?: DiskAdjustment[]; smartObjectId?: string;
};
type DiskEffect = Exclude<AdjustmentEffect, { type: 'colorLookup' }> | {
  type: 'colorLookup'; strength: number; cube: (Omit<Cube, 'entries'> & { data: Asset }) | null;
};
type DiskAdjustment = Omit<AdjustmentLayer, 'effect' | 'mask'> & { effect: DiskEffect; mask: DiskMask | null };
type DiskLayer = DiskRaster | DiskAdjustment
  | (Omit<TextLayer, 'clipped' | 'mask'> & { clipped?: DiskAdjustment[]; mask?: DiskMask | null })
  | (Omit<GroupLayer, 'children' | 'clipped' | 'mask'> & { children: DiskLayer[]; clipped?: DiskAdjustment[]; mask?: DiskMask | null });

type DiskPlan = Omit<SavedPlan, 'layers' | 'repairSource' | 'selection'> & {
  layers: DiskLayer[];
  repairSource?: { work: Rect; sample: Asset };
  selection?: DiskMask | null;
};

const encodedTiles = new WeakMap<RasterTile, { revision: number; data: Promise<Blob> }>();
const encodedMasks = new WeakMap<MaskRaster, Blob>();
const encodedLookups = new WeakMap<Cube, Blob>();
const encodedObjects = new WeakMap<PaintDocument, ReturnType<typeof encodeSnapshot>>();

function encodeTile(tile: RasterTile) {
  const cached = encodedTiles.get(tile);
  if (cached?.revision === tile.revision) return cached.data;
  const revision = tile.revision;
  const encoded = tile.kind === 'p3'
    ? new Response(new Blob([tile.pixels]).stream().pipeThrough(new CompressionStream('deflate'))).blob()
      .then(blob => new Blob([blob], { type: rgba16AssetType }))
    : encodeCanvas(tile.canvas);
  const data = encoded.catch(error => {
    if (encodedTiles.get(tile)?.data === data) encodedTiles.delete(tile);
    throw error;
  });
  encodedTiles.set(tile, { revision, data });
  return data;
}

async function decodeWideTile(blob: Blob, count: number) {
  const bytes = new Uint8Array(count * 2);
  const reader = blob.stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > bytes.length - offset) throw new Error('16 位区块解压后尺寸无效。');
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (offset !== bytes.length) throw new Error('16 位区块数据不完整。');
  return new Uint16Array(bytes.buffer);
}

export async function encodeProject(doc: PaintDocument) {
  const { prefix, assets } = await encodeProjectParts(doc);
  const parts = [prefix];
  for (const asset of assets) parts.push(await readFileAsset(asset));
  return new Blob(parts, { type: 'application/x-paint-project' });
}

export async function encodeProjectParts(doc: PaintDocument) {
  const snapshot = retainDocument(doc);
  try { return await encodeSnapshot(snapshot.doc); }
  finally { snapshot.release(); }
}

async function encodeSnapshot(doc: PaintDocument, allowObjects = true): Promise<{ prefix: Blob; assets: FileAsset[]; version: number }> {
  checkLayerTree(doc.layers);
  if (doc.plans) checkPlans(doc.layers, doc.plans);
  const assets: FileAsset[] = [];
  const offsets = new Map<FileAsset, Asset>();
  let size = 0;
  function add(asset: FileAsset): Asset {
    const existing = offsets.get(asset);
    if (existing) return existing;
    const result = { offset: size, size: asset.size, type: asset.type };
    size += asset.size;
    if (size > MAX_PROJECT_BYTES) throw new Error('项目超过 4 GiB。');
    assets.push(asset);
    offsets.set(asset, result);
    return result;
  }

  const objects = new Map<string, { document: PaintDocument; surface: RasterSurface }>();
  const lookups = new Map<Cube, Asset>();
  const maskAssets = new Map<MaskRaster, Asset>();
  let hasGroupOrTextMask = false;
  let hasWidePixels = false;
  let hasWideMask = false;
  let hasLargeMask = false;
  let hasSpatialFilter = false;
  let hasGeneratedLayer = false;
  let hasAdvancedTransform = false;
  let hasMesh = false;
  let hasPuppet = false;
  let hasFill = false;
  const paths = doc.paths?.length ? doc.paths : undefined;
  const pathIds = checkPaths(paths ?? []);
  if (doc.protectionPathId && !pathIds.has(doc.protectionPathId)) throw new Error('AI 保护路径已不存在。');
  let hasPaths = Boolean(paths);
  function encodeMask(mask: Mask | null | undefined, depth = 0): DiskMask | null {
    if (!mask) return null;
    return { ...mask, edits: mask.edits?.map(({ mode, shape }) => {
      hasPaths ||= shape.kind === 'path' || shape.kind === 'coverage';
      if (shape.kind === 'projected' || shape.kind === 'meshed' || shape.kind === 'coverage') {
        if (depth >= MAX_MASK_PROJECTIONS) throw new Error('蒙版变形嵌套过深。');
        hasAdvancedTransform ||= shape.kind === 'projected';
        hasMesh ||= shape.kind === 'meshed';
        hasPuppet ||= shape.kind === 'meshed' && Boolean(shape.from.puppet || shape.to.puppet);
        return { mode, shape: { ...shape, mask: encodeMask(shape.mask, depth + 1)! } };
      }
      if (shape.kind !== 'raster') return { mode, shape };
      const { width, height, alpha } = shape.raster;
      const wide = alpha instanceof Uint16Array;
      hasWideMask ||= wide;
      hasLargeMask ||= !wide && (width > 1024 || height > 1024);
      const blob = encodedMasks.get(shape.raster) ?? new Blob([alpha], { type: wide ? MASK16_ASSET_TYPE : MASK_ASSET_TYPE });
      encodedMasks.set(shape.raster, blob);
      const data = maskAssets.get(shape.raster) ?? add(blob);
      maskAssets.set(shape.raster, data);
      return { mode, shape: { ...shape, raster: { width, height, data } } };
    }) };
  }
  function encodeAdjustment(layer: AdjustmentLayer): DiskAdjustment {
    const mask = encodeMask(layer.mask);
    const effect = layer.effect;
    hasSpatialFilter ||= isSpatialFilter(effect.type);
    if (effect.type !== 'colorLookup') return { ...layer, mask, effect };
    let cube = null;
    if (effect.cube) {
      const { entries, ...metadata } = effect.cube;
      const blob = encodedLookups.get(effect.cube) ?? new Blob([entries], { type: cubeAssetType });
      encodedLookups.set(effect.cube, blob);
      const data = lookups.get(effect.cube) ?? add(blob);
      lookups.set(effect.cube, data);
      cube = { ...metadata, data };
    }
    return { ...layer, mask, effect: { ...effect, cube } };
  }
  async function encodeSurface(surface: RasterSurface): Promise<DiskSurface> {
    hasWidePixels ||= surface.wide;
    const { source: original, fill } = surface;
    if (fill && (original || surface.edits.size)) throw new Error('填充图层不能同时含像素数据。');
    hasFill ||= Boolean(fill);
    const source = original && add(original.kind === 'srgb' ? original.blob
      : original.nativeAsset ?? original.blob ?? await original.encodeFile());
    const tiles: DiskSurface['tiles'] = [];
    for (const [key, tile] of surface.edits) tiles.push({ key, image: add(await encodeTile(tile)) });
    return { width: surface.width, height: surface.height, depth: surface.wide ? 16 : undefined, source, fill, tiles };
  }
  async function encodeLayer(layer: Layer): Promise<DiskLayer> {
    if (layer.maskPathId && (!pathIds.has(layer.maskPathId) || !layer.mask)) throw new Error('图层蒙版的关联路径无效。');
    if (layer.kind !== 'adjustment' && layer.clipped?.some(clip => clip.maskPathId && (!pathIds.has(clip.maskPathId) || !clip.mask))) {
      throw new Error('剪贴图层的关联路径无效。');
    }
    if (layer.kind === 'adjustment') return encodeAdjustment(layer);
    const clipped = layer.clipped?.map(encodeAdjustment);
    const mask = encodeMask(layer.mask);
    if (layer.kind === 'text' || layer.kind === 'group') {
      hasGroupOrTextMask ||= Boolean(mask);
      return layer.kind === 'text' ? { ...layer, clipped, mask } : { ...layer, clipped, mask, children: await encodeStack(layer.children) };
    }
    const { surface, smartObject, ...metadata } = layer;
    hasAdvancedTransform ||= Boolean(layer.placement.perspective) || layer.placement.scaleY !== undefined;
    hasMesh ||= Boolean(layer.placement.mesh);
    hasPuppet ||= Boolean(layer.placement.puppet);
    hasGeneratedLayer ||= Boolean(layer.generation);
    if (smartObject) {
      if (!allowObjects || layer.generation) throw new Error('智能对象的内容结构无效。');
      const id = fileText(smartObject.projectId);
      const existing = objects.get(id);
      if (existing && (existing.document !== smartObject || existing.surface !== surface)) {
        throw new Error('智能对象的实例版本不一致。');
      }
      objects.set(id, { document: smartObject, surface });
      return { ...metadata, mask, clipped, smartObjectId: id, width: surface.width, height: surface.height,
        depth: surface.wide ? 16 : undefined, tiles: [] };
    }
    return { ...metadata, mask, clipped, ...await encodeSurface(surface) };
  }
  async function encodeStack(stack: Layer[]) {
    const layers: DiskLayer[] = [];
    for (const layer of stack) layers.push(await encodeLayer(layer));
    return layers;
  }

  const layers = await encodeStack(doc.layers);
  const plans: DiskPlan[] = [];
  for (const plan of doc.plans ?? []) {
    const { repairSource, selection, ...metadata } = plan;
    plans.push({ ...metadata, layers: await encodeStack(plan.layers), selection: encodeMask(selection), repairSource: repairSource && {
      work: repairSource.work, sample: add(repairSource.sample),
    } });
  }
  const smartObjects = [];
  for (const [id, object] of objects) {
    const cached = encodedObjects.get(object.document) ?? encodeSnapshot(object.document, false);
    encodedObjects.set(object.document, cached);
    const parts = await cached.catch(error => {
      if (encodedObjects.get(object.document) === cached) encodedObjects.delete(object.document);
      throw error;
    });
    hasFill ||= parts.version === 22;
    hasPaths ||= parts.version === 23;
    smartObjects.push({ id, prefix: add(parts.prefix), assets: parts.assets.map(add), preview: await encodeSurface(object.surface) });
  }
  const hasLayerTree = layers.some(layer => layer.kind === 'text' || layer.kind === 'group' || (layer.kind === 'raster' && layer.clipped?.length));
  const selections = doc.selections?.length ? doc.selections : undefined;
  if (selections) checkSelections(selections);
  const savedSelections = selections?.map(({ id, name, mask }) => ({ id, name, mask: encodeMask(mask) }));
  const activeSelection = encodeMask(doc.activeSelection);
  const guides = doc.guides?.length ? doc.guides : undefined;
  const printSetup = doc.printSetup && { ...doc.printSetup, profile: doc.printSetup.profile && {
    name: doc.printSetup.profile.name, data: add(doc.printSetup.profile.data),
  } };
  const hasStylePlans = plans.some(plan => plan.styleSource);
  const hasGenerationPlans = plans.some(plan => plan.generation);
  const version = hasPaths ? 23 : hasFill ? 22 : hasPuppet ? 21 : hasMesh ? 20 : hasAdvancedTransform ? 19 : guides ? 18 : activeSelection ? 17 : smartObjects.length ? 16 : hasGeneratedLayer || hasGenerationPlans ? 15 : hasSpatialFilter || hasLargeMask ? 14
    : hasStylePlans ? 13 : hasWideMask ? 12 : doc.workingSpace === P3_16 || hasWidePixels ? 11
    : printSetup ? 10 : hasGroupOrTextMask || selections ? 9 : plans.length ? 8 : hasLayerTree ? 7 : 6;
  const manifest = new TextEncoder().encode(JSON.stringify({ version, projectId: doc.projectId, name: doc.name,
    frame: doc.frame, layers, plans: plans.length ? plans : undefined,
    artworkRevision: hasStylePlans || hasGenerationPlans ? fileText(doc.artworkRevision) : undefined,
    selections: savedSelections, activeSelection: activeSelection ?? undefined, guides, printSetup, smartObjects: smartObjects.length ? smartObjects : undefined,
    paths, protectionPathId: doc.protectionPathId,
    workingSpace: version >= 11 ? doc.workingSpace ?? 'srgb-8' : undefined }));
  if (manifest.length > MAX_MANIFEST || size + manifest.length + 8 > MAX_PROJECT_BYTES) {
    throw new Error('项目超过可保存的大小。');
  }
  const header = new ArrayBuffer(8);
  const view = new DataView(header);
  view.setUint32(0, FILE_MAGIC);
  view.setUint32(4, manifest.length, true);
  return { prefix: new Blob([header, manifest]), assets, version };
}

function fileText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 240) throw new Error('文件中的名称无效。');
  return value;
}

function readGenerationRecipe(value: unknown): GenerationRecipe {
  const data = dictionary(value);
  const source = dictionary(data.source);
  const { direction } = data;
  if (typeof direction !== 'string' || !direction.trim() || direction.length > MAX_GENERATION_DIRECTION) throw new Error('生成图层的描述无效。');
  if (source.kind === 'composite') return { direction, source: { kind: 'composite' } };
  if (source.kind === 'layer') return { direction, source: { kind: 'layer', layerId: fileText(source.layerId) } };
  throw new Error('生成图层的来源无效。');
}

function checkSelections(selections: SavedSelection[]) {
  if (selections.length > MAX_SAVED_SELECTIONS || new Set(selections.map(selection => selection.id)).size !== selections.length) {
    throw new Error('保存的选区清单无效。');
  }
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

function parsePlacement(value: unknown, version: number): Placement {
  const data = dictionary(value);
  const turn = numberIn(data.turn, 0, 3);
  if (!Number.isInteger(turn)) throw new Error('图层旋转值无效。');
  let perspective: Quad | undefined;
  if (version >= 19 && data.perspective !== undefined) {
    if (!Array.isArray(data.perspective) || data.perspective.length !== 4) throw new Error('图层透视角点无效。');
    perspective = data.perspective.map(value => {
      const point = dictionary(value);
      return { x: numberIn(point.x, -8, 8), y: numberIn(point.y, -8, 8) };
    }) as Quad;
    if (!quadProjection(perspective)) throw new Error('图层透视角点无效。');
  }
  const mesh = version >= 20 && data.mesh !== undefined ? parseMesh(data.mesh) : undefined;
  const puppet = version >= 21 && data.puppet !== undefined ? parsePuppet(data.puppet) : undefined;
  if ((mesh || puppet) && !validMeshPlane({ quad: perspective ?? corners(unitRect), mesh, puppet })) throw new Error('变形与透视边界冲突。');
  return { x: numberIn(data.x, -1e7, 1e7), y: numberIn(data.y, -1e7, 1e7), turn,
    flipX: fileFlag(data.flipX), flipY: fileFlag(data.flipY),
    angle: version >= 6 && data.angle !== undefined ? numberIn(data.angle, -180, 180) : undefined,
    scale: version >= 6 && data.scale !== undefined ? numberIn(data.scale, minLayerScale, maxLayerScale) : undefined,
    scaleY: version >= 19 && data.scaleY !== undefined ? numberIn(data.scaleY, minLayerScale, maxLayerScale) : undefined, perspective, mesh, puppet };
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

function textStyle(value: unknown): TextStyle {
  const { content, family, size, color, bold, align } = dictionary(value);
  if (typeof content !== 'string' || content.length > MAX_TEXT_LENGTH || typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)
    || (family !== 'sans-serif' && family !== 'serif' && family !== 'monospace') || (align !== 'left' && align !== 'center' && align !== 'right')) {
    throw new Error('文字图层属性无效。');
  }
  return { content, family, size: numberIn(size, 8, 512), color, bold: fileFlag(bold), align };
}

export async function isProject(blob: Blob) {
  if (blob.size < 4) return false;
  return new DataView(await blob.slice(0, 4).arrayBuffer()).getUint32(0) === FILE_MAGIC;
}

export interface ProjectSource {
  size: number;
  slice(start: number, end: number, type?: string): Blob | Promise<Blob>;
  asset?(start: number, end: number, type: string): NativeFileAsset | undefined;
}

export function decodeProject(sourceFile: ProjectSource): Promise<PaintDocument> {
  return decodeProjectFile(sourceFile, true);
}

async function decodeProjectFile(sourceFile: ProjectSource, allowObjects: boolean): Promise<PaintDocument> {
  if (sourceFile.size < 8 || sourceFile.size > MAX_PROJECT_BYTES) throw new Error('无法识别 Paint 项目。');
  const header = new DataView(await (await sourceFile.slice(0, 8)).arrayBuffer());
  if (header.getUint32(0) !== FILE_MAGIC) throw new Error('无法识别 Paint 项目。');
  const manifestSize = header.getUint32(4, true);
  const assetsStart = 8 + manifestSize;
  if (manifestSize > MAX_MANIFEST || assetsStart > sourceFile.size) throw new Error('项目清单大小无效。');
  const manifestBytes = await (await sourceFile.slice(8, assetsStart)).arrayBuffer();
  const manifest = dictionary(JSON.parse(new TextDecoder().decode(manifestBytes)));
  const fileVersion = manifest.version;
  if (typeof fileVersion !== 'number' || !Number.isInteger(fileVersion) || fileVersion < 1 || fileVersion > 23) {
    throw new Error('此项目版本暂不支持。');
  }
  const version = fileVersion;
  if (!allowObjects && (version === 16 || manifest.smartObjects !== undefined)) throw new Error('智能对象的内容结构无效。');
  if (version >= 11 && manifest.workingSpace !== P3_16 && manifest.workingSpace !== 'srgb-8') throw new Error('项目的色彩工作空间无效。');
  const workingSpace = version >= 11 && manifest.workingSpace === P3_16 ? P3_16 : undefined;
  const projectId = await projectIdentity(manifest.projectId, version, manifestBytes);
  const artworkRevision = version === 13 || (version >= 14 && manifest.artworkRevision !== undefined)
    ? fileText(manifest.artworkRevision) : undefined;
  const frame = rectFrom(manifest.frame);
  let paths: SavedPath[] | undefined;
  if (version >= 23 && manifest.paths !== undefined) {
    if (!Array.isArray(manifest.paths) || manifest.paths.length > maxPaths) throw new Error('项目路径清单无效。');
    paths = manifest.paths.map(value => {
      const data = dictionary(value);
      return { id: fileText(data.id), name: fileText(data.name), contours: readPathContours(data.contours) };
    });
  }
  const pathIds = checkPaths(paths ?? []);
  const protectionPathId = version >= 23 && manifest.protectionPathId !== undefined ? fileText(manifest.protectionPathId) : undefined;
  if (protectionPathId && !pathIds.has(protectionPathId)) throw new Error('AI 保护路径已不存在。');

  function readAsset(value: unknown, expectedType?: string) {
    const asset = dictionary(value);
    const offset = numberIn(asset.offset, 0, sourceFile.size - assetsStart);
    const size = numberIn(asset.size, 1, sourceFile.size - assetsStart - offset);
    if (!Number.isInteger(offset) || !Number.isInteger(size)) throw new Error('图像资源位置无效。');
    const type = expectedType ? (asset.type === expectedType ? expectedType : '')
      : typeof asset.type === 'string' && /^image\/(?:png|jpeg|webp|avif|bmp|tiff|gif)$/.test(asset.type) ? asset.type : '';
    if ((expectedType || asset.type) && !type) throw new Error('项目资源格式无效。');
    const start = assetsStart + offset;
    const native = sourceFile.asset?.(start, start + size, type);
    return { offset, size, native, blob: async () => native ? readFileAsset(native) : sourceFile.slice(start, start + size, type) };
  }

  async function decodeObjectDocument(prefix: unknown, references: unknown) {
    if (!Array.isArray(references)) throw new Error('智能对象的资源清单无效。');
    const header = await readAsset(prefix).blob();
    const assets = new Map<number, ReturnType<typeof readAsset>>();
    let size = header.size;
    for (const reference of references) {
      const { type } = dictionary(reference);
      const expected = type === MASK_ASSET_TYPE || type === MASK16_ASSET_TYPE || type === iccAssetType
        || type === cubeAssetType || type === rgba16AssetType || type === REPAIR_SAMPLE_TYPE ? type : undefined;
      const part = readAsset(reference, expected);
      assets.set(size, part);
      size += part.size;
      if (size > MAX_PROJECT_BYTES) throw new Error('智能对象的资源过大。');
    }
    return decodeProjectFile({
      size,
      slice(start, end, type) {
        if (end <= header.size) return header.slice(start, end, type);
        const part = assets.get(start);
        if (!part || part.size !== end - start) throw new Error('智能对象的图像资源位置无效。');
        return part.blob();
      },
      asset(start, end, type) {
        const part = assets.get(start);
        return part?.native && part.size === end - start ? { ...part.native, type } : undefined;
      },
    }, false);
  }

  const ids = new Set<string>();
  let layerLimit = MAX_LAYERS;
  const sourceCache = new Map<string, ImageSource>();
  const lookupCache = new Map<string, Cube>();
  const maskCache = new Map<string, Promise<MaskRaster>>();
  const objects = new Map<string, Record<string, unknown>>();
  const decodedObjects = new Map<string, { smartObject: PaintDocument; surface: RasterSurface }>();
  if (version === 16 || (version >= 17 && manifest.smartObjects !== undefined)) {
    if (!Array.isArray(manifest.smartObjects) || !manifest.smartObjects.length || manifest.smartObjects.length > MAX_LAYERS * 2) {
      throw new Error('智能对象清单无效。');
    }
    for (const value of manifest.smartObjects) {
      const data = dictionary(value);
      const id = fileText(data.id);
      if (objects.has(id)) throw new Error('智能对象标识重复。');
      objects.set(id, data);
    }
  }
  function readMaskRaster(value: unknown) {
    const data = dictionary(value);
    const wide = version >= 12 && dictionary(data.data).type === MASK16_ASSET_TYPE;
    const limit = wide || version >= 14 ? 8192 : 1024;
    const width = numberIn(data.width, 1, limit);
    const height = numberIn(data.height, 1, limit);
    checkImageSize(width, height);
    const asset = readAsset(data.data, wide ? MASK16_ASSET_TYPE : MASK_ASSET_TYPE);
    if (asset.size !== width * height * (wide ? 2 : 1)) throw new Error('蒙版的尺寸与像素数据不匹配。');
    const cacheKey = [asset.offset, width, height, wide].join('/');
    const raster = maskCache.get(cacheKey) ?? asset.blob().then(async blob => {
      const bytes = await blob.arrayBuffer();
      const raster = { width, height, alpha: wide ? new Uint16Array(bytes) : new Uint8Array(bytes) };
      encodedMasks.set(raster, blob);
      return raster;
    });
    maskCache.set(cacheKey, raster);
    return raster;
  }
  const readMask = (value: unknown) => parseMask(value, version >= 6 ? maskRectFrom : rectFrom, version >= 4 ? readMaskRaster : undefined,
    version);
  async function decodeSurface(data: Record<string, unknown>) {
    const width = numberIn(data.width, 1, 8192);
    const height = numberIn(data.height, 1, 8192);
    checkImageSize(width, height);
    if (data.depth !== undefined && (version < 11 || data.depth !== 16)) throw new Error('图层像素位深无效。');
    const wide = data.depth === 16;
    const fill = version >= 22 && data.fill !== undefined ? readFill(data.fill) : undefined;
    if (fill && (data.source !== undefined || !Array.isArray(data.tiles) || data.tiles.length)) {
      throw new Error('填充图层不能同时含像素数据。');
    }
    let source;
    if (data.source) {
      const asset = readAsset(data.source);
      const cacheKey = [asset.offset, asset.size, wide].join('/');
      source = sourceCache.get(cacheKey);
      if (!source) source = await (wide ? loadP3Source(asset.native ?? await asset.blob()) : loadSource(await asset.blob()));
      sourceCache.set(cacheKey, source);
      if (source.width !== width || source.height !== height) throw new Error('原图尺寸与图层不匹配。');
    }
    const surface = new RasterSurface(width, height, source, wide, fill);
    const maxTiles = surface.columns * Math.ceil(height / TILE_SIZE);
    if (!Array.isArray(data.tiles) || data.tiles.length > maxTiles) throw new Error('像素区块数无效。');
    for (const record of data.tiles) {
      const tile = dictionary(record);
      const key = numberIn(tile.key, 0, maxTiles - 1);
      if (!Number.isInteger(key) || surface.edits.has(key)) throw new Error('像素区块索引无效。');
      const target = surface.editableTile(key);
      const blob = await readAsset(tile.image, target.kind === 'p3' ? rgba16AssetType : undefined).blob();
      if (target.kind === 'p3') target.pixels.set(await decodeWideTile(blob, target.pixels.length));
      else {
        const bitmap = await decodeImage(blob);
        if (bitmap.naturalWidth !== target.rect.width || bitmap.naturalHeight !== target.rect.height) throw new Error('像素区块尺寸无效。');
        target.ctx.clearRect(0, 0, target.rect.width, target.rect.height);
        target.ctx.drawImage(bitmap, 0, 0);
      }
      if (!(sourceFile instanceof Blob)) encodedTiles.set(target, { revision: target.revision, data: Promise.resolve(blob) });
    }
    return surface;
  }

  async function readSmartObject(id: string) {
    const cached = decodedObjects.get(id);
    if (cached) return cached;
    const data = objects.get(id);
    if (!data) throw new Error('缺少智能对象的原件。');
    const smartObject = await decodeObjectDocument(data.prefix, data.assets);
    const surface = await decodeSurface(dictionary(data.preview));
    if (surface.fill || smartObject.projectId !== id || surface.width !== smartObject.frame.width || surface.height !== smartObject.frame.height
      || surface.wide !== (smartObject.workingSpace === P3_16)) throw new Error('智能对象的预览与原件不匹配。');
    const result = { smartObject, surface };
    decodedObjects.set(id, result);
    return result;
  }
  async function decodeLayer(value: unknown, depth: number, onlyAdjustment = false): Promise<Layer> {
    const data = dictionary(value);
    const id = fileText(data.id);
    if (ids.has(id)) throw new Error('图层标识重复。');
    if (ids.size >= layerLimit) throw new Error('项目中的图层数量超出上限。');
    ids.add(id);
    const maskPathId = version >= 23 && data.maskPathId !== undefined ? fileText(data.maskPathId) : undefined;
    if (maskPathId && (!pathIds.has(maskPathId) || data.mask == null)) throw new Error('图层蒙版的关联路径无效。');
    const base = { id, name: fileText(data.name), visible: fileFlag(data.visible), locked: fileFlag(data.locked),
      opacity: numberIn(data.opacity, 0, 1), blendMode: version >= 5 ? parseBlendMode(data.blendMode) : undefined, maskPathId };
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
          let cube = lookupCache.get(key);
          if (!cube) {
            const blob = await asset.blob();
            cube = unpackCube(info, await blob.arrayBuffer());
            lookupCache.set(key, cube);
            encodedLookups.set(cube, blob);
          }
          effect = { type: 'colorLookup', strength: numberIn(stored.strength, 0, 1), cube };
        } else {
          effect = parseAdjustment(stored);
        }
      }
      const mask = data.mask === null ? null : version >= 3 ? await readMask(data.mask) : rectFrom(data.mask);
      return { ...base, kind: 'adjustment', effect, mask, feather: numberIn(data.feather, 0, 500) };
    }
    if (onlyAdjustment) throw new Error('剪贴项必须是调整图层。');
    let clipped: AdjustmentLayer[] | undefined;
    if (version >= 7 && data.clipped !== undefined) {
      if (!Array.isArray(data.clipped) || data.clipped.length > MAX_LAYERS) throw new Error('剪贴调整清单无效。');
      clipped = [];
      for (const item of data.clipped) clipped.push(await decodeLayer(item, depth, true) as AdjustmentLayer);
    }
    if (version >= 7 && data.kind === 'group') {
      if (data.isolation !== 'isolate' && data.isolation !== 'auto') throw new Error('图层组混合方式无效。');
      const mask = version >= 9 && data.mask != null ? await readMask(data.mask) : null;
      return { ...base, kind: 'group', isolation: data.isolation, clipped, mask, children: await decodeStack(data.children, depth + 1) };
    }
    if (version >= 7 && data.kind === 'text') {
      const origin = dictionary(data.origin);
      const turn = numberIn(data.turn, 0, 3);
      if (!Number.isInteger(turn)) throw new Error('文字旋转值无效。');
      const mask = version >= 9 && data.mask != null ? await readMask(data.mask) : null;
      return { ...base, kind: 'text', origin: { x: numberIn(origin.x, -1e7, 1e7), y: numberIn(origin.y, -1e7, 1e7) },
        turn, style: textStyle(data.style), clipped, mask };
    }
    if (data.kind !== 'raster' || !Array.isArray(data.tiles)) throw new Error('图层类型无效。');
    const placement = parsePlacement(data.placement, version);
    const mask = version >= 3 && data.mask != null ? await readMask(data.mask) : null;
    const generation = version >= 15 && data.generation !== undefined ? readGenerationRecipe(data.generation) : undefined;
    if (version >= 16 && data.smartObjectId !== undefined) {
      if (generation || data.source || data.fill !== undefined || data.tiles.length) throw new Error('智能对象的实例记录无效。');
      const object = await readSmartObject(fileText(data.smartObjectId));
      if (data.width !== object.surface.width || data.height !== object.surface.height
        || data.depth !== (object.surface.wide ? 16 : undefined)) throw new Error('智能对象的实例尺寸与位深无效。');
      return { ...base, kind: 'raster', placement, mask, clipped, ...object };
    }
    const surface = await decodeSurface(data);
    if (surface.fill && generation) throw new Error('生成图层不能含填充参数。');
    return { ...base, kind: 'raster', placement, surface, mask, clipped, generation };
  }
  async function decodeStack(value: unknown, depth: number) {
    if (depth > MAX_LAYER_DEPTH || !Array.isArray(value) || value.length > MAX_LAYERS) throw new Error('项目中的图层清单无效。');
    const layers: Layer[] = [];
    for (const layer of value) layers.push(await decodeLayer(layer, depth));
    return layers;
  }
  const layers = await decodeStack(manifest.layers, 0);
  let plans: SavedPlan[] | undefined;
  if (version === 8 || (version >= 9 && manifest.plans !== undefined)) {
    layerLimit = ids.size + MAX_LAYERS;
    if (!Array.isArray(manifest.plans) || manifest.plans.length > MAX_PLANS) throw new Error('项目方案清单无效。');
    plans = [];
    for (const value of manifest.plans) {
      const data = dictionary(value);
      if (!Array.isArray(data.layers) || data.layers.length > MAX_PLAN_LAYERS || !Array.isArray(data.selected)
        || data.selected.length > MAX_PLAN_LAYERS || !Array.isArray(data.adopted) || data.adopted.length > MAX_PLAN_LAYERS) {
        throw new Error('方案图层清单无效。');
      }
      const optionalId = (id: unknown) => id === undefined ? undefined : fileText(id);
      const generationData = version >= 15 && data.generation !== undefined ? dictionary(data.generation) : undefined;
      const generation = generationData && { artworkRevision: fileText(generationData.artworkRevision), targetId: optionalId(generationData.targetId) };
      const asset = data.asset;
      if (asset !== undefined && asset !== 'cutout' && asset !== 'image' && asset !== 'backgroundRemaining') throw new Error('生成素材的类型无效。');
      let repairSource;
      if (data.repairSource !== undefined) {
        const repair = dictionary(data.repairSource);
        const work = maskRectFrom(repair.work);
        const sample = await readAsset(repair.sample, REPAIR_SAMPLE_TYPE).blob();
        if (work.width !== work.height || work.width < 96 || work.width > 13_517 || sample.size !== REPAIR_SAMPLE_EDGE ** 2 * 4) {
          throw new Error('本地修复的参照像素无效。');
        }
        repairSource = { work, sample };
      }
      plans.push({ id: fileText(data.id), name: fileText(data.name), frame: rectFrom(data.frame), layers: await decodeStack(data.layers, 0),
        selected: data.selected.map(fileText), activeLayerId: optionalId(data.activeLayerId), turnId: optionalId(data.turnId),
        styleSource: version >= 13 ? optionalId(data.styleSource) : undefined, asset, generation,
        clipTargetId: optionalId(data.clipTargetId), repairSource, selection: data.selection != null ? await readMask(data.selection) ?? undefined : undefined,
        adopted: data.adopted.map(value => {
          const record = dictionary(value);
          return { candidateId: fileText(record.candidateId), layerId: fileText(record.layerId) };
        }) });
    }
    if (!artworkRevision && plans.some(plan => plan.styleSource || plan.generation)) throw new Error('生成方案缺少画布版本。');
    checkPlans(layers, plans);
  }
  let selections: SavedSelection[] | undefined;
  if (version >= 9 && manifest.selections !== undefined) {
    if (!Array.isArray(manifest.selections) || manifest.selections.length > MAX_SAVED_SELECTIONS) throw new Error('保存的选区清单无效。');
    selections = [];
    for (const value of manifest.selections) {
      const data = dictionary(value);
      selections.push({ id: fileText(data.id), name: fileText(data.name), mask: await readMask(data.mask) });
    }
    checkSelections(selections);
  }
  let printSetup: PrintSetup | undefined;
  if (version >= 10 && manifest.printSetup !== undefined) {
    const data = dictionary(manifest.printSetup);
    if (data.intent !== 'relative' && data.intent !== 'perceptual') throw new Error('打样转换意图无效。');
    const stored = data.profile === null ? null : dictionary(data.profile);
    const profile = stored && await readPrintProfile(fileText(stored.name), await readAsset(stored.data, iccAssetType).blob());
    printSetup = { intent: data.intent, paper: fileFlag(data.paper), profile };
  }
  const activeSelection = version >= 17 && manifest.activeSelection != null ? clipMask(await readMask(manifest.activeSelection), frame) ?? undefined : undefined;
  let guides: Guide[] | undefined;
  if (version >= 18 && manifest.guides !== undefined) {
    if (!Array.isArray(manifest.guides) || manifest.guides.length > MAX_GUIDES) throw new Error('参考线清单无效。');
    guides = manifest.guides.map(value => {
      const entry = dictionary(value);
      if (entry.axis !== 'x' && entry.axis !== 'y') throw new Error('参考线方向无效。');
      return { id: fileText(entry.id), axis: entry.axis, position: numberIn(entry.position, -1e8, 1e8) };
    });
    if (new Set(guides.map(guide => guide.id)).size !== guides.length) throw new Error('参考线标识重复。');
  }
  return { id: newId(), projectId, artworkRevision, name: fileText(manifest.name), frame, layers, plans, selections, activeSelection,
    paths, protectionPathId, guides, printSetup, workingSpace };
}
