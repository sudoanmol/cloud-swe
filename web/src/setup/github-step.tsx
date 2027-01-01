import type { Repository } from '@cloud-swe/protocol/account';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';

import { githubAppQuery, repositoriesQuery } from '../data/queries.ts';
import { repoName } from '../data/repo-name.ts';
import { color } from '../tokens.stylex.ts';
import { buttonLook } from '../ui/button-look.ts';
import { Button } from '../ui/button.tsx';
import { field } from '../ui/field.ts';
import { Mark } from '../ui/mark.tsx';
import { setup } from './look.ts';

const SHOWN = 6;

const styles = stylex.create({
  repos: {
    paddingBlock: '0 14px',
    paddingInline: 'calc(34px + var(--inset, 0px)) var(--inset, 0px)',
    color: color.inkMuted,
    fontSize: 13,
    lineHeight: '22px',
  },
  repo: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  link: { display: 'inline-flex', alignItems: 'center', gap: 6 },
});

function Account({ name, repositories }: { name: string; repositories: readonly Repository[] | undefined }) {
  const own = repositories?.filter((repository) => repository.name.split('/')[0]?.toLowerCase() === name);

  return (
    <li {...stylex.props(setup.row)}>
      <div {...stylex.props(setup.line)}>
        <span {...stylex.props(setup.mark)}>
          <Mark brand="github" size={20} />
        </span>
        <div {...stylex.props(setup.about)}>
          <p {...stylex.props(setup.name)}>{name}</p>
          {!own?.length && (
            <p {...stylex.props(setup.detail)}>{own ? 'No repositories chosen' : 'Loading repositories…'}</p>
          )}
        </div>
      </div>
      {own && own.length > 0 && (
        <ul {...stylex.props(styles.repos)}>
          {own.slice(0, SHOWN).map(({ url }) => (
            <li key={url} {...stylex.props(styles.repo)}>
              {repoName(url)}
            </li>
          ))}
          {own.length > SHOWN && <li {...stylex.props(setup.detail)}>and {own.length - SHOWN} more</li>}
        </ul>
      )}
    </li>
  );
}

/**
 * Where the agents may work. GitHub's own page asks, in a tab of its own, and this one looks again when it is back in
 * front. In the setup, `onNext` goes on.
 */
export function GitHubAccess({ onNext }: { onNext?: () => void }) {
  const {
    data: app,
    error,
    refetch,
  } = useQuery({ ...githubAppQuery, refetchOnWindowFocus: 'always', meta: { isShown: true } });
  const accounts = app?.accounts ?? [];
  const isConnected = accounts.length > 0;
  const { data: repositories } = useQuery({
    ...repositoriesQuery,
    enabled: isConnected,
    refetchOnWindowFocus: 'always',
  });

  return (
    <>
      {error && (
        <p role="alert" {...stylex.props(field.error, setup.problem)}>
          {error.message}{' '}
          <Button tone="ghost" onClick={() => void refetch()}>
            Try again
          </Button>
        </p>
      )}
      {isConnected && (
        <ul {...stylex.props(onNext && setup.card)}>
          {accounts.map((name) => (
            <Account key={name} name={name} repositories={repositories} />
          ))}
        </ul>
      )}
      {app && (
        <div {...stylex.props(setup.actions)}>
          {isConnected ? (
            <>
              <a href={app.installUrl} target="_blank" rel="noreferrer" {...stylex.props(setup.link, styles.link)}>
                Change repositories on GitHub
                <ExternalLink size={13} aria-hidden />
              </a>
              {onNext && (
                <Button tone="solid" size="large" onClick={onNext}>
                  Continue
                </Button>
              )}
            </>
          ) : (
            <a
              href={app.installUrl}
              target="_blank"
              rel="noreferrer"
              {...stylex.props(buttonLook({ tone: 'solid', size: 'large' }), setup.wide)}
            >
              <Mark brand="github" size={17} />
              Choose repositories on GitHub
              <ExternalLink size={14} aria-hidden />
            </a>
          )}
        </div>
      )}
    </>
  );
}

/** The first step of the setup. */
export function GitHubStep({ onNext }: { onNext: () => void }) {
  const { data: app } = useQuery({ ...githubAppQuery, meta: { isShown: true } });

  return (
    <>
      <h1 {...stylex.props(setup.title)}>Connect GitHub</h1>
      <p {...stylex.props(setup.subtitle)}>
        {app?.accounts.length
          ? 'Agents can work in these repositories.'
          : 'Choose the repositories that agents can work in.'}
      </p>
      <GitHubAccess onNext={onNext} />
    </>
  );
}
