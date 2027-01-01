import { createFileRoute } from '@tanstack/react-router';

import { askForChoices } from '../../../data/start.ts';
import { Home } from '../../../home/home.tsx';

/** A new chat, with a phone's whole screen too. */
export const Route = createFileRoute('/_in/_shell/new')({
  loader: ({ context }) => askForChoices(context.queryClient),
  component: Home,
});
