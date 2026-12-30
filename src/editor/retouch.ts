import { type Brush } from './brush';
import { pixels, type PaintDocument } from './document';
import { intersection, type Point } from './geometry';
import { combineMask, expanded, rasterMask, type Mask } from './mask';
import { context2D, makeCanvas } from './raster';
import { CanvasRenderer, drawSample } from './renderer';

export type RetouchMode = 'clone' | 'heal';

type Color = [number, number, number];

function neighborhood(image: ImageData, exclusions?: Uint8ClampedArray) {
  const { data, width, height } = image;
  const stride = width + 1;
  const channels = Array.from({ length: 4 }, () => new Uint32Array((height + 1) * stride));
  for (let y = 1; y <= height; y++) {
    const sum = [0, 0, 0, 0];
    for (let x = 1; x <= width; x++) {
      const src = ((y - 1) * width + x - 1) * 4;
      const sample = data[src + 3] > 127 && (!exclusions || exclusions[src + 3] < 128);
      if (sample) {
        sum[3]++;
        for (let c = 0; c < 3; c++) sum[c] += data[src + c];
      }
      const slot = y * stride + x;
      for (let c = 0; c < 4; c++) channels[c][slot] = channels[c][slot - stride] + sum[c];
    }
  }
  return (x: number, y: number, radius: number): Color | null => {
    const left = Math.max(0, x - radius);
    const top = Math.max(0, y - radius);
    const right = Math.min(width, x + radius + 1);
    const bottom = Math.min(height, y + radius + 1);
    const sum = (table: Uint32Array) => table[bottom * stride + right] + table[top * stride + left]
      - table[top * stride + right] - table[bottom * stride + left];
    const count = sum(channels[3]);
    return count ? [sum(channels[0]) / count, sum(channels[1]) / count, sum(channels[2]) / count] : null;
  };
}

export async function retouchLayer(doc: PaintDocument, mode: RetouchMode, points: readonly Point[], donor: Point, brush: Brush, selection: Mask | null) {
  const stroke = combineMask(doc.frame, null, { kind: 'stroke', points, diameter: brush.size }, 'replace');
  const region = stroke && (selection ? intersection(stroke, selection) : stroke);
  if (!stroke || !region) return null;
  const layer = pixels(mode === 'clone' ? '仿制图章' : '修复画笔', region, undefined, doc.workingSpace === 'display-p3-16');
  layer.opacity = brush.opacity;
  const dx = Math.round(donor.x - points[0].x);
  const dy = Math.round(donor.y - points[0].y);
  const feather = Math.round((1 - brush.hardness) * brush.size * .22);
  const radius = mode === 'heal' ? Math.min(96, Math.max(4, Math.ceil(brush.size * .7))) : 0;
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    for (const key of layer.surface.keys(layer.surface.bounds)) {
      const tile = layer.surface.tileRect(key);
      const box = { ...tile, x: tile.x + region.x, y: tile.y + region.y };
      const alphaCanvas = rasterMask(stroke, box, box.width, box.height, feather);
      const alphaContext = context2D(alphaCanvas, true);
      if (selection) {
        alphaContext.globalCompositeOperation = 'destination-in';
        alphaContext.drawImage(rasterMask(selection, box, box.width, box.height), 0, 0);
      }
      const alpha = alphaContext.getImageData(0, 0, box.width, box.height).data;
      if (!alpha.some((value, offset) => offset % 4 === 3 && value > 0)) continue;
      const samples = expanded(box, radius);
      const source = drawSample(renderer, doc, { ...samples, x: samples.x + dx, y: samples.y + dy })
        .getImageData(0, 0, samples.width, samples.height);
      const target = mode === 'heal' ? drawSample(renderer, doc, samples).getImageData(0, 0, samples.width, samples.height) : null;
      const exclusions = target && context2D(rasterMask(stroke, samples, samples.width, samples.height, 0), true)
        .getImageData(0, 0, samples.width, samples.height).data;
      const sourceAverage = target && neighborhood(source);
      const targetAverage = target && neighborhood(target, exclusions ?? undefined);
      const output = alphaContext.createImageData(box.width, box.height);
      let painted = false;
      for (let y = 0; y < box.height; y++) {
        for (let x = 0; x < box.width; x++) {
          const offset = (y * box.width + x) * 4;
          const sample = ((y + radius) * samples.width + x + radius) * 4;
          const coverage = alpha[offset + 3] * source.data[sample + 3] / 255;
          if (!coverage) continue;
          const donorTone = sourceAverage?.(x + radius, y + radius, radius);
          const targetTone = targetAverage?.(x + radius, y + radius, radius);
          for (let c = 0; c < 3; c++) {
            output.data[offset + c] = source.data[sample + c] + (donorTone && targetTone ? targetTone[c] - donorTone[c] : 0);
          }
          output.data[offset + 3] = coverage;
          painted = true;
        }
      }
      if (painted) layer.surface.restore(key, output);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    return layer.surface.edits.size ? layer : null;
  } finally {
    renderer.dispose();
  }
}
