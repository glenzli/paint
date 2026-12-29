import { adjustmentFragment } from './adjustment-shader';
import { detailRadius } from './adjustments';
import { blendCode } from './blend';
import { type Cube } from './cube';
import { curveResolution, curveTable, type Curves } from './curves';
import { layerMask, type AdjustmentLayer, type PaintDocument, type RasterLayer } from './document';
import { effectCodes, loadEffectUniforms } from './effect-uniforms';
import { bounds, corners, intersection, pixelRect, toLocal, toWorld, type Rect } from './geometry';
import { clipMask, rasterMask, type Mask } from './mask';
import { context2D, encodeCanvas, makeCanvas, type RasterTile } from './raster';
import { rasterFragment, rasterVertex, screenFragment, screenVertex } from './shaders';

interface Target { texture: WebGLTexture; framebuffer: WebGLFramebuffer }
interface CachedTexture { texture: WebGLTexture; revision: number; drawn: number }
interface Coverage { texture: WebGLTexture; key: string; region: Rect; drawn: number }

function required<T>(resource: T | null): T {
  if (!resource) throw new Error('图形资源分配失败。');
  return resource;
}

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string) {
  const output = required(gl.createProgram());
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = required(gl.createShader(kind));
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || '画布着色器编译失败。');
    gl.attachShader(output, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(output);
  if (!gl.getProgramParameter(output, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(output) || '画布着色器链接失败。');
  return output;
}

export class CanvasRenderer {
  private gl: WebGL2RenderingContext;
  private rasterProgram: WebGLProgram;
  private rasterBlend: WebGLUniformLocation | null;
  private adjustmentProgram: WebGLProgram;
  private adjustmentLocations: Record<'view' | 'region' | 'p' | 'opacity' | 'feather' | 'masked' | 'effect' | 'blend', WebGLUniformLocation | null>;
  private effectParameters = new Float32Array(40);
  private outputProgram: WebGLProgram;
  private outputRegion: WebGLUniformLocation | null;
  private geometry: WebGLBuffer;
  private rasterArray: WebGLVertexArrayObject;
  private screenArray: WebGLVertexArrayObject;
  private positions = new Float32Array(16);
  private textures = new Map<HTMLImageElement | RasterTile, CachedTexture>();
  private masks = new Map<Mask, Coverage>();
  private curveTexture: WebGLTexture;
  private currentCurves: Curves | null = null;
  private curveTables = new WeakMap<Curves, Float32Array<ArrayBuffer>>();
  private emptyLookup: WebGLTexture;
  private lookups = new Map<Cube, CachedTexture>();
  private serial = 0;
  private targets: [Target, Target] | null = null;
  private targetWidth = 0;
  private targetHeight = 0;
  readonly maxTextureSize: number;

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    if (!gl) throw new Error('当前窗口无法启用 WebGL2。');
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.rasterProgram = program(gl, rasterVertex, rasterFragment);
    this.rasterBlend = gl.getUniformLocation(this.rasterProgram, 'layerBlend');
    this.adjustmentProgram = program(gl, screenVertex, adjustmentFragment);
    this.outputProgram = program(gl, screenVertex, screenFragment);
    this.outputRegion = gl.getUniformLocation(this.outputProgram, 'outputRegion');
    const location = (name: string) => gl.getUniformLocation(this.adjustmentProgram, name);
    this.adjustmentLocations = {
      view: location('view'), region: location('region'), p: location('p[0]'), opacity: location('opacity'),
      feather: location('feather'), masked: location('masked'), effect: location('effect'), blend: location('layerBlend'),
    };
    gl.useProgram(this.adjustmentProgram);
    gl.uniform1i(location('curves'), 1);
    gl.uniform1i(location('lookup'), 2);
    gl.uniform1i(location('coverage'), 3);
    gl.useProgram(this.rasterProgram);
    gl.uniform1i(gl.getUniformLocation(this.rasterProgram, 'coverage'), 3);
    gl.uniform1i(gl.getUniformLocation(this.rasterProgram, 'backdrop'), 4);
    gl.activeTexture(gl.TEXTURE1);
    this.curveTexture = this.texture();
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, curveResolution, 1, 0, gl.RGBA, gl.FLOAT, null);
    gl.activeTexture(gl.TEXTURE2);
    this.emptyLookup = this.lookupTexture(1, null);
    gl.activeTexture(gl.TEXTURE0);
    this.geometry = required(gl.createBuffer());
    this.rasterArray = required(gl.createVertexArray());
    this.screenArray = required(gl.createVertexArray());
    gl.bindVertexArray(this.rasterArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.geometry);
    gl.bufferData(gl.ARRAY_BUFFER, this.positions.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  private texture() {
    const gl = this.gl;
    const texture = required(gl.createTexture());
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  private target(width: number, height: number): Target {
    const gl = this.gl;
    const texture = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const framebuffer = required(gl.createFramebuffer());
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      throw new Error('画布尺寸超出可用的图形缓冲区。');
    }
    return { framebuffer, texture };
  }

  private resize(width: number, height: number, canvasWidth: number, canvasHeight: number) {
    if (this.canvas.width !== canvasWidth) this.canvas.width = canvasWidth;
    if (this.canvas.height !== canvasHeight) this.canvas.height = canvasHeight;
    if (width === this.targetWidth && height === this.targetHeight) return;
    this.releaseTargets();
    const first = this.target(width, height);
    try {
      this.targets = [first, this.target(width, height)];
    } catch (error) {
      this.gl.deleteFramebuffer(first.framebuffer);
      this.gl.deleteTexture(first.texture);
      throw error;
    }
    this.targetWidth = width;
    this.targetHeight = height;
  }

  private releaseTargets() {
    for (const target of this.targets ?? []) {
      this.gl.deleteFramebuffer(target.framebuffer);
      this.gl.deleteTexture(target.texture);
    }
    this.targets = null;
    this.targetWidth = 0;
    this.targetHeight = 0;
  }

  private sourceTexture(source: HTMLImageElement | RasterTile) {
    const gl = this.gl;
    const isImage = source instanceof HTMLImageElement;
    const revision = isImage ? 0 : source.revision;
    const pixels = isImage ? source : source.canvas;
    const cached = this.textures.get(source);
    if (cached) {
      gl.bindTexture(gl.TEXTURE_2D, cached.texture);
      if (cached.revision !== revision) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        cached.revision = revision;
      }
      cached.drawn = this.serial;
      return;
    }
    if (isImage && (source.naturalWidth > this.maxTextureSize || source.naturalHeight > this.maxTextureSize)) {
      throw new Error('这张图片超出当前设备支持的纹理尺寸。');
    }
    const texture = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    this.textures.set(source, { texture, revision, drawn: this.serial });
  }

  private quad(layer: RasterLayer, rect: Rect, uv: Rect) {
    const gl = this.gl;
    const tex = corners(uv);
    corners(rect).forEach((point, index) => {
      const world = toWorld(point, layer.placement, layer.surface);
      this.positions.set([world.x, world.y, tex[index].x, tex[index].y], index * 4);
    });
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.positions);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private drawRaster(layer: RasterLayer, view: Rect, clipped: Rect, backdrop: WebGLTexture | null) {
    const gl = this.gl;
    const { surface, placement } = layer;
    const local = bounds(corners(clipped).map(point => toLocal(point, placement, surface)));
    if (!intersection(local, surface.bounds)) return;
    const source = surface.source?.image;
    const edited: RasterTile[] = [];
    if (surface.edits.size) {
      for (const key of surface.keys(local)) {
        const tile = surface.edits.get(key);
        if (tile) edited.push(tile);
      }
    }
    if (!source && !edited.length) return;
    gl.useProgram(this.rasterProgram);
    gl.bindVertexArray(this.rasterArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.geometry);
    gl.uniform4f(gl.getUniformLocation(this.rasterProgram, 'view'), view.x, view.y, view.width, view.height);
    gl.uniform1f(gl.getUniformLocation(this.rasterProgram, 'opacity'), layer.opacity);
    const mask = layerMask(layer);
    if (mask && !intersection(mask, clipped)) return;
    this.bindMask(this.rasterProgram, mask, view, mask?.feather ?? 0);
    gl.uniform1i(this.rasterBlend, backdrop ? blendCode(layer.blendMode) : 0);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, backdrop ?? this.curveTexture);
    if (backdrop) gl.disable(gl.BLEND);
    else gl.enable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE0);
    if (source) this.drawUnedited(layer, source, edited, local);
    for (const tile of edited) {
      this.sourceTexture(tile);
      this.quad(layer, tile.rect, { x: 0, y: 0, width: 1, height: 1 });
    }
  }

  // Edited tiles replace the source there, including pixels made transparent by erasing.
  private drawUnedited(layer: RasterLayer, source: HTMLImageElement, edited: readonly RasterTile[], visible: Rect) {
    const { width, height } = layer.surface;
    let sourceBound = false;
    const draw = (x: number, y: number, w: number, h: number) => {
      const rect = { x, y, width: w, height: h };
      if (!intersection(rect, visible)) return;
      if (!sourceBound) {
        this.sourceTexture(source);
        sourceBound = true;
      }
      this.quad(layer, rect, { x: x / width, y: y / height, width: w / width, height: h / height });
    };
    let top = 0;
    let index = 0;
    while (index < edited.length) {
      const { y, height: rowHeight } = edited[index].rect;
      draw(0, top, width, y - top);
      let left = 0;
      do {
        const rect = edited[index++].rect;
        draw(left, y, rect.x - left, rowHeight);
        left = rect.x + rect.width;
      } while (edited[index]?.rect.y === y);
      draw(left, y, width - left, rowHeight);
      top = y + rowHeight;
    }
    draw(0, top, width, height - top);
  }

  private bindMask(shader: WebGLProgram, mask: Mask | null, view: Rect, feather: number) {
    const gl = this.gl;
    const region = mask && intersection(mask, view);
    gl.uniform1i(gl.getUniformLocation(shader, 'useCoverage'), region ? 1 : 0);
    if (!mask || !region) return;
    const sx = this.targetWidth / view.width;
    const sy = this.targetHeight / view.height;
    const left = Math.floor((region.x - view.x) * sx);
    const top = Math.floor((region.y - view.y) * sy);
    const width = Math.ceil((region.x + region.width - view.x) * sx) - left;
    const height = Math.ceil((region.y + region.height - view.y) * sy) - top;
    if (width < 1 || height < 1) return;
    const raster = { x: view.x + left / sx, y: view.y + top / sy, width: width / sx, height: height / sy };
    const key = [raster.x, raster.y, raster.width, raster.height, width, height, feather].join('/');
    gl.activeTexture(gl.TEXTURE3);
    let cached = this.masks.get(mask);
    if (cached?.key !== key) {
      const texture = cached?.texture ?? this.texture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      const image = rasterMask(mask, raster, width, height, feather);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      image.width = 1;
      cached = { texture, key, region: raster, drawn: this.serial };
      this.masks.set(mask, cached);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, cached.texture);
      cached.drawn = this.serial;
    }
    gl.uniform4f(gl.getUniformLocation(shader, 'coverageRegion'), left / this.targetWidth, top / this.targetHeight,
      width / this.targetWidth, height / this.targetHeight);
    gl.activeTexture(gl.TEXTURE0);
  }

  private drawScreen(shader: WebGLProgram, from: WebGLTexture, to: WebGLFramebuffer | null) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to);
    gl.bindVertexArray(this.screenArray);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(shader);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, from);
  }

  private lookupTexture(size: number, data: Float32Array<ArrayBuffer> | null) {
    const gl = this.gl;
    const texture = required(gl.createTexture());
    gl.bindTexture(gl.TEXTURE_3D, texture);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, size, size, size, 0, gl.RGB, gl.FLOAT, data);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    return texture;
  }

  private bindAdjustmentResources(layer: AdjustmentLayer) {
    const gl = this.gl;
    const { effect } = layer;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
    if (effect.type === 'curves' && effect.curves !== this.currentCurves) {
      const data = this.curveTables.get(effect.curves) ?? curveTable(effect.curves);
      this.curveTables.set(effect.curves, data);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, curveResolution, 1, gl.RGBA, gl.FLOAT, data);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      this.currentCurves = effect.curves;
    }
    gl.activeTexture(gl.TEXTURE2);
    if (effect.type === 'colorLookup' && effect.cube) {
      const cube = effect.cube;
      const texture = this.lookups.get(cube)?.texture ?? this.lookupTexture(cube.size, cube.entries);
      gl.bindTexture(gl.TEXTURE_3D, texture);
      this.lookups.set(cube, { texture, revision: 0, drawn: this.serial });
    } else {
      gl.bindTexture(gl.TEXTURE_3D, this.emptyLookup);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  private adjust(layer: AdjustmentLayer, view: Rect, from: Target, to: Target) {
    const gl = this.gl;
    this.drawScreen(this.adjustmentProgram, from.texture, to.framebuffer);
    this.bindAdjustmentResources(layer);
    loadEffectUniforms(layer.effect, this.effectParameters);
    const location = this.adjustmentLocations;
    gl.uniform4f(location.view, view.x, view.y, view.width, view.height);
    gl.uniform4fv(location.p, this.effectParameters);
    gl.uniform1i(location.effect, effectCodes[layer.effect.type]);
    gl.uniform1i(location.blend, blendCode(layer.blendMode));
    gl.uniform1f(location.opacity, layer.opacity);
    gl.uniform1f(location.feather, layer.feather);
    gl.uniform1i(location.masked, layer.mask ? 1 : 0);
    this.bindMask(this.adjustmentProgram, layer.mask?.edits ? layer.mask : null, view, layer.feather);
    if (layer.mask) {
      const { x, y, width, height } = layer.mask;
      gl.uniform4f(location.region, x, y, x + width, y + height);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  render(doc: PaintDocument, view: Rect, width: number, height: number) {
    const halo = doc.layers.reduce((radius, layer) => radius +
      (layer.kind === 'adjustment' && layer.visible && layer.opacity > 0 ? detailRadius(layer.effect) : 0), 0);
    const sx = width / view.width;
    const sy = height / view.height;
    const padX = Math.min(Math.ceil(halo * sx), Math.floor((this.maxTextureSize - width) / 2));
    const padY = Math.min(Math.ceil(halo * sy), Math.floor((this.maxTextureSize - height) / 2));
    const targetWidth = width + 2 * padX;
    const targetHeight = height + 2 * padY;
    const paddedView: Rect = {
      x: view.x - padX / sx, y: view.y - padY / sy, width: targetWidth / sx, height: targetHeight / sy,
    };
    this.resize(targetWidth, targetHeight, width, height);
    const gl = this.gl;
    this.serial++;
    let [active, spare] = this.targets!;
    gl.viewport(0, 0, targetWidth, targetHeight);
    gl.bindFramebuffer(gl.FRAMEBUFFER, active.framebuffer);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const clipped = intersection(doc.frame, paddedView);
    if (clipped) {
      const left = Math.round((clipped.x - paddedView.x) * sx);
      const right = Math.round((clipped.x + clipped.width - paddedView.x) * sx);
      const top = Math.round((clipped.y - paddedView.y) * sy);
      const bottom = Math.round((clipped.y + clipped.height - paddedView.y) * sy);
      for (const layer of doc.layers) {
        if (!layer.visible || layer.opacity === 0) continue;
        if (layer.kind === 'adjustment' && layer.mask && !intersection(layer.mask, paddedView)) continue;
        if (layer.kind === 'raster') {
          if (!layer.surface.source && !layer.surface.edits.size) continue;
          const blend = blendCode(layer.blendMode) > 0;
          if (blend) {
            gl.disable(gl.SCISSOR_TEST);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, active.framebuffer);
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, spare.framebuffer);
            gl.blitFramebuffer(0, 0, targetWidth, targetHeight, 0, 0, targetWidth, targetHeight, gl.COLOR_BUFFER_BIT, gl.NEAREST);
          }
          gl.bindFramebuffer(gl.FRAMEBUFFER, blend ? spare.framebuffer : active.framebuffer);
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(left, targetHeight - bottom, right - left, bottom - top);
          this.drawRaster(layer, paddedView, clipped, blend ? active.texture : null);
          if (blend) [active, spare] = [spare, active];
        } else {
          this.adjust(layer, paddedView, active, spare);
          [active, spare] = [spare, active];
        }
      }
    }
    this.drawScreen(this.outputProgram, active.texture, null);
    gl.viewport(0, 0, width, height);
    gl.uniform4f(this.outputRegion, padX / targetWidth, padY / targetHeight, width / targetWidth, height / targetHeight);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    for (const [source, cached] of this.textures) {
      if (cached.drawn !== this.serial) {
        gl.deleteTexture(cached.texture);
        this.textures.delete(source);
      }
    }
    for (const [cube, cached] of this.lookups) {
      if (cached.drawn !== this.serial) {
        gl.deleteTexture(cached.texture);
        this.lookups.delete(cube);
      }
    }
    for (const [mask, cached] of this.masks) {
      if (cached.drawn !== this.serial) {
        gl.deleteTexture(cached.texture);
        this.masks.delete(mask);
      }
    }
  }

  sample(x: number, y: number): Uint8Array {
    const pixel = new Uint8Array(4);
    this.gl.readPixels(x, this.canvas.height - 1 - y, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixel);
    return pixel;
  }

  dispose() {
    const gl = this.gl;
    this.releaseTargets();
    for (const { texture } of this.textures.values()) gl.deleteTexture(texture);
    this.textures.clear();
    gl.deleteTexture(this.curveTexture);
    gl.deleteTexture(this.emptyLookup);
    for (const { texture } of this.lookups.values()) gl.deleteTexture(texture);
    this.lookups.clear();
    for (const { texture } of this.masks.values()) gl.deleteTexture(texture);
    this.masks.clear();
    gl.deleteBuffer(this.geometry);
    gl.deleteVertexArray(this.rasterArray);
    gl.deleteVertexArray(this.screenArray);
    gl.deleteProgram(this.rasterProgram);
    gl.deleteProgram(this.adjustmentProgram);
    gl.deleteProgram(this.outputProgram);
  }
}

