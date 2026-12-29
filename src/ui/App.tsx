import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  Brush as BrushIcon, Check, ChevronDown, Download, Eye, FilePlus2, FolderOpen, Maximize, Minus, Moon, Plus,
  Redo2, RotateCw, Save, Sun, Undo2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { newAdjustmentEffect, numericEffect, type AdjustmentType } from '../editor/adjustments';
import { defaultBrush } from '../editor/brush';
import { type CodexMode } from '../editor/codex';
import { readCube } from '../editor/cube';
import { adjustment, blankDocument, imageDocument, layerMask, newId, pixels, rotateDocument, setLayerMask } from '../editor/document';
import { chooseFile, confirmDiscard, fileType, saveFile } from '../editor/files';
import { intersection, type Point } from '../editor/geometry';
import { clipMask, invertMask, type Mask, type MaskMode } from '../editor/mask';
import { decodeProject, encodeProject, isProject, MAX_FILE_BYTES } from '../editor/project';
import { appliesTo, readProposal, type Proposal } from '../editor/proposal';
import { ProjectRecovery, readRecovery } from '../editor/recovery';
import { loadSource } from '../editor/raster';
import { analyzeLevels, exportImage, exportSelection } from '../editor/renderer';
import { retouchLayer, type RetouchMode } from '../editor/retouch';
import { EditorStore } from '../editor/store';
import { CanvasStage, type ZoomRequest } from './CanvasStage';
import { CodexDock } from './CodexDock';
import { Action, IconButton } from './Controls';
import { brushPreset, Inspector, type Preset } from './Inspector';
import { LocalRepairPanel } from './LocalRepairPanel';
import { ProposalPanel, type ProposalReview } from './ProposalReview';
import { SubjectSelectionPanel } from './SubjectSelectionPanel';
import { hasBrushSize, isRetouch, isSelectionTool, textInput, tools, type Tool } from './tools';
import { useCodex } from './useCodex';
import { useLocalRepair } from './useLocalRepair';
import { useSubjectSelection } from './useSubjectSelection';

const native = isTauri();
const demoURL = import.meta.env.BASE_URL + 'kingfisher.png';
const brushPreference = 'paint-brush';

interface MaskEditing {
  layerId: string;
  documentId: string;
  returnTool: Tool;
  mode: 'add' | 'subtract';
  overlay: boolean;
}

function storedBrush(): { brush: typeof defaultBrush; preset: Preset } {
  try {
    const saved = JSON.parse(localStorage.getItem(brushPreference) ?? 'null');
    const brush = saved?.brush;
    if (/^#[0-9a-f]{6}$/i.test(brush?.color) && Number.isFinite(brush.size) && brush.size >= 1 && brush.size <= 256
      && Number.isFinite(brush.hardness) && brush.hardness >= 0 && brush.hardness <= 1
      && Number.isFinite(brush.opacity) && brush.opacity >= .01 && brush.opacity <= 1 && typeof brush.pressure === 'boolean') {
      return { brush, preset: saved.preset === 'soft' || saved.preset === 'pencil' ? saved.preset : 'round' };
    }
  } catch { /* Use the default preset when browser storage is unavailable. */ }
  return { brush: defaultBrush, preset: 'round' };
}

function displayName(file: File) {
  return (file.name.replace(/\.[^.]+$/, '').trim() || '未命名').slice(0, 200);
}

function imageFile(file: File) {
  return file.type ? file : new File([file], file.name, { type: fileType(file.name) });
}

