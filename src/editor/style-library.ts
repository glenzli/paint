import { newId } from './document';
import { checkImageSize, context2D, decodeImage, encodeCanvas, makeCanvas } from './raster';

export const MAX_STYLE_REFERENCES = 3;
export const MAX_STYLE_TRIALS = 12;
export const MAX_STYLE_PROFILES = 24;
const REFERENCE_EDGE = 768;

export type StyleStrength = 'subtle' | 'balanced' | 'strong';

export const styleStrengths: Record<StyleStrength, { label: string; direction: string }> = {
  subtle: { label: '轻微', direction: 'Keep the original rendering dominant. Introduce only a restrained change in texture and mark making.' },
  balanced: { label: '适中', direction: 'Make the requested medium and mark making clearly recognizable while retaining the source structure and local detail.' },
  strong: { label: '鲜明', direction: 'Fully express the requested medium and shape treatment while keeping the source composition, subject identities, and actions.' },
};

export interface StyleReference { id: string; name: string; image: ArrayBuffer }
export interface StyleDraft { name: string; direction: string; feedback: string; references: StyleReference[] }
export interface StyleProfile {
  id: string;
  name: string;
  direction: string;
  references: StyleReference[];
  sample?: ArrayBuffer;
}

interface TrialRecord { id: string; at: number; draft: StyleDraft; model: string }
export type StyleTrial = TrialRecord & (
  { state: 'running' }
  | { state: 'complete'; sample: ArrayBuffer; recipe: string }
  | { state: 'failed' | 'cancelled'; error: string }
);
export type CompletedStyleTrial = Extract<StyleTrial, { state: 'complete' }>;

export const builtinStyles: readonly StyleProfile[] = [
  { id: 'watercolor', name: '透明水彩', direction: 'Transparent watercolor washes on textured cotton paper, subtle pigment granulation and blooms, soft wet edges against a few sharply drawn graphite details. Let the paper show through bright areas.', references: [] },
  { id: 'cel-anime', name: '赛璐珞动画', direction: 'Clean hand-drawn animation contours, tapered ink lines, flat color regions and one or two distinctly shaped cel-shadow tones, with understated painted light in the background.', references: [] },
  { id: 'ink-wash', name: '墨线淡彩', direction: 'Expressive pressure-weighted ink contours and dry hatching, with a few translucent color washes and conspicuous paper between marks. Retain structure in the linework.', references: [] },
  { id: 'geometric', name: '几何抽象', direction: 'Simplify shapes into interlocking geometric planes and rhythmic flat color. Use a limited palette, different sizes of crisp shapes, and a few contrasting edges to articulate key forms.', references: [] },
  { id: 'print', name: '手工版画', direction: 'Hand-printed relief illustration with chiseled marks, bold silhouettes, limited ink colors, tiny registration irregularities and a warm paper ground.', references: [] },
];

export const emptyStyleDraft: StyleDraft = { name: '', direction: '', feedback: '', references: [] };

export function styleImage(bytes: ArrayBuffer) {
  return new Blob([bytes], { type: 'image/png' });
}

export async function styleReferenceImage(blob: Blob) {
  if (blob.size > 16 * 1024 * 1024) throw new Error('画风参考图最多 16 MiB。');
  const decoded = await decodeImage(blob);
  const { naturalWidth: width, naturalHeight: height } = decoded;
  checkImageSize(width, height);
  const scale = Math.min(1, REFERENCE_EDGE / Math.max(width, height));
  const canvas = makeCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  context2D(canvas).drawImage(decoded, 0, 0, canvas.width, canvas.height);
  // Keep owned bytes across IndexedDB transactions. A WebKit Blob handle can depend on the record it came from.
  try { return await (await encodeCanvas(canvas)).arrayBuffer(); }
  finally { canvas.width = 1; }
}

export async function importStyleReference(file: File): Promise<StyleReference> {
  return { id: newId(), name: file.name.slice(0, 120), image: await styleReferenceImage(file) };
}

type StoreName = 'draft' | 'profiles' | 'trials';
let opening: Promise<IDBDatabase> | undefined;

function database() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('paint-style-library', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('draft');
      request.result.createObjectStore('profiles', { keyPath: 'id' });
      request.result.createObjectStore('trials', { keyPath: 'id' });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('无法打开本机画风库。'));
    request.onblocked = () => reject(new Error('画风库正在被另一窗口使用，请关闭后重试。'));
  }).catch(error => { opening = undefined; throw error; });
  return opening;
}

async function inStore<T>(name: StoreName, mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(name, mode);
    const request = action(transaction.objectStore(name));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? new Error('画风库写入未完成。'));
    transaction.onerror = () => reject(transaction.error ?? request.error ?? new Error('无法访问本机画风库。'));
  });
}

export async function readStyleLibrary() {
  const [draft, profiles, trials] = await Promise.all([
    inStore('draft', 'readonly', store => store.get('current')) as Promise<StyleDraft | undefined>,
    inStore('profiles', 'readonly', store => store.getAll()) as Promise<StyleProfile[]>,
    inStore('trials', 'readonly', store => store.getAll()) as Promise<StyleTrial[]>,
  ]);
  return { draft: draft ?? emptyStyleDraft, profiles, trials: trials.sort((a, b) => b.at - a.at) };
}

export function writeStyleDraft(draft: StyleDraft) {
  return inStore('draft', 'readwrite', store => store.put(draft, 'current'));
}

export function writeStyleTrial(trial: StyleTrial, prune: readonly string[] = []) {
  return inStore('trials', 'readwrite', store => {
    for (const id of prune) store.delete(id);
    return store.put(trial);
  });
}

export function saveStyleProfile(profile: StyleProfile) {
  return inStore('profiles', 'readwrite', store => store.add(profile));
}

export function removeStyleProfile(id: string) {
  return inStore('profiles', 'readwrite', store => store.delete(id));
}
