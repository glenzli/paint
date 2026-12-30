import { Brush, Crop, Eraser, Focus, Hand, Lasso, MousePointer2, Paintbrush, Pipette, Scaling, Sparkles, SquareDashed, Stamp, Type, WandSparkles } from 'lucide-react';

export const tools = [
  { id: 'move', label: '移动', key: 'V', icon: MousePointer2 },
  { id: 'transform', label: '变换图层', key: 'T', icon: Scaling },
  { id: 'select', label: '矩形选区', key: 'M', icon: SquareDashed },
  { id: 'lasso', label: '套索', key: 'L', icon: Lasso },
  { id: 'subject', label: '主体选择', key: 'W', icon: Focus },
  { id: 'mask', label: '选区画笔', key: 'Q', icon: Paintbrush },
  { id: 'crop', label: '裁切', key: 'C', icon: Crop },
  { id: 'text', label: '文字', key: 'Y', icon: Type },
  { id: 'brush', label: '画笔', key: 'B', icon: Brush },
  { id: 'erase', label: '橡皮擦', key: 'E', icon: Eraser },
  { id: 'clone', label: '仿制图章', key: 'S', icon: Stamp },
  { id: 'heal', label: '修复画笔', key: 'J', icon: WandSparkles },
  { id: 'repair', label: '本地 AI 修复', key: 'R', icon: Sparkles },
  { id: 'sample', label: '吸管', key: 'I', icon: Pipette },
  { id: 'hand', label: '抓手', key: 'H', icon: Hand },
] as const;

export type Tool = typeof tools[number]['id'];

export function isRetouch(tool: Tool): tool is 'clone' | 'heal' {
  return tool === 'clone' || tool === 'heal';
}

export function isSelectionTool(tool: Tool) {
  return tool === 'select' || tool === 'lasso' || tool === 'mask';
}

export function hasBrushSize(tool: Tool) {
  return tool === 'brush' || tool === 'erase' || tool === 'mask' || tool === 'repair' || isRetouch(tool);
}

export function textInput(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable=true], dialog'));
}
