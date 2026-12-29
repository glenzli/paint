import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { BrushStroke, type Brush } from '../editor/brush';
import { type PaintDocument, type RasterLayer } from '../editor/document';
import { clamp, corners, intersection, maxLayerScale, minLayerScale, pixelRect, placementAngle, placementScale, toLocal, toWorld,
  type Placement, type Point, type Rect, withLayerAngle } from '../editor/geometry';
import { clipMask, combineMask, MAX_MASK_POINTS, rasterMask, type Mask, type MaskMode } from '../editor/mask';
import { context2D } from '../editor/raster';
import { CanvasRenderer } from '../editor/renderer';
import { type RetouchMode } from '../editor/retouch';
import { type EditorStore } from '../editor/store';
import { hasBrushSize, isRetouch, textInput, type Tool } from './tools';

type TransformDrag = { kind: 'transform'; pointer: number; layer: RasterLayer; start: Point; handle: 'rotate' | number };
type Gesture =
  | { kind: 'brush'; pointer: number; stroke: BrushStroke }
  | { kind: 'move'; pointer: number; start: Point; layer: RasterLayer }
  | TransformDrag
  | { kind: 'pan'; pointer: number; start: Point; pan: Point }
  | { kind: 'rect'; pointer: number; start: Point; mode: MaskMode }
  | { kind: 'path'; pointer: number; points: Point[]; tool: 'lasso' | 'mask' | 'repair'; mode: MaskMode }
  | { kind: 'retouch'; pointer: number; points: Point[]; tool: RetouchMode; donor: Point };

const cornerNames = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];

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
  selected: RasterLayer | undefined;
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
  onZoom: (percent: number) => void;
  zoomRequest: ZoomRequest;
  busy: boolean;
  onGesture: (active: boolean) => void;
  onColor: (color: string) => void;
  onMessage: (message: string) => void;
  onDrop: (file: File) => void;
}

