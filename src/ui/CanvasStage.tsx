import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { BrushMaskCache, BrushStroke, type Brush } from '../editor/brush';
import { type ColorProof } from '../editor/color';
import { placeRasterLayer, setLayerFill, type Guide, type Layer, type PaintDocument, type RasterLayer, type TextLayer } from '../editor/document';
import { fillCoordinateLimits, type LayerFill } from '../editor/fill';
import { clamp, corners, hasWarp, intersection, outline, pixelRect, placementPlane, placementQuad, planeMapping, rectInUnits, toLocal, toWorld,
  type Placement, type Point, type Quad, type Rect } from '../editor/geometry';
import { type LiquifyBrush, type LiquifySession } from '../editor/liquify';
import { layoutBounds, layoutSelection, snapLayout, translateLayer, translateLayers, type LayoutItem } from '../editor/layer-layout';
import { dragLayerTransform, drawLayerPreview, meshGuides, pinLayer, previewMatrix, removeLayerPin, transformHandlePoint,
  type TransformHandle, type TransformMode } from '../editor/layer-transform';
import { clipMask, combineMask, MAX_MASK_POINTS, type Mask, type MaskMode } from '../editor/mask';
import { flatMesh, meshGrid } from '../editor/mesh';
import { shapeContours, type PathMode, type SavedPath, type ShapeMode } from '../editor/path';
import { maxPuppetPins } from '../editor/puppet';
import { context2D, type CanvasTile } from '../editor/raster';
import { CanvasRenderer } from '../editor/renderer';
import { type RetouchMode } from '../editor/retouch';
import { moveSelection, resizeSelection, transformSelection, type SelectionTransform } from '../editor/selection-transform';
import { type EditorStore } from '../editor/store';
import { P3_16, type RGB16 } from '../editor/wide-color';
import { PathOverlay } from './PathOverlay';
import { buildSelectionOutline, paintRectSelection, paintSelectionOutline } from './selection-outline';
import { hasBrushSize, isImageSelectionTool, isRetouch, textInput, type Tool } from './tools';

interface PlacementPreview {
  change: (placement: Placement) => void;
  finish: (cancel: boolean) => void;
}

interface LiquifyPreview { session: LiquifySession; brush: LiquifyBrush; compare: boolean; onStroke: () => void }

type TransformDrag = { kind: 'transform'; pointer: number; layer: RasterLayer; start: Point; handle: TransformHandle;
  mode: TransformMode; preview: Placement; placementPreview?: PlacementPreview };
interface TransformSample { layer: RasterLayer; generation: number; region?: Rect; tile?: CanvasTile; space?: PaintDocument['workingSpace'] }
interface MeshPreview { renderer: CanvasRenderer; source?: CanvasTile }
type Pan = { kind: 'pan'; pointer: number; start: Point; pan: Point };
type SelectionDrag = { kind: 'selection-transform'; pointer: number; start: Point; mask: Mask; corner?: number; preview: SelectionTransform };
type MoveDrag = { kind: 'move'; pointer: number; start: Point; layer: RasterLayer | TextLayer; placementPreview?: PlacementPreview;
  area: Rect | null; preview?: ReturnType<typeof snapLayout> };
type LayoutDrag = { kind: 'layout'; pointer: number; start: Point; items: LayoutItem[]; area: Rect; layers: Layer[]; preview?: ReturnType<typeof snapLayout> };
type GuideDrag = { kind: 'guide'; pointer: number; guide: Guide; start: number; position: number };
type FillHandle = 'start' | 'end';
type FillDrag = { kind: 'fill'; pointer: number; layer: RasterLayer; initial: LayerFill; anchor: Point; handle?: FillHandle };
type ShapeDrag = { kind: 'shape'; pointer: number; mode: ShapeMode; start: Point };
type Gesture =
  | { kind: 'brush'; pointer: number; stroke: BrushStroke }
  | { kind: 'liquify'; pointer: number; session: LiquifySession }
  | MoveDrag | LayoutDrag | GuideDrag
  | TransformDrag | FillDrag | ShapeDrag
  | SelectionDrag
  | Pan
  | { kind: 'rect'; pointer: number; start: Point; mode: MaskMode }
  | { kind: 'path'; pointer: number; points: Point[]; tool: 'lasso' | 'mask' | 'repair'; mode: MaskMode }
  | { kind: 'retouch'; pointer: number; points: Point[]; tool: RetouchMode; donor: Point };

const cornerNames = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const transformSides = ['top', 'right', 'bottom', 'left'] as const;
const cameraIdleMs = 100;

function matchesTransformSample(sample: TransformSample | undefined, layer: RasterLayer, doc: PaintDocument): sample is TransformSample {
  return Boolean(sample && sample.layer.surface === layer.surface && sample.generation === layer.surface.generation
    && sample.layer.mask === layer.mask && sample.layer.clipped === layer.clipped && sample.layer.opacity === layer.opacity
    && (sample.layer.placement === layer.placement || !layer.clipped?.some(clip => clip.mask)) && sample.space === doc.workingSpace);
}

interface Camera { scale: number | null; pan: Point }
const fitCamera: Camera = { scale: null, pan: { x: 0, y: 0 } };
const identitySelection = { x: 0, y: 0, scale: 1 };

function selectionDrag(active: SelectionDrag, frame: Rect, point: Point) {
  const delta = { x: point.x - active.start.x, y: point.y - active.start.y };
  return active.corner === undefined ? moveSelection(active.mask, frame, delta) : resizeSelection(active.mask, frame, active.corner, delta);
}

function fillPoint(layer: RasterLayer, world: Point): Point {
  const { surface, placement } = layer;
  const point = toLocal(world, placement, surface);
  return { x: point.x / surface.width, y: point.y / surface.height };
}

function limitFillPoint(point: Point): Point {
  return { x: clamp(point.x, ...fillCoordinateLimits), y: clamp(point.y, ...fillCoordinateLimits) };
}

function shapeArea(start: Point, end: Point, frame: Rect, constrain: boolean) {
  if (constrain) {
    const dx = end.x - start.x, dy = end.y - start.y, size = Math.min(Math.abs(dx), Math.abs(dy));
    end = { x: start.x + Math.sign(dx) * size, y: start.y + Math.sign(dy) * size };
  }
  return intersection(frame, pixelRect(start, end));
}

function viewport(camera: Camera, size: { width: number; height: number }, frame: Rect) {
  const scale = camera.scale ?? clamp(Math.min((size.width - 82) / frame.width, (size.height - 72) / frame.height), .015, 2);
  const view = {
    x: frame.x + frame.width / 2 - (size.width / 2 + camera.pan.x) / scale,
    y: frame.y + frame.height / 2 - (size.height / 2 + camera.pan.y) / scale,
    width: size.width / scale,
    height: size.height / scale,
  };
  return { scale, view };
}

export interface ZoomRequest { id: number; kind: 'fit' | 'actual' | 'in' | 'out' }

