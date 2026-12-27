import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

import { z } from 'zod';

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** MASTER_KEY: 32 random bytes in hex, as `openssl rand -hex 32` prints them. */
export const MasterKey = z.string().regex(/^[0-9a-f]{64}$/i, 'MASTER_KEY must be 32 bytes in hex');

/** The key of the sandbox server's data disk. It is made for this use alone, so it says nothing about `MASTER_KEY`. */
export const sandboxDiskKey = (masterKey: string) =>
  Buffer.from(hkdfSync('sha256', Buffer.from(masterKey, 'hex'), '', 'cloud-swe sandbox disk', 32)).toString('hex');

export class Vault {
  readonly #key: Buffer;

  constructor(masterKey: string) {
    this.#key = Buffer.from(MasterKey.parse(masterKey), 'hex');
  }

  /**
   * Encrypts `text` as the value called `name`. The name is authenticated with it, so a sealed value moved to another
   * name, or changed in any way, no longer opens.
   */
  seal(name: string, text: string): Uint8Array {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(name));
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);

    return Buffer.concat([nonce, cipher.getAuthTag(), body]);
  }

  /** The text sealed as `name`. Throws when it was sealed under another name or key, or was changed. */
  open(name: string, sealed: Uint8Array): string {
    const bytes = Buffer.from(sealed);
    const body = bytes.subarray(NONCE_BYTES + TAG_BYTES);

    const decipher = createDecipheriv('aes-256-gcm', this.#key, bytes.subarray(0, NONCE_BYTES), {
      authTagLength: TAG_BYTES,
    });

    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));

    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  }
}
