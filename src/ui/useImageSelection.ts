import { useEffect, useRef, useState } from 'react';
import { type Point, type Rect } from '../editor/geometry';
import { captureSelectionSource, selectionFromBitmap, selectionSeed, type RefineOptions, type SelectionQuery, type SelectionReply } from '../editor/image-selection';
import { type Mask, type MaskMode } from '../editor/mask';
import { type EditorSnapshot, type EditorStore } from '../editor/store';
import { type Tool } from './tools';

type Operation = 'wand' | 'range' | 'refine';
interface Session {
  kind: Operation; worker: Worker; documentId: string; version: number; tool: Tool;
  frame: Rect; area: Rect; width: number; height: number;
  base: Mask | null; mode: MaskMode; seed: number;
  running: boolean; queued?: SelectionQuery;
}

export function useImageSelection(editor: EditorStore, snapshot: EditorSnapshot, tool: Tool,
  selection: Mask | null, select: (mask: Mask | null) => void) {
  const session = useRef<Session | null>(null);
  const current = useRef({ selection, tool });
  current.current = { selection, tool };
  const [wand, setWand] = useState({ tolerance: 24, connected: true });
  const [range, setRange] = useState({ tolerance: 22, softness: 12 });
  const [refine, setRefine] = useState<RefineOptions>({ radius: 4, smooth: .15, shift: 0, contrast: .2 });
  const [operation, setOperation] = useState<'range' | 'refine' | null>(null);
  const [preview, setPreview] = useState<Mask | null>();
  const [color, setColor] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  function cancel() {
    session.current?.worker.terminate();
    session.current = null;
    setOperation(null);
    setPreview(undefined);
    setColor('');
    setWorking(false);
    setError('');
  }

  function valid(job: Session) {
    const now = editor.getSnapshot();
    return now.doc.id === job.documentId && now.version === job.version && current.current.tool === job.tool && current.current.selection === job.base;
  }

  useEffect(() => {
    const job = session.current;
    if (job && !valid(job)) cancel();
  }, [snapshot.doc.id, snapshot.version, tool, selection]);
  useEffect(() => () => session.current?.worker.terminate(), []);

  function fail(cause: unknown) {
    cancel();
    setError(cause instanceof Error ? cause.message : String(cause));
  }

  function dispatch(job: Session) {
    if (!job.queued) return;
    job.worker.postMessage(job.queued);
    job.queued = undefined;
    job.running = true;
  }

  function request(job: Session, query: SelectionQuery) {
    setWorking(true);
    setError('');
    job.queued = query;
    if (!job.running) dispatch(job);
  }

  function start(kind: Operation, mode: MaskMode) {
    cancel();
    editor.commitPreview();
    const start = editor.getSnapshot();
    const base = current.current.selection;
    const { rect, source } = captureSelectionSource(start.doc, kind === 'refine' ? base ?? undefined : undefined);
    const worker = new Worker(new URL('../editor/image-selection.worker.ts', import.meta.url), { type: 'module' });
    const job: Session = { kind, worker, documentId: start.doc.id, version: start.version, tool: current.current.tool,
      frame: start.doc.frame, area: rect, width: source.width, height: source.height, base, mode,
      seed: 0, running: false };
    session.current = job;
    worker.onmessage = ({ data }: MessageEvent<SelectionReply>) => {
      if (session.current !== job) return;
      if (!valid(job)) { cancel(); return; }
      if (job.queued) { dispatch(job); return; }
      job.running = false;
      setWorking(false);
      if ('error' in data) { fail(new Error(data.error)); return; }
      try {
        const next = selectionFromBitmap(job.frame, job.area, job.width, job.height, data.bitmap, job.base, job.mode);
        if (job.kind === 'wand') {
          cancel();
          select(next);
        } else setPreview(next);
        if (data.color) setColor(data.color);
      } catch (cause) { fail(cause); }
    };
    worker.onerror = () => { if (session.current === job) fail(new Error('选区计算任务无法启动。')); };
    worker.postMessage(source, source.mask ? [source.pixels.buffer, source.mask.buffer] : [source.pixels.buffer]);
    if (kind !== 'wand') setOperation(kind);
    return job;
  }

  function pick(kind: 'wand' | 'range', point: Point, mode: MaskMode) {
    try {
      const previous = session.current;
      const job = kind === 'range' && previous?.kind === 'range' && valid(previous) ? previous : start(kind, mode);
      job.seed = selectionSeed(point, job.area, job.width, job.height);
      job.mode = mode;
      request(job, kind === 'wand' ? { kind: 'color', seed: job.seed, ...wand, softness: 0 }
        : { kind: 'color', seed: job.seed, ...range, connected: false });
    } catch (cause) { fail(cause); }
  }

  function changeRange(next: typeof range) {
    setRange(next);
    const job = session.current;
    if (job?.kind === 'range') request(job, { kind: 'color', seed: job.seed, ...next, connected: false });
  }

  function beginRefine() {
    if (!selection) return;
    try { request(start('refine', 'replace'), { kind: 'refine', options: refine }); }
    catch (cause) { fail(cause); }
  }

  function changeRefine(options: RefineOptions) {
    setRefine(options);
    const job = session.current;
    if (job?.kind === 'refine') request(job, { kind: 'refine', options });
  }

  function apply() {
    const job = session.current;
    if (!job || !valid(job) || working || preview === undefined) return;
    cancel();
    select(preview);
  }

  return { wand, setWand, range, changeRange, refine, changeRefine, operation, preview, color, working, error,
    pick, beginRefine, apply, cancel };
}
