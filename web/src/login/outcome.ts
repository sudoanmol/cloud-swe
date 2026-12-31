// Apart from the login itself, because the route reads its address before it loads the page.

import type { SignInOutcome } from '@cloud-swe/protocol/credentials';

/** Why the browser is back without being signed in. */
export const PROBLEMS = {
  // Signed in, and yet the server doesn't know this browser.
  done: 'This browser did not keep the sign-in. Allow cookies for this page and try again.',
  cancelled: 'You cancelled on GitHub.',
  refused: 'This server belongs to another GitHub account.',
  expired: 'That sign-in had run out. Try once more.',
  unavailable: 'GitHub did not answer. Try again in a moment.',
} satisfies Record<SignInOutcome, string>;

export const isOutcome = (value: unknown): value is SignInOutcome =>
  typeof value === 'string' && Object.hasOwn(PROBLEMS, value);
