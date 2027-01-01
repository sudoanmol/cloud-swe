import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { KeyRound } from 'lucide-react';

import { providerName } from '../data/providers.ts';
import { modelsQuery } from '../data/queries.ts';
import { buttonLook } from '../ui/button-look.ts';
import { keyIsMissing, type ModelRef } from './choices.ts';
import { shelf } from './shelf.ts';

const styles = stylex.create({ words: { flexGrow: 1, minWidth: 0, fontSize: 13, lineHeight: '20px' } });

/** Says that the picked model has nobody to pay for it. Nothing is picked in its place: another one could cost more. */
export function KeyNotice({ model }: { model: ModelRef | undefined }) {
  const { data: providers } = useQuery(modelsQuery);
  if (!model || !keyIsMissing(providers, model)) return null;
  const isPlan = model.provider === 'chatgpt';

  return (
    <output {...stylex.props(shelf.box, shelf.row)}>
      <KeyRound size={14} aria-hidden {...stylex.props(shelf.icon)} />
      <span {...stylex.props(styles.words)}>
        {isPlan ? 'You aren’t signed in with ChatGPT.' : `There is no key for ${providerName(model.provider)}.`}
      </span>
      <Link
        to="."
        search={(held) => ({ ...held, settings: 'models' as const })}
        {...stylex.props(buttonLook({ tone: 'ghost' }))}
      >
        {isPlan ? 'Sign in' : 'Add a key'}
      </Link>
    </output>
  );
}
