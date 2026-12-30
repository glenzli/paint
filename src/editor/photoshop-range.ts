import { readPsd, type Layer, type Psd } from 'ag-psd';
import { fileChunkBytes, type ByteSource } from './file-stream';
import { checkImageSize } from './image-size';
import { MAX_LAYERS } from './layers';
import { MAX_PSB_BYTES } from './photoshop-wide-export';

const metadataLimit = 16 * 1024 * 1024;
const wideKeys = new Set(['LMsk', 'Lr16', 'Lr32', 'Layr', 'Mt16', 'Mt32', 'Mtrn', 'Alph', 'FMsk', 'lnk2', 'FEid', 'FXid', 'PxSD']);
const badLayout = () => new Error('PSB 分层数据不完整或布局无效。');
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const tag = (bytes: Uint8Array, start: number) => String.fromCharCode(...bytes.subarray(start, start + 4));
const align = (size: number, alignment: number) => Math.ceil(size / alignment) * alignment;

export interface PsbChannel { id: number; offset: number; size: number }

export async function readPsbRange(source: ByteSource, offset: number, length: number) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > source.size) {
    throw badLayout();
  }
  if (length === 0) return new Uint8Array(0);
  if (length <= fileChunkBytes) {
    const bytes = new Uint8Array(await source.read(offset, length));
    if (bytes.byteLength !== length) throw badLayout();
    return bytes;
  }
  const bytes = new Uint8Array(length);
  for (let start = 0; start < length; start += fileChunkBytes) {
    bytes.set(await readPsbRange(source, offset + start, Math.min(fileChunkBytes, length - start)), start);
  }
  return bytes;
}

export class PsbCursor {
  private base = -1;
  private page: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  constructor(private readonly source: ByteSource, public offset: number, private readonly end: number) {}

  async take(length: number) {
    if (length < 0 || this.offset + length > this.end) throw badLayout();
    if (this.offset < this.base || this.offset + length > this.base + this.page.length) {
      this.base = this.offset;
      this.page = await readPsbRange(this.source, this.base, Math.min(this.end - this.base, Math.max(64 * 1024, length)));
    }
    const start = this.offset - this.base;
    this.offset += length;
    return this.page.subarray(start, start + length);
  }
}

function length64(data: DataView, offset = 0) {
  const value = data.getBigUint64(offset);
  if (value > BigInt(MAX_PSB_BYTES)) throw badLayout();
  return Number(value);
}

function encodeLength(value: number, wide = false) {
  const data = new DataView(new ArrayBuffer(wide ? 8 : 4));
  if (wide) data.setBigUint64(0, BigInt(value));
  else data.setUint32(0, value);
  return data.buffer;
}

async function findLayerData(source: ByteSource, start: number, end: number) {
  if (start === end) return null;
  const primaryLength = length64(view(await readPsbRange(source, start, 8)));
  const primary = { start: start + 8, end: start + 8 + primaryLength };
  let offset = primary.start + align(primaryLength, 2);
  if (offset > end) throw badLayout();
  if (offset + 4 <= end) {
    offset += 4 + view(await readPsbRange(source, offset, 4)).getUint32(0);
    if (offset > end) throw badLayout();
  }
  let alpha = false;
  let wide: { start: number; end: number } | undefined;
  while (offset + 12 <= end) {
    const block = await readPsbRange(source, offset, Math.min(16, end - offset));
    const signature = tag(block, 0);
    const key = tag(block, 4);
    if (signature !== '8BIM' && signature !== '8B64') throw badLayout();
    const long = signature === '8B64' || wideKeys.has(key);
    if (long && block.length < 16) throw badLayout();
    const length = long ? length64(view(block), 8) : view(block).getUint32(8);
    const start = offset + (long ? 16 : 12);
    if (start + length > end) throw badLayout();
    if (key === 'Lr16') wide = { start, end: start + length };
    if (key === 'Mt16' || key === 'Mtrn') alpha = true;
    offset = start + align(length, 2);
    // Some writers pad tagged blocks to four bytes, including Paint's writer.
    if (align(length, 4) > align(length, 2) && offset + 2 <= end
      && (await readPsbRange(source, offset, 2)).every(byte => byte === 0)) offset += 2;
  }
  const layers = wide ?? (primaryLength ? primary : undefined);
  return layers ? { ...layers, alpha } : null;
}

