import type { Session } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useMutation } from '@tanstack/react-query';
import { Clock, X } from 'lucide-react';

import { sendNow, stopRun } from '../composer/send.ts';
import { color } from '../tokens.stylex.ts';
import { Button, IconButton } from '../ui/button.tsx';
import type { Queued as Message } from './pending.ts';

const styles = stylex.create({
  // Looks out from behind the field.
  list: {
    marginInline: 14,
    overflow: 'hidden',
    backgroundColor: color.side,
    borderColor: color.line,
    borderRadius: '14px 14px 0 0',
    borderStyle: 'solid',
    borderWidth: '1px 1px 0',
  },
  item: { display: 'flex', alignItems: 'center', gap: 4, minHeight: 40, paddingInline: '16px 5px' },
  icon: { flexShrink: 0, marginInlineEnd: 6, color: color.inkFaint },
  text: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    fontSize: 13,
    lineHeight: '20px',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  late: { flexShrink: 0, color: color.inkMuted, fontSize: 12 },
});

function QueuedRow({ session, message }: { session: Session; message: Message }) {
  const { runId, text, files, isLate } = message;
  const run = runId && { chat: session.id, conversation: session.activeConversationId, runId };
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const now = useMutation({ mutationFn: sendNow });
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const back = useMutation({ mutationFn: stopRun });
  const isDisabled = !run || now.isPending || back.isPending;

  return (
    <li {...stylex.props(styles.item)}>
      <Clock size={14} aria-hidden {...stylex.props(styles.icon)} />
      <span {...stylex.props(styles.text)}>{text || files.map(({ name }) => name).join(', ')}</span>
      {isLate ? (
        <span {...stylex.props(styles.late)}>Waiting for the server</span>
      ) : (
        <Button tone="ghost" disabled={isDisabled} onClick={() => run && now.mutate(run)}>
          Send now
        </Button>
      )}
      <IconButton label="Take it back" disabled={isDisabled} onClick={() => run && back.mutate(run)}>
        <X size={15} aria-hidden />
      </IconButton>
    </li>
  );
}

/** What was written while the agent worked, and that it reads after that. */
export function Queued({ session, messages }: { session: Session; messages: readonly Message[] }) {
  return (
    <ul aria-label="Waiting to be sent" {...stylex.props(styles.list)}>
      {messages.map((message) => (
        <QueuedRow key={message.operationId} session={session} message={message} />
      ))}
    </ul>
  );
}
