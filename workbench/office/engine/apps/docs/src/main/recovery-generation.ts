import { randomUUID } from 'node:crypto'

interface RecoveryBuildToken<Sender extends object> {
  sender: Sender
  path: string
  generation: number
  token: string
}

/** Main-owned one-shot capabilities spanning renderer serialization and IPC write. */
export class RecoveryGenerationManager<Sender extends object> {
  private readonly generations = new Map<string, number>()
  private readonly pending = new Map<Sender, Map<string, RecoveryBuildToken<Sender>>>()
  private sequence = 0

  begin(sender: Sender, path: string): string {
    const generation = this.generations.get(path) ?? 0
    this.sequence += 1
    const token = `${generation}.${this.sequence}.${randomUUID()}`
    const senderTokens = this.pending.get(sender) ?? new Map<string, RecoveryBuildToken<Sender>>()
    senderTokens.set(path, { sender, path, generation, token })
    this.pending.set(sender, senderTokens)
    return token
  }

  consume(sender: Sender, path: string, token: string): boolean {
    const senderTokens = this.pending.get(sender)
    const pending = senderTokens?.get(path)
    if (!pending || pending.token !== token) return false
    senderTokens!.delete(path)
    if (senderTokens!.size === 0) this.pending.delete(sender)
    return pending.generation === (this.generations.get(path) ?? 0)
  }

  invalidatePath(path: string): void {
    this.generations.set(path, (this.generations.get(path) ?? 0) + 1)
    for (const [sender, tokens] of this.pending) {
      tokens.delete(path)
      if (tokens.size === 0) this.pending.delete(sender)
    }
  }

  invalidateSender(sender: Sender): void {
    this.pending.delete(sender)
  }
}
