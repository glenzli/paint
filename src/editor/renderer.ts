import { adjustmentFragment, gaussianFragment, maxGaussianTaps } from './adjustment-shader';
import { adjustmentRadius, gaussianSigma } from './adjustments';
import { blendCode } from './blend';
import { type ColorProof } from './color';
import { type Cube } from './cube';
import { curveResolution, curveTable, type Curves } from './curves';
import { layerMask, type AdjustmentLayer, type ClipTarget, type Layer, type PaintDocument, type RasterLayer, type TextLayer } from './document';
import { effectCodes, loadEffectUniforms } from './effect-uniforms';
import { maxFillStops, type LayerFill } from './fill';
import { bounds, clamp, clipPolygon, corners, hasWarp, intersection, meshVertices, outline, pixelRect, placedBounds, placementPlane,
  placementQuad, placementScale, placementScaleY, planeLocalBounds, projectionWeight, puppetDamage, rectInUnits, toLocal, toWorld, union,
  type Point, type Rect, type WarpPlane } from './geometry';
import { findLayer, listLayers } from './layers';
import { clipMask, featheredMaskPixels, hasMask16, prepareMaskPages, rasterMask, rasterMask16, type Mask } from './mask';
import { context2D, encodeCanvas, makeCanvas, previewP3Tile, type RasterSurface, type RasterTile } from './raster';
import { layerCompositeFragment, rasterFragment, rasterVertex, screenFragment, screenVertex } from './shaders';
import { textBounds, textImage, textPoint } from './text';
import { P3_16, srgbToP3, U16_MAX, type RGB16 } from './wide-color';

interface Target { texture: WebGLTexture; framebuffer: WebGLFramebuffer }
interface Pass { active: Target; spare?: Target }
interface Scene {
  view: Rect;
  clipped: Rect;
  scissor: Rect;
  region?: Rect;
  fullClip?: Rect;
}
type TextureSource = HTMLCanvasElement | RasterTile;
interface CachedResource { texture: WebGLTexture; drawn: number; bytes: number }
interface CachedTexture extends CachedResource { revision: number }
interface Coverage extends CachedResource {
  key: string;
  pages?: Set<number>;
  pageSource?: ReturnType<typeof prepareMaskPages>;
}
interface MaskUniforms {
  enabled: WebGLUniformLocation | null;
  red: WebGLUniformLocation | null;
  region: WebGLUniformLocation | null;
}
interface Backdrop {
  target: Target;
  key: string;
  layers: Layer[];
  surfaces: { surface: RasterSurface; generation: number }[];
}
interface ArtworkState {
  layers: Layer[];
  rasters: { layer: RasterLayer; generation: number }[];
}
interface ComposedFrame extends ArtworkState {
  target: Target;
  view: Rect;
  key: string;
  screenReads: number;
}
interface Overview extends ArtworkState {
  target: Target;
  view: Rect;
  documentFrame: Rect;
}
interface ProgressiveFrame extends ComposedFrame {
  cameraView: Rect;
  documentFrame: Rect;
  scene: Scene;
  padX: number;
  padY: number;
  marginX: number;
  marginY: number;
  tiles: Rect[];
  pending: Set<Rect>;
}

const maxBackdropBytes = 128 * 1024 * 1024;
const maxRegionalTextureBytes = 48 * 1024 * 1024;
const overviewEdge = 768;
const viewportTileEdge = 512;
const viewportSliceMs = 7;
const exportConversionRows = 8;
const maskPageEdge = 256;
const maxMaskPageSourceBytes = 64 * 1024 * 1024;

function sameRect(a: Rect, b: Rect) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function contains(outer: Rect, inner: Rect) {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height;
}

function textureRegion(view: Rect, source: Rect): Rect {
  return { x: (view.x - source.x) / source.width, y: (source.y + source.height - view.y - view.height) / source.height,
    width: view.width / source.width, height: view.height / source.height };
}

function sameLayers(previous: Layer[], current: Layer[]) {
  return previous.length === current.length && previous.every((layer, i) => layer === current[i]);
}

function transformedBounds(previous: readonly Layer[], current: readonly Layer[]): Rect | undefined | false {
  if (previous.length !== current.length) return false;
  let damage: Rect | undefined;
  for (const [i, layer] of current.entries()) {
    const prior = previous[i];
    if (prior === layer) continue;
    if (prior.id !== layer.id || prior.mask !== layer.mask || prior.opacity !== layer.opacity || prior.blendMode !== layer.blendMode
      || prior.visible !== layer.visible) return false;
    let area: Rect | undefined;
    if (prior.kind === 'group' && layer.kind === 'group' && prior.isolation === layer.isolation && prior.clipped === layer.clipped) {
      const nested = transformedBounds(prior.children, layer.children);
      if (nested === false) return false;
      area = nested;
    } else if (prior.kind === 'raster' && layer.kind === 'raster' && prior.surface === layer.surface && prior.placement !== layer.placement) {
      const clips = layer.clipped ?? [], before = prior.clipped ?? [];
      if (clips.length !== before.length || clips.some((clip, i) => clip.id !== before[i].id || clip.effect !== before[i].effect
        || clip.opacity !== before[i].opacity || clip.visible !== before[i].visible || clip.blendMode !== before[i].blendMode)) return false;
      const { surface } = layer;
      if (!drawn(layer) || (!surface.hasSource && !surface.edits.size)) continue;
      const local = surface.hasSource ? surface.bounds : bounds([...surface.edits.values()].flatMap(tile => corners(tile.rect)));
      const pinDamage = puppetDamage(prior.placement, layer.placement, surface, local);
      area = pinDamage === undefined ? union(placedBounds(local, prior.placement, surface), placedBounds(local, layer.placement, surface)) : pinDamage ?? undefined;
    } else return false;
    if (area) damage = damage ? union(damage, area) : area;
  }
  return damage;
}

function unchangedArtwork(state: ArtworkState, doc: PaintDocument) {
  return sameLayers(state.layers, doc.layers) && state.rasters.every(({ layer, generation }) => layer.surface.generation === generation);
}

function pad(rect: Rect, x: number, y: number): Rect {
  return { x: rect.x - x, y: rect.y - y, width: rect.width + 2 * x, height: rect.height + 2 * y };
}

function previewStep(scale: number) {
  return scale <= .125 ? 8 : scale <= .25 ? 4 : scale <= .5 ? 2 : 1;
}

function drawn(layer: Layer) {
  return layer.visible && layer.opacity > 0;
}

export function stackHalo(layers: readonly Layer[]): number {
  let radius = 0;
  for (const layer of layers) {
    if (!drawn(layer)) continue;
    if (layer.kind === 'adjustment') {
      radius += adjustmentRadius(layer.effect);
      continue;
    }
    const clips = layer.clipped ? stackHalo(layer.clipped) : 0;
    const children = layer.kind === 'group' ? stackHalo(layer.children) : 0;
    radius = layer.kind === 'group' && layer.isolation === 'auto' && !clips
      ? radius + children : Math.max(radius, clips + children);
  }
  return radius;
}

