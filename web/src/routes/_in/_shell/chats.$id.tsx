import { createFileRoute, notFound, useNavigate } from '@tanstack/react-router';

import { Chat, type Shown } from '../../../chat/chat.tsx';
import { preloadChat } from '../../../chat/parts.ts';
import type { SessionId } from '../../../data/ids.ts';
import { askForModels } from '../../../data/start.ts';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isSessionId = (id: string): id is SessionId => UUID.test(id);

type Search = { changes?: Shown };

export const Route = createFileRoute('/_in/_shell/chats/$id')({
  params: {
    parse: ({ id }) => {
      if (!isSessionId(id)) throw notFound();

      return { id };
    },
  },
  // In the address, so that going back closes them.
  validateSearch: ({ changes }: { changes?: unknown }): Search =>
    changes === 'beside' || changes === 'full' ? { changes } : {},
  loader: ({ context }) => {
    preloadChat();
    askForModels(context.queryClient);
  },
  component: Page,
});

function Page() {
  const { id } = Route.useParams();
  const { changes } = Route.useSearch();
  const { live } = Route.useRouteContext();
  const navigate = useNavigate();

  const onChanges = (next: Shown | undefined) =>
    void navigate({
      to: '/chats/$id',
      params: { id },
      search: next ? { changes: next } : {},
      // Only opening them is a step to go back from.
      replace: changes !== undefined,
    });

  // Starts anew for each chat.
  return <Chat key={id} live={live} id={id} changes={changes} onChanges={onChanges} />;
}
