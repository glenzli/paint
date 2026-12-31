import {
  getCompositeCanvas, getCompositeImageData, getLayerCanvas, getLayerImageData, getLayerMaskCanvas,
  getLayerMaskImageData, readPsd,
  type BlendMode as PhotoshopBlend, type ColorMode, type Layer as PhotoshopLayer, type LayerMaskData, type PixelData, type Psd,
} from 'ag-psd';
import { isTauri } from '@tauri-apps/api/core';
import { type BlendMode } from './blend';
import { colorAvailable, displayP3Profile } from './color';
import { group, layerMask, newId, pixels, retainDocument, type Layer, type PaintDocument } from './document';
import { blobByteSource, type ByteSource, type stagedFileStream } from './file-stream';
import { clamp, intersection, pixelRect, type Point, type Rect } from './geometry';
import { planLayeredExport, type ExchangeLayer } from './layered-export';
import { MAX_LAYER_DEPTH, MAX_LAYERS } from './layers';
import { rasterMask, rasterMask16, rasterMask16ForExport, type Mask, type MaskRaster, type MaskShape } from './mask';
import { encodeProfiledRgba16 } from './png16';
import { readPsbComposite, readPsbPlane } from './photoshop-planes';
import { readLargePsb } from './photoshop-range';
import { PhotoshopWriter, type WriteLayer, type WriteDocument } from './photoshop-writer';
import { MAX_FILE_BYTES } from './project';
import { checkImageSize, context2D, encodeCanvas, loadP3Source, loadSource, makeCanvas, p3Source, type WideImageSource } from './raster';
import { CanvasRenderer, exportP3Pixels, exportPixels, exportWorkQueue, streamP3Bands } from './renderer';
import { P3_16, U16_MAX } from './wide-color';

const rgbMode: ColorMode = 3;
const maxExportPixelsBytes = 256 * 1024 * 1024;
const maxWidePixelBytes = 1536 * 1024 * 1024;
const maxStreamedPixelBytes = 4 * 1024 * 1024 * 1024;
const maxMaskEdge = 1024;
const toPhotoshop: Record<BlendMode, PhotoshopBlend> = {
  normal: 'normal', multiply: 'multiply', screen: 'screen', overlay: 'overlay',
  softLight: 'soft light', darken: 'darken', lighten: 'lighten',
};
const fromPhotoshop = new Map(Object.entries(toPhotoshop).map(([paint, photoshop]) => [photoshop, paint as BlendMode]));

export function photoshopExportWarnings(doc: PaintDocument) {
  const warnings = new Set<string>();
  function inspect(stack: Layer[]) {
    for (const layer of stack) {
      if (layer.kind === 'adjustment') {
        warnings.add(layer.visible && layer.opacity > 0 ? '调整图层以合成像素输出，并保留隐藏源层' : '隐藏调整参数仅保存在 .paint');
        continue;
      }
      if (layer.kind === 'text') warnings.add('文字已转为像素层');
      if (layer.kind === 'raster' && layer.smartObject) warnings.add('智能对象以像素图层导出，内部图层保存在 .paint');
      if (layer.kind === 'raster' && layer.surface.fill) warnings.add('填充以像素图层导出，可编辑参数保存在 .paint');
      if (layer.clipped?.length) warnings.add('剪贴调整以像素输出');
      if (layer.kind === 'group') inspect(layer.children);
    }
  }
  inspect(doc.layers);
  if (doc.plans?.length || doc.selections?.length) warnings.add('AI 方案和命名选区保存在 .paint');
  return [...warnings];
}

export async function encodePhotoshop(document: PaintDocument, format: 'psd' | 'psb', painting?: () => boolean,
  output?: ReturnType<typeof stagedFileStream>) {
  const snapshot = retainDocument(document);
  const doc = snapshot.doc;
  try {
    const wide = doc.workingSpace === P3_16;
    const profile = wide ? await displayP3Profile() : undefined;
    const writer = new PhotoshopWriter(wide && format === 'psb' ? output : undefined);
    try {
      const pixels = await preparePhotoshop(doc, writer, format === 'psb', profile, painting);
      snapshot.release();
      return await writer.encode(pixels, format === 'psb');
    } finally {
      writer.dispose();
    }
  } finally {
    snapshot.release();
  }
}

