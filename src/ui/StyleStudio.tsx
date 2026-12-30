import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeftRight, ImagePlus, Palette, RefreshCw, Trash2, WandSparkles, X } from 'lucide-react';
import { desktopCodex } from '../editor/codex';
import { type Rect } from '../editor/geometry';
import { builtinStyles, MAX_STYLE_REFERENCES, MAX_STYLE_TRIALS, styleImage, styleStrengths,
  type CompletedStyleTrial, type StyleProfile, type StyleStrength, type StyleTrial } from '../editor/style-library';
import { type StyleTransferOptions } from '../editor/style-transfer';
import { CodexModelMenu } from './CodexDock';
import { Action, IconButton } from './Controls';
import { type useCodex } from './useCodex';
import { type useStyleStudio } from './useStyleStudio';

type Studio = ReturnType<typeof useStyleStudio>;

function StyleImage({ image, alt }: { image: ArrayBuffer; alt: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const source = URL.createObjectURL(styleImage(image));
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [image]);
  return url ? <img src={url} alt={alt} draggable={false} /> : null;
}

function CompareSamples({ current, comparison, close }: { current: CompletedStyleTrial; comparison?: CompletedStyleTrial; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="style-comparison" aria-label="比较画风样张" onClose={close} onKeyDown={event => event.stopPropagation()}>
    <div className="section-heading"><h2>比较画风样张</h2><IconButton icon={X} label="关闭样张比较" onClick={close} /></div>
    <div className="style-sample-pair">
      <figure><StyleImage image={current.sample} alt="当前样张" /><figcaption>当前样张</figcaption></figure>
      {comparison && <figure><StyleImage image={comparison.sample} alt="对照样张" /><figcaption>对照样张</figcaption></figure>}
    </div>
  </dialog>;
}

function trialLabel(trial: StyleTrial, count: number, index: number, activeId: string) {
  const statuses = { complete: '已完成', running: trial.id === activeId ? '生成中' : '上次中断', cancelled: '已停止', failed: '失败' };
  return `第 ${count - index} 轮 · ${trial.draft.name.trim() || '试画'} · ${statuses[trial.state]}`;
}

function FitPanel({ studio, canGenerate, saveAndApply }: { studio: Studio; canGenerate: boolean; saveAndApply: (profile: StyleProfile) => void }) {
  const { draft, setDraft, trials, activeId, working } = studio;
  const [selectedId, setSelectedId] = useState('');
  const [compareId, setCompareId] = useState('');
  const [saveName, setSaveName] = useState('');
  const [zoom, setZoom] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const selected = trials.find(item => item.id === selectedId) ?? trials[0];
  const comparison = trials.find((item): item is CompletedStyleTrial => item.id === compareId && item.id !== selected?.id && item.state === 'complete');
  const editable = studio.status === 'ready' && !working;

  async function generate(retry?: StyleTrial) {
    const previous = selected?.state === 'complete' ? selected : trials.find(item => item.state === 'complete');
    const result = await studio.trial(retry?.draft);
    if (!result) return;
    setSelectedId(result.id);
    setCompareId(previous?.id ?? '');
    setSaveName(result.draft.name);
  }

  async function save() {
    if (selected?.state !== 'complete') return;
    const profile = await studio.save(selected, saveName || selected.draft.name);
    if (profile) saveAndApply(profile);
  }

  return <>
    <section className="inspector-block style-fit">
      <label>画风名称<input value={draft.name} maxLength={60} disabled={!editable} placeholder="例如 纸上薄彩"
        onChange={event => setDraft({ ...draft, name: event.currentTarget.value })} /></label>
      <label>画风描述<textarea value={draft.direction} maxLength={2000} rows={3} disabled={!editable}
        placeholder="媒材、线条、配色、光线或质感，也可以先添加参考图"
        onChange={event => setDraft({ ...draft, direction: event.currentTarget.value })} /></label>
      <div className="section-heading"><h2>参考图</h2><span className="secondary">{draft.references.length} / {MAX_STYLE_REFERENCES}</span></div>
      {draft.references.length > 0 && <div className="style-reference-list">
        {draft.references.map(reference => <figure key={reference.id} className="style-reference">
          <StyleImage image={reference.image} alt={reference.name} />
          <IconButton icon={X} label={`移除参考图 ${reference.name}`} disabled={!editable}
            onClick={() => setDraft({ ...draft, references: draft.references.filter(item => item.id !== reference.id) })} />
        </figure>)}
      </div>}
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/avif,image/tiff,image/bmp" multiple hidden
        aria-label="选择画风参考图" onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length) void studio.addReferences(files);
        }} />
      <Action icon={ImagePlus} onClick={() => input.current?.click()} disabled={!editable || draft.references.length >= MAX_STYLE_REFERENCES}>添加参考图</Action>
      {trials.length > 0 && <label>下一轮反馈<textarea value={draft.feedback} rows={2} maxLength={900} disabled={!editable}
        placeholder="例如 纸纹再轻一点，保留深色墨线"
        onChange={event => setDraft({ ...draft, feedback: event.currentTarget.value })} /></label>}
      <Action icon={WandSparkles} primary onClick={() => void generate()} disabled={!editable || !canGenerate || (!draft.direction.trim() && !draft.references.length)}>
        {trials.length ? '生成下一轮样张' : '生成样张'}
      </Action>
      <p className="secondary">每轮用同一场景试画。参考图只用于画风，保留最近 {MAX_STYLE_TRIALS} 轮。</p>
    </section>
    {selected && <section className="inspector-block style-trials" aria-label="试画记录">
      <label>试画记录<select value={selected.id} onChange={event => {
        const value = event.currentTarget.value;
        setSelectedId(value);
        setSaveName(trials.find(item => item.id === value)?.draft.name ?? '');
      }}>
        {trials.map((item, index) => <option key={item.id} value={item.id}>{trialLabel(item, trials.length, index, activeId)}</option>)}
      </select></label>
      {selected.state === 'complete' ? <>
        <label>对照样张<select value={comparison?.id ?? ''} onChange={event => setCompareId(event.currentTarget.value)}>
          <option value="">单张查看</option>
          {trials.map((item, index) => item.id !== selected.id && item.state === 'complete' &&
            <option key={item.id} value={item.id}>{trialLabel(item, trials.length, index, activeId)}</option>)}
        </select></label>
        <div className="style-sample-pair">
          <figure><StyleImage image={selected.sample} alt="当前样张" /><figcaption>当前</figcaption></figure>
          {comparison && <figure><StyleImage image={comparison.sample} alt="对照样张" /><figcaption>对照</figcaption></figure>}
        </div>
        <div className="inline-actions">
          <Action icon={ArrowLeftRight} onClick={() => setZoom(true)}>放大比较</Action>
          <Action onClick={() => studio.useTrial(selected)} disabled={!editable}>从这轮继续</Action>
        </div>
        <details><summary>本轮画风描述</summary><p className="style-recipe">{selected.recipe}</p></details>
        <label>保存画风名称<input value={saveName} placeholder={selected.draft.name || '给这套画风命名'} maxLength={60} disabled={!editable}
          onChange={event => setSaveName(event.currentTarget.value)} /></label>
        <Action primary onClick={() => void save()} disabled={!editable || !(saveName || selected.draft.name).trim()}>保存这轮画风</Action>
        {zoom && <CompareSamples current={selected} comparison={comparison} close={() => setZoom(false)} />}
      </> : selected.id === activeId ? <p className="secondary" role="status">正在生成这轮样张…</p> : <>
        <p role="status" className="secondary">{selected.state === 'running' ? '上次试画中断。参考图和原参数已保留。' : selected.error}</p>
        <Action icon={RefreshCw} onClick={() => void generate(selected)} disabled={!editable || !canGenerate}>按原参数重试</Action>
      </>}
    </section>}
  </>;
}

