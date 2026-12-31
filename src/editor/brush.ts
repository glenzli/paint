import { maskInLayer, type RasterLayer } from './document';
import { StrokeStabilizer } from './brush-dynamics';
import { isMediaPreset, paperGrain, tipCoverage, type MediaPreset } from './brush-tip';
import { curveEvaluator } from './curves';
import { clamp, hasWarp, intersection, pixelRect, placementScale, toLocal, toWorld, type Placement, type Point, type Rect } from './geometry';
import { rasterMask, type Mask } from './mask';
import { context2D, cropTileSnapshot, makeCanvas, snapshotTile, type RasterSnapshot, type WideTile } from './raster';
import { type PixelChange } from './store';
import { U16_MAX, type RGB16 } from './wide-color';

export interface Brush {
  preset?: BrushPreset;
  color: string;
  p3Color?: RGB16;
  size: number;
  hardness: number;
  opacity: number;
  pressure: boolean;
  pressureCurve?: Point[];
  stabilization?: number;
}

export interface StrokePoint extends Point { pressure: number }

export const brushPresets = {
  round: { name: '硬圆', size: 18, hardness: .98, opacity: 1, spacing: .13 },
  soft: { name: '柔圆', size: 68, hardness: .22, opacity: .25, spacing: .13 },
  pencil: { name: '铅笔', size: 6, hardness: .68, opacity: .53, spacing: .19 },
  ink: { name: '墨线', size: 10, hardness: .97, opacity: .95, spacing: .14 },
  airbrush: { name: '喷枪', size: 52, hardness: .14, opacity: .15, spacing: .24 },
  dry: { name: '干刷', size: 32, hardness: .8, opacity: .55, spacing: .18 },
};
export type BrushPreset = keyof typeof brushPresets;

export const defaultBrush: Brush = { preset: 'round', color: '#26343c', size: 18, hardness: .78, opacity: 1, pressure: true };
export const AIRBRUSH_INTERVAL = 32;

export function isBrushPreset(value: unknown): value is BrushPreset {
  return typeof value === 'string' && Object.hasOwn(brushPresets, value);
}

export function brushPreset(brush: Brush, preset: BrushPreset): Brush {
  const { size, hardness, opacity } = brushPresets[preset];
  return { ...brush, preset, size, hardness, opacity, pressureCurve: undefined,
    stabilization: preset === 'ink' ? .28 : undefined };
}

export function brushSpacing(size: number, preset: BrushPreset = 'round') {
  return Math.max(.65, size * brushPresets[preset].spacing);
}

interface TouchedTile { before: RasterSnapshot | null; area: Rect }
interface Patch extends TouchedTile { key: number; after: RasterSnapshot }
interface Sample extends StrokePoint { distance: number }

export class BrushMaskCache {
  private current?: { clip: Mask; placement: Placement; width: number; height: number; tiles: Map<number, Uint8Array> };

  tilesFor(clip: Mask, { placement, surface: { width, height } }: RasterLayer) {
    const previous = this.current;
    if (previous?.clip === clip && previous.placement === placement && previous.width === width && previous.height === height) {
      return previous.tiles;
    }
    const tiles = new Map<number, Uint8Array>();
    this.current = { clip, placement, width, height, tiles };
    return tiles;
  }

  clear() { this.current = undefined; }
}

export class BrushStroke {
  private last: Sample | null = null;
  private lastInput: StrokePoint | null = null;
  private distanceToNext = 0;
  private lastDabDistance = 0;
  private tangent = { x: 1, y: 0 };
  private inkTail: Sample[] = [];
  private sprayTime: number | null = null;
  private touched = new Map<number, TouchedTile>();
  private clip: Rect | null;
  private mask: Mask | null;
  private maskTiles = new Map<number, HTMLCanvasElement>();
  private readonly maskPixels: Map<number, Uint8Array>;
  private stampCanvas: HTMLCanvasElement | null = null;
  private stampImage: ImageData | null = null;
  private readonly localScale: number;
  private readonly rgb: readonly number[];
  private readonly color8: readonly number[];
  private readonly material: MediaPreset | null;
  private readonly spacing: number;
  private readonly tailLength: number;
  private readonly paper: (x: number, y: number) => number;
  private readonly pressureResponse?: (pressure: number) => number;
  private readonly stabilizer?: StrokeStabilizer;