async function preparePhotoshop(doc: PaintDocument, writer: PhotoshopWriter, psb: boolean, profile?: Uint8Array<ArrayBuffer>,
  painting?: () => boolean): Promise<WriteDocument> {
  const wide = doc.workingSpace === P3_16;
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  const queue = exportWorkQueue(painting);
  const packedOriginals = new WeakMap<WideImageSource, number>();
  let bytes = 0;
  function reserve({ width, height }: Rect) {
    if (wide) {
      checkImageSize(width, height);
      return;
    }
    bytes += width * height * 4;
    if (bytes > maxExportPixelsBytes) throw new Error('图层与合成预览的像素数据超过 PSD/PSB 导出的内存上限。');
  }

  function maskImage(mask: Mask, frame: Rect): PixelData {
    const coverage = rasterMask(mask, frame, frame.width, frame.height);
    try {
      const image = context2D(coverage).getImageData(0, 0, frame.width, frame.height);
      for (let i = 0; i < image.data.length; i += 4) {
        image.data[i] = image.data[i + 1] = image.data[i + 2] = image.data[i + 3];
        image.data[i + 3] = 255;
      }
      return image;
    } finally {
      coverage.width = 1;
    }
  }

  async function storeMaskCoverage(mask: Mask, area: Rect) {
    async function stripes(receive: (data: Uint16Array<ArrayBuffer>, row: number) => void | Promise<void>) {
      for (let row = 0; row < area.height; row += 128) {
        const tile = { ...area, y: area.y + row, height: Math.min(128, area.height - row) };
        const samples = writer.stagesPsb
          ? await rasterMask16ForExport(mask, tile, queue.next)
          : rasterMask16(mask, tile, tile.width, tile.height);
        await receive(samples, row);
        if (row + tile.height < area.height) await queue.next();
      }
    }
    if (writer.stagesPsb) return writer.streamPsb('mask', area.width, area.height, stripes);
    const coverage = new Uint16Array(area.width * area.height);
    await stripes((samples, row) => { coverage.set(samples, row * area.width); });
    return writer.storeCoverage(area.width, area.height, coverage);
  }

  async function writeMask(mask: Mask): Promise<NonNullable<WriteLayer['mask']>> {
    const bounds = pixelRect(mask, { x: mask.x + mask.width, y: mask.y + mask.height });
    const area = validBitmap(bounds.width, bounds.height) ? bounds
      : intersection(bounds, doc.frame) ?? { x: doc.frame.x, y: doc.frame.y, width: 1, height: 1 };
    reserve(area);
    return { left: area.x - doc.frame.x, top: area.y - doc.frame.y, defaultColor: 0,
      right: area.x - doc.frame.x + area.width, bottom: area.y - doc.frame.y + area.height,
      pixels: wide ? await storeMaskCoverage(mask, area) : await writer.store(maskImage(mask, area)) };
  }

  async function renderImage(layers: Layer[], area: Rect, merged = false) {
    if (!wide) return writer.store(await exportPixels({ ...doc, layers }, area, renderer));
    if (writer.stagesPsb) return writer.streamPsb(merged ? 'preview' : 'layer', area.width, area.height,
      (write, allocate) => streamP3Bands({ ...doc, layers }, area, renderer, painting, write, allocate));
    const data = await exportP3Pixels({ ...doc, layers }, area, undefined, renderer, painting);
    return writer.store({ width: area.width, height: area.height, data }, true);
  }

  async function packOriginal(frame: Rect, original: WideImageSource) {
    if (writer.stagesPsb) return writer.streamPsb('layer', frame.width, frame.height, async (write, allocate) => {
      const stripe = frame.width * 4 * 64;
      for (let offset = 0; offset < original.pixels.length; offset += stripe) {
        const source = original.pixels.subarray(offset, offset + stripe);
        const data = allocate(source.length);
        data.set(source);
        await write(data);
      }
    });
    const pixels = await writer.copyWide(frame.width, frame.height, original.pixels);
    return writer.pack(pixels, undefined, psb);
  }

  async function writeStack(stack: ExchangeLayer[]): Promise<WriteLayer[]> {
    const output: WriteLayer[] = [];
    // ag-psd lists the frontmost layer first.
    for (let i = stack.length - 1; i >= 0; i--) {
      const layer = stack[i];
      const common = { name: layer.name, opacity: layer.opacity, hidden: !layer.visible,
        protected: layer.locked ? { all: true } : undefined, blendMode: toPhotoshop[layer.blendMode ?? 'normal'] };
      if (layer.kind === 'group') {
        const mask = layer.mask && await writeMask(layer.mask);
        const packed = wide && mask ? await writer.pack(undefined, mask.pixels, psb) : undefined;
        output.push({ ...common, blendMode: layer.isolation === 'auto' ? 'pass through' : common.blendMode,
          mask, packed, children: await writeStack(layer.children) });
        continue;
      }
      const { frame } = layer;
      reserve(frame);
      const left = frame.x - doc.frame.x;
      const top = frame.y - doc.frame.y;
      const bounds = { left, top, right: left + frame.width, bottom: top + frame.height };
      const original = wide && layer.original?.kind === 'p3' ? layer.original : undefined;
      if (original) {
        let packed = packedOriginals.get(original);
        if (packed === undefined) {
          packed = await packOriginal(frame, original);
          packedOriginals.set(original, packed);
        }
        output.push({ ...common, ...bounds, packed });
        continue;
      }
      let pixels: number;
      let mask: WriteLayer['mask'];
      if (!wide && layer.original?.kind === 'srgb') {
        const canvas = makeCanvas(frame.width, frame.height);
        const ctx = context2D(canvas, true);
        ctx.drawImage(layer.original.image, 0, 0);
        pixels = await writer.store(ctx.getImageData(0, 0, frame.width, frame.height));
        canvas.width = 1;
      } else if (layer.independentlyMasked) {
        const asset = layer.independentlyMasked;
        const coverage = layerMask(asset);
        pixels = await renderImage([{ ...asset, visible: true, opacity: 1, blendMode: undefined, mask: null }], frame);
        if (coverage) mask = await writeMask(coverage);
      } else {
        pixels = await renderImage(layer.render, frame);
      }
      let packed: number | undefined;
      if (writer.stagesPsb) packed = mask ? await writer.pack(undefined, mask.pixels, psb, pixels) : pixels;
      else if (wide) packed = await writer.pack(pixels, mask?.pixels, psb);
      output.push({ ...common, ...bounds, pixels, packed, mask });
    }
    return output;
  }

  try {
    reserve(doc.frame);
    const children = await writeStack(planLayeredExport(doc.layers, doc.frame, 'photoshop'));
    const pixels = await renderImage(doc.layers, doc.frame, true);
    return { width: doc.frame.width, height: doc.frame.height, pixels, children,
      colorMode: rgbMode, bitsPerChannel: wide ? 16 : 8,
      imageResources: { iccProfile: profile, versionInfo: { hasRealMergedData: true, writerName: 'Paint', readerName: 'Paint', fileVersion: 1 } } };
  } finally {
    queue.close();
    renderer.dispose();
  }
}

