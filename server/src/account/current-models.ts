// Which of an account's models are worth a choice. A provider lists every version and edition that it still sells.

import type { Api, Model } from '@earendil-works/pi-ai';

type Listed = Pick<Model<Api>, 'id' | 'cost'>;

/** The version in an ID, as in `claude-opus-5-6`, `gpt-6.2-sol`, `kimi-k3` or `qwen4-max`. */
const VERSION = /-?(\d{1,2})(?:[.-](\d{1,2}))?(?=-|$)/;

/** What an ID says: who makes the model, which of theirs it is, and its version, if it has one. */
function read({ id }: Listed) {
  const version = VERSION.exec(id);

  return {
    maker: /^[a-z]*/.exec(id)?.[0] ?? '',
    kind: id.replace(VERSION, '').replace(/-\d{8}$/, ''),
    major: version ? Number(version[1]) : undefined,
    minor: Number(version?.[2] ?? 0),
  };
}

const isNewer = (one: Listed, other: Listed) => {
  const [{ major = 0, minor }, before] = [read(one), read(other)];

  return major === (before.major ?? 0) ? minor > before.minor : major > (before.major ?? 0);
};

/** Whether a model is another one with something added to its name that makes it neither newer nor cheaper. */
const isEditionOf = (one: Listed, other: Listed) =>
  read(one).kind.startsWith(`${read(other).kind}-`) && !isNewer(one, other) && one.cost.output >= other.cost.output;

/**
 * Of each maker's newest generation, the newest model of each kind, in the order given: the latest Opus, Sonnet and Haiku.
 * It goes by the IDs, so that nobody keeps a list. Left out as well are special editions, such as one for healthcare or a
 * faster one for more money, second names (`-latest`), and free models, which are small or learn from what they are sent.
 */
export function currentModels<M extends Listed>(models: readonly M[]): M[] {
  const sold = models.filter(({ id, cost }) => !id.endsWith('-latest') && cost.input + cost.output > 0);
  const generations = new Map<string, number>();

  for (const { maker, major = 0 } of sold.map(read))
    generations.set(maker, Math.max(generations.get(maker) ?? 0, major));

  const newest = new Map<string, M>();

  for (const model of sold) {
    const { maker, kind, major } = read(model);
    if (major !== undefined && major !== generations.get(maker)) continue;
    const before = newest.get(kind);
    if (!before || isNewer(model, before)) newest.set(kind, model);
  }

  const kept = [...newest.values()];

  return sold.filter((model) => kept.includes(model) && !kept.some((other) => isEditionOf(model, other)));
}
