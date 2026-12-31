import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, FileJson2, Layers3, MessageCircle, RefreshCw, RotateCcw, Scan, Square, SquareDashed, WandSparkles } from 'lucide-react';
import { desktopCodex, type CodexMode } from '../editor/codex';
import { type Layer } from '../editor/document';
import { type Rect } from '../editor/geometry';
import { type SavedPlan } from '../editor/plans';
import { Action, IconButton } from './Controls';
import { PanelPopover } from './PanelPopover';
import { type useCodex } from './useCodex';

interface Props {
  codex: ReturnType<typeof useCodex>;
  visible: boolean;
  selection: Rect | null;
  busy: boolean;
  submitMessage: (message: string, mode: CodexMode) => void;
  reviewId?: string;
  previewing: boolean;
  plans: SavedPlan[];
  choosePlan: (id: string) => void;
  proposalPanel: ReactNode;
  readProposal: () => void;
  layers: readonly Layer[];
  selectLayer: (id: string) => void;
}

const effortNames: Record<string, string> = {
  none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra',
};

export function effortLabel(value: string | undefined) {
  return value ? effortNames[value] ?? value : '默认';
}

function CodexModelOptions({ codex, name }: { codex: Props['codex']; name?: string }) {
  const [showModels, setShowModels] = useState(!name);
  const level = codex.effort ? codex.efforts.indexOf(codex.effort) : -1;
  const selectedLabel = effortLabel(codex.effort);
  const refresh = <IconButton icon={RefreshCw} label="刷新模型" onClick={() => void codex.connect()} disabled={codex.connection === 'checking'} />;
  return <div className="codex-model-menu">
    {showModels || !name ? <>
      <div className="codex-model-summary">
        {name && <IconButton icon={ChevronLeft} label="返回思考强度" onClick={() => setShowModels(false)} />}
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

export function CodexModelMenu({ codex }: { codex: Props['codex'] }) {
  const option = codex.models.find(model => model.model === codex.model);
  if (!codex.models.length) return null;
  const selectedLabel = effortLabel(codex.effort);
  return <PanelPopover label={option ? '模型与思考强度 · ' + option.displayName + ' · ' + selectedLabel : '选择 AI 模型'} width={276}
    className="codex-model-trigger" disabled={Boolean(codex.phase)}
    trigger={<><span className="codex-model-name">{option?.displayName ?? '选择模型'}</span>{option && <span className="codex-effort-label">{selectedLabel}</span>}<ChevronDown size={12} /></>}>
    {() => <CodexModelOptions codex={codex} name={option?.displayName} />}
  </PanelPopover>;
}

export function CodexDock({ codex, visible, selection, busy, submitMessage, reviewId, previewing, plans, choosePlan,
  proposalPanel, readProposal, layers, selectLayer }: Props) {
  const { draft, setDraft } = codex;
  const [drawingMode, setDrawingMode] = useState<CodexMode>('chat');
  const fromSketch = drawingMode === 'sketch';
  const sendLabel = fromSketch ? '生成草图候选' : '发送给 AI';
  const history = useRef<HTMLDivElement>(null);
  const layerNames = useMemo(() => new Map(layers.map(layer => [layer.id, layer.name])), [layers]);
  const turnPlans = useMemo(() => new Map(plans.map(plan => [plan.turnId, plan])), [plans]);
  const canSend = !busy && !codex.phase && codex.connection === 'ready' && Boolean(codex.model && draft.trim());
  useEffect(() => {
    const panel = history.current;
    if (visible && panel) panel.scrollTop = panel.scrollHeight;
  }, [visible, codex.turns, codex.phase, reviewId]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend) return;
    submitMessage(draft.trim(), drawingMode);
    setDraft('');
  }

  return <section className="codex-dock" aria-label="AI 会话">
    <header className="codex-heading">
      <h2><MessageCircle size={16} strokeWidth={1.75} />会话</h2>
      <div className="inline-actions">
        <IconButton icon={FileJson2} label="打开提案文件" onClick={readProposal} disabled={busy} />
        {desktopCodex && <IconButton icon={RotateCcw} label="清空此项目的 AI 会话" onClick={codex.reset}
          disabled={busy || Boolean(codex.phase) || Boolean(reviewId) || codex.turns.length === 0} />}
      </div>
    </header>
    <div ref={history} className="codex-history" role="log" aria-label="会话记录">
      {!desktopCodex ? <p className="codex-empty">在 Paint 桌面版使用 AI 会话。</p>
        : codex.connection === 'checking' || codex.connection === 'idle'
          ? <p className="codex-empty" role="status">正在连接本机执行器…</p>
          : codex.connection === 'unavailable' ? <div className="codex-empty codex-retry">
            <p role="status">{codex.connectionError}</p><Action icon={RefreshCw} onClick={() => void codex.connect()}>重新连接</Action>
          </div> : codex.turns.length === 0 && !plans.length
            ? <p className="codex-empty">圈选画面，再告诉 AI 要补哪几笔，或哪里需要调色。</p> : null}
      {codex.turns.map(turn => <article key={turn.id} className="codex-turn">
        <div className="codex-user">
          <small>{turn.scope}</small>
          <p>{turn.user}</p>
        </div>
        {turn.reply && <p className="codex-reply">{turn.reply}</p>}
        {turn.error && <p className="codex-error" role="status">{turn.error}</p>}
        {turn.review && <small className="codex-review-state">{turn.review}</small>}
        {turnPlans.has(turn.id) && <button type="button" className="codex-layer-link" disabled={busy}
          onClick={() => choosePlan(turnPlans.get(turn.id)!.id)}><Layers3 size={13} />查看方案 · {turnPlans.get(turn.id)!.name}</button>}
        {turn.acceptedLayers?.map(id => layerNames.has(id) && <button key={id} type="button" className="codex-layer-link"
          disabled={busy} onClick={() => selectLayer(id)}><Layers3 size={13} />选择图层 · {layerNames.get(id)}</button>)}
      </article>)}
      {proposalPanel}
    </div>
    {desktopCodex && <form className="codex-composer" onSubmit={submit}>
      <div className="inline-actions">
        <div className="codex-scope" title={fromSketch ? '发送草图作为生成参考' : '发送时附带已采纳的画布和选区裁图'}>
          {selection ? <SquareDashed size={14} /> : <Scan size={14} />}
          {selection ? (fromSketch ? '选区草图' : previewing ? '已采纳画布 + 选区' : '画布 + 选区') + ' · ' + Math.round(selection.width) + ' × ' + Math.round(selection.height) + ' px'
            : fromSketch ? '整幅草图' : previewing ? '已采纳画布' : '当前画布'}
        </div>
        <button className={'button' + (fromSketch ? ' primary' : '')} type="button" aria-pressed={fromSketch}
          disabled={busy || Boolean(codex.phase)} onClick={() => setDrawingMode(fromSketch ? 'chat' : 'sketch')}>
          <WandSparkles size={14} />草图生成
        </button>
      </div>
      <textarea aria-label={fromSketch ? '草图生成描述' : '发给 AI'} placeholder={fromSketch ? '描述想生成的画面…' : '想怎么改？'} rows={2} maxLength={5000} value={draft}
        onChange={event => setDraft(event.currentTarget.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      {codex.phase && <p className="codex-working" role="status"><span aria-hidden="true" />{codex.phase}</p>}
      {codex.historyError && <p className="codex-error" role="status">会话记录暂时无法保存在本机。</p>}
      <div className="codex-composer-actions">
        <CodexModelMenu codex={codex} />
        {codex.phase
          ? <IconButton icon={Square} className="codex-send" label="停止回复" onClick={codex.stop} disabled={codex.phase === '正在停止…'} />
          : <button className="icon-button codex-send" type="submit" aria-label={sendLabel} title={sendLabel} disabled={!canSend}>
            <ArrowUp size={18} strokeWidth={2} />
          </button>}
      </div>
    </form>}
  </section>;
}
