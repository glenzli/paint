import { clamp } from './geometry';
import { type RefineOptions, type SelectionBitmap, type SelectionQuery, type SelectionReply, type SelectionSource } from './image-selection';

type Coverage = Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
let source: SelectionSource | undefined;

function colorDistance(pixels: Uint8ClampedArray, a: number, b: number) {
  const red = pixels[a] - pixels[b];
  const green = pixels[a + 1] - pixels[b + 1];
  const blue = pixels[a + 2] - pixels[b + 2];
  const opacity = pixels[a + 3] - pixels[b + 3];
  const visible = Math.min(pixels[a + 3], pixels[b + 3]) / 255;
  return Math.max(opacity * opacity, visible * (.3 * red * red + .5 * green * green + .2 * blue * blue));
}

function keepConnected(alpha: Uint8Array, seed: number, width: number, height: number) {
  const queue = new Uint32Array(alpha.length);
  let count = 0;
  function visit(index: number) {
    if (alpha[index] !== 255) return;
    alpha[index] = 1;
    queue[count++] = index;
  }
  visit(seed);
  for (let head = 0; head < count; head++) {
    const index = queue[head];
    const x = index % width;
    if (x > 0) visit(index - 1);
    if (x + 1 < width) visit(index + 1);
    if (index >= width) visit(index - width);
    if (index < (height - 1) * width) visit(index + width);
  }
  for (let i = 0; i < alpha.length; i++) alpha[i] = alpha[i] === 1 ? 255 : 0;
}

function selectColors({ pixels, width, height }: SelectionSource, query: Extract<SelectionQuery, { kind: 'color' }>) {
  const alpha = new Uint8Array(width * height);
  const { seed, tolerance, softness, connected } = query;
  const low = tolerance * tolerance;
  const high = (tolerance + softness) ** 2;
  const sample = seed * 4;
  for (let i = 0; i < alpha.length; i++) {
    const distance = colorDistance(pixels, i * 4, sample);
    if (distance <= low) alpha[i] = 255;
    else if (!connected && distance < high) {
      const t = 1 - (Math.sqrt(distance) - tolerance) / softness;
      alpha[i] = Math.round(255 * t * t * (3 - 2 * t));
    }
  }
  if (connected) keepConnected(alpha, seed, width, height);
  const color = '#' + Array.from(pixels.subarray(sample, sample + 3), value => value.toString(16).padStart(2, '0')).join('');
  return { alpha, color };
}

function coverageLike(input: Coverage, length = input.length): Coverage {
  return input instanceof Uint16Array ? new Uint16Array(length) : new Uint8Array(length);
}

function extremum(input: Coverage, width: number, height: number, radius: number, horizontal: boolean, grow: boolean): Coverage {
  if (radius === 0) return input;
  const output = coverageLike(input);
  const count = horizontal ? height : width;
  const length = horizontal ? width : height;
  const stride = horizontal ? 1 : width;
  const deque = new Uint32Array(length);
  for (let line = 0; line < count; line++) {
    const start = horizontal ? line * width : line;
    let head = 0;
    let tail = 0;
    let right = 0;
    for (let i = 0; i < length; i++) {
      while (head < tail && deque[head] < i - radius) head++;
      while (right < length && right <= i + radius) {
        const next = input[start + right * stride];
        while (head < tail) {
          const last = input[start + deque[tail - 1] * stride];
          if (grow ? last > next : last < next) break;
          tail--;
        }
        deque[tail++] = right++;
      }
      output[start + i * stride] = input[start + deque[head] * stride];
    }
  }
  return output;
}

function boxMean(input: Coverage | Float32Array, width: number, height: number, radius: number, horizontal: boolean) {
  const output = new Float32Array(input.length);
  const count = horizontal ? height : width;
  const length = horizontal ? width : height;
  const stride = horizontal ? 1 : width;
  const span = 2 * radius + 1;
  for (let line = 0; line < count; line++) {
    const start = horizontal ? line * width : line;
    const at = (i: number) => input[start + clamp(i, 0, length - 1) * stride];
    let sum = 0;
    for (let i = -radius; i <= radius; i++) sum += at(i);
    for (let i = 0; i < length; i++) {
      output[start + i * stride] = sum / span;
      sum += at(i + radius + 1) - at(i - radius);
    }
  }
  return output;
}

