import { memo, useEffect, useState } from 'react';
import { Brush, ChevronDown, ChevronRight, Eye, EyeOff, Link2, Lock, LockOpen, SlidersHorizontal, Type } from 'lucide-react';
import { adjustmentLabel } from '../editor/adjustments';
import { type Layer } from '../editor/document';
import { findLayer } from '../editor/layers';
import { type EditorStore } from '../editor/store';
import { IconButton } from './Controls';

export const LayerTree = memo(function LayerTree({ layers, selected, editor, select }: {
  layers: Layer[]; selected: string | null; editor: EditorStore; select: (id: string) => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setClosed(previous => {
      const parents = findLayer(layers, selected)?.parents ?? [];
      if (!parents.some(parent => previous.has(parent.id))) return previous;
      const next = new Set(previous);
      for (const parent of parents) next.delete(parent.id);
      return next;
    });
  }, [selected, layers]);

  function row(item: Layer, depth: number, locked: boolean, hidden: boolean, target?: string) {
    const collapsed = item.kind === 'group' && closed.has(item.id);
    const selectedRow = item.id === selected;
    const label = item.kind === 'adjustment' ? adjustmentLabel(item.effect.type)
      : item.kind === 'group' ? '图层组' : item.kind === 'text' ? '文字图层' : '像素图层';
    const selectedClass = selectedRow ? ' selected' : '';
    const hiddenClass = hidden || !item.visible ? ' invisible' : '';
    const clipClass = target ? ' clipped-layer' : '';
    return <div key={item.id} className="layer-branch" role="presentation">
      <div role="listitem" className={'layer-row' + selectedClass + hiddenClass + clipClass}
        style={{ paddingInlineStart: 5 + Math.min(depth, 7) * 12 }}>
        <IconButton icon={item.visible ? Eye : EyeOff} label={(item.visible ? '隐藏 ' : '显示 ') + item.name} disabled={locked}
          onClick={() => editor.editLayer(item.id, '图层可见性', current => ({ ...current, visible: !current.visible }))} />
        <div className={'layer-thumb ' + (item.kind === 'raster' ? 'checker' : 'tone-thumb')}>
          {item.kind === 'group' ? <IconButton icon={collapsed ? ChevronRight : ChevronDown} label={(collapsed ? '展开 ' : '折叠 ') + item.name}
            onClick={() => setClosed(previous => {
              const next = new Set(previous);
              if (next.has(item.id)) next.delete(item.id); else next.add(item.id);
              return next;
            })} /> : item.kind === 'text' ? <Type size={16} />
            : item.kind === 'adjustment' ? target ? <Link2 size={15} /> : <SlidersHorizontal size={16} />
            : item.surface.source ? <img src={item.surface.source.thumbnail} alt="" /> : <Brush size={15} />}
        </div>
        {renaming === item.id ? <input className="layer-name-input" autoFocus defaultValue={item.name} maxLength={200}
          aria-label="图层名称" onFocus={event => event.currentTarget.select()} onBlur={event => {
            const name = event.currentTarget.value.trim() || item.name;
            editor.editLayer(item.id, '图层重命名', current => current.name === name ? current : { ...current, name });
            setRenaming(null);
          }} onKeyDown={event => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') { event.currentTarget.value = item.name; event.currentTarget.blur(); }
          }} />
          : <button type="button" className="layer-label" onClick={() => select(item.id)}
            onDoubleClick={() => { if (!locked) setRenaming(item.id); }} title={item.name + '（双击重命名）'} aria-pressed={selectedRow}>
            <strong>{item.name}</strong><small>{label + (target ? ' · 剪贴到 ' + target : '') + (item.mask ? ' · 蒙版' : '')}</small>
          </button>}
        <IconButton icon={item.locked ? Lock : LockOpen} label={(item.locked ? '解锁 ' : '锁定 ') + item.name} disabled={locked}
          className={item.locked ? 'is-locked' : 'lock-button'} onClick={() => editor.editLayer(item.id, '图层锁定', current => ({ ...current, locked: !current.locked }))} />
      </div>
      {item.kind !== 'adjustment' && !collapsed && <>
        {item.clipped?.slice().reverse().map(clip => row(clip, depth + 1, locked || item.locked, hidden || !item.visible, item.name))}
        {item.kind === 'group' && item.children.slice().reverse().map(child =>
          row(child, depth + 1, locked || item.locked, hidden || !item.visible))}
      </>}
    </div>;
  }
  return <div className="layer-list" role="list">
    {layers.slice().reverse().map(layer => row(layer, 0, false, false))}
    {!layers.length && <p className="secondary empty-layers">添加图层或置入图片。</p>}
  </div>;
});
