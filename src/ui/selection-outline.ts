import { type Rect } from '../editor/geometry';
import { rasterMask, type Mask } from '../editor/mask';
import { context2D, makeCanvas } from '../editor/raster';

const maxSamples = 960_000;
const dashLength = 8;
let dashTiles: HTMLCanvasElement[] | undefined;

function dashPatterns(context: CanvasRenderingContext2D) {
  dashTiles ??= Array.from({ length: dashLength }, (_, phase) => {
    const tile = makeCanvas(dashLength, dashLength);
    const dashes = context2D(tile);
    for (let y = 0; y < dashLength; y++) {
      for (let x = 0; x < dashLength; x++) {
        const offset = (x + y * 3 + phase) % dashLength;
        dashes.fillStyle = offset < dashLength / 2 ? '#fff' : '#16191d';
        dashes.fillRect(x, y, 1, 1);
      }
    }
    return tile;
  });
  return dashTiles.map(tile => context.createPattern(tile, 'repeat')!);
}

export function paintRectSelection(ctx: CanvasRenderingContext2D, rect: Rect, view: Rect, width: number, height: number, phase: number) {
  const sx = width / view.width;
  const sy = height / view.height;
  const x = Math.round((rect.x - view.x) * sx);
  const y = Math.round((rect.y - view.y) * sy);
  const w = Math.max(1, Math.round(rect.width * sx));
  const h = Math.max(1, Math.round(rect.height * sy));
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#16191d';
  ctx.strokeRect(x, y, w, h);
  ctx.strokeStyle = '#fff';
  ctx.setLineDash([dashLength / 2, dashLength / 2]);
  ctx.lineDashOffset = -(phase % dashLength);
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}

export function buildSelectionOutline(mask: Mask, view: Rect, width: number, height: number, fill: boolean) {
  const scale = Math.min(1, Math.sqrt(maxSamples / (width * height)));
  const columns = Math.max(1, Math.round(width * scale));
  const rows = Math.max(1, Math.round(height * scale));
  const dx = view.width / columns;
  const dy = view.height / rows;
  // Sample one pixel past each viewport edge so panning cannot create a false border.
  const region = { x: view.x - dx, y: view.y - dy, width: view.width + dx * 2, height: view.height + dy * 2 };
  const coverage = rasterMask(mask, region, columns + 2, rows + 2, 0);
  const { width: w, height: h } = coverage;
  const pixels = context2D(coverage, true);
  const { data } = pixels.getImageData(0, 0, w, h);
  const edge = new ImageData(w, h);
  const rowBytes = w * 4;
  for (let y = 1; y < h - 1; y++) {
    const row = y * rowBytes;
    for (let x = 1; x < w - 1; x++) {
      const index = row + x * 4 + 3;
      const selected = data[index] >= 128;
      if (selected !== (data[index - 4] >= 128) || selected !== (data[index + 4] >= 128)
        || selected !== (data[index - rowBytes] >= 128) || selected !== (data[index + rowBytes] >= 128)) {
        edge.data[index] = 255;
      }
    }
  }
  let tint: HTMLCanvasElement | undefined;
  if (fill) {
    pixels.globalCompositeOperation = 'source-in';
    pixels.fillStyle = '#448ce943';
    pixels.fillRect(0, 0, w, h);
    tint = coverage;
  } else coverage.width = 1;

  const stencil = makeCanvas(w, h);
  context2D(stencil).putImageData(edge, 0, 0);
  const frame = makeCanvas(w, h);
  const context = context2D(frame);
  const patterns = dashPatterns(context);
  return { region, stencil, tint, frame, context, patterns, phase: -1 };
}

export function paintSelectionOutline(ctx: CanvasRenderingContext2D, outline: ReturnType<typeof buildSelectionOutline>,
  view: Rect, width: number, height: number, phase: number) {
  const { region, frame, context, patterns, stencil, tint } = outline;
  if (outline.phase !== phase) {
    context.globalCompositeOperation = 'copy';
    context.drawImage(stencil, 0, 0);
    context.globalCompositeOperation = 'source-in';
    context.fillStyle = patterns[phase % dashLength];
    context.fillRect(0, 0, frame.width, frame.height);
    outline.phase = phase;
  }
  const sx = width / view.width;
  const sy = height / view.height;
  const x = (region.x - view.x) * sx;
  const y = (region.y - view.y) * sy;
  if (tint) ctx.drawImage(tint, x, y, region.width * sx, region.height * sy);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(frame, x, y, region.width * sx, region.height * sy);
  ctx.restore();
}
