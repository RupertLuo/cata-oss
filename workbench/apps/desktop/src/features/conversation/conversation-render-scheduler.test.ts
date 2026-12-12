import { describe, expect, it, vi } from "vitest";

import {
  createRenderScheduler,
  RenderQueueOverflowError,
} from "./conversation-render-scheduler";

describe("createRenderScheduler", () => {
  it("limits concurrent jobs and drains queued jobs in order", async () => {
    const scheduler = createRenderScheduler({ maxConcurrent: 2, maxQueued: 2 });
    const first = deferred<string>();
    const second = deferred<string>();
    const calls: number[] = [];

    const firstResult = scheduler.schedule(() => {
      calls.push(1);
      return first.promise;
    });
    const secondResult = scheduler.schedule(() => {
      calls.push(2);
      return second.promise;
    });
    const thirdResult = scheduler.schedule(() => {
      calls.push(3);
      return "third";
    });

    expect(calls).toEqual([1, 2]);
    first.resolve("first");
    await expect(firstResult).resolves.toBe("first");
    await expect(thirdResult).resolves.toBe("third");
    expect(calls).toEqual([1, 2, 3]);

    second.resolve("second");
    await expect(secondResult).resolves.toBe("second");
  });

  it("removes an aborted queued job without starting it", async () => {
    const scheduler = createRenderScheduler({ maxConcurrent: 1, maxQueued: 1 });
    const running = deferred<void>();
    const queuedJob = vi.fn();
    const controller = new AbortController();

    const runningResult = scheduler.schedule(() => running.promise);
    const queuedResult = scheduler.schedule(queuedJob, controller.signal);
    controller.abort();

    await expect(queuedResult).rejects.toMatchObject({ name: "AbortError" });
    running.resolve();
    await runningResult;
    expect(queuedJob).not.toHaveBeenCalled();
  });

  it("rejects overflow without disturbing accepted jobs", async () => {
    const scheduler = createRenderScheduler({ maxConcurrent: 1, maxQueued: 1 });
    const running = deferred<void>();
    const queuedJob = vi.fn(() => "queued");

    const runningResult = scheduler.schedule(() => running.promise);
    const queuedResult = scheduler.schedule(queuedJob);

    await expect(scheduler.schedule(() => "overflow")).rejects.toEqual(
      new RenderQueueOverflowError(1),
    );
    expect(queuedJob).not.toHaveBeenCalled();

    running.resolve();
    await runningResult;
    await expect(queuedResult).resolves.toBe("queued");
  });

  it("discards an aborted running result while retaining its concurrency slot", async () => {
    const scheduler = createRenderScheduler({ maxConcurrent: 1, maxQueued: 1 });
    const running = deferred<string>();
    const queuedJob = vi.fn(() => "queued");
    const controller = new AbortController();

    const runningResult = scheduler.schedule(() => running.promise, controller.signal);
    const queuedResult = scheduler.schedule(queuedJob);
    controller.abort();

    await expect(runningResult).rejects.toMatchObject({ name: "AbortError" });
    expect(queuedJob).not.toHaveBeenCalled();

    running.resolve("discarded");
    await expect(queuedResult).resolves.toBe("queued");
    expect(queuedJob).toHaveBeenCalledOnce();
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
