import { Combobox } from '@base-ui/react/combobox';
import * as stylex from '@stylexjs/stylex';
import { Check } from 'lucide-react';
import { useRef, useState } from 'react';

import { font } from '../tokens.stylex.ts';
import { Picked } from './picked.tsx';
import { pickerLook } from './picker-look.ts';
import type { Option, OptionGroup, PickerProps } from './picker.tsx';
import { popup } from './popup.ts';

const styles = stylex.create({ mono: { fontFamily: font.mono, fontSize: 12.5 } });

/** `Picker`, once its button may be pressed. */
export default function PickerPopup({
  label,
  shown,
  icon,
  groups,
  value,
  onPick,
  nothing,
  placeholder,
  isMono,
  foot,
  onIntent,
  isOpenFirst,
}: PickerProps & { isOpenFirst: boolean }) {
  const popupBox = useRef<HTMLDivElement>(null);
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- only how it starts: the press that loaded it opens it.
  const [isOpen, setOpen] = useState(isOpenFirst);
  const picked = groups.flatMap(({ items }) => items).find((option) => option.value === value) ?? null;

  return (
    <Combobox.Root<Option>
      items={groups}
      value={picked}
      open={isOpen}
      onOpenChange={setOpen}
      isItemEqualToValue={(one, other) => one.value === other.value}
      onValueChange={(option) => {
        if (option) onPick(option.value);
      }}
      autoHighlight
    >
      <Combobox.Trigger
        aria-label={`${label}: ${shown}`}
        title={label}
        onPointerEnter={onIntent}
        onFocus={onIntent}
        {...stylex.props(pickerLook.button, isMono && pickerLook.mono)}
      >
        <Picked icon={icon}>{shown}</Picked>
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner align="start" sideOffset={6} collisionPadding={10} {...stylex.props(popup.place)}>
          <Combobox.Popup
            ref={popupBox}
            aria-label={label}
            // On a phone the keyboard would cover the list, which is often short enough without it.
            initialFocus={(by) => (by === 'touch' ? popupBox.current : true)}
            {...stylex.props(popup.box, popup.wide)}
          >
            <Combobox.Input placeholder={placeholder} aria-label={placeholder} {...stylex.props(popup.search)} />
            <Combobox.Empty>
              <div {...stylex.props(popup.nothing)}>{nothing}</div>
            </Combobox.Empty>
            <Combobox.List {...stylex.props(popup.list)}>
              {(group: OptionGroup) => (
                <Combobox.Group key={group.value} items={group.items}>
                  {group.value && (
                    <Combobox.GroupLabel {...stylex.props(popup.label)}>{group.value}</Combobox.GroupLabel>
                  )}
                  <Combobox.Collection>
                    {(option: Option) => (
                      <Combobox.Item key={option.value} value={option} {...stylex.props(popup.item)}>
                        {option.icon && <span {...stylex.props(popup.icon)}>{option.icon}</span>}
                        <span {...stylex.props(popup.text, isMono && styles.mono)}>{option.label}</span>
                        {option.hint && <span {...stylex.props(popup.hint)}>{option.hint}</span>}
                        <Combobox.ItemIndicator {...stylex.props(popup.icon)}>
                          <Check size={15} aria-hidden />
                        </Combobox.ItemIndicator>
                      </Combobox.Item>
                    )}
                  </Combobox.Collection>
                </Combobox.Group>
              )}
            </Combobox.List>
            {foot && <div {...stylex.props(popup.foot)}>{foot}</div>}
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}
