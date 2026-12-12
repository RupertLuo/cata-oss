import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { shouldUseWorkbenchCompactToolbar } from '../src/renderer/workbench-toolbar'

const here = dirname(fileURLToPath(import.meta.url))
const read = (relativePath: string): string => readFileSync(join(here, '..', relativePath), 'utf8')

const appSource = read('src/renderer/App.tsx')
const shellSource = read('src/renderer/ExcelShell.tsx')
const styles = read('src/renderer/styles.css')

describe('Sheets Workbench compact toolbar', () => {
  it('uses compact chrome only for a Workbench-hosted workbook', () => {
    expect(shouldUseWorkbenchCompactToolbar('workbench')).toBe(true)
    expect(shouldUseWorkbenchCompactToolbar('standalone')).toBe(false)
    expect(shouldUseWorkbenchCompactToolbar('resolving')).toBe(false)
    expect(shouldUseWorkbenchCompactToolbar('failed')).toBe(false)
    expect(appSource).toContain(
      'workbenchCompact={shouldUseWorkbenchCompactToolbar(hostState.mode)}',
    )
  })

  it('keeps primary actions and a keyboard-accessible full-ribbon escape hatch visible', () => {
    expect(shellSource).toContain('className="workbench-compact-toolbar"')
    expect(shellSource).toContain('role="toolbar"')
    expect(shellSource).toContain('onClick={onSave}')
    expect(shellSource).toContain('onClick={onUndo}')
    expect(shellSource).toContain('onClick={onRedo}')
    expect(shellSource).toContain("openCompactRibbon('Insert')")
    expect(shellSource).toContain("handleRibbonCommand('format-cells')")
    expect(shellSource).toContain("onClick={() => onCommand('find')}")
    expect(shellSource).toContain('aria-controls="sheets-workbench-command-surface"')
    expect(shellSource).toContain('aria-expanded={compactRibbonOpen}')
    expect(shellSource).toContain("if (event.key !== 'Escape') return")
    expect(shellSource).not.toContain('closeWhenLeavingHeader')
    expect(shellSource).toContain('workbench-compact-wide')
    expect(shellSource).toContain('workbench-compact-extra-wide')
  })

  it('does not shrink or hide the standalone ribbon', () => {
    expect(shellSource).toContain("workbenchCompact ? 'ribbon-tabs-workbench-surface'")
    expect(shellSource).toContain('workbenchCompact ? (\n          <div')
    expect(styles).toContain('.workbench-ribbon-surface:not(.is-open)')
    expect(styles).toMatch(/\.workbench-ribbon-surface\.is-open\s*\{[^}]*position:\s*absolute/s)
    expect(styles).toMatch(/\.workbench-ribbon-surface\.is-open\s*\{[^}]*top:\s*46px/s)
    expect(styles).toContain('@media (max-width: 460px)')
    expect(styles).toContain('.workbench-compact-toolbar > *:not(.workbench-compact-spacer)')
    expect(styles).toMatch(/\.workbench-compact-spacer\s*\{[^}]*flex:\s*1 1 auto/s)
    expect(styles).not.toMatch(/\.ribbon\s*\{[^}]*display:\s*none/s)
  })
})
