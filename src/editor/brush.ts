import { type RasterLayer } from './document';
import { clamp, intersection, pixelRect, placementScale, toLocal, type Point, type Rect } from './geometry';
import { rasterMask, transformMask, type Mask } from './mask';
import { context2D, makeCanvas } from './raster';
import { type PixelChange } from './store';

export interface Brush {
  color: string;
  size: number;
  hardness: number;
  opacity: number;
  pressure: boolean;
}

export interface StrokePoint extends Point { pressure: number }

export const defaultBrush: Brush = { color: '#26343c', size: 18, hardness: 0.78, opacity: 1, pressure: true };

interface Patch { key: number; before: ImageData | null; after: ImageData }

export class BrushStroke {
  private last: StrokePoint | null = null;
  private distanceToNext = 0;
  private before = new Map<number, ImageData | null>();
  private clip: Rect | null;
  private mask: Mask | null;
  private maskTiles = new Map<number, HTMLCanvasElement>();
  private stampCanvas: HTMLCanvasElement | null = null;
  private readonly localScale: number;

  constructor(private layer: RasterLayer, private brush: Brush, clip: Mask, private erase = false) {
    this.localScale = 1 / placementScale(layer.placement);
    const shape = transformMask(clip, point => toLocal(point, layer.placement, layer.surface), this.localScale);
    this.clip = intersection(layer.surface.bounds, shape);
    this.mask = shape.edits || shape.feather ? shape : null;
  }

  add(world: StrokePoint) {
    if (!this.clip) return;
    const local = { ...toLocal(world, this.layer.placement, this.layer.surface), pressure: world.pressure };
    const spacing = Math.max(0.65, this.brush.size * 0.13) * this.localScale;
    if (!this.last) {
      this.stamp(local);
      this.distanceToNext = spacing;
    } else {
      const previous = this.last;
      const length = Math.hypot(local.x - previous.x, local.y - previous.y);
      for (let distance = this.distanceToNext; distance <= length; distance += spacing) {
        const ratio = distance / length;
        this.stamp({
          x: previous.x + (local.x - previous.x) * ratio,
          y: previous.y + (local.y - previous.y) * ratio,
          pressure: previous.pressure + (local.pressure - previous.pressure) * ratio,
        });
      }
      this.distanceToNext = ((this.distanceToNext - length) % spacing + spacing) % spacing || spacing;
    }
    this.last = local;
  }

  private stamp({ x, y, pressure }: StrokePoint) {
    const { surface } = this.layer;
    const radius = this.brush.size * this.localScale * (this.brush.pressure ? 0.25 + 0.75 * clamp(pressure, 0, 1) : 1) / 2;
    const area = intersection(this.clip!, { x: x - radius - 1, y: y - radius - 1, width: 2 * radius + 2, height: 2 * radius + 2 });
    if (!area) return;
    for (const key of surface.keys(area)) {
      const tileRect = surface.tileRect(key);
      const patch = this.mask && intersection(tileRect, pixelRect(area, { x: area.x + area.width, y: area.y + area.height }));
      let canvas = null;
      if (patch && this.mask) {
        const mask = this.maskTiles.get(key) ?? rasterMask(this.mask, tileRect, tileRect.width, tileRect.height);
        this.maskTiles.set(key, mask);
        canvas = this.stampCanvas ??= makeCanvas(patch.width, patch.height);
        if (canvas.width !== patch.width || canvas.height !== patch.height) {
          canvas.width = patch.width;
          canvas.height = patch.height;
        }
        const tmp = context2D(canvas);
        tmp.clearRect(0, 0, patch.width, patch.height);
        this.paintDab(tmp, x - patch.x, y - patch.y, radius);
        tmp.save();
        tmp.globalCompositeOperation = 'destination-in';
        tmp.drawImage(mask, tileRect.x - patch.x, tileRect.y - patch.y);
        tmp.restore();
      }
      const prior = surface.edits.get(key);
      if (!this.before.has(key)) this.before.set(key, prior ? prior.ctx.getImageData(0, 0, prior.rect.width, prior.rect.height) : null);
      const { ctx, rect } = surface.editableTile(key);
      const clip = this.clip!;
      ctx.save();
      ctx.beginPath();
      ctx.rect(clip.x - rect.x, clip.y - rect.y, clip.width, clip.height);
      ctx.clip();
      ctx.globalAlpha = this.brush.opacity;
      ctx.globalCompositeOperation = this.erase ? 'destination-out' : 'source-over';
      if (canvas && patch) ctx.drawImage(canvas, patch.x - rect.x, patch.y - rect.y);
      else this.paintDab(ctx, x - rect.x, y - rect.y, radius);
      ctx.restore();
      surface.edits.get(key)!.revision++;
    }
  }

  private paintDab(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number) {
    const color = this.erase ? '#000000' : this.brush.color;
    if (this.brush.hardness >= 0.99) ctx.fillStyle = color;
    else {
      const fade = ctx.createRadialGradient(x, y, 0, x, y, radius);
      fade.addColorStop(this.brush.hardness, color);
      fade.addColorStop(1, `${color}00`);
      ctx.fillStyle = fade;
    }
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  cancel() {
    for (const [key, before] of this.before) this.layer.surface.restore(key, before);
  }

  finish(): PixelChange | null {
    if (this.before.size === 0) return null;
    const surface = this.layer.surface;
    const patches: Patch[] = Array.from(this.before, ([key, before]) => {
      const tile = surface.edits.get(key)!;
      return { key, before, after: tile.ctx.getImageData(0, 0, tile.rect.width, tile.rect.height) };
    });
    return {
      bytes: patches.reduce((bytes, { before, after }) => bytes + (before?.data.byteLength ?? 0) + after.data.byteLength, 0),
      undo: () => patches.forEach(({ key, before }) => surface.restore(key, before)),
      redo: () => patches.forEach(({ key, after }) => surface.restore(key, after)),
    };
  }
}
