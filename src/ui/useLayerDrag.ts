import { useEffect, useRef, type PointerEvent } from 'react';
import { layerDropDestination, prepareLayerDrag, reorderLayers, type LayerDrag, type LayerDrop } from '../editor/layer-reorder';
import { type EditorStore } from '../editor/store';

interface PointerDrag {
  pointer: number;
  sourceId: string;
  startX: number;
  startY: number;
  x: number;
  y: number;
  drag?: LayerDrag;
  drop?: LayerDrop;
}

export function useLayerDrag(editor: EditorStore, disabled: boolean, message: (message: string) => void) {
  const list = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLDivElement>(null);
  const active = useRef<PointerDrag | null>(null);
  const suppressClick = useRef(false);
  const paused = useRef(disabled);
  paused.current = disabled;

  useEffect(() => {
    let frame = 0;

    function draw() {
      frame = 0;
      const pointer = active.current;
      const stack = list.current;
      const indicator = marker.current;
      if (!pointer?.drag || !stack || !indicator) return;
      if (paused.current || editor.getSnapshot().doc.layers !== pointer.drag.layers) { finish(); return; }
      const area = stack.getBoundingClientRect();
      const { x, y } = pointer;
      pointer.drop = undefined;
      if (x < area.left || x >= area.right || y < area.top || y >= area.bottom) { indicator.hidden = true; return; }

      const edge = 32;
      const past = y < area.top + edge ? y - area.top - edge : y > area.bottom - edge ? y - area.bottom + edge : 0;
      const top = stack.scrollTop;
      if (past) stack.scrollTop += Math.sign(past) * Math.ceil(Math.abs(past) * .47);
      if (stack.scrollTop !== top) frame = requestAnimationFrame(draw);

      const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-layer-id]');
      const hit = row && stack.contains(row) ? row.getBoundingClientRect() : undefined;
      const fraction = hit ? (y - hit.top) / hit.height : 1;
      const inside = row?.dataset.layerKind === 'group' && fraction >= .26 && fraction <= .74;
      const drop: LayerDrop = { targetId: hit ? row!.dataset.layerId! : null,
        position: inside ? 'inside' : fraction < .5 ? 'above' : 'below' };
      if (!layerDropDestination(pointer.drag, drop)) { indicator.hidden = true; return; }
      pointer.drop = drop;
      const branch = !inside && drop.position === 'below' && hit ? row!.parentElement?.getBoundingClientRect() : undefined;
      const start = hit ? hit.left + Number(row!.dataset.layerIndent) + (inside ? 9 : 2) : area.left + 8;
      const end = hit ? hit.right - 4 : area.right - 9;
      const endOfList = !hit ? stack.lastElementChild?.getBoundingClientRect().bottom ?? y : y;
      const markerY = inside && hit ? hit.top + 2 : hit ? (drop.position === 'above' ? hit.top : branch?.bottom ?? hit.bottom) : endOfList + 2;
      indicator.hidden = false;
      indicator.dataset.target = drop.targetId ?? '';
      indicator.dataset.inside = String(inside);
      indicator.style.width = Math.max(1, end - start) + 'px';
      indicator.style.height = inside && hit ? hit.height - 4 + 'px' : '2px';
      indicator.style.transform = `translate3d(${start}px, ${Math.max(area.top, Math.min(area.bottom - 3, markerY))}px, 0)`;
    }

    function move(event: globalThis.PointerEvent) {
      const pointer = active.current;
      if (!pointer || event.pointerId !== pointer.pointer) return;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      if (!pointer.drag) {
        if (Math.hypot(pointer.x - pointer.startX, pointer.y - pointer.startY) < 5) return;
        const before = editor.getSnapshot();
        try {
          const ids = before.selectedIds.includes(pointer.sourceId) ? before.selectedIds : [pointer.sourceId];
          pointer.drag = prepareLayerDrag(before.doc.layers, ids);
          if (ids !== before.selectedIds) editor.select(pointer.sourceId);
        } catch (error) {
          message(String(error instanceof Error ? error.message : error));
          active.current = null;
          suppressClick.current = true;
          return;
        }
        suppressClick.current = true;
        list.current?.classList.add('layer-dragging');
        try { list.current?.setPointerCapture(event.pointerId); } catch { /* The window still receives the drag. */ }
      }
      event.preventDefault();
      if (!frame) frame = requestAnimationFrame(draw);
    }

    function finish(event?: globalThis.PointerEvent) {
      const pointer = active.current;
      if (!pointer || (event && event.pointerId !== pointer.pointer)) return;
      if (event?.type === 'pointerup' && pointer.drag) {
        pointer.x = event.clientX;
        pointer.y = event.clientY;
        cancelAnimationFrame(frame);
        draw();
      }
      active.current = null;
      cancelAnimationFrame(frame);
      frame = 0;
      if (marker.current) marker.current.hidden = true;
      list.current?.classList.remove('layer-dragging');
      if (list.current?.hasPointerCapture(pointer.pointer)) list.current.releasePointerCapture(pointer.pointer);
      if (event?.type !== 'pointerup' || !pointer.drag || !pointer.drop || paused.current) return;
      const before = editor.getSnapshot();
      if (before.doc.layers !== pointer.drag.layers) return;
      const layers = reorderLayers(pointer.drag, pointer.drop);
      if (layers === before.doc.layers) return;
      try { editor.edit('移动图层顺序', doc => ({ ...doc, layers })); }
      catch (error) { message(String(error instanceof Error ? error.message : error)); }
    }

    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !active.current?.drag) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finish();
    }
    const cancel = () => finish();
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', escape, true);
    return () => {
      cancel();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', escape, true);
    };
  }, [editor, message]);

  function start(event: PointerEvent<HTMLDivElement>) {
    suppressClick.current = false;
    if (disabled || event.button !== 0 || event.pointerType === 'touch' || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const handle = event.target instanceof Element ? event.target.closest('[data-layer-handle]') : null;
    const row = handle?.closest<HTMLElement>('[data-layer-id]');
    if (!row?.dataset.layerId) return;
    active.current = { sourceId: row.dataset.layerId, pointer: event.pointerId,
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY };
  }

  return { list, marker, start, suppressClick };
}
