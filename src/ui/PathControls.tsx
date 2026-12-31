import { Circle, Pencil, ScanLine, Shield, Spline, Square, SquareDashed, SquareRoundCorner, Trash2, VectorSquare } from 'lucide-react';
import { useState } from 'react';
import { type PathMode, type SavedPath } from '../editor/path';
import { IconButton } from './Controls';
import { PanelPopover } from './PanelPopover';

const modes = [
  { id: 'nodes', label: '编辑节点', icon: Spline },
  { id: 'rect', label: '矩形', icon: Square },
  { id: 'rounded', label: '圆角矩形', icon: SquareRoundCorner },
  { id: 'ellipse', label: '椭圆', icon: Circle },
] as const;

export function PathControls({ mode, paths, active, protectedId, linked, canMask, disabled, selectMode, choose, rename, remove, select, applyMask, protect }: {
  mode: PathMode;
  paths: readonly SavedPath[];
  active?: SavedPath;
  protectedId?: string;
  linked: boolean;
  canMask: boolean;
  disabled: boolean;
  selectMode: (mode: PathMode) => void;
  choose: (id: string) => void;
  rename: (path: SavedPath, name: string) => void;
  remove: (id: string) => void;
  select: () => void;
  applyMask: () => void;
  protect: () => void;
}) {
  const [renaming, setRenaming] = useState<string>();
  const protectedActive = Boolean(active && active.id === protectedId);
  return <>
    <div className="tool-segments" role="group" aria-label="形状与路径方式">
      {modes.map(item => <IconButton key={item.id} icon={item.icon} label={item.label} pressed={item.id === mode}
        onClick={() => selectMode(item.id)} disabled={disabled} />)}
    </div>
    <PanelPopover label="路径列表" title={active?.name ?? '路径列表'} className="icon-button" width={235} disabled={disabled}
      trigger={<VectorSquare size={17} />}>
      {close => paths.length ? <ul className="path-list">
        {paths.map(path => <li key={path.id}>
          {renaming === path.id ? <input autoFocus defaultValue={path.name} maxLength={120} aria-label="路径名称"
            onBlur={event => {
              const name = event.currentTarget.value.trim();
              if (name && name !== path.name) rename(path, name);
              setRenaming(undefined);
            }} onKeyDown={event => {
              if (event.key === 'Escape') event.currentTarget.value = path.name;
              if (event.key === 'Enter' || event.key === 'Escape') { event.stopPropagation(); event.currentTarget.blur(); }
            }} /> : <button type="button" className="saved-selection-name" aria-pressed={path.id === active?.id}
            onClick={() => { choose(path.id); close(); }} title={path.name}>
            {path.id === protectedId && <Shield size={13} />}{path.name}
          </button>}
          <IconButton icon={Pencil} label={'重命名路径 ' + path.name} onClick={() => setRenaming(path.id)} />
          <IconButton icon={Trash2} label={'删除路径 ' + path.name} onClick={() => remove(path.id)} />
        </li>)}
      </ul> : <p className="path-empty secondary">拖出形状，或从选区转换路径。</p>}
    </PanelPopover>
    {mode === 'nodes' && active && <>
      <IconButton icon={SquareDashed} label="路径转选区" disabled={disabled} onClick={select} />
      <IconButton icon={ScanLine} label="用路径作图层蒙版" pressed={linked} disabled={disabled || !canMask} onClick={applyMask} />
      <IconButton icon={Shield} label={protectedActive ? '取消 AI 保护区' : '用路径作 AI 保护区'}
        pressed={protectedActive} disabled={disabled} onClick={protect} />
    </>}
  </>;
}
