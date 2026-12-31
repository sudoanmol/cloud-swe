import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';

/** Tools that cannot mutate sandbox files, so an early sandbox save started while streaming stays valid beside them. */
const SAFE_BESIDE_COPY = new Set([
  'delegate_task',
  'read',
  'thread_list',
  'thread_read',
  'task_status',
  'web_search',
  'web_fetch',
  'tool_search',
]);

/** A sandbox copy save started early while the model still writes a subagent's task. */
export type CopyPrep = {
  bind: (batch: string) => void;
  release: () => void;
};

const wantsCopy = ({ name, arguments: args }: Pick<ToolCall, 'name' | 'arguments'>) =>
  name === 'delegate_task' && args?.isolation === 'sandbox';

/** Tracks early copy saves for one runner, from streaming partial calls until their calls finish or stop. */
export class CopyPreps {
  readonly #bound = new Map<number, CopyPrep>();

  watch(start: (() => CopyPrep | undefined) | undefined) {
    let prep: CopyPrep | undefined;
    let invalid = false;

    const release = () => {
      prep?.release();
      prep = undefined;
    };

    return {
      inspect(partial: AssistantMessage) {
        if (!start || invalid) return;
        let wantsSandboxCopy = false;

        for (const block of partial.content) {
          if (block.type !== 'toolCall') continue;

          if (!SAFE_BESIDE_COPY.has(block.name)) {
            invalid = true;
            release();

            return;
          }

          if (wantsCopy(block)) wantsSandboxCopy = true;
        }

        if (wantsSandboxCopy && !prep) prep = start();
      },
      settle: (entryId: number | undefined, stopReason: AssistantMessage['stopReason'], calls: readonly ToolCall[]) => {
        const active = prep;
        prep = undefined;

        if (
          active &&
          entryId !== undefined &&
          stopReason === 'toolUse' &&
          calls.every(({ name }) => SAFE_BESIDE_COPY.has(name)) &&
          calls.some(wantsCopy)
        ) {
          active.bind(String(entryId));
          this.#bound.set(entryId, active);

          return;
        }

        active?.release();
      },
      release,
    };
  }

  releaseEntry(entryId: number | undefined) {
    if (entryId === undefined) return;
    const prep = this.#bound.get(entryId);
    if (!prep) return;
    this.#bound.delete(entryId);
    prep.release();
  }

  releaseAll() {
    for (const prep of this.#bound.values()) prep.release();
    this.#bound.clear();
  }
}

export type CopyWatcher = ReturnType<CopyPreps['watch']>;
