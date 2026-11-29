// Small helpers around the anywidget model.
import { useEffect, useState, useSyncExternalStore } from 'react';

/** Current value of a synced trait; re-renders when it changes. */
export function useModelTrait(model, name) {
  const [value, setValue] = useState(() => model.get(name));
  useEffect(() => {
    const handler = () => setValue(model.get(name));
    handler();
    model.on(`change:${name}`, handler);
    return () => model.off(`change:${name}`, handler);
  }, [model, name]);
  return value;
}

/** Set several traits and sync them in one message. */
export function setTraits(model, values) {
  for (const [name, value] of Object.entries(values)) model.set(name, value);
  model.save_changes();
}

/**
 * A value that changes often (the cursor position) and should re-render only
 * the components that show it, not the canvas.
 */
export function createStore(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    get: () => value,
    set: (next) => { value = next; listeners.forEach((fn) => fn()); },
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

export function useStore(store) {
  return useSyncExternalStore(store.subscribe, store.get);
}
