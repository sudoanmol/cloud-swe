/** What one answer of a server may take in memory: one without an end would stop this server, with every chat in it. */
const LONGEST = 32 * 1024 * 1024;

export class AnswerTooLong extends Error {}

/** `fetch`, whose answer fails once it is too long. */
export async function boundedFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, init);

  if (!response.body) return response;
  let left = LONGEST;

  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      left -= chunk.byteLength;
      if (left < 0) controller.error(new AnswerTooLong());
      else controller.enqueue(chunk);
    },
  });

  return new Response(response.body.pipeThrough(counted), response);
}
