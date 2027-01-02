/** Who hears of a change to something that is held outside React. `subscribe` is what `useSyncExternalStore` takes. */
export function listeners() {
  const held = new Set<() => void>();

  const tell = () => {
    for (const changed of held) changed();
  };

  const subscribe = (changed: () => void) => {
    held.add(changed);

    return () => void held.delete(changed);
  };

  return { tell, subscribe };
}
