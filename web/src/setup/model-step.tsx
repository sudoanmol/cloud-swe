import type { ModelProvider } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Check } from 'lucide-react';
import { type FormEvent, useState } from 'react';

import { api } from '../data/api.ts';
import { PROVIDERS } from '../data/providers.ts';
import { keyQuery, type KeySource, modelsQuery } from '../data/queries.ts';
import { color } from '../tokens.stylex.ts';
import { Button } from '../ui/button.tsx';
import { field } from '../ui/field.ts';
import { Mark } from '../ui/mark.tsx';
import { setup } from './look.ts';
import { wasSetUp } from './setup-state.ts';

const GROUPS = [
  { name: 'Subscriptions', providers: ['chatgpt', 'opencode-go'] },
  { name: 'API keys', providers: ['anthropic', 'openai', 'google', 'opencode'] },
] as const satisfies readonly { name: string; providers: readonly ModelProvider[] }[];

const styles = stylex.create({
  steps: { display: 'flex', flexDirection: 'column', gap: 6, paddingInlineStart: 18, listStyle: 'decimal' },
  link: { color: color.sky, textDecoration: 'underline', textUnderlineOffset: 2 },
});

/** Reads again who is configured, after a key came or went. */
function useChanged(provider: ModelProvider) {
  const client = useQueryClient();

  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: keyQuery(provider).queryKey }),
      client.invalidateQueries({ queryKey: modelsQuery.queryKey }),
    ]);
}

