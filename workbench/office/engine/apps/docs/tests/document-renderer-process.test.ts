import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  actions: [] as string[],
  configure: vi.fn(() => mocks.actions.push('configure')),
  start: vi.fn(() => mocks.actions.push('start')),
}))

vi.mock('../src/main/docs-main', () => ({ configureDocsRuntime: mocks.configure }))
vi.mock('../src/main/document-page-renderer-entry', () => ({
  startDocumentPageRendererProcess: mocks.start,
}))

describe('document renderer process runtime layout', () => {
  it('keeps the Node-mode supervisor free of Electron-only Docs imports', async () => {
    await import('../src/main/document-renderer-process')

    expect(mocks.actions).toEqual(['start'])
    expect(mocks.configure).not.toHaveBeenCalled()
  })
})
