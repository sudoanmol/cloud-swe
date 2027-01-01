// The protocol's IDs as types: it exports only their schemas, which a page has no use for.

import type { SessionSummary } from '@cloud-swe/protocol';

export type SessionId = SessionSummary['id'];
export type ConversationId = SessionSummary['activeConversationId'];