  constructor(private layer: RasterLayer, private brush: Brush, clip: Mask, private erase = false, masks?: BrushMaskCache) {
    this.localScale = 1 / placementScale(layer.placement);
    this.color8 = [1, 3, 5].map(offset => Number.parseInt(brush.color.slice(offset, offset + 2), 16));
    this.rgb = brush.p3Color ?? this.color8.map(channel => channel * 257);
    this.material = !erase && isMediaPreset(brush.preset) ? brush.preset : null;
    this.spacing = brushSpacing(brush.size, this.material ?? 'round') * this.localScale;
    this.tailLength = clamp(brush.size * .65, 2, 22) * this.localScale;
    if (!erase && brush.pressure && brush.pressureCurve?.some(({ x, y }) => x !== y)) {
      this.pressureResponse = curveEvaluator(brush.pressureCurve);
    }
    if (!erase && brush.stabilization) this.stabilizer = new StrokeStabilizer(brush.stabilization, brush.size);
    const { placement, surface } = layer;
    const origin = toWorld({ x: 0, y: 0 }, placement, surface);
    const stepX = toWorld({ x: 1, y: 0 }, placement, surface);
    const stepY = toWorld({ x: 0, y: 1 }, placement, surface);
    this.paper = (x, y) => paperGrain(origin.x + x * (stepX.x - origin.x) + y * (stepY.x - origin.x),
      origin.y + x * (stepX.y - origin.y) + y * (stepY.y - origin.y));
    const shape = maskInLayer(clip, layer);
    this.clip = intersection(layer.surface.bounds, shape);
    this.mask = shape.edits || shape.feather ? shape : null;
    this.maskPixels = this.mask && masks ? masks.tilesFor(clip, layer) : new Map();
  }

  add(world: StrokePoint, time?: number) {
    if (!this.clip) return;
    const point = this.stabilizer?.add(world, time);
    if (point?.preserveCorner && this.lastInput) this.append(this.localSample(this.lastInput, this.lastInput.pressure));
    this.lastInput = world;
    this.append(this.localSample(point ?? world, world.pressure));
  }

  private localSample(point: Point, pressure: number): Sample | null {
    const { placement, surface } = this.layer;
    const local = toLocal(point, placement, surface);
    if (placement.perspective || hasWarp(placement)) {
      const margin = this.brush.size * this.localScale;
      if (!(local.x >= -margin && local.y >= -margin && local.x <= surface.width + margin && local.y <= surface.height + margin)) return null;
    }
    return { ...local, pressure, distance: 0 };
  }

  private pressureAtNib(input: number) {
    if (!this.brush.pressure) return 1;
    return this.pressureResponse ? this.pressureResponse(input) : clamp(input, 0, 1);
  }

  private append(local: Sample | null) {
    if (!local) { this.last = null; return; }
    if (!this.last) {
      this.dab(local);
      this.distanceToNext = this.spacing;
    } else {
      const previous = this.last;
      const dx = local.x - previous.x;
      const dy = local.y - previous.y;
      const length = Math.hypot(dx, dy);
      local.distance = previous.distance + length;
      if (length > 0) this.tangent = { x: dx / length, y: dy / length };
      let distance = this.distanceToNext;
      for (; distance <= length; distance += this.spacing) {
        const ratio = distance / length;
        this.dab({
          x: previous.x + dx * ratio,
          y: previous.y + dy * ratio,
          pressure: previous.pressure + (local.pressure - previous.pressure) * ratio,
          distance: previous.distance + distance,
        });
      }
      this.distanceToNext = distance - length;
    }
    this.last = local;
  }

