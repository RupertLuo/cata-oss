import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Ribbon } from '../src/renderer/components/Ribbon'
import type { Props } from '../src/renderer/components/ribbon-shared'

class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

import { workbenchProps } from './fixtures/ribbon-props'

const noop = () => {}

function mount(props: Props): { root: Root; container: HTMLElement } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(createElement(Ribbon, props)))
  return { root, container }
}

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(performance.now())
    return 1
  })
  window.matchMedia ??= () =>
    ({
      matches: false,
      media: '',
      addEventListener: noop,
      removeEventListener: noop,
      addListener: noop,
      removeListener: noop,
      onchange: null,
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList
})

afterEach(() => {
  document.body.replaceChildren()
})

describe('Slides Workbench compact toolbar', () => {
  it('keeps common actions in one compact row and exposes the full ribbon only on demand', () => {
    const onSave = vi.fn()
    const { root, container } = mount(workbenchProps({ onSave }))

    expect(container.querySelector('.ribbon-workbench-compact')).not.toBeNull()
    expect(container.querySelector('.compact-command-bar')).not.toBeNull()
    expect(container.querySelector('.compact-command-bar .compact-more-button')).not.toBeNull()
    expect(
      container.querySelector(
        '.compact-command-bar [aria-label="新建空白幻灯片（沿用当前页版式背景）"]',
      ),
    ).not.toBeNull()
    expect(container.querySelector('.compact-command-badge')?.textContent).toBe('2')
    expect(container.querySelector('.compact-command-bar [aria-label="文本框"]')).not.toBeNull()
    expect(container.querySelector('.compact-command-bar [aria-label="形状"]')).not.toBeNull()
    expect(container.querySelector('.compact-command-bar [aria-label="动画"]')).not.toBeNull()
    expect(
      container
        .querySelector('.compact-command-bar [aria-label="新建空白幻灯片（沿用当前页版式背景）"]')
        ?.classList.contains('compact-command-optional-at-540'),
    ).toBe(false)
    expect(
      container
        .querySelector('.compact-command-bar .compact-insert-button')
        ?.classList.contains('compact-command-optional-at-540'),
    ).toBe(false)
    expect(container.querySelector('.compact-command-surface-open')).toBeNull()

    act(() => {
      ;(
        container.querySelector(
          '.compact-command-bar [aria-label="保存 (⌘S)"]',
        ) as HTMLButtonElement
      ).click()
    })
    expect(onSave).toHaveBeenCalledTimes(1)

    act(() => {
      ;(
        container.querySelector('.compact-command-bar .compact-primary-button') as HTMLButtonElement
      ).click()
    })
    const menu = container.querySelector('.compact-command-menu')
    expect(menu).not.toBeNull()
    expect(menu?.textContent).toContain('保存')
    // Workbench owns its session and canonical artifact path: no standalone
    // file picker / save-as path leaks into the embedded menu.
    expect(menu?.textContent).not.toContain('打开')
    expect(menu?.textContent).not.toContain('另存为')

    act(() => {
      ;(
        container.querySelector('.compact-command-bar .compact-more-button') as HTMLButtonElement
      ).click()
    })
    expect(container.querySelector('.compact-command-surface-open')).not.toBeNull()
    expect(container.querySelector('.compact-command-surface-tabs')).not.toBeNull()
    expect(container.querySelector('.compact-command-surface-body')).not.toBeNull()
    // The expanded surface remains session-safe too.
    expect(container.querySelector('.compact-command-surface-tabs .ribbon-tab-file')).toBeNull()

    const more = container.querySelector(
      '.compact-command-bar .compact-more-button',
    ) as HTMLButtonElement
    more.focus()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(container.querySelector('.compact-command-surface-open')).toBeNull()
    expect(document.activeElement).toBe(more)

    act(() => more.click())
    expect(container.querySelector('.compact-command-surface-open')).not.toBeNull()
    act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(container.querySelector('.compact-command-surface-open')).not.toBeNull()
    act(() => {
      ;(
        container.querySelector('.compact-command-bar .compact-primary-button') as HTMLButtonElement
      ).click()
    })
    expect(container.querySelector('.compact-command-surface-open')).not.toBeNull()
    act(() => more.click())
    expect(container.querySelector('.compact-command-surface-open')).toBeNull()

    act(() => root.unmount())
  })

  it('does not alter the standalone desktop ribbon', () => {
    const { root, container } = mount(workbenchProps({ hostMode: 'standalone' }))
    expect(container.querySelector('.ribbon-workbench-compact')).toBeNull()
    expect(container.querySelector('.compact-command-bar')).toBeNull()
    expect(container.querySelector('.ribbon-tabs')).not.toBeNull()
    act(() => root.unmount())
  })
})
