import { api } from '../data/api.ts';
import type { SessionId } from '../data/ids.ts';
import { part } from '../ui/part.ts';

// Neither waits to show what it did: the change comes back over the live socket.
export const settle = (id: SessionId) => api('POST', `/sessions/${id}/settle`);
export const unsettle = (id: SessionId) => api('POST', `/sessions/${id}/unsettle`);

export const DeleteDialog = part(() => import('./delete-dialog.tsx'));
