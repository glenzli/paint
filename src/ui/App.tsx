import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  Brush as BrushIcon, Check, ChevronDown, Download, Eye, FilePlus2, FolderOpen, Maximize, Minus, Moon, Palette, Plus,
  Redo2, RotateCcw, RotateCw, Save, ScanLine, Settings2, Shield, SlidersHorizontal, SquareDashed, SquareDashedMousePointer, SquareMinus, SquarePlus, Sun, Undo2, WandSparkles, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type MouseEvent, type SetStateAction } from 'react';
import { newAdjustmentEffect, numericEffect, type AdjustmentType } from '../editor/adjustments';
import { type Brush } from '../editor/brush';
import { BRUSH_PREFERENCE_KEY, readBrushPreferences } from '../editor/brush-library';
import { dataUrl, type CodexMode, type GeneratedAssetInput } from '../editor/codex';
import { colorAvailable, defaultPrintSetup, exportColorTiff, exportWideImage, prepareColorProof, readPrintProfile, type ColorProof, type PrintSetup } from '../editor/color';
import { readCube } from '../editor/cube';
import { adjustment, blankDocument, fillLayer, group, imageDocument, layerMask, lettering, MAX_GUIDES, newId, pixels, placeRasterLayer, promoteP3Layers, retainDocument, rotateDocument, setLayerMask,
  type Guide, type Layer, type PaintDocument } from '../editor/document';
import { chooseDocument, chooseFile, confirmDiscard, fileExtension, fileType, prepareFileSave, projectExtension, saveFile } from '../editor/files';
import { createFill, type FillMode } from '../editor/fill';
import { generatedAssetProposal, loadGeneratedAsset } from '../editor/generated-asset';
import { generatedLayer, generationInput, generationTarget, type GenerationRecipe, type GenerationSource } from '../editor/generated-layer';
import { advancedPlacement, clamp, intersection, pixelRect, placementPlane, validMeshPlane, type Placement, type Point, type Rect } from '../editor/geometry';
import { addLayerToStack, appendClips, changeLayer, clipRecipient, cloneLayer, findLayer, isAdjustment, listLayers, replaceStack, selectedRoots } from '../editor/layers';
import { arrangeLayers, layoutSelection, translateLayers, type Arrange } from '../editor/layer-layout';
import { type TransformMode } from '../editor/layer-transform';
import { repairCropMatches } from '../editor/local-repair';
import { clipMask, invertMask, maskFromPath, type Mask, type MaskMode } from '../editor/mask';
import { checkPaths, shapeContours, shapeModes, type PathContours, type PathMode, type SavedPath, type ShapeMode } from '../editor/path';
import { applyPathMask, deleteDocumentPath, editDocumentPath, protectionPath } from '../editor/path-actions';
import { adoptPlanLayers, appliedPlanLayers, MAX_PLANS, planSourceStale, previewPlan, sameFrame, selectedPlanLayers, type RepairSource, type SavedPlan } from '../editor/plans';
import { MAX_PSB_BYTES } from '../editor/photoshop-wide-export';
import { decodeProject, encodeProject, MAX_FILE_BYTES, MAX_PROJECT_BYTES } from '../editor/project';
import { appliesTo, readProposal, type Proposal } from '../editor/proposal';
import { ProjectRecovery, readRecovery } from '../editor/recovery';
import { loadP3Source, loadSource } from '../editor/raster';
import { analyzeLevels, captureCodexRegion, exportImage, exportP3Pixels, exportSelection, selectionRegion } from '../editor/renderer';
import { retouchLayer, type RetouchMode } from '../editor/retouch';
import { copySelection } from '../editor/selection-copy';
import { traceSelection } from '../editor/selection-path';
import { moveSelection, transformSelection } from '../editor/selection-transform';
import { EditorStore } from '../editor/store';
import { readStyleProfile, styleStrengths } from '../editor/style-library';
import { prepareStyleTransfer, styleProposal } from '../editor/style-transfer';
import { defaultTextStyle } from '../editor/text';
import { is16BitPng, P3_16, workingHex } from '../editor/wide-color';
import { CanvasStage, type ZoomRequest } from './CanvasStage';
import { AdjustmentPicker } from './AdjustmentInspector';
import { AppSettings } from './AppSettings';
import { AssetGenerator } from './AssetGenerator';
import { BrushControls } from './BrushControls';
import { CodexDock } from './CodexDock';
import { ColorPanel } from './ColorPanel';
import { ContextMenu, type MenuAction } from './ContextMenu';
import { Action, IconButton } from './Controls';
import { GeneratedLayerControls } from './GeneratedLayerControls';
import { GuideControls } from './GuideControls';
import { ImageSelectionControls } from './ImageSelectionControls';
import { Inspector, type InspectorTab } from './Inspector';
import { LayerProperties } from './LayerProperties';
import { LiquifyControls } from './LiquifyControls';
import { LocalRepairPanel } from './LocalRepairPanel';
import { PathControls } from './PathControls';
import { ProposalPanel } from './ProposalReview';
import { SavedSelectionsPanel } from './SavedSelections';
import { SelectionActions, SelectionModes } from './SelectionToolbar';
import { openStyleWindow, StyleWindow, useStyleWindowBridge, type StyleRequest } from './StyleWindow';
import { SubjectSelectionPanel } from './SubjectSelectionPanel';
import { hasBrushSize, isImageSelectionTool, isRetouch, isSelectionTool, textInput, tools, type Tool } from './tools';
import { useCodex } from './useCodex';
import { useImageSelection } from './useImageSelection';
import { useLiquify } from './useLiquify';
import { useLocalRepair } from './useLocalRepair';
import { useSmartObjects } from './useSmartObjects';
import { useSubjectSelection } from './useSubjectSelection';

const native = isTauri();
const demoURL = import.meta.env.BASE_URL + 'kingfisher.png';
const emptyPlans: SavedPlan[] = [];
const emptyGuides: Guide[] = [];
type OptionsPanel = 'layer' | 'brush' | 'selection' | 'local-ai' | 'generation';

interface EditorContext { kind: 'canvas' | 'layers'; point: Point; layerId?: string }
const compositeSource: GenerationSource = { kind: 'composite' };

interface MaskEditing {
  layerId: string;
  documentId: string;
  returnTool: Tool;
  mode: 'add' | 'subtract';
  overlay: boolean;
}

interface AssetPlacement {
  planId: string;
  layerId: string;
  placement: Placement;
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
  const [projectEditor] = useState(() => new EditorStore());
  const smartObjects = useSmartObjects(projectEditor);
  const { editor, session: objectEdit } = smartObjects;
  const [recovery] = useState(() => new ProjectRecovery(projectEditor));
  const recoveryStatus = useSyncExternalStore(recovery.subscribe, recovery.getStatus);
  const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const { doc } = snapshot;
  const location = findLayer(doc.layers, snapshot.selectedId);
  const layer = location?.layer;
  const allLayers = useMemo(() => listLayers(doc.layers), [doc.layers]);
  const roots = useMemo(() => selectedRoots(doc.layers, snapshot.selectedIds), [doc.layers, snapshot.selectedIds]);
  const multiple = snapshot.selectedIds.length > 1;
  const canGroup = roots.length > 0 && roots.every(item => item.stack === roots[0].stack && !item.clipped && !item.parents.some(parent => parent.locked));
  const guides = doc.guides ?? emptyGuides;
  const [showGuides, setShowGuides] = useState(true);
  const [snapGuides, setSnapGuides] = useState(true);
  const canvasGuides = useMemo(() => showGuides ? guides.filter(guide => guide.position >= doc.frame[guide.axis]
    && guide.position <= doc.frame[guide.axis] + (guide.axis === 'x' ? doc.frame.width : doc.frame.height)) : emptyGuides,
  [guides, doc.frame, showGuides]);
  const parentLocked = location?.parents.some(item => item.locked) ?? false;
  const parentHidden = location?.parents.some(item => !item.visible) ?? false;
  const [tool, setTool] = useState<Tool>('brush');
  const [pathMode, setPathMode] = useState<PathMode>('nodes');
  const [activePathId, setActivePathId] = useState<string>();
  const guardedPath = protectionPath(doc);
  const activePath = doc.paths?.find(path => path.id === activePathId) ?? guardedPath ?? doc.paths?.at(-1);
  const [transformMode, setTransformMode] = useState<TransformMode>('scale');
  const [brushPreferences, setBrushPreferences] = useState(readBrushPreferences);
  const { brush } = brushPreferences;
  function setBrush(next: SetStateAction<Brush>) {
    setBrushPreferences(previous => ({ ...previous, brush: typeof next === 'function' ? next(previous.brush) : next }));
  }
  const selection = doc.activeSelection ?? null;
  const setSelection = useCallback((mask: Mask | null, label?: string) => editor.setSelection(mask, label), [editor]);
  const [transformingSelection, setTransformingSelection] = useState(false);
  const [selectionMode, setSelectionMode] = useState<MaskMode>('replace');
  const [maskEditing, setMaskEditing] = useState<MaskEditing | null>(null);
  const [donor, setDonor] = useState<Point | null>(null);
  const canCopyFromLayer = Boolean(layer && layer.kind !== 'adjustment' && layer.visible && !parentLocked && !parentHidden);
  const [zoom, setZoom] = useState(100);
  const [zoomRequest, setZoomRequest] = useState<ZoomRequest>({ id: 0, kind: 'fit' });
  const [message, setMessage] = useState('');
  const liquify = useLiquify(editor, snapshot, setMessage);
  const [starting, setStarting] = useState(native);
  const [busy, setBusy] = useState(false);
  const [transfer, setTransfer] = useState('');
  const [gesture, setGesture] = useState(false);
  const [newDialog, setNewDialog] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [stylePreview, setStylePreview] = useState(false);
  const [tab, setTab] = useState<InspectorTab>('edit');
  const [optionsPanel, setOptionsPanel] = useState<OptionsPanel | null>(null);
  const [generationSource, setGenerationSource] = useState<GenerationSource>(compositeSource);
  const [contextMenu, setContextMenu] = useState<EditorContext | null>(null);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const [renameLayer, setRenameLayer] = useState<{ id: string }>();
  const [activeReview, setActiveReview] = useState<string | null>(null);
  const [placingAsset, setPlacingAsset] = useState<{ planId: string; returnTool: Tool } | null>(null);
  const [assetPlacement, setAssetPlacement] = useState<AssetPlacement | null>(null);
  const movingAsset = useRef<AssetPlacement | null>(null);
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
  const planPreview = useMemo(() => pending && assetPlacement?.planId === pending.id ? { ...pending,
    layers: pending.layers.map(layer => layer.kind === 'raster' && layer.id === assetPlacement.layerId
      ? { ...layer, placement: assetPlacement.placement } : layer) } : pending, [pending, assetPlacement]);
  const proposalDisplay = useMemo(() => previewPlan(doc, planPreview), [doc, planPreview]);
  const display = liquify.active ? liquify.display ?? doc : proposalDisplay;
  const placing = tool === 'transform' && Boolean(placingAsset && planPreview?.id === placingAsset.planId);
  const placementLayer = placing && planPreview && sameFrame(planPreview.frame, doc.frame)
    ? selectedPlanLayers(doc, planPreview).find(layer => layer.kind === 'raster') : undefined;
  const imageSelection = useImageSelection(editor, snapshot, tool, selection, setSelection);
  const selectionPreviewing = imageSelection.operation !== null || imageSelection.working;
  const codex = useCodex(doc, native, receiveProposal);
  const repair = useLocalRepair(editor, doc.id, native, tool === 'repair' || tool === 'subject', receiveProposal, setMessage);
  const subject = useSubjectSelection(editor, doc.id, tool === 'subject', Boolean(native && repair.status?.hasCredential
    && repair.status.offersSubjectSelection && !repair.checking), mask => {
    setSelection(mask, '选择主体');
    chooseTool('mask');
    setMessage('主体已选中，可用选区画笔添加，按住 Option 减去。');
  });

