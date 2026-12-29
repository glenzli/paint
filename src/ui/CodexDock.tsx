import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUp, Brush, Check, ChevronDown, ChevronLeft, ChevronRight, FileJson2, MessageCircle, Plus, RefreshCw, RotateCcw, Scan, SlidersHorizontal, Square, SquareDashed } from 'lucide-react';
import { desktopCodex } from '../editor/codex';
import { type Rect } from '../editor/geometry';
import { type Proposal } from '../editor/proposal';
import { Action, IconButton } from './Controls';
import { PanelPopover } from './PanelPopover';
import { type useCodex } from './useCodex';

export interface ProposalReview {
  proposal: Proposal;
  kept: string[];
  version: number;
  turnId?: string;
}

interface Props {
  codex: ReturnType<typeof useCodex>;
  selection: Rect | null;
  busy: boolean;
  submitMessage: (message: string) => void;
  review: ProposalReview | null;
  changedSinceSubmission: boolean;
  toggleLayer: (id: string) => void;
  readProposal: () => void;
  acceptProposal: () => void;
  discardProposal: () => void;
}

const effortNames: Record<string, string> = {
  none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra',
};

function effortLabel(value: string | undefined) {
  return value ? effortNames[value] ?? value : '默认';
}

function CodexModelOptions({ codex, name }: { codex: Props['codex']; name: string }) {
  const [showModels, setShowModels] = useState(false);
  const level = codex.effort ? codex.efforts.indexOf(codex.effort) : -1;
  const selectedLabel = effortLabel(codex.effort);
  const refresh = <IconButton icon={RefreshCw} label="刷新模型" onClick={() => void codex.connect()} disabled={codex.connection === 'checking'} />;
  return <div className="codex-model-menu">
    {showModels ? <>
      <div className="codex-model-summary">
        <IconButton icon={ChevronLeft} label="返回思考强度" onClick={() => setShowModels(false)} />
        <h3>选择模型</h3>{refresh}
      </div>
      <div className="codex-model-choices">
        {codex.models.map(model => <button key={model.model} type="button" aria-pressed={model.model === codex.model}
          onClick={() => { codex.setModel(model.model); setShowModels(false); }}>
          <span>{model.displayName}</span>{model.model === codex.model && <Check size={14} />}
        </button>)}
      </div>
    </> : <>
      <div className="codex-model-summary">{refresh}
        <div className="codex-model-selection">
          <strong aria-label={'思考强度 ' + selectedLabel}>{selectedLabel}</strong>
          <button type="button" aria-label="更换模型" onClick={() => setShowModels(true)}>
            <span className="codex-model-name">{name}</span><ChevronRight size={13} />
          </button>
        </div>
        <IconButton icon={RotateCcw} label="恢复模型默认强度" disabled={!codex.effort || codex.effort === codex.defaultEffort}
          onClick={() => codex.setEffort(codex.defaultEffort)} />
      </div>
      {codex.efforts.length > 1 && <div className="codex-effort-track">
        <input type="range" aria-label="思考强度" aria-valuetext={selectedLabel} min={0} max={codex.efforts.length - 1}
          step={1} value={Math.max(0, level)} onChange={event => codex.setEffort(codex.efforts[event.currentTarget.valueAsNumber])} />
        <div className="codex-effort-marks" aria-hidden="true">
          {codex.efforts.map((value, index) => <span key={value} title={effortLabel(value)} data-passed={index <= level} />)}
        </div>
      </div>}
    </>}
  </div>;
}

function CodexModelMenu({ codex }: { codex: Props['codex'] }) {
  const option = codex.models.find(model => model.model === codex.model);
  if (!option) return null;
  const selectedLabel = effortLabel(codex.effort);
  return <PanelPopover label={'模型与思考强度 · ' + option.displayName + ' · ' + selectedLabel} width={276}
    className="codex-model-trigger" disabled={Boolean(codex.phase)}
    trigger={<><span className="codex-model-name">{option.displayName}</span><span className="codex-effort-label">{selectedLabel}</span><ChevronDown size={12} /></>}>
    {() => <CodexModelOptions codex={codex} name={option.displayName} />}
  </PanelPopover>;
}

