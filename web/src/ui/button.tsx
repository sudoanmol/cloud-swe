import * as stylex from '@stylexjs/stylex';
import type { ComponentProps } from 'react';

import { buttonLook, type Look } from './button-look.ts';

type Props = Omit<ComponentProps<'button'>, 'className' | 'style'> & Look & { style?: stylex.StyleXStyles };

export function Button({ tone, size, style, type, ...props }: Props) {
  return (
    // oxlint-disable-next-line react/button-has-type -- it has one, and `button` when nothing is said.
    <button type={type ?? 'button'} {...props} {...stylex.props(buttonLook({ tone, size }), style)} />
  );
}

/** A button that shows only an icon, so its `label` is all that a screen reader has. */
export function IconButton({
  label,
  tone,
  ...props
}: Omit<Props, 'size' | 'aria-label' | 'title'> & { label: string }) {
  return <Button aria-label={label} title={label} size="icon" tone={tone ?? 'ghost'} {...props} />;
}
