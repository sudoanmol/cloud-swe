import { createFileRoute } from '@tanstack/react-router';

import { askForAccount, askForModels } from '../../data/start.ts';
import { Setup, type Step } from '../../setup/setup.tsx';

export const Route = createFileRoute('/_in/setup')({
  validateSearch: ({ step }): { step?: Step } => (step === 'models' ? { step } : {}),
  loader: ({ context }) => {
    askForAccount(context.queryClient);
    askForModels(context.queryClient);
  },
  component: Page,
});

function Page() {
  const { step } = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <Setup
      step={step ?? 'github'}
      onStep={(next) => void navigate({ search: next === 'models' ? { step: next } : {} })}
    />
  );
}
