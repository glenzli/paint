import { AlignHorizontalJustifyCenter, AlignHorizontalJustifyEnd, AlignHorizontalJustifyStart, AlignStartVertical,
  AlignVerticalJustifyCenter, AlignVerticalJustifyEnd, AlignVerticalJustifyStart, ArrowLeftRight, ArrowUpDown } from 'lucide-react';
import { type Arrange } from '../editor/layer-layout';
import { PanelPopover } from './PanelPopover';

const commands = [
  ['left', '左对齐', AlignHorizontalJustifyStart], ['centerX', '水平居中', AlignHorizontalJustifyCenter], ['right', '右对齐', AlignHorizontalJustifyEnd],
  ['top', '顶对齐', AlignVerticalJustifyStart], ['centerY', '垂直居中', AlignVerticalJustifyCenter], ['bottom', '底对齐', AlignVerticalJustifyEnd],
  ['spaceX', '水平等距分布', ArrowLeftRight], ['spaceY', '垂直等距分布', ArrowUpDown],
] as const;

export function LayerArrange({ count, disabled, arrange }: { count: number; disabled: boolean; arrange: (command: Arrange) => void }) {
  return <PanelPopover label="对齐与分布" className="icon-button" width={188} disabled={disabled || count < 2}
    trigger={<AlignStartVertical size={16} />}>
    {close => <div className="adjustment-options arrangement-options">
      {commands.map(([command, label, Icon]) => <button key={command} type="button"
        disabled={command.startsWith('space') && count < 3} onClick={() => { close(); arrange(command); }}><Icon size={15} />{label}</button>)}
    </div>}
  </PanelPopover>;
}