function needsIsolation(layers: readonly Layer[]): boolean {
  return layers.some(layer => drawn(layer) && (layer.kind === 'adjustment' || blendCode(layer.blendMode) !== 0 ||
    (layer.kind === 'group' && layer.isolation === 'auto' && needsIsolation(layer.children))));
}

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
  private backdrop?: Backdrop;
  private composed?: ComposedFrame;
  private progressive?: ProgressiveFrame;
  private exactViewport?: { view: Rect; documentFrame: Rect };
  private overview?: Overview;
  private cameraPreviewActive = false;
  private damageBackup?: { target: Target; width: number; height: number };
  private drawingRegion = false;
  private regionalTextureBytes = 0;
  private rasterProgram: WebGLProgram;
  private rasterView: WebGLUniformLocation | null;
  private rasterOpacity: WebGLUniformLocation | null;
  private rasterBlend: WebGLUniformLocation | null;
  private rasterConversion: WebGLUniformLocation | null;
  private readonly fillUniforms: Record<'mode' | 'count' | 'size' | 'line' | 'colors' | 'stops', WebGLUniformLocation | null>;
  private readonly fillColors = new Float32Array(maxFillStops * 4);
  private readonly fillStops = new Float32Array(maxFillStops);
  private adjustmentLuma: WebGLUniformLocation | null;
  private adjustmentProgram: WebGLProgram;
  private adjustmentLocations: Record<'view' | 'region' | 'p' | 'opacity' | 'feather' | 'masked' | 'effect' | 'blend'
    | 'blurStep' | 'blurTaps' | 'blurWeights', WebGLUniformLocation | null>;
  private gaussianProgram?: WebGLProgram;
  private gaussianLocations?: Record<'stride' | 'taps' | 'weights', WebGLUniformLocation | null>;
  private gaussianWeights = new Float32Array(maxGaussianTaps + 1);
  private effectParameters = new Float32Array(40);
  private outputProgram: WebGLProgram;
  private outputRegion: WebGLUniformLocation | null;
  private outputPreview: WebGLUniformLocation | null;
  private outputHasOverview: WebGLUniformLocation | null;
  private outputOverviewRegion: WebGLUniformLocation | null;
  private outputProofEdge: WebGLUniformLocation | null;
  private outputProofBounds: WebGLUniformLocation | null;
  private outputConvert: WebGLUniformLocation | null;
  private proofTexture?: { proof: ColorProof; texture: WebGLTexture };
  private compositeProgram: WebGLProgram;
  private compositeBlend: WebGLUniformLocation | null;
  private compositeOpacity: WebGLUniformLocation | null;
  private compositeReplaceBackdrop: WebGLUniformLocation | null;
  private geometry: WebGLBuffer;
  private rasterArray: WebGLVertexArrayObject;
  private screenArray: WebGLVertexArrayObject;
  private positions = new Float32Array(20);
  private geometryBytes = this.positions.byteLength;
  private meshes = new WeakMap<WarpPlane, Map<string, Float32Array<ArrayBuffer>>>();
  private textures = new Map<TextureSource, CachedTexture>();
  private masks = new Map<Mask, Coverage>();
  private maskUniforms = new Map<WebGLProgram, MaskUniforms>();
  private curveTexture: WebGLTexture;
  private currentCurves: Curves | null = null;
  private curveTables = new WeakMap<Curves, Float32Array<ArrayBuffer>>();
  private emptyLookup: WebGLTexture;
  private lookups = new Map<Cube, CachedResource>();
  private serial = 0;
  private documentId: string | undefined;
  private targets: [Target, Target] | null = null;
  private scratch: Target[] = [];
  private targetWidth = 0;
  private targetHeight = 0;
  private targetWide = false;
  private wideReadback?: { target: Target; x: number; y: number; width: number; height: number };
  private readbackPixels?: Float32Array<ArrayBuffer>;
  private readbackBuffer?: WebGLBuffer;
  private readbackBufferBytes = 0;
  private uploadPixels?: Uint16Array<ArrayBuffer>;
  private previewScale = 1;
  private readonly norm16: { R16_EXT: number; RGB16_EXT: number; RGBA16_EXT: number } | null;
  private readonly floatComposite: boolean;
  private readonly floatLinear: boolean;
  readonly supportsWide: boolean;
  readonly maxTextureSize: number;

  get hasRetainedViewport() {
    return Boolean(this.exactViewport && this.composed && !this.cameraPreviewActive && !this.gl.isContextLost());
  }

  constructor(readonly canvas: HTMLCanvasElement, private inactiveTextureBudget = 0) {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    if (!gl) throw new Error('当前窗口无法启用 WebGL2。');
    this.gl = gl;
    this.norm16 = gl.getExtension('EXT_texture_norm16');
    this.floatComposite = Boolean(gl.getExtension('EXT_color_buffer_float') && gl.getExtension('EXT_float_blend'));
    this.floatLinear = Boolean(gl.getExtension('OES_texture_float_linear'));
    this.supportsWide = Boolean(this.norm16 && this.floatComposite);
    if ('drawingBufferColorSpace' in gl) gl.drawingBufferColorSpace = 'srgb';
    if ('unpackColorSpace' in gl) gl.unpackColorSpace = 'srgb';
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.rasterProgram = program(gl, rasterVertex, rasterFragment);
    this.rasterView = gl.getUniformLocation(this.rasterProgram, 'view');
    this.rasterOpacity = gl.getUniformLocation(this.rasterProgram, 'opacity');
    this.rasterBlend = gl.getUniformLocation(this.rasterProgram, 'layerBlend');
    this.rasterConversion = gl.getUniformLocation(this.rasterProgram, 'sourceConversion');
    const fillLocation = (name: string) => gl.getUniformLocation(this.rasterProgram, name);
    this.fillUniforms = { mode: fillLocation('fillMode'), count: fillLocation('fillStopCount'), size: fillLocation('fillSize'),
      line: fillLocation('fillLine'), colors: fillLocation('fillColors[0]'), stops: fillLocation('fillStops[0]') };
    this.adjustmentProgram = program(gl, screenVertex, adjustmentFragment);
    this.adjustmentLuma = gl.getUniformLocation(this.adjustmentProgram, 'workingLuma');
    this.outputProgram = program(gl, screenVertex, screenFragment);
    this.outputRegion = gl.getUniformLocation(this.outputProgram, 'outputRegion');
    this.outputPreview = gl.getUniformLocation(this.outputProgram, 'cameraPreview');
    this.outputHasOverview = gl.getUniformLocation(this.outputProgram, 'hasOverview');
    this.outputOverviewRegion = gl.getUniformLocation(this.outputProgram, 'overviewRegion');
    this.outputProofEdge = gl.getUniformLocation(this.outputProgram, 'proofEdge');
    this.outputProofBounds = gl.getUniformLocation(this.outputProgram, 'proofBounds');
    this.outputConvert = gl.getUniformLocation(this.outputProgram, 'convertToSrgb');
    gl.useProgram(this.outputProgram);
    gl.uniform1i(gl.getUniformLocation(this.outputProgram, 'proofLookup'), 5);
    gl.uniform1i(gl.getUniformLocation(this.outputProgram, 'overview'), 6);
    this.compositeProgram = program(gl, screenVertex, layerCompositeFragment);
    this.compositeBlend = gl.getUniformLocation(this.compositeProgram, 'layerBlend');
    this.compositeOpacity = gl.getUniformLocation(this.compositeProgram, 'opacity');
    this.compositeReplaceBackdrop = gl.getUniformLocation(this.compositeProgram, 'replaceBackdrop');
    gl.useProgram(this.compositeProgram);
    gl.uniform1i(gl.getUniformLocation(this.compositeProgram, 'coverage'), 3);
    gl.uniform1i(gl.getUniformLocation(this.compositeProgram, 'backdrop'), 4);
    const location = (name: string) => gl.getUniformLocation(this.adjustmentProgram, name);
    this.adjustmentLocations = {
      view: location('view'), region: location('region'), p: location('p[0]'), opacity: location('opacity'),
      feather: location('feather'), masked: location('masked'), effect: location('effect'), blend: location('layerBlend'),
      blurStep: location('blurStep'), blurTaps: location('blurTaps'), blurWeights: location('blurWeights[0]'),
    };
    gl.useProgram(this.adjustmentProgram);
    gl.uniform1i(location('curves'), 1);
    gl.uniform1i(location('lookup'), 2);
    gl.uniform1i(location('coverage'), 3);
    gl.uniform1i(location('blurred'), 4);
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
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 20, 16);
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
    if (this.targetWide && !this.floatLinear) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, this.targetWide ? gl.RGBA32F : gl.RGBA8, width, height, 0, gl.RGBA,
      this.targetWide ? gl.FLOAT : gl.UNSIGNED_BYTE, null);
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

  private resize(width: number, height: number, canvasWidth: number, canvasHeight: number, preserve?: Target) {
    if (this.canvas.width !== canvasWidth) this.canvas.width = canvasWidth;
    if (this.canvas.height !== canvasHeight) this.canvas.height = canvasHeight;
    if (width === this.targetWidth && height === this.targetHeight) return;
    this.releaseTargets(preserve);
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

  private releaseTargets(preserve?: Target) {
    this.releaseBackdrop();
    this.resetComposition();
    this.releaseScratch();
    for (const target of this.targets ?? []) {
      if (target !== preserve) this.deleteTarget(target);
    }
    this.targets = null;
    this.targetWidth = 0;
    this.targetHeight = 0;
    this.wideReadback = undefined;
  }

  private deleteTarget(target: Target) {
    this.gl.deleteFramebuffer(target.framebuffer);
    this.gl.deleteTexture(target.texture);
  }

  private releaseScratch() {
    for (const target of this.scratch) {
      this.gl.deleteFramebuffer(target.framebuffer);
      this.gl.deleteTexture(target.texture);
    }
    this.scratch = [];
  }

  private releaseBackdrop() {
    if (!this.backdrop) return;
    this.gl.deleteFramebuffer(this.backdrop.target.framebuffer);
    this.gl.deleteTexture(this.backdrop.target.texture);
    this.backdrop = undefined;
  }

  private resetComposition() {
    this.composed = undefined;
    this.progressive = undefined;
    this.exactViewport = undefined;
    this.releaseMaskPageSources();
    this.regionalTextureBytes = 0;
    const backup = this.damageBackup;
    if (backup) {
      this.gl.deleteFramebuffer(backup.target.framebuffer);
      this.gl.deleteTexture(backup.target.texture);
      this.damageBackup = undefined;
    }
  }

  private releaseOverview() {
    if (!this.overview) return;
    this.gl.deleteFramebuffer(this.overview.target.framebuffer);
    this.gl.deleteTexture(this.overview.target.texture);
    this.overview = undefined;
  }

  private sourceTexture(source: TextureSource) {
    const gl = this.gl;
    const tile = 'revision' in source ? source : null;
    const revision = tile?.revision ?? 0;
    const p3 = tile?.kind === 'p3' ? tile : null;
    gl.uniform1i(this.rasterConversion, Boolean(p3) === this.targetWide ? 0 : p3 ? -1 : 1);
    const cached = this.textures.get(source);
    if (cached?.revision === revision) {
      gl.bindTexture(gl.TEXTURE_2D, cached.texture);
      cached.drawn = this.serial;
      return;
    }
    const texture = cached?.texture ?? this.texture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    const { width, height } = tile?.rect ?? source as HTMLCanvasElement;
    if (width > this.maxTextureSize || height > this.maxTextureSize) {
      throw new Error('这张图片超出当前设备支持的纹理尺寸。');
    }
    if (p3) {
      if (!this.norm16) throw new Error('当前设备无法上传 16 位像素纹理。');
      let pixels = p3.pixels;
      if (p3.stride !== width) {
        // A tile view on a full image includes the gaps between its rows. Upload only
        // the tile's own pixels so WebKit need not copy those gaps between processes.
        const row = width * 4;
        const length = row * height;
        if (!this.uploadPixels || this.uploadPixels.length < length) this.uploadPixels = new Uint16Array(length);
        pixels = this.uploadPixels.subarray(0, length);
        for (let y = 0; y < height; y++) {
          const source = y * p3.stride * 4;
          pixels.set(p3.pixels.subarray(source, source + row), y * row);
        }
      }
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      if (cached) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_SHORT, pixels);
      else gl.texImage2D(gl.TEXTURE_2D, 0, this.norm16.RGBA16_EXT, width, height, 0, gl.RGBA, gl.UNSIGNED_SHORT, pixels);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    } else {
      const pixels = tile?.kind === 'srgb' ? tile.canvas : source as HTMLCanvasElement;
      if (cached) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
    const bytes = width * height * (p3 ? 8 : 4);
    if (!cached && this.drawingRegion) this.regionalTextureBytes += bytes;
    this.textures.set(source, { texture, revision, drawn: this.serial, bytes });
  }

  private quad(rect: Rect, uv: Rect, transform: (point: Point) => Point, weight?: (point: Point) => number) {
    const gl = this.gl;
    const tex = corners(uv);
    corners(rect).forEach((point, index) => {
      const world = transform(point);
      this.positions.set([world.x, world.y, tex[index].x, tex[index].y, weight?.(point) ?? 1], index * 5);
    });
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.positions);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private drawMesh(plane: WarpPlane, area: Rect, uv: Rect, reusable: boolean) {
    const gl = this.gl;
    let data: Float32Array<ArrayBuffer>;
    if (reusable) {
      let cached = this.meshes.get(plane);
      if (!cached) { cached = new Map(); this.meshes.set(plane, cached); }
      const key = [area.x, area.y, area.width, area.height, uv.x, uv.y, uv.width, uv.height].join('/');
      data = cached.get(key) ?? meshVertices(plane, area, uv);
      if (cached.size < 512) cached.set(key, data);
    } else data = meshVertices(plane, area, uv);
    if (!data.length) return;
    if (this.geometryBytes < data.byteLength) {
      this.geometryBytes = data.byteLength;
      gl.bufferData(gl.ARRAY_BUFFER, this.geometryBytes, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    gl.drawArrays(gl.TRIANGLES, 0, data.length / 5);
  }

  renderMeshPreview(source: RasterTile, plane: WarpPlane, area: Rect, view: Rect, width: number, height: number) {
    const gl = this.gl;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    this.setScissor();
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const scene = { view, clipped: view, scissor: { x: 0, y: 0, width, height } };
    this.beginPixels(scene, 1, 0, null, null);
    this.serial++;
    this.sourceTexture(source);
    this.drawMesh(plane, area, { x: 0, y: 0, width: 1, height: 1 }, false);
    this.evictInactiveResources();
  }

  prepareMeshPreview(source: RasterTile) {
    const gl = this.gl;
    gl.useProgram(this.rasterProgram);
    gl.activeTexture(gl.TEXTURE0);
    this.serial++;
    this.sourceTexture(source);
    this.evictInactiveResources();
  }

  private beginPixels({ view, region }: Scene, opacity: number, blend: number, mask: Mask | null, backdrop: WebGLTexture | null) {
    const gl = this.gl;
    gl.useProgram(this.rasterProgram);
    gl.bindVertexArray(this.rasterArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.geometry);
    gl.uniform4f(this.rasterView, view.x, view.y, view.width, view.height);
    gl.uniform1f(this.rasterOpacity, opacity);
    this.bindMask(this.rasterProgram, mask, view, mask?.feather ?? 0, region);
    gl.uniform1i(this.rasterBlend, blend);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, backdrop ?? this.curveTexture);
    if (backdrop) gl.disable(gl.BLEND);
    else gl.enable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE0);
  }

  private drawRaster(layer: RasterLayer, { clipped, fullClip }: Scene, begin: (mask: Mask | null) => void) {
    const { surface, placement } = layer;
    const mesh = hasWarp(placement) && placementPlane(placement, surface);
    const plane = !mesh && placement.perspective ? outline(placementQuad(placement, surface)) : undefined;
    const toLayer = (view: Rect) => {
      if (mesh) {
        const area = planeLocalBounds(mesh, view);
        return area && { x: area.x * surface.width, y: area.y * surface.height,
          width: area.width * surface.width, height: area.height * surface.height };
      }
      const visible = plane ? clipPolygon(plane, view) : corners(view);
      return visible.length >= 3 ? bounds(visible.map(point => toLocal(point, placement, surface))) : null;
    };
    const local = toLayer(clipped);
    if (!local || !intersection(local, surface.bounds)) return;
    const original = surface.source;
    const source = original?.kind === 'srgb' ? original.image : undefined;
    const edited: RasterTile[] = [];
    if (surface.edits.size || original?.kind === 'p3') {
      // Preserve the original's quad boundaries while only drawing tiles that intersect the patch.
      const tileArea = source && fullClip ? toLayer(fullClip) ?? local : local;
      for (const key of surface.keys(tileArea)) {
        const tile = surface.edits.get(key) ?? surface.sourceTile(key);
        if (tile) edited.push(tile);
      }
    }
    if (!surface.fill && !source && !edited.length) return;
    const mask = layerMask(layer);
    if (mask && !intersection(mask, fullClip ?? clipped)) return;
    begin(mask);
    const transform = (point: Point) => toWorld(point, placement, surface);
    const weight = placement.perspective ? (point: Point) => projectionWeight(point, placement, surface) : undefined;
    const draw = mesh ? (rect: Rect, uv: Rect) => this.drawMesh(mesh, rectInUnits(rect, surface), uv, true)
      : (rect: Rect, uv: Rect) => this.quad(rect, uv, transform, weight);
    if (surface.fill) {
      this.drawFill(surface.fill, surface.bounds, draw);
      return;
    }
    if (source) this.drawUnedited(layer, source, edited, local, draw);
    const step = previewStep(this.previewScale * Math.max(placementScale(placement), placementScaleY(placement)));
    for (const tile of edited) {
      if (fullClip && !intersection(tile.rect, local)) continue;
      this.sourceTexture(tile.kind === 'p3' && step > 1 ? previewP3Tile(tile, step) : tile);
      draw(tile.rect, { x: 0, y: 0, width: 1, height: 1 });
    }
  }

  private drawFill(fill: LayerFill, area: Rect, draw: (rect: Rect, uv: Rect) => void) {
    const gl = this.gl;
    const uniforms = this.fillUniforms;
    for (const [index, stop] of fill.stops.entries()) {
      const color = Number.parseInt(stop.color.slice(1), 16);
      const red = (color >> 16) / 255, green = ((color >> 8) & 255) / 255, blue = (color & 255) / 255;
      const [r, g, b] = this.targetWide ? srgbToP3(red, green, blue) : [red, green, blue];
      const alpha = stop.opacity;
      this.fillStops[index] = stop.position;
      this.fillColors.set([r * alpha, g * alpha, b * alpha, alpha], index * 4);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
    gl.uniform1i(this.rasterConversion, 0);
    gl.uniform1i(uniforms.count, fill.stops.length);
    gl.uniform2f(uniforms.size, area.width, area.height);
    gl.uniform4f(uniforms.line, fill.start.x, fill.start.y, fill.end.x, fill.end.y);
    gl.uniform4fv(uniforms.colors, this.fillColors);
    gl.uniform1fv(uniforms.stops, this.fillStops);
    gl.uniform1i(uniforms.mode, fill.mode === 'solid' ? 1 : fill.mode === 'linear' ? 2 : 3);
    try {
      draw(area, { x: 0, y: 0, width: 1, height: 1 });
    } finally {
      gl.uniform1i(uniforms.mode, 0);
    }
  }

  private drawText(layer: TextLayer, { clipped, fullClip }: Scene, begin: (mask: Mask | null) => void) {
    if (!layer.style.content || !intersection(textBounds(layer), clipped)) return;
    const mask = layerMask(layer);
    if (mask && !intersection(mask, fullClip ?? clipped)) return;
    const { canvas, width, height } = textImage(layer.style);
    begin(mask);
    this.sourceTexture(canvas);
    this.quad({ x: 0, y: 0, width, height }, { x: 0, y: 0, width: 1, height: 1 }, point => textPoint(layer, point));
  }

  // Edited tiles replace the source there, including pixels made transparent by erasing.
  private drawUnedited(layer: RasterLayer, source: HTMLCanvasElement, edited: readonly RasterTile[], visible: Rect,
    drawRegion: (rect: Rect, uv: Rect) => void) {
    const { width, height } = layer.surface;
    let sourceBound = false;
    const draw = (x: number, y: number, w: number, h: number) => {
      const rect = { x, y, width: w, height: h };
      if (!intersection(rect, visible)) return;
      if (!sourceBound) {
        this.sourceTexture(source);
        sourceBound = true;
      }
      drawRegion(rect, { x: x / width, y: y / height, width: w / width, height: h / height });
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

  private uploadMask(mask: Mask, raster: Rect, width: number, height: number, feather: number, highPrecision: boolean) {
    const gl = this.gl;
    if (highPrecision && this.norm16) {
      const alpha = rasterMask16(mask, raster, width, height, feather);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, this.norm16.R16_EXT, width, height, 0, gl.RED, gl.UNSIGNED_SHORT, alpha);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    } else {
      const pixels = featheredMaskPixels(mask, raster, width, height, feather);
      if (pixels) {
        const { buffer, byteOffset, byteLength } = pixels.data;
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE,
          new Uint8Array(buffer, byteOffset, byteLength));
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      } else {
        const image = rasterMask(mask, raster, width, height, 0);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
        image.width = 1;
      }
    }
  }

  private releaseMaskPageSources(keep?: Coverage) {
    let bytes = 0;
    for (const coverage of this.masks.values()) bytes += coverage.pageSource?.bytes ?? 0;
    for (const coverage of this.masks.values()) {
      if (coverage === keep || (keep && bytes <= maxMaskPageSourceBytes)) continue;
      if (coverage.pageSource) {
        bytes -= coverage.pageSource.bytes;
        coverage.pageSource.dispose();
        coverage.pageSource = undefined;
      }
    }
  }

  private loadMaskPages(mask: Mask, raster: Rect, width: number, height: number, feather: number,
    coverage: Coverage, request: Rect) {
    const pages = coverage.pages!;
    const gl = this.gl;
    const columns = Math.ceil(width / maskPageEdge);
    const rows = Math.ceil(height / maskPageEdge);
    const left = Math.floor(request.x / maskPageEdge);
    const right = Math.ceil((request.x + request.width) / maskPageEdge);
    const top = Math.floor(request.y / maskPageEdge);
    const bottom = Math.ceil((request.y + request.height) / maskPageEdge);
    for (let row = top; row < bottom; row++) {
      for (let column = left; column < right; column++) {
        const id = row * columns + column;
        if (pages.has(id)) continue;
        let endColumn = column + 1;
        while (endColumn < right && !pages.has(row * columns + endColumn)) endColumn++;
        let endRow = row + 1;
        while (endRow < bottom) {
          let complete = true;
          for (let i = column; i < endColumn; i++) {
            if (pages.has(endRow * columns + i)) { complete = false; break; }
          }
          if (!complete) break;
          endRow++;
        }
        const x = column * maskPageEdge;
        const y = row * maskPageEdge;
        const w = Math.min(endColumn * maskPageEdge, width) - x;
        const h = Math.min(endRow * maskPageEdge, height) - y;
        if (!coverage.pageSource) {
          coverage.pageSource = prepareMaskPages(mask, raster, width, height, feather);
          this.releaseMaskPageSources(coverage);
        }
        const image = coverage.pageSource.read(x, y, w, h);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, image);
        image.width = 1;
        // Feather the whole missing rectangle together, sharing its input margin across page boundaries.
        for (let y = row; y < endRow; y++) {
          for (let x = column; x < endColumn; x++) pages.add(y * columns + x);
        }
      }
    }
    if (pages.size === columns * rows) {
      coverage.pages = undefined;
      coverage.pageSource?.dispose();
      coverage.pageSource = undefined;
    }
  }

  private bindMask(shader: WebGLProgram, mask: Mask | null, view: Rect, feather: number, work?: Rect) {
    const gl = this.gl;
    let uniforms = this.maskUniforms.get(shader);
    if (!uniforms) {
      uniforms = { enabled: gl.getUniformLocation(shader, 'useCoverage'), red: gl.getUniformLocation(shader, 'coverageRed'),
        region: gl.getUniformLocation(shader, 'coverageRegion') };
      this.maskUniforms.set(shader, uniforms);
    }
    const region = mask && intersection(mask, view);
    gl.uniform1i(uniforms.enabled, region ? 1 : 0);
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
    const highPrecision = Boolean(this.norm16 && hasMask16(mask));
    gl.uniform1i(uniforms.red, highPrecision ? 1 : 0);
    const paged = Boolean(work && this.progressive && !highPrecision);
    // Use the original texture dimensions and sample coordinates. Only the texels needed by this pass are rasterized now.
    const request = work && intersection(pad({ ...work, x: work.x - left, y: this.targetHeight - work.y - work.height - top }, 1, 1),
      { x: 0, y: 0, width, height });
    gl.uniform4f(uniforms.region, left / this.targetWidth, top / this.targetHeight, width / this.targetWidth, height / this.targetHeight);
    gl.activeTexture(gl.TEXTURE3);
    if (work && !request) {
      gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
      gl.activeTexture(gl.TEXTURE0);
      return;
    }
    let cached = this.masks.get(mask);
    if (cached?.key !== key) {
      cached?.pageSource?.dispose();
      const texture = cached?.texture ?? this.texture();
      const bytes = width * height * (highPrecision ? 2 : 4);
      if (!cached && this.drawingRegion) this.regionalTextureBytes += bytes;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (paged) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      } else {
        this.uploadMask(mask, raster, width, height, feather, highPrecision);
      }
      cached = { texture, key, drawn: this.serial, bytes, pages: paged ? new Set() : undefined };
      this.masks.set(mask, cached);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, cached.texture);
      cached.drawn = this.serial;
    }
    if (cached.pages) {
      if (request) this.loadMaskPages(mask, raster, width, height, feather, cached, request);
      else {
        cached.pageSource?.dispose();
        cached.pageSource = undefined;
        this.uploadMask(mask, raster, width, height, feather, highPrecision);
        cached.pages = undefined;
      }
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  private setScissor(region?: Rect) {
    const gl = this.gl;
    if (region) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(region.x, region.y, region.width, region.height);
    } else gl.disable(gl.SCISSOR_TEST);
  }

  private drawScreen(shader: WebGLProgram, from: WebGLTexture, to: WebGLFramebuffer | null, region?: Rect) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to);
    gl.bindVertexArray(this.screenArray);
    this.setScissor(region);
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
      const { cube } = effect;
      let resource = this.lookups.get(cube);
      if (!resource) {
        resource = { texture: this.lookupTexture(cube.size, cube.entries), drawn: this.serial, bytes: cube.entries.byteLength };
        if (this.drawingRegion) this.regionalTextureBytes += resource.bytes;
        this.lookups.set(cube, resource);
      }
      resource.drawn = this.serial;
      gl.bindTexture(gl.TEXTURE_3D, resource.texture);
    } else {
      gl.bindTexture(gl.TEXTURE_3D, this.emptyLookup);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  private blurForAdjustment(layer: AdjustmentLayer, scene: Scene, from: Target) {
    const sigma = gaussianSigma(layer.effect);
    if (!sigma) return;
    const { view } = scene;
    const available = scene.region ?? this.frameBounds();
    const selected = layer.mask ? this.damagePixels(view, layer.mask, 1, 1) : available;
    const output = selected && intersection(selected, available);
    if (!output) return;

    const gl = this.gl;
    if (!this.gaussianProgram || !this.gaussianLocations) {
      const shader = program(gl, screenVertex, gaussianFragment);
      this.gaussianProgram = shader;
      this.gaussianLocations = { stride: gl.getUniformLocation(shader, 'stride'), taps: gl.getUniformLocation(shader, 'taps'),
        weights: gl.getUniformLocation(shader, 'weights[0]') };
    }
    const shader = this.gaussianProgram;
    const { stride, taps, weights } = this.gaussianLocations;
    const extent = 3 * sigma;
    const sx = this.targetWidth / view.width;
    const sy = this.targetHeight / view.height;
    const samples = clamp(Math.ceil(extent * Math.max(sx, sy)), 1, maxGaussianTaps);
    const step = extent / samples;
    const kernel = this.gaussianWeights;
    let total = 1;
    kernel[0] = 1;
    for (let i = 1; i <= samples; i++) {
      kernel[i] = Math.exp(-.5 * (i * step / sigma) ** 2);
      total += 2 * kernel[i];
    }
    for (let i = 0; i <= samples; i++) kernel[i] /= total;

    const horizontalRegion = intersection(pad(output, 0, Math.ceil(extent * sy) + 1), available)!;
    const horizontal = this.takeTarget();
    try {
      this.drawScreen(shader, from.texture, horizontal.framebuffer, horizontalRegion);
      gl.uniform1i(taps, samples);
      gl.uniform1fv(weights, kernel);
      gl.uniform2f(stride, step / view.width, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      // Finish the vertical pass in the adjustment shader only where its mask has coverage.
      return { horizontal, samples, step: step / view.height };
    } catch (error) {
      this.scratch.push(horizontal);
      throw error;
    }
  }

  private adjust(layer: AdjustmentLayer, scene: Scene, from: Target, to: Target, opacity: number) {
    const { view, region } = scene;
    const blurred = this.blurForAdjustment(layer, scene, from);
    const gl = this.gl;
    try {
      this.drawScreen(this.adjustmentProgram, from.texture, to.framebuffer, region);
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_2D, blurred?.horizontal.texture ?? from.texture);
      if (this.targetWide) gl.uniform3f(this.adjustmentLuma, .22897456, .69173852, .07928691);
      else gl.uniform3f(this.adjustmentLuma, .2126, .7152, .0722);
      this.bindAdjustmentResources(layer);
      loadEffectUniforms(layer.effect, this.effectParameters);
      const location = this.adjustmentLocations;
      gl.uniform4f(location.view, view.x, view.y, view.width, view.height);
      gl.uniform4fv(location.p, this.effectParameters);
      gl.uniform1i(location.effect, effectCodes[layer.effect.type]);
      gl.uniform1i(location.blend, blendCode(layer.blendMode));
      gl.uniform1i(location.blurTaps, blurred?.samples ?? 0);
      if (blurred) {
        gl.uniform1f(location.blurStep, blurred.step);
        gl.uniform1fv(location.blurWeights, this.gaussianWeights);
      }
      gl.uniform1f(location.opacity, opacity);
      gl.uniform1f(location.feather, layer.feather);
      gl.uniform1i(location.masked, layer.mask ? 1 : 0);
      this.bindMask(this.adjustmentProgram, layer.mask?.edits ? layer.mask : null, view, layer.feather, region);
      if (layer.mask) {
        const { x, y, width, height } = layer.mask;
        gl.uniform4f(location.region, x, y, x + width, y + height);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } finally {
      if (blurred) this.scratch.push(blurred.horizontal);
    }
  }

  private takeTarget() {
    return this.scratch.pop() ?? this.target(this.targetWidth, this.targetHeight);
  }

  private clear(target: Target, region?: Rect) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    this.setScissor(region);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  private applyAdjustment(layer: AdjustmentLayer, pass: Pass, scene: Scene, multiplier: number) {
    if (!drawn(layer) || (layer.mask && !intersection(layer.mask, scene.view))) return;
    const spare = pass.spare ?? this.takeTarget();
    this.adjust(layer, scene, pass.active, spare, layer.opacity * multiplier);
    pass.spare = pass.active;
    pass.active = spare;
  }

  private pixelsInto(layer: RasterLayer | TextLayer, pass: Pass, scene: Scene, opacity: number, blend: number) {
    if (layer.kind === 'raster' ? !layer.surface.hasSource && !layer.surface.edits.size : !layer.style.content) return;
    const gl = this.gl;
    const active = pass.active;
    let to = active;
    const begin = (mask: Mask | null) => {
      if (blend) {
        to = pass.spare ?? this.takeTarget();
        this.copyTarget(active, to, scene.region);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.framebuffer);
      this.setScissor(scene.scissor);
      this.beginPixels(scene, opacity, blend, mask, blend ? active.texture : null);
    };
    if (layer.kind === 'raster') this.drawRaster(layer, scene, begin);
    else this.drawText(layer, scene, begin);
    if (to !== active) {
      pass.active = to;
      pass.spare = active;
    }
  }

  private copyTarget(source: Target, destination: Target, from = { x: 0, y: 0, width: this.targetWidth, height: this.targetHeight }, to = from) {
    const gl = this.gl;
    this.setScissor();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source.framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, destination.framebuffer);
    gl.blitFramebuffer(from.x, from.y, from.x + from.width, from.y + from.height,
      to.x, to.y, to.x + to.width, to.y + to.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  }

  private composite(source: Target, pass: Pass, opacity: number, blend: number, { view, region }: Scene, mask: Mask | null, replaceBackdrop: boolean) {
    const gl = this.gl;
    const active = pass.active;
    const readsBackdrop = Boolean(blend) || replaceBackdrop;
    const output = readsBackdrop ? pass.spare ?? this.takeTarget() : active;
    this.drawScreen(this.compositeProgram, source.texture, output.framebuffer, region);
    gl.uniform1f(this.compositeOpacity, opacity);
    gl.uniform1i(this.compositeBlend, blend);
    gl.uniform1i(this.compositeReplaceBackdrop, replaceBackdrop ? 1 : 0);
    this.bindMask(this.compositeProgram, mask, view, mask?.feather ?? 0, region);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, readsBackdrop ? active.texture : this.curveTexture);
    gl.activeTexture(gl.TEXTURE0);
    if (!readsBackdrop) gl.enable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (readsBackdrop) {
      pass.active = output;
      pass.spare = active;
    }
  }

  private renderStack(layers: readonly Layer[], pass: Pass, scene: Scene, multiplier = 1) {
    for (const layer of layers) this.renderStackLayer(layer, pass, scene, multiplier);
  }

  private renderStackLayer(layer: Layer, pass: Pass, scene: Scene, multiplier: number) {
    if (!drawn(layer)) return;
    if (layer.kind === 'adjustment') this.applyAdjustment(layer, pass, scene, multiplier);
    else this.renderLayer(layer, pass, scene, multiplier);
  }

  private sceneKey({ view, clipped, scissor }: Scene) {
    return [view.x, view.y, view.width, view.height, clipped.x, clipped.y, clipped.width, clipped.height,
      scissor.x, scissor.y, scissor.width, scissor.height, this.previewScale].join('/');
  }

  private renderInteractiveStack(layers: Layer[], pass: Pass, scene: Scene, activeLayer?: string | null) {
    const location = findLayer(layers, activeLayer);
    const root = location?.parents[0] ?? location?.layer;
    const end = root ? layers.indexOf(root) : -1;
    if (end < 1 || this.targetWidth * this.targetHeight * (this.targetWide ? 16 : 4) > maxBackdropBytes) {
      this.releaseBackdrop();
      this.clear(pass.active);
      this.renderStack(layers, pass, scene);
      return;
    }
    const key = this.sceneKey(scene);
    const cache = this.backdrop;
    if (cache?.key === key && cache.layers.length === end && cache.layers.every((layer, i) => layers[i] === layer)
        && cache.surfaces.every(({ surface, generation }) => surface.generation === generation)) {
      this.copyTarget(cache.target, pass.active);
      this.renderStack(layers.slice(end), pass, scene);
      return;
    }
    const prefix = layers.slice(0, end);
    const lower = listLayers(prefix);
    if (lower.length < 12) {
      this.releaseBackdrop();
      this.clear(pass.active);
      this.renderStack(layers, pass, scene);
      return;
    }

    // The prefix contains only committed layers below the active layer. Its float buffer
    // retains the same backdrop for masks, blend modes and adjustments in the remaining stack.
    this.clear(pass.active);
    this.renderStack(prefix, pass, scene);
    const target = cache?.target ?? this.target(this.targetWidth, this.targetHeight);
    this.copyTarget(pass.active, target);
    this.backdrop = { target, key, layers: prefix, surfaces: lower.flatMap(layer =>
      layer.kind === 'raster' ? [{ surface: layer.surface, generation: layer.surface.generation }] : []) };
    this.renderStack(layers.slice(end), pass, scene);
  }

  private renderLayer(layer: ClipTarget, pass: Pass, scene: Scene, multiplier: number) {
    const opacity = layer.opacity * multiplier;
    const blend = blendCode(layer.blendMode);
    const hasClips = layer.clipped?.some(drawn);
    const mask = layer.kind === 'group' ? layer.mask ?? null : null;
    const maskedPassthrough = Boolean(mask && layer.kind === 'group' && layer.isolation === 'auto' && !hasClips);
    if (layer.kind === 'group') {
      if (!layer.children.length || (mask && !intersection(mask, scene.fullClip ?? scene.clipped))) return;
      if (!mask && !hasClips && (layer.isolation === 'auto' || (opacity === 1 && !blend && !needsIsolation(layer.children)))) {
        this.renderStack(layer.children, pass, scene, opacity);
        return;
      }
    } else if (!hasClips) {
      this.pixelsInto(layer, pass, scene, opacity, blend);
      return;
    }

    const isolated: Pass = { active: this.takeTarget() };
    try {
      // A masked pass-through group uses the same backdrop its children would normally see.
      if (maskedPassthrough) this.copyTarget(pass.active, isolated.active, scene.region);
      else this.clear(isolated.active, scene.region);
      if (layer.kind === 'group') this.renderStack(layer.children, isolated, scene, maskedPassthrough ? opacity : 1);
      else this.pixelsInto(layer, isolated, scene, 1, 0);
      for (const clip of layer.clipped ?? []) this.applyAdjustment(clip, isolated, scene, 1);
      this.composite(isolated.active, pass, maskedPassthrough ? 1 : opacity, blend, scene, mask, maskedPassthrough);
    } finally {
      this.scratch.push(isolated.active);
      if (isolated.spare) this.scratch.push(isolated.spare);
    }
  }

  private damageTarget({ width, height }: Rect) {
    const cached = this.damageBackup;
    if (cached && cached.width >= width && cached.height >= height) return cached.target;
    if (cached) {
      this.gl.deleteFramebuffer(cached.target.framebuffer);
      this.gl.deleteTexture(cached.target.texture);
      this.damageBackup = undefined;
    }
    const w = Math.min(this.maxTextureSize, Math.ceil(width / 64) * 64);
    const h = Math.min(this.maxTextureSize, Math.ceil(height / 64) * 64);
    const target = this.target(w, h);
    this.damageBackup = { target, width: w, height: h };
    return target;
  }

  private restoreMargin(backup: Target, target: Target, work: Rect, update: Rect) {
    const right = update.x + update.width;
    const top = update.y + update.height;
    const regions = [
      { x: work.x, y: work.y, width: work.width, height: update.y - work.y },
      { x: work.x, y: top, width: work.width, height: work.y + work.height - top },
      { x: work.x, y: update.y, width: update.x - work.x, height: update.height },
      { x: right, y: update.y, width: work.x + work.width - right, height: update.height },
    ];
    for (const region of regions) {
      if (region.width > 0 && region.height > 0) {
        this.copyTarget(backup, target, { ...region, x: region.x - work.x, y: region.y - work.y }, region);
      }
    }
  }

  private damageSince(frame: ArtworkState) {
    let damage: Rect | undefined;
    for (const { layer, generation } of frame.rasters) {
      const local = layer.surface.changedAreaSince(generation);
      if (!local) continue;
      const scale = Math.max(placementScale(layer.placement), placementScaleY(layer.placement));
      const filtering = layer.surface.wide ? 2 * previewStep(this.previewScale * scale) : 2;
      const padded = pad(local, filtering, filtering);
      const region = layer.placement.perspective || hasWarp(layer.placement) ? intersection(padded, layer.surface.bounds) ?? local : padded;
      const world = placedBounds(region, layer.placement, layer.surface);
      damage = damage ? union(damage, world) : world;
    }
    return damage;
  }

  private frameBounds(): Rect {
    return { x: 0, y: 0, width: this.targetWidth, height: this.targetHeight };
  }

  private pixelAt(view: Rect, point: Point): Point {
    return { x: (point.x - view.x) * this.targetWidth / view.width,
      y: this.targetHeight - (point.y - view.y) * this.targetHeight / view.height };
  }

  private damagePixels(view: Rect, damage: Rect, mx: number, my: number) {
    const changed = pixelRect(this.pixelAt(view, damage), this.pixelAt(view, { x: damage.x + damage.width, y: damage.y + damage.height }));
    return intersection(pad(changed, mx, my), this.frameBounds());
  }

  private replayRegion(layers: Layer[], current: Target, scene: Scene, update: Rect, work: Rect) {
    const { view, clipped } = scene;
    const sx = this.targetWidth / view.width;
    const sy = this.targetHeight / view.height;
    const world = { x: view.x + work.x / sx, y: view.y + (this.targetHeight - work.y - work.height) / sy,
      width: work.width / sx, height: work.height / sy };
    const localClip = intersection(clipped, world);
    const scissor = intersection(scene.scissor, work);
    if (!localClip || !scissor) {
      this.clear(current, update);
      return;
    }
    const pass: Pass = { active: current, spare: this.targets!.find(target => target !== current)! };
    // Work in the original viewport's coordinates. Save the margin that the ping-pong passes will temporarily overwrite.
    const backup = sameRect(work, update) ? undefined : this.damageTarget(work);
    if (backup) this.copyTarget(current, backup, work, { ...work, x: 0, y: 0 });
    this.clear(current, work);
    this.renderStack(layers, pass, { view, clipped: localClip, fullClip: clipped, scissor, region: work });
    if (pass.active !== current) this.copyTarget(pass.active, current, update);
    if (backup) this.restoreMargin(backup, current, work, update);
  }

  private refreshRegion(layers: Layer[], frame: ComposedFrame, scene: Scene, damage: Rect, halo: number) {
    const targetBounds = this.frameBounds();
    // A local adjustment can affect pixels beyond the dab and needs another margin as input.
    const mx = Math.ceil(halo * this.targetWidth / scene.view.width) + frame.screenReads;
    const my = Math.ceil(halo * this.targetHeight / scene.view.height) + frame.screenReads;
    const update = this.damagePixels(scene.view, damage, mx, my);
    if (!update) return true;
    const work = intersection(pad(update, mx, my), targetBounds)!;
    if (work.width * work.height > targetBounds.width * targetBounds.height / 3) return false;
    this.composed = undefined;
    this.drawingRegion = true;
    try {
      this.replayRegion(layers, frame.target, scene, update, work);
      this.composed = frame;
    } finally {
      this.drawingRegion = false;
    }
    return true;
  }

  private compose(layers: Layer[], scene: Scene, halo: number, activeLayer?: string | null) {
    const interactive = activeLayer !== undefined;
    const key = this.sceneKey(scene);
    const frame = this.composed;
    if (interactive && frame?.key === key) {
      const same = sameLayers(frame.layers, layers);
      const moved = same ? undefined : transformedBounds(frame.layers, layers);
      if (moved !== false) {
        const painted = this.damageSince(frame);
        const damage = painted && moved ? union(painted, moved) : painted ?? moved;
        // Keep current textures warm between local edits and placement changes.
        if (!damage || (this.regionalTextureBytes <= maxRegionalTextureBytes && this.refreshRegion(layers, frame, scene, damage, halo))) {
          if (!same) {
            frame.layers = layers.slice();
            frame.rasters = listLayers(layers).flatMap(layer => layer.kind === 'raster' ? [{ layer, generation: layer.surface.generation }] : []);
          } else for (const raster of frame.rasters) raster.generation = raster.layer.surface.generation;
          return frame.target;
        }
      }
    }

    this.composed = undefined;
    this.regionalTextureBytes = 0;
    this.serial++;
    const [active, spare] = this.targets!;
    const pass = { active, spare };
    this.renderInteractiveStack(layers, pass, scene, activeLayer);
    this.evictInactiveResources();
    if (interactive) {
      const stack = listLayers(layers);
      this.composed = { target: pass.active, view: scene.view, key, layers: layers.slice(),
        rasters: stack.flatMap(layer => layer.kind === 'raster' ? [{ layer, generation: layer.surface.generation }] : []),
        screenReads: stack.filter(layer => drawn(layer) && layer.kind !== 'raster' && layer.kind !== 'text').length };
    }
    return pass.active;
  }

  private currentOverview(doc: PaintDocument) {
    const existing = this.overview;
    if (existing && sameRect(existing.documentFrame, doc.frame) && unchangedArtwork(existing, doc)) return existing;
    this.releaseOverview();
  }

  private cacheOverview(frame: ComposedFrame, doc: PaintDocument) {
    const existing = this.currentOverview(doc);
    if (existing) return existing;
    if (!contains(frame.view, doc.frame)) return;
    const scale = Math.min(1, overviewEdge / Math.max(this.targetWidth, this.targetHeight));
    const width = Math.max(1, Math.round(this.targetWidth * scale));
    const height = Math.max(1, Math.round(this.targetHeight * scale));
    const target = this.target(width, height);
    this.copyTarget(frame.target, target, undefined, { x: 0, y: 0, width, height });
    const overview = { target, view: frame.view, documentFrame: { ...doc.frame }, layers: frame.layers,
      rasters: frame.rasters.map(raster => ({ ...raster })) };
    this.overview = overview;
    return overview;
  }

  previewCamera(doc: PaintDocument, view: Rect, width: number, height: number, proof?: ColorProof) {
    const partial = this.progressive;
    const frame = partial ?? this.composed;
    const viewport = partial ? { view: partial.cameraView, documentFrame: partial.documentFrame } : this.exactViewport;
    if (!frame || !viewport || this.documentId !== doc.id || this.targetWide !== (doc.workingSpace === P3_16)
      || this.canvas.width !== width || this.canvas.height !== height || !sameRect(viewport.documentFrame, doc.frame)
      || !unchangedArtwork(frame, doc)) return false;
    if (view.width !== viewport.view.width || view.height !== viewport.view.height) {
      // A zoom only needs the finished image. Let working targets go before allocating the next view's targets.
      this.releaseBackdrop();
      if (this.scratch.length) this.releaseScratch();
    }
    const overview = partial ? this.currentOverview(doc) : this.cacheOverview(frame, doc);
    this.present(frame.target, textureRegion(view, frame.view), doc.frame, view, proof, true, overview);
    this.wideReadback = undefined;
    this.cameraPreviewActive = true;
    return true;
  }

  private present(target: Target, region: Rect, frame: Rect, view: Rect, proof?: ColorProof, preview = false, overview?: Overview,
    destination?: Target) {
    const gl = this.gl;
    this.drawScreen(this.outputProgram, target.texture, destination?.framebuffer ?? null);
    gl.viewport(0, 0, destination ? this.targetWidth : this.canvas.width, destination ? this.targetHeight : this.canvas.height);
    gl.uniform4f(this.outputRegion, region.x, region.y, region.width, region.height);
    gl.uniform1i(this.outputPreview, preview ? 1 : 0);
    gl.uniform1i(this.outputHasOverview, overview ? 1 : 0);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, overview?.target.texture ?? target.texture);
    if (overview) {
      const fallback = textureRegion(view, overview.view);
      gl.uniform4f(this.outputOverviewRegion, fallback.x, fallback.y, fallback.width, fallback.height);
    }
    gl.uniform1i(this.outputConvert, !destination && this.targetWide && gl.drawingBufferColorSpace !== 'display-p3' ? 1 : 0);
    this.bindOutputProof(proof, frame, view);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private setPreviewScale(scale: number, settling: boolean) {
    if (settling && this.targetWide && previewStep(scale) !== previewStep(this.previewScale)) {
      // Release the previous zoom level before starting uploads for the new viewport.
      for (const [source, resource] of this.textures) {
        if ('revision' in source && source.kind === 'p3') {
          this.gl.deleteTexture(resource.texture);
          this.textures.delete(source);
        }
      }
    }
    this.previewScale = scale;
  }

  private viewportLayout(doc: PaintDocument, view: Rect, width: number, height: number) {
    const halo = stackHalo(doc.layers);
    const sx = width / view.width;
    const sy = height / view.height;
    const padX = Math.min(Math.ceil(halo * sx), Math.floor((this.maxTextureSize - width) / 2));
    const padY = Math.min(Math.ceil(halo * sy), Math.floor((this.maxTextureSize - height) / 2));
    const targetWidth = width + 2 * padX;
    const targetHeight = height + 2 * padY;
    const paddedView: Rect = { x: view.x - padX / sx, y: view.y - padY / sy, width: targetWidth / sx, height: targetHeight / sy };
    const clipped = intersection(doc.frame, paddedView);
    let scene: Scene | undefined;
    if (clipped) {
      const left = Math.round((clipped.x - paddedView.x) * sx);
      const right = Math.round((clipped.x + clipped.width - paddedView.x) * sx);
      const top = Math.round((clipped.y - paddedView.y) * sy);
      const bottom = Math.round((clipped.y + clipped.height - paddedView.y) * sy);
      scene = { view: paddedView, clipped, scissor: { x: left, y: targetHeight - bottom, width: right - left, height: bottom - top } };
    }
    return { halo, sx, sy, padX, padY, targetWidth, targetHeight, scene };
  }

  private startProgressive(doc: PaintDocument, view: Rect, width: number, height: number, damage?: Rect) {
    const previous = this.progressive ?? this.composed;
    const previousBounds = this.progressive?.documentFrame ?? this.exactViewport?.documentFrame;
    if (!previous || !previousBounds || !sameRect(previousBounds, doc.frame)) return;
    const layout = this.viewportLayout(doc, view, width, height);
    const scene = layout.scene;
    if (!scene) return;
    const stack = listLayers(doc.layers);
    const visible = stack.filter(layer => drawn(layer) && (layer.kind !== 'raster' || layer.surface.hasSource || layer.surface.edits.size));
    if (visible.length < 12 || width * height < 4 * viewportTileEdge ** 2) return;

    this.setPreviewScale(Math.min(layout.sx, layout.sy), true);
    this.cameraPreviewActive = false;
    this.releaseBackdrop();
    this.serial++;
    this.regionalTextureBytes = 0;
    this.wideReadback = undefined;
    this.releaseMaskPageSources();
    this.progressive = undefined;
    this.composed = undefined;
    this.exactViewport = undefined;
    let target: Target;
    try {
      this.resize(layout.targetWidth, layout.targetHeight, width, height, previous.target);
      target = this.targets!.find(candidate => candidate !== previous.target)!;
      // Fill the new target from the old picture once. Every completed tile replaces its preview, including transparent pixels.
      this.present(previous.target, textureRegion(scene.view, previous.view), doc.frame, scene.view,
        undefined, true, this.currentOverview(doc), target);
    } finally {
      if (!this.targets?.includes(previous.target)) this.deleteTarget(previous.target);
    }

    const tiles: Rect[] = [];
    const columns = Math.ceil(Math.max(width, this.targetWidth - viewportTileEdge / 4) / viewportTileEdge);
    const rows = Math.ceil(Math.max(height, this.targetHeight - viewportTileEdge / 4) / viewportTileEdge);
    for (let row = 0; row < rows; row++) {
      const y = Math.floor(row * this.targetHeight / rows);
      const top = Math.floor((row + 1) * this.targetHeight / rows);
      for (let column = 0; column < columns; column++) {
        const x = Math.floor(column * this.targetWidth / columns);
        const right = Math.floor((column + 1) * this.targetWidth / columns);
        tiles.push({ x, y, width: right - x, height: top - y });
      }
    }
    const screenReads = stack.filter(layer => drawn(layer) && layer.kind !== 'raster' && layer.kind !== 'text').length;
    const rasters = sameLayers(previous.layers, doc.layers) ? previous.rasters.map(raster => ({ ...raster }))
      : stack.flatMap(layer => layer.kind === 'raster' ? [{ layer, generation: layer.surface.generation }] : []);
    const marginX = Math.ceil(layout.halo * layout.sx) + screenReads;
    const marginY = Math.ceil(layout.halo * layout.sy) + screenReads;
    const update = damage && this.damagePixels(scene.view, damage, marginX, marginY);
    const frame: ProgressiveFrame = { target, view: scene.view, cameraView: view, documentFrame: { ...doc.frame }, scene,
      key: this.sceneKey(scene), layers: doc.layers.slice(), rasters, screenReads, padX: layout.padX, padY: layout.padY,
      marginX, marginY, tiles, pending: new Set(update ? tiles.filter(tile => intersection(tile, update)) : tiles) };
    this.progressive = frame;
    return frame;
  }

  private replayTile(frame: ProgressiveFrame, tile: Rect) {
    const work = intersection(pad(tile, frame.marginX, frame.marginY), this.frameBounds())!;
    this.replayRegion(frame.layers, frame.target, frame.scene, tile, work);
  }

  private closestTile(tiles: Set<Rect>, point: Point) {
    let closest: Rect | undefined;
    let distance = Infinity;
    for (const tile of tiles) {
      const dx = point.x - tile.x - tile.width / 2;
      const dy = point.y - tile.y - tile.height / 2;
      const value = dx * dx + dy * dy;
      if (value < distance) {
        distance = value;
        closest = tile;
      }
    }
    return closest;
  }

  private takeViewportRegion(frame: ProgressiveFrame, focus: Point, merge: boolean) {
    const tile = this.closestTile(frame.pending, focus);
    if (!tile) return;
    frame.pending.delete(tile);
    if (merge) {
      for (const neighbor of frame.pending) {
        if (neighbor.y === tile.y && neighbor.height === tile.height &&
          (neighbor.x + neighbor.width === tile.x || tile.x + tile.width === neighbor.x)) {
          frame.pending.delete(neighbor);
          return union(tile, neighbor);
        }
      }
    }
    return tile;
  }

  // null asks the caller to use the regular compositor, true queues another animation frame.
  renderProgressive(doc: PaintDocument, view: Rect, width: number, height: number, proof?: ColorProof, priority?: Point): boolean | null {
    if (this.documentId !== doc.id || this.targetWide !== (doc.workingSpace === P3_16)) return null;
    const sameSize = width === this.canvas.width && height === this.canvas.height;
    let placementChange: Rect | undefined;
    if (!this.progressive && sameSize && this.composed && this.exactViewport && sameRect(view, this.exactViewport.view)) {
      const moved = transformedBounds(this.composed.layers, doc.layers);
      if (!moved) return null;
      const layout = this.viewportLayout(doc, view, width, height);
      if (!layout.scene || this.composed.key !== this.sceneKey(layout.scene)) return null;
      const paint = this.damageSince(this.composed);
      placementChange = paint ? union(paint, moved) : moved;
      const mx = Math.ceil(layout.halo * layout.sx) + this.composed.screenReads;
      const my = Math.ceil(layout.halo * layout.sy) + this.composed.screenReads;
      const update = this.damagePixels(layout.scene.view, placementChange, mx, my);
      const work = update && intersection(pad(update, mx, my), this.frameBounds());
      if (!work || work.width * work.height <= this.targetWidth * this.targetHeight / 3) return null;
    }
    let frame = this.progressive;
    const starting = !frame || !sameSize || !sameRect(view, frame.cameraView) || !sameRect(doc.frame, frame.documentFrame)
      || !sameLayers(frame.layers, doc.layers);
    if (starting) frame = this.startProgressive(doc, view, width, height, placementChange);
    if (!frame) return null;
    this.cameraPreviewActive = false;
    const gl = this.gl;
    gl.viewport(0, 0, this.targetWidth, this.targetHeight);
    const start = performance.now();
    const damage = this.damageSince(frame);
    const update = damage && this.damagePixels(frame.view, damage, frame.marginX, frame.marginY);
    let painted = false;
    try {
      if (update) {
        // A live stroke can update part of a completed tile or paint ahead of a waiting tile.
        if (update.width * update.height <= viewportTileEdge ** 2) {
          this.replayTile(frame, update);
          painted = true;
        } else {
          for (const tile of frame.tiles) if (intersection(tile, update)) frame.pending.add(tile);
        }
      }
      if (damage) for (const raster of frame.rasters) raster.generation = raster.layer.surface.generation;

      const focus = priority ? this.pixelAt(frame.view, priority) : { x: this.targetWidth / 2, y: this.targetHeight / 2 };
      for (let i = 0; i < 3 && (!painted || (!starting && performance.now() - start < viewportSliceMs)); i++) {
        const tile = this.takeViewportRegion(frame, focus, !starting && !update);
        if (!tile) break;
        this.replayTile(frame, tile);
        painted = true;
      }
      this.present(frame.target, { x: frame.padX / this.targetWidth, y: frame.padY / this.targetHeight,
        width: width / this.targetWidth, height: height / this.targetHeight }, doc.frame, view, proof);
    } catch (error) {
      this.releaseMaskPageSources();
      this.progressive = undefined;
      throw error;
    }
    if (frame.pending.size) return true;

    this.progressive = undefined;
    this.composed = frame;
    this.exactViewport = { view, documentFrame: frame.documentFrame };
    this.wideReadback = this.targetWide ? { target: frame.target, x: frame.padX, y: frame.padY, width, height } : undefined;
    this.releaseMaskPageSources();
    this.evictInactiveResources();
    return false;
  }

  private prepareRender(doc: PaintDocument, view: Rect, width: number, height: number, wideDisplay: boolean, show: boolean) {
    const settling = this.cameraPreviewActive;
    this.cameraPreviewActive = false;
    if (this.progressive) this.releaseMaskPageSources();
    this.progressive = undefined;
    if (this.documentId !== doc.id) {
      this.releaseBackdrop();
      this.releaseOverview();
      this.resetComposition();
      this.releaseCachedResources();
      this.documentId = doc.id;
    }
    const wide = doc.workingSpace === P3_16;
    if (wide && !this.supportsWide) throw new Error('此图形设备无法精确合成 Display P3 16 位工程。');
    if (wide !== this.targetWide) {
      this.releaseOverview();
      this.releaseTargets();
      this.targetWide = wide;
    }
    this.currentOverview(doc);
    const gl = this.gl;
    const display = wide && wideDisplay ? 'display-p3' : 'srgb';
    if ('drawingBufferColorSpace' in gl && gl.drawingBufferColorSpace !== display) gl.drawingBufferColorSpace = display;
    const layout = this.viewportLayout(doc, view, width, height);
    this.setPreviewScale(wideDisplay ? Math.min(layout.sx, layout.sy) : Infinity, settling);
    this.resize(layout.targetWidth, layout.targetHeight, show ? width : 1, show ? height : 1);
    gl.viewport(0, 0, layout.targetWidth, layout.targetHeight);
    return layout;
  }

  render(doc: PaintDocument, view: Rect, width: number, height: number, proof?: ColorProof, wideDisplay = false, activeLayer?: string | null) {
    const { halo, padX, padY, targetWidth, targetHeight, scene } = this.prepareRender(doc, view, width, height, wideDisplay, true);
    let composed: Target;
    if (scene) {
      composed = this.compose(doc.layers, scene, halo, activeLayer);
    } else {
      this.releaseBackdrop();
      this.resetComposition();
      this.serial++;
      composed = this.targets![0];
      this.clear(composed);
      this.evictInactiveResources();
    }
    this.present(composed, { x: padX / targetWidth, y: padY / targetHeight, width: width / targetWidth, height: height / targetHeight },
      doc.frame, view, proof);
    this.exactViewport = this.composed ? { view, documentFrame: { ...doc.frame } } : undefined;
    this.wideReadback = this.targetWide ? { target: composed, x: padX, y: padY, width, height } : undefined;
  }

  async renderP3Tile(doc: PaintDocument, tile: Rect, yieldWork: () => Promise<void>) {
    const { width, height } = tile;
    const { padX, padY, scene } = this.prepareRender(doc, tile, width, height, false, false);
    this.releaseBackdrop();
    this.resetComposition();
    this.serial++;
    const [active, spare] = this.targets!;
    const pass: Pass = { active, spare };
    this.clear(active);
    if (scene) {
      let deadline = performance.now() + viewportSliceMs;
      for (let i = 0; i < doc.layers.length; i++) {
        this.renderStackLayer(doc.layers[i], pass, scene, 1);
        if (i + 1 < doc.layers.length && performance.now() >= deadline) {
          await yieldWork();
          deadline = performance.now() + viewportSliceMs;
        }
      }
    }
    this.evictInactiveResources();
    this.wideReadback = { target: pass.active, x: padX, y: padY, width, height };
  }

  async readP3Into(image: Uint16Array, destinationWidth: number, atX: number, atY: number, yieldWork?: () => Promise<void>) {
    const sample = this.wideReadback;
    if (!sample) throw new Error('需要先合成 Display P3 16 位缓冲区。');
    const { target, x, y, width, height } = sample;
    const gl = this.gl;
    const length = width * height * 4;
    if (!this.readbackPixels || this.readbackPixels.length < length) this.readbackPixels = new Float32Array(length);
    const rgba = this.readbackPixels;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    if (yieldWork) {
      const buffer = this.readbackBuffer ??= required(gl.createBuffer());
      const bytes = length * Float32Array.BYTES_PER_ELEMENT;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      if (bytes > this.readbackBufferBytes) {
        gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ);
        this.readbackBufferBytes = bytes;
      }
      gl.readPixels(x, y, width, height, gl.RGBA, gl.FLOAT, 0);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!fence) throw new Error('无法排程 Display P3 16 位导出像素读取。');
      gl.flush();
      try {
        // Submit to the GPU now and let the input and viewport run while it completes.
        let status: number;
        do {
          await yieldWork();
          status = gl.clientWaitSync(fence, 0, 0);
        } while (status === gl.TIMEOUT_EXPIRED);
        if (status === gl.WAIT_FAILED) throw new Error('无法读取 Display P3 16 位导出像素。');
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, rgba, 0, length);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      } finally {
        gl.deleteSync(fence);
      }
    } else {
      gl.readPixels(x, y, width, height, gl.RGBA, gl.FLOAT, rgba);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw new Error('无法读取 Display P3 16 位导出像素。');
    const channels = width * 4;
    const convert = (row: number) => {
      const source = (height - 1 - row) * channels;
      const destination = ((atY + row) * destinationWidth + atX) * 4;
      for (let channel = 0; channel < channels; channel++) {
        const value = rgba[source + channel];
        image[destination + channel] = value <= 0 ? 0 : value >= 1 ? U16_MAX : Math.round(value * U16_MAX);
      }
    };
    if (!yieldWork) {
      for (let row = 0; row < height; row++) convert(row);
      return;
    }
    // GPU readback has finished, but quantizing a whole tile can still block the WebView.
    let deadline = performance.now() + viewportSliceMs;
    for (let row = 0; row < height;) {
      const end = Math.min(row + exportConversionRows, height);
      while (row < end) convert(row++);
      if (row < height && performance.now() >= deadline) {
        await yieldWork();
        deadline = performance.now() + viewportSliceMs;
      }
    }
  }

  private bindOutputProof(proof: ColorProof | undefined, frame: Rect, view: Rect) {
    const gl = this.gl;
    gl.uniform1f(this.outputProofEdge, proof?.edge ?? 0);
    gl.activeTexture(gl.TEXTURE5);
    if (proof && this.proofTexture?.proof !== proof) {
      if (this.proofTexture) gl.deleteTexture(this.proofTexture.texture);
      const texture = required(gl.createTexture());
      gl.bindTexture(gl.TEXTURE_3D, texture);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      const rgb = proof.rgb;
      const internal = rgb instanceof Uint16Array ? required(this.norm16).RGB16_EXT : gl.RGB8;
      const type = rgb instanceof Uint16Array ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE;
      gl.texImage3D(gl.TEXTURE_3D, 0, internal, proof.edge, proof.edge, proof.edge, 0, gl.RGB, type, rgb);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      this.proofTexture = { proof, texture };
    }
    gl.bindTexture(gl.TEXTURE_3D, proof && this.proofTexture ? this.proofTexture.texture : this.emptyLookup);
    if (proof) {
      const left = (frame.x - view.x) / view.width;
      const top = 1 - (frame.y - view.y) / view.height;
      gl.uniform4f(this.outputProofBounds, left, top - frame.height / view.height, left + frame.width / view.width, top);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  private evictInactiveResources() {
    const inactive: { resource: CachedResource; release: () => void }[] = [];
    let bytes = 0;
    const collect = <K>(cache: Map<K, CachedResource>) => {
      for (const [key, resource] of cache) {
        if (resource.drawn === this.serial) continue;
        if (resource.bytes > this.inactiveTextureBudget || this.serial - resource.drawn > 90) {
          this.gl.deleteTexture(resource.texture);
          cache.delete(key);
        } else {
          bytes += resource.bytes;
          inactive.push({ resource, release: () => { this.gl.deleteTexture(resource.texture); cache.delete(key); } });
        }
      }
    };
    collect(this.textures);
    collect(this.lookups);
    collect(this.masks);
    if (bytes <= this.inactiveTextureBudget) return;
    // Keep recently compared layers and masks warm within the viewport's spare budget.
    inactive.sort((a, b) => a.resource.drawn - b.resource.drawn);
    for (const { resource, release } of inactive) {
      release();
      bytes -= resource.bytes;
      if (bytes <= this.inactiveTextureBudget) break;
    }
  }

  sample(x: number, y: number): Uint8Array {
    const pixel = new Uint8Array(4);
    this.gl.readPixels(x, this.canvas.height - 1 - y, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixel);
    return pixel;
  }

  sampleP3(x: number, y: number): RGB16 | undefined {
    const sample = this.wideReadback;
    if (!sample || x < 0 || y < 0 || x >= sample.width || y >= sample.height) return;
    const gl = this.gl;
    const pixel = new Float32Array(4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sample.target.framebuffer);
    gl.readPixels(sample.x + x, sample.y + sample.height - 1 - y, 1, 1, gl.RGBA, gl.FLOAT, pixel);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (pixel[3] <= 0) return;
    const channel = (index: number) => Math.round(clamp(pixel[index] / pixel[3], 0, 1) * U16_MAX);
    return [channel(0), channel(1), channel(2)];
  }

  private releaseCachedResources() {
    const gl = this.gl;
    if (this.proofTexture) gl.deleteTexture(this.proofTexture.texture);
    this.proofTexture = undefined;
    for (const { texture } of this.textures.values()) gl.deleteTexture(texture);
    this.textures.clear();
    for (const { texture } of this.lookups.values()) gl.deleteTexture(texture);
    this.lookups.clear();
    for (const { texture } of this.masks.values()) gl.deleteTexture(texture);
    this.masks.clear();
  }

  dispose() {
    const gl = this.gl;
    if (this.readbackBuffer) gl.deleteBuffer(this.readbackBuffer);
    this.readbackPixels = undefined;
    this.uploadPixels = undefined;
    this.releaseOverview();
    this.releaseTargets();
    this.releaseCachedResources();
    gl.deleteTexture(this.curveTexture);
    gl.deleteTexture(this.emptyLookup);
    gl.deleteBuffer(this.geometry);
    gl.deleteVertexArray(this.rasterArray);
    gl.deleteVertexArray(this.screenArray);
    gl.deleteProgram(this.rasterProgram);
    gl.deleteProgram(this.adjustmentProgram);
    if (this.gaussianProgram) gl.deleteProgram(this.gaussianProgram);
    gl.deleteProgram(this.outputProgram);
    gl.deleteProgram(this.compositeProgram);
  }
}

export function exportImage(doc: PaintDocument, type: 'image/png' | 'image/jpeg') {
  return renderFile(doc, doc.frame, type, null);
}

export function selectionRegion(doc: PaintDocument, selection: Mask) {
  const mask = clipMask(selection, doc.frame);
  if (!mask) throw new Error('选区与画布不相交。');
  const local = { x: mask.x - doc.frame.x, y: mask.y - doc.frame.y };
  const area = intersection({ x: 0, y: 0, width: doc.frame.width, height: doc.frame.height },
    pixelRect(local, { x: local.x + mask.width, y: local.y + mask.height }));
  if (!area) throw new Error('选区没有可导出的像素。');
  const frame = { ...area, x: doc.frame.x + area.x, y: doc.frame.y + area.y };
  return { frame, mask };
}

export async function exportSelection(doc: PaintDocument, selection: Mask) {
  const { frame, mask } = selectionRegion(doc, selection);
  return { frame, blob: await renderFile(doc, frame, 'image/png', mask) };
}

export function exportRegion(doc: PaintDocument, frame: Rect, renderer: CanvasRenderer) {
  return renderOutput(doc, frame, null, renderer, false, encodeCanvas);
}

export function exportPixels(doc: PaintDocument, frame: Rect, renderer: CanvasRenderer) {
  return renderOutput(doc, frame, null, renderer, false, output => context2D(output).getImageData(0, 0, frame.width, frame.height));
}

export function exportWorkQueue(painting?: () => boolean) {
  const queue = new MessageChannel();
  return {
    async next() {
      if (painting?.() && document.visibilityState === 'visible') {
        await new Promise<void>(resolve => {
          const frame = requestAnimationFrame(finish);
          function finish() {
            cancelAnimationFrame(frame);
            document.removeEventListener('visibilitychange', finish);
            resolve();
          }
          document.addEventListener('visibilitychange', finish);
        });
      }
      // Yield without depending on background-throttled timers.
      await new Promise<void>(resolve => {
        queue.port1.onmessage = () => resolve();
        queue.port2.postMessage(null);
      });
    },
    close() {
      queue.port1.close();
      queue.port2.close();
    },
  };
}

export async function exportP3Pixels(doc: PaintDocument, frame: Rect = doc.frame, mask?: Mask, shared?: CanvasRenderer,
  painting?: () => boolean) {
  if (doc.workingSpace !== P3_16) throw new Error('此工程不是 Display P3 16 位。');
  const { width, height } = frame;
  const result = new Uint16Array(width * height * 4);
  await readP3Bands(doc, frame, shared, painting,
    (row, rows) => result.subarray(row * width * 4, (row + rows) * width * 4), mask);
  return result;
}

export function streamP3Bands(doc: PaintDocument, frame: Rect, shared: CanvasRenderer, painting: (() => boolean) | undefined,
  write: (data: Uint16Array<ArrayBuffer>) => Promise<void>, allocate: (words: number) => Uint16Array<ArrayBuffer>) {
  return readP3Bands(doc, frame, shared, painting, (_, rows) => allocate(frame.width * rows * 4), undefined, write);
}

async function readP3Bands(doc: PaintDocument, frame: Rect, shared: CanvasRenderer | undefined, painting: (() => boolean) | undefined,
  bandPixels: (row: number, rows: number) => Uint16Array<ArrayBuffer>, mask?: Mask,
  write?: (data: Uint16Array<ArrayBuffer>) => Promise<void>) {
  if (doc.workingSpace !== P3_16) throw new Error('此工程不是 Display P3 16 位。');
  const { x, y, width, height } = frame;
  const renderer = shared ?? new CanvasRenderer(makeCanvas(1, 1));
  const chunk = Math.min(painting || write ? 512 : 1024, renderer.maxTextureSize);
  const queue = exportWorkQueue(painting);
  try {
    for (let row = 0; row < height; row += chunk) {
      const rows = Math.min(chunk, height - row);
      const result = bandPixels(row, rows);
      for (let col = 0; col < width; col += chunk) {
        const tile = { x: x + col, y: y + row, width: Math.min(chunk, width - col), height: rows };
        if (write) await renderer.renderP3Tile(doc, tile, queue.next);
        else renderer.render(doc, tile, tile.width, tile.height);
        await renderer.readP3Into(result, width, col, 0, painting || write ? queue.next : undefined);
        if (mask) {
          const alpha = rasterMask16(mask, tile, tile.width, tile.height);
          for (let j = 0; j < tile.height; j++) {
            for (let i = 0; i < tile.width; i++) {
              const value = alpha[j * tile.width + i];
              if (value === U16_MAX) continue;
              const from = (j * width + col + i) * 4;
              for (let ch = 0; ch < 4; ch++) result[from + ch] = Math.round(result[from + ch] * value / U16_MAX);
            }
          }
        }
        if (!painting && !write && (col + chunk < width || row + chunk < height)) {
          await queue.next();
        }
      }
      if (write) await write(result);
    }
  } finally {
    queue.close();
    if (!shared) renderer.dispose();
  }
}

export async function exportThumbnail(doc: PaintDocument, renderer: CanvasRenderer) {
  const { canvas } = renderSample(renderer, doc, doc.frame, 256);
  try { return await encodeCanvas(canvas); }
  finally { canvas.width = 1; }
}

function renderFile(doc: PaintDocument, frame: Rect, type: 'image/png' | 'image/jpeg', mask: Mask | null) {
  return renderOutput(doc, frame, mask, undefined, type === 'image/jpeg', output => encodeCanvas(output, type, 0.92));
}

async function renderOutput<T>(doc: PaintDocument, frame: Rect, mask: Mask | null, shared: CanvasRenderer | undefined,
  whiteBackground: boolean, read: (output: HTMLCanvasElement) => T | Promise<T>) {
  const { x, y, width, height } = frame;
  const output = makeCanvas(width, height);
  const ctx = context2D(output);
  const renderer = shared ?? new CanvasRenderer(makeCanvas(1, 1));
  const maskedTile = mask ? makeCanvas(1, 1) : null;
  const chunk = Math.min(2048, renderer.maxTextureSize);
  try {
    if (whiteBackground) {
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
    return await read(output);
  } finally {
    if (!shared) renderer.dispose();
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

function codexCrop(renderer: CanvasRenderer, doc: PaintDocument, selection: Mask) {
  const detail = renderSample(renderer, doc, selection, 1000, '#eeeeef').canvas;
  if (selection.edits) {
    const selected = rasterMask(selection, selection, detail.width, detail.height, 0);
    const ctx = context2D(detail);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(selected, 0, 0);
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = '#dedfe2';
    ctx.fillRect(0, 0, detail.width, detail.height);
  }
  return detail;
}

export async function captureCodexRegion(doc: PaintDocument, selection: Mask | null) {
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    const image = selection ? codexCrop(renderer, doc, selection) : renderSample(renderer, doc, doc.frame, 960, '#eeeeef').canvas;
    try { return await encodeCanvas(image); }
    finally { image.width = 1; }
  } finally {
    renderer.dispose();
  }
}

export async function captureCanvas(doc: PaintDocument, selection: Mask | null) {
  const renderer = new CanvasRenderer(makeCanvas(1, 1));
  try {
    const overview = renderSample(renderer, doc, doc.frame, 960, '#eeeeef').canvas;
    const detail = selection ? codexCrop(renderer, doc, selection) : null;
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
