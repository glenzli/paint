import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Minus } from 'lucide-react';
import { curveEvaluator, curvePointLimit } from '../editor/curves';
import { clamp, type Point } from '../editor/geometry';
import { IconButton } from './Controls';

const inset = 10;
const gap = .004;
const frame = (node: HTMLCanvasElement) => ({
  width: Math.max(1, node.clientWidth - 2 * inset),
  height: Math.max(1, node.clientHeight - 2 * inset),
});

export function CurveEditor({ points, color, label, disabled, monotonic = false, change, commit, cancel }: {
  points: Point[]; color: string; label: string; disabled: boolean; change: (points: Point[]) => void;
  monotonic?: boolean; commit?: () => void; cancel?: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const gesture = useRef<{ index: number; pointer: number } | null>(null);
  const [active, setActive] = useState(1);
  const state = useRef({ points, color, active });
  state.current = { points, color, active };

  function update(value: Point[], index = active) {
    state.current = { ...state.current, points: value, active: index };
    change(value);
  }

  function setPoint(requested: number, point: Point) {
    const current = state.current.points;
    const index = Math.min(requested, current.length - 1);
    if (monotonic && (index === 0 || index === current.length - 1)) return;
    const low = index === 0 ? 0 : current[index - 1].x + gap;
    const high = index === current.length - 1 ? 1 : current[index + 1].x - gap;
    const x = index === 0 ? 0 : index === current.length - 1 ? 1 : clamp(point.x, Math.min(low, high), Math.max(low, high));
    const y = monotonic ? clamp(point.y, current[index - 1].y, current[index + 1].y) : clamp(point.y, 0, 1);
    update(current.map((value, i) => i === index ? { x, y } : value), index);
  }

  function removePoint() {
    if (disabled || active < 1 || active >= points.length - 1) return;
    const next = points.filter((_, index) => index !== active);
    const selected = Math.min(active, next.length - 1);
    setActive(selected);
    update(next, selected);
    commit?.();
  }

  function draw() {
    const element = canvas.current;
    if (!element) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(element.clientWidth * ratio));
    const height = Math.max(1, Math.round(element.clientHeight * ratio));
    if (element.width !== width) element.width = width;
    if (element.height !== height) element.height = height;
    const ctx = element.getContext('2d')!;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, element.clientWidth, element.clientHeight);
    const plot = frame(element);
    const style = getComputedStyle(element);
    const tone = (point: Point) => [inset + point.x * plot.width, inset + (1 - point.y) * plot.height] as const;
    ctx.strokeStyle = style.getPropertyValue('--strong-line').trim();
    ctx.lineWidth = .75;
    for (let line = 0; line <= 4; line++) {
      const progress = line / 4;
      ctx.beginPath();
      ctx.moveTo(...tone({ x: progress, y: 0 }));
      ctx.lineTo(...tone({ x: progress, y: 1 }));
      ctx.moveTo(...tone({ x: 0, y: progress }));
      ctx.lineTo(...tone({ x: 1, y: progress }));
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.setLineDash([3, 3]);
    ctx.moveTo(...tone({ x: 0, y: 0 }));
    ctx.lineTo(...tone({ x: 1, y: 1 }));
    ctx.stroke();
    ctx.setLineDash([]);
    const current = state.current;
    const evaluate = curveEvaluator(current.points);
    const ink = current.color || style.getPropertyValue('--ink').trim();
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.65;
    ctx.beginPath();
    for (let sample = 0; sample <= 160; sample++) {
      const x = sample / 160;
      const screen = tone({ x, y: evaluate(x) });
      if (sample) ctx.lineTo(...screen);
      else ctx.moveTo(...screen);
    }
    ctx.stroke();
    current.points.forEach((point, index) => {
      ctx.beginPath();
      ctx.arc(...tone(point), index === current.active ? 4.5 : 3.3, 0, 2 * Math.PI);
      ctx.fillStyle = index === current.active ? ink : style.getPropertyValue('--surface').trim();
      ctx.fill();
      ctx.stroke();
    });
  }

  useLayoutEffect(draw);
  useLayoutEffect(() => {
    const element = canvas.current!;
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  function pointer(event: PointerEvent<HTMLCanvasElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const plot = frame(event.currentTarget);
    return {
      point: { x: clamp((event.clientX - bounds.left - inset) / plot.width, 0, 1),
        y: clamp(1 - (event.clientY - bounds.top - inset) / plot.height, 0, 1) },
      plot,
    };
  }

  const selectedIndex = Math.min(active, points.length - 1);
  const selected = points[selectedIndex];
  const endpoint = selectedIndex === 0 || selectedIndex === points.length - 1;
  const units = monotonic ? 100 : 255;
  return <div className="curve-control">
    <canvas ref={canvas} aria-label={label + '曲线图'} tabIndex={disabled ? -1 : 0} onPointerDown={event => {
      if (disabled || event.button !== 0) return;
      const { point, plot } = pointer(event);
      let index = points.findIndex(item => Math.hypot((point.x - item.x) * plot.width, (point.y - item.y) * plot.height) <= 12);
      if (index < 0) {
        if (points.length >= curvePointLimit || point.x < gap || point.x > 1 - gap) return;
        index = points.findIndex(item => point.x < item.x);
        if (point.x - points[index - 1].x < gap || points[index].x - point.x < gap) return;
        const y = monotonic ? clamp(point.y, points[index - 1].y, points[index].y) : point.y;
        update([...points.slice(0, index), { ...point, y }, ...points.slice(index)], index);
      }
      setActive(index);
      gesture.current = { index, pointer: event.pointerId };
      event.currentTarget.setPointerCapture(event.pointerId);
    }} onPointerMove={event => {
      const current = gesture.current;
      if (current?.pointer === event.pointerId) setPoint(current.index, pointer(event).point);
    }} onPointerUp={event => {
      if (gesture.current?.pointer === event.pointerId) {
        gesture.current = null;
        commit?.();
      }
    }} onPointerCancel={() => { gesture.current = null; cancel?.(); }}
    onLostPointerCapture={() => {
      if (gesture.current) { gesture.current = null; commit?.(); }
    }} onKeyDown={event => {
      if (disabled) return;
      const step = (event.shiftKey ? 8 : 1) / units;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        removePoint();
      } else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault();
        setPoint(active, {
          x: selected.x + (event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0),
          y: selected.y + (event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0),
        });
        commit?.();
      }
    }} />
    <div className="curve-points">
      <label>{monotonic ? '输入 %' : '输入'}<input type="number" aria-label={monotonic ? '压感输入' : '曲线点输入'} min={0} max={units}
        value={Math.round(selected.x * units)} disabled={disabled || endpoint} onChange={event => {
          if (Number.isFinite(event.currentTarget.valueAsNumber)) setPoint(active, { ...selected, x: event.currentTarget.valueAsNumber / units });
        }} onBlur={commit} onKeyUp={commit} /></label>
      <label>{monotonic ? '输出 %' : '输出'}<input type="number" aria-label={monotonic ? '压感输出' : '曲线点输出'} min={0} max={units}
        value={Math.round(selected.y * units)} disabled={disabled || (monotonic && endpoint)} onChange={event => {
          if (Number.isFinite(event.currentTarget.valueAsNumber)) setPoint(active, { ...selected, y: event.currentTarget.valueAsNumber / units });
        }} onBlur={commit} onKeyUp={commit} /></label>
      <IconButton icon={Minus} label="删除曲线点" disabled={disabled || active < 1 || active >= points.length - 1} onClick={removePoint} />
    </div>
  </div>;
}
