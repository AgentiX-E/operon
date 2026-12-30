// Optional-call helpers shared by the SDK bridge.

/** Call `target[method]()` when it is a function and await the result. */
export async function awaitOptional(target: unknown, method: string): Promise<void> {
  if (target === null || typeof target !== 'object') return;
  const candidate = (target as Record<string, unknown>)[method];
  if (typeof candidate !== 'function') return;
  await (candidate as () => unknown).call(target);
}

/** Release a timer handle when the runtime supports `unref` (Node timers). */
export function unrefIfSupported(handle: unknown): void {
  if (handle === null || typeof handle !== 'object') return;
  const unref = (handle as { unref?: unknown }).unref;
  if (typeof unref === 'function') (unref as () => void).call(handle);
}
