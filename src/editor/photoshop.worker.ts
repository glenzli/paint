import { writePsdUint8Array, type ChannelID, type Layer, type LayerRawData, type LayerRawDataChannel, type PixelData, type Psd } from 'ag-psd';
import { type StagedPart } from './file-stream';
import { PsbRows, PsbSpool, type StagedPlane } from './photoshop-psb-stream';
import { type WriteRequest, type WriteLayer, type WriteReply } from './photoshop-writer';
import { channelPlaceholder, expandWidePsb, MAX_PSB_BYTES, type DeferredChannel } from './photoshop-wide-export';

const images = new Map<number, PixelData>();
const coverages = new Map<number, PixelData>();
type PackedData = Blob | StagedPlane;
type PackedPlane = Omit<LayerRawDataChannel, 'data'> & { data?: PackedData | Uint8Array };
type PackedLayer = Omit<LayerRawData, 'channels'> & { channels: PackedPlane[] };
const packedLayers = new Map<number, PackedLayer>();
const stagedMasks = new Map<number, StagedPlane>();
const stagedPreviews = new Map<number, { width: number; height: number; planes: StagedPlane[] }>();
const opaque = new Set<number>();
const maximum = 65535;
const fileLimit = 512 * 1024 * 1024;
const photoshopMime = 'image/vnd.adobe.photoshop';
let packedBytes = 0;
let spool: PsbSpool | undefined;
let streaming: { id: number; rows: PsbRows } | undefined;

function image(id: number) {
  const value = images.get(id);
  if (!value) throw new Error('缺少 Photoshop 编码所需的像素。');
  return value;
}

function unpremultiply(data: Uint16Array) {
  let fullyOpaque = true;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === maximum) continue;
    fullyOpaque = false;
    if (!alpha) continue;
    for (let c = 0; c < 3; c++) data[i + c] = Math.min(maximum, Math.round(data[i + c] * maximum / alpha));
  }
  return fullyOpaque;
}

function layerData({ pixels, packed, children, mask, ...properties }: WriteLayer, deferred: DeferredChannel<PackedData>[]): Layer {
  const packedData = packed === undefined ? undefined : packedLayers.get(packed);
  const rawData = packedData && { ...packedData, channels: packedData.channels.map(({ data, ...plane }) => ({
    ...plane, data: data && !(data instanceof Uint8Array) ? channelPlaceholder(deferred, plane.id, data) : data,
  })) };
  const imageData = rawData || pixels === undefined ? undefined : image(pixels);
  return { ...properties, imageData, rawData, children: children?.map(layer => layerData(layer, deferred)), mask: mask && {
    ...mask, imageData: rawData ? undefined : image(mask.pixels),
  } };
}

async function packChannel({ data, width, height }: PixelData, channel: number, stride: number) {
  let row = 0;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const end = Math.min(row + 32, height);
      const bytes = new Uint8Array((end - row) * width * 2);
      let out = 0;
      for (; row < end; row++) {
        let previous = 0;
        for (let x = 0; x < width; x++) {
          const value = data[(row * width + x) * stride + channel];
          const delta = (value - previous) & maximum;
          bytes[out++] = delta >>> 8;
          bytes[out++] = delta;
          previous = value;
        }
      }
      controller.enqueue(bytes);
      if (row === height) controller.close();
    },
  });
  return new Response(input.pipeThrough(new CompressionStream('deflate'))).blob();
}

function storePacked(id: number, channels: PackedPlane[], psb: boolean, from = 0) {
  for (const { data } of channels.slice(from)) packedBytes += data instanceof Uint8Array ? data.byteLength : data?.size ?? 0;
  if (packedBytes > (psb ? MAX_PSB_BYTES : fileLimit)) throw new Error('Photoshop 图层超过导出大小上限。');
  packedLayers.set(id, { channels, colorMode: 3, bitsPerChannel: 16, large: psb });
}

