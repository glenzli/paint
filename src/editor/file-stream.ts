import { invoke } from '@tauri-apps/api/core';

export const fileChunkBytes = 4 * 1024 * 1024;
const copyBytes = 16 * 1024 * 1024;

export interface FileTicket { id: number; name: string }
export interface ReadTicket extends FileTicket { length: number }
export interface ByteSource {
  size: number;
  read(offset: number, length: number): Promise<ArrayBuffer>;
}

export interface StagedRange { offset: number; size: number }
export type StagedPart = Uint8Array<ArrayBuffer> | StagedRange;

export function closeFileRead(ticket: ReadTicket) {
  return invoke('close_file_read', { id: ticket.id });
}

export function fileByteSource(ticket: ReadTicket): ByteSource {
  return { size: ticket.length, async read(offset, length) {
    const chunk = await invoke<ArrayBuffer>('read_file_stream_range', { id: ticket.id, offset, length });
    if (chunk.byteLength !== length) throw new Error('读取的文件分块不完整。');
    return chunk;
  } };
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

function filePacket(ticket: FileTicket) {
  const header = new DataView(new ArrayBuffer(4));
  header.setUint32(0, ticket.id, true);
  return (chunk: BlobPart) => new Blob([header.buffer, chunk]).arrayBuffer();
}

export function stagedFileStream(ticket: FileTicket) {
  const packet = filePacket(ticket);
  return {
    stage: async (bytes: Uint8Array<ArrayBuffer>) => invoke<number>('stage_file_stream_chunk', await packet(bytes)),
    async finish(parts: StagedPart[]) {
      for (const part of parts) {
        if (part instanceof Uint8Array) {
          for (let start = 0; start < part.length; start += fileChunkBytes) {
            await invoke('append_file_stream', await packet(part.subarray(start, start + fileChunkBytes)));
          }
        } else {
          for (let copied = 0; copied < part.size; copied += copyBytes) {
            await invoke('copy_file_stream_range', { id: ticket.id, offset: part.offset + copied,
              length: Math.min(copyBytes, part.size - copied) });
          }
        }
      }
      await invoke('finish_file_stream', { id: ticket.id });
    },
  };
}

export async function writeFileStream(ticket: FileTicket, blob: Blob) {
  const packet = filePacket(ticket);
  try {
    for (let offset = 0; offset < blob.size; offset += fileChunkBytes) {
      await invoke('append_file_stream', await packet(blob.slice(offset, offset + fileChunkBytes)));
    }
    await invoke('finish_file_stream', { id: ticket.id });
  } catch (error) {
    await cancelFileStream(ticket).catch(() => undefined);
    throw error;
  }
}
