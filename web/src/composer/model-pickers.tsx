import type { ThinkingEffort } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Plus } from 'lucide-react';

import { PROVIDERS, brandOf } from '../data/providers.ts';
import { modelsQuery, type Provider } from '../data/queries.ts';
import { Mark } from '../ui/mark.tsx';
import { ChoiceMenu, Picker } from '../ui/picker.tsx';
import { popup } from '../ui/popup.ts';
import { EFFORT_NAMES, effortLevel, type ModelRef, modelKey, pickModel } from './choices.ts';

const styles = stylex.create({
  bars: { display: 'flex', alignItems: 'end', gap: 1, width: 14, height: 14 },
  bar: { width: 2, backgroundColor: 'currentcolor', opacity: 0.28 },
  lit: { opacity: 1 },
  height: (pixels: number) => ({ height: pixels }),
});

const BARS = [4, 6, 8, 10, 12];

function EffortBars({ effort }: { effort: ThinkingEffort }) {
  return (
    <span aria-hidden {...stylex.props(styles.bars)}>
      {BARS.map((height, index) => (
        <span
          key={height}
          {...stylex.props(styles.bar, styles.height(height), index < effortLevel(effort) && styles.lit)}
        />
      ))}
    </span>
  );
}

function markOf({ provider, id }: ModelRef) {
  const brand = brandOf(provider, id);

  return brand && <Mark brand={brand} size={15} />;
}

const groupsOf = (providers: readonly Provider[]) =>
  providers
    .filter(({ configured, models }) => configured && models.length > 0)
    .map(({ provider, models }) => ({
      value: PROVIDERS[provider].name,
      items: models.map(({ id, name }) => ({
        value: modelKey({ provider, id }),
        label: name,
        icon: markOf({ provider, id }),
      })),
    }));

/** Picks the model, of all that the person can use. */
export function ModelPicker({ value, onPick }: { value: ModelRef | null; onPick: (model: ModelRef) => void }) {
  const { data: providers, isPending } = useQuery(modelsQuery);
  const picked = pickModel(providers, value);

  return (
    <Picker
      label="Model"
      groups={groupsOf(providers ?? [])}
      value={picked ? modelKey(picked) : null}
      onPick={(key) => {
        for (const { provider, models } of providers ?? [])
          for (const { id } of models) if (modelKey({ provider, id }) === key) onPick({ provider, id });
      }}
      placeholder="Find a model"
      nothing={isPending ? 'Loading models…' : 'No model found.'}
      foot={(close) => (
        <Link
          to="."
          search={(held) => ({ ...held, settings: 'models' as const })}
          onClick={close}
          {...stylex.props(popup.item)}
        >
          <span {...stylex.props(popup.icon)}>
            <Plus size={15} aria-hidden />
          </span>
          Subscriptions and API keys
        </Link>
      )}
      icon={picked && markOf(picked)}
      shown={picked?.name ?? (isPending ? 'Model' : 'No model')}
    />
  );
}

/** Picks how hard the model thinks, of what it can. */
export function EffortPicker({
  value,
  efforts,
  onPick,
}: {
  value: ThinkingEffort;
  efforts: readonly ThinkingEffort[];
  onPick: (effort: ThinkingEffort) => void;
}) {
  return (
    <ChoiceMenu
      label="Effort"
      isBrief
      align="end"
      value={value}
      options={efforts.map((effort) => ({
        value: effort,
        label: EFFORT_NAMES[effort],
        icon: <EffortBars effort={effort} />,
      }))}
      onPick={(picked) => {
        const effort = efforts.find((one) => one === picked);
        if (effort) onPick(effort);
      }}
      icon={<EffortBars effort={value} />}
      shown={EFFORT_NAMES[value]}
    />
  );
}
