import { RotateCcw } from 'lucide-react';
import { placeRasterLayer, type RasterLayer } from '../editor/document';
import { clamp, maxLayerScale, minLayerScale, placementAngle, placementScale, placementScaleY, type Placement, withLayerAngle, withLayerScales } from '../editor/geometry';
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
  const sx = placementScale(layer.placement), sy = placementScaleY(layer.placement);
  function place(update: (placement: Placement) => Placement) {
    editor.editLayer(layer.id, '变换图层', current => {
      if (current.kind !== 'raster' || current.locked || !current.visible) return current;
      return placeRasterLayer(current, update(current.placement));
    });
  }
  return <div className="transform-values">
    <TransformValue label="横向缩放" unit="%" value={sx * 100} min={minLayerScale * 100} max={maxLayerScale * 100}
      commit={value => place(placement => withLayerScales(placement, clamp(value / 100, minLayerScale, maxLayerScale), placementScaleY(placement)))} />
    <TransformValue label="纵向缩放" unit="%" value={sy * 100} min={minLayerScale * 100} max={maxLayerScale * 100}
      commit={value => place(placement => withLayerScales(placement, placementScale(placement), clamp(value / 100, minLayerScale, maxLayerScale)))} />
    <TransformValue label="旋转" unit="°" value={angle} commit={value => place(placement => withLayerAngle(placement, value))} />
    <IconButton icon={RotateCcw} label="重置缩放、旋转和透视" disabled={angle === 0 && sx === 1 && sy === 1 && !layer.placement.perspective}
      onClick={() => place(placement => withLayerAngle(withLayerScales({ ...placement, perspective: undefined }, 1, 1), 0))} />
  </div>;
}
