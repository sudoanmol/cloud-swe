import * as stylex from '@stylexjs/stylex';
import { useMutation, useQuery } from '@tanstack/react-query';

import { api } from '../data/api.ts';
import { accountQuery } from '../data/queries.ts';
import { setup } from '../setup/look.ts';
import { color } from '../tokens.stylex.ts';
import { Button } from '../ui/button.tsx';

const styles = stylex.create({
  face: { flexShrink: 0, width: 36, height: 36, backgroundColor: color.active, borderRadius: '50%' },
});

const signOut = async () => {
  await api('POST', '/auth/sign-out');
  // Opens the app anew, with nothing of the account left in memory.
  location.assign('/');
};

/** Who is signed in, and the way out. */
export function Account() {
  const { data: account } = useQuery(accountQuery);
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the page opens anew.
  const { mutate, isPending } = useMutation({ mutationFn: signOut });

  return (
    <div {...stylex.props(setup.panel, setup.line)}>
      <img src="/v1/account/avatar" alt="" width={36} height={36} {...stylex.props(styles.face)} />
      <div {...stylex.props(setup.about)}>
        <p {...stylex.props(setup.name)}>{account?.name || account?.login}</p>
        {account?.name && <p {...stylex.props(setup.detail)}>{account.login}</p>}
      </div>
      <Button disabled={isPending} onClick={() => mutate()}>
        Sign out
      </Button>
    </div>
  );
}
