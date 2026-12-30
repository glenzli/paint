import { Save, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { brushPreset, brushPresets, isBrushPreset, type Brush } from '../editor/brush';
import { MAX_BRUSH_NAME, MAX_SAVED_BRUSHES, type BrushPreferences } from '../editor/brush-library';
import { identityCurve } from '../editor/curves';
import { newId } from '../editor/document';
import { Action, IconButton, Range } from './Controls';
import { CurveEditor } from './CurveEditor';
import { PanelPopover } from './PanelPopover';
import { isRetouch, type Tool } from './tools';

const linear = identityCurve();

interface Props {
  preferences: BrushPreferences;
  change: (preferences: BrushPreferences) => void;
}

function SaveBrushMenu({ preferences, change, close }: Props & { close: () => void }) {
  const [name, setName] = useState('');
  const { brush, savedBrushes, selectedBrushId } = preferences;
  const selected = savedBrushes.find(item => item.id === selectedBrushId);
  const clean = name.trim();
  const duplicate = savedBrushes.some(item => item.name === clean);
  const full = savedBrushes.length >= MAX_SAVED_BRUSHES;

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!clean || duplicate || full) return;
    const id = newId();
    change({ brush, selectedBrushId: id, savedBrushes: [...savedBrushes, { id, name: clean, brush }] });
    close();
  }

  return <form className="save-brush-menu" onSubmit={create}>
    <label>名称<input aria-label="笔刷名称" value={name} maxLength={MAX_BRUSH_NAME}
      onChange={event => setName(event.currentTarget.value)} /></label>
    {duplicate && <p className="secondary" role="status">已有同名笔刷。</p>}
    {full && <p className="secondary" role="status">最多保存 {MAX_SAVED_BRUSHES} 款笔刷。</p>}
    <div className="inline-actions">
      <button className="button primary" type="submit" disabled={!clean || duplicate || full}>另存笔刷</button>
      {selected && <Action onClick={() => {
        change({ ...preferences, savedBrushes: savedBrushes.map(item => item.id === selected.id ? { ...item, brush } : item) });
        close();
      }}>更新当前笔刷</Action>}
      {selected && <IconButton icon={Trash2} label="删除当前自定义笔刷" onClick={() => {
        change({ brush, selectedBrushId: null, savedBrushes: savedBrushes.filter(item => item.id !== selected.id) });
        close();
      }} />}
    </div>
  </form>;
}

export function BrushControls({ tool, preferences, change, busy }: Props & { tool: Tool; busy: boolean }) {
  const { brush, savedBrushes, selectedBrushId } = preferences;
  const painting = tool === 'brush';
  const presets = Object.entries(brushPresets).filter(([id]) => painting || id === 'round' || id === 'soft' || id === 'pencil');
  const preset = (painting && selectedBrushId) || (presets.some(([id]) => id === brush.preset) ? brush.preset : '');
  const updateBrush = (update: Partial<Brush>) => change({ ...preferences, brush: { ...brush, ...update } });
  const smoothing = Math.round((brush.stabilization ?? 0) * 100);
  const name = tool === 'clone' ? '仿制图章' : tool === 'heal' ? '修复画笔' : painting ? '笔刷' : '橡皮擦';

  return <section className="inspector-block">
    <div className="section-heading"><h2>{name}</h2>
      <select aria-label="笔刷预设" value={preset} onChange={event => {
        const id = event.currentTarget.value;
        if (isBrushPreset(id)) change({ ...preferences, brush: brushPreset(brush, id), selectedBrushId: null });
        else {
          const saved = savedBrushes.find(item => item.id === id);
          if (saved) change({ ...preferences, brush: saved.brush, selectedBrushId: saved.id });
        }
      }}>
        {!preset && <option value="" disabled>自定义参数</option>}
        <optgroup label="内置">{presets.map(([id, item]) => <option key={id} value={id}>{item.name}</option>)}</optgroup>
        {painting && savedBrushes.length > 0 && <optgroup label="自定义">
          {savedBrushes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </optgroup>}
      </select>
    </div>
    <Range label="直径" value={brush.size} min={1} max={256} display={brush.size + ' px'} change={size => updateBrush({ size })} />
    <Range label="硬度" value={Math.round(brush.hardness * 100)} min={0} max={100} display={Math.round(brush.hardness * 100) + '%'}
      change={value => updateBrush({ hardness: value / 100 })} />
    <Range label="流量" value={Math.round(brush.opacity * 100)} min={1} max={100} display={Math.round(brush.opacity * 100) + '%'}
      change={value => updateBrush({ opacity: value / 100 })} />
    {isRetouch(tool) ? <p className="secondary">按住 Option 单击更换取样点。每一笔保存在独立修复层。</p> : <div className="brush-options">
      <label><input type="checkbox" checked={brush.pressure} onChange={event => updateBrush({ pressure: event.currentTarget.checked })} />
        {painting ? '启用笔尖压感' : '压感控制直径'}</label>
      {painting && <input type="color" aria-label="画笔颜色" value={brush.color}
        onChange={event => updateBrush({ color: event.currentTarget.value, p3Color: undefined })} />}
    </div>}
    {painting && <>
      <Range label="笔画防抖" value={smoothing} min={0} max={100} display={smoothing ? smoothing + '%' : '关'}
        change={value => updateBrush({ stabilization: value / 100 })} />
      <details className="brush-pressure">
        <summary>压感曲线</summary>
        <CurveEditor points={brush.pressureCurve ?? linear} label="压感" color="" monotonic disabled={!brush.pressure || busy}
          change={pressureCurve => updateBrush({ pressureCurve })} />
        <button type="button" className="text-button" disabled={!brush.pressure || !brush.pressureCurve}
          onClick={() => updateBrush({ pressureCurve: undefined })}>重置为线性</button>
      </details>
      <PanelPopover label="保存自定义笔刷" trigger={<><Save size={15} />保存笔刷</>} className="button brush-save-trigger" disabled={busy}>
        {close => <SaveBrushMenu preferences={preferences} change={change} close={close} />}
      </PanelPopover>
    </>}
  </section>;
}