function validBitmap(width: number, height: number) {
  try {
    checkImageSize(width, height);
    return true;
  } catch {
    return false;
  }
}

function bitmapBounds(layer: PhotoshopLayer | LayerMaskData): Rect {
  const { left = 0, top = 0, right = left, bottom = top } = layer;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function maskRaster({ width, height, data }: PixelData): MaskRaster {
  const alpha = data instanceof Uint16Array ? new Uint16Array(width * height) : new Uint8Array(width * height);
  for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4];
  return { width, height, alpha };
}

function makeMask(layer: PhotoshopLayer, mask: LayerMaskData, raster: MaskRaster, size: Rect, area: Rect, localOrigin: Point): Mask {
  const { width, height, alpha } = raster;
  const wide = alpha instanceof Uint16Array;
  const maximum = wide ? U16_MAX : 255;
  const dense = clamp(mask.userMaskDensity ?? 1, 0, 1);
  const filled = Boolean(mask.defaultColor);
  if (filled) for (let i = 0; i < alpha.length; i++) alpha[i] = Math.round((maximum - alpha[i]) * dense);
  const x = (mask.left ?? 0) + (mask.positionRelativeToLayer ? layer.left ?? 0 : 0) - localOrigin.x;
  const y = (mask.top ?? 0) + (mask.positionRelativeToLayer ? layer.top ?? 0 : 0) - localOrigin.y;
  const shape: MaskShape = { kind: 'raster', origin: { x, y }, right: { x: x + size.width, y },
    bottom: { x, y: y + size.height }, raster: { width, height, alpha } };
  const feather = clamp(mask.userMaskFeather ?? 0, 0, 500);
  if (filled) return { ...area, feather, edits: [{ mode: 'add', shape: { kind: 'rect', rect: area } }, { mode: 'subtract', shape }] };
  if (dense === 1) return { x, y, width: size.width, height: size.height, feather, edits: [{ mode: 'add', shape }] };
  const base = Math.round((1 - dense) * maximum);
  const matte: MaskShape = { kind: 'raster', origin: { x: area.x, y: area.y }, right: { x: area.x + area.width, y: area.y },
    bottom: { x: area.x, y: area.y + area.height },
    raster: { width: 1, height: 1, alpha: wide ? new Uint16Array([base]) : new Uint8Array([base]) } };
  return { ...area, feather, edits: [{ mode: 'add', shape: matte }, { mode: 'add', shape }] };
}

