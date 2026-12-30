import { invoke } from '@tauri-apps/api/core';
import { pixels, type PaintDocument } from './document';
import { clamp, intersection, type Rect } from './geometry';
import { rasterMask, type Mask } from './mask';
import { REPAIR_SAMPLE_EDGE as edge, REPAIR_SAMPLE_TYPE, type RepairSource } from './plans';
import { context2D, decodeImage, encodeCanvas, makeCanvas } from './raster';
import { CanvasRenderer, drawSample } from './renderer';

interface RepairStatus { hasCredential: boolean; offersCompletion: boolean; offersSubjectSelection: boolean }

export const localRepairStatus = () => invoke<RepairStatus>('local_repair_status');
export const selectRepairCredential = () => invoke<boolean>('select_repair_credential');
export const cancelRepair = (requestId: string) => invoke<void>('cancel_local_repair', { requestId });

interface RepairCrop {
  region: Rect;
  work: Rect;
  mask: Mask;
  source: ImageData;
  image: HTMLCanvasElement;
  inputMask: HTMLCanvasElement;
}

function renderedCrop(doc: PaintDocument, work: Rect) {
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    return drawSample(renderer, doc, work, edge, edge, '#ffffff');
  } finally {
    renderer.dispose();
  }
}

export function prepareRepair(doc: PaintDocument, mask: Mask): RepairCrop {
  const region = intersection(doc.frame, mask);
  if (!region) throw new Error('修复区域在画布以外。');
  const longest = Math.max(region.width, region.height);
  const size = Math.ceil(Math.max(96, longest + 48, longest * 1.65));
  const axis = (start: number, length: number, frameStart: number, frameLength: number) => {
    const centered = Math.round(start + (length - size) / 2);
    return frameLength >= size ? clamp(centered, frameStart, frameStart + frameLength - size) : centered;
  };
  const work = { x: axis(region.x, region.width, doc.frame.x, doc.frame.width),
    y: axis(region.y, region.height, doc.frame.y, doc.frame.height), width: size, height: size };
  const inputMask = rasterMask(mask, work, edge, edge, 0);
  const ctx = context2D(inputMask, true);
  const hard = ctx.getImageData(0, 0, edge, edge);
  let selected = 0;
  for (let i = 3; i < hard.data.length; i += 4) {
    hard.data[i] = hard.data[i] ? 255 : 0;
    if (hard.data[i]) selected++;
  }
  if (!selected) throw new Error('修复蒙版为空，请重新圈选。');
  ctx.putImageData(hard, 0, 0);
  const image = renderedCrop(doc, work);
  return { region, work, mask, source: image.getImageData(0, 0, edge, edge), image: image.canvas, inputMask };
}

export function repairSource(crop: RepairCrop): RepairSource {
  return { work: crop.work, sample: new Blob([crop.source.data], { type: REPAIR_SAMPLE_TYPE }) };
}

export async function repairCropMatches(doc: PaintDocument, source: RepairSource) {
  const original = new Uint8Array(await source.sample.arrayBuffer());
  const image = renderedCrop(doc, source.work);
  const data = image.getImageData(0, 0, edge, edge).data;
  image.canvas.width = 1;
  return data.length === original.length && data.every((value, index) => value === original[index]);
}

export async function runRepair(crop: RepairCrop, requestId: string, cancelled: () => boolean) {
  const [image, mask] = await Promise.all([encodeCanvas(crop.image), encodeCanvas(crop.inputMask)]);
  if (cancelled()) return null;
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, image.size, true);
  const packet = await new Blob([header, image, mask]).arrayBuffer();
  if (cancelled()) return null;
  const bytes = await invoke<ArrayBuffer>('complete_local_repair', packet, { headers: { 'x-paint-repair-id': requestId } });
  if (cancelled()) return null;
  const bitmap = await decodeImage(new Blob([bytes], { type: 'image/png' }));
  if (bitmap.naturalWidth !== edge || bitmap.naturalHeight !== edge) throw new Error('本地修复图的尺寸无效。');
  const { region, work } = crop;
  if (cancelled()) return null;
  const layer = pixels('本地 AI 修复', region);
  const feather = crop.mask.feather ?? Math.min(6, Math.floor(Math.min(region.width, region.height) / 5));
  for (const key of layer.surface.keys(layer.surface.bounds)) {
    if (cancelled()) return null;
    const tile = layer.surface.tileRect(key);
    const box = { ...tile, x: tile.x + region.x, y: tile.y + region.y };
    const alpha = rasterMask(crop.mask, box, box.width, box.height, feather);
    const ctx = context2D(alpha, true);
    const data = ctx.getImageData(0, 0, box.width, box.height).data;
    if (!data.some((value, index) => index % 4 === 3 && value)) continue;
    // Draw into the existing alpha so the model has no write access outside the user's mask.
    ctx.globalCompositeOperation = 'source-in';
    ctx.drawImage(bitmap, work.x - box.x, work.y - box.y, work.width, work.height);
    layer.surface.restore(key, ctx.getImageData(0, 0, box.width, box.height));
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  if (!layer.surface.edits.size) throw new Error('选区羽化后没有可修复的像素。');
  return layer;
}
