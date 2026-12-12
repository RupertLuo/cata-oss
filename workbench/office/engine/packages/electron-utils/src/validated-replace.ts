import { createHash, randomUUID } from 'node:crypto'
import { link, readFile, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import {
  diagnosticFromUnknown,
  failed,
  success,
  type OfficeDiagnostic,
  type OfficeResult,
  type OfficeSaveOutcome,
} from '@genoffice/office-runtime'

export interface ValidatedReplaceOptions<T> {
  targetPath: string
  module: 'docs' | 'sheets' | 'slides'
  operation: 'save' | 'save-as' | 'recover'
  expectedSourceSha256?: string
  overwriteExternal?: boolean
  /** Atomically create a new target and fail with EEXIST rather than replace. */
  createOnly?: boolean
  generate(tempPath: string): Promise<T>
  validate(tempPath: string): Promise<void>
}

export interface ValidatedReplaceOutcome<T> extends OfficeSaveOutcome {
  generated: T
}

interface ValidatedReplaceOperations {
  rename(sourcePath: string, targetPath: string): Promise<void>
  link(sourcePath: string, targetPath: string): Promise<void>
  delay(milliseconds: number): Promise<void>
}

const replaceRetryDelaysMs = [50, 100, 200, 400] as const

export async function validatedReplace<T>(
  options: ValidatedReplaceOptions<T>,
  operations: Partial<ValidatedReplaceOperations> = {},
): Promise<OfficeResult<ValidatedReplaceOutcome<T>>> {
  const tempPath = join(
    dirname(options.targetPath),
    `.${randomUUID()}-${basename(options.targetPath)}`,
  )

  try {
    let generated: T
    try {
      generated = await options.generate(tempPath)
    } catch (error) {
      return failed({
        ...diagnosticFromUnknown(error, {
          module: options.module,
          operation: options.operation,
          stage: 'write-temp',
          message: 'Could not generate the temporary Office file.',
          fileName: basename(options.targetPath),
          actions: ['retry', 'save-as'],
        }),
        code: 'SAVE_TEMP_WRITE_FAILED',
        targetChanged: false,
      })
    }

    try {
      await options.validate(tempPath)
    } catch (error) {
      return failed({
        ...diagnosticFromUnknown(error, {
          module: options.module,
          operation: options.operation,
          stage: 'verify',
          message: 'The generated Office file did not pass validation.',
          fileName: basename(options.targetPath),
          actions: ['retry', 'save-as'],
        }),
        code: 'SAVE_VERIFY_FAILED',
        targetChanged: false,
      })
    }

    if (options.createOnly === true) {
      try {
        await (operations.link ?? link)(tempPath, options.targetPath)
        return success({
          filePath: options.targetPath,
          targetChanged: true,
          generated,
        })
      } catch (error) {
        if (readErrorCode(error) === 'EEXIST') {
          return failed({
            ...diagnosticFromUnknown(error, {
              module: options.module,
              operation: options.operation,
              stage: 'external-check',
              message: 'The target file already exists.',
              fileName: basename(options.targetPath),
              actions: ['save-as'],
            }),
            code: 'SAVE_EXTERNAL_MODIFIED',
            targetChanged: false,
          })
        }
        return failed({
          ...diagnosticFromUnknown(error, {
            module: options.module,
            operation: options.operation,
            stage: 'replace-target',
            message: 'Could not create the target from the validated Office file.',
            fileName: basename(options.targetPath),
            actions: ['retry', 'save-as'],
          }),
          code: 'SAVE_REPLACE_FAILED',
          targetChanged: false,
        })
      }
    }

    const renameFile = operations.rename ?? rename
    const delay = operations.delay ?? delayFor
    for (let attempt = 0; ; attempt += 1) {
      if (options.expectedSourceSha256 !== undefined && options.overwriteExternal !== true) {
        const sourceDiagnostic = await checkExpectedSource(options)
        if (sourceDiagnostic !== undefined) return failed(sourceDiagnostic)
      }

      try {
        await renameFile(tempPath, options.targetPath)
        return success({
          filePath: options.targetPath,
          targetChanged: true,
          generated,
        })
      } catch (error) {
        const osCode = readErrorCode(error)
        const canRetry = osCode === 'EPERM' || osCode === 'EACCES' || osCode === 'EBUSY'
        if (canRetry && attempt < replaceRetryDelaysMs.length) {
          await delay(replaceRetryDelaysMs[attempt]!)
          continue
        }

        return failed({
          ...diagnosticFromUnknown(error, {
            module: options.module,
            operation: options.operation,
            stage: 'replace-target',
            message: 'Could not replace the target with the validated Office file.',
            fileName: basename(options.targetPath),
            actions: ['retry', 'save-as'],
          }),
          code: 'SAVE_REPLACE_FAILED',
          targetChanged: false,
        })
      }
    }
  } finally {
    await unlink(tempPath).catch(() => undefined)
  }
}

async function checkExpectedSource<T>(
  options: ValidatedReplaceOptions<T>,
): Promise<OfficeDiagnostic | undefined> {
  let source: Buffer
  try {
    source = await readFile(options.targetPath)
  } catch (error) {
    return {
      ...diagnosticFromUnknown(error, {
        module: options.module,
        operation: options.operation,
        stage: 'external-check',
        message: 'Could not verify whether the source file changed externally.',
        fileName: basename(options.targetPath),
        actions: ['retry', 'reload', 'save-as'],
      }),
      targetChanged: false,
    }
  }

  const actualSourceSha256 = createHash('sha256').update(source).digest('hex')
  if (actualSourceSha256 === options.expectedSourceSha256) return undefined

  const error = new Error('The source file changed after it was opened.')
  return {
    ...diagnosticFromUnknown(error, {
      module: options.module,
      operation: options.operation,
      stage: 'external-check',
      message: 'The source file changed after it was opened.',
      fileName: basename(options.targetPath),
      actions: ['overwrite', 'reload', 'save-as'],
    }),
    code: 'SAVE_EXTERNAL_MODIFIED',
    targetChanged: false,
  }
}

function delayFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function readErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}
