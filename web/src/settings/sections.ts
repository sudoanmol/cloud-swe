export const SECTIONS = { github: 'GitHub', models: 'Models', account: 'Account' } as const;

export type Section = keyof typeof SECTIONS;

export const isSection = (value: unknown): value is Section => typeof value === 'string' && value in SECTIONS;