export function exportImage(doc: PaintDocument, type: 'image/png' | 'image/jpeg') {
  return renderFile(doc, doc.frame, type, null);
}

export async function exportSelection(doc: PaintDocument, selection: Mask) {
  const mask = clipMask(selection, doc.frame);
  if (!mask) throw new Error('选区与画布不相交。');
  const local = { x: mask.x - doc.frame.x, y: mask.y - doc.frame.y };
  const area = intersection({ x: 0, y: 0, width: doc.frame.width, height: doc.frame.height },
    pixelRect(local, { x: local.x + mask.width, y: local.y + mask.height }));
  if (!area) throw new Error('选区没有可导出的像素。');
  const frame = { ...area, x: doc.frame.x + area.x, y: doc.frame.y + area.y };
  return { frame, blob: await renderFile(doc, frame, 'image/png', mask) };
}

async function renderFile(doc: PaintDocument, frame: Rect, type: 'image/png' | 'image/jpeg', mask: Mask | null) {
  const { x, y, width, height } = frame;
  const output = makeCanvas(width, height);
  const ctx = context2D(output);
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  const maskedTile = mask ? makeCanvas(1, 1) : null;
  const chunk = Math.min(2048, renderer.maxTextureSize);
  try {
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
    }
    for (let row = 0; row < height; row += chunk) {
      for (let column = 0; column < width; column += chunk) {
        const w = Math.min(width - column, chunk);
        const h = Math.min(height - row, chunk);
        const region = { x: x + column, y: y + row, width: w, height: h };
        renderer.render(doc, region, w, h);
        if (mask && maskedTile) {
          if (maskedTile.width !== w) maskedTile.width = w;
          if (maskedTile.height !== h) maskedTile.height = h;
          const target = context2D(maskedTile);
          target.globalCompositeOperation = 'copy';
          target.drawImage(renderer.canvas, 0, 0);
          const coverage = rasterMask(mask, region, w, h);
          target.globalCompositeOperation = 'destination-in';
          target.drawImage(coverage, 0, 0);
          ctx.drawImage(maskedTile, column, row);
          coverage.width = 1;
        } else ctx.drawImage(renderer.canvas, column, row);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    return await encodeCanvas(output, type, 0.92);
  } finally {
    renderer.dispose();
    output.width = 1;
    if (maskedTile) maskedTile.width = 1;
    output.height = 1;
  }
}

export function drawSample(renderer: CanvasRenderer, doc: PaintDocument, region: Rect, width = region.width, height = region.height, background?: string) {
  const image = makeCanvas(width, height);
  renderer.render(doc, region, width, height);
  const ctx = context2D(image, true);
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(renderer.canvas, 0, 0);
  return ctx;
}

function renderSample(renderer: CanvasRenderer, doc: PaintDocument, region: Rect, maxEdge: number, background?: string) {
  const scale = Math.min(1, maxEdge / Math.max(region.width, region.height));
  return drawSample(renderer, doc, region, Math.max(1, Math.round(region.width * scale)), Math.max(1, Math.round(region.height * scale)), background);
}

export async function captureCanvas(doc: PaintDocument, selection: Mask | null) {
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    const overview = renderSample(renderer, doc, doc.frame, 960, '#eeeeef').canvas;
    const detail = selection ? renderSample(renderer, doc, selection, 1000, '#eeeeef').canvas : null;
    if (detail && selection?.edits) {
      const selected = rasterMask(selection, selection, detail.width, detail.height, 0);
      const ctx = context2D(detail);
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(selected, 0, 0);
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#dedfe2';
      ctx.fillRect(0, 0, detail.width, detail.height);
    }
    const [canvas, crop] = await Promise.all([encodeCanvas(overview), detail ? encodeCanvas(detail) : null]);
    return { canvas, crop };
  } finally {
    renderer.dispose();
  }
}

export function analyzeLevels(doc: PaintDocument, region: Rect, selection?: Mask | null) {
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    const ctx = renderSample(renderer, doc, region, 384);
    const image = ctx.canvas;
    const { data } = ctx.getImageData(0, 0, image.width, image.height);
    const coverage = selection?.edits && context2D(rasterMask(selection, region, image.width, image.height, 0), true)
      .getImageData(0, 0, image.width, image.height).data;
    const histogram = new Uint32Array(256);
    let count = 0;
    for (let offset = 0; offset < data.length; offset += 4) {
      if (data[offset + 3] < 128 || (coverage && coverage[offset + 3] < 128)) continue;
      histogram[Math.round(0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2])]++;
      count++;
    }
    if (count < 10) return null;
    const percentile = (ratio: number) => {
      let cumulative = 0;
      return histogram.findIndex(value => (cumulative += value) >= count * ratio);
    };
    const black = percentile(0.01);
    const white = percentile(0.99);
    return white - black < 24 ? null : { black, white };
  } finally {
    renderer.dispose();
  }
}