async function packLayer(id: number, pixels: number | undefined, mask: number | undefined, psb: boolean, stagedPixels?: number) {
  const staged = stagedPixels === undefined ? undefined : packedLayers.get(stagedPixels);
  if (stagedPixels !== undefined && !staged) throw new Error('缺少暂存的 PSB 图层像素。');
  const channels: PackedPlane[] = staged ? [...staged.channels] : [];
  const existing = channels.length;
  const rgba = pixels === undefined ? undefined : image(pixels);
  const samples = [[-1, 3], [0, 0], [1, 1], [2, 2]] as const;
  async function plane(channel: ChannelID, value: PixelData, offset: number, stride = 4): Promise<PackedPlane> {
    const blob = await packChannel(value, offset, stride);
    const data = psb ? blob : new Uint8Array(await blob.arrayBuffer());
    return { id: channel, compression: 3, data };
  }
  if (!staged) for (const [channel, offset] of samples) {
    if (channel === -1 && psb && pixels !== undefined && opaque.has(pixels)) continue;
    channels.push(rgba ? await plane(channel, rgba, offset) : { id: channel, compression: 0 });
  }
  if (pixels !== undefined) {
    images.delete(pixels);
    opaque.delete(pixels);
  }
  if (mask !== undefined) {
    const stagedMask = stagedMasks.get(mask);
    if (stagedMask) {
      channels.push({ id: -2, compression: 3, data: stagedMask });
      stagedMasks.delete(mask);
    } else {
      const coverage = coverages.get(mask);
      if (!coverage) throw new Error('缺少 Photoshop 图层蒙版。');
      channels.push(await plane(-2, coverage, 0, 1));
      coverages.delete(mask);
    }
  }
  if (stagedPixels !== undefined) packedLayers.delete(stagedPixels);
  storePacked(id, channels, psb, existing);
}

function widePrefix(document: Psd, psb: boolean, deferred: DeferredChannel<PackedData>[], hasAlpha: boolean) {
  const { width, height } = document;
  const channels = hasAlpha ? 4 : 3;

  // Layer bounds are independent of the merged image. Use ag-psd for the file
  // header and layer records, then replace its one-pixel raw RGB16 preview.
  const placeholder = { width: 1, height: 1, data: new Uint16Array([0, 0, 0, hasAlpha ? 0 : maximum]) };
  const header = writePsdUint8Array({ ...document, width: 1, height: 1, imageData: placeholder }, { psb, noBackground: true }) as Uint8Array<ArrayBuffer>;
  const mergedStart = header.length - channels * 2;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (view.getUint16(12) !== channels || view.getUint16(22) !== 16 || view.getUint16(24) !== 3 || view.getUint16(mergedStart - 2) !== 0) {
    throw new Error('Photoshop 合成预览的编码布局不受支持。');
  }
  view.setUint32(14, height);
  view.setUint32(18, width);

  const prefix = psb ? expandWidePsb(header, deferred, mergedStart)
    : { parts: [header.subarray(0, mergedStart)], length: mergedStart };
  if (prefix.length + width * height * channels * 2 > (psb ? MAX_PSB_BYTES : fileLimit)) {
    throw new Error(psb ? 'PSB 文件超过 4 GiB。' : 'PSD 文件超过 512 MB。');
  }
  return prefix.parts;
}

function encodeWide(document: Psd, merged: PixelData, psb: boolean, deferred: DeferredChannel<PackedData>[], fullyOpaque: boolean) {
  const { width, height, data } = merged;
  if (!(data instanceof Uint16Array) || width !== document.width || height !== document.height || data.length !== width * height * 4) {
    throw new Error('Photoshop 合成预览与画布尺寸或位深不匹配。');
  }
  const parts: BlobPart[] = [];
  for (const part of widePrefix(document, psb, deferred, !fullyOpaque)) {
    if (!(part instanceof Uint8Array) && !(part instanceof Blob)) throw new Error('PSB 暂存数据与输出目标不符。');
    parts.push(part);
  }
  const channels = fullyOpaque ? 3 : 4;
  const samplesPerPart = 256 * 1024;
  const pixels = width * height;
  for (let channel = 0; channel < channels; channel++) {
    for (let start = 0; start < pixels; start += samplesPerPart) {
      const end = Math.min(start + samplesPerPart, pixels);
      const bytes = new Uint8Array((end - start) * 2);
      for (let i = start, out = 0; i < end; i++) {
        const value = data[i * 4 + channel];
        const alpha = data[i * 4 + 3];
        // Match the merged RGB matte used by ag-psd for partially transparent pixels.
        const opacity = alpha / maximum;
        const sample = channel < 3 && alpha > 0 && alpha < maximum
          ? Math.round(value * opacity + maximum * (1 - opacity)) : value;
        bytes[out++] = sample >>> 8;
        bytes[out++] = sample;
      }
      parts.push(new Blob([bytes]));
    }
  }
  return { blob: new Blob(parts, { type: photoshopMime }) };
}