interface Props {
  doc: PaintDocument;
  revision: number;
  proof?: ColorProof;
  activeLayer: string | null;
  selected: RasterLayer | TextLayer | undefined;
  transformMode: TransformMode;
  placementPreview?: PlacementPreview;
  liquify?: LiquifyPreview | null;
  editor: EditorStore;
  tool: Tool;
  paths?: {
    mode: PathMode;
    active?: SavedPath;
    protection?: SavedPath;
    addShape: (mode: ShapeMode, rect: Rect) => void;
    edit: (path: SavedPath, label: string) => void;
  };
  brush: Brush;
  selection: Mask | null;
  setSelection: (selection: Mask | null, label?: string) => void;
  transformingSelection: boolean;
  guides: readonly Guide[];
  snapGuides: boolean;
  onMoveGuide: (id: string, position: number) => void;
  selectionMode: MaskMode;
  hideSelection: boolean;
  fillSelection: boolean;
  donor: Point | null;
  setDonor: (point: Point) => void;
  onRetouch: (tool: RetouchMode, points: readonly Point[], donor: Point) => void;
  onSubject: (point: Point) => void;
  onImageSelection: (tool: 'wand' | 'range', point: Point, mode: MaskMode) => void;
  onText: (point: Point) => void;
  onZoom: (percent: number) => void;
  zoomRequest: ZoomRequest;
  busy: boolean;
  onGesture: (active: boolean) => void;
  onColor: (color: string, p3Color?: RGB16) => void;
  onMessage: (message: string) => void;
  onDrop: (file: File) => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
}

