import { useEffect, useMemo, useState } from 'react';
import { newId, type RasterLayer } from '../editor/document';
import { changeLayer, findLayer, replaceStack } from '../editor/layers';
import { LiquifySession, type LiquifyBrush } from '../editor/liquify';
import { clipMask, type Mask } from '../editor/mask';
import { type EditorSnapshot, type EditorStore } from '../editor/store';

interface Preview {
  session: LiquifySession;
  documentId: string;
  version: number;
  compare: boolean;
  revision: number;
}

export function useLiquify(editor: EditorStore, snapshot: EditorSnapshot, notify: (message: string) => void) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [brush, setBrush] = useState<LiquifyBrush>({ mode: 'push', diameter: 128, strength: .7 });
  const active = preview && preview.documentId === snapshot.doc.id && preview.version === snapshot.version ? preview : null;
  const document = snapshot.doc;
  const session = active?.session;
  const compare = active?.compare;
  const display = useMemo(() => session && !compare
    ? { ...document, layers: changeLayer(document.layers, session.source.id, () => session.preview) }
    : undefined, [document, session, compare]);

  useEffect(() => {
    if (preview && !active) {
      setPreview(null);
      notify('画布已有新编辑，液化预览已关闭。');
    }
  }, [preview, active, notify]);

  function begin(selection: Mask | null) {
    if (active) return false;
    editor.commitPreview();
    const current = editor.getSnapshot();
    const target = findLayer(current.doc.layers, current.selectedId);
    if (target?.layer.kind === 'raster' && target.layer.surface.fill) {
      notify('填充图层可用网格或操控变形，液化需要像素图层。');
      return false;
    }
    if (!target || target.layer.kind !== 'raster' || !target.layer.visible
      || (!target.layer.surface.source && !target.layer.surface.edits.size)
      || target.parents.some(parent => parent.locked || !parent.visible)) {
      notify('请在图层面板选中要液化的可见像素图层。');
      return false;
    }
    const scope = selection ? clipMask(selection, current.doc.frame) : current.doc.frame;
    if (!scope) {
      notify('选区与画布没有重叠。');
      return false;
    }
    const session = new LiquifySession(target.layer, scope);
    setPreview({ session, documentId: current.doc.id, version: current.version, compare: false, revision: 0 });
    notify('拖动画笔推移像素，按住 Option 可局部还原。');
    return true;
  }

  function cancel() {
    setPreview(null);
    notify('已取消液化预览。');
  }

  function touched() {
    setPreview(current => current && { ...current, revision: current.revision + 1 });
  }

  function history(redo = false) {
    if (!session) return;
    session.undo(redo);
    setPreview(current => current && { ...current, compare: false, revision: current.revision + 1 });
  }

  function toggleCompare() {
    setPreview(current => current && { ...current, compare: !current.compare });
  }

  function apply() {
    if (!active?.session.changed) return;
    const current = editor.getSnapshot();
    if (current.doc.id !== active.documentId || current.version !== active.version) return;
    const source = findLayer(current.doc.layers, active.session.source.id);
    if (!source || source.layer !== active.session.source) return;
    try {
      active.session.flush();
      const { preview: warped } = active.session;
      const result: RasterLayer = {
        ...warped, id: newId(), name: warped.name.slice(0, 190) + ' · 液化', locked: false, generation: undefined, smartObject: undefined,
        clipped: warped.clipped?.map(layer => ({ ...layer, id: newId() })),
      };
      const stack = [...source.stack];
      stack.splice(source.index, 1, { ...source.layer, visible: false }, result);
      editor.edit('应用液化', doc => ({ ...doc, layers: replaceStack(doc.layers, source, stack) }), result.id);
      setPreview(null);
      notify('液化已应用到新图层，原图层可在图层面板重新显示。');
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return { active, display, brush, setBrush, begin, cancel, touched, history, toggleCompare, apply };
}
