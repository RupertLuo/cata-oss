export async function mapBounded(items, concurrency, worker) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array.");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new TypeError("concurrency must be a positive integer.");
  }
  if (typeof worker !== "function") throw new TypeError("worker must be a function.");
  if (items.length === 0) return [];

  const results = new Array(items.length);
  let next = 0;
  let failure;
  let failed = false;
  const take = async () => {
    while (!failed) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
        throw error;
      }
    }
  };
  await Promise.allSettled(Array.from(
    { length: Math.min(concurrency, items.length) },
    () => take(),
  ));
  if (failed) throw failure;
  return results;
}