  endAt(point: Point, pressure: number, time?: number) {
    this.add({ ...point, pressure: pressure || (this.lastInput?.pressure ?? 1) }, time);
  }

  get spraysWhileHeld() { return this.material === 'airbrush' && this.clip !== null; }

  advanceSpray(time: number) {
    if (!this.spraysWhileHeld) return false;
    this.sprayTime ??= time;
    const elapsed = time - this.sprayTime;
    if (elapsed < AIRBRUSH_INTERVAL) return false;
    this.sprayTime = time;
    this.sprayFor(Math.min(elapsed, AIRBRUSH_INTERVAL * 3));
    return true;
  }

  sprayFor(ms: number) {
    if (!this.spraysWhileHeld || !this.last || ms <= 0) return;
    // A stationary spray deposits under the nib even while the travelling path is filtered.
    const point = this.stabilizer && this.lastInput ? this.localSample(this.lastInput, this.lastInput.pressure) : this.last;
    if (point) this.stampMaterial('airbrush', point, 1, ms / AIRBRUSH_INTERVAL);
  }

  // Delay just the last few ink dabs so releasing the pointer can shape the tip.
  private dab(sample: Sample) {
    this.lastDabDistance = sample.distance;
    if (this.material === 'ink' && sample.distance > 0) {
      this.inkTail.push(sample);
      while (sample.distance - this.inkTail[0].distance >= this.tailLength) {
        this.stampMaterial('ink', this.inkTail.shift()!);
      }
    } else if (this.material) this.stampMaterial(this.material, sample);
    else this.stamp(sample);
  }

  flush() {
    if (this.stabilizer && this.lastInput) this.append(this.localSample(this.lastInput, this.lastInput.pressure));
    if (this.material !== 'ink' || !this.last) return;
    const { distance } = this.last;
    if (!this.inkTail.length && distance === 0) return;
    if (distance - this.lastDabDistance > this.spacing * .15) this.inkTail.push(this.last);
    for (const sample of this.inkTail) {
      const taper = .14 + .86 * clamp((distance - sample.distance) / this.tailLength, 0, 1);
      this.stampMaterial('ink', sample, taper);
    }
    this.inkTail = [];
    this.lastDabDistance = distance;
  }

  private editableTile(key: number, patch: Rect) {
    const { surface } = this.layer;
    const touched = this.touched.get(key);
    if (touched) {
      const { area } = touched;
      const left = Math.min(area.x, patch.x);
      const top = Math.min(area.y, patch.y);
      area.width = Math.max(area.x + area.width, patch.x + patch.width) - left;
      area.height = Math.max(area.y + area.height, patch.y + patch.height) - top;
      area.x = left;
      area.y = top;
    } else {
      const prior = surface.edits.get(key);
      this.touched.set(key, { before: prior ? snapshotTile(prior) : null, area: { ...patch } });
    }
    return surface.editableTile(key, patch);
  }

  private tileMaskPixels(key: number, rect: Rect) {
    if (!this.mask) return undefined;
    let mask = this.maskPixels.get(key);
    if (!mask) {
      const canvas = rasterMask(this.mask, rect, rect.width, rect.height);
      const rgba = context2D(canvas, true).getImageData(0, 0, rect.width, rect.height).data;
      canvas.width = 1;
      mask = new Uint8Array(rect.width * rect.height);
      for (let i = 0; i < mask.length; i++) mask[i] = rgba[i * 4 + 3];
    }
    // Keep the recent alpha planes hot across strokes without retaining full RGBA masks.
    this.maskPixels.delete(key);
    this.maskPixels.set(key, mask);
    if (this.maskPixels.size > 12) this.maskPixels.delete(this.maskPixels.keys().next().value!);
    return mask;
  }

  private imagePatch(width: number, height: number) {
    const canvas = this.stampCanvas ??= makeCanvas(width, height);
    if (canvas.width < width) canvas.width = width;
    if (canvas.height < height) canvas.height = height;
    const ctx = context2D(canvas);
    if (!this.stampImage || this.stampImage.width !== canvas.width || this.stampImage.height !== canvas.height) {
      this.stampImage = ctx.createImageData(canvas.width, canvas.height);
    }
    return this.stampImage;
  }

