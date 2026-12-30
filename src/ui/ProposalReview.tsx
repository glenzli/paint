import { Brush, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { type SavedPlan } from '../editor/plans';
import { Action } from './Controls';

interface Props {
  active?: SavedPlan;
  plans: SavedPlan[];
  applied: ReadonlyMap<string, string>;
  fits: boolean;
  busy: boolean;
  choose: (id: string | null) => void;
  toggle: (id: string) => void;
  accept: () => void;
  discard: () => void;
  loadSelection?: () => void;
  clip?: { name: string; checked: boolean; change: () => void };
  unavailableTarget?: boolean;
  stale?: boolean;
}

export function ProposalPanel({ active, plans, applied, fits, busy, choose, toggle, accept, discard, loadSelection, clip, unavailableTarget, stale }: Props) {
  const [deleteId, setDeleteId] = useState<string>();
  const selected = active?.selected.filter(id => !applied.has(id)).length ?? 0;
  return <section className="codex-review" aria-label="AI 方案">
    <label className="proposal-picker">AI 方案<select value={active?.id ?? ''} disabled={busy}
      onChange={event => { setDeleteId(undefined); choose(event.currentTarget.value || null); }}>
      <option value="">已采纳画布</option>
      {plans.map(plan => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
    </select></label>
    {active && <>
      <div className="section-heading"><h2>{active.name}</h2><span className="secondary">待采纳 {selected} 层</span></div>
      {!fits && <p className="secondary">画布范围已改变。恢复原范围后可继续预览。</p>}
      {fits && stale && selected > 0 && <p className="secondary" role="status">画布已有新编辑。请基于当前画布重新生成，以保留后续笔画。</p>}
      {clip && <label className="proposal-clip"><input type="checkbox" checked={clip.checked} onChange={clip.change} disabled={busy || !fits} />
        剪贴到 {clip.name}</label>}
      {fits && unavailableTarget && <p className="secondary">目标图层不可用。取消剪贴后可预览整幅画布。</p>}
      <div className="proposal-items">
        {active.layers.map(layer => {
          const Icon = layer.kind === 'raster' ? Brush : SlidersHorizontal;
          const adopted = applied.has(layer.id);
          return <label key={layer.id} className="proposal-item">
            <input type="checkbox" checked={adopted || active.selected.includes(layer.id)} disabled={busy || adopted} onChange={() => toggle(layer.id)} />
            <Icon size={14} /><span title={layer.name}>{layer.name}</span>
            {adopted && <small className="secondary">已采纳</small>}
          </label>;
        })}
      </div>
      <div className="inline-actions">
        <Action primary onClick={accept} disabled={busy || !fits || !selected || unavailableTarget || stale}>采纳所选</Action>
        <Action onClick={() => choose(null)} disabled={busy}>返回画布</Action>
        {loadSelection && <Action onClick={loadSelection} disabled={busy || !fits}>载入方案选区</Action>}
      </div>
      {deleteId === active.id ? <div className="inline-actions">
        <Action onClick={() => { setDeleteId(undefined); discard(); }} disabled={busy}>确认删除方案</Action>
        <Action onClick={() => setDeleteId(undefined)} disabled={busy}>取消</Action>
      </div> : <button className="text-button proposal-delete" type="button" onClick={() => setDeleteId(active.id)} disabled={busy}>删除方案</button>}
    </>}
  </section>;
}
