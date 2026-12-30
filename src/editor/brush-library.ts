import { parsePressureCurve } from './brush-dynamics';
import { defaultBrush, isBrushPreset, type Brush } from './brush';
import { dictionary, numberIn } from './validation';
import { U16_MAX } from './wide-color';

export interface SavedBrush {
  id: string;
  name: string;
  brush: Brush;
}

export interface BrushPreferences {
  brush: Brush;
  selectedBrushId: string | null;
  savedBrushes: SavedBrush[];
}

export const MAX_SAVED_BRUSHES = 24;
export const MAX_BRUSH_NAME = 64;
export const ACTIVE_BRUSH_ID = 'active';
export const BRUSH_PREFERENCE_KEY = 'paint-brush';

function readBrush(input: unknown, previousPreset?: unknown): Brush | null {
  try {
    const brush = dictionary(input);
    if (typeof brush.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(brush.color) || typeof brush.pressure !== 'boolean') return null;
    const { p3Color } = brush;
    const rgb16 = Array.isArray(p3Color) && p3Color.length === 3 &&
      p3Color.every(channel => Number.isInteger(channel) && channel >= 0 && channel <= U16_MAX)
      ? [p3Color[0], p3Color[1], p3Color[2]] as const : undefined;
    const preset = isBrushPreset(brush.preset) ? brush.preset : isBrushPreset(previousPreset) ? previousPreset : 'round';
    return { preset, color: brush.color, p3Color: rgb16, size: numberIn(brush.size, 1, 256),
      hardness: numberIn(brush.hardness, 0, 1), opacity: numberIn(brush.opacity, .01, 1), pressure: brush.pressure,
      stabilization: brush.stabilization == null ? undefined : numberIn(brush.stabilization, 0, 1),
      pressureCurve: brush.pressureCurve == null ? undefined : parsePressureCurve(brush.pressureCurve) };
  } catch {
    return null;
  }
}

export function readBrushPreferences(): BrushPreferences {
  const defaults: BrushPreferences = { brush: defaultBrush, selectedBrushId: null, savedBrushes: [] };
  try {
    const stored = dictionary(JSON.parse(localStorage.getItem(BRUSH_PREFERENCE_KEY) ?? 'null'));
    const brush = readBrush(stored.brush, stored.preset) ?? defaultBrush;
    const savedBrushes: SavedBrush[] = [];
    const ids = new Set([ACTIVE_BRUSH_ID]);
    const names = new Set<string>();
    if (Array.isArray(stored.savedBrushes)) {
      for (const item of stored.savedBrushes.slice(0, MAX_SAVED_BRUSHES)) {
        if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(item.id) ||
            ids.has(item.id) || typeof item.name !== 'string') continue;
        const name = item.name.trim().slice(0, MAX_BRUSH_NAME);
        const preset = readBrush(item.brush);
        if (!name || !preset || names.has(name)) continue;
        ids.add(item.id);
        names.add(name);
        savedBrushes.push({ id: item.id, name, brush: preset });
      }
    }
    const selectedBrushId = savedBrushes.find(item => item.id === stored.selectedBrushId)?.id ?? null;
    return { brush, selectedBrushId, savedBrushes };
  } catch {
    return defaults;
  }
}
