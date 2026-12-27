import type { AssistantMessage, JsonObject } from '@earendil-works/pi-ai';
import type { z } from 'zod';

import { type CallRef, callKey } from './entries.ts';

/** A call whose result isn't in the transcript yet. `output` and `details` are what the tool last reported. */
export type LiveCall = {
  ref: CallRef;
  name: string;
  arguments: JsonObject;
  output?: string;
  details?: z.core.util.JSONType;
};

/**
 * What is going on in a session and not in its transcript: the answer or the summary being written and the calls being
 * made. It is only in memory: a restart asks the model again, and runs a call again or says that it was cut off.
 */
export class Live {
  message: AssistantMessage | undefined;
  isSummarizing = false;
  readonly #calls = new Map<string, LiveCall>();
  readonly #listeners = new Set<() => void>();

  get calls(): LiveCall[] {
    return [...this.#calls.values()];
  }

  call(ref: CallRef): LiveCall | undefined {
    return this.#calls.get(callKey(ref));
  }

  setMessage(message: AssistantMessage | undefined) {
    this.message = message;
    this.changed();
  }

  setCall(call: LiveCall) {
    this.#calls.set(callKey(call.ref), call);
    this.changed();
  }

  removeCall(ref: CallRef) {
    this.#calls.delete(callKey(ref));
  }

  clear() {
    this.message = undefined;
    this.isSummarizing = false;
    this.#calls.clear();
  }

  /** Calls `listener` on every change, until the function this returns is called. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);

    return () => this.#listeners.delete(listener);
  }

  /** Tells whoever shows the session to look again. */
  changed() {
    for (const listener of this.#listeners) listener();
  }
}
