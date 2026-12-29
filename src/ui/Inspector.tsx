import { useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Brush, Copy, Eye, EyeOff, FlipHorizontal2, FlipVertical2, ImagePlus, Layers3,
  Lock, LockOpen, Plus, RotateCcw, SlidersHorizontal, Sparkles, SquareDashed, Trash2 } from 'lucide-react';
import { type Brush as BrushSettings } from '../editor/brush';
import { type AdjustmentLayer, type Layer, type Tone, neutralTone } from '../editor/document';
import { type Rect } from '../editor/geometry';
import { type EditorSnapshot, type EditorStore } from '../editor/store';
import { Action, IconButton, Range } from './Controls';
import { type Tool } from './tools';

const presets = {
  round: { name: '硬圆', size: 18, hardness: 0.98, opacity: 1 },
  soft: { name: '柔圆', size: 68, hardness: 0.22, opacity: 0.25 },
  pencil: { name: '铅笔', size: 5, hardness: 0.72, opacity: 0.53 },
};
export type Preset = keyof typeof presets;

export function brushPreset(brush: BrushSettings, preset: Preset): BrushSettings {
  const { size, hardness, opacity } = presets[preset];
  return { ...brush, size, hardness, opacity };
}

interface Props {
  snapshot: EditorSnapshot;
  editor: EditorStore;
  layer: Layer | undefined;
  selection: Rect | null;
  tool: Tool;
  brush: BrushSettings;
  setBrush: (brush: BrushSettings) => void;
  preset: Preset;
  onPreset: (preset: Preset) => void;
  addRaster: () => void;
  addAdjustment: () => void;
  placeImage: () => void;
  autoLevels: () => void;
  duplicate: () => void;
  remove: () => void;
  moveLayer: (direction: number) => void;
  busy: boolean;
  tab: 'edit' | 'collaboration';
  setTab: (tab: 'edit' | 'collaboration') => void;
  collaboration: ReactNode;
}

function AdjustmentFields({ layer, editor, selection, autoLevels }: {
  layer: AdjustmentLayer; editor: EditorStore; selection: Rect | null; autoLevels: () => void;
}) {
  const { tone } = layer;
  const change = (key: keyof Tone, value: number) => {
    editor.previewLayer(layer.id, '修改调整图层', current => current.kind === 'adjustment' && current.tone[key] !== value
      ? { ...current, tone: { ...current.tone, [key]: value } } : current);
  };
  const commit = () => editor.commitPreview();
  const field = (key: keyof Tone, label: string, min: number, max: number, step: number, display?: string) =>
    <Range key={key} label={label} value={tone[key]} min={min} max={max} step={step}
      display={display} change={value => change(key, value)} commit={commit} disabled={layer.locked} />;
  return <>
    <section className="inspector-block">
      <div className="section-heading"><h2>色调调整</h2>
        <IconButton icon={RotateCcw} label="重置调整参数" disabled={layer.locked} onClick={() =>
          editor.editLayer(layer.id, '重置调整参数', value => value.kind === 'adjustment' ? { ...value, tone: { ...neutralTone } } : value)} />
      </div>
      {field('exposure', '曝光', -3, 3, .05, tone.exposure.toFixed(2) + ' EV')}
      {field('contrast', '对比度', -1, 1, .01, Math.round(tone.contrast * 100) + '')}
      {field('saturation', '饱和度', -1, 1, .01, Math.round(tone.saturation * 100) + '')}
    </section>
    <section className="inspector-block">
      <div className="section-heading"><h2>色阶</h2><button className="text-button" onClick={autoLevels} disabled={layer.locked}>自动</button></div>
      {field('black', '黑场', 0, tone.white - 1, 1)}
      {field('white', '白场', tone.black + 1, 255, 1)}
      {field('gamma', '中间调', .2, 3, .01, tone.gamma.toFixed(2))}
    </section>
    <section className="inspector-block">
      <div className="section-heading"><h2>调整蒙版</h2><span className="secondary">{layer.mask ? '矩形区域' : '整个画布'}</span></div>
      {layer.mask && <Range label="羽化" min={0} max={500} value={layer.feather} display={layer.feather + ' px'}
        change={value => editor.previewLayer(layer.id, '调整蒙版羽化', current => current.kind === 'adjustment'
          ? { ...current, feather: value } : current)} commit={commit} disabled={layer.locked} />}
      <div className="inline-actions">
        <Action icon={SquareDashed} onClick={() => editor.editLayer(layer.id, '按选区设置蒙版', value => value.kind === 'adjustment'
          ? { ...value, mask: selection, feather: Math.min(value.feather, Math.floor(Math.min(selection!.width, selection!.height) / 2)) } : value)} disabled={!selection || layer.locked}>使用选区</Action>
        <button className="text-button" disabled={!layer.mask || layer.locked} onClick={() =>
          editor.editLayer(layer.id, '清除调整蒙版', value => value.kind === 'adjustment' ? { ...value, mask: null, feather: 0 } : value)}>清除</button>
      </div>
    </section>
  </>;
}

