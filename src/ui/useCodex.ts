import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type BrushPreferences } from '../editor/brush-library';
import { askCodex, codexModels, codexProgress, codexSnapshot, desktopCodex, forgetCodex, generateSketch, generateStyle, stopCodex,
  type CodexMode, type CodexModel, type CodexTurn, type StyleImageInput } from '../editor/codex';
import { persistCodexHistory, restoreCodexHistory } from '../editor/codex-history';
import { newId, type PaintDocument } from '../editor/document';
import { clipMask, type Mask } from '../editor/mask';
import { acceptedPlanSummary } from '../editor/plans';
import { appliesTo, buildProposal, buildSketchProposal, type Proposal } from '../editor/proposal';
import { type EditorSnapshot } from '../editor/store';

type Connection = 'idle' | 'checking' | 'ready' | 'unavailable';
interface Active { id: string; conversation: string; sent: boolean; stopped: boolean; style?: 'trial' | 'transfer' }
interface Transcript { documentId: string; turns: CodexTurn[] }
type ReceiveProposal = (proposal: Proposal, turnId: string) => void;
type ModelChoice = { model: string; effort?: string };
const modelPreference = 'paint-codex-model';
const emptyTurns: CodexTurn[] = [];

function loadTranscript(doc: PaintDocument): Transcript {
  return { documentId: doc.id, turns: desktopCodex ? restoreCodexHistory(doc) : [] };
}

function storedChoice(): ModelChoice | null {
  try {
    const value = JSON.parse(localStorage.getItem(modelPreference) ?? 'null');
    return typeof value?.model === 'string' ? value : null;
  } catch {
    return null;
  }
}

