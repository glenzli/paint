import { useEffect, useRef, useState } from 'react';
import { FolderOpen, MessageCircle, Palette, RefreshCw, RotateCcw, X } from 'lucide-react';
import { chooseCodexExecutable, desktopCodex, readCodexRuntime, resetCodexExecutable, type CodexRuntime } from '../editor/codex';
import { effortLabel } from './CodexDock';
import { Action, IconButton } from './Controls';
import { type useCodex } from './useCodex';

interface Props {
  codex: ReturnType<typeof useCodex>;
  theme: 'light' | 'dark';
  setTheme: (theme: 'light' | 'dark') => void;
  close: () => void;
}

const sources = { automatic: '自动查找', custom: '手动选择', environment: 'PAINT_CODEX_BIN' };

export function AppSettings({ codex, theme, setTheme, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [section, setSection] = useState<'ai' | 'appearance'>('ai');
  const [runtime, setRuntime] = useState<CodexRuntime>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    dialog.current?.showModal();
    if (desktopCodex) void readCodexRuntime().then(setRuntime, failure => setError(String(failure)));
  }, []);

  async function changeRuntime(operation: () => Promise<CodexRuntime | null>) {
    setWorking(true);
    setError('');
    try {
      const next = await operation();
      if (next) setRuntime(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setWorking(false);
    }
  }

  const busy = working || Boolean(codex.phase);
  return <dialog ref={dialog} className="app-settings" aria-labelledby="settings-title" onClose={event => {
    if (event.target === event.currentTarget) close();
  }} onKeyDown={event => event.stopPropagation()}>
    <header className="settings-header">
      <h2 id="settings-title">应用设置</h2>
      <IconButton icon={X} label="关闭设置" onClick={close} />
    </header>
    <div className="settings-body">
      <nav className="settings-nav" aria-label="设置分类">
        <button type="button" aria-pressed={section === 'ai'} onClick={() => setSection('ai')}><MessageCircle size={16} />AI</button>
        <button type="button" aria-pressed={section === 'appearance'} onClick={() => setSection('appearance')}><Palette size={16} />外观</button>
      </nav>
      {section === 'appearance' ? <section className="settings-pane" aria-label="外观">
        <label className="settings-field">主题<select value={theme} onChange={event => setTheme(event.currentTarget.value === 'dark' ? 'dark' : 'light')}>
          <option value="light">浅色</option><option value="dark">深色</option>
        </select></label>
      </section> : <section className="settings-pane" aria-label="AI 设置">
        <section className="settings-group" aria-label="AI 执行器">
          <div className="section-heading"><h3>执行器</h3><span className="secondary">Codex CLI</span></div>
          {desktopCodex ? <>
            {runtime && <div className="settings-runtime"><small>{sources[runtime.source]}{runtime.executable && !runtime.available && ' · 文件不可运行'}</small>
              <code>{runtime.executable ?? '尚未找到 CLI 可执行文件'}</code></div>}
            <div className="inline-actions">
              <Action icon={FolderOpen} disabled={busy || runtime?.source === 'environment'} onClick={() => void changeRuntime(chooseCodexExecutable)}>选择 CLI</Action>
              <Action icon={RotateCcw} disabled={busy || runtime?.source === 'automatic' || runtime?.source === 'environment'} onClick={() => void changeRuntime(resetCodexExecutable)}>恢复自动查找</Action>
              <Action icon={RefreshCw} disabled={busy || codex.connection === 'checking'} onClick={() => void codex.connect()}>检查连接</Action>
            </div>
            {error && <p className="codex-error" role="status">{error}</p>}
            <p className={codex.connection === 'unavailable' ? 'codex-error' : 'secondary'} role="status">
              {codex.connection === 'ready' ? '已连接' : codex.connection === 'unavailable' ? codex.connectionError : '正在检查连接…'}
            </p>
          </> : <p className="secondary">桌面版使用本机已登录的 Codex CLI。</p>}
        </section>
        {desktopCodex && <section className="settings-group" aria-label="默认模型">
          <label className="settings-field">模型<select disabled={busy || codex.connection !== 'ready' || !codex.models.length} value={codex.model}
            onChange={event => codex.setModel(event.currentTarget.value)}>
            {!codex.model && <option value="">选择模型</option>}
            {codex.models.map(model => <option value={model.model} key={model.model}>{model.displayName}</option>)}
          </select></label>
          <label className="settings-field">思考强度<select disabled={busy || !codex.efforts.length} value={codex.effort ?? ''}
            onChange={event => codex.setEffort(event.currentTarget.value || undefined)}>
            {!codex.efforts.length && <option value="">执行器默认</option>}
            {codex.efforts.map(effort => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
          </select></label>
          <Action icon={RotateCcw} disabled={busy} onClick={codex.resetModel}>恢复 Sol 6.2 · Medium 默认值</Action>
        </section>}
      </section>}
    </div>
  </dialog>;
}
