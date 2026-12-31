import { KeyRound, RefreshCw, Sparkles } from 'lucide-react';
import { type Mask } from '../editor/mask';
import { Action, IconButton } from './Controls';
import { type useLocalRepair } from './useLocalRepair';

export function LocalRepairPanel({ repair, selection, review }: {
  repair: ReturnType<typeof useLocalRepair>; selection: Mask | null; review?: () => void;
}) {
  const { status, checking, working, error, enabled, connect, generate, stop } = repair;
  const canGenerate = enabled && Boolean(selection && status?.hasCredential && status.offersCompletion) && !checking && !working;
  return <section className="inspector-block">
    <div className="section-heading"><h2>本地 AI 修复</h2>
      <IconButton icon={RefreshCw} label="检查本地模型" onClick={() => void connect()} disabled={!enabled || checking || working} />
    </div>
    <p className="secondary">{!enabled ? '在 Paint 桌面版使用本地模型。'
      : checking ? '正在检查 Infer Runtime…'
        : working ? 'LaMa 正在修复选区…'
          : !status?.offersCompletion ? '需要可用的 Infer Runtime 图像修复能力。'
            : !status.hasCredential ? '首次连接时，在 Infer Runtime 的「Apps 与访问」为 Paint 授权，然后选择凭证。'
              : selection ? `${selection.width} × ${selection.height} px · LaMa` : '圈选或涂画需要修复的位置。'}</p>
    {error && <p className="error-text" role="status">{error}</p>}
    <div className="inline-actions">
      {working ? <Action onClick={stop}>停止修复</Action>
        : <Action icon={Sparkles} primary disabled={!canGenerate} onClick={() => { if (selection) void generate(selection); }}>生成修复</Action>}
      {!working && enabled && (status?.hasCredential
        ? <IconButton icon={KeyRound} label="更换 Paint 推理凭证" disabled={checking} onClick={() => void connect(true)} />
        : <Action icon={KeyRound} disabled={checking} onClick={() => void connect(true)}>选择 Paint 推理凭证</Action>)}
      {!working && review && <Action onClick={review}>查看修复方案</Action>}
    </div>
  </section>;
}
