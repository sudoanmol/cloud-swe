import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useState } from 'react';

import { environmentsQuery } from '../data/queries.ts';
import { useIsPhone } from '../ui/phone.ts';
import { environmentChoice } from './choices.ts';
import { useChosenRepo } from './chosen-places.ts';
import { loadEnvironmentForm } from './environment-form-loader.ts';
import { PlaceLine } from './place-line.tsx';
import { BranchPicker, EnvironmentPicker, type OnForm, RepoPicker } from './place-pickers.tsx';

const EnvironmentForm = lazy(loadEnvironmentForm);
const PlaceSheet = lazy(() => import('./place-sheet.tsx'));

const styles = stylex.create({ gap: { flexGrow: 1 } });

function Pickers({ onForm }: { onForm: OnForm }) {
  const repo = useChosenRepo();

  return (
    <>
      <RepoPicker />
      {repo && <BranchPicker repo={repo} />}
      <span {...stylex.props(styles.gap)} />
      <EnvironmentPicker onForm={onForm} />
    </>
  );
}

/** Where the next chat works: its repository, branch and environment. */
export function Places() {
  const isPhone = useIsPhone();
  const { data } = useQuery(environmentsQuery);
  const environments = data ?? [];
  const [isSheetOpen, setSheetOpen] = useState(false);
  // What the form is about: an environment's name, or null for a new one.
  const [form, setForm] = useState<{ name: string | null; isOpen: boolean }>();

  const openForm = (name: string | null) => {
    // The form takes the sheet's place, not a place on top of it.
    setSheetOpen(false);
    setForm({ name, isOpen: true });
  };

  return (
    <>
      {isPhone ? <PlaceLine isOpen={isSheetOpen} onPress={() => setSheetOpen(true)} /> : <Pickers onForm={openForm} />}
      {isPhone && (
        <Suspense>
          <PlaceSheet isOpen={isSheetOpen} onClose={() => setSheetOpen(false)} onForm={openForm} />
        </Suspense>
      )}
      {form && (
        <Suspense>
          <EnvironmentForm
            // Starts anew for each environment, and each time it is opened.
            key={`${form.name ?? ''} ${form.isOpen}`}
            environment={environments.find(({ name }) => name === form.name)}
            taken={environments.map(({ name }) => name)}
            isOpen={form.isOpen}
            onClose={() => setForm({ ...form, isOpen: false })}
            onSaved={environmentChoice.write}
          />
        </Suspense>
      )}
    </>
  );
}
