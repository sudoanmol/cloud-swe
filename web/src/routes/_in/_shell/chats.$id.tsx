import { createFileRoute, notFound, useNavigate } from '@tanstack/react-router';

import { Chat } from '../../../chat/chat.tsx';
import { preloadChat } from '../../../chat/parts.ts';
import type { SessionId } from '../../../data/ids.ts';
import { askForModels } from '../../../data/start.ts';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isSessionId = (id: string): id is SessionId => UUID.test(id);

type Search = { changes?: true };

export const Route = createFileRoute('/_in/_shell/chats/$id')({
  params: {
    parse: ({ id }) => {
      if (!isSessionId(id)) throw notFound();

      return { id };
    },
  },
  // In the address, so that going back closes them.
  validateSearch: ({ changes }: { changes?: unknown }): Search => (changes === true ? { changes } : {}),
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

  const onChanges = (isOpen: boolean) =>
    void navigate({ to: '/chats/$id', params: { id }, search: isOpen ? { changes: true } : {}, replace: !isOpen });

  // Starts anew for each chat.
  return <Chat key={id} live={live} id={id} isChangesOpen={changes === true} onChanges={onChanges} />;
}
