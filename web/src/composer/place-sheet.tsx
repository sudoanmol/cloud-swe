import * as stylex from '@stylexjs/stylex';

import { Dialog } from '../ui/dialog.tsx';
import { useChosenRepo } from './chosen-places.ts';
import { BranchPicker, EnvironmentPicker, type OnForm, RepoPicker } from './place-pickers.tsx';

const styles = stylex.create({
  // The words line up with the title, and a pressed row reaches past them.
  rows: { display: 'flex', flexDirection: 'column', marginInline: -10 },
});

type Props = { isOpen: boolean; onClose: () => void; onForm: OnForm };

/** Where the next chat works, on a phone: each choice in a row, with room for its name. */
export default function PlaceSheet({ isOpen, onClose, onForm }: Props) {
  const repo = useChosenRepo();

  return (
    <Dialog title="Where to work" isOpen={isOpen} onClose={onClose}>
      <div {...stylex.props(styles.rows)}>
        <RepoPicker isRow />
        {repo && <BranchPicker repo={repo} isRow />}
        <EnvironmentPicker onForm={onForm} isRow />
      </div>
    </Dialog>
  );
}