  function receiveProposal(proposal: Proposal, turnId?: string, repairSource?: RepairSource) {
    const currentDocument = editor.getSnapshot().doc;
    if (!appliesTo(proposal, currentDocument)) throw new Error('画布范围已更新，请基于当前画布重新生成。');
    const { name, frame, layers, activeLayerId, selection, styleSource, asset, generation } = proposal;
    const id = newId();
    editor.editPlans(current => {
      const names = new Set(current.map(plan => plan.name));
      let title = name;
      for (let suffix = 2; names.has(title); suffix++) title = `${name} ${suffix}`;
      return [...current, { id, name: title, frame, layers, selected: layers.map(layer => layer.id), adopted: [],
        activeLayerId, selection, turnId, repairSource, styleSource, asset, generation }];
    });
    if (generation) {
      if (!gestureRef.current && currentDocument.artworkRevision === generation.artworkRevision) {
        choosePlan(id);
        setOptionsPanel(null);
        setTab('collaboration');
      } else setMessage('生成候选已保存，可在 AI 方案中查看。');
    } else if (asset) {
      setMessage('素材已生成。点「素材」在画布试摆。');
    } else if (styleSource && styleSource !== currentDocument.artworkRevision) {
      setMessage('已保留画风候选供对照。画布已有新编辑，采纳前请重新生成。');
    } else if (!gestureRef.current) choosePlan(id);
    return id;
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
          projectEditor.replace(draft.doc, false, draft.selectedId);
          setTab('edit');
          setMessage('已恢复自动保存的画布');
          return;
        }
      }
      const response = await fetch(demoURL);
      if (!response.ok) throw new Error('无法读取示例扫描稿。');
      const image = await loadSource(await response.blob());
      if (cancelled || task.current || projectEditor.getSnapshot().version !== 0) return;
      const sample = imageDocument('翠鸟 · 扫描习作', image);
      sample.layers[0].name = '原始扫描';
      sample.layers.push(adjustment(numericEffect('light', { exposure: .05 }), null, '纸面色调'), pixels('补笔', sample.frame));
      projectEditor.replace(sample);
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
  }, [projectEditor, recovery]);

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
          if (objectEdit && editor.getSnapshot().dirty && !await confirmDiscard(true)) { event.preventDefault(); return; }
          projectEditor.commitPreview();
          if (recovery.available) {
            if (!await recovery.flush()) {
              event.preventDefault();
              setMessage('自动保存未完成，请先手动保存项目。');
            }
          } else if (projectEditor.getSnapshot().dirty && !await confirmDiscard(true)) event.preventDefault();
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
      if (editor.getSnapshot().dirty || projectEditor.getSnapshot().dirty) event.preventDefault();
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [editor, objectEdit, projectEditor, recovery, starting]);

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
    return !objectEdit && !transferring.current && (!editor.getSnapshot().dirty || await confirmDiscard());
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
    setOptionsPanel(null);
    closeContextMenu();
    stopAssetPlacement();
    setShowPrintProof(false);
    setTransformingSelection(false);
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
    if (objectEdit || transferring.current) return;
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
    if (objectEdit || transferring.current) return;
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
    if (objectEdit) { finishObjectEdit(); return; }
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
    const transformNotice = (doc: PaintDocument) => listLayers(doc.layers).some(item => item.kind === 'raster' && advancedPlacement(item.placement))
      ? ' · 非等比缩放、透视和变形以像素效果导出，可编辑参数保存在 .paint' : '';
    if (format === 'ora') {
      run(async () => {
        editor.commitPreview();
        const doc = editor.getSnapshot().doc;
        const { encodeOpenRaster } = await import('../editor/openraster');
        const saved = await saveFile(await encodeOpenRaster(doc), doc.name + '.ora');
        if (saved) {
          const layers = listLayers(doc.layers);
          const objects = layers.some(item => item.kind === 'raster' && item.smartObject)
            ? ' · 智能对象以像素图层导出，内部图层保存在 .paint' : '';
          const fills = layers.some(item => item.kind === 'raster' && item.surface.fill)
            ? ' · 填充以像素图层导出，可编辑参数保存在 .paint' : '';
          setMessage('已导出 ' + saved + objects + fills + transformNotice(doc));
        }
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
        setMessage('已导出 ' + destination.name + (warnings.length ? ' · ' + warnings.join('、') : '') + transformNotice(snapshot.doc));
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

  function copySelectionToLayer(merged = false) {
    if (!selection || selectionPreviewing || activeMaskEdit || (!merged && !canCopyFromLayer)) return;
    run(async () => {
      editor.commitPreview();
      const before = editor.getSnapshot();
      const origin = merged ? null : findLayer(before.doc.layers, before.selectedId);
      if (!merged && (!origin || origin.layer.kind === 'adjustment')) return;
      const copy = await copySelection(before.doc, selection, origin?.layer.kind === 'adjustment' ? undefined : origin?.layer);
      if (editor.getSnapshot().version !== before.version) throw new Error('画布已有新编辑，请重新复制选区。');
      editor.edit(merged ? '复制可见合成到新层' : '从当前图层复制选区', current => {
        if (!origin) return { ...current, layers: [...current.layers, copy] };
        const stack = origin.stack.slice();
        stack.splice(origin.index + 1, 0, copy);
        return { ...current, layers: replaceStack(current.layers, origin, stack) };
      }, copy.id);
      chooseTool('move');
      setMessage('已复制到新层，选区仍可继续使用。');
    });
  }

  function addRaster() {
    const count = allLayers.filter(item => item.kind === 'raster').length;
    editStack(() => editor.addLayer(pixels('图层 ' + (count + 1), doc.frame, undefined, wide), '新建像素图层'));
  }

  function addFill(mode: FillMode) {
    if (selectionPreviewing) return;
    editStack(() => {
      const { frame } = editor.getSnapshot().doc;
      const color = wide ? workingHex(brush.color, false) : brush.color;
      const fill = createFill(mode, color);
      const mask = selection && clipMask(selection, frame);
      if (mask && mode !== 'solid') {
        const y = (mask.y + mask.height / 2 - frame.y) / frame.height;
        fill.start = { x: (mask.x + mask.width * (mode === 'radial' ? .5 : .25) - frame.x) / frame.width, y };
        fill.end = { x: (mask.x + mask.width * .75 - frame.x) / frame.width, y };
      }
      editor.addLayer(fillLayer(frame, fill, wide, mask), '新建填充图层');
      chooseTool(mode === 'solid' ? 'move' : 'fill');
      setActiveReview(null);
      setOptionsPanel('layer');
    });
  }

  function addDocumentPath(name: string, contours: PathContours, filled: boolean) {
    editStack(() => {
      const current = editor.getSnapshot();
      const paths = current.doc.paths ?? [];
      const names = new Set(paths.map(path => path.name));
      let title = name;
      for (let suffix = 2; names.has(title); suffix++) title = name + ' ' + suffix;
      const path = { id: newId(), name: title, contours };
      const nextPaths = [...paths, path];
      checkPaths(nextPaths);
      const color = wide ? workingHex(brush.color, false) : brush.color;
      const shape = filled ? { ...applyPathMask(fillLayer(current.doc.frame, createFill('solid', color), wide, null), path), name: title } : undefined;
      editor.edit(filled ? '新建形状' : '选区转路径', doc => ({ ...doc, paths: nextPaths,
        layers: shape ? addLayerToStack(doc.layers, current.selectedId, shape) : doc.layers }), shape?.id);
      selectPath(path.id);
    });
  }

  function traceActiveSelection() {
    if (!selection || selectionPreviewing || activeMaskEdit) return;
    editStack(() => addDocumentPath('选区路径', traceSelection(selection, doc.frame), false));
  }

  function addShape(mode: ShapeMode, rect: Rect) {
    addDocumentPath(shapeModes.find(item => item.id === mode)!.label, shapeContours(mode, rect), true);
  }

  function editVectorPath(path: SavedPath, label: string) {
    editStack(() => editor.edit(label, doc => editDocumentPath(doc, path)));
  }

  function selectPath(id: string) {
    chooseTool('path');
    setActivePathId(id);
  }

  function applyActivePath() {
    if (!activePath || !layer || layer.locked || parentLocked || multiple) return;
    editStack(() => editor.editLayer(layer.id, '用路径作图层蒙版', current => applyPathMask(current, activePath)));
  }

  function togglePathProtection() {
    if (!activePath) return;
    const clear = activePath.id === doc.protectionPathId;
    editor.edit(clear ? '取消 AI 保护区' : '设置 AI 保护区', doc => ({ ...doc, protectionPathId: clear ? undefined : activePath.id }));
  }

  function addAdjustment(type: AdjustmentType) {
    if (selectionPreviewing) return;
    editStack(() => {
      editor.addLayer(adjustment(newAdjustmentEffect(type), selection), '新建调整图层');
      if (isImageSelectionTool(tool)) chooseTool('move');
      setOptionsPanel('layer');
    });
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
    editStack(() => {
      editor.addLayer(lettering(origin, { ...defaultTextStyle, color }), '新建文字图层');
      setTool('text');
      setOptionsPanel('layer');
    });
  }

  function addGroup(wrap = false) {
    if (parentLocked) return;
    const name = '图层组 ' + (allLayers.filter(item => item.kind === 'group').length + 1);
    if (wrap) {
      const last = roots.at(-1);
      if (!last || !canGroup) { setMessage('请在同一图层组或根目录中选择要编组的图层。'); return; }
      const wrapped = group(name, roots.map(item => item.layer));
      const ids = new Set(wrapped.children.map(item => item.id));
      const stack = last.stack.filter(item => !ids.has(item.id));
      stack.splice(last.index - roots.length + 1, 0, wrapped);
      editStack(() => editor.edit('将图层编组', current => ({ ...current, layers: replaceStack(current.layers, last, stack) }), wrapped.id));
    } else {
      editStack(() => editor.addLayer(group(name), '新建图层组'));
    }
  }

  function arrange(action: Arrange) {
    editor.commitPreview();
    const current = editor.getSnapshot();
    const items = layoutSelection(current.doc.layers, current.selectedIds);
    const needed = action === 'spaceX' || action === 'spaceY' ? 3 : 2;
    if (items.length < needed) { setMessage('此操作需要至少 ' + needed + ' 个可见、未锁定且有内容的图层。'); return; }
    const layers = translateLayers(current.doc.layers, arrangeLayers(items, action));
    if (layers === current.doc.layers) return;
    editStack(() => editor.edit(needed === 3 ? '分布图层' : '对齐图层', doc => ({ ...doc, layers })));
  }

  function addGuide(axis: Guide['axis']) {
    if (guides.length >= MAX_GUIDES) return;
    const position = doc.frame[axis] + Math.round((axis === 'x' ? doc.frame.width : doc.frame.height) / 2);
    const guide = { id: newId(), axis, position };
    editor.edit('添加参考线', current => ({ ...current, guides: [...(current.guides ?? []), guide] }));
    setShowGuides(true);
  }

  function moveGuide(id: string, position: number) {
    const current = editor.getSnapshot().doc;
    const target = current.guides?.find(guide => guide.id === id);
    if (!target || !Number.isFinite(position)) return;
    const start = current.frame[target.axis];
    const next = clamp(position, start, start + (target.axis === 'x' ? current.frame.width : current.frame.height));
    if (next === target.position) return;
    editor.edit('移动参考线', doc => ({ ...doc, guides: doc.guides?.map(guide => guide.id === id ? { ...guide, position: next } : guide) }));
  }

  function removeGuide(id: string) {
    editor.edit('删除参考线', doc => ({ ...doc, guides: doc.guides?.filter(guide => guide.id !== id) }));
  }

  function clipLayer(type: AdjustmentType) {
    if (!layer || layer.kind === 'adjustment' || parentLocked || selectionPreviewing) return;
    const clip = adjustment(newAdjustmentEffect(type), selection);
    editStack(() => {
      editor.edit('新建剪贴调整', current => ({
        ...current, layers: appendClips(current.layers, layer.id, [clip]),
      }), clip.id);
      if (isImageSelectionTool(tool)) chooseTool('move');
      setOptionsPanel('layer');
    });
  }

  function addFilter(type: AdjustmentType) {
    if (layer?.kind === 'raster' && layer.smartObject) clipLayer(type);
    else addAdjustment(type);
  }

  function convertToSmartObject() {
    if (objectEdit || liquify.active || selectionPreviewing || transferring.current) return;
    run(async () => {
      editor.commitPreview();
      if (!await smartObjects.convert()) return;
      setActiveReview(null);
      setOptionsPanel(null);
      setTab('edit');
      setMessage('已转换为智能对象。双击缩略图编辑内容。');
    });
  }

  function openSmartObject(id: string) {
    if (starting || objectEdit || task.current || gestureRef.current || transferring.current || liquify.active || selectionPreviewing) return;
    if (!smartObjects.open(id)) return;
    stopAssetPlacement(false);
    chooseTool('brush');
    setActiveReview(null);
    setTab('edit');
    setMessage('正在编辑智能对象的内部图层。');
  }

  function returnFromObject(message: string) {
    stopAssetPlacement(false);
    chooseTool('brush');
    setActiveReview(null);
    setTab('edit');
    setMessage(message);
  }

  function finishObjectEdit() {
    if (liquify.active || selectionPreviewing) return;
    run(async () => {
      await smartObjects.apply();
      returnFromObject('已返回主画布。');
    });
  }

  function cancelObjectEdit() {
    if (liquify.active) return;
    run(async () => {
      if (editor.getSnapshot().dirty && !await confirmDiscard()) return;
      smartObjects.close();
      returnFromObject('已返回主画布。');
    });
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
    if (multiple || !layer || !location || parentLocked) return;
    editStack(() => {
      const copy = { ...cloneLayer(layer), name: layer.name.slice(0, 200) + ' 副本', locked: false };
      const stack = [...location.stack];
      stack.splice(location.index + 1, 0, copy);
      editor.edit('复制图层', current => ({ ...current, layers: replaceStack(current.layers, location, stack) }), copy.id);
    });
  }

  function remove() {
    if (multiple || !layer || !location || layer.locked || parentLocked) return;
    const stack = location.stack.filter(item => item.id !== layer.id);
    editStack(() => editor.edit('删除图层', current => ({ ...current, layers: replaceStack(current.layers, location, stack) }),
      stack[Math.max(0, location.index - 1)]?.id ?? location.parents.at(-1)?.id));
  }

  function applyCrop() {
    if (!selection) return;
    const frame = intersection(doc.frame, pixelRect(selection, { x: selection.x + selection.width, y: selection.y + selection.height }));
    if (!frame) return;
    editor.edit('裁切画布', current => ({ ...current, frame, activeSelection: undefined }));
    setDonor(null);
    setTool('move');
    requestZoom('fit');
  }

  function rotate() {
    editor.edit('旋转画布 90°', current => rotateDocument(current, 1));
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
      const label = plan.generation ? (plan.generation.targetId ? '更新生成图层' : '采纳生成图层')
        : plan.asset ? '置入生成素材' : plan.repairSource ? '采纳本地修复' : plan.styleSource ? '采纳画风候选' : '采纳协作方案';
      editor.edit(label, () => adopted,
        target ? layers.at(-1)?.id : primary ?? selected ?? layers.at(-1)?.id);
      const receipt = '已采纳 ' + layers.map(item => item.name).join('、') + (target ? ' · 剪贴到 ' + target.name : '');
      const saved = result.doc.plans?.find(item => item.id === plan.id);
      codex.markReview(plan.turnId, receipt, plan.generation ? layers.map(item => item.id) : [...appliedPlanLayers(result.doc.layers, saved).values()]);
      setActiveReview(null);
      if (plan.asset) { stopAssetPlacement(false); setTool('transform'); setTab('edit'); }
      if (plan.generation) { setOptionsPanel(null); setTab('edit'); }
      if (plan.repairSource) setTab('edit');
      setMessage(receipt);
    });
  }

  function discardProposal() {
    if (!pending) return;
    codex.markReview(pending.turnId, '已删除方案', [...applied.values()]);
    editor.editPlans(items => items.filter(item => item.id !== pending.id));
    choosePlan(null);
  }

  function stopAssetPlacement(restoreTool = true) {
    movingAsset.current = null;
    setAssetPlacement(null);
    setPlacingAsset(null);
    if (restoreTool && placingAsset) setTool(placingAsset.returnTool);
  }

  function previewAsset(id: string) {
    if (task.current || gestureRef.current || selectionPreviewing) return;
    const current = editor.getSnapshot().doc;
    const candidate = current.plans?.find(plan => plan.id === id);
    if (!candidate?.asset || !sameFrame(candidate.frame, current.frame) || !selectedPlanLayers(current, candidate).length) return;
    movingAsset.current = null;
    setAssetPlacement(null);
    setPlacingAsset({ planId: id, returnTool: placingAsset?.returnTool ?? tool });
    setActiveReview(id);
    setOptionsPanel(null);
    imageSelection.cancel();
    setMaskEditing(null);
    setTool('transform');
    setTab('collaboration');
    setMessage('');
  }

  function changeAssetPlacement(planId: string, layerId: string, placement: Placement) {
    const change = { planId, layerId, placement };
    movingAsset.current = change;
    setAssetPlacement(change);
  }

  function finishAssetPlacement(cancel: boolean) {
    const change = movingAsset.current;
    movingAsset.current = null;
    setAssetPlacement(null);
    if (!change || cancel) return;
    const current = editor.getSnapshot().doc;
    const plan = current.plans?.find(candidate => candidate.id === change.planId);
    if (!plan?.asset || !sameFrame(plan.frame, current.frame)) return;
    editor.editPlans(items => items.map(item => item.id === change.planId ? { ...item,
      layers: item.layers.map(layer => layer.id === change.layerId && layer.kind === 'raster'
        ? { ...layer, placement: change.placement } : layer) } : item));
  }

  function choosePlan(id: string | null) {
    if (placingAsset && id !== placingAsset.planId) stopAssetPlacement();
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
    if (optionsPanel === 'layer') editor.commitPreview();
    imageSelection.cancel();
    setTransformingSelection(false);
    setMaskEditing(null);
    if (placingAsset && next !== 'transform') { stopAssetPlacement(false); setActiveReview(null); }
    setTool(next);
    if (next === 'transform' && !placingAsset) setTransformMode(layer?.kind === 'raster'
      ? layer.placement.puppet ? 'puppet' : layer.placement.mesh ? 'mesh'
        : layer.placement.perspective ? 'perspective' : advancedPlacement(layer.placement) ? 'stretch' : 'scale' : 'scale');
    setOptionsPanel(next === 'repair' || next === 'subject' ? 'local-ai'
      : next === 'fill' && layer?.kind === 'raster' && layer.surface.fill ? 'layer' : null);
    setMessage('');
    if (isImageSelectionTool(next) || next === 'fill' || next === 'path') setActiveReview(null);
    if (next === 'path') {
      setPathMode('nodes');
      if (layer?.maskPathId) setActivePathId(layer.maskPathId);
    }
    if (next === 'mask' || next === 'repair') setSelectionMode('add');
    else if (isSelectionTool(next) || next === 'crop') setSelectionMode('replace');
    if (next === 'transform' || next === 'fill' || next === 'path' || next === 'text' || next === 'repair' || next === 'subject' || isRetouch(next) || isImageSelectionTool(next)) setTab('edit');
  }

  function startLiquify() {
    if (starting || task.current || gestureRef.current || selectionPreviewing || activeMaskEdit || transferring.current) return;
    if (!liquify.begin(selection)) return;
    closeOptions();
    stopAssetPlacement(false);
    setActiveReview(null);
    setTab('edit');
  }

  function beginMaskEditing(id = snapshot.selectedId) {
    if (selectionPreviewing || !id) return;
    const current = editor.getSnapshot();
    const target = findLayer(current.doc.layers, id);
    if (!target || target.layer.locked || !target.layer.visible || target.parents.some(parent => parent.locked || !parent.visible)) return;
    editor.select(id);
    if (!target.layer.mask) {
      editor.editLayer(id, '添加图层蒙版', current => current.kind === 'raster'
        ? { ...current, mask: current.surface.bounds } : setLayerMask(current, doc.frame));
    }
    setMaskEditing({ layerId: id, documentId: doc.id, returnTool: tool, mode: target.layer.mask ? 'add' : 'subtract', overlay: true });
    setTransformingSelection(false);
    setTool('mask');
    setTab('edit');
    setOptionsPanel(null);
    setMessage('');
  }

  function useLayerMask(id: string, load: boolean) {
    if (selectionPreviewing) return;
    if (!load) { beginMaskEditing(id); return; }
    const target = findLayer(doc.layers, id)?.layer;
    const mask = target && layerMask(target);
    if (!mask) return;
    editor.select(id);
    chooseTool('mask');
    setSelection(mask, '从蒙版载入选区');
    setOptionsPanel('selection');
  }

  function finishMaskEditing() {
    if (activeMaskEdit) setTool(activeMaskEdit.returnTool);
    setMaskEditing(null);
  }

  function maskFromSelection() {
    if (!layer || !selection || layer.locked || parentLocked || activeMaskEdit || selectionPreviewing) return;
    editor.editLayer(layer.id, '按选区设置蒙版', current => setLayerMask(current, selection));
    setMessage(layer.mask ? '已用选区替换图层蒙版' : '已从选区建立图层蒙版');
  }

  function setCanvasSelection(next: Mask | null, label?: string) {
    if (!activeMaskEdit) {
      setSelection(next, label);
      return;
    }
    if (!next || next === paintedMask) return;
    const current = editor.getSnapshot();
    if (current.doc.id !== activeMaskEdit.documentId || current.selectedId !== activeMaskEdit.layerId) return;
    editor.editLayer(activeMaskEdit.layerId, '蒙版笔画', item => item.mask && item.visible && !item.locked ? setLayerMask(item, next) : item);
  }

  function toggleInverse() {
    try { setSelection(invertMask(doc.frame, selection), '反选'); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
  }

  function refineSelection() {
    setTransformingSelection(false);
    setTab('edit');
    setActiveReview(null);
    setOptionsPanel('selection');
    imageSelection.beginRefine();
  }

  function beginSelectionTransform() {
    if (!selection || selectionPreviewing || activeMaskEdit || gestureRef.current) return;
    closeOptions();
    stopAssetPlacement(false);
    setActiveReview(null);
    if (tool === 'crop') setTool('select');
    setTransformingSelection(true);
    setMessage('拖动框内移动，拖角等比缩放。方向键可微调。');
  }

  function deselect() {
    imageSelection.cancel();
    setTransformingSelection(false);
    setSelection(null);
  }

  function closeOptions() {
    if (optionsPanel === 'layer') editor.commitPreview();
    if (optionsPanel === 'selection' && selectionPreviewing) imageSelection.cancel();
    setOptionsPanel(null);
  }

  function toggleOptions(panel: OptionsPanel) {
    closeOptions();
    if (optionsPanel !== panel) setOptionsPanel(panel);
  }

  function setInspectorTab(next: InspectorTab) {
    if (next === 'collaboration' && optionsPanel === 'layer') closeOptions();
    if (next === 'collaboration') setTransformingSelection(false);
    setTab(next);
  }

  function openEditorMenu(event: MouseEvent<HTMLElement>, kind: EditorContext['kind'], layerId?: string) {
    event.preventDefault();
    if (starting || task.current || gestureRef.current || liquify.active) return;
    if (layerId) {
      const { selectedIds } = editor.getSnapshot();
      if (selectedIds.includes(layerId)) editor.selectLayers(selectedIds, layerId);
      else editor.select(layerId);
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    const point = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY }
      : { x: bounds.left + 14, y: bounds.top + 14 };
    setContextMenu({ kind, point, layerId });
  }

  function openLayerGeneration(source: GenerationSource = compositeSource) {
    closeOptions();
    setGenerationSource(source);
    setOptionsPanel('generation');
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
    if (task.current || gesture || selectionPreviewing) return;
    editor.commitPreview();
    void codex.send(message, editor.getSnapshot(), selection, brushPreferences, mode);
  }

  async function generateAsset(input: GeneratedAssetInput) {
    if (starting || task.current || gestureRef.current || selectionPreviewing) throw new Error('请先完成当前的画布操作。');
    editor.commitPreview();
    const base = editor.getSnapshot().doc;
    if ((base.plans?.length ?? 0) >= MAX_PLANS) throw new Error('方案列表已满，请先删除一套再生成。');
    const anchor = selection && intersection(base.frame, selection);
    setMessage('');
    try {
      return await codex.drawAsset(input, async (image, id, check) => {
        const asset = await loadGeneratedAsset(image, input.transparent);
        check();
        const current = editor.getSnapshot().doc;
        if (current.id !== base.id) throw new Error('画布已切换。请在当前项目重新生成素材。');
        return receiveProposal(generatedAssetProposal(asset, current, sameFrame(base.frame, current.frame) ? anchor : null, input.description), id);
      });
    } catch (error) {
      if (editor.getSnapshot().doc.id === base.id) setMessage(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async function generateLinkedLayer(recipe: GenerationRecipe, targetId?: string) {
    if (starting || task.current || gestureRef.current || selectionPreviewing) throw new Error('请先完成当前的画布操作。');
    editor.commitPreview();
    const doc = editor.getSnapshot().doc;
    if (targetId && protectionPath(doc)) throw new Error('AI 保护区已启用。请在独立图层上生成候选。');
    if ((doc.plans?.length ?? 0) >= MAX_PLANS) throw new Error('方案列表已满，请先删除一套再生成。');
    const target = targetId ? generationTarget(doc, targetId) : null;
    if (targetId && !target) throw new Error('请先显示并解锁要更新的生成图层。');
    const artworkRevision = doc.artworkRevision;
    if (!artworkRevision) throw new Error('当前画布尚未就绪。');
    const input = generationInput(doc, recipe.source, targetId);
    const scope = recipe.source.kind === 'composite' ? (target ? '下方可见图层合成' : '当前可见画布合成') : input.layers[0].name;
    setMessage('');
    try {
      return await codex.drawGeneratedLayer(async () => ({ message: recipe.direction, sketch: await dataUrl(await captureCodexRegion(input, null)) }),
        async (image, id, check) => {
          const candidate = await generatedLayer(image, doc, recipe, target?.layer);
          check();
          return receiveProposal({ documentId: doc.id, frame: doc.frame, name: target ? `重新生成 · ${target.layer.name}` : candidate.name,
            layers: [candidate], activeLayerId: candidate.id, generation: { artworkRevision, targetId } }, id);
        }, { user: recipe.direction, scope: '生成图层 · ' + scope });
    } catch (error) {
      if (editor.getSnapshot().doc.id === doc.id) setMessage(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async function transferStyle(request: StyleRequest, signal: AbortSignal) {
    if (starting || task.current || gestureRef.current || selectionPreviewing) throw new Error('请先完成当前的画布操作。');
    editor.commitPreview();
    const base = editor.getSnapshot().doc;
    if ((base.plans?.length ?? 0) >= MAX_PLANS) throw new Error('方案列表已满，请先删除一套再生成。');
    const scope = selection ? clipMask(selection, base.frame) : null;
    if (selection && !scope) throw new Error('画风选区与画布不相交。');
    if (request.documentId !== base.id || Boolean(request.canvasSelection) !== Boolean(scope)
        || (request.canvasSelection && scope && !sameFrame(request.canvasSelection, scope))) {
      throw new Error('画布或选区已经改变，请核对范围后重新生成。');
    }
    const profile = await readStyleProfile(request.profileId);
    if (!profile) throw new Error('选中的画风已从画风库移除。');
    signal.throwIfAborted();
    const current = editor.getSnapshot().doc;
    if (current.id !== base.id || current.artworkRevision !== base.artworkRevision || gestureRef.current) {
      throw new Error('准备样张时画布已有新编辑，请重新生成。');
    }
    const options = request.options;
    const area = scope ? `选区 · ${Math.round(scope.width)} × ${Math.round(scope.height)} px` : '整个画布';
    const user = `${profile.name} · ${styleStrengths[options.strength].label}${options.note.trim() ? '\n' + options.note.trim() : ''}`;
    signal.addEventListener('abort', codex.stop, { once: true });
    try {
      return await codex.drawStyle(() => prepareStyleTransfer(base, scope, profile, options), async (generated, id, check) => {
        const proposal = await styleProposal(generated.image, base, scope, '画风 · ' + profile.name);
        check();
        return receiveProposal(proposal, id);
      }, { user, scope: `转画风 · ${area}` }, request.choice);
    } finally {
      signal.removeEventListener('abort', codex.stop);
    }
  }

  useEffect(() => { if (!selection) setTransformingSelection(false); }, [selection]);

  useEffect(() => {
    if (maskEditing && !activeMaskEdit) setMaskEditing(null);
  }, [maskEditing, activeMaskEdit]);

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      const key = event.key.toLowerCase();
      const command = event.metaKey || event.ctrlKey;
      if (command && key === ',' && !newDialog && !stylePreview) {
        event.preventDefault();
        if (!event.repeat) setSettingsOpen(true);
        return;
      }
      if (liquify.active && !newDialog && !settingsOpen && !stylePreview) {
        if (textInput(event.target) || busy || gesture) return;
        if (key === 'escape') {
          event.preventDefault();
          liquify.cancel();
        } else if (key === 'enter' && !(event.target instanceof HTMLButtonElement)) {
          event.preventDefault();
          liquify.apply();
        } else if (command && key === 'z') {
          event.preventDefault();
          liquify.history(event.shiftKey);
        } else if (command && ['0', '1', '=', '-'].includes(key)) {
          event.preventDefault();
          requestZoom(key === '0' ? 'fit' : key === '1' ? 'actual' : key === '=' ? 'in' : 'out');
        }
        return;
      }
      if (key === 'escape' && selectionPreviewing && !newDialog && !settingsOpen && !stylePreview) {
        event.preventDefault();
        imageSelection.cancel();
        return;
      }
      if (key === 'escape' && panelLabel && !newDialog && !settingsOpen && !stylePreview && !gesture) {
        event.preventDefault();
        closeOptions();
        return;
      }
      if (textInput(event.target) || starting || newDialog || settingsOpen || stylePreview || busy || gesture) return;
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
          if (canGroup) addGroup(true);
        } else if (key === 'a') {
          event.preventDefault();
          chooseTool('select');
          setSelection(doc.frame, '全选');
        } else if (key === 'd') {
          event.preventDefault();
          if (event.shiftKey) editor.reselect();
          else deselect();
        } else if (key === 'i' && event.shiftKey && !selectionPreviewing && !activeMaskEdit) {
          event.preventDefault();
          toggleInverse();
        } else if (key === 'j' && !event.shiftKey && !activeMaskEdit) {
          event.preventDefault();
          if (selection) copySelectionToLayer();
          else duplicate();
        } else if (key === '0' || key === '1' || key === '=' || key === '-') {
          event.preventDefault();
          requestZoom(key === '0' ? 'fit' : key === '1' ? 'actual' : key === '=' ? 'in' : 'out');
        }
        return;
      }
      if (transformingSelection && (key === 'escape' || key === 'enter')) {
        event.preventDefault();
        setTransformingSelection(false);
        setMessage('');
      } else if (transformingSelection && selection && ['arrowleft', 'arrowright', 'arrowup', 'arrowdown'].includes(key)) {
        event.preventDefault();
        const distance = event.shiftKey ? 10 : 1;
        const dx = key === 'arrowleft' ? -distance : key === 'arrowright' ? distance : 0;
        const dy = key === 'arrowup' ? -distance : key === 'arrowdown' ? distance : 0;
        setSelection(transformSelection(selection, moveSelection(selection, doc.frame, { x: dx, y: dy })), '移动选框');
      } else if (key === 'escape') {
        if (exportMenu.current?.open) exportMenu.current.open = false;
        else if (subject.working) subject.stop();
        else if (activeMaskEdit) finishMaskEditing();
        else if (placingAsset) choosePlan(null);
        else if (tool === 'transform' || tool === 'fill' || tool === 'path') chooseTool('move');
        else if (pending) choosePlan(null);
        else deselect();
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

  const toolBusy = starting || busy || gesture;
  const disabled = toolBusy || Boolean(liquify.active);
  const shownTransformMode = placingAsset && transformMode === 'puppet' ? 'scale' : transformMode;
  const styleContext = useMemo(() => ({ documentId: doc.id, name: doc.name, selection: selection && intersection(selection, doc.frame),
    busy: disabled || selectionPreviewing || codex.connection !== 'ready', phase: codex.phase }),
    [doc.id, doc.name, doc.frame, selection, disabled, selectionPreviewing, codex.connection, codex.phase]);
  useStyleWindowBridge(styleContext, transferStyle, id => {
    if (editor.getSnapshot().doc.plans?.some(plan => plan.id === id)) {
      choosePlan(id);
      setTab('collaboration');
    } else setMessage('这个画风候选不在当前项目中。');
    if (native) void getCurrentWindow().setFocus().catch(error => setMessage(String(error)));
  });
  const fileDisabled = disabled || Boolean(transfer) || Boolean(objectEdit);
  const recentAsset = plans.slice().reverse().find(plan => plan.asset && sameFrame(plan.frame, doc.frame) && selectedPlanLayers(doc, plan).length);
  const repairCandidate = tool === 'repair' ? plans.slice().reverse().find(plan => plan.repairSource
    && sameFrame(plan.frame, doc.frame) && selectedPlanLayers(doc, plan).length) : undefined;
  const activeTool = tools.find(item => item.id === tool)!;
  const refining = imageSelection.operation === 'refine';
  const selectOptions = !activeMaskEdit && !refining && (isSelectionTool(tool) || tool === 'repair');
  const hasBrushSettings = !refining && (tool === 'brush' || tool === 'erase' || isRetouch(tool));
  const hasSelectionSettings = !activeMaskEdit && (refining || isImageSelectionTool(tool) || Boolean(selection || doc.selections?.length));
  const hasLocalSettings = tool === 'repair' || tool === 'subject';
  const layerPropertiesOpen = !multiple && optionsPanel === 'layer' && tab === 'edit' && Boolean(layer);
  const brushSettingsOpen = optionsPanel === 'brush' && hasBrushSettings;
  const selectionSettingsOpen = optionsPanel === 'selection' && hasSelectionSettings;
  const localSettingsOpen = optionsPanel === 'local-ai' && hasLocalSettings;
  const generationOpen = optionsPanel === 'generation';
  const panelLabel = layerPropertiesOpen ? '图层属性' : brushSettingsOpen ? '笔刷设置' : selectionSettingsOpen ? '选区设置'
    : localSettingsOpen ? (tool === 'subject' ? '主体选择设置' : '修复设置') : generationOpen ? '生成图层' : '';
  const selectionOperation = !selection && (selectionMode === 'intersect' || selectionMode === 'subtract') ? 'replace' : selectionMode;
  const clipCandidate = pending?.layers.every(isAdjustment) ? clipRecipient(doc.layers, layer?.id) : null;
  const pinnedClip = pending?.clipTargetId ? clipRecipient(doc.layers, pending.clipTargetId) : null;
  const targetOffer = pinnedClip ?? clipCandidate;
  const replacementId = pending?.generation?.targetId;
  const replacementLayer = replacementId ? generationTarget(doc, replacementId)?.layer : undefined;
  const clipOption = pending && (pending.clipTargetId || targetOffer) ? {
    name: pinnedClip?.name ?? (pending.clipTargetId ? '原目标' : targetOffer!.name),
    checked: Boolean(pending.clipTargetId),
    change: () => editor.editPlans(previous => previous.map(item => item.id === pending.id
      ? { ...item, clipTargetId: item.clipTargetId ? undefined : targetOffer?.id } : item)),
  } : undefined;
  const proposalPanel = plans.length > 0 && <ProposalPanel active={pending} plans={plans} applied={applied}
    fits={Boolean(pending && sameFrame(pending.frame, doc.frame))} busy={disabled}
    stale={pending && planSourceStale(doc, pending)}
    clip={clipOption} unavailableTarget={Boolean((pending?.clipTargetId && !pinnedClip) || (replacementId && !replacementLayer))}
    protection={guardedPath?.name}
    keepsHandEdits={Boolean(replacementLayer?.surface.edits.size)}
    choose={choosePlan} toggle={toggleLayer} accept={acceptProposal} discard={discardProposal}
    placeAsset={pending?.asset && !selectionPreviewing ? () => previewAsset(pending.id) : undefined} placingAsset={placing}
    loadSelection={pending?.selection && (() => setSelection(pending.selection!))} />;
  const regenLayer = layer?.kind === 'raster' && layer.generation ? layer : undefined;
  const menuLayer = contextMenu?.kind === 'layers' && contextMenu.layerId === layer?.id ? layer : undefined;
  const contentSource = layer && layer.kind !== 'adjustment' ? { kind: 'layer' as const, layerId: layer.id } : undefined;
  const sourceAction = contentSource && { label: '以此图层为参考生成', disabled: selectionPreviewing, run: () => openLayerGeneration(contentSource) };
  const selectionMaskLabel = layer?.mask ? '用选区替换蒙版' : '选区转图层蒙版';
  const selectionMaskDisabled = !layer || layer.locked || parentLocked || Boolean(activeMaskEdit) || selectionPreviewing;
  const menuItems: (MenuAction | null)[] = !contextMenu ? [] : contextMenu.kind === 'layers' ? menuLayer && multiple ? [
    { label: '将所选图层编组', disabled: !canGroup, run: () => addGroup(true) },
    { label: '左对齐所选图层', run: () => arrange('left') },
    { label: '水平等距分布', disabled: snapshot.selectedIds.length < 3, run: () => arrange('spaceX') },
  ] : menuLayer ? [
    { label: '图层属性', disabled: selectionPreviewing, run: () => { setTab('edit'); setOptionsPanel('layer'); } },
    { label: '重命名图层', disabled: parentLocked, run: () => setRenameLayer({ id: menuLayer.id }) },
    { label: menuLayer.visible ? '隐藏图层' : '显示图层', disabled: parentLocked,
      run: () => editor.editLayer(menuLayer.id, '图层可见性', item => ({ ...item, visible: !item.visible })) },
    { label: menuLayer.locked ? '解锁图层' : '锁定图层', disabled: parentLocked,
      run: () => editor.editLayer(menuLayer.id, '图层锁定', item => ({ ...item, locked: !item.locked })) },
    { label: '复制图层', disabled: parentLocked, run: duplicate },
    ...(!objectEdit && menuLayer.kind !== 'adjustment' ? [menuLayer.kind === 'raster' && menuLayer.smartObject
      ? { label: '编辑智能对象', disabled: parentLocked || selectionPreviewing, run: () => openSmartObject(menuLayer.id) }
      : { label: '转换为智能对象', disabled: parentLocked || selectionPreviewing, run: convertToSmartObject }] : []),
    ...(selection ? [{ label: selectionMaskLabel, disabled: selectionMaskDisabled, run: maskFromSelection }] : []),
    { label: '编辑蒙版', disabled: menuLayer.locked || parentLocked || parentHidden || !menuLayer.visible || selectionPreviewing, run: beginMaskEditing },
    ...(sourceAction ? [null, sourceAction] : []),
    ...(regenLayer?.generation ? [{ label: '重新生成', disabled: Boolean(codex.phase || !generationTarget(doc, regenLayer.id)),
      run: () => void generateLinkedLayer(regenLayer.generation!, regenLayer.id).catch(cause => {
        setMessage(cause instanceof Error ? cause.message : String(cause));
      }) }] : []),
    null, { label: '删除图层', disabled: menuLayer.locked || parentLocked, run: remove },
  ] : [
    { label: '新建像素图层', run: addRaster },
    { label: '新建图层组', run: () => addGroup() },
    { label: '置入图片', run: placeImage },
    null, { label: '生成图层', disabled: selectionPreviewing, run: () => openLayerGeneration() },
  ] : [
    ...(selection ? [
      { label: '变换选框', disabled: selectionPreviewing || Boolean(activeMaskEdit), run: beginSelectionTransform },
      { label: '精修边缘', disabled: selectionPreviewing || Boolean(activeMaskEdit), run: refineSelection },
      { label: '选区转路径', disabled: selectionPreviewing || Boolean(activeMaskEdit), run: traceActiveSelection },
      { label: selectionMaskLabel, disabled: selectionMaskDisabled, run: maskFromSelection },
      { label: '从当前图层复制到新层', disabled: selectionPreviewing || !canCopyFromLayer || Boolean(activeMaskEdit), run: () => copySelectionToLayer() },
      { label: '复制可见合成到新层', disabled: selectionPreviewing || Boolean(activeMaskEdit), run: () => copySelectionToLayer(true) },
      { label: '导出选区 PNG', disabled: fileDisabled || selectionPreviewing, run: exportSelectedArea },
      { label: '反选', disabled: selectionPreviewing, run: toggleInverse },
      { label: '取消选区', run: deselect }, null,
    ] : snapshot.canReselect ? [{ label: '重选上一次选区', run: () => editor.reselect() }, null] : []),
    { label: '从可见合成生成图层', disabled: selectionPreviewing, run: () => openLayerGeneration() },
    ...(sourceAction ? [{ ...sourceAction, label: '从所选图层生成' }] : []),
    null, { label: '适应画布', run: () => requestZoom('fit') },
    { label: '实际像素', run: () => requestZoom('actual') },
  ];

  return <div className={'app-shell' + (native ? ' native' : '')}>
    <header className="titlebar" data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region><span className="brand-icon"><BrushIcon size={15} strokeWidth={2} /></span><strong>Paint</strong></div>
      <div className="document-title" data-tauri-drag-region title={doc.name}>
        <span>{objectEdit ? '智能对象 · ' + doc.name : doc.name}</span>{snapshot.dirty && <i aria-label="有未保存更改" />}
      </div>
      <div className="header-actions">
        <IconButton icon={Undo2} label={snapshot.undoLabel ? '撤销 ' + snapshot.undoLabel : '撤销'} onClick={() => editor.undo()} disabled={disabled || !snapshot.undoLabel} />
        <IconButton icon={Redo2} label={snapshot.redoLabel ? '重做 ' + snapshot.redoLabel : '重做'} onClick={() => editor.redo()} disabled={disabled || !snapshot.redoLabel} />
        <span className="divider" />
        <IconButton icon={FilePlus2} label="新建画布" disabled={fileDisabled} onClick={beginNew} />
        <IconButton icon={FolderOpen} label="打开图片或项目" disabled={fileDisabled} onClick={open} />
        <IconButton icon={Save} label={objectEdit ? '应用对象更改' : '保存项目'} disabled={disabled || Boolean(transfer)} onClick={save} />
        <span className="divider" />
        <IconButton icon={theme === 'light' ? Moon : Sun} label={theme === 'light' ? '切换深色外观' : '切换浅色外观'}
          onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')} />
        <IconButton icon={Settings2} label="应用设置" onClick={() => setSettingsOpen(true)} />
        <Action icon={Palette} disabled={Boolean(liquify.active)} onClick={() => {
          if (native) void openStyleWindow().catch(error => setMessage(String(error)));
          else setStylePreview(true);
        }}>画风</Action>
        <ColorPanel color={brush.color} p3Color={brush.p3Color} setup={printSetup} proof={printLookup} showing={Boolean(printProof)} desktop={desktopColor} wide={wide}
          disabled={starting || gesture || Boolean(liquify.active)} busy={disabled} chooseProfile={choosePrintProfile}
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
    <main className="workspace">
      <nav className="tool-rail" aria-label="绘图工具">
        {tools.map(item => <div key={item.id} className={'rail-slot' + (item.id === 'brush' || item.id === 'sample' ? ' rail-break' : '')}>
          <IconButton icon={item.icon} label={item.label + ' (' + item.key + ')'} pressed={tool === item.id} disabled={disabled}
            onClick={() => chooseTool(item.id)} />
        </div>)}
      </nav>
      <div className="canvas-column">
        <div className="tool-options" aria-label="工具选项">
          {liquify.active ? <LiquifyControls liquify={liquify} busy={toolBusy} /> : <>
          <div className="tool-options-main">
            <span className="tool-title" title={activeTool.label} aria-label={activeTool.label}>
              {transformingSelection ? <SquareDashedMousePointer size={16} /> : <activeTool.icon size={16} strokeWidth={1.75} />}
              {transformingSelection ? '变换选框' : refining ? '边缘精修' : activeMaskEdit ? '蒙版画笔' : null}
            </span>
            <span className="divider" />
            {transformingSelection && selection && <>
              <span className="secondary selection-dimensions" aria-label="选框尺寸">{Math.round(selection.width)} × {Math.round(selection.height)} px</span>
              <Action icon={Check} onClick={() => { setTransformingSelection(false); setMessage(''); }} disabled={disabled}>完成变换</Action>
            </>}
            {!transformingSelection && <>
            {tool === 'path' && <PathControls mode={pathMode} paths={doc.paths ?? []} active={activePath} protectedId={doc.protectionPathId}
              linked={Boolean(activePath && layer?.maskPathId === activePath.id)} disabled={disabled || selectionPreviewing}
              canMask={Boolean(layer && !layer.locked && !parentLocked && !multiple)} selectMode={setPathMode} choose={selectPath}
              rename={(path, name) => editStack(() => editor.edit('重命名路径', doc => ({ ...doc,
                paths: doc.paths?.map(item => item.id === path.id ? { ...item, name } : item) })))}
              remove={id => editStack(() => editor.edit('删除路径', doc => deleteDocumentPath(doc, id)))}
              select={() => { if (activePath) { chooseTool('select'); setSelection(clipMask(maskFromPath(activePath.contours), doc.frame), '路径转选区'); } }}
              applyMask={applyActivePath} protect={togglePathProtection} />}
            {tool === 'fill' && (layer?.kind !== 'raster' || !layer.surface.fill) &&
              <Action icon={Plus} onClick={() => addFill('linear')} disabled={disabled}>新建线性渐变</Action>}
            {tool === 'transform' && <div className="tool-segments transform-modes" role="group" aria-label="图层变换方式">
              {([['scale', '等比缩放'], ['stretch', '非等比缩放'], ['perspective', '四角透视'], ['mesh', '网格变形'], ['puppet', '操控变形']] as const).map(([mode, label]) =>
                <button key={mode} type="button" aria-pressed={shownTransformMode === mode} disabled={disabled || (mode === 'puppet' && Boolean(placingAsset))}
                  title={mode === 'puppet' ? '点击图层布置钉点，拖动钉点调整局部' : undefined} onClick={() => setTransformMode(mode)}>{label}</button>)}
            </div>}
            {tool === 'transform' && transformMode === 'mesh' && layer?.kind === 'raster' && !placingAsset &&
              <IconButton icon={RotateCcw} label="重置网格" disabled={disabled || layer.locked || parentLocked || parentHidden || !layer.visible || !layer.placement.mesh}
                onClick={() => {
                  const place = { ...layer.placement, mesh: undefined };
                  if (!validMeshPlane(placementPlane(place, layer.surface))) { setMessage('请先减少钉点位移，再重置网格。'); return; }
                  editor.editLayer(layer.id, '重置网格', current => current.kind === 'raster' ? placeRasterLayer(current, place) : current);
                }} />}
            {tool === 'transform' && transformMode === 'puppet' && layer?.kind === 'raster' && !placingAsset &&
              <IconButton icon={RotateCcw} label="清除钉点" disabled={disabled || layer.locked || parentLocked || parentHidden || !layer.visible || !layer.placement.puppet}
                onClick={() => editor.editLayer(layer.id, '清除钉点', current => current.kind === 'raster'
                  ? placeRasterLayer(current, { ...current.placement, puppet: undefined }) : current)} />}
            {!refining && hasBrushSize(tool) && <>
              {tool === 'brush' && <input type="color" aria-label="前景色" value={brush.color} disabled={disabled}
                onChange={event => setBrush({ ...brush, color: event.currentTarget.value, p3Color: undefined })} />}
              <label className="size-input">直径<input type="number" value={brush.size} min={1} max={256} disabled={disabled}
                onChange={event => setBrush({ ...brush, size: Math.min(256, Math.max(1, event.currentTarget.valueAsNumber || 1)) })} />px</label>
            </>}
            {hasBrushSettings && <IconButton icon={SlidersHorizontal} label="笔刷设置" pressed={brushSettingsOpen}
              disabled={disabled} onClick={() => toggleOptions('brush')} />}
            {hasSelectionSettings && <IconButton icon={SquareDashed} label="选区设置" pressed={selectionSettingsOpen}
              disabled={disabled} onClick={() => toggleOptions('selection')} />}
            {hasLocalSettings && <IconButton icon={SlidersHorizontal} label={tool === 'subject' ? '主体设置' : '修复设置'} pressed={localSettingsOpen}
              disabled={disabled} onClick={() => toggleOptions('local-ai')} />}
            {activeMaskEdit && <>
              <div className="tool-segments" role="group" aria-label="蒙版画笔模式">
                <IconButton icon={SquarePlus} label="添加到蒙版" pressed={activeMaskEdit.mode === 'add'} disabled={disabled}
                  onClick={() => setMaskEditing({ ...activeMaskEdit, mode: 'add' })} />
                <IconButton icon={SquareMinus} label="从蒙版减去（⌥）" pressed={activeMaskEdit.mode === 'subtract'} disabled={disabled}
                  onClick={() => setMaskEditing({ ...activeMaskEdit, mode: 'subtract' })} />
              </div>
              <IconButton icon={Eye} label="显示蒙版覆盖" pressed={activeMaskEdit.overlay} disabled={disabled}
                onClick={() => setMaskEditing({ ...activeMaskEdit, overlay: !activeMaskEdit.overlay })} />
              <Action icon={Check} onClick={finishMaskEditing} disabled={disabled}>完成蒙版编辑</Action>
            </>}
            {!refining && tool === 'crop' && <Action icon={Check} primary onClick={applyCrop} disabled={disabled || !selection}>应用裁切</Action>}
            {selectOptions && <>
              <SelectionModes mode={selectionOperation} hasSelection={Boolean(selection)} disabled={disabled} change={setSelectionMode} />
              {!selectionPreviewing && selection && <>
                <label className="size-input selection-feather">羽化<input type="number" aria-label="选区羽化" min={0} max={500} value={selection?.feather ?? 0}
                  disabled={disabled} onChange={event => {
                    const feather = Math.min(500, Math.max(0, event.currentTarget.valueAsNumber || 0));
                    if (feather !== (selection.feather ?? 0)) setSelection({ ...selection, feather }, '羽化选区');
                  }} />px</label>
                {isSelectionTool(tool) && <button className="button refine-selection-button" disabled={disabled} onClick={refineSelection}>精修边缘</button>}
              </>}
            </>}
            {!activeMaskEdit && !selectionPreviewing && (selection || snapshot.canReselect) && <SelectionActions hasSelection={Boolean(selection)}
              canReselect={snapshot.canReselect} canCopyLayer={canCopyFromLayer} disabled={disabled} transform={beginSelectionTransform}
              refine={refineSelection} invert={toggleInverse} deselect={deselect} reselect={() => editor.reselect()}
              copy={() => copySelectionToLayer()} copyMerged={() => copySelectionToLayer(true)} trace={traceActiveSelection} />}
            {!refining && isRetouch(tool) && (donor ? <button className="text-button" disabled={disabled} onClick={() => setDonor(null)}>重新取样</button>
              : <span className="secondary">单击设取样点</span>)}
            </>}
          </div>
          <div className="inline-actions canvas-actions">
            <GuideControls guides={guides} frame={doc.frame} visible={showGuides} snap={snapGuides}
              disabled={disabled || selectionPreviewing || transformingSelection} setVisible={setShowGuides} setSnap={setSnapGuides}
              add={addGuide} move={moveGuide} remove={removeGuide} />
            {selection && !activeMaskEdit && <IconButton icon={ScanLine} label={selectionMaskLabel}
              disabled={disabled || selectionMaskDisabled} onClick={maskFromSelection} />}
            <AdjustmentPicker mode="filter" add={addFilter} liquify={startLiquify}
              disabled={disabled || selectionPreviewing || Boolean(activeMaskEdit) || transformingSelection} />
            <IconButton icon={WandSparkles} label="生成图层" pressed={generationOpen} disabled={disabled || selectionPreviewing || transformingSelection}
              onClick={() => generationOpen ? closeOptions() : openLayerGeneration()} />
            {objectEdit ? <>
              <IconButton icon={X} label="取消对象编辑" onClick={cancelObjectEdit} disabled={disabled} />
              <Action icon={Check} primary onClick={finishObjectEdit} disabled={disabled || selectionPreviewing}>完成编辑</Action>
            </> : <IconButton icon={RotateCw} label="旋转画布 90°" onClick={rotate} disabled={disabled || transformingSelection} />}
          </div>
          </>}
        </div>
        <CanvasStage doc={display} revision={liquify.active?.revision ?? 0} proof={printProof}
          transformMode={shownTransformMode}
          activeLayer={liquify.active?.session.source.id ?? placementLayer?.id ?? snapshot.selectedId}
          selected={placing ? placementLayer : !parentLocked && !parentHidden && (layer?.kind === 'raster' || layer?.kind === 'text') ? layer : undefined}
          placementPreview={placingAsset && placementLayer ? {
            change: placement => changeAssetPlacement(placingAsset.planId, placementLayer.id, placement), finish: finishAssetPlacement,
          } : undefined}
          editor={editor} tool={liquify.active ? 'brush' : refining ? 'hand' : tool} brush={brush} onText={addText}
          paths={tool === 'path' ? { mode: pathMode, active: activePath, protection: guardedPath, addShape, edit: editVectorPath } : undefined}
          liquify={liquify.active && { ...liquify.active, brush: liquify.brush, onStroke: liquify.touched }}
          selection={selectionPreviewing && imageSelection.preview !== undefined ? imageSelection.preview : paintedMask ?? selection}
          setSelection={setCanvasSelection} selectionMode={activeMaskEdit?.mode ?? selectionOperation} transformingSelection={transformingSelection}
          guides={canvasGuides} snapGuides={snapGuides} onMoveGuide={moveGuide}
          fillSelection={refining || Boolean(activeMaskEdit)} hideSelection={placing || (activeMaskEdit ? !activeMaskEdit.overlay
            : display !== doc && Boolean(pending?.repairSource) && tool !== 'mask' && tool !== 'subject')}
          donor={donor} setDonor={setDonor} onRetouch={performRetouch} onSubject={point => void subject.choose(point)} onZoom={setZoom} zoomRequest={zoomRequest} busy={starting || busy}
          onImageSelection={(kind, point, mode) => {
            if (kind === 'range') setOptionsPanel('selection');
            imageSelection.pick(kind, point, mode);
          }}
          onGesture={value => { gestureRef.current = value; if (!objectEdit) recovery.gesture(value); setGesture(value); }} onMessage={setMessage}
          onColor={(color, p3Color) => { setBrush(previous => ({ ...previous, color, p3Color })); setTool('brush'); }}
          onContextMenu={event => openEditorMenu(event, 'canvas')}
          onDrop={file => {
            if (!liquify.active) run(async () => { if (await permitReplacement()) await openDocument(file); });
          }} />
        {panelLabel && <aside id="editor-settings" className={'editor-settings' + (layerPropertiesOpen ? ' layer-properties-panel' : '')}
          role="dialog" aria-label={panelLabel}>
          <header className="editor-settings-heading">
            <h2 title={layerPropertiesOpen ? layer?.name : undefined}>{layerPropertiesOpen ? layer?.name : panelLabel}</h2>
            <IconButton icon={X} label={'关闭' + panelLabel} onClick={closeOptions} />
          </header>
          <fieldset className="editor-settings-fields" disabled={disabled}>
            {layerPropertiesOpen && layer && <LayerProperties layer={layer} location={location} editor={editor} selection={selection}
              focusText={tool === 'text'} editingMask={Boolean(activeMaskEdit)} autoLevels={autoLevels} importLookup={importLookup}
              generation={regenLayer && <GeneratedLayerControls key={regenLayer.id} doc={doc} defaultSource={compositeSource} target={regenLayer}
                ready={codex.connection === 'ready'} blocked={!generationTarget(doc, regenLayer.id)} phase={codex.phase}
                working={codex.inLayerGeneration} start={generateLinkedLayer} stop={codex.stop} />}
              editObject={!objectEdit ? () => openSmartObject(layer.id) : undefined}
              transform={mode => { chooseTool('transform'); setTransformMode(mode); }}
              drawFill={() => { chooseTool('fill'); setOptionsPanel(null); }}
              toggleClipping={toggleClipping} editMask={() => beginMaskEditing()} useSelection={maskFromSelection} loadMask={mask => {
                setSelection(clipMask(mask, doc.frame));
                chooseTool('mask');
                setOptionsPanel('selection');
              }} />}
            {generationOpen && <GeneratedLayerControls key={generationSource.kind === 'layer' ? generationSource.layerId : 'composite'}
              doc={doc} defaultSource={generationSource} ready={codex.connection === 'ready'} phase={codex.phase}
              working={codex.inLayerGeneration} start={generateLinkedLayer} stop={codex.stop} />}
            {brushSettingsOpen && <BrushControls tool={tool} preferences={brushPreferences} change={setBrushPreferences} busy={disabled} />}
            {selectionSettingsOpen && <>
              <ImageSelectionControls tool={tool} controls={imageSelection} />
              {!selectionPreviewing && selection && <section className="inspector-block">
                <AdjustmentPicker mode="local" add={addAdjustment} disabled={disabled} />
              </section>}
              {!selectionPreviewing && (selection || Boolean(doc.selections?.length)) &&
                <SavedSelectionsPanel key={doc.id} doc={doc} editor={editor} selection={selection} busy={disabled}
                  load={mask => {
                    setSelection(clipMask(mask, doc.frame));
                    chooseTool('mask');
                    setOptionsPanel('selection');
                  }} />}
            </>}
            {localSettingsOpen && (tool === 'repair' ? <LocalRepairPanel repair={repair} selection={selection} review={repairCandidate && (() => {
              choosePlan(repairCandidate.id);
              closeOptions();
              setTab('collaboration');
            })} /> : <SubjectSelectionPanel connection={repair} subject={subject} />)}
          </fieldset>
        </aside>}
      </div>
      <Inspector snapshot={snapshot} editor={editor} layer={layer} location={location} selectionPreviewing={selectionPreviewing}
        addRaster={addRaster} addFill={addFill} addAdjustment={addAdjustment} addGroup={addGroup} clipLayer={clipLayer} transferLayer={transferLayer}
        canGroup={canGroup} arrange={arrange} message={setMessage}
        placeImage={placeImage} duplicate={duplicate} remove={remove} moveLayer={moveLayer} busy={disabled}
        assetGenerator={<AssetGenerator key={doc.id} disabled={disabled || selectionPreviewing || tab !== 'edit'}
          full={plans.length >= MAX_PLANS} codex={codex} candidate={recentAsset} generate={generateAsset} preview={previewAsset} />}
        rename={renameLayer} onLayerMenu={(event, layerId) => openEditorMenu(event, 'layers', layerId)}
        editObject={!objectEdit ? openSmartObject : undefined} useLayerMask={useLayerMask}
        propertiesOpen={layerPropertiesOpen} toggleProperties={() => toggleOptions('layer')} tab={tab} setTab={setInspectorTab}
        collaboration={<CodexDock key={codex.conversationId} codex={codex} visible={tab === 'collaboration'} selection={selection} busy={disabled || selectionPreviewing}
          submitMessage={submitMessage} reviewId={pending?.id} previewing={display !== doc} plans={plans} choosePlan={choosePlan}
          proposalPanel={proposalPanel} readProposal={openProposal}
          layers={allLayers} selectLayer={id => { editor.select(id); setTab('edit'); }} />} />
    </main>
    <footer className="statusbar">
      <div className="status-left">
        <span className="image-size">{doc.frame.width} × {doc.frame.height} px</span><span className="divider" />
        {guardedPath && <button type="button" className="text-button path-protection-status" title={'AI 保护区 · ' + guardedPath.name}
          aria-label={'查看 AI 保护区 ' + guardedPath.name} disabled={disabled} onClick={() => selectPath(guardedPath.id)}><Shield size={13} />AI 保护区</button>}
        <span role="status" className="status-message" title={imageSelection.error || message || undefined}>{starting ? '正在打开画布…' : busy ? '正在处理…' : subject.working ? 'SAM 主体选择中…'
          : repair.working ? '本地 AI 修复中…' : imageSelection.error || transfer || message || ((codex.inAssetGeneration || codex.inLayerGeneration) && codex.phase)
            || (display !== doc ? '正在预览 · ' + pending?.name : snapshot.dirty ? '有未保存的更改' : '就绪')}</span>
        {!objectEdit && recoveryStatus.state !== 'idle' && <span className={'recovery-status' + (recoveryStatus.state === 'error' ? ' error-text' : '')}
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
    {contextMenu && <ContextMenu point={contextMenu.point} label={contextMenu.kind === 'canvas' ? '画布菜单' : '图层菜单'} items={menuItems} close={closeContextMenu} />}
    {settingsOpen && <AppSettings codex={codex} theme={theme} setTheme={setTheme} close={() => setSettingsOpen(false)} />}
    {stylePreview && <StyleWindow close={() => setStylePreview(false)} />}
    {newDialog && <NewDocument wideAvailable={desktopColor} close={() => setNewDialog(false)} create={(name, width, height, workingSpace) => {
      const next = blankDocument(name, width, height, workingSpace);
      run(() => recovery.replaceDocument(() => replace(next, false)));
    }} />}
  </div>;
}
