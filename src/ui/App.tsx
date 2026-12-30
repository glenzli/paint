import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  Brush as BrushIcon, Check, ChevronDown, Download, Eye, FilePlus2, FolderOpen, Maximize, Minus, Moon, Plus,
  Redo2, RotateCw, Save, Sun, Undo2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type SetStateAction } from 'react';
import { newAdjustmentEffect, numericEffect, type AdjustmentType } from '../editor/adjustments';
import { type Brush } from '../editor/brush';
import { BRUSH_PREFERENCE_KEY, readBrushPreferences } from '../editor/brush-library';
import { type CodexMode } from '../editor/codex';
import { colorAvailable, defaultPrintSetup, exportColorTiff, exportWideImage, prepareColorProof, readPrintProfile, type ColorProof, type PrintSetup } from '../editor/color';
import { readCube } from '../editor/cube';
import { adjustment, blankDocument, group, imageDocument, layerMask, lettering, newId, pixels, promoteP3Layers, retainDocument, rotateDocument, setLayerMask,
  type Layer } from '../editor/document';
import { chooseDocument, chooseFile, confirmDiscard, fileExtension, fileType, prepareFileSave, projectExtension, saveFile } from '../editor/files';
import { intersection, pixelRect, type Point } from '../editor/geometry';
import { appendClips, changeLayer, clipRecipient, cloneLayer, findLayer, isAdjustment, listLayers, replaceStack } from '../editor/layers';
import { repairCropMatches } from '../editor/local-repair';
import { clipMask, invertMask, type Mask, type MaskMode } from '../editor/mask';
import { adoptPlanLayers, appliedPlanLayers, MAX_PLANS, previewPlan, sameFrame, styleSourceStale, type RepairSource, type SavedPlan } from '../editor/plans';
import { MAX_PSB_BYTES } from '../editor/photoshop-wide-export';
import { decodeProject, encodeProject, MAX_FILE_BYTES, MAX_PROJECT_BYTES } from '../editor/project';
import { appliesTo, readProposal, type Proposal } from '../editor/proposal';
import { ProjectRecovery, readRecovery } from '../editor/recovery';
import { loadP3Source, loadSource } from '../editor/raster';
import { analyzeLevels, exportImage, exportP3Pixels, exportSelection, selectionRegion } from '../editor/renderer';
import { retouchLayer, type RetouchMode } from '../editor/retouch';
import { EditorStore } from '../editor/store';
import { styleStrengths, type StyleProfile } from '../editor/style-library';
import { prepareStyleTransfer, styleProposal, type StyleTransferOptions } from '../editor/style-transfer';
import { defaultTextStyle } from '../editor/text';
import { is16BitPng, P3_16, workingHex } from '../editor/wide-color';
import { CanvasStage, type ZoomRequest } from './CanvasStage';
import { CodexDock } from './CodexDock';
import { ColorPanel } from './ColorPanel';
import { Action, IconButton } from './Controls';
import { Inspector, type InspectorTab } from './Inspector';
import { LocalRepairPanel } from './LocalRepairPanel';
import { ProposalPanel } from './ProposalReview';
import { StyleStudio } from './StyleStudio';
import { SubjectSelectionPanel } from './SubjectSelectionPanel';
import { hasBrushSize, isRetouch, isSelectionTool, textInput, tools, type Tool } from './tools';
import { useCodex } from './useCodex';
import { useLocalRepair } from './useLocalRepair';
import { useStyleStudio } from './useStyleStudio';
import { useSubjectSelection } from './useSubjectSelection';

const native = isTauri();
const demoURL = import.meta.env.BASE_URL + 'kingfisher.png';
const emptyPlans: SavedPlan[] = [];

interface MaskEditing {
  layerId: string;
  documentId: string;
  returnTool: Tool;
  mode: 'add' | 'subtract';
  overlay: boolean;
}

function displayName(file: { name: string }) {
  return (file.name.replace(/\.[^.]+$/, '').trim() || '未命名').slice(0, 200);
}

function imageFile(file: File) {
  return file.type ? file : new File([file], file.name, { type: fileType(file.name) });
}

