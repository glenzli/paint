import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function PanelPopover({ label, title, trigger, className, disabled, width = 248, children }: {
  label: string; title?: string; trigger: ReactNode; className: string; disabled?: boolean; width?: number;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  function close() {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!open || !button.current || !panel.current) return;
    const anchor = button.current;
    const menu = panel.current;
    function position() {
      const box = anchor.getBoundingClientRect();
      const roomAbove = box.top - 12;
      const roomBelow = window.innerHeight - box.bottom - 12;
      const above = roomBelow < Math.min(menu.scrollHeight, 330) && roomAbove > roomBelow;
      const menuWidth = Math.min(width, window.innerWidth - 16);
      menu.style.width = menuWidth + 'px';
      menu.style.left = Math.min(window.innerWidth - menuWidth - 8, Math.max(8, box.right - menuWidth)) + 'px';
      menu.style.maxHeight = Math.max(90, Math.min(500, above ? roomAbove : roomBelow)) + 'px';
      menu.style.top = above ? 'auto' : (box.bottom + 5) + 'px';
      menu.style.bottom = above ? (window.innerHeight - box.top + 5) + 'px' : 'auto';
    }
    position();
    menu.focus({ preventScroll: true });
    const resize = new ResizeObserver(position);
    resize.observe(menu);
    window.addEventListener('resize', position);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', position);
    };
  }, [open, width]);

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !button.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  return <>
    <button ref={button} type="button" className={className} aria-label={label} title={title ?? label}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      disabled={disabled} onClick={() => setOpen(current => !current)}>{trigger}</button>
    {open && createPortal(<div ref={panel} tabIndex={-1} role="dialog" aria-label={label} id={id} className="panel-popover">
      {children(close)}
    </div>, document.body)}
  </>;
}
