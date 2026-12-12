import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { OfficeDiagnostic } from '@genoffice/office-runtime'

import { DiagnosticLog, toSerializableDiagnostic } from '../src/diagnostic-log'

const temporaryDirectories: string[] = []

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-log-'))
  temporaryDirectories.push(directory)
  return directory
}

function diagnostic(overrides: Partial<OfficeDiagnostic> = {}): OfficeDiagnostic {
  return {
    id: 'diag-1',
    code: 'OOXML_PARSE_FAILED',
    severity: 'error',
    module: 'docs',
    operation: 'parse',
    stage: 'parse',
    message: 'Could not parse the package',
    recoverable: true,
    actions: ['open-readonly', 'copy-diagnostics'],
    context: {
      fileName: 'report.docx',
      packagePart: 'word/document.xml',
    },
    ...overrides,
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('DiagnosticLog', () => {
  it('omits undefined optional own-properties without dropping false, zero, or empty strings', () => {
    const userHome = 'C:\\Users\\Kailu'
    const unsafe = {
      ...diagnostic(),
      technicalDetail: undefined,
      targetChanged: false,
      context: {
        fileName: '',
        causeCode: 'PACKAGE_INVALID',
        osCode: undefined,
        exitCode: 0,
      },
      documentPayload: 'SECRET TEST DOCUMENT TEXT',
    } as unknown as OfficeDiagnostic

    const record = toSerializableDiagnostic(unsafe, userHome)

    expect(Object.hasOwn(record, 'technicalDetail')).toBe(false)
    expect(Object.hasOwn(record, 'targetChanged')).toBe(true)
    expect(record.targetChanged).toBe(false)
    expect(Object.keys(record.context).sort()).toEqual(['causeCode', 'exitCode', 'fileName'])
    expect(record.context.fileName).toBe('')
    expect(record.context.causeCode).toBe('PACKAGE_INVALID')
    expect(record.context.exitCode).toBe(0)
    expect(record.context).not.toHaveProperty('osCode')
    expect(record).not.toHaveProperty('documentPayload')
  })

  it('keeps an explicitly empty technical detail but omits an undefined targetChanged', () => {
    const unsafe = {
      ...diagnostic(),
      technicalDetail: '',
      targetChanged: undefined,
      context: {},
    } as unknown as OfficeDiagnostic
    const record = toSerializableDiagnostic(unsafe, 'C:\\Users\\Kailu')

    expect(Object.hasOwn(record, 'technicalDetail')).toBe(true)
    expect(record.technicalDetail).toBe('')
    expect(Object.hasOwn(record, 'targetChanged')).toBe(false)
    expect(Object.keys(record.context)).toEqual([])
  })

  it('writes only the OfficeDiagnostic whitelist and redacts the user home', async () => {
    const directory = await temporaryDirectory()
    const userHome = join(directory, 'Users', 'Kailu')
    const log = new DiagnosticLog({ directory, userHome })
    const unsafe = {
      ...diagnostic({
        technicalDetail: `failed at ${join(userHome, 'Documents', 'report.docx')}`,
      }),
      documentPayload: 'SECRET TEST DOCUMENT TEXT',
      context: {
        ...diagnostic().context,
        sourcePath: join(userHome, 'Documents', 'report.docx'),
      },
    } as OfficeDiagnostic

    await log.append(unsafe)

    const contents = await readFile(join(directory, 'diagnostics.jsonl'), 'utf8')
    expect(contents).not.toContain(userHome)
    expect(contents).toContain('%USER_HOME%')
    expect(contents).not.toContain('SECRET TEST DOCUMENT TEXT')
    expect(contents).not.toContain('sourcePath')
    expect(JSON.parse(contents)).toEqual({
      ...diagnostic(),
      technicalDetail: `failed at ${join('%USER_HOME%', 'Documents', 'report.docx')}`,
    })
  })

  it('rotates at the default five-megabyte limit', async () => {
    const directory = await temporaryDirectory()
    const log = new DiagnosticLog({ directory, userHome: directory })
    const detail = 'x'.repeat(3 * 1024 * 1024)

    await log.append(diagnostic({ id: 'first', technicalDetail: detail }))
    await log.append(diagnostic({ id: 'second', technicalDetail: detail }))

    expect(await readFile(join(directory, 'diagnostics.jsonl.1'), 'utf8')).toContain('"id":"first"')
    expect(await readFile(join(directory, 'diagnostics.jsonl'), 'utf8')).toContain('"id":"second"')
  })

  it('keeps only five rotated archives by default', async () => {
    const directory = await temporaryDirectory()
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'diagnostics.jsonl'), 'x'.repeat(5 * 1024 * 1024 + 1))
    for (let archive = 1; archive <= 5; archive += 1) {
      await writeFile(join(directory, `diagnostics.jsonl.${archive}`), `archive-${archive}`)
    }
    const log = new DiagnosticLog({ directory, userHome: directory })

    await log.append(diagnostic({ id: 'new-active' }))

    expect((await readdir(directory)).sort()).toEqual([
      'diagnostics.jsonl',
      'diagnostics.jsonl.1',
      'diagnostics.jsonl.2',
      'diagnostics.jsonl.3',
      'diagnostics.jsonl.4',
      'diagnostics.jsonl.5',
    ])
    expect(await readFile(join(directory, 'diagnostics.jsonl.5'), 'utf8')).toBe('archive-4')
  })
})
