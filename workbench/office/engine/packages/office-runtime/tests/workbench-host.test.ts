import { describe, expect, it, vi } from 'vitest'

import {
  WorkbenchDiskAccessError,
  WorkbenchSenderRegistry,
  prepareWorkbenchView,
} from '../src/index'

describe('Workbench editor host boundary', () => {
  it('accepts only an explicit isolated nonpersistent partition and pre-load hook', () => {
    const beforeLoad = vi.fn()
    const options = {
      partition: 'cata-office-document-1',
      hostMode: 'workbench' as const,
      beforeLoad,
    }

    expect(prepareWorkbenchView(options)).toBe(options)
    expect(() =>
      prepareWorkbenchView({ ...options, partition: 'persist:cata-office-document-1' }),
    ).toThrow('nonpersistent')
    expect(() =>
      prepareWorkbenchView({ ...options, partition: 'temporary' }),
    ).toThrow('isolated')
    expect(() =>
      prepareWorkbenchView({
        partition: 'cata-office-document-1',
        hostMode: 'workbench',
      } as never),
    ).toThrow('beforeLoad')
  })

  it('allows standalone disk access only for non-Workbench senders', () => {
    const registry = new WorkbenchSenderRegistry()
    registry.register(42)

    expect(registry.isWorkbench(42)).toBe(true)
    expect(() => registry.assertStandaloneDiskAccess(42, 'save-as')).toThrow(
      WorkbenchDiskAccessError,
    )
    expect(() => registry.assertStandaloneDiskAccess(7, 'save-as')).not.toThrow()

    registry.unregister(42)
    expect(registry.isWorkbench(42)).toBe(false)
    expect(() => registry.assertStandaloneDiskAccess(42, 'save-as')).not.toThrow()
  })
})
