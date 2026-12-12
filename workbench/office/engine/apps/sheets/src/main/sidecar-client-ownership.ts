export class SidecarClientOwnership<TOwner, TClient extends object & { stop(): void }> {
  readonly #ownerClients = new Map<TOwner, TClient>()
  readonly #clientOwners = new Map<TClient, Set<TOwner>>()
  readonly #inFlightClients = new Map<symbol, TClient>()
  readonly #stopped = new WeakSet<TClient>()
  #shutdown = false

  get size(): number {
    return new Set([...this.#clientOwners.keys(), ...this.#inFlightClients.values()]).size
  }

  clientFor(owner: TOwner): TClient | undefined {
    return this.#ownerClients.get(owner)
  }

  hasClient(client: TClient): boolean {
    return (
      this.#clientOwners.has(client) ||
      [...this.#inFlightClients.values()].some((candidate) => candidate === client)
    )
  }

  retain(owner: TOwner, client: TClient): boolean {
    if (this.#shutdown) {
      this.#stopOnce(client)
      return false
    }
    const current = this.#ownerClients.get(owner)
    if (current === client) return true
    if (current) this.release(owner)
    this.#ownerClients.set(owner, client)
    let owners = this.#clientOwners.get(client)
    if (!owners) {
      owners = new Set()
      this.#clientOwners.set(client, owners)
    }
    owners.add(owner)
    return true
  }

  replace(owner: TOwner, client: TClient): boolean {
    return this.retain(owner, client)
  }

  install(
    owner: TOwner,
    client: TClient,
    isOwnerAlive: () => boolean,
    commit: () => void,
  ): boolean {
    if (!isOwnerAlive() || !this.retain(owner, client)) return false
    if (!isOwnerAlive()) {
      this.release(owner)
      return false
    }
    try {
      commit()
      return true
    } catch (error) {
      this.release(owner)
      throw error
    }
  }

  acquireInFlight(client: TClient): {
    transfer(owner: TOwner): boolean
    release(): void
  } {
    const token = Symbol('sidecar-in-flight')
    let active = true
    if (this.#shutdown) {
      active = false
      this.#stopOnce(client)
    } else {
      this.#inFlightClients.set(token, client)
    }
    return {
      transfer: (owner) => {
        if (!active || this.#shutdown) {
          active = false
          this.#inFlightClients.delete(token)
          this.#stopOnce(client)
          return false
        }
        active = false
        this.#inFlightClients.delete(token)
        return this.retain(owner, client)
      },
      release: () => {
        if (!active) return
        active = false
        this.#inFlightClients.delete(token)
        if (!this.#clientOwners.has(client)) this.#stopOnce(client)
      },
    }
  }

  release(owner: TOwner): void {
    const client = this.#ownerClients.get(owner)
    if (!client) return
    this.#ownerClients.delete(owner)
    const owners = this.#clientOwners.get(client)
    owners?.delete(owner)
    if (owners && owners.size > 0) return
    this.#clientOwners.delete(client)
    if ([...this.#inFlightClients.values()].some((candidate) => candidate === client)) return
    this.#stopOnce(client)
  }

  stopAll(): void {
    this.#shutdown = true
    const clients = new Set([...this.#clientOwners.keys(), ...this.#inFlightClients.values()])
    this.#ownerClients.clear()
    this.#clientOwners.clear()
    this.#inFlightClients.clear()
    for (const client of clients) this.#stopOnce(client)
  }

  #stopOnce(client: TClient): void {
    if (this.#stopped.has(client)) return
    this.#stopped.add(client)
    try {
      client.stop()
    } catch {
      // A process that already exited is still terminal and released.
    }
  }
}
