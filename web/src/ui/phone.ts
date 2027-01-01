import { useSyncExternalStore } from 'react';

// As `screen.phone` has it, for what a style alone can't change.
const phone = matchMedia('(max-width: 799px)');

function subscribe(changed: () => void) {
  phone.addEventListener('change', changed);

  return () => phone.removeEventListener('change', changed);
}

export const useIsPhone = () => useSyncExternalStore(subscribe, () => phone.matches);
