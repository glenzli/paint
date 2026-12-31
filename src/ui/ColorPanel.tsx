import { estimateInk, labD50, rgbFromHex, type ColorProof, type PrintSetup } from '../editor/color';
import { type RGB16 } from '../editor/wide-color';
import { Action } from './Controls';
import { PanelPopover } from './PanelPopover';

interface Props {
  color: string;
  p3Color?: RGB16;
  setup: PrintSetup;
  proof?: ColorProof;
  showing: boolean;
  wide: boolean;
  desktop: boolean;
  disabled: boolean;
  busy: boolean;
  chooseProfile: () => void;
  openWide: () => void;
  promote: () => void;
  configure: (setup: PrintSetup) => void;
  toggle: () => void;
}

export function ColorPanel({ color, p3Color, setup, proof, showing, wide, desktop, disabled, busy, chooseProfile, openWide, promote, configure, toggle }: Props) {
  const swatch = wide && p3Color ? `color(display-p3 ${p3Color.map(value => value / 65535).join(' ')})` : color;
  return <PanelPopover label="色彩与印刷打样" title={showing ? '正在软打样' : '色彩与印刷打样'}
    className={showing ? 'button color-trigger proof-active' : 'icon-button color-trigger'} width={300} disabled={disabled}
    trigger={<><span className="toolbar-swatch" aria-hidden="true" style={{ background: swatch }} />{showing && 'CMYK 打样'}</>}>
    {() => <ColorControls color={color} p3Color={p3Color} setup={setup} proof={proof} showing={showing} wide={wide} desktop={desktop} busy={busy}
      chooseProfile={chooseProfile} openWide={openWide} promote={promote} configure={configure} toggle={toggle} />}
  </PanelPopover>;
}

function ColorControls({ color, p3Color, setup, proof, showing, wide, desktop, busy, chooseProfile, openWide, promote, configure, toggle }: Omit<Props, 'disabled'>) {
  const rgb = wide && p3Color ? [p3Color[0] / 257, p3Color[1] / 257, p3Color[2] / 257] as const : rgbFromHex(color);
  const lab = labD50(rgb, wide).map(value => (Math.round(value * 10) / 10).toFixed(1));
  const ink = proof && estimateInk(proof, rgb);
  return <div className="color-panel">
    <div className="section-heading"><h2>色彩</h2><span className="secondary">{wide ? 'Display P3 · 16 位' : 'sRGB · 8 位'}</span></div>
    <div className="color-readings" aria-label="当前笔刷色值">
      <span className="color-swatch" aria-hidden="true" style={{ background: wide ? `color(display-p3 ${rgb.map(value => value / 255).join(' ')})` : color }} />
      <dl>
        <div><dt>RGB</dt><dd>{(wide ? p3Color ?? rgb.map(value => value * 257) : rgb).join(' / ')}</dd></div>
        <div><dt>Lab D50</dt><dd>{lab.join(' / ')}</dd></div>
        {ink && <div><dt>CMYK 估算</dt><dd>{ink.map(channel => channel + '%').join(' / ')}</dd></div>}
      </dl>
    </div>
    {desktop && <div className="inline-actions">
      <Action disabled={busy} onClick={openWide}>以 P3 16 位打开图片</Action>
      {!wide && <Action disabled={busy} onClick={promote}>将工程转换为 P3 16 位</Action>}
    </div>}
    {desktop && <fieldset className="print-controls" disabled={busy}>
      <legend>印刷软打样</legend>
      <p className="print-profile" title={proof?.name ?? setup.profile?.name}>{proof?.name ?? setup.profile?.name ?? '系统通用 CMYK'}</p>
      <div className="inline-actions">
        <Action onClick={chooseProfile}>选择 ICC</Action>
        {setup.profile && <Action onClick={() => configure({ ...setup, profile: null })}>使用系统配置档</Action>}
      </div>
      <label className="print-intent">色彩转换<select aria-label="印刷呈色意图" value={setup.intent}
        onChange={event => configure({ ...setup, intent: event.currentTarget.value === 'perceptual' ? 'perceptual' : 'relative' })}>
        <option value="relative">相对比色</option><option value="perceptual">感知</option>
      </select></label>
      <label className="simulate-paper"><input type="checkbox" checked={setup.paper}
        onChange={event => configure({ ...setup, paper: event.currentTarget.checked })} />模拟纸白</label>
      <Action primary={showing} onClick={toggle}>{showing ? '返回工作画布' : '开启软打样'}</Action>
    </fieldset>}
  </div>;
}