function neighborhood(radiusX: number, radiusY: number) {
  const offsets = (radius: number) => [...new Set([-radius, -Math.floor(radius / 2), 0, Math.floor(radius / 2), radius])];
  return offsets(radiusY).flatMap(y => offsets(radiusX).map(x => ({ x, y,
    weight: Math.exp(-.5 * ((x / radiusX) ** 2 + (y / radiusY) ** 2)) })));
}

function refine({ mask, pixels, width, height, scaleX, scaleY }: SelectionSource, options: RefineOptions) {
  if (!mask) throw new Error('没有可精修的选区。');
  const grow = options.shift > 0;
  const shiftX = Math.round(Math.abs(options.shift) * scaleX);
  const shiftY = Math.round(Math.abs(options.shift) * scaleY);
  const seed = extremum(extremum(mask, width, height, shiftX, true, grow), width, height, shiftY, false, grow);
  const radiusX = Math.max(1, Math.round(options.radius * scaleX));
  const radiusY = Math.max(1, Math.round(options.radius * scaleY));
  const mean = boxMean(boxMean(seed, width, height, radiusX, true), width, height, radiusY, false);
  const samples = neighborhood(radiusX, radiusY);
  const ceiling = seed instanceof Uint16Array ? 65535 : 255;
  const output = coverageLike(seed);
  const gain = 1 + 3 * options.contrast;
  // Only the band where the mask changes needs image-guided sampling.
  for (let index = 0; index < seed.length; index++) {
    if (mean[index] <= 0 || mean[index] >= ceiling) {
      output[index] = seed[index];
      continue;
    }
    const x = index % width;
    const y = Math.floor(index / width);
    let total = 0;
    let weighted = 0;
    for (const point of samples) {
      const sample = clamp(y + point.y, 0, height - 1) * width + clamp(x + point.x, 0, width - 1);
      const weight = point.weight / (1 + colorDistance(pixels, index * 4, sample * 4) / 144) ** 2;
      weighted += weight * seed[sample];
      total += weight;
    }
    const alpha = ((1 - options.smooth) * weighted / total + options.smooth * mean[index]) / ceiling;
    output[index] = Math.round(clamp(.5 + (alpha - .5) * gain, 0, 1) * ceiling);
  }
  return output;
}

function trim(alpha: Coverage, width: number, height: number): SelectionBitmap | null {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!alpha[y * width + x]) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < left) return null;
  // Leave one empty sample around the crop for interpolating soft edges.
  const x = Math.max(0, left - 1);
  const y = Math.max(0, top - 1);
  const w = Math.min(width, right + 2) - x;
  const h = Math.min(height, bottom + 2) - y;
  if (w === width && h === height) return { x, y, width, height, alpha };
  const cropped = coverageLike(alpha, w * h);
  for (let row = 0; row < h; row++) {
    const start = (y + row) * width + x;
    cropped.set(alpha.subarray(start, start + w), row * w);
  }
  return { x, y, width: w, height: h, alpha: cropped };
}

self.onmessage = (event: MessageEvent<SelectionSource | SelectionQuery>) => {
  const message = event.data;
  if (message.kind === 'source') {
    source = message;
    return;
  }
  try {
    if (!source) throw new Error('画布取样不可用。');
    const { width, height } = source;
    const { alpha, color } = message.kind === 'color' ? selectColors(source, message) : { alpha: refine(source, message.options), color: undefined };
    const bitmap = trim(alpha, width, height);
    const reply: SelectionReply = { bitmap, color };
    self.postMessage(reply, { transfer: bitmap ? [bitmap.alpha.buffer] : [] });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : '无法计算选区。' } satisfies SelectionReply);
  }
};
