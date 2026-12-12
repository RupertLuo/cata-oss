export class RenderQueueOverflowError extends Error {
  constructor(maxQueued: number) {
    super(`Render queue is full (maxQueued: ${maxQueued})`);
    this.name = "RenderQueueOverflowError";
  }
}

type RenderJob<T> = (signal: AbortSignal | undefined) => T | PromiseLike<T>;

type QueuedJob = {
  start: () => void;
};

export function createRenderScheduler({
  maxConcurrent,
  maxQueued,
}: {
  maxConcurrent: number;
  maxQueued: number;
}) {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new RangeError("maxConcurrent must be a positive integer");
  }
  if (!Number.isInteger(maxQueued) || maxQueued < 0) {
    throw new RangeError("maxQueued must be a non-negative integer");
  }

  let active = 0;
  const queue: QueuedJob[] = [];

  const drain = () => {
    while (active < maxConcurrent) {
      const next = queue.shift();
      if (!next) return;
      next.start();
    }
  };

  const schedule = <T>(job: RenderJob<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) return Promise.reject(abortError());
    if (active >= maxConcurrent && queue.length >= maxQueued) {
      return Promise.reject(new RenderQueueOverflowError(maxQueued));
    }

    return new Promise<T>((resolve, reject) => {
      let state: "queued" | "running" | "finished" = "queued";
      let consumerSettled = false;

      const settleConsumer = (settle: () => void) => {
        if (consumerSettled) return;
        consumerSettled = true;
        settle();
      };

      const finish = () => {
        state = "finished";
        signal?.removeEventListener("abort", onAbort);
        active -= 1;
        drain();
      };

      const entry: QueuedJob = {
        start: () => {
          if (state !== "queued") return;
          state = "running";
          active += 1;

          const execution = new Promise<T>((resolveExecution) => {
            resolveExecution(job(signal));
          });
          void Promise.allSettled([execution]).then(([outcome]) => {
            if (outcome.status === "fulfilled") {
              settleConsumer(() => resolve(outcome.value));
            } else {
              settleConsumer(() => reject(outcome.reason));
            }
            finish();
          });
        },
      };

      function onAbort() {
        if (state === "finished") return;
        if (state === "queued") {
          const index = queue.indexOf(entry);
          if (index >= 0) queue.splice(index, 1);
          state = "finished";
          signal?.removeEventListener("abort", onAbort);
        }
        settleConsumer(() => reject(abortError()));
      }

      signal?.addEventListener("abort", onAbort, { once: true });
      if (active < maxConcurrent) entry.start();
      else queue.push(entry);
    });
  };

  return { schedule };
}

function abortError() {
  return new DOMException("Render job was aborted", "AbortError");
}
