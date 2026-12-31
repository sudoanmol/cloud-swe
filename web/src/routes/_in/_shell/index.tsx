import { createFileRoute } from '@tanstack/react-router';

import { askForChoices } from '../../../data/start.ts';
import { Home } from '../../../home/home.tsx';

/** Beside the sidebar a new chat, and on a phone the chats alone. */
export const Route = createFileRoute('/_in/_shell/')({
  loader: ({ context }) => askForChoices(context.queryClient),
  component: Home,
});
