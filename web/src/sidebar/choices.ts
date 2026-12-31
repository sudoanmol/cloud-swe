import { isBoolean, isTextOrNull, remembered } from '../data/remembered.ts';

// What the sidebar keeps from one visit to the next, on this device.
export const sidebarOpen = remembered('sidebar-open', true, isBoolean);
export const workingOpen = remembered('working-open', true, isBoolean);
export const settledOpen = remembered('settled-open', false, isBoolean);
export const repoFilter = remembered<string | null>('repo-filter', null, isTextOrNull);
