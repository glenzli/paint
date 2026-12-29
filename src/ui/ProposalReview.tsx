import { Brush, SlidersHorizontal } from 'lucide-react';
import { type PaintDocument } from '../editor/document';
import { type Proposal } from '../editor/proposal';
import { Action } from './Controls';

export interface ProposalReview {
  id: string;
  proposal: Proposal;
  kept: string[];
  version: number;
  turnId?: string;
  matchesSource?: (doc: PaintDocument) => boolean;
}

interface Props {
  active: ProposalReview;
  reviews: ProposalReview[];
  version: number;
  busy: boolean;
  choose: (id: string) => void;
  toggle: (id: string) => void;
  accept: () => void;
  discard: () => void;
}

export function ProposalPanel({ active, reviews, version, busy, choose, toggle, accept, discard }: Props) {
  return <section className="codex-review" aria-label="提案图层">
    {reviews.length > 1 && <label className="proposal-picker">待选提案<select value={active.id} disabled={busy}
      onChange={event => choose(event.currentTarget.value)}>
      {reviews.map((review, index) => <option key={review.id} value={review.id}>{index + 1} · {review.proposal.name}</option>)}
    </select></label>}
    <div className="section-heading"><h2>{active.proposal.name}</h2>
      <span className="secondary">{active.kept.length} / {active.proposal.layers.length}</span></div>
    {active.version !== version && <p className="secondary">画布有新编辑。{active.matchesSource ? '采纳时会核对修复区域。' : '预览已叠加在当前画布上。'}</p>}
    <div className="proposal-items">
      {active.proposal.layers.map(layer => {
        const Icon = layer.kind === 'raster' ? Brush : SlidersHorizontal;
        return <label key={layer.id} className="proposal-item">
          <input type="checkbox" checked={active.kept.includes(layer.id)} disabled={busy} onChange={() => toggle(layer.id)} />
          <Icon size={14} /><span title={layer.name}>{layer.name}</span>
        </label>;
      })}
    </div>
    <div className="inline-actions">
      <Action primary onClick={accept} disabled={busy || !active.kept.length}>保留所选</Action>
      <Action onClick={discard} disabled={busy}>取消预览</Action>
    </div>
  </section>;
}
