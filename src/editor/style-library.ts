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
  preview?: StylePreview;
  category?: string;
  material?: string;
  preserveLinesByDefault?: boolean;
}

export interface StylePreview { url: string; column: number; row: number }

interface TrialRecord { id: string; at: number; draft: StyleDraft; model: string }
export type StyleTrial = TrialRecord & (
  { state: 'running' }
  | { state: 'complete'; sample: ArrayBuffer; recipe: string }
  | { state: 'failed' | 'cancelled'; error: string }
);
export type CompletedStyleTrial = Extract<StyleTrial, { state: 'complete' }>;

type Preset = [id: string, name: string, category: string, material: string, direction: string, preserveLinesByDefault?: boolean];

const painterly: Preset[] = [
  ['impasto', '后印象派厚涂', '绘画媒材', '梵高式的向日葵黄与旋涡笔触', 'Post-impressionist oil with dense, directional impasto, sunflower yellows against cobalt, and energetic curved strokes that follow the source forms. Keep the source subjects and their positions.'],
  ['cubist', '立体主义', '抽象与设计', '毕加索式的多视点切面', 'Cubist abstraction using layered angular facets, flattened planes, overlapping views suggested in the rendering, and an ochre and blue palette. Keep the spatial placement and identifying shapes of the subject.'],
  ['xieyi', '写意水墨', '中国画', '宣纸留白、浓淡与飞白', 'Freehand Chinese xieyi ink on xuan paper. Use economical calligraphic marks, wet and dry ink gradients, restrained color, and expansive existing negative space.'],
  ['gongbi', '工笔重彩', '中国画', '细线勾勒、薄层设色', 'Chinese gongbi painting with delicate even contours, meticulous feather or surface patterning, and layered mineral colors on warm silk. Preserve shapes and outlines with fine brush control.'],
  ['blue-green', '青绿山水', '中国画', '《千里江山图》一类的石青石绿', 'Classical Chinese blue-green painting. Use malachite and azurite pigment planes, finely traced ridges and edges, pale gold undertones, and atmospheric separation. Apply the palette and medium to the existing subjects and spatial layout.'],
  ['cel-anime', '日系赛璐珞', '动画与漫画', '干净轮廓、平涂与块状阴影', 'Hand-drawn Japanese cel animation with clean tapered contours, flat color regions, and one or two sharply shaped shadows. Keep the existing composition and camera.'],
  ['gag-comic', '夸张搞笑漫画', '动画与漫画', '表情夸张、角色比例变形、弹性线条', 'Redraw the existing characters as visibly funny gag-comic caricatures. Put humor into the character acting and shapes: exaggerate eyes, brows, mouth or beak, push head-to-body proportions, and use elastic gesture contours while keeping the original action, gaze direction, position, and distinguishing features. Choose exaggerations suited to the actual subject, including animals. Use lively ink outlines, clear silhouettes, and simple flat colors. Give existing objects playful shapes if the source has no characters. Express the humor through the drawing and keep the original cast and scene. Add captions, comic symbols, or props only when requested.', false],
  ['watercolor', '透明水彩', '绘画媒材', '轻薄罩染、纸纹与水痕', 'Transparent watercolor washes on cold pressed paper, pigment granulation and blooms, soft wet edges and a few precisely drawn details. Keep the paper visible in the highlights.'],
  ['crayon', '蜡笔', '绘画媒材', '断续蜡痕、手工纸面', 'Wax crayon with tactile broken-color strokes on toothed paper, softly rounded masses, and direct blocks of pigment. Preserve closely placed hand-drawn marks.'],
];

const graphic: Preset[] = [
  ['ink-wash', '墨线淡彩', '绘画媒材', '钢笔排线、透明淡彩', 'Pressure-weighted ink contours and dry hatching with a few translucent color washes. Retain structure in the linework.'],
  ['geometric', '几何抽象', '抽象与设计', '平面切分、有限配色', 'Simplify existing forms into interlocking geometric planes and rhythmic flat colors, with a few contrasting edges to articulate key features.'],
  ['print', '手工版画', '绘画媒材', '刀刻线条、套色纸纹', 'Hand-printed relief illustration with chiseled marks, bold silhouettes, limited ink colors, and subtle registration irregularities on warm paper.'],
  ['oil', '写实油画', '绘画媒材', '混色层次、写实光影', 'Representational oil painting, mixed pigments, believable surface volume, carefully lost and found edges, and quiet reflected light.'],
  ['graphite', '铅笔素描', '绘画媒材', '石墨排线与黑白明暗', 'Monochrome graphite drawing with layered pencil hatching, a soft range of values, crisp defining accents, and visible paper texture.'],
  ['pastel', '柔和粉彩', '绘画媒材', '柔边、粉粒与明亮色层', 'Dry soft pastel on toned paper, visible chalk pigment grains, broad softened edges, gentle value transitions, and selective firmer highlights.'],
  ['paper', '剪纸拼贴', '抽象与设计', '纸纤维与分层剪影', 'Layered cut-paper collage with tactile colored fibers, distinct silhouettes, slight paper edge shadows, and clean overlaps that follow the source structure.'],
  ['pop-print', '复古波普', '动画与漫画', '点阵印刷、醒目撞色', 'Retro pop-art print with bold contours, offset primary colors, and clearly visible halftone dots. Keep any existing text positions and leave the remaining artwork free of added lettering.'],
  ['pixel', '像素插画', '动画与漫画', '清晰像素、限定色板', 'Hand-placed 32-bit pixel-art blocks, a compact color palette and selective dithering. Align hard pixel edges and preserve the original composition and silhouette.'],
];

function presets(sheet: string, items: Preset[]): StyleProfile[] {
  const url = `${import.meta.env.BASE_URL}styles/${sheet}.webp`;
  return items.map(([id, name, category, material, direction, preserveLinesByDefault], index) => ({ id, name, category, material, direction, preserveLinesByDefault, references: [],
    preview: { url, column: index % 3, row: Math.floor(index / 3) } }));
}

export const builtinStyles: readonly StyleProfile[] = [...presets('painterly', painterly), ...presets('graphic', graphic)];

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

export async function readStyleProfile(id: string) {
  return builtinStyles.find(profile => profile.id === id) ??
    await inStore('profiles', 'readonly', store => store.get(id)) as StyleProfile | undefined;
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
