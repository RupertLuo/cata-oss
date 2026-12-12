import { describe, expect, it, vi } from 'vitest'

import { SidecarClientOwnership } from '../src/main/sidecar-client-ownership'

describe('sidecar client ownership', () => {
  it('stops a shared client exactly once after its last tab releases it', () => {
    const ownership = new SidecarClientOwnership<string, { stop(): void }>()
    const client = { stop: vi.fn() }
    ownership.retain('tab-a', client)
    ownership.retain('tab-b', client)

    ownership.release('tab-a')
    expect(client.stop).not.toHaveBeenCalled()
    ownership.release('tab-b')
    ownership.release('tab-b')

    expect(client.stop).toHaveBeenCalledOnce()
    expect(ownership.hasClient(client)).toBe(false)
  })

  it('replaces failed tabs independently and releases old/shared and dedicated clients', () => {
    const ownership = new SidecarClientOwnership<string, { stop(): void }>()
    const shared = { stop: vi.fn() }
    const retryA = { stop: vi.fn() }
    const retryB = { stop: vi.fn() }
    ownership.retain('tab-a', shared)
    ownership.retain('tab-b', shared)

    ownership.replace('tab-a', retryA)
    expect(shared.stop).not.toHaveBeenCalled()
    ownership.replace('tab-b', retryB)

    expect(shared.stop).toHaveBeenCalledOnce()
    ownership.release('tab-a')
    ownership.release('tab-b')
    expect(retryA.stop).toHaveBeenCalledOnce()
    expect(retryB.stop).toHaveBeenCalledOnce()
  })

  it('stops all shared and dedicated clients once on quit without child leaks', () => {
    const ownership = new SidecarClientOwnership<string, { stop(): void }>()
    const shared = { stop: vi.fn() }
    const dedicated = { stop: vi.fn() }
    ownership.retain('tab-a', shared)
    ownership.retain('tab-b', shared)
    ownership.retain('tab-c', dedicated)

    ownership.stopAll()
    ownership.stopAll()

    expect(shared.stop).toHaveBeenCalledOnce()
    expect(dedicated.stop).toHaveBeenCalledOnce()
    expect(ownership.size).toBe(0)
  })

  it('owns a fresh recovery client immediately and forbids installing it after quit', () => {
    const ownership = new SidecarClientOwnership<
      string,
      { stop(): void }
    >() as SidecarClientOwnership<string, { stop(): void }> & {
      acquireInFlight(client: { stop(): void }): {
        transfer(owner: string): boolean
        release(): void
      }
    }
    const fresh = { stop: vi.fn() }
    const lease = ownership.acquireInFlight?.(fresh)

    expect(lease).toBeDefined()
    expect(ownership.hasClient(fresh)).toBe(true)
    ownership.stopAll()
    expect(lease?.transfer('tab-a')).toBe(false)
    lease?.release()

    expect(ownership.clientFor('tab-a')).toBeUndefined()
    expect(fresh.stop).toHaveBeenCalledOnce()
  })

  it('transfers an in-flight recovery lease to a tab without stopping between owners', () => {
    const ownership = new SidecarClientOwnership<
      string,
      { stop(): void }
    >() as SidecarClientOwnership<string, { stop(): void }> & {
      acquireInFlight(client: { stop(): void }): {
        transfer(owner: string): boolean
        release(): void
      }
    }
    const fresh = { stop: vi.fn() }
    const lease = ownership.acquireInFlight?.(fresh)

    expect(lease?.transfer('tab-a')).toBe(true)
    expect(ownership.clientFor('tab-a')).toBe(fresh)
    expect(fresh.stop).not.toHaveBeenCalled()
    lease?.release()
    ownership.release('tab-a')
    expect(fresh.stop).toHaveBeenCalledOnce()
  })

  it('runs the production install callback only while the owner is alive and ownership is retained', () => {
    const ownership = new SidecarClientOwnership<string, { stop(): void }>()
    const fresh = { stop: vi.fn() }
    const install = vi.fn()

    expect(ownership.install('dead-tab', fresh, () => false, install)).toBe(false)
    expect(install).not.toHaveBeenCalled()
    expect(ownership.clientFor('dead-tab')).toBeUndefined()

    ownership.stopAll()
    expect(ownership.install('quit-tab', fresh, () => true, install)).toBe(false)
    expect(install).not.toHaveBeenCalled()
    expect(fresh.stop).toHaveBeenCalledOnce()
  })

  it('releases a freshly retained client when the owner dies at the install boundary', () => {
    const ownership = new SidecarClientOwnership<string, { stop(): void }>()
    const fresh = { stop: vi.fn() }
    const install = vi.fn()
    let checks = 0

    expect(
      ownership.install(
        'tab-a',
        fresh,
        () => {
          checks += 1
          return checks === 1
        },
        install,
      ),
    ).toBe(false)

    expect(install).not.toHaveBeenCalled()
    expect(ownership.clientFor('tab-a')).toBeUndefined()
    expect(fresh.stop).toHaveBeenCalledOnce()
  })
})
