import { invoke } from '@tauri-apps/api/core';

export const iccAssetType = 'application/vnd.iccprofile';
const maxIccBytes = 4 * 1024 * 1024;

export interface PrintProfile { name: string; data: Blob }
export interface PrintSetup {
  profile: PrintProfile | null;
  intent: 'relative' | 'perceptual';
  paper: boolean;
}

export interface ColorProof {
  name: string;
  edge: number;
  rgb: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
  ink: Uint8Array<ArrayBuffer>;
}

export const defaultPrintSetup: PrintSetup = { profile: null, intent: 'relative', paper: false };

export async function readPrintProfile(name: string, data: Blob): Promise<PrintProfile> {
  if (data.size < 132 || data.size > maxIccBytes) throw new Error('ICC 配置档无效或超过 4 MB。');
  const header = new DataView(await data.slice(0, 40).arrayBuffer());
  const size = header.getUint32(0);
  if (size < 132 || size > data.size || header.getUint32(36) !== 0x61637370) throw new Error('ICC 配置档头部无效。');
  if (header.getUint32(12) !== 0x70727472 || header.getUint32(16) !== 0x434d594b) throw new Error('请选择印刷用的 CMYK 输出 ICC 配置档。');
  return { name: name.trim().slice(0, 200) || 'CMYK ICC', data: data.slice(0, size, iccAssetType) };
}

export function colorAvailable() {
  return invoke<boolean>('color_available');
}

let p3Icc: Promise<Uint8Array<ArrayBuffer>> | undefined;

export function displayP3Profile() {
  p3Icc ??= invoke<ArrayBuffer>('display_p3_profile').then(bytes => new Uint8Array(bytes)).catch(error => {
    p3Icc = undefined;
    throw error;
  });
  return p3Icc;
}

function intentNumber(setup: PrintSetup) { return setup.intent === 'perceptual' ? 1 : 0; }

export async function prepareColorProof(setup: PrintSetup, p3 = false): Promise<ColorProof> {
  const options = new Uint8Array([intentNumber(setup), Number(setup.paper), Number(p3)]);
  const packet = await new Blob([options, ...(setup.profile ? [setup.profile.data] : [])]).arrayBuffer();
  const data = await invoke<ArrayBuffer>('prepare_color_proof', packet);
  if (data.byteLength < 3) throw new Error('打样数据不完整。');
  const header = new DataView(data);
  const labelLength = header.getUint16(0, true);
  const edge = header.getUint8(2);
  const samples = edge ** 3;
  const start = 3 + labelLength;
  const inkStart = start + samples * (p3 ? 6 : 3);
  if (edge < 2 || edge > 65 || data.byteLength !== inkStart + samples * 4) throw new Error('打样数据格式无效。');
  const name = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(data, 3, labelLength));
  return { name: name || setup.profile?.name || '系统通用 CMYK', edge,
    rgb: p3 ? new Uint16Array(data.slice(start, inkStart)) : new Uint8Array(data, start, samples * 3),
    ink: new Uint8Array(data, inkStart, samples * 4) };
}

export async function exportWideImage(name: string, width: number, height: number, pixels: Uint16Array<ArrayBuffer>,
  kind: 'png' | 'tiff' | 'cmyk', setup: PrintSetup) {
  const cmyk = kind === 'cmyk';
  const profile = cmyk ? setup.profile?.data : undefined;
  const fileName = new TextEncoder().encode(`${name} - ${cmyk ? 'CMYK' : 'Display P3'} 16 位.${kind === 'png' ? 'png' : 'tiff'}`);
  const header = new DataView(new ArrayBuffer(16));
  header.setUint32(0, width, true);
  header.setUint32(4, height, true);
  header.setUint32(8, profile?.size ?? 0, true);
  header.setUint16(12, fileName.length, true);
  header.setUint8(14, kind === 'png' ? 0 : cmyk ? 2 : 1);
  header.setUint8(15, intentNumber(setup));
  const packet = await new Blob([header.buffer, ...(profile ? [profile] : []), fileName, pixels]).arrayBuffer();
  return invoke<string | null>('export_p3_image', packet);
}

export async function exportColorTiff(name: string, png: Blob, space: 'rgb' | 'cmyk', setup: PrintSetup) {
  const cmyk = space === 'cmyk';
  const profile = cmyk ? setup.profile?.data : undefined;
  const fileName = new TextEncoder().encode(`${name} - ${cmyk ? 'CMYK' : 'sRGB'}.tiff`);
  const header = new DataView(new ArrayBuffer(8));
  header.setUint32(0, profile?.size ?? 0, true);
  header.setUint16(4, fileName.length, true);
  header.setUint8(6, intentNumber(setup));
  header.setUint8(7, Number(cmyk));
  const packet = await new Blob([header.buffer, ...(profile ? [profile] : []), fileName, png]).arrayBuffer();
  return invoke<string | null>('export_color_tiff', packet);
}

type RGB = readonly [number, number, number];

export function rgbFromHex(hex: string): RGB {
  return [1, 3, 5].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16)) as [number, number, number];
}

export function labD50(rgb: RGB, p3 = false) {
  const [r, g, b] = rgb.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  // Linear sRGB is chromatically adapted from D65 to ICC D50 before conversion to Lab.
  const x = (p3 ? .515102 * r + .291965 * g + .157153 * b : .4360747 * r + .3850649 * g + .1430804 * b) / .96422;
  const y = p3 ? .241182 * r + .692236 * g + .066582 * b : .2225045 * r + .7168786 * g + .0606169 * b;
  const z = (p3 ? -.001049 * r + .0418818 * g + .784377 * b : .0139322 * r + .0971045 * g + .7141733 * b) / .82521;
  const [fx, fy, fz] = [x, y, z].map(value => value > 216 / 24389 ? Math.cbrt(value) : (value * (24389 / 27) + 16) / 116);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function estimateInk(proof: ColorProof, rgb: RGB) {
  const { edge, ink } = proof;
  const [r, g, b] = rgb.map(value => value * (edge - 1) / 255);
  const [red, green, blue] = [r, g, b].map(value => Math.min(edge - 2, Math.floor(value)));
  const fractions = [r - red, g - green, b - blue];
  const channels = [0, 0, 0, 0];
  for (let corner = 0; corner < 8; corner++) {
    const [x, y, z] = [corner & 1, (corner >> 1) & 1, (corner >> 2) & 1];
    const weight = [x, y, z].reduce((product, high, axis) => product * (high ? fractions[axis] : 1 - fractions[axis]), 1);
    const index = (((blue + z) * edge + green + y) * edge + red + x) * 4;
    for (let channel = 0; channel < 4; channel++) channels[channel] += weight * ink[index + channel];
  }
  return channels.map(channel => Math.round(channel * 100 / 255));
}
