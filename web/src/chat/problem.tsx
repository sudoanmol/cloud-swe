import type { Session } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CircleAlert } from 'lucide-react';

import { sendText, stopRun } from '../composer/send.ts';
import { color, radius } from '../tokens.stylex.ts';

const styles = stylex.create({
  box: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 10,
    paddingBlock: 13,
    paddingInline: 15,
    backgroundColor: color.removed,
    borderRadius: radius.large,
    fontSize: 14,
    lineHeight: '22px',
  },
  icon: { flexShrink: 0, marginTop: 3, color: color.danger },
  words: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  act: {
    flexShrink: 0,
    borderRadius: 4,
    cursor: 'default',
    fontSize: 13,
    fontWeight: 550,
    outlineColor: color.sky,
    outlineOffset: 4,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    opacity: { default: 1, ':disabled': 0.5 },
  },
});

/** What went wrong, and the one thing that helps. */
export function Problem({ session }: { session: Session }) {
  const { id, activeConversationId: conversation, run } = session;
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate: stop, isPending } = useMutation({
    mutationFn: (runId: string) => stopRun({ chat: id, conversation, runId }),
  });
  if (run.kind !== 'failed' && run.kind !== 'uncertain') return null;

  const act = () => {
    if (run.kind === 'uncertain')
      return (
        <button type="button" disabled={isPending} onClick={() => stop(run.runId)} {...stylex.props(styles.act)}>
          Stop
        </button>
      );
    if (run.code === 'auth' || run.code === 'billing')
      return (
        <Link to="." search={(held) => ({ ...held, settings: 'models' as const })} {...stylex.props(styles.act)}>
          {run.code === 'auth' ? 'Replace the key' : 'Use another key'}
        </Link>
      );

    return (
      <button
        type="button"
        onClick={() => sendText({ chat: id, conversation }, 'Go on.', 'start')}
        {...stylex.props(styles.act)}
      >
        Try again
      </button>
    );
  };

  return (
    <div role="alert" {...stylex.props(styles.box)}>
      <CircleAlert size={16} aria-hidden {...stylex.props(styles.icon)} />
      <p {...stylex.props(styles.words)}>{run.kind === 'failed' ? run.message : run.reason}</p>
      {act()}
    </div>
  );
}
