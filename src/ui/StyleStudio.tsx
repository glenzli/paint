import { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, ImagePlus, Layers3, RefreshCw, Trash2, WandSparkles, X } from 'lucide-react';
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

const defaultOptions: Omit<StyleTransferOptions, 'preserveLines'> = { strength: 'balanced', preserveColors: false, note: '' };
const categories = ['全部', '中国画', '绘画媒材', '动画与漫画', '抽象与设计', '我的画风'];

interface Props {
  codex: ReturnType<typeof useCodex>;
  studio: Studio;
  selection: Rect | null;
  documentName?: string;
  busy: boolean;
  transfer: (profile: StyleProfile, options: StyleTransferOptions) => Promise<string>;
  review: (plan: string) => void;
  remotePhase?: string;
  stopTransfer: () => void;
}

function ProfileCard({ profile, selected, choose }: { profile: StyleProfile; selected: boolean; choose: () => void }) {
  const preview = profile.preview;
  return <button className="style-card" type="button" aria-pressed={selected} onClick={choose} title={profile.material ?? profile.name}>
    <span className="style-card-image" aria-hidden="true" style={preview && {
      backgroundImage: `url(${preview.url})`, backgroundPosition: `${preview.column * 50}% ${preview.row * 50}%`,
    }}>
      {!preview && profile.sample && <StyleImage image={profile.sample} alt="" />}
    </span>
    <strong>{profile.name}</strong>
  </button>;
}

export function StyleStudio({ codex, studio, selection, documentName, busy, transfer, review, remotePhase, stopTransfer }: Props) {
  const [mode, setMode] = useState<'apply' | 'fit'>('apply');
  const [profileId, setProfileId] = useState('watercolor');
  const [category, setCategory] = useState('全部');
  const [removeId, setRemoveId] = useState('');
  const [settings, setSettings] = useState(defaultOptions);
  const [preserveLines, setPreserveLines] = useState<Record<string, boolean>>({});
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState('');
  const [planId, setPlanId] = useState('');
  const profile = studio.profiles.find(item => item.id === profileId) ?? builtinStyles.find(item => item.id === profileId) ?? builtinStyles[0];
  const options: StyleTransferOptions = { ...settings, preserveLines: preserveLines[profile.id] ?? profile.preserveLinesByDefault ?? true };
  const profiles = [...builtinStyles, ...studio.profiles];
  const shown = category === '全部' ? profiles : profiles.filter(item => (item.category ?? '我的画风') === category);
  const canGenerate = !running && !codex.phase && codex.connection === 'ready' && Boolean(codex.model);
  const phase = codex.phase || (running ? remotePhase || '正在准备画风候选…' : '');
  const custom = studio.profiles.some(item => item.id === profile.id);

  async function apply() {
    if (!canGenerate || busy) return;
    setRunning(true);
    setFailure('');
    setPlanId('');
    try {
      setPlanId(await transfer(profile, options));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  }

  return <section className="style-studio" aria-label="画风工作室">
    <header className="style-header">
      <div className="style-modes" role="group" aria-label="画风操作">
        <button className="button" type="button" aria-pressed={mode === 'apply'} onClick={() => setMode('apply')}>转画风</button>
        <button className="button" type="button" aria-pressed={mode === 'fit'} onClick={() => setMode('fit')}>拟合画风</button>
      </div>
      <CodexModelMenu codex={codex} />
    </header>
    {!desktopCodex ? <p className="style-notice secondary">在 Paint 桌面版生成画风候选。</p>
      : codex.connection === 'unavailable' ? <div className="style-notice inline-actions"><p role="status">{codex.connectionError}</p>
        <Action icon={RefreshCw} onClick={() => void codex.connect()}>重新连接</Action></div>
        : codex.connection !== 'ready' && <p className="style-notice secondary" role="status">正在连接本机执行器…</p>}
    {studio.status === 'failed' && <div className="style-notice inline-actions"><p role="status">{studio.error}</p><Action onClick={studio.retry}>重载画风库</Action></div>}
    {mode === 'fit' ? <div className="style-fit-layout"><FitPanel studio={studio} canGenerate={canGenerate && !remotePhase} saveAndApply={saved => {
        setProfileId(saved.id);
        setCategory('我的画风');
        setMode('apply');
      }} /></div> : <div className="style-apply-layout">
        <section className="style-library" aria-label="画风库">
          <div className="style-categories" role="group" aria-label="画风分类">
            {categories.map(item => <button className="button" key={item} type="button" aria-pressed={category === item} onClick={() => setCategory(item)}>{item}</button>)}
          </div>
          {shown.length > 0 ? <div className="style-gallery">
            {shown.map(item => <ProfileCard key={item.id} profile={item} selected={profile.id === item.id} choose={() => {
              setProfileId(item.id);
              setRemoveId('');
            }} />)}
          </div> : <div className="style-notice"><Action onClick={() => setMode('fit')}>拟合第一套画风</Action></div>}
        </section>
        <section className="inspector-block style-apply" aria-label="转画风参数">
          <div className="style-selected"><h2>{profile.name}</h2>{profile.material && <p className="secondary">{profile.material}</p>}</div>
          {custom && (removeId === profile.id ? <div className="inline-actions">
            <Action onClick={() => void studio.remove(profile.id).then(() => setRemoveId(''))} disabled={studio.working}>确认移除画风</Action>
            <Action onClick={() => setRemoveId('')}>取消</Action>
          </div> : <Action icon={Trash2} onClick={() => setRemoveId(profile.id)} disabled={studio.working}>移除画风</Action>)}
          <label>画风强度<select value={options.strength} onChange={event => setSettings({ ...settings, strength: event.currentTarget.value as StyleStrength })}>
            {Object.entries(styleStrengths).map(([key, value]) => <option key={key} value={key}>{value.label}</option>)}
          </select></label>
          <label className="style-check"><input type="checkbox" checked={options.preserveLines}
            onChange={event => setPreserveLines({ ...preserveLines, [profile.id]: event.currentTarget.checked })} />保留手绘线条与细节</label>
          {profile.preserveLinesByDefault === false && !options.preserveLines &&
            <p className="secondary">允许夸张表情和角色比例，保留角色辨识度、动作和构图。</p>}
          <label className="style-check"><input type="checkbox" checked={options.preserveColors}
            onChange={event => setSettings({ ...settings, preserveColors: event.currentTarget.checked })} />保留主体原色</label>
          <label>本次要求<textarea rows={2} maxLength={900} value={options.note} placeholder="可选，例如只改变羽毛的笔触"
            onChange={event => setSettings({ ...settings, note: event.currentTarget.value })} /></label>
          <dl className="style-target">
            {documentName && <div><dt>画布</dt><dd title={documentName}>{documentName}</dd></div>}
            <div><dt>范围</dt><dd>{selection ? `选区 · ${Math.round(selection.width)} × ${Math.round(selection.height)} px` : '整幅画布'}</dd></div>
            <div><dt>输出</dt><dd>采纳后新建顶层图层</dd></div>
          </dl>
          <Action primary icon={WandSparkles} onClick={() => void apply()} disabled={!canGenerate || busy}>生成画风候选</Action>
          {planId && <Action icon={Layers3} onClick={() => review(planId)}>回到画布预览</Action>}
          {failure && <p className="codex-error" role="status">{failure}</p>}
        </section>
      </div>}
    {studio.status !== 'failed' && studio.error && <p role="status" className="style-notice codex-error">{studio.error}</p>}
    {phase && <footer className="style-progress"><span role="status">{phase}</span><Action onClick={running ? stopTransfer : codex.stop}>停止</Action></footer>}
  </section>;
}
