import { invoke } from '@tauri-apps/api/core';
import { appendFileChunks, assetOrigin, fileChunkBytes, readFileAsset, readFileStream,
  type FileAsset, type NativeFileRange, type ReadTicket } from './file-stream';
import { decodeProject, encodeProjectParts } from './project';
import { type EditorSnapshot, type EditorStore } from './store';

const idleDelay = 1600;
const maxDelay = 7000;
const headerBytes = 6;
const maxLayerId = 1024;
const draftMagic = 0x50524431;

type RecoveryStatus = { state: 'idle' | 'pending' | 'writing' | 'saved' } | { state: 'error'; message: string };
interface RecoveryAsset { id: string; size: number }
interface RecoveryReader { ticket: number; selectedId: string; assets: RecoveryAsset[] }
interface RecoveryWriter { ticket: number; missing: number[] }

const recoveryAssets = new WeakMap<FileAsset, string>();

export async function readRecovery() {
  const snapshot = await invoke<RecoveryReader | null>('read_recovery_snapshot');
  if (snapshot) return readIncrementalRecovery(snapshot);
  const ticket = await invoke<ReadTicket | null>('read_recovery');
  if (!ticket) return null;
  const blob = await readFileStream(ticket);
  if (blob.size < headerBytes) throw new Error('自动保存副本不完整。');
  const header = new DataView(await blob.slice(0, headerBytes).arrayBuffer());
  const length = header.getUint16(4, true);
  const start = headerBytes + length;
  if (header.getUint32(0) !== draftMagic || length > maxLayerId || start >= blob.size) {
    throw new Error('自动保存副本格式无效。');
  }
  const selectedId = new TextDecoder('utf-8', { fatal: true }).decode(await blob.slice(headerBytes, start).arrayBuffer());
  const doc = await decodeProject(blob.slice(start));
  return { doc, selectedId: selectedId || null };
}

async function readIncrementalRecovery({ ticket, selectedId, assets }: RecoveryReader) {
  try {
    const prefix = new Blob([await invoke<ArrayBuffer>('read_recovery_prefix', { ticket })]);
    const offsets = new Map<number, number>();
    let size = prefix.size;
    assets.forEach((asset, index) => {
      offsets.set(size, index);
      size += asset.size;
    });
    const decodedAssets = new Map<string, Promise<Blob>>();
    function readAsset(index: number, type: string) {
      const { id, size } = assets[index];
      const key = id + '/' + type;
      const cached = decodedAssets.get(key);
      if (cached) return cached;
      const pending = (async () => {
        const chunks: BlobPart[] = [];
        for (let offset = 0; offset < size; offset += fileChunkBytes) {
          const length = Math.min(size - offset, fileChunkBytes);
          const buffer = await invoke<ArrayBuffer>('read_recovery_asset', { ticket, index, offset, length });
          if (buffer.byteLength !== length) throw new Error('自动保存资源不完整。');
          chunks.push(new Blob([buffer]));
        }
        const blob = new Blob(chunks, { type });
        recoveryAssets.set(blob, id);
        return blob;
      })();
      decodedAssets.set(key, pending);
      return pending;
    }
    const doc = await decodeProject({ size, slice(start, end, type = '') {
      if (end <= prefix.size) return prefix.slice(start, end, type);
      const index = offsets.get(start);
      if (index === undefined || assets[index].size !== end - start) throw new Error('自动保存资源位置无效。');
      return readAsset(index, type);
    } });
    return { doc, selectedId: selectedId || null };
  } finally {
    await invoke('close_recovery_snapshot', { ticket }).catch(() => undefined);
  }
}

async function writeRecovery(prefix: Blob, assets: FileAsset[], selectedId: string) {
  const sources: { index: number; range: NativeFileRange }[] = [];
  const entries = assets.map((asset, index) => {
    const id = recoveryAssets.get(asset) ?? crypto.randomUUID().replaceAll('-', '');
    recoveryAssets.set(asset, id);
    const origin = assetOrigin(asset);
    if (origin) {
      const { fileId, offset, size } = origin;
      sources.push({ index, range: { fileId, offset, size } });
    }
    return { id, size: asset.size };
  });
  const { ticket, missing } = await invoke<RecoveryWriter>('start_recovery_update', { selectedId, prefixBytes: prefix.size, assets: entries, sources });
  try {
    const parts = [prefix];
    for (const index of missing) parts.push(await readFileAsset(assets[index]));
    await appendFileChunks({ id: ticket }, new Blob(parts), 'append_recovery_chunk');
    await invoke('commit_recovery_update', { ticket });
  } catch (error) {
    await invoke('cancel_recovery_update', { ticket }).catch(() => undefined);
    throw error;
  }
}

