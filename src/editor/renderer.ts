import { type AdjustmentLayer, type PaintDocument, type RasterLayer } from './document';
import { bounds, corners, intersection, toLocal, toWorld, type Rect } from './geometry';
import { context2D, encodeCanvas, makeCanvas, type RasterTile } from './raster';
import { rasterFragment, rasterVertex, screenFragment, screenVertex, toneFragment } from './shaders';

interface Target { texture: WebGLTexture; framebuffer: WebGLFramebuffer }
interface CachedTexture { texture: WebGLTexture; revision: number; drawn: number }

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
  private toneProgram: WebGLProgram;
  private outputProgram: WebGLProgram;
  private geometry: WebGLBuffer;
  private rasterArray: WebGLVertexArrayObject;
  private screenArray: WebGLVertexArrayObject;
  private positions = new Float32Array(16);
  private textures = new Map<HTMLImageElement | RasterTile, CachedTexture>();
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
    this.toneProgram = program(gl, screenVertex, toneFragment);
    this.outputProgram = program(gl, screenVertex, screenFragment);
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

  private resize(width: number, height: number) {
    if (width === this.targetWidth && height === this.targetHeight) return;
    this.releaseTargets();
    this.canvas.width = width;
    this.canvas.height = height;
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

  private drawRaster(layer: RasterLayer, view: Rect, clipped: Rect) {
    const gl = this.gl;
    const { surface, placement } = layer;
    const local = bounds(corners(clipped).map(point => toLocal(point, placement, surface)));
    if (!intersection(local, surface.bounds)) return;
    gl.useProgram(this.rasterProgram);
    gl.bindVertexArray(this.rasterArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.geometry);
    gl.uniform4f(gl.getUniformLocation(this.rasterProgram, 'view'), view.x, view.y, view.width, view.height);
    gl.uniform1f(gl.getUniformLocation(this.rasterProgram, 'opacity'), layer.opacity);
    gl.enable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE0);
    const source = surface.source?.image;
    if (surface.edits.size === 0) {
      if (source) {
        this.sourceTexture(source);
        this.quad(layer, surface.bounds, { x: 0, y: 0, width: 1, height: 1 });
      }
      return;
    }
    for (const key of surface.keys(local)) {
      const edited = surface.edits.get(key);
      if (edited) {
        this.sourceTexture(edited);
        this.quad(layer, edited.rect, { x: 0, y: 0, width: 1, height: 1 });
      } else if (source) {
        const rect = surface.tileRect(key);
        this.sourceTexture(source);
        this.quad(layer, rect, { x: rect.x / surface.width, y: rect.y / surface.height, width: rect.width / surface.width, height: rect.height / surface.height });
      }
    }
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

  private adjust(layer: AdjustmentLayer, view: Rect, from: Target, to: Target) {
    const gl = this.gl;
    const shader = this.toneProgram;
    this.drawScreen(shader, from.texture, to.framebuffer);
    const { exposure, contrast, saturation, gamma, black, white } = layer.tone;
    gl.uniform4f(gl.getUniformLocation(shader, 'view'), view.x, view.y, view.width, view.height);
    gl.uniform4f(gl.getUniformLocation(shader, 'tone'), exposure, 1 + contrast, 1 + saturation, gamma);
    gl.uniform2f(gl.getUniformLocation(shader, 'levels'), black / 255, white / 255);
    gl.uniform1f(gl.getUniformLocation(shader, 'opacity'), layer.opacity);
    gl.uniform1f(gl.getUniformLocation(shader, 'feather'), layer.feather);
    gl.uniform1i(gl.getUniformLocation(shader, 'masked'), layer.mask ? 1 : 0);
    if (layer.mask) {
      const { x, y, width, height } = layer.mask;
      gl.uniform4f(gl.getUniformLocation(shader, 'region'), x, y, x + width, y + height);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  render(doc: PaintDocument, view: Rect, width: number, height: number) {
    this.resize(width, height);
    const gl = this.gl;
    this.serial++;
    let [active, spare] = this.targets!;
    gl.viewport(0, 0, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, active.framebuffer);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const clipped = intersection(doc.frame, view);
    if (clipped) {
      const sx = width / view.width;
      const sy = height / view.height;
      const left = Math.round((clipped.x - view.x) * sx);
      const right = Math.round((clipped.x + clipped.width - view.x) * sx);
      const top = Math.round((clipped.y - view.y) * sy);
      const bottom = Math.round((clipped.y + clipped.height - view.y) * sy);
      for (const layer of doc.layers) {
        if (!layer.visible || layer.opacity === 0) continue;
        if (layer.kind === 'raster') {
          gl.bindFramebuffer(gl.FRAMEBUFFER, active.framebuffer);
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(left, height - bottom, right - left, bottom - top);
          this.drawRaster(layer, view, clipped);
        } else {
          this.adjust(layer, view, active, spare);
          [active, spare] = [spare, active];
        }
      }
    }
    this.drawScreen(this.outputProgram, active.texture, null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    for (const [source, cached] of this.textures) {
      if (cached.drawn !== this.serial) {
        gl.deleteTexture(cached.texture);
        this.textures.delete(source);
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
    gl.deleteBuffer(this.geometry);
    gl.deleteVertexArray(this.rasterArray);
    gl.deleteVertexArray(this.screenArray);
    gl.deleteProgram(this.rasterProgram);
    gl.deleteProgram(this.toneProgram);
    gl.deleteProgram(this.outputProgram);
  }
}

export async function exportImage(doc: PaintDocument, type: 'image/png' | 'image/jpeg') {
  const { x, y, width, height } = doc.frame;
  const output = makeCanvas(width, height);
  const ctx = context2D(output);
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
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
        renderer.render(doc, { x: x + column, y: y + row, width: w, height: h }, w, h);
        ctx.drawImage(renderer.canvas, column, row);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    return await encodeCanvas(output, type, 0.92);
  } finally {
    renderer.dispose();
    output.width = 1;
    output.height = 1;
  }
}

function renderSample(renderer: CanvasRenderer, doc: PaintDocument, region: Rect, maxEdge: number, background?: string) {
  const scale = Math.min(1, maxEdge / Math.max(region.width, region.height));
  const width = Math.max(1, Math.round(region.width * scale));
  const height = Math.max(1, Math.round(region.height * scale));
  const image = makeCanvas(width, height);
  renderer.render(doc, region, width, height);
  const ctx = context2D(image);
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(renderer.canvas, 0, 0);
  return { image, ctx };
}

export async function captureCanvas(doc: PaintDocument, selection: Rect | null) {
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    const overview = renderSample(renderer, doc, doc.frame, 960, '#eeeeef').image;
    const detail = selection ? renderSample(renderer, doc, selection, 1000, '#eeeeef').image : null;
    const [canvas, crop] = await Promise.all([encodeCanvas(overview), detail ? encodeCanvas(detail) : null]);
    return { canvas, crop };
  } finally {
    renderer.dispose();
  }
}

export function analyzeLevels(doc: PaintDocument, region: Rect) {
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    const { image, ctx } = renderSample(renderer, doc, region, 384);
    const { data } = ctx.getImageData(0, 0, image.width, image.height);
    const histogram = new Uint32Array(256);
    let count = 0;
    for (let offset = 0; offset < data.length; offset += 4) {
      if (data[offset + 3] < 128) continue;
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
