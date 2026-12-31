import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { X } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { desktopCodex, type ModelChoice } from '../editor/codex';
import { blankDocument, newId } from '../editor/document';
import { type Rect } from '../editor/geometry';
import { type StyleProfile } from '../editor/style-library';
import { type StyleTransferOptions } from '../editor/style-transfer';
import { IconButton } from './Controls';
import { useCodex } from './useCodex';
import { useStyleStudio } from './useStyleStudio';

const main = 'main';
const StyleStudio = lazy(() => import('./StyleStudio').then(module => ({ default: module.StyleStudio })));
export const stylesWindowLabel = 'styles';
const readyEvent = 'paint-style-ready';
const contextEvent = 'paint-style-context';
const transferEvent = 'paint-style-transfer';
const resultEvent = 'paint-style-result';
const cancelEvent = 'paint-style-cancel';
const reviewEvent = 'paint-style-review';

interface StyleContext {
  documentId: string;
  name: string;
  selection: Rect | null;
  busy: boolean;
  phase: string;
}

export interface StyleRequest {
  id: string;
  documentId: string;
  canvasSelection: Rect | null;
  profileId: string;
  options: StyleTransferOptions;
  choice: ModelChoice;
}
type StyleResult = { id: string; planId: string } | { id: string; error: string };

export const openStyleWindow = () => invoke('open_style_window');

export function useStyleWindowBridge(context: StyleContext,
  transfer: (request: StyleRequest, signal: AbortSignal) => Promise<string>, review: (id: string) => void) {
  const current = useRef({ context, transfer, review });
  current.current = { context, transfer, review };
  const seen = useRef(false);

  useEffect(() => {
    if (!desktopCodex) return;
    let active: { id: string; controller: AbortController } | undefined;
    const sendContext = () => void emitTo(stylesWindowLabel, contextEvent, current.current.context).catch(() => undefined);
    const reply = (result: StyleResult) => void emitTo(stylesWindowLabel, resultEvent, result).catch(() => undefined);
    const subscriptions = [
      listen(readyEvent, () => { seen.current = true; sendContext(); }),
      listen<StyleRequest>(transferEvent, ({ payload }) => {
        if (active) { reply({ id: payload.id, error: '已有画风候选正在生成。' }); return; }
        const controller = new AbortController();
        active = { id: payload.id, controller };
        void current.current.transfer(payload, controller.signal).then(
          planId => reply({ id: payload.id, planId }),
          error => reply({ id: payload.id, error: error instanceof Error ? error.message : String(error) }),
        ).finally(() => { active = undefined; });
      }),
      listen<string>(cancelEvent, ({ payload }) => {
        if (payload === active?.id) active.controller.abort(new Error('已停止画风生成。'));
      }),
      listen<string>(reviewEvent, ({ payload }) => current.current.review(payload)),
    ];
    return () => {
      active?.controller.abort();
      for (const subscription of subscriptions) void subscription.then(remove => remove()).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    if (seen.current) void emitTo(stylesWindowLabel, contextEvent, context).catch(() => undefined);
  }, [context]);
}

export function StyleWindow({ close }: { close?: () => void }) {
  const placeholder = useMemo(() => blankDocument('画风'), []);
  const codex = useCodex(placeholder, true, () => {}, false);
  const studio = useStyleStudio(true, codex);
  const [context, setContext] = useState<StyleContext>();
  const pending = useRef<{ id: string; phase: string; finish: (result: StyleResult) => void } | undefined>(undefined);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    dialog.current?.showModal();
    if (!desktopCodex) return;
    const readTheme = () => {
      document.documentElement.dataset.theme = localStorage.getItem('paint-theme') === 'dark' ? 'dark' : 'light';
    };
    const updateTheme = (event: StorageEvent) => { if (event.key === 'paint-theme') readTheme(); };
    readTheme();
    window.addEventListener('storage', updateTheme);
    let disposed = false;
    const subscriptions = [
      listen<StyleContext>(contextEvent, ({ payload }) => {
        if (pending.current && payload.phase) pending.current.phase = payload.phase;
        setContext(payload);
      }),
      listen<StyleResult>(resultEvent, ({ payload }) => {
        if (pending.current?.id === payload.id) pending.current.finish(payload);
      }),
    ];
    void Promise.all(subscriptions).then(() => {
      if (!disposed) return emitTo(main, readyEvent);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      window.removeEventListener('storage', updateTheme);
      const request = pending.current;
      request?.finish({ id: request.id, error: '画风窗口已关闭。' });
      for (const subscription of subscriptions) void subscription.then(remove => remove()).catch(() => undefined);
    };
  }, []);

  function transfer(profile: StyleProfile, options: StyleTransferOptions): Promise<string> {
    if (!context || pending.current) return Promise.reject(new Error('请先打开 Paint 画布，或等待当前任务完成。'));
    const id = newId();
    const request: StyleRequest = { id, documentId: context.documentId, canvasSelection: context.selection,
      profileId: profile.id, options, choice: { model: codex.model, effort: codex.effort } };
    return new Promise((resolve, reject) => {
      const finish = (result: StyleResult) => {
        if (pending.current?.id !== id) return;
        pending.current = undefined;
        window.clearTimeout(timer);
        if ('error' in result) reject(new Error(result.error));
        else resolve(result.planId);
      };
      const timer = window.setTimeout(() => {
        if (pending.current?.id !== id) return;
        const phase = pending.current.phase.replace(/…$/, '');
        const last = phase ? `最后状态为「${phase}」。` : '';
        finish({ id, error: `等待画布返回结果超时。${last}请回到主窗口查看 AI 方案。` });
        void emitTo(main, cancelEvent, id).catch(() => undefined);
      }, 330_000);
      pending.current = { id, phase: '', finish };
      void emitTo(main, transferEvent, request).catch(error => finish({ id, error: String(error) }));
    });
  }

  const studioView = <Suspense fallback={<p className="style-notice secondary" role="status">正在打开画风库…</p>}>
    <StyleStudio codex={codex} studio={studio} selection={context?.selection ?? null} documentName={context?.name}
      busy={desktopCodex && (!context || context.busy || Boolean(context.phase))} transfer={transfer} review={id => {
        void emitTo(main, reviewEvent, id).catch(() => undefined);
      }} remotePhase={context?.phase} stopTransfer={() => {
        if (pending.current) void emitTo(main, cancelEvent, pending.current.id).catch(() => undefined);
      }} />
  </Suspense>;

  return close ? <dialog ref={dialog} className="style-preview-window" aria-label="画风工作室" onClose={event => {
    if (event.target === event.currentTarget) close();
  }}>
    <div className="style-preview-close"><IconButton icon={X} label="关闭画风窗口" onClick={close} /></div>
    {studioView}
  </dialog> : <main className="style-window">{studioView}</main>;
}
