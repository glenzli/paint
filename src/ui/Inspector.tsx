import { type MouseEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Copy, FolderInput, FolderOutput, FolderPlus, ImagePlus, Layers3,
  MessageCircle, Plus, SlidersHorizontal, Trash2 } from 'lucide-react';
import { type AdjustmentType } from '../editor/adjustments';
import { type Layer } from '../editor/document';
import { type FillMode } from '../editor/fill';
import { type LayerLocation } from '../editor/layers';
import { type Arrange } from '../editor/layer-layout';
import { type EditorSnapshot, type EditorStore } from '../editor/store';
import { AdjustmentPicker } from './AdjustmentInspector';
import { IconButton } from './Controls';
import { FillPicker } from './FillControls';
import { LayerTree } from './LayerTree';
import { LayerArrange } from './LayerArrange';
import { PanelPopover } from './PanelPopover';

export type InspectorTab = 'edit' | 'collaboration';

interface Props {
  snapshot: EditorSnapshot;
  editor: EditorStore;
  layer: Layer | undefined;
  location: LayerLocation | null;
  selectionPreviewing: boolean;
  addRaster: () => void;
  addFill: (mode: FillMode) => void;
  addAdjustment: (type: AdjustmentType) => void;
  addGroup: (wrap?: boolean) => void;
  clipLayer: (type: AdjustmentType) => void;
  transferLayer: (groupId: string | null) => void;
  placeImage: () => void;
  assetGenerator: ReactNode;
  duplicate: () => void;
  remove: () => void;
  moveLayer: (direction: number) => void;
  canGroup: boolean;
  arrange: (action: Arrange) => void;
  message: (message: string) => void;
  propertiesOpen: boolean;
  toggleProperties: () => void;
  busy: boolean;
  rename?: { id: string };
  editObject?: (layerId: string) => void;
  useLayerMask: (layerId: string, load: boolean) => void;
  onLayerMenu: (event: MouseEvent<HTMLElement>, layerId?: string) => void;
  tab: InspectorTab;
  setTab: (tab: InspectorTab) => void;
  collaboration: ReactNode;
}

export function Inspector({ snapshot, editor, layer, location, selectionPreviewing, addRaster, addFill, addAdjustment,
  addGroup, clipLayer, transferLayer, placeImage, assetGenerator, duplicate, remove, moveLayer, propertiesOpen, toggleProperties,
  busy, rename, editObject, useLayerMask, onLayerMenu, tab, setTab, collaboration, canGroup, arrange, message }: Props) {
  const multiple = snapshot.selectedIds.length > 1;
  const parentLocked = location?.parents.some(item => item.locked) ?? false;
  const locked = parentLocked || Boolean(layer?.locked);
  const groups = location?.clipped ? [] : location?.stack.filter(item => item.kind === 'group' && !item.locked && item.id !== layer?.id) ?? [];

  return <aside className="inspector" aria-label="编辑面板">
    <div className="inspector-tabs" role="group" aria-label="面板">
      <button type="button" aria-controls="paint-layers" aria-pressed={tab === 'edit'}
        onClick={() => setTab('edit')}><Layers3 size={15} />图层</button>
      <button type="button" aria-controls="paint-ai" aria-pressed={tab === 'collaboration'}
        onClick={() => setTab('collaboration')}><MessageCircle size={15} />AI</button>
    </div>
    <fieldset id="paint-layers" className="panel-fields" hidden={tab !== 'edit'} disabled={busy || tab !== 'edit'}>
      <section className="layer-section" aria-label="图层" onContextMenu={event => {
        if (!event.defaultPrevented && !(event.target instanceof HTMLInputElement)) onLayerMenu(event);
      }}>
        <div className="dock-heading layer-toolbar" role="group" aria-label="图层操作">
          <div className="inline-actions">
            <IconButton icon={ImagePlus} label="置入图片" onClick={placeImage} />
            {assetGenerator}
            <AdjustmentPicker add={addAdjustment} disabled={busy || selectionPreviewing || tab !== 'edit'} />
            <AdjustmentPicker mode="clipped" add={clipLayer}
              disabled={multiple || busy || selectionPreviewing || tab !== 'edit' || parentLocked || !layer || layer.kind === 'adjustment'} />
            <FillPicker add={addFill} disabled={busy || selectionPreviewing || tab !== 'edit'} />
            <IconButton icon={FolderPlus} label="新建图层组" onClick={() => addGroup()} />
            <IconButton icon={Plus} label="新建像素图层" onClick={addRaster} />
          </div>
          <IconButton icon={SlidersHorizontal} label="图层属性" pressed={propertiesOpen} disabled={multiple || !layer || selectionPreviewing} onClick={toggleProperties} />
        </div>
        <LayerTree layers={snapshot.doc.layers} selected={snapshot.selectedId} selectedIds={snapshot.selectedIds} editor={editor} message={message}
          blocked={busy || selectionPreviewing || tab !== 'edit'}
          rename={rename} editObject={editObject} useLayerMask={useLayerMask} onContextMenu={onLayerMenu} />
        <div className="layer-actions">
          <IconButton icon={ArrowUp} label="上移图层" onClick={() => moveLayer(1)}
            disabled={multiple || !location || parentLocked || location.index >= location.stack.length - 1} />
          <IconButton icon={ArrowDown} label="下移图层" onClick={() => moveLayer(-1)}
            disabled={multiple || !location || parentLocked || location.index < 1} />
          <IconButton icon={Copy} label="复制图层" onClick={duplicate} disabled={multiple || !layer || parentLocked} />
          <IconButton icon={FolderPlus} label="将所选图层编组" onClick={() => addGroup(true)}
            disabled={!canGroup} />
          <LayerArrange count={snapshot.selectedIds.length} arrange={arrange} disabled={busy || selectionPreviewing || tab !== 'edit'} />
          {!multiple && groups.length > 0 && <PanelPopover label="移入图层组" className="icon-button" width={188} disabled={locked || busy || tab !== 'edit'}
            trigger={<FolderInput size={16} />}>{close => <div className="blend-options">{groups.map(item =>
              <button key={item.id} type="button" onClick={() => { close(); transferLayer(item.id); }}>{item.name}</button>)}</div>}</PanelPopover>}
          {!multiple && location?.parents.length && !location.clipped ? <IconButton icon={FolderOutput} label="移出图层组"
            onClick={() => transferLayer(null)} disabled={locked} /> : null}
          {multiple && <span className="secondary layer-selection-count" role="status">已选 {snapshot.selectedIds.length} 层</span>}
          <span className="layer-actions-spacer" />
          <IconButton icon={Trash2} label="删除图层" onClick={remove} disabled={multiple || !layer || locked} />
        </div>
      </section>
    </fieldset>
    <fieldset id="paint-ai" className="panel-fields codex-fields" hidden={tab !== 'collaboration'} disabled={busy || tab !== 'collaboration'}>
      {collaboration}
    </fieldset>
  </aside>;
}
