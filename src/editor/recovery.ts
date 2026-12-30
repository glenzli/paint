import { invoke } from '@tauri-apps/api/core';
import { readFileStream, writeFileStream, type FileTicket, type ReadTicket } from './file-stream';
import { decodeProject, encodeProject } from './project';
import { type EditorSnapshot, type EditorStore } from './store';

const idleDelay = 1600;
const maxDelay = 7000;
const headerBytes = 6;
const maxLayerId = 1024;
const draftMagic = 0x50524431;

type RecoveryStatus = { state: 'idle' | 'pending' | 'writing' | 'saved' } | { state: 'error'; message: string };

export async function readRecovery() {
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

async function encodeRecovery(snapshot: EditorSnapshot) {
  const project = await encodeProject(snapshot.doc);
  const layerId = new TextEncoder().encode(snapshot.selectedId ?? '');
  if (layerId.length > maxLayerId) throw new Error('活动图层标识过长。');
  const header = new DataView(new ArrayBuffer(headerBytes));
  header.setUint32(0, draftMagic);
  header.setUint16(4, layerId.byteLength, true);
  return new Blob([header.buffer, layerId, project]);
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
        const blob = await encodeRecovery(snapshot);
        // Keeping this committed revision lets the next draft catch up with strokes made during the write.
        if (!this.active || this.replacing) return false;
        const ticket = await invoke<FileTicket>('start_recovery_stream');
        await writeFileStream(ticket, blob);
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
