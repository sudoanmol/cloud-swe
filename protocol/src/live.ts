import { z } from 'zod';

import { ApiErrorCode, SessionEvent, SessionSummary } from './index.ts';
import { ConversationId, Cursor, EntryId, SessionId } from './primitives.ts';

/*
 * GET /v1/live is a WebSocket. Each message is one frame of JSON. A client follows topics over it and gets each topic's
 * state, then every change to it. Everything a client does is a request to the other routes, never a frame.
 */

/** The client's name for one thing it follows, unique among those open on its connection. */
const FollowId = z.int().nonnegative();

export const LiveTopic = z.discriminatedUnion('kind', [
  // The main list of sessions.
  z.strictObject({ kind: z.literal('sessions') }),
  z.strictObject({
    kind: z.literal('conversation'),
    sessionId: SessionId,
    conversationId: ConversationId,
    // The newest committed entry the client holds. Without it, or when the server can't go on from there, the topic
    // starts with a snapshot.
    after: EntryId.optional(),
  }),
]);

export const LiveRequest = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('follow'), id: FollowId, topic: LiveTopic }),
  z.strictObject({ kind: z.literal('unfollow'), id: FollowId }),
  // Answered with `pong`, so a client can tell a quiet connection from a dead one.
  z.strictObject({ kind: z.literal('ping') }),
]);

/** What happened to the main list. `apply.ts` says how a client takes one in. */
export const SessionsEvent = z.discriminatedUnion('kind', [
  // The newest page, as GET /v1/sessions answers it.
  z.strictObject({
    kind: z.literal('snapshot'),
    sessions: z.array(SessionSummary),
    nextCursor: Cursor.nullable(),
  }),
  // The rows that are new or changed, archived ones too, and the sessions that are gone for good.
  z.strictObject({ kind: z.literal('changes'), changed: z.array(SessionSummary), removed: z.array(SessionId) }),
]);

export const LiveFrame = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pong') }),
  z.strictObject({ kind: z.literal('sessions'), id: FollowId, event: SessionsEvent }),
  // What one look at the conversation found, so a client applies them together.
  z.strictObject({ kind: z.literal('conversation'), id: FollowId, events: z.array(SessionEvent).min(1) }),
  // The topic can't be followed, or not any longer.
  z.strictObject({ kind: z.literal('ended'), id: FollowId, code: ApiErrorCode }),
]);

/** Why the server closes a connection: nobody is signed in on it (any more), or it sent what isn't a LiveRequest. */
export const LIVE_CLOSED = { signedOut: 4401, badRequest: 4400 } as const;

export type LiveTopic = z.infer<typeof LiveTopic>;
export type LiveRequest = z.infer<typeof LiveRequest>;
export type SessionsEvent = z.infer<typeof SessionsEvent>;
export type LiveFrame = z.infer<typeof LiveFrame>;
