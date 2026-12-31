import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookMarked, Box, GitBranch, Lock, Pencil, Plus } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';

import { branchesQuery, environmentsQuery, repositoriesQuery } from '../data/queries.ts';
import { useRemembered } from '../data/remembered.ts';
import { ChoiceMenu, Picker } from '../ui/picker.tsx';
import { environmentChoice, repoChoice } from './choices.ts';

const NONE = 'none';
const loadForm = () => import('../environments/environment-form.tsx');
const preloadForm = () => void loadForm();
const EnvironmentForm = lazy(loadForm);

/** Picks the repository that the agent works in. */
export function RepoPicker() {
  const [chosen, choose] = useRemembered(repoChoice);
  const { data: repositories, isPending, error } = useQuery(repositoriesQuery);
  const name =
    repositories?.find(({ url }) => url === chosen?.url)?.name ?? chosen?.url.replace(/^https:\/\/[^/]+\//, '');

  return (
    <Picker
      label="Repository"
      groups={[
        { value: '', items: [{ value: NONE, label: 'No repository' }] },
        {
          value: 'Newest first',
          items: (repositories ?? []).map((repository) => ({
            value: repository.url,
            label: repository.name,
            icon: repository.private ? <Lock size={14} aria-label="Private" /> : <BookMarked size={14} aria-hidden />,
          })),
        },
      ]}
      value={chosen?.url ?? NONE}
      onPick={(url) => choose(url === NONE ? null : { url })}
      placeholder="Find a repository"
      nothing={error?.message ?? (isPending ? 'Asking GitHub…' : 'No repository found.')}
      isMono
      icon={<BookMarked size={14} aria-hidden />}
      shown={name ?? 'No repository'}
    />
  );
}

/** Picks the branch that the agent starts from. */
export function BranchPicker({ repo, branch }: { repo: string; branch: string | undefined }) {
  const client = useQueryClient();
  const { data: repositories } = useQuery(repositoriesQuery);
  const usual = repositories?.find(({ url }) => url === repo)?.defaultBranch;
  const { data: branches, isPending, error } = useQuery(branchesQuery(repo));
  const picked = branch ?? usual;
  const others = (branches ?? []).filter((name) => name !== usual);

  return (
    <Picker
      label="Branch"
      groups={[
        {
          value: '',
          items: [
            ...(usual ? [{ value: usual, label: usual, hint: 'default' }] : []),
            ...others.map((name) => ({ value: name, label: name })),
          ],
        },
      ]}
      value={picked ?? null}
      onPick={(name) => repoChoice.write({ url: repo, ...(name !== usual && { branch: name }) })}
      onIntent={() => void client.prefetchQuery(branchesQuery(repo))}
      placeholder="Find a branch"
      nothing={error?.message ?? (isPending ? 'Asking GitHub…' : 'No branch found.')}
      isMono
      icon={<GitBranch size={14} aria-hidden />}
      shown={picked ?? 'Branch'}
    />
  );
}

const countOf = (count: number) => {
  if (count === 0) return 'empty';

  return count === 1 ? '1 secret' : `${count} secrets`;
};

/** Picks the secrets that the agent works with, and opens the form that makes and changes them. */
export function EnvironmentPicker() {
  const [chosen, choose] = useRemembered(environmentChoice);
  const { data } = useQuery(environmentsQuery);
  const environments = data ?? [];
  // What the form is about: an environment's name, or null for a new one.
  const [form, setForm] = useState<{ name: string | null; isOpen: boolean }>();
  const picked = environments.find(({ name }) => name === chosen);

  const close = () => setForm((held) => held && { ...held, isOpen: false });

  return (
    <>
      <ChoiceMenu
        label="Environment"
        align="end"
        value={picked?.name ?? ''}
        options={[
          { value: '', label: 'No environment' },
          ...environments.map(({ name, variables, networkSecrets }) => ({
            value: name,
            label: name,
            icon: <Box size={15} aria-hidden />,
            hint: countOf(Object.keys(variables).length + Object.keys(networkSecrets).length),
          })),
        ]}
        onPick={(name) => choose(name || null)}
        actions={[
          ...(picked
            ? [
                {
                  label: `Edit ${picked.name}`,
                  icon: <Pencil size={14} aria-hidden />,
                  onPick: () => setForm({ name: picked.name, isOpen: true }),
                  onIntent: preloadForm,
                },
              ]
            : []),
          {
            label: 'New environment',
            icon: <Plus size={15} aria-hidden />,
            onPick: () => setForm({ name: null, isOpen: true }),
            onIntent: preloadForm,
          },
        ]}
        icon={<Box size={14} aria-hidden />}
        shown={picked?.name ?? 'No environment'}
      />
      {form && (
        <Suspense>
          <EnvironmentForm
            // Starts anew for each environment, and each time it is opened.
            key={`${form.name ?? ''} ${form.isOpen}`}
            environment={environments.find(({ name }) => name === form.name)}
            taken={environments.map(({ name }) => name)}
            isOpen={form.isOpen}
            onClose={close}
            onSaved={choose}
          />
        </Suspense>
      )}
    </>
  );
}
