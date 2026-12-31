import { pixels, type PaintDocument } from './document';
import { clamp, maxLayerScale, minLayerScale, type Rect } from './geometry';
import { combineMask, type MaskRaster } from './mask';
import { type GeneratedAssetKind } from './plans';
import { type Proposal } from './proposal';
import { context2D, loadSource, makeCanvas } from './raster';

const analysisEdge = 1536;

export function assetCoverage({ data, width, height }: ImageData): MaskRaster | { visible: boolean } | null {
  const border: number[] = [];
  const step = Math.max(1, Math.round(Math.max(width, height) / 80));
  for (let x = 0; x < width; x += step) {
    border.push(x * 4, ((height - 1) * width + x) * 4);
  }
  for (let y = 0; y < height; y += step) {
    border.push(y * width * 4, (y * width + width - 1) * 4);
  }
  if (border.filter(index => data[index + 3] < 16).length > border.length / 2) {
    return { visible: data.some((value, index) => index % 4 === 3 && value > 16) };
  }

  const median = (channel: number) => border.map(index => data[index + channel]).sort((a, b) => a - b)[Math.floor(border.length / 2)];
  const [red, green, blue] = [median(0), median(1), median(2)];
  const distance = (index: number) => Math.max(Math.abs(data[index] - red), Math.abs(data[index + 1] - green), Math.abs(data[index + 2] - blue));
  // Remove only a verified flat magenta matte. Keep the original source and store the coverage as an editable mask.
  if (red - green < 100 || blue - green < 100 || border.some(index => data[index + 3] < 248 || distance(index) > 10)) return null;
  const alpha = new Uint8Array(width * height);
  let clear = 0;
  let foreground = 0;
  for (let i = 0; i < alpha.length; i++) {
    const density = clamp((distance(i * 4) - 12) / 42, 0, 1);
    const value = Math.round(255 * density * density * (3 - 2 * density));
    alpha[i] = value;
    if (!value) clear++;
    if (value === 255) foreground++;
  }
  return clear > 0 && foreground > 0 ? { alpha, width, height } : null;
}

export async function loadGeneratedAsset(image: Blob, transparent: boolean) {
  const source = await loadSource(image);
  let kind: GeneratedAssetKind = 'image';
  let mask = null;
  if (transparent) {
    const scale = Math.min(1, analysisEdge / Math.max(source.width, source.height));
    const sample = scale === 1 ? source.image : makeCanvas(Math.max(1, Math.round(source.width * scale)), Math.max(1, Math.round(source.height * scale)));
    const context = context2D(sample, true);
    if (sample !== source.image) context.drawImage(source.image, 0, 0, sample.width, sample.height);
    try {
      const coverage = assetCoverage(context.getImageData(0, 0, sample.width, sample.height));
      if (coverage && 'visible' in coverage && !coverage.visible) throw new Error('生成的素材没有可见内容，请修改描述重试。');
      kind = coverage ? 'cutout' : 'backgroundRemaining';
      if (coverage && 'alpha' in coverage) {
        const bounds = { x: 0, y: 0, width: source.width, height: source.height };
        mask = combineMask(bounds, null, { kind: 'raster', origin: { x: 0, y: 0 }, right: { x: bounds.width, y: 0 },
          bottom: { x: 0, y: bounds.height }, raster: coverage }, 'replace');
      }
    } finally {
      if (sample !== source.image) sample.width = 1;
    }
  }
  return { source, kind, mask };
}

export function generatedAssetProposal(asset: Awaited<ReturnType<typeof loadGeneratedAsset>>, doc: PaintDocument,
  selection: Rect | null, description: string): Proposal {
  const area = selection ?? doc.frame;
  const caption = description.trim();
  const subject = Array.from(caption.split(/[\n，。；,;]/u, 1)[0].trim() || caption);
  const name = '素材 · ' + subject.slice(0, 24).join('') + (subject.length > 24 ? '…' : '');
  const layer = pixels(name, area, asset.source);
  const coverage = selection || asset.kind === 'image' ? 1 : .48;
  const scale = clamp(coverage * Math.min(area.width / asset.source.width, area.height / asset.source.height), minLayerScale, maxLayerScale);
  const placed = { ...layer, mask: asset.mask, placement: { ...layer.placement, scale } };
  return { name, documentId: doc.id, frame: doc.frame, activeLayerId: layer.id, layers: [placed], asset: asset.kind };
}
