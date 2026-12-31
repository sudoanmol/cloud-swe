import * as stylex from '@stylexjs/stylex';

import { color, font, pixelSize } from '../tokens.stylex.ts';

const styles = stylex.create({
  row: { display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, color: color.ink },
  icon: { display: 'block', flexShrink: 0, borderRadius: 6 },
  name: { fontFamily: font.pixel, fontSize: pixelSize.small, lineHeight: 1.3, whiteSpace: 'nowrap' },
});

/** The app's icon and name, at the top of a page. */
export function AppName() {
  return (
    <span {...stylex.props(styles.row)}>
      <img src="/icon.svg" alt="" width={22} height={22} {...stylex.props(styles.icon)} />
      <span {...stylex.props(styles.name)}>cloud-swe</span>
    </span>
  );
}
