import { BlobReader, BlobWriter, TextReader, TextWriter, ZipReader, ZipWriter, type FileEntry } from '@zip.js/zip.js';
import { type BlendMode } from './blend';
import { group, newId, pixels, type Layer, type PaintDocument } from './document';
import { clamp, type Rect } from './geometry';
import { planLayeredExport, type ExchangeLayer } from './layered-export';
import { MAX_LAYER_DEPTH, MAX_LAYERS } from './layers';
import { MAX_FILE_BYTES } from './project';
import { checkImageSize, encodeCanvas, loadSource, makeCanvas, type ImageSource } from './raster';
import { CanvasRenderer, exportRegion, exportThumbnail } from './renderer';

export const openRasterMime = 'image/openraster';
const maxStackBytes = 1024 * 1024;
const operations: Record<BlendMode, string> = {
  normal: 'svg:src-over', multiply: 'svg:multiply', screen: 'svg:screen', overlay: 'svg:overlay',
  softLight: 'svg:soft-light', darken: 'svg:darken', lighten: 'svg:lighten',
};
const blendModes = new Map(Object.entries(operations).map(([mode, operation]) => [operation, mode as BlendMode]));

function attributes(node: Element, layer: Pick<ExchangeLayer, 'name' | 'visible' | 'opacity' | 'blendMode'>) {
  node.setAttribute('name', layer.name);
  node.setAttribute('visibility', layer.visible ? 'visible' : 'hidden');
  node.setAttribute('opacity', String(layer.opacity));
  node.setAttribute('composite-op', operations[layer.blendMode ?? 'normal']);
}

export async function encodeOpenRaster(doc: PaintDocument): Promise<Blob> {
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  const archive = new ZipWriter(new BlobWriter(openRasterMime), { useWebWorkers: false, level: 0, dataDescriptor: false });
  const xml = document.implementation.createDocument(null, 'image');
  const image = xml.documentElement;
  image.setAttribute('version', '0.0.6');
  image.setAttribute('name', doc.name);
  image.setAttribute('w', String(doc.frame.width));
  image.setAttribute('h', String(doc.frame.height));
  const stack = image.appendChild(xml.createElement('stack'));
  const images = new WeakMap<Blob, string>();
  const normalized = new WeakMap<ImageSource, Promise<Blob>>();
  let imageCount = 0;
  let bytes = 0;
  let transparent: Promise<Blob> | undefined;

  async function addImage(path: string, blob: Blob) {
    bytes += blob.size;
    if (bytes > MAX_FILE_BYTES) throw new Error('OpenRaster 文件超过 512 MB。');
    await archive.add(path, new BlobReader(blob));
  }

  async function writeImage(parent: Element, layer: Pick<ExchangeLayer, 'name' | 'visible' | 'opacity' | 'blendMode'>, frame: Rect, blob: Blob) {
    let path = images.get(blob);
    if (!path) {
      path = 'data/layer' + ++imageCount + '.png';
      await addImage(path, blob);
      images.set(blob, path);
    }
    const node = parent.appendChild(xml.createElement('layer'));
    attributes(node, layer);
    node.setAttribute('src', path);
    node.setAttribute('x', String(frame.x - doc.frame.x));
    node.setAttribute('y', String(frame.y - doc.frame.y));
  }

  function writeGroup(parent: Element, layer: Pick<ExchangeLayer, 'name' | 'visible' | 'opacity' | 'blendMode'>, isolation: 'isolate' | 'auto') {
    const node = parent.appendChild(xml.createElement('stack'));
    attributes(node, layer);
    node.setAttribute('isolation', isolation);
    return node;
  }

  async function writeStack(parent: Element, layers: ExchangeLayer[]) {
    for (const layer of layers) {
      if (layer.kind === 'group') {
        await writeStack(writeGroup(parent, layer, layer.isolation), layer.children);
      } else {
        const original = layer.original?.kind === 'srgb' ? layer.original : undefined;
        const baked = original && (normalized.get(original) ?? encodeCanvas(original.image));
        if (original && baked) normalized.set(original, baked);
        const blob = baked ? await baked : layer.render.length
          ? await exportRegion({ ...doc, layers: layer.render }, layer.frame, renderer)
          : await (transparent ??= encodeCanvas(makeCanvas(1, 1)));
        await writeImage(parent, layer, layer.frame, blob);
      }
    }
  }

  try {
    await archive.add('mimetype', new TextReader(openRasterMime));
    await writeStack(stack, planLayeredExport(doc.layers, doc.frame, 'ora'));
    await archive.add('stack.xml', new TextReader(new XMLSerializer().serializeToString(xml)));
    await addImage('mergedimage.png', await exportRegion(doc, doc.frame, renderer));
    await addImage('Thumbnails/thumbnail.png', await exportThumbnail(doc, renderer));
    const output = await archive.close();
    if (output.size > MAX_FILE_BYTES) throw new Error('OpenRaster 文件超过 512 MB。');
    return output;
  } catch (error) {
    await archive.close().catch(() => undefined);
    throw error;
  } finally {
    renderer.dispose();
  }
}

