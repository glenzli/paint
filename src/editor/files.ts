import { invoke, isTauri } from '@tauri-apps/api/core';
import { iccAssetType } from './color';
import { blobByteSource, cancelFileStream, closeFileRead, fileByteSource, fileProjectSource, readFileStream, stagedFileStream, writeFileStream,
  type FileTicket, type ReadTicket } from './file-stream';
import { MAX_PSB_BYTES } from './photoshop-wide-export';
import { MAX_FILE_BYTES, MAX_PROJECT_BYTES } from './project';

type FileKind = 'document' | 'image' | 'proposal' | 'lut' | 'icc';
export const projectExtension = 'paint';

const exchangeFormats = { ora: 'image/openraster', psd: 'image/vnd.adobe.photoshop', psb: 'image/vnd.adobe.photoshop' };

const formats: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif',
  gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', json: 'application/json',
  [projectExtension]: 'application/x-paint-project',
  ...exchangeFormats,
  cube: 'application/x-cube', icc: iccAssetType, icm: iccAssetType,
};

export function fileExtension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function fileType(name: string) {
  return formats[fileExtension(name)] ?? '';
}

export function confirmDiscard(close = false): Promise<boolean> {
  if (isTauri()) return invoke<boolean>('confirm_discard', { close });
  return Promise.resolve(window.confirm(close ? '画布有未保存的更改。关闭窗口？' : '画布有未保存的更改。切换到另一个文档？'));
}

const imageExtensions = Object.keys(formats).filter(extension => !Object.hasOwn(exchangeFormats, extension) && formats[extension].startsWith('image/'));

export function chooseFile(kind: FileKind): Promise<File | null> {
  if (isTauri()) return nativeOpen(kind);
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.hidden = true;
    input.type = 'file';
    const extensions = kind === 'image' ? imageExtensions : kind === 'proposal' ? ['json']
      : kind === 'lut' ? ['cube'] : kind === 'icc' ? ['icc', 'icm'] : [...imageExtensions, projectExtension, ...Object.keys(exchangeFormats)];
    input.accept = extensions.map(extension => '.' + extension).join(',');
    document.body.append(input);
    function finish(file: File | null) {
      input.remove();
      resolve(file);
    }
    input.addEventListener('change', () => finish(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => finish(null), { once: true });
    input.click();
  });
}

async function nativeOpen(kind: FileKind) {
  const ticket = await invoke<ReadTicket | null>('open_file', { kind });
  return ticket ? readTicketFile(ticket) : null;
}

async function readTicketFile(ticket: ReadTicket) {
  return new File([await readFileStream(ticket)], ticket.name, { type: fileType(ticket.name) });
}

export async function chooseDocument() {
  if (isTauri()) {
    const ticket = await invoke<ReadTicket | null>('open_file', { kind: 'document' });
    return ticket && { ...fileByteSource(ticket), name: ticket.name, file: () => readTicketFile(ticket),
      project: fileProjectSource(ticket), snapshot: ticket.snapshot, close: () => closeFileRead(ticket).catch(() => undefined) };
  }
  const file = await chooseFile('document');
  return file && { ...blobByteSource(file), name: file.name, file: async () => file,
    project: file, snapshot: false, close: async () => undefined };
}

export async function saveFile(blob: Blob, name: string): Promise<string | null> {
  if (isTauri()) {
    if (blob.size > MAX_FILE_BYTES) throw new Error('请使用分块保存大型文件。');
    const encoded = new TextEncoder().encode(name);
    const header = new ArrayBuffer(2);
    new DataView(header).setUint16(0, encoded.length, true);
    const packet = await new Blob([header, encoded, blob]).arrayBuffer();
    return invoke<string | null>('save_file', packet);
  }
  const extension = fileExtension(name);
  const limit = extension === projectExtension ? MAX_PROJECT_BYTES : extension === 'psb' ? MAX_PSB_BYTES : MAX_FILE_BYTES;
  if (blob.size > limit) throw new Error('文件超过可保存的大小。');
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return name;
}

export async function prepareFileSave(name: string) {
  if (!isTauri()) {
    return { name, write: (blob: Blob) => saveFile(blob, name), staged: undefined, cancel: async () => undefined };
  }
  const ticket = await invoke<FileTicket | null>('start_file_stream', { name });
  if (!ticket) return null;
  return { name: ticket.name, write: (blob: Blob) => writeFileStream(ticket, blob), staged: stagedFileStream(ticket),
    cancel: () => cancelFileStream(ticket) };
}
