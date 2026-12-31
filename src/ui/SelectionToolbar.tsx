import { Ellipsis, SquareDashed, SquareDashedMousePointer, SquareMinus, SquarePlus, SquaresIntersect } from 'lucide-react';
import { type MaskMode } from '../editor/mask';
import { IconButton } from './Controls';
import { PanelPopover } from './PanelPopover';

const modes = [
  { value: 'replace', label: '替换选区', icon: SquareDashed },
  { value: 'add', label: '添加选区（⇧）', icon: SquarePlus },
  { value: 'subtract', label: '减去选区（⌥）', icon: SquareMinus },
  { value: 'intersect', label: '与选区相交（⇧⌥）', icon: SquaresIntersect },
] as const;

export function SelectionModes({ mode, hasSelection, disabled, change }: {
  mode: MaskMode; hasSelection: boolean; disabled: boolean; change: (mode: MaskMode) => void;
}) {
  return <div className="tool-segments" role="group" aria-label="选区组合方式">
    {modes.map(({ value, label, icon }) => <IconButton key={value} icon={icon} label={label} pressed={mode === value}
      disabled={disabled || (!hasSelection && (value === 'intersect' || value === 'subtract'))} onClick={() => change(value)} />)}
  </div>;
}

export function SelectionActions({ hasSelection, canReselect, canCopyLayer, disabled, transform, refine, invert, deselect, reselect, copy, copyMerged, trace }: {
  hasSelection: boolean; canReselect: boolean; canCopyLayer: boolean; disabled: boolean;
  transform: () => void; refine: () => void; invert: () => void; deselect: () => void; reselect: () => void;
  copy: () => void; copyMerged: () => void; trace: () => void;
}) {
  return <div className="selection-actions" role="group" aria-label="选区操作">
    {hasSelection && <IconButton icon={SquareDashedMousePointer} label="变换选框" disabled={disabled} onClick={transform} />}
    <PanelPopover label="更多选区操作" className="icon-button" disabled={disabled} width={219} trigger={<Ellipsis size={17} />}>
      {close => <div className="adjustment-options">
        {hasSelection && <section>
          <button onClick={() => { close(); refine(); }}>精修边缘</button>
          <button onClick={() => { close(); trace(); }}>选区转路径</button>
          <button onClick={() => { close(); invert(); }}>反选 <kbd>⇧⌘I</kbd></button>
          <button onClick={() => { close(); deselect(); }}>取消选区 <kbd>⌘D</kbd></button>
        </section>}
        <section>
          <button disabled={!canReselect} onClick={() => { close(); reselect(); }}>重选上一次选区 <kbd>⇧⌘D</kbd></button>
        </section>
        {hasSelection && <section>
          <button disabled={!canCopyLayer} onClick={() => { close(); copy(); }}>从当前图层复制到新层 <kbd>⌘J</kbd></button>
          <button onClick={() => { close(); copyMerged(); }}>复制可见合成到新层</button>
        </section>}
      </div>}
    </PanelPopover>
  </div>;
}
