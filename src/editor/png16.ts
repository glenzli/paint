import { checkImageSize } from './image-size';

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});
const textEncoder = new TextEncoder();

async function chunk(type: string, body: Blob) {
  const header = new DataView(new ArrayBuffer(8));
  header.setUint32(0, body.size);
  new Uint8Array(header.buffer, 4).set(textEncoder.encode(type));
  let crc = 0xffffffff;
  function update(bytes: Uint8Array) {
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  }
  update(new Uint8Array(header.buffer, 4));
  const reader = body.stream().getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    update(value);
  }
  const trailer = new DataView(new ArrayBuffer(4));
  trailer.setUint32(0, crc ^ 0xffffffff);
  return new Blob([header.buffer, body, trailer.buffer]);
}

// PNG carries straight RGB16 samples and the input profile into ImageIO.
export async function encodeProfiledRgba16(width: number, height: number, rgba: Uint16Array,
  profile: Uint8Array<ArrayBuffer> | undefined, premultiplied = false) {
  checkImageSize(width, height);
  if (rgba.length !== width * height * 4) throw new Error('16 位图层像素尺寸无效。');
  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, width);
  header.setUint32(4, height);
  header.setUint8(8, 16);
  header.setUint8(9, 6);
  const tagged = profile
    ? await chunk('iCCP', new Blob([textEncoder.encode('RGB\0\0'),
      await new Response(new Blob([profile]).stream().pipeThrough(new CompressionStream('deflate'))).blob()]))
    : await chunk('sRGB', new Blob([new Uint8Array([1])]));
  let row = 0;
  const stride = width * 8 + 1;
  const rows = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const end = Math.min(row + 16, height);
      const filtered = new Uint8Array((end - row) * stride);
      for (let start = 0; row < end; row++, start += stride) {
        filtered[start] = 1; // PNG Sub filter, predicted separately for the high and low bytes.
        const base = row * width * 4;
        const previous = [0, 0, 0, 0];
        for (let i = 0; i < width * 4; i++) {
          const channel = i % 4;
          let sample = rgba[base + i];
          if (premultiplied && channel < 3) {
            const alpha = rgba[base + i - channel + 3];
            if (alpha && alpha !== 65535) sample = Math.min(65535, Math.round(sample * 65535 / alpha));
          }
          filtered[start + 1 + 2 * i] = (sample >>> 8) - (previous[channel] >>> 8);
          filtered[start + 2 + 2 * i] = sample - previous[channel];
          previous[channel] = sample;
        }
      }
      controller.enqueue(filtered);
      if (row === height) controller.close();
    },
  });
  const pixels = await new Response(rows.pipeThrough(new CompressionStream('deflate'))).blob();
  return new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    await chunk('IHDR', new Blob([header.buffer])), tagged, await chunk('IDAT', pixels), await chunk('IEND', new Blob())],
  { type: 'image/png' });
}
