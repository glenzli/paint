import { useState } from 'react';
import { Blend, Crosshair, Minus, Plus } from 'lucide-react';
import { setLayerFill, type RasterLayer } from '../editor/document';
import { fillModes, maxFillStops, type FillMode, type FillStop, type LayerFill } from '../editor/fill';
import { type EditorStore } from '../editor/store';
import { Action, IconButton, Range } from './Controls';
import { PanelPopover } from './PanelPopover';

export function FillPicker({ add, disabled }: { add: (mode: FillMode) => void; disabled: boolean }) {
  return <PanelPopover label="新建填充图层" className="icon-button" width={168} disabled={disabled} trigger={<Blend size={17} />}>
    {close => <div className="blend-options">{fillModes.map(({ id, label }) =>
      <button key={id} type="button" onClick={() => { close(); add(id); }}>{label}</button>)}</div>}
  </PanelPopover>;
}

function interpolate(a: FillStop, b: FillStop): FillStop {
  const opacity = (a.opacity + b.opacity) / 2;
  const weight = opacity ? b.opacity / (2 * opacity) : .5;
  const color = '#' + [1, 3, 5].map(offset => {
    const first = Number.parseInt(a.color.slice(offset, offset + 2), 16);
    const second = Number.parseInt(b.color.slice(offset, offset + 2), 16);
    return Math.round(first + (second - first) * weight).toString(16).padStart(2, '0');
  }).join('');
  return { position: (a.position + b.position) / 2, color, opacity };
}

export function FillInspector({ layer, fill, editor, drawLine, canDraw }: {
  layer: RasterLayer; fill: LayerFill; editor: EditorStore; drawLine: () => void; canDraw: boolean;
}) {
  const [active, setActive] = useState(0);
  const gradient = fill.mode !== 'solid';
  const index = gradient ? Math.min(active, fill.stops.length - 1) : 0;
  const stop = fill.stops[index];
  const movable = index > 0 && index < fill.stops.length - 1;
  const disabled = layer.locked;
  const label = '修改填充参数';
  function edit(next: LayerFill) {
    editor.editLayer(layer.id, label, current => setLayerFill(current, next));
  }
  function preview(patch: Partial<FillStop>) {
    const stops = fill.stops.map((stop, i) => i === index ? { ...stop, ...patch } : stop);
    editor.previewLayer(layer.id, label, current => setLayerFill(current, { ...fill, stops }));
  }
  function addStop() {
    let gap = 0, at = 1;
    for (let index = 1; index < fill.stops.length; index++) {
      const span = fill.stops[index].position - fill.stops[index - 1].position;
      if (span > gap) { gap = span; at = index; }
    }
    const stops = [...fill.stops];
    stops.splice(at, 0, interpolate(stops[at - 1], stops[at]));
    edit({ ...fill, stops });
    setActive(at);
  }
  function removeStop() {
    edit({ ...fill, stops: fill.stops.filter((_, i) => i !== index) });
    setActive(index - 1);
  }
  const commit = () => editor.commitPreview();
  const previewStops = fill.stops.map(stop => `${stop.color}${Math.round(stop.opacity * 255).toString(16).padStart(2, '0')} ${stop.position * 100}%`);
  const min = movable ? fill.stops[index - 1].position : 0;
  const max = movable ? fill.stops[index + 1].position : 1;
  const gap = Math.min(.001, (max - min) / 4);

  return <section className="inspector-block">
    <label className="layer-blend">填充方式<select aria-label="填充方式" value={fill.mode} disabled={disabled} onChange={event => {
      const mode = fillModes.find(option => option.id === event.currentTarget.value)?.id;
      if (mode && mode !== fill.mode) edit({ ...fill, mode });
    }}>{fillModes.map(mode => <option key={mode.id} value={mode.id}>{mode.label}</option>)}</select></label>
    {gradient && <>
      <div className="fill-ramp checker"><span style={{ backgroundImage: `linear-gradient(to right, ${previewStops.join(', ')})` }} /></div>
      <div className="fill-stop-list" role="group" aria-label="渐变色标">
        {fill.stops.map(({ color, position }, item) => <button key={item} type="button" aria-label={'色标 ' + (item + 1)}
          aria-pressed={item === index} title={Math.round(position * 100) + '%'} onClick={() => { commit(); setActive(item); }}>
          <span style={{ backgroundColor: color }} />
        </button>)}
        <IconButton icon={Plus} label="添加色标" disabled={disabled || fill.stops.length >= maxFillStops} onClick={addStop} />
        <IconButton icon={Minus} label="删除色标" disabled={disabled || !movable} onClick={removeStop} />
      </div>
    </>}
    <label className="adjustment-swatch">{gradient ? '色标颜色' : '填充颜色'}
      <input aria-label={gradient ? '色标颜色' : '填充颜色'} type="color" value={stop.color} disabled={disabled}
        onChange={event => preview({ color: event.currentTarget.value })} onBlur={commit} />
    </label>
    <Range label={gradient ? '色标不透明度' : '填充不透明度'} value={Math.round(stop.opacity * 100)} min={0} max={100}
      display={Math.round(stop.opacity * 100) + '%'} disabled={disabled} change={value => preview({ opacity: value / 100 })} commit={commit} />
    {gradient && movable && <Range label="色标位置" value={stop.position * 100} min={(min + gap) * 100} max={(max - gap) * 100} step={.1}
      display={Number((stop.position * 100).toFixed(1)) + '%'} disabled={disabled} change={value => preview({ position: value / 100 })} commit={commit} />}
    {gradient && <Action icon={Crosshair} disabled={!canDraw} onClick={drawLine}>在画布调整渐变</Action>}
  </section>;
}
