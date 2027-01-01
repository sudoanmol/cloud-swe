import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Check } from 'lucide-react';

import { accountQuery } from '../data/queries.ts';
import { color, font, screen } from '../tokens.stylex.ts';
import { AppName } from '../ui/app-name.tsx';
import { Clouds } from '../ui/clouds.tsx';
import { GitHubStep } from './github-step.tsx';
import { ModelStep } from './model-step.tsx';

export type Step = 'github' | 'models';

const styles = stylex.create({
  page: { position: 'relative', minHeight: 'var(--screen)', isolation: 'isolate' },
  clouds: { position: 'fixed', zIndex: -1, inset: 0 },
  bar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: 'calc(64px + env(safe-area-inset-top))',
    paddingInline: { default: 24, [screen.phone]: 18 },
    paddingTop: 'env(safe-area-inset-top)',
  },
  person: { display: 'flex', alignItems: 'center', gap: 9, fontSize: 13, fontWeight: 500 },
  face: { width: 24, height: 24, backgroundColor: color.active, borderRadius: '50%' },
  column: {
    width: '100%',
    maxWidth: 632,
    marginInline: 'auto',
    paddingBlock: { default: '36px 120px', [screen.phone]: '16px 96px' },
    paddingInline: 16,
  },
  steps: { display: 'flex', alignItems: 'center', gap: 10, color: color.inkFaint, fontSize: 13, fontWeight: 500 },
  step: { display: 'flex', alignItems: 'center', gap: 8 },
  now: { color: color.ink },
  number: {
    display: 'grid',
    placeItems: 'center',
    width: 20,
    height: 20,
    borderColor: 'currentcolor',
    borderRadius: 6,
    borderStyle: 'solid',
    borderWidth: 1,
    fontFamily: font.mono,
    fontSize: 11,
  },
  done: { color: color.done },
  between: { width: 24, height: 1, backgroundColor: color.lineStrong },
});

function Steps({ now }: { now: Step }) {
  const isSecond = now === 'models';

  return (
    <ol {...stylex.props(styles.steps)}>
      <li aria-current={isSecond ? undefined : 'step'} {...stylex.props(styles.step, !isSecond && styles.now)}>
        <span {...stylex.props(styles.number, isSecond && styles.done)}>
          {isSecond ? <Check size={12} strokeWidth={2.5} aria-label="Done" /> : 1}
        </span>
        GitHub
      </li>
      <li aria-hidden {...stylex.props(styles.between)} />
      <li aria-current={isSecond ? 'step' : undefined} {...stylex.props(styles.step, isSecond && styles.now)}>
        <span {...stylex.props(styles.number)}>2</span>
        Models
      </li>
    </ol>
  );
}

/** What has to be there before the first chat: repositories to work in and a model to work with. */
export function Setup({ step, onStep }: { step: Step; onStep: (step: Step) => void }) {
  const { data: account } = useQuery(accountQuery);

  return (
    <div {...stylex.props(styles.page)}>
      <div {...stylex.props(styles.clouds)}>
        <Clouds of="setup" />
      </div>
      <header {...stylex.props(styles.bar)}>
        <Link to="/" aria-label="cloud-swe">
          <AppName />
        </Link>
        {account && (
          <span {...stylex.props(styles.person)}>
            <img src="/v1/account/avatar" alt="" width={24} height={24} {...stylex.props(styles.face)} />
            {account.login}
          </span>
        )}
      </header>
      <main {...stylex.props(styles.column)}>
        <Steps now={step} />
        {step === 'github' ? (
          <GitHubStep onNext={() => onStep('models')} />
        ) : (
          <ModelStep onBack={() => onStep('github')} />
        )}
      </main>
    </div>
  );
}
