import * as stylex from '@stylexjs/stylex';
import { Suspense, useState } from 'react';

import { EnvironmentFormSlot, type FormState } from '../environments/form-loader.ts';
import { part } from '../ui/part.ts';
import { useIsPhone } from '../ui/phone.ts';
import { environmentChoice } from './choices.ts';
import { useChosenRepo } from './chosen-places.ts';
import { PlaceLine } from './place-line.tsx';
import { BranchPicker, EnvironmentPicker, type OnForm, RepoPicker } from './place-pickers.tsx';

const PlaceSheet = part(() => import('./place-sheet.tsx'));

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
  const [isSheetOpen, setSheetOpen] = useState(false);
  const [form, setForm] = useState<FormState>();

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
          <EnvironmentFormSlot
            form={form}
            onClose={() => setForm({ ...form, isOpen: false })}
            onSaved={environmentChoice.write}
          />
        </Suspense>
      )}
    </>
  );
}
