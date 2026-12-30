import { type ByteSource } from './file-stream';
import { PsbCursor, readPsbRange, type PsbChannel } from './photoshop-range';

const readChunk = 1024 * 1024;
const invalidPlane = () => new Error('PSB 通道尺寸或压缩数据无效。');
type RowWriter = (bytes: Uint8Array, row: number, predicted: boolean) => void;

function unpackRle(bytes: Uint8Array, row: Uint8Array) {
  let input = 0;
  let output = 0;
  while (input < bytes.length && output < row.length) {
    const tag = bytes[input++];
    if (tag < 128) {
      const count = tag + 1;
      if (input + count > bytes.length || output + count > row.length) throw invalidPlane();
      row.set(bytes.subarray(input, input + count), output);
      input += count;
      output += count;
    } else if (tag > 128) {
      const count = 257 - tag;
      if (input >= bytes.length || output + count > row.length) throw invalidPlane();
      row.fill(bytes[input++], output, output + count);
      output += count;
    }
  }
  if (output !== row.length) throw invalidPlane();
}

async function readRows(source: ByteSource, range: Pick<PsbChannel, 'offset' | 'size'>,
  width: number, height: number, write: RowWriter) {
  if (range.size < 2) throw invalidPlane();
  const offset = range.offset + 2;
  const end = range.offset + range.size;
  const compression = new DataView((await readPsbRange(source, range.offset, 2)).buffer).getUint16(0);
  const bytesPerRow = width * 2;
  const row = new Uint8Array(bytesPerRow);
  if (compression === 1) {
    if (offset + height * 4 > end) throw invalidPlane();
    const lengths = new DataView((await readPsbRange(source, offset, height * 4)).buffer);
    const cursor = new PsbCursor(source, offset + height * 4, end);
    for (let index = 0; index < height; index++) {
      const length = lengths.getUint32(index * 4);
      if (length > bytesPerRow * 2 + 2) throw invalidPlane();
      unpackRle(await cursor.take(length), row);
      write(row, index, false);
    }
    if (cursor.offset !== end) throw invalidPlane();
    return;
  }
  if (compression !== 0 && compression !== 2 && compression !== 3) throw invalidPlane();
  if (compression === 0 && end - offset !== bytesPerRow * height) throw invalidPlane();

  let position = offset;
  let written = 0;
  let used = 0;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (position === end) { controller.close(); return; }
      const length = Math.min(readChunk, end - position);
      controller.enqueue(await readPsbRange(source, position, length));
      position += length;
    },
  });
  const bytes = compression === 0 ? input : input.pipeThrough(new DecompressionStream('deflate'));
  await bytes.pipeTo(new WritableStream<Uint8Array>({
    write(chunk) {
      let start = 0;
      if (used) {
        const length = Math.min(bytesPerRow - used, chunk.length);
        row.set(chunk.subarray(0, length), used);
        used += length;
        start += length;
        if (used < bytesPerRow) return;
        if (written >= height) throw invalidPlane();
        write(row, written++, compression === 3);
        used = 0;
      }
      while (start + bytesPerRow <= chunk.length) {
        if (written >= height) throw invalidPlane();
        write(chunk.subarray(start, start + bytesPerRow), written++, compression === 3);
        start += bytesPerRow;
      }
      used = chunk.length - start;
      if (used) row.set(chunk.subarray(start));
    },
  }));
  if (written !== height || used) throw invalidPlane();
}

function unpackWords(row: Uint8Array, into: Uint16Array, offset: number, stride: number, predicted: boolean) {
  let previous = 0;
  for (let i = 0; i < row.length; i += 2) {
    const word = row[i] * 256 + row[i + 1];
    const value = predicted ? (previous + word) & 0xffff : word;
    into[offset] = value;
    previous = value;
    offset += stride;
  }
}

export async function readPsbPlane(source: ByteSource, channel: PsbChannel, width: number, height: number,
  into: Uint16Array, stride = 1, component = 0) {
  await readRows(source, channel, width, height, (row, index, predicted) => {
    unpackWords(row, into, index * width * stride + component, stride, predicted);
  });
}

export async function readPsbComposite(source: ByteSource, offset: number, width: number, height: number,
  channels: number, alpha: boolean) {
  const pixels = new Uint16Array(width * height * 4);
  if (!alpha || channels === 3) for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0xffff;
  await readRows(source, { offset, size: source.size - offset }, width, height * channels, (row, index, predicted) => {
    const channel = Math.floor(index / height);
    if (channel < (alpha ? 4 : 3)) unpackWords(row, pixels, (index % height) * width * 4 + channel, 4, predicted);
  });
  return { width, height, data: pixels };
}
