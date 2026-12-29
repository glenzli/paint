import { dictionary, numberIn } from './validation';

type Triplet = [number, number, number];
const maxCubeSize = 65;
const maxCubeTextBytes = 18 * 1024 * 1024;
export const cubeAssetType = 'application/x-paint-lut-f32';

export interface Cube {
  name: string;
  size: number;
  min: Triplet;
  max: Triplet;
  entries: Float32Array<ArrayBuffer>;
}

function triplet(input: unknown): Triplet {
  if (!Array.isArray(input) || input.length !== 3) throw new Error('LUT 数值需要三个通道。');
  return input.map(value => numberIn(value, -1e6, 1e6)) as Triplet;
}

function sizeOf(value: unknown) {
  const size = numberIn(value, 2, maxCubeSize);
  if (!Number.isInteger(size)) throw new Error('LUT 网格大小必须是整数。');
  return size;
}

function checkDomain(min: Triplet, max: Triplet) {
  if (min.some((value, channel) => max[channel] <= value)) throw new Error('LUT 输入范围无效。');
}

export async function readCube(file: File): Promise<Cube> {
  if (file.size > maxCubeTextBytes) throw new Error('LUT 文件超过 18 MB。');
  let name = file.name.replace(/\.cube$/i, '');
  let size = 0;
  let min: Triplet = [0, 0, 0];
  let max: Triplet = [1, 1, 1];
  let entries: Cube['entries'] | undefined;
  let count = 0;
  const seen = new Set<string>();
  for (const sourceLine of (await file.text()).split(/\r?\n/)) {
    const quotedTitle = /^\s*TITLE\s+"([^"]+)"\s*(?:#.*)?$/.exec(sourceLine);
    const line = sourceLine.split('#', 1)[0].trim();
    if (!line) continue;
    const [tag, ...args] = line.split(/\s+/);
    if (tag === 'LUT_1D_SIZE') throw new Error('请选择三维 .cube 查找表。');
    if (['TITLE', 'LUT_3D_SIZE', 'DOMAIN_MIN', 'DOMAIN_MAX', 'LUT_3D_INPUT_RANGE'].includes(tag)) {
      if (count || seen.has(tag)) throw new Error('LUT 头部需要在数据之前各出现一次。');
      seen.add(tag);
      if (tag === 'TITLE') {
        name = quotedTitle?.[1] || args.join(' ');
      } else if (tag === 'LUT_3D_SIZE' && args.length === 1) {
        size = sizeOf(Number(args[0]));
        entries = new Float32Array(size ** 3 * 3);
      } else if (tag === 'DOMAIN_MIN') {
        min = triplet(args.map(Number));
      } else if (tag === 'DOMAIN_MAX') {
        max = triplet(args.map(Number));
      } else if (tag === 'LUT_3D_INPUT_RANGE' && args.length === 2) {
        min = triplet(Array(3).fill(Number(args[0])));
        max = triplet(Array(3).fill(Number(args[1])));
      } else {
        throw new Error('LUT 头部格式无效。');
      }
    } else {
      if (!entries || count >= entries.length) throw new Error('LUT 数据与声明的网格大小不匹配。');
      entries.set(triplet([tag, ...args].map(Number)), count);
      count += 3;
    }
  }
  if (!entries || count !== entries.length) throw new Error('LUT 数据与声明的网格大小不匹配。');
  checkDomain(min, max);
  return { name: name.trim().slice(0, 200) || '颜色查找表', size, min, max, entries };
}

export function unpackCube(metadata: unknown, bytes: ArrayBuffer): Cube {
  const source = dictionary(metadata);
  const size = sizeOf(source.size);
  const min = triplet(source.min);
  const max = triplet(source.max);
  checkDomain(min, max);
  if (typeof source.name !== 'string' || source.name.length > 200 || bytes.byteLength !== size ** 3 * 12) {
    throw new Error('项目查找表数据无效。');
  }
  const entries = new Float32Array(bytes);
  if (entries.some(value => !Number.isFinite(value) || Math.abs(value) > 1e6)) throw new Error('项目查找表数值无效。');
  return { name: source.name, size, min, max, entries };
}
