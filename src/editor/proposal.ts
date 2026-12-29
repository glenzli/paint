import { BrushStroke, defaultBrush } from './brush';
import { numericEffect, parseAdjustment } from './adjustments';
import { adjustment, pixels, setLayerMask, type Layer, type PaintDocument } from './document';
import { pixelRect, type Rect } from './geometry';
import { clipMask, type Mask } from './mask';
import { context2D, encodeCanvas, loadSource, makeCanvas } from './raster';
import { dictionary, numberIn } from './validation';

interface ProposalBinding {
  documentId: string;
  frame: Rect;
}

export interface Proposal extends ProposalBinding {
  name: string;
  layers: Layer[];
  activeLayerId?: string;
}

export async function readProposal(file: File, doc: PaintDocument, selection: Mask | null): Promise<Proposal> {
  if (file.size > 128 * 1024) throw new Error('提案文件超过 128 KB。');
  return buildProposal(JSON.parse(await file.text()), doc, selection);
}

export async function buildSketchProposal(bytes: ArrayBuffer, doc: PaintDocument, selection: Mask | null): Promise<Proposal> {
  const region = selection ? clipMask(selection, doc.frame) : doc.frame;
  if (!region) throw new Error('草图选区与画布不相交。');
  let source = await loadSource(new Blob([bytes], { type: 'image/png' }));
  const input = source.image;
  const scale = Math.min(region.width / input.naturalWidth, region.height / input.naturalHeight);
  const width = Math.max(1, Math.round(input.naturalWidth * scale));
  const height = Math.max(1, Math.round(input.naturalHeight * scale));
  if (width !== input.naturalWidth || height !== input.naturalHeight) {
    const fitted = makeCanvas(width, height);
    context2D(fitted).drawImage(input, 0, 0, width, height);
    const resized = await encodeCanvas(fitted);
    fitted.width = 1;
    source = await loadSource(resized);
  }
  const layer = pixels('草图生成', region, source);
  return { name: '草图生成', documentId: doc.id, frame: doc.frame, activeLayerId: layer.id,
    layers: [selection ? setLayerMask(layer, region) : layer] };
}

function actionName(value: unknown, fallback: string) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : fallback;
}

function adjustmentMask(region: unknown, clip: Mask): Mask {
  const data = dictionary(region);
  const x = numberIn(data.x, 0, 1);
  const y = numberIn(data.y, 0, 1);
  const width = numberIn(data.width, Number.EPSILON, 1);
  const height = numberIn(data.height, Number.EPSILON, 1);
  if (x + width > 1.00001 || y + height > 1.00001) throw new Error('调整区域超出了选区。');
  const mask = clipMask(clip, pixelRect({ x: clip.x + x * clip.width, y: clip.y + y * clip.height },
    { x: clip.x + (x + width) * clip.width, y: clip.y + (y + height) * clip.height }));
  if (!mask) throw new Error('调整区域为空。');
  return mask;
}

export function buildProposal(input: unknown, doc: PaintDocument, selection: Mask | null): Proposal {
  const data = dictionary(input);
  if (data.version !== 1 || !Array.isArray(data.actions) || !data.actions.length || data.actions.length > 32) {
    throw new Error('提案需要 1 至 32 条有效操作。');
  }
  const name = actionName(data.name, '协作提案');
  const { frame } = doc;
  const clip: Mask | null = selection ? clipMask(selection, frame) : frame;
  if (!clip) throw new Error('协作选区与画布不相交。');
  const layers: Layer[] = [];
  let totalStamps = 0;
  for (const entry of data.actions) {
    const action = dictionary(entry);
    if (action.kind === 'adjustment') {
      const effect = action.effect == null ? numericEffect('tone', dictionary(action.tone)) : parseAdjustment(action.effect);
      const mask = action.region == null ? (selection ? clip : null) : adjustmentMask(action.region, clip);
      const requestedFeather = numberIn(action.feather ?? 0, 0, 500);
      const feather = mask ? Math.min(Math.max(requestedFeather, mask.feather ?? 0), Math.floor(Math.min(mask.width, mask.height) / 2)) : 0;
      layers.push({ ...adjustment(effect, mask, actionName(action.name, '色调调整 ' + (layers.length + 1))), feather });
      continue;
    }
    if (action.kind !== 'stroke' || !Array.isArray(action.points) || !action.points.length || action.points.length > 256) {
      throw new Error('提案的笔画坐标无效。');
    }
    const color = typeof action.color === 'string' && /^#[0-9a-f]{6}$/i.test(action.color) ? action.color : defaultBrush.color;
    const size = numberIn(action.size ?? defaultBrush.size, 1, 128);
    const points = action.points.map(input => {
      if (!Array.isArray(input) || input.length < 2 || input.length > 3) throw new Error('笔画坐标格式无效。');
      return {
        x: clip.x + numberIn(input[0], 0, 1) * clip.width,
        y: clip.y + numberIn(input[1], 0, 1) * clip.height,
        pressure: numberIn(input[2] ?? 1, 0, 1),
      };
    });
    const length = points.slice(1).reduce((sum, point, index) =>
      sum + Math.hypot(point.x - points[index].x, point.y - points[index].y), 0);
    totalStamps += 1 + Math.ceil(length / Math.max(.65, size * .13));
    if (totalStamps > 24_000) throw new Error('提案中的笔画跨度过大。');
    const drawing = pixels(actionName(action.name, '笔画 ' + (layers.length + 1)), frame);
    const stroke = new BrushStroke(drawing, {
      ...defaultBrush, color, size, hardness: numberIn(action.hardness ?? .8, 0, 1),
      opacity: numberIn(action.opacity ?? 1, 0, 1),
    }, clip);
    points.forEach(point => stroke.add(point));
    layers.push(drawing);
  }
  return { name, documentId: doc.id, frame, layers };
}

export function appliesTo<T extends ProposalBinding>(proposal: T | null, doc: PaintDocument): proposal is T {
  if (!proposal || proposal.documentId !== doc.id) return false;
  const { frame } = proposal;
  return frame.x === doc.frame.x && frame.y === doc.frame.y && frame.width === doc.frame.width && frame.height === doc.frame.height;
}
