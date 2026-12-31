import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookMarked, Box, GitBranch, Pencil, Plus } from 'lucide-react';

import { branchesQuery, environmentsQuery, repositoriesQuery } from '../data/queries.ts';
import { ChoiceMenu, Picker } from '../ui/picker.tsx';
import { environmentChoice, repoChoice } from './choices.ts';
import { useChosenEnvironment, useChosenRepo } from './chosen-places.ts';
import { preloadEnvironmentForm } from './environment-form-loader.ts';

const NONE = 'none';

/** Picks the repository that the agent works in. */
export function RepoPicker({ isRow }: { isRow?: boolean }) {
  const chosen = useChosenRepo();
  const { data: repositories, isPending, error } = useQuery(repositoriesQuery);

  return (
    <Picker
      label="Repository"
      isRow={isRow}
      groups={[
        {
          value: '',
          items: [
            { value: NONE, label: 'No repository' },
            ...(repositories ?? []).map((repository) => ({ value: repository.url, label: repository.name })),
          ],
        },
      ]}
      value={chosen?.url ?? NONE}
      onPick={(url) => repoChoice.write(url === NONE ? null : { url })}
      placeholder="Find a repository"
      nothing={error?.message ?? (isPending ? 'Loading repositories…' : 'No repository found.')}
      icon={<BookMarked size={14} aria-hidden />}
      shown={chosen?.name ?? 'No repository'}
    />
  );
}

type BranchProps = { repo: NonNullable<ReturnType<typeof useChosenRepo>>; isRow?: boolean };

/** Picks the branch that the agent starts from. */
export function BranchPicker({ repo: { url, usual, branch }, isRow }: BranchProps) {
  const client = useQueryClient();
  const { data: branches, isPending, error } = useQuery(branchesQuery(url));
  const others = (branches ?? []).filter((name) => name !== usual);

  return (
    <Picker
      label="Branch"
      isRow={isRow}
      groups={[
        {
          value: '',
          items: [
            ...(usual ? [{ value: usual, label: usual, hint: 'default' }] : []),
            ...others.map((name) => ({ value: name, label: name })),
          ],
        },
      ]}
      value={branch ?? null}
      onPick={(name) => repoChoice.write({ url, ...(name !== usual && { branch: name }) })}
      onIntent={() => void client.prefetchQuery(branchesQuery(url))}
      placeholder="Find a branch"
      nothing={error?.message ?? (isPending ? 'Loading branches…' : 'No branch found.')}
      icon={<GitBranch size={14} aria-hidden />}
      shown={branch ?? 'Branch'}
    />
  );
}

/** Asked for the form: about the environment with this name, or null for a new one. */
export type OnForm = (name: string | null) => void;

/** Picks the secrets that the agent works with, and asks for the form that makes and changes them. */
export function EnvironmentPicker({ onForm, isRow }: { onForm: OnForm; isRow?: boolean }) {
  const picked = useChosenEnvironment();
  const { data: environments } = useQuery(environmentsQuery);

  return (
    <ChoiceMenu
      label="Environment"
      isRow={isRow}
      align="end"
      value={picked ?? ''}
      options={[
        { value: '', label: 'No environment' },
        ...(environments ?? []).map(({ name }) => ({ value: name, label: name })),
      ]}
      onPick={(name) => environmentChoice.write(name || null)}
      actions={[
        ...(picked
          ? [
              {
                label: `Edit ${picked}`,
                icon: <Pencil size={14} aria-hidden />,
                onPick: () => onForm(picked),
                onIntent: preloadEnvironmentForm,
              },
            ]
          : []),
        {
          label: 'New environment',
          icon: <Plus size={15} aria-hidden />,
          onPick: () => onForm(null),
          onIntent: preloadEnvironmentForm,
        },
      ]}
      icon={<Box size={14} aria-hidden />}
      shown={picked ?? 'No environment'}
    />
  );
}
