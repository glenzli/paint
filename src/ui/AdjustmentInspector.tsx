import { useState } from 'react';
import { FolderOpen, RotateCcw, SlidersHorizontal, SquareDashed } from 'lucide-react';
import { adjustmentGroups, adjustmentLabel, adjustmentSpec, newAdjustmentEffect, type AdjustmentField, type AdjustmentType, type NumericEffect } from '../editor/adjustments';
import { curveChannels, type CurveChannel } from '../editor/curves';
import { type AdjustmentLayer } from '../editor/document';
import { type Rect } from '../editor/geometry';
import { type EditorStore } from '../editor/store';
import { Action, IconButton, Range } from './Controls';
import { CurveEditor } from './CurveEditor';
import { PanelPopover } from './PanelPopover';

const curveLabels: Record<CurveChannel, [string, string]> = {
  rgb: ['RGB', ''], red: ['红', '#cd5555'], green: ['绿', '#4a9c63'], blue: ['蓝', '#5583ce'],
};

export function AdjustmentPicker({ add, disabled }: { add: (type: AdjustmentType) => void; disabled: boolean }) {
  return <PanelPopover label="新建调整图层" className="icon-button" width={232} disabled={disabled}
    trigger={<SlidersHorizontal size={17} strokeWidth={1.75} />}>
    {close => <div className="adjustment-options">
      {adjustmentGroups.map(group => <section key={group.label}>
        <h3>{group.label}</h3>
        {group.types.map(type => <button key={type} type="button" onClick={() => { close(); add(type); }}>
          {adjustmentLabel(type)}
        </button>)}
      </section>)}
    </div>}
  </PanelPopover>;
}

function limits(effect: NumericEffect, field: AdjustmentField): [number, number] {
  const { key, min, max } = field;
  if ((effect.type === 'levels' || effect.type === 'tone') && key.endsWith('black')) {
    return [min, effect.values[key.slice(0, -5) + 'white'] - 1];
  }
  if ((effect.type === 'levels' || effect.type === 'tone') && key.endsWith('white')) {
    return [effect.values[key.slice(0, -5) + 'black'] + 1, max];
  }
  return [min, max];
}

function Field({ field, effect, disabled, change, commit }: {
  field: AdjustmentField; effect: NumericEffect; disabled: boolean; change: (value: number) => void; commit: () => void;
}) {
  const value = effect.values[field.key];
  if (field.format === 'toggle') {
    return <label className="adjustment-switch"><input type="checkbox" checked={Boolean(value)} disabled={disabled}
      onChange={event => { change(event.currentTarget.checked ? 1 : 0); commit(); }} />{field.label}</label>;
  }
  if (field.format === 'color') {
    return <label className="adjustment-swatch">{field.label}<input type="color" value={'#' + value.toString(16).padStart(6, '0')}
      disabled={disabled} onChange={event => change(parseInt(event.currentTarget.value.slice(1), 16))} onBlur={commit} /></label>;
  }
  const [min, max] = limits(effect, field);
  const display = field.format === 'percent' ? Math.round(value * 100) + '%'
    : field.format === 'ev' ? value.toFixed(2) + ' EV'
      : field.format === 'angle' ? value + '°' : field.step < 1 ? value.toFixed(2) : String(value);
  return <Range label={field.label} value={value} min={min} max={max} step={field.step} display={display}
    change={change} commit={commit} disabled={disabled} />;
}

