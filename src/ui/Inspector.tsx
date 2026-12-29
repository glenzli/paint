import { useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Brush, ChevronDown, Copy, Eye, EyeOff, FlipHorizontal2, FlipVertical2, ImagePlus, Layers3,
  Lock, LockOpen, Paintbrush, Plus, SlidersHorizontal, Sparkles, SquareDashed, Trash2 } from 'lucide-react';
import { type Brush as BrushSettings } from '../editor/brush';
import { adjustmentLabel, type AdjustmentType } from '../editor/adjustments';
import { blendModes } from '../editor/blend';
import { layerMask, setLayerMask, type Layer } from '../editor/document';
import { placementScale } from '../editor/geometry';
import { type Mask } from '../editor/mask';
import { type EditorSnapshot, type EditorStore } from '../editor/store';
import { AdjustmentInspector, AdjustmentPicker } from './AdjustmentInspector';
import { Action, IconButton, Range } from './Controls';
import { PanelPopover } from './PanelPopover';
import { TransformControls } from './TransformControls';
import { isRetouch, type Tool } from './tools';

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
  selection: Mask | null;
  loadMask: (mask: Mask) => void;
  editLayerMask: () => void;
  editingMask: boolean;
  tool: Tool;
  brush: BrushSettings;
  setBrush: (brush: BrushSettings) => void;
  preset: Preset;
  onPreset: (preset: Preset) => void;
  addRaster: () => void;
  addAdjustment: (type: AdjustmentType) => void;
  addLocalAdjustment: (type: AdjustmentType) => void;
  importLookup: () => void;
  placeImage: () => void;
  autoLevels: () => void;
  duplicate: () => void;
  remove: () => void;
  moveLayer: (direction: number) => void;
  busy: boolean;
  tab: 'edit' | 'collaboration';
  setTab: (tab: 'edit' | 'collaboration') => void;
  collaboration: ReactNode;
  repairPanel: ReactNode;
  subjectPanel: ReactNode;
  proposalPanel: ReactNode;
}