function revision(snapshot: EditorSnapshot) {
  return snapshot.dirty ? JSON.stringify([snapshot.doc.id, snapshot.version, snapshot.planVersion, snapshot.selectedId]) : null;
}

export class ProjectRecovery {
  private active = false;
  private hasDraft = false;
  private written: string | null = null;
  private failedOn: EditorSnapshot | null = null;
  private capturingGesture = false;
  private replacing = false;
  private pendingSince: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<boolean> | null = null;
  private status: RecoveryStatus = { state: 'idle' };
  private unsubscribe?: () => void;
  private listeners = new Set<() => void>();

  constructor(private editor: EditorStore) {}

  get available() { return this.active; }

  getStatus = () => this.status;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private report(status: RecoveryStatus) {
    if (status.state !== 'error' && status.state === this.status.state) return;
    this.status = status;
    this.listeners.forEach(listener => listener());
  }

  failed(error: unknown) {
    this.report({ state: 'error', message: error instanceof Error ? error.message : String(error) });
  }

  start(restored: boolean) {
    this.active = true;
    this.hasDraft = restored;
    this.written = restored ? revision(this.editor.getSnapshot()) : null;
    this.unsubscribe = this.editor.subscribe(this.schedule);
    this.schedule();
  }

  stop() {
    this.active = false;
    this.unsubscribe?.();
    clearTimeout(this.timer);
  }

  gesture(active: boolean) {
    if (active === this.capturingGesture) return;
    this.capturingGesture = active;
    this.schedule();
  }

  private needsWrite(snapshot: EditorSnapshot) {
    const key = revision(snapshot);
    return key === null ? this.hasDraft : key !== this.written;
  }

  private schedule = () => {
    clearTimeout(this.timer);
    if (!this.active || this.replacing || this.capturingGesture || this.writing) return;
    const snapshot = this.editor.getSnapshot();
    if (snapshot.previewing) return;
    if (!this.needsWrite(snapshot)) {
      this.pendingSince = null;
      this.report({ state: this.hasDraft ? 'saved' : 'idle' });
      return;
    }
    if (this.failedOn === snapshot) return;
    this.pendingSince ??= performance.now();
    this.report({ state: 'pending' });
    const delay = snapshot.dirty ? Math.max(0, Math.min(idleDelay, maxDelay - (performance.now() - this.pendingSince))) : 0;
    this.timer = setTimeout(() => { void this.flush(); }, delay);
  };

  async flush(): Promise<boolean> {
    clearTimeout(this.timer);
    while (this.active && !this.replacing && !this.capturingGesture) {
      if (this.writing) {
        if (!await this.writing) return false;
        continue;
      }
      const snapshot = this.editor.getSnapshot();
      if (snapshot.previewing) return false;
      if (!this.needsWrite(snapshot)) return true;
      this.writing = this.persist(snapshot).finally(() => {
        this.writing = null;
        this.schedule();
      });
    }
    return false;
  }

  private async persist(snapshot: EditorSnapshot) {
    const key = revision(snapshot);
    this.report({ state: 'writing' });
    try {
      if (key === null) {
        await invoke('clear_recovery');
      } else {
        const { prefix, assets } = await encodeProjectParts(snapshot.doc);
        // Keeping this committed revision lets the next draft catch up with strokes made during the write.
        if (!this.active || this.replacing) return false;
        await writeRecovery(prefix, assets, snapshot.selectedId ?? '');
      }
      this.written = key;
      this.hasDraft = key !== null;
      this.failedOn = null;
      return true;
    } catch (error) {
      this.failedOn = snapshot;
      this.failed(error);
      return false;
    }
  }

  async replaceDocument(replace: () => void) {
    this.replacing = true;
    clearTimeout(this.timer);
    try {
      await this.writing;
      if (this.hasDraft) await invoke('clear_recovery');
      this.hasDraft = false;
      this.written = null;
      this.failedOn = null;
      this.pendingSince = null;
      replace();
    } finally {
      this.replacing = false;
      this.schedule();
    }
  }
}
