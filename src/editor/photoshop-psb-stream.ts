import { fileChunkBytes, type StagedRange } from './file-stream';
import { type StageReply } from './photoshop-writer';

export type PsbPlaneKind = 'layer' | 'mask' | 'preview';
export interface StagedPlane { size: number; ranges: StagedRange[] }

const maxSample = 0xffff;
type Bytes = Uint8Array<ArrayBuffer>;

export class PsbSpool {
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly port: MessagePort) {}

  append(bytes: Bytes) {
    const size = bytes.length;
    const result = this.pending.then(() => new Promise<StagedRange>((resolve, reject) => {
      this.port.onmessage = ({ data }: MessageEvent<StageReply>) => {
        if ('error' in data) reject(new Error(data.error));
        else resolve({ offset: data.offset, size });
      };
      this.port.postMessage(bytes, [bytes.buffer]);
    }));
    // Several channel encoders can flush at once. Keep the file IPC sequential.
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }
}

class PlaneEncoder {
  private readonly output: StagedPlane = { size: 0, ranges: [] };
  private readonly writer: WritableStreamDefaultWriter<Bytes>;
  private readonly drained: Promise<void>;
  private buffer?: Bytes;
  private used = 0;

  constructor(private readonly spool: PsbSpool, deflate: boolean, private readonly capacity: number) {
    const sink = new WritableStream<Bytes>({
      write: data => this.writeToSpool(data),
      close: () => this.flush(),
    });
    if (deflate) {
      const stream = new CompressionStream('deflate');
      this.writer = stream.writable.getWriter();
      this.drained = stream.readable.pipeTo(sink);
      void this.drained.catch(() => undefined);
    } else {
      this.writer = sink.getWriter();
      this.drained = Promise.resolve();
    }
  }

  write(bytes: Bytes) { return this.writer.write(bytes); }

  async finish() {
    try {
      await this.writer.close();
      await this.drained;
      return this.output;
    } finally {
      this.writer.releaseLock();
    }
  }

  private async writeToSpool(data: Bytes) {
    for (let start = 0; start < data.length;) {
      const buffer = this.buffer ??= new Uint8Array(this.capacity);
      const length = Math.min(buffer.length - this.used, data.length - start);
      buffer.set(data.subarray(start, start + length), this.used);
      this.used += length;
      start += length;
      if (this.used === buffer.length) await this.flush();
    }
  }

  private async flush() {
    if (!this.buffer || !this.used) return;
    const range = await this.spool.append(this.buffer.subarray(0, this.used));
    const previous = this.output.ranges.at(-1);
    if (previous && previous.offset + previous.size === range.offset) previous.size += range.size;
    else this.output.ranges.push(range);
    this.output.size += range.size;
    this.used = 0;
    this.buffer = undefined;
  }
}

export class PsbRows {
  private readonly planes: PlaneEncoder[];
  private alpha?: PlaneEncoder;
  private rows = 0;

  constructor(private readonly spool: PsbSpool, readonly kind: PsbPlaneKind, readonly width: number, readonly height: number) {
    this.planes = Array.from({ length: kind === 'mask' ? 1 : 3 }, () => this.plane());
  }

  async write(samples: Uint16Array) {
    const components = this.kind === 'mask' ? 1 : 4;
    const rowWords = this.width * components;
    const rows = samples.length / rowWords;
    if (!rows || !Number.isInteger(rows) || this.rows + rows > this.height) throw new Error('PSB 像素分带尺寸无效。');
    const zip = this.kind !== 'preview';
    if (components === 4 && !this.alpha) {
      for (let i = 3; i < samples.length; i += 4) {
        if (samples[i] !== maxSample) {
          await this.startAlpha();
          break;
        }
      }
    }
    const encoders = this.alpha ? [...this.planes, this.alpha] : this.planes;
    const band = encoders.map(() => new Uint8Array(rows * this.width * 2));
    const previous = new Uint16Array(encoders.length);
    for (let row = 0; row < rows; row++) {
      previous.fill(0);
      for (let x = 0; x < this.width; x++) {
        const position = row * this.width + x;
        const offset = position * components;
        const alpha = components === 4 ? samples[offset + 3] : maxSample;
        for (let channel = 0; channel < band.length; channel++) {
          let sample = samples[offset + channel];
          if (channel < 3 && alpha > 0 && alpha < maxSample) {
            sample = Math.min(maxSample, Math.round(sample * maxSample / alpha));
            // The raw merged image has the white matte expected by Photoshop.
            if (!zip) sample = Math.round(sample * (alpha / maxSample) + maxSample * (1 - alpha / maxSample));
          }
          const word = zip ? (sample - previous[channel]) & maxSample : sample;
          band[channel][position * 2] = word >>> 8;
          band[channel][position * 2 + 1] = word;
          previous[channel] = sample;
        }
      }
    }
    this.rows += rows;
    await Promise.all(encoders.map((encoder, index) => encoder.write(band[index])));
  }

  async finish() {
    if (this.rows !== this.height) throw new Error('PSB 像素分带不完整。');
    return Promise.all((this.alpha ? [...this.planes, this.alpha] : this.planes).map(encoder => encoder.finish()));
  }

  private plane() {
    return new PlaneEncoder(this.spool, this.kind !== 'preview', Math.min(fileChunkBytes, this.width * this.height * 2));
  }

  private async startAlpha() {
    const zip = this.kind !== 'preview';
    const encoder = this.alpha = this.plane();
    const stride = this.width * 2;
    const stripe = new Uint8Array(Math.min(this.rows, 32) * stride);
    if (zip) for (let offset = 0; offset < stripe.length; offset += stride) stripe.fill(255, offset, offset + 2);
    else stripe.fill(255);
    for (let row = 0; row < this.rows; row += 32) {
      await encoder.write(stripe.subarray(0, Math.min(32, this.rows - row) * stride));
    }
  }
}