export function Inspector(props: Props) {
  const { snapshot, editor, layer, selection, loadMask, editLayerMask, editingMask, tool, brush, setBrush, preset, onPreset, addRaster,
    addAdjustment, addLocalAdjustment, importLookup, placeImage, autoLevels, duplicate, remove, moveLayer, busy, tab, setTab,
    collaboration, repairPanel, subjectPanel, proposalPanel } = props;
  const [renaming, setRenaming] = useState<string | null>(null);
  const selectedIndex = snapshot.doc.layers.findIndex(value => value.id === layer?.id);
  const updateBrush = (update: Partial<BrushSettings>) => setBrush({ ...brush, ...update });
  const mask = layer && layerMask(layer);
  const feather = mask?.feather ?? 0;

  return <aside className="inspector" aria-label="编辑面板">
    <div className="inspector-tabs" role="group" aria-label="面板">
      <button type="button" aria-pressed={tab === 'edit'} onClick={() => setTab('edit')}><SlidersHorizontal size={15} />属性</button>
      <button type="button" aria-pressed={tab === 'collaboration'} onClick={() => setTab('collaboration')}><Sparkles size={15} />Codex</button>
    </div>
    <fieldset className={'panel-fields' + (tab === 'collaboration' ? ' codex-fields' : '')} disabled={busy}>
      <div className="inspector-properties">
        {tab === 'collaboration' ? collaboration : tool === 'repair' ? repairPanel : tool === 'subject' ? subjectPanel
          : layer?.kind === 'adjustment' && !isRetouch(tool) ? <AdjustmentInspector key={layer.id} layer={layer} editor={editor} autoLevels={autoLevels} importLookup={importLookup} />
          : (tool === 'brush' || tool === 'erase' || isRetouch(tool)) ? <section className="inspector-block">
            <div className="section-heading"><h2>{tool === 'clone' ? '仿制图章' : tool === 'heal' ? '修复画笔' : tool === 'brush' ? '笔刷' : '橡皮擦'}</h2>
              <select aria-label="笔刷预设" value={preset} onChange={event => onPreset(event.currentTarget.value as Preset)}>
                {Object.entries(presets).map(([name, option]) => <option key={name} value={name}>{option.name}</option>)}
              </select>
            </div>
            <Range label="直径" value={brush.size} min={1} max={256} display={brush.size + ' px'} change={size => updateBrush({ size })} />
            <Range label="硬度" value={Math.round(brush.hardness * 100)} min={0} max={100} display={Math.round(brush.hardness * 100) + '%'} change={value => updateBrush({ hardness: value / 100 })} />
            <Range label="流量" value={Math.round(brush.opacity * 100)} min={1} max={100} display={Math.round(brush.opacity * 100) + '%'} change={value => updateBrush({ opacity: value / 100 })} />
            {isRetouch(tool) ? <p className="secondary">按住 Option 单击更换取样点。每一笔保存在独立修复层。</p> : <div className="brush-options">
              <label><input type="checkbox" checked={brush.pressure} onChange={event => updateBrush({ pressure: event.currentTarget.checked })} />压感控制直径</label>
              {tool === 'brush' && <input type="color" aria-label="画笔颜色" value={brush.color} onChange={event => updateBrush({ color: event.currentTarget.value })} />}
            </div>}
          </section> : <section className="inspector-block">
            <div className="section-heading"><h2>{tool !== 'transform' && selection ? '选区' : '变换'}</h2></div>
            {tool !== 'transform' && selection ? <p className="secondary">{Math.round(selection.width)} × {Math.round(selection.height)} px</p> : null}
            {tool === 'transform' && layer?.kind === 'raster' && <TransformControls key={layer.id} layer={layer} editor={editor} />}
            <div className="inline-actions">
              <IconButton icon={FlipHorizontal2} label="水平翻转图层" disabled={layer?.kind !== 'raster' || layer.locked}
                onClick={() => layer && editor.editLayer(layer.id, '水平翻转图层', value => value.kind === 'raster'
                  ? { ...value, placement: { ...value.placement, flipX: !value.placement.flipX } } : value)} />
              <IconButton icon={FlipVertical2} label="垂直翻转图层" disabled={layer?.kind !== 'raster' || layer.locked}
                onClick={() => layer && editor.editLayer(layer.id, '垂直翻转图层', value => value.kind === 'raster'
                  ? { ...value, placement: { ...value.placement, flipY: !value.placement.flipY } } : value)} />
            </div>
          </section>}
        {tab === 'edit' && !editingMask && (tool === 'mask' || tool === 'subject') && selection && <section className="inspector-block">
          <div className="inline-actions"><AdjustmentPicker local add={addLocalAdjustment} disabled={busy} /></div>
        </section>}
        {tab === 'edit' && tool !== 'repair' && tool !== 'subject' && layer && <section className="inspector-block">
          <div className="section-heading"><h2>图层蒙版</h2>{mask && <span className="secondary">{mask.edits?.some(edit => edit.shape.kind === 'raster')
            ? '主体蒙版' : mask.edits ? '路径选区' : '矩形区域'}</span>}</div>
          {mask && <Range label="蒙版羽化" min={0} max={500} value={Math.min(500, feather)} disabled={layer.locked} display={Number(feather.toFixed(1)) + ' px'}
            change={value => editor.previewLayer(layer.id, '蒙版羽化', current => current.kind === 'adjustment'
              ? { ...current, feather: value } : current.mask
                ? { ...current, mask: { ...current.mask, feather: value / placementScale(current.placement) } } : current)}
            commit={() => editor.commitPreview()} />}
          {!editingMask && <div className="inline-actions mask-actions">
            <Action icon={Paintbrush} disabled={layer.locked || !layer.visible} onClick={editLayerMask}>{mask ? '编辑蒙版' : '添加蒙版'}</Action>
            {selection && <Action icon={SquareDashed} disabled={layer.locked} onClick={() =>
              editor.editLayer(layer.id, '按选区设置蒙版', current => setLayerMask(current, selection))}>使用选区</Action>}
            {mask && <button className="text-button" onClick={() => loadMask(mask)}>载入选区</button>}
            {mask && <button className="text-button" disabled={layer.locked}
              onClick={() => editor.editLayer(layer.id, '清除图层蒙版', current => setLayerMask(current, null))}>清除</button>}
          </div>}
        </section>}
        {tab === 'edit' && tool !== 'repair' && proposalPanel}
      </div>
      <section className="layer-section" aria-label="图层">
        <div className="dock-heading"><h2><Layers3 size={16} strokeWidth={1.75} />图层</h2>
          <div className="inline-actions">
            <IconButton icon={ImagePlus} label="置入图片" onClick={placeImage} />
            <AdjustmentPicker add={addAdjustment} disabled={busy} />
            <IconButton icon={Plus} label="新建像素图层" onClick={addRaster} />
          </div>
        </div>
        {layer && <div className="layer-opacity">
          <div className="layer-blend">
            <span>混合模式</span>
            <PanelPopover label="图层混合模式" className="button" width={148} disabled={busy || layer.locked}
              trigger={<>{blendModes.find(mode => mode.id === (layer.blendMode ?? 'normal'))?.label}<ChevronDown size={12} /></>}>
              {close => <div className="blend-options">{blendModes.map(mode => <button type="button" key={mode.id}
                aria-pressed={(layer.blendMode ?? 'normal') === mode.id} onClick={() => {
                  editor.editLayer(layer.id, '图层混合模式', current => (current.blendMode ?? 'normal') === mode.id
                    ? current : { ...current, blendMode: mode.id === 'normal' ? undefined : mode.id });
                  close();
                }}>{mode.label}</button>)}</div>}
            </PanelPopover>
          </div>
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
                <strong>{item.name}</strong><small>{(item.kind === 'adjustment' ? adjustmentLabel(item.effect.type) : '像素图层') + (item.mask ? ' · 蒙版' : '')}</small>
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