function integerAttribute(node: Element, key: string, fallback?: number) {
  const raw = node.getAttribute(key);
  if (raw === null && fallback !== undefined) return fallback;
  if (raw === null || !/^[+-]?\d+$/.test(raw)) throw new Error('OpenRaster 中的像素尺寸或位置无效。');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || Math.abs(value) > 1e7) throw new Error('OpenRaster 中的像素尺寸或位置超出范围。');
  return value;
}

function checkPng(bytes: ArrayBuffer) {
  if (bytes.byteLength < 24) throw new Error('OpenRaster 图层没有有效的 PNG 数据。');
  const header = new DataView(bytes);
  if (header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a || header.getUint32(12) !== 0x49484452) {
    throw new Error('OpenRaster 图层没有有效的 PNG 数据。');
  }
  checkImageSize(header.getUint32(16), header.getUint32(20));
}

export async function decodeOpenRaster(blob: Blob, name: string): Promise<{ doc: PaintDocument; warnings: string[] }> {
  if (blob.size > MAX_FILE_BYTES) throw new Error('OpenRaster 文件超过 512 MB。');
  const archive = new ZipReader(new BlobReader(blob), { useWebWorkers: false, checkCrc32: true, checkOverlappingEntry: true });
  try {
    const files = new Map<string, FileEntry>();
    let entries = 0;
    for await (const entry of archive.getEntriesGenerator()) {
      if (++entries > 4096) throw new Error('OpenRaster 文件的归档项目过多。');
      if (entry.directory) continue;
      if (files.has(entry.filename)) throw new Error('OpenRaster 文件有重复的归档路径。');
      files.set(entry.filename, entry);
    }
    function entry(path: string, limit: number) {
      const file = files.get(path);
      if (!file || file.encrypted || (file.compressionMethod !== 0 && file.compressionMethod !== 8) ||
          file.uncompressedSize < 1 || file.uncompressedSize > limit) {
        throw new Error('无法读取 OpenRaster 资源 ' + path);
      }
      return file;
    }
    const mime = await entry('mimetype', 128).getData(new TextWriter());
    if (mime !== openRasterMime) throw new Error('这不是 OpenRaster 文件。');
    const markup = await entry('stack.xml', maxStackBytes).getData(new TextWriter());
    if (/<!DOCTYPE|<!ENTITY/i.test(markup)) throw new Error('OpenRaster 图层清单含无效声明。');
    const image = new DOMParser().parseFromString(markup, 'application/xml').documentElement;
    const root = image.firstElementChild;
    if (image.tagName !== 'image' || root?.tagName !== 'stack') throw new Error('OpenRaster 图层清单无效。');
    const frame = { x: 0, y: 0, width: integerAttribute(image, 'w'), height: integerAttribute(image, 'h') };
    checkImageSize(frame.width, frame.height);
    const warnings = new Set<string>();
    const sources = new Map<string, ImageSource>();
    let count = 0;
    let decodedBytes = 0;

    async function load(path: string) {
      if (!/^[^/\\\0]+(?:\/[^/\\\0]+)*\.png$/i.test(path) || path.split('/').some(part => part === '.' || part === '..')) {
        throw new Error('此 OpenRaster 图层使用了不支持的图像资源。');
      }
      const existing = sources.get(path);
      if (existing) return existing;
      const file = entry(path, MAX_FILE_BYTES - decodedBytes);
      decodedBytes += file.uncompressedSize;
      const data = await file.getData(new BlobWriter('image/png'));
      checkPng(await data.slice(0, 24).arrayBuffer());
      const source = await loadSource(data);
      sources.set(path, source);
      return source;
    }

    async function readStack(node: Element, depth: number): Promise<Layer[]> {
      if (depth > MAX_LAYER_DEPTH) throw new Error('OpenRaster 图层组嵌套过深。');
      const result: Layer[] = [];
      for (const child of Array.from(node.children).reverse()) {
        if (child.tagName !== 'stack' && child.tagName !== 'layer') {
          warnings.add('部分 OpenRaster 元素未导入');
          continue;
        }
        if (++count > MAX_LAYERS) throw new Error('OpenRaster 图层数量超出上限。');
        const layerName = (child.getAttribute('name')?.trim() || '图层').slice(0, 200);
        const opacity = Number(child.getAttribute('opacity') ?? 1);
        if (!Number.isFinite(opacity)) throw new Error('OpenRaster 图层不透明度无效。');
        const operation = child.getAttribute('composite-op') ?? operations.normal;
        const blendMode = blendModes.get(operation);
        if (!blendMode) warnings.add('部分混合模式已按正常处理');
        const common = { visible: child.getAttribute('visibility') !== 'hidden', opacity: clamp(opacity, 0, 1), blendMode };
        if (child.tagName === 'stack') {
          result.push({ ...group(layerName, await readStack(child, depth + 1), child.getAttribute('isolation') === 'auto' ? 'auto' : 'isolate'), ...common });
        } else {
          const layer = pixels(layerName, frame, await load(child.getAttribute('src') ?? ''));
          result.push({ ...layer, ...common, placement: { ...layer.placement, x: integerAttribute(child, 'x', 0), y: integerAttribute(child, 'y', 0) } });
        }
      }
      return result;
    }

    const layers = await readStack(root, 0);
    const id = newId();
    return { doc: { id, projectId: id, name: (image.getAttribute('name')?.trim() || name).slice(0, 200), frame, layers }, warnings: [...warnings] };
  } finally {
    await archive.close();
  }
}
