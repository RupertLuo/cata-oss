import type { EventEnvelope } from "../../local-backend/contracts";

export interface EventBufferBudget {
  readonly maxBytes: number;
  readonly maxCount: number;
}

// Occluded windows can stop painting, so every frame flush also has a timer fallback.
const EVENT_FLUSH_FALLBACK_MS = 16;

/** Owns one connection's frame batches; recovery and event application stay with its caller. */
export class EventFrameQueue {
  #events: EventEnvelope[] = [];
  #bytes = 0;
  #frame: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #scheduled: object | undefined;

  constructor(
    private readonly budget: EventBufferBudget,
    private readonly isCurrent: () => boolean,
    private readonly apply: (events: EventEnvelope[]) => void,
  ) {}

  /** Returns the skipped watermark on overflow so the caller can request authoritative recovery. */
  enqueue(event: EventEnvelope, bytes: number): number | undefined {
    if (!this.isCurrent()) return undefined;
    if (
      this.#events.length + 1 > this.budget.maxCount ||
      this.#bytes + bytes > this.budget.maxBytes
    ) {
      const latest = this.#events.reduce(
        (sequence, queued) => Math.max(sequence, queued.sequence),
        event.sequence,
      );
      this.clear();
      return latest;
    }
    this.#events.push(event);
    this.#bytes += bytes;
    this.#schedule();
    return undefined;
  }

  flush(): void {
    const batch = this.#events;
    this.clear();
    if (this.isCurrent() && batch.length > 0) this.apply(batch);
  }

  clear(): void {
    // A canceled callback may already be queued. Retire its owner before a new batch can start.
    this.#scheduled = undefined;
    if (this.#frame !== undefined) {
      if (typeof cancelAnimationFrame === "function")
        cancelAnimationFrame(this.#frame);
      else window.clearTimeout(this.#frame);
      this.#frame = undefined;
    }
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#events = [];
    this.#bytes = 0;
  }

  #schedule(): void {
    if (this.#scheduled) return;
    const scheduled = {};
    this.#scheduled = scheduled;
    const flush = () => {
      if (this.#scheduled === scheduled) this.flush();
    };
    if (typeof requestAnimationFrame === "function") {
      this.#frame = requestAnimationFrame(flush);
    }
    this.#timer = setTimeout(flush, EVENT_FLUSH_FALLBACK_MS);
  }
}
