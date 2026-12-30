import { type Layer, type LayerMaskData, type PixelData, type Psd } from 'ag-psd';
import { type stagedFileStream, type StagedPart } from './file-stream';
import { type PsbPlaneKind } from './photoshop-psb-stream';

export type WriteLayer = Omit<Layer, 'imageData' | 'children' | 'mask'> & {
  pixels?: number;
  packed?: number;
  children?: WriteLayer[];
  mask?: Omit<LayerMaskData, 'imageData'> & { pixels: number };
};
export type WriteDocument = Omit<Psd, 'imageData' | 'children'> & { pixels: number; children: WriteLayer[] };

export type WriteRequest =
  | { kind: 'stage-port'; port: MessagePort }
  | { kind: 'store'; id: number; image: PixelData; premultiplied: boolean }
  | { kind: 'allocate'; id: number; width: number; height: number }
  | { kind: 'copy'; id: number; offset: number; data: Uint16Array<ArrayBuffer> }
  | { kind: 'unpremultiply'; id: number }
  | { kind: 'coverage'; id: number; width: number; height: number; data: Uint16Array<ArrayBuffer> }
  | { kind: 'start-psb-rows'; id: number; plane: PsbPlaneKind; width: number; height: number }
  | { kind: 'write-psb-rows'; data: Uint16Array<ArrayBuffer> }
  | { kind: 'finish-psb-rows' }
  | { kind: 'pack'; id: number; pixels?: number; mask?: number; psb: boolean; stagedPixels?: number }
  | { kind: 'encode'; document: WriteDocument; psb: boolean };

export type WriteReply = { blob?: Blob; parts?: StagedPart[]; recycled?: ArrayBuffer; error?: string };
export type StageReply = { offset: number } | { error: string };

const copyWords = 2 * 1024 * 1024;

export class PhotoshopWriter {
  private readonly worker = new Worker(new URL('./photoshop.worker.ts', import.meta.url), { type: 'module' });
  private readonly spoolPort?: MessagePort;
  private rowBuffer?: ArrayBuffer;
  private next = 0;

  constructor(private readonly output?: ReturnType<typeof stagedFileStream>) {
    if (!output) return;
    const { port1, port2 } = new MessageChannel();
    this.spoolPort = port1;
    port1.onmessage = async ({ data }: MessageEvent<Uint8Array<ArrayBuffer>>) => {
      try { port1.postMessage({ offset: await output.stage(data) } satisfies StageReply); }
      catch (error) { port1.postMessage({ error: String(error) } satisfies StageReply); }
    };
    this.worker.postMessage({ kind: 'stage-port', port: port2 } satisfies WriteRequest, [port2]);
  }

  get stagesPsb() { return Boolean(this.output); }

  private send(request: WriteRequest, transfer: Transferable[] = []) {
    return new Promise<WriteReply>((resolve, reject) => {
      this.worker.onmessage = (event: MessageEvent<WriteReply>) => {
        if (event.data.error) reject(new Error(event.data.error));
        else resolve(event.data);
      };
      this.worker.onerror = event => reject(new Error(event.message || 'Photoshop 编码线程未能运行。'));
      this.worker.onmessageerror = () => reject(new Error('无法读取 Photoshop 编码线程的数据。'));
      this.worker.postMessage(request, transfer);
    });
  }

  async store(image: PixelData, premultiplied = false) {
    const id = this.next++;
    const data = image.data.buffer instanceof ArrayBuffer ? image.data : image.data.slice();
    await this.send({ kind: 'store', id, image: { width: image.width, height: image.height, data }, premultiplied },
      [data.buffer as ArrayBuffer]);
    return id;
  }

  async copyWide(width: number, height: number, source: Uint16Array<ArrayBuffer>) {
    const id = this.next++;
    await this.send({ kind: 'allocate', id, width, height });
    for (let offset = 0; offset < source.length; offset += copyWords) {
      const data = source.slice(offset, offset + copyWords);
      await this.send({ kind: 'copy', id, offset, data }, [data.buffer]);
    }
    await this.send({ kind: 'unpremultiply', id });
    return id;
  }

  async storeCoverage(width: number, height: number, data: Uint16Array<ArrayBuffer>) {
    const id = this.next++;
    await this.send({ kind: 'coverage', id, width, height, data }, [data.buffer]);
    return id;
  }

  async streamPsb(plane: PsbPlaneKind, width: number, height: number,
    rows: (write: (data: Uint16Array<ArrayBuffer>) => Promise<void>, allocate: (words: number) => Uint16Array<ArrayBuffer>) => Promise<void>) {
    const id = this.next++;
    await this.send({ kind: 'start-psb-rows', id, plane, width, height });
    await rows(async data => {
      const reusable = data.buffer === this.rowBuffer;
      const { recycled } = await this.send({ kind: 'write-psb-rows', data }, [data.buffer]);
      if (reusable) this.rowBuffer = recycled;
    }, words => {
      const bytes = words * Uint16Array.BYTES_PER_ELEMENT;
      if (!this.rowBuffer || this.rowBuffer.byteLength < bytes) this.rowBuffer = new ArrayBuffer(bytes);
      return new Uint16Array(this.rowBuffer, 0, words);
    });
    await this.send({ kind: 'finish-psb-rows' });
    return id;
  }

  async encode(document: WriteDocument, psb: boolean) {
    const { blob, parts } = await this.send({ kind: 'encode', document, psb });
    if (parts && this.output) {
      await this.output.finish(parts);
      return null;
    }
    if (!blob) throw new Error('Photoshop 编码线程未返回文件。');
    return blob;
  }

  async pack(pixels: number | undefined, mask: number | undefined, psb: boolean, stagedPixels?: number) {
    const id = this.next++;
    await this.send({ kind: 'pack', id, pixels, mask, psb, stagedPixels });
    return id;
  }

  dispose() {
    this.spoolPort?.close();
    this.worker.terminate();
  }
}
