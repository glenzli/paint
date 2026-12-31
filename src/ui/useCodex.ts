import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type BrushPreferences } from '../editor/brush-library';
import { askCodex, codexModels, codexProgress, codexSnapshot, desktopCodex, forgetCodex, generateAsset, generateSketch, generateStyle,
  onCodexRuntimeChange, preferredAiModel, stopCodex, type ModelChoice,
  type CodexMode, type CodexModel, type CodexTurn, type GeneratedAssetInput, type StyleImageInput } from '../editor/codex';
import { persistCodexHistory, restoreCodexHistory } from '../editor/codex-history';
import { newId, type PaintDocument } from '../editor/document';
import { clipMask, type Mask } from '../editor/mask';
import { acceptedPlanSummary } from '../editor/plans';
import { appliesTo, buildProposal, buildSketchProposal, type Proposal } from '../editor/proposal';
import { type EditorSnapshot } from '../editor/store';

type Connection = 'idle' | 'checking' | 'ready' | 'unavailable';
type ImageMode = 'trial' | 'transfer' | 'asset' | 'layer';
interface Active { id: string; conversation: string; sent: boolean; stopped: boolean; image?: ImageMode }
interface Transcript { documentId: string; turns: CodexTurn[] }
type ReceiveProposal = (proposal: Proposal, turnId: string) => void;
const modelPreference = 'paint-ai-model-choice';
const emptyTurns: CodexTurn[] = [];
const progressLabels = {
  connecting: '正在连接本机执行器…',
  thinking: 'AI 正在查看画布…',
  waitingForImage: '正在等待执行器启动图片工具…',
  readingImage: '已出图，正在读取生成结果…',
};
const imageLabels = {
  trial: { preparing: '正在准备画风参考…', generating: 'AI 正在试画…', reading: '正在准备样张预览…', reply: '已生成样张。' },
  transfer: { preparing: '正在准备画风参考…', generating: 'AI 正在转换画风…', reading: '正在载入画风候选…', reply: '已生成一张独立的画风候选。' },
  asset: { preparing: '正在准备素材生成…', generating: 'AI 正在生成素材…', reading: '正在处理素材背景…', reply: '已生成素材，可先在画布试摆。' },
  layer: { preparing: '正在读取生成来源…', generating: 'AI 正在生成图层…', reading: '正在载入图层候选…', reply: '已生成图层候选，可在画布预览。' },
};
type GeneratedImage = Awaited<ReturnType<typeof generateStyle>>;
type CompleteImage<T> = (image: GeneratedImage, id: string, check: () => void) => Promise<T>;
type SketchInput = { message: string; sketch: string };