function NewDocument({ close, create, wideAvailable }: { close: () => void; wideAvailable: boolean;
  create: (name: string, width: number, height: number, workingSpace?: typeof P3_16) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  useEffect(() => dialog.current?.showModal(), []);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    try {
      create(String(data.get('name')).trim() || '未命名', Number(data.get('width')), Number(data.get('height')),
        data.get('working') === P3_16 ? P3_16 : undefined);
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
      {wideAvailable && <label>色彩工作空间<select name="working" aria-label="色彩工作空间">
        <option value="srgb">sRGB · 8 位</option><option value={P3_16}>Display P3 · 16 位</option>
      </select></label>}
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
  const location = findLayer(doc.layers, snapshot.selectedId);
  const layer = location?.layer;
  const allLayers = useMemo(() => listLayers(doc.layers), [doc.layers]);
  const parentLocked = location?.parents.some(item => item.locked) ?? false;
  const parentHidden = location?.parents.some(item => !item.visible) ?? false;
  const [tool, setTool] = useState<Tool>('brush');
  const [brushPreferences, setBrushPreferences] = useState(readBrushPreferences);
  const { brush } = brushPreferences;
  function setBrush(next: SetStateAction<Brush>) {
    setBrushPreferences(previous => ({ ...previous, brush: typeof next === 'function' ? next(previous.brush) : next }));
  }
  const [selection, setSelection] = useState<Mask | null>(null);
  const [selectionMode, setSelectionMode] = useState<MaskMode>('replace');
  const [maskEditing, setMaskEditing] = useState<MaskEditing | null>(null);
  const [donor, setDonor] = useState<Point | null>(null);
  const [zoom, setZoom] = useState(100);
  const [zoomRequest, setZoomRequest] = useState<ZoomRequest>({ id: 0, kind: 'fit' });
  const [message, setMessage] = useState('');
  const [starting, setStarting] = useState(native);
  const [busy, setBusy] = useState(false);
  const [transfer, setTransfer] = useState('');
  const [gesture, setGesture] = useState(false);
  const [newDialog, setNewDialog] = useState(false);
  const [tab, setTab] = useState<InspectorTab>(native ? 'collaboration' : 'edit');
  const [activeReview, setActiveReview] = useState<string | null>(null);
  const [desktopColor, setDesktopColor] = useState(false);
  const [showPrintProof, setShowPrintProof] = useState(false);
  const proofCache = useRef(new WeakMap<PrintSetup, { srgb?: ColorProof; p3?: ColorProof }>());
  const [theme, setTheme] = useState<'light' | 'dark'>(() => localStorage.getItem('paint-theme') === 'dark' ? 'dark' : 'light');
  const exportMenu = useRef<HTMLDetailsElement>(null);
  const closeProjectSnapshot = useRef<(() => Promise<void>) | undefined>(undefined);
  const task = useRef(false);
  const transferring = useRef(false);
  const gestureRef = useRef(false);
  const plans = doc.plans ?? emptyPlans;
  const wide = doc.workingSpace === P3_16;
  const printSetup = doc.printSetup ?? defaultPrintSetup;
  const printLookup = proofCache.current.get(printSetup)?.[wide ? 'p3' : 'srgb'];
  const printProof = showPrintProof ? printLookup : undefined;
  const activeMaskEdit = layer?.mask && layer.visible && !layer.locked && !parentHidden && !parentLocked && tool === 'mask' && tab === 'edit'
    && maskEditing?.layerId === layer.id && maskEditing.documentId === doc.id ? maskEditing : null;
  const paintedMask = activeMaskEdit && layer ? layerMask(layer) : null;
  const pending = plans.find(plan => plan.id === activeReview);
  const applied = useMemo(() => appliedPlanLayers(doc.layers, pending), [doc.layers, pending]);
  const display = useMemo(() => previewPlan(doc, pending), [doc, pending]);
  const codex = useCodex(doc, tab !== 'edit', receiveProposal);
  const styleStudio = useStyleStudio(tab === 'style', codex);
  const repair = useLocalRepair(editor, doc.id, native, tool === 'repair' || tool === 'subject', receiveProposal, setMessage);
  const subject = useSubjectSelection(editor, doc.id, tool === 'subject', Boolean(native && repair.status?.hasCredential
    && repair.status.offersSubjectSelection && !repair.checking), mask => {
    setSelection(mask);
    chooseTool('mask');
    setMessage('主体已选中，可用选区画笔添加，按住 Option 减去。');
  });

  function receiveProposal(proposal: Proposal, turnId?: string, repairSource?: RepairSource) {
    const currentDocument = editor.getSnapshot().doc;
    if (!appliesTo(proposal, currentDocument)) throw new Error('画布范围已更新，请基于当前画布重新生成。');
    const { name, frame, layers, activeLayerId, selection, styleSource } = proposal;
    const id = newId();
    editor.editPlans(current => {
      const names = new Set(current.map(plan => plan.name));
      let title = name;
      for (let suffix = 2; names.has(title); suffix++) title = `${name} ${suffix}`;
      return [...current, { id, name: title, frame, layers, selected: layers.map(layer => layer.id), adopted: [],
        activeLayerId, selection, turnId, repairSource, styleSource }];
    });
    if (styleSource && styleSource !== currentDocument.artworkRevision) {
      setMessage('已保留画风候选供对照。画布已有新编辑，采纳前请重新生成。');
    } else if (!gestureRef.current) choosePlan(id);
  }

  useEffect(() => {
    if (!native) return;
    void colorAvailable().then(setDesktopColor).catch(() => undefined);
  }, []);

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
    return () => {
      cancelled = true;
      recovery.stop();
      void closeProjectSnapshot.current?.();
      closeProjectSnapshot.current = undefined;
    };
  }, [editor, recovery]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('paint-theme', theme);
  }, [theme]);

  useEffect(() => {
    try { localStorage.setItem(BRUSH_PREFERENCE_KEY, JSON.stringify(brushPreferences)); }
    catch { /* The current brush remains available even without storage. */ }
  }, [brushPreferences]);

  useEffect(() => {
    if (native) {
      const unsubscribe = getCurrentWindow().onCloseRequested(async event => {
        if (starting || task.current || transferring.current || gestureRef.current) { event.preventDefault(); return; }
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

  function transferFile(status: string, command: () => Promise<void>) {
    if (starting || task.current || transferring.current || gestureRef.current) return;
    transferring.current = true;
    setTransfer(status);
    setMessage('');
    void command().catch(error => setMessage(error instanceof Error ? error.message : String(error)))
      .finally(() => {
        transferring.current = false;
        setTransfer('');
      });
  }

  async function permitReplacement() {
    return !transferring.current && (!editor.getSnapshot().dirty || await confirmDiscard());
  }

  function beginNew() {
    if (transferring.current) return;
    run(async () => {
      if (await permitReplacement()) setNewDialog(true);
    });
  }

  function replace(document: typeof doc, saved: boolean, closeSnapshot?: () => Promise<void>) {
    editor.replace(document, saved);
    void closeProjectSnapshot.current?.();
    closeProjectSnapshot.current = closeSnapshot;
    setActiveReview(null);
    setShowPrintProof(false);
    setSelection(null);
    setMaskEditing(null);
    setDonor(null);
    requestZoom('fit');
  }

  async function openDocument(file: File, useP3 = false) {
    const format = fileExtension(file.name);
    const limit = format === projectExtension ? MAX_PROJECT_BYTES : format === 'psb' ? MAX_PSB_BYTES : MAX_FILE_BYTES;
    if (file.size > limit) throw new Error('文件超过可打开的大小。');
    if (format === 'ora' || format === 'psd' || format === 'psb') {
      const decode = format === 'ora' ? (await import('../editor/openraster')).decodeOpenRaster
        : (await import('../editor/photoshop')).decodePhotoshop;
      const { doc, warnings } = await decode(file, displayName(file));
      await recovery.replaceDocument(() => replace(doc, true));
      setMessage('已打开 ' + file.name + (warnings.length ? ' · ' + warnings.join('、') : ''));
      return;
    }
    const project = format === projectExtension;
    const precision = !project && desktopColor && (useP3 || format === 'tiff' || format === 'tif' || await is16BitPng(file));
    const next = project ? await decodeProject(file) : imageDocument(displayName(file), await (precision ? loadP3Source(imageFile(file)) : loadSource(imageFile(file))));
    if (!project) next.layers.push(pixels('补笔', next.frame, undefined, precision));
    await recovery.replaceDocument(() => replace(next, project));
    setMessage('已打开 ' + file.name);
  }

  function open() {
    if (transferring.current) return;
    run(async () => {
      const source = await chooseDocument();
      if (!source) return;
      let retained = false;
      try {
        if (!await permitReplacement()) return;
        const format = fileExtension(source.name);
        if (format === projectExtension) {
          const next = await decodeProject(source.project);
          await recovery.replaceDocument(() => {
            replace(next, true, source.snapshot ? source.close : undefined);
            retained = source.snapshot;
          });
          setMessage('已打开 ' + source.name);
        } else if (format === 'psb' && source.size > MAX_FILE_BYTES) {
          const { decodeLargePhotoshop } = await import('../editor/photoshop');
          const { doc, warnings } = await decodeLargePhotoshop(source, displayName(source));
          await recovery.replaceDocument(() => replace(doc, true));
          setMessage('已打开 ' + source.name + (warnings.length ? ' · ' + warnings.join('、') : ''));
        } else await openDocument(await source.file());
      } finally {
        if (!retained) await source.close();
      }
    });
  }

  function openWide() {
    if (transferring.current) return;
    run(async () => {
      const file = await chooseFile('image');
      if (file && await permitReplacement()) await openDocument(file, true);
    });
  }

  function promoteWorkingSpace() {
    run(async () => {
      editor.commitPreview();
      const current = editor.getSnapshot().doc;
      const layers = await promoteP3Layers(current.layers);
      editor.edit('转换为 Display P3 16 位', doc => ({ ...doc, layers, workingSpace: P3_16 }));
      setShowPrintProof(false);
      setMessage('已转换为 Display P3 16 位。原图保留在工程中。');
    });
  }

  function placeImage() {
    run(async () => {
      const file = await chooseFile('image');
      if (!file) return;
      if (file.size > MAX_FILE_BYTES) throw new Error('文件超过 512 MB。');
      const source = await (wide ? loadP3Source(imageFile(file)) : loadSource(imageFile(file)));
      editor.addLayer(pixels(displayName(file), editor.getSnapshot().doc.frame, source), '置入图片');
      setTab('edit');
    });
  }

  function save() {
    transferFile('正在保存项目…', async () => {
      editor.commitPreview();
      const current = editor.getSnapshot();
      const snapshot = retainDocument(current.doc);
      let destination;
      try {
        destination = await prepareFileSave(current.doc.name + '.' + projectExtension);
        if (!destination) return;
        const blob = await encodeProject(snapshot.doc);
        snapshot.release();
        await destination.write(blob);
        editor.markSaved(current);
        if (recovery.available && !editor.getSnapshot().dirty) await recovery.flush();
        setMessage('已保存 ' + destination.name);
      } catch (error) {
        await destination?.cancel().catch(() => undefined);
        throw error;
      } finally {
        snapshot.release();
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

  async function cachedProof(setup: PrintSetup) {
    const space = wide ? 'p3' : 'srgb';
    const entry = proofCache.current.get(setup) ?? {};
    const current = entry[space];
    if (current) return current;
    const ready = await prepareColorProof(setup, wide);
    entry[space] = ready;
    proofCache.current.set(setup, entry);
    return ready;
  }

  function togglePrintProof() {
    if (printProof) {
      setShowPrintProof(false);
      return;
    }
    run(async () => {
      await cachedProof(printSetup);
      setShowPrintProof(true);
    });
  }

  async function savePrintSetup(setup: PrintSetup) {
    await cachedProof(setup);
    editor.edit('更改印刷打样设置', current => ({ ...current, printSetup: setup }));
  }

  function choosePrintProfile() {
    run(async () => {
      const file = await chooseFile('icc');
      if (!file) return;
      const profile = await readPrintProfile(file.name, file);
      await savePrintSetup({ ...printSetup, profile });
    });
  }

  function exportTiff(space: 'rgb' | 'cmyk' | 'png') {
    if (exportMenu.current) exportMenu.current.open = false;
    run(async () => {
      editor.commitPreview();
      const current = editor.getSnapshot().doc;
      const setup = current.printSetup ?? defaultPrintSetup;
      const saved = current.workingSpace === P3_16
        ? await exportWideImage(current.name, current.frame.width, current.frame.height, await exportP3Pixels(current),
          space === 'rgb' ? 'tiff' : space, setup)
        : space !== 'png' && await exportColorTiff(current.name, await exportImage(current, 'image/png'), space, setup);
      if (saved) setMessage('已导出 ' + saved);
    });
  }

  function exportLayered(format: 'ora' | 'psd' | 'psb') {
    if (exportMenu.current) exportMenu.current.open = false;
    if (format === 'ora') {
      run(async () => {
        editor.commitPreview();
        const doc = editor.getSnapshot().doc;
        const { encodeOpenRaster } = await import('../editor/openraster');
        const saved = await saveFile(await encodeOpenRaster(doc), doc.name + '.ora');
        if (saved) setMessage('已导出 ' + saved);
      });
      return;
    }
    transferFile('正在导出 ' + format.toUpperCase() + '…', async () => {
      editor.commitPreview();
      const snapshot = retainDocument(editor.getSnapshot().doc);
      let destination;
      try {
        destination = await prepareFileSave(snapshot.doc.name + '.' + format);
        if (!destination) return;
        const { encodePhotoshop, photoshopExportWarnings } = await import('../editor/photoshop');
        const encoding = encodePhotoshop(snapshot.doc, format, () => gestureRef.current, destination.staged);
        snapshot.release();
        const blob = await encoding;
        if (blob) await destination.write(blob);
        const warnings = photoshopExportWarnings(snapshot.doc);
        setMessage('已导出 ' + destination.name + (warnings.length ? ' · ' + warnings.join('、') : ''));
      } catch (error) {
        await destination?.cancel().catch(() => undefined);
        throw error;
      } finally {
        snapshot.release();
      }
    });
  }

  function exportSelectedArea() {
    if (!selection) return;
    if (exportMenu.current) exportMenu.current.open = false;
    run(async () => {
      editor.commitPreview();
      const current = editor.getSnapshot().doc;
      if (current.workingSpace === P3_16) {
        const { frame, mask } = selectionRegion(current, selection);
        const samples = await exportP3Pixels(current, frame, mask);
        const saved = await exportWideImage(current.name + ' - 选区', frame.width, frame.height, samples, 'png', defaultPrintSetup);
        if (saved) setMessage('已导出 ' + saved);
        return;
      }
      const result = await exportSelection(current, selection);
      const saved = await saveFile(result.blob, current.name + ' - 选区.png');
      if (saved) setMessage('已导出 ' + saved);
    });
  }

  function copySelectionToLayer() {
    if (!selection) return;
    run(async () => {
      editor.commitPreview();
      const doc = editor.getSnapshot().doc;
      let layer;
      if (doc.workingSpace === P3_16) {
        const { frame, mask } = selectionRegion(doc, selection);
        const samples = await exportP3Pixels(doc, frame, mask);
        layer = pixels('选区副本', frame, undefined, true);
        for (const key of layer.surface.keys(layer.surface.bounds)) {
          const tile = layer.surface.editableTile(key);
          if (tile.kind !== 'p3') throw new Error('无法分配 16 位选区区块。');
          const { x, y, width, height } = tile.rect;
          for (let row = 0; row < height; row++) {
            const start = ((y + row) * frame.width + x) * 4;
            tile.pixels.set(samples.subarray(start, start + width * 4), row * width * 4);
          }
        }
      } else {
        const result = await exportSelection(doc, selection);
        layer = pixels('选区副本', result.frame, await loadSource(result.blob));
      }
      editor.edit('复制选区到新层', current => ({ ...current, layers: [...current.layers, layer] }), layer.id);
      setSelection(null);
      chooseTool('move');
    });
  }

  function addRaster() {
    const count = allLayers.filter(item => item.kind === 'raster').length;
    editStack(() => editor.addLayer(pixels('图层 ' + (count + 1), doc.frame, undefined, wide), '新建像素图层'));
  }

  function addAdjustment(type: AdjustmentType) {
    editStack(() => editor.addLayer(adjustment(newAdjustmentEffect(type), selection), '新建调整图层'));
  }

  function editStack(edit: () => void) {
    try {
      edit();
      setTab('edit');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }

  function addText(at: Point) {
    const origin = { x: Math.round(at.x), y: Math.round(at.y) };
    const color = wide ? workingHex(brush.color, false) : brush.color;
    editStack(() => editor.addLayer(lettering(origin, { ...defaultTextStyle, color }), '新建文字图层'));
    setTool('text');
  }

  function addGroup(wrap = false) {
    if (parentLocked) return;
    const name = '图层组 ' + (allLayers.filter(item => item.kind === 'group').length + 1);
    if (wrap && location && !location.clipped) {
      const wrapped = group(name, [location.layer]);
      const stack = [...location.stack];
      stack[location.index] = wrapped;
      editStack(() => editor.edit('将图层编组', current => ({ ...current, layers: replaceStack(current.layers, location, stack) }), wrapped.id));
    } else {
      editStack(() => editor.addLayer(group(name), '新建图层组'));
    }
  }

  function clipLayer(type: AdjustmentType) {
    if (!layer || layer.kind === 'adjustment' || parentLocked) return;
    const clip = adjustment(newAdjustmentEffect(type), selection);
    editStack(() => editor.edit('新建剪贴调整', current => ({
      ...current, layers: appendClips(current.layers, layer.id, [clip]),
    }), clip.id));
  }

  function toggleClipping() {
    if (!location || location.layer.kind !== 'adjustment' || layer?.locked || parentLocked) return;
    const adjustmentLayer = location.layer;
    if (location.clipped) {
      const owner = findLayer(doc.layers, location.parents.at(-1)?.id);
      if (!owner || owner.layer.kind === 'adjustment') return;
      const stack = [...owner.stack];
      stack.splice(owner.index, 1, { ...owner.layer, clipped: owner.layer.clipped?.filter(item => item.id !== adjustmentLayer.id) }, adjustmentLayer);
      editStack(() => editor.edit('解除剪贴', current => ({ ...current, layers: replaceStack(current.layers, owner, stack) })));
      return;
    }
    const target = location.stack[location.index - 1];
    if (!target || target.kind === 'adjustment') return;
    const stack = [...location.stack];
    stack.splice(location.index - 1, 2, appendClips([target], target.id, [adjustmentLayer])[0]);
    editStack(() => editor.edit('剪贴到下方图层', current => ({ ...current, layers: replaceStack(current.layers, location, stack) })));
  }

  function transferLayer(groupId: string | null) {
    if (!location || location.clipped || location.layer.locked || parentLocked) return;
    const parent = location.parents.at(-1);
    const siblings = location.stack.filter(item => item.id !== location.layer.id);
    if (groupId) {
      const target = siblings.find(item => item.id === groupId && item.kind === 'group');
      if (target?.kind !== 'group' || target.locked) return;
      const stack = changeLayer(siblings, target.id, () => ({ ...target, children: [...target.children, location.layer] }));
      editStack(() => editor.edit('移入图层组', current => ({ ...current, layers: replaceStack(current.layers, location, stack) })));
    } else if (parent?.kind === 'group') {
      const owner = findLayer(doc.layers, parent.id);
      if (!owner) return;
      const stack = [...owner.stack];
      stack.splice(owner.index, 1, { ...parent, children: siblings }, location.layer);
      editStack(() => editor.edit('移出图层组', current => ({ ...current, layers: replaceStack(current.layers, owner, stack) })));
    }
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
      const active = findLayer(current.doc.layers, current.selectedId);
      const selected = active?.layer;
      const mask = (selected?.kind === 'adjustment' ? selected.mask : null) ?? selection;
      const region = mask ? intersection(mask, current.doc.frame) : current.doc.frame;
      const owner = active?.clipped ? active.parents.at(-1) : undefined;
      const layers: Layer[] = owner ? [{ ...owner, visible: true, opacity: 1, blendMode: undefined, clipped: owner.clipped?.slice(0, active?.index) }]
        : active ? active.stack.slice(0, active.index + (selected?.kind === 'adjustment' ? 0 : 1)) : current.doc.layers;
      const levels = region ? analyzeLevels({ ...current.doc, layers }, region, mask) : null;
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
    if (!location || parentLocked) return;
    editStack(() => editor.edit(direction > 0 ? '上移图层' : '下移图层', current => {
      const { index, stack } = location;
      const next = index + direction;
      if (next < 0 || next >= stack.length) return current;
      const updated = [...stack];
      [updated[index], updated[next]] = [updated[next], updated[index]];
      return { ...current, layers: replaceStack(current.layers, location, updated) };
    }));
  }

  function duplicate() {
    if (!layer || !location || parentLocked) return;
    editStack(() => {
      const copy = { ...cloneLayer(layer), name: layer.name.slice(0, 200) + ' 副本', locked: false };
      const stack = [...location.stack];
      stack.splice(location.index + 1, 0, copy);
      editor.edit('复制图层', current => ({ ...current, layers: replaceStack(current.layers, location, stack) }), copy.id);
    });
  }

  function remove() {
    if (!layer || !location || layer.locked || parentLocked) return;
    const stack = location.stack.filter(item => item.id !== layer.id);
    editStack(() => editor.edit('删除图层', current => ({ ...current, layers: replaceStack(current.layers, location, stack) }),
      stack[Math.max(0, location.index - 1)]?.id ?? location.parents.at(-1)?.id));
  }

  function applyCrop() {
    if (!selection) return;
    const frame = intersection(doc.frame, pixelRect(selection, { x: selection.x + selection.width, y: selection.y + selection.height }));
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
        receiveProposal(await readProposal(file, current.doc, selection, brushPreferences));
      }
    });
  }

  function acceptProposal() {
    if (!pending) return;
    run(async () => {
      editor.commitPreview();
      const checked = editor.getSnapshot();
      if (pending.repairSource && !await repairCropMatches(checked.doc, pending.repairSource)) {
        throw new Error('修复区域已有新编辑，请基于当前画布重新生成。');
      }
      const current = editor.getSnapshot();
      const plan = current.doc.plans?.find(item => item.id === pending.id);
      if (!plan || current.doc.id !== checked.doc.id || current.version !== checked.version) return;
      const result = adoptPlanLayers(current.doc, plan);
      if (!result) return;
      const { layers, target, primary } = result;
      let adopted = result.doc;
      if (current.doc.workingSpace === P3_16) {
        for (const normalized of await promoteP3Layers(layers)) {
          adopted = { ...adopted, layers: changeLayer(adopted.layers, normalized.id, () => normalized) };
        }
      }
      const latest = editor.getSnapshot();
      if (latest.doc.id !== current.doc.id || latest.version !== current.version || latest.planVersion !== current.planVersion) {
        throw new Error('画布或方案列表已更新，请重新核对后采纳。');
      }
      const brushLayer = layers.find(item => item.kind === 'raster' && item.visible && !item.locked);
      const selected = brushLayer?.id ?? (layer?.kind === 'raster' && !parentLocked && !parentHidden && layer.visible && !layer.locked ? layer.id : undefined);
      editor.edit(plan.repairSource ? '采纳本地修复' : plan.styleSource ? '采纳画风候选' : '采纳协作方案', () => adopted,
        target ? layers.at(-1)?.id : primary ?? selected ?? layers.at(-1)?.id);
      const receipt = '已采纳 ' + layers.map(item => item.name).join('、') + (target ? ' · 剪贴到 ' + target.name : '');
      const saved = result.doc.plans?.find(item => item.id === plan.id);
      codex.markReview(plan.turnId, receipt, [...appliedPlanLayers(result.doc.layers, saved).values()]);
      setActiveReview(null);
      setMessage(receipt);
    });
  }

  function discardProposal() {
    if (!pending) return;
    codex.markReview(pending.turnId, '已删除方案', [...applied.values()]);
    editor.editPlans(items => items.filter(item => item.id !== pending.id));
    choosePlan(null);
  }

  function choosePlan(id: string | null) {
    setActiveReview(id);
    setMessage('');
  }

  function toggleLayer(id: string) {
    editor.editPlans(items => items.map(current => current.id === pending?.id ? {
      ...current,
      selected: current.selected.includes(id) ? current.selected.filter(item => item !== id) : [...current.selected, id],
    } : current));
  }

  function chooseTool(next: Tool) {
    setMaskEditing(null);
    setTool(next);
    setMessage('');
    if (next === 'mask' || next === 'repair') setSelectionMode('add');
    else if (next === 'select' || next === 'lasso' || next === 'crop') setSelectionMode('replace');
    if (next === 'transform' || next === 'text' || next === 'repair' || next === 'subject' || isRetouch(next)) setTab('edit');
  }

  function beginMaskEditing() {
    if (!layer || layer.locked || !layer.visible || parentHidden || parentLocked) return;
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
    void codex.send(message, editor.getSnapshot(), selection, brushPreferences, mode);
  }

  async function transferStyle(profile: StyleProfile, options: StyleTransferOptions) {
    if (starting || task.current || gestureRef.current) throw new Error('请先完成当前的画布操作。');
    editor.commitPreview();
    const base = editor.getSnapshot().doc;
    if ((base.plans?.length ?? 0) >= MAX_PLANS) throw new Error('方案列表已满，请先删除一套再生成。');
    const scope = selection ? clipMask(selection, base.frame) : null;
    if (selection && !scope) throw new Error('画风选区与画布不相交。');
    const area = scope ? `选区 · ${Math.round(scope.width)} × ${Math.round(scope.height)} px` : '整个画布';
    const user = `${profile.name} · ${styleStrengths[options.strength].label}${options.note.trim() ? '\n' + options.note.trim() : ''}`;
    await codex.drawStyle(() => prepareStyleTransfer(base, scope, profile, options), async (generated, id, check) => {
      const proposal = await styleProposal(generated.image, base, scope, '画风 · ' + profile.name);
      check();
      receiveProposal(proposal, id);
    }, { user, scope: `转画风 · ${area}` });
  }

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
        } else if (key === 'g') {
          event.preventDefault();
          if (location && !location.clipped) addGroup(true);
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
        else if (pending) choosePlan(null);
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
  const fileDisabled = disabled || Boolean(transfer);
  const activeTool = tools.find(item => item.id === tool)!;
  const selectOptions = !activeMaskEdit && (isSelectionTool(tool) || tool === 'repair');
  const selectionOperation = !selection && selectionMode === 'intersect' ? 'replace' : selectionMode;
  const clipCandidate = pending?.layers.every(isAdjustment) ? clipRecipient(doc.layers, layer?.id) : null;
  const pinnedClip = pending?.clipTargetId ? clipRecipient(doc.layers, pending.clipTargetId) : null;
  const targetOffer = pinnedClip ?? clipCandidate;
  const clipOption = pending && (pending.clipTargetId || targetOffer) ? {
    name: pinnedClip?.name ?? (pending.clipTargetId ? '原目标' : targetOffer!.name),
    checked: Boolean(pending.clipTargetId),
    change: () => editor.editPlans(previous => previous.map(item => item.id === pending.id
      ? { ...item, clipTargetId: item.clipTargetId ? undefined : targetOffer?.id } : item)),
  } : undefined;
  const proposalPanel = plans.length > 0 && <ProposalPanel active={pending} plans={plans} applied={applied}
    fits={Boolean(pending && sameFrame(pending.frame, doc.frame))} busy={disabled}
    stale={pending && styleSourceStale(doc, pending)}
    clip={clipOption} unavailableTarget={Boolean(pending?.clipTargetId && !pinnedClip)}
    choose={choosePlan} toggle={toggleLayer} accept={acceptProposal} discard={discardProposal}
    loadSelection={pending?.selection && (() => setSelection(pending.selection!))} />;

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
        <IconButton icon={FilePlus2} label="新建画布" disabled={fileDisabled} onClick={beginNew} />
        <IconButton icon={FolderOpen} label="打开图片或项目" disabled={fileDisabled} onClick={open} />
        <IconButton icon={Save} label="保存项目" disabled={fileDisabled} onClick={save} />
        <span className="divider" />
        <IconButton icon={theme === 'light' ? Moon : Sun} label={theme === 'light' ? '切换深色外观' : '切换浅色外观'}
          onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')} />
        <ColorPanel color={brush.color} p3Color={brush.p3Color} setup={printSetup} proof={printLookup} showing={Boolean(printProof)} desktop={desktopColor} wide={wide}
          disabled={starting || gesture} busy={disabled} chooseProfile={choosePrintProfile}
          configure={setup => run(() => savePrintSetup(setup))} toggle={togglePrintProof} openWide={openWide} promote={promoteWorkingSpace} />
        <details className="export-menu" ref={exportMenu}>
          <summary className="button primary" aria-disabled={fileDisabled} onClick={event => { if (fileDisabled) event.preventDefault(); }}>
            <Download size={15} />导出<ChevronDown size={12} />
          </summary>
          <div className="popup-menu">
            {wide && <button disabled={fileDisabled} onClick={() => exportTiff('png')}>PNG · Display P3 16 位</button>}
            <button disabled={fileDisabled} onClick={() => exportFile('image/png')}>{wide ? 'PNG · sRGB 8 位' : 'PNG 图片'}</button>
            <button disabled={fileDisabled} onClick={() => exportFile('image/jpeg')}>{wide ? 'JPEG · sRGB 8 位' : 'JPEG 图片'}</button>
            {desktopColor && <>
              <button disabled={fileDisabled} onClick={() => exportTiff('rgb')}>{wide ? 'TIFF · Display P3 16 位' : 'sRGB TIFF'}</button>
              <button disabled={fileDisabled} onClick={() => exportTiff('cmyk')}>{wide ? 'TIFF · CMYK 16 位' : 'CMYK TIFF'}</button>
            </>}
            <button disabled={fileDisabled} onClick={() => exportLayered('ora')}>OpenRaster（ORA）</button>
            <button disabled={fileDisabled} onClick={() => exportLayered('psd')}>{wide ? 'Photoshop PSD · P3 16 位' : 'Photoshop（PSD）'}</button>
            <button disabled={fileDisabled} onClick={() => exportLayered('psb')}>{wide ? 'Photoshop PSB · P3 16 位' : 'Photoshop 大型文档（PSB）'}</button>
            {selection && <button disabled={fileDisabled} onClick={exportSelectedArea}>选区 PNG</button>}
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
                onChange={event => setBrush({ ...brush, color: event.currentTarget.value, p3Color: undefined })} />}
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
              <select aria-label="选区组合方式" value={selectionOperation} disabled={disabled}
                onChange={event => setSelectionMode(event.currentTarget.value as MaskMode)}>
                <option value="replace">替换选区</option><option value="add">添加选区</option><option value="subtract">减去选区</option>
                <option value="intersect" disabled={!selection}>与选区相交</option>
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
        <CanvasStage doc={display} revision={snapshot.version} proof={printProof} activeLayer={snapshot.selectedId}
          selected={!parentLocked && !parentHidden && (layer?.kind === 'raster' || layer?.kind === 'text') ? layer : undefined}
          editor={editor} tool={tool} brush={brush} onText={addText}
          selection={paintedMask ?? selection} setSelection={setCanvasSelection} selectionMode={activeMaskEdit?.mode ?? selectionOperation}
          fillSelection={Boolean(activeMaskEdit)} hideSelection={activeMaskEdit ? !activeMaskEdit.overlay : display !== doc && Boolean(pending?.repairSource) && tool !== 'mask' && tool !== 'subject'}
          donor={donor} setDonor={setDonor} onRetouch={performRetouch} onSubject={point => void subject.choose(point)} onZoom={setZoom} zoomRequest={zoomRequest} busy={starting || busy}
          onGesture={value => { gestureRef.current = value; recovery.gesture(value); setGesture(value); }} onMessage={setMessage}
          onColor={(color, p3Color) => { setBrush(previous => ({ ...previous, color, p3Color })); setTool('brush'); }}
          onDrop={file => run(async () => { if (await permitReplacement()) await openDocument(file); })} />
      </div>
      <Inspector snapshot={snapshot} editor={editor} layer={layer} location={location} selection={selection}
        loadMask={mask => { setSelection(clipMask(mask, doc.frame)); chooseTool('mask'); }} editLayerMask={beginMaskEditing}
        editingMask={Boolean(activeMaskEdit)} tool={tool} brushPreferences={brushPreferences} setBrushPreferences={setBrushPreferences}
        addRaster={addRaster} addAdjustment={addAdjustment} addLocalAdjustment={type => { addAdjustment(type); setSelection(null); }}
        addGroup={addGroup} clipLayer={clipLayer} toggleClipping={toggleClipping} transferLayer={transferLayer}
        placeImage={placeImage} autoLevels={autoLevels} importLookup={importLookup}
        duplicate={duplicate} remove={remove} moveLayer={moveLayer} busy={disabled}
        tab={tab} setTab={setTab} proposalPanel={proposalPanel} repairPanel={<LocalRepairPanel repair={repair} selection={selection} proposalPanel={proposalPanel} />}
        subjectPanel={<SubjectSelectionPanel connection={repair} subject={subject} />}
        stylePanel={<StyleStudio codex={codex} studio={styleStudio} selection={selection} busy={disabled}
          proposalPanel={proposalPanel} transfer={transferStyle} />}
        collaboration={<CodexDock key={codex.conversationId} codex={codex} selection={selection} busy={disabled}
          submitMessage={submitMessage} reviewId={pending?.id} previewing={display !== doc} plans={plans} choosePlan={choosePlan}
          proposalPanel={proposalPanel} readProposal={openProposal}
          layers={allLayers} selectLayer={id => editor.select(id)} />} />
    </main>
    <footer className="statusbar">
      <div className="status-left">
        <span className="image-size">{doc.frame.width} × {doc.frame.height} px</span><span className="divider" />
        <span role="status" className="status-message" title={message || undefined}>{starting ? '正在打开画布…' : busy ? '正在处理…' : subject.working ? 'SAM 主体选择中…'
          : repair.working ? '本地 AI 修复中…' : transfer || message || (display !== doc ? '正在预览 · ' + pending?.name : snapshot.dirty ? '有未保存的更改' : '就绪')}</span>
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
    {newDialog && <NewDocument wideAvailable={desktopColor} close={() => setNewDialog(false)} create={(name, width, height, workingSpace) => {
      const next = blankDocument(name, width, height, workingSpace);
      run(() => recovery.replaceDocument(() => replace(next, false)));
    }} />}
  </div>;
}
