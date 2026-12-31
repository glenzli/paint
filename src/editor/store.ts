import { type Layer, type PaintDocument, blankDocument, newId } from './document';
import { addLayerToStack, changeLayer, checkLayerTree, findLayer } from './layers';
import { clipMask, type Mask } from './mask';
import { checkPlans, type SavedPlan } from './plans';

export interface PixelChange {
  undo(): void;
  redo(): void;
  bytes: number;
}

interface Version { doc: PaintDocument; selectedId: string | null; selectedIds: readonly string[]; version: number }
interface Entry { before: Version; after: Version; change?: PixelChange; label: string }

export interface EditorSnapshot extends Version {
  planVersion: number;
  canReselect: boolean;
  dirty: boolean;
  previewing: boolean;
  undoLabel?: string;
  redoLabel?: string;
}

const HISTORY_BYTES = 64 * 1024 * 1024;
const HISTORY_LENGTH = 60;

export class EditorStore {
  private clock = 0;
  private state: Version = { doc: { ...blankDocument(), artworkRevision: newId() }, selectedId: null, selectedIds: [], version: 0 };
  private savedVersion = 0;
  private planVersion = 0;
  private savedPlanVersion = 0;
  private past: Entry[] = [];
  private future: Entry[] = [];
  private listeners = new Set<() => void>();
  private preview: { doc: PaintDocument; label: string } | null = null;
  private deselected: Mask | null = null;
  private snapshot!: EditorSnapshot;

