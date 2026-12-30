import { Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { newId, type PaintDocument } from '../editor/document';
import { intersection } from '../editor/geometry';
import { MAX_SAVED_SELECTIONS, type Mask, type SavedSelection } from '../editor/mask';
import { type EditorStore } from '../editor/store';
import { IconButton } from './Controls';

interface Props {
  doc: PaintDocument;
  editor: EditorStore;
  selection: Mask | null;
  load: (mask: Mask) => void;
  busy: boolean;
}

export function SavedSelectionsPanel({ doc, editor, selection, load, busy }: Props) {
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const entries = doc.selections ?? [];
  const full = entries.length >= MAX_SAVED_SELECTIONS;

  function edit(label: string, change: (entries: SavedSelection[]) => SavedSelection[]) {
    editor.edit(label, current => current.id === doc.id ? { ...current, selections: change(current.selections ?? []) } : current);
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (busy || full || !selection) return;
    const names = new Set(entries.map(entry => entry.name));
    const base = name.trim() || '选区';
    let title = base;
    for (let suffix = 2; names.has(title); suffix++) title = `${base} ${suffix}`;
    const saved = { id: newId(), name: title, mask: selection };
    edit('保存选区', list => [...list, saved]);
    setName('');
  }

  return <section className="inspector-block saved-selections" aria-label="保存的选区">
    <div className="section-heading"><h2>保存的选区</h2></div>
    {selection && <form className="save-selection" onSubmit={save}>
      <input aria-label="新选区名称" placeholder="选区名称" value={name} maxLength={120} disabled={busy || full}
        onChange={event => setName(event.currentTarget.value)} />
      <button type="submit" className="button" disabled={busy || full}><Plus size={14} />保存选区</button>
    </form>}
    {selection && full && <p className="secondary">已保存 {MAX_SAVED_SELECTIONS} 个选区。可更新已有选区。</p>}
    {entries.length > 0 && <ul className="saved-selection-list">
      {entries.map(entry => <li key={entry.id}>
        {renaming === entry.id ? <input autoFocus defaultValue={entry.name} maxLength={120} aria-label="重命名选区"
          onFocus={event => event.currentTarget.select()}
          onBlur={event => {
            const title = event.currentTarget.value.trim();
            if (title && title !== entry.name) edit('重命名选区', list => list.map(item => item.id === entry.id ? { ...item, name: title } : item));
            setRenaming(null);
          }} onKeyDown={event => {
            if (event.key === 'Escape') event.currentTarget.value = entry.name;
            if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
          }} /> : <button type="button" className="saved-selection-name" aria-label={'载入选区 ' + entry.name}
          title={intersection(entry.mask, doc.frame) ? entry.name : entry.name + ' · 在当前画布外'}
          disabled={busy || !intersection(entry.mask, doc.frame)} onClick={() => load(entry.mask)}>{entry.name}</button>}
        <IconButton icon={Pencil} label={'重命名 ' + entry.name} onClick={() => setRenaming(entry.id)} disabled={busy} />
        <IconButton icon={RefreshCw} label={'用当前选区更新 ' + entry.name} disabled={busy || !selection || selection === entry.mask}
          onClick={() => selection && edit('更新保存的选区', list => list.map(item => item.id === entry.id ? { ...item, mask: selection } : item))} />
        <IconButton icon={Trash2} label={'删除保存的选区 ' + entry.name} disabled={busy}
          onClick={() => edit('删除保存的选区', list => list.filter(item => item.id !== entry.id))} />
      </li>)}
    </ul>}
  </section>;
}
