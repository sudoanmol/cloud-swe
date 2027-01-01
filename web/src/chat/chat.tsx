import type { HistoryResponse, Session, Snapshot } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useEffect } from 'react';
import type { z } from 'zod';

import { arrived, useOutgoing } from '../composer/send.ts';
import { api } from '../data/api.ts';
import type { SessionId } from '../data/ids.ts';
import { conversationQuery, useConversation } from '../live/conversation.ts';
import { sessionsQuery } from '../live/sessions.ts';
import type { LiveSocket } from '../live/socket.ts';
import { NotFound } from '../not-found.tsx';
import { color, screen } from '../tokens.stylex.ts';
import { part } from '../ui/part.ts';
import type { Request } from './ask.tsx';
import { ChatBox } from './chat-box.tsx';
import { Head } from './head.tsx';
import { loadTranscript } from './parts.ts';
import { heldIn } from './pending.ts';

const Transcript = part(loadTranscript);
const Ask = part(() => import('./ask.tsx'));
const ChangesPanel = part(() => import('./changes.tsx'));

const styles = stylex.create({
  page: { display: 'flex', height: '100%' },
  chat: { display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0, height: '100%' },
  covered: { display: { default: 'flex', [screen.narrow]: 'none' } },
  hidden: { display: 'none' },
  changes: {
    flexShrink: 0,
    width: { default: 'min(680px, 50%)', [screen.narrow]: '100%' },
    borderLeftColor: color.line,
    borderLeftStyle: 'solid',
    borderLeftWidth: { default: 1, [screen.narrow]: 0 },
  },
  full: { width: '100%', borderLeftWidth: 0 },
  body: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  space: { flexGrow: 1 },
  foot: {
    flexShrink: 0,
    width: '100%',
    maxWidth: 768,
    marginInline: 'auto',
    paddingBottom: { default: 20, [screen.phone]: 'calc(10px + var(--below))' },
    paddingInline: { default: 24, [screen.phone]: 10 },
  },
});

type History = z.infer<typeof HistoryResponse>;

/** Puts the page before the oldest entry held in front of it. */
function useOlder({ session: { id }, conversationId, history }: Snapshot) {
  const client = useQueryClient();
  const cursor = history.nextCursor;

  const { mutate, isPending, isError } = useMutation({
    mutationFn: (from: string) =>
      api<History>(
        'GET',
        `/sessions/${id}/conversations/${conversationId}/history?${new URLSearchParams({ cursor: from }).toString()}`,
      ),
    onSuccess: (page, from) =>
      client.setQueryData(conversationQuery(id).queryKey, (held) => {
        // Another conversation by now, or this page is in it already.
        if (held?.conversationId !== conversationId || held.history.nextCursor !== from) return held;

        return {
          ...held,
          history: { entries: [...page.entries, ...held.history.entries], nextCursor: page.nextCursor },
        };
      }),
  });

  return cursor === null ? undefined : { load: () => mutate(cursor), isPending, isError };
}

/** What the agent asked for first, of what still waits for an answer. */
function requestIn({ questions, secretRequests }: Session): Request | undefined {
  const open = [
    ...questions.map((question) => ({ kind: 'question' as const, question, at: question.createdAt })),
    ...secretRequests.map((request) => ({ kind: 'secret' as const, request, at: request.createdAt })),
  ].filter((one) => (one.kind === 'question' ? one.question : one.request).state === 'pending');

  return open.sort((a, b) => a.at.localeCompare(b.at))[0];
}

function Conversation({ snapshot }: { snapshot: Snapshot }) {
  const { session } = snapshot;
  const outgoing = useOutgoing(session.id);
  const older = useOlder(snapshot);
  const request = requestIn(session);

  useEffect(() => {
    if (outgoing.length > 0) arrived(session.id, heldIn(snapshot), session.updatedAt);
  }, [session, snapshot, outgoing]);

  return (
    <div {...stylex.props(styles.body)}>
      <Suspense fallback={<div {...stylex.props(styles.space)} />}>
        <Transcript snapshot={snapshot} outgoing={outgoing} older={older} />
      </Suspense>
      <div {...stylex.props(styles.foot)}>
        {request ? (
          <Suspense>
            <Ask chat={session.id} request={request} />
          </Suspense>
        ) : (
          <ChatBox snapshot={snapshot} outgoing={outgoing} />
        )}
      </div>
    </div>
  );
}

/** How much room the changes have: beside the chat, or all of it. */
export type Shown = 'beside' | 'full';
type Props = {
  live: LiveSocket;
  id: SessionId;
  changes: Shown | undefined;
  onChanges: (next: Shown | undefined) => void;
};

/** One chat: what was said and done in it, and the next message. */
export function Chat({ live, id, changes, onChanges }: Props) {
  const { snapshot, isGone } = useConversation(live, id);
  // The list knows its name before the conversation is there.
  const { data: listed } = useQuery({
    ...sessionsQuery,
    select: ({ sessions }) => sessions.find((one) => one.id === id),
  });
  if (isGone) return <NotFound />;
  const session = snapshot?.session;
  const known = session ?? listed;
  const isOpen = changes !== undefined && session !== undefined;
  const isFull = changes === 'full';

  return (
    <div {...stylex.props(styles.page)}>
      <div {...stylex.props(styles.chat, isOpen && styles.covered, isOpen && isFull && styles.hidden)}>
        <Head
          title={known && (known.title ?? 'New chat')}
          session={session}
          isChangesOpen={changes !== undefined}
          onChanges={() => onChanges('beside')}
        />
        {snapshot && <Conversation snapshot={snapshot} />}
      </div>
      {isOpen && (
        <div {...stylex.props(styles.changes, isFull && styles.full)}>
          <Suspense>
            <ChangesPanel
              session={session}
              isFull={isFull}
              onResize={() => onChanges(isFull ? 'beside' : 'full')}
              onClose={() => onChanges(undefined)}
            />
          </Suspense>
        </div>
      )}
    </div>
  );
}
