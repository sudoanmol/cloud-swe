import type { SessionSummary } from '@cloud-swe/protocol';
import { useMutation } from '@tanstack/react-query';
import { CircleCheck, Trash2, Undo2 } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';

import { api } from '../data/api.ts';
import { IconButton } from '../ui/button.tsx';

type SessionId = SessionSummary['id'];

// Neither waits to show what it did: the change comes back over the live socket.
const settle = (id: SessionId) => api('POST', `/sessions/${id}/settle`);
const unsettle = (id: SessionId) => api('POST', `/sessions/${id}/unsettle`);

/** Puts a chat away, or takes it back out. */
export function SettleButton({ id, isSettled }: { id: SessionId; isSettled: boolean }) {
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate, isPending } = useMutation({ mutationFn: isSettled ? unsettle : settle });

  return (
    <IconButton
      label={isSettled ? 'Move back to the open chats' : 'Settle'}
      disabled={isPending}
      onClick={() => mutate(id)}
    >
      {isSettled ? <Undo2 size={16} aria-hidden /> : <CircleCheck size={16} aria-hidden />}
    </IconButton>
  );
}

const loadDialog = () => import('./delete-dialog.tsx');
const preloadDialog = () => void loadDialog();
const DeleteDialog = lazy(loadDialog);

/** Deletes a chat for good, once that is confirmed. */
export function DeleteButton({ id, title }: Pick<SessionSummary, 'id' | 'title'>) {
  const [dialog, setDialog] = useState<'never' | 'open' | 'closed'>('never');

  return (
    <>
      <IconButton
        label="Delete"
        onPointerEnter={preloadDialog}
        onFocus={preloadDialog}
        onClick={() => setDialog('open')}
      >
        <Trash2 size={16} aria-hidden />
      </IconButton>
      {dialog !== 'never' && (
        <Suspense>
          <DeleteDialog id={id} title={title} isOpen={dialog === 'open'} onClose={() => setDialog('closed')} />
        </Suspense>
      )}
    </>
  );
}