export function AdjustmentInspector({ layer, editor, selection, autoLevels, importLookup }: {
  layer: AdjustmentLayer; editor: EditorStore; selection: Rect | null; autoLevels: () => void; importLookup: () => void;
}) {
  const [group, setGroup] = useState(0);
  const [channel, setChannel] = useState<CurveChannel>('rgb');
  const { effect } = layer;
  const title = adjustmentLabel(effect.type);
  const commit = () => editor.commitPreview();
  const preview = (update: (current: AdjustmentLayer) => AdjustmentLayer) => editor.previewLayer(
    layer.id, '修改调整图层', current => current.kind === 'adjustment' ? update(current) : current);
  const inspectField = (param: AdjustmentField, numeric: NumericEffect) => <Field key={param.key} field={param}
    effect={numeric} disabled={layer.locked} commit={commit} change={value => preview(current =>
      current.effect.type === 'curves' || current.effect.type === 'colorLookup' || current.effect.values[param.key] === value
        ? current : { ...current, effect: { ...current.effect, values: { ...current.effect.values, [param.key]: value } } })} />;
  const spec = effect.type === 'curves' || effect.type === 'colorLookup' ? null : adjustmentSpec(effect.type);
  return <>
    <section className="inspector-block adjustment-controls">
      <div className="section-heading"><h2>{title}</h2>
        <div className="inline-actions">
          {(effect.type === 'levels' || effect.type === 'tone') &&
            <button className="text-button" onClick={autoLevels} disabled={layer.locked}>自动 RGB</button>}
          {effect.type !== 'invert' && <IconButton icon={RotateCcw} label="重置调整参数" disabled={layer.locked}
            onClick={() => editor.editLayer(layer.id, '重置调整参数', value => value.kind === 'adjustment'
              ? { ...value, effect: value.effect.type === 'colorLookup' ? { ...value.effect, strength: 1 } : newAdjustmentEffect(value.effect.type) } : value)} />}
        </div>
      </div>
      {effect.type === 'curves' ? <>
        <div className="curve-channels" role="group" aria-label="曲线通道">
          {curveChannels.map(key => <button key={key} type="button" aria-pressed={key === channel} onClick={() => setChannel(key)}>{curveLabels[key][0]}</button>)}
        </div>
        <CurveEditor key={channel} points={effect.curves[channel]} label={curveLabels[channel][0]} color={curveLabels[channel][1]}
          disabled={layer.locked} commit={commit} cancel={() => editor.cancelPreview()} change={points => preview(current =>
            current.effect.type === 'curves' ? { ...current, effect: { ...current.effect, curves: { ...current.effect.curves, [channel]: points } } } : current)} />
      </> : effect.type === 'colorLookup' ? <>
        {effect.cube && <p className="lookup-name" title={effect.cube.name}>{effect.cube.name} · {effect.cube.size}³</p>}
        <div className="inline-actions"><Action icon={FolderOpen} onClick={importLookup} disabled={layer.locked}>载入 .cube</Action></div>
        {effect.cube && <Range label="强度" value={effect.strength} min={0} max={1} step={.01} display={Math.round(effect.strength * 100) + '%'}
          disabled={layer.locked} commit={commit} change={strength => preview(current => current.effect.type === 'colorLookup'
            ? { ...current, effect: { ...current.effect, strength } } : current)} />}
      </> : <>
        {spec?.fields.map(param => inspectField(param, effect))}
        {spec?.groups && <>
          <label className="adjustment-group">{spec.groupLabel}<select value={group}
            onChange={event => setGroup(Number(event.currentTarget.value))}>
            {spec.groups.map((option, index) => <option key={option.label} value={index}>{option.label}</option>)}
          </select></label>
          {spec.groups[group]?.fields.map(param => inspectField(param, effect))}
        </>}
      </>}
    </section>
    <section className="inspector-block">
      <div className="section-heading"><h2>调整蒙版</h2><span className="secondary">{layer.mask ? '矩形区域' : '整个画布'}</span></div>
      {layer.mask && <Range label="羽化" min={0} max={500} value={layer.feather} display={layer.feather + ' px'}
        change={value => preview(current => ({ ...current, feather: value }))} commit={commit} disabled={layer.locked} />}
      <div className="inline-actions">
        <Action icon={SquareDashed} onClick={() => {
          if (selection) editor.editLayer(layer.id, '按选区设置蒙版', value => value.kind === 'adjustment'
            ? { ...value, mask: selection, feather: Math.min(value.feather, Math.floor(Math.min(selection.width, selection.height) / 2)) } : value);
        }} disabled={!selection || layer.locked}>使用选区</Action>
        <button className="text-button" disabled={!layer.mask || layer.locked} onClick={() =>
          editor.editLayer(layer.id, '清除调整蒙版', value => value.kind === 'adjustment' ? { ...value, mask: null, feather: 0 } : value)}>清除</button>
      </div>
    </section>
  </>;
}
