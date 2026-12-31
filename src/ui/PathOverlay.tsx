import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { type Point, type Rect } from '../editor/geometry';
import { insertPathNode, maxPathNodes, nearestPathSegment, pathData, pathNodeCount, togglePathCorner,
  type PathContours, type PathNode, type SavedPath } from '../editor/path';

interface NodeAddress { contour: number; index: number }
type Handle = 'in' | 'out';
interface NodeDrag {
  path: SavedPath;
  node: NodeAddress;
  handle?: Handle;
  pointer: number;
  start: Point;
  scale: number;
}

function replaceNode(contours: PathContours, address: NodeAddress, update: (node: PathNode) => PathNode): PathContours {
  return contours.map((contour, index) => index !== address.contour ? contour : contour.map((node, i) => i === address.index ? update(node) : node));
}

function shiftNode(node: PathNode, dx: number, dy: number, handle?: Handle): PathNode {
  const shift = (point: Point) => ({ x: point.x + dx, y: point.y + dy });
  if (handle) return { ...node, [handle]: shift(node[handle] ?? node) };
  return { ...shift(node), in: node.in && shift(node.in), out: node.out && shift(node.out) };
}

export function PathOverlay({ path, protection, draft, view, scale, disabled, edit, gesture, message }: {
  path?: SavedPath;
  protection?: SavedPath;
  draft?: PathContours;
  view: Rect;
  scale: number;
  disabled: boolean;
  edit: (path: SavedPath, label: string) => void;
  gesture: (active: boolean) => void;
  message: (text: string) => void;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const drag = useRef<NodeDrag | null>(null);
  const [selected, setSelected] = useState<{ pathId: string; node: NodeAddress }>();
  const [preview, setPreview] = useState<PathContours>();
  const project = (point: Point) => ({ x: (point.x - view.x) * scale, y: (point.y - view.y) * scale });
  const contours = preview ?? path?.contours;
  const picked = selected?.pathId === path?.id ? selected?.node : undefined;
  const pickedNode = picked && contours?.[picked.contour]?.[picked.index];

  useEffect(() => {
    function escape(event: globalThis.KeyboardEvent) {
      const active = drag.current;
      if (!active || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      drag.current = null;
      if (overlay.current?.hasPointerCapture(active.pointer)) overlay.current.releasePointerCapture(active.pointer);
      setPreview(undefined);
      gesture(false);
    }
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [gesture]);

  function begin(event: PointerEvent<HTMLButtonElement>, node: NodeAddress, handle?: Handle) {
    if (disabled || !path || drag.current || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    setSelected({ pathId: path.id, node });
    if (event.altKey && !handle) {
      const corner = togglePathCorner(path.contours[node.contour], node.index);
      edit({ ...path, contours: replaceNode(path.contours, node, () => corner) }, '切换路径节点类型');
      return;
    }
    drag.current = { path, node, handle, pointer: event.pointerId, start: { x: event.clientX, y: event.clientY }, scale };
    overlay.current?.setPointerCapture(event.pointerId);
    gesture(true);
  }

  function move(event: PointerEvent<HTMLDivElement>, finish = false, cancel = false) {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointer) return;
    event.stopPropagation();
    const dx = (event.clientX - active.start.x) / active.scale;
    const dy = (event.clientY - active.start.y) / active.scale;
    const next = dx || dy ? replaceNode(active.path.contours, active.node, node => shiftNode(node, dx, dy, active.handle)) : undefined;
    if (!finish) { setPreview(next); return; }
    drag.current = null;
    setPreview(undefined);
    if (!cancel && next && path?.id === active.path.id) {
      edit({ ...active.path, contours: next }, active.handle ? '调整路径控制柄' : '移动路径节点');
    }
    gesture(false);
  }

  function insert(event: MouseEvent<SVGPathElement>, index: number) {
    if (!path || disabled || !overlay.current) return;
    event.stopPropagation();
    if (pathNodeCount(path.contours) >= maxPathNodes) { message('路径节点已达上限。'); return; }
    const box = overlay.current.getBoundingClientRect();
    const point = { x: view.x + (event.clientX - box.left) / scale, y: view.y + (event.clientY - box.top) / scale };
    const contour = path.contours[index];
    const segment = nearestPathSegment(contour, point);
    const next = insertPathNode(contour, segment, point);
    if (next === contour) return;
    const result = path.contours.map((item, i) => i === index ? next : item);
    edit({ ...path, contours: result }, '插入路径节点');
    setSelected({ pathId: path.id, node: { contour: index, index: segment + 1 } });
  }

  function nodeKey(event: KeyboardEvent<HTMLButtonElement>, address: NodeAddress, handle?: Handle) {
    if (!path || disabled || drag.current) return;
    const contour = path.contours[address.contour];
    if (!handle && (event.key === 'Backspace' || event.key === 'Delete')) {
      event.preventDefault();
      event.stopPropagation();
      if (contour.length <= 3) { message('闭合轮廓至少保留三个节点。'); return; }
      edit({ ...path, contours: path.contours.map((item, i) => i === address.contour ? item.filter((_, index) => index !== address.index) : item) }, '删除路径节点');
      setSelected(undefined);
      return;
    }
    const dx = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    const dy = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? 10 : 1;
    edit({ ...path, contours: replaceNode(path.contours, address, node => shiftNode(node, dx * step, dy * step, handle)) },
      handle ? '调整路径控制柄' : '移动路径节点');
  }

  if (!contours && !draft && !protection) return null;
  const outline = contours ? pathData(contours, project) : '';
  const guarded = protection?.id === path?.id ? contours : protection?.contours;
  const nodePoint = pickedNode && project(pickedNode);
  const handles = pickedNode && (['in', 'out'] as const).flatMap(handle => {
    const point = pickedNode[handle];
    return point ? [{ handle, point: project(point) }] : [];
  });
  return <div ref={overlay} className="path-overlay" aria-label="路径节点"
    onPointerMove={event => move(event)} onPointerUp={event => move(event, true)}
    onPointerCancel={event => move(event, true, true)} onLostPointerCapture={event => move(event, true, true)}>
    <svg aria-hidden="true">
      {guarded && <path className="path-protection" d={pathData(guarded, project)} fillRule="evenodd" />}
      {outline && <><path className="path-edge-outline" d={outline} /><path className="path-edge" d={outline} /></>}
      {draft && <path className="path-draft" d={pathData(draft, project)} />}
      {path && contours?.map((contour, index) => <path key={index} className="path-hit" d={pathData([contour], project)}
        onDoubleClick={event => insert(event, index)} />)}
      {nodePoint && handles?.map(({ handle, point }) => <line key={handle} className="path-handle-line"
        x1={nodePoint.x} y1={nodePoint.y} x2={point.x} y2={point.y} />)}
    </svg>
    {path && contours?.map((contour, ci) => contour.map((node, index) => {
      const { x, y } = project(node);
      if (x < -12 || y < -12 || x > view.width * scale + 12 || y > view.height * scale + 12) return null;
      const address = { contour: ci, index };
      const active = picked?.contour === ci && picked.index === index;
      return <button key={ci + ':' + index} type="button" className={'path-node' + (node.in || node.out ? ' smooth-node' : '')}
        data-path-node={ci + ':' + index} aria-label={`路径节点 ${ci + 1}.${index + 1}`} aria-pressed={active}
        style={{ left: x, top: y }} onFocus={() => setSelected({ pathId: path.id, node: address })}
        onPointerDown={event => begin(event, address)} onKeyDown={event => nodeKey(event, address)} />;
    }))}
    {picked && handles?.map(({ handle, point }) => <button key={handle} type="button" className="path-handle"
      aria-label={handle === 'in' ? '前控制柄' : '后控制柄'} style={{ left: point.x, top: point.y }}
      onPointerDown={event => begin(event, picked, handle)} onKeyDown={event => nodeKey(event, picked, handle)} />)}
  </div>;
}