function optionsFor(model: CodexModel | undefined) {
  return model?.supportedReasoningEfforts.map(item => item.reasoningEffort) ?? [];
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function useCodex(doc: PaintDocument, enabled: boolean, receive: ReceiveProposal) {
  const [connection, setConnection] = useState<Connection>(desktopCodex ? 'idle' : 'unavailable');
  const [connectionError, setConnectionError] = useState('');
  const [models, setModels] = useState<CodexModel[]>([]);
  const [choice, setChoice] = useState(storedChoice);
  const option = models.find(candidate => candidate.model === choice?.model) ?? models.find(candidate => candidate.isDefault) ?? models[0];
  const model = option?.model ?? '';
  const efforts = optionsFor(option);
  const defaultEffort = option?.defaultReasoningEffort ?? efforts[0];
  const effort = choice?.model === model && choice.effort && efforts.includes(choice.effort) ? choice.effort : defaultEffort;
  const [transcript, setTranscript] = useState(() => loadTranscript(doc));
  const [historyError, setHistoryError] = useState(false);
  const turns = transcript.documentId === doc.id ? transcript.turns : emptyTurns;
  const [draft, setDraft] = useState('');
  const [phase, setPhase] = useState('');
  const [conversationId, setConversationId] = useState(newId);
  const documentId = useRef(doc.id);
  const conversation = useRef(conversationId);
  const active = useRef<Active | null>(null);
  const latest = useRef({ doc, receive });
  latest.current = { doc, receive };

  const connect = useCallback(async () => {
    if (!desktopCodex) return;
    setConnection('checking');
    setConnectionError('');
    try {
      const available = await codexModels();
      const preferred = available.find(candidate => candidate.isDefault) ?? available[0];
      if (!preferred) throw new Error('当前 Codex 账号没有可用的图片模型。');
      setModels(available);
      setConnection('ready');
    } catch (error) {
      setConnectionError(reason(error));
      setConnection('unavailable');
    }
  }, []);

  useEffect(() => {
    if (enabled && connection === 'idle') void connect();
  }, [connect, connection, enabled]);

  useEffect(() => {
    if (model) localStorage.setItem(modelPreference, JSON.stringify({ model, effort }));
  }, [model, effort]);

  useEffect(() => {
    if (!desktopCodex) return;
    const unsubscribe = codexProgress(progress => {
      const job = active.current;
      if (job?.id !== progress.requestId || job.stopped) return;
      setPhase(progress.phase === 'connecting' ? '正在连接本机 Codex…'
        : progress.phase === 'generating' ? (job.style === 'trial' ? 'Codex 正在试画…'
          : job.style === 'transfer' ? 'Codex 正在转换画风…' : 'Codex 正在参照草图生成…') : 'Codex 正在查看画布…');
    });
    return () => { void unsubscribe.then(remove => remove()).catch(() => undefined); };
  }, []);

  const restart = useCallback(() => {
    const current = active.current;
    const previousConversation = conversation.current;
    if (current?.sent) void stopCodex(current.id).catch(() => undefined);
    active.current = null;
    const next = newId();
    conversation.current = next;
    setConversationId(next);
    setDraft('');
    setPhase('');
    if (desktopCodex) void forgetCodex(previousConversation).catch(() => undefined);
  }, []);

  const reset = useCallback(() => {
    restart();
    setTranscript({ documentId: documentId.current, turns: [] });
  }, [restart]);

  useLayoutEffect(() => {
    if (documentId.current === doc.id) return;
    documentId.current = doc.id;
    restart();
    setTranscript(loadTranscript(doc));
    setHistoryError(false);
  }, [doc.id, doc.projectId, restart]);

  useEffect(() => {
    if (desktopCodex && transcript.documentId === doc.id) {
      setHistoryError(!persistCodexHistory(doc.projectId, transcript.turns));
    }
  }, [doc.id, doc.projectId, transcript]);

  function changeTurns(update: (previous: CodexTurn[]) => CodexTurn[]) {
    setTranscript(previous => previous.documentId === doc.id ? { ...previous, turns: update(previous.turns) } : previous);
  }

  async function drawStyle<T>(prepare: () => Promise<StyleImageInput>,
    complete: (image: Awaited<ReturnType<typeof generateStyle>>, id: string, check: () => void) => Promise<T>,
    log?: Pick<CodexTurn, 'user' | 'scope'>) {
    if (!desktopCodex || connection !== 'ready' || !model || active.current) throw new Error('请先连接 Codex，或等待本轮完成。');
    const current: Active = { id: newId(), conversation: conversation.current, sent: false, stopped: false,
      style: log ? 'transfer' : 'trial' };
    active.current = current;
    setPhase('正在准备画风参考…');
    if (log) changeTurns(previous => [...previous.slice(-79), { id: current.id, ...log }]);
    const update = (patch: Partial<CodexTurn>) => {
      if (log) changeTurns(previous => previous.map(turn => turn.id === current.id ? { ...turn, ...patch } : turn));
    };
    const check = () => {
      if (active.current !== current || current.stopped) throw new DOMException('已停止画风生成。', 'AbortError');
    };
    try {
      const input = await prepare();
      check();
      current.sent = true;
      const generated = await generateStyle({ ...input, requestId: current.id, model, effort });
      check();
      const result = await complete(generated, current.id, check);
      update({ reply: '已生成一张独立的画风候选。', review: '提案待选' });
      return result;
    } catch (error) {
      if (active.current !== current || current.stopped) {
        update({ error: '已停止。' });
        check();
      }
      update({ error: reason(error) });
      throw error;
    } finally {
      if (active.current === current) {
        active.current = null;
        setPhase('');
      }
    }
  }

  useEffect(() => () => {
    const current = active.current;
    active.current = null;
    if (current?.sent) void stopCodex(current.id).catch(() => undefined);
    if (desktopCodex) void forgetCodex(conversation.current).catch(() => undefined);
  }, []);

  async function send(text: string, snapshot: EditorSnapshot, selection: Mask | null, brushes: BrushPreferences, mode: CodexMode) {
    const message = text.trim();
    if (!desktopCodex || connection !== 'ready' || !message || !model || active.current ||
        snapshot.doc.id !== documentId.current) return;
    const current: Active = { id: newId(), conversation: conversation.current, sent: false, stopped: false };
    const scope = selection ? clipMask(selection, snapshot.doc.frame) : null;
    if (selection && !scope) return;
    const history = turns.filter(turn => turn.reply).slice(-8).map(turn => ({
      user: turn.user.slice(0, 900), reply: turn.reply?.slice(0, 900), scope: turn.scope, review: turn.review,
    }));
    while (new TextEncoder().encode(JSON.stringify(history)).length > 40_000) history.shift();
    active.current = current;
    const area = scope ? '选区 · ' + Math.round(scope.width) + ' × ' + Math.round(scope.height) + ' px' : '整个画布';
    changeTurns(previous => [...previous.slice(-79), { id: current.id, user: message, scope: mode === 'sketch' ? '草图生成 · ' + area : area }]);
    setPhase('正在准备画布快照…');
    const update = (patch: Partial<CodexTurn>) => changeTurns(previous => previous.map(turn => turn.id === current.id ? { ...turn, ...patch } : turn));

    try {
      const previousReview = acceptedPlanSummary(snapshot.doc) ?? history.filter(turn => turn.review).at(-1)?.review ?? null;
      const captured = await codexSnapshot(snapshot.doc, scope, brushes, previousReview);
      if (active.current !== current) return;
      if (current.stopped) { update({ error: '已停止。' }); return; }
      current.sent = true;
      setPhase('正在发送给 Codex…');
      if (mode === 'sketch') {
        const generated = await generateSketch({ requestId: current.id, model, message, sketch: captured.selection ?? captured.canvas });
        if (active.current !== current) return;
        if (current.stopped) { update({ error: '已停止。' }); return; }
        const proposal = await buildSketchProposal(generated, snapshot.doc, scope);
        if (active.current !== current) return;
        if (current.stopped) { update({ error: '已停止。' }); return; }
        if (!appliesTo(proposal, latest.current.doc)) {
          update({ error: '画布范围已经更新，请基于当前草图重新生成。' });
          return;
        }
        latest.current.receive(proposal, current.id);
        update({ reply: '已生成一张草图候选。', review: '提案待选' });
        return;
      }
      const response = await askCodex({
        ...captured, requestId: current.id, conversationId: current.conversation, model, effort, message, history,
      });
      if (active.current !== current) return;
      if (current.stopped) { update({ error: '已停止。' }); return; }
      if (typeof response.reply !== 'string') throw new Error('Codex 返回了无效回复。');
      update({ reply: response.reply });
      if (response.proposal !== null) {
        try {
          const layout = { documentId: snapshot.doc.id, frame: snapshot.doc.frame };
          if (!appliesTo(layout, latest.current.doc)) {
            update({ error: '画布范围已经更新。请基于当前画布再发一条消息。' });
          } else {
            const proposal = buildProposal(response.proposal, snapshot.doc, scope, brushes);
            latest.current.receive(proposal, current.id);
            update({ review: '提案待选' });
          }
        } catch (error) {
          update({ error: '无法预览提案。' + reason(error) });
        }
      }
    } catch (error) {
      if (active.current === current) update({ error: current.stopped ? '已停止。' : reason(error) });
    } finally {
      if (active.current === current) {
        active.current = null;
        setPhase('');
      }
    }
  }

  function stop() {
    const current = active.current;
    if (!current || current.stopped) return;
    current.stopped = true;
    setPhase('正在停止…');
    if (current.sent) void stopCodex(current.id).catch(() => undefined);
  }

  function markReview(id: string | undefined, review: string, acceptedLayers?: string[]) {
    if (id) changeTurns(previous => previous.map(turn => turn.id === id ? { ...turn, review, acceptedLayers } : turn));
  }

  function setModel(value: string) {
    const candidate = models.find(item => item.model === value);
    if (candidate && !active.current) setChoice({ model: value, effort: candidate.defaultReasoningEffort ?? optionsFor(candidate)[0] });
  }

  function setEffort(value: string | undefined) {
    if (!active.current && (!value || efforts.includes(value))) setChoice({ model, effort: value });
  }

  return { connection, connectionError, connect, models, model, setModel, effort, defaultEffort, efforts, setEffort,
    turns, historyError, draft, setDraft, phase, send, drawStyle, stop, reset, conversationId, markReview };
}
