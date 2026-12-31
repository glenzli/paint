import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ACTIVE_BRUSH_ID, type BrushPreferences } from './brush-library';
import { type PaintDocument } from './document';
import { type Mask } from './mask';
import { captureCanvas } from './renderer';

export const desktopCodex = isTauri();
export const preferredAiModel = { model: 'gpt-6.2-sol', effort: 'medium' } as const;
export type CodexMode = 'chat' | 'sketch';
export interface ModelChoice { model: string; effort?: string }

export interface CodexRuntime {
  source: 'automatic' | 'custom' | 'environment';
  executable: string | null;
  available: boolean;
}

export interface CodexModel {
  model: string;
  displayName: string;
  isDefault: boolean;
  defaultReasoningEffort: string | null;
  supportedReasoningEfforts: { reasoningEffort: string }[];
}

export interface CodexTurn {
  id: string;
  user: string;
  scope: string;
  reply?: string;
  error?: string;
  review?: string;
  acceptedLayers?: string[];
}

interface Progress { requestId: string; phase: 'connecting' | 'thinking' | 'waitingForImage' | 'generating' | 'readingImage' }
interface Reply { reply: string; proposal: unknown }

export function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('无法编码画布快照。'));
    reader.onerror = () => reject(new Error('无法编码画布快照。'));
    reader.readAsDataURL(blob);
  });
}

export async function codexSnapshot(doc: PaintDocument, selection: Mask | null,
  { brush, savedBrushes, selectedBrushId }: BrushPreferences, previousReview: string | null) {
  const { canvas, crop } = await captureCanvas(doc, selection);
  const [image, detail] = await Promise.all([dataUrl(canvas), crop ? dataUrl(crop) : null]);
  return {
    canvas: image,
    selection: detail,
    context: {
      canvas: { width: doc.frame.width, height: doc.frame.height },
      selection: selection && { x: selection.x - doc.frame.x, y: selection.y - doc.frame.y, width: selection.width, height: selection.height },
      activeBrush: { id: ACTIVE_BRUSH_ID, name: savedBrushes.find(item => item.id === selectedBrushId)?.name,
        preset: brush.preset ?? 'round', color: brush.color, size: brush.size, hardness: brush.hardness,
        opacity: brush.opacity, pressure: brush.pressure, pressureCurve: brush.pressureCurve ?? null,
        stabilization: brush.stabilization ?? 0 },
      savedBrushes: savedBrushes.map(item => ({ id: item.id, name: item.name, preset: item.brush.preset ?? 'round', size: item.brush.size })),
      previousReview,
    },
  };
}

export function codexModels() {
  return invoke<CodexModel[]>('codex_models');
}

export const readCodexRuntime = () => invoke<CodexRuntime>('codex_runtime');
export const chooseCodexExecutable = () => invoke<CodexRuntime | null>('choose_codex_executable');
export const resetCodexExecutable = () => invoke<CodexRuntime>('reset_codex_executable');
export const onCodexRuntimeChange = (handler: () => void) => listen('paint-codex-runtime-changed', handler);

export function codexProgress(handler: (progress: Progress) => void) {
  return listen<Progress>('paint-codex-progress', event => handler(event.payload));
}

export function askCodex(request: Awaited<ReturnType<typeof codexSnapshot>> & {
  requestId: string; conversationId: string; model: string; effort?: string; message: string; history: unknown;
}) {
  return invoke<Reply>('codex_chat', { request });
}

export function generateSketch(request: { requestId: string; model: string; effort?: string; message: string; sketch: string }) {
  return invoke<ArrayBuffer>('codex_generate_sketch', { request });
}

export interface StyleImageInput { direction: string; source?: string; references: string[] }
export interface GeneratedAssetInput { description: string; transparent: boolean }

export async function generateStyle(request: StyleImageInput & { requestId: string; model: string; effort?: string }) {
  const result = await invoke<ArrayBuffer>('codex_generate_style', { request });
  if (result.byteLength < 28) throw new Error('Codex 返回的画风图片无效。');
  const recipeLength = new DataView(result).getUint32(0);
  if (recipeLength > 6400 || recipeLength + 28 > result.byteLength) throw new Error('Codex 返回的画风描述无效。');
  const recipe = new TextDecoder().decode(new Uint8Array(result, 4, recipeLength));
  const image = new Blob([new Uint8Array(result, 4 + recipeLength)], { type: 'image/png' });
  return { recipe, image };
}

export async function generateAsset(request: GeneratedAssetInput & { requestId: string; model: string; effort?: string }) {
  const result = await invoke<ArrayBuffer>('codex_generate_asset', { request });
  return new Blob([result], { type: 'image/png' });
}

export function stopCodex(requestId: string) {
  return invoke('codex_cancel', { requestId });
}

export function forgetCodex(conversationId: string) {
  return invoke('codex_forget', { conversationId });
}
