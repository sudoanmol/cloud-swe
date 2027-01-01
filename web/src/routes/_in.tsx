import type { SignInOutcome } from '@cloud-swe/protocol/credentials';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Outlet, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { signedInQuery } from '../live/signed-in.ts';
import { Login } from '../login/login.tsx';
import { isOutcome } from '../login/outcome.ts';
import { UpperEdge } from '../ui/upper-edge.tsx';

type Search = { 'sign-in'?: SignInOutcome };

/** Every page of the app is in here. Who isn't signed in finds the login at its address. */
export const Route = createFileRoute('/_in')({
  validateSearch: ({ 'sign-in': outcome }): Search => (isOutcome(outcome) ? { 'sign-in': outcome } : {}),
  component: Gate,
});

function Gate() {
  const { data: isSignedIn } = useQuery(signedInQuery);
  const { 'sign-in': outcome } = Route.useSearch();
  const navigate = useNavigate();
  // Who just came back from GitHub sees the login end, even when the server was quicker than the page.
  const [login, setLogin] = useState<'there' | 'parting' | 'gone'>(
    isSignedIn === true && outcome !== 'done' ? 'gone' : 'there',
  );
  // Signed out while the page was open.
  if (login !== 'there' && isSignedIn === false) setLogin('there');

  useEffect(() => {
    if (isSignedIn && outcome) void navigate({ to: '.', search: {}, replace: true });
  }, [isSignedIn, outcome, navigate]);

  return (
    <>
      {login !== 'there' && (
        <>
          <Outlet />
          <UpperEdge of="page" />
        </>
      )}
      {login !== 'gone' && (
        <Login
          isSignedIn={isSignedIn}
          outcome={outcome}
          onParting={() => setLogin('parting')}
          onGone={() => setLogin('gone')}
        />
      )}
    </>
  );
}
