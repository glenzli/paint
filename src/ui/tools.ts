import { Brush, Crop, Eraser, Hand, MousePointer2, Pipette, SquareDashed } from 'lucide-react';

export const tools = [
  { id: 'move', label: '移动', key: 'V', icon: MousePointer2 },
  { id: 'select', label: '矩形选区', key: 'M', icon: SquareDashed },
  { id: 'crop', label: '裁切', key: 'C', icon: Crop },
  { id: 'brush', label: '画笔', key: 'B', icon: Brush },
  { id: 'erase', label: '橡皮擦', key: 'E', icon: Eraser },
  { id: 'sample', label: '吸管', key: 'I', icon: Pipette },
  { id: 'hand', label: '抓手', key: 'H', icon: Hand },
] as const;

export type Tool = typeof tools[number]['id'];

export function textInput(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable=true], dialog'));
}
