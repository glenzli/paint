import { KeyRound, RefreshCw } from 'lucide-react';
import { Action, IconButton } from './Controls';
import { type useLocalRepair } from './useLocalRepair';
import { type useSubjectSelection } from './useSubjectSelection';

export function SubjectSelectionPanel({ connection, subject }: {
  connection: ReturnType<typeof useLocalRepair>; subject: ReturnType<typeof useSubjectSelection>;
}) {
  const { status, checking, enabled } = connection;
  const { working } = subject;
  const statusText = !enabled ? '在 Paint 桌面版使用本地 SAM。'
    : working ? 'SAM 正在选取主体…'
      : checking ? '正在检查 Infer Runtime…'
        : !status?.offersSubjectSelection ? '本机 Infer Runtime 需要提供 SAM 主体分割。'
          : !status.hasCredential ? '首次连接时，在 Infer Runtime 的「Apps 与访问」为 Paint 授权，然后选择凭证。'
            : '点一下主体内部。选区生成后可用画笔加减边缘，也可转为图层蒙版。';

  return <section className="inspector-block">
    <div className="section-heading"><h2>主体选择</h2>
      <IconButton icon={RefreshCw} label="检查 SAM 连接" disabled={!enabled || checking || working}
        onClick={() => void connection.connect()} />
    </div>
    <p className="secondary" role="status">{statusText}</p>
    {(subject.error || connection.error) && <p className="error-text" role="alert">{subject.error || connection.error}</p>}
    <div className="inline-actions">
      {working && <Action onClick={subject.stop}>停止选择</Action>}
      {enabled && !checking && !working && !status?.hasCredential && <Action icon={KeyRound}
        onClick={() => void connection.connect(true)}>选择 Paint 推理凭证</Action>}
    </div>
  </section>;
}
