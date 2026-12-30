import { dataUrl, type StyleImageInput } from './codex';
import { pixels, setLayerMask, type PaintDocument } from './document';
import { clamp, minLayerScale, maxLayerScale } from './geometry';
import { clipMask, type Mask } from './mask';
import { type Proposal } from './proposal';
import { context2D, encodeCanvas, loadSource, makeCanvas } from './raster';
import { captureCodexRegion } from './renderer';
import { styleImage, styleStrengths, type StyleDraft, type StyleProfile, type StyleStrength } from './style-library';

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
    scope && 'The first image is the selected crop. Preserve its geometry. Paint applies the original selection mask to your output.',
    options.preserveLines && 'Preserve the visible drawn contours, intentional small marks, and fine hand-drawn details at their original positions.',
    options.preserveColors && 'Preserve the original subject colors and their contrasts. Restrict changes to materials, edges, and texture.',
    options.note.trim() && `Additional user direction for this region: ${options.note.trim()}`].filter(Boolean).join('\n');
  const source = await captureCodexRegion(doc, scope);
  const images = [...profile.references.map(reference => reference.image), ...(profile.sample ? [profile.sample] : [])];
  return { direction, source: await dataUrl(source), references: await Promise.all(images.map(bytes => dataUrl(styleImage(bytes)))) };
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
