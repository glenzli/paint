import { pixels, type ClipTarget, type PaintDocument } from './document';
import { intersection, placedBounds } from './geometry';
import { clipMask, rasterMask, type Mask } from './mask';
import { makeCanvas } from './raster';
import { CanvasRenderer, exportP3Pixels, exportWorkQueue, selectionRegion } from './renderer';
import { textBounds } from './text';
import { P3_16 } from './wide-color';

export async function copySelection(doc: PaintDocument, selection: Mask, source?: ClipTarget) {
  const area = source?.kind === 'raster'
    ? placedBounds(source.surface.bounds, source.placement, source.surface)
    : source?.kind === 'text' ? textBounds(source) : doc.frame;
  const region = intersection(area, doc.frame);
  const scope = region && clipMask(selection, region);
  if (!scope) throw new Error('当前图层与选区不相交。');
  const { frame } = selectionRegion(doc, scope);
  const sample = source ? { ...doc, layers: [{ ...source, blendMode: undefined }] } : doc;
  const wide = doc.workingSpace === P3_16;
  const layer = pixels(source ? source.name.slice(0, 200) + ' · 选区' : '可见合成 · 选区', frame, undefined, wide);
  const renderer = new CanvasRenderer(makeCanvas(1, 1), 48 * 1024 * 1024);
  const queue = exportWorkQueue();
  try {
    for (const key of layer.surface.keys(layer.surface.bounds)) {
      const tile = layer.surface.tileRect(key);
      const view = { ...tile, x: frame.x + tile.x, y: frame.y + tile.y };
      if (wide) {
        const data = await exportP3Pixels(sample, view, selection, renderer);
        if (data.some((value, index) => index % 4 === 3 && value > 0)) layer.surface.restore(key, data);
      } else {
        renderer.render(sample, view, tile.width, tile.height);
        const target = layer.surface.editableTile(key);
        if (target.kind !== 'srgb') throw new Error('无法分配选区像素。');
        target.ctx.drawImage(renderer.canvas, 0, 0);
        const alpha = rasterMask(selection, view, tile.width, tile.height);
        target.ctx.globalCompositeOperation = 'destination-in';
        target.ctx.drawImage(alpha, 0, 0);
        target.ctx.globalCompositeOperation = 'source-over';
        alpha.width = 1;
      }
      await queue.next();
    }
  } finally {
    queue.close();
    renderer.dispose();
  }
  return layer;
}
