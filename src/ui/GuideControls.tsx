import { Minus, Plus, Ruler } from 'lucide-react';
import { MAX_GUIDES, type Guide } from '../editor/document';
import { clamp, type Rect } from '../editor/geometry';
import { Action, IconButton } from './Controls';
import { PanelPopover } from './PanelPopover';

export function GuideControls({ guides, frame, visible, snap, disabled, setVisible, setSnap, add, move, remove }: {
  guides: readonly Guide[]; frame: Rect; visible: boolean; snap: boolean; disabled: boolean;
  setVisible: (visible: boolean) => void; setSnap: (snap: boolean) => void;
  add: (axis: Guide['axis']) => void; move: (id: string, position: number) => void; remove: (id: string) => void;
}) {
  return <PanelPopover label="参考线" className="icon-button" trigger={<Ruler size={17} />} width={254} disabled={disabled}>
    {() => <div className="guide-options">
      <div className="inline-actions">
        <label><input type="checkbox" checked={visible} onChange={event => setVisible(event.currentTarget.checked)} />显示参考线</label>
        <label><input type="checkbox" checked={snap} onChange={event => setSnap(event.currentTarget.checked)} />吸附</label>
      </div>
      <div className="inline-actions">
        <Action icon={Plus} disabled={guides.length >= MAX_GUIDES} onClick={() => add('x')}>垂直</Action>
        <Action icon={Plus} disabled={guides.length >= MAX_GUIDES} onClick={() => add('y')}>水平</Action>
      </div>
      {guides.map((guide, i) => {
        const value = Number((guide.position - frame[guide.axis]).toFixed(2));
        const length = guide.axis === 'x' ? frame.width : frame.height;
        const name = (guide.axis === 'x' ? '垂直参考线 ' : '水平参考线 ') + (i + 1);
        return <div className="guide-entry" key={guide.id}>
          <label className="size-input">{name}<input type="number" step="any" min={0} max={length} aria-label={name + '位置'} key={value} defaultValue={value}
            onBlur={event => {
              const current = event.currentTarget;
              if (!Number.isFinite(current.valueAsNumber) || current.valueAsNumber === value) { current.value = String(value); return; }
              const position = clamp(current.valueAsNumber, 0, length);
              current.value = String(position);
              move(guide.id, frame[guide.axis] + position);
            }} onKeyDown={event => {
              if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.value = String(value); event.currentTarget.blur(); }
              if (event.key === 'Enter') event.currentTarget.blur();
            }} />px</label>
          <IconButton icon={Minus} label={'删除' + name} onClick={() => remove(guide.id)} />
        </div>;
      })}
    </div>}
  </PanelPopover>;
}
