import { Menu } from '@base-ui/react/menu';
import * as stylex from '@stylexjs/stylex';
import { Check } from 'lucide-react';

import { Picked } from './picked.tsx';
import { pickerLook } from './picker-look.ts';
import type { ChoiceProps } from './picker.tsx';
import { popup } from './popup.ts';

/** `ChoiceMenu`, once its button may be pressed. */
export default function ChoicePopup({
  label,
  isRow,
  isBrief,
  shown,
  icon,
  options,
  value,
  onPick,
  actions,
  align,
  isDisabled,
  style,
  isOpenFirst,
}: ChoiceProps & { isOpenFirst: boolean }) {
  const width = options.some(({ about }) => about) ? popup.wide : popup.narrow;

  return (
    <Menu.Root modal={false} defaultOpen={isOpenFirst}>
      <Menu.Trigger
        disabled={isDisabled}
        aria-label={`${label}: ${shown}`}
        title={label}
        {...stylex.props(pickerLook.button, isRow && pickerLook.row, style)}
      >
        <Picked label={label} icon={icon} isRow={isRow} isBrief={isBrief}>
          {shown}
        </Picked>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align={align ?? 'start'} sideOffset={6} collisionPadding={10} {...stylex.props(popup.place)}>
          <Menu.Popup {...stylex.props(popup.box, isRow ? popup.asButton : width)}>
            <div {...stylex.props(popup.list)}>
              <Menu.RadioGroup value={value} onValueChange={(picked) => onPick(String(picked))}>
                {options.map((option) => (
                  <Menu.RadioItem key={option.value} value={option.value} closeOnClick {...stylex.props(popup.item)}>
                    {option.icon && <span {...stylex.props(popup.icon)}>{option.icon}</span>}
                    <span {...stylex.props(popup.text, popup.words)}>
                      {option.label}
                      {option.about && <span {...stylex.props(popup.about)}>{option.about}</span>}
                    </span>
                    {option.hint && <span {...stylex.props(popup.hint)}>{option.hint}</span>}
                    <Menu.RadioItemIndicator {...stylex.props(popup.icon)}>
                      <Check size={15} aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
              {actions && <Menu.Separator {...stylex.props(popup.line)} />}
              {actions?.map((action) => (
                <Menu.Item
                  key={action.label}
                  onClick={action.onPick}
                  onPointerEnter={action.onIntent}
                  onFocus={action.onIntent}
                  {...stylex.props(popup.item)}
                >
                  <span {...stylex.props(popup.icon)}>{action.icon}</span>
                  <span {...stylex.props(popup.text)}>{action.label}</span>
                </Menu.Item>
              ))}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
