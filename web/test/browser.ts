// What a browser has and Bun hasn't. Once for all tests: a module listens to the page it was loaded in.

class Kept {
  [key: string]: unknown;

  getItem(key: string) {
    const held: unknown = Object.getOwnPropertyDescriptor(this, key)?.value;

    return typeof held === 'string' ? held : null;
  }

  setItem(key: string, value: string) {
    this[key] = value;
  }

  removeItem(key: string) {
    Reflect.deleteProperty(this, key);
  }
}

export const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
export const kept = new Kept();
Object.assign(globalThis, { window: page, document: page, localStorage: kept });

/** Lets everything that waits for no timer happen. */
export async function settle() {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve();
}
