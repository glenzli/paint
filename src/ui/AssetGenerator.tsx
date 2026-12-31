import { LoaderCircle, Sparkles } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { type GeneratedAssetInput } from '../editor/codex';
import { type SavedPlan } from '../editor/plans';
import { Action } from './Controls';
import { PanelPopover } from './PanelPopover';
import { type useCodex } from './useCodex';

export function AssetGenerator({ disabled, full, codex, candidate, generate, preview }: {
  disabled: boolean;
  full: boolean;
  codex: Pick<ReturnType<typeof useCodex>, 'connection' | 'phase' | 'inAssetGeneration' | 'stop'>;
  candidate?: SavedPlan;
  generate: (input: GeneratedAssetInput) => Promise<unknown>;
  preview: (id: string) => void;
}) {
  const [description, setDescription] = useState('');
  const [transparent, setTransparent] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const working = submitting || codex.inAssetGeneration;
  const canGenerate = Boolean(description.trim() && !working && !codex.phase && !full && codex.connection === 'ready');

  async function submit(event: FormEvent, close: () => void) {
    event.preventDefault();
    if (!canGenerate) return;
    setSubmitting(true);
    setError('');
    close();
    try { await generate({ description: description.trim(), transparent }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setSubmitting(false); }
  }

  return <PanelPopover label="生成素材" title={working ? '素材生成中…' : '生成素材'} className="icon-button" disabled={disabled} width={334}
    trigger={working ? <LoaderCircle size={17} className="asset-spinner" /> : <Sparkles size={17} strokeWidth={1.75} />}>
    {close => <form className="asset-generator" onSubmit={event => void submit(event, close)}>
      <h2>生成素材</h2>
      <label className="asset-field">素材描述<textarea aria-label="素材描述" rows={3} value={description} maxLength={800}
        placeholder="例如，一枝向右伸展的淡墨竹叶" disabled={working} onChange={event => setDescription(event.currentTarget.value)} /></label>
      <label className="asset-field">素材类型<select aria-label="素材类型" disabled={working} value={transparent ? 'cutout' : 'image'}
        onChange={event => setTransparent(event.currentTarget.value === 'cutout')}>
        <option value="cutout">透明物件</option><option value="image">整张图或纹理</option>
      </select></label>
      {working ? <div className="inline-actions"><span className="secondary" role="status">{codex.phase || '正在准备素材…'}</span>
        <Action disabled={!codex.inAssetGeneration} onClick={codex.stop}>停止生成</Action></div>
        : <div className="inline-actions"><button type="submit" className="button primary" disabled={!canGenerate}>生成一张</button></div>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {full && <p className="secondary">AI 方案已满。删除一个方案后可以继续生成。</p>}
      {codex.connection !== 'ready' && <p className="secondary">{codex.connection === 'checking' ? '正在连接 AI…' : '请在应用设置中连接图片执行器。'}</p>}
      {candidate && <div className="asset-result">
        <span title={candidate.name}>{candidate.name}</span>
        <Action onClick={() => { close(); preview(candidate.id); }}>在画布试摆</Action>
      </div>}
    </form>}
  </PanelPopover>;
}
