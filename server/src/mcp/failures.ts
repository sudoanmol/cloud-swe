import {
  InsufficientScopeError,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { Cause } from 'effect';

import { AnswerTooLong } from './bounded-fetch.ts';
import { ProviderDown, SignInNeeded } from './oauth.ts';

/** Why a server could not be used, in words of the server's own: an error's text can hold an address or an answer. */
export class McpFailure extends Error {
  /** Whether the tool may have run all the same. */
  readonly mayHaveRun: boolean;

  constructor(message: string, mayHaveRun = false, cause?: unknown) {
    super(message, { cause });
    this.mayHaveRun = mayHaveRun;
  }
}

function describe(error: unknown): { message: string; refused?: boolean } {
  if (error instanceof SignInNeeded || error instanceof UnauthorizedError)
    return { message: 'The user has to sign in to it first, with deploy/mcp.sh test.', refused: true };

  if (error instanceof ProviderDown)
    return { message: 'Its sign-in could not be renewed just now. Try again in a minute.', refused: true };

  if (error instanceof InsufficientScopeError)
    return { message: 'The sign-in to it lacks a permission that this needs. Tell the user.', refused: true };

  if (error instanceof AnswerTooLong) return { message: 'Its answer was over 32 MB, so none of it was kept.' };

  if (error instanceof SdkHttpError) {
    // The server no longer knows the connection, so it did nothing with the request.
    if (error.status === 404) return { message: 'It answered HTTP 404.', refused: true };

    if (error.status === 401 || error.status === 403)
      return { message: `It refused the key or the sign-in (HTTP ${error.status}).`, refused: true };

    return { message: `It answered HTTP ${error.status}.`, refused: error.status >= 400 && error.status < 500 };
  }

  if (Cause.isTimeoutError(error) || (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout))
    return { message: "It didn't answer in time." };

  if (error instanceof ProtocolError) return { message: 'It answered with an error.', refused: true };

  return { message: "It can't be reached, or it closed the connection." };
}

/** A failure to connect to a server or to list its tools, where nothing of the agent's was sent yet. */
export const connectFailure = (error: unknown) =>
  error instanceof McpFailure ? error : new McpFailure(describe(error).message, false, error);

/** A failure of a tool call on an open connection. */
export function callFailure(error: unknown): McpFailure {
  if (error instanceof McpFailure) return error;
  const { message, refused = false } = describe(error);

  return new McpFailure(message, !refused, error);
}
