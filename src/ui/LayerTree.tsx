import { memo, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Blend, Box, Brush, ChevronDown, ChevronRight, Eye, EyeOff, Link2, Lock, LockOpen, ScanLine, SlidersHorizontal, Type, WandSparkles } from 'lucide-react';
import { adjustmentLabel } from '../editor/adjustments';
import { type Layer } from '../editor/document';
import { findLayer } from '../editor/layers';
import { type EditorStore } from '../editor/store';
import { IconButton } from './Controls';
import { useLayerDrag } from './useLayerDrag';

export const LayerTree = memo(function LayerTree({ layers, selected, selectedIds, editor, blocked, message, rename, editObject, useLayerMask, onContextMenu }: {
  layers: Layer[]; selected: string | null; selectedIds: readonly string[]; editor: EditorStore; blocked: boolean; message: (message: string) => void;
  rename?: { id: string };
  editObject?: (layerId: string) => void;
  useLayerMask: (layerId: string, load: boolean) => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>, layerId: string) => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const selection = useMemo(() => new Set(selectedIds), [selectedIds]);
  const drag = useLayerDrag(editor, blocked || Boolean(renaming), message);

  useEffect(() => { if (rename) setRenaming(rename.id); }, [rename]);

  useEffect(() => {
    setClosed(previous => {
      const parents = findLayer(layers, selected)?.parents ?? [];
      if (!parents.some(parent => previous.has(parent.id))) return previous;
      const next = new Set(previous);
      for (const parent of parents) next.delete(parent.id);
      return next;
    });
  }, [selected, layers]);

  function select(id: string, event: MouseEvent<HTMLButtonElement>) {
    if (event.shiftKey) {
      const rows = Array.from(drag.list.current?.querySelectorAll<HTMLElement>('[data-layer-id]') ?? []);
      const from = rows.findIndex(row => row.dataset.layerId === (anchor.current ?? selected));
      const to = rows.findIndex(row => row.dataset.layerId === id);
      if (from >= 0 && to >= 0) {
        anchor.current = rows[from].dataset.layerId!;
        const range = rows.slice(Math.min(from, to), Math.max(from, to) + 1).map(row => row.dataset.layerId!);
        editor.selectLayers(event.metaKey || event.ctrlKey ? [...selectedIds, ...range] : range, id);
        return;
      }
    }
    if (event.metaKey || event.ctrlKey) {
      const ids = selection.has(id) && selectedIds.length > 1 ? selectedIds.filter(value => value !== id) : [...selectedIds, id];
      anchor.current = ids.includes(id) ? id : ids.at(-1) ?? null;
      editor.selectLayers(ids, anchor.current);
    } else {
      anchor.current = id;
      editor.select(id);
    }
  }

  function row(item: Layer, depth: number, locked: boolean, hidden: boolean, target?: string) {
    const collapsed = item.kind === 'group' && closed.has(item.id);
    const selectedRow = selection.has(item.id);
    const object = item.kind === 'raster' && item.smartObject;
    const fill = item.kind === 'raster' && item.surface.fill;
    const label = item.kind === 'adjustment' ? adjustmentLabel(item.effect.type)
      : item.kind === 'group' ? '图层组' : item.kind === 'text' ? '文字图层' : object ? '智能对象' : fill ? '填充图层' : item.generation ? '生成图层' : '像素图层';
    const effectLabel = item.kind === 'adjustment' && item.name !== label ? label : '';
    const selectedClass = selectedRow ? ' selected' + (item.id === selected ? ' primary-layer' : '') : '';
    const hiddenClass = hidden || !item.visible ? ' invisible' : '';
    const clipClass = target ? ' clipped-layer' : '';
    const indent = 5 + Math.min(depth, 7) * 12;
    return <div key={item.id} className="layer-branch" role="presentation">
      <div role="listitem" className={'layer-row' + selectedClass + hiddenClass + clipClass}
        data-layer-id={item.id} data-layer-kind={item.kind} data-layer-indent={indent}
        onContextMenu={event => { if (!(event.target instanceof HTMLInputElement)) onContextMenu(event, item.id); }}
        style={{ paddingInlineStart: indent }}>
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
            : object ? <button className="smart-object-thumb" type="button" title="双击编辑对象内容" aria-label={'编辑智能对象 ' + item.name}
              disabled={!editObject || locked} onClick={event => {
                if (event.detail === 0) editObject?.(item.id); else select(item.id, event);
              }} onDoubleClick={() => editObject?.(item.id)}>
              {item.surface.source && <img src={item.surface.source.thumbnail} alt="" />}
              <Box size={15} />
            </button>
            : fill ? <Blend size={15} /> : item.surface.source ? <img src={item.surface.source.thumbnail} alt="" />
              : item.generation ? <WandSparkles size={15} /> : <Brush size={15} />}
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
          : <button type="button" className="layer-label" data-layer-handle onClick={event => select(item.id, event)}
            onDoubleClick={() => {
              if (!locked && object && editObject) editObject(item.id);
              else if (!locked) setRenaming(item.id);
            }} title={item.name + ' · ' + label + (object ? '（双击编辑对象）' : '（双击重命名）')} aria-pressed={selectedRow}>
            <strong>{item.name}</strong>{(effectLabel || target) && <small>{[effectLabel, target && '剪贴到 ' + target].filter(Boolean).join(' · ')}</small>}
          </button>}
        <div className="layer-row-actions">
          {item.mask && <button type="button" className="icon-button layer-mask-button" title="编辑蒙版 · ⌘点击载入选区"
            aria-label={'编辑蒙版 ' + item.name} onClick={event => useLayerMask(item.id, event.metaKey || event.ctrlKey)}><ScanLine size={15} /></button>}
          <IconButton icon={item.locked ? Lock : LockOpen} label={(item.locked ? '解锁 ' : '锁定 ') + item.name} disabled={locked}
            className={item.locked ? 'is-locked' : 'lock-button'} onClick={() => editor.editLayer(item.id, '图层锁定', current => ({ ...current, locked: !current.locked }))} />
        </div>
      </div>
      {item.kind !== 'adjustment' && !collapsed && <>
        {item.clipped?.slice().reverse().map(clip => row(clip, depth + 1, locked || item.locked, hidden || !item.visible, item.name))}
        {item.kind === 'group' && item.children.slice().reverse().map(child =>
          row(child, depth + 1, locked || item.locked, hidden || !item.visible))}
      </>}
    </div>;
  }
  return <>
    <div ref={drag.list} className={'layer-list' + (selectedIds.length > 1 ? ' multi-layer-selection' : '')} role="list"
      onPointerDown={drag.start} onClickCapture={event => {
        if (drag.suppressClick.current && event.detail !== 0) { event.stopPropagation(); drag.suppressClick.current = false; }
      }}>
      {layers.slice().reverse().map(layer => row(layer, 0, false, false))}
      {!layers.length && <p className="secondary empty-layers">添加图层或置入图片。</p>}
    </div>
    <div ref={drag.marker} className="layer-drop-marker" aria-hidden="true" hidden />
  </>;
});