function KeyForm({ provider, onDone }: { provider: ModelProvider; onDone: () => void }) {
  const [key, setKey] = useState('');
  const changed = useChanged(provider);

  const { mutate, isPending, error } = useMutation({
    meta: { isShown: true },
    mutationFn: () => api('PUT', `/credentials/models/${provider}`, { key: key.trim() }),
    onSuccess: async () => {
      await changed();
      onDone();
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (key.trim()) mutate();
  };

  return (
    <div {...stylex.props(setup.body)}>
      <form onSubmit={submit} {...stylex.props(setup.form)}>
        <input
          type="password"
          aria-label={`API key of ${PROVIDERS[provider].name}`}
          placeholder="Paste your API key"
          autoComplete="off"
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- it was just asked for.
          autoFocus // react-doctor-disable-line react-doctor/no-autofocus -- as above.
          value={key}
          onChange={({ target }) => setKey(target.value)}
          {...stylex.props(field.box, field.mono)}
        />
        <Button tone="solid" type="submit" disabled={isPending || !key.trim()} style={setup.beside}>
          Save
        </Button>
      </form>
      {error && (
        <p role="alert" {...stylex.props(field.error)}>
          {error.message}
        </p>
      )}
      <p {...stylex.props(field.note)}>
        Kept encrypted on your server. No page can read it back, and no sandbox ever gets it.
      </p>
    </div>
  );
}

type SignIn = { url: string; redirectUrl: string };

function ChatGptForm({ signIn, onDone }: { signIn: SignIn; onDone: () => void }) {
  const [address, setAddress] = useState('');
  const changed = useChanged('chatgpt');

  const { mutate, isPending, error } = useMutation({
    meta: { isShown: true },
    mutationFn: () => api('POST', '/credentials/models/chatgpt/sign-in/finish', { url: address.trim() }),
    onSuccess: async () => {
      await changed();
      onDone();
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (address.trim()) mutate();
  };

  return (
    <div {...stylex.props(setup.body)}>
      <ol {...stylex.props(field.note, styles.steps)}>
        <li>
          Sign in to ChatGPT{' '}
          <a href={signIn.url} target="_blank" rel="noreferrer" {...stylex.props(styles.link)}>
            in a new tab
          </a>
          .
        </li>
        <li>It ends on a page that does not load. That is how it should be.</li>
        <li>Copy that page’s address and paste it here, within 10 minutes.</li>
      </ol>
      <form onSubmit={submit} {...stylex.props(setup.form)}>
        <input
          aria-label="Address of the page it ended on"
          placeholder={`${signIn.redirectUrl}?code=…`}
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          value={address}
          onChange={({ target }) => setAddress(target.value)}
          {...stylex.props(field.box, field.mono)}
        />
        <Button tone="solid" type="submit" disabled={isPending || !address.trim()} style={setup.beside}>
          Finish
        </Button>
      </form>
      {error && (
        <p role="alert" {...stylex.props(field.error)}>
          {error.message}
        </p>
      )}
    </div>
  );
}

const saysOf = (source: KeySource, provider: ModelProvider) => {
  if (source === 'server') return 'Already on the server';

  return provider === 'chatgpt' ? 'Signed in' : 'Key added';
};

function ProviderRow({ provider }: { provider: ModelProvider }) {
  const { name, brand, detail } = PROVIDERS[provider];
  const { data: source } = useQuery(keyQuery(provider));
  const [isOpen, setOpen] = useState(false);
  const changed = useChanged(provider);
  const isChatGpt = provider === 'chatgpt';
  const hasKey = source === 'client' || source === 'server';

  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- nothing changes until the sign-in is finished.
  const start = useMutation({
    mutationFn: () => api<SignIn>('POST', '/credentials/models/chatgpt/sign-in'),
    onSuccess: () => setOpen(true),
  });

  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- `changed` does it.
  const remove = useMutation({
    mutationFn: () => api('DELETE', `/credentials/models/${provider}`),
    onSuccess: changed,
  });

  const open = () => {
    if (isChatGpt && !isOpen) start.mutate();
    else setOpen(!isOpen);
  };

  const closed = isChatGpt ? 'Sign in' : 'Add key';

  return (
    <li {...stylex.props(setup.row)}>
      <div {...stylex.props(setup.line)}>
        <span {...stylex.props(setup.mark)}>
          <Mark brand={brand} size={20} />
        </span>
        <div {...stylex.props(setup.about)}>
          <p {...stylex.props(setup.name)}>{name}</p>
          <p {...stylex.props(setup.detail)}>{detail}</p>
        </div>
        {hasKey && (
          <span {...stylex.props(setup.done)}>
            <Check size={15} aria-hidden />
            {saysOf(source, provider)}
          </span>
        )}
        {source === 'client' && (
          <Button tone="ghost" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {isChatGpt ? 'Sign out' : 'Remove'}
          </Button>
        )}
        {source !== undefined && !hasKey && (
          <Button disabled={start.isPending} aria-expanded={isOpen} onClick={open}>
            {isOpen ? 'Cancel' : closed}
          </Button>
        )}
      </div>
      {isOpen && !hasKey && !isChatGpt && <KeyForm provider={provider} onDone={() => setOpen(false)} />}
      {isOpen && !hasKey && start.data && <ChatGptForm signIn={start.data} onDone={() => setOpen(false)} />}
    </li>
  );
}

/** Whose models the agents run on: a plan that is paid already, or a key that pays by use. */
export function ModelStep({ onBack }: { onBack: () => void }) {
  const { data: providers } = useQuery(modelsQuery);
  const navigate = useNavigate();
  const isFine = providers?.some(({ configured }) => configured) ?? false;

  const finish = () => {
    wasSetUp.write(true);
    void navigate({ to: '/' });
  };

  return (
    <>
      <h1 {...stylex.props(setup.title)}>Connect a model</h1>
      <p {...stylex.props(setup.subtitle)}>One is enough to start. You can change this later.</p>
      {GROUPS.map((group) => (
        <section key={group.name} aria-label={group.name}>
          <h2 {...stylex.props(setup.group)}>{group.name}</h2>
          <ul {...stylex.props(setup.panel)}>
            {group.providers.map((provider) => (
              <ProviderRow key={provider} provider={provider} />
            ))}
          </ul>
        </section>
      ))}
      <div {...stylex.props(setup.actions)}>
        <Button size="large" onClick={onBack}>
          Back
        </Button>
        <Button tone="solid" size="large" disabled={!isFine} onClick={finish}>
          Open cloud-swe
        </Button>
      </div>
    </>
  );
}
