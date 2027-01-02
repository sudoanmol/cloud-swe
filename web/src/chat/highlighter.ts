import type { CodeHighlighterPlugin } from '@pierre/words/react';
import { useSyncExternalStore } from 'react';

import { listeners } from '../data/listeners.ts';

// The code that colours code is large, so it comes with the first text that has some.
type Plugins = { code: CodeHighlighterPlugin };

let plugins: Plugins | undefined;
let loading: Promise<void> | undefined;
const { tell, subscribe } = listeners();

async function load() {
  const [{ createHighlightsPlugin }, light, dark] = await Promise.all([
    import('@pierre/words/highlights'),
    import('@pierre/highlights/themes/pierre-light'),
    import('@pierre/highlights/themes/pierre-dark'),
  ]);

  plugins = {
    code: createHighlightsPlugin({
      themes: { light: light.default, dark: dark.default },
      defaultColor: 'light-dark()',
    }),
  };
  tell();
}

function subscribeWithCode(changed: () => void) {
  // Without it, code stays readable. The next text with some tries again.
  loading ??= load().catch(() => {
    loading = undefined;
  });

  return subscribe(changed);
}

/** Colours the code in a text, once there is some and it is loaded. Until then the code has one colour. */
export const useHighlighter = (hasCode: boolean) =>
  useSyncExternalStore(hasCode ? subscribeWithCode : subscribe, () => plugins);