  constructor() {
    this.state.selectedId = this.state.doc.layers.at(-1)?.id ?? null;
    this.state.selectedIds = this.state.selectedId ? [this.state.selectedId] : [];
    this.publish();
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish() {
    this.snapshot = {
      ...this.state, doc: this.preview?.doc ?? this.state.doc,
      canReselect: !this.state.doc.activeSelection && Boolean(this.deselected),
      planVersion: this.planVersion,
      dirty: this.state.version !== this.savedVersion || this.planVersion !== this.savedPlanVersion || this.preview !== null,
      previewing: this.preview !== null,
      undoLabel: this.preview?.label ?? this.past.at(-1)?.label,
      redoLabel: this.preview ? undefined : this.future.at(-1)?.label,
    };
    this.listeners.forEach(listener => listener());
  }

  replace(doc: PaintDocument, saved = true, layerId?: string | null) {
    const selectedId = findLayer(doc.layers, layerId)?.layer.id ?? doc.layers.at(-1)?.id ?? null;
    this.state = { doc: doc.artworkRevision ? doc : { ...doc, artworkRevision: newId() },
      selectedId, selectedIds: selectedId ? [selectedId] : [], version: ++this.clock };
    this.preview = null;
    this.deselected = null;
    this.past = [];
    this.future = [];
    this.savedVersion = saved ? this.state.version : -1;
    this.savedPlanVersion = this.planVersion = 0;
    this.publish();
  }

  markSaved(snapshot: EditorSnapshot) {
    if (this.state.doc.id === snapshot.doc.id) {
      this.savedVersion = snapshot.version;
      this.savedPlanVersion = snapshot.planVersion;
      this.publish();
    }
  }

  select(id: string) {
    if (findLayer(this.state.doc.layers, id)) this.selectLayers([id], id);
  }

  selectLayers(ids: readonly string[], primary: string | null) {
    this.commitPreview();
    const selectedIds = Array.from(new Set(ids)).filter(id => Boolean(findLayer(this.state.doc.layers, id)));
    const selectedId = primary && selectedIds.includes(primary) ? primary : selectedIds.at(-1) ?? null;
    if (selectedId === this.state.selectedId && selectedIds.length === this.state.selectedIds.length
      && selectedIds.every((id, i) => id === this.state.selectedIds[i])) return;
    this.state = { ...this.state, selectedId, selectedIds };
    this.publish();
  }

  setSelection(mask: Mask | null, label = mask ? '修改选区' : '取消选区') {
    this.commitPreview();
    const { doc } = this.state;
    const activeSelection = (mask && clipMask(mask, doc.frame)) ?? undefined;
    if (activeSelection === doc.activeSelection) return;
    if (!activeSelection && doc.activeSelection) this.deselected = doc.activeSelection;
    this.commit({ ...doc, activeSelection }, label, this.state.selectedId);
  }

  reselect() {
    if (!this.state.doc.activeSelection && this.deselected) this.setSelection(this.deselected, '重选上一次选区');
  }

  editPlans(update: (plans: SavedPlan[]) => SavedPlan[]) {
    const plans = update(this.state.doc.plans ?? []);
    if (plans === this.state.doc.plans) return;
    checkPlans(this.state.doc.layers, plans);
    this.planVersion++;
    this.state = { ...this.state, doc: { ...this.state.doc, plans } };
    if (this.preview) this.preview.doc = { ...this.preview.doc, plans };
    this.publish();
  }

  private commit(doc: PaintDocument, label: string, selectedId: string | null, change?: PixelChange, selectedIds = this.state.selectedIds) {
    if (doc === this.state.doc && !change) return;
    if (doc.plans !== this.state.doc.plans) this.planVersion++;
    const before = this.state.doc;
    const artworkChanged = Boolean(change) || doc.layers !== before.layers || doc.frame !== before.frame || doc.workingSpace !== before.workingSpace;
    const next = { doc: artworkChanged ? { ...doc, artworkRevision: newId() } : doc, selectedId, selectedIds, version: ++this.clock };
    this.past.push({ before: artworkVersion(this.state), after: artworkVersion(next), label, change });
    this.state = next;
    this.future = [];
    let bytes = this.past.reduce((total, entry) => total + (entry.change?.bytes ?? 0), 0);
    while (this.past.length > HISTORY_LENGTH || (bytes > HISTORY_BYTES && this.past.length > 1)) {
      bytes -= this.past.shift()?.change?.bytes ?? 0;
    }
    this.publish();
  }

  commitPreview() {
    if (!this.preview) return;
    const { doc, label } = this.preview;
    this.preview = null;
    this.commit(doc, label, this.state.selectedId);
  }

  cancelPreview() {
    if (!this.preview) return;
    this.preview = null;
    this.publish();
  }

  edit(label: string, update: (doc: PaintDocument) => PaintDocument, selectedId?: string | null) {
    this.commitPreview();
    const next = update(this.state.doc);
    if (next.layers !== this.state.doc.layers) checkLayerTree(next.layers);
    if (next.plans !== this.state.doc.plans && next.plans) checkPlans(next.layers, next.plans);
    const previous = selectedId === undefined ? this.state.selectedIds : selectedId ? [selectedId] : [];
    const valid = next.layers === this.state.doc.layers && selectedId === undefined ? previous
      : previous.filter(id => Boolean(findLayer(next.layers, id)));
    const preferred = selectedId === undefined ? this.state.selectedId : selectedId;
    const primary = preferred && valid.includes(preferred) ? preferred : valid.at(-1) ?? next.layers.at(-1)?.id ?? null;
    this.commit(next, label, primary, undefined, valid.length || !primary ? valid : [primary]);
  }

  editLayer(id: string, label: string, update: (layer: Layer) => Layer) {
    this.edit(label, doc => withLayer(doc, id, update));
  }

  previewLayer(id: string, label: string, update: (layer: Layer) => Layer) {
    const current = this.preview?.doc ?? this.state.doc;
    const doc = withLayer(current, id, update);
    if (doc === current) return;
    this.preview = { doc, label };
    this.publish();
  }

  addLayer(layer: Layer, label: string) {
    this.edit(label, doc => ({ ...doc, layers: addLayerToStack(doc.layers, this.state.selectedId, layer) }), layer.id);
  }

  commitPixels(label: string, change: PixelChange) {
    this.commitPreview();
    this.commit(this.state.doc, label, this.state.selectedId, change);
  }

  undo() {
    this.commitPreview();
    const entry = this.past.pop();
    if (!entry) return;
    entry.change?.undo();
    this.restoreVersion(entry.before);
    this.future.push(entry);
    this.publish();
  }

  redo() {
    this.commitPreview();
    const entry = this.future.pop();
    if (!entry) return;
    entry.change?.redo();
    this.restoreVersion(entry.after);
    this.past.push(entry);
    this.publish();
  }

  private restoreVersion(version: Version) {
    // Undo reinstates the artwork. Plan selections and provenance stay current.
    const { plans } = this.state.doc;
    this.state = version.doc.plans === plans ? version : { ...version, doc: { ...version.doc, plans } };
  }
}

function artworkVersion(version: Version): Version {
  return version.doc.plans ? { ...version, doc: { ...version.doc, plans: undefined } } : version;
}

function withLayer(doc: PaintDocument, id: string, update: (layer: Layer) => Layer) {
  const layers = changeLayer(doc.layers, id, update);
  return layers === doc.layers ? doc : { ...doc, layers };
}