function loadTranscript(doc: PaintDocument, history: boolean): Transcript {
  return { documentId: doc.id, turns: desktopCodex && history ? restoreCodexHistory(doc) : [] };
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

function defaultEffortFor(option: CodexModel | undefined) {
  const supported = optionsFor(option);
  if (option?.model === preferredAiModel.model && supported.includes(preferredAiModel.effort)) return preferredAiModel.effort;
  return supported.find(value => value === option?.defaultReasoningEffort) ?? supported[0];
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function useCodex(doc: PaintDocument, enabled: boolean, receive: ReceiveProposal, history = true) {
  const [connection, setConnection] = useState<Connection>(desktopCodex ? 'idle' : 'unavailable');
  const [connectionError, setConnectionError] = useState('');
  const [models, setModels] = useState<CodexModel[]>([]);
  const [choice, setChoice] = useState(storedChoice);
  const option = models.find(candidate => candidate.model === choice?.model)
    ?? models.find(candidate => candidate.model === preferredAiModel.model)
    ?? models.find(candidate => candidate.isDefault && !candidate.model.includes('astra'))
    ?? models.find(candidate => !candidate.model.includes('astra'));
  const model = option?.model ?? '';
  const efforts = optionsFor(option);
  const defaultEffort = defaultEffortFor(option);
  const effort = choice?.model === model && choice.effort && efforts.includes(choice.effort) ? choice.effort : defaultEffort;
  const [transcript, setTranscript] = useState(() => loadTranscript(doc, history));
  const [historyError, setHistoryError] = useState(false);
  const turns = transcript.documentId === doc.id ? transcript.turns : emptyTurns;
  const [draft, setDraft] = useState('');
  const [phase, setPhase] = useState('');
  const [conversationId, setConversationId] = useState(newId);
  const documentId = useRef(doc.id);
  const conversation = useRef(conversationId);
  const active = useRef<Active | null>(null);
  const connectionSequence = useRef(0);
  const latest = useRef({ doc, receive });
  latest.current = { doc, receive };

  const connect = useCallback(async () => {
    if (!desktopCodex) return;
    const sequence = ++connectionSequence.current;
    setConnection('checking');
    setConnectionError('');
    try {
      const available = await codexModels();
      if (sequence !== connectionSequence.current) return;
      if (!available.length) throw new Error('当前执行器没有可用的模型。');
      setModels(available);
      setConnection('ready');
    } catch (error) {
      if (sequence !== connectionSequence.current) return;
      setConnectionError(reason(error));
      setConnection('unavailable');
    }
  }, []);

  useEffect(() => {
    if (enabled && connection === 'idle') void connect();
  }, [connect, connection, enabled]);

  useEffect(() => {
    const refreshChoice = (event: StorageEvent) => { if (event.key === modelPreference) setChoice(storedChoice()); };
    window.addEventListener('storage', refreshChoice);
    if (!desktopCodex) return () => window.removeEventListener('storage', refreshChoice);
    const unsubscribe = onCodexRuntimeChange(() => void connect());
    return () => {
      window.removeEventListener('storage', refreshChoice);
      void unsubscribe.then(remove => remove()).catch(() => undefined);
    };
  }, [connect]);

  useEffect(() => {
    if (!desktopCodex) return;
    const unsubscribe = codexProgress(progress => {
      const job = active.current;
      if (job?.id !== progress.requestId || job.stopped) return;
      const label = progress.phase === 'generating'
        ? (job.image ? imageLabels[job.image].generating : 'AI 正在参照草图生成…')
        : progressLabels[progress.phase];
      setPhase(label);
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
    if (desktopCodex && history) void forgetCodex(previousConversation).catch(() => undefined);
  }, [history]);

  const reset = useCallback(() => {
    restart();
    setTranscript({ documentId: documentId.current, turns: [] });
  }, [restart]);

  useLayoutEffect(() => {
    if (documentId.current === doc.id) return;
    documentId.current = doc.id;
    restart();
    setTranscript(loadTranscript(doc, history));
    setHistoryError(false);
  }, [doc.id, doc.projectId, history, restart]);

  useEffect(() => {
    if (desktopCodex && history && transcript.documentId === doc.id) {
      setHistoryError(!persistCodexHistory(doc.projectId, transcript.turns));
    }
  }, [doc.id, doc.projectId, history, transcript]);

  function changeTurns(update: (previous: CodexTurn[]) => CodexTurn[]) {
    setTranscript(previous => previous.documentId === doc.id ? { ...previous, turns: update(previous.turns) } : previous);
  }

  async function drawImage<T>(mode: ImageMode, prepare: () => Promise<StyleImageInput | GeneratedAssetInput | SketchInput>, complete: CompleteImage<T>,
    log?: Pick<CodexTurn, 'user' | 'scope'>, requested?: ModelChoice) {
    const selected = requested ? models.find(item => item.model === requested.model) : option;
    if (!desktopCodex || connection !== 'ready' || !selected || active.current) throw new Error('请先连接 AI、选择模型，或等待本轮完成。');
    const requestedEffort = requested ? requested.effort : effort;
    const selectedEffort = requestedEffort && optionsFor(selected).includes(requestedEffort)
      ? requestedEffort : defaultEffortFor(selected);
    const current: Active = { id: newId(), conversation: conversation.current, sent: false, stopped: false,
      image: mode };
    active.current = current;
    setPhase(imageLabels[mode].preparing);
    if (log) changeTurns(previous => [...previous.slice(-79), { id: current.id, ...log }]);
    const update = (patch: Partial<CodexTurn>) => {
      if (log) changeTurns(previous => previous.map(turn => turn.id === current.id ? { ...turn, ...patch } : turn));
    };
    const check = () => {
      if (active.current !== current || current.stopped) throw new DOMException('已停止图片生成。', 'AbortError');
    };
    try {
      const input = await prepare();
      check();
      current.sent = true;
      const request = { requestId: current.id, model: selected.model, effort: selectedEffort };
      let generated: GeneratedImage;
      if ('sketch' in input) {
        const bytes = await generateSketch({ ...input, ...request });
        generated = { image: new Blob([bytes], { type: 'image/png' }), recipe: '' };
      } else if ('transparent' in input) generated = { image: await generateAsset({ ...input, ...request }), recipe: '' };
      else generated = await generateStyle({ ...input, ...request });
      check();
      setPhase(imageLabels[mode].reading);
      const result = await complete(generated, current.id, check);
      update({ reply: imageLabels[mode].reply, review: '提案待选' });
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

  function drawStyle<T>(prepare: () => Promise<StyleImageInput>, complete: CompleteImage<T>,
    log?: Pick<CodexTurn, 'user' | 'scope'>, requested?: ModelChoice) {
    return drawImage(log ? 'transfer' : 'trial', prepare, complete, log, requested);
  }

  function drawAsset<T>(input: GeneratedAssetInput, complete: (image: Blob, id: string, check: () => void) => Promise<T>) {
    return drawImage('asset', async () => input, (generated, id, check) => complete(generated.image, id, check),
      { user: input.description, scope: '生成素材' });
  }

  function drawGeneratedLayer<T>(prepare: () => Promise<SketchInput>, complete: (image: Blob, id: string, check: () => void) => Promise<T>,
    log: Pick<CodexTurn, 'user' | 'scope'>) {
    return drawImage('layer', prepare, (generated, id, check) => complete(generated.image, id, check), log);
  }

  useEffect(() => () => {
    const current = active.current;
    active.current = null;
    if (current?.sent) void stopCodex(current.id).catch(() => undefined);
    if (desktopCodex && history) void forgetCodex(conversation.current).catch(() => undefined);
  }, [history]);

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
      setPhase('正在发送给 AI…');
      if (mode === 'sketch') {
        const generated = await generateSketch({ requestId: current.id, model, effort, message, sketch: captured.selection ?? captured.canvas });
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
    if (candidate && !active.current) recordChoice({ model: value, effort: defaultEffortFor(candidate) });
  }

  function setEffort(value: string | undefined) {
    if (!active.current && model && (!value || efforts.includes(value))) recordChoice({ model, effort: value });
  }

  function recordChoice(next: ModelChoice | null) {
    setChoice(next);
    try {
      if (next) localStorage.setItem(modelPreference, JSON.stringify(next));
      else localStorage.removeItem(modelPreference);
    } catch { /* Keep the current choice when local storage is unavailable. */ }
  }

  return { connection, connectionError, connect, models, model, setModel, effort, defaultEffort, efforts, setEffort,
    resetModel: () => { if (!active.current) recordChoice(null); },
    turns, historyError, draft, setDraft, phase, inAssetGeneration: active.current?.image === 'asset',
    inLayerGeneration: active.current?.image === 'layer',
    send, drawStyle, drawAsset, drawGeneratedLayer, stop, reset, conversationId, markReview };
}