  private stampMaterial(preset: MediaPreset, sample: Sample, taper = 1, pulses = 1) {
    const { x, y, distance } = sample;
    const { surface } = this.layer;
    const clip = this.clip!;
    const pressure = this.pressureAtNib(sample.pressure);
    const minimum = preset === 'airbrush' ? .55 : .23;
    const radius = this.brush.size * this.localScale / 2 * (minimum + (1 - minimum) * pressure) * taper;
    const pad = radius + 1;
    const area = intersection(clip, { x: x - pad, y: y - pad, width: pad * 2, height: pad * 2 });
    if (!area) return;
    const damage = pixelRect(area, { x: area.x + area.width, y: area.y + area.height });
    const coverage = tipCoverage({ preset, radius, pressure, hardness: this.brush.hardness,
      flow: this.brush.opacity * (preset === 'ink' ? .3 + .7 * taper : 1), tangent: this.tangent,
      charge: .46 + .54 * Math.exp(-distance / (this.brush.size * this.localScale * 1.8)), paper: this.paper });
    const right = clip.x + clip.width;
    const bottom = clip.y + clip.height;
    for (const key of surface.keys(area)) {
      const rect = surface.tileRect(key);
      const patch = intersection(rect, damage)!;
      const tile = this.editableTile(key, patch);
      const mask = this.tileMaskPixels(key, rect);
      const image = tile.kind === 'srgb' ? this.imagePatch(patch.width, patch.height) : null;
      const [red, green, blue] = image ? this.color8 : this.rgb;
      for (let py = 0; py < patch.height; py++) {
        const row = patch.y + py;
        const dy = row + .5 - y;
        const vertical = Math.min(row + 1, bottom) - Math.max(row, clip.y);
        let index = ((row - rect.y) * rect.width + patch.x - rect.x) * 4;
        let target = py * (image?.width ?? 0) * 4;
        for (let col = patch.x; col < patch.x + patch.width; col++, index += 4, target += 4) {
          const horizontal = Math.min(col + 1, right) - Math.max(col, clip.x);
          const deposit = coverage(col + .5 - x, dy, col + .5, row + .5) * horizontal * vertical * (mask ? mask[index >> 2] / 255 : 1);
          const alpha = pulses === 1 ? deposit : 1 - (1 - deposit) ** pulses;
          if (image) {
            image.data[target] = red;
            image.data[target + 1] = green;
            image.data[target + 2] = blue;
            image.data[target + 3] = Math.round(alpha * 255);
          } else if (tile.kind === 'p3' && alpha > 0) {
            const keep = 1 - alpha;
            const { pixels } = tile;
            pixels[index] = Math.round(pixels[index] * keep + red * alpha);
            pixels[index + 1] = Math.round(pixels[index + 1] * keep + green * alpha);
            pixels[index + 2] = Math.round(pixels[index + 2] * keep + blue * alpha);
            pixels[index + 3] = Math.round(pixels[index + 3] * keep + U16_MAX * alpha);
          }
        }
      }
      if (tile.kind === 'srgb' && image && this.stampCanvas) {
        context2D(this.stampCanvas).putImageData(image, 0, 0, 0, 0, patch.width, patch.height);
        tile.ctx.drawImage(this.stampCanvas, 0, 0, patch.width, patch.height,
          patch.x - rect.x, patch.y - rect.y, patch.width, patch.height);
      }
      tile.revision++;
    }
  }

