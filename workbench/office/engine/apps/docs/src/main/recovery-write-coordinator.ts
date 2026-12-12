export interface RecoveryWriteResult {
  superseded: boolean
}

/** Serializes recovery mutations for each document path and versions clears. */
export class RecoveryWriteCoordinator {
  private readonly tails = new Map<string, Promise<void>>()
  private readonly clearEpochs = new Map<string, number>()

  write(path: string, work: () => Promise<void>): Promise<RecoveryWriteResult> {
    const epoch = this.clearEpochs.get(path) ?? 0
    return this.enqueue(path, async () => {
      await work()
      return { superseded: (this.clearEpochs.get(path) ?? 0) !== epoch }
    })
  }

  clear(path: string, work: () => Promise<void>): Promise<void> {
    this.clearEpochs.set(path, (this.clearEpochs.get(path) ?? 0) + 1)
    return this.enqueue(path, work)
  }

  private enqueue<T>(path: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(path) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(work)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(path, tail)
    void tail.then(() => {
      if (this.tails.get(path) === tail) this.tails.delete(path)
    })
    return run
  }
}
