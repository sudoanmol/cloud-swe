import type { Repository } from '@cloud-swe/protocol/account';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { BookMarked, Check, ExternalLink, GitBranch, Lock } from 'lucide-react';

import { githubAppQuery, repositoriesQuery } from '../data/queries.ts';
import { font } from '../tokens.stylex.ts';
import { buttonLook } from '../ui/button-look.ts';
import { Button } from '../ui/button.tsx';
import { field } from '../ui/field.ts';
import { Mark } from '../ui/mark.tsx';
import { setup } from './look.ts';

const FACTS = [
  { icon: GitBranch, text: 'Agents clone, push branches and open pull requests' },
  { icon: BookMarked, text: 'Only in the repositories you pick, all of them or a few' },
  { icon: Lock, text: 'Your GitHub access never enters a sandbox' },
];

const SHOWN = 6;

const styles = stylex.create({
  fact: { display: 'flex', alignItems: 'center', gap: 14, paddingBlock: 13, paddingInline: 16, fontSize: 14 },
  repos: {
    paddingBlock: '0 14px',
    paddingInline: '50px 16px',
    fontFamily: font.mono,
    fontSize: 12.5,
    lineHeight: '22px',
  },
  repo: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  link: { display: 'inline-flex', alignItems: 'center', gap: 6 },
});

const countOf = (count: number) => (count === 1 ? '1 repository' : `${count} repositories`);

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
          <p {...stylex.props(setup.detail)}>{own ? countOf(own.length) : 'Asking GitHub…'}</p>
        </div>
        <span {...stylex.props(setup.done)}>
          <Check size={15} aria-hidden />
          Connected
        </span>
      </div>
      {own && own.length > 0 && (
        <ul {...stylex.props(styles.repos)}>
          {own.slice(0, SHOWN).map(({ url, name: repo }) => (
            <li key={url} {...stylex.props(styles.repo)}>
              {repo}
            </li>
          ))}
          {own.length > SHOWN && <li {...stylex.props(setup.detail)}>and {own.length - SHOWN} more</li>}
        </ul>
      )}
    </li>
  );
}

/** Where the agents may work. GitHub's own page asks, in a tab of its own, and this one looks again when it is back in front. */
export function GitHubStep({ onNext }: { onNext: () => void }) {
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
      <h1 {...stylex.props(setup.title)}>Connect GitHub</h1>
      <p {...stylex.props(setup.subtitle)}>
        {isConnected ? 'Agents can work in these repositories.' : 'Choose the repositories that agents can work in.'}
      </p>
      {error && (
        <p role="alert" {...stylex.props(field.error, setup.problem)}>
          {error.message}{' '}
          <Button tone="ghost" onClick={() => void refetch()}>
            Try again
          </Button>
        </p>
      )}
      <ul {...stylex.props(setup.panel)}>
        {isConnected
          ? accounts.map((name) => <Account key={name} name={name} repositories={repositories} />)
          : FACTS.map(({ icon: Icon, text }) => (
              <li key={text} {...stylex.props(setup.row, styles.fact)}>
                <Icon size={18} aria-hidden {...stylex.props(setup.mark)} />
                {text}
              </li>
            ))}
      </ul>
      {app && (
        <div {...stylex.props(setup.actions)}>
          {isConnected ? (
            <>
              <a href={app.installUrl} target="_blank" rel="noreferrer" {...stylex.props(setup.link, styles.link)}>
                Change repositories or add an account on GitHub
                <ExternalLink size={13} aria-hidden />
              </a>
              <Button tone="solid" size="large" onClick={onNext}>
                Continue
              </Button>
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
            </a>
          )}
        </div>
      )}
      {app && !isConnected && (
        <p {...stylex.props(field.note, setup.after)}>
          It opens in a new tab. Come back here when you are done, and this page goes on by itself.
        </p>
      )}
    </>
  );
}