function rgbProfile(data: Uint8Array | undefined) {
  if (!data || data.byteLength < 132 || data.byteLength > 4 * 1024 * 1024) return;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const length = view.getUint32(0);
  if (length < 132 || length > data.byteLength || view.getUint32(16) !== 0x52474220 || view.getUint32(36) !== 0x61637370) return;
  return new Uint8Array(data.subarray(0, length));
}

function sameProfile(left: Uint8Array | undefined, right: Uint8Array | undefined) {
  return Boolean(left && right && left.length === right.length && left.every((value, index) => value === right[index]));
}

function premultiply(samples: Uint16Array<ArrayBuffer>, copy = true) {
  let pixels = samples;
  for (let i = 0; i < samples.length; i += 4) {
    const alpha = samples[i + 3] / U16_MAX;
    if (alpha === 1) continue;
    for (let c = 0; c < 3; c++) {
      const value = Math.round(samples[i + c] * alpha);
      if (value === samples[i + c]) continue;
      if (copy && pixels === samples) pixels = samples.slice();
      pixels[i + c] = value;
    }
  }
  return pixels;
}

export async function decodePhotoshop(blob: Blob, name: string): Promise<{ doc: PaintDocument; warnings: string[] }> {
  if (blob.size > MAX_FILE_BYTES) return decodeLargePhotoshop(blobByteSource(blob), name);
  if (blob.size < 26) throw new Error('PSD/PSB 文件大小无效。');
  const buffer = await blob.arrayBuffer();
  const header = new DataView(buffer, 0, 26);
  const version = header.getUint16(4);
  if (header.getUint32(0) !== 0x38425053 || (version !== 1 && version !== 2)) throw new Error('这不是有效的 PSD/PSB 文件。');
  const frame = { x: 0, y: 0, width: header.getUint32(18), height: header.getUint32(14) };
  checkImageSize(frame.width, frame.height);
  const psd = readPsd(buffer, { useRawData: true, useImageData: true, skipThumbnail: true, skipLinkedFilesData: true,
    totalMemoryLimit: MAX_FILE_BYTES });
  return decodePhotoshopLayers(psd, frame, name);
}