export function Inspector(props: Props) {
  const { snapshot, editor, layer, selection, tool, brush, setBrush, preset, onPreset, addRaster, addAdjustment,
    placeImage, autoLevels, duplicate, remove, moveLayer, busy, tab, setTab, collaboration } = props;
  const [renaming, setRenaming] = useState<string | null>(null);
  const selectedIndex = snapshot.doc.layers.findIndex(value => value.id === layer?.id);
  const updateBrush = (update: Partial<BrushSettings>) => setBrush({ ...brush, ...update });

  return <aside className="inspector" aria-label="编辑面板">
    <div className="inspector-tabs" role="group" aria-label="面板">
      <button type="button" aria-pressed={tab === 'edit'} onClick={() => setTab('edit')}><SlidersHorizontal size={15} />属性</button>
      <button type="button" aria-pressed={tab === 'collaboration'} onClick={() => setTab('collaboration')}><Sparkles size={15} />Codex</button>
    </div>
    <fieldset className={'panel-fields' + (tab === 'collaboration' ? ' codex-fields' : '')} disabled={busy}>
      <div className="inspector-properties">
        {tab === 'collaboration' ? collaboration
          : layer?.kind === 'adjustment' ? <AdjustmentFields layer={layer} editor={editor} selection={selection} autoLevels={autoLevels} />
          : (tool === 'brush' || tool === 'erase') ? <section className="inspector-block">
            <div className="section-heading"><h2>{tool === 'brush' ? '笔刷' : '橡皮擦'}</h2>
              <select aria-label="笔刷预设" value={preset} onChange={event => onPreset(event.currentTarget.value as Preset)}>
                {Object.entries(presets).map(([name, option]) => <option key={name} value={name}>{option.name}</option>)}
              </select>
            </div>
            <Range label="直径" value={brush.size} min={1} max={256} display={brush.size + ' px'} change={size => updateBrush({ size })} />
            <Range label="硬度" value={Math.round(brush.hardness * 100)} min={0} max={100} display={Math.round(brush.hardness * 100) + '%'} change={value => updateBrush({ hardness: value / 100 })} />
            <Range label="流量" value={Math.round(brush.opacity * 100)} min={1} max={100} display={Math.round(brush.opacity * 100) + '%'} change={value => updateBrush({ opacity: value / 100 })} />
            <div className="brush-options">
              <label><input type="checkbox" checked={brush.pressure} onChange={event => updateBrush({ pressure: event.currentTarget.checked })} />压感控制直径</label>
              {tool === 'brush' && <input type="color" aria-label="画笔颜色" value={brush.color} onChange={event => updateBrush({ color: event.currentTarget.value })} />}
            </div>
          </section> : <section className="inspector-block">
            <div className="section-heading"><h2>{selection ? '选区' : '变换'}</h2></div>
            {selection ? <p className="secondary">{selection.width} × {selection.height} px</p> : null}
            <div className="inline-actions">
              <IconButton icon={FlipHorizontal2} label="水平翻转图层" disabled={layer?.kind !== 'raster' || layer.locked}
                onClick={() => layer && editor.editLayer(layer.id, '水平翻转图层', value => value.kind === 'raster'
                  ? { ...value, placement: { ...value.placement, flipX: !value.placement.flipX } } : value)} />
              <IconButton icon={FlipVertical2} label="垂直翻转图层" disabled={layer?.kind !== 'raster' || layer.locked}
                onClick={() => layer && editor.editLayer(layer.id, '垂直翻转图层', value => value.kind === 'raster'
                  ? { ...value, placement: { ...value.placement, flipY: !value.placement.flipY } } : value)} />
            </div>
          </section>}
      </div>
      <section className="layer-section" aria-label="图层">
        <div className="dock-heading"><h2><Layers3 size={16} strokeWidth={1.75} />图层</h2>
          <div className="inline-actions">
            <IconButton icon={ImagePlus} label="置入图片" onClick={placeImage} />
            <IconButton icon={SlidersHorizontal} label="新建调整图层" onClick={addAdjustment} />
            <IconButton icon={Plus} label="新建像素图层" onClick={addRaster} />
          </div>
        </div>
        {layer && <div className="layer-opacity">
          <Range label="图层不透明度" value={Math.round(100 * layer.opacity)} min={0} max={100} display={Math.round(100 * layer.opacity) + '%'} disabled={layer.locked}
            change={value => editor.previewLayer(layer.id, '图层不透明度', current => current.opacity === value / 100 ? current : { ...current, opacity: value / 100 })}
            commit={() => editor.commitPreview()} />
        </div>}
        <div className="layer-list" role="list">
          {[...snapshot.doc.layers].reverse().map(item => <div key={item.id} role="listitem"
            className={'layer-row' + (item.id === layer?.id ? ' selected' : '') + (!item.visible ? ' invisible' : '')}>
            <IconButton icon={item.visible ? Eye : EyeOff} label={(item.visible ? '隐藏 ' : '显示 ') + item.name}
              onClick={() => editor.editLayer(item.id, '图层可见性', current => ({ ...current, visible: !current.visible }))} />
            <div className={'layer-thumb ' + (item.kind === 'raster' ? 'checker' : 'tone-thumb')}>
              {item.kind === 'adjustment' ? <SlidersHorizontal size={16} /> : item.surface.source
                ? <img src={item.surface.source.thumbnail} alt="" /> : <Brush size={15} />}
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
              : <button type="button" className="layer-label" onClick={() => { editor.select(item.id); setTab('edit'); }}
                onDoubleClick={() => setRenaming(item.id)} title={item.name + '（双击重命名）'} aria-pressed={item.id === layer?.id}>
                <strong>{item.name}</strong><small>{item.kind === 'adjustment' ? (item.mask ? '调整 · 带蒙版' : '调整图层') : '像素图层'}</small>
              </button>}
            <IconButton icon={item.locked ? Lock : LockOpen} label={(item.locked ? '解锁 ' : '锁定 ') + item.name}
              className={item.locked ? 'is-locked' : 'lock-button'} onClick={() => editor.editLayer(item.id, '图层锁定', current => ({ ...current, locked: !current.locked }))} />
          </div>)}
          {snapshot.doc.layers.length === 0 && <p className="secondary empty-layers">添加图层或置入图片。</p>}
        </div>
        <div className="layer-actions">
          <IconButton icon={ArrowUp} label="上移图层" onClick={() => moveLayer(1)} disabled={selectedIndex < 0 || selectedIndex >= snapshot.doc.layers.length - 1} />
          <IconButton icon={ArrowDown} label="下移图层" onClick={() => moveLayer(-1)} disabled={selectedIndex < 1} />
          <IconButton icon={Copy} label="复制图层" onClick={duplicate} disabled={!layer} />
          <span className="layer-actions-spacer" />
          <IconButton icon={Trash2} label="删除图层" onClick={remove} disabled={!layer || layer.locked} />
        </div>
      </section>
    </fieldset>
  </aside>;
}