// Keep ag-psd's layer tree, mask metadata and resource parsing. A compact PSB
// gives its raw planes tokens for file offsets instead of the real pixel bytes.
async function layerMetadata(source: ByteSource, start: number, end: number) {
  const cursor = new PsbCursor(source, start, end);
  const countBytes = (await cursor.take(2)).slice();
  const signedCount = view(countBytes).getInt16(0);
  const count = Math.abs(signedCount);
  if (count > MAX_LAYERS * 2) throw new Error('PSB 图层记录数量超过上限。');
  const records: BlobPart[] = [countBytes];
  const tokens: ArrayBuffer[] = [];
  const channels: PsbChannel[] = [];
  let metadataBytes = 2;
  for (let i = 0; i < count; i++) {
    const rectangle = (await cursor.take(18)).slice();
    const planeCount = view(rectangle).getUint16(16);
    if (planeCount > 57) throw badLayout();
    const record = (await cursor.take(planeCount * 10 + 16)).slice();
    const fields = view(record);
    const extra = fields.getUint32(planeCount * 10 + 12);
    metadataBytes += rectangle.length + record.length + extra;
    if (metadataBytes > metadataLimit) throw new Error('PSB 图层元数据超过上限。');
    for (let position = 0; position < planeCount * 10; position += 10) {
      const id = fields.getInt16(position);
      const size = length64(fields, position + 2);
      const token = new DataView(new ArrayBuffer(size > 2 ? 6 : 2));
      if (size > 2) token.setUint32(2, channels.length);
      fields.setBigUint64(position + 2, BigInt(token.byteLength));
      tokens.push(token.buffer);
      channels.push({ id, offset: 0, size });
    }
    records.push(rectangle, record, (await cursor.take(extra)).slice());
  }
  let offset = cursor.offset;
  for (const channel of channels) {
    channel.offset = offset;
    offset += channel.size;
    if (offset > end) throw badLayout();
  }
  if (end - offset > 3) throw badLayout();
  return { channels, data: new Blob([...records, ...tokens]), alpha: signedCount < 0 };
}

export async function readLargePsb(source: ByteSource) {
  if (source.size < 26 || source.size > MAX_PSB_BYTES) throw new Error('PSB 文件大小无效。');
  const header = await readPsbRange(source, 0, 26);
  const fields = view(header);
  if (tag(header, 0) !== '8BPS' || fields.getUint16(4) !== 2 || fields.getUint16(22) !== 16 || fields.getUint16(24) !== 3) {
    throw new Error('大文件导入支持 16 位 RGB PSB。');
  }
  const width = fields.getUint32(18);
  const height = fields.getUint32(14);
  const compositeChannels = fields.getUint16(12);
  checkImageSize(width, height);
  if (compositeChannels < 3 || compositeChannels > 56) throw badLayout();
  const resourcesField = 30 + view(await readPsbRange(source, 26, 4)).getUint32(0);
  const resourceSize = view(await readPsbRange(source, resourcesField, 4)).getUint32(0);
  if (resourceSize > metadataLimit) throw new Error('PSB 图像资源超过上限。');
  const resources = await readPsbRange(source, resourcesField + 4, resourceSize);
  const maskField = resourcesField + 4 + resourceSize;
  const maskStart = maskField + 8;
  const mergedOffset = maskStart + length64(view(await readPsbRange(source, maskField, 8)));
  if (mergedOffset > source.size) throw badLayout();
  const info = await findLayerData(source, maskStart, mergedOffset);
  const meta = info && await layerMetadata(source, info.start, info.end);
  const minimalLayers: BlobPart[] = [];
  if (meta) {
    const payload = meta.data;
    const padded = align(payload.size, 2);
    minimalLayers.push(encodeLength(8 + 4 + 16 + padded, true), encodeLength(0, true), encodeLength(0),
      new TextEncoder().encode('8B64Lr16'), encodeLength(payload.size, true), payload, new Uint8Array(padded - payload.size));
  } else minimalLayers.push(encodeLength(0, true));
  const skeleton = new Blob([header, encodeLength(0), encodeLength(resourceSize), resources, ...minimalLayers]);
  const psd: Psd = readPsd(await skeleton.arrayBuffer(), { useRawData: true, useImageData: true,
    skipCompositeImageData: true, skipLinkedFilesData: true, skipThumbnail: true });
  return { psd, mergedOffset, compositeChannels, alpha: Boolean(info?.alpha || meta?.alpha),
    channel(layer: Layer, id: number) {
      const token = layer.rawData?.channels.find(channel => channel.id === id)?.data;
      if (!token || token.length !== 4) return undefined;
      const channel = meta?.channels[view(token).getUint32(0)];
      if (channel?.id !== id) throw badLayout();
      return channel;
    },
  };
}
