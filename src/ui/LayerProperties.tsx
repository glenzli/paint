import { type ReactNode } from 'react';
import { Box, FlipHorizontal2, FlipVertical2, Grid2X2, Link2, Paintbrush, Pin, Scaling, SquareDashed } from 'lucide-react';
import { blendModes } from '../editor/blend';
import { layerMask, placeRasterLayer, setLayerMask, setLayerMaskFeather, type Layer } from '../editor/document';
import { placementScale } from '../editor/geometry';
import { type LayerLocation } from '../editor/layers';
import { type Mask } from '../editor/mask';
import { type EditorStore } from '../editor/store';
import { AdjustmentInspector } from './AdjustmentInspector';
import { Action, IconButton, Range } from './Controls';
import { FillInspector } from './FillControls';
import { TextInspector } from './TextInspector';
import { TransformControls } from './TransformControls';

export function LayerProperties({ layer, location, editor, selection, focusText, editingMask, autoLevels, importLookup, toggleClipping, loadMask, editMask, useSelection, generation, editObject, transform, drawFill }: {
  layer: Layer;
  location: LayerLocation | null;
  editor: EditorStore;
  selection: Mask | null;
  focusText: boolean;
  editingMask: boolean;
  autoLevels: () => void;
  importLookup: () => void;
  toggleClipping: () => void;
  loadMask: (mask: Mask) => void;
  editMask: () => void;
  useSelection: () => void;
  generation?: ReactNode;
  editObject?: () => void;
  transform: (mode: 'perspective' | 'mesh' | 'puppet') => void;
  drawFill: () => void;
}) {
  const parentLocked = location?.parents.some(parent => parent.locked) ?? false;
  const parentHidden = location?.parents.some(parent => !parent.visible) ?? false;
  const editable = parentLocked ? { ...layer, locked: true } : layer;
  const { locked } = editable;
  const adjacent = location?.stack[location.index - 1];
  const mask = layerMask(layer);
  const feather = layer.kind === 'raster' ? (layer.mask?.feather ?? 0) * placementScale(layer.placement) : mask?.feather ?? 0;

  return <>
    {generation}
    {editable.kind === 'raster' && editable.surface.fill && <FillInspector key={editable.id} layer={editable}
      fill={editable.surface.fill} editor={editor} drawLine={drawFill} canDraw={!locked && editable.visible && !parentHidden} />}
    {layer.kind === 'raster' && layer.smartObject && editObject && <section className="inspector-block">
      <div className="section-heading"><h2>智能对象</h2></div>
      <div className="inline-actions"><Action icon={Box} disabled={parentLocked} onClick={editObject}>编辑对象内容</Action></div>
    </section>}
    {editable.kind === 'adjustment' && <>
      <AdjustmentInspector key={editable.id} layer={editable} editor={editor} autoLevels={autoLevels} importLookup={importLookup} />
      {(location?.clipped || (adjacent && adjacent.kind !== 'adjustment')) && <section className="inspector-block">
        <Action icon={Link2} disabled={locked} onClick={toggleClipping}>{location?.clipped ? '解除剪贴' : '剪贴到 ' + adjacent?.name}</Action>
      </section>}
    </>}
    {editable.kind === 'text' && <TextInspector key={editable.id} layer={editable} editor={editor} focus={focusText} />}
    {editable.kind === 'group' && <section className="inspector-block">
      <div className="section-heading"><h2>图层组</h2><span className="secondary">{editable.children.length} 层</span></div>
      <label className="group-isolation">合成<select aria-label="图层组合成" value={editable.isolation} disabled={locked || Boolean(editable.clipped?.length)}
        onChange={event => {
          const isolation = event.currentTarget.value === 'auto' ? 'auto' : 'isolate';
          editor.editLayer(layer.id, '图层组合成', current => current.kind === 'group' ? { ...current, isolation } : current);
        }}><option value="isolate">隔离</option><option value="auto">穿透</option></select></label>
    </section>}
    {editable.kind === 'raster' && <section className="inspector-block">
      <div className="section-heading"><h2>变换</h2></div>
      <TransformControls key={editable.id} layer={editable} editor={editor} />
      <div className="inline-actions">
        <IconButton icon={Scaling} label="四角透视" disabled={locked || !editable.visible || parentHidden} onClick={() => transform('perspective')} />
        <IconButton icon={Grid2X2} label="网格变形" disabled={locked || !editable.visible || parentHidden} onClick={() => transform('mesh')} />
        <IconButton icon={Pin} label="操控变形" disabled={locked || !editable.visible || parentHidden} onClick={() => transform('puppet')} />
        <IconButton icon={FlipHorizontal2} label="水平翻转图层" disabled={locked}
          onClick={() => editor.editLayer(layer.id, '水平翻转图层', current => current.kind === 'raster'
            ? placeRasterLayer(current, { ...current.placement, flipX: !current.placement.flipX }) : current)} />
        <IconButton icon={FlipVertical2} label="垂直翻转图层" disabled={locked}
          onClick={() => editor.editLayer(layer.id, '垂直翻转图层', current => current.kind === 'raster'
            ? placeRasterLayer(current, { ...current.placement, flipY: !current.placement.flipY }) : current)} />
      </div>
    </section>}
    <section className="inspector-block">
      <label className="layer-blend">混合模式<select aria-label="图层混合模式" value={layer.blendMode ?? 'normal'}
        disabled={locked || (layer.kind === 'group' && layer.isolation === 'auto')} onChange={event => {
          const mode = blendModes.find(mode => mode.id === event.currentTarget.value);
          if (mode) editor.editLayer(layer.id, '图层混合模式', current => (current.blendMode ?? 'normal') === mode.id
            ? current : { ...current, blendMode: mode.id === 'normal' ? undefined : mode.id });
        }}>
        {blendModes.map(mode => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
      </select></label>
      <Range label="图层不透明度" value={Math.round(100 * layer.opacity)} min={0} max={100} display={Math.round(100 * layer.opacity) + '%'} disabled={locked}
        change={value => editor.previewLayer(layer.id, '图层不透明度', current => current.opacity === value / 100 ? current : { ...current, opacity: value / 100 })}
        commit={() => editor.commitPreview()} />
    </section>
    <section className="inspector-block">
      <div className="section-heading"><h2>图层蒙版</h2>{mask && <span className="secondary">{mask.edits?.some(edit => edit.shape.kind === 'raster')
        ? '像素蒙版' : mask.edits ? '路径选区' : '矩形区域'}</span>}</div>
      {mask && <Range label="蒙版羽化" min={0} max={500} value={Math.min(500, feather)} disabled={locked} display={Number(feather.toFixed(1)) + ' px'}
        change={value => editor.previewLayer(layer.id, '蒙版羽化', current => setLayerMaskFeather(current, value))}
        commit={() => editor.commitPreview()} />}
      {!editingMask && <div className="inline-actions mask-actions">
        <Action icon={Paintbrush} disabled={locked || !layer.visible || parentHidden} onClick={editMask}>{mask ? '编辑蒙版' : '添加蒙版'}</Action>
        {selection && <Action icon={SquareDashed} disabled={locked} onClick={useSelection}>使用选区</Action>}
        {mask && <button className="text-button" onClick={() => loadMask(mask)}>载入选区</button>}
        {mask && <button className="text-button" disabled={locked} onClick={() =>
          editor.editLayer(layer.id, '清除图层蒙版', current => setLayerMask(current, null))}>清除</button>}
      </div>}
    </section>
  </>;
}
