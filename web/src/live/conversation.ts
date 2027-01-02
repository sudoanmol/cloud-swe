import type { Session, Snapshot } from '@cloud-swe/protocol';
import { applyConversation, resumeAfter } from '@cloud-swe/protocol/apply';
import { type QueryClient, queryOptions, skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { api } from '../data/api.ts';
import type { ConversationId, SessionId } from '../data/ids.ts';
import { untilAnswered } from '../data/until-answered.ts';
import { sessionsQuery } from './sessions.ts';
import type { LiveSocket } from './socket.ts';

const HALF_HOUR = 30 * 60_000;
const RETRY_MS = 2_000;

/** A chat's conversation as the server has it now. The live socket fills it while the chat is open. */
export const conversationQuery = (chat: SessionId) =>
  queryOptions<Snapshot>({
    queryKey: ['conversation', chat],
    queryFn: skipToken,
    staleTime: Infinity,
    // A chat that was open a moment ago shows at once.
    gcTime: HALF_HOUR,
  });

/** For a chat that the main list doesn't have: a settled one, or any before the list is there. */
const chatQuery = (chat: SessionId) =>
  queryOptions({
    queryKey: ['chat', chat],
    // Only the server can say that there is no such chat, and nothing else makes this fail.
    queryFn: () => untilAnswered(() => api<Session>('GET', `/sessions/${chat}`)),
    retry: false,
    staleTime: HALF_HOUR,
  });

/** Follows one conversation until the returned function is called. `ended` hears when the server won't go on. */
function followConversation(
  live: LiveSocket,
  client: QueryClient,
  sessionId: SessionId,
  conversationId: ConversationId,
  ended: () => void,
) {
  const { queryKey } = conversationQuery(sessionId);
  let stop: () => void = () => undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let missed = 0;

  const held = () => {
    const snapshot = client.getQueryData(queryKey);

    return snapshot?.conversationId === conversationId ? snapshot : undefined;
  };

  const follow = () => {
    stop = live.follow(
      () => {
        const after = resumeAfter(held());

        return { kind: 'conversation', sessionId, conversationId, ...(after && { after }) };
      },
      (frame) => {
        if (frame.kind === 'ended') {
          if (frame.code !== 'internal_error') return ended();
          stop();
          retry = setTimeout(follow, RETRY_MS);

          return undefined;
        }

        if (frame.kind !== 'conversation') return undefined;
        const next = frame.events.reduce(applyConversation, held());

        if (next) {
          missed = 0;
          client.setQueryData(queryKey, next);

          return undefined;
        }

        // Something was missed. The second time in a row, what is held is no use to go on from.
        stop();
        if (++missed > 1) client.removeQueries({ queryKey, exact: true });
        follow();

        return undefined;
      },
    );
  };

  follow();

  return () => {
    clearTimeout(retry);
    stop();
  };
}

/** The chat as it is now, undefined until it is there, and whether the server said that there is no such chat. */
export function useConversation(live: LiveSocket, chat: SessionId) {
  const client = useQueryClient();
  const { data: snapshot } = useQuery(conversationQuery(chat));

  const { data: listed } = useQuery({
    ...sessionsQuery,
    select: ({ sessions }) => sessions.find(({ id }) => id === chat)?.activeConversationId,
  });

  const known = snapshot?.session.activeConversationId ?? listed;
  const { data: asked, error } = useQuery({ ...chatQuery(chat), enabled: !known, meta: { isShown: true } });
  const conversation = known ?? asked?.activeConversationId;
  const [ended, setEnded] = useState<ConversationId>();

  useEffect(
    () =>
      conversation ? followConversation(live, client, chat, conversation, () => setEnded(conversation)) : undefined,
    [live, client, chat, conversation],
  );

  return { snapshot, isGone: conversation ? ended === conversation : error !== null };
}
