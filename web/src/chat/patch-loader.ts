import { lazy } from 'react';

const loadPatch = () => import('./patch.tsx');
export const preloadPatch = () => void loadPatch();
export const Patch = lazy(loadPatch);
