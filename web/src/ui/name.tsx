import * as stylex from '@stylexjs/stylex';

import { font, pixelSize } from '../tokens.stylex.ts';

const styles = stylex.create({
  name: { fontFamily: font.pixel, fontSize: pixelSize.whole, fontWeight: 400, lineHeight: 1.3 },
});

/** The app's name, as a page's heading. */
export function Name({ style }: { style?: stylex.StyleXStyles }) {
  return <h1 {...stylex.props(styles.name, style)}>cloud-swe</h1>;
}
