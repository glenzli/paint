import { useCallback, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, Copy, FlipHorizontal2, FlipVertical2, FolderInput, FolderOutput, FolderPlus, ImagePlus, Layers3,
  Link2, Paintbrush, Palette, Plus, SlidersHorizontal, Sparkles, SquareDashed, Trash2 } from 'lucide-react';
import { type BrushPreferences } from '../editor/brush-library';
import { type AdjustmentType } from '../editor/adjustments';
import { blendModes } from '../editor/blend';
import { layerMask, setLayerMask, setLayerMaskFeather, type Layer } from '../editor/document';
import { type LayerLocation } from '../editor/layers';
import { type Mask } from '../editor/mask';
import { type EditorSnapshot, type EditorStore } from '../editor/store';
import { AdjustmentInspector, AdjustmentPicker } from './AdjustmentInspector';
import { BrushControls } from './BrushControls';
import { Action, IconButton, Range } from './Controls';
import { PanelPopover } from './PanelPopover';
import { LayerTree } from './LayerTree';
import { SavedSelectionsPanel } from './SavedSelections';
import { TextInspector } from './TextInspector';
import { TransformControls } from './TransformControls';
import { isRetouch, type Tool } from './tools';

export type InspectorTab = 'edit' | 'collaboration' | 'style';

interface Props {
  snapshot: EditorSnapshot;
  editor: EditorStore;
  layer: Layer | undefined;
  location: LayerLocation | null;
  selection: Mask | null;
  loadMask: (mask: Mask) => void;
  editLayerMask: () => void;
  editingMask: boolean;
  tool: Tool;
  brushPreferences: BrushPreferences;
  setBrushPreferences: (preferences: BrushPreferences) => void;
  addRaster: () => void;
  addAdjustment: (type: AdjustmentType) => void;
  addLocalAdjustment: (type: AdjustmentType) => void;
  addGroup: (wrap?: boolean) => void;
  clipLayer: (type: AdjustmentType) => void;
  toggleClipping: () => void;
  transferLayer: (groupId: string | null) => void;
  importLookup: () => void;
  placeImage: () => void;
  autoLevels: () => void;
  duplicate: () => void;
  remove: () => void;
  moveLayer: (direction: number) => void;
  busy: boolean;
  tab: InspectorTab;
  setTab: (tab: InspectorTab) => void;
  collaboration: ReactNode;
  stylePanel: ReactNode;
  repairPanel: ReactNode;
  subjectPanel: ReactNode;
  proposalPanel: ReactNode;
}