function NewDocument({ close, create }: { close: () => void; create: (name: string, width: number, height: number) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  useEffect(() => dialog.current?.showModal(), []);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    try {
      create(String(data.get('name')).trim() || '未命名', Number(data.get('width')), Number(data.get('height')));
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  return <dialog ref={dialog} aria-labelledby="new-title" onCancel={event => { event.preventDefault(); close(); }}>
    <form className="new-form" onSubmit={submit}>
      <h2 id="new-title">新建画布</h2>
      <label>名称<input autoFocus name="name" defaultValue="未命名" maxLength={200} /></label>
      <div className="dimensions">
        <label>宽度（px）<input type="number" name="width" min="1" max="8192" defaultValue="1600" required /></label>
        <label>高度（px）<input type="number" name="height" min="1" max="8192" defaultValue="1200" required /></label>
      </div>
      {error && <p role="alert" className="error-text">{error}</p>}
      <div className="dialog-actions"><Action onClick={close}>取消</Action><button className="button primary" type="submit">创建</button></div>
    </form>
  </dialog>;
}

export function App() {
  const [editor] = useState(() => new EditorStore());
  const [recovery] = useState(() => new ProjectRecovery(editor));
  const recoveryStatus = useSyncExternalStore(recovery.subscribe, recovery.getStatus);
  const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const { doc } = snapshot;
  const layer = doc.layers.find(item => item.id === snapshot.selectedId);
  const [initialBrush] = useState(storedBrush);
  const [tool, setTool] = useState<Tool>('brush');
  const [brush, setBrush] = useState(initialBrush.brush);
  const [preset, setPreset] = useState<Preset>(initialBrush.preset);
  const [selection, setSelection] = useState<Mask | null>(null);
  const [selectionMode, setSelectionMode] = useState<MaskMode>('replace');
  const [maskEditing, setMaskEditing] = useState<MaskEditing | null>(null);
  const [donor, setDonor] = useState<Point | null>(null);
  const [zoom, setZoom] = useState(100);
  const [zoomRequest, setZoomRequest] = useState<ZoomRequest>({ id: 0, kind: 'fit' });
  const [message, setMessage] = useState('');
  const [starting, setStarting] = useState(native);
  const [busy, setBusy] = useState(false);
  const [gesture, setGesture] = useState(false);
  const [newDialog, setNewDialog] = useState(false);
  const [tab, setTab] = useState<'edit' | 'collaboration'>(native ? 'collaboration' : 'edit');
  const [reviews, setReviews] = useState<ProposalReview[]>([]);
  const [activeReview, setActiveReview] = useState<string>();
  const [theme, setTheme] = useState<'light' | 'dark'>(() => localStorage.getItem('paint-theme') === 'dark' ? 'dark' : 'light');
  const exportMenu = useRef<HTMLDetailsElement>(null);
  const task = useRef(false);
  const gestureRef = useRef(false);
  const applicable = reviews.filter(review => appliesTo(review.proposal, doc));
  const activeMaskEdit = layer?.mask && layer.visible && !layer.locked && tool === 'mask' && tab === 'edit'
    && maskEditing?.layerId === layer.id && maskEditing.documentId === doc.id ? maskEditing : null;
  const paintedMask = activeMaskEdit && layer ? layerMask(layer) : null;
  const pending = applicable.find(review => review.id === activeReview) ?? applicable.at(-1);
  const display = useMemo(() => pending && pending.kept.length
    ? { ...doc, layers: [...doc.layers, ...pending.proposal.layers.filter(layer => pending.kept.includes(layer.id))] } : doc, [doc, pending]);
  const codex = useCodex(doc, tab === 'collaboration', receiveProposal);
  const repair = useLocalRepair(editor, doc.id, native, tool === 'repair' || tool === 'subject', receiveProposal, setMessage);
  const subject = useSubjectSelection(editor, doc.id, tool === 'subject', Boolean(native && repair.status?.hasCredential
    && repair.status.offersSubjectSelection && !repair.checking), mask => {
    setSelection(mask);
    chooseTool('mask');
    setMessage('主体已选中，可用选区画笔添加，按住 Option 减去。');
  });

  function receiveProposal(proposal: Proposal, version: number, turnId?: string, matchesSource?: (doc: typeof snapshot.doc) => boolean) {
    const id = newId();
    setReviews(current => [...current, { id, proposal, kept: proposal.layers.map(layer => layer.id), version, turnId, matchesSource }]);
    setActiveReview(id);
  }

  useEffect(() => {
    let cancelled = false;
    let recoveryReadable = true;
    let restored = false;
    async function openInitialDocument() {
      if (native) {
        let draft: Awaited<ReturnType<typeof readRecovery>> = null;
        try { draft = await readRecovery(); }
        catch (error) {
          recoveryReadable = false;
          if (!cancelled) recovery.failed(error);
        }
        if (cancelled) return;
        if (draft) {
          restored = true;
          editor.replace(draft.doc, false, draft.selectedId);
          setTab('edit');
          setMessage('已恢复自动保存的画布');
          return;
        }
      }
      const response = await fetch(demoURL);
      if (!response.ok) throw new Error('无法读取示例扫描稿。');
      const image = await loadSource(await response.blob());
      if (cancelled || task.current || editor.getSnapshot().version !== 0) return;
      const sample = imageDocument('翠鸟 · 扫描习作', image);
      sample.layers[0].name = '原始扫描';
      sample.layers.push(adjustment(numericEffect('light', { exposure: .05 }), null, '纸面色调'), pixels('补笔', sample.frame));
      editor.replace(sample);
    }
    void openInitialDocument().catch(error => { if (!cancelled) setMessage(error instanceof Error ? error.message : String(error)); })
      .finally(() => {
        if (cancelled) return;
        if (native && recoveryReadable) recovery.start(restored);
        setStarting(false);
      });
    return () => { cancelled = true; recovery.stop(); };
  }, [editor, recovery]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('paint-theme', theme);
  }, [theme]);

  useEffect(() => {
    try { localStorage.setItem(brushPreference, JSON.stringify({ brush, preset })); }
    catch { /* The current brush remains available even without storage. */ }
  }, [brush, preset]);

  useEffect(() => {
    if (native) {
      const unsubscribe = getCurrentWindow().onCloseRequested(async event => {
        if (starting || task.current || gestureRef.current) { event.preventDefault(); return; }
        task.current = true;
        setBusy(true);
        try {
          editor.commitPreview();
          if (recovery.available) {
            if (!await recovery.flush()) {
              event.preventDefault();
              setMessage('自动保存未完成，请先手动保存项目。');
            }
          } else if (editor.getSnapshot().dirty && !await confirmDiscard(true)) event.preventDefault();
        } catch (error) {
          event.preventDefault();
          setMessage(String(error));
        } finally {
          task.current = false;
          setBusy(false);
        }
      });
      return () => { void unsubscribe.then(stop => stop()).catch(() => undefined); };
    }
    function beforeUnload(event: BeforeUnloadEvent) {
      if (editor.getSnapshot().dirty) event.preventDefault();
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [editor, recovery, starting]);

  useEffect(() => {
    function outside(event: globalThis.PointerEvent) {
      const menu = exportMenu.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    }
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, []);

  function requestZoom(kind: ZoomRequest['kind']) {
    setZoomRequest(previous => ({ kind, id: previous.id + 1 }));
  }

  function run(command: () => Promise<void>) {
    if (starting || task.current || gestureRef.current) return;
    task.current = true;
    setBusy(true);
    setMessage('');
    void command().catch(error => setMessage(error instanceof Error ? error.message : String(error)))
      .finally(() => {
        task.current = false;
        setBusy(false);
      });
  }

  async function permitReplacement() {
    return !editor.getSnapshot().dirty || await confirmDiscard();
  }

  function beginNew() {
    run(async () => {
      if (await permitReplacement()) setNewDialog(true);
    });
  }

  function replace(document: typeof doc, saved: boolean) {
    editor.replace(document, saved);
    setReviews([]);
    setSelection(null);
    setMaskEditing(null);
    setDonor(null);
    requestZoom('fit');
  }

  async function openDocument(file: File) {
    if (file.size > MAX_FILE_BYTES) throw new Error('文件超过 512 MB。');
    const project = file.name.toLowerCase().endsWith('.paintdoc') || await isProject(file);
    const next = project ? await decodeProject(file) : imageDocument(displayName(file), await loadSource(imageFile(file)));
    if (!project) next.layers.push(pixels('补笔', next.frame));
    await recovery.replaceDocument(() => replace(next, project));
    setMessage('已打开 ' + file.name);
  }

  function open() {
    run(async () => {
      const file = await chooseFile('document');
      if (file && await permitReplacement()) await openDocument(file);
    });
  }

  function placeImage() {
    run(async () => {
      const file = await chooseFile('image');
      if (!file) return;
      if (file.size > MAX_FILE_BYTES) throw new Error('文件超过 512 MB。');
      const source = await loadSource(imageFile(file));
      editor.addLayer(pixels(displayName(file), editor.getSnapshot().doc.frame, source), '置入图片');
      setTab('edit');
    });
  }

  function save() {
    run(async () => {
      editor.commitPreview();
      const current = editor.getSnapshot();
      const name = current.doc.name + '.paintdoc';
      const saved = await saveFile(await encodeProject(current.doc), name);
      if (saved) {
        editor.markSaved(current.doc.id, current.version);
        if (recovery.available) await recovery.flush();
        setMessage('已保存 ' + saved);
      }
    });
  }

  function exportFile(type: 'image/png' | 'image/jpeg') {
    if (exportMenu.current) exportMenu.current.open = false;
    run(async () => {
      editor.commitPreview();
      const current = editor.getSnapshot().doc;
      const name = current.name + (type === 'image/png' ? '.png' : '.jpg');
      const saved = await saveFile(await exportImage(current, type), name);
      if (saved) setMessage('已导出 ' + saved);
    });
  }

  function exportSelectedArea() {
    if (!selection) return;
    if (exportMenu.current) exportMenu.current.open = false;
    run(async () => {
      editor.commitPreview();
      const current = editor.getSnapshot().doc;
      const result = await exportSelection(current, selection);
      const saved = await saveFile(result.blob, current.name + ' - 选区.png');
      if (saved) setMessage('已导出 ' + saved);
    });
  }

  function copySelectionToLayer() {
    if (!selection) return;
    run(async () => {
      editor.commitPreview();
      const result = await exportSelection(editor.getSnapshot().doc, selection);
      const layer = pixels('选区副本', result.frame, await loadSource(result.blob));
      editor.edit('复制选区到新层', current => ({ ...current, layers: [...current.layers, layer] }), layer.id);
      setSelection(null);
      chooseTool('move');
    });
  }

  function addRaster() {
    const count = doc.layers.filter(item => item.kind === 'raster').length;
    editor.addLayer(pixels('图层 ' + (count + 1), doc.frame), '新建像素图层');
    setTab('edit');
  }

  function addAdjustment(type: AdjustmentType) {
    editor.addLayer(adjustment(newAdjustmentEffect(type), selection), '新建调整图层');
    setTab('edit');
  }

  function importLookup() {
    if (layer?.kind !== 'adjustment' || layer.effect.type !== 'colorLookup' || layer.locked) return;
    run(async () => {
      const file = await chooseFile('lut');
      if (!file) return;
      const cube = await readCube(file);
      editor.editLayer(layer.id, '载入颜色查找表', current => current.kind === 'adjustment' && current.effect.type === 'colorLookup'
        ? { ...current, effect: { ...current.effect, cube } } : current);
    });
  }

  function autoLevels() {
    run(async () => {
      editor.commitPreview();
      const current = editor.getSnapshot();
      const index = current.doc.layers.findIndex(item => item.id === current.selectedId);
      const selected = current.doc.layers[index];
      const mask = (selected?.kind === 'adjustment' ? selected.mask : null) ?? selection;
      const region = mask ? intersection(mask, current.doc.frame) : current.doc.frame;
      const count = selected?.kind === 'adjustment' ? index : index < 0 ? current.doc.layers.length : index + 1;
      const levels = region ? analyzeLevels({ ...current.doc, layers: current.doc.layers.slice(0, count) }, region, mask) : null;
      if (!levels) { setMessage('当前区域的色阶范围不足，无法自动调整。'); return; }
      if (selected?.kind === 'adjustment' && !selected.locked) {
        editor.editLayer(selected.id, '自动色阶', item => {
          if (item.kind !== 'adjustment' || (item.effect.type !== 'levels' && item.effect.type !== 'tone')) return item;
          const prefix = item.effect.type === 'levels' ? 'all.' : '';
          return { ...item, mask, effect: { ...item.effect, values: {
            ...item.effect.values, [prefix + 'black']: levels.black, [prefix + 'white']: levels.white,
          } } };
        });
      } else {
        editor.addLayer(adjustment(numericEffect('levels', { 'all.black': levels.black, 'all.white': levels.white }), mask, '自动色阶'), '自动色阶');
      }
    });
  }

  function moveLayer(direction: number) {
    editor.edit(direction > 0 ? '上移图层' : '下移图层', current => {
      const index = current.layers.findIndex(item => item.id === layer?.id);
      const next = index + direction;
      if (index < 0 || next < 0 || next >= current.layers.length) return current;
      const layers = [...current.layers];
      [layers[index], layers[next]] = [layers[next], layers[index]];
      return { ...current, layers };
    });
  }

  function duplicate() {
    if (!layer) return;
    const copy = { ...layer, id: newId(), name: layer.name.slice(0, 200) + ' 副本', locked: false };
    editor.addLayer(copy.kind === 'raster' ? { ...copy, surface: copy.surface.duplicate() } : copy, '复制图层');
  }

  function remove() {
    if (!layer || layer.locked) return;
    editor.edit('删除图层', current => ({ ...current, layers: current.layers.filter(item => item.id !== layer.id) }));
  }

  function applyCrop() {
    if (!selection) return;
    const frame = intersection(doc.frame, selection);
    if (!frame) return;
    editor.edit('裁切画布', current => ({ ...current, frame }));
    setSelection(null);
    setDonor(null);
    setTool('move');
    requestZoom('fit');
  }

  function rotate() {
    editor.edit('旋转画布 90°', current => rotateDocument(current, 1));
    setSelection(null);
    setDonor(null);
    requestZoom('fit');
  }

  function openProposal() {
    run(async () => {
      const file = await chooseFile('proposal');
      if (file) {
        editor.commitPreview();
        const current = editor.getSnapshot();
        receiveProposal(await readProposal(file, current.doc, selection), current.version);
      }
    });
  }

  function acceptProposal() {
    if (!pending) return;
    editor.commitPreview();
    const current = editor.getSnapshot();
    if (pending.matchesSource && current.version !== pending.version && !pending.matchesSource(current.doc)) {
      setMessage('修复区域已有新编辑，请基于当前画布重新生成。');
      setReviews(items => items.filter(item => item.id !== pending.id));
      return;
    }
    const layers = pending.proposal.layers.filter(item => pending.kept.includes(item.id));
    if (!layers.length) return;
    const editable = layer?.kind === 'raster' && layer.visible && !layer.locked ? layer
      : [...doc.layers, ...layers].reverse().find(item => item.kind === 'raster' && item.visible && !item.locked);
    const preferred = layers.find(item => item.id === pending.proposal.activeLayerId);
    editor.edit(pending.matchesSource ? '采用本地修复' : '采用协作提案', current => ({ ...current, layers: [...current.layers, ...layers] }),
      preferred?.id ?? editable?.id ?? layers.at(-1)?.id);
    const receipt = '已保留 ' + layers.map(item => item.name).join('、');
    codex.markReview(pending.turnId, receipt, layers.map(item => item.id));
    setReviews(items => items.filter(item => item.id !== pending.id));
    setMessage(receipt);
  }

  function discardProposal() {
    if (!pending) return;
    codex.markReview(pending.turnId, '已取消预览');
    setReviews(items => items.filter(item => item.id !== pending.id));
  }

  function toggleLayer(id: string) {
    setReviews(items => items.map(current => current.id === pending?.id ? {
      ...current,
      kept: current.kept.includes(id) ? current.kept.filter(item => item !== id) : [...current.kept, id],
    } : current));
  }

  function chooseTool(next: Tool) {
    setMaskEditing(null);
    setTool(next);
    setMessage('');
    if (next === 'mask' || next === 'repair') setSelectionMode('add');
    else if (next === 'select' || next === 'lasso' || next === 'crop') setSelectionMode('replace');
    if (next === 'transform' || next === 'repair' || next === 'subject' || isRetouch(next)) setTab('edit');
  }

  function beginMaskEditing() {
    if (!layer || layer.locked || !layer.visible) return;
    if (!layer.mask) {
      editor.editLayer(layer.id, '添加图层蒙版', current => current.kind === 'raster'
        ? { ...current, mask: current.surface.bounds } : setLayerMask(current, doc.frame));
    }
    setMaskEditing({ layerId: layer.id, documentId: doc.id, returnTool: tool, mode: layer.mask ? 'add' : 'subtract', overlay: true });
    setTool('mask');
    setTab('edit');
    setMessage('');
  }

  function finishMaskEditing() {
    if (activeMaskEdit) setTool(activeMaskEdit.returnTool);
    setMaskEditing(null);
  }

  function setCanvasSelection(next: Mask | null) {
    if (!activeMaskEdit) {
      setSelection(next);
      return;
    }
    if (!next || next === paintedMask) return;
    const current = editor.getSnapshot();
    if (current.doc.id !== activeMaskEdit.documentId || current.selectedId !== activeMaskEdit.layerId) return;
    editor.editLayer(activeMaskEdit.layerId, '蒙版笔画', item => item.mask && item.visible && !item.locked ? setLayerMask(item, next) : item);
  }

  function toggleInverse() {
    try { setSelection(invertMask(doc.frame, selection)); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
  }

  function performRetouch(mode: RetouchMode, points: readonly Point[], source: Point) {
    run(async () => {
      editor.commitPreview();
      const original = editor.getSnapshot().doc;
      const patch = await retouchLayer(original, mode, points, source, brush, selection);
      if (!patch) { setMessage('笔画没有覆盖可修复像素，请检查选区和取样点。'); return; }
      editor.edit(patch.name, current => ({ ...current, layers: [...current.layers, patch] }));
      setMessage('已添加 ' + patch.name + '图层');
    });
  }

  function submitMessage(message: string, mode: CodexMode) {
    if (task.current || gesture) return;
    editor.commitPreview();
    void codex.send(message, editor.getSnapshot(), selection, brush, mode);
  }

  useEffect(() => {
    const expired = reviews.filter(review => !appliesTo(review.proposal, doc));
    if (expired.length) {
      for (const review of expired) codex.markReview(review.turnId, '画布范围已更新，预览已结束');
      setReviews(items => items.filter(item => !expired.includes(item)));
    }
  }, [doc.id, doc.frame, reviews]);

  useEffect(() => {
    if (selection) {
      const next = clipMask(selection, doc.frame);
      if (next !== selection) setSelection(next);
    }
  }, [doc.frame, selection]);

  useEffect(() => {
    if (maskEditing && !activeMaskEdit) setMaskEditing(null);
  }, [maskEditing, activeMaskEdit]);

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (textInput(event.target) || starting || newDialog || busy || gesture) return;
      const key = event.key.toLowerCase();
      const command = event.metaKey || event.ctrlKey;
      if (command) {
        if (key === 'z') {
          event.preventDefault();
          if (event.shiftKey) editor.redo();
          else editor.undo();
        } else if (key === 'o') {
          event.preventDefault();
          open();
        } else if (key === 's') {
          event.preventDefault();
          save();
        } else if (key === 'n') {
          event.preventDefault();
          beginNew();
        } else if (key === 't') {
          event.preventDefault();
          chooseTool('transform');
        } else if (key === 'a') {
          event.preventDefault();
          setTool('select');
          setSelection(doc.frame);
        } else if (key === 'd') {
          event.preventDefault();
          setSelection(null);
        } else if (key === '0' || key === '1' || key === '=' || key === '-') {
          event.preventDefault();
          requestZoom(key === '0' ? 'fit' : key === '1' ? 'actual' : key === '=' ? 'in' : 'out');
        }
        return;
      }
      if (key === 'escape') {
        if (exportMenu.current?.open) exportMenu.current.open = false;
        else if (subject.working) subject.stop();
        else if (activeMaskEdit) finishMaskEditing();
        else if (tool === 'transform') chooseTool('move');
        else if (pending) discardProposal();
        else setSelection(null);
      } else if (key === 'enter' && tool === 'crop') {
        applyCrop();
      } else {
        const shortcut = tools.find(item => item.key.toLowerCase() === key);
        if (shortcut) {
          chooseTool(shortcut.id);
        }
        if (key === '[' || key === ']') setBrush(previous => ({ ...previous, size: Math.min(256, Math.max(1, previous.size + (key === '[' ? -2 : 2))) }));
      }
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  const disabled = starting || busy || gesture;
  const activeTool = tools.find(item => item.id === tool)!;
  const selectOptions = !activeMaskEdit && (isSelectionTool(tool) || tool === 'repair');
  const proposalPanel = pending && <ProposalPanel active={pending} reviews={applicable} version={snapshot.version} busy={disabled}
    choose={setActiveReview} toggle={toggleLayer} accept={() => {
      try { acceptProposal(); } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    }} discard={discardProposal} />;

  return <div className={'app-shell' + (native ? ' native' : '')}>
    <header className="titlebar" data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region><span className="brand-icon"><BrushIcon size={15} strokeWidth={2} /></span><strong>Paint</strong></div>
      <div className="document-title" data-tauri-drag-region title={doc.name}>
        <span>{doc.name}</span>{snapshot.dirty && <i aria-label="有未保存更改" />}
      </div>
      <div className="header-actions">
        <IconButton icon={Undo2} label={snapshot.undoLabel ? '撤销 ' + snapshot.undoLabel : '撤销'} onClick={() => editor.undo()} disabled={disabled || !snapshot.undoLabel} />
        <IconButton icon={Redo2} label={snapshot.redoLabel ? '重做 ' + snapshot.redoLabel : '重做'} onClick={() => editor.redo()} disabled={disabled || !snapshot.redoLabel} />
        <span className="divider" />
        <IconButton icon={FilePlus2} label="新建画布" disabled={disabled} onClick={beginNew} />
        <IconButton icon={FolderOpen} label="打开图片或项目" disabled={disabled} onClick={open} />
        <IconButton icon={Save} label="保存项目" disabled={disabled} onClick={save} />
        <span className="divider" />
        <IconButton icon={theme === 'light' ? Moon : Sun} label={theme === 'light' ? '切换深色外观' : '切换浅色外观'}
          onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')} />
        <details className="export-menu" ref={exportMenu}>
          <summary className="button primary" aria-disabled={disabled} onClick={event => { if (disabled) event.preventDefault(); }}>
            <Download size={15} />导出<ChevronDown size={12} />
          </summary>
          <div className="popup-menu">
            <button disabled={disabled} onClick={() => exportFile('image/png')}>PNG 图片</button>
            <button disabled={disabled} onClick={() => exportFile('image/jpeg')}>JPEG 图片</button>
            {selection && <button disabled={disabled} onClick={exportSelectedArea}>选区 PNG</button>}
          </div>
        </details>
      </div>
    </header>
    <main className={'workspace' + (tab === 'collaboration' ? ' with-codex' : '')}>
      <nav className="tool-rail" aria-label="绘图工具">
        {tools.map(item => <div key={item.id} className={'rail-slot' + (item.id === 'brush' || item.id === 'sample' ? ' rail-break' : '')}>
          <IconButton icon={item.icon} label={item.label + ' (' + item.key + ')'} pressed={tool === item.id} disabled={disabled}
            onClick={() => chooseTool(item.id)} />
        </div>)}
      </nav>
      <div className="canvas-column">
        <div className="tool-options" aria-label="工具选项">
          <div className="tool-options-main">
            <span className="tool-title"><activeTool.icon size={16} strokeWidth={1.75} />{activeMaskEdit ? '蒙版画笔' : activeTool.label}</span>
            <span className="divider" />
            {hasBrushSize(tool) && <>
              {tool === 'brush' && <input type="color" aria-label="前景色" value={brush.color} disabled={disabled}
                onChange={event => setBrush({ ...brush, color: event.currentTarget.value })} />}
              <label className="size-input">直径<input type="number" value={brush.size} min={1} max={256} disabled={disabled}
                onChange={event => setBrush({ ...brush, size: Math.min(256, Math.max(1, event.currentTarget.valueAsNumber || 1)) })} />px</label>
            </>}
            {activeMaskEdit && <>
              <div className="mask-paint-modes" role="group" aria-label="蒙版画笔模式">
                <button type="button" aria-pressed={activeMaskEdit.mode === 'add'} disabled={disabled}
                  onClick={() => setMaskEditing({ ...activeMaskEdit, mode: 'add' })}>添加</button>
                <button type="button" aria-pressed={activeMaskEdit.mode === 'subtract'} disabled={disabled}
                  onClick={() => setMaskEditing({ ...activeMaskEdit, mode: 'subtract' })}>减去</button>
              </div>
              <IconButton icon={Eye} label="显示蒙版覆盖" pressed={activeMaskEdit.overlay} disabled={disabled}
                onClick={() => setMaskEditing({ ...activeMaskEdit, overlay: !activeMaskEdit.overlay })} />
              <Action icon={Check} onClick={finishMaskEditing} disabled={disabled}>完成蒙版编辑</Action>
            </>}
            {tool === 'crop' && <Action icon={Check} primary onClick={applyCrop} disabled={disabled || !selection}>应用裁切</Action>}
            {selectOptions && <>
              <select aria-label="选区组合方式" value={selectionMode} disabled={disabled}
                onChange={event => setSelectionMode(event.currentTarget.value as MaskMode)}>
                <option value="replace">替换选区</option><option value="add">添加选区</option><option value="subtract">减去选区</option>
              </select>
              <label className="size-input selection-feather">羽化<input type="number" aria-label="选区羽化" min={0} max={500} value={selection?.feather ?? 0}
                disabled={!selection || disabled} onChange={event => {
                  const feather = Math.min(500, Math.max(0, event.currentTarget.valueAsNumber || 0));
                  setSelection(current => current && { ...current, feather });
                }} />px</label>
              <button className="text-button" disabled={disabled} onClick={toggleInverse}>反选</button>
              <button className="text-button" disabled={!selection || disabled} onClick={() => setSelection(null)}>取消选区</button>
              {selection && <button className="text-button" disabled={disabled} onClick={copySelectionToLayer}>选区复制到新层</button>}
            </>}
            {isRetouch(tool) && (donor ? <button className="text-button" disabled={disabled} onClick={() => setDonor(null)}>重新取样</button>
              : <span className="secondary">单击设取样点</span>)}
          </div>
          <IconButton icon={RotateCw} label="旋转画布 90°" onClick={rotate} disabled={disabled} />
        </div>
        <CanvasStage doc={display} revision={snapshot.version} selected={layer?.kind === 'raster' ? layer : undefined} editor={editor} tool={tool} brush={brush}
          selection={paintedMask ?? selection} setSelection={setCanvasSelection} selectionMode={activeMaskEdit?.mode ?? selectionMode}
          fillSelection={Boolean(activeMaskEdit)} hideSelection={activeMaskEdit ? !activeMaskEdit.overlay : Boolean(pending?.matchesSource) && tool !== 'mask' && tool !== 'subject'}
          donor={donor} setDonor={setDonor} onRetouch={performRetouch} onSubject={point => void subject.choose(point)} onZoom={setZoom} zoomRequest={zoomRequest} busy={starting || busy}
          onGesture={value => { gestureRef.current = value; recovery.gesture(value); setGesture(value); }} onMessage={setMessage} onColor={color => { setBrush(previous => ({ ...previous, color })); setTool('brush'); }}
          onDrop={file => run(async () => { if (await permitReplacement()) await openDocument(file); })} />
      </div>
      <Inspector snapshot={snapshot} editor={editor} layer={layer} selection={selection}
        loadMask={mask => { setSelection(mask); chooseTool('mask'); }} editLayerMask={beginMaskEditing}
        editingMask={Boolean(activeMaskEdit)} tool={tool} brush={brush} setBrush={setBrush}
        preset={preset} onPreset={value => { setPreset(value); setBrush(brushPreset(brush, value)); }}
        addRaster={addRaster} addAdjustment={addAdjustment} addLocalAdjustment={type => { addAdjustment(type); setSelection(null); }}
        placeImage={placeImage} autoLevels={autoLevels} importLookup={importLookup}
        duplicate={duplicate} remove={remove} moveLayer={moveLayer} busy={disabled}
        tab={tab} setTab={setTab} proposalPanel={proposalPanel} repairPanel={<LocalRepairPanel repair={repair} selection={selection} proposalPanel={proposalPanel} />}
        subjectPanel={<SubjectSelectionPanel connection={repair} subject={subject} />}
        collaboration={<CodexDock key={codex.conversationId} codex={codex} selection={selection} busy={disabled}
          submitMessage={submitMessage} reviewId={pending?.id} proposalPanel={proposalPanel} readProposal={openProposal}
          layers={doc.layers} selectLayer={id => editor.select(id)} />} />
    </main>
    <footer className="statusbar">
      <div className="status-left">
        <span className="image-size">{doc.frame.width} × {doc.frame.height} px</span><span className="divider" />
        <span role="status" className="status-message">{starting ? '正在打开画布…' : busy ? '正在处理…' : subject.working ? 'SAM 主体选择中…'
          : repair.working ? '本地 AI 修复中…' : pending ? '提案预览 · ' + pending.kept.length + ' 层' : message || (snapshot.dirty ? '有未保存的更改' : '就绪')}</span>
        {recoveryStatus.state !== 'idle' && <span className={'recovery-status' + (recoveryStatus.state === 'error' ? ' error-text' : '')}
          title={recoveryStatus.state === 'error' ? recoveryStatus.message : undefined} role="status">
          {recoveryStatus.state === 'saved' ? '已自动保存' : recoveryStatus.state === 'error' ? '自动保存不可用' : '正在自动保存…'}
        </span>}
      </div>
      <div className="zoom-actions">
        <IconButton icon={Minus} label="缩小" onClick={() => requestZoom('out')} />
        <button className="text-button zoom-value" title="实际像素" onClick={() => requestZoom('actual')}>{zoom}%</button>
        <IconButton icon={Plus} label="放大" onClick={() => requestZoom('in')} />
        <span className="divider" />
        <button className="text-button fit-button" onClick={() => requestZoom('fit')}><Maximize size={13} />适应</button>
      </div>
    </footer>
    {newDialog && <NewDocument close={() => setNewDialog(false)} create={(name, width, height) => {
      const next = blankDocument(name, width, height);
      run(() => recovery.replaceDocument(() => replace(next, false)));
    }} />}
  </div>;
}
