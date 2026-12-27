import type { z } from 'zod';

/** What an argument a schema refused tells the model, naming the field, or `name` for a value checked on its own. */
export function invalid({ issues: [issue] }: z.ZodError, name = String(issue?.path[0] ?? 'input')) {
  return `Invalid ${name}: ${issue?.message}`;
}

/** A tool's answer that is only text. */
export const text = (output: string, isError = false) => ({ output, isError });
