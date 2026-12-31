import { Check, Eye, Redo2, Undo2, Waves } from 'lucide-react';
import { clamp } from '../editor/geometry';
import { Action, IconButton } from './Controls';
import { type useLiquify } from './useLiquify';

export function LiquifyControls({ liquify, busy }: { liquify: ReturnType<typeof useLiquify>; busy: boolean }) {
  const active = liquify.active!;
  const { brush, setBrush } = liquify;
  return <>
    <div className="tool-options-main">
      <span className="tool-title"><Waves size={16} strokeWidth={1.75} />液化</span>
      <span className="divider" />
      <div className="mask-paint-modes" role="group" aria-label="液化画笔">
        <button type="button" aria-pressed={brush.mode === 'push'} disabled={busy}
          onClick={() => setBrush({ ...brush, mode: 'push' })}>推移</button>
        <button type="button" aria-pressed={brush.mode === 'restore'} disabled={busy}
          onClick={() => setBrush({ ...brush, mode: 'restore' })}>还原</button>
      </div>
      <label className="size-input">直径<input type="number" aria-label="液化直径" min={12} max={640} value={brush.diameter}
        disabled={busy} onChange={event => setBrush({ ...brush, diameter: clamp(event.currentTarget.valueAsNumber || 12, 12, 640) })} />px</label>
      <label className="size-input">力度<input type="number" aria-label="液化力度" min={1} max={100} value={Math.round(brush.strength * 100)}
        disabled={busy} onChange={event => setBrush({ ...brush, strength: clamp(event.currentTarget.valueAsNumber || 1, 1, 100) / 100 })} />%</label>
      <IconButton icon={Undo2} label="撤销液化笔画" disabled={busy || !active.session.canUndo} onClick={() => liquify.history()} />
      <IconButton icon={Redo2} label="重做液化笔画" disabled={busy || !active.session.canRedo} onClick={() => liquify.history(true)} />
    </div>
    <div className="inline-actions canvas-actions">
      <IconButton icon={Eye} label="对照液化前" pressed={active.compare} disabled={busy} onClick={liquify.toggleCompare} />
      <Action onClick={liquify.cancel} disabled={busy}>取消</Action>
      <Action icon={Check} primary onClick={liquify.apply} disabled={busy || !active.session.changed}>应用液化</Action>
    </div>
  </>;
}
