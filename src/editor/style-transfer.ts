import { dataUrl, type StyleImageInput } from './codex';
import { pixels, setLayerMask, type PaintDocument } from './document';
import { clamp, minLayerScale, maxLayerScale } from './geometry';
import { clipMask, type Mask } from './mask';
import { type Proposal } from './proposal';
import { context2D, decodeImage, encodeCanvas, loadSource, makeCanvas } from './raster';
import { captureCodexRegion } from './renderer';
import { styleImage, styleStrengths, type StyleDraft, type StylePreview, type StyleProfile, type StyleStrength } from './style-library';

export interface StyleTransferOptions {
  strength: StyleStrength;
  preserveLines: boolean;
  preserveColors: boolean;
  note: string;
}

export async function prepareStyleTrial(draft: StyleDraft): Promise<StyleImageInput> {
  const direction = [draft.direction.trim() || 'Infer a coherent visual treatment from the attached references.',
    draft.feedback.trim() && `Refine this aspect in the next sample: ${draft.feedback.trim()}`].filter(Boolean).join('\n');
  return { direction, references: await Promise.all(draft.references.map(reference => dataUrl(styleImage(reference.image)))) };
}

export async function prepareStyleTransfer(doc: PaintDocument, scope: Mask | null, profile: StyleProfile,
  options: StyleTransferOptions): Promise<StyleImageInput> {
  const direction = [profile.direction, styleStrengths[options.strength].direction,
    scope && 'The first image is the selected crop. Keep the crop extent, aspect ratio, and spatial anchors. Paint applies the original selection mask to your output.',
    options.preserveLines ? 'Preserve visible drawn contours and intentional details at their original positions, even if the style usually changes proportions.'
      : 'Redraw local contours, expressions, and proportions when called for by the selected style, while keeping the subjects recognizable and their actions intact.',
    options.preserveColors && 'Preserve the original subject colors and their contrasts.',
    options.note.trim() && `Additional user direction for this region: ${options.note.trim()}`].filter(Boolean).join('\n');
  const source = await captureCodexRegion(doc, scope);
  const images = profile.references.map(reference => styleImage(reference.image));
  const sample = profile.sample ? styleImage(profile.sample) : profile.preview ? await readPresetSample(profile.preview) : null;
  if (sample) images.push(sample);
  return { direction, source: await dataUrl(source), references: await Promise.all(images.map(dataUrl)) };
}

async function readPresetSample({ url, column, row }: StylePreview) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('无法加载内置画风样张。');
  const sheet = await decodeImage(await response.blob());
  const width = Math.floor(sheet.naturalWidth / 3);
  const height = Math.floor(sheet.naturalHeight / 3);
  const crop = makeCanvas(width, height);
  context2D(crop).drawImage(sheet, column * width, row * height, width, height, 0, 0, width, height);
  try { return await encodeCanvas(crop); }
  finally { crop.width = 1; }
}

export async function styleProposal(image: Blob, doc: PaintDocument, selection: Mask | null, name: string): Promise<Proposal> {
  const scope = selection ? clipMask(selection, doc.frame) : null;
  if ((selection && !scope) || !doc.artworkRevision) throw new Error('画风候选缺少有效的画布范围。');
  const region = scope ?? doc.frame;
  let source = await loadSource(image);
  let scale = Math.min(region.width / source.width, region.height / source.height);
  if (scale < minLayerScale) {
    const reduced = makeCanvas(Math.max(1, Math.floor(source.width * scale)), Math.max(1, Math.floor(source.height * scale)));
    context2D(reduced).drawImage(source.image, 0, 0, reduced.width, reduced.height);
    try { source = await loadSource(await encodeCanvas(reduced)); }
    finally { reduced.width = 1; }
    scale = Math.min(region.width / source.width, region.height / source.height);
  }
  const layer = pixels(name, region, source);
  const placed = { ...layer, placement: { ...layer.placement, x: region.x + (region.width - source.width) / 2,
    y: region.y + (region.height - source.height) / 2, scale: clamp(scale, minLayerScale, maxLayerScale) } };
  return { documentId: doc.id, frame: doc.frame, name, layers: [scope ? setLayerMask(placed, scope) : placed],
    activeLayerId: layer.id, selection: scope ?? undefined, styleSource: doc.artworkRevision };
}
