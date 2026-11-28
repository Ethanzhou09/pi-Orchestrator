/** Run independent items with a shared concurrency limit and return results in input order. */
export async function mapConcurrent<T, R>(
  items: readonly T[], concurrency: number, signal: AbortSignal | undefined,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      signal?.throwIfAborted();
      const index = cursor++;
      try {
        results[index] = await run(items[index]);
      } catch (error) {
        cursor = items.length;
        throw error;
      }
    }
  }
  const workers = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  signal?.throwIfAborted();
  return results;
}
