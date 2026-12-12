import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { redactUserHome } from '@genoffice/office-runtime'
import type { OfficeDiagnostic } from '@genoffice/office-runtime'

export interface DiagnosticLogOptions {
  directory: string
  userHome: string
  maxBytes?: number
  retainedFiles?: number
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const DEFAULT_RETAINED_FILES = 5
const LOG_FILE_NAME = 'diagnostics.jsonl'

export class DiagnosticLog {
  private readonly filePath: string
  private readonly userHome: string
  private readonly maxBytes: number
  private readonly retainedFiles: number
  private pending: Promise<void> = Promise.resolve()

  constructor(options: DiagnosticLogOptions) {
    this.filePath = join(options.directory, LOG_FILE_NAME)
    this.userHome = options.userHome
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.retainedFiles = options.retainedFiles ?? DEFAULT_RETAINED_FILES
  }

  append(diagnostic: OfficeDiagnostic): Promise<void> {
    const record = `${JSON.stringify(toSerializableDiagnostic(diagnostic, this.userHome))}\n`
    const write = this.pending.then(() => this.write(record))
    this.pending = write.catch(() => undefined)
    return write
  }

  private async write(record: string): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const currentBytes = await stat(this.filePath).then(
      ({ size }) => size,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return 0
        throw error
      },
    )
    if (currentBytes > 0 && currentBytes + Buffer.byteLength(record) > this.maxBytes) {
      await this.rotate()
    }
    await appendFile(this.filePath, record, 'utf8')
  }

  private async rotate(): Promise<void> {
    if (this.retainedFiles <= 0) {
      await unlink(this.filePath).catch(ignoreMissingFile)
      return
    }
    await unlink(`${this.filePath}.${this.retainedFiles}`).catch(ignoreMissingFile)
    for (let archive = this.retainedFiles - 1; archive >= 1; archive -= 1) {
      await rename(`${this.filePath}.${archive}`, `${this.filePath}.${archive + 1}`).catch(
        ignoreMissingFile,
      )
    }
    await rename(this.filePath, `${this.filePath}.1`).catch(ignoreMissingFile)
  }
}

export function toSerializableDiagnostic(
  diagnostic: OfficeDiagnostic,
  userHome: string,
): OfficeDiagnostic {
  const redact = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : redactUserHome(value, userHome)

  return {
    id: diagnostic.id,
    code: diagnostic.code,
    severity: diagnostic.severity,
    module: diagnostic.module,
    operation: diagnostic.operation,
    stage: diagnostic.stage,
    message: redactUserHome(diagnostic.message, userHome),
    ...whenDefined('technicalDetail', redact(diagnostic.technicalDetail)),
    recoverable: diagnostic.recoverable,
    actions: [...diagnostic.actions],
    ...whenDefined('targetChanged', diagnostic.targetChanged),
    context: {
      ...whenDefined('sessionId', redact(diagnostic.context.sessionId)),
      ...whenDefined('fileName', redact(diagnostic.context.fileName)),
      ...whenDefined('extension', diagnostic.context.extension),
      ...whenDefined('packagePart', redact(diagnostic.context.packagePart)),
      ...whenDefined('causeCode', diagnostic.context.causeCode),
      ...whenDefined('osCode', diagnostic.context.osCode),
      ...whenDefined('sidecarCode', diagnostic.context.sidecarCode),
      ...whenDefined('sidecarRequestId', diagnostic.context.sidecarRequestId),
      ...whenDefined('exitCode', diagnostic.context.exitCode),
      ...whenDefined('signal', diagnostic.context.signal),
    },
  }
}

function whenDefined<Key extends string, Value>(
  key: Key,
  value: Value | undefined,
): { [Property in Key]?: Value } {
  return value === undefined ? {} : ({ [key]: value } as { [Property in Key]: Value })
}

function ignoreMissingFile(error: NodeJS.ErrnoException): void {
  if (error.code !== 'ENOENT') throw error
}
