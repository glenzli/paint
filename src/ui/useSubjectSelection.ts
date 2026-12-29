import { useEffect, useRef, useState } from 'react';
import { newId } from '../editor/document';
import { type Point } from '../editor/geometry';
import { type Mask } from '../editor/mask';
import { cancelSubjectSelection, selectSubject } from '../editor/subject-selection';
import { type EditorStore } from '../editor/store';

interface Request { id: string; stopped: boolean }

export function useSubjectSelection(editor: EditorStore, documentId: string, activeTool: boolean, ready: boolean,
  receive: (mask: Mask) => void) {
  const active = useRef<Request | null>(null);
  const latest = useRef(receive);
  latest.current = receive;
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  function stop() {
    const request = active.current;
    if (!request || request.stopped) return;
    request.stopped = true;
    void cancelSubjectSelection(request.id).catch(() => undefined);
  }

  useEffect(() => {
    stop();
    setError('');
  }, [documentId, activeTool]);
  useEffect(() => () => stop(), []);

  async function choose(point: Point) {
    if (!ready || !activeTool || active.current) return;
    editor.commitPreview();
    const snapshot = editor.getSnapshot();
    const request = { id: newId(), stopped: false };
    active.current = request;
    setWorking(true);
    setError('');
    try {
      const mask = await selectSubject(snapshot.doc, point, request.id, () => request.stopped);
      if (!mask || request.stopped) return;
      const current = editor.getSnapshot();
      if (current.doc.id !== snapshot.doc.id || current.version !== snapshot.version) {
        setError('画布已更新，请重新点选主体。');
        return;
      }
      latest.current(mask);
    } catch (cause) {
      if (!request.stopped) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      active.current = null;
      setWorking(false);
    }
  }

  return { choose, stop, working, error };
}
