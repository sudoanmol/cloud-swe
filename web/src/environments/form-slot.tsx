import { useQuery } from '@tanstack/react-query';

import { environmentsQuery } from '../data/queries.ts';
import EnvironmentForm from './environment-form.tsx';
import type { FormState } from './form-loader.ts';

type Props = {
  form: FormState;
  onClose: () => void;
  /** Its name, or null once it is deleted. */
  onSaved: (name: string | null) => void;
};

/** The form of an environment, for whoever asked for it. It stays while it closes. */
export default function EnvironmentFormSlot({ form, onClose, onSaved }: Props) {
  const { data } = useQuery(environmentsQuery);
  const environments = data ?? [];

  return (
    <EnvironmentForm
      // Starts anew for each environment, and each time it is opened.
      key={`${form.name ?? ''} ${form.isOpen}`}
      environment={environments.find(({ name }) => name === form.name)}
      taken={environments.map(({ name }) => name)}
      isOpen={form.isOpen}
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}
