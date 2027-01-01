import { part } from '../ui/part.ts';

/** What the form is about: an environment's name, or null for a new one. */
export type FormState = { name: string | null; isOpen: boolean };

export const EnvironmentFormSlot = part(() => import('./form-slot.tsx'));
