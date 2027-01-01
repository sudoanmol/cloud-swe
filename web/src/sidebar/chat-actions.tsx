import type { SessionSummary } from '@cloud-swe/protocol';
import { useMutation } from '@tanstack/react-query';
import { CircleCheck, Trash2, Undo2 } from 'lucide-react';
import { Suspense, useState } from 'react';

import type { SessionId } from '../data/ids.ts';
import { IconButton } from '../ui/button.tsx';
import { DeleteDialog, preloadDelete, settle, unsettle } from './acts.ts';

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

/** Deletes a chat for good, once that is confirmed. */
export function DeleteButton({ id, title }: Pick<SessionSummary, 'id' | 'title'>) {
  const [dialog, setDialog] = useState<'never' | 'open' | 'closed'>('never');

  return (
    <>
      <IconButton
        label="Delete"
        onPointerEnter={preloadDelete}
        onFocus={preloadDelete}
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
