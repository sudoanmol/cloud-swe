import type { SessionSummary } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useMutation } from '@tanstack/react-query';

import { api } from '../data/api.ts';
import { Button } from '../ui/button.tsx';
import { Dialog } from '../ui/dialog.tsx';
import { field } from '../ui/field.ts';

const styles = stylex.create({
  words: { fontSize: 14, lineHeight: '21px', overflowWrap: 'anywhere' },
  error: { marginTop: 10 },
});

type Props = Pick<SessionSummary, 'id' | 'title'> & { isOpen: boolean; onClose: () => void };

export default function DeleteDialog({ id, title, isOpen, onClose }: Props) {
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: () => api('DELETE', `/sessions/${id}`),
    meta: { isShown: true },
    onSuccess: onClose,
  });

  const close = () => {
    reset();
    onClose();
  };

  return (
    <Dialog
      title={`Delete “${title ?? 'New chat'}”?`}
      isOpen={isOpen}
      onClose={close}
      foot={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button tone="danger" disabled={isPending} onClick={() => mutate()}>
            Delete chat
          </Button>
        </>
      }
    >
      <p {...stylex.props(styles.words)}>
        This also deletes its messages, its sandbox and any work that wasn’t pushed.
      </p>
      {error && (
        <p role="alert" {...stylex.props(field.error, styles.error)}>
          {error.message}
        </p>
      )}
    </Dialog>
  );
}