export function CanvasStage({ doc, revision, proof, activeLayer, selected, transformMode, placementPreview, liquify, editor, tool, paths, brush, selection, setSelection, onZoom, zoomRequest,
  selectionMode, transformingSelection, guides, snapGuides, onMoveGuide, hideSelection, fillSelection, donor, setDonor,
  onRetouch, onSubject, onImageSelection, onText, busy, onGesture, onColor, onMessage, onDrop, onContextMenu }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const cursor = useRef<HTMLDivElement>(null);
  const selectionBox = useRef<HTMLDivElement>(null);
  const transformFrame = useRef<HTMLDivElement>(null);
  const transformSample = useRef<HTMLCanvasElement>(null);
  const meshSample = useRef<HTMLCanvasElement>(null);
  const meshPreview = useRef<MeshPreview | null>(null);
  const transformSource = useRef<TransformSample>(undefined);
  const sampleFrame = useRef(0);
  const guideOverlay = useRef<HTMLDivElement>(null);
  const layoutOverlay = useRef<HTMLDivElement>(null);
  const overlayMask = useRef<{ mask: Mask; fill: boolean; key: string; outline: ReturnType<typeof buildSelectionOutline> } | null>(null);
  const selectionPhase = useRef(0);
  const overlayFrame = useRef(0);
  const renderer = useRef<CanvasRenderer | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const brushMasks = useRef<BrushMaskCache | null>(null);
  const queued = useRef(0);
  const wakeOnly = useRef(false);
  const lastRequest = useRef(-1);
  const space = useRef(false);
  const cameraRef = useRef<Camera>(fitCamera);
  const cameraMoving = useRef(false);
  const overlayNeedsExact = useRef(false);
  const cameraTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const strokePriority = useRef<Point | undefined>(undefined);
  const [grabKey, setGrabKey] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [rectPreview, setRectPreview] = useState<Rect | null>(null);
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [camera, setCamera] = useState<Camera>(fitCamera);
  const { scale, view } = viewport(camera, size, doc.frame);
  const overlayHidden = hideSelection || tool === 'crop' || tool === 'path';
  const transformLayer = !transformingSelection && tool === 'transform' && !grabKey && selected?.kind === 'raster'
    && selected.visible && !selected.locked ? selected : null;
  const fillLayer = !transformingSelection && tool === 'fill' && !grabKey && selected?.kind === 'raster' && selected.visible
    && !selected.locked && selected.surface.fill && selected.surface.fill.mode !== 'solid' ? selected : null;
  const scene = useRef({ doc, size, proof, activeLayer, onMessage, selection, overlayHidden, fillSelection, brush, liquify, transformingSelection, transformLayer, transformMode });
  scene.current = { doc, size, proof, activeLayer, onMessage, selection, overlayHidden, fillSelection, brush, liquify, transformingSelection, transformLayer, transformMode };

  const setViewportCamera = useCallback((next: Camera) => {
    cameraRef.current = next;
    setCamera(next);
  }, []);

  const render = useCallback((showProof = true, mode: 'exact' | 'preview' | 'progressive' = 'exact') => {
    const engine = renderer.current;
    if (!engine) return false;
    const sceneState = scene.current;
    const { width, height } = sceneState.size;
    const ratio = Math.min(window.devicePixelRatio || 1, engine.maxTextureSize / Math.max(width, height));
    const { view } = viewport(cameraRef.current, sceneState.size, sceneState.doc.frame);
    const pixelsWide = Math.max(1, Math.round(width * ratio));
    const pixelsHigh = Math.max(1, Math.round(height * ratio));
    const proof = showProof ? sceneState.proof : undefined;
    try {
      if (mode === 'preview' && engine.previewCamera(sceneState.doc, view, pixelsWide, pixelsHigh, proof)) return false;
      if (mode === 'progressive') {
        const more = engine.renderProgressive(sceneState.doc, view, pixelsWide, pixelsHigh, proof, strokePriority.current);
        if (more !== null) return more;
      }
      engine.render(sceneState.doc, view, pixelsWide, pixelsHigh, proof, true, sceneState.activeLayer);
    } catch (error) {
      sceneState.onMessage(String(error instanceof Error ? error.message : error));
    }
    return false;
  }, []);

  const drawOverlay = useCallback(() => {
    const surface = overlay.current;
    const { doc, size, selection, overlayHidden, fillSelection, brush, transformingSelection, transformLayer, transformMode, onMessage } = scene.current;
    const { view, scale } = viewport(cameraRef.current, size, doc.frame);
    if (!surface) return;
    const width = Math.max(1, Math.ceil(size.width));
    const height = Math.max(1, Math.ceil(size.height));
    if (surface.width !== width) surface.width = width;
    if (surface.height !== height) surface.height = height;
    const ctx = context2D(surface);
    ctx.clearRect(0, 0, width, height);
    const active = gesture.current;
    const liveTransform = active?.kind === 'transform' ? active : undefined;
    const plane = transformFrame.current;
    const layer = liveTransform?.layer ?? transformLayer;
    const photo = transformSample.current;
    const meshCanvas = meshSample.current;
    const texture = transformSource.current;
    if (photo) photo.hidden = true;
    if (meshCanvas) meshCanvas.hidden = true;
    if (plane && layer) {
      const placement = liveTransform?.preview ?? layer.placement;
      const screen = (point: Point) => ({ x: (point.x - view.x) * scale, y: (point.y - view.y) * scale });
      const quad = placementQuad(placement, layer.surface).map(screen) as Quad;
      const grid = transformMode === 'mesh' ? meshGuides(placement, layer.surface, screen) : undefined;
      const puppet = transformMode === 'puppet' ? placement.puppet : undefined;
      const pins = puppet?.anchors.map(point => screen(planeMapping(placementPlane(placement, layer.surface)).forward(point)));
      plane.querySelector('polygon')?.setAttribute('points', outline(quad).map(point => `${point.x},${point.y}`).join(' '));
      if (grid) plane.querySelector('path')?.setAttribute('d', grid.path);
      for (const node of plane.querySelectorAll<HTMLElement>('[data-transform-handle]')) {
        const name = node.dataset.transformHandle!;
        let position: Point;
        if (pins) {
          position = pins[Number(name)];
          const offset = puppet!.offsets[Number(name)];
          node.classList.toggle('moved', Boolean(offset.x || offset.y));
        } else if (grid) position = grid.pins[Number(name)];
        else if (name === 'rotate') {
          const top = transformHandlePoint(quad, 'top'), bottom = transformHandlePoint(quad, 'bottom');
          const norm = Math.max(1, Math.hypot(top.x - bottom.x, top.y - bottom.y));
          position = { x: top.x + 24 * (top.x - bottom.x) / norm, y: top.y + 24 * (top.y - bottom.y) / norm };
        } else position = transformHandlePoint(quad, (Number.isNaN(Number(name)) ? name : Number(name)) as Exclude<TransformHandle, 'rotate'>);
        node.style.left = position.x + 'px';
        node.style.top = position.y + 'px';
      }
      if (photo && liveTransform && !liveTransform.placementPreview && matchesTransformSample(texture, layer, doc) && texture.region) {
        if (hasWarp(placement) && meshCanvas && texture.tile) {
          try {
            const preview = meshPreview.current ??= { renderer: new CanvasRenderer(meshCanvas) };
            const ratio = Math.min(1, 1280 / Math.max(width, height));
            preview.renderer.renderMeshPreview(texture.tile, placementPlane(placement, layer.surface), rectInUnits(texture.region, layer.surface),
              view, Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio)));
            preview.source = texture.tile;
            meshCanvas.hidden = false;
          } catch (error) { onMessage(error instanceof Error ? error.message : String(error)); }
        } else {
          const footprint = corners(texture.region).map(point => screen(toWorld(point, placement, layer.surface))) as Quad;
          photo.style.transform = previewMatrix(photo.width, photo.height, footprint);
          photo.hidden = !photo.style.transform;
        }
      }
    }
    const movement = active?.kind === 'move' || active?.kind === 'layout' ? active.preview : undefined;
    for (const node of guideOverlay.current?.querySelectorAll<HTMLElement>('[data-canvas-guide]') ?? []) {
      const id = node.dataset.canvasGuide;
      node.classList.toggle('snapped', Boolean(id && (id === movement?.guideX || id === movement?.guideY)));
      if (active?.kind === 'guide' && active.guide.id === id) {
        const shift = (active.position - active.guide.position) * scale;
        node.style.transform = active.guide.axis === 'x' ? `translateX(${shift}px)` : `translateY(${shift}px)`;
      } else if (node.style.transform) node.style.transform = '';
    }
    if (layoutOverlay.current && active?.kind === 'layout') {
      const delta = movement?.delta;
      layoutOverlay.current.style.transform = delta ? `translate3d(${delta.x * scale}px, ${delta.y * scale}px, 0)` : '';
    }
    const transform = active?.kind === 'selection-transform' ? active.preview : identitySelection;
    const shown = transform === identitySelection ? view : { x: (view.x - transform.x) / transform.scale,
      y: (view.y - transform.y) / transform.scale, width: view.width / transform.scale, height: view.height / transform.scale };
    if (selectionBox.current && selection) {
      const box = selectionBox.current.style;
      box.transform = `translate(${(selection.x * (transform.scale - 1) + transform.x) * scale}px, ${
        (selection.y * (transform.scale - 1) + transform.y) * scale}px) scale(${transform.scale})`;
    }
    if (overlayHidden || !selection) {
      overlayMask.current = null;
    } else if (!intersection(selection, shown)) {
      if (active?.kind !== 'selection-transform') overlayMask.current = null;
    } else if (!selection.edits && !selection.boundary && !fillSelection) {
      overlayMask.current = null;
      paintRectSelection(ctx, selection, shown, width, height, selectionPhase.current);
    } else {
      let cached = overlayMask.current;
      const whole = transformingSelection && (selection.x < view.x || selection.y < view.y
        || selection.x + selection.width > view.x + view.width || selection.y + selection.height > view.y + view.height);
      const sample = whole ? selection : view;
      const columns = whole ? Math.max(1, Math.min(width, Math.ceil(selection.width * scale))) : width;
      const rows = whole ? Math.max(1, Math.min(height, Math.ceil(selection.height * scale))) : height;
      const key = [sample.x, sample.y, sample.width, sample.height, columns, rows].join('/');
      if (cached?.mask !== selection || cached.fill !== fillSelection || (!overlayNeedsExact.current && cached.key !== key)) {
        cached = overlayMask.current = { mask: selection, key, fill: fillSelection,
          outline: buildSelectionOutline(selection, sample, columns, rows, fillSelection) };
      }
      paintSelectionOutline(ctx, cached.outline, shown, width, height, selectionPhase.current);
    }
    if (active?.kind !== 'path' && active?.kind !== 'retouch') return;
    const sx = width / view.width;
    const sy = height / view.height;
    const [first, ...rest] = active.points;
    const x = (first.x - view.x) * sx;
    const y = (first.y - view.y) * sy;
    const lasso = active.tool === 'lasso';
    ctx.strokeStyle = active.kind === 'path' && active.mode === 'subtract' ? '#d66b6d99' : '#448ce9b3';
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = lasso ? 1.5 : Math.max(2, brush.size * sx);
    ctx.setLineDash(lasso ? [4, 3] : []);
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (const point of rest) ctx.lineTo((point.x - view.x) * sx, (point.y - view.y) * sy);
    if (rest.length) ctx.stroke();
    else if (!lasso) { ctx.arc(x, y, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill(); }
  }, []);

  const scheduleOverlay = useCallback(() => {
    if (!overlayFrame.current) overlayFrame.current = requestAnimationFrame(() => {
      overlayFrame.current = 0;
      drawOverlay();
    });
  }, [drawOverlay]);

  const queueTransformSample = useCallback((layer: RasterLayer) => {
    const cached = transformSource.current;
    const wantsMesh = scene.current.transformMode === 'mesh' || scene.current.transformMode === 'puppet' || hasWarp(layer.placement);
    if (matchesTransformSample(cached, layer, scene.current.doc) && (!wantsMesh || !cached.tile || meshPreview.current?.source === cached.tile)) return;
    cancelAnimationFrame(sampleFrame.current);
    sampleFrame.current = requestAnimationFrame(() => {
      sampleFrame.current = 0;
      const { doc, transformLayer, transformMode, onMessage } = scene.current;
      const active = gesture.current;
      const photo = transformSample.current;
      if (!photo || (active ? active.kind !== 'transform' || active.layer !== layer : transformLayer !== layer)) return;
      try {
        if (!matchesTransformSample(transformSource.current, layer, doc)) {
          const region = drawLayerPreview(layer, doc, photo);
          const tile: CanvasTile | undefined = region ? { kind: 'srgb', canvas: photo, ctx: context2D(photo), revision: 0,
            rect: { x: 0, y: 0, width: photo.width, height: photo.height } } : undefined;
          transformSource.current = { layer, generation: layer.surface.generation, region, tile, space: doc.workingSpace };
        }
        const tile = transformSource.current?.tile;
        if (tile && meshSample.current && (transformMode === 'mesh' || transformMode === 'puppet' || hasWarp(layer.placement))) {
          const preview = meshPreview.current ??= { renderer: new CanvasRenderer(meshSample.current) };
          if (preview.source !== tile) {
            preview.renderer.prepareMeshPreview(tile);
            preview.source = tile;
          }
        }
        if (active) scheduleOverlay();
      } catch (error) {
        onMessage(error instanceof Error ? error.message : String(error));
      }
    });
  }, [scheduleOverlay]);

  const schedule = useCallback((forWake = false) => {
    // An edit or a viewport change always takes precedence over a focus notification.
    if (!forWake || !queued.current) wakeOnly.current = forWake;
    function frame(time: number) {
      queued.current = 0;
      const restoring = wakeOnly.current;
      wakeOnly.current = false;
      const active = gesture.current;
      if (restoring && active?.kind === 'transform' && !active.placementPreview && !cameraMoving.current
        && renderer.current?.hasRetainedViewport) return;
      const spraying = active?.kind === 'brush' && active.stroke.spraysWhileHeld;
      if (spraying) active.stroke.advanceSpray(time);
      let warping = false;
      try { warping = scene.current.liquify?.session.flush(7) ?? false; }
      catch (error) { scene.current.onMessage(error instanceof Error ? error.message : String(error)); }
      const more = render(true, cameraMoving.current ? 'preview' : 'progressive');
      if ((more || spraying || warping) && !queued.current) queued.current = requestAnimationFrame(frame);
      if (!more && !cameraMoving.current && overlayNeedsExact.current) {
        overlayNeedsExact.current = false;
        scheduleOverlay();
      }
    }
    if (!queued.current) queued.current = requestAnimationFrame(frame);
  }, [render, scheduleOverlay]);

  const clearCameraTimer = useCallback(() => {
    clearTimeout(cameraTimer.current);
    cameraTimer.current = undefined;
  }, []);

  const finishNavigation = useCallback(() => {
    clearCameraTimer();
    if (!cameraMoving.current) return;
    cameraMoving.current = false;
    schedule();
    scheduleOverlay();
  }, [clearCameraTimer, schedule, scheduleOverlay]);

  const moveCamera = useCallback((next: Camera, until: 'idle' | 'release') => {
    clearCameraTimer();
    cameraMoving.current = true;
    overlayNeedsExact.current = true;
    strokePriority.current = undefined;
    setViewportCamera(next);
    if (until === 'idle') cameraTimer.current = setTimeout(finishNavigation, cameraIdleMs);
    schedule();
    scheduleOverlay();
  }, [clearCameraTimer, finishNavigation, schedule, scheduleOverlay, setViewportCamera]);

  useLayoutEffect(() => {
    const element = canvas.current!;
    function ready() {
      renderer.current?.dispose();
      renderer.current = null;
      meshPreview.current?.renderer.dispose();
      meshPreview.current = null;
      try {
        renderer.current = new CanvasRenderer(element, 48 * 1024 * 1024);
        schedule();
      } catch (error) {
        scene.current.onMessage(error instanceof Error ? error.message : String(error));
      }
    }
    function lost(event: Event) {
      event.preventDefault();
      renderer.current = null;
      scene.current.onMessage('画布图形上下文暂时中断。');
    }
    function wake() {
      if (document.hidden) return;
      scheduleOverlay();
      schedule(true);
    }
    ready();
    element.addEventListener('webglcontextlost', lost);
    element.addEventListener('webglcontextrestored', ready);
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    const observer = new ResizeObserver(entries => {
      const rect = entries[0].contentRect;
      setSize({ width: Math.max(1, rect.width), height: Math.max(1, rect.height) });
    });
    observer.observe(stage.current!);
    return () => {
      observer.disconnect();
      clearCameraTimer();
      cameraMoving.current = false;
      overlayNeedsExact.current = false;
      cancelAnimationFrame(queued.current);
      cancelAnimationFrame(overlayFrame.current);
      cancelAnimationFrame(sampleFrame.current);
      queued.current = 0;
      wakeOnly.current = false;
      overlayFrame.current = 0;
      sampleFrame.current = 0;
      element.removeEventListener('webglcontextlost', lost);
      element.removeEventListener('webglcontextrestored', ready);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
      renderer.current?.dispose();
      renderer.current = null;
      meshPreview.current?.renderer.dispose();
      meshPreview.current = null;
    };
  }, [clearCameraTimer, schedule, scheduleOverlay]);

  useLayoutEffect(schedule, [schedule, doc.id, doc.layers, doc.frame, doc.artworkRevision, doc.workingSpace, revision, proof, view.x, view.y, view.width, view.height]);
  useLayoutEffect(scheduleOverlay, [scheduleOverlay, selection, transformingSelection, transformLayer, transformMode, guides,
    overlayHidden, fillSelection, view.x, view.y, view.width, view.height, size]);
  useEffect(() => {
    if (!transformLayer || placementPreview) {
      cancelAnimationFrame(sampleFrame.current);
      sampleFrame.current = 0;
      if (transformSource.current) {
        transformSource.current = undefined;
        const photo = transformSample.current;
        if (photo) { photo.hidden = true; photo.width = 1; photo.height = 1; }
      }
      meshPreview.current?.renderer.dispose();
      meshPreview.current = null;
      const meshCanvas = meshSample.current;
      if (meshCanvas) { meshCanvas.hidden = true; meshCanvas.width = 1; meshCanvas.height = 1; }
      return;
    }
    // Let the handles appear first. Cache the layer preview while the pointer approaches them.
    let timer: number;
    const warm = () => {
      if (gesture.current) return;
      if (queued.current || cameraMoving.current) timer = window.setTimeout(warm, 50);
      else queueTransformSample(transformLayer);
    };
    timer = window.setTimeout(warm, 70);
    return () => window.clearTimeout(timer);
  }, [doc.workingSpace, transformLayer, transformMode, placementPreview, queueTransformSample]);
  const showSelectionOutline = Boolean(selection && !overlayHidden);
  useEffect(() => {
    if (!showSelectionOutline) return;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const timer = window.setInterval(() => {
      if (motion.matches || document.hidden || cameraMoving.current) return;
      selectionPhase.current++;
      scheduleOverlay();
    }, 110);
    return () => window.clearInterval(timer);
  }, [showSelectionOutline, scheduleOverlay]);
  useLayoutEffect(() => {
    finishNavigation();
    overlayNeedsExact.current = false;
    strokePriority.current = undefined;
    setViewportCamera(fitCamera);
  }, [doc.id, finishNavigation, setViewportCamera]);
  useEffect(() => { onZoom(Math.max(1, Math.round(scale * 100))); }, [onZoom, scale]);
  useEffect(() => { brushMasks.current?.clear(); }, [doc.id, selection]);

  const zoomAt = useCallback((change: (scale: number) => number, point: Point) => {
    const { size, doc } = scene.current;
    const old = cameraRef.current;
    const { scale } = viewport(old, size, doc.frame);
    const next = clamp(change(scale), .015, 8);
    const x = point.x - size.width / 2;
    const y = point.y - size.height / 2;
    moveCamera({
      scale: next,
      pan: {
        x: x - (x - old.pan.x) * next / scale,
        y: y - (y - old.pan.y) * next / scale,
      },
    }, 'idle');
  }, [moveCamera]);

  useEffect(() => {
    if (zoomRequest.id === lastRequest.current) return;
    lastRequest.current = zoomRequest.id;
    if (zoomRequest.kind === 'fit') {
      finishNavigation();
      setViewportCamera(fitCamera);
    } else {
      zoomAt(scale => zoomRequest.kind === 'actual' ? 1 : scale * (zoomRequest.kind === 'in' ? 1.25 : 0.8),
        { x: size.width / 2, y: size.height / 2 });
    }
  }, [finishNavigation, setViewportCamera, size, zoomAt, zoomRequest]);

  useEffect(() => {
    const element = stage.current!;
    function wheel(event: WheelEvent) {
      event.preventDefault();
      if (gesture.current) return;
      if (event.shiftKey) {
        const dx = event.deltaX || event.deltaY;
        const { scale, pan } = cameraRef.current;
        moveCamera({ scale, pan: { x: pan.x - dx, y: pan.y } }, 'idle');
        return;
      }
      const box = element.getBoundingClientRect();
      const factor = Math.exp(-clamp(event.deltaY, -140, 140) * .003);
      zoomAt(scale => scale * factor, { x: event.clientX - box.left, y: event.clientY - box.top });
    }
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [moveCamera, zoomAt]);

  useEffect(() => {
    function down(event: KeyboardEvent) {
      if (event.code !== 'Space' || textInput(event.target) || event.target instanceof HTMLButtonElement) return;
      event.preventDefault();
      space.current = true;
      setGrabKey(true);
    }
    function up(event?: KeyboardEvent) {
      if (event && event.code !== 'Space') return;
      space.current = false;
      setGrabKey(false);
    }
    const blur = () => up();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, []);

  useEffect(() => {
    function cancelTransform(event: KeyboardEvent) {
      const active = gesture.current;
      if (event.key !== 'Escape' || !active || !['transform', 'liquify', 'selection-transform', 'layout', 'guide', 'move', 'fill', 'shape'].includes(active.kind)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      gesture.current = null;
      if (active.kind === 'transform') cancelAnimationFrame(sampleFrame.current);
      const element = stage.current;
      if (element?.hasPointerCapture(active.pointer)) element.releasePointerCapture(active.pointer);
      if (active.kind === 'liquify') {
        active.session.end(true);
        scene.current.liquify?.onStroke();
        schedule();
      } else if (active.kind === 'move' || active.kind === 'transform') {
        if (active.placementPreview) active.placementPreview.finish(true);
        else editor.cancelPreview();
      } else if (active.kind === 'fill') editor.cancelPreview();
      else if (active.kind === 'shape') setRectPreview(null);
      scheduleOverlay();
      setDragging(false);
      onGesture(false);
    }
    window.addEventListener('keydown', cancelTransform, true);
    return () => window.removeEventListener('keydown', cancelTransform, true);
  }, [editor, onGesture, schedule, scheduleOverlay]);

  function screenPoint(event: { clientX: number; clientY: number }) {
    const rect = stage.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function worldPoint(event: { clientX: number; clientY: number }) {
    const point = screenPoint(event);
    const { view, scale } = viewport(cameraRef.current, size, doc.frame);
    return { x: view.x + point.x / scale, y: view.y + point.y / scale };
  }

  function previewFill(active: FillDrag, world: Point) {
    const point = fillPoint(active.layer, world);
    const { initial, handle, anchor } = active;
    const from = handle && initial[handle];
    const stop = limitFillPoint(from ? { x: from.x + point.x - anchor.x, y: from.y + point.y - anchor.y } : point);
    const fill = handle ? { ...initial, [handle]: stop } : { ...initial, start: limitFillPoint(anchor), end: stop };
    const { surface } = active.layer;
    if (Math.hypot((fill.end.x - fill.start.x) * surface.width, (fill.end.y - fill.start.y) * surface.height) < .5
      || (fill.start.x === initial.start.x && fill.start.y === initial.start.y && fill.end.x === initial.end.x && fill.end.y === initial.end.y)) {
      editor.cancelPreview();
      return;
    }
    editor.previewLayer(active.layer.id, '调整渐变方向', layer => layer.kind === 'raster' && layer.placement === active.layer.placement
      ? setLayerFill(layer, fill) : layer);
  }

  function nudgeFill(layer: RasterLayer, fill: LayerFill, handle: FillHandle, event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (busy || gesture.current || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const distance = event.shiftKey ? 10 : 1;
    const { width, height } = layer.surface;
    const deltaX = event.key === 'ArrowLeft' ? -distance : event.key === 'ArrowRight' ? distance : 0;
    const deltaY = event.key === 'ArrowUp' ? -distance : event.key === 'ArrowDown' ? distance : 0;
    const current = fill[handle];
    const stop = limitFillPoint({ x: current.x + deltaX / width, y: current.y + deltaY / height });
    if (stop.x !== current.x || stop.y !== current.y) {
      editor.editLayer(layer.id, '调整渐变方向', item => setLayerFill(item, { ...fill, [handle]: stop }));
    }
  }

  function movePreview(active: MoveDrag | LayoutDrag, point: Point, bypass: boolean): ReturnType<typeof snapLayout> {
    const delta = { x: Math.round(point.x - active.start.x), y: Math.round(point.y - active.start.y) };
    if (active.area && snapGuides && !bypass) return snapLayout(active.area, delta, guides, 6 / scale);
    return { delta, guideX: undefined, guideY: undefined };
  }

  function previewLayerMove(active: MoveDrag, point: Point, bypass: boolean) {
    const previous = active.preview?.delta;
    active.preview = movePreview(active, point, bypass);
    const delta = active.preview.delta;
    if (guides.length) scheduleOverlay();
    if (previous?.x === delta.x && previous?.y === delta.y) return;
    if (active.placementPreview && active.layer.kind === 'raster') {
      const place = active.layer.placement;
      active.placementPreview.change({ ...place, x: place.x + delta.x, y: place.y + delta.y });
    } else if (delta.x || delta.y) editor.previewLayer(active.layer.id, '移动图层', () => translateLayer(active.layer, delta));
    else editor.cancelPreview();
  }

  function guidePosition(active: GuideDrag, point: Point) {
    const { guide, start } = active;
    return clamp(guide.position + Math.round(point[guide.axis] - start), doc.frame[guide.axis],
      doc.frame[guide.axis] + (guide.axis === 'x' ? doc.frame.width : doc.frame.height));
  }

  function panTo(active: Pan, point: Point) {
    const camera = cameraRef.current;
    const x = active.pan.x + point.x - active.start.x;
    const y = active.pan.y + point.y - active.start.y;
    if (x !== camera.pan.x || y !== camera.pan.y) moveCamera({ ...camera, pan: { x, y } }, 'release');
  }

  function setCursor(event: PointerEvent<HTMLDivElement>, point: Point) {
    const element = cursor.current!;
    const enabled = !grabKey && !transformingSelection && (liquify ? !liquify.compare : hasBrushSize(tool)) && event.pointerType !== 'touch';
    element.hidden = !enabled;
    if (!enabled) return;
    const diameter = Math.max(3, (liquify?.brush.diameter ?? brush.size) * scale);
    element.style.width = diameter + 'px';
    element.style.height = diameter + 'px';
    element.style.transform = 'translate(' + (point.x - diameter / 2) + 'px,' + (point.y - diameter / 2) + 'px)';
  }

  function deletePin(layer: RasterLayer, index: number) {
    const placement = removeLayerPin(layer, index);
    if (!placement) { onMessage('此钉点正约束折叠区域，请先移回相邻钉点。'); return; }
    editor.editLayer(layer.id, '删除钉点', current => current.kind === 'raster' && current.placement === layer.placement
      ? placeRasterLayer(current, placement) : current);
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (busy || gesture.current || (event.button !== 0 && event.button !== 1)) return;
    if (event.button === 0 && event.ctrlKey && event.pointerType === 'mouse' && navigator.platform.startsWith('Mac')) return;
    const panning = (!transformingSelection && tool === 'hand') || space.current || event.button === 1;
    if (panning) clearCameraTimer();
    else finishNavigation();
    const point = worldPoint(event);
    const pointer = event.pointerId;
    const mode = event.altKey && event.shiftKey && !fillSelection ? 'intersect'
      : event.altKey ? 'subtract' : event.shiftKey ? 'add' : selectionMode;
    const hit = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-guide-handle]')?.dataset.guideHandle : undefined;
    const guide = guides.find(item => item.id === hit);
    event.preventDefault();
    if (panning) {
      gesture.current = { kind: 'pan', pointer, start: screenPoint(event), pan: cameraRef.current.pan };
    } else if (guide && !transformingSelection && !liquify) {
      gesture.current = { kind: 'guide', pointer, guide, start: point[guide.axis], position: guide.position };
    } else if (transformingSelection && selection) {
      const target = event.target as HTMLElement;
      if (!selectionBox.current?.contains(target)) return;
      const corner = target.dataset.selectionCorner;
      gesture.current = { kind: 'selection-transform', pointer, start: point, mask: selection,
        corner: corner === undefined ? undefined : Number(corner), preview: identitySelection };
    } else if (liquify) {
      if (liquify.compare || !intersection(doc.frame, { ...point, width: 1, height: 1 })) return;
      liquify.session.begin({ ...liquify.brush, mode: event.altKey ? 'restore' : liquify.brush.mode },
        { ...point, pressure: event.pointerType === 'pen' ? event.pressure : 1 });
      gesture.current = { kind: 'liquify', pointer, session: liquify.session };
      strokePriority.current = point;
      schedule();
    } else if (tool === 'path') {
      if (!paths || paths.mode === 'nodes' || !intersection(doc.frame, { ...point, width: 1, height: 1 })) return;
      gesture.current = { kind: 'shape', pointer, mode: paths.mode, start: point };
    } else if (tool === 'fill') {
      const initial = fillLayer?.surface.fill;
      if (!fillLayer || !initial) { onMessage('请选中一个可见、未锁定的渐变填充图层。'); return; }
      const target = event.target instanceof HTMLElement ? event.target.dataset.fillHandle : undefined;
      const handle = target === 'start' || target === 'end' ? target : undefined;
      if (!handle && !intersection(doc.frame, { ...point, width: 1, height: 1 })) return;
      editor.commitPreview();
      gesture.current = { kind: 'fill', pointer, layer: fillLayer, initial, anchor: fillPoint(fillLayer, point), handle };
    } else if (tool === 'text') {
      if (intersection(doc.frame, { ...point, width: 1, height: 1 })) onText(point);
      return;
    } else if (tool === 'select' || tool === 'crop') {
      gesture.current = { kind: 'rect', pointer, start: point, mode: tool === 'crop' ? 'replace' : mode };
    } else if (tool === 'subject' || isImageSelectionTool(tool)) {
      const frame = doc.frame;
      if (point.x >= frame.x && point.y >= frame.y && point.x < frame.x + frame.width && point.y < frame.y + frame.height) {
        if (tool === 'subject') onSubject(point);
        else onImageSelection(tool, point, mode);
      }
      return;
    } else if (tool === 'lasso' || tool === 'mask' || tool === 'repair') {
      if (!intersection(doc.frame, { ...point, width: 1, height: 1 })) return;
      gesture.current = { kind: 'path', pointer, points: [point], tool, mode };
      scheduleOverlay();
    } else if (isRetouch(tool)) {
      if (!intersection(doc.frame, { ...point, width: 1, height: 1 })) return;
      if (!donor || event.altKey) {
        setDonor(point);
        onMessage('已设取样点。现在可以在目标区域绘制。');
        return;
      }
      gesture.current = { kind: 'retouch', pointer, points: [point], tool, donor };
      scheduleOverlay();
    } else if (tool === 'sample') {
      const engine = renderer.current;
      if (engine) {
        const wide = doc.workingSpace === P3_16;
        render(wide);
        const screen = screenPoint(event);
        const x = Math.floor(screen.x * engine.canvas.width / size.width);
        const y = Math.floor(screen.y * engine.canvas.height / size.height);
        const hex = (value: number) => Math.min(255, Math.round(value)).toString(16).padStart(2, '0');
        if (wide) {
          const rgb = engine.sampleP3(x, y);
          if (rgb) onColor('#' + rgb.map(channel => hex(channel / 257)).join(''), rgb);
          return;
        }
        const pixel = engine.sample(x, y);
        if (proof) schedule();
        if (pixel[3]) {
          onColor('#' + Array.from(pixel.slice(0, 3), channel => hex(channel * 255 / pixel[3])).join(''));
        }
      }
      return;
    } else if (tool === 'move' && !placementPreview && (editor.getSnapshot().selectedIds.length > 1 || !selected)) {
      editor.commitPreview();
      const current = editor.getSnapshot();
      const items = layoutSelection(current.doc.layers, current.selectedIds);
      const area = layoutBounds(items);
      if (!area) { onMessage('请选择可见、未锁定且有内容的图层。'); return; }
      gesture.current = { kind: 'layout', pointer, items, area, start: point, layers: current.doc.layers };
    } else {
      if (!selected || selected.locked || !selected.visible) {
        onMessage('请选择一个可见、未锁定的像素图层。');
        return;
      }
      if (selected.kind === 'text' && tool !== 'move') {
        onMessage('使用移动工具定位文字，或选择像素图层后绘制。');
        return;
      }
      const target = event.target instanceof HTMLElement ? event.target : null;
      const transform = tool === 'transform' ? target?.dataset.transformHandle : undefined;
      if (tool === 'transform' && transformMode === 'puppet' && selected.kind === 'raster' && !placementPreview) {
        if (transform !== undefined && event.altKey) { deletePin(selected, Number(transform)); return; }
        if (transform === undefined) {
          if (event.altKey) return;
          const placement = pinLayer(selected, point);
          if (!placement) {
            onMessage((selected.placement.puppet?.anchors.length ?? 0) >= maxPuppetPins
              ? '钉点已达到上限。' : '请在图层内点击，并与已有钉点留出距离。');
            return;
          }
          editor.editLayer(selected.id, '添加钉点', current => current.kind === 'raster' && current.placement === selected.placement
            ? placeRasterLayer(current, placement) : current);
          onMessage('');
          return;
        }
      }
      if (transform !== undefined && selected.kind === 'raster') {
        if (!placementPreview) editor.commitPreview();
        const handle = (Number.isNaN(Number(transform)) ? transform : Number(transform)) as TransformHandle;
        const drag: TransformDrag = { kind: 'transform', pointer, start: point, layer: selected, handle, mode: transformMode,
          preview: selected.placement, placementPreview };
        gesture.current = drag;
        if (!placementPreview) queueTransformSample(selected);
      } else if (tool === 'move' || tool === 'transform') {
        if (tool === 'transform' && selected.kind === 'raster') {
          const local = toLocal(point, selected.placement, selected.surface);
          if (!(local.x >= 0 && local.y >= 0 && local.x <= selected.surface.width && local.y <= selected.surface.height)) return;
        }
        if (!placementPreview) editor.commitPreview();
        const area = guides.length && !placementPreview && snapGuides ? layoutBounds(layoutSelection(doc.layers, [selected.id])) : null;
        gesture.current = { kind: 'move', pointer, start: point, layer: selected, area, placementPreview };
      } else if (selected.kind === 'raster') {
        if (selected.surface.fill) {
          onMessage('要在填充上补笔，请新建像素图层。');
          return;
        }
        if (selected.smartObject) {
          onMessage('双击智能对象，进入内部图层绘制。');
          return;
        }
        const clip = selection ? clipMask(selection, doc.frame) : doc.frame;
        if (!clip) return;
        const stroke = new BrushStroke(selected, brush, clip, tool === 'erase', brushMasks.current ??= new BrushMaskCache());
        gesture.current = { kind: 'brush', pointer, stroke };
        const dab = { ...point, pressure: event.pointerType === 'pen' ? event.pressure : 1 };
        stroke.add(dab, event.timeStamp);
        if (stroke.spraysWhileHeld) stroke.advanceSpray(performance.now());
        strokePriority.current = dab;
        schedule();
      } else return;
    }
    setDragging(true);
    onGesture(true);
    event.currentTarget.setPointerCapture(pointer);
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const cursorPoint = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    setCursor(event, cursorPoint);
    const active = gesture.current;
    if (!active || active.pointer !== event.pointerId) return;
    if (active.kind === 'brush' || active.kind === 'liquify') {
      // Project the whole packet with one layout read, before writing cursor styles again.
      const { view, scale } = viewport(cameraRef.current, size, doc.frame);
      const coalesced = event.nativeEvent.getCoalescedEvents?.() ?? [];
      for (const sample of coalesced.length ? coalesced : [event.nativeEvent]) {
        const dab = { x: view.x + (sample.clientX - bounds.left) / scale, y: view.y + (sample.clientY - bounds.top) / scale,
          pressure: sample.pointerType === 'pen' ? sample.pressure : 1 };
        if (active.kind === 'liquify') active.session.move(dab);
        else active.stroke.add(dab, sample.timeStamp);
        strokePriority.current = dab;
      }
      schedule();
    } else if (active.kind === 'rect') {
      setRectPreview(intersection(doc.frame, pixelRect(active.start, worldPoint(event))));
    } else if (active.kind === 'shape') {
      setRectPreview(shapeArea(active.start, worldPoint(event), doc.frame, event.shiftKey));
    } else if (active.kind === 'selection-transform') {
      const { view: area, scale } = viewport(cameraRef.current, size, doc.frame);
      active.preview = selectionDrag(active, doc.frame, { x: area.x + cursorPoint.x / scale, y: area.y + cursorPoint.y / scale });
      scheduleOverlay();
    } else if (active.kind === 'layout') {
      active.preview = movePreview(active, worldPoint(event), event.altKey);
      scheduleOverlay();
    } else if (active.kind === 'guide') {
      active.position = guidePosition(active, worldPoint(event));
      scheduleOverlay();
    } else if (active.kind === 'path' || active.kind === 'retouch') {
      appendPoint(active.points, worldPoint(event));
      scheduleOverlay();
    } else if (active.kind === 'pan') {
      panTo(active, cursorPoint);
    } else if (active.kind === 'fill') {
      previewFill(active, worldPoint(event));
    } else if (active.kind === 'transform') {
      const placement = dragLayerTransform(active.layer, active.handle, active.mode, active.start, worldPoint(event), event.shiftKey);
      if (!placement) return;
      active.preview = placement;
      active.placementPreview?.change(placement);
      scheduleOverlay();
    } else previewLayerMove(active, worldPoint(event), event.altKey);
  }

  function end(event: PointerEvent<HTMLDivElement>, cancel = false) {
    const active = gesture.current;
    if (!active || active.pointer !== event.pointerId) return;
    gesture.current = null;
    setDragging(false);
    onGesture(false);
    if (active.kind === 'brush') {
      if (cancel) {
        active.stroke.cancel();
        schedule();
      } else {
        const dab = worldPoint(event);
        active.stroke.endAt(dab, event.pointerType === 'pen' ? event.pressure : 1, event.timeStamp);
        strokePriority.current = dab;
        const change = active.stroke.finish();
        if (change) editor.commitPixels(tool === 'erase' ? '橡皮擦' : '画笔笔画', change);
        schedule();
      }
    } else if (active.kind === 'liquify') {
      if (!cancel) {
        const point = worldPoint(event);
        active.session.move({ ...point, pressure: event.pointerType === 'pen' ? event.pressure : 1 });
        strokePriority.current = point;
      }
      active.session.end(cancel);
      liquify?.onStroke();
      schedule();
    } else if (active.kind === 'fill') {
      if (cancel) editor.cancelPreview();
      else {
        previewFill(active, worldPoint(event));
        editor.commitPreview();
      }
    } else if (active.kind === 'transform') {
      cancelAnimationFrame(sampleFrame.current);
      if (!cancel) {
        const point = worldPoint(event);
        const placement = dragLayerTransform(active.layer, active.handle, active.mode, active.start, point, event.shiftKey) ?? active.preview;
        if (active.placementPreview) active.placementPreview.change(placement);
        else if (placement !== active.layer.placement) {
          strokePriority.current = point;
          const label = active.mode === 'puppet' ? '移动钉点' : active.mode === 'mesh' ? '网格变形' : active.mode === 'perspective' ? '透视图层'
            : active.mode === 'stretch' ? '非等比缩放图层' : '变换图层';
          editor.editLayer(active.layer.id, label, layer => layer.kind === 'raster' && layer.placement === active.layer.placement
            ? placeRasterLayer(layer, placement) : layer);
        }
      }
      active.placementPreview?.finish(cancel);
      scheduleOverlay();
    } else if (active.kind === 'move') {
      if (!cancel) previewLayerMove(active, worldPoint(event), event.altKey);
      if (active.placementPreview) active.placementPreview.finish(cancel);
      else if (cancel) editor.cancelPreview();
      else editor.commitPreview();
      if (guides.length) scheduleOverlay();
    } else if (active.kind === 'layout') {
      if (!cancel && editor.getSnapshot().doc.layers === active.layers) {
        const { delta } = movePreview(active, worldPoint(event), event.altKey);
        const deltas = new Map(active.items.map(item => [item.layer.id, delta]));
        const layers = translateLayers(active.layers, deltas);
        if (layers !== active.layers) editor.edit('移动所选图层', current => ({ ...current, layers }));
      }
      scheduleOverlay();
    } else if (active.kind === 'guide') {
      if (!cancel) onMoveGuide(active.guide.id, guidePosition(active, worldPoint(event)));
      scheduleOverlay();
    } else if (active.kind === 'selection-transform') {
      if (!cancel && selection === active.mask) {
        setSelection(transformSelection(active.mask, selectionDrag(active, doc.frame, worldPoint(event))),
          active.corner === undefined ? '移动选框' : '缩放选框');
      }
      scheduleOverlay();
    } else if (active.kind === 'pan') {
      if (!cancel) panTo(active, screenPoint(event));
      finishNavigation();
    } else if (active.kind === 'shape') {
      setRectPreview(null);
      if (cancel) return;
      const area = shapeArea(active.start, worldPoint(event), doc.frame, event.shiftKey);
      if (area && Math.min(area.width, area.height) * scale >= 3) paths?.addShape(active.mode, area);
    } else if (active.kind === 'rect') {
      setRectPreview(null);
      if (cancel) return;
      const point = worldPoint(event);
      if (Math.hypot(point.x - active.start.x, point.y - active.start.y) * scale < 3) {
        if (active.mode === 'replace') setSelection(null);
        return;
      }
      try { setSelection(combineMask(doc.frame, selection, { kind: 'rect', rect: pixelRect(active.start, point) }, active.mode)); }
      catch (error) { onMessage(String(error instanceof Error ? error.message : error)); }
    } else if (active.kind === 'path' || active.kind === 'retouch') {
      scheduleOverlay();
      if (cancel) return;
      appendPoint(active.points, worldPoint(event));
      if (active.kind === 'retouch') { onRetouch(active.tool, active.points, active.donor); return; }
      if (active.tool === 'lasso' && active.points.length < 3) return;
      const shape = active.tool === 'lasso' ? { kind: 'polygon' as const, points: active.points }
        : { kind: 'stroke' as const, points: active.points, diameter: brush.size };
      try { setSelection(combineMask(doc.frame, selection, shape, active.mode)); }
      catch (error) { onMessage(String(error instanceof Error ? error.message : error)); }
    }
  }

  function displayRect(rect: Rect) {
    return { left: (rect.x - view.x) * scale, top: (rect.y - view.y) * scale, width: rect.width * scale, height: rect.height * scale };
  }

  function appendPoint(points: Point[], point: Point) {
    const previous = points.at(-1)!;
    if (Math.hypot(point.x - previous.x, point.y - previous.y) * scale < .6) return;
    if (points.length === MAX_MASK_POINTS) points.splice(1, points.length - 1, ...points.slice(1).filter((_, index) => index % 2));
    points.push(point);
  }

  const layout = dragging && gesture.current?.kind === 'layout' ? gesture.current : null;
  const shape = gesture.current?.kind === 'shape' ? gesture.current : null;
  const shapeDraft = shape && rectPreview ? shapeContours(shape.mode, rectPreview) : undefined;
  const gradient = fillLayer?.surface.fill;
  const fillHandles = fillLayer && gradient && (['start', 'end'] as const).map(handle => {
    const { surface, placement } = fillLayer;
    const local = gradient[handle];
    const world = toWorld({ x: local.x * surface.width, y: local.y * surface.height }, placement, surface);
    return { handle, x: (world.x - view.x) * scale, y: (world.y - view.y) * scale };
  });

  return <div ref={stage} className={'canvas-stage tool-' + (grabKey ? 'hand' : liquify ? 'liquify' : transformingSelection ? 'selection-transform' : tool)
      + (transformLayer && transformMode === 'puppet' ? ' puppet-tool' : '') + (dragging ? ' dragging' : '')}
    onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={event => end(event)} onContextMenu={onContextMenu}
    onPointerCancel={event => end(event, true)} onLostPointerCapture={event => end(event, true)}
    onPointerLeave={() => { if (cursor.current) cursor.current.hidden = true; }}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDrop={event => {
      event.preventDefault();
      const file = event.dataTransfer.files[0];
      if (!busy && file) onDrop(file);
    }}>
    <div className="paper-backing checker" style={displayRect(doc.frame)} />
    <canvas ref={canvas} className="render-surface" aria-label="图像画布" />
    <canvas ref={overlay} className="render-surface selection-overlay" aria-hidden="true" />
    {guides.length > 0 && <div ref={guideOverlay} className="canvas-guides">
      {guides.map(guide => {
        const size = guide.axis === 'x' ? 'width' : 'height';
        const position = (guide.position - view[guide.axis]) * scale;
        if (position < 0 || position > view[size] * scale) return null;
        return <div key={guide.id} className={'canvas-guide guide-' + guide.axis} data-canvas-guide={guide.id}
          style={guide.axis === 'x' ? { left: position } : { top: position }}>
          <button tabIndex={-1} type="button" data-guide-handle={guide.id} aria-label={'拖动' + (guide.axis === 'x' ? '垂直' : '水平') + '参考线'} />
        </div>;
      })}
    </div>}
    {layout && <div className="layout-preview" ref={layoutOverlay} aria-hidden="true">
      {layout.items.map(item => <div key={item.layer.id} className="layout-preview-part" style={displayRect(item.bounds)} />)}
      <div className="layout-preview-bounds" style={displayRect(layout.area)} />
    </div>}
    {(!shape && (rectPreview || (selection && tool === 'crop' && !hideSelection && !fillSelection))) && <div className={'marquee' + (tool === 'crop' ? ' crop-area' : '')}
      style={displayRect(rectPreview ?? selection!)} />}
    <canvas ref={transformSample} className="transform-sample" aria-hidden="true" hidden />
    <canvas ref={meshSample} className="mesh-sample" aria-hidden="true" hidden />
    {tool === 'path' && paths && !grabKey && <PathOverlay key={doc.id}
      path={paths.mode === 'nodes' ? paths.active : undefined} protection={paths.protection} draft={shapeDraft}
      view={view} scale={scale} disabled={busy} edit={paths.edit} gesture={onGesture} message={onMessage} />}
    {fillLayer && gradient && fillHandles && <div className="fill-handles" role="group" aria-label="渐变方向">
      <svg aria-hidden="true">{[true, false].map(outline => <line key={String(outline)} className={outline ? 'fill-line-outline' : undefined}
        x1={fillHandles[0].x} y1={fillHandles[0].y} x2={fillHandles[1].x} y2={fillHandles[1].y} />)}</svg>
      {fillHandles.map(({ handle, x, y }) => <button key={handle} type="button" data-fill-handle={handle}
        aria-label={handle === 'start' ? '渐变起点' : '渐变终点'} style={{ left: x, top: y }}
        onKeyDown={event => nudgeFill(fillLayer, gradient, handle, event)} />)}
    </div>}
    {transformLayer && <div ref={transformFrame} className="layer-plane-frame"
      aria-label={transformMode === 'puppet' ? '操控变形钉点' : transformMode === 'mesh' ? '网格控制点' : '图层变换框'}>
      {transformMode === 'puppet' ? transformLayer.placement.puppet?.anchors.map((_, index) =>
        <button key={index} type="button" className="transform-handle puppet-pin" data-transform-handle={index} data-puppet-pin={index}
          aria-label={'钉点 ' + (index + 1)} title="拖动钉点，按住 Option 点击可删除"
          onKeyDown={event => {
            if (busy || (event.key !== 'Backspace' && event.key !== 'Delete')) return;
            event.preventDefault();
            event.stopPropagation();
            deletePin(transformLayer, index);
          }} />) : transformMode === 'mesh' ? <>
        <svg aria-hidden="true"><path /></svg>
        {flatMesh.map((_, index) => <span key={index} className="transform-handle mesh-pin" data-transform-handle={index}
          aria-label={'网格第 ' + (Math.floor(index / meshGrid) + 1) + ' 行第 ' + (index % meshGrid + 1) + ' 列'} />)}
      </> : <>
        <svg aria-hidden="true"><polygon /></svg>
        {cornerNames.map((name, index) => <span key={name} className={'transform-handle ' + name} data-transform-handle={index} />)}
        {transformMode === 'stretch' && transformSides.map(side => <span key={side} className={'transform-handle plane-side ' + side} data-transform-handle={side} />)}
        {transformMode !== 'perspective' && <span className="transform-handle rotate-handle" data-transform-handle="rotate" />}
      </>}
    </div>}
    {transformingSelection && selection && !grabKey && <div ref={selectionBox} className="selection-transform-box layer-transform-box"
      aria-label="选框变换" style={displayRect(selection)}>
      {cornerNames.map((name, index) => <span key={name} className={'transform-handle ' + name} data-selection-corner={index} />)}
    </div>}
    {donor && isRetouch(tool) && <div className="retouch-source-marker" style={{ left: (donor.x - view.x) * scale, top: (donor.y - view.y) * scale }} />}
    <div ref={cursor} className="brush-cursor" hidden />
  </div>;
}