  private stamp({ x, y, pressure }: StrokePoint) {
    const { surface } = this.layer;
    const radius = this.brush.size * this.localScale * (.25 + .75 * this.pressureAtNib(pressure)) / 2;
    const area = intersection(this.clip!, { x: x - radius - 1, y: y - radius - 1, width: 2 * radius + 2, height: 2 * radius + 2 });
    if (!area) return;
    const damage = pixelRect(area, { x: area.x + area.width, y: area.y + area.height });
    for (const key of surface.keys(area)) {
      const tileRect = surface.tileRect(key);
      const patch = intersection(tileRect, damage)!;
      const tile = this.editableTile(key, patch);
      if (tile.kind === 'p3') {
        this.stampWide(key, tile, patch, x, y, radius);
        continue;
      }
      let canvas = null;
      if (this.mask) {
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
      const { ctx, rect } = tile;
      const clip = this.clip!;
      ctx.save();
      ctx.beginPath();
      ctx.rect(clip.x - rect.x, clip.y - rect.y, clip.width, clip.height);
      ctx.clip();
      ctx.globalAlpha = this.brush.opacity;
      ctx.globalCompositeOperation = this.erase ? 'destination-out' : 'source-over';
      if (canvas) ctx.drawImage(canvas, patch.x - rect.x, patch.y - rect.y);
      else this.paintDab(ctx, x - rect.x, y - rect.y, radius);
      ctx.restore();
      tile.revision++;
    }
  }

  private stampWide(key: number, tile: WideTile, patch: Rect, x: number, y: number, radius: number) {
    const mask = this.tileMaskPixels(key, tile.rect);
    const [red, green, blue] = this.erase ? [0, 0, 0] : this.rgb;
    const opacity = this.brush.opacity;
    const fade = Math.max(1, radius * (1 - this.brush.hardness));
    const radiusLimit = (radius + .5) ** 2;
    const clip = this.clip!;
    const right = clip.x + clip.width;
    const bottom = clip.y + clip.height;
    const pixels = tile.pixels;
    for (let row = patch.y; row < patch.y + patch.height; row++) {
      const dy = (row + .5 - y) ** 2;
      const vertical = Math.min(row + 1, bottom) - Math.max(row, clip.y);
      let index = ((row - tile.rect.y) * tile.stride + patch.x - tile.rect.x) * 4;
      for (let col = patch.x; col < patch.x + patch.width; col++, index += 4) {
        const distance = (col + .5 - x) ** 2 + dy;
        if (distance >= radiusLimit) continue;
        const horizontal = Math.min(col + 1, right) - Math.max(col, clip.x);
        const coverage = Math.min(1, (radius + .5 - Math.sqrt(distance)) / fade) * opacity * horizontal * vertical;
        const maskIndex = (row - tile.rect.y) * tile.rect.width + col - tile.rect.x;
        const ink = mask ? coverage * mask[maskIndex] / 255 : coverage;
        if (ink <= 0) continue;
        const retain = 1 - ink;
        pixels[index] = Math.round(pixels[index] * retain + red * ink);
        pixels[index + 1] = Math.round(pixels[index + 1] * retain + green * ink);
        pixels[index + 2] = Math.round(pixels[index + 2] * retain + blue * ink);
        pixels[index + 3] = Math.round(pixels[index + 3] * retain + (this.erase ? 0 : U16_MAX) * ink);
      }
    }
    tile.revision++;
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
    this.inkTail = [];
    for (const [key, { before }] of this.touched) this.layer.surface.restore(key, before);
  }

  finish(): PixelChange | null {
    this.flush();
    if (this.touched.size === 0) return null;
    const surface = this.layer.surface;
    const patches: Patch[] = Array.from(this.touched, ([key, { before, area }]) => {
      const tile = surface.edits.get(key)!;
      return { key, area, before: before ? cropTileSnapshot(before, tile.rect, area) : null, after: snapshotTile(tile, area) };
    });
    const bytes = (data: RasterSnapshot | null) => data instanceof Uint16Array ? data.byteLength : data?.data.byteLength ?? 0;
    return {
      bytes: patches.reduce((total, { before, after }) => total + bytes(before) + bytes(after), 0),
      undo: () => patches.forEach(({ key, area, before }) => surface.restorePatch(key, area, before)),
      redo: () => patches.forEach(({ key, area, after }) => surface.restorePatch(key, area, after)),
    };
  }
}