export function Inspector(props: Props) {
  const { snapshot, editor, layer, location, selection, loadMask, editLayerMask, editingMask, tool, brushPreferences, setBrushPreferences, addRaster,
    addAdjustment, addLocalAdjustment, addGroup, clipLayer, toggleClipping, transferLayer,
    importLookup, placeImage, autoLevels, duplicate, remove, moveLayer, busy, tab, setTab,
    collaboration, stylePanel, repairPanel, subjectPanel, proposalPanel } = props;
  const parentLocked = location?.parents.some(item => item.locked) ?? false;
  const locked = parentLocked || Boolean(layer?.locked);
  const editable = parentLocked && layer ? { ...layer, locked: true } : layer;
  const adjacent = location ? location.stack[location.index - 1] : null;
  const groups = location?.clipped ? [] : location?.stack.filter(item => item.kind === 'group' && !item.locked && item.id !== layer?.id) ?? [];
  const selectLayer = useCallback((id: string) => { editor.select(id); setTab('edit'); }, [editor, setTab]);
  const mask = layer && layerMask(layer);
  const feather = mask?.feather ?? 0;

  return <aside className="inspector" aria-label="编辑面板">
    <div className="inspector-tabs" role="group" aria-label="面板">
      <button type="button" aria-pressed={tab === 'edit'} onClick={() => setTab('edit')}><SlidersHorizontal size={15} />属性</button>
      <button type="button" aria-pressed={tab === 'collaboration'} onClick={() => setTab('collaboration')}><Sparkles size={15} />Codex</button>
      <button type="button" aria-pressed={tab === 'style'} onClick={() => setTab('style')}><Palette size={15} />画风</button>
    </div>
    <fieldset className={'panel-fields' + (tab !== 'edit' ? ' codex-fields' : '')} disabled={busy}>
      <div className="inspector-properties">
        {tab === 'style' ? stylePanel : tab === 'collaboration' ? collaboration : tool === 'repair' ? repairPanel : tool === 'subject' ? subjectPanel
          : editable?.kind === 'adjustment' && !isRetouch(tool) ? <AdjustmentInspector key={editable.id} layer={editable} editor={editor} autoLevels={autoLevels} importLookup={importLookup} />
          : editable?.kind === 'text' && !isRetouch(tool) ? <TextInspector key={editable.id} layer={editable} editor={editor} focus={tool === 'text'} />
          : editable?.kind === 'group' && !isRetouch(tool) ? <section className="inspector-block">
            <div className="section-heading"><h2>图层组</h2><span className="secondary">{editable.children.length} 层</span></div>
            <label className="group-isolation">合成<select aria-label="图层组合成" value={editable.isolation} disabled={locked || Boolean(editable.clipped?.length)}
              onChange={event => {
                const isolation = event.currentTarget.value === 'auto' ? 'auto' : 'isolate';
                editor.editLayer(editable.id, '图层组合成', item => item.kind === 'group' ? { ...item, isolation } : item);
              }}><option value="isolate">隔离</option><option value="auto">穿透</option></select></label>
          </section>
          : (tool === 'brush' || tool === 'erase' || isRetouch(tool)) ?
            <BrushControls tool={tool} preferences={brushPreferences} change={setBrushPreferences} busy={busy} />
            : <section className="inspector-block">
            <div className="section-heading"><h2>{tool !== 'transform' && selection ? '选区' : '变换'}</h2></div>
            {tool !== 'transform' && selection ? <p className="secondary">{Math.round(selection.width)} × {Math.round(selection.height)} px</p> : null}
            {tool === 'transform' && editable?.kind === 'raster' && <TransformControls key={editable.id} layer={editable} editor={editor} />}
            <div className="inline-actions">
              <IconButton icon={FlipHorizontal2} label="水平翻转图层" disabled={layer?.kind !== 'raster' || locked}
                onClick={() => layer && editor.editLayer(layer.id, '水平翻转图层', value => value.kind === 'raster'
                  ? { ...value, placement: { ...value.placement, flipX: !value.placement.flipX } } : value)} />
              <IconButton icon={FlipVertical2} label="垂直翻转图层" disabled={layer?.kind !== 'raster' || locked}
                onClick={() => layer && editor.editLayer(layer.id, '垂直翻转图层', value => value.kind === 'raster'
                  ? { ...value, placement: { ...value.placement, flipY: !value.placement.flipY } } : value)} />
            </div>
          </section>}
        {tab === 'edit' && !editingMask && (tool === 'mask' || tool === 'subject') && selection && <section className="inspector-block">
          <div className="inline-actions"><AdjustmentPicker mode="local" add={addLocalAdjustment} disabled={busy} /></div>
        </section>}
        {tab === 'edit' && layer?.kind === 'adjustment' && (location?.clipped || (adjacent && adjacent.kind !== 'adjustment')) &&
          <section className="inspector-block"><Action icon={Link2} disabled={locked} onClick={toggleClipping}>
            {location?.clipped ? '解除剪贴' : '剪贴到 ' + adjacent?.name}
          </Action></section>}
        {tab === 'edit' && tool !== 'repair' && tool !== 'subject' && layer && <section className="inspector-block">
          <div className="section-heading"><h2>图层蒙版</h2>{mask && <span className="secondary">{mask.edits?.some(edit => edit.shape.kind === 'raster')
            ? '主体蒙版' : mask.edits ? '路径选区' : '矩形区域'}</span>}</div>
          {mask && <Range label="蒙版羽化" min={0} max={500} value={Math.min(500, feather)} disabled={locked} display={Number(feather.toFixed(1)) + ' px'}
            change={value => editor.previewLayer(layer.id, '蒙版羽化', current => setLayerMaskFeather(current, value))}
            commit={() => editor.commitPreview()} />}
          {!editingMask && <div className="inline-actions mask-actions">
            <Action icon={Paintbrush} disabled={locked || !layer.visible} onClick={editLayerMask}>{mask ? '编辑蒙版' : '添加蒙版'}</Action>
            {selection && <Action icon={SquareDashed} disabled={locked} onClick={() =>
              editor.editLayer(layer.id, '按选区设置蒙版', current => setLayerMask(current, selection))}>使用选区</Action>}
            {mask && <button className="text-button" onClick={() => loadMask(mask)}>载入选区</button>}
            {mask && <button className="text-button" disabled={locked}
              onClick={() => editor.editLayer(layer.id, '清除图层蒙版', current => setLayerMask(current, null))}>清除</button>}
          </div>}
        </section>}
        {tab === 'edit' && !editingMask && (selection || Boolean(snapshot.doc.selections?.length)) &&
          <SavedSelectionsPanel key={snapshot.doc.id} doc={snapshot.doc} editor={editor} selection={selection} load={loadMask} busy={busy} />}
        {tab === 'edit' && tool !== 'repair' && proposalPanel}
      </div>
      <section className="layer-section" aria-label="图层">
        <div className="dock-heading"><h2><Layers3 size={16} strokeWidth={1.75} />图层</h2>
          <div className="inline-actions">
            <IconButton icon={ImagePlus} label="置入图片" onClick={placeImage} />
            <AdjustmentPicker add={addAdjustment} disabled={busy} />
            <AdjustmentPicker mode="clipped" add={clipLayer} disabled={busy || parentLocked || !layer || layer.kind === 'adjustment'} />
            <IconButton icon={FolderPlus} label="新建图层组" onClick={() => addGroup()} />
            <IconButton icon={Plus} label="新建像素图层" onClick={addRaster} />
          </div>
        </div>
        {layer && <div className="layer-opacity">
          <div className="layer-blend">
            <span>混合模式</span>
            <PanelPopover label="图层混合模式" className="button" width={148} disabled={busy || locked || (layer.kind === 'group' && layer.isolation === 'auto')}
              trigger={<>{blendModes.find(mode => mode.id === (layer.blendMode ?? 'normal'))?.label}<ChevronDown size={12} /></>}>
              {close => <div className="blend-options">{blendModes.map(mode => <button type="button" key={mode.id}
                aria-pressed={(layer.blendMode ?? 'normal') === mode.id} onClick={() => {
                  editor.editLayer(layer.id, '图层混合模式', current => (current.blendMode ?? 'normal') === mode.id
                    ? current : { ...current, blendMode: mode.id === 'normal' ? undefined : mode.id });
                  close();
                }}>{mode.label}</button>)}</div>}
            </PanelPopover>
          </div>
          <Range label="图层不透明度" value={Math.round(100 * layer.opacity)} min={0} max={100} display={Math.round(100 * layer.opacity) + '%'} disabled={locked}
            change={value => editor.previewLayer(layer.id, '图层不透明度', current => current.opacity === value / 100 ? current : { ...current, opacity: value / 100 })}
            commit={() => editor.commitPreview()} />
        </div>}
        <LayerTree layers={snapshot.doc.layers} selected={snapshot.selectedId} editor={editor} select={selectLayer} />
        <div className="layer-actions">
          <IconButton icon={ArrowUp} label="上移图层" onClick={() => moveLayer(1)}
            disabled={!location || parentLocked || location.index >= location.stack.length - 1} />
          <IconButton icon={ArrowDown} label="下移图层" onClick={() => moveLayer(-1)}
            disabled={!location || parentLocked || location.index < 1} />
          <IconButton icon={Copy} label="复制图层" onClick={duplicate} disabled={!layer || parentLocked} />
          <IconButton icon={FolderPlus} label="将所选图层编组" onClick={() => addGroup(true)}
            disabled={!location || location.clipped || parentLocked} />
          {groups.length > 0 && <PanelPopover label="移入图层组" className="icon-button" width={188} disabled={locked || busy}
            trigger={<FolderInput size={16} />}>{close => <div className="blend-options">{groups.map(item =>
              <button key={item.id} type="button" onClick={() => { close(); transferLayer(item.id); }}>{item.name}</button>)}</div>}</PanelPopover>}
          {location?.parents.length && !location.clipped ? <IconButton icon={FolderOutput} label="移出图层组"
            onClick={() => transferLayer(null)} disabled={locked} /> : null}
          <span className="layer-actions-spacer" />
          <IconButton icon={Trash2} label="删除图层" onClick={remove} disabled={!layer || locked} />
        </div>
      </section>
    </fieldset>
  </aside>;
}
