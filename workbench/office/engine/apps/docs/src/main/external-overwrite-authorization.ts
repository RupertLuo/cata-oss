export interface ExternalOverwritePrompt<Sender extends object> {
  sender: Sender
  path: string
  observedSha256: string
}

interface SenderAuthorizationState<Sender extends object> {
  pending?: {
    path: string
    prompt?: ExternalOverwritePrompt<Sender>
  }
  grants: Map<string, string>
}

/**
 * Keeps overwrite permission out of renderer-controlled IPC payloads. A grant
 * exists only after the main process observed the target immediately before a
 * conflict prompt, and is consumable once by that exact sender and path.
 */
export class ExternalOverwriteAuthorizations<Sender extends object> {
  private readonly states = new Map<Sender, SenderAuthorizationState<Sender>>()

  beginConflict(sender: Sender, path: string): void {
    const state = this.state(sender)
    state.grants.delete(path)
    state.pending = { path }
  }

  pending(sender: Sender): string | undefined {
    return this.states.get(sender)?.pending?.path
  }

  observePrompt(
    sender: Sender,
    path: string,
    observedSha256: string,
  ): ExternalOverwritePrompt<Sender> | undefined {
    const state = this.states.get(sender)
    if (state?.pending?.path !== path) return undefined
    const prompt = { sender, path, observedSha256 }
    state.pending.prompt = prompt
    return prompt
  }

  grant(prompt: ExternalOverwritePrompt<Sender>): boolean {
    const state = this.states.get(prompt.sender)
    if (state?.pending?.prompt !== prompt) return false
    state.pending = undefined
    state.grants.set(prompt.path, prompt.observedSha256)
    return true
  }

  consume(sender: Sender, path: string): string | undefined {
    const grant = this.states.get(sender)?.grants.get(path)
    if (grant !== undefined) this.states.get(sender)!.grants.delete(path)
    return grant
  }

  clearPath(sender: Sender, path: string): void {
    const state = this.states.get(sender)
    if (!state) return
    if (state.pending?.path === path) state.pending = undefined
    state.grants.delete(path)
    this.deleteIfEmpty(sender, state)
  }

  clearSender(sender: Sender): void {
    this.states.delete(sender)
  }

  private state(sender: Sender): SenderAuthorizationState<Sender> {
    const current = this.states.get(sender)
    if (current) return current
    const created = { grants: new Map<string, string>() }
    this.states.set(sender, created)
    return created
  }

  private deleteIfEmpty(sender: Sender, state: SenderAuthorizationState<Sender>): void {
    if (!state.pending && state.grants.size === 0) this.states.delete(sender)
  }
}
