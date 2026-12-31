import { maxRefineDistance } from '../editor/image-selection';
import { Action, Range } from './Controls';
import { type Tool } from './tools';
import { type useImageSelection } from './useImageSelection';

export function ImageSelectionControls({ tool, controls }: { tool: Tool; controls: ReturnType<typeof useImageSelection> }) {
  const { operation, preview, error, working, color, wand, setWand, range, changeRange, refine, changeRefine, apply, cancel } = controls;
  if (operation !== 'refine' && tool !== 'wand' && tool !== 'range') return null;
  const title = operation === 'refine' ? '边缘精修' : tool === 'wand' ? '魔棒' : '色彩范围';
  const percent = (value: number) => Math.round(value * 100) + '%';
  return <section className="inspector-block image-selection-controls" aria-label={title}>
    <div className="section-heading"><h2>{title}</h2>
      {color && operation !== 'refine' && <span className="selection-sample" title={'取样颜色 ' + color}
        aria-label={'取样颜色 ' + color} style={{ backgroundColor: color }} />}
    </div>
    {operation === 'refine' ? <>
      <Range label="细节半径" value={refine.radius} min={1} max={maxRefineDistance}
        display={refine.radius + ' px'} change={radius => changeRefine({ ...refine, radius })} />
      <Range label="平滑" value={refine.smooth} min={0} max={1} step={.01}
        display={percent(refine.smooth)} change={smooth => changeRefine({ ...refine, smooth })} />
      <Range label="边缘对比度" value={refine.contrast} min={0} max={1} step={.01}
        display={percent(refine.contrast)} change={contrast => changeRefine({ ...refine, contrast })} />
      <Range label="边缘偏移" value={refine.shift} min={-maxRefineDistance} max={maxRefineDistance}
        display={(refine.shift > 0 ? '+' : '') + refine.shift + ' px'} change={shift => changeRefine({ ...refine, shift })} />
    </> : tool === 'wand' ? <>
      <Range label="魔棒容差" value={wand.tolerance} min={0} max={255} change={tolerance => setWand({ ...wand, tolerance })} />
      <label className="adjustment-switch"><input type="checkbox" checked={wand.connected}
        onChange={event => setWand({ ...wand, connected: event.currentTarget.checked })} />仅连续区域</label>
      <p className="secondary">点画布上的颜色建立选区。</p>
    </> : <>
      <Range label="色彩范围容差" value={range.tolerance} min={0} max={255} change={tolerance => changeRange({ ...range, tolerance })} />
      <Range label="颜色过渡" value={range.softness} min={0} max={128} change={softness => changeRange({ ...range, softness })} />
      {!operation && <p className="secondary">点画布取样，预览整张图中相近的颜色。</p>}
    </>}
    {error ? <p className="error-text" role="alert">{error}</p>
      : working ? <p className="secondary" role="status">正在计算选区…</p>
        : operation && preview === null ? <p className="secondary" role="status">预览范围为空。</p> : null}
    {operation && <div className="inline-actions">
      <Action primary disabled={working || preview === undefined} onClick={apply}>{operation === 'refine' ? '应用精修' : '应用选区'}</Action>
      <Action onClick={cancel}>取消预览</Action>
    </div>}
  </section>;
}
