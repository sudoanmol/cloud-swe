import type { Attachment } from '@cloud-swe/protocol/attachments';

import { ApiError } from './api.ts';
import { parsed } from './parsed.ts';

/** How long nothing may move before the connection counts as dead. */
const STALLED_MS = 30_000;
/** How long the server may take once it has the whole file: it writes it down and makes an image's smaller copy. */
const ANSWER_MS = 120_000;

type Options = { name: string; signal: AbortSignal; onPercent: (percent: number) => void };

/**
 * Uploads a file under an ID of the caller's, so sending it again is safe. Not with `api`: `fetch` doesn't say how far
 * an upload is.
 */
export function sendFile(id: string, file: Blob, { name, signal, onPercent }: Options): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const stop = () => request.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const wait = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(stop, ms);
    };

    request.upload.addEventListener('progress', ({ loaded, total }) => {
      wait(STALLED_MS);
      onPercent(Math.floor((loaded / total) * 100));
    });
    request.upload.addEventListener('load', () => wait(ANSWER_MS));
    // Comes last, however it ended. The status is 0 without an answer.
    request.addEventListener('loadend', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      const { status, responseText } = request;
      const stored = parsed<Attachment>(responseText);
      if (status >= 300) reject(new ApiError(status, parsed(responseText)));
      else if (stored?.id === id) resolve(stored);
      else reject(new Error('The server can’t be reached.'));
    });
    signal.addEventListener('abort', stop);

    request.open('PUT', `/v1/attachments/${encodeURIComponent(id)}?name=${encodeURIComponent(name)}`);
    request.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    wait(STALLED_MS);
    request.send(file);
  });
}