export function CanvasStage({ doc, revision, selected, editor, tool, brush, selection, setSelection, onZoom, zoomRequest,
  selectionMode, hideSelection, fillSelection, donor, setDonor, onRetouch, onSubject, busy, onGesture, onColor, onMessage, onDrop }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const cursor = useRef<HTMLDivElement>(null);
  const overlayMask = useRef<{ mask: Mask; key: string; image: HTMLCanvasElement } | null>(null);
  const overlayFrame = useRef(0);
  const renderer = useRef<CanvasRenderer | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const queued = useRef(0);
  const lastRequest = useRef(-1);
  const space = useRef(false);
  const [grabKey, setGrabKey] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [rectPreview, setRectPreview] = useState<Rect | null>(null);
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [camera, setCamera] = useState<{ scale: number | null; pan: Point }>({ scale: null, pan: { x: 0, y: 0 } });
  const scale = camera.scale ?? clamp(Math.min((size.width - 82) / doc.frame.width, (size.height - 72) / doc.frame.height), .015, 2);
  const view = {
    x: doc.frame.x + doc.frame.width / 2 - (size.width / 2 + camera.pan.x) / scale,
    y: doc.frame.y + doc.frame.height / 2 - (size.height / 2 + camera.pan.y) / scale,
    width: size.width / scale,
    height: size.height / scale,
  };
  const scene = useRef({ doc, view, size, onMessage, selection, hideSelection, fillSelection, brush });
  scene.current = { doc, view, size, onMessage, selection, hideSelection, fillSelection, brush };

  const render = useCallback(() => {
    const engine = renderer.current;
    if (!engine) return;
    const sceneState = scene.current;
    const { width, height } = sceneState.size;
    const ratio = Math.min(window.devicePixelRatio || 1, engine.maxTextureSize / Math.max(width, height));
    try {
      engine.render(sceneState.doc, sceneState.view, Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio)));
    } catch (error) {
      sceneState.onMessage(String(error instanceof Error ? error.message : error));
    }
  }, []);

  const drawOverlay = useCallback(() => {
    const surface = overlay.current;
    const { size, view, selection, hideSelection, fillSelection, brush } = scene.current;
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
      if (cached?.mask !== selection || cached.key !== key) {
        const image = rasterMask(selection, view, width, height, 0);
        const colored = context2D(image);
        colored.globalCompositeOperation = 'source-in';
        colored.fillStyle = '#448ce943';
        colored.fillRect(0, 0, width, height);
        cached = overlayMask.current = { mask: selection, key, image };
      }
      ctx.drawImage(cached.image, 0, 0);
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
    if (!queued.current) queued.current = requestAnimationFrame(() => {
      queued.current = 0;
      render();
    });
  }, [render]);

  useLayoutEffect(() => {
    const element = canvas.current!;
    function ready() {
      renderer.current?.dispose();
      renderer.current = null;
      try {
        renderer.current = new CanvasRenderer(element);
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
  }, [schedule]);

  useLayoutEffect(schedule, [schedule, doc, revision, view.x, view.y, view.width, view.height]);
  useLayoutEffect(scheduleOverlay, [scheduleOverlay, selection, hideSelection, fillSelection, view.x, view.y, view.width, view.height, size]);
  useEffect(() => {
    setCamera({ scale: null, pan: { x: 0, y: 0 } });
  }, [doc.id]);
  useEffect(() => { onZoom(Math.max(1, Math.round(scale * 100))); }, [onZoom, scale]);

  const zoomAt = useCallback((nextScale: number, point: Point) => {
    const next = clamp(nextScale, .015, 8);
    const world = { x: view.x + point.x / scale, y: view.y + point.y / scale };
    setCamera({
      scale: next,
      pan: {
        x: point.x - size.width / 2 - (world.x - doc.frame.x - doc.frame.width / 2) * next,
        y: point.y - size.height / 2 - (world.y - doc.frame.y - doc.frame.height / 2) * next,
      },
    });
  }, [doc.frame, scale, size, view.x, view.y]);

  useEffect(() => {
    if (zoomRequest.id === lastRequest.current) return;
    lastRequest.current = zoomRequest.id;
    if (zoomRequest.kind === 'fit') {
      setCamera({ scale: null, pan: { x: 0, y: 0 } });
    } else {
      const next = zoomRequest.kind === 'actual' ? 1 : scale * (zoomRequest.kind === 'in' ? 1.25 : 0.8);
      zoomAt(next, { x: size.width / 2, y: size.height / 2 });
    }
  }, [scale, size, zoomAt, zoomRequest]);

  useEffect(() => {
    const element = stage.current!;
    function wheel(event: WheelEvent) {
      event.preventDefault();
      if (gesture.current) return;
      if (event.shiftKey) {
        const dx = event.deltaX || event.deltaY;
        setCamera(previous => ({ scale, pan: { x: previous.pan.x - dx, y: previous.pan.y } }));
        return;
      }
      const box = element.getBoundingClientRect();
      const factor = Math.exp(-clamp(event.deltaY, -140, 140) * .003);
      zoomAt(scale * factor, { x: event.clientX - box.left, y: event.clientY - box.top });
    }
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [scale, zoomAt]);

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
    return { x: view.x + point.x / scale, y: view.y + point.y / scale };
  }

  function setCursor(event: PointerEvent<HTMLDivElement>) {
    const element = cursor.current!;
    const point = screenPoint(event);
    const enabled = !grabKey && hasBrushSize(tool) && event.pointerType !== 'touch';
    element.hidden = !enabled;
    if (!enabled) return;
    const diameter = Math.max(3, brush.size * scale);
    element.style.width = diameter + 'px';
    element.style.height = diameter + 'px';
    element.style.transform = 'translate(' + (point.x - diameter / 2) + 'px,' + (point.y - diameter / 2) + 'px)';
  }

  function strokePoint(event: globalThis.PointerEvent) {
    return { ...worldPoint(event), pressure: event.pointerType === 'pen' && event.pressure > 0 ? event.pressure : 1 };
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (busy || gesture.current || (event.button !== 0 && event.button !== 1)) return;
    const point = worldPoint(event);
    const pointer = event.pointerId;
    const mode = event.altKey ? 'subtract' : event.shiftKey ? 'add' : selectionMode;
    event.preventDefault();
    if (tool === 'hand' || space.current || event.button === 1) {
      gesture.current = { kind: 'pan', pointer, start: screenPoint(event), pan: camera.pan };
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
        render();
        const screen = screenPoint(event);
        const pixel = engine.sample(Math.floor(screen.x * engine.canvas.width / size.width), Math.floor(screen.y * engine.canvas.height / size.height));
        if (pixel[3]) {
          const rgb = Array.from(pixel.slice(0, 3)).map(channel => Math.min(255, Math.round(channel * 255 / pixel[3])).toString(16).padStart(2, '0'));
          onColor('#' + rgb.join(''));
        }
      }
      return;
    } else {
      if (!selected || selected.locked || !selected.visible) {
        onMessage('请选择一个可见、未锁定的像素图层。');
        return;
      }
      const target = event.target instanceof HTMLElement ? event.target : null;
      const transform = tool === 'transform' ? target?.dataset.transformHandle : undefined;
      if (transform !== undefined) {
        gesture.current = { kind: 'transform', pointer, start: point, layer: selected,
          handle: transform === 'rotate' ? 'rotate' : Number(transform) };
      } else if (tool === 'move' || tool === 'transform') {
        if (tool === 'transform') {
          const local = toLocal(point, selected.placement, selected.surface);
          if (local.x < 0 || local.y < 0 || local.x > selected.surface.width || local.y > selected.surface.height) return;
        }
        gesture.current = { kind: 'move', pointer, start: point, layer: selected };
      } else {
        const clip = selection ? clipMask(selection, doc.frame) : doc.frame;
        if (!clip) return;
        const stroke = new BrushStroke(selected, brush, clip, tool === 'erase');
        gesture.current = { kind: 'brush', pointer, stroke };
        stroke.add(strokePoint(event.nativeEvent));
        schedule();
      }
    }
    setDragging(true);
    onGesture(true);
    event.currentTarget.setPointerCapture(pointer);
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    setCursor(event);
    const active = gesture.current;
    if (!active || active.pointer !== event.pointerId) return;
    if (active.kind === 'brush') {
      const coalesced = event.nativeEvent.getCoalescedEvents?.() ?? [];
      (coalesced.length ? coalesced : [event.nativeEvent]).forEach(sample => active.stroke.add(strokePoint(sample)));
      schedule();
    } else if (active.kind === 'rect') {
      setRectPreview(intersection(doc.frame, pixelRect(active.start, worldPoint(event))));
    } else if (active.kind === 'path' || active.kind === 'retouch') {
      appendPoint(active.points, worldPoint(event));
      scheduleOverlay();
    } else if (active.kind === 'pan') {
      const point = screenPoint(event);
      setCamera({ scale: camera.scale, pan: { x: active.pan.x + point.x - active.start.x, y: active.pan.y + point.y - active.start.y } });
    } else if (active.kind === 'transform') {
      const placement = dragPlacement(active, worldPoint(event), event.shiftKey);
      editor.previewLayer(active.layer.id, '变换图层', layer => layer.kind === 'raster' &&
        (placement.x !== layer.placement.x || placement.y !== layer.placement.y ||
          placementAngle(placement) !== placementAngle(layer.placement) || placementScale(placement) !== placementScale(layer.placement))
        ? { ...layer, placement } : layer);
    } else {
      const point = worldPoint(event);
      const old = active.layer.placement;
      const x = old.x + Math.round(point.x - active.start.x);
      const y = old.y + Math.round(point.y - active.start.y);
      editor.previewLayer(active.layer.id, '移动图层', layer => layer.kind === 'raster' &&
        (x !== layer.placement.x || y !== layer.placement.y) ? { ...layer, placement: { ...old, x, y } } : layer);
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
        active.stroke.add(strokePoint(event.nativeEvent));
        const change = active.stroke.finish();
        if (change) editor.commitPixels(tool === 'erase' ? '橡皮擦' : '画笔笔画', change);
        schedule();
      }
    } else if (active.kind === 'move' || active.kind === 'transform') {
      if (cancel) editor.cancelPreview();
      else editor.commitPreview();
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

  const transformLayer = tool === 'transform' && !grabKey && selected?.visible && !selected.locked ? selected : null;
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