export function CodexDock({ codex, selection, busy, submitMessage, review, changedSinceSubmission, toggleLayer,
  readProposal, acceptProposal, discardProposal }: Props) {
  const { draft, setDraft } = codex;
  const history = useRef<HTMLDivElement>(null);
  const canSend = !busy && !codex.phase && codex.connection === 'ready' && Boolean(codex.model && draft.trim());
  useEffect(() => {
    const panel = history.current;
    if (panel) panel.scrollTop = panel.scrollHeight;
  }, [codex.turns, codex.phase, review?.proposal]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend) return;
    submitMessage(draft.trim());
    setDraft('');
  }

  return <section className="codex-dock" aria-label="Codex 会话">
    <header className="codex-heading">
      <h2><MessageCircle size={16} strokeWidth={1.75} />会话</h2>
      <div className="inline-actions">
        <IconButton icon={FileJson2} label="打开提案文件" onClick={readProposal} disabled={busy} />
        {desktopCodex && <IconButton icon={Plus} label="新建 Codex 会话" onClick={codex.reset}
          disabled={busy || Boolean(codex.phase) || codex.turns.length === 0} />}
      </div>
    </header>
    <div ref={history} className="codex-history" role="log" aria-label="会话记录">
      {!desktopCodex ? <p className="codex-empty">在 Paint 桌面版连接本机 Codex。</p>
        : codex.connection === 'checking' || codex.connection === 'idle'
          ? <p className="codex-empty" role="status">正在连接本机 Codex…</p>
          : codex.connection === 'unavailable' ? <div className="codex-empty codex-retry">
            <p role="status">{codex.connectionError}</p><Action icon={RefreshCw} onClick={() => void codex.connect()}>重新连接</Action>
          </div> : codex.turns.length === 0 && !review
            ? <p className="codex-empty">圈选画面，然后告诉 Codex 要补哪几笔，或哪里需要调色。</p> : null}
      {codex.turns.map(turn => <article key={turn.id} className="codex-turn">
        <div className="codex-user">
          <small>{turn.scope}</small>
          <p>{turn.user}</p>
        </div>
        {turn.reply && <p className="codex-reply">{turn.reply}</p>}
        {turn.error && <p className="codex-error" role="status">{turn.error}</p>}
        {turn.review && <small className="codex-review-state">{turn.review}</small>}
      </article>)}
      {review && <section className="codex-review" aria-label="提案图层">
        <div className="section-heading"><h2>{review.proposal.name}</h2>
          <span className="secondary">{review.kept.length} / {review.proposal.layers.length}</span></div>
        {changedSinceSubmission && <p className="secondary">发送后画布有过编辑。预览已叠加在当前画布上。</p>}
        <div className="proposal-items">
          {review.proposal.layers.map(layer => {
            const Icon = layer.kind === 'raster' ? Brush : SlidersHorizontal;
            return <label key={layer.id} className="proposal-item">
              <input type="checkbox" checked={review.kept.includes(layer.id)} onChange={() => toggleLayer(layer.id)} />
              <Icon size={14} /><span title={layer.name}>{layer.name}</span>
            </label>;
          })}
        </div>
        <div className="inline-actions">
          <Action primary onClick={acceptProposal} disabled={busy || !review.kept.length}>保留所选</Action>
          <Action onClick={discardProposal} disabled={busy}>取消预览</Action>
        </div>
      </section>}
    </div>
    {desktopCodex && <form className="codex-composer" onSubmit={submit}>
      <div className="codex-scope" title="发送时附带当前画布和选区裁图">
        {selection ? <SquareDashed size={14} /> : <Scan size={14} />}
        {selection ? '画布 + 选区 · ' + selection.width + ' × ' + selection.height + ' px' : '当前画布'}
      </div>
      <textarea aria-label="发给 Codex" placeholder="想怎么改？" rows={2} maxLength={5000} value={draft}
        onChange={event => setDraft(event.currentTarget.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      {codex.phase && <p className="codex-working" role="status"><span aria-hidden="true" />{codex.phase}</p>}
      <div className="codex-composer-actions">
        <CodexModelMenu codex={codex} />
        {codex.phase
          ? <IconButton icon={Square} className="codex-send" label="停止 Codex" onClick={codex.stop} disabled={codex.phase === '正在停止…'} />
          : <button className="icon-button codex-send" type="submit" aria-label="发送给 Codex" title="发送给 Codex" disabled={!canSend}>
            <ArrowUp size={18} strokeWidth={2} />
          </button>}
      </div>
    </form>}
  </section>;
}