const defaultOptions: StyleTransferOptions = { strength: 'balanced', preserveLines: true, preserveColors: false, note: '' };

interface Props {
  codex: ReturnType<typeof useCodex>;
  studio: Studio;
  selection: Rect | null;
  busy: boolean;
  proposalPanel: ReactNode;
  transfer: (profile: StyleProfile, options: StyleTransferOptions) => Promise<void>;
}

export function StyleStudio({ codex, studio, selection, busy, proposalPanel, transfer }: Props) {
  const [mode, setMode] = useState<'apply' | 'fit'>('apply');
  const [profileId, setProfileId] = useState(builtinStyles[0].id);
  const [removeId, setRemoveId] = useState('');
  const [options, setOptions] = useState(defaultOptions);
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState('');
  const review = useRef<HTMLDivElement>(null);
  const profile = studio.profiles.find(item => item.id === profileId) ?? builtinStyles.find(item => item.id === profileId) ?? builtinStyles[0];
  const canGenerate = !busy && !running && !codex.phase && codex.connection === 'ready' && Boolean(codex.model);
  const custom = studio.profiles.some(item => item.id === profile.id);

  async function apply() {
    if (!canGenerate) return;
    setRunning(true);
    setFailure('');
    try {
      await transfer(profile, options);
      requestAnimationFrame(() => review.current?.scrollIntoView({ block: 'nearest' }));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  }

  return <section className="style-studio" aria-label="画风工作室">
    <header className="codex-heading"><h2><Palette size={16} />画风</h2><CodexModelMenu codex={codex} /></header>
    <div className="style-modes" role="group" aria-label="画风操作">
      <button className="button" type="button" aria-pressed={mode === 'apply'} onClick={() => setMode('apply')}>转画风</button>
      <button className="button" type="button" aria-pressed={mode === 'fit'} onClick={() => setMode('fit')}>拟合画风</button>
    </div>
    <div className="style-content">
      {!desktopCodex ? <p className="codex-empty">在 Paint 桌面版使用 Codex 生成画风候选。</p>
        : codex.connection === 'unavailable' ? <div className="codex-empty codex-retry"><p role="status">{codex.connectionError}</p>
          <Action icon={RefreshCw} onClick={() => void codex.connect()}>重新连接</Action></div>
          : codex.connection !== 'ready' && <p className="codex-empty" role="status">正在连接本机 Codex…</p>}
      {studio.status === 'failed' && <div className="codex-empty codex-retry"><p role="status">{studio.error}</p><Action onClick={studio.retry}>重载画风库</Action></div>}
      {mode === 'fit' ? <FitPanel studio={studio} canGenerate={canGenerate} saveAndApply={saved => {
        setProfileId(saved.id);
        setMode('apply');
      }} /> : <>
        <section className="inspector-block style-apply">
          <label>画风预设<select value={profile.id} onChange={event => { setProfileId(event.currentTarget.value); setRemoveId(''); }}>
            <optgroup label="内置画风">{builtinStyles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</optgroup>
            {studio.profiles.length > 0 && <optgroup label="我的画风">{studio.profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</optgroup>}
          </select></label>
          {profile.sample && <figure className="style-profile-sample"><StyleImage image={profile.sample} alt={`${profile.name}的已选样张`} /></figure>}
          {custom && (removeId === profile.id ? <div className="inline-actions">
            <Action onClick={() => void studio.remove(profile.id).then(() => setRemoveId(''))} disabled={studio.working}>确认移除画风</Action>
            <Action onClick={() => setRemoveId('')}>取消</Action>
          </div> : <Action icon={Trash2} onClick={() => setRemoveId(profile.id)} disabled={studio.working}>移除画风</Action>)}
          <label>画风强度<select value={options.strength} onChange={event => setOptions({ ...options, strength: event.currentTarget.value as StyleStrength })}>
            {Object.entries(styleStrengths).map(([key, value]) => <option key={key} value={key}>{value.label}</option>)}
          </select></label>
          <label className="style-check"><input type="checkbox" checked={options.preserveLines}
            onChange={event => setOptions({ ...options, preserveLines: event.currentTarget.checked })} />保留手绘线条与细节</label>
          <label className="style-check"><input type="checkbox" checked={options.preserveColors}
            onChange={event => setOptions({ ...options, preserveColors: event.currentTarget.checked })} />保留主体原色</label>
          <label>本次要求<textarea rows={2} maxLength={900} value={options.note} placeholder="可选，例如只改变羽毛的笔触"
            onChange={event => setOptions({ ...options, note: event.currentTarget.value })} /></label>
          <div className="style-target secondary">{selection ? `当前选区 · ${Math.round(selection.width)} × ${Math.round(selection.height)} px` : '整幅画布'}</div>
          <Action primary icon={WandSparkles} onClick={() => void apply()} disabled={!canGenerate}>生成画风候选</Action>
          {failure && <p className="codex-error" role="status">{failure}</p>}
        </section>
        <div className="style-proposals" ref={review}>{proposalPanel}</div>
      </>}
      {studio.status !== 'failed' && studio.error && <p role="status" className="style-error codex-error">{studio.error}</p>}
    </div>
    {codex.phase && <footer className="style-progress"><span role="status">{codex.phase}</span><Action onClick={codex.stop}>停止</Action></footer>}
  </section>;
}
