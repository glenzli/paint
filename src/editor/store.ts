import { type Layer, type PaintDocument, blankDocument } from './document';

export interface PixelChange {
  undo(): void;
  redo(): void;
  bytes: number;
}

interface Version { doc: PaintDocument; selectedId: string | null; version: number }
interface Entry { before: Version; after: Version; change?: PixelChange; label: string }

export interface EditorSnapshot extends Version {
  dirty: boolean;
  previewing: boolean;
  undoLabel?: string;
  redoLabel?: string;
}

const HISTORY_BYTES = 64 * 1024 * 1024;
const HISTORY_LENGTH = 60;

export class EditorStore {
  private clock = 0;
  private state: Version = { doc: blankDocument(), selectedId: null, version: 0 };
  private savedVersion = 0;
  private past: Entry[] = [];
  private future: Entry[] = [];
  private listeners = new Set<() => void>();
  private preview: { doc: PaintDocument; label: string } | null = null;
  private snapshot!: EditorSnapshot;

  constructor() {
    this.state.selectedId = this.state.doc.layers.at(-1)?.id ?? null;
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
      dirty: this.state.version !== this.savedVersion || this.preview !== null,
      previewing: this.preview !== null,
      undoLabel: this.preview?.label ?? this.past.at(-1)?.label,
      redoLabel: this.preview ? undefined : this.future.at(-1)?.label,
    };
    this.listeners.forEach(listener => listener());
  }

  replace(doc: PaintDocument, saved = true, layerId?: string | null) {
    const selectedId = doc.layers.find(layer => layer.id === layerId)?.id ?? doc.layers.at(-1)?.id ?? null;
    this.state = { doc, selectedId, version: ++this.clock };
    this.preview = null;
    this.past = [];
    this.future = [];
    this.savedVersion = saved ? this.state.version : -1;
    this.publish();
  }

  markSaved(documentId: string, version: number) {
    if (this.state.doc.id === documentId) {
      this.savedVersion = version;
      this.publish();
    }
  }

  select(id: string) {
    this.commitPreview();
    if (id !== this.state.selectedId && this.state.doc.layers.some(layer => layer.id === id)) {
      this.state = { ...this.state, selectedId: id };
      this.publish();
    }
  }

  private commit(doc: PaintDocument, label: string, selectedId: string | null, change?: PixelChange) {
    if (doc === this.state.doc && !change) return;
    const next = { doc, selectedId, version: ++this.clock };
    this.past.push({ before: this.state, after: next, label, change });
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
    const selected = selectedId === undefined ? this.state.selectedId : selectedId;
    this.commit(next, label, next.layers.some(layer => layer.id === selected) ? selected : next.layers.at(-1)?.id ?? null);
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
    this.edit(label, doc => {
      const stack = [...doc.layers];
      const index = stack.findIndex(candidate => candidate.id === this.state.selectedId);
      stack.splice(index < 0 ? stack.length : index + 1, 0, layer);
      return { ...doc, layers: stack };
    }, layer.id);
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
    this.state = entry.before;
    this.future.push(entry);
    this.publish();
  }

  redo() {
    this.commitPreview();
    const entry = this.future.pop();
    if (!entry) return;
    entry.change?.redo();
    this.state = entry.after;
    this.past.push(entry);
    this.publish();
  }
}

function withLayer(doc: PaintDocument, id: string, update: (layer: Layer) => Layer) {
  const index = doc.layers.findIndex(layer => layer.id === id);
  if (index < 0) return doc;
  const layer = update(doc.layers[index]);
  if (layer === doc.layers[index]) return doc;
  const layers = [...doc.layers];
  layers[index] = layer;
  return { ...doc, layers };
}
