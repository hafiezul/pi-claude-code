let last: Promise<unknown> = Promise.resolve();

/**
 * Import a module of this extension, one import at a time.
 *
 * Pi loads extensions with jiti, which shares a module as soon as it starts loading. An import
 * that overlaps another can get a module whose own imports aren't there yet, and fail with
 * "Cannot read properties of undefined". That holds for every module the two have in common,
 * so all lazy imports wait in one queue.
 *
 * A module must not wait for `loadModule` while it loads itself: the queue would never move on.
 */
export function loadModule<T>(load: () => Promise<T>): Promise<T> {
  const loaded = last.then(load);
  last = loaded.catch(() => {});
  return loaded;
}
