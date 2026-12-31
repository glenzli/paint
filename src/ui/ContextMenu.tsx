import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { type Point } from '../editor/geometry';

export interface MenuAction { label: string; run: () => void; disabled?: boolean }

export function ContextMenu({ point, label, items, close }: {
  point: Point; label: string; items: (MenuAction | null)[]; close: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const previousFocus = useRef(document.activeElement);

  useLayoutEffect(() => {
    const panel = menu.current!;
    panel.style.left = Math.max(6, Math.min(point.x, window.innerWidth - panel.offsetWidth - 6)) + 'px';
    panel.style.top = Math.max(6, Math.min(point.y, window.innerHeight - panel.offsetHeight - 6)) + 'px';
    (panel.querySelector<HTMLButtonElement>('button:enabled') ?? panel).focus({ preventScroll: true });
  }, [point]);

  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) close();
    }
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [close]);

  function keydown(event: KeyboardEvent) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      close();
      if (previousFocus.current instanceof HTMLElement) previousFocus.current.focus({ preventScroll: true });
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const buttons = [...menu.current!.querySelectorAll<HTMLButtonElement>('button:enabled')];
    if (!buttons.length) return;
    const index = buttons.findIndex(button => button === document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }

  return createPortal(<div ref={menu} className="panel-popover context-menu" role="menu" aria-label={label} tabIndex={-1}
    onKeyDown={keydown} onContextMenu={event => event.preventDefault()}>
    {items.map((item, index) => item ? <button key={item.label} type="button" role="menuitem" disabled={item.disabled}
      onClick={() => { close(); item.run(); }}>{item.label}</button> : <div key={index} className="menu-separator" role="separator" />)}
  </div>, document.body);
}
