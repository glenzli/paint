import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { BrushMaskCache, BrushStroke, type Brush } from '../editor/brush';
import { type ColorProof } from '../editor/color';
import { type PaintDocument, type RasterLayer, type TextLayer } from '../editor/document';
import { clamp, corners, intersection, maxLayerScale, minLayerScale, pixelRect, placementAngle, placementScale, toLocal, toWorld,
  type Placement, type Point, type Rect, withLayerAngle } from '../editor/geometry';
import { clipMask, combineMask, MAX_MASK_POINTS, rasterMask, type Mask, type MaskMode } from '../editor/mask';
import { context2D } from '../editor/raster';
import { CanvasRenderer } from '../editor/renderer';
import { type RetouchMode } from '../editor/retouch';
import { type EditorStore } from '../editor/store';
import { P3_16, type RGB16 } from '../editor/wide-color';
import { hasBrushSize, isRetouch, textInput, type Tool } from './tools';

type TransformDrag = { kind: 'transform'; pointer: number; layer: RasterLayer; start: Point; handle: 'rotate' | number };
type Pan = { kind: 'pan'; pointer: number; start: Point; pan: Point };
type Gesture =
  | { kind: 'brush'; pointer: number; stroke: BrushStroke }
  | { kind: 'move'; pointer: number; start: Point; layer: RasterLayer | TextLayer }
  | TransformDrag
  | Pan
  | { kind: 'rect'; pointer: number; start: Point; mode: MaskMode }
  | { kind: 'path'; pointer: number; points: Point[]; tool: 'lasso' | 'mask' | 'repair'; mode: MaskMode }
  | { kind: 'retouch'; pointer: number; points: Point[]; tool: RetouchMode; donor: Point };

const cornerNames = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const cameraIdleMs = 100;

interface Camera { scale: number | null; pan: Point }
const fitCamera: Camera = { scale: null, pan: { x: 0, y: 0 } };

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

function dragPlacement(drag: TransformDrag, point: Point, snap: boolean): Placement {
  const { layer, handle, start } = drag;
  const base = layer.placement;
  const { width, height } = layer.surface;
  if (handle === 'rotate') {
    const center = { x: base.x + width / 2, y: base.y + height / 2 };
    const before = Math.atan2(start.y - center.y, start.x - center.x);
    const after = Math.atan2(point.y - center.y, point.x - center.x);
    const angle = placementAngle(base) + (after - before) * 180 / Math.PI;
    return withLayerAngle(base, snap ? Math.round(angle / 15) * 15 : angle);
  }
  const positions = corners(layer.surface.bounds);
  const opposite = positions[3 - handle];
  const unflipped = { ...base, flipX: false, flipY: false };
  const anchor = toWorld(opposite, unflipped, layer.surface);
  const corner = toWorld(positions[handle], unflipped, layer.surface);
  const dx = corner.x - anchor.x;
  const dy = corner.y - anchor.y;
  const delta = ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy);
  const scale = clamp(placementScale(base) * (1 + delta), minLayerScale, maxLayerScale);
  const placed = { ...base, scale };
  const newAnchor = toWorld(opposite, { ...placed, flipX: false, flipY: false }, layer.surface);
  return { ...placed, x: base.x + anchor.x - newAnchor.x, y: base.y + anchor.y - newAnchor.y };
}

export interface ZoomRequest { id: number; kind: 'fit' | 'actual' | 'in' | 'out' }

interface Props {
  doc: PaintDocument;
  revision: number;
  proof?: ColorProof;
  activeLayer: string | null;
  selected: RasterLayer | TextLayer | undefined;
  editor: EditorStore;
  tool: Tool;
  brush: Brush;
  selection: Mask | null;
  setSelection: (selection: Mask | null) => void;
  selectionMode: MaskMode;
  hideSelection: boolean;
  fillSelection: boolean;
  donor: Point | null;
  setDonor: (point: Point) => void;
  onRetouch: (tool: RetouchMode, points: readonly Point[], donor: Point) => void;
  onSubject: (point: Point) => void;
  onText: (point: Point) => void;
  onZoom: (percent: number) => void;
  zoomRequest: ZoomRequest;
  busy: boolean;
  onGesture: (active: boolean) => void;
  onColor: (color: string, p3Color?: RGB16) => void;
  onMessage: (message: string) => void;
  onDrop: (file: File) => void;
}

