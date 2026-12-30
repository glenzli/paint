import { invoke, isTauri } from '@tauri-apps/api/core';
import { type NativeFileRange } from './file-stream';
import { checkImageSize } from './image-size';

export const P3_16 = 'display-p3-16' as const;
export const rgba16AssetType = 'application/x-paint-rgba16-deflate';
export const U16_MAX = 65535;
export type RGB16 = readonly [number, number, number];

const SRGB_TO_P3 = [
  [0.822461969, 0.177538031, 0], [0.033194199, 0.966805801, 0], [0.017082631, 0.072397441, 0.910519928],
];
const P3_TO_SRGB = [
  [1.224940176, -0.224940176, 0], [-0.042056955, 1.042056955, 0], [-0.019637554, -0.078636046, 1.098273600],
];

function toLinear(value: number) { return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; }
function encode(value: number) { return value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055; }

function convert(r: number, g: number, b: number, matrix: number[][]) {
  const [lr, lg, lb] = [toLinear(r), toLinear(g), toLinear(b)];
  return matrix.map(([x, y, z]) => Math.min(1, Math.max(0, encode(x * lr + y * lg + z * lb))));
}

export function p3ToSrgb(r: number, g: number, b: number) { return convert(r, g, b, P3_TO_SRGB); }

export function srgbToP3(r: number, g: number, b: number) { return convert(r, g, b, SRGB_TO_P3); }

export function workingHex(color: string, toP3: boolean) {
  const [r, g, b] = [1, 3, 5].map(offset => Number.parseInt(color.slice(offset, offset + 2), 16) / 255);
  const channels = toP3 ? srgbToP3(r, g, b) : p3ToSrgb(r, g, b);
  return '#' + channels.map(value => Math.round(value * 255).toString(16).padStart(2, '0')).join('');
}

export const workingRgbGlsl = `
float rgbLinear(float c) { return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4); }
float rgbEncode(float c) { return c <= 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1.0 / 2.4) - 0.055; }
vec3 convertWorkingRgb(vec3 c, bool toP3) {
  vec3 linearRgb = vec3(rgbLinear(c.r), rgbLinear(c.g), rgbLinear(c.b));
  vec3 mapped = toP3
    ? vec3(dot(linearRgb, vec3(.822461969,.177538031,0)), dot(linearRgb, vec3(.033194199,.966805801,0)), dot(linearRgb, vec3(.017082631,.072397441,.910519928)))
    : vec3(dot(linearRgb, vec3(1.224940176,-.224940176,0)), dot(linearRgb, vec3(-.042056955,1.042056955,0)), dot(linearRgb, vec3(-.019637554,-.078636046,1.098273600)));
  return clamp(vec3(rgbEncode(mapped.r), rgbEncode(mapped.g), rgbEncode(mapped.b)), 0.0, 1.0);
}
`;

export async function readP3Pixels(file: Blob | NativeFileRange) {
  if (!isTauri()) throw new Error('Display P3 16 位原图解码需要 macOS 桌面版。');
  const result = file instanceof Blob
    ? await invoke<ArrayBuffer>('decode_p3_image', await file.arrayBuffer())
    : await invoke<ArrayBuffer>('decode_p3_snapshot_range', { range: { fileId: file.fileId, offset: file.offset, size: file.size } });
  if (result.byteLength < 8) throw new Error('16 位像素数据不完整。');
  const header = new DataView(result);
  const width = header.getUint32(0, true);
  const height = header.getUint32(4, true);
  checkImageSize(width, height);
  const byteLength = width * height * 8;
  if (result.byteLength === 8 + byteLength) return { width, height, pixels: new Uint16Array(result, 8) };
  if (result.byteLength !== 12) throw new Error('16 位像素尺寸不匹配。');
  const id = header.getUint32(8, true);
  try {
    const bytes = new Uint8Array(byteLength);
    for (let offset = 0; offset < bytes.length;) {
      const block = await invoke<ArrayBuffer>('read_p3_pixels_chunk', { id, offset });
      if (!block.byteLength || block.byteLength > bytes.length - offset) throw new Error('16 位像素分块不完整。');
      bytes.set(new Uint8Array(block), offset);
      offset += block.byteLength;
    }
    return { width, height, pixels: new Uint16Array(bytes.buffer) };
  } finally {
    await invoke('close_p3_pixels', { id }).catch(() => undefined);
  }
}

export async function is16BitPng(file: Blob) {
  const bytes = new Uint8Array(await file.slice(0, 25).arrayBuffer());
  return bytes.length === 25 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
    && bytes[12] === 73 && bytes[13] === 72 && bytes[14] === 68 && bytes[15] === 82 && bytes[24] === 16;
}