export async function decodeLargePhotoshop(source: ByteSource, name: string) {
  if (!isTauri() || !await colorAvailable()) throw new Error('大 PSB 导入需要支持 Display P3 16 位的桌面版。');
  const data = await readLargePsb(source);
  const { psd } = data;
  const frame = { x: 0, y: 0, width: psd.width, height: psd.height };
  return decodePhotoshopLayers(psd, frame, name, { ...data, source });
}

async function decodePhotoshopLayers(psd: Psd, frame: Rect, name: string,
  large?: Awaited<ReturnType<typeof readLargePsb>> & { source: ByteSource }): Promise<{ doc: PaintDocument; warnings: string[] }> {
  const warnings = new Set<string>();
  const wide = Boolean(large) || psd.bitsPerChannel === 16 && psd.colorMode === rgbMode && isTauri() && await colorAvailable();
  const profile = wide ? rgbProfile(psd.imageResources?.iccProfile) : undefined;
  const workingProfile = wide ? await displayP3Profile() : undefined;
  const alreadyP3 = sameProfile(profile, workingProfile);
  if (wide && !profile) warnings.add('缺少有效的 RGB ICC，已按 sRGB 解读并转换到 Display P3');
  if (wide && profile && !alreadyP3) warnings.add('已按嵌入 ICC 转换为 Display P3 16 位');
  if (!wide && (psd.bitsPerChannel ?? 8) > 8) warnings.add('此色彩模式或运行环境已转换为 8 位 RGB');
  if (psd.imageResources?.alphaChannelNames?.some(name => name !== 'Transparency')) warnings.add('额外的 Alpha 通道已省略');
  if (psd.artboards?.count || psd.imageResources?.layerComps) warnings.add('画板或图层复合按普通图层树导入');

  let needsReference = false;
  let count = 0;
  let decodedBytes = 0;
  const byteLimit = large ? maxStreamedPixelBytes : wide ? maxWidePixelBytes : MAX_FILE_BYTES;
  const pixelBytes = (area: Rect) => area.width * area.height * (wide ? 8 : 4);
  function reserve(bytes: number) {
    decodedBytes += bytes;
    if (decodedBytes > byteLimit) throw new Error('PSD/PSB 的图层与蒙版像素超过导入内存上限。');
  }

  async function readWideSource(data: PixelData) {
    if (!(data.data instanceof Uint16Array)) throw new Error('PSD/PSB 图层的像素与 RGB 16 位标记不一致。');
    const { width, height } = data;
    if (!alreadyP3) return loadP3Source(await encodeProfiledRgba16(width, height, data.data, profile));
    const samples = data.data.buffer instanceof ArrayBuffer ? data.data as Uint16Array<ArrayBuffer> : new Uint16Array(data.data);
    if (large) {
      const pixels = premultiply(samples, false);
      return p3Source(() => encodeProfiledRgba16(width, height, pixels, workingProfile, true), { width, height, pixels });
    }
    return p3Source(() => encodeProfiledRgba16(width, height, samples, profile), { width, height, pixels: premultiply(samples) });
  }

  async function readLargeImage(raw: PhotoshopLayer, width: number, height: number) {
    if (!large) return undefined;
    const color = [0, 1, 2].map(id => large.channel(raw, id));
    if (!color.some(Boolean)) return undefined;
    const alpha = large.channel(raw, -1);
    const data = new Uint16Array(width * height * 4);
    for (let component = 0; component < color.length; component++) {
      const plane = color[component];
      if (plane) await readPsbPlane(large.source, plane, width, height, data, 4, component);
    }
    if (alpha) await readPsbPlane(large.source, alpha, width, height, data, 4, 3);
    else for (let i = 3; i < data.length; i += 4) data[i] = U16_MAX;
    return { width, height, data };
  }

  function unsupported(message = '部分 Photoshop 图层无法读取') {
    needsReference = true;
    warnings.add(message);
  }

  async function readMask(raw: PhotoshopLayer, area: Rect, origin: Point): Promise<Mask | undefined> {
    const mask = raw.mask;
    if (!mask) return;
    if (mask.disabled) { warnings.add('已停用的蒙版已省略'); return; }
    const size = bitmapBounds(mask);
    const { width, height, x, y } = size;
    if (!validBitmap(width, height) || Math.abs(x) > 1e7 || Math.abs(y) > 1e7) { unsupported('部分像素蒙版超出支持范围'); return; }
    reserve(large ? width * height * 2 : pixelBytes(size));
    if (mask.userMaskFeather) unsupported('Photoshop 蒙版羽化已近似转换');
    if (mask.userMaskDensity !== undefined && mask.userMaskDensity !== 1) warnings.add('Photoshop 蒙版浓度已合入像素覆盖率');
    if (large) {
      const plane = large.channel(raw, -2);
      if (!plane) { unsupported('部分像素蒙版无法读取'); return; }
      const alpha = new Uint16Array(width * height);
      await readPsbPlane(large.source, plane, width, height, alpha);
      return makeMask(raw, mask, { width, height, alpha }, size, area, origin);
    }
    if (wide) {
      try {
        const data = getLayerMaskImageData(raw);
        if (data?.data instanceof Uint16Array) return makeMask(raw, mask, maskRaster(data), size, area, origin);
      } catch { /* Report unavailable coverage and retain the merged reference when possible. */ }
      unsupported('部分像素蒙版无法读取');
      return;
    }
    let alpha: HTMLCanvasElement | undefined;
    let scaled: HTMLCanvasElement | undefined;
    try {
      alpha = getLayerMaskCanvas(raw);
      if (!alpha) { unsupported('部分像素蒙版无法读取'); return; }
      const scale = Math.min(1, maxMaskEdge / Math.max(width, height));
      scaled = scale === 1 ? alpha : makeCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
      const ctx = context2D(scaled, true);
      if (scaled !== alpha) {
        unsupported('大尺寸 8 位蒙版已缩小采样');
        ctx.drawImage(alpha, 0, 0, scaled.width, scaled.height);
      }
      return makeMask(raw, mask, maskRaster(ctx.getImageData(0, 0, scaled.width, scaled.height)), size, area, origin);
    } catch {
      unsupported('部分像素蒙版无法读取');
    } finally {
      if (alpha) alpha.width = 1;
      if (scaled && scaled !== alpha) scaled.width = 1;
    }
  }

  async function readStack(stack: PhotoshopLayer[], depth: number): Promise<Layer[]> {
    if (depth > MAX_LAYER_DEPTH) throw new Error('PSD/PSB 图层组嵌套过深。');
    const result: Layer[] = [];
    for (const raw of stack) {
      if (++count > MAX_LAYERS) throw new Error('PSD/PSB 图层数量超出上限。');
      const layerName = (raw.name?.trim() || '图层').slice(0, 200);
      const opacity = clamp(raw.opacity ?? 1, 0, 1);
      const pass = raw.blendMode === 'pass through';
      const blendMode = pass ? undefined : fromPhotoshop.get(raw.blendMode ?? 'normal');
      if (!pass && !blendMode) unsupported('部分混合模式已按正常模式导入');
      if ((raw.effects && !raw.effects.disabled) || raw.filterMask || raw.filterEffectsMasks?.length
        || raw.knockout || (raw.fillOpacity !== undefined && raw.fillOpacity !== 1)) unsupported('部分图层样式、滤镜或填充效果已省略');
      if (raw.clipping) unsupported('部分 Photoshop 剪贴关系已省略');
      if (raw.realMask || raw.vectorMask || raw.vectorFill || raw.vectorStroke) unsupported('矢量内容与复合蒙版按可用像素或普通蒙版导入');
      if (!raw.protected?.all && (raw.protected?.position || raw.protected?.composite || raw.protected?.transparency)) {
        warnings.add('Photoshop 的局部锁定已省略');
      }
      const common = { visible: !raw.hidden, locked: Boolean(raw.protected?.all), opacity, blendMode };
      if (raw.children) {
        const mask = await readMask(raw, frame, { x: 0, y: 0 });
        raw.rawData = undefined;
        result.push({ ...group(layerName, await readStack(raw.children, depth + 1), pass ? 'auto' : 'isolate'), ...common, mask });
        continue;
      }
      if (raw.adjustment) { unsupported('Photoshop 调整参数已省略'); continue; }
      if (raw.text) warnings.add('Photoshop 文字按像素图层导入');
      if (raw.placedLayer) warnings.add('智能对象按像素图层导入');
      const area = bitmapBounds(raw);
      if (!area.width || !area.height) {
        if (raw.text || raw.placedLayer || raw.vectorFill || raw.vectorStroke) unsupported('部分效果层缺少像素缓存');
        else result.push({ ...pixels(layerName, frame, undefined, wide), ...common, mask: await readMask(raw, frame, { x: 0, y: 0 }) });
        continue;
      }
      if (!validBitmap(area.width, area.height) || Math.abs(area.x) > 1e7 || Math.abs(area.y) > 1e7) {
        unsupported('部分图层超出支持的像素范围');
        continue;
      }
      reserve(pixelBytes(area));
      const mask = await readMask(raw, { x: 0, y: 0, width: area.width, height: area.height }, area);
      let source;
      if (large) {
        const bitmap = await readLargeImage(raw, area.width, area.height);
        if (!bitmap) { unsupported(); continue; }
        source = await readWideSource(bitmap);
      } else if (wide) {
        let bitmap;
        try { bitmap = getLayerImageData(raw); }
        catch { unsupported(); continue; }
        if (!bitmap) { unsupported(); continue; }
        source = await readWideSource(bitmap);
      } else {
        let bitmap;
        try { bitmap = getLayerCanvas(raw); }
        catch { unsupported(); continue; }
        if (!bitmap) { unsupported(); continue; }
        try { source = await loadSource(await encodeCanvas(bitmap)); }
        finally { bitmap.width = 1; }
      }
      raw.rawData = undefined;
      const layer = pixels(layerName, area, source);
      result.push({ ...layer, ...common, mask });
    }
    return result;
  }

  const layers = await readStack(psd.children ?? [], 0);
  if (!layers.length || (needsReference && count < MAX_LAYERS)) {
    let merged;
    if (psd.imageResources?.versionInfo?.hasRealMergedData !== false) {
      if (decodedBytes + pixelBytes(frame) > byteLimit) warnings.add('合成预览超过导入内存上限');
      else try {
        if (large) {
          if (large.mergedOffset < large.source.size) {
            merged = await readWideSource(await readPsbComposite(large.source, large.mergedOffset, frame.width, frame.height,
              large.compositeChannels, large.alpha));
          }
        } else if (wide) {
          const bitmap = getCompositeImageData(psd);
          if (bitmap) merged = await readWideSource(bitmap);
        } else {
          const bitmap = getCompositeCanvas(psd);
          if (bitmap) {
            try { merged = await loadSource(await encodeCanvas(bitmap)); }
            finally { bitmap.width = 1; }
          }
        }
      } catch (error) {
        if (!layers.length) throw error;
        warnings.add('合成预览无法读取');
      }
    }
    if (merged) {
      const layer = pixels('Photoshop 合成参考', frame, merged);
      layers.push({ ...layer, locked: Boolean(layers.length), visible: !layers.length });
    } else if (!layers.length) {
      throw new Error('该 PSD/PSB 没有可读取的图层或合成预览。');
    }
  }
  const id = newId();
  return { doc: { id, projectId: id, name, frame, layers, workingSpace: wide ? P3_16 : undefined }, warnings: [...warnings] };
}