function encodeStaged(document: Psd, preview: { width: number; height: number; planes: StagedPlane[] },
  deferred: DeferredChannel<PackedData>[]): WriteReply {
  const { width, height, planes } = preview;
  if (width !== document.width || height !== document.height || planes.some(plane => plane.size !== width * height * 2)) {
    throw new Error('PSB 暂存预览尺寸不完整。');
  }
  const parts: StagedPart[] = [];
  for (const part of [...widePrefix(document, true, deferred, planes.length === 4), ...planes]) {
    if (part instanceof Blob) throw new Error('PSB 暂存数据与输出目标不符。');
    if (part instanceof Uint8Array) parts.push(part);
    else parts.push(...part.ranges);
  }
  return { parts };
}

async function handle(request: Exclude<WriteRequest, { kind: 'stage-port' }>): Promise<WriteReply> {
  switch (request.kind) {
    case 'allocate':
      images.set(request.id, { width: request.width, height: request.height, data: new Uint16Array(request.width * request.height * 4) });
      return {};
    case 'copy':
      image(request.id).data.set(request.data, request.offset);
      return {};
    case 'unpremultiply':
      if (unpremultiply(image(request.id).data as Uint16Array)) opaque.add(request.id);
      return {};
    case 'store':
      if (request.premultiplied && unpremultiply(request.image.data as Uint16Array)) opaque.add(request.id);
      images.set(request.id, request.image);
      return {};
    case 'coverage':
      coverages.set(request.id, { width: request.width, height: request.height, data: request.data });
      return {};
    case 'start-psb-rows':
      if (!spool || streaming) throw new Error('PSB 分带编码未就绪。');
      streaming = { id: request.id, rows: new PsbRows(spool, request.plane, request.width, request.height) };
      return {};
    case 'write-psb-rows':
      if (!streaming) throw new Error('PSB 分带编码未就绪。');
      await streaming.rows.write(request.data);
      return { recycled: request.data.buffer };
    case 'finish-psb-rows': {
      if (!streaming) throw new Error('PSB 分带编码未就绪。');
      const { id, rows } = streaming;
      const planes = await rows.finish();
      streaming = undefined;
      if (rows.kind === 'preview') stagedPreviews.set(id, { width: rows.width, height: rows.height, planes });
      else if (rows.kind === 'mask') stagedMasks.set(id, planes[0]);
      else {
        const channels: PackedPlane[] = ([0, 1, 2] as const).map(channel => ({ id: channel, compression: 3, data: planes[channel] }));
        if (planes[3]) channels.unshift({ id: -1, compression: 3, data: planes[3] });
        storePacked(id, channels, true);
      }
      return {};
    }
    case 'pack':
      await packLayer(request.id, request.pixels, request.mask, request.psb, request.stagedPixels);
      return {};
    case 'encode': {
      const { pixels, children, ...document } = request.document;
      const deferred: DeferredChannel<PackedData>[] = [];
      const doc = { ...document, children: children.map(layer => layerData(layer, deferred)) };
      const staged = stagedPreviews.get(pixels);
      let reply: WriteReply;
      if (staged) reply = encodeStaged(doc, staged, deferred);
      else if (doc.bitsPerChannel === 16) {
        reply = encodeWide(doc, image(pixels), request.psb, deferred, opaque.has(pixels));
      } else {
        const data = writePsdUint8Array({ ...doc, imageData: image(pixels) }, { psb: request.psb, noBackground: true });
        if (data.byteLength > fileLimit) throw new Error('PSD/PSB 文件超过 512 MB。');
        reply = { blob: new Blob([data as Uint8Array<ArrayBuffer>], { type: photoshopMime }) };
      }
      images.clear();
      coverages.clear();
      packedLayers.clear();
      stagedMasks.clear();
      stagedPreviews.clear();
      opaque.clear();
      return reply;
    }
  }
}

self.onmessage = async (event: MessageEvent<WriteRequest>) => {
  if (event.data.kind === 'stage-port') {
    spool = new PsbSpool(event.data.port);
    return;
  }
  try {
    const reply = await handle(event.data);
    self.postMessage(reply, { transfer: reply.recycled ? [reply.recycled] : [] });
  }
  catch (error) { self.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies WriteReply); }
};
