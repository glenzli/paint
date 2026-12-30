import { useEffect, useRef } from 'react';
import { type TextLayer } from '../editor/document';
import { clamp } from '../editor/geometry';
import { type EditorStore } from '../editor/store';
import { defaultTextStyle, MAX_TEXT_LENGTH, type TextStyle } from '../editor/text';

export function TextInspector({ layer, editor, focus }: { layer: TextLayer; editor: EditorStore; focus: boolean }) {
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const { style } = layer;
  function commit() {
    clearTimeout(pending.current);
    editor.commitPreview();
  }
  function change(update: Partial<TextStyle>) {
    editor.previewLayer(layer.id, '修改文字', current => current.kind === 'text' && !current.locked
      ? { ...current, style: { ...current.style, ...update } } : current);
    clearTimeout(pending.current);
    pending.current = setTimeout(() => editor.commitPreview(), 700);
  }
  useEffect(() => () => clearTimeout(pending.current), []);

  return <section className="inspector-block text-properties">
    <div className="section-heading"><h2>文字</h2></div>
    <textarea aria-label="文字内容" autoFocus={focus && style.content === defaultTextStyle.content}
      disabled={layer.locked} rows={3} maxLength={MAX_TEXT_LENGTH} value={style.content}
      onFocus={event => { if (style.content === defaultTextStyle.content) event.currentTarget.select(); }}
      onChange={event => change({ content: event.currentTarget.value })} onBlur={commit} />
    <div className="text-controls">
      <label>字体<select value={style.family} aria-label="文字字体" disabled={layer.locked}
        onChange={event => { change({ family: event.currentTarget.value as TextStyle['family'] }); commit(); }}>
        <option value="sans-serif">无衬线</option><option value="serif">衬线</option><option value="monospace">等宽</option>
      </select></label>
      <label className="size-input">字号<input key={style.size} aria-label="文字字号" type="number" min={8} max={512} defaultValue={style.size}
        disabled={layer.locked} onBlur={event => {
          const value = event.currentTarget.valueAsNumber;
          if (Number.isFinite(value) && value !== style.size) change({ size: clamp(value, 8, 512) });
          event.currentTarget.value = String(style.size);
          commit();
        }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />px</label>
      <label>对齐<select value={style.align} aria-label="文字对齐" disabled={layer.locked}
        onChange={event => { change({ align: event.currentTarget.value as TextStyle['align'] }); commit(); }}>
        <option value="left">左</option><option value="center">中</option><option value="right">右</option>
      </select></label>
      <label><input type="checkbox" disabled={layer.locked} checked={style.bold}
        onChange={event => { change({ bold: event.currentTarget.checked }); commit(); }} />粗体</label>
      <input aria-label="文字颜色" type="color" value={style.color} disabled={layer.locked}
        onChange={event => change({ color: event.currentTarget.value })} onBlur={commit} />
    </div>
  </section>;
}
