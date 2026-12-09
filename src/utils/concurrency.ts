/**
 * Applique `worker` à chaque élément avec au plus `concurrency` appels simultanés.
 * L’ordre des résultats est identique à l’ordre de `items`.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.floor(concurrency));

  async function pump(): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await worker(items[i]!, i);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => pump());
  await Promise.all(workers);
  return results;
}

/** Limite commune aux outils d'une même requête HTTP, annulation comprise. */
export function createConcurrencyLimiter(limit: number, signal?: AbortSignal) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Concurrence invalide.");
  let active = 0;
  const waiting: Array<{ resolve: () => void; reject: (reason: unknown) => void }> = [];
  const abortWaiting = () => {
    for (const task of waiting.splice(0)) task.reject(signal?.reason);
  };
  return async function run<T>(worker: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        waiting.push({ resolve, reject });
        if (waiting.length === 1) signal?.addEventListener("abort", abortWaiting, { once: true });
      });
    } else {
      active++;
    }
    try {
      signal?.throwIfAborted();
      return await worker();
    } finally {
      const next = waiting.shift();
      if (waiting.length === 0) signal?.removeEventListener("abort", abortWaiting);
      if (next) next.resolve();
      else active--;
    }
  };
}
