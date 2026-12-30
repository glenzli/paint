import { type ChannelID } from 'ag-psd';

export const MAX_PSB_BYTES = 4 * 1024 * 1024 * 1024;
const marker = 0x504e; // Identifies channel placeholders in our own ag-psd metadata.

export interface DeferredChannel<T extends { size: number } = Blob> { id: ChannelID; bytes: T }

export function channelPlaceholder<T extends { size: number }>(channels: DeferredChannel<T>[], id: ChannelID, bytes: T) {
  const token = new Uint8Array(6);
  const view = new DataView(token.buffer);
  view.setUint16(0, marker);
  view.setUint32(2, channels.length);
  channels.push({ id, bytes });
  return token;
}

// ag-psd writes a small, ordinary PSB with six-byte placeholders for the
// compressed planes. Keep its layer metadata and insert the real planes as
// ordered file parts, so their bytes never pass through one giant writer buffer.
export function expandWidePsb<T extends { size: number }>(metadata: Uint8Array<ArrayBuffer>, channels: DeferredChannel<T>[], mergedStart: number) {
  const view = new DataView(metadata.buffer, metadata.byteOffset, metadata.byteLength);
  const signature = (offset: number) => String.fromCharCode(...metadata.subarray(offset, offset + 4));
  const invalid = () => new Error('无法读取 PSB 图层编码布局。');
  const wideLength = (offset: number) => Number(view.getBigUint64(offset));
  const padded = (length: number) => Math.ceil(length / 4) * 4;

  const resourceLength = 30 + view.getUint32(26);
  const maskLengthField = resourceLength + 4 + view.getUint32(resourceLength);
  const maskStart = maskLengthField + 8;
  const maskLength = wideLength(maskLengthField);
  const maskEnd = maskStart + maskLength;
  const globalMaskLength = maskStart + 8 + wideLength(maskStart);
  let block = globalMaskLength + 4 + view.getUint32(globalMaskLength);
  let recordsStart = 0;
  let layerLengthField = 0;
  let layerLength = 0;
  while (block + 12 <= maskEnd) {
    const wide = signature(block) === '8B64';
    const field = block + 8;
    const length = wide ? wideLength(field) : view.getUint32(field);
    const data = field + (wide ? 8 : 4);
    if (data + padded(length) > maskEnd) throw invalid();
    if (signature(block + 4) === 'Lr16' && wide) {
      recordsStart = data;
      layerLengthField = field;
      layerLength = length;
      break;
    }
    block = data + padded(length);
  }
  if (!recordsStart) throw invalid();

  const end = recordsStart + layerLength;
  const count = Math.abs(view.getInt16(recordsStart));
  const lengths: { field: number; id: number; original: number }[] = [];
  let position = recordsStart + 2;
  for (let i = 0; i < count; i++) {
    position += 16; // layer rectangle
    const planes = view.getUint16(position);
    position += 2;
    for (let j = 0; j < planes; j++) {
      lengths.push({ field: position + 2, id: view.getInt16(position), original: wideLength(position + 2) });
      position += 10;
    }
    position += 12; // blend signature/key, opacity, clipping and flags
    position += 4 + view.getUint32(position);
    if (position > end) throw invalid();
  }

  const firstPlane = position;
  const parts: (Uint8Array<ArrayBuffer> | T)[] = [metadata.subarray(0, firstPlane)];
  const used = new Set<number>();
  let delta = 0;
  for (const { field, id, original } of lengths) {
    if (original < 2 || position + original > end) throw invalid();
    if (original === 8 && view.getUint16(position) === 3 && view.getUint16(position + 2) === marker) {
      const index = view.getUint32(position + 4);
      const source = channels[index];
      if (!source || source.id !== id || used.has(index)) throw invalid();
      used.add(index);
      view.setBigUint64(field, BigInt(source.bytes.size + 2));
      parts.push(metadata.subarray(position, position + 2), source.bytes);
      delta += source.bytes.size - 6;
    } else {
      parts.push(metadata.subarray(position, position + original));
    }
    position += original;
  }
  if (position !== end || used.size !== channels.length) throw invalid();

  const expandedLength = layerLength + delta;
  const padding = padded(expandedLength) - expandedLength;
  if (padding) parts.push(new Uint8Array(padding));
  parts.push(metadata.subarray(recordsStart + padded(layerLength), mergedStart));
  const added = padded(expandedLength) - padded(layerLength);
  view.setBigUint64(layerLengthField, BigInt(expandedLength));
  view.setBigUint64(maskLengthField, BigInt(maskLength + added));
  return { parts, length: mergedStart + added };
}
