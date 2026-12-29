import { invoke, isTauri } from '@tauri-apps/api/core';
import { MAX_FILE_BYTES } from './project';

type FileKind = 'document' | 'image' | 'proposal' | 'lut';

const formats: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif',
  gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', json: 'application/json',
  paintdoc: 'application/x-paint-project',
  cube: 'application/x-cube',
};

export function fileType(name: string) {
  return formats[name.split('.').at(-1)?.toLowerCase() ?? ''] ?? '';
}

export function confirmDiscard(close = false): Promise<boolean> {
  if (isTauri()) return invoke<boolean>('confirm_discard', { close });
  return Promise.resolve(window.confirm(close ? '画布有未保存的更改。关闭窗口？' : '画布有未保存的更改。切换到另一个文档？'));
}

const imageExtensions = Object.keys(formats).filter(extension => formats[extension].startsWith('image/'));

export function chooseFile(kind: FileKind): Promise<File | null> {
  if (isTauri()) return nativeOpen(kind);
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.hidden = true;
    input.type = 'file';
    const extensions = kind === 'image' ? imageExtensions : kind === 'proposal' ? ['json']
      : kind === 'lut' ? ['cube'] : [...imageExtensions, 'paintdoc'];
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
  const packet = await invoke<ArrayBuffer>('open_file', { kind });
  if (!packet.byteLength) return null;
  const nameEnd = 2 + new DataView(packet).getUint16(0, true);
  const name = new TextDecoder().decode(new Uint8Array(packet, 2, nameEnd - 2));
  return new File([new Uint8Array(packet, nameEnd)], name, { type: fileType(name) });
}

export async function saveFile(blob: Blob, name: string): Promise<string | null> {
  if (blob.size > MAX_FILE_BYTES) throw new Error('文件超过 512 MB。');
  if (isTauri()) {
    const encoded = new TextEncoder().encode(name);
    const header = new ArrayBuffer(2);
    new DataView(header).setUint16(0, encoded.length, true);
    const packet = await new Blob([header, encoded, blob]).arrayBuffer();
    return invoke<string | null>('save_file', packet);
  }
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
