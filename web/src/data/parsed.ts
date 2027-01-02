/**
 * What a text holds that our own server sent or this app wrote, undefined when it isn't whole. Nothing checks the type: a
 * schema here would triple the page's code.
 */
export function parsed<T>(text: string): T | undefined {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above.
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}
