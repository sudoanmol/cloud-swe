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

// What a browser's sign-in ends on and POST /v1/auth/exchange returns: the session token a client sends as
// `Authorization: Bearer <token>`.
export const AuthToken = z.strictObject({ token: z.string().min(1) });

/*
 * App sign-in (RFC 8252, native apps, with PKCE from RFC 7636). The app opens GET /v1/auth/login with AppSignInQuery
 * in the system's sign-in sheet. After GitHub, the server redirects to `${APP_REDIRECT_URI}?code=<SignInCode>`, and
 * the app trades the code and its verifier at POST /v1/auth/exchange for the token. The token never appears in a URL.
 * GET /v1/auth/login without a query keeps the browser flow, which ends on the token itself, for command-line use.
 */

// The app's private-use URI scheme (RFC 8252 section 7.1): its reverse-DNS bundle ID, lowercased. The only redirect.
export const APP_REDIRECT_URI = 'com.anmolhurkat.cloudswe:/sign-in';

// OAuth's own parameter names. A `redirect_uri` other than APP_REDIRECT_URI is refused with `invalid_redirect`.
const AppSignInQuery = z.strictObject({
  redirect_uri: z.string().min(1).max(512),
  // base64url of the SHA-256 of the verifier, unpadded.
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
});

export const LoginQuery = z.union([z.strictObject({}), AppSignInQuery]);

// 32 random bytes, base64url.
const SignInCode = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const ExchangeSignInCodeRequest = z.strictObject({
  code: SignInCode,
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});
