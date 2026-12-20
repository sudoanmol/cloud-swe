/**
 * Path: protocol/src/device.ts
 * Used by: the @cloud-swe/protocol/device package export.
 * Purpose: The cloud device a session's agent drives, as the app's Device panel reads it: off, or live with the address of its screen stream.
 */

import { z } from 'zod';

/**
 * How a client plays the device's screen. `whep` is WebRTC's standard receive handshake: POST an SDP offer to `url`
 * as `application/sdp` and apply the answer. The address is a capability with no other credential, and it stops
 * answering when the device does, so a client never stores it and asks again when the stream ends.
 */
export const DeviceStream = z.discriminatedUnion('protocol', [
  z.strictObject({ protocol: z.literal('whep'), url: z.url({ protocol: /^https$/ }) }),
]);

/**
 * The newest device the session's sandbox used. `off` covers every other case: none was started, it is still
 * starting, or it ended. The server asks the device's provider on each read and holds no state of its own, so a
 * client reads this when it shows the panel and never polls it.
 */
export const Device = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('off') }),
  z.strictObject({
    state: z.literal('live'),
    stream: DeviceStream,
    // The provider's name for the hardware, such as "iPhone 17 Pro"; null when it gives none.
    model: z.string().min(1).max(100).nullable(),
  }),
]);

export type Device = z.infer<typeof Device>;
