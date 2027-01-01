import type { ThinkingEffort } from '@cloud-swe/protocol';

import type { Provider } from '../data/queries.ts';
import { isText, isTextOrNull, remembered } from '../data/remembered.ts';

const hasText = <K extends string>(value: unknown, ...keys: K[]): value is Record<K, string> =>
  typeof value === 'object' && value !== null && keys.every((key) => key in value && isText(Reflect.get(value, key)));

/** A model as somebody offers it. */
export type ModelRef = { provider: string; id: string };

const isModelRef = (value: unknown): value is ModelRef | null => value === null || hasText(value, 'provider', 'id');
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly ThinkingEffort[];
const isEffort = (value: unknown): value is ThinkingEffort => EFFORTS.some((effort) => effort === value);
type RepoChoice = { url: string; branch?: string };

const isRepoChoice = (value: unknown): value is RepoChoice | null =>
  value === null || (hasText(value, 'url') && (!('branch' in value) || isText(value.branch)));

// What the last chat was started with is what the next one starts with, on this device.
export const modelChoice = remembered<ModelRef | null>('model', null, isModelRef);
export const effortChoice = remembered<ThinkingEffort>('effort', 'high', isEffort);
export const repoChoice = remembered<RepoChoice | null>('repo', null, isRepoChoice);
export const environmentChoice = remembered<string | null>('environment', null, isTextOrNull);

export const modelKey = ({ provider, id }: ModelRef) => `${provider}/${id}`;

/**
 * The chosen model, and the first that is offered only for who never chose one. One that no list has is kept too, without
 * its efforts: the lists aren't there yet, a newer model took its place and it still runs, or its provider has no key.
 */
export function pickModel(
  providers: readonly Provider[] = [],
  chosen: ModelRef | null,
): (ModelRef & { name: string; efforts?: readonly ThinkingEffort[] }) | undefined {
  const offered = providers.flatMap(({ provider, configured, models }) =>
    configured ? models.map((model) => ({ ...model, provider })) : [],
  );
  if (!chosen) return offered[0];

  return offered.find((model) => modelKey(model) === modelKey(chosen)) ?? { ...chosen, name: chosen.id };
}

/** Whether nobody pays for a model. Not while that isn't known. */
export const keyIsMissing = (providers: readonly Provider[] | undefined, { provider }: ModelRef) =>
  providers?.find((one) => one.provider === provider)?.configured === false;

/** The efforts that a model takes, as far as the lists say. */
export const effortsOf = (providers: readonly Provider[] | undefined, { provider, id }: ModelRef) =>
  providers?.find((one) => one.provider === provider)?.models.find((model) => model.id === id)?.efforts;

/** The chosen effort, or the nearest below it that a model takes, or its lowest. */
export function nearestEffort(chosen: ThinkingEffort, efforts: readonly ThinkingEffort[]): ThinkingEffort {
  const taken = new Set(efforts);
  const below = EFFORTS.slice(0, EFFORTS.indexOf(chosen) + 1).findLast((effort) => taken.has(effort));

  return below ?? EFFORTS.find((effort) => taken.has(effort)) ?? chosen;
}

export const EFFORT_NAMES = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
} satisfies Record<ThinkingEffort, string>;

export const effortLevel = (effort: ThinkingEffort) => EFFORTS.indexOf(effort) + 1;
