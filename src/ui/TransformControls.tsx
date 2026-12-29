import { RotateCcw } from 'lucide-react';
import { type RasterLayer } from '../editor/document';
import { clamp, maxLayerScale, minLayerScale, placementAngle, placementScale, type Placement, withLayerAngle } from '../editor/geometry';
import { type EditorStore } from '../editor/store';
import { IconButton } from './Controls';

function TransformValue({ label, unit, value, min, max, commit }: {
  label: string; unit: string; value: number; min?: number; max?: number; commit: (number: number) => void;
}) {
  const shown = Number(value.toFixed(2));
  return <label className="size-input">
    {label}<input key={shown} type="number" aria-label={label} min={min} max={max} step="any" defaultValue={shown}
      onBlur={event => {
        const input = event.currentTarget;
        if (!Number.isFinite(input.valueAsNumber)) input.value = String(shown);
        if (input.valueAsNumber !== shown) commit(input.valueAsNumber);
        input.value = String(shown);
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') event.currentTarget.value = String(shown);
        else if (event.key !== 'Enter') return;
        event.preventDefault();
        event.currentTarget.blur();
      }} />{unit}
  </label>;
}

export function TransformControls({ layer, editor }: { layer: RasterLayer; editor: EditorStore }) {
  if (layer.locked || !layer.visible) return <p className="secondary">请选择一个可见、未锁定的像素图层。</p>;
  const angle = placementAngle(layer.placement);
  const scale = placementScale(layer.placement);
  function place(update: (placement: Placement) => Placement) {
    editor.editLayer(layer.id, '变换图层', current => {
      if (current.kind !== 'raster' || current.locked || !current.visible) return current;
      const placement = update(current.placement);
      return placementScale(placement) === placementScale(current.placement) &&
        placementAngle(placement) === placementAngle(current.placement) ? current : { ...current, placement };
    });
  }
  return <div className="transform-values">
    <TransformValue label="缩放" unit="%" value={scale * 100} min={minLayerScale * 100} max={maxLayerScale * 100}
      commit={value => place(placement => ({ ...placement, scale: clamp(value / 100, minLayerScale, maxLayerScale) }))} />
    <TransformValue label="旋转" unit="°" value={angle} commit={value => place(placement => withLayerAngle(placement, value))} />
    <IconButton icon={RotateCcw} label="重置缩放与角度" disabled={angle === 0 && scale === 1}
      onClick={() => place(placement => withLayerAngle({ ...placement, scale: undefined }, 0))} />
  </div>;
}
