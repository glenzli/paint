import { type RasterLayer } from './document';
import { bounds, clamp, corners, intersection, toLocal, type Point, type Rect } from './geometry';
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

  constructor(private layer: RasterLayer, private brush: Brush, clip: Rect, private erase = false) {
    this.clip = intersection(layer.surface.bounds, bounds(corners(clip).map(point => toLocal(point, layer.placement, layer.surface))));
  }

  add(world: StrokePoint) {
    if (!this.clip) return;
    const local = { ...toLocal(world, this.layer.placement, this.layer.surface), pressure: world.pressure };
    const spacing = Math.max(0.65, this.brush.size * 0.13);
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
    const radius = this.brush.size * (this.brush.pressure ? 0.25 + 0.75 * clamp(pressure, 0, 1) : 1) / 2;
    const area = intersection(this.clip!, { x: x - radius - 1, y: y - radius - 1, width: 2 * radius + 2, height: 2 * radius + 2 });
    if (!area) return;
    for (const key of surface.keys(area)) {
      const prior = surface.edits.get(key);
      if (!this.before.has(key)) this.before.set(key, prior ? prior.ctx.getImageData(0, 0, prior.rect.width, prior.rect.height) : null);
      const { ctx, rect } = surface.editableTile(key);
      const cx = x - rect.x;
      const cy = y - rect.y;
      const clip = this.clip!;
      ctx.save();
      ctx.beginPath();
      ctx.rect(clip.x - rect.x, clip.y - rect.y, clip.width, clip.height);
      ctx.clip();
      ctx.globalAlpha = this.brush.opacity;
      ctx.globalCompositeOperation = this.erase ? 'destination-out' : 'source-over';
      const color = this.erase ? '#000000' : this.brush.color;
      if (this.brush.hardness >= 0.99) {
        ctx.fillStyle = color;
      } else {
        const fade = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        fade.addColorStop(this.brush.hardness, color);
        fade.addColorStop(1, `${color}00`);
        ctx.fillStyle = fade;
      }
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      surface.edits.get(key)!.revision++;
    }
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
