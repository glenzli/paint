import { useEffect, useRef, useState } from 'react';
import { newId } from '../editor/document';
import { cancelRepair, localRepairStatus, prepareRepair, repairCropMatches, repairSource, runRepair, selectRepairCredential } from '../editor/local-repair';
import { type Mask } from '../editor/mask';
import { type RepairSource } from '../editor/plans';
import { appliesTo, type Proposal } from '../editor/proposal';
import { type EditorStore } from '../editor/store';

type Receive = (proposal: Proposal, turnId?: string, source?: RepairSource) => void;
type Job = { id: string; documentId: string; stopped: boolean };
type Connection = Awaited<ReturnType<typeof localRepairStatus>>;

function reason(error: unknown) { return error instanceof Error ? error.message : String(error); }

export function useLocalRepair(editor: EditorStore, documentId: string, enabled: boolean, open: boolean, receive: Receive, notify: (message: string) => void) {
  const [status, setStatus] = useState<Connection | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const active = useRef<Job | null>(null);
  const latest = useRef(receive);
  latest.current = receive;

  async function connect(pick = false) {
    if (!enabled || checking) return;
    setChecking(true);
    setError('');
    try {
      if (pick && !await selectRepairCredential()) return;
      setStatus(await localRepairStatus());
    } catch (error) {
      setStatus(null);
      setError(reason(error));
    } finally {
      setChecking(false);
    }
  }

  function stop() {
    const current = active.current;
    if (!current || current.stopped) return;
    current.stopped = true;
    void cancelRepair(current.id).catch(() => undefined);
  }

  useEffect(() => {
    if (open && enabled) void connect();
  }, [open, enabled]);

  useEffect(() => {
    if (active.current && active.current.documentId !== documentId) stop();
  }, [documentId]);

  useEffect(() => () => stop(), []);

  async function generate(selection: Mask) {
    if (!enabled || active.current || !status?.hasCredential || !status.offersCompletion) return;
    editor.commitPreview();
    const snapshot = editor.getSnapshot();
    const current = { id: newId(), documentId: snapshot.doc.id, stopped: false };
    active.current = current;
    setWorking(true);
    setError('');
    try {
      const crop = prepareRepair(snapshot.doc, selection);
      const layer = await runRepair(crop, current.id, () => current.stopped);
      if (current.stopped || !layer) return;
      const now = editor.getSnapshot();
      const binding = { documentId: snapshot.doc.id, frame: snapshot.doc.frame };
      if (!appliesTo(binding, now.doc)) return;
      const source = repairSource(crop);
      if (now.version !== snapshot.version && !await repairCropMatches(now.doc, source)) {
        throw new Error('修复区域已有新编辑，请基于当前画布重新生成。');
      }
      if (current.stopped || !appliesTo(binding, editor.getSnapshot().doc)) return;
      latest.current({ ...binding, name: '本地 AI 修复', layers: [layer], selection: crop.mask }, undefined, source);
      notify('本地 AI 修复待选');
    } catch (error) {
      if (!current.stopped) {
        setError(reason(error));
        notify(reason(error));
      }
    } finally {
      if (current.stopped && editor.getSnapshot().doc.id === current.documentId) notify('本地修复已取消');
      active.current = null;
      setWorking(false);
    }
  }

  return { status, checking, error, working, connect, generate, stop, enabled };
}
