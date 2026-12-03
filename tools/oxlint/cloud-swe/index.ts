import { eslintCompatPlugin } from '@oxlint/plugins';

import { fileHeaderRule } from './file-header.ts';
import { noEffectLoggerRule } from './no-effect-logger.ts';
import { noFirstConversationRule } from './no-first-conversation.ts';
import { noStubLookupRule } from './no-stub-lookup.ts';
import { noUnreasonedTestSleepRule } from './no-unreasoned-test-sleep.ts';
import { relativeImportExtensionRule } from './relative-import-extension.ts';

/** This repo's own rules. Vendored anti-slop stays unmodified; see its UPSTREAM.md. */
export default eslintCompatPlugin({
  meta: { name: 'cloud-swe' },
  rules: {
    'file-header': fileHeaderRule,
    'no-effect-logger': noEffectLoggerRule,
    'no-first-conversation': noFirstConversationRule,
    'no-stub-lookup': noStubLookupRule,
    'no-unreasoned-test-sleep': noUnreasonedTestSleepRule,
    'relative-import-extension': relativeImportExtensionRule,
  },
});
