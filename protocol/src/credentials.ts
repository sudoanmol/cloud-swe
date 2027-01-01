import { z } from 'zod';

import { ModelProvider } from './models.ts';

export const ModelCredentialParams = z.strictObject({ provider: ModelProvider });
// Every provider takes a key but `chatgpt`, which the person signs in to.
export const SetModelCredentialRequest = z.strictObject({ key: z.string().trim().min(1).max(8192) });

// How a provider can be paid through: `client` is a key or a sign-in from a client, `server` a key of the server's settings.
export const ModelCredentialStatus = z.discriminatedUnion('source', [
  z.strictObject({ provider: ModelProvider, source: z.literal('client'), configured: z.literal(true) }),
  z.strictObject({ provider: ModelProvider, source: z.literal('server'), configured: z.literal(true) }),
  z.strictObject({ provider: ModelProvider, source: z.literal('disabled'), configured: z.literal(false) }),
  z.strictObject({ provider: ModelProvider, source: z.literal('none'), configured: z.literal(false) }),
]);

/*
 * Signing in with ChatGPT, which the client does. OpenAI sends the browser back to `redirectUrl`, an address on the device
 * that the browser runs on. So the client opens `url`, answers `redirectUrl` itself, and sends the server the whole address
 * that was asked for; one that can't answer there has the person copy it from the browser. The server trades it for the
 * tokens and keeps them, and no client sees one. Good for 10 minutes, and a new sign-in ends the one before it.
 */
export const StartChatGptSignInResponse = z.strictObject({ url: z.url(), redirectUrl: z.url() });
export const FinishChatGptSignInRequest = z.strictObject({ url: z.url().max(8192) });

// What signing in for a script ends on: the session token it sends as `Authorization: Bearer <token>`.
export const AuthToken = z.strictObject({ token: z.string().min(1) });

/*
 * What signing in for the web app ends on. The browser comes back to `/?sign-in=<outcome>`: `cancelled` on GitHub's page,
 * `refused` for another account than the server's, `expired` when it took too long or began in another browser, and
 * `unavailable` when GitHub didn't answer.
 */
export const SignInOutcome = z.enum(['done', 'cancelled', 'refused', 'expired', 'unavailable']);
export type SignInOutcome = z.infer<typeof SignInOutcome>;
