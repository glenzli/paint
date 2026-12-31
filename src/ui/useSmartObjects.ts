import { useState } from 'react';
import { type PaintDocument } from '../editor/document';
import { findLayer, replaceStack } from '../editor/layers';
import { embedLayer, forkObjectDocument, refreshSmartObject } from '../editor/smart-object';
import { EditorStore } from '../editor/store';

interface ObjectEdit {
  editor: EditorStore;
  baseline: PaintDocument;
  initialVersion: number;
  parentId: string;
  instanceId: string;
}

export function useSmartObjects(parent: EditorStore) {
  const [session, setSession] = useState<ObjectEdit | null>(null);

  async function convert() {
    parent.commitPreview();
    const before = parent.getSnapshot();
    const target = findLayer(before.doc.layers, before.selectedId);
    if (!target || target.layer.kind === 'adjustment' || target.parents.some(layer => layer.locked)) return false;
    const instance = await embedLayer(before.doc, target.layer);
    const current = parent.getSnapshot();
    if (current.doc.id !== before.doc.id || current.version !== before.version) {
      throw new Error('画布已有新编辑，请重新转换。');
    }
    const stack = target.stack.slice();
    stack[target.index] = instance;
    parent.edit('转换为智能对象', doc => ({ ...doc, layers: replaceStack(doc.layers, target, stack) }), instance.id);
    return true;
  }

  function open(id: string) {
    if (session) return false;
    parent.commitPreview();
    const current = parent.getSnapshot();
    const target = findLayer(current.doc.layers, id);
    if (target?.layer.kind !== 'raster' || !target.layer.smartObject || target.parents.some(layer => layer.locked)) return false;
    parent.select(id);
    const editor = new EditorStore();
    const baseline = forkObjectDocument(target.layer.smartObject);
    editor.replace(baseline);
    setSession({ editor, baseline, initialVersion: editor.getSnapshot().version, parentId: current.doc.id, instanceId: id });
    return true;
  }

  function close() { setSession(null); }

  async function apply() {
    if (!session) return;
    session.editor.commitPreview();
    const draft = session.editor.getSnapshot();
    if (!draft.dirty && draft.version === session.initialVersion) {
      close();
      return;
    }
    const before = parent.getSnapshot();
    const instance = findLayer(before.doc.layers, session.instanceId)?.layer;
    if (before.doc.id !== session.parentId || instance?.kind !== 'raster'
      || instance.smartObject?.projectId !== session.baseline.projectId) {
      throw new Error('主画布中的智能对象已有变化。');
    }
    const update = await refreshSmartObject(instance, session.baseline, draft.doc);
    const current = parent.getSnapshot();
    const edited = session.editor.getSnapshot();
    if (current.doc.id !== before.doc.id || current.version !== before.version || edited.version !== draft.version
      || edited.planVersion !== draft.planVersion) {
      throw new Error('对象或主画布已有新编辑，请再次应用。');
    }
    parent.edit('更新智能对象内容', update, session.instanceId);
    close();
  }

  return { session, editor: session?.editor ?? parent, convert, open, close, apply };
}
