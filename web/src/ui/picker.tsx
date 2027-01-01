// The buttons that open a list to pick from. The lists' own code is large, so it comes right after the page: until it is
// there the button looks the same, and a press on it is kept.

import * as stylex from '@stylexjs/stylex';
import { type ReactNode, Suspense, useState } from 'react';

import { part } from './part.ts';
import { Picked } from './picked.tsx';
import { pickerLook } from './picker-look.ts';

const PickerPopup = part(() => import('./picker-popup.tsx'));
const ChoicePopup = part(() => import('./choice-popup.tsx'));

export type Option = { value: string; label: string; icon?: ReactNode; hint?: string };
/** One of a few, with what it means when its name doesn't say. */
type Choice = Option & { about?: string };
/** Options under a heading. `value` is the heading. */
export type OptionGroup = { value: string; items: readonly Option[] };

export type PickerProps = {
  /** What is picked here. The button itself shows only what is picked. */
  label: string;
  shown: string;
  icon?: ReactNode;
  /** As wide as what it is in, with its label in place of the icon. */
  isRow?: boolean;
  groups: readonly OptionGroup[];
  value: string | null;
  onPick: (value: string) => void;
  /** Said when the list has nothing to pick, or nothing for the words. */
  nothing: string;
  placeholder: string;
  /** Below the list. What leads elsewhere closes it. */
  foot?: (close: () => void) => ReactNode;
  /** The pointer or the focus is on it, so it may open soon. */
  onIntent?: () => void;
};

/** Something to do from the menu, under what can be picked. */
type MenuAction = { label: string; icon: ReactNode; onPick: () => void };

export type ChoiceProps = {
  label: string;
  shown: string;
  icon?: ReactNode;
  /** As wide as what it is in, with its label in place of the icon. */
  isRow?: boolean;
  /** The icon says it all, so a phone shows only that. */
  isBrief?: boolean;
  /** Nothing but the icon, anywhere. What is picked is in the tooltip. */
  isIcon?: boolean;
  options: readonly Choice[];
  value: string;
  onPick: (value: string) => void;
  actions?: readonly MenuAction[];
  align?: 'start' | 'end';
  isDisabled?: boolean;
  style?: stylex.StyleXStyles;
};

type EarlyProps = Pick<ChoiceProps, 'label' | 'shown' | 'icon' | 'isRow' | 'isBrief' | 'isIcon' | 'style'> & {
  onPress: () => void;
};

function EarlyButton({ label, shown, icon, isRow, isBrief, isIcon, style, onPress }: EarlyProps) {
  return (
    <button
      type="button"
      aria-label={`${label}: ${shown}`}
      aria-haspopup="true"
      title={isIcon ? `${label}: ${shown}` : label}
      onClick={onPress}
      {...stylex.props(pickerLook.button, isRow && pickerLook.row, isIcon && pickerLook.icon, style)}
    >
      <Picked label={label} icon={icon} isRow={isRow} isBrief={isBrief} isIcon={isIcon}>
        {shown}
      </Picked>
    </button>
  );
}

/** Picks one of many, with a field that narrows them down. For a few, there is `ChoiceMenu`. */
export function Picker(props: PickerProps) {
  const [isPressed, setPressed] = useState(false);
  const { label, shown, icon, isRow } = props;
  const press = () => setPressed(true);

  return (
    <Suspense fallback={<EarlyButton label={label} shown={shown} icon={icon} isRow={isRow} onPress={press} />}>
      <PickerPopup {...props} isOpenFirst={isPressed} />
    </Suspense>
  );
}

/** Picks one of a few. For many, there is `Picker`. */
export function ChoiceMenu(props: ChoiceProps) {
  const [isPressed, setPressed] = useState(false);
  const { label, shown, icon, isRow, isBrief, isIcon, style } = props;
  const press = () => setPressed(true);

  return (
    <Suspense
      fallback={
        <EarlyButton
          label={label}
          shown={shown}
          icon={icon}
          isRow={isRow}
          isBrief={isBrief}
          isIcon={isIcon}
          style={style}
          onPress={press}
        />
      }
    >
      <ChoicePopup {...props} isOpenFirst={isPressed} />
    </Suspense>
  );
}
