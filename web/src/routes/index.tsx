import type { SignInOutcome } from '@cloud-swe/protocol/credentials';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { signedInQuery } from '../live/signed-in.ts';
import { Login } from '../login/login.tsx';
import { isOutcome } from '../login/outcome.ts';
import { Centered } from '../ui/centered.tsx';
import { Name } from '../ui/name.tsx';

type Search = { 'sign-in'?: SignInOutcome };

export const Route = createFileRoute('/')({
  validateSearch: ({ 'sign-in': outcome }): Search => (isOutcome(outcome) ? { 'sign-in': outcome } : {}),
  component: Home,
});

function Home() {
  const { data: isSignedIn } = useQuery(signedInQuery);
  const { 'sign-in': outcome } = Route.useSearch();
  const navigate = Route.useNavigate();
  // Who just came back from GitHub sees the login end, even when the server was quicker than the page.
  const [isIn, setIn] = useState(isSignedIn === true && outcome !== 'done');
  // Signed out while the page was open.
  if (isIn && isSignedIn === false) setIn(false);

  useEffect(() => {
    if (isSignedIn && outcome) void navigate({ search: {}, replace: true });
  }, [isSignedIn, outcome, navigate]);

  if (!isIn) return <Login isSignedIn={isSignedIn} outcome={outcome} onGone={() => setIn(true)} />;

  return (
    <Centered>
      <Name />
    </Centered>
  );
}
