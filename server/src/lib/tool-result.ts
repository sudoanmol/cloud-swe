import type { z } from 'zod';

/** What an argument a schema refused tells the model, naming the field, or `name` for a value checked on its own. */
export function invalid({ issues: [issue] }: z.ZodError, name = String(issue?.path[0] ?? 'input')) {
  return `Invalid ${name}: ${issue?.message}`;
}

/** The text result every tool returns to Pi. */
export const text = (message: string, isError = false) => ({
  output: [{ type: 'text' as const, text: message }],
  isError,
});
