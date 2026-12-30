import { invoke } from '@tauri-apps/api/core';

export const fileChunkBytes = 4 * 1024 * 1024;

export interface FileTicket { id: number; name: string }
export interface ReadTicket extends FileTicket { length: number; snapshot: boolean }
export interface ByteSource {
  size: number;
  read(offset: number, length: number): Promise<ArrayBuffer>;
}

export interface StagedRange { offset: number; size: number }
export type StagedPart = Uint8Array<ArrayBuffer> | StagedRange;

export interface NativeFileRange { fileId: number; offset: number; size: number }
export interface NativeFileAsset extends NativeFileRange { type: string }
export type FileAsset = Blob | NativeFileAsset;

const assetOrigins = new WeakMap<Blob, NativeFileRange>();

export function assetOrigin(asset: FileAsset): NativeFileRange | undefined {
  return asset instanceof Blob ? assetOrigins.get(asset) : asset;
}

export function closeFileRead(ticket: ReadTicket) {
  return invoke<void>('close_file_read', { id: ticket.id });
}

export function fileByteSource(ticket: ReadTicket): ByteSource {
  return { size: ticket.length, async read(offset, length) {
    const chunk = await invoke<ArrayBuffer>('read_file_stream_range', { id: ticket.id, offset, length });
    if (chunk.byteLength !== length) throw new Error('读取的文件分块不完整。');
    return chunk;
  } };
}

export function fileProjectSource(ticket: ReadTicket) {
  return {
    size: ticket.length,
    slice: (start: number, end: number, type = '') => readFileRangeBlob(ticket.id, start, end - start, type),
    asset: (start: number, end: number, type: string): NativeFileAsset | undefined => ticket.snapshot
      ? { fileId: ticket.id, offset: start, size: end - start, type }
      : undefined,
  };
}

async function readFileRangeBlob(fileId: number, offset: number, size: number, type: string) {
  const parts: Blob[] = [];
  for (let done = 0; done < size; done += fileChunkBytes) {
    const length = Math.min(fileChunkBytes, size - done);
    const chunk = await invoke<ArrayBuffer>('read_file_stream_range', { id: fileId, offset: offset + done, length });
    if (chunk.byteLength !== length) throw new Error('读取的文件分块不完整。');
    parts.push(new Blob([chunk]));
  }
  return new Blob(parts, { type });
}

export async function readFileAsset(asset: FileAsset) {
  if (asset instanceof Blob) return asset;
  const blob = await readFileRangeBlob(asset.fileId, asset.offset, asset.size, asset.type);
  assetOrigins.set(blob, asset);
  return blob;
}

export function blobByteSource(blob: Blob): ByteSource {
  return { size: blob.size, read: (offset, length) => blob.slice(offset, offset + length).arrayBuffer() };
}

export async function readFileStream(ticket: ReadTicket) {
  const parts: Blob[] = [];
  let bytes = 0;
  try {
    while (bytes < ticket.length) {
      const chunk = await invoke<ArrayBuffer>('read_file_stream_chunk', { id: ticket.id });
      if (!chunk.byteLength || chunk.byteLength > fileChunkBytes || bytes + chunk.byteLength > ticket.length) {
        throw new Error('读取的文件分块不完整。');
      }
      parts.push(new Blob([chunk]));
      bytes += chunk.byteLength;
    }
    return new Blob(parts);
  } finally {
    await closeFileRead(ticket).catch(() => undefined);
  }
}

export function cancelFileStream(ticket: FileTicket) {
  return invoke('cancel_file_stream', { id: ticket.id });
}

function filePacket(ticket: Pick<FileTicket, 'id'>) {
  const header = new DataView(new ArrayBuffer(4));
  header.setUint32(0, ticket.id, true);
  return (chunk: BlobPart) => new Blob([header.buffer, chunk]).arrayBuffer();
}

export async function appendFileChunks(ticket: Pick<FileTicket, 'id'>, blob: Blob, command: 'append_file_stream' | 'append_recovery_chunk') {
  const packet = filePacket(ticket);
  for (let offset = 0; offset < blob.size; offset += fileChunkBytes) {
    await invoke(command, await packet(blob.slice(offset, offset + fileChunkBytes)));
  }
}

export function stagedFileStream(ticket: FileTicket) {
  return {
    stage(bytes: Uint8Array<ArrayBuffer>) {
      const data = new Uint8Array(4 + bytes.length);
      new DataView(data.buffer).setUint32(0, ticket.id, true);
      data.set(bytes, 4);
      return invoke<number>('stage_file_stream_chunk', data.buffer);
    },
    finish(parts: StagedPart[]) {
      return invoke('assemble_file_stream', { id: ticket.id, parts: parts.map(part => part instanceof Uint8Array
        ? { kind: 'bytes', bytes: Array.from(part) } : { kind: 'range', ...part }) });
    },
  };
}

export async function writeFileStream(ticket: FileTicket, blob: Blob) {
  try {
    await appendFileChunks(ticket, blob, 'append_file_stream');
    await invoke('finish_file_stream', { id: ticket.id });
  } catch (error) {
    await cancelFileStream(ticket).catch(() => undefined);
    throw error;
  }
}
