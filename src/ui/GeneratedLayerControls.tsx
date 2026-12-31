import { WandSparkles } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { type PaintDocument, type RasterLayer } from '../editor/document';
import { MAX_GENERATION_DIRECTION, type GenerationRecipe, type GenerationSource } from '../editor/generated-layer';
import { listLayers } from '../editor/layers';
import { Action } from './Controls';

export function GeneratedLayerControls({ doc, defaultSource, target, ready, blocked, phase, working, start, stop }: {
  doc: PaintDocument;
  defaultSource: GenerationSource;
  target?: RasterLayer;
  ready: boolean;
  blocked?: boolean;
  phase: string;
  working: boolean;
  start: (recipe: GenerationRecipe, targetId?: string) => Promise<unknown>;
  stop: () => void;
}) {
  const [source, setSource] = useState<GenerationSource>(target?.generation?.source ?? defaultSource);
  const [direction, setDirection] = useState(target?.generation?.direction ?? '');
  const [error, setError] = useState('');
  const choices = listLayers(doc.layers).filter(layer => layer.id !== target?.id && layer.kind !== 'adjustment');
  const value = source.kind === 'composite' ? 'composite' : source.layerId;
  const missing = source.kind === 'layer' && !choices.some(layer => layer.id === value);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (phase || missing || blocked || !ready || !direction.trim()) return;
    setError('');
    try { await start({ source, direction: direction.trim() }, target?.id); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }

  return <form className="inspector-block generated-layer-settings" onSubmit={event => void submit(event)}>
    {target && <div className="section-heading"><h2>生成关联</h2></div>}
    <label>生成来源<select aria-label="生成来源" value={value} disabled={working} onChange={event => {
      const next = event.currentTarget.value;
      setSource(next === 'composite' ? { kind: 'composite' } : { kind: 'layer', layerId: next });
    }}>
      <option value="composite">{target ? '下方可见图层合成' : '当前可见画布合成'}</option>
      {missing && <option value={value} disabled>关联图层已移除</option>}
      {choices.map(layer => <option key={layer.id} value={layer.id}>图层 · {layer.name}</option>)}
    </select></label>
    <label>生成描述<textarea aria-label="生成描述" rows={3} maxLength={MAX_GENERATION_DIRECTION} value={direction}
      placeholder="例如，沿着草图轮廓完成一张透明水彩插画" disabled={working} onChange={event => setDirection(event.currentTarget.value)} /></label>
    {missing && <p className="secondary">请为这个生成图层选择一个来源。</p>}
    {blocked && <p className="secondary">显示并解锁这个图层后，可以重新生成。</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {!ready && <p className="secondary">在应用设置中连接 AI 执行器。</p>}
    <div className="inline-actions">
      {working ? <><span className="secondary" role="status">{phase}</span><Action onClick={stop}>停止生成图层</Action></>
        : <button type="submit" className="button primary" disabled={!direction.trim() || !ready || missing || blocked || Boolean(phase)}>
          <WandSparkles size={15} />{target ? '重新生成' : '生成候选'}</button>}
    </div>
  </form>;
}
