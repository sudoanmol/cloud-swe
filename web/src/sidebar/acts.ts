import { lazy } from 'react';

import { api } from '../data/api.ts';
import type { SessionId } from '../data/ids.ts';

// Neither waits to show what it did: the change comes back over the live socket.
export const settle = (id: SessionId) => api('POST', `/sessions/${id}/settle`);
export const unsettle = (id: SessionId) => api('POST', `/sessions/${id}/unsettle`);

const loadDialog = () => import('./delete-dialog.tsx');
export const preloadDelete = () => void loadDialog();
export const DeleteDialog = lazy(loadDialog);
