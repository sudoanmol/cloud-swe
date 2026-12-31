import type { GitHubApp } from '@cloud-swe/protocol/account';

import type { Provider } from '../data/queries.ts';
import { isBoolean, remembered } from '../data/remembered.ts';

/** Once everything a chat needs was there, nobody is led back to the setup. */
export const wasSetUp = remembered('set-up', false, isBoolean);

/** What is still missing, or undefined while that isn't known. What can't be asked is taken as there. */
export function isReady(app: GitHubApp | undefined | null, providers: readonly Provider[] | undefined | null) {
  if (app && app.accounts.length === 0) return false;
  if (providers && !providers.some(({ configured }) => configured)) return false;

  return app === undefined || providers === undefined ? undefined : true;
}
