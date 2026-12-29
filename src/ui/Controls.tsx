import { type ReactNode } from 'react';
import { type LucideIcon } from 'lucide-react';

export function IconButton({ icon: Icon, label, onClick, pressed, disabled, className = '' }: {
  icon: LucideIcon; label: string; onClick: () => void; pressed?: boolean; disabled?: boolean; className?: string;
}) {
  return <button type="button" className={'icon-button ' + className} title={label} aria-label={label}
    aria-pressed={pressed} disabled={disabled} onClick={onClick}><Icon size={17} strokeWidth={1.75} /></button>;
}

export function Action({ icon: Icon, children, onClick, disabled, primary = false }: {
  icon?: LucideIcon; children: ReactNode; onClick: () => void; disabled?: boolean; primary?: boolean;
}) {
  return <button type="button" className={'button' + (primary ? ' primary' : '')} onClick={onClick} disabled={disabled}>
    {Icon && <Icon size={15} strokeWidth={1.75} />}{children}
  </button>;
}

export function Range({ label, value, min, max, step = 1, change, commit, display, disabled }: {
  label: string; value: number; min: number; max: number; step?: number;
  change: (value: number) => void; commit?: () => void; display?: string; disabled?: boolean;
}) {
  return <label className="range-field">
    <span className="range-caption"><span>{label}</span><output>{display ?? value}</output></span>
    <input aria-label={label} type="range" value={value} min={min} max={max} step={step} disabled={disabled}
      onChange={event => change(event.currentTarget.valueAsNumber)} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
  </label>;
}
