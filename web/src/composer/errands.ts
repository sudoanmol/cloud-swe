import { keep } from '../data/kept.ts';
import { parsed } from '../data/parsed.ts';
import type { KeptFile } from './draft.ts';

// What was asked of the server and has no answer yet. It outlives the page, so the next one asks again.

/** `start` when nothing goes on, `steer` into the work that does, `followUp` after it. */
export type Mode = 'start' | 'steer' | 'followUp';

/** `at`: when it was asked. */
type Asked = { operationId: string; chat: string; conversation: string; at: number };
export type Message = Asked & { kind: 'message'; mode: Mode; text: string; files: readonly KeptFile[] };
/** `steerAs`: the ID under which what it withdraws is sent again at once, into the work that goes on. */
export type Cancel = Asked & { kind: 'cancel'; runId: string; steerAs?: string | undefined };
type Errand = Message | Cancel;

// Each has an entry of its own, so two tabs never write over each other's.
const PREFIX = 'errand:';

export const keepErrand = (errand: Errand) => keep(`${PREFIX}${errand.operationId}`, JSON.stringify(errand));
export const forgetErrand = (operationId: string) => keep(`${PREFIX}${operationId}`, undefined);

/** Those that an earlier visit left, oldest first. */
export const keptErrands = () =>
  Object.entries(localStorage)
    .flatMap(([key, text]) => (key.startsWith(PREFIX) ? (parsed<Errand>(String(text)) ?? []) : []))
    .sort((a, b) => a.at - b.at);
