/**
 * Keeps a text in this browser for the next visit, or forgets it. A browser without room for more keeps nothing, and then
 * it is there until the page closes.
 */
export function keep(key: string, text: string | undefined) {
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch {
    // As said above.
  }
}
