import { describe, expect, it } from 'vitest'
import { slidesHostStartupAction } from '../src/renderer/slides-host-startup'

describe('slides Workbench startup routing', () => {
  it('waits for host resolution instead of consuming standalone pending-open state', () => {
    expect(slidesHostStartupAction({ mode: 'resolving' })).toBe('wait')
    expect(slidesHostStartupAction({ mode: 'workbench' })).toBe('workbench')
    expect(slidesHostStartupAction({ mode: 'standalone' })).toBe('standalone')
    expect(slidesHostStartupAction({ mode: 'failed', error: 'unavailable' })).toBe('wait')
  })
})