export function CanvasStage({ doc, revision, proof, activeLayer, selected, editor, tool, brush, selection, setSelection, onZoom, zoomRequest,
  selectionMode, hideSelection, fillSelection, donor, setDonor, onRetouch, onSubject, onText, busy, onGesture, onColor, onMessage, onDrop }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const cursor = useRef<HTMLDivElement>(null);
  const overlayMask = useRef<{ mask: Mask; key: string; image: HTMLCanvasElement; view: Rect } | null>(null);
  const overlayFrame = useRef(0);
  const renderer = useRef<CanvasRenderer | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const brushMasks = useRef<BrushMaskCache | null>(null);
  const queued = useRef(0);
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
  const scene = useRef({ doc, size, proof, activeLayer, onMessage, selection, hideSelection, fillSelection, brush });
  scene.current = { doc, size, proof, activeLayer, onMessage, selection, hideSelection, fillSelection, brush };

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
    const { doc, size, selection, hideSelection, fillSelection, brush } = scene.current;
    const { view } = viewport(cameraRef.current, size, doc.frame);
    if (!surface) return;
    const width = Math.max(1, Math.ceil(size.width));
    const height = Math.max(1, Math.ceil(size.height));
    if (surface.width !== width) surface.width = width;
    if (surface.height !== height) surface.height = height;
    const ctx = context2D(surface);
    ctx.clearRect(0, 0, width, height);
    if (!hideSelection && selection && (selection.edits || fillSelection)) {
      let cached = overlayMask.current;
      const key = [view.x, view.y, view.width, view.height, width, height].join('/');
      if (cached?.mask !== selection || (!overlayNeedsExact.current && cached.key !== key)) {
        const image = rasterMask(selection, view, width, height, 0);
        const colored = context2D(image);
        colored.globalCompositeOperation = 'source-in';
        colored.fillStyle = '#448ce943';
        colored.fillRect(0, 0, width, height);
        cached = overlayMask.current = { mask: selection, key, image, view };
      }
      if (cached.key === key) ctx.drawImage(cached.image, 0, 0);
      else {
        const sx = width / view.width;
        const sy = height / view.height;
        ctx.drawImage(cached.image, (cached.view.x - view.x) * sx, (cached.view.y - view.y) * sy,
          cached.view.width * sx, cached.view.height * sy);
      }
    } else overlayMask.current = null;
    const active = gesture.current;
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

  const schedule = useCallback(() => {
    function frame(time: number) {
      queued.current = 0;
      const active = gesture.current;
      const spraying = active?.kind === 'brush' && active.stroke.spraysWhileHeld;
      if (spraying) active.stroke.advanceSpray(time);
      const more = render(true, cameraMoving.current ? 'preview' : 'progressive');
      if ((more || spraying) && !queued.current) queued.current = requestAnimationFrame(frame);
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
    ready();
    element.addEventListener('webglcontextlost', lost);
    element.addEventListener('webglcontextrestored', ready);
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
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
      queued.current = 0;
      overlayFrame.current = 0;
      element.removeEventListener('webglcontextlost', lost);
      element.removeEventListener('webglcontextrestored', ready);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, [clearCameraTimer, schedule]);

  useLayoutEffect(schedule, [schedule, doc, revision, proof, view.x, view.y, view.width, view.height]);
  useLayoutEffect(scheduleOverlay, [scheduleOverlay, selection, hideSelection, fillSelection, view.x, view.y, view.width, view.height, size]);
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
      if (event.key !== 'Escape' || active?.kind !== 'transform') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      gesture.current = null;
      const element = stage.current;
      if (element?.hasPointerCapture(active.pointer)) element.releasePointerCapture(active.pointer);
      editor.cancelPreview();
      setDragging(false);
      onGesture(false);
    }
    window.addEventListener('keydown', cancelTransform, true);
    return () => window.removeEventListener('keydown', cancelTransform, true);
  }, [editor, onGesture]);

  function screenPoint(event: { clientX: number; clientY: number }) {
    const rect = stage.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function worldPoint(event: { clientX: number; clientY: number }) {
    const point = screenPoint(event);
    const { view, scale } = viewport(cameraRef.current, size, doc.frame);
    return { x: view.x + point.x / scale, y: view.y + point.y / scale };
  }

  function panTo(active: Pan, point: Point) {
    const camera = cameraRef.current;
    const x = active.pan.x + point.x - active.start.x;
    const y = active.pan.y + point.y - active.start.y;
    if (x !== camera.pan.x || y !== camera.pan.y) moveCamera({ ...camera, pan: { x, y } }, 'release');
  }

  function setCursor(event: PointerEvent<HTMLDivElement>, point: Point) {
    const element = cursor.current!;
    const enabled = !grabKey && hasBrushSize(tool) && event.pointerType !== 'touch';
    element.hidden = !enabled;
    if (!enabled) return;
    const diameter = Math.max(3, brush.size * scale);
    element.style.width = diameter + 'px';
    element.style.height = diameter + 'px';
    element.style.transform = 'translate(' + (point.x - diameter / 2) + 'px,' + (point.y - diameter / 2) + 'px)';
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (busy || gesture.current || (event.button !== 0 && event.button !== 1)) return;
    const panning = tool === 'hand' || space.current || event.button === 1;
    if (panning) clearCameraTimer();
    else finishNavigation();
    const point = worldPoint(event);
    const pointer = event.pointerId;
    const mode = event.altKey && event.shiftKey && !fillSelection ? 'intersect'
      : event.altKey ? 'subtract' : event.shiftKey ? 'add' : selectionMode;
    event.preventDefault();
    if (panning) {
      gesture.current = { kind: 'pan', pointer, start: screenPoint(event), pan: cameraRef.current.pan };
    } else if (tool === 'text') {
      if (intersection(doc.frame, { ...point, width: 1, height: 1 })) onText(point);
      return;
    } else if (tool === 'select' || tool === 'crop') {
      gesture.current = { kind: 'rect', pointer, start: point, mode: tool === 'crop' ? 'replace' : mode };
    } else if (tool === 'subject') {
      const frame = doc.frame;
      if (point.x >= frame.x && point.y >= frame.y && point.x < frame.x + frame.width && point.y < frame.y + frame.height) onSubject(point);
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
      if (transform !== undefined && selected.kind === 'raster') {
        gesture.current = { kind: 'transform', pointer, start: point, layer: selected,
          handle: transform === 'rotate' ? 'rotate' : Number(transform) };
      } else if (tool === 'move' || tool === 'transform') {
        if (tool === 'transform' && selected.kind === 'raster') {
          const local = toLocal(point, selected.placement, selected.surface);
          if (local.x < 0 || local.y < 0 || local.x > selected.surface.width || local.y > selected.surface.height) return;
        }
        gesture.current = { kind: 'move', pointer, start: point, layer: selected };
      } else if (selected.kind === 'raster') {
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
    if (active.kind === 'brush') {
      // Project the whole packet with one layout read, before writing cursor styles again.
      const { view, scale } = viewport(cameraRef.current, size, doc.frame);
      const coalesced = event.nativeEvent.getCoalescedEvents?.() ?? [];
      for (const sample of coalesced.length ? coalesced : [event.nativeEvent]) {
        const dab = { x: view.x + (sample.clientX - bounds.left) / scale, y: view.y + (sample.clientY - bounds.top) / scale,
          pressure: sample.pointerType === 'pen' ? sample.pressure : 1 };
        active.stroke.add(dab, sample.timeStamp);
        strokePriority.current = dab;
      }
      schedule();
    } else if (active.kind === 'rect') {
      setRectPreview(intersection(doc.frame, pixelRect(active.start, worldPoint(event))));
    } else if (active.kind === 'path' || active.kind === 'retouch') {
      appendPoint(active.points, worldPoint(event));
      scheduleOverlay();
    } else if (active.kind === 'pan') {
      panTo(active, cursorPoint);
    } else if (active.kind === 'transform') {
      const placement = dragPlacement(active, worldPoint(event), event.shiftKey);
      editor.previewLayer(active.layer.id, '变换图层', layer => layer.kind === 'raster' &&
        (placement.x !== layer.placement.x || placement.y !== layer.placement.y ||
          placementAngle(placement) !== placementAngle(layer.placement) || placementScale(placement) !== placementScale(layer.placement))
        ? { ...layer, placement } : layer);
    } else {
      const point = worldPoint(event);
      const old = active.layer.kind === 'text' ? active.layer.origin : active.layer.placement;
      const x = old.x + Math.round(point.x - active.start.x);
      const y = old.y + Math.round(point.y - active.start.y);
      editor.previewLayer(active.layer.id, '移动图层', layer => {
        if (layer.kind === 'text') return x === layer.origin.x && y === layer.origin.y ? layer : { ...layer, origin: { x, y } };
        if (layer.kind === 'raster') {
          return x === layer.placement.x && y === layer.placement.y ? layer : { ...layer, placement: { ...layer.placement, x, y } };
        }
        return layer;
      });
    }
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
    } else if (active.kind === 'move' || active.kind === 'transform') {
      if (cancel) editor.cancelPreview();
      else editor.commitPreview();
    } else if (active.kind === 'pan') {
      if (!cancel) panTo(active, screenPoint(event));
      finishNavigation();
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

  const transformLayer = tool === 'transform' && !grabKey && selected?.kind === 'raster' && selected.visible && !selected.locked ? selected : null;
  const placement = transformLayer?.placement;
  const transformBox = transformLayer && placement && (() => {
    const { width, height } = transformLayer.surface;
    const factor = placementScale(placement);
    return displayRect({ x: placement.x + width * (1 - factor) / 2, y: placement.y + height * (1 - factor) / 2,
      width: width * factor, height: height * factor });
  })();

  return <div ref={stage} className={'canvas-stage tool-' + (grabKey ? 'hand' : tool) + (dragging ? ' dragging' : '')}
    onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={event => end(event)}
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
    {(rectPreview || (selection && (!selection.edits || tool === 'crop') && !hideSelection && !fillSelection)) && <div className={'marquee' + (tool === 'crop' ? ' crop-area' : '')}
      style={displayRect(rectPreview ?? selection!)} />}
    {transformBox && placement && <div className="layer-transform-box" aria-hidden="true"
      style={{ ...transformBox, transform: 'rotate(' + placementAngle(placement) + 'deg)' }}>
      {cornerNames.map((name, index) => <span key={name} className={'transform-handle ' + name} data-transform-handle={index} />)}
      <span className="transform-handle rotate-handle" data-transform-handle="rotate" />
    </div>}
    {donor && isRetouch(tool) && <div className="retouch-source-marker" style={{ left: (donor.x - view.x) * scale, top: (donor.y - view.y) * scale }} />}
    <div ref={cursor} className="brush-cursor" hidden />
  </div>;
}
